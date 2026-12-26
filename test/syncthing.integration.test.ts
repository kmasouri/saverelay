// End-to-end transport test with two real Syncthing instances on localhost.
// Runs only when SYNCTHING_BIN points at a Syncthing binary (CI fetches one).

import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pino } from 'pino'
import { afterAll, describe, expect, it } from 'vitest'
import { signEvent } from '../src/core/identity'
import { Engine } from '../src/main/engine/engine'
import { ARCHIVE_RECORDS } from '../src/main/engine/historyIndex'
import { WorldStore } from '../src/main/engine/store'
import { Syncthing } from '../src/main/engine/syncthing'

const BIN = process.env.SYNCTHING_BIN

function freePort(): Promise<number> {
  return new Promise((resolve) => {
    const s = createServer()
    s.listen(0, '127.0.0.1', () => {
      const a = s.address()
      s.close(() => resolve(typeof a === 'object' && a ? a.port : 0))
    })
  })
}

const logs: string[] = []
/** A logger whose lines go into `logs`, each starting with `prefix`. */
const logTo = (prefix: string) =>
  pino({}, { write: (line: string) => void logs.push(`${prefix} ${line.trimEnd()}`) })
let dump: () => Promise<string> = async () => ''

async function listTree(dir: string, prefix = ''): Promise<string[]> {
  const out: string[] = []
  for (const e of await readdir(dir, { withFileTypes: true }).catch(() => [])) {
    out.push(prefix + e.name)
    if (e.isDirectory()) out.push(...(await listTree(join(dir, e.name), prefix + e.name + '/')))
  }
  return out
}

async function until(what: string, fn: () => Promise<boolean>, timeoutMs = 120_000): Promise<void> {
  const end = Date.now() + timeoutMs
  while (Date.now() < end) {
    if (await fn().catch(() => false)) return
    await new Promise((r) => setTimeout(r, 1000))
  }
  console.log(await dump())
  console.log(logs.slice(-150).join('\n'))
  throw new Error(`Timed out waiting for ${what}`)
}

