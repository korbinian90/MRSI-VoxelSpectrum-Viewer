import { describe, expect, it } from "vitest";
import { buildBandMap } from "./bandMap";
import { classify, group } from "./classify";
import { AFFINE, storedCube, testCube } from "./cubeFixture";
import { spectroscopyFile } from "./dicomFixture";
import { assignRelativePath } from "./dropFiles";
import { scalarValues, parseNifti1Header, readNiftiBuffer, voxelCount } from "./nifti";
import { niftiMrsFile } from "./niftiMrsFixture";
import { checkSpectralGrids, jointAxis, ppmAxis, voxelSpectrum, type SpectraCube } from "./spectra";
import { buildSpectralVolume } from "./spectralVolume";
import { loadSeriesCubes } from "./studyCubes";
import { classified, testStudy } from "./studyFixture";
import { asStored, cutZeroFill, findZeroFill, signalEnd, withoutZeroFill } from "./zeroFill";

/** A decaying line at `cycles` per point, one per voxel amplitude; zero from point `end` on. */
const line =
  (end: number, tail = 0, cycles = 0.125) =>
  (voxel: number, i: number): [number, number] => {
    if (i >= end) return [tail, -tail];
    const a = (voxel + 1) * Math.exp(-i / 9);
    return [a * Math.cos(2 * Math.PI * cycles * i), a * Math.sin(2 * Math.PI * cycles * i)];
  };

async function dicomStudy(points: number, end: number, name = "Spectra") {
  const g = testStudy({
    spectra: new Map([
      [name, [classified(spectroscopyFile({ fid: { points, value: line(end) } }), "spectroscopy-dicom")]],
    ]),
  });
  return { g, reps: (await loadSeriesCubes(g)).reps };
}

function mrsFile(path: string, points: number, value: (voxel: number, i: number) => [number, number]): File {
  const X = 2;
  const data = new Float32Array(X * points * 2);
  for (let x = 0; x < X; x++) for (let i = 0; i < points; i++) data.set(value(x, i), (x + X * i) * 2);
  return niftiMrsFile({
    version: 2,
    dims: [X, 1, 1, points],
    dwellS: 1e-3,
    header: { SpectrometerFrequency: [123.2], ResonantNucleus: ["1H"], SpecFreqChemShift: 4.7 },
    data,
    path,
  });
}

/** A run of these files, `outputs` the entries of its run.json (none without). */
async function mrsStudy(files: File[], outputs?: Record<string, unknown>[]) {
  const record =
    outputs &&
    assignRelativePath(
      new File([JSON.stringify({ schema: "deep-crt-mrsi-run", schema_version: "1.0", outputs })], "run.json"),
      "out/run.json",
    );
  const g = group(await classify(record ? [record, ...files] : files));
  return { g, reps: (await loadSeriesCubes(g)).reps };
}
const full = (name: string, over: Record<string, unknown> = {}) => ({
  path: `rep_1/spectra/${name}.mrs.nii.gz`,
  name,
  repetition: 1,
  kind: "spectrum",
  quantity: "full",
  ...over,
});
const at = (name: string) => `out/rep_1/spectra/${name}.mrs.nii.gz`;

/** ppm and size of the strongest point of voxel (x, 0, 0). */
async function peak(cube: SpectraCube, x = 0) {
  const s = await voxelSpectrum(cube, x, 0, 0);
  const mag = Array.from(s.real, (r, i) => Math.hypot(r, s.imag[i]));
  const size = Math.max(...mag);
  return { ppm: ppmAxis(cube)[mag.indexOf(size)], size };
}

describe("signalEnd", () => {
  it("finds the last sample above round-off, and none in an empty voxel", () => {
    expect(signalEnd([1, 0.5, 0, 0], [0, 0, 0, 0])).toBe(2);
    expect(signalEnd([1, 0.5, 1e-8, -2e-8], [0, 0, 0, 0])).toBe(2);
    expect(signalEnd([1, 0.5, 1e-4, 0], [0, 0, 0, 0])).toBe(3);
    expect(signalEnd([0, 0], [0, 0])).toBe(0);
  });

  it("keeps a voxel with a NaN whole", () => {
    expect(signalEnd([1, 0, NaN], [0, 0, 0])).toBe(3);
  });
});

