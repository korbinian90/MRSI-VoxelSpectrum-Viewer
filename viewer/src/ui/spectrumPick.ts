// The spectrum panel at a picked voxel: every checked series read at the voxel
// that shows the same place, calibrated onto its full spectrum's scale, shifted
// by the display B0 correction, put on the reference's ppm axis, and for a 2H
// study the peak integrals of every repetition.

import type { Vec3 } from "../ingest/affine";
import {
  b0ShiftPpm,
  fieldAtMm,
  isWindowSlice,
  shiftSpectrum,
  unshiftableReason,
  voxelCentreMm,
  type FieldMap,
  type SeriesB0,
} from "../ingest/b0Display";
import { DEUTERIUM_PEAKS, type Nucleus } from "../ingest/nucleus";
import { pickedCubeVoxel, voxelInSeries, type Pick } from "../ingest/seriesVoxel";
import { jointAxis, ppmAxis, resampleOntoPpm, samplesOn, type GridGeometry, type SpectraCube } from "../ingest/spectra";
import { activePpmRange, rotatedProjection } from "../ingest/spectralMath";
import { peakIntegrals } from "../ingest/timeCourse";
import { FITTER_LABELS, VARIANT_LABELS } from "../ingest/variants";
import type { AxisSamples, VoxelTrace } from "./plotScale";
import { referenceSeries, type SeriesItem } from "./spectrumSeries";

export type Complex = { real: Float32Array; imag: Float32Array };

/** What the read takes from the viewer. The getters are asked at the moment
 *  each value is needed, as the viewer's state may change while voxels load. */
export interface PickState {
  catalog: SeriesItem[];
  checked: ReadonlySet<string>;
  cubes: () => Map<string, SpectraCube>;
  geometry: () => GridGeometry | null;
  /** The windowed series are mis-scaled, so no calibration is taken from them. */
  misScaled: () => boolean;
  /** The full spectra the display B0 correction shifts; empty while it is off. */
  b0Cubes: () => SpectraCube[];
  fieldMap: () => FieldMap | null;
  nucleus: () => Nucleus;
  seriesReps: () => Map<string, (SpectraCube | undefined)[]>;
}

/** How the read gets voxels, calibrations and B0 records. */
export interface PickReaders {
  voxel: (cube: SpectraCube, x: number, y: number, z: number) => Promise<Complex>;
  windowScale: (full: SpectraCube, window: SpectraCube) => Promise<number | null>;
  b0Decision: (cube: SpectraCube) => Promise<SeriesB0>;
}

/** Where each part of the panel goes, as soon as it is known. */
export interface PickSink {
  notes(notes: string[]): void;
  voxel(index: Vec3 | null): void;
  /** Empty the plot, the B0 status and the time course. */
  clear(): void;
  b0Status(status: string | null): void;
  traces(ppm: Float32Array, traces: VoxelTrace[]): void;
  timeCourse(course: { label: string; values: number[][] } | null): void;
  activeRange(range: [number, number] | null): void;
}

/**
 * The display B0 correction at one voxel: each target spectrum shifted by
 * the voxel's B0 map value where its series is not corrected yet (null where
 * it is left as it is), a status line for what was done, and a warning in
 * `notes` for every series that should have been shifted but could not be.
 */
