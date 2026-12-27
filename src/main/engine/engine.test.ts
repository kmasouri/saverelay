// Three simulated devices with an in-memory transport that copies staging stores
// between peers who share a folder, standing in for Syncthing.

import { cp, mkdir, mkdtemp, readFile, readdir, rm, stat, utimes, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pino } from 'pino'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { capture, files } from '../../core/core.test-fixtures'
import { encodeInvite, newIdentity, signEvent } from '../../core/identity'
import { contentIdOf } from '../../core/manifest'
import { Engine } from './engine'
import { HOUSEKEEPING_INTERVAL_MS } from './housekeeping'
import { ARCHIVE_RECORDS } from './historyIndex'
import { WorldStore } from './store'
import { FOLDER_PREFIX, type Syncthing } from './syncthing'

interface FakeFolder {
  path: string
  devices: string[]
  label: string
  ignored: Set<string>
}

class FakeNet {
  folders = new Map<string, Map<string, FakeFolder>>()
  offline = new Set<string>()
  /** Bytes each device still needs, as every other device's transport reports it. */
  need = new Map<string, number>()
  /** Connection attempts each device's transport reports, keyed by that device's id. */
  pending = new Map<string, { deviceId: string; name: string; address: string }[]>()
  ignoreFailures = new Set<string>()

  syncthingFor(myId: string): Syncthing {
    const net = this
    this.folders.set(myId, new Map())
    const fake = {
      myId,
      running: true,
      async ensureDevice() {},
      async removeDevice() {},
      async scan() {},
      async ignoreRetiredObjects(worldId: string, hashes: string[]) {
        if (net.ignoreFailures.has(myId)) throw new Error('Ignore update failed')
        net.folders.get(myId)!.get(FOLDER_PREFIX + worldId)!.ignored = new Set(hashes)
      },
      async needBytes(_worldId: string, deviceId: string) {
        return net.need.get(deviceId) ?? 0
      },
      async ensureFolder(worldId: string, label: string, path: string, devices: string[]) {
        const folders = net.folders.get(myId)!
        folders.set(FOLDER_PREFIX + worldId, {
          path,
          devices,
          label,
          ignored: folders.get(FOLDER_PREFIX + worldId)?.ignored ?? new Set(),
        })
      },
      async removeFolder(worldId: string) {
        net.folders.get(myId)!.delete(FOLDER_PREFIX + worldId)
      },
      async pendingFolders() {
        const offers = new Map<string, { folderId: string; label: string; offeredBy: string[] }>()
        for (const [other, folders] of net.folders) {
          if (other === myId) continue
          for (const [folderId, f] of folders) {
            if (!f.devices.includes(myId) || net.folders.get(myId)!.has(folderId)) continue
            const o = offers.get(folderId) ?? { folderId, label: f.label, offeredBy: [] }
            o.offeredBy.push(other)
            offers.set(folderId, o)
          }
        }
        return [...offers.values()]
      },
      async pendingDevices() {
        return net.pending.get(myId) ?? []
      },
      async setOwnName() {},
      async dismissPendingDevice() {},
      async connections() {
        return Object.fromEntries([...net.folders.keys()].map((id) => [id, !net.offline.has(id)]))
      },
      async lastSeen() {
        return {}
      },
    }
    return fake as unknown as Syncthing
  }

  /** Copies every file one side has and the other lacks, for mutually shared folders. */
  async exchange(): Promise<void> {
    for (const [a, fa] of this.folders) {
      for (const [b, fb] of this.folders) {
        if (a === b || this.offline.has(a) || this.offline.has(b)) continue
        for (const [folderId, src] of fa) {
          const dst = fb.get(folderId)
          if (!dst || !src.devices.includes(b) || !dst.devices.includes(a)) continue
          await copyMissing(src.path, dst.path, new Set([...src.ignored, ...dst.ignored]))
        }
      }
    }
  }
}

async function copyMissing(from: string, to: string, ignored = new Set<string>()): Promise<void> {
  for (const entry of await readdir(from, { withFileTypes: true })) {
    if (entry.name.endsWith('.sr-tmp') || entry.name === '.stignore') continue
    if (ignored.has(entry.name)) continue
    const s = join(from, entry.name)
    const d = join(to, entry.name)
    if (entry.isDirectory()) {
      await mkdir(d, { recursive: true })
      await copyMissing(s, d, ignored)
    } else if (!existsSync(d)) {
      await cp(s, d)
    }
  }
}

const stId = (c: string): string => Array.from({ length: 8 }, () => c.repeat(7)).join('-')

interface Device {
  name: string
  engine: Engine
  saves: string
  running: Set<string>
  dataDir: string
  detection: { error: Error | null }
}

let root: string
let net: FakeNet
let clock: number
let devices: Record<'a' | 'b' | 'c', Device>
/** How far each device's clock is behind real time; null = can't check. */
const clockOffsets: Record<string, number | null> = {}
const notes: string[] = []
/** Every device's log lines, each with the device's name. */
const logs: Record<string, unknown>[] = []
const logged = (device: string, event: string) => logs.filter((l) => l.device === device && l.event === event)

