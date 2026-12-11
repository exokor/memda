'use strict';
// @test-inputs: ../adapters/imessage.js ../lib/service-alert-store.js ../lib/imessage/chat-db-reader.js
//
// A health probe whose code means "this platform has no chat.db
// at all" is not a fault the owner can act on. lib/imessage/chat-db-reader.js
// returns { ok: false, code: 'not_darwin' } off macOS (probeChatDb, platform !==
// 'darwin'); before this fix buildHealthReporter() turned that into the permanent
// service alert "iMessage history unavailable (not_darwin): …" on every
// Linux/Windows box. A not_darwin result adds no alert AND clears any
// alert a previous run left. An eperm and every other code behave as today.

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { buildHealthReporter, NOT_APPLICABLE_CODES, IMessageAdapter } = require('../adapters/imessage');
const alerts = require('../lib/service-alert-store');
const { probeChatDb } = require('../lib/imessage/chat-db-reader');
const chatDbServe = require('../lib/imessage/chat-db-serve');
const { buildChatDbFixture } = require('./fixtures/imessage-chat-db');

// One tick is enough: clearAlerts()/addAlert() resolve synchronously for this
// synchronous fake kvStore, so the reporter's floating promise has settled.
const flush = () => new Promise((resolve) => setImmediate(resolve));

function fakeKvStore(seed = []) {
  let value = seed.length ? JSON.stringify(seed) : '';
  return {
    getKv: () => value,
    setKv: (_key, next) => { value = next; },
    read: () => (value ? JSON.parse(value) : []),
  };
}

describe('not_darwin is platform-inapplicable, never an alert', () => {
  it('the reader classifies a non-darwin platform as not_darwin', () => {
    assert.equal(NOT_APPLICABLE_CODES.has('not_darwin'), true);
    const probe = probeChatDb({ platform: 'linux' });
    assert.equal(probe.ok, false);
    assert.equal(probe.code, 'not_darwin');
  });

  it('adds no service alert for a not_darwin probe', async () => {
    const kv = fakeKvStore();
    const calls = [];
    const report = buildHealthReporter(kv, {
      addServiceAlert: async (store, alert) => { calls.push(alert); },
      clearServiceAlerts: async () => {},
    });

    report({ available: false, code: 'not_darwin', reason: 'chat.db not reachable' });
    await flush();

    assert.deepEqual(calls, [], 'a platform-inapplicable code must not raise an alert');
    assert.deepEqual(kv.read(), [], 'nothing written to the alert store');
  });

  it('clears an existing imessage alert and leaves other services alone', async () => {
    const kv = fakeKvStore([
      { id: 'imessage:no_full_disk_access:1', service: 'imessage', type: 'no_full_disk_access', message: 'stale' },
      { id: 'ctm:unreachable:1', service: 'ctm', type: 'unreachable', message: 'keep me' },
    ]);
    const report = buildHealthReporter(kv);

    report({ available: false, code: 'not_darwin' });
    await flush();

    const remaining = kv.read();
    assert.equal(remaining.some((row) => row.service === 'imessage'), false, 'the imessage alert is cleared');
    assert.deepEqual(remaining.map((row) => row.service), ['ctm'], 'unrelated alerts survive');
  });

  it('is a no-op (no add, no clear) when the probe is healthy', async () => {
    const kv = fakeKvStore([
      { id: 'imessage:no_full_disk_access:1', service: 'imessage', type: 'no_full_disk_access', message: 'keep' },
    ]);
    let cleared = 0;
    let added = 0;
    const report = buildHealthReporter(kv, {
      addServiceAlert: async () => { added += 1; },
      clearServiceAlerts: async () => { cleared += 1; },
    });

    report({ available: true, code: null });
    report(undefined);
    await flush();

    assert.equal(added, 0);
    assert.equal(cleared, 0, 'a healthy probe must not clear the alert store');
    assert.equal(kv.read().length, 1);
  });
});

