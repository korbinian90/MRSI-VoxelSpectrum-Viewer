// A region of interest from a NIfTI mask on any grid (binary, label image, or
// a fractional mask), placed on the spectra grid through world mm: each
// spectra voxel belongs to the ROI when the region covers enough of its volume.

import { applyAffine, invertAffine4, multiplyAffine, nearestVoxel, type Vec3 } from "./affine";
import type { FieldMap } from "./b0Display";
import type { Grid } from "./mrsiFrame";
import {
  drawnAffine,
  firstScalarVolume,
  NIFTI_HEADER_BYTES,
  parseNifti1Header,
  readNiftiBuffer,
  readNiftiHeadBuffer,
  scalarValues,
  spatialDims,
  voxelCount,
  writeNiftiHeader,
} from "./nifti";

export interface RoiMask {
  name: string;
  dims: Vec3;
  /** Voxel -> world RAS mm, as NiiVue draws the file. */
  affine: Float64Array;
  data: Float32Array;
  /** The distinct non-zero values, ascending, when every value is an integer;
   *  empty for a fractional mask, which counts where it is 0.5 or more. */
  labels: number[];
}

/** Label images with more distinct values than this are taken as fractional or continuous. */
const MAX_LABELS = 4096;

/** A mask NIfTI read: its first volume, its drawn geometry and its labels. */
export function roiMaskFromNifti(buf: ArrayBuffer, name: string): RoiMask {
  const { dims, data } = firstScalarVolume(buf, name);
  const affine = drawnAffine(buf);
  const seen = new Set<number>();
  let integer = true;
  for (let i = 0; i < data.length; i++) {
    const v = data[i];
    if (v === 0 || Number.isNaN(v)) continue;
    if (!Number.isInteger(v) || seen.size > MAX_LABELS) {
      integer = false;
      break;
    }
    seen.add(v);
  }
  if (integer && seen.size === 0) throw new Error(`${name}: the mask holds no non-zero voxel`);
  return { name, dims, affine, data, labels: integer ? [...seen].sort((a, b) => a - b) : [] };
}

/** The mask voxels in the region, x fastest: those equal to `label`, or any
 *  non-zero one for null; a fractional mask counts from 0.5. */
export function regionVoxels(mask: RoiMask, label: number | null): Uint8Array {
  const out = new Uint8Array(mask.data.length);
  const fractional = mask.labels.length === 0;
  for (let i = 0; i < out.length; i++) {
    const v = mask.data[i];
    out[i] = fractional ? +(v >= 0.5) : label === null ? +(v !== 0 && !Number.isNaN(v)) : +(v === label);
  }
  return out;
}

/** Sub-samples per grid voxel edge: three per mask voxel, 4 to 24. */
function samplesAlong(toMask: Float64Array, axis: number): number {
  const len = Math.hypot(toMask[axis], toMask[4 + axis], toMask[8 + axis]);
  return Math.min(24, Math.max(4, Math.ceil(3 * len)));
}

/** For grid axes that run along mask axes (in any order or sense), the mask
 *  axis of each grid axis; null for an oblique pair of grids. */
function alignedAxes(toMask: Float64Array): number[] | null {
  const rows: number[] = [];
  for (let a = 0; a < 3; a++) {
    const col = [toMask[a], toMask[4 + a], toMask[8 + a]];
    const len = Math.hypot(...col);
    const on = col.map((v, r) => (Math.abs(v) > 1e-6 * len ? r : -1)).filter((r) => r >= 0);
    if (on.length !== 1 || rows.includes(on[0])) return null;
    rows.push(on[0]);
  }
  return rows;
}

/** The overlap of [lo, hi] with each mask voxel [i - 0.5, i + 0.5] along an axis of `n` voxels. */
function overlaps(lo: number, hi: number, n: number): { from: number; w: number[] } {
  const from = Math.max(0, Math.round(lo));
  const to = Math.min(n - 1, Math.round(hi));
  const w: number[] = [];
  for (let i = from; i <= to; i++) w.push(Math.max(0, Math.min(hi, i + 0.5) - Math.max(lo, i - 0.5)));
  return { from, w };
}

/**
 * The fraction of each `grid` voxel's volume the region covers, x fastest.
 * Exact when the grids' axes run along each other; for an oblique mask each
 * voxel is sampled on a regular sub-grid of about three points per mask voxel,
 * each taking the region's value at its nearest mask voxel.
 */
