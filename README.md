# MRSI-VoxelSpectrum-Viewer

**Research use only. Not a medical device. Not intended for diagnosis, treatment or clinical decisions.**

A browser-based viewer for magnetic resonance spectroscopic imaging (MRSI). Drop in a study
folder to see metabolite maps over the anatomical images in a WebGL brain view
([NiiVue](https://github.com/niivue/niivue)), then click a voxel to see its spectrum, the fit
and the baseline on a ppm axis.

Everything runs client-side: no server, no upload, no network access. The app builds to a single
self-contained HTML file that opens from the local file system. Spectra are read lazily, one
voxel at a time, so studies with multi-gigabyte spectroscopy files open quickly.

## Use it

- Online: <https://korbinian90.github.io/MRSI-VoxelSpectrum-Viewer/>, the latest release. The page only reads the
  files you drop into it, in your browser; nothing is uploaded.
- Offline: download the HTML file from the [latest release](https://github.com/korbinian90/MRSI-VoxelSpectrum-Viewer/releases/latest)
  and open it in a current desktop browser with WebGL2.

## Build from source

Requires Node.js (CI uses version 24).

```bash
cd viewer
npm ci
npm run dev          # local development server
npm run build        # single self-contained HTML file in viewer/dist/
```

Open the built HTML file in a current desktop browser with WebGL2; no server is needed.

Tests and checks:

```bash
cd viewer
npm test             # unit tests
npm run check        # Svelte and TypeScript checks
npm run typecheck    # TypeScript only
```

## What it loads

- **Spectra, fits and baselines** from MR spectroscopy DICOM (enhanced and classic) or
  [NIfTI-MRS](https://doi.org/10.1002/mrm.29418) (`.mrs.nii.gz`, NIfTI-1 or NIfTI-2), whose header
  carries the spectral axis. Only the header is parsed up front; each voxel's spectrum is read on demand.
  A full spectrum whose FID was zero-filled is shown without the zeros, on the ppm axis of its measured
  points; REMOVE ZERO-FILLING under the plot switches to the spectrum as stored. Fitted windows, fits and
  baselines are always shown as stored.
- **Metabolite maps** as DICOM (enhanced or classic MR images), NIfTI (`.nii`, `.nii.gz`) or, in the MINC
  build, MINC (`.mnc`): amplitude maps,
  ratio maps such as `NAA/tCr`, and uncertainty maps (standard deviation, CRLB). Maps are placed
  on the MRSI grid from their own geometry.
  Water-referenced concentration maps take their unit from the file name: `<met>_iu_map` is shown
  in water-scaled institutional units (i.u.), `<met>_mM_map` in mmol/kg tissue water (molal, not
  mmol/L); a zero voxel of either reads as undefined.
- **Anatomical references** (for example T1-weighted, MPRAGE and prescan images) as DICOM
  (enhanced or classic MR images) or NIfTI; complex NIfTI volumes are shown as magnitude.
- **Outputs of deep-learning MRSI processing pipelines** that name their series with fitter and
  processing tokens (for example `WALRUS`, `WALINET`, `PHIVE`, `SpatialRegu`), including folder
  layouts with LCModel `.coord` files per voxel. Their grid takes its matrix and voxel size from
  the run's `Parameters.mat` and its position and orientation from `maps/csi_template` (or
  `maps/mask`), so a click on a map reads the spectrum of the voxel under it. Without
  `Parameters.mat` the template gives the matrix and voxel size as well.
  The `.coord` files may also come packed, `spectra/CoordFiles` or a whole run folder as `.zip`
  (zip64 included), `.tar`, `.tar.gz` or `.tgz`: they are read one entry at a time, never unpacked
  whole, and a voxel present both loose and packed is read from the loose file. Archives without
  `.coord` files, such as the source archive Part1 writes into each run, are left aside. A tar
  whose first `.coord` comes after 64 MB of other entries is not read either: the manifest says
  so, and unpacking it loads its coords.
- **Deuterium metabolic imaging (2H MRSI)** as a complex NIfTI cube with a JSON sidecar holding
  the spectral metadata, as written by [MRSI.jl](https://github.com/korbinian90/MRSI.jl).
- **Phosphorus MRSI (31P)** as Siemens enhanced spectroscopy DICOM or NIfTI-MRS: the ppm axis puts
  PCr at 0 ppm, the plot opens on +10 to -20 ppm with the 31P peaks marked. Spectra written per
  receive channel (one DICOM object per coil element, or NIfTI-MRS `dim_5` `DIM_COIL`) show
  combined, with each channel selectable in the series menu.

**How files are recognised.** The viewer reads the outputs of the pipelines above; it is not a
general reader for any vendor's or pipeline's MRSI data.

- **DICOM: Siemens only.** The SOP class decides between spectra and images, and the series name
  (metabolite, map kind, fitter, water suppression) decides between map and anatomical image.
  Spectra are read from Siemens enhanced (XA) and classic (VE, CSA header) spectroscopy DICOM.
- **NIfTI: by file and folder names**, vendor-independent but tied to the pipelines' naming
  (`maps/Orig_<Fitter>/<metabolite>_amp_map.nii.gz`): the fitter from the folder, the map kind from
  suffixes such as `_crlb`, `_sd`, `_tCr`, and anatomical images from names such as `T1`, `MPRAGE`
  or `PrescanImage`.

### Loading parts of a study

A pipeline output does not have to be loaded whole. Choose a folder or single files (**Files…**),
drop several folders and files at once, or load one part and add the others later with
**+ Add to study** or by dropping them on the right half of the drop zone. The result is the
study the whole folder gives, for the parts present: series names that depend on other files
(a run's fitters, its lipid removal) are worked out again over all files on every addition, and
a file added twice is read once. Folders dropped together become one study when they complement
each other (no series in two of them, at most one DICOM StudyInstanceUID); whole studies dropped
together stay separate studies. The browser's folder picker takes one folder at a time; drop
several folders to load them in one step.

- Runs with `maps/Orig_<Fitter>/` map folders and `maps/SpecMap_<X>_{real,imag}.nii.gz`
  spectral maps: the `maps` folder, any map folder (`Orig_<Fitter>`, `Orig`,
  `QualityAndOutlier_Clip`; the folder names the fitter, so choose the folder rather than its
  files), the `SpecMap_*` files loose or in any folder, and the run's `Parameters.mat`, which
  gives the lipid-removal label and the spectrometer frequency. Other folders such as the water
  reference maps load as in the whole run. A folder holding `Parameters.mat` or
  `CombinedCSI_beforeWalrus.mat` is a run of its own: it reads only its own files and is never
  merged with another run. Parts chosen without a run folder (loose files, the `maps` folder or a
  map folder) join the run of the selection when there is exactly one.
  `SpecMap_Processed`, the spectra the fitters fit, is the main spectrum under the fits;
  `SpecMap_Raw`, the spectra before the run's processing, shows as "Spectrum (unprocessed)" and is
  never paired with a fit.
  Part2's `SpecMap_LCM{Input,Fit,Baseline}.nii.gz` (its `-S` option) show as LCModel's fitted
  spectrum, fit and baseline; its per-metabolite and raw spectral maps are listed, not shown. Where
  the run's `spectra/CoordFiles` are loaded too, the `.coord` files are read instead. Part2
  versions before the fix wrote these maps mirrored in x and y; without the `.coord` files the
  viewer checks them against the run's NAA map (unless the run's `provenance.json` names the fixed
  Part2) and warns when they look mirrored or cannot be checked. It never flips them.
- Runs with `rep_<n>/` result folders: maps, spectra and anatomical images in any split. A
  spectra NIfTI needs its `.grid.json` and the run's `meta.json`, or its `.mrs.nii.gz` companion.
- Runs with a `run.json` (schema `deep-crt-mrsi-run`, version 1.x): its `outputs` list says what
  each file holds, so source, fitter, unit and scale come from there rather than from file names;
  amplitudes, ratios and field maps show in the recorded unit, uncertainties in percent. Load
  `run.json` along with any part of the run; files it does not list, and runs of a newer major
  version, are read by their names.
- DICOM: series folders in any split. A series of another acquisition (another
  StudyInstanceUID) is added after a confirmation.

The status line under the buttons says what a study loaded in parts still lacks: spectra beside
the maps, a run's `Parameters.mat`, the sidecars of NIfTI spectra.

DICOM image series are converted to NIfTI in the browser with a WebAssembly build of
[dcm2niix](https://github.com/rordenlab/dcm2niix). The parsing of spectroscopy DICOM headers
follows [spec2nii](https://github.com/wtclarke/spec2nii).

If a study loads slowly, hover over the version badge and click **Copy load report** (on a page
opened from a file, it is saved as `load-report.txt` instead). The report times the last five loads:
listing the folder, each loading step, and the whole-file reads and conversions by kind, with file
counts and sizes by extension and the browser's version and memory. It holds no file or folder
names and no image or spectral data.

## ROI and quality control

A NIfTI mask dropped on the image defines a region of interest; key O switches the spectrum panel
and the QC table (key Q) between the crosshair voxel and the ROI, where the table lists per
metabolite the mean ± SD over the ROI voxels. Quality thresholds (CRLB or SD, SNR, linewidth) hide
the voxels that fail them from the map overlay. While a threshold is on, the ROI statistics, the
profiles and the ROI mean spectrum use only the voxels the map on screen keeps, and each row of the
ROI table leaves out the voxels that fail its own uncertainty or the shared SNR and linewidth limits.
With the map source "From spectra" the profile and the ROI statistics follow the spectral-point
or ppm-band image on screen.

PROFILE (or keys X, Y, Z) plots the map on screen along one axis of the spectra grid, below the
brain view, and tints the voxels it takes on the brain. Each point is one voxel of the line
through the crosshair, or the mean (± SD) of a 3 x 3 or 5 x 5 band around it, of the whole slice
across the axis, or of the ROI's voxels in that slice. By default only the fitted voxels count,
those where the map is not zero. Hovering a point highlights its voxels, clicking it moves the
crosshair there, and CSV saves position, mean, SD and voxel count per point.

## Citation

If you use this software, please cite it; see [CITATION.cff](CITATION.cff).

## License

MIT, see [LICENSE](LICENSE). Third-party components and their licences are listed in
[THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).

### Two builds

Each release ships two pages built from the same tag:

- `mrsi-viewer-v<version>.html` (`npm run build`), MIT. It does not read MINC files.
- `mrsi-viewer-v<version>-minc.html` (`npm run build:minc`, written to `viewer/dist-minc/`), which also reads
  MINC 1 and MINC 2 maps with NiiVue's [MINC loader](https://github.com/niivue/minc-loader). That loader is
  AGPL-3.0-or-later, so this page as a whole is AGPL-3.0-or-later, while VoxelSpectrum's own code stays MIT. The
  page carries the AGPL text and the notices in [viewer/minc/](viewer/minc/), and links to its source; the build
  writes the matching source archive, `mrsi-viewer-v<version>-minc-source.zip`, with the pinned loader source.

`npm run test:builds` builds both pages and checks that the MIT page holds no AGPL code.
