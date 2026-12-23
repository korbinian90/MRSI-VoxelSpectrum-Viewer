// Load spectra / fits / baselines from MRSpectroscopy DICOMs (SOP class
// 1.2.840.10008.5.1.4.1.1.4.2) as written by a FIRE pipeline running a
// CRT-MRSI sequence.
//
// Empirical reference: hand-inspected
// scanner exports. FIRE-exported files use the standard XA Enhanced MR Spectroscopy layout:
// the spec2nii path is `process_siemens_csi_xa` (no site-specific branch).
//
// Lazy I/O: the (5600,0020) SpectroscopyData blob is 1-3 GB per cube — we
// never read it into a typed array. Instead we parse just the header (a few
// MB), remember the byte offset of the data block, and read one voxel's
// 8 KB slab on demand via File.slice().

import type { DataSet } from "dicom-parser";
import { applyAffine, invertAffine4, nearestVoxel } from "./affine";
import { fftInPlace, fftshift } from "./fft";
import { gridAffine, multiFrameAffine, sliceGeometry, sortAlongNormal } from "./dicomGeometry";
import { firstFrameSdiXml, parseDicomBytes, parseDicomHead, parseIsmrmrdMeta } from "./dicomHead";
import { canonicalSpectraName, isFitterSeries, SERIES_NAME_PATTERN, seriesNameOf } from "./variants";
import { defaultReferencePpm, parseNucleus, type Nucleus } from "./nucleus";

/** Spectral-axis metadata of a `*.grid.json` sidecar. */
export interface SpectralGrid {
  /** Full FID length the model uses (windowed series reference the parent). */
  signal_length: number;
  /** Sample dwell time in nanoseconds. */
  dwelltime_ns: number;
  /** Half-open `[a, b)` window into the parent FID. */
  interval_a: number;
  interval_b: number;
}

export interface SpectraCube {
  /** Series name without per-instance number, e.g. "Spectra_walrus". */
  name: string;
  /** Public shape `[X, Y, Z, T]`. On-disk stride is `[Z, Y, X, T]`. */
  shape: [number, number, number, number];
  /** Samples per voxel in the file, where `shape` leaves zeros at the end of the
   *  FID out (see withoutZeroFill); the stride between voxels. */
  storedPoints?: number;
  grid: SpectralGrid;
  spectrometerFrequencyMhz: number;
  referencePpm: number;
  /** True when the series records no usable chemical-shift reference and the
   *  axis puts the carrier at the nucleus's water line (HDO for 2H). */
  assumedReference?: boolean;
  /** The nucleus measured; absent means 1H. */
  nucleus?: Nucleus;
  spectralWidthHz: number;
  /** True if the DICOM declared `SignalDomainColumns = "TIME"` (FID). */
  isTimeDomain: boolean;
  /**
   * Direction of the stored spectrum along the sample axis.
   *
   * The DICOM path stores the fftshift-ed FFT of the FID as acquired, so ppm
   * decreases as the index rises. The pipeline writes `fftshift(fft(conj(fid)))`
   * -- conjugating before the transform mirrors the frequency axis, which is
   * deliberate and is the convention the scanner expects -- so for those series ppm
   * rises with the index instead. Getting this wrong reflects every peak about
   * the carrier: NAA at 2.0 ppm reads as 7.4.
   */
  ppmIncreasesWithIndex: boolean;
  /**
   * Sign of the imaginary part when unpacking the complex FID. `-1` applies the
   * spec2nii conjugate (`complex = real - 1j*imag`), `+1` takes the data as
   * stored. Getting it wrong mirrors the spectrum about the water carrier.
   *
   * Both export paths this viewer sees use `+1`. A stock XA Enhanced export
   * would need `-1`, but the scanner reconstruction conjugates every pipeline
   * series once more (so the spectra come out the right way round on the
   * scanner), and that extra conjugation cancels the spec2nii one.
   */
  imagSign: 1 | -1;
  /**
   * 4x4 row-major affine: voxel index (X, Y, Z, 1) -> world mm (RAS, 1).
   * Null if the DICOM didn't carry usable geometry.
   */
  voxelToRasMm: Float64Array | null;
  /** Inverse of voxelToRasMm — world RAS mm -> voxel index. */
  rasMmToVoxel: Float64Array | null;
  /**
   * Lazy data source. The browser keeps the File reference alive without
   * resident memory cost; voxelSpectrum() reads `T*8` bytes at the right
   * offset on demand.
   */
  file: File;
  /** Byte offset of the (5600,0020) value in the file. */
  dataOffset: number;
  /** For multi-file series, the list of sorted slice files. */
  files?: File[];
  /** For multi-file series, the data offsets corresponding to each file in `files`. */
  dataOffsets?: number[];
  /** The study files the data was read from, where `file` and `files` no longer are. */
  sources?: File[];
}

const SOP_MR_SPECTROSCOPY = "1.2.840.10008.5.1.4.1.1.4.2";

/**
 * Read only the header of a MRSpectroscopy DICOM and return a metadata-only
 * cube handle. The actual ~1 GB spectroscopy data is never loaded — we just
 * remember where it lives in the file so voxelSpectrum() can read 8 KB at
 * a time.
 *
 * Memory cost: a few KB per cube (metadata + parsed per-frame items).
 */
interface CsaElement {
  name: string;
  vr: string;
  vm: number;
  items: string[];
}

