import { describe, it, expect } from "vitest";
import {
  ppmAxis,
  ppmAxisParams,
  resampleOntoPpm,
  mmToCube,
  anatomicalVoxelToCube,
  loadGridGeometry,
  mmToCubeViaGrid,
  checkSpectralGrids,
  loadSpectraCube,
  voxelSpectrum,
  type SpectraCube,
} from "./spectra";
import { testCube } from "./cubeFixture";
import {
  ascii,
  bytes,
  classicImageSlice,
  el,
  elLong,
  fileFromBytes,
  part10,
  sq1,
  spectroscopyFile,
  sqItem,
  u16,
  u32,
} from "./dicomFixture";

const cube = testCube;

// step = sw / (T * f0) = 400 / (4 * 100) = 1 ppm/point; half = 2; ref = 4.7
const C = cube({
  shape: [1, 1, 1, 4],
  spectralWidthHz: 400,
  spectrometerFrequencyMhz: 100,
  referencePpm: 4.7,
});

describe("ppmAxis", () => {
  it("runs high->low about the reference", () => {
    const ax = Array.from(ppmAxis(C));
    expect(ax[0]).toBeCloseTo(6.7, 6);
    expect(ax[1]).toBeCloseTo(5.7, 6);
    expect(ax[2]).toBeCloseTo(4.7, 6);
    expect(ax[3]).toBeCloseTo(3.7, 6);
  });
});

describe("resampleOntoPpm", () => {
  it("is identity (within Float32 rounding) when axes match", () => {
    const ax = ppmAxis(C);
    const src = { real: Float32Array.from([1, 2, 3, 4]), imag: Float32Array.from([5, 6, 7, 8]) };
    const out = resampleOntoPpm(src, C, ax);
    // ax is Float32, so re-inverting it lands a hair off integer indices — the
    // linear interpolation reproduces the samples to ~1e-5, not bit-exact.
    [1, 2, 3, 4].forEach((v, i) => expect(out.real[i]).toBeCloseTo(v, 4));
    [5, 6, 7, 8].forEach((v, i) => expect(out.imag[i]).toBeCloseTo(v, 4));
  });

  it("keeps samples beside a NaN gap when both axes are the same grid", () => {
    // 0.1 ppm is not a float32 value, so the re-inverted index lands a hair off
    // the integer and plain interpolation would pull the NaN into bins 7 and 13.
    const G = cube({ shape: [1, 1, 1, 20], spectralWidthHz: 200, spectrometerFrequencyMhz: 100, referencePpm: 4.7 });
    const real = Float32Array.from({ length: 20 }, (_, k) => (k >= 8 && k <= 12 ? NaN : k + 1));
    const out = resampleOntoPpm({ real, imag: new Float32Array(20) }, G, ppmAxis(G));
    expect(out.real[7]).toBe(8);
    expect(out.real[13]).toBe(14);
    for (let k = 8; k <= 12; k++) expect(out.real[k]).toBeNaN();
  });

  it("emits NaN for target points outside the source range", () => {
    const src = { real: Float32Array.from([1, 2, 3, 4]), imag: Float32Array.from([0, 0, 0, 0]) };
    const out = resampleOntoPpm(src, C, Float32Array.from([100]));
    expect(Number.isNaN(out.real[0])).toBe(true);
  });
});

