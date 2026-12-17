// A map's values along one axis of the spectra grid: through the crosshair
// voxel, or the mean per slice across the axis of a band around it, of the
// whole slice or of a region of interest; or along a line drawn on the brain.

import { applyAffine, invertAffine4, nearestVoxel, type Vec3 } from "./affine";
import type { FieldMap } from "./b0Display";
import type { Grid } from "./mrsiFrame";
import { mapValueAt } from "./roi";

export type Axis = 0 | 1 | 2;

const WORLD = ["R", "A", "S"] as const;
const OPPOSITE = { R: "L", A: "P", S: "I" } as const;

/** A grid axis as the world sees it: the unit vector turned towards +R, +A or
 *  +S, whichever it runs along most, and that direction's name. */
export function axisDirection(affine: Float64Array, axis: Axis): { unit: Vec3; toward: (typeof WORLD)[number] } {
  const col: Vec3 = [affine[axis], affine[4 + axis], affine[8 + axis]];
  const len = Math.hypot(...col) || 1;
  const main = col.map(Math.abs).indexOf(Math.max(...col.map(Math.abs)));
  const sign = col[main] < 0 ? -1 : 1;
  return { unit: col.map((v) => (sign * v) / len + 0) as Vec3, toward: WORLD[main] };
}

/** "x (L-R)": the grid axis and the world direction it runs towards. */
export function axisName(affine: Float64Array, axis: Axis): string {
  const { toward } = axisDirection(affine, axis);
  return `${"xyz"[axis]} (${OPPOSITE[toward]}-${toward})`;
}

/** Which voxels each point of the profile takes: the line through the
 *  crosshair voxel, a square band of 3 or 5 voxels around it, the whole slice
 *  across the axis, or the ROI's voxels in that slice. */
export type Spread = "line" | "band3" | "band5" | "slice" | "roi";

export interface ProfileSpec {
  axis: Axis;
  spread: Spread;
  /** The crosshair voxel; the line and the bands need it. */
  through: Vec3 | null;
  /** The ROI voxels, for the spread "roi". */
  members?: readonly Vec3[] | null;
  /** Leave out the voxels where the map is zero: outside the fitted voxels. */
  fittedOnly?: boolean;
}

export interface Profile {
  /** The grid axis it runs along; null for a line drawn on the brain. */
  axis: Axis | null;
  /** Voxel centres along the axis, in mm towards the axis' world direction;
   *  along a drawn line, their distance from its start. */
  positions: number[];
  /** The mean of the voxels taken in each slice; NaN where none has a value. */
  values: number[];
  /** Their sample SD; NaN below two voxels. */
  sd: number[];
  /** How many voxels each point takes. */
  counts: number[];
  /** Those voxels, as indices into the grid (x fastest). */
  voxels: number[][];
}

function positionsAlong(grid: Grid, axis: Axis, through: Vec3): number[] {
  const { unit } = axisDirection(grid.affine, axis);
  return Array.from({ length: grid.dims[axis] }, (_, i) => {
    const v: Vec3 = [...through];
    v[axis] = i;
    const mm = applyAffine(grid.affine, v);
    return mm[0] * unit[0] + mm[1] * unit[1] + mm[2] * unit[2];
  });
}

/** The grid voxel holding world point `mm`, or null outside the grid. */
export function gridVoxelAt(grid: Grid, inv: Float64Array, mm: readonly number[]): Vec3 | null {
  return nearestVoxel(applyAffine(inv, mm), grid.dims);
}

const HALF_WIDTH: Partial<Record<Spread, number>> = { line: 0, band3: 1, band5: 2 };

