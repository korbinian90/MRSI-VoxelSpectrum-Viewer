// Part1's own output layout (an offline MRSI pipeline, and the container that extends
// it), translated into the series names the rest of the viewer reads, so a Part1 run
// shows like an online-route study:
//
//   <run>/maps/Orig_<Fitter>/<met>_amp_map.nii.gz   the deep fitters (SpatialRegu, PHIVE), with
//        <met>_iu_map and <met>_mM_map where the water reference scaled them
//   <run>/maps/Orig/<met>_amp_map.{nii,nii.gz,mnc}  Part2's LCModel maps, the DeepLearning route
//        with <met>_tCr_amp_map, <met>_sd_map, <met>_crlb_map beside each amplitude
//   <run>/maps/QualityAndOutlier_Clip/<met>_amp_map.nii  Part2's LCModel maps, quality and outlier
//        clipped, with <met>_sd_clip_map
//   <run>/maps/WaterReference/*_map.nii.gz         the water fit, tissue fractions, B1, read as
//        plain maps; water_scaling.json beside them is waterScaling.ts's
//   <run>/maps/SpecMap_<X>_{real,imag}.nii.gz       spectra, ppm = toffset + index * pixdim[4]
//   <run>/maps/SpecMap_LCM{Input,Fit,Baseline}.nii.gz  Part2's LCModel curves (its -S), real only,
//        the same ppm axis; SpecMap_<met>.nii.gz and SpecMap_raw_<set>_<function>.nii.gz beside
//        them are not shown
//   <run>/maps/{csi_template,mask}*.{nii,nii.gz,mnc} grid templates on the CSI grid, not maps
//   <run>/maps/Orig/registered_<met>_*_map.*        Part2's copies on the anatomical grid, not read
//   <run>/Parameters.mat                             the run's settings: lipid removal, alignment
//
// The layout names no processing, so the WALRUS or L2 label comes from Parameters.mat.
import { float32At, NIFTI_HEADER_BYTES, parseNifti1Header, readNiftiBuffer, type Nifti1Header } from "./nifti";
import { matPath, matScalar, readMatFile } from "./matfile";
import { invertAffine4 } from "./affine";
import type { SpectraCube } from "./spectra";
import { DEEP_FITTERS, FITTERS, UNPROCESSED_SPECTRA, type DeepFitter } from "./variants";

/** `iu` and `mM` are the water-referenced amplitudes: institutional units, and despite
 *  the name mmol/kg tissue water (see waterScaling.ts). */
export type Part1Quantity = "amp" | "tCr" | "sd" | "crlb" | "iu" | "mM";

export type Part1Role =
  | { kind: "map"; run: string; folder: string; met: string; quantity: Part1Quantity }
  | { kind: "specmap"; run: string; series: string; part: "real" | "imag" }
  | { kind: "template"; run: string }
  /** Part2's per-metabolite and raw spectral maps, which the viewer does not show. */
  | { kind: "unshown"; run: string }
  | { kind: "unused"; run: string };

/** The run's settings that decide the series names. */
export interface Part1Settings {
  /** Name token of the lipid removal Part1 ran before fitting: "_walrus", "_L2" or "". */
  suppression: string;
  /** Spectrometer frequency, Hz. */
  larmorHz: number | null;
  /** Whether Part1 aligned the frequency (its -A step) before fitting; null without Parameters.mat. */
  b0Corrected: boolean | null;
}

const FITTER_OF_FOLDER: Record<string, DeepFitter> = Object.fromEntries(
  DEEP_FITTERS.map((f) => [FITTERS[f].outward, f]),
);

const MAP_FILE = /^(.+?)_(tCr_amp|amp|sd_clip|sd|crlb|iu|mM)_map\.(nii|nii\.gz|mnc)$/;
/** Part2's quality- and outlier-clipped LCModel maps. */
export const CLIPPED_MAP_FOLDER = "QualityAndOutlier_Clip";
const SPECMAP_FILE = /^SpecMap_(.+)_(real|imag)\.nii(\.gz)?$/;
/** Part2's LCModel spectral maps, real-valued. */
const LCM_SPECMAP_FILE = /^SpecMap_(LCM(?:Input|Fit|Baseline))\.nii(\.gz)?$/;
/** Part2's other spectral maps: raw spectra (`SpecMap_raw_<set>_<function>`, whose function
 *  may be `real`), and per-metabolite curves. */