function parseCsaHeader(buf: Uint8Array): Map<string, CsaElement> {
  const out = new Map<string, CsaElement>();
  if (buf.length < 16) return out;

  // Check magic "SV10\x04\x03\x02\x01"
  if (
    buf[0] !== 0x53 ||
    buf[1] !== 0x56 ||
    buf[2] !== 0x31 ||
    buf[3] !== 0x30 ||
    buf[4] !== 0x04 ||
    buf[5] !== 0x03 ||
    buf[6] !== 0x02 ||
    buf[7] !== 0x01
  ) {
    return out;
  }

  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const numElements = view.getUint32(8, true);

  let pos = 16;
  const decoder = new TextDecoder("ascii");

  for (let i = 0; i < numElements; i++) {
    if (pos + 84 > buf.length) break;

    // element name (64 bytes)
    let nameLen = 0;
    while (nameLen < 64 && buf[pos + nameLen] !== 0) {
      nameLen++;
    }
    const name = decoder.decode(buf.subarray(pos, pos + nameLen));

    // vm (4 bytes)
    const vm = view.getUint32(pos + 64, true);

    // vr (4 bytes)
    let vrLen = 0;
    while (vrLen < 4 && buf[pos + 68 + vrLen] !== 0) {
      vrLen++;
    }
    const vr = decoder.decode(buf.subarray(pos + 68, pos + 68 + vrLen));

    // syngo_type (4 bytes)
    // num_items (4 bytes)
    const numItems = view.getUint32(pos + 76, true);

    pos += 84;

    const items: string[] = [];
    for (let j = 0; j < numItems; j++) {
      if (pos + 16 > buf.length) break;

      const itemLen = view.getUint32(pos, true);
      pos += 16;

      if (pos + itemLen > buf.length) break;

      let valBytes = buf.subarray(pos, pos + itemLen);
      let nullIdx = valBytes.indexOf(0);
      if (nullIdx !== -1) {
        valBytes = valBytes.subarray(0, nullIdx);
      }
      const val = decoder.decode(valBytes).trim();
      items.push(val);

      const padLen = Math.ceil(itemLen / 4) * 4;
      pos += padLen;
    }

    out.set(name, { name, vr, vm, items });
  }

  return out;
}

