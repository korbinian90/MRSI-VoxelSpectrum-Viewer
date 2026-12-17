import { describe, expect, it } from "vitest";
import { invertAffine4, type Vec3 } from "./affine";
import type { FieldMap } from "./b0Display";
import { NIFTI_FLOAT32, NIFTI_HEADER_BYTES, writeNiftiHeader } from "./nifti";
import { shownMapField } from "./roi";
import {
  axisDirection,
  axisName,
  gridVoxelAt,
  lineProfile,
  profileCsv,
  profileOf,
  profilePointVoxel,
  profileVoxels,
  roiProfile,
  segmentProfile,
} from "./profile";

/** 4 x 3 x 2 voxels of 2 x 3 x 5 mm, x running towards the left. */
const GRID = {
  affine: new Float64Array([-2, 0, 0, 10, 0, 3, 0, -3, 0, 0, 5, 20, 0, 0, 0, 1]),
  dims: [4, 3, 2] as Vec3,
};

/** A map on the grid holding 100 x + 10 y + z, NaN at (1, 1, 0). */
const MAP: FieldMap = {
  name: "NAA",
  dims: GRID.dims,
  hz: Float32Array.from({ length: 24 }, (_, n) => {
    const [x, y, z] = [n % 4, Math.floor(n / 4) % 3, Math.floor(n / 12)];
    return x === 1 && y === 1 && z === 0 ? NaN : 100 * x + 10 * y + z;
  }),
  rasMmToVoxel: invertAffine4(GRID.affine),
};

describe("segmentProfile", () => {
  it("takes each voxel the drawn line crosses once, by its distance along the line", () => {
    // Voxel (x, y, z) sits at (10 - 2x, 3y - 3, 5z + 20) mm.
    const along = segmentProfile(MAP, GRID, [10, 0, 20], [4, 0, 20])!;
    expect(along.axis).toBeNull();
    expect(along.positions).toEqual([0, 2, 4, 6]);
    expect(along.values).toEqual([10, NaN, 210, 310]);
    expect(along.counts).toEqual([1, 0, 1, 1]);
    expect(along.voxels).toEqual([[4], [], [6], [7]]);
    // Diagonal in y and z, drawn backwards: points still run from the start.
    const diag = segmentProfile(MAP, GRID, [10, 3, 25], [10, -3, 20])!;
    expect(diag.values[0]).toBe(21);
    expect(diag.values[diag.values.length - 1]).toBe(0);
    expect(diag.positions).toEqual([...diag.positions].sort((a, b) => a - b));
    // The point of a voxel is where its centre projects onto the line.
    expect(diag.positions[0]).toBeCloseTo(0);
    expect(diag.positions[diag.positions.length - 1]).toBeCloseTo(Math.hypot(6, 5));
  });

  it("leaves zeros out with fittedOnly, and is null off the grid or without length", () => {
    const zeroed: FieldMap = { ...MAP, hz: MAP.hz.map((v, n) => (n === 6 ? 0 : v)) };
    expect(segmentProfile(zeroed, GRID, [10, 0, 20], [4, 0, 20], true)!.values).toEqual([10, NaN, NaN, 310]);
    expect(segmentProfile(MAP, GRID, [100, 0, 20], [90, 0, 20])).toBeNull();
    expect(segmentProfile(MAP, GRID, [10, 0, 20], [10, 0, 20])).toBeNull();
  });

  it("puts the crosshair on the voxel of a clicked point", () => {
    const along = segmentProfile(MAP, GRID, [10, 0, 20], [4, 0, 20])!;
    expect(profilePointVoxel(along, GRID, 2, [0, 0, 0])).toEqual([2, 1, 0]);
  });
});

describe("axisDirection", () => {
  it("names the world direction each grid axis runs towards", () => {
    expect(axisDirection(GRID.affine, 0)).toEqual({ unit: [1, 0, 0], toward: "R" });
    expect(axisName(GRID.affine, 0)).toBe("x (L-R)");
    expect(axisName(GRID.affine, 1)).toBe("y (P-A)");
    expect(axisName(GRID.affine, 2)).toBe("z (I-S)");
  });

  it("takes the main direction of an oblique axis", () => {
    const c = Math.cos(0.3);
    const s = Math.sin(0.3);
    const oblique = new Float64Array([2 * c, 0, 0, 0, 2 * s, 3, 0, 0, 0, 0, 5, 0, 0, 0, 0, 1]);
    const d = axisDirection(oblique, 0);
    expect(d.toward).toBe("R");
    expect(d.unit[0]).toBeCloseTo(c);
    expect(d.unit[1]).toBeCloseTo(s);
  });
});

