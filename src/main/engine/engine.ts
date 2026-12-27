// Background sync engine. Electron-free so it can be driven headless in tests.
//
// The engine owns this PC's config and one session per shared save ("world"). Every few
// seconds it ticks: it asks the sync transport what's new (transportPoller.ts), syncs each
// world (worldSync.ts), tells the transport what changed, and now and then clears out old
// versions (housekeeping.ts). Everything the page can do goes through the public methods below.

import { randomUUID } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { readFile } from 'node:fs/promises'
import { resolve as resolvePath } from 'node:path'
import { GAMES, type Placeholder } from '../../core/games'
import {
  buildGraph,
  type Graph,
  type GraphNode,
  type HistoryPage,
  type VersionStorage,
} from '../../core/graph'
import { buildHistory, type ContentGroup } from '../../core/history'
import { decodeInvite, encodeInvite, signEvent } from '../../core/identity'
import { currentPolicy, latestDecisions, resolveAcceptedVersion, type Resolution } from '../../core/reconcile'
import {
  SCHEMA,
  compareEvents,
  fileClockOffset,
  isVersion,
  type Policy,
  type SyncEvent,
  type VersionEvent,
} from '../../core/types'
import { MAX_KEEP_VERSIONS } from '../../core/versionLimits'
import { forWorld, type Logger } from '../logger'
import { activePeersFor, loadConfig, saveConfig, type AppConfig, type Peer, type WorldConfig } from './config'
import { DataFolders } from './dataFolders'
import { findSaves, type FoundSave } from './discovery'
import {
  HOUSEKEEPING_INTERVAL_MS,
  deleteFilesOfOldVersions,
  deleteUnusedBackups,
  measureFolderSize,
  measureVersionStorage,
} from './housekeeping'
import type { ProcessDetector } from './process'
import { assembleSnapshot, type EngineSnapshot } from './snapshot'
import { WorldStore, writeJsonAtomic } from './store'
import { FOLDER_PREFIX, type Syncthing } from './syncthing'
import { TransportPoller } from './transportPoller'
import { checkLocalFolder, cleanWorldInput, listFolderWarnings, type NewWorldInput } from './worldInput'
import { createWorldRuntime, createWorldState, type WorldSession, type WorldState } from './worldSession'
import { shortContentId, WorldSyncer } from './worldSync'

export type { EngineSnapshot } from './snapshot'
export type { NewWorldInput } from './worldInput'

export interface EngineDeps {
  dataDir: string
  documentsDir: string
  /** Where each games/ placeholder points on this PC; {documents} defaults to documentsDir. */
  places?: Partial<Record<Placeholder, string>>
  syncthing: Syncthing | null
  detector: ProcessDetector
  notify: (title: string, body: string) => void
  log: Logger
  now?: () => number
  /** Milliseconds this PC's clock is behind real time, or null when it can't be checked. */
  clockOffset?: () => Promise<number | null>
  settleMs?: number
  stableMs?: number
}

/** How often the engine ticks. */
const TICK_INTERVAL_MS = 3000
/** How long after a game closes before its saves are read, unless EngineDeps says otherwise. */
const DEFAULT_SETTLE_MS = 15_000
/** How long a change must stay the same before it's captured, unless EngineDeps says otherwise. */
const DEFAULT_STABLE_MS = 5_000
/** How many dismissed "your choice was overruled" notices this PC remembers. */
const DISMISSALS_REMEMBERED = 50
/** How many recent decisions and rule changes the history shows. */
const HISTORY_DECISIONS_SHOWN = 50
const MAX_DEVICE_NAME_LENGTH = 64
const POLICIES: Policy[] = ['ask', 'latest-modified', 'preferred-device']

export class Engine extends EventEmitter {
  /** One per shared save, by world id. */
  private readonly sessions = new Map<string, WorldSession>()
  private readonly historyGraphs = new WeakMap<
    SyncEvent[],
    { graph: Graph; byId: Map<string, GraphNode>; byContent: Map<string, VersionEvent> }
  >()
  private readonly folders: DataFolders
  private readonly transport: TransportPoller
  private readonly worldSyncer: WorldSyncer
  private readonly now: () => number
  private nextTickTimer: NodeJS.Timeout | null = null
  private currentTick: Promise<void> | null = null
  private runningProcesses = new Set<string>()
  private processDetectionError: string | null = null
  /** The last check of this PC's clock against real time. */
  private lastClockCheck: { offsetMs: number; checkedAt: number } | null = null

