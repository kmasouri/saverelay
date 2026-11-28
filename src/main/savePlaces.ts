// Where each games/ placeholder ({savedgames}, {appdata}, ...) points on this PC.

import { app } from 'electron'
import { dirname, join } from 'node:path'
import type { Placeholder } from '../core/games'

/** {documents} isn't here: the engine is given the Documents folder separately. */
export function findSavePlaces(): Partial<Record<Placeholder, string>> {
  const home = app.getPath('home')
  const localAppData = process.env.LOCALAPPDATA ?? join(home, 'AppData', 'Local')
  return {
    home,
    savedgames: join(home, 'Saved Games'),
    appdata: app.getPath('appData'),
    localappdata: localAppData,
    localappdatalow: join(dirname(localAppData), 'LocalLow'),
  }
}
