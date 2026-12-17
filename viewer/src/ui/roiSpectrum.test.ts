import { describe, expect, it } from "vitest";
import { invertAffine4, type Vec3 } from "../ingest/affine";
import type { FieldMap } from "../ingest/b0Display";
import { AFFINE, testCube } from "../ingest/cubeFixture";
import type { SpectraCube } from "../ingest/spectra";
import type { VoxelTrace } from "./plotScale";
import { cutMembers, EXCLUDED, fmtPass, KEPT } from "./qcThreshold";
import { readRoi, type RoiSink } from "./roiSpectrum";
import { readPick, type Complex, type PickReaders, type PickSink, type PickState } from "./spectrumPick";
import { spectrumCatalog } from "./spectrumSeries";

const FITTERS = { phive: "PHIVE", spreg: "SpatialRegu", lcmodel: "LCModel" } as const;
/** Three voxels in x, time domain so the display B0 correction can shift them. */
const cube = (over: Partial<SpectraCube> = {}) =>
  testCube({ shape: [3, 1, 1, 8], isTimeDomain: true, rasMmToVoxel: invertAffine4(AFFINE), ...over });
const field: FieldMap = {
  name: "B0map_Hz",
  dims: [3, 1, 1],
  hz: Float32Array.from([40, -25, 10]),
  rasMmToVoxel: invertAffine4(AFFINE),
};

/** Voxel x holds a complex ramp that differs per voxel. */
const voxelValue = (x: number): Complex => ({
  real: Float32Array.from({ length: 8 }, (_, t) => (x + 1) * Math.cos(t + x)),
  imag: Float32Array.from({ length: 8 }, (_, t) => (x + 1) * Math.sin(2 * t - x)),
});

function state(cubes: SpectraCube[], checked: string[], b0 = false): PickState {
  const map = new Map(cubes.map((c) => [c.name, c]));
  return {
    catalog: spectrumCatalog(map.keys(), FITTERS),
    checked: new Set(checked),
    cubes: () => map,
    geometry: () => null,
    misScaled: () => false,
    b0Cubes: () => (b0 ? cubes.filter((c) => c.name === "Spectra") : []),
    fieldMap: () => (b0 ? field : null),
    nucleus: () => "1H",
    seriesReps: () => new Map(),
  };
}

const readers: PickReaders = {
  voxel: async (_c, x) => voxelValue(x),
  windowScale: async () => 2,
  b0Decision: async () => ({ corrected: false, basis: "name" }),
};

function roiSink() {
  const got: { traces?: VoxelTrace[]; status?: string | null; notes?: string[]; progress: number[]; cleared: boolean } =
    { progress: [], cleared: false };
  const sink: RoiSink = {
    notes: (n) => (got.notes = n),
    clear: () => (got.cleared = true),
    b0Status: (s) => (got.status = s),
    traces: (_ppm, t) => (got.traces = t),
    activeRange: () => {},
    progress: (done) => got.progress.push(done),
  };
  return { got, sink };
}

async function picked(s: PickState, x: number): Promise<VoxelTrace[]> {
  let traces: VoxelTrace[] = [];
  const sink: PickSink = {
    notes: () => {},
    voxel: () => {},
    clear: () => {},
    b0Status: () => {},
    traces: (_p, t) => (traces = t),
    timeCourse: () => {},
    activeRange: () => {},
  };
  const mm = Array.from({ length: 3 }, (_, r) => AFFINE[r * 4] * x + AFFINE[r * 4 + 3]) as Vec3;
  await readPick({ mm, voxel: [x, 0, 0], dims: [3, 1, 1] }, s, readers, sink, () => true);
  return traces;
}

