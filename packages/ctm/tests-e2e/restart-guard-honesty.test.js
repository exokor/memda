'use strict';

// bin/restart-ctm.sh honesty: the default call is the GUARDED one (409 + blocker list from
// lib/restart-guard.js -> apiRestartCtm); --force is explicit. Proven against a throwaway local
// HTTP server on an ephemeral port — NEVER against the real primary (3456/3457).
// (The dashboard's own restart asks the session guard first: its first POST
// carries NO force, and only an explicit confirm() on a "Blocked:" 409 resends it with force=true.)
//
//   - 'restart-ctm.sh: without --force ...' fails if the script goes back to hardcoding
//     ?force=true unconditionally.
//   - 'restart-ctm.sh: --force ...' fails if --force stops appending ?force=true.
//   - 'index.html: restart is one POST ...' pins the dashboard contract above at the real source
//     location (it fails if the handler moves, if force is hardcoded again, or if the guard prompt
//     is dropped).

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const http = require('node:http');
const { execFile } = require('node:child_process');

const ROOT = path.join(__dirname, '..');
const SCRIPT_PATH = path.join(ROOT, 'bin', 'restart-ctm.sh');
const INDEX_HTML_PATH = path.join(ROOT, 'public', 'index.html');

// ---------------------------------------------------------------------------
// bin/restart-ctm.sh — 409 handling against a throwaway local HTTP server.
//    CTM_PORT already overrides the target port (script line 9: CTM_PORT="${CTM_PORT:-3456}"),
//    so no new env var is needed — this test NEVER touches 3456/3457.
// ---------------------------------------------------------------------------

function startFakeCtmServer({ guardBody, restartOkBody }) {
  const requests = [];
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://localhost');
    requests.push({ pathname: url.pathname, force: url.searchParams.get('force'), method: req.method });
    if (url.pathname === '/api/restart/ctm' && req.method === 'POST') {
      if (url.searchParams.get('force') === 'true') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(restartOkBody));
      } else {
        res.writeHead(409, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(guardBody));
      }
      return;
    }
    if (url.pathname === '/api/health') {
      // Answer healthy immediately so a --force run's _await_health succeeds on its
      // FIRST poll and the script exits 0 before ever reaching the launchd-kickstart
      // fallback (which would shell out to `launchctl kickstart` — never allowed to run
      // for real inside a test, per the project's ctm-primary safety rule).
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  return new Promise((resolve, reject) => {
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({ server, port, requests });
    });
  });
}

function runRestartScript(port, extraArgs = []) {
  // Belt AND braces -- even with the script refusing to kickstart on a
  // non-primary port, this harness shadows launchctl on PATH so no run of this test can
  // ever reach the real com.memda.server job.
  const stubBin = fs.mkdtempSync(path.join(os.tmpdir(), 'restart-guard-honesty-stub-'));
  fs.writeFileSync(path.join(stubBin, 'launchctl'), '#!/bin/bash\necho "STUB launchctl reached: $*" >&2\nexit 1\n', { mode: 0o755 });
  // The script's stable-daemon-node provisioning (tools/ensure-stable-node.js) resolves the app
  // bundles, its marker and the restart ledger from $HOME. With the real $HOME it codesigned the
  // live ~/.memda/bundles apps (8 s idle, past the 60 s budget under load, so the script printed
  // nothing) and appended to the real restart ledger. A throwaway HOME has no bundles, so that
  // step is a no-op, and MEMDA_NO_NOTARIZED_NODE keeps it from downloading Node instead -- the
  // same isolation the sibling restart-ctm.sh harness tests use.
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'restart-guard-honesty-home-'));
  return new Promise((resolve) => {
    execFile(
      'bash',
      [SCRIPT_PATH, ...extraArgs],
      {
        env: {
          ...process.env,
          PATH: `${stubBin}:${process.env.PATH}`, // stub launchctl first -- never the real job
          HOME: home,
          MEMDA_NO_NOTARIZED_NODE: '1',
          CTM_RESTART_LEDGER_PATH: path.join(home, 'restart-ledger.jsonl'),
          CTM_PORT: String(port),
          // This fixture owns only the guarded restart HTTP contract. Dependency
          // integrity has separate coverage; letting the real doctor run here makes
          // an intentionally incomplete sibling worktree abort before the mock server.
          CTM_SKIP_DEPS_PREFLIGHT: '1',
          // The runner gives tests a fake HOME, so the script's stable-daemon-node
          // provisioning (tools/ensure-stable-node.js) finds no cached ~/.memda/notarized-node and
          // DOWNLOADS the notarized Node before printing anything -- over a slow link that exceeds
          // this harness's 60 s kill and the run fails with empty stdout (measured 60,011 ms). A
          // test never downloads a runtime; the existing opt-out keeps this fixture offline.
          MEMDA_NO_NOTARIZED_NODE: '1',
        },
        timeout: 60_000,
      },
      (error, stdout, stderr) => {
        fs.rmSync(home, { recursive: true, force: true });
        fs.rmSync(stubBin, { recursive: true, force: true });
        resolve({ code: error ? (error.code ?? 1) : 0, stdout, stderr });
      }
    );
  });
}

