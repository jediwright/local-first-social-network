/**
 * test/sync-guards.mjs — checks who the client will sync with, and
 * what it sends them.
 *
 * Runs the real client modules (src/lib/relay.js, src/lib/threadSync.js,
 * src/store/ydoc.ts) in Node, one copy per simulated user, against two local
 * relays:
 *
 *   Part 1 — a pass-through relay written in this file. It forwards every
 *            message to the handle it names and checks nothing, so these
 *            checks show what the client does by itself.
 *   Part 2 — relay/server.js. Two users connect the ordinary way and sync.
 *   Part 3 — relay/server.js. A connected peer goes away and a different
 *            socket registers the same handle. These checks depend on the
 *            relay in this checkout as much as on the client.
 *
 *   Part 4 — relay/server.js. What two connected people exchange: their one
 *            shared thread, in both directions, and nothing else.
 *
 * Run from the repository root, after `npm ci` at the root and in relay/:
 *   node test/sync-guards.mjs
 * Optional argument: the path to another checkout to test instead.
 *
 * Nothing here touches a deployed relay. IndexedDB is replaced by a stub, so
 * persistence is not covered. The browser UI is not covered either: where the
 * UI would act (accepting a request), the test calls the same two functions
 * the UI calls, in the same order.
 */
import { createRequire } from 'module';
import { spawn } from 'child_process';
import { mkdtempSync, writeFileSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import { fileURLToPath, pathToFileURL } from 'url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(process.argv[2] || path.join(here, '..'));
const requireRoot = createRequire(path.join(root, 'x.js'));
const requireRelay = createRequire(path.join(root, 'relay', 'x.js'));
const esbuild = requireRoot('esbuild');
const WebSocket = requireRelay('ws');
const { WebSocketServer } = WebSocket;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, ms = 2000) {
  const t = Date.now();
  while (Date.now() - t < ms) { if (fn()) return true; await sleep(20); }
  return false;
}
const results = [];
const ok = (name, cond, detail = '') => results.push([cond ? 'PASS' : 'FAIL', name, detail]);

// ─── Browser stand-ins ───────────────────────────────────────────────────────
globalThis.WebSocket = WebSocket;
globalThis.window = { addEventListener() {}, removeEventListener() {} };
Object.defineProperty(globalThis, 'navigator', { value: { onLine: true }, configurable: true });
const quiet = process.env.VERBOSE ? null : { log: console.log, warn: console.warn };
function hush(on) {
  if (!quiet) return;
  console.log = on ? () => {} : quiet.log;
  console.warn = on ? () => {} : quiet.warn;
}

// ─── Build one bundle of the client; import it once per simulated user ───────
const work = mkdtempSync(path.join(tmpdir(), 'sync-guards-'));
writeFileSync(path.join(work, 'idb-stub.mjs'),
  `export class IndexeddbPersistence { constructor() {} once(_e, cb) { queueMicrotask(cb); } on() {} destroy() {} }\n`);
writeFileSync(path.join(work, 'entry.mjs'), [
  `export * as relay from ${JSON.stringify(path.join(root, 'src/lib/relay.js'))};`,
  `export * as store from ${JSON.stringify(path.join(root, 'src/store/ydoc.ts'))};`,
  `export * as Y from 'yjs';`,
].join('\n'));
const bundle = path.join(work, 'client.mjs');
await esbuild.build({
  entryPoints: [path.join(work, 'entry.mjs')], outfile: bundle, bundle: true, format: 'esm',
  platform: 'node', logLevel: 'silent', absWorkingDir: root, nodePaths: [path.join(root, 'node_modules')],
  alias: { 'y-indexeddb': path.join(work, 'idb-stub.mjs') },
  define: { 'import.meta.env.VITE_RELAY_URL': '__RELAY_URL__' },
});
let tabCount = 0;
async function openTab(handle, relayUrl) {
  globalThis.__RELAY_URL__ = relayUrl;
  const tab = { ...(await import(`${pathToFileURL(bundle).href}?tab=${++tabCount}`)) };
  tab.store.setIdentity({ displayName: handle, handle, handleRegisteredAt: null, avatarColor: '#000000', createdAt: new Date().toISOString() });
  tab.store.setPreferences({ ...tab.store.defaultPreferences(), guardianHandle: `guardian-of-${handle}` });
  tab.events = [];
  for (const e of ['connection_request', 'connection_accepted', 'connection_rejected', 'error']) {
    tab.relay.on(e, (data) => tab.events.push([e, data]));
  }
  tab.relay.connect();
  await until(() => tab.relay.getConnectionState() === 'registered');
  return tab;
}
const contacts = (tab) => [...tab.store.getContacts().keys()];
const snapshot = (tab) => JSON.stringify({ ...tab.store.exportLocalState(), exportedAt: null });

// A raw socket that speaks the wire protocol directly: the "other party" in Part 1.
function rawClient(url, handle) {
  return new Promise((res, rej) => {
    const s = new WebSocket(url); const q = [];
    s.on('message', (m) => { try { q.push(JSON.parse(m.toString())); } catch { /* ignore */ } });
    s.on('error', rej);
    s.on('open', async () => {
      const c = {
        s, q, send: (o) => s.send(JSON.stringify(o)),
        got: (type) => q.filter((m) => m.type === type),
        close: () => s.close(),
      };
      if (handle) { c.send({ type: 'REGISTER_HANDLE', handle }); await until(() => c.got('HANDLE_REGISTERED').length > 0); }
      res(c);
    });
  });
}

