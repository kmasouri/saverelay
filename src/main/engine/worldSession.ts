// Everything the engine keeps about one shared save while the app runs, in one place.

import type { Overruled, Resolution } from '../../core/reconcile'
import type { WorldStatus } from '../../core/types'
import type { WorldStore } from './store'

/**
 * Saved to state/<worldId>.json after every tick that changes it, so it survives restarts.
 * The field names are that file's format: don't rename them.
 */
export interface WorldState {
  /** Version ids the live folder currently corresponds to (the next capture's parents). */
  basis: string[]
  /** Version ids live when the current/last game session started. */
  sessionBasis: string[]
  /** Fingerprint (names, sizes, times) of the live folder when it was last captured or replaced. */
  liveSig: string | null
  /** Shared content represented by the live folder, excluding ignored returning old saves. */
  liveContentId: string | null
  /** The live folder has been captured or replaced at least once. */
  initialized: boolean
  /** The game was running at the last tick. */
  playing: boolean
  /** When the game last closed; saves aren't read until they've had time to finish writing. */
  exitedAt: number
  /** Fingerprint of a change seen in the live folder, waiting to settle before it's captured. */
  pendingSig: string | null
  /** When that change was first seen. */
  pendingSince: number
  /** Conflicts this PC already recorded an automatic decision for (their head ids, comma-joined). */
  decided: string[]
  /** This PC's overruled decisions the user has acknowledged. */
  dismissedOverrules: string[]
  lastAppliedAt: number
  lastCaptureAt: number
}

/** An incoming save that hasn't fully arrived yet. */
export interface Download {
  haveBytes: number
  totalBytes: number
  /** Who made the save being downloaded (never this PC). */
  fromDeviceIds: string[]
  /** When that save was written. */
  savedAt: number
  /** Nobody who could send it is online. */
  paused: boolean
  /** Rough time left at the recent speed; null until there's a speed to go on. */
  etaSeconds: number | null
}

/** Kept in memory only and rebuilt on every start. */
export interface WorldRuntime {
  status: WorldStatus
  download?: Download | null
  /** Last progress reading, for the speed estimate. */
  downloadSample?: { contentId: string; at: number; haveBytes: number; rate: number }
  detail: string
  warnings: string[]
  resolution: Resolution | null
  /** The content each device last reported capturing or applying to its live folder. */
  reportedContentIds: Map<string, string>
  pendingUpdate: boolean
  /** This PC's newest choice that lost to a friend's made at about the same time. */
  overruled: Overruled | null
  /** Notifications already shown, so each one is shown once. */
  notified: Set<string>
  /** How many shared records were last ignored as untrusted or invalid. */
  rejectedCount: number
  historyRevision: number
}

/** The sync transport’s estimate of a friend’s pending shared-folder bytes. */
export interface Upload {
  /** Bytes they still need. */
  needBytes: number
  /** The most they needed during this download, for the progress percentage. */
  peakBytes: number
}

export interface WorldSession {
  state: WorldState
  runtime: WorldRuntime
  /** This world's staging folder: shared history and save files, synced between friends. */
  store: WorldStore
  /** When old versions and backups were last cleared; 0 means not yet this run. */
  lastHousekeepingAt: number
  /** Retention limit seen at the last cleanup, so remote changes can trigger another pass. */
  lastKeepVersions: number | null
  historyCleanupBlocked: boolean
  restoring: boolean
  /** Space this world takes on this PC; null until first counted. */
  storage: { historyBytes: number; backupBytes: number; checkedAt: number } | null
  /** Online friends with shared-folder bytes pending, by device id. */
  uploads: Map<string, Upload>
}

/** A world's state as saved on disk, with defaults for anything missing. */
export function createWorldState(saved: Partial<WorldState> | null): WorldState {
  return {
    basis: [],
    sessionBasis: [],
    liveSig: null,
    liveContentId: null,
    initialized: false,
    playing: false,
    exitedAt: 0,
    pendingSig: null,
    pendingSince: 0,
    decided: [],
    dismissedOverrules: [],
    lastAppliedAt: 0,
    lastCaptureAt: 0,
    ...saved,
  }
}

export function createWorldRuntime(): WorldRuntime {
  return {
    status: 'setting-up',
    detail: '',
    warnings: [],
    resolution: null,
    reportedContentIds: new Map(),
    pendingUpdate: false,
    overruled: null,
    notified: new Set(),
    rejectedCount: 0,
    historyRevision: 0,
  }
}

/** Shows a new status. A download in progress is only shown while waiting for one. */
export function setStatus(runtime: WorldRuntime, status: WorldStatus, detail = ''): void {
  runtime.status = status
  runtime.detail = detail
  if (status !== 'waiting-for-peer') runtime.download = null
}