const CANNED_GUARD_BODY = {
  ok: false,
  error: 'Blocked: 1 running/waiting session would be interrupted. Use ?force=true to override, or wait for the blocking work to settle.',
  active_sessions: 1,
  blocking_sessions: [{ id: 'sess-1', label: 'guard-test-blocker-session', status: 'running' }],
  restorable_sessions: 0,
  total_sessions: 1,
};

test('restart-ctm.sh: without --force, a 409 exits non-zero, prints the blocker + hint, and the server sees NO force=true', async () => {
  const { server, port, requests } = await startFakeCtmServer({
    guardBody: CANNED_GUARD_BODY,
    restartOkBody: { ok: true },
  });
  try {
    const { code, stdout } = await runRestartScript(port, []);
    assert.notEqual(code, 0, 'script must exit non-zero on an unresolved 409');
    assert.match(stdout, /guard-test-blocker-session/, 'blocker label must be printed');
    assert.match(stdout, /--force/, 'must hint to re-run with --force');
    const forceRequests = requests.filter((r) => r.force === 'true');
    assert.equal(forceRequests.length, 0, 'server must never see force=true without --force');
    const restartRequests = requests.filter((r) => r.pathname === '/api/restart/ctm');
    assert.equal(restartRequests.length, 1, 'exactly one restart POST expected (no fallback retry loop)');
  } finally {
    server.close();
  }
});

test('restart-ctm.sh: --force appends force=true and the server observes it', async () => {
  const { server, port, requests } = await startFakeCtmServer({
    guardBody: CANNED_GUARD_BODY,
    restartOkBody: { ok: true, message: 'CTM server restarting...' },
  });
  try {
    const { code, stdout } = await runRestartScript(port, ['--force']);
    const forceRequests = requests.filter((r) => r.pathname === '/api/restart/ctm' && r.force === 'true');
    assert.equal(forceRequests.length, 1, 'server must see exactly one force=true restart request');
    assert.equal(code, 0, 'script should report success once /api/health answers healthy');
    assert.match(stdout, /back up/i);
  } finally {
    server.close();
  }
});

// ---------------------------------------------------------------------------
// index.html — the dashboard restart is ONE POST carrying the browser's clientId, latched against a
// double click, and it asks the session guard before forcing (textual: no browser here).
//
// The FIRST request no longer hardcodes
// force=true — that meant the guard which refuses to interrupt running sessions never ran. The handler
// now sends no force; only a GUARD refusal (HTTP 409 whose body.error starts "Blocked:") shows a plain
// confirm() naming the sessions that would be interrupted, and an explicit yes resends the SAME request
// with &force=true. The dialog is a bare confirm(), NOT the removed RestartGuardConfirm component /
// public/js/restart-guard-confirm.js (still asserted absent below).
//
// The behavioural cases for this contract are evaluated out of the live source in
// tests/restart-banner.test.js ("_restartCtm asks the restart guard before forcing"); this test
// pins the same facts statically, at the real source location, so a rename/move cannot silently pass.
// ---------------------------------------------------------------------------

