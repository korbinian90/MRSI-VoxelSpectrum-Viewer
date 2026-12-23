// run.json, the record a pipeline run keeps in its output folder. Its list
// `outputs` says for every file what it holds, so a listed file needs no rules
// on its name: it gets the series name the rest of the viewer reads (as a Part1
// file does), and its unit, scale and undefined values from its entry.
//
//   <run>/run.json, <run>/rep_<n>/[maps|spectra|images/]*, <run>/steps/*
//
// Files belong together by the folder of run.json, not by their names. Spectral
// axes and geometry stay with the file headers.

import { readJson } from "./spectralMeta";
import { DENOISED_SPECTRA, FITTERS, stripFitter, stripVariant, VARIANT_TOKENS, type DeepFitter } from "./variants";

export const RUN_SCHEMA = "deep-crt-mrsi-run";
const STEPS_SCHEMA = "deep-crt-mrsi-steps";
/** The major version of the format this module reads. */
const MAJOR = 1;

type Json = Record<string, unknown>;
const obj = (v: unknown): Json => (v && typeof v === "object" && !Array.isArray(v) ? (v as Json) : {});
const list = (v: unknown): Json[] => (Array.isArray(v) ? v.map(obj) : []);
const str = (v: unknown): string | undefined => (typeof v === "string" && v.length > 0 ? v : undefined);
const num = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) ? v : undefined);

export type RunFileKind = "map" | "spectrum" | "image";

/** One file of a run, as its record describes it. */
export interface RunOutput {
  /** Relative to run.json. */
  path: string;
  /** The viewer's series name (see seriesName). */
  arrayName: string;
  kind: RunFileKind;
  repetition?: number;
  quantity?: string;
  unit?: string;
  /** Value in `unit` = value a NIfTI reader returns, header scaling included, times this. */
  scale: number;
  fitter?: DeepFitter;
  /** Full spectra: the points measured; the file may hold more. */
  acquiredPoints?: number;
  /** Ids of the processing steps the file went through. */
  steps: string[];
}

export interface RunRecord {
  version: string;
  /** Why the outputs are not read from the record, for the status area. */
  problem?: string;
  outputs: RunOutput[];
  /** The parsed file, for the provenance. */
  json: Json;
}

const FITTER_OF = new Map(
  (Object.keys(FITTERS) as DeepFitter[]).flatMap((f) => FITTERS[f].recorded.map((name) => [name, f] as const)),
);

/** The series name without its suppression and fitter, by quantity. Quantities the
 *  viewer has no word for keep the name the pipeline gave the series. */
function baseName(o: Json, name: string): string {
  const met = str(o.metabolite);
  switch (str(o.quantity)) {
    case "amplitude":
      return met ?? name;
    case "ratio":
      return met && str(o.relative_to) ? `${met}_${o.relative_to}` : name;
    case "crlb":
      return met ? `${met}_crlb` : name;
    case "sd":
      return met ? `${met}_sd` : name;
    case "b0":
      return "B0map_Hz";
    case "full":
      return o.denoised === true ? DENOISED_SPECTRA : "Spectra";
    case "fitted_band":
      return "Spectra_window";
    case "fit":
      return "Fits";
    case "baseline":
      return "Baselines";
    case "water_reference":
      return "PatrefImage";
    case "prescan":
      return "PrescanImage";
    case "homogenized":
      return "PrescanImage_hom";
    default:
      return name;
  }
}

/** `<base>[_walrus|_L2][_phive|_spreg]`, the grammar of variants.ts. The fitter shows
 *  only in a run of several, as in the names the pipeline writes. */
function seriesName(o: Json, name: string, severalFitters: boolean): string {
  const suppression = str(o.suppression)?.toLowerCase();
  const token = Object.values(VARIANT_TOKENS).find((t) => t[0].toLowerCase() === suppression)?.[0];
  const fitter = FITTER_OF.get(str(o.fitter) ?? "");
  return [baseName(o, stripFitter(stripVariant(name))), token, severalFitters && fitter].filter(Boolean).join("_");
}

const KINDS: readonly string[] = ["map", "spectrum", "image"] satisfies RunFileKind[];

