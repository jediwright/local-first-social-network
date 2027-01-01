/**
 * relay/server.js — local-first-social-network WebSocket relay
 * Deploys to Fly.io. Stateless: crash and restart loses nothing.
 *
 * Three operations only:
 *   1. Handle registration — @handle → connection ID (ephemeral registry)
 *   2. Connection request routing — relay exits after handshake
 *   3. Channel discovery — presence broadcast, no content stored
 *
 * Log lines carry event types and counts only: no network address, no handle,
 * and no text taken from a message or an error.
 */

import { WebSocketServer, WebSocket } from 'ws';
import http from 'http';

const PORT = process.env.PORT || 8080;

/**
 * RELAY_SYNC=off pauses sync: requests, accepts and channels still work, but
 * an accept no longer starts a sync and no sync message is forwarded.
 */
const SYNC_ON = process.env.RELAY_SYNC !== 'off';

// ─── Ephemeral registries ─────────────────────────────────────────────────────

/** @type {Map<string, WebSocket>} handle → socket */
const handleRegistry = new Map();

/** @type {Map<WebSocket, string>} socket → handle */
const socketHandles = new Map();

/** @type {Map<string, Set<WebSocket>>} channelId → Set<socket> */
const channelPresence = new Map();

/**
 * Connection requests routed and not yet answered.
 * Key: pendingKey(requester, target, requestId). In memory only; an entry is
 * removed when it is answered or when either handle is released.
 * @type {Map<string, { from: string, to: string }>}
 */
const pendingRequests = new Map();

/** Most unanswered requests one handle may have routed at a time. */
const MAX_PENDING_PER_HANDLE = 20;

/**
 * Pairs of handles whose connection request was accepted. Sync messages are
 * forwarded only between the two handles of a pair. In memory only; a pair is
 * removed when either handle is released, so it never outlives the two
 * connections that formed it.
 * @type {Set<string>} pairKey(a, b)
 */
const acceptedPairs = new Set();

/**
 * The sync format this relay forwards. Every sync message carries it as `v`;
 * a message in any other format is refused. Keep in step with SYNC_VERSION in
 * src/lib/threadSync.js.
 */
const SYNC_VERSION = 2;

/**
 * A handle in exact form, after lowercasing and trimming: one @, then the
 * characters the app allows. Nothing else is registered. Keep in step with
 * HANDLE in src/lib/threadSync.js.
 */
const HANDLE = /^@[a-z0-9_]{1,30}$/;

const pendingKey = (from, to, requestId) => JSON.stringify([from, to, String(requestId)]);
const pairKey = (a, b) => JSON.stringify([a, b].sort());

// ─── HTTP + WS server ─────────────────────────────────────────────────────────

const server = http.createServer((req, res) => {
  if (req.url === '/health') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      status: 'ok',
      handles: handleRegistry.size,
      channels: channelPresence.size,
    }));
  } else {
    res.writeHead(404);
    res.end();
  }
});

/**
 * Largest message the relay accepts, in bytes. A connection that sends more
 * is closed by `ws` before the message is parsed or forwarded.
 *
 * The relay parses and re-serializes every message it forwards, so its memory
 * use is a multiple of message size. This limit keeps one message from
 * exhausting a small VM.
 *
 * Provisional: 4 MiB, set 2026-11-10. A full sync of roughly 3,900
 * short thread messages fits; a longer history does not, and that sync will
 * fail for the sender. To be revisited as use grows: when real thread
 * histories approach that size, when the wire encoding of sync data changes,
 * or when the VM's memory changes. The limit bounds one message; it does not
 * bound how many connections send at once, which is a separate question.
 */
const MAX_PAYLOAD_BYTES = 4 * 1024 * 1024;

const wss = new WebSocketServer({ server, maxPayload: MAX_PAYLOAD_BYTES });

wss.on('connection', (socket) => {
  console.log('[relay] client connected');

  socket.on('message', (raw) => {
    let msg;
    try { msg = JSON.parse(raw); }
    catch { sendError(socket, 'PARSE_ERROR', 'Message must be valid JSON'); return; }

    // A message must be a JSON object. Anything else is refused here.
    if (msg === null || typeof msg !== 'object' || Array.isArray(msg)) {
      sendError(socket, 'INVALID_PAYLOAD', 'Message must be a JSON object'); return;
    }

    // A handler that throws on a malformed field must not take the relay
    // down with it. The message is refused and the connection stays open.
    try {
      switch (msg.type) {
        case 'REGISTER_HANDLE':    handleRegister(socket, msg); break;
        case 'CONNECTION_REQUEST': connectionRequest(socket, msg); break;
        case 'CONNECTION_ACCEPT':  connectionAccept(socket, msg); break;
        case 'CONNECTION_REJECT':  connectionReject(socket, msg); break;
        case 'CHANNEL_JOIN':       channelJoin(socket, msg); break;
        case 'CHANNEL_LEAVE':      channelLeave(socket, msg); break;
        case 'SYNC_COMPLETE':      syncComplete(); break;
        case 'CRDT_SYNC_OFFER':    relayToHandle(socket, msg, msg.toHandle); break;
        case 'CRDT_SYNC_ANSWER':   relayToHandle(socket, msg, msg.toHandle); break;
        case 'CRDT_UPDATE':         relayToHandle(socket, msg, msg.toHandle); break;
        case 'PING':               send(socket, { type: 'PONG' }); break;
        default: sendError(socket, 'UNKNOWN_TYPE', `Unknown message type: ${msg.type}`);
      }
    } catch {
      console.error('[relay] refused malformed message');
      sendError(socket, 'INVALID_PAYLOAD', 'Malformed message');
    }
  });

  socket.on('close', () => cleanup(socket));
  socket.on('error', (err) => {
    console.error(`[relay] socket error: ${err.code || 'unknown'}`);
    cleanup(socket);
    // After any `ws` error (an oversize message, a frame that breaks the
    // protocol) the connection is unusable. Drop it now rather than reading
    // and discarding whatever else arrives while the close handshake runs.
    // The sender may see the specific close code or 1006, depending on timing.
    socket.terminate();
  });
});

