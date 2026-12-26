// The engine's side of the sync transport (Syncthing): telling it what to share, asking it
// who's connected and what other PCs want, and remembering the answers between ticks.

import { forWorld, type Logger } from '../logger'
import { activePeersFor, type AppConfig, type Peer, type WorldConfig } from './config'
import {
  sortConnectionAttempts,
  type FolderOffer,
  type FriendRequest,
  type PendingDevice,
} from './incomingRequests'
import { FOLDER_PREFIX, type PendingFolder, type Syncthing } from './syncthing'
import type { Upload, WorldSession } from './worldSession'

export interface TransportPollerContext {
  syncthing: Syncthing | null
  config: AppConfig
  stagingFolder: (worldId: string) => string
  prepareWorldShare: (world: WorldConfig) => Promise<void>
  createInviteCode: () => string
  persistConfig: () => Promise<void>
  log: Logger
}

export class TransportPoller {
  /** Why the transport can't be used right now, or null when it's fine. */
  transportError: string | null = null
  /** PCs that tried to connect without a valid invite (older SaveRelay versions). */
  pendingDevices: PendingDevice[] = []
  /** Connection attempts that carry a valid invite: someone added us and waits for us to accept. */
  friendRequests: FriendRequest[] = []
  folderOffers: FolderOffer[] = []
  /** Whether each friend is connected right now, by their transport id. */
  peerConnections: Record<string, boolean> = {}
  /** When each friend was last connected, by their transport id. */
  lastSeenBySyncthingId: Record<string, number> = {}
  /** Worlds whose staging store changed locally since the transport last scanned it. */
  private worldsToRescan = new Set<string>()
  private retiredObjects = new Map<string, string>()

  constructor(private readonly ctx: TransportPollerContext) {}

  /** Logs friends coming online or going offline, then remembers who's connected now. */
  private logConnectionChanges(connections: Record<string, boolean>): void {
    for (const peer of this.ctx.config.peers) {
      if (peer.removed) continue
      const was = !!this.peerConnections[peer.syncthingId]
      const now = !!connections[peer.syncthingId]
      if (was === now) continue
      this.ctx.log.info(
        {
          event: now ? 'friend.connected' : 'friend.disconnected',
          deviceId: peer.deviceId,
          friend: peer.name,
        },
        `${peer.name} ${now ? 'is online' : 'went offline'}`,
      )
    }
    this.peerConnections = connections
  }

  isConnected(peer: Peer): boolean {
    return !!this.peerConnections[peer.syncthingId]
  }

  /** Remembers that a world's shared history changed here, so the transport looks at it again. */
  markForRescan(worldId: string): void {
    this.worldsToRescan.add(worldId)
  }

  /** Update local retention even between cleanup passes, so reused objects become eligible to sync. */
  async ignoreRetiredObjects(worldId: string, hashes: Set<string>): Promise<boolean> {
    const syncthing = this.ctx.syncthing
    if (!syncthing?.running) return false
    const sorted = [...hashes].sort()
    const key = sorted.join('\n')
    if (this.retiredObjects.get(worldId) !== key) {
      await syncthing.ignoreRetiredObjects(worldId, sorted)
      // A failed ignore update or scan must be retried before any local deletion.
      this.retiredObjects.set(worldId, key)
    }
    return true
  }

  /** Tells the transport this PC's name, its friends and the worlds it shares. Done once at start. */
  async pushConfig(): Promise<void> {
    const syncthing = this.ctx.syncthing
    if (!syncthing?.running) return
    try {
      await syncthing.setOwnName(this.ctx.createInviteCode())
      for (const peer of this.ctx.config.peers) {
        if (peer.removed) await syncthing.removeDevice(peer.syncthingId)
        else await syncthing.ensureDevice(peer.syncthingId, peer.name)
      }
      for (const world of this.ctx.config.worlds) await this.shareWorldFolder(world)
      this.transportError = null
    } catch (err) {
      this.transportError = String(err)
      this.ctx.log.error({ event: 'transport.config.failed', err }, 'transport config failed')
    }
  }

  /** Shares a world's staging folder with exactly the friends it's shared with. */
  async shareWorldFolder(world: WorldConfig): Promise<void> {
    const syncthing = this.ctx.syncthing
    if (!syncthing?.running) return
    const syncthingIds = activePeersFor(this.ctx.config.peers, world).map((peer) => peer.syncthingId)
    await this.ctx.prepareWorldShare(world)
    await syncthing.ensureFolder(world.id, world.name, this.ctx.stagingFolder(world.id), syncthingIds)
  }

  async scanHistory(worldId: string): Promise<boolean> {
    const syncthing = this.ctx.syncthing
    if (!syncthing?.running) return false
    await syncthing.scan(worldId, 'events')
    return true
  }

