// The spectrum series a study offers for the plot, each with a fixed label,
// colour and line style, and which of them start checked.
//
// Colour follows the series, never what else is checked: the same series is
// drawn the same way in every voxel and in every selection. The main spectrum
// takes the text ink, other spectra and each fitter's window, fit and baseline
// take the categorical slots in a fixed order, residuals stay grey. Line style
// is the second channel: dashed baselines, long-dashed fitted windows, dotted
// residuals.

import { channelOf, channelParent } from "../ingest/channels";
import { rotatedProjection } from "../ingest/spectralMath";
import {
  DENOISED_SPECTRA,
  fitterOf,
  FITTER_ORDER,
  seriesBase,
  UNPROCESSED_SPECTRA,
  variantOf,
  VARIANT_LABELS,
  VARIANT_ORDER,
  type Fitter,
  type Variant,
} from "../ingest/variants";
import { fmtGain } from "./format";
import type { PlotTrace } from "./plotData";
import type { AxisSamples, VoxelTrace } from "./plotScale";

export type SeriesKind = "spectrum" | "window" | "fit" | "baseline" | "residual";

/** A colour for the dark and for the light theme. */
export type ThemeColour = readonly [dark: string, light: string];

export interface SeriesItem {
  /** The cube's name; `residual:<fit>` for a residual. */
  key: string;
  kind: SeriesKind;
  variant: Variant;
  fitter: Fitter | null;
  label: string;
  /** The group the series menu lists it under, and its name within that group. */
  group: string;
  short: string;
  /** The cube read for it; for a residual, the fit. */
  cube: string;
  /** Residual: the series the fit is subtracted from. */
  input?: string;
  /** Window, fit, baseline and residual: the full spectrum of their variant,
   *  whose amplitude scale they are calibrated onto, when the study has it. */
  full?: string;
  colour: ThemeColour;
  /** Canvas / SVG dash pattern in px, null for a solid line. */
  dash: readonly number[] | null;
  /** Multiplier on the base line width. */
  width: number;
}

// The documented categorical palette, slots 1-8 (dark, light).
export const SLOT: ThemeColour[] = [
  ["#3987e5", "#2a78d6"], // 1 blue
  ["#d95926", "#eb6834"], // 2 orange
  ["#199e70", "#1baf7a"], // 3 aqua
  ["#c98500", "#eda100"], // 4 yellow
  ["#d55181", "#e87ba4"], // 5 magenta
  ["#008300", "#008300"], // 6 green
  ["#9085e9", "#6250d6"], // 7 violet
  ["#e66767", "#e34948"], // 8 red
];
const INK: ThemeColour = ["#eeeeee", "#000000"];
const NEUTRAL: ThemeColour = ["#9a9a9a", "#6b6b6b"];
const RESIDUAL: ThemeColour[] = [
  ["#888888", "#7f7f7f"],
  ["#b0b0b0", "#555555"],
];

// Slots by role: spectra after the main one, then per fitter group its fit,
// baseline and fitted window. More than the slots fold to the neutral grey.
const SPECTRUM_SLOTS = [SLOT[2], SLOT[6]];
const GROUP_SLOTS: { fit: ThemeColour; baseline: ThemeColour; window: ThemeColour }[] = [
  { fit: SLOT[0], baseline: SLOT[1], window: SLOT[3] },
  { fit: SLOT[4], baseline: SLOT[5], window: SLOT[7] },
];

const DASH: Record<SeriesKind, readonly number[] | null> = {
  spectrum: null,
  window: [10, 4],
  fit: null,
  baseline: [6, 4],
  residual: [2, 3],
};
const WIDTH: Record<SeriesKind, number> = { spectrum: 1.25, window: 1, fit: 1.25, baseline: 1, residual: 0.75 };

const KIND_LABEL: Record<SeriesKind, string> = {
  spectrum: "Spectrum",
  window: "Fitted window",
  fit: "Fit",
  baseline: "Baseline",
  residual: "Residual",
};

