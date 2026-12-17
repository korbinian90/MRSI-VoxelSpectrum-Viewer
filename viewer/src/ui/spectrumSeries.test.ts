import { describe, it, expect } from "vitest";
import type { VoxelTrace } from "./plotScale";
import {
  defaultSelection,
  plotTraces,
  provenanceSeries,
  referenceSeries,
  selectionFor,
  spectrumCatalog,
  startingSeries,
  toggledSeries,
} from "./spectrumSeries";

const FITTERS = { phive: "PHIVE", spreg: "SpatialRegu", lcmodel: "LCModel" } as const;

// A Part1 run with both deep fitters (a 7T layout).
const PART1 = [
  "Spectra",
  "Spectra_walrus",
  "Spectra_window_walrus_phive",
  "Fits_walrus_phive",
  "Baselines_walrus_phive",
  "Spectra_window_walrus_spreg",
  "Fits_walrus_spreg",
  "Baselines_walrus_spreg",
];

describe("spectrumCatalog", () => {
  const cat = spectrumCatalog(PART1, FITTERS);
  const by = (key: string) => cat.find((s) => s.key === key)!;

  it("lists the spectra first, the suppressed one as the main spectrum, then each fitter's series", () => {
    expect(cat.map((s) => s.key)).toEqual([
      "Spectra_walrus",
      "Spectra",
      "Spectra_window_walrus_phive",
      "Fits_walrus_phive",
      "Baselines_walrus_phive",
      "residual:Fits_walrus_phive",
      "Spectra_window_walrus_spreg",
      "Fits_walrus_spreg",
      "Baselines_walrus_spreg",
      "residual:Fits_walrus_spreg",
    ]);
  });

  it("names each series by its suppression and fitter", () => {
    expect([by("Spectra_walrus").group, by("Spectra_walrus").short]).toEqual(["Spectra", "WALRUS"]);
    expect([by("Baselines_walrus_spreg").group, by("Baselines_walrus_spreg").short]).toEqual([
      "SpatialRegu",
      "Baseline",
    ]);
    expect(by("Spectra_walrus").label).toBe("Spectrum (WALRUS)");
    expect(by("Spectra").label).toBe("Spectrum (raw)");
    expect(by("Fits_walrus_spreg").label).toBe("Fit (SpatialRegu)");
    expect(by("Spectra_window_walrus_phive").label).toBe("Fitted window (PHIVE)");
    expect(by("residual:Fits_walrus_phive").label).toBe("Residual (PHIVE)");
  });

  it("gives every series its own colour and each kind its own line style", () => {
    const dark = cat.filter((s) => s.kind !== "residual").map((s) => s.colour[0]);
    expect(new Set(dark).size).toBe(dark.length);
    expect(by("Spectra_walrus").colour).toEqual(["#eeeeee", "#000000"]);
    expect(by("Baselines_walrus_phive").dash).toEqual([6, 4]);
    expect(by("Fits_walrus_phive").dash).toBeNull();
    expect(by("residual:Fits_walrus_phive").dash).toEqual([2, 3]);
  });

  it("keeps a fitter's colours when the study holds fewer of the other series", () => {
    const fewer = spectrumCatalog(
      ["Spectra_walrus", "Fits_walrus_phive", "Baselines_walrus_phive", "Fits_walrus_spreg"],
      FITTERS,
    );
    expect(fewer.find((s) => s.key === "Fits_walrus_phive")!.colour).toEqual(by("Fits_walrus_phive").colour);
  });

  it("takes a residual from the fitted window, else from the full spectrum of its suppression", () => {
    expect(by("residual:Fits_walrus_phive").input).toBe("Spectra_window_walrus_phive");
    const noWindow = spectrumCatalog(["Spectra_walrus", "Fits_walrus", "Baselines_walrus"], FITTERS);
    expect(noWindow.find((s) => s.kind === "residual")!.input).toBe("Spectra_walrus");
    expect(noWindow.find((s) => s.kind === "fit")!.label).toBe("Fit");
    expect(by("Fits_walrus_phive").full).toBe("Spectra_walrus");
  });

  it("names the suppression of fits when fits of two suppressions are loaded", () => {
    const two = spectrumCatalog(["Spectra_walrus", "Spectra_L2", "Fits_walrus", "Fits_L2"], FITTERS);
    expect(two.filter((s) => s.kind === "fit").map((s) => s.label)).toEqual(["Fit (WALRUS)", "Fit (L2)"]);
  });

  it("pairs a fit with the processed spectra, never with the unprocessed ones", () => {
    for (const v of ["", "_walrus"]) {
      const cat = spectrumCatalog(
        ["Spectra_unprocessed", `Spectra${v}`, `Spectra_window${v}`, `Fits${v}`, `Baselines${v}`],
        FITTERS,
      );
      expect(cat.filter((s) => s.kind === "spectrum").map((s) => [s.key, s.label])).toEqual([
        [`Spectra${v}`, v ? "Spectrum (WALRUS)" : "Spectrum (processed)"],
        ["Spectra_unprocessed", "Spectrum (unprocessed)"],
      ]);
      expect(cat.filter((s) => s.kind !== "spectrum").every((s) => s.full === `Spectra${v}`)).toBe(true);
      expect([...defaultSelection(cat)]).toEqual([`Spectra${v}`, `Fits${v}`, `Baselines${v}`]);
    }
  });

  it("puts the denoised DMI series first and keeps unknown names as they are", () => {
    expect(spectrumCatalog(["Spectra", "Spectra_tmppca"], FITTERS).map((s) => s.label)).toEqual([
      "Spectrum (denoised)",
      "Spectrum (raw)",
    ]);
    expect(spectrumCatalog(["reco_deuterium"], FITTERS).map((s) => [s.label, s.kind])).toEqual([
      ["reco_deuterium", "spectrum"],
    ]);
  });
});