// Everything a tab holds, including bytes the app never shows.
const stored = (tab) => Buffer.from(tab.Y.encodeStateAsUpdate(tab.store.doc)).toString('latin1');
const thread = (tab, a, b) => (tab.store.threadsMap.get([a, b].sort().join(':'))?.toArray() ?? []);
const text = (tab, a, b) => thread(tab, a, b).map((m) => m.content).sort().join(' | ');
const message = (id, content = `text of ${id}`) => ({ messageId: id, sentAt: '2026-01-01T00:00:00.000Z', content });
// Connect two tabs the way the UI does: on Accept, trust entry first, then the accept.
async function connectTabs(from, to, tier = 'contact') {
  const a = from.store.getIdentity().handle; const b = to.store.getIdentity().handle;
  const seen = to.events.length;
  from.relay.sendConnectionRequest(`@${b}`).catch(() => {});
  const isNew = ([e, d]) => e === 'connection_request' && d.fromHandle === `@${a}`;
  await until(() => to.events.slice(seen).some(isNew));
  const incoming = to.events.slice(seen).find(isNew)[1];
  to.store.addContact(a, tier);
  to.relay.acceptConnectionRequest(incoming.requestId, incoming.fromHandle);
  await until(() => from.relay.isLiveWith(b) && to.relay.isLiveWith(a), 1500);
}

