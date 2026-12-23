// Classify files in a dropped folder into the categories below.
//
// NIfTI files are classified by name. DICOMs are classified by their tags:
// the SOP class decides the category, and the series name comes from the
// pipeline's own SequenceDescriptionAdditional in the SDI block, then from
// SeriesDescription minus the protocol prefix. The file-name rule of the
// Carbon export convention is the last resort, for a file whose bytes cannot
// be read: scanner exports carry no series name in the file name, and an offline
// reconstruction turns the slash of a ratio map ("NAA/tCr") into a directory.

import { archiveKind } from "./archive";
import { isB0ReferenceName } from "./b0Reference";
import { peekCoordArchive, type CoordArchivePeek } from "./coordArchive";
import { repetitionFolder } from "./repetitions";
import { COMPLEX_DATATYPES, parseNifti1Header, readNiftiHeadBuffer } from "./nifti";
import { firstFrameSdiXml, parseDicomHead } from "./dicomHead";
import { parseIsmrmrdMeta } from "./dicomHead";
import {
  part1Fitters,
  part1Layout,
  part1Role,
  part1Run,
  coordRunParts,
  part1SeriesName,
  part1Settings,
  type Part1Layout,
  type Part1Settings,
} from "./part1Layout";
import { MAP_FUNCTION_PATTERN, stripProtocol, stripSeriesNumber } from "./variants";
import { runMembers, type RunMember, type RunOutput, type RunRecord } from "./runRecord";
import { isWaterScalingPath } from "./waterScaling";

export { stripProtocol };
import {
  canonicalSpectraName,
  DICOM_TWIN,
  fitterOf,
  FITTER_SUFFIX_PATTERN,
  isFitterSeries,
  isMeasuredMap,
  SERIES_NAME_PATTERN,
  stripFitter,
  VARIANT_SUFFIX_PATTERN,
  variantIn,
  variantOf,
  type DeepFitter,
} from "./variants";

export type FileCategory =
  | "anatomical-dicom" // T1/MPRAGE/PatrefImage/PrescanImage[_hom|_bet]
  | "map-dicom" // EnhancedMRImage of a metabolite map / CRLB / ratio
  | "spectroscopy-dicom" // MRSpectroscopy SOP (Spectra/Fits/Baselines [+window/walrus/L2])
  | "anatomical-nifti" // *.nii(.gz) matching anatomical naming
  | "map-nifti" // *.nii(.gz) matching map naming
  | "spectra-nifti" // *.nii(.gz) matching spectra naming
  | "nifti-mrs" // *.mrs.nii.gz — NIfTI-MRS companion of a spectra series
  | "grid-sidecar" // *.grid.json
  | "meta-json" // meta.json at the study root
  | "run-record" // a pipeline run's run.json
  | "water-scaling" // a Part1 run's maps/WaterReference/water_scaling.json
  | "lcmodel-coord" // LCModel <voxel>.coord: ppm axis, data, fit, baseline
  | "lcmodel-table" // LCModel <voxel>.table: the .coord's tables, no curves
  | "lcmodel-params" // Parameters.mat: the Part1 study's matrix and FOV
  | "lcmodel-archive" // a .zip / .tar / .tar.gz / .tgz holding LCModel .coord files
  | "grid-template" // a Part1 run's maps/csi_template* or mask*: the CSI grid's position
  | "ignored"; // .ima / .IceHead / .evp / .IRIS / .dat / non-DICOM rubbish

export interface ClassifiedFile {
  file: File;
  category: FileCategory;
  /** Logical array name without the per-instance number, e.g. "NAA_walrus",
   *  "Spectra_walrus", "PrescanImage_hom". For NIfTI this is the stem; for
   *  DICOM it is derived from the filename. */
  arrayName?: string;
  /** Only populated for DICOMs when we needed to read the header. */
  sopClassUid?: string;
  /** Only populated for DICOMs when we needed to read the header. */
  seriesDescription?: string;
  /** DICOM ProtocolName: the scan a series comes from. */
  protocolName?: string;
  /** The DICOM carries the pipeline's own series name. */
  pipelineNamed?: boolean;
  /** The image comment records ICE's scaling of an image it wrote itself. */
  iceScaled?: boolean;
  /** An image of another scan than the study's spectra: never their pick grid. */
  otherScan?: boolean;
  studyInstanceUid?: string;
  seriesInstanceUid?: string;
  patientName?: string;
  /** Part1 spectral maps come as a real and an imaginary file per series. */
  specmapPart?: "real" | "imag";
  /** Part1 runs: the spectrometer frequency from Parameters.mat, Hz. */
  larmorHz?: number | null;
  /** Part1 runs: whether this series is frequency-aligned, from Parameters.mat; null when
   *  the run does not record it. */
  b0Corrected?: boolean | null;
  /** Part1 runs: the map folder a map comes from (Orig_PHIVE, Orig, QualityAndOutlier_Clip, ...). */
  mapFolder?: string;
  /** An ignored file of a kind the viewer knows and leaves out, which the manifest names. */
  unshown?: true;
  /** An archive of .coord files: how many, and where they would sit unpacked. */
  coordArchive?: CoordArchivePeek;
  /** An archive that was not read, and why. */
  unreadable?: string;
  /** The folder of the run.json the file belongs to; "" for one chosen on its own. */
  runDir?: string;
  /** What that run.json says of the file; absent when it does not list it. */
  output?: RunOutput;
  /** The content of that run.json: on itself and on the files it lists. */
  runRecord?: RunRecord;
}

// SOP Class UIDs we care about — DICOM Part 4 + Siemens.
const SOP_ENHANCED_MR_IMAGE = "1.2.840.10008.5.1.4.1.1.4.1";
const SOP_MR_SPECTROSCOPY = "1.2.840.10008.5.1.4.1.1.4.2";
const SOP_MR_IMAGE = "1.2.840.10008.5.1.4.1.1.4";
const SOP_SIEMENS_CSA_NON_IMAGE = "1.3.12.2.1107.5.9.1";

