// The window a map opens with. Ratio and B0 maps get the pipeline's fixed
// display windows, so the same tissue gets the same colours
// on every scan and at 3 T and 7 T. Uncertainty maps start at 0 and stop where
// the well-determined voxels end; any other map starts from its robust range.

import { isB0MapName } from "../ingest/b0Display";
import { inferVariant, type MapUnits } from "../ingest/map";
import { choNaaRatio, stripDicomTwin, stripFitter } from "../ingest/variants";

/** Window top of each X/tCr ratio map. */
export const RATIO_WINDOW_TOP: Readonly<Record<string, number>> = {
  Asp: 0.76,
  "GABA+": 1.1,
  GSH: 0.67,
  Gln: 0.49,
  Glu: 2.4,
  Glx: 2.9,
  NAA: 2.9,
  NAAG: 0.7,
  Tau: 0.49,
  mIns: 1.5,
  tCho: 0.68,
  tCr: 2.0,
  tNAA: 3.6,
};

/** The tCho/tNAA window and the median it expects. The top sits far above
 *  twice that median. */
export const CHO_NAA_WINDOW = { top: 1.0, expected: 0.19 };

/** Half-width in Hz of the B0 map window centred on 0 Hz, per field strength in T. */
export const B0_WINDOW_HALF_WIDTH_HZ: readonly [number, number][] = [
  [3, 60],
  [7, 80],
];

/** A field strength this close to a table entry uses it (2.89 T is 3 T). */
const FIELD_MATCH_T = 0.5;

/** Units a ratio map is stored in: the ratio, percent (DICOM), thousandths (NIfTI). */
const RATIO_SCALES = [1, 100, 1000];

/** The units the pipeline stores a ratio map in, per format; a recorded map is read as plain ratios. */
export const RATIO_SCALE_OF: Partial<Record<MapUnits, number>> = { dicom: 100, nifti: 1000, recorded: 1 };

/** A median further than this factor from the expected one at the format's units
 *  says the map is in other units (another producer or build). */
const RATIO_SCALE_DOUBT = 5;

/** The metabolite of an X/tCr ratio map name ("tNAA/tCr_walrus", "NAA_tCr_walrus"), else null. */
export function ratioMetabolite(name: string): string | null {
  const m = stripFitter(stripDicomTwin(name)).match(/(?:^|[_/])([A-Za-z0-9+]+)[/_]tCr(?:_|$)/);
  return m ? m[1] : null;
}

/** The window top and the expected median of ratio map `name`, as plain ratios. */
function ratioWindow(name: string): { top: number; expected: number } | null {
  if (choNaaRatio(name)) return CHO_NAA_WINDOW;
  const met = ratioMetabolite(name);
  const top = met === null ? undefined : RATIO_WINDOW_TOP[met];
  return top === undefined ? null : { top, expected: top / 2 };
}

/**
 * The units ratio map `name` is stored in, as stored values per ratio: its format's
 * units (`source`) unless its `median` (of the non-zero voxels) sits far from the
 * expected one there; then the units closest to the median. Null for a map that is
 * not a ratio with an expected median, or without a median unless recorded.
 */
export function ratioMapScale(name: string, median: number | null, source?: MapUnits): number | null {
  const ratio = ratioWindow(stripFitter(stripDicomTwin(name)));
  if (ratio !== null && source === "recorded") return 1;
  if (ratio === null || median === null || !(median > 0)) return null;
  const off = (s: number) => Math.abs(Math.log(median / (s * ratio.expected)));
  const given = source === undefined ? undefined : RATIO_SCALE_OF[source];
  return given !== undefined && off(given) <= Math.log(RATIO_SCALE_DOUBT)
    ? given
    : RATIO_SCALES.reduce((a, b) => (off(b) < off(a) ? b : a));
}

/**
 * The fixed window of map `name`, in the units it is stored in, or null for a map
 * without one. A ratio map takes its units from `ratioMapScale`. `fieldT` picks
 * the B0 window.
 */
export function fixedMapWindow(
  name: string,
  median: number | null,
  fieldT: number | null,
  source?: MapUnits,
): [number, number] | null {
  const n = stripFitter(stripDicomTwin(name));
  if (isB0MapName(n)) {
    if (fieldT === null) return null;
    const entry = B0_WINDOW_HALF_WIDTH_HZ.find(([t]) => Math.abs(fieldT - t) < FIELD_MATCH_T);
    return entry ? [-entry[1], entry[1]] : null;
  }
  const scale = ratioMapScale(n, median, source);
  const ratio = ratioWindow(n);
  return scale === null || ratio === null ? null : [0, ratio.top * scale];
}

/** An uncertainty map's window stops at this many times its median: far more
 *  than 2 % of its voxels (edge and failed fits) can sit orders above the brain. */
export const UNCERTAINTY_WINDOW_MEDIANS = 3;

/** The window map `name` opens with, from its robust range and median. */
export function autoMapWindow(
  name: string,
  robust: [number, number],
  median: number | null,
  fieldT: number | null,
  source?: MapUnits,
): [number, number] {
  const variant = inferVariant(name);
  if (variant === "sd" || variant === "crlb") {
    const top = median !== null && median > 0 ? Math.min(robust[1], UNCERTAINTY_WINDOW_MEDIANS * median) : 0;
    return top > 0 ? [0, top] : robust;
  }
  return fixedMapWindow(name, median, fieldT, source) ?? robust;
}
