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

  /** Copies of the live saves taken before a friend's save replaced them. */
  backupsFolder(worldId: string): string {
    return join(this.root, 'backups', worldId)
  }

  /** A new backup folder, named so backups sort oldest first. */
  newBackupFolder(worldId: string, reason: string, now: number): string {
    const timestamp = new Date(now).toISOString().replace(/[:.]/g, '-')
    return join(this.backupsFolder(worldId), `${timestamp}-${reason}`)
  }
}