describe('eperm and other codes behave exactly as today', () => {
  it('raises the Full Disk Access alert for eperm', async () => {
    const kv = fakeKvStore();
    const report = buildHealthReporter(kv, { fdaGuidance: () => ({ hint: 'Grant Full Disk Access.' }) });

    report({ available: false, code: 'eperm', reason: 'EACCES' });
    await flush();

    const rows = kv.read();
    assert.equal(rows.length, 1);
    assert.equal(rows[0].service, 'imessage');
    assert.equal(rows[0].type, 'no_full_disk_access');
    assert.equal(rows[0].message, 'Grant Full Disk Access.');
  });

  it('the default eperm text is the shared registry guidance, never an "add Memda" instruction', async () => {
    const registry = require('@memda/shared/macos-permissions');
    const kv = fakeKvStore();
    const report = buildHealthReporter(kv);

    report({ available: false, code: 'eperm', reason: 'EACCES' });
    await flush();

    const rows = kv.read();
    assert.equal(rows.length, 1);
    assert.equal(rows[0].message, registry.guidanceFor('fda'), 'the default FDA alert is the registry text');
    assert.doesNotMatch(rows[0].message, /add Memda/i, 'the old hand-typed instruction is gone');
  });

  it('raises the generic unavailable alert for a code that is not platform-inapplicable', async () => {
    const kv = fakeKvStore();
    const report = buildHealthReporter(kv);

    report({ available: false, code: 'missing', reason: 'chat.db not found' });
    await flush();

    const rows = kv.read();
    assert.equal(rows.length, 1);
    assert.equal(rows[0].service, 'imessage');
    assert.equal(rows[0].type, 'no_full_disk_access');
    assert.match(rows[0].message, /iMessage history unavailable \(missing\): chat\.db not found/);
  });

  it('uses the real service-alert-store default clear path end to end', async () => {
    const kv = fakeKvStore();
    // Seed through the store itself, then let the default-bound reporter clear it.
    await alerts.addServiceAlert(kv, { service: 'imessage', type: 'no_full_disk_access', message: 'seed' });
    assert.equal(alerts.getServiceAlerts(kv).length, 1);

    buildHealthReporter(kv)({ available: false, code: 'not_darwin' });
    await flush();

    assert.deepEqual(alerts.getServiceAlerts(kv), []);
  });
});

