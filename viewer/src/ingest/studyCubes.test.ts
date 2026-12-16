import { describe, it, expect, vi } from "vitest";
import { archiveFile, tarBytes, tarGzBytes, zipBytes } from "./archiveFixture";
import { B0_REFERENCE } from "./b0Reference";
import { classify, group, groupFilesByStudy } from "./classify";
import { assignRelativePath } from "./dropFiles";
import { coordFile } from "./lcmodelFixture";
import { makeComplexNifti } from "./niftiFixture";
import { float32NiftiFile } from "./nifti";
import { voxelSpectrum } from "./spectra";
import { loadLcmodelCubes, loadSeriesCubes, spectralMetaForSeries, templatesOfRun } from "./studyCubes";
import { classified, testStudy } from "./studyFixture";

const json = (name: string, value: unknown) => new File([JSON.stringify(value)], name);
const GRID = { dwelltime_ns: 1e6 };
const META = { SpectrometerFrequency: [100], isTimeDomain: false };

/** A frequency-domain cube of 2 x 1 x 1 voxels and 4 points whose samples read `k`, at `path`. */
function cubeAt(path: string, k: number, X = 2): File {
  const f = makeComplexNifti(X, 1, 1, 4, () => [k, 0], undefined, path.split("/").pop());
  return assignRelativePath(f, path);
}

const sidecar = (name: string) => classified(json(`${name}.grid.json`, GRID), "grid-sidecar");
const metaJson = classified(json("meta.json", META), "meta-json");

describe("spectralMetaForSeries", () => {
  it("merges the series' grid sidecar with the study meta.json", async () => {
    const g = testStudy({ gridSidecars: new Map([["Spectra", sidecar("Spectra")]]), metaJson });
    const d = await spectralMetaForSeries(g, "Spectra");
    expect(d.spectralWidthHz).toBeCloseTo(1000);
    expect(d.spectrometerFrequencyMhz).toBeCloseTo(100);
    expect(d.isTimeDomain).toBe(false);
  });

  it("rejects a series whose axis nothing determines", async () => {
    await expect(spectralMetaForSeries(testStudy({ metaJson }), "Spectra")).rejects.toThrow(/no spectral axis/);
  });
});

/** `nifti` as a NIfTI-MRS file: an ecode-44 extension with the spectral axis, dwell time 360 us. */
async function asNiftiMrs(nifti: File, path: string): Promise<File> {
  const src = await nifti.arrayBuffer();
  const json = new TextEncoder().encode(JSON.stringify({ SpectrometerFrequency: [297.22], ResonantNucleus: ["1H"] }));
  const esize = Math.ceil((8 + json.length) / 16) * 16;
  const voxOffset = 352 + esize;
  const out = new Uint8Array(voxOffset + src.byteLength - 352);
  out.set(new Uint8Array(src, 0, 348));
  out.set(new Uint8Array(src, 352), voxOffset);
  const dv = new DataView(out.buffer);
  dv.setFloat32(92, 360e-6, true);
  dv.setFloat32(108, voxOffset, true);
  dv.setUint8(348, 1);
  dv.setInt32(352, esize, true);
  dv.setInt32(356, 44, true);
  out.set(json, 360);
  return assignRelativePath(new File([out], path.split("/").pop()!), path);
}

