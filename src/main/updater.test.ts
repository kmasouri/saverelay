import electronUpdater from 'electron-updater'
import { pino } from 'pino'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { Updater } from './updater'

vi.mock('electron', () => ({
  app: { isPackaged: true },
  Notification: class {
    show() {}
  },
}))

vi.mock('electron-updater', async () => {
  const { EventEmitter } = await import('node:events')
  return {
    default: {
      autoUpdater: Object.assign(new EventEmitter(), {
        allowPrerelease: true,
        autoInstallOnAppQuit: true,
        quitAndInstall: vi.fn(),
      }),
    },
  }
})

const { autoUpdater } = electronUpdater
let betaEnabled: boolean
let updater: Updater

function update(version: string) {
  const file = `SaveRelay-Setup-${version}.exe`
  return { version, path: file, downloadedFile: file, files: [], sha512: '', releaseDate: '' }
}

beforeEach(() => {
  betaEnabled = false
  autoUpdater.allowPrerelease = true
  autoUpdater.removeAllListeners()
  vi.clearAllMocks()
  updater = new Updater(pino({ level: 'silent' }), {
    enabled: () => false,
    betaEnabled: () => betaEnabled,
    safe: () => true,
    before: () => {},
  })
})

describe('beta updates', () => {
  it('uses the stable feed by default and can still install stable updates', () => {
    expect(autoUpdater.allowPrerelease).toBe(false)
    autoUpdater.emit('update-downloaded', update('0.1.17'))
    expect(updater.state.status).toBe('ready')
    expect(autoUpdater.autoInstallOnAppQuit).toBe(true)
    updater.installNow()
    expect(autoUpdater.quitAndInstall).toHaveBeenCalledWith(true, true)
  })

  it('enables the beta feed and disarms a queued beta when the user opts out', () => {
    betaEnabled = true
    updater.applyBetaPreference()
    expect(autoUpdater.allowPrerelease).toBe(true)
    autoUpdater.emit('update-downloaded', update('0.1.18-beta.1'))
    expect(updater.state.status).toBe('ready')

    betaEnabled = false
    updater.applyBetaPreference()
    expect(autoUpdater.allowPrerelease).toBe(false)
    expect(autoUpdater.autoInstallOnAppQuit).toBe(false)
    expect(updater.state.status).toBe('idle')
    updater.installNow()
    expect(autoUpdater.quitAndInstall).not.toHaveBeenCalled()
  })

  it('discards a beta that finishes downloading after the user opts out', () => {
    betaEnabled = true
    updater.applyBetaPreference()
    autoUpdater.emit('update-available', update('0.1.18-beta.1'))
    expect(updater.state.status).toBe('downloading')
    betaEnabled = false
    updater.applyBetaPreference()
    autoUpdater.emit('update-downloaded', update('0.1.18-beta.1'))
    expect(updater.state.status).toBe('idle')
    expect(autoUpdater.autoInstallOnAppQuit).toBe(false)

    autoUpdater.emit('update-downloaded', update('0.1.18'))
    expect(updater.state.status).toBe('ready')
    expect(autoUpdater.autoInstallOnAppQuit).toBe(true)
  })
})
