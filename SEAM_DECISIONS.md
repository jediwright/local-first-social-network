# SocialPings — Phase 4 Seam Decisions

**Status:** LOCKED 2027-01-01, revision 5 (supersedes r4 of 2027-01-01)
**Governs:** All Phase 4 (relay + connection protocol) sessions on `jediwright/local-first-social-network`
**Baseline:** repo HEAD `9860e12` (2026-04-29), deployed at localfirst.social
**Source:** `socialpings-next-steps-spec_2026-09-02.md` §Phase 4, §Open Questions; pre-build seam-decision session 2026-09-02/03
**Companion files:** `src/types/crossing.ts` (S4-2 as code), `KNOWN_LIMITS.md` (S4-3, S4-4 in plain language)

## Retrofit notice — read before opening a Phase 4 session

The September 2026 spec describes the codebase as "Phase 1 COMPLETE, Phases 2–3 not built." That is stale. At HEAD `9860e12` the repo already contains the relay server (`relay/server.js`), the relay client (`src/lib/relay.js`), CRDT sync (`src/lib/crdt.js`), contacts with trust tiers, threads, channels, and assets — the April build line through Phase 5. **Phase 4 under this file is a governance retrofit onto running code, not a greenfield build.** Sessions should read the existing implementation before changing it, and prefer the smallest diff that satisfies each decision.

Build sessions open against this file as fixed. A decision here is changed only in a new seam-decision session that supersedes this file with a dated revision.

---

## S4-1 — Standing grant model (amended, S4-1a)

**Decision.** The trust graph entry in `trust_graph` (accessed via `getTrustGraphMap()`) is the grant. Every entry carries a `grantId` (via `generateId()`). The relay seam gate checks, at crossing time, whether an entry exists for the target contact **and whether that entry's status permits the requested crossing type**; otherwise the crossing fails closed and no relay message is sent.

**S4-1a — connection and trust are separate.** Two facts are recorded independently on the entry:

- *Connection status* (`syncStatus`): `pending` → written by the initiator before a connection request is sent; `synced` → set when the peer accepts. This is the peer's decision about reachability, not a decision about the initiator's data.
- *Trust level* (`tier`): set **only by the user of this device**, never by the peer's acceptance. A new entry created by a connection request or an acceptance lands at the lowest tier (`discoverable`) with `grantedBy: 'default'`. Raising the tier is an explicit user act recorded as `grantedBy: 'self'` with `grantedAt`.

Gate table:

| crossingType | passes when |
|---|---|
| `connection-request` | entry exists with `syncStatus: 'pending'` or `'synced'` (the request creates the pending entry; write-before-fire applies to the grant itself) |
| `thread-sync` | entry exists, `syncStatus: 'synced'`, **and** `grantedBy: 'self'` with tier ≥ `contact` |
| `channel-discovery` | entry exists, `syncStatus: 'synced'`, **and** `grantedBy: 'self'` (any tier ≥ `discoverable`) |

**Rationale.** Acceptance is the other party's act and must not grant them access to this user's history; the trust entry already exists as a timestamped, user-owned record, so making the user's own tier-setting the grant gives Phase 4 a real grant without a second artifact.

**Implications for Phase 4 build (against HEAD `9860e12`).**
- `TrustEntry` in `src/store/ydoc.ts` gains three fields: `grantId: string`, `grantedBy: 'default' | 'self'`, `grantedAt: string | null`. `syncStatus: 'pending'` already exists in the type and is currently never set; it now is.
- `addContact()` sets `grantId`, `grantedBy: 'default'`, `grantedAt: null`. `updateContactTier()` sets `grantedBy: 'self'` and `grantedAt`. A one-time backfill on `persistenceReady` assigns `grantId` to existing entries and marks them `grantedBy: 'default'` — existing contacts lose thread-sync eligibility until the user re-confirms their tier. That is intended; surface it in the UI, do not silently grandfather.
- `sendConnectionRequest()` in `src/lib/relay.js` writes the pending entry (via a new `addPendingContact()` helper) **before** `sendMessage()`. On reject, or on the 60 s timeout, the pending entry is removed.
- The `CONNECTION_ACCEPTED` handler currently calls `addContact(peerKey, 'contact')` and then, on `syncSignal`, immediately runs `initiateSyncHandshake()`. Both change: the entry is promoted to `syncStatus: 'synced'` at tier `discoverable`, and **automatic sync-on-accept is removed**. Thread sync becomes a user-initiated crossing gated per the table above.
- The gate is one function, `canCross(contactId, crossingType): { ok: true } | { ok: false, reason: string }`, exported from `ydoc.ts` (it reads the Y.js document; it does not belong in the relay transport layer). `relay.js` calls it before every send.
- Key normalization: `trust_graph` keys are bare lowercase handles; the wire uses `@handle`. `relay.js` already normalizes with `.replace(/^@/, '').toLowerCase().trim()` at the accept site — reuse that exact normalization in the gate lookup, or the fail-closed path fires on valid contacts.
- `getTrustGraphMap()` is a function returning a live reference; there is no stale-module-constant hazard.
- A `block` from the gate still writes a completion record (S4-2). Silence is not a result.
- The Phase 3 `thread_intents` map named in the spec does not exist at HEAD. Phase 4 does not depend on it; when it is added, a `thread-sync` intent record may cite it in addition to the trust entry.
- `TrustSettings.tsx` is the UI surface where `grantedBy: 'self'` gets set. It needs a visible distinction between "connected" and "trusted."