describe("findZeroFill", () => {
  it.each([
    [64, 32],
    [64, 50],
    [60, 33],
  ])("finds the zeros of a DICOM series of %i points after %i", async (points, end) => {
    const { g, reps } = await dicomStudy(points, end);
    expect(await findZeroFill(g, reps)).toEqual({
      fills: new Map([["Spectra", { measured: end, stored: points }]]),
      warnings: [],
    });
  });

  it("finds nothing in unpadded series", async () => {
    const dicom = await dicomStudy(64, 64);
    expect((await findZeroFill(dicom.g, dicom.reps)).fills.size).toBe(0);
    const mrs = await mrsStudy([mrsFile(at("Spectra"), 64, line(64))]);
    expect((await findZeroFill(mrs.g, mrs.reps)).fills.size).toBe(0);
  });

  it("finds the round-off tail of a NIfTI-MRS series without a record", async () => {
    const { g, reps } = await mrsStudy([
      mrsFile(at("Spectra"), 64, line(50, 1e-8)),
      mrsFile(at("Spectra_walrus"), 50, line(50)),
    ]);
    expect((await findZeroFill(g, reps)).fills).toEqual(new Map([["Spectra", { measured: 50, stored: 64 }]]));
  });

  it("takes the measured points from the record", async () => {
    const { g, reps } = await mrsStudy(
      [mrsFile(at("Spectra"), 64, line(40))],
      [full("Spectra", { acquired_points: 50 })],
    );
    expect((await findZeroFill(g, reps)).fills.get("Spectra")).toEqual({ measured: 50, stored: 64 });
  });

  it("does not follow a record that would cut signal off, and says so", async () => {
    const { g, reps } = await mrsStudy(
      [mrsFile(at("Spectra"), 64, line(50))],
      [full("Spectra", { acquired_points: 40 })],
    );
    const { fills, warnings } = await findZeroFill(g, reps);
    expect(fills.size).toBe(0);
    expect(warnings).toEqual([expect.stringMatching(/^Spectra: .*40 measured points.*point 50 of 64/)]);
  });

  it("keeps the longest signal of all voxels and repetitions", async () => {
    const cube = (end: (x: number) => number) =>
      storedCube([9, 1, 1, 32], (x, _y, _z, t) => (t < end(x) ? [1, 0] : [0, 0]), { timeDomain: true });
    const reps = new Map([["Spectra", [cube((x) => (x === 5 ? 20 : 12)), undefined, cube(() => 24)]]]);
    expect((await findZeroFill(testStudy(), reps)).fills.get("Spectra")).toEqual({ measured: 24, stored: 32 });
  });

  it("reads the FID behind a series stored as spectra", async () => {
    const time = storedCube([1, 1, 1, 32], (_x, _y, _z, t) => line(20)(0, t), { timeDomain: true });
    const s = await voxelSpectrum(time, 0, 0, 0);
    const freq = storedCube([1, 1, 1, 32], (_x, _y, _z, t) => [s.real[t], s.imag[t]]);
    const { fills } = await findZeroFill(testStudy(), new Map([["Spectra", [freq]]]));
    expect(fills.get("Spectra")).toEqual({ measured: 20, stored: 32 });
    const a = await voxelSpectrum(withoutZeroFill(freq, 20), 0, 0, 0);
    const b = await voxelSpectrum(withoutZeroFill(time, 20), 0, 0, 0);
    a.real.forEach((v, i) => expect(v).toBeCloseTo(b.real[i], 5));
    a.imag.forEach((v, i) => expect(v).toBeCloseTo(b.imag[i], 5));
  });

  it("leaves a series placed inside a longer grid as stored", async () => {
    const cube = storedCube([1, 1, 1, 32], (_x, _y, _z, t) => line(20)(0, t), { timeDomain: true });
    const placed = { ...cube, grid: { ...cube.grid, signal_length: 64, interval_a: 16, interval_b: 48 } };
    expect((await findZeroFill(testStudy(), new Map([["Spectra", [placed]]]))).fills.size).toBe(0);
  });

  it.each(["Spectra", "Spectra_walrus", "Spectra_tmppca", "Spectra_ch2", "csi_slaser", "ses-baseline_Spectra_walrus"])(
    "cuts %s",
    async (name) => {
      const cube = storedCube([1, 1, 1, 32], (_x, _y, _z, t) => line(20)(0, t), { timeDomain: true });
      expect((await findZeroFill(testStudy(), new Map([[name, [cube]]]))).fills.has(name)).toBe(true);
    },
  );
});

describe("a fitted series that ends in zeros", () => {
  const names = ["Spectra_window", "Fits", "Baselines", "Spectra_window_walrus", "Fits_walrus_phive", "Fits (DICOM)"];

  it.each(names)("%s stays bit-identical by its name", async (name) => {
    const cube = storedCube([2, 1, 1, 32], (x, _y, _z, t) => line(20)(x, t), { timeDomain: true });
    const spectra = storedCube([2, 1, 1, 32], (x, _y, _z, t) => line(20)(x, t), { timeDomain: true });
    const reps = new Map([
      [name, [cube]],
      ["Spectra", [spectra]],
    ]);
    const before = await voxelSpectrum(cube, 1, 0, 0);
    const { fills } = await findZeroFill(testStudy(), reps);
    const shown = cutZeroFill(reps, fills);
    expect([...fills.keys()]).toEqual(["Spectra"]);
    expect(shown.get(name)![0]).toBe(cube);
    const after = await voxelSpectrum(shown.get(name)![0]!, 1, 0, 0);
    expect(new Uint8Array(after.real.buffer)).toEqual(new Uint8Array(before.real.buffer));
    expect(new Uint8Array(after.imag.buffer)).toEqual(new Uint8Array(before.imag.buffer));
  });

  it("stays as stored by its record, whatever its name or acquired points", async () => {
    const { g, reps } = await mrsStudy(
      [mrsFile(at("Spectra"), 64, line(50)), mrsFile(at("Fits"), 64, line(50))],
      [
        full("Spectra", { quantity: "fitted_band", acquired_points: 50 }),
        full("Fits", { quantity: "fit", acquired_points: 50 }),
      ],
    );
    expect(reps.size).toBe(2);
    expect((await findZeroFill(g, reps)).fills.size).toBe(0);
  });
});

