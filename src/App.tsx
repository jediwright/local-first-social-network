/**
 * App.tsx — Local-First Social shell
 *
 * Routing logic:
 *   - Wait for IndexedDB persistence to load
 *   - If no identity → show ProfileSetup (onboarding)
 *   - If identity exists → show main app shell
 *
 * Phase 1: Main app shell shows ProfileView + placeholder nav for
 * Pings / Threads / Channels / Contacts (built in Phase 2+).
 */

import { useState, useEffect, useRef } from 'react'
import { useDocumentReady, useIdentity, useProfileComplete, usePreferences, useTrustGraph, useBlocked } from './hooks/useYjs'
import { ProfileSetup } from './components/Profile/ProfileSetup'
import { ProfileView } from './components/Profile/ProfileView'
import { PingsView } from './components/PingFeed/PingsView'
import { ChannelList } from './components/Channels/ChannelList'
import { ThreadsView } from './components/Threads/ThreadsView'
import OfflineBanner from './components/shared/OfflineBanner'
import { connect as relayConnect, on } from './lib/relay'
import OnlineStatus from './components/shared/OnlineStatus'
import ConnectionRequest from './components/Connection/ConnectionRequest'
import Notice from './components/shared/Notice'
import { useInbox } from './hooks/useInbox'
import { canCross } from './store/ydoc'
import { useVisibleArea } from './hooks/useVisibleArea'
import ContactsView from './components/Contacts/ContactsView'

/** What the notice under the top bar is about: a new connection, or new messages. */
type AppNotice = { kind: 'connected' | 'messages', peer: string }

/**
 * Follows this user's sharing choice, and goes if the contact is removed.
 * Its own component because useTrustGraph() must not run until the saved
 * document has loaded: it creates the trust graph if it finds none.
 */
function ConnectedNotice({ peer, onAction, onDismiss }: { peer: string, onAction?: () => void, onDismiss: () => void }) {
  const contacts = useTrustGraph()
  if (contacts.get(peer)?.syncStatus !== 'synced') return null
  const sharing = canCross(peer, 'thread-sync').ok
  return (
    <Notice
      text={`Connected with @${peer}${sharing ? '' : ". You're not sharing"}`}
      actionLabel="Open"
      onAction={onAction}
      onDismiss={onDismiss}
    />
  )
}

type View = 'pings' | 'threads' | 'channels' | 'contacts' | 'profile'

function LoadingScreen() {
  return (
    <div className="min-h-screen bg-gray-950 flex items-center justify-center">
      <div className="text-center space-y-3">
        <div className="text-3xl animate-pulse">◎</div>
        <p className="text-gray-600 text-sm">Loading local data…</p>
      </div>
    </div>
  )
}


const NAV_ITEMS: Array<{ id: View; label: string; icon: string; phase: number }> = [
  { id: 'pings',    label: 'Pings',    icon: '◎', phase: 2 },
  { id: 'channels', label: 'Channels', icon: '#',  phase: 2 },
  { id: 'threads',  label: 'Threads',  icon: '≡',  phase: 3 },
  { id: 'contacts', label: 'Contacts', icon: '⊕',  phase: 4 },
  { id: 'profile',  label: 'Profile',  icon: '○',  phase: 1 },
]

