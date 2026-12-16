import { describe, it, expect } from "vitest";
import { gzipSync } from "fflate";
import { archiveEntries, archiveKind, type ArchiveKind } from "./archive";
import { asZip64, patchZipDirectory, tarBytes, zipBytes, type FixtureEntry } from "./archiveFixture";

const ENTRIES: FixtureEntry[] = [
  { path: "a/one.txt", data: "first" },
  { path: "a/b/two.bin", data: new Uint8Array(1500).map((_, i) => i % 251) },
  { path: "three.txt", data: "" },
];

async function readAll(data: Uint8Array, kind: ArchiveKind): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  for await (const e of archiveEntries(new Blob([data.slice()]), kind)) {
    out.set(e.path, Array.from(await e.bytes()).join(","));
  }
  return out;
}

const toBytes = (d: Uint8Array | string) => (typeof d === "string" ? new TextEncoder().encode(d) : d);
const expected = () => new Map(ENTRIES.map((e) => [e.path, Array.from(toBytes(e.data)).join(",")]));

describe("archiveKind", () => {
  it("names zip and the tar family by extension", () => {
    expect(archiveKind("CoordFiles.zip")).toBe("zip");
    expect(archiveKind("run.TAR.GZ")).toBe("tar");
    expect(archiveKind("run.tgz")).toBe("tar");
    expect(archiveKind("run.tar")).toBe("tar");
    expect(archiveKind("UsedSourcecode_Part1.tar.xz")).toBeNull();
    expect(archiveKind("mask.nii.gz")).toBeNull();
  });
});

describe("archiveEntries", () => {
  it("reads deflated and stored zip entries", async () => {
    expect(await readAll(zipBytes(ENTRIES), "zip")).toEqual(expected());
    expect(await readAll(zipBytes(ENTRIES, true), "zip")).toEqual(expected());
  });

  it("reads a zip whose directory sits in zip64 records", async () => {
    expect(await readAll(asZip64(zipBytes(ENTRIES)), "zip")).toEqual(expected());
  });

  it("reads plain and gzipped tar", async () => {
    expect(await readAll(tarBytes(ENTRIES), "tar")).toEqual(expected());
    expect(await readAll(gzipSync(tarBytes(ENTRIES)), "tar")).toEqual(expected());
  });

  it("reads long tar paths from PAX and GNU headers", async () => {
    const long = `${"d/".repeat(60)}deep.txt`;
    for (const gnu of [false, true]) {
      const got = await readAll(tarBytes([{ path: long, data: "x" }], gnu), "tar");
      expect([...got.keys()]).toEqual([long]);
    }
  });

  it("passes over tar entries whose bytes are not asked for", async () => {
    const paths: string[] = [];
    let last = "";
    for await (const e of archiveEntries(new Blob([gzipSync(tarBytes(ENTRIES))]), "tar")) {
      paths.push(e.path);
      if (e.path === "three.txt") last = new TextDecoder().decode(await e.bytes());
    }
    expect(paths).toEqual(ENTRIES.map((e) => e.path));
    expect(last).toBe("");
  });

  it("refuses a tar entry's bytes once the reader has moved on", async () => {
    const it = archiveEntries(new Blob([tarBytes(ENTRIES)]), "tar");
    const first = (await it.next()).value!;
    await it.next();
    await expect(first.bytes()).rejects.toThrow(/moved on/);
    await it.return(undefined);
  });

  it("throws on a truncated or foreign archive", async () => {
    const zip = zipBytes(ENTRIES);
    await expect(readAll(zip.subarray(0, zip.length - 30), "zip")).rejects.toThrow(/no zip directory/);
    const tgz = gzipSync(tarBytes(ENTRIES));
    await expect(readAll(tgz.subarray(0, tgz.length >> 1), "tar")).rejects.toThrow();
    await expect(readAll(new TextEncoder().encode("x".repeat(600)), "tar")).rejects.toThrow(/not a tar/);
  });

  it("throws on encrypted entries and unknown compression", async () => {
    await expect(readAll(patchZipDirectory(zipBytes(ENTRIES), { flags: 1 }), "zip")).rejects.toThrow(/encrypted/);
    await expect(readAll(patchZipDirectory(zipBytes(ENTRIES), { method: 14 }), "zip")).rejects.toThrow(
      /compression method 14/,
    );
  });
});
