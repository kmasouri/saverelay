// SaveRelay's log: one JSON object per line in main.log, written with pino.
//
// Every line has `level`, `time`, `pid`, `version`, `event` (what happened, e.g.
// "world.published") and `msg`. Errors go in `err`; lines about a world add `worldId`
// and `world`. Writes are synchronous so the last lines before a crash still land.

import { appendFileSync, mkdirSync, renameSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { pino, type Logger } from 'pino'

export type { Logger } from 'pino'

const MAX_BYTES = 5 * 1024 * 1024
/** How many recent lines are kept for the diagnostics report. */
const RECENT_LINES = 500

/** pino's options for every SaveRelay log, also used by tests that collect log lines. */
export function logOptions(version: string): pino.LoggerOptions {
  return {
    // The PC's name stays out of logs that friends may be sent.
    base: { pid: process.pid, version },
    timestamp: pino.stdTimeFunctions.isoTime,
    // "info" rather than 30, since people open this file to read it.
    formatters: { level: (label) => ({ level: label }) },
  }
}

export function createLogger(
  dir: string,
  version: string,
): {
  log: Logger
  file: string
  recent: () => unknown[]
} {
  mkdirSync(dir, { recursive: true })
  const file = join(dir, 'main.log')
  const ring: string[] = []
  const destination = {
    write(line: string): void {
      ring.push(line)
      if (ring.length > RECENT_LINES) ring.shift()
      try {
        if ((statSync(file, { throwIfNoEntry: false })?.size ?? 0) > MAX_BYTES) renameSync(file, `${file}.1`)
        appendFileSync(file, line)
      } catch {
        /* logging must never take the app down */
      }
    },
  }
  const log = pino(logOptions(version), destination)
  return { log, file, recent: () => ring.map((line) => JSON.parse(line)) }
}

/** A logger whose lines say which world they're about. */
export function forWorld(log: Logger, world: { id: string; name: string }): Logger {
  return log.child({ worldId: world.id, world: world.name })
}
