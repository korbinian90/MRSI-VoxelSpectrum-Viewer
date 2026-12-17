import { describe, expect, it, vi } from "vitest";
import {
  classify,
  group,
  groupFilesByStudy,
  type ClassifiedFile,
  type ClassifiedStudy,
  type StudyPackage,
} from "./classify";
import { addToStudy, missingParts, refusal, replaceStudyFiles, sameFile, selectionLabel, serially } from "./studyParts";
import { ascii, bytes, el, elLong, fileFromBytes, part10 } from "./dicomFixture";
import { writeMatFile } from "./matfileFixture";

/** A file as a folder pick or drop delivers it; "" for a loose file. */
function file(relPath: string, name = relPath.split("/").pop()!, content: BlobPart = ""): File {
  const f = new File([content], name, { lastModified: 1_700_000_000_000 });
  Object.defineProperty(f, "webkitRelativePath", { value: relPath, configurable: true });
  return f;
}

/** A Part1 run's Parameters.mat: WALRUS, frequency alignment, 7 T. */
const parameters = (relPath: string) =>
  file(
    relPath,
    "Parameters.mat",
    writeMatFile({
      Par: {
        Flags: { LipidDecon_flag: 1, AlignFreq_flag: 1 },
        Settings: { LipidDecon_MethodAndNoOfLoops: "WALRUS 1" },
        CSI: { LarmorFreq: 297221816 },
      },
    }),
  );

/** One image of an MP2RAGE series, as the scanner exports it. */
function mp2rage(relPath: string, studyUid = "1.2.3"): File {
  const dataset = bytes(
    el(0x0008, 0x0016, "UI", ascii("1.2.840.10008.5.1.4.1.1.4\0")),
    el(0x0008, 0x103e, "LO", ascii("mp2rage_UNI_Images")),
    el(0x0018, 0x1030, "LO", ascii("mp2rage")),
    el(0x0020, 0x000d, "UI", ascii(studyUid.length % 2 ? `${studyUid}\0` : studyUid)),
    elLong(0x7fe0, 0x0010, "OW", new Array(16).fill(0)),
  );
  const f = fileFromBytes(relPath.split("/").pop()!, part10(dataset));
  Object.defineProperty(f, "webkitRelativePath", { value: relPath, configurable: true });
  return f;
}

/** A Part1 run with two deep fitters, under `root` (no trailing slash; "" for none). */
const RUN = [
  "maps/Orig_SpatialRegu/NAA_amp_map.nii.gz",
  "maps/Orig_SpatialRegu/NAA_iu_map.nii.gz",
  "maps/Orig_PHIVE/NAA_amp_map.nii.gz",
  "maps/Orig_PHIVE/NAA_crlb_map.nii.gz",
  "maps/SpecMap_Raw_real.nii.gz",
  "maps/SpecMap_Raw_imag.nii.gz",
  "maps/SpecMap_Processed_real.nii.gz",
  "maps/SpecMap_Processed_imag.nii.gz",
  "maps/SpecMap_SpatialReguFit_real.nii.gz",
  "maps/SpecMap_SpatialReguFit_imag.nii.gz",
  "maps/SpecMap_PHIVEFit_real.nii.gz",
  "maps/magnitude.nii.gz",
];

