// Part1 / LCModel study ingest (schema Form C).
//
// Part1 fits every voxel it kept and writes one LCModel .coord per voxel under
// spectra/CoordFiles/. There is no cube file and no DICOM: those curves are the
// study. We reassemble them into the Spectra / Fits / Baselines cubes the
// spectrum panel already looks up, so the ppm axis, the plot and the export
// path are the ones the NIfTI/DICOM layout uses rather than a second set.
//
// Two things this layout makes easy to get wrong, both of which draw a
// plausible picture rather than raising an error:
//
//  - The ppm axis is not affine. PPMGAP excises a band from the fitted range,
//    so the values in a .coord differ by one bin everywhere except across that
//    band. Read as a straight line between its two ends they spread out, every
//    peak below the gap lands at the wrong ppm (NAA far from 2.008),
//    and the excised band stitches shut into a continuous-looking trace. Each
//    sample therefore goes back on the bin it came from, and the excised bins
//    stay empty.
//  - The geometry is not in the .coord files at all. The matrix and voxel size
//    are in Parameters.mat, which is a level-5 MAT-file this viewer can read.
//    Synthesizing a plausible field of view over the largest fitted index
//    instead gives a wrong voxel size in a display that offers nothing to
//    contradict it. The grid's position, tilt and axis directions are only in
//    the images Part1 writes on it (maps/csi_template, maps/mask); without one
//    the grid sits centred on the origin, beside the maps rather than under them.
//    Without Parameters.mat such a template gives the matrix and voxel size too.

import { float32NiftiFile, niftiGrid, readNiftiBuffer, readNiftiGrid } from "./nifti";
import {
  coordQuality,
  parseCoord,
  parseVoxelName,
  type CoordConcentration,
  type CoordFooter,
  type LcmodelCoord,
} from "./lcmodel";
import { matScalar, readMatFile } from "./matfile";
import { centredAffine, invertAffine4 } from "./affine";
import { voxelSizesMm } from "./gridAgreement";
import { mincToNifti } from "./minc";
import type { CoordArchive, CoordEntry } from "./coordArchive";
import type { SpectraCube } from "./spectra";
import { fitterOf } from "./variants";

/** The series names the spectrum panel reads for the "raw" variant. */
const SERIES = ["Spectra", "Fits", "Baselines"] as const;
type SeriesName = (typeof SERIES)[number];

/** A .coord written without HZPPPM carries no field strength, and
 *  ppmAxisParams only ever uses spectralWidthHz / spectrometerFrequencyMhz -
 *  the ppm step. Pinning the frequency to 1 makes the width that step scaled by
 *  the bin count: a unit carrier, not a measured bandwidth. */
const NOMINAL_F0_MHZ = 1;

/** Ceiling on the reconstructed ppm grid, so a misread step cannot ask for a
 *  cube of arbitrary size. Two orders of magnitude above a real fitted range. */
const MAX_GRID_BINS = 65536;

/** The spatial grid the fitted voxels are placed on. */
export interface LcmodelGeometry {
  dims: [number, number, number];
  /** mm per voxel along x, y, z, or null when neither Parameters.mat nor a grid
   *  template gives it: the grid is then index space and carries no size. */
  voxelMm: [number, number, number] | null;
  /** Where dims and voxelMm came from, for the UI to label the volume with. */
  source: string;
  /** The grid template the volume's position and orientation came from, or
   *  null when it is centred on the origin. */
  placedBy: string | null;
}

export interface LcmodelStudyLoad {
  /** Keyed "Spectra" / "Fits" / "Baselines". */
  cubes: Map<string, SpectraCube>;
  /** Synthesized 3D volume of the fitted voxels, for the brain view to click. */
  baseImage: File;
  baseName: string;
  geometry: LcmodelGeometry;
  /** .coord files read, loose and from archives. */
  files: number;
  /** The .coord entries read from each archive, and those left unread because a
   *  loose file or an earlier archive's entry of the same name came first. */
  archives: { name: string; coords: number; duplicates: number }[];
  /** Voxels actually placed into the cubes; the rest of the grid stays empty. */
  voxels: number;
  /** One line per file left out, saying which and why. */
  skipped: string[];
  /** One line per oddity that did not cost a voxel. */
  notes: string[];
  /** Each fitted voxel's concentration table, FWHM and S/N, by its index in the
   *  cubes' grid (x fastest, 0-based). */
  quality: Map<number, LcmodelVoxelQuality>;
}

