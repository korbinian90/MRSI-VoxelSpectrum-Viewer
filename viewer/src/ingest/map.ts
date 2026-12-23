// Load metabolite maps from EnhancedMRImage DICOMs (or *.nii.gz NIfTIs)
// by imageToNifti, for NiiVue.loadVolumes as an overlay layer.
//
// Variant detection (uncertainty maps get their undefined marker masked), on the
// pipeline's grammar <met>[/tCr|/tNAA|_crlb|_sd][_walrus|_L2][_phive|_spreg]:
//   _crlb   -> uncertainty map (Cramér-Rao lower bound)
//   _sd     -> uncertainty map (posterior standard deviation)
//   /tCr    -> ratio to total creatine
//   /tNAA   -> ratio to total NAA (tCho only)
//   _walrus -> WALRUS water/lipid suppression (_walinet in older builds)
//   _L2     -> L2 lipid suppression
//   (no suffix) -> raw amplitude

import type { Vec3 } from "./affine";
import type { ClassifiedFile } from "./classify";
import type { ImageGeometry } from "./halfVoxel";
import { imageToNifti, type ImageSource } from "./imageNifti";
import { parseNifti1Header, readNiftiBuffer, scalarValues, voxelCount, withFloat32Data } from "./nifti";
import type { RunOutput } from "./runRecord";
import { choNaaRatio, stripDicomTwin, stripFitter, variantIn, VARIANT_TOKENS } from "./variants";

export type MapVariant = "raw" | "walrus" | "L2" | "crlb" | "sd" | "tCr" | "tNAA";

/** What the pipeline writes into an uncertainty map where the estimate is
 *  undefined, since the DICOM pixel data has no NaN. */
export const UNCERTAINTY_UNDEFINED = 9999;

/** The same marker in a map stored in percent: a DICOM CRLB map of the pipeline
 *  reads 999.9, LCModel's MINC %SD 999. NIfTI maps keep thousandths and 9999. */
export const UNCERTAINTY_UNDEFINED_PERCENT = 999;

/** The format a map was stored in, whose habits give the units, or "recorded" for a map
 *  the run's record describes: its ratios are then plain and its uncertainties in percent. */
export type MapUnits = ImageSource | "recorded";

export interface MetaboliteMap {
  /** Full array name as stored on disk, e.g.
   *  "csi_fid_SampleCrt_proto_NAA_walrus_crlb". Used as the
   *  identity key (BrainView's reload-detection compares names) and as
   *  the lookup back into the study's map manifest. */
  name: string;
  /** Short human-friendly label without the sequence prefix or variant
   *  suffix, e.g. "NAA_CRLB". This is what NiiVue and any other UI
   *  should display. Caller-provided when available; otherwise derived
   *  from `name`. */
  label: string;
  variant: MapVariant;
  /** What says the units its values are in. */
  source: MapUnits;
  /** The unit to show after a value, where the run's record gives one. */
  unit?: string;
  /** NIfTI File ready for NiiVue.loadVolumes as an overlay layer. */
  niftiFile: File;
  geometry?: ImageGeometry;
}

/** A value at the crosshair and the name of the map on screen it was read from. */
export interface MapReading {
  map: string | null;
  value: number | null;
}

/**
 * The value to show for the selected map: the reading's when it was read from
 * that map, else null. While a map loads, or when it cannot be displayed, the
 * map on screen is another one.
 */
export function selectedMapValue(reading: MapReading | null, selected: string | null): number | null {
  return reading !== null && selected !== null && reading.map === selected ? reading.value : null;
}

/** loadMap for the files of a study's map series, with what the study knows of its units. */
export function loadMapSeries(
  series: ClassifiedFile[],
  name: string,
  spectraCentre: Vec3 | null,
  displayLabel?: string,
): Promise<MetaboliteMap> {
  const files = series.map((cf) => cf.file);
  return loadMap(files, name, spectraCentre, displayLabel, series[0]?.mapFolder !== undefined, series[0]?.output);
}

export async function loadMap(
  files: File[],
  name: string,
  spectraCentre: Vec3 | null = null,
  displayLabel?: string,
  /** The map is in percent whatever its format, as a Part1 run's maps are. */
  inPercent = false,
  /** What the run's record says of the map: scale, unit and undefined values. */
  output?: RunOutput,
): Promise<MetaboliteMap> {
  const image = await imageToNifti(files, name, spectraCentre);
  let niftiFile = image.file;
  const variant = inferVariant(name);
  if (output) {
    niftiFile = await inRecordedUnit(niftiFile, name, output);
  } else if (variant === "crlb" || variant === "sd") {
    const masked = maskUndefined(await readNiftiBuffer(niftiFile), inPercent || image.source !== "nifti");
    if (masked) niftiFile = new File([masked], `${name.replace(/[\/]/g, "_")}.nii`);
  }
  return {
    name,
    label: displayLabel ?? fallbackLabel(name),
    variant,
    source: output ? "recorded" : image.source,
    unit: output && recordedUnit(output),
    niftiFile,
    geometry: image.geometry,
  };
}

