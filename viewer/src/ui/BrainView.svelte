<script lang="ts">
  // NiiVue WebGL2 canvas. Loads / replaces the anatomical volume when the
  // `volume` prop changes; layers an optional metabolite-map `overlay` on
  // top with the given opacity + colormap. A 4D overlay shows its frame
  // `overlayFrame`. Reports voxel coordinates (in
  // *anatomical* RAS-voxel space and in *world* mm) back to the parent via
  // an `onVoxelPick` callback whenever the user clicks on a slice. A
  // `display` transform moves every volume shown, by its header alone; picks
  // are still reported in world mm. `crosshairMm` moves the crosshair to a
  // point picked elsewhere, which is not reported back as a pick. An `roi`
  // region is drawn last, as an outline.
  //
  // WebGL2 backend chosen explicitly for compatibility with
  // browsers without WebGPU.
  import { onMount } from "svelte";
  import NiiVueGPU, { DRAG_MODE, SHOW_RENDER, SLICE_TYPE } from "@niivue/niivue/webgl2";
  import type { NVExtensionContext } from "@niivue/niivue";
  import type { AnatomicalVolume } from "../ingest/anatomical";
  import type { MetaboliteMap } from "../ingest/map";
  import { DEFAULT_MAP_COLORMAP } from "../ingest/map";
  import { applyAffine, invertAffine4 } from "../ingest/affine";
  import { transformNiftiFile } from "../ingest/nifti";
  import { clampFrame, volumeFrameStats } from "./overlayWindow";
  import { span } from "../ingest/loadTrace";
  import { crosshairFraction, samePoint } from "./mapCompare";
  import { guardAttach } from "./attachGuard";

  /** "multi": the three planes and the 3D render; "planes": the three planes alone. */
  export type ViewMode = "multi" | "planes" | "axial" | "coronal" | "sagittal" | "render";

  export interface PickedVoxel {
    /** RAS voxel indices in the anatomical's grid (integer, nearest neighbour). */
    voxel: [number, number, number];
    /** World mm coordinates of the clicked point. */
    mm: [number, number, number];
    /** Anatomical reference dimensions at the time of the pick. */
    dims: [number, number, number];
  }

  let {
    volume = null,
    volumeFrame = 0,
    overlay = null,
    overlayFrame = 0,
    overlayOpacity = 0.5,
    roi = null,
    band = null,
    dimCrosshair = false,
    lineDraw = false,
    onLineDrawn,
    /** NiiVue colormap for the overlay. Empty string = the default map colormap. */
    colormap = "",
    /** When true, NiiVue interpolates trilinearly (smooth). When false (our
     *  default for MRSI grids), it uses nearest-neighbour — crisp per-voxel
     *  blocks that match the underlying spectroscopy grid 1:1. */
    smooth = false,
    /** Radiological convention: the patient's left on the right of the screen, as on the scanner. */
    radiological = true,
    /** Show the colour bar of the overlay (and of the base image when `baseColorbar`). */
    colorbar = true,
    /** The base image is a map, whose scale is worth a colour bar; an anatomical image is not. */
    baseColorbar = false,
    /** Which views the canvas shows: the three planes and the 3D render, or one of them. */
    viewMode = "multi",
    display = null,
    /** Intensity window for the overlay. Null keeps NiiVue's own full range. */
    calMin = null,
    calMax = null,
    crosshairMm = null,
    onVoxelPick = undefined,
    onColormaps = undefined,
    onOverlayRange = undefined,
    onOverlayValue = undefined,
    onLoadError = undefined,
    onLoaded = undefined,
  }: {
    volume: AnatomicalVolume | null;
    /** Frame of a 4D base image to show (0-based); ignored for a 3D one. */
    volumeFrame?: number;
    overlay: Pick<MetaboliteMap, "name" | "label" | "niftiFile"> | null;
    /** Frame of a 4D overlay to show (0-based); ignored for a 3D one. */
    overlayFrame?: number;
    overlayOpacity: number;
    /** A 0/1 region volume drawn as an outline over the image and overlay. */
    roi?: { name: string; niftiFile: File } | null;
    /** A 0/1/2 volume on a grid tinted over everything: `niftiFile`
     *  is loaded once per `name`, then `data` (the voxels in file order)
     *  replaces its values in place. */
    band?: { name: string; niftiFile: File; data: Uint8Array } | null;
    /** Draw the crosshair faint, for a highlight that should stand out. */
    dimCrosshair?: boolean;
    /** A left drag draws a line (NiiVue's measurement); a click still picks. */
    lineDraw?: boolean;
    /** The line drawn, from start to end in world RAS mm. */
    onLineDrawn?: (start: [number, number, number], end: [number, number, number]) => void;
    colormap?: string;
    smooth?: boolean;
    radiological?: boolean;
    colorbar?: boolean;
    baseColorbar?: boolean;
    viewMode?: ViewMode;
    /** World mm to the mm shown, applied to every volume; null shows the world as it is. */
    display?: Float64Array | null;
    calMin?: number | null;
    calMax?: number | null;
    /** World mm to put the crosshair at, from a pick in another view; null leaves it. */
    crosshairMm?: readonly number[] | null;
    onVoxelPick?: (v: PickedVoxel) => void;
    /** Reports the full list of NiiVue colormap names once the canvas is
     *  initialised, so the parent can populate a colormap dropdown. */
    onColormaps?: (names: string[]) => void;
    /** Reports the overlay's value range once loaded, and of each frame of a
     *  4D overlay shown: the full range, which bounds the window control, and
     *  the robust 2-98 % range, which is the window to start from; with the
     *  name of the overlay and the median of its non-zero voxels. */
    onOverlayRange?: (
      min: number,
      max: number,
      robustMin: number,
      robustMax: number,
      overlay: string | null,
      median: number | null,
    ) => void;
    /** Reports the overlay's value at the crosshair whenever the crosshair
     *  moves or a new overlay loads under it, and the name of the map on
     *  screen it was read from; null without an overlay. */
    onOverlayValue?: (value: number | null, map: string | null) => void;
    /** Reports a base image or map NiiVue could not load; the scene keeps what it showed before. */
    onLoadError?: (message: string) => void;
    /** Reports that the requested base image and map are on screen. */
    onLoaded?: () => void;
  } = $props();

  function overlayColormap(): string {
    return colormap || DEFAULT_MAP_COLORMAP;
  }

  let canvas: HTMLCanvasElement;
  let nv: InstanceType<typeof NiiVueGPU> | null = null;
  let ctx: NVExtensionContext | null = null;
  let ready = $state(false);

  let loadedAnatomicalKey: string | null = null;
  let loadedOverlayKey: string | null = null;
  let loadedRoiKey: string | null = null;
  let loadedBandKey: string | null = null;
  /** The band's layer in the volumes on screen; -1 without one. */
  let loadedBandIndex = -1;
  /** The overlay file and display the parent last got a range for. */
  let reportedOverlayFile: unknown = null;
  let reportedDisplayKey = "";
  /** Loads handed to NiiVue and not yet settled. */
  let loadsInFlight = 0;
  // Only the band's identity reloads the volumes; its data is written in place.
  const bandName = $derived(band?.name ?? null);
  const bandFile = $derived(band?.niftiFile ?? null);
  /** The label colormaps the ROI and the band outlines are drawn with. */
  let roiColormap = "";
  let bandColormap = "";

  /** Whether layer 1 is the overlay; it is the ROI when only that is shown. */
  function hasOverlay(): boolean {
    return !!nv && nv.volumes.length >= 2 && loadedOverlayKey !== null;
  }
  const displayKey = $derived(display ? Array.from(display, (v) => v.toFixed(6)).join() : "");
  let loadedDisplayKey = "";
  let startedDisplayKey = "";
  /** World mm to the mm shown and back, for the volumes on screen. */
  let shownTransform: Float64Array | null = null;
  let shownToWorld: Float64Array | null = null;
  /** Each file as shown under the latest display transform it was asked for. */
  const displayed = new WeakMap<File, { key: string; file: Promise<File> }>();
  function shownFile(file: File, transform: Float64Array | null, key: string): Promise<File> {
    if (!transform) return Promise.resolve(file);
    const done = displayed.get(file);
    if (done?.key === key) return done.file;
    const made = transformNiftiFile(file, transform);
    displayed.set(file, { key, file: made });
    made.catch(() => displayed.delete(file));
    return made;
  }
  /** Loads started so far, and the latest of them known to be on screen. */
  let loadsStarted = 0;
  let shownLoad = 0;
  /** The load NiiVue works on: NiiVue keeps the volumes of the load that ends
   *  last, so it is handed one at a time. */
  let loadQueue: Promise<unknown> = Promise.resolve();
  /** Bumped to load again when a load settles on images no longer asked for. */
  let reloadTick = $state(0);
  /** What the newest load started was for. */
  let startedAnatomicalKey: string | null = null;
  let startedOverlayKey: string | null = null;
  let startedRoiKey: string | null = null;
  let startedBandKey: string | null = null;
  /** Whether the crosshair has been placed, so a newly loaded overlay can
   *  report its value there without inventing a pick. */
  let crosshairPlaced = false;
  let reportingOverlay = false;
  /** Where the crosshair was last picked, in world mm. */
  let lastPickMm: number[] | null = null;
  /** While NiiVue changes a 4D overlay's frame, which re-reports the crosshair. */
  let changingFrame = false;
  let frameLoopRunning = false;

  onMount(() => {
    const el = canvas;
    const view = new NiiVueGPU({
      backgroundColor: [0.06, 0.06, 0.06, 1],
      crosshairColor: [1, 0, 0, 1],
      is3DCrosshairVisible: true,
      volumeIsNearestInterpolation: !smooth,
      isRadiological: radiological,
      // A file dropped on the canvas is the parent's to handle (an ROI mask).
      isDragDropEnabled: false,
    });
    nv = view;
    view.isColorbarVisible = colorbar;
    // The spectrum always follows the CROSSHAIR. NiiVue emits `locationChange`
    // whenever the crosshair moves — left-click, left-drag, wheel scroll, and
    // the H/L/J/K keys — but NOT on a right-drag (which only adjusts
    // brightness/contrast and leaves the crosshair in place). Driving the
    // spectrum from this single event means right-drag can never change it, and
    // we don't have to hand-handle pointer/wheel/key events at all.
    const onLocationChange = (event: CustomEvent<{ mm: number[]; vox: number[]; values?: { value: number }[] }>) => {
      const d = event.detail;
      if (!d?.mm || !d?.vox) return;
      crosshairPlaced = true;
      const overlayValue = hasOverlay() ? d.values?.[1]?.value : undefined;
      onOverlayValue?.(overlayValue ?? null, loadedOverlayKey);
      // Re-emitted only to read the new overlay's value: the pick is unchanged.
      if (reportingOverlay) return;
      const mm = shownToWorld
        ? applyAffine(shownToWorld, d.mm)
        : ([d.mm[0], d.mm[1], d.mm[2]] as [number, number, number]);
      // A frame change re-reports the crosshair; it is no pick, nor one before any.
      if (changingFrame && (!lastPickMm || mm.every((v, i) => v === lastPickMm![i]))) return;
      lastPickMm = mm;
      const bg = ctx?.backgroundVolume;
      const dims: [number, number, number] = bg ? [bg.dims.dimX, bg.dims.dimY, bg.dims.dimZ] : [0, 0, 0];
      onVoxelPick?.({
        voxel: [d.vox[0], d.vox[1], d.vox[2]],
        mm,
        dims,
      });
    };

    const onDragRelease = (event: CustomEvent<{ mmStart: number[]; mmEnd: number[]; mmLength: number }>) => {
      const d = event.detail;
      if (!lineDraw || !d?.mmStart || !d?.mmEnd) return;
      const toWorld = (p: number[]): [number, number, number] =>
        shownToWorld ? applyAffine(shownToWorld, p) : [p[0], p[1], p[2]];
      // A click without a drag picks the voxel, as it does outside line drawing.
      if (!(d.mmLength > 0.5)) {
        moveCrosshair(toWorld(d.mmEnd));
        return;
      }
      // Only the newest line stays drawn.
      const old = view.annotations.slice(0, -1).map((a) => a.id);
      if (old.length > 0) view.removeAnnotations(old, false);
      onLineDrawn?.(toWorld(d.mmStart), toWorld(d.mmEnd));
    };

    const attach = guardAttach(
      view.attachToCanvas(el),
      () => {
        ctx = view.createExtensionContext();
        view.addEventListener("locationChange", onLocationChange);
        view.addEventListener("dragRelease", onDragRelease);
        try {
          roiColormap = view.addColormap("roi_outline", {
            R: [0, 255],
            G: [0, 230],
            B: [0, 0],
            A: [0, 255],
            I: [0, 1],
            labels: ["", "ROI"],
          });
        } catch (err: unknown) {
          console.error("addColormap(roi) failed, no ROI outline:", err);
        }
        try {
          bandColormap = view.addColormap("profile_band", {
            R: [0, 0, 255],
            G: [0, 200, 255],
            B: [0, 255, 255],
            A: [0, 255, 255],
            I: [0, 1, 2],
            labels: ["", "profile", "point"],
          });
        } catch (err: unknown) {
          console.error("addColormap(band) failed, no profile outline:", err);
        }
        ready = true;
        try {
          onColormaps?.(view.colormaps);
        } catch {
          /* older NiiVue without the colormaps getter — parent keeps its default */
        }
      },
      (err: unknown) => console.error("NiiVue could not start:", err),
    );

    return () => {
      nv = null;
      // What the start installs is released once it settles. Browsers keep few
      // WebGL contexts, and a second view comes and goes.
      attach.dispose(() => {
        view.removeEventListener("locationChange", onLocationChange);
        view.removeEventListener("dragRelease", onDragRelease);
        ctx?.dispose();
        ctx = null;
        view.destroy();
        el.getContext("webgl2")?.getExtension("WEBGL_lose_context")?.loseContext();
      });
    };
  });

  /** NiiVue's crosshairWidth is in world mm, so a small-FOV volume gets a
   *  proportionally huge crosshair: a 18x18x17 DMI cube with a 1 mm placeholder
   *  affine spans ~18 mm, where the default 1 mm crosshair is a whole voxel
   *  thick, while a ~220 mm 1H FOV looks fine. Scale it to ~0.5% of the volume's
   *  world extent so it reads the same at any resolution. */
  function scaleCrosshairToFov(): void {
    if (!nv) return;
    const bg = nv.volumes[0];
    if (!bg) return;
    let fov = 0;
    if (bg.extentsMin && bg.extentsMax) {
      fov = Math.max(
        bg.extentsMax[0] - bg.extentsMin[0],
        bg.extentsMax[1] - bg.extentsMin[1],
        bg.extentsMax[2] - bg.extentsMin[2],
      );
    } else if (bg.dimsRAS && bg.pixDimsRAS) {
      fov = Math.max(
        (bg.dimsRAS[1] || 1) * Math.abs(bg.pixDimsRAS[1] || 1),
        (bg.dimsRAS[2] || 1) * Math.abs(bg.pixDimsRAS[2] || 1),
        (bg.dimsRAS[3] || 1) * Math.abs(bg.pixDimsRAS[3] || 1),
      );
    }
    if (fov > 0) {
      nv.crosshairWidth = fov / 220; // ~1 mm on a 220 mm FOV (the prior default)
      nv.drawScene?.();
    }
  }

  /** Put the crosshair back at the last pick, reporting the overlay value there but no pick. */
  function placeCrosshair(transform: Float64Array | null): void {
    if (!nv) return;
    reportingOverlay = true;
    try {
      const at = lastPickMm ? crosshairFraction(lastPickMm, transform, (p) => nv!.model.mm2scene(p)) : null;
      if (at) nv.crosshairPos = at;
      else nv.createOnLocationChange();
    } finally {
      reportingOverlay = false;
    }
  }

  // Follow a pick made in another view; a load under way places the crosshair when it ends.
  $effect(() => {
    const mm = crosshairMm;
    if (!mm || !nv || !ready || samePoint(mm, lastPickMm)) return;
    lastPickMm = [mm[0], mm[1], mm[2]];
    crosshairPlaced = true;
    if (nv.volumes.length > 0) placeCrosshair(shownTransform);
  });

  /** Write the band's voxels into its layer, the last one, once it is on screen. */
  async function showBand(): Promise<void> {
    const b = band;
    // A load under way may have dropped the band layer already; the load writes it when it ends.
    if (!nv || !b || loadedBandKey !== b.name || loadsInFlight > 0) return;
    if ((nv.volumes[loadedBandIndex] as { name?: string } | undefined)?.name !== "profile") return;
    await nv
      .updateVolumeData(loadedBandIndex, b.data)
      .catch((err: unknown) => console.error("updateVolumeData(band) failed:", err));
  }

  $effect(() => {
    void band?.data;
    if (!nv || !ready) return;
    void showBand();
  });

  $effect(() => {
    const draw = lineDraw;
    if (!nv || !ready) return;
    nv.primaryDragMode = draw ? DRAG_MODE.measurement : DRAG_MODE.crosshair;
    if (!draw && nv.annotations.length > 0) nv.clearAnnotations();
  });

  $effect(() => {
    const dim = dimCrosshair;
    if (!nv || !ready) return;
    nv.crosshairColor = dim ? [0.45, 0.12, 0.12, 1] : [1, 0, 0, 1];
    nv.drawScene?.();
  });

  /** Move the crosshair to world point `mm`, reported as a pick like a click there. */
  export function moveCrosshair(mm: readonly number[]): void {
    if (!nv || nv.volumes.length === 0) return;
    const at = crosshairFraction([mm[0], mm[1], mm[2]], shownTransform, (p) => nv!.model.mm2scene(p));
    if (at) nv.crosshairPos = at;
  }

  /** Recompute the overlay's range for the frame on screen and report it. */
  async function reportOverlayRange(report = true): Promise<void> {
    if (!nv || !hasOverlay()) return;
    // The load takes a header cal_min/cal_max as its "robust" range when
    // the file has one (dcm2niix can carry the DICOM window, which FIRE
    // writes in stored units), so the range is recomputed here. NiiVue's own
    // percentiles come from a 1000-bin histogram that falls back to the full
    // range when a few outliers put most voxels into one bin.
    await nv.recalculateCalMinMax(1);
    if (!report) return;
    const v = nv.volumes[1];
    const lo = Number(v?.globalMin);
    const hi = Number(v?.globalMax);
    if (!(Number.isFinite(lo) && Number.isFinite(hi) && hi > lo)) return;
    const { robust, median } = volumeFrameStats(v);
    onOverlayRange?.(lo, hi, robust ? robust[0] : lo, robust ? robust[1] : hi, loadedOverlayKey, median);
  }

  /** Put the parent's window back on the overlay: a load or frame change recomputes
   *  NiiVue's own, and a window the parent kept does not change the props. */
  async function applyWindow(): Promise<void> {
    const lo = calMin;
    const hi = calMax;
    if (!nv || !hasOverlay() || lo === null || hi === null || !(hi > lo)) return;
    await nv
      .setVolume(1, { calMin: lo, calMax: hi })
      .catch((err: unknown) => console.error("setVolume(window) failed:", err));
  }

  /** The 4D layer (0 base, 1 overlay) not on its asked-for frame, and that frame. */
  function frameToChange(): { index: number; id: string; want: number } | null {
    const asks: [number, string | null, string | null][] = [
      [volumeFrame, volume?.name ?? null, loadedAnatomicalKey],
      [overlayFrame, overlay?.name ?? null, loadedOverlayKey],
    ];
    for (let index = 0; index < asks.length; index++) {
      const [frame, asked, loaded] = asks[index];
      const layer = nv?.volumes[index];
      // A layer being replaced keeps the frame it has.
      if (!layer?.id || (layer.nFrame4D ?? 1) < 2 || asked !== loaded) continue;
      const want = clampFrame(frame, layer.nFrame4D ?? 1);
      if ((layer.frame4D ?? 0) !== want) return { index, id: layer.id, want };
    }
    return null;
  }

  /** Bring the 4D layers on screen to their asked-for frames, one frame change
   *  at a time: NiiVue's GPU update returns early while another runs. */
  async function followFrame(): Promise<void> {
    if (frameLoopRunning) return;
    frameLoopRunning = true;
    try {
      for (let next = frameToChange(); nv && next; next = frameToChange()) {
        changingFrame = true;
        try {
          await nv.setFrame4D(next.id, next.want);
        } finally {
          changingFrame = false;
        }
        if (next.index === 1) {
          await reportOverlayRange();
          await applyWindow();
        }
      }
    } catch (err: unknown) {
      console.error("setFrame4D failed:", err);
    } finally {
      frameLoopRunning = false;
    }
  }

  $effect(() => {
    void overlayFrame;
    void volumeFrame;
    if (!nv || !ready) return;
    void followFrame();
  });

  $effect(() => {
    void reloadTick;
    if (!nv || !ready) return;

    const anatomicalKey = volume?.name ?? null;
    const overlayKey = overlay?.name ?? null;
    const overlayFile = overlay?.niftiFile ?? null;
    const roiKey = roi?.name ?? null;
    const bandKey = bandName && bandColormap ? bandName : null;

    const transform = display;
    const dk = displayKey;
    const needsReload =
      anatomicalKey !== loadedAnatomicalKey ||
      overlayKey !== loadedOverlayKey ||
      roiKey !== loadedRoiKey ||
      bandKey !== loadedBandKey ||
      dk !== loadedDisplayKey;

    // What was asked for is on screen, so an earlier failure no longer applies.
    if (!needsReload) onLoaded?.();

    if (needsReload && volume) {
      const layers: {
        url: File;
        name: string;
        colormap?: string;
        opacity?: number;
        atlasOutline?: number;
        isLegendVisible?: boolean;
        isColorbarVisible?: boolean;
      }[] = [{ url: volume.niftiFile, name: volume.name, isColorbarVisible: baseColorbar }];
      if (overlay) {
        layers.push({
          url: overlay.niftiFile,
          // Use the short label (e.g. "NAA_CRLB") rather than the full
          // sequence-prefixed array name — that's what surfaces in NiiVue
          // tooltips / colorbars.
          name: overlay.label,
          colormap: overlayColormap(),
          opacity: overlayOpacity,
          isColorbarVisible: true,
        });
      }
      if (roi && roiColormap) {
        layers.push({
          url: roi.niftiFile,
          name: "ROI",
          colormap: roiColormap,
          opacity: 1,
          atlasOutline: 1,
          isLegendVisible: false,
          isColorbarVisible: false,
        });
      }
      if (bandFile && bandKey) {
        layers.push({
          url: bandFile,
          name: "profile",
          colormap: bandColormap,
          // A band one voxel wide has no interior to drop, so it is tinted, not outlined.
          opacity: 0.45,
          isLegendVisible: false,
          isColorbarVisible: false,
        });
      }
      const request = ++loadsStarted;
      startedAnatomicalKey = anatomicalKey;
      startedOverlayKey = overlayKey;
      startedRoiKey = roiKey;
      startedBandKey = bandKey;
      startedDisplayKey = dk;
      const files = Promise.all(layers.map((l) => shownFile(l.url, transform, dk)));
      // A load overtaken before its turn is dropped.
      const handed = loadQueue.then(async () => {
        const urls = await files;
        if (request !== loadsStarted || !nv) return false;
        const bytes = urls.reduce((n, f) => n + f.size, 0);
        await span(
          "display volumes",
          () => nv!.loadVolumes(layers.map((l, i) => ({ ...l, url: urls[i] }))),
          () => request !== loadsStarted,
          { files: urls.length, bytes },
        );
        return true;
      });
      loadQueue = handed.catch(() => undefined);
      loadsInFlight++;
      // Registered first, so it runs before the handlers below.
      const settled = () => {
        loadsInFlight--;
      };
      handed.then(settled, settled);
      handed
        .then(async (loaded) => {
          if (!loaded || !nv) return;
          // Loads end in the order they started; this guards the bookkeeping.
          if (request < shownLoad) return;
          shownLoad = request;
          loadedAnatomicalKey = anatomicalKey;
          loadedOverlayKey = overlayKey;
          loadedRoiKey = roiKey;
          loadedBandKey = bandKey;
          loadedBandIndex = bandKey !== null ? layers.length - 1 : -1;
          loadedDisplayKey = dk;
          shownTransform = transform;
          shownToWorld = transform ? invertAffine4(transform) : null;
          // Not what is asked for now. Unless a newer load for it is under way,
          // the request was taken as on screen already while this load ran.
          const nowAnatomical = volume?.name ?? null;
          const nowOverlay = overlay?.name ?? null;
          const nowRoi = roi?.name ?? null;
          const nowBand = band && bandColormap ? band.name : null;
          if (
            anatomicalKey !== nowAnatomical ||
            overlayKey !== nowOverlay ||
            roiKey !== nowRoi ||
            bandKey !== nowBand ||
            dk !== displayKey
          ) {
            if (
              startedAnatomicalKey !== nowAnatomical ||
              startedOverlayKey !== nowOverlay ||
              startedRoiKey !== nowRoi ||
              startedBandKey !== nowBand ||
              startedDisplayKey !== displayKey
            ) {
              reloadTick++;
            }
            return;
          }
          onLoaded?.();
          scaleCrosshairToFov();
          if (bandKey !== null) void showBand();
          // A 4D base image starts on frame 0.
          void followFrame();
          // Shown by the range recalculation below, which updates the GPU.
          const layer = overlayKey !== null ? nv!.volumes[1] : undefined;
          if (layer && (layer.nFrame4D ?? 1) > 1) layer.frame4D = clampFrame(overlayFrame, layer.nFrame4D ?? 1);
          if (crosshairPlaced) {
            // NiiVue keeps the crosshair's fraction of the scene, which is
            // another place when the new volumes span another box.
            placeCrosshair(transform);
          } else if (!overlay) {
            onOverlayValue?.(null, null);
          }
          if (overlayKey === null) return;
          // The overlay the parent has a range for, loaded again with another layer
          // beside it (ROI, profile), keeps the parent's window.
          const sameOverlay = overlayFile === reportedOverlayFile && dk === reportedDisplayKey;
          await reportOverlayRange(!sameOverlay);
          if (!sameOverlay && request === shownLoad) {
            reportedOverlayFile = overlayFile;
            reportedDisplayKey = dk;
          }
          if (request === shownLoad) await applyWindow();
        })
        .catch((err: unknown) => {
          console.error("loadVolumes failed:", err);
          // A request that was left or overtaken says nothing about the image asked for now.
          if (request < shownLoad) return;
          if (
            anatomicalKey !== (volume?.name ?? null) ||
            overlayKey !== (overlay?.name ?? null) ||
            roiKey !== (roi?.name ?? null) ||
            bandKey !== (band && bandColormap ? band.name : null) ||
            dk !== displayKey
          )
            return;
          const what = overlay ? `${volume.name} with ${overlay.label}` : volume.name;
          onLoadError?.(`Could not display ${what}: ${err instanceof Error ? err.message : String(err)}`);
        });
    } else if (hasOverlay() && overlay) {
      // Opacity-only update — adjust the overlay layer in place.
      nv.setVolume(1, { opacity: overlayOpacity }).catch((err: unknown) =>
        console.error("setVolume(opacity) failed:", err),
      );
    }
  });

  const SLICE_TYPES: Record<ViewMode, number> = {
    multi: SLICE_TYPE.MULTIPLANAR,
    planes: SLICE_TYPE.MULTIPLANAR,
    axial: SLICE_TYPE.AXIAL,
    coronal: SLICE_TYPE.CORONAL,
    sagittal: SLICE_TYPE.SAGITTAL,
    render: SLICE_TYPE.RENDER,
  };

  $effect(() => {
    const type = SLICE_TYPES[viewMode];
    // The render tile whatever the canvas shape, or none.
    const render = viewMode === "planes" ? SHOW_RENDER.NEVER : SHOW_RENDER.ALWAYS;
    if (!nv || !ready) return;
    nv.showRender = render;
    nv.sliceType = type;
  });

  $effect(() => {
    const r = radiological;
    if (!nv || !ready) return;
    nv.isRadiological = r;
  });

  $effect(() => {
    const c = colorbar;
    if (!nv || !ready) return;
    nv.isColorbarVisible = c;
  });

  // Toggle trilinear (smooth) / nearest interpolation when the prop changes.
  $effect(() => {
    if (!nv || !ready) return;
    if (typeof nv.volumeIsNearestInterpolation !== "undefined") {
      nv.volumeIsNearestInterpolation = !smooth;
      nv.drawScene?.();
    }
  });

  // Apply the intensity window. cal_min/cal_max are what NiiVue maps the
  // colormap across, so this is contrast and brightness for the overlay.
  $effect(() => {
    const lo = calMin;
    const hi = calMax;
    if (!nv || !ready || !hasOverlay()) return;
    if (lo === null || hi === null || !(hi > lo)) return;
    nv.setVolume(1, { calMin: lo, calMax: hi }).catch((err: unknown) =>
      console.error("setVolume(window) failed:", err),
    );
  });

  // Update the overlay colormap in place when the selection (or overlay)
  // changes, without reloading the volumes.
  $effect(() => {
    const cm = overlayColormap(); // tracks `colormap` and `overlay`
    if (!nv || !ready || !hasOverlay()) return;
    nv.setVolume(1, { colormap: cm }).catch((err: unknown) => console.error("setVolume(colormap) failed:", err));
  });
</script>

<div class="brain">
  <canvas bind:this={canvas}></canvas>
  {#if !volume}
    <div class="overlay-msg">no anatomical loaded</div>
  {/if}
</div>

<style>
  .brain {
    position: relative;
    width: 100%;
    height: 100%;
    min-height: 400px;
    background: #0a0a0a;
    border-radius: 8px;
    overflow: hidden;
  }
  canvas {
    width: 100%;
    height: 100%;
    display: block;
  }
  .overlay-msg {
    position: absolute;
    inset: 0;
    display: flex;
    align-items: center;
    justify-content: center;
    color: #555;
    pointer-events: none;
  }
</style>
