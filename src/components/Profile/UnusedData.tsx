/**
 * UnusedData.tsx — offer to delete saved data the app does not use
 *
 * Shows nothing unless this device holds threads without this user's handle,
 * or saved updates that can never be applied. Deleting is always the user's
 * choice and cannot be undone.
 */

import { useState } from 'react'
import { getUnusedData, deleteUnusedData } from '../../store/ydoc'

export default function UnusedData() {
  const [found, setFound] = useState(getUnusedData)
  const [step, setStep] = useState<'idle' | 'confirm' | 'working' | 'failed' | 'done'>('idle')

  async function handleDelete() {
    setStep('working')
    try {
      await deleteUnusedData()
      setFound(getUnusedData())
      setStep('done')
    } catch {
      setStep('failed')
    }
  }

  if (step === 'done') {
    return <p className="bg-gray-900 rounded-xl p-4 text-sm text-gray-300">Deleted from this device.</p>
  }
  if (found.threads === 0 && !found.unreadable) return null

  return (
    <div className="bg-gray-900 rounded-xl p-4 space-y-3">
      <h3 className="text-gray-400 text-xs font-medium uppercase tracking-wider">Unused data</h3>
      <p className="text-sm text-gray-300">
        An earlier version of the app left data on this device that it no longer uses or shows.
      </p>
      {step === 'failed' && <p className="text-sm text-red-400">That didn’t finish. Reload the app and try again.</p>}
      {step === 'confirm' ? (
        <div className="flex gap-2">
          <button onClick={handleDelete} className="flex-1 py-2 rounded bg-red-900 hover:bg-red-800 text-red-200 text-sm">Delete for good</button>
          <button onClick={() => setStep('idle')} className="flex-1 py-2 rounded bg-gray-800 hover:bg-gray-700 text-gray-300 text-sm">Cancel</button>
        </div>
      ) : (
        <button
          onClick={() => setStep('confirm')}
          disabled={step === 'working'}
          className="w-full py-2 rounded bg-gray-800 hover:bg-gray-700 text-gray-300 text-sm disabled:opacity-50"
        >
          {step === 'working' ? 'Deleting…' : 'Delete from this device'}
        </button>
      )}
    </div>
  )
}