export async function loadSpectraCube(filesOrFile: File | File[], name?: string): Promise<SpectraCube> {
  const files = Array.isArray(filesOrFile) ? filesOrFile : [filesOrFile];
  if (files.length === 0) {
    throw new Error("loadSpectraCube: no files provided");
  }

  const firstFile = files[0];
  const HEAD_BYTES = Math.min(firstFile.size, 16 * 1024 * 1024);
  const head = new Uint8Array(await firstFile.slice(0, HEAD_BYTES).arrayBuffer());

  // Quick parse to get SOP Class UID
  const sopClass = parseDicomBytes(head, "x00080018")?.string("x00080016") ?? "";

  const isCsa = sopClass === "1.3.12.2.1107.5.9.1";

  if (isCsa) {
    const ds = parseDicomBytes(head, "x7fe11010");
    if (!ds) throw new Error(`loadSpectraCube(${firstFile.name}): not readable DICOM`);

    const csaEl = ds.elements["x00291110"];
    if (!csaEl) {
      throw new Error(`loadSpectraCube(${firstFile.name}): Siemens CSA Series Header tag (0029, 1110) not found`);
    }

    const csaBytes = head.subarray(csaEl.dataOffset, csaEl.dataOffset + csaEl.length);
    const csa = parseCsaHeader(csaBytes);

    const X = parseInt(
      csa.get("Columns")?.items[0] || csa.get("SpectroscopyAcquisitionPhaseColumns")?.items[0] || "64",
      10,
    );
    const Y = parseInt(csa.get("Rows")?.items[0] || csa.get("SpectroscopyAcquisitionPhaseRows")?.items[0] || "64", 10);
    const T = parseInt(
      csa.get("DataPointColumns")?.items[0] || csa.get("SpectroscopyAcquisitionDataColumns")?.items[0] || "1024",
      10,
    );

    let Z = files.length;
    if (Z === 1) {
      const numFramesStr = csa.get("NumberOfFrames")?.items[0];
      Z = numFramesStr ? parseInt(numFramesStr, 10) : 1;
    }

    const dwelltime_ns = parseInt(csa.get("RealDwellTime")?.items[0] || "360000", 10);
    const spectralWidthHz = 1e9 / dwelltime_ns;
    const spectrometerFrequencyMhz = parseFloat(csa.get("ImagingFrequency")?.items[0] || "297.143617");
    const nucleus = parseNucleus(csa.get("ImagedNucleus")?.items[0]);
    const referencePpm = defaultReferencePpm(nucleus);
    const assumedReference = nucleus !== undefined && nucleus !== "1H" ? true : undefined;
    const signalDomain = (csa.get("SignalDomainColumns")?.items[0] || "").trim().toUpperCase();
    const isTimeDomain = signalDomain === "TIME";

    let voxelToRasMm: Float64Array | null = null;
    let rasMmToVoxel: Float64Array | null = null;
    let sortedFiles: File[] | undefined;
    let sortedOffsets: number[] | undefined;

    // Parse all files to get slice positions & offsets
    const parsedSlices = await Promise.all(
      files.map(async (file) => {
        const H = Math.min(file.size, 256 * 1024);
        const buf = new Uint8Array(await file.slice(0, H).arrayBuffer());
        const sliceDs = parseDicomBytes(buf, "x7fe11010");
        if (!sliceDs) throw new Error(`Failed to parse DICOM for slice file: ${file.name}`);

        // Position and orientation: the standard tags, else the CSA image
        // header (0029,1120), else the CSA series header (0029,1110), where
        // some exports carry them only. The series header also holds the
        // pixel spacing and slice thickness.
        const csaOf = (tag: string) => {
          const el = sliceDs.elements[tag];
          return el
            ? parseCsaHeader(buf.subarray(el.dataOffset, el.dataOffset + el.length))
            : new Map<string, CsaElement>();
        };
        const imageCsa = csaOf("x00291120");
        const sliceCsa = csaOf("x00291110");
        const fromCsa = (name: string, n: number) =>
          [imageCsa, sliceCsa]
            .map((h) => (h.get(name)?.items ?? []).slice(0, n).map(parseFloat).filter(Number.isFinite))
            .find((v) => v.length >= n) ?? [];
        const std = sliceGeometry(sliceDs);
        const ipp = std.ipp.length >= 3 ? std.ipp : fromCsa("ImagePositionPatient", 3);
        const iop = std.iop.length >= 6 ? std.iop : fromCsa("ImageOrientationPatient", 6);
        const psStd = std.ps;
        const stStd = std.st;

        const dataOffset = findValueOffset(buf, CSA_DATA);
        if (dataOffset < 0) {
          throw new Error(`Could not find (7FE1, 1010) in slice file: ${file.name}`);
        }

        return { file, ipp, iop, psStd, stStd, dataOffset, csa: sliceCsa };
      }),
    );

    const slices =
      parsedSlices.length > 1 && parsedSlices[0].iop.length >= 6
        ? sortAlongNormal(parsedSlices, parsedSlices[0].iop, (sl) => sl.ipp)
        : parsedSlices;
    sortedFiles = slices.map((sl) => sl.file);
    sortedOffsets = slices.map((sl) => sl.dataOffset);

    const slice0 = slices[0];
    const iop = slice0.iop;
    const ipp0 = slice0.ipp;
    const ippLast = slices.length > 1 ? slices[slices.length - 1].ipp : null;

    const psStr = slice0.csa.get("PixelSpacing")?.items || [];
    const psCsa = psStr
      .slice(0, 2)
      .map((v) => parseFloat(v))
      .filter((v) => Number.isFinite(v));
    const ps = psCsa.length >= 2 ? psCsa : slice0.psStd;

    const stStr = slice0.csa.get("SliceThickness")?.items || [];
    const stCsa = stStr[0] ? parseFloat(stStr[0]) : NaN;
    const st = Number.isFinite(stCsa) ? stCsa : slice0.stStd;

    if (iop.length >= 6 && ipp0.length >= 3 && ps.length >= 2 && !isNaN(st)) {
      // Classic spectroscopy stores the in-plane edge of the field of view;
      // through-plane it is the slice centre.
      const aff = gridAffine(iop, ps, ipp0, ippLast, Z, st, true);
      voxelToRasMm = aff?.fwd ?? null;
      rasMmToVoxel = aff?.inv ?? null;
    }

    const grid = {
      signal_length: T,
      dwelltime_ns,
      interval_a: 0,
      interval_b: T,
    };

    return {
      name: name ?? deriveName(ds, firstFile.name),
      shape: [X, Y, Z, T],
      grid,
      spectrometerFrequencyMhz,
      referencePpm,
      assumedReference,
      nucleus,
      spectralWidthHz,
      isTimeDomain,
      // DICOM stores the FFT of the FID as acquired: ppm falls as the index rises.
      ppmIncreasesWithIndex: false,
      // Classic Siemens CSA (VE) stores the FID without the XA conjugate.
      imagSign: 1,
      voxelToRasMm,
      rasMmToVoxel,
      file: sortedFiles[0],
      dataOffset: sortedOffsets[0],
      files: files.length > 1 ? sortedFiles : undefined,
      dataOffsets: files.length > 1 ? sortedOffsets : undefined,
    };
  } else {
    // ---------------- Standard XA Enhanced MR Spectroscopy path ----------------
    const ds = parseDicomBytes(head, "x56000020");
    if (!ds) throw new Error(`loadSpectraCube(${firstFile.name}): not readable DICOM`);
    if (sopClass !== SOP_MR_SPECTROSCOPY) {
      throw new Error(`loadSpectraCube(${firstFile.name}): SOP class ${sopClass} is not MRSpectroscopy`);
    }

    const X = ds.uint16("x00280011");
    const Y = ds.uint16("x00280010");
    const Zstr = ds.string("x00280008");
    const T = ds.uint32("x00289002");
    if (X == null || Y == null || Zstr == null || T == null) {
      throw new Error(`loadSpectraCube(${firstFile.name}): missing shape tags`);
    }
    const Z = parseInt(Zstr, 10);

    const spectralWidthHz = ds.double("x00189052") ?? NaN;
    const spectrometerFrequencyMhz = ds.double("x00189098") ?? NaN;
    const nucleus = parseNucleus(ds.string("x00189100"));
    // 2H series of the scanner reconstruction record a reference of 0: HDO sits on the carrier.
    // A 31P series records 0 for PCr on the carrier, which is the reference it means.
    const recorded = ds.double("x00189053");
    const assumedReference = (nucleus === "2H" && !recorded) || (nucleus === "31P" && recorded === undefined);
    const referencePpm = assumedReference ? defaultReferencePpm(nucleus) : (recorded ?? 4.7);
    const signalDomain = (ds.string("x00289003") ?? "").trim().toUpperCase();
    const isTimeDomain = signalDomain === "TIME";

    const dataOffset = findValueOffset(head, SPECTROSCOPY_DATA);
    if (dataOffset < 0) {
      throw new Error(
        `loadSpectraCube(${firstFile.name}): could not locate (5600,0020) within first ${HEAD_BYTES} bytes`,
      );
    }
    const expectedBytes = X * Y * Z * T * 8;
    if (dataOffset + expectedBytes > firstFile.size) {
      throw new Error(
        `loadSpectraCube(${firstFile.name}): SpectroscopyData would overflow file ` +
          `(${dataOffset} + ${expectedBytes} > ${firstFile.size})`,
      );
    }

    const grid = readWindowMeta(ds) ?? {
      signal_length: T,
      dwelltime_ns: Math.round(1e9 / spectralWidthHz),
      interval_a: 0,
      interval_b: T,
    };

    const aff = multiFrameAffine(ds, Z);

    return {
      name: name ?? deriveName(ds, firstFile.name),
      shape: [X, Y, Z, T],
      grid,
      spectrometerFrequencyMhz,
      referencePpm,
      assumedReference,
      nucleus,
      spectralWidthHz,
      isTimeDomain,
      // DICOM stores the FFT of the FID as acquired: ppm falls as the index rises.
      ppmIncreasesWithIndex: false,
      // Take the data as stored. A stock XA Enhanced export would want the
      // spec2nii conjugate (-1), but the scanner reconstruction
      // conjugates every pipeline series once more so they display correctly on
      // the scanner, and that cancels it. With the wrong sign the model window
      // lands on the mirror side of the carrier, where no metabolite exists.
      //
      // Water alone cannot show this: it sits ON the carrier, the symmetric
      // point of the axis, so a mirrored axis puts it in the same place.
      imagSign: 1,
      voxelToRasMm: aff?.fwd ?? null,
      rasMmToVoxel: aff?.inv ?? null,
      file: firstFile,
      dataOffset,
    };
  }
}