/** The voxels a spread takes, before their values are read; null when it needs a crosshair or ROI it lacks. */
function candidates(grid: Grid, spec: ProfileSpec): Vec3[] | null {
  const [X, Y, Z] = grid.dims;
  const half = HALF_WIDTH[spec.spread];
  if (half !== undefined) {
    const t = spec.through;
    if (!t) return null;
    const out: Vec3[] = [];
    const [a, b] = ([0, 1, 2] as Axis[]).filter((d) => d !== spec.axis);
    for (let i = 0; i < grid.dims[spec.axis]; i++)
      for (let da = -half; da <= half; da++)
        for (let db = -half; db <= half; db++) {
          const v: Vec3 = [...t];
          v[spec.axis] = i;
          v[a] += da;
          v[b] += db;
          if (v[a] >= 0 && v[a] < grid.dims[a] && v[b] >= 0 && v[b] < grid.dims[b]) out.push(v);
        }
    return out;
  }
  if (spec.spread === "roi") {
    // An ROI read for another grid may hold voxels outside this one.
    const inside = (spec.members ?? []).filter((v) => v.every((c, a) => c >= 0 && c < grid.dims[a]));
    return inside.length > 0 ? inside : null;
  }
  const out: Vec3[] = [];
  for (let z = 0; z < Z; z++) for (let y = 0; y < Y; y++) for (let x = 0; x < X; x++) out.push([x, y, z]);
  return out;
}

/**
 * The map along `spec.axis`: per slice across the axis, the mean and SD of
 * the map over the voxels the spread takes there. Voxels without a value
 * (outside the map, or hidden by the QC thresholds) are left out, and with
 * `fittedOnly` those where the map is zero. Null when the spread needs a
 * crosshair or an ROI that is not there.
 */
export function profileOf(map: FieldMap, grid: Grid, spec: ProfileSpec): Profile | null {
  const voxelsIn = candidates(grid, spec);
  if (!voxelsIn) return null;
  const n = grid.dims[spec.axis];
  const [X, Y] = grid.dims;
  const values = new Array<number>(n).fill(NaN);
  const m2 = new Array<number>(n).fill(0);
  const counts = new Array<number>(n).fill(0);
  const voxels = Array.from({ length: n }, () => [] as number[]);
  const centre: Vec3 = [0, 0, 0];
  for (const v of voxelsIn) {
    for (let a = 0; a < 3; a++) centre[a] += v[a] / voxelsIn.length;
    const value = mapValueAt(map, grid.affine, v);
    if (!Number.isFinite(value) || (spec.fittedOnly && value === 0)) continue;
    // Welford's running mean and sum of squared deviations.
    const i = v[spec.axis];
    counts[i]++;
    const delta = value - (counts[i] === 1 ? value : values[i]);
    values[i] = counts[i] === 1 ? value : values[i] + delta / counts[i];
    m2[i] += delta * (value - values[i]);
    voxels[i].push(v[0] + X * (v[1] + Y * v[2]));
  }
  const sd = m2.map((s, i) => (counts[i] > 1 ? Math.sqrt(s / (counts[i] - 1)) : NaN));
  // The line and the bands are placed through the crosshair; the slice and the
  // ROI through the centre of the voxels they take, which on an oblique grid
  // puts each slice where those voxels cross it.
  const ref = HALF_WIDTH[spec.spread] !== undefined ? spec.through! : centre;
  return { axis: spec.axis, positions: positionsAlong(grid, spec.axis, ref), values, sd, counts, voxels };
}

/** The map along `axis` through grid voxel `through`. */
export function lineProfile(map: FieldMap, grid: Grid, through: Vec3, axis: Axis): Profile {
  return profileOf(map, grid, { axis, spread: "line", through })!;
}

/** The mean of the map over the ROI voxels `members` in each slice across `axis`; null when none lies on the grid. */
export function roiProfile(map: FieldMap, grid: Grid, members: Vec3[], axis: Axis): Profile | null {
  return profileOf(map, grid, { axis, spread: "roi", through: null, members });
}

/**
 * The voxel to put the crosshair on for point `index`: the crosshair voxel
 * moved along the axis when the point takes it (always for the line and the
 * bands), else the voxel of the point nearest to it across the axis, or the
 * point's first voxel without a crosshair. Null for a point without voxels.
 */
export function profilePointVoxel(profile: Profile, grid: Grid, index: number, through: Vec3 | null): Vec3 | null {
  const [X, Y] = grid.dims;
  const at = (k: number): Vec3 => [k % X, Math.floor(k / X) % Y, Math.floor(k / (X * Y))];
  const list = profile.voxels[index] ?? [];
  if (list.length === 0) return null;
  if (!through || profile.axis === null) return at(list[0]);
  const want: Vec3 = [...through];
  want[profile.axis] = index;
  const wantK = want[0] + X * (want[1] + Y * want[2]);
  if (list.includes(wantK)) return want;
  // Nearest in mm: the voxels of a grid are rarely cubes.
  const wantMm = applyAffine(grid.affine, want);
  let best = at(list[0]);
  let bestD = Infinity;
  for (const k of list) {
    const v = at(k);
    const mm = applyAffine(grid.affine, v);
    const d = (mm[0] - wantMm[0]) ** 2 + (mm[1] - wantMm[1]) ** 2 + (mm[2] - wantMm[2]) ** 2;
    if (d < bestD) [best, bestD] = [v, d];
  }
  return best;
}

