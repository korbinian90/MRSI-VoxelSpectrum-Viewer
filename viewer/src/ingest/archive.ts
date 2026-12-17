// Entries of a zip or tar archive, read without unpacking the archive whole.
//
// A zip is read from its central directory at the end of the file, and each
// entry is inflated on its own from a slice. A tar (gzipped or not) has no
// directory: it is read as one stream, entry by entry, and an entry's bytes
// can only be taken while the reader stands on it. Both inflate with the
// browser's DecompressionStream.

import { isGzip } from "./nifti";

export type ArchiveKind = "zip" | "tar";

/** Largest entry whose bytes are handed out, and largest tar name or PAX header. */
const MAX_ENTRY = 256 * 1024 ** 2;
const MAX_META = 1024 ** 2;

/** The archive format a file name says, or null. */
export function archiveKind(name: string): ArchiveKind | null {
  const n = name.toLowerCase();
  if (n.endsWith(".zip")) return "zip";
  if (n.endsWith(".tar") || n.endsWith(".tar.gz") || n.endsWith(".tgz")) return "tar";
  return null;
}

export interface ArchiveEntry {
  /** Path inside the archive, "/"-separated. */
  path: string;
  /** Uncompressed size in bytes. */
  size: number;
  /** The entry's bytes. In a tar, only before the next entry is asked for. */
  bytes(): Promise<Uint8Array>;
}

/** The regular-file entries of `file`, in archive order. Throws when the archive
 *  is corrupt, truncated or uses a feature not read here. */
export function archiveEntries(file: Blob, kind: ArchiveKind): AsyncGenerator<ArchiveEntry> {
  return kind === "zip" ? zipEntries(file) : tarEntries(file);
}

// ----- zip -------------------------------------------------------------------

interface ZipEntry {
  path: string;
  flags: number;
  method: number;
  compressed: number;
  size: number;
  crc: number;
  /** Offset of the entry's local header. */
  offset: number;
}

async function* zipEntries(file: Blob): AsyncGenerator<ArchiveEntry> {
  for (const e of await zipDirectory(file)) {
    if (e.path.endsWith("/")) continue;
    yield { path: e.path, size: e.size, bytes: () => zipEntryBytes(file, e) };
  }
}

const EOCD = 0x06054b50;
const ZIP64_LOCATOR = 0x07064b50;
const ZIP64_EOCD = 0x06064b50;
const CENTRAL = 0x02014b50;
const LOCAL = 0x04034b50;

/** The central directory: the end record is in the last 64 kB (its comment
 *  included), and points at the directory, or at a zip64 record that does. A
 *  signature inside the comment is told apart by where its comment would end. */
async function zipDirectory(file: Blob): Promise<ZipEntry[]> {
  const tailStart = Math.max(0, file.size - (22 + 0xffff));
  const tail = await bytesOf(file.slice(tailStart));
  let at = -1;
  for (let i = tail.length - 22; i >= 0; i--) {
    if (u32(tail, i) !== EOCD || i + 22 + u16(tail, i + 20) !== tail.length) continue;
    const size = u32(tail, i + 12);
    const offset = u32(tail, i + 16);
    if (size !== 0xffffffff && offset !== 0xffffffff && offset + size > tailStart + i) continue;
    at = i;
    break;
  }
  if (at < 0) throw new Error("no zip directory (not a zip file, or truncated)");
  if (u16(tail, at + 4) !== 0 || u16(tail, at + 6) !== 0) throw new Error("split zip archives are not supported");
  let count = u16(tail, at + 10);
  let size = u32(tail, at + 12);
  let offset = u32(tail, at + 16);
  if (count === 0xffff || size === 0xffffffff || offset === 0xffffffff) {
    const loc = at - 20;
    if (loc < 0 || u32(tail, loc) !== ZIP64_LOCATOR) throw new Error("zip64 directory locator missing");
    const recAt = u64(tail, loc + 8);
    const rec = await bytesOf(file.slice(recAt, recAt + 56));
    if (rec.length < 56 || u32(rec, 0) !== ZIP64_EOCD) throw new Error("zip64 directory record missing");
    count = u64(rec, 32);
    size = u64(rec, 40);
    offset = u64(rec, 48);
  }
  if (offset + size > file.size) throw new Error("zip directory lies past the end of the file (truncated)");
  const dir = await bytesOf(file.slice(offset, offset + size));
  const names = new TextDecoder();
  const entries: ZipEntry[] = [];
  let p = 0;
  for (let n = 0; n < count; n++) {
    if (p + 46 > dir.length || u32(dir, p) !== CENTRAL) throw new Error("zip directory is corrupt");
    const nameLen = u16(dir, p + 28);
    const extraLen = u16(dir, p + 30);
    const e: ZipEntry = {
      path: names.decode(dir.subarray(p + 46, p + 46 + nameLen)),
      flags: u16(dir, p + 8),
      method: u16(dir, p + 10),
      compressed: u32(dir, p + 20),
      size: u32(dir, p + 24),
      crc: u32(dir, p + 16),
      offset: u32(dir, p + 42),
    };
    zip64Fields(e, dir.subarray(p + 46 + nameLen, p + 46 + nameLen + extraLen));
    entries.push(e);
    p += 46 + nameLen + extraLen + u16(dir, p + 32);
  }
  return entries;
}

