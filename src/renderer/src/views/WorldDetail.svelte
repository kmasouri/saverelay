<script lang="ts">
  import {
    bytes,
    call,
    DEFAULT_KEEP_VERSIONS,
    downloadLine,
    exact,
    MAX_KEEP_VERSIONS,
    POLICY_LABEL,
    splitList,
    waitingForLatestLine,
    when,
    type AppState,
    type GraphNode,
    type HistoryPage,
    type Policy,
    type World,
  } from '../lib/api'
  import HistoryGraph from '../lib/HistoryGraph.svelte'
  import StatusBadge from '../lib/StatusBadge.svelte'

  type Act = <T>(fn: () => Promise<T>, success?: string) => Promise<T | undefined>
  type Go = (r: { kind: 'overview' }) => void
  let { world, ui, act, go }: { world: World; ui: AppState; act: Act; go: Go } = $props()

  let history = $state.raw<HistoryPage | null>(null)
  let historyLoading = $state(false)
  let refreshedHistory: string | undefined
  let previousStorage: number | undefined
  let editing = $state(false)
  let processes = $state('')
  let include = $state('')
  let exclude = $state('')

  const historyWorldId = $derived(world.id)
  const historyBytes = $derived(world.storage?.historyBytes)
  const historyRefreshKey = $derived(
    `${world.id}:${world.historyRevision}:${world.status}:${historyBytes ?? ''}`,
  )

  // Each app snapshot replaces the world object. Refresh only when history or availability can change.
  $effect(() => {
    const worldId = historyWorldId
    const storage = historyBytes
    const key = historyRefreshKey
    if (historyLoading || key === refreshedHistory) return
    let active = true
    void act(() => call<HistoryPage>('history', worldId)).then((page) => {
      if (!active || historyLoading) return
      refreshedHistory = key
      if (!page || (history && page.revision < history.revision)) return
      const previous = history
      if (previous?.revision === page.revision && storage === previousStorage) {
        history = {
          ...page,
          graph: {
            ...page.graph,
            nodes: [...page.graph.nodes, ...previous.graph.nodes.slice(page.graph.nodes.length)],
          },
          links: previous.links,
          versionStorage: { ...previous.versionStorage, ...page.versionStorage },
        }
      } else history = page
      previousStorage = storage
    })
    return () => {
      active = false
    }
  })

  async function changeHistoryPage(offset: number): Promise<void> {
    const previous = history
    if (!previous || historyLoading) return
    historyLoading = true
    const page = await act(() => call<HistoryPage>('history', historyWorldId, offset, previous.revision))
    historyLoading = false
    if (!page) return
    if (page.offset === 0) {
      history = page
      return
    }
    const nodes = [...previous.graph.nodes, ...page.graph.nodes]
    const visible = new Set(nodes.map((node) => node.id))
    const links = new Map([...previous.links, ...page.links].map((node) => [node.id, node]))
    for (const id of visible) links.delete(id)
    history = {
      ...page,
      graph: { ...page.graph, nodes },
      links: [...links.values()],
      versionStorage: { ...previous.versionStorage, ...page.versionStorage },
    }
  }

  const shown = $derived(history?.graph.nodes.length ?? 0)
  const older = $derived((history?.total ?? 0) - shown)

  const gameName = $derived(ui.games.find((g) => g.id === world.gameId)?.name ?? 'Other game')
  const online = (id: string): boolean => !!ui.peers.find((p) => p.deviceId === id)?.connected

  async function setPolicy(policy: Policy, preferred?: string): Promise<void> {
    if (policy === 'preferred-device' && !preferred)
      preferred = world.policy.preferredDeviceId ?? ui.device.deviceId
    await act(() => call('setPolicy', world.id, policy, preferred), 'Rule updated for everyone')
  }

  async function setKeepCount(n: number): Promise<void> {
    if (n === world.policy.keepVersions) return
    await act(
      () => call('setKeepVersions', world.id, n),
      n ? `Keeping the last ${n} versions` : 'Keeping every version',
    )
  }

  /** Saves a typed limit; anything that isn't a whole number from 1 to MAX_KEEP_VERSIONS snaps back. */
  function setKeep(input: HTMLInputElement): void {
    const n = Number(input.value)
    if (!Number.isInteger(n) || n < 1 || n > MAX_KEEP_VERSIONS) {
      input.value = String(world.policy.keepVersions)
      return
    }
    void setKeepCount(n)
  }

  async function restore(n: GraphNode): Promise<void> {
    const ok = confirm(
      `Bring back the save from ${exact(n.savedAt)}?\n\nIt becomes the latest save for everyone. Nothing is deleted: the current save stays in history.`,
    )
    if (ok)
      await act(
        () => call('restore', world.id, n.contentId),
        'Done. Friends get it once their game is closed.',
      )
  }

  async function toggleShare(deviceId: string, on: boolean): Promise<void> {
    const sharedWith = on ? [...world.sharedWith, deviceId] : world.sharedWith.filter((id) => id !== deviceId)
    await act(
      () => call('updateWorld', world.id, { sharedWith }),
      on ? 'Sharing enabled' : 'Sharing stopped for that friend',
    )
  }

  function startEdit(): void {
    processes = world.processNames.join(', ')
    include = world.include.join(', ')
    exclude = world.exclude.join(', ')
    editing = true
  }

  async function saveEdit(): Promise<void> {
    const r = await act(
      () =>
        call('updateWorld', world.id, {
          processNames: splitList(processes),
          include: splitList(include),
          exclude: splitList(exclude),
        }),
      'Saved',
    )
    if (r !== undefined) editing = false
  }

  async function stopSharing(): Promise<void> {
    const ok = confirm(
      `Stop sharing “${world.name}” from this PC?\n\nYour save files and history stay on this PC. Friends keep what they already received.`,
    )
    if (ok && (await act(() => call('removeWorld', world.id), 'Stopped sharing')) !== undefined)
      go({ kind: 'overview' })
  }
