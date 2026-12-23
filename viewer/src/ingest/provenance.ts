// Processing provenance of a loaded study, merged from the records a study can
// carry, in order of how much they say:
//
//   run.json   the record of a run, with the steps each file went through
//   nifti-mrs  the ProcessingApplied list in the ecode-44 header of the
//              <Series>.mrs.nii.gz companion (offline NIfTI bundles)
//   meta.json  the study record the offline CLI writes next to the cubes
//   dicom      what a FIRE-produced DICOM carries: ImageComments (pipeline
//              version), ImageProcessingHistory (one token per step, or
//              ICE / FIRE / WALRUS / L2 in older builds)
//   name       the series-name grammar alone
//
// What no source recorded is listed in `notRecorded`, so the UI can say so
// instead of guessing. Each DICOM series records its own steps, so those are
// also kept per series, grouped where series share one record. Records that
// name WALRUS by its former name WALINET read as WALRUS, and every recorded name
// of a fitter reads as its outward name.

import {
  basisWords,
  currentStepNames,
  parseProcessingHistory,
  type HistoryStep,
  type ParsedHistory,
} from "./processingHistory";
import type { RunOutput, RunRecord } from "./runRecord";
import { DEEP_FITTERS, FITTERS, outwardFitters, VARIANT_LABELS, variantIn, type Variant } from "./variants";
import type { ConcentrationProvenance } from "./waterScaling";

export type ProvenanceSource = "run.json" | "nifti-mrs" | "meta.json" | "dicom" | "name";

export interface ProcessingStep {
  method: string;
  program?: string;
  version?: string;
  details?: string;
  time?: string;
}

export interface ProvenanceFlags {
  b0Corrected?: boolean;
  waterLipidRemoval?: string;
  fitter?: string;
  basis?: string;
  pipelineVersion?: string;
  sourceFile?: string;
  gitState?: string;
}

export interface ProvenanceRecord {
  /** The most authoritative source that contributed anything. */
  source: ProvenanceSource;
  steps: ProcessingStep[];
  flags: ProvenanceFlags;
  /** Human-readable names of the flags no source recorded. */
  notRecorded: string[];
  /** Per-step records of the series on display, one entry per distinct record. */
  series: SeriesProvenance[];
  /** The units and scaling of the concentration map on display. */
  concentration?: ConcentrationProvenance;
  /** What the run was set to and where each value came from, from its run.json. */
  settings?: RunSetting[];
  /** The run's warnings about the steps above. */
  warnings?: string[];
}

export interface RunSetting {
  name: string;
  value: string;
  /** Who set it: flag, config, protocol or default. */
  source: string;
}

/** A series on display and the step record its DICOM carries. */
export interface SeriesHistoryInput {
  /** What the series is on screen: map, spectrum, fit, ... */
  role: string;
  name: string;
  history?: string[] | null;
}

export interface SeriesProvenance {
  members: { role: string; name: string }[];
  history: ParsedHistory;
}

/** One entry of a NIfTI-MRS `ProcessingApplied` list. */
export interface NiftiMrsProcessingStep {
  Time?: string;
  Program?: string;
  Version?: string;
  Method: string;
  Details?: string;
}

/** The provenance half of a NIfTI-MRS ecode-44 header or of a meta.json. */
export interface NiftiMrsProvenance {
  processingApplied?: NiftiMrsProcessingStep[];
  conversionMethod?: string;
  softwareVersions?: string;
  originalFile?: string[];
}

/** Tags a FIRE DICOM carries, as read by `readDicomProvenance`. */
export interface DicomProvenanceFields {
  seriesDescription?: string;
  imageType?: string[];
  /** Top-level (0020,4000). On spectra series the scanner reconstruction overwrites it. */
  imageComments?: string;
  softwareVersions?: string;
  /** ImageProcessingHistory from the ISMRMRD meta the pipeline attached. */
  processingHistory?: string[];
  /** ImageComments from that same meta, which survives that overwrite. */
  pipelineImageComments?: string;
  sequenceDescriptionAdditional?: string;
}

export interface ProvenanceInputs {
  /** The run.json of the study and its entries for the files on display. */
  run?: { record: RunRecord; outputs: RunOutput[] } | null;
  niftiMrs?: NiftiMrsProvenance | null;
  metaJson?: unknown;
  dicom?: DicomProvenanceFields | null;
  /** Series and map names of the study, e.g. "Spectra_walrus", "NAA_crlb". */
  names?: string[];
  /** The suppression variant on display. meta.json describes the run, so its
   *  suppression setting is dropped when it names a different variant. */
  variant?: Variant;
  /** The DICOM series on display, each with its own ImageProcessingHistory. */
  series?: SeriesHistoryInput[];
}

