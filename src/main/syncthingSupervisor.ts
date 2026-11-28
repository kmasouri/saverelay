// Starting the bundled sync program (Syncthing), and bringing it back if it stops on its own.

import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { Syncthing } from './engine/syncthing'
import type { Shutdown } from './lifecycle'
import type { Logger } from './logger'

/** At most this many restarts within RESTART_WINDOW_MS; after that it stays stopped. */
const MAX_RESTARTS = 3
const RESTART_WINDOW_MS = 10 * 60_000
/** How long to wait before restarting it. */
const RESTART_DELAY_MS = 5_000
const STOP_TIMEOUT_MS = 15_000

/** Where the sync program is: packaged next to the app, or per platform in development. */
export function findSyncthingBinary(resources: string, isPackaged: boolean): string {
  const exe = process.platform === 'win32' ? 'syncthing.exe' : 'syncthing'
  if (isPackaged) return join(resources, 'syncthing', exe)
  return join(resources, 'syncthing', `${process.platform}-${process.arch}`, exe)
}

/**
 * Starts the sync program and registers it to stop on exit. Returns null when it isn't
 * there. If it fails to start, the app still runs and shows sync as offline.
 */
export async function startSyncthing(options: {
  binary: string
  dataDir: string
  apiKey: string
  log: Logger
  shutdown: Shutdown
}): Promise<Syncthing | null> {
  const { binary, dataDir, apiKey, log, shutdown } = options
  if (!existsSync(binary)) {
    log.error({ event: 'syncthing.missing', binary }, `Syncthing binary missing at ${binary}`)
    return null
  }

  // If the sync program dies on its own, bring it back, but not in a loop.
  let recentRestarts: number[] = []
  const restartAfterUnexpectedExit = (): void => {
    if (shutdown.started) return
    const now = Date.now()
    recentRestarts = [...recentRestarts.filter((at) => now - at < RESTART_WINDOW_MS), now]
    if (recentRestarts.length > MAX_RESTARTS)
      return log.error(
        { event: 'syncthing.restart.given_up', restarts: recentRestarts.length },
        'Sync program keeps stopping; not restarting it again',
      )
    setTimeout(() => {
      if (shutdown.started || syncthing.running) return
      syncthing.start().then(
        () => log.info({ event: 'syncthing.restarted' }, 'Sync program restarted'),
        (err) => log.error({ event: 'syncthing.restart.failed', err }, 'Sync program restart failed'),
      )
    }, RESTART_DELAY_MS)
  }

  const syncthing = new Syncthing({
    binary,
    home: join(dataDir, 'syncthing'),
    apiKey,
    log,
    onUnexpectedExit: restartAfterUnexpectedExit,
  })
  shutdown.add({ name: 'sync program', run: () => syncthing.stop(), timeoutMs: STOP_TIMEOUT_MS })
  try {
    await syncthing.start()
    log.info(
      { event: 'syncthing.started', syncthingId: syncthing.myId },
      `Syncthing started as ${syncthing.myId}`,
    )
  } catch (err) {
    log.error({ event: 'syncthing.start.failed', err }, 'Syncthing failed to start')
  }
  return syncthing
}
