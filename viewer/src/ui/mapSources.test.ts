import { describe, it, expect } from "vitest";
import { part1Role, part1SeriesName } from "../ingest/part1Layout";
import {
  EVERY_SOURCE,
  isSpectraSource,
  mapLabels,
  mapSources,
  pickerEntries,
  shownSource,
  sourceChoices,
  spectralMaskMap,
  SPECTRA_MASKED_SOURCE,
  SPECTRA_SOURCE,
  studyMapSources,
} from "./mapSources";

const FITTERS = { phive: "PHIVE", spreg: "SpatialRegu", lcmodel: "LCModel" } as const;

describe("mapSources", () => {
  it("takes a Part1 run's map folders as the sources, LCModel after the deep fitters", () => {
    const { sources, sourceOf } = mapSources(
      [
        { name: "NAA_walrus_lcmodel_clip", folder: "QualityAndOutlier_Clip" },
        { name: "NAA_walrus_spreg", folder: "Orig_SpatialRegu" },
        { name: "NAA_walrus_phive", folder: "Orig_PHIVE" },
        { name: "NAA_walrus_lcmodel", folder: "Orig" },
        { name: "B0map_Hz" },
      ],
      FITTERS,
    );
    expect(sources.map((s) => s.label)).toEqual([
      "PHIVE",
      "SpatialRegu",
      "LCModel",
      "LCModel, quality and outlier clipped",
    ]);
    expect(sourceOf.get("NAA_walrus_lcmodel_clip")).toBe("folder:QualityAndOutlier_Clip");
    expect(sourceOf.get("B0map_Hz")).toBe(EVERY_SOURCE);
  });

  it("puts a map from outside a run's map folders under other maps, unless its name says whose it is", () => {
    const { sources, sourceOf } = mapSources(
      [
        { name: "NAA_walrus_phive", folder: "Orig_PHIVE" },
        { name: "NAA_walrus_spreg", folder: "Orig_SpatialRegu" },
        { name: "NAA_walrus_phive (DICOM)" },
        { name: "NAA_walrus_spreg (DICOM)" },
        { name: "NAA_Cr_ratio" },
      ],
      FITTERS,
    );
    expect(sources.map((s) => s.label)).toEqual([
      "PHIVE",
      "SpatialRegu",
      "WALRUS, PHIVE",
      "WALRUS, SpatialRegu",
      "Other maps",
    ]);
    expect(sourceOf.get("NAA_Cr_ratio")).toBe("other");
    expect(sourceOf.get("NAA_walrus_phive (DICOM)")).not.toBe(sourceOf.get("NAA_walrus_spreg (DICOM)"));
  });

  it("takes the suppression and fitter in the names as the sources of one-folder outputs", () => {
    const { sources, sourceOf } = mapSources(
      [
        { name: "proto_NAA" },
        { name: "proto_NAA_walrus_spreg" },
        { name: "proto_NAA_walrus_phive" },
        { name: "proto_NAA_crlb_walrus_phive (DICOM)" },
        { name: "proto_NAA_L2" },
      ],
      FITTERS,
    );
    expect(sources.map((s) => s.label)).toEqual(["WALRUS, PHIVE", "WALRUS, SpatialRegu", "L2", "no suppression"]);
    expect(sourceOf.get("proto_NAA_crlb_walrus_phive (DICOM)")).toBe(sourceOf.get("proto_NAA_walrus_phive"));
  });
});