---

## S4-2 — Crossing record schema

**Decision.** Two append-only Y.js maps on the originating client: `doc.getMap('crossing_intents')` (keyed by `intentId`) and `doc.getMap('crossing_records')` (keyed by `recordId`). Required fields on both: `grantReference`, `crossingParty`, `crossingType` (`connection-request | thread-sync | channel-discovery`), `timestamp`, `result` (`pass | block`), `chainReference`. Locked additions: `contactId` on both records; optional `blockReason` on the completion record only.

`chainReference` semantics: on an **intent** record it points to the upstream completion record's `recordId`, and is `null` only for `connection-request` (root of chain). On a **completion** record it is always the `intentId` it fulfils, never `null`.

**Rationale.** These are the fields a crossing needs to carry to satisfy the four governed-crossing properties (declared scope, grant, gate, record) while remaining readable on the device without dereferencing anything else.

**Implications for Phase 4 build (against HEAD `9860e12`).**
- Interfaces are fixed in `src/types/crossing.ts`. Do not add, remove, or retype fields in a build session.
- `ydoc.ts` currently declares five top-level maps. Add two: `crossingIntentsMap = doc.getMap<CrossingIntentRecord>('crossing_intents')` and `crossingRecordsMap = doc.getMap<CrossingCompletionRecord>('crossing_records')`. Update the file header comment, which enumerates the maps.
- Export exactly two mutation helpers: `writeCrossingIntent()` and `writeCrossingCompletion()`. Export no delete or prune helper for either map. Append-only is a convention the helpers enforce.
- Neither map is touched by `pruneAllExpiredPings()` or `pruneExpiredPingHistory()`.
- Write-before-fire: the intent record is committed inside `doc.transact()` before the `socket.send()`. On a local gate `block`, the completion record is written immediately with `blockReason: 'gate-failed-closed'` and no socket send occurs.
- `relay/server.js` must emit a crossing event on every operation completion (`CONNECTION_REQUEST_ROUTED`, `CONNECTION_REQUEST_FAILED`, `CONNECTION_ACCEPTED`, `CONNECTION_REJECTED`, sync-complete, channel join/leave acks) carrying a `relayId` field; `crossingParty` on the completion record is taken from that payload, not assumed. Until the server emits it, use the `RELAY_URL` hostname and note the gap in the record.
- `exportLocalState()` gains `crossingIntents` and `crossingRecords` alongside `profile`, `channels`, `assets`. Phase 6 asserts their presence.

---

## S4-3 — Keyhive is post-MVP

**Decision.** Phase 4 does not introduce Keyhive or `@automerge/automerge-repo-keyhive`. Trust tier enforcement is convention-enforced (application code following S4-1). Keyhive-based capability enforcement is the named post-MVP upgrade path.

**Rationale.** The stakes of a social connection do not justify the alpha dependency and delegation machinery the employment seam required, and the S4-2 crossing records already provide an evidence plane without cryptographic enforcement.

**Implications for Phase 4 build.**
- Stack stays React + TypeScript + Tailwind + Y.js + y-indexeddb. No Automerge.
- No `package.json` changes that add Keyhive or Automerge packages in any Phase 4 session. If a session finds itself wanting one, that is a signal to stop and reopen this file in a seam-decision session, not to proceed.
- `canCross()` (S4-1) is the single substitution point for a future capability check. Keep it free of transport concerns.
- `KNOWN_LIMITS.md` entry 1 is the public-facing statement of this limit and ships with Phase 4.

