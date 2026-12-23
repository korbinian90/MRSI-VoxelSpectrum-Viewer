<script lang="ts">
  // Top-level shell. Folder pick -> classify -> render anatomical + optional
  // metabolite-map overlay. Crosshair click -> spectrum + fit + baseline at
  // that voxel.
  import {
    classify,
    group,
    groupFilesByStudy,
    crossCheckStudy,
    type ClassifiedFile,
    type StudyPackage,
    type StudyMatch,
  } from "./ingest/classify";
  import {
    dropReadError,
    dropSideAt,
    emptyDropError,
    filesFromDataTransfer,
    outsideBox,
    type DropSide,
  } from "./ingest/dropFiles";
  import { loadAnatomical, type AnatomicalVolume } from "./ingest/anatomical";
  import { applyAffine, invertAffine4, type Vec3 } from "./ingest/affine";
  import type { ImageGeometry } from "./ingest/halfVoxel";
  import { anatomicalLabel } from "./ingest/anatomicalNames";
  import {
    fieldMapFromNifti,
    isB0MapName,
    seriesB0,
    isWindowSlice,
    unshiftableReason,
    type FieldMap,
  } from "./ingest/b0Display";
  import { fieldMapFromB0Reference } from "./ingest/b0Reference";
  import type { PpmBand } from "./ingest/bandMap";
  import { readNiftiMrsHeader } from "./ingest/niftiMrs";
  import {
    drawnAffine,
    firstScalarVolume,
    parseNifti1Header,
    readNiftiBuffer,
    readNiftiHeadBuffer,
    spatialDims,
  } from "./ingest/nifti";
  import { mapAgreementWarning, sameMatrix } from "./ingest/gridAgreement";
  import { ResliceCancelled, resliceToMrsiFrame, unrotation, type Grid } from "./ingest/mrsiFrame";
  import { maskFromMap } from "./ingest/spectralMask";
  import {
    DEFAULT_MAP_COLORMAP,
    favouriteColormaps,
    loadMapSeries,
    resolveColormap,
    selectedMapValue,
    type MapReading,
    type MetaboliteMap,
  } from "./ingest/map";
  import { voxelSpectrum, cubeToWorldAffine, type GridGeometry, type SpectraCube } from "./ingest/spectra";
  import {
    frameToPpm,
    ppmToFrame,
    spectralVolumeBytes,
    SpectralVolumeCancelled,
    stepFrame,
    type SpectralComponent,
    type SpectralVolume,
  } from "./ingest/spectralVolume";
  import { studyWindowScale } from "./ingest/windowScale";
  import type { LcmodelStudyLoad } from "./ingest/lcmodelStudy";
  import { loadStudy } from "./ingest/studyLoad";
  import { beginLoad, mark, notePickerClick, span } from "./ingest/loadTrace";
  import { addToStudy, missingParts, refusal, replaceStudyFiles, selectionLabel, serially } from "./ingest/studyParts";
  import type { ProvenanceRecord } from "./ingest/provenance";
  import { cachedDicomProvenance } from "./ingest/provenanceDicom";
  import { studyProvenance } from "./ingest/studyProvenance";
  import { entryForLabel, FITTER_LABELS } from "./ingest/variants";
  import {
    isSpectraSource,
    pickerEntries as mapPickerEntries,
    shownSource,
    sourceChoices as mapSourceChoices,
    spectralMaskMap as maskMapOf,
    SPECTRA_MASKED_SOURCE,
    studyMapSources,
  } from "./ui/mapSources";
  import { nextWindow } from "./ui/overlayWindow";
  import {
    fmtBand,
    fmtBandValue,
    fmtMapReading,
    fmtRepetition,
    fmtSpectralValue,
    padCount,
    sizeLabel,
  } from "./ui/format";
  import { autoMapWindow } from "./ui/mapWindow";
  import {
    compareChoices,
    comparedMap,
    compareSourceOf,
    compareWindowStep,
    NO_SHARED_WINDOW,
    type CompareWindowState,
    type ComparedMap,
    type WindowStats,
  } from "./ui/mapCompare";
  import { readPick } from "./ui/spectrumPick";
  import { readRoi } from "./ui/roiSpectrum";
  import RoiControls, { type RoiRegion } from "./ui/RoiControls.svelte";
  import Profile from "./ui/Profile.svelte";
  import { gridVoxelAt, profileOf, profilePointVoxel, profileVoxels, type Axis, type Spread } from "./ingest/profile";
  import { regionNiftiFile, shownMapFrame, shownMapVolume } from "./ingest/roi";
  import { bandShift, pointFrames, readBandImage, readPointImage, startPpm } from "./ui/spectralImage";
  import { downloadBlob } from "./ui/download";
  import { spectralExportName, spectralNifti } from "./ui/spectralExport";
  import { gainOf, peakGains, shownPpmRange, symmetricYRange, type VoxelTrace } from "./ui/plotScale";
  import {
    plotTraces,
    provenanceSeries,
    referenceSeries,
    spectrumCatalog,
    startingSeries,
    toggledSeries,
  } from "./ui/spectrumSeries";
  import { onMount, untrack } from "svelte";
  import BrainView, { type PickedVoxel, type ViewMode } from "./ui/BrainView.svelte";
  import MapPicker from "./ui/MapPicker.svelte";
  import VoxelQc from "./ui/VoxelQc.svelte";
  import QcThresholds from "./ui/QcThresholds.svelte";
  import {
    activeLimits,
    cutKeepsWindow,
    cutMembers,
    cutStateAt,
    defaultQcThresholds,
    EXCLUDED,
    fmtPass,
    keptField,
    criterionMaps,
    QC_CRITERIA,
    uncutName,
    type CutOverlay,
  } from "./ui/qcThreshold";
  import { cachedReader, hasQcMaps, lcmodelPickQuality, lcmodelVoxelQuality, qcMapSet, qcSource } from "./ui/voxelQc";
  import ProvenancePanel from "./ui/ProvenancePanel.svelte";
  import RangeSlider from "./ui/RangeSlider.svelte";
  import Spectrum from "./ui/Spectrum.svelte";
  import TimeCourse from "./ui/TimeCourse.svelte";
  import { peakMarkers } from "./ui/plotStyle";
  import type { SpectrumProvenance } from "./ui/spectrumPython";
  import { seriesFilePaths } from "./ingest/sourcePaths";
  import { channelOf, recordSeries } from "./ingest/channels";
  import { CARRIER_REFERENCE, DISPLAY_PPM, fieldStrengthT, studyNucleus } from "./ingest/nucleus";
  import { atRepetition, filesOfRepetition, repetitionFolder } from "./ingest/repetitions";
  import { asStored, cutZeroFill, type ZeroFill } from "./ingest/zeroFill";
  import VersionBadge from "./ui/VersionBadge.svelte";
  import AddWarning from "./ui/AddWarning.svelte";
  import ToggleButton from "./ui/ToggleButton.svelte";
  import PlotOptions from "./ui/PlotOptions.svelte";
  import SpectrumControls from "./ui/SpectrumControls.svelte";
  import AppHeader from "./ui/AppHeader.svelte";
  import Manifest from "./ui/Manifest.svelte";
  import ShortcutsPanel from "./ui/ShortcutsPanel.svelte";
  import CompareView from "./ui/CompareView.svelte";
  import ViewCaption from "./ui/ViewCaption.svelte";

  let folderName = $state<string | null>(null);
  let studies = $state<StudyPackage[]>([]);
  let selectedStudyIndex = $state<number>(0);
  /** Folder drag-and-drop only works when the page is served over http(s).
   *  Chromium blocks the directory-read API (webkitGetAsEntry / readEntries) on
   *  a file:// origin, so a dropped folder throws EncodingError or yields no
   *  files there. A release build is a single HTML file, often opened directly
   *  in the browser (file:// origin), where we keep the dropzone hidden and rely on the
   *  picker buttons. Served over http (npm run dev / preview, or any host) the
   *  drop path works, so enable it automatically. onDrop still guards file:// as
   *  a belt-and-braces fallback. */
  const DRAG_DROP_ENABLED: boolean = typeof location !== "undefined" && location.protocol !== "file:";
  /** True while a drag is hovering the dropzone (drives the highlight / split). */
  let dragOver = $state(false);
  /** Which half of the split the pointer is over while dragging. Only meaningful
   *  once a study is loaded; with nothing loaded a drop always replaces. */
  let dropSide = $state<DropSide>("replace");
  /** Hidden file input for the "Add to study" button. */
  let addInput = $state<HTMLInputElement | null>(null);
  /** Transient confirmation note after a successful "Add files". */
  let addNote = $state<string | null>(null);
  /** Set when an "Add" looks like a different acquisition — awaits user confirm. */
  let pendingAdd = $state<{
    id: string;
    before: ClassifiedFile[];
    files: ClassifiedFile[];
    added: number;
    match: StudyMatch;
  } | null>(null);
  /** Additions run one at a time, each on the study it was started on. */
  const addSerially = serially();
  /** Counts fresh loads, which drop the additions still running. */
  let loadGeneration = 0;
  const activeStudy = $derived(studies[selectedStudyIndex] ?? null);
  const studyGroup = $derived(activeStudy ? group(activeStudy.files) : null);
  /** What a study loaded in parts still lacks. */
  const missing = $derived(studyGroup ? missingParts(studyGroup) : []);
  /** The base picker's second group: every map is a displayable image too. */
  const baseMapNames = $derived(
    studyGroup ? [...studyGroup.maps.keys()].filter((k) => !studyGroup.anatomicals.has(k)) : [],
  );
  let anatomical = $state<AnatomicalVolume | null>(null);
  /** The image of `anatomical` when it was loaded from a map series, which carries a scale worth a colour bar. */
  let baseMapFile = $state<File | null>(null);
  /** What the Part1 / LCModel ingest placed, so the manifest can report the
   *  voxels actually in the cubes against the files seen. Null for every other
   *  layout. */
  let lcmodelLoad = $state<LcmodelStudyLoad | null>(null);
  /** .coord files present but left unloaded because the same folder ships
   *  NIfTI / DICOM spectroscopy series, which win. */
  let lcmodelUnused = $state(0);
  /** Base image synthesized from the spectral data itself (total-signal
   *  collapse) when the study has no anatomical/map to click on: a DMI cube, or
   *  a Part1 / LCModel study, neither of which ships one. */
  /** The base image collapsed from the spectra, per repetition. */
  let synthBases = $state.raw<(AnatomicalVolume | undefined)[]>([]);
  /** Which anatomical series is shown as the NiiVue base image. The pick->cube
   *  mapping always goes through the PatrefImage grid, so the base image is a
   *  free choice (PatrefImage, PrescanImage variants, an MPRAGE, …). */
  let selectedAnatomicalName = $state<string | null>(null);
  let selectedMapName = $state<string | null>(null);
  let activeMap = $state<MetaboliteMap | null>(null);
  let overlayOpacity = $state(0.5);
  /** NiiVue colormap for the metabolite-map overlay, in NiiVue's spelling
   *  once the canvas reports its list. */
  let mapColormap = $state<string>(DEFAULT_MAP_COLORMAP);
  /** Every colormap NiiVue defines, reported by BrainView once initialised
   *  (sorted for the dropdown). Empty until the canvas mounts. */
  let availableColormaps = $state<string[]>([]);

  /** Sentinel option that reveals the full NiiVue colormap list. */
  const MORE_COLORMAPS = "__more__";
  let showAllColormaps = $state(false);
  const colormapChoices = $derived(showAllColormaps ? availableColormaps : favouriteColormaps(availableColormaps));
  function chooseColormap(v: string) {
    if (v === MORE_COLORMAPS) {
      showAllColormaps = true;
      return;
    }
    mapColormap = v;
  }

  /** Overlay intensity window: the map's own range, the robust range the
   *  window starts from, and the selected part the colormap is stretched across. */
  let mapDataRange = $state<[number, number] | null>(null);
  let mapAutoWindow: [number, number] | null = null;
  let mapWinLo = $state(0);
  let mapWinHi = $state(1);
  /** When true, NiiVue uses trilinear interpolation (smooth). When false
   *  (the default — closer to the underlying-voxel ground truth), it uses
   *  nearest-neighbour, which is usually what you want for low-res MRSI grids. */
  let smooth = $state(false);
  /** Patient left on screen right, as the scanner shows it; off: neurological. */
  let radiological = $state(true);
  let colorbar = $state(true);
  /** What the canvas shows: the three planes and the 3D render, or one of them. */
  let viewMode = $state<ViewMode>("multi");
  /** The View choices with their keys, as niivue-vscode offers them. */
  const VIEW_MODES: [ViewMode, string, string][] = [
    ["axial", "Axial", "1"],
    ["sagittal", "Sagittal", "2"],
    ["coronal", "Coronal", "3"],
    ["render", "Render", "4"],
    ["multi", "Multiplanar + Render", "5"],
    ["planes", "Multiplanar", "6"],
  ];
  /** The order V steps through: NiiVue's own, with the planes alone before the planes and render. */
  const VIEW_CYCLE: ViewMode[] = ["axial", "coronal", "sagittal", "planes", "multi", "render"];

  function onViewKey(e: KeyboardEvent): void {
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    // Keys typed into a field are its own; a slider or checkbox takes neither digits nor V.
    const t = e.target;
    if (t instanceof HTMLInputElement && !["range", "checkbox", "radio", "button"].includes(t.type)) return;
    if (t instanceof HTMLElement && (t.isContentEditable || ["TEXTAREA", "SELECT"].includes(t.tagName))) return;
    const chosen = VIEW_MODES.find(([, , key]) => key === e.key);
    if (chosen) viewMode = chosen[0];
    else if (e.key.toUpperCase() === "V" && !e.repeat && !e.shiftKey) {
      viewMode = VIEW_CYCLE[(VIEW_CYCLE.indexOf(viewMode) + 1) % VIEW_CYCLE.length];
    } else if (e.key.toUpperCase() === "D" && !e.repeat && !e.shiftKey) {
      devMode = !devMode;
    } else if (e.key.toUpperCase() === "M" && !e.repeat && !e.shiftKey && mrsiGrid && devMode) {
      const modes = FRAME_MODES.map(([m]) => m).filter((m) => m !== "unrotated" || unrotated);
      frameMode = modes[(modes.indexOf(frameMode) + 1) % modes.length];
    } else if ("XYZ".includes(e.key.toUpperCase()) && !e.repeat && !e.shiftKey && mrsiGrid) {
      const axis = "XYZ".indexOf(e.key.toUpperCase()) as Axis;
      profileAxis = profileAxis === axis ? null : axis;
    } else if (e.key.toUpperCase() === "O" && !e.repeat && !e.shiftKey && roiRegion) {
      roiAverage = !roiAverage;
    } else if (e.key.toUpperCase() === "R" && !e.repeat && !e.shiftKey) {
      radiological = !radiological;
    } else if (e.key.toUpperCase() === "B" && !e.repeat && !e.shiftKey) {
      colorbar = !colorbar;
    } else if (e.key.toUpperCase() === "I" && !e.repeat && !e.shiftKey && spectralOn && devMode) {
      plotDrag = plotDrag === "band" ? "zoom" : "band";
    } else if (e.key.toUpperCase() === "Q" && !e.repeat && !e.shiftKey && qcAvailable) {
      qcOpen = !qcOpen;
    } else if (e.key.toUpperCase() === "S" && !e.repeat && !e.shiftKey && compareOptions.length > 0 && devMode) {
      chooseCompare(compareSource ? null : (compareSourceOf(compareOptions, lastCompared) ?? compareOptions[0]).key);
    }
  }
  /** The axes the slices are cut along. "mrsi" reslices the base image onto
   *  the MRSI axes; "unrotated" also turns the whole scene so that the MRSI
   *  grid runs along the screen. */
  type FrameMode = "image" | "mrsi" | "unrotated";
  const FRAME_MODES: [FrameMode, string][] = [
    ["image", "Image axes"],
    ["mrsi", "MRSI axes"],
    ["unrotated", "MRSI unrotated"],
  ];
  let frameMode = $state<FrameMode>("mrsi");
  const mrsiFrameOn = $derived(frameMode !== "image");
  /** The base image on the MRSI axes, and the base and grid it was made for; null
   *  volume when the base runs along the MRSI axes already, or when it could not
   *  be resliced (then `error` says why). */
  let framedBase = $state<{ of: string; volume: AnatomicalVolume | null; error?: string } | null>(null);
  let framing = $state(false);
  let frameError = $state<string | null>(null);
  /** Grid of the map on screen, for a study without spectra. */
  let mapGrid = $state<Grid | null>(null);
  /** Developer mode shows the controls for checking a pipeline (frame, compare,
   *  profile, phase, axis, fit-window, peak matching, B0 display, band options,
   *  spectral NIfTI export, provenance). */
  let devMode = $state(false);
  /** Toggles the NiiVue keyboard/mouse shortcuts overlay on the brain view. */
  let showShortcuts = $state(false);
  /** The picked voxel expressed in the SPECTRAL grid (cube indices), which is
   *  what the spectrum panel labels — not the displayed anatomical's grid. */
  let cubeVoxel = $state<{ x: number; y: number; z: number } | null>(null);
  /** Why a series in the spectrum panel is shown at another index, or not at all. */
  let voxelNotes = $state<string[]>([]);
  let error = $state<string | null>(null);
  /** Set when a loaded series' spectral grid is provably inconsistent. */
  let gridWarning = $state<string | null>(null);
  /** Centre of the study's spectroscopy grid, which image DICOMs are checked
   *  against: null when it has none, undefined while the study loads. */
  let studyCentre = $state.raw<Vec3 | null | undefined>(undefined);
  /** Image series moved half a voxel onto the spectra grid, and those with no grid to check against. */
  let imageGeometry = $state<Record<ImageGeometry, string[]>>({ corrected: [], unconfirmed: [] });
  function noteGeometry(label: string, geometry: ImageGeometry | undefined): void {
    if (geometry && !imageGeometry[geometry].includes(label))
      imageGeometry[geometry] = [...imageGeometry[geometry], label];
  }
  let loading = $state(false);

  // Loaded spectra cubes, keyed by canonical array name (Spectra_walrus, …):
  // those of the repetition on screen.
  let spectraCubes = $state<Map<string, SpectraCube>>(new Map());
  /** The study's repetitions, in acquisition order: their `rep_<n>` or place
   *  in order; [null] for a static study. */
  let repKeys = $state.raw<(number | null)[]>([null]);
  /** Each series' cube of every repetition as its files hold it; undefined where it has none. */
  let storedReps = $state.raw<Map<string, (SpectraCube | undefined)[]>>(new Map());
  /** The series whose FIDs end in zeros. */
  let zeroFills = $state.raw<Map<string, ZeroFill>>(new Map());
  /** Show those series without the zeros. */
  let zeroFillRemoved = $state(true);
  const cutReps = $derived(cutZeroFill(storedReps, zeroFills));
  /** `storedReps` as shown. */
  const seriesReps = $derived(zeroFillRemoved ? cutReps : storedReps);
  /** Seconds since the first repetition, per repetition, when the files say. */
  let repTimes = $state.raw<(number | null)[]>([]);
  let repWarnings = $state.raw<string[]>([]);
  let repetition = $state(0);
  const repCount = $derived(repKeys.length);
  const synthBaseImage = $derived(synthBases[repetition] ?? synthBases.find((b) => b) ?? null);
  const nucleus = $derived(studyNucleus(spectraCubes.values()));
  /** The series that hold one receive channel each. */
  const channelSeries = $derived([...spectraCubes.keys()].filter((n) => channelOf(n) !== null));
  /** Field strength in T from the spectra's Larmor frequency; null before they load. */
  const studyFieldT = $derived.by(() => {
    const cube = spectraCubes.values().next().value;
    return cube ? fieldStrengthT(cube.spectrometerFrequencyMhz, nucleus) : null;
  });
  /** True when the spectra record no chemical-shift reference (2H of the scanner reconstruction). */
  const assumedReference = $derived([...spectraCubes.values()].some((c) => c.assumedReference));
  /** "Repetition 3/8 · 13:54" for the slider. */
  const lastRepTime = $derived(repTimes.reduce<number | null>((m, t) => (t == null ? m : Math.max(m ?? t, t)), null));
  const repLabel = $derived(fmtRepetition(repetition, repCount, repTimes[repetition], lastRepTime));
  /** The 2H peak integrals of the picked voxel in every repetition. */
  let timeCourse = $state.raw<{ label: string; values: number[][] } | null>(null);
  // Native voxel->RAS geometry of the PatrefImage companion, which shares the
  // spectra cubes' acquisition grid. Crosshair picks are mapped through this
  // (world mm -> patref voxel == spectra voxel) instead of the spectroscopy
  // DICOM's own header. Null when no companion grid is available.
  let gridGeom = $state<GridGeometry | null>(null);
  /** Base-image series that hold only zeros, e.g. a PrescanImage_hom written without a prescan. */
  let emptyAnatomicals = $state(new Set<string>());
  /** What NiiVue could not display, until the next load succeeds. */
  let displayError = $state<string | null>(null);
  /** Why the selected base image or map could not be read, while it stays selected. */
  let baseLoadError = $state<string | null>(null);
  let mapLoadError = $state<string | null>(null);
  /** The source of the maps the map side offers: a map folder, or a suppression and fitter. */
  let activeMapSource = $state<string | null>(null);
  /** Value under the crosshair of the map on screen; null before a pick. */
  let mapValue = $state<MapReading | null>(null);
  /** What produced the Spectra series of the plotted suppression; null until known. */
  let provenance = $state<ProvenanceRecord | null>(null);
  /** Model fit window in ppm [hi, lo] — the pipeline's default fit range
   *  [1.8, 4.1]. */
  const FIT_WINDOW_PPM: [number, number] = [4.1, 1.8];
  /** FIT-WINDOW: restrict the plotted ppm range to the model fit window. */
  let fitWindowOn = $state(true);
  /** "B0 correction (display)": shift uncorrected spectra by the B0 map. */
  let b0DisplayOn = $state(false);
  /** Whether the display B0 correction has anything on screen to shift: the drawn
   *  spectrum or the overlay is a full spectrum the pipeline did not correct. */
  let b0Shiftable = $state(false);
  /** Whether a spectrum on screen could be shifted but nothing records if it is B0-corrected. */
  let b0Unrecorded = $state(false);
  /** Why the spectrum on screen cannot be shifted, when that is the reason the toggle is off. */
  let b0Unshiftable = $state<string | null>(null);
  /** The study's B0 map, read when the option is first switched on. */
  let fieldMap = $state<FieldMap | null>(null);
  let fieldMapError = $state<string | null>(null);
  /** The B0Reference cubes of an ICE export, one per repetition. */
  let b0References = $state.raw<(SpectraCube | undefined)[]>([]);
  /** What the option did at the current voxel, shown above the plot. */
  let b0Status = $state<string | null>(null);
  // Last pick is kept so that a change of the checked series re-reads the
  // spectra at the same voxel.
  let lastPick = $state<PickedVoxel | null>(null);
  /** The region of interest, whether the plot shows its mean, and how far that read is. */
  let roiRegion = $state.raw<RoiRegion | null>(null);
  let roiAverage = $state(false);
  let roiProgress = $state<[number, number] | null>(null);
  let roiControls: RoiControls | undefined = $state();
  const roiShown = $derived(roiAverage && roiRegion !== null && roiRegion.members.length > 0);
  /** The spectra grid axis the map's profile runs along; null hides the profile. */
  let profileAxis = $state<Axis | null>(null);
  /** The axis the PROFILE button shows the profile along: the one it last ran along. */
  let profileLastAxis = $state<Axis>(0);
  $effect(() => {
    if (profileAxis !== null) profileLastAxis = profileAxis;
  });
  /** Which voxels each point of the profile averages, and whether only the fitted voxels count. */
  let profileSpread = $state<Spread>("line");
  let profileFittedOnly = $state(true);
  let profileFromZero = $state(false);
  /** The point of the profile under the pointer, by its index along the axis. */
  let profileHover = $state<number | null>(null);
  let brainView: BrainView | undefined = $state();

  /** The fit mask of the masked spectral image, for one mask map, cube and cube geometry. */
  let spectralMask = $state.raw<{ of: string; affine: Float64Array; mask: Uint8Array; inside: number } | null>(null);
  /** The series the map side shows at one ppm when its source is the spectra. */
  let spectralCubeName = $state<string | null>(null);
  /** The ppm the view shows, on a point of the cube's axis; kept across series. */
  let spectralPpm = $state<number | null>(null);
  /** The cube read as frames, and the overlay NiiVue loads from it. */
  let spectralVolume = $state<SpectralVolume | null>(null);
  let spectralOverlay = $state<{ name: string; label: string; niftiFile: File } | null>(null);
  /** The band [hi, lo] ppm whose area the image shows in place of one point, or null. */
  let spectralBand = $state<PpmBand | null>(null);
  /** Take the straight line through the band's ends off its area. */
  let bandBaseline = $state(false);
  /** Show log10 of the area: sources outside the brain can be a hundred times the brain's level. */
  let bandLog = $state(false);
  /** What a plain drag on the plot does: zoom, or choose the band (Shift-drag does the other). */
  let plotDrag = $state<"zoom" | "band">("zoom");
  /** The band image on screen, as read, and what it says about B0 and the axis. */
  let bandShown = $state<{ band: PpmBand; log: boolean; note: string | null } | null>(null);
  let bandHiInput = $state<number | null>(null);
  let bandLoInput = $state<number | null>(null);
  /** Fraction of the cube read so far, while it is read. */
  let spectralProgress = $state<number | null>(null);
  let spectralError = $state<string | null>(null);
  /** Intensity window of the spectral overlay, kept apart from the map's. */
  let spectralDataRange = $state<[number, number] | null>(null);
  /** The spectral overlay the image view has loaded, by name; it trails spectralOverlay while one loads. */
  let spectralDisplayed = $state<string | null>(null);
  let spectralAutoWindow: [number, number] | null = null;
  let spectralWinLo = $state(0);
  let spectralWinHi = $state(1);
  /** Each new spectral point or band starts from its own robust window; off keeps the window. */
  let spectralAutoScale = $state(true);
  /** The map whose window is left as it was when the map view returns. */
  let keepWindowOfMap: string | null = null;
  /** The map the map window was made for, and the map overlays shown last and before
   *  it: a QC cut of that map keeps its window. */
  let mapWindowOf: string | null = null;
  let mapOverlayNow: string | null = null;
  let mapOverlayBefore: string | null = null;

  // Spectrum-panel data.
  let ppm = $state<Float32Array | null>(null);
  /** The checked series at the picked voxel, complex and on the plot's ppm
   *  axis; the plotted lines are derived from these through the display mode
   *  and phase, so turning the dial re-renders without re-reading the cubes. A
   *  residual holds its input here and its fit in `fitRe` / `fitIm`.
   *  `calibration` puts a fitter's window, fit, baseline and residual onto the
   *  amplitude scale of its suppression's full spectrum, one factor per study
   *  and fitter (studyWindowScale): a fitter may write its window on its own
   *  numeric scale (SpatialRegu's normalised FFT divides by sqrt(N)). */
  let voxelTraces = $state<VoxelTrace[]>([]);
  /** The series checked for the plot, by catalog key. */
  let checkedSeries = $state<Set<string>>(new Set());
  /** The last selection, kept for the next study where its series exist. */
  let rememberedSeries: Set<string> | null = null;
  /** MATCH PEAKS: scale each spectrum, and the fitter series of its
   *  suppression with it, so it peaks with the main one within the visible
   *  ppm range. Off: true amplitudes. */
  let matchPeaksOn = $state(false);
  /** Figure-export settings, collapsed by default; kept here so they stay open across study loads. */
  let showFigureSpecs = $state(false);
  /** ppm range [hi, lo] cropped to the model-fit window, or null for default. */
  let activePpmRange = $state<[number, number] | null>(null);
  /** Display mode for complex spectra. "real" = Re{·e^(iθ)}, "imag" = Im{·},
   *  "abs" = |·| (phase irrelevant). */
  let displayMode = $state<"real" | "imag" | "abs">("real");
  /** Zero-order phase, radians, [0, 2π). Only affects "real" mode (and is
   *  the dial that produces Real ↔ Imag at θ=0 ↔ π/2). */
  let phaseRad = $state(0);
  /** Stable y-axis mode. When true, the plot's y-range is fixed to
   *  [-max(|·|), +max(|·|)] computed from the complex traces within the
   *  visible ppm range — phase-invariant, so rotating the dial doesn't move
   *  the axis. When false, the axis autoscales with 10% padding. Defaults on
   *  because that's what you want for figure-quality output. */
  let stableAxis = $state(true);
  /** Signal range [lo, hi] dragged on the plot; overrides STABLE-AXIS and the autoscale. */
  let yZoom = $state<[number, number] | null>(null);
  /** Light theme — white background, dark text, palette tuned for paper
   *  figures. Defaults off (dark theme matches the viewer's overall UI). */
  let lightTheme = $state(false);
  // -------- figure-mode options ---------------------------------------
  let showLegend = $state(true);
  /** Vertical guides at well-known 1H metabolite chemical shifts. */
  let showRefs = $state(true);
  let showZeroLine = $state(true);
  /** Plot title (free text — embedded in SVG/PDF/PNG export and rendered
   *  above the plot). Empty string suppresses the title. */
  let plotTitle = $state("");
  /** Manual ppm window. When both numbers are finite, this overrides the
   *  auto-cropped activePpmRange. Lets the user pin the same x-axis across
   *  multiple voxel figures. */
  let ppmHiInput = $state<number | null>(null);
  let ppmLoInput = $state<number | null>(null);
  let lineWidth = $state(1.0); // multiplier on the base widths
  let fontSize = $state(11); // px — affects axis labels + legend
  /** Multiplier on canvas dimensions when exporting PNG. 1 = current viewport
   *  resolution; 2-4 makes slide- and paper-suitable bitmaps. */
  let pngScale = $state(2);

  /** Effective ppm window: the manual hi/lo numbers, else the FIT-WINDOW
   *  toggle, else the auto-cropped non-zero extent. */
  const effectivePpmRange = $derived(
    shownPpmRange(
      ppmHiInput,
      ppmLoInput,
      fitWindowOn && nucleus === "1H" ? FIT_WINDOW_PPM : (DISPLAY_PPM[nucleus] ?? null),
      activePpmRange,
    ),
  );

  /** The series the study offers the plot, with their labels, colours and line styles. */
  const catalog = $derived(spectrumCatalog(spectraCubes.keys(), FITTER_LABELS));

  const matchGains = $derived(
    matchPeaksOn && ppm ? peakGains(ppm, voxelTraces, effectivePpmRange) : new Map<string, number>(),
  );
  const matchGainOf = (t: VoxelTrace) => gainOf(matchGains, t.item, catalog);

  function toggleSeries(key: string): void {
    checkedSeries = toggledSeries(checkedSeries, key);
    rememberedSeries = checkedSeries;
  }

  function resetSeries(): void {
    checkedSeries = startingSeries(catalog, null, !!gridWarning);
    rememberedSeries = null;
  }

  /** MATCH PEAKS needs two spectra or fitted windows to match. */
  const matchable = $derived(
    catalog.filter((s) => checkedSeries.has(s.key) && (s.kind === "spectrum" || s.kind === "window")).length > 1,
  );

  /** The plotted lines, in catalog order: projected, calibrated and matched. */
  const shownTraces = $derived(plotTraces(voxelTraces, catalog, matchGainOf, displayMode, phaseRad));

  /** Y-range for STABLE-AXIS; null lets the plot autoscale. */
  const stableYRange = $derived(
    stableAxis && ppm ? symmetricYRange(ppm, voxelTraces, matchGainOf, effectivePpmRange) : null,
  );

  const mapCache = new Map<string, MetaboliteMap>();

  // Per-voxel spectrum cache. Each entry is the FFT'd output for one
  // (cube, x, y, z) — small (T floats = 4 KB), so the LRU can hold many.
  // Keeps the crosshair smooth when the user re-visits nearby voxels.
  const VOXEL_CACHE_MAX = 256;
  const voxelCache = new Map<string, { real: Float32Array; imag: Float32Array }>();
  /** A number per cube object: the repetitions of a series share its name. */
  const cubeIds = new WeakMap<SpectraCube, number>();
  let lastCubeId = 0;
  function cubeId(c: SpectraCube): number {
    let id = cubeIds.get(c);
    if (id === undefined) cubeIds.set(c, (id = ++lastCubeId));
    return id;
  }
  /** Monotonic counter so older async voxel reads can be discarded if the
   *  user picked a newer voxel in the meantime. */
  let pickToken = 0;

  async function getVoxel(
    cube: SpectraCube,
    x: number,
    y: number,
    z: number,
  ): Promise<{ real: Float32Array; imag: Float32Array }> {
    const key = `${cubeId(cube)}|${x}|${y}|${z}`;
    const hit = voxelCache.get(key);
    if (hit) {
      // Refresh LRU position.
      voxelCache.delete(key);
      voxelCache.set(key, hit);
      return hit;
    }
    const v = await voxelSpectrum(cube, x, y, z);
    voxelCache.set(key, v);
    if (voxelCache.size > VOXEL_CACHE_MAX) {
      const oldest = voxelCache.keys().next().value;
      if (oldest !== undefined) voxelCache.delete(oldest);
    }
    return v;
  }

  /** Each fitted window's scale factor, by window and full cube, and the companion
   *  grid it was placed through. Keyed by the cubes themselves, so a pick still
   *  running for a study left behind cannot file its factor under the next
   *  study's series names. */
  const windowScales = new WeakMap<
    SpectraCube,
    Map<SpectraCube, { grid: GridGeometry | null; k: Promise<number | null> }>
  >();

  function windowScaleOf(shown: SpectraCube, window: SpectraCube): Promise<number | null> {
    // From the spectrum as stored, so that the fitter series stay as they are without its zero-filling.
    const full = asStored(shown);
    let byFull = windowScales.get(window);
    if (!byFull) windowScales.set(window, (byFull = new Map()));
    const grid = gridGeom;
    let hit = byFull.get(full);
    if (!hit || hit.grid !== grid) {
      // Read past the voxel cache, which the sample would flush.
      const k = studyWindowScale(full, window, voxelSpectrum, grid).catch((e: unknown) => {
        console.warn(`[spectra] scale of ${window.name} failed:`, e);
        return null;
      });
      byFull.set(full, (hit = { grid, k }));
    }
    return hit.k;
  }

  /** Fresh load: classify a file set and replace any loaded study. */
  async function loadFiles(files: File[]): Promise<void> {
    if (files.length === 0) return;

    loadGeneration++;
    folderName = selectionLabel(files);
    studies = [];
    selectedStudyIndex = 0;
    anatomical = null;
    selectedAnatomicalName = null;
    selectedMapName = null;
    activeMap = null;
    cubeVoxel = null;
    voxelNotes = [];
    lastPick = null;
    // A pick still reading the previous study must not fill the panel.
    pickToken++;
    ppm = null;
    voxelTraces = [];
    spectraCubes = new Map();
    mapCache.clear();
    voxelCache.clear();
    smooth = false;
    activePpmRange = null;
    addNote = null;
    pendingAdd = null;
    error = null;
    gridWarning = null;
    loading = true;

    try {
      const classified = await span("classify", () => classify(files));

      // Diagnostic: if we ignored most of the selection, the DICOM magic check
      // (byte 128 == "DICM") is failing. Sample a few to show WHAT the browser
      // actually read — a short read or missing magic points at the file
      // delivery, not the data on disk.
      const ignored = classified.filter((c) => c.category === "ignored");
      const zeroByte = files.filter((f) => f.size === 0).length;
      if (files.length > 0 && ignored.length > files.length * 0.5) {
        console.warn(
          `[ingest] ${ignored.length}/${files.length} files not recognized as DICOM; ` +
            `${zeroByte} reported 0 bytes.`,
        );
      }
      // Every file unreadable AND most report 0 bytes despite having content on
      // disk: on Windows this is the 260-char MAX_PATH limit — the browser can't
      // open files nested past ~260 chars of full path, so it hands them over
      // empty. Give an actionable error instead of a baffling "nothing loaded".
      if (files.length > 0 && ignored.length === files.length && zeroByte > files.length * 0.5) {
        throw new Error(
          `All ${files.length} selected files came through empty ` +
            `(${zeroByte} reported 0 bytes) even though they have content on disk. ` +
            `On Windows this almost always means the file paths are too long — over ` +
            `the 260-character limit — so the browser can't open them. Move or copy ` +
            `the study to a much shorter folder (e.g. C:\\mrs\\ or D:\\mrs\\) and load ` +
            `that instead.`,
        );
      }

      const pkgs = await span("group", () => groupFilesByStudy(classified));
      if (pkgs.length === 0) {
        throw new Error("No studies found in the selected folder.");
      }
      studies = pkgs;
      selectedStudyIndex = 0;
    } catch (e: unknown) {
      error = e instanceof Error ? e.message : String(e);
      loading = false;
    }
  }

  // DEV-ONLY: `?debug_load=<abs folder>` loads a study straight off the local
  // filesystem via the dev server's debugFs middleware, reproducing a picker
  // selection (same File[] with webkitRelativePath) without the OS dialog.
  // No-op in the built bundle (import.meta.env.DEV is false there).
  // `&debug_add=<abs folder>` then adds a second folder, as "Add to study" does.
  onMount(() => {
    if (!import.meta.env.DEV) return;
    const params = new URLSearchParams(location.search);
    const dir = params.get("debug_load");
    const add = params.get("debug_add");
    if (dir) void debugLoadFolder(dir).then(() => (add ? debugLoadFolder(add, true) : undefined));
  });

  async function debugLoadFolder(dir: string, asAdd = false): Promise<void> {
    try {
      loading = true;
      const list: string[] = await (await fetch("/__debug_fs?dir=" + encodeURIComponent(dir))).json();
      // Parent of the selected folder, so webkitRelativePath starts with the
      // folder name — exactly what <input webkitdirectory> produces.
      const norm = dir.replace(/[\\/]+$/, "");
      const parent = norm.replace(/[\\/][^\\/]*$/, "");
      const files: File[] = [];
      for (const abs of list) {
        const buf = await (await fetch("/__debug_fs?file=" + encodeURIComponent(abs))).arrayBuffer();
        const rel = abs.slice(parent.length + 1).replace(/\\/g, "/");
        const f = new File([buf], abs.split(/[\\/]/).pop() ?? "file");
        Object.defineProperty(f, "webkitRelativePath", {
          value: rel,
          configurable: true,
          enumerable: true,
        });
        files.push(f);
      }
      console.info(`[debug_load] ${files.length} file(s) from ${dir}${asAdd ? " (added)" : ""}`);
      beginLoad("debug", files);
      await (asAdd ? addFiles(files) : loadFiles(files));
    } catch (e: unknown) {
      error = "debug_load failed: " + (e instanceof Error ? e.message : String(e));
      loading = false;
    }
  }

  async function onPick(event: Event) {
    const input = event.target as HTMLInputElement;
    const files = input.files ? Array.from(input.files) : [];
    // Reset so picking the same folder twice re-fires onchange.
    input.value = "";
    if (files.length > 0) beginLoad("picker", files);
    await loadFiles(files);
  }

  /**
   * Merge an extra file set into the loaded study. Cross-checks the acquisition
   * first: matching / unverifiable data merges with a note; a different
   * acquisition is held in `pendingAdd` for explicit confirmation.
   */
  async function addFiles(files: File[]): Promise<void> {
    if (files.length === 0) return;
    if (!activeStudy) {
      // Nothing loaded yet — treat an "add" as a fresh load.
      await loadFiles(files);
      return;
    }
    const id = activeStudy.id;
    const generation = loadGeneration;
    await addSerially(() => addToStudyOf(id, generation, files));
  }

  async function addToStudyOf(id: string, generation: number, files: File[]): Promise<void> {
    const study = studies.find((s) => s.id === id);
    if (!study || generation !== loadGeneration) return;
    addNote = null;
    pendingAdd = null;
    error = null;
    gridWarning = null;
    loading = true;
    try {
      const before = study.files;
      const addition = await span("classify", () => addToStudy(before, files));
      if (generation !== loadGeneration) return;
      const refused = refusal(addition);
      if (refused) throw new Error(refused);
      const { files: all, incoming } = addition;
      const match = crossCheckStudy(before, incoming);
      if (match.verdict === "mismatch") {
        pendingAdd = { id, before, files: all, added: incoming.length, match };
        return;
      }
      const what = incoming.length > 0 ? `Added ${incoming.length} file(s)` : `Read ${addition.renamed} file(s) anew`;
      if (applyAddition(id, before, all)) addNote = `${what} — ${match.reason}`;
    } catch (e: unknown) {
      error = e instanceof Error ? e.message : String(e);
    } finally {
      loading = false;
    }
  }

  /** Give study `id` the files of an addition, unless it changed since the addition began. */
  function applyAddition(id: string, before: ClassifiedFile[], files: ClassifiedFile[]): boolean {
    const next = replaceStudyFiles(studies, id, before, files);
    if (!next) {
      error = "The study changed while the files were added: add them again.";
      return false;
    }
    studies = next;
    return true;
  }

  function confirmPendingAdd(): void {
    if (!pendingAdd) return;
    const { id, before, files, added, match } = pendingAdd;
    pendingAdd = null;
    if (applyAddition(id, before, files)) addNote = `Added ${added} file(s) despite mismatch — ${match.reason}`;
  }

  function cancelPendingAdd(): void {
    pendingAdd = null;
  }

  async function onAddPick(event: Event) {
    const input = event.target as HTMLInputElement;
    const files = input.files ? Array.from(input.files) : [];
    input.value = "";
    if (files.length > 0) beginLoad("add", files);
    await addFiles(files);
  }

  /** Which half of the dropzone the pointer is over (left = replace, right = add). */
  function sideFromEvent(e: DragEvent): DropSide {
    return dropSideAt(e.clientX, (e.currentTarget as HTMLElement).getBoundingClientRect());
  }

  function onDragOver(e: DragEvent): void {
    e.preventDefault(); // also stops the browser from navigating to a dropped file
    if (!DRAG_DROP_ENABLED) {
      // Show the "no-drop" cursor; the matching onDrop no-op swallows the drop.
      if (e.dataTransfer) e.dataTransfer.dropEffect = "none";
      return;
    }
    if (e.dataTransfer) e.dataTransfer.dropEffect = "copy";
    dragOver = true;
    // Only offer the replace|add split once a study is loaded.
    dropSide = studyGroup ? sideFromEvent(e) : "replace";
  }

  function onDragLeave(e: DragEvent): void {
    if (!DRAG_DROP_ENABLED) return;
    if (outsideBox(e.clientX, e.clientY, (e.currentTarget as HTMLElement).getBoundingClientRect())) {
      dragOver = false;
    }
  }

  async function onDrop(e: DragEvent): Promise<void> {
    e.preventDefault(); // swallow the drop so Edge doesn't navigate to the file
    e.stopPropagation();
    if (!DRAG_DROP_ENABLED) return; // disabled on a file:// page
    const side = studyGroup ? sideFromEvent(e) : "replace";
    dragOver = false;
    const dt = e.dataTransfer;
    if (!dt) {
      error = "Drop carried no data (event.dataTransfer was null).";
      return;
    }
    const onFileProto = location.protocol === "file:";
    const itemCount = dt.items ? dt.items.length : -1;
    const typesStr = dt.types ? Array.from(dt.types).join(",") : "(none)";
    let files: File[] = [];
    const walkStart = performance.now();
    try {
      files = await filesFromDataTransfer(dt);
    } catch (err) {
      console.error("[drop] filesFromDataTransfer threw", err);
      error = dropReadError(side, onFileProto, err);
      return;
    }
    console.debug("[drop]", { side, itemCount, types: typesStr, files: files.length });
    if (files.length === 0) {
      error = emptyDropError(side, onFileProto, itemCount, typesStr);
      return;
    }
    beginLoad(side === "add" ? "add" : "drop", files, { label: "drop folder walk", ms: performance.now() - walkStart });
    if (side === "add") await addFiles(files);
    else await loadFiles(files);
  }

  // Load the active study's anatomical and spectra when selection changes.
  $effect(() => {
    if (!activeStudy || !studyGroup) {
      anatomical = null;
      spectraCubes = new Map();
      return;
    }

    loading = true;
    error = null;
    gridWarning = null;
    fitWindowOn = true;

    // Reset study-specific display states
    untrack(() => {
      // The ROI goes with the study.
      if (profileSpread === "roi") profileSpread = "line";
    });
    selectedMapName = null;
    activeMapSource = null;
    activeMap = null;
    lastPick = null;
    pickToken++;
    roiProgress = null;
    mapValue = null;
    ppm = null;
    voxelTraces = [];
    cubeVoxel = null;
    voxelNotes = [];
    preloaded = false;
    b0DisplayOn = false;
    fieldMap = null;
    fieldMapError = null;
    b0References = [];
    b0Status = null;
    spectralCubeName = null;
    spectralMask = null;
    spectralPpm = null;
    spectralBand = null;
    yZoom = null;
    gridGeom = null;
    studyCentre = undefined;
    imageGeometry = { corrected: [], unconfirmed: [] };
    displayError = null;
    emptyAnatomicals = new Set();
    synthBases = [];
    lcmodelLoad = null;
    lcmodelUnused = 0;
    storedReps = new Map();
    zeroFills = new Map();
    repKeys = [null];
    repTimes = [];
    repWarnings = [];
    repetition = 0;
    timeCourse = null;
    mapCache.clear();
    voxelCache.clear();
    qcThresholds = defaultQcThresholds();
    qcCutOverlay = null;
    mapWindowOf = null;

    // Log what the ingest actually saw: invaluable when a folder loads fewer
    // files than expected (partial copy, or a browser that delivered only part
    // of the selection).
    console.info("[study] loaded", {
      files: activeStudy.files.length,
      anatomical: studyGroup.anatomicals.size,
      maps: studyGroup.maps.size,
      spectra: studyGroup.spectra.size,
      ignored: studyGroup.ignored,
    });

    // A study opened while this one loads cancels it.
    let cancelled = false;
    void loadStudy(
      studyGroup,
      activeStudy.files.length,
      {
        b0References: (refs) => (b0References = refs),
        lcmodel: (load, unused) => {
          lcmodelLoad = load;
          lcmodelUnused = unused;
        },
        spectra: (s) => {
          storedReps = s.reps;
          zeroFills = s.fills;
          repKeys = s.keys;
          repTimes = s.times;
          repWarnings = s.warnings;
          synthBases = s.bases;
          spectraCubes = atRepetition(seriesReps, 0);
          // MATCH PEAKS is a 1H control; a study of another nucleus does not offer it.
          if (studyNucleus(s.cubes.values()) !== "1H") matchPeaksOn = false;
          studyCentre = s.centre;
        },
        gridWarning: (warning, cubes) => {
          gridWarning = warning;
          if (gridWarning) console.warn(`[spectra] ${gridWarning}`);
          // Mis-scaled windowed series start hidden: the full spectrum alone.
          checkedSeries = startingSeries(spectrumCatalog(cubes.keys(), FITTER_LABELS), rememberedSeries, !!gridWarning);
        },
        grid: (geometry, image) => {
          gridGeom = geometry;
          if (image) noteGeometry(image.label, image.geometry);
        },
        emptyAnatomicals: (empty) => (emptyAnatomicals = empty),
        // The effect below loads the base image chosen, and reloads it on a change of the base picker.
        base: (name, message) => {
          selectedAnatomicalName = name;
          if (message) error = message;
        },
        error: (message) => (error = message),
        done: () => {
          if (studyCentre === undefined) studyCentre = null;
          loading = false;
        },
      },
      () => cancelled,
    );
    return () => {
      cancelled = true;
    };
  });

  // Load the selected base anatomical (and reload when the dropdown changes).
  // The pick->cube mapping is unaffected: it always uses the PatrefImage grid.
  $effect(() => {
    const name = selectedAnatomicalName;
    baseLoadError = null;
    if (!studyGroup) {
      anatomical = null;
      return;
    }
    if (!name) {
      // No anatomical/map series selected — fall back to the synthesized
      // collapse (or null when there is nothing to show).
      anatomical = synthBaseImage;
      return;
    }
    const files = studyGroup.anatomicals.get(name) ?? studyGroup.maps.get(name);
    if (!files) {
      anatomical = null;
      return;
    }
    const centre = studyCentre;
    if (centre === undefined) return;
    let cancelled = false;
    // An offline run has one base image per rep_<n> folder; the reload key names the repetition.
    const all = files.map((cf) => cf.file);
    const perRep = new Set(all.map(repetitionFolder)).size > 1;
    const shown = perRep ? filesOfRepetition(all, repKeys[repetition] ?? null) : all;
    const loadName = perRep ? `${name} #${repetitionFolder(shown[0])}` : name;
    // A map goes through the map loader, which masks undefined uncertainty values.
    const isMap = !studyGroup!.anatomicals.has(name);
    const loaded: Promise<AnatomicalVolume> = span(
      "base image",
      () =>
        studyGroup!.anatomicals.has(name)
          ? loadAnatomical(shown, loadName, centre)
          : loadMapSeries(
              files.filter((cf) => shown.includes(cf.file)),
              name,
              centre,
            )
              .then((m) => ({ name: loadName, niftiFile: m.niftiFile, geometry: m.geometry }))
              .catch(() => loadAnatomical(shown, loadName, centre)), // a header the masking cannot read
      () => cancelled,
    );
    loaded
      .then((a) => {
        if (cancelled) return;
        anatomical = a;
        baseMapFile = isMap ? a.niftiFile : null;
        noteGeometry(anatomicalLabel(name), a.geometry);
      })
      .catch((e: unknown) => {
        if (cancelled) return;
        baseLoadError = `Failed to load anatomical ${name}: ${e instanceof Error ? e.message : String(e)}`;
      });
    return () => {
      cancelled = true;
    };
  });

  // Load the chosen map when the picker changes.
  $effect(() => {
    mapLoadError = null;
    if (!studyGroup || !selectedMapName) {
      activeMap = null;
      return;
    }
    const name = selectedMapName;
    const cached = mapCache.get(name);
    if (cached) {
      activeMap = cached;
      return;
    }
    const cls = studyGroup.maps.get(name);
    if (!cls) return;
    // Pass the pretty short label (e.g. "NAA_CRLB") to loadMapSeries so the
    // MetaboliteMap.label matches what the picker shows — NiiVue gets the
    // same short name as its layer label.
    const shortLabel = pickerLabels.get(name);
    const study = studyGroup;
    const centre = studyCentre;
    if (centre === undefined) return;
    let cancelled = false;
    span(
      "map overlay",
      () => loadMapSeries(cls, name, centre, shortLabel),
      () => cancelled,
    )
      .then((m) => {
        // Another study can hold a map of the same name.
        if (studyGroup !== study) return;
        mapCache.set(name, m);
        noteGeometry(m.label, m.geometry);
        if (selectedMapName === name) activeMap = m;
      })
      .catch((e: unknown) => {
        if (cancelled) return;
        mapLoadError = `Failed to load map ${name}: ${e instanceof Error ? e.message : String(e)}`;
        // The map still on screen is not the selected one.
        activeMap = null;
      });
    return () => {
      cancelled = true;
    };
  });

  function handleVoxelPick(picked: PickedVoxel) {
    mark("first pick");
    lastPick = picked;
    if (!roiShown) updateSpectrumPanel(picked);
  }

  /** Drag-select on the plot → pin the manual ppm window to the selection;
   *  double-click → clear it (back to FIT-WINDOW / auto). */
  function handlePpmSelect(r: [number, number] | null): void {
    if (!r) {
      ppmHiInput = null;
      ppmLoInput = null;
      return;
    }
    // 3 decimals keeps the inputs tidy while surviving second-level zooms
    // (at 0.01 ppm a narrow-window drag can round both ends to the same
    // value). If the drag is below even that resolution, keep the current
    // window instead of silently resetting the view.
    const hi = Math.round(r[0] * 1000) / 1000;
    const lo = Math.round(r[1] * 1000) / 1000;
    if (hi === lo) return;
    ppmHiInput = hi;
    ppmLoInput = lo;
  }

  // Re-read the spectra at the same voxel, or the ROI, when the checked series
  // or the B0 correction change.
  $effect(() => {
    checkedSeries;
    b0DisplayOn;
    fieldMap;
    refreshSpectrum();
  });

  /** The study's B0 map series (B0map_Hz), which the display correction needs. */
  const b0MapName = $derived(studyGroup ? ([...studyGroup.maps.keys()].find(isB0MapName) ?? null) : null);
  /** Without a B0 map, the series the field is calculated from. */
  const b0Reference = $derived(b0MapName ? null : (b0References[repetition] ?? null));
  /** Where the display correction takes the field from. */
  const b0Source = $derived(b0MapName ?? b0Reference?.name ?? null);

  // The field calculated from B0Reference belongs to one repetition, and needs
  // the pick grid, which loads after the spectra.
  $effect(() => {
    const ref = b0Reference;
    if (!b0DisplayOn || fieldMap || !ref || loading) return;
    let cancelled = false;
    fieldMapFromB0Reference(ref, spectraCubes.get("Spectra"), gridGeom, () => cancelled)
      .then((map) => {
        if (!cancelled) fieldMap = map;
      })
      .catch((e: unknown) => {
        if (cancelled) return;
        fieldMapError = `${ref.name} gives no field: ${e instanceof Error ? e.message : String(e)}`;
        b0DisplayOn = false;
      });
    return () => {
      cancelled = true;
    };
  });

  // Read the B0 map the first time the correction is switched on. A map that
  // cannot be read switches the option off again and says why.
  $effect(() => {
    const name = b0MapName;
    if (!b0DisplayOn || fieldMap || !name || !studyGroup || studyCentre === undefined) return;
    const files = studyGroup.maps.get(name);
    if (!files) return;
    let cancelled = false;
    (mapCache.get(name) ? Promise.resolve(mapCache.get(name)!) : loadMapSeries(files, name, studyCentre))
      .then(async (m) => {
        if (!cancelled) noteGeometry(m.label, m.geometry);
        return fieldMapFromNifti(await readNiftiBuffer(m.niftiFile), name);
      })
      .then((map) => {
        if (!cancelled) fieldMap = map;
      })
      .catch((e: unknown) => {
        if (cancelled) return;
        fieldMapError = `${name} could not be read: ${e instanceof Error ? e.message : String(e)}`;
        b0DisplayOn = false;
      });
    return () => {
      cancelled = true;
    };
  });

  const b0ToggleTitle = $derived(
    !b0Source
      ? "No B0 map (B0map_Hz) and no B0Reference in this study, so there is no field to correct the spectra with."
      : b0Unshiftable
        ? b0Unshiftable
        : b0Unrecorded
          ? "Nothing records whether the spectrum shown is B0-corrected already, so the correction is not offered."
          : !b0Shiftable
            ? "Nothing on screen to correct: the spectrum shown is B0-corrected already, or is a fit-window slice. " +
              "Check the raw spectra (no suppression) to correct them for display."
            : fieldMapError
              ? fieldMapError
              : "Shift each spectrum that is not B0-corrected yet (the scanner's raw Spectra) by its voxel's value in " +
                `${b0MapName ?? `the B0 calculated from ${b0Reference?.name}, also outside the brain`}, ` +
                "as the pipeline corrects its FIDs: exact, by frequency modulation of the FID. " +
                "Display only; series the pipeline already corrected are left as they are.",
  );

  // FIT-WINDOW starts on for every study, unless checkSpectralGrids found its
  // fitted series mis-scaled; a manual toggle sticks until the next study.
  $effect(() => {
    fitWindowOn = !gridWarning;
  });

  $effect(() => {
    const g = studyGroup;
    const ref = referenceSeries(catalog, checkedSeries);
    if (!g || spectraCubes.size === 0 || !ref) {
      provenance = null;
      return;
    }
    const { fitter, shown } = provenanceSeries(
      catalog,
      checkedSeries,
      isSpectraSource(shownMapSource) ? null : selectedMapName,
    );
    let stale = false;
    studyProvenance(g, ref.variant, fitter, shown)
      .then((rec) => {
        if (!stale) provenance = rec;
      })
      .catch((e: unknown) => console.warn("[provenance] failed:", e));
    return () => {
      stale = true;
    };
  });

  /** Where the plotted lines came from, for the Python export. */
  function exportProvenance(): SpectrumProvenance | undefined {
    const study = studyGroup;
    if (!study) return undefined;
    const rep = repKeys[repetition] ?? null;
    // No prototype: a series may be named like an inherited property.
    const files: Record<string, string[]> = Object.create(null);
    const notes: Record<string, string> = Object.create(null);
    for (const item of catalog) {
      const names = item.kind === "residual" && item.input ? [item.input, item.cube] : [item.cube];
      files[item.key] = names.flatMap((n) => seriesFilePaths(study, n, spectraCubes.get(n), rep));
      if (item.kind === "residual") notes[item.key] = "the fit subtracted from the spectrum it was fitted to";
      const fill = zeroFillRemoved ? names.map((n) => zeroFills.get(n)).find((f) => f) : undefined;
      if (fill) {
        const cut = `the first ${fill.measured} of ${fill.stored} FID points of the spectrum; the rest is zero-filling`;
        notes[item.key] = notes[item.key] ? `${notes[item.key]}; ${cut}` : cut;
      }
    }
    return {
      files,
      notes,
      // The imaginary view is the real part at a phase 90 degrees on.
      part: displayMode === "abs" ? "abs" : "real",
      phaseDeg: (phaseRad * 180) / Math.PI,
      b0Display: b0DisplayOn && fieldMap !== null,
      repetition: rep,
    };
  }

  /** Whether a series is B0-corrected already, from what its files record. */
  async function b0DecisionOf(c: SpectraCube) {
    // A receive channel was processed as the series it belongs to.
    const name = recordSeries(c.name, studyGroup ? [studyGroup.spectra, studyGroup.niftiMrs] : []);
    const first = studyGroup?.spectra.get(name)?.[0];
    // Part1 runs say so in Parameters.mat, which classify carried onto the files.
    if (first?.b0Corrected !== undefined) return { corrected: first.b0Corrected, basis: "record" as const };
    const listed = first?.output ?? studyGroup?.niftiMrs.get(name)?.[0]?.output;
    if (listed?.steps.length) {
      return { corrected: listed.steps.includes("b0_correction"), basis: "record" as const };
    }
    const mrs = studyGroup?.niftiMrs.get(name)?.[0]?.file;
    const [dicom, header] = await Promise.all([
      cachedDicomProvenance(first?.file),
      mrs ? readNiftiMrsHeader(mrs).catch(() => null) : null,
    ]);
    return seriesB0(name, dicom?.processingHistory, header?.processingApplied);
  }

  /** The cube the plot's ppm axis and the pick are taken from: that of the
   *  first checked spectrum, else of the first checked fitter series. */
  const referenceCube = $derived.by((): SpectraCube | null => {
    const ref = referenceSeries(catalog, checkedSeries);
    return (ref && spectraCubes.get(ref.cube)) ?? null;
  });

  /** "840 of 1024", the measured and stored points of the zero-filled spectra on
   *  screen; empty when none of them is, null when the study has none. */
  const zeroFillLengths = $derived.by((): string | null => {
    if (zeroFills.size === 0) return null;
    const drawn = catalog.filter((s) => checkedSeries.has(s.key)).map((s) => zeroFills.get(s.cube));
    return [...new Set(drawn.flatMap((f) => (f ? [`${f.measured} of ${f.stored}`] : [])))].join(", ");
  });

  /** The full spectra the display B0 correction would shift: the checked
   *  spectra and the full spectrum a checked residual is taken from. */
  const b0Targets = $derived.by((): SpectraCube[] => {
    const keys = new Set<string>();
    for (const s of catalog) {
      if (!checkedSeries.has(s.key)) continue;
      if (s.kind === "spectrum") keys.add(s.cube);
      else if (s.kind === "residual" && s.input && catalog.some((c) => c.kind === "spectrum" && c.key === s.input)) {
        keys.add(s.input);
      }
    }
    return [...keys].map((k) => spectraCubes.get(k)).filter((c): c is SpectraCube => c !== undefined);
  });

  // Keeps b0Shiftable (declared with the other B0 state) in step with the screen.
  $effect(() => {
    const targets = b0Targets;
    let alive = true;
    const reasons = targets.map(unshiftableReason);
    void Promise.all(targets.map(async (c, i) => (reasons[i] ? undefined : (await b0DecisionOf(c)).corrected))).then(
      (found) => {
        if (!alive) return;
        b0Shiftable = found.some((c) => c === false);
        b0Unrecorded = !b0Shiftable && found.some((c) => c === null);
        // A slice of the fit window is expected; any other refusal is worth naming.
        b0Unshiftable = b0Shiftable ? null : (reasons.find((r, i) => r && !isWindowSlice(targets[i])) ?? null);
        if (!b0Shiftable) b0DisplayOn = false;
      },
    );
    return () => {
      alive = false;
    };
  });

  /** The series the map side can show at one ppm: those with geometry to
   *  place them on the image and more than one spectral point. */
  const spectralChoices = $derived(
    catalog.filter((s) => {
      const c = spectraCubes.get(s.cube);
      return s.kind !== "residual" && !!c && c.shape[3] > 1 && cubeToWorldAffine(c, gridGeom) !== null;
    }),
  );

  /** The series the spectral-point image shows, while the map side's source is the spectra. */
  const spectralCube = $derived.by((): SpectraCube | null => {
    if (!isSpectraSource(shownMapSource) || !spectralCubeName) return null;
    return spectralChoices.some((s) => s.cube === spectralCubeName)
      ? (spectraCubes.get(spectralCubeName) ?? null)
      : null;
  });

  /** Spectral-point view: the canvas shows a series at one ppm in place of the map. */
  const spectralOn = $derived(spectralCube !== null);

  /** Voxel -> world geometry the spectral overlay is placed with: the one picks map through. */
  const spectralAffine = $derived(spectralCube ? cubeToWorldAffine(spectralCube, gridGeom) : null);

  /** The fitted map the masked spectral image takes its mask from. */
  const spectralMaskMap = $derived.by(() =>
    studyGroup ? maskMapOf([...studyGroup.maps.keys()], mapSourceInfo) : null,
  );

  const spectralMaskKey = $derived(
    spectralCube && spectralMaskMap ? `${spectralMaskMap.name}|${spectralCube.name}` : null,
  );

  // Read the mask when the masked image is asked for, once per mask map and cube.
  $effect(() => {
    const key = spectralMaskKey;
    const cube = spectralCube;
    const affine = spectralAffine;
    const m = spectralMaskMap;
    const g = studyGroup;
    if (shownMapSource !== SPECTRA_MASKED_SOURCE || !key || !cube || !affine || !m || !g || studyCentre === undefined)
      return;
    const done = untrack(() => spectralMask);
    if (done?.of === key && done.affine === affine) return;
    const files = g.maps.get(m.name);
    if (!files) return;
    let cancelled = false;
    const cached = mapCache.get(m.name);
    (cached ? Promise.resolve(cached) : loadMapSeries(files, m.name, studyCentre))
      .then(async (map) => {
        if (!cancelled) noteGeometry(map.label, map.geometry);
        const scalar = fieldMapFromNifti(await readNiftiBuffer(map.niftiFile), m.name);
        return maskFromMap(scalar, affine, [cube.shape[0], cube.shape[1], cube.shape[2]]);
      })
      .then((r) => {
        if (cancelled) return;
        if (r.inside === 0) {
          spectralError = `${m.label} covers none of the voxels of ${cube.name}, so it gives no mask.`;
          return;
        }
        spectralMask = { of: key, affine, ...r };
      })
      .catch((e: unknown) => {
        if (cancelled) return;
        spectralError = `The mask could not be read from ${m.label}: ${e instanceof Error ? e.message : String(e)}`;
      });
    return () => {
      cancelled = true;
    };
  });

  /** The spectral index the view shows, within the frames read. */
  const spectralFrame = $derived.by(() => {
    const v = spectralVolume;
    if (!v || spectralPpm === null) return null;
    return Math.min(v.frames[1] - 1, Math.max(v.frames[0], ppmToFrame(v.cube, spectralPpm)));
  });
  const spectralShownPpm = $derived(
    spectralVolume && spectralFrame !== null ? frameToPpm(spectralVolume.cube, spectralFrame) : null,
  );

  /** The spectral-point or band image on screen, saved as a NIfTI file on the spectral grid. */
  async function saveSpectralNifti(): Promise<void> {
    const o = spectralOverlay;
    const v = spectralVolume;
    if (!o) return;
    const frame = v && spectralFrame !== null ? spectralFrame - v.frames[0] : null;
    if (frame === null && !bandShown) return;
    const label = frame === null ? o.label : `${o.label} ${spectralShownPpm!.toFixed(3)} ppm`;
    try {
      const buf = await spectralNifti(o.niftiFile, frame, `VoxelSpectrum ${__APP_VERSION__}: ${label}`);
      downloadBlob(new Blob([buf], { type: "application/octet-stream" }), spectralExportName(label));
    } catch (e: unknown) {
      spectralError = `Saving the image failed: ${e instanceof Error ? e.message : String(e)}`;
    }
  }

  /** The image on top of the base image: the spectral frames while the source is the spectra. */
  const shownOverlay = $derived.by(() => (isSpectraSource(shownMapSource) ? spectralOverlay : mapOverlay));

  function setDisplayMode(m: SpectralComponent): void {
    displayMode = m;
    yZoom = null;
    if (m === "real") {
      phaseRad = 0;
    } else if (m === "imag") {
      phaseRad = Math.PI / 2;
    } else if (m === "abs") {
      stableAxis = false;
    }
  }

  function chooseMapSource(key: string): void {
    activeMapSource = key;
    // The plotted spectrum first, else the first series offered.
    if (isSpectraSource(key) && !spectralChoices.some((s) => s.cube === spectralCubeName)) {
      const ref = referenceCube?.name;
      spectralCubeName = spectralChoices.find((s) => s.cube === ref)?.cube ?? spectralChoices[0]?.cube ?? null;
    }
  }

  // Outside developer mode its controls are hidden, so each is put back to its
  // default and nothing hidden changes what is shown.
  function resetDevControls(): void {
    frameMode = "mrsi";
    setDisplayMode("abs");
    phaseRad = 0;
    showZeroLine = true;
    fitWindowOn = !gridWarning;
    matchPeaksOn = false;
    fieldMapError = null;
    b0DisplayOn = false;
    bandBaseline = false;
    bandLog = false;
    spectralAutoScale = true;
    plotDrag = "zoom";
    compareChosen = null;
  }
  let devWasOn: boolean | null = null;
  $effect(() => {
    const on = devMode;
    if (!on && devWasOn !== false) untrack(resetDevControls);
    devWasOn = on;
  });

  // When the spectral-point view starts, the map's window is kept for its
  // return, and the image starts as magnitude; the plot shows the same, and
  // REAL / IMAG switch both.
  let spectralWasOn = false;
  $effect(() => {
    const on = spectralOn;
    if (on && !spectralWasOn) {
      untrack(() => {
        keepWindowOfMap = activeMap && mapDataRange ? activeMap.name : null;
        spectralError = null;
        setDisplayMode("abs");
      });
    }
    spectralWasOn = on;
  });

  /** Show the frame nearest to `ppm`. */
  function pickSpectralPpm(at: number): void {
    const cube = spectralVolume?.cube ?? spectralCube;
    if (!cube) return;
    spectralPpm = frameToPpm(cube, ppmToFrame(cube, at));
    spectralBand = null;
  }

  /** Take the ppm typed into the readout; an entry that is not a number puts the shown one back. */
  function commitPpmInput(input: HTMLInputElement): void {
    const at = parseFloat(input.value.replace(",", "."));
    if (Number.isFinite(at)) pickSpectralPpm(at);
    if (spectralShownPpm !== null) input.value = spectralShownPpm.toFixed(3);
  }

  /** Arrow up / down in the readout step one point to higher / lower ppm. */
  function stepPpmInput(e: KeyboardEvent): void {
    const input = e.currentTarget as HTMLInputElement;
    if (e.key === "Enter") {
      commitPpmInput(input);
      return;
    }
    if (e.key !== "ArrowUp" && e.key !== "ArrowDown") return;
    const cube = spectralVolume?.cube;
    if (!cube || spectralFrame === null) return;
    e.preventDefault();
    const T = cube.shape[3];
    const up = e.key === "ArrowUp";
    const next = [spectralFrame - 1, spectralFrame + 1].find(
      (f) => f >= 0 && f < T && frameToPpm(cube, f) > frameToPpm(cube, spectralFrame) === up,
    );
    if (next !== undefined) pickSpectralPpm(frameToPpm(cube, next));
  }

  // The band fields follow the band, however it was chosen.
  $effect(() => {
    const b = spectralBand;
    bandHiInput = b ? Math.round(b[0] * 100) / 100 : null;
    bandLoInput = b ? Math.round(b[1] * 100) / 100 : null;
  });

  /** Take the band from its fields; two empty fields go back to one point. */
  function applyBandInputs(): void {
    const hi = bandHiInput;
    const lo = bandLoInput;
    if (typeof hi === "number" && typeof lo === "number" && Number.isFinite(hi) && Number.isFinite(lo) && hi !== lo) {
      spectralBand = [Math.max(hi, lo), Math.min(hi, lo)];
    } else if (hi == null && lo == null) spectralBand = null;
  }

  function stepSpectralPpm(side: "left" | "right"): void {
    const v = spectralVolume;
    if (v && spectralFrame !== null) spectralPpm = frameToPpm(v.cube, stepFrame(v.cube, v.frames, spectralFrame, side));
  }

  let spectralRead = 0;

  // Read the cube when the view is switched on, and again when the series or the
  // component it shows changes. Shortly delayed, so turning the phase dial reads
  // once it rests. Switching off drops the volume; NiiVue frees its copy when the
  // map replaces it.
  $effect(() => {
    const cube = spectralCube;
    const affine = spectralAffine;
    const component = displayMode;
    const phase = component === "abs" ? 0 : phaseRad;
    // Null while the mask of the masked image is still read.
    const mask =
      shownMapSource !== SPECTRA_MASKED_SOURCE
        ? undefined
        : spectralMask && spectralMask.of === spectralMaskKey && spectralMask.affine === affine
          ? spectralMask.mask
          : null;
    const band = spectralBand;
    const baseline = bandBaseline;
    const log = bandLog;
    // The band follows B0 per voxel while the display correction is on.
    const field = band && b0DisplayOn ? fieldMap : null;
    const read = ++spectralRead;
    if (!spectralOn || !cube || !affine || mask === null) {
      spectralVolume = null;
      spectralOverlay = null;
      spectralProgress = null;
      spectralDataRange = null;
      bandShown = null;
      return;
    }
    const timer = setTimeout(
      () =>
        void (band
          ? readBandMap(read, cube, affine, component, phase, mask, { band, baseline, log, field })
          : readSpectralVolume(read, cube, affine, component, phase, mask)),
      150,
    );
    return () => clearTimeout(timer);
  });

  async function readSpectralVolume(
    read: number,
    cube: SpectraCube,
    affine: Float64Array,
    component: SpectralComponent,
    phase: number,
    mask: Uint8Array | undefined,
  ): Promise<void> {
    let at = spectralPpm;
    if (at === null) {
      at = startPpm(cube, voxelTraces, ppm, effectivePpmRange);
      spectralPpm = frameToPpm(cube, ppmToFrame(cube, at));
    }
    const frames = pointFrames(cube, at, effectivePpmRange);
    spectralError = null;
    spectralProgress = 0;
    try {
      const image = await readPointImage(cube, {
        affine,
        frames,
        component,
        phase,
        mask,
        onProgress: (f) => {
          if (read === spectralRead) spectralProgress = f;
        },
        cancelled: () => read !== spectralRead,
      });
      if (read !== spectralRead) return;
      spectralVolume = image.volume;
      bandShown = null;
      spectralOverlay = { name: `spectral:${read}`, label: image.label, niftiFile: image.volume.file };
    } catch (e: unknown) {
      if (e instanceof SpectralVolumeCancelled || read !== spectralRead) return;
      spectralError = `Reading ${cube.name} for the spectral-point view failed: ${e instanceof Error ? e.message : String(e)}`;
    } finally {
      if (read === spectralRead) spectralProgress = null;
    }
  }

  async function readBandMap(
    read: number,
    cube: SpectraCube,
    affine: Float64Array,
    component: SpectralComponent,
    phase: number,
    mask: Uint8Array | undefined,
    opts: { band: PpmBand; baseline: boolean; log: boolean; field: FieldMap | null },
  ): Promise<void> {
    spectralError = null;
    spectralProgress = 0;
    try {
      let shift: { offsetPpm?: Float32Array; notes: string[] } = { notes: [] };
      if (opts.field) {
        const { corrected } = await b0DecisionOf(cube);
        if (read !== spectralRead) return;
        shift = bandShift(cube, corrected, gridGeom, opts.field);
      }
      const image = await readBandImage(cube, {
        affine,
        band: opts.band,
        component,
        phase,
        baseline: opts.baseline,
        log: opts.log,
        mask,
        shift,
        onProgress: (f) => {
          if (read === spectralRead) spectralProgress = f;
        },
        cancelled: () => read !== spectralRead,
      });
      if (read !== spectralRead) return;
      spectralVolume = null;
      bandShown = { band: opts.band, log: opts.log, note: image.note };
      spectralOverlay = { name: `spectral:${read}`, label: image.label, niftiFile: image.file };
    } catch (e: unknown) {
      if (e instanceof SpectralVolumeCancelled || read !== spectralRead) return;
      spectralError = `Reading ${cube.name} for the band image failed: ${e instanceof Error ? e.message : String(e)}`;
    } finally {
      if (read === spectralRead) spectralProgress = null;
    }
  }

  /** Which part of the spectral axis the view holds, when not all of it. */
  const spectralCropNote = $derived.by(() => {
    const v = spectralVolume;
    if (!v) return null;
    const T = v.cube.shape[3];
    if (v.frames[0] === 0 && v.frames[1] === T) return null;
    const a = frameToPpm(v.cube, v.frames[0]);
    const b = frameToPpm(v.cube, v.frames[1] - 1);
    const mb = Math.round(spectralVolumeBytes(v.cube, T) / 1024 ** 2);
    return (
      `Holds ${Math.max(a, b).toFixed(2)} to ${Math.min(a, b).toFixed(2)} ppm ` +
      `(${v.frames[1] - v.frames[0]} of ${T} points): all of them would take ${mb} MB. ` +
      `Choose (none) and the series again to hold the range the plot shows then.`
    );
  });

  /** The MRSI grid the image is cut along: the spectra's, or for a study of
   *  maps alone the grid of the map on screen. */
  const mrsiGrid = $derived.by((): Grid | null => {
    const c = referenceCube ?? spectraCubes.get(catalog[0]?.cube ?? "");
    const affine = c ? cubeToWorldAffine(c, gridGeom) : null;
    if (c && affine) return { affine, dims: [c.shape[0], c.shape[1], c.shape[2]] };
    return spectraCubes.size === 0 ? mapGrid : null;
  });

  /** The metabolite map on screen: the overlay, else a map serving as the base image. */
  const mapOnScreen = $derived.by((): { label: string; niftiFile: File } | null => {
    if (!isSpectraSource(shownMapSource) && activeMap) return activeMap;
    const base = selectedAnatomicalName;
    if (!base || !anatomical || studyGroup?.anatomicals.has(base) || !studyGroup?.maps.has(base)) return null;
    // A repetition's image is named "<series> #<folder>".
    if (anatomical.name !== base && !anatomical.name.startsWith(`${base} #`)) return null;
    return { label: anatomicalLabel(base), niftiFile: anatomical.niftiFile };
  });

  // The map on screen should sit where the spectra are picked; warn when it plainly does not.
  let mapAgreement = $state<string | null>(null);
  $effect(() => {
    const m = mapOnScreen;
    const grid = spectraCubes.size > 0 ? mrsiGrid : null;
    const spectraName = (referenceCube ?? spectraCubes.get(catalog[0]?.cube ?? ""))?.name ?? "the spectra";
    // The last warning stays until the new check answers, so it does not blink off and on.
    if (!m || !grid) {
      mapAgreement = null;
      return;
    }
    let cancelled = false;
    (async () => {
      const head = await readNiftiHeadBuffer(m.niftiFile);
      const mg = { affine: drawnAffine(head), dims: spatialDims(parseNifti1Header(head)) };
      // Values only for a map on another matrix, whose coverage is then counted.
      const data = sameMatrix(grid.dims, mg.dims)
        ? null
        : firstScalarVolume(await readNiftiBuffer(m.niftiFile), m.label).data;
      return mapAgreementWarning(spectraName, grid, m.label, mg, data);
    })()
      .then((w) => {
        if (!cancelled) mapAgreement = w;
      })
      .catch((e: unknown) => {
        if (!cancelled) mapAgreement = null;
        console.warn(`[geometry] ${m.label} not checked against the spectra:`, e);
      });
    return () => {
      cancelled = true;
    };
  });

  $effect(() => {
    const m = activeMap;
    if (spectraCubes.size > 0 || !m) {
      mapGrid = null;
      return;
    }
    let cancelled = false;
    readNiftiHeadBuffer(m.niftiFile)
      .then((buf) => {
        const h = parseNifti1Header(buf);
        if (!cancelled) mapGrid = { affine: h.affine, dims: spatialDims(h) };
      })
      .catch(() => {
        if (!cancelled) mapGrid = null;
      });
    return () => {
      cancelled = true;
    };
  });

  const frameKey = (base: AnatomicalVolume, grid: Grid) =>
    `${base.name}|${repCount > 1}|${grid.dims.join("x")}|${Array.from(grid.affine, (v) => v.toFixed(4)).join(",")}`;

  /** The frame key whose reslice is wanted, and a count that keeps each framed
   *  image's name, which BrainView reloads on, its own. */
  let wantedFrame: string | null = null;
  let framesMade = 0;

  // Reslice the base image onto the MRSI axes when either changes. A reslice
  // under way for the same base and grid is left to finish; one for another is
  // dropped once its file is read.
  $effect(() => {
    const base = anatomical;
    const grid = mrsiGrid;
    if (!mrsiFrameOn || !base || !grid) {
      wantedFrame = null;
      framing = false;
      frameError = null;
      return;
    }
    const key = frameKey(base, grid);
    const done = untrack(() => framedBase);
    if (done?.of === key) {
      // Back to a frame that is made: drop any other reslice under way, which
      // would replace it when it ends.
      wantedFrame = null;
      framing = false;
      frameError = done.error ?? null;
      return;
    }
    if (wantedFrame === key) return;
    wantedFrame = key;
    framing = true;
    frameError = null;
    // The volumes of a 4D base image are its repetitions in a dynamic study.
    resliceToMrsiFrame(base.niftiFile, grid, base.name, () => wantedFrame === key, repCount > 1)
      .then((file) => {
        if (wantedFrame !== key) return;
        const volume = file ? { name: `${base.name} (MRSI frame ${++framesMade})`, niftiFile: file } : null;
        framedBase = { of: key, volume };
      })
      .catch((e: unknown) => {
        if (wantedFrame !== key || e instanceof ResliceCancelled) return;
        frameError = `${base.name} could not be aligned with the MRSI grid and is shown on its own axes: ${e instanceof Error ? e.message : String(e)}`;
        framedBase = { of: key, volume: null, error: frameError };
      })
      .finally(() => {
        if (wantedFrame === key) {
          wantedFrame = null;
          framing = false;
        }
      });
  });

  /** World to screen in the "unrotated" frame: the MRSI grid straightened. */
  const unrotated = $derived(mrsiGrid ? unrotation(mrsiGrid) : null);
  const displayTransform = $derived(frameMode === "unrotated" ? unrotated : null);

  /** The base image on screen: resliced onto the MRSI axes once that is ready. */
  const shownBase = $derived.by((): AnatomicalVolume | null => {
    const base = anatomical;
    const grid = mrsiGrid;
    if (!mrsiFrameOn || !base || !grid) return base;
    const f = framedBase;
    return f && f.of === frameKey(base, grid) && f.volume ? f.volume : base;
  });
  /** A map as the base image carries a scale worth a colour bar; an anatomical image does not. */
  const baseColorbar = $derived(!!anatomical && anatomical.niftiFile === baseMapFile);

  /** Spectra read voxel by voxel from their files (scanner DICOMs); slow over a network share. */
  const cubesOnDisk = $derived(
    [...new Set([...storedReps.values()].flat())].filter(
      (c) => c !== undefined && !c.file.name.endsWith(".f32"),
    ) as SpectraCube[],
  );
  const onDiskBytes = $derived(
    cubesOnDisk.reduce((n, c) => n + (c.files ? c.files.reduce((m, f) => m + f.size, 0) : c.file.size), 0),
  );
  let preloading = $state(false);
  /** The study's spectra were read into memory; the button then stays, done. */
  let preloaded = $state(false);

  /** Read the spectra files into memory, so voxel picks no longer go back to disk. */
  async function preloadSpectra(): Promise<void> {
    const gb = onDiskBytes / 1024 ** 3;
    if (gb > 2 && !confirm(`Load ${sizeLabel(onDiskBytes)} of spectra into memory?`)) return;
    preloading = true;
    try {
      // Named .f32 like the cubes the NIfTI loaders build in memory.
      const inMemory = async (f: File) => new File([await f.arrayBuffer()], `${f.name}.f32`);
      const toMemory = async (c: SpectraCube): Promise<SpectraCube> =>
        c.file.name.endsWith(".f32")
          ? c
          : {
              ...c,
              sources: c.sources ?? c.files ?? [c.file],
              file: await inMemory(c.file),
              files: c.files ? await Promise.all(c.files.map(inMemory)) : undefined,
            };
      // A series without repetitions holds one cube at every repetition.
      const done = new Map<SpectraCube, Promise<SpectraCube>>();
      const once = (c: SpectraCube) => done.get(c) ?? done.set(c, toMemory(c)).get(c)!;
      const next = new Map<string, (SpectraCube | undefined)[]>();
      for (const [key, reps] of storedReps) next.set(key, await Promise.all(reps.map((c) => c && once(c))));
      storedReps = next;
      spectraCubes = atRepetition(seriesReps, repetition);
      voxelCache.clear();
      preloaded = true;
    } catch (e: unknown) {
      error = `Loading the spectra into memory failed: ${e instanceof Error ? e.message : String(e)}`;
    } finally {
      preloading = false;
    }
  }

  function clearSpectrumPanel(): void {
    ppm = null;
    voxelTraces = [];
    b0Status = null;
    timeCourse = null;
  }

  // Another repetition has another B0Reference.
  $effect(() => {
    const k = repetition;
    untrack(() => {
      if (!b0MapName) {
        fieldMap = null;
        fieldMapError = null;
        if (b0DisplayOn && !b0References[k]) {
          fieldMapError = "this repetition has no B0Reference.";
          b0DisplayOn = false;
        }
      }
    });
  });

  // The repetition on screen shows its cubes, with or without their zero-filling,
  // and the pick is read from them.
  $effect(() => {
    const next = atRepetition(seriesReps, repetition);
    untrack(() => {
      if (next.size === spectraCubes.size && [...next].every(([n, c]) => spectraCubes.get(n) === c)) return;
      spectraCubes = next;
      refreshSpectrum();
    });
  });

  /** The spectrum panel again: the ROI's mean when it is shown, else the crosshair voxel. */
  function refreshSpectrum(): void {
    if (roiShown) void updateRoiSpectrum(roiCut?.kept ?? roiRegion!.members, roiCut ? fmtPass(roiCut) : undefined);
    else if (lastPick) void updateSpectrumPanel(lastPick);
    else {
      // Nothing to show: end a region read under way and empty what it left.
      pickToken++;
      roiProgress = null;
      voxelNotes = [];
      clearSpectrumPanel();
    }
  }

  function pickState() {
    return {
      catalog,
      checked: checkedSeries,
      cubes: () => spectraCubes,
      geometry: () => gridGeom,
      misScaled: () => !!gridWarning,
      b0Cubes: () => (b0DisplayOn && fieldMap ? b0Targets : []),
      fieldMap: () => fieldMap,
      nucleus: () => nucleus,
      seriesReps: () => seriesReps,
    };
  }

  /** Fill the panel with the mean spectrum of ROI voxels `voxels`, `note` saying
   *  how they were chosen. A pick, another study or a cancel (each a new
   *  pickToken) ends the read. */
  async function updateRoiSpectrum(voxels: Vec3[], note?: string): Promise<void> {
    const myToken = ++pickToken;
    const current = () => myToken === pickToken;
    cubeVoxel = null;
    timeCourse = null;
    try {
      // Past the voxel cache, which the region would flush.
      await readRoi(
        voxels,
        pickState(),
        { voxel: voxelSpectrum, windowScale: windowScaleOf, b0Decision: b0DecisionOf },
        {
          notes: (notes) => (voxelNotes = notes),
          clear: clearSpectrumPanel,
          b0Status: (status) => (b0Status = status),
          traces: (axis, traces) => {
            ppm = axis;
            voxelTraces = traces;
          },
          activeRange: (range) => (activePpmRange = range),
          progress: (done, total) => (roiProgress = done < total ? [done, total] : null),
        },
        current,
        note,
      );
      if (current() && voxels.length === 0) voxelNotes = ["No voxel of the ROI passes the QC thresholds."];
    } finally {
      if (current()) roiProgress = null;
    }
  }

  /** A NIfTI file dropped on the image is taken as the ROI. */
  function onRoiDrop(e: DragEvent): void {
    e.preventDefault();
    const file = e.dataTransfer?.files[0];
    if (!file || !studyGroup) return;
    if (/\.nii(\.gz)?$/i.test(file.name)) void roiControls?.load(file);
    else error = `Drop a NIfTI mask (.nii or .nii.gz) on the image to use it as the ROI; ${file.name} is not one.`;
  }

  function cancelRoi(): void {
    pickToken++;
    roiProgress = null;
    roiAverage = false;
  }

  async function updateSpectrumPanel(picked: PickedVoxel): Promise<void> {
    const myToken = ++pickToken;
    roiProgress = null;
    await readPick(
      picked,
      pickState(),
      { voxel: getVoxel, windowScale: windowScaleOf, b0Decision: b0DecisionOf },
      {
        notes: (notes) => (voxelNotes = notes),
        voxel: (index) => (cubeVoxel = index ? { x: index[0], y: index[1], z: index[2] } : null),
        clear: clearSpectrumPanel,
        b0Status: (status) => (b0Status = status),
        traces: (axis, traces) => {
          ppm = axis;
          voxelTraces = traces;
          mark("first spectrum shown");
        },
        timeCourse: (course) => (timeCourse = course),
        activeRange: (range) => (activePpmRange = range),
      },
      () => myToken === pickToken,
    );
  }

  /** The map side's sources, and the source of each map. */
  const mapSourceInfo = $derived(studyMapSources(studyGroup?.maps ?? new Map(), FITTER_LABELS));

  /** The Source choices: the maps' sources, then the spectra. */
  const sourceChoices = $derived(mapSourceChoices(mapSourceInfo, spectralChoices.length > 0, spectralMaskMap !== null));

  /** The source the map picker offers: the chosen one, else the first. */
  const shownMapSource = $derived(shownSource(sourceChoices, activeMapSource));

  /** The volume of the map on screen that is shown: a 4D base image shows the repetition. */
  const mapOnScreenFrame = $derived(!isSpectraSource(shownMapSource) && activeMap ? 0 : repetition);

  /** The spectral-point or band image on screen: its file and the volume of it shown. */
  const spectralOnScreen = $derived.by((): { label: string; niftiFile: File; frame: number } | null => {
    const o = spectralOverlay;
    if (!spectralOn || !o) return null;
    if (bandShown) return { label: o.label, niftiFile: o.niftiFile, frame: 0 };
    const v = spectralVolume;
    if (!v || spectralFrame === null || spectralShownPpm === null) return null;
    const label = `${o.label} ${spectralShownPpm.toFixed(3)} ppm`;
    return { label, niftiFile: o.niftiFile, frame: spectralFrame - v.frames[0] };
  });

  /** The image on screen as values, while the ROI statistics or the profile need it: the
   *  spectral image while the source is the spectra, else the map on screen. */
  let mapOnScreenField = $state.raw<FieldMap | null>(null);
  const mapFieldWanted = $derived(roiRegion !== null || profileAxis !== null);
  let mapOnScreenFieldFile: File | null = null;
  $effect(() => {
    const m = mapOnScreen;
    const frame = mapOnScreenFrame;
    const s = spectralOnScreen;
    const file = s?.niftiFile ?? m?.niftiFile ?? null;
    // Another ppm of the same spectral image keeps the last values up until its own are read.
    if (!s || file !== mapOnScreenFieldFile || !mapFieldWanted) mapOnScreenField = null;
    mapOnScreenFieldFile = file;
    if (!mapFieldWanted || !file) return;
    let cancelled = false;
    (s ? shownMapFrame(s.niftiFile, s.label, s.frame) : shownMapVolume(m!.niftiFile, m!.label, frame))
      .then((field) => {
        if (!cancelled) mapOnScreenField = field;
      })
      .catch((e: unknown) => console.warn(`[map] ${(s ?? m)!.label} not read for the ROI or profile:`, e));
    return () => {
      cancelled = true;
    };
  });

  /** Maps of the shown source and the measured maps, with short labels. */
  const pickerEntries = $derived(
    studyGroup ? mapPickerEntries([...studyGroup.maps.keys()], mapSourceInfo.sourceOf, shownMapSource) : [],
  );

  const pickerNames = $derived(pickerEntries.map((e) => e.name));

  /** The quality table of the picked voxel: the maps of the overlay's source, or
   *  the voxel's LCModel table in a study of .coord files. */
  let qcOpen = $state(false);
  const qcSourceShown = $derived(qcSource(shownMapSource, mapSourceInfo.sources));
  const qcMaps = $derived(
    qcMapSet(
      studyGroup && qcSourceShown
        ? mapPickerEntries([...studyGroup.maps.keys()], mapSourceInfo.sourceOf, qcSourceShown.key)
        : [],
    ),
  );
  const qcRead = $derived.by(() => {
    const g = studyGroup;
    const centre = studyCentre;
    if (!g || centre === undefined) return null;
    return cachedReader(async (name) => {
      const files = g.maps.get(name);
      if (!files) throw new Error("not in this study");
      const m = mapCache.get(name) ?? (await loadMapSeries(files, name, centre));
      return {
        field: fieldMapFromNifti(await readNiftiBuffer(m.niftiFile), name),
        source: m.source,
        unit: m.unit,
        byFolder: files[0]?.mapFolder !== undefined,
      };
    });
  });
  const qcLcmodel = $derived(
    lcmodelLoad ? (lastPick ? lcmodelPickQuality(lcmodelLoad, gridGeom, lastPick) : null) : undefined,
  );
  const qcAvailable = $derived(lcmodelLoad !== null || hasQcMaps(qcMaps));

  /** Quality thresholds on the map overlay, per study, and the map they cut. */
  let qcThresholds = $state(defaultQcThresholds());
  const qcThresholdsOn = $derived(QC_CRITERIA.some((c) => qcThresholds[c].on));
  let qcCutOverlay = $state.raw<CutOverlay | null>(null);
  // The parent's own check: the controls are gone once the last threshold is off.
  const qcCutShown = $derived(
    qcThresholdsOn && qcCutOverlay && activeMap && qcCutOverlay.of === activeMap.name ? qcCutOverlay : null,
  );
  /** The cut of the map on screen; the ROI and the profile then take only the voxels it keeps. */
  const screenCut = $derived(isSpectraSource(shownMapSource) ? null : qcCutShown);
  const mapOnScreenKept = $derived(
    mapOnScreenField && screenCut ? (keptField(mapOnScreenField, screenCut.cut) ?? mapOnScreenField) : mapOnScreenField,
  );
  /** The crosshair voxel on the spectra grid, and the profile through it. */
  const profileThrough = $derived.by((): Vec3 | null => {
    const g = mrsiGrid;
    const inv = g ? invertAffine4(g.affine) : null;
    return g && inv && lastPick ? gridVoxelAt(g, inv, lastPick.mm) : null;
  });
  const profileData = $derived(
    profileAxis !== null && mrsiGrid && mapOnScreenKept
      ? profileOf(mapOnScreenKept, mrsiGrid, {
          axis: profileAxis,
          spread: profileSpread,
          through: profileThrough,
          members: roiRegion?.members ?? null,
          fittedOnly: profileFittedOnly,
        })
      : null,
  );
  /** The profile's voxels tinted on the brain: one empty volume per grid, filled in place. */
  const profileOn = $derived(profileAxis !== null);
  const profileBandFile = $derived.by(() => {
    const g = mrsiGrid;
    if (!g || !profileOn) return null;
    const empty = new Uint8Array(g.dims[0] * g.dims[1] * g.dims[2]);
    return {
      name: `profile ${g.dims.join("x")} ${Array.from(g.affine, (v) => v.toFixed(4)).join(",")}`,
      niftiFile: regionNiftiFile(g, empty, "profile"),
      empty,
    };
  });
  const profileBand = $derived(
    profileBandFile
      ? {
          name: profileBandFile.name,
          niftiFile: profileBandFile.niftiFile,
          // The slice and the ROI take the voxels the map and the ROI outline show already.
          data: profileData
            ? profileVoxels(profileData, mrsiGrid!, profileHover, profileSpread === "slice" || profileSpread === "roi")
            : profileBandFile.empty,
        }
      : null,
  );

  /** Move the crosshair to a voxel that point `index` of the profile takes. */
  function pickProfilePoint(index: number): void {
    const g = mrsiGrid;
    const p = profileData;
    const v = g && p ? profilePointVoxel(p, g, index, profileThrough) : null;
    if (v) brainView?.moveCrosshair(applyAffine(g!.affine, v));
  }

  /** The ROI voxels the cut keeps, the same set while the cut keeps the same voxels. */
  let roiCutLast: { kept: Vec3[]; withData: number } | null = null;
  const roiCut = $derived.by(() => {
    const r = roiRegion;
    const c = screenCut;
    const g = mrsiGrid;
    if (!r || !c || !g) return (roiCutLast = null);
    const next = cutMembers(r.members, g.affine, c);
    const same =
      roiCutLast?.withData === next.withData &&
      roiCutLast.kept.length === next.kept.length &&
      roiCutLast.kept.every((v, i) => v === next.kept[i]);
    return same ? roiCutLast : (roiCutLast = next);
  });
  /** The ROI the QC table summarises in the ROI mode, and the limits that cut it. */
  const qcRoi = $derived.by(() => {
    const g = mrsiGrid;
    if (!roiShown || !g) return null;
    const members = roiRegion!.members;
    const load = lcmodelLoad;
    return {
      mm: members.map((v) => applyAffine(g.affine, v)),
      lcmodel: load ? members.map((v) => lcmodelVoxelQuality(load, v)) : undefined,
    };
  });
  // Only the limits whose controls are on screen, as for the overlay.
  const qcLimits = $derived.by(() => {
    if (isSpectraSource(shownMapSource) || !activeMap || !qcRead) return [];
    const shown = criterionMaps(qcMaps, activeMap.name);
    return activeLimits(qcThresholds).filter((l) => shown[l.criterion] !== undefined);
  });
  /** The map overlay: the selected map, cut where the thresholds hide voxels. */
  const mapOverlay = $derived(
    activeMap && qcCutShown ? { ...activeMap, name: qcCutShown.name, niftiFile: qcCutShown.niftiFile } : activeMap,
  );
  $effect(() => {
    const name = mapOverlay?.name ?? null;
    if (name !== null && name !== mapOverlayNow) {
      mapOverlayBefore = mapOverlayNow;
      mapOverlayNow = name;
    }
  });
  const pickerLabels = $derived(new Map(pickerEntries.map((e) => [e.name, e.label])));

  /** Last short label the user actively chose. Lets us preserve the picker
   *  selection across source switches when the same metabolite exists in
   *  both, e.g. "NAA" stays "NAA" when going PHIVE → SpatialRegu. */
  let lastChosenLabel: string | null = null;

  $effect(() => {
    if (!selectedMapName) return;
    const lbl = pickerLabels.get(selectedMapName);
    if (lbl) lastChosenLabel = lbl;
  });

  $effect(() => {
    // When the available entries change (source switch, or first load),
    // re-bind to the same label if possible; otherwise clear. The spectra
    // sources leave the map chosen for the return.
    const entries = pickerEntries;
    if (!lastChosenLabel || isSpectraSource(shownMapSource)) return;
    if (selectedMapName && pickerLabels.get(selectedMapName) === lastChosenLabel) return;
    const match = entryForLabel(entries, lastChosenLabel);
    selectedMapName = match ? match.name : null;
  });

  /** The source the second image view compares with, as chosen; null shows one view. */
  let compareChosen = $state<string | null>(null);
  let lastCompared: string | null = null;
  function chooseCompare(key: string | null): void {
    compareChosen = key;
    if (key) lastCompared = key;
  }
  const compareOptions = $derived(compareChoices(mapSourceInfo.sources, shownMapSource));
  const compareSource = $derived(compareSourceOf(compareOptions, compareChosen));
  const comparePair = $derived.by((): ComparedMap | null => {
    if (!compareSource || !studyGroup) return null;
    if (studyCentre === undefined) return { name: null, reason: "Reading the study..." };
    const label = selectedMapName ? (pickerLabels.get(selectedMapName) ?? null) : null;
    return comparedMap([...studyGroup.maps.keys()], mapSourceInfo.sourceOf, selectedMapName, label, compareSource);
  });

  function loadStudyMap(name: string, label: string): Promise<MetaboliteMap> {
    const cached = mapCache.get(name);
    const files = studyGroup?.maps.get(name);
    if (cached) return Promise.resolve(cached);
    if (!files || studyCentre === undefined) return Promise.reject(new Error("not in the study on screen"));
    const study = studyGroup;
    return loadMapSeries(files, name, studyCentre, label).then((m) => {
      if (studyGroup === study) {
        mapCache.set(name, m);
        noteGeometry(m.label, m.geometry);
      }
      return m;
    });
  }

  /** The window statistics of the selected map and of the map compared with it. */
  let mainStats = $state<(WindowStats & { name: string }) | null>(null);
  let compareStats = $state<(WindowStats & { name: string }) | null>(null);
  let compareWindow: CompareWindowState = NO_SHARED_WINDOW;
  // Compared maps open with one window, so a colour means one value in both;
  // the window set before comes back when the comparison ends.
  $effect(() => {
    const a = mainStats;
    const b = compareStats && compareStats.name === comparePair?.name ? compareStats : null;
    const study = studyGroup;
    if (!a || a.name !== activeMap?.name) return;
    untrack(() => {
      const current = mapDataRange &&
        mapAutoWindow && { range: mapDataRange, auto: mapAutoWindow, window: [mapWinLo, mapWinHi] as [number, number] };
      const step = compareWindowStep(
        compareWindow,
        study,
        a,
        b,
        current ?? { range: a.range, auto: a.auto, window: a.auto },
      );
      compareWindow = step.state;
      if (!step.window) return;
      mapDataRange = step.window.range;
      mapAutoWindow = step.window.auto;
      [mapWinLo, mapWinHi] = step.window.window;
    });
  });

  /** What the intake is busy with or just did: a line that comes and goes. */
  const intakeStatus = $derived(
    loading
      ? "Loading…"
      : mrsiFrameOn && framing
        ? `Aligning ${anatomical?.name ?? "the base image"} with the MRSI grid...`
        : addNote
          ? `✓ ${addNote}`
          : null,
  );
