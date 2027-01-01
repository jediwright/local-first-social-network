/**
 * Notice.tsx — one-line notice under the top bar
 *
 * Takes its own space in the layout, so it never covers the message box or a
 * button. With an action it stays until the user acts or dismisses it; without
 * one it goes away by itself.
 */

import { useEffect } from 'react'

interface NoticeProps {
  text: string
  actionLabel?: string
  onAction?: () => void
  onDismiss: () => void
}

export default function Notice({ text, actionLabel, onAction, onDismiss }: NoticeProps) {
  useEffect(() => {
    if (onAction) return
    const t = setTimeout(onDismiss, 5000)
    return () => clearTimeout(t)
  }, [text, !onAction])

  return (
    <div role="status" className="flex items-center gap-3 px-4 py-2 border-b border-indigo-900 bg-indigo-950 text-sm flex-shrink-0">
      <p className="flex-1 min-w-0 truncate text-indigo-100">{text}</p>
      {onAction && (
        <button onClick={onAction} className="text-indigo-300 hover:text-white font-medium transition flex-shrink-0">
          {actionLabel}
        </button>
      )}
      <button onClick={onDismiss} aria-label="Dismiss" className="text-indigo-400 hover:text-white text-lg leading-none flex-shrink-0">
        ×
      </button>
    </div>
  )
}
