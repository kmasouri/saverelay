import { describe, expect, it } from 'vitest'
import { storageLine } from './api'

describe('storageLine', () => {
  const historyBytes = Math.round(5.044 * 1024 ** 3)

  it('shows just the local total when there are no backups', () => {
    expect(storageLine({ historyBytes, backupBytes: 0, checkedAt: 0 })).toBe(
      '5.04 GB used locally by this save',
    )
  })

  it('adds the breakdown when backups exist and rounds the total independently', () => {
    const backupBytes = Math.round(7.894 * 1024 ** 3)
    expect(storageLine({ historyBytes, backupBytes, checkedAt: 0 })).toBe(
      '12.94 GB used locally by this save · 5.04 GB shared save data · 7.89 GB local backups',
    )
  })
})
