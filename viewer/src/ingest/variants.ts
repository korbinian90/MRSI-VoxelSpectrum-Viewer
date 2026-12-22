// Lipid-suppression variants and fitters of a study's spectroscopy series.
//
// The standard acquisition runs WALRUS, so the WALRUS series are the normal
// case and the unsuppressed ones the comparison, not the other way round.
//
// Series names follow `<name>[_walrus|_L2][_phive|_spreg|_lcmodel]`. WALRUS was named
// WALINET before, and series of those builds carry `_walinet`; both suffixes
// are the WALRUS variant. A deep fitter's token only appears when one acquisition
// was fitted by both deep fitters, and only on what a fitter produced (Fits,
// Baselines, Spectra_window, maps); the full Spectra series is shared. LCModel's
// series beside a deep fitter's always carry `_lcmodel`.

export type Variant = "walrus" | "L2" | "raw";

/** Canonical order, which is also the default preference. */
export const VARIANT_ORDER: readonly Variant[] = ["walrus", "L2", "raw"];

export const VARIANT_LABELS: Record<Variant, string> = {
  walrus: "WALRUS",
  L2: "L2",
  raw: "no suppression",
};

/** The name tokens of each suppressed variant, current name first. */
export const VARIANT_TOKENS: Record<Exclude<Variant, "raw">, readonly string[]> = {
  walrus: ["walrus", "walinet"],
  L2: ["L2"],
};

const SUPPRESSED = Object.keys(VARIANT_TOKENS) as Exclude<Variant, "raw">[];

/** Regex alternation of every suppression suffix: `_walrus|_walinet|_L2`. */
export const VARIANT_SUFFIX_PATTERN = SUPPRESSED.flatMap((v) => VARIANT_TOKENS[v].map((t) => `_${t}`)).join("|");

/** The fitters of the online route, which Part1 runs as well. */
export type DeepFitter = "phive" | "spreg";
export type Fitter = DeepFitter | "lcmodel";

export const DEEP_FITTERS: readonly DeepFitter[] = ["phive", "spreg"];

/** Canonical order, which is also the default preference. */
export const FITTER_ORDER: readonly Fitter[] = [...DEEP_FITTERS, "lcmodel"];

/** Each deep fitter's outward name and the names the pipeline's settings and step
 *  records use for it, current name first. */
export const FITTERS: Record<DeepFitter, { recorded: readonly string[]; outward: string }> = {
  phive: { recorded: ["phive", "dlfit"], outward: "PHIVE" },
  spreg: { recorded: ["spatialregu", "gpufit"], outward: "SpatialRegu" },
};

const RECORDED_FITTERS = new Map(
  Object.values(FITTERS).flatMap((f) => f.recorded.map((name) => [name, f.outward] as const)),
);
const RECORDED_FITTER = new RegExp(`\\b(?:${[...RECORDED_FITTERS.keys()].join("|")})\\b`, "g");

/** `text` with every recorded fitter name in its outward form. */
export function outwardFitters(text: string): string {
  return text.replace(RECORDED_FITTER, (name) => RECORDED_FITTERS.get(name) ?? name);
}

/** The outward name of each fitter token, the label the viewer shows. */
export const FITTER_LABELS: Record<Fitter, string> = {
  ...(Object.fromEntries(DEEP_FITTERS.map((f) => [f, FITTERS[f].outward])) as Record<DeepFitter, string>),
  lcmodel: "LCModel",
};

/** Regex alternation of every fitter suffix: `_phive|_spreg|_lcmodel`. */
export const FITTER_SUFFIX_PATTERN = FITTER_ORDER.map((f) => `_${f}`).join("|");

const FITTER_SUFFIX = new RegExp(`_(${FITTER_ORDER.join("|")})$`);

/** The fitter token a series name carries, or null when it has none. */
export function fitterOf(name: string): Fitter | null {
  const m = name.match(FITTER_SUFFIX);
  return m ? (m[1] as Fitter) : null;
}

/** The series name without its fitter token. */
export function stripFitter(name: string): string {
  return name.replace(FITTER_SUFFIX, "");
}

/** The variant a series name belongs to (Spectra_walrus, Fits_L2_spreg, Spectra). */
export function variantOf(name: string): Variant {
  const n = stripFitter(name);
  return SUPPRESSED.find((v) => VARIANT_TOKENS[v].some((t) => n.endsWith(`_${t}`))) ?? "raw";
}

