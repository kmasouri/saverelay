// Noticing when the previous run of SaveRelay didn't exit cleanly.

import { rmSync, statSync, writeFileSync } from 'node:fs'
import { uptime } from 'node:os'
import { join } from 'node:path'
import type { Shutdown } from './lifecycle'
import type { Logger } from './logger'

/**
 * Leaves a marker that only a clean exit removes, and returns whether the previous run
 * left one behind. A marker from before the PC last started means a shutdown, not a crash.
 */
export function markAppRunning(dataDir: string, log: Logger, shutdown: Shutdown): boolean {
  const runningMarker = join(dataDir, 'running')
  const bootedAt = Date.now() - uptime() * 1000
  const crashedLastTime = (statSync(runningMarker, { throwIfNoEntry: false })?.mtimeMs ?? 0) > bootedAt
  if (crashedLastTime) log.warn({ event: 'app.unclean_exit' }, 'The previous run did not exit cleanly')
  writeFileSync(runningMarker, String(process.pid))
  shutdown.add({ name: 'crash marker', run: () => rmSync(runningMarker, { force: true }), timeoutMs: 1_000 })
  return crashedLastTime
}