// Filename patterns. Carbon exports look like:
//   EnhancedMRImage_<protocol>_<ArrayName>_<NNNNN>.dcm
//   MRSpectroscopy_<protocol>_<ArrayName>_<NNNNN>.dcm
// where <protocol> AND <ArrayName> may both contain underscores.
//
// For MRSpectroscopy files the array name comes from a known suffix vocabulary
// (Spectra[_window] / Fits / Baselines, then [_walrus|_walinet|_L2], then [_phive|_spreg]),
// so we anchor at the right. For EnhancedMRImage we cannot disambiguate
// without the SeriesDescription tag, so we keep the full middle as the array
// name — display layer can collapse the common protocol prefix.
const ENHANCED_PREFIX = /^EnhancedMRImage_/;
const SPECTRO_PREFIX = /^MRSpectroscopy_/;
const TRAILING_NUMBER = /_\d{1,6}\.dcm$/i;
const SPECTRO_SUFFIX = new RegExp(`(?:^|_)(${SERIES_NAME_PATTERN})$`);

const ANATOMICAL_NAME_TOKENS = [
  "PrescanImage",
  "PatrefImage",
  "musical",
  "prescan",
  "T1",
  "MPRAGE",
  "MP2RAGE",
  "anatomical",
  // Part1's magnitude image on the spectroscopy grid.
  "magnitude",
];
/** The images ICE writes itself, which FIRE sent before. */
const ICE_IMAGE = /^(?:PrescanImage|PatrefImage)$/;
/** Structural contrasts, as a whole word of a series name ("UNI_Images", "INV2"). */
const STRUCTURAL_WORD = /(?:^|[^a-z0-9])(?:uni|inv[12]|t2w?|flair|swi)(?:$|[^a-z0-9])/i;
/** A series name of the pipeline: a metabolite or field map, or any name with its suffixes. */
const PIPELINE_MAP_NAME = new RegExp(
  `^${MAP_FUNCTION_PATTERN}` + `|(?:_crlb|_sd|${VARIANT_SUFFIX_PATTERN}|${FITTER_SUFFIX_PATTERN})(?:_|$)`,
);

const IGNORED_EXTENSIONS = new Set([
  ".icehead",
  ".evp",
  ".iris",
  ".dat",
  // Human-readable companions the pipeline drops beside the data (CITATIONS.txt,
  // logs). Without these the DICOM header fallback tries to parse them and
  // throws on the missing arrayBuffer.
  ".txt",
  ".log",
  ".md",
  // A copy of this viewer's own page, which the pipeline puts in its run folders.
  ".html",
  ".htm",
  // Part1 / LCModel companions nothing in this stack reads: MINC volumes
  // other than the maps of a Part1 layout (see classifyPart1), raw masks, the
  // PostScript plot beside each fit, source archives. Bulk MATLAB workspaces
  // too - Parameters.mat is picked out by name before this set is consulted.
  ".mnc",
  ".raw",
  ".mat",
  ".ps",
  ".xz",
  // One LCModel control file per fitted voxel, so a single study holds
  // thousands. Each would otherwise reach the DICOM header fallback and cost a
  // read apiece.
  ".control",
]);

export async function classify(files: File[]): Promise<ClassifiedFile[]> {
  const members = await runMembers(files);
  const runs = await part1Runs(files.filter((f) => !members.get(f)?.output));
  const intermediates = fireIntermediates(files);
  return Promise.all(
    files.map(async (f) => {
      const member = members.get(f);
      const cf =
        (member && classifyRunFile(f, member)) ??
        (intermediates.has(f) ? { file: f, category: "ignored" as const } : await classifyOne(f, runs));
      return member?.dir === undefined ? cf : { ...cf, runDir: member.dir };
    }),
  );
}

/** A file under what its run.json says of it, or null when that says nothing. */
function classifyRunFile(file: File, { record, output, run, unused }: RunMember): ClassifiedFile | null {
  if (record) return { file, category: "run-record", runRecord: record };
  if (unused) return { file, category: "ignored" };
  if (!output || !/\.nii(\.gz)?$/.test(file.name)) return null;
  // Spectra come as NIfTI-MRS; any other file of one needs its sidecars, which go by name.
  if (output.kind === "spectrum" && !/\.mrs\.nii(\.gz)?$/.test(file.name)) return null;
  const category: FileCategory =
    output.kind === "map" ? "map-nifti" : output.kind === "image" ? "anatomical-nifti" : "nifti-mrs";
  return { file, category, arrayName: output.arrayName, output, runRecord: run };
}

/** The pipeline's intermediates, `<run>/steps/rep_N/*`, of runs whose results
 *  (`<run>/rep_N/*`) are in the drop too: the results hold the same data in
 *  its final form, and the uncombined coil data there runs to gigabytes. */
function fireIntermediates(files: File[]): Set<File> {
  const rep = /^rep_\d+$/;
  const withResults = new Set<string>();
  for (const f of files) {
    const parts = (f.webkitRelativePath || "").split("/");
    const at = parts.findIndex((p, i) => rep.test(p) && parts[i - 1] !== "steps");
    if (at >= 0) withResults.add([...parts.slice(0, at), parts[at]].join("/"));
  }
  const out = new Set<File>();
  for (const f of files) {
    const parts = (f.webkitRelativePath || "").split("/");
    const at = parts.findIndex((p, i) => p === "steps" && rep.test(parts[i + 1] ?? ""));
    if (at >= 0 && withResults.has([...parts.slice(0, at), parts[at + 1]].join("/"))) out.add(f);
  }
  return out;
}

interface Part1Run {
  settings: Part1Settings;
  fitters: Set<DeepFitter>;
  /** Paths of the run's NIfTI maps without the extension, to find a MINC map's twin. */
  niftiMaps: Set<string>;
  layout: Part1Layout;
}

/** Files that anchor a Part1 run in the folder holding them. */
const PART1_RUN_FILES = ["Parameters.mat", "CombinedCSI_beforeWalrus.mat"];

