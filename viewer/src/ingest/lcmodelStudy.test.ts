import { describe, it, expect, vi, afterEach } from "vitest";
import { chooseSpectralSource, loadLcmodelStudy } from "./lcmodelStudy";
import { coordFile, PPM_START, PPM_STEP, ppmValues, type CoordOptions } from "./lcmodelFixture";
import { writeMatFile } from "./matfileFixture";
import { ppmAxis, voxelSpectrum } from "./spectra";
import { applyAffine, type Vec3 } from "./affine";
import { float32NiftiFile, niftiGrid, readNiftiBuffer } from "./nifti";
import { mincToNifti } from "./minc";
import { pickedCubeVoxel } from "./seriesVoxel";
import { archiveFile, tarGzBytes, zipBytes } from "./archiveFixture";
import { coordArchive } from "./coordArchive";
import floatSlices from "./fixtures/minc/float_slices.mnc?inline";

/** A Parameters.mat carrying just the Par.CSI fields the geometry comes from. */
function parametersFile(n: [number, number, number], fov: [number, number, number]): File {
  const bytes = writeMatFile({
    Par: {
      CSI: {
        nFreqEnc: n[0],
        nPhasEnc: n[1],
        nPartEnc: n[2],
        FoV_Read: fov[0],
        FoV_Phase: fov[1],
        FoV_Partition: fov[2],
      },
    },
  });
  return new File([bytes], "Parameters.mat");
}

