// Clearing out what a world no longer needs: files of versions past the group's
// limit, and backups beyond the newest few.

import { readdir, rm, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { filesToClear } from '../../core/graph'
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
 * Deletes the files only versions past the group's limit use, and returns the bytes freed.
 * The store is shared, so the deletions reach every friend; every PC computes the same set.
 */
export async function deleteFilesOfOldVersions(
  store: WorldStore,
  publicKeys: Map<string, string>,
): Promise<number> {
  const { events, rejected } = await store.loadEvents(publicKeys)
  // A record we can't verify might name files we'd otherwise think unused.
  if (rejected.length) return 0
  let freed = 0
  for (const sha of filesToClear(events)) {
    const path = store.objectPath(sha)
    const size = (await stat(path).catch(() => null))?.size
    if (size === undefined) continue
    await rm(path, { force: true })
    freed += size
  }
  return freed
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
