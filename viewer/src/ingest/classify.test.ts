import { describe, it, expect } from "vitest";
import {
  classify,
  group,
  groupFilesByStudy,
  crossCheckStudy,
  firstDicomFile,
  stripProtocol,
  type ClassifiedFile,
} from "./classify";
import { seriesNameOf } from "./variants";
import { archiveFile, tarGzBytes, zipBytes } from "./archiveFixture";
import { ascii, bytes, el, elLong, fileFromBytes, part10, sq1, sqItem } from "./dicomFixture";

/** A Part1 / LCModel study folder, as Part1 writes it. */
const PART1 = [
  "chain/spectra/CoordFiles/NoName_x07_y07_z03.coord",
  "chain/spectra/CoordFiles/NoName_x08_y07_z03.coord",
  "chain/spectra/NoName_x07_y07_z03.table",
  "chain/spectra/NoName_x07_y07_z03.ps",
  "chain/maps/magnitude.mnc",
  "chain/maps/csi_template.mnc",
  "chain/maps/mask.raw",
  "chain/CombinedCSI.mat",
  "chain/Parameters.mat",
  "chain/log.txt",
];

function classifyPart1() {
  return classify(PART1.map((p) => makeFile(p.split("/").pop()!, p)));
}

/** Build a File carrying a webkitRelativePath (read-only native prop). */
function makeFile(name: string, relPath?: string): File {
  const f = new File([], name);
  Object.defineProperty(f, "webkitRelativePath", {
    value: relPath ?? name,
    configurable: true,
  });
  return f;
}

describe("classify (name-based fast path)", () => {
  // Current builds write _walrus; builds before the rename wrote _walinet.
  it.each(["walrus", "walinet"])("classifies MRSpectroscopy DICOMs to the short array vocabulary (_%s)", async (w) => {
    const [r] = await classify([makeFile(`MRSpectroscopy_csi_fid_v1_Spectra_${w}_00001.dcm`)]);
    expect(r.category).toBe("spectroscopy-dicom");
    expect(r.arrayName).toBe(`Spectra_${w}`);
  });

  it("finds the raw spectra series of a reconstruction-only export in either case", async () => {
    const res = await classify([
      makeFile("MRSpectroscopy_csi_fid_v1_spectra_00012.dcm"),
      makeFile("MRSpectroscopy_csi_fid_v1_Spectra_00013.dcm"),
      makeFile("MRSpectroscopy_proto_spectra_window_walrus_00014.dcm"),
    ]);
    expect(res.map((r) => [r.category, r.arrayName])).toEqual([
      ["spectroscopy-dicom", "Spectra"],
      ["spectroscopy-dicom", "Spectra"],
      ["spectroscopy-dicom", "Spectra_window_walrus"],
    ]);
  });

  it("keeps a spectra series outside the vocabulary under its own name", async () => {
    const [r] = await classify([makeFile("MRSpectroscopy_proto_Spectra_tmppca_00003.dcm")]);
    expect(r.category).toBe("spectroscopy-dicom");
    expect(r.arrayName).toBe("proto_Spectra_tmppca");
  });

  it("classifies windowed spectra DICOMs", async () => {
    const [r] = await classify([makeFile("MRSpectroscopy_proto_Spectra_window_L2_00007.dcm")]);
    expect(r.category).toBe("spectroscopy-dicom");
    expect(r.arrayName).toBe("Spectra_window_L2");
  });

  it("keeps the fitter token of a series fitted by both fitters", async () => {
    // The protocol part is cut short to fit SeriesDescription's 64 characters.
    const [r, current] = await classify([
      makeFile("MRSpectroscopy_csi_fid_SampleCrt_Prev1_02Test15_Wa_Spectra_window_walinet_phive_00092.dcm"),
      makeFile("MRSpectroscopy_csi_fid_SampleCrt_Prev1_02Test15_Wat_Spectra_window_walrus_phive_00092.dcm"),
    ]);
    expect(r.arrayName).toBe("Spectra_window_walinet_phive");
    expect(current.arrayName).toBe("Spectra_window_walrus_phive");
  });

  it("splits EnhancedMRImage into map vs anatomical by name token", async () => {
    const [map, anat] = await classify([
      makeFile("EnhancedMRImage_proto_NAA_CRLB_00001.dcm"),
      makeFile("EnhancedMRImage_proto_PatrefImage_00002.dcm"),
    ]);
    expect(map.category).toBe("map-dicom");
    expect(map.arrayName).toBe("proto_NAA_CRLB");
    expect(anat.category).toBe("anatomical-dicom");
    expect(anat.arrayName).toBe("proto_PatrefImage");
  });

  it("classifies NIfTI by stem", async () => {
    const res = await classify([
      makeFile("Spectra_walinet.nii.gz"),
      makeFile("PatrefImage.nii"),
      makeFile("NAA_amplitude.nii.gz"),
    ]);
    expect(res.map((r) => r.category)).toEqual(["spectra-nifti", "anatomical-nifti", "map-nifti"]);
    expect(res[0].arrayName).toBe("Spectra_walinet");
  });

  it("recognizes sidecars and ignores junk", async () => {
    const res = await classify([
      makeFile("meta.json"),
      makeFile("Spectra_walinet.grid.json"),
      makeFile("scan.icehead"),
    ]);
    expect(res[0].category).toBe("meta-json");
    expect(res[1].category).toBe("grid-sidecar");
    expect(res[1].arrayName).toBe("Spectra_walinet");
    expect(res[2].category).toBe("ignored");
  });
});

describe("classify (Part2's MINC maps)", () => {
  it("reads a MINC map, and the NIfTI instead when Part2 wrote both", async () => {
    const paths = [
      "run/maps/Orig/NAA_amp_map.mnc",
      "run/maps/Orig/Glu_amp_map.mnc",
      "run/maps/Orig/Glu_amp_map.nii",
      "run/maps/Orig/registered_Glu_amp_map.mnc",
      "run/maps/csi_template.mnc",
    ];
    const res = await classify(paths.map((p) => makeFile(p.split("/").pop()!, p)));
    expect(res.map((r) => [r.category, r.arrayName])).toEqual([
      ["map-nifti", "NAA"],
      ["ignored", undefined],
      ["map-nifti", "Glu"],
      ["ignored", undefined],
      ["grid-template", undefined],
    ]);
  });
});

