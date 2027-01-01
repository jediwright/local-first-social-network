/**
 * src/lib/relay.js — WebSocket client
 * local-first-social-network
 *
 * Connection management, reconnection on drop, handshake state machine.
 * Gracefully degrades when relay is offline — all local features continue.
 *
 * Handshake state machine:
 *   idle → connecting → registered → pending_accept → established
 *
 * Connecting and sharing are separate (S4-1a). An accept links two people and
 * sends nothing. Each side then sends its own messages once its own user has
 * chosen to share, whether or not the other has.
 *
 * Message routing:
 *   Relay messages (REGISTER, CONNECTION_REQUEST, etc.) → handled here
 *   Sync messages (CRDT_SYNC_OFFER, CRDT_UPDATE) → handled
 *   here; what they may contain is decided in threadSync.js
 */

import {
  profileMap, doc, addContact, addPendingContact, dropPendingContact, canCross, isBlocked,
} from '../store/ydoc';
import {
  SYNC_VERSION,
  BATCH_SIZE,
  bareHandle,
  exactHandle,
  maySend,
  mayReceive,
  heldFrom,
  outgoing,
  receive,
} from './threadSync';

// ─── Config ──────────────────────────────────────────────────────────────────

const RELAY_URL = import.meta.env.VITE_RELAY_URL || 'wss://local-first-social-relay.fly.dev';
const RECONNECT_DELAY_MS = 2000;
const RECONNECT_MAX_DELAY_MS = 30000;
const RECONNECT_BACKOFF_FACTOR = 1.5;
const PING_INTERVAL_MS = 25000; // keepalive
const REQUEST_WAIT_MS = 60000; // how long this user's own request waits for an answer
// How long an incoming request can be answered. Shorter than the wait above, so
// an answer sent at the last moment still arrives while the other person waits.
const ANSWER_WITHIN_MS = 55000;
const OFFER_WAIT_MS = 1000; // how long to wait to hear what the peer already holds

// ─── State ───────────────────────────────────────────────────────────────────

/** @type {'idle'|'connecting'|'registered'|'pending_accept'|'established'} */
let connectionState = 'idle';

/** @type {WebSocket|null} */
let socket = null;

/** @type {number|null} */
let reconnectTimer = null;
let pingTimer = null;
let reconnectDelay = RECONNECT_DELAY_MS;

/**
 * People connected to this client on this relay connection: bare handle → link.
 * Someone is added only when this user accepts their request, or when they
 * accept this user's. Cleared when the socket closes. A sync message from
 * anyone else is dropped. The sender's handle is the one the relay attaches;
 * these checks are only as strong as that relay.
 *
 *   sent    — ids of messages the peer holds or has been sent
 *   heard   — the peer has said what it holds; listened to once per link
 *   sharing — this user's messages are being sent to the peer
 *   caughtUp — everything written before sharing began has been sent
 *   timer   — set while waiting to hear what the peer holds
 *
 * @type {Map<string, { sent: Set<string>, heard: boolean, sharing: boolean, caughtUp: boolean, timer: any }>}
 */
const links = new Map();

/**
 * Pending outbound connection requests awaiting accept/reject.
 * @type {Map<string, { toHandle: string, resolve: Function, reject: Function }>}
 */
const pendingRequests = new Map();

/**
 * Incoming requests that can still be answered: requestKey() → deadline. Once
 * one is closed, accepting it would show a connection on this side only.
 * @type {Map<string, { until: number, timer: any }>}
 */
const openRequests = new Map();

/**
 * Event listeners registered by UI components.
 * @type {Map<string, Set<Function>>}
 */
const listeners = new Map();

// ─── Public API ──────────────────────────────────────────────────────────────

/**
 * Connect to the relay. Safe to call multiple times — idempotent.
 */
export function connect() {
  if (socket && (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING)) {
    return;
  }
  openSocket();
}

/**
 * Disconnect from the relay and stop reconnection attempts.
 */
export function disconnect() {
  clearReconnectTimer();
  clearPingTimer();
  if (socket) {
    socket.close();
    socket = null;
  }
  setState('idle');
}

