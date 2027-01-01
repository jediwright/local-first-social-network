/**
 * src/lib/relay.js — WebSocket client
 * local-first-social-network
 *
 * Connection management, reconnection on drop, handshake state machine.
 * Gracefully degrades when relay is offline — all local features continue.
 *
 * Handshake state machine:
 *   idle → connecting → registered → pending_accept → syncing → established
 *
 * Message routing:
 *   Relay messages (REGISTER, CONNECTION_REQUEST, etc.) → handled here
 *   Sync messages (CRDT_SYNC_OFFER, CRDT_SYNC_ANSWER, CRDT_UPDATE) → handled
 *   here; what they may contain is decided in threadSync.js
 */

import { profileMap, doc, addContact } from '../store/ydoc';
import {
  SYNC_VERSION,
  BATCH_SIZE,
  bareHandle,
  exactHandle,
  mayShareThread,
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

// ─── State ───────────────────────────────────────────────────────────────────

/** @type {'idle'|'connecting'|'registered'|'pending_accept'|'syncing'|'established'} */
let connectionState = 'idle';

/** @type {WebSocket|null} */
let socket = null;

/** @type {number|null} */
let reconnectTimer = null;
let pingTimer = null;
let reconnectDelay = RECONNECT_DELAY_MS;

/**
 * People this client is exchanging a thread with right now: bare handle → ids
 * of messages the peer is known to hold or has been sent on this connection.
 * @type {Map<string, Set<string>>}
 */
const sessions = new Map();

/**
 * Handshake bookkeeping for this relay session. Both are keyed by bare
 * handle and cleared when the socket closes.
 *
 *   acceptedPeers      — requests this user accepted in the UI; a sync offer is
 *                        answered only from one of these, once.
 *   outstandingOffers  — peers this client sent a sync offer to; a sync answer
 *                        is applied only from one of these, once.
 *
 * A sync message from anyone else is dropped. The sender's handle is the one
 * the relay attaches; these checks are only as strong as that relay.
 */
const acceptedPeers = new Set();
const outstandingOffers = new Set();

/**
 * Pending outbound connection requests awaiting accept/reject.
 * @type {Map<string, { toHandle: string, resolve: Function, reject: Function }>}
 */
const pendingRequests = new Map();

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
        pendingRequests.delete(requestId);
        reject(new Error(`Connection request to ${toHandle} timed out`));
      }
    }, 60000);
  });
}

/**
 * Accept an incoming connection request.
 * @param {string} requestId
 * @param {string} fromHandle
 */
export function acceptConnectionRequest(requestId, fromHandle) {
  const raw = getMyHandle();
  const myHandle = raw && !raw.startsWith("@") ? `@${raw}` : raw;
  if (!myHandle) return;

  // Record the accept before the send, so the offer that follows is expected.
  const peer = exactHandle(fromHandle);
  if (!peer) return;
  acceptedPeers.add(peer);

  sendMessage({
    type: 'CONNECTION_ACCEPT',
    requestId,
    fromHandle: fromHandle.toLowerCase().trim(),
    toHandle: myHandle,
  });
}

/**
 * Reject an incoming connection request.
 * @param {string} requestId
 * @param {string} fromHandle
 */
export function rejectConnectionRequest(requestId, fromHandle) {
  const raw = getMyHandle();
  const myHandle = raw && !raw.startsWith("@") ? `@${raw}` : raw;
  if (!myHandle) return;

  sendMessage({
    type: 'CONNECTION_REJECT',
    requestId,
    fromHandle: fromHandle.toLowerCase().trim(),
    toHandle: myHandle,
  });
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
 * Events: 'state_change', 'connection_request', 'connection_accepted',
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
 * @returns {'idle'|'connecting'|'registered'|'pending_accept'|'syncing'|'established'}
 */
export function getConnectionState() {
  return connectionState;
}

/**
 * True while this client is exchanging a thread with the given handle.
 * @param {string} handle
 */
export function isLiveWith(handle) {
  return sessions.has(bareHandle(handle));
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
    acceptedPeers.clear();
    outstandingOffers.clear();
    endAllSessions();
    // A request sent on this connection cannot be answered on another one.
    for (const [requestId, req] of pendingRequests) {
      pendingRequests.delete(requestId);
      req.reject(new Error('Relay connection closed before the request was answered'));
    }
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
        pendingRequests.delete(msg.requestId);
        pending.reject(new Error(`${msg.reason}: ${msg.toHandle} not found on relay`));
      }
      break;

    case 'CONNECTION_REQUEST_INCOMING':
      // Someone wants to connect to us — surface to UI. Handles must be in exact form.
      if (!exactHandle(msg.fromHandle)) {
        console.warn('[relay-client] ignored a connection request with a malformed handle');
        break;
      }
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
      req.resolve({ accepted: true, byHandle: msg.byHandle });
      emit('connection_accepted', { requestId: msg.requestId, byHandle: msg.byHandle });

      // Set trust tier on initiator side before sync
      const trustGraph = profileMap.get('trust_graph');
      if (!trustGraph || !trustGraph.get(peerKey)) {
        addContact(peerKey, 'contact');
      }
      // The relay says whether sync may begin. If it may, and this user's own
      // trust entry allows it, open the exchange with this peer.
      if (msg.syncSignal && mayShareThread(peerKey)) {
        setState('syncing');
        outstandingOffers.add(peerKey);
        sendSync('CRDT_SYNC_OFFER', peerKey, { have: heldFrom(peerKey) });
      } else {
        settleState();
      }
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
      pendingRequests.delete(msg.requestId);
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
        if (gone) endSession(gone);
        else endAllSessions();
      }
      emit('error', { code: msg.code, message: msg.message });
      break;

      case 'PONG': break; // keepalive response

    default:
      console.warn(`[relay-client] unhandled message type: ${msg.type}`);
  }
}

