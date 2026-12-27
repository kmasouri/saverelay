import { describe, expect, it } from 'vitest'
import { rankSaves, storageSummary, storageTiles } from './storage'

const games = [
  { id: 'anno', name: 'Anno 1800' },
  { id: 'valheim', name: 'Valheim' },
]

function save(id: string, historyBytes: number, backupBytes: number, gameId = 'anno') {
  return { id, name: id, gameId, storage: { historyBytes, backupBytes, checkedAt: 1 } }
}
const pending = { ...save('Pending', 0, 0), storage: null }

describe('storage breakdown', () => {
  it('keeps unmeasured and empty saves in the list without giving them map area', () => {
    const summary = storageSummary(
      [pending, save('Empty', 0, 0), save('Cape', 20, 5), save('Island', 0, 7, 'custom')],
      games,
    )
    expect(summary).toMatchObject({ history: 20, backups: 12, total: 32, missing: 1, gameCount: null })
    expect(summary.rows).toHaveLength(4)
    expect(summary.groups.map((g) => [g.name, g.total])).toEqual([
      ['Anno 1800', 25],
      ['Other games', 7],
    ])
    expect(storageTiles(summary.groups, 640, 200).map((t) => t.row.id)).toEqual(['Cape', 'Island'])
  })

  it('orders raw sizes independently, keeps missing sizes last, and leaves map order alone', () => {
    const { rows, groups } = storageSummary([save('Save 10', 1, 15), pending, save('Save 2', 10, 3)], games)
    const ids = (sort: Parameters<typeof rankSaves>[1], ascending = false) =>
      rankSaves(rows, sort, ascending).map((r) => r.id)
    expect(ids('name', true)).toEqual(['Pending', 'Save 2', 'Save 10'])
    expect(ids('total')).toEqual(['Save 10', 'Save 2', 'Pending'])
    expect(ids('history')).toEqual(['Save 2', 'Save 10', 'Pending'])
    expect(ids('backups', true)).toEqual(['Save 2', 'Save 10', 'Pending'])
    expect(groups[0].rows.map((r) => r.id)).toEqual(['Save 10', 'Save 2'])
  })

  it('shows no map before there are measurements and fills it for a single save', () => {
    expect(storageTiles(storageSummary([], games).groups, 500, 200)).toEqual([])
    expect(storageTiles(storageSummary([pending], games).groups, 500, 200)).toEqual([])
    const { groups } = storageSummary([save('Only', 12, 8)], games)
    expect(storageTiles(groups, 0, 0)).toEqual([])
    expect(storageTiles(groups, 500, 200)).toMatchObject([{ x: 0, y: 0, width: 500, height: 200 }])
  })

  it.each([
    [800, 260],
    [220, 400],
  ])('partitions %i × %i by bytes without overlap, including duplicate names', (width, height) => {
    const worlds = [
      save('Cape', 12, 3),
      save('Island', 4, 0),
      save('Haven', 2, 1, 'valheim'),
      save('Other', 1, 0, 'custom'),
      { ...save('Second', 80, 21, 'valheim'), name: 'Cape' },
    ]
    const { total, groups } = storageSummary(worlds, games)
    const tiles = storageTiles(groups, width, height)
    expect(tiles).toHaveLength(worlds.length)
    for (const [i, a] of tiles.entries()) {
      expect(a.width * a.height).toBeCloseTo((width * height * a.row.total) / total)
      expect(a.x).toBeGreaterThanOrEqual(0)
      expect(a.y).toBeGreaterThanOrEqual(0)
      expect(a.x + a.width).toBeLessThanOrEqual(width + 1e-8)
      expect(a.y + a.height).toBeLessThanOrEqual(height + 1e-8)
      for (const b of tiles.slice(i + 1)) {
        const overlapX = Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x)
        const overlapY = Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y)
        expect(Math.min(overlapX, overlapY)).toBeLessThan(1e-8)
      }
    }
  })
})
