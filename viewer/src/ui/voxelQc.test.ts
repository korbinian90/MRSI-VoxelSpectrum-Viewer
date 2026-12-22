import { describe, expect, it } from "vitest";
import type { FieldMap } from "../ingest/b0Display";
import { loadLcmodelStudy, type LcmodelStudyLoad } from "../ingest/lcmodelStudy";
import { coordFile } from "../ingest/lcmodelFixture";
import { applyAffine } from "../ingest/affine";
import { mapLabels } from "./mapSources";
import {
  blankQcTable,
  cachedReader,
  qcTableShape,
  columnUnit,
  hasQcMaps,
  lcmodelPickQuality,
  lcmodelQcTable,
  lcmodelVoxelQuality,
  QC_QUANTITIES,
  qcMapSet,
  qcSource,
  qcUnit,
  readQcTable,
  readQcTables,
  storedValueAt,
  type QcMapRead,
} from "./voxelQc";

const IDENTITY = new Float64Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);

/** A 2x2x1 map whose voxel index is its world position in mm. */
function field(values: number[], name = "m"): FieldMap {
  return { name, dims: [2, 2, 1], hz: Float32Array.from(values), rasMmToVoxel: IDENTITY };
}

const read = (f: FieldMap, source: QcMapRead["source"] = "dicom", byFolder = false): QcMapRead => ({
  field: f,
  source,
  byFolder,
});

describe("qcMapSet", () => {
  it("pairs amplitude, ratio, CRLB and SD maps of a metabolite across naming variants", () => {
    const names = [
      "NAA_walinet",
      "NAA_crlb_walinet",
      "NAA/tCr_walinet",
      "tCr_walinet",
      "tCr_crlb_walinet",
      "Glu_tCr_walrus_spreg",
      "Glu_sd_walrus_spreg",
      "B0map_Hz",
      "tCho/tNAA_walinet",
    ];
    const set = qcMapSet(mapLabels(names));
    expect(set.metabolites).toEqual([
      { met: "Glu", maps: { ratio: "Glu_tCr_walrus_spreg", sd: "Glu_sd_walrus_spreg" } },
      { met: "NAA", maps: { amp: "NAA_walinet", crlb: "NAA_crlb_walinet", ratio: "NAA/tCr_walinet" } },
      { met: "tCr", maps: { amp: "tCr_walinet", crlb: "tCr_crlb_walinet" } },
    ]);
    expect(set.snr).toBeNull();
    expect(set.linewidth).toBeNull();
  });

  it("takes a DICOM twin only when its NIfTI map is missing", () => {
    const set = qcMapSet([
      { name: "NAA (DICOM)", label: "NAA (DICOM)" },
      { name: "NAA", label: "NAA" },
      { name: "NAA_crlb (DICOM)", label: "NAA_CRLB (DICOM)" },
    ]);
    expect(set.metabolites).toEqual([{ met: "NAA", maps: { amp: "NAA", crlb: "NAA_crlb (DICOM)" } }]);
  });

  it("finds voxel-level SNR and linewidth maps by name", () => {
    const set = qcMapSet([
      { name: "SNR_walrus", label: "SNR" },
      { name: "FWHM_Hz_walrus", label: "FWHM_Hz" },
    ]);
    expect(set).toEqual({ metabolites: [], snr: "SNR_walrus", linewidth: "FWHM_Hz_walrus" });
    expect(hasQcMaps(set)).toBe(true);
    expect(hasQcMaps(qcMapSet([{ name: "B0map_Hz", label: "B0map_Hz" }]))).toBe(false);
  });
});

describe("qcSource", () => {
  const sources = [
    { key: "walrus|phive", label: "WALRUS, PHIVE" },
    { key: "walrus|spreg", label: "WALRUS, SpatialRegu" },
  ];
  it("follows the shown source of maps", () => {
    expect(qcSource("walrus|spreg", sources)?.key).toBe("walrus|spreg");
  });
  it("takes the first source of maps for an image from the spectra", () => {
    expect(qcSource("spectra-masked", sources)?.key).toBe("walrus|phive");
    expect(qcSource("spectra", [])).toBeNull();
  });
});