/**
 * Send a connection request to another handle.
 * Returns a Promise that resolves with { accepted: true } or { accepted: false }.
 *
 * @param {string} toHandle
 * @returns {Promise<{ accepted: boolean, byHandle?: string }>}
 */
export function sendConnectionRequest(toHandle) {
  return new Promise((resolve, reject) => {
    if (!isRelayConnected()) {
      reject(new Error('Relay not connected — cannot send connection request'));
      return;
    }

    const requestId = generateRequestId();
    const rawHandle = getMyHandle();
    const myHandle = rawHandle && !rawHandle.startsWith("@") ? `@${rawHandle}` : rawHandle;

    if (!myHandle) {
      reject(new Error('No registered handle — complete onboarding first'));
      return;
    }

    const peer = bareHandle(toHandle);
    if (!exactHandle(`@${peer}`) || peer === bareHandle(myHandle)) {
      reject(new Error('That is not a handle you can connect with'));
      return;
    }

    if (isBlocked(peer)) {
      reject(new Error(`You blocked @${peer}. To connect, unblock them in Contacts first`));
      return;
    }

    // The entry is written before anything is sent, and the gate reads it.
    addPendingContact(peer);
    const gate = canCross(peer, 'connection-request');
    if (!gate.ok) {
      reject(new Error(`Request not sent: ${gate.reason}`));
      return;
    }
    pendingRequests.set(requestId, { toHandle, resolve, reject });

    sendMessage({
      type: 'CONNECTION_REQUEST',
      fromHandle: myHandle,
      toHandle: toHandle.toLowerCase().trim(),
      requestId,
    });

    // Timeout after 60s if no response
    setTimeout(() => {
      if (pendingRequests.has(requestId)) {
        endRequest(requestId);
        reject(new Error(`Connection request to ${toHandle} timed out`));
      }
    }, REQUEST_WAIT_MS);
  });
}

/** Close a request that was not accepted, and forget its entry unless another request needs it. */
function endRequest(requestId) {
  const req = pendingRequests.get(requestId);
  if (!req) return;
  pendingRequests.delete(requestId);
  const peer = bareHandle(req.toHandle);
  if (![...pendingRequests.values()].some((r) => bareHandle(r.toHandle) === peer)) dropPendingContact(peer);
}

const requestKey = (requestId, peer) => JSON.stringify([requestId, peer]);

/** Close an incoming request. Returns whether it could still be answered. */
function closeRequest(requestId, peer) {
  const key = requestKey(requestId, peer);
  const open = openRequests.get(key);
  if (!open) return false;
  clearTimeout(open.timer);
  openRequests.delete(key);
  emit('connection_request_closed', { requestId, fromHandle: `@${peer}` });
  // Timers stop while the device sleeps, so the clock is checked as well.
  return Date.now() < open.until;
}

/**
 * Accept an incoming connection request. This connects the two people. It
 * sends no messages unless this user already chose to share with them.
 * @param {string} requestId
 * @param {string} fromHandle
 * @returns {boolean} false if nothing was done, because the request has closed
 */
export function acceptConnectionRequest(requestId, fromHandle) {
  const raw = getMyHandle();
  const myHandle = raw && !raw.startsWith("@") ? `@${raw}` : raw;
  if (!myHandle) return false;

  const peer = exactHandle(fromHandle);
  if (!peer || isBlocked(peer) || !isRelayConnected() || !closeRequest(requestId, peer)) return false;
  addContact(peer);

  sendMessage({
    type: 'CONNECTION_ACCEPT',
    requestId,
    fromHandle: fromHandle.toLowerCase().trim(),
    toHandle: myHandle,
  });
  // After the accept: the relay forwards nothing between the two until it has it.
  link(peer);
  return true;
}

/**
 * Reject an incoming connection request. The other person is told, unless this
 * user has blocked them (S4-8).
 * @param {string} requestId
 * @param {string} fromHandle the handle as it arrived, with its @; the relay knows no other form
 * @returns {boolean} false if nothing was sent, because the request has closed
 */
