// A study's spectroscopy series loaded into cubes: every repetition of each
// series (DICOM, NIfTI through loadDmi, Part1 spectral maps), or the curves of
// a Part1 / LCModel folder reassembled into Spectra / Fits / Baselines.

import type { AnatomicalVolume } from "./anatomical";
import { B0_REFERENCE } from "./b0Reference";
import { channelSeriesName, combineChannels } from "./channels";
import type { ClassifiedStudy } from "./classify";
import { coordArchive } from "./coordArchive";
import { loadDmi, type DmiSidecar } from "./dmi";
import { loadLcmodelStudy, type LcmodelStudyLoad } from "./lcmodelStudy";
import { loadNiftiMrs, parentGrid, readNiftiMrsHeader } from "./niftiMrs";
import { loadSpecMap } from "./part1Layout";
import { onRepetitions, repetitionFolder, splitRepetitions, studyRepetitions } from "./repetitions";
import { loadSpectraCube, type SpectraCube } from "./spectra";
import { readJson, spectralMetaFields, spectralMetaFrom } from "./spectralMeta";
import { fitterOf } from "./variants";

/** Every spectroscopy series of a scanner DICOM folder or a NIfTI bundle
 *  (schema Form A / Form B). A complex NIfTI cube (2H DMI) goes through
 *  loadDmi, which also yields a collapsed 3D base image; DICOM series go
 *  through loadSpectraCube. */
export async function loadSeriesCubes(g: ClassifiedStudy): Promise<{
  reps: Map<string, (SpectraCube | undefined)[]>;
  keys: (number | null)[];
  times: (number | null)[];
  warnings: string[];
  bases: (AnatomicalVolume | undefined)[];
}> {
  type Series = {
    name: string;
    cubes: SpectraCube[];
    keys: (number | null)[];
    times: (number | null)[];
    bases: (AnatomicalVolume | undefined)[];
  };
  const warnings: string[] = [];
  const grid = (c: SpectraCube) => `${c.shape}|${Array.from(c.voxelToRasMm ?? [], (v) => v.toFixed(3))}`;
  // Part1's spectral maps inflate to hundreds of MB each, so they load one at a time.
  let specMapTurn: Promise<unknown> = Promise.resolve();
  /** A series and one series per receive channel, each on the same repetitions. */
  const withChannels = (series: Series, channels: SpectraCube[][] | undefined): Series[] => {
    if (!channels) return [series];
    return channels.map((cubes, i) => {
      const name = channelSeriesName(series.name, i + 1);
      return { ...series, name, cubes: cubes.map((c) => ({ ...c, name })), bases: [] };
    });
  };
  const results = await Promise.all(
    [...g.spectra.entries(), ...(g.b0Reference.length > 0 ? [[B0_REFERENCE, g.b0Reference] as const] : [])].map(
      async ([name, files]): Promise<Series[]> => {
        try {
          // Part1's spectral maps: a real and an imaginary file with the ppm axis in the header.
          const real = files.find((cf) => cf.specmapPart === "real");
          if (real) {
            const imag = files.find((cf) => cf.specmapPart === "imag")?.file ?? null;
            const turn = specMapTurn.then(() => loadSpecMap(real.file, imag, name, real.larmorHz ?? null));
            specMapTurn = turn.catch(() => undefined);
            return [{ name, cubes: [await turn], keys: [null], times: [null], bases: [] }];
          }
          const split = await splitRepetitions(files.map((cf) => cf.file));
          if (split.channels) {
            const channels = await Promise.all(split.channels.map((group) => loadSpectraCube(group, name)));
            const series = { name, cubes: [channels[0]], keys: split.keys, times: split.times, bases: [] };
            try {
              series.cubes = [(await combineChannels(channels, name)).cube];
            } catch (e: unknown) {
              warnings.push(`${name}: ${e instanceof Error ? e.message : e}; the series shows channel 1.`);
            }
            return [
              series,
              ...withChannels(
                series,
                channels.map((c) => [c]),
              ),
            ];
          }
          const loads = await Promise.all(split.groups.map((group) => loadRepetition(g, name, group)));
          if (split.warning) warnings.push(`${name}: ${split.warning}`);
          for (const w of new Set(loads.map((l) => l.warning))) if (w) warnings.push(w);
          const cubes = loads.map((l) => l.cube);
          // The time course reads every repetition at one voxel index.
          if (cubes.some((c) => grid(c) !== grid(cubes[0]))) {
            warnings.push(`${name}: the repetitions differ in grid; only the first is shown.`);
            const first = {
              name,
              cubes: [cubes[0]],
              keys: [split.keys[0]],
              times: [split.times[0]],
              bases: [loads[0].base],
            };
            return [
              first,
              ...withChannels(
                first,
                loads[0].channels?.map((c) => [c]),
              ),
            ];
          }
          const bases = loads.map(({ base }, i) =>
            base && loads.length > 1 ? { ...base, name: `${base.name} #${split.keys[i]}` } : base,
          );
          const series = { name, cubes, keys: split.keys, times: split.times, bases };
          const n = loads[0].channels?.length ?? 0;
          const channels =
            n > 0 && loads.every((l) => l.channels?.length === n)
              ? Array.from({ length: n }, (_, k) => loads.map((l) => l.channels![k]))
              : undefined;
          return [series, ...withChannels(series, channels)];
        } catch (e: unknown) {
          console.warn(`spectra load failed for ${name}:`, e);
          return [];
        }
      },
    ),
  );
  const series = results.flat();
  const keys = studyRepetitions(series.map((s) => s.keys));
  const longest = series.reduce<Series | null>((a, s) => (!a || s.cubes.length > a.cubes.length ? s : a), null);
  const withBase = series.find((s) => s.bases.some((b) => b));
  return {
    reps: new Map(series.map((s) => [s.name, onRepetitions(keys, s.keys, s.cubes)])),
    keys,
    times: longest ? onRepetitions(keys, longest.keys, longest.times).map((t) => t ?? null) : [null],
    warnings,
    bases: withBase ? onRepetitions(keys, withBase.keys, withBase.bases) : [],
  };
}