const FLAG_LABELS: Record<keyof ProvenanceFlags, string> = {
  b0Corrected: "B0 correction",
  waterLipidRemoval: "water and lipid removal",
  fitter: "fitter",
  basis: "basis set",
  pipelineVersion: "pipeline version",
  sourceFile: "source file",
  gitState: "git state",
};

/** What one source contributes before the merge. */
interface SourceRecord {
  steps: ProcessingStep[];
  flags: ProvenanceFlags;
}

type Json = Record<string, unknown>;

const str = (v: unknown): string | undefined => (typeof v === "string" && v.length > 0 ? v : undefined);
const obj = (v: unknown): Json => (v && typeof v === "object" ? (v as Json) : {});
/** The first of `keys` that holds a boolean in `o`. */
const bool = (o: Json, ...keys: string[]): boolean | undefined => {
  for (const k of keys) if (typeof o[k] === "boolean") return o[k] as boolean;
  return undefined;
};

function stepsFromNiftiMrs(list: unknown): ProcessingStep[] {
  if (!Array.isArray(list)) return [];
  const out: ProcessingStep[] = [];
  for (const raw of list) {
    const s = obj(raw);
    const method = str(s.Method);
    if (!method) continue;
    const details = str(s.Details);
    out.push({
      method,
      program: str(s.Program),
      version: str(s.Version),
      details: details && outwardFitters(currentStepNames(details)),
      time: str(s.Time),
    });
  }
  return out;
}

/** Flags that the NIfTI-MRS step list states on its own. */
function flagsFromSteps(steps: ProcessingStep[]): ProvenanceFlags {
  const flags: ProvenanceFlags = {};
  for (const s of steps) {
    const m = s.method.toLowerCase();
    if (m === "b0 correction") flags.b0Corrected = true;
    else if (m === "water and lipid removal" || m === "lipid suppression") {
      flags.waterLipidRemoval = s.details ?? s.method;
    } else if (m === "spectral fitting" && s.details) {
      // "SpatialRegu, 7T basis set", the fitter in its outward form.
      const [fitter, basis] = s.details.split(",").map((t) => t.trim());
      flags.fitter = fitter || undefined;
      if (basis) flags.basis = basis.replace(/\s*basis set$/i, "");
    }
    if (!flags.pipelineVersion && s.version) {
      flags.pipelineVersion = s.program ? `${s.program} ${s.version}` : s.version;
    }
  }
  return flags;
}

export function fromNiftiMrs(h: NiftiMrsProvenance | null | undefined): SourceRecord {
  if (!h) return { steps: [], flags: {} };
  const steps = stepsFromNiftiMrs(h.processingApplied);
  const flags = flagsFromSteps(steps);
  if (h.softwareVersions) {
    flags.pipelineVersion = h.conversionMethod ? `${h.conversionMethod} ${h.softwareVersions}` : h.softwareVersions;
  }
  if (h.originalFile?.[0]) flags.sourceFile = h.originalFile[0];
  return { steps, flags };
}

export function fromMetaJson(meta: unknown): SourceRecord {
  const m = obj(meta);
  const steps = stepsFromNiftiMrs(m.ProcessingApplied);
  const flags = flagsFromSteps(steps);
  const settings = obj(m.settings);

  // Resolved settings beat what the step list implies: they are written from
  // the values in force, and a skipped step leaves no entry to read.
  if (typeof settings.b0_corrected === "boolean") flags.b0Corrected = settings.b0_corrected;
  else if (typeof settings.b0_correction === "boolean") flags.b0Corrected = settings.b0_correction;

  // Studies from before the rename carry the walinet spellings of these keys.
  const walrus = bool(settings, "walrus", "walinet") ?? bool(m, "walrus_applied", "walinet_applied");
  const beta = Number(settings.lipidSuppression_beta ?? m.lipidSuppression_beta ?? 0);
  if (walrus === true) {
    const model = str(settings.walrus_model) ?? str(settings.walinet_model);
    flags.waterLipidRemoval = model ? `WALRUS model ${model}` : "WALRUS";
  } else if (beta > 0) {
    flags.waterLipidRemoval = `L2, beta=${beta}`;
  } else if (walrus === false) {
    flags.waterLipidRemoval = "none";
  }

  const fitter = str(settings.fitting_resolved);
  if (fitter) flags.fitter = fitter === "off" ? "none" : outwardFitters(fitter);
  // Studies from before the rename carry the gpufit spelling of this key.
  const basis = str(settings.spatialregu_basis) ?? str(settings.gpufit_basis);
  if (basis) flags.basis = basis;

  const version = str(m.SoftwareVersions) ?? str(m.deep_crt_mrsi_version);
  if (version) {
    const program = str(m.ConversionMethod);
    flags.pipelineVersion = program ? `${program} ${version}` : version;
  }
  const original = Array.isArray(m.OriginalFile) ? str(m.OriginalFile[0]) : undefined;
  const source = obj(m.source);
  flags.sourceFile = original ?? str(m.source_dat) ?? str(source.twix);
  flags.gitState = str(m.git_sha) ?? str(m.git_state) ?? str(source.produced_by);
  return { steps, flags };
}

