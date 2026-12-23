import { describe, it, expect } from "vitest";
import type { FieldMap, SeriesB0 } from "../ingest/b0Display";
import { invertAffine4 } from "../ingest/affine";
import { AFFINE, testCube } from "../ingest/cubeFixture";
import { ppmAxis, type SpectraCube } from "../ingest/spectra";
import { b0Corrected, readPick, type Complex, type PickReaders, type PickSink, type PickState } from "./spectrumPick";
import type { VoxelTrace } from "./plotScale";
import { plotTraces, spectrumCatalog } from "./spectrumSeries";

function deferred<T>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((res) => (resolve = res));
  return { promise, resolve };
}

const FITTERS = { phive: "PHIVE", spreg: "SpatialRegu", lcmodel: "LCModel" } as const;
/** A test cube that maps world mm back to its voxels. */
const placedCube = (over: Partial<SpectraCube> = {}) => testCube({ rasMmToVoxel: invertAffine4(AFFINE), ...over });
const flat = (v: number): Complex => ({ real: new Float32Array(8).fill(v), imag: new Float32Array(8) });

// One voxel at (10, -20, 30) mm on AFFINE.
const PICK = {
  mm: [10, -20, 30] as [number, number, number],
  voxel: [0, 0, 0] as [number, number, number],
  dims: [1, 1, 1] as [number, number, number],
};
const OUTSIDE = { ...PICK, mm: [500, 500, 500] as [number, number, number] };

function state(cubes: SpectraCube[], checked: string[], over: Partial<PickState> = {}): PickState {
  const map = new Map(cubes.map((c) => [c.name, c]));
  return {
    catalog: spectrumCatalog(map.keys(), FITTERS),
    checked: new Set(checked),
    cubes: () => map,
    geometry: () => null,
    misScaled: () => false,
    b0Cubes: () => [],
    fieldMap: () => null,
    nucleus: () => "1H",
    seriesReps: () => new Map(),
    ...over,
  };
}

function recordingSink() {
  const steps: string[] = [];
  const got: Record<string, unknown> = {};
  const note =
    (name: string) =>
    (...args: unknown[]) => {
      steps.push(name);
      got[name] = args.length === 1 ? args[0] : args;
    };
  const sink: PickSink = {
    notes: note("notes"),
    voxel: note("voxel"),
    clear: note("clear"),
    b0Status: note("b0Status"),
    traces: note("traces"),
    timeCourse: note("timeCourse"),
    activeRange: note("activeRange"),
  };
  return { steps, got, sink };
}

const readers = (voxel: PickReaders["voxel"], over: Partial<PickReaders> = {}): PickReaders => ({
  voxel,
  windowScale: async () => 1,
  b0Decision: async () => ({ corrected: true, basis: "record" }),
  ...over,
});