/** The Part1 run of each file of the drop that belongs to one, with the settings its
 *  Parameters.mat records and the fitters its maps name; read once, before any file is named. */
async function part1Runs(files: File[]): Promise<Map<File, Part1Run>> {
  const pathOf = (f: File) => f.webkitRelativePath || f.name;
  const found = files.flatMap((file) => {
    const role = part1Role(pathOf(file));
    return role ? [{ file, path: pathOf(file), role }] : [];
  });

  // A part in a folder is that folder's run; one chosen on its own joins the drop's only run.
  // An anchored run reads its own copy of a file, the only other run the one chosen loose.
  const anchors = new Set(files.filter((f) => PART1_RUN_FILES.includes(f.name) && part1Folder(f)).map(part1Folder));
  const runDirs = new Set(files.map(part1Folder).filter((dir) => dir));
  const sole = runDirs.size > 1 ? null : ([...runDirs][0] ?? "");
  const placed = found.map((f) => ({ ...f, run: f.role.run || (sole ?? "") }));
  const runFile = (run: string, name: string) => {
    const path = anchors.has(run) ? `${run}/${name}` : run === sole ? name : null;
    return only(files.filter((f) => pathOf(f) === path));
  };

  const runs = new Map<string, Part1Run>();
  for (const run of new Set(placed.map((p) => p.run))) {
    const parts = placed.filter((p) => p.run === run);
    const settings = await part1Settings(runFile(run, "Parameters.mat"));
    // Without Parameters.mat, the copy Part1 keeps from before WALRUS still says it ran.
    if (!settings.suppression && runFile(run, "CombinedCSI_beforeWalrus.mat")) settings.suppression = "_walrus";
    runs.set(run, {
      settings,
      fitters: part1Fitters(parts.map((p) => p.role)),
      niftiMaps: new Set(
        parts.filter((p) => p.role.kind === "map" && !p.path.endsWith(".mnc")).map((p) => stripNiftiSuffix(p.path)),
      ),
      layout: part1Layout(parts.map((p) => p.role)),
    });
  }
  return new Map(placed.map(({ file, run }) => [file, runs.get(run)!]));
}

/** The run folder a file names: the folder of a run file, the run of a part in one; else "". */
function part1Folder(file: File): string {
  const path = file.webkitRelativePath || "";
  return PART1_RUN_FILES.includes(file.name) ? path.split("/").slice(0, -1).join("/") : (part1Role(path)?.run ?? "");
}

function only<T>(list: T[]): T | null {
  return list.length === 1 ? list[0] : null;
}

async function classifyOne(file: File, runs: Map<File, Part1Run>): Promise<ClassifiedFile> {
  return classifyPart1(file, runs) ?? classifyAlone(file);
}

/** What a file is by its own name and bytes. Kept per file, so that a study classified
 *  again when files are added to it does not read every header again. */
const aloneCache = new WeakMap<File, { path: string; result: Promise<ClassifiedFile> }>();
function classifyAlone(file: File): Promise<ClassifiedFile> {
  const path = file.webkitRelativePath ?? "";
  const hit = aloneCache.get(file);
  if (hit && hit.path === path) return hit.result;
  const result = classifyByContent(file);
  aloneCache.set(file, { path, result });
  return result;
}

async function classifyByContent(file: File): Promise<ClassifiedFile> {
  const ext = extension(file.name).toLowerCase();
  // Part1's Parameters.mat is the only geometry the layout ships in a form we
  // can read, so it is picked out before .mat lands in the ignored set.
  if (file.name === "Parameters.mat") {
    return { file, category: "lcmodel-params" };
  }
  if (archiveKind(file.name)) return classifyArchive(file);
  if (IGNORED_EXTENSIONS.has(ext)) {
    return { file, category: "ignored" };
  }

  // LCModel per-voxel output (Part1 layout). The .coord carries the curves;
  // the .table repeats its concentration and misc tables and nothing else.
  if (ext === ".coord" || ext === ".table") {
    return {
      file,
      category: ext === ".coord" ? "lcmodel-coord" : "lcmodel-table",
      arrayName: file.name.slice(0, -ext.length),
    };
  }

  // Special sidecars
  if (file.name.endsWith(".grid.json")) {
    return {
      file,
      category: "grid-sidecar",
      arrayName: canonicalSpectraName(file.name.slice(0, -".grid.json".length)),
    };
  }
  if (isWaterScalingPath(file.webkitRelativePath || file.name)) return { file, category: "water-scaling" };
  // meta.json (study meta) and any other loose .json (e.g. a DMI spectral
  // sidecar) are kept as meta-json so the loader can read them.
  if (file.name.endsWith(".json")) return { file, category: "meta-json" };

  // NIfTI by extension + filename pattern
  if (file.name.endsWith(".nii") || file.name.endsWith(".nii.gz")) {
    return classifyNifti(file);
  }

  // DICOM: tags first; the file-name rule only when the bytes are unreadable.
  const byHeader = await classifyDicomByHeader(file);
  if (byHeader) return byHeader;
  return classifyDicomByName(file) ?? { file, category: "ignored" };
}

/** An archive is read only for the LCModel .coord files it may hold, and only as
 *  far as it takes to tell. */
async function classifyArchive(file: File): Promise<ClassifiedFile> {
  try {
    const peek = await peekCoordArchive(file);
    return peek ? { file, category: "lcmodel-archive", coordArchive: peek } : { file, category: "ignored" };
  } catch (e: unknown) {
    return { file, category: "ignored", unreadable: e instanceof Error ? e.message : String(e) };
  }
}

