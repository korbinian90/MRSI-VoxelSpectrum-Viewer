import { describe, it, expect } from "vitest";
import { invertAffine4 } from "../ingest/affine";
import type { FieldMap } from "../ingest/b0Display";
import { AFFINE, storedCube, testCube } from "../ingest/cubeFixture";
import { ppmAxis } from "../ingest/spectra";
import { frameToPpm, SpectralVolumeCancelled } from "../ingest/spectralVolume";
import type { VoxelTrace } from "./plotScale";
import { bandShift, pointFrames, readBandImage, readPointImage, startPpm } from "./spectralImage";
import { spectrumCatalog } from "./spectrumSeries";

// 2 x 1 x 1 voxels of 8 points; point t of voxel x reads (x + 1) * (t + 1).
const cube = storedCube([2, 1, 1, 8], (x, _y, _z, t) => [(x + 1) * (t + 1), 0]);
const idle = { onProgress: () => {}, cancelled: () => false };

describe("startPpm", () => {
  const cat = spectrumCatalog(["Spectra", "Fits", "Spectra_window"], { phive: "", spreg: "", lcmodel: "" });
  const spectrum = cat.find((s) => s.kind === "spectrum")!;
  const residual = cat.find((s) => s.kind === "residual")!;
  const peakAt5 = (item = spectrum): VoxelTrace => ({
    item,
    re: Float32Array.from({ length: 8 }, (_, t) => (t === 5 ? 3 : 0)),
    im: new Float32Array(8).fill(0),
    calibration: 1,
  });

  it("starts at the strongest point of the series' trace at the picked voxel", () => {
    const ppm = ppmAxis(cube);
    expect(startPpm(cube, [peakAt5()], ppm, undefined)).toBeCloseTo(ppm[5]);
  });

  it("does not take the point from a residual", () => {
    const ppm = ppmAxis(cube);
    expect(startPpm(cube, [peakAt5({ ...residual, cube: "Spectra" })], ppm, undefined)).not.toBeCloseTo(ppm[5]);
  });
});

describe("pointFrames", () => {
  const twoFrames = 2 * 2 * 4; // two frames of two float32 voxels

  it("reads every frame when the budget holds them", () => {
    expect(pointFrames(cube, frameToPpm(cube, 3), undefined)).toEqual([0, 8]);
  });

  it("reads the plotted range when it fits, else the frames around the point", () => {
    const shown: [number, number] = [frameToPpm(cube, 6), frameToPpm(cube, 7)].sort((a, b) => b - a) as [
      number,
      number,
    ];
    expect(pointFrames(cube, frameToPpm(cube, 1), shown, twoFrames)).toEqual([6, 8]);
    const around = pointFrames(cube, frameToPpm(cube, 3), undefined, twoFrames);
    expect(around[1] - around[0]).toBe(2);
    expect(around[0] <= 3 && 3 < around[1]).toBe(true);
  });
});

describe("readPointImage", () => {
  it("reads the frames into a volume and labels the component", async () => {
    const abs = await readPointImage(cube, {
      affine: AFFINE,
      frames: [2, 5],
      component: "abs",
      phase: 0,
      mask: undefined,
      ...idle,
    });
    expect(abs.volume.frames).toEqual([2, 5]);
    expect(abs.label).toBe("Spectra (magnitude)");
    const real = await readPointImage(cube, {
      affine: AFFINE,
      frames: [0, 8],
      component: "real",
      phase: Math.PI / 2,
      mask: new Uint8Array([1, 0]),
      ...idle,
    });
    expect(real.label).toBe("Spectra (real, 90 deg, masked)");
  });

  it("reports progress and stops once cancelled", async () => {
    const seen: number[] = [];
    await readPointImage(cube, {
      affine: AFFINE,
      frames: [0, 8],
      component: "abs",
      phase: 0,
      mask: undefined,
      onProgress: (f) => seen.push(f),
      cancelled: () => false,
    });
    expect(seen.at(-1)).toBeCloseTo(1);
    await expect(
      readPointImage(cube, {
        affine: AFFINE,
        frames: [0, 8],
        component: "abs",
        phase: 0,
        mask: undefined,
        onProgress: () => {},
        cancelled: () => true,
      }),
    ).rejects.toBeInstanceOf(SpectralVolumeCancelled);
  });
});

describe("bandShift", () => {
  const field = (hz: number[]): FieldMap => ({
    name: "B0map_Hz",
    dims: [2, 1, 1],
    hz: Float32Array.from(hz),
    rasMmToVoxel: invertAffine4(AFFINE),
  });

  it("leaves the band of a corrected or unrecorded series where it is", () => {
    expect(bandShift(cube, true, null, field([1, 1]))).toEqual({
      notes: ["Spectra is B0-corrected already, so the band stays where it is."],
    });
    const unknown = bandShift(cube, null, null, field([1, 1]));
    expect(unknown.offsetPpm).toBeUndefined();
    expect(unknown.notes).toHaveLength(1);
  });

  it("leaves the band where it is without geometry for the series", () => {
    const shift = bandShift(testCube({ shape: [2, 1, 1, 8], voxelToRasMm: null }), false, null, field([1, 1]));
    expect(shift.offsetPpm).toBeUndefined();
    expect(shift.notes).toHaveLength(1);
  });

  it("moves the band of an uncorrected series by -B0 / f0 per voxel and counts the voxels without a value", () => {
    const shift = bandShift(cube, false, null, field([100, NaN]));
    expect(shift.offsetPpm![0]).toBeCloseTo(-1);
    expect(shift.offsetPpm![1]).toBe(0);
    expect(shift.notes).toEqual([
      "The band follows B0map_Hz per voxel.",
      "1 voxels without a value there keep the band where it is.",
    ]);
  });
});

describe("readBandImage", () => {
  const ax = ppmAxis(cube);
  const band: [number, number] = [Math.max(ax[2], ax[5]), Math.min(ax[2], ax[5])];

  it("labels the band and every option applied", async () => {
    const image = await readBandImage(cube, {
      affine: AFFINE,
      band,
      component: "abs",
      phase: 0,
      baseline: true,
      log: true,
      mask: new Uint8Array([1, 1]),
      shift: { notes: [] },
      ...idle,
    });
    expect(image.label).toMatch(/^Spectra .* ppm area \(magnitude, baseline removed, log10, masked\)$/);
    expect(image.note).toBeNull();
  });

  it("joins the shift notes and counts the voxels whose band falls off the axis", async () => {
    const image = await readBandImage(cube, {
      affine: AFFINE,
      band,
      component: "real",
      phase: 0,
      baseline: false,
      log: false,
      mask: undefined,
      shift: { offsetPpm: new Float32Array([0, 1000]), notes: ["Shifted."] },
      ...idle,
    });
    expect(image.label).toMatch(/\(real, 0 deg\)$/);
    expect(image.note).toBe("Shifted. 1 voxels whose band lies off the spectral axis read empty.");
  });
});