describe("loadLcmodelStudy", () => {
  it("reassembles the coords into Spectra / Fits / Baselines cubes", async () => {
    const load = await loadLcmodelStudy([coordFile("NoName_x07_y06_z02", 1), coordFile("NoName_x08_y07_z03", 2)]);
    expect([...load.cubes.keys()]).toEqual(["Spectra", "Fits", "Baselines"]);
    expect(load.files).toBe(2);
    expect(load.voxels).toBe(2);
    expect(load.skipped).toEqual([]);
    // LCModel counts from 1, so the index grid runs 1..max on each axis.
    for (const cube of load.cubes.values()) {
      expect(cube.shape).toEqual([8, 7, 3, 4]);
    }
  });

  it("puts each voxel's curves at its own index, real-valued", async () => {
    const load = await loadLcmodelStudy([coordFile("NoName_x07_y06_z02", 1), coordFile("NoName_x08_y07_z03", 2)]);
    const spectra = load.cubes.get("Spectra")!;
    const fits = load.cubes.get("Fits")!;
    const baselines = load.cubes.get("Baselines")!;

    const s = await voxelSpectrum(spectra, 6, 5, 1); // = x07_y06_z02
    expect(Array.from(s.real)).toEqual([1, 1, 1, 1]);
    expect(Array.from(s.imag)).toEqual([0, 0, 0, 0]);
    expect(Array.from((await voxelSpectrum(fits, 7, 6, 2)).real)).toEqual([20, 20, 20, 20]);
    expect(Array.from((await voxelSpectrum(baselines, 7, 6, 2)).real)).toEqual([200, 200, 200, 200]);
    // A voxel LCModel did not fit reads as absent, not as a flat zero line
    // indistinguishable from a fitted voxel with no signal.
    expect(Array.from((await voxelSpectrum(spectra, 0, 0, 0)).real)).toEqual([NaN, NaN, NaN, NaN]);
  });

  it("reproduces the file's own ppm axis on every series", async () => {
    const load = await loadLcmodelStudy([coordFile("NoName_x07_y06_z02", 1, { bins: 12 })]);
    for (const cube of load.cubes.values()) {
      const ax = ppmAxis(cube);
      expect(ax.length).toBe(12);
      for (let k = 0; k < 12; k++) {
        expect(ax[k]).toBeCloseTo(PPM_START - k * PPM_STEP, 5);
      }
    }
  });

  it("keeps each voxel's concentration table, FWHM and S/N by its grid index", async () => {
    const load = await loadLcmodelStudy([coordFile("NoName_x07_y06_z02", 1), coordFile("NoName_x08_y07_z03", 2)]);
    expect([...load.quality.keys()].sort((a, b) => a - b)).toEqual([(1 * 7 + 5) * 8 + 6, (2 * 7 + 6) * 8 + 7]);
    expect(load.quality.get((1 * 7 + 5) * 8 + 6)).toEqual({
      concentrations: [{ name: "NAA", conc: 1.22e-5, sdPercent: 85, ratio: 0 }],
      fwhmPpm: 0.056,
      snr: 3,
    });
  });

  it("places a gapped axis on the grid it came from, not on a line through its ends", async () => {
    // PPMGAP excises bins 8..12 of a 20-bin grid, so the file holds 15 values
    // that step uniformly except across the gap. Reading the step from the two
    // endpoints instead spreads them over the whole range and moves every peak
    // below the gap.
    const opts: CoordOptions = {
      bins: 20,
      omit: [8, 12],
      footer: true,
      values: (i) => i + 1,
    };
    const load = await loadLcmodelStudy([coordFile("NoName_x02_y03_z01", 1, opts)]);
    const spectra = load.cubes.get("Spectra")!;
    expect(spectra.shape[3]).toBe(20);

    const ax = ppmAxis(spectra);
    const s = await voxelSpectrum(spectra, 1, 2, 0);
    const written = ppmValues(opts);
    // Every sample reads back at the ppm the file gave it.
    for (let i = 0; i < written.length; i++) {
      const bin = ax.findIndex((p) => Math.abs(p - written[i]) < PPM_STEP / 4);
      expect(bin, `sample ${i} at ${written[i]} ppm`).toBeGreaterThanOrEqual(0);
      expect(s.real[bin]).toBe(i + 1);
    }
    // The first sample past the gap is the one an affine axis misplaces. It is
    // written at 2.9 ppm and belongs in bin 13; stitching the gap shut spreads
    // the 15 values over 4.2..2.3 and would draw it at 3.11 instead.
    expect(written[8]).toBeCloseTo(2.9, 6);
    expect(ax[13]).toBeCloseTo(2.9, 5);
    expect(s.real[13]).toBe(9);
  });

  it("reads the step past a gap that opens after the first value", async () => {
    const opts: CoordOptions = { bins: 20, omit: [1, 5], footer: true, values: (i) => i + 1 };
    const load = await loadLcmodelStudy([coordFile("NoName_x02_y03_z01", 1, opts)]);
    expect(load.skipped).toEqual([]);
    const s = await voxelSpectrum(load.cubes.get("Spectra")!, 1, 2, 0);
    expect(s.real[0]).toBe(1);
    expect(s.real[6]).toBe(2);
  });

  it("skips a voxel whose indices are not 1-based", async () => {
    const load = await loadLcmodelStudy([coordFile("NoName_x02_y03_z01", 1), coordFile("NoName_x00_y03_z01", 2)]);
    expect(load.voxels).toBe(1);
    expect(load.skipped.length).toBe(1);
    expect(load.skipped[0]).toContain("not a 1-based index");
  });

  it("leaves the excised band empty instead of joining across it", async () => {
    const load = await loadLcmodelStudy([
      coordFile("NoName_x02_y03_z01", 1, { bins: 20, omit: [8, 12], footer: true }),
    ]);
    const s = await voxelSpectrum(load.cubes.get("Spectra")!, 1, 2, 0);
    for (let k = 8; k <= 12; k++) {
      expect(s.real[k], `excised bin ${k}`).toBeNaN();
      expect(s.imag[k], `excised bin ${k}`).toBeNaN();
    }
    expect(s.real[7]).toBe(1);
    expect(s.real[13]).toBe(1);
  });

  it("takes the real spectrometer frequency from HZPPPM", async () => {
    const load = await loadLcmodelStudy([coordFile("NoName_x02_y03_z01", 1, { bins: 20, footer: true })]);
    const cube = load.cubes.get("Spectra")!;
    expect(cube.spectrometerFrequencyMhz).toBe(100);
    // The width is the reconstructed range at that frequency: 20 bins x 0.1 ppm.
    expect(cube.spectralWidthHz).toBeCloseTo(200, 6);
  });

  it("skips an unplaceable or off-axis voxel and keeps the rest", async () => {
    const nameless = new File([await coordFile("NoName", 3).text()], "spectrum.coord");
    const load = await loadLcmodelStudy([
      coordFile("NoName_x07_y06_z02", 1),
      nameless,
      coordFile("NoName_x08_y07_z03", 2, { bins: 8 }),
    ]);
    expect(load.files).toBe(3);
    expect(load.voxels).toBe(1);
    expect(load.skipped).toEqual([
      "spectrum.coord: no _x_y_z voxel indices",
      "NoName_x08_y07_z03.coord: ppm axis differs from NoName_x07_y06_z02",
    ]);
  });

  it("skips a second file for the same voxel instead of overwriting it", async () => {
    const dup = new File([await coordFile("NoName_x07_y06_z02", 9).text()], "rerun.coord");
    const load = await loadLcmodelStudy([coordFile("NoName_x07_y06_z02", 1), dup]);
    expect(load.files).toBe(2);
    expect(load.voxels).toBe(1);
    expect(load.skipped).toEqual(["rerun.coord: voxel x7 y6 z2 already loaded from NoName_x07_y06_z02.coord"]);
    // The first file stays and the second neither replaces nor blends into it.
    const s = await voxelSpectrum(load.cubes.get("Spectra")!, 6, 5, 1);
    expect(Array.from(s.real)).toEqual([1, 1, 1, 1]);
  });

  it("takes the grid and the voxel size from Parameters.mat", async () => {
    const load = await loadLcmodelStudy(
      [coordFile("NoName_x07_y06_z02", 1), coordFile("NoName_x08_y07_z03", 2)],
      parametersFile([16, 16, 5], [220, 220, 120]),
    );
    expect(load.geometry.dims).toEqual([16, 16, 5]);
    expect(load.geometry.voxelMm).toEqual([13.75, 13.75, 24]);
    expect(load.geometry.source).toBe("Parameters.mat");
    expect(load.notes).toEqual([]);
    for (const cube of load.cubes.values()) {
      expect(cube.shape).toEqual([16, 16, 5, 4]);
      // The affine carries those mm, so the crosshair reads real distances.
      expect(cube.voxelToRasMm![0]).toBeCloseTo(-13.75, 6);
      expect(cube.voxelToRasMm![10]).toBeCloseTo(24, 6);
    }
    // The voxel still lands on its own 1-based index inside the bigger grid.
    const s = await voxelSpectrum(load.cubes.get("Spectra")!, 6, 5, 1);
    expect(Array.from(s.real)).toEqual([1, 1, 1, 1]);
  });

  it("says the voxel size is unknown when no Parameters.mat is given", async () => {
    const load = await loadLcmodelStudy([coordFile("NoName_x07_y06_z02", 1)]);
    expect(load.geometry.voxelMm).toBeNull();
    expect(load.geometry.source).toBe("voxel indices");
    expect(load.notes).toEqual(["no Parameters.mat: grid taken from the voxel indices, voxel size unknown"]);
  });

  it("falls back to the index grid when Parameters.mat contradicts the coords", async () => {
    const load = await loadLcmodelStudy(
      [coordFile("NoName_x07_y06_z02", 1)],
      parametersFile([4, 4, 2], [220, 220, 120]),
    );
    expect(load.geometry.voxelMm).toBeNull();
    expect(load.geometry.dims).toEqual([7, 6, 2]);
    expect(load.notes[0]).toMatch(/declares a 4x4x2 grid but a \.coord names voxel x7/);
  });

  it("keeps the voxels when Parameters.mat is unreadable", async () => {
    const load = await loadLcmodelStudy(
      [coordFile("NoName_x07_y06_z02", 1)],
      new File(["not a MAT-file"], "Parameters.mat"),
    );
    expect(load.voxels).toBe(1);
    expect(load.geometry.voxelMm).toBeNull();
    expect(load.notes[0]).toMatch(/Parameters\.mat: mat: too short/);
  });

  it("refuses a folder with no usable coord at all", async () => {
    const junk = new File(["not a coord file"], "NoName_x07_y06_z02.coord");
    await expect(loadLcmodelStudy([junk])).rejects.toThrow(/no usable \.coord files/);
  });
});