export interface LcmodelVoxelQuality {
  concentrations: CoordConcentration[];
  fwhmPpm: number | null;
  snr: number | null;
}

/**
 * Which spectral source a study's cubes should come from.
 *
 * One folder can hold both layouts: Part1 writes its CoordFiles under the same
 * spectra/ directory a NIfTI bundle uses, so a study can carry loadable series
 * AND per-voxel LCModel fits. The series win - they bring their own geometry
 * and the suppression variants the panel is built around - but only when at
 * least one of them actually loaded. The caller reports the .coord files it
 * leaves out either way; dropping a whole layout without a word is what this
 * choice exists to prevent. Series of LCModel's own fits (Part2's spectral
 * maps) give way to the .coord files they were made from, which carry the
 * exact ppm axis and each voxel's concentration table.
 */
export function chooseSpectralSource(
  loadedSeries: Iterable<string>,
  coordFiles: number,
): "series" | "lcmodel" | "none" {
  const names = [...loadedSeries];
  if (names.some((n) => fitterOf(n) !== "lcmodel") || (names.length > 0 && coordFiles === 0)) return "series";
  return coordFiles > 0 ? "lcmodel" : "none";
}

/**
 * Build the three spectrum-panel cubes plus a base image from a study's
 * .coord files, on the geometry its Parameters.mat declares.
 *
 * A file is skipped, not fatal, when it fails to parse, carries no `_x_y_z`
 * indices, sits on a different ppm axis than the first one, or names a voxel
 * another file already filled: the remaining voxels are still worth showing,
 * and `skipped` says what was dropped so the count can be shown beside the
 * count of files seen.
 *
 * The entries of `archives` follow the loose files, archive by archive. An
 * entry named like a file read before it is the same voxel kept twice and is
 * passed over unread; an archive that fails partway keeps what it gave.
 */