describe("mmToCube", () => {
  const identity = Float64Array.from([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
  const geomCube = cube({ shape: [4, 4, 4, 8], rasMmToVoxel: identity });

  it("rounds mm to the nearest in-range voxel", () => {
    expect(mmToCube(geomCube, [1, 2, 3])).toEqual([1, 2, 3]);
  });
  it("returns null outside the cube", () => {
    expect(mmToCube(geomCube, [10, 0, 0])).toBeNull();
  });
  it("returns null without an affine", () => {
    expect(mmToCube(cube({ shape: [4, 4, 4, 8], rasMmToVoxel: null }), [0, 0, 0])).toBeNull();
  });
});

describe("anatomicalVoxelToCube", () => {
  const geomCube = cube({ shape: [4, 4, 4, 8] });
  it("flips X/Y to match the affine-based mapping", () => {
    expect(anatomicalVoxelToCube([0, 0, 0], [4, 4, 4], geomCube)).toEqual([3, 3, 0]);
  });
  it("returns null for degenerate dims", () => {
    expect(anatomicalVoxelToCube([0, 0, 0], [0, 4, 4], geomCube)).toBeNull();
  });
});

describe("checkSpectralGrids", () => {
  /**
   * A cube whose every voxel holds `support` nonzero samples followed by
   * bit-exact zeros, which is what end-padding a short FID looks like.
   */
  function paddedCube(T: number, support: number): SpectraCube {
    const X = 4,
      Y = 4,
      Z = 2;
    const buf = new ArrayBuffer(X * Y * Z * T * 8);
    const dv = new DataView(buf);
    for (let v = 0; v < X * Y * Z; v++) {
      for (let i = 0; i < support; i++) {
        dv.setFloat32((v * T + i) * 8, 1 + i, true);
        dv.setFloat32((v * T + i) * 8 + 4, 2 + i, true);
      }
    }
    const bytes = new Uint8Array(buf);
    const file = {
      name: "x.dcm",
      size: bytes.length,
      slice: (a: number, b: number) => ({
        arrayBuffer: async () => bytes.slice(a, b).buffer,
      }),
    } as unknown as File;
    return cube({ shape: [X, Y, Z, T], file, dataOffset: 0 });
  }

  it("flags a windowed series whose FID is end-padded (the 3T case)", async () => {
    const w = await checkSpectralGrids(
      new Map([
        ["Spectra", paddedCube(512, 390)],
        ["Fits_walinet", paddedCube(512, 137)],
      ]),
    );
    expect(w).toMatch(/Fits_walinet \(137\/512\)/);
    expect(w).toMatch(/raw/);
  });

  it("stays silent when the window fills the array (the well-formed case)", async () => {
    expect(
      await checkSpectralGrids(
        new Map([
          ["Spectra", paddedCube(1024, 840)],
          ["Spectra_window_walinet", paddedCube(1024, 1024)],
          ["Fits_walinet", paddedCube(1024, 1024)],
          ["Baselines_walinet", paddedCube(1024, 1024)],
        ]),
      ),
    ).toBeNull();
  });

  it("never flags the full-length series, however short its FID", async () => {
    expect(
      await checkSpectralGrids(
        new Map([
          ["Spectra", paddedCube(512, 100)],
          ["Spectra_walinet", paddedCube(512, 100)],
        ]),
      ),
    ).toBeNull();
  });

  it("names every affected series", async () => {
    const w = await checkSpectralGrids(
      new Map([
        ["Spectra_window_walinet", paddedCube(512, 137)],
        ["Fits_walinet", paddedCube(512, 137)],
        ["Baselines_walinet", paddedCube(512, 137)],
      ]),
    );
    for (const n of ["Spectra_window_walinet", "Fits_walinet", "Baselines_walinet"]) {
      expect(w).toContain(n);
    }
  });

  it("stays silent for a single-cube (DMI) study", async () => {
    expect(await checkSpectralGrids(new Map([["reco_deuterium", paddedCube(256, 60)]]))).toBeNull();
  });

  it("stays quiet rather than crying wolf when a probe is unreadable", async () => {
    const bad = cube({
      shape: [4, 4, 2, 512],
      dataOffset: 0,
      file: {
        name: "x.dcm",
        size: 10,
        slice: () => ({
          arrayBuffer: async () => {
            throw new Error("nope");
          },
        }),
      } as unknown as File,
    });
    expect(await checkSpectralGrids(new Map([["Fits_walinet", bad]]))).toBeNull();
  });
});

// --- loadGridGeometry: per-frame functional groups --------------------------
//
// The XA Enhanced MR *Image* export (PatrefImage / PrescanImage) puts
// PixelMeasures and PlaneOrientation in the PER-FRAME groups and leaves them
// out of the shared group. Reading only the shared group yields a null grid,
// which silently demotes voxel picking to the proportional fallback.

function enhancedMrFile(zs = [30, 35, 40]): File {
  const pixelMeasures = sq1(
    0x0028,
    0x9110,
    bytes(
      el(0x0018, 0x0050, "DS", ascii("5")), // SliceThickness
      el(0x0028, 0x0030, "DS", ascii("2\\3")), // PixelSpacing = [row, column]
    ),
  );
  const planeOrient = sq1(0x0020, 0x9116, el(0x0020, 0x0037, "DS", ascii("1\\0\\0\\0\\1\\0")));
  const planePos = (z: number) => sq1(0x0020, 0x9113, el(0x0020, 0x0032, "DS", ascii(`10\\20\\${z}`)));

  // Three frames, each carrying its own geometry. The shared group is present
  // but deliberately holds none of it.
  const frames = zs.map((z) => sqItem(bytes(planePos(z), planeOrient, pixelMeasures)));
  const perFrame = elLong(0x5200, 0x9230, "SQ", bytes(...frames));
  const shared = sq1(0x5200, 0x9229, el(0x0008, 0x0008, "CS", ascii("DERIVED")));

  const dataset = bytes(
    el(0x0028, 0x0008, "IS", ascii("3")), // NumberOfFrames
    el(0x0028, 0x0010, "US", u16(4)), // Rows
    el(0x0028, 0x0011, "US", u16(5)), // Columns
    shared,
    perFrame,
  );

  return fileFromBytes("PatrefImage.dcm", part10(dataset));
}

/** One slice of a classic MR Image series (VE): 5 columns, 4 rows, pixel
 *  spacing 2 (rows) by 3 (columns), 5 mm slices, axial. */
function imageSliceFile(ipp: number[]): File {
  return classicImageSlice({ ipp, spacing: [2, 3], thickness: 5, rows: 4, cols: 5 });
}

/** Siemens CSA header (SV10) holding string items. */
function csaHeader(items: Record<string, string[]>): number[] {
  const names = Object.keys(items);
  const out: number[] = bytes(ascii("SV10"), [4, 3, 2, 1], u32(names.length), u32(77));
  for (const name of names) {
    const nameBytes = new Array(64).fill(0);
    [...name].forEach((c, i) => (nameBytes[i] = c.charCodeAt(0)));
    out.push(
      ...nameBytes,
      ...u32(items[name].length),
      ...ascii("DS"),
      0,
      0,
      ...u32(3),
      ...u32(items[name].length),
      ...u32(77),
    );
    for (const v of items[name]) {
      const value = [...v].map((c) => c.charCodeAt(0)).concat(0);
      out.push(...u32(value.length), ...u32(value.length), ...u32(77), ...u32(value.length), ...value);
      while (out.length % 4 !== 0) out.push(0);
    }
  }
  return out;
}

/**
 * One slice of a classic Siemens CSA spectroscopy series (VE), 2x2 voxels of 4
 * frequency-domain points, its position and orientation only in the CSA header
 * (0029,1110). Sample t of voxel v reads 100 * slice + 10 * v + t.
 */
function csaSliceFile(slice: number, ipp: number[], stdTags = false): File {
  const f32 = (v: number) => {
    const b = new Uint8Array(4);
    new DataView(b.buffer).setFloat32(0, v, true);
    return [...b];
  };
  const data: number[] = [];
  for (let v = 0; v < 4; v++) for (let t = 0; t < 4; t++) data.push(...f32(100 * slice + 10 * v + t), ...f32(0));
  const csa = csaHeader({
    Columns: ["2"],
    Rows: ["2"],
    DataPointColumns: ["4"],
    PixelSpacing: ["3", "2"],
    SliceThickness: ["5"],
    ...(stdTags
      ? {}
      : { ImagePositionPatient: ipp.map(String), ImageOrientationPatient: ["1", "0", "0", "0", "1", "0"] }),
  });
  const dataset = bytes(
    el(0x0008, 0x0016, "UI", ascii("1.3.12.2.1107.5.9.1\0")),
    ...(stdTags
      ? [el(0x0020, 0x0032, "DS", ascii(ipp.join("\\"))), el(0x0020, 0x0037, "DS", ascii("1\\0\\0\\0\\1\\0"))]
      : []),
    elLong(0x0029, 0x1110, "OB", csa.length % 2 ? [...csa, 0] : csa),
    // Filler so the data tag sits past byte 4096; zeros never match the pattern.
    elLong(0x0029, 0x1220, "OB", new Array(4300).fill(0)),
    elLong(0x7fe1, 0x1010, "OB", data),
  );
  return fileFromBytes(`slice${slice}.IMA`, part10(dataset));
}

describe("classic CSA spectroscopy geometry", () => {
  it("reads slice position and orientation from the CSA header and orders the slices by them", async () => {
    // Given out of order: the slice at z = 35 first.
    const cube = await loadSpectraCube([csaSliceFile(1, [-10, -20, 35]), csaSliceFile(0, [-10, -20, 30])], "Spectra");
    expect(cube.shape).toEqual([2, 2, 2, 4]);
    // LPS steps (2, 0, 0), (0, 3, 0), (0, 0, 5); the stored (-10, -20, 30) is the in-plane edge, so the
    // first voxel's centre is half a voxel further, (-9, -18.5, 30). RAS negates x and y.
    expect(Array.from(cube.voxelToRasMm!, (v) => v + 0)).toEqual([
      -2, 0, 0, 9, 0, -3, 0, 18.5, 0, 0, 5, 30, 0, 0, 0, 1,
    ]);
    expect(mmToCube(cube, [7, 15.5, 35])).toEqual([1, 1, 1]);
    const s = await voxelSpectrum(cube, 1, 1, 1);
    expect(Array.from(s.real)).toEqual([130, 131, 132, 133]);
  });

  it("takes the position and orientation from the standard tags when they are there", async () => {
    const cube = await loadSpectraCube(
      [csaSliceFile(1, [-10, -20, 35], true), csaSliceFile(0, [-10, -20, 30], true)],
      "Spectra",
    );
    expect(Array.from(cube.voxelToRasMm!, (v) => v + 0)).toEqual([
      -2, 0, 0, 9, 0, -3, 0, 18.5, 0, 0, 5, 30, 0, 0, 0, 1,
    ]);
  });

  it("steps one slice thickness along the normal for a single slice", async () => {
    const cube = await loadSpectraCube([csaSliceFile(0, [-10, -20, 30])], "Spectra");
    expect(cube.voxelToRasMm![10]).toBe(5);
  });

  it("steps one slice thickness along the normal when the slices share one position", async () => {
    const cube = await loadSpectraCube([csaSliceFile(0, [-10, -20, 30]), csaSliceFile(1, [-10, -20, 30])], "Spectra");
    expect(cube.voxelToRasMm![10]).toBe(5);
  });
});

describe("chemical-shift reference by nucleus", () => {
  it("keeps a recorded reference of 0 for 31P: PCr on the carrier", async () => {
    const cube = await loadSpectraCube(spectroscopyFile({ nucleus: "31P", reference: 0 }), "Spectra");
    expect(cube).toMatchObject({ nucleus: "31P", referencePpm: 0, assumedReference: false });
  });

  it("puts a 31P series without a reference on PCr and says so", async () => {
    const cube = await loadSpectraCube(spectroscopyFile({ nucleus: "31P", reference: null }), "Spectra");
    expect(cube).toMatchObject({ nucleus: "31P", referencePpm: 0, assumedReference: true });
  });

  it("keeps 1H and 2H as they were", async () => {
    expect(await loadSpectraCube(spectroscopyFile({ reference: null }), "S")).toMatchObject({ referencePpm: 4.7 });
    const h2 = await loadSpectraCube(spectroscopyFile({ nucleus: "2H", reference: 0 }), "S");
    expect(h2).toMatchObject({ nucleus: "2H", referencePpm: 4.7, assumedReference: true });
  });
});

describe("conjugation convention", () => {
  // The scanner reconstruction conjugates every pipeline series once more,
  // cancelling the spec2nii conjugate a stock XA export would need.
  it("takes the imaginary part as stored, not conjugated", async () => {
    const cube = await loadSpectraCube(spectroscopyFile(), "Spectra");
    expect(cube.imagSign).toBe(1);
    expect(cube.isTimeDomain).toBe(false);

    const s = await voxelSpectrum(cube, 0, 0, 0);
    expect(Array.from(s.real)).toEqual([1, 2, 3, 4]);
    // Conjugating would give [-10, -20, -30, -40] and mirror the spectrum.
    expect(Array.from(s.imag)).toEqual([10, 20, 30, 40]);
  });
});

describe("loadGridGeometry", () => {
  it("reads geometry from per-frame groups when the shared group lacks it", async () => {
    const g = await loadGridGeometry([enhancedMrFile()]);
    expect(g).not.toBeNull();
    // dims are [Columns, Rows, NumberOfFrames].
    expect(g!.dims).toEqual([5, 4, 3]);

    // voxel (1,1,1) -> LPS (10+3, 20+2, 30+5) -> RAS (-13, -22, 35).
    const c = cube({ shape: [5, 4, 3, 8] });
    expect(mmToCubeViaGrid(g!, c, [-13, -22, 35])).toEqual([1, 1, 1]);
    expect(mmToCubeViaGrid(g!, c, [-10, -20, 30])).toEqual([0, 0, 0]);
  });

  it("steps one slice thickness along the normal when every frame repeats one position", async () => {
    const g = await loadGridGeometry([enhancedMrFile([30, 30, 30])]);
    const c = cube({ shape: [5, 4, 3, 8] });
    expect(mmToCubeViaGrid(g!, c, [-10, -20, 40])).toEqual([0, 0, 2]);
  });

  it("takes the first object's grid for a series of several Enhanced MR objects", async () => {
    const g = await loadGridGeometry([enhancedMrFile(), enhancedMrFile()]);
    expect(g!.dims).toEqual([5, 4, 3]);
    expect(mmToCubeViaGrid(g!, cube({ shape: [5, 4, 3, 8] }), [-13, -22, 35])).toEqual([1, 1, 1]);
  });

  it("orders a classic one-file-per-slice series along the slice normal", async () => {
    const g = await loadGridGeometry([imageSliceFile([10, 20, 35]), imageSliceFile([10, 20, 30])]);
    expect(g!.dims).toEqual([5, 4, 2]);
    const c = cube({ shape: [5, 4, 2, 8] });
    expect(mmToCubeViaGrid(g!, c, [-10, -20, 30])).toEqual([0, 0, 0]);
    expect(mmToCubeViaGrid(g!, c, [-13, -22, 35])).toEqual([1, 1, 1]);
  });

  it("gives a single classic slice its slice thickness", async () => {
    const g = await loadGridGeometry([imageSliceFile([10, 20, 30])]);
    const c = cube({ shape: [5, 4, 1, 8] });
    expect(mmToCubeViaGrid(g!, c, [-10, -20, 32])).toEqual([0, 0, 0]);
    expect(mmToCubeViaGrid(g!, c, [-10, -20, 33])).toBeNull();
  });
});

describe("ppmAxis: pipeline NIfTI grids", () => {
  // Typical 7T acquisition constants: dwelltime 360000 ns, 297.223001 MHz.
  const SW = 1e9 / 360000;
  const F0 = 297.223001;

  function cube(
    T: number,
    grid: { signal_length: number; interval_a: number; interval_b: number },
    ppmIncreasesWithIndex: boolean,
  ): SpectraCube {
    return {
      name: "t",
      shape: [1, 1, 1, T],
      grid: { ...grid, dwelltime_ns: 360000 },
      spectrometerFrequencyMhz: F0,
      referencePpm: 4.7,
      spectralWidthHz: SW,
      isTimeDomain: false,
      ppmIncreasesWithIndex,
      imagSign: 1,
      voxelToRasMm: null,
      rasMmToVoxel: null,
      file: new File([], "t"),
      dataOffset: 0,
    } as SpectraCube;
  }

  it("puts NAA at 2.0 ppm on the full 840-point series", () => {
    // Index 177 of this axis sits at 2.0 ppm, where NAA belongs.
    const ax = ppmAxis(cube(840, { signal_length: 840, interval_a: 0, interval_b: 840 }, true));
    expect(ax[177]).toBeCloseTo(2.0, 1);
    expect(ax.length).toBe(840);
  });

  it("confines the 137-point model window to 1.82-4.10 ppm", () => {
    // A model window of signal_length 558, interval [107, 244): the axis takes
    // the parent grid's step, not one spread over the window's own length.
    const ax = ppmAxis(cube(137, { signal_length: 558, interval_a: 107, interval_b: 244 }, true));
    expect(ax.length).toBe(137);
    expect(ax[0]).toBeCloseTo(1.82, 2);
    expect(ax[136]).toBeCloseTo(4.1, 2);
  });

  it("keeps water at 4.7 ppm after an 840-point FID is padded to 1024", () => {
    // A time-domain FID zero-filled from 840 to 1024 points moves water from
    // index 418 to 418*1024/840; the axis is built for the padded length.
    const ax = ppmAxis(cube(1024, { signal_length: 1024, interval_a: 0, interval_b: 1024 }, false));
    expect(ax[Math.round((418 * 1024) / 840)]).toBeCloseTo(4.7, 1);
    expect(ax[0]).toBeCloseTo(9.37, 1);
    expect(ax[1023]).toBeCloseTo(0.04, 1);
  });

  it("puts a windowed cube on the points of its parent grid", () => {
    const window = cube(137, { signal_length: 558, interval_a: 107, interval_b: 244 }, true);
    const parent = ppmAxis(cube(558, { signal_length: 558, interval_a: 0, interval_b: 558 }, true));
    const ax = ppmAxis(window);
    for (const k of [0, 68, 136]) expect(ax[k]).toBeCloseTo(parent[107 + k], 9);
    expect(ppmAxisParams(window).step).toBeCloseTo(SW / (558 * F0), 9);
  });

  it("resamples a windowed fit onto the ppm it was fitted at", () => {
    // A spike at local index 11 is NAA: 4.7 + (107 + 11 - 279) * step558.
    const fit = cube(137, { signal_length: 558, interval_a: 107, interval_b: 244 }, true);
    const real = new Float32Array(137);
    real[11] = 1;
    const full = ppmAxis(cube(840, { signal_length: 840, interval_a: 0, interval_b: 840 }, true));
    const r = resampleOntoPpm({ real, imag: new Float32Array(137) }, fit, full);

    let peak = -1;
    let bestv = 0;
    for (let j = 0; j < full.length; j++) {
      if (Number.isFinite(r.real[j]) && r.real[j] > bestv) {
        bestv = r.real[j];
        peak = j;
      }
      // These 137 points cover 1.7-4.2 ppm, not the full 0.06-9.34 ppm axis;
      // outside the fitted window the overlay must not be drawn at all.
      if (full[j] < 1.7 || full[j] > 4.2) expect(Number.isNaN(r.real[j])).toBe(true);
    }
    expect(full[peak]).toBeCloseTo(2.0, 1);
  });

  it("leaves the DICOM convention descending and unwindowed", () => {
    const ax = ppmAxis(cube(840, { signal_length: 840, interval_a: 0, interval_b: 840 }, false));
    expect(ax[0]).toBeGreaterThan(ax[839]); // ppm falls as the index rises
    expect(ax[420]).toBeCloseTo(4.7, 3); // carrier at the centre
  });
});