describe("receive channels", () => {
  const cat = spectrumCatalog(["Spectra_ch2", "Spectra", "Spectra_ch1", "NoiseSpectrum"], FITTERS);

  it("lists the combined spectrum first and each channel under its own group, in its own slot", () => {
    expect(cat.map((s) => [s.key, s.label, s.group])).toEqual([
      ["Spectra", "Spectrum (channels combined)", "Spectra"],
      ["NoiseSpectrum", "NoiseSpectrum", "Spectra"],
      ["Spectra_ch1", "Channel 1", "Channels"],
      ["Spectra_ch2", "Channel 2", "Channels"],
    ]);
    expect(cat[2].colour).not.toEqual(cat[3].colour);
    expect(defaultSelection(cat)).toEqual(new Set(["Spectra"]));
  });

  it("names the series of each channel when two series have channels", () => {
    const two = spectrumCatalog(["Spectra", "Spectra_ch1", "Spectra_walrus", "Spectra_ch1_walrus"], FITTERS);
    const labels = two.map((s) => s.label);
    expect(new Set(labels).size).toBe(4);
    expect(labels).toContain("Channel 1 (Spectra_walrus)");
  });
});

describe("selection", () => {
  const cat = spectrumCatalog(PART1, FITTERS);

  it("starts with the main spectrum and the first fitter's fit and baseline", () => {
    expect([...defaultSelection(cat)]).toEqual(["Spectra_walrus", "Fits_walrus_phive", "Baselines_walrus_phive"]);
    expect([...defaultSelection(spectrumCatalog(["Spectra"], FITTERS))]).toEqual(["Spectra"]);
    expect(defaultSelection([]).size).toBe(0);
  });

  it("keeps what is remembered where the study has it, else starts from the default", () => {
    expect([...selectionFor(cat, new Set(["Spectra", "Fits_walrus_spreg", "Fits_L2"]))]).toEqual([
      "Spectra",
      "Fits_walrus_spreg",
    ]);
    expect([...selectionFor(cat, new Set(["Fits_L2"]))]).toEqual([...defaultSelection(cat)]);
    expect([...selectionFor(cat, null)]).toEqual([...defaultSelection(cat)]);
  });

  it("takes the axis from the first checked spectrum, else from a fitter's series", () => {
    expect(referenceSeries(cat, new Set(["Fits_walrus_phive", "Spectra"]))!.key).toBe("Spectra");
    expect(referenceSeries(cat, new Set(["Baselines_walrus_spreg", "Fits_walrus_spreg"]))!.key).toBe(
      "Fits_walrus_spreg",
    );
    expect(referenceSeries(cat, new Set(["residual:Fits_walrus_phive"]))!.cube).toBe("Fits_walrus_phive");
    expect(referenceSeries(cat, new Set())).toBeNull();
  });
});

describe("startingSeries", () => {
  const cat = spectrumCatalog(PART1, FITTERS);

  it("starts from the remembered keys the study holds, else from the default", () => {
    expect([...startingSeries(cat, new Set(["Spectra", "Fits_L2"]), false)]).toEqual(["Spectra"]);
    expect([...startingSeries(cat, null, false)]).toEqual([...defaultSelection(cat)]);
  });

  it("shows the main spectrum alone when the windowed series are mis-scaled", () => {
    expect([...startingSeries(cat, new Set(["Spectra", "Fits_walrus_spreg"]), true)]).toEqual(["Spectra_walrus"]);
    expect([...startingSeries(cat, null, true)]).toEqual(["Spectra_walrus"]);
  });

  it("falls back to the default when a mis-scaled study has no spectrum", () => {
    const fitsOnly = spectrumCatalog(["Fits_walrus", "Baselines_walrus"], FITTERS);
    expect([...startingSeries(fitsOnly, null, true)]).toEqual([...defaultSelection(fitsOnly)]);
  });
});