describe("loadLcmodelStudy from archives", () => {
  const entry = async (name: string, k: number, dir = "CoordFiles/") => ({
    path: `${dir}${name}.coord`,
    data: await coordFile(name, k).text(),
  });

  it("reads archived coords after the loose ones, passing over those read already", async () => {
    const zip = zipBytes([
      await entry("NoName_x01_y01_z01", 9),
      { path: "CoordFiles/NoName_x01_y01_z01.ps", data: "%!PS" },
      await entry("NoName_x02_y01_z01", 2),
    ]);
    const tgz = tarGzBytes([await entry("NoName_x02_y01_z01", 8, ""), await entry("NoName_x03_y01_z01", 3, "a/b/")]);
    const load = await loadLcmodelStudy(
      [coordFile("NoName_x01_y01_z01", 1)],
      null,
      "LCModel",
      [],
      [coordArchive(archiveFile(zip, "run/spectra/CoordFiles.zip")), coordArchive(archiveFile(tgz, "run/more.tar.gz"))],
    );
    expect(load.files).toBe(3);
    expect(load.voxels).toBe(3);
    expect(load.skipped).toEqual([]);
    expect(load.archives).toEqual([
      { name: "CoordFiles.zip", coords: 1, duplicates: 1 },
      { name: "more.tar.gz", coords: 1, duplicates: 1 },
    ]);
    const cube = load.cubes.get("Spectra")!;
    for (const [x, k] of [
      [0, 1],
      [1, 2],
      [2, 3],
    ]) {
      expect(Array.from((await voxelSpectrum(cube, x, 0, 0)).real)).toEqual([k, k, k, k]);
    }
  });

  it("keeps what a broken archive gave before it broke, and says so", async () => {
    const entries = [];
    for (let x = 1; x <= 40; x++) entries.push(await entry(`NoName_x${String(x).padStart(2, "0")}_y01_z01`, x));
    const tgz = tarGzBytes(entries);
    const cut = archiveFile(tgz.subarray(0, tgz.length >> 1), "CoordFiles.tar.gz");
    const load = await loadLcmodelStudy([], null, "LCModel", [], [coordArchive(cut)]);
    expect(load.voxels).toBeGreaterThan(0);
    expect(load.voxels).toBeLessThan(40);
    expect(load.archives[0].coords).toBe(load.voxels);
    expect(load.notes).toContainEqual(expect.stringMatching(/^CoordFiles\.tar\.gz: .*; \d+ \.coord read from it/));
  });

  it("says when an archive held no .coord entry after all", async () => {
    const tar = archiveFile(tarGzBytes([{ path: "maps/mask.nii", data: "m" }]), "run.tar.gz");
    const load = await loadLcmodelStudy([coordFile("NoName_x01_y01_z01", 1)], null, "LCModel", [], [coordArchive(tar)]);
    expect(load.archives).toEqual([{ name: "run.tar.gz", coords: 0, duplicates: 0 }]);
    expect(load.notes).toContain("run.tar.gz: no .coord entries");
  });

  it("names the broken archive when it leaves no voxel", async () => {
    const zip = archiveFile(new Uint8Array(64), "CoordFiles.zip");
    await expect(loadLcmodelStudy([], null, "LCModel", [], [coordArchive(zip)])).rejects.toThrow(
      /no usable \.coord files \(0 seen, 0 skipped\); CoordFiles\.zip: no zip directory/,
    );
  });
});