const PART2_RAW_SPECMAP_FILE = /^SpecMap_raw_.+\.nii(\.gz)?$/;
const ANY_SPECMAP_FILE = /^SpecMap_.+\.nii(\.gz)?$/;
const TEMPLATE_FILE = /^(csi_template|mask)[^/]*\.(nii|nii\.gz|mnc|raw)$/;
const READABLE_TEMPLATE = /\.(nii|nii\.gz|mnc)$/;
/** The folders under maps/ that hold a fitter's maps. */
const MAP_FOLDER = new RegExp(`^(?:Orig(?:_[A-Za-z0-9]+)?|${CLIPPED_MAP_FOLDER})$`);

/**
 * Where a file sits in Part1's layout, or null when it is not part of it. Its run is the
 * folder above maps/ or above its map folder, else the folder holding it. A part of a run
 * chosen on its own (the maps folder, one map folder, loose spectral maps) has no run
 * folder in its path: its run is "", which the caller resolves.
 */
export function part1Role(relPath: string): Part1Role | null {
  const parts = relPath.split("/");
  const name = parts[parts.length - 1];
  const at = parts.length > 1 ? parts.lastIndexOf("maps", parts.length - 2) : -1;
  const folder = parts[parts.length - 2];
  const inMapFolder = folder !== undefined && MAP_FOLDER.test(folder) && (at < 0 || at === parts.length - 3);
  const run = parts.slice(0, at >= 0 ? at : inMapFolder ? -2 : -1).join("/");
  if (inMapFolder) return mapRole(run, folder, name);
  if (PART2_RAW_SPECMAP_FILE.test(name)) return { kind: "unshown", run };
  const lcm = name.match(LCM_SPECMAP_FILE);
  if (lcm) return { kind: "specmap", run, series: lcm[1], part: "real" };
  const s = name.match(SPECMAP_FILE);
  if (s) return { kind: "specmap", run, series: s[1], part: s[2] as "real" | "imag" };
  if (ANY_SPECMAP_FILE.test(name)) return { kind: "unshown", run };
  if (at >= 0 && at === parts.length - 2 && TEMPLATE_FILE.test(name))
    return { kind: READABLE_TEMPLATE.test(name) ? "template" : "unused", run };
  return null;
}

function mapRole(run: string, folder: string, name: string): Part1Role | null {
  const m = name.match(MAP_FILE);
  if (!m) return null;
  if (m[1].startsWith("registered_")) return { kind: "unused", run };
  const quantity: Part1Quantity = m[2] === "tCr_amp" ? "tCr" : m[2] === "sd_clip" ? "sd" : (m[2] as Part1Quantity);
  return { kind: "map", run, folder, met: m[1], quantity };
}

/** The run folder of a .coord file, as path parts: the folder holding the spectra/
 *  above its CoordFiles/ (an archive may add folders between them), else the folder
 *  above the parent of CoordFiles/; none when the path names neither. */
export function coordRunParts(path: string): string[] {
  const parts = path.split("/");
  const at = parts.lastIndexOf("CoordFiles");
  const spectra = at > 0 ? parts.lastIndexOf("spectra", at - 1) : -1;
  const end = spectra >= 0 ? spectra : at - 1;
  return end > 0 ? parts.slice(0, end) : [];
}

/** The run folder of a Part1 file, for grouping it with the rest of its study. */
export function part1Run(relPath: string): string | null {
  return part1Role(relPath)?.run ?? null;
}

/** The fitter token a map folder or spectral-map series stands for, or null. */
function fitterOfLabel(label: string): DeepFitter | null {
  for (const [folder, fitter] of Object.entries(FITTER_OF_FOLDER)) {
    if (label === folder || label === `Orig_${folder}` || label.startsWith(folder)) return fitter;
  }
  return null;
}

