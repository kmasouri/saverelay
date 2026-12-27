<script lang="ts">
  import { bytes, exact, type AppState } from '../lib/api'
  import { rankSaves, storageSummary, storageTiles, type StorageSort } from '../lib/storage'

  let { ui }: { ui: AppState } = $props()
  let width = $state(0)
  let height = $state(0)
  let selected = $state<string>()
  let hovered = $state<string>()
  let sort = $state<StorageSort>('total')
  let ascending = $state(false)

  const summary = $derived(storageSummary(ui.worlds, ui.games))
  const ranked = $derived(rankSaves(summary.rows, sort, ascending))
  // Subpixel saves still contribute to the layout and remain available in the list.
  const tiles = $derived(
    storageTiles(summary.groups, width, height).filter((tile) => tile.width >= 1 && tile.height >= 1),
  )
  const largest = $derived(summary.rows.reduce((max, row) => Math.max(max, row.total), 0))
  const active = $derived(
    summary.rows.some((row) => row.id === selected)
      ? selected
      : summary.rows.find((row) => row.total === largest)?.id,
  )
  const columns = { name: 'Save', history: 'History', backups: 'Backups', total: 'Total' }

  function orderBy(key: StorageSort): void {
    ascending = sort === key ? !ascending : key === 'name'
    sort = key
  }

  function select(id: string, target: 'tile' | 'row'): void {
    selected = id
    document.getElementById(`${target}-${id}`)?.scrollIntoView({ block: 'nearest' })
  }
</script>