server.listen(PORT, '0.0.0.0', () => {
  console.log(`[relay] HTTP+WS listening on port ${PORT} (max message ${MAX_PAYLOAD_BYTES} bytes)`);
});

// ─── Handlers ─────────────────────────────────────────────────────────────────

function handleRegister(socket, msg) {
  const { handle } = msg;
  if (!handle || typeof handle !== 'string' || !handle.startsWith('@')) {
    sendError(socket, 'INVALID_HANDLE', 'Handle must start with @'); return;
  }
  const normalized = handle.toLowerCase().trim();
  if (!HANDLE.test(normalized)) {
    sendError(socket, 'INVALID_HANDLE', 'Handle must be 1 to 30 letters, numbers or underscores'); return;
  }
  const previous = socketHandles.get(socket);
  if (previous && previous !== normalized) {
    handleRegistry.delete(previous); socketHandles.delete(socket);
    releaseHandleState(previous);
  }

  if (handleRegistry.has(normalized)) {
    if (handleRegistry.get(normalized) === socket) {
      send(socket, { type: 'HANDLE_REGISTERED', handle: normalized }); return;
    }
    send(socket, { type: 'HANDLE_TAKEN', handle: normalized }); return;
  }

  handleRegistry.set(normalized, socket);
  socketHandles.set(socket, normalized);
  send(socket, { type: 'HANDLE_REGISTERED', handle: normalized });
  console.log(`[relay] handle registered (total: ${handleRegistry.size})`);
}

function connectionRequest(socket, msg) {
  const { fromHandle, toHandle, requestId } = msg;
  if (!fromHandle || !toHandle || !requestId) {
    sendError(socket, 'INVALID_PAYLOAD', 'requires fromHandle, toHandle, requestId'); return;
  }
  const fromNorm = fromHandle.toLowerCase().trim();
  const toNorm = toHandle.toLowerCase().trim();

  if (socketHandles.get(socket) !== fromNorm) {
    sendError(socket, 'AUTH_ERROR', 'fromHandle mismatch'); return;
  }

  const targetSocket = handleRegistry.get(toNorm);
  if (!targetSocket || targetSocket.readyState !== WebSocket.OPEN) {
    send(socket, { type: 'CONNECTION_REQUEST_FAILED', requestId, reason: 'TARGET_NOT_FOUND', toHandle: toNorm }); return;
  }

  let outstanding = 0;
  for (const p of pendingRequests.values()) if (p.from === fromNorm) outstanding++;
  if (outstanding >= MAX_PENDING_PER_HANDLE) {
    sendError(socket, 'TOO_MANY_REQUESTS', 'Too many unanswered connection requests'); return;
  }
  pendingRequests.set(pendingKey(fromNorm, toNorm, requestId), { from: fromNorm, to: toNorm });

  send(targetSocket, { type: 'CONNECTION_REQUEST_INCOMING', requestId, fromHandle: fromNorm });
  send(socket, { type: 'CONNECTION_REQUEST_ROUTED', requestId, toHandle: toNorm });
  console.log('[relay] request routed');
}

function connectionAccept(socket, msg) {
  const { requestId, fromHandle, toHandle } = msg;
  if (!requestId || !fromHandle || !toHandle) {
    sendError(socket, 'INVALID_PAYLOAD', 'requires requestId, fromHandle, toHandle'); return;
  }
  const toNorm = toHandle.toLowerCase().trim();
  const fromNorm = fromHandle.toLowerCase().trim();

  if (socketHandles.get(socket) !== toNorm) {
    sendError(socket, 'AUTH_ERROR', 'toHandle mismatch'); return;
  }

  // An accept is forwarded only as the answer to a request that was routed.
  if (!pendingRequests.delete(pendingKey(fromNorm, toNorm, requestId))) {
    sendError(socket, 'NO_PENDING_REQUEST', 'No matching connection request'); return;
  }

  const requesterSocket = handleRegistry.get(fromNorm);
  if (requesterSocket?.readyState === WebSocket.OPEN) {
    if (SYNC_ON) acceptedPairs.add(pairKey(fromNorm, toNorm));
    send(requesterSocket, { type: 'CONNECTION_ACCEPTED', requestId, byHandle: toNorm, syncSignal: SYNC_ON });
  }
  console.log('[relay] request accepted — exiting handshake path');
}