/** The variant whose suffix a map name holds anywhere, not only at the end
 *  ("NAA_walrus_crlb" as well as "NAA_crlb_walrus"). */
export function variantIn(name: string): Variant {
  return SUPPRESSED.find((v) => VARIANT_TOKENS[v].some((t) => name.includes(`_${t}`))) ?? "raw";
}

const VARIANT_SUFFIX_ALL = new RegExp(VARIANT_SUFFIX_PATTERN, "g");

// "spectra" in any letter case: reconstruction-only outputs of older builds name the raw
// series "<protocol>_spectra". Only this word; the suffixes keep their spelling.
const SPECTRA_WORD = [..."spectra"].map((c) => `[${c.toUpperCase()}${c}]`).join("");
const SPECTRA_SERIES = new RegExp(
  `(^|_)${SPECTRA_WORD}(?=(?:_window)?(?:${VARIANT_SUFFIX_PATTERN})?(?:${FITTER_SUFFIX_PATTERN})?$)`,
);

/** A spectroscopy series name: `Spectra[_window] | Fits | Baselines`, then
 *  an optional suppression and fitter suffix. */
export const SERIES_NAME_PATTERN = `(?:Spectra(?:_window)?|Fits|Baselines)(?:${VARIANT_SUFFIX_PATTERN})?(?:${FITTER_SUFFIX_PATTERN})?`;

/** The name with a trailing spectra series token spelled `Spectra`
 *  (`proto_spectra` -> `proto_Spectra`, `spectra_window_walrus` ->
 *  `Spectra_window_walrus`). Other names, `Spectra_tmppca` among them, are
 *  returned as they are. */
export function canonicalSpectraName(name: string): string {
  return name.replace(SPECTRA_SERIES, "$1Spectra");
}

/** The name without its suppression suffix. */
export function stripVariant(name: string): string {
  return name.replace(VARIANT_SUFFIX_ALL, "");
}

/** The series without suppression and fitter: Spectra, Spectra_window, Fits, Baselines. */
export function seriesBase(name: string): string {
  return stripVariant(stripFitter(name));
}

/** Whether a series is a fitter's output on the model window rather than a full spectrum. */
export function isFitterSeries(name: string): boolean {
  return ["Spectra_window", "Fits", "Baselines"].includes(seriesBase(name));
}

/** The metabolites and field maps a pipeline map name starts with. */
export const MAP_FUNCTION_PATTERN =
  "(?:t?NAA|NAAG|t?Cr|PCr|t?Cho|GPC|PCh|m?Ins|Glu|Gln|Glx|GSH|GABA\\+?|Asp|Tau|Glc|Lac|Gly|Ser|MM\\w*|B0\\w*)(?:[/_]|$)";

/** SeriesDescription is capped at 64 characters. A cut that ends in spaces is
 *  shorter once the parser trims them. */
const CAPPED_LENGTH = 60;

/** The series name in a SeriesDescription: "<protocol>_<name>" (older builds) or
 *  "<name>_<protocol>" (newer ones). "2d_all_off_NAA/tCr" and "NAA/tCr_2d_all_off"
 *  with protocol "2d_all_off" -> "NAA/tCr".
 *
 *  At the cap the pipeline makes room by cutting the protocol part, by a different
 *  amount per series: "..._Test15_WatSup_GABA+_crlb_walinet_phive" beside
 *  "..._Test15_WatSupp_Asp_...". The longer protocol part at either end is taken;
 *  on a tie the end, unless only the other side leaves a name the pipeline writes. */
export function stripProtocol(seriesDescription: string, protocolName: string): string {
  if (!protocolName) return seriesDescription;
  const capped = seriesDescription.length >= CAPPED_LENGTH;
  const longest = (at: (part: string) => boolean): number => {
    for (let k = protocolName.length; k > 0 && (k === protocolName.length || capped); k--) {
      if (at(protocolName.slice(0, k))) return k;
    }
    return 0;
  };
  const start = longest((part) => seriesDescription.startsWith(part + "_"));
  const end = longest((part) => seriesDescription.endsWith("_" + part));
  const fromStart = seriesDescription.slice(start + 1);
  const fromEnd = seriesDescription.slice(0, -end - 1);
  if (end > 0 && (end > start || (end === start && !(isSeriesName(fromStart) && !isSeriesName(fromEnd))))) {
    return fromEnd;
  }
  if (start > 0) return fromStart;
  return seriesDescription;
}