describe("readPick", () => {
  it("fills the panel for the voxel picked", async () => {
    const spectra = placedCube();
    const s = recordingSink();
    await readPick(
      PICK,
      state([spectra], ["Spectra"]),
      readers(async () => flat(2)),
      s.sink,
      () => true,
    );
    expect(s.got.voxel).toEqual([0, 0, 0]);
    const [ppm, traces] = s.got.traces as [Float32Array, { re: Float32Array }[]];
    expect(ppm).toHaveLength(8);
    expect(traces).toHaveLength(1);
    expect(traces[0].re[0]).toBeCloseTo(2);
    expect(s.steps).toEqual(["notes", "voxel", "notes", "notes", "b0Status", "traces", "timeCourse", "activeRange"]);
  });

  it("does not apply the spectrum of a pick that a newer pick superseded", async () => {
    const spectra = placedCube();
    const first = deferred<Complex>();
    const second = deferred<Complex>();
    let token = 0;
    const older = recordingSink();
    const newer = recordingSink();
    const a = ++token;
    const oldRead = readPick(
      PICK,
      state([spectra], ["Spectra"]),
      readers(() => first.promise),
      older.sink,
      () => a === token,
    );
    const b = ++token;
    const newRead = readPick(
      PICK,
      state([spectra], ["Spectra"]),
      readers(() => second.promise),
      newer.sink,
      () => b === token,
    );
    second.resolve(flat(5));
    await newRead;
    first.resolve(flat(1));
    await oldRead;
    expect(older.steps).not.toContain("traces");
    expect(newer.steps).toContain("traces");
    const [, traces] = newer.got.traces as [Float32Array, { re: Float32Array }[]];
    expect(traces[0].re[0]).toBeCloseTo(5);
  });

  it("does not apply the time course of a pick superseded while the repetitions load", async () => {
    const reps = [placedCube(), placedCube({ file: new File([], "rep2.dcm") })];
    const later = deferred<Complex>();
    let calls = 0;
    let live = true;
    const s = recordingSink();
    const read = readPick(
      PICK,
      state([reps[0]], ["Spectra"], { nucleus: () => "2H", seriesReps: () => new Map([["Spectra", reps]]) }),
      readers(() => (++calls === 1 ? Promise.resolve(flat(1)) : later.promise)),
      s.sink,
      () => live,
    );
    await new Promise((r) => setTimeout(r, 0));
    expect(s.steps).toContain("traces");
    live = false;
    later.resolve(flat(1));
    await read;
    expect(s.steps).not.toContain("timeCourse");
    expect(s.steps).not.toContain("activeRange");
  });

  it("clears the panel for a pick outside the spectra, and when nothing is checked", async () => {
    const s = recordingSink();
    await readPick(
      OUTSIDE,
      state([placedCube()], ["Spectra"]),
      readers(async () => flat(1)),
      s.sink,
      () => true,
    );
    expect(s.steps).toEqual(["notes", "clear", "voxel"]);
    expect(s.got.voxel).toBeNull();

    const t = recordingSink();
    await readPick(
      PICK,
      state([placedCube()], []),
      readers(async () => flat(1)),
      t.sink,
      () => true,
    );
    expect(t.steps).toEqual(["clear", "notes"]);
    expect(t.got.notes).toEqual([]);
  });

  it("draws a residual from its input and fit, calibrated onto the full spectrum", async () => {
    const names = ["Spectra_walrus", "Spectra_window_walrus", "Fits_walrus"];
    const cubes = names.map((name) => placedCube({ name, file: new File([], `${name}.dcm`) }));
    const value: Record<string, number> = { Spectra_walrus: 10, Spectra_window_walrus: 4, Fits_walrus: 3 };
    const s = recordingSink();
    await readPick(
      PICK,
      state(cubes, ["residual:Fits_walrus"]),
      readers(async (c) => flat(value[c.name]), { windowScale: async () => 2 }),
      s.sink,
      () => true,
    );
    const [, traces] = s.got.traces as [Float32Array, { re: Float32Array; fitRe: Float32Array; calibration: number }[]];
    expect(traces).toHaveLength(1);
    expect(traces[0].re[0]).toBeCloseTo(4);
    expect(traces[0].fitRe[0]).toBeCloseTo(3);
    expect(traces[0].calibration).toBe(2);
  });

  it("notes a fitter group drawn without calibration, and skips calibration of mis-scaled series", async () => {
    const names = ["Spectra_walrus", "Spectra_window_walrus", "Fits_walrus"];
    const cubes = names.map((name) => placedCube({ name, file: new File([], `${name}.dcm`) }));
    const s = recordingSink();
    await readPick(
      PICK,
      state(cubes, ["Fits_walrus"]),
      readers(async () => flat(1), { windowScale: async () => null }),
      s.sink,
      () => true,
    );
    expect((s.got.notes as string[]).some((n) => n.includes("without scale calibration"))).toBe(true);

    let asked = false;
    const t = recordingSink();
    await readPick(
      PICK,
      state(cubes, ["Fits_walrus"], { misScaled: () => true }),
      readers(async () => flat(1), { windowScale: async () => ((asked = true), 2) }),
      t.sink,
      () => true,
    );
    expect(asked).toBe(false);
  });
});

describe("b0Corrected", () => {
  const field = (hz: number): FieldMap => ({
    name: "B0map_Hz",
    dims: [1, 1, 1],
    hz: Float32Array.from([hz]),
    rasMmToVoxel: new Float64Array([-0.5, 0, 0, 5, 0, 1 / 3, 0, 20 / 3, 0, 0, 0.25, -7.5, 0, 0, 0, 1]),
  });
  const decide = (d: SeriesB0) => async (): Promise<SeriesB0> => d;

  it("leaves a corrected series as it is and says so", async () => {
    const cube = placedCube();
    const notes: string[] = [];
    const r = await b0Corrected(
      field(50),
      cube,
      [0, 0, 0],
      [[cube, flat(1)]],
      notes,
      decide({ corrected: true, basis: "record" }),
      () => null,
    );
    expect(r.shifted).toEqual([null]);
    expect(r.status).toBe("B0 correction (display): Spectra already B0-corrected.");
    expect(notes).toEqual([]);
  });

  it("warns for a series whose correction is not recorded", async () => {
    const cube = placedCube();
    const notes: string[] = [];
    const r = await b0Corrected(
      field(50),
      cube,
      [0, 0, 0],
      [[cube, flat(1)]],
      notes,
      decide({ corrected: null, basis: "name" }),
      () => null,
    );
    expect(r.shifted).toEqual([null]);
    expect(r.status).toBeNull();
    expect(notes).toHaveLength(1);
  });

  it("shifts an uncorrected series by the field at the voxel", async () => {
    const cube = placedCube({ isTimeDomain: true });
    const notes: string[] = [];
    const r = await b0Corrected(
      field(50),
      cube,
      [0, 0, 0],
      [[cube, flat(1)]],
      notes,
      decide({ corrected: false, basis: "name" }),
      () => null,
    );
    expect(r.shifted[0]).not.toBeNull();
    expect(r.status).toBe(
      "B0 correction (display): Spectra shifted by +0.500 ppm (B0map_Hz +50.0 Hz at voxel (0, 0, 0)); " +
        "no B0 step recorded, so taken as uncorrected by name.",
    );
  });
});