describe("classify (Part1 / LCModel layout)", () => {
  it("classifies the per-voxel LCModel output", async () => {
    const [coord, , table] = await classifyPart1();
    expect(coord.category).toBe("lcmodel-coord");
    expect(coord.arrayName).toBe("NoName_x07_y07_z03");
    expect(table.category).toBe("lcmodel-table");
    expect(table.arrayName).toBe("NoName_x07_y07_z03");
  });

  it("ignores the companions nothing in the stack reads", async () => {
    const res = await classifyPart1();
    const ignored = res.filter((r) => r.category === "ignored").map((r) => r.file.name);
    expect(ignored).toEqual(["NoName_x07_y07_z03.ps", "magnitude.mnc", "mask.raw", "CombinedCSI.mat", "log.txt"]);
  });

  it("ignores per-voxel LCModel control files without reading them", async () => {
    // A study holds one per fitted voxel, so reaching the DICOM header
    // fallback would cost thousands of reads.
    const f = makeFile("NoName_x07_y07_z03.control");
    let reads = 0;
    Object.defineProperty(f, "arrayBuffer", {
      value: () => {
        reads++;
        return Promise.resolve(new ArrayBuffer(0));
      },
      configurable: true,
    });
    const res = await classify([f]);
    expect(res[0].category).toBe("ignored");
    expect(reads).toBe(0);
  });

  it("keeps Parameters.mat and the grid template, the geometry the layout ships", async () => {
    const study = group(await classifyPart1());
    expect(study.lcmodelParams?.file.name).toBe("Parameters.mat");
    expect(study.gridTemplates.map((cf) => cf.file.name)).toEqual(["csi_template.mnc"]);
    expect(study.lcmodelCoords.length).toBe(2);
    expect(study.lcmodelTables.length).toBe(1);
  });

  it("groups a NIfTI study with no LCModel output", async () => {
    const nifti = group(await classify(["Spectra.nii.gz", "PatrefImage.nii.gz", "meta.json"].map((n) => makeFile(n))));
    expect(nifti.lcmodelCoords).toEqual([]);
    expect(nifti.lcmodelParams).toBeNull();
  });

  it("surfaces both layouts when one folder holds both", async () => {
    // Part1 writes its CoordFiles under the same spectra/ directory a NIfTI
    // bundle uses, so a folder can carry real series AND per-voxel fits. The
    // .coord files do not hide the series: group reports both and the loader
    // chooses (see chooseSpectralSource).
    const mixed = group(
      await classify(
        ["chain/spectra/Spectra.nii", "chain/spectra/CoordFiles/NoName_x02_y02_z01.coord"].map((rel) =>
          makeFile(rel.split("/").pop()!, rel),
        ),
      ),
    );
    expect([...mixed.spectra.keys()]).toEqual(["Spectra"]);
    expect(mixed.lcmodelCoords.length).toBe(1);
  });

  it("keeps the two-deep CoordFiles subfolder in one study", async () => {
    // The generic study-dir rule, the third path segment from the end, gives
    // "spectra" for spectra/CoordFiles/*.coord; these coords still join maps/
    // and the study root.
    const pkgs = groupFilesByStudy(await classifyPart1());
    expect(pkgs.length).toBe(1);
    expect(pkgs[0].name).toBe("chain");
  });

  it("takes an archive for its .coord entries and names one it cannot read", async () => {
    const coord = { path: "NoName_x01_y01_z01.coord", data: "c" };
    const files = [
      archiveFile(zipBytes([coord]), "cohort/run/spectra/CoordFiles.zip"),
      archiveFile(zipBytes([{ path: "notes.txt", data: "n" }]), "cohort/run/other.zip"),
      archiveFile(tarGzBytes([coord]), "cohort/run/UsedSourcecode_Part1.tar.gz"),
      archiveFile(new Uint8Array(40), "cohort/run/broken.tgz"),
      makeFile("Parameters.mat", "cohort/run/Parameters.mat"),
    ];
    const res = await classify(files);
    expect(res.map((r) => r.category)).toEqual(["lcmodel-archive", "ignored", "ignored", "ignored", "lcmodel-params"]);
    expect(res[0].coordArchive).toEqual({
      coords: 1,
      paths: ["cohort/run/spectra/CoordFiles/NoName_x01_y01_z01.coord"],
    });
    const study = group(res);
    expect(study.lcmodelArchives.map((cf) => cf.file.name)).toEqual(["CoordFiles.zip"]);
    expect(study.ignored).toBe(2);
    expect(study.unreadable).toEqual([expect.stringMatching(/^broken\.tgz: /)]);
    expect(groupFilesByStudy(res).map((p) => p.name)).toEqual(["run"]);
  });

  it("keeps coords that an archive puts below spectra/ in the run's study", async () => {
    const zip = zipBytes([{ path: "CoordFiles/NoName_x01_y01_z01.coord", data: "c" }]);
    const res = await classify([
      archiveFile(zip, "run/spectra/coords.zip"),
      makeFile("Parameters.mat", "run/Parameters.mat"),
      makeFile("csi_template.nii", "run/maps/csi_template.nii"),
    ]);
    expect(groupFilesByStudy(res).map((p) => p.name)).toEqual(["run"]);
  });

  it("puts a zipped run folder in the study of the run it holds", async () => {
    const zip = zipBytes([{ path: "run/spectra/CoordFiles/NoName_x01_y01_z01.coord", data: "c" }]);
    const res = await classify([
      archiveFile(zip, "cohort/run.zip"),
      makeFile("Parameters.mat", "cohort/run/Parameters.mat"),
    ]);
    expect(groupFilesByStudy(res).map((p) => p.name)).toEqual(["run"]);
  });

  it("keeps Part2's folders under maps/ in the run's study", async () => {
    const paths = [
      "run/maps/Orig/NAA_amp_map.mnc",
      "run/maps/Segmentation/magnitude_resamToCsi_bet.nii.gz",
      "run/maps/Masks/brain_mask.mnc",
      "run/maps/magnitude.nii.gz",
      "run/Parameters.mat",
    ];
    const pkgs = groupFilesByStudy(await classify(paths.map((p) => makeFile(p.split("/").pop()!, p))));
    expect(pkgs.map((p) => p.name)).toEqual(["run"]);
  });

  it("leaves out a FIRE run's steps/ when its results are there", async () => {
    const results = ["Spectra_walrus.nii.gz", "NAA_walrus.nii.gz"].map((n) => makeFile(n, `run/rep_1/${n}`));
    const steps = ["csi.nii.gz", "musical_uncombined.nii.gz"].map((n) => makeFile(n, `run/steps/rep_1/${n}`));
    const res = await classify([...steps, ...results]);
    expect(res.map((r) => r.category)).toEqual(["ignored", "ignored", "spectra-nifti", "map-nifti"]);
    expect(groupFilesByStudy(res).map((p) => p.name)).toEqual(["run"]);
    // steps/ on its own is still read, and so is a repetition without results.
    expect((await classify(steps)).every((r) => r.category !== "ignored")).toBe(true);
    const rep2 = makeFile("csi.nii.gz", "run/steps/rep_2/csi.nii.gz");
    expect((await classify([rep2, ...results]))[0].category).not.toBe("ignored");
  });

  it("opens the study with spectra first, whatever order the browser lists", async () => {
    // A FIRE standalone output's intermediates dropped without their results:
    // steps/rep_1/ is filed as a study "steps" of its own.
    const results = ["Spectra_walrus.nii.gz", "NAA_walrus.nii.gz", "PatrefImage.nii.gz"].map((n) =>
      makeFile(n, `run/rep_1/${n}`),
    );
    const steps = ["csi.nii.gz", "musical.nii.gz", "prescan.nii.gz"].map((n) => makeFile(n, `other/steps/rep_1/${n}`));
    // Many more intermediates than results must not tip it either.
    const manySteps = Array.from({ length: 200 }, (_, i) => makeFile(`m${i}.nii.gz`, `other/steps/rep_1/m${i}.nii.gz`));
    for (const files of [
      [...steps, ...manySteps, ...results],
      [...results, ...steps, ...manySteps],
    ]) {
      const pkgs = groupFilesByStudy(await classify(files));
      expect(pkgs.map((p) => p.name)).toEqual(["run", "steps"]);
    }
  });

  it("ranks LCModel coords as spectra, above a study with maps only", async () => {
    const maps = ["NAA.nii.gz", "tCr.nii.gz"].map((n) => makeFile(n, `cohort/b/x/${n}`));
    const coords = [makeFile("NoName_x01_y01_z01.coord", "cohort/a/spectra/CoordFiles/NoName_x01_y01_z01.coord")];
    const pkgs = groupFilesByStudy(await classify([...maps, ...coords]));
    expect(pkgs.map((p) => p.name)).toEqual(["a", "b"]);
  });

  it("keeps the listing order of studies with the same kinds of data", async () => {
    const study = (sub: string, nMaps: number) => [
      makeFile("Spectra_walrus.nii.gz", `cohort/${sub}/rep_1/Spectra_walrus.nii.gz`),
      ...Array.from({ length: nMaps }, (_, i) => makeFile(`M${i}.nii.gz`, `cohort/${sub}/rep_1/M${i}.nii.gz`)),
    ];
    const pkgs = groupFilesByStudy(await classify([...study("sub-01", 40), ...study("sub-02", 60)]));
    expect(pkgs.map((p) => p.name)).toEqual(["sub-01", "sub-02"]);
  });

  it("keeps Parameters.mat with its coords when a parent folder is dropped", async () => {
    const files = await classify(
      ["cohort/a", "cohort/b"].flatMap((root) =>
        [`${root}/spectra/CoordFiles/NoName_x01_y01_z01.coord`, `${root}/Parameters.mat`].map((rel) =>
          makeFile(rel.split("/").pop()!, rel),
        ),
      ),
    );
    const pkgs = groupFilesByStudy(files);
    expect(pkgs.map((p) => p.name).sort()).toEqual(["a", "b"]);
    for (const p of pkgs) expect(p.files.length).toBe(2);
  });

  it("keeps a container run's provenance.json with its run when a parent folder is dropped", async () => {
    const files = await classify(
      ["cohort/run1/spectra/CoordFiles/NoName_x01_y01_z01.coord", "cohort/run1/provenance.json"].map((rel) =>
        makeFile(rel.split("/").pop()!, rel),
      ),
    );
    const pkgs = groupFilesByStudy(files);
    expect(pkgs.map((p) => p.name)).toEqual(["run1"]);
    expect(group(files).runProvenance?.map((cf) => cf.file.name)).toEqual(["provenance.json"]);
  });
});