describe("loadSeriesCubes", () => {
  it("loads a series from its NIfTI-MRS companion without any JSON sidecar", async () => {
    const mrs = await asNiftiMrs(cubeAt("run/rep_1/x.nii", 1), "run/rep_1/Spectra.mrs.nii");
    const g = testStudy({
      spectra: new Map([["Spectra", [classified(cubeAt("run/rep_1/Spectra.nii", 1), "spectra-nifti")]]]),
      niftiMrs: new Map([["Spectra", [classified(mrs, "nifti-mrs")]]]),
    });
    const { reps } = await loadSeriesCubes(g);
    const cube = reps.get("Spectra")?.[0];
    expect(cube?.spectrometerFrequencyMhz).toBeCloseTo(297.22, 3);
    expect(cube?.spectralWidthHz).toBeCloseTo(1 / 360e-6, 0);
  });

  it("loads each rep_<n> folder as one repetition, with its own base image", async () => {
    const g = testStudy({
      spectra: new Map([
        [
          "Spectra",
          [
            classified(cubeAt("run/rep_2/Spectra.nii", 2), "spectra-nifti"),
            classified(cubeAt("run/rep_1/Spectra.nii", 1), "spectra-nifti"),
          ],
        ],
      ]),
      gridSidecars: new Map([["Spectra", sidecar("Spectra")]]),
      metaJson,
    });
    const { reps, keys, times, warnings, bases } = await loadSeriesCubes(g);
    expect(keys).toEqual([1, 2]);
    expect(times).toEqual([null, null]);
    expect(warnings).toEqual([]);
    const cubes = reps.get("Spectra")!;
    expect(cubes).toHaveLength(2);
    expect((await voxelSpectrum(cubes[0]!, 0, 0, 0)).real[0]).toBeCloseTo(1);
    expect((await voxelSpectrum(cubes[1]!, 0, 0, 0)).real[0]).toBeCloseTo(2);
    expect(bases.map((b) => b?.name)).toEqual(["Spectra_signal #1", "Spectra_signal #2"]);
  });

  it("keeps only the first repetition when the repetitions differ in grid", async () => {
    const g = testStudy({
      spectra: new Map([
        [
          "Spectra",
          [
            classified(cubeAt("run/rep_1/Spectra.nii", 1), "spectra-nifti"),
            classified(cubeAt("run/rep_2/Spectra.nii", 2, 3), "spectra-nifti"),
          ],
        ],
      ]),
      gridSidecars: new Map([["Spectra", sidecar("Spectra")]]),
      metaJson,
    });
    const { reps, keys, warnings, bases } = await loadSeriesCubes(g);
    expect(keys).toEqual([1]);
    expect(reps.get("Spectra")).toHaveLength(1);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatch(/^Spectra: /);
    expect(bases.map((b) => b?.name)).toEqual(["Spectra_signal"]);
  });

  it("leaves out a series that fails to load and keeps the others", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const g = testStudy({
      spectra: new Map([
        ["Spectra", [classified(cubeAt("run/Spectra.nii", 1), "spectra-nifti")]],
        ["Fits", [classified(cubeAt("run/Fits.nii", 1), "spectra-nifti")]],
      ]),
      gridSidecars: new Map([["Spectra", sidecar("Spectra")]]),
      metaJson,
    });
    const { reps, keys } = await loadSeriesCubes(g);
    warn.mockRestore();
    expect([...reps.keys()]).toEqual(["Spectra"]);
    expect(keys).toEqual([null]);
  });

  it("loads the B0Reference series alongside the spectra", async () => {
    const g = testStudy({
      spectra: new Map([["Spectra", [classified(cubeAt("run/Spectra.nii", 1), "spectra-nifti")]]]),
      b0Reference: [classified(cubeAt("run/B0Reference.nii", 5), "spectra-nifti")],
      gridSidecars: new Map([
        ["Spectra", sidecar("Spectra")],
        [B0_REFERENCE, sidecar(B0_REFERENCE)],
      ]),
      metaJson,
    });
    const { reps } = await loadSeriesCubes(g);
    expect([...reps.keys()]).toEqual(["Spectra", B0_REFERENCE]);
    expect((await voxelSpectrum(reps.get(B0_REFERENCE)![0]!, 0, 0, 0)).real[0]).toBeCloseTo(5);
  });

  it("gives no repetitions and no series for a study without spectra", async () => {
    const { reps, keys, times, bases } = await loadSeriesCubes(testStudy());
    expect(reps.size).toBe(0);
    expect(keys).toEqual([null]);
    expect(times).toEqual([null]);
    expect(bases).toEqual([]);
  });
});

