// Clearing out what a world no longer needs: files of versions past the group's
// limit, and redundant local backups.

import { lstat, readdir, rename, rm, stat } from 'node:fs/promises'
import { join, relative, sep } from 'node:path'
import { filesToClear, type Graph, type VersionStorage } from '../../core/graph'
import type { ContentGroup } from '../../core/history'
import { contentIdOf } from '../../core/manifest'
import { isVersion, type SyncEvent } from '../../core/types'
import type { DataFolders } from './dataFolders'
import { hashFile } from './scanner'
import type { WorldStore } from './store'

/** How often each save's old versions and backups are cleared and its size recounted. */
export const HOUSEKEEPING_INTERVAL_MS = 10 * 60_000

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

// Older releases used the same name for ordinary updates and a receiver's pre-join saves.
// Only discard an old copy if the exact snapshot is still recoverable from local history.
async function duplicatedInHistory(
  dir: string,
  store: WorldStore,
  keys: Map<string, string>,
): Promise<boolean> {
  const files = []
  for (const entry of await readdir(dir, { recursive: true, withFileTypes: true })) {
    if (entry.isDirectory()) continue
    if (!entry.isFile()) return false
    const path = join(entry.parentPath, entry.name)
    files.push({ path: relative(dir, path).split(sep).join('/'), ...(await hashFile(path)) })
  }
  const id = contentIdOf(store.worldId, files)
  const { events } = await store.loadEvents(keys)
  if (!events.some((event) => isVersion(event) && event.contentId === id)) return false
  for (const file of files) {
    if (!(await store.verifyObject(file.sha256, file.size))) return false
  }
  return true
}

/** Retry interrupted cleanup and migrate old backups. A pending rollback always takes priority. */
export async function deleteUnusedBackups(
  folders: DataFolders,
  store: WorldStore,
  keys: Map<string, string>,
): Promise<number> {
  try {
    await lstat(folders.journalFile(store.worldId))
    return 0
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err
  }
  const root = folders.backupsFolder(store.worldId)
  const entries = await readdir(root, { withFileTypes: true }).catch((err) => {
    if (err.code === 'ENOENT') return []
    throw err
  })
  let freed = 0
  for (const entry of entries) {
    if (
      !entry.isDirectory() ||
      !/^\d{4}-\d\d-\d\dT\d\d-\d\d-\d\d-\d{3}Z-(rollback|before-update)$/.test(entry.name)
    )
      continue
    const dir = join(root, entry.name)
    if (entry.name.endsWith('-before-update') && !(await duplicatedInHistory(dir, store, keys))) {
      // Keep unique saves without rehashing gigabytes at each housekeeping interval.
      await rename(dir, dir + '-preserved')
      continue
    }
    const size = await measureFolderSize(dir)
    await rm(dir, { recursive: true, force: true })
    freed += size
  }
  return freed
}
