import { describe, expect, it } from "vitest";
import { AFFINE, storedCube } from "./cubeFixture";
import { float32NiftiFile } from "./nifti";
import type { SpectraCube } from "./spectra";
import { mirrorScore, mirrorWarning, part2Fixed, specmapMirrorWarnings } from "./specmapMirror";
import { classified, testStudy } from "./studyFixture";

const DIMS: [number, number, number] = [8, 6, 2];
const [X, Y, Z] = DIMS;
/** An NAA map with no symmetry under the x/y mirror. */
const naaAt = (x: number, y: number, z: number) => 1 + x + 3 * y + 20 * z;
const NAA = new Float32Array(X * Y * Z).map((_, i) => naaAt(i % X, Math.floor(i / X) % Y, Math.floor(i / (X * Y))));

/** A fit cube whose only point at 2.0 ppm holds `value`; 0.1 ppm per point. */
function fitCube(value: (x: number, y: number, z: number) => number): SpectraCube {
  const cube = storedCube([X, Y, Z, 8], (x, y, z, t) => [t === 4 ? value(x, y, z) : 0.5, 0]);
  return { ...cube, name: "Fits_lcmodel", referencePpm: 2, spectralWidthHz: 80 };
}
const unchanged = fitCube(naaAt);
const mirrored = fitCube((x, y, z) => naaAt(X - 1 - x, Y - 1 - y, z));

const withPath = (file: File, path: string) => {
  Object.defineProperty(file, "webkitRelativePath", { value: path });
  return file;
};

const RC23 = JSON.stringify({
  software: {
    image_build_refs: { Part2: "02ee74b02992f48d528ed53b30fa7ef480185637+part2_patches:bd448c478ab120ce" },
  },
});

describe("part2Fixed", () => {
  it("takes a Part2 ref with the container patches as fixed", () => {
    expect(part2Fixed(RC23)).toBe(true);
    expect(part2Fixed(JSON.stringify({ software: { component_heads: { Part2: "abc+part2_patches:1" } } }))).toBe(true);
  });

  it("does not take a bare Part2 ref, another file or broken JSON as fixed", () => {
    expect(part2Fixed(JSON.stringify({ software: { image_build_refs: { Part2: "7482d7fa82b9e072" } } }))).toBe(false);
    expect(part2Fixed(JSON.stringify({ Part2: "x+part2_patches:1" }))).toBe(false);
    expect(part2Fixed("{not json")).toBe(false);
  });
});

