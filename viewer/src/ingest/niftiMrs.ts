// NIfTI-MRS (Clarke et al. 2022): the FID in dimension 4, its dwell time in
// pixdim[4], the spectral metadata in a JSON header extension (code 44).
// NIfTI-1 and NIfTI-2 files both read.
//
// A spectrum is fftshift(fft(conj(fid))), ppm rising with the index:
//
//     ppm[k] = SpecFreqChemShift + RxOffset + (k - floor(T/2)) / (T * dwell * SF)
//
// which is the pipeline's frequency-domain series bin for bin, so a study in
// NIfTI-MRS shows the same spectra as one with `<Series>.nii.gz` + `.grid.json`.
//
// A sub-band series (Spectra_window, Fits, Baselines) is a band FID: T points
// at the dwell n * dwell / T of its n-point parent grid, RxOffset at its centre
// bin. Its cube is placed on that parent grid when the folder holds it, as a
// `.grid.json` would.

import { invertAffine4 } from "./affine";
import { combineChannels } from "./channels";
import {
  COMPLEX_DATATYPES,
  float32At,
  float32NiftiFile,
  NIFTI_COMPLEX64,
  parseNiftiHeader,
  readNiftiBuffer,
  readNiftiHeadBuffer,
  type NiftiHeader,
} from "./nifti";
import { defaultReferencePpm, parseNucleus, type Nucleus } from "./nucleus";
import type { NiftiMrsProvenance } from "./provenance";
import type { SpectraCube } from "./spectra";

/** The ecode-44 header of a NIfTI-MRS file and the axis it describes. */
export interface NiftiMrsHeader extends NiftiMrsProvenance {
  spectrometerFrequencyMhz: number;
  dwelltimeNs: number;
  /** Points along the spectral dimension. */
  points: number;
  nucleus?: Nucleus;
  /** ppm of the carrier, SpecFreqChemShift; the nucleus's default when absent. */
  carrierPpm: number;
  /** True when the file gives no SpecFreqChemShift. */
  assumedCarrier: boolean;
  /** RxOffset in ppm: where the centre bin sits relative to the carrier. */
  rxOffsetPpm: number;
  /** True when dimension 5 holds the receive channels (dim_5 DIM_COIL). */
  coils?: boolean;
}

const NIFTI_MRS_ECODE = 44;

const num = (v: unknown): number | undefined => {
  const x = Array.isArray(v) ? v[0] : v;
  return typeof x === "number" && Number.isFinite(x) ? x : undefined;
};

/** The JSON of the first code-44 extension, or null. */
function extensionJson(
  buf: ArrayBuffer,
  extensionOffset: number,
  voxOffset: number,
  little: boolean,
): Record<string, unknown> | null {
  const dv = new DataView(buf);
  if (buf.byteLength < extensionOffset + 4 || dv.getUint8(extensionOffset) === 0) return null;
  const end = Math.min(voxOffset || buf.byteLength, buf.byteLength);
  let off = extensionOffset + 4;
  while (off + 8 <= end) {
    const esize = dv.getInt32(off, little);
    const ecode = dv.getInt32(off + 4, little);
    if (esize < 8) break;
    if (ecode === NIFTI_MRS_ECODE) {
      const bytes = new Uint8Array(buf, off + 8, Math.min(esize - 8, buf.byteLength - off - 8));
      return JSON.parse(new TextDecoder().decode(bytes).replace(/\u0000+$/, ""));
    }
    off += esize;
  }
  return null;
}

function headerFrom(buf: ArrayBuffer): NiftiMrsHeader | null {
  const h = parseNiftiHeader(buf);
  const j = extensionJson(buf, h.extensionOffset, h.voxOffset, h.little);
  if (!j) return null;
  const f = num(j.SpectrometerFrequency);
  const dwell = h.pixdim[4];
  const points = h.dims[4];
  if (f === undefined || !(f > 0) || !Number.isFinite(dwell) || dwell <= 0 || !(points > 0)) return null;
  const nucleus = parseNucleus(j.ResonantNucleus);
  const carrier = num(j.SpecFreqChemShift);
  return {
    spectrometerFrequencyMhz: f,
    dwelltimeNs: dwell * 1e9,
    points,
    nucleus,
    carrierPpm: carrier ?? defaultReferencePpm(nucleus),
    assumedCarrier: carrier === undefined,
    rxOffsetPpm: num(j.RxOffset) ?? 0,
    coils: j.dim_5 === "DIM_COIL" || undefined,
    processingApplied: Array.isArray(j.ProcessingApplied) ? j.ProcessingApplied : undefined,
    conversionMethod: typeof j.ConversionMethod === "string" ? j.ConversionMethod : undefined,
    softwareVersions: typeof j.SoftwareVersions === "string" ? j.SoftwareVersions : undefined,
    originalFile: Array.isArray(j.OriginalFile) ? j.OriginalFile : undefined,
  };
}