/** One repetition of a spectra series: its NIfTI-MRS file when the study has
 *  one, else a NIfTI cube through loadDmi, else DICOM through loadSpectraCube.
 *  Both NIfTI routes also yield a collapsed 3D base image. */
export async function loadRepetition(
  g: ClassifiedStudy,
  sname: string,
  files: File[],
): Promise<{ cube: SpectraCube; base?: AnatomicalVolume; warning?: string; channels?: SpectraCube[] }> {
  const first = files[0];
  if (first.name.endsWith(".nii") || first.name.endsWith(".nii.gz")) {
    // NIfTI-MRS describes its own axis, so it wins over a frequency-domain
    // <Series>.nii.gz and its .grid.json: both describe the same samples.
    const folder = repetitionFolder(first);
    const inFolder = (cf: { file: File }) => repetitionFolder(cf.file) === folder;
    const mrs = g.niftiMrs.get(sname)?.find(inFolder)?.file;
    const h = mrs ? await readNiftiMrsHeader(mrs) : null;
    if (mrs && h) {
      const siblings = [...g.niftiMrs.values()].flat().filter(inFolder);
      const grid = parentGrid(h, await Promise.all(siblings.map((cf) => readNiftiMrsHeader(cf.file))));
      const { cube, baseImage, baseName, warning, channels } = await loadNiftiMrs(mrs, grid, sname);
      return { cube, base: { name: baseName, niftiFile: baseImage }, warning, channels };
    }
    if (first === mrs) throw new Error(`${sname}: ${first.name} has no NIfTI-MRS spectral axis`);
    const meta = await spectralMetaForSeries(g, sname);
    const { cube, baseImage, baseName } = await loadDmi(first, meta, sname);
    return { cube, base: { name: baseName, niftiFile: baseImage } };
  }
  return { cube: await loadSpectraCube(files, sname) };
}

/** A Part1 / LCModel folder (schema Form C) has one .coord per fitted voxel
 *  and no series files at all, so the curves are reassembled into the same
 *  Spectra / Fits / Baselines cubes the panel reads. Its grid comes from
 *  Parameters.mat and is placed by the run's grid template; the base image
 *  is synthesized on it. Loose .coord files come before archived ones. */
