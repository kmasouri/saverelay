import { describe, expect, it } from 'vitest'
import { joinNames, waitingForLatestLine } from './names'

describe('names', () => {
  it('lists two names, then counts the rest', () => {
    expect(joinNames(['Ann'])).toBe('Ann')
    expect(joinNames(['Ann', 'Bo'])).toBe('Ann and Bo')
    expect(joinNames(['Ann', 'Bo', 'Cy'])).toBe('Ann and 2 others')
  })
  it('describes one or more friends who may still need the latest save', () => {
    expect(waitingForLatestLine(['Ann'])).toBe('Ann hasn’t confirmed the latest save yet')
    expect(waitingForLatestLine(['Ann', 'Bo', 'Cy'])).toBe(
      'Ann and 2 others haven’t confirmed the latest save yet',
    )
  })
})
