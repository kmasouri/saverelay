// Renderer-side view of the main process state. Mirrors the snapshot the engine builds.
// Types the main process shares with the page come straight from core, so they can't drift apart.

import type { Candidate, PolicySetting } from '../../../core/reconcile'
import type { Policy, WorldStatus } from '../../../core/types'

export { waitingForLatestLine } from '../../../core/names'
export { DEFAULT_KEEP_VERSIONS, MAX_KEEP_VERSIONS } from '../../../core/versionLimits'
export type { Graph, GraphNode, HistoryPage, VersionStorage } from '../../../core/graph'
export type { Policy, WorldStatus }

export interface World {
  id: string
  name: string
  gameId: string
  localPath: string
  processNames: string[]
  include: string[]
  exclude: string[]
  sharedWith: string[]
  mode: 'contribute' | 'receive'
  status: WorldStatus
  detail: string
  warnings: string[]
  pendingUpdate: boolean
  policy: PolicySetting
  /** Space this save takes on this PC (history and backups); null until first counted. */
  storage: { historyBytes: number; backupBytes: number; checkedAt: number } | null
  historyCleanupBlocked: boolean
  historyRevision: number
  download: Download | null
  conflict: Candidate[] | null
  autoNote: string | null
  /** Online friends with shared-folder sync pending. */
  historySync: { deviceId: string; name: string; percent: number }[]
  friendsWaitingForLatest: string[]
  /** This PC's choice that lost to a friend's made at about the same time, until dismissed. */
  overruled: { decisionId: string; at: number; byName: string } | null
  acceptedContentId: string | null
  liveContentId: string | null
  lastAppliedAt: number
  lastCaptureAt: number
}

export interface Download {
  haveBytes: number
  totalBytes: number
  fromNames: string[]
  fromLastSeenAt: number
  savedAt: number
  paused: boolean
  etaSeconds: number | null
}

export const downloadPercent = (d: Download): number =>
  d.totalBytes ? Math.floor((d.haveBytes / d.totalBytes) * 100) : 0

/** "DefectiveWombat's save from Nov 26 · 480 MB of 843 MB · about 2 min left", or why it's paused. */
export function downloadLine(d: Download): string {
  const hasSenders = d.fromNames.length > 0
  const senders = hasSenders ? d.fromNames.join(' and ') : 'a friend'
  if (d.paused) {
    const verb = d.fromNames.length > 1 ? 'are' : 'is'
    const lastOnline = d.fromLastSeenAt ? ` · last online ${when(d.fromLastSeenAt)}` : ''
    return `Continues when ${senders} ${verb} online${lastOnline}`
  }
  const whose = hasSenders ? `${senders}’s` : 'The'
  const progress = `${bytes(d.haveBytes)} of ${bytes(d.totalBytes)}`
  return `${whose} save from ${when(d.savedAt)} · ${progress}${describeTimeLeft(d.etaSeconds)}`
}

/** " · about 2 min left", or nothing until there's a download speed to go on. */
function describeTimeLeft(etaSeconds: number | null): string {
  if (etaSeconds === null) return ''
  if (etaSeconds < 60) return ' · less than a minute left'
  const amount =
    etaSeconds < 3600 ? `${Math.round(etaSeconds / 60)} min` : `${(etaSeconds / 3600).toFixed(1)} h`
  return ` · about ${amount} left`
}

export interface Game {
  id: string
  name: string
  processNames: string[]
  include: string[]
  exclude: string[]
  notes: string
}

export interface UpdateState {
  status: 'disabled' | 'idle' | 'checking' | 'downloading' | 'ready' | 'up-to-date' | 'error'
  version?: string
  progress?: number
  error?: string
  checkedAt?: number
}

export interface AppState {
  device: {
    name: string
    nameChosen: boolean
    deviceId: string
    syncthingId: string
    invite: string
    startAtLogin: boolean
    autoUpdate: boolean
    betaUpdates: boolean
  }
  transport: { ok: boolean; error: string | null }
  processDetectionError: string | null
  /** How far off this PC's clock is ("7 minutes ahead"), when it's enough to warn about. */
  clockWarning: string | null
  peers: { deviceId: string; name: string; connected: boolean; lastSeenAt: number; addedAt: number }[]
  pendingDevices: { deviceId: string; name: string; address: string }[]
  friendRequests: { syncthingId: string; deviceId: string; name: string }[]
  invitations: { folderId: string; label: string; offeredBy: string[] }[]
  games: Game[]
  runningGameIds: string[]
  worlds: World[]
  app: { version: string; packaged: boolean; logFile: string; crashedLastTime: boolean }
  update: UpdateState
}

export interface Discovered {
  gameId: string
  gameName: string
  name: string
  path: string
  added: boolean
  lastPlayedAt: number
}

export interface WorldInput {
  name: string
  gameId: string
  localPath: string
  processNames: string[]
  include: string[]
  exclude: string[]
  sharedWith: string[]
  mode?: 'contribute' | 'receive'
}

declare global {
  interface Window {
    sr: {
      invoke(name: string, ...args: unknown[]): Promise<unknown>
      onState(cb: (state: AppState) => void): () => void
    }
  }
}

export function call<T = void>(name: string, ...args: unknown[]): Promise<T> {
  return window.sr.invoke(name, ...args) as Promise<T>
}

export const STATUS_LABEL: Record<WorldStatus, string> = {
  'setting-up': 'Setting up',
  'up-to-date': 'Ready to play',
  playing: 'Playing',
  'waiting-for-peer': 'Downloading',
  'pending-update': 'Updating',
  conflict: 'Pick a version',
  error: 'Problem',
}

export const POLICY_LABEL: Record<Policy, string> = {
  ask: 'Ask everyone to pick one',
  'latest-modified': 'Newest save wins',
  'preferred-device': "One person's save wins",
}

export function when(ms: number): string {
  if (!ms) return 'never'
  const d = new Date(ms)
  const diff = Date.now() - ms
  if (diff < 60_000) return 'just now'
  if (diff < 3_600_000) return `${Math.round(diff / 60_000)} min ago`
  if (diff < 86_400_000) return `${Math.round(diff / 3_600_000)} h ago`
  return d.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })
}

export function exact(ms: number): string {
  return new Date(ms).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'medium' })
}

export function bytes(n: number): string {
  if (n < 1024) return `${n} B`
  if (n < 1024 ** 2) return `${(n / 1024).toFixed(1)} KB`
  if (n < 1024 ** 3) return `${(n / 1024 ** 2).toFixed(1)} MB`
  return `${(n / 1024 ** 3).toFixed(2)} GB`
}

export function storageLine({ historyBytes, backupBytes }: NonNullable<World['storage']>): string {
  const total = `${bytes(historyBytes + backupBytes)} used locally by this save`
  if (!backupBytes) return total
  return `${total} · ${bytes(historyBytes)} shared save data · ${bytes(backupBytes)} local backups`
}

export const splitList = (s: string): string[] =>
  s
    .split(/[,\n]/)
    .map((x) => x.trim())
    .filter(Boolean)