/** A file of Part1's own layout under its viewer name, or null when it is not one. */
function classifyPart1(file: File, runs: Map<File, Part1Run>): ClassifiedFile | null {
  const path = file.webkitRelativePath || file.name;
  const role = part1Role(path);
  if (!role) return null;
  if (role.kind === "unused") return { file, category: "ignored" };
  if (role.kind === "unshown") return { file, category: "ignored", unshown: true };
  if (role.kind === "template") return { file, category: "grid-template" };
  const run = runs.get(file);
  if (!run) return null;
  // Part2 writes its maps as MINC, and as NIfTI too with -N Both; the NIfTI is read then.
  if (role.kind === "map" && path.endsWith(".mnc") && run.niftiMaps.has(path.slice(0, -".mnc".length))) {
    return { file, category: "ignored" };
  }
  const arrayName = part1SeriesName(role, run.settings, run.fitters, run.layout);
  if (!arrayName) return { file, category: "ignored" };
  if (role.kind === "map") return { file, category: "map-nifti", arrayName, mapFolder: role.folder };
  return {
    file,
    category: "spectra-nifti",
    arrayName,
    specmapPart: role.part,
    larmorHz: run.settings.larmorHz,
    b0Corrected: role.series === "Raw" ? false : run.settings.b0Corrected,
  };
}

async function classifyNifti(file: File): Promise<ClassifiedFile> {
  const stem = canonicalSpectraName(stripNiftiSuffix(file.name));
  // NIfTI-MRS, beside a spectra series or in its place. It holds the series'
  // voxels as FIDs, with the spectral grid in an ecode-44 header extension
  // instead of a .grid.json sidecar. Give it its own category: the stem starts
  // with "Spectra", so without this it is ingested as a second, grid-less
  // series whose data is an FID where a spectrum is expected.
  if (stem.endsWith(".mrs")) {
    return {
      file,
      category: "nifti-mrs",
      arrayName: canonicalSpectraName(stem.slice(0, -".mrs".length)),
    };
  }
  // Naming wins over datatype. PrescanImage is written complex by the offline
  // pipeline, so a datatype-first order files the anatomical as a spectroscopy
  // cube and drops it out of the base-image list.
  if (ANATOMICAL_NAME_TOKENS.some((t) => stem.includes(t))) {
    return { file, category: "anatomical-nifti", arrayName: stem };
  }
  // A complex-valued NIfTI with no recognised name is a spectroscopy cube
  // (e.g. a 2H DMI reconstruction, which follows no naming convention).
  if (await isComplexNifti(file)) {
    return { file, category: "spectra-nifti", arrayName: stem };
  }
  if (stem.startsWith("Spectra") || stem.startsWith("Fits") || stem.startsWith("Baselines")) {
    return { file, category: "spectra-nifti", arrayName: stem };
  }
  if (STRUCTURAL_WORD.test(stem)) {
    return { file, category: "anatomical-nifti", arrayName: stem };
  }
  return { file, category: "map-nifti", arrayName: stem };
}

/** A complex datatype (complex64, complex128) in the header. Reads only the
 *  header, inflating just the leading slice of a gzipped file. Any failure
 *  falls back to the name-based path. */
async function isComplexNifti(file: File): Promise<boolean> {
  try {
    return COMPLEX_DATATYPES.has(parseNifti1Header(await readNiftiHeadBuffer(file)).datatype);
  } catch {
    return false;
  }
}

function classifyDicomByName(file: File): ClassifiedFile | null {
  if (file.name.startsWith("EnhancedMRImage_")) {
    const arrayName = file.name.replace(ENHANCED_PREFIX, "").replace(TRAILING_NUMBER, "");
    const category: FileCategory = ANATOMICAL_NAME_TOKENS.some((t) => arrayName.includes(t))
      ? "anatomical-dicom"
      : "map-dicom";
    return { file, category, arrayName };
  }
  if (file.name.startsWith("MRSpectroscopy_")) {
    const stem = file.name.replace(SPECTRO_PREFIX, "").replace(TRAILING_NUMBER, "");
    // Pin to the known suffix vocabulary so callers get "Spectra_walrus",
    // not "csi_fid_SampleCrt_v1_Dev_Spectra_walrus".
    const m = canonicalSpectraName(stem).match(SPECTRO_SUFFIX);
    const arrayName = m ? m[1] : stem;
    return { file, category: "spectroscopy-dicom", arrayName };
  }
  return null;
}

// Enough for the functional groups of a multi-frame object, which precede the
// pixel data and hold the SDI block of every frame.
const HEAD_BYTES = 512 * 1024;

/** Null when the file is not readable DICOM. */
async function classifyDicomByHeader(file: File): Promise<ClassifiedFile | null> {
  const ds = await parseDicomHead(file, HEAD_BYTES);
  if (!ds) return null;

  const sopClassUid = ds.string("x00080016") ?? "";
  const seriesDescription = ds.string("x0008103e")?.trim() ?? "";
  const protocolName = ds.string("x00181030")?.trim() ?? "";
  const patientName = ds.string("x00100010") ?? "";
  const studyInstanceUid = ds.string("x0020000d") ?? "";
  const seriesInstanceUid = ds.string("x0020000e") ?? "";

  // The pipeline's own name for the series, as FIRE attached it. SeriesDescription
  // also holds the protocol and is capped at 64 characters, so it is second.
  const xml = firstFrameSdiXml(ds);
  const sdiName = xml ? parseIsmrmrdMeta(xml).get("SequenceDescriptionAdditional")?.[0] : undefined;
  const desc = stripSeriesNumber(
    sdiName ||
      stripProtocol(seriesDescription, protocolName) ||
      classifyDicomByName(file)?.arrayName ||
      parentDirectory(file),
  );
  const lowDesc = desc.toLowerCase();
  const common = {
    file,
    sopClassUid,
    seriesDescription: seriesDescription || desc,
    protocolName: protocolName || undefined,
    pipelineNamed: !!sdiName,
    iceScaled: /(?:^|[|\s])scale=/.test(ds.string("x00204000") ?? "") || undefined,
    studyInstanceUid,
    seriesInstanceUid,
    patientName,
  };

  if (sopClassUid === SOP_MR_SPECTROSCOPY || sopClassUid === SOP_SIEMENS_CSA_NON_IMAGE) {
    // Normalize to the short vocabulary ("Spectra_walrus", "Fits_walrus", etc.)
    // so spectraCubes keys match what updateSpectrumPanel looks up.
    const specMatch = canonicalSpectraName(desc).match(SPECTRO_SUFFIX);
    const shortName = specMatch ? specMatch[1] : desc;
    return { ...common, category: "spectroscopy-dicom", arrayName: shortName || undefined };
  }
  if (sopClassUid === SOP_ENHANCED_MR_IMAGE || sopClassUid === SOP_MR_IMAGE) {
    const isAnatomical =
      ANATOMICAL_NAME_TOKENS.some((t) => lowDesc.includes(t.toLowerCase())) ||
      (!sdiName && STRUCTURAL_WORD.test(stripProtocol(seriesDescription, protocolName)));
    return {
      ...common,
      category: isAnatomical ? "anatomical-dicom" : "map-dicom",
      arrayName: desc || undefined,
    };
  }
  return { ...common, category: "ignored" };
}

