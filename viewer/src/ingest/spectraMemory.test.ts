import { describe, it, expect } from "vitest";
import { storedCube } from "./cubeFixture";
import { voxelSpectrum } from "./spectra";
import { isOnDisk, spectraInMemory } from "./spectraMemory";

const cube = (value: number) => storedCube([2, 1, 2, 4], (x, _y, z, t) => [value + x + 10 * z + 100 * t, 0]);

/** `f` with a read that waits for `gate` and counts itself in `reads`. */
function gated(f: File, gate: Promise<unknown>, reads: string[]): File {
  const read = f.arrayBuffer.bind(f);
  f.arrayBuffer = async () => {
    reads.push(f.name);
    await gate;
    return read();
  };
  return f;
}

describe("spectraInMemory", () => {
  it("keeps every voxel's spectrum and the files it came from", async () => {
    const c = cube(1);
    const sliced = storedCube([2, 1, 2, 4], (x, _y, z, t) => [x + 10 * z + 100 * t, 0], { perSliceFiles: true });
    const got = (await spectraInMemory(
      new Map([
        ["Spectra", [c, undefined, c]],
        ["Fits", [sliced]],
      ]),
      () => true,
    ))!;
    const [first, missing, again] = got.get("Spectra")!;
    const fits = got.get("Fits")![0]!;
    expect(missing).toBeUndefined();
    expect(again).toBe(first);
    expect(first!.sources).toEqual([c.file]);
    expect(fits.sources).toEqual(sliced.files);
    // One of the slices, read once.
    expect(fits.file).toBe(fits.files![0]);
    expect([c, sliced].map(isOnDisk)).toEqual([true, true]);
    expect([first!, fits].map(isOnDisk)).toEqual([false, false]);
    expect(await voxelSpectrum(first!, 1, 0, 1)).toEqual(await voxelSpectrum(c, 1, 0, 1));
    expect(await voxelSpectrum(fits, 1, 0, 1)).toEqual(await voxelSpectrum(sliced, 1, 0, 1));
  });

  it("gives nothing, and reads no further series, once the study was left", async () => {
    let open!: () => void;
    const gate = new Promise<void>((r) => (open = r));
    const reads: string[] = [];
    const a = cube(1);
    const b = cube(2);
    a.file = gated(a.file, gate, reads);
    b.file = gated(new File([b.file], "second.dcm"), gate, reads);
    let current = true;
    const got = spectraInMemory(
      new Map([
        ["Spectra", [a]],
        ["Fits", [b]],
      ]),
      () => current,
    );
    current = false;
    open();
    expect(await got).toBeNull();
    expect(reads).toEqual(["cube.dcm"]);
  });

  it("reports a failed read of the current study only", async () => {
    const failing = () => {
      const c = cube(1);
      c.file.arrayBuffer = () => Promise.reject(new Error("gone"));
      return new Map([["Spectra", [c]]]);
    };
    await expect(spectraInMemory(failing(), () => true)).rejects.toThrow("gone");
    let calls = 0;
    expect(await spectraInMemory(failing(), () => calls++ === 0)).toBeNull();
  });
});
