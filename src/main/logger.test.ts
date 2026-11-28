import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createLogger, forWorld } from './logger'

describe('logger', () => {
  let dir: string
  beforeEach(async () => (dir = await mkdtemp(join(tmpdir(), 'saverelay-log-'))))
  afterEach(() => rm(dir, { recursive: true, force: true }))

  it('writes one JSON object per line, with the fields every line has', async () => {
    const logger = createLogger(dir, '1.2.3')
    forWorld(logger.log, { id: 'w1', name: 'My World' }).error(
      { event: 'world.sync.failed', err: new Error('boom') },
      'world My World: boom',
    )
    const lines = (await readFile(logger.file, 'utf8')).trimEnd().split('\n')
    expect(lines).toHaveLength(1)
    const line = JSON.parse(lines[0])
    expect(line).toMatchObject({
      level: 'error',
      pid: process.pid,
      version: '1.2.3',
      event: 'world.sync.failed',
      worldId: 'w1',
      world: 'My World',
      msg: 'world My World: boom',
      err: { type: 'Error', message: 'boom' },
    })
    expect(line.err.stack).toContain('boom')
    expect(new Date(line.time).toISOString()).toBe(line.time)
    expect(line).not.toHaveProperty('hostname')
  })

  it('keeps the last lines for diagnostics, parsed', () => {
    const logger = createLogger(dir, '1.2.3')
    for (let i = 0; i < 510; i++) logger.log.info({ event: 'test', i }, 'line')
    const recent = logger.recent() as { i: number }[]
    expect(recent).toHaveLength(500)
    expect(recent[0].i).toBe(10)
    expect(recent.at(-1)!.i).toBe(509)
  })

  it('starts a new file once the log is over 5 MB', async () => {
    const logger = createLogger(dir, '1.2.3')
    await writeFile(logger.file, 'x'.repeat(5 * 1024 * 1024 + 1))
    logger.log.info({ event: 'test' }, 'after')
    expect((await stat(`${logger.file}.1`)).size).toBe(5 * 1024 * 1024 + 1)
    expect(JSON.parse(await readFile(logger.file, 'utf8')).msg).toBe('after')
  })
})