async function makeDevice(name: string, letter: string): Promise<Device> {
  const dataDir = join(root, name, 'data')
  const saves = join(root, name, 'saves')
  await mkdir(saves, { recursive: true })
  const running = new Set<string>()
  const detection = { error: null as Error | null }
  const engine = await Engine.create({
    dataDir,
    documentsDir: join(root, name, 'docs'),
    syncthing: net.syncthingFor(stId(letter)),
    detector: {
      running: async () => {
        if (detection.error) throw detection.error
        return running
      },
    },
    notify: (t, b) => notes.push(`${name}: ${t}: ${b}`),
    log: pino({ base: { device: name } }, { write: (line: string) => void logs.push(JSON.parse(line)) }),
    now: () => clock,
    clockOffset: async () => clockOffsets[letter.toLowerCase()] ?? 0,
    settleMs: 1000,
    stableMs: 1000,
  })
  await engine.setDeviceName(name)
  return { name, engine, saves, running, dataDir, detection }
}

async function writeSave(d: Device, file: string, content: string, mtime: number): Promise<void> {
  const p = join(d.saves, file)
  await writeFile(p, content)
  await utimes(p, new Date(mtime), new Date(mtime))
}
const readSave = (d: Device, file = 'world.a7s'): Promise<string> => readFile(join(d.saves, file), 'utf8')

async function rounds(n = 8): Promise<void> {
  for (let i = 0; i < n; i++) {
    clock += 2000
    for (const d of Object.values(devices)) await d.engine.tick()
    await net.exchange()
  }
}

const world = (d: Device) => d.engine.buildSnapshot().worlds[0]

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'saverelay-'))
  net = new FakeNet()
  clock = 1_700_000_000_000
  notes.length = 0
  logs.length = 0
  for (const k of Object.keys(clockOffsets)) delete clockOffsets[k]
  devices = {
    a: await makeDevice('Alice', 'A'),
    b: await makeDevice('Bob', 'B'),
    c: await makeDevice('Cara', 'C'),
  }
  // Explicit pairwise trust: everyone pastes everyone else's invite.
  for (const x of Object.values(devices))
    for (const y of Object.values(devices)) if (x !== y) await x.engine.addPeer(y.engine.createInviteCode())

  await writeSave(devices.a, 'world.a7s', 'v0', 1_000)
  await writeSave(devices.b, 'world.a7s', 'bob-old-unrelated', 500)
  const peers = devices.a.engine.config.peers.map((p) => p.deviceId)
  await devices.a.engine.addWorld({
    name: 'The Betrayers',
    gameId: 'anno-1800',
    localPath: devices.a.saves,
    processNames: ['Anno1800.exe'],
    include: ['*.a7s'],
    exclude: ['accountdata.a7s'],
    sharedWith: peers,
  })
  await rounds(2)
  for (const d of [devices.b, devices.c]) {
    const inv = d.engine.buildSnapshot().invitations
    expect(inv).toHaveLength(1)
    await d.engine.joinWorld(inv[0].folderId, {
      name: inv[0].label,
      gameId: 'anno-1800',
      localPath: d.saves,
      processNames: ['Anno1800.exe'],
      include: ['*.a7s'],
      exclude: ['accountdata.a7s'],
      sharedWith: [],
      mode: 'receive',
    })
  }
  await rounds()
})

afterEach(async () => {
  for (const d of Object.values(devices)) await d.engine.stop()
  await rm(root, { recursive: true, force: true })
})

