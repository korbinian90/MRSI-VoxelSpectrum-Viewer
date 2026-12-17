// Part2's LCModel spectral maps (SpecMap_LCM*) take the header of the run's
// maps/Orig, but Part2 versions before the fix wrote their voxels mirrored in x
// and y against it. The header is the same either way, so the viewer checks the
// data: the NAA fitted in each voxel against the run's NAA map, unchanged and
// mirrored. It only warns; it never flips the spectra.

import type { ClassifiedFile, ClassifiedStudy } from "./classify";
import { parseNifti1Header, readNiftiBuffer, scalarValues, spatialDims } from "./nifti";
import { ppmAxis, voxelSpectrum, type SpectraCube } from "./spectra";

const LCM_FIT = /^SpecMap_LCMFit\.nii(\.gz)?$/;
const LCM_BASELINE = /^SpecMap_LCMBaseline\.nii(\.gz)?$/;
const NAA_MAP = /^NAA(\+NAAG)?_amp_map\.nii(\.gz)?$/;
/** The NAA band the fitted area is taken over, ppm. */
const NAA_BAND: [number, number] = [1.95, 2.08];
/** Voxels compared at most; more are subsampled evenly. */
const MAX_VOXELS = 2000;
/** Fewer voxels than this tell nothing. */
const MIN_VOXELS = 20;
/** How much better one orientation must correlate to count as the answer. */
const MARGIN = 0.1;

const FIX_HINT =
  "Load the run's spectra/CoordFiles folder, unzipped or as .zip / .tar.gz, to place the spectra by their .coord files.";

const pathOf = (f: File) => f.webkitRelativePath || f.name;

/** True when a run's provenance.json names a Part2 build with the container's
 *  patches, which carry the mirror fix. */
export function part2Fixed(provenanceText: string): boolean {
  try {
    const sw = JSON.parse(provenanceText)?.software;
    const ref = sw?.image_build_refs?.Part2 ?? sw?.component_heads?.Part2;
    return typeof ref === "string" && ref.includes("part2_patches:");
  } catch {
    return false;
  }
}

export interface MirrorScore {
  /** Pearson r of the NAA map with the fitted NAA area at the same voxel. */
  unchanged: number;
  /** The same with the area at the voxel mirrored in x and y. */
  mirrored: number;
  voxels: number;
}

function pearson(a: number[], b: number[]): number {
  const n = a.length;
  const ma = a.reduce((s, v) => s + v, 0) / n;
  const mb = b.reduce((s, v) => s + v, 0) / n;
  let sab = 0,
    saa = 0,
    sbb = 0;
  for (let i = 0; i < n; i++) {
    sab += (a[i] - ma) * (b[i] - mb);
    saa += (a[i] - ma) ** 2;
    sbb += (b[i] - mb) ** 2;
  }
  return saa > 0 && sbb > 0 ? sab / Math.sqrt(saa * sbb) : NaN;
}

/** Correlate `naa` (X*Y*Z, x fastest, on the cube's voxels) with the NAA area
 *  of `fit` minus `baseline`, unchanged and mirrored in x and y. Null when the
 *  grids differ or too few voxels carry NAA. */
export async function mirrorScore(
  fit: SpectraCube,
  baseline: SpectraCube | undefined,
  naa: Float32Array,
  dims: [number, number, number],
): Promise<MirrorScore | null> {
  const [X, Y, Z] = fit.shape;
  if (dims[0] !== X || dims[1] !== Y || dims[2] !== Z) return null;
  if (baseline && baseline.shape.some((d, i) => d !== fit.shape[i])) return null;
  const ppm = ppmAxis(fit);
  const band: number[] = [];
  for (let t = 0; t < ppm.length; t++) if (ppm[t] >= NAA_BAND[0] && ppm[t] <= NAA_BAND[1]) band.push(t);
  if (band.length === 0) return null;
  const area = async (x: number, y: number, z: number) => {
    const f = (await voxelSpectrum(fit, x, y, z)).real;
    const b = baseline ? (await voxelSpectrum(baseline, x, y, z)).real : null;
    let a = 0;
    for (const t of band) if (Number.isFinite(f[t])) a += f[t] - (b && Number.isFinite(b[t]) ? b[t] : 0);
    return a;
  };
  const candidates: number[] = [];
  for (let i = 0; i < naa.length; i++) if (naa[i] > 0 && Number.isFinite(naa[i])) candidates.push(i);
  if (candidates.length < MIN_VOXELS) return null;
  const step = Math.ceil(candidates.length / MAX_VOXELS);
  const ref: number[] = [];
  const same: number[] = [];
  const mirrored: number[] = [];
  for (let c = 0; c < candidates.length; c += step) {
    const i = candidates[c];
    const x = i % X;
    const y = Math.floor(i / X) % Y;
    const z = Math.floor(i / (X * Y));
    ref.push(naa[i]);
    same.push(await area(x, y, z));
    mirrored.push(await area(X - 1 - x, Y - 1 - y, z));
  }
  const unchanged = pearson(ref, same);
  const mir = pearson(ref, mirrored);
  if (!Number.isFinite(unchanged) || !Number.isFinite(mir)) return null;
  return { unchanged, mirrored: mir, voxels: ref.length };
}

