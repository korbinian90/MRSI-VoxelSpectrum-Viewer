<script lang="ts">
  // The profile panel under the brain view: its settings, the plot of the map
  // along one axis of the spectra grid or a line drawn on the brain, and the CSV. Hovering a point marks
  // its voxels on the brain, clicking it moves the crosshair there.
  import { onMount } from "svelte";
  import uPlot from "uplot";
  import "uplot/dist/uPlot.min.css";
  import type { Vec3 } from "../ingest/affine";
  import type { Grid } from "../ingest/mrsiFrame";
  import { axisName, profileCsv, type Axis, type Profile, type Spread } from "../ingest/profile";
  import { downloadBlob } from "./download";
  import { PLOT_COLOURS, type Theme } from "./plotStyle";
  import { SLOT } from "./spectrumSeries";
  import ToggleButton from "./ToggleButton.svelte";

  let {
    profile,
    grid,
    mapName,
    through,
    axis = $bindable(),
    free = $bindable(false),
    spread = $bindable(),
    fittedOnly = $bindable(),
    fromZero = $bindable(),
    roiAvailable = false,
    theme = "dark",
    onhover,
    onpick,
    onclose,
  }: {
    /** The profile to plot; null while it lacks a crosshair or a map. */
    profile: Profile | null;
    grid: Grid;
    mapName: string;
    /** The crosshair voxel on the grid; null before a pick. */
    through: Vec3 | null;
    axis: Axis;
    /** Along a line drawn on the brain instead of a grid axis. */
    free?: boolean;
    spread: Spread;
    fittedOnly: boolean;
    fromZero: boolean;
    roiAvailable?: boolean;
    theme?: Theme;
    /** The point under the pointer, by its index along the axis; null when it leaves. */
    onhover?: (index: number | null) => void;
    /** A click on the point at this index along the axis. */
    onpick?: (index: number) => void;
    onclose?: () => void;
  } = $props();

  /** Points of an average over fewer voxels are drawn faint. */
  const FEW = 5;
  const HEIGHT = 150;
  const SPREADS: [Spread, string][] = [
    ["line", "line"],
    ["band3", "band 3 x 3"],
    ["band5", "band 5 x 5"],
    ["slice", "whole slice"],
    ["roi", "ROI"],
  ];
  let container: HTMLDivElement;
  let plot: uPlot | null = null;

  const averaged = $derived(!free && spread !== "line");
  const name = $derived(free ? "the drawn line" : axisName(grid.affine, axis));
  const xLabel = $derived(free ? "distance along the line, mm" : `${name}, mm`);
  const where = $derived.by(() => {
    if (free) {
      const p = profile;
      return p
        ? `${(p.positions[p.positions.length - 1] - p.positions[0]).toFixed(0)} mm of voxels`
        : "drag a line on the brain";
    }
    const at = through ? `voxel (${through.join(", ")})` : null;
    switch (spread) {
      case "line":
        return at ? `through ${at}` : "click a voxel on the brain";
      case "band3":
      case "band5":
        return at
          ? `mean of the ${spread === "band3" ? "3 x 3" : "5 x 5"} band around ${at}`
          : "click a voxel on the brain";
      case "slice":
        return "mean of each slice";
      case "roi":
        return "ROI mean per slice";
    }
  });
  const heading = $derived(`${mapName} along ${name}, ${where}${fittedOnly ? " (fitted voxels)" : ""}`);

  function draw(): void {
    plot?.destroy();
    plot = null;
    if (!container || !profile) return;
    const p = profile;
    const colours = PLOT_COLOURS[theme];
    const stroke = SLOT[0][theme === "light" ? 1 : 0];
    const axisStyle = { stroke: colours.axis, grid: { stroke: colours.grid }, ticks: { stroke: colours.grid } };
    // Only the stretch with values, in ascending mm: the axis may run against
    // the world direction.
    const withValue = p.values.map((v, i) => (Number.isFinite(v) ? i : -1)).filter((i) => i >= 0);
    if (withValue.length === 0) return;
    const lo = Math.min(...withValue);
    const hi = Math.max(...withValue);
    const order = Array.from({ length: hi - lo + 1 }, (_, k) => lo + k).sort((a, b) => p.positions[a] - p.positions[b]);
    const val = (i: number) => (Number.isFinite(p.values[i]) ? p.values[i] : null);
    const x = order.map((i) => p.positions[i]);
    const y = order.map((i) => (averaged && p.counts[i] < FEW ? null : val(i)));
    const few = order.map((i) => (averaged && p.counts[i] < FEW ? val(i) : null));
    const sdHi = order.map((i) => (Number.isFinite(p.sd[i]) ? p.values[i] + p.sd[i] : null));
    const sdLo = order.map((i) => (Number.isFinite(p.sd[i]) ? p.values[i] - p.sd[i] : null));
    const mark = !free && spread !== "slice" && spread !== "roi" && through ? p.positions[through[axis]] : null;
    const faint = `${stroke}66`;
    plot = new uPlot(
      {
        width: container.clientWidth || 600,
        height: HEIGHT,
        cursor: { y: false, drag: { x: false, y: false }, points: { size: 8 } },
        legend: { show: false },
        scales: {
          x: { time: false },
          y: {
            range: (_u, min, max) => {
              // From 0: the range takes in zero and is padded only away from it.
              const hi = fromZero ? Math.max(0, max) : max;
              const lo = fromZero ? Math.min(0, min) : min;
              const pad = 0.05 * (hi - lo || Math.abs(hi) || Math.abs(lo) || 1);
              return [fromZero && min >= 0 ? 0 : lo - pad, fromZero && max <= 0 && min < 0 ? 0 : hi + pad];
            },
          },
        },
        axes: [
          { ...axisStyle, label: xLabel },
          { ...axisStyle, size: 60 },
        ],
        series: [
          { label: "mm" },
          // Points always shown: uPlot hides them on a dense axis, which would hide a lone value.
          { label: mapName, stroke, width: 1.5, points: { show: true, size: 5 }, spanGaps: false },
          {
            label: `fewer than ${FEW} voxels`,
            stroke: faint,
            width: 0,
            points: { show: true, size: 5, stroke: faint, fill: faint },
          },
          { label: "+SD", stroke: "transparent", points: { show: false } },
          { label: "-SD", stroke: "transparent", points: { show: false } },
        ],
        bands: [{ series: [3, 4], fill: `${stroke}22` }],
        hooks: {
          draw: [
            (u: uPlot) => {
              const xv = mark === null ? NaN : u.valToPos(mark, "x", true);
              if (!Number.isFinite(xv)) return;
              const ctx = u.ctx;
              ctx.save();
              ctx.strokeStyle = colours.ref;
              ctx.setLineDash([3, 3]);
              ctx.beginPath();
              ctx.moveTo(xv, u.bbox.top);
              ctx.lineTo(xv, u.bbox.top + u.bbox.height);
              ctx.stroke();
              ctx.restore();
            },
          ],
          setCursor: [
            (u: uPlot) => {
              // Only a point with a value: the axis also holds the gaps between them.
              const k = u.cursor.idx;
              const i = k === null || k === undefined ? null : order[k];
              hovered = i !== null && p.counts[i] > 0 && Number.isFinite(p.values[i]) ? i : null;
              onhover?.(hovered);
            },
          ],
        },
      },
      [x, y, few, sdHi, sdLo],
      container,
    );
  }

  /** The point under the pointer, by its index along the axis. */
  let hovered = $state<number | null>(null);
  const hoverText = $derived.by(() => {
    const p = profile;
    const i = hovered;
    if (!p || i === null || !Number.isFinite(p.values[i])) return "";
    const v = p.values[i].toPrecision(4);
    const sd = Number.isFinite(p.sd[i]) ? ` ± ${p.sd[i].toPrecision(3)}` : "";
    const n = averaged ? `, ${p.counts[i]} voxel${p.counts[i] === 1 ? "" : "s"}` : "";
    return `${p.positions[i].toFixed(1)} mm: ${v}${sd}${n}`;
  });

  $effect(() => {
    void profile;
    void theme;
    void fromZero;
    draw();
  });

  onMount(() => {
    const ro = new ResizeObserver(() => plot?.setSize({ width: container.clientWidth, height: HEIGHT }));
    ro.observe(container);
    return () => {
      ro.disconnect();
      plot?.destroy();
      onhover?.(null);
    };
  });

  function onClick(): void {
    if (hovered !== null) onpick?.(hovered);
  }

  function saveCsv(): void {
    if (!profile) return;
    const at = spread === "slice" || spread === "roi" ? spread : through ? `x${through.join("_")}_${spread}` : "";
    downloadBlob(
      profileCsv(profile, xLabel, mapName),
      (free ? `profile_${mapName}_line.csv` : `profile_${mapName}_${"xyz"[axis]}_${at}.csv`).replace(/[^\w.+-]+/g, "_"),
      "text/csv",
    );
  }
