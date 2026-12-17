import { describe, expect, it } from "vitest";
import { applyAffine, invertAffine4, nearestVoxel, type Vec3 } from "./affine";
import { resliceToMrsiFrame } from "./mrsiFrame";
import type { FieldMap } from "./b0Display";
import {
  float32NiftiFile,
  NIFTI_FLOAT32,
  NIFTI_HEADER_BYTES,
  parseNifti1Header,
  readNiftiBuffer,
  scalarValues,
  spatialDims,
  writeNiftiHeader,
} from "./nifti";
import {
  regionNiftiFile,
  regionVoxels,
  roiCoverage,
  roiMapStats,
  roiMaskFromNifti,
  roiMembers,
  shownMapField,
  shownMapFrame,
  shownMapVolume,
  type RoiMask,
} from "./roi";

/** The spectra grid: 4 x 4 x 2 voxels of 4 x 4 x 6 mm, oriented L-to-R mirrored. */
const GRID = {
  affine: new Float64Array([-4, 0, 0, 20, 0, 4, 0, -10, 0, 0, 6, 5, 0, 0, 0, 1]),
  dims: [4, 4, 2] as Vec3,
};

function volume(dims: Vec3, value: (i: number, j: number, k: number) => number): Float32Array {
  const out = new Float32Array(dims[0] * dims[1] * dims[2]);
  for (let k = 0; k < dims[2]; k++)
    for (let j = 0; j < dims[1]; j++)
      for (let i = 0; i < dims[0]; i++) out[(k * dims[1] + j) * dims[0] + i] = value(i, j, k);
  return out;
}

async function maskOf(dims: Vec3, affine: Float64Array, value: (i: number, j: number, k: number) => number) {
  const file = float32NiftiFile(volume(dims, value), dims, affine, "mask");
  return roiMaskFromNifti(await readNiftiBuffer(file), "mask");
}

const at = (cov: Float32Array, [x, y, z]: Vec3) => cov[(z * GRID.dims[1] + y) * GRID.dims[0] + x];

describe("roiMaskFromNifti", () => {
  it("finds the labels of a label image and the region of each", async () => {
    const mask = await maskOf(GRID.dims, GRID.affine, (i) => [0, 3, 7, 3][i]);
    expect(mask.labels).toEqual([3, 7]);
    expect(regionVoxels(mask, 7).reduce((a, b) => a + b, 0)).toBe(8);
    expect(regionVoxels(mask, null).reduce((a, b) => a + b, 0)).toBe(24);
  });

  it("takes a non-integer mask as fractional, counting from 0.5", async () => {
    const mask = await maskOf(GRID.dims, GRID.affine, (i) => [0, 0.2, 0.5, 0.9][i]);
    expect(mask.labels).toEqual([]);
    expect(regionVoxels(mask, null).reduce((a, b) => a + b, 0)).toBe(16);
  });

  it("refuses an empty mask", async () => {
    await expect(maskOf(GRID.dims, GRID.affine, () => 0)).rejects.toThrow(/no non-zero/);
  });
});