function connectionReject(socket, msg) {
  const { requestId, fromHandle, toHandle } = msg;
  if (!requestId || !fromHandle || !toHandle) return;
  const toNorm = toHandle.toLowerCase().trim();
  const fromNorm = fromHandle.toLowerCase().trim();

  if (socketHandles.get(socket) !== toNorm) return;

  // As with an accept: only the answer to a request that was routed.
  if (!pendingRequests.delete(pendingKey(fromNorm, toNorm, requestId))) return;

  const requesterSocket = handleRegistry.get(fromNorm);
  if (requesterSocket?.readyState === WebSocket.OPEN) {
    send(requesterSocket, { type: 'CONNECTION_REJECTED', requestId, byHandle: toNorm });
  }
  console.log('[relay] request rejected');
}

function channelJoin(socket, msg) {
  const { channelIds } = msg;
  if (!Array.isArray(channelIds) || channelIds.length === 0) return;

  for (const channelId of channelIds) {
    if (!channelPresence.has(channelId)) channelPresence.set(channelId, new Set());
    channelPresence.get(channelId).add(socket);
  }
  for (const channelId of channelIds) {
    broadcastToChannel(channelId, { type: 'CHANNEL_PRESENCE', channelId, memberCount: channelPresence.get(channelId).size }, null);
  }
}

function channelLeave(socket, msg) {
  const { channelIds } = msg;
  if (!Array.isArray(channelIds)) return;
  for (const channelId of channelIds) {
    const members = channelPresence.get(channelId);
    if (!members) continue;
    members.delete(socket);
    if (members.size === 0) channelPresence.delete(channelId);
    else broadcastToChannel(channelId, { type: 'CHANNEL_PRESENCE', channelId, memberCount: members.size }, null);
  }
}

function syncComplete() {
  console.log('[relay] sync complete — exiting sync path');
}

/**
 * Forward a sync message to another handle. The sender must hold a registered
 * handle, the two handles must be an accepted pair, and the message must be in
 * the current sync format. `fromHandle` on the
 * forwarded message is always the sender's registered handle, never a value
 * the sender supplied.
 */
function relayToHandle(socket, msg, toHandle) {
  if (!toHandle) return;
  if (typeof toHandle !== 'string') { sendError(socket, 'INVALID_PAYLOAD', 'Malformed message'); return; }
  const fromHandle = socketHandles.get(socket);
  const toNorm = toHandle.toLowerCase().trim();
  if (!fromHandle || !acceptedPairs.has(pairKey(fromHandle, toNorm))) {
    send(socket, { type: 'ERROR', code: 'NOT_CONNECTED', message: 'No accepted connection with that handle', toHandle: toNorm }); return;
  }
  if (msg.v !== SYNC_VERSION) {
    sendError(socket, 'SYNC_FORMAT', 'Sync format not supported'); return;
  }
  const targetSocket = handleRegistry.get(toNorm);
  if (targetSocket?.readyState === WebSocket.OPEN) {
    send(targetSocket, { ...msg, fromHandle });
  }
}

/**
 * Forget everything recorded for a handle that is no longer held: its
 * unanswered requests and its accepted pairs. Called whenever a handle is
 * released, so the next socket to register the same handle starts with none.
 */
function releaseHandleState(handle) {
  for (const [key, p] of pendingRequests) {
    if (p.from === handle || p.to === handle) pendingRequests.delete(key);
  }
  for (const key of acceptedPairs) {
    if (JSON.parse(key).includes(handle)) acceptedPairs.delete(key);
  }
}

// ─── Utilities ────────────────────────────────────────────────────────────────

function send(socket, data) {
  if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(data));
}

function sendError(socket, code, message) {
  send(socket, { type: 'ERROR', code, message });
}

function broadcastToChannel(channelId, data, excludeSocket) {
  const members = channelPresence.get(channelId);
  if (!members) return;
  for (const socket of members) {
    if (socket !== excludeSocket) send(socket, data);
  }
}

function cleanup(socket) {
  const handle = socketHandles.get(socket);
  if (handle) {
    handleRegistry.delete(handle);
    socketHandles.delete(socket);
    releaseHandleState(handle);
    console.log(`[relay] handle released (total: ${handleRegistry.size})`);
  }
  for (const [channelId, members] of channelPresence.entries()) {
    if (members.has(socket)) {
      members.delete(socket);
      if (members.size === 0) channelPresence.delete(channelId);
      else broadcastToChannel(channelId, { type: 'CHANNEL_PRESENCE', channelId, memberCount: members.size }, null);
    }
  }
}