export async function loadLcmodelCubes(
  g: ClassifiedStudy,
): Promise<{ cubes: Map<string, SpectraCube>; base: AnatomicalVolume; lcmodel: LcmodelStudyLoad }> {
  // LCModel's spectral maps carry the header of the run's maps, so they place
  // the grid after the run's own templates.
  const gridTemplates = g.gridTemplates.map((cf) => cf.file);
  const specmaps = [...g.spectra]
    .filter(([name]) => fitterOf(name) === "lcmodel")
    .flatMap(([, files]) => files.filter((cf) => cf.specmapPart).map((cf) => cf.file));
  const templates = templatesOfRun(
    [
      ...g.lcmodelCoords.map((cf) => cf.file.webkitRelativePath || ""),
      ...g.lcmodelArchives.flatMap((cf) => cf.coordArchive?.paths ?? []),
    ],
    [...gridTemplates, ...specmaps],
  );
  const lc = await loadLcmodelStudy(
    g.lcmodelCoords.map((cf) => cf.file),
    g.lcmodelParams?.file ?? null,
    undefined,
    templates,
    g.lcmodelArchives.map((cf) => coordArchive(cf.file)),
  );
  console.info("[lcmodel] loaded", {
    files: lc.files,
    archives: lc.archives,
    voxels: lc.voxels,
    geometry: lc.geometry,
  });
  const others = gridTemplates.length - templates.flat().filter((f) => !specmaps.includes(f)).length;
  if (others > 0 && lc.geometry.placedBy === null) lc.notes.push(`${others} grid templates belong to another run`);
  for (const line of lc.notes) console.warn(`[lcmodel] ${line}`);
  for (const line of lc.skipped) console.warn(`[lcmodel] skipped ${line}`);
  return { cubes: lc.cubes, base: { name: lc.baseName, niftiFile: lc.baseImage }, lcmodel: lc };
}

/** The grid templates of the run the .coord files (by path; an archived one's
 *  as if unpacked) belong to: the folder holding the spectra/ above their
 *  CoordFiles/ (else the folder above CoordFiles/), where Part1 writes maps/ too,
 *  since two runs of one name in different folders can land in one study. A part
 *  added from another root names its run with more or fewer leading folders, so
 *  one run path ending the other counts as the same run too. Two groups, tried in
 *  turn: the run's own folder, then the rest. */
export function templatesOfRun(coords: string[], templates: File[]): File[][] {
  const upTo = (parts: string[], at: number) => (at > 0 ? parts.slice(0, at) : []);
  const coordRun = (path: string) => {
    const parts = path.split("/");
    const at = parts.lastIndexOf("CoordFiles");
    const spectra = at > 0 ? parts.lastIndexOf("spectra", at - 1) : -1;
    return upTo(parts, spectra >= 0 ? spectra : at - 1);
  };
  const mapsRun = (f: File) => {
    const parts = (f.webkitRelativePath || "").split("/");
    return upTo(parts, parts.lastIndexOf("maps"));
  };
  const ends = (a: string[], b: string[]) => b.every((p, i) => a[a.length - b.length + i] === p);
  const same = (a: string[], b: string[]) => a.length > 0 && a.length === b.length && ends(a, b);
  const runs = [...new Map(coords.map((p) => coordRun(p)).map((r) => [r.join("/"), r])).values()];
  const own = templates.filter((f) => runs.some((r) => same(r, mapsRun(f))));
  const related = templates.filter((f) => {
    const run = mapsRun(f);
    return !own.includes(f) && runs.some((r) => ends(r, run) || ends(run, r));
  });
  return [own, related];
}

/** DMI spectral metadata from the study's JSON sidecar (reconstruct_dmi.jl's
 *  reco_deuterium.json, or result_summary-style keys), falling back to 2H
 *  defaults. NIfTI can't carry spectral width / Larmor frequency / reference,
 *  so the reconstruction writes them alongside. */
export async function spectralMetaForSeries(
  g: ClassifiedStudy,
  seriesName: string,
  needAxis = true,
): Promise<DmiSidecar> {
  const sidecar = g.gridSidecars.get(seriesName);
  const grid = sidecar ? await readJson(sidecar.file) : null;
  const meta = g.metaJson ? await readJson(g.metaJson.file) : null;
  return needAxis ? spectralMetaFrom(grid, meta, seriesName) : spectralMetaFields(grid, meta);
}
