// SaveRelay's main process: starts everything in order and wires it together.

import { app, dialog, shell } from 'electron'
import { existsSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { measureClockOffset } from './clock'
import { markAppRunning } from './crashMarker'
import { loadConfig } from './engine/config'
import { Engine } from './engine/engine'
import { systemProcessDetector } from './engine/process'
import { registerIpcHandlers } from './ipcHandlers'
import { createShutdown } from './lifecycle'
import { createLogger } from './logger'
import { MainWindow } from './mainWindow'
import { createNotifier } from './notifier'
import { confirmQuit, holdUpWindowsShutdownWhileUploading } from './quitGuards'
import { findSavePlaces } from './savePlaces'
import { findSyncthingBinary, startSyncthing } from './syncthingSupervisor'
import { createTray } from './tray'
import { Updater } from './updater'

const APP_ID = 'com.kmasouri.saverelay'
/** How long state changes are gathered before the page and tray are updated. */
const STATE_PUSH_DELAY_MS = 150
const ENGINE_STOP_TIMEOUT_MS = 10_000
const here = dirname(fileURLToPath(import.meta.url))

const logger = createLogger(join(app.getPath('userData'), 'logs'), app.getVersion())
// Every exit goes through here; startup registers what to stop as it starts it.
// A clean quit ends with app.quit() so the updater still installs a downloaded update on the way out.
const shutdown = createShutdown((code) => (code ? app.exit(code) : app.quit()), logger.log)

/**
 * A hard failure: stop everything cleanly, say why, and exit. Never linger
 * invisibly, since a hidden copy holds the single-instance lock and blocks
 * every relaunch.
 */
function fatal(message: string, err: unknown): void {
  if (shutdown.started) return
  logger.log.fatal({ event: 'app.fatal', err }, message)
  void shutdown.run(1, () => {
    const choice = dialog.showMessageBoxSync({
      type: 'error',
      title: 'SaveRelay',
      message,
      detail: `${err instanceof Error ? err.message : String(err)}\n\nThe crash log has the details.`,
      buttons: ['Show crash log', 'Quit'],
      defaultId: 0,
      cancelId: 1,
    })
    if (choice === 0) shell.showItemInFolder(logger.file)
  })
}

if (!app.requestSingleInstanceLock()) {
  app.quit()
} else {
  process.on('uncaughtException', (err) => fatal('SaveRelay hit an error and has to close', err))
  // Rejections are logged, not fatal: background work already reports its own failures in the UI.
  process.on('unhandledRejection', (err) =>
    logger.log.error({ event: 'app.unhandled_rejection', err }, 'Unhandled rejection'),
  )
  main().catch((err) => fatal('SaveRelay could not start', err))
}

async function main(): Promise<void> {
  app.setAppUserModelId(APP_ID)
  await app.whenReady()

  const dataDir = app.getPath('userData')
  const log = logger.log
  log.info(
    { event: 'app.started', platform: process.platform, arch: process.arch },
    `SaveRelay ${app.getVersion()} starting on ${process.platform}-${process.arch}`,
  )
  const crashedLastTime = markAppRunning(dataDir, log, shutdown)

  const resources = app.isPackaged ? process.resourcesPath : join(app.getAppPath(), 'resources')
  const appIcon = join(resources, 'app-icon.png')
  const mainWindow = new MainWindow({
    icon: appIcon,
    preloadPath: join(here, '../preload/index.cjs'),
    pageFile: join(here, '../renderer/index.html'),
    log,
  })
  const notify = createNotifier(appIcon, () => mainWindow.show())

  // ---- sync program and engine ----------------------------------------------

  // The transport's API key is per-install, persisted in our config, and only used on 127.0.0.1.
  const { syncthingApiKey } = await loadConfig(join(dataDir, 'config.json'))
  const syncthing = await startSyncthing({
    binary: findSyncthingBinary(resources, app.isPackaged),
    dataDir,
    apiKey: syncthingApiKey,
    log,
    shutdown,
  })
  const engine = await Engine.create({
    dataDir,
    documentsDir: app.getPath('documents'),
    places: findSavePlaces(),
    syncthing,
    detector: systemProcessDetector,
    notify,
    log,
    clockOffset: () => measureClockOffset(),
  })
  shutdown.add({ name: 'engine', run: () => engine.stop(), timeoutMs: ENGINE_STOP_TIMEOUT_MS })

  // An automatic update restarts SaveRelay; it comes back in the tray, the way it was.
  const restartHiddenMarker = join(dataDir, 'restart-hidden')
  const updater = new Updater(log, {
    enabled: () => !!engine.config.autoUpdate,
    betaEnabled: () => engine.config.betaUpdates === true,
    safe: () => engine.isSafeToRestart(),
    before: () => {
      if (!mainWindow.isVisible()) writeFileSync(restartHiddenMarker, '')
      log.info({ event: 'updater.installing' }, 'Installing the update automatically')
    },
  })
  const startHidden = process.argv.includes('--hidden') || existsSync(restartHiddenMarker)
  rmSync(restartHiddenMarker, { force: true })

  app.setLoginItemSettings({ openAtLogin: engine.config.startAtLogin, args: ['--hidden'] })

  // ---- window, tray and quitting ---------------------------------------------

  // `SaveRelay.exe --quit` asks the running copy to shut down cleanly.
  app.on('second-instance', (_event, argv) => (argv.includes('--quit') ? app.quit() : mainWindow.show()))

  if (process.platform === 'win32') holdUpWindowsShutdownWhileUploading(engine, log, notify)

  const tray = createTray({
    resources,
    engine,
    updater,
    onOpen: () => mainWindow.show(),
    onQuit: () => void confirmQuit(engine),
  })

  // ---- keeping the page and tray up to date -----------------------------------

  const getFullState = () => ({
    ...engine.buildSnapshot(),
    app: { version: app.getVersion(), packaged: app.isPackaged, logFile: logger.file, crashedLastTime },
    update: updater.state,
  })
  // Changes often come in bursts, so they're gathered for a moment and sent once.
  let pushTimer: NodeJS.Timeout | null = null
  const pushState = (): void => {
    if (pushTimer) return
    pushTimer = setTimeout(() => {
      pushTimer = null
      tray.refresh()
      if (mainWindow.isOpen()) mainWindow.send('sr:state', getFullState())
    }, STATE_PUSH_DELAY_MS)
  }
  engine.on('change', pushState)
  updater.on('change', pushState)

  registerIpcHandlers({
    engine,
    updater,
    mainWindow,
    dataDir,
    logger,
    getState: getFullState,
    afterEachCall: pushState,
  })

  // ---- go --------------------------------------------------------------------

  app.on('before-quit', () => mainWindow.allowClose())
  app.on('will-quit', (event) => {
    if (shutdown.finished) return
    event.preventDefault()
    void shutdown.run(0)
  })
  app.on('window-all-closed', () => {
    /* keep running in the tray */
  })

  tray.refresh()
  if (!startHidden) mainWindow.show()
  await engine.start()
  updater.start()
}