describe('three friends sharing one world', () => {
  it('allows a valid save to reuse a retired object while rejected history pauses cleanup', async () => {
    const { a, b } = devices
    const worldId = world(a).id
    await writeSave(a, 'world.a7s', 'next-save', 2000)
    await rounds()
    await a.engine.setKeepVersions(worldId, 1)
    await rounds()
    const oldHash = createHash('sha256').update('v0').digest('hex')
    expect(
      net.folders
        .get(stId('B'))!
        .get(FOLDER_PREFIX + worldId)!
        .ignored.has(oldHash),
    ).toBe(true)
    const untrusted = join(b.dataDir, 'staging', worldId, 'events', 'untrusted-device')
    await mkdir(untrusted, { recursive: true })
    await writeFile(join(untrusted, 'invalid.json'), '{}')
    await writeSave(a, 'archive.a7s', 'v0', 1000)
    await writeSave(a, 'world.a7s', 'latest-save', 3000)
    await rounds()
    expect(world(b).warnings.join()).toContain('untrusted device')
    expect(world(b).status).toBe('up-to-date')
    expect(await readSave(b)).toBe('latest-save')
    expect(await readSave(b, 'archive.a7s')).toBe('v0')
  })

  it('keeps retired files until the transport confirms they are ignored, then retries cleanup', async () => {
    const { a, c } = devices
    const worldId = world(a).id
    const oldHash = createHash('sha256').update('v0').digest('hex')
    const oldObject = join(c.dataDir, 'staging', worldId, 'objects', oldHash.slice(0, 2), oldHash)
    await writeSave(a, 'world.a7s', 'new-save', 2000)
    await rounds()
    net.ignoreFailures.add(stId('C'))
    await a.engine.setKeepVersions(worldId, 1)
    for (const d of [devices.b, c])
      await copyMissing(
        join(a.dataDir, 'staging', worldId, 'events'),
        join(d.dataDir, 'staging', worldId, 'events'),
      )
    await rounds(3)
    expect(existsSync(oldObject)).toBe(true)
    expect(logged(c.name, 'world.clean_up.failed').length).toBeGreaterThan(0)
    net.ignoreFailures.clear()
    await rounds(3)
    expect(existsSync(oldObject)).toBe(false)
    expect(await readSave(c)).toBe('new-save')
  })

  it('clears files of versions past the group limit, keeping the latest and recent ones', async () => {
    const worldId = world(devices.a).id
    for (let i = 1; i <= 8; i++) {
      await writeSave(devices.a, 'world.a7s', `session-${i}`.repeat(1024), 10_000 + i)
      await rounds()
    }
    clock += 11 * 60_000
    await rounds(2)
    const before = world(devices.a).storage!.historyBytes
    await devices.a.engine.setKeepVersions(worldId, 5)
    // Deliver the rule before exchanging objects again. FakeNet only copies missing
    // files and cannot model the deletion notifications in the real Syncthing test.
    const eventsDir = (d: Device) => join(d.dataDir, 'staging', worldId, 'events')
    for (const peer of [devices.b, devices.c]) await copyMissing(eventsDir(devices.a), eventsDir(peer))
    await rounds(3)
    const { graph, groups, versionStorage } = await devices.a.engine.loadHistory(worldId)
    expect(graph.nodes.filter((n) => !n.cleared)).toHaveLength(5)
    expect(graph.nodes.some((n) => n.cleared)).toBe(true)
    for (const d of Object.values(devices)) {
      for (const n of graph.nodes) {
        const sha = groups.find((g) => g.contentId === n.contentId)!.files[0].sha256
        const kept = await stat(
          join(d.dataDir, 'staging', world(d).id, 'objects', sha.slice(0, 2), sha),
        ).then(
          () => true,
          () => false,
        )
        expect(kept, `${d.name} row ${n.row}`).toBe(!n.cleared)
      }
      expect(world(d).policy.keepVersions).toBe(5)
      expect(world(d).storage!.historyBytes).toBeLessThan(before)
    }
    expect(await readSave(devices.c)).toBe('session-8'.repeat(1024))

    const older = graph.nodes.find((n) => n.cleared)!
    const kept = graph.nodes.find((n) => !n.cleared)!
    expect(versionStorage[older.contentId]).toMatchObject({ available: false, localBytes: 0 })
    expect(versionStorage[kept.contentId]).toMatchObject({ available: true, localBytes: 9 * 1024 })
    await devices.a.engine.setKeepVersions(worldId, 50)
    await rounds(3)
    const raised = await devices.a.engine.loadHistory(worldId)
    expect(raised.graph.nodes.find((n) => n.id === older.id)?.cleared).toBe(false)
    expect(raised.versionStorage[older.contentId]).toMatchObject({ available: false, localBytes: 0 })
    await expect(devices.a.engine.restoreVersion(worldId, older.contentId)).rejects.toThrow(
      'shared files are missing',
    )
    expect(world(devices.a).acceptedContentId).toBe(kept.contentId)
  })

  it('pages history, keeps links at the page boundary, and restarts a stale cursor', async () => {
    const { engine, dataDir } = devices.a
    const worldId = world(devices.a).id
    const { identity } = engine.config
    const store = new WorldStore(join(dataDir, 'staging', worldId), worldId)
    let parent = (await engine.loadHistoryPage(worldId, 0)).graph.nodes[0].id
    for (let i = 1; i <= 35; i++) {
      const snapshot = files({ 'world.a7s': ['a', i + 1000] })
      snapshot[0].size += i
      const event = capture(identity.deviceId, snapshot, [parent], `page-${i}`)
      await store.writeEvent(
        signEvent({ ...event, worldId, contentId: contentIdOf(worldId, snapshot) }, identity),
      )
      parent = event.id
    }

    const first = await engine.loadHistoryPage(worldId, 0)
    const second = await engine.loadHistoryPage(worldId, 10, first.revision)
    const third = await engine.loadHistoryPage(worldId, 30, first.revision)
    expect([
      first.total,
      first.graph.nodes.length,
      second.graph.nodes.length,
      third.graph.nodes.length,
    ]).toEqual([36, 10, 20, 6])
    expect(first.graph.nodes.at(-1)?.parentId).toBe(second.graph.nodes[0].id)
    expect(first.links.map((node) => node.id)).toContain(second.graph.nodes[0].id)
    expect(Object.keys(first.versionStorage)).toHaveLength(10)
    expect(first.versionStorage[second.graph.nodes[0].contentId]).toBeUndefined()
    expect(
      [...first.graph.nodes, ...second.graph.nodes, ...third.graph.nodes].map((node) => node.row),
    ).toEqual(Array.from({ length: 36 }, (_, index) => index))

    await engine.setPolicy(worldId, 'latest-modified')
    const stale = await engine.loadHistoryPage(worldId, 10, first.revision)
    expect(stale.offset).toBe(0)
    expect(stale.graph.nodes).toHaveLength(10)
    expect(stale.revision).not.toBe(first.revision)
  })

  it('preserves the old basis of a friend who reconnects after history was packed', async () => {
    const { engine, dataDir } = devices.a
    const worldId = world(devices.a).id
    const { identity } = engine.config
    const store = new WorldStore(join(dataDir, 'staging', worldId), worldId)
    const original = (await engine.loadHistoryPage(worldId, 0)).graph.nodes[0]
    const currentFiles = (await engine.loadHistory(worldId)).groups[0].files
    net.offline.add(stId('B'))
    let parent = original.id
    for (let i = 1; i <= ARCHIVE_RECORDS; i++) {
      // Real saved bytes for the head; intermediate manifests carry the same files.
      const snapshot = currentFiles.map((file) => ({ ...file, mtimeMs: file.mtimeMs + i }))
      const event = capture(identity.deviceId, snapshot, [parent], `archive-${i}`)
      await store.writeEvent(
        signEvent({ ...event, worldId, at: clock + i, contentId: original.contentId }, identity),
      )
      parent = event.id
    }
    await engine.setKeepVersions(worldId, 1)
    await rounds(3)
    const authorPath = join(store.root, 'events', identity.deviceId)
    expect((await readdir(authorPath)).some((name) => name.endsWith('.gz'))).toBe(true)

    await writeSave(devices.b, 'world.a7s', 'offline-branch', 3_000)
    await rounds(3)
    net.offline.clear()
    await rounds(6)
    for (const d of Object.values(devices)) {
      expect(world(d).status).toBe('conflict')
      const { graph } = await d.engine.loadHistory(worldId)
      expect(graph.nodes).toHaveLength(ARCHIVE_RECORDS + 2)
      expect(
        graph.nodes.find((node) => node.deviceId === devices.b.engine.config.identity.deviceId)?.parentId,
      ).toBe(original.id)
    }
  })

  it('keeps separately edited rules after sync and restart', async () => {
    const worldId = world(devices.a).id
    await devices.a.engine.setKeepVersions(worldId, 0)
    clock += 2000
    // Bob hasn't received Alice's new history limit when he changes the conflict rule.
    await devices.b.engine.setPolicy(worldId, 'latest-modified')
    await rounds()
    for (const device of Object.values(devices)) {
      expect(world(device).policy).toMatchObject({ policy: 'latest-modified', keepVersions: 0 })
    }

    await devices.a.engine.setPolicy(worldId, 'ask')
    clock += 2000
    // Cara hasn't received the new conflict rule when she sets a history limit.
    await devices.c.engine.setKeepVersions(worldId, 10)
    await rounds()
    for (const device of Object.values(devices)) {
      expect(world(device).policy).toMatchObject({ policy: 'ask', keepVersions: 10 })
    }

    await devices.a.engine.stop()
    devices.a = await makeDevice('Alice', 'A')
    await devices.a.engine.tick()
    expect(world(devices.a).policy).toMatchObject({ policy: 'ask', keepVersions: 10 })
  })

  it('can tick while a joining device is opening the world store', async () => {
    const { b } = devices
    const config = b.engine.config.worlds[0]
    await b.engine.removeWorld(config.id)
    await b.engine.tick()
    const offer = b.engine.buildSnapshot().invitations[0]
    const init = WorldStore.prototype.init
    const opening = vi.spyOn(WorldStore.prototype, 'init').mockImplementationOnce(async function (
      this: WorldStore,
      meta,
    ) {
      await b.engine.tick()
      await init.call(this, meta)
    })
    try {
      await b.engine.joinWorld(offer.folderId, config)
      expect(opening).toHaveBeenCalled()
      await rounds()
      expect(world(b).status).toBe('up-to-date')
    } finally {
      opening.mockRestore()
    }
  })

  it('joining devices receive the shared world; their old local saves are backed up', async () => {
    expect(await readSave(devices.b)).toBe('v0')
    expect(await readSave(devices.c)).toBe('v0')
    for (const d of Object.values(devices)) expect(world(d).status).toBe('up-to-date')
    const backups = await readdir(join(devices.b.dataDir, 'backups', world(devices.b).id))
    expect(backups).toEqual([expect.stringMatching(/-before-join$/)])
    const backed = await readFile(
      join(devices.b.dataDir, 'backups', world(devices.b).id, backups[0], 'world.a7s'),
      'utf8',
    )
    expect(backed).toBe('bob-old-unrelated')
  })

  it('removes routine backups immediately while preserving the original pre-join saves', async () => {
    const { a, b, c } = devices
    const backups = (d: Device) => join(d.dataDir, 'backups', world(d).id)
    const original = await readdir(backups(b))
    await writeSave(a, 'world.a7s', 'next', 2000)
    await rounds()
    expect(await readSave(b)).toBe('next')
    expect(await readSave(c)).toBe('next')
    expect(await readdir(backups(b))).toEqual(original)
    expect(await readdir(backups(c))).toEqual([])
    clock += HOUSEKEEPING_INTERVAL_MS
    await rounds(1)
    expect(await readFile(join(backups(b), original[0], 'world.a7s'), 'utf8')).toBe('bob-old-unrelated')
    expect(world(c).storage!.backupBytes).toBe(0)
  })

  it('only clears legacy backups with an exact, locally verified copy in history', async () => {
    const { a } = devices
    const root = join(a.dataDir, 'backups', world(a).id)
    const create = async (name: string, contents: string) => {
      const folder = join(root, name)
      await mkdir(folder, { recursive: true })
      await writeFile(join(folder, 'world.a7s'), contents)
      return folder
    }
    const duplicate = await create('2026-12-01T00-00-00-000Z-before-update', 'v0')
    const unique = await create('2026-12-02T00-00-00-000Z-before-update', 'unshared')
    const unrelated = await create('manual', 'v0')
    clock += HOUSEKEEPING_INTERVAL_MS
    await rounds(1)
    expect(existsSync(duplicate)).toBe(false)
    expect(await readFile(join(unique + '-preserved', 'world.a7s'), 'utf8')).toBe('unshared')
    expect(existsSync(unrelated)).toBe(true)
    expect(world(a).storage!.backupBytes).toBe(10)

    const damaged = await create('2026-12-03T00-00-00-000Z-before-update', 'v0')
    const hash = createHash('sha256').update('v0').digest('hex')
    await writeFile(join(a.dataDir, 'staging', world(a).id, 'objects', hash.slice(0, 2), hash), 'xx')
    clock += HOUSEKEEPING_INTERVAL_MS
    await rounds(1)
    expect(await readFile(join(damaged + '-preserved', 'world.a7s'), 'utf8')).toBe('v0')
  })

  it('handoff: one player continues, the others receive it automatically', async () => {
    await writeSave(devices.b, 'world.a7s', 'v1-bob', 2_000)
    await rounds()
    expect(await readSave(devices.a)).toBe('v1-bob')
    expect(await readSave(devices.c)).toBe('v1-bob')
    // Applying remote content never re-publishes it.
    const { groups } = await devices.a.engine.loadHistory(world(devices.a).id)
    expect(groups).toHaveLength(2)
    expect(groups[0].contributions.map((c) => c.deviceName)).toEqual(['Bob'])
    expect(groups[0].availableOn.map((d) => d.deviceName).sort()).toEqual(['Alice', 'Bob', 'Cara'])
    // Each status change is logged once, from where it was.
    const changes = logged('Alice', 'world.status.changed')
    expect(changes.at(-1)).toMatchObject({ to: 'up-to-date', world: 'The Betrayers' })
    for (const [i, change] of changes.entries()) {
      if (i) expect(change.from).toBe(changes[i - 1].to)
    }
    expect(logged('Alice', 'world.applied')).toContainEqual(expect.objectContaining({ from: ['Bob'] }))
  })

  it.each(['none', 'new file', 'modified file'] as const)(
    'ignores an old autosave returning after restore, but publishes real progress: %s',
    async (progress) => {
      const alice = devices.a
      const worldId = world(alice).id
      await writeSave(alice, 'world.a7s', 'current-save', 2_000)
      await rounds()
      const baseline = (await alice.engine.loadHistory(worldId)).groups[0].contentId
      await writeSave(alice, 'Autosave 442.a7s', 'old-autosave', 1_500)
      await rounds()
      await alice.engine.restoreVersion(worldId, baseline)
      await rounds()
      expect(existsSync(join(alice.saves, 'Autosave 442.a7s'))).toBe(false)
      const before = await alice.engine.loadHistory(worldId)
      const published = logged('Alice', 'world.published').length

      alice.running.add('anno1800.exe')
      await rounds(2)
      // A cloud client brings back the same old bytes with a slightly different timestamp.
      await writeSave(alice, 'Autosave 442.a7s', 'old-autosave', 1_400)
      alice.running.clear()
      await rounds()
      expect((await alice.engine.loadHistory(worldId)).graph.nodes).toHaveLength(before.graph.nodes.length)
      expect(logged('Alice', 'world.published')).toHaveLength(published)
      expect(await readSave(alice, 'Autosave 442.a7s')).toBe('old-autosave')
      for (const d of Object.values(devices)) expect(world(d).status).toBe('up-to-date')

      if (progress === 'none') return
      const file = progress === 'new file' ? 'Autosave 443.a7s' : 'world.a7s'
      // Even an old timestamp must not hide previously unseen save contents.
      await writeSave(alice, file, 'real-progress', 1_300)
      await rounds()
      expect(logged('Alice', 'world.published')).toHaveLength(published + 1)
      for (const d of Object.values(devices)) expect(await readSave(d, file)).toBe('real-progress')
    },
  )

  it('identical saves from all three deduplicate into one version with three contributors', async () => {
    for (const d of Object.values(devices)) await writeSave(d, 'world.a7s', 'session-end', 3_000)
    await rounds()
    const { groups } = await devices.a.engine.loadHistory(world(devices.a).id)
    expect(groups[0].contributions.map((c) => c.deviceName).sort()).toEqual(['Alice', 'Bob', 'Cara'])
    for (const d of Object.values(devices)) expect(world(d).status).toBe('up-to-date')
  })

  it('pauses captures on detection failure, warns once, and resumes after a detected game exits', async () => {
    const alice = devices.a
    const published = logged('Alice', 'world.published').length
    alice.detection.error = new Error('tasklist: Invalid class')
    await writeSave(alice, 'world.a7s', 'autosave-one', 2_000)
    await rounds(3)
    await writeSave(alice, 'world.a7s', 'autosave-two', 3_000)
    await rounds(3)
    expect(alice.engine.buildSnapshot().processDetectionError).toBe('tasklist: Invalid class')
    expect(world(alice).status).toBe('error')
    expect(world(alice).detail).toContain('Save changes paused')
    expect(logged('Alice', 'world.published')).toHaveLength(published)
    expect(logged('Alice', 'process_detection.failed')).toHaveLength(1)
    expect(await readSave(devices.b)).toBe('v0')

    alice.running.add('anno1800.exe')
    alice.detection.error = null
    await rounds(2)
    expect(alice.engine.buildSnapshot().processDetectionError).toBeNull()
    expect(world(alice).status).toBe('playing')
    expect(logged('Alice', 'process_detection.recovered')).toHaveLength(1)
    expect(logged('Alice', 'world.published')).toHaveLength(published)
    alice.running.clear()
    await rounds()
    expect(logged('Alice', 'world.published')).toHaveLength(published + 1)
    expect(await readSave(devices.b)).toBe('autosave-two')
  })

  it('keeps incoming saves staged during detection failures and applies them after recovery', async () => {
    const cara = devices.c
    const applied = logged('Cara', 'world.applied').length
    cara.detection.error = new Error('tasklist: Invalid class')
    await rounds(2)
    await writeSave(devices.a, 'world.a7s', 'incoming-save', 2_000)
    await rounds()
    expect(world(cara).status).toBe('error')
    expect(await readSave(cara)).toBe('v0')
    expect(logged('Cara', 'world.applied')).toHaveLength(applied)

    cara.detection.error = null
    await rounds()
    expect(cara.engine.buildSnapshot().processDetectionError).toBeNull()
    expect(await readSave(cara)).toBe('incoming-save')
    expect(logged('Cara', 'world.applied')).toHaveLength(applied + 1)
    expect(world(cara).status).toBe('up-to-date')
  })

  it('no live writes while the game runs; the update applies after exit', async () => {
    devices.c.running.add('anno1800.exe')
    await rounds(2)
    await writeSave(devices.a, 'world.a7s', 'v1-alice', 2_000)
    await rounds()
    expect(world(devices.c).status).toBe('playing')
    expect(world(devices.c).pendingUpdate).toBe(true)
    expect(devices.c.engine.buildSnapshot().runningGameIds).toEqual(['anno-1800'])
    expect(await readSave(devices.c)).toBe('v0')
    devices.c.running.clear()
    await rounds(1)
    expect(devices.c.engine.buildSnapshot().runningGameIds).toEqual([])
    expect(world(devices.c).detail).toBe('Waiting for the game to finish writing saves.')
    await rounds()
    expect(await readSave(devices.c)).toBe('v1-alice')
  })

  it('a session that ends locally while an update was queued becomes a conflict, not a silent overwrite', async () => {
    devices.c.running.add('anno1800.exe')
    await rounds(2)
    await writeSave(devices.a, 'world.a7s', 'v1-alice', 2_000)
    await rounds()
    await writeSave(devices.c, 'world.a7s', 'v1-cara', 2_500)
    devices.c.running.clear()
    await rounds()
    expect(await readSave(devices.c)).toBe('v1-cara')
    for (const d of Object.values(devices)) expect(world(d).status).toBe('conflict')
  })

  it('independent continuations: ask policy preserves both, a choice converges everyone', async () => {
    net.offline.add(stId('C'))
    await writeSave(devices.b, 'world.a7s', 'bob-branch', 5_000)
    await rounds()
    net.offline.delete(stId('C'))
    net.offline.add(stId('B'))
    await writeSave(devices.c, 'world.a7s', 'cara-branch', 4_000)
    await rounds()
    net.offline.clear()
    await rounds()
    for (const d of Object.values(devices)) expect(world(d).status).toBe('conflict')
    expect(notes.some((n) => n.includes('choose a version'))).toBe(true)
    expect(logged('Alice', 'friend.disconnected').map((l) => l.friend)).toEqual(['Cara', 'Bob'])
    expect(logged('Alice', 'friend.connected').map((l) => l.friend)).toEqual(['Bob', 'Cara', 'Cara', 'Bob'])
    // Logged once each, however many ticks the conflict lasts.
    for (const d of Object.values(devices)) {
      expect(logged(d.name, 'world.conflict.found')).toHaveLength(1)
      expect(logged(d.name, 'world.status.changed').filter((l) => l.to === 'conflict')).toHaveLength(1)
    }

    const cara = world(devices.a).conflict!.find((c) => c.deviceNames.includes('Cara'))!
    await devices.a.engine.chooseCandidate(world(devices.a).id, cara.contentId)
    expect(logged('Alice', 'world.version.chosen')).toEqual([
      expect.objectContaining({ contentId: cara.contentId, world: 'The Betrayers' }),
    ])
    await rounds()
    for (const d of Object.values(devices)) {
      expect(await readSave(d)).toBe('cara-branch')
      expect(world(d).status).toBe('up-to-date')
    }
    // Bob's branch survives in shared history.
    const { groups } = await devices.b.engine.loadHistory(world(devices.b).id)
    expect(groups.some((g) => g.contributions.some((c) => c.deviceName === 'Bob'))).toBe(true)
  })

  it('latest-modified policy converges every peer on the newest original save time', async () => {
    await devices.b.engine.setPolicy(world(devices.b).id, 'latest-modified')
    await rounds()
    net.offline.add(stId('B'))
    await writeSave(devices.c, 'world.a7s', 'cara-newer', 9_000)
    await rounds()
    net.offline.clear()
    net.offline.add(stId('C'))
    await writeSave(devices.b, 'world.a7s', 'bob-older', 8_000)
    await rounds()
    net.offline.clear()
    await rounds()
    for (const d of Object.values(devices)) expect(await readSave(d)).toBe('cara-newer')
    expect(logs).toContainEqual(
      expect.objectContaining({ event: 'world.conflict.auto_resolved', policy: 'latest-modified' }),
    )
    // Switching back to "ask" later must not resurrect the resolved conflict.
    await devices.a.engine.setPolicy(world(devices.a).id, 'ask')
    await rounds()
    for (const d of Object.values(devices)) expect(world(d).status).toBe('up-to-date')
  })

  it('latest-modified sees through a clock set ahead, and warns its owner', async () => {
    await devices.b.engine.setPolicy(world(devices.b).id, 'latest-modified')
    await rounds()
    net.offline.add(stId('B'))
    await writeSave(devices.c, 'world.a7s', 'cara-real-newest', 9_000)
    await rounds()
    net.offline.clear()
    net.offline.add(stId('C'))
    // Bob's clock is an hour ahead, so his older save carries a later time.
    clockOffsets.b = -3_600_000
    await writeSave(devices.b, 'world.a7s', 'bob-clock-ahead', 3_600_000 + 8_000)
    await rounds()
    clockOffsets.b = 0
    net.offline.clear()
    await rounds()
    for (const d of Object.values(devices)) expect(await readSave(d)).toBe('cara-real-newest')
    expect(notes.some((n) => n.startsWith('Bob:') && n.includes('60 minutes ahead'))).toBe(true)
  })

  it('keeps shared-history progress visible after friends capture or apply the latest save', async () => {
    const { a: alice, b: bob, c: cara } = devices
    const bobId = bob.engine.buildSnapshot().device.deviceId
    const caraId = cara.engine.buildSnapshot().device.deviceId
    net.need.set(stId('B'), 1000)
    await rounds(1)
    net.need.set(stId('B'), 810)
    net.need.set(stId('C'), 50)

    // Bob publishes a new save and Alice receives it before Cara runs her next tick.
    await writeSave(bob, 'world.a7s', 'bob-new', 2_000)
    await bob.engine.tick()
    clock += 2000
    await bob.engine.tick()
    await net.exchange()
    await alice.engine.tick()
    expect(await readSave(alice)).toBe('bob-new')
    expect(world(alice).historySync).toEqual([
      { deviceId: bobId, name: 'Bob', percent: 19 },
      { deviceId: caraId, name: 'Cara', percent: 0 },
    ])
    expect(world(alice).friendsWaitingForLatest).toEqual(['Cara'])
    expect(alice.engine.friendsWaitingForLatest()).toEqual(['Cara'])

    await rounds(3)
    expect(await readSave(cara)).toBe('bob-new')
    expect(world(alice).historySync).toHaveLength(2)
    expect(alice.engine.friendsWaitingForLatest()).toEqual([])
    expect(alice.engine.isSafeToRestart()).toBe(true)

    await writeSave(alice, 'world.a7s', 'alice-new', 3_000)
    await alice.engine.tick()
    clock += 2000
    await alice.engine.tick()
    expect(world(alice).friendsWaitingForLatest).toEqual(['Bob', 'Cara'])

    net.offline.add(stId('C'))
    net.need.delete(stId('B'))
    await alice.engine.tick()
    expect(world(alice).historySync).toEqual([])
    expect(alice.engine.friendsWaitingForLatest()).toEqual([])
  })

  it('is only safe to restart for an update when nothing would be interrupted', async () => {
    await rounds()
    expect(devices.a.engine.isSafeToRestart()).toBe(true)
    devices.a.running.add('anno1800.exe')
    await rounds(1)
    expect(devices.a.engine.isSafeToRestart()).toBe(false)
    devices.a.running.clear()
    await rounds()
    expect(devices.a.engine.isSafeToRestart()).toBe(true)
    await writeSave(devices.a, 'world.a7s', 'v1', 2_000)
    await devices.a.engine.tick()
    clock += 2000
    net.need.set(stId('B'), 100)
    await devices.a.engine.tick()
    expect(devices.a.engine.isSafeToRestart()).toBe(false)
  })

  it('a stale device coming back does not roll back shared progress', async () => {
    net.offline.add(stId('C'))
    await writeSave(devices.a, 'world.a7s', 'v1', 2_000)
    await rounds()
    await writeSave(devices.b, 'world.a7s', 'v2', 3_000)
    await rounds()
    net.offline.clear()
    await rounds()
    for (const d of Object.values(devices)) expect(await readSave(d)).toBe('v2')
  })

  it('restore re-activates an earlier version as a new attributed event', async () => {
    const first = (await devices.a.engine.loadHistory(world(devices.a).id)).groups[0]
    await writeSave(devices.a, 'world.a7s', 'v1', 2_000)
    await rounds()
    await devices.b.engine.restoreVersion(world(devices.b).id, first.contentId)
    await rounds()
    for (const d of Object.values(devices)) expect(await readSave(d)).toBe('v0')
    const { groups } = await devices.c.engine.loadHistory(world(devices.c).id)
    const restored = groups.find((g) => g.contentId === first.contentId)!
    expect(restored.contributions.map((c) => `${c.deviceName}:${c.reason}`)).toEqual([
      'Alice:import',
      'Bob:restore',
    ])
  })

  it('ignores events from untrusted devices', async () => {
    const w = world(devices.a)
    const dir = join(devices.a.dataDir, 'staging', w.id, 'events', 'deadbeefdeadbeefdeadbeef')
    await mkdir(dir, { recursive: true })
    await writeFile(join(dir, 'x.json'), '{}')
    await rounds(1)
    expect(world(devices.a).warnings.join()).toContain('untrusted device')
    expect(await readSave(devices.a)).toBe('v0')
    await rounds(2)
    expect(logged('Alice', 'world.events.rejected')).toEqual([expect.objectContaining({ count: 1 })])
  })
})