</script>

<div class="profile">
  <div class="head">
    <span class="title">Profile · {heading}</span>
    <button
      type="button"
      class="close"
      onclick={() => onclose?.()}
      title="Hide the profile"
      aria-label="Hide the profile"
    >
      ×
    </button>
  </div>
  <div class="settings">
    <label title="The axis of the spectra grid the profile runs along (keys X, Y, Z)">
      Along
      <select
        bind:value={
          () => (free ? "free" : axis),
          (v: Axis | "free") => {
            free = v === "free";
            if (v !== "free") axis = v;
          }
        }
      >
        {#each [0, 1, 2] as const as a}
          <option value={a}>{axisName(grid.affine, a)}</option>
        {/each}
        <option value="free">a line drawn on the brain</option>
      </select>
    </label>
    <label
      title="Which voxels each point averages: the line through the crosshair, a square band around it, the whole slice across the axis, or the ROI's voxels in that slice. The voxels taken are marked on the brain."
    >
      Average
      <select bind:value={spread} disabled={free}>
        {#each SPREADS as [value, label]}
          <option {value} disabled={value === "roi" && !roiAvailable}>{label}</option>
        {/each}
      </select>
    </label>
    <ToggleButton
      active={fittedOnly}
      aria-pressed={fittedOnly}
      onclick={() => (fittedOnly = !fittedOnly)}
      title="Only the fitted voxels: leave out those where the map is zero. Voxels the QC thresholds hide are always left out."
    >
      Fitted only
    </ToggleButton>
    <ToggleButton
      active={fromZero}
      aria-pressed={fromZero}
      onclick={() => (fromZero = !fromZero)}
      title="Start the value axis at zero (off: fit it to the values)"
    >
      From 0
    </ToggleButton>
    <span class="hover">{hoverText}</span>
    <button
      type="button"
      onclick={saveCsv}
      disabled={!profile}
      title="The profile as CSV: index, position in mm, mean, SD and voxel count"
    >
      CSV
    </button>
  </div>
  <!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_static_element_interactions -->
  <div bind:this={container} class="plot" onclick={onClick}></div>
  {#if !profile}
    <p class="empty">
      {free
        ? "Drag a line on the brain; a click still picks a voxel."
        : spread === "roi"
          ? "Load an ROI to average along it."
          : "Click a voxel on the brain to place the profile."}
    </p>
  {/if}
</div>

<style>
  .profile {
    margin-top: 0.5rem;
  }
  .head,
  .settings {
    display: flex;
    gap: 0.5rem;
    align-items: center;
    font-size: 0.8rem;
    margin-bottom: 0.25rem;
  }
  .settings {
    flex-wrap: wrap;
    color: #aaa;
  }
  .title {
    flex: 1;
    color: #bbb;
  }
  .hover {
    flex: 1;
    text-align: right;
    color: #ccc;
    font-variant-numeric: tabular-nums;
  }
  .plot {
    cursor: pointer;
  }
  .empty {
    color: #888;
    font-size: 0.8rem;
    margin: 0.25rem 0;
  }
  select {
    background: #222;
    color: #ddd;
    border: 1px solid #333;
    border-radius: 4px;
    font: inherit;
    font-size: 0.78rem;
  }
  button {
    background: #222;
    color: #bbb;
    border: 1px solid #333;
    border-radius: 4px;
    font: inherit;
    font-size: 0.72rem;
    padding: 0.2rem 0.5rem;
    cursor: pointer;
  }
  .close {
    font-size: 0.9rem;
    padding: 0 0.45rem;
  }
  button:disabled {
    opacity: 0.4;
    cursor: not-allowed;
  }
</style>