  private constructor(
    private readonly appConfig: AppConfig,
    private readonly deps: EngineDeps,
  ) {
    super()
    this.now = deps.now ?? Date.now
    this.folders = new DataFolders(deps.dataDir)
    this.transport = new TransportPoller({
      syncthing: deps.syncthing,
      config: appConfig,
      stagingFolder: (worldId) => this.folders.stagingFolder(worldId),
      prepareWorldShare: async (world) => {
        const session = this.sessionFor(world.id)
        if (
          await session.store.prepareArchiveSharing(this.buildPublicKeyMap(), () => this.archivePeers(world))
        )
          this.transport.markForRescan(world.id)
      },
      createInviteCode: () => this.createInviteCode(),
      persistConfig: () => this.persistConfig(),
      log: deps.log,
    })
    this.worldSyncer = new WorldSyncer({
      myDeviceId: appConfig.identity.deviceId,
      folders: this.folders,
      now: () => this.now(),
      settleMs: deps.settleMs ?? DEFAULT_SETTLE_MS,
      stableMs: deps.stableMs ?? DEFAULT_STABLE_MS,
      log: deps.log,
      notify: (title, body) => this.deps.notify(title, body),
      buildPublicKeyMap: () => this.buildPublicKeyMap(),
      learnPeerNames: (events) => this.learnPeerNames(events),
      isAnyFriendOnline: (world) => this.isAnyFriendOnline(world),
      checkClock: () => this.checkClock(),
      recordEvent: (store, body) => this.recordEvent(store, body),
    })
  }

  static async create(deps: EngineDeps): Promise<Engine> {
    const config = await loadConfig(new DataFolders(deps.dataDir).configFile())
    const engine = new Engine(config, deps)
    for (const world of engine.appConfig.worlds) await engine.openWorldSession(world)
    return engine
  }

  get config(): Readonly<AppConfig> {
    return this.appConfig
  }

  // ---- lifecycle -----------------------------------------------------------

  async start(intervalMs = TICK_INTERVAL_MS): Promise<void> {
    await this.transport.pushConfig()
    void this.checkClock()
    const tickThenWait = async (): Promise<void> => {
      await this.tick()
      this.nextTickTimer = setTimeout(tickThenWait, intervalMs)
    }
    await tickThenWait()
  }

  async stop(): Promise<void> {
    if (this.nextTickTimer) clearTimeout(this.nextTickTimer)
    this.nextTickTimer = null
    await this.currentTick
    for (const session of this.sessions.values()) session.store.close()
  }

  /** Runs one tick, or joins the one already running. */
  tick(): Promise<void> {
    if (!this.currentTick) {
      this.currentTick = this.runTick().finally(() => {
        this.currentTick = null
      })
    }
    return this.currentTick
  }

  private async runTick(): Promise<void> {
    await this.transport.poll()
    const runningProcesses = await this.listRunningProcesses()
    this.runningProcesses = runningProcesses ?? new Set<string>()
    for (const world of this.appConfig.worlds) {
      const session = this.sessionFor(world.id)
      const stateBefore = JSON.stringify(session.state)
      await this.worldSyncer.syncWorld(world, session, runningProcesses)
      if (JSON.stringify(session.state) !== stateBefore) await this.saveWorldState(world.id)
    }
    await this.transport.rescanChangedWorlds()
    await this.transport.pollUploads(this.sessions)
    await this.runHousekeeping()
    this.emit('change')
  }

  /** Null means unknown: never treat a failed check as evidence the game closed. */
  private async listRunningProcesses(): Promise<Set<string> | null> {
    try {
      const running = await this.deps.detector.running()
      if (this.processDetectionError !== null) {
        this.deps.log.info({ event: 'process_detection.recovered' }, 'process detection recovered')
      }
      this.processDetectionError = null
      return running
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      if (this.processDetectionError !== message) {
        this.deps.log.warn({ event: 'process_detection.failed', err }, 'process detection failed')
      }
      this.processDetectionError = message
      return null
    }
  }

  // ---- worlds and their saved state ------------------------------------------

  /** Open the session before exposing a new world in appConfig. A sync tick can run at any await. */
  private async openWorldSession(world: WorldConfig): Promise<void> {
    const store = new WorldStore(this.folders.stagingFolder(world.id), world.id)
    await store.init()
    await store.advertiseArchiveSupport(this.appConfig.identity, this.appConfig.deviceName)
    const savedState = await readSavedState(this.folders.stateFile(world.id))
    this.sessions.set(world.id, {
      state: createWorldState(savedState),
      runtime: createWorldRuntime(),
      store,
      lastHousekeepingAt: 0,
      lastKeepVersions: null,
      historyCleanupBlocked: false,
      restoring: false,
      storage: null,
      uploads: new Map(),
    })
  }

