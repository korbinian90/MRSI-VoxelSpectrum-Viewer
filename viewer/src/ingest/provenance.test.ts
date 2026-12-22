import { describe, it, expect } from "vitest";
import { parseIsmrmrdMeta } from "./dicomHead";
import {
  buildProvenance,
  fromDicom,
  fromMetaJson,
  fromNames,
  fromNiftiMrs,
  groupSeriesHistories,
  hasProvenance,
  versionFromImageComments,
  type DicomProvenanceFields,
  type NiftiMrsProvenance,
} from "./provenance";

// Fixtures follow what the pipeline writes: the ecode-44 header of a
// Spectra.mrs.nii.gz, the study meta.json of the same run, and the tags of a
// FIRE-produced DICOM as read back with pydicom.

const ECODE44: NiftiMrsProvenance = {
  conversionMethod: "deepMRSI",
  processingApplied: [
    {
      Time: "2026-09-11T10:05:18+00:00",
      Program: "deepMRSI",
      Version: "0.1",
      Method: "Coil combination",
      Details: "MUSICAL (mrs_utils.coil_combine)",
    },
    {
      Time: "2026-09-11T10:05:18+00:00",
      Program: "deepMRSI",
      Version: "0.1",
      Method: "B0 correction",
      Details: "applied by the caller before this pipeline",
    },
    {
      Time: "2026-09-11T10:05:18+00:00",
      Program: "deepMRSI",
      Version: "0.1",
      Method: "Spectral fitting",
      Details: "gpufit, 7T basis set",
    },
    {
      Time: "2026-09-11T10:05:18+00:00",
      Program: "deepMRSI",
      Version: "0.1",
      Method: "Brain masking",
      Details: "external mask",
    },
  ],
};

const META_JSON = {
  deep_crt_mrsi_version: "0.1",
  walinet_applied: false,
  lipidSuppression_beta: 0.0,
  ConversionMethod: "deepMRSI",
  SoftwareVersions: "0.1",
  OriginalFile: ["example_csi.dat"],
  ProcessingApplied: ECODE44.processingApplied,
  settings: {
    route: "offline",
    fitting_requested: "gpufit",
    fitting_resolved: "gpufit",
    gpufit_basis: "7T",
    walinet: false,
    walinet_model: "7T_Final",
    b0_correction: true,
    b0_corrected: true,
    lipidSuppression_beta: 0.0,
  },
};

/** A map DICOM: the scanner reconstruction forwards the pipeline's ImageComments. */
const DICOM_MAP: DicomProvenanceFields = {
  seriesDescription: "2d_all_off_NAA_walinet",
  imageType: ["ORIGINAL", "PRIMARY", "M", "NONE"],
  imageComments: "MRSI pipeline (not for clinical use) | Deep-CRT-MRSI-1.4",
  softwareVersions: "syngo MR XA60",
  processingHistory: ["ICE", "FIRE", "WALINET"],
  pipelineImageComments: "MRSI pipeline (not for clinical use) | Deep-CRT-MRSI-1.4",
  sequenceDescriptionAdditional: "NAA_walinet",
};

/** A spectra DICOM: the scanner reconstruction replaced ImageComments with its own string. */
const DICOM_SPECTRA: DicomProvenanceFields = {
  seriesDescription: "2d_all_off_Spectra",
  imageType: ["ORIGINAL", "PRIMARY", "SPECTROSCOPY", "NONE"],
  imageComments: "DEEP_CRT_MRSI dev | git local | recon + FIRE",
  processingHistory: ["ICE", "FIRE"],
  pipelineImageComments: "MRSI pipeline (not for clinical use) | Deep-CRT-MRSI-dev",
  sequenceDescriptionAdditional: "Spectra",
};

const ISMRMRD_XML = `<?xml version="1.0"?>
<ismrmrdMeta>
\t<meta>
\t\t<name>DataRole</name>
\t\t<value>Quantitative</value>
\t</meta>
\t<meta>
\t\t<name>ImageComments</name>
\t\t<value>MRSI pipeline (not for clinical use) | Deep-CRT-MRSI-dev</value>
\t</meta>
\t<meta>
\t\t<name>ImageProcessingHistory</name>
\t\t<value>ICE</value>
\t\t<value>FIRE</value>
\t\t<value>WALINET</value>
\t</meta>
\t<meta>
\t\t<name>SequenceDescriptionAdditional</name>
\t\t<value>NAA_walinet</value>
\t</meta>
</ismrmrdMeta>
`;

