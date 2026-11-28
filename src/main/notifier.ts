// Desktop notifications. Clicking one opens SaveRelay.

import { Notification } from 'electron'

export function createNotifier(icon: string, onClick: () => void): (title: string, body: string) => void {
  return (title, body) => {
    if (!Notification.isSupported()) return
    const notification = new Notification({ title, body, icon })
    notification.on('click', onClick)
    notification.show()
  }
}
