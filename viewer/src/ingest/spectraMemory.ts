// Reads a study's spectra files into memory, so that voxel picks no longer go
// back to disk (scanner DICOMs over a network share are slow).

import type { SpectraCube } from "./spectra";

// Named .f32 like the cubes the NIfTI loaders build in memory.
const inMemory = async (f: File) => new File([await f.arrayBuffer()], `${f.name}.f32`);

/** Whether a cube's voxels are read from the study's files, not from memory. */
export const isOnDisk = (c: SpectraCube): boolean => !c.file.name.endsWith(".f32");

async function cubeInMemory(c: SpectraCube): Promise<SpectraCube> {
  if (!isOnDisk(c)) return c;
  const files = c.files && (await Promise.all(c.files.map(inMemory)));
  return {
    ...c,
    sources: c.sources ?? c.files ?? [c.file],
    file: files?.[c.files!.indexOf(c.file)] ?? (await inMemory(c.file)),
    files,
  };
}

/** Each series' cubes with their files read into memory; null once `current`
 *  says that the study was left, which also ends the reading and drops its errors. */
export async function spectraInMemory(
  reps: Map<string, (SpectraCube | undefined)[]>,
  current: () => boolean,
): Promise<Map<string, (SpectraCube | undefined)[]> | null> {
  // A series without repetitions holds one cube at every repetition.
  const done = new Map<SpectraCube, Promise<SpectraCube>>();
  const once = (c: SpectraCube) => done.get(c) ?? done.set(c, cubeInMemory(c)).get(c)!;
  const next = new Map<string, (SpectraCube | undefined)[]>();
  try {
    for (const [key, cubes] of reps) {
      if (!current()) return null;
      next.set(key, await Promise.all(cubes.map((c) => c && once(c))));
    }
  } catch (e: unknown) {
    if (current()) throw e;
  }
  return current() ? next : null;
}