describe("water-referenced concentration maps of a Part1 run", () => {
  const run = (json: boolean) =>
    [
      "r/maps/Orig_SpatialRegu/NAA_amp_map.nii.gz",
      "r/maps/Orig_SpatialRegu/NAA_iu_map.nii.gz",
      "r/maps/Orig_SpatialRegu/NAA_mM_map.nii.gz",
      "r/maps/WaterReference/Water_amp_map.nii.gz",
      "r/maps/WaterReference/molal_valid_map.nii.gz",
      ...(json ? ["r/maps/WaterReference/water_scaling.json"] : []),
    ].map((p) => makeFile(p.split("/").pop()!, p));

  it("reads both map kinds, the water reference's maps and water_scaling.json into the run", async () => {
    const classified = await classify(run(true));
    expect(classified.map((c) => c.category)).toEqual([
      "map-nifti",
      "map-nifti",
      "map-nifti",
      "map-nifti",
      "map-nifti",
      "water-scaling",
    ]);
    const g = group(classified);
    expect([...g.maps.keys()].sort()).toEqual(["NAA", "NAA_iu", "NAA_mM", "Water_amp_map", "molal_valid_map"]);
    expect(g.waterScaling?.file.name).toBe("water_scaling.json");
    // Not the study meta.json, which the study does not have.
    expect(g.metaJson).toBeNull();
    expect(groupFilesByStudy(classified).map((p) => p.name)).toEqual(["r"]);
  });

  it("reads a run without water_scaling.json as before", async () => {
    const g = group(await classify(run(false)));
    expect(g.waterScaling).toBeNull();
    expect(g.maps.size).toBe(5);
  });
});

describe("stripProtocol", () => {
  const P = "csi_fid_SampleCrt_Prev1_02Test15_WatSupp";

  it("drops the whole protocol name", () => {
    expect(stripProtocol(`${P}_NAA_walinet`, P)).toBe("NAA_walinet");
  });

  it("drops a protocol name cut short to fit 64 characters", () => {
    expect(stripProtocol("csi_fid_SampleCrt_Prev1_02Test15_WatSup_GABA+_crlb_walinet_phive", P)).toBe(
      "GABA+_crlb_walinet_phive",
    );
    expect(stripProtocol("csi_fid_SampleCrt_Prev1_02Test15_Wa_Spectra_window_walinet_phive", P)).toBe(
      "Spectra_window_walinet_phive",
    );
  });

  it("leaves a short description that does not start with the protocol alone", () => {
    expect(stripProtocol("csi_fid_Other_NAA", P)).toBe("csi_fid_Other_NAA");
  });

  it("drops the protocol name at the end, whole or cut to fit 64 characters", () => {
    expect(stripProtocol(`Spectra_walrus_${P}`, P)).toBe("Spectra_walrus");
    expect(stripProtocol(`B0map_Hz_${P}`, P)).toBe("B0map_Hz");
    const cut = `10_GABA+_crlb_walrus_phive_${P}`.slice(0, 64);
    expect(cut.length).toBe(64);
    expect(stripProtocol(cut, P)).toBe("10_GABA+_crlb_walrus_phive");
    expect(stripProtocol(`${P.slice(0, 20)}_NAA_walrus`, P)).toBe(`${P.slice(0, 20)}_NAA_walrus`);
    // The cut ends in a space, which the parser trims.
    const spaced = "csi fid " + "a".repeat(43) + " rest";
    expect(stripProtocol(`B0Reference_${spaced}`.slice(0, 64).trim(), spaced)).toBe("B0Reference");
  });

  it("takes the longer protocol part when both ends could hold it, the end on a tie", () => {
    expect(stripProtocol("Spectra_walrus_Spectra", "Spectra")).toBe("Spectra_walrus");
    expect(stripProtocol("NAA_walrus_NAA", "NAA")).toBe("NAA_walrus");
    expect(stripProtocol("walrus_Spectra_walrus", "walrus")).toBe("Spectra_walrus");
    expect(stripProtocol("phive_Fits_walrus_phive", "phive")).toBe("Fits_walrus_phive");
    expect(stripProtocol("walrus_Spectra", "walrus")).toBe("Spectra");
    const long = "Spectra_" + "x".repeat(55);
    expect(stripProtocol(`Spectra_walrus_${long}`.slice(0, 64), long)).toBe("Spectra_walrus");
    const old = "NAA_" + "y".repeat(60);
    expect(stripProtocol(`${old.slice(0, 50)}_Glu_walrus_phive`, old)).toBe("Glu_walrus_phive");
  });
});