export function rejectConnectionRequest(requestId, fromHandle) {
  const raw = getMyHandle();
  const myHandle = raw && !raw.startsWith("@") ? `@${raw}` : raw;
  if (!myHandle) return false;

  const peer = exactHandle(fromHandle);
  if (!peer || isBlocked(peer) || !isRelayConnected() || !closeRequest(requestId, peer)) return false;

  sendMessage({
    type: 'CONNECTION_REJECT',
    requestId,
    fromHandle: `@${peer}`,
    toHandle: myHandle,
  });
  return true;
}

/**
 * Subscribe to interest channels for presence discovery.
 * @param {string[]} channelIds
 */
export function joinChannels(channelIds) {
  if (!isRelayConnected()) return;
  sendMessage({ type: 'CHANNEL_JOIN', channelIds });
}

/**
 * Unsubscribe from interest channels.
 * @param {string[]} channelIds
 */
export function leaveChannels(channelIds) {
  if (!isRelayConnected()) return;
  sendMessage({ type: 'CHANNEL_LEAVE', channelIds });
}

/**
 * Register an event listener.
 * Events: 'state_change', 'connection_request', 'connection_request_closed',
 *         'connection_accepted',
 *         'connection_rejected', 'channel_presence', 'handle_registered',
 *         'handle_taken', 'live_change', 'error'
 *
 * @param {string} event
 * @param {Function} handler
 * @returns {Function} unsubscribe function
 */
export function on(event, handler) {
  if (!listeners.has(event)) {
    listeners.set(event, new Set());
  }
  listeners.get(event).add(handler);
  return () => listeners.get(event)?.delete(handler);
}

/**
 * Current relay connection state.
 * @returns {'idle'|'connecting'|'registered'|'pending_accept'|'established'}
 */
export function getConnectionState() {
  return connectionState;
}

/**
 * True while this user's messages are going to the given handle as they are written.
 * @param {string} handle
 */
export function isLiveWith(handle) {
  return links.get(bareHandle(handle))?.sharing === true;
}

/**
 * True if the relay WebSocket is open and handle is registered.
 */
export function isRelayConnected() {
  return socket?.readyState === WebSocket.OPEN && connectionState !== 'idle' && connectionState !== 'connecting';
}

// ─── Socket lifecycle ─────────────────────────────────────────────────────────

function openSocket() {
  setState('connecting');
  console.log(`[relay-client] connecting to ${RELAY_URL}`);

  try {
    socket = new WebSocket(RELAY_URL);
  } catch (err) {
    console.warn('[relay-client] WebSocket construction failed:', err.message);
    scheduleReconnect();
    return;
  }

  socket.onopen = () => {
    console.log('[relay-client] connected');
    reconnectDelay = RECONNECT_DELAY_MS; // reset backoff on successful connect
    startPingTimer();
    registerHandle();
  };

  socket.onmessage = (event) => {
    let msg;
    try {
      msg = JSON.parse(event.data);
    } catch {
      console.warn('[relay-client] received non-JSON message');
      return;
    }
    handleMessage(msg);
  };

  socket.onclose = (event) => {
    console.log(`[relay-client] disconnected (code: ${event.code})`);
    clearPingTimer();
    // The relay forgets a connection when it drops; so does this client.
    unlinkAll();
    // A request sent on this connection cannot be answered on another one.
    for (const [requestId, req] of [...pendingRequests]) {
      endRequest(requestId);
      req.reject(new Error('Relay connection closed before the request was answered'));
    }
    // Nor can one that arrived on it: the relay has forgotten it.
    for (const key of [...openRequests.keys()]) closeRequest(...JSON.parse(key));
    setState('idle');
    scheduleReconnect();
  };

  socket.onerror = (err) => {
    // onerror is always followed by onclose — let onclose handle reconnect
    console.warn('[relay-client] WebSocket error');
    emit('error', { message: 'Relay connection error' });
  };
}

function registerHandle() {
  const handle = getMyHandle();
  if (!handle) {
    console.warn('[relay-client] no handle in profile — skipping registration');
    return;
  }
  const prefixed = handle.startsWith('@') ? handle : `@${handle}`;
    sendMessage({ type: 'REGISTER_HANDLE', handle: prefixed });
}