  private async saveWorldState(worldId: string): Promise<void> {
    const session = this.sessions.get(worldId)
    if (session) await writeJsonAtomic(this.folders.stateFile(worldId), session.state)
  }

  /** Saves the config and tells listeners something changed. */
  private async persistConfig(): Promise<void> {
    await saveConfig(this.folders.configFile(), this.appConfig)
    this.emit('change')
  }

  private getWorldOrThrow(worldId: string): WorldConfig {
    const world = this.appConfig.worlds.find((candidate) => candidate.id === worldId)
    if (!world) throw new Error('Unknown world')
    return world
  }

  private sessionFor(worldId: string): WorldSession {
    const session = this.sessions.get(worldId)
    if (!session) throw new Error('Unknown world')
    return session
  }

  // ---- shared history ----------------------------------------------------------

  /** The public key of every device whose signed records this PC trusts, by device id. */
  private buildPublicKeyMap(): Map<string, string> {
    const keys = new Map<string, string>([
      [this.appConfig.identity.deviceId, this.appConfig.identity.publicKey],
    ])
    for (const peer of this.appConfig.peers) keys.set(peer.deviceId, peer.publicKey)
    return keys
  }

  /** Signs a new record into this PC's part of a world's shared history. */
  private async recordEvent(store: WorldStore, body: Record<string, unknown>): Promise<SyncEvent> {
    // Every note carries how far this PC's clock is off, so friends can order it by real time.
    if (!('clockOffsetMs' in body)) {
      const clockOffsetMs = await this.checkClock()
      if (clockOffsetMs !== null) body = { ...body, clockOffsetMs }
    }
    const event = signEvent(
      {
        schema: SCHEMA,
        id: randomUUID(),
        worldId: store.worldId,
        deviceId: this.appConfig.identity.deviceId,
        deviceName: this.appConfig.deviceName,
        at: this.now(),
        ...body,
      } as unknown as SyncEvent,
      this.appConfig.identity,
    )
    await store.writeEvent(event)
    this.transport.markForRescan(store.worldId)
    return event
  }

  /** Friends can rename their PC; follow the newest name their signed events carry. */
  private async learnPeerNames(events: SyncEvent[]): Promise<void> {
    const latestNames = new Map<string, string>()
    for (const event of [...events].sort(compareEvents)) latestNames.set(event.deviceId, event.deviceName)
    let changed = false
    for (const peer of this.appConfig.peers) {
      const name = latestNames.get(peer.deviceId)
      if (name && name !== peer.name) {
        peer.name = name
        changed = true
      }
    }
    if (changed) await this.persistConfig()
  }

  /** Measures this PC's clock against real time; null when it can't be checked right now. */
  private async checkClock(): Promise<number | null> {
    const offsetMs = (await this.deps.clockOffset?.().catch(() => null)) ?? null
    if (offsetMs !== null) {
      this.lastClockCheck = { offsetMs, checkedAt: this.now() }
      this.emit('change')
    }
    return offsetMs
  }

  // ---- housekeeping --------------------------------------------------------

  /** Every so often, per world: deletes old versions' files and old backups, and recounts its size. */
  private async runHousekeeping(): Promise<void> {
    if (this.processDetectionError !== null) return
    for (const world of this.appConfig.worlds) {
      const now = this.now()
      const session = this.sessions.get(world.id)
      if (!session) continue
      const keepVersions = session.runtime.resolution?.policy.keepVersions ?? null
      const limitChanged = keepVersions !== session.lastKeepVersions
      const canRetry = session.historyCleanupBlocked && session.runtime.rejectedCount === 0
      const due = limitChanged || canRetry || now - session.lastHousekeepingAt >= HOUSEKEEPING_INTERVAL_MS
      if (
        ['playing', 'pending-update'].includes(session.runtime.status) ||
        session.state.playing ||
        session.restoring
      )
        continue
      try {
        const keys = this.buildPublicKeyMap()
        const freedByVersions = await deleteFilesOfOldVersions(
          session.store,
          keys,
          (events) => this.historyGraph(events).graph,
          (retired) => this.transport.ignoreRetiredObjects(world.id, retired),
          due,
        )
        session.historyCleanupBlocked = freedByVersions === null
        if (!due) continue
        session.lastHousekeepingAt = now
        session.lastKeepVersions = keepVersions
        const freedByBackups =
          session.runtime.status === 'error'
            ? 0
            : await deleteUnusedBackups(this.folders, session.store, keys)
        const freed = (freedByVersions ?? 0) + freedByBackups
        if (freedByVersions !== null && this.deps.syncthing?.running)
          await this.compactHistory(world, session)
        if (freed) {
          const freedMegabytes = (freed / 1024 ** 2).toFixed(1)
          forWorld(this.deps.log, world).info(
            { event: 'world.cleaned_up', freedBytes: freed },
            `world ${world.name}: cleared ${freedMegabytes} MB of old versions and backups`,
          )
        }
        const [historyBytes, backupBytes] = await Promise.all([
          measureFolderSize(session.store.root),
          measureFolderSize(this.folders.backupsFolder(world.id)),
        ])
        session.storage = { historyBytes, backupBytes, checkedAt: now }
      } catch (err) {
        forWorld(this.deps.log, world).error(
          { event: 'world.clean_up.failed', err },
          `world ${world.name}: clean-up failed`,
        )
      }
    }
  }