describe("lineProfile", () => {
  it("reads the map along each axis through the voxel, NaN where it has none", () => {
    const x = lineProfile(MAP, GRID, [0, 1, 0], 0);
    expect(x.values).toEqual([10, NaN, 210, 310]);
    // x runs towards L, so R positions fall with the index.
    expect(x.positions).toEqual([10, 8, 6, 4]);
    expect(lineProfile(MAP, GRID, [2, 0, 1], 1).values).toEqual([201, 211, 221]);
    const z = lineProfile(MAP, GRID, [3, 2, 0], 2);
    expect(z.values).toEqual([320, 321]);
    expect(z.positions).toEqual([20, 25]);
  });

  it("finds the voxel of a world point", () => {
    expect(gridVoxelAt(GRID, invertAffine4(GRID.affine)!, [6, 3, 25])).toEqual([2, 2, 1]);
    expect(gridVoxelAt(GRID, invertAffine4(GRID.affine)!, [60, 3, 25])).toBeNull();
  });
});

describe("roiProfile", () => {
  it("takes the mean of each slice within the ROI", () => {
    const members: Vec3[] = [
      [1, 0, 0],
      [1, 1, 0],
      [1, 2, 0],
      [2, 0, 1],
      [2, 2, 1],
    ];
    const p = roiProfile(MAP, GRID, members, 0)!;
    // Slice x = 1 leaves out its NaN voxel; slices 0 and 3 hold no member.
    expect(p.values).toEqual([NaN, 110, 211, NaN]);
    expect(p.positions).toEqual([10, 8, 6, 4]);
    expect(roiProfile(MAP, GRID, members, 2)!.values).toEqual([110, 211]);
    expect(roiProfile(MAP, GRID, [], 0)).toBeNull();
    expect(roiProfile(MAP, GRID, [[7, 0, 0]], 0)).toBeNull();
  });
});