/** Sizes and offset that did not fit 32 bits, from the zip64 extra field, in
 *  the order the format lists them. */
function zip64Fields(e: ZipEntry, extra: Uint8Array): void {
  for (let p = 0; p + 4 <= extra.length; p += 4 + u16(extra, p + 2)) {
    if (u16(extra, p) !== 0x0001) continue;
    let q = p + 4;
    const next = () => {
      const v = u64(extra, q);
      q += 8;
      return v;
    };
    if (e.size === 0xffffffff) e.size = next();
    if (e.compressed === 0xffffffff) e.compressed = next();
    if (e.offset === 0xffffffff) e.offset = next();
    return;
  }
}

async function zipEntryBytes(file: Blob, e: ZipEntry): Promise<Uint8Array> {
  if (e.flags & 1) throw new Error(`${e.path} is encrypted`);
  if (e.method !== 0 && e.method !== 8) throw new Error(`${e.path}: compression method ${e.method} is not supported`);
  if (e.size > MAX_ENTRY) throw new Error(`${e.path} is too large to read (${e.size} bytes)`);
  const head = await bytesOf(file.slice(e.offset, e.offset + 30));
  if (head.length < 30 || u32(head, 0) !== LOCAL) throw new Error(`${e.path}: local header missing`);
  const start = e.offset + 30 + u16(head, 26) + u16(head, 28);
  if (start + e.compressed > file.size) throw new Error(`${e.path} lies past the end of the file (truncated)`);
  const raw = file.slice(start, start + e.compressed);
  const out =
    e.method === 0
      ? await bytesOf(raw)
      : await bytesAtMost(raw.stream().pipeThrough(new DecompressionStream("deflate-raw")), e.size, () =>
          Error(`${e.path} inflates to more than the ${e.size} bytes its directory declares`),
        );
  if (out.length !== e.size) throw new Error(`${e.path}: ${out.length} bytes where the directory says ${e.size}`);
  if (crc32(out) !== e.crc) throw new Error(`${e.path}: CRC-32 does not match, the entry is corrupt`);
  return out;
}

/** The stream's bytes, cancelled with `tooMany()` once they pass `limit`. */
async function bytesAtMost(
  stream: ReadableStream<Uint8Array>,
  limit: number,
  tooMany: () => Error,
): Promise<Uint8Array> {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.length;
    if (total > limit) {
      await reader.cancel().catch(() => undefined);
      throw tooMany();
    }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let at = 0;
  for (const c of chunks) {
    out.set(c, at);
    at += c.length;
  }
  return out;
}