  private archivePeers(world: WorldConfig): string[] {
    return activePeersFor(this.appConfig.peers, world).map((peer) => peer.deviceId)
  }

  private async compactHistory(world: WorldConfig, session: WorldSession): Promise<void> {
    const keys = this.buildPublicKeyMap()
    const { events } = await session.store.loadEvents(keys)
    const retired = new Set(
      this.historyGraph(events)
        .graph.nodes.filter((node) => node.cleared)
        .map((node) => node.id),
    )
    if (!retired.size) return
    const changed = await session.store.compactHistory(
      keys,
      this.appConfig.identity.deviceId,
      () => this.archivePeers(world),
      retired,
      () => this.transport.scanHistory(world.id),
    )
    if (changed) this.transport.markForRescan(world.id)
  }

  // ---- uploads -------------------------------------------------------------

  /** Shared-folder progress and whether each syncing friend has reported the accepted save. */
  private listUploadsForWorld(worldId: string) {
    const session = this.sessions.get(worldId)
    if (!session) return []
    const { resolution, reportedContentIds } = session.runtime
    const latest = resolution && 'accepted' in resolution ? resolution.accepted.contentId : null
    return Array.from(session.uploads, ([deviceId, upload]) => ({
      deviceId,
      name: this.findPeer(deviceId)?.name ?? 'A friend',
      percent: Math.floor(((upload.peakBytes - upload.needBytes) / upload.peakBytes) * 100),
      waitingForLatest: latest !== null && reportedContentIds.get(deviceId) !== latest,
    }))
  }

  /** Online friends who may still need the latest save in at least one world. */
  friendsWaitingForLatest(): string[] {
    const uploads = this.appConfig.worlds.flatMap((world) => this.listUploadsForWorld(world.id))
    return [...new Set(uploads.filter((upload) => upload.waitingForLatest).map((upload) => upload.name))]
  }

  // ---- friends -------------------------------------------------------------

  private findPeer(deviceId: string): Peer | undefined {
    return this.appConfig.peers.find((peer) => peer.deviceId === deviceId)
  }

  private isAnyFriendOnline(world: WorldConfig): boolean {
    return activePeersFor(this.appConfig.peers, world).some((peer) => this.transport.isConnected(peer))
  }

  /** The code a friend pastes to add this PC. */
  createInviteCode(): string {
    return encodeInvite({
      v: 1,
      name: this.appConfig.deviceName,
      deviceId: this.appConfig.identity.deviceId,
      publicKey: this.appConfig.identity.publicKey,
      syncthingId: this.deps.syncthing?.myId ?? '',
    })
  }

  async setDeviceName(name: string): Promise<void> {
    const trimmed = name.trim().slice(0, MAX_DEVICE_NAME_LENGTH)
    if (!trimmed) throw new Error('Device name cannot be empty')
    this.appConfig.deviceName = trimmed
    this.appConfig.nameChosen = true
    await this.persistConfig()
    // Other PCs see this PC's invite code as its name, so it carries the new name too.
    if (this.deps.syncthing?.running)
      await this.deps.syncthing.setOwnName(this.createInviteCode()).catch(() => undefined)
    // The name itself stays out: it's often the PC's or the person's own name.
    this.deps.log.info({ event: 'settings.changed', setting: 'deviceName' }, 'Changed a setting')
  }

  async addPeer(code: string): Promise<string> {
    const invite = decodeInvite(code)
    if (!invite) throw new Error('That invite code is not valid.')
    if (invite.deviceId === this.appConfig.identity.deviceId)
      throw new Error('That is this device’s own invite code.')
    // Adding someone yourself always overrides an earlier ignore.
    this.appConfig.ignoredRequests = this.appConfig.ignoredRequests?.filter((id) => id !== invite.syncthingId)
    const existing = this.findPeer(invite.deviceId)
    if (existing) {
      Object.assign(existing, { name: invite.name, syncthingId: invite.syncthingId, removed: false })
    } else {
      this.appConfig.peers.push({
        deviceId: invite.deviceId,
        name: invite.name,
        publicKey: invite.publicKey,
        syncthingId: invite.syncthingId,
        addedAt: this.now(),
      })
    }
    await this.deps.syncthing?.ensureDevice(invite.syncthingId, invite.name)
    await this.persistConfig()
    this.deps.log.info(
      { event: 'friend.added', deviceId: invite.deviceId, friend: invite.name, again: !!existing },
      `Added ${invite.name} as a friend`,
    )
    return invite.name
  }