// ─── Part 1: the client by itself, behind a relay that checks nothing ────────
async function part1() {
  const port = 18600 + Math.floor(Math.random() * 300);
  const url = `ws://127.0.0.1:${port}`;
  const handles = new Map(); const names = new Map();
  const wss = new WebSocketServer({ port });
  wss.on('connection', (sock) => {
    sock.on('message', (raw) => {
      let m; try { m = JSON.parse(raw); } catch { return; }
      const out = (to, data) => { const t = handles.get(String(to || '').toLowerCase()); if (t?.readyState === WebSocket.OPEN) t.send(JSON.stringify(data)); };
      if (m.type === 'REGISTER_HANDLE') { handles.set(m.handle.toLowerCase(), sock); names.set(sock, m.handle.toLowerCase()); sock.send(JSON.stringify({ type: 'HANDLE_REGISTERED', handle: m.handle })); }
      else if (m.type === 'PING') sock.send(JSON.stringify({ type: 'PONG' }));
      else if (m.type === 'CONNECTION_REQUEST') { out(m.toHandle, { type: 'CONNECTION_REQUEST_INCOMING', requestId: m.requestId, fromHandle: m.fromHandle }); sock.send(JSON.stringify({ type: 'CONNECTION_REQUEST_ROUTED', requestId: m.requestId, toHandle: m.toHandle })); }
      else if (m.type === 'CONNECTION_ACCEPT') out(m.fromHandle, { type: 'CONNECTION_ACCEPTED', requestId: m.requestId, byHandle: m.toHandle, syncSignal: true });
      else if (m.type === 'CONNECTION_REJECT') out(m.fromHandle, { type: 'CONNECTION_REJECTED', requestId: m.requestId, byHandle: m.toHandle });
      else if (m.toHandle) out(m.toHandle, { ...m, fromHandle: names.get(sock) });
    });
  });

  hush(true);
  const user = await openTab('casey', url);
  user.store.addContact('friend', 'close');
  user.store.sendMessage('friend', 'casey', 'a private note');
  user.store.addAsset('asset-1', { type: 'link', url: 'https://example.org/private', sharedInThread: 'friend', sharedAt: new Date().toISOString() });
  const other = await rawClient(url, '@stranger');
  const anon = await rawClient(url, null);
  hush(false);
  const before = snapshot(user);
  const settle = () => sleep(250);

  // A1 — a sync offer from a handle with no accepted request
  hush(true);
  other.send({ type: 'CRDT_SYNC_OFFER', toHandle: '@casey', v: 2, have: [] });
  await settle(); hush(false);
  ok('A1 unsolicited sync offer: no answer sent', other.got('CRDT_SYNC_ANSWER').length === 0);
  ok('A1 unsolicited sync offer: no trust entry created', !contacts(user).includes('stranger'), contacts(user).join(','));
  hush(true);
  anon.send({ type: 'CRDT_SYNC_OFFER', toHandle: '@casey', v: 2, have: [] });
  await settle(); hush(false);
  ok('A1 sync offer with no sender handle: no trust entry for own handle', !contacts(user).includes('casey'), contacts(user).join(','));

  // A2 — a connection accept for a request that was never sent
  hush(true);
  other.send({ type: 'CONNECTION_ACCEPT', requestId: 'never-requested', fromHandle: '@casey', toHandle: '@stranger' });
  await settle(); hush(false);
  ok('A2 unrequested accept: no trust entry created', !contacts(user).includes('stranger'), contacts(user).join(','));
  ok('A2 unrequested accept: no sync offer sent', other.got('CRDT_SYNC_OFFER').length === 0);
  ok('A2 unrequested accept: not announced to the UI', !user.events.some(([e]) => e === 'connection_accepted'));
  hush(true);
  other.send({ type: 'CONNECTION_REJECT', requestId: 'never-requested', fromHandle: '@casey', toHandle: '@stranger' });
  await settle(); hush(false);
  ok('A2 unrequested reject: connection state unchanged', user.relay.getConnectionState() === 'registered', user.relay.getConnectionState());

  // A3 — a sync answer that answers no offer (from a stranger, and from a real contact)
  const planted = [{ ...message('planted'), link: { url: 'https://example.org/planted' } }];
  hush(true);
  other.send({ type: 'CRDT_SYNC_ANSWER', toHandle: '@casey', v: 2, have: [], messages: planted });
  const friendRaw = await rawClient(url, '@friend');
  friendRaw.send({ type: 'CRDT_SYNC_ANSWER', toHandle: '@casey', v: 2, have: [], messages: planted });
  await settle(); hush(false);
  ok('A3 unsolicited sync answer: not applied', snapshot(user) === before);
  ok('A3 unsolicited sync answer: nothing sent back', friendRaw.got('CRDT_UPDATE').length === 0);

  // A4 — a thread message from a handle that is not the established peer
  hush(true);
  other.send({ type: 'CRDT_UPDATE', toHandle: '@casey', v: 2, messages: planted });
  anon.send({ type: 'CRDT_UPDATE', toHandle: '@casey', v: 2, messages: planted });
  friendRaw.send({ type: 'CRDT_UPDATE', toHandle: '@casey', v: 2, messages: planted });
  await settle(); hush(false);
  ok('A4 thread message from a non-peer: not applied', snapshot(user) === before);

  // A7 — handles must be in exact form, whatever the relay lets through
  const odd = ['@@friend', '@ friend', '@\ufefffriend', '@\u00a0friend', 'friend', '@FRIEND'];
  const beforeOdd = snapshot(user);
  hush(true);
  let surfaced = 0; let answeredOdd = 0;
  for (const [i, h] of odd.entries()) {
    const c = await rawClient(url, h);
    c.send({ type: 'CONNECTION_REQUEST', fromHandle: h, toHandle: '@casey', requestId: `odd-${i}` });
    await sleep(60);
    if (user.events.some(([e, d]) => e === 'connection_request' && d.requestId === `odd-${i}`)) surfaced++;
    user.relay.acceptConnectionRequest(`odd-${i}`, h); // even if something accepted it
    c.send({ type: 'CRDT_SYNC_OFFER', toHandle: '@casey', v: 2, have: [] });
    c.send({ type: 'CRDT_UPDATE', toHandle: '@casey', v: 2, messages: planted });
    await sleep(60);
    answeredOdd += c.q.filter((m) => /^CRDT|^CONNECTION_ACCEPTED/.test(m.type)).length;
    c.close();
  }
  hush(false);
  ok('A7 a request from a handle not in exact form is not shown', surfaced === 0, String(surfaced));
  ok('A7 …gets no accept and no messages', answeredOdd === 0, String(answeredOdd));
  ok('A7 …and nothing it sends is added', snapshot(user) === beforeOdd);

  // A6 — malformed updates do not throw out of the handler, and the client keeps working
  const errors = []; const onErr = (e) => errors.push(e);
  process.on('uncaughtException', onErr);
  hush(true);
  for (const bad of [[255, 255, 255, 255], [1, 2, 3], 'not-an-array', null, { length: 5 }, 4e9]) {
    other.send({ type: 'CRDT_UPDATE', toHandle: '@casey', v: 2, messages: bad });
    friendRaw.send({ type: 'CRDT_UPDATE', toHandle: '@casey', v: 2, messages: bad });
    other.send({ type: 'CRDT_SYNC_ANSWER', toHandle: '@casey', v: 2, have: bad });
    other.send({ type: 'CRDT_SYNC_OFFER', toHandle: '@casey', v: 2, have: bad });
  }
  other.send({ type: 'CRDT_SYNC_OFFER', toHandle: '@casey' });
  other.send({ type: 'CRDT_SYNC_ANSWER', toHandle: '@casey' });
  await settle(); hush(false);
  process.off('uncaughtException', onErr);
  ok('A6 malformed sync messages: nothing thrown', errors.length === 0, errors.map((e) => e.message).join(' | '));
  ok('A6 malformed sync messages: document unchanged', snapshot(user) === before);
  ok('A6 malformed sync messages: client still connected', user.relay.isRelayConnected());

  // A6, continued — the same kinds of payload from senders the client does act on:
  // a peer whose request was accepted, the established peer, and a peer this
  // client sent an offer to. What is checked is that
  // none throws, none changes the document, and the client carries on.
  const errors2 = []; const onErr2 = (e) => errors2.push(e);
  process.on('uncaughtException', onErr2);
  const payloads = [[255, -1], ['x', null], [{}], [{ messageId: 'a' }], [{ ...message('b'), content: 7 }],
    [{ ...message('c'), sentAt: 'never' }], [{ ...message('d'), content: 'x'.repeat(2001) }], []];
  const pat = await rawClient(url, '@pat');
  const acceptPat = async (id) => {
    pat.send({ type: 'CONNECTION_REQUEST', fromHandle: '@pat', toHandle: '@casey', requestId: id });
    await until(() => user.events.some(([e, d]) => e === 'connection_request' && d.requestId === id));
    user.store.addContact('pat', 'contact');
    user.relay.acceptConnectionRequest(id, '@pat');
    await until(() => pat.got('CONNECTION_ACCEPTED').some((m) => m.requestId === id));
  };
  hush(true);
  for (const [i, bad] of payloads.entries()) {
    await acceptPat(`bad-offer-${i}`);
    pat.send({ type: 'CRDT_SYNC_OFFER', toHandle: '@casey', v: 2, have: bad });
    await settle();
  }
  await acceptPat('good-offer'); pat.q.length = 0;
  pat.send({ type: 'CRDT_SYNC_OFFER', toHandle: '@casey', v: 2, have: [] });
  const answered = await until(() => pat.got('CRDT_SYNC_ANSWER').length > 0);
  hush(false);
  ok('A6 malformed offers from an accepted peer: nothing thrown', errors2.length === 0, errors2.map((e) => e.message).join(' | '));
  ok('A6 …and a well-formed offer from an accepted peer is still answered', answered);

  const beforePeer = snapshot(user);
  hush(true);
  for (const bad of [...payloads, 'not-an-array', null, { length: 5 }]) pat.send({ type: 'CRDT_UPDATE', toHandle: '@casey', v: 2, messages: bad });
  // Other formats: an encoded document update, and a version this client does not know.
  pat.send({ type: 'CRDT_UPDATE', toHandle: '@casey', update: [0, 0] });
  pat.send({ type: 'CRDT_UPDATE', toHandle: '@casey', v: 1, messages: planted });
  await settle(); hush(false);
  ok('A6 malformed updates from the established peer: nothing thrown', errors2.length === 0, errors2.map((e) => e.message).join(' | '));
  ok('A6 malformed updates from the established peer: document unchanged', snapshot(user) === beforePeer);
  hush(true);
  pat.send({ type: 'CRDT_UPDATE', toHandle: '@casey', v: 2, messages: planted });
  const applied = await until(() => snapshot(user).includes('https://example.org/planted'));
  hush(false);
  ok('A6 …and a well-formed update from the established peer is still applied', applied);
  ok('A6 …without replacing the local identity', user.store.getIdentity()?.handle === 'casey', String(user.store.getIdentity()?.handle));

  const quinn = await rawClient(url, '@quinn');
  const offerToQuinn = async () => {
    quinn.q.length = 0;
    user.relay.sendConnectionRequest('@quinn').catch(() => {});
    await until(() => quinn.got('CONNECTION_REQUEST_INCOMING').length > 0);
    const id = quinn.got('CONNECTION_REQUEST_INCOMING').pop().requestId;
    quinn.send({ type: 'CONNECTION_ACCEPT', requestId: id, fromHandle: '@casey', toHandle: '@quinn' });
    return until(() => quinn.got('CRDT_SYNC_OFFER').length > 0);
  };
  const assetsOf = (tab) => JSON.stringify(JSON.parse(snapshot(tab)).assets);
  const beforeAnswer = assetsOf(user);
  hush(true);
  for (const bad of [...payloads, 'not-an-array', null]) {
    await offerToQuinn();
    quinn.send({ type: 'CRDT_SYNC_ANSWER', toHandle: '@casey', v: 2, have: bad });
    await settle();
  }
  hush(false);
  ok('A6 malformed answers to an outstanding offer: nothing thrown', errors2.length === 0, errors2.map((e) => e.message).join(' | '));
  ok('A6 malformed answers to an outstanding offer: nothing merged', assetsOf(user) === beforeAnswer);
  hush(true);
  const offered = await offerToQuinn();
  quinn.send({ type: 'CRDT_SYNC_ANSWER', toHandle: '@casey', v: 2, have: [] });
  quinn.send({ type: 'CRDT_UPDATE', toHandle: '@casey', v: 2, messages: [{ ...message('from-quinn'), link: { url: 'https://example.org/from-quinn' } }] });
  const merged = await until(() => snapshot(user).includes('https://example.org/from-quinn'));
  hush(false);
  process.off('uncaughtException', onErr2);
  ok('A6 …and a well-formed answer to an outstanding offer is still applied', offered && merged);
  ok('A6 client still connected after all of the above', user.relay.isRelayConnected());

  hush(true);
  pat.close(); quinn.close();
  user.relay.disconnect(); other.close(); anon.close(); friendRaw.close();
  await new Promise((r) => wss.close(r)); hush(false);
}