// ─── Message handler ──────────────────────────────────────────────────────────

function handleMessage(msg) {
  switch (msg.type) {
    case 'CRDT_SYNC_OFFER':
    case 'CRDT_SYNC_ANSWER':
    case 'CRDT_UPDATE':
      handleSyncMessage(msg);
      break;

    case 'HANDLE_REGISTERED':
      setState('registered');
      emit('handle_registered', { handle: msg.handle });
      console.log(`[relay-client] handle registered: ${msg.handle}`);
      // Subscribe to channels from profile
      syncChannelSubscriptions();
      break;

    case 'HANDLE_TAKEN':
      emit('handle_taken', { handle: msg.handle });
      console.warn(`[relay-client] handle taken: ${msg.handle} — retrying in 3s`);
      setTimeout(() => {
        if (socket?.readyState === WebSocket.OPEN) {
          const identity = profileMap?.get('identity');
          const h = identity?.handle;
          if (h) {
            const normalized = (h.startsWith('@') ? h : `@${h}`).toLowerCase();
            socket.send(JSON.stringify({ type: 'REGISTER_HANDLE', handle: normalized }));
            console.log(`[relay-client] retrying handle registration: ${normalized}`);
          }
        }
      }, 3000);
      break;

    case 'CONNECTION_REQUEST_ROUTED':
      // Our outbound request was successfully routed — waiting for accept/reject
      setState('pending_accept');
      console.log(`[relay-client] connection request routed (id: ${msg.requestId})`);
      break;

    case 'CONNECTION_REQUEST_FAILED':
      settleState();
      const pending = pendingRequests.get(msg.requestId);
      if (pending) {
        endRequest(msg.requestId);
        pending.reject(new Error(`${msg.reason}: ${msg.toHandle} not found on relay`));
      }
      break;

    case 'CONNECTION_REQUEST_INCOMING':
      // Someone wants to connect to us — surface to UI. Handles must be in exact form.
      if (!exactHandle(msg.fromHandle)) {
        console.warn('[relay-client] ignored a connection request with a malformed handle');
        break;
      }
      // Nothing is sent back: to the other person it looks like a request
      // nobody answered (S4-8).
      if (isBlocked(exactHandle(msg.fromHandle))) {
        console.log('[relay-client] ignored a connection request from a blocked handle');
        break;
      }
      const asker = exactHandle(msg.fromHandle);
      closeRequest(msg.requestId, asker);
      openRequests.set(requestKey(msg.requestId, asker), {
        until: Date.now() + ANSWER_WITHIN_MS,
        timer: setTimeout(() => closeRequest(msg.requestId, asker), ANSWER_WITHIN_MS),
      });
      emit('connection_request', {
        requestId: msg.requestId,
        fromHandle: msg.fromHandle,
      });
      console.log(`[relay-client] incoming connection request from ${msg.fromHandle}`);
      break;

    case 'CONNECTION_ACCEPTED': {
      // An accept counts only as the answer to a request this client sent,
      // from the handle that request was addressed to.
      const req = pendingRequests.get(msg.requestId);
      const peerKey = exactHandle(msg.byHandle);
      if (!req || !peerKey || bareHandle(req.toHandle) !== peerKey) {
        console.warn('[relay-client] ignored a connection accept that matches no pending request');
        break;
      }
      pendingRequests.delete(msg.requestId);
      // An accept completes this user's own request. If they have removed the
      // entry since, there is nothing to complete.
      if (!canCross(peerKey, 'connection-request').ok) {
        settleState();
        req.reject(new Error(`You removed @${peerKey} before they answered`));
        break;
      }
      addContact(peerKey);
      settleState();
      // The relay says whether it will forward anything between the two.
      if (msg.syncSignal) link(peerKey);
      req.resolve({ accepted: true, byHandle: msg.byHandle });
      emit('connection_accepted', { requestId: msg.requestId, byHandle: msg.byHandle });
      break;
    }

    case 'CONNECTION_REJECTED': {
      // As with an accept: only the answer to a request this client sent.
      const req = pendingRequests.get(msg.requestId);
      const rejectedBy = exactHandle(msg.byHandle);
      if (!req || !rejectedBy || bareHandle(req.toHandle) !== rejectedBy) {
        console.warn('[relay-client] ignored a connection reject that matches no pending request');
        break;
      }
      settleState();
      endRequest(msg.requestId);
      req.resolve({ accepted: false, byHandle: msg.byHandle });
      emit('connection_rejected', { requestId: msg.requestId, byHandle: msg.byHandle });
      break;
    }

    case 'CHANNEL_PRESENCE':
      emit('channel_presence', {
        channelId: msg.channelId,
        memberCount: msg.memberCount,
      });
      break;

    case 'ERROR':
      console.warn(`[relay-client] relay error: [${msg.code}] ${msg.message}`);
      // The relay refuses a sync message when the peer it is addressed to is
      // no longer connected to this client, and names that peer. Stop treating
      // them as live; if no peer is named, stop treating anyone as live.
      if (msg.code === 'NOT_CONNECTED') {
        const gone = exactHandle(msg.toHandle);
        if (gone) unlink(gone);
        else unlinkAll();
      }
      emit('error', { code: msg.code, message: msg.message });
      break;

      case 'PONG': break; // keepalive response

    default:
      console.warn(`[relay-client] unhandled message type: ${msg.type}`);
  }
}

