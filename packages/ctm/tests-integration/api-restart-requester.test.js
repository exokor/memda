'use strict';

// A primary restart must name its requester or does not
// happen. This exercises the thin POST /api/restart/memda handler
// (lib/api/worktrees.js apiRestartMemda) directly -- not over a real socket, never
// touching a real ~/.memda ledger (CTM_RESTART_LEDGER_PATH points at a temp dir) --
// and asserts a bare call is rejected with 409 before memdaSupervisor.apiRestart is
// ever invoked, while a header- or clientId-identified call proceeds and is ledgered.

const { describe, it, beforeEach, afterEach, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const worktreesApi = require('../lib/api/worktrees');
const { readRestartLedgerEntries } = require('../lib/restart-ledger');

function fakeRes() {
  return {
    statusCode: null,
    body: null,
    writeHead(code) { this.statusCode = code; },
    end(body) { this.body = body; },
  };
}

describe('POST /api/restart/memda requires an attributed requester', () => {
  let dir;
  let filePath;
  let originalLedgerPath;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-restart-memda-'));
    filePath = path.join(dir, 'restart-ledger.jsonl');
    originalLedgerPath = process.env.CTM_RESTART_LEDGER_PATH;
    process.env.CTM_RESTART_LEDGER_PATH = filePath;
  });

  afterEach(() => {
    if (originalLedgerPath === undefined) delete process.env.CTM_RESTART_LEDGER_PATH;
    else process.env.CTM_RESTART_LEDGER_PATH = originalLedgerPath;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('a bare POST (no header, no clientId) gets 409 and never reaches memdaSupervisor.apiRestart', () => {
    let supervisorCalled = false;
    worktreesApi.configure({ memdaSupervisor: { apiRestart: () => { supervisorCalled = true; } } });

    const req = { url: '/api/restart/memda?token=abc', headers: {}, socket: { remoteAddress: '127.0.0.1' } };
    const res = fakeRes();
    worktreesApi.apiRestartMemda(req, res);

    assert.equal(res.statusCode, 409);
    const parsed = JSON.parse(res.body);
    assert.equal(parsed.error, 'restart_requester_required');
    assert.match(parsed.hint, /X-CTM-Restart-Requester/);
    assert.equal(supervisorCalled, false, 'the UI restart button behavior must never be reached unattributed');

    const [entry] = readRestartLedgerEntries({ filePath });
    assert.equal(entry.requester.source, 'rejected');
    assert.equal(entry.requester.remoteAddress, '127.0.0.1');
  });

  it('a POST with the X-CTM-Restart-Requester header proceeds and is ledgered with the peer fields', () => {
    let supervisorCalled = false;
    worktreesApi.configure({ memdaSupervisor: { apiRestart: () => { supervisorCalled = true; } } });

    const req = {
      url: '/api/restart/memda?token=abc',
      headers: { 'x-ctm-restart-requester': 'example pid=42 tty=no-tty', 'user-agent': 'restart-ctm.sh' },
      socket: { remoteAddress: '127.0.0.1' },
    };
    const res = fakeRes();
    worktreesApi.apiRestartMemda(req, res);

    assert.equal(supervisorCalled, true, 'an attributed restart still delegates to memdaSupervisor.apiRestart');
    assert.equal(res.statusCode, null, 'the handler itself writes no response on the accepted path');

    const [entry] = readRestartLedgerEntries({ filePath });
    assert.equal(entry.reason, 'memda_restart');
    assert.equal(entry.requester.user, 'example');
    assert.equal(entry.requester.remoteAddress, '127.0.0.1');
    assert.equal(entry.requester.userAgent, 'restart-ctm.sh');
  });

  it('a POST with a UI clientId (the button, before this change sent none) also proceeds', () => {
    let supervisorCalled = false;
    worktreesApi.configure({ memdaSupervisor: { apiRestart: () => { supervisorCalled = true; } } });

    const req = {
      url: '/api/restart/memda?token=abc&clientId=web-client-9',
      headers: {},
      socket: { remoteAddress: '127.0.0.1' },
    };
    const res = fakeRes();
    worktreesApi.apiRestartMemda(req, res);

    assert.equal(supervisorCalled, true);
    const [entry] = readRestartLedgerEntries({ filePath });
    assert.equal(entry.requester.source, 'ui');
    assert.equal(entry.requester.clientId, 'web-client-9');
  });
});

// ---------------------------------------------------------------------------
// Folded into this
// lib/api/worktrees.js route host (tests-integration is at its file-count ceiling): CTM's S.telemetry
// was a no-op stub, so the update banner's prompt-shown POST never reached the collector. The real
// POST /api/updates/telemetry route -> the real forwarder (lib/ctm-telemetry-forward.js) -> a
// recording stand-in for the Memda telemetry module the repair bridge loads.
// ---------------------------------------------------------------------------
const { Readable } = require('node:stream');
const { createCtmTelemetryForward } = require('../lib/ctm-telemetry-forward');

function recordingMemdaTelemetry() {
  const calls = [];
  return {
    calls,
    track: (event, props) => calls.push(['track', event, props]),
    trackFunnelStep: (step, options) => calls.push(['funnel', step, options]),
    flush: async () => { calls.push(['flush']); },
  };
}

// The CTM route: POST /api/updates/telemetry, through the real API router (registered once).
let routesRegistered = false;
async function postUpdateTelemetry(telemetry, body) {
  const { dispatchApi } = require('../lib/api-router');
  worktreesApi.configure({ telemetry, updateState: {} });
  if (!routesRegistered) { worktreesApi.register(); routesRegistered = true; }
  const req = Readable.from([Buffer.from(JSON.stringify(body), 'utf8')]);
  req.method = 'POST';
  req.headers = { 'content-type': 'application/json' };
  let resolveDone;
  const done = new Promise((resolve) => { resolveDone = resolve; });
  const res = {
    statusCode: 0,
    writeHead(status) { this.statusCode = status; },
    setHeader() {},
    end(text) { resolveDone({ status: this.statusCode, body: JSON.parse(String(text)) }); },
  };
  const handled = await dispatchApi(req, res, new URL('http://127.0.0.1/api/updates/telemetry'));
  assert.equal(handled, true, 'the route is registered');
  return done;
}

test('the banner prompt-shown POST produces a Memda funnel upgrade_prompt_shown event', async () => {
  // As wired in server/init/04.js: the Memda module resolves at call time, once the bridge exists.
  const S = { memdaRepairTelemetry: null };
  const memda = recordingMemdaTelemetry();
  const forward = createCtmTelemetryForward({
    getTelemetry: () => (S.memdaRepairTelemetry ? memda : null),
  });
  // Before the bridge exists (init/04 runs before init/05) every call is a silent no-op.
  forward.trackFunnelStep('upgrade_prompt_shown', { latest: '0.10.8' });
  forward.track('ctm_session', { type: 'shell' });
  await forward.flush();
  assert.deepEqual(memda.calls, []);

  S.memdaRepairTelemetry = { track() {} };
  const reply = await postUpdateTelemetry(forward, {
    event: 'prompt_shown', surface: 'banner', currentVersion: '0.10.7', latestVersion: '0.10.8',
  });
  assert.deepEqual(reply, { status: 200, body: { ok: true } });
  await new Promise((resolve) => setImmediate(resolve));

  const funnel = memda.calls.filter((c) => c[0] === 'funnel');
  assert.deepEqual(funnel, [['funnel', 'upgrade_prompt_shown', { latest: '0.10.8' }]],
    'the step reaches Memda telemetry, keyed by the offered version');
  assert.ok(memda.calls.some((c) => c[0] === 'track' && c[1] === 'ctm_update_ui_prompt_shown'),
    'the CTM update event is forwarded too');
  assert.ok(memda.calls.some((c) => c[0] === 'flush'), 'a funnel step is flushed at once');

  memda.calls.length = 0;
  await postUpdateTelemetry(forward, { event: 'action', surface: 'banner', action: 'later', currentVersion: '0.10.7', latestVersion: '0.10.9' });
  assert.deepEqual(memda.calls.filter((c) => c[0] === 'funnel'), [['funnel', 'upgrade_prompt_dismissed', { latest: '0.10.9' }]]);
});



