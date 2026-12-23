// The spectroscopy cube as a 4D volume with the spectral axis as frames, for
// the spectral-point view: NiiVue shows one frame, the image of every voxel at
// one point of the spectrum.
//
// A cube is stored with each voxel's spectrum contiguous, so one frame cannot be
// read without reading the whole cube. It is read once, slab by slab, into a
// frame-major float32 array of one component (magnitude, or the real part at
// the plot's phase), then handed to NiiVue as a NIfTI with the cube's geometry.

import { NIFTI_FLOAT32, NIFTI_HEADER_BYTES, writeNiftiHeader } from "./nifti";
import { decodeVoxelSpectrum, ppmAxisParams, voxelBytes, voxelLocation, type SpectraCube } from "./spectra";

export type SpectralComponent = "abs" | "real" | "imag";

/** Frames `[first, end)` of the cube's spectral axis. */
export type FrameRange = [number, number];

/** Spectral index nearest to `ppm`, clamped to the cube's axis. */
export function ppmToFrame(cube: SpectraCube, ppm: number): number {
  const T = cube.shape[3];
  const { ref, step, half, offset, dir } = ppmAxisParams(cube);
  // Inverse of ppmAxis: ppm[k] = ref + dir * (offset + k - half) * step.
  const k = Math.round((dir * (ppm - ref)) / step + half - offset);
  return Math.min(T - 1, Math.max(0, Number.isFinite(k) ? k : 0));
}

export function frameToPpm(cube: SpectraCube, k: number): number {
  const { ref, step, half, offset, dir } = ppmAxisParams(cube);
  return ref + dir * (offset + k - half) * step;
}

/** The frames whose ppm lies within `[hi, lo]`; at least the one nearest to it. */
export function framesInPpmRange(cube: SpectraCube, [hi, lo]: [number, number]): FrameRange {
  const a = ppmToFrame(cube, Math.max(hi, lo));
  const b = ppmToFrame(cube, Math.min(hi, lo));
  return [Math.min(a, b), Math.max(a, b) + 1];
}

/**
 * Which frames to hold when at most `maxFrames` fit: all of them when they
 * fit, else `preferred` (the ppm range on screen) when it fits, else
 * `maxFrames` frames around `centre`.
 */
export function frameWindow(T: number, maxFrames: number, preferred: FrameRange | null, centre: number): FrameRange {
  const n = Math.max(1, Math.floor(maxFrames));
  if (T <= n) return [0, T];
  if (preferred && preferred[1] - preferred[0] <= n) return preferred;
  const first = Math.min(T - n, Math.max(0, Math.round(centre) - (n >> 1)));
  return [first, first + n];
}

/** Whether the spectral index rises as ppm falls, i.e. left to right on the plot. */
function indexFollowsPlot(cube: SpectraCube): boolean {
  return ppmAxisParams(cube).dir === -1;
}

/** The frame one step left (higher ppm) or right of `k` on the plot, within the frames held. */
export function stepFrame(cube: SpectraCube, [first, end]: FrameRange, k: number, side: "left" | "right"): number {
  const next = k + ((side === "right") === indexFollowsPlot(cube) ? 1 : -1);
  return Math.min(end - 1, Math.max(first, next));
}

/**
 * The ppm to start the view at: the strongest point of the spectrum on screen
 * within the plotted range, else the middle of that range, else the reference.
 */
export function defaultSpectralPpm(
  cube: SpectraCube,
  ppm: Float32Array | null,
  magnitude: Float32Array | null,
  range: [number, number] | undefined,
): number {
  const hi = range ? Math.max(range[0], range[1]) : Infinity;
  const lo = range ? Math.min(range[0], range[1]) : -Infinity;
  if (ppm && magnitude && ppm.length === magnitude.length) {
    let best = -1;
    let at = NaN;
    for (let i = 0; i < ppm.length; i++) {
      if (ppm[i] > hi || ppm[i] < lo || !(magnitude[i] > best)) continue;
      best = magnitude[i];
      at = ppm[i];
    }
    if (best > 0) return at;
  }
  if (range) return (hi + lo) / 2;
  return cube.referencePpm;
}

