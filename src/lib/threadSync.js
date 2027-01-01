/**
 * src/lib/threadSync.js — what two connected people exchange.
 *
 * The unit is one message in the one thread two people share. The Y.js
 * document stays on the device; these functions read messages out of it and
 * write messages into it.
 *
 *   Out: messages this user wrote in that thread, built field by field, plus a
 *        link attached to one of them.
 *   In:  messages the peer wrote, checked field by field, each added once.
 *
 * Sending needs this user's own choice to share (canCross in ydoc.ts). Receiving
 * needs only a connection.
 *
 * The thread is always worked out here, from this user's handle and the handle
 * the relay attached to the message. A peer cannot name a thread.
 *
 * Messages are only added and each has its own id, so both sides end up with
 * the same thread whatever order messages arrive in, and repeats are harmless.
 */

import {
  doc, threadsMap, assetsMap, getIdentity, getContacts, canCross, canonicalThreadId, getOrCreateThread,
} from '../store/ydoc';

/** Version stamped on every sync message. Both the client and the relay drop any other. */
export const SYNC_VERSION = 2;

// Limits on one message. MAX_CONTENT is the composer's own limit.
const MAX_CONTENT = 2000;
const MAX_ID = 64;
const MAX_URL = 2000;
const MAX_TITLE = 300;

/** Messages per send. At the limits above, a full batch stays under the relay's 4 MiB cap. */
export const BATCH_SIZE = 100;

/**
 * This user's own handle or one they typed: no leading @, lowercase, trimmed.
 * For a handle that arrived over the network, use exactHandle().
 */
export function bareHandle(handle) {
  return typeof handle === 'string' ? handle.replace(/^@/, '').toLowerCase().trim() : '';
}

const myHandle = () => bareHandle(getIdentity()?.handle);

/** A handle without its @, in exact form. ProfileSetup.tsx and relay/server.js allow the same characters. */
const HANDLE = /^[a-z0-9_]{1,30}$/;

/**
 * Read a handle that arrived over the network. It must already be in exact
 * form: one @, then the allowed characters. It is never cleaned up.
 * @returns {string} the handle without its @, or '' if it is not in exact form
 */
export function exactHandle(handle) {
  return typeof handle === 'string' && handle[0] === '@' && HANDLE.test(handle.slice(1)) ? handle.slice(1) : '';
}

const isText = (v, max) => typeof v === 'string' && v.length > 0 && v.length <= max;
const isWebLink = (v) => isText(v, MAX_URL) && /^https?:\/\//i.test(v);

/**
 * True if this user has chosen to share the thread with the peer.
 * Here and below, `peer` is a handle without its @, in exact form.
 */
export function maySend(peer) {
  return HANDLE.test(peer) && peer !== myHandle() && canCross(peer, 'thread-sync').ok;
}

/** True if the peer is a contact, whether or not this user shares with them. */
export function mayReceive(peer) {
  return HANDLE.test(peer) && peer !== myHandle() && getContacts().get(peer)?.syncStatus === 'synced';
}

function sharedThread(peer) {
  const me = myHandle();
  if (!me) return [];
  return threadsMap.get(canonicalThreadId(me, peer))?.toArray() ?? [];
}

/** Ids of the peer's messages already on this device. */
export function heldFrom(peer) {
  return sharedThread(peer).filter((m) => m.senderId === peer).map((m) => m.messageId);
}

/**
 * This user's messages in the shared thread whose ids are not in `skip`.
 * @param {string} peer
 * @param {Set<string>} skip
 */
export function outgoing(peer, skip) {
  if (!maySend(peer)) return [];
  const me = myHandle();
  return sharedThread(peer)
    .filter((m) => bareHandle(m.senderId) === me && !skip.has(m.messageId))
    .map(({ messageId, sentAt, content, assetRef }) => {
      const message = { messageId, sentAt, content };
      const asset = assetRef ? assetsMap.get(assetRef) : undefined;
      // Only an asset saved for this thread goes with it.
      if (asset?.type === 'link' && isWebLink(asset.url) && bareHandle(asset.sharedInThread) === peer) {
        message.link = { url: asset.url, title: String(asset.title ?? asset.url).slice(0, MAX_TITLE) };
      }
      return message;
    });
}

/**
 * Add the peer's messages to the shared thread. The peer is recorded as the
 * author whatever a message claims. Malformed entries are skipped.
 * @returns {number} how many were new
 */
export function receive(peer, messages) {
  if (!Array.isArray(messages) || !myHandle() || !mayReceive(peer)) return 0;
  const held = new Set(sharedThread(peer).map((m) => m.messageId));
  const fresh = [];
  for (const m of messages) {
    if (!m || !isText(m.messageId, MAX_ID) || held.has(m.messageId)) continue;
    if (!isText(m.content, MAX_CONTENT)) continue;
    if (!isText(m.sentAt, 40) || Number.isNaN(Date.parse(m.sentAt))) continue;
    held.add(m.messageId);
    fresh.push(m);
  }
  if (fresh.length === 0) return 0;

  doc.transact(() => {
    const rows = fresh.map((m) => {
      const row = { messageId: m.messageId, senderId: peer, sentAt: m.sentAt, content: m.content };
      if (isWebLink(m.link?.url)) {
        // Keyed by peer, so a received link never replaces one of this user's.
        row.assetRef = `${peer}/${m.messageId}`;
        assetsMap.set(row.assetRef, {
          type: 'link',
          url: m.link.url,
          title: isText(m.link.title, MAX_TITLE) ? m.link.title : m.link.url,
          sharedInThread: peer,
          sharedAt: m.sentAt,
        });
      }
      return row;
    });
    getOrCreateThread(peer).push(rows);
  }, 'relay');
  return fresh.length;
}