const headers = new WeakMap<File, Promise<NiftiMrsHeader | null>>();

/** The NIfTI-MRS header of a file, or null when it is not NIfTI-MRS or lacks
 *  the spectral axis. Reads only the bytes before the data. */
export function readNiftiMrsHeader(file: File): Promise<NiftiMrsHeader | null> {
  let p = headers.get(file);
  if (!p) {
    p = readNiftiHeadBuffer(file)
      .then(headerFrom)
      .catch(() => null);
    headers.set(file, p);
  }
  return p;
}

/** Bin width in ppm. */
function binPpm(h: NiftiMrsHeader): number {
  return 1e9 / (h.points * h.dwelltimeNs * h.spectrometerFrequencyMhz);
}

/** Where a series sits on the grid of its parent: the n-point full spectrum
 *  of the same acquisition, the samples [a, a + T). */
export interface ParentGrid {
  signalLength: number;
  intervalA: number;
  dwelltimeNs: number;
  /** ppm of the parent's centre bin. */
  centrePpm: number;
}

/** The grid of `h` within `parent`, or null when `parent` is not its parent:
 *  another carrier or frequency, another bin width, or a band that would not
 *  fit inside it. */
export function gridWithin(h: NiftiMrsHeader, parent: NiftiMrsHeader): ParentGrid | null {
  const step = binPpm(h);
  const rel = (a: number, b: number) => Math.abs(a - b) <= 1e-6 * Math.max(Math.abs(a), Math.abs(b));
  if (!rel(h.spectrometerFrequencyMhz, parent.spectrometerFrequencyMhz)) return null;
  if (!rel(step, binPpm(parent)) || Math.abs(h.carrierPpm - parent.carrierPpm) > 1e-9) return null;
  const shift = (h.rxOffsetPpm - parent.rxOffsetPpm) / step;
  const bins = Math.round(shift);
  if (Math.abs(shift - bins) > 1e-3) return null;
  const n = parent.points;
  const a = (n >> 1) + bins - (h.points >> 1);
  if (a < 0 || a + h.points > n) return null;
  return {
    signalLength: n,
    intervalA: a,
    dwelltimeNs: parent.dwelltimeNs,
    centrePpm: parent.carrierPpm + parent.rxOffsetPpm,
  };
}

/** The parent grid of `h` among the headers of its folder: the longest one
 *  that contains it, itself when none is longer. */
export function parentGrid(h: NiftiMrsHeader, folder: (NiftiMrsHeader | null)[]): ParentGrid {
  let best: ParentGrid | null = null;
  for (const p of folder) {
    if (!p || p.points < h.points || (best && p.points <= best.signalLength)) continue;
    best = gridWithin(h, p) ?? best;
  }
  return (
    best ?? {
      signalLength: h.points,
      intervalA: 0,
      dwelltimeNs: h.dwelltimeNs,
      centrePpm: h.carrierPpm + h.rxOffsetPpm,
    }
  );
}

export interface NiftiMrsLoad {
  cube: SpectraCube;
  /** Synthesized 3D "total signal" NIfTI for the brain view. */
  baseImage: File;
  baseName: string;
  /** Set when the file holds more than one spectrum per voxel (coils,
   *  averages, dynamics) and only the first was read. */
  warning?: string;
  /** The receive channels when dimension 5 holds them; `cube` then combines them. */
  channels?: SpectraCube[];
}

/** The first `n` complex samples of the data as interleaved float32, from
 *  complex64 or complex128 in either byte order. */
