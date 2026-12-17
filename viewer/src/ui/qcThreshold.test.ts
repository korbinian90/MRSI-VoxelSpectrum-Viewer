import { describe, expect, it } from "vitest";
import type { FieldMap } from "../ingest/b0Display";
import { float32NiftiFile, parseNifti1Header, readNiftiBuffer, scalarValues, voxelCount } from "../ingest/nifti";
import type { Vec3 } from "../ingest/affine";
import { lineProfile, roiProfile } from "../ingest/profile";
import { roiMapStats } from "../ingest/roi";
import {
  activeLimits,
  criterionMaps,
  cutMembers,
  cutNifti,
  cutOverlayName,
  cutKeepsWindow,
  cutStateAt,
  defaultQcThresholds,
  EXCLUDED,
  fmtCoverage,
  fmtPass,
  KEPT,
  keptField,
  limitsKey,
  mapGrid,
  NO_DATA,
  passesLimit,
  qcCut,
  readCriteria,
  uncutName,
  type QcCriterionRead,
} from "./qcThreshold";
import { qcMapSet, type QcMapRead } from "./voxelQc";

const IDENTITY = new Float64Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);

/** A 4x1x1 map whose voxel index is its world x in mm. */
function field(values: number[], name = "m"): FieldMap {
  return { name, dims: [4, 1, 1], hz: Float32Array.from(values), rasMmToVoxel: IDENTITY };
}

const criterion = (values: number[], per = 1, unit = ""): QcCriterionRead => ({
  name: "c",
  field: field(values),
  per,
  unit,
});

describe("passesLimit", () => {
  it("keeps CRLB and linewidth up to the limit and SNR from it", () => {
    expect(passesLimit("crlb", 20, 20)).toBe(true);
    expect(passesLimit("crlb", 21, 20)).toBe(false);
    expect(passesLimit("linewidth", 0.12, 0.1)).toBe(false);
    expect(passesLimit("snr", 3, 3)).toBe(true);
    expect(passesLimit("snr", 2, 3)).toBe(false);
  });
  it("never keeps a missing value", () => {
    expect(passesLimit("crlb", NaN, 20)).toBe(false);
    expect(passesLimit("snr", NaN, 0)).toBe(false);
  });
  it("starts with every threshold off", () => {
    expect(Object.values(defaultQcThresholds()).every((t) => !t.on)).toBe(true);
  });
});

describe("criterionMaps", () => {
  const set = qcMapSet([
    { name: "NAA", label: "NAA" },
    { name: "NAA_crlb", label: "NAA_CRLB" },
    { name: "NAA/tCr", label: "NAA/tCr" },
    { name: "Glu", label: "Glu" },
    { name: "Glu_sd", label: "Glu_SD" },
    { name: "SNR", label: "SNR" },
    { name: "B0map_Hz", label: "B0map_Hz" },
  ]);
  it("pairs the shown map with its metabolite's CRLB, whichever of its maps is shown", () => {
    expect(criterionMaps(set, "NAA/tCr")).toEqual({
      crlb: { name: "NAA_crlb", quantity: "crlb" },
      snr: { name: "SNR", quantity: "snr" },
    });
    expect(criterionMaps(set, "NAA_crlb").crlb?.name).toBe("NAA_crlb");
  });
  it("takes the SD where there is no CRLB, and none for a map of no metabolite", () => {
    expect(criterionMaps(set, "Glu").crlb).toEqual({ name: "Glu_sd", quantity: "sd" });
    expect(criterionMaps(set, "B0map_Hz").crlb).toBeUndefined();
  });
});