describe.skipIf(!BIN)('real Syncthing transport', () => {
  const cleanup: (() => Promise<void>)[] = []
  afterAll(async () => {
    for (const fn of cleanup.reverse()) await fn().catch(() => undefined)
  })

  it('pairs two devices, hands off a save, and prunes shared history', { timeout: 300_000 }, async () => {
    const root = await mkdtemp(join(tmpdir(), 'saverelay-st-'))
    cleanup.push(() => rm(root, { recursive: true, force: true }))

    const make = async (name: string) => {
      const port = await freePort()
      const st = new Syncthing({
        binary: BIN!,
        home: join(root, name, 'st'),
        apiKey: `key-${name}-0123456789`,
        log: logTo(name),
        options: {
          listenAddresses: [`tcp://127.0.0.1:${port}`],
          globalAnnounceEnabled: false,
          localAnnounceEnabled: false,
          relaysEnabled: false,
          natEnabled: false,
        },
      })
      await st.start()
      cleanup.push(() => st.stop())
      const saves = join(root, name, 'saves')
      await mkdir(saves, { recursive: true })
      const engine = await Engine.create({
        dataDir: join(root, name, 'data'),
        documentsDir: root,
        syncthing: st,
        detector: { running: async () => new Set<string>() },
        notify: (t, m) => logs.push(`${name} NOTIFY ${t}: ${m}`),
        log: logTo(`${name} ENGINE`),
        settleMs: 0,
        stableMs: 500,
      })
      await engine.setDeviceName(name)
      cleanup.push(() => engine.stop())
      return { st, port, saves, engine }
    }

    const a = await make('Alice')
    const b = await make('Bob')
    dump = async () =>
      JSON.stringify(
        {
          a: a.engine.buildSnapshot().worlds,
          b: b.engine.buildSnapshot().worlds,
          aTree: await listTree(join(root, 'Alice', 'data', 'staging')),
          bTree: await listTree(join(root, 'Bob', 'data', 'staging')),
          bSaves: await listTree(b.saves),
        },
        null,
        1,
      )
    await a.engine.addPeer(b.engine.createInviteCode())
    await b.engine.addPeer(a.engine.createInviteCode())
    await a.st.ensureDevice(b.st.myId, 'Bob', [`tcp://127.0.0.1:${b.port}`])
    await b.st.ensureDevice(a.st.myId, 'Alice', [`tcp://127.0.0.1:${a.port}`])
    await a.engine.start(1000)
    await b.engine.start(1000)
    await until('devices to connect', async () => a.engine.buildSnapshot().peers[0]?.connected === true)
    await until(
      'Alice to record when she last saw Bob',
      async () => ((await a.st.lastSeen())[b.st.myId] ?? 0) > 0,
      30_000,
    )

    await writeFile(join(a.saves, 'world.sav'), 'alice-progress-1')
    const bobId = a.engine.config.peers[0].deviceId
    await a.engine.addWorld({
      name: 'Test World',
      gameId: 'custom',
      localPath: a.saves,
      processNames: [],
      include: ['*.sav'],
      exclude: [],
      sharedWith: [bobId],
    })

    await until('Bob to see the invitation', async () => b.engine.buildSnapshot().invitations.length === 1)
    const inv = b.engine.buildSnapshot().invitations[0]
    expect(inv.label).toBe('Test World')
    await b.engine.joinWorld(inv.folderId, {
      name: inv.label,
      gameId: 'custom',
      localPath: b.saves,
      processNames: [],
      include: ['*.sav'],
      exclude: [],
      sharedWith: [],
      mode: 'receive',
    })

    await until(
      'Bob to receive the save',
      async () => (await readFile(join(b.saves, 'world.sav'), 'utf8')) === 'alice-progress-1',
    )

    // Bob plays on; Alice gets it back.
    await writeFile(join(b.saves, 'world.sav'), 'bob-progress-2')
    await until(
      'Alice to receive Bob’s continuation',
      async () => (await readFile(join(a.saves, 'world.sav'), 'utf8')) === 'bob-progress-2',
    )

    const worldId = a.engine.buildSnapshot().worlds[0].id
    const { groups } = await a.engine.loadHistory(worldId)
    expect(groups.map((g) => g.contributions[0].deviceName)).toEqual(['Bob', 'Alice'])

    const olderId = groups[1].contentId
    await a.engine.setKeepVersions(worldId, 1)
    await until('both PCs to drop the old shared file', async () => {
      const histories = await Promise.all([a.engine.loadHistory(worldId), b.engine.loadHistory(worldId)])
      return histories.every((h) => h.graph.keepVersions === 1 && !h.versionStorage[olderId]?.available)
    })
    // Bob retires a file while Alice keeps it. This used to publish a global
    // deletion, despite Alice still holding the bytes (ignoreDelete is enabled).
    await a.engine.stop()
    await b.engine.setKeepVersions(worldId, 1)
    await writeFile(join(b.saves, 'world.sav'), 'bob-progress-3')
    await until('Bob to publish his next save', async () => {
      const history = await b.engine.loadHistory(worldId)
      return history.groups[0].contentId !== groups[0].contentId
    })
    // A rule change makes the cleanup pass due immediately.
    await b.engine.setKeepVersions(worldId, 2)
    await b.engine.tick()
    await b.engine.setKeepVersions(worldId, 1)
    await b.engine.tick()
    const reused = groups[0].files[0]
    const object = (name: string) =>
      join(root, name, 'data', 'staging', worldId, 'objects', reused.sha256.slice(0, 2), reused.sha256)
    await until('Bob to retire his previous save locally', async () => {
      const history = await b.engine.loadHistory(worldId)
      return !history.versionStorage[groups[0].contentId]?.available
    })
    await b.st.scan(worldId)
    const guiPort = Number(await readFile(join(root, 'Bob', 'st', 'saverelay-gui-port'), 'utf8'))
    const query = new URLSearchParams({
      folder: `saverelay-${worldId}`,
      file: `objects/${reused.sha256.slice(0, 2)}/${reused.sha256}`,
    })
    const response = await fetch(`http://127.0.0.1:${guiPort}/rest/db/file?${query}`, {
      headers: { 'X-API-Key': 'key-Bob-0123456789' },
    })
    expect(response.ok).toBe(true)
    const indexed = (await response.json()) as { global: { deleted: boolean }; local: { ignored: boolean } }
    expect(indexed.global.deleted).toBe(false)
    expect(indexed.local.ignored).toBe(true)
    expect(await readFile(object('Alice'), 'utf8')).toBe('bob-progress-2')
    // Let Alice accept the continuation, then reuse those old bytes in a new
    // autosave. She must re-include the path before publishing the new snapshot.
    await a.engine.start(1000)
    await until(
      'Alice to accept the continuation',
      async () => (await readFile(join(a.saves, 'world.sav'), 'utf8')) === 'bob-progress-3',
    )
    await writeFile(join(a.saves, 'archive.sav'), 'bob-progress-2')
    await writeFile(join(a.saves, 'world.sav'), 'alice-progress-4')
    await until(
      'Bob to receive the reused autosave without repair',
      async () =>
        (await readFile(join(b.saves, 'world.sav'), 'utf8')) === 'alice-progress-4' &&
        (await readFile(join(b.saves, 'archive.sav'), 'utf8')) === 'bob-progress-2',
    )

    await b.engine.setKeepVersions(worldId, 50)
    await until(
      'Alice to receive the larger limit',
      async () => a.engine.buildSnapshot().worlds[0].policy.keepVersions === 50,
    )
    for (const { engine, saves } of [a, b]) {
      const history = await engine.loadHistory(worldId)
      expect(history.versionStorage[olderId]).toMatchObject({ available: false, localBytes: 0 })
      expect(await readFile(join(saves, 'world.sav'), 'utf8')).toBe('alice-progress-4')
    }

    const history = await a.engine.loadHistory(worldId)
    const latest = history.graph.nodes.find((node) => node.latest)!
    const manifest = history.groups.find((group) => group.contentId === latest.contentId)!.files
    const { identity } = a.engine.config
    const aliceRoot = join(root, 'Alice', 'data', 'staging', worldId)
    const bobRoot = join(root, 'Bob', 'data', 'staging', worldId)
    const store = new WorldStore(aliceRoot, worldId)
    let parent = latest.id
    for (let i = 0; i < ARCHIVE_RECORDS; i++) {
      const event = signEvent(
        {
          schema: 1,
          id: randomUUID(),
          deviceId: identity.deviceId,
          deviceName: 'Alice',
          worldId,
          kind: 'capture',
          reason: 'local',
          at: Date.now() + i,
          parents: [parent],
          contentId: latest.contentId,
          files: manifest,
        },
        identity,
      )
      await store.writeEvent(event)
      parent = event.id
    }
    await a.st.scan(worldId, 'events')
    await until(
      'Bob to index the extra versions',
      async () =>
        (await b.engine.loadHistoryPage(worldId, 0)).total === history.graph.nodes.length + ARCHIVE_RECORDS,
    )
    await a.engine.setKeepVersions(worldId, 1)
    const dirname = join('events', identity.deviceId)
    await until('the verified history pack to reach Bob', async () =>
      (await readdir(join(bobRoot, dirname))).some((name) => name.endsWith('.gz')),
    )
    await until(
      'the author to prune loose copies covered by the pack',
      async () =>
        (await readdir(join(aliceRoot, dirname))).filter((name) => name.endsWith('.json')).length <
        ARCHIVE_RECORDS,
    )
    const packed = await b.engine.loadHistory(worldId)
    expect(packed.graph.nodes).toHaveLength(history.graph.nodes.length + ARCHIVE_RECORDS)
    expect(packed.graph.nodes.find((node) => node.latest)?.id).toBe(parent)
    expect(await readFile(join(b.saves, 'world.sav'), 'utf8')).toBe('alice-progress-4')
  })

  it('turns a one-sided add into a friend request the other side accepts', { timeout: 300_000 }, async () => {
    const root = await mkdtemp(join(tmpdir(), 'saverelay-st-'))
    cleanup.push(() => rm(root, { recursive: true, force: true }))
    const make = async (name: string) => {
      const port = await freePort()
      const st = new Syncthing({
        binary: BIN!,
        home: join(root, name, 'st'),
        apiKey: `key-${name}-0123456789`,
        log: logTo(name),
        options: {
          listenAddresses: [`tcp://127.0.0.1:${port}`],
          globalAnnounceEnabled: false,
          localAnnounceEnabled: false,
          relaysEnabled: false,
          natEnabled: false,
        },
      })
      await st.start()
      cleanup.push(() => st.stop())
      const engine = await Engine.create({
        dataDir: join(root, name, 'data'),
        documentsDir: root,
        syncthing: st,
        detector: { running: async () => new Set<string>() },
        notify: () => undefined,
        log: logTo(`${name} ENGINE`),
      })
      await engine.setDeviceName(name)
      cleanup.push(() => engine.stop())
      await engine.start(1000)
      return { st, port, engine }
    }
    const a = await make('Alice')
    const b = await make('Bob')
    dump = async () =>
      JSON.stringify(
        {
          aPeers: a.engine.buildSnapshot().peers,
          bRequests: b.engine.buildSnapshot().friendRequests,
          bPending: b.engine.buildSnapshot().pendingDevices,
        },
        null,
        1,
      )

    // Only Alice adds Bob. Her connection attempt carries her invite as its name.
    await a.engine.addPeer(b.engine.createInviteCode())
    await a.st.ensureDevice(b.st.myId, 'Bob', [`tcp://127.0.0.1:${b.port}`])
    await until('Bob to get a friend request from Alice', async () =>
      b.engine.buildSnapshot().friendRequests.some((r) => r.name === 'Alice'),
    )

    await b.engine.acceptFriendRequest(a.st.myId)
    await b.st.ensureDevice(a.st.myId, 'Alice', [`tcp://127.0.0.1:${a.port}`])
    await until(
      'Alice and Bob to connect',
      async () =>
        a.engine.buildSnapshot().peers[0]?.connected === true &&
        b.engine.buildSnapshot().peers[0]?.connected === true,
    )
    expect(b.engine.buildSnapshot().peers.map((p) => p.name)).toEqual(['Alice'])
  })

  it('takes over from a copy left running by a crashed app', { timeout: 120_000 }, async () => {
    const root = await mkdtemp(join(tmpdir(), 'saverelay-st-'))
    cleanup.push(() => rm(root, { recursive: true, force: true }))
    const make = (): Syncthing =>
      new Syncthing({
        binary: BIN!,
        home: join(root, 'st'),
        apiKey: 'key-leftover-0123456789',
        log: logTo('Leftover'),
        options: {
          globalAnnounceEnabled: false,
          localAnnounceEnabled: false,
          relaysEnabled: false,
          natEnabled: false,
        },
      })
    const leftover = make()
    await leftover.start()
    cleanup.push(() => leftover.stop())
    const fresh = make()
    await fresh.start()
    cleanup.push(() => fresh.stop())
    expect(fresh.running).toBe(true)
    expect(fresh.myId).toBe(leftover.myId)
    await until('the leftover copy to exit', async () => !leftover.running, 15_000)
  })
})
