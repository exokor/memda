'use strict';

// A handed-off session host exits with process.exit(HOST_HANDOFF_EXIT_CODE), which skips the
// headless close() that seals each painted-row stretch. begin() therefore seals every paused session's stretch ('painted-seal')
// BEFORE the manifest is written and the successor spawned (the successor loads the log at create), and an abort reopens what it
// sealed ('painted-reopen') before the PTY reads resume. One case drives createHandoff with a fake headless; another drives the real
// headless-term-service ops.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { createHandoff, writeHandoffManifest } = require('../lib/host-handoff');
const { waitFor } = require('../../../tools/wait-for');

let root;
test.before(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-handoff-seal-')); });
test.after(() => { fs.rmSync(root, { recursive: true, force: true }); });

// One handoff over `ids` sessions. Every event lands in `events` in the order it happened.
function harness(ids, { childPid = 4242, failSpawn = false } = {}) {
  const events = [];
  const replies = [];
  const sent = [];
  const manifestPath = path.join(root, `manifest-${ids.join('-')}-${failSpawn ? 'fail' : 'ok'}.json`);
  const headless = {
    handleMessage(msg) {
      events.push(`${msg.type}:${msg.sessionId}`);
      // the seal is a queued async op (store flush): it resolves on a later turn
      return new Promise((resolve) => setImmediate(() => {
        events.push(`${msg.type}-resolved:${msg.sessionId}:manifest=${fs.existsSync(manifestPath)}`);
        resolve();
      }));
    },
  };
  const sessions = ids.map((sessionId, i) => ({
    sessionId, cols: 80, rows: 24, seq: 0,
    ptyProcess: { pid: 9000 + i, fd: 30 + i, pause: () => events.push(`pause:${sessionId}`), resume: () => events.push(`resume:${sessionId}`) },
  }));
  let child = null;
  const handoff = createHandoff({
    hostId: 'host-test', workerPath: '/nonexistent/worker.js', controlSocketPath: path.join(root, 'control.sock'),
    listSessions: () => sessions,
    serialize: async () => ({ data: '', cols: 80, rows: 24 }),
    headless,
    send: (m) => sent.push(m),
    spawnSuccessor: (opts) => {
      events.push(`spawn:manifest=${fs.existsSync(opts.manifestPath)}`);
      child = new EventEmitter();
      if (failSpawn) setImmediate(() => child.emit('error', Object.assign(new Error('spawn failed'), { code: 'ENOENT' })));
      else child.pid = childPid;
      return child;
    },
  });
  const reply = (m) => replies.push(m);
  return { events, replies, sent, manifestPath, handoff, reply, child: () => child };
}

test('every painted-seal resolves before the manifest is written and before the successor is spawned', async () => {
  const h = harness(['sess-a', 'sess-b']);
  assert.equal(h.handoff.intercept({ type: 'handoff', handoffId: 'h1', successorSocketPath: path.join(root, 'succ.sock'), manifestPath: h.manifestPath }, h.reply), true);
  await waitFor(() => h.replies.some((m) => m.type === 'handoff-spawned'), { intervalMs: 5, label: 'handoff-spawned' });

  const seals = h.events.filter((e) => e.startsWith('painted-seal'));
  // The seals are issued in parallel now, so both are queued before either resolves -- and both
  // resolve before the manifest exists. The ordering guarantee that matters (no seal outstanding when the
  // manifest is written) is asserted below, on the spawn event.
  assert.deepEqual(seals, [
    'painted-seal:sess-a', 'painted-seal:sess-b',
    'painted-seal-resolved:sess-a:manifest=false', 'painted-seal-resolved:sess-b:manifest=false',
  ], 'both seals are issued before either resolves, and each resolves while no manifest exists');
  const spawnAt = h.events.indexOf('spawn:manifest=true');
  assert.ok(spawnAt > h.events.indexOf('painted-seal-resolved:sess-b:manifest=false'), 'spawned after the last seal resolved');
  assert.ok(h.events.indexOf('painted-seal:sess-a') > h.events.indexOf('pause:sess-b'), 'sealed after every PTY read paused');
  assert.equal(h.events.filter((e) => e.startsWith('painted-reopen')).length, 0, 'nothing is reopened on success');
  assert.deepEqual(h.replies.find((m) => m.type === 'handoff-spawned').sessionIds, ['sess-a', 'sess-b']);

  // tidy: the fake successor has no real process behind it, so drop its pid before the abort (which would SIGKILL a live pid)
  h.child().pid = 0;
  h.handoff.intercept({ type: 'handoff-abort', handoffId: 'h1', reason: 'test-done' }, h.reply);
  assert.equal(h.handoff.isActive(), false);
});

test('a handoff that aborts after the seal (the successor fails to spawn) reopens each sealed session before its PTY reads resume', async () => {
  const h = harness(['sess-c'], { failSpawn: true });
  h.handoff.intercept({ type: 'handoff', handoffId: 'h2', successorSocketPath: path.join(root, 'succ2.sock'), manifestPath: h.manifestPath }, h.reply);
  await waitFor(() => h.sent.some((m) => m.type === 'handoff-aborted'), { intervalMs: 5, label: 'handoff-aborted' });
  assert.match(h.sent.find((m) => m.type === 'handoff-aborted').reason, /^successor-error:ENOENT$/);
  await waitFor(() => h.events.some((e) => e.startsWith('painted-reopen-resolved:sess-c')), { intervalMs: 5, label: 'reopen resolved' });

  const sealResolved = h.events.indexOf('painted-seal-resolved:sess-c:manifest=false');
  const reopen = h.events.indexOf('painted-reopen:sess-c');
  const resume = h.events.indexOf('resume:sess-c');
  assert.ok(sealResolved >= 0 && reopen > sealResolved, 'reopened after it was sealed');
  assert.ok(resume > reopen, 'the reopen is queued before the PTY reads resume');
  assert.equal(fs.existsSync(h.manifestPath), false, 'the abort removed the manifest');
  assert.equal(h.sent.filter((m) => m.type === 'host-error').length, 0);
});

test('a deadline that lands mid-seal still reopens the session being sealed, and nothing is spawned', async () => {
  const events = [];
  const sent = [];
  let releaseSeal;
  const headless = {
    handleMessage(msg) {
      events.push(`${msg.type}:${msg.sessionId}`);
      if (msg.type === 'painted-seal') return new Promise((resolve) => { releaseSeal = resolve; });
      return Promise.resolve();
    },
  };
  const handoff = createHandoff({
    hostId: 'host-test', workerPath: '/nonexistent/worker.js', controlSocketPath: path.join(root, 'control.sock'),
    listSessions: () => [{ sessionId: 'sess-d', cols: 80, rows: 24, ptyProcess: { pid: 9100, fd: 40, pause() {}, resume: () => events.push('resume:sess-d') } }],
    serialize: async () => ({ data: '', cols: 80, rows: 24 }),
    headless, send: (m) => sent.push(m),
    spawnSuccessor: () => { events.push('spawn'); throw new Error('must not spawn'); },
  });
  handoff.intercept({ type: 'handoff', handoffId: 'h3', deadlineMs: 20, successorSocketPath: path.join(root, 'succ3.sock'), manifestPath: path.join(root, 'manifest-h3.json') }, (m) => sent.push(m));
  await waitFor(() => sent.some((m) => m.type === 'handoff-aborted'), { intervalMs: 5, label: 'deadline abort' });
  assert.equal(sent.find((m) => m.type === 'handoff-aborted').reason, 'deadline');
  assert.deepEqual(events.slice(0, 3), ['painted-seal:sess-d', 'painted-reopen:sess-d', 'resume:sess-d'], 'the in-flight seal is reopened (the headless op queue runs it after the seal)');
  releaseSeal();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(events.includes('spawn'), false);
  assert.equal(fs.existsSync(path.join(root, 'manifest-h3.json')), false);
});

// The real headless service. The painted store is a temp directory, never the real data dir.
test('painted-seal seals and releases the recorder; painted-reopen rebuilds it from the sealed log', async () => {
  const svc = require('../lib/headless-term-service');
  const { createPaintedRowStore } = require('../lib/painted-row-store');
  svc.bindHeadlessTerminalService({ postMessage: () => {} });
  const storeDir = path.join(root, 'painted');
  const store = createPaintedRowStore({ dir: storeDir, setTimer: () => null, clearTimer: () => {} });
  svc._setPaintedRowStoreForTests(store);
  const id = 'handoff-seal-real';
  try {
    await svc.handleMessage({ type: 'create', sessionId: id, cols: 40, rows: 6 });
    const entry = svc.getOrCreate(id);
    const before = entry.painted;
    assert.ok(before, 'a created session records painted rows');
    // a fullscreen screen the recorder adopts (the observe runs on the settled trailing edge)
    await svc.handleMessage({ type: 'feed', sessionId: id, data: '\x1b[?1049h\x1b[H' + ['alpha', 'beta', 'gamma', 'delta', 'epsilon'].join('\r\n') });
    await waitFor(() => entry.painted && entry.painted.stats().samples > 0, { intervalMs: 5, label: 'recorder observed the alt screen' });

    await svc.handleMessage({ type: 'painted-seal', sessionId: id });
    assert.equal(entry.painted, null);
    assert.equal(entry.paintedLog, null);
    assert.equal(entry.paintedSealedForHandoff, true);
    const files = fs.readdirSync(path.join(storeDir, id)).filter((name) => /^stretch-\d+\.jsonl$/.test(name));
    const text = files.map((name) => fs.readFileSync(path.join(storeDir, id, name), 'utf8')).join('');
    assert.match(text, /"op":"seal"[^\n]*"reason":"close"/, 'the live stretch was sealed (reason close) with its last screen');

    await svc.handleMessage({ type: 'painted-reopen', sessionId: id });
    assert.ok(entry.painted && entry.painted !== before, 'a new recorder');
    assert.ok(entry.paintedLog);
    assert.equal(entry.paintedSealedForHandoff, false);
    assert.equal(entry.paintedRowCache, null);
    await entry.painted.loaded();
    assert.ok(entry.painted.stats().stretches >= 2, 'it loaded the sealed stretch');

    const again = entry.painted;
    await svc.handleMessage({ type: 'painted-reopen', sessionId: id });
    assert.equal(entry.painted, again, 'a reopen without a handoff seal is a no-op');
    await svc.handleMessage({ type: 'painted-seal', sessionId: 'no-such-session' });   // unknown session: resolves, no throw
  } finally {
    await svc.handleMessage({ type: 'destroy', sessionId: id });
    svc._setPaintedRowStoreForTests(null);
    await store.close();
  }
});

// restore() feeds a live full-screen CLAUDE's mirror with the stale normal-buffer prefix dropped, and
// every other agent (codex) verbatim. Restore builds HandedOffPty over real fds, so the module is
// swapped for a fake (cache-scoped, the pattern tests-integration/host-socket-protocol.test.js uses).
test('restore() drops the stale normal prefix for a Claude entry and feeds codex verbatim', async () => {
  const ptyPath = require.resolve('../lib/handed-off-pty');
  const hhPath = require.resolve('../lib/host-handoff');
  const savedPty = require.cache[ptyPath];
  const savedHh = require.cache[hhPath];
  class FakePty { constructor({ pid }) { this.pid = pid; } resume() {} resize() {} }
  require.cache[ptyPath] = { id: ptyPath, filename: ptyPath, loaded: true, exports: { HandedOffPty: FakePty } };
  delete require.cache[hhPath];
  let freshCreateHandoff;
  try { ({ createHandoff: freshCreateHandoff } = require('../lib/host-handoff')); } finally {
    delete require.cache[hhPath];
    if (savedHh) require.cache[hhPath] = savedHh;
    if (savedPty) require.cache[ptyPath] = savedPty; else delete require.cache[ptyPath];
  }

  const sent = [];
  const feeds = [];
  const handoff = freshCreateHandoff({
    hostId: 'host-seal', workerPath: '/nonexistent/worker.js', controlSocketPath: path.join(root, 'seal.sock'),
    listSessions: () => [], serialize: async () => ({ data: '', cols: 80, rows: 24 }),
    mirrorStatus: async () => null,
    headless: { handleMessage: async (m) => { if (m.type === 'feed') feeds.push(m); } },
    send: (m) => sent.push(m),
    spawnSuccessor: () => { throw new Error('must not spawn'); },
  });
  // An alt-active seed whose normal prefix is the stale residue the live mirror carries.
  const seed = '❯ stale\r\n\x1b[?2004h\x1b[?1049h\x1b[Hlive picture';
  const entry = (sessionId, pid, cmd) => ({
    sessionId, pid, fdIndex: 3, cols: 80, rows: 24, seq: 0, cmd, cwd: '/tmp', name: 'xterm-256color',
    outputEpoch: '', mirrorSeed: { data: seed },
  });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-seal-'));
  const manifestPath = writeHandoffManifest(dir, 'old', [entry('claude-s', 7001, 'claude'), entry('codex-s', 7002, 'codex')]);
  const realKill = process.kill;
  process.kill = (pid, sig) => ((pid === 7001 || pid === 7002) && sig === 0 ? true : realKill.call(process, pid, sig));
  try {
    assert.equal(await handoff.restore(manifestPath, { adopt: () => {}, markInvalid: (e, err) => assert.fail(err.message) }), 2);
  } finally { process.kill = realKill; }
  await waitFor(() => feeds.length >= 2, { intervalMs: 5, label: 'both seed feeds' });

  const claudeFeed = feeds.find((m) => m.sessionId === 'claude-s');
  const codexFeed = feeds.find((m) => m.sessionId === 'codex-s');
  assert.equal(claudeFeed.data, '\x1b[?2004h\x1b[?1049h\x1b[Hlive picture',
    'the Claude entry is fed with the stale normal prefix dropped, modes kept');
  assert.equal(codexFeed.data, seed, 'every other agent is fed verbatim');
  assert.equal(claudeFeed.seed, true, 'the feed is still the restore seed');
  await waitFor(() => sent.filter((m) => m.type === 'host-diagnostic' && m.event === 'host-handoff-mirror-restored').length >= 2,
    { intervalMs: 5, label: 'two mirror-restored diagnostics' });
  const claudeDiag = sent.find((m) => m.type === 'host-diagnostic' && m.event === 'host-handoff-mirror-restored' && m.sessionId === 'claude-s');
  assert.equal(claudeDiag.details.normalPrefixBytesDropped, '❯ stale\r\n\x1b[?2004h'.length - '\x1b[?2004h'.length,
    'the dropped count is reported on the existing diagnostic (prefix length minus the modes kept out of it)');
  fs.rmSync(dir, { recursive: true, force: true });
});