describe("series on different grids", () => {
  // A spectrum cut to 5 of 8 points beside a fit on the 8-point grid.
  const spectra = placedCube({ shape: [1, 1, 1, 5] });
  const window = placedCube({ name: "Spectra_window" });
  const fit = placedCube({ name: "Fits" });
  const ramp = (n: number, k: number): Complex => ({
    real: Float32Array.from({ length: n }, (_, i) => k * (i + 1) * Math.cos(2 * i)),
    imag: Float32Array.from({ length: n }, (_, i) => k * (i + 1) * Math.sin(2 * i)),
  });
  const stored = new Map([
    ["Spectra", ramp(5, 3)],
    ["Spectra_window", ramp(8, 2)],
    ["Fits", ramp(8, 1)],
  ]);

  it.each(["abs", "real"] as const)("draws each through its own samples, straight between them (%s)", async (mode) => {
    const st = state([spectra, window, fit], []);
    st.checked = new Set(st.catalog.map((c) => c.key));
    const s = recordingSink();
    await readPick(
      PICK,
      st,
      readers(async (c) => stored.get(c.name)!),
      s.sink,
      () => true,
    );
    const [ppm, traces] = s.got.traces as [Float32Array, VoxelTrace[]];
    const lines = plotTraces(traces, st.catalog, () => 1, mode, 0);
    const size = (v: Complex, i: number) => (mode === "abs" ? Math.hypot(v.real[i], v.imag[i]) : v.real[i]);
    const own = new Map([spectra, window, fit].map((c) => [c.name, ppmAxis(c)]));
    const straight = (name: string, p: number) => {
      const ax = own.get(name)!;
      const v = stored.get(name)!;
      const k = Math.max(
        1,
        ax.findIndex((a) => a <= p + 1e-5),
      );
      const w = (ax[k - 1] - p) / (ax[k - 1] - ax[k]);
      return size(v, k - 1) * (1 - w) + size(v, k) * w;
    };
    expect(ppm.length).toBeGreaterThan(8);
    for (const item of st.catalog) {
      const drawn = lines.find((l) => l.key === item.key)!;
      ppm.forEach((p, j) => {
        // The 8-point grid has samples on the axis from 7.7 to 1.7 ppm.
        if (p > 7.7001 || p < 1.6999) return;
        const want =
          item.kind === "residual" ? straight("Spectra_window", p) - straight("Fits", p) : straight(item.cube, p);
        expect(drawn.data[j]).toBeCloseTo(want, 3);
      });
    }
  });

  it("draws a coarser spectrum straight where the reference holds all its samples", async () => {
    const fine = placedCube();
    const coarse = placedCube({ name: "Spectra_walrus", shape: [1, 1, 1, 4] });
    const st = state([fine, coarse], []);
    // The unsuppressed spectrum first, so that it gives the axis.
    st.catalog = [...st.catalog].sort((a, b) => a.cube.length - b.cube.length);
    st.checked = new Set(st.catalog.map((c) => c.key));
    // Neighbouring points of opposite sign: a complex value between them is 0.
    const flips = (n: number): Complex => ({
      real: Float32Array.from({ length: n }, (_, i) => (i % 2 ? -2 : 2)),
      imag: new Float32Array(n),
    });
    const s = recordingSink();
    await readPick(
      PICK,
      st,
      readers(async (c) => flips(c.shape[3])),
      s.sink,
      () => true,
    );
    const [ppm, traces] = s.got.traces as [Float32Array, VoxelTrace[]];
    expect(ppm).toHaveLength(8);
    const line = plotTraces(traces, st.catalog, () => 1, "abs", 0).find((l) => l.key === "Spectra_walrus")!;
    // The last fine point lies beyond the coarse grid.
    expect([...line.data]).toEqual([2, 2, 2, 2, 2, 2, 2, NaN]);
  });
});