  /** Stops all future sharing with a peer. Files they already received cannot be recalled. */
  async removePeer(deviceId: string): Promise<void> {
    const peer = this.findPeer(deviceId)
    if (!peer) return
    peer.removed = true
    for (const world of this.appConfig.worlds) {
      world.sharedWith = world.sharedWith.filter((id) => id !== deviceId)
      await this.transport.shareWorldFolder(world)
    }
    await this.deps.syncthing?.removeDevice(peer.syncthingId)
    await this.persistConfig()
    this.deps.log.info(
      { event: 'friend.removed', deviceId, friend: peer.name },
      `Removed ${peer.name} as a friend`,
    )
  }

  async acceptFriendRequest(syncthingId: string): Promise<string> {
    const request = this.transport.friendRequests.find((candidate) => candidate.syncthingId === syncthingId)
    if (!request) throw new Error('That friend request is no longer pending.')
    const name = await this.addPeer(request.code)
    this.transport.friendRequests = this.transport.friendRequests.filter(
      (candidate) => candidate.syncthingId !== syncthingId,
    )
    return name
  }

  async ignoreFriendRequest(syncthingId: string): Promise<void> {
    this.appConfig.ignoredRequests = [...new Set([...(this.appConfig.ignoredRequests ?? []), syncthingId])]
    this.transport.friendRequests = this.transport.friendRequests.filter(
      (candidate) => candidate.syncthingId !== syncthingId,
    )
    await this.deps.syncthing?.dismissPendingDevice(syncthingId)
    await this.persistConfig()
    this.deps.log.info({ event: 'friend.request.ignored', syncthingId }, 'Ignored a friend request')
  }

  // ---- settings ------------------------------------------------------------

  async setStartAtLogin(enabled: boolean): Promise<void> {
    this.appConfig.startAtLogin = enabled
    await this.persistConfig()
    this.deps.log.info(
      { event: 'settings.changed', setting: 'startAtLogin', value: enabled },
      'Changed a setting',
    )
  }

  async setAutoUpdate(enabled: boolean): Promise<void> {
    this.appConfig.autoUpdate = enabled
    await this.persistConfig()
    this.deps.log.info(
      { event: 'settings.changed', setting: 'autoUpdate', value: enabled },
      'Changed a setting',
    )
  }

  async setBetaUpdates(enabled: boolean): Promise<void> {
    this.appConfig.betaUpdates = enabled
    await this.persistConfig()
    this.deps.log.info(
      { event: 'settings.changed', setting: 'betaUpdates', value: enabled },
      'Changed a setting',
    )
  }

  /** Nothing would be interrupted by a restart: no game open or settling, no save being applied, nobody downloading from us. */
  isSafeToRestart(): boolean {
    const anyWorldBusy = this.appConfig.worlds.some((world) => {
      const session = this.sessions.get(world.id)
      return session?.state.playing || ['playing', 'pending-update'].includes(session?.runtime.status ?? '')
    })
    return !anyWorldBusy && this.friendsWaitingForLatest().length === 0
  }

  // ---- adding, changing and removing worlds -------------------------------------

  /** Warnings about other writers (links, junctions, cloud-sync folders). Never acts on them. */
  listFolderWarnings(localPath: string): Promise<string[]> {
    return listFolderWarnings(localPath)
  }

  /** Starts sharing a save folder from this PC, as a new world. */
  async addWorld(input: NewWorldInput): Promise<WorldConfig> {
    const clean = cleanWorldInput(input, this.appConfig.peers)
    const localPath = await checkLocalFolder(input.localPath, this.appConfig.worlds, this.deps.dataDir)
    const world: WorldConfig = {
      id: randomUUID(),
      ...clean,
      mode: 'contribute',
      localPath,
      addedAt: this.now(),
    }
    const store = new WorldStore(this.folders.stagingFolder(world.id), world.id)
    await store.init({
      worldId: world.id,
      name: world.name,
      gameId: world.gameId,
      createdBy: this.appConfig.deviceName,
      createdAt: this.now(),
    })
    await this.openWorldSession(world)
    this.appConfig.worlds.push(world)
    await this.persistConfig()
    await this.transport.shareWorldFolder(world)
    forWorld(this.deps.log, world).info(
      { event: 'world.added', gameId: world.gameId, sharedWith: world.sharedWith },
      `Started sharing world ${world.name}`,
    )
    void this.tick()
    return world
  }

