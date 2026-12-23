import { describe, expect, it } from "vitest";
import { ascii, bytes, el, fileFromBytes, part10 } from "./dicomFixture";
import { parseNucleus, studyNucleus } from "./nucleus";
import {
  atRepetition,
  dicomSeconds,
  filesOfRepetition,
  onRepetitions,
  repetitionFolder,
  splitRepetitions,
  studyRepetitions,
} from "./repetitions";
import { fftInPlace, fftshift } from "./fft";
import { normalised, peakIntegrals, timeCourseCsv } from "./timeCourse";

/** The head of an Enhanced MR Spectroscopy object: SOP class, content time
 *  and acquisition number. */
function mrs(name: string, acq: number, time: string, sop = "1.2.840.10008.5.1.4.1.1.4.2"): File {
  return fileFromBytes(
    name,
    part10(
      bytes(
        el(0x0008, 0x0016, "UI", ascii(sop)),
        // One acquisition time for every repetition, as the scanner reconstruction writes it.
        el(0x0008, 0x002a, "DT", ascii("20261026090600.105")),
        el(0x0008, 0x0023, "DA", ascii("20261026")),
        el(0x0008, 0x0033, "TM", ascii(time)),
        el(0x0020, 0x0012, "IS", ascii(String(acq))),
      ),
    ),
  );
}

function inFolder(path: string): File {
  const f = new File([], path.split("/").pop()!);
  Object.defineProperty(f, "webkitRelativePath", { value: path });
  return f;
}

describe("parseNucleus", () => {
  it("reads DICOM, NIfTI-MRS and meta.json spellings", () => {
    expect(parseNucleus("2H")).toBe("2H");
    expect(parseNucleus(["1H"])).toBe("1H");
    expect(parseNucleus(" 2h ")).toBe("2H");
    expect(parseNucleus("13C")).toBeUndefined();
    expect(studyNucleus([{ nucleus: "2H" }, {}])).toBe("2H");
    expect(studyNucleus([{}, { nucleus: "2H" }])).toBe("2H");
    expect(studyNucleus([{}])).toBe("1H");
  });
});

describe("splitRepetitions", () => {
  it("orders Enhanced MRS objects by content time when they share one AcquisitionNumber", async () => {
    const a = mrs("a.dcm", 1, "091338");
    const b = mrs("b.dcm", 1, "090600");
    const c = mrs("c.dcm", 1, "090656.9");
    const r = await splitRepetitions([a, b, c]);
    expect(r.groups).toEqual([[b], [c], [a]]);
    expect(r.keys).toEqual([1, 2, 3]);
    r.times.forEach((t, i) => expect(t).toBeCloseTo([0, 56.9, 458][i], 6));
    expect(r.warning).toBeUndefined();
  });

  it("orders by a distinct AcquisitionNumber first, and keys by it", async () => {
    const a = mrs("a.dcm", 3, "090000");
    const b = mrs("b.dcm", 1, "090500");
    const r = await splitRepetitions([a, b]);
    expect(r.groups).toEqual([[b], [a]]);
    expect(r.keys).toEqual([1, 3]);
  });

  it("keeps the listing order with a warning when nothing tells the objects apart", async () => {
    const a = mrs("a.dcm", 1, "090000");
    const b = mrs("b.dcm", 1, "090000");
    const r = await splitRepetitions([a, b]);
    expect(r.groups).toEqual([[a], [b]]);
    expect(r.warning).toMatch(/file order/);
  });

  it("keeps a classic series and a single object as one repetition", async () => {
    const a = mrs("a.ima", 1, "090000", "1.3.12.2.1107.5.9.1");
    const b = mrs("b.ima", 1, "090100", "1.3.12.2.1107.5.9.1");
    expect(await splitRepetitions([a, b])).toEqual({ groups: [[a, b]], keys: [null], times: [null] });
    expect((await splitRepetitions([a])).groups).toEqual([[a]]);
  });

  it("groups offline rep_<n> folders by n", async () => {
    const r10 = inFolder("run/rep_10/Spectra.nii.gz");
    const r2 = inFolder("run/rep_2/Spectra.nii.gz");
    const r1 = inFolder("run/rep_1/Spectra.nii.gz");
    expect(repetitionFolder(r10)).toBe(10);
    const r = await splitRepetitions([r10, r2, r1]);
    expect(r.groups).toEqual([[r1], [r2], [r10]]);
    expect(r.keys).toEqual([1, 2, 10]);
    expect(filesOfRepetition([r10, r2, r1], 2)).toEqual([r2]);
    expect(filesOfRepetition([r10, r2, r1], 5)).toEqual([r1]);
    expect(filesOfRepetition([r1], 3)).toEqual([r1]);
  });
});

