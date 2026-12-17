// Synthetic zip and tar archives for tests.

import { gzipSync, zipSync, type Zippable } from "fflate";
import { assignRelativePath } from "./dropFiles";

export interface FixtureEntry {
  path: string;
  data: Uint8Array | string;
}

const bytes = (d: Uint8Array | string) => (typeof d === "string" ? new TextEncoder().encode(d) : d);

/** A zip of `entries`, deflated or stored. */
export function zipBytes(entries: FixtureEntry[], stored = false): Uint8Array {
  const z: Zippable = {};
  for (const e of entries) z[e.path] = [bytes(e.data), { level: stored ? 0 : 6 }];
  return zipSync(z);
}

/** A ustar archive of `entries`; a path over 100 characters goes in a PAX
 *  header, or in a GNU long-name entry with `gnu`. */
export function tarBytes(entries: FixtureEntry[], gnu = false): Uint8Array<ArrayBuffer> {
  const blocks: Uint8Array[] = [];
  const put = (path: string, data: Uint8Array, type: string) => {
    blocks.push(tarHeader(path, data.length, type));
    const padded = new Uint8Array(Math.ceil(data.length / 512) * 512);
    padded.set(data);
    blocks.push(padded);
  };
  for (const e of entries) {
    let path = e.path;
    if (path.length > 100) {
      if (gnu) put("././@LongLink", bytes(path + "\0"), "L");
      else {
        const rec = ` path=${path}\n`;
        let len = rec.length + 2;
        len = rec.length + String(len).length;
        put("PaxHeader", bytes(`${len}${rec}`), "x");
      }
      path = path.slice(0, 100);
    }
    put(path, bytes(e.data), e.path.endsWith("/") ? "5" : "0");
  }
  blocks.push(new Uint8Array(1024));
  const out = new Uint8Array(blocks.reduce((n, b) => n + b.length, 0));
  let at = 0;
  for (const b of blocks) {
    out.set(b, at);
    at += b.length;
  }
  return out;
}

/** One ustar header block; `size` as a number, or as the raw text of its field. */
export function tarHeader(path: string, size: number | string, type: string): Uint8Array {
  const h = new Uint8Array(512);
  const text = (s: string, at: number) => h.set(new TextEncoder().encode(s), at);
  text(path, 0);
  text("0000644\0", 100);
  text("0000000\0", 108);
  text("0000000\0", 116);
  text(typeof size === "string" ? size : size.toString(8).padStart(11, "0") + "\0", 124);
  text("00000000000\0", 136);
  text(type, 156);
  text("ustar\0" + "00", 257);
  let sum = 0;
  for (let i = 0; i < 512; i++) sum += i >= 148 && i < 156 ? 0x20 : h[i];
  text(sum.toString(8).padStart(6, "0") + "\0 ", 148);
  return h;
}

export const tarGzBytes = (entries: FixtureEntry[]) => gzipSync(tarBytes(entries));

/** `zip` with its end record moved into zip64 records, as large archives write it. */
export function asZip64(zip: Uint8Array): Uint8Array {
  const v = new DataView(zip.buffer, zip.byteOffset, zip.byteLength);
  const eocd = zip.length - 22;
  const count = v.getUint16(eocd + 10, true);
  const cdSize = v.getUint32(eocd + 12, true);
  const cdOffset = v.getUint32(eocd + 16, true);
  const out = new Uint8Array(eocd + 56 + 20 + 22);
  out.set(zip.subarray(0, eocd));
  const o = new DataView(out.buffer);
  const u64 = (at: number, x: number) => o.setBigUint64(at, BigInt(x), true);
  o.setUint32(eocd, 0x06064b50, true);
  u64(eocd + 4, 44);
  o.setUint16(eocd + 12, 45, true);
  o.setUint16(eocd + 14, 45, true);
  u64(eocd + 24, count);
  u64(eocd + 32, count);
  u64(eocd + 40, cdSize);
  u64(eocd + 48, cdOffset);
  const loc = eocd + 56;
  o.setUint32(loc, 0x07064b50, true);
  u64(loc + 8, eocd);
  o.setUint32(loc + 16, 1, true);
  const end = loc + 20;
  o.setUint32(end, 0x06054b50, true);
  o.setUint16(end + 8, 0xffff, true);
  o.setUint16(end + 10, 0xffff, true);
  o.setUint32(end + 12, 0xffffffff, true);
  o.setUint32(end + 16, 0xffffffff, true);
  return out;
}

/** `zip` with every central-directory entry's flags or method patched. */
export function patchZipDirectory(
  zip: Uint8Array,
  patch: { flags?: number; method?: number; size?: number },
): Uint8Array {
  const out = zip.slice();
  const v = new DataView(out.buffer);
  for (let i = 0; i + 4 <= out.length; i++) {
    if (v.getUint32(i, true) !== 0x02014b50) continue;
    if (patch.flags !== undefined) v.setUint16(i + 8, patch.flags, true);
    if (patch.method !== undefined) v.setUint16(i + 10, patch.method, true);
    if (patch.size !== undefined) v.setUint32(i + 24, patch.size, true);
  }
  return out;
}

/** A File of `data` at `path`, as a folder drop delivers it. */
export function archiveFile(data: Uint8Array, path: string): File {
  const f = new File([data.slice()], path.slice(path.lastIndexOf("/") + 1));
  return path.includes("/") ? assignRelativePath(f, path) : f;
}