describe("seriesNameOf", () => {
  const P = "csi_fid_xyz";

  it("reads the series name in either order, without the number of a main map", () => {
    for (const [desc, name] of [
      [`1_tCho/tCr_walrus_${P}`, "tCho/tCr_walrus"],
      [`10_Glx_walrus_phive_${P}`, "Glx_walrus_phive"],
      [`Glu_walrus_${P}`, "Glu_walrus"],
      [`PrescanImage_${P}`, "PrescanImage"],
      [`${P}_1_tCho/tCr_walrus`, "tCho/tCr_walrus"],
      [`${P}_NAA_crlb_walrus`, "NAA_crlb_walrus"],
      [`${P}_Spectra`, "Spectra"],
    ]) {
      expect(seriesNameOf(desc, P)).toBe(name);
    }
  });

  it("keeps digits that are part of a name, or in front of anything but a map", () => {
    expect(seriesNameOf("2d_all_off_NAA", "2d_all_off")).toBe("NAA");
    expect(seriesNameOf("2d_all_off_NAA", "")).toBe("2d_all_off_NAA");
    expect(seriesNameOf("1_2", "")).toBe("1_2");
    expect(seriesNameOf("csi_fid_11_T1", "csi_fid")).toBe("11_T1");
    expect(seriesNameOf("1_T1_csi_fid", "csi_fid")).toBe("1_T1");
    expect(seriesNameOf("11_Glx_walrus_csi_fid", "csi_fid")).toBe("11_Glx_walrus");
    expect(seriesNameOf("3_tNAA/tCr_walrus_phive", "")).toBe("tNAA/tCr_walrus_phive");
  });
});

describe("implicit suppression branch", () => {
  const nifti = (n: string) => makeFile(n, `out/${n}`);
  const run = async (names: string[]) => group(await classify(names.map(nifti)));

  it("names the fitter outputs and maps of WALRUS alone as WALRUS", async () => {
    const g = await run([
      "Spectra.nii.gz",
      "Spectra_walrus.nii.gz",
      "Spectra_walrus.mrs.nii.gz",
      "Fits.nii.gz",
      "Fits.grid.json",
      "Baselines.nii.gz",
      "Spectra_window.nii.gz",
      "tNAA.nii.gz",
      "tCho_tCr_crlb.nii.gz",
      "B0map_Hz.nii.gz",
    ]);
    expect([...g.spectra.keys()].sort()).toEqual([
      "Baselines_walrus",
      "Fits_walrus",
      "Spectra",
      "Spectra_walrus",
      "Spectra_window_walrus",
    ]);
    expect([...g.maps.keys()].sort()).toEqual(["B0map_Hz", "tCho_tCr_crlb_walrus", "tNAA_walrus"]);
    expect([...g.gridSidecars.keys()]).toEqual(["Fits_walrus"]);
    expect([...g.niftiMrs.keys()]).toEqual(["Spectra_walrus"]);
    expect(g.spectra.get("Fits_walrus")?.[0].arrayName).toBe("Fits_walrus");
  });

  it("puts the token ahead of the fitter, and keeps the DICOM twin apart", async () => {
    const g = await run(["Spectra_walrus.nii.gz", "Fits_phive.nii.gz", "NAA_spreg.nii.gz"]);
    expect([...g.spectra.keys()].sort()).toEqual(["Fits_walrus_phive", "Spectra_walrus"]);
    expect([...g.maps.keys()]).toEqual(["NAA_walrus_spreg"]);
  });

  it("leaves names alone that say their branch, or with no single suppressed branch", async () => {
    for (const names of [
      ["Spectra", "Spectra_walrus", "Fits", "Fits_walrus", "NAA", "NAA_walrus"],
      ["Spectra_walrus", "Fits_walrus", "NAA_walrus"],
      ["Spectra", "Fits", "NAA"],
      ["Spectra_walrus", "Spectra_L2", "Fits", "NAA"],
      ["Spectra_walrus", "Fits", "NAA_walrus"],
    ]) {
      const g = await run(names.map((n) => `${n}.nii.gz`));
      expect([...g.spectra.keys(), ...g.maps.keys()].sort()).toEqual([...names].sort());
    }
  });

  it("names the branch by the token the series carry, the former WALINET included", async () => {
    const g = await run(["Spectra_walinet.nii.gz", "Fits.nii.gz", "NAA.nii.gz"]);
    expect([...g.spectra.keys()].sort()).toEqual(["Fits_walinet", "Spectra_walinet"]);
    expect([...g.maps.keys()]).toEqual(["NAA_walinet"]);
  });
});

describe("group", () => {
  it("buckets classified files by category", () => {
    const cfs: ClassifiedFile[] = [
      { file: makeFile("a"), category: "anatomical-nifti", arrayName: "T1" },
      { file: makeFile("b"), category: "map-nifti", arrayName: "NAA" },
      { file: makeFile("c"), category: "spectra-nifti", arrayName: "Spectra" },
      { file: makeFile("c2"), category: "spectra-nifti", arrayName: "Spectra" },
      { file: makeFile("d"), category: "grid-sidecar", arrayName: "Spectra" },
      { file: makeFile("meta.json"), category: "meta-json" },
      { file: makeFile("x"), category: "ignored" },
    ];
    const g = group(cfs);
    expect(g.anatomicals.size).toBe(1);
    expect(g.maps.size).toBe(1);
    expect(g.spectra.get("Spectra")?.length).toBe(2);
    expect(g.gridSidecars.has("Spectra")).toBe(true);
    expect(g.metaJson).not.toBeNull();
    expect(g.ignored).toBe(1);
  });

  it("prefers meta.json over another loose json whatever the order", () => {
    const other: ClassifiedFile = {
      file: makeFile("CombinedCSI_processing.json"),
      category: "meta-json",
    };
    const meta: ClassifiedFile = { file: makeFile("meta.json"), category: "meta-json" };
    expect(group([meta, other]).metaJson?.file.name).toBe("meta.json");
    expect(group([other, meta]).metaJson?.file.name).toBe("meta.json");
  });

  it("lists a DICOM series beside the NIfTI series of the same name", () => {
    const cf = (name: string, category: ClassifiedFile["category"], arrayName: string): ClassifiedFile => ({
      file: makeFile(name),
      category,
      arrayName,
    });
    const g = group([
      cf("PrescanImage.nii.gz", "anatomical-nifti", "PrescanImage"),
      cf("PatrefImage.nii.gz", "anatomical-nifti", "PatrefImage"),
      cf("NAA.nii.gz", "map-nifti", "NAA"),
      cf("NAA_crlb.mnc", "map-nifti", "NAA_crlb"),
      cf("prescan_1.dcm", "anatomical-dicom", "PrescanImage"),
      cf("prescan_2.dcm", "anatomical-dicom", "PrescanImage"),
      cf("naa.dcm", "map-dicom", "NAA"),
      cf("naa_crlb.dcm", "map-dicom", "NAA_crlb"),
      cf("glc.dcm", "map-dicom", "Glc"),
    ]);
    const names = (m: Map<string, ClassifiedFile[]>) => [...m].map(([k, v]) => [k, v.map((f) => f.file.name)]);
    expect(names(g.anatomicals)).toEqual([
      ["PrescanImage", ["PrescanImage.nii.gz"]],
      ["PrescanImage (DICOM)", ["prescan_1.dcm", "prescan_2.dcm"]],
      ["PatrefImage", ["PatrefImage.nii.gz"]],
    ]);
    expect(names(g.maps)).toEqual([
      ["NAA", ["NAA.nii.gz"]],
      ["NAA (DICOM)", ["naa.dcm"]],
      ["NAA_crlb", ["NAA_crlb.mnc"]],
      ["NAA_crlb (DICOM)", ["naa_crlb.dcm"]],
      ["Glc", ["glc.dcm"]],
    ]);
  });
});