function parentDirectory(file: File): string {
  const parts = (file.webkitRelativePath ?? "").split("/");
  return parts.length >= 2 ? parts[parts.length - 2] : "";
}

function extension(name: string): string {
  const idx = name.lastIndexOf(".");
  return idx < 0 ? "" : name.slice(idx);
}

function stripNiftiSuffix(name: string): string {
  if (name.endsWith(".nii.gz")) return name.slice(0, -".nii.gz".length);
  if (name.endsWith(".nii")) return name.slice(0, -".nii".length);
  return name;
}

// ----- Grouping helpers ------------------------------------------------------

/** Bucket classified files by category for convenient consumption by the UI. */
export interface ClassifiedStudy {
  anatomicals: Map<string, ClassifiedFile[]>; // arrayName -> file(s)
  maps: Map<string, ClassifiedFile[]>;
  spectra: Map<string, ClassifiedFile[]>;
  /** ICE's B0Reference series: the source of a field map, not spectra to show. */
  b0Reference: ClassifiedFile[];
  gridSidecars: Map<string, ClassifiedFile>; // arrayName -> sidecar
  /** NIfTI-MRS files, keyed by the series they belong to. The spectral grid
   *  lives inside these files, so the loader reads a series from here when it
   *  can and needs no .grid.json. A series written only this way is in
   *  `spectra` too, with these files. */
  niftiMrs: Map<string, ClassifiedFile[]>;
  /** LCModel per-voxel output, one file per fitted voxel (Part1 layout). The
   *  .coord files are the study's only spectral data; the .table files repeat
   *  their tables and are kept for the manifest. */
  lcmodelCoords: ClassifiedFile[];
  lcmodelTables: ClassifiedFile[];
  /** Archives holding .coord files, read after the loose ones. */
  lcmodelArchives: ClassifiedFile[];
  /** Part1's Parameters.mat: the matrix and voxel size of the .coord grid. */
  lcmodelParams: ClassifiedFile | null;
  /** Part1's images on that grid (csi_template, mask), which place it in scanner space. */
  gridTemplates: ClassifiedFile[];
  metaJson: ClassifiedFile | null;
  /** The provenance.json files of container runs (rc23 on), one per run root. */
  runProvenance?: ClassifiedFile[];
  /** The run.json files (runRecord.ts), one per run. */
  runRecords?: RunRecord[];
  /** How a Part1 run scaled its concentration maps (waterScaling.ts). */
  waterScaling: ClassifiedFile | null;
  ignored: number;
  /** Names of known outputs the viewer leaves out (Part2's per-metabolite and raw spectral maps). */
  unshown: string[];
  /** Archives that were not read, as "name: why". */
  unreadable: string[];
}

export function group(classified: ClassifiedFile[]): ClassifiedStudy {
  const study: ClassifiedStudy = {
    anatomicals: new Map(),
    maps: new Map(),
    spectra: new Map(),
    b0Reference: [],
    gridSidecars: new Map(),
    niftiMrs: new Map(),
    lcmodelCoords: [],
    lcmodelTables: [],
    lcmodelArchives: [],
    lcmodelParams: null,
    gridTemplates: [],
    metaJson: null,
    waterScaling: null,
    ignored: 0,
    unshown: [],
    unreadable: [],
  };
  const isOtherScan = otherScanTest(classified);
  const isFireCopy = fireCopyTest(classified);
  for (const cf of classified) {
    if (isFireCopy(cf)) continue;
    switch (cf.category) {
      case "anatomical-dicom":
      case "anatomical-nifti":
        pushTo(study.anatomicals, cf.arrayName ?? "anatomical", cf);
        break;
      case "map-dicom":
        if (isOtherScan(cf)) {
          pushTo(study.anatomicals, cf.arrayName ?? "anatomical", {
            ...cf,
            category: "anatomical-dicom",
            otherScan: true,
          });
          break;
        }
        pushTo(study.maps, cf.arrayName ?? "map", cf);
        break;
      case "map-nifti":
        pushTo(study.maps, cf.arrayName ?? "map", cf);
        break;
      case "spectroscopy-dicom":
      case "spectra-nifti":
        if (cf.category === "spectroscopy-dicom" && isB0ReferenceName(cf.arrayName ?? "")) {
          study.b0Reference.push(cf);
          break;
        }
        pushTo(study.spectra, cf.arrayName ?? "spectra", cf);
        break;
      case "nifti-mrs":
        pushTo(study.niftiMrs, cf.arrayName ?? "spectra", cf);
        break;
      case "grid-sidecar":
        if (cf.arrayName) study.gridSidecars.set(cf.arrayName, cf);
        break;
      case "lcmodel-coord":
        study.lcmodelCoords.push(cf);
        break;
      case "lcmodel-table":
        study.lcmodelTables.push(cf);
        break;
      case "lcmodel-params":
        study.lcmodelParams = cf;
        break;
      case "lcmodel-archive":
        study.lcmodelArchives.push(cf);
        break;
      case "grid-template":
        study.gridTemplates.push(cf);
        break;
      case "meta-json":
        if (cf.file.name.toLowerCase() === "provenance.json") (study.runProvenance ??= []).push(cf);
        // A study can carry several loose .json files; the schema's own
        // meta.json wins over any of them regardless of enumeration order.
        if (!study.metaJson || cf.file.name.toLowerCase() === "meta.json") {
          study.metaJson = cf;
        }
        break;
      case "run-record":
        if (cf.runRecord) (study.runRecords ??= []).push(cf.runRecord);
        break;
      case "water-scaling":
        study.waterScaling = cf;
        break;
      case "ignored":
        if (cf.unshown) study.unshown.push(cf.file.name);
        else if (cf.unreadable) study.unreadable.push(`${cf.file.name}: ${cf.unreadable}`);
        else study.ignored++;
        break;
    }
  }
  // A series, or a repetition of one, written only as NIfTI-MRS loads from that file.
  for (const [name, files] of study.niftiMrs) {
    const have = study.spectra.get(name) ?? [];
    const folders = new Set(have.map((cf) => repetitionFolder(cf.file)));
    const only = files.filter((cf) => !folders.has(repetitionFolder(cf.file)));
    if (only.length > 0) study.spectra.set(name, [...have, ...only]);
  }
  // A run.json names the suppression of each file.
  if (!classified.some((cf) => cf.output)) nameImplicitVariant(study);
  study.anatomicals = splitFormats(study.anatomicals);
  study.maps = splitFormats(study.maps);
  return study;
}