/**
 * Largest number of leading samples any of a few probe voxels uses, i.e. the
 * stored FID's support. The reconstruction pads every voxel identically, so a handful of
 * probes is enough; we take the max so an all-zero voxel outside the VOI does
 * not masquerade as heavy padding.
 */
async function fidSupport(cube: SpectraCube): Promise<number> {
  const [X, Y, Z, T] = cube.shape;
  const probes: Array<[number, number, number]> = [
    [X >> 1, Y >> 1, Z >> 1],
    [X >> 2, Y >> 1, Z >> 1],
    [X >> 1, Y >> 2, Z >> 1],
    [(3 * X) >> 2, Y >> 1, Z >> 1],
    [X >> 1, (3 * Y) >> 2, Z >> 1],
  ];
  let best = 0;
  for (const [x, y, z] of probes) {
    if (x < 0 || x >= X || y < 0 || y >= Y || z < 0 || z >= Z) continue;
    const { file, start } = voxelLocation(cube, x, y, z);
    const dv = new DataView(await file.slice(start, start + T * 8).arrayBuffer());
    for (let i = T - 1; i >= 0; i--) {
      // Bit-exact zero is the signature of padding; real samples are never 0.0.
      if (dv.getFloat32(i * 8, true) !== 0 || dv.getFloat32(i * 8 + 4, true) !== 0) {
        if (i + 1 > best) best = i + 1;
        break;
      }
    }
    if (best === T) break;
  }
  return best;
}

/**
 * Cross-check the loaded spectra, returning a human-readable warning when a
 * series is provably mis-scaled (null when everything is sane).
 *
 * A model-window series (`Spectra_window*`, `Fits*`, `Baselines*`) is meant to
 * be *placed* on the ppm grid by the reconstruction's spectral zero-fill, which leaves the
 * stored FID occupying the whole array. If it was instead FID-zero-filled - as
 * it does when it fails to recognise the window - the sub-band's short FID is
 * end-padded with bit-exact zeros, which stretches the content across the full
 * acquired bandwidth and adds a sinc ripple of period `T / support` bins.
 *
 * So the tell is trailing zeros on a *windowed* series, not its SpectralWidth:
 * a correctly placed window legitimately shares the parent's SpectralWidth
 * whenever the acquisition and model grids coincide (they do at 7 T).
 *
 * Detectable but not repairable - the true sub-band width is written nowhere in
 * the file - so the caller should warn rather than silently "fix" the trace.
 */
export async function checkSpectralGrids(cubes: Map<string, SpectraCube>): Promise<string | null> {
  const suspect: string[] = [];
  for (const [name, cube] of cubes) {
    if (!isFitterSeries(name)) continue;
    const T = cube.shape[3];
    if (!T) continue;
    let support: number;
    try {
      support = await fidSupport(cube);
    } catch {
      continue; // unreadable probe: say nothing rather than cry wolf
    }
    // A placed window fills the array. Allow a little slack for a genuinely
    // tiny tail; a padded window falls far below it, so the threshold is loose.
    if (support > 0 && support < 0.9 * T) {
      suspect.push(`${name} (${support}/${T})`);
    }
  }
  if (suspect.length === 0) return null;
  return (
    `${suspect.join(", ")}: the stored FID is zero-padded rather than placed on ` +
    `the ppm grid, so these model-window series are stretched across the full ` +
    `bandwidth and carry a regular ripple. Their ppm positions are not ` +
    `trustworthy, and the fit and baseline drawn from them will not sit on the ` +
    `peaks. The plot starts with the full-range spectrum alone; check the fitted ` +
    `window, fit or baseline to see them anyway.`
  );
}

