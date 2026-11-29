/** "Ann", "Ann and Bo", "Ann and 2 others": short enough for a tooltip or a dialog. */
export function joinNames(names: string[]): string {
  if (names.length <= 2) return names.join(' and ')
  return `${names[0]} and ${names.length - 1} others`
}

/** A friend’s PC hasn’t reported the latest save while its shared folder is still syncing. */
export function waitingForLatestLine(names: string[]): string {
  return `${joinNames(names)} ${names.length === 1 ? 'hasn’t' : 'haven’t'} confirmed the latest save yet`
}
