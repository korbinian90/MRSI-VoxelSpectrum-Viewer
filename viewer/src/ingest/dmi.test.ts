import { describe, it, expect } from "vitest";
import { loadDmi, type DmiSidecar } from "./dmi";
import { parseNifti1Header } from "./nifti";
import { makeComplexNifti } from "./niftiFixture";
import { mmToCube } from "./spectra";
import { voxelSpectrum } from "./spectra";

const META: DmiSidecar = {
  spectralWidthHz: 250,
  spectrometerFrequencyMhz: 18.9,
  referencePpm: 4.8,
  imagSign: 1,
};

describe("dmi loader", () => {
  it("parses a complex NIfTI header", async () => {
    const f = makeComplexNifti(2, 2, 2, 3, () => [0, 0]);
    const h = parseNifti1Header(await f.arrayBuffer());
    expect(h.datatype).toBe(32);
    expect(h.dims.slice(0, 5)).toEqual([4, 2, 2, 2, 3]);
  });

  it("keeps the FID's own points and reorders per voxel", async () => {
    // Only voxel (1,0,1) carries a signal: FID = [1, 2, 3] (real).
    const nii = makeComplexNifti(2, 2, 2, 3, (x, y, z, t) => (x === 1 && y === 0 && z === 1 ? [t + 1, 0] : [0, 0]));
    const { cube, baseImage } = await loadDmi(nii, META, "DMI");
    expect(cube.shape).toEqual([2, 2, 2, 3]);
    expect(cube.spectralWidthHz).toBe(250);
    expect(cube.referencePpm).toBe(4.8);

    // The transform of [1, 2, 3]: the sum in the centre bin.
    const sp = await voxelSpectrum(cube, 1, 0, 1);
    expect(sp.real[1]).toBeCloseTo(6, 5);
    expect(sp.imag[1]).toBeCloseTo(0, 5);

    // Base image: 3D float32, dims match, and the signal voxel's total is
    // |1|+|2|+|3| = 6 while empty voxels are 0.
    const bh = parseNifti1Header(await baseImage.arrayBuffer());
    expect(bh.dims.slice(0, 4)).toEqual([3, 2, 2, 2]);
    expect(bh.datatype).toBe(16);
    const data = new Float32Array(await baseImage.arrayBuffer(), 352);
    expect(data[(1 * 2 + 0) * 2 + 1]).toBeCloseTo(6, 4); // voxel (1,0,1) at (z*Y+y)*X+x
    expect(data[0]).toBe(0); // voxel (0,0,0) empty
  });
});

describe("gzipped NIfTI (.nii.gz)", () => {
  /** gzip a buffer with the platform's own CompressionStream. */
  async function gzip(buf: ArrayBuffer): Promise<ArrayBuffer> {
    const cs = new CompressionStream("gzip");
    const stream = new Blob([buf]).stream().pipeThrough(cs);
    return await new Response(stream).arrayBuffer();
  }

  it("loads a gzipped complex cube the same as the uncompressed one", async () => {
    // The pipeline writes .nii.gz, so this is the only shape the offline
    // pipeline ever produces. Parsing the raw bytes yields "bad sizeof_hdr".
    const plain = makeComplexNifti(2, 2, 2, 3, (x, y, z, t) => (x === 1 && y === 0 && z === 1 ? [t + 1, 0] : [0, 0]));
    const gz = new File([await gzip(await plain.arrayBuffer())], "Spectra.nii.gz");

    const { cube } = await loadDmi(gz, META, "Spectra");

    expect(cube.shape).toEqual([2, 2, 2, 3]);
    expect(cube.spectralWidthHz).toBe(250);
  });
});

describe("frequency-domain cubes", () => {
  it("keeps a spectrum's own points", async () => {
    // The pipeline writes Spectra*.nii.gz already transformed.
    const nii = makeComplexNifti(2, 2, 2, 3, () => [1, 0]);
    const { cube } = await loadDmi(nii, { ...META, isTimeDomain: false }, "Spectra");
    expect(cube.shape).toEqual([2, 2, 2, 3]);
    expect(cube.isTimeDomain).toBe(false);
  });

  it("takes the sidecar grid of a time-domain series as it is", async () => {
    const nii = makeComplexNifti(2, 2, 2, 3, () => [1, 0]);
    const { cube } = await loadDmi(
      nii,
      { ...META, isTimeDomain: true, signalLength: 8, intervalA: 2, intervalB: 5 },
      "Fits",
    );
    expect(cube.shape[3]).toBe(3);
    expect(cube.grid).toMatchObject({ signal_length: 8, interval_a: 2, interval_b: 5 });
  });
});