function kindOf(name: string): Exclude<SeriesKind, "residual"> {
  const base = seriesBase(name);
  if (base === "Spectra_window") return "window";
  if (base === "Fits") return "fit";
  if (base === "Baselines") return "baseline";
  return "spectrum";
}

const isPlainSpectra = (name: string) => seriesBase(name) === "Spectra";

/** Order of the spectra: the denoised DMI series, then the suppressed ones, the unsuppressed last. */
function spectrumRank(name: string): number {
  if (name === DENOISED_SPECTRA) return -1;
  return isPlainSpectra(name) ? VARIANT_ORDER.indexOf(variantOf(name)) : VARIANT_ORDER.length;
}

const groupKey = (v: Variant, f: Fitter | null) => `${v}|${f ?? ""}`;

/**
 * Every series of a study (the loaded cube names) as the plot offers it: the
 * spectra first, the main one first, then each fitter's fitted window, fit,
 * baseline and residual. `fitterLabels` names the fitters.
 */
export function spectrumCatalog(names: Iterable<string>, fitterLabels: Record<Fitter, string>): SeriesItem[] {
  const all = [...names];
  const spectra = all
    .filter((n) => kindOf(n) === "spectrum")
    .sort((a, b) => spectrumRank(a) - spectrumRank(b) || a.localeCompare(b));
  const fullOf = (v: Variant) => spectra.find((n) => isPlainSpectra(n) && variantOf(n) === v && !fitterOf(n));

  const combined = new Set(spectra.filter((n) => channelOf(n) !== null).map(channelParent));
  let slot = 0;
  const items: SeriesItem[] = spectra.map((name, i) => {
    const variant = variantOf(name);
    const channel = channelOf(name);
    let label = name;
    let short = name;
    let group = "Spectra";
    if (name === DENOISED_SPECTRA) [label, short] = ["Spectrum (denoised)", "denoised"];
    else if (name === UNPROCESSED_SPECTRA) [label, short] = ["Spectrum (unprocessed)", "unprocessed"];
    else if (channel !== null) {
      // Channels of more than one series name theirs.
      const of = combined.size > 1 ? ` ${channelParent(name)}` : "";
      [label, short, group] = [`Channel ${channel}${of && ` (${of.trim()})`}`, `ch ${channel}${of}`, "Channels"];
    } else if (combined.has(name)) {
      short = combined.size > 1 ? `${name} combined` : "combined";
      label = `Spectrum (${combined.size > 1 ? `${name}, ` : ""}channels combined)`;
    } else if (isPlainSpectra(name)) {
      // The unsuppressed spectrum is the raw one (no lipid removal, no B0 correction),
      // unless the study holds its unprocessed spectra as well.
      short = variant !== "raw" ? VARIANT_LABELS[variant] : all.includes(UNPROCESSED_SPECTRA) ? "processed" : "raw";
      label = spectra.length > 1 ? `Spectrum (${short})` : "Spectrum";
    }
    // Channels take the categorical slots in channel order; the other spectra the spectrum slots.
    const colour =
      channel !== null ? SLOT[(channel - 1) % SLOT.length] : i === 0 ? INK : (SPECTRUM_SLOTS[slot++] ?? NEUTRAL);
    return {
      key: name,
      kind: "spectrum",
      variant,
      fitter: fitterOf(name),
      label,
      group,
      short,
      cube: name,
      colour,
      dash: DASH.spectrum,
      width: WIDTH.spectrum,
    };
  });

  // Fitter groups: one per suppression and fitter that wrote a window, fit or baseline.
  const grouped = all.filter((n) => kindOf(n) !== "spectrum");
  const groups = [...new Set(grouped.map((n) => groupKey(variantOf(n), fitterOf(n))))].sort((a, b) => {
    const [va, fa] = a.split("|");
    const [vb, fb] = b.split("|");
    return (
      VARIANT_ORDER.indexOf(va as Variant) - VARIANT_ORDER.indexOf(vb as Variant) ||
      (fa ? FITTER_ORDER.indexOf(fa as Fitter) + 1 : 0) - (fb ? FITTER_ORDER.indexOf(fb as Fitter) + 1 : 0)
    );
  });
  const groupVariants = new Set(groups.map((g) => g.split("|")[0]));

  groups.forEach((g, gi) => {
    const [vs, fs] = g.split("|");
    const variant = vs as Variant;
    const fitter = (fs || null) as Fitter | null;
    const inGroup = grouped.filter((n) => groupKey(variantOf(n), fitterOf(n)) === g);
    const find = (k: SeriesKind) => inGroup.find((n) => kindOf(n) === k);
    const parts = [
      fitter ? fitterLabels[fitter] : null,
      groupVariants.size > 1 ? VARIANT_LABELS[variant] : null,
    ].filter((p): p is string => !!p);
    const label = (k: SeriesKind) => (parts.length > 0 ? `${KIND_LABEL[k]} (${parts.join(", ")})` : KIND_LABEL[k]);
    const slots = GROUP_SLOTS[gi];
    const full = fullOf(variant);
    const group = parts.length > 0 ? parts.join(", ") : "Fit";
    const base = { variant, fitter, full, group, width: 1 };
    for (const kind of ["window", "fit", "baseline"] as const) {
      const cube = find(kind);
      if (!cube) continue;
      items.push({
        ...base,
        key: cube,
        kind,
        label: label(kind),
        short: KIND_LABEL[kind],
        cube,
        colour: slots?.[kind] ?? NEUTRAL,
        dash: DASH[kind],
        width: WIDTH[kind],
      });
    }
    const fit = find("fit");
    const input = find("window") ?? full;
    if (fit && input) {
      items.push({
        ...base,
        key: `residual:${fit}`,
        kind: "residual",
        label: label("residual"),
        short: KIND_LABEL.residual,
        cube: fit,
        input,
        colour: RESIDUAL[gi] ?? NEUTRAL,
        dash: DASH.residual,
        width: WIDTH.residual,
      });
    }
  });
  return items;
}