describe("toggledSeries", () => {
  it("checks an unchecked series and unchecks a checked one, leaving the input as it is", () => {
    const on = new Set(["Spectra"]);
    expect([...toggledSeries(on, "Fits_walrus")]).toEqual(["Spectra", "Fits_walrus"]);
    expect([...toggledSeries(on, "Spectra")]).toEqual([]);
    expect([...on]).toEqual(["Spectra"]);
  });
});

describe("plotTraces", () => {
  const cat = spectrumCatalog(["Spectra_walrus", "Spectra", "Fits_walrus", "Baselines_walrus"], FITTERS);
  const by = (key: string) => cat.find((s) => s.key === key)!;
  const f32 = (...v: number[]) => new Float32Array(v);
  const trace = (key: string, re: number[], im: number[], extra: Partial<VoxelTrace> = {}): VoxelTrace => ({
    item: by(key),
    re: f32(...re),
    im: f32(...im),
    calibration: 1,
    ...extra,
  });

  it("projects each trace through the display mode and phase", () => {
    const t = [trace("Spectra_walrus", [3, 0], [4, 1])];
    const abs = plotTraces(t, cat, () => 1, "abs", 0);
    expect(Array.from(abs[0].data)).toEqual([5, 1]);
    const quarter = plotTraces(t, cat, () => 1, "real", Math.PI / 2);
    expect(quarter[0].data[0]).toBeCloseTo(-4);
    expect(quarter[0].data[1]).toBeCloseTo(-1);
  });

  it("draws a residual as its input minus its fit, scaled by calibration and gain", () => {
    const res = cat.find((s) => s.kind === "residual")!;
    const t: VoxelTrace = {
      item: res,
      re: f32(5, 7),
      im: f32(0, 0),
      fitRe: f32(1, 2),
      fitIm: f32(0, 0),
      calibration: 2,
    };
    const [out] = plotTraces([t], cat, () => 3, "real", 0);
    expect(Array.from(out.data)).toEqual([24, 30]);
  });

  it("names a MATCH PEAKS gain in the label and leaves unit gains out", () => {
    const t = [trace("Spectra_walrus", [1], [0]), trace("Spectra", [1], [0])];
    const out = plotTraces(t, cat, (x) => (x.item.key === "Spectra" ? 2.5 : 1), "real", 0);
    expect(out.map((o) => o.label)).toEqual(["Spectrum (WALRUS)", "Spectrum (raw) ×2.5"]);
    expect(Array.from(out[1].data)).toEqual([2.5]);
  });

  it("ignores a gain that is not finite", () => {
    const [out] = plotTraces([trace("Spectra", [2], [0])], cat, () => Infinity, "real", 0);
    expect(out.label).toBe("Spectrum (raw)");
    expect(Array.from(out.data)).toEqual([2]);
  });

  it("puts the main spectrum over the other spectra and fitter series over both", () => {
    const t = [trace("Spectra_walrus", [1], [0]), trace("Spectra", [1], [0]), trace("Fits_walrus", [1], [0])];
    expect(plotTraces(t, cat, () => 1, "real", 0).map((o) => o.layer)).toEqual([1, 0, 2]);
  });

  it("carries the series' key, colour and line style", () => {
    const [out] = plotTraces([trace("Baselines_walrus", [1], [0])], cat, () => 1, "real", 0);
    const item = by("Baselines_walrus");
    expect(out).toMatchObject({ key: item.key, colour: item.colour, dash: item.dash, width: item.width });
  });
});

describe("provenanceSeries", () => {
  const cat = spectrumCatalog(PART1, FITTERS);

  it("lists the map, then the checked fits, baselines, windows and spectra, each cube once", () => {
    const checked = new Set([
      "Spectra_walrus",
      "Fits_walrus_phive",
      "residual:Fits_walrus_phive",
      "Baselines_walrus_phive",
      "Spectra_window_walrus_phive",
    ]);
    expect(provenanceSeries(cat, checked, "NAA_walrus_phive").shown).toEqual([
      { role: "map", name: "NAA_walrus_phive" },
      { role: "fit", name: "Fits_walrus_phive" },
      { role: "baseline", name: "Baselines_walrus_phive" },
      { role: "windowed spectrum", name: "Spectra_window_walrus_phive" },
      { role: "spectrum", name: "Spectra_walrus" },
    ]);
    expect(provenanceSeries(cat, new Set(["Spectra"]), null).shown).toEqual([{ role: "spectrum", name: "Spectra" }]);
  });

  it("names the first checked fitter only when the study has more than one", () => {
    expect(provenanceSeries(cat, new Set(["Spectra", "Fits_walrus_spreg"]), null).fitter).toBe("spreg");
    expect(provenanceSeries(cat, new Set(["Spectra"]), null).fitter).toBeNull();
    const one = spectrumCatalog(["Spectra_walrus", "Fits_walrus_phive"], FITTERS);
    expect(provenanceSeries(one, new Set(["Fits_walrus_phive"]), null).fitter).toBeNull();
  });
});
