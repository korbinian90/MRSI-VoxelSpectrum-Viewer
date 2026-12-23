// The order a study loads in: its spectra first, which are the point of the
// viewer, then the grid picks are mapped through, then the choice of the base
// image. Each step hands its result to the caller as soon as it is there, and
// a load that is cancelled (another study was opened) hands over nothing more.

import type { AnatomicalVolume } from "./anatomical";
import {
  anatomicalLabel,
  emptyGridAnatomicals,
  firstAnatomical,
  firstMap,
  preferredAnatomical,
  spectraGridAnatomical,
} from "./anatomicalNames";
import { B0_REFERENCE, signalImage } from "./b0Reference";
import type { Vec3 } from "./affine";
import type { ClassifiedStudy } from "./classify";
import { alignGrid, spectraCentre, type ImageGeometry } from "./halfVoxel";
import { chooseSpectralSource, type LcmodelStudyLoad } from "./lcmodelStudy";
import { atRepetition } from "./repetitions";
import { checkSpectralGrids, loadGridGeometry, type GridGeometry, type SpectraCube } from "./spectra";
import { loadLcmodelCubes, loadSeriesCubes } from "./studyCubes";
import { spanAll } from "./loadTrace";
import { mirrorWarning, specmapMirrorWarnings } from "./specmapMirror";
import { seriesBase } from "./variants";
import { findZeroFill, type ZeroFill } from "./zeroFill";

/** What the load reads a study with. */
export interface StudyLoaders {
  seriesCubes: typeof loadSeriesCubes;
  lcmodelCubes: typeof loadLcmodelCubes;
  signalImage: typeof signalImage;
  checkGrids: typeof checkSpectralGrids;
  gridGeometry: typeof loadGridGeometry;
  emptyAnatomicals: typeof emptyGridAnatomicals;
  specmapMirror: typeof specmapMirrorWarnings;
  zeroFill: typeof findZeroFill;
}

export const STUDY_LOADERS: StudyLoaders = {
  seriesCubes: loadSeriesCubes,
  lcmodelCubes: loadLcmodelCubes,
  signalImage,
  checkGrids: checkSpectralGrids,
  gridGeometry: loadGridGeometry,
  emptyAnatomicals: emptyGridAnatomicals,
  specmapMirror: specmapMirrorWarnings,
  zeroFill: findZeroFill,
};

/** The spectra of a study, every repetition, and the base image collapsed from them. */
export interface StudySpectra {
  /** Each series' cube of every repetition; undefined where it has none. */
  reps: Map<string, (SpectraCube | undefined)[]>;
  keys: (number | null)[];
  times: (number | null)[];
  warnings: string[];
  /** The base image collapsed from the spectra, per repetition. */
  bases: (AnatomicalVolume | undefined)[];
  /** The series whose FIDs end in zero-filling; `reps` and `cubes` hold them as stored. */
  fills: Map<string, ZeroFill>;
  /** The cubes of the first repetition. */
  cubes: Map<string, SpectraCube>;
  /** Centre of the spectroscopy grid, which image DICOMs are checked against. */
  centre: Vec3 | null;
}

/** Where each step's result goes, in the order the steps run. */
export interface StudyLoadSink {
  b0References(refs: (SpectraCube | undefined)[]): void;
  /** What a Part1 / LCModel ingest placed, or how many .coord files were left
   *  unread because the study ships spectroscopy series. */
  lcmodel(load: LcmodelStudyLoad | null, unused: number): void;
  spectra(s: StudySpectra): void;
  /** Why the spectral grids of `cubes` (those of `spectra`) are inconsistent, or null. */
  gridWarning(warning: string | null, cubes: Map<string, SpectraCube>): void;
  /** The grid picks are mapped through, and the image it came from with what alignGrid did to it. */
  grid(geometry: GridGeometry | null, image: { label: string; geometry: ImageGeometry | undefined } | null): void;
  emptyAnatomicals(empty: Set<string>): void;
  /** The base image series to show; null with an error when there is nothing to show. */
  base(name: string | null, error: string | null): void;
  error(message: string): void;
  /** The load ended without being cancelled, whether or not it failed. */
  done(): void;
}

/**
 * Load study `g` (of `fileCount` files) into `sink`, step by step. After every
 * read, `cancelled` is asked, and a cancelled load stops there.
 */