describe("readRoi", () => {
  it("gives exactly the picked voxel's spectrum for an ROI of one voxel, B0 shift included", async () => {
    const cubes = ["Spectra", "Spectra_window", "Fits_phive"].map((name) =>
      cube({ name, file: new File([], `${name}.dcm`) }),
    );
    const s = state(cubes, ["Spectra", "Fits_phive", "residual:Fits_phive"], true);
    const r = roiSink();
    await readRoi([[1, 0, 0]], s, readers, r.sink, () => true);
    const pick = await picked(s, 1);
    expect(pick).toHaveLength(3);
    expect(r.got.traces).toHaveLength(3);
    r.got.traces!.forEach((t, i) => {
      expect(t.item.key).toBe(pick[i].item.key);
      expect(Array.from(t.re)).toEqual(Array.from(pick[i].re));
      expect(Array.from(t.im)).toEqual(Array.from(pick[i].im));
      expect(t.fitRe && Array.from(t.fitRe)).toEqual(pick[i].fitRe && Array.from(pick[i].fitRe!));
      expect(t.calibration).toBe(pick[i].calibration);
    });
    expect(r.got.traces![0].labelSuffix).toBe(" (ROI mean, B0-shifted per voxel)");
    expect(r.got.status).toMatch(
      /shifted per voxel by the B0 map before averaging \(1 of 1 voxels, -25.0 to -25.0 Hz\)/,
    );
  });

  it("averages the complex spectra after each voxel's own B0 shift", async () => {
    const s = state([cube()], ["Spectra"], true);
    const r = roiSink();
    await readRoi(
      [
        [0, 0, 0],
        [2, 0, 0],
      ],
      s,
      readers,
      r.sink,
      () => true,
    );
    const [a, b] = await Promise.all([picked(s, 0), picked(s, 2)]);
    const t = r.got.traces![0];
    for (let i = 0; i < 8; i++) {
      expect(t.re[i]).toBeCloseTo((a[0].re[i] + b[0].re[i]) / 2, 5);
      expect(t.im[i]).toBeCloseTo((a[0].im[i] + b[0].im[i]) / 2, 5);
    }
    expect(r.got.status).toMatch(/2 of 2 voxels, \+10.0 to \+40.0 Hz/);
    expect(r.got.progress).toEqual([0, 2]);
  });

  it("averages as stored and says nothing of B0 while the correction is off", async () => {
    const r = roiSink();
    await readRoi(
      [
        [0, 0, 0],
        [1, 0, 0],
      ],
      state([cube()], ["Spectra"]),
      readers,
      r.sink,
      () => true,
    );
    const t = r.got.traces![0];
    expect(t.re[3]).toBeCloseTo((voxelValue(0).real[3] + voxelValue(1).real[3]) / 2, 6);
    expect(t.labelSuffix).toBe(" (ROI mean)");
    expect(r.got.status).toBeNull();
  });

  it("stops without filling the panel once superseded", async () => {
    let live = true;
    const r = roiSink();
    const voxels: Vec3[] = Array.from({ length: 20 }, (_, i) => [i % 3, 0, 0]);
    // A new pick arrives while the first batch is read.
    const superseding: PickReaders = {
      ...readers,
      voxel: async (_c, x) => {
        live = false;
        await new Promise((res) => setTimeout(res, 0));
        return voxelValue(x);
      },
    };
    await readRoi(voxels, state([cube()], ["Spectra"]), superseding, r.sink, () => live);
    expect(r.got.traces).toBeUndefined();
    expect(r.got.progress.length).toBeLessThan(4);
  });

  it("averages only the voxels a QC cut keeps, and says so", async () => {
    const members: Vec3[] = [0, 1, 2].map((x) => [x, 0, 0]);
    // The cut of a map on the spectra grid: voxel 1 fails.
    const cut = cutMembers(members, AFFINE, {
      cut: { state: Uint8Array.from([KEPT, EXCLUDED, KEPT]), kept: 2, withData: 3 },
      dims: [3, 1, 1],
      affine: AFFINE,
    });
    const r = roiSink();
    await readRoi(cut.kept, state([cube()], ["Spectra"]), readers, r.sink, () => true, fmtPass(cut));
    const t = r.got.traces![0];
    expect(t.re[3]).toBeCloseTo((voxelValue(0).real[3] + voxelValue(2).real[3]) / 2, 6);
    expect(t.labelSuffix).toBe(" (ROI mean, 2 of 3 voxels pass QC)");
  });

  it("clears the panel for an empty ROI", async () => {
    const r = roiSink();
    await readRoi([], state([cube()], ["Spectra"]), readers, r.sink, () => true);
    expect(r.got.cleared).toBe(true);
  });
});