describe("mapLabels", () => {
  it("drops the shared protocol prefix, the suppression and the fitter, and keeps the markers", () => {
    const labels = mapLabels([
      "csi_fid_proto_NAA_walrus_phive",
      "csi_fid_proto_NAA_crlb_walrus_phive",
      "csi_fid_proto_NAA_sd_walrus_phive (DICOM)",
      "csi_fid_proto_Glu_tCr_walrus_phive",
    ]).map((e) => e.label);
    expect(labels).toEqual(["Glu_tCr", "NAA", "NAA_CRLB", "NAA_SD (DICOM)"]);
  });

  it("drops the prefix the whole study shares, also from a source with one map", () => {
    const study = ["proto_NAA_walrus_phive", "proto_Cr_walrus_phive", "proto_NAA_L2", "B0map_Hz", "B0map_Hz (DICOM)"];
    const fitted = study.filter((n) => !n.startsWith("B0map"));
    expect(mapLabels(["proto_NAA_L2", "B0map_Hz", "B0map_Hz (DICOM)"], [fitted]).map((e) => e.label)).toEqual([
      "B0map_Hz",
      "B0map_Hz (DICOM)",
      "NAA",
    ]);
  });

  it("falls back to the source's own prefix when the study's maps share none", () => {
    const source = ["proto_NAA_walrus_phive", "proto_Cr_walrus_phive"];
    expect(mapLabels(source, [[...source, "NAA_tCr"], source]).map((e) => e.label)).toEqual(["Cr", "NAA"]);
  });

  it("keeps both names of tCho/tNAA, also when every map starts with tCho", () => {
    expect(mapLabels(["proto_tCho/tNAA_walrus", "proto_tNAA_walrus"]).map((e) => e.label)).toEqual([
      "tCho/tNAA",
      "tNAA",
    ]);
    const labels = mapLabels(["tCho_tNAA_walrus_phive", "tCho_crlb_walrus_phive"]);
    expect(labels.find((e) => e.name.startsWith("tCho_tNAA"))?.label).toBe("tCho_tNAA");
    expect(mapLabels(["tCho_tNAA_walrus", "tCho_tNAA_walrus (DICOM)", "tCho_tCr"]).map((e) => e.label)).toContain(
      "tCho_tNAA (DICOM)",
    );
  });

  it("names Part2's LCModel maps by metabolite alone", () => {
    expect(mapLabels(["Cr+PCr_walrus_lcmodel_clip", "Cr+PCr_sd_walrus_lcmodel_clip"]).map((e) => e.label)).toEqual([
      "Cr+PCr",
      "Cr+PCr_SD",
    ]);
  });
});

describe("studyMapSources", () => {
  it("takes each series' map folder from its first file", () => {
    const { sources, sourceOf } = studyMapSources(
      new Map([
        ["NAA_walrus_phive", [{ mapFolder: "Orig_PHIVE" }, {}]],
        ["B0map_Hz", [{}]],
      ]),
      FITTERS,
    );
    expect(sources).toEqual([{ key: "folder:Orig_PHIVE", label: "PHIVE" }]);
    expect(sourceOf.get("B0map_Hz")).toBe(EVERY_SOURCE);
  });

  it("gives no sources for no maps", () => {
    expect(studyMapSources(new Map(), FITTERS).sources).toEqual([]);
  });
});

describe("map source choices", () => {
  const fitted = studyMapSources(
    new Map([
      ["NAA_walrus_phive", [{}]],
      ["NAA_walrus_spreg", [{}]],
    ]),
    FITTERS,
  );
  const measured = studyMapSources(new Map([["B0map_Hz", [{}]]]), FITTERS);

  it("offers the maps' sources, then the spectra, masked first", () => {
    expect(sourceChoices(fitted, true, true).map((s) => s.key)).toEqual([
      "walrus|phive",
      "walrus|spreg",
      SPECTRA_MASKED_SOURCE,
      SPECTRA_SOURCE,
    ]);
    expect(sourceChoices(fitted, true, false).map((s) => s.key)).toEqual([
      "walrus|phive",
      "walrus|spreg",
      SPECTRA_SOURCE,
    ]);
    expect(sourceChoices(fitted, false, true).map((s) => s.key)).toEqual(["walrus|phive", "walrus|spreg"]);
  });

  it("offers the measured maps alone when no fitter made any", () => {
    expect(sourceChoices(measured, false, false)).toEqual([{ key: "measured", label: "Measured maps" }]);
    expect(sourceChoices(studyMapSources(new Map(), FITTERS), false, false)).toEqual([]);
  });

  it("shows the chosen source when offered, else the first, else none", () => {
    const choices = sourceChoices(fitted, true, false);
    expect(shownSource(choices, "walrus|spreg")).toBe("walrus|spreg");
    expect(shownSource(choices, "gone")).toBe("walrus|phive");
    expect(shownSource(choices, null)).toBe("walrus|phive");
    expect(shownSource([], "walrus|spreg")).toBeNull();
  });

  it("tells the spectra sources from the map sources", () => {
    expect(isSpectraSource(SPECTRA_SOURCE)).toBe(true);
    expect(isSpectraSource(SPECTRA_MASKED_SOURCE)).toBe(true);
    expect(isSpectraSource("walrus|phive")).toBe(false);
    expect(isSpectraSource(null)).toBe(false);
  });
});