// SSH path: a chat.db the local node cannot open (EPERM) is read through an
// `ssh localhost` child running chat-db-serve.js — here a fake fdaSpawn whose child is an
// in-process duplex wired to chat-db-serve's own handler over a fixture sqlite db. No ssh runs.
describe('the EPERM open falls back to the ssh chat-db-serve path', () => {
  let dir;
  let fixtureDb;

  before(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-imessage-ssh-'));
    const { encodeAttributedBodyForTest } = require('../lib/imessage/typedstream-text');
    const rows = [
      { rowid: 1, guid: 'ssh-1', text: 'hello over ssh', date: 700000000, handle_id: 1, chatRowid: 10 },
      { rowid: 2, guid: 'ssh-2', text: 'second', date: 700000100, handle_id: 1, chatRowid: 10 },
      // typedstream-only row: its attributed_body crosses the JSON line as a Buffer and must be
      // revived on the client side, or resolveText() cannot decode it.
      { rowid: 3, guid: 'ssh-3', text: null, attributedBody: encodeAttributedBodyForTest('typed over ssh'), date: 700000200, handle_id: 1, chatRowid: 10 },
    ];
    const chats = [{ rowid: 10, guid: 'chat-dm', chat_identifier: '+15555550100', participantHandleRowids: [1] }];
    const handles = [{ rowid: 1, id: '+15555550100', service: 'iMessage' }];
    fixtureDb = buildChatDbFixture({ dir, rows, chats, handles }).db;
  });

  after(() => {
    fixtureDb.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  // A child_process.spawn-shaped object whose stdin lines feed chat-db-serve's handler and whose
  // stdout carries its replies: the whole JSON-lines protocol, in this process.
  function fakeServeChild(db) {
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    const child = new EventEmitter();
    child.stdin = stdin;
    child.stdout = stdout;
    child.stderr = stderr;
    child.killed = false;
    child.kill = () => { child.killed = true; child.emit('exit', 0); return true; };
    chatDbServe.serve({ db, input: stdin, output: stdout });
    return child;
  }

  function epermReader() {
    const reader = require('../lib/imessage/chat-db-reader');
    return {
      ...reader,
      probeChatDb: () => ({ ok: false, path: '/blocked/chat.db', code: 'eperm', detail: 'operation not permitted' }),
      openChatDb: () => {
        const err = new Error('operation not permitted');
        err.code = 'EPERM';
        throw err;
      },
    };
  }

  it('answers selectMessagesAfter through the fake ssh child and reports via:ssh', async () => {
    const child = fakeServeChild(fixtureDb);
    let spawnCalls = 0;
    const adapter = new IMessageAdapter({
      dbPath: '/blocked/chat.db',
      platform: 'darwin',
      reader: epermReader(),
      fdaSsh: {
        probe: async () => ({ ok: true, reason: 'ok' }),
        spawn: () => { spawnCalls += 1; return child; },
      },
    });

    const memories = await adapter.poll(null, {});
    assert.equal(spawnCalls, 1, 'exactly one long-lived child is spawned');
    assert.deepEqual(memories.map((m) => m.source_id), ['ssh-1', 'ssh-2', 'ssh-3']);
    assert.equal(memories[0].content, 'hello over ssh');
    assert.equal(memories[2].content, 'typed over ssh', 'the attributed_body Buffer survived the JSON line');
    assert.equal(adapter.cursorState().health.available, true);
    assert.equal(adapter.cursorState().health.via, 'ssh');

    adapter.close();
    assert.equal(child.killed, true, 'close() kills the ssh child');
  });

  it('with the ssh probe fda_denied, today\'s EPERM error path is unchanged', async () => {
    let spawnCalls = 0;
    const adapter = new IMessageAdapter({
      dbPath: '/blocked/chat.db',
      platform: 'darwin',
      reader: epermReader(),
      fdaSsh: {
        probe: async () => ({ ok: false, reason: 'fda_denied' }),
        spawn: () => { spawnCalls += 1; return fakeServeChild(fixtureDb); },
      },
    });

    const memories = await adapter.poll(null, {});
    assert.deepEqual(memories, []);
    assert.equal(spawnCalls, 0, 'a failed probe never spawns the child');
    assert.equal(adapter.cursorState().health.available, false);
    assert.equal(adapter.cursorState().health.code, 'eperm');
    assert.equal(adapter.cursorState().health.via, undefined);
    adapter.close();
  });

  it('reconcile() classifies a failed open but never raises the one-time health alert', async () => {
    let healthCalls = 0;
    const adapter = new IMessageAdapter({
      dbPath: '/blocked/chat.db',
      platform: 'darwin',
      reader: epermReader(),
      onHealth: () => { healthCalls += 1; },
      fdaSsh: { probe: async () => ({ ok: false, reason: 'fda_denied' }), spawn: () => { throw new Error('must not spawn'); } },
    });

    const result = await adapter.reconcile({});
    assert.deepEqual(result, { tombstoned: 0, updated: 0, scanned: 0 });
    assert.equal(healthCalls, 0, 'reconcile never raises the alert (poll owns it)');
    assert.equal(adapter.cursorState().health.available, false);
    assert.equal(adapter.cursorState().health.code, 'eperm');
    adapter.close();
  });

  it('SshChatDbClient restarts the child after an unexpected exit and stops restarting after close', () => {
    const { SshChatDbClient } = require('../adapters/imessage');
    // A deterministic scheduler the test drives itself: the restart is an event the test fires, not a
    // delay it sleeps through. `active` holds the timers not yet cleared, so the test can assert the
    // client holds no pending restart after close().
    function makeClient() {
      const active = new Set();
      const children = [];
      const spawn = () => {
        const child = new EventEmitter();
        child.stdin = new PassThrough();
        child.stdout = new PassThrough();
        child.stderr = new PassThrough();
        child.killed = false;
        child.kill = () => { child.killed = true; };
        children.push(child);
        return child;
      };
      const client = new SshChatDbClient({
        spawn, nodePath: '/n', dbPath: '/db', scriptPath: '/s.js',
        setTimeout: (fn) => { const timer = { fn, unref() {} }; active.add(timer); return timer; },
        clearTimeout: (timer) => { if (timer) active.delete(timer); },
      });
      const fire = () => { const [timer] = active; active.delete(timer); timer.fn(); };
      return { client, active, children, fire };
    }

    // An exit schedules exactly one restart; firing it spawns the replacement, and close() kills it.
    const a = makeClient();
    assert.equal(a.children.length, 1);
    a.children[0].emit('exit', 1); // the child died on its own
    assert.equal(a.active.size, 1, 'an unexpected exit schedules one restart');
    a.fire(); // the restart timer fires
    assert.equal(a.children.length, 2, 'a replacement child is spawned after the exit');
    a.client.close();
    assert.equal(a.children[1].killed, true, 'close() kills the live child');

    // A restart still pending at close() is cleared, and a stale timer that fires anyway cannot respawn.
    const b = makeClient();
    b.children[0].emit('exit', 1);
    assert.equal(b.active.size, 1, 'an unexpected exit schedules one restart');
    const [stale] = b.active;
    b.client.close();
    assert.equal(b.active.size, 0, 'close() clears the pending restart');
    const count = b.children.length;
    stale.fn(); // the timer fires after close
    assert.equal(b.children.length, count, 'a closed client never restarts again');
  });
});
