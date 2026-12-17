import { describe, expect, it } from "vitest";
import { part1Fitters, part1Layout, part1Role, part1SeriesName, loadSpecMap, type Part1Settings } from "./part1Layout";
import { classify, group, groupFilesByStudy } from "./classify";
import { ppmAxis, voxelSpectrum } from "./spectra";
import { unshiftableReason } from "./b0Display";
import { writeMatFile } from "./matfileFixture";
import { defaultSelection, spectrumCatalog } from "../ui/spectrumSeries";
import { FITTER_LABELS } from "./variants";

const walrus: Part1Settings = { suppression: "_walrus", larmorHz: 297.2e6, b0Corrected: true };

function file(relPath: string, bytes: ArrayBuffer = new ArrayBuffer(0)): File {
  const f = new File([bytes], relPath.split("/").pop()!);
  Object.defineProperty(f, "webkitRelativePath", { value: relPath });
  return f;
}

/** A 4D float32 NIfTI-1 with the spectral axis in toffset and pixdim[4]. */
function specNifti(
  dims: [number, number, number, number],
  values: (x: number, y: number, z: number, t: number) => number,
  toffset: number,
  dppm: number,
): ArrayBuffer {
  const [X, Y, Z, T] = dims;
  const buf = new ArrayBuffer(352 + X * Y * Z * T * 4);
  const dv = new DataView(buf);
  dv.setInt32(0, 348, true);
  [4, X, Y, Z, T, 1, 1, 1].forEach((d, i) => dv.setInt16(40 + i * 2, d, true));
  dv.setInt16(70, 16, true);
  dv.setInt16(72, 32, true);
  [1, 3, 3, 3, dppm].forEach((p, i) => dv.setFloat32(76 + i * 4, p, true));
  dv.setFloat32(108, 352, true);
  dv.setFloat32(136, toffset, true);
  let i = 0;
  for (let t = 0; t < T; t++)
    for (let z = 0; z < Z; z++)
      for (let y = 0; y < Y; y++) for (let x = 0; x < X; x++) dv.setFloat32(352 + 4 * i++, values(x, y, z, t), true);
  return buf;
}

describe("part1Role", () => {
  it("reads a fitter's maps, Part2's maps, spectral maps and templates", () => {
    expect(part1Role("run/maps/Orig_SpatialRegu/NAA_amp_map.nii.gz")).toMatchObject({
      kind: "map",
      run: "run",
      folder: "Orig_SpatialRegu",
      met: "NAA",
      quantity: "amp",
    });
    expect(part1Role("run/maps/Orig_PHIVE/GABA+_crlb_map.nii.gz")).toMatchObject({ met: "GABA+", quantity: "crlb" });
    expect(part1Role("run/maps/Orig/NAA+NAAG_amp_map.mnc")).toMatchObject({ folder: "Orig", met: "NAA+NAAG" });
    expect(part1Role("run/maps/Orig_SpatialRegu/tNAA_tCr_amp_map.nii.gz")).toMatchObject({
      met: "tNAA",
      quantity: "tCr",
    });
    expect(part1Role("a/b/run/maps/SpecMap_SpatialReguFit_imag.nii.gz")).toMatchObject({
      kind: "specmap",
      run: "a/b/run",
      series: "SpatialReguFit",
      part: "imag",
    });
    expect(part1Role("run/maps/csi_template.nii.gz")).toMatchObject({ kind: "template", run: "run" });
    expect(part1Role("run/maps/mask.mnc")).toMatchObject({ kind: "template" });
    expect(part1Role("run/maps/mask_lipid.raw")).toMatchObject({ kind: "unused" });
    expect(part1Role("run/maps/Orig/registered_NAA+NAAG_amp_map.mnc")).toMatchObject({ kind: "unused" });
  });

  it("reads the parts of a run chosen without its run folder", () => {
    expect(part1Role("maps/Orig/NAA_amp_map.nii")).toMatchObject({ kind: "map", run: "", folder: "Orig" });
    expect(part1Role("Orig_SpatialRegu/NAA_iu_map.nii.gz")).toMatchObject({
      kind: "map",
      run: "",
      folder: "Orig_SpatialRegu",
      quantity: "iu",
    });
    expect(part1Role("SpecMAP/SpecMap_PHIVEFit_real.nii.gz")).toMatchObject({ kind: "specmap", run: "SpecMAP" });
    expect(part1Role("run/Orig_PHIVE/NAA_amp_map.nii.gz")).toMatchObject({ kind: "map", run: "run" });
    expect(part1Role("SpecMap_Raw_imag.nii.gz")).toMatchObject({ kind: "specmap", run: "", part: "imag" });
    expect(part1Role("maps/mask.nii.gz")).toMatchObject({ kind: "template", run: "" });
  });

  it("leaves everything else alone", () => {
    expect(part1Role("run/rep_1/NAA_walrus.nii.gz")).toBeNull();
    expect(part1Role("run/maps/magnitude.nii.gz")).toBeNull();
    expect(part1Role("run/maps/Orig_SpatialRegu/notes.txt")).toBeNull();
    expect(part1Role("run/maps/WaterReference/Water_amp_map.nii.gz")).toBeNull();
    // A map's folder names its fitter: a loose map file is not read as Part1's.
    expect(part1Role("NAA_amp_map.nii.gz")).toBeNull();
    expect(part1Role("mask.nii.gz")).toBeNull();
  });
});