</script>

<button class="link back" onclick={() => go({ kind: 'overview' })}>‹ Saves</button>

<header class="row spread">
  <div class="stack tight grow">
    <div class="row">
      <h1 class="ellipsis">{world.name}</h1>
      {#if world.status !== 'playing'}
        <StatusBadge status={world.status} download={world.download} />
      {/if}
    </div>
    <p class="muted">
      {world.download
        ? downloadLine(world.download)
        : (world.status !== 'playing' && world.detail) ||
          `${gameName} · shared with ${world.sharedWith.length} friend${world.sharedWith.length === 1 ? '' : 's'}`}
    </p>
    {#if world.status === 'playing'}
      <p class="muted">{world.detail || 'Save syncing is paused while the game is open.'}</p>
    {/if}
  </div>
  <button onclick={() => act(() => call('openPath', world.localPath))}>Open folder</button>
</header>

{#each world.warnings as w}
  <div class="card alert small">{w}</div>
{/each}

{#if world.friendsWaitingForLatest.length}
  <section class="card alert stack tight">
    <h2>{waitingForLatestLine(world.friendsWaitingForLatest)}. Keep SaveRelay open.</h2>
    <p class="muted">Going offline now may delay the latest save reaching them.</p>
  </section>
{/if}

{#if world.historySync.length}
  <section class="card stack tight">
    <h2>Syncing shared history</h2>
    {#each world.historySync as peer (peer.deviceId)}
      <div class="row spread small"><span>{peer.name}</span><span class="muted">{peer.percent}%</span></div>
    {/each}
  </section>
{/if}

{#if world.overruled}
  {const o = $derived(world.overruled)}
  <section class="card alert row spread">
    <div class="stack tight">
      <h2>{o.byName} picked a different save at about the same time as you</h2>
      <p class="muted">
        Neither of you had seen the other's choice, so everyone continues from {o.byName}'s. Yours is still in
        history. Use Restore to bring it back.
      </p>
    </div>
    <button onclick={() => act(() => call('dismissOverruled', world.id, o.decisionId))}>OK</button>
  </section>
{/if}

{#if world.conflict}
  <section class="card alert stack">
    <div class="stack tight">
      <h2>People played separately. Pick which save everyone continues from.</h2>
      <p class="muted">Nothing is deleted. The others stay in history and can be brought back later.</p>
      {#if world.autoNote}
        <p class="muted small">{world.autoNote}</p>
      {/if}
    </div>
    <div class="cands">
      {#each world.conflict as c (c.contentId)}
        <div class="card inset stack tight">
          <strong>{c.deviceNames.join(' + ')}</strong>
          <span class="small muted">Saved {when(c.modifiedAt)}</span>
          <button
            class="primary"
            onclick={() =>
              act(() => call('chooseCandidate', world.id, c.contentId), 'Choice shared with everyone')}
          >
            Continue from this one
          </button>
        </div>
      {/each}
    </div>
  </section>
{/if}

<section class="card stack">
  <div class="row spread">
    <h2>History</h2>
    <span class="faint small">Newest at the top</span>
  </div>
  {#if world.storage}
    <p class="small muted">
      {bytes(world.storage.historyBytes + world.storage.backupBytes)} used by SaveRelay on this PC ·
      {bytes(world.storage.historyBytes)} shared history · {bytes(world.storage.backupBytes)} local backups
    </p>
  {/if}
  {#if !history}
    <p class="muted small">Loading…</p>
  {:else if history.graph.nodes.length === 0}
    <p class="muted small">No versions yet. The first one appears after the game saves and closes.</p>
  {:else}
    <HistoryGraph
      graph={history.graph}
      versionStorage={history.versionStorage}
      me={ui.device.deviceId}
      {online}
      links={history.links}
      onrestore={restore}
    />
    <footer class="history-footer row wrap">
      <p class="muted small">Versions can share files. Total disk usage counts each stored file once.</p>
      <div class="row wrap more">
        {#if shown > 10}
          <button class="ghost" disabled={historyLoading} onclick={() => changeHistoryPage(0)}>
            Show fewer
          </button>
        {/if}
        {#if older > 0}
          <button class="ghost" disabled={historyLoading} onclick={() => changeHistoryPage(shown)}>
            Show {Math.min(older, 20)} more ({older} older)
          </button>
        {/if}
      </div>
    </footer>
  {/if}
</section>

<section class="two">
  <div class="card stack">
    <h2>Rules for everyone</h2>
    <div class="rules">
      <label for="rule-separate" class="muted">When people play separately</label>
      <div class="stack tight">
        <select
          id="rule-separate"
          value={world.policy.policy}
          onchange={(e) => setPolicy(e.currentTarget.value as Policy)}
        >
          {#each Object.entries(POLICY_LABEL) as [value, label]}<option {value}>{label}</option>{/each}
        </select>
        {#if world.policy.policy === 'preferred-device'}
          <select
            aria-label="Whose save wins"
            value={world.policy.preferredDeviceId}
            onchange={(e) => setPolicy('preferred-device', e.currentTarget.value)}
          >
            <option value={ui.device.deviceId}>You</option>
            {#each ui.peers as p}<option value={p.deviceId}>{p.name}</option>{/each}
          </select>
        {/if}
      </div>
      <label for="rule-keep" class="muted">History to keep</label>
      <div class="stack tight">
        {#if world.policy.keepVersions}
          <div class="row keep">
            <input
              id="rule-keep"
              type="number"
              min="1"
              max={MAX_KEEP_VERSIONS}
              value={world.policy.keepVersions}
              onchange={(e) => setKeep(e.currentTarget)}
            />
            <span class="muted">versions</span>
          </div>
        {/if}
        <label class="check small">
          <input
            type="checkbox"
            checked={!world.policy.keepVersions}
            onchange={(e) => setKeepCount(e.currentTarget.checked ? 0 : DEFAULT_KEEP_VERSIONS)}
          />
          Keep every version
        </label>
      </div>
    </div>
    <p class="faint small">
      {world.policy.setBy ? `Last rule change by ${world.policy.setBy}. ` : ''}Changes apply to everyone
      sharing this save. Files used only by older versions are deleted. The latest save and unresolved
      versions are kept.
    </p>
    {#if world.historyCleanupBlocked && world.policy.keepVersions > 0}
      <p class="small muted">Cleanup is paused until SaveRelay can verify all shared records.</p>
    {/if}
  </div>

  <div class="card stack">
    <h2>Shared with</h2>
    {#if ui.peers.length === 0}
      <p class="muted small">Add friends on the Friends page to share this save.</p>
    {/if}
    {#each ui.peers as p (p.deviceId)}
      <label class="check">
        <input
          type="checkbox"
          checked={world.sharedWith.includes(p.deviceId)}
          onchange={(e) => toggleShare(p.deviceId, e.currentTarget.checked)}
        />
        <span class="grow">{p.name}</span>
        <span class="small muted row presence">
          <i class={['dot', { on: p.connected }]}></i>{p.connected
            ? 'online'
            : p.lastSeenAt
              ? `last online ${when(p.lastSeenAt)}`
              : 'offline'}
        </span>
      </label>
    {/each}
  </div>
</section>

<section class="card stack">
  <div class="row spread">
    <h2>Save folder</h2>
    {#if !editing}<button class="ghost" onclick={startEdit}>Edit</button>{/if}
  </div>
  <span class="mono">{world.localPath}</span>
  {#if editing}
    <label class="field"><span>Game process names</span><input bind:value={processes} /></label>
    <label class="field"><span>Include</span><input bind:value={include} /></label>
    <label class="field"><span>Exclude</span><input bind:value={exclude} /></label>
    <div class="row">
      <button class="primary" onclick={saveEdit}>Save</button><button
        class="ghost"
        onclick={() => (editing = false)}
      >
        Cancel
      </button>
    </div>
  {:else}
    <div class="small muted">
      {world.processNames.length
        ? `Watches ${world.processNames.join(', ')} so it never touches saves while you play`
        : 'No game program set, so SaveRelay can’t tell when you’re playing'}
    </div>
  {/if}
</section>

<section class="row spread">
  <p class="small muted">Stop sharing keeps your save files and history on this PC.</p>
  <button class="danger" onclick={stopSharing}>Stop sharing</button>
</section>

<style>
  .back {
    align-self: flex-start;
    color: var(--muted);
  }
  .two {
    display: grid;
    grid-template-columns: 1fr 1fr;
    gap: 14px;
  }
  .cands {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(220px, 1fr));
    gap: 12px;
  }
  .history-footer {
    border-top: 1px solid var(--line);
    padding-top: 10px;
  }
  .more {
    margin-left: auto;
  }
  .rules {
    display: grid;
    grid-template-columns: auto 1fr;
    gap: 12px 16px;
    align-items: start;
  }
  .rules > label {
    padding-top: 8px;
  }
  .keep {
    gap: 8px;
  }
  .keep input {
    width: 90px;
  }
  .presence {
    gap: 6px;
  }
  .dot {
    width: 7px;
    height: 7px;
    border-radius: 50%;
    background: var(--faint);
  }
  .dot.on {
    background: var(--ok);
  }
  @media (max-width: 1000px) {
    .two {
      grid-template-columns: 1fr;
    }
  }
</style>