/**
 * The map along the line from world point `start` to `end` (RAS mm): one
 * point per grid voxel the line passes through, at the distance of the voxel
 * centre from `start` measured along the line. Voxels without a value, and
 * with `fittedOnly` those where the map is zero, stay as gaps. Null for a line
 * of no length or one that misses the grid.
 */
export function segmentProfile(
  map: FieldMap,
  grid: Grid,
  start: readonly number[],
  end: readonly number[],
  fittedOnly = false,
): Profile | null {
  const inv = invertAffine4(grid.affine);
  const d = [end[0] - start[0], end[1] - start[1], end[2] - start[2]];
  const length = Math.hypot(d[0], d[1], d[2]);
  if (!inv || !(length > 0)) return null;
  const unit = d.map((c) => c / length);
  // Steps of a quarter of the smallest voxel edge do not skip a voxel the line crosses.
  const edge = Math.min(
    ...([0, 1, 2] as Axis[]).map((a) => Math.hypot(grid.affine[a], grid.affine[4 + a], grid.affine[8 + a])),
  );
  const steps = Math.ceil(length / (edge / 4));
  const [X, Y] = grid.dims;
  const seen = new Set<number>();
  const found: { k: number; at: number; value: number }[] = [];
  for (let s = 0; s <= steps; s++) {
    const t = (length * s) / steps;
    const v = gridVoxelAt(grid, inv, [start[0] + t * unit[0], start[1] + t * unit[1], start[2] + t * unit[2]]);
    if (!v) continue;
    const k = v[0] + X * (v[1] + Y * v[2]);
    if (seen.has(k)) continue;
    seen.add(k);
    const c = applyAffine(grid.affine, v);
    const at = (c[0] - start[0]) * unit[0] + (c[1] - start[1]) * unit[1] + (c[2] - start[2]) * unit[2];
    const value = mapValueAt(map, grid.affine, v);
    found.push({ k, at, value: Number.isFinite(value) && !(fittedOnly && value === 0) ? value : NaN });
  }
  if (found.length === 0) return null;
  found.sort((a, b) => a.at - b.at);
  const ok = (f: { value: number }) => Number.isFinite(f.value);
  return {
    axis: null,
    positions: found.map((f) => f.at),
    values: found.map((f) => f.value),
    sd: found.map(() => NaN),
    counts: found.map((f) => (ok(f) ? 1 : 0)),
    voxels: found.map((f) => (ok(f) ? [f.k] : [])),
  };
}

/**
 * The voxels of the profile as a 0/1/2 volume on the grid (x fastest): 2 for
 * those of point `highlight`, 1 for the others it takes, or with `onlyHighlight`
 * none of the others (a whole-slice profile takes every voxel the map shows).
 */
export function profileVoxels(
  profile: Profile,
  grid: Grid,
  highlight: number | null = null,
  onlyHighlight = false,
): Uint8Array {
  const out = new Uint8Array(grid.dims[0] * grid.dims[1] * grid.dims[2]);
  profile.voxels.forEach((list, i) => {
    if (onlyHighlight && i !== highlight) return;
    for (const k of list) out[k] = i === highlight ? 2 : 1;
  });
  return out;
}

/** The profile as CSV: index along the axis, position in mm, mean, SD and voxel count; empty where there is none. */
export function profileCsv(profile: Profile, positionLabel: string, valueLabel: string): string {
  const quote = (s: string) => (/[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s);
  const num = (v: number) => (Number.isFinite(v) ? v.toPrecision(6) : "");
  const rows = profile.positions.map((p, i) =>
    [i, p.toFixed(3), num(profile.values[i]), num(profile.sd[i]), profile.counts[i]].join(","),
  );
  return [["index", quote(positionLabel), quote(valueLabel), "sd", "voxels"].join(","), ...rows].join("\n") + "\n";
}
