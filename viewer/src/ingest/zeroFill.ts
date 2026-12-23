// The zeros a pipeline or the scanner appended to a full spectrum's FID. They
// carry no information, only a finer drawing of the same spectrum, so the viewer
// can leave them out: the cube then reads the measured points alone, on a ppm
// axis of that many bins over the same spectral width. A bin is the sum over
// the FID, so leaving zeros out keeps its scale.
//
// Only full spectra are cut. A fitted window, a fit and a baseline are pieces of
// a spectrum: their stored FID is the inverse transform of that piece, and
// cutting it would distort the edges, whatever it ends in.

import { channelParent, recordSeries } from "./channels";
import type { ClassifiedStudy } from "./classify";
import { isWindowSlice } from "./b0Display";
import { DENOISED_SPECTRA, seriesBase, stripDicomTwin } from "./variants";
import { storedFid, type SpectraCube } from "./spectra";

/** Share of a voxel's largest sample below which a tail counts as zero. The scanner's
 *  zeros are exact; those of a NIfTI-MRS file went through a transform in
 *  float32, which leaves about 1e-8. The noise of a measured FID stays above 1e-4. */
const ZERO_SHARE = 1e-6;

/** Voxels looked at along each axis, in every repetition. */
const PROBES = 4;

/** The measured and the stored points of a series. */
export interface ZeroFill {
  measured: number;
  stored: number;
}

/** Samples up to the last one of `re`, `im` that is not zero; 0 for an empty voxel. */
export function signalEnd(re: ArrayLike<number>, im: ArrayLike<number>): number {
  let max = 0;
  for (let i = 0; i < re.length; i++) max = Math.max(max, Math.hypot(re[i], im[i]));
  if (max === 0) return 0;
  // Written so that a NaN counts as signal.
  let n = re.length;
  while (n > 0 && Math.hypot(re[n - 1], im[n - 1]) <= max * ZERO_SHARE) n--;
  return n;
}

/** Up to PROBES indices spread over an axis of `n`. */
const spread = (n: number) => [
  ...new Set(Array.from({ length: PROBES }, (_, i) => Math.floor(((i + 0.5) * n) / PROBES))),
];

/** The latest signal end among voxels spread over the cube; 0 when all are empty. */
async function cubeSignalEnd(cube: SpectraCube): Promise<number> {
  const [X, Y, Z] = cube.shape;
  const at = spread(Z).flatMap((z) => spread(Y).flatMap((y) => spread(X).map((x) => [x, y, z] as const)));
  const found = await Promise.all(
    at.map(async ([x, y, z]) => {
      const { real, imag } = await storedFid(cube, x, y, z);
      return signalEnd(real, imag);
    }),
  );
  return Math.max(...found);
}

/** The name of a fitted window, fit or baseline, whatever stands around it. */
const FITTED = /(?:^|[^a-z])(?:spectra_window|fits?|baselines?)(?![a-z])/i;

/** The name of a full spectrum at the end of a name. */
const SPECTRA = new RegExp(`(?:^|_)(?:Spectra|${DENOISED_SPECTRA})$`);

/** Whether a series is a full spectrum, by its record in run.json or else by its name. */
function isFull(g: ClassifiedStudy, name: string): boolean {
  const files = filesOf(g, name);
  // Part1's spectral maps hold spectra on an axis of their own.
  if (files.some((cf) => cf.specmapPart)) return false;
  const quantity = files.find((cf) => cf.output?.quantity)?.output?.quantity;
  if (quantity) return quantity === "full";
  // A scanner's own series may have any name, so only a fitter's word rules one out,
  // and not where it belongs to the study's name ("baseline_Spectra").
  const base = channelParent(stripDicomTwin(name));
  return SPECTRA.test(seriesBase(base)) || !FITTED.test(base);
}

function filesOf(g: ClassifiedStudy, name: string) {
  const series = recordSeries(name, [g.spectra, g.niftiMrs]);
  return [...(g.spectra.get(series) ?? []), ...(g.niftiMrs.get(series) ?? [])];
}

/**
 * The zero-filled series among `reps` (each series' cube of every repetition).
 * The run's record gives the measured points where it has them, the end of
 * the signal does otherwise. A record that would cut signal off is not
 * followed, and `warnings` says so.
 */
export async function findZeroFill(
  g: ClassifiedStudy,
  reps: Map<string, (SpectraCube | undefined)[]>,
): Promise<{ fills: Map<string, ZeroFill>; warnings: string[] }> {
  const fills = new Map<string, ZeroFill>();
  const warnings: string[] = [];
  await Promise.all(
    [...reps].map(async ([name, all]) => {
      const cubes = [...new Set(all)].filter((c): c is SpectraCube => c !== undefined);
      const stored = cubes[0]?.shape[3] ?? 0;
      // A series placed inside a longer grid has that grid's width and centre, not its own FID's.
      if (cubes.some(isWindowSlice)) return;
      if (stored < 2 || cubes.some((c) => c.shape[3] !== stored) || !isFull(g, name)) return;
      let signal: number;
      try {
        signal = Math.max(...(await Promise.all(cubes.map(cubeSignalEnd))));
      } catch {
        return; // a file that cannot be read fails with its message at the first pick
      }
      const recorded = Math.max(0, ...filesOf(g, name).map((cf) => cf.output?.acquiredPoints ?? 0));
      if (recorded > 0 && signal > recorded) {
        if (recorded < stored) {
          warnings.push(
            `${name}: run.json records ${recorded} measured points, but the signal runs to point ${signal} ` +
              `of ${stored}; it is shown as stored.`,
          );
        }
        return;
      }
      const measured = recorded || signal;
      if (measured > 1 && measured < stored) fills.set(name, { measured, stored });
    }),
  );
  return { fills, warnings };
}

/** The cube each cut one was made from. */
const storedCubes = new WeakMap<SpectraCube, SpectraCube>();

/** `cube` with its zero-filling, as its files hold it. */
export function asStored(cube: SpectraCube): SpectraCube {
  return storedCubes.get(cube) ?? cube;
}

/** `cube` without the zeros after its first `points` samples: the same file and
 *  spectral width, read as a spectrum of that many bins. */
export function withoutZeroFill(cube: SpectraCube, points: number): SpectraCube {
  const [X, Y, Z, T] = cube.shape;
  const cut: SpectraCube = {
    ...cube,
    shape: [X, Y, Z, points],
    storedPoints: cube.storedPoints ?? T,
    grid: { ...cube.grid, signal_length: points, interval_a: 0, interval_b: points },
  };
  storedCubes.set(cut, asStored(cube));
  return cut;
}

/** Every series of `reps` without its zero-filling; the others keep their cubes. */
export function cutZeroFill(
  reps: Map<string, (SpectraCube | undefined)[]>,
  fills: Map<string, ZeroFill>,
): Map<string, (SpectraCube | undefined)[]> {
  // A series without repetitions holds one cube at every repetition, and so does its cut.
  const done = new Map<SpectraCube, SpectraCube>();
  return new Map(
    [...reps].map(([name, all]) => {
      const fill = fills.get(name);
      if (!fill) return [name, all];
      const cut = (c: SpectraCube) => done.get(c) ?? done.set(c, withoutZeroFill(c, fill.measured)).get(c)!;
      return [name, all.map((c) => c && cut(c))];
    }),
  );
}