/** The suppression token of a study whose fitter outputs carry none: in newer builds
 *  a single suppressed branch names only its full spectra (`Spectra_walrus`
 *  beside `Fits`, `NAA`). Null when the names already say it, or when there is
 *  no single suppressed branch. */
function implicitVariantToken(spectra: string[], maps: string[]): string | null {
  const tokens = new Set<string>();
  for (const name of spectra) {
    const m = name.match(/^Spectra_([A-Za-z0-9]+)$/);
    if (m && variantOf(name) !== "raw") tokens.add(m[1]);
  }
  if (tokens.size !== 1) return null;
  if (spectra.some((n) => isFitterSeries(n) && variantOf(n) !== "raw")) return null;
  if (maps.some((n) => !isMeasuredMap(n) && variantIn(n) !== "raw")) return null;
  return [...tokens][0];
}

/** `name` with the suppression token ahead of its fitter token. */
function withVariantToken(name: string, token: string): string {
  const fitter = fitterOf(name);
  return `${stripFitter(name)}_${token}${fitter ? `_${fitter}` : ""}`;
}

/** Give the fitter outputs and maps of a single suppressed branch the token
 *  that older builds wrote, so that they pair with its spectra. */
function nameImplicitVariant(study: ClassifiedStudy): void {
  const token = implicitVariantToken([...study.spectra.keys()], [...study.maps.keys()]);
  if (!token) return;
  const rename = <T>(m: Map<string, T>, applies: (name: string) => boolean, retag: (v: T, name: string) => T) =>
    new Map(
      [...m].map(([name, v]) => {
        if (!applies(name)) return [name, v];
        const named = withVariantToken(name, token);
        return [named, retag(v, named)];
      }),
    );
  const files = (list: ClassifiedFile[], name: string) => list.map((cf) => ({ ...cf, arrayName: name }));
  const fitterSeries = (n: string) => isFitterSeries(n) && variantOf(n) === "raw";
  study.spectra = rename(study.spectra, fitterSeries, files);
  study.niftiMrs = rename(study.niftiMrs, fitterSeries, files);
  study.gridSidecars = rename(study.gridSidecars, fitterSeries, (cf, name) => ({ ...cf, arrayName: name }));
  study.maps = rename(study.maps, (n) => !isMeasuredMap(n), files);
}

/** Whether an image is FIRE's copy of one that ICE wrote too, of the same scan.
 *  A record or comment in one file counts for its whole series. */
function fireCopyTest(classified: ClassifiedFile[]): (cf: ClassifiedFile) => boolean {
  type Series = { fire: boolean; scaled: boolean };
  const scans = new Map<string, Map<string | undefined, Series>>();
  const scanOf = (cf: ClassifiedFile) =>
    cf.category === "anatomical-dicom" && ICE_IMAGE.test(cf.arrayName ?? "")
      ? `${cf.studyInstanceUid}|${cf.protocolName}|${repetitionFolder(cf.file)}|${cf.arrayName}`
      : null;
  for (const cf of classified) {
    const scan = scanOf(cf);
    if (scan === null) continue;
    const series = scans.get(scan) ?? new Map<string | undefined, Series>();
    scans.set(scan, series);
    const s = series.get(cf.seriesInstanceUid);
    series.set(cf.seriesInstanceUid, {
      fire: !!s?.fire || !!cf.pipelineNamed,
      scaled: !!s?.scaled || !!cf.iceScaled,
    });
  }
  return (cf) => {
    const series = scans.get(scanOf(cf) ?? "");
    const own = series?.get(cf.seriesInstanceUid);
    if (!series || !own) return false;
    const all = [...series.values()];
    // Without the comment, a series without a FIRE record beside one with it is ICE's.
    const anyFire = all.some((s) => s.fire);
    const fromIce = (s: Series) => !s.fire && (s.scaled || anyFire);
    return !fromIce(own) && all.some(fromIce);
  };
}

/** Whether an image DICOM is structural because it comes from another scan: its
 *  protocol holds no spectra and no series named like the pipeline's maps, and no
 *  NIfTI map carries its name. Needs spectroscopy DICOMs to compare with. */
function otherScanTest(classified: ClassifiedFile[]): (cf: ClassifiedFile) => boolean {
  if (!classified.some((cf) => cf.category === "spectroscopy-dicom" && cf.protocolName)) return () => false;
  const mrsiProtocols = new Set<string>();
  const niftiMaps = new Set<string>();
  for (const cf of classified) {
    if (cf.category === "map-nifti" && cf.arrayName) niftiMaps.add(cf.arrayName);
    const mrsi =
      cf.category === "spectroscopy-dicom" ||
      (cf.category === "map-dicom" && (cf.pipelineNamed || PIPELINE_MAP_NAME.test(cf.arrayName ?? "")));
    if (mrsi && cf.protocolName) mrsiProtocols.add(cf.protocolName);
  }
  return (cf) =>
    !cf.pipelineNamed && !!cf.protocolName && !mrsiProtocols.has(cf.protocolName) && !niftiMaps.has(cf.arrayName ?? "");
}