export interface SpectralVolume {
  /** NIfTI-1 float32, X x Y x Z x frames, with the cube's geometry. */
  file: File;
  frames: FrameRange;
  cube: SpectraCube;
  component: SpectralComponent;
  /** Zero-order phase (radians) of a real or imaginary component. */
  phase: number;
}

export interface SpectralVolumeOptions {
  /** Voxel -> world (RAS mm), as picks map onto the cube. */
  affine: Float64Array;
  frames: FrameRange;
  component: SpectralComponent;
  phase: number;
  /** Fraction of the cube read so far, after every slab. */
  onProgress?: (fraction: number) => void;
  /** Checked between slabs; true abandons the read. */
  cancelled?: () => boolean;
  /** Voxels to show, x fastest (see maskFromMap); the others read NaN. */
  mask?: Uint8Array;
}

/** Thrown when `cancelled` stopped a read. */
export class SpectralVolumeCancelled extends Error {
  constructor() {
    super("spectral volume read was cancelled");
  }
}

/** Bytes the frame-major volume of `frames` takes, without the header. */
export function spectralVolumeBytes(cube: SpectraCube, frames: number): number {
  const [X, Y, Z] = cube.shape;
  return X * Y * Z * frames * 4;
}

/**
 * Read the whole cube and return the requested frames of one component as a 4D
 * NIfTI. Real and imaginary parts are Re{s e^(i phase)} with the plot's phase,
 * as the plot draws them (the imaginary button presets phase pi/2).
 */
export async function buildSpectralVolume(cube: SpectraCube, opts: SpectralVolumeOptions): Promise<SpectralVolume> {
  const [X, Y, Z, T] = cube.shape;
  const [first, end] = opts.frames;
  if (!(first >= 0 && end <= T && end > first)) {
    throw new RangeError(`frames [${first}, ${end}) outside the ${T} points of ${cube.name}`);
  }
  const nF = end - first;
  const nVox = X * Y * Z;
  const out = new ArrayBuffer(NIFTI_HEADER_BYTES + nVox * nF * 4);
  writeNiftiHeader(new DataView(out), [X, Y, Z, nF], opts.affine, NIFTI_FLOAT32);
  const data = new Float32Array(out, NIFTI_HEADER_BYTES);

  const abs = opts.component === "abs";
  const c = Math.cos(opts.phase);
  const s = Math.sin(opts.phase);
  const re = new Float32Array(T);
  const im = new Float32Array(T);
  const stride = voxelBytes(cube);
  const slabBytes = X * Y * stride;
  for (let z = 0; z < Z; z++) {
    if (opts.cancelled?.()) throw new SpectralVolumeCancelled();
    const { file, start } = voxelLocation(cube, 0, 0, z);
    const dv = new DataView(await file.slice(start, start + slabBytes).arrayBuffer());
    if (dv.byteLength < slabBytes) {
      throw new Error(`${cube.name}: slice ${z} holds ${dv.byteLength} of ${slabBytes} bytes`);
    }
    for (let v = 0; v < X * Y; v++) {
      const at = z * X * Y + v;
      if (opts.mask && !opts.mask[at]) {
        for (let k = first; k < end; k++) data[(k - first) * nVox + at] = NaN;
        continue;
      }
      decodeVoxelSpectrum(cube, dv, v * stride, re, im);
      for (let k = first; k < end; k++) {
        data[(k - first) * nVox + at] = abs ? Math.sqrt(re[k] * re[k] + im[k] * im[k]) : re[k] * c - im[k] * s;
      }
    }
    opts.onProgress?.((z + 1) / Z);
  }
  return {
    file: new File([out], `${cube.name}_spectral.nii`),
    frames: [first, end],
    cube,
    component: opts.component,
    phase: abs ? 0 : opts.phase,
  };
}