/** The warning for one run's spectral maps given its score, or null when they
 *  sit on the NAA map's voxels. */
export function mirrorWarning(score: MirrorScore | null): string | null {
  const r = (s: MirrorScore) =>
    `r with the NAA map ${s.unchanged.toFixed(2)} unchanged, ${s.mirrored.toFixed(2)} mirrored`;
  if (score && score.unchanged - score.mirrored > MARGIN) return null;
  if (score && score.mirrored - score.unchanged > MARGIN) {
    return (
      `Part2's LCModel spectral maps look mirrored in x and y (${r(score)}), ` +
      `as Part2 versions before the fix wrote them. ${FIX_HINT}`
    );
  }
  const why = score ? `the NAA map does not tell (${r(score)})` : "no NAA map on their grid to check against";
  return `Part2's LCModel spectral maps may be mirrored in x and y, as Part2 versions before the fix wrote them; ${why}. ${FIX_HINT}`;
}

/** The run folder a run file sits in: the path up to its maps/ folder. */
function runRoot(path: string): string | null {
  const at = path.lastIndexOf("maps/");
  return at < 0 ? null : path.slice(0, at);
}

async function naaMapOf(
  g: ClassifiedStudy,
  root: string,
): Promise<{ values: Float32Array; dims: [number, number, number] } | null> {
  const files: ClassifiedFile[] = [...g.maps.values()].flat().filter((cf) => {
    const p = pathOf(cf.file);
    return p.startsWith(`${root}maps/Orig`) && NAA_MAP.test(cf.file.name);
  });
  // maps/Orig (LCModel's own) before Part1's maps/Orig_<fitter>, NAA before NAA+NAAG.
  files.sort(
    (a, b) =>
      Number(!pathOf(a.file).startsWith(`${root}maps/Orig/`)) -
        Number(!pathOf(b.file).startsWith(`${root}maps/Orig/`)) || a.file.name.length - b.file.name.length,
  );
  for (const cf of files) {
    const buf = await readNiftiBuffer(cf.file);
    const h = parseNifti1Header(buf);
    const dims = spatialDims(h);
    const values = scalarValues(buf, h, dims[0] * dims[1] * dims[2]);
    if (values) return { values, dims };
  }
  return null;
}

/** Warnings for the runs of `g` whose LCModel spectra come from Part2's
 *  spectral maps (`cubes`, the first repetition), one per run that is not
 *  known to be fixed and does not check out against its NAA map. */
export async function specmapMirrorWarnings(g: ClassifiedStudy, cubes: Map<string, SpectraCube>): Promise<string[]> {
  const series = [...g.spectra];
  const keyOf = (re: RegExp, root: string) =>
    series.find(([, files]) => files.some((cf) => re.test(cf.file.name) && runRoot(pathOf(cf.file)) === root))?.[0];
  const roots = new Set<string>();
  for (const [, files] of series)
    for (const cf of files) {
      const root = LCM_FIT.test(cf.file.name) ? runRoot(pathOf(cf.file)) : null;
      if (root !== null) roots.add(root);
    }
  const out: string[] = [];
  for (const root of roots) {
    const fitKey = keyOf(LCM_FIT, root);
    const fit = fitKey ? cubes.get(fitKey) : undefined;
    if (!fit) continue;
    const prov = (g.runProvenance ?? []).find((cf) => pathOf(cf.file) === `${root}provenance.json`);
    if (prov && part2Fixed(await prov.file.text())) continue;
    const baseKey = keyOf(LCM_BASELINE, root);
    const naa = await naaMapOf(g, root);
    const score = naa ? await mirrorScore(fit, baseKey ? cubes.get(baseKey) : undefined, naa.values, naa.dims) : null;
    const w = mirrorWarning(score);
    if (w) out.push(roots.size > 1 && root ? `${root.replace(/\/$/, "")}: ${w}` : w);
  }
  return out;
}