describe("part1SeriesName", () => {
  const one = new Set(["spreg"] as const);
  const both = new Set(["spreg", "phive"] as const);
  const name = (path: string, settings: Part1Settings = walrus, fitters: ReadonlySet<"spreg" | "phive"> = one) =>
    part1SeriesName(part1Role(path)!, settings, fitters, { deepMaps: fitters.size > 0 });

  it("names maps like the online route, fitter token only with two fitters", () => {
    expect(name("r/maps/Orig_SpatialRegu/NAA_amp_map.nii.gz")).toBe("NAA_walrus");
    expect(name("r/maps/Orig_SpatialRegu/NAA_sd_map.nii.gz")).toBe("NAA_sd_walrus");
    expect(name("r/maps/Orig_SpatialRegu/NAA_tCr_amp_map.nii.gz")).toBe("NAA_tCr_walrus");
    expect(name("r/maps/Orig_SpatialRegu/NAA_iu_map.nii.gz", walrus, both)).toBe("NAA_iu_walrus_spreg");
    expect(name("r/maps/Orig_PHIVE/NAA_mM_map.nii.gz", walrus, both)).toBe("NAA_mM_walrus_phive");
    expect(name("r/maps/Orig_PHIVE/NAA_crlb_map.nii.gz", walrus, both)).toBe("NAA_crlb_walrus_phive");
    expect(name("r/maps/Orig_SpatialRegu/NAA_amp_map.nii.gz", { ...walrus, suppression: "_L2" }, both)).toBe(
      "NAA_L2_spreg",
    );
  });

  it("names the spectra: unprocessed, processed, and each fitter's window, fit and baseline", () => {
    expect(name("r/maps/SpecMap_Raw_real.nii.gz")).toBe("Spectra_unprocessed");
    expect(name("r/maps/SpecMap_Processed_real.nii.gz")).toBe("Spectra_walrus");
    expect(name("r/maps/SpecMap_Processed_real.nii.gz", { ...walrus, suppression: "" })).toBe("Spectra");
    expect(name("r/maps/SpecMap_SpatialReguInput_real.nii.gz")).toBe("Spectra_window_walrus");
    expect(name("r/maps/SpecMap_PHIVEFit_real.nii.gz", walrus, both)).toBe("Fits_walrus_phive");
    expect(name("r/maps/SpecMap_SpatialReguBaseline_imag.nii.gz", walrus, both)).toBe("Baselines_walrus_spreg");
  });

  it("tells LCModel's maps from a deep fitter's in the same run", () => {
    expect(name("r/maps/Orig/Glu_amp_map.mnc")).toBe("Glu_walrus_lcmodel");
    expect(name("r/maps/Orig/Glu_sd_map.mnc")).toBe("Glu_sd_walrus_lcmodel");
    expect(name("r/maps/Orig_SpatialRegu/Glu_amp_map.nii.gz")).toBe("Glu_walrus");
    expect(name("r/maps/Orig/Glu_amp_map.mnc", walrus, new Set())).toBe("Glu_walrus");
    // A fitter's spectral maps without its maps leave LCModel's maps unmarked.
    const role = part1Role("r/maps/Orig/Glu_amp_map.mnc")!;
    expect(part1SeriesName(role, walrus, new Set(["phive"] as const), { deepMaps: false })).toBe("Glu_walrus");
  });

  it("reads Part2's clipped LCModel maps apart from the unclipped ones", () => {
    expect(part1Role("r/maps/QualityAndOutlier_Clip/Cr+PCr_sd_clip_map.nii")).toEqual({
      kind: "map",
      run: "r",
      folder: "QualityAndOutlier_Clip",
      met: "Cr+PCr",
      quantity: "sd",
    });
    expect(name("r/maps/QualityAndOutlier_Clip/NAA_amp_map.nii", walrus, both)).toBe("NAA_walrus_lcmodel_clip");
    expect(name("r/maps/QualityAndOutlier_Clip/NAA_sd_clip_map.nii", walrus, new Set())).toBe(
      "NAA_sd_walrus_lcmodel_clip",
    );
  });

  it("names the processed spectra Spectra without a lipid-removal label, beside the raw ones or not", () => {
    const role = part1Role("r/maps/SpecMap_Processed_real.nii.gz")!;
    const none = { ...walrus, suppression: "" };
    expect(part1SeriesName(role, none, new Set(), { deepMaps: false })).toBe("Spectra");
  });

  it("reads the layout from a run's roles", () => {
    const roles = ["r/maps/Orig_PHIVE/NAA_amp_map.nii.gz", "r/maps/SpecMap_Raw_real.nii.gz"].map((p) => part1Role(p)!);
    expect(part1Layout(roles)).toEqual({ deepMaps: true, lcmSpecMaps: false });
    expect(part1Layout([part1Role("r/maps/SpecMap_PHIVEFit_real.nii.gz")!])).toEqual({
      deepMaps: false,
      lcmSpecMaps: false,
    });
    expect(part1Layout([part1Role("r/maps/SpecMap_LCMFit.nii.gz")!])).toMatchObject({ lcmSpecMaps: true });
  });

  it("finds the fitters a run holds", () => {
    const roles = [
      "r/maps/Orig_SpatialRegu/NAA_amp_map.nii.gz",
      "r/maps/SpecMap_PHIVEFit_real.nii.gz",
      "r/maps/SpecMap_Raw_real.nii.gz",
    ].map((p) => part1Role(p)!);
    expect([...part1Fitters(roles)].sort()).toEqual(["phive", "spreg"]);
  });
});