describe("mirrorScore and mirrorWarning", () => {
  it("raises nothing for spectral maps on the NAA map's voxels", async () => {
    const s = await mirrorScore(unchanged, undefined, NAA, DIMS);
    expect(s!.unchanged).toBeCloseTo(1, 6);
    expect(s!.unchanged - s!.mirrored).toBeGreaterThan(0.1);
    expect(s!.voxels).toBe(X * Y * Z);
    expect(mirrorWarning(s)).toBeNull();
  });

  it("warns with both r values and the fix for mirrored maps", async () => {
    const s = await mirrorScore(mirrored, undefined, NAA, DIMS);
    expect(s!.mirrored).toBeCloseTo(1, 6);
    const w = mirrorWarning(s)!;
    expect(w).toMatch(/look mirrored in x and y/);
    expect(w).toContain(`${s!.unchanged.toFixed(2)} unchanged, 1.00 mirrored`);
    expect(w).toContain("spectra/CoordFiles folder, unzipped or as .zip / .tar.gz");
  });

  it("subtracts the baseline before taking the area", async () => {
    const base = {
      ...fitCube((x, y, z) => naaAt(x, y, z) - naaAt(X - 1 - x, Y - 1 - y, z)),
      name: "Baselines_lcmodel",
    };
    // fit - baseline is the mirrored map.
    const s = await mirrorScore(unchanged, base, NAA, DIMS);
    expect(s!.mirrored).toBeCloseTo(1, 6);
  });

  it("says the check did not decide for a symmetric map, and when there is none", async () => {
    const flat = new Float32Array(X * Y * Z).map((_, i) => 1 + (i % 2));
    const sym = fitCube(() => 1);
    expect(await mirrorScore(sym, undefined, flat, DIMS)).toBeNull(); // no variance in the fit
    const tie = { unchanged: 0.5, mirrored: 0.45, voxels: 40 };
    expect(mirrorWarning(tie)).toMatch(
      /may be mirrored.*the NAA map does not tell \(r with the NAA map 0\.50 unchanged, 0\.45 mirrored\)/,
    );
    expect(mirrorWarning(null)).toMatch(/may be mirrored.*no NAA map on their grid.*CoordFiles/);
  });

  it("scores an off-centre volume whose mirror holds no NAA at all", async () => {
    const half = (x: number, y: number, z: number) => (x < X / 2 ? naaAt(x, y, z) : 0);
    const naa = NAA.map((v, i) => (i % X < X / 2 ? v : 0));
    const fixed = await mirrorScore(fitCube(half), undefined, naa, DIMS);
    expect(fixed).toMatchObject({ mirrored: 0 });
    expect(mirrorWarning(fixed)).toBeNull();
    const flipped = await mirrorScore(
      fitCube((x, y, z) => half(X - 1 - x, Y - 1 - y, z)),
      undefined,
      naa,
      DIMS,
    );
    expect(flipped).toMatchObject({ unchanged: 0 });
    expect(mirrorWarning(flipped)).toMatch(/look mirrored/);
  });

  it("takes neither orientation when the better one does not correlate positively", () => {
    expect(mirrorWarning({ unchanged: -0.29, mirrored: -0.93, voxels: 40 })).toMatch(/may be mirrored.*does not tell/);
    expect(mirrorWarning({ unchanged: -0.93, mirrored: 0.05, voxels: 40 })).toMatch(/may be mirrored.*does not tell/);
  });

  it("does not compare a map on another grid", async () => {
    expect(await mirrorScore(unchanged, undefined, NAA, [X, Y, Z + 1])).toBeNull();
  });
});

