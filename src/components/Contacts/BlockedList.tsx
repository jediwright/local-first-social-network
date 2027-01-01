/**
 * BlockedList.tsx — who this user has blocked, and the way to undo it
 *
 * Shown under the contacts, only when someone is blocked (S4-8).
 */

import { useBlocked } from '../../hooks/useYjs'
import { unblockHandle } from '../../store/ydoc'

export default function BlockedList() {
  const blocked = useBlocked()
  if (blocked.size === 0) return null

  return (
    <section className="border-t border-gray-800">
      <div className="px-4 pt-4 pb-2 space-y-1">
        <h3 className="text-xs font-semibold text-gray-400 uppercase tracking-wider">Blocked</h3>
        <p className="text-xs text-gray-400">
          Requests from these handles don't reach you, and the people using them aren't told. Unblocking lets them ask again. It doesn't reconnect you.
        </p>
      </div>
      {[...blocked.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([handle, { blockedAt }]) => (
        <div key={handle} className="flex items-center gap-3 px-4 py-3">
          <div className="flex-1 min-w-0">
            <p className="text-sm font-medium text-gray-100 truncate">@{handle}</p>
            {blockedAt && <p className="text-xs text-gray-500 mt-0.5">Blocked {new Date(blockedAt).toLocaleDateString()}</p>}
          </div>
          <button
            onClick={() => unblockHandle(handle)}
            aria-label={`Unblock @${handle}`}
            className="flex-shrink-0 rounded-lg border border-gray-700 px-3 py-2 text-xs text-gray-300 hover:border-gray-500 transition"
          >
            Unblock
          </button>
        </div>
      ))}
    </section>
  )
}
