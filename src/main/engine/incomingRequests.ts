// Making sense of what other PCs ask of this one: connecting as a friend, or sharing a save.

import { decodeInvite } from '../../core/identity'
import type { AppConfig } from './config'

/** A PC that tried to connect without being a friend. */
export interface PendingDevice {
  deviceId: string
  name: string
  address: string
}

/** Someone who added this PC with its invite code and waits for it to add them back. */
export interface FriendRequest {
  syncthingId: string
  deviceId: string
  name: string
  /** Their invite code, which accepting the request adds. */
  code: string
}

/** A save a trusted friend offered to share that this PC hasn't joined yet. */
export interface FolderOffer {
  folderId: string
  label: string
  /** Device ids of the trusted friends offering it. */
  offeredBy: string[]
}

/**
 * Splits unknown connection attempts into friend requests (they carry a
 * matching invite) and others (older SaveRelay versions). Unfriended and
 * ignored people stay quiet until this person adds them again.
 */
export function sortConnectionAttempts(
  attempts: PendingDevice[],
  config: AppConfig,
): { friendRequests: FriendRequest[]; pendingDevices: PendingDevice[] } {
  const friendRequests: FriendRequest[] = []
  const pendingDevices: PendingDevice[] = []
  for (const attempt of attempts) {
    const isKnownPeer = config.peers.some((peer) => peer.syncthingId === attempt.deviceId)
    if (isKnownPeer || config.ignoredRequests?.includes(attempt.deviceId)) continue
    // The connecting PC sends its invite code as its name.
    const invite = decodeInvite(attempt.name)
    // The invite must belong to the PC that's actually connecting, or anyone could pose as anyone.
    const isGenuineRequest =
      invite !== null &&
      invite.syncthingId === attempt.deviceId &&
      invite.deviceId !== config.identity.deviceId
    if (isGenuineRequest) {
      friendRequests.push({
        syncthingId: attempt.deviceId,
        deviceId: invite.deviceId,
        name: invite.name,
        code: attempt.name,
      })
    } else {
      pendingDevices.push(attempt)
    }
  }
  return { friendRequests, pendingDevices }
}
