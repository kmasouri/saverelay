// Each loose event and archive is immutable. Watch author directories so the
// sync loop can reuse verified records until files arrive, change or disappear.
import { watch, type FSWatcher } from 'node:fs'
import { readdir, readFile, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { gunzip } from 'node:zlib'
import { verifyEvent } from '../../core/identity'
import { isVersion, type FileEntry, type SignedEvent } from '../../core/types'
import { MAX_FILES_PER_SNAPSHOT, parseEvent } from '../../core/validate'

export const ARCHIVE_RECORDS = 32
export const ARCHIVE_SUPPORT_FILE = 'archive-support-v1'
const ARCHIVE_PATTERN = /^!archive-[\da-f-]{36}\.gz$/
const AUDIT_INTERVAL = 60_000
export const MAX_ARCHIVE_BYTES = 48 * 1024 ** 2
const unzip = promisify(gunzip)

interface IndexedFile {
  stamp: string
  events: SignedEvent[] | null
}

interface AuthorIndex {
  key: string
  files: Map<string, IndexedFile>
  changed: Set<string>
  watcher?: FSWatcher
  stamp: string
  auditAt: number
  rescan: boolean
}

export interface IndexedHistory {
  events: SignedEvent[]
  rejected: string[]
  archivedOnly: Set<string>
  revision: number
}

const isArchive = (name: string): boolean => ARCHIVE_PATTERN.test(name)
const isEvent = (name: string): boolean => name.endsWith('.json')
const isHistoryFile = (name: string): boolean =>
  isEvent(name) || isArchive(name) || name === ARCHIVE_SUPPORT_FILE

export class HistoryIndex {
  private authors = new Map<string, AuthorIndex>()
  private fileEntries = new Map<string, FileEntry>()
  private snapshot: IndexedHistory = { events: [], rejected: [], archivedOnly: new Set(), revision: 0 }
  private queue = Promise.resolve()
  private lastKeys = ''
  private unknown = ''

  constructor(
    private readonly root: string,
    private readonly worldId: string,
  ) {}

  close(): void {
    for (const author of this.authors.values()) {
      author.watcher?.close()
      author.watcher = undefined
      author.rescan = true
    }
  }

  load(keys: Map<string, string>): Promise<IndexedHistory> {
    const pending = this.queue.then(() => this.refresh(keys))
    this.queue = pending.then(
      () => undefined,
      () => undefined,
    )
    return pending
  }

  supportsArchives(author: string): boolean {
    return !!this.authors.get(author)?.files.get(ARCHIVE_SUPPORT_FILE)?.events
  }

  /** Only validated archives can replace the loose records they contain. */
  archivedEvents(): SignedEvent[] {
    return [...this.authors.values()].flatMap((author) =>
      [...author.files].flatMap(([name, file]) => (isArchive(name) ? (file.events ?? []) : [])),
    )
  }

  looseIds(author: string): Set<string> {
    const files = this.authors.get(author)?.files
    return new Set(
      files &&
        [...files].filter(([name, file]) => isEvent(name) && file.events).map(([name]) => name.slice(0, -5)),
    )
  }

  private async refresh(keys: Map<string, string>): Promise<IndexedHistory> {
    const names = (await readdir(this.root).catch(() => [])).sort()
    const present = new Set(names)
    const keySet = JSON.stringify([...keys].sort())
    let changed = keySet !== this.lastKeys
    for (const [name, author] of this.authors) {
      if (!present.has(name) || keys.get(name) !== author.key) {
        author.watcher?.close()
        this.authors.delete(name)
        changed = true
      }
    }
    const unknown: string[] = []
    for (const name of names) {
      const path = join(this.root, name)
      const key = keys.get(name)
      if (!key) {
        const count = (await readdir(path).catch(() => [])).filter(isHistoryFile).length
        if (count) unknown.push(`${count} event file(s) from untrusted device ${name}`)
        continue
      }
      let author = this.authors.get(name)
      if (!author) {
        author = { key, files: new Map(), changed: new Set(), stamp: '', auditAt: 0, rescan: true }
        this.authors.set(name, author)
      }
      if (!author.watcher) this.watchAuthor(path, author)
      if (await this.refreshAuthor(name, path, author)) changed = true
    }
    const unknownKey = JSON.stringify(unknown)
    if (changed || unknownKey !== this.unknown) {
      this.lastKeys = keySet
      this.unknown = unknownKey
      this.snapshot = this.collect(unknown)
    }
    return this.snapshot
  }

  private watchAuthor(path: string, author: AuthorIndex): void {
    try {
      const watcher = watch(path, { persistent: false }, (_kind, name) => {
        if (!name) author.rescan = true
        else if (isHistoryFile(name)) author.changed.add(name)
      })
      watcher.on('error', () => {
        watcher.close()
        author.watcher = undefined
        author.rescan = true
      })
      author.watcher = watcher
    } catch {
      // A missing watcher falls back to checking files in this directory.
    }
  }

  private async refreshAuthor(name: string, path: string, author: AuthorIndex): Promise<boolean> {
    const modified = author.changed
    author.changed = new Set()
    const directory = await stat(path).catch(() => null)
    const stamp = directory ? `${directory.ino}:${directory.mtimeMs}:${directory.ctimeMs}` : ''
    const audit = author.rescan || !author.watcher || Date.now() >= author.auditAt
    let changed = false
    if (audit || stamp !== author.stamp) {
      author.rescan = false
      author.stamp = stamp
      if (audit) author.auditAt = Date.now() + AUDIT_INTERVAL
      const names = await readdir(path).catch(() => [])
      const present = new Set(names.filter(isHistoryFile))
      for (const file of author.files.keys()) {
        if (!present.has(file)) {
          author.files.delete(file)
          changed = true
        }
      }
      for (const file of present) {
        if (audit || !author.files.has(file)) modified.add(file)
      }
    }
    for (const file of modified) {
      const filePath = join(path, file)
      const info = await stat(filePath).catch(() => null)
      if (!info?.isFile()) {
        if (author.files.delete(file)) changed = true
        continue
      }
      const stamp = `${info.ino}:${info.size}:${info.mtimeMs}:${info.ctimeMs}`
      if (author.files.get(file)?.stamp === stamp) continue
      const events = await this.read(name, filePath, file, info.size, author.key)
      author.files.set(file, { stamp, events })
      changed = true
    }
    return changed
  }

  private async read(
    author: string,
    path: string,
    name: string,
    size: number,
    key: string,
  ): Promise<SignedEvent[] | null> {
    try {
      if (size > MAX_ARCHIVE_BYTES) return null
      const data = await readFile(path)
      const packed = isArchive(name)
      const raw: unknown = JSON.parse(
        (packed ? await unzip(data, { maxOutputLength: MAX_ARCHIVE_BYTES }) : data).toString('utf8'),
      )
      const records = packed ? unpackArchive(raw) : [raw]
      if (!records) return null
      const parsed: SignedEvent[] = []
      for (const record of records) {
        const event = parseEvent(record, this.worldId, author)
        if (!event || !verifyEvent(event, key)) return null
        if (packed && event.kind !== 'capture' && event.kind !== 'restore') return null
        if (isEvent(name) && `${event.id}.json` !== name) return null
        if (
          name === ARCHIVE_SUPPORT_FILE &&
          (event.id !== ARCHIVE_SUPPORT_FILE || event.kind !== 'applied' || event.versionIds.length)
        )
          return null
        if (isVersion(event)) {
          event.files = event.files.map((file) => {
            const key = JSON.stringify(file)
            const shared = this.fileEntries.get(key)
            if (shared) return shared
            this.fileEntries.set(key, file)
            return file
          })
        }
        parsed.push(event)
      }
      return parsed
    } catch {
      return null
    }
  }

  private collect(rejected: string[]): IndexedHistory {
    const events: SignedEvent[] = []
    const archivedOnly = new Set<string>()
    for (const [name, author] of this.authors) {
      const byId = new Map<string, SignedEvent>()
      // Prefer loose originals if both forms have arrived. The packed copy is
      // verified independently before being eligible to replace a loose file.
      for (const [file, value] of author.files) {
        if (!value.events) {
          rejected.push(`invalid history file ${name}/${file}`)
          continue
        }
        if (file === ARCHIVE_SUPPORT_FILE) continue
        for (const event of value.events) {
          if (isEvent(file) || !byId.has(event.id)) byId.set(event.id, event)
        }
      }
      for (const [id, event] of byId) {
        if (!author.files.get(`${id}.json`)?.events) archivedOnly.add(id)
        events.push(event)
      }
    }
    return { events, rejected, archivedOnly, revision: this.snapshot.revision + 1 }
  }
}

/** Store each distinct file entry once per pack. Expand the exact signed records on read. */
export function encodeArchive(events: SignedEvent[]): string {
  const entries: FileEntry[] = []
  const positions = new Map<string, number>()
  const versions = events.filter(isVersion).map((event) => ({
    ...event,
    files: event.files.map((file) => {
      const key = JSON.stringify(file)
      const index = positions.get(key)
      if (index !== undefined) return index
      positions.set(key, entries.length)
      return entries.push(file) - 1
    }),
  }))
  return JSON.stringify({ version: 1, entries, versions })
}

function unpackArchive(raw: unknown): unknown[] | null {
  if (!raw || typeof raw !== 'object') return null
  const { version, entries, versions } = raw as Record<string, unknown>
  if (
    version !== 1 ||
    !Array.isArray(entries) ||
    entries.length > ARCHIVE_RECORDS * MAX_FILES_PER_SNAPSHOT ||
    !Array.isArray(versions) ||
    versions.length === 0 ||
    versions.length > ARCHIVE_RECORDS
  )
    return null
  const records: unknown[] = []
  for (const record of versions) {
    if (
      !record ||
      typeof record !== 'object' ||
      !Array.isArray(record.files) ||
      record.files.length > MAX_FILES_PER_SNAPSHOT ||
      !record.files.every(
        (index: unknown) =>
          typeof index === 'number' && Number.isInteger(index) && index >= 0 && index < entries.length,
      )
    )
      return null
    records.push({ ...record, files: record.files.map((index: number) => entries[index]) })
  }
  return records
}
