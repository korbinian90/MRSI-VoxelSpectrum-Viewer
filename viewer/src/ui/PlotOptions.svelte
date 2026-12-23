<script lang="ts">
  // The row under the spectrum controls: the ppm window, the developer plot
  // options, loading the spectra into memory, and the figure export settings.
  import type { Nucleus } from "../ingest/nucleus";
  import { sizeLabel } from "./format";
  import ToggleButton from "./ToggleButton.svelte";

  let {
    ppmHi = $bindable(),
    ppmLo = $bindable(),
    nucleus,
    devMode,
    fitWindowOn = $bindable(),
    matchPeaksOn = $bindable(),
    matchable,
    onunzoom,
    zeroFillLengths,
    zeroFillRemoved = $bindable(),
    b0DisplayOn,
    b0Offered,
    b0Title,
    onb0,
    onDiskBytes,
    preloading,
    preloaded,
    onpreload,
    title = $bindable(),
    lineWidth = $bindable(),
    fontSize = $bindable(),
    pngScale = $bindable(),
    lightTheme = $bindable(),
    showFigureSpecs = $bindable(),
  }: {
    /** Manual ppm window; null for automatic. */
    ppmHi: number | null;
    ppmLo: number | null;
    nucleus: Nucleus;
    devMode: boolean;
    fitWindowOn: boolean;
    matchPeaksOn: boolean;
    /** Two spectra or fitted windows are checked to match. */
    matchable: boolean;
    /** Drop the signal range dragged on the plot. */
    onunzoom: () => void;
    /** Measured and stored points of the zero-filled spectra shown ("840 of 1024"), empty
     *  when none shown is; null for a study without zero-filling. */
    zeroFillLengths: string | null;
    zeroFillRemoved: boolean;
    b0DisplayOn: boolean;
    /** The display B0 correction has a field and something on screen to shift. */
    b0Offered: boolean;
    b0Title: string;
    onb0: () => void;
    /** Size of the spectra read from their files at every pick; null when none are. */
    onDiskBytes: number | null;
    preloading: boolean;
    /** The spectra were read into memory earlier; with none left on disk the button shows it, done. */
    preloaded: boolean;
    onpreload: () => void;
    title: string;
    lineWidth: number;
    fontSize: number;
    pngScale: number;
    lightTheme: boolean;
    /** The figure-export settings are expanded. */
    showFigureSpecs: boolean;
  } = $props();

  // The size read last keeps the done button as wide as it was.
  let lastBytes = $state(0);
  $effect(() => {
    if (onDiskBytes !== null) lastBytes = onDiskBytes;
  });
</script>

