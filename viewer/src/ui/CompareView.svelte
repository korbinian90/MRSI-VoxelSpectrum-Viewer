<script lang="ts">
  // The second image view of a map comparison: the base image with the map of
  // another source that pairs with the selected one, shown only when both maps
  // sit on one grid. Its crosshair follows the first view's and its picks go to
  // the same handler; the window comes from the parent, shared by both maps.
  import { untrack } from "svelte";
  import type { AnatomicalVolume } from "../ingest/anatomical";
  import { readNiftiGrid } from "../ingest/nifti";
  import type { MetaboliteMap } from "../ingest/map";
  import BrainView, { type PickedVoxel, type ViewMode } from "./BrainView.svelte";
  import { fmtMapReading } from "./format";
  import { sameGrid, scaleMismatch, type ComparedMap, type WindowStats } from "./mapCompare";
  import type { MapSource } from "./mapSources";
  import { autoMapWindow } from "./mapWindow";
  import ViewCaption from "./ViewCaption.svelte";

  let {
    volume,
    volumeFrame = 0,
    overlayOpacity,
    colormap,
    smooth,
    radiological,
    colorbar,
    baseColorbar,
    viewMode,
    display,
    calMin,
    calMax,
    crosshairMm,
    source,
    pair,
    reference,
    referenceMedian,
    fieldT,
    load,
    onVoxelPick,
    onStats,
  }: {
    volume: AnatomicalVolume | null;
    volumeFrame?: number;
    overlayOpacity: number;
    colormap: string;
    smooth: boolean;
    radiological: boolean;
    colorbar: boolean;
    baseColorbar: boolean;
    viewMode: ViewMode;
    display: Float64Array | null;
    calMin: number | null;
    calMax: number | null;
    crosshairMm: readonly number[] | null;
    /** The source compared with. */
    source: MapSource;
    /** Its map that pairs with the selected one, or why there is none. */
    pair: ComparedMap;
    /** The selected map, shown in the first view. */
    reference: MetaboliteMap | null;
    /** Median of the selected map's non-zero voxels. */
    referenceMedian: number | null;
    fieldT: number | null;
    load: (name: string, label: string) => Promise<MetaboliteMap>;
    onVoxelPick: (v: PickedVoxel) => void;
    /** The compared map's window statistics while it is shown, else null. */
    onStats: (stats: (WindowStats & { name: string }) | null) => void;
  } = $props();

  let map = $state<MetaboliteMap | null>(null);
  let loadError = $state<string | null>(null);
  let displayError = $state<string | null>(null);
  /** Whether the two maps of a pair, keyed by both names, share one grid. */
  let grid = $state<{ of: string; same: boolean } | null>(null);
  let reading = $state<{ map: string | null; value: number | null } | null>(null);
  let median = $state<{ of: string; value: number | null } | null>(null);

  // The pair object is made anew whenever the parent recomputes it; its map is what counts.
  const pairName = $derived(pair.name);
  const pairLabel = $derived(pair.name !== null ? pair.label : "");

  $effect(() => {
    const name = pairName;
    const label = pairLabel;
    const read = load;
    if (name === null) {
      map = null;
      loadError = null;
      return;
    }
    if (untrack(() => map)?.name === name) return;
    loadError = null;
    let cancelled = false;
    read(name, label)
      .then((m) => {
        if (!cancelled) map = m;
      })
      .catch((e: unknown) => {
        if (cancelled) return;
        map = null;
        loadError = `${label} of ${source.label} could not be read: ${e instanceof Error ? e.message : String(e)}`;
      });
    return () => {
      cancelled = true;
    };
  });

  const pairKey = $derived(reference && map && map.name === pairName ? `${reference.name}|${map.name}` : null);

  $effect(() => {
    const key = pairKey;
    const a = reference;
    const b = map;
    if (!key || !a || !b || untrack(() => grid)?.of === key) return;
    let cancelled = false;
    Promise.all([readNiftiGrid(a.niftiFile), readNiftiGrid(b.niftiFile)])
      .then(([ga, gb]) => {
        if (!cancelled) grid = { of: key, same: sameGrid(ga, gb) };
      })
      .catch(() => {
        if (!cancelled) grid = { of: key, same: false };
      });
    return () => {
      cancelled = true;
    };
  });

  const overlay = $derived(pairKey && grid?.of === pairKey && grid.same ? map : null);

  $effect(() => {
    if (!overlay) onStats(null);
  });

  const mismatch = $derived(
    overlay && median?.of === overlay.name ? scaleMismatch(referenceMedian, median.value) : null,
  );

  const note = $derived.by((): string | null => {
    if (pair.name === null) return pair.reason;
    if (loadError) return loadError;
    if (displayError) return displayError;
    if (!pairKey || grid?.of !== pairKey) return `Reading ${pair.label} of ${source.label}...`;
    if (!grid.same)
      return `${pair.label} of ${source.label} is not on the grid of the selected map, so the two are not compared.`;
    if (mismatch !== null)
      return `Its values run about ${mismatch >= 1 ? mismatch.toPrecision(2) : `1/${(1 / mismatch).toPrecision(2)}`} times those of the selected map: other units? One window cannot suit both.`;
    return null;
  });

  const value = $derived(overlay && reading?.map === overlay.name ? reading.value : null);
</script>

<div class="compare">
  <BrainView
    {volume}
    {volumeFrame}
    {overlay}
    {overlayOpacity}
    {colormap}
    {smooth}
    {radiological}
    {colorbar}
    {baseColorbar}
    {viewMode}
    {display}
    {crosshairMm}
    calMin={overlay ? calMin : null}
    calMax={overlay ? calMax : null}
    {onVoxelPick}
    onLoadError={(message) => (displayError = message)}
    onLoaded={() => (displayError = null)}
    onOverlayValue={(v, name) => (reading = { map: name, value: v })}
    onOverlayRange={(lo, hi, robustLo, robustHi, name, med) => {
      const m = overlay;
      if (name === null || !m || name !== m.name) return;
      const auto = autoMapWindow(name, [robustLo, robustHi], med, fieldT, m.source);
      median = { of: name, value: med };
      onStats({ name, range: [Math.min(lo, auto[0]), Math.max(hi, auto[1])], auto, median: med });
    }}
  />
  <ViewCaption
    source={source.label}
    label={pair.name !== null ? pair.label : null}
    value={overlay && crosshairMm ? fmtMapReading(value, overlay.name, overlay.unit) : null}
  />
  {#if note}<p class="view-note">{note}</p>{/if}
</div>

<style>
  .compare {
    position: relative;
    height: 100%;
  }
  .view-note {
    position: absolute;
    left: 0.6rem;
    right: 0.6rem;
    bottom: 0.6rem;
    margin: 0;
    padding: 0.3rem 0.5rem;
    border-radius: 4px;
    background: rgba(20, 20, 24, 0.85);
    color: #e0b060;
    font-size: 0.8rem;
    pointer-events: none;
  }
</style>