export async function b0Corrected(
  map: FieldMap,
  refCube: SpectraCube,
  index: [number, number, number],
  targets: [SpectraCube, Complex][],
  notes: string[],
  decide: (cube: SpectraCube) => Promise<SeriesB0>,
  geometry: () => GridGeometry | null,
): Promise<{ shifted: (Complex | null)[]; status: string | null; hz: number | null }> {
  const decisions = await Promise.all(targets.map(([c]) => decide(c)));
  const at = fieldAtMm(map, voxelCentreMm(refCube, geometry(), index));
  const out: (Complex | null)[] = targets.map(() => null);
  const shifted: SpectraCube[] = [];
  const kept: string[] = [];
  let byName = false;
  targets.forEach(([c, v], i) => {
    const d = decisions[i];
    if (d.corrected) {
      kept.push(c.name);
      return;
    }
    const why =
      d.corrected === null
        ? "Nothing records whether it is B0-corrected already."
        : !at.ok
          ? at.note
          : unshiftableReason(c);
    if (why || !at.ok) {
      notes.push(`B0 correction (display): ${c.name} is not shifted. ${why}`);
      return;
    }
    out[i] = shiftSpectrum(v, c, at.hz);
    shifted.push(c);
    byName ||= d.basis === "name";
  });
  const parts: string[] = [];
  if (shifted.length > 0 && at.ok) {
    const ppmShift = b0ShiftPpm(at.hz, shifted[0]);
    const signed = (x: number, digits: number) => `${x >= 0 ? "+" : "-"}${Math.abs(x).toFixed(digits)}`;
    parts.push(
      `${shifted.map((c) => c.name).join(" and ")} shifted by ${signed(ppmShift, 3)} ppm ` +
        `(${map.name} ${signed(at.hz, 1)} Hz at voxel (${at.index.join(", ")}))`,
    );
    if (byName) parts.push("no B0 step recorded, so taken as uncorrected by name");
  }
  if (kept.length > 0) parts.push(`${kept.join(" and ")} already B0-corrected`);
  return {
    shifted: out,
    status: parts.length > 0 ? `B0 correction (display): ${parts.join("; ")}.` : null,
    hz: at.ok ? at.hz : null,
  };
}

/** What one read of the checked series needs, worked out once per read. */
export interface ReadPlan {
  on: SeriesItem[];
  ref: SeriesItem;
  refCube: SpectraCube;
  /** The fitter groups whose window is calibrated onto their full spectrum. */
  groups: Map<string, { full: SpectraCube; window: SpectraCube; label: string }>;
  /** The full spectra the display B0 correction shifts. */
  b0Cubes: SpectraCube[];
  /** The ppm axis every series is put on: the reference's samples, and those of
   *  the others where they lie on another grid. */
  axis: Float32Array;
  /** Per series that has samples on part of the axis only: those points. */
  samples: Map<string, AxisSamples>;
}

/** The plan for reading the checked series, or null when nothing is checked. */
export function planRead(s: PickState): ReadPlan | null {
  const cat = s.catalog;
  const on = cat.filter((item) => s.checked.has(item.key));
  const ref = referenceSeries(cat, s.checked);
  const refCube = ref ? s.cubes().get(ref.cube) : undefined;
  if (!ref || !refCube) return null;
  // Calibration per fitter group: one factor for the study brings the
  // window, fit, baseline and residual onto the full series' scale. Skipped
  // when the windowed series are flagged mis-scaled, whose ppm positions make
  // that factor meaningless.
  const groups: ReadPlan["groups"] = new Map();
  for (const item of on) {
    if (item.kind === "spectrum" || !item.full || s.misScaled()) continue;
    const g = `${item.variant}|${item.fitter ?? ""}`;
    if (groups.has(g)) continue;
    const win = cat.find((w) => w.kind === "window" && w.variant === item.variant && w.fitter === item.fitter);
    const full = s.cubes().get(item.full);
    const window = win ? s.cubes().get(win.cube) : undefined;
    if (!full || !window) continue;
    groups.set(g, {
      full,
      window,
      label: item.fitter ? FITTER_LABELS[item.fitter] : VARIANT_LABELS[item.variant],
    });
  }
  // The display B0 correction shifts each uncorrected full spectrum drawn,
  // also where a residual is taken from it.
  const names = new Set(on.flatMap((item) => (item.input ? [item.cube, item.input] : [item.cube])));
  const drawn = [...names].flatMap((n) => {
    const cube = s.cubes().get(n);
    return cube ? [[n, cube] as const] : [];
  });
  const axis = jointAxis(
    refCube,
    drawn.map(([, c]) => c),
  );
  const samples: ReadPlan["samples"] = new Map();
  for (const [n, c] of drawn) {
    const at = samplesOn(c, axis);
    if (at.length < axis.length) samples.set(n, { ppm: axis, at });
  }
  return { on, ref, refCube, groups, b0Cubes: s.b0Cubes(), axis, samples };
}

