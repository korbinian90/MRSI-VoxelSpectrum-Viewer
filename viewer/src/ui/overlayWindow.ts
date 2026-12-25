// Intensity window of an overlay whose image is replaced (a new spectral point or band).

/**
 * Slider range and window for a new image with range `data` and robust range
 * `robust`. With `kept` (automatic scaling off) the window stays as it was and
 * the slider range widens to hold it; otherwise the window starts from `robust`.
 */
export function nextWindow(
  data: [number, number],
  robust: [number, number],
  kept: [number, number] | null,
): { range: [number, number]; window: [number, number] } {
  if (!kept || !(kept[1] > kept[0])) return { range: data, window: robust };
  return {
    range: [Math.min(data[0], kept[0]), Math.max(data[1], kept[1])],
    window: kept,
  };
}

/** The NiiVue update that puts `colormap` on volume `v` and keeps its window: NiiVue
 *  fills a missing bound from the colormap's own window, Hounsfield units for the CT ones. */
export function colormapUpdate(
  colormap: string,
  v: { calMin: number; calMax: number },
): { colormap: string; calMin: number; calMax: number } {
  return { colormap, calMin: v.calMin, calMax: v.calMax };
}

/** Robust range and median of an overlay frame, in scaled units. */
export interface FrameStats {
  /** The 2-98 % range; null when the voxels do not span a range. */
  robust: [number, number] | null;
  median: number | null;
}

/**
 * The 2-98 % range and the median of the finite, non-zero voxels in
 * `img[start, end)`, scaled by `slope` and `inter`. Exact percentiles, so a few
 * huge values (a ratio over a near-zero denominator) cannot widen the window.
 */
export function frameStats(img: ArrayLike<number>, start: number, end: number, slope = 1, inter = 0): FrameStats {
  const n = Math.min(end, img.length);
  const vals: number[] = [];
  for (let i = Math.max(0, start); i < n; i++) {
    const x = img[i];
    if (x !== 0 && Number.isFinite(x)) vals.push(x * slope + inter);
  }
  if (vals.length === 0) return { robust: null, median: null };
  const sorted = Float64Array.from(vals).sort();
  const at = (q: number) => sorted[Math.min(sorted.length - 1, Math.floor(q * (sorted.length - 1)))];
  const lo = at(0.02);
  const hi = at(0.98);
  const median = at(0.5);
  return {
    robust: Number.isFinite(lo) && Number.isFinite(hi) && hi > lo ? [lo, hi] : null,
    median: Number.isFinite(median) ? median : null,
  };
}

/** The frame index nearest `frame` in a volume of `nFrames`. */
export function clampFrame(frame: number, nFrames: number): number {
  return Math.min(nFrames - 1, Math.max(0, Math.round(frame)));
}

/** The robust range and median of the frame of NiiVue volume `v` on screen, in
 *  scaled units; a zero or missing slope counts as 1, as NIfTI says. */
export function volumeFrameStats(v: {
  img?: unknown;
  frame4D?: number;
  hdr?: { dims?: number[]; scl_slope?: number; scl_inter?: number } | null;
}): FrameStats {
  const img = v.img as ArrayLike<number> | null | undefined;
  const dims = v.hdr?.dims;
  if (!img || !dims) return { robust: null, median: null };
  const nVox3D = dims[1] * dims[2] * dims[3];
  const start = (v.frame4D ?? 0) * nVox3D;
  const slope = Number(v.hdr?.scl_slope);
  const inter = Number(v.hdr?.scl_inter);
  return frameStats(
    img,
    start,
    start + nVox3D,
    Number.isFinite(slope) && slope !== 0 ? slope : 1,
    Number.isFinite(inter) ? inter : 0,
  );
}
