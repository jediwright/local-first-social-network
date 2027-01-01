/**
 * readMarks.ts — how many received messages this browser has shown, per thread
 *
 * A thread only ever gains messages, so a count is enough to tell what is new.
 * Kept in localStorage, outside the Y.js document: marking a message read must
 * not rewrite it, or two open tabs would each save their own copy of it. Losing
 * this only makes read messages look new again. It is never sent to anyone.
 */

import { useSyncExternalStore } from 'react'

const KEY = 'local-first-social-read'

type Marks = Record<string, number>

function load(): Marks {
  try {
    const saved: unknown = JSON.parse(localStorage.getItem(KEY) ?? '{}')
    return saved && typeof saved === 'object' ? { ...(saved as Marks) } : {}
  } catch {
    return {}
  }
}

let marks = load()
const listeners = new Set<() => void>()

function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

// Another tab marked something as read
window.addEventListener('storage', e => {
  if (e.key !== KEY) return
  marks = load()
  listeners.forEach(l => l())
})

/** Record that this many received messages in the thread have been shown. Never lowers the count. */
export function markRead(threadKey: string, received: number): void {
  const latest = load()
  const seen = Math.max(Number(marks[threadKey]) || 0, Number(latest[threadKey]) || 0)
  if (received <= seen) return
  marks = { ...marks, ...latest, [threadKey]: received }
  try { localStorage.setItem(KEY, JSON.stringify(marks)) } catch { /* kept for this visit only */ }
  listeners.forEach(l => l())
}

export function useReadMarks(): Marks {
  return useSyncExternalStore(subscribe, () => marks)
}

/** Received messages in the thread that have not been shown yet. */
export function unreadCount(marks: Marks, threadKey: string, received: number): number {
  return Math.max(0, received - (Number(marks[threadKey]) || 0))
}