describe("fromNiftiMrs", () => {
  it("keeps the steps in order with program, version and details", () => {
    const r = fromNiftiMrs(ECODE44);
    expect(r.steps.map((s) => s.method)).toEqual([
      "Coil combination",
      "B0 correction",
      "Spectral fitting",
      "Brain masking",
    ]);
    expect(r.steps[0]).toMatchObject({ program: "deepMRSI", version: "0.1" });
    expect(r.steps[2].details).toBe("SpatialRegu, 7T basis set");
  });

  it("derives the flags the step list states", () => {
    const { flags } = fromNiftiMrs(ECODE44);
    expect(flags.b0Corrected).toBe(true);
    expect(flags.fitter).toBe("SpatialRegu");
    expect(flags.basis).toBe("7T");
    expect(flags.pipelineVersion).toBe("deepMRSI 0.1");
    // No suppression step in the list: the header does not say either way.
    expect(flags.waterLipidRemoval).toBeUndefined();
  });

  // Builds before the rename wrote WALINET for WALRUS.
  it.each(["WALRUS", "WALINET"])("reads a %s step as the WALRUS water and lipid removal", (name) => {
    const { flags, steps } = fromNiftiMrs({
      processingApplied: [
        { Method: "Water and lipid removal", Details: `${name} model 7T_Final, checkpoint a1b2c3d4` },
      ],
    });
    expect(flags.waterLipidRemoval).toBe("WALRUS model 7T_Final, checkpoint a1b2c3d4");
    expect(steps[0].details).toBe("WALRUS model 7T_Final, checkpoint a1b2c3d4");
  });

  it("keeps a model directory that only contains the old name", () => {
    const { steps } = fromNiftiMrs({
      processingApplied: [{ Method: "Water and lipid removal", Details: "WALRUS model WALINET_7T" }],
    });
    expect(steps[0].details).toBe("WALRUS model WALINET_7T");
  });
});

// Current builds write phive and spatialregu; earlier ones wrote dlfit and gpufit.
const FITTER_NAMES = [
  ["phive", "PHIVE"],
  ["dlfit", "PHIVE"],
  ["PHIVE", "PHIVE"],
  ["spatialregu", "SpatialRegu"],
  ["gpufit", "SpatialRegu"],
  ["SpatialRegu", "SpatialRegu"],
];

describe("fitter names in the records", () => {
  it.each(FITTER_NAMES)("reads a %s step as %s", (name, outward) => {
    const { flags, steps } = fromNiftiMrs({
      processingApplied: [{ Method: "Spectral fitting", Details: `${name}, 7T basis set` }],
    });
    expect(steps[0].details).toBe(`${outward}, 7T basis set`);
    expect(flags).toMatchObject({ fitter: outward, basis: "7T" });
  });

  it.each(FITTER_NAMES)("reads fitting_resolved %s as %s", (name, outward) => {
    expect(fromMetaJson({ settings: { fitting_resolved: name } }).flags.fitter).toBe(outward);
  });

  it("shows one name for a study with gpufit in its steps and spatialregu in its settings", () => {
    const processingApplied = [{ Method: "Spectral fitting", Details: "gpufit, 7T basis set" }];
    const metaJson = {
      ProcessingApplied: processingApplied,
      settings: { fitting_resolved: "spatialregu", spatialregu_basis: "7T" },
    };
    for (const niftiMrs of [null, { processingApplied }]) {
      const { flags, steps } = buildProvenance({ metaJson, niftiMrs });
      expect(flags).toMatchObject({ fitter: "SpatialRegu", basis: "7T" });
      expect(steps[0].details).toBe("SpatialRegu, 7T basis set");
    }
  });

  it("keeps a skipped fit and a run of both fitters", () => {
    expect(fromMetaJson({ settings: { fitting_resolved: "off" } }).flags.fitter).toBe("none");
    expect(fromMetaJson({ settings: { fitting_resolved: "both" } }).flags.fitter).toBe("both");
  });
});

