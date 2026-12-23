import { describe, expect, it } from "vitest";
import { classify, group, groupFilesByStudy } from "./classify";
import { assignRelativePath } from "./dropFiles";
import { loadMapSeries } from "./map";
import { readNiftiBuffer, scalarValues, parseNifti1Header, voxelCount } from "./nifti";
import { runFiles, type RunSpec } from "./runFixture";
import { parseRunRecord } from "./runRecord";
import { loadSeriesCubes } from "./studyCubes";
import { addToStudy, missingParts } from "./studyParts";
import { studyProvenance } from "./studyProvenance";
import { voxelSpectrum } from "./spectra";

const file = (path: string, body = "") => assignRelativePath(new File([body], path.split("/").pop()!), path);
const loose = (f: File, path = f.name) => assignRelativePath(new File([f], f.name), path.includes("/") ? path : "");
const studies = async (files: File[]) => groupFilesByStudy(await classify(files));
const only = async (files: File[]) => {
  const pkgs = await studies(files);
  expect(pkgs).toHaveLength(1);
  return group(pkgs[0].files);
};
const series = (m: Map<string, unknown>) => [...m.keys()].sort();
const values = async (g: Awaited<ReturnType<typeof only>>, name: string) => {
  const map = await loadMapSeries(g.maps.get(name)!, name, null);
  const buf = await readNiftiBuffer(map.niftiFile);
  const h = parseNifti1Header(buf);
  return { map, v: [...scalarValues(buf, h, voxelCount(h))!].map((x) => Number(x.toPrecision(6))) };
};

const MAPS = ["B0map_Hz", "NAA_crlb_walrus", "NAA_tCr_walrus", "NAA_walrus"];
const SPECTRA = ["Baselines_walrus", "Fits_walrus", "Spectra", "Spectra_walrus", "Spectra_window_walrus"];

