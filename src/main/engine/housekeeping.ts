// Clearing out what a world no longer needs: files of versions past the group's
// limit, and backups beyond the newest few.

import { readdir, rm, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { filesToClear, type Graph, type VersionStorage } from '../../core/graph'
import type { ContentGroup } from '../../core/history'
import type { SyncEvent } from '../../core/types'
import type { WorldStore } from './store'

/** How often each save's old versions and backups are cleared and its size recounted. */
export const HOUSEKEEPING_INTERVAL_MS = 10 * 60_000

/** Backups taken before a friend's save replaces yours, kept per save on this PC. */
const BACKUPS_KEPT = 3

/** Total size of every file under a folder, in bytes. A missing folder counts as empty. */
export async function measureFolderSize(folder: string): Promise<number> {
  let total = 0
  for (const entry of await readdir(folder, { withFileTypes: true }).catch(() => [])) {
    const path = join(folder, entry.name)
    if (entry.isDirectory()) total += await measureFolderSize(path)
    else total += (await stat(path).catch(() => null))?.size ?? 0
  }
  return total
}

/**
 * Deletes files used exclusively by versions past the group's limit.
 * Returns null when an unverified record prevents cleanup.
 * Retirement is local: exclude the objects from Syncthing before unlinking them,
 * so cleanup never publishes a tombstone for bytes a later snapshot may reuse.
 */
const retiredByHistory = new WeakMap<SyncEvent[], Set<string>>()

export async function deleteFilesOfOldVersions(
  store: WorldStore,
  publicKeys: Map<string, string>,
  getGraph: (events: SyncEvent[]) => Graph,
  prepare: (retired: Set<string>) => Promise<boolean>,
  remove = true,
): Promise<number | null> {
  const { events, rejected } = await store.loadEvents(publicKeys)
  // A record we can't verify might name files we'd otherwise think unused.
  if (rejected.length) {
    // Previously retired objects may now be needed by a valid new snapshot.
    // Pause exclusions as well as deletion, so that snapshot can still download.
    await prepare(new Set())
    return null
  }
  let retired = retiredByHistory.get(events)
  if (!retired) {
    retired = filesToClear(events, getGraph(events))
    retiredByHistory.set(events, retired)
  }
  if (!(await prepare(retired)) || !remove) return 0
  let freed = 0
  for (const sha of retired) {
    const path = store.objectPath(sha)
    const size = (await stat(path).catch(() => null))?.size
    if (size === undefined) continue
    await rm(path, { force: true })
    freed += size
  }
  return freed
}

export async function measureVersionStorage(
  store: WorldStore,
  groups: Iterable<Pick<ContentGroup, 'contentId' | 'files'>>,
): Promise<Record<string, VersionStorage>> {
  const present = new Map<string, boolean>()
  const storage: Record<string, VersionStorage> = {}
  for (const { contentId, files } of groups) {
    let localBytes = 0
    let available = true
    for (const [hash, size] of new Map(files.map((file) => [file.sha256, file.size]))) {
      const object = `${hash}:${size}`
      if (!present.has(object)) present.set(object, await store.hasObject(hash, size))
      if (present.get(object)) localBytes += size
      else available = false
    }
    storage[contentId] = { localBytes, available }
  }
  return storage
}

/** Deletes all but the newest few backups in a world's backup folder, and returns the bytes freed. */
export async function deleteOldBackups(backupsFolder: string): Promise<number> {
  const backupNames = await readdir(backupsFolder).catch(() => [] as string[])
  // Backup names start with their time, so sorting puts the oldest first.
  const oldBackups = backupNames.sort().slice(0, -BACKUPS_KEPT)
  let freed = 0
  for (const name of oldBackups) {
    freed += await measureFolderSize(join(backupsFolder, name))
    await rm(join(backupsFolder, name), { recursive: true, force: true })
  }
  return freed
}