/**
 * The viewer's series name for a Part1 file, `<met>[_tCr|_sd|_crlb][_walrus|_L2][_phive|_spreg|_lcmodel]`
 * for maps, `Spectra`, `Spectra_window`, `Fits`, `Baselines` for spectra, null for a file the viewer
 * does not show. The processed spectra are the ones the fitters fit, so they take the `Spectra`
 * name their fits pair with; the raw ones are UNPROCESSED_SPECTRA. Part2's LCModel curves always
 * carry `_lcmodel`, so they never take a deep fitter's names. `fitters` is the set of deep
 * fitters the run holds; their token only appears when the run holds more than one fitter's
 * spectra or maps, LCModel's spectral maps counted, as online.
 * LCModel's maps (`maps/Orig/`) carry `_lcmodel` when the run holds a deep fitter's maps as well;
 * its clipped maps always carry `_lcmodel_clip`.
 */
export function part1SeriesName(
  role: Part1Role,
  settings: Part1Settings,
  fitters: ReadonlySet<DeepFitter>,
  layout: Part1Layout,
): string | null {
  const v = settings.suppression;
  const several = fitters.size + (layout.lcmSpecMaps ? 1 : 0) > 1;
  const token = (fitter: DeepFitter | null) => (fitter && several ? `_${fitter}` : "");
  if (role.kind === "map") {
    const quantity = role.quantity === "amp" ? "" : `_${role.quantity}`;
    const fitter =
      role.folder === CLIPPED_MAP_FOLDER
        ? "_lcmodel_clip"
        : role.folder === "Orig"
          ? layout.deepMaps
            ? "_lcmodel"
            : ""
          : token(fitterOfLabel(role.folder));
    return `${role.met}${quantity}${v}${fitter}`;
  }
  if (role.kind === "specmap") {
    if (role.series === "Raw") return UNPROCESSED_SPECTRA;
    if (role.series === "Processed") return `Spectra${v}`;
    const m = role.series.match(/^(.*?)(Input|Fit|Baseline)$/);
    if (!m) return null;
    const kind = { Input: "Spectra_window", Fit: "Fits", Baseline: "Baselines" }[m[2] as "Input" | "Fit" | "Baseline"];
    if (m[1] === "LCM") return `${kind}${v}_lcmodel`;
    return `${kind}${v}${token(fitterOfLabel(m[1]))}`;
  }
  return null;
}

/** The fitters a run's map folders and spectral maps name. */
export function part1Fitters(roles: Iterable<Part1Role>): Set<DeepFitter> {
  const out = new Set<DeepFitter>();
  for (const r of roles) {
    const f = r.kind === "map" ? fitterOfLabel(r.folder) : r.kind === "specmap" ? fitterOfLabel(r.series) : null;
    if (f) out.add(f);
  }
  return out;
}

/** What else a run holds, where it changes a file's name. */
export interface Part1Layout {
  /** The run has a deep fitter's maps (maps/Orig_<Fitter>/). */
  deepMaps: boolean;
  /** The run has Part2's LCModel spectral maps (SpecMap_LCM*). */
  lcmSpecMaps?: boolean;
}

/** The layout facts part1SeriesName needs, from all of a run's roles. */
export function part1Layout(roles: Iterable<Part1Role>): Part1Layout {
  const out: Part1Layout = { deepMaps: false, lcmSpecMaps: false };
  for (const r of roles) {
    if (r.kind === "map" && fitterOfLabel(r.folder)) out.deepMaps = true;
    if (r.kind === "specmap" && r.series.startsWith("LCM")) out.lcmSpecMaps = true;
  }
  return out;
}

/** The settings a run records in its Parameters.mat. */
export async function part1Settings(parameters: File | null): Promise<Part1Settings> {
  const none: Part1Settings = { suppression: "", larmorHz: null, b0Corrected: null };
  if (!parameters) return none;
  try {
    const vars = await readMatFile(parameters);
    const decon = matScalar(vars, "Par.Flags.LipidDecon_flag");
    const method = matPath(vars, "Par.Settings.LipidDecon_MethodAndNoOfLoops");
    const text = method?.kind === "char" ? method.value.trim().toUpperCase() : "";
    const suppression =
      decon === 0
        ? ""
        : text.startsWith("WALRUS") || text.startsWith("WALINET")
          ? "_walrus"
          : text.startsWith("L2")
            ? "_L2"
            : "";
    return {
      suppression,
      larmorHz: matScalar(vars, "Par.CSI.LarmorFreq"),
      b0Corrected: matScalar(vars, "Par.Flags.AlignFreq_flag") === 1,
    };
  } catch {
    return none;
  }
}

