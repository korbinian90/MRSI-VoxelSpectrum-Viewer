// The spectrum panel for a region of interest: every checked series read at
// each voxel of the region exactly as a pick reads it (calibration, display
// B0 shift per voxel, ppm axis), then the complex spectra averaged.

import type { Vec3 } from "../ingest/affine";
import type { VoxelTrace } from "./plotScale";
import { autoRange, calibrate, planRead, tracesAt, type PickReaders, type PickState } from "./spectrumPick";

/** Where each part of the panel goes. */
export interface RoiSink {
  notes(notes: string[]): void;
  clear(): void;
  b0Status(status: string | null): void;
  traces(ppm: Float32Array, traces: VoxelTrace[]): void;
  activeRange(range: [number, number] | null): void;
  /** Voxels read so far, of `total`. */
  progress(done: number, total: number): void;
}

/** Voxels read at once. */
const BATCH = 8;
/** Distinct notes listed before the rest are counted. */
const MAX_NOTES = 4;

interface Sum {
  first: VoxelTrace;
  re: Float64Array;
  im: Float64Array;
  fitRe: Float64Array | null;
  fitIm: Float64Array | null;
  count: number;
  shifted: number;
}

function add(into: Float64Array, v: Float32Array): void {
  for (let i = 0; i < into.length; i++) into[i] += v[i];
}

function mean(sum: Float64Array, n: number): Float32Array {
  const out = new Float32Array(sum.length);
  for (let i = 0; i < sum.length; i++) out[i] = sum[i] / n;
  return out;
}

const signed = (x: number) => `${x >= 0 ? "+" : "-"}${Math.abs(x).toFixed(1)}`;

/**
 * Fill the spectrum panel with the mean over `voxels` (reference cube indices),
 * `note` saying how they were chosen in each trace's label. `current` is asked
 * after every batch; once it is false nothing more reaches the sink, so a newer
 * read, a cancel or another study ends this one.
 */
export async function readRoi(
  voxels: Vec3[],
  s: PickState,
  readers: PickReaders,
  sink: RoiSink,
  current: () => boolean,
  note?: string,
): Promise<void> {
  const plan = planRead(s);
  if (!plan || voxels.length === 0) {
    sink.clear();
    sink.notes([]);
    return;
  }
  const notes: string[] = [];
  const voxelNotes = new Map<string, number>();
  const sums = new Map<string, Sum>();
  const hz: number[] = [];
  const shiftedNames = new Set<string>();
  let anyKept = false;
  sink.progress(0, voxels.length);
  try {
    const calibration = await calibrate(plan, readers, notes);
    for (let start = 0; start < voxels.length; start += BATCH) {
      const batch = voxels.slice(start, start + BATCH);
      const reads = await Promise.all(
        batch.map(async (idx) => {
          const own: string[] = [];
          const got = await tracesAt(plan, s, readers, idx, calibration, own, current);
          return got && { got, own };
        }),
      );
      if (!current()) return;
      for (const r of reads) {
        if (!r) return;
        const { got, own } = r;
        for (const n of own) voxelNotes.set(n, (voxelNotes.get(n) ?? 0) + 1);
        if (got.hz !== null && got.shifted.size > 0) hz.push(got.hz);
        got.shifted.forEach((n) => shiftedNames.add(n));
        anyKept ||= !!got.b0Status?.includes("already B0-corrected");
        for (const t of got.traces) {
          let sum = sums.get(t.item.key);
          if (!sum) {
            const n = t.re.length;
            sum = {
              first: t,
              re: new Float64Array(n),
              im: new Float64Array(n),
              fitRe: t.fitRe ? new Float64Array(n) : null,
              fitIm: t.fitIm ? new Float64Array(n) : null,
              count: 0,
              shifted: 0,
            };
            sums.set(t.item.key, sum);
          }
          add(sum.re, t.re);
          add(sum.im, t.im);
          if (sum.fitRe && t.fitRe) add(sum.fitRe, t.fitRe);
          if (sum.fitIm && t.fitIm) add(sum.fitIm, t.fitIm);
          sum.count++;
          const source = t.item.kind === "residual" ? t.item.input : t.item.cube;
          if (source && got.shifted.has(source)) sum.shifted++;
        }
      }
      sink.progress(Math.min(voxels.length, start + BATCH), voxels.length);
    }

    const total = voxels.length;
    const traces: VoxelTrace[] = [...sums.values()].map((sum) => {
      const parts = [sum.count === total ? "ROI mean" : `ROI mean of ${sum.count} voxels`];
      if (note) parts.push(note);
      if (sum.shifted === sum.count) parts.push("B0-shifted per voxel");
      else if (sum.shifted > 0) parts.push(`B0-shifted in ${sum.shifted} of ${sum.count} voxels`);
      return {
        ...sum.first,
        re: mean(sum.re, sum.count),
        im: mean(sum.im, sum.count),
        fitRe: sum.fitRe ? mean(sum.fitRe, sum.count) : undefined,
        fitIm: sum.fitIm ? mean(sum.fitIm, sum.count) : undefined,
        labelSuffix: ` (${parts.join(", ")})`,
      };
    });
    const listed = [...voxelNotes.entries()];
    for (const [n, count] of listed.slice(0, MAX_NOTES)) notes.push(count > 1 ? `${n} (${count} voxels)` : n);
    if (listed.length > MAX_NOTES) notes.push(`${listed.length - MAX_NOTES} more notes on single voxels of the ROI.`);
    sink.notes(notes);

    let status: string | null = null;
    if (shiftedNames.size > 0) {
      const lo = Math.min(...hz);
      const hi = Math.max(...hz);
      status =
        `B0 correction (display): ${[...shiftedNames].join(" and ")} shifted per voxel by the B0 map before averaging ` +
        `(${hz.length} of ${total} voxels, ${signed(lo)} to ${signed(hi)} Hz).`;
    } else if (anyKept) {
      status = "B0 correction (display): the spectra are B0-corrected already; averaged as stored.";
    }
    sink.b0Status(status);
    const ax = plan.axis;
    sink.traces(ax, traces);
    sink.activeRange(autoRange(ax, traces, plan.ref));
  } catch (e: unknown) {
    if (!current()) return;
    console.error("ROI spectrum failed:", e);
    sink.notes([...notes, `The ROI spectrum could not be read: ${e instanceof Error ? e.message : String(e)}`]);
    sink.clear();
  }
}