let crcTable: Uint32Array | null = null;
function crc32(b: Uint8Array): number {
  if (!crcTable) {
    crcTable = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      crcTable[n] = c >>> 0;
    }
  }
  let c = 0xffffffff;
  for (let i = 0; i < b.length; i++) c = crcTable[(c ^ b[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

// ----- tar -------------------------------------------------------------------

async function* tarEntries(file: Blob): AsyncGenerator<ArchiveEntry> {
  const gz = isGzip(await bytesOf(file.slice(0, 2)));
  const stream: ReadableStream<Uint8Array> = gz
    ? file.stream().pipeThrough(new DecompressionStream("gzip"))
    : file.stream();
  const q = new StreamBytes(stream.getReader());
  try {
    let longPath: string | null = null;
    let paxPath: string | null = null;
    let paxSize: number | null = null;
    for (;;) {
      // A stream that ends on a block boundary without the closing zero blocks
      // is taken as complete; one that ends inside a block is not. The rest is
      // read through, so a gzip stream checks its trailer.
      const header = await q.take(512, true);
      if (!header || header.every((b) => b === 0)) {
        await q.drain();
        return;
      }
      if (tarChecksum(header) !== octal(header, 148, 8)) throw new Error("not a tar archive (bad header checksum)");
      const type = header[156] === 0 ? "0" : String.fromCharCode(header[156]);
      const size = paxSize ?? tarSize(header);
      const pad = (512 - (size % 512)) % 512;
      if (type === "L" || type === "x") {
        if (size > MAX_META) throw new Error(`tar header metadata too large (${size} bytes)`);
        const meta = await q.take(size);
        await q.skip(pad);
        if (type === "L") longPath = cString(meta, 0, meta.length);
        else ({ path: paxPath, size: paxSize } = paxRecords(meta));
        continue;
      }
      const ustar = cString(header, 257, 5) === "ustar";
      const prefix = ustar ? cString(header, 345, 155) : "";
      const name = cString(header, 0, 100);
      const path = paxPath ?? longPath ?? (prefix ? `${prefix}/${name}` : name);
      longPath = paxPath = paxSize = null;
      if (type === "0" || type === "7") {
        const at: { live: boolean; taken: Promise<Uint8Array> | null } = { live: true, taken: null };
        yield {
          path,
          size,
          bytes: () => {
            if (!at.live) return Promise.reject(new Error(`${path}: read after the archive moved on`));
            if (size > MAX_ENTRY) return Promise.reject(new Error(`${path} is too large to read (${size} bytes)`));
            return (at.taken ??= q.take(size));
          },
        };
        at.live = false;
        if (at.taken) await at.taken;
        else await q.skip(size);
      } else {
        await q.skip(size);
      }
      await q.skip(pad);
    }
  } finally {
    await q.cancel();
  }
}

function tarChecksum(h: Uint8Array): number {
  let sum = 0;
  for (let i = 0; i < 512; i++) sum += i >= 148 && i < 156 ? 0x20 : h[i];
  return sum;
}

/** The size field: octal, or base-256 when its high bit is set (GNU, over 8 GB). */
function tarSize(h: Uint8Array): number {
  let v = 0;
  if (h[124] & 0x80) for (let i = 125; i < 136; i++) v = v * 256 + h[i];
  else {
    const s = cString(h, 124, 12).trim();
    v = /^[0-7]*$/.test(s) ? octal(h, 124, 12) : NaN;
  }
  return validSize(v);
}

function validSize(v: number): number {
  if (!Number.isSafeInteger(v) || v < 0) throw new Error("tar header has an invalid size");
  return v;
}

function octal(h: Uint8Array, at: number, len: number): number {
  const s = cString(h, at, len).trim();
  return s ? parseInt(s, 8) : 0;
}

function cString(b: Uint8Array, at: number, len: number): string {
  let end = at;
  while (end < at + len && b[end] !== 0) end++;
  return new TextDecoder().decode(b.subarray(at, end));
}

/** The path and size a PAX extended header sets for the next entry. */
function paxRecords(meta: Uint8Array): { path: string | null; size: number | null } {
  const out: { path: string | null; size: number | null } = { path: null, size: null };
  const text = new TextDecoder().decode(meta);
  for (const line of text.split("\n")) {
    const m = /^\d+ ([^=]+)=(.*)$/.exec(line);
    if (m?.[1] === "path") out.path = m[2];
    if (m?.[1] === "size") out.size = validSize(/^\d+$/.test(m[2]) ? Number(m[2]) : NaN);
  }
  return out;
}

/** A byte stream read in exact amounts, with no more than one chunk held
 *  beyond what was asked for. */
class StreamBytes {
  private chunks: Uint8Array[] = [];
  private held = 0;
  private ended = false;

  constructor(private reader: ReadableStreamDefaultReader<Uint8Array>) {}

  private async more(): Promise<boolean> {
    if (this.ended) return false;
    const r = await this.reader.read();
    if (r.done) {
      this.ended = true;
      return false;
    }
    if (r.value.length > 0) {
      this.chunks.push(r.value);
      this.held += r.value.length;
    }
    return true;
  }

  /** Exactly `n` bytes; null at a clean end of stream when `endOk`. */
  async take(n: number, endOk: true): Promise<Uint8Array | null>;
  async take(n: number): Promise<Uint8Array>;
  async take(n: number, endOk = false): Promise<Uint8Array | null> {
    while (this.held < n) {
      if (!(await this.more())) {
        if (endOk && this.held === 0) return null;
        throw new Error("archive is truncated");
      }
    }
    const out = new Uint8Array(n);
    let got = 0;
    while (got < n) {
      const c = this.chunks[0];
      const k = Math.min(c.length, n - got);
      out.set(c.subarray(0, k), got);
      got += k;
      this.drop(k);
    }
    return out;
  }

  /** Reads the stream to its end, discarding it; a stream error surfaces here. */
  async drain(): Promise<void> {
    this.chunks = [];
    this.held = 0;
    while (await this.more()) {
      this.chunks = [];
      this.held = 0;
    }
  }

  async skip(n: number): Promise<void> {
    while (n > 0) {
      if (this.held === 0 && !(await this.more())) throw new Error("archive is truncated");
      if (this.held === 0) continue;
      const k = Math.min(this.chunks[0].length, n);
      this.drop(k);
      n -= k;
    }
  }

  private drop(k: number): void {
    const c = this.chunks[0];
    if (k === c.length) this.chunks.shift();
    else this.chunks[0] = c.subarray(k);
    this.held -= k;
  }

  async cancel(): Promise<void> {
    await this.reader.cancel().catch(() => undefined);
  }
}

// ----- bytes -----------------------------------------------------------------

async function bytesOf(src: Blob | ReadableStream<Uint8Array>): Promise<Uint8Array> {
  return new Uint8Array(await new Response(src).arrayBuffer());
}

const u16 = (b: Uint8Array, at: number) => b[at] | (b[at + 1] << 8);
const u32 = (b: Uint8Array, at: number) => (b[at] | (b[at + 1] << 8) | (b[at + 2] << 16) | (b[at + 3] << 24)) >>> 0;
const u64 = (b: Uint8Array, at: number) => u32(b, at) + u32(b, at + 4) * 2 ** 32;
