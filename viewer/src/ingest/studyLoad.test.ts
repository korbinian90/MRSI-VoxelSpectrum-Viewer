import { describe, it, expect, vi } from "vitest";
import { invertAffine4 } from "./affine";
import { AFFINE, testCube } from "./cubeFixture";
import type { LcmodelStudyLoad } from "./lcmodelStudy";
import type { GridGeometry, SpectraCube } from "./spectra";
import type { loadLcmodelCubes, loadSeriesCubes } from "./studyCubes";
import { classified, testStudy } from "./studyFixture";
import { loadStudy, type StudyLoaders, type StudyLoadSink } from "./studyLoad";

type Series = Awaited<ReturnType<typeof loadSeriesCubes>>;
type Lcmodel = Awaited<ReturnType<typeof loadLcmodelCubes>>;

function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/** Lets every settled promise run its continuations. */
const settle = () => new Promise((r) => setTimeout(r, 0));

/** Loaders that wait to be resolved by the test, and a log of the calls. */
function pendingLoaders() {
  const log: string[] = [];
  const series = deferred<Series>();
  const lcmodel = deferred<Lcmodel>();
  const signal = deferred<File | null>();
  const grids = deferred<string | null>();
  const grid = deferred<GridGeometry | null>();
  const empty = deferred<Set<string>>();
  const loaders: StudyLoaders = {
    seriesCubes: () => (log.push("seriesCubes"), series.promise),
    lcmodelCubes: () => (log.push("lcmodelCubes"), lcmodel.promise),
    signalImage: () => (log.push("signalImage"), signal.promise),
    checkGrids: () => (log.push("checkGrids"), grids.promise),
    gridGeometry: () => (log.push("gridGeometry"), grid.promise),
    emptyAnatomicals: () => (log.push("emptyAnatomicals"), empty.promise),
    specmapMirror: async () => [],
    zeroFill: async () => ({ fills: new Map(), warnings: [] }),
  };
  return { log, loaders, series, lcmodel, signal, grids, grid, empty };
}

/** A sink that logs which steps reached it and keeps what they carried. */
function recordingSink() {
  const steps: string[] = [];
  const got: Record<string, unknown[]> = {};
  const note =
    (name: string) =>
    (...args: unknown[]) => {
      steps.push(name);
      got[name] = args;
    };
  const sink: StudyLoadSink = {
    b0References: note("b0References"),
    lcmodel: note("lcmodel"),
    spectra: note("spectra"),
    gridWarning: note("gridWarning"),
    grid: note("grid"),
    emptyAnatomicals: note("emptyAnatomicals"),
    base: note("base"),
    error: note("error"),
    done: note("done"),
  };
  return { steps, got, sink };
}

const series = (cubes: Record<string, SpectraCube[]>, over: Partial<Series> = {}): Series => ({
  reps: new Map(Object.entries(cubes)),
  keys: [null],
  times: [null],
  warnings: [],
  bases: [],
  ...over,
});

/** The pick grid of `testCube`. */
const GRID: GridGeometry = { inv: invertAffine4(AFFINE)!, dims: [1, 1, 1] };

/** A study with a PatrefImage, the grid picks map through, and a map. */
const study = () =>
  testStudy({
    anatomicals: new Map([["PatrefImage", [classified(new File([], "patref.nii"), "anatomical-nifti")]]]),
    maps: new Map([["NAA", [classified(new File([], "naa.nii"), "map-nifti")]]]),
  });