// ─── Thread exchange ─────────────────────────────────────────────────────────

/** Every sync message goes out through here, and none goes without this user's grant. */
function sendSync(type, peer, body) {
  if (!maySend(peer)) return;
  sendMessage({ type, toHandle: `@${peer}`, v: SYNC_VERSION, ...body });
}

/** Start from nothing with a peer who has just been connected. */
function link(peer) {
  unlink(peer);
  if (links.size === 0) doc.on('update', onLocalChange);
  links.set(peer, { sent: new Set(), heard: false, sharing: false, caughtUp: false, timer: null });
  refresh(peer);
}

/** Forget one peer. The relay connection itself stays up. */
function unlink(peer) {
  if (!links.has(peer)) return;
  stopSharing(peer);
  links.delete(peer);
  if (links.size === 0) doc.off('update', onLocalChange);
}

function unlinkAll() {
  for (const peer of [...links.keys()]) unlink(peer);
}

/**
 * Runs after every local change to the document. The change itself is never
 * sent: each linked peer's trust entry and shared thread are read again. This
 * is how choosing to share, stopping, and removing a contact take effect.
 */
function onLocalChange(_update, origin) {
  if (origin === 'relay') return;
  for (const peer of [...links.keys()]) refresh(peer);
}

/** Bring one link in step with this user's own trust entry and thread. */
function refresh(peer) {
  if (!mayReceive(peer)) unlink(peer);
  else if (!maySend(peer)) stopSharing(peer);
  else if (!links.get(peer).sharing) startSharing(peer);
  else sendNewMessages(peer);
}

function startSharing(peer) {
  const l = links.get(peer);
  l.sharing = true;
  sendSync('CRDT_SYNC_OFFER', peer, { have: heldFrom(peer) });
  // A peer who also shares says what it holds, so nothing is sent twice. One
  // who does not share says nothing, so don't wait long.
  if (!l.heard) l.timer = setTimeout(() => { l.timer = null; sendNewMessages(peer); }, OFFER_WAIT_MS);
  settleState();
  emit('live_change', { handle: peer });
  sendNewMessages(peer);
}

function stopSharing(peer) {
  const l = links.get(peer);
  if (!l.sharing) return;
  clearTimeout(l.timer);
  l.timer = null;
  l.sharing = false;
  settleState();
  emit('live_change', { handle: peer });
}