const STEP_NAMES: Record<string, string> = {
  zero_fill: "Zero-filling",
  crop: "FID cropping",
  denoise: "Denoising",
  brain_mask: "Brain masking",
  b0_estimation: "B0 estimation",
  b0_correction: "B0 correction",
  water_lipid_removal: "Water and lipid removal",
  coil_combination: "Coil combination",
  fit_phive: "Spectral fitting",
  fit_spatialregu: "Spectral fitting",
};

const words = (key: string) => key.replace(/_/g, " ");
const shown = (v: unknown) => (typeof v === "object" ? JSON.stringify(v) : String(v));

/** The suppression the outputs are named by, for a run whose record of the step is per repetition. */
function suppressionOf(outputs: RunOutput[]): string | undefined {
  const v = outputs.map((o) => variantIn(o.arrayName)).find((x) => x !== "raw");
  return v && VARIANT_LABELS[v];
}

/** What a run.json says of `outputs`, files of one repetition and one suppression and
 *  fitter: the steps they went through, with the warnings on those, and the settings. */
export function fromRunRecord(
  record: RunRecord,
  outputs: RunOutput[],
): SourceRecord & { settings: RunSetting[]; warnings: string[] } {
  const j = record.json;
  const entries = (key: string): Json[] => (Array.isArray(j[key]) ? (j[key] as unknown[]).map(obj) : []);
  const ids = new Set(outputs.flatMap((o) => o.steps));
  const repetition = outputs.find((o) => o.repetition !== undefined)?.repetition;
  const here = (e: Json) => typeof e.repetition !== "number" || e.repetition === repetition;
  const processing = entries("processing").filter((p) => ids.has(String(p.id)) && here(p));
  const method = (p: Json) => outwardFitters(currentStepNames((str(p.method) ?? "").replace(/^walrus$/, "WALRUS")));
  const steps = processing.map((p): ProcessingStep => {
    const { id, repetition: _r, by, method: _m, ...facts } = p;
    const details = [method(p), ...Object.entries(facts).map(([k, v]) => `${words(k)} ${shown(v)}`)];
    return {
      method: STEP_NAMES[String(id)] ?? words(String(id)),
      program: str(by),
      details: details.filter(Boolean).join(", ") || undefined,
    };
  });

  const flags: ProvenanceFlags = {};
  if (outputs.length > 0) {
    flags.b0Corrected = ids.has("b0_correction");
    const removal = processing.find((p) => p.id === "water_lipid_removal");
    const model = str(removal?.model);
    if (!ids.has("water_lipid_removal")) flags.waterLipidRemoval = "none";
    else
      flags.waterLipidRemoval = [
        method(removal ?? {}) || suppressionOf(outputs) || "applied",
        model && `model ${model}`,
      ]
        .filter(Boolean)
        .join(" ");
    const fitters = new Set(outputs.flatMap((o) => (o.fitter ? [FITTERS[o.fitter].outward] : [])));
    flags.fitter = [...fitters].join(", ") || "none";
    const mhz = processing.find((p) => String(p.id).startsWith("fit_"))?.basis_mhz;
    if (typeof mhz === "number") flags.basis = `${mhz} MHz`;
  }
  const pipeline = entries("software")[0] ?? {};
  if (str(pipeline.name)) flags.pipelineVersion = [pipeline.name, str(pipeline.version)].filter(Boolean).join(" ");
  flags.gitState = str(pipeline.commit);
  flags.sourceFile = str(obj(j.input).name);

  const warnings = entries("warnings")
    .filter((w) => here(w) && (!str(w.step) || ids.has(String(w.step))))
    .map((w) => {
      const outcome = str(w.outcome);
      const head = [str(w.code), outcome && `(${words(outcome)})`].filter(Boolean).join(" ");
      return [head, str(w.message)].filter(Boolean).join(": ");
    })
    .filter(Boolean);
  const settings = Object.entries(obj(j.settings)).flatMap(([name, v]): RunSetting[] => {
    const s = obj(v);
    if (s.value === undefined || s.value === null) return [];
    return [{ name: words(name), value: outwardFitters(shown(s.value)), source: str(s.source) ?? "" }];
  });
  return { steps, flags, settings, warnings };
}