describe("fromMetaJson", () => {
  it.each(["spatialregu_basis", "gpufit_basis"])("reads the basis set from %s on its own", (key) => {
    expect(fromMetaJson({ settings: { [key]: "7T" } }).flags.basis).toBe("7T");
  });

  it("prefers spatialregu_basis where both spellings are present", () => {
    const settings = { gpufit_basis: "3T", spatialregu_basis: "7T" };
    expect(fromMetaJson({ settings }).flags.basis).toBe("7T");
  });

  it("takes the flags from the resolved settings", () => {
    const { flags, steps } = fromMetaJson(META_JSON);
    expect(steps).toHaveLength(4);
    expect(flags).toEqual({
      b0Corrected: true,
      waterLipidRemoval: "none",
      fitter: "SpatialRegu",
      basis: "7T",
      pipelineVersion: "deepMRSI 0.1",
      sourceFile: "example_csi.dat",
      gitState: undefined,
    });
  });

  it("names the WALRUS model and the L2 beta", () => {
    expect(fromMetaJson({ settings: { walrus: true, walrus_model: "7T_Final" } }).flags.waterLipidRemoval).toBe(
      "WALRUS model 7T_Final",
    );
    expect(fromMetaJson({ settings: { walrus: false, lipidSuppression_beta: 1e-5 } }).flags.waterLipidRemoval).toBe(
      "L2, beta=0.00001",
    );
  });

  // Current builds write walrus keys; studies from before the rename carry walinet.
  it.each(["walrus", "walinet"])("reads the %s keys on their own", (k) => {
    const removal = (meta: unknown) => fromMetaJson(meta).flags.waterLipidRemoval;
    expect(removal({ settings: { [k]: true, [`${k}_model`]: "7T_Final" } })).toBe("WALRUS model 7T_Final");
    expect(removal({ settings: { [k]: false } })).toBe("none");
    expect(removal({ [`${k}_applied`]: true })).toBe("WALRUS");
    expect(removal({ [`${k}_applied`]: false })).toBe("none");
  });

  it("prefers the walrus key where both spellings are present", () => {
    const removal = (meta: unknown) => fromMetaJson(meta).flags.waterLipidRemoval;
    expect(removal({ settings: { walrus: false, walinet: true, walinet_model: "7T_Final" } })).toBe("none");
    expect(
      removal({
        settings: { walrus: true, walinet: false, walrus_model: "7T_v2", walinet_model: "7T_Final" },
      }),
    ).toBe("WALRUS model 7T_v2");
    expect(removal({ walrus_applied: true, walinet_applied: false })).toBe("WALRUS");
    expect(removal({ walrus_applied: false, walinet_applied: true })).toBe("none");
    // A model under the former name still names the model.
    expect(removal({ settings: { walrus: true, walinet_model: "7T_Final" } })).toBe("WALRUS model 7T_Final");
    // The settings beat the top-level record, whatever the spelling.
    expect(removal({ settings: { walinet: true }, walrus_applied: false })).toBe("WALRUS");
  });

  it("says nothing for a document without provenance keys", () => {
    const { flags, steps } = fromMetaJson({ SpectrometerFrequency: [297.22] });
    expect(steps).toEqual([]);
    expect(Object.values(flags).every((v) => v === undefined)).toBe(true);
  });
});

describe("parseIsmrmrdMeta", () => {
  it("returns every name with all its values", () => {
    const m = parseIsmrmrdMeta(ISMRMRD_XML);
    expect(m.get("ImageProcessingHistory")).toEqual(["ICE", "FIRE", "WALINET"]);
    expect(m.get("SequenceDescriptionAdditional")).toEqual(["NAA_walinet"]);
    expect(m.get("ImageComments")).toEqual(["MRSI pipeline (not for clinical use) | Deep-CRT-MRSI-dev"]);
  });
});

describe("versionFromImageComments", () => {
  it("extracts the Deep-CRT-MRSI version token", () => {
    expect(versionFromImageComments(DICOM_MAP.imageComments)).toBe("Deep-CRT-MRSI 1.4");
    expect(versionFromImageComments("Deep-CRT-MRSI-dev")).toBe("Deep-CRT-MRSI dev");
    expect(versionFromImageComments(DICOM_SPECTRA.imageComments)).toBeUndefined();
  });

  it("keeps a version that holds spaces, up to the next separator", () => {
    expect(
      versionFromImageComments("MRSI pipeline (not for clinical use) | Deep-CRT-MRSI-2026-09-14 main 1a2b3c4"),
    ).toBe("Deep-CRT-MRSI 2026-09-14 main 1a2b3c4");
  });
});

