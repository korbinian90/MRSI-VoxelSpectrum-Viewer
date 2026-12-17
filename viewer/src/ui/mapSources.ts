// Where a study's maps come from, for the map side's Source selector, and the
// short labels of the maps within one source.
//
// A Part1 / Part2 run keeps each fitter's maps in a folder of its own, so the
// folder is the source. Scanner and offline outputs keep every map in one
// folder and say in the name which suppression and fitter made it, so those
// tokens are the source. A measured map (the B0 map) belongs to every source;
// in a by-folder run, a map from elsewhere whose name names no suppression and
// no fitter is one of the other maps.

import { CLIPPED_MAP_FOLDER } from "../ingest/part1Layout";
import { maskMapName } from "../ingest/spectralMask";
import { concentrationLabel } from "../ingest/waterScaling";
import {
  choNaaRatio,
  DICOM_TWIN,
  fitterOf,
  FITTER_ORDER,
  isMeasuredMap,
  stripDicomTwin,
  stripFitter,
  stripVariant,
  variantIn,
  VARIANT_LABELS,
  VARIANT_ORDER,
  type Fitter,
  type Variant,
} from "../ingest/variants";

export interface MapSource {
  key: string;
  label: string;
}

export interface MapEntry {
  name: string;
  /** The map folder of a Part1 run, when the map comes from one. */
  folder?: string;
}

/** Marks a map that belongs to every source. */
export const EVERY_SOURCE = "*";

const LCMODEL_TOKEN = /_lcmodel(_clip)?$/;

function folderLabel(folder: string): string {
  if (folder === "Orig") return "LCModel";
  if (folder === CLIPPED_MAP_FOLDER) return "LCModel, quality and outlier clipped";
  return folder.replace(/^Orig_/, "");
}

function folderRank(folder: string): number {
  if (folder.startsWith("Orig_")) return 0;
  if (folder === "Orig") return 1;
  if (folder === CLIPPED_MAP_FOLDER) return 2;
  return 3;
}

/** The fitter-like token of a map name: a deep fitter, LCModel, or none. */
function makerOf(name: string): Fitter | "lcmodel" | "lcmodel_clip" | null {
  const n = stripDicomTwin(name);
  const lc = n.match(LCMODEL_TOKEN);
  if (lc) return lc[1] ? "lcmodel_clip" : "lcmodel";
  return fitterOf(n);
}

const MAKER_ORDER = [...FITTER_ORDER, "lcmodel_clip"];

/**
 * The sources of a study's maps, in display order, and the source of each map
 * (EVERY_SOURCE for a measured map). `fitterLabels` names the deep fitters.
 */
export function mapSources(
  maps: MapEntry[],
  fitterLabels: Record<Fitter, string>,
): { sources: MapSource[]; sourceOf: Map<string, string> } {
  const sourceOf = new Map<string, string>();
  const found = new Map<string, { source: MapSource; rank: number[] }>();
  const byFolder = maps.some((m) => m.folder);
  for (const m of maps) {
    if (isMeasuredMap(m.name)) {
      sourceOf.set(m.name, EVERY_SOURCE);
      continue;
    }
    let source: MapSource;
    let rank: number[];
    if (m.folder) {
      source = { key: `folder:${m.folder}`, label: folderLabel(m.folder) };
      rank = [0, folderRank(m.folder)];
    } else if (byFolder && variantIn(stripDicomTwin(m.name)) === "raw" && makerOf(m.name) === null) {
      // Not a map of no suppression: a run that keeps its maps by folder was suppressed.
      source = { key: "other", label: "Other maps" };
      rank = [2];
    } else {
      const v: Variant = variantIn(stripDicomTwin(m.name));
      const maker = makerOf(m.name);
      const makerLabel =
        maker === null
          ? null
          : maker === "lcmodel"
            ? "LCModel"
            : maker === "lcmodel_clip"
              ? "LCModel clipped"
              : fitterLabels[maker];
      source = { key: `${v}|${maker ?? ""}`, label: [VARIANT_LABELS[v], makerLabel].filter(Boolean).join(", ") };
      rank = [1, VARIANT_ORDER.indexOf(v), maker === null ? -1 : MAKER_ORDER.indexOf(maker)];
    }
    sourceOf.set(m.name, source.key);
    if (!found.has(source.key)) found.set(source.key, { source, rank });
  }
  const sources = [...found.values()]
    .sort((a, b) => {
      for (let i = 0; i < Math.max(a.rank.length, b.rank.length); i++) {
        const d = (a.rank[i] ?? 0) - (b.rank[i] ?? 0);
        if (d !== 0) return d;
      }
      return a.source.label.localeCompare(b.source.label);
    })
    .map((f) => f.source);
  return { sources, sourceOf };
}