export function App() {
  const { ready } = useDocumentReady()
  const identity = useIdentity()
  const profileComplete = useProfileComplete()
  const [view, setView] = useState<View>('pings')
  const [onboarded, setOnboarded] = useState(false)
  const [selectedChannel, setSelectedChannel] = useState('general')
  const [showConnect, setShowConnect] = useState(false)
  const [incomingRequests, setIncomingRequests] = useState<Array<{requestId: string, fromHandle: string, closed?: boolean}>>([])
  const [notice, setNotice] = useState<AppNotice | null>(null)
  const [viewing, setViewing] = useState<string | null>(null)
  const [listRequests, setListRequests] = useState(0)  // taps on Threads while already there
  const area = useVisibleArea()
  const inbox = useInbox()
  const counted = useRef<Map<string, number> | null>(null)
  const prefs = usePreferences()
  const blocked = useBlocked()
  const [pendingThreadHandle, setPendingThreadHandle] = useState<string | null>(null)
  const [pendingConnectHandle, setPendingConnectHandle] = useState<string | null>(null)

  // Messages that arrived with the connection say more than the connection does
  function announceConnected(handle: string) {
    const peer = handle.replace(/^@/, '').toLowerCase()
    // Any other request from them has nothing left to ask
    setIncomingRequests(prev => prev.filter(r => r.fromHandle !== `@${peer}`))
    setNotice(prev => prev?.kind === 'messages' && prev.peer === peer ? prev : { kind: 'connected', peer })
  }

  function openThread(peer: string) {
    setNotice(null)
    setPendingThreadHandle(peer)
    setView('threads')
  }

  // Say so when messages arrive in a thread that is not on screen. What was
  // already saved when the app opened only shows as a number.
  useEffect(() => {
    if (!ready) return
    const before = counted.current
    counted.current = new Map(inbox.map(t => [t.peer, t.received]))
    if (!before) return
    const grown = inbox.find(t => t.peer !== viewing && t.unread > 0 && t.received > (before.get(t.peer) ?? 0))
    if (grown) setNotice({ kind: 'messages', peer: grown.peer })
  }, [ready, inbox, viewing])

  // Opening the thread answers the notice about it
  useEffect(() => {
    setNotice(prev => prev && prev.peer === viewing ? null : prev)
  }, [viewing])

  // Blocking someone also clears what they already have on screen
  useEffect(() => {
    setIncomingRequests(prev => prev.filter(r => !blocked.has(r.fromHandle.replace(/^@/, ''))))
    setNotice(prev => prev && blocked.has(prev.peer) ? null : prev)
  }, [blocked])

  const unreadTotal = inbox.reduce((n, t) => n + t.unread, 0)
  const noticeUnread = inbox.find(t => t.peer === notice?.peer)?.unread ?? 0

  // Connect to relay once profile is ready
  useEffect(() => {
    if (ready && profileComplete) {
      relayConnect()
    }
  }, [ready, profileComplete])

  // Always-on incoming connection request listener
  useEffect(() => {
    const unsubRequest = on('connection_request', (data: {requestId: string, fromHandle: string}) => {
      const guardianHandle = (prefs as {guardianHandle?: string} | null)?.guardianHandle
      if (guardianHandle) {
        // Guardian mode — forward request to guardian, don't open modal
        console.log(`[app] guardian mode: connection request from ${data.fromHandle} forwarded to guardian @${guardianHandle}`)
        // Phase 5: relay forwarding stubbed — full GUARDIAN_REQUEST protocol is post-MVP
        return
      }
      setIncomingRequests(prev => {
        if (prev.some(r => r.requestId === data.requestId)) return prev
        setShowConnect(true)
        // A new request replaces an expired one from the same person
        return [...prev.filter(r => !(r.closed && r.fromHandle === data.fromHandle)), data]
      })
    })
    const unsubClosed = on('connection_request_closed', (data: {requestId: string, fromHandle: string}) => {
      setIncomingRequests(prev => prev.map(r => r.requestId === data.requestId && r.fromHandle === data.fromHandle ? { ...r, closed: true } : r))
    })
    
    // Always-on connection accepted listener — show toast on initiator side
    const unsubAccepted = on('connection_accepted', (data: {byHandle: string}) => {
      if (data.byHandle) {
        setShowConnect(false)
        setTimeout(() => announceConnected(data.byHandle), 400)
      }
    })
    return () => { unsubRequest(); unsubClosed(); unsubAccepted() }
  }, [])
  useEffect(() => {
    const hash = window.location.hash
    const match = hash.match(/^#\/connect\/(@[\w-]+)$/)
    if (match) {
      setPendingConnectHandle(match[1])
      window.location.hash = ''
    }
  }, [])
  useEffect(() => {
    if ((onboarded || profileComplete) && pendingConnectHandle) {
      setShowConnect(true)
    }
  }, [onboarded, profileComplete, pendingConnectHandle])

  // Wait for IndexedDB to hydrate
  if (!ready) return <LoadingScreen />

  // Show onboarding if no profile exists and not mid-onboarding
  if (!profileComplete && !onboarded) {
    return <ProfileSetup onComplete={() => setOnboarded(true)} />
  }

  return (
    <div
      className="fixed inset-x-0 top-0 h-screen bg-gray-950 flex flex-col overflow-hidden"
      style={area ? { top: area.top, height: area.height } : undefined}
    >
      <OfflineBanner />

      {/* Top bar */}
      <header className="border-b border-gray-800 px-4 py-3 flex items-center justify-between">
        <div className="flex items-center gap-2">
          <span className="text-indigo-400 text-lg">◎</span>
          <span className="text-white font-semibold text-sm tracking-tight">Local-First Social</span>
        </div>
        {identity && (
          <div className="flex items-center gap-3">
            <OnlineStatus showLabel={false} />
            <button
              onClick={() => setShowConnect(v => !v)}
              className="text-xs text-indigo-400 border border-indigo-800 rounded-lg px-2 py-1 hover:bg-indigo-950 transition"
            >⊕ Connect</button>
            <div
              className="w-7 h-7 rounded-full flex items-center justify-center text-white text-xs font-bold cursor-pointer"
              style={{ backgroundColor: identity.avatarColor }}
              onClick={() => setView('profile')}
              title={`@${identity.handle}`}
            >
              {identity.displayName.charAt(0).toUpperCase()}
            </div>
          </div>
        )}
      </header>

      {notice?.kind === 'connected' && (
        <ConnectedNotice
          peer={notice.peer}
          onAction={notice.peer === viewing ? undefined : () => openThread(notice.peer)}
          onDismiss={() => setNotice(null)}
        />
      )}
      {notice?.kind === 'messages' && (
        <Notice
          text={noticeUnread > 1 ? `${noticeUnread} new messages from @${notice.peer}` : `New message from @${notice.peer}`}
          actionLabel="Open"
          onAction={notice.peer === viewing ? undefined : () => openThread(notice.peer)}
          onDismiss={() => setNotice(null)}
        />
      )}

      {/* Connect modal */}
      {showConnect && (
        <div className="absolute top-14 right-4 z-50 w-80">
          <ConnectionRequest onConnected={(handle) => { setShowConnect(false); setTimeout(() => announceConnected(handle), 400) }} incomingRequests={incomingRequests} onDismissRequest={(id: string) => setIncomingRequests(prev => prev.filter(r => r.requestId !== id))} initialHandle={pendingConnectHandle ?? undefined} />
      </div>
      )}

      {/* Main content */}
      <main className="flex-1 overflow-y-auto">
        {view === 'pings'    && <PingsView />}
        {view === 'channels' && (
          <div className="h-full">
            <ChannelList
              selectedChannelId={selectedChannel}
              onSelectChannel={id => { setSelectedChannel(id); setView('pings') }}
            />
          </div>
        )}
        {view === 'threads'  && <ThreadsView openHandle={pendingThreadHandle || undefined} onThreadOpened={() => setPendingThreadHandle(null)} onViewing={setViewing} listRequests={listRequests} />}
        {view === 'contacts' && <ContactsView onOpenThread={openThread} />}
        {view === 'profile'  && <ProfileView />}
      </main>

      {/* Bottom nav — makes room for the conversation while the on-screen keyboard is up */}
      <nav className={`border-t border-gray-800 shrink-0 ${area?.keyboardOpen ? 'hidden' : 'flex'}`}>
        {NAV_ITEMS.map(({ id, label, icon, phase }) => (
          <button
            key={id}
            onClick={() => {
              if (id === 'threads' && view === 'threads') setListRequests(n => n + 1)
              setView(id)
            }}
            className={`flex-1 flex flex-col items-center gap-1 py-3 text-xs transition ${
              view === id
                ? 'text-indigo-400'
                : phase <= 4
                  ? 'text-gray-500 hover:text-gray-300'
                  : 'text-gray-700 cursor-not-allowed'
            }`}
            disabled={phase > 4}
            title={phase > 3 ? `Phase ${phase}` : label}
          >
            <span className="relative text-base leading-none">
              {icon}
              {id === 'threads' && unreadTotal > 0 && (
                <span aria-label={`${unreadTotal} unread`} className="absolute -top-1 left-full ml-1 min-w-[1rem] h-4 px-1 rounded-full bg-indigo-600 text-white text-[10px] leading-4 text-center">
                  {unreadTotal > 99 ? '99+' : unreadTotal}
                </span>
              )}
            </span>
            <span>{label}</span>
          </button>
        ))}
      </nav>
    </div>
  )
}