// ─── Part 2: two users connect and sync through relay/server.js ──────────────
async function part2() {
  const port = 18900 + Math.floor(Math.random() * 300);
  const url = `ws://127.0.0.1:${port}`;
  let log = '';
  const srv = spawn('node', ['server.js'], { cwd: path.join(root, 'relay'), env: { ...process.env, PORT: String(port) }, stdio: ['ignore', 'pipe', 'pipe'] });
  srv.stdout.on('data', (d) => log += d); srv.stderr.on('data', (d) => log += d);
  await until(() => log.includes('listening'), 5000);

  hush(true);
  const ada = await openTab('ada', url);     // sends the request
  const bo = await openTab('bo', url);       // accepts it
  bo.store.sendMessage('ada', 'bo', 'earlier history');

  const request = ada.relay.sendConnectionRequest('@bo');
  await until(() => bo.events.some(([e]) => e === 'connection_request'));
  const incoming = bo.events.find(([e]) => e === 'connection_request')?.[1];
  if (incoming) {
    // What ConnectionRequest.tsx does on Accept: trust entry first, then the accept.
    bo.store.addContact(incoming.fromHandle.replace(/^@/, '').toLowerCase().trim(), 'contact');
    bo.relay.acceptConnectionRequest(incoming.requestId, incoming.fromHandle);
  }
  const outcome = await Promise.race([request, sleep(3000).then(() => null)]).catch(() => null);
  await until(() => ada.relay.getConnectionState() === 'established' && bo.relay.getConnectionState() === 'established', 3000);
  hush(false);

  ok('A5 request and accept complete', outcome?.accepted === true);
  ok('A5 both sides reach "established"', ada.relay.getConnectionState() === 'established' && bo.relay.getConnectionState() === 'established',
    `${ada.relay.getConnectionState()} / ${bo.relay.getConnectionState()}`);
  ok('A5 earlier messages reach the requester', snapshot(ada).includes('earlier history'));
  ok('A5 each side keeps its own identity after sync', ada.store.getIdentity()?.handle === 'ada' && bo.store.getIdentity()?.handle === 'bo',
    `${ada.store.getIdentity()?.handle} / ${bo.store.getIdentity()?.handle}`);

  // Live messages, both directions.
  hush(true);
  bo.store.sendMessage('ada', 'bo', 'live from bo');
  const toRequester = await until(() => text(ada, 'ada', 'bo').includes('live from bo'), 1500);
  ada.store.sendMessage('bo', 'ada', 'live from ada');
  const toAccepter = await until(() => text(bo, 'ada', 'bo').includes('live from ada'), 1500);
  // A peer's profile write must not replace this device's profile.
  ada.store.setPreferences({ ...ada.store.defaultPreferences(), guardianHandle: 'changed-by-ada' });
  await sleep(400);
  hush(false);
  ok('A5 live message reaches the requester', toRequester);
  ok('A5 live message reaches the accepter', toAccepter);
  ok('A5 a peer\'s preferences change does not replace the local preferences', bo.store.getPreferences()?.guardianHandle === 'guardian-of-bo',
    String(bo.store.getPreferences()?.guardianHandle));
  ok('A5 each side keeps its own identity after live updates', ada.store.getIdentity()?.handle === 'ada' && bo.store.getIdentity()?.handle === 'bo',
    `${ada.store.getIdentity()?.handle} / ${bo.store.getIdentity()?.handle}`);

  hush(true);
  ada.relay.disconnect(); bo.relay.disconnect(); srv.kill(); await sleep(100); hush(false);
}