function readOutputs(json: Json): RunOutput[] {
  const rows = list(json.outputs).filter((o) => {
    const path = str(o.path);
    return path && KINDS.includes(o.kind as string) && !path.startsWith("/") && !path.split("/").includes("..");
  });
  const severalFitters = new Set(rows.map((o) => str(o.fitter)).filter(Boolean)).size > 1;
  const names = rows.map((o) => {
    const path = str(o.path)!;
    const stem = path.replace(/(?:\.mrs)?\.nii(?:\.gz)?$/, "");
    const name = str(o.name) ?? stem.split("/").pop()!;
    // From the shared vocabulary to what is the file's own.
    return [
      seriesName(o, name, severalFitters),
      seriesName({ ...o, quantity: undefined }, name, severalFitters),
      name,
      stem,
    ];
  });
  // Two files of one repetition never share a series: they go by their own names.
  const level = rows.map(() => 0);
  const key = (i: number) => `${rows[i].repetition}|${rows[i].kind}|${names[i][level[i]]}`;
  for (let step = 1; step < 4; step++) {
    const count = new Map<string, number>();
    rows.forEach((_, i) => count.set(key(i), (count.get(key(i)) ?? 0) + 1));
    const shared = rows.map((_, i) => count.get(key(i))! > 1);
    shared.forEach((s, i) => {
      if (s) level[i] = Math.max(level[i], step);
    });
  }
  return rows.map((o, i) => ({
    path: str(o.path)!,
    arrayName: names[i][level[i]],
    kind: o.kind as RunFileKind,
    repetition: num(o.repetition),
    quantity: str(o.quantity),
    unit: str(o.unit),
    scale: num(o.scale) ?? 1,
    fitter: FITTER_OF.get(str(o.fitter) ?? ""),
    acquiredPoints: num(o.acquired_points),
    steps: Array.isArray(o.steps) ? o.steps.filter((s): s is string => typeof s === "string") : [],
  }));
}

/** A parsed JSON file as a run record; null when it is none. */
export function parseRunRecord(json: unknown): RunRecord | null {
  const j = obj(json);
  if (j.schema !== RUN_SCHEMA) return null;
  const version = String(j.schema_version ?? "");
  if (Number(version.split(".")[0]) !== MAJOR || version === "") {
    const problem =
      `run.json has format version ${version || "(none)"}, this viewer reads ${MAJOR}.x: ` +
      `the files are read by their names. A newer viewer may read it in full.`;
    return { version, problem, outputs: [], json: j };
  }
  return { version, outputs: readOutputs(j), json: j };
}

/** What a loose .json file is: a run's record, the pipeline's hand-over file, or neither. */
type RunFile = RunRecord | "steps" | "foreign" | null;

/** Read once per file, so that a study classified again keeps the same records. */
const cache = new WeakMap<File, Promise<RunFile>>();

async function readRunFile(file: File): Promise<RunFile> {
  const json = await readJson(file);
  const record = parseRunRecord(json);
  if (record) return record;
  if (obj(json).schema === STEPS_SCHEMA || file.name === "steps.json") return "steps";
  if (file.name !== "run.json") return null;
  if (json !== null) return "foreign";
  const problem = "run.json could not be read: the files are read by their names.";
  return { version: "", problem, outputs: [], json: {} };
}

function runFile(file: File): Promise<RunFile> {
  let p = cache.get(file);
  if (!p) cache.set(file, (p = readRunFile(file)));
  return p;
}

const mayBeRecord = (f: File) =>
  f.name.endsWith(".json") && !f.name.endsWith(".grid.json") && !/^(?:meta|provenance)\.json$/i.test(f.name);

/** A file's place in a run. */
export interface RunMember {
  /** The folder of run.json; "" for a run.json chosen on its own, none for a file of no run. */
  dir?: string;
  /** Set on run.json itself. */
  record?: RunRecord;
  output?: RunOutput;
  /** The record that `output` is from. */
  run?: RunRecord;
  /** A file the viewer leaves out: the hand-over between the pipeline's programs. */
  unused?: true;
}