describe("repetitions across series", () => {
  it("pairs the series by repetition, a series without them at every one", () => {
    const study = studyRepetitions([[1, 2, 3], [1, 3], [null]]);
    expect(study).toEqual([1, 2, 3]);
    const reps = new Map([
      ["Spectra", onRepetitions(study, [1, 2, 3], ["s1", "s2", "s3"])],
      ["Fits", onRepetitions(study, [1, 3], ["f1", "f3"])],
      ["Map", onRepetitions(study, [null], ["m"])],
    ]);
    expect([...atRepetition(reps, 1)]).toEqual([
      ["Spectra", "s2"],
      ["Map", "m"],
    ]);
    expect([...atRepetition(reps, 2)]).toEqual([
      ["Spectra", "s3"],
      ["Fits", "f3"],
      ["Map", "m"],
    ]);
    expect(studyRepetitions([[null], [null]])).toEqual([null]);
  });
});

describe("dicomSeconds", () => {
  it("reads a DT, or a DA with a TM", () => {
    expect(dicomSeconds("20261026090600.5") - dicomSeconds(undefined, "20261026", "090559")).toBeCloseTo(1.5, 6);
    expect(dicomSeconds("20261026090600+0100")).toBe(dicomSeconds(undefined, "20261026", "090600"));
    expect(dicomSeconds(undefined, "20261026", undefined)).toBeNaN();
  });
});

describe("time course", () => {
  /** The spectrum of `measured` samples of exp(-i / 20) at each of `peaks`, in a FID of `n`. */
  function spectrum(n: number, measured: number, peaks: [ppm: number, amplitude: number][], step = 50 / n) {
    const ppm = Float32Array.from({ length: n }, (_, i) => 4.8 + (i - (n >> 1)) * step);
    const re = new Float32Array(n);
    const im = new Float32Array(n);
    for (let t = 0; t < measured; t++) {
      for (const [at, amplitude] of peaks) {
        const phase = (2 * Math.PI * (at - 4.8) * t) / (n * step);
        re[t] += amplitude * Math.exp(-t / 20) * Math.cos(phase);
        im[t] += amplitude * Math.exp(-t / 20) * Math.sin(phase);
      }
    }
    fftInPlace(re, im);
    fftshift(re);
    fftshift(im);
    return [ppm, re, im] as const;
  }

  it("integrates |spectrum| within a quarter ppm of each peak", () => {
    // A FID of one sample is 3 + 4i at every frequency: |5| over 0.5 ppm.
    const ppm = Float32Array.from({ length: 16 }, (_, i) => 4.8 + (i - 8) * 0.7);
    const flat = peakIntegrals(ppm, new Float32Array(16).fill(3), new Float32Array(16).fill(4));
    flat.forEach((v) => expect(v).toBeCloseTo(2.5, 5));
    // An axis that ends inside a window counts the part it has, one that ends before it nothing.
    const part = peakIntegrals(
      ppm,
      ppm.map(() => 3),
      ppm.map(() => 4),
      [{ ppm: ppm[0] }, { ppm: -9 }],
    );
    expect(part[0]).toBeCloseTo(1.25, 5);
    expect(part[1]).toBe(0);
  });

  it("gives the same integrals with and without zeros after the FID", () => {
    const peaks: [number, number][] = [
      [4.8, 20],
      [3.8, 4],
    ];
    const own = peakIntegrals(...spectrum(48, 48, peaks, 50 / 48));
    for (const n of [50, 64, 1024]) {
      peakIntegrals(...spectrum(n, 48, peaks)).forEach((v, i) => expect(v / own[i]).toBeCloseTo(1, 2));
    }
    // An odd length, and an axis that runs down as a DICOM's does.
    for (const step of [50 / 51, -50 / 51]) {
      peakIntegrals(...spectrum(51, 48, peaks, step)).forEach((v, i) => expect(v / own[i]).toBeCloseTo(1, 2));
    }
    // No sample of 48 lies within the window of Glx; its integral is the tail there, not 0.
    expect(own[2]).toBeGreaterThan(1);
  });

  it("takes a piece of a spectrum as its samples are", () => {
    const ppm = Float32Array.from([3.3, 3.8, 4.3]);
    const piece = peakIntegrals(ppm, [0, 2, 0], [0, 0, 0], [{ ppm: 3.8 }], 0.25, true);
    expect(piece[0]).toBeCloseTo(0.75, 5);
  });

  it("keeps the ratio between repetitions of one peak", () => {
    const at = (amplitude: number) => peakIntegrals(...spectrum(48, 48, [[3.8, amplitude]]))[1];
    expect(at(6) / at(2)).toBeCloseTo(3, 4);
  });

  it("normalises to HDO or to the first repetition, and writes CSV", () => {
    const v = [
      [2, 1, 4, 0],
      [4, 3, 4, 1],
    ];
    expect(normalised(v, "hdo")).toEqual([
      [1, 0.5, 2, 0],
      [1, 0.75, 1, 0.25],
    ]);
    expect(normalised(v, "first")[1]).toEqual([2, 3, 1, null]);
    expect(normalised([[0, 1, 2, 3]], "hdo")).toEqual([[null, null, null, null]]);
    expect(timeCourseCsv([0, 90], v).split("\n").slice(0, 3)).toEqual([
      "repetition,time_min,HDO,Glc,Glx,Lac",
      "1,0.000,2.00000,1.00000,4.00000,0.00000",
      "2,1.500,4.00000,3.00000,4.00000,1.00000",
    ]);
  });
});
