<script lang="ts">
  // Collapsible list of what produced the loaded study: the processing steps
  // in order, the flags that decide comparability, and what no record says.
  // DICOM series that record their own steps are listed per series, grouped
  // where they share one record, with each absent step and its reason.
  // Renders nothing when no source said anything.
  import { describeStep, originWords } from "../ingest/processingHistory";
  import { hasProvenance, PROVENANCE_SOURCE_LABELS, type ProvenanceRecord } from "../ingest/provenance";
  import { stepDisplay } from "./outwardNames";

  let { record }: { record: ProvenanceRecord | null } = $props();

  const steps = $derived((record?.steps ?? []).map(stepDisplay));

  const series = $derived(
    (record?.series ?? []).map((s) => ({
      members: s.members,
      origin: originWords(s.history.origin),
      version: s.history.version ?? "",
      steps: s.history.steps.map(describeStep),
    })),
  );
  // Said once above the series when they agree, per series when they do not.
  const sharedOrigin = $derived(
    series.length > 0 && series.every((s) => s.origin === series[0].origin) ? series[0].origin : null,
  );
  const sharedVersion = $derived(
    series.length > 0 && series.every((s) => s.version === series[0].version) ? series[0].version : null,
  );

  const flagRows = $derived.by(() => {
    if (!record) return [] as [string, string][];
    const f = record.flags;
    const rows: [string, string][] = [];
    // With per-series records these are stated, or explained, per series.
    if (series.length === 0) {
      if (f.b0Corrected !== undefined) rows.push(["B0 correction", f.b0Corrected ? "yes" : "no"]);
      if (f.waterLipidRemoval) rows.push(["Water and lipid removal", f.waterLipidRemoval]);
      if (f.fitter) rows.push(["Fitter", f.fitter]);
      if (f.basis) rows.push(["Basis set", f.basis]);
    }
    // sharedVersion is null when series disagree, "" when none carries one.
    const version = series.length === 0 || sharedVersion === "" ? f.pipelineVersion : sharedVersion;
    if (version) rows.push(["Pipeline", version]);
    if (sharedOrigin) rows.push(["Produced by", sharedOrigin]);
    if (f.sourceFile) rows.push(["Source file", f.sourceFile]);
    if (f.gitState) rows.push(["Git state", f.gitState]);
    const c = record.concentration;
    if (c) {
      rows.push(["Map unit", c.unit]);
      rows.push([
        "Map scaling",
        c.recorded ? c.method : `${c.method} (not in water_scaling.json; default for the map type)`,
      ]);
      if (c.formula) rows.push(["Scaling formula", c.formula]);
    }
    return rows;
  });
</script>