describe('friend requests', () => {
  const stranger = (name: string, syncthingId = stId('Z')): string => {
    const id = newIdentity()
    return encodeInvite({ v: 1, name, deviceId: id.deviceId, publicKey: id.publicKey, syncthingId })
  }
  const attempt = (to: Device, deviceId: string, name: string): void =>
    void net.pending.set(stId(to === devices.a ? 'A' : 'B'), [{ deviceId, name, address: '' }])

  it('turns a connection that carries a matching invite into a request, and accepting adds the friend', async () => {
    attempt(devices.a, stId('Z'), stranger('DefectiveWombat'))
    await rounds(1)
    expect(devices.a.engine.buildSnapshot().friendRequests.map((r) => r.name)).toEqual(['DefectiveWombat'])
    expect(await devices.a.engine.acceptFriendRequest(stId('Z'))).toBe('DefectiveWombat')
    expect(devices.a.engine.buildSnapshot().peers.map((p) => p.name)).toContain('DefectiveWombat')
    await rounds(1)
    expect(devices.a.engine.buildSnapshot().friendRequests).toEqual([])
  })

  it("doesn't trust an invite that belongs to a different PC than the one connecting", async () => {
    attempt(devices.a, stId('Y'), stranger('Impostor', stId('Z')))
    await rounds(1)
    expect(devices.a.engine.buildSnapshot().friendRequests).toEqual([])
    expect(devices.a.engine.buildSnapshot().pendingDevices.map((d) => d.deviceId)).toEqual([stId('Y')])
  })

  it('keeps ignored and unfriended people quiet until you add them again', async () => {
    const code = stranger('Pest')
    attempt(devices.a, stId('Z'), code)
    await rounds(1)
    await devices.a.engine.ignoreFriendRequest(stId('Z'))
    await rounds(1)
    expect(devices.a.engine.buildSnapshot().friendRequests).toEqual([])
    await devices.a.engine.addPeer(code)
    expect(devices.a.engine.buildSnapshot().peers.map((p) => p.name)).toContain('Pest')

    const bob = devices.a.engine.config.peers.find((p) => p.name === 'Bob')!
    await devices.a.engine.removePeer(bob.deviceId)
    attempt(devices.a, bob.syncthingId, devices.b.engine.createInviteCode())
    await rounds(1)
    expect(devices.a.engine.buildSnapshot().friendRequests).toEqual([])
    expect(devices.a.engine.buildSnapshot().pendingDevices).toEqual([])
  })
})
