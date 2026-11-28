// The tray icon: where SaveRelay lives while its window is closed.

import { app, Menu, nativeImage, Tray, type MenuItemConstructorOptions } from 'electron'
import { join } from 'node:path'
import type { Engine } from './engine/engine'
import { describeUploads } from './quitGuards'
import type { Updater } from './updater'

/** Creates the tray icon. Returns a function that refreshes its tooltip and menu from current state. */
export function createTray(options: {
  resources: string
  engine: Engine
  updater: Updater
  onOpen: () => void
  onQuit: () => void
}): { refresh: () => void } {
  const { engine, updater } = options
  const tray = new Tray(nativeImage.createFromPath(join(options.resources, 'tray.png')))
  tray.setToolTip('SaveRelay')

  const updateItem = (): MenuItemConstructorOptions =>
    updater.state.status === 'ready'
      ? { label: `Restart to update (${updater.state.version})`, click: () => updater.installNow() }
      : { label: 'Check for updates', enabled: app.isPackaged, click: () => void updater.check() }

  const refresh = (): void => {
    const uploadWarning = describeUploads(engine)
    tray.setToolTip(uploadWarning ? `SaveRelay\n${uploadWarning}. Keep SaveRelay open.` : 'SaveRelay')
    const worldItems = engine.buildSnapshot().worlds.map((world) => ({
      label: `${world.name}: ${world.status.replace(/-/g, ' ')}`,
      enabled: false,
    }))
    tray.setContextMenu(
      Menu.buildFromTemplate([
        { label: 'Open SaveRelay', click: options.onOpen },
        { type: 'separator' },
        ...(worldItems.length ? worldItems : [{ label: 'No shared worlds yet', enabled: false }]),
        { type: 'separator' },
        updateItem(),
        { label: 'Quit', click: options.onQuit },
      ]),
    )
  }
  tray.on('click', options.onOpen)
  return { refresh }
}