/** An affine with the grid's x and y mirrored, tilted 23 degrees about x and
 *  off the origin, like a Part1 grid template of an oblique slab. */
function tiltedAffine(mm: Vec3, origin: Vec3): Float64Array {
  const c = Math.cos((23 * Math.PI) / 180);
  const s = Math.sin((23 * Math.PI) / 180);
  return new Float64Array([
    -mm[0],
    0,
    0,
    origin[0],
    0,
    -mm[1] * c,
    -mm[2] * s,
    origin[1],
    0,
    -mm[1] * s,
    mm[2] * c,
    origin[2],
    0,
    0,
    0,
    1,
  ]);
}

function template(name: string, dims: Vec3, affine: Float64Array): File {
  const file = float32NiftiFile(new Float32Array(dims[0] * dims[1] * dims[2]), dims, affine, name);
  return new File([file], `${name}.nii`);
}

describe("loadLcmodelStudy placement", () => {
  afterEach(() => vi.unstubAllGlobals());
  const coords = () => [coordFile("NoName_x07_y06_z02", 1), coordFile("NoName_x08_y07_z03", 2)];
  const params = () => parametersFile([16, 16, 5], [220, 220, 120]);
  const csi = tiltedAffine([13.75, 13.75, 24], [103, 120, -30]);

  it("tries a run's other grid files after all its templates", async () => {
    const elsewhere = tiltedAffine([13.75, 13.75, 24], [-50, 10, 0]);
    const load = await loadLcmodelStudy(coords(), params(), "LCModel", [
      [template("SpecMap_LCMFit", [16, 16, 5], elsewhere), template("mask_zf", [16, 16, 5], csi)],
    ]);
    expect(load.geometry.placedBy).toBe("mask_zf.nii");
  });

  it("places the grid where its csi_template is, for the volume and the picks", async () => {
    const load = await loadLcmodelStudy(coords(), params(), "LCModel", [[template("csi_template", [16, 16, 5], csi)]]);
    expect(load.geometry.placedBy).toBe("csi_template.nii");
    expect(load.notes).toEqual([]);
    const cube = load.cubes.get("Spectra")!;
    // The header stores float32, so the template's affine comes back rounded.
    csi.forEach((v, i) => expect(cube.voxelToRasMm![i]).toBeCloseTo(v, 4));
    expect(Array.from(niftiGrid(await readNiftiBuffer(load.baseImage)).affine)).toEqual(Array.from(cube.voxelToRasMm!));

    // A click where the template (and every map on its grid) shows x08 y07 z03,
    // a third of a voxel off its centre, reads that voxel's spectrum.
    const mm = applyAffine(cube.voxelToRasMm!, [7.3, 6.3, 1.7]);
    const { index } = pickedCubeVoxel(null, cube, { mm, voxel: [0, 0, 0], dims: [16, 16, 5] });
    expect(index).toEqual([7, 6, 2]);
    expect((await voxelSpectrum(cube, ...index!)).real[0]).toBe(2);
  });

  it("takes csi_template over its variants and mask, and mask when it is the only one", async () => {
    const elsewhere = tiltedAffine([13.75, 13.75, 24], [0, 0, 0]);
    const mask = template("mask", [16, 16, 5], elsewhere);
    const both = await loadLcmodelStudy(coords(), params(), "LCModel", [
      [mask, template("csi_template_zf", [16, 16, 5], elsewhere), template("csi_template", [16, 16, 5], csi)],
    ]);
    expect(both.geometry.placedBy).toBe("csi_template.nii");
    const only = await loadLcmodelStudy(coords(), params(), "LCModel", [[mask]]);
    expect(only.geometry.placedBy).toBe("mask.nii");
  });

  it("tries the groups in turn: a later group places the grid only when no earlier one can", async () => {
    const elsewhere = tiltedAffine([13.75, 13.75, 24], [0, 0, 0]);
    const own = template("mask", [16, 16, 5], csi);
    const other = template("csi_template", [16, 16, 5], elsewhere);
    const first = await loadLcmodelStudy(coords(), params(), "LCModel", [[own], [other]]);
    expect(first.geometry.placedBy).toBe("mask.nii");
    const wrongGrid = template("csi_template", [32, 32, 10], csi);
    const fallback = await loadLcmodelStudy(coords(), params(), "LCModel", [[wrongGrid], [other]]);
    expect(fallback.geometry.placedBy).toBe("csi_template.nii");
    fallback.cubes.get("Spectra")!.voxelToRasMm!.forEach((v, i) => expect(v).toBeCloseTo(elsewhere[i], 4));
  });

  it("skips a template on another grid and says the volume is centred without one", async () => {
    const load = await loadLcmodelStudy(coords(), params(), "LCModel", [
      [template("csi_template_zf", [32, 32, 10], csi)],
    ]);
    expect(load.geometry.placedBy).toBeNull();
    expect(load.cubes.get("Spectra")!.voxelToRasMm![3]).toBeCloseTo(7.5 * 13.75, 6);
    expect(load.notes).toEqual([
      "no grid template on the 16x16x5 grid: the volume is centred on the origin, so maps and anatomy do not line up with it",
    ]);
  });

  it("passes over a template whose affine is singular", async () => {
    const flat = template("csi_template", [16, 16, 5], new Float64Array(16));
    const load = await loadLcmodelStudy(coords(), params(), "LCModel", [[flat, template("mask", [16, 16, 5], csi)]]);
    expect(load.geometry.placedBy).toBe("mask.nii");
    expect(load.notes).toEqual(["csi_template.nii: its affine is not invertible"]);
  });

  it("takes matrix, voxel size and placement from the template without Parameters.mat", async () => {
    const load = await loadLcmodelStudy(coords(), null, "LCModel", [
      [template("mask", [16, 16, 5], tiltedAffine([1, 1, 1], [0, 0, 0])), template("csi_template", [16, 16, 5], csi)],
    ]);
    expect(load.geometry.placedBy).toBe("csi_template.nii");
    expect(load.geometry.source).toBe("csi_template.nii");
    expect(load.geometry.dims).toEqual([16, 16, 5]);
    load.geometry.voxelMm!.forEach((v, i) => expect(v).toBeCloseTo([13.75, 13.75, 24][i], 4));
    expect(load.notes).toEqual(["placed by csi_template.nii; no Parameters.mat, matrix from the template"]);
    const cube = load.cubes.get("Spectra")!;
    expect(cube.shape).toEqual([16, 16, 5, 4]);
    csi.forEach((v, i) => expect(cube.voxelToRasMm![i]).toBeCloseTo(v, 4));
    const mm = applyAffine(csi, [7.3, 6.3, 1.7]);
    const { index } = pickedCubeVoxel(null, cube, { mm, voxel: [0, 0, 0], dims: [16, 16, 5] });
    expect(index).toEqual([7, 6, 2]);
    expect((await voxelSpectrum(cube, ...index!)).real[0]).toBe(2);
  });

  it("takes the template that holds every fitted voxel when Parameters.mat contradicts the coords", async () => {
    const load = await loadLcmodelStudy(coords(), parametersFile([4, 4, 2], [220, 220, 120]), "LCModel", [
      [template("csi_template", [8, 7, 2], csi), template("mask", [8, 7, 3], csi)],
    ]);
    expect(load.geometry.placedBy).toBe("mask.nii");
    expect(load.geometry.dims).toEqual([8, 7, 3]);
    expect(load.notes).toEqual([
      "placed by mask.nii; Parameters.mat declares a 4x4x2 grid but a .coord names voxel x8 y7 z3, matrix from the template",
    ]);
  });

  it("keeps the index grid when no template holds every fitted voxel", async () => {
    const load = await loadLcmodelStudy(coords(), null, "LCModel", [[template("csi_template", [8, 6, 3], csi)]]);
    expect(load.geometry.placedBy).toBeNull();
    expect(load.geometry.voxelMm).toBeNull();
    expect(load.geometry.dims).toEqual([8, 7, 3]);
    expect(load.notes).toEqual([
      "no grid template holds voxel x8 y7 z3",
      "no Parameters.mat: grid taken from the voxel indices, voxel size unknown",
    ]);
  });

  it("reads a MINC template in the MINC build only", async () => {
    const mnc = () => new File([floatSlicesBytes()], "csi_template.mnc");
    const { dims, affine } = niftiGrid(await readNiftiBuffer(await mincToNifti(mnc())));
    const at = (d: number) => parametersFile(dims, [d * dims[0], d * dims[1], d * dims[2]]);
    const one = [coordFile("NoName_x01_y01_z01", 1)];
    const load = await loadLcmodelStudy(one, at(1), "LCModel", [[mnc()]]);
    expect(load.geometry.placedBy).toBe("csi_template.mnc");
    expect(Array.from(load.cubes.get("Spectra")!.voxelToRasMm!)).toEqual(Array.from(affine));

    vi.stubGlobal("__MINC__", false);
    const plain = await loadLcmodelStudy(one, at(1), "LCModel", [[mnc()]]);
    expect(plain.geometry.placedBy).toBeNull();
    expect(plain.notes[0]).toContain("(MINC templates need the MINC build)");
  });
});

