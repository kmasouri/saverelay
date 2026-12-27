<script lang="ts">
  import { bytes, when, type Graph, type GraphNode, type VersionStorage } from './api'

  let {
    graph,
    versionStorage,
    me,
    online,
    links,
    onrestore,
  }: {
    graph: Graph
    versionStorage: Record<string, VersionStorage>
    me: string
    online: (deviceId: string) => boolean
    links: GraphNode[]
    onrestore: (n: GraphNode) => void
  } = $props()

  const graphId = $props.id()
  const ROW = 60
  const LANE = 28
  const DOT = 11
  const CURVE = 12

  const rows = $derived(graph.nodes)
  const height = $derived(rows.length * ROW)
  const continuationMask = (row: number | undefined): string | undefined =>
    row !== undefined && row >= rows.length ? `url(#${graphId}-continuation)` : undefined
  const byId = $derived(new Map([...links, ...rows].map((n) => [n.id, n])))
  /** A restore of the version right below it is already joined by the solid line; only a jump back further needs the dashed one. */
  const jumpsBack = (n: GraphNode): boolean =>
    !!n.restoredFrom && n.restoredFrom !== n.parentId && byId.has(n.restoredFrom)
  const hasRestore = $derived(rows.some(jumpsBack))
  const lanes = $derived(
    [...new Set([0, ...rows.map((node) => node.lane), ...links.map((node) => node.lane)])].sort(
      (a, b) => a - b,
    ),
  )
  const lanePositions = $derived(new Map(lanes.map((lane, index) => [lane, index])))
  const width = $derived(LANE * (lanes.length + (hasRestore ? 1 : 0)) + 8)

  const laneX = (position: number): number => 16 + position * LANE
  const x = (lane: number): number => laneX(lanePositions.get(lane)!)
  const y = (row: number): number => row * ROW + ROW / 2

  const name = (id: string): string => (id === me ? 'You' : (graph.names[id] ?? 'A friend'))
  function initial(id: string): string {
    const words = name(id).trim().split(/\s+/)
    return (words.length > 1 ? words.at(-1)! : words[0]).charAt(0).toUpperCase()
  }

  function label(n: GraphNode): string {
    const who = name(n.deviceId)
    if (n.kind === 'restore') {
      const from = n.restoredFrom ? byId.get(n.restoredFrom) : undefined
      if (!from) return `${who} restored an older save`
      const owner =
        from.deviceId === n.deviceId ? (who === 'You' ? 'your' : 'their') : `${name(from.deviceId)}'s`
      return `${who} restored ${owner} save from ${when(from.savedAt)}`
    }
    if (!n.parentId) return n.main ? `${who} started sharing` : `${who} shared their own save`
    return n.main ? `${who} played` : `${who} played separately`
  }

  function onThisSave(n: GraphNode): string {
    return n.here.map((id) => (id === me || online(id) ? name(id) : `${name(id)} (offline)`)).join(', ')
  }

  /** Line from a version down to the one it continued from. */
  function edge(n: GraphNode, p: GraphNode): string {
    const [xn, yn, xp, yp] = [x(n.lane), y(n.row), x(p.lane), y(p.row)]
    if (xn === xp) return `M ${xn} ${yn} V ${yp}`
    if (xn > xp) return `M ${xp} ${yp} H ${xn - CURVE} Q ${xn} ${yp} ${xn} ${yp - CURVE} V ${yn}`
    return `M ${xp} ${yp} V ${yn + CURVE} Q ${xp} ${yn} ${xp - CURVE} ${yn} H ${xn}`
  }

  /** Dashed line from a restored version up to the restore, routed outside the other lanes. */
  function restoreEdge(n: GraphNode): string | null {
    if (!jumpsBack(n)) return null
    const s = byId.get(n.restoredFrom!)!
    const rx = laneX(lanes.length)
    // Stop short of the dot (and the Latest ring) so the arrowhead sits beside it.
    const [xs, ys, xn, yn] = [x(s.lane) + DOT, y(s.row), x(n.lane) + DOT + (n.latest ? 9 : 4), y(n.row)]
    return `M ${xs} ${ys} H ${rx - CURVE} Q ${rx} ${ys} ${rx} ${ys - CURVE} V ${yn + CURVE} Q ${rx} ${yn} ${rx - CURVE} ${yn} H ${xn}`
  }
</script>

