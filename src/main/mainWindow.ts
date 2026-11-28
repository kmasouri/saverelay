// SaveRelay's one window. Closing it only hides it: the app keeps running in the tray.

import { BrowserWindow, shell } from 'electron'
import type { Logger } from './logger'

export interface MainWindowOptions {
  icon: string
  preloadPath: string
  /** The built page to load, unless the dev server's address is given in ELECTRON_RENDERER_URL. */
  pageFile: string
  log: Logger
}

export class MainWindow {
  private window: BrowserWindow | null = null
  /** Set once the app is quitting; until then, closing the window only hides it. */
  private quitting = false

  constructor(private readonly options: MainWindowOptions) {}

  /** The open window, for dialogs that belong to it; null before it's first shown. */
  get browserWindow(): BrowserWindow | null {
    return this.window
  }

  /** Shows the window, creating it if it isn't open. */
  show(): void {
    if (!this.window || this.window.isDestroyed()) this.window = this.create()
    this.window.show()
    this.window.focus()
  }

  isVisible(): boolean {
    return !!this.window?.isVisible()
  }

  /** Sends a message to the page, if the window is open. */
  send(channel: string, message: unknown): void {
    if (this.window && !this.window.isDestroyed()) this.window.webContents.send(channel, message)
  }

  isOpen(): boolean {
    return !!this.window && !this.window.isDestroyed()
  }

  /** Lets the window really close, because the app is quitting. */
  allowClose(): void {
    this.quitting = true
  }

  private create(): BrowserWindow {
    const window = new BrowserWindow({
      width: 1120,
      height: 760,
      minWidth: 820,
      minHeight: 560,
      show: false,
      title: 'SaveRelay',
      backgroundColor: '#17131a',
      // The page draws the title bar; Windows keeps its own buttons, drawn over the top-right corner.
      titleBarStyle: 'hidden',
      titleBarOverlay: { color: '#130f15', symbolColor: '#a99ca6', height: 36 },
      icon: this.options.icon,
      autoHideMenuBar: true,
      webPreferences: {
        preload: this.options.preloadPath,
        contextIsolation: true,
        sandbox: true,
        nodeIntegration: false,
        spellcheck: false,
      },
    })
    window.on('close', (event) => {
      if (!this.quitting) {
        event.preventDefault()
        window.hide()
      }
    })
    // Links open in the browser; the window itself never navigates away from the page.
    window.webContents.setWindowOpenHandler(({ url }) => {
      if (url.startsWith('https://')) void shell.openExternal(url)
      return { action: 'deny' }
    })
    window.webContents.on('will-navigate', (event) => event.preventDefault())
    window.webContents.on('render-process-gone', (_event, details) => {
      this.options.log.warn(
        { event: 'window.gone', reason: details.reason, exitCode: details.exitCode },
        `Window stopped (${details.reason})`,
      )
      if (details.reason !== 'clean-exit' && !window.isDestroyed()) window.reload()
    })
    if (process.env.ELECTRON_RENDERER_URL) void window.loadURL(process.env.ELECTRON_RENDERER_URL)
    else void window.loadFile(this.options.pageFile)
    return window
  }
}
