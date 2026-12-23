// The quality values of one voxel, side by side: per metabolite its amplitude,
// water-referenced concentrations, ratio to total creatine, CRLB and SD, and the voxel's SNR and linewidth.
// They come from the maps of one source, or from the voxel's LCModel table in a
// study made of .coord files.

import { applyAffine, nearestVoxel, type Vec3 } from "../ingest/affine";
import type { FieldMap } from "../ingest/b0Display";
import type { LcmodelStudyLoad, LcmodelVoxelQuality } from "../ingest/lcmodelStudy";
import { inferVariant, type MapUnits, UNCERTAINTY_UNDEFINED_PERCENT } from "../ingest/map";
import { pickedCubeVoxel, type Pick } from "../ingest/seriesVoxel";
import type { GridGeometry } from "../ingest/spectra";
import { DICOM_TWIN, isMeasuredMap, stripDicomTwin } from "../ingest/variants";
import { RATIO_SCALE_OF, ratioMapScale } from "./mapWindow";
import type { MapSource } from "./mapSources";
import { frameStats } from "./overlayWindow";
import { CONCENTRATION_UNITS, concentrationUnit, stripConcentrationLabel } from "../ingest/waterScaling";

/** `iu` and `mM` are the water-referenced concentrations (waterScaling.ts). */
export type QcQuantity = "amp" | "iu" | "mM" | "ratio" | "crlb" | "sd";
export const QC_QUANTITIES: readonly QcQuantity[] = ["amp", "iu", "mM", "ratio", "crlb", "sd"];

/** The maps of one metabolite, by quantity. */
export interface QcMetabolite {
  met: string;
  maps: Partial<Record<QcQuantity, string>>;
}

/** The quality maps of one source. */
export interface QcMapSet {
  metabolites: QcMetabolite[];
  snr: string | null;
  linewidth: string | null;
}

const SNR_LABEL = /(?:^|_)(?:snr|s\/n)(?:_|$)/i;
const LINEWIDTH_LABEL = /(?:^|_)(?:fwhm|linewidth|lw)(?:_|$)/i;
const UNCERTAINTY_SUFFIX = /_(?:crlb|sd)$/i;
const RATIO_SUFFIX = /[_/]tCr$/;

/**
 * The quality maps among a source's maps, from their names and their labels as
 * the map picker shows them (see pickerEntries): the metabolite is the label
 * without its CRLB, SD or tCr part, so "NAA", "NAA_CRLB" and "NAA/tCr" pair up
 * whatever the producer called the files. Measured maps and the tCho/tNAA ratio
 * are left out; a DICOM twin counts only without its NIfTI map.
 */
export function qcMapSet(entries: readonly { name: string; label: string }[]): QcMapSet {
  const labels = new Set(entries.map((e) => e.label));
  const byMet = new Map<string, QcMetabolite>();
  let snr: string | null = null;
  let linewidth: string | null = null;
  for (const { name, label } of entries) {
    if (isMeasuredMap(name)) continue;
    if (label.endsWith(DICOM_TWIN) && labels.has(stripDicomTwin(label))) continue;
    const l = stripDicomTwin(label);
    if (SNR_LABEL.test(l)) {
      snr ??= name;
      continue;
    }
    if (LINEWIDTH_LABEL.test(l)) {
      linewidth ??= name;
      continue;
    }
    const variant = inferVariant(name);
    if (variant === "tNAA") continue;
    const conc = concentrationUnit(name);
    const quantity: QcQuantity = conc
      ? conc.kind
      : variant === "crlb"
        ? "crlb"
        : variant === "sd"
          ? "sd"
          : variant === "tCr"
            ? "ratio"
            : "amp";
    const met = stripConcentrationLabel(l).replace(UNCERTAINTY_SUFFIX, "").replace(RATIO_SUFFIX, "");
    if (!met) continue;
    const row = byMet.get(met) ?? { met, maps: {} };
    row.maps[quantity] ??= name;
    byMet.set(met, row);
  }
  const metabolites = [...byMet.values()].sort((a, b) => a.met.localeCompare(b.met));
  return { metabolites, snr, linewidth };
}