describe("loadLcmodelCubes", () => {
  it("reassembles the .coord files into the panel's cubes and a base image", async () => {
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    const g = testStudy({
      lcmodelCoords: [
        classified(coordFile("NoName_x01_y01_z01", 1), "lcmodel-coord"),
        classified(coordFile("NoName_x02_y01_z01", 2), "lcmodel-coord"),
      ],
    });
    const { cubes, base, lcmodel } = await loadLcmodelCubes(g);
    info.mockRestore();
    expect([...cubes.keys()]).toEqual(["Spectra", "Fits", "Baselines"]);
    expect(lcmodel.voxels).toBe(2);
    expect(base.name).toBe(lcmodel.baseName);
    expect(base.niftiFile).toBe(lcmodel.baseImage);
  });

  it("places the grid by LCModel's spectral maps when no grid template does", async () => {
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    const affine = new Float64Array([-4, 0, 0, 30, 0, -4, 0, 40, 0, 0, 5, -10, 0, 0, 0, 1]);
    const fit = new File(
      [float32NiftiFile(new Float32Array(8 * 6 * 3), [8, 6, 3], affine, "fit")],
      "SpecMap_LCMFit.nii",
    );
    const g = testStudy({
      lcmodelCoords: [classified(coordFile("NoName_x02_y03_z01", 1), "lcmodel-coord")],
      spectra: new Map([["Fits_lcmodel", [{ ...classified(fit, "spectra-nifti"), specmapPart: "real" as const }]]]),
    });
    const { lcmodel } = await loadLcmodelCubes(g);
    info.mockRestore();
    expect(lcmodel.geometry.placedBy).toBe("SpecMap_LCMFit.nii");
    expect(lcmodel.geometry.dims).toEqual([8, 6, 3]);
  });

  it("places the grid by the spectral maps of the coords' own run only", async () => {
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const specmap = (run: string, x0: number) =>
      assignRelativePath(
        new File(
          [
            float32NiftiFile(
              new Float32Array(8 * 6 * 3),
              [8, 6, 3],
              new Float64Array([-4, 0, 0, x0, 0, -4, 0, 40, 0, 0, 5, -10, 0, 0, 0, 1]),
              "fit",
            ),
          ],
          "SpecMap_LCMFit.nii",
        ),
        `cohort/${run}/run/maps/SpecMap_LCMFit.nii`,
      );
    const coord = assignRelativePath(
      coordFile("NoName_x02_y03_z01", 1),
      "cohort/a/run/spectra/CoordFiles/NoName_x02_y03_z01.coord",
    );
    const fits = (files: File[]) =>
      new Map([
        ["Fits_lcmodel", files.map((f) => ({ ...classified(f, "spectra-nifti"), specmapPart: "real" as const }))],
      ]);
    const g = (files: File[]) =>
      testStudy({ lcmodelCoords: [classified(coord, "lcmodel-coord")], spectra: fits(files) });
    const own = await loadLcmodelCubes(g([specmap("b", 99), specmap("a", 30)]));
    expect(own.lcmodel.geometry.placedBy).toBe("SpecMap_LCMFit.nii");
    expect(own.cubes.get("Spectra")!.voxelToRasMm![3]).toBeCloseTo(30, 4);
    const foreign = await loadLcmodelCubes(g([specmap("b", 99)]));
    info.mockRestore();
    warn.mockRestore();
    expect(foreign.lcmodel.geometry.placedBy).toBeNull();
  });
});

describe("loadLcmodelCubes from archives", () => {
  const template = (run: string, x0: number) =>
    assignRelativePath(
      new File(
        [
          float32NiftiFile(
            new Float32Array(8 * 6 * 3),
            [8, 6, 3],
            new Float64Array([-4, 0, 0, x0, 0, -4, 0, 40, 0, 0, 5, -10, 0, 0, 0, 1]),
            "csi_template",
          ),
        ],
        "csi_template.nii",
      ),
      `cohort/${run}/run/maps/csi_template.nii`,
    );

  it("places archived coords by the templates of the run the archive sits in", async () => {
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    const coord = {
      path: "CoordFiles/NoName_x02_y03_z01.coord",
      data: await coordFile("NoName_x02_y03_z01", 1).text(),
    };
    for (const [bytes, name] of [
      [zipBytes([coord]), "CoordFiles.zip"],
      [tarGzBytes([coord]), "CoordFiles.tar.gz"],
    ] as const) {
      const archive = archiveFile(bytes, `cohort/a/run/spectra/${name}`);
      const g = group(await classify([template("b", 99), template("a", 30), archive]));
      const { cubes, lcmodel } = await loadLcmodelCubes(g);
      expect(lcmodel.archives).toEqual([{ name, coords: 1, duplicates: 0 }]);
      expect(lcmodel.geometry.placedBy).toBe("csi_template.nii");
      expect(cubes.get("Spectra")!.voxelToRasMm![3]).toBeCloseTo(30, 4);
    }
    info.mockRestore();
  });
});