describe("storedValueAt", () => {
  it("reads the voxel nearest the position", () => {
    expect(storedValueAt(field([1, 2, 3, 4]), [0.9, 1.2, 0])).toBe(4);
  });
  it("is null outside the map, and where it holds NaN or the zero outside the fit", () => {
    expect(storedValueAt(field([1, 2, 3, 4]), [3, 0, 0])).toBeNull();
    expect(storedValueAt(field([0, NaN, 3, 4]), [0, 0, 0])).toBeNull();
    expect(storedValueAt(field([0, NaN, 3, 4]), [1, 0, 0])).toBeNull();
    expect(storedValueAt({ ...field([1, 2, 3, 4]), rasMmToVoxel: null }, [0, 0, 0])).toBeNull();
  });
});

describe("qcUnit", () => {
  it("reads CRLB in percent in Part1 and MINC maps, and the pipeline's as stored", () => {
    expect(qcUnit("crlb", "NAA_crlb", read(field([1]), "nifti", true))).toEqual({ per: 1, unit: "%" });
    expect(qcUnit("crlb", "NAA_crlb", read(field([1]), "minc"))).toEqual({ per: 1, unit: "%" });
    expect(qcUnit("crlb", "NAA_crlb", read(field([1]), "dicom"))).toEqual({ per: 1, unit: "" });
    expect(qcUnit("crlb", "NAA_crlb", read(field([1]), "nifti"))).toEqual({ per: 1, unit: "" });
  });

  it("gives SD a unit only where it is known to be percent", () => {
    expect(qcUnit("crlb", "NAA_crlb", { ...read(field([1]), "recorded"), unit: "%" })).toEqual({ per: 1, unit: "%" });
    // Recorded ratios are plain whatever their median.
    expect(qcUnit("ratio", "NAA_tCr", read(field([140, 150, 130, 0]), "recorded")).per).toBe(1);
    expect(qcUnit("sd", "NAA_sd", read(field([1]), "nifti", true)).unit).toBe("%");
    expect(qcUnit("sd", "NAA_sd", read(field([1]), "nifti")).unit).toBe("");
  });

  it("scales a ratio map by its format, or by its median when that is far off", () => {
    expect(qcUnit("ratio", "NAA/tCr", read(field([140, 150, 130, 0]), "dicom")).per).toBe(100);
    expect(qcUnit("ratio", "NAA_tCr", read(field([1.4, 1.5, 1.3, 0]), "nifti", true)).per).toBe(1);
    // No expected median for this metabolite: the format's units, plain in a Part1 run.
    expect(qcUnit("ratio", "Lac_tCr", read(field([200]), "nifti")).per).toBe(1000);
    expect(qcUnit("ratio", "Lac_tCr", read(field([0.2]), "nifti", true)).per).toBe(1);
  });

  it("takes a linewidth's unit from the map name", () => {
    expect(qcUnit("linewidth", "FWHM_Hz", read(field([1]))).unit).toBe("Hz");
    expect(qcUnit("linewidth", "linewidth_ppm", read(field([1]))).unit).toBe("ppm");
  });
});

describe("concentration maps in the QC table", () => {
  it("give each metabolite a column per unit, blank where the map is zero", async () => {
    const names = ["NAA_walrus", "NAA_iu_walrus", "NAA_mM_walrus", "Cr_walrus", "Cr_mM_walrus"];
    const set = qcMapSet(mapLabels(names));
    expect(set.metabolites.map((m) => [m.met, m.maps])).toEqual([
      ["Cr", { amp: "Cr_walrus", mM: "Cr_mM_walrus" }],
      ["NAA", { amp: "NAA_walrus", iu: "NAA_iu_walrus", mM: "NAA_mM_walrus" }],
    ]);
    const maps: Record<string, QcMapRead> = {
      NAA_walrus: read(field([0, 7, 0, 0]), "nifti", true),
      NAA_iu_walrus: read(field([0, 11, 0, 0]), "nifti", true),
      NAA_mM_walrus: read(field([0, 9.5, 0, 0]), "nifti", true),
      Cr_walrus: read(field([0, 5, 0, 0]), "nifti", true),
      // Outside the valid mask of the water reference.
      Cr_mM_walrus: read(field([0, 0, 0, 0]), "nifti", true),
    };
    const t = await readQcTable(set, [1, 0, 0], async (n) => maps[n]);
    expect(t.columns).toEqual(["amp", "iu", "mM"]);
    expect(t.rows.map((r) => [r.met, r.values.iu, r.values.mM])).toEqual([
      ["Cr", null, null],
      ["NAA", { value: 11, unit: "i.u." }, { value: 9.5, unit: "mmol/kg" }],
    ]);
    expect(columnUnit(t, "mM")).toBe("mmol/kg");
    expect(columnUnit(t, "iu")).toBe("i.u.");
  });
});

