import { describe, expect, it } from "vitest";
import { applyAffine, centredAffine, invertAffine4, multiplyAffine, type Vec3 } from "../ingest/affine";
import type { Grid } from "../ingest/mrsiFrame";
import { readNiftiGrid } from "../ingest/nifti";
import {
  compareChoices,
  compareSourceOf,
  compareWindowStep,
  NO_SHARED_WINDOW,
  comparedMap,
  crosshairFraction,
  samePoint,
  sameGrid,
  scaleMismatch,
  sharedWindow,
} from "./mapCompare";
import { mapSources, SPECTRA_SOURCE } from "./mapSources";

const FITTERS = { phive: "PHIVE", spreg: "SpatialRegu", lcmodel: "LCModel" } as const;

const NAMES = ["NAA_walrus_phive", "Cr_walrus_phive", "NAA_walrus_spreg", "NAA_walrus_lcmodel", "B0map_Hz"];
const info = mapSources(
  NAMES.map((name) => ({ name })),
  FITTERS,
);
const keyOf = (label: string) => info.sources.find((s) => s.label.endsWith(label))!.key;

describe("compareChoices", () => {
  it("offers every other map source", () => {
    const choices = compareChoices(info.sources, keyOf("PHIVE"));
    expect(choices.map((s) => s.label)).toEqual(["WALRUS, SpatialRegu", "WALRUS, LCModel"]);
  });

  it("offers none while the spectra or nothing are shown", () => {
    expect(compareChoices(info.sources, SPECTRA_SOURCE)).toEqual([]);
    expect(compareChoices(info.sources, null)).toEqual([]);
  });

  it("keeps a chosen source only while it is offered", () => {
    const choices = compareChoices(info.sources, keyOf("PHIVE"));
    expect(compareSourceOf(choices, keyOf("LCModel"))?.label).toBe("WALRUS, LCModel");
    expect(compareSourceOf(choices, keyOf("PHIVE"))).toBeNull();
    expect(compareSourceOf(choices, null)).toBeNull();
  });
});

describe("comparedMap", () => {
  const other = info.sources.find((s) => s.key === keyOf("SpatialRegu"))!;

  it("pairs the map with the same label in the other source", () => {
    expect(comparedMap(NAMES, info.sourceOf, "NAA_walrus_phive", "NAA", other)).toEqual({
      name: "NAA_walrus_spreg",
      label: "NAA",
    });
  });

  it("says when the other source lacks the metabolite", () => {
    const r = comparedMap(NAMES, info.sourceOf, "Cr_walrus_phive", "Cr", other);
    expect(r.name).toBeNull();
    expect(r.reason).toBe("WALRUS, SpatialRegu has no Cr map.");
  });

  it("does not pair a measured map, which every source shares", () => {
    const r = comparedMap(NAMES, info.sourceOf, "B0map_Hz", "B0map_Hz", other);
    expect(r.name).toBeNull();
    expect(r.reason).toMatch(/same in every source/);
  });

  it("asks for a map when none is selected", () => {
    expect(comparedMap(NAMES, info.sourceOf, null, null, other).name).toBeNull();
  });
});