/** Series name of every placed file, by the file's name and folder. */
function placement(g: ClassifiedStudy): Map<string, string> {
  const out = new Map<string, string>();
  for (const [kind, series] of [
    ["anatomical", g.anatomicals],
    ["map", g.maps],
    ["spectra", g.spectra],
  ] as const) {
    for (const [name, files] of series) {
      for (const cf of files) {
        const parts = (cf.file.webkitRelativePath || cf.file.name).split("/");
        out.set(
          parts
            .slice(-2)
            .join("/")
            .replace(/^maps\//, ""),
          `${kind}:${name}`,
        );
      }
    }
  }
  return out;
}

async function wholeRun(): Promise<Map<string, string>> {
  const files = [...RUN.map((p) => file(`run/${p}`)), parameters("run/Parameters.mat")];
  const pkgs = groupFilesByStudy(await classify(files));
  expect(pkgs).toHaveLength(1);
  return placement(group(pkgs[0].files));
}

async function load(files: File[]): Promise<ClassifiedFile[]> {
  const pkgs = groupFilesByStudy(await classify(files));
  expect(pkgs).toHaveLength(1);
  return pkgs[0].files;
}

async function addSteps(first: File[], ...steps: File[][]): Promise<ClassifiedFile[]> {
  let study = await load(first);
  for (const step of steps) study = (await addToStudy(study, step)).files;
  return study;
}

const specMaps = (loose: boolean) =>
  RUN.filter((p) => p.includes("SpecMap_")).map((p) => (loose ? file("", p.split("/").pop()) : file(p)));
const mapFolder = (fitter: string) => RUN.filter((p) => p.includes(`/${fitter}/`)).map((p) => file(p.slice(5)));

describe("a Part1 run loaded in parts", () => {
  it("names every part as the whole run does, added step by step in any order", async () => {
    const whole = await wholeRun();
    const orders = [
      [mapFolder("Orig_SpatialRegu"), specMaps(true), mapFolder("Orig_PHIVE"), [parameters("Parameters.mat")]],
      [[parameters("Parameters.mat")], specMaps(false), mapFolder("Orig_PHIVE"), mapFolder("Orig_SpatialRegu")],
      [specMaps(true), [parameters("Parameters.mat")], mapFolder("Orig_PHIVE"), mapFolder("Orig_SpatialRegu")],
    ];
    for (const [first, ...rest] of orders) {
      const parts = placement(group(await addSteps(first, ...rest)));
      for (const [where, name] of parts) expect([where, name]).toEqual([where, whole.get(where)]);
      expect(parts.size).toBe(whole.size - 1); // all but the magnitude image
    }
  });

  it("names every part as the whole run does when they are dropped together", async () => {
    const whole = await wholeRun();
    const drop = [
      ...mapFolder("Orig_SpatialRegu"),
      ...mapFolder("Orig_PHIVE"),
      ...specMaps(true),
      parameters("Parameters.mat"),
    ];
    const parts = placement(group(await load(drop)));
    for (const [where, name] of parts) expect([where, name]).toEqual([where, whole.get(where)]);
  });

  it("names the maps folder as the whole run does once the run folder is added", async () => {
    const whole = await wholeRun();
    const study = await addSteps(
      RUN.map((p) => file(p)),
      [...RUN.map((p) => file(`run/${p}`)), parameters("run/Parameters.mat")],
    );
    const parts = placement(group(study));
    for (const [where, name] of parts) expect([where, name]).toEqual([where, whole.get(where)]);
  });

  it("takes the maps folder chosen on its own as the run's maps", async () => {
    const g = group(await load(RUN.map((p) => file(p))));
    expect([...g.spectra.keys()].sort()).toEqual(["Fits_phive", "Fits_spreg", "Spectra", "Spectra_unprocessed"]);
    expect([...g.maps.keys()].sort()).toEqual(["NAA_crlb_phive", "NAA_iu_spreg", "NAA_phive", "NAA_spreg"]);
    expect([...g.anatomicals.keys()]).toEqual(["magnitude"]);
  });

  it("adds an MP2RAGE to maps that carry no StudyInstanceUID", async () => {
    const study = await load(mapFolder("Orig_SpatialRegu"));
    const added = await addToStudy(study, [mp2rage("UNI/IM_0001.dcm"), mp2rage("UNI/IM_0002.dcm")]);
    expect(added.incoming).toHaveLength(2);
    const g = group(added.files);
    expect([...g.anatomicals.keys()]).toEqual(["UNI_Images"]);
    expect([...g.maps.keys()].sort()).toEqual(["NAA", "NAA_iu"]);
  });

  it("reads a DICOM's header once, not again on every addition", async () => {
    const image = mp2rage("UNI/IM_0001.dcm");
    const reads = vi.spyOn(image, "slice");
    const study = await load([image]);
    await addToStudy(study, mapFolder("Orig_SpatialRegu"));
    expect(reads).toHaveBeenCalledTimes(1);
  });

  it("keeps a file of another run that has the same name, size and time", async () => {
    const study = await load([file("a/maps/SpecMap_Raw_real.nii.gz")]);
    const added = await addToStudy(study, [file("b/maps/SpecMap_Raw_real.nii.gz")]);
    expect(added.duplicates).toBe(0);
    expect(added.files).toHaveLength(2);
  });

  it("skips files the study already holds, also when chosen loose", async () => {
    const study = await addSteps(mapFolder("Orig_SpatialRegu"), specMaps(false));
    const again = await addToStudy(study, [...specMaps(true), ...mapFolder("Orig_SpatialRegu")]);
    expect(again.incoming).toEqual([]);
    expect(again.duplicates).toBe(specMaps(true).length + mapFolder("Orig_SpatialRegu").length);
    expect(again.files).toHaveLength(study.length);
    expect(refusal(again)).toMatch(/already holds/);
  });

  it("takes an addition that only changes how the study is read", async () => {
    const study = await load(RUN.map((p) => file(p)));
    for (const added of [
      [...RUN.map((p) => file(`run/${p}`)), file("run/CombinedCSI_beforeWalrus.mat")],
      [file("CombinedCSI_beforeWalrus.mat")],
    ]) {
      const addition = await addToStudy(study, added);
      expect(addition.incoming).toEqual([]);
      expect(refusal(addition)).toBeNull();
      expect([...group(addition.files).spectra.keys()]).toContain("Spectra_walrus");
    }
  });

  it("is one study when its maps, MP2RAGE, spectral maps and Parameters.mat come one by one", async () => {
    const whole = await wholeRun();
    const maps = RUN.filter((p) => !p.includes("SpecMap_")).map((p) => file(p));
    const mp2rages = [mp2rage("MP2RAGE/UNI/IM_0001.dcm"), mp2rage("MP2RAGE/UNI/IM_0002.dcm")];
    for (const params of [[parameters("Parameters.mat")], []]) {
      const [first, ...rest] = [maps, mp2rages, specMaps(true), params].filter((step) => step.length > 0);
      let study = await load(first);
      for (const step of rest) {
        const addition = await addToStudy(study, step);
        expect(refusal(addition)).toBeNull();
        study = addition.files;
      }
      const parts = placement(group(study));
      expect(parts).toEqual(placement(group(await load([...first, ...rest.flat()]))));
      expect(parts.get("UNI/IM_0001.dcm")).toBe("anatomical:UNI_Images");
      if (params.length > 0)
        for (const [where, name] of whole) expect([where, parts.get(where)]).toEqual([where, name]);
    }
  });
});

describe("a whole folder", () => {
  /** Each study a load gives, with every file as it is read. */
  async function readAs(files: File[]) {
    return groupFilesByStudy(await classify(files)).map((pkg) => [
      pkg.name,
      ...pkg.files.map((cf) =>
        [cf.file.webkitRelativePath, cf.category, cf.arrayName, cf.larmorHz, cf.b0Corrected].join(" "),
      ),
    ]);
  }

  it("is read as before parts could be loaded", async () => {
    const part1 = [
      ...[
        "maps/Orig_SpatialRegu/NAA_amp_map.nii.gz",
        "maps/Orig_PHIVE/NAA_amp_map.nii.gz",
        "maps/Orig_PHIVE/NAA_crlb_map.nii.gz",
        "maps/Orig/Glu_amp_map.mnc",
        "maps/QualityAndOutlier_Clip/Glu_amp_map.nii",
        "maps/WaterReference/Water_amp_map.nii.gz",
        "maps/SpecMap_Raw_real.nii.gz",
        "maps/SpecMap_Processed_real.nii.gz",
        "maps/SpecMap_PHIVEFit_real.nii.gz",
        "maps/csi_template.nii.gz",
        "maps/magnitude.nii.gz",
        "AlignFreq/B0map_Hz.nii.gz",
        "CombinedCSI_beforeWalrus.mat",
        "spectra/CoordFiles/NoName_x01_y01_z01.coord",
      ].map((p) => file(`run/${p}`)),
      parameters("run/Parameters.mat"),
    ];
    const fire = [
      "rep_1/Spectra.nii.gz",
      "rep_1/Spectra.grid.json",
      "rep_1/NAA_walrus.nii.gz",
      "meta.json",
      "steps/rep_1/Spectra.nii.gz",
    ].map((p) => file(`fire/${p}`));
    const dicom = [mp2rage("dicom/UNI/IM_0001.dcm"), mp2rage("dicom/UNI/IM_0002.dcm")];
    expect([await readAs(part1), await readAs(fire), await readAs(dicom)]).toMatchInlineSnapshot(`
      [
        [
          [
            "run",
            "run/maps/Orig_SpatialRegu/NAA_amp_map.nii.gz map-nifti NAA_walrus_spreg  ",
            "run/maps/Orig_PHIVE/NAA_amp_map.nii.gz map-nifti NAA_walrus_phive  ",
            "run/maps/Orig_PHIVE/NAA_crlb_map.nii.gz map-nifti NAA_crlb_walrus_phive  ",
            "run/maps/Orig/Glu_amp_map.mnc map-nifti Glu_walrus_lcmodel  ",
            "run/maps/QualityAndOutlier_Clip/Glu_amp_map.nii map-nifti Glu_walrus_lcmodel_clip  ",
            "run/maps/WaterReference/Water_amp_map.nii.gz map-nifti Water_amp_map  ",
            "run/maps/SpecMap_Raw_real.nii.gz spectra-nifti Spectra_unprocessed 297221816 false",
            "run/maps/SpecMap_Processed_real.nii.gz spectra-nifti Spectra_walrus 297221816 true",
            "run/maps/SpecMap_PHIVEFit_real.nii.gz spectra-nifti Fits_walrus_phive 297221816 true",
            "run/maps/csi_template.nii.gz grid-template   ",
            "run/maps/magnitude.nii.gz anatomical-nifti magnitude  ",
            "run/AlignFreq/B0map_Hz.nii.gz map-nifti B0map_Hz  ",
            "run/CombinedCSI_beforeWalrus.mat ignored   ",
            "run/spectra/CoordFiles/NoName_x01_y01_z01.coord lcmodel-coord NoName_x01_y01_z01  ",
            "run/Parameters.mat lcmodel-params   ",
          ],
        ],
        [
          [
            "fire",
            "fire/rep_1/Spectra.nii.gz spectra-nifti Spectra  ",
            "fire/rep_1/Spectra.grid.json grid-sidecar Spectra  ",
            "fire/rep_1/NAA_walrus.nii.gz map-nifti NAA_walrus  ",
            "fire/meta.json meta-json   ",
          ],
        ],
        [
          [
            "dicom",
            "dicom/UNI/IM_0001.dcm anatomical-dicom UNI_Images  ",
            "dicom/UNI/IM_0002.dcm anatomical-dicom UNI_Images  ",
          ],
        ],
      ]
    `);
  });
});

describe("several folders dropped together", () => {
  it("are one study when they complement each other", async () => {
    const pkgs = groupFilesByStudy(
      await classify([
        file("maps/NAA_walrus.nii.gz"),
        file("SpecMAP/Spectra.nii.gz"),
        file("SpecMAP/Spectra.grid.json"),
        mp2rage("MP2RAGE/UNI/IM_0001.dcm"),
      ]),
    );
    expect(pkgs.map((p) => p.name)).toEqual(["maps + SpecMAP + MP2RAGE"]);
    const g = group(pkgs[0].files);
    expect([...g.maps.keys()]).toEqual(["NAA_walrus"]);
    expect([...g.spectra.keys()]).toEqual(["Spectra"]);
    expect([...g.anatomicals.keys()]).toEqual(["UNI_Images"]);
  });

  it("are one study when they are the repetitions of one run", async () => {
    const pkgs = groupFilesByStudy(
      await classify([file("rep_1/Spectra.nii.gz"), file("rep_2/Spectra.nii.gz"), file("rep_1/NAA.nii.gz")]),
    );
    expect(pkgs).toHaveLength(1);
  });

  it("stay several studies when each is a whole study", async () => {
    const pkgs = groupFilesByStudy(
      await classify([
        file("sub-01/rep_1/Spectra.nii.gz"),
        file("sub-01/rep_1/NAA.nii.gz"),
        file("sub-02/rep_1/Spectra.nii.gz"),
        file("sub-02/rep_1/NAA.nii.gz"),
      ]),
    );
    expect(pkgs.map((p) => p.name).sort()).toEqual(["sub-01", "sub-02"]);
  });

  it("stay several studies when their DICOMs name different studies", async () => {
    const pkgs = groupFilesByStudy(
      await classify([file("maps/NAA.nii.gz"), mp2rage("a/UNI/IM_1.dcm", "1.2.3"), mp2rage("b/UNI/IM_1.dcm", "1.2.4")]),
    );
    expect(pkgs.length).toBeGreaterThan(1);
  });

  it("leave a single folder's studies as they were", async () => {
    const pkgs = groupFilesByStudy(await classify([file("all/a/x/NAA.nii.gz"), file("all/b/x/Spectra.nii.gz")]));
    expect(pkgs.map((p) => p.name).sort()).toEqual(["a", "b"]);
  });
});

describe("additions while others run", () => {
  /** What the app does on "+ Add to study": add to the study it was started on. */
  function adder(studies: { list: StudyPackage[] }, delays: number[]) {
    const queue = serially();
    return (id: string, files: File[]) =>
      queue(async () => {
        const before = studies.list.find((s) => s.id === id)!.files;
        const added = await addToStudy(before, files);
        await new Promise((r) => setTimeout(r, delays.shift() ?? 0));
        const next = replaceStudyFiles(studies.list, id, before, added.files);
        if (next) studies.list = next;
        return next !== null;
      });
  }

  it("applies overlapping additions one after another, each to its own study", async () => {
    const a = { id: "a", name: "a", files: await load(mapFolder("Orig_SpatialRegu")) };
    const b = { id: "b", name: "b", files: await load([file("rep_1/NAA.nii.gz")]) };
    const studies = { list: [a, b] };
    const add = adder(studies, [20, 0]);
    // The first addition is slow; a second one starts meanwhile. Study b is not touched.
    const done = await Promise.all([add("a", specMaps(true)), add("a", [parameters("Parameters.mat")])]);
    expect(done).toEqual([true, true]);
    expect(studies.list[1]).toBe(b);
    const g = group(studies.list[0].files);
    expect([...g.spectra.keys()].sort()).toEqual([
      "Fits_walrus_phive",
      "Fits_walrus_spreg",
      "Spectra_unprocessed",
      "Spectra_walrus",
    ]);
  });

  it("drops an addition to a study that changed or went away meanwhile", () => {
    const a = { id: "a", name: "a", files: [] as ClassifiedFile[] };
    const files = [{ file: file("x.nii"), category: "map-nifti" as const }];
    expect(replaceStudyFiles([a], "a", a.files, files)?.[0].files).toBe(files);
    expect(replaceStudyFiles([{ ...a, files: [...files] }], "a", a.files, files)).toBeNull();
    expect(replaceStudyFiles([], "a", a.files, files)).toBeNull();
  });
});

describe("sameFile", () => {
  it("knows a file chosen again by name, size, time and folder", () => {
    expect(sameFile(file("a/maps/NAA.nii.gz"), file("maps/NAA.nii.gz"))).toBe(true);
    expect(sameFile(file("maps/NAA.nii.gz"), file("", "NAA.nii.gz"))).toBe(true);
    expect(sameFile(file("Orig_PHIVE/NAA.nii.gz"), file("Orig_SpatialRegu/NAA.nii.gz"))).toBe(false);
    expect(sameFile(file("a/maps/SpecMap_Raw_real.nii.gz"), file("b/maps/SpecMap_Raw_real.nii.gz"))).toBe(false);
    expect(sameFile(file("x/a/maps/NAA.nii.gz"), file("a/maps/NAA.nii.gz"))).toBe(true);
    expect(sameFile(file("a/maps/NAA.nii.gz"), file("amaps/NAA.nii.gz"))).toBe(false);
    expect(sameFile(file("maps/NAA.nii.gz"), file("maps/NAA.nii.gz", undefined, "x"))).toBe(false);
  });
});

describe("selectionLabel", () => {
  it("names the folders a selection was made of", () => {
    expect(selectionLabel([file("maps/a.nii"), file("maps/Orig/b.nii"), file("SpecMAP/c.nii")])).toBe("maps + SpecMAP");
    expect(selectionLabel([file("", "a.nii"), file("", "b.nii")])).toBe("(files)");
  });
});

describe("missingParts", () => {
  it("says that maps came without spectra", async () => {
    const g = group(await classify(mapFolder("Orig_SpatialRegu")));
    expect(missingParts(g)).toEqual([expect.stringMatching(/^Maps loaded, no spectra yet: add the spectra/)]);
  });

  it("says that spectral maps came without Parameters.mat, until it is there", async () => {
    const without = group(await classify(specMaps(false)));
    expect(missingParts(without)).toEqual([expect.stringMatching(/without their run's Parameters\.mat/)]);
    const withIt = group(await classify([...specMaps(false), parameters("Parameters.mat")]));
    expect(missingParts(withIt)).toEqual([]);
  });

  it("says which sidecars pipeline NIfTI spectra lack", async () => {
    const bare = group(await classify([file("rep_1/Spectra.nii.gz"), file("rep_1/NAA.nii.gz")]));
    expect(missingParts(bare)).toEqual([
      "Spectra loaded without .grid.json and meta.json: add them (or the .mrs.nii.gz files) from the same folder for the ppm axis.",
    ]);
    const complete = group(
      await classify([file("rep_1/Spectra.nii.gz"), file("rep_1/Spectra.grid.json"), file("rep_1/meta.json")]),
    );
    expect(missingParts(complete)).toEqual([]);
    const mrs = group(await classify([file("rep_1/Spectra.nii.gz"), file("rep_1/Spectra.mrs.nii.gz")]));
    expect(missingParts(mrs)).toEqual([]);
  });

  it("says nothing of a whole study", async () => {
    const g = group(await classify([...RUN.map((p) => file(`run/${p}`)), parameters("run/Parameters.mat")]));
    expect(missingParts(g)).toEqual([]);
  });
});