export async function loadLcmodelStudy(
  files: CoordEntry[],
  parameters: File | null = null,
  name = "LCModel",
  templates: File[][] = [],
  archives: CoordArchive[] = [],
): Promise<LcmodelStudyLoad> {
  const skipped: string[] = [];
  const notes: string[] = [];
  const placed = new Map<string, PlacedVoxel>();
  // Set by place(); typed by assertion so the check after the reads is not narrowed to null.
  let axis = null as LcmodelCoord | null;
  let grid = null as PpmGrid | null;
  let seen = 0;

  const place = (f: { name: string }, text: string) => {
    let coord: LcmodelCoord;
    try {
      coord = parseCoord(text);
    } catch (e: unknown) {
      skipped.push(`${f.name}: ${reason(e)}`);
      return;
    }
    for (const w of coord.concentrationWarnings) notes.push(`${f.name}: ${w}`);
    // The name inside the file is authoritative, but Part1 has been seen to
    // write "NoName" there, in which case the filename still carries them.
    const v = coord.voxel ?? parseVoxelName(f.name);
    if (!v) {
      skipped.push(`${f.name}: no _x_y_z voxel indices`);
      return;
    }
    if (v.x < 1 || v.y < 1 || v.z < 1) {
      skipped.push(`${f.name}: voxel x${v.x} y${v.y} z${v.z} is not a 1-based index`);
      return;
    }
    if (!axis || !grid) {
      try {
        grid = ppmGridOf(coord);
        axis = coord;
      } catch (e: unknown) {
        skipped.push(`${f.name}: ${reason(e)}`);
        return;
      }
    } else if (!sameAxis(axis, coord)) {
      skipped.push(`${f.name}: ppm axis differs from ${axis.voxelName}`);
      return;
    }
    const key = `${v.x},${v.y},${v.z}`;
    const clash = placed.get(key);
    if (clash) {
      // Overwriting would leave both files in the count while only one is
      // drawn, and nothing in the viewer could say which.
      skipped.push(`${f.name}: voxel x${v.x} y${v.y} z${v.z} already loaded from ${clash.file}`);
      return;
    }
    placed.set(key, { ...v, coord, file: f.name });
  };

  for (const f of files) {
    seen++;
    try {
      place(f, await f.text());
    } catch (e: unknown) {
      skipped.push(`${f.name}: ${reason(e)}`);
    }
  }
  // An archive entry named like a file read before it is the same voxel kept twice.
  const names = new Set(files.map((f) => f.name));
  const archived: LcmodelStudyLoad["archives"] = [];
  const broken: string[] = [];
  for (const archive of archives) {
    const entry = { name: archive.name, coords: 0, duplicates: 0 };
    archived.push(entry);
    const own: string[] = [];
    let failed = false;
    try {
      for await (const f of archive.entries()) {
        if (names.has(f.name)) {
          entry.duplicates++;
          continue;
        }
        // An entry that cannot be read breaks the archive, not just itself.
        const text = await f.text();
        own.push(f.name);
        seen++;
        entry.coords++;
        place(f, text);
      }
    } catch (e: unknown) {
      failed = true;
      broken.push(`${archive.name}: ${reason(e)}; ${entry.coords} .coord read from it before that`);
    }
    if (!failed && entry.coords + entry.duplicates === 0) notes.push(`${archive.name}: no .coord entries`);
    for (const n of own) names.add(n);
  }
  notes.push(...broken);

  if (!axis || !grid || placed.size === 0) {
    throw new Error(
      [`lcmodel: no usable .coord files (${seen} seen, ${skipped.length} skipped)`, ...broken].join("; "),
    );
  }

  const voxels = [...placed.values()];
  const { geometry, placement } = await placeGrid(parameters, voxels, templates, notes);
  const [X, Y, Z] = geometry.dims;
  const T = grid.length;
  const aff = placement?.affine ?? centredAffine(geometry.dims, geometry.voxelMm ?? [1, 1, 1]);

  const cubes = new Map<string, SpectraCube>();
  for (const series of SERIES) {
    const pick = curvePicker(series);
    // Everything starts empty. A voxel LCModel never fitted and a bin PPMGAP
    // excised then both read as a gap in the plot, rather than as a flat zero
    // line indistinguishable from a fitted voxel with no signal.
    const buf = new Float32Array(X * Y * Z * T * 2).fill(NaN);
    for (const p of voxels) {
      const vox = ((p.z - 1) * Y + (p.y - 1)) * X + (p.x - 1);
      const curve = pick(p.coord);
      for (let k = 0; k < grid.bins.length; k++) {
        const at = (vox * T + grid.bins[k]) * 2;
        buf[at] = curve[k];
        buf[at + 1] = 0; // real-valued curves: the imaginary half is a true zero
      }
    }
    cubes.set(series, {
      ...spectralAxisOf(grid, axis.footer),
      name: series,
      shape: [X, Y, Z, T],
      voxelToRasMm: aff,
      rasMmToVoxel: invertAffine4(aff),
      file: new File([buf.buffer], `${name}_${series}.f32`),
      dataOffset: 0,
    });
  }

  // Total signal per voxel, purely so the fitted grid is visible and clickable.
  // Part1 produces no metabolite maps and this is not one.
  const total = new Float32Array(X * Y * Z);
  for (const p of voxels) {
    let acc = 0;
    for (let t = 0; t < p.coord.ny; t++) acc += Math.abs(p.coord.data[t]);
    total[((p.z - 1) * Y + (p.y - 1)) * X + (p.x - 1)] = acc;
  }
  const baseName = `${name}_signal`;
  return {
    cubes,
    baseImage: float32NiftiFile(total, geometry.dims, aff, baseName),
    baseName,
    geometry,
    files: seen,
    archives: archived,
    voxels: voxels.length,
    skipped,
    notes,
    quality: new Map(
      voxels.map((p) => [
        ((p.z - 1) * Y + (p.y - 1)) * X + (p.x - 1),
        { concentrations: p.coord.concentrations, ...coordQuality(p.coord.misc) },
      ]),
    ),
  };
}

interface PlacedVoxel {
  x: number;
  y: number;
  z: number;
  coord: LcmodelCoord;
  file: string;
}