describe("roiCoverage", () => {
  it("is exactly 0 or 1 for a mask on the spectra grid", async () => {
    const mask = await maskOf(GRID.dims, GRID.affine, (i, j, k) => +(i >= 1 && i <= 2 && j === 1 && k === 0));
    const cov = roiCoverage(mask, regionVoxels(mask, null), GRID);
    expect([...new Set(cov)].sort()).toEqual([0, 1]);
    expect(roiMembers(cov, GRID.dims, 0.5)).toEqual([
      [1, 1, 0],
      [2, 1, 0],
    ]);
  });

  it("counts the covered fraction of a finer mask", async () => {
    // 1 mm voxels over the grid's box; the region is the first 2 mm (of 4) in x of voxel (1, 1, 0).
    const fine = new Float64Array([-1, 0, 0, 21.5, 0, 1, 0, -11.5, 0, 0, 1, 2.5, 0, 0, 0, 1]);
    const dims: Vec3 = [16, 16, 12];
    const centre = applyAffine(invertAffine4(fine)!, applyAffine(GRID.affine, [1, 1, 0]));
    const mask = await maskOf(dims, fine, (i, j, k) =>
      Math.abs(j - centre[1]) < 2 && Math.abs(k - centre[2]) < 3 && i >= centre[0] - 1.5 && i <= centre[0] - 0.5
        ? 1
        : 0,
    );
    const cov = roiCoverage(mask, regionVoxels(mask, null), GRID);
    expect(at(cov, [1, 1, 0])).toBeCloseTo(0.5, 5);
    expect(cov.reduce((a, b) => a + b, 0)).toBeCloseTo(0.5, 5);
    expect(roiMembers(cov, GRID.dims, 0.5)).toEqual([[1, 1, 0]]);
    expect(roiMembers(cov, GRID.dims, 0.6)).toEqual([]);
  });

  it("places an oblique mask through world mm", async () => {
    // 1 mm voxels turned 30 degrees about z; the region is a 5 mm ball round voxel (2, 2, 1)'s centre.
    const c = Math.cos(Math.PI / 6);
    const s = Math.sin(Math.PI / 6);
    const mid = applyAffine(GRID.affine, [2, 2, 1]);
    const oblique = new Float64Array([
      c,
      -s,
      0,
      mid[0] - 20 * (c - s),
      s,
      c,
      0,
      mid[1] - 20 * (s + c),
      0,
      0,
      1,
      mid[2] - 20,
      0,
      0,
      0,
      1,
    ]);
    const mask = await maskOf([40, 40, 40], oblique, (i, j, k) => {
      const p = applyAffine(oblique, [i, j, k]);
      return Math.hypot(p[0] - mid[0], p[1] - mid[1], p[2] - mid[2]) <= 5 ? 1 : 0;
    });
    const region = regionVoxels(mask, null);
    const cov = roiCoverage(mask, region, GRID);
    expect(at(cov, [2, 2, 1])).toBe(1);
    expect(at(cov, [0, 0, 0])).toBe(0);
    // The covered volume is the region's inside the grid, in voxels of 96 mm^3.
    const toGrid = invertAffine4(GRID.affine)!;
    let inside = 0;
    region.forEach((v, n) => {
      if (!v) return;
      const g = applyAffine(toGrid, applyAffine(oblique, [n % 40, Math.floor(n / 40) % 40, Math.floor(n / 1600)]));
      if (g.every((x, a) => x >= -0.5 && x < GRID.dims[a] - 0.5)) inside++;
    });
    expect(cov.reduce((a, b) => a + b, 0)).toBeCloseTo(inside / 96, 0);
  });

  it("takes the exact overlap of a mask shifted off the grid", async () => {
    // The mask's one voxel sits 0.74 voxel along x from the grid's voxel (1, 1, 0): 26 % overlap.
    const shifted = Float64Array.from(GRID.affine);
    shifted[3] += -4 * 0.74;
    const mask = await maskOf(GRID.dims, shifted, (i, j, k) => +(i === 1 && j === 1 && k === 0));
    const cov = roiCoverage(mask, regionVoxels(mask, null), GRID);
    expect(at(cov, [1, 1, 0])).toBeCloseTo(0.26, 6);
    expect(at(cov, [2, 1, 0])).toBeCloseTo(0.74, 6);
    expect(roiMembers(cov, GRID.dims, 0.5)).toEqual([[2, 1, 0]]);
  });

  it("is the same for a mask with permuted and flipped axes", async () => {
    // Mask index (i, j, k) is grid index (3 - j, 3 - i, k): x and y swapped and both reversed.
    const permuted = new Float64Array([0, 4, 0, 8, -4, 0, 0, 2, 0, 0, 6, 5, 0, 0, 0, 1]);
    const back = invertAffine4(GRID.affine)!;
    const grid = (i: number, j: number, k: number) => applyAffine(back, applyAffine(permuted, [i, j, k]));
    expect(grid(0, 0, 0).every((v) => Math.abs(v - Math.round(v)) < 1e-9)).toBe(true);
    const mask = await maskOf([4, 4, 2], permuted, (i, j, k) => {
      const g = grid(i, j, k).map(Math.round);
      return +(g[0] === 1 && g[1] === 1 && g[2] === 0);
    });
    const cov = roiCoverage(mask, regionVoxels(mask, null), GRID);
    expect(at(cov, [1, 1, 0])).toBe(1);
    expect(cov.reduce((a, b) => a + b, 0)).toBe(1);
  });

  it("does not alias a fine alternating label image", async () => {
    // 1 mm voxels alternating labels 1 and 2 along x: every grid voxel holds half of each.
    const fine = new Float64Array([-1, 0, 0, 21.5, 0, 1, 0, -11.5, 0, 0, 1, 2.5, 0, 0, 0, 1]);
    const mask = await maskOf([16, 16, 12], fine, (i) => 1 + (i % 2));
    const cov = roiCoverage(mask, regionVoxels(mask, 2), GRID);
    expect(cov.every((v) => Math.abs(v - 0.5) < 1e-6)).toBe(true);
    // Turned a little about z, the sampled coverage stays near a half inside the mask.
    const c = Math.cos(0.2);
    const s = Math.sin(0.2);
    const turned = new Float64Array([-c, -s, 0, 21.5, -s, c, 0, -11.5, 0, 0, 1, 2.5, 0, 0, 0, 1]);
    const tm = await maskOf([30, 30, 12], turned, (i) => 1 + (i % 2));
    const tc = roiCoverage(tm, regionVoxels(tm, 2), GRID);
    expect(Math.abs(at(tc, [1, 1, 0]) - 0.5)).toBeLessThan(0.05);
  });

  it("covers nothing for a mask outside the grid", async () => {
    const far = new Float64Array([1, 0, 0, 500, 0, 1, 0, 500, 0, 0, 1, 500, 0, 0, 0, 1]);
    const mask = await maskOf([4, 4, 4], far, () => 1);
    expect(roiCoverage(mask, regionVoxels(mask, null), GRID).every((v) => v === 0)).toBe(true);
  });
});