// Current builds: one token per step, here one run seen from three series.
const V = "version:Deep-CRT-MRSI-dev";
const HISTORY_SPREG = [
  "ICE",
  "FIRE",
  "B0:iMUSICAL,applied,-3.0Hz",
  "WALRUS:7T_Final@a1b2c3d4,297.2MHz",
  "L2:off",
  "fit:SpatialRegu,basis=7T@297.22MHz,unc=sd",
  V,
];
const HISTORY_PHIVE = [...HISTORY_SPREG.slice(0, 5), "fit:PHIVE,basis=alt-7T@297.22MHz,unc=crlb", V];
const HISTORY_SPECTRA = [...HISTORY_SPREG.slice(0, 5), "fit:off,unfitted-series", V];

describe("fromDicom", () => {
  it("turns the processing history into steps and reads the version", () => {
    const r = fromDicom(DICOM_MAP);
    // An older build: WALINET is the former name of WALRUS.
    expect(r.steps.map((s) => s.method)).toEqual(["ICE", "FIRE", "WALRUS"]);
    expect(r.steps[2].details).toBe("water and lipid removal");
    expect(r.flags.waterLipidRemoval).toBe("WALRUS");
    expect(r.flags.pipelineVersion).toBe("Deep-CRT-MRSI 1.4");
    expect(r.flags.b0Corrected).toBeUndefined();
    expect(r.flags.fitter).toBeUndefined();
  });

  it("falls back to the pipeline's copy when the reconstruction overwrote ImageComments", () => {
    const r = fromDicom(DICOM_SPECTRA);
    expect(r.flags.pipelineVersion).toBe("Deep-CRT-MRSI dev");
    expect(r.flags.waterLipidRemoval).toBe("none");
  });

  it("reads the version off the history list of older builds", () => {
    const r = fromDicom({ processingHistory: ["ICE", "FIRE", "Deep-CRT-MRSI-dev"] });
    expect(r.flags.pipelineVersion).toBe("Deep-CRT-MRSI dev");
  });

  it.each(["WALRUS", "WALINET"])("does not list the version token of an older map as a step (%s)", (name) => {
    // As an older FIRE build wrote it on every map.
    const r = fromDicom({
      processingHistory: ["ICE", "FIRE", name, "Deep-CRT-MRSI-2026-09-14 main 1a2b3c4"],
    });
    expect(r.steps.map((s) => s.method)).toEqual(["ICE", "FIRE", "WALRUS"]);
    expect(r.flags.waterLipidRemoval).toBe("WALRUS");
    expect(r.flags.pipelineVersion).toBe("Deep-CRT-MRSI 2026-09-14 main 1a2b3c4");
  });

  it("reads the flags a per-step record states", () => {
    const r = fromDicom({ processingHistory: HISTORY_SPREG });
    expect(r.steps).toEqual([]);
    expect(r.flags).toEqual({
      b0Corrected: true,
      waterLipidRemoval: "WALRUS model 7T_Final",
      fitter: "SpatialRegu",
      basis: "7T at 297.22 MHz",
      pipelineVersion: "Deep-CRT-MRSI dev",
    });
  });

  it("reads a per-step record that names WALRUS by its former name", () => {
    const old = HISTORY_SPREG.map((t) => t.replace(/^WALRUS:/, "WALINET:"));
    expect(old[3]).toBe("WALINET:7T_Final@a1b2c3d4,297.2MHz");
    expect(fromDicom({ processingHistory: old }).flags).toEqual(fromDicom({ processingHistory: HISTORY_SPREG }).flags);
  });

  it("reads absent steps as no, not as unknown", () => {
    const r = fromDicom({
      processingHistory: [
        "ICE",
        "FIRE",
        "B0:none,not-applied-no-reference",
        "WALRUS:off,protocol",
        "L2:off",
        "fit:off,protocol",
        V,
      ],
    });
    expect(r.flags).toMatchObject({ b0Corrected: false, waterLipidRemoval: "none", fitter: "none" });
  });

  it("leaves unrecorded steps open", () => {
    const r = fromDicom({
      processingHistory: [
        "ICE",
        "FIRE",
        "B0:unknown,not-recorded",
        "WALRUS:off,branch",
        "L2:0.1",
        "fit:unknown,not-recorded",
        V,
      ],
    });
    expect(r.flags.b0Corrected).toBeUndefined();
    expect(r.flags.fitter).toBeUndefined();
    expect(r.flags.waterLipidRemoval).toBe("L2, beta=0.1");
  });
});

