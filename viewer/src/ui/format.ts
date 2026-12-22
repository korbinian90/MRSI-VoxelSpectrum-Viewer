// Text for numbers and lists the page shows: manifest lines, crosshair
// readouts, legend gains, sizes, counts and the repetition slider.

import type { PpmBand } from "../ingest/bandMap";
import { concentrationUnit } from "../ingest/waterScaling";

/** Manifest text for a list of ingest complaints: the first few in full and
 *  then a count, so a study with many does not crowd out the rest. */
export function summarise(lines: string[], max = 3): string {
  if (lines.length <= max) return lines.join("; ");
  return `${lines.slice(0, max).join("; ")}; +${lines.length - max} more`;
}

/** "13.75 × 13.75 × 24" from a voxel size, trimmed to two decimals. */
export function fmtMm(v: number[]): string {
  return v.map((x) => String(Math.round(x * 100) / 100)).join(" × ");
}

/** A map value for the crosshair readout. NaN is a voxel the pipeline marked
 *  undefined, e.g. an uncertainty it could not estimate. */
export function fmtMapValue(v: number | null): string {
  if (v === null) return "-";
  if (Number.isNaN(v)) return "undefined";
  return Math.abs(v) >= 1e5 || (v !== 0 && Math.abs(v) < 1e-3) ? v.toExponential(3) : String(Number(v.toPrecision(5)));
}

/** The value of map `name` for the crosshair readout, with the unit of a
 *  concentration map, whose zero marks a voxel left undefined, or the `unit` the run records. */
export function fmtMapReading(v: number | null, name: string | null, unit?: string): string {
  const c = concentrationUnit(name);
  if (v === null || Number.isNaN(v)) return fmtMapValue(v);
  if (!c) return unit ? `${fmtMapValue(v)} ${unit}` : fmtMapValue(v);
  return v === 0 ? "undefined" : `${fmtMapValue(v)} ${c.unit}`;
}

/** A value of the spectral image; a voxel the masked image leaves out reads NaN. */
export function fmtSpectralValue(v: number | null, masked: boolean): string {
  return masked && v !== null && Number.isNaN(v) ? "outside the mask" : fmtMapValue(v);
}

/** The band area at the crosshair; a log image shows its value back in linear terms. */
export function fmtBandValue(v: number | null, log: boolean, masked: boolean): string {
  if (v === null || Number.isNaN(v)) return fmtSpectralValue(v, masked);
  return log ? `${fmtMapValue(10 ** v)} (log10 ${v.toFixed(2)})` : fmtMapValue(v);
}

/** A MATCH PEAKS factor for the legend: two digits, exponential when far from 1. */
export function fmtGain(k: number): string {
  return k >= 100 || k < 0.01 ? k.toExponential(1) : k.toPrecision(2);
}

/** "3.30 to 2.90 ppm" for a band [hi, lo]. */
export function fmtBand([hi, lo]: PpmBand): string {
  return `${hi.toFixed(2)} to ${lo.toFixed(2)} ppm`;
}

/** A file size in GB from 1 GB on, else in whole MB, at least 1. */
export function sizeLabel(bytes: number): string {
  return bytes >= 1024 ** 3
    ? `${(bytes / 1024 ** 3).toFixed(1)} GB`
    : `${Math.max(1, Math.round(bytes / 1024 ** 2))} MB`;
}

/** A figure space: as wide as a digit where digits are tabular. */
export const FIGURE_SPACE = " ";

/** `n` padded with figure spaces to as many digits as `widest` has, so a count
 *  in tabular digits keeps its width as it runs (" 3/40", "12/40"). */
export function padCount(n: number, widest: number): string {
  return String(n).padStart(String(Math.round(Math.abs(widest))).length, FIGURE_SPACE);
}

/** "Repetition 3/8 · 13:54" for the slider: the 0-based `index` of `count`,
 *  with the time since the first repetition in seconds when it is known.
 *  The number and the minutes are padded to the widest of the series
 *  (`lastSeconds`: the latest time), so the label keeps its width. */
export function fmtRepetition(
  index: number,
  count: number,
  seconds: number | null | undefined,
  lastSeconds: number | null = null,
): string {
  const minutes = (t: number) => Math.floor(t / 60);
  const at =
    seconds == null
      ? ""
      : ` · ${padCount(minutes(seconds), Math.max(minutes(seconds), lastSeconds === null ? 0 : minutes(lastSeconds)))}:${String(Math.round(seconds % 60)).padStart(2, "0")}`;
  return `Repetition ${padCount(index + 1, count)}/${count}${at}`;
}