/** Send the peer whatever this user wrote in the shared thread and has not sent yet. */
function sendNewMessages(peer) {
  const l = links.get(peer);
  if (!l?.sharing || l.timer) return;
  const fresh = outgoing(peer, l.sent);
  for (let i = 0; i < fresh.length; i += BATCH_SIZE) {
    const messages = fresh.slice(i, i + BATCH_SIZE);
    sendSync('CRDT_UPDATE', peer, { messages });
    messages.forEach((m) => l.sent.add(m.messageId));
  }
  if (!l.caughtUp) {
    l.caughtUp = true;
    sendMessage({ type: 'SYNC_COMPLETE', withHandle: `@${peer}` });
  }
}

/** The state to rest in once a request is over or sharing starts or stops. */
function settleState() {
  if (connectionState === 'idle' || connectionState === 'connecting') return;
  setState([...links.values()].some((l) => l.sharing) ? 'established' : 'registered');
}

/**
 * From a linked peer only. An offer means the peer shares with this user and
 * lists this user's messages it already holds; it never starts this user's
 * sharing and is not answered. An update carries the peer's messages.
 */
function handleSyncMessage(msg) {
  const from = exactHandle(msg.fromHandle);
  const l = links.get(from);
  if (!from || !l) {
    console.warn('[relay-client] dropped a sync message from a handle it was not expected from');
    return;
  }
  if (msg.v !== SYNC_VERSION) {
    console.warn('[relay-client] dropped a sync message in another format');
    return;
  }

  if (msg.type === 'CRDT_UPDATE') {
    receive(from, msg.messages);
  } else if (msg.type === 'CRDT_SYNC_OFFER' && !l.heard && Array.isArray(msg.have)) {
    l.heard = true;
    msg.have.forEach((id) => { if (typeof id === 'string') l.sent.add(id); });
    clearTimeout(l.timer);
    l.timer = null;
    sendNewMessages(from);
  }
}

// ─── Utilities ────────────────────────────────────────────────────────────────

function sendMessage(data) {
  if (socket?.readyState === WebSocket.OPEN) {
    socket.send(JSON.stringify(data));
  } else {
    console.warn('[relay-client] attempted send while disconnected — message dropped:', data.type);
  }
}

function setState(newState) {
  if (connectionState === newState) return;
  const prev = connectionState;
  connectionState = newState;
  emit('state_change', { state: newState, prev });
}

function emit(event, data) {
  listeners.get(event)?.forEach((fn) => {
    try {
      fn(data);
    } catch (err) {
      console.error(`[relay-client] listener error on '${event}':`, err);
    }
  });
}

function getMyHandle() {
  const identity = profileMap?.get('identity');
  return identity?.handle || null;
}

function syncChannelSubscriptions() {
  const memberships = profileMap?.get('channel_memberships');
  if (!memberships || memberships.length === 0) return;
  const channelIds = memberships.map((m) => m.channelId).filter(Boolean);
  if (channelIds.length > 0) {
    joinChannels(channelIds);
  }
}

function scheduleReconnect() {
  clearReconnectTimer();
  // Don't reconnect if navigator.onLine is false — wait for 'online' event instead
  if (!navigator.onLine) {
    window.addEventListener('online', onNetworkOnline, { once: true });
    return;
  }
  console.log(`[relay-client] reconnecting in ${Math.round(reconnectDelay / 1000)}s`);
  reconnectTimer = setTimeout(() => {
    reconnectDelay = Math.min(reconnectDelay * RECONNECT_BACKOFF_FACTOR, RECONNECT_MAX_DELAY_MS);
    openSocket();
  }, reconnectDelay);
}

function onNetworkOnline() {
  console.log('[relay-client] network restored — attempting relay reconnect');
  reconnectDelay = RECONNECT_DELAY_MS;
  openSocket();
}

function clearReconnectTimer() {
  if (reconnectTimer !== null) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
}

function startPingTimer() {
  clearPingTimer();
  pingTimer = setInterval(() => {
    if (socket?.readyState === WebSocket.OPEN) {
      socket.send(JSON.stringify({ type: 'PING' }));
    }
  }, PING_INTERVAL_MS);
}

function clearPingTimer() {
  if (pingTimer !== null) {
    clearInterval(pingTimer);
    pingTimer = null;
  }
}

function generateRequestId() {
  return `req_${Date.now()}_${Math.random().toString(36).slice(2, 9)}`;
}