{#snippet heading(key: StorageSort)}
  <button
    class={{ current: sort === key }}
    aria-label={`Sort by ${columns[key]}${sort === key ? (ascending ? ', ascending' : ', descending') : ''}`}
    onclick={() => orderBy(key)}
  >
    {columns[key]}{sort === key ? (ascending ? ' ↑' : ' ↓') : ''}
  </button>
{/snippet}

<header class="row spread">
  <div class="stack tight">
    <h1>Storage</h1>
    {#if summary.rows.length}
      <span class="muted">
        {summary.rows.length}
        {summary.rows.length === 1 ? 'save' : 'saves'}
        {#if summary.gameCount}
          across {summary.gameCount} {summary.gameCount === 1 ? 'game' : 'games'}
        {/if}
      </span>
    {/if}
  </div>
  {#if summary.rows.length > summary.missing}
    <div class="total stack tight">
      <strong>{bytes(summary.total)}</strong>
      <span class="muted small">{summary.missing ? 'Measured so far' : 'Used on this PC'}</span>
    </div>
  {/if}
</header>

{#if !summary.rows.length}
  <div class="empty card">
    <h2>No shared saves yet</h2>
    <p class="muted">Once you share a save, its history and local backups will appear here.</p>
  </div>
{:else}
  {#if summary.missing}
    <p class="muted small" role="status">
      {summary.missing === 1
        ? 'One save hasn’t been measured yet.'
        : `${summary.missing} saves haven’t been measured yet.`}
      {#if summary.total}Only measured saves are included in the map and totals.{/if}
    </p>
  {/if}
  {#if summary.total}
    <section class="stack" aria-label="Storage by game">
      <div class="row wrap small legend">
        {#each summary.groups as group}
          <span class="key" style:--color={group.color}>{group.name}</span>
        {/each}
      </div>
      <div class="map" bind:clientWidth={width} bind:clientHeight={height}>
        {#each tiles as { row, x, y, width: w, height: h, tint } (row.id)}
          <button
            class={['tile', { linked: hovered === row.id }]}
            id={`tile-${row.id}`}
            style:left="{x}px"
            style:top="{y}px"
            style:width="{w}px"
            style:height="{h}px"
            style:--gap="{Math.min(2, w / 6, h / 6)}px"
            style:--fill="color-mix(in srgb, {row.color}, #fff1e5 {tint}%)"
            aria-pressed={active === row.id}
            title={`${row.name} · ${row.game} · ${bytes(row.total)}`}
            aria-label={`${row.name}, ${row.game}, ${bytes(row.total)}`}
            onpointerenter={() => (hovered = row.id)}
            onpointerleave={() => (hovered = undefined)}
            onclick={() => select(row.id, 'row')}
          >
            <span class="tile-label">
              <strong class="ellipsis">{row.name}</strong>
              <span>{bytes(row.total)}</span>
            </span>
          </button>
        {/each}
      </div>
    </section>
  {/if}

  <section class="stack breakdown" aria-label="Storage by save">
    <div class="row wrap spread">
      <h2>By save</h2>
      {#if summary.rows.length > summary.missing}
        <div class="row wrap small legend">
          <span class="key muted" style:--color="var(--history)">
            History <b>{bytes(summary.history)}</b>
          </span>
          <span class="key muted" style:--color="var(--backups)">
            Backups <b>{bytes(summary.backups)}</b>
          </span>
        </div>
      {/if}
    </div>
    <div class="card list">
      <div class="columns headings">
        {@render heading('name')}
        <span></span>
        {@render heading('history')}
        {@render heading('backups')}
        {@render heading('total')}
      </div>
      {#each ranked as row (row.id)}
        <button
          class={['columns save', { linked: hovered === row.id }]}
          id={`row-${row.id}`}
          aria-pressed={active === row.id}
          style:--color={row.color}
          title={row.storage ? `${row.name} · Measured ${exact(row.storage.checkedAt)}` : row.name}
          onpointerenter={() => (hovered = row.id)}
          onpointerleave={() => (hovered = undefined)}
          onclick={() => select(row.id, 'tile')}
        >
          <span class="label">
            <span class="ellipsis">{row.name}</span>
            <span class="muted small ellipsis">{row.game}</span>
          </span>
          {#if row.storage}
            <span class="track" aria-hidden="true">
              <span style:width="{largest ? (100 * row.storage.historyBytes) / largest : 0}%"></span>
              <span style:width="{largest ? (100 * row.storage.backupBytes) / largest : 0}%"></span>
            </span>
            <span>{bytes(row.storage.historyBytes)}</span>
            <span>{bytes(row.storage.backupBytes)}</span>
            <strong>{bytes(row.total)}</strong>
          {:else}
            <span class="unmeasured muted small">Not measured yet</span>
          {/if}
        </button>
      {/each}
    </div>
  </section>
{/if}

<style>
  .total {
    text-align: right;
    font-size: 20px;
  }
  .legend {
    column-gap: 18px;
  }
  .key {
    display: inline-flex;
    align-items: center;
    gap: 7px;
  }
  .key::before {
    content: '';
    width: 9px;
    height: 9px;
    border-radius: 3px;
    background: var(--color);
  }
  .map {
    position: relative;
    height: clamp(210px, 35vh, 340px);
    margin: -2px;
  }
  .tile,
  .tile:hover:not(:disabled) {
    position: absolute;
    padding: 0;
    background: none;
    border: none;
    color: #1b1220;
    container-type: size;
    overflow: hidden;
    text-align: left;
  }
  /* Inset the fill instead of forcing tiny tiles to grow to fit a border. */
  .tile::before {
    content: '';
    position: absolute;
    inset: var(--gap);
    background: var(--fill);
    border-radius: 6px;
  }
  .tile[aria-pressed='true']::after,
  .tile.linked::after {
    content: '';
    position: absolute;
    inset: 5px;
    border: 2px solid currentColor;
    border-radius: 4px;
  }
  .tile.linked {
    filter: brightness(1.08);
  }
  .tile:focus-visible {
    outline: 2px solid var(--text);
    outline-offset: -2px;
    z-index: 1;
  }
  .tile-label {
    position: absolute;
    inset: 0;
    display: flex;
    flex-direction: column;
    gap: 3px;
    padding: clamp(9px, 5cqw, 14px);
    font-size: 13px;
    white-space: nowrap;
  }
  .tile-label strong {
    font-size: clamp(12px, 8cqw, 18px);
  }
  @container (width < 130px) or (height < 70px) {
    .tile-label {
      font-size: 11px;
      padding: 8px;
      gap: 1px;
    }
    .tile-label strong {
      font-size: 12px;
    }
  }
  @container (height < 50px) {
    .tile-label {
      flex-direction: row;
      justify-content: space-between;
      align-items: center;
      gap: 6px;
      padding-block: 0;
    }
  }
  @container (width < 80px) or ((height < 50px) and (width < 130px)) {
    .tile-label span {
      display: none;
    }
  }
  @container (width < 42px) or (height < 24px) {
    .tile-label {
      display: none;
    }
  }
  .breakdown {
    --history: #ff884f;
    --backups: #b397f7;
    font-variant-numeric: tabular-nums;
  }
  .breakdown .key::before {
    width: 13px;
    height: 7px;
    border-radius: 2px;
  }
  .key b {
    font-weight: 500;
    color: var(--text);
  }
  .list {
    padding: 0;
    overflow: hidden;
    container-type: inline-size;
  }
  .columns {
    display: grid;
    grid-template-columns: minmax(125px, 1.15fr) 1fr repeat(3, minmax(74px, auto));
    gap: 12px;
    align-items: center;
    padding: 0 14px;
    font-size: 13px;
    text-align: right;
    white-space: nowrap;
  }
  .headings {
    background: color-mix(in srgb, var(--panel-2) 50%, var(--panel));
  }
  .headings button {
    border: none;
    padding: 9px 0;
    background: none;
    color: var(--muted);
    font-size: 12px;
    text-align: right;
  }
  .headings button:first-child,
  .label {
    text-align: left;
  }
  .headings button.current,
  .headings button:hover:not(:disabled) {
    color: var(--text);
    background: none;
  }
  .save {
    width: 100%;
    min-height: 45px;
    border: none;
    border-top: 1px solid var(--line);
    border-radius: 0;
    background: none;
  }
  .save[aria-pressed='true'] {
    box-shadow: inset 3px 0 var(--color);
    background: color-mix(in srgb, var(--color) 10%, var(--panel));
  }
  .save.linked,
  .save:hover:not(:disabled) {
    border-color: var(--line);
    background: color-mix(in srgb, var(--color) 15%, var(--panel));
  }
  .list button:focus-visible {
    outline-offset: -2px;
  }
  .label {
    display: grid;
    min-width: 0;
  }
  .track {
    display: flex;
    height: 8px;
    border-radius: 3px;
    overflow: hidden;
    background: var(--line);
  }
  .track span:first-child {
    background: var(--history);
  }
  .track span:last-child {
    background: var(--backups);
  }
  .unmeasured {
    grid-column: 2 / -1;
  }
  @container (width < 580px) {
    .columns {
      gap: 7px;
      padding-inline: 10px;
      font-size: 12px;
      grid-template-columns: minmax(105px, 1.2fr) 1fr repeat(3, 70px);
    }
  }
</style>