---

## S4-4 — Relay registry is ephemeral by design

**Decision.** The relay's `@handle → socket` registry (`handleRegistry` in `relay/server.js`) is held in memory only and is rebuilt from reconnecting clients after a relay restart. No persistent handle store is introduced. This is an architectural tradeoff, recorded as such, not a defect to be fixed in Phase 4.

**Rationale.** A persistent handle database would be the first durable server-side state and would make the relay the authority on identity, contradicting the facilitate-and-exit principle.

**Implications for Phase 4 build (against HEAD `9860e12`).**
- Already true at HEAD: `handleRegistry` and `socketHandles` are plain `Map`s; `/health` reports `handles: handleRegistry.size`; the client re-sends `REGISTER_HANDLE` on every socket open. Keep all three.
- Correction to r1: the client's `HANDLE_TAKEN` handler is a **fixed 3 s retry repeated indefinitely**, not a bounded backoff. The bounded exponential backoff (`RECONNECT_*` constants) applies to socket reconnection only. Bounding the handle retry and surfacing a user-visible state after N failures is a Phase 4 build item; it does not alter this decision.
- `KNOWN_LIMITS.md` entry 2 is the public-facing statement and ships with Phase 4.

---

## S4-5 — Two-tab simulation is the Phase 4 acceptance test

**Decision.** Phase 4 acceptance is demonstrated with two browser tabs on one machine simulating two users, against a locally running relay. A two-device test against the production relay (localfirst.social) is Phase 6 acceptance, not Phase 4.

**Rationale.** Two tabs exercise the complete handshake, gate, and crossing-record path without coupling Phase 4 to deployment work that belongs in Phase 6.

**Implications for Phase 4 build (against HEAD `9860e12`).**
- The April build line already passed handshake, merge, and relay-exit under two tabs. Under the retrofit, S4-5 is a **regression check plus new assertions**, not a first pass.
- Each tab must use an isolated IndexedDB namespace (distinct `DB_NAME`) or the "two users" share one document and the test is invalid.
- Acceptance checklist for the Phase 4 close session: (1) connection request writes a `pending` trust entry before the socket send; (2) `crossing_intents` holds the intent before relay contact; (3) accept promotes to `synced` at tier `discoverable` and **does not** trigger sync; (4) `thread-sync` is blocked with a completion record until the user raises the tier; (5) after raising the tier, `thread-sync` passes and history merges; (6) `crossing_records` holds a completion for every intent, pass or block; (7) relay log shows exit after sync; (8) both tabs operate with relay stopped; (9) `exportLocalState()` includes both crossing maps.
- Do not deploy to Fly.io or Vercel in a Phase 4 session. That is Phase 6 scope.

---

## S4-6 — A thread sync carries only messages the sender wrote

