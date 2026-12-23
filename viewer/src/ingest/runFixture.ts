// A synthetic pipeline run with a run.json, for tests: 4 x 1 x 1 voxels, both
// fitters, NIfTI-MRS spectra and int16 maps whose header scales them.

import { assignRelativePath } from "./dropFiles";
import { NIFTI_HEADER_BYTES, NIFTI_FLOAT32, NIFTI_INT16, writeNiftiHeader } from "./nifti";
import { mrsSeries, type SeriesGrid } from "./niftiMrsFixture";

const X = 4;
const AFFINE = Float64Array.from([20, 0, 0, 0, 0, 20, 0, 0, 0, 0, 20, 0, 0, 0, 0, 1]);
const FULL: SeriesGrid = { n: 32, a: 0, b: 32, dwellS: 1e-3, sfMhz: 123.2 };
const BAND: SeriesGrid = { ...FULL, a: 8, b: 24 };

/** The values of a map as stored, before the header's slope and the record's scale. */
function mapFile(path: string, values: number[], slope: number): File {
  const type = values.some((v) => !Number.isInteger(v)) ? NIFTI_FLOAT32 : NIFTI_INT16;
  const buf = new ArrayBuffer(NIFTI_HEADER_BYTES + (X * type.bits) / 8);
  const dv = new DataView(buf);
  writeNiftiHeader(dv, [X, 1, 1], AFFINE, type, slope);
  values.forEach((v, i) =>
    type === NIFTI_FLOAT32
      ? dv.setFloat32(NIFTI_HEADER_BYTES + i * 4, v, true)
      : dv.setInt16(NIFTI_HEADER_BYTES + i * 2, v, true),
  );
  return assignRelativePath(new File([buf], path.split("/").pop()!), path);
}

export interface RunSpec {
  /** Folder of the run; "" gives loose files. */
  dir?: string;
  /** rep_<n>/{maps,spectra,images}/ rather than rep_<n>/. */
  folders?: boolean;
  repetitions?: number;
  fitters?: string[];
  /** Merged over the record. */
  json?: Record<string, unknown>;
}

const PRE_FIT = ["coil_combination", "crop", "b0_correction", "water_lipid_removal"];

/** The run's record and files, run.json first. */
export function runFiles(spec: RunSpec = {}): { json: Record<string, unknown>; files: File[] } {
  const { dir = "out", folders = true, repetitions = 1, fitters = ["phive"] } = spec;
  const files: File[] = [];
  const outputs: Record<string, unknown>[] = [];
  const at = (rel: string) => (dir ? `${dir}/${rel}` : rel);
  for (let repetition = 1; repetition <= repetitions; repetition++) {
    const place = (kind: string, file: string) => `rep_${repetition}/${folders ? `${kind}/` : ""}${file}`;
    const map = (name: string, values: number[], slope: number, entry: Record<string, unknown>) => {
      const kind = entry.kind ?? "map";
      const path = place(kind === "image" ? "images" : "maps", `${name}.nii`);
      files.push(mapFile(at(path), values, slope));
      outputs.push({ path, name, repetition, kind, grid: "csi", ...entry });
    };
    const spectra = (name: string, grid: SeriesGrid, entry: Record<string, unknown>) => {
      const path = place("spectra", `${name}.mrs.nii.gz`);
      const slash = at(path).lastIndexOf("/");
      files.push(mrsSeries(at(path).slice(0, slash), `${name}`, X, grid, (v, i) => [v + 1 + i, 0]));
      outputs.push({
        path,
        name,
        repetition,
        kind: "spectrum",
        unit: "arbitrary",
        scale: 1,
        ...(entry.quantity === "full" ? { acquired_points: 24 } : {}),
        ...entry,
      });
    };
    map("PatrefImage", [1, 2, 3, 4], 1, { kind: "image", quantity: "water_reference", scale: 1, steps: [] });
    map("B0map_Hz", [-5, 0, 5, 10], 1, { quantity: "b0", unit: "Hz", scale: 1, steps: ["b0_estimation"] });
    spectra("Spectra", FULL, { quantity: "full", suppression: "none", steps: ["coil_combination"] });
    spectra("Spectra_walrus", FULL, { quantity: "full", suppression: "walrus", steps: PRE_FIT });
    for (const fitter of fitters) {
      const token = fitters.length > 1 ? (fitter === "phive" ? "_phive" : "_spreg") : "";
      const fit = { suppression: "walrus", fitter, steps: [...PRE_FIT, `fit_${fitter}`] };
      const naa = { metabolite: "NAA", ...fit };
      map(`NAA${token}`, [0, 1000, 2000, 4000], 2, { quantity: "amplitude", unit: "arbitrary", scale: 0.001, ...naa });
      map(`NAA_tCr${token}`, [0, 900, 1500, 1200], 1, {
        quantity: "ratio",
        relative_to: "tCr",
        unit: "1",
        scale: 0.001,
        ...naa,
      });
      // One value beyond 9999, a real one here, and one undefined.
      map(`NAA_crlb${token}`, [0, 50, 12000.5, NaN], 1, {
        quantity: "crlb",
        unit: "1",
        scale: 0.001,
        undefined: "nan",
        ...naa,
      });
      spectra(`Spectra_window${token}`, BAND, { quantity: "fitted_band", ...fit });
      spectra(`Fits${token}`, BAND, { quantity: "fit", ...fit });
      spectra(`Baselines${token}`, BAND, { quantity: "baseline", ...fit });
    }
  }
  const reps = Array.from({ length: repetitions }, (_, i) => i + 1);
  const json = {
    schema: "deep-crt-mrsi-run",
    schema_version: "1.0",
    status: "complete",
    input: { type: "dat", name: "synthetic.dat" },
    software: [{ name: "Deep-CRT-MRSI", version: "1.5.2", commit: "abc1234" }],
    settings: {
      walrus: { value: "3T", source: "protocol", protocol: "on" },
      mask: { value: null, source: "default" },
      fitting: { value: fitters.length > 1 ? "both" : fitters[0], source: "flag" },
    },
    processing: reps.flatMap((repetition) => [
      { id: "coil_combination", repetition, by: "MRSI.jl", method: "MUSICAL" },
      { id: "crop", repetition, from_points: 1024, to_points: 840 },
      { id: "b0_estimation", repetition },
      { id: "b0_correction", repetition },
      { id: "water_lipid_removal", repetition, method: "walrus", model: `model_${repetition}` },
      ...fitters.map((f) => ({ id: `fit_${f}`, repetition, method: f, basis_mhz: 297.22 })),
    ]),
    warnings: fitters.map((f) => ({
      code: `${f}-dwell-mismatch`,
      outcome: "input_resized",
      step: `fit_${f}`,
      repetition: 1,
    })),
    outputs,
    ...spec.json,
  };
  const record = assignRelativePath(new File([JSON.stringify(json)], "run.json"), at("run.json"));
  return { json, files: [record, ...files] };
}