describe("groupFilesByStudy", () => {
  it("groups by StudyInstanceUID when present", () => {
    const cfs: ClassifiedFile[] = [
      { file: makeFile("a.dcm"), category: "spectroscopy-dicom", studyInstanceUid: "1.2.3" },
      { file: makeFile("b.dcm"), category: "map-dicom", studyInstanceUid: "1.2.3" },
      { file: makeFile("c.dcm"), category: "map-dicom", studyInstanceUid: "9.9.9" },
    ];
    const pkgs = groupFilesByStudy(cfs);
    expect(pkgs.length).toBe(2);
    expect(pkgs.find((p) => p.id === "1.2.3")?.files.length).toBe(2);
  });

  it("falls back to directory grouping without a UID", () => {
    const cfs: ClassifiedFile[] = [
      { file: makeFile("f1.dcm", "patientA/series/f1.dcm"), category: "map-dicom" },
      { file: makeFile("f2.dcm", "patientA/series/f2.dcm"), category: "map-dicom" },
    ];
    const pkgs = groupFilesByStudy(cfs);
    expect(pkgs.length).toBe(1);
    expect(pkgs[0].files.length).toBe(2);
  });
});

describe("crossCheckStudy", () => {
  const dcm = (uid?: string, patientName?: string): ClassifiedFile => ({
    file: makeFile("x.dcm"),
    category: "map-dicom",
    studyInstanceUid: uid,
    patientName,
  });

  it("matches on overlapping StudyInstanceUID", () => {
    const r = crossCheckStudy([dcm("1.2.3")], [dcm("1.2.3")]);
    expect(r.verdict).toBe("match");
  });

  it("flags a mismatch on disjoint UIDs", () => {
    const r = crossCheckStudy([dcm("1.2.3")], [dcm("4.5.6")]);
    expect(r.verdict).toBe("mismatch");
    expect(r.reason).toContain("1.2.3");
    expect(r.reason).toContain("4.5.6");
  });

  it("is unverifiable when one side lacks a UID (DICOM + NIfTI)", () => {
    const nifti: ClassifiedFile = { file: makeFile("Spectra.nii"), category: "spectra-nifti" };
    const r = crossCheckStudy([dcm("1.2.3")], [nifti]);
    expect(r.verdict).toBe("unverifiable");
  });

  it("downgrades to mismatch on differing PatientName without UIDs", () => {
    const r = crossCheckStudy([dcm(undefined, "DOE^JANE")], [dcm(undefined, "ROE^RICH")]);
    expect(r.verdict).toBe("mismatch");
  });
});

describe("NIfTI-MRS companions (newer pipeline builds)", () => {
  it("classifies *.mrs.nii.gz as nifti-mrs, not as a second Spectra series", async () => {
    const res = await classify([
      makeFile("Spectra.nii.gz"),
      makeFile("Spectra.mrs.nii.gz"),
      makeFile("Spectra_walinet.mrs.nii.gz"),
    ]);
    expect(res.map((r) => r.category)).toEqual(["spectra-nifti", "nifti-mrs", "nifti-mrs"]);
    // The array name must drop the .mrs marker so the companion pairs with the
    // series it belongs to rather than inventing "Spectra.mrs".
    expect(res[1].arrayName).toBe("Spectra");
    expect(res[2].arrayName).toBe("Spectra_walinet");
  });

  it("pairs a lower-case spectra NIfTI with its sidecar and companion", async () => {
    const res = await classify([
      makeFile("spectra.nii.gz"),
      makeFile("spectra.grid.json"),
      makeFile("spectra.mrs.nii.gz"),
    ]);
    expect(res.map((r) => [r.category, r.arrayName])).toEqual([
      ["spectra-nifti", "Spectra"],
      ["grid-sidecar", "Spectra"],
      ["nifti-mrs", "Spectra"],
    ]);
  });

  it("keeps CITATIONS.txt out of the way", async () => {
    const [r] = await classify([makeFile("CITATIONS.txt")]);
    expect(r.category).toBe("ignored");
  });
});

describe("offline pipeline output folder", () => {
  // A representative slice of what the offline pipeline writes into
  // <out>/results/rep_N/ : flat maps + spectra + sidecars + the NIfTI-MRS
  // companions and CITATIONS.txt added in 2026-08.
  const PRODUCED = [
    "NAA_walinet.nii.gz",
    "NAA_crlb_walinet.nii.gz",
    "NAA_tCr_walinet.nii.gz",
    "B0map_Hz.nii.gz",
    "PatrefImage.nii.gz",
    "PrescanImage_bet.nii.gz",
    "Spectra.nii.gz",
    "Spectra.grid.json",
    "Spectra.mrs.nii.gz",
    "Spectra_walinet.nii.gz",
    "Spectra_walinet.grid.json",
    "Spectra_walinet.mrs.nii.gz",
    "Spectra_window_walinet.nii.gz",
    "Fits_walinet.nii.gz",
    "Baselines_walinet.nii.gz",
    "meta.json",
    "CITATIONS.txt",
  ];

  it("groups the flat rep folder into the expected buckets", async () => {
    const study = group(await classify(PRODUCED.map((n) => makeFile(n, `rep_1/${n}`))));

    // Spectra series keep their sidecar-based identity; the .mrs companions do
    // not appear among them as extra series.
    expect([...study.spectra.keys()].sort()).toEqual([
      "Baselines_walinet",
      "Fits_walinet",
      "Spectra",
      "Spectra_walinet",
      "Spectra_window_walinet",
    ]);
    expect([...study.niftiMrs.keys()].sort()).toEqual(["Spectra", "Spectra_walinet"]);
    expect([...study.anatomicals.keys()].sort()).toEqual(["PatrefImage", "PrescanImage_bet"]);
    expect([...study.maps.keys()].sort()).toEqual(["B0map_Hz", "NAA_crlb_walinet", "NAA_tCr_walinet", "NAA_walinet"]);
    expect(study.metaJson).not.toBeNull();
    expect(study.ignored).toBe(1); // CITATIONS.txt
  });

  it("keeps one study when the results/ parent is dropped", async () => {
    const pkgs = groupFilesByStudy(await classify(PRODUCED.map((n) => makeFile(n, `results/rep_1/${n}`))));
    expect(pkgs.length).toBe(1);
  });

  it("still groups a subfoldered study, which the schema also allows", async () => {
    const nested = [
      "spectra/Spectra.nii.gz",
      "spectra/Spectra.grid.json",
      "spectra/Spectra.mrs.nii.gz",
      "maps/NAA_walinet.nii.gz",
      "structural/PatrefImage.nii.gz",
      "meta.json",
    ];
    const study = group(await classify(nested.map((p) => makeFile(p.split("/").pop()!, `study/${p}`))));
    expect([...study.spectra.keys()]).toEqual(["Spectra"]);
    expect([...study.niftiMrs.keys()]).toEqual(["Spectra"]);
    expect([...study.maps.keys()]).toEqual(["NAA_walinet"]);
    expect([...study.anatomicals.keys()]).toEqual(["PatrefImage"]);
    expect(study.metaJson).not.toBeNull();
  });
});