function floatSlicesBytes(): Uint8Array<ArrayBuffer> {
  return Uint8Array.from(atob(floatSlices.split(",")[1]), (c) => c.charCodeAt(0));
}

describe("chooseSpectralSource", () => {
  it("prefers the series cubes when any of them loaded", () => {
    expect(chooseSpectralSource(["Spectra", "Fits", "Baselines"], 0)).toBe("series");
    // A folder holding BOTH layouts: Part1's CoordFiles sit under the same
    // spectra/ directory a NIfTI bundle uses, so both are classified. Reaching
    // for the LCModel branch here is what discarded the real series.
    expect(chooseSpectralSource(["Spectra", "Fits", "Baselines"], 44)).toBe("series");
  });

  it("uses the LCModel fits only when no series loaded", () => {
    expect(chooseSpectralSource([], 44)).toBe("lcmodel");
    expect(chooseSpectralSource([], 0)).toBe("none");
  });

  it("reads LCModel's spectral maps without the .coord files, and the .coord files when both are there", () => {
    const lcm = ["Spectra_window_lcmodel", "Fits_lcmodel", "Baselines_lcmodel"];
    expect(chooseSpectralSource(lcm, 0)).toBe("series");
    expect(chooseSpectralSource(lcm, 44)).toBe("lcmodel");
    expect(chooseSpectralSource([...lcm, "Spectra_walrus"], 44)).toBe("series");
  });
});