/** The uniform ppm grid a .coord's values are a subset of. */
interface PpmGrid {
  /** ppm of bin 0. */
  start: number;
  /** ppm per bin; the axis descends, so this is positive. */
  step: number;
  /** Bins from `start` down to the end of the fitted range. */
  length: number;
  /** Grid bin of each of the file's NY values, in file order. */
  bins: Int32Array;
}

/**
 * Rebuild the uniform grid the file's ppm values came from.
 *
 * LCModel writes an evenly spaced axis over PPMST..PPMEND minus whatever
 * PPMGAP excises, so consecutive values differ by one bin everywhere except
 * across a gap and the step has to be read from a neighbouring pair rather
 * than from the two ends.
 *
 * Throws when the values are not one uniform grid with holes: every other
 * consumer treats a cube's ppm axis as affine, so a file that cannot be
 * expressed that way is refused rather than approximated.
 */
function ppmGridOf(coord: LcmodelCoord): PpmGrid {
  const ny = coord.ny;
  if (ny < 2) throw new Error("lcmodel: a ppm axis needs at least two points");
  // The smallest spacing, since a gap may already open after the first value.
  let step = Infinity;
  for (let k = 1; k < ny; k++) {
    const d = Math.abs(coord.ppm[k - 1] - coord.ppm[k]);
    if (d > 0 && d < step) step = d;
  }
  if (!Number.isFinite(step)) throw new Error("lcmodel: the ppm axis repeats its first value");

  const start = coord.footer.ppmStart ?? coord.ppm[0];
  const end = coord.footer.ppmEnd ?? coord.ppm[ny - 1];
  const length = Math.round((start - end) / step) + 1;
  if (length < ny || length > MAX_GRID_BINS) {
    throw new Error(`lcmodel: ${ny} ppm values do not fit a ${length}-bin ${start}..${end} ppm grid`);
  }

  const bins = new Int32Array(ny);
  let prev = -1;
  for (let k = 0; k < ny; k++) {
    const bin = Math.round((start - coord.ppm[k]) / step);
    if (Math.abs(start - bin * step - coord.ppm[k]) > step / 4) {
      throw new Error(`lcmodel: ppm value ${coord.ppm[k]} is off the ${step.toPrecision(4)} ppm grid`);
    }
    if (bin <= prev || bin >= length) {
      throw new Error(`lcmodel: ppm value ${coord.ppm[k]} is outside the fitted range`);
    }
    bins[k] = bin;
    prev = bin;
  }

  // The grid spans step*length ppm, i.e. that times HZPPPM in Hz, which cannot
  // exceed the bandwidth the FID was acquired at. If it does, the step is not
  // one bin and every placement above is wrong.
  const mhz = coord.footer.spectrometerFrequencyMhz;
  const dwell = coord.footer.acquisitionDwellS;
  if (mhz && dwell && dwell > 0) {
    const spanHz = step * length * mhz;
    const acquiredHz = 1 / dwell;
    if (spanHz > acquiredHz * 1.01) {
      throw new Error(
        `lcmodel: the ppm axis spans ${spanHz.toFixed(0)} Hz, wider than the ` +
          `${acquiredHz.toFixed(0)} Hz it was acquired at`,
      );
    }
  }
  return { start, step, length, bins };
}

/**
 * The grid of the voxels and where it sits: the matrix and voxel size Parameters.mat
 * declares, placed by the grid template of that matrix; without a usable Parameters.mat,
 * the first grid template that holds every fitted voxel gives all of it; without one, the
 * index grid.
 */