/** Longest run of consecutive underscore-separated tokens that occurs (in
 *  the same order) in every input name, with at least one token after it in
 *  each, so a protocol prefix of any length is found inside each name
 *  regardless of what comes before it and no name is used up. Empty when the
 *  names share none. */
export function longestCommonTokenRun(names: string[]): string[] {
  if (names.length < 2) return [];
  const tokenArrays = names.map((n) => n.split("_"));
  const first = tokenArrays[0];
  let bestStart = 0;
  let bestLen = 0;
  for (let i = 0; i < first.length; i++) {
    for (let len = first.length - i; len > bestLen; len--) {
      const ok = tokenArrays.every((tokens) => {
        if (tokens.length < len) return false;
        outer: for (let k = 0; k < tokens.length - len; k++) {
          for (let m = 0; m < len; m++) {
            if (tokens[k + m] !== first[i + m]) continue outer;
          }
          return true;
        }
        return false;
      });
      if (ok) {
        bestStart = i;
        bestLen = len;
        break;
      }
    }
  }
  return first.slice(bestStart, bestStart + bestLen);
}

/** Drop everything up to (and including) the first occurrence of `run`
 *  inside `name`. No-op when the run is empty or absent. */
export function stripSequenceRun(name: string, run: string[]): string {
  if (run.length === 0) return name;
  const tokens = name.split("_");
  outer: for (let k = 0; k <= tokens.length - run.length; k++) {
    for (let m = 0; m < run.length; m++) {
      if (tokens[k + m] !== run[m]) continue outer;
    }
    return tokens.slice(k + run.length).join("_");
  }
  return name;
}

const cleanName = (n: string) =>
  stripFitter(stripVariant(stripDicomTwin(n)))
    .replace(LCMODEL_TOKEN, "")
    .replace(/^_+|_+$/g, "");

/**
 * Short labels for maps, sorted: the protocol prefix dropped (the first one
 * shared within a list of `prefixFrom`), the suppression and the fitter
 * dropped (the source names them), the uncertainty markers upper-cased, the
 * unit of a concentration map spelled out, the DICOM mark kept. tCho/tNAA keeps both names: "tNAA" alone is an amplitude.
 */
export function mapLabels(names: string[], prefixFrom: string[][] = [names]): { name: string; label: string }[] {
  const cleaned = names.map(cleanName);
  let run: string[] = [];
  for (const list of prefixFrom) {
    run = longestCommonTokenRun([...new Set(list.map(cleanName))]);
    if (run.length > 0) break;
  }
  return names
    .map((n, i) => {
      let label = stripSequenceRun(cleaned[i], run)
        .replace(/^_+|_+$/g, "")
        .replace(/_(\d{1,6})$/, "")
        .replace(/_crlb/i, "_CRLB")
        .replace(/_sd(?=_|$)/, "_SD");
      if (!label) label = cleaned[i];
      label = concentrationLabel(label);
      const ratio = choNaaRatio(n);
      if (ratio && !label.includes(ratio)) label = ratio;
      if (n.endsWith(DICOM_TWIN)) label += DICOM_TWIN;
      return { name: n, label };
    })
    .sort((a, b) => a.label.localeCompare(b.label));
}