describe("sameGrid", () => {
  const dims: Vec3 = [16, 12, 5];
  const a: Grid = { affine: centredAffine(dims, [3, 3, 8]), dims };

  /** Grid `g` with axis `axis` reversed: the same voxels, indexed from the other end. */
  function flipped(g: Grid, axis: number): Grid {
    const f = new Float64Array(16);
    f[0] = f[5] = f[10] = f[15] = 1;
    f[axis * 5] = -1;
    f[axis * 4 + 3] = g.dims[axis] - 1;
    return { affine: multiplyAffine(g.affine, f), dims: g.dims };
  }

  /** Grid `g` with its first two axes swapped. */
  function swapped(g: Grid): Grid {
    const p = new Float64Array([0, 1, 0, 0, 1, 0, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
    return { affine: multiplyAffine(g.affine, p), dims: [g.dims[1], g.dims[0], g.dims[2]] };
  }

  /** Grid `g` moved by `voxels` along its first axis. */
  function moved(g: Grid, voxels: number): Grid {
    const m = new Float64Array(g.affine);
    for (let r = 0; r < 3; r++) m[r * 4 + 3] += m[r * 4] * voxels;
    return { affine: m, dims: g.dims };
  }

  it("takes a grid as its own", () => {
    expect(sameGrid(a, { affine: new Float64Array(a.affine), dims: [...dims] as Vec3 })).toBe(true);
  });

  it("takes the same voxels with flipped or reordered axes", () => {
    expect(sameGrid(a, flipped(a, 1))).toBe(true);
    expect(sameGrid(a, swapped(flipped(a, 0)))).toBe(true);
  });

  it("rejects a grid moved by half a voxel or more", () => {
    expect(sameGrid(a, moved(a, 0.5))).toBe(false);
    expect(sameGrid(a, moved(a, 1))).toBe(false);
    expect(sameGrid(a, moved(a, 0.01))).toBe(true);
  });

  it("rejects another matrix or voxel size", () => {
    const other: Vec3 = [16, 12, 6];
    expect(sameGrid(a, { affine: centredAffine(other, [3, 3, 8]), dims: other })).toBe(false);
    expect(sameGrid(a, { affine: centredAffine(dims, [3, 3, 7]), dims })).toBe(false);
  });

  it("takes two NIfTI-2 maps on one grid as one grid", async () => {
    const nifti2 = () => {
      const buf = new ArrayBuffer(548);
      const dv = new DataView(buf);
      dv.setInt32(0, 540, true);
      [3, ...dims, 1, 1, 1, 1].forEach((d, i) => dv.setBigInt64(16 + i * 8, BigInt(d), true));
      dv.setInt32(348, 1, true); // sform_code
      Array.from(a.affine.slice(0, 12)).forEach((v, i) => dv.setFloat64(400 + i * 8, v, true));
      return new File([buf], "map.nii");
    };
    const [ga, gb] = await Promise.all([readNiftiGrid(nifti2()), readNiftiGrid(nifti2())]);
    expect(sameGrid(ga, gb)).toBe(true);
    expect(sameGrid(a, ga)).toBe(true);
  });

  it("rejects a matrix whose axes swap lengths onto each other", () => {
    const sq: Vec3 = [12, 16, 5];
    expect(sameGrid(a, { affine: centredAffine(sq, [3, 3, 8]), dims: sq })).toBe(false);
  });
});

describe("sharedWindow", () => {
  const a = { range: [0, 10] as [number, number], auto: [1, 8] as [number, number], median: 4 };
  const b = { range: [-2, 6] as [number, number], auto: [0, 9] as [number, number], median: 3 };

  it("spans both maps", () => {
    expect(sharedWindow(a, b)).toEqual({ range: [-2, 10], auto: [0, 9] });
  });

  it("keeps a map's own window alone", () => {
    expect(sharedWindow(a, null)).toEqual({ range: [0, 10], auto: [1, 8] });
  });
});

describe("scaleMismatch", () => {
  it("flags medians far apart", () => {
    expect(scaleMismatch(1, 10)).toBe(10);
    expect(scaleMismatch(100, 1)).toBe(0.01);
  });

  it("passes medians of one scale, and maps without one", () => {
    expect(scaleMismatch(1, 3)).toBeNull();
    expect(scaleMismatch(1, null)).toBeNull();
    expect(scaleMismatch(0, 1)).toBeNull();
  });
});

describe("crosshair sync", () => {
  // A scene spanning -100 to 100 mm on every axis.
  const mm2scene = (p: Vec3) => p.map((v) => (v + 100) / 200);

  it("finds a world point in the other view's scene", () => {
    expect(crosshairFraction([0, 50, -100], null, mm2scene)).toEqual([0.5, 0.75, 0]);
  });

  it("moves the point by the view's display transform first", () => {
    const display = new Float64Array([0, -1, 0, 0, 1, 0, 0, 10, 0, 0, 1, 0, 0, 0, 0, 1]);
    const world: Vec3 = [20, 40, 0];
    const f = crosshairFraction(world, display, mm2scene)!;
    // Back from the fraction through the inverse transform gives the world point.
    const shown = f.map((v) => v * 200 - 100);
    applyAffine(invertAffine4(display)!, shown).forEach((v, i) => expect(v).toBeCloseTo(world[i], 9));
  });

  it("has no place for a point outside the scene", () => {
    expect(crosshairFraction([150, 0, 0], null, mm2scene)).toBeNull();
  });

  it("knows a point it already holds", () => {
    expect(samePoint([1, 2, 3], [1, 2, 3.00001])).toBe(true);
    expect(samePoint([1, 2, 3], [1, 2, 3.1])).toBe(false);
    expect(samePoint(null, [1, 2, 3])).toBe(false);
  });
});

describe("compareWindowStep", () => {
  const study = {};
  const a = { name: "NAA", range: [0, 10] as [number, number], auto: [1, 8] as [number, number], median: 4 };
  const b = { range: [-2, 6] as [number, number], auto: [0, 9] as [number, number], median: 3 };
  const userSet = {
    range: [0, 10] as [number, number],
    auto: [1, 8] as [number, number],
    window: [2, 6] as [number, number],
  };

  it("shares the window as a comparison starts and gives the set window back as it ends", () => {
    const start = compareWindowStep(NO_SHARED_WINDOW, study, a, b, userSet);
    expect(start.window).toEqual({ range: [-2, 10], auto: [0, 9], window: [0, 9] });
    const shared = {
      range: [-2, 10] as [number, number],
      auto: [0, 9] as [number, number],
      window: [3, 7] as [number, number],
    };
    const again = compareWindowStep(start.state, study, a, b, shared);
    expect(again.state.saved?.window).toEqual(userSet);
    const end = compareWindowStep(again.state, study, a, null, shared);
    expect(end.window).toEqual(userSet);
    expect(end.state).toEqual(NO_SHARED_WINDOW);
  });

  it("leaves the window alone without a comparison", () => {
    expect(compareWindowStep(NO_SHARED_WINDOW, study, a, null, userSet).window).toBeNull();
  });

  it("opens another map, or the same name in another study, with its own window", () => {
    const start = compareWindowStep(NO_SHARED_WINDOW, study, a, b, userSet);
    const cr = { ...a, name: "Cr", auto: [2, 5] as [number, number] };
    expect(compareWindowStep(start.state, study, cr, null, userSet).window).toEqual({
      range: [0, 10],
      auto: [2, 5],
      window: [2, 5],
    });
    expect(compareWindowStep(start.state, {}, a, null, userSet).window).toEqual({
      range: [0, 10],
      auto: [1, 8],
      window: [1, 8],
    });
  });
});