export function roiCoverage(mask: RoiMask, region: Uint8Array, grid: Grid): Float32Array {
  const [X, Y, Z] = grid.dims;
  const out = new Float32Array(X * Y * Z);
  const maskInv = invertAffine4(mask.affine);
  const gridInv = invertAffine4(grid.affine);
  if (!maskInv || !gridInv) throw new Error(`${mask.name} or the spectra grid has a singular affine`);
  const toMask = multiplyAffine(maskInv, grid.affine);

  // Only grid voxels that meet the region's bounding box can be covered.
  const [mx, my, mz] = mask.dims;
  const lo = [Infinity, Infinity, Infinity];
  const hi = [-Infinity, -Infinity, -Infinity];
  for (let k = 0; k < mz; k++)
    for (let j = 0; j < my; j++)
      for (let i = 0; i < mx; i++) {
        if (!region[(k * my + j) * mx + i]) continue;
        const p = [i, j, k];
        for (let a = 0; a < 3; a++) {
          lo[a] = Math.min(lo[a], p[a]);
          hi[a] = Math.max(hi[a], p[a]);
        }
      }
  if (lo[0] === Infinity) return out;
  const toGrid = multiplyAffine(gridInv, mask.affine);
  const glo = [Infinity, Infinity, Infinity];
  const ghi = [-Infinity, -Infinity, -Infinity];
  for (let c = 0; c < 8; c++) {
    const corner = [0, 1, 2].map((a) => ((c >> a) & 1 ? hi[a] + 0.5 : lo[a] - 0.5));
    const g = applyAffine(toGrid, corner);
    for (let a = 0; a < 3; a++) {
      glo[a] = Math.min(glo[a], g[a]);
      ghi[a] = Math.max(ghi[a], g[a]);
    }
  }
  const from = glo.map((v) => Math.max(0, Math.floor(v + 0.5)));
  const to = ghi.map((v, a) => Math.min(grid.dims[a] - 1, Math.ceil(v - 0.5)));

  const aligned = alignedAxes(toMask);
  if (aligned) {
    // Half the grid voxel's extent along each mask axis.
    const half = [0, 0, 0];
    aligned.forEach((r, a) => (half[r] = Math.abs(toMask[r * 4 + a]) / 2));
    const volume = 8 * half[0] * half[1] * half[2];
    for (let z = from[2]; z <= to[2]; z++)
      for (let y = from[1]; y <= to[1]; y++)
        for (let x = from[0]; x <= to[0]; x++) {
          const c = applyAffine(toMask, [x, y, z]);
          const [oi, oj, ok] = [0, 1, 2].map((r) => overlaps(c[r] - half[r], c[r] + half[r], mask.dims[r]));
          let sum = 0;
          for (let k = 0; k < ok.w.length; k++)
            for (let j = 0; j < oj.w.length; j++) {
              const row = ((ok.from + k) * my + oj.from + j) * mx + oi.from;
              const wjk = ok.w[k] * oj.w[j];
              for (let i = 0; i < oi.w.length; i++) if (region[row + i]) sum += wjk * oi.w[i];
            }
          out[(z * Y + y) * X + x] = sum / volume;
        }
    return out;
  }

  // Sample offsets inside a voxel, already in mask index units.
  const n = [0, 1, 2].map((a) => samplesAlong(toMask, a));
  const offsets: number[] = [];
  for (let c = 0; c < n[2]; c++)
    for (let b = 0; b < n[1]; b++)
      for (let a = 0; a < n[0]; a++) {
        const o = [(a + 0.5) / n[0] - 0.5, (b + 0.5) / n[1] - 0.5, (c + 0.5) / n[2] - 0.5];
        for (let r = 0; r < 3; r++)
          offsets.push(toMask[r * 4] * o[0] + toMask[r * 4 + 1] * o[1] + toMask[r * 4 + 2] * o[2]);
      }
  const count = offsets.length / 3;

  for (let z = from[2]; z <= to[2]; z++)
    for (let y = from[1]; y <= to[1]; y++)
      for (let x = from[0]; x <= to[0]; x++) {
        const c = applyAffine(toMask, [x, y, z]);
        let hit = 0;
        for (let s = 0; s < offsets.length; s += 3) {
          const i = Math.round(c[0] + offsets[s]);
          const j = Math.round(c[1] + offsets[s + 1]);
          const k = Math.round(c[2] + offsets[s + 2]);
          if (i < 0 || j < 0 || k < 0 || i >= mx || j >= my || k >= mz) continue;
          hit += region[(k * my + j) * mx + i];
        }
        out[(z * Y + y) * X + x] = hit / count;
      }
  return out;
}

/** The grid voxels whose coverage reaches `threshold`, x fastest. */
export function roiMembers(coverage: Float32Array, dims: Vec3, threshold: number): Vec3[] {
  const [X, Y] = dims;
  const out: Vec3[] = [];
  for (let i = 0; i < coverage.length; i++) {
    if (coverage[i] > 0 && coverage[i] >= threshold) out.push([i % X, Math.floor(i / X) % Y, Math.floor(i / (X * Y))]);
  }
  return out;
}