export async function loadStudy(
  g: ClassifiedStudy,
  fileCount: number,
  sink: StudyLoadSink,
  cancelled: () => boolean,
  loaders: StudyLoaders = STUDY_LOADERS,
): Promise<void> {
  loaders = spanAll(loaders, cancelled);
  try {
    // Load all spectroscopy series first: they are the point of the viewer
    // and do not depend on the base image.
    let { reps, keys, times, warnings, bases } = await loaders.seriesCubes(g);
    if (cancelled()) return;
    const b0References = reps.get(B0_REFERENCE) ?? [];
    sink.b0References(b0References);
    reps.delete(B0_REFERENCE);
    const coords = g.lcmodelCoords.length;
    // LCModel's spectral maps loaded already stay when no .coord file is readable,
    // and so does the rest of a study whose only .coord files are in archives.
    const lc =
      chooseSpectralSource(reps.keys(), coords + g.lcmodelArchives.length) !== "lcmodel"
        ? null
        : reps.size > 0 || coords === 0
          ? await loaders.lcmodelCubes(g).catch((e: unknown) => {
              warnings = [...warnings, `.coord files not read: ${e instanceof Error ? e.message : String(e)}`];
              return null;
            })
          : await loaders.lcmodelCubes(g);
    if (cancelled()) return;
    if (lc) {
      if (reps.size > 0) {
        lc.lcmodel.notes.push(`${[...reps.keys()].join(", ")} not shown: read from the .coord files instead`);
      }
      reps = new Map([...lc.cubes].map(([k, c]) => [k, [c]]));
      keys = [null];
      bases = [lc.base];
      sink.lcmodel(lc.lcmodel, 0);
    } else if (coords > 0) {
      sink.lcmodel(null, coords);
    }
    const cubes = atRepetition(reps, 0);
    // Spectra read from Part2's spectral maps may sit mirrored (specmapMirror.ts).
    if (
      !lc &&
      [...g.spectra.values()].flat().some((cf) => /^SpecMap_LCM(Input|Fit|Baseline)\.nii/.test(cf.file.name))
    ) {
      const mirror = await loaders.specmapMirror(g, cubes).catch(() => [mirrorWarning(null, "the check failed")!]);
      if (cancelled()) return;
      warnings = [...warnings, ...mirror];
    }
    if (!bases.some((b) => b) && g.anatomicals.size === 0 && g.maps.size === 0) {
      const full = cubes.get("Spectra") ?? [...cubes.values()].find((c) => seriesBase(c.name) === "Spectra");
      const source = b0References.find((c) => c) ?? full;
      const file = source ? await loaders.signalImage(source, cancelled).catch(() => null) : null;
      if (cancelled()) return;
      if (source && file) bases = [{ name: `${source.name}_signal`, niftiFile: file }];
    }
    // LCModel's curves are spectra on the fit's axis, without an FID.
    const zeroFill = lc ? null : await loaders.zeroFill(g, reps).catch(() => null);
    if (cancelled()) return;
    warnings = [...warnings, ...(zeroFill?.warnings ?? [])];
    const centre = spectraCentre(cubes.values());
    sink.spectra({ reps, keys, times, warnings, bases, fills: zeroFill?.fills ?? new Map(), cubes, centre });
    const warning = await loaders.checkGrids(cubes).catch(() => null);
    if (cancelled()) return;
    sink.gridWarning(warning, cubes);

    // The spectra-grid geometry from the PatrefImage companion, which shares
    // the cubes' voxels. Picks are mapped through it whatever the base image.
    const gridSeries = spectraGridAnatomical(g);
    const grid = gridSeries ? await loaders.gridGeometry(gridSeries[1].map((cf) => cf.file)).catch(() => null) : null;
    if (cancelled()) return;
    const aligned = grid && alignGrid(grid, centre);
    sink.grid(
      aligned?.grid ?? null,
      gridSeries ? { label: anatomicalLabel(gridSeries[0]), geometry: aligned?.geometry } : null,
    );

    // The base image: a dedicated anatomical (PatrefImage / Prescan...) if
    // present, else a metabolite map so that a study with no anatomical series
    // is still viewable, else the image collapsed from the spectra.
    const empty = await loaders.emptyAnatomicals(g);
    if (cancelled()) return;
    sink.emptyAnatomicals(empty);
    const base = preferredAnatomical(g, empty) ?? firstMap(g) ?? firstAnatomical(g);
    if (base) sink.base(base[0], null);
    else if (bases.some((b) => b)) sink.base(null, null);
    else {
      sink.base(
        null,
        `No displayable image found in this study (expected an anatomical ` +
          `or a metabolite map). Loaded ${fileCount} file(s): ` +
          `${g.anatomicals.size} anatomical, ${g.maps.size} map, ` +
          `${g.spectra.size} spectroscopy series, ${g.ignored} ignored. If you ` +
          `expected more, the folder may still be copying, or the browser ` +
          `delivered only part of the selection — try selecting it again.`,
      );
    }
  } catch (e: unknown) {
    if (!cancelled()) sink.error(e instanceof Error ? e.message : String(e));
  } finally {
    if (!cancelled()) sink.done();
  }
}