/** Bytes one voxel takes in the file: its stored samples, complex float32. */
export function voxelBytes(cube: SpectraCube): number {
  return (cube.storedPoints ?? cube.shape[3]) * 8;
}

/** Where voxel (x, y, z) starts: its file (a slice file of a classic series)
 *  and the byte offset of its {@link voxelBytes}. */
export function voxelLocation(cube: SpectraCube, x: number, y: number, z: number): { file: File; start: number } {
  const [X, Y] = cube.shape;
  const stride = voxelBytes(cube);
  if (cube.files && cube.dataOffsets) return { file: cube.files[z], start: cube.dataOffsets[z] + (y * X + x) * stride };
  return { file: cube.file, start: cube.dataOffset + ((z * Y + y) * X + x) * stride };
}

/**
 * Pull one voxel's spectrum, transformed for display.
 *
 * Reads exactly the voxel's bytes at its offset and unpacks with the
 * cube's `imagSign`. A time-domain cube is transformed and its DC centred at
 * T/2. Returns all T samples; {@link ppmAxis} builds the matching axis.
 */
export async function voxelSpectrum(
  cube: SpectraCube,
  x: number,
  y: number,
  z: number,
): Promise<{ real: Float32Array; imag: Float32Array }> {
  const [X, Y, Z, T] = cube.shape;
  if (x < 0 || x >= X || y < 0 || y >= Y || z < 0 || z >= Z) {
    throw new RangeError(`voxelSpectrum: (${x},${y},${z}) outside ${X}×${Y}×${Z}`);
  }
  const { file, start } = voxelLocation(cube, x, y, z);
  const ab = await file.slice(start, start + voxelBytes(cube)).arrayBuffer();
  const re = new Float32Array(T);
  const im = new Float32Array(T);
  decodeVoxelSpectrum(cube, new DataView(ab), 0, re, im);
  return { real: re, imag: im };
}

/** One voxel's FID as the file holds it, zeros included: the stored samples, or the
 *  inverse transform of a stored spectrum. */
export async function storedFid(
  cube: SpectraCube,
  x: number,
  y: number,
  z: number,
): Promise<{ real: Float32Array; imag: Float32Array }> {
  const { file, start } = voxelLocation(cube, x, y, z);
  const n = voxelBytes(cube) / 8;
  const real = new Float32Array(n);
  const imag = new Float32Array(n);
  unpack(cube, new DataView(await file.slice(start, start + n * 8).arrayBuffer()), 0, real, imag);
  if (!cube.isTimeDomain) toFid(real, imag);
  return { real, imag };
}

/** A spectrum with its DC at n/2 to its FID, in place. */
function toFid(re: Float32Array, im: Float32Array): void {
  const n = re.length;
  const h = n >> 1;
  const at = (i: number) => (i + h) % n;
  const r = Float64Array.from(re, (_, i) => re[at(i)] / n);
  const m = Float64Array.from(im, (_, i) => im[at(i)] / n);
  fftInPlace(r, m, 1);
  re.set(r);
  im.set(m);
}

/** Whether typed arrays read the stored little-endian floats as they are. */
const LITTLE_ENDIAN_HOST = new Uint8Array(new Float32Array([1]).buffer)[3] === 0x3f;

/** The first `re.length` complex samples at `byteOffset` of `dv`, with the cube's `imagSign`. */
function unpack(cube: SpectraCube, dv: DataView, byteOffset: number, re: Float32Array, im: Float32Array): void {
  const T = re.length;
  const s = cube.imagSign;
  // Conjugate convention is format-specific (see SpectraCube.imagSign):
  // XA = -1 (complex = real - 1j*imag), classic CSA/VE = +1.
  const at = dv.byteOffset + byteOffset;
  if (LITTLE_ENDIAN_HOST && at % 4 === 0) {
    const f = new Float32Array(dv.buffer, at, 2 * T);
    for (let i = 0; i < T; i++) {
      re[i] = f[2 * i];
      im[i] = s * f[2 * i + 1];
    }
  } else {
    for (let i = 0; i < T; i++) {
      re[i] = dv.getFloat32(byteOffset + i * 8, true);
      im[i] = s * dv.getFloat32(byteOffset + i * 8 + 4, true);
    }
  }
}

/**
 * Unpack one voxel's samples, interleaved complex float32 at `byteOffset` of
 * `dv`, into the `T` points of `re` / `im` as {@link voxelSpectrum} returns them:
 * the cube's `imagSign` applied, a time-domain cube transformed with its DC
 * centred at T/2. Stored samples beyond T are zeros and left out of the FID.
 */