describe("readQcTable", () => {
  const maps: Record<string, QcMapRead> = {
    NAA: read(field([0, 7, 0, 0])),
    NAA_crlb: read(field([0, 42, 0, 0]), "nifti", true),
    Cr: read(field([0, 5, 0, 0])),
    Cr_crlb: read(field([0, NaN, 0, 0]), "nifti", true),
    SNR: read(field([0, 12, 0, 0])),
  };
  const set = qcMapSet([
    { name: "NAA", label: "NAA" },
    { name: "NAA_crlb", label: "NAA_CRLB" },
    { name: "Cr", label: "Cr" },
    { name: "Cr_crlb", label: "Cr_CRLB" },
    { name: "SNR", label: "SNR" },
    { name: "Glu_crlb", label: "Glu_CRLB" },
  ]);
  const reader = async (name: string) => {
    const r = maps[name];
    if (!r) throw new Error("not readable");
    return r;
  };

  it("reads each map at the position, blank where a map holds no value", async () => {
    const steps: number[] = [];
    const t = await readQcTable(set, [1, 0, 0], reader, (done) => steps.push(done));
    expect(t.columns).toEqual(["amp", "crlb"]);
    expect(t.rows.map((r) => [r.met, r.values.amp?.value ?? null, r.values.crlb?.value ?? null])).toEqual([
      ["Cr", 5, null],
      ["Glu", null, null],
      ["NAA", 7, 42],
    ]);
    expect(t.snr).toEqual({ value: 12, unit: "" });
    expect(t.linewidth).toBeNull();
    expect(t.errors).toEqual(["Glu_crlb: not readable"]);
    expect(steps).toEqual([1, 2, 3, 4, 5, 6]);
    expect(columnUnit(t, "crlb")).toBe("%");
    expect(columnUnit(t, "amp")).toBeNull();
  });

  it("stops reading once the pick is no longer current", async () => {
    let calls = 0;
    const t = await readQcTable(
      set,
      [1, 0, 0],
      async (n) => {
        calls++;
        return reader(n);
      },
      undefined,
      () => calls < 2,
    );
    expect(calls).toBe(2);
    expect(t.rows.find((r) => r.met === "NAA")?.values.amp).toBeNull();
  });
});

describe("readQcTables", () => {
  it("reads each map once for all positions, each table as readQcTable gives it", async () => {
    const set = qcMapSet([
      { name: "NAA", label: "NAA" },
      { name: "NAA/tCr", label: "NAA/tCr" },
    ]);
    const maps: Record<string, QcMapRead> = {
      NAA: read(field([1, 2, 0, NaN])),
      "NAA/tCr": read(field([140, 150, 130, 0])),
    };
    const reads: string[] = [];
    const reader = async (name: string) => {
      reads.push(name);
      return maps[name];
    };
    const at = [0, 1, 2, 3].map((x) => [x % 2, Math.floor(x / 2), 0] as [number, number, number]);
    const tables = await readQcTables(set, at, reader);
    expect(reads).toEqual(["NAA", "NAA/tCr"]);
    for (const [i, mm] of at.entries()) expect(tables[i]).toEqual(await readQcTable(set, mm, async (n) => maps[n]));
    expect(tables.map((t) => t.rows[0].values.amp?.value ?? null)).toEqual([1, 2, null, null]);
    expect(tables[0].rows[0].values.ratio).toEqual({ value: 1.4, unit: "" });
  });
});

describe("qcTableShape", () => {
  it("has the rows and columns of the table read later, without values", async () => {
    const set = {
      metabolites: [
        { met: "NAA", maps: { amp: "NAA", crlb: "NAA_CRLB" } },
        { met: "Cr", maps: { amp: "Cr" } },
      ],
      snr: "SNR",
      linewidth: null,
    };
    const f = read(field([1, 2, 3, 4]));
    const t = await readQcTable(set, [0, 0, 0], async () => f);
    const shape = qcTableShape(set);
    expect(shape.rows.map((r) => r.met)).toEqual(t.rows.map((r) => r.met));
    expect(shape.columns).toEqual(t.columns);
    expect(shape.rows.every((r) => Object.values(r.values).every((v) => v === null))).toBe(true);
    expect(shape.region).toBeUndefined();
  });

  it("has the n column and region counts of the ROI table", () => {
    const set = { metabolites: [{ met: "NAA", maps: { amp: "NAA" } }], snr: null, linewidth: null };
    const shape = qcTableShape(set, true);
    expect(shape.region).toEqual({ kept: 0, withData: 0 });
    const values = Object.fromEntries(QC_QUANTITIES.map((q) => [q, null]));
    expect(shape.rows).toEqual([{ met: "NAA", values, n: 0 }]);
  });
});