describe("pickerEntries", () => {
  const names = ["Prot_NAA_walrus_phive", "Prot_Cr_walrus_phive", "Prot_NAA_walrus_spreg", "B0map_Hz"];
  const { sourceOf } = studyMapSources(new Map(names.map((n) => [n, [{}]])), FITTERS);

  it("lists the maps of the shown source and the measured maps, with short labels", () => {
    expect(pickerEntries(names, sourceOf, "walrus|phive")).toEqual([
      { name: "B0map_Hz", label: "B0map_Hz" },
      { name: "Prot_Cr_walrus_phive", label: "Cr" },
      { name: "Prot_NAA_walrus_phive", label: "NAA" },
    ]);
  });

  it("keeps a map's label across sources", () => {
    expect(pickerEntries(names, sourceOf, "walrus|spreg")).toEqual([
      { name: "B0map_Hz", label: "B0map_Hz" },
      { name: "Prot_NAA_walrus_spreg", label: "NAA" },
    ]);
  });

  it("lists only the measured maps for a spectra source", () => {
    expect(pickerEntries(names, sourceOf, SPECTRA_SOURCE).map((e) => e.name)).toEqual(["B0map_Hz"]);
  });
});

describe("spectralMaskMap", () => {
  it("takes an amplitude map of the first source and labels it with its source", () => {
    const names = ["NAA_walrus_phive", "NAA_walrus_phive_crlb", "NAA_walrus_spreg", "B0map_Hz"];
    const info = studyMapSources(new Map(names.map((n) => [n, [{}]])), FITTERS);
    expect(spectralMaskMap(names, info)).toEqual({ name: "NAA_walrus_phive", label: "NAA (WALRUS, PHIVE)" });
  });

  it("skips the clipped LCModel maps", () => {
    const maps = new Map([
      ["NAA_walrus_lcmodel_clip", [{ mapFolder: "QualityAndOutlier_Clip" }]],
      ["NAA_walrus_lcmodel", [{ mapFolder: "Orig" }]],
    ]);
    const info = studyMapSources(maps, FITTERS);
    expect(spectralMaskMap([...maps.keys()], info)?.name).toBe("NAA_walrus_lcmodel");
  });

  it("gives none without a fitted amplitude map", () => {
    const names = ["B0map_Hz"];
    expect(spectralMaskMap(names, studyMapSources(new Map([["B0map_Hz", [{}]]]), FITTERS))).toBeNull();
  });
});

describe("labels of concentration maps", () => {
  it("name the unit, never mM, and leave the water reference's maps alone", () => {
    const settings = { suppression: "_walrus", larmorHz: null, b0Corrected: false };
    const names = [
      "r/maps/Orig_SpatialRegu/NAA_amp_map.nii.gz",
      "r/maps/Orig_SpatialRegu/NAA_iu_map.nii.gz",
      "r/maps/Orig_SpatialRegu/NAA_mM_map.nii.gz",
      "r/maps/Orig_SpatialRegu/tCho_mM_map.nii.gz",
    ].map((p) => part1SeriesName(part1Role(p)!, settings, new Set(), { deepMaps: true })!);
    const labels = mapLabels([...names, "Water_amp_map", "molal_valid_map", "GM_fraction_map"]).map((e) => e.label);
    expect(labels).toEqual([
      "GM_fraction_map",
      "molal_valid_map",
      "NAA",
      "NAA (i.u.)",
      "NAA (mmol/kg)",
      "tCho (mmol/kg)",
      "Water_amp_map",
    ]);
    expect(labels.join(" ")).not.toMatch(/mM/);
  });
});