async function placeGrid(
  parameters: File | null,
  voxels: PlacedVoxel[],
  templates: File[][],
  notes: string[],
): Promise<{ geometry: LcmodelGeometry; placement: { affine: Float64Array; file: string } | null }> {
  // LCModel indexes voxels from 1, so the index grid runs 1..max on each axis
  // and a voxel lands at index-1.
  const extent: [number, number, number] = [0, 0, 0];
  for (const p of voxels) {
    extent[0] = Math.max(extent[0], p.x);
    extent[1] = Math.max(extent[1], p.y);
    extent[2] = Math.max(extent[2], p.z);
  }
  const resolved = await resolveGeometry(parameters, extent);
  if ("declared" in resolved) {
    const geometry = resolved.declared;
    const placement = await placeOnTemplate(geometry.dims, true, templates, notes);
    geometry.placedBy = placement?.file ?? null;
    return { geometry, placement };
  }
  const placement = await placeOnTemplate(extent, false, templates, notes);
  if (placement) {
    notes.push(`placed by ${placement.file}; ${resolved.why}, matrix from the template`);
    const geometry: LcmodelGeometry = {
      dims: placement.dims,
      voxelMm: voxelSizesMm(placement.affine),
      source: placement.file,
      placedBy: placement.file,
    };
    return { geometry, placement };
  }
  notes.push(`${resolved.why}: grid taken from the voxel indices, voxel size unknown`);
  return { geometry: { dims: extent, voxelMm: null, source: "voxel indices", placedBy: null }, placement: null };
}

/**
 * The first grid template for the voxels. The groups are tried in turn; within one:
 * csi_template, then its variants (csi_template_zf), then mask and its variants; NIfTI
 * before MINC. Part1 writes the .coord x/y/z in the template's own voxel order, so its
 * affine places them where the maps are.
 *
 * A matrix Parameters.mat declares (`declared`) must be the template's. Without one, a
 * template whose matrix holds every fitted index is taken: the indices alone say nothing
 * about the matrix, but they are the template's voxels.
 */
async function placeOnTemplate(
  dims: [number, number, number],
  declared: boolean,
  groups: File[][],
  notes: string[],
): Promise<{ affine: Float64Array; dims: [number, number, number]; file: string } | null> {
  if (groups.every((g) => g.length === 0)) return null;
  // Any other file on the run's grid (LCModel's spectral maps) comes after every template.
  const order = ["csi_template", "csi_template*", "mask", "mask*", "other"];
  const rank = (f: File) => {
    const stem = f.name.replace(/\.(nii|nii\.gz|mnc)$/, "");
    const kind = order.includes(stem)
      ? stem
      : stem.startsWith("csi_template")
        ? "csi_template*"
        : stem.startsWith("mask")
          ? "mask*"
          : "other";
    return order.indexOf(kind) * 2 + (f.name.endsWith(".mnc") ? 1 : 0);
  };
  const ordered = groups.flatMap((g) => [...g].sort((a, b) => rank(a) - rank(b)));
  for (const file of ordered) {
    let grid: { affine: Float64Array; dims: [number, number, number] } | null;
    try {
      grid = await templateGrid(file);
    } catch (e: unknown) {
      notes.push(`${file.name}: ${reason(e)}`);
      continue;
    }
    if (!grid || !grid.dims.every((d, i) => (declared ? d === dims[i] : d >= dims[i]))) continue;
    if (!grid.affine.every(Number.isFinite) || !invertAffine4(grid.affine)) {
      notes.push(`${file.name}: its affine is not invertible`);
      continue;
    }
    return { affine: grid.affine, dims: grid.dims, file: file.name };
  }
  const minc = ordered.some((f) => f.name.endsWith(".mnc")) && !__MINC__ ? " (MINC templates need the MINC build)" : "";
  notes.push(
    declared
      ? `no grid template on the ${dims.join("x")} grid${minc}: the volume is centred on the origin, ` +
          "so maps and anatomy do not line up with it"
      : `no grid template holds voxel x${dims[0]} y${dims[1]} z${dims[2]}${minc}`,
  );
  return null;
}

/** A template's grid; null for MINC outside the MINC build. */
async function templateGrid(file: File): Promise<{ affine: Float64Array; dims: [number, number, number] } | null> {
  if (!file.name.endsWith(".mnc")) return readNiftiGrid(file);
  return __MINC__ ? niftiGrid(await readNiftiBuffer(await mincToNifti(file))) : null;
}

/**
 * The grid Parameters.mat declares, or why there is none.
 *
 * Part1 writes the acquisition matrix and field of view into Parameters.mat, so
 * that is where the geometry comes from. Without it the study holds no voxel
 * size but in a grid template, and the fallback is an index grid that says so: a
 * plausible whole-head field of view over the largest fitted index would render
 * voxels of a size the user has nothing in the study to check against.
 */