{#if record && hasProvenance(record)}
  <!-- A popover floats above the page, so opening it moves nothing, and it closes
       on Escape or a click outside while the views stay usable. -->
  <button
    type="button"
    class="prov-btn"
    popovertarget="provenance-panel"
    title="How these spectra and maps were made, from {PROVENANCE_SOURCE_LABELS[record.source]}"
  >
    Provenance
  </button>
  <div id="provenance-panel" class="provenance" popover="auto">
    <header>
      <span>
        Provenance
        <span class="source">from {PROVENANCE_SOURCE_LABELS[record.source]}</span>
      </span>
      <button
        type="button"
        class="close"
        popovertarget="provenance-panel"
        popovertargetaction="hide"
        aria-label="Close provenance"
      >
        &times;
      </button>
    </header>
    {#if steps.length > 0}
      <ol class="steps">
        {#each steps as s}
          <li>
            <span class="method">{s.method}</span>
            {#if s.program}
              <span class="program">{s.program}</span>
            {/if}
            {#if s.details}
              <span class="details">{s.details}</span>
            {/if}
          </li>
        {/each}
      </ol>
    {/if}
    {#if flagRows.length > 0}
      <dl class="flags">
        {#each flagRows as [k, v]}
          <dt>{k}</dt>
          <dd>{v}</dd>
        {/each}
      </dl>
    {/if}
    {#each record.warnings ?? [] as w}
      <p class="warning">{w}</p>
    {/each}
    {#if record.settings?.length}
      <details>
        <summary>Settings of the run</summary>
        <dl class="flags">
          {#each record.settings as s}
            <dt>{s.name}</dt>
            <dd>{s.value} <span class="program">{s.source}</span></dd>
          {/each}
        </dl>
      </details>
    {/if}
    {#each series as s}
      <div class="series">
        <dl class="members">
          {#each s.members as m}
            <dt>{m.role}</dt>
            <dd><code>{m.name}</code></dd>
          {/each}
        </dl>
        {#if s.steps.length > 0}
          <ol class="steps">
            {#each s.steps as st}
              <li class:absent={st.absent}>
                <span class="method">{st.label}:</span>
                <span class="details">{st.text}</span>
              </li>
            {/each}
          </ol>
        {/if}
        {#if (!sharedOrigin && s.origin) || (sharedVersion === null && s.version)}
          <p class="muted">
            {#if !sharedOrigin && s.origin}Produced by {s.origin}.{/if}
            {#if sharedVersion === null && s.version}Pipeline {s.version}.{/if}
          </p>
        {/if}
      </div>
    {/each}
    {#if record.notRecorded.length > 0}
      <p class="muted">Not recorded in this study: {record.notRecorded.join(", ")}.</p>
    {/if}
  </div>
{/if}

<style>
  /* Same look as the toolbar's toggle buttons beside it. */
  .prov-btn {
    background: #222;
    color: #bbb;
    border: 1px solid #333;
    padding: 0.25rem 0.6rem;
    border-radius: 4px;
    font: inherit;
    cursor: pointer;
    text-transform: uppercase;
    letter-spacing: 0.04em;
    font-size: 0.72rem;
    line-height: 1.1;
    user-select: none;
  }
  .prov-btn:hover {
    color: #fff;
    border-color: #555;
  }
  .prov-btn:focus-visible {
    outline: 1px solid #5a86c2;
    outline-offset: 1px;
  }
  .provenance {
    position: fixed;
    inset: auto;
    top: 6rem;
    left: 1rem;
    width: min(38rem, calc(100vw - 2rem));
    max-height: calc(100vh - 8rem);
    overflow: auto;
    margin: 0;
    padding: 0.6rem 0.9rem 0.8rem;
    background: #1a1a1a;
    color: #ddd;
    border: 1px solid #3a3a3a;
    border-radius: 6px;
    box-shadow: 0 8px 28px rgba(0, 0, 0, 0.55);
    font-size: 0.85rem;
  }
  header {
    display: flex;
    justify-content: space-between;
    align-items: baseline;
    gap: 1rem;
    color: #ccc;
  }
  .close {
    background: none;
    border: none;
    color: #999;
    font-size: 1.2rem;
    line-height: 1;
    cursor: pointer;
  }
  .warning {
    margin: 0.3rem 0;
    color: #e0b050;
  }
  .close:hover {
    color: #fff;
  }
  .source {
    color: #777;
    margin-left: 0.3rem;
  }
  .steps {
    margin: 0.4rem 0 0;
    padding-left: 1.5rem;
  }
  .steps li {
    line-height: 1.4;
  }
  .method {
    color: #eee;
  }
  .program {
    color: #8ab;
    margin-left: 0.4rem;
    font-family: ui-monospace, monospace;
    font-size: 0.78rem;
  }
  .details {
    color: #aaa;
    margin-left: 0.4rem;
  }
  .steps li.absent .method,
  .steps li.absent .details {
    color: #888;
  }
  .flags {
    display: grid;
    grid-template-columns: max-content 1fr;
    gap: 0.1rem 0.75rem;
    margin: 0.5rem 0 0;
  }
  .flags dt {
    color: #aaa;
  }
  .flags dd {
    margin: 0;
    color: #eee;
    word-break: break-word;
  }
  .series {
    margin-top: 0.6rem;
    padding-top: 0.4rem;
    border-top: 1px dashed #2a2a2a;
  }
  .members {
    display: grid;
    grid-template-columns: max-content 1fr;
    gap: 0 0.75rem;
    margin: 0;
  }
  .members dt {
    color: #8ab;
  }
  .members dt::first-letter {
    text-transform: uppercase;
  }
  .members dd {
    margin: 0;
  }
  .members code {
    color: #eee;
    font-size: 0.8rem;
    word-break: break-all;
  }
  .muted {
    color: #777;
    margin: 0.5rem 0 0;
  }
</style>