describe("groupSeriesHistories", () => {
  it("groups the series on display by identical records, in order", () => {
    const groups = groupSeriesHistories([
      { role: "map", name: "NAA_walrus_spreg", history: HISTORY_SPREG },
      { role: "fit", name: "Fits_walrus_spreg", history: HISTORY_SPREG },
      { role: "spectrum", name: "Spectra_walrus", history: HISTORY_SPECTRA },
      { role: "baseline", name: "Baselines_walrus_spreg", history: HISTORY_SPREG },
      { role: "compare", name: "Fits_walrus_phive", history: HISTORY_PHIVE },
    ]);
    expect(groups.map((g) => g.members.map((m) => m.name))).toEqual([
      ["NAA_walrus_spreg", "Fits_walrus_spreg", "Baselines_walrus_spreg"],
      ["Spectra_walrus"],
      ["Fits_walrus_phive"],
    ]);
    expect(groups[0].members[1]).toEqual({ role: "fit", name: "Fits_walrus_spreg" });
    expect(groups[1].history.steps.at(-1)).toMatchObject({
      key: "fit",
      state: "off",
      reason: "unfitted-series",
    });
  });

  it("leaves out series of older builds and series without a record", () => {
    expect(
      groupSeriesHistories([
        { role: "map", name: "NAA_walinet", history: ["ICE", "FIRE", "WALINET", "Deep-CRT-MRSI-dev"] },
        { role: "spectrum", name: "Spectra", history: undefined },
        { role: "fit", name: "Fits", history: [] },
      ]),
    ).toEqual([]);
  });
});

describe("fromNames", () => {
  // Current builds write _walrus; builds before the rename wrote _walinet.
  it.each(["walrus", "walinet"])("reads the suppression and fitter tokens (_%s)", (w) => {
    expect(fromNames(["Spectra", `Spectra_${w}`, `NAA_crlb_${w}`]).flags).toEqual({
      waterLipidRemoval: "WALRUS",
    });
    expect(fromNames(["Spectra_L2", "NAA_L2"]).flags.waterLipidRemoval).toBe("L2");
    expect(fromNames([`NAA_sd_${w}_spreg`]).flags.fitter).toBe("SpatialRegu");
    expect(fromNames([`NAA/tCr_${w}_phive`]).flags.fitter).toBe("PHIVE");
  });

  it("takes an SD map for SpatialRegu, which alone writes one", () => {
    expect(fromNames(["NAA_walrus", "NAA_sd_walrus"]).flags.fitter).toBe("SpatialRegu");
    expect(fromNames(["NAA_walrus", "NAA_crlb_walrus"]).flags.fitter).toBeUndefined();
  });

  it("reports no suppression when no name carries a suffix", () => {
    expect(fromNames(["Spectra", "NAA", "NAA_crlb"]).flags.waterLipidRemoval).toBe("none");
    expect(fromNames([]).flags).toEqual({});
  });
});

