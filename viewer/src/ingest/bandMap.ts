// A ppm band of the spectroscopy cube as one image: the area of every voxel's
// spectrum between two chemical shifts, e.g. water or lipid left in a series.
//
// One pass over the cube, slab by slab as the spectral-point view reads it,
// into a 3D float32 NIfTI with the cube's geometry. Nothing of the cube is
// kept, so each band costs one read of the cube.

import { NIFTI_FLOAT32, NIFTI_HEADER_BYTES, writeNiftiHeader } from "./nifti";
import { decodeVoxelSpectrum, ppmAxisParams, voxelBytes, voxelLocation, type SpectraCube } from "./spectra";
import { SpectralVolumeCancelled, type FrameRange, type SpectralComponent } from "./spectralVolume";

/** A band of the spectrum, [hi, lo] ppm as the plot runs. */
export type PpmBand = [number, number];

/**
 * The points `[first, end)` of the cube's axis whose ppm lies within the band,
 * cut to the axis. A band between two points takes the one nearest its middle.
 * Null when the band lies off the axis.
 */
export function bandPoints(cube: SpectraCube, [a, b]: PpmBand): FrameRange | null {
  const T = cube.shape[3];
  const { ref, step, half, offset, dir } = ppmAxisParams(cube);
  // Fractional index of a ppm, the inverse of ppmAxis.
  const at = (p: number) => (dir * (p - ref)) / step + half - offset;
  const i = at(a);
  const j = at(b);
  if (!Number.isFinite(i) || !Number.isFinite(j)) return null;
  const eps = 1e-6;
  if (Math.max(i, j) < -eps || Math.min(i, j) > T - 1 + eps) return null;
  let first = Math.ceil(Math.min(i, j) - eps);
  let last = Math.floor(Math.max(i, j) + eps);
  if (last < first) first = last = Math.round((i + j) / 2);
  first = Math.max(0, first);
  last = Math.min(T - 1, last);
  return last >= first ? [first, last + 1] : null;
}

/**
 * The area of one spectrum over `points`: the component summed, times the
 * point spacing in ppm. With `baseline`, less the straight line through the
 * first and last point of the band. Real and imaginary parts are
 * Re{s e^(i phase)}, as the plot draws them.
 */
export function bandArea(
  re: Float32Array,
  im: Float32Array,
  [first, end]: FrameRange,
  component: SpectralComponent,
  phase: number,
  baseline: boolean,
  stepPpm: number,
): number {
  const abs = component === "abs";
  const c = Math.cos(phase);
  const s = Math.sin(phase);
  const value = (k: number) => (abs ? Math.sqrt(re[k] * re[k] + im[k] * im[k]) : re[k] * c - im[k] * s);
  let sum = 0;
  for (let k = first; k < end; k++) sum += value(k);
  // The line's samples average to the mean of its two ends; one point is its own baseline.
  if (baseline) sum -= ((end - first) * (value(first) + value(end - 1))) / 2;
  return sum * stepPpm;
}

export interface BandMapOptions {
  /** Voxel -> world (RAS mm), as picks map onto the cube. */
  affine: Float64Array;
  band: PpmBand;
  component: SpectralComponent;
  phase: number;
  baseline: boolean;
  /** Per voxel, x fastest: how far (ppm) the voxel's peaks sit from where they
   *  belong in the stored spectrum, so its band is read that far off. For a
   *  series without B0 correction this is -B0 / f0. */
  offsetPpm?: Float32Array;
  /** log10 of the area; voxels whose area is not positive read NaN. */
  log?: boolean;
  /** Voxels to show, x fastest (see maskFromMap); the others read NaN. */
  mask?: Uint8Array;
  onProgress?: (fraction: number) => void;
  /** Checked between slabs; true abandons the read. */
  cancelled?: () => boolean;
}

export interface BandMap {
  /** NIfTI-1 float32, X x Y x Z, with the cube's geometry. */
  file: File;
  /** Voxels whose band lies off the spectral axis; they read NaN. */
  offAxis: number;
}

/** Read the whole cube and return the band area of every voxel as a 3D NIfTI. */
export async function buildBandMap(cube: SpectraCube, opts: BandMapOptions): Promise<BandMap> {
  const [X, Y, Z, T] = cube.shape;
  const nVox = X * Y * Z;
  if (opts.offsetPpm && opts.offsetPpm.length !== nVox) {
    throw new RangeError(`${opts.offsetPpm.length} ppm offsets for the ${nVox} voxels of ${cube.name}`);
  }
  const out = new ArrayBuffer(NIFTI_HEADER_BYTES + nVox * 4);
  writeNiftiHeader(new DataView(out), [X, Y, Z], opts.affine, NIFTI_FLOAT32);
  const data = new Float32Array(out, NIFTI_HEADER_BYTES);

  const stepPpm = ppmAxisParams(cube).step;
  const [hi, lo] = opts.band;
  const fixed = bandPoints(cube, opts.band);
  let offAxis = 0;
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
        data[at] = NaN;
        continue;
      }
      const off = opts.offsetPpm?.[at] ?? 0;
      const points = off === 0 ? fixed : bandPoints(cube, [hi + off, lo + off]);
      if (!points) {
        offAxis++;
        data[at] = NaN;
        continue;
      }
      decodeVoxelSpectrum(cube, dv, v * stride, re, im);
      const area = bandArea(re, im, points, opts.component, opts.phase, opts.baseline, stepPpm);
      data[at] = opts.log ? (area > 0 ? Math.log10(area) : NaN) : area;
    }
    opts.onProgress?.((z + 1) / Z);
  }
  return { file: new File([out], `${cube.name}_band.nii`), offAxis };
}