describe("specmapMirrorWarnings", () => {
  const study = (opts: { provenance?: string; naa?: boolean }) => {
    const fit = classified(
      withPath(new File([], "SpecMap_LCMFit.nii.gz"), "run/maps/SpecMap_LCMFit.nii.gz"),
      "spectra-nifti",
    );
    const maps = opts.naa
      ? new Map([
          [
            "NAA",
            [
              classified(
                withPath(float32NiftiFile(NAA, DIMS, AFFINE, "NAA_amp_map"), "run/maps/Orig/NAA_amp_map.nii"),
                "map-nifti",
              ),
            ],
          ],
        ])
      : new Map();
    const runProvenance =
      opts.provenance === undefined
        ? []
        : [classified(withPath(new File([opts.provenance], "provenance.json"), "run/provenance.json"), "meta-json")];
    return testStudy({ spectra: new Map([["Fits_lcmodel", [fit]]]), maps, runProvenance });
  };

  it("checks a run without a fixed provenance against its NAA map", async () => {
    expect(await specmapMirrorWarnings(study({ naa: true }), new Map([["Fits_lcmodel", unchanged]]))).toEqual([]);
    const w = await specmapMirrorWarnings(study({ naa: true }), new Map([["Fits_lcmodel", mirrored]]));
    expect(w).toHaveLength(1);
    expect(w[0]).toMatch(/look mirrored/);
  });

  it("skips the check for a run whose provenance names the fixed Part2", async () => {
    expect(
      await specmapMirrorWarnings(study({ naa: true, provenance: RC23 }), new Map([["Fits_lcmodel", mirrored]])),
    ).toEqual([]);
  });

  it("still checks a run whose provenance names an unpatched Part2", async () => {
    const old = JSON.stringify({ software: { image_build_refs: { Part2: "7482d7fa82b9e072" } } });
    const w = await specmapMirrorWarnings(study({ naa: true, provenance: old }), new Map([["Fits_lcmodel", mirrored]]));
    expect(w[0]).toMatch(/look mirrored/);
  });

  it("does not check against an NAA map with another affine", async () => {
    const g = study({});
    const shifted = AFFINE.map((v, i) => (i === 3 ? v + 1 : v));
    const file = withPath(float32NiftiFile(NAA, DIMS, shifted, "NAA_amp_map"), "run/maps/Orig/NAA_amp_map.nii");
    g.maps.set("NAA", [classified(file, "map-nifti")]);
    const w = await specmapMirrorWarnings(g, new Map([["Fits_lcmodel", mirrored]]));
    expect(w[0]).toMatch(/may be mirrored.*no NAA map/);
  });

  it("warns for spectral maps loaded loose, outside a maps folder", async () => {
    const fit = classified(new File([], "SpecMap_LCMFit.nii.gz"), "spectra-nifti");
    const w = await specmapMirrorWarnings(
      testStudy({ spectra: new Map([["Fits_lcmodel", [fit]]]) }),
      new Map([["Fits_lcmodel", unchanged]]),
    );
    expect(w).toHaveLength(1);
    expect(w[0]).toMatch(/may be mirrored/);
  });

  it("checks a run by the file its series loaded, not another run's of the same name", async () => {
    const real = (path: string) => ({
      ...classified(withPath(new File([], "SpecMap_LCMFit.nii.gz"), path), "spectra-nifti"),
      specmapPart: "real" as const,
    });
    const g = study({ naa: true });
    g.maps.set("NAA", [
      classified(
        withPath(float32NiftiFile(NAA, DIMS, AFFINE, "NAA_amp_map"), "b/run/maps/Orig/NAA_amp_map.nii"),
        "map-nifti",
      ),
    ]);
    g.spectra.set("Fits_lcmodel", [real("a/run/maps/SpecMap_LCMFit.nii.gz"), real("b/run/maps/SpecMap_LCMFit.nii.gz")]);
    const w = await specmapMirrorWarnings(g, new Map([["Fits_lcmodel", unchanged]]));
    expect(w).toHaveLength(1);
    expect(w[0]).toMatch(/may be mirrored.*no NAA map/);
  });

  it("says why a run with spectral maps but no fit cannot be checked", async () => {
    const input = classified(
      withPath(new File([], "SpecMap_LCMInput.nii.gz"), "run/maps/SpecMap_LCMInput.nii.gz"),
      "spectra-nifti",
    );
    const g = testStudy({ spectra: new Map([["Spectra_window_lcmodel", [input]]]) });
    const w = await specmapMirrorWarnings(g, new Map([["Spectra_window_lcmodel", unchanged]]));
    expect(w[0]).toMatch(/may be mirrored.*no fit to check/);
  });

  it("passes over an unreadable NAA map to the next one", async () => {
    const g = study({});
    g.maps.set("NAA", [
      classified(
        withPath(new File([new Uint8Array(10)], "NAA_amp_map.nii"), "run/maps/Orig/NAA_amp_map.nii"),
        "map-nifti",
      ),
      classified(
        withPath(float32NiftiFile(NAA, DIMS, AFFINE, "NAA+NAAG_amp_map"), "run/maps/Orig/NAA+NAAG_amp_map.nii"),
        "map-nifti",
      ),
    ]);
    const w = await specmapMirrorWarnings(g, new Map([["Fits_lcmodel", mirrored]]));
    expect(w[0]).toMatch(/look mirrored/);
  });

  it("finds a provenance.json whatever its case", async () => {
    const g = study({ naa: true });
    g.runProvenance = [classified(withPath(new File([RC23], "Provenance.json"), "run/Provenance.json"), "meta-json")];
    expect(await specmapMirrorWarnings(g, new Map([["Fits_lcmodel", mirrored]]))).toEqual([]);
  });

  it("warns that a run with no NAA map cannot be checked", async () => {
    const w = await specmapMirrorWarnings(study({}), new Map([["Fits_lcmodel", unchanged]]));
    expect(w[0]).toMatch(/may be mirrored.*no NAA map/);
  });
});
