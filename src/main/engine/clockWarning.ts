// Warning people whose PC clock is off, since save times are compared across PCs.

/** A clock further off than this gets a warning. */
const CLOCK_WARNING_THRESHOLD_MS = 2 * 60_000

/** Whether a clock this far off (positive = behind) is worth warning about. */
export function isClockFarOff(offsetMs: number): boolean {
  return Math.abs(offsetMs) > CLOCK_WARNING_THRESHOLD_MS
}

/** "7 minutes ahead", "3 hours behind" for a clock offset (positive = behind). */
export function describeClockOffset(offsetMs: number): string {
  const direction = offsetMs > 0 ? 'behind' : 'ahead'
  const minutes = Math.round(Math.abs(offsetMs) / 60_000)
  if (minutes < 120) return `${minutes} minute${minutes === 1 ? '' : 's'} ${direction}`
  if (minutes < 2 * 24 * 60) return `${Math.round(minutes / 60)} hours ${direction}`
  return `${Math.round(minutes / (24 * 60))} days ${direction}`
}
