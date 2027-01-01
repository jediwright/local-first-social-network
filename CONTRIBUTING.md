# Contributing to local-first-social-network

This repository follows the [Governed PR Framework v0.4](https://github.com/jediwright/governed-pr-framework) (J. Wright).
This file is a governed derivative of that framework. Inheritance rules: §8 of `FRAMEWORK.md`.

---

## What this repository is

`local-first-social-network` (Local-First Social, live at localfirst.social) is a local-first prototype implementing the Relay Seam pattern — user-side governance of what crosses a stateless relay at the social-connection boundary. The core claim: a person should be able to connect with, sync with, and be discovered by contacts through a relay that facilitates the handshake and then exits, without the relay or the platform ever holding custody of their relationship data.

Governing record: `SEAM_DECISIONS.md` (S4-1 through S4-8, locked 2027-01-01 r5)  
Public statement of design limits: `KNOWN_LIMITS.md`  
Locked schema as code: `src/types/crossing.ts`

---

## Review scale

This repository operates at **S1 — Solo + AI assistant** (§3 of the framework). There is one author; PRs are reviewed by the author in a separate session or context from the one that produced the code, against the written spec and acceptance criteria.

For Critical changes on protected surfaces, the compensating mechanism is external verification — checking the design claim against the Y.js/y-indexeddb ecosystem or the governing record before merge. The ecosystem is the second reviewer of record for boundary-layer claims at this scale.

---

## Change tiers — the short version

Tier is determined by **how far a failure would spread**, not by line count.

| Tier | When to use it |
|---|---|
| **Low-risk** | Failure would be local and visible: a rename, a constant, a test-only change, copy. |
| **Feature** | Failure could spread within one bounded area: a new feature, a module refactor, a behavior change in one component. |
| **Critical** | Failure could be silent or unrecoverable. See the protected surfaces list below. |

**Tier disputes resolve upward** — if author and reviewer disagree (including across sessions), the higher tier applies.

---

## Protected surfaces

Changes touching any of the following are **automatically Critical**, regardless of diff size. K4 applies: no `Unverified` tags on protected-surface claims.

**Schema and data conventions**

- `src/types/crossing.ts` — the locked crossing-record schema (S4-2). Any addition, removal, or modification of an exported type or field is a Critical change and is out of scope for build sessions entirely; interfaces here change only in a seam-decision session that supersedes `SEAM_DECISIONS.md`.
- `src/store/ydoc.ts` — top-level Y.js map declarations, `TrustEntry` (including `grantId`, `grantedBy`, `grantedAt`, `syncStatus`, `tier`), and the exported mutation helpers. Changes here affect every document created by every installation.
- Any new file that declares or exports types stored in the Y.js document (present or future).

**Sync and replication semantics**

- What crosses between two people (`src/lib/threadSync.js`, `src/hooks/useYjs.ts`): only messages this user wrote in the one thread the two share, built field by field. The thread is worked out from this user's handle and the handle the relay attaches, never from anything the peer sends. A link goes only with the thread it was saved for. The Y.js document, or any encoded update of it, never leaves the device. Received messages are recorded as the peer's, checked field by field, and added once. Loosening any of these is Critical. Checked by hand with `node test/sync-guards.mjs`.
- The handshake checks in `src/lib/relay.js`: a connection accept or reject is acted on only as the answer to a request this client sent; this user can answer a request only while it is open, which ends before the other person stops waiting and when the relay connection closes; an accept starts no sync by itself; sync messages are read only from a handle linked on the current relay connection, by an accept this user gave or received, and the link ends when the contact is removed or the connection closes; every outgoing sync message passes `canCross()`, so a user who has not chosen to share sends none, not even message ids; an offer from a peer never starts this user's sharing. No inbound sync message adds or changes a trust entry. Removing or loosening any of these is Critical. Checked by hand with `node test/sync-guards.mjs`.
- `SYNC_VERSION`, in both `src/lib/threadSync.js` and `relay/server.js`: the client and the relay each refuse a sync message in any other format. The two values change together. Removing either check is Critical.
- `deleteUnusedData()` in `src/store/ydoc.ts` rewrites the saved document after deleting threads that do not include this user's handle. It runs only when the user asks. Running it on its own, or widening what it deletes, is Critical.
- `y-indexeddb` persistence configuration and `DB_NAME`: changes to how documents are namespaced on the device.
- The offline path: changes to how the prototype behaves when the relay is unreachable or a peer is unresponsive.

**Gate and grant semantics — the core governance layer**

- `canCross()` in `src/store/ydoc.ts` — the single relay seam gate (S4-1). Changes affect what the gate permits, blocks, or records as evidence. It must stay free of transport concerns; it is the substitution point for a future capability check (S4-3).
- The S4-1a gate table: any change to which `crossingType` passes under which `syncStatus` / `grantedBy` / `tier` combination.
- Blocking (S4-8): `blockContact()` and `unblockHandle()` in `src/store/ydoc.ts`, and the four `isBlocked()` checks in `src/lib/relay.js`, on a request arriving, being accepted, being declined and being sent. A request from a blocked handle gets no reply, so the other person is not told. Only this user blocks or unblocks. Removing a check, answering a blocked request or telling the relay who is blocked is Critical. Checked by hand with `node test/sync-guards.mjs`.
- Write-before-fire in `src/lib/relay.js`: the intent record and pending trust entry are committed before any `socket.send()`. Any change that reorders or removes this is Critical.
- Handles that arrive over the network must be in exact form: one `@`, then 1 to 30 lowercase letters, digits or underscores. The relay registers nothing else (`HANDLE` in `relay/server.js`), and the client ignores anything else and never cleans it up (`exactHandle()` in `src/lib/threadSync.js`). The two patterns and `sanitizeHandle` in `ProfileSetup.tsx` change together. Loosening either is Critical. Checked by hand with `node relay/test/pairing.mjs` and `node test/sync-guards.mjs`.
- Handle normalization (`.replace(/^@/, '').toLowerCase().trim()`): the gate lookup and the accept site must use the identical normalization or the fail-closed path fires on valid contacts.

**Connection/trust separation — S4-1a boundary**

- `syncStatus` (the peer's decision about reachability) and `tier` / `grantedBy` (this user's decision about trust) are recorded independently. Acceptance by a peer must never raise `tier` or set `grantedBy: 'self'`. Any change that lets a remote act widen local trust — including automatic sync-on-accept — is Critical and requires explicit boundary questions answered.
- `grantedBy: 'self'` is set only by `updateContactTier()`, called only from this device's UI (`ShareControl.tsx`, shown in the conversation and in Trust settings, and `TrustSettings.tsx`). `prepareTrustGraph()` runs on load and never grants or restores anything. Changes to where or how it is set are Critical.

**Evidence layer**

- The `crossing_intents` and `crossing_records` maps and their two mutation helpers, `writeCrossingIntent()` and `writeCrossingCompletion()`. Append-only is a convention the helpers enforce: adding a delete or prune helper for either map, or touching them from `pruneAllExpiredPings()` / `pruneExpiredPingHistory()`, is Critical.
- `exportLocalState()`: additions or removals that change what a person can take off the device.
- Crossing event emission in `relay/server.js` (`relayId` on every operation completion): `crossingParty` on the completion record is taken from that payload, not assumed.

  *Known mismatch, recorded 2026-11-10:* at `e1081ac`, the string `relayId` does not appear in `relay/server.js` or anywhere under `src/`. The line above is left as written. Whether the code or this line is wrong is a question for a seam-decision session, not a build PR.

**Relay state**

- `handleRegistry` and `socketHandles` in `relay/server.js` are in-memory only (S4-4). Introducing any persistent server-side handle store is Critical and contradicts the governing record; it is a seam-decision question, not a build item.
- `pendingRequests` and `acceptedPairs` in `relay/server.js` are in-memory only and last no longer than the two connections involved: every entry for a handle is removed when that handle is released. The relay forwards an accept or reject only as the answer to a request it routed, and forwards sync messages only between the two handles of an accepted pair, stamped with the sender's registered handle. Persisting either structure, keeping an entry after a handle is released, or forwarding outside a pair is Critical. Checked by hand with `node relay/test/pairing.mjs`.
- `RELAY_SYNC` in `relay/fly.toml`, read by `relay/server.js`: `off` pauses sync, so an accept starts no sync and no sync message is forwarded. Any other value, or none, leaves sync on. Removing it from `relay/fly.toml` or changing its value there is Critical. Added 2026-12-30, set to `on` 2026-12-31.
- `MAX_PAYLOAD_BYTES` in `relay/server.js` — the largest message the relay accepts (4 MiB, provisional, set 2026-11-10). Raising it increases the memory one message can use on the relay; lowering it shortens the thread history a full sync can carry. A change in either direction is Critical. The revisit conditions are in the code comment. Checked by hand with `node relay/test/payload-limit.mjs`, which fails on a relay with no limit.
- The message dispatch and socket error handler in `relay/server.js` — the dispatch refuses JSON that is not an object and catches an error thrown by any handler, so a malformed message is refused instead of stopping the relay; the error handler drops a connection after any `ws` error. Removing or narrowing either is Critical. Checked by hand with `node relay/test/malformed-input.mjs` and `node relay/test/payload-limit.mjs`.
- Log lines in `relay/server.js`, apart from the startup line, carry event types, counts and error codes only. Adding a network address, a handle or message content is Critical.

**Dependency versions**

- Any change to the sync stack in `package.json`, `package-lock.json`, `relay/package.json`, or `relay/package-lock.json`. Adding Keyhive or Automerge packages in any Phase 4 session is out of scope by decision (S4-3); wanting one is a signal to stop and reopen `SEAM_DECISIONS.md`, not to proceed.

  Current declared ranges (read from `package.json` and `relay/package.json` at `c64d39a`; these are caret ranges, not exact pins):

  | Package | Range |
  |---|---|
  | `yjs` | `^13.6.18` |
  | `y-indexeddb` | `^9.0.12` |
  | `ws` (relay) | `^8.23.4` (updated 2026-12-28) |

- `relay/Dockerfile` — the `NODE_VERSION` pin and the base image line. This sets the runtime the relay executes on. Added 2026-11-10: the pin had gone unreviewed from April to November 2026.

- **Security updates to these packages.** A dependency update may use the emergency path (below) only when all three hold: a published advisory covers the version currently in the lockfile; the update stays inside the declared range above; and nothing outside the lockfile changes. The retrospective Critical-tier PR is still required within 1 business day. Anything else, including a range change, a new package, or an update with no advisory behind it, takes the standard Critical path. This is not a pre-cleared class: none is declared yet (see below).

**Governance configuration**

- This file (`CONTRIBUTING.md`) — declaring, widening, or modifying any pre-cleared class or protected surface is itself a Critical change (§2.3 of the framework).
- `.github/PULL_REQUEST_TEMPLATE.md` — changes to the PR template are Critical changes to the governance instrument.
- `SEAM_DECISIONS.md` and `KNOWN_LIMITS.md` — the governing record and its public statement. Changed only in a seam-decision session that issues a dated revision; never in a build PR.

---

## Pre-cleared change classes

**None declared yet.** Pre-cleared classes are created by a Critical-tier PR that declares the class, its machine-checkable boundary predicate, and its mandatory expiry/review interval (§2.3 of the framework). No class exists in this repository at adoption; instances will follow as CI gates are instrumented.

When a class is declared, it will appear here with: the class name, its exact boundary (which files may be touched, which semver band is permitted, what CI predicate verifies membership), and the review interval.

---

## The mechanized layer (§6 gates)

The following are enforced by tooling, not by reviewer memory:

- **Type check and build** — `npm run build` (`tsc && vite build`); must pass before merge. No separate lint script exists at adoption; adding one is a §7 item.
- **Test suite** — none is instrumented at adoption. The S4-5 two-tab acceptance checklist in `SEAM_DECISIONS.md` (nine assertions, against a locally running relay) is the manual gate for Phase 4 PRs until automated tests exist. A PR that breaks any S4-5 assertion is blocked regardless of tier.
- **Relay smoke test** — `node relay/test/smoke.mjs`, run by hand after `npm ci` in `relay/`. Not enforced by tooling and not a merge gate. It is a regression check on the relay's message handling only. It passes the same way on vulnerable and fixed versions of `ws`, so a pass is not security evidence, and it does not replace the S4-5 checklist. Its header lists what it does not cover.
- **Structured commit format** — `fix:` / `feat:` / `refactor:` / `chore:` + scope. Enforced by commit hook (to be added; manual discipline until then). Makes history parseable and intention-legible.
- **Diff-size advisory** — PRs exceeding 400 changed lines receive a comment requiring either a split or a written justification. Line count is not the tier definition; it is the signal that something may be mis-tiered.

Any rule currently enforced by memory is a candidate for the mechanized layer. If you find one, the §7 self-healing rule applies: surfacing it is part of your PR.

---

## What K2 (independent review) means at S1

K2 is satisfied by a review pass in a **separate session or context** from the one that produced the code, conducted against the written spec and acceptance criteria — not the diff alone.

For AI-assisted review: a review conducted in the same conversation that wrote the code is not independent. A fresh context given only the spec and the acceptance criteria (not the authoring conversation) can satisfy K2 at this scale. For Critical changes on protected surfaces, external verification against the upstream ecosystem or governing record is the compensating control. See §3 (S1) and §6.1 of the framework for the full account.

---

## Self-healing conventions (§7)

If your PR surfaces something undocumented — a convention not written down, a failure mode not on any list, a protected surface not declared above, a dependency quirk not recorded — **updating this file (or the relevant governing document) is part of your PR**. Code and documentation ship together. This is universal at Critical tier; it is the only mechanism that keeps this file accurate over time.

---

## Relay deployment

The relay runs on Fly.io as the app `local-first-social-relay`. Pushing to `main` does not deploy it: there is no deploy workflow in this repository. A deploy is a manual `fly deploy` run from the `relay/` directory by the maintainer, using the Fly CLI on the maintainer's machine. The image is built from `relay/Dockerfile` and `relay/package-lock.json` as they stand in the working tree at that moment, so deploy from a clean tree at a pushed commit.

Each deploy restarts the relay. No data is lost, because the relay holds no durable state (S4-4), but connected clients drop and re-register their handles, and two people who were syncing live send a new connection request to resume.

To see what is running: `fly releases` lists deploys; `curl https://local-first-social-relay.fly.dev/health` shows status.

---

## Emergency changes

Live incident, security response, something that cannot wait? **Act first.** Apply the fix. Then open a PR retrospectively within **1 business day** and fill it as a Critical-tier PR with honest after-the-fact tags. The emergency path moves the governance sequence; it does not remove the governance. `Confirmed` still means verified; `Unverified` still requires a closure plan.

See §10.1 of the framework for the full procedure.

---

## Attribution

This file is a governed derivative of the **Governed PR Framework v0.4** (J. Wright · UX Minds, LLC).  
Framework repo: `github.com/jediwright/governed-pr-framework`

Derivative-local content (protected surfaces, dependency ranges, repository-specific gates) does not flow upstream. Improvements worth proposing upstream go through the parent's change-control process.

---

*`CONTRIBUTING.md` — local-first-social-network — Governed PR Framework v0.4 derivative*  
*Adopted September 3, 2026. Register: CONTEXTUAL. Delivery-not-application: apply locally, commit.*
