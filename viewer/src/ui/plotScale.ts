// Scales of the plotted spectra: the ppm window shown, the MATCH PEAKS gains
// and the phase-invariant y-range.

import type { SeriesItem } from "./spectrumSeries";

/** The points `at` of a ppm axis that hold a series' own samples. */
export interface AxisSamples {
  ppm: Float32Array;
  at: Int32Array;
}

/** A checked series at the picked voxel, complex and on the plot's ppm axis.
 *  A residual holds its input in `re` / `im` and its fit in `fitRe` / `fitIm`.
 *  `calibration` puts a fitter's series onto the amplitude scale of its
 *  suppression's full spectrum. */
export interface VoxelTrace {
  item: SeriesItem;
  re: Float32Array;
  im: Float32Array;
  fitRe?: Float32Array;
  fitIm?: Float32Array;
  calibration: number;
  /** The plot's axis and its points that are samples of `re` / `im`, where the
   *  axis has others between them; `fitSamples` the same for the fit. */
  samples?: AxisSamples;
  fitSamples?: AxisSamples;
  /** Appended to the legend label, e.g. how a region's mean was taken. */
  labelSuffix?: string;
}

type PpmRange = [hi: number, lo: number];

/** The ppm window shown: two finite, distinct manual bounds, else the fixed
 *  `window`, else the automatic `auto`. */
export function shownPpmRange(
  hi: number | null,
  lo: number | null,
  window: PpmRange | null,
  auto: PpmRange | null,
): PpmRange | undefined {
  if (hi != null && lo != null && Number.isFinite(hi) && Number.isFinite(lo) && hi !== lo) {
    return [Math.max(hi, lo), Math.min(hi, lo)];
  }
  return window ?? auto ?? undefined;
}

/** The largest `size(i)` over the axis points within `range`, or over the
 *  whole axis when the range holds none above zero. */
function largestIn(ppm: Float32Array, range: PpmRange | undefined, size: (i: number) => number): number {
  const over = (r: PpmRange | undefined) => {
    let m = 0;
    for (let i = 0; i < ppm.length; i++) {
      if (r && (ppm[i] > r[0] || ppm[i] < r[1])) continue;
      const v = size(i);
      if (v > m) m = v;
    }
    return m;
  };
  return over(range) || over(undefined);
}

/** MATCH PEAKS gains: for each spectrum and fitted window, the ratio of the
 *  first one's peak |.| to its own within the visible range (the whole axis
 *  when that range holds no samples of one of them). */
export function peakGains(ppm: Float32Array, traces: VoxelTrace[], range: PpmRange | undefined): Map<string, number> {
  const out = new Map<string, number>();
  const spectra = traces.filter((t) => t.item.kind === "spectrum" || t.item.kind === "window");
  const main = spectra[0];
  if (!main) return out;
  const peak = (t: VoxelTrace, r: PpmRange | undefined) => {
    let m = 0;
    for (let i = 0; i < ppm.length; i++) {
      if (r && (ppm[i] > r[0] || ppm[i] < r[1])) continue;
      const v = Math.hypot(t.re[i], t.im[i]) * t.calibration;
      if (v > m) m = v;
    }
    return m;
  };
  for (const t of spectra) {
    const ratio = (r: PpmRange | undefined) => {
      const a = peak(main, r);
      const b = peak(t, r);
      return a > 0 && b > 0 ? a / b : 0;
    };
    out.set(t.item.key, ratio(range) || ratio(undefined) || 1);
  }
  return out;
}

/** The MATCH PEAKS gain of a series: its own as a spectrum or fitted window,
 *  else that of its fitted window, else of its suppression's full spectrum.
 *  A fit is never matched to the data it fits. */
export function gainOf(gains: Map<string, number>, item: SeriesItem, catalog: SeriesItem[]): number {
  if (gains.size === 0) return 1;
  if (gains.has(item.key)) return gains.get(item.key)!;
  const win = catalog.find((s) => s.kind === "window" && s.variant === item.variant && s.fitter === item.fitter);
  if (win && gains.has(win.key)) return gains.get(win.key)!;
  return (item.full && gains.get(item.full)) || 1;
}

/** [-m, m] for the largest |.| of the series at their drawn gains within the
 *  visible range (the whole axis when that holds no samples); phase-invariant.
 *  Null when there is nothing to scale to. */
export function symmetricYRange(
  ppm: Float32Array,
  traces: VoxelTrace[],
  gain: (t: VoxelTrace) => number,
  range: PpmRange | undefined,
): [number, number] | null {
  const k = traces.map((t) => t.calibration * gain(t));
  const m = largestIn(ppm, range, (i) => {
    let v = 0;
    traces.forEach((t, j) => {
      const re = t.fitRe ? t.re[i] - t.fitRe[i] : t.re[i];
      const im = t.fitIm ? t.im[i] - t.fitIm[i] : t.im[i];
      const x = Math.hypot(re, im) * k[j];
      if (x > v) v = x;
    });
    return v;
  });
  return Number.isFinite(m) && m !== 0 ? [-m, m] : null;
}