/** The map side's sources that show a spectrum series at one ppm, as it is
 *  and within the fit mask. */
export const SPECTRA_SOURCE = "spectra";
export const SPECTRA_MASKED_SOURCE = "spectra-masked";
export const isSpectraSource = (key: string | null): boolean => key === SPECTRA_SOURCE || key === SPECTRA_MASKED_SOURCE;

type SourceInfo = ReturnType<typeof mapSources>;

/** The sources of a study's maps, keyed by series name, with the map folder each comes from. */
export function studyMapSources(
  maps: ReadonlyMap<string, readonly { mapFolder?: string }[]>,
  fitterLabels: Record<Fitter, string>,
): SourceInfo {
  return mapSources(
    [...maps.entries()].map(([name, files]) => ({ name, folder: files[0]?.mapFolder })),
    fitterLabels,
  );
}

/**
 * The Source choices: the maps' sources (the measured maps alone when no
 * fitter made any), then the spectra when a series can be shown at one ppm,
 * masked first when a map gives the mask.
 */
export function sourceChoices(info: SourceInfo, spectra: boolean, masked: boolean): MapSource[] {
  return [
    ...(info.sources.length > 0
      ? info.sources
      : [...info.sourceOf.values()].includes(EVERY_SOURCE)
        ? [{ key: "measured", label: "Measured maps" }]
        : []),
    ...(spectra
      ? [
          ...(masked ? [{ key: SPECTRA_MASKED_SOURCE, label: "From spectra (masked)" }] : []),
          { key: SPECTRA_SOURCE, label: "From spectra" },
        ]
      : []),
  ];
}

/** The source the map picker offers: the chosen one, else the first. */
export function shownSource(choices: MapSource[], chosen: string | null): string | null {
  return choices.find((s) => s.key === chosen)?.key ?? choices[0]?.key ?? null;
}

/** Maps of the shown source and the measured maps, with short labels; the
 *  protocol prefix is the one the study's fitted maps share, so a map keeps
 *  its label across sources, else the one the source's maps share. */
export function pickerEntries(
  names: string[],
  sourceOf: ReadonlyMap<string, string>,
  shown: string | null,
): { name: string; label: string }[] {
  return mapLabels(
    names.filter((n) => sourceOf.get(n) === shown || sourceOf.get(n) === EVERY_SOURCE),
    [names.filter((n) => sourceOf.get(n) !== EVERY_SOURCE), names.filter((n) => sourceOf.get(n) === shown)],
  );
}

/** The fitted map the masked spectral image takes its mask from: an amplitude
 *  map of the first source that has one, outside the clipped LCModel maps,
 *  whose zeros mark outliers rather than the voxels left unfitted. Labelled as
 *  the map picker labels it, with its source. */
export function spectralMaskMap(names: string[], info: SourceInfo): { name: string; label: string } | null {
  const of = info.sourceOf;
  const fitted = names.filter((n) => of.get(n) !== EVERY_SOURCE);
  const sources = info.sources
    .filter(
      (src) => src.key !== `folder:${CLIPPED_MAP_FOLDER}` && !src.key.endsWith("lcmodel_clip") && src.key !== "other",
    )
    .map((src) => ({ key: src.key, names: names.filter((n) => of.get(n) === src.key) }));
  const labels = new Map(
    sources.flatMap((src) => mapLabels(src.names, [fitted, src.names]).map((e) => [e.name, e.label])),
  );
  const name = maskMapName(sources, (n) => labels.get(n) ?? n);
  if (!name) return null;
  const source = info.sources.find((src) => src.key === of.get(name));
  return { name, label: `${labels.get(name) ?? name}${source ? ` (${source.label})` : ""}` };
}