</script>

<svelte:window onkeydown={onViewKey} />

<VersionBadge />

<main>
  <AppHeader {studies} bind:selected={selectedStudyIndex} dragDrop={DRAG_DROP_ENABLED} />

  <div class="intake-row">
    <div class="intake-left">
      <!-- svelte-ignore a11y_no_static_element_interactions -->
      <section
        class="dropzone"
        class:dragover={dragOver}
        ondragenter={onDragOver}
        ondragover={onDragOver}
        ondragleave={onDragLeave}
        ondrop={onDrop}
      >
        <div class="dropzone-main">
          <label class="file-btn">
            <input type="file" webkitdirectory multiple onclick={notePickerClick} onchange={onPick} />
            <span>Choose a study folder…</span>
          </label>
          <label class="file-btn add" title="Choose single files instead of a folder (several at once).">
            <input type="file" multiple onchange={onPick} />
            <span>Files…</span>
          </label>
          {#if studyGroup}
            <button
              type="button"
              class="file-btn add"
              onclick={() => addInput?.click()}
              title="Add another folder (DICOM and/or NIfTI) to the loaded study."
            >
              + Add to study…
            </button>
            <input
              class="hidden-input"
              bind:this={addInput}
              type="file"
              webkitdirectory
              multiple
              onclick={notePickerClick}
              onchange={onAddPick}
            />
            <label class="file-btn add" title="Add single files to the loaded study (several at once).">
              <input type="file" multiple onchange={onAddPick} />
              <span>+ Files…</span>
            </label>
          {/if}
          <!-- Passing states share the buttons' line, so they move nothing below. -->
          <span class="status" title={intakeStatus ?? undefined}>{intakeStatus ?? ""}</span>
        </div>
        {#if DRAG_DROP_ENABLED}
          <p class="hint">
            {#if studyGroup}
              Or drag folders or files here: drop on the <b>left</b> to replace, the
              <b>right</b> to add.
            {:else}
              …or drag a study folder, or several of its folders and files, anywhere in this box.
            {/if}
          </p>
        {/if}
        {#if folderName}
          <p class="folder">📁 <code>{folderName}</code></p>
        {/if}
        {#each missing as line}<p class="info">{line}</p>{/each}
        {#if error}<p class="err">⚠ {error}</p>{/if}
        {#if baseLoadError}<p class="err">⚠ {baseLoadError}</p>{/if}
        {#if mapLoadError}<p class="err">⚠ {mapLoadError}</p>{/if}
        {#if displayError}<p class="err">⚠ {displayError}</p>{/if}
        {#if frameError}<p class="warn">⚠ {frameError}</p>{/if}
        {#if gridWarning}<p class="warn" role="alert">⚠ {gridWarning}</p>{/if}
        <!-- One line each, so the series list grows as maps load without moving the panels. -->
        {#if imageGeometry.corrected.length > 0}
          <p
            class="warn series-list"
            title="Image geometry corrected by half a voxel (older reconstruction): {imageGeometry.corrected.join(
              ', ',
            )}"
          >
            ⚠ Half-voxel correction (older reconstruction): {imageGeometry.corrected.join(", ")}
          </p>
        {/if}
        {#if imageGeometry.unconfirmed.length > 0}
          <p
            class="warn series-list"
            title="Image position unconfirmed: no spectroscopy grid in this study to check {imageGeometry.unconfirmed.join(
              ', ',
            )} against. Images from older reconstruction builds can sit half a voxel off."
          >
            ⚠ Position unconfirmed (no spectroscopy grid): {imageGeometry.unconfirmed.join(", ")}
          </p>
        {/if}
        {#each repWarnings as w}<p class="warn">⚠ {w}</p>{/each}
        {#if mapAgreement}<p class="warn" role="alert">⚠ {mapAgreement}</p>{/if}
        {#if assumedReference}
          <p class="info">
            The {nucleus} spectra record no chemical-shift reference: the ppm axis puts the carrier at {CARRIER_REFERENCE[
              nucleus
            ].ppm} ppm ({CARRIER_REFERENCE[nucleus].label}).
          </p>
        {/if}
        {#if pendingAdd}
          <AddWarning reason={pendingAdd.match.reason} onconfirm={confirmPendingAdd} oncancel={cancelPendingAdd} />
        {/if}

        {#if DRAG_DROP_ENABLED && dragOver}
          <div class="drop-overlay">
            {#if studyGroup}
              <div class="drop-half" class:active={dropSide === "replace"}>
                <span>↺ Replace study</span>
              </div>
              <div class="drop-half" class:active={dropSide === "add"}>
                <span>＋ Add to study</span>
              </div>
            {:else}
              <div class="drop-half active"><span>Drop to load study</span></div>
            {/if}
          </div>
        {/if}
      </section>
    </div>

    {#if studyGroup}
      <Manifest
        study={studyGroup}
        cubes={spectraCubes.size - channelSeries.length}
        lcmodel={lcmodelLoad}
        unused={lcmodelUnused}
        {nucleus}
        {repCount}
        channels={Math.max(0, ...channelSeries.map(channelOf).filter((k) => k !== null))}
      />
    {/if}
  </div>

  {#if studyGroup}
    <div class="controls">
      <div class="brain-controls">
        <label class="base-picker">
          Base
          <select bind:value={selectedAnatomicalName}>
            {#if synthBaseImage}
              <option value={null}>{synthBaseImage.name} (from the spectra)</option>
            {/if}
            {#each [...(studyGroup?.anatomicals.keys() ?? [])] as name}
              <option value={name}>{anatomicalLabel(name)}{emptyAnatomicals.has(name) ? " (empty)" : ""}</option>
            {/each}
            {#if baseMapNames.length > 0}
              <optgroup label="Metabolite maps">
                {#each baseMapNames as name}
                  <option value={name}>{anatomicalLabel(name)}</option>
                {/each}
              </optgroup>
            {/if}
          </select>
        </label>
        <ToggleButton
          active={showShortcuts}
          aria-pressed={showShortcuts}
          onclick={() => (showShortcuts = !showShortcuts)}
          title="Show / hide the NiiVue mouse + keyboard shortcuts"
        >
          KEYS
        </ToggleButton>
        <ToggleButton
          active={devMode}
          aria-pressed={devMode}
          onclick={() => (devMode = !devMode)}
          title="Developer mode (D toggles): the controls for checking a pipeline, such as frame, source comparison, profile, phase, fit window, peak matching, B0 display, band options, NIfTI export of the spectral image and provenance. Off: they are hidden and back at their defaults."
        >
          DEV
        </ToggleButton>
        {#if devMode}
          <label
            class="cmap-picker"
            title={mrsiGrid
              ? "The axes the slices are cut along (M steps to the next). Image axes: the base image's own. MRSI axes: the MRSI grid's, the base image resampled onto them, so maps show as unrotated voxel blocks. MRSI unrotated: the same, with the whole scene turned so the MRSI grid runs along the screen; positions stay in scanner coordinates."
              : "No MRSI grid with geometry to align the slices with."}
          >
            Frame
            <select bind:value={frameMode} disabled={!mrsiGrid}>
              {#each FRAME_MODES as [m, label]}
                <option value={m} disabled={m === "unrotated" && !unrotated}>{label}</option>
              {/each}
            </select>
          </label>
        {/if}
        <label class="cmap-picker" title="Keys 1 to 6 choose a view, V steps to the next">
          View
          <select bind:value={viewMode}>
            {#each VIEW_MODES as [m, label, key]}
              <option value={m}>{label} ({key})</option>
            {/each}
          </select>
        </label>
        {#if sourceChoices.length > 1}
          <label
            class="cmap-picker"
            title="What the image overlay shows: a fitter's maps, or a spectrum series at one ppm (From spectra: click the spectrum to choose the point, and with the plot focused the arrow keys step one point; masked: only the voxels a fitted map covers). The plotted spectra are chosen beside the plot."
          >
            Source
            <select value={shownMapSource} onchange={(e) => chooseMapSource(e.currentTarget.value)}>
              {#each sourceChoices as src}
                <option value={src.key}>{src.label}</option>
              {/each}
            </select>
          </label>
        {/if}
        {#if compareOptions.length > 0 && devMode}
          <label
            class="cmap-picker"
            title="Show the selected map of a second source beside it (S toggles). Both views share the crosshair, the slice and one window, so a colour means one value in both; maps not on one grid are not compared."
          >
            Compare
            <select value={compareSource?.key ?? ""} onchange={(e) => chooseCompare(e.currentTarget.value || null)}>
              <option value="">off</option>
              {#each compareOptions as src}
                <option value={src.key}>{src.label}</option>
              {/each}
            </select>
          </label>
        {/if}
        {#if studyGroup.maps.size === 0 && studyGroup.spectra.size > 0}
          <span class="muted">No maps in this export</span>
        {/if}
        {#if isSpectraSource(shownMapSource)}
          <MapPicker
            label="Series"
            names={spectralChoices.map((s) => s.cube)}
            displayNames={new Map(spectralChoices.map((s) => [s.cube, s.label]))}
            bind:selected={spectralCubeName}
            bind:opacity={overlayOpacity}
            overlayShown={shownOverlay !== null}
          />
        {:else if pickerNames.length > 0}
          <MapPicker
            names={pickerNames}
            displayNames={pickerLabels}
            bind:selected={selectedMapName}
            bind:opacity={overlayOpacity}
            overlayShown={shownOverlay !== null}
          />
        {/if}
        <ToggleButton
          active={smooth}
          aria-pressed={smooth}
          onclick={() => (smooth = !smooth)}
          title="Interpolate the images between their voxels (off: crisp per-voxel blocks). NiiVue places the map on the base image's grid first, so over a finer base image the map keeps its blocks and only their edges soften."
        >
          SMOOTH
        </ToggleButton>
        <ToggleButton
          active={radiological}
          aria-pressed={radiological}
          onclick={() => (radiological = !radiological)}
          title="Radiological convention (R toggles): the patient's left on the right of the screen, as on the scanner. Off: neurological, the patient's left on the left."
        >
          RADIOLOGICAL
        </ToggleButton>
        {#if mrsiGrid}
          <ToggleButton
            active={profileAxis !== null}
            aria-pressed={profileAxis !== null}
            onclick={() => (profileAxis = profileAxis === null ? profileLastAxis : null)}
            title="Profile: the map on screen along one axis of the spectra grid, plotted below the brain, with its voxels marked on the brain (keys X, Y, Z choose the axis; the same key again hides it)"
          >
            PROFILE
          </ToggleButton>
        {/if}
        <RoiControls
          bind:this={roiControls}
          study={studyGroup}
          grid={spectraCubes.size > 0 ? mrsiGrid : null}
          map={mapOnScreenKept}
          bind:average={roiAverage}
          progress={roiProgress}
          oncancel={cancelRoi}
          onregion={(r) => (roiRegion = r)}
        />
        <ToggleButton
          active={colorbar}
          aria-pressed={colorbar}
          onclick={() => (colorbar = !colorbar)}
          title="Colour bar of the map on screen (B toggles)"
        >
          COLOUR BAR
        </ToggleButton>
        {#if devMode}<ProvenancePanel record={provenance} />{/if}
        <label class="cmap-picker">
          Colormap
          <select
            value={mapColormap}
            disabled={shownOverlay === null}
            onchange={(e) => chooseColormap(e.currentTarget.value)}
          >
            {#each colormapChoices as cm}
              <option value={cm}>{cm}</option>
            {/each}
            {#if !showAllColormaps}
              <option value={MORE_COLORMAPS}>more...</option>
            {/if}
          </select>
        </label>
        {#if isSpectraSource(shownMapSource) || pickerNames.length > 0 || qcAvailable}
          <!-- The reading and the window keep their room whatever the value, so
               nothing after them moves when the crosshair or the map changes. -->
          <div class="value-row">
            {#if spectralOn && spectralOverlay && bandShown}
              <span class="map-value" title="Area of the band at the crosshair, in signal x ppm">
                {fmtBand(bandShown.band)} at crosshair:
                <code class="reading">
                  {lastPick
                    ? fmtBandValue(
                        selectedMapValue(mapValue, spectralOverlay.name),
                        bandShown.log,
                        shownMapSource === SPECTRA_MASKED_SOURCE,
                      )
                    : "-"}
                </code>
              </span>
            {:else if spectralOn && spectralOverlay && spectralShownPpm !== null}
              <span class="map-value" title="Value of the spectral-point image at the crosshair">
                <input
                  class="ppm-input"
                  type="text"
                  inputmode="decimal"
                  value={spectralShownPpm.toFixed(3)}
                  onchange={(e) => commitPpmInput(e.currentTarget)}
                  onkeydown={stepPpmInput}
                  aria-label="ppm of the image"
                  title="Type a ppm and press Enter, or step one point with the arrow keys"
                />
                ppm at crosshair:
                <code class="reading">
                  {lastPick
                    ? fmtSpectralValue(
                        selectedMapValue(mapValue, spectralOverlay.name),
                        shownMapSource === SPECTRA_MASKED_SOURCE,
                      )
                    : "-"}
                </code>
              </span>
            {:else if !spectralOn && !isSpectraSource(shownMapSource) && selectedMapName !== null}
              <span class="map-value" title="Value of the selected map at the crosshair">
                {pickerLabels.get(selectedMapName) ?? "map"} at crosshair:
                <code class="reading">
                  {!lastPick
                    ? "-"
                    : qcCutShown && cutStateAt(qcCutShown, lastPick.mm) === EXCLUDED
                      ? "hidden by QC"
                      : fmtMapReading(selectedMapValue(mapValue, selectedMapName), selectedMapName, activeMap?.unit)}
                </code>
              </span>
            {:else}
              <span class="map-value" aria-hidden="true">&nbsp;</span>
            {/if}
            {#if qcAvailable}
              <ToggleButton
                active={qcOpen}
                aria-pressed={qcOpen}
                onclick={() => (qcOpen = !qcOpen)}
                title="Quality of the picked voxel (Q toggles): per metabolite its amplitude, water-referenced concentrations, ratio, CRLB and SD, and the voxel's SNR and linewidth, from the maps of the source shown (or its LCModel table). Blank where a map holds no value. With the ROI spectrum shown (O), the mean ± SD over the ROI. With a map shown, thresholds on CRLB, SNR and linewidth hide the voxels that fail them, also from the ROI and the profile."
              >
                QC
              </ToggleButton>
            {/if}
            {#if spectralOn && devMode}
              <!-- Shown, disabled, while the image is read, so the window after it stays put. -->
              <ToggleButton
                disabled={!(
                  spectralOverlay &&
                  spectralDisplayed === spectralOverlay.name &&
                  (bandShown || spectralFrame !== null)
                )}
                onclick={saveSpectralNifti}
                title="Save the image on screen as NIfTI on the spectral grid: the point shown, or the band area; masked voxels stay NaN"
              >
                NIfTI ↓
              </ToggleButton>
            {/if}
            {#if spectralOn && spectralOverlay && spectralDataRange}
              <RangeSlider
                label="Window"
                min={spectralDataRange[0]}
                max={spectralDataRange[1]}
                step={(spectralDataRange[1] - spectralDataRange[0]) / 200}
                bind:lo={spectralWinLo}
                bind:hi={spectralWinHi}
                resetTitle="Reset to the automatic window of this point (robust 2-98 % range); each point starts from its own"
                onreset={() => {
                  [spectralWinLo, spectralWinHi] = spectralAutoWindow ?? spectralDataRange!;
                }}
              />
              {#if devMode}
                <ToggleButton
                  active={spectralAutoScale}
                  aria-pressed={spectralAutoScale}
                  onclick={() => (spectralAutoScale = !spectralAutoScale)}
                  title="On: each new ppm point or band starts from its own window (robust 2-98 % range). Off: the window stays as set, to compare points and bands on one scale."
                >
                  AUTO
                </ToggleButton>
              {/if}
            {:else if !isSpectraSource(shownMapSource) && selectedMapName !== null && activeMap && mapDataRange}
              <RangeSlider
                label="Window"
                min={mapDataRange[0]}
                max={mapDataRange[1]}
                step={(mapDataRange[1] - mapDataRange[0]) / 200}
                bind:lo={mapWinLo}
                bind:hi={mapWinHi}
                resetTitle="Reset to the automatic window: the pipeline's fixed window for ratio and B0 maps, 0 to three medians at most for uncertainty maps, else the robust 2-98 % range"
                onreset={() => {
                  [mapWinLo, mapWinHi] = mapAutoWindow ?? mapDataRange!;
                }}
              />
            {:else}
              <div class="reserved" aria-hidden="true" inert>
                <RangeSlider label="Window" disabled onreset={() => {}} />
              </div>
            {/if}
          </div>
        {/if}
        {#if spectralOn}
          <div class="spectral-row">
            <label
              class="cmap-picker"
              title="Show the area of a ppm band instead of one point: Shift-drag on the plot (in developer mode also a plain drag with Drag set to band), or type both ends. Drag the band's edges to resize it, its middle to move it. Magnitude or real part as the plot's Display; with B0 correction (display) on, the band follows the B0 map per voxel in series not corrected for it."
            >
              Band
              <input
                class="band-input"
                type="number"
                step="0.05"
                placeholder="hi"
                bind:value={bandHiInput}
                onchange={applyBandInputs}
              />
              to
              <input
                class="band-input"
                type="number"
                step="0.05"
                placeholder="lo"
                bind:value={bandLoInput}
                onchange={applyBandInputs}
              />
              ppm
            </label>
            {#if devMode}
              <label
                class="cmap-picker"
                title="What a drag on the plot does; Shift-drag does the other. Key I switches."
              >
                Drag
                <select bind:value={plotDrag}>
                  <option value="zoom">zoom</option>
                  <option value="band">band</option>
                </select>
              </label>
            {/if}
            {#if spectralBand}
              {#if devMode}
                <ToggleButton
                  active={bandBaseline}
                  aria-pressed={bandBaseline}
                  onclick={() => (bandBaseline = !bandBaseline)}
                  title="Take the straight line through the band's two ends off its area"
                >
                  BASELINE
                </ToggleButton>
                <ToggleButton
                  active={bandLog}
                  aria-pressed={bandLog}
                  onclick={() => (bandLog = !bandLog)}
                  title="Show log10 of the area; areas that are not positive show empty"
                >
                  LOG
                </ToggleButton>
              {/if}
              <ToggleButton onclick={() => (spectralBand = null)} title="Back to the image at one point">
                POINT
              </ToggleButton>
            {/if}
          </div>
          <div class="spectral-row status-row">
            {#if spectralProgress !== null}
              <span class="info">
                Reading {spectralCube?.name ?? "the spectra"}: {padCount(Math.round(spectralProgress * 100), 100)} %
              </span>
            {:else if !spectralVolume && !bandShown && !spectralError}
              <span class="info">Reading the spectra...</span>
            {/if}
            {#if spectralError}<span class="err">⚠ {spectralError}</span>{/if}
            {#if spectralCropNote}<span class="muted">{spectralCropNote}</span>{/if}
            {#if shownMapSource === SPECTRA_MASKED_SOURCE && spectralMaskMap && spectralMask?.of === spectralMaskKey}
              <span class="muted">
                Masked by {spectralMaskMap.label}: the {spectralMask.inside} voxels where it is non-zero.
              </span>
            {/if}
            {#if bandShown?.note}
              <span class="muted">{bandShown.note}</span>
            {:else if b0DisplayOn && !spectralBand}
              <span class="muted">The image shows the spectra as stored, without the B0 correction (display).</span>
            {/if}
          </div>
        {/if}
        {#if !isSpectraSource(shownMapSource) && activeMap && qcRead && (qcOpen || qcThresholdsOn)}
          <QcThresholds
            set={qcMaps}
            map={activeMap}
            read={qcRead}
            bind:thresholds={qcThresholds}
            oncut={(c) => (qcCutOverlay = c)}
          />
        {/if}
        {#if qcOpen && qcAvailable}
          <VoxelQc
            set={qcMaps}
            sourceLabel={lcmodelLoad ? "LCModel" : (qcSourceShown?.label ?? null)}
            read={qcRead}
            mm={lastPick?.mm ?? null}
            lcmodel={qcLcmodel}
            roi={qcRoi}
            limits={qcLimits}
          />
        {/if}
      </div>

      <div class="spectrum-side">
        {#if repCount > 1}
          <label
            class="rep-slider"
            title="The repetition whose spectra and image are shown; the time course below spans all of them."
          >
            <span>{repLabel}</span>
            <input type="range" min="0" max={repCount - 1} step="1" bind:value={repetition} />
          </label>
        {/if}
        <div class="spectrum-controls">
          <SpectrumControls
            {catalog}
            checked={checkedSeries}
            ontoggle={toggleSeries}
            onreset={resetSeries}
            {devMode}
            {displayMode}
            onmode={setDisplayMode}
            bind:phase={phaseRad}
            bind:stableAxis
            onunzoom={() => (yZoom = null)}
            bind:showLegend
            bind:showRefs
            bind:showZeroLine
            {nucleus}
          />
        </div>

        <PlotOptions
          bind:ppmHi={ppmHiInput}
          bind:ppmLo={ppmLoInput}
          {nucleus}
          {devMode}
          bind:fitWindowOn
          bind:matchPeaksOn
          {matchable}
          onunzoom={() => (yZoom = null)}
          {zeroFillLengths}
          bind:zeroFillRemoved
          {b0DisplayOn}
          b0Offered={!!b0Source && b0Shiftable}
          b0Title={b0ToggleTitle}
          onb0={() => {
            fieldMapError = null;
            b0DisplayOn = !b0DisplayOn;
          }}
          onDiskBytes={cubesOnDisk.length > 0 ? onDiskBytes : null}
          {preloading}
          {preloaded}
          onpreload={preloadSpectra}
          bind:title={plotTitle}
          bind:lineWidth
          bind:fontSize
          bind:pngScale
          bind:lightTheme
          bind:showFigureSpecs
        />
      </div>
    </div>
  {/if}

  <section class="layout" class:comparing={compareSource !== null}>
    <!-- svelte-ignore a11y_no_static_element_interactions -->
    <div
      class="panel"
      class:with-profile={profileAxis !== null && mrsiGrid !== null}
      ondragover={(e) => e.preventDefault()}
      ondrop={onRoiDrop}
    >
      <BrainView
        bind:this={brainView}
        band={profileBand}
        dimCrosshair={profileData !== null}
        onLoadError={(message) => (displayError = message)}
        onLoaded={() => (displayError = null)}
        volume={shownBase}
        volumeFrame={repetition}
        overlay={shownOverlay}
        overlayFrame={spectralOn && spectralVolume && spectralFrame !== null
          ? spectralFrame - spectralVolume.frames[0]
          : 0}
        {overlayOpacity}
        colormap={mapColormap}
        roi={roiRegion?.display ?? null}
        {smooth}
        {radiological}
        {colorbar}
        {baseColorbar}
        {viewMode}
        display={displayTransform}
        crosshairMm={compareSource ? (lastPick?.mm ?? null) : null}
        onVoxelPick={handleVoxelPick}
        onColormaps={(names) => {
          availableColormaps = [...names].sort();
          mapColormap = resolveColormap(mapColormap, names);
        }}
        calMin={spectralOn ? (spectralDataRange ? spectralWinLo : null) : mapDataRange ? mapWinLo : null}
        calMax={spectralOn ? (spectralDataRange ? spectralWinHi : null) : mapDataRange ? mapWinHi : null}
        onOverlayValue={(value, map) => (mapValue = { map: uncutName(map), value })}
        onOverlayRange={(lo, hi, robustLo, robustHi, name, median) => {
          if (name !== null && name === spectralOverlay?.name) {
            spectralDisplayed = name;
            // Each spectral point starts from its own window (their ranges differ by orders
            // of magnitude), unless automatic scaling is off.
            const kept: [number, number] | null =
              !spectralAutoScale && spectralDataRange ? [spectralWinLo, spectralWinHi] : null;
            const next = nextWindow([lo, hi], [robustLo, robustHi], kept);
            spectralDataRange = next.range;
            spectralAutoWindow = [robustLo, robustHi];
            [spectralWinLo, spectralWinHi] = next.window;
            return;
          }
          // An overlay on its way out says nothing about the map's window.
          const map = uncutName(name);
          if (map === null || map !== activeMap?.name) return;
          const auto = autoMapWindow(map, [robustLo, robustHi], median, studyFieldT, activeMap.source);
          const range: [number, number] = [Math.min(lo, auto[0]), Math.max(hi, auto[1])];
          // A QC cut changes the statistics but not the map: the compare window stays.
          if (name === map) mainStats = { name: map, range, auto, median };
          const keep = map === keepWindowOfMap || cutKeepsWindow(name!, mapWindowOf, mapOverlayBefore);
          keepWindowOfMap = null;
          if (keep) return;
          mapWindowOf = map;
          mapDataRange = range;
          mapAutoWindow = auto;
          [mapWinLo, mapWinHi] = auto;
        }}
      />
      {#if compareSource}
        <ViewCaption
          source={sourceChoices.find((s) => s.key === shownMapSource)?.label ?? ""}
          label={selectedMapName ? (pickerLabels.get(selectedMapName) ?? null) : null}
          value={selectedMapName && lastPick
            ? fmtMapReading(selectedMapValue(mapValue, selectedMapName), selectedMapName, activeMap?.unit)
            : null}
        />
      {/if}
      {#if profileAxis !== null && mrsiGrid}
        {#if mapOnScreenKept}
          <Profile
            profile={profileData}
            grid={mrsiGrid}
            mapName={mapOnScreenKept.name}
            through={profileThrough}
            bind:axis={() => profileAxis ?? profileLastAxis, (a) => (profileAxis = a)}
            bind:spread={profileSpread}
            bind:fittedOnly={profileFittedOnly}
            bind:fromZero={profileFromZero}
            roiAvailable={!!roiRegion && roiRegion.members.length > 0}
            theme={lightTheme ? "light" : "dark"}
            onhover={(i) => (profileHover = i)}
            onpick={pickProfilePoint}
            onclose={() => (profileAxis = null)}
          />
        {:else if !mapOnScreen && !spectralOnScreen}
          <p class="info">Profile: choose a map to show along the axis.</p>
        {/if}
      {/if}
      {#if showShortcuts}
        <ShortcutsPanel onclose={() => (showShortcuts = false)} />
      {/if}
    </div>
    {#if compareSource && comparePair}
      <div class="panel">
        {#key studyGroup}
          <CompareView
            volume={shownBase}
            volumeFrame={repetition}
            {overlayOpacity}
            colormap={mapColormap}
            {smooth}
            {radiological}
            {colorbar}
            {baseColorbar}
            {viewMode}
            display={displayTransform}
            calMin={mapDataRange ? mapWinLo : null}
            calMax={mapDataRange ? mapWinHi : null}
            crosshairMm={lastPick?.mm ?? null}
            source={compareSource}
            pair={comparePair}
            reference={activeMap}
            referenceMedian={mainStats?.name === activeMap?.name ? (mainStats?.median ?? null) : null}
            fieldT={studyFieldT}
            load={loadStudyMap}
            onVoxelPick={handleVoxelPick}
            onStats={(stats) => (compareStats = stats)}
          />
        {/key}
      </div>
    {/if}
    <div class="spectrum-column">
      <div class="panel" class:with-time-course={timeCourse !== null}>
        <Spectrum
          study={studyGroup}
          {ppm}
          traces={shownTraces}
          voxel={roiShown ? null : cubeVoxel}
          region={roiShown
            ? roiCut
              ? `ROI mean, ${fmtPass(roiCut)}`
              : `ROI mean of ${roiRegion!.members.length} voxels`
            : null}
          ppmRange={effectivePpmRange}
          onPpmSelect={handlePpmSelect}
          onYSelect={(r) => (yZoom = r)}
          markerPpm={spectralOn && !spectralBand ? spectralShownPpm : null}
          bandPpm={spectralOn ? spectralBand : null}
          bandMode={spectralOn && plotDrag === "band"}
          onPpmBand={spectralOn ? (b) => (spectralBand = b) : undefined}
          onPpmClick={spectralOn && plotDrag === "zoom" && (spectralVolume || spectralBand)
            ? pickSpectralPpm
            : undefined}
          onPpmStep={spectralOn && spectralVolume ? stepSpectralPpm : undefined}
          yRange={yZoom ?? stableYRange}
          theme={lightTheme ? "light" : "dark"}
          title={plotTitle}
          {showLegend}
          refs={showRefs ? peakMarkers(nucleus) : []}
          {showZeroLine}
          {lineWidth}
          {fontSize}
          {pngScale}
          provenance={exportProvenance}
        />
        {#if timeCourse}
          <TimeCourse
            times={repTimes.length === timeCourse.values.length ? repTimes : timeCourse.values.map(() => null)}
            values={timeCourse.values}
            label={timeCourse.label}
            voxel={cubeVoxel}
            {repetition}
            theme={lightTheme ? "light" : "dark"}
          />
        {/if}
      </div>
      <!-- Notes of the pick sit under the plot, where they come and go without moving it. -->
      {#if mapAgreement}
        <p class="warn voxel-note">⚠ {mapAgreement}</p>
      {/if}
      {#each voxelNotes as note}
        <p class="warn voxel-note" role="alert">⚠ {note}</p>
      {/each}
      {#if fieldMapError}
        <p class="warn voxel-note" role="alert">⚠ B0 correction (display) is off: {fieldMapError}</p>
      {/if}
      {#if b0DisplayOn && !fieldMap}
        <p class="voxel-note b0-status">B0 correction (display): reading {b0Source}...</p>
      {:else if b0DisplayOn && b0Status}
        <p class="voxel-note b0-status">{b0Status}</p>
      {/if}
    </div>
  </section>
</main>

<style>
  :global(body) {
    margin: 0;
    background: #111;
    color: #eee;
    font-family: system-ui, sans-serif;
  }
  main {
    max-width: 1400px;
    margin: 0 auto;
    padding: 1.5rem;
  }
  /* Intake: chooser (+ add control) on the left, Manifest on the right. */
  .intake-row {
    display: flex;
    flex-wrap: wrap;
    align-items: flex-start;
    gap: 1rem;
    margin: 1rem 0;
  }
  .intake-left {
    flex: 1 1 60%;
    min-width: 18rem;
    display: flex;
    flex-direction: column;
    gap: 0.75rem;
  }
  @media (max-width: 900px) {
    .intake-left {
      flex-basis: 100%;
    }
  }
  .warn.series-list {
    max-width: none;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .dropzone {
    position: relative;
    border: 1px dashed #444;
    border-radius: 8px;
    padding: 1rem;
  }
  .dropzone.dragover {
    border-color: #5a86c2;
  }
  .dropzone-main {
    display: flex;
    flex-wrap: wrap;
    gap: 0.6rem;
    align-items: center;
  }
  .dropzone-main .status {
    flex: 1 1 0;
    min-width: 0;
    color: #6bd;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  /* The actual <input type=file> stays hidden so it can never intercept a
     drop; the label / button is the visible affordance. */
  .file-btn input,
  .hidden-input {
    display: none;
  }
  .file-btn {
    display: inline-block;
    background: #243044;
    color: #dfe7f2;
    border: 1px solid #3a517a;
    border-radius: 5px;
    padding: 0.35rem 0.8rem;
    font: inherit;
    font-size: 0.85rem;
    cursor: pointer;
    user-select: none;
  }
  .file-btn:hover {
    border-color: #5a86c2;
    background: #2a3a55;
  }
  .file-btn.add {
    background: #1c1c1c;
    color: #ccc;
    border-color: #444;
  }
  .file-btn.add:hover {
    border-color: #666;
    background: #242424;
  }
  .hint {
    margin: 0.5rem 0 0;
    color: #777;
    font-size: 0.8rem;
  }
  .hint b {
    color: #9ab;
    font-weight: 600;
  }
  /* Drag overlay — only mounted while a drag hovers the box. Pointer-events off
     so the section keeps receiving dragover/drop. */
  .drop-overlay {
    position: absolute;
    inset: 0;
    display: flex;
    border-radius: 8px;
    overflow: hidden;
    pointer-events: none;
  }
  .drop-half {
    flex: 1 1 0;
    display: flex;
    align-items: center;
    justify-content: center;
    background: rgba(20, 26, 38, 0.82);
    color: #9fb0c8;
    font-weight: 600;
    font-size: 0.95rem;
    border: 2px dashed #2c3a52;
    transition:
      background 0.08s,
      color 0.08s,
      border-color 0.08s;
  }
  .drop-half + .drop-half {
    border-left: none;
  }
  .drop-half.active {
    background: rgba(46, 74, 122, 0.85);
    color: #fff;
    border-color: #5a86c2;
  }
  .folder {
    margin: 0.25rem 0;
    color: #ccc;
  }
  .info {
    color: #6bd;
    margin: 0.25rem 0;
  }
  .err {
    color: #f77;
    margin: 0.25rem 0;
  }
  .warn {
    color: #fc6;
    margin: 0.25rem 0;
    max-width: 60ch;
    line-height: 1.35;
  }
  /* Controls grid mirrors the brain | spectrum layout below, so each set
     sits visually above the panel it affects. Same breakpoint as .layout. */
  .controls {
    display: grid;
    grid-template-columns: 1fr 1fr;
    gap: 1rem;
    margin-bottom: 0.5rem;
  }
  .brain-controls,
  .spectrum-controls {
    display: flex;
    flex-wrap: wrap;
    gap: 0.75rem 0.75rem;
    align-items: center;
    background: #1a1a1a;
    border-radius: 6px;
    padding: 0.5rem 0.75rem;
    min-height: 2.75rem;
  }
  /* MapPicker styles itself as a row with its own background; flatten when
     nested. */
  .brain-controls :global(.map-picker) {
    margin: 0;
    background: transparent;
    padding: 0;
  }
  .base-picker,
  .map-value {
    color: #aaa;
    font-size: 0.85rem;
    white-space: nowrap;
  }
  .map-value code {
    color: #eee;
  }
  /* The crosshair reading, QC and the window: a row of their own whose items
     keep their width, so where it wraps depends on the page width alone. */
  .value-row {
    flex-basis: 100%;
    display: flex;
    flex-wrap: wrap;
    gap: 0.5rem 0.75rem;
    align-items: center;
  }
  .value-row .map-value {
    min-width: 22rem;
  }
  .reading {
    display: inline-block;
    /* Fits the widest value fmtMapReading gives ("-1.235e+5 mmol/kg"), "hidden by QC" and "outside the mask". */
    min-width: 18ch;
    font-variant-numeric: tabular-nums;
  }
  .reserved {
    visibility: hidden;
  }
  .ppm-input {
    width: 4.5rem;
    font: inherit;
    color: #eee;
    background: transparent;
    border: 1px solid #555;
    border-radius: 3px;
    padding: 0 0.2rem;
    text-align: right;
  }
  .cmap-picker {
    display: inline-flex;
    align-items: center;
    gap: 0.4rem;
    color: #aaa;
    font-size: 0.85rem;
  }
  .base-picker select,
  .cmap-picker select {
    background: #222;
    color: #eee;
    border: 1px solid #333;
    border-radius: 4px;
    padding: 0.25rem 0.5rem;
    font: inherit;
    max-width: 12rem;
    cursor: pointer;
  }
  .cmap-picker select:disabled {
    opacity: 0.5;
    cursor: not-allowed;
  }
  /* Spectral-point view: what the view holds, on a row of its own. */
  .spectral-row {
    flex-basis: 100%;
    display: flex;
    flex-wrap: wrap;
    gap: 0.25rem 0.75rem;
    align-items: center;
    font-size: 0.85rem;
    color: #aaa;
  }
  .band-input {
    width: 4.5rem;
  }
  .spectral-row .info,
  .spectral-row .err {
    margin: 0;
  }
  .spectral-row .info {
    font-variant-numeric: tabular-nums;
  }
  /* Holds a line while empty, so progress and notes come and go in place. */
  .status-row {
    line-height: 1.35;
    min-height: 1.35em;
  }
  .spectral-row .muted {
    color: #777;
    font-size: 0.78rem;
  }
  .rep-slider {
    display: flex;
    align-items: center;
    gap: 0.6rem;
    font-size: 0.8rem;
    color: #bbb;
    margin-bottom: 0.4rem;
  }
  .rep-slider span {
    font-variant-numeric: tabular-nums;
  }
  .rep-slider input {
    flex: 1;
  }
  .spectrum-side {
    display: flex;
    flex-direction: column;
    gap: 0.5rem;
    min-width: 0;
  }

  .layout {
    display: grid;
    grid-template-columns: 1fr 1fr;
    gap: 1rem;
  }

  /* Stack everything vertically on narrow screens. Same breakpoint for
     controls + layout so they always line up. */
  @media (max-width: 1100px) {
    .controls,
    .layout {
      grid-template-columns: 1fr;
    }
  }
  /* Two image views side by side, the spectrum below both. */
  .layout.comparing .spectrum-column {
    grid-column: 1 / -1;
  }
  .spectrum-column {
    display: flex;
    flex-direction: column;
    gap: 0.4rem;
    min-width: 0;
  }
  .voxel-note {
    max-width: none;
    margin: 0;
    font-size: 0.85rem;
  }
  .b0-status {
    color: #9fb0c8;
  }
  .panel {
    background: #1a1a1a;
    border-radius: 8px;
    /* fixed height so uPlot's auto-resize can't push the page to 16000px */
    height: 520px;
    overflow: hidden;
    position: relative;
  }
  /* The time course sits below the spectrum, which keeps its height. */
  .panel.with-time-course {
    height: auto;
  }
  .panel.with-time-course :global(.spectrum) {
    height: 520px;
  }
  /* The profile sits below the brain view, which keeps its height. */
  .panel.with-profile {
    height: auto;
    align-self: start;
  }
  .panel.with-profile :global(.brain) {
    height: 520px;
  }
</style>