// ─── Thread exchange ─────────────────────────────────────────────────────────

function sendSync(type, peer, body) {
  sendMessage({ type, toHandle: `@${peer}`, v: SYNC_VERSION, ...body });
}

/** Send the peer whatever this user wrote in the shared thread and has not sent yet. */
function sendNewMessages(peer) {
  const sent = sessions.get(peer);
  if (!sent) return;
  const fresh = outgoing(peer, sent);
  for (let i = 0; i < fresh.length; i += BATCH_SIZE) {
    const messages = fresh.slice(i, i + BATCH_SIZE);
    sendSync('CRDT_UPDATE', peer, { messages });
    messages.forEach((m) => sent.add(m.messageId));
  }
}

/**
 * Runs after every local change to the document. The change itself is never
 * sent: each live peer's shared thread is read again and only new messages
 * from this user go out. Removing or blocking a contact ends the exchange here.
 */
function onLocalChange(_update, origin) {
  if (origin === 'relay') return;
  for (const peer of [...sessions.keys()]) {
    if (mayShareThread(peer)) sendNewMessages(peer);
    else endSession(peer);
  }
}

function startSession(peer, peerHolds) {
  if (sessions.size === 0) doc.on('update', onLocalChange);
  sessions.set(peer, new Set(peerHolds.filter((id) => typeof id === 'string')));
  setState('established');
  emit('live_change', { handle: peer });
  sendNewMessages(peer);
}

/** Stop exchanging with one peer. The relay connection itself stays up. */
function endSession(peer) {
  const wasLive = sessions.delete(peer);
  outstandingOffers.delete(peer);
  if (sessions.size === 0) doc.off('update', onLocalChange);
  settleState();
  if (wasLive) emit('live_change', { handle: peer });
}

function endAllSessions() {
  for (const peer of new Set([...sessions.keys(), ...outstandingOffers])) endSession(peer);
}

/** The state to rest in once a request or a session is over. */
function settleState() {
  if (connectionState === 'idle' || connectionState === 'connecting') return;
  setState(sessions.size > 0 ? 'established' : 'registered');
}

/**
 * The exchange: the requester offers the ids it holds, the accepter answers
 * with the ids it holds, and each side then sends the messages the other lacks.
 */
function handleSyncMessage(msg) {
  const from = exactHandle(msg.fromHandle);
  const expected = {
    // Answered only for a handle whose request this user accepted on this connection.
    CRDT_SYNC_OFFER: acceptedPeers,
    // Acted on only from a handle this client sent an offer to.
    CRDT_SYNC_ANSWER: outstandingOffers,
    // Applied only from a handle with a live session.
    CRDT_UPDATE: sessions,
  }[msg.type];
  if (!from || !expected.has(from)) {
    console.warn('[relay-client] dropped a sync message from a handle it was not expected from');
    return;
  }
  if (msg.v !== SYNC_VERSION) {
    console.warn('[relay-client] dropped a sync message in another format');
    return;
  }

  if (msg.type === 'CRDT_UPDATE') {
    receive(from, msg.messages);
    return;
  }

  // An offer or an answer is used once.
  expected.delete(from);
  if (!Array.isArray(msg.have) || !mayShareThread(from)) {
    console.warn('[relay-client] refused to start a thread exchange');
    settleState();
    return;
  }
  if (msg.type === 'CRDT_SYNC_OFFER') {
    sendSync('CRDT_SYNC_ANSWER', from, { have: heldFrom(from) });
  } else {
    sendMessage({ type: 'SYNC_COMPLETE', withHandle: `@${from}` });
  }
  startSession(from, msg.have);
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
