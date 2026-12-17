// LCModel .coord files kept in an archive: a run's spectra/CoordFiles packed as
// CoordFiles.zip or .tar.gz, or a whole run folder packed. A run holds some
// 10k to 20k of them, over a GB in all, so they are read one entry at a time
// and never unpacked together.

import { archiveEntries, archiveKind } from "./archive";
import { noteRead } from "./loadTrace";

/** One .coord to read: a loose file, or an entry of an archive. */
export interface CoordEntry {
  name: string;
  text(): Promise<string>;
}

/** An archive's .coord entries, read in archive order; each entry's text only
 *  before the next entry is asked for. */
export interface CoordArchive {
  name: string;
  entries(): AsyncIterable<CoordEntry>;
}

/** What a look at an archive found: how many .coord entries (null when only
 *  reading it through would tell) and one path per folder holding them. */
export interface CoordArchivePeek {
  coords: number | null;
  paths: string[];
}

/** Archives a Part1 run writes beside its output that never hold .coord files. */
const NOT_COORDS = /^UsedSourcecode/i;

/** Of a tar, at most this much entry data is passed over looking for a first
 *  .coord, so an unrelated archive is never read through. */
const PEEK_BYTES = 64 * 1024 ** 2;

/** An archive entry that is an LCModel .coord (macOS resource forks are not). */
export function isCoordEntry(path: string): boolean {
  const parts = path.split("/");
  const name = parts[parts.length - 1];
  return name.toLowerCase().endsWith(".coord") && !name.startsWith("._") && !parts.includes("__MACOSX");
}

/**
 * Where an entry would sit had the archive been left unpacked: the archive
 * stands for the folder of its own name, and an entry that starts with folders
 * that path already ends in (CoordFiles/x.coord in CoordFiles.zip) names them once.
 */
export function archivedPath(archivePath: string, entry: string): string {
  const folder = archivePath
    .replace(/\.(zip|tar|tar\.gz|tgz)$/i, "")
    .split("/")
    .filter(Boolean);
  const parts = entry.split("/").filter((p) => p && p !== ".");
  for (let k = Math.min(folder.length, parts.length - 1); k > 0; k--) {
    if (folder.slice(-k).every((p, i) => p === parts[i])) return [...folder, ...parts.slice(k)].join("/");
  }
  return [...folder, ...parts].join("/");
}

/**
 * The .coord entries of `file`, from as little of it as tells: a zip's
 * directory, or a tar's entries up to the first .coord. Null for an archive
 * that holds none (or that a Part1 run writes for its source code). Throws when
 * the archive cannot be read, or when a tar shows no .coord within `budget`
 * bytes: it is not read then.
 */
export async function peekCoordArchive(file: File, budget = PEEK_BYTES): Promise<CoordArchivePeek | null> {
  const kind = archiveKind(file.name);
  if (!kind || NOT_COORDS.test(file.name)) return null;
  const path = file.webkitRelativePath || file.name;
  const dirs = new Map<string, string>();
  let coords = 0;
  let passed = 0;
  for await (const e of archiveEntries(file, kind)) {
    if (isCoordEntry(e.path)) {
      coords++;
      const at = archivedPath(path, e.path);
      dirs.set(at.slice(0, at.lastIndexOf("/") + 1), at);
      if (kind === "tar") break;
    } else if (kind === "tar" && (passed += e.size) > budget) {
      const size = budget >= 1024 ** 2 ? `${budget / 1024 ** 2} MB` : `${budget / 1024} kB`;
      throw new Error(`no .coord in its first ${size}, not read; unpack it to load its coords`);
    }
  }
  if (coords === 0) return null;
  return { coords: kind === "zip" ? coords : null, paths: [...dirs.values()] };
}

/** The .coord entries of an archive `peekCoordArchive` found some in. */
export function coordArchive(file: File): CoordArchive {
  const kind = archiveKind(file.name);
  return {
    name: file.name,
    async *entries() {
      if (!kind) return;
      const start = performance.now();
      let inflated = 0;
      let failed = true;
      const decoder = new TextDecoder();
      try {
        for await (const e of archiveEntries(file, kind)) {
          if (!isCoordEntry(e.path)) continue;
          yield {
            name: e.path.slice(e.path.lastIndexOf("/") + 1),
            text: async () => {
              const bytes = await e.bytes();
              inflated += bytes.length;
              return decoder.decode(bytes);
            },
          };
        }
        failed = false;
      } finally {
        noteRead("coord-archive", file.size, performance.now() - start, inflated, failed);
      }
    },
  };
}