/** Each fitter group's calibration factor, 1 where none could be taken (with a note). */
export async function calibrate(plan: ReadPlan, readers: PickReaders, notes: string[]): Promise<Map<string, number>> {
  const cal = await Promise.all(
    [...plan.groups.entries()].map(async ([g, { full, window, label }]) => {
      const k = await readers.windowScale(full, window);
      if (k === null) {
        const note =
          `The ${label} series are drawn without scale calibration: ` +
          `no voxel of ${window.name} could be compared with ${full.name}.`;
        if (!notes.includes(note)) notes.push(note);
      }
      return [g, k ?? 1] as const;
    }),
  );
  return new Map(cal);
}

/** The checked series at one voxel of the reference, as the plot takes them. */
export interface VoxelRead {
  traces: VoxelTrace[];
  b0Status: string | null;
  /** The series the display B0 correction shifted here, and the field it took. */
  shifted: Set<string>;
  hz: number | null;
}

/**
 * Read every checked series at reference voxel `idx`: each at the voxel that
 * shows the same place, B0-shifted where the display correction applies, on
 * the plan's ppm axis. Null once `current` says the read was superseded.
 */
export async function tracesAt(
  plan: ReadPlan,
  s: PickState,
  readers: PickReaders,
  idx: Vec3,
  calibration: Map<string, number>,
  notes: string[],
  current: () => boolean,
): Promise<VoxelRead | null> {
  const { on, refCube, b0Cubes } = plan;
  // Every other series is read at the voxel that shows the same place, which
  // is the same index only when it shares the reference's grid.
  const voxelOf = (cube: SpectraCube): [number, number, number] | null => {
    if (cube === refCube) return idx;
    const r = voxelInSeries(refCube, idx, cube, s.geometry());
    if (r.note && !notes.includes(r.note)) notes.push(r.note);
    return r.ok ? r.index : null;
  };
  const reads = new Map<string, Promise<Complex | null>>();
  const read = (name: string | undefined): Promise<Complex | null> => {
    const cube = name ? s.cubes().get(name) : undefined;
    if (!name || !cube) return Promise.resolve(null);
    let hit = reads.get(name);
    if (!hit) {
      const at = voxelOf(cube);
      hit = at ? readers.voxel(cube, ...at) : Promise.resolve(null);
      reads.set(name, hit);
    }
    return hit;
  };

  const values = await Promise.all(on.map((item) => Promise.all([read(item.cube), read(item.input)])));
  const b0Values = await Promise.all(b0Cubes.map((c) => read(c.name)));
  if (!current()) return null;
  const b0Pairs: [SpectraCube, Complex][] = [];
  b0Cubes.forEach((c, i) => {
    const v = b0Values[i];
    if (v) b0Pairs.push([c, v]);
  });
  const field = s.fieldMap();
  const b0 =
    field && b0Pairs.length > 0
      ? await b0Corrected(field, refCube, idx, b0Pairs, notes, readers.b0Decision, s.geometry)
      : null;
  if (!current()) return null;
  const shifted = new Map<string, Complex>();
  b0?.shifted.forEach((v, i) => {
    if (v) shifted.set(b0Pairs[i][0].name, v);
  });

  const ax = plan.axis;
  const onAxis = (name: string | undefined, v: Complex | null): Complex | null => {
    const cube = name ? s.cubes().get(name) : undefined;
    if (!name || !cube || !v) return null;
    const shown = shifted.get(name) ?? v;
    return cube === refCube && ax.length === cube.shape[3] ? shown : resampleOntoPpm(shown, cube, ax);
  };
  const traces: VoxelTrace[] = [];
  on.forEach((item, i) => {
    const [v, input] = values[i];
    const k = item.kind === "spectrum" ? 1 : (calibration.get(`${item.variant}|${item.fitter ?? ""}`) ?? 1);
    if (item.kind === "residual") {
      const fit = onAxis(item.cube, v);
      const data = onAxis(item.input, input);
      if (fit && data) {
        traces.push({
          item,
          re: data.real,
          im: data.imag,
          fitRe: fit.real,
          fitIm: fit.imag,
          calibration: k,
          samples: plan.samples.get(item.input!),
          fitSamples: plan.samples.get(item.cube),
        });
      }
      return;
    }
    const data = onAxis(item.cube, v);
    if (data) traces.push({ item, re: data.real, im: data.imag, calibration: k, samples: plan.samples.get(item.cube) });
  });
  return { traces, b0Status: b0?.status ?? null, shifted: new Set(shifted.keys()), hz: b0?.hz ?? null };
}

