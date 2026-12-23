// A study put together from parts: files added to a loaded study, and what the
// parts present still lack. Several series names depend on the rest of the
// study (a Part1 run's fitters and Parameters.mat, a suppression branch named
// only on its spectra), so an addition classifies the whole study again, and
// the result is the study one load of all the files would have given.

import { classify, type ClassifiedFile, type ClassifiedStudy, type StudyPackage } from "./classify";

/** The folders of a file's path, outermost first; none for a loose file. */
function folders(file: File): string[] {
  return (file.webkitRelativePath || "").split("/").slice(0, -1);
}

const identity = (f: File) => `${f.name}|${f.size}|${f.lastModified}`;

/** Whether `b` is the file `a` chosen again, from another selection: the same name,
 *  size and time, where one folder path ends in the other ("run/maps" and "maps";
 *  a loose file matches any). */
export function sameFile(a: File, b: File): boolean {
  if (a === b) return true;
  if (identity(a) !== identity(b)) return false;
  const [short, long] = [folders(a), folders(b)].sort((x, y) => x.length - y.length);
  return short.every((dir, i) => dir === long[long.length - short.length + i]);
}

export interface StudyAddition {
  /** Every file of the study, the added ones last. Unread files stay: what a file
   *  is can depend on files added later (Part1's processed spectra on Parameters.mat). */
  files: ClassifiedFile[];
  /** The added files the study did not hold yet and that are readable. */
  incoming: ClassifiedFile[];
  /** Added files the study already held, or that came twice in the addition. */
  duplicates: number;
  /** Files the study held that the addition reads otherwise (another name, frequency, ...). */
  renamed: number;
}

/** The study `existing` with the files `added`, all classified together. */
export async function addToStudy(existing: ClassifiedFile[], added: File[]): Promise<StudyAddition> {
  const held = new Map<string, File[]>();
  const hold = (f: File) => held.set(identity(f), [...(held.get(identity(f)) ?? []), f]);
  existing.forEach((cf) => hold(cf.file));
  // A file is also dropped twice when a folder and its subfolder are dropped together.
  const fresh = added.filter((f) => {
    if ((held.get(identity(f)) ?? []).some((h) => sameFile(h, f))) return false;
    hold(f);
    return true;
  });
  const all = await classify([...existing.map((cf) => cf.file), ...fresh]);
  // What a run.json says is compared by content: the page's state wraps the objects it holds.
  const content = (cf: ClassifiedFile) => ({ ...cf, output: JSON.stringify(cf.output), runRecord: !!cf.runRecord });
  const changed = (x: ClassifiedFile, y: ClassifiedFile) => {
    const [a, b] = [content(x), content(y)];
    return (Object.keys({ ...a, ...b }) as (keyof ClassifiedFile)[]).some((k) => a[k] !== b[k]);
  };
  return {
    files: all,
    incoming: all.slice(existing.length).filter((cf) => cf.category !== "ignored"),
    duplicates: added.length - fresh.length,
    renamed: existing.filter((cf, i) => changed(cf, all[i])).length,
  };
}

/** Why an addition changes nothing, or null: it must bring a series or read the study's files otherwise. */
export function refusal(a: StudyAddition): string | null {
  if (a.incoming.length > 0 || a.renamed > 0) return null;
  return a.duplicates > 0
    ? `The study already holds the ${a.duplicates} added file(s).`
    : "No recognizable study files in the added selection.";
}

/** Runs tasks one after another: an addition starts once the previous one has
 *  settled, so it adds to the study the previous one left. */
export function serially(): <T>(task: () => Promise<T>) => Promise<T> {
  let tail: Promise<unknown> = Promise.resolve();
  return (task) => {
    const run = tail.then(task);
    tail = run.catch(() => undefined);
    return run;
  };
}

/** `studies` with study `id` given `files`, or null when that study no longer holds
 *  `before`, the files the addition started from, or is gone. */
export function replaceStudyFiles(
  studies: StudyPackage[],
  id: string,
  before: ClassifiedFile[],
  files: ClassifiedFile[],
): StudyPackage[] | null {
  const study = studies.find((s) => s.id === id);
  if (!study || study.files !== before) return null;
  return studies.map((s) => (s === study ? { ...s, files } : s));
}

/** The folders and loose files a selection was made of, for the status line. */
export function selectionLabel(files: File[]): string {
  const roots = new Set(files.map((f) => (f.webkitRelativePath || "").split("/").slice(0, -1)[0] || "(files)"));
  return [...roots].join(" + ");
}

const PIPELINE_SPECTRA = /^(?:Spectra|Fits|Baselines)(?:_|$)/;
const isNifti = (f: File) => f.name.endsWith(".nii") || f.name.endsWith(".nii.gz");

/**
 * What a study made of parts still lacks, as lines for the status area: no
 * spectra beside its images, Part1 spectral maps without the run's
 * Parameters.mat, pipeline NIfTI spectra without the sidecars of their ppm axis.
 */
export function missingParts(g: ClassifiedStudy): string[] {
  const out = (g.runRecords ?? []).flatMap((r) => r.problem ?? []);
  const maps = g.maps.size > 0;
  const anatomical = g.anatomicals.size > 0;
  if (g.spectra.size === 0 && g.lcmodelCoords.length === 0 && (maps || anatomical)) {
    const loaded = maps && anatomical ? "Maps and anatomical images" : maps ? "Maps" : "Anatomical images";
    out.push(`${loaded} loaded, no spectra yet: add the spectra folder or files to see a voxel's spectrum.`);
  }
  const series = [...g.spectra.values()];
  if (series.some((files) => files.some((cf) => cf.specmapPart && cf.larmorHz == null))) {
    out.push(
      "Spectral maps loaded without their run's Parameters.mat: add it for the lipid-removal labels and the spectrometer frequency.",
    );
  }
  const bare = [...g.spectra]
    .filter(([name, files]) => {
      if (!PIPELINE_SPECTRA.test(name) || g.niftiMrs.has(name)) return false;
      if (!files.every((cf) => isNifti(cf.file) && !cf.specmapPart)) return false;
      return !g.gridSidecars.has(name) || !g.metaJson;
    })
    .map(([name]) => name);
  if (bare.length > 0) {
    const lacking = [
      ...(bare.some((n) => !g.gridSidecars.has(n)) ? [".grid.json"] : []),
      ...(g.metaJson ? [] : ["meta.json"]),
    ];
    out.push(
      `${bare.join(", ")} loaded without ${lacking.join(" and ")}: add ${lacking.length > 1 ? "them" : "it"} ` +
        `(or the .mrs.nii.gz files) from the same folder for the ppm axis.`,
    );
  }
  return out;
}