describe("loadSpecMap", () => {
  it("reproduces the header's ppm axis, highest first, and each voxel's complex spectrum", async () => {
    const dims: [number, number, number, number] = [3, 2, 2, 8];
    const re = (x: number, y: number, z: number, t: number) => 1000 * x + 100 * y + 10 * z + t;
    const im = (x: number, y: number, z: number, t: number) => -(1000 * x + 100 * y + 10 * z + t);
    const cube = await loadSpecMap(
      new File([specNifti(dims, re, 4.1, -0.25)], "r.nii"),
      new File([specNifti(dims, im, 4.1, -0.25)], "i.nii"),
      "Fits_walrus",
      297.2e6,
    );
    expect(Array.from(ppmAxis(cube))).toEqual(
      Array.from({ length: 8 }, (_, k) => Math.fround(4.1 - 0.25 * k)).map((v) => expect.closeTo(v, 5)),
    );
    expect(cube.spectrometerFrequencyMhz).toBeCloseTo(297.2, 6);
    expect(unshiftableReason(cube)).toBeNull();
    const s = await voxelSpectrum(cube, 2, 1, 1);
    expect(Array.from(s.real)).toEqual([2110, 2111, 2112, 2113, 2114, 2115, 2116, 2117]);
    expect(Array.from(s.imag)).toEqual([-2110, -2111, -2112, -2113, -2114, -2115, -2116, -2117]);
  });
});

