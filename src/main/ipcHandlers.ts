// What the page can ask the main process to do. A narrow surface: named actions only,
// every argument checked, and only for our own page.

import { app, dialog, ipcMain, shell, type IpcMainInvokeEvent } from 'electron'
import { writeFile } from 'node:fs/promises'
import { basename } from 'node:path'
import type { Policy } from '../core/types'
import type { Engine, NewWorldInput } from './engine/engine'
import type { Logger } from './logger'
import type { MainWindow } from './mainWindow'
import type { Updater } from './updater'

export interface IpcDeps {
  engine: Engine
  updater: Updater
  mainWindow: MainWindow
  dataDir: string
  logger: { log: Logger; file: string; recent: () => unknown[] }
  /** Everything the page shows. */
  getState: () => unknown
  /** Called after each action, so the page sees its result. */
  afterEachCall: () => void
}

type Handler = (...args: unknown[]) => unknown

/** The argument as a string, or an error when it isn't one or is too long. */
function requireString(value: unknown, maxLength = 4096): string {
  if (typeof value !== 'string' || value.length > maxLength) throw new Error('Invalid input')
  return value
}

/** Only our own page may call in: the built file, or the dev server while developing. */
function isFromOurPage(event: IpcMainInvokeEvent): boolean {
  const url = event.senderFrame?.url ?? ''
  const devServer = process.env.ELECTRON_RENDERER_URL
  return url.startsWith('file://') || (!!devServer && url.startsWith(devServer))
}

export function registerIpcHandlers(deps: IpcDeps): void {
  const handlers = createHandlers(deps)
  ipcMain.handle('sr:invoke', async (event, name: unknown, ...args: unknown[]) => {
    if (!isFromOurPage(event) || typeof name !== 'string' || !Object.hasOwn(handlers, name)) {
      deps.logger.log.warn(
        { event: 'ipc.call.refused', call: String(name).slice(0, 64), from: event.senderFrame?.url },
        'Refused a call from the page',
      )
      throw new Error('Not allowed')
    }
    try {
      const result = await handlers[name](...args)
      deps.afterEachCall()
      return { ok: true, result }
    } catch (err) {
      deps.logger.log.warn({ event: 'ipc.call.failed', call: name, err }, `${name} failed`)
      return { ok: false, error: err instanceof Error ? err.message : String(err) }
    }
  })
}

/** The page calls these by name; the names are shared with the page, so keep them as they are. */
function createHandlers({
  engine,
  updater,
  mainWindow,
  dataDir,
  logger,
  getState,
}: IpcDeps): Record<string, Handler> {
  return {
    getState: () => getState(),
    discover: () => engine.discoverSaves(),
    pickFolder: async () => {
      const result = await dialog.showOpenDialog(mainWindow.browserWindow!, {
        properties: ['openDirectory'],
        title: 'Choose the save folder for this world',
      })
      return result.canceled ? null : result.filePaths[0]
    },
    pickExe: async () => {
      const result = await dialog.showOpenDialog(mainWindow.browserWindow!, {
        properties: ['openFile'],
        title: 'Choose the game program',
        filters: [{ name: 'Programs', extensions: process.platform === 'win32' ? ['exe'] : ['*'] }],
      })
      return result.canceled ? null : basename(result.filePaths[0])
    },
    folderWarnings: (path) => engine.listFolderWarnings(requireString(path)),
    setDeviceName: (name) => engine.setDeviceName(requireString(name, 64)),
    setStartAtLogin: async (enabled) => {
      await engine.setStartAtLogin(enabled === true)
      app.setLoginItemSettings({ openAtLogin: enabled === true, args: ['--hidden'] })
    },
    setAutoUpdate: (enabled) => engine.setAutoUpdate(enabled === true),
    setBetaUpdates: async (enabled) => {
      const saved = engine.setBetaUpdates(enabled === true)
      updater.applyBetaPreference()
      await saved
      void updater.check()
    },
    addPeer: (code) => engine.addPeer(requireString(code, 2048)),
    removePeer: (deviceId) => engine.removePeer(requireString(deviceId, 64)),
    addWorld: (input) => engine.addWorld(input as NewWorldInput),
    joinWorld: (folderId, input) => engine.joinWorld(requireString(folderId, 128), input as NewWorldInput),
    updateWorld: (worldId, patch) =>
      engine.updateWorld(requireString(worldId, 64), patch as Partial<NewWorldInput>),
    removeWorld: (worldId) => engine.removeWorld(requireString(worldId, 64)),
    acceptFriendRequest: (syncthingId) => engine.acceptFriendRequest(requireString(syncthingId, 80)),
    ignoreFriendRequest: (syncthingId) => engine.ignoreFriendRequest(requireString(syncthingId, 80)),
    setKeepVersions: (worldId, count) => engine.setKeepVersions(requireString(worldId, 64), Number(count)),
    setPolicy: (worldId, policy, preferredDeviceId) =>
      engine.setPolicy(
        requireString(worldId, 64),
        requireString(policy, 32) as Policy,
        preferredDeviceId === undefined ? undefined : requireString(preferredDeviceId, 64),
      ),
    chooseCandidate: (worldId, contentId) =>
      engine.chooseCandidate(requireString(worldId, 64), requireString(contentId, 64)),
    dismissOverruled: (worldId, decisionId) =>
      engine.dismissOverruled(requireString(worldId, 64), requireString(decisionId, 64)),
    restore: (worldId, contentId) =>
      engine.restoreVersion(requireString(worldId, 64), requireString(contentId, 64)),
    history: (worldId, offset = 0, revision) => {
      if (typeof offset !== 'number' || !Number.isSafeInteger(offset) || offset < 0)
        throw new Error('Invalid history offset')
      if (revision !== undefined && (typeof revision !== 'number' || !Number.isSafeInteger(revision)))
        throw new Error('Invalid history revision')
      return engine.loadHistoryPage(requireString(worldId, 64), offset, revision)
    },
    openPath: async (path) => {
      const requested = requireString(path)
      // Only SaveRelay's own folders and the save folders it shares.
      const allowed =
        requested.startsWith(dataDir) || engine.config.worlds.some((world) => world.localPath === requested)
      if (allowed) await shell.openPath(requested)
    },
    showLog: () => shell.showItemInFolder(logger.file),
    exportDiagnostics: async () => {
      const result = await dialog.showSaveDialog(mainWindow.browserWindow!, {
        defaultPath: `saverelay-diagnostics-${Date.now()}.json`,
      })
      if (result.canceled || !result.filePath) return null
      const report = {
        ...(await engine.buildDiagnostics()),
        app: app.getVersion(),
        update: updater.state,
        log: logger.recent(),
      }
      await writeFile(result.filePath, JSON.stringify(report, null, 2))
      return result.filePath
    },
    checkForUpdates: () => updater.check(),
    installUpdate: () => updater.installNow(),
  }
}