  /** Asks the transport to look again at worlds whose shared history changed on this PC. */
  async rescanChangedWorlds(): Promise<void> {
    const syncthing = this.ctx.syncthing
    if (!syncthing?.running) return
    for (const worldId of [...this.worldsToRescan]) {
      if (!this.ctx.config.worlds.some((world) => world.id === worldId)) {
        this.worldsToRescan.delete(worldId)
        continue
      }
      try {
        // Events first and waited on: they're small and tell friends what's new. Hashing
        // new save blobs can take longer than a request may wait, so that scan runs on its own.
        await syncthing.scan(worldId, 'events')
        this.worldsToRescan.delete(worldId)
        void syncthing
          .scan(worldId)
          .catch((err) =>
            this.ctx.log.warn({ event: 'transport.rescan.failed', worldId, err }, 'transport rescan failed'),
          )
      } catch (err) {
        this.ctx.log.warn({ event: 'transport.rescan.failed', worldId, err }, 'transport rescan failed')
      }
    }
  }

  /** Reads who's connected and what other PCs are asking for. */
  async poll(): Promise<void> {
    const errorBefore = this.transportError
    await this.readTransport()
    if (this.transportError === errorBefore) return
    if (this.transportError)
      this.ctx.log.warn({ event: 'transport.unavailable', reason: this.transportError }, this.transportError)
    else this.ctx.log.info({ event: 'transport.recovered' }, 'Sync transport is working again')
  }

  private async readTransport(): Promise<void> {
    const syncthing = this.ctx.syncthing
    if (!syncthing) {
      this.transportError = 'Sync transport is not available in this build.'
      return
    }
    if (!syncthing.running) {
      this.transportError = 'Sync transport is not running.'
      return
    }
    try {
      this.logConnectionChanges(await syncthing.connections())
      this.lastSeenBySyncthingId = await syncthing.lastSeen()
      const attempts = sortConnectionAttempts(await syncthing.pendingDevices(), this.ctx.config)
      this.friendRequests = attempts.friendRequests
      this.pendingDevices = attempts.pendingDevices
      await this.sortFolderOffers(await syncthing.pendingFolders())
      this.transportError = null
    } catch (err) {
      this.transportError = String(err)
    }
  }

  /**
   * Offers to share a save from trusted friends. A friend offering a save this PC already
   * shares is added to it; other saves become invitations. Offers from anyone else are ignored.
   */
  private async sortFolderOffers(offers: PendingFolder[]): Promise<void> {
    const config = this.ctx.config
    this.folderOffers = []
    for (const offer of offers) {
      const worldId = offer.folderId.slice(FOLDER_PREFIX.length)
      const trustedOfferers = config.peers.filter(
        (peer) => !peer.removed && offer.offeredBy.includes(peer.syncthingId),
      )
      if (trustedOfferers.length === 0) continue
      const existing = config.worlds.find((world) => world.id === worldId)
      if (existing) {
        // A trusted friend shares a world we already sync: complete the mesh.
        const newFriendIds = trustedOfferers
          .map((peer) => peer.deviceId)
          .filter((deviceId) => !existing.sharedWith.includes(deviceId))
        if (newFriendIds.length) {
          existing.sharedWith.push(...newFriendIds)
          await this.shareWorldFolder(existing)
          await this.ctx.persistConfig()
          forWorld(this.ctx.log, existing).info(
            { event: 'world.friends.added', deviceIds: newFriendIds },
            `world ${existing.name}: now also syncing with ${newFriendIds.join(', ')}`,
          )
        }
      } else {
        this.folderOffers.push({ ...offer, offeredBy: trustedOfferers.map((peer) => peer.deviceId) })
      }
    }
  }

  /** Tracks shared-folder bytes still pending for each online friend. */
  async pollUploads(sessions: Map<string, WorldSession>): Promise<void> {
    const syncthing = this.ctx.syncthing
    for (const world of this.ctx.config.worlds) {
      const session = sessions.get(world.id)
      if (!session) continue
      const uploads = new Map<string, Upload>()
      for (const peer of activePeersFor(this.ctx.config.peers, world)) {
        if (!this.isConnected(peer) || !syncthing?.running) continue
        const needBytes = await syncthing.needBytes(world.id, peer.syncthingId).catch(() => 0)
        if (needBytes > 0) {
          const previousPeak = session.uploads.get(peer.deviceId)?.peakBytes ?? 0
          uploads.set(peer.deviceId, { needBytes, peakBytes: Math.max(needBytes, previousPeak) })
        }
      }
      session.uploads = uploads
    }
  }
}