describe("profileOf", () => {
  it("averages a band around the line per slice, clipped to the grid", () => {
    // Along z through (1, 1, .): the 3 x 3 band is x 0..2, y 0..2, less the NaN at (1, 1, 0).
    const p = profileOf(MAP, GRID, { axis: 2, spread: "band3", through: [1, 1, 0] })!;
    expect(p.counts).toEqual([8, 9]);
    expect(p.values[1]).toBeCloseTo(111);
    const z1 = [1, 11, 21, 101, 111, 121, 201, 211, 221];
    const mean = z1.reduce((a, b) => a + b, 0) / 9;
    expect(p.sd[1]).toBeCloseTo(Math.sqrt(z1.reduce((a, b) => a + (b - mean) ** 2, 0) / 8));
    expect(p.positions).toEqual([20, 25]);
  });

  it("averages the whole slice and leaves out zeros when only fitted voxels count", () => {
    const all = profileOf(MAP, GRID, { axis: 0, spread: "slice", through: null })!;
    expect(all.counts).toEqual([6, 5, 6, 6]);
    expect(all.values[0]).toBeCloseTo(10.5);
    // Voxel (0, 0, 0) holds 0: outside the fitted voxels.
    const fitted = profileOf(MAP, GRID, { axis: 0, spread: "slice", through: null, fittedOnly: true })!;
    expect(fitted.counts).toEqual([5, 5, 6, 6]);
    expect(fitted.values[0]).toBeCloseTo(12.6);
    expect(fitted.voxels[0]).not.toContain(0);
  });

  it("leaves out ROI voxels outside the grid and keeps the SD of values far from zero", () => {
    const p = profileOf(MAP, GRID, {
      axis: 0,
      spread: "roi",
      through: null,
      members: [
        [3, 0, 0],
        [9, 0, 0],
        [0, 7, 1],
      ],
    })!;
    expect(p.counts).toEqual([0, 0, 0, 1]);
    const big: FieldMap = { ...MAP, hz: Float32Array.from({ length: 24 }, (_, n) => 1e7 + (n % 2)) };
    const s = profileOf(big, GRID, { axis: 2, spread: "slice", through: null })!;
    expect(s.sd[0]).toBeCloseTo(Math.sqrt((12 * 0.25) / 11), 6);
  });

  it("moves the crosshair to a voxel the clicked point takes", () => {
    const members: Vec3[] = [
      [1, 0, 0],
      [2, 2, 1],
    ];
    const p = profileOf(MAP, GRID, { axis: 0, spread: "roi", through: null, members })!;
    // From (1, 0, 0), x = 2 keeps y and z only if that voxel is in the ROI: it is not.
    expect(profilePointVoxel(p, GRID, 2, [1, 0, 0])).toEqual([2, 2, 1]);
    expect(profilePointVoxel(p, GRID, 1, [1, 0, 0])).toEqual([1, 0, 0]);
    expect(profilePointVoxel(p, GRID, 2, null)).toEqual([2, 2, 1]);
    expect(profilePointVoxel(p, GRID, 0, [1, 0, 0])).toBeNull();
    const line = lineProfile(MAP, GRID, [0, 2, 1], 0);
    expect(profilePointVoxel(line, GRID, 3, [0, 2, 1])).toEqual([3, 2, 1]);
    // Along z from (0, 0, .): one voxel off in y is 3 mm, one off in x only 2 mm.
    const two: Vec3[] = [
      [0, 1, 1],
      [1, 0, 1],
    ];
    const q = profileOf(MAP, GRID, { axis: 2, spread: "roi", through: null, members: two })!;
    expect(profilePointVoxel(q, GRID, 1, [0, 0, 0])).toEqual([1, 0, 1]);
  });

  it("needs a crosshair for the line and an ROI for the ROI spread", () => {
    expect(profileOf(MAP, GRID, { axis: 0, spread: "line", through: null })).toBeNull();
    expect(profileOf(MAP, GRID, { axis: 0, spread: "roi", through: [0, 0, 0], members: [] })).toBeNull();
  });

  it("marks the voxels taken and those of one point on the grid", () => {
    const p = lineProfile(MAP, GRID, [0, 2, 1], 0);
    const v = profileVoxels(p, GRID, 3);
    const at = (x: number, y: number, z: number) => v[x + 4 * (y + 3 * z)];
    expect([at(0, 2, 1), at(1, 2, 1), at(2, 2, 1), at(3, 2, 1)]).toEqual([1, 1, 1, 2]);
    expect(v.reduce((a, b) => a + b, 0)).toBe(5);
    expect(profileVoxels(p, GRID, 3, true).reduce((a, b) => a + b, 0)).toBe(2);
  });
});

describe("profileCsv", () => {
  it("writes one row per voxel, empty where the map has no value", () => {
    const csv = profileCsv(lineProfile(MAP, GRID, [0, 1, 0], 0), "x (L-R) mm", "NAA, mM");
    expect(csv).toBe(
      'index,x (L-R) mm,"NAA, mM",sd,voxels\n0,10.000,10.0000,,1\n1,8.000,,,0\n2,6.000,210.000,,1\n3,4.000,310.000,,1\n',
    );
  });
});

describe("profile of a 4D map", () => {
  it("follows the volume shown", () => {
    const n = 24;
    const out = new ArrayBuffer(NIFTI_HEADER_BYTES + 2 * n * 4);
    writeNiftiHeader(new DataView(out), [4, 3, 2, 2], GRID.affine, NIFTI_FLOAT32);
    new Float32Array(out, NIFTI_HEADER_BYTES).set(Array.from({ length: 2 * n }, (_, i) => (i < n ? 1 : 2) * (i % 4)));
    expect(lineProfile(shownMapField(out, "NAA", 0), GRID, [0, 0, 0], 0).values).toEqual([0, 1, 2, 3]);
    expect(lineProfile(shownMapField(out, "NAA", 1), GRID, [0, 0, 0], 0).values).toEqual([0, 2, 4, 6]);
  });
});