describe("loadSpecMap on a broken pair", () => {
  const dims: [number, number, number, number] = [1, 1, 1, 8];
  it("names a truncated data section", async () => {
    const short = new File([specNifti(dims, () => 1, 4.1, -0.25).slice(0, 352 + 4)], "r.nii");
    await expect(loadSpecMap(short, null, "Spectra", 297.2e6)).rejects.toThrow(/truncated/);
  });
  it("refuses real and imaginary maps of different size", async () => {
    const re = new File([specNifti(dims, () => 1, 4.1, -0.25)], "r.nii");
    const im = new File([specNifti([1, 1, 1, 6], () => 1, 4.1, -0.25)], "i.nii");
    await expect(loadSpecMap(re, im, "Spectra", 297.2e6)).rejects.toThrow(/differ in size/);
  });
});

describe("loadSpecMap without the spectrometer frequency", () => {
  it("keeps the ppm axis and refuses the B0 shift", async () => {
    const dims: [number, number, number, number] = [1, 1, 1, 8];
    const cube = await loadSpecMap(new File([specNifti(dims, () => 1, 4.1, -0.25)], "r.nii"), null, "Spectra", null);
    expect(ppmAxis(cube)[0]).toBeCloseTo(4.1, 5);
    expect(unshiftableReason(cube)).toMatch(/no spectrometer frequency/);
  });
});

