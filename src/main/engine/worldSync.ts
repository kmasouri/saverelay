// Keeping one shared save in step with the group. Every tick, per world:
//   game running  -> freeze; incoming content stays staged, never touches the live folder
//   game exited   -> wait for writes to settle, capture changed saves as a signed snapshot
//   idle          -> resolve shared history with the group policy and apply the accepted
//                    continuation (backed up + journaled) when its content is fully staged

import { rm, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { snapshotModifiedAt } from '../../core/history'
import { contentIdOf } from '../../core/manifest'
import {
  latestDecisions,
  overruledDecisions,
  resolveAcceptedVersion,
  type Candidate,
  type Resolution,
} from '../../core/reconcile'
import {
  compareEvents,
  isVersion,
  type AppliedEvent,
  type CaptureEvent,
  type FileEntry,
  type SyncEvent,
} from '../../core/types'
import { forWorld, type Logger } from '../logger'
import { applySnapshot, recoverJournal } from './applier'
import { describeClockOffset, isClockFarOff } from './clockWarning'
import type { WorldConfig } from './config'
import type { DataFolders } from './dataFolders'
import { isGameRunning } from './process'
import { scanFolder, type Scan } from './scanner'
import type { WorldStore } from './store'
import { setStatus, type WorldRuntime, type WorldSession, type WorldState } from './worldSession'

/** What syncing a world needs from the rest of the engine. */
export interface WorldSyncContext {
  /** This PC's device id. */
  myDeviceId: string
  folders: DataFolders
  now: () => number
  /** How long after the game closes before its saves are read. */
  settleMs: number
  /** How long a change must stay the same before it's captured. */
  stableMs: number
  log: Logger
  notify: (title: string, body: string) => void
  buildPublicKeyMap: () => Map<string, string>
  learnPeerNames: (events: SyncEvent[]) => Promise<void>
  isAnyFriendOnline: (world: WorldConfig) => boolean
  checkClock: () => Promise<number | null>
  recordEvent: (store: WorldStore, body: Record<string, unknown>) => Promise<SyncEvent>
}

type AutoResolved = Extract<Resolution, { state: 'auto-resolved' }>

/** How many unverifiable records are listed as warnings. */
const MAX_WARNINGS_SHOWN = 5
/** How many automatic decisions this PC remembers having recorded. */
const DECISIONS_REMEMBERED = 50
/** In the download speed estimate, how much the previous speed and the newest reading each count. */
const PREVIOUS_SPEED_WEIGHT = 0.7
const NEWEST_SPEED_WEIGHT = 0.3

/** The start of a content id, enough to tell versions apart in the log. */
export const shortContentId = (contentId: string): string => contentId.slice(0, 12)

export class WorldSyncer {
  private readonly history = new WeakMap<
    SyncEvent[],
    {
      resolution: Resolution
      reportedContentIds: Map<string, string>
      overruled: ReturnType<typeof overruledDecisions>
    }
  >()

  constructor(private readonly ctx: WorldSyncContext) {}

  /** One step of keeping a world in sync, run every tick. Problems are shown on the world, not thrown. */
  async syncWorld(
    world: WorldConfig,
    session: WorldSession,
    runningProcesses: Set<string> | null,
  ): Promise<void> {
    const { runtime } = session
    const before = { status: runtime.status, detail: runtime.detail }
    await this.syncStep(world, session, runningProcesses)
    if (runtime.status === before.status && runtime.detail === before.detail) return
    const { download } = runtime
    forWorld(this.ctx.log, world)[runtime.status === 'error' ? 'warn' : 'info'](
      {
        event: 'world.status.changed',
        from: before.status,
        to: runtime.status,
        detail: runtime.detail,
        ...(runtime.status === 'waiting-for-peer' &&
          download && {
            haveBytes: download.haveBytes,
            totalBytes: download.totalBytes,
            fromDeviceIds: download.fromDeviceIds,
            paused: download.paused,
          }),
      },
      `world ${world.name}: ${runtime.status}${runtime.detail ? ` (${runtime.detail})` : ''}`,
    )
  }

  private async syncStep(
    world: WorldConfig,
    session: WorldSession,
    runningProcesses: Set<string> | null,
  ): Promise<void> {
    const { state, runtime } = session
    const now = this.ctx.now()
    try {
      if (runningProcesses === null) {
        // Keep the game/session basis intact and restart settling after detection recovers.
        state.pendingSig = null
        state.exitedAt = now
        setStatus(runtime, 'error', 'Save changes paused: unable to check whether the game is running.')
        return
      }
      await this.rollBackInterruptedUpdate(world, state)
      if (!(await isFolder(world.localPath))) {
        setStatus(runtime, 'error', `Save folder not found: ${world.localPath}`)
        return
      }

      const publicKeys = this.ctx.buildPublicKeyMap()
      let { events, resolution, pendingArchive } = await this.readSharedHistory(world, session, publicKeys)

      if (isGameRunning(runningProcesses, world.processNames)) {
        this.showGameRunning(world, session, now)
        return
      }
      if (state.playing) {
        // The game has just closed.
        state.playing = false
        state.exitedAt = now
      }
      if (now - state.exitedAt < this.ctx.settleMs) {
        setStatus(runtime, 'playing', 'Waiting for the game to finish writing saves.')
        return
      }

      // 1. Capture local changes once the folder has been stable for a while.
      const scan = await scanFolder(world.localPath, world.include, world.exclude)
      if (scan.sig !== state.liveSig) {
        if (!this.haveChangesSettled(session, scan.sig, now)) return
        const result = await this.captureLocalChanges(world, session, scan, events)
        if (result === 'files-still-changing') return
        ;({ events, resolution, pendingArchive } = await this.readSharedHistory(world, session, publicKeys))
        if (pendingArchive) return
      }

      // 2. Follow the version the group accepted.
      await this.reconcile(world, session, resolution, events)
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      forWorld(this.ctx.log, world).error(
        { event: 'world.sync.failed', err },
        `world ${world.name}: ${message}`,
      )
      setStatus(runtime, 'error', message)
      this.notifyOnce(runtime, `error-${message}`, `${world.name}: sync problem`, message)
    }
  }

  /** If an update was cut off part-way (a crash or power cut), puts the previous saves back. */
  private async rollBackInterruptedUpdate(world: WorldConfig, state: WorldState): Promise<void> {
    const rolledBack = await recoverJournal(
      this.ctx.folders.journalFile(world.id),
      world.include,
      world.exclude,
    )
    if (!rolledBack) return
    // Forget what the folder held, so it's looked at afresh.
    state.liveSig = null
    state.liveContentId = null
    forWorld(this.ctx.log, world).warn(
      { event: 'world.rolled_back' },
      `world ${world.name}: rolled back an interrupted update`,
    )
    this.ctx.notify(world.name, 'An interrupted update was rolled back. Your previous saves are intact.')
  }

  /** Loads the group's history and works out what it means for this PC. */
  private async readSharedHistory(
    world: WorldConfig,
    session: WorldSession,
    publicKeys: Map<string, string>,
  ): Promise<{ events: SyncEvent[]; resolution: Resolution; pendingArchive: boolean }> {
    const { runtime } = session
    const { events, rejected, archivedOnly, revision } = await session.store.loadEvents(publicKeys)
    if (revision !== runtime.historyRevision) {
      await this.ctx.learnPeerNames(events)
      runtime.historyRevision = revision
    }
    runtime.warnings = rejected.slice(0, MAX_WARNINGS_SHOWN)
    if (rejected.length !== runtime.rejectedCount) {
      runtime.rejectedCount = rejected.length
      const log = forWorld(this.ctx.log, world)
      if (rejected.length) {
        log.warn(
          {
            event: 'world.events.rejected',
            count: rejected.length,
            reasons: rejected.slice(0, MAX_WARNINGS_SHOWN),
          },
          `world ${world.name}: ignoring ${rejected.length} shared record(s); clearing old versions is paused`,
        )
      } else {
        log.info(
          { event: 'world.events.rejected', count: 0 },
          `world ${world.name}: no shared records are ignored now`,
        )
      }
    }
    const { resolution, reportedContentIds } = this.summarizeHistory(events)
    // Packed versions were already retired. A pack can arrive ahead of the
    // newer loose records; an apparent head from it cannot be applied yet.
    const pendingArchive =
      resolution.state !== 'empty' &&
      resolution.candidates.some((candidate) => candidate.versionIds.some((id) => archivedOnly.has(id)))
    if (pendingArchive) {
      runtime.pendingUpdate = true
      runtime.resolution = null
    } else {
      runtime.resolution = resolution
      runtime.reportedContentIds = reportedContentIds
      runtime.pendingUpdate =
        'accepted' in resolution && resolution.accepted.contentId !== session.state.liveContentId
      this.updateOverruledNotice(world, session, events)
    }
    return { events, resolution, pendingArchive }
  }

  private summarizeHistory(events: SyncEvent[]) {
    const cached = this.history.get(events)
    if (cached) return cached
    const reports = new Map<string, CaptureEvent | AppliedEvent>()
    for (const event of events) {
      // A restore records a choice. Applying the restore confirms that the files are in place.
      if (event.kind !== 'capture' && event.kind !== 'applied') continue
      const previous = reports.get(event.deviceId)
      if (!previous || compareEvents(previous, event) < 0) reports.set(event.deviceId, event)
    }
    const summary = {
      resolution: resolveAcceptedVersion(events),
      reportedContentIds: new Map(Array.from(reports, ([deviceId, report]) => [deviceId, report.contentId])),
      overruled: overruledDecisions(events),
    }
    this.history.set(events, summary)
    return summary
  }

  /** While the game runs, its saves are left alone; a friend's newer save waits until it closes. */
  private showGameRunning(world: WorldConfig, session: WorldSession, now: number): void {
    const { state, runtime } = session
    if (!state.playing) {
      // The game has just started.
      state.playing = true
      state.sessionBasis = [...state.basis]
      if (runtime.pendingUpdate) {
        this.notifyOnce(
          runtime,
          `launch-race-${now}`,
          world.name,
          'The game started before the latest shared save was applied. Quit to the desktop to receive it.',
        )
        forWorld(this.ctx.log, world).warn(
          { event: 'world.update.missed_launch' },
          `world ${world.name}: the game started before the latest shared save was applied`,
        )
      }
    }
    setStatus(runtime, 'playing', runtime.pendingUpdate ? 'An update is queued for when you quit.' : '')
  }

  /**
   * True once a change in the live folder has looked the same for a while. A new change
   * starts the wait over.
   */
  private haveChangesSettled(session: WorldSession, scanSig: string, now: number): boolean {
    const { state, runtime } = session
    if (state.pendingSig !== scanSig) {
      state.pendingSig = scanSig
      state.pendingSince = now
      setStatus(runtime, 'pending-update', 'Waiting for save files to settle.')
      return false
    }
    return now - state.pendingSince >= this.ctx.stableMs
  }

  /**
   * Copies the live saves into the store and, when they're new, publishes them as a version.
   * Gives up if a file changes while it's being copied, so a half-written save is never shared.
   */
  private async captureLocalChanges(
    world: WorldConfig,
    session: WorldSession,
    scan: Scan,
    events: SyncEvent[],
  ): Promise<'recorded' | 'files-still-changing'> {
    const { state, store } = session
    const files: FileEntry[] = []
    for (const file of scan.files) {
      const stored = await store.putFile(join(world.localPath, ...file.path.split('/')))
      if (stored.size !== file.size) return this.startSettlingAgain(state)
      files.push({ path: file.path, size: stored.size, sha256: stored.sha256, mtimeMs: file.mtimeMs })
    }
    // A save that changed while we copied it would be a torn snapshot; try again later.
    const after = await scanFolder(world.localPath, world.include, world.exclude)
    if (after.sig !== scan.sig) return this.startSettlingAgain(state)

    const contentId = contentIdOf(world.id, files)
    if (contentId !== state.liveContentId && !onlyOldFilesReturned(files, state.liveContentId, events)) {
      // A PC that joined to receive doesn't publish the saves it had before; it takes the group's.
      const shouldPublish = files.length > 0 && (state.initialized || world.mode === 'contribute')
      if (shouldPublish) await this.publishVersion(world, session, contentId, files)
      state.liveContentId = contentId
    }
    // Remember the actual folder signature even when old files returned. Keep the shared
    // content identity in that case, so reconciliation doesn't remove them or publish them.
    state.liveSig = scan.sig
    state.pendingSig = null
    return 'recorded'
  }

  /** Forgets the change being waited on, so it has to settle again before it's captured. */
  private startSettlingAgain(state: WorldState): 'files-still-changing' {
    state.pendingSig = null
    return 'files-still-changing'
  }

  /** Shares captured saves with the group as a new signed version. */
  private async publishVersion(
    world: WorldConfig,
    session: WorldSession,
    contentId: string,
    files: FileEntry[],
  ): Promise<void> {
    const { state, store } = session
    // Checked now, not earlier: what counts is the clock the saves were just written with.
    const clockOffsetMs = await this.ctx.checkClock()
    if (clockOffsetMs !== null && isClockFarOff(clockOffsetMs)) {
      forWorld(this.ctx.log, world).warn(
        { event: 'clock.far_off', clockOffsetMs },
        `This PC's clock is ${describeClockOffset(clockOffsetMs)}`,
      )
      this.ctx.notify(
        world.name,
        `Your PC's clock is ${describeClockOffset(clockOffsetMs)}. This save's time was corrected, but fix the clock in Windows: Settings › Time & language › Date & time › Sync now.`,
      )
    }
    const event = await this.ctx.recordEvent(store, {
      kind: 'capture',
      contentId,
      files,
      parents: state.basis,
      reason: state.initialized ? 'local' : 'import',
      // Already checked just above; undefined (couldn't check) is left out of the note.
      clockOffsetMs: clockOffsetMs ?? undefined,
    })
    state.basis = [event.id]
    state.initialized = true
    state.lastCaptureAt = this.ctx.now()
    forWorld(this.ctx.log, world).info(
      { event: 'world.published', contentId, versionId: event.id, files: files.length },
      `world ${world.name}: published ${files.length} file(s) as ${shortContentId(contentId)}`,
    )
  }

  /** Tells this PC's user when their choice lost to a friend's made without knowing of it. */
  private updateOverruledNotice(world: WorldConfig, session: WorldSession, events: SyncEvent[]): void {
    const { state, runtime } = session
    const myOverruledChoices = this.summarizeHistory(events).overruled.filter(
      (overruled) =>
        overruled.decision.deviceId === this.ctx.myDeviceId && overruled.decision.basis === 'user',
    )
    const notDismissed = myOverruledChoices.filter(
      (overruled) => !state.dismissedOverrules.includes(overruled.decision.id),
    )
    runtime.overruled = notDismissed.at(-1) ?? null
    const { overruled } = runtime
    if (
      overruled &&
      this.notifyOnce(
        runtime,
        `overruled-${overruled.decision.id}`,
        world.name,
        `${overruled.by.deviceName} picked a different save at about the same time as you. Everyone continues from theirs; yours stays in history.`,
      )
    ) {
      forWorld(this.ctx.log, world).info(
        { event: 'world.choice.overruled', decisionId: overruled.decision.id, by: overruled.by.deviceName },
        `world ${world.name}: ${overruled.by.deviceName} picked a different save at about the same time`,
      )
    }
  }

  /** Brings the live folder to the version the group accepted, or shows why it can't yet. */
  private async reconcile(
    world: WorldConfig,
    session: WorldSession,
    resolution: Resolution,
    events: SyncEvent[],
  ): Promise<void> {
    const { state, runtime } = session
    if (resolution.state === 'empty') {
      const waitingForFirstSave = world.mode === 'receive' && !state.initialized
      setStatus(
        runtime,
        'up-to-date',
        waitingForFirstSave ? 'Waiting for a shared save from a friend.' : 'No shared saves yet.',
      )
      return
    }
    if (resolution.state === 'conflict') {
      runtime.pendingUpdate = false
      setStatus(runtime, 'conflict', `${resolution.candidates.length} competing versions need a choice.`)
      const notified = this.notifyOnce(
        runtime,
        `conflict-${resolution.headIds.join(',')}`,
        `${world.name}: choose a version`,
        'Friends continued this save separately. Open SaveRelay to pick which continuation to keep. Both are preserved.',
      )
      if (notified) {
        forWorld(this.ctx.log, world).warn(
          {
            event: 'world.conflict.found',
            headIds: resolution.headIds,
            contentIds: resolution.candidates.map((candidate) => candidate.contentId),
            ...(resolution.note && { note: resolution.note }),
          },
          `world ${world.name}: ${resolution.candidates.length} competing versions need a choice`,
        )
      }
      return
    }

    if (resolution.state === 'auto-resolved')
      await this.recordAutomaticDecision(world, session, resolution, events)

    const accepted = resolution.accepted
    if (accepted.contentId === state.liveContentId) {
      // The live folder already holds it.
      state.basis = accepted.versionIds
      state.initialized = true
      runtime.pendingUpdate = false
      setStatus(runtime, 'up-to-date')
      return
    }

    runtime.pendingUpdate = true
    const missingFiles = await session.store.findMissingFiles(accepted.files)
    if (missingFiles.length) {
      this.showDownloadProgress(world, runtime, accepted, missingFiles)
      return
    }
    await this.applyAcceptedVersion(world, session, accepted)
  }

  /** Records, once per conflict, the choice the group's rule made, so changing the rule later can't reopen it. */
  private async recordAutomaticDecision(
    world: WorldConfig,
    session: WorldSession,
    resolution: AutoResolved,
    events: SyncEvent[],
  ): Promise<void> {
    const { state, store } = session
    const conflictKey = resolution.headIds.join(',')
    const alreadyRecorded = events.some(
      (event) =>
        event.kind === 'decision' &&
        event.deviceId === this.ctx.myDeviceId &&
        [...event.candidates].sort().join(',') === conflictKey,
    )
    if (alreadyRecorded || state.decided.includes(conflictKey)) return
    await this.ctx.recordEvent(store, {
      kind: 'decision',
      candidates: resolution.headIds,
      selected: resolution.accepted.versionIds[0],
      basis: resolution.policy.policy,
      seen: latestDecisions(events),
    })
    state.decided = [...state.decided.slice(-DECISIONS_REMEMBERED), conflictKey]
    forWorld(this.ctx.log, world).info(
      {
        event: 'world.conflict.auto_resolved',
        policy: resolution.policy.policy,
        headIds: resolution.headIds,
        contentId: resolution.accepted.contentId,
      },
      `world ${world.name}: the "${resolution.policy.policy}" rule picked ${shortContentId(resolution.accepted.contentId)}`,
    )
  }

  /** Shows how much of the accepted version has arrived, and whether anyone's online to send the rest. */
  private showDownloadProgress(
    world: WorldConfig,
    runtime: WorldRuntime,
    accepted: Candidate,
    missingFiles: FileEntry[],
  ): void {
    const friendOnline = this.ctx.isAnyFriendOnline(world)
    const totalBytes = sumFileSizes(accepted.files)
    const haveBytes = totalBytes - sumFileSizes(missingFiles)
    setStatus(
      runtime,
      'waiting-for-peer',
      friendOnline ? 'Downloading the latest save.' : 'Paused until a friend is online.',
    )
    runtime.download = {
      haveBytes,
      totalBytes,
      fromDeviceIds: accepted.deviceIds.filter((deviceId) => deviceId !== this.ctx.myDeviceId),
      savedAt: accepted.modifiedAt,
      paused: !friendOnline,
      etaSeconds: this.estimateSecondsLeft(runtime, accepted.contentId, haveBytes, totalBytes, friendOnline),
    }
  }

  /** Seconds left at a smoothed recent speed, or null when there's nothing to go on. */
  private estimateSecondsLeft(
    runtime: WorldRuntime,
    contentId: string,
    haveBytes: number,
    totalBytes: number,
    moving: boolean,
  ): number | null {
    const now = this.ctx.now()
    const previous = runtime.downloadSample
    let bytesPerSecond = 0
    if (previous && previous.contentId === contentId && now > previous.at) {
      const latestSpeed = Math.max(0, haveBytes - previous.haveBytes) / ((now - previous.at) / 1000)
      bytesPerSecond = previous.rate
        ? previous.rate * PREVIOUS_SPEED_WEIGHT + latestSpeed * NEWEST_SPEED_WEIGHT
        : latestSpeed
    }
    runtime.downloadSample = { contentId, at: now, haveBytes, rate: bytesPerSecond }
    return moving && bytesPerSecond > 0 ? Math.ceil((totalBytes - haveBytes) / bytesPerSecond) : null
  }

  /** Replaces the live saves with the accepted version, backing up what was there first. */
  private async applyAcceptedVersion(
    world: WorldConfig,
    session: WorldSession,
    accepted: Candidate,
  ): Promise<void> {
    const { state, runtime, store } = session
    setStatus(runtime, 'pending-update', 'Applying the latest shared save.')
    // A receiver's original saves may never have been published to shared history.
    const joining = world.mode === 'receive' && !state.initialized
    const backupDir = this.ctx.folders.newBackupFolder(
      world.id,
      joining ? 'before-join' : 'rollback',
      this.ctx.now(),
    )
    state.liveSig = await applySnapshot({
      root: world.localPath,
      files: accepted.files,
      store,
      include: world.include,
      exclude: world.exclude,
      backupDir,
      journalPath: this.ctx.folders.journalFile(world.id),
    })
    state.liveContentId = accepted.contentId
    state.basis = accepted.versionIds
    state.initialized = true
    state.lastAppliedAt = this.ctx.now()
    runtime.pendingUpdate = false
    await this.ctx.recordEvent(store, {
      kind: 'applied',
      contentId: accepted.contentId,
      versionIds: accepted.versionIds,
    })
    if (!joining) {
      // The journal is gone. A locked file can wait for the next cleanup pass.
      await rm(backupDir, { recursive: true, force: true }).catch((err) => {
        forWorld(this.ctx.log, world).warn(
          { event: 'world.backup_cleanup.failed', err },
          `world ${world.name}: will retry removing the temporary backup`,
        )
      })
    }
    forWorld(this.ctx.log, world).info(
      {
        event: 'world.applied',
        contentId: accepted.contentId,
        versionIds: accepted.versionIds,
        from: accepted.deviceNames,
      },
      `world ${world.name}: applied ${shortContentId(accepted.contentId)} from ${accepted.deviceNames.join(', ')}`,
    )
    setStatus(runtime, 'up-to-date')
  }

  /** Shows a notification unless one with this key was already shown for this world. Returns whether it was shown. */
  private notifyOnce(runtime: WorldRuntime, key: string, title: string, body: string): boolean {
    if (runtime.notified.has(key)) return false
    runtime.notified.add(key)
    this.ctx.notify(title, body)
    return true
  }
}

async function isFolder(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isDirectory()
  } catch {
    return false
  }
}