/** A name held both as DICOM and as NIfTI or MINC becomes two series, the DICOM
 *  one marked, so that a loader reading one format does not hide the other. */
function splitFormats(series: Map<string, ClassifiedFile[]>): Map<string, ClassifiedFile[]> {
  const isDicom = (cf: ClassifiedFile) => cf.category.endsWith("-dicom");
  const out = new Map<string, ClassifiedFile[]>();
  for (const [name, files] of series) {
    const dicom = files.filter(isDicom);
    if (dicom.length === 0 || dicom.length === files.length) {
      out.set(name, files);
    } else {
      out.set(
        name,
        files.filter((cf) => !isDicom(cf)),
      );
      out.set(name + DICOM_TWIN, dicom);
    }
  }
  return out;
}

/** The first file of the first of these series that is a DICOM series. */
export function firstDicomFile(series: Map<string, ClassifiedFile[]>, names: Iterable<string>): File | null {
  for (const name of names) {
    const first = series.get(name)?.[0];
    if (first?.category.endsWith("-dicom")) return first.file;
  }
  return null;
}

function pushTo<K, V>(m: Map<K, V[]>, k: K, v: V): void {
  const arr = m.get(k);
  if (arr) arr.push(v);
  else m.set(k, [v]);
}

export interface StudyPackage {
  id: string;
  name: string;
  files: ClassifiedFile[];
}

export function groupFilesByStudy(classified: ClassifiedFile[]): StudyPackage[] {
  const runDirs = new Set(classified.flatMap((cf) => (cf.runDir ? [cf.runDir] : [])));
  const baseName = (dir: string) => dir.split("/").pop() ?? dir;
  /** The folder a file's study is told by, and its name: a run by its whole path, since
   *  several runs can have folders of one name. */
  const studyDir = (cf: ClassifiedFile): { id: string; name: string } => {
    if (!cf.runDir) {
      const dir = cf.runDir === "" ? "" : getStudyDir(cf);
      return { id: dir, name: dir };
    }
    const shared = [...runDirs].some((d) => d !== cf.runDir && baseName(d) === baseName(cf.runDir!));
    return { id: `run:${cf.runDir}`, name: shared ? cf.runDir : baseName(cf.runDir) };
  };

  // 1. Build a map of studyDir -> studyInstanceUid
  const dirToUid = new Map<string, string>();
  for (const cf of classified) {
    if (cf.studyInstanceUid) {
      const dir = studyDir(cf).id;
      if (dir) {
        dirToUid.set(dir, cf.studyInstanceUid);
      }
    }
  }

  // 2. Group files by study key
  const groups = new Map<string, ClassifiedFile[]>();
  const keyToDir = new Map<string, string>();

  for (const cf of classified) {
    const { id: dir, name: dirName } = studyDir(cf);
    const uid = cf.studyInstanceUid || (dir ? dirToUid.get(dir) : undefined);
    const key = uid || dir || "unknown_study";

    if (dir) {
      keyToDir.set(key, dirName);
    }

    let list = groups.get(key);
    if (!list) {
      list = [];
      groups.set(key, list);
    }
    list.push(cf);
  }

  // 3. Formulate the StudyPackage objects
  const packages: StudyPackage[] = [];
  for (const [key, files] of groups.entries()) {
    // A folder of nothing readable (MINC masks, FIRE intermediates beside their
    // results) is not a study of its own, unless it is all there is.
    if (groups.size > 1 && files.every((cf) => cf.category === "ignored")) {
      console.info(
        `[study] ${keyToDir.get(key) || key}: ${files.length} file(s), none readable, not listed as a study`,
      );
      continue;
    }
    const dir = keyToDir.get(key) || "";

    // Find unique patient names
    const patientNames = new Set<string>();
    for (const cf of files) {
      if (cf.patientName) {
        patientNames.add(cf.patientName);
      }
    }

    let name = "";
    const pNamesStr = Array.from(patientNames).join(", ");
    if (dir && pNamesStr) {
      name = `${dir} (${pNamesStr})`;
    } else if (dir) {
      name = dir;
    } else if (pNamesStr) {
      name = pNamesStr;
    } else {
      name = key.startsWith("1.") ? `Study ${key.slice(-8)}` : key;
    }

    packages.push({
      id: key,
      name,
      files,
    });
  }

  // The app opens the first package. The browser lists a folder's files in no
  // fixed order, so rank by what there is to show: a FIRE output's steps/
  // intermediates must not open ahead of its results. The rank counts kinds,
  // not files, and the sort is stable, so studies with the same kinds of data
  // keep the order they were listed in.
  return combineParts(packages, classified).sort((a, b) => studyRank(b) - studyRank(a));
}

/** The first folder of each path, "" for a loose file: the items a selection was made of. */
function selectionRoots(classified: ClassifiedFile[]): Set<string> {
  return new Set(classified.map((cf) => (cf.file.webkitRelativePath || "").split("/").slice(0, -1)[0] ?? ""));
}

/** The series a package holds, by category, name and repetition. */
function seriesKeys(pkg: StudyPackage): Set<string> {
  return new Set(
    pkg.files
      .filter((cf) => cf.category !== "ignored")
      .map((cf) => `${cf.category}:${cf.arrayName ?? cf.file.name}:${repetitionFolder(cf.file)}`),
  );
}

/** A FIRE run's intermediates, `steps/rep_N/`: never a part of a results study. */
const isIntermediate = (pkg: StudyPackage) =>
  pkg.files.some(
    (cf) => cf.category !== "ignored" && /(?:^|\/)steps\/rep_\d+\//.test(cf.file.webkitRelativePath || ""),
  );