  /** Accepts a friend's invitation to share a world, saving it into a local folder. */
  async joinWorld(folderId: string, input: NewWorldInput): Promise<WorldConfig> {
    const offer = this.transport.folderOffers.find((candidate) => candidate.folderId === folderId)
    if (!offer) throw new Error('That invitation is no longer pending.')
    const clean = cleanWorldInput(input, this.appConfig.peers)
    const localPath = await checkLocalFolder(input.localPath, this.appConfig.worlds, this.deps.dataDir)
    const id = folderId.slice(FOLDER_PREFIX.length)
    const sharedWith = [...new Set([...offer.offeredBy, ...clean.sharedWith])]
    const world: WorldConfig = { id, ...clean, sharedWith, localPath, addedAt: this.now() }
    await this.openWorldSession(world)
    this.appConfig.worlds.push(world)
    await this.persistConfig()
    await this.transport.shareWorldFolder(world)
    this.transport.folderOffers = this.transport.folderOffers.filter(
      (candidate) => candidate.folderId !== folderId,
    )
    forWorld(this.deps.log, world).info(
      { event: 'world.joined', gameId: world.gameId, sharedWith: world.sharedWith },
      `Joined world ${world.name}`,
    )
    void this.tick()
    return world
  }

  async updateWorld(
    worldId: string,
    patch: Partial<Pick<NewWorldInput, 'name' | 'processNames' | 'include' | 'exclude' | 'sharedWith'>>,
  ): Promise<void> {
    const world = this.getWorldOrThrow(worldId)
    const clean = cleanWorldInput({ ...world, ...patch }, this.appConfig.peers)
    Object.assign(world, {
      name: clean.name,
      processNames: clean.processNames,
      include: clean.include,
      exclude: clean.exclude,
      sharedWith: clean.sharedWith,
    })
    await this.persistConfig()
    await this.transport.shareWorldFolder(world)
    forWorld(this.deps.log, world).info(
      { event: 'world.updated', changed: Object.keys(patch), sharedWith: world.sharedWith },
      `Changed world ${world.name}`,
    )
  }

  /** Stops sharing this world from this device. Live saves, backups and history stay on disk. */
  async removeWorld(worldId: string): Promise<void> {
    const world = this.getWorldOrThrow(worldId)
    await this.deps.syncthing?.removeFolder(worldId)
    this.appConfig.worlds = this.appConfig.worlds.filter((candidate) => candidate.id !== worldId)
    this.sessionFor(worldId).store.close()
    this.sessions.delete(worldId)
    await this.persistConfig()
    forWorld(this.deps.log, world).info({ event: 'world.removed' }, `Stopped sharing world ${world.name}`)
  }

  // ---- choices shared with everyone in a world ---------------------------------

  /** Sets the group's rule for when people continue a save separately. */
  async setPolicy(worldId: string, policy: Policy, preferredDeviceId?: string): Promise<void> {
    if (!POLICIES.includes(policy)) throw new Error('Unknown policy')
    if (policy === 'preferred-device' && !preferredDeviceId) throw new Error('Pick the preferred device.')
    const world = this.getWorldOrThrow(worldId)
    const keepVersions = await this.loadKeepVersions(worldId)
    await this.recordEvent(this.sessionFor(worldId).store, {
      kind: 'policy',
      changed: 'conflict',
      policy,
      preferredDeviceId: policy === 'preferred-device' ? preferredDeviceId : undefined,
      keepVersions,
    })
    forWorld(this.deps.log, world).info(
      { event: 'world.policy.set', policy, ...(policy === 'preferred-device' && { preferredDeviceId }) },
      `world ${world.name}: rule set to "${policy}"`,
    )
    void this.tick()
  }

  /** Sets how many versions keep their files, for everyone sharing this save. 0 keeps all. */
  async setKeepVersions(worldId: string, keepVersions: number): Promise<void> {
    if (!Number.isInteger(keepVersions) || keepVersions < 0 || keepVersions > MAX_KEEP_VERSIONS)
      throw new Error(`Keep between 1 and ${MAX_KEEP_VERSIONS} versions, or every version.`)
    const world = this.getWorldOrThrow(worldId)
    const session = this.sessionFor(worldId)
    const current = currentPolicy((await session.store.loadEvents(this.buildPublicKeyMap())).events)
    await this.recordEvent(session.store, {
      kind: 'policy',
      changed: 'retention',
      policy: current.policy,
      preferredDeviceId: current.preferredDeviceId,
      keepVersions,
    })
    forWorld(this.deps.log, world).info(
      { event: 'world.keep_versions.set', keepVersions },
      `world ${world.name}: keeping ${keepVersions || 'every'} version(s)`,
    )
    // Clear out versions past the new limit on the next tick.
    session.lastHousekeepingAt = 0
    void this.tick()
  }