const REPETITION = /^rep_\d+$/;
const pathOf = (f: File) => f.webkitRelativePath || f.name;
const folderOf = (path: string) => path.split("/").slice(0, -1).join("/");
const endsIn = (path: string, tail: string) => path === tail || path.endsWith(`/${tail}`);

/** Whether a path below the run folder is the run's: beside run.json, in a folder of
 *  its own there, or anywhere in rep_<n>/ and steps/. */
function inRun(rel: string, dir: string): boolean {
  const folders = rel.split("/").slice(0, -1);
  // Beside a run.json without a folder, anything may lie.
  return (dir !== "" && folders.length < 2) || REPETITION.test(folders[0] ?? "") || folders[0] === "steps";
}

/** What outputs that all fit one file say of it: a name found in several repetitions
 *  leaves the repetition open, and outputs that differ in more say nothing. */
function agreed(fits: RunOutput[]): RunOutput | undefined {
  if (fits.length < 2) return fits[0];
  const open = fits.map((o) => ({ ...o, path: o.path.split("/").pop()!, repetition: undefined }));
  return open.every((o) => JSON.stringify(o) === JSON.stringify(open[0])) ? open[0] : undefined;
}

/**
 * The files of `files` that belong to a run with a run.json, and what the record
 * says of each. A file below the folder of run.json is matched by its path. Parts
 * chosen on their own (the maps folder, loose files) are matched by the end of
 * their path when the selection holds exactly one run, to the outputs no path gave.
 */
export async function runMembers(files: File[]): Promise<Map<File, RunMember>> {
  const members = new Map<File, RunMember>();
  const runs = new Map<string, RunRecord>();
  const read = await Promise.all(files.map(async (f) => [f, mayBeRecord(f) ? await runFile(f) : null] as const));
  for (const [file, r] of read) {
    if (r === null) continue;
    const dir = folderOf(pathOf(file));
    if (r === "steps" || r === "foreign") {
      members.set(file, { unused: true });
      continue;
    }
    members.set(file, { dir, record: r });
    if (!runs.has(dir) || file.name === "run.json") runs.set(dir, r);
  }

  if (runs.size === 1 && runs.has("")) {
    // A run.json without its folder stands in the one folder its files are in.
    const record = runs.get("")!;
    const paths = files.map(pathOf);
    const bases = new Set(
      record.outputs.flatMap((o) =>
        paths.filter((p) => p.endsWith(`/${o.path}`)).map((p) => p.slice(0, -o.path.length - 1)),
      ),
    );
    if (bases.size === 1) {
      const [base] = bases;
      runs.clear();
      runs.set(base, record);
      for (const m of members.values()) if (m.record === record) m.dir = base;
    }
  }

  const byPath = new Map([...runs].map(([dir, r]) => [dir, new Map(r.outputs.map((o) => [o.path, o]))]));
  for (const f of files) {
    const known = members.get(f);
    if (known?.record) continue;
    const path = pathOf(f);
    let dir: string | undefined = folderOf(path);
    while (dir && !runs.has(dir)) dir = folderOf(dir);
    if (!runs.has(dir)) continue;
    const rel = dir ? path.slice(dir.length + 1) : path;
    const output = byPath.get(dir)!.get(rel);
    if (output || inRun(rel, dir)) members.set(f, { ...known, dir, output, run: output && runs.get(dir) });
  }

  if (runs.size === 1) {
    const [[dir, record]] = runs;
    const found = new Set([...members.values()].map((m) => m.output));
    for (const f of files) {
      if (members.has(f)) continue;
      const path = pathOf(f);
      // A repetition whose file was given by path still counts: it may be this one's too.
      const fits = record.outputs.filter((o) => endsIn(o.path, path));
      const output = fits.some((o) => !found.has(o)) ? agreed(fits) : undefined;
      if (output) members.set(f, { dir, output, run: record });
    }
  }

  // The hand-over files hold the same data in an earlier form, coil by coil.
  const isStep = (f: File, dir: string) => pathOf(f).startsWith(dir ? `${dir}/steps/` : "steps/");
  const withResults = new Set([...members.values()].filter((m) => m.output).map((m) => m.dir));
  for (const [f, m] of members) if (m.dir !== undefined && withResults.has(m.dir) && isStep(f, m.dir)) m.unused = true;
  return members;
}
