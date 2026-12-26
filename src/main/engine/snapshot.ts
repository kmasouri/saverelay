// The read-only picture of the engine that the page and the tray show.

import { GAMES } from '../../core/games'
import type { Candidate } from '../../core/reconcile'
import type { Policy } from '../../core/types'
import { DEFAULT_KEEP_VERSIONS } from '../../core/versionLimits'
import { describeClockOffset, isClockFarOff } from './clockWarning'
import type { AppConfig, Peer, WorldConfig } from './config'
import type { FolderOffer, FriendRequest, PendingDevice } from './incomingRequests'
import { isGameRunning } from './process'
import type { WorldSession } from './worldSession'

/** Everything the snapshot is built from. */
export interface SnapshotSources {
  config: AppConfig
  /** This PC's id in the sync transport; empty while the transport isn't running. */
  syncthingId: string
  inviteCode: string
  transportError: string | null
  lastClockCheck: { offsetMs: number; checkedAt: number } | null
  /** Whether each friend is connected right now, by their transport id. */
  peerConnections: Record<string, boolean>
  /** When each friend was last connected, by their transport id. */
  lastSeenBySyncthingId: Record<string, number>
  pendingDevices: PendingDevice[]
  friendRequests: FriendRequest[]
  folderOffers: FolderOffer[]
  sessions: Map<string, WorldSession>
  processDetectionError: string | null
  runningProcesses: Set<string>
  now: () => number
  findPeer: (deviceId: string) => Peer | undefined
  listUploadsForWorld: (
    worldId: string,
  ) => { deviceId: string; name: string; percent: number; waitingForLatest: boolean }[]
}

export function assembleSnapshot(sources: SnapshotSources) {
  const { config, runningProcesses } = sources
  const runningGameIds = new Set<string>()
  for (const game of GAMES) {
    if (isGameRunning(runningProcesses, game.processNames)) runningGameIds.add(game.id)
  }
  for (const world of config.worlds) {
    if (isGameRunning(runningProcesses, world.processNames)) runningGameIds.add(world.gameId)
  }
  return {
    runningGameIds: [...runningGameIds],
    processDetectionError: sources.processDetectionError,
    device: {
      name: config.deviceName,
      nameChosen: !!config.nameChosen,
      deviceId: config.identity.deviceId,
      syncthingId: sources.syncthingId,
      invite: sources.inviteCode,
      startAtLogin: config.startAtLogin,
      autoUpdate: !!config.autoUpdate,
      betaUpdates: config.betaUpdates === true,
    },
    transport: { ok: !sources.transportError, error: sources.transportError },
    /** Set when this PC's clock is far enough off to warn about. */
    clockWarning:
      sources.lastClockCheck && isClockFarOff(sources.lastClockCheck.offsetMs)
        ? describeClockOffset(sources.lastClockCheck.offsetMs)
        : null,
    peers: config.peers
      .filter((peer) => !peer.removed)
      .map((peer) => {
        const connected = !!sources.peerConnections[peer.syncthingId]
        return {
          deviceId: peer.deviceId,
          name: peer.name,
          connected,
          lastSeenAt: connected ? sources.now() : (sources.lastSeenBySyncthingId[peer.syncthingId] ?? 0),
          addedAt: peer.addedAt,
        }
      }),
    pendingDevices: sources.pendingDevices,
    // The invite code stays in the main process.
    friendRequests: sources.friendRequests.map(({ syncthingId, deviceId, name }) => ({
      syncthingId,
      deviceId,
      name,
    })),
    invitations: sources.folderOffers.map((offer) => ({
      folderId: offer.folderId,
      label: offer.label,
      offeredBy: offer.offeredBy.map((deviceId) => sources.findPeer(deviceId)?.name ?? deviceId),
    })),
    games: GAMES.map((game) => ({
      id: game.id,
      name: game.name,
      processNames: game.processNames,
      include: game.include,
      exclude: game.exclude,
      notes: game.notes,
    })),
    worlds: config.worlds.map((world) => describeWorld(world, sources)),
  }
}

function describeWorld(world: WorldConfig, sources: SnapshotSources) {
  // A world that's just been added may not have its session open yet.
  const session = sources.sessions.get(world.id)
  const runtime = session?.runtime
  const state = session?.state
  const resolution = runtime?.resolution
  const uploads = sources.listUploadsForWorld(world.id)
  const candidates: Candidate[] = resolution && resolution.state !== 'empty' ? resolution.candidates : []
  return {
    ...world,
    status: runtime?.status ?? 'setting-up',
    detail: runtime?.detail ?? '',
    warnings: runtime?.warnings ?? [],
    pendingUpdate: runtime?.pendingUpdate ?? false,
    policy: resolution?.policy ?? { policy: 'ask' as Policy, keepVersions: DEFAULT_KEEP_VERSIONS },
    storage: session?.storage ?? null,
    historyRevision: runtime?.historyRevision ?? 0,
    historyCleanupBlocked: session?.historyCleanupBlocked ?? false,
    download: runtime?.download
      ? {
          ...runtime.download,
          fromNames: runtime.download.fromDeviceIds.map(
            (deviceId) => sources.findPeer(deviceId)?.name ?? 'a friend',
          ),
          fromLastSeenAt: Math.max(
            0,
            ...runtime.download.fromDeviceIds.map(
              (deviceId) => sources.lastSeenBySyncthingId[sources.findPeer(deviceId)?.syncthingId ?? ''] ?? 0,
            ),
          ),
        }
      : null,
    conflict: resolution?.state === 'conflict' ? candidates : null,
    autoNote:
      resolution?.state === 'auto-resolved' || resolution?.state === 'conflict'
        ? (resolution.note ?? null)
        : null,
    historySync: uploads.map(({ deviceId, name, percent }) => ({ deviceId, name, percent })),
    friendsWaitingForLatest: uploads.filter((upload) => upload.waitingForLatest).map((upload) => upload.name),
    overruled: runtime?.overruled
      ? {
          decisionId: runtime.overruled.decision.id,
          at: runtime.overruled.decision.at,
          byName: runtime.overruled.by.deviceName,
        }
      : null,
    acceptedContentId: resolution && 'accepted' in resolution ? resolution.accepted.contentId : null,
    liveContentId: state?.liveContentId ?? null,
    lastAppliedAt: state?.lastAppliedAt ?? 0,
    lastCaptureAt: state?.lastCaptureAt ?? 0,
  }
}

export type EngineSnapshot = ReturnType<typeof assembleSnapshot>