/**
 * The series to start with: the main spectrum, and the fit and baseline of the
 * first fitter of its suppression (else of the first fitter group).
 */
export function defaultSelection(catalog: SeriesItem[]): Set<string> {
  const out = new Set<string>();
  const main = catalog.find((s) => s.kind === "spectrum") ?? catalog[0];
  if (!main) return out;
  out.add(main.key);
  const fits = catalog.filter((s) => s.kind === "fit");
  const fit = fits.find((s) => s.variant === main.variant) ?? fits[0];
  if (fit) {
    out.add(fit.key);
    const baseline = catalog.find((s) => s.kind === "baseline" && s.variant === fit.variant && s.fitter === fit.fitter);
    if (baseline) out.add(baseline.key);
  }
  return out;
}

/**
 * The selection for a study: the remembered keys it holds, or its default when
 * it holds none of them.
 */
export function selectionFor(catalog: SeriesItem[], remembered: ReadonlySet<string> | null): Set<string> {
  if (remembered) {
    const kept = new Set(catalog.filter((s) => remembered.has(s.key)).map((s) => s.key));
    if (kept.size > 0) return kept;
  }
  return defaultSelection(catalog);
}

/**
 * The series the plot's ppm axis and the pick are taken from: the first checked
 * spectrum, else the first checked fitted window, fit or baseline, in catalog
 * order; a residual alone gives its fit's axis. Null when nothing is checked.
 */
export function referenceSeries(catalog: SeriesItem[], checked: ReadonlySet<string>): SeriesItem | null {
  const on = catalog.filter((s) => checked.has(s.key));
  return on.find((s) => s.kind === "spectrum") ?? on.find((s) => s.kind !== "residual") ?? on[0] ?? null;
}

/**
 * The selection a study starts with: the main spectrum alone when its windowed
 * series are mis-scaled, else the remembered keys it holds, else its default.
 */
export function startingSeries(
  catalog: SeriesItem[],
  remembered: ReadonlySet<string> | null,
  misScaled: boolean,
): Set<string> {
  const main = catalog.find((s) => s.kind === "spectrum");
  if (misScaled && main) return new Set([main.key]);
  return remembered ? selectionFor(catalog, remembered) : defaultSelection(catalog);
}