<div class="figure-row">
  <label class="num-input">
    ppm hi
    <input type="number" step="0.1" bind:value={ppmHi} placeholder="auto" />
  </label>
  <label class="num-input">
    ppm lo
    <input type="number" step="0.1" bind:value={ppmLo} placeholder="auto" />
  </label>
  {#if nucleus === "1H" && devMode}
    <ToggleButton
      active={fitWindowOn}
      aria-pressed={fitWindowOn}
      onclick={() => (fitWindowOn = !fitWindowOn)}
      title="Restrict the view to the model fit window [4.1, 1.8] ppm."
    >
      FIT-WINDOW
    </ToggleButton>
    <ToggleButton
      active={matchPeaksOn}
      aria-pressed={matchPeaksOn}
      disabled={!matchable && !matchPeaksOn}
      onclick={() => {
        matchPeaksOn = !matchPeaksOn;
        onunzoom();
      }}
      title="Scale each spectrum and fitted window, and the fitter series that go with it, so that its peak within the visible ppm range matches the first one's; the factor shows in the legend. Off: every series at its true amplitude."
    >
      MATCH PEAKS
    </ToggleButton>
    <ToggleButton active={b0DisplayOn} aria-pressed={b0DisplayOn} disabled={!b0Offered} onclick={onb0} title={b0Title}>
      B0 correction (display)
    </ToggleButton>
  {/if}
  {#if zeroFillLengths !== null}
    <ToggleButton
      active={zeroFillRemoved}
      aria-pressed={zeroFillRemoved}
      disabled={zeroFillLengths === ""}
      onclick={() => (zeroFillRemoved = !zeroFillRemoved)}
      title={zeroFillLengths === ""
        ? "None of the spectra shown is zero-filled."
        : "Show the full spectra without the zeros appended to their FIDs. The zeros hold no signal, they only interpolate the spectrum. Off: with the zeros. Fitted windows, fits and baselines are always shown as stored."}
    >
      REMOVE ZERO-FILLING
    </ToggleButton>
    {#if zeroFillLengths}<span class="lengths">{zeroFillLengths} points</span>{/if}
  {/if}
  {#if onDiskBytes !== null || preloaded}
    <ToggleButton
      disabled={preloading || onDiskBytes === null}
      onclick={onpreload}
      title="The spectra are read from their files at every voxel pick, which keeps memory low but is slow when the files sit on a network share. Load them into memory once instead."
    >
      <!-- Both labels take one cell, so the button keeps the wider one's width. -->
      <span class="stack">
        <span class:off={!preloading}>Loading spectra</span>
        <span class:off={preloading || onDiskBytes === null}>Load spectra ({sizeLabel(onDiskBytes ?? lastBytes)})</span>
        <span class:off={preloading || onDiskBytes !== null}>Spectra in memory</span>
      </span>
    </ToggleButton>
  {/if}
  <ToggleButton
    active={showFigureSpecs}
    aria-pressed={showFigureSpecs}
    aria-expanded={showFigureSpecs}
    onclick={() => (showFigureSpecs = !showFigureSpecs)}
    title="Figure export settings: title, line width, font size, PNG scale, light theme."
  >
    FIGURE
  </ToggleButton>
  {#if showFigureSpecs}
    <label class="title-input">
      Title
      <input type="text" bind:value={title} placeholder="(voxel coordinates)" maxlength="120" />
    </label>
    <label class="slider-input">
      Line ×
      <input type="range" min="0.5" max="3" step="0.25" bind:value={lineWidth} />
      <span class="value">{lineWidth.toFixed(2)}</span>
    </label>
    <label class="slider-input">
      Font
      <input type="range" min="8" max="20" step="1" bind:value={fontSize} />
      <span class="value">{fontSize}</span>
    </label>

    <label class="dpi-input">
      PNG ×
      <select bind:value={pngScale}>
        <option value={1}>1</option>
        <option value={2}>2</option>
        <option value={3}>3</option>
        <option value={4}>4</option>
      </select>
    </label>
    <ToggleButton
      active={lightTheme}
      aria-pressed={lightTheme}
      onclick={() => (lightTheme = !lightTheme)}
      title="Light theme for figure export — white background, dark labels, print-friendly palette."
    >
      LIGHT
    </ToggleButton>
  {/if}
</div>

<style>
  .lengths {
    color: #aaa;
    font-size: 0.85rem;
    white-space: nowrap;
  }
  /* Second row of spectrum controls: figure-export-specific options
     (title, ppm window, line/font sliders, trace visibility). Sits flush
     under .spectrum-controls so the brain-controls column doesn't stretch. */
  .figure-row {
    display: flex;
    flex-wrap: wrap;
    gap: 0.5rem 0.9rem;
    align-items: center;
    background: #1a1a1a;
    border-radius: 6px;
    padding: 0.4rem 0.75rem;
    color: #aaa;
    font-size: 0.78rem;
  }
  .figure-row input[type="text"],
  .figure-row input[type="number"] {
    background: #222;
    color: #eee;
    border: 1px solid #333;
    border-radius: 4px;
    font: inherit;
    padding: 0.15rem 0.4rem;
  }
  .figure-row input[type="text"] {
    width: 14rem;
  }
  .figure-row input[type="number"] {
    width: 4.5rem;
  }
  .figure-row input[type="range"] {
    width: 5rem;
    vertical-align: middle;
  }
  .figure-row label {
    display: inline-flex;
    align-items: center;
    gap: 0.35rem;
  }
  .figure-row .value {
    font-variant-numeric: tabular-nums;
    color: #ccc;
    min-width: 1.8rem;
    text-align: right;
  }

  .stack {
    display: inline-grid;
  }
  .stack > * {
    grid-area: 1 / 1;
  }
  .stack > .off {
    visibility: hidden;
  }
  .figure-row select {
    background: #222;
    color: #eee;
    border: 1px solid #333;
    border-radius: 4px;
    font: inherit;
    padding: 0.1rem 0.3rem;
  }
</style>