describe("a Part1 run dropped as a folder", () => {
  it("stays one study and takes the WALRUS label from the copy kept before it", async () => {
    const files = [
      "run/CombinedCSI_beforeWalrus.mat",
      "run/AlignFreq/B0map_Hz.nii.gz",
      "run/maps/csi_template.nii.gz",
      "run/maps/Orig_SpatialRegu/NAA_amp_map.nii.gz",
      "run/maps/Orig_SpatialRegu/NAA_sd_map.nii.gz",
      "run/maps/SpecMap_Raw_real.nii.gz",
      "run/maps/SpecMap_Processed_real.nii.gz",
      "run/maps/SpecMap_Processed_imag.nii.gz",
    ].map((p) => file(p));
    const pkgs = groupFilesByStudy(await classify(files));
    expect(pkgs.map((p) => p.name)).toEqual(["run"]);
    const g = group(pkgs[0].files);
    expect([...g.maps.keys()].sort()).toEqual(["B0map_Hz", "NAA_sd_walrus", "NAA_walrus"]);
    expect([...g.spectra.keys()].sort()).toEqual(["Spectra_unprocessed", "Spectra_walrus"]);
    expect(
      g.spectra
        .get("Spectra_walrus")!
        .map((cf) => cf.specmapPart)
        .sort(),
    ).toEqual(["imag", "real"]);
  });

  const parametersMat = (method: string, larmorHz: number) =>
    writeMatFile({
      Par: {
        Flags: { LipidDecon_flag: 1, AlignFreq_flag: 1 },
        Settings: { LipidDecon_MethodAndNoOfLoops: method },
        CSI: { LarmorFreq: larmorHz },
      },
    }).buffer;

  it("keeps two runs apart when one of them was chosen without its maps folder", async () => {
    const res = await classify([
      file("a/maps/SpecMap_PHIVEFit_real.nii.gz"),
      file("a/Parameters.mat", parametersMat("WALRUS 1", 297221816)),
      file("b/SpecMap_SpatialReguFit_real.nii.gz"),
      file("b/Parameters.mat", parametersMat("L2 10", 123255000)),
    ]);
    expect(res.map((cf) => [cf.arrayName, cf.larmorHz])).toEqual([
      ["Fits_walrus", 297221816],
      [undefined, undefined],
      ["Fits_L2", 123255000],
      [undefined, undefined],
    ]);
  });

  it("gives a run its Parameters.mat chosen loose, the run's own one first", async () => {
    const spectra = ["SpecMap_Raw_real.nii.gz", "SpecMap_Processed_real.nii.gz"].map((n) => file(`run/maps/${n}`));
    const loose = file("Parameters.mat", parametersMat("WALRUS 1", 297221816));
    const res = await classify([...spectra, loose]);
    expect(res.map((cf) => [cf.arrayName, cf.larmorHz])).toEqual([
      ["Spectra_unprocessed", 297221816],
      ["Spectra_walrus", 297221816],
      [undefined, undefined],
    ]);
    const own = file("run/Parameters.mat", parametersMat("L2 10", 123255000));
    const both = await classify([...spectra, loose, own]);
    expect(both.map((cf) => cf.arrayName)).toEqual(["Spectra_unprocessed", "Spectra_L2", undefined, undefined]);
  });

  it("takes the WALRUS label from the copy kept before it, beside spectral maps without maps/", async () => {
    const res = await classify([
      file("run/SpecMap_Raw_real.nii.gz"),
      file("run/SpecMap_Processed_real.nii.gz"),
      file("run/CombinedCSI_beforeWalrus.mat"),
    ]);
    expect(res.map((cf) => cf.arrayName)).toEqual(["Spectra_unprocessed", "Spectra_walrus", undefined]);
  });

  it("leaves a run alone with the metadata of an LCModel-only sibling", async () => {
    const coord = file("b/spectra/CoordFiles/NoName_x01_y01_z01.coord");
    const a = await classify([
      file("a/maps/SpecMap_Processed_real.nii.gz"),
      file("a/CombinedCSI_beforeWalrus.mat"),
      file("b/Parameters.mat", parametersMat("L2 10", 123255000)),
      coord,
    ]);
    expect([a[0].arrayName, a[0].larmorHz]).toEqual(["Spectra_walrus", null]);
    const studies = groupFilesByStudy(a).map((p) => p.files.map((cf) => cf.file.webkitRelativePath).sort());
    expect(studies.sort()).toEqual([
      ["a/CombinedCSI_beforeWalrus.mat", "a/maps/SpecMap_Processed_real.nii.gz"],
      ["b/Parameters.mat", "b/spectra/CoordFiles/NoName_x01_y01_z01.coord"],
    ]);
    const b = await classify([
      file("a/maps/SpecMap_Processed_real.nii.gz"),
      file("b/CombinedCSI_beforeWalrus.mat"),
      coord,
    ]);
    expect(b[0].arrayName).toBe("Spectra");
  });

  it("leaves spectral maps in a folder of their own alone with a sibling run's metadata", async () => {
    const res = await classify([
      file("a/SpecMap_Raw_real.nii.gz"),
      file("a/SpecMap_Processed_real.nii.gz"),
      file("b/Parameters.mat", parametersMat("L2 10", 123255000)),
      file("b/spectra/CoordFiles/NoName_x01_y01_z01.coord"),
    ]);
    expect(res.slice(0, 2).map((cf) => [cf.arrayName, cf.larmorHz])).toEqual([
      ["Spectra_unprocessed", null],
      ["Spectra", null],
    ]);
    expect(groupFilesByStudy(res).map((p) => p.name)).toHaveLength(2);
  });

  it("reads the maps folder and loose spectral maps with the drop's Parameters.mat as one run", async () => {
    const params = { buffer: parametersMat("WALRUS 1", 297221816) };
    const files = [
      file("maps/Orig_SpatialRegu/NAA_amp_map.nii.gz"),
      file("maps/Orig_PHIVE/NAA_amp_map.nii.gz"),
      file("SpecMap_Processed_real.nii.gz"),
      file("SpecMap_PHIVEFit_real.nii.gz"),
      file("Parameters.mat", params.buffer),
    ];
    const res = await classify(files);
    expect(res.map((cf) => cf.arrayName)).toEqual([
      "NAA_walrus_spreg",
      "NAA_walrus_phive",
      "Spectra_walrus",
      "Fits_walrus_phive",
      undefined,
    ]);
    expect(res[2].larmorHz).toBe(297221816);
  });

  it("marks LCModel's maps beside a fitter's and keeps both spectra without lipid removal", async () => {
    const files = [
      "run/maps/Orig/Glu_amp_map.mnc",
      "run/maps/Orig_PHIVE/Glu_amp_map.nii.gz",
      "run/maps/SpecMap_Raw_real.nii.gz",
      "run/maps/SpecMap_Processed_real.nii.gz",
    ].map((p) => file(p));
    const g = group(groupFilesByStudy(await classify(files))[0].files);
    expect([...g.maps.keys()].sort()).toEqual(["Glu", "Glu_lcmodel"]);
    expect([...g.spectra.keys()].sort()).toEqual(["Spectra", "Spectra_unprocessed"]);
  });
});