describe("roiMapStats", () => {
  const map = (values: number[]): FieldMap => ({
    name: "NAA",
    dims: GRID.dims,
    hz: volume(GRID.dims, (i, j, k) => (j === 0 && k === 0 ? values[i] : 0)),
    rasMmToVoxel: invertAffine4(GRID.affine),
  });

  it("takes mean and sample SD of the finite values", () => {
    const members: Vec3[] = [0, 1, 2, 3].map((i) => [i, 0, 0]);
    const stats = roiMapStats(map([1, 2, NaN, 3]), GRID.affine, members)!;
    expect(stats.n).toBe(3);
    expect(stats.mean).toBeCloseTo(2);
    expect(stats.sd).toBeCloseTo(1);
  });

  it("is null without a value", () => {
    expect(roiMapStats(map([NaN, NaN, NaN, NaN]), GRID.affine, [[0, 0, 0]])).toBeNull();
  });
});

describe("regionNiftiFile", () => {
  it("writes the region on the mask's grid", async () => {
    const mask: RoiMask = await maskOf(GRID.dims, GRID.affine, (i) => [0, 3, 7, 3][i]);
    const region = regionVoxels(mask, 3);
    const back = roiMaskFromNifti(await readNiftiBuffer(regionNiftiFile(mask, region, "roi")), "roi");
    expect(back.labels).toEqual([1]);
    expect(Array.from(back.affine)).toEqual(Array.from(mask.affine));
    expect(Array.from(back.data)).toEqual(Array.from(region));
  });
});