describe("readCriteria", () => {
  const reads: Record<string, QcMapRead> = {
    NAA_crlb: { field: field([1]), source: "nifti", byFolder: true },
    Glu_sd: { field: field([1]), source: "nifti", byFolder: false },
  };
  const read = async (n: string) => {
    if (!reads[n]) throw new Error("gone");
    return reads[n];
  };
  it("reads each map with its units", async () => {
    const { criteria, notes } = await readCriteria({ crlb: { name: "NAA_crlb", quantity: "crlb" } }, read);
    expect(criteria.crlb).toMatchObject({ name: "NAA_crlb", per: 1, unit: "%" });
    expect(notes).toEqual([]);
  });
  it("cuts an uncertainty of unknown units as stored, and leaves out a map that cannot be read", async () => {
    const { criteria, notes } = await readCriteria(
      { crlb: { name: "Glu_sd", quantity: "sd" }, snr: { name: "SNR", quantity: "snr" } },
      read,
    );
    expect(criteria.crlb).toMatchObject({ name: "Glu_sd", per: 1, unit: "" });
    expect(criteria.snr).toBeUndefined();
    expect(notes).toEqual(["SNR could not be read: gone"]);
  });
});

describe("qcCut", () => {
  it("excludes the voxels with data that fail any limit, and counts the rest", () => {
    // Voxel 0 has no data; 1 passes both; 2 fails CRLB; 3 has no CRLB value.
    const cut = qcCut([0, 5, 6, 7], [4, 1, 1], IDENTITY, [
      { criterion: "crlb", read: criterion([0, 100, 300, NaN], 10, "%"), limit: 20 },
      { criterion: "snr", read: criterion([0, 8, 9, 9]), limit: 3 },
    ]);
    expect(Array.from(cut.state)).toEqual([NO_DATA, KEPT, EXCLUDED, EXCLUDED]);
    expect(cut.kept).toBe(1);
    expect(cut.withData).toBe(3);
    expect(fmtCoverage(cut)).toBe("1 of 3 voxels ( 33 %)");
  });

  it("counts a zero in a criterion map as no value, which fails", () => {
    const cut = qcCut([5, 5, 0, 0], [4, 1, 1], IDENTITY, [
      { criterion: "crlb", read: criterion([0, 10, 0, 0], 1, "%"), limit: 20 },
    ]);
    expect(Array.from(cut.state)).toEqual([EXCLUDED, KEPT, NO_DATA, NO_DATA]);
  });

  it("reads a criterion map on another grid of the same place by position", () => {
    // The criterion map has 2 mm voxels: map voxel i sits at x = 2i.
    const coarse: FieldMap = {
      name: "c",
      dims: [2, 1, 1],
      hz: Float32Array.from([1, 50]),
      rasMmToVoxel: new Float64Array([0.5, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]),
    };
    const cut = qcCut([1, 1, 1, 1], [4, 1, 1], IDENTITY, [
      { criterion: "crlb", read: { name: "c", field: coarse, per: 1, unit: "%" }, limit: 20 },
    ]);
    // x = 0 reads map voxel 0, x = 1 and 2 map voxel 1 (0.5 rounds up), x = 3 lies outside it.
    expect(Array.from(cut.state)).toEqual([KEPT, EXCLUDED, EXCLUDED, EXCLUDED]);
  });
});

describe("cutNifti", () => {
  it("sets the excluded voxels to NaN and keeps the rest of the map", async () => {
    const file = float32NiftiFile(Float32Array.from([0, 5, 6, 7]), [4, 1, 1], IDENTITY, "m");
    const buf = await readNiftiBuffer(file);
    const grid = mapGrid(buf, "m");
    expect(grid.dims).toEqual([4, 1, 1]);
    const out = cutNifti(buf, Uint8Array.from([NO_DATA, KEPT, EXCLUDED, KEPT]));
    const h = parseNifti1Header(out);
    expect(Array.from(scalarValues(out, h, voxelCount(h))!)).toEqual([0, 5, NaN, 7]);
    const cut = { state: Uint8Array.from([NO_DATA, KEPT, EXCLUDED, KEPT]), kept: 2, withData: 3 };
    expect(cutStateAt({ cut, ...grid }, [2.2, 0, 0])).toBe(EXCLUDED);
    expect(cutStateAt({ cut, ...grid }, [9, 0, 0])).toBe(NO_DATA);
  });
});