const KNOWN_SERIES = new RegExp(
  `^(?:\\d{1,2}_)?(?:${MAP_FUNCTION_PATTERN}|(?:${SERIES_NAME_PATTERN}|NoiseSpectrum|B0Reference|PrescanImage(?:_hom|_bet)?|PatrefImage)$)`,
);

/** Whether a name is one the pipeline writes. */
function isSeriesName(name: string): boolean {
  return KNOWN_SERIES.test(name);
}

/** The number newer builds put on the main maps ("1_tCho/tCr_walrus"), for the scanner's
 *  series list only. */
const SERIES_NUMBER = new RegExp(`^(?:[1-9]|10)_(?=${MAP_FUNCTION_PATTERN})`);

/** The series name of a DICOM: SeriesDescription without the protocol and the number. */
export function seriesNameOf(seriesDescription: string, protocolName: string): string {
  return stripSeriesNumber(stripProtocol(seriesDescription, protocolName));
}

/** The name without a leading series number. */
export function stripSeriesNumber(name: string): string {
  return name.replace(SERIES_NUMBER, "");
}

/** Marks the DICOM series of an image or map the study also holds as NIfTI. */
export const DICOM_TWIN = " (DICOM)";

/** The series name without that mark. */
export function stripDicomTwin(name: string): string {
  return name.endsWith(DICOM_TWIN) ? name.slice(0, -DICOM_TWIN.length) : name;
}

const CHO_NAA_RATIO = /(?:^|[_/])(tCho[_/]tNAA)(?:_|$)/;

/** The tCho/tNAA ratio as a map name spells it ("tCho/tNAA" or "tCho_tNAA"), or
 *  null for any other map. */
export function choNaaRatio(name: string): string | null {
  return stripDicomTwin(name).match(CHO_NAA_RATIO)?.[1] ?? null;
}

/** The entry to keep selected for a remembered label: the one with that label,
 *  else the one that differs from it only by the DICOM mark. */
export function entryForLabel<T extends { label: string }>(entries: T[], label: string): T | undefined {
  return (
    entries.find((e) => e.label === label) ?? entries.find((e) => stripDicomTwin(e.label) === stripDicomTwin(label))
  );
}

/** A measured map (B0map_Hz) is the same whichever suppression is shown. */
export function isMeasuredMap(name: string): boolean {
  return name.includes("B0map");
}

/**
 * The name of `base` (Spectra, Fits, ...) for a variant and fitter: the
 * fitter-specific series when the study has one, else the shared one. A study
 * holds its WALRUS series under whichever suffix its build wrote; when it has
 * neither, the current name is returned.
 */
export function seriesKey(
  names: { has(name: string): boolean },
  base: string,
  variant: Variant,
  fitter: Fitter | null,
): string {
  const candidates = variant === "raw" ? [base] : VARIANT_TOKENS[variant].map((t) => `${base}_${t}`);
  for (const name of candidates) {
    if (fitter && names.has(`${name}_${fitter}`)) return `${name}_${fitter}`;
    if (names.has(name)) return name;
  }
  return candidates[0];
}

/** The denoised DMI spectra, the main DMI output beside the scanner's raw `Spectra`. */
export const DENOISED_SPECTRA = "Spectra_tmppca";

/** Spectra as reconstructed, before the processing whose output a fitter fits (Part1's
 *  `SpecMap_Raw`): shown beside the fitted spectra, never paired with a fit. */
export const UNPROCESSED_SPECTRA = "Spectra_unprocessed";

/** The full-range spectrum series the panel opens for a variant: the denoised
 *  DMI series when the study has one, `Spectra` of that variant otherwise. */
export function fullSpectrumKey(
  names: { has(name: string): boolean },
  variant: Variant,
  fitter: Fitter | null,
): string {
  if (variant === "raw" && names.has(DENOISED_SPECTRA)) return DENOISED_SPECTRA;
  return seriesKey(names, "Spectra", variant, fitter);
}
