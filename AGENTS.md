# AGENTS.md

Instructions for AI coding agents (and a short map for people). VoxelSpectrum is a zero-install
MRSI viewer: drop a study folder into one self-contained HTML page, pick a voxel on the brain,
see its spectrum, fit and baseline, export the plot. Everything runs in the browser; nothing is
uploaded and the page needs no network.

## Ground rules

Every change is reviewed by a maintainer, whose attention is the scarcest resource here. When a
rule does not fit, follow its reason and say so in the pull request. Order when rules conflict:
hard limits, then working principles, then the project rules below, then style.

### Hard limits

- **No secrets** in files, commits, pull requests or logs. A leaked secret cannot be recalled.
- **No subject, patient or measurement data in the repository**, not even "anonymised". Test
  fixtures are synthetic or phantom, and their README says how they were made.
- **Nothing local.** No absolute paths, host names, machine details, people or site names, or
  notes about the session that produced a change. The repository is public and permanent.
- **People release.** Merging, tagging, publishing and releasing are done by a maintainer. An
  agent prepares the step and stops.

### Working principles

1. **Write the pull request for its reviewer.** At most ten plain lines first: what changed,
   why, what to look at, what needs deciding. Verification details go below, in a collapsed
   `<details>` section. Why: a change that cannot be judged in ten minutes is waved through or
   left waiting.
2. **Small changes, slow growth.** One topic per pull request. Prefer changing or deleting to
   adding; if a change adds much more than it removes, say why or split it. Why: every added line
   is read by every later reader.
3. **The repository holds the product, not the making of it.** Experiments, logs, comparisons
   and one-off scripts go in the pull request discussion, not in a commit.
4. **Existing checks stay fixed while you work on something else.** Do not weaken a test or a CI
   step to make a change pass; a change to a check is its own pull request with its own reason.
5. **Agree first on taste or scope.** For wording, visuals, naming or anything larger than asked,
   show the options and build the chosen one.
6. **Report plainly, including what you did not do.** Name every behaviour change and what you
   did not verify. Do not call your own check an independent review; name the reviewer.
7. **English** in code, comments, docs, commit messages and pull requests.
8. **Record what the rules missed.** When a review finds something this file should have
   prevented, propose the rule in one line in the pull request description.

## Layout

- `viewer/` Svelte 5 + TypeScript + Vite + NiiVue (images) + uPlot (spectrum). Nearly all work is here.
- `viewer/scripts/` version info. `viewer/vite/` build plugins and their tests.
- `.github/workflows/` CI on every pull request, the release workflow and the pull request previews.
- `viewer/minc/` licence and notices of the MINC build only.

## Commands (in `viewer/`)

```bash
npm ci
npm run dev          # ?debug_load=<absolute folder> loads a study without the picker (dev only)
npm run build        # dist/mrsi-viewer-v<version>[-dev].html, MIT, and the same page as index.html
npm run build:minc   # dist-minc/: the page that also reads MINC (AGPL) and its source archive
npm run check        # svelte-check
npm run typecheck    # tsc --noEmit
npm test             # unit tests, next to their module as *.test.ts
npm run test:builds  # builds both pages and checks what each may contain
npm run format       # Prettier; CI runs format:check
```

Folder drag-and-drop needs the page served over http (`npm run dev` or `npm run preview`), not `file://`.

## Viewer map (`viewer/src`)

`App.svelte` holds the study state: ingest, picks, panels. `ingest/studyLoad.ts` loads a study's
spectra first, then the pick grid, then chooses the base image; `ui/spectrumPick.ts` reads a pick.
Every async step checks that its study or pick is still current (`cancelled` flags, `pickToken`).

`ingest/`, files to data:

- `classify.ts` file type and series of each file; `group()` makes the `ClassifiedStudy`.
- `spectra.ts` spectroscopy DICOM (Enhanced XA, classic VE CSA) to a lazy `SpectraCube`; voxel reads,
  ppm axis, and `loadGridGeometry`, the grid that picks are mapped through.
- `dicomHead.ts`, `dicomGeometry.ts`, `affine.ts` DICOM parsing, grid affines (LPS to RAS), 4x4 helpers.
- `nifti.ts` NIfTI-1 read, write and header edits. `fft.ts` the one FFT.
- `imageNifti.ts` any image series to NIfTI for NiiVue (DICOM through the dcm2niix WASM worker,
  `dcm2niix_custom.ts`; MINC through `minc.ts` in the MINC build only); `anatomical.ts` and `map.ts` build on it.