// ─── Part 3: a peer goes away and another socket registers its handle ────────
async function part3() {
  const port = 19200 + Math.floor(Math.random() * 300);
  const url = `ws://127.0.0.1:${port}`;
  let log = '';
  const srv = spawn('node', ['server.js'], { cwd: path.join(root, 'relay'), env: { ...process.env, PORT: String(port) }, stdio: ['ignore', 'pipe', 'pipe'] });
  srv.stdout.on('data', (d) => log += d); srv.stderr.on('data', (d) => log += d);
  await until(() => log.includes('listening'), 5000);
  const settle = () => sleep(300);
  const gone = async (c) => { await new Promise((r) => { c.s.on('close', r); c.s.close(); }); await sleep(150); };
  const planted = [message('planted')];
  // The peer asks, and the user accepts the way ConnectionRequest.tsx does.
  const acceptFrom = async (tab, peer, id) => {
    peer.send({ type: 'CONNECTION_REQUEST', fromHandle: '@ben', toHandle: `@${tab.store.getIdentity().handle}`, requestId: id });
    await until(() => tab.events.some(([e, d]) => e === 'connection_request' && d.requestId === id));
    tab.store.addContact('ben', 'contact');
    tab.relay.acceptConnectionRequest(id, '@ben');
    await until(() => peer.got('CONNECTION_ACCEPTED').length > 0);
  };

  hush(true);
  // Accepted, then the peer leaves before offering.
  let user = await openTab('dana', url); let peer = await rawClient(url, '@ben');
  await acceptFrom(user, peer, 'r1'); await gone(peer);
  let next = await rawClient(url, '@ben');
  next.send({ type: 'CRDT_SYNC_OFFER', toHandle: '@dana', v: 2, have: [] }); await settle();
  const r1 = next.got('CRDT_SYNC_ANSWER').length === 0;
  next.close(); user.relay.disconnect();

  // Established, then the peer leaves.
  user = await openTab('eli', url); peer = await rawClient(url, '@ben');
  await acceptFrom(user, peer, 'r2');
  peer.send({ type: 'CRDT_SYNC_OFFER', toHandle: '@eli', v: 2, have: [] });
  const handshake = await until(() => peer.got('CRDT_SYNC_ANSWER').length > 0);
  await gone(peer);
  next = await rawClient(url, '@ben');
  let before = snapshot(user);
  next.send({ type: 'CRDT_UPDATE', toHandle: '@eli', v: 2, messages: planted }); await settle();
  const r2 = snapshot(user) === before;
  user.store.sendMessage('ben', 'eli', 'later'); await settle();
  const r4 = next.got('CRDT_UPDATE').length === 0;
  const stateAfter = user.relay.getConnectionState();
  next.close(); user.relay.disconnect();

  // An offer is outstanding, then the peer leaves.
  user = await openTab('flo', url); peer = await rawClient(url, '@ben');
  user.relay.sendConnectionRequest('@ben').catch(() => {});
  await until(() => peer.got('CONNECTION_REQUEST_INCOMING').length > 0);
  const id = peer.got('CONNECTION_REQUEST_INCOMING')[0]?.requestId;
  peer.send({ type: 'CONNECTION_ACCEPT', requestId: id, fromHandle: '@flo', toHandle: '@ben' });
  await until(() => peer.got('CRDT_SYNC_OFFER').length > 0); await gone(peer);
  next = await rawClient(url, '@ben'); before = snapshot(user);
  next.send({ type: 'CRDT_SYNC_ANSWER', toHandle: '@flo', v: 2, have: [], messages: planted }); await settle();
  const r3 = snapshot(user) === before;
  next.close(); user.relay.disconnect();

  // The peer leaves before the user answers its request.
  user = await openTab('gus', url); peer = await rawClient(url, '@ben');
  peer.send({ type: 'CONNECTION_REQUEST', fromHandle: '@ben', toHandle: '@gus', requestId: 'r5' });
  await until(() => user.events.some(([e, d]) => e === 'connection_request' && d.requestId === 'r5')); await gone(peer);
  next = await rawClient(url, '@ben');
  user.store.addContact('ben', 'contact'); user.relay.acceptConnectionRequest('r5', '@ben'); await settle();
  const r5a = next.got('CONNECTION_ACCEPTED').length === 0;
  next.send({ type: 'CRDT_SYNC_OFFER', toHandle: '@gus', v: 2, have: [] }); await settle();
  const r5b = next.got('CRDT_SYNC_ANSWER').length === 0;
  next.close(); user.relay.disconnect(); srv.kill(); await sleep(100);
  hush(false);

  ok('R1 accepted peer leaves; another socket with its handle gets no sync answer', r1);
  ok('R2 ordinary handshake with the peer completes first', handshake);
  ok('R2 established peer leaves; another socket with its handle cannot write', r2);
  ok('R4 …and does not receive the user\'s later updates', r4);
  ok('R4 …and the client stops treating the peer as connected', stateAfter === 'registered', stateAfter);
  ok('R3 offer outstanding, peer leaves; another socket with its handle cannot answer it', r3);
  ok('R5 requester leaves before the accept; the accept is not delivered to another socket', r5a);
  ok('R5 …and that socket gets no sync answer', r5b);
}