const isFraction = (o: RunOutput) => (o.quantity === "crlb" || o.quantity === "sd") && o.unit === "1";

/** "%" for an uncertainty recorded as a fraction, "Hz" and the like as recorded; none for
 *  plain ratios and arbitrary units. */
function recordedUnit(o: RunOutput): string | undefined {
  if (isFraction(o)) return "%";
  return o.unit === "1" || o.unit === "arbitrary" ? undefined : o.unit;
}

/** The map in the unit of its record, uncertainties in percent, with the header's own
 *  scaling folded in. Undefined voxels are NaN already, so no value counts as a marker. */
async function inRecordedUnit(file: File, name: string, output: RunOutput): Promise<File> {
  const factor = output.scale * (isFraction(output) ? 100 : 1);
  if (factor === 1) return file;
  const buf = await readNiftiBuffer(file);
  const h = parseNifti1Header(buf);
  const data = scalarValues(buf, h, voxelCount(h));
  if (!data) throw new Error(`${name}: not a scalar image, so its recorded scale cannot be applied`);
  for (let i = 0; i < data.length; i++) data[i] *= factor;
  return new File([withFloat32Data(buf, h, data)], `${name.replace(/[/]/g, "_")}.nii`);
}

export function inferVariant(name: string): MapVariant {
  const n = stripFitter(stripDicomTwin(name));
  if (/_crlb(?:_|$)/.test(n)) return "crlb";
  if (/_sd(?:_|$)/.test(n)) return "sd";
  if (/\/tCr(?:_|$)/.test(n) || n.endsWith("_tCr") || n.includes("_tCr_")) return "tCr";
  if (choNaaRatio(n)) return "tNAA";
  return variantIn(n);
}

/**
 * A float32 copy of an uncompressed NIfTI-1 volume with every voxel whose
 * scaled value is `value` set to NaN, which NiiVue draws transparent and leaves
 * out of the intensity range. Null when no voxel holds the value, or the
 * datatype is not a plain scalar one.
 */
/** `buf` with the undefined marker of an uncertainty map set to NaN; null when it
 *  holds none. The percent marker counts only with `percent`. */
export function maskUndefined(buf: ArrayBuffer, percent: boolean): ArrayBuffer | null {
  const h = parseNifti1Header(buf);
  const data = scalarValues(buf, h, voxelCount(h));
  if (!data) return null;
  let max = -Infinity;
  for (let i = 0; i < data.length; i++) if (data[i] > max) max = data[i];
  // The marker is scaled into 16 bits with the rest of the map, so it comes
  // back within a quantisation step (9999.25 and 999.93 are seen), not exactly.
  // It is also the map's maximum, so everything from just below it is the
  // marker.
  let marker: number | null = null;
  if (max >= UNCERTAINTY_UNDEFINED - 0.5) marker = UNCERTAINTY_UNDEFINED;
  else if (percent && max >= UNCERTAINTY_UNDEFINED_PERCENT - 0.5 && max < UNCERTAINTY_UNDEFINED_PERCENT + 1.5)
    marker = UNCERTAINTY_UNDEFINED_PERCENT;
  if (marker === null) return null;
  for (let i = 0; i < data.length; i++) if (data[i] >= marker - 0.5) data[i] = NaN;
  return withFloat32Data(buf, h, data);
}

/** Last-resort label derivation when the caller didn't pass one in. Takes
 *  the last 1-3 underscore tokens of the array name (the metabolite +
 *  optional qualifier) and prettifies CRLB. */
function fallbackLabel(name: string): string {
  const parts = name.split("_");
  // Drop the suppression variant suffix if it's the last token.
  let tail = parts.slice();
  const suffixes: readonly string[] = Object.values(VARIANT_TOKENS).flat();
  if (tail.length > 1 && suffixes.includes(tail[tail.length - 1])) {
    tail = tail.slice(0, -1);
  }
  // Take last up-to-3 tokens for the label (metabolite + qualifier).
  const short = tail.slice(-3).join("_");
  return short.replace(/_crlb/i, "_CRLB").replace(/_sd(?=_|$)/, "_SD");
}

/** Colormap a map overlay starts with. */
export const DEFAULT_MAP_COLORMAP = "actc";

/** `name` as NiiVue spells it ("Actc" for "actc"), or `name` when absent. */
export function resolveColormap(name: string, all: string[]): string {
  return all.find((n) => n.toLowerCase() === name.toLowerCase()) ?? name;
}

/** Colormaps offered before the full NiiVue list, in this order. */
export const FAVOURITE_COLORMAPS = ["actc", "hsv", "jet", "nih", "turbo", "x_rain"];

/** The favourites a given NiiVue build actually provides, in favourite order.
 *  Names are matched case-insensitively and returned as NiiVue spells them. */
export function favouriteColormaps(all: string[]): string[] {
  const byLower = new Map(all.map((n) => [n.toLowerCase(), n]));
  return FAVOURITE_COLORMAPS.map((f) => byLower.get(f)).filter((n): n is string => n !== undefined);
}