describe("a run with a run.json", () => {
  it.each([true, false])("is one study in either layout (subfolders: %s)", async (folders) => {
    const pkgs = await studies(runFiles({ folders, repetitions: 2 }).files);
    expect(pkgs.map((p) => p.name)).toEqual(["out"]);
    const g = group(pkgs[0].files);
    expect(series(g.maps)).toEqual(MAPS);
    expect(series(g.spectra)).toEqual(SPECTRA);
    expect(series(g.anatomicals)).toEqual(["PatrefImage"]);
    expect(g.maps.get("NAA_walrus")).toHaveLength(2);
    expect(g.metaJson).toBeNull();
    const { keys, reps, warnings } = await loadSeriesCubes(g);
    expect(keys).toEqual([1, 2]);
    expect(reps.get("Fits_walrus")).toHaveLength(2);
    expect(warnings).toEqual([]);
  });

  it("names both fitters of one run apart", async () => {
    const g = await only(runFiles({ fitters: ["phive", "spatialregu"] }).files);
    expect(series(g.maps)).toEqual(
      ["B0map_Hz", "NAA_crlb_walrus_phive", "NAA_crlb_walrus_spreg", "NAA_tCr_walrus_phive"].concat([
        "NAA_tCr_walrus_spreg",
        "NAA_walrus_phive",
        "NAA_walrus_spreg",
      ]),
    );
    expect(g.spectra.has("Fits_walrus_spreg")).toBe(true);
  });

  it("goes by the record, not by the file names", async () => {
    const { json, files } = runFiles();
    const outputs = (json.outputs as { path: string; name: string }[]).map((o, i) => ({
      ...o,
      name: `s${i}`,
      path: `rep_1/x/s${i}${o.path.endsWith(".mrs.nii.gz") ? ".mrs.nii.gz" : ".nii"}`,
    }));
    const renamed = files.slice(1).map((f, i) => {
      const path = `out/${outputs[i].path}`;
      return assignRelativePath(new File([f], path.split("/").pop()!), path);
    });
    const g = await only([file("out/run.json", JSON.stringify({ ...json, outputs })), ...renamed]);
    expect(series(g.maps)).toEqual(MAPS);
    expect(series(g.spectra)).toEqual(SPECTRA);
    expect(series(g.anatomicals)).toEqual(["PatrefImage"]);
  });

  it("keeps an unsuppressed fit unsuppressed beside WALRUS spectra", async () => {
    const { json, files } = runFiles();
    const outputs = (json.outputs as { fitter?: string }[]).map((o) => (o.fitter ? { ...o, suppression: "none" } : o));
    const g = await only([file("out/run.json", JSON.stringify({ ...json, outputs })), ...files.slice(1)]);
    expect(g.maps.has("NAA")).toBe(true);
    expect(g.spectra.has("Fits")).toBe(true);
  });

  it("keeps the pipeline's name for a quantity the viewer does not know", () => {
    const outputs = [
      { path: "rep_1/SNR.nii", name: "SNR", repetition: 1, kind: "map", quantity: "snr", suppression: "walrus" },
      { path: "rep_1/a.nii", name: "a", repetition: 1, kind: "map", quantity: "amplitude", metabolite: "NAA" },
      { path: "rep_1/b.nii", name: "b", repetition: 1, kind: "map", quantity: "amplitude", metabolite: "NAA" },
      { path: "../c.nii", name: "c", repetition: 1, kind: "map" },
      { path: "rep_1/t.csv", name: "t", repetition: 1, kind: "table" },
    ];
    const r = parseRunRecord({ schema: "deep-crt-mrsi-run", schema_version: "1.7", outputs })!;
    expect(r.problem).toBeUndefined();
    expect(r.outputs.map((o) => o.arrayName)).toEqual(["SNR_walrus", "a", "b"]);
    const mM = { ...outputs[1], suppression: "walrus" };
    const names = (rows: Record<string, unknown>[]) =>
      parseRunRecord({ schema: "deep-crt-mrsi-run", schema_version: "1.0", outputs: rows })!.outputs.map(
        (o) => o.arrayName,
      );
    const naa = { ...mM, path: "rep_1/NAA.nii", name: "NAA" };
    const molal = { ...mM, path: "rep_1/NAA_mM.nii", name: "NAA_mM" };
    expect(names([naa, molal])).toEqual(["NAA_walrus", "NAA_mM_walrus"]);
    expect(names([molal, naa])).toEqual(["NAA_mM_walrus", "NAA_walrus"]);
    // Names that differ only by a suffix the grammar strips, and names that do not differ.
    expect(new Set(names([naa, { ...naa, path: "rep_1/NAA_phive.nii", name: "NAA_phive" }])).size).toBe(2);
    expect(new Set(names([naa, { ...naa, path: "rep_1/x/NAA.nii" }])).size).toBe(2);
  });

  it("takes files of the folder that the record does not list by their names", async () => {
    const g = await only([...runFiles().files, file("out/rep_1/maps/Extra_crlb.nii"), file("out/anat/T1.nii")]);
    expect(g.maps.has("Extra_crlb")).toBe(true);
    expect(g.anatomicals.has("T1")).toBe(true);
  });

  it("loads without the listed files that are missing", async () => {
    const { files } = runFiles();
    const g = await only(files.filter((f) => !/NAA_tCr|Fits/.test(f.name)));
    expect(series(g.maps)).toEqual(MAPS.filter((n) => n !== "NAA_tCr_walrus"));
    expect(g.spectra.has("Fits_walrus")).toBe(false);
  });

  it("keeps several runs dropped with their parent folder apart", async () => {
    const run = (dir: string) => runFiles({ dir, repetitions: 2 }).files;
    const pkgs = await studies([...run("all/a"), ...run("all/b"), ...run("all/s1/x"), ...run("all/s2/x")]);
    expect(pkgs.map((p) => p.name).sort()).toEqual(["a", "all/s1/x", "all/s2/x", "b"]);
    for (const p of pkgs) expect(group(p.files).maps.get("NAA_walrus")).toHaveLength(2);
  });

  it("leaves a study without run.json beside a run to the name rules", async () => {
    const old = ["NAA.nii", "NAA_crlb.nii", "meta.json"].map((n) => file(`all/old/rep_1/${n}`, "{}"));
    const pkgs = await studies([...runFiles({ dir: "all/a" }).files, ...old]);
    expect(pkgs.map((p) => p.name).sort()).toEqual(["a", "old"]);
    const g = group(pkgs.find((p) => p.name === "old")!.files);
    expect(series(g.maps)).toEqual(["NAA", "NAA_crlb"]);
    expect(g.maps.get("NAA")![0].output).toBeUndefined();
    expect(g.metaJson).not.toBeNull();
  });

  it("leaves out the hand-over files when results are present", async () => {
    const steps = [file("out/steps/steps.json", '{"schema":"deep-crt-mrsi-steps"}')].concat(
      ["rep_1/csi.nii.gz", "rep_2/csi.nii.gz", "mask.nii.gz"].map((n) => file(`out/steps/${n}`)),
    );
    const g = await only([...runFiles().files, ...steps]);
    expect(series(g.maps)).toEqual(MAPS);
    expect([g.ignored, g.metaJson]).toEqual([4, null]);
  });

  it("joins an anatomical folder dropped beside the run, hand-over files or not", async () => {
    const extra = [file("out/steps/rep_1/csi.nii.gz"), file("anat/T1.nii.gz")];
    const g = await only([...runFiles().files, ...extra]);
    expect(series(g.anatomicals)).toEqual(["PatrefImage", "T1"]);
  });
});