describe("voxel picking must land on the voxel that is drawn", () => {
  // A 64x64x1 grid at 3.4375 mm whose affine
  // is a transpose (voxel X -> world A, voxel Y -> world R), not a diagonal.
  const SROW = [
    [0, 3.4375, 0, -110.5],
    [3.4375, 0, 0, -120.25],
    [0, 0, 111, -5.5],
  ];
  const mmOf = (x: number, y: number): [number, number, number] => [
    SROW[0][1] * y + SROW[0][3],
    SROW[1][0] * x + SROW[1][3],
    SROW[2][3],
  ];

  it("keeps a real affine so world mm round-trips to the same voxel", async () => {
    const nii = makeComplexNifti(64, 64, 1, 2, () => [1, 0], SROW);
    const { cube } = await loadDmi(nii, { ...META, isTimeDomain: false }, "Spectra");
    // Substituting a diagonal affine mirrored X: (12,37) read back as (51,37).
    expect(mmToCube(cube, mmOf(12, 37))).toEqual([12, 37, 0]);
    expect(mmToCube(cube, mmOf(51, 33))).toEqual([51, 33, 0]);
    for (const [x, y] of [
      [0, 0],
      [63, 0],
      [0, 63],
      [63, 63],
      [24, 24],
    ]) {
      expect(mmToCube(cube, mmOf(x, y))?.map((v) => v + 0)).toEqual([x, y, 0]);
    }
  });

  it("still rebuilds the DMI 1 mm placeholder affine", async () => {
    const nii = makeComplexNifti(18, 18, 17, 4, () => [1, 0]);
    const { cube } = await loadDmi(nii, META, "DMI");
    const a = cube.voxelToRasMm!;
    // 220 mm across 18 voxels, not the 1 mm the file claims.
    expect(Math.abs(a[0])).toBeCloseTo(220 / 18, 6);
  });
});

describe("geometry of a NIfTI without an sform", () => {
  /** A header with qform_code 1 and the given pixdim[0..3], quaternion (b, c, d) and offsets. */
  function qformHeader(pixdim: number[], quatern: number[], qoffset: number[], srow?: number[][]): ArrayBuffer {
    const buf = new ArrayBuffer(352);
    const dv = new DataView(buf);
    dv.setInt32(0, 348, true);
    [3, 2, 2, 2].forEach((v, i) => dv.setInt16(40 + 2 * i, v, true));
    dv.setInt16(70, 16, true);
    pixdim.forEach((v, i) => dv.setFloat32(76 + 4 * i, v, true));
    dv.setFloat32(108, 352, true);
    dv.setInt16(252, 1, true);
    quatern.forEach((v, i) => dv.setFloat32(256 + 4 * i, v, true));
    qoffset.forEach((v, i) => dv.setFloat32(268 + 4 * i, v, true));
    if (srow) {
      dv.setInt16(254, 1, true);
      srow.flat().forEach((v, i) => dv.setFloat32(280 + 4 * i, v, true));
    }
    return buf;
  }
  const rows = (a: Float64Array) => [0, 1, 2].map((r) => Array.from(a.slice(r * 4, r * 4 + 4)));

  // The fields nibabel 5.4 writes for a qform-only file, and the affine it reads back.
  const OBLIQUE = {
    pixdim: [1, 4.4, 4.4, 4.5],
    quatern: [-0.05, -0.3, 0.95],
    qoffset: [100.5, 110.25, -4.5],
    affine: [
      [-4.334, -0.459142, -0.618419, 100.5],
      [0.723142, -3.564, -2.53318, 110.25],
      [-0.231324, -2.539113, 3.6675, -4.5],
    ],
  };
  const CASES = [
    ["an oblique grid", OBLIQUE],
    [
      "a left-handed grid, qfac -1",
      {
        pixdim: [-1, 4.4, 4.4, 4.5],
        quatern: [-0.95, 0.05, -0.02],
        qoffset: [100.5, 110.25, -4.5],
        affine: [
          [4.37448, -0.363867, -0.309407, 100.5],
          [-0.472133, -3.54552, -2.620733, 110.25],
          [0.031869, -2.580095, 3.645, -4.5],
        ],
      },
    ],
    [
      "a half turn, where the quaternion has no real part",
      {
        pixdim: [1, 2, 3, 4],
        quatern: [0, 0, 1],
        qoffset: [10, 20, -30],
        affine: [
          [-2, 0, 0, 10],
          [0, -3, 0, 20],
          [0, 0, 4, -30],
        ],
      },
    ],
  ] as const;

  it.each(CASES)("reads the qform of %s as nibabel does", (_, c) => {
    const got = rows(parseNifti1Header(qformHeader([...c.pixdim], [...c.quatern], [...c.qoffset])).affine);
    got.flat().forEach((v, i) => expect(v).toBeCloseTo(c.affine.flat()[i], 4));
  });

  it("takes the sform when the file has both", () => {
    const srow = [
      [0, 3.4375, 0, -110.5],
      [3.4375, 0, 0, -120.25],
      [0, 0, 111, -5.5],
    ];
    const h = parseNifti1Header(qformHeader(OBLIQUE.pixdim, OBLIQUE.quatern, OBLIQUE.qoffset, srow));
    rows(h.affine)
      .flat()
      .forEach((v, i) => expect(v).toBeCloseTo(srow.flat()[i], 3));
  });
});

describe("degenerate geometry is rejected, not silently accepted", () => {
  it("leaves rasMmToVoxel null when the affine is singular", async () => {
    // A zero third row: inverting it must fail, not yield the identity, which
    // would read world mm straight off as voxel indices.
    const singular = [
      [0, 3.4375, 0, -110.5],
      [3.4375, 0, 0, -120.25],
      [0, 0, 0, -5.5],
    ];
    const nii = makeComplexNifti(64, 64, 1, 2, () => [1, 0], singular);
    const { cube } = await loadDmi(nii, { ...META, isTimeDomain: false }, "Spectra");
    expect(cube.rasMmToVoxel).toBeNull();
    expect(mmToCube(cube, [0, 0, 0])).toBeNull();
  });
});
