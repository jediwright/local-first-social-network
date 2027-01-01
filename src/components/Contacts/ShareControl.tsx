/**
 * ShareControl.tsx — choose whether a contact gets your messages
 *
 * Being connected and sharing are separate (S4-1a). Someone accepting a
 * request never changes this; only these buttons do. Shown in the conversation
 * and in Trust settings.
 */

import { useIdentity, useThread, useTrustGraph } from '../../hooks/useYjs'
import { canCross, isBlocked, updateContactTier } from '../../store/ydoc'

export default function ShareControl({ contactId }: { contactId: string }) {
  const entry = useTrustGraph().get(contactId)
  const me = useIdentity()?.handle
  const written = useThread(contactId).filter(m => m.senderId === me).length

  const box = 'flex items-center gap-3 px-4 py-2 border-b border-gray-800 flex-shrink-0 text-xs'
  if (entry?.syncStatus !== 'synced') {
    return (
      <div className={`${box} text-gray-400`}>
        {entry
          ? `Waiting for @${contactId} to accept your request. Nothing you write here is being sent to them.`
          : isBlocked(contactId) ? `You blocked @${contactId}. Nothing you write here is sent to them, and their requests don't reach you. You can unblock them in Contacts.`
          : `You're not connected with @${contactId}. Nothing you write here is being sent to them.`}
      </div>
    )
  }

  if (canCross(contactId, 'thread-sync').ok) {
    return (
      <div className={box}>
        <p className="flex-1 min-w-0 text-gray-300">
          @{contactId} gets what you write here. You see their messages only if they share with you too.
        </p>
        <button
          onClick={() => updateContactTier(contactId, 'discoverable')}
          className="flex-shrink-0 rounded-lg border border-gray-700 px-3 py-2 text-gray-300 hover:border-gray-500 transition"
        >
          Stop sharing
        </button>
      </div>
    )
  }

  // Where things stand: stopped by this user, connected before sharing was a choice, or new.
  const now = entry.grantedBy === 'self'
    ? `You stopped sharing with @${contactId}. They keep what they already have, and get nothing new.`
    : entry.tier !== 'discoverable'
      ? `Sharing is now your choice. @${contactId} gets nothing new from you until you share.`
      : `You're not sharing with @${contactId}. They get nothing new from you.`
  const already = written === 0 ? ''
    : `, including the ${written === 1 ? 'message' : `${written} messages`} you've already written`

  return (
    <div className={`${box} bg-indigo-950`}>
      <div className="flex-1 min-w-0 space-y-1">
        <p className="font-medium text-white">{now}</p>
        <p className="text-indigo-100">
          If you share, they get everything you write here{already}. You can stop at any time, but they keep what they've received.
        </p>
      </div>
      <button
        onClick={() => updateContactTier(contactId, entry.tier === 'close' ? 'close' : 'contact')}
        className="flex-shrink-0 rounded-lg bg-indigo-600 px-4 py-2 font-medium text-white hover:bg-indigo-500 transition"
      >
        Share
      </button>
    </div>
  )
}
