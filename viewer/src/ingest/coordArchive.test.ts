import { describe, it, expect } from "vitest";
import { archiveFile, tarBytes, tarGzBytes, zipBytes } from "./archiveFixture";
import { archivedPath, coordArchive, isCoordEntry, peekCoordArchive } from "./coordArchive";

describe("isCoordEntry", () => {
  it("takes .coord entries at any depth, not macOS resource forks", () => {
    expect(isCoordEntry("NoName_x01_y01_z01.coord")).toBe(true);
    expect(isCoordEntry("run/spectra/CoordFiles/NoName_x01_y01_z01.COORD")).toBe(true);
    expect(isCoordEntry("CoordFiles/NoName_x01_y01_z01.table")).toBe(false);
    expect(isCoordEntry("CoordFiles/._NoName_x01_y01_z01.coord")).toBe(false);
    expect(isCoordEntry("__MACOSX/CoordFiles/NoName_x01_y01_z01.coord")).toBe(false);
  });
});

describe("archivedPath", () => {
  it("puts an entry where it would sit unpacked, naming repeated folders once", () => {
    const zip = "cohort/run/spectra/CoordFiles.zip";
    const at = "cohort/run/spectra/CoordFiles/x.coord";
    expect(archivedPath(zip, "x.coord")).toBe(at);
    expect(archivedPath(zip, "./x.coord")).toBe(at);
    expect(archivedPath(zip, "CoordFiles/x.coord")).toBe(at);
    expect(archivedPath("cohort/run/spectra/CoordFiles.tar.gz", "spectra/CoordFiles/x.coord")).toBe(at);
    expect(archivedPath("cohort/run.tgz", "run/spectra/CoordFiles/x.coord")).toBe(at);
    expect(archivedPath("cohort/run.zip", "spectra/CoordFiles/x.coord")).toBe(at);
    expect(archivedPath("CoordFiles.zip", "x.coord")).toBe("CoordFiles/x.coord");
  });
});

const coord = (path: string) => ({ path, data: `coord ${path}` });

describe("peekCoordArchive", () => {
  it("counts a zip's .coord entries from its directory, one path per folder", async () => {
    const zip = zipBytes([
      coord("CoordFiles/a.coord"),
      { path: "CoordFiles/a.table", data: "t" },
      coord("CoordFiles/b.coord"),
      coord("other/c.coord"),
    ]);
    const peek = await peekCoordArchive(archiveFile(zip, "run/spectra/CoordFiles.zip"));
    expect(peek).toEqual({
      coords: 3,
      paths: ["run/spectra/CoordFiles/b.coord", "run/spectra/CoordFiles/other/c.coord"],
    });
  });

  it("stops a tar at its first .coord and leaves the count open", async () => {
    const tgz = tarGzBytes([{ path: "maps/csi_template.nii", data: "n" }, coord("spectra/CoordFiles/a.coord")]);
    const peek = await peekCoordArchive(archiveFile(tgz, "cohort/run.tar.gz"));
    expect(peek).toEqual({ coords: null, paths: ["cohort/run/spectra/CoordFiles/a.coord"] });
  });

  it("refuses a tar whose first .coord lies past the look-ahead, saying how to load it", async () => {
    const tar = tarBytes([{ path: "maps/big.nii", data: new Uint8Array(4096) }, coord("spectra/CoordFiles/a.coord")]);
    const file = archiveFile(tar, "cohort/run.tar");
    await expect(peekCoordArchive(file, 1024)).rejects.toThrow(
      "no .coord in its first 1 kB, not read; unpack it to load its coords",
    );
    expect(await peekCoordArchive(file)).toEqual({ coords: null, paths: ["cohort/run/spectra/CoordFiles/a.coord"] });
  });

  it("finds nothing in an archive without .coord entries, or in Part1's source archive", async () => {
    expect(await peekCoordArchive(archiveFile(zipBytes([{ path: "a.txt", data: "x" }]), "a.zip"))).toBeNull();
    expect(await peekCoordArchive(archiveFile(tarBytes([{ path: "a.txt", data: "x" }]), "a.tar"))).toBeNull();
    const source = tarGzBytes([coord("x.coord")]);
    expect(await peekCoordArchive(archiveFile(source, "run/UsedSourcecode_Part1.tar.gz"))).toBeNull();
  });

  it("throws on an archive it cannot read", async () => {
    await expect(peekCoordArchive(archiveFile(new Uint8Array(100), "CoordFiles.zip"))).rejects.toThrow(
      /no zip directory/,
    );
  });
});

describe("coordArchive", () => {
  it("gives the .coord entries by file name, with their text", async () => {
    const entries = [coord("CoordFiles/a.coord"), { path: "b.ps", data: "p" }, coord("c.coord")];
    for (const file of [archiveFile(zipBytes(entries), "x.zip"), archiveFile(tarGzBytes(entries), "x.tgz")]) {
      const got: [string, string][] = [];
      for await (const e of coordArchive(file).entries()) got.push([e.name, await e.text()]);
      expect(got).toEqual([
        ["a.coord", "coord CoordFiles/a.coord"],
        ["c.coord", "coord c.coord"],
      ]);
    }
  });
});
