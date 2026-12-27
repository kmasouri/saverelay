// Where the engine keeps its files inside SaveRelay's data folder.

import { join } from 'node:path'

export class DataFolders {
  constructor(readonly root: string) {}

  /** This PC's settings, identity and friends. */
  configFile(): string {
    return join(this.root, 'config.json')
  }

  /** A world's shared history and save files: the folder friends sync. */
  stagingFolder(worldId: string): string {
    return join(this.root, 'staging', worldId)
  }

  /** What this PC remembers about a world between runs. */
  stateFile(worldId: string): string {
    return join(this.root, 'state', `${worldId}.json`)
  }

  /** The undo record of an update being applied, so a crash mid-update can be rolled back. */
  journalFile(worldId: string): string {
    return join(this.root, 'journal', `${worldId}.json`)
  }

  /** Pre-join saves and temporary copies for rollback. */
  backupsFolder(worldId: string): string {
    return join(this.root, 'backups', worldId)
  }

  /** A separate backup for each apply. */
  newBackupFolder(worldId: string, reason: 'before-join' | 'rollback', now: number): string {
    const timestamp = new Date(now).toISOString().replace(/[:.]/g, '-')
    return join(this.backupsFolder(worldId), `${timestamp}-${reason}`)
  }
}