  private async loadKeepVersions(worldId: string): Promise<number> {
    const { events } = await this.sessionFor(worldId).store.loadEvents(this.buildPublicKeyMap())
    return currentPolicy(events).keepVersions
  }

  /** Resolves a conflict by recording which candidate becomes the shared continuation. */
  async chooseCandidate(worldId: string, contentId: string): Promise<void> {
    const resolution = this.sessions.get(worldId)?.runtime.resolution
    if (!resolution || resolution.state !== 'conflict') throw new Error('There is no conflict to resolve.')
    const chosen = resolution.candidates.find((candidate) => candidate.contentId === contentId)
    if (!chosen) throw new Error('Unknown candidate')
    const { store } = this.sessionFor(worldId)
    const { events } = await store.loadEvents(this.buildPublicKeyMap())
    await this.recordEvent(store, {
      kind: 'decision',
      candidates: resolution.headIds,
      selected: chosen.versionIds[0],
      basis: 'user',
      seen: latestDecisions(events),
    })
    forWorld(this.deps.log, this.getWorldOrThrow(worldId)).info(
      { event: 'world.version.chosen', contentId, headIds: resolution.headIds },
      `Chose ${shortContentId(contentId)} to continue from`,
    )
    void this.tick()
  }

  /** Re-activates historical content as a new, attributed restore event. */
  async restoreVersion(worldId: string, contentId: string): Promise<void> {
    const world = this.getWorldOrThrow(worldId)
    const session = this.sessionFor(worldId)
    if (session.restoring) throw new Error('A restore is already in progress.')
    session.restoring = true
    try {
      // Let a cleanup already in progress finish before checking the files.
      await this.currentTick
      const { store } = session
      const { events } = await store.loadEvents(this.buildPublicKeyMap())
      const source = events
        .filter(isVersion)
        .filter((event) => event.contentId === contentId)
        .at(-1)
      if (!source) throw new Error('Unknown version')
      if ((await store.findMissingFiles(source.files)).length)
        throw new Error(
          'This version can’t be restored because some of its shared files are missing on this PC.',
        )
      await this.recordEvent(store, {
        kind: 'restore',
        contentId,
        files: source.files,
        parents: currentHeads(resolveAcceptedVersion(events)),
        restoredFrom: source.id,
        savedClockOffsetMs: fileClockOffset(source) ?? undefined,
      })
      forWorld(this.deps.log, world).info(
        { event: 'world.version.restored', contentId, restoredFrom: source.id },
        `world ${world.name}: restored ${shortContentId(contentId)}`,
      )
    } finally {
      session.restoring = false
    }
    void this.tick()
  }

  /** Hides the "your choice was overruled" notice. */
  async dismissOverruled(worldId: string, decisionId: string): Promise<void> {
    this.getWorldOrThrow(worldId)
    const { state, runtime } = this.sessionFor(worldId)
    state.dismissedOverrules = [...state.dismissedOverrules.slice(-DISMISSALS_REMEMBERED), decisionId]
    if (runtime.overruled?.decision.id === decisionId) runtime.overruled = null
    await this.saveWorldState(worldId)
    this.emit('change')
  }

  // ---- read models ---------------------------------------------------------

  private historyGraph(events: SyncEvent[]) {
    const cached = this.historyGraphs.get(events)
    if (cached) return cached
    const graph = buildGraph(events)
    const byContent = new Map<string, VersionEvent>()
    for (const event of events) if (isVersion(event)) byContent.set(event.contentId, event)
    const result = { graph, byId: new Map(graph.nodes.map((node) => [node.id, node])), byContent }
    this.historyGraphs.set(events, result)
    return result
  }

  async loadHistoryPage(worldId: string, offset: number, knownRevision?: number): Promise<HistoryPage> {
    this.getWorldOrThrow(worldId)
    const { store } = this.sessionFor(worldId)
    const { events, revision } = await store.loadEvents(this.buildPublicKeyMap())
    const { graph, byId, byContent } = this.historyGraph(events)
    const start = knownRevision === revision ? offset : 0
    const nodes = graph.nodes.slice(start, start + (start === 0 ? 10 : 20))
    const links = new Map<string, GraphNode>()
    const visible = new Set(nodes.map((node) => node.id))
    for (const node of nodes) {
      for (const id of [node.parentId, node.restoredFrom]) {
        const linked = id && byId.get(id)
        if (linked && !visible.has(linked.id)) links.set(linked.id, linked)
      }
    }
    const contents = new Set(nodes.map((node) => node.contentId))
    const versions = [...contents].map((id) => byContent.get(id)!)
    return {
      graph: { ...graph, nodes },
      links: [...links.values()],
      versionStorage: await measureVersionStorage(store, versions),
      offset: start,
      total: graph.nodes.length,
      revision,
    }
  }

