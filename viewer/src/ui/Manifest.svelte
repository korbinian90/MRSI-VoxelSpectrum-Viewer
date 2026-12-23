<script lang="ts">
  // What the ingest found in the study: series counts, the LCModel load and what was left out.
  import type { ClassifiedStudy } from "../ingest/classify";
  import type { LcmodelStudyLoad } from "../ingest/lcmodelStudy";
  import type { Nucleus } from "../ingest/nucleus";
  import { fmtMm, summarise } from "./format";

  let {
    study,
    cubes,
    lcmodel,
    unused,
    nucleus,
    repCount,
    channels,
  }: {
    study: ClassifiedStudy;
    /** Spectra cubes loaded. */
    cubes: number;
    /** What a Part1 / LCModel ingest placed; null for every other layout. */
    lcmodel: LcmodelStudyLoad | null;
    /** .coord files left unread because the study ships spectroscopy series. */
    unused: number;
    nucleus: Nucleus;
    repCount: number;
    /** Receive channels the spectra load as series of their own; 0 for none. */
    channels: number;
  } = $props();
</script>

<section class="manifest">
  <h2>Manifest</h2>
  <ul>
    <li>{study.anatomicals.size} anatomical series</li>
    <li>
      {study.maps.size} metabolite map series
    </li>
    <li>
      {#if lcmodel}
        {cubes} series from {lcmodel.voxels} of {lcmodel.files}
        LCModel voxel fits (<code>.coord</code>)
      {:else}
        {cubes}/{study.spectra.size} spectroscopy cubes loaded
      {/if}
    </li>
    {#if lcmodel}
      <li>
        {lcmodel.geometry.dims.join(" × ")} grid,
        {#if lcmodel.geometry.voxelMm}
          {fmtMm(lcmodel.geometry.voxelMm)} mm voxels
        {:else}
          <strong>voxel size unknown</strong> — index grid, not scanner space
        {/if}
        <span class="muted">(from {lcmodel.geometry.source})</span>
      </li>
      {#if lcmodel.geometry.placedBy}
        <li class="muted">placed by {lcmodel.geometry.placedBy}</li>
      {/if}
      {#each lcmodel.archives as a (a)}
        <li class="muted">
          {a.coords} <code>.coord</code> from {a.name}{a.duplicates > 0
            ? `, ${a.duplicates} more already read under the same name`
            : ""}
        </li>
      {/each}
      {#if lcmodel.skipped.length > 0}
        <li class="alert">
          {lcmodel.skipped.length}
          <code>.coord</code> skipped: {summarise(lcmodel.skipped)}
        </li>
      {/if}
      {#if lcmodel.notes.length > 0}
        <li class="alert">{summarise(lcmodel.notes)}</li>
      {/if}
    {/if}
    {#if nucleus !== "1H" || repCount > 1 || channels > 0}
      <li>
        {nucleus}{repCount > 1 ? `, ${repCount} repetitions` : ""}{channels > 0
          ? `, ${channels} receive channels (combined, and each under Channels)`
          : ""}
      </li>
    {/if}
    {#if unused > 0}
      <li class="alert">
        {unused} LCModel <code>.coord</code> not loaded: this folder also ships spectroscopy series, which are shown instead
      </li>
    {/if}
    {#if !lcmodel && study.lcmodelArchives.length > 0}
      <li class="alert">
        LCModel <code>.coord</code> archives not read: {summarise(study.lcmodelArchives.map((cf) => cf.file.name))}
      </li>
    {/if}
    {#if study.unreadable.length > 0}
      <li class="alert">archives not read: {summarise(study.unreadable)}</li>
    {/if}
    {#if study.lcmodelTables.length > 0}
      <li class="muted">
        {study.lcmodelTables.length} LCModel <code>.table</code> (not read)
      </li>
    {/if}
    {#if study.lcmodelParams}
      <li class="muted">Parameters.mat present</li>
    {/if}
    {#if study.gridSidecars.size > 0}
      <li>{study.gridSidecars.size} grid.json sidecars</li>
    {/if}
    {#if study.runRecords}<li>run.json present</li>{/if}
    {#if study.metaJson}<li>meta.json present</li>{/if}
    {#if study.unshown.length > 0}
      <li class="muted">
        {study.unshown.length} spectral maps not shown (per-metabolite or raw curves): {summarise(study.unshown)}
      </li>
    {/if}
    {#if study.ignored > 0}
      <li class="muted">{study.ignored} ignored (.ima/.IceHead/etc.)</li>
    {/if}
  </ul>
</section>

<style>
  .manifest {
    flex: 1 1 18rem;
    align-self: stretch;
    background: #1a1a1a;
    border-radius: 8px;
    padding: 0.75rem 1rem;
    font-size: 0.9rem;
  }
  .manifest h2 {
    margin: 0 0 0.5rem;
    font-size: 1rem;
  }
  .manifest ul {
    margin: 0;
    padding-left: 1.5rem;
  }
  .manifest .muted {
    color: #777;
  }
  .manifest .alert {
    color: #fc6;
  }
</style>