export function decodeVoxelSpectrum(
  cube: SpectraCube,
  dv: DataView,
  byteOffset: number,
  re: Float32Array,
  im: Float32Array,
): void {
  const stored = voxelBytes(cube) / 8;
  let timeDomain = cube.isTimeDomain;
  if (!timeDomain && stored !== re.length) {
    const fidRe = new Float32Array(stored);
    const fidIm = new Float32Array(stored);
    unpack(cube, dv, byteOffset, fidRe, fidIm);
    toFid(fidRe, fidIm);
    re.set(fidRe.subarray(0, re.length));
    im.set(fidIm.subarray(0, im.length));
    timeDomain = true;
  } else {
    unpack(cube, dv, byteOffset, re, im);
  }
  if (timeDomain) {
    fftInPlace(re, im);
    // Centre DC (the carrier) so the spectrum runs from -sw/2 to +sw/2 and the
    // ppm axis built by ppmAxis() is monotonic. Without this, the negative-
    // frequency half (bins > T/2) would be labelled as large negative ppm.
    fftshift(re);
    fftshift(im);
  }
}

/** The affine index<->ppm mapping for a cube:
 *
 *     ppm[k] = ref + dir * (offset + k - half) * step
 *
 * Every consumer must go through this. Re-deriving it locally is what put the
 * fit and baseline on a different axis than the spectrum they annotate.
 */
export function ppmAxisParams(cube: SpectraCube): {
  ref: number;
  step: number;
  half: number;
  offset: number;
  dir: 1 | -1;
} {
  const T = cube.shape[3];

  // A model-window series holds a slice of a longer grid, so the step must come
  // from the PARENT length and the samples must start at interval_a. Using the
  // slice's own length instead spreads its points across the full bandwidth,
  // which is how a fit that belongs in 1.8-4.1 ppm ends up drawn over 0-9 ppm.
  const g = cube.grid;
  const parent = g && g.signal_length > 0 ? g.signal_length : T;
  const offset = g && g.interval_b - g.interval_a === T ? g.interval_a : 0;

  return {
    ref: cube.referencePpm,
    step: cube.spectralWidthHz / (parent * cube.spectrometerFrequencyMhz),
    half: parent >> 1,
    offset,
    dir: cube.ppmIncreasesWithIndex ? 1 : -1,
  };
}

export function ppmAxis(cube: SpectraCube): Float32Array {
  const { ref, step, half, offset, dir } = ppmAxisParams(cube);
  const T = cube.shape[3];
  const out = new Float32Array(T);
  for (let k = 0; k < T; k++) out[k] = ref + dir * (offset + k - half) * step;
  return out;
}

/**
 * Resample a complex voxel spectrum from its own cube's ppm axis onto an
 * arbitrary target ppm axis (carrier-aligned linear interpolation). Target
 * points that fall outside the source's acquired range are set to NaN so the
 * plot draws a gap there instead of stretching the trace.
 *
 * Needed for overlays: FIRE emits the Fit/Baseline (and windowed Spectra)
 * series at the windowed SpectralWidth (e.g. 2777.78 Hz) while the full
 * Spectra series is wider (e.g. 3386.25 Hz). Both have the same point count,
 * so index-aligning the overlay onto the Spectra ppm axis would stretch it off
 * the peaks by the SW ratio. Matching by physical ppm keeps Fit/Baseline (and
 * the residual derived from them) registered to the spectrum, regardless of
 * differing SpectralWidth or spectral resolution.
 */
export function resampleOntoPpm(
  src: { real: Float32Array; imag: Float32Array },
  srcCube: SpectraCube,
  dstPpm: Float32Array,
): { real: Float32Array; imag: Float32Array } {
  const T = srcCube.shape[3];
  const { ref, step, half, offset, dir } = ppmAxisParams(srcCube);
  const n = dstPpm.length;
  const real = new Float32Array(n);
  const imag = new Float32Array(n);
  for (let j = 0; j < n; j++) {
    // Exact inverse of ppmAxis's ppm[k] = ref + dir*(offset + k - half)*step,
    // so a windowed overlay lands on the ppm it was fitted at and reads NaN
    // outside it. dir is +/-1, so dividing by it is multiplying by it.
    const kf = onSample((dir * (dstPpm[j] - ref)) / step + half - offset);
    const k0 = Math.floor(kf);
    if (k0 < 0 || k0 > T - 1) {
      real[j] = NaN;
      imag[j] = NaN;
    } else if (k0 === T - 1 || kf === k0) {
      real[j] = src.real[k0];
      imag[j] = src.imag[k0];
    } else {
      const w = kf - k0;
      real[j] = src.real[k0] * (1 - w) + src.real[k0 + 1] * w;
      imag[j] = src.imag[k0] * (1 - w) + src.imag[k0 + 1] * w;
    }
  }
  return { real, imag };
}

/** A fractional sample index, put on the sample it hits. On a shared grid it is an
 *  integer up to float32 rounding; interpolating there would mix in a NaN
 *  neighbour and blank a sample beside a gap. */
function onSample(k: number): number {
  const nearest = Math.round(k);
  return Math.abs(k - nearest) < 1e-3 ? nearest : k;
}

/** Per point of `axis`, the index of the sample of `cube` it holds, or -1. */
function samplesAt(cube: SpectraCube, axis: Float32Array): number[] {
  const { ref, step, half, offset, dir } = ppmAxisParams(cube);
  const T = cube.shape[3];
  return Array.from(axis, (p) => {
    const k = onSample((dir * (p - ref)) / step + half - offset);
    return Number.isInteger(k) && k >= 0 && k < T ? k : -1;
  });
}