describe("FIRE DICOMs are classified by their tags", () => {
  const SOP_ENHANCED_MR = "1.2.840.10008.5.1.4.1.1.4.1\0";
  const SOP_SPECTROSCOPY = "1.2.840.10008.5.1.4.1.1.4.2\0";

  /** A FIRE-produced file: standard tags, optionally the SDI block with the
   *  pipeline's SequenceDescriptionAdditional. */
  function fireDicom(opts: {
    name: string;
    relPath: string;
    sop: string;
    seriesDescription?: string;
    protocolName?: string;
    sdiName?: string;
    comment?: string;
    seriesUid?: string;
  }): File {
    const xml = opts.sdiName
      ? '<?xml version="1.0"?>\n<ismrmrdMeta>\n\t<meta>\n\t\t<name>SequenceDescriptionAdditional</name>\n' +
        `\t\t<value>${opts.sdiName}</value>\n\t</meta>\n</ismrmrdMeta>\n`
      : null;
    const sdi = xml
      ? bytes(
          el(0x0021, 0x0011, "LO", ascii("SIEMENS MR SDI 02")),
          sq1(0x0021, 0x11fe, elLong(0x0021, 0x1184, "UT", ascii(xml))),
        )
      : [];
    const dataset = bytes(
      el(0x0008, 0x0016, "UI", ascii(opts.sop)),
      opts.seriesDescription ? el(0x0008, 0x103e, "LO", ascii(opts.seriesDescription)) : [],
      el(0x0010, 0x0010, "PN", ascii("ANONYMOUS")),
      opts.protocolName ? el(0x0018, 0x1030, "LO", ascii(opts.protocolName)) : [],
      el(0x0020, 0x000d, "UI", ascii("1.2.3\0")),
      opts.seriesUid ? el(0x0020, 0x000e, "UI", ascii(opts.seriesUid)) : [],
      opts.comment ? el(0x0020, 0x4000, "LT", ascii(opts.comment)) : [],
      elLong(0x5200, 0x9230, "SQ", sqItem(sdi)),
      elLong(0x7fe0, 0x0010, "OW", new Array(16).fill(0)),
    );
    const f = fileFromBytes(opts.name, part10(dataset));
    Object.defineProperty(f, "webkitRelativePath", { value: opts.relPath, configurable: true });
    return f;
  }

  it("names the offline-reconstruction ratio map by the pipeline's name and pairs it with its metabolite", async () => {
    // An offline reconstruction turns the slash of "NAA/tCr" into a directory, so the ratio map is
    // "tCr_00016.dcm" inside "EnhancedMRImage_2d_all_off_NAA/".
    const res = await classify([
      fireDicom({
        name: "tCr_00016.dcm",
        relPath: "dicoms/EnhancedMRImage_2d_all_off_NAA/tCr_00016.dcm",
        sop: SOP_ENHANCED_MR,
        seriesDescription: "2d_all_off_NAA/tCr",
        protocolName: "2d_all_off",
        sdiName: "NAA/tCr",
      }),
      fireDicom({
        name: "EnhancedMRImage_2d_all_off_NAA_00007.dcm",
        relPath: "dicoms/EnhancedMRImage_2d_all_off_NAA_00007.dcm",
        sop: SOP_ENHANCED_MR,
        seriesDescription: "2d_all_off_NAA",
        protocolName: "2d_all_off",
        sdiName: "NAA",
      }),
      fireDicom({
        name: "MRSpectroscopy_2d_all_off_Spectra_00041.dcm",
        relPath: "dicoms/MRSpectroscopy_2d_all_off_Spectra_00041.dcm",
        sop: SOP_SPECTROSCOPY,
        seriesDescription: "2d_all_off_Spectra",
        protocolName: "2d_all_off",
        sdiName: "Spectra",
      }),
    ]);
    expect(res.map((r) => [r.category, r.arrayName])).toEqual([
      ["map-dicom", "NAA/tCr"],
      ["map-dicom", "NAA"],
      ["spectroscopy-dicom", "Spectra"],
    ]);
    expect(res.every((r) => r.studyInstanceUid === "1.2.3")).toBe(true);
    const g = group(res);
    expect([...g.maps.keys()].sort()).toEqual(["NAA", "NAA/tCr"]);
    expect([...g.spectra.keys()]).toEqual(["Spectra"]);
  });

  it("reads names with the function first and numbered, beside the protocol-first ones", async () => {
    const P = "csi_fid_SampleCrt_v1_4_1FitTest_Dev";
    const dicom = (desc: string, sop = SOP_ENHANCED_MR) =>
      fireDicom({
        name: "IM_0001.dcm",
        relPath: `export/${desc}/IM_0001.dcm`,
        sop,
        seriesDescription: desc,
        protocolName: P,
      });
    const res = await classify([
      dicom(`1_tCho/tCr_walrus_${P}`),
      dicom(`8_tNAA_walrus_${P}`),
      dicom(`Glu_crlb_walrus_${P}`),
      dicom(`B0map_Hz_${P}`),
      dicom(`PrescanImage_${P}`),
      dicom(`Spectra_walrus_${P}`, SOP_SPECTROSCOPY),
      dicom(`B0Reference_${P}`, SOP_SPECTROSCOPY),
      dicom(`${P}_Spectra`, SOP_SPECTROSCOPY),
      dicom(`${P}_2_tCho/tNAA_walrus`),
    ]);
    expect(res.map((r) => [r.category, r.arrayName])).toEqual([
      ["map-dicom", "tCho/tCr_walrus"],
      ["map-dicom", "tNAA_walrus"],
      ["map-dicom", "Glu_crlb_walrus"],
      ["map-dicom", "B0map_Hz"],
      ["anatomical-dicom", "PrescanImage"],
      ["spectroscopy-dicom", "Spectra_walrus"],
      ["spectroscopy-dicom", "B0Reference"],
      ["spectroscopy-dicom", "Spectra"],
      ["map-dicom", "tCho/tNAA_walrus"],
    ]);
    const g = group(res);
    expect([...g.spectra.keys()].sort()).toEqual(["Spectra", "Spectra_walrus"]);
  });

  it("reads tCho/tNAA as a map of its own, from the pipeline's name, the description and NIfTI", async () => {
    const ratio = (name: string, seriesDescription: string, sdiName?: string) =>
      fireDicom({
        name,
        relPath: `dicoms/EnhancedMRImage_csi_tCho/${name}`,
        sop: SOP_ENHANCED_MR,
        seriesDescription,
        protocolName: "csi",
        sdiName,
      });
    const res = await classify([
      ratio("tNAA_walrus_phive_00016.dcm", "csi_tCho/tNAA_walrus_phive", "tCho/tNAA_walrus_phive"),
      ratio("tNAA_walrus_spreg_00017.dcm", "csi_tCho/tNAA_walrus_spreg"),
      makeFile("tCho_tNAA_walrus.nii.gz", "out/tCho_tNAA_walrus.nii.gz"),
      makeFile("tNAA_walrus.nii.gz", "out/tNAA_walrus.nii.gz"),
    ]);
    expect(res.map((r) => [r.category, r.arrayName])).toEqual([
      ["map-dicom", "tCho/tNAA_walrus_phive"],
      ["map-dicom", "tCho/tNAA_walrus_spreg"],
      ["map-nifti", "tCho_tNAA_walrus"],
      ["map-nifti", "tNAA_walrus"],
    ]);
  });

  it("falls back to SeriesDescription minus the protocol prefix for an opaque file name", async () => {
    const [map, anat] = await classify([
      fireDicom({
        name: "IM_0001.dcm",
        relPath: "export/IM_0001.dcm",
        sop: SOP_ENHANCED_MR,
        seriesDescription: "csi_fid_v1_NAA_crlb_walinet",
        protocolName: "csi_fid_v1",
      }),
      fireDicom({
        name: "IM_0002.dcm",
        relPath: "export/IM_0002.dcm",
        sop: SOP_ENHANCED_MR,
        seriesDescription: "csi_fid_v1_PatrefImage",
        protocolName: "csi_fid_v1",
      }),
    ]);
    expect(map.category).toBe("map-dicom");
    expect(map.arrayName).toBe("NAA_crlb_walinet");
    expect(anat.category).toBe("anatomical-dicom");
    expect(anat.arrayName).toBe("PatrefImage");
  });

  it("names the raw series by SeriesDescription in either case, and leaves Spectra_tmppca alone", async () => {
    const series = (seriesDescription: string, name: string) =>
      fireDicom({
        name,
        relPath: `export/${name}`,
        sop: SOP_SPECTROSCOPY,
        seriesDescription,
        protocolName: "csi_fid_v1",
      });
    const res = await classify([
      series("csi_fid_v1_Spectra", "IM_0010.dcm"),
      series("csi_fid_v1_spectra", "IM_0011.dcm"),
      series("csi_fid_v1_Spectra_tmppca", "IM_0012.dcm"),
      series("csi_fid_v1_Spectra_walrus", "IM_0013.dcm"),
    ]);
    expect(res.map((r) => r.arrayName)).toEqual(["Spectra", "Spectra", "Spectra_tmppca", "Spectra_walrus"]);
  });

  it.each(["walrus", "walinet"])("cuts a spectroscopy SeriesDescription to the short vocabulary (_%s)", async (w) => {
    const [r] = await classify([
      fireDicom({
        name: "IM_0003.dcm",
        relPath: "export/IM_0003.dcm",
        sop: SOP_SPECTROSCOPY,
        seriesDescription: `csi_fid_SampleCrt_Prev1_02Test15_Spectra_window_${w}_spreg`,
        protocolName: "csi_fid_SampleCrt_Prev1_02Test15_WatSupp",
      }),
    ]);
    expect(r.category).toBe("spectroscopy-dicom");
    expect(r.arrayName).toBe(`Spectra_window_${w}_spreg`);
  });

  describe("series that ICE writes itself", () => {
    const VERSION = "Pipeline 1.0";
    const image = (
      name: string,
      from: "ice" | "fire",
      opts: { protocol?: string; comment?: string; sdi?: boolean; folder?: string; slice?: number } = {},
    ) => {
      const protocolName = opts.protocol ?? "csi_fid";
      const fileName = `${protocolName}_${name}_${from}${opts.slice ?? ""}.dcm`;
      return fireDicom({
        name: fileName,
        relPath: `${opts.folder ?? "export"}/${fileName}`,
        seriesUid: `1.2.3.${from === "ice" ? 1 : 2}${name.length}`,
        sop: SOP_ENHANCED_MR,
        seriesDescription: `${protocolName}_${name}`,
        protocolName,
        sdiName: from === "fire" && opts.sdi !== false ? name : undefined,
        comment: opts.comment ?? (from === "ice" ? `${VERSION} | scale=0.125` : VERSION),
      });
    };
    const spectro = (name: string) =>
      fireDicom({
        name: `IM_${name}.dcm`,
        relPath: `export/IM_${name}.dcm`,
        sop: SOP_SPECTROSCOPY,
        seriesDescription: `csi_fid_${name}`,
        protocolName: "csi_fid",
      });
    const names = (files?: ClassifiedFile[]) => files?.map((cf) => cf.file.name);

    it("keeps B0Reference out of the spectra, the maps and the images", async () => {
      const g = group(await classify([spectro("Spectra"), spectro("NoiseSpectrum"), spectro("B0Reference")]));
      expect([...g.spectra.keys()]).toEqual(["Spectra", "NoiseSpectrum"]);
      expect(names(g.b0Reference)).toEqual(["IM_B0Reference.dcm"]);
      expect(g.maps.size + g.anatomicals.size).toBe(0);
    });

    it("finds B0Reference by its file name too, with or without the protocol", async () => {
      const g = group(
        await classify([
          makeFile("MRSpectroscopy_csi_fid_v1_B0Reference_00014.dcm"),
          makeFile("MRSpectroscopy_B0Reference_00015.dcm"),
          makeFile("MRSpectroscopy_csi_fid_v1_Spectra_00012.dcm"),
        ]),
      );
      expect(g.b0Reference).toHaveLength(2);
      expect([...g.spectra.keys()]).toEqual(["Spectra"]);
    });

    it("shows ICE's images instead of FIRE's, and leaves FIRE's other images alone", async () => {
      const g = group(
        await classify([
          spectro("Spectra"),
          image("PrescanImage", "fire"),
          image("PrescanImage", "ice"),
          image("PatrefImage", "ice"),
          image("PatrefImage", "fire"),
          image("PrescanImage_hom", "fire"),
        ]),
      );
      expect(names(g.anatomicals.get("PrescanImage"))).toEqual(["csi_fid_PrescanImage_ice.dcm"]);
      expect(names(g.anatomicals.get("PatrefImage"))).toEqual(["csi_fid_PatrefImage_ice.dcm"]);
      expect(names(g.anatomicals.get("PrescanImage_hom"))).toEqual(["csi_fid_PrescanImage_hom_fire.dcm"]);
    });

    it("tells the copies apart by the FIRE record or by the comment alone", async () => {
      const noComment = group(
        await classify([image("PatrefImage", "fire"), image("PatrefImage", "ice", { comment: VERSION })]),
      );
      expect(names(noComment.anatomicals.get("PatrefImage"))).toEqual(["csi_fid_PatrefImage_ice.dcm"]);
      const noRecord = group(
        await classify([image("PatrefImage", "fire", { sdi: false }), image("PatrefImage", "ice")]),
      );
      expect(names(noRecord.anatomicals.get("PatrefImage"))).toEqual(["csi_fid_PatrefImage_ice.dcm"]);
    });

    it("treats a series as a whole when only some of its files have the FIRE record", async () => {
      const slices = [1, 2, 3].map((slice) => image("PatrefImage", "fire", { slice, sdi: slice === 1 }));
      const alone = group(await classify(slices));
      expect(alone.anatomicals.get("PatrefImage")).toHaveLength(3);
      const both = group(await classify([...slices, image("PatrefImage", "ice", { comment: VERSION })]));
      expect(names(both.anatomicals.get("PatrefImage"))).toEqual(["csi_fid_PatrefImage_ice.dcm"]);
    });

    it("keeps FIRE's image of a repetition that ICE wrote none for", async () => {
      const g = group(
        await classify([
          image("PatrefImage", "ice", { folder: "s/rep_1" }),
          image("PatrefImage", "fire", { folder: "s/rep_1" }),
          image("PatrefImage", "fire", { folder: "s/rep_2" }),
        ]),
      );
      expect(g.anatomicals.get("PatrefImage")?.map((cf) => cf.file.webkitRelativePath)).toEqual([
        "s/rep_1/csi_fid_PatrefImage_ice.dcm",
        "s/rep_2/csi_fid_PatrefImage_fire.dcm",
      ]);
    });

    it("keeps the images that only one of them wrote, or of another protocol", async () => {
      for (const from of ["ice", "fire"] as const) {
        const g = group(await classify([spectro("Spectra"), image("PrescanImage", from)]));
        expect(g.anatomicals.get("PrescanImage")).toHaveLength(1);
      }
      const g = group(
        await classify([image("PatrefImage", "fire"), image("PatrefImage", "ice", { protocol: "other" })]),
      );
      expect([...g.anatomicals.values()].flat()).toHaveLength(2);
    });
  });

  describe("structural images beside the MRSI series", () => {
    const image = (seriesDescription: string, protocolName: string, sdiName?: string) =>
      fireDicom({
        name: `${seriesDescription}.dcm`,
        relPath: `export/${seriesDescription}.dcm`,
        sop: SOP_ENHANCED_MR,
        seriesDescription,
        protocolName,
        sdiName,
      });
    const spectra = fireDicom({
      name: "spectra.dcm",
      relPath: "export/spectra.dcm",
      sop: SOP_SPECTROSCOPY,
      seriesDescription: "csi_fid_Spectra",
      protocolName: "csi_fid",
    });

    it("files an MP2RAGE as anatomical and keeps the maps of the spectra's protocol", async () => {
      const g = group(
        await classify([
          spectra,
          image("sag_mp2rage_UNI_Images", "sag_mp2rage"),
          image("sag_mp2rage_INV2", "sag_mp2rage"),
          image("csi_fid_NAA", "csi_fid"),
          image("csi_fid_Glu", "csi_fid", "Glu"),
        ]),
      );
      expect([...g.anatomicals.keys()].sort()).toEqual(["INV2", "UNI_Images"]);
      expect([...g.maps.keys()].sort()).toEqual(["Glu", "NAA"]);
    });

    it("files any image of another scan as anatomical, whatever its name", async () => {
      const g = group(await classify([spectra, image("gre_3d_Images", "gre_3d")]));
      expect([...g.anatomicals.keys()]).toEqual(["Images"]);
      expect(g.maps.size).toBe(0);
    });

    it("keeps a map the pipeline named, whatever its protocol", async () => {
      const g = group(await classify([spectra, image("other_csi_NAA", "other_csi", "NAA")]));
      expect([...g.maps.keys()]).toEqual(["NAA"]);
      expect(g.anatomicals.size).toBe(0);
    });

    it("keeps older maps of another MRSI scan, and the series beside them", async () => {
      const g = group(
        await classify([
          spectra,
          image("csi_b_NAA", "csi_b"),
          image("csi_b_NewMet_crlb", "csi_b"),
          image("csi_b_Unknown", "csi_b"),
        ]),
      );
      expect([...g.maps.keys()].sort()).toEqual(["NAA", "NewMet_crlb", "Unknown"]);
      expect(g.anatomicals.size).toBe(0);
    });

    it("keeps a DICOM map with a NIfTI twin of its name", async () => {
      const g = group([
        ...(await classify([spectra, image("csi_b_Foo", "csi_b")])),
        { file: makeFile("Foo.nii.gz"), category: "map-nifti", arrayName: "Foo" },
      ]);
      expect([...g.maps.keys()].sort()).toEqual(["Foo", "Foo (DICOM)"]);
      expect(g.anatomicals.size).toBe(0);
    });

    it("goes by the name alone without spectroscopy DICOMs", async () => {
      const g = group(
        await classify([image("sag_mp2rage_UNI_Images", "sag_mp2rage"), image("csi_fid_NAA", "csi_fid")]),
      );
      expect([...g.anatomicals.keys()]).toEqual(["UNI_Images"]);
      expect([...g.maps.keys()]).toEqual(["NAA"]);
    });

    it("needs a whole word: a name that only contains one stays a map", async () => {
      const g = group(await classify([image("csi_fid_Unit_map", "csi_fid"), image("csi_fid_Swiss", "csi_fid")]));
      expect(g.anatomicals.size).toBe(0);
    });

    it("files a NIfTI UNI as anatomical", async () => {
      const [r] = await classify([makeFile("UNI_Images.nii.gz")]);
      expect(r.category).toBe("anatomical-nifti");
    });
  });

  it("uses the file-name rule only when the tags carry no name", async () => {
    const [r] = await classify([
      fireDicom({
        name: "EnhancedMRImage_proto_NAA_00001.dcm",
        relPath: "x/EnhancedMRImage_proto_NAA_00001.dcm",
        sop: SOP_ENHANCED_MR,
      }),
    ]);
    expect(r.category).toBe("map-dicom");
    expect(r.arrayName).toBe("proto_NAA");
  });
});

