import { describe, expect, it } from 'vitest'
import { capture, files, policy, W } from './core.test-fixtures'
import { buildHistory } from './history'
import {
  currentPolicy,
  heads,
  latestDecisions,
  orderDecisions,
  overruledDecisions,
  resolveAcceptedVersion,
} from './reconcile'
import type { SyncEvent } from './types'

describe('reconcile', () => {
  it('accepts a descendant automatically and ignores an older ancestor', () => {
    const base = capture('a', files({ 'w.a7s': ['a', 1] }))
    const next = capture('b', files({ 'w.a7s': ['b', 2] }), [base.id])
    const res = resolveAcceptedVersion([next, base])
    expect(res.state).toBe('ok')
    expect('accepted' in res && res.accepted.versionIds).toEqual([next.id])
  })
  it('deduplicates identical continuations into one candidate', () => {
    const base = capture('a', files({ 'w.a7s': ['a', 1] }))
    const same = files({ 'w.a7s': ['b', 2] })
    const res = resolveAcceptedVersion([
      base,
      capture('a', same, [base.id]),
      capture('b', same, [base.id]),
      capture('c', same, [base.id]),
    ])
    expect(res.state).toBe('ok')
    expect('accepted' in res && res.accepted.versionIds).toHaveLength(3)
  })
  it('detects competing continuations and asks by default', () => {
    const base = capture('a', files({ 'w.a7s': ['a', 1] }))
    const res = resolveAcceptedVersion([
      base,
      capture('b', files({ 'w.a7s': ['b', 5] }), [base.id]),
      capture('c', files({ 'w.a7s': ['c', 3] }), [base.id]),
    ])
    expect(res.state).toBe('conflict')
  })
  const checked = <E extends SyncEvent>(e: E, clockOffsetMs = 0): E => ({ ...e, clockOffsetMs })
  it('latest-modified uses original mtime and a stable tie-break', () => {
    const base = capture('a', files({ 'w.a7s': ['a', 1] }))
    const b = checked(capture('b', files({ 'w.a7s': ['b', 5] }), [base.id]))
    const c = checked(capture('c', files({ 'w.a7s': ['c', 3] }), [base.id]))
    const res = resolveAcceptedVersion([base, c, b, policy('latest-modified')])
    expect(res.state === 'auto-resolved' && res.accepted.contentId).toBe(b.contentId)

    const t1 = checked(capture('b', files({ 'w.a7s': ['d', 7] }), [base.id]))
    const t2 = checked(capture('c', files({ 'w.a7s': ['e', 7] }), [base.id]))
    const r1 = resolveAcceptedVersion([base, t1, t2, policy('latest-modified')])
    const r2 = resolveAcceptedVersion([policy('latest-modified'), t2, base, t1])
    expect(r1.state === 'auto-resolved' && r1.accepted.contentId).toBe(
      r2.state === 'auto-resolved' && r2.accepted.contentId,
    )
  })
  it('latest-modified corrects each save by its PC clock offset', () => {
    const base = capture('a', files({ 'w.a7s': ['a', 1] }))
    // b's clock ran an hour ahead: its save looks newer but was really made earlier.
    const b = checked(capture('b', files({ 'w.a7s': ['b', 3_600_000 + 5] }), [base.id]), -3_600_000)
    const c = checked(capture('c', files({ 'w.a7s': ['c', 9] }), [base.id]))
    const res = resolveAcceptedVersion([base, b, c, policy('latest-modified')])
    expect(res.state === 'auto-resolved' && res.accepted.contentId).toBe(c.contentId)
  })
  it('latest-modified asks when a save has no checked clock', () => {
    const base = capture('a', files({ 'w.a7s': ['a', 1] }))
    const b = capture('b', files({ 'w.a7s': ['b', 9_999] }), [base.id])
    const c = checked(capture('c', files({ 'w.a7s': ['c', 3] }), [base.id]))
    const res = resolveAcceptedVersion([base, b, c, policy('latest-modified')])
    expect(res.state).toBe('conflict')
    expect(res.state === 'conflict' && res.note).toMatch(/clock/)
  })
  it('a rule change from a PC with a fast clock does not outrank a really later one', () => {
    // Bob's clock is 10 minutes fast: his change says 10:05 but really happened at 9:55.
    const bob = { ...policy('latest-modified'), deviceId: 'b', at: 10_05, clockOffsetMs: -10 } as SyncEvent
    const ann = { ...policy('ask'), at: 10_00, clockOffsetMs: 0 } as SyncEvent
    expect(currentPolicy([ann, bob]).policy).toBe('ask')
    // A change from a PC that couldn't check its clock still counts at face value.
    const unchecked = { ...policy('preferred-device'), at: 10_01 } as SyncEvent
    expect(currentPolicy([ann, bob, unchecked]).policy).toBe('preferred-device')
  })
  it('preserves the last explicit history limit when an older client record omits it', () => {
    const savedLimit = { ...policy('ask'), at: 100, keepVersions: 0 }
    const legacyEdit = { ...policy('latest-modified'), at: 200 }
    expect(currentPolicy([legacyEdit, savedLimit])).toMatchObject({
      policy: 'latest-modified',
      keepVersions: 0,
    })
  })
  it('a restored save keeps its original clock correction for newest-save-wins', () => {
    const base = capture('a', files({ 'w.a7s': ['a', 1] }))
    const old = checked(capture('b', files({ 'w.a7s': ['b', 3_600_000 + 50] }), [base.id]), -3_600_000)
    const restored: SyncEvent = {
      schema: 1,
      id: 'r1',
      worldId: W,
      deviceId: 'a',
      deviceName: 'A',
      at: 99,
      clockOffsetMs: 0,
      kind: 'restore',
      contentId: old.contentId,
      files: old.files,
      parents: [base.id],
      restoredFrom: old.id,
      savedClockOffsetMs: -3_600_000,
    }
    const newer = checked(capture('c', files({ 'w.a7s': ['c', 60] }), [base.id]))
    const res = resolveAcceptedVersion([base, old, restored, newer, policy('latest-modified')])
    expect(res.state === 'auto-resolved' && res.accepted.contentId).toBe(newer.contentId)
  })
  it('a decision stops the rejected branch from reappearing, and the earliest decision wins', () => {
    const base = capture('a', files({ 'w.a7s': ['a', 1] }))
    const b = capture('b', files({ 'w.a7s': ['b', 5] }), [base.id])
    const c = capture('c', files({ 'w.a7s': ['c', 3] }), [base.id])
    const d1: SyncEvent = {
      schema: 1,
      id: 'd1',
      worldId: W,
      deviceId: 'a',
      deviceName: 'A',
      at: 1000,
      kind: 'decision',
      candidates: [b.id, c.id],
      selected: c.id,
      basis: 'user',
    }
    const d2: SyncEvent = { ...d1, id: 'd2', at: 1001, selected: b.id, deviceId: 'b' }
    const res = resolveAcceptedVersion([base, b, c, d2, d1])
    expect(res.state === 'ok' && res.accepted.contentId).toBe(c.contentId)
    // Continuing from the winner keeps resolving cleanly; the loser stays in history.
    const next = capture('c', files({ 'w.a7s': ['f', 9] }), [c.id])
    expect(heads([base, b, c, d1, d2, next]).map((e) => e.id)).toEqual([next.id])
    expect(buildHistory([base, b, c, d1, next]).map((g) => g.contentId)).toContain(b.contentId)
  })
  describe('decisions without clocks', () => {
    const base = capture('a', files({ 'w.a7s': ['a', 1] }))
    const b = capture('b', files({ 'w.a7s': ['b', 5] }), [base.id])
    const c = capture('c', files({ 'w.a7s': ['c', 3] }), [base.id])
    const decide = (
      id: string,
      device: string,
      at: number,
      candidates: string[],
      selected: string,
      seen?: string[],
    ): SyncEvent =>
      ({
        schema: 1,
        id,
        worldId: W,
        deviceId: device,
        deviceName: device.toUpperCase(),
        at,
        kind: 'decision',
        candidates,
        selected,
        basis: 'user',
        seen,
      }) as SyncEvent

    it('settles decisions made without seeing each other by id, whatever the clocks say', () => {
      // 'b' claims to be far earlier, but neither had seen the other: the clock doesn't count.
      const fromA = decide('d-aaa', 'a', 5_000, [b.id, c.id], c.id, [])
      const fromB = decide('d-bbb', 'b', 1, [b.id, c.id], b.id, [])
      const res = resolveAcceptedVersion([base, b, c, fromB, fromA])
      expect(res.state === 'ok' && res.accepted.contentId).toBe(c.contentId)
      expect(overruledDecisions([base, b, c, fromA, fromB]).map((o) => [o.decision.id, o.by.id])).toEqual([
        ['d-bbb', 'd-aaa'],
      ])
    })

    it('a decision made after seeing another comes after it, even with a clock behind', () => {
      // A picks c over b. Later d continues from base too; B, having seen A's choice, picks d over c.
      const fromA = decide('d-zzz', 'a', 5_000, [b.id, c.id], c.id, [])
      const d = capture('b', files({ 'w.a7s': ['d', 9] }), [base.id])
      const fromB = decide('d-aaa', 'b', 1, [c.id, d.id], d.id, ['d-zzz'])
      const res = resolveAcceptedVersion([base, b, c, d, fromA, fromB])
      expect(res.state === 'ok' && res.accepted.contentId).toBe(d.contentId)
      expect(overruledDecisions([base, b, c, d, fromA, fromB])).toEqual([])
      // In clock or id order, B's choice would run first and A's would bring b back.
      expect(orderDecisions([fromB, fromA]).map((e) => e.id)).toEqual(['d-zzz', 'd-aaa'])
    })

    it('older decisions without seen lists keep their clock order, and new ones record the latest', () => {
      const old1 = decide('d-zzz', 'a', 1000, [b.id, c.id], c.id)
      const old2 = decide('d-aaa', 'b', 1001, [b.id, c.id], b.id)
      expect(orderDecisions([old2, old1]).map((e) => e.id)).toEqual(['d-zzz', 'd-aaa'])
      expect(latestDecisions([old1, old2])).toEqual(['d-aaa'])
      const next = decide('d-mmm', 'a', 1, [c.id], c.id, ['d-aaa'])
      expect(latestDecisions([old1, old2, next])).toEqual(['d-mmm'])
    })
  })

  it('preferred device wins genuine conflicts', () => {
    const base = capture('a', files({ 'w.a7s': ['a', 1] }))
    const b = capture('b', files({ 'w.a7s': ['b', 1] }), [base.id])
    const c = capture('c', files({ 'w.a7s': ['c', 9] }), [base.id])
    const res = resolveAcceptedVersion([
      base,
      b,
      c,
      policy('preferred-device', { preferredDeviceId: 'b' } as Partial<SyncEvent>),
    ])
    expect(res.state === 'auto-resolved' && res.accepted.contentId).toBe(b.contentId)
  })
})