/** Whether a set holds anything to show. */
export function hasQcMaps(set: QcMapSet): boolean {
  return set.metabolites.length > 0 || set.snr !== null || set.linewidth !== null;
}

/** The source whose quality maps go with the overlay: the shown one, or for an
 *  image from the spectra the first source of maps. */
export function qcSource(shown: string | null, sources: readonly MapSource[]): MapSource | null {
  return sources.find((s) => s.key === shown) ?? sources[0] ?? null;
}

/** A map read for the table, with what sets its units. */
export interface QcMapRead {
  field: FieldMap;
  source: MapUnits;
  /** The unit of a map with recorded units, when it has one to show. */
  unit?: string;
  /** The map comes from a Part1 run's map folder. */
  byFolder: boolean;
}

/**
 * The value map `map` stores at world `mm`, at the voxel nearest to it; null
 * outside the map and where it holds no value: NaN (an undefined uncertainty,
 * see maskUndefined) or the zero the pipeline writes outside the fitted voxels.
 */
export function storedValueAt(map: FieldMap, mm: Vec3): number | null {
  if (!map.rasMmToVoxel) return null;
  const at = nearestVoxel(applyAffine(map.rasMmToVoxel, mm), map.dims);
  if (!at) return null;
  const [x, y, z] = at;
  const v = map.hz[(z * map.dims[1] + y) * map.dims[0] + x];
  return Number.isFinite(v) && v !== 0 ? v : null;
}

/** A value in the units it is shown in. */
export interface QcValue {
  value: number;
  unit: string;
  /** Over a region: the sample SD around `value`, the mean (NaN for one voxel). */
  sd?: number;
}

/**
 * How a stored value of map `name` reads: shown = stored / `per`, in `unit`.
 * CRLB and SD maps are in percent in a Part1 run and in LCModel's MINC maps, and
 * in the unit of the run's record where there is one. Without a record
 * the pipeline's own uncertainty maps stay as stored, without a unit: on a
 * phantom their values barely follow the amplitude, as an absolute SD would,
 * and nothing in the files names their units. A ratio takes its units as the
 * map window does (ratioMapScale).
 */
export function qcUnit(
  quantity: QcQuantity | "snr" | "linewidth",
  name: string,
  read: QcMapRead,
): { per: number; unit: string } {
  const { source, byFolder } = read;
  switch (quantity) {
    case "crlb":
    case "sd":
      if (source === "recorded") return { per: 1, unit: read.unit ?? "" };
      return { per: 1, unit: byFolder || source === "minc" ? "%" : "" };
    case "ratio": {
      const median = frameStats(read.field.hz, 0, read.field.hz.length).median;
      const given = byFolder ? undefined : source;
      const per = ratioMapScale(name, median, given) ?? (given === undefined ? 1 : (RATIO_SCALE_OF[given] ?? 1));
      return { per, unit: "" };
    }
    case "iu":
    case "mM":
      return { per: 1, unit: CONCENTRATION_UNITS[quantity].unit };
    case "linewidth":
      return { per: 1, unit: read.unit ?? (/hz/i.test(name) ? "Hz" : /ppm/i.test(name) ? "ppm" : "") };
    default:
      return { per: 1, unit: read.unit ?? "" };
  }
}

/** One metabolite's row; null where its map holds no value or it has no map. */
export interface QcRow {
  met: string;
  values: Record<QcQuantity, QcValue | null>;
  /** Over a region: the voxels the row averages. */
  n?: number;
}

