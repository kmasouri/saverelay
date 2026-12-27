import type { Game, World } from './api'

type Save = Pick<World, 'id' | 'name' | 'gameId' | 'storage'>
export type StorageSort = 'name' | 'history' | 'backups' | 'total'
interface Row extends Save {
  game: string
  color: string
  total: number
}
interface Group {
  name: string
  color: string
  rows: Row[]
  total: number
}

const colors = ['#ff884f', '#7fafff', '#64d2b1', '#b69afa', '#f4bf5f', '#fa91af']

export function storageSummary(worlds: Save[], games: Pick<Game, 'id' | 'name'>[]) {
  const names = new Map(games.map((game) => [game.id, game.name]))
  const byGame = new Map<string, Group>()
  let history = 0
  let backups = 0
  let missing = 0
  const rows = worlds.map(({ id, name, gameId, storage }) => {
    const groupId = names.has(gameId) ? gameId : 'custom'
    let group = byGame.get(groupId)
    if (!group) {
      const color = colors[byGame.size] ?? `hsl(${(byGame.size * 137.5) % 360} 75% 72%)`
      group = { name: names.get(groupId) ?? 'Other games', color, rows: [], total: 0 }
      byGame.set(groupId, group)
    }
    const { historyBytes = 0, backupBytes = 0 } = storage ?? {}
    if (!storage) missing++
    history += historyBytes
    backups += backupBytes
    const total = historyBytes + backupBytes
    const row = { id, name, gameId, storage, game: group.name, color: group.color, total }
    group.total += total
    if (total) group.rows.push(row)
    return row
  })
  const groups = [...byGame.values()].filter((g) => g.total).sort((a, b) => b.total - a.total)
  for (const group of groups) group.rows.sort((a, b) => b.total - a.total)
  return {
    rows,
    groups,
    history,
    backups,
    total: history + backups,
    missing,
    gameCount: byGame.has('custom') ? null : byGame.size,
  }
}

const byName = new Intl.Collator(undefined, { numeric: true })

export function rankSaves(rows: Row[], sort: StorageSort, ascending: boolean): Row[] {
  const direction = ascending ? 1 : -1
  return [...rows].sort((a, b) => {
    const name = byName.compare(a.name, b.name)
    if (sort === 'name') return direction * name
    // An unmeasured save is not a zero-byte save. Keep it last in either direction.
    if (!a.storage || !b.storage) return Number(!a.storage) - Number(!b.storage) || name
    const delta =
      sort === 'history'
        ? a.storage.historyBytes - b.storage.historyBytes
        : sort === 'backups'
          ? a.storage.backupBytes - b.storage.backupBytes
          : a.total - b.total
    return direction * delta || name
  })
}

interface Rect {
  x: number
  y: number
  width: number
  height: number
}

// Split near half the weight, favoring wider rectangles for the save labels.
function partition<T extends { total: number }>(
  items: T[],
  rect: Rect,
  aspect: number,
  place: (item: T, box: Rect) => void,
): void {
  if (items.length === 1) return place(items[0], rect)
  const total = items.reduce((sum, item) => sum + item.total, 0)
  let count = 1
  let left = items[0].total
  while (count < items.length - 1 && left + items[count].total / 2 <= total / 2) {
    left += items[count++].total
  }
  const { x, y, width, height } = rect
  if (width >= height * aspect) {
    const cut = width * (left / total)
    partition(items.slice(0, count), { ...rect, width: cut }, aspect, place)
    partition(items.slice(count), { ...rect, x: x + cut, width: width - cut }, aspect, place)
  } else {
    const cut = height * (left / total)
    partition(items.slice(0, count), { ...rect, height: cut }, aspect, place)
    partition(items.slice(count), { ...rect, y: y + cut, height: height - cut }, aspect, place)
  }
}

export function storageTiles(groups: Group[], width: number, height: number) {
  const tiles: (Rect & { row: Row; tint: number })[] = []
  if (!groups.length || !width || !height) return tiles
  partition(groups, { x: 0, y: 0, width, height }, 1, (group, rect) => {
    let index = 0
    partition(group.rows, rect, 2, (row, box) => {
      tiles.push({ ...box, row, tint: (index++ % 4) * 12 })
    })
  })
  return tiles
}