describe("cutKeepsWindow", () => {
  const cut = cutOverlayName("NAA", "crlb<=20");
  it("keeps the window across cuts of the map the window belongs to", () => {
    expect(cutKeepsWindow(cut, "NAA", "NAA")).toBe(true);
    // A cut that hid every voxel reported nothing; turning it off still keeps the window.
    expect(cutKeepsWindow("NAA", "NAA", cut)).toBe(true);
  });
  it("starts a new window for another map, or one the window does not belong to yet", () => {
    expect(cutKeepsWindow("Cr", "NAA", "NAA")).toBe(false);
    expect(cutKeepsWindow(cutOverlayName("Cr", "crlb<=20"), "NAA", "Cr")).toBe(false);
    expect(cutKeepsWindow("NAA", "NAA", null)).toBe(false);
    expect(cutKeepsWindow("NAA", "NAA", "NAA")).toBe(false);
  });
});

describe("overlay names", () => {
  it("names a cut by its limits and finds the map back", () => {
    const key = limitsKey([
      { criterion: "crlb", limit: 20 },
      { criterion: "snr", limit: 3 },
    ]);
    expect(key).toBe("crlb<=20,snr>=3");
    expect(uncutName(cutOverlayName("NAA/tCr_walinet", key))).toBe("NAA/tCr_walinet");
    expect(uncutName("NAA")).toBe("NAA");
    expect(uncutName(null)).toBeNull();
  });
});

describe("activeLimits", () => {
  it("lists the limits that are on and hold a number", () => {
    const t = defaultQcThresholds();
    expect(activeLimits(t)).toEqual([]);
    t.crlb = { on: true, value: 15 };
    t.snr = { on: true, value: NaN };
    expect(activeLimits(t)).toEqual([{ criterion: "crlb", limit: 15 }]);
  });
});

describe("the cut in the ROI and the profile", () => {
  // The map on screen and its cut: voxel 0 has no data, 2 is excluded.
  const map = field([0, 5, 6, 7], "NAA");
  const c = {
    cut: { state: Uint8Array.from([NO_DATA, KEPT, EXCLUDED, KEPT]), kept: 2, withData: 3 },
    dims: [4, 1, 1] as Vec3,
    affine: IDENTITY,
  };
  const grid = { affine: IDENTITY, dims: [4, 1, 1] as Vec3 };
  const members: Vec3[] = [0, 1, 2, 3].map((x) => [x, 0, 0]);

  it("keeps the ROI voxels the cut keeps, counting those with data", () => {
    const got = cutMembers(members, grid.affine, c);
    expect(got.kept).toEqual([members[1], members[3]]);
    expect(got.withData).toBe(3);
    expect(fmtPass(got)).toBe("2 of 3 voxels pass QC");
  });

  it("places ROI voxels of another grid on the cut by position", () => {
    // A coarse grid of 2 mm voxels: voxel 0 sits at x = 1, voxel 1 at x = 3.
    const coarse = new Float64Array([2, 0, 0, 1, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
    expect(
      cutMembers(
        [
          [0, 0, 0],
          [1, 0, 0],
        ],
        coarse,
        c,
      ).kept,
    ).toEqual([
      [0, 0, 0],
      [1, 0, 0],
    ]);
    expect(cutMembers([[2, 0, 0]], coarse, c)).toEqual({ kept: [], withData: 0 });
  });

  it("takes ROI statistics over the kept voxels only, and over all without a cut", () => {
    const kept = keptField(map, c.cut)!;
    expect(kept.name).toBe("NAA passing QC");
    const stats = roiMapStats(kept, grid.affine, members)!;
    expect(stats.mean).toBe(6);
    expect(stats.n).toBe(2);
    expect(roiMapStats(map, grid.affine, members)!.n).toBe(4);
    // The map itself is left as it was.
    expect(Array.from(map.hz)).toEqual([0, 5, 6, 7]);
  });

  it("draws the profiles through the kept voxels only", () => {
    const kept = keptField(map, c.cut)!;
    expect(lineProfile(kept, grid, [0, 0, 0], 0).values).toEqual([NaN, 5, NaN, 7]);
    expect(lineProfile(map, grid, [0, 0, 0], 0).values).toEqual([0, 5, 6, 7]);
    expect(roiProfile(kept, grid, members, 0)!.values).toEqual([NaN, 5, NaN, 7]);
  });

  it("does not apply a cut made on another grid", () => {
    expect(keptField(field([1, 2]), c.cut)).toBeNull();
  });
});