describe("loadLcmodelCubes beside a tar past the look-ahead", () => {
  // A tar with more than the 64 MB look-ahead before any .coord: read as a stranger, not as coords.
  const bigTar = (path: string) =>
    archiveFile(tarBytes([{ path: "maps/SpecMap_Raw_real.nii", data: new Uint8Array(65 * 1024 ** 2) }]), path);
  const template = (run: string) =>
    assignRelativePath(
      new File(
        [
          float32NiftiFile(
            new Float32Array(8 * 6 * 3),
            [8, 6, 3],
            new Float64Array([-4, 0, 0, 99, 0, -4, 0, 40, 0, 0, 5, -10, 0, 0, 0, 1]),
            "csi_template",
          ),
        ],
        "csi_template.nii",
      ),
      `${run}/maps/csi_template.nii`,
    );
  const coord = (run: string) =>
    assignRelativePath(coordFile("NoName_x02_y03_z01", 1), `${run}/spectra/CoordFiles/NoName_x02_y03_z01.coord`);

  it("places loose coords as without the tar, not by a foreign run's template", async () => {
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const files = [coord("cohort/a/run"), template("cohort/b/run")];
    const without = await loadLcmodelCubes(group(await classify(files)));
    const g = group(await classify([...files, bigTar("cohort/a/run/backup.tar")]));
    const withTar = await loadLcmodelCubes(g);
    info.mockRestore();
    warn.mockRestore();
    expect(g.lcmodelArchives).toEqual([]);
    expect(without.lcmodel.geometry.placedBy).toBeNull();
    expect(withTar.lcmodel.geometry).toEqual(without.lcmodel.geometry);
    expect(withTar.cubes.get("Spectra")!.voxelToRasMm).toEqual(without.cubes.get("Spectra")!.voxelToRasMm);
  });

  it("notes a whole-run tar it does not read and leaves the run's loose files as they were", async () => {
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    const files = [coord("cohort/run"), template("cohort/run")];
    const tar = bigTar("cohort/run.tar");
    const classified = await classify([...files, tar]);
    expect(classified.find((cf) => cf.file === tar)).toMatchObject({
      category: "ignored",
      unreadable: "no .coord in its first 64 MB, not read; unpack it to load its coords",
    });
    const pkgs = groupFilesByStudy(classified);
    expect(pkgs.map((p) => p.name)).toEqual(groupFilesByStudy(await classify(files)).map((p) => p.name));
    const run = pkgs.find((p) => p.files.some((cf) => cf.file === files[0]))!;
    const loaded = await loadLcmodelCubes(group(run.files));
    info.mockRestore();
    expect(loaded.lcmodel.archives).toEqual([]);
    expect(loaded.lcmodel.geometry.placedBy).toBe("csi_template.nii");
  });
});

describe("templatesOfRun", () => {
  const at = (path: string) => assignRelativePath(new File([], path.split("/").pop()!), path);
  const coords = ["cohort/a/run/spectra/CoordFiles/NoName_x01_y01_z01.coord"];

  it("keeps the templates of the coords' run, not of a run of the same name elsewhere", () => {
    const own = at("cohort/a/run/maps/mask.nii");
    const other = at("cohort/b/run/maps/csi_template.nii");
    expect(templatesOfRun(coords, [other, own])).toEqual([[own], []]);
  });

  it("matches a run added from another root", () => {
    const deeper = at("top/cohort/a/run/maps/csi_template.nii");
    const shallower = at("run/maps/csi_template.nii");
    expect(templatesOfRun(coords, [deeper, shallower])).toEqual([[], [deeper, shallower]]);
  });

  it("tries the run's own folder before a same-named run from another root", () => {
    const own = at("cohort/a/run/maps/mask.nii");
    const foreign = at("run/maps/csi_template.nii");
    expect(templatesOfRun(coords, [foreign, own])).toEqual([[own], [foreign]]);
  });

  it("finds the run above spectra/ when an archive adds a folder below it", () => {
    const own = at("cohort/a/run/maps/mask.nii");
    expect(templatesOfRun(["cohort/a/run/spectra/coords/CoordFiles/x.coord"], [own])).toEqual([[own], []]);
  });

  it("keeps templates and coords chosen without their run folder", () => {
    const loose = at("maps/csi_template.nii");
    expect(templatesOfRun(coords, [loose])).toEqual([[], [loose]]);
    const other = at("cohort/b/run/maps/csi_template.nii");
    expect(templatesOfRun(["CoordFiles/NoName_x01_y01_z01.coord"], [other])).toEqual([[], [other]]);
    const runless = ["spectra/CoordFiles/NoName_x01_y01_z01.coord"];
    const rooted = at("run/maps/csi_template.nii");
    expect(templatesOfRun(runless, [loose, rooted])).toEqual([[], [loose, rooted]]);
  });
});