/** The indices of `axis` that hold a sample of `cube`, ascending. */
export function samplesOn(cube: SpectraCube, axis: Float32Array): Int32Array {
  return Int32Array.from(samplesAt(cube, axis).flatMap((k, j) => (k < 0 ? [] : [j])));
}

/**
 * One ppm axis that holds every sample of `main` and, within its range, of
 * `others`, in the direction of `main`: lines drawn on it keep the points they
 * have on their own axis. `main`'s own axis when the others share its grid.
 */
export function jointAxis(main: SpectraCube, others: SpectraCube[]): Float32Array {
  let axis = ppmAxis(main);
  if (axis.length < 2) return axis;
  const up = axis[axis.length - 1] > axis[0];
  const lo = Math.min(axis[0], axis[axis.length - 1]);
  const hi = Math.max(axis[0], axis[axis.length - 1]);
  for (const c of others) {
    const held = new Set(samplesAt(c, axis));
    const added = ppmAxis(c).filter((p, k) => !held.has(k) && p > lo && p < hi);
    if (added.length === 0) continue;
    axis = Float32Array.from([...axis, ...added]).sort();
    if (!up) axis.reverse();
  }
  return axis;
}

// --- Helpers --------------------------------------------------------------

const SERIES_SUFFIX = new RegExp(`${SERIES_NAME_PATTERN}$`);

function deriveName(ds: DataSet, fname: string): string {
  const sd = seriesNameOf(ds.string("x0008103e")?.trim() ?? "", ds.string("x00181030")?.trim() ?? "");
  if (sd.length > 0) {
    const m = canonicalSpectraName(sd).match(SERIES_SUFFIX);
    if (m) return m[0];
    return sd;
  }
  return fname.replace(/^MRSpectroscopy_[^_]+(?:_[^_]+)*?_/, "").replace(/_\d+\.dcm$/i, "");
}

/**
 * Byte offset of the value of a long-form element with tag bytes `tag` (group
 * and element little-endian, then the VR), or -1. The value starts 12 bytes
 * after the tag. The scan starts at byte 4096, past the preamble and meta
 * header, and takes the first match; the per-frame SDI XML is ASCII and never
 * holds these bytes.
 */
function findValueOffset(buf: Uint8Array, tag: readonly number[]): number {
  outer: for (let i = 4096; i < buf.length - 12; i++) {
    for (let k = 0; k < tag.length; k++) if (buf[i + k] !== tag[k]) continue outer;
    return i + 12;
  }
  return -1;
}
/** (5600,0020) SpectroscopyData, OF. */
const SPECTROSCOPY_DATA = [0x00, 0x56, 0x20, 0x00, 0x4f, 0x46];
/** (7FE1,1010) Siemens CSA data, OB. */
const CSA_DATA = [0xe1, 0x7f, 0x10, 0x10, 0x4f, 0x42];

/**
 * Walk the per-frame functional groups sequence for the Siemens private
 * ISMRMRD-meta block injected by FIRE. Returns the Window* quartet if
 * found, null otherwise.
 *
 * Current scanner exports do NOT carry this: the custom MetaAttributes do not
 * survive the export, so the scanner reconstruction writes the model window grid
 * instead. Kept as a no-cost fallback for older studies that
 * still have it; the caller falls back to the series' own header tags.
 */
function readWindowMeta(ds: DataSet): SpectralGrid | null {
  const xml = firstFrameSdiXml(ds);
  if (!xml) return null;
  const meta = parseIsmrmrdMeta(xml);
  const grab = (key: string): number | null => {
    const v = meta.get(key)?.[0];
    return v === undefined ? null : Number(v);
  };
  const sl = grab("WindowSignalLength");
  const dw = grab("WindowDwellTimeNs");
  const a = grab("WindowIntervalA");
  const b = grab("WindowIntervalB");
  if (sl == null || dw == null || a == null || b == null) return null;
  return { signal_length: sl, dwelltime_ns: dw, interval_a: a, interval_b: b };
}

// --- Companion-grid geometry (PatrefImage) -------------------------------

/** Native voxel->RAS geometry of an image series that shares the spectra grid. */
export interface GridGeometry {
  /** RAS mm -> native voxel index (inverse of the voxel->RAS affine). */
  inv: Float64Array;
  /** Native [X, Y, Z] dimensions of the image series. */
  dims: [number, number, number];
}

/**
 * Build the NATIVE voxel->RAS geometry of an image series (the PatrefImage)
 * that shares the spectra cube's acquisition grid.
 *
 * The viewer maps crosshair picks to spectra voxels through THIS geometry
 * rather than the spectroscopy DICOM's own header. The CRT-MRSI sequence
 * reconstructs the PatrefImage and the spectra cubes on identical voxels, and
 * the PrescanImage shares the PatrefImage FOV, so a world-mm pick taken on the
 * displayed anatomical maps exactly onto the cube via the PatrefImage affine -
 * with no dependence on the spectroscopy header (often absent on classic VE
 * exports) or on NiiVue's RAS voxel reordering.
 *
 * Handles both layouts the loaders accept: a single multi-frame Enhanced MR
 * Image (XA), and a classic one-file-per-slice series (VE `.IMA`).
 */