describe("loadStudy", () => {
  it("loads the spectra, then the pick grid, then chooses the base image", async () => {
    const p = pendingLoaders();
    const s = recordingSink();
    const done = loadStudy(study(), 2, s.sink, () => false, p.loaders);
    await settle();
    expect(p.log).toEqual(["seriesCubes"]);

    p.series.resolve(series({ Spectra: [testCube()] }));
    await settle();
    expect(s.steps).toEqual(["b0References", "spectra"]);
    expect(p.log).toEqual(["seriesCubes", "checkGrids"]);

    p.grids.resolve(null);
    await settle();
    expect(p.log.at(-1)).toBe("gridGeometry");
    expect(s.steps.at(-1)).toBe("gridWarning");

    p.grid.resolve(GRID);
    await settle();
    expect(p.log.at(-1)).toBe("emptyAnatomicals");
    expect(s.steps.at(-1)).toBe("grid");

    p.empty.resolve(new Set());
    await done;
    expect(s.steps).toEqual(["b0References", "spectra", "gridWarning", "grid", "emptyAnatomicals", "base", "done"]);
    expect(s.got.grid).toEqual([GRID, { label: "PatrefImage", geometry: undefined }]);
    expect(s.got.base).toEqual(["PatrefImage", null]);
  });

  it("hands over nothing of a study superseded while its spectra load", async () => {
    const p = pendingLoaders();
    const s = recordingSink();
    let cancelled = false;
    const done = loadStudy(study(), 2, s.sink, () => cancelled, p.loaders);
    cancelled = true;
    p.series.resolve(series({ Spectra: [testCube()] }));
    await done;
    expect(s.steps).toEqual([]);
    expect(p.log).toEqual(["seriesCubes"]);
  });

  it("stops a study superseded while its grid loads before the grid and the base", async () => {
    const p = pendingLoaders();
    const s = recordingSink();
    let cancelled = false;
    const done = loadStudy(study(), 2, s.sink, () => cancelled, p.loaders);
    p.series.resolve(series({ Spectra: [testCube()] }));
    p.grids.resolve(null);
    await settle();
    expect(p.log.at(-1)).toBe("gridGeometry");
    cancelled = true;
    p.grid.resolve(GRID);
    await done;
    expect(s.steps).toEqual(["b0References", "spectra", "gridWarning"]);
    expect(p.log).not.toContain("emptyAnatomicals");
  });

  it("reports a failure of the current study, and not of a superseded one", async () => {
    const p = pendingLoaders();
    const s = recordingSink();
    const done = loadStudy(study(), 2, s.sink, () => false, p.loaders);
    p.series.reject(new Error("unreadable"));
    await done;
    expect(s.steps).toEqual(["error", "done"]);
    expect(s.got.error).toEqual(["unreadable"]);

    const q = pendingLoaders();
    const t = recordingSink();
    let cancelled = false;
    const late = loadStudy(study(), 2, t.sink, () => cancelled, q.loaders);
    cancelled = true;
    q.series.reject(new Error("unreadable"));
    await late;
    expect(t.steps).toEqual([]);
  });

  it("keeps the B0Reference series apart from the spectra", async () => {
    const p = pendingLoaders();
    const s = recordingSink();
    const ref = testCube({ name: "B0Reference" });
    const done = loadStudy(study(), 2, s.sink, () => false, p.loaders);
    p.series.resolve(series({ Spectra: [testCube()], B0Reference: [ref] }));
    p.grids.resolve("mis-scaled");
    p.grid.resolve(null);
    p.empty.resolve(new Set());
    await done;
    expect(s.got.b0References).toEqual([[ref]]);
    const spectra = s.got.spectra[0] as { reps: Map<string, unknown>; cubes: Map<string, SpectraCube> };
    expect([...spectra.reps.keys()]).toEqual(["Spectra"]);
    expect([...spectra.cubes.keys()]).toEqual(["Spectra"]);
    expect(s.got.gridWarning[0]).toBe("mis-scaled");
    expect(s.got.grid).toEqual([null, { label: "PatrefImage", geometry: undefined }]);
  });

  it("reads a Part1 / LCModel folder when the study has no spectra series", async () => {
    const p = pendingLoaders();
    const s = recordingSink();
    const g = testStudy({ lcmodelCoords: [classified(new File([], "x.coord"), "lcmodel-coord")] });
    const done = loadStudy(g, 1, s.sink, () => false, p.loaders);
    p.series.resolve(series({}));
    await settle();
    expect(p.log).toEqual(["seriesCubes", "lcmodelCubes"]);
    const lcmodel = { voxels: 1 } as LcmodelStudyLoad;
    const base = { name: "lc_signal", niftiFile: new File([], "lc.nii") };
    p.lcmodel.resolve({ cubes: new Map([["Spectra", testCube()]]), base, lcmodel });
    p.grids.resolve(null);
    p.empty.resolve(new Set());
    await done;
    expect(s.got.lcmodel).toEqual([lcmodel, 0]);
    expect((s.got.spectra[0] as { bases: unknown[] }).bases).toEqual([base]);
    // No image series: the base is the one collapsed from the spectra.
    expect(s.got.base).toEqual([null, null]);
  });

  it("reads the .coord files in place of LCModel's spectral maps made from them, and says so", async () => {
    const p = pendingLoaders();
    const s = recordingSink();
    const g = testStudy({ lcmodelCoords: [classified(new File([], "x.coord"), "lcmodel-coord")] });
    const done = loadStudy(g, 1, s.sink, () => false, p.loaders);
    p.series.resolve(series({ Fits_lcmodel: [testCube({ name: "Fits_lcmodel" })] }));
    await settle();
    expect(p.log).toEqual(["seriesCubes", "lcmodelCubes"]);
    const lcmodel = { voxels: 1, notes: [] as string[] } as LcmodelStudyLoad;
    const base = { name: "lc_signal", niftiFile: new File([], "lc.nii") };
    p.lcmodel.resolve({ cubes: new Map([["Spectra", testCube()]]), base, lcmodel });
    p.grids.resolve(null);
    p.empty.resolve(new Set());
    await done;
    expect([...(s.got.spectra[0] as { cubes: Map<string, unknown> }).cubes.keys()]).toEqual(["Spectra"]);
    expect(lcmodel.notes).toEqual(["Fits_lcmodel not shown: read from the .coord files instead"]);
  });

  it("keeps LCModel's spectral maps when no .coord file is readable", async () => {
    const p = pendingLoaders();
    const s = recordingSink();
    const g = testStudy({ lcmodelCoords: [classified(new File([], "x.coord"), "lcmodel-coord")] });
    const done = loadStudy(g, 1, s.sink, () => false, p.loaders);
    p.series.resolve(series({ Fits_lcmodel: [testCube({ name: "Fits_lcmodel" })] }));
    await settle();
    p.lcmodel.reject(new Error("no readable .coord file"));
    p.grids.resolve(null);
    p.empty.resolve(new Set());
    await done;
    const got = s.got.spectra[0] as { cubes: Map<string, unknown>; warnings: string[] };
    expect([...got.cubes.keys()]).toEqual(["Fits_lcmodel"]);
    expect(got.warnings).toContain(".coord files not read: no readable .coord file");
    expect(s.got.lcmodel).toEqual([null, 1]);
  });

  it("checks Part2's spectral maps for the mirror only when they are what is shown", async () => {
    const fitFile = classified(new File([], "SpecMap_LCMFit.nii.gz"), "spectra-nifti");
    for (const readable of [false, true]) {
      const p = pendingLoaders();
      const checked: string[][] = [];
      p.loaders.specmapMirror = async (_g, cubes) => (checked.push([...cubes.keys()]), ["mirrored"]);
      const s = recordingSink();
      const g = testStudy({
        spectra: new Map([["Fits_lcmodel", [fitFile]]]),
        lcmodelCoords: [classified(new File([], "x.coord"), "lcmodel-coord")],
      });
      const done = loadStudy(g, 2, s.sink, () => false, p.loaders);
      p.series.resolve(series({ Fits_lcmodel: [testCube({ name: "Fits_lcmodel" })] }));
      await settle();
      const lcmodel = { voxels: 1, notes: [] as string[] } as LcmodelStudyLoad;
      if (readable)
        p.lcmodel.resolve({
          cubes: new Map([["Spectra", testCube()]]),
          base: { name: "lc_signal", niftiFile: new File([], "lc.nii") },
          lcmodel,
        });
      else p.lcmodel.reject(new Error("no readable .coord file"));
      p.signal.resolve(null);
      p.grids.resolve(null);
      p.empty.resolve(new Set());
      await done;
      const warnings = (s.got.spectra[0] as { warnings: string[] }).warnings;
      expect(checked).toEqual(readable ? [] : [["Fits_lcmodel"]]);
      expect(warnings.includes("mirrored")).toBe(!readable);
    }
  });

  it("warns that the mirror check failed, for spectral maps without a fit too", async () => {
    const p = pendingLoaders();
    p.loaders.specmapMirror = async () => {
      throw new Error("boom");
    };
    const s = recordingSink();
    const input = classified(new File([], "SpecMap_LCMInput.nii.gz"), "spectra-nifti");
    const g = testStudy({ spectra: new Map([["Spectra_window_lcmodel", [input]]]) });
    const done = loadStudy(g, 1, s.sink, () => false, p.loaders);
    p.series.resolve(series({ Spectra_window_lcmodel: [testCube({ name: "Spectra_window_lcmodel" })] }));
    await settle();
    p.signal.resolve(null);
    p.grids.resolve(null);
    p.empty.resolve(new Set());
    await done;
    const warnings = (s.got.spectra[0] as { warnings: string[] }).warnings;
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatch(/may be mirrored.*the check failed.*CoordFiles/);
  });

  it("loads the rest of a study whose only .coord archive is unreadable", async () => {
    const p = pendingLoaders();
    const s = recordingSink();
    const g = testStudy({ lcmodelArchives: [classified(new File([], "CoordFiles.zip"), "lcmodel-archive")] });
    const done = loadStudy(g, 1, s.sink, () => false, p.loaders);
    p.series.resolve(series({}));
    await settle();
    expect(p.log).toEqual(["seriesCubes", "lcmodelCubes"]);
    p.lcmodel.reject(new Error("CoordFiles.zip is encrypted"));
    p.grids.resolve(null);
    p.empty.resolve(new Set());
    await done;
    expect(s.got.error).toBeUndefined();
    expect((s.got.spectra[0] as { warnings: string[] }).warnings).toContain(
      ".coord files not read: CoordFiles.zip is encrypted",
    );
    expect(s.steps).toContain("done");
  });

  it("counts the .coord files left unread beside spectroscopy series", async () => {
    const p = pendingLoaders();
    const s = recordingSink();
    const g = testStudy({ ...study(), lcmodelCoords: [classified(new File([], "x.coord"), "lcmodel-coord")] });
    const done = loadStudy(g, 3, s.sink, () => false, p.loaders);
    p.series.resolve(series({ Spectra: [testCube()] }));
    p.grids.resolve(null);
    p.grid.resolve(null);
    p.empty.resolve(new Set());
    await done;
    expect(s.got.lcmodel).toEqual([null, 1]);
    expect(p.log).not.toContain("lcmodelCubes");
  });

  it("collapses a base image from the spectra of a study with no images, or says there is none", async () => {
    const p = pendingLoaders();
    const s = recordingSink();
    const cube = testCube();
    const done = loadStudy(testStudy(), 1, s.sink, () => false, p.loaders);
    p.series.resolve(series({ Spectra: [cube] }));
    await settle();
    expect(p.log).toEqual(["seriesCubes", "signalImage"]);
    const file = new File([], "signal.nii");
    p.signal.resolve(file);
    p.grids.resolve(null);
    p.empty.resolve(new Set());
    await done;
    expect((s.got.spectra[0] as { bases: unknown[] }).bases).toEqual([{ name: "Spectra_signal", niftiFile: file }]);
    expect(s.got.base).toEqual([null, null]);

    const q = pendingLoaders();
    const t = recordingSink();
    const none = loadStudy(testStudy(), 1, t.sink, () => false, q.loaders);
    q.series.resolve(series({ Spectra: [cube] }));
    q.signal.resolve(null);
    q.grids.resolve(null);
    q.empty.resolve(new Set());
    await none;
    expect(t.got.base[0]).toBeNull();
    expect(t.got.base[1]).toMatch(/^No displayable image found/);
  });

  it("collapses the base image from the suppressed spectra of a study without plain Spectra", async () => {
    const p = pendingLoaders();
    const s = recordingSink();
    const cube = testCube({ name: "Spectra_walrus" });
    const done = loadStudy(testStudy(), 1, s.sink, () => false, p.loaders);
    p.series.resolve(
      series({ Spectra_unprocessed: [testCube({ name: "Spectra_unprocessed" })], Spectra_walrus: [cube] }),
    );
    await settle();
    expect(p.log).toEqual(["seriesCubes", "signalImage"]);
    const file = new File([], "signal.nii");
    p.signal.resolve(file);
    p.grids.resolve(null);
    p.empty.resolve(new Set());
    await done;
    expect((s.got.spectra[0] as { bases: unknown[] }).bases).toEqual([
      { name: "Spectra_walrus_signal", niftiFile: file },
    ]);
  });

  it("does not hand over a superseded study's collapsed base image", async () => {
    const p = pendingLoaders();
    const s = recordingSink();
    let cancelled = false;
    const stop = vi.fn(() => cancelled);
    const done = loadStudy(testStudy(), 1, s.sink, stop, p.loaders);
    p.series.resolve(series({ Spectra: [testCube()] }));
    await settle();
    cancelled = true;
    p.signal.resolve(new File([], "signal.nii"));
    await done;
    expect(s.steps).toEqual(["b0References"]);
  });
});