describe("buildProvenance", () => {
  it("merges with nifti-mrs > meta.json > dicom > name", () => {
    const rec = buildProvenance({
      niftiMrs: { processingApplied: [{ Method: "Water and lipid removal", Details: "WALRUS model X" }] },
      metaJson: META_JSON,
      dicom: DICOM_MAP,
      names: ["Spectra_L2"],
    });
    expect(rec.source).toBe("nifti-mrs");
    // The header's own step list wins over the (longer) meta.json list.
    expect(rec.steps.map((s) => s.method)).toEqual(["Water and lipid removal"]);
    expect(rec.flags.waterLipidRemoval).toBe("WALRUS model X");
    // Gaps the header left are filled from meta.json, not from the DICOM.
    expect(rec.flags.pipelineVersion).toBe("deepMRSI 0.1");
    expect(rec.flags.b0Corrected).toBe(true);
    expect(rec.notRecorded).toEqual(["git state"]);
  });

  it("does not give the unsuppressed series the run's WALRUS setting", () => {
    // meta.json describes the run, which also produced the WALRUS series.
    const run = { ...META_JSON, settings: { ...META_JSON.settings, walinet: true } };
    const raw = buildProvenance({ metaJson: run, names: ["Spectra"], variant: "raw" });
    expect(raw.flags.waterLipidRemoval).toBe("none");
    for (const name of ["Spectra_walrus", "Spectra_walinet"]) {
      const shown = buildProvenance({ metaJson: run, names: [name], variant: "walrus" });
      expect(shown.flags.waterLipidRemoval).toBe("WALRUS model 7T_Final");
    }
  });

  it("keeps a pre-rename NIfTI-MRS WALINET step for the WALRUS series", () => {
    const shown = buildProvenance({
      metaJson: {
        ProcessingApplied: [{ Method: "Water and lipid removal", Details: "WALINET model 7T_Final" }],
      },
      names: ["Spectra_walinet"],
      variant: "walrus",
    });
    expect(shown.flags.waterLipidRemoval).toBe("WALRUS model 7T_Final");
  });

  it("lists what a DICOM study cannot say", () => {
    const rec = buildProvenance({ dicom: DICOM_MAP, names: ["Spectra_walinet", "NAA_walinet"] });
    expect(rec.source).toBe("dicom");
    expect(rec.flags).toEqual({ waterLipidRemoval: "WALRUS", pipelineVersion: "Deep-CRT-MRSI 1.4" });
    expect(rec.notRecorded).toEqual(["B0 correction", "fitter", "basis set", "source file", "git state"]);
  });

  it("uses the names when nothing else is there", () => {
    const rec = buildProvenance({ names: ["Spectra", "NAA"] });
    expect(rec.source).toBe("name");
    expect(rec.steps).toEqual([]);
    expect(rec.flags).toEqual({ waterLipidRemoval: "none" });
    expect(hasProvenance(rec)).toBe(true);
  });

  it("is empty for an empty study", () => {
    const rec = buildProvenance({});
    expect(hasProvenance(rec)).toBe(false);
    expect(rec.notRecorded).toHaveLength(7);
    expect(rec.series).toEqual([]);
  });

  it("keeps per-series records and does not call their steps unrecorded", () => {
    const rec = buildProvenance({
      dicom: { processingHistory: HISTORY_SPREG, pipelineImageComments: "x | Deep-CRT-MRSI-dev" },
      names: ["Spectra_walrus", "NAA_walrus_spreg"],
      series: [
        { role: "map", name: "NAA_walrus_spreg", history: HISTORY_SPREG },
        { role: "spectrum", name: "Spectra_walrus", history: HISTORY_SPECTRA },
      ],
    });
    expect(rec.source).toBe("dicom");
    expect(rec.steps).toEqual([]);
    expect(rec.series).toHaveLength(2);
    expect(rec.notRecorded).toEqual(["source file", "git state"]);
    expect(hasProvenance(rec)).toBe(true);
  });

  it("shows the DICOM record as one series when no series list is given", () => {
    const rec = buildProvenance({
      dicom: { processingHistory: HISTORY_PHIVE, sequenceDescriptionAdditional: "NAA_walrus_phive" },
    });
    expect(rec.series.map((s) => s.members)).toEqual([[{ role: "series", name: "NAA_walrus_phive" }]]);
  });

  it("reads an older DICOM study as before, with no per-series records", () => {
    const rec = buildProvenance({
      dicom: { processingHistory: ["ICE", "FIRE", "WALINET"] },
      names: ["Spectra_walinet"],
      series: [{ role: "spectrum", name: "Spectra_walinet", history: ["ICE", "FIRE", "WALINET"] }],
    });
    expect(rec.series).toEqual([]);
    expect(rec.steps.map((s) => s.method)).toEqual(["ICE", "FIRE", "WALRUS"]);
    expect(rec.notRecorded).toContain("fitter");
  });
});
