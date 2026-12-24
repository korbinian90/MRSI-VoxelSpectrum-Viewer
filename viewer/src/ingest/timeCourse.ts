// Peak integrals of one voxel across the repetitions of a dynamic (DMI) study.

import { fftInPlace, fftshift } from "./fft";
import { DEUTERIUM_PEAKS } from "./nucleus";
import { toFid } from "./spectra";

/** Half width of each peak's integration window. */
export const PEAK_HALF_WIDTH_PPM = 0.25;

export type Normalisation = "absolute" | "hdo" | "first";

export const NORMALISATIONS: Record<Normalisation, string> = {
  absolute: "Absolute",
  hdo: "Relative to HDO",
  first: "Relative to repetition 1",
};

/** Samples the integral takes over a peak's half width, at least. */
const SAMPLES_PER_HALF_WIDTH = 8;

/** A spectrum with its carrier at n/2 drawn `k` times as finely: its FID with zeros after it. */
function finer(re: ArrayLike<number>, im: ArrayLike<number>, k: number): { re: Float32Array; im: Float32Array } {
  const fidRe = Float32Array.from(re);
  const fidIm = Float32Array.from(im);
  toFid(fidRe, fidIm);
  const out = { re: new Float32Array(re.length * k), im: new Float32Array(re.length * k) };
  out.re.set(fidRe);
  out.im.set(fidIm);
  fftInPlace(out.re, out.im);
  fftshift(out.re);
  fftshift(out.im);
  return out;
}

/** The integral of |spectrum| over ppm within +-`half` of each peak; phase does
 *  not enter. A window can be narrower than the spacing of the samples, so the
 *  integral of a full spectrum (carrier at n/2) is taken on a finer drawing of it: it
 *  depends on the FID alone, not on zeros after it. A `piece` of a spectrum, as a
 *  fit, has no FID to add zeros to and is taken as it is. */
export function peakIntegrals(
  ppm: ArrayLike<number>,
  re: ArrayLike<number>,
  im: ArrayLike<number>,
  peaks: readonly { ppm: number }[] = DEUTERIUM_PEAKS,
  half = PEAK_HALF_WIDTH_PPM,
  piece = false,
): number[] {
  const n = ppm.length;
  if (n < 2) return peaks.map(() => NaN);
  const spacing = (ppm[n - 1] - ppm[0]) / (n - 1);
  const k = piece ? 1 : Math.max(1, Math.ceil((Math.abs(spacing) * SAMPLES_PER_HALF_WIDTH) / half));
  const fine = k > 1 ? finer(re, im, k) : { re, im };
  const step = spacing / k;
  const first = ppm[n >> 1] - ((n * k) >> 1) * step;
  const last = n * k - 1;
  const magnitude = (at: number) => {
    const i = Math.min(Math.floor(at), last - 1);
    const [a, b] = [i, i + 1].map((s) => Math.hypot(fine.re[s], fine.im[s]));
    return a + (at - i) * (b - a);
  };
  return peaks.map((p) => {
    // The window in samples, with its ends between two of them.
    const ends = [p.ppm - half, p.ppm + half].map((x) => Math.min(last, Math.max(0, (x - first) / step)));
    const [lo, hi] = [Math.min(...ends), Math.max(...ends)];
    let sum = 0;
    for (let a = lo; a < hi;) {
      const b = Math.min(hi, Math.floor(a) + 1);
      sum += ((b - a) * (magnitude(a) + magnitude(b))) / 2;
      a = b;
    }
    return sum * Math.abs(step);
  });
}

/** `values[rep][peak]` as shown: as measured, divided by the repetition's
 *  first peak (HDO), or by the peak's value in the first repetition. Null
 *  where that is undefined, a gap in the plot. */
export function normalised(values: number[][], mode: Normalisation): (number | null)[][] {
  return values.map((row) =>
    row.map((v, p) => {
      const q = mode === "absolute" ? v : v / (mode === "hdo" ? row[0] : values[0][p]);
      return Number.isFinite(q) ? q : null;
    }),
  );
}

/** The time course as CSV: repetition, minutes since the first, one column per peak. */
export function timeCourseCsv(
  times: (number | null)[],
  values: number[][],
  peaks: readonly { label: string }[] = DEUTERIUM_PEAKS,
): string {
  const rows = values.map((row, r) => {
    const t = times[r];
    return [
      r + 1,
      t === null ? "" : (t / 60).toFixed(3),
      ...row.map((v) => (Number.isFinite(v) ? v.toPrecision(6) : "")),
    ].join(",");
  });
  return [["repetition", "time_min", ...peaks.map((p) => p.label)].join(","), ...rows].join("\n") + "\n";
}