export interface QcTable {
  rows: QcRow[];
  /** The quantities any row has a map or a value for, in table order. */
  columns: QcQuantity[];
  snr: QcValue | null;
  linewidth: QcValue | null;
  /** Column headings where they differ from the map defaults. */
  headings: Partial<Record<QcQuantity, string>>;
  /** Maps that could not be read, one line each. */
  errors: string[];
  /** Over a region: its voxels with a value, and those the thresholds keep. */
  region?: { kept: number; withData: number };
}

/** The heading of each column over maps. */
export const QC_HEADINGS: Record<QcQuantity, string> = {
  amp: "Amplitude",
  iu: "Water-scaled",
  mM: "Conc.",
  ratio: "/tCr",
  crlb: "CRLB",
  sd: "SD",
};

const emptyValues = (): Record<QcQuantity, QcValue | null> => ({
  amp: null,
  iu: null,
  mM: null,
  ratio: null,
  crlb: null,
  sd: null,
});

/** Reads each map once; a read that fails is tried again next time. */
export function cachedReader(read: (name: string) => Promise<QcMapRead>): (name: string) => Promise<QcMapRead> {
  const cache = new Map<string, Promise<QcMapRead>>();
  return (name) => {
    let p = cache.get(name);
    if (!p) {
      p = read(name);
      p.catch(() => cache.delete(name));
      cache.set(name, p);
    }
    return p;
  };
}

/** How many maps readQcTable reads for a set. */
export function qcMapCount(set: QcMapSet): number {
  return (
    set.metabolites.reduce((n, m) => n + Object.keys(m.maps).length, 0) + (set.snr ? 1 : 0) + (set.linewidth ? 1 : 0)
  );
}

/**
 * The table of `set` at world `mm`. Maps are read one after another, so a
 * converter that runs one job at a time is not flooded; `progress` hears of each.
 * Stops early, with what it has, once `alive` says the pick is no longer current.
 */
export async function readQcTable(
  set: QcMapSet,
  mm: Vec3,
  read: (name: string) => Promise<QcMapRead>,
  progress: (done: number, total: number) => void = () => {},
  alive: () => boolean = () => true,
): Promise<QcTable> {
  return (await readQcTables(set, [mm], read, progress, alive))[0];
}

/** The table of `set` at each world position of `at` (see readQcTable); each
 *  map is read once for all of them. */
export async function readQcTables(
  set: QcMapSet,
  at: readonly Vec3[],
  read: (name: string) => Promise<QcMapRead>,
  progress: (done: number, total: number) => void = () => {},
  alive: () => boolean = () => true,
): Promise<QcTable[]> {
  const errors: string[] = [];
  const total = qcMapCount(set);
  let done = 0;
  const none = (): (QcValue | null)[] => at.map(() => null);
  const valuesOf = async (quantity: QcQuantity | "snr" | "linewidth", name: string): Promise<(QcValue | null)[]> => {
    if (!alive()) return none();
    try {
      const r = await read(name);
      let units: { per: number; unit: string } | undefined;
      return at.map((mm) => {
        const stored = storedValueAt(r.field, mm);
        if (stored === null) return null;
        units ??= qcUnit(quantity, name, r);
        return { value: stored / units.per, unit: units.unit };
      });
    } catch (e: unknown) {
      errors.push(`${name}: ${e instanceof Error ? e.message : String(e)}`);
      return none();
    } finally {
      progress(++done, total);
    }
  };
  const rows: { met: string; values: Partial<Record<QcQuantity, (QcValue | null)[]>> }[] = [];
  for (const m of set.metabolites) {
    const values: Partial<Record<QcQuantity, (QcValue | null)[]>> = {};
    for (const q of QC_QUANTITIES) {
      const name = m.maps[q];
      if (name) values[q] = await valuesOf(q, name);
    }
    rows.push({ met: m.met, values });
  }
  const columns = QC_QUANTITIES.filter((q) => set.metabolites.some((m) => m.maps[q]));
  const snr = set.snr ? await valuesOf("snr", set.snr) : none();
  const linewidth = set.linewidth ? await valuesOf("linewidth", set.linewidth) : none();
  return at.map((_, i) => ({
    rows: rows.map(({ met, values }) => {
      const v = emptyValues();
      for (const q of QC_QUANTITIES) v[q] = values[q]?.[i] ?? null;
      return { met, values: v };
    }),
    columns,
    snr: snr[i],
    linewidth: linewidth[i],
    headings: {},
    errors,
  }));
}