test('index.html: restart is one POST with the browser clientId, a double-click latch, and only a guard refusal forces', () => {
  const html = fs.readFileSync(INDEX_HTML_PATH, 'utf8');
  assert.doesNotMatch(html, new RegExp(['Restart' + 'GuardConfirm', 'restart-guard' + '-confirm'].join('|')));
  assert.equal(fs.existsSync(path.join(ROOT, 'public', 'js', 'restart-guard-confirm.js')), false);
  const start = html.indexOf('async function _restartCtm(');
  assert.ok(start >= 0, '_restartCtm not found');
  const body = html.slice(start, html.indexOf('async function restartAll()', start));
  assert.equal((body.match(/fetch\(/g) || []).length, 1, 'exactly one request');
  // The request is always attributed with the browser's own clientId ...
  assert.match(body, /\/api\/restart\/ctm\?token=\$\{state\.token\}\$\{_restartQuery\(\)\}\$\{force \? '&force=true' : ''\}/,
    'the request carries the clientId and appends force only when the caller asked for it');
  assert.doesNotMatch(body, /_restartQuery\(\)\}&force=true/, 'the first request never hardcodes force=true');
  // The session guard runs BEFORE forcing — a "Blocked:" 409 asks once, names the sessions and
  // resends forced only on an explicit yes; any other refusal keeps its toast and never prompts.
  assert.match(body, /res\.status === 409/, 'a guard refusal is an HTTP 409');
  assert.match(body, /body\.error\.startsWith\('Blocked:'\)/, 'a guard refusal is recognised by its Blocked: prefix');
  assert.match(body, /confirm\(/, 'only the guard refusal asks');
  // The forced retry also
  // keeps the press's waivers (abandonBackup/holdCtx/overrideInhibitors). The sibling behavioural pin
  // (tests/restart-banner.test.js, source facts) was updated to the same call.
  assert.match(body, /return _restartCtm\(true, abandonBackup, holdCtx, overrideInhibitors\)/, 'only the explicit yes resends forced, keeping the waivers');
  for (const fn of ['async function restartAll()', 'async function svcAction(']) {
    const i = html.indexOf(fn);
    assert.ok(i >= 0, fn + ' not found');
    assert.match(html.slice(i, i + 900), /_restartAlreadyInFlight\(\)/, fn + ' must honour the in-flight latch');
  }
  assert.match(html, /id="svc-restart-all"/);
});

test('index.html: the reconnect success block releases the restart in-flight latch', () => {
  const html = fs.readFileSync(INDEX_HTML_PATH, 'utf8');
  const coordinator = html.indexOf('function _getDesktopReconnectCoordinator()');
  const start = html.indexOf('onReconnected: (attempts) =>', coordinator);
  const end = html.indexOf("reconnected('reconnect')", start);
  assert.ok(coordinator >= 0 && start > coordinator && end > start, 'coordinator success block not found');
  assert.match(html.slice(coordinator, start), /const reconnected = onReconnected;/);
  assert.match(html.slice(start, end), /reconnectState\._restarting = false;/);
  // The reconnect site no longer clears the
  // latch with a bare `_setRestartInFlight(false)`; it calls `resolveRestartAfterReconnect()`, which
  // clears the latch AND resolves `ctm.pendingRestart` against the live gate's `last_restart`. Pin the
  // call site here, and pin the latch release one level down (that helper's own `_setRestartInFlight(false)`),
  // so the "a restart that reconnects in place must re-enable the restart buttons" guarantee is kept.
  assert.match(html.slice(start, end), /resolveRestartAfterReconnect\(\)/,
    'a restart that reconnects in place (no reload) must resolve the pending restart');
  const bannerJs = fs.readFileSync(path.join(ROOT, 'public', 'js', 'app', 'restart-banner.js'), 'utf8');
  assert.match(bannerJs, /function resolveRestartAfterReconnect\(\)\s*\{\s*_setRestartInFlight\(false\)/,
    'a restart that reconnects in place (no reload) must re-enable the restart buttons');
});