// The names an rc21 container run writes (Part1's run_deepmrsi.py at the rc21 pin): the
// Julia route with its raw spectra, the MATLAB route without them. Dropped without
// Parameters.mat and without the copy kept before WALRUS, as a run's maps folder often is.
describe("an rc21 container run without Parameters.mat", () => {
  const rc21 = (raw: boolean) =>
    [
      "sub-01/maps/csi_template.nii.gz",
      "sub-01/maps/mask.nii.gz",
      "sub-01/maps/magnitude.nii.gz",
      "sub-01/maps/Orig_SpatialRegu/NAA_amp_map.nii.gz",
      "sub-01/maps/Orig_SpatialRegu/NAA_tCr_amp_map.nii.gz",
      "sub-01/maps/Orig_SpatialRegu/NAA_sd_map.nii.gz",
      "sub-01/maps/SpecMap_Processed_real.nii.gz",
      "sub-01/maps/SpecMap_Processed_imag.nii.gz",
      ...(raw ? ["sub-01/maps/SpecMap_Raw_real.nii.gz", "sub-01/maps/SpecMap_Raw_imag.nii.gz"] : []),
      ...["Input", "Fit", "Baseline"].flatMap((k) =>
        ["real", "imag"].map((p) => `sub-01/maps/SpecMap_SpatialRegu${k}_${p}.nii.gz`),
      ),
    ].map((p) => file(p));

  for (const raw of [true, false]) {
    it(`shows the fit over the processed spectra (${raw ? "Julia" : "MATLAB"} route)`, async () => {
      const res = await classify(rc21(raw));
      const g = group(groupFilesByStudy(res)[0].files);
      const names = [...g.spectra.keys()].sort();
      expect(names).toEqual([
        "Baselines",
        "Fits",
        "Spectra",
        ...(raw ? ["Spectra_unprocessed"] : []),
        "Spectra_window",
      ]);
      expect([...g.maps.keys()].sort()).toEqual(["NAA", "NAA_sd", "NAA_tCr"]);
      const cat = spectrumCatalog(names, FITTER_LABELS);
      expect([...defaultSelection(cat)]).toEqual(["Spectra", "Fits", "Baselines"]);
      expect(cat.find((s) => s.kind === "fit")?.full).toBe("Spectra");
      // Without Parameters.mat nothing says whether Part1 aligned the frequency.
      const processed = res.find((cf) => cf.file.name === "SpecMap_Processed_real.nii.gz");
      expect(processed?.b0Corrected).toBeNull();
      if (raw) expect(res.find((cf) => cf.file.name === "SpecMap_Raw_real.nii.gz")?.b0Corrected).toBe(false);
    });
  }
});