function complexSamples(buf: ArrayBuffer, h: NiftiHeader, n: number): Float32Array {
  const at = h.voxOffset || h.extensionOffset + 4;
  const wide = h.datatype !== NIFTI_COMPLEX64;
  if (at + n * (wide ? 16 : 8) > buf.byteLength) throw new Error("NIfTI-MRS data shorter than its header says");
  if (!wide) return float32At(buf, at, 2 * n, h.little);
  const dv = new DataView(buf, at);
  const out = new Float32Array(2 * n);
  for (let i = 0; i < 2 * n; i++) out[i] = dv.getFloat64(i * 8, h.little);
  return out;
}

/** A NIfTI-MRS file as a cube on `grid`, its samples times `scale`. Its samples stay FIDs, in full
 *  and without zero-filling, so each voxel transforms to the bins the
 *  pipeline's frequency-domain series holds. */
export async function loadNiftiMrs(file: File, grid: ParentGrid, name: string, scale = 1): Promise<NiftiMrsLoad> {
  const buf = await readNiftiBuffer(file);
  const h = parseNiftiHeader(buf);
  const mrs = headerFrom(buf);
  if (!mrs) throw new Error(`${name}: ${file.name} is not NIfTI-MRS (no spectral axis in a code-44 extension)`);
  if (!COMPLEX_DATATYPES.has(h.datatype)) {
    throw new Error(`${name}: NIfTI-MRS data must be complex, got datatype ${h.datatype}`);
  }
  const [, X, Y, Z, T, C] = h.dims.map((d) => Math.max(1, d));
  const higher = h.dims.slice(5, 1 + h.dims[0]).reduce((p, d) => p * Math.max(1, d), 1);
  // Receive channels in dimension 5, and nothing beyond it, load as channels.
  const coils = mrs.coils && h.dims[0] >= 5 && C > 1 && higher === C ? C : 1;
  const V = X * Y * Z;
  const src = complexSamples(buf, h, V * T * coils);

  // Voxel-contiguous FIDs per channel, which voxelSpectrum transforms one voxel at a time.
  const fids = Array.from({ length: coils }, (_, c) => {
    const out = new Float32Array(V * T * 2);
    const at = c * V * T;
    for (let t = 0; t < T; t++) {
      for (let v = 0; v < V; v++) {
        out[(v * T + t) * 2] = src[(at + t * V + v) * 2] * scale;
        out[(v * T + t) * 2 + 1] = src[(at + t * V + v) * 2 + 1] * scale;
      }
    }
    return out;
  });

  const aff = h.affine;
  const cubeOf = (samples: Float32Array, cname: string): SpectraCube => ({
    name: cname,
    shape: [X, Y, Z, T],
    grid: {
      signal_length: grid.signalLength,
      dwelltime_ns: grid.dwelltimeNs,
      interval_a: grid.intervalA,
      interval_b: grid.intervalA + T,
    },
    spectrometerFrequencyMhz: mrs.spectrometerFrequencyMhz,
    referencePpm: grid.centrePpm,
    assumedReference: mrs.assumedCarrier && mrs.nucleus !== undefined && mrs.nucleus !== "1H" ? true : undefined,
    nucleus: mrs.nucleus,
    spectralWidthHz: 1e9 / grid.dwelltimeNs,
    isTimeDomain: true,
    ppmIncreasesWithIndex: true,
    // fftshift(fft(conj(fid))): the transform after the conjugate.
    imagSign: -1,
    voxelToRasMm: aff,
    rasMmToVoxel: invertAffine4(aff),
    file: new File([samples.buffer as ArrayBuffer], `${cname}.f32`),
    sources: [file],
    dataOffset: 0,
  });
  const channels = coils > 1 ? fids.map((f, c) => cubeOf(f, `${name} channel ${c + 1}`)) : undefined;
  const { cube, samples } = channels
    ? await combineChannels(channels, name)
    : { cube: cubeOf(fids[0], name), samples: fids[0] };

  // The total signal per voxel for the base image.
  const total = new Float32Array(V);
  for (let v = 0; v < V; v++) {
    let sum = 0;
    for (let t = 0; t < T; t++) sum += Math.hypot(samples[(v * T + t) * 2], samples[(v * T + t) * 2 + 1]);
    total[v] = sum;
  }
  const baseImage = float32NiftiFile(total, [X, Y, Z], aff, `${name}_signal`);
  const warning =
    higher > coils
      ? `${name}: ${higher} spectra per voxel (coils, averages or dynamics); showing the first.`
      : undefined;
  return { cube, baseImage, baseName: `${name}_signal`, warning, channels };
}