describe("complex anatomicals (regression)", () => {
  it("files a complex PrescanImage as anatomical, not as a spectra cube", async () => {
    // The offline pipeline writes PrescanImage.nii.gz complex64. Classifying by
    // datatype first stole it into the spectra bucket and out of the base-image
    // list.
    const [r] = await classify([makeFile("PrescanImage.nii.gz")]);
    expect(r.category).toBe("anatomical-nifti");
  });
});

describe("firstDicomFile", () => {
  const cf = (name: string, category: ClassifiedFile["category"]): ClassifiedFile => ({
    file: makeFile(name),
    category,
    arrayName: name,
  });

  it("takes the DICOM series behind the NIfTI series of the same name", () => {
    const g = group([
      { ...cf("NAA_walrus.nii.gz", "map-nifti"), arrayName: "NAA_walrus" },
      { ...cf("naa_walrus.dcm", "map-dicom"), arrayName: "NAA_walrus" },
    ]);
    expect(firstDicomFile(g.maps, g.maps.keys())?.name).toBe("naa_walrus.dcm");
  });

  it("finds none among NIfTI and MINC series, or among the names it was not given", () => {
    const maps = new Map([
      ["NAA", [cf("NAA.nii.gz", "map-nifti")]],
      ["Glu", [cf("Glu.mnc", "map-nifti")]],
      ["Cr", [cf("cr.dcm", "map-dicom")]],
    ]);
    expect(firstDicomFile(maps, ["NAA", "Glu"])).toBeNull();
    expect(firstDicomFile(maps, ["NAA", "missing", "Cr"])?.name).toBe("cr.dcm");
  });
});