/**
 * A selection of several folders or files (the maps folder, the spectra and an
 * anatomical folder, dropped together) is one study when its packages complement
 * each other: no series is in two of them, and their DICOMs name at most one
 * StudyInstanceUID, and at most one is a Part1 run. Several whole studies overlap, and
 * stay studies of their own.
 */
function combineParts(packages: StudyPackage[], classified: ClassifiedFile[]): StudyPackage[] {
  if (selectionRoots(classified).size < 2) return packages;
  const parts = packages.filter((pkg) => !isIntermediate(pkg));
  const runs = parts.filter((pkg) => pkg.files.some((cf) => part1Folder(cf.file)));
  if (parts.length < 2 || runs.length > 1) return packages;
  const seen = new Set<string>();
  for (const pkg of parts) {
    for (const key of seriesKeys(pkg)) {
      if (seen.has(key)) return packages;
      seen.add(key);
    }
  }
  const files = parts.flatMap((p) => p.files);
  if (distinct(files, (cf) => cf.studyInstanceUid).size > 1) return packages;
  const combined: StudyPackage = { id: parts[0].id, name: parts.map((p) => p.name).join(" + "), files };
  return [combined, ...packages.filter(isIntermediate)];
}

/** 2 for anything with spectra (LCModel coords included), else 1 for maps.
 *  Maps do not lift a study past one that has spectra. */
function studyRank(pkg: StudyPackage): number {
  const has = (...cats: FileCategory[]) => pkg.files.some((cf) => cats.includes(cf.category));
  if (has("spectra-nifti", "nifti-mrs", "spectroscopy-dicom", "lcmodel-coord", "lcmodel-archive")) return 2;
  return has("map-nifti", "map-dicom") ? 1 : 0;
}

// ----- Cross-check (adding files to an already-loaded study) ----------------

export type StudyVerdict = "match" | "mismatch" | "unverifiable";
export interface StudyMatch {
  verdict: StudyVerdict;
  /** Human-readable explanation for the UI note / warning banner. */
  reason: string;
}

/** Collect the distinct non-empty values of a field across classified files. */
function distinct(files: ClassifiedFile[], pick: (cf: ClassifiedFile) => string | undefined): Set<string> {
  const out = new Set<string>();
  for (const cf of files) {
    const v = pick(cf);
    if (v) out.add(v);
  }
  return out;
}

function intersects(a: Set<string>, b: Set<string>): boolean {
  for (const v of a) if (b.has(v)) return true;
  return false;
}

/**
 * Decide whether `incoming` files belong to the same acquisition as the
 * already-loaded `existing` study, so the UI can merge silently, warn, or block.
 *
 * - Both sides carry DICOM StudyInstanceUIDs and they overlap  -> "match".
 * - Both sides carry UIDs but they are disjoint                -> "mismatch".
 * - Either side carries no UID (NIfTI-only / header-less DICOM) -> "unverifiable"
 *   (cannot be disproven — the normal case for DICOM+NIfTI combos). A differing
 *   PatientName on both sides downgrades this to "mismatch".
 */
export function crossCheckStudy(existing: ClassifiedFile[], incoming: ClassifiedFile[]): StudyMatch {
  const exUids = distinct(existing, (cf) => cf.studyInstanceUid);
  const inUids = distinct(incoming, (cf) => cf.studyInstanceUid);

  if (exUids.size > 0 && inUids.size > 0) {
    if (intersects(exUids, inUids)) {
      return { verdict: "match", reason: "Matching DICOM StudyInstanceUID." };
    }
    return {
      verdict: "mismatch",
      reason: `Different DICOM StudyInstanceUID (loaded ${[...exUids][0]}, added ${[...inUids][0]}).`,
    };
  }

  // No UID on at least one side — fall back to PatientName when both expose it.
  const exNames = distinct(existing, (cf) => cf.patientName);
  const inNames = distinct(incoming, (cf) => cf.patientName);
  if (exNames.size > 0 && inNames.size > 0 && !intersects(exNames, inNames)) {
    return {
      verdict: "mismatch",
      reason: `Different PatientName (loaded ${[...exNames][0]}, added ${[...inNames][0]}).`,
    };
  }

  return {
    verdict: "unverifiable",
    reason: "No DICOM StudyInstanceUID to verify against — added on trust.",
  };
}

function getStudyDir(cf: ClassifiedFile): string {
  // An archive of .coord files belongs where its coords would sit unpacked.
  const path = cf.file.webkitRelativePath ? (cf.coordArchive?.paths[0] ?? cf.file.webkitRelativePath) : "";
  if (!path) return "";
  // Part1's maps/Orig_<Fitter>/ is two levels down, like CoordFiles below.
  const run = part1Run(path);
  if (run) return run.split("/").pop() ?? run;
  const parts = path.split("/");
  // The rest of a Part1 run's maps/ too: Part2's Segmentation, Masks, Extra and the
  // clipped and ratio map folders.
  const mapsIdx = parts.lastIndexOf("maps");
  if (mapsIdx >= 1 && mapsIdx < parts.length - 2) return parts[mapsIdx - 1];
  const dicomIdx = parts.indexOf("DICOM");
  if (dicomIdx !== -1 && dicomIdx + 1 < parts.length) {
    return parts[dicomIdx + 1];
  }
  // LCModel writes its coords two levels down, in <study>/spectra/CoordFiles/,
  // where the generic rule below returns "spectra" and splits them off the rest
  // of the study.
  const coordRun = coordRunParts(path);
  if (coordRun.length > 0) return coordRun[coordRun.length - 1];
  // Parameters.mat and a container run's provenance.json sit in that same <study> folder.
  const base = parts[parts.length - 1];
  if ((base === "Parameters.mat" || base.toLowerCase() === "provenance.json") && parts.length >= 2) {
    return parts[parts.length - 2];
  }
  if (parts.length >= 3) {
    return parts[parts.length - 3];
  }
  if (parts.length >= 2) {
    return parts[0];
  }
  return "";
}
