/**
 * HomeScreenTip.tsx — how to keep data on an iPhone or iPad
 *
 * Safari can delete what a site saved after a week without a visit. A site
 * added to the Home Screen is not subject to that, but starts with its own
 * empty storage, so the tip matters most before a profile is made.
 */

const isAppleMobile = /iPhone|iPad|iPod/.test(navigator.userAgent)
  || (/Macintosh/.test(navigator.userAgent) && navigator.maxTouchPoints > 1)

const isOnHomeScreen = (navigator as { standalone?: boolean }).standalone === true
  || window.matchMedia('(display-mode: standalone)').matches

export default function HomeScreenTip({ hasProfile }: { hasProfile: boolean }) {
  if (!isAppleMobile || isOnHomeScreen) return null
  return (
    <div className="bg-gray-900 border border-gray-800 rounded-xl p-4 text-sm text-gray-300 space-y-1">
      <p className="font-medium text-white">Keep your data on this device</p>
      <p>
        Your browser can delete this app’s data if you don’t open it for about a week. To avoid that, tap Share, then
        Add to Home Screen, and use the app from there.
      </p>
      <p className="text-gray-400">
        {hasProfile
          ? 'The Home Screen app starts empty. This profile and its threads stay in the browser and don’t move across.'
          : 'Do this before you create your profile. The Home Screen app keeps its own separate data.'}
      </p>
    </div>
  )
}
