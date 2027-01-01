/**
 * useInbox.ts — this user's threads, with what is new in each
 *
 * Watches every thread, including ones that start after the app has loaded.
 * Threads that do not include this user's handle are left out, as everywhere.
 */

import { useEffect, useMemo, useState } from 'react'
import { threadsMap, isOwnThread, type ThreadMessage } from '../store/ydoc'
import { useIdentity } from './useYjs'
import { useReadMarks, unreadCount } from '../lib/readMarks'

export interface InboxThread {
  key: string
  peer: string
  messages: ThreadMessage[]
  received: number
  unread: number
}

export function useInbox(): InboxThread[] {
  const identity = useIdentity()
  const marks = useReadMarks()
  const [version, setVersion] = useState(0)

  useEffect(() => {
    const changed = () => setVersion(v => v + 1)
    threadsMap.observeDeep(changed)
    changed() // anything that loaded before this ran
    return () => threadsMap.unobserveDeep(changed)
  }, [])

  const me = identity?.handle ?? ''
  const threads = useMemo(() => {
    const own: Omit<InboxThread, 'unread'>[] = []
    threadsMap.forEach((arr, key) => {
      if (!isOwnThread(key)) return
      const messages = arr.toArray()
      const peer = key.split(':').find(h => h !== me) ?? key
      own.push({ key, peer, messages, received: messages.filter(m => m.senderId !== me).length })
    })
    return own
  }, [version, me])

  return useMemo(
    () => threads.map(t => ({ ...t, unread: unreadCount(marks, t.key, t.received) })),
    [threads, marks],
  )
}