export async function loadGridGeometry(files: File[]): Promise<GridGeometry | null> {
  if (files.length === 0) return null;

  // Multi-frame Enhanced MR Image: geometry lives in the functional groups,
  // identical to the XA spectroscopy path. A series of several such objects
  // (repetitions) takes the grid of the first.
  const ds = await parseDicomHead(files[0], 8 * 1024 * 1024);
  if (ds?.elements["x52009230"]) {
    const cols = ds.uint16("x00280011");
    const rows = ds.uint16("x00280010");
    if (cols == null || rows == null) return null;
    const zStr = ds.string("x00280008");
    const Z = zStr ? parseInt(zStr, 10) : 1;
    const aff = multiFrameAffine(ds, Z);
    return aff ? { inv: aff.inv, dims: [cols, rows, Z] } : null;
  }

  // Classic one-file-per-slice series, or a single classic slice.
  const heads = await Promise.all(files.map((f) => parseDicomHead(f, 1024 * 1024)));
  const read = heads
    .map((ds) => ({
      ...sliceGeometry(ds),
      cols: ds?.uint16("x00280011") ?? 0,
      rows: ds?.uint16("x00280010") ?? 0,
    }))
    .filter((sl) => sl.ipp.length >= 3 && sl.iop.length >= 6 && sl.ps.length >= 2);
  if (read.length === 0) return null;
  const slices = sortAlongNormal(read, read[0].iop, (sl) => sl.ipp);
  const Z = slices.length;
  const first = slices[0];
  const aff = gridAffine(first.iop, first.ps, first.ipp, Z > 1 ? slices[Z - 1].ipp : null, Z, first.st);
  return aff ? { inv: aff.inv, dims: [first.cols, first.rows, Z] } : null;
}

/**
 * The cube's voxel -> world (RAS mm) affine as picks use it: the companion
 * grid's when that grid is the cube's, else the cube's own; null without either.
 */
export function cubeToWorldAffine(cube: SpectraCube, grid: GridGeometry | null): Float64Array | null {
  const [X, Y, Z] = cube.shape;
  if (grid && grid.dims[0] === X && grid.dims[1] === Y && grid.dims[2] === Z) {
    const fwd = invertAffine4(grid.inv);
    if (fwd) return fwd;
  }
  return cube.voxelToRasMm;
}

/**
 * Map a world RAS mm pick onto the cube via a companion grid's geometry
 * (see {@link loadGridGeometry}). Returns null when the point falls outside
 * the cube, so callers can clear the panel rather than show a wrong voxel.
 */
export function mmToCubeViaGrid(
  grid: GridGeometry,
  cube: SpectraCube,
  mm_ras: [number, number, number],
): [number, number, number] | null {
  return nearestVoxel(applyAffine(grid.inv, mm_ras), cube.shape.slice(0, 3));
}

// --- Voxel-coordinate mapping --------------------------------------------

/**
 * Map world RAS mm (from a NiiVue pick) into the cube's voxel grid using
 * its own DICOM-derived affine. Returns null if either the affine is
 * missing or the point lies outside the cube.
 */
export function mmToCube(cube: SpectraCube, mm_ras: [number, number, number]): [number, number, number] | null {
  if (!cube.rasMmToVoxel) return null;
  return nearestVoxel(applyAffine(cube.rasMmToVoxel, mm_ras), cube.shape.slice(0, 3));
}

/**
 * Map an anatomical-grid voxel coordinate (from a NiiVue pick) to the
 * matching spectra-cube voxel index by proportional scaling.
 *
 * Last-resort fallback only: the viewer maps picks through the PatrefImage
 * companion geometry ({@link loadGridGeometry} / {@link mmToCubeViaGrid}),
 * which is exact. This proportional path is used when no companion grid is
 * available. It assumes the spectra cube and the displayed anatomical share
 * the same FOV (true for the FIRE pipeline's PatrefImage/PrescanImage pairing),
 * but is only approximate when their voxel sizes differ (off by up to ~1 voxel
 * because the half-voxel offsets do not scale linearly).
 *
 * IMPORTANT: the anatomical voxel comes from NiiVue, which reorients every
 * loaded volume into canonical RAS (its `dimsRAS` grid), so the anatomical's
 * column/row indices increase toward +R/+A. The spectra cube, by contrast, is
 * read in native DICOM order, where our affine (built in readVoxelToRasAffine)
 * has negative X/Y steps for an axial acquisition (column/row indices increase
 * toward -R/-A, i.e. LPS). The two grids therefore run in OPPOSITE directions
 * along X and Y, so a straight proportional map mirrors both in-plane axes -
 * clicking inside the phantom lands on the empty voxel on the far side. We flip
 * X and Y here so the result matches the affine-based mmToCube() mapping (Z is
 * shared between RAS and the slice direction, so it is not flipped).
 */
export function anatomicalVoxelToCube(
  anatomicalVoxel: [number, number, number],
  anatomicalDims: [number, number, number],
  cube: SpectraCube,
): [number, number, number] | null {
  const [ax, ay, az] = anatomicalVoxel;
  const [adx, ady, adz] = anatomicalDims;
  const [cx, cy, cz] = cube.shape;
  if (adx <= 0 || ady <= 0 || adz <= 0) return null;
  const sx = Math.floor(((ax + 0.5) * cx) / adx);
  const sy = Math.floor(((ay + 0.5) * cy) / ady);
  const sz = Math.floor(((az + 0.5) * cz) / adz);
  return [
    Math.min(cx - 1, Math.max(0, cx - 1 - sx)),
    Math.min(cy - 1, Math.max(0, cy - 1 - sy)),
    Math.min(cz - 1, Math.max(0, sz)),
  ];
}