**Decided:** 2026-12-31, J. Wright. First stated in the Decision Record of [PR #8](https://github.com/jediwright/local-first-social-network/pull/8), merged the same day.

**Decision.** When two people sync, each device sends only the messages its own user wrote in the one thread the two share, plus a link attached to one of those messages. The Y.js document, and any encoded update of it, stays on the device. Each device also sends the ids of the other person's messages it already holds in that thread, so they are not sent again.

**Alternative considered.** One shared Y.js document per contact. It has edits, reactions and read receipts built in and is closer to a later Keyhive move, but it lets either person change or delete the other's copy.

**Rationale.** A person can only send what is theirs to send. Nothing a contact does can change or delete this user's copy.

**Consequences accepted.**
- Edits, reactions and read receipts each need their own message type.
- A contact can't restore this user's own messages after a lost device.
- Everyone needs a client that speaks the current format (`SYNC_VERSION` 2). The relay refuses any other.

**Scope.** This settles *what* a `thread-sync` crossing carries. It does not change *when* one may happen: S4-1 and its gate table stand as written.

**Known mismatch with S4-1, recorded 2027-01-01 at `0f5a700`.** The running code does not yet follow S4-1a. When a request is accepted, the requester's device adds the other person at tier `contact` if there is no entry, and the exchange starts without a separate step by either user. `canCross()`, `grantedBy` and the crossing records are not built. This predates S4-6. It is recorded here as unfinished Phase 4 work, not as an accepted change to S4-1.

**Not decided here.**
- Whether pings should reach contacts. Today they do not.
- Whether `close` and `contact` should share different things. Today both share the same thread.

**Implications for build sessions.**
- `src/lib/threadSync.js` decides what crosses. `mayShareThread()` is the check `canCross()` replaces when the gate is built.
- The rules that hold this decision in place are listed in `CONTRIBUTING.md` under "Sync and replication semantics". Loosening one needs a new seam-decision session.
- In S4-5 assertion (5), "history merges" means each side ends up with both people's messages in the shared thread.

---

## S4-7 — Sharing is a separate step, and each person takes their own

**Decided:** 2027-01-01, J. Wright.

**Decision.** Accepting a connection request connects two people and sends no messages. Each person then chooses, on their own device, whether to share the messages they wrote with the other. This carries out S4-1a and settles what it left open:

1. **Each direction is separate.** A device sends its user's messages when that user has shared, whether or not the other person has. `thread-sync` in the S4-1 gate table means *sending*. Receiving from a connected contact needs no grant, because it reveals nothing about the receiver. A device whose user has not shared sends no thread-sync message of any kind, including the message ids described in S4-6.
2. **The choice is remembered.** It stays in force until the user stops sharing or removes the contact. When two people reconnect, sharing resumes for whoever had already chosen it. This is not sync-on-accept: the grant is the user's own earlier act. An acceptance never creates, raises or lowers a grant.
3. **Sharing covers the whole thread.** It sends every message the user has written in that thread, including those written before sharing. The screen says so, with the number, before the user chooses.
4. **Stopping is as easy as starting.** It returns the contact to `discoverable`, recorded as `grantedBy: 'self'`. Nothing more is sent. Messages already delivered stay with the other person.
5. **Only `contact` and `close` permit `thread-sync`.** `discoverable` and `guardian` do not.
6. **Nothing but the user's own choice creates a grant.** The app no longer adds contacts from thread history when it loads, so a removed contact stays removed. An accept for a contact the user has since removed does not add them back.

**Where the choice is made.** One share control, shown in Trust settings and in the conversation, starts and stops sharing. `grantedBy: 'self'` is set only by `updateContactTier()`, which that control and the Close/Contact buttons in Trust settings call. Those buttons appear only while the user is sharing. The Close/Contact picker on the accept card is removed.

**Alternative considered.** Nothing moves until both people have shared. It is easier to explain as a pair, but it lets one person's silence hold back what the other has chosen to send, and it means telling each person whether the other has shared.

**Rationale.** A person decides about their own messages and nobody else's.

**Consequences accepted.**
- A person can receive messages from a contact they do not share with. Removing the contact ends that.
- Stopping takes effect in the tab where it is pressed. Another tab open on the same device keeps sharing, and says so, until it reloads. Removing a contact works the same way.
- The app does not say whether the other person has shared.
- Everyone who was already a contact must choose again. S4-1 intended this.
- While only one person shares, their messages may be sent again in full after a reconnect, because the other device does not report what it holds. Repeats are discarded on arrival.
- Handles are not proven (`KNOWN_LIMITS.md` entry 2), so a remembered choice applies to whoever holds the handle on reconnecting. That was already true of connections.

**Deployment.** Merging to `main` publishes the site. For this change, S4-5's "do not deploy in a Phase 4 session" is met by a separate review and a passing local two-window test before the merge. The relay is not changed or redeployed.

**Not built with this change.** The S4-2 crossing records. Before they are built, a seam-decision session must settle:
- what a `thread-sync` record chains from on the accepting side, which sent no connection request;
- whether there is one record per exchange or per message;
- how the gate applies to `channel-discovery`, which is a broadcast with no contact.

Until then `canCross()` decides but writes no record. This replaces the unfinished work listed in S4-6, which was the gate, `grantedBy` and the records. What remains is the records, and applying the gate to `channel-discovery`.

**Still not decided.** Whether pings should reach contacts, and whether `close` and `contact` should share different things. Nothing here depends on either.

**Implications for build sessions.**
- `canCross()` is exported from `src/store/ydoc.ts` and replaces `mayShareThread()`. `relay.js` calls it before every connection request and every sync message.
- `TrustEntry` gains `grantId`, `grantedBy` and `grantedAt`, as S4-1 specifies.
- `CONTRIBUTING.md` changes with the code: where `grantedBy: 'self'` is set, and the handshake checks, which now expect an offer from either side of an accepted pair.
- S4-5 assertions (3), (4) and (5) apply in each direction separately. Assertion (4)'s completion record waits for the crossing records.

---

## S4-8 — Blocking a handle stops its requests

**Decided:** 2027-01-01, J. Wright.

**Decision.** Blocking is this user's own act, on their own device, against a handle.

1. **What a block does.** It removes the contact and any choice to share with them. Nothing more is sent to that handle and nothing more is taken from it. While the block stands, a connection request from that handle is not shown and cannot be accepted, and this user cannot send one to it without unblocking first.
2. **The other person is not told.** The device sends no reply of any kind. To them it looks like a request nobody answered.
3. **It lasts until the user removes it.** Blocked handles are listed in Contacts, each with an Unblock button. Unblocking only lets requests through again. It brings back neither the contact nor the sharing.
4. **Messages already on the device stay.** Blocking deletes nothing on either side.
5. **A block wins over a contact.** If a handle is both blocked and a contact when the app loads, the contact is removed.
6. **It is kept on the device.** The relay is not told who is blocked and does nothing differently.

**Alternative considered.** Declining a blocked person's requests automatically. They would get an answer at once, every time, which tells them they are blocked. Having the relay refuse them would also work, but the relay would then hold a record of who has blocked whom (S4-4).

**Rationale.** A person decides who can reach them, without having to answer for it.

**Consequences accepted.**
- A block applies to the handle, not the person. Handles are not proven (`KNOWN_LIMITS.md` entries 2 and 3): someone blocked can ask again under another handle, and anyone else who takes up a blocked handle is blocked too.
- Someone blocked can still see whether the handle is online, because the relay says when a handle is not found.
- Someone who was connected when they were blocked isn't told either. Their app still shows the connection and, if they share, still says their messages are being sent. This device ignores them. The same is true if they accept a request this user sent before blocking them.
- If the two connect again after an unblock and the other person shares, their messages from the time of the block can arrive then.
- Blocking and unblocking take effect in the tab where they are done. Another tab open on the same device carries on as before until it reloads, as in S4-7.
- People blocked in earlier versions, where the handle was saved and never checked, become blocked when the app first loads this version. Anyone among them who was accepted again since is removed from the contacts, and can be unblocked.

**Not decided here.** Blocking someone straight from a request, without connecting first. Including blocked handles in the data export. Blocking in channels and pings, which carry nothing between people today.

**Implications for build sessions.**
- Blocked handles are kept in a top-level Y.js map, `doc.getMap('blocked')`, keyed by the handle without its `@`. Each entry has `blockedAt`, or `null` for a block carried over from an earlier version. One entry per handle means blocks made in two tabs both survive.
- `blockContact()` in `src/store/ydoc.ts` adds the block and removes the contact in one transaction. `prepareTrustGraph()` moves the earlier `blocked_handles` list into the map and applies point 5.
- `src/lib/relay.js` checks the map when a request arrives, before one is accepted, and before one is sent.
- The S4-1 gate table and `canCross()` do not change. Someone blocked has no trust entry, so the gate already fails closed.
- This replaces nothing in S4-1 through S4-7.

---

## Change log

| Date | Rev | Change |
|---|---|---|
| 2026-09-02 | r1 | Initial lock, S4-1 through S4-5, written against the spec's stated phase state. |
| 2026-09-03 | r2 | Retrofit notice added after repo verification at HEAD `9860e12`. S4-1 amended (S4-1a: connection/trust separation, pending-entry root case, gate table). S4-4 retry-policy correction. S4-5 reframed as regression + new assertions. All implications rewritten against actual symbols. |
| 2027-01-01 | r3 | S4-6 added: what a thread sync carries, decided 2026-12-31. Mismatch between the running code and S4-1a recorded. S4-1 through S4-5 unchanged. |
| 2027-01-01 | r4 | S4-7 added: sharing is a separate step taken by each person. Crossing records remain unbuilt, with three questions listed. S4-1 through S4-6 unchanged. |
| 2027-01-01 | r5 | S4-8 added: blocking a handle stops its requests. S4-1 through S4-7 unchanged. |

*Systems of Thought / J. Wright. AI-collaborative synthesis, human authorial responsibility held by J. Wright.*