  async loadHistory(worldId: string): Promise<{
    groups: (ContentGroup & { accepted: boolean; live: boolean })[]
    decisions: unknown[]
    graph: Graph
    versionStorage: Record<string, VersionStorage>
  }> {
    this.getWorldOrThrow(worldId)
    const session = this.sessionFor(worldId)
    const { events } = await session.store.loadEvents(this.buildPublicKeyMap())
    const resolution = resolveAcceptedVersion(events)
    const acceptedId = 'accepted' in resolution ? resolution.accepted.contentId : null
    const groups = buildHistory(events).map((group) => ({
      ...group,
      accepted: group.contentId === acceptedId,
      live: group.contentId === session.state.liveContentId,
    }))
    const decisions = events
      .filter((event) => event.kind === 'decision' || event.kind === 'policy')
      .sort((a, b) => b.at - a.at)
      .slice(0, HISTORY_DECISIONS_SHOWN)
      .map((event) => ({ ...event, sig: undefined }))
    const versionStorage = await measureVersionStorage(session.store, groups)
    return { groups, decisions, graph: this.historyGraph(events).graph, versionStorage }
  }

  /** Saves of known games found on this PC, most recently played first. */
  async discoverSaves(): Promise<(FoundSave & { added: boolean })[]> {
    const found = await findSaves(GAMES, { documents: this.deps.documentsDir, ...this.deps.places })
    const isAlreadyShared = (path: string): boolean =>
      this.appConfig.worlds.some((world) => isSamePath(world.localPath, path))
    return found
      .map((save) => ({ ...save, added: isAlreadyShared(save.path) }))
      .sort((a, b) => b.lastPlayedAt - a.lastPlayedAt)
  }

  buildSnapshot(): EngineSnapshot {
    return assembleSnapshot({
      config: this.appConfig,
      syncthingId: this.deps.syncthing?.myId ?? '',
      inviteCode: this.deps.syncthing?.myId ? this.createInviteCode() : '',
      transportError: this.transport.transportError,
      lastClockCheck: this.lastClockCheck,
      peerConnections: this.transport.peerConnections,
      lastSeenBySyncthingId: this.transport.lastSeenBySyncthingId,
      pendingDevices: this.transport.pendingDevices,
      friendRequests: this.transport.friendRequests,
      folderOffers: this.transport.folderOffers,
      sessions: this.sessions,
      runningProcesses: this.runningProcesses,
      processDetectionError: this.processDetectionError,
      now: () => this.now(),
      findPeer: (deviceId) => this.findPeer(deviceId),
      listUploadsForWorld: (worldId) => this.listUploadsForWorld(worldId),
    })
  }

  /** Everything useful for a bug report, without keys. */
  async buildDiagnostics(): Promise<Record<string, unknown>> {
    const { identity, syncthingApiKey: _apiKey, ...safeConfig } = this.appConfig
    const worlds: Record<string, unknown> = {}
    for (const world of this.appConfig.worlds) {
      const session = this.sessionFor(world.id)
      const { events, rejected } = await session.store.loadEvents(this.buildPublicKeyMap())
      worlds[world.id] = {
        state: session.state,
        runtime: { ...session.runtime, notified: undefined },
        events: events.length,
        rejected,
        resolution: resolveAcceptedVersion(events),
      }
    }
    return {
      generatedAt: new Date(this.now()).toISOString(),
      platform: process.platform,
      deviceId: identity.deviceId,
      config: safeConfig,
      transportError: this.transport.transportError,
      worlds,
    }
  }
}

/** What this PC saved about a world last time, or null when there's nothing readable. */
async function readSavedState(path: string): Promise<Partial<WorldState> | null> {
  try {
    return JSON.parse(await readFile(path, 'utf8'))
  } catch {
    return null
  }
}

/** The versions a new version continues from: every competing one during a conflict, else the accepted one. */
function currentHeads(resolution: Resolution): string[] {
  if (resolution.state === 'conflict') return resolution.headIds
  if ('accepted' in resolution) return resolution.accepted.versionIds
  return []
}

/** Whether two paths name the same folder, ignoring case as Windows does. */
function isSamePath(a: string, b: string): boolean {
  return resolvePath(a).toLowerCase() === resolvePath(b).toLowerCase()
}
