// The staging store for one shared world. Synced verbatim by the transport and
// never pointed at the live game folder.
//
//   <root>/world.json                       written once by the creator
//   <root>/objects/<aa>/<sha256>            content-addressed file blobs
//   <root>/events/<deviceId>/<eventId>.json signed events
//   <root>/events/<deviceId>/!archive-*.gz  packs of retired versions, preserving individual signatures

import { createHash, randomUUID } from 'node:crypto'
import { createReadStream, createWriteStream } from 'node:fs'
import { mkdir, open, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { pipeline } from 'node:stream/promises'
import { Transform } from 'node:stream'
import { promisify } from 'node:util'
import { gzip } from 'node:zlib'
import { signEvent, type Identity } from '../../core/identity'
import { SCHEMA, type FileEntry, type SignedEvent } from '../../core/types'
import {
  ARCHIVE_RECORDS,
  ARCHIVE_SUPPORT_FILE,
  encodeArchive,
  HistoryIndex,
  MAX_ARCHIVE_BYTES,
} from './historyIndex'
import { TMP_SUFFIX, hashFile } from './scanner'

export interface WorldMeta {
  worldId: string
  name: string
  gameId: string
  createdBy: string
  createdAt: number
}

const zip = promisify(gzip)

export function writeJsonAtomic(path: string, value: unknown): Promise<void> {
  return writeAtomic(path, JSON.stringify(value, null, 2))
}

async function writeAtomic(path: string, value: string | Buffer): Promise<void> {
  await mkdir(dirname(path), { recursive: true })
  const tmp = `${path}.${randomUUID().slice(0, 8)}${TMP_SUFFIX}`
  await writeFile(tmp, value)
  await rename(tmp, path)
}

export class WorldStore {
  private readonly history: HistoryIndex
  private archiveWork = Promise.resolve(false)

  constructor(
    readonly root: string,
    readonly worldId: string,
  ) {
    this.history = new HistoryIndex(join(root, 'events'), worldId)
  }

  close(): void {
    this.history.close()
  }

  async init(meta?: WorldMeta): Promise<void> {
    await mkdir(join(this.root, 'objects'), { recursive: true })
    await mkdir(join(this.root, 'events'), { recursive: true })
    // Transport must never sync our temp files. Syncthing may mark this file hidden,
    // and Windows refuses to recreate a hidden file, so leave it alone once it's right.
    const ignore = join(this.root, '.stignore')
    const want = `(?d)*${TMP_SUFFIX}\n`
    const have = await readFile(ignore, 'utf8').catch(() => null)
    if (have === null) await writeFile(ignore, want)
    else if (!have.split(/\r?\n/).includes(want.trim())) {
      const fh = await open(ignore, 'r+')
      try {
        await fh.truncate(0)
        await fh.write(want + have, 0)
      } finally {
        await fh.close()
      }
    }
    if (meta) await writeJsonAtomic(join(this.root, 'world.json'), meta)
  }

  async readMeta(): Promise<WorldMeta | null> {
    try {
      const m = JSON.parse(await readFile(join(this.root, 'world.json'), 'utf8'))
      return m?.worldId === this.worldId && typeof m.name === 'string' ? m : null
    } catch {
      return null
    }
  }

  objectPath(sha256: string): string {
    return join(this.root, 'objects', sha256.slice(0, 2), sha256)
  }

  async hasObject(sha256: string, size: number): Promise<boolean> {
    try {
      const object = await stat(this.objectPath(sha256))
      return object.isFile() && object.size === size
    } catch {
      return false
    }
  }

  /** The files of a version this PC hasn't received or no longer holds. */
  async findMissingFiles(files: FileEntry[]): Promise<FileEntry[]> {
    const missing: FileEntry[] = []
    for (const file of files) {
      if (!(await this.hasObject(file.sha256, file.size))) missing.push(file)
    }
    return missing
  }

  /** Copies a live file into the store, hashing while copying. Returns what was actually stored. */
  async putFile(source: string): Promise<{ sha256: string; size: number }> {
    const tmp = join(this.root, 'objects', `${randomUUID()}${TMP_SUFFIX}`)
    const hash = createHash('sha256')
    let size = 0
    const tap = new Transform({
      transform(chunk: Buffer, _enc, cb) {
        hash.update(chunk)
        size += chunk.length
        cb(null, chunk)
      },
    })
    try {
      await pipeline(createReadStream(source), tap, createWriteStream(tmp))
      const sha256 = hash.digest('hex')
      const dest = this.objectPath(sha256)
      if (await this.hasObject(sha256, size)) {
        await rm(tmp, { force: true })
      } else {
        await mkdir(dirname(dest), { recursive: true })
        await rename(tmp, dest)
      }
      return { sha256, size }
    } catch (err) {
      await rm(tmp, { force: true })
      throw err
    }
  }

  /** Re-hashes a stored object; transport delivery is never trusted on its own. */
  async verifyObject(sha256: string, size: number): Promise<boolean> {
    try {
      const actual = await hashFile(this.objectPath(sha256))
      return actual.sha256 === sha256 && actual.size === size
    } catch {
      return false
    }
  }

  async writeEvent(event: SignedEvent): Promise<void> {
    await writeJsonAtomic(join(this.root, 'events', event.deviceId, `${event.id}.json`), event)
  }

  loadEvents(keys: Map<string, string>) {
    return this.history.load(keys)
  }

  async advertiseArchiveSupport(identity: Identity, deviceName: string): Promise<void> {
    const path = join(this.root, 'events', identity.deviceId, ARCHIVE_SUPPORT_FILE)
    await writeJsonAtomic(
      path,
      signEvent(
        {
          schema: SCHEMA,
          id: ARCHIVE_SUPPORT_FILE,
          worldId: this.worldId,
          deviceId: identity.deviceId,
          deviceName,
          at: 0,
          kind: 'applied',
          contentId: '0'.repeat(64),
          versionIds: [],
        },
        identity,
      ),
    )
  }

  /** Packs originals losslessly, preserving each signature and the entire save lineage. */
  compactHistory(
    keys: Map<string, string>,
    author: string,
    peers: () => string[],
    retired: Set<string>,
    publish: () => Promise<boolean>,
  ): Promise<boolean> {
    return this.runArchiveWork(async () => {
      const loaded = await this.loadEvents(keys)
      if (loaded.rejected.length || !peers().every((id) => this.history.supportsArchives(id))) return false
      const packed = new Map(this.history.archivedEvents().map((event) => [event.id, event.sig]))
      const originals = this.history.looseIds(author)
      const eligible = loaded.events.filter(
        (event) =>
          event.deviceId === author &&
          originals.has(event.id) &&
          retired.has(event.id) &&
          !packed.has(event.id),
      )
      let changed = false
      for (let start = 0; start + ARCHIVE_RECORDS <= eligible.length; start += ARCHIVE_RECORDS) {
        const batch = eligible.slice(start, start + ARCHIVE_RECORDS)
        const json = encodeArchive(batch)
        if (Buffer.byteLength(json) > MAX_ARCHIVE_BYTES) continue
        const path = join(this.root, 'events', author, `!archive-${randomUUID()}.gz`)
        await writeAtomic(path, await zip(json))
        changed = true
      }
      // Have Syncthing register the packs before removing any loose originals.
      // Receiving clients independently verify a pack before dropping duplicates.
      const current = changed ? await this.loadEvents(keys) : loaded
      if (current.rejected.length) return changed
      const duplicates = this.archivedOriginals(current.events).filter(
        ({ event, loose }) => loose && retired.has(event.id),
      )
      if (
        !duplicates.length ||
        !(await publish()) ||
        !peers().every((id) => this.history.supportsArchives(id))
      )
        return changed
      for (const { event } of duplicates) {
        await rm(join(this.root, 'events', event.deviceId, `${event.id}.json`), { force: true })
      }
      return true
    })
  }

  /** An older peer must be able to read the original records when we offer the folder. */
  prepareArchiveSharing(keys: Map<string, string>, peers: () => string[]): Promise<boolean> {
    return this.runArchiveWork(async () => {
      const { events } = await this.loadEvents(keys)
      if (peers().every((id) => this.history.supportsArchives(id))) return false
      const missing = this.archivedOriginals(events).filter(({ loose }) => !loose)
      for (const { event } of missing) await this.writeEvent(event)
      return missing.length > 0
    })
  }

  private archivedOriginals(events: SignedEvent[]): { event: SignedEvent; loose: boolean }[] {
    const originals = new Map<string, Set<string>>()
    const archived = new Set(this.history.archivedEvents().map((event) => event.sig))
    return events.flatMap((event) => {
      if (!archived.has(event.sig)) return []
      let names = originals.get(event.deviceId)
      if (!names) {
        names = this.history.looseIds(event.deviceId)
        originals.set(event.deviceId, names)
      }
      return [{ event, loose: names.has(event.id) }]
    })
  }

  private runArchiveWork(work: () => Promise<boolean>): Promise<boolean> {
    const pending = this.archiveWork.then(work)
    this.archiveWork = pending.catch(() => false)
    return pending
  }
}