/** The x range to start from: the reference's own non-zero extent. */
export function autoRange(ax: Float32Array, traces: VoxelTrace[], ref: SeriesItem): [number, number] | null {
  // Magnitude, so it's phase-independent. The full Spectra is non-zero across
  // the whole acquired range, so auto shows the full spectrum and only trims
  // exact-zero padding; a windowed/masked series would trim its zero tails.
  const main = traces.find((t) => t.item.key === ref.key) ?? traces[0];
  return main ? activePpmRange(ax, rotatedProjection(main.re, main.im, "abs", 0)) : null;
}

/**
 * Fill the spectrum panel for `picked` into `sink`. `current` is asked after
 * every read; once a newer pick or a change of the checked series has
 * superseded this one, nothing more reaches the sink.
 */
export async function readPick(
  picked: Pick,
  s: PickState,
  readers: PickReaders,
  sink: PickSink,
  current: () => boolean,
): Promise<void> {
  const plan = planRead(s);
  if (!plan) {
    sink.clear();
    sink.notes([]);
    return;
  }
  const { ref, refCube } = plan;

  // Map the world-mm pick onto the cube through the PatrefImage companion
  // geometry: the sequence reconstructs the PatrefImage and the spectra on
  // identical voxels, so `patref_affine^-1 . mm` is the exact spectra voxel.
  // This needs no spectroscopy header (often absent on classic VE exports)
  // and is immune to NiiVue's RAS voxel reordering, since it works purely in
  // world mm. When the companion grid is unavailable or not on the cube's
  // grid we fall back to the cube's own affine, then to proportional index
  // scaling.
  // A null index means the click is outside the spectroscopy FOV: the panel is
  // cleared rather than filled from a less precise mapping.
  const { index: cubeIdx, notes } = pickedCubeVoxel(s.geometry(), refCube, picked);
  sink.notes(notes);
  if (!cubeIdx) {
    sink.clear();
    sink.voxel(null);
    return;
  }
  sink.voxel(cubeIdx);
  const idx = cubeIdx;
  sink.notes([...notes]);

  try {
    const calibration = await calibrate(plan, readers, notes);
    const got = await tracesAt(plan, s, readers, idx, calibration, notes, current);
    // A newer pick (or a change of the checked series) superseded us.
    if (!got) return;
    sink.notes([...notes]);
    sink.b0Status(got.b0Status);
    const ax = plan.axis;
    sink.traces(ax, got.traces);
    // All repetitions of a series share its grid, so `idx` is the voxel in each.
    const reps = s.nucleus() === "2H" ? (s.seriesReps().get(ref.cube) ?? []) : [];
    if (new Set(reps).size > 1) {
      const all = await Promise.all(reps.map((c) => (c ? readers.voxel(c, ...idx) : null)));
      if (!current()) return;
      const piece = ref.kind !== "spectrum" || isWindowSlice(reps.find((c) => c)!);
      sink.timeCourse({
        label: ref.label,
        values: all.map((v, i) =>
          v
            ? peakIntegrals(ppmAxis(reps[i]!), v.real, v.imag, undefined, undefined, piece)
            : DEUTERIUM_PEAKS.map(() => NaN),
        ),
      });
    } else {
      sink.timeCourse(null);
    }
    sink.activeRange(autoRange(ax, got.traces, ref));
  } catch (e: unknown) {
    if (!current()) return;
    console.error("voxelSpectrum failed:", e);
  }
}
