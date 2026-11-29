// Background auto-update (Discord-style): checks quietly, downloads the
// differential update in the background, and swaps it in on the next restart.

import { app, Notification } from 'electron'
import electronUpdater from 'electron-updater'
import { EventEmitter } from 'node:events'
import type { Logger } from './logger'

const { autoUpdater } = electronUpdater

export interface UpdateState {
  status: 'disabled' | 'idle' | 'checking' | 'downloading' | 'ready' | 'up-to-date' | 'error'
  version?: string
  progress?: number
  error?: string
  checkedAt?: number
}

const CHECK_EVERY_MS = 4 * 60 * 60 * 1000
/** How often a downloaded update looks for a quiet moment to install itself. */
const AUTO_INSTALL_EVERY_MS = 60_000

function isPrerelease(version: string): boolean {
  return version.split('+', 1)[0].includes('-')
}

export interface AutoInstall {
  /** The person chose automatic updates. */
  enabled: () => boolean
  betaEnabled: () => boolean
  /** Restarting now interrupts nothing. */
  safe: () => boolean
  /** Called right before restarting into the update. */
  before: () => void
}

export class Updater extends EventEmitter {
  state: UpdateState = { status: app.isPackaged ? 'idle' : 'disabled' }

  constructor(
    log: Logger,
    private readonly auto: AutoInstall,
  ) {
    super()
    if (!app.isPackaged) return
    autoUpdater.autoDownload = true
    autoUpdater.autoInstallOnAppQuit = true
    this.applyBetaPreference()
    autoUpdater.logger = {
      info: (m: unknown) => log.info({ event: 'updater.output' }, String(m)),
      warn: (m: unknown) => log.warn({ event: 'updater.output' }, String(m)),
      error: (m: unknown) => log.error({ event: 'updater.output' }, String(m)),
      debug: () => {},
    }
    autoUpdater.on('checking-for-update', () => this.set({ status: 'checking' }))
    autoUpdater.on('update-available', (info) => {
      log.info({ event: 'updater.available', version: info.version }, `Update ${info.version} found`)
      this.set({ status: 'downloading', version: info.version, progress: 0 })
    })
    autoUpdater.on('update-not-available', () => this.set({ status: 'up-to-date', checkedAt: Date.now() }))
    autoUpdater.on('download-progress', (p) =>
      this.set({ ...this.state, status: 'downloading', progress: Math.round(p.percent) }),
    )
    autoUpdater.on('update-downloaded', (info) => {
      // The preference may have changed while this installer was downloading.
      const allowed = this.acceptsVersion(info.version)
      autoUpdater.autoInstallOnAppQuit = allowed
      if (!allowed) {
        this.set({ status: 'idle' })
        return
      }
      log.info({ event: 'updater.downloaded', version: info.version }, `Update ${info.version} downloaded`)
      this.set({ status: 'ready', version: info.version, checkedAt: Date.now() })
      const body = this.auto.enabled()
        ? `Version ${info.version} installs once you're not playing and nobody is downloading from you.`
        : `Version ${info.version} installs the next time SaveRelay restarts.`
      new Notification({ title: 'SaveRelay update ready', body }).show()
    })
    autoUpdater.on('error', (err) => {
      log.error({ event: 'updater.failed', err }, 'Update failed')
      this.set({ status: 'error', error: err?.message ?? String(err), checkedAt: Date.now() })
    })
  }

  private set(state: UpdateState): void {
    this.state = state
    this.emit('change')
  }

  private acceptsVersion(version: string): boolean {
    return this.auto.betaEnabled() || !isPrerelease(version)
  }

  applyBetaPreference(): void {
    if (!app.isPackaged) return
    autoUpdater.allowPrerelease = this.auto.betaEnabled()
    if (this.state.status === 'ready' && this.state.version && !this.acceptsVersion(this.state.version)) {
      autoUpdater.autoInstallOnAppQuit = false
      this.set({ status: 'idle' })
    }
  }

  start(): void {
    if (!app.isPackaged) return
    setTimeout(() => void this.check(), 15_000)
    setInterval(() => void this.check(), CHECK_EVERY_MS)
    setInterval(() => this.maybeAutoInstall(), AUTO_INSTALL_EVERY_MS)
  }

  /** With automatic updates on, a downloaded update installs at the first quiet moment. */
  private maybeAutoInstall(): void {
    if (this.state.status !== 'ready' || !this.auto.enabled() || !this.auto.safe()) return
    this.auto.before()
    this.installNow()
  }

  async check(): Promise<void> {
    if (!app.isPackaged || ['checking', 'downloading', 'ready'].includes(this.state.status)) return
    try {
      // GitHubProvider treats an installed RC as a custom channel and skips stable releases.
      // Give a newer stable version priority before checking for another release candidate.
      if (this.auto.betaEnabled() && isPrerelease(app.getVersion())) {
        autoUpdater.allowPrerelease = false
        const stable = await autoUpdater.checkForUpdates()
        if (stable?.isUpdateAvailable || !this.auto.betaEnabled()) return
      }
      autoUpdater.allowPrerelease = this.auto.betaEnabled()
      await autoUpdater.checkForUpdates()
    } catch (err) {
      this.set({
        status: 'error',
        error: err instanceof Error ? err.message : String(err),
        checkedAt: Date.now(),
      })
    }
  }

  /** Restarts into the downloaded version without showing the installer UI. */
  installNow(): void {
    if (this.state.status === 'ready' && this.state.version && this.acceptsVersion(this.state.version))
      autoUpdater.quitAndInstall(true, true)
  }
}
