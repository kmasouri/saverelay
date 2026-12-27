import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { applySnapshot, recoverJournal } from './applier'
import { DataFolders } from './dataFolders'
import { deleteUnusedBackups } from './housekeeping'
import { WorldStore } from './store'

let root: string

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'saverelay-'))
})

afterEach(async () => {
  await rm(root, { recursive: true, force: true })
})

describe('crash recovery', () => {
  it('keeps the rollback copy if the applied bytes differ despite passing staged verification', async () => {
    const folders = new DataFolders(root)
    const store = new WorldStore(folders.stagingFolder('world'), 'world')
    await store.init()
    const live = join(root, 'live')
    await mkdir(live)
    await writeFile(join(live, 'a.a7s'), 'previous')
    await writeFile(join(root, 'source'), 'correct')
    const file = await store.putFile(join(root, 'source'))
    const verify = store.verifyObject.bind(store)
    vi.spyOn(store, 'verifyObject').mockImplementationOnce(async (hash, size) => {
      const result = await verify(hash, size)
      await writeFile(store.objectPath(hash), 'corrupt')
      return result
    })
    const backupDir = folders.newBackupFolder('world', 'rollback', Date.now())
    const journalPath = folders.journalFile('world')
    await expect(
      applySnapshot({
        root: live,
        store,
        backupDir,
        journalPath,
        include: ['*.a7s'],
        exclude: [],
        files: [{ ...file, path: 'a.a7s', mtimeMs: 1000 }],
      }),
    ).rejects.toThrow('Applied save failed verification')
    expect(await readFile(join(live, 'a.a7s'), 'utf8')).toBe('corrupt')
    expect(await deleteUnusedBackups(folders, store, new Map())).toBe(0)
    expect(await readFile(join(backupDir, 'a.a7s'), 'utf8')).toBe('previous')
    expect(await recoverJournal(journalPath, ['*.a7s'], [])).toBe(true)
    expect(await readFile(join(live, 'a.a7s'), 'utf8')).toBe('previous')
    expect(await deleteUnusedBackups(folders, store, new Map())).toBe(8)
    expect(existsSync(backupDir)).toBe(false)
    store.close()
  })

  it('stops on an unreadable journal instead of starting another apply', async () => {
    const journal = join(root, 'journal.json')
    await writeFile(journal, '{')
    await expect(recoverJournal(journal, [], [])).rejects.toThrow(SyntaxError)
    expect(existsSync(journal)).toBe(true)
  })

  it('rolls back an interrupted apply', async () => {
    const live = join(root, 'live')
    const backup = join(root, 'backup')
    await mkdir(live, { recursive: true })
    await mkdir(backup, { recursive: true })
    await writeFile(join(backup, 'a.a7s'), 'original')
    await writeFile(join(live, 'a.a7s'), 'half-written')
    await writeFile(join(live, 'b.a7s'), 'new-file')
    const journal = join(root, 'journal.json')
    await writeFile(journal, JSON.stringify({ root: live, backupDir: backup, previous: ['a.a7s'] }))
    expect(await recoverJournal(journal, ['*.a7s'], [])).toBe(true)
    expect(await readFile(join(live, 'a.a7s'), 'utf8')).toBe('original')
    expect(existsSync(join(live, 'b.a7s'))).toBe(false)
    expect(existsSync(journal)).toBe(false)
  })
})
