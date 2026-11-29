// Gives friends more time to receive the latest save before this PC goes offline.

import { app, BaseWindow, dialog } from 'electron'
import { waitingForLatestLine } from '../core/names'
import type { Engine } from './engine/engine'
import type { Logger } from './logger'

/** Warning for friends who may still need the latest save. */
export function describeUploads(engine: Engine): string | null {
  const names = engine.friendsWaitingForLatest()
  return names.length ? waitingForLatestLine(names) : null
}

/** Quitting from the tray asks first while a friend still needs a save only this PC may have. */
export async function confirmQuit(engine: Engine): Promise<void> {
  const warning = describeUploads(engine)
  if (warning) {
    const { response } = await dialog.showMessageBox({
      type: 'warning',
      title: 'SaveRelay',
      message: `${warning}.`,
      detail: 'Going offline now may delay the latest save reaching them.',
      buttons: ['Keep SaveRelay open', 'Quit anyway'],
      defaultId: 0,
      cancelId: 0,
    })
    const quitAnyway = response === 1
    if (!quitAnyway) return
  }
  app.quit()
}

/**
 * Windows asks every top-level window before shutting down. SaveRelay often has no window
 * open (it lives in the tray), so an invisible one stays around to answer.
 */
export function holdUpWindowsShutdownWhileUploading(
  engine: Engine,
  log: Logger,
  notify: (title: string, body: string) => void,
): void {
  const guard = new BaseWindow({ show: false, skipTaskbar: true, width: 1, height: 1 })
  guard.on('query-session-end', (event) => {
    const warning = describeUploads(engine)
    if (!warning) return
    event.preventDefault()
    log.warn({ event: 'windows_shutdown.held_up', warning }, `held up shutdown: ${warning}`)
    notify('Wait before shutting down', `${warning}. Cancel the shutdown to give them more time to sync.`)
  })
}