/** The LCModel table of the voxel at 0-based `index` of the study's grid, null
 *  when LCModel fitted no voxel there. */
export function lcmodelVoxelQuality(load: LcmodelStudyLoad, index: Vec3): LcmodelVoxelQuality | null {
  const [X, Y] = load.geometry.dims;
  return load.quality.get((index[2] * Y + index[1]) * X + index[0]) ?? null;
}

/** The LCModel table of the voxel a pick shows, found as the spectrum panel
 *  finds it; null outside the grid or where LCModel fitted no voxel. */
export function lcmodelPickQuality(
  load: LcmodelStudyLoad,
  grid: GridGeometry | null,
  pick: Pick,
): LcmodelVoxelQuality | null {
  const cube = load.cubes.get("Spectra");
  const index = cube ? pickedCubeVoxel(grid, cube, pick).index : null;
  return index ? lcmodelVoxelQuality(load, index) : null;
}

/** The table of one voxel's LCModel output: concentration, /Cr and %SD per
 *  metabolite, FWHM and S/N. A %SD of 999 marks a metabolite it could not
 *  quantify and shows blank. */
export function lcmodelQcTable(q: LcmodelVoxelQuality): QcTable {
  const value = (v: number, unit = ""): QcValue | null => (Number.isFinite(v) ? { value: v, unit } : null);
  const rows = q.concentrations.map((c) => ({
    met: c.name,
    values: {
      ...emptyValues(),
      amp: value(c.conc),
      ratio: value(c.ratio),
      crlb: c.sdPercent >= UNCERTAINTY_UNDEFINED_PERCENT ? null : value(c.sdPercent, "%"),
    },
  }));
  return {
    rows,
    columns: ["amp", "ratio", "crlb"],
    snr: q.snr === null ? null : { value: q.snr, unit: "" },
    linewidth: q.fwhmPpm === null ? null : { value: q.fwhmPpm, unit: "ppm" },
    headings: { amp: "Conc.", ratio: "/Cr" },
    errors: [],
  };
}

/** The rows and columns readQcTable gives for a set (with region, those of
 *  the ROI table), without values: the table's room before its first read. */
export function qcTableShape(set: QcMapSet, region = false): QcTable {
  return blankQcTable({
    rows: set.metabolites.map((m) => ({ met: m.met, values: emptyValues() })),
    columns: QC_QUANTITIES.filter((q) => set.metabolites.some((m) => m.maps[q])),
    snr: null,
    linewidth: null,
    headings: {},
    errors: [],
    ...(region ? { region: { kept: 0, withData: 0 } } : {}),
  });
}

/** The table with every value taken out: its rows, columns and headings stay,
 *  so a voxel without values shows in the same room as one with them. */
export function blankQcTable(t: QcTable): QcTable {
  return {
    rows: t.rows.map((r) => ({ met: r.met, values: emptyValues(), ...(t.region ? { n: 0 } : {}) })),
    columns: [...t.columns],
    snr: null,
    linewidth: null,
    headings: { ...t.headings },
    errors: [],
    ...(t.region ? { region: { kept: 0, withData: 0 } } : {}),
  };
}

/** The unit every value of a column shares, for its heading; null when they
 *  differ or there is none, and each value then carries its own. */
export function columnUnit(table: QcTable, q: QcQuantity): string | null {
  const units = new Set(table.rows.flatMap((r) => (r.values[q] ? [r.values[q].unit] : [])));
  return units.size === 1 ? [...units][0] || null : null;
}