describe("cachedReader", () => {
  it("reads a map once, and again after a failure", async () => {
    let calls = 0;
    const r = cachedReader(async () => {
      if (++calls === 1) throw new Error("busy");
      return read(field([1]));
    });
    await expect(r("a")).rejects.toThrow("busy");
    await r("a");
    await r("a");
    expect(calls).toBe(2);
  });
});

describe("lcmodel tables", () => {
  const quality = {
    concentrations: [
      { name: "NAA", conc: 9.5, sdPercent: 4, ratio: 1.3 },
      { name: "GABA", conc: 0, sdPercent: 999, ratio: NaN },
    ],
    fwhmPpm: 0.056,
    snr: 21,
  };

  it("finds a voxel's table by its grid index", () => {
    const load = {
      geometry: { dims: [4, 3, 2] },
      quality: new Map([[(1 * 3 + 2) * 4 + 3, quality]]),
    } as unknown as LcmodelStudyLoad;
    expect(lcmodelVoxelQuality(load, [3, 2, 1])).toBe(quality);
    expect(lcmodelVoxelQuality(load, [0, 0, 0])).toBeNull();
  });

  it("finds the picked voxel's table through the cube's geometry, without the spectrum panel", async () => {
    const load = await loadLcmodelStudy([coordFile("NoName_x02_y03_z01", 1)]);
    const cube = load.cubes.get("Spectra")!;
    const mm = applyAffine(cube.voxelToRasMm!, [1, 2, 0]);
    const pick = { mm, voxel: [0, 0, 0] as [number, number, number], dims: [1, 1, 1] as [number, number, number] };
    expect(lcmodelPickQuality(load, null, pick)?.snr).toBe(3);
    const other = applyAffine(cube.voxelToRasMm!, [0, 0, 0]);
    expect(lcmodelPickQuality(load, null, { ...pick, mm: other })).toBeNull();
  });

  it("shows concentration, /Cr and %SD, blank where LCModel could not quantify", () => {
    const t = lcmodelQcTable(quality);
    expect(t.columns).toEqual(["amp", "ratio", "crlb"]);
    expect(t.headings).toEqual({ amp: "Conc.", ratio: "/Cr" });
    expect(t.rows[0].values).toEqual({
      amp: { value: 9.5, unit: "" },
      iu: null,
      mM: null,
      ratio: { value: 1.3, unit: "" },
      crlb: { value: 4, unit: "%" },
      sd: null,
    });
    expect(t.rows[1].values).toEqual({
      amp: { value: 0, unit: "" },
      iu: null,
      mM: null,
      ratio: null,
      crlb: null,
      sd: null,
    });
    expect(t.snr).toEqual({ value: 21, unit: "" });
    expect(t.linewidth).toEqual({ value: 0.056, unit: "ppm" });
  });

  it("blanks a table to its rows and columns, for a voxel LCModel did not fit", () => {
    const t = lcmodelQcTable(quality);
    const b = blankQcTable(t);
    expect(b.rows.map((r) => r.met)).toEqual(["NAA", "GABA"]);
    expect(b.columns).toEqual(t.columns);
    expect(b.headings).toEqual(t.headings);
    expect(b.rows.every((r) => Object.values(r.values).every((v) => v === null))).toBe(true);
    expect(b.snr).toBeNull();
    expect(b.linewidth).toBeNull();
    expect(t.rows[0].values.amp).toEqual({ value: 9.5, unit: "" });
  });

  it("keeps a region table's n column and counts, at zero", () => {
    const t = { ...lcmodelQcTable(quality), region: { kept: 3, withData: 4 } };
    const b = blankQcTable({ ...t, rows: t.rows.map((r) => ({ ...r, n: 4 })) });
    expect(b.region).toEqual({ kept: 0, withData: 0 });
    expect(b.rows.map((r) => r.n)).toEqual([0, 0]);
  });
});