describe("shownMapField", () => {
  function niftiWith(dims: number[], values: number[], patch?: (dv: DataView) => void): ArrayBuffer {
    const out = new ArrayBuffer(NIFTI_HEADER_BYTES + values.length * 4);
    const dv = new DataView(out);
    writeNiftiHeader(dv, dims, new Float64Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]), NIFTI_FLOAT32);
    new Float32Array(out, NIFTI_HEADER_BYTES).set(values);
    patch?.(dv);
    return out;
  }

  it("places the map as NiiVue draws it when sform and qform disagree", () => {
    // sform (code 1) identity, qform (code 2) moved +1 mm in x: NiiVue draws the qform.
    const buf = niftiWith([2, 1, 1], [10, 99], (dv) => {
      dv.setInt16(252, 2, true);
      dv.setFloat32(268, 1, true);
    });
    const map = shownMapField(buf, "NAA");
    const grid = new Float64Array([1, 0, 0, 1, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
    expect(roiMapStats(map, grid, [[0, 0, 0]])!.mean).toBe(10);
  });

  it("samples a base map with conflicting forms where its MRSI-frame reslice shows it", async () => {
    // 10^3 1 mm voxels, 5 below x index 4.5 and 50 above; the qform (code 2) moves it +2 mm in x.
    const values = Array.from({ length: 1000 }, (_, n) => (n % 10 < 4.5 ? 5 : 50));
    const buf = niftiWith([10, 10, 10], values, (dv) => {
      dv.setInt16(252, 2, true);
      dv.setFloat32(268, 2, true);
    });
    const c = Math.cos(0.2);
    const s = Math.sin(0.2);
    // An oblique MRSI grid of 3^3 2 mm voxels centred on world (5.5, 5, 5).
    const mrsi = {
      affine: new Float64Array([
        2 * c,
        -2 * s,
        0,
        5.5 - 2 * c + 2 * s,
        2 * s,
        2 * c,
        0,
        5 - 2 * s - 2 * c,
        0,
        0,
        2,
        3,
        0,
        0,
        0,
        1,
      ]),
      dims: [3, 3, 3] as Vec3,
    };
    const framed = await readNiftiBuffer((await resliceToMrsiFrame(new File([buf], "map.nii"), mrsi, "map"))!);
    const h = parseNifti1Header(framed);
    const shown = scalarValues(
      framed,
      h,
      spatialDims(h).reduce((a, b) => a * b),
    )!;
    const at = nearestVoxel(applyAffine(invertAffine4(h.affine)!, [5.5, 5, 5]), spatialDims(h))!;
    const [fx, fy] = spatialDims(h);
    expect(shown[(at[2] * fy + at[1]) * fx + at[0]]).toBeCloseTo(5, 2);
    expect(roiMapStats(shownMapField(buf, "map"), mrsi.affine, [[1, 1, 1]])!.mean).toBe(5);
  });

  it("takes the volume shown of a 4D map, the last past its end", () => {
    const buf = niftiWith([2, 1, 1, 3], [1, 2, 3, 4, 5, 6]);
    expect(Array.from(shownMapField(buf, "NAA", 1).hz)).toEqual([3, 4]);
    expect(Array.from(shownMapField(buf, "NAA", 7).hz)).toEqual([5, 6]);
    expect(Array.from(shownMapField(buf, "NAA").hz)).toEqual([1, 2]);
  });
});

describe("shownMapFrame", () => {
  it("reads one volume of a 4D file, the last one past its end", async () => {
    const out = new ArrayBuffer(NIFTI_HEADER_BYTES + 6 * 4);
    writeNiftiHeader(new DataView(out), [2, 1, 1, 3], GRID.affine, NIFTI_FLOAT32);
    new Float32Array(out, NIFTI_HEADER_BYTES).set([1, 2, 3, 4, 5, 6]);
    const file = new File([out], "spectral.nii");
    const b = await shownMapFrame(file, "Spectrum 2.01 ppm", 1);
    expect([b.name, Array.from(b.hz), b.dims]).toEqual(["Spectrum 2.01 ppm", [3, 4], [2, 1, 1]]);
    expect(Array.from(b.rasMmToVoxel!)).toEqual(Array.from(invertAffine4(GRID.affine)!));
    expect(Array.from((await shownMapFrame(file, "x", 9)).hz)).toEqual([5, 6]);
    expect(Array.from((await shownMapFrame(file, "x", 0)).hz)).toEqual([1, 2]);
  });
});

describe("shownMapVolume", () => {
  it("reads a map file once across frame changes", async () => {
    const out = new ArrayBuffer(NIFTI_HEADER_BYTES + 4 * 4);
    writeNiftiHeader(new DataView(out), [2, 1, 1, 2], GRID.affine, NIFTI_FLOAT32);
    new Float32Array(out, NIFTI_HEADER_BYTES).set([1, 2, 3, 4]);
    const file = new File([out], "map.nii");
    let reads = 0;
    const read = async (f: File) => (reads++, f.arrayBuffer());
    const [a, b] = await Promise.all([0, 1].map((frame) => shownMapVolume(file, "NAA", frame, read)));
    expect(Array.from(a.hz)).toEqual([1, 2]);
    expect(Array.from(b.hz)).toEqual([3, 4]);
    expect(Array.from((await shownMapVolume(file, "NAA", 0, read)).hz)).toEqual([1, 2]);
    expect(reads).toBe(1);
  });
});