- `halfVoxel.ts` moves image DICOMs of older reconstruction builds half a voxel onto the spectra grid.
- `niftiMrs.ts` NIfTI-MRS (NIfTI-1 or -2) spectra, sub-band files placed on their parent grid.
- `dmi.ts` 2H DMI complex NIfTI; `lcmodelStudy.ts`, `lcmodel.ts`, `part1Layout.ts`, `matfile.ts` LCModel layouts;
  `coordArchive.ts` on `archive.ts` reads `.coord` files out of zip and tar archives.
- `runRecord.ts` a run's `run.json`: which files are one run, and what each holds, ahead of the name rules.
- `variants.ts` series naming: suppression variants, fitters (`FITTERS`), the series-name pattern.
- The other modules say what they do in their header comment.

`ui/`: `BrainView.svelte` (NiiVue), `Spectrum.svelte` (uPlot), `spectrumSvg.ts` and `spectrumPython.ts`
(SVG/PDF and Python export), `plotStyle.ts` (shared by all renderers), `plotScale.ts` (ppm window,
peak gains, y-range), `spectrumSeries.ts` (the series a study offers), `format.ts` (readout text).

## Domain rules

- World coordinates are RAS mm; DICOM LPS is converted where it is read. Affines are row-major 4x4,
  voxel index to world. Use `affine.ts`, `dicomGeometry.ts` and `nifti.ts`; do not write another copy.
- NiiVue reorients every volume to RAS, so its voxel indices are not native indices. Picks go
  world mm, then the pick grid, then the spectra voxel.
- Classic CSA spectra get +d/2 in plane (their position is the FOV corner); Enhanced XA spectra get no shift.
- Measure geometry on the native DICOM, not on converter output: dcm2niix may flip or reorder axes.
- DICOM spectra are complex64 little-endian; NIfTI data follows its header's byte order.
- On a room-temperature phantom the water peak of a 1H study sits slightly off the ppm axis; that
  is the water temperature, not a bug.
- Shared spectral code must not assume 1H: 2H (DMI) studies take the same paths.
- The page stays offline: no fetches, no CDN, everything inlined by the build.
- The default page is MIT and holds no AGPL code. MINC reading sits behind `__MINC__`;
  `npm run test:builds` checks both pages.

## Changes

- The pull request title is the release-note line: GitHub generates the notes from the titles of
  merged pull requests. Write it for a user: what changed for them, imperative, under ~70 characters.
- `viewer/package.json` is the only place the version lives; the badge and tag derive from it.
- New logic comes with a test. Fixtures are synthetic (`dicomFixture.ts`, `matfileFixture.ts`,
  `fixtures/minc/`).
- Shared code over copies: a second copy of a helper is a bug waiting to drift.
- Comments say what the code does and why, never what it replaced.
- Dependencies: no GPL or AGPL in the default page; licences go in `THIRD_PARTY_NOTICES.md`.

## Releases

A maintainer merges a pull request that bumps the version in `viewer/package.json`, then runs the
Release workflow on main from the Actions tab. It tests, builds both pages, tags the commit, publishes
the GitHub release (research-use notice, which file carries which licence, then generated notes) with
the MIT page, the MINC page and its source archive, and puts the MIT page at the root of the
`gh-pages` branch. A pre-release (`-rc.N`) becomes a GitHub pre-release and leaves Pages alone.

## Pull request previews

Every pull request from a branch of this repository gets its page built and published at
`pr-<n>/` on GitHub Pages; a comment and a `preview` status on the pull request link to it, and the
version badge reads `PR <n>`. It is rebuilt on every push and removed when the pull request closes.
Forks and Dependabot get none. Workflows `preview-build.yml` (runs the pull request's code, read
only), `preview-deploy.yml` (publishes, never runs pull request code) and `preview-cleanup.yml`;
`.github/scripts/gh-pages.sh` is the one writer of the branch.

GitHub Pages serves the `gh-pages` branch: set once in Settings, Pages, "Deploy from a branch",
`gh-pages`, `/ (root)`, after the first release or preview has created the branch. The previews
are public to anyone with the link but asked not to be indexed.

## Review guidelines

Data correctness first: geometry (half voxels, axis order, LPS/RAS, slice step), the ppm axis,
amplitude scaling between series, and async loads that outlive their study or pick. Then silent
behaviour changes in the ingest of supported layouts, then licence boundaries of the two builds.
Style comes last.