// Part2's CreateSpectralNiftiMap.m (its -S option): LCModel's input, fit and baseline as real
// 4D NIfTI, beside optional per-metabolite curves and raw spectra, in a run that may hold a
// deep fitter's spectral maps as well.
describe("Part2's LCModel spectral maps", () => {
  it("reads input, fit and baseline as a real-only series, and leaves the other spectral maps out", () => {
    expect(part1Role("r/maps/SpecMap_LCMFit.nii.gz")).toEqual({
      kind: "specmap",
      run: "r",
      series: "LCMFit",
      part: "real",
    });
    expect(part1Role("r/maps/SpecMap_LCMInput.nii")).toMatchObject({ series: "LCMInput", part: "real" });
    expect(part1Role("r/maps/SpecMap_raw_csi_real.nii.gz")).toEqual({ kind: "unshown", run: "r" });
    expect(part1Role("r/maps/SpecMap_raw_csi_abs.nii.gz")).toEqual({ kind: "unshown", run: "r" });
    expect(part1Role("r/maps/SpecMap_NAA.nii.gz")).toEqual({ kind: "unshown", run: "r" });
    expect(part1Role("r/maps/SpecMap_Raw_real.nii.gz")).toMatchObject({ kind: "specmap", series: "Raw" });
  });

  it("names them LCModel's, apart from a deep fitter's window, fit and baseline", () => {
    const lcm = (series: string, settings: Part1Settings, fitters: ReadonlySet<"spreg" | "phive">) =>
      part1SeriesName(part1Role(`r/maps/SpecMap_${series}.nii.gz`)!, settings, fitters, { deepMaps: true });
    const none = { ...walrus, suppression: "" };
    const one = new Set(["spreg"] as const);
    expect(lcm("LCMInput", none, one)).toBe("Spectra_window_lcmodel");
    expect(lcm("LCMFit", none, one)).toBe("Fits_lcmodel");
    expect(lcm("LCMBaseline", walrus, new Set(["spreg", "phive"] as const))).toBe("Baselines_walrus_lcmodel");
    expect(lcm("SpatialReguFit_real", none, one)).toBe("Fits");
    // Beside LCModel's spectral maps a single deep fitter names its series.
    const beside = part1SeriesName(part1Role("r/maps/SpecMap_SpatialReguFit_real.nii.gz")!, none, one, {
      deepMaps: true,
      lcmSpecMaps: true,
    });
    expect(beside).toBe("Fits_spreg");
  });

  it("pairs LCModel's fit with its own input and the processed spectra, beside a deep fitter's", async () => {
    const res = await classify(
      [
        "run/maps/SpecMap_Processed_real.nii.gz",
        "run/maps/SpecMap_Processed_imag.nii.gz",
        "run/maps/SpecMap_SpatialReguInput_real.nii.gz",
        "run/maps/SpecMap_SpatialReguFit_real.nii.gz",
        "run/maps/SpecMap_SpatialReguBaseline_real.nii.gz",
        "run/maps/SpecMap_LCMInput.nii.gz",
        "run/maps/SpecMap_LCMFit.nii.gz",
        "run/maps/SpecMap_LCMBaseline.nii.gz",
        "run/maps/SpecMap_NAA.nii.gz",
        "run/maps/SpecMap_raw_csi_real.nii.gz",
      ].map((p) => file(p)),
    );
    const g = group(groupFilesByStudy(res)[0].files);
    expect([...g.spectra.keys()].sort()).toEqual([
      "Baselines_lcmodel",
      "Baselines_spreg",
      "Fits_lcmodel",
      "Fits_spreg",
      "Spectra",
      "Spectra_window_lcmodel",
      "Spectra_window_spreg",
    ]);
    expect(g.unshown.sort()).toEqual(["SpecMap_NAA.nii.gz", "SpecMap_raw_csi_real.nii.gz"]);
    expect(g.ignored).toBe(0);
    const cat = spectrumCatalog(g.spectra.keys(), FITTER_LABELS);
    const lcFit = cat.find((s) => s.key === "Fits_lcmodel")!;
    expect([lcFit.label, lcFit.full]).toEqual(["Fit (LCModel)", "Spectra"]);
    expect(cat.find((s) => s.key === "residual:Fits_lcmodel")?.input).toBe("Spectra_window_lcmodel");
    expect(cat.find((s) => s.key === "Fits_spreg")?.label).toBe("Fit (SpatialRegu)");
    expect([...defaultSelection(cat)]).toEqual(["Spectra", "Fits_spreg", "Baselines_spreg"]);
  });

  it("loads a real-only map on its descending ppm axis", async () => {
    const dims: [number, number, number, number] = [3, 2, 2, 6];
    const cube = await loadSpecMap(
      new File([specNifti(dims, (x, y, z, t) => 100 * x + 10 * y + z + t / 10, 4.2, -0.005563)], "fit.nii"),
      null,
      "Fits_lcmodel",
      null,
    );
    expect(ppmAxis(cube)[0]).toBeCloseTo(4.2, 5);
    expect(ppmAxis(cube)[5]).toBeCloseTo(4.2 - 5 * 0.005563, 5);
    const s = await voxelSpectrum(cube, 2, 1, 1);
    expect(Array.from(s.real).map((v) => +v.toFixed(3))).toEqual([211, 211.1, 211.2, 211.3, 211.4, 211.5]);
    expect(Array.from(s.imag)).toEqual([0, 0, 0, 0, 0, 0]);
  });
});