describe("a cube without its zero-filling", () => {
  it.each([
    ["DICOM", async () => (await dicomStudy(64, 50)).reps],
    ["NIfTI-MRS", async () => (await mrsStudy([mrsFile(at("Spectra"), 64, line(50))])).reps],
  ])("keeps the peaks' ppm and size (%s)", async (_, load) => {
    const stored = (await load()).get("Spectra")![0]!;
    const cut = withoutZeroFill(stored, 50);
    expect(ppmAxis(cut)).toHaveLength(50);
    expect(cut.spectralWidthHz).toBe(stored.spectralWidthHz);
    const bin = Math.abs(ppmAxis(cut)[1] - ppmAxis(cut)[0]);
    for (const x of [0, 1]) {
      const [a, b] = [await peak(stored, x), await peak(cut, x)];
      expect(Math.abs(a.ppm - b.ppm)).toBeLessThan(bin);
      expect(b.size / a.size).toBeGreaterThan(0.9);
      expect(b.size / a.size).toBeLessThan(1.1);
    }
  });

  it("holds the transform of the measured points alone", async () => {
    const [padded, short] = [64, 50].map((T) =>
      storedCube([2, 2, 2, T], (x, y, z, t) => line(50)(x + 2 * y + 4 * z, t), { timeDomain: true }),
    );
    const cut = withoutZeroFill(padded, 50);
    expect(await voxelSpectrum(cut, 1, 1, 1)).toEqual(await voxelSpectrum(short, 1, 1, 1));
    const opts = { affine: AFFINE, component: "abs", phase: 0 } as const;
    const values = async (f: File) => {
      const buf = await readNiftiBuffer(f);
      const h = parseNifti1Header(buf);
      return [...scalarValues(buf, h, voxelCount(h))!];
    };
    const band = (c: SpectraCube) => buildBandMap(c, { ...opts, band: [7, 4], baseline: false });
    expect(await values((await band(cut)).file)).toEqual(await values((await band(short)).file));
    const volume = (c: SpectraCube) => buildSpectralVolume(c, { ...opts, frames: [5, 9] });
    expect(await values((await volume(cut)).file)).toEqual(await values((await volume(short)).file));
  });

  it("is one cube where a series has the same one at every repetition", () => {
    const c = testCube({ shape: [1, 1, 1, 8] });
    const [a, b] = cutZeroFill(new Map([["Spectra", [c, c]]]), new Map([["Spectra", { measured: 5, stored: 8 }]])).get(
      "Spectra",
    )!;
    expect(a).toBe(b);
    expect(a!.shape[3]).toBe(5);
    expect(asStored(a!)).toBe(c);
    expect(asStored(c)).toBe(c);
  });

  it("leaves the grid check of the fitted series alone", async () => {
    const cube = storedCube([1, 1, 1, 32], (_x, _y, _z, t) => line(20)(0, t), { timeDomain: true });
    expect(await checkSpectralGrids(new Map([["Spectra", withoutZeroFill(cube, 20)]]))).toBeNull();
  });
});

describe("jointAxis", () => {
  const cube = (T: number) => testCube({ shape: [1, 1, 1, T] });

  it("is the main axis for series on its grid", () => {
    expect(jointAxis(cube(8), [cube(8)])).toEqual(ppmAxis(cube(8)));
    const window = testCube({
      shape: [1, 1, 1, 4],
      grid: { signal_length: 8, dwelltime_ns: 1e9 / 800, interval_a: 2, interval_b: 6 },
    });
    expect(jointAxis(cube(8), [window])).toEqual(ppmAxis(cube(8)));
  });

  it("holds every sample of both grids in the main axis' order", () => {
    const axis = [...jointAxis(cube(5), [cube(8)])];
    const inside = [...ppmAxis(cube(8))].filter((p) => p <= axis[0] && p >= axis[axis.length - 1]);
    for (const p of [...ppmAxis(cube(5)), ...inside]) expect(axis.some((a) => Math.abs(a - p) < 1e-5)).toBe(true);
    expect(axis).toEqual([...axis].sort((a, b) => b - a));
    expect(axis).toHaveLength(5 + inside.length - 1); // the carrier's bin is shared
  });
});