async function resolveGeometry(
  parameters: File | null,
  extent: [number, number, number],
): Promise<{ declared: LcmodelGeometry } | { why: string }> {
  if (!parameters) return { why: "no Parameters.mat" };
  let declared: LcmodelGeometry | null;
  try {
    declared = await readCsiGeometry(parameters);
  } catch (e: unknown) {
    return { why: `${parameters.name}: ${reason(e)}` };
  }
  if (!declared) return { why: `${parameters.name}: no Par.CSI matrix and field of view` };
  if (extent.some((e, i) => e > declared.dims[i])) {
    return {
      why:
        `${parameters.name} declares a ${declared.dims.join("x")} grid but a .coord ` +
        `names voxel x${extent[0]} y${extent[1]} z${extent[2]}`,
    };
  }
  return { declared };
}

/** Matrix and field of view from `Par.CSI`. x is the readout direction, in the
 *  order Part1 indexes its own output. */
async function readCsiGeometry(file: File): Promise<LcmodelGeometry | null> {
  const vars = await readMatFile(file);
  const csi = (field: string) => matScalar(vars, `Par.CSI.${field}`);
  const counts = [csi("nFreqEnc"), csi("nPhasEnc"), csi("nPartEnc")];
  const fov = [csi("FoV_Read"), csi("FoV_Phase"), csi("FoV_Partition")];
  const dims: [number, number, number] = [0, 0, 0];
  const voxelMm: [number, number, number] = [0, 0, 0];
  for (let i = 0; i < 3; i++) {
    const count = counts[i];
    const extent = fov[i];
    if (count === null || !Number.isInteger(count) || count < 1) return null;
    if (extent === null || !(extent > 0)) return null;
    dims[i] = count;
    voxelMm[i] = extent / count;
  }
  return { dims, voxelMm, source: file.name, placedBy: null };
}

function curvePicker(series: SeriesName): (c: LcmodelCoord) => Float64Array {
  switch (series) {
    case "Spectra":
      return (c) => c.data;
    case "Fits":
      return (c) => c.fit;
    case "Baselines":
      return (c) => c.baseline;
  }
}

/** Two voxels share an axis when every ppm value matches. A study's .coord
 *  files come off one control file, so any difference - a different length, a
 *  different range, a differently placed PPMGAP - means their curves cannot go
 *  into the same cube. */
function sameAxis(a: LcmodelCoord, b: LcmodelCoord): boolean {
  if (a.ny !== b.ny) return false;
  for (let k = 0; k < a.ny; k++) {
    if (Math.abs(a.ppm[k] - b.ppm[k]) > 1e-6) return false;
  }
  return true;
}

/**
 * The cube fields that describe the spectral axis, chosen so ppmAxis()
 * reproduces the grid the .coord's values sit on.
 *
 * HZPPPM is the real spectrometer frequency, so the width below is the real
 * bandwidth of the reconstructed range. DELTAT is deliberately not carried as
 * the grid's dwell time: it belongs to the acquisition, and LCModel fits a
 * zero-filled slice of that spectrum, so the two disagree by design.
 */
function spectralAxisOf(
  grid: PpmGrid,
  footer: CoordFooter,
): Pick<
  SpectraCube,
  | "grid"
  | "spectrometerFrequencyMhz"
  | "referencePpm"
  | "spectralWidthHz"
  | "isTimeDomain"
  | "ppmIncreasesWithIndex"
  | "imagSign"
> {
  const T = grid.length;
  const mhz = footer.spectrometerFrequencyMhz ?? NOMINAL_F0_MHZ;
  const widthHz = grid.step * T * mhz;
  return {
    grid: {
      signal_length: T,
      dwelltime_ns: 1e9 / widthHz,
      interval_a: 0,
      interval_b: T,
    },
    spectrometerFrequencyMhz: mhz,
    // ppmAxis is ppm[k] = ref - (k - T/2)*step on a descending axis, so the
    // carrier that puts bin 0 back on the grid's first value is start minus
    // half a grid of steps.
    referencePpm: grid.start - (T >> 1) * grid.step,
    spectralWidthHz: widthHz,
    isTimeDomain: false,
    ppmIncreasesWithIndex: false,
    imagSign: 1,
  };
}

const reason = (e: unknown): string => (e instanceof Error ? e.message : String(e));