describe("parts of a run chosen on their own", () => {
  const { files } = runFiles({ repetitions: 2 });

  it("matches loose files by name", async () => {
    const g = await only(files.filter((f) => !f.webkitRelativePath.includes("rep_2")).map((f) => loose(f)));
    expect(series(g.maps)).toEqual(MAPS);
    expect(g.maps.get("NAA_walrus")![0].output?.scale).toBe(0.001);
  });

  it("matches the maps folder, and a run folder beside a loose run.json", async () => {
    const maps = files.filter((f) => f.webkitRelativePath.includes("rep_1/maps"));
    const g = await only([loose(files[0]), ...maps.map((f) => loose(f, `maps/${f.name}`))]);
    expect(series(g.maps)).toEqual(MAPS);
    const whole = await studies([loose(files[0]), ...files.slice(1)]);
    expect(whole.map((p) => p.name)).toEqual(["out"]);
    expect(series(group(whole[0].files).maps)).toEqual(MAPS);
  });

  it("leaves the repetition open when a name fits several, and the file when they differ", async () => {
    const g = await only([files[0], files.find((f) => f.name === "NAA.nii")!].map((f) => loose(f)));
    expect(g.maps.get("NAA_walrus")![0].output).toMatchObject({ scale: 0.001, repetition: undefined });
    const { json } = runFiles({ repetitions: 2 });
    const outputs = (json.outputs as { repetition: number; scale: number }[]).map((o) => ({
      ...o,
      scale: o.scale * o.repetition,
    }));
    const record = loose(file("run.json", JSON.stringify({ ...json, outputs })));
    const h = await only([record, loose(files.find((f) => f.name === "NAA.nii")!)]);
    expect(h.maps.get("NAA")![0].output).toBeUndefined();
  });

  it("leaves the repetition of a loose file open beside one repetition's own file", async () => {
    const [record, naa] = [files[0], files.find((f) => f.webkitRelativePath === "out/rep_1/maps/NAA.nii")!];
    const copy = loose(naa);
    const cfs = await classify([record, naa, copy]);
    expect(cfs.find((cf) => cf.file === naa)?.output?.repetition).toBe(1);
    expect(cfs.find((cf) => cf.file === copy)?.output).toMatchObject({ scale: 0.001, repetition: undefined });
  });

  it("names the suppression where the repetition is open", async () => {
    const names = ["run.json", "Spectra_walrus.mrs.nii.gz"];
    const g = await only(names.map((n) => loose(files.find((f) => f.name === n)!)));
    expect((await studyProvenance(g, "walrus", null, []))!.flags.waterLipidRemoval).toBe("WALRUS");
  });

  it("leaves another study's files of the same names alone beside a whole run", async () => {
    const old = ["NAA.nii", "NAA_crlb.nii"].map((n) => file(`rep_1/maps/${n}`));
    const cfs = await classify([...files, ...old]);
    for (const f of old) expect(cfs.find((cf) => cf.file === f)?.output).toBeUndefined();
  });

  it("knows the hand-over files beside a loose run.json", async () => {
    const inside = files.map((f) => loose(f, f.webkitRelativePath.replace(/^out\//, "")));
    const g = await only([...inside, file("steps/mask.nii.gz"), file("steps/rep_1/csi.nii.gz")]);
    expect(series(g.maps)).toEqual(MAPS);
    expect(g.ignored).toBe(2);
  });

  it("reads the files by their names until run.json is added", async () => {
    const before = await classify(files.slice(1));
    expect(before.find((cf) => cf.file.name === "NAA.nii")?.output).toBeUndefined();
    const added = await addToStudy(before, [files[0]]);
    expect(added.renamed).toBeGreaterThan(0);
    expect(series(group(added.files).maps)).toEqual(MAPS);
    // Classified again, nothing changes.
    const copies = added.files.map((cf) => ({ ...cf, output: cf.output && { ...cf.output } }));
    expect((await addToStudy(copies, [file("x/T1.nii")])).renamed).toBe(0);
  });
});

describe("the format version", () => {
  const withJson = (json: RunSpec["json"]) => only(runFiles({ json }).files);

  it("accepts every 1.x", async () => {
    const g = await withJson({ schema_version: "1.12", new_key: {} });
    expect(g.maps.get("NAA_walrus")![0].output).toBeDefined();
    expect(missingParts(g)).toEqual([]);
  });

  it("says that it does not know a newer major version and goes by the names", async () => {
    const g = await withJson({ schema_version: "2.0" });
    expect(missingParts(g)).toEqual([expect.stringMatching(/format version 2\.0.*reads 1\.x/)]);
    expect(series(g.maps)).toEqual(MAPS);
    expect(g.maps.get("NAA_walrus")![0].output).toBeUndefined();
    expect(g.metaJson).toBeNull();
  });

  it("says that run.json is broken, and leaves another tool's alone", async () => {
    const results = runFiles().files.slice(1);
    const broken = await only([file("out/run.json", '{"schema": "deep-'), ...results]);
    expect(missingParts(broken)[0]).toMatch(/run\.json could not be read/);
    expect(broken.metaJson).toBeNull();
    const foreign = group(await classify([file("out/run.json", '{"tool": "x"}'), ...results]));
    expect([foreign.runRecords, foreign.metaJson, foreign.ignored]).toEqual([undefined, null, 1]);
  });
});

describe("values under the record", () => {
  it("applies the recorded scale once, after the header's", async () => {
    const { map, v } = await values(await only(runFiles().files), "NAA_walrus");
    expect(v).toEqual([0, 2, 4, 8]);
    expect([map.source, map.unit]).toEqual(["recorded", undefined]);
  });

  it("reads uncertainties in percent and takes no value for the undefined marker", async () => {
    const { map, v } = await values(await only(runFiles().files), "NAA_crlb_walrus");
    expect(v).toEqual([0, 5, 1200.05, NaN]);
    expect(map.unit).toBe("%");
  });

  it("reads a ratio plain and a field map in Hz", async () => {
    const g = await only(runFiles().files);
    expect((await values(g, "NAA_tCr_walrus")).v).toEqual([0, 0.9, 1.5, 1.2]);
    const b0 = await values(g, "B0map_Hz");
    expect([b0.v, b0.map.unit]).toEqual([[-5, 0, 5, 10], "Hz"]);
  });

  it("keeps the stored values without a record", async () => {
    const g = await only(runFiles().files.slice(1));
    expect((await values(g, "NAA_walrus")).v).toEqual([0, 2000, 4000, 8000]);
  });

  it("scales spectra and keeps their acquired points", async () => {
    const { json, files } = runFiles();
    const outputs = (json.outputs as object[]).map((o) => ({ ...o, scale: 0.5 }));
    const cube = async (fs: File[]) => {
      const g = await only(fs);
      expect(g.spectra.get("Spectra_walrus")![0].output?.acquiredPoints).toBe(24);
      const c = (await loadSeriesCubes(g)).reps.get("Spectra_walrus")![0]!;
      return (await voxelSpectrum(c, 1, 0, 0)).real[3];
    };
    const half = await cube([file("out/run.json", JSON.stringify({ ...json, outputs })), ...files.slice(1)]);
    expect(half).toBeCloseTo((await cube(files)) / 2, 4);
  });
});

describe("provenance from run.json", () => {
  it("lists the steps, settings and warnings of the shown suppression and fitter", async () => {
    const g = await only(runFiles({ fitters: ["phive", "spatialregu"], repetitions: 2 }).files);
    const r = await studyProvenance(g, "walrus", "spreg", []);
    expect(r.source).toBe("run.json");
    expect(r.flags).toMatchObject({
      b0Corrected: true,
      waterLipidRemoval: "WALRUS model model_1",
      fitter: "SpatialRegu",
      basis: "297.22 MHz",
      pipelineVersion: "Deep-CRT-MRSI 1.5.2",
      sourceFile: "synthetic.dat",
      gitState: "abc1234",
    });
    expect(r.steps.map((s) => s.method)).toEqual([
      "Coil combination",
      "FID cropping",
      "B0 correction",
      "Water and lipid removal",
      "Spectral fitting",
    ]);
    expect(r.steps[1].details).toBe("from points 1024, to points 840");
    expect(r.steps[4].details).toBe("SpatialRegu, basis mhz 297.22");
    const both = await studyProvenance(g, "walrus", null, []);
    expect(both.flags.fitter).toBe("PHIVE, SpatialRegu");
    expect(r.warnings).toEqual(["spatialregu-dwell-mismatch (input resized)"]);
    expect(r.settings).toEqual([
      { name: "walrus", value: "3T", source: "protocol" },
      { name: "fitting", value: "both", source: "flag" },
    ]);
  });

  it("finds the record when the page's state hands out copies of its entries", async () => {
    const pkg = groupFilesByStudy(await classify(runFiles().files))[0];
    const copies = pkg.files.map((cf) => (cf.output ? { ...cf, output: { ...cf.output } } : cf));
    const r = await studyProvenance(group(copies), "walrus", null, []);
    expect([r.source, r.flags.fitter]).toEqual(["run.json", "PHIVE"]);
  });

  it("says what the unsuppressed spectra did not go through", async () => {
    const r = await studyProvenance(await only(runFiles().files), "raw", null, []);
    expect(r.flags).toMatchObject({ b0Corrected: false, waterLipidRemoval: "none", fitter: "none" });
    expect(r.warnings).toEqual([]);
  });
});
