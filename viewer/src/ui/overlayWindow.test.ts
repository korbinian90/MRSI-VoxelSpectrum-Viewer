import { lookupColorMap } from "@niivue/niivue/webgl2";
import { describe, expect, it } from "vitest";
import { clampFrame, colormapUpdate, frameStats, nextWindow, volumeFrameStats } from "./overlayWindow";

const robustRange = (...a: Parameters<typeof frameStats>) => frameStats(...a).robust;

describe("frameStats of a concentration map", () => {
  it("leaves its zeros, the undefined voxels, out of the window", () => {
    const img = [0, 0, 0, 0, 0, 0, 0, 0, 8, 9, 10, 11, 12];
    expect(frameStats(img, 0, img.length)).toEqual({ robust: [8, 11], median: 10 });
  });
});

describe("nextWindow", () => {
  it("starts from the robust range when automatic", () => {
    expect(nextWindow([0, 10], [1, 8], null)).toEqual({ range: [0, 10], window: [1, 8] });
  });

  it("keeps the window and widens the range to hold it", () => {
    expect(nextWindow([0, 10], [1, 8], [-2, 4])).toEqual({ range: [-2, 10], window: [-2, 4] });
    expect(nextWindow([0, 1], [0.1, 0.9], [2, 50])).toEqual({ range: [0, 50], window: [2, 50] });
  });

  it("falls back to automatic for an empty kept window", () => {
    expect(nextWindow([0, 10], [1, 8], [3, 3])).toEqual({ range: [0, 10], window: [1, 8] });
  });
});

describe("frameStats robust range", () => {
  it("ignores a few huge values that would swallow a histogram", () => {
    const img = new Float32Array(1000);
    for (let i = 0; i < 1000; i++) img[i] = 1000 + i;
    for (let i = 0; i < 10; i++) img[i] = 7.4e9;
    const [lo, hi] = robustRange(img, 0, img.length)!;
    expect(lo).toBeGreaterThan(1000);
    expect(hi).toBeLessThan(2000);
  });

  it("skips zeros and NaN, reads one frame and applies the scaling", () => {
    const img = new Float32Array([5, 5, 0, NaN, 1, 2, 3, 4]);
    expect(robustRange(img, 2, 8, 2, 1)).toEqual([3, 7]);
  });

  it("is null for a flat or empty frame", () => {
    expect(robustRange(new Float32Array([0, 0, 3, 3]), 0, 4)).toBeNull();
    expect(robustRange(new Float32Array([0, NaN]), 0, 2)).toBeNull();
  });
});

describe("frameStats", () => {
  it("reports the median of the non-zero voxels", () => {
    expect(frameStats(new Float32Array([0, 0, 0, 1, 2, 30]), 0, 6).median).toBe(2);
    expect(frameStats(new Float32Array([0, NaN]), 0, 2)).toEqual({ robust: null, median: null });
  });
});

describe("volumeFrameStats", () => {
  // Two 3 x 1 x 1 frames: 1, 2, 3, then 10, 20, 30.
  const img = Float32Array.from([1, 2, 3, 10, 20, 30]);
  const hdr = { dims: [4, 3, 1, 1, 2] };

  it("reads the frame on screen", () => {
    expect(volumeFrameStats({ img, hdr }).median).toBeCloseTo(2, 9);
    expect(volumeFrameStats({ img, hdr, frame4D: 1 }).median).toBeCloseTo(20, 9);
  });

  it("applies the header scaling, a zero slope counting as 1", () => {
    expect(volumeFrameStats({ img, hdr: { ...hdr, scl_slope: 2, scl_inter: 1 } }).median).toBeCloseTo(5, 9);
    expect(volumeFrameStats({ img, hdr: { ...hdr, scl_slope: 0, scl_inter: 1 } }).median).toBeCloseTo(3, 9);
  });

  it("has no statistics without an image or a header", () => {
    expect(volumeFrameStats({ hdr })).toEqual({ robust: null, median: null });
    expect(volumeFrameStats({ img, hdr: null })).toEqual({ robust: null, median: null });
  });
});

describe("clampFrame", () => {
  it("rounds to a frame that exists", () => {
    expect([-1, 0.4, 1.6, 9].map((f) => clampFrame(f, 3))).toEqual([0, 0, 2, 2]);
  });
});

describe("colormapUpdate", () => {
  it("keeps the map's window under a CT colormap, which brings its own", () => {
    expect(lookupColorMap("ct_kidneys")).toMatchObject({ min: 114, max: 302 });
    expect(colormapUpdate("ct_kidneys", { calMin: 0, calMax: 2.5 })).toEqual({
      colormap: "ct_kidneys",
      calMin: 0,
      calMax: 2.5,
    });
  });
});