export interface RoiStats {
  mean: number;
  /** Sample standard deviation; NaN for a single value. */
  sd: number;
  /** Voxels with a finite map value. */
  n: number;
}

/** The map's value at the voxel nearest the centre of grid voxel `v`; NaN
 *  outside the map or where it holds no finite value. */
export function mapValueAt(map: FieldMap, gridAffine: Float64Array, v: readonly number[]): number {
  const inv = map.rasMmToVoxel;
  const at = inv ? nearestVoxel(applyAffine(inv, applyAffine(gridAffine, v)), map.dims) : null;
  if (!at) return NaN;
  const value = map.hz[(at[2] * map.dims[1] + at[1]) * map.dims[0] + at[0]];
  return Number.isFinite(value) ? value : NaN;
}

/**
 * Mean and SD of `map` over the grid voxels `members` (see mapValueAt);
 * voxels without a value are left out. Null when none has one.
 */
export function roiMapStats(map: FieldMap, gridAffine: Float64Array, members: Vec3[]): RoiStats | null {
  return meanSd(members.map((v) => mapValueAt(map, gridAffine, v)).filter(Number.isFinite));
}

/** Mean and sample SD of `values`; null when there are none. */
export function meanSd(values: readonly number[]): RoiStats | null {
  const n = values.length;
  if (n === 0) return null;
  const mean = values.reduce((a, b) => a + b, 0) / n;
  const sd = n > 1 ? Math.sqrt(values.reduce((a, b) => a + (b - mean) ** 2, 0) / (n - 1)) : NaN;
  return { mean, sd, n };
}

/**
 * Volume `frame` of a map NIfTI (the last one past its end) placed as NiiVue
 * draws it, for sampling what is on screen.
 */
export function shownMapField(buf: ArrayBuffer, name: string, frame = 0): FieldMap {
  const h = parseNifti1Header(buf);
  const dims = spatialDims(h);
  const n = dims[0] * dims[1] * dims[2];
  const f = Math.min(Math.max(0, Math.round(frame)), Math.max(1, Math.floor(voxelCount(h) / n)) - 1);
  const all = scalarValues(buf, h, n * (f + 1));
  const hz = all ? all.subarray(n * f) : firstScalarVolume(buf, name).data;
  return { name, dims, hz, rasMmToVoxel: invertAffine4(h.affine) };
}

const mapBuffers = new WeakMap<File, Promise<ArrayBuffer>>();

/** Volume `frame` of map `file` (see shownMapField); each file is read once,
 *  a failed read again next time. */
export async function shownMapVolume(
  file: File,
  label: string,
  frame: number,
  read: (file: File) => Promise<ArrayBuffer> = readNiftiBuffer,
): Promise<FieldMap> {
  let buf = mapBuffers.get(file);
  if (!buf) {
    buf = read(file);
    mapBuffers.set(file, buf);
    buf.catch(() => mapBuffers.delete(file));
  }
  return shownMapField(await buf, label, frame);
}

/** Volume `frame` of an uncompressed NIfTI file, such as a spectral-point image, read without
 *  the file's other volumes (see shownMapField). */
export async function shownMapFrame(file: File, name: string, frame: number): Promise<FieldMap> {
  const head = await readNiftiHeadBuffer(file);
  const h = parseNifti1Header(head);
  const [X, Y, Z] = spatialDims(h);
  const bytes = X * Y * Z * (h.bitpix / 8);
  const frames = Math.max(1, Math.floor(voxelCount(h) / (X * Y * Z)));
  const at = head.byteLength + Math.min(Math.max(0, Math.round(frame)), frames - 1) * bytes;
  const out = new Uint8Array(head.byteLength + bytes);
  out.set(new Uint8Array(head));
  out.set(new Uint8Array(await file.slice(at, at + bytes).arrayBuffer()), head.byteLength);
  return shownMapField(out.buffer, name);
}

/** The region as a uint8 0/1 NIfTI on the mask's own grid, for display. */
export function regionNiftiFile(mask: Pick<RoiMask, "dims" | "affine">, region: Uint8Array, name: string): File {
  const out = new ArrayBuffer(NIFTI_HEADER_BYTES + region.length);
  writeNiftiHeader(new DataView(out), [...mask.dims], mask.affine, { code: 2, bits: 8 });
  new Uint8Array(out, NIFTI_HEADER_BYTES).set(region);
  return new File([out], `${name}.nii`);
}