/** The pipeline version the ImageComments carry: "... | Deep-CRT-MRSI-<v>".
 *  The version runs to the next "|" and may hold spaces ("dev 1a2b3c4"). */
export function versionFromImageComments(comments: string | undefined): string | undefined {
  const m = comments?.match(/Deep-CRT-MRSI-([^|]+)/);
  const v = m?.[1].trim();
  return v ? `Deep-CRT-MRSI ${v}` : undefined;
}

const HISTORY_DETAILS: Record<string, string> = {
  ICE: "scanner reconstruction",
  FIRE: "MRSI pipeline add-in",
  WALRUS: "water and lipid removal",
  L2: "lipid suppression",
};

/** Flags one detailed step record states. Steps it has no record of stay open. */
function flagsFromHistory(h: ParsedHistory): ProvenanceFlags {
  const flags: ProvenanceFlags = {};
  const step = (key: string): HistoryStep | undefined => h.steps.find((s) => s.key === key);
  const b0 = step("B0");
  if (b0?.state === "applied") flags.b0Corrected = true;
  else if (b0?.state === "off") flags.b0Corrected = false;

  const walrus = step("WALRUS");
  const l2 = step("L2");
  if (walrus?.state === "applied") {
    const model = walrus.walrus?.model;
    flags.waterLipidRemoval = model ? `WALRUS model ${model}` : "WALRUS";
  } else if (l2?.state === "applied") {
    flags.waterLipidRemoval = l2.l2Beta === undefined ? "L2" : `L2, beta=${l2.l2Beta}`;
  } else if (walrus?.state === "off" && l2?.state === "off") {
    flags.waterLipidRemoval = "none";
  }

  const fit = step("fit");
  if (fit?.state === "applied" && fit.fit) {
    flags.fitter = fit.fit.fitter;
    if (fit.fit.basis && fit.fit.basis !== "unknown") {
      flags.basis = basisWords(fit.fit.basis).replace(/^basis /, "");
    }
  } else if (fit?.state === "off") {
    flags.fitter = "none";
  }
  if (h.version) flags.pipelineVersion = versionFromImageComments(h.version) ?? h.version;
  return flags;
}

export function fromDicom(d: DicomProvenanceFields | null | undefined): SourceRecord {
  if (!d) return { steps: [], flags: {} };
  const parsed = parseProcessingHistory(d.processingHistory);
  if (parsed?.format === "detailed") {
    // The steps are shown per series (SeriesProvenance), not as one list.
    const flags = flagsFromHistory(parsed);
    flags.pipelineVersion =
      versionFromImageComments(d.pipelineImageComments) ??
      versionFromImageComments(d.imageComments) ??
      flags.pipelineVersion;
    return { steps: [], flags };
  }
  const flags: ProvenanceFlags = {};
  const history = (d.processingHistory ?? []).map((t) => t && currentStepNames(t));
  const steps: ProcessingStep[] = history
    .filter((t) => t && t.toLowerCase() !== "none" && !versionFromImageComments(t))
    .map((t) => ({ method: t, details: HISTORY_DETAILS[t.toUpperCase()] }));
  if (history.some((t) => t.toUpperCase() === "WALRUS")) flags.waterLipidRemoval = "WALRUS";
  else if (history.some((t) => t.toUpperCase() === "L2")) flags.waterLipidRemoval = "L2";
  else if (history.length > 0) flags.waterLipidRemoval = "none";
  flags.pipelineVersion =
    versionFromImageComments(d.pipelineImageComments) ??
    versionFromImageComments(d.imageComments) ??
    // The version tag also rides on the history list in older builds.
    history.map(versionFromImageComments).find((v) => v);
  return { steps, flags };
}

/** What the series-name grammar `<met>[/tCr|/tNAA|_crlb|_sd][_walrus|_L2][_phive|_spreg]`
 *  says on its own. Absence of a suppression suffix means none was applied. */
export function fromNames(names: string[] | undefined): SourceRecord {
  const flags: ProvenanceFlags = {};
  if (!names || names.length === 0) return { steps: [], flags };
  const has = (re: RegExp) => names.some((n) => re.test(n));
  if (has(/_(?:walrus|walinet)(?:_|$)/)) flags.waterLipidRemoval = "WALRUS";
  else if (has(/_L2(?:_|$)/)) flags.waterLipidRemoval = "L2";
  else flags.waterLipidRemoval = "none";
  const fitter = DEEP_FITTERS.find((f) => has(new RegExp(`_${f}(?:_|$)`)));
  if (fitter) flags.fitter = FITTERS[fitter].outward;
  // Only SpatialRegu writes a posterior SD; a CRLB can come from either fitter.
  else if (has(/_sd(?:_|$)/)) flags.fitter = FITTERS.spreg.outward;
  return { steps: [], flags };
}