<div class="graph" style="--row: {ROW}px">
  <svg {width} {height} aria-hidden="true">
    <defs>
      <linearGradient
        id="{graphId}-fade"
        gradientUnits="userSpaceOnUse"
        x1="0"
        x2="0"
        y1={height - ROW / 2}
        y2={height - 4}
      >
        <stop offset="0" stop-color="white" />
        <stop offset="1" stop-color="white" stop-opacity="0" />
      </linearGradient>
      <mask id="{graphId}-continuation" maskUnits="userSpaceOnUse" x="0" y="0" {width} {height}>
        <rect {width} {height} fill="url(#{graphId}-fade)" />
      </mask>
      <marker
        id="{graphId}-arrow"
        viewBox="0 0 10 10"
        refX="9"
        refY="5"
        markerWidth="7"
        markerHeight="7"
        orient="auto"
      >
        <path d="M 0 0 L 10 5 L 0 10 z" fill="var(--ok)" />
      </marker>
    </defs>
    {#each rows as n (n.id)}
      {const parent = $derived(n.parentId ? byId.get(n.parentId) : undefined)}
      {#if parent}
        <path
          d={edge(n, parent)}
          class={['line', { main: n.main && parent.main }]}
          mask={continuationMask(parent.row)}
        />
      {/if}
    {/each}
    {#each rows as n (n.id)}
      {const d = $derived(restoreEdge(n))}
      {#if d}
        <path
          {d}
          class="restore"
          marker-end="url(#{graphId}-arrow)"
          mask={continuationMask(byId.get(n.restoredFrom ?? '')?.row)}
        />
      {/if}
    {/each}
    {#each rows as n (n.id)}
      <g class={['dot', { main: n.main, latest: n.latest }]}>
        {#if n.latest}<circle cx={x(n.lane)} cy={y(n.row)} r={DOT + 4} class="ring" />{/if}
        <circle cx={x(n.lane)} cy={y(n.row)} r={DOT} />
        <text x={x(n.lane)} y={y(n.row)} dy="0.35em">{initial(n.deviceId)}</text>
      </g>
    {/each}
  </svg>

  <ol>
    {#each rows as n (n.id)}
      {const storage = $derived(versionStorage[n.contentId])}
      <li>
        <div class="stack tight grow">
          <div class="row wrap tight-row">
            <strong class={{ 'faint-text': !n.main }}>{label(n)}</strong>
            <span class="muted small">{when(n.savedAt)}</span>
            {#if n.latest}<span class="latest">Latest</span>{/if}
          </div>
          {#if n.here.length}<span class="muted small">On this save: {onThisSave(n)}</span>{/if}
        </div>
        {#if storage?.available}
          <div class="row version-actions">
            <span class="muted small">{bytes(storage.localBytes)} on this PC</span>
            {#if !n.latest}<button onclick={() => onrestore(n)}>Restore</button>{/if}
          </div>
        {:else if storage && !n.latest}
          <span class="muted small">Files unavailable on this PC</span>
        {/if}
      </li>
    {/each}
  </ol>
</div>

<style>
  .graph {
    display: flex;
    gap: 12px;
  }
  svg {
    flex-shrink: 0;
    overflow: hidden;
  }
  .line {
    fill: none;
    stroke: var(--faint);
    stroke-width: 2;
  }
  .line.main {
    stroke: var(--ember);
  }
  .restore {
    fill: none;
    stroke: var(--ok);
    stroke-width: 2;
    stroke-dasharray: 5 4;
  }
  .dot circle {
    fill: var(--panel);
    stroke: var(--faint);
    stroke-width: 2;
  }
  .dot text {
    fill: var(--muted);
    font-size: 11px;
    font-weight: 700;
    text-anchor: middle;
  }
  .dot.main circle {
    fill: var(--ember);
    stroke: none;
  }
  .dot.main text {
    fill: #1b0f08;
  }
  .dot .ring {
    fill: none !important;
    stroke: var(--ember) !important;
    stroke-width: 2;
  }
  ol {
    list-style: none;
    margin: 0;
    padding: 0;
    flex: 1;
    min-width: 0;
  }
  li {
    height: var(--row);
    display: flex;
    align-items: center;
    gap: 12px;
    border-bottom: 1px solid var(--panel-2);
  }
  li:last-child {
    border-bottom: none;
  }
  .version-actions {
    flex-shrink: 0;
    text-align: right;
  }
  .tight-row {
    gap: 8px;
  }
  .faint-text {
    color: var(--muted);
  }
  .latest {
    font-size: 12px;
    font-weight: 600;
    color: #1b0f08;
    background: var(--ember);
    padding: 1px 8px;
    border-radius: 999px;
  }
</style>