/**
 * A spectral map as a cube: the real part and, when there is one, the imaginary part,
 * each a 4D float NIfTI whose header carries the ppm axis as toffset + index * pixdim[4].
 */
export async function loadSpecMap(
  real: File,
  imag: File | null,
  name: string,
  larmorHz: number | null,
): Promise<SpectraCube> {
  const rb = await readNiftiBuffer(real);
  const h = parseNifti1Header(rb);
  const [, X, Y, Z, T] = h.dims;
  if (h.dims[0] < 4 || T < 2) throw new Error(`${name}: expected a 4D spectral map`);
  const dv = new DataView(rb);
  const ppm0 = dv.getFloat32(136, h.little);
  const dppm = dv.getFloat32(92, h.little);
  if (!Number.isFinite(ppm0) || !Number.isFinite(dppm) || dppm === 0) {
    throw new Error(`${name}: no ppm axis in the header (toffset, pixdim[4])`);
  }
  const re = floatVolume(rb, h, name);
  const ib = imag ? await readNiftiBuffer(imag) : null;
  const im = ib ? floatVolume(ib, parseNifti1Header(ib), name) : null;
  if (im && im.length !== re.length) throw new Error(`${name}: the real and imaginary maps differ in size`);

  // Column-major [X,Y,Z,T] -> viewer stride [Z,Y,X,T], T contiguous per voxel.
  const data = new Float32Array(X * Y * Z * T * 2);
  for (let z = 0; z < Z; z++)
    for (let y = 0; y < Y; y++)
      for (let x = 0; x < X; x++) {
        const vox = (z * Y + y) * X + x;
        for (let t = 0; t < T; t++) {
          const s = x + X * (y + Y * (z + Z * t));
          data[(vox * T + t) * 2] = re[s];
          data[(vox * T + t) * 2 + 1] = im ? im[s] : 0;
        }
      }

  // ppmAxis gives ref + dir * (k - T/2) * SW / (T * f): choose SW and ref so it
  // reproduces the header's axis exactly, with the real frequency where known.
  // Without it the axis still holds, but the bandwidth in Hz is unknown, which
  // the zero dwell time records (unshiftableReason).
  const known = !!larmorHz && larmorHz > 0;
  const fMhz = known ? larmorHz / 1e6 : 1;
  const half = T >> 1;
  const cube: SpectraCube = {
    name,
    shape: [X, Y, Z, T],
    grid: {
      signal_length: T,
      dwelltime_ns: known ? 1e9 / (Math.abs(dppm) * fMhz * T) : 0,
      interval_a: 0,
      interval_b: T,
    },
    spectrometerFrequencyMhz: fMhz,
    referencePpm: ppm0 + half * dppm,
    spectralWidthHz: Math.abs(dppm) * fMhz * T,
    isTimeDomain: false,
    ppmIncreasesWithIndex: dppm > 0,
    imagSign: 1,
    voxelToRasMm: h.affine,
    rasMmToVoxel: invertAffine4(h.affine),
    file: new File([data.buffer], `${name}.f32`),
    dataOffset: 0,
  };
  return cube;
}

function floatVolume(buf: ArrayBuffer, h: Nifti1Header, name: string): Float32Array {
  if (h.datatype !== 16) throw new Error(`${name}: expected float32 data (datatype 16), got ${h.datatype}`);
  const n = h.dims[1] * h.dims[2] * h.dims[3] * h.dims[4];
  const off = h.voxOffset > 0 ? h.voxOffset : NIFTI_HEADER_BYTES;
  if (off + n * 4 > buf.byteLength) {
    throw new Error(`${name}: NIfTI data is truncated (${buf.byteLength - off} of ${n * 4} bytes)`);
  }
  return float32At(buf, off, n, h.little);
}
