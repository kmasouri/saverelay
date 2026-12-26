import { chmod, cp, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { capture, files, W } from '../../core/core.test-fixtures'
import { newIdentity, signEvent } from '../../core/identity'
import { ARCHIVE_RECORDS } from './historyIndex'
import { WorldStore } from './store'

const dirs: string[] = []
afterEach(async () => {
  for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true })
})

describe('staging store', () => {
  it('preserves local retention ignores when the store reopens', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'saverelay-store-'))
    dirs.push(dir)
    await new WorldStore(dir, 'w1').init()
    const ignore = join(dir, '.stignore')
    const contents =
      (await readFile(ignore, 'utf8')) +
      '// SaveRelay retired objects\n/objects/ab/abc\n// End SaveRelay retired objects\n'
    await writeFile(ignore, contents)
    await chmod(ignore, 0o444)
    await new WorldStore(dir, 'w1').init()
    expect(await readFile(ignore, 'utf8')).toBe(contents)
    expect((await stat(ignore)).mode & 0o777).toBe(0o444)
  })

  it("doesn't rewrite its ignore file on every start", async () => {
    const dir = await mkdtemp(join(tmpdir(), 'saverelay-store-'))
    dirs.push(dir)
    await new WorldStore(dir, 'w1').init()
    const ignore = join(dir, '.stignore')
    const before = await readFile(ignore, 'utf8')
    // Stand-in for Windows refusing to replace a hidden file: make it read-only.
    await chmod(ignore, 0o444)
    await new WorldStore(dir, 'w1').init()
    expect(await readFile(ignore, 'utf8')).toBe(before)
    expect((await stat(ignore)).mode & 0o777).toBe(0o444)
  })
})

let root: string
let store: WorldStore
let replica: WorldStore

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'saverelay-history-'))
  store = new WorldStore(join(root, 'source'), W)
  replica = new WorldStore(join(root, 'replica'), W)
  await store.init()
})

afterEach(async () => {
  store.close()
  replica.close()
  await rm(root, { recursive: true, force: true })
})

it('reuses an unchanged index, reads new history, and rechecks trust changes', async () => {
  const alice = newIdentity()
  const keys = new Map([[alice.deviceId, alice.publicKey]])
  const first = signEvent(capture(alice.deviceId, files({ 'world.sav': ['a', 1000] })), alice)
  await store.writeEvent(first)
  const indexed = await store.loadEvents(keys)
  expect(indexed.events).toEqual([first])
  expect(await store.loadEvents(keys)).toBe(indexed)
  const second = signEvent(capture(alice.deviceId, files({ 'world.sav': ['b', 2000] }), [first.id]), alice)
  await store.writeEvent(second)
  expect((await store.loadEvents(keys)).events).toEqual([first, second])
  expect((await store.loadEvents(new Map())).events).toEqual([])
  expect((await store.loadEvents(keys)).events).toEqual([first, second])
})

it('packs original signatures, checks peer support, and restores loose records for an older peer', async () => {
  const alice = newIdentity()
  const bob = newIdentity()
  const keys = new Map([
    [alice.deviceId, alice.publicKey],
    [bob.deviceId, bob.publicKey],
  ])
  const events = await Promise.all(
    Array.from({ length: ARCHIVE_RECORDS }, (_, index) => {
      const record = capture(alice.deviceId, files({ 'world.sav': ['a', 1000] }), [], `capture-${index}`)
      const signed = signEvent(record, alice)
      return store.writeEvent(signed).then(() => signed)
    }),
  )
  const retired = new Set(events.map((event) => event.id))
  const peers = () => [bob.deviceId]
  const publish = vi.fn(async () => true)
  expect(await store.compactHistory(keys, alice.deviceId, peers, retired, publish)).toBe(false)
  expect(publish).not.toHaveBeenCalled()
  await store.advertiseArchiveSupport(bob, 'Bob')

  // A failed scan must leave all loose copies in place.
  expect(await store.compactHistory(keys, alice.deviceId, peers, retired, async () => false)).toBe(true)
  const authorDir = join(store.root, 'events', alice.deviceId)
  expect((await readdir(authorDir)).filter((name) => name.endsWith('.json'))).toHaveLength(ARCHIVE_RECORDS)
  expect(await store.compactHistory(keys, alice.deviceId, peers, retired, publish)).toBe(true)
  const remaining = await readdir(authorDir)
  expect(remaining).toEqual([expect.stringMatching(/\.gz$/)])

  await cp(store.root, replica.root, { recursive: true })
  const { events: received, archivedOnly, rejected } = await replica.loadEvents(keys)
  expect(rejected).toEqual([])
  expect(new Map(received.map((event) => [event.id, event]))).toEqual(
    new Map(events.map((event) => [event.id, event])),
  )
  expect(archivedOnly).toEqual(retired)

  const legacy = newIdentity()
  keys.set(legacy.deviceId, legacy.publicKey)
  expect(await replica.prepareArchiveSharing(keys, () => [legacy.deviceId])).toBe(true)
  expect(
    (await readdir(join(replica.root, 'events', alice.deviceId))).filter((name) => name.endsWith('.json')),
  ).toHaveLength(ARCHIVE_RECORDS)
  // A broken archive must be reported even when the loose originals are usable.
  await writeFile(join(replica.root, 'events', alice.deviceId, remaining[0]), 'invalid archive')
  await vi.waitFor(async () => {
    const history = await replica.loadEvents(keys)
    expect(history.rejected).toHaveLength(1)
    expect(history.events).toHaveLength(ARCHIVE_RECORDS)
  })
})
