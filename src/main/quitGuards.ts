// Not quitting, or letting Windows shut down, while a friend still needs a save that
// only this PC may have.

import { app, BaseWindow, dialog } from 'electron'
import { joinNames, uploadingLine } from '../core/names'
import type { Engine } from './engine/engine'
import type { Logger } from './logger'

/** "Bob is still downloading your save (40%)", or null when nobody is. */
export function describeUploads(engine: Engine): string | null {
  const uploads = engine.summarizeUploads()
  return uploads.names.length ? uploadingLine(uploads.names, uploads.percent) : null
}

/** Quitting from the tray asks first while a friend still needs a save only this PC may have. */
export async function confirmQuit(engine: Engine): Promise<void> {
  const { names } = engine.summarizeUploads()
  if (names.length) {
    const { response } = await dialog.showMessageBox({
      type: 'warning',
      title: 'SaveRelay',
      message: `${joinNames(names)} ${names.length === 1 ? 'hasn’t' : 'haven’t'} received your save yet.`,
      detail: 'If you quit, they can’t continue from your save until you’re back online.',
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
    notify(
      'Wait before shutting down',
      `${warning}. Cancel the shutdown and give them a minute, or they can’t continue until you’re back online.`,
    )
  })
}