/** The selection with `key` checked if it was not, unchecked if it was. */
export function toggledSeries(checked: ReadonlySet<string>, key: string): Set<string> {
  const next = new Set(checked);
  if (next.has(key)) next.delete(key);
  else next.add(key);
  return next;
}

/** `line` straight between a series' own samples, as on its own axis: the magnitude
 *  of a complex value interpolated between two of them would dip. */
function joined(line: Float32Array, samples: AxisSamples | undefined): Float32Array {
  if (!samples) return line;
  const { ppm, at } = samples;
  for (let k = 1; k < at.length; k++) {
    const [a, b] = [at[k - 1], at[k]];
    for (let j = a + 1; j < b; j++) {
      const w = (ppm[j] - ppm[a]) / (ppm[b] - ppm[a]);
      line[j] = line[a] * (1 - w) + line[b] * w;
    }
  }
  return line;
}

/**
 * The plotted lines, in the order of `traces`: each projected through the
 * display mode and phase, a residual as its input minus its fit, scaled by its
 * calibration and MATCH PEAKS `gain`, the gain named in its label. The main
 * spectrum is drawn over the other spectra, fitter series over both.
 */
export function plotTraces(
  traces: VoxelTrace[],
  catalog: SeriesItem[],
  gain: (t: VoxelTrace) => number,
  mode: "real" | "imag" | "abs",
  phase: number,
): PlotTrace[] {
  const mainKey = catalog.find((s) => s.kind === "spectrum")?.key;
  return traces.map((t) => {
    const g = gain(t);
    const k = t.calibration * g;
    const data = joined(rotatedProjection(t.re, t.im, mode, phase)!, t.samples);
    if (t.fitRe && t.fitIm) {
      const fit = joined(rotatedProjection(t.fitRe, t.fitIm, mode, phase)!, t.fitSamples);
      for (let i = 0; i < data.length; i++) data[i] -= fit[i];
    }
    const scale = Number.isFinite(k) ? k : 1;
    if (scale !== 1) for (let i = 0; i < data.length; i++) data[i] *= scale;
    return {
      key: t.item.key,
      label: (g !== 1 && Number.isFinite(g) ? `${t.item.label} ×${fmtGain(g)}` : t.item.label) + (t.labelSuffix ?? ""),
      data,
      colour: t.item.colour,
      dash: t.item.dash,
      width: t.item.width,
      layer: t.item.kind === "spectrum" ? (t.item.key === mainKey ? 1 : 0) : 2,
      scale,
    };
  });
}

const PROVENANCE_ROLE = {
  fit: "fit",
  baseline: "baseline",
  window: "windowed spectrum",
  spectrum: "spectrum",
} as const;

/**
 * What the provenance record covers: the series on display in the order the
 * panel lists them (the map, then the checked fits, baselines, windows and
 * spectra, each cube once), and the fitter it names, that of the first
 * checked fitter series when the study has more than one fitter.
 */
export function provenanceSeries(
  catalog: SeriesItem[],
  checked: ReadonlySet<string>,
  mapName: string | null,
): { fitter: Fitter | null; shown: { role: string; name: string }[] } {
  const on = catalog.filter((s) => checked.has(s.key));
  const fitters = new Set(catalog.map((s) => s.fitter).filter((f) => f !== null));
  const fitter = fitters.size > 1 ? (on.find((s) => s.fitter !== null)?.fitter ?? null) : null;
  const shown: { role: string; name: string }[] = [];
  const add = (role: string, name: string | null | undefined) => {
    if (name && !shown.some((s) => s.name === name)) shown.push({ role, name });
  };
  add("map", mapName);
  for (const kind of ["fit", "baseline", "window", "spectrum"] as const) {
    for (const s of on) if (s.kind === kind) add(PROVENANCE_ROLE[kind], s.cube);
  }
  return { fitter, shown };
}