function sumFileSizes(files: FileEntry[]): number {
  return files.reduce((total, file) => total + file.size, 0)
}

/** Cloud sync can resurrect old autosaves removed by a restore without any new gameplay. */
const historicalFingerprints = new WeakMap<SyncEvent[], Set<string>>()
const fileFingerprint = (file: FileEntry): string => `${file.path}\0${file.size}\0${file.sha256}`

function onlyOldFilesReturned(
  files: FileEntry[],
  liveContentId: string | null,
  events: SyncEvent[],
): boolean {
  const versions = events.filter(isVersion)
  const baseline = versions.find((event) => event.contentId === liveContentId)
  if (!baseline || files.length <= baseline.files.length) return false
  const current = new Map(files.map((file) => [file.path, file]))
  const sameContent = (a: FileEntry, b: FileEntry): boolean => a.size === b.size && a.sha256 === b.sha256
  // Deletions and edits always go through normal capture, regardless of timestamps.
  for (const previous of baseline.files) {
    const file = current.get(previous.path)
    if (!file || !sameContent(file, previous)) return false
    current.delete(previous.path)
  }
  const newestSave = snapshotModifiedAt(baseline.files)
  const additions = [...current.values()]
  if (additions.some((file) => file.mtimeMs >= newestSave)) return false
  let known = historicalFingerprints.get(events)
  if (!known) {
    known = new Set<string>()
    for (const event of versions) for (const file of event.files) known.add(fileFingerprint(file))
    historicalFingerprints.set(events, known)
  }
  return additions.every((file) => known.has(fileFingerprint(file)))
}