/** Group the series on display by identical step records, in first-seen order.
 *  Series without a detailed record are left out. */
export function groupSeriesHistories(inputs: SeriesHistoryInput[] | undefined): SeriesProvenance[] {
  const groups = new Map<string, SeriesProvenance>();
  for (const s of inputs ?? []) {
    const history = parseProcessingHistory(s.history);
    if (history?.format !== "detailed") continue;
    const key = JSON.stringify(history.tokens);
    let g = groups.get(key);
    if (!g) {
      g = { members: [], history };
      groups.set(key, g);
    }
    if (!g.members.some((m) => m.name === s.name && m.role === s.role)) {
      g.members.push({ role: s.role, name: s.name });
    }
  }
  return [...groups.values()];
}

// Flags every per-series record states on its own, with a reason when absent.
const PER_SERIES_FLAGS: (keyof ProvenanceFlags)[] = ["b0Corrected", "waterLipidRemoval", "fitter", "basis"];

export function buildProvenance(inputs: ProvenanceInputs): ProvenanceRecord {
  // In precedence order: a later source only fills what earlier ones left open.
  const meta = fromMetaJson(inputs.metaJson);
  if (inputs.variant && !suppressionIs(meta.flags.waterLipidRemoval, inputs.variant)) {
    meta.flags.waterLipidRemoval = undefined;
  }
  const run = inputs.run && fromRunRecord(inputs.run.record, inputs.run.outputs);
  const parts: [ProvenanceSource, SourceRecord][] = [
    ...(run ? [["run.json", run] as [ProvenanceSource, SourceRecord]] : []),
    ["nifti-mrs", fromNiftiMrs(inputs.niftiMrs)],
    ["meta.json", meta],
    ["dicom", fromDicom(inputs.dicom)],
    ["name", fromNames(inputs.names)],
  ];
  const flags: ProvenanceFlags = {};
  let steps: ProcessingStep[] = [];
  let source: ProvenanceSource | null = null;
  for (const [src, part] of parts) {
    let contributed = false;
    for (const key of Object.keys(FLAG_LABELS) as (keyof ProvenanceFlags)[]) {
      const v = part.flags[key];
      if (v === undefined || flags[key] !== undefined) continue;
      (flags as Record<string, unknown>)[key] = v;
      contributed = true;
    }
    if (steps.length === 0 && part.steps.length > 0) {
      steps = part.steps;
      contributed = true;
    }
    if (contributed && source === null) source = src;
  }
  let series = groupSeriesHistories(inputs.series);
  if (series.length === 0 && inputs.dicom?.processingHistory) {
    series = groupSeriesHistories([
      {
        role: "series",
        name: inputs.dicom.sequenceDescriptionAdditional ?? inputs.dicom.seriesDescription ?? "",
        history: inputs.dicom.processingHistory,
      },
    ]);
  }
  if (series.length > 0 && (source === null || source === "name")) source = "dicom";
  const notRecorded = (Object.keys(FLAG_LABELS) as (keyof ProvenanceFlags)[])
    .filter((k) => flags[k] === undefined)
    .filter((k) => series.length === 0 || !PER_SERIES_FLAGS.includes(k))
    .map((k) => FLAG_LABELS[k]);
  const record = { source: source ?? "name", steps, flags, notRecorded, series };
  return run ? { ...record, settings: run.settings, warnings: run.warnings } : record;
}

function suppressionIs(value: string | undefined, variant: Variant): boolean {
  if (value === undefined) return true;
  if (variant === "walrus") return value.startsWith("WALRUS");
  if (variant === "L2") return value.startsWith("L2");
  return value === "none";
}

/** True when at least one source said something. */
export function hasProvenance(rec: ProvenanceRecord | null | undefined): boolean {
  if (!rec) return false;
  return (
    rec.steps.length > 0 ||
    rec.series.length > 0 ||
    !!rec.concentration ||
    Object.values(rec.flags).some((v) => v !== undefined)
  );
}

export const PROVENANCE_SOURCE_LABELS: Record<ProvenanceSource, string> = {
  "run.json": "run.json",
  "nifti-mrs": "NIfTI-MRS header",
  "meta.json": "meta.json",
  dicom: "DICOM tags",
  name: "series names",
};