// ─── Part 4: what two connected people exchange ──────────────────────────────
async function part4() {
  const port = 19500 + Math.floor(Math.random() * 300);
  const url = `ws://127.0.0.1:${port}`;
  let log = '';
  const srv = spawn('node', ['server.js'], { cwd: path.join(root, 'relay'), env: { ...process.env, PORT: String(port) }, stdio: ['ignore', 'pipe', 'pipe'] });
  srv.stdout.on('data', (d) => log += d); srv.stderr.on('data', (d) => log += d);
  await until(() => log.includes('listening'), 5000);
  const settle = () => sleep(300);
  const same = (x, y, a, b) => text(x, a, b) === text(y, a, b);

  hush(true);
  const ada = await openTab('ada', url); const bo = await openTab('bo', url); const eve = await openTab('eve', url);
  bo.store.addContact('carol', 'close'); bo.store.sendMessage('carol', 'bo', 'bo-only text');
  bo.store.recordPingToHistory({ type: 'status', channelId: 'c', sentAt: '2026-01-01', expiresAt: '2030-01-01', content: 'bo-only ping' });
  ada.store.addContact('dave', 'close'); ada.store.sendMessage('dave', 'ada', 'ada-only text');
  ada.store.sendMessage('bo', 'ada', 'before, from ada'); bo.store.sendMessage('ada', 'bo', 'before, from bo');
  // The same link sent to two people reaches both.
  const link = 'https://example.org/shared';
  for (const to of ['carol', 'ada']) {
    const ref = bo.store.addAsset(`link-${to}`, { type: 'link', url: link, title: `Title for ${to}`, sharedInThread: to, sharedAt: '2026-01-01' });
    bo.store.sendMessage(to, 'bo', `link for ${to}`, ref);
  }
  await connectTabs(ada, bo); await settle(); hush(false);
  ok('B1 earlier messages from both sides end up on both', same(ada, bo, 'ada', 'bo') && thread(ada, 'ada', 'bo').length === 3, text(ada, 'ada', 'bo'));
  const linked = thread(ada, 'ada', 'bo').find((m) => m.content === 'link for ada');
  ok('B1 a link arrives with its message', ada.store.getAsset(linked?.assetRef)?.url === link && ada.store.getAsset(linked?.assetRef)?.title === 'Title for ada', ada.store.getAsset(linked?.assetRef)?.title);

  hush(true);
  ada.store.sendMessage('bo', 'ada', 'live from ada'); bo.store.sendMessage('ada', 'bo', 'live from bo');
  bo.store.sendMessage('carol', 'bo', 'bo-only later'); ada.store.sendMessage('dave', 'ada', 'ada-only later');
  await settle(); hush(false);
  ok('B2 live messages arrive both ways, once each', same(ada, bo, 'ada', 'bo') && thread(ada, 'ada', 'bo').length === 5);
  ok('B3 other threads, contacts and pings stay on their own device',
    !/bo-only|carol/.test(stored(ada)) && !/ada-only|dave/.test(stored(bo)) && !ada.store.doc.store.pendingStructs && !bo.store.doc.store.pendingStructs);
  ok('B3 each contact list is unchanged apart from the new contact', contacts(ada).join() === 'dave,bo' && contacts(bo).join() === 'carol,ada', `${contacts(ada)} / ${contacts(bo)}`);

  hush(true);
  await connectTabs(eve, ada);
  eve.store.sendMessage('ada', 'eve', 'eve to ada'); bo.store.sendMessage('ada', 'bo', 'bo still live'); ada.store.sendMessage('bo', 'ada', 'ada still live');
  await settle(); hush(false);
  ok('B4 a second connection leaves the first one working', text(ada, 'ada', 'bo').includes('bo still live') && text(bo, 'ada', 'bo').includes('ada still live') && text(ada, 'ada', 'eve') === 'eve to ada');
  ok('B4 …and passes nothing from one to the other', [...eve.store.threadsMap.keys()].join() === 'ada:eve' && contacts(eve).join() === 'ada' && !/bo-only|ada-only|from bo|still live/.test(stored(eve)));

  hush(true);
  const count = thread(bo, 'ada', 'bo').length;
  const fromBo = thread(bo, 'ada', 'bo').filter((m) => m.senderId === 'bo').length;
  ada.store.doc.transact(() => ada.store.threadsMap.delete('ada:bo')); await settle();
  const kept = thread(bo, 'ada', 'bo').length === count;
  await connectTabs(ada, bo); await settle(); hush(false);
  ok('B5 deleting one copy does not touch the other', kept);
  ok('B5 reconnecting brings back the other person\'s messages', thread(ada, 'ada', 'bo').length === fromBo && thread(bo, 'ada', 'bo').length === count, `${thread(ada, 'ada', 'bo').length} of ${fromBo}`);

  hush(true);
  eve.relay.disconnect(); await settle();
  ada.store.sendMessage('eve', 'ada', 'sent into the gap'); await settle();
  const onlyEveEnded = !ada.relay.isLiveWith('eve') && ada.relay.isLiveWith('bo');
  ada.store.sendMessage('eve', 'ada', 'written while apart');
  eve.relay.connect(); await until(() => eve.relay.getConnectionState() === 'registered');
  await connectTabs(eve, ada); await settle(); hush(false);
  ok('B6 when one person leaves, only their session ends', onlyEveEnded);
  ok('B6 messages written while apart arrive on the next connection', text(eve, 'ada', 'eve') === 'eve to ada | sent into the gap | written while apart', text(eve, 'ada', 'eve'));

  hush(true);
  bo.store.removeContact('ada'); bo.store.sendMessage('ada', 'bo', 'after removal'); await settle();
  ada.store.sendMessage('bo', 'ada', 'to someone who removed me'); await settle(); hush(false);
  ok('B7 a removed contact gets nothing more', !stored(ada).includes('after removal') && !bo.relay.isLiveWith('ada'));
  ok('B7 …and nothing more from them is added', !stored(bo).includes('to someone who removed me'));

  // A peer that does not follow the rules.
  hush(true);
  const pat = await rawClient(url, '@pat');
  pat.send({ type: 'CONNECTION_REQUEST', fromHandle: '@pat', toHandle: '@bo', requestId: 'p1' });
  await until(() => bo.events.some(([e, d]) => e === 'connection_request' && d.requestId === 'p1'));
  bo.store.addContact('pat', 'contact'); bo.relay.acceptConnectionRequest('p1', '@pat');
  await until(() => pat.got('CONNECTION_ACCEPTED').length > 0);
  pat.send({ type: 'CRDT_SYNC_OFFER', toHandle: '@bo', v: 2, have: [], thread: 'bo:carol', contactId: 'carol', fromHandle: '@carol' });
  const answered = await until(() => pat.got('CRDT_SYNC_ANSWER').length > 0);
  await settle();
  const heard = JSON.stringify(pat.q);
  pat.send({ type: 'CRDT_UPDATE', toHandle: '@bo', v: 2, messages: [
    { ...message('p1'), senderId: 'bo' }, { ...message('p2'), senderId: 'carol', thread: 'bo:carol' }, message('p1', 'changed'),
    { ...message('p3'), link: { url: 'javascript:alert(1)' } },
  ] });
  await settle(); hush(false);
  ok('B8 naming another thread gets nothing from it', answered && !/bo-only|carol/.test(heard), heard.slice(0, 200));
  const fromPat = thread(bo, 'bo', 'pat');
  ok('B8 received messages are recorded as the peer\'s, in the shared thread', fromPat.length === 3 && fromPat.every((m) => m.senderId === 'pat') && !thread(bo, 'bo', 'carol').some((m) => m.messageId === 'p2'));
  ok('B8 a repeated id does not change a message', fromPat.find((m) => m.messageId === 'p1')?.content === 'text of p1');
  ok('B8 a link that is not http or https is dropped', fromPat.length > 0 && !fromPat.some((m) => m.assetRef));

  // Everything that leaves the client, frame by frame.
  hush(true);
  const rec = await rawClient(url, '@rec');
  const rawFrames = []; rec.s.on('message', (m) => rawFrames.push(m.toString()));
  const gus = await openTab('gus', url);
  gus.store.addContact('hal', 'close');
  const shareLink = (to, title) => gus.store.addAsset(`${to}-${title}`, { type: 'link', url: link, title, sharedInThread: to, sharedAt: '2026-01-01' });
  gus.store.sendMessage('hal', 'gus', 'hal-only text', shareLink('hal', 'hal-only title'));
  gus.store.sendMessage('rec', 'gus', 'early', shareLink('rec', 'rec title'));
  rec.send({ type: 'CONNECTION_REQUEST', fromHandle: '@rec', toHandle: '@gus', requestId: 'g1' });
  await until(() => gus.events.some(([e, d]) => e === 'connection_request' && d.requestId === 'g1'));
  gus.store.addContact('rec', 'contact'); gus.relay.acceptConnectionRequest('g1', '@rec');
  await until(() => rec.got('CONNECTION_ACCEPTED').length > 0);
  rec.send({ type: 'CRDT_SYNC_OFFER', toHandle: '@gus', v: 2, have: [] });
  await until(() => rec.got('CRDT_UPDATE').length > 0);
  const quietFrom = rawFrames.length;
  gus.store.sendMessage('hal', 'gus', 'hal-only later'); gus.store.addContact('ivy', 'close'); gus.store.updateContactTier('hal', 'contact'); gus.store.removeContact('ivy');
  gus.store.sendPing('general', 'gus', 'status', 'ping-only text'); gus.store.joinChannel('club'); gus.store.setPreferences({ ...gus.store.defaultPreferences(), guardianHandle: 'hal' });
  shareLink('', 'saved-only title');
  await settle();
  const nothingSent = rawFrames.length === quietFrom;
  gus.store.sendMessage('rec', 'gus', 'late'); await settle();
  // The other direction of the handshake: this client asks.
  gus.relay.disconnect(); await settle(); gus.relay.connect(); await until(() => gus.relay.getConnectionState() === 'registered');
  gus.relay.sendConnectionRequest('@rec').catch(() => {});
  await until(() => rec.got('CONNECTION_REQUEST_INCOMING').length > 0);
  rec.send({ type: 'CONNECTION_ACCEPT', requestId: rec.got('CONNECTION_REQUEST_INCOMING')[0].requestId, fromHandle: '@gus', toHandle: '@rec' });
  await until(() => rec.got('CRDT_SYNC_OFFER').length > 0);
  const held = rec.got('CRDT_UPDATE').flatMap((m) => m.messages.map((x) => x.messageId));
  rec.send({ type: 'CRDT_SYNC_ANSWER', toHandle: '@gus', v: 2, have: [held[0]] }); await settle();
  hush(false);
  const keys = (o) => Object.keys(o).sort().join();
  const frames = rawFrames.map((m) => JSON.parse(m)).filter((m) => m.type.startsWith('CRDT'));
  const shape = { CRDT_SYNC_OFFER: 'fromHandle,have,toHandle,type,v', CRDT_SYNC_ANSWER: 'fromHandle,have,toHandle,type,v', CRDT_UPDATE: 'fromHandle,messages,toHandle,type,v' };
  const sent = frames.flatMap((m) => m.messages ?? []);
  ok('B11 changes outside the shared thread send nothing at all', nothingSent);
  ok('B11 every sync frame has exactly the expected fields', new Set(frames.map((m) => m.type)).size === 3 && frames.every((m) => keys(m) === shape[m.type]), [...new Set(frames.map(keys))].join(' ; '));
  ok('B11 every message has exactly the expected fields', sent.map((m) => m.content).join() === 'early,late,late'
    && sent.every((m) => keys(m) === (m.link ? 'content,link,messageId,sentAt' : 'content,messageId,sentAt')) && sent.filter((m) => m.link).every((m) => keys(m.link) === 'title,url'), [...new Set(sent.map(keys))].join(' ; '));
  ok('B11 a link carries the title given in this thread', sent.find((m) => m.link)?.link.title === 'rec title');
  ok('B11 nothing from elsewhere appears in any frame', !/hal|ivy|-only|club|guardian/.test(rawFrames.join('\n')));
  hush(true); gus.relay.disconnect(); rec.close(); hush(false);

  // A long thread, every message at the composer's limit, in a three-byte script.
  hush(true);
  const zed = await openTab('zed', url); const yan = await openTab('yan', url);
  yan.store.doc.transact(() => yan.store.getOrCreateThread('zed').push(
    Array.from({ length: 3000 }, (_, i) => ({ ...message(`y${i}`, '世'.repeat(2000)), senderId: 'yan' }))));
  await connectTabs(zed, yan);
  const whole = await until(() => thread(zed, 'yan', 'zed').length === 3000, 15000);
  hush(false);
  ok('B9 a thread of 3,000 full-length messages arrives whole', whole && zed.relay.isRelayConnected() && yan.relay.isRelayConnected(), String(thread(zed, 'yan', 'zed').length));

  // Saved threads that do not include this user's handle.
  hush(true);
  const wes = await openTab('wes', url);
  wes.store.sendMessage('ada', 'wes', 'own text');
  wes.store.doc.transact(() => {
    const other = new wes.Y.Array(); wes.store.threadsMap.set('bo:carol', other);
    other.push([{ ...message('o1', 'unrelated text'), senderId: 'bo', assetRef: 'o-link' }]);
    wes.store.assetsMap.set('o-link', { type: 'link', url: 'https://example.org/unrelated', sharedInThread: 'carol', sharedAt: '' });
  });
  // An update whose predecessor never arrived can never be applied.
  const gap = new wes.Y.Doc(); gap.getMap('threads').set('x:y', 'first');
  const before = wes.Y.encodeStateVector(gap); gap.getMap('threads').set('x:z', 'unrelated leftovers');
  wes.Y.applyUpdate(wes.store.doc, wes.Y.encodeStateAsUpdate(gap, before));
  wes.store.backfillTrustGraphFromThreads();
  const found = wes.store.getUnusedData();
  const exported = JSON.stringify(wes.store.exportLocalState().threads);
  await wes.store.deleteUnusedData(); hush(false);
  ok('B10 such a thread is counted, left out of the export, and adds no contact', found.threads === 1 && found.unreadable && !exported.includes('unrelated') && exported.includes('own text') && contacts(wes).join() === 'ada', contacts(wes).join());
  ok('B10 deleting it removes its text and links, and keeps the user\'s own', !stored(wes).includes('unrelated') && wes.store.getUnusedData().threads === 0 && !wes.store.getUnusedData().unreadable && text(wes, 'ada', 'wes') === 'own text');

  hush(true);
  for (const t of [ada, bo, eve, zed, yan, wes]) t.relay.disconnect();
  pat.close(); srv.kill(); await sleep(100); hush(false);
}

let failed = false;
try { await part1(); await part2(); await part3(); await part4(); }
catch (err) { hush(false); failed = true; console.error('test run aborted:', err); }
finally { rmSync(work, { recursive: true, force: true }); }

for (const [s, n, d] of results) console.log(`${s}  ${n}${d ? `  — ${d}` : ''}`);
const fails = results.filter(([s]) => s === 'FAIL').length;
console.log(`\n${results.filter(([s]) => s === 'PASS').length} passed, ${fails} failed`);
process.exit(failed || fails ? 1 : 0);
