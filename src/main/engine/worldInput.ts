// Checking what the person entered when adding or editing a shared save. Input comes
// from the page, so every field is treated as untrusted.

import { lstat, realpath, stat } from 'node:fs/promises'
import { resolve as resolvePath } from 'node:path'
import { gameById } from '../../core/games'
import { globToRegExp } from '../../core/paths'
import type { Peer, WorldConfig } from './config'

export interface NewWorldInput {
  name: string
  gameId: string
  localPath: string
  processNames: string[]
  include: string[]
  exclude: string[]
  sharedWith: string[]
  mode?: 'contribute' | 'receive'
}

export type CleanWorldInput = Omit<NewWorldInput, 'localPath' | 'mode'> & { mode: WorldConfig['mode'] }

const MAX_NAME_LENGTH = 80
const MAX_PATTERNS = 20
const MAX_PROCESS_NAMES = 10
const MAX_SHARED_WITH = 50

/** The strings in a list, trimmed, without blanks, and at most `max` of them. Anything else becomes []. */
function cleanList(value: unknown, max: number): string[] {
  if (!Array.isArray(value)) return []
  return value
    .filter((item): item is string => typeof item === 'string')
    .map((item) => item.trim())
    .filter(Boolean)
    .slice(0, max)
}

/** Trims and limits every field, and throws with a message for the person when something's wrong. */
export function cleanWorldInput(input: NewWorldInput, peers: Peer[]): CleanWorldInput {
  const name = String(input.name ?? '')
    .trim()
    .slice(0, MAX_NAME_LENGTH)
  if (!name) throw new Error('Give the save a name.')
  const include = cleanList(input.include, MAX_PATTERNS)
  // Throws on a pattern that can't be used.
  for (const pattern of [...include, ...cleanList(input.exclude, MAX_PATTERNS)]) globToRegExp(pattern)
  const isActivePeer = (deviceId: string): boolean =>
    peers.some((peer) => peer.deviceId === deviceId && !peer.removed)
  return {
    name,
    gameId: gameById(input.gameId) ? input.gameId : 'custom',
    processNames: cleanList(input.processNames, MAX_PROCESS_NAMES),
    include: include.length ? include : ['**/*'],
    exclude: cleanList(input.exclude, MAX_PATTERNS),
    sharedWith: cleanList(input.sharedWith, MAX_SHARED_WITH).filter(isActivePeer),
    mode: input.mode === 'receive' ? 'receive' : 'contribute',
  }
}

/** Whether one folder is the other or sits inside it, on Windows or anywhere else. */
function foldersOverlap(a: string, b: string): boolean {
  const isInside = (child: string, parent: string): boolean =>
    child.startsWith(parent + '/') || child.startsWith(parent + '\\')
  return a === b || isInside(a, b) || isInside(b, a)
}

/**
 * Checks a chosen save folder exists, isn't already shared and isn't SaveRelay's own
 * data folder. Returns its absolute path.
 */
export async function checkLocalFolder(
  localPath: string,
  existingWorlds: WorldConfig[],
  dataFolder: string,
): Promise<string> {
  const absolutePath = resolvePath(localPath)
  const folderStats = await stat(absolutePath).catch(() => null)
  if (!folderStats?.isDirectory()) throw new Error('Choose an existing folder.')
  const realPath = await realpath(absolutePath)
  for (const world of existingWorlds) {
    const otherRealPath = await realpath(world.localPath).catch(() => world.localPath)
    if (foldersOverlap(realPath, otherRealPath)) {
      throw new Error(`That folder overlaps the shared save “${world.name}”.`)
    }
  }
  if (realPath.startsWith(resolvePath(dataFolder)))
    throw new Error('Choose your game’s save folder, not SaveRelay’s own data folder.')
  return absolutePath
}

/** Warnings about other writers (links, junctions, cloud-sync folders). Never acts on them. */
export async function listFolderWarnings(localPath: string): Promise<string[]> {
  const warnings: string[] = []
  try {
    const absolutePath = resolvePath(localPath)
    const realPath = await realpath(absolutePath)
    const isLink =
      (await lstat(absolutePath)).isSymbolicLink() || realPath.toLowerCase() !== absolutePath.toLowerCase()
    if (isLink) {
      warnings.push(
        `This folder is a link or junction to ${realPath}. Other tools writing there can conflict with sharing.`,
      )
    }
    if (/[\\/](dropbox|onedrive[^\\/]*|google drive|icloud ?drive)[\\/]/i.test(realPath + '/')) {
      warnings.push(
        'This folder is inside a cloud-sync folder. Another sync tool may also write these saves.',
      )
    }
  } catch {
    /* missing folders are reported elsewhere */
  }
  return warnings
}
