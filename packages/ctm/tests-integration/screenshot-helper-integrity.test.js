'use strict';

// Regression coverage for the clobbered-helper incident:
// the real ~/.local/bin/ctm-screen-auth Swift helper got clobbered with the literal 14-byte test
// fixture "fake-png-bytes" because (1) ensureScreenRecordingAuthBinary trusted any EXISTING binary
// that was merely newer than its Swift source — never checking the bytes were a real Mach-O — and
// (2) the execFile mock in screenshot-inflight.test.js wrote its fixture to the last argument of
// ANY intercepted call, including the bridge-mode auth preflight invocation whose last argument is
// the real helper path (not a tmp file).
//
// This file:
//   (1) unit-tests the new corruption check (`_isScreenAuthBinaryValid`) in isolation — a
//       "fake-png-bytes" file is invalid, a real compiled Mach-O is valid;
//   (2) unit-tests `ensureScreenRecordingAuthBinary` end-to-end — a corrupted-but-newer binary is
//       recompiled regardless of mtime (with the "helper corrupted" log), a valid-and-newer binary
//       is left alone;
//   (3) drives the full mocked handleScreenshot flow through the bridge-mode auth call (cold
//       verdict cache, so the auth preflight execFile actually fires) and asserts the helper path
//       on disk is byte-for-byte unchanged afterward.
//
// HARD SAFETY RULE: this must NEVER touch the real ~/.local/bin/ctm-screen-auth. `process.env.HOME`
// is pointed at a throwaway mkdtemp directory in the top-level before() hook, BEFORE api-prompts.js
// is first required there, so every os.homedir()-derived path in that module (including the
// module-level SCREEN_AUTH_BINARY const) resolves inside the fake home for this test file's process
// lifetime. The mutation lives in the hook — never at module top level — so it cannot leak into
// other files sharing a `node --test` process; after() restores HOME/CTM_DATA_DIR exactly.

const assert = require('node:assert/strict');
const { test, before, after } = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const cp = require('node:child_process');

const FAKE_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-screenshot-fakehome-'));
const TEST_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-screenshot-helper-data-'));

let api;
let ownerClient;
let sessionEvents;
let HELPER_PATH;
let __originalHome;
let __originalCtmDataDir;

before(() => {
  __originalHome = process.env.HOME;
  __originalCtmDataDir = process.env.CTM_DATA_DIR;
  process.env.HOME = FAKE_HOME;
  process.env.CTM_DATA_DIR = TEST_DATA_DIR;

  api = require('../api-prompts');
  ownerClient = require('../db-owner-client');
  ({ sessionEvents } = require('../server-state'));

  fs.mkdirSync(ownerClient.raw.DEFAULT_IMAGES_DIR, { recursive: true });

  // Recomputed with the SAME formula api-prompts.js just used when it captured SCREEN_AUTH_BINARY
  // at require-time (os.homedir() reads process.env.HOME on POSIX, which was set just above).
  HELPER_PATH = path.join(os.homedir(), '.local', 'bin', 'ctm-screen-auth');

  assert.equal(os.homedir(), FAKE_HOME, 'sanity: os.homedir() must honor the faked HOME in this test process');
  assert.ok(HELPER_PATH.startsWith(FAKE_HOME), 'HELPER_PATH must resolve inside the fake HOME, never the real one');
});

// Env-independent: derived only from __dirname.
const SWIFT_SOURCE = path.join(__dirname, '..', 'bin', 'ctm-screen-auth.swift');

after(() => {
  ownerClient.configureOwnerMutations(null);
  if (__originalHome === undefined) delete process.env.HOME;
  else process.env.HOME = __originalHome;
  if (__originalCtmDataDir === undefined) delete process.env.CTM_DATA_DIR;
  else process.env.CTM_DATA_DIR = __originalCtmDataDir;
  try { fs.rmSync(FAKE_HOME, { recursive: true, force: true }); } catch {}
  try { fs.rmSync(TEST_DATA_DIR, { recursive: true, force: true }); } catch {}
});

function writeHelperBytes(buf) {
  fs.mkdirSync(path.dirname(HELPER_PATH), { recursive: true });
  fs.writeFileSync(HELPER_PATH, buf);
}

// Compiles a real, valid ctm-screen-auth binary into the fake HOME so tests can assert the
// "valid binary" branch against actual Mach-O bytes rather than a synthetic stand-in.
function compileRealHelperOnce() {
  fs.mkdirSync(path.dirname(HELPER_PATH), { recursive: true });
  cp.execFileSync('swiftc', ['-O', '-o', HELPER_PATH, SWIFT_SOURCE, '-framework', 'CoreGraphics'], { timeout: 60000 });
}

// Declared in tests/platform-skips.json:
// release mode accepts this skip only because the manifest names these exact tests.
const DARWIN_ONLY = { skip: process.platform !== 'darwin' && 'darwin-only: compiles a Swift Mach-O screen-recording helper (swiftc, CoreGraphics)' };

// --- (1) _isScreenAuthBinaryValid unit tests --------------------------------

test('_isScreenAuthBinaryValid rejects the corrupted helper bytes ("fake-png-bytes", 14 bytes)', async () => {
  writeHelperBytes('fake-png-bytes');
  const result = await api._isScreenAuthBinaryValid(HELPER_PATH);
  assert.equal(result.valid, false);
  assert.equal(result.size, 14);
});

test('_isScreenAuthBinaryValid rejects a large-enough file with no Mach-O magic', async () => {
  writeHelperBytes(Buffer.alloc(8192, 0x41)); // > 4KB but not a Mach-O header
  const result = await api._isScreenAuthBinaryValid(HELPER_PATH);
  assert.equal(result.valid, false);
  assert.equal(result.size, 8192);
});

test('_isScreenAuthBinaryValid accepts a real compiled Mach-O helper (>4KB + magic)', DARWIN_ONLY, async () => {
  compileRealHelperOnce();
  const stat = fs.statSync(HELPER_PATH);
  assert.ok(stat.size > 4096, 'compiled helper should be well over 4KB');
  const result = await api._isScreenAuthBinaryValid(HELPER_PATH);
  assert.equal(result.valid, true);
  assert.equal(result.size, stat.size);
});

test('_isScreenAuthBinaryValid accepts a synthetic fat/universal magic header (0xCAFEBABE)', async () => {
  const buf = Buffer.alloc(4096 + 16, 0);
  buf.writeUInt32BE(0xcafebabe, 0); // FAT_MAGIC, native byte order on disk (big-endian header)
  writeHelperBytes(buf);
  const result = await api._isScreenAuthBinaryValid(HELPER_PATH);
  assert.equal(result.valid, true);
});

// --- (2) ensureScreenRecordingAuthBinary end-to-end ------------------------

test('ensureScreenRecordingAuthBinary recompiles a corrupted-but-newer helper (does not trust mtime alone)', DARWIN_ONLY, async () => {
  writeHelperBytes('fake-png-bytes');
  // Make the corrupted file NEWER than the swift source — this is exactly the regression condition
  // that made the old mtime-only check report helper=ok forever.
  const future = new Date(Date.now() + 60_000);
  fs.utimesSync(HELPER_PATH, future, future);
  const srcStat = fs.statSync(SWIFT_SOURCE);
  const binStatBefore = fs.statSync(HELPER_PATH);
  assert.ok(binStatBefore.mtimeMs > srcStat.mtimeMs, 'corrupted file must be newer than the source (the regression condition)');

  const originalError = console.error;
  const logged = [];
  console.error = (...args) => { logged.push(args.join(' ')); };
  let result;
  try {
    result = await api.ensureScreenRecordingAuthBinary();
  } finally {
    console.error = originalError;
  }

  assert.equal(result.ok, true);
  assert.equal(result.compiled, true, 'a corrupted binary must be recompiled even though it was "newer"');
  assert.ok(logged.some((l) => /\[screenshot\] helper corrupted \(size=14\) — recompiling/.test(l)),
    `expected a "helper corrupted" log line, got: ${JSON.stringify(logged)}`);

  const after_ = await api._isScreenAuthBinaryValid(HELPER_PATH);
  assert.equal(after_.valid, true, 'the helper on disk must be a real, valid binary after recompiling');
});

test('ensureScreenRecordingAuthBinary trusts a VALID newer-than-source helper (no needless recompile)', DARWIN_ONLY, async () => {
  compileRealHelperOnce();
  const future = new Date(Date.now() + 60_000);
  fs.utimesSync(HELPER_PATH, future, future);
  const before = fs.statSync(HELPER_PATH);

  const result = await api.ensureScreenRecordingAuthBinary();

  assert.equal(result.ok, true);
  assert.equal(result.compiled, false, 'a valid, newer-than-source binary must NOT be recompiled');
  const afterStat = fs.statSync(HELPER_PATH);
  assert.equal(afterStat.mtimeMs, before.mtimeMs, 'the binary on disk must be untouched');
});

// --- (3) Full mocked handleScreenshot flow through bridge-mode auth --------

function makeReq(url = '/api/screenshot') {
  return { url };
}
function makeRes() {
  return {
    status: 0,
    headers: null,
    body: null,
    writeHead(status, headers) { this.status = status; this.headers = headers; },
    end(value) { this.body = value ? JSON.parse(value) : null; },
  };
}

// Same fix as tests/screenshot-inflight.test.js's successfulCaptureExec, restated here so this
// file's regression is self-contained: only write the fixture when the intercepted call's last
// arg is plainly a screenshot tmp file. EVERY other intercepted execFile call (auth preflight
// probes, the bridge auth invocation — both of which pass SCREEN_AUTH_BINARY as their last arg)
// gets a canned "granted" stdout and must never touch that path.
function isScreenshotTmpFileArg(tmpFile) {
  return typeof tmpFile === 'string'
    && path.dirname(tmpFile) === ownerClient.raw.DEFAULT_IMAGES_DIR
    && /^screenshot-\d+\.png$/.test(path.basename(tmpFile));
}
function mockExecFile(cmd, args, opts, cb) {
  const tmpFile = args[args.length - 1];
  if (!isScreenshotTmpFileArg(tmpFile)) {
    setTimeout(() => cb(null, 'granted', ''), 5);
    return;
  }
  setTimeout(() => {
    fs.writeFileSync(tmpFile, 'fake-png-bytes');
    cb(null, '', '');
  }, 5);
}

test('bridge-mode auth preflight (cold verdict cache) never writes to the real helper binary path', DARWIN_ONLY, async () => {
  compileRealHelperOnce();
  const originalBytes = fs.readFileSync(HELPER_PATH);
  assert.ok(originalBytes.length > 4096, 'precondition: a real compiled helper is on disk');

  // A fake (never-executed — execFile is mocked below) ctm-disclaim so screenshotResponsibleContext
  // takes the bridge path. Its content is irrelevant; only its existence is checked.
  const disclaimPath = path.join(os.homedir(), '.local', 'bin', 'ctm-disclaim');
  fs.mkdirSync(path.dirname(disclaimPath), { recursive: true });
  fs.writeFileSync(disclaimPath, '#!/bin/sh\nexit 0\n', { mode: 0o755 });

  // Cold verdict cache: do NOT prime _rememberScreenAccessGranted — this forces
  // requestScreenRecordingAccess to actually spawn the bridge-mode auth invocation
  // (`[realNode, '-e', SCRIPT, SCREEN_AUTH_BINARY]`), the exact call the incident clobbered.
  api._resetScreenAccessVerdictCache();
  api._resetScreenshotInFlightForTest();

  const originalExecFile = cp.execFile;
  let execFileCallCount = 0;
  cp.execFile = (cmd, args, opts, cb) => { execFileCallCount++; mockExecFile(cmd, args, opts, cb); };

  const restoreSave = (() => {
    // The hotkey path no longer uses a file-path save helper; with no
    // imageSaveRunner wired, saveImageViaOwner falls through to db.saveImageDecoupled, so the
    // owner-mutation interceptor keys on that instead. The returned shape is what the path
    // broadcasts; only its presence matters to this test (it proves no real DB write happened).
    ownerClient.configureOwnerMutations((action) => {
      assert.equal(action, 'saveImageDecoupled');
      return Promise.resolve({ id: 999, filename: 'screenshot-helper-test.png', mimeType: 'image/png' });
    });
    return () => ownerClient.configureOwnerMutations(null);
  })();

  let notifyCount = 0;
  const onNotify = () => { notifyCount++; };
  sessionEvents.on('screenshot-captured', onNotify);

  try {
    const ctx = await api.screenshotResponsibleContext();
    // Precondition check: if the dev machine genuinely can't bridge (e.g. no darwin), this test's
    // premise (auth preflight over the bridge) doesn't apply — skip rather than false-fail.
    if (!ctx.useBridge) {
      return;
    }

    const res = makeRes();
    await api.handleScreenshot(makeReq(), res);

    assert.equal(res.status, 201, `expected a successful capture, got ${res.status}: ${JSON.stringify(res.body)}`);
    assert.ok(execFileCallCount >= 2,
      'expected at least the auth preflight AND the capture command to run through execFile');

    const bytesAfter = fs.readFileSync(HELPER_PATH);
    assert.deepEqual(bytesAfter, originalBytes,
      'the real ctm-screen-auth helper binary must be byte-for-byte unchanged after the bridge-mode auth call');
  } finally {
    sessionEvents.off('screenshot-captured', onNotify);
    restoreSave();
    cp.execFile = originalExecFile;
    api._resetScreenshotInFlightForTest();
    api._resetScreenAccessVerdictCache();
  }
});

// --- (4) the dev/test capture fixture -----------
//
// A dev/test host with no Screen Recording grant (a Linux box, a headless runner) can prove the whole
// hotkey pickup path by pointing CTM_SCREENSHOT_CAPTURE_FIXTURE at a PNG: the capture COPIES that
// file into the capture tmp path instead of running screencapture, and the Screen Recording preflight
// is skipped. On every other instance role (primary, installed, unknown) the env is ignored outright,
// so a live owner box can never be talked into capturing a file of someone else's choosing.

const FIXTURE_PNG = path.join(FAKE_HOME, 'capture-fixture.png');
const FIXTURE_PNG_BYTES = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/p9sAAAAASUVORK5CYII=',
  'base64',
);
const FIXTURE_ENV_KEYS = ['CTM_DEV_INSTANCE', 'NODE_ENV', 'CTM_SCREENSHOT_CAPTURE_FIXTURE'];

// The env is set INSIDE a test and restored in that same test's finally (H-1: never at module top
// level), so one case's instance role can never leak into the next.
async function withFixtureEnv(values, fn) {
  const saved = new Map(FIXTURE_ENV_KEYS.map((key) => [key, process.env[key]]));
  for (const key of FIXTURE_ENV_KEYS) {
    if (values[key] === undefined) delete process.env[key];
    else process.env[key] = values[key];
  }
  try {
    return await fn();
  } finally {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

test('a dev/test fixture grants the capture BEFORE the Screen Recording grant probe', () => {
  // This host is Linux, where the preflight probe has no work to do, so the SKIP itself is pinned by
  // the order in the source: the fixture branch must short-circuit to "granted" ahead of
  // requestScreenRecordingAccess, with the darwin cache check demoted to the else-if behind it.
  // The pinned spelling is api-prompts.js's module-scope destructured binding, deliberately not an
  // inline `require('.../lib/env-flags').screenshotCaptureFixture()`: a call to a non-accessor member
  // of a canonical env-flags object reads as a possible mutation and would drop that file's accessor
  // reads, orphaning its CTM_IMPORT_ACTIVE_SLICE ownership row (tools/stabilization-flag-accessors.js).
  const src = fs.readFileSync(path.join(__dirname, '..', 'api-prompts.js'), 'utf8');
  const fixtureGrant = src.indexOf("if (screenshotCaptureFixture()) access = { verdict: 'granted', cached: true }");
  const probe = src.indexOf('access = await requestScreenRecordingAccess(captureContext);');
  assert.notEqual(fixtureGrant, -1, 'the preflight must consult the dev/test capture fixture');
  assert.notEqual(probe, -1, 'the Screen Recording preflight probe must still exist');
  assert.ok(fixtureGrant < probe, 'the fixture must be granted before the grant probe (fixture ⇒ no preflight)');
  assert.match(src, /else if \(process\.platform === 'darwin' && _cachedScreenAccessGranted\(captureContext\)\) \{/,
    'the warm darwin cache check must remain the else-if branch behind the fixture');
});

test('on the dev role the capture command copies the fixture PNG with the current node', async () => {
  fs.writeFileSync(FIXTURE_PNG, FIXTURE_PNG_BYTES);
  const outFile = path.join(FAKE_HOME, 'capture-out.png');
  await withFixtureEnv({ CTM_DEV_INSTANCE: '1', NODE_ENV: 'production', CTM_SCREENSHOT_CAPTURE_FIXTURE: FIXTURE_PNG }, async () => {
    // Bridge context on purpose: the fixture must win over the macOS bridge AND over plain
    // screencapture — neither can run on a host with no Screen Recording grant.
    const cmd = api.screenshotCaptureCommand(outFile, { useBridge: true, disclaim: '/does/not/exist', realNode: '/does/not/exist' });
    assert.equal(cmd.cmd, process.execPath, 'the fixture runs under the current node');
    assert.equal(cmd.cmdArgs[0], '-e');
    assert.equal(cmd.cmdArgs[2], FIXTURE_PNG);
    assert.equal(cmd.cmdArgs[3], outFile);
    // Run the returned command for real: node:fs is portable, so the capture deterministically
    // produces the fixture bytes — the whole point on a non-darwin host.
    cp.execFileSync(cmd.cmd, cmd.cmdArgs, { timeout: 30000 });
    assert.deepEqual(fs.readFileSync(outFile), FIXTURE_PNG_BYTES);
  });
});

test('NODE_ENV=test is the other dev/test role the fixture is honoured on', async () => {
  fs.writeFileSync(FIXTURE_PNG, FIXTURE_PNG_BYTES);
  await withFixtureEnv({ CTM_DEV_INSTANCE: undefined, NODE_ENV: 'test', CTM_SCREENSHOT_CAPTURE_FIXTURE: FIXTURE_PNG }, async () => {
    const cmd = api.screenshotCaptureCommand(path.join(FAKE_HOME, 'capture-out-2.png'), {});
    assert.equal(cmd.cmd, process.execPath);
    assert.equal(cmd.cmdArgs[2], FIXTURE_PNG);
  });
});

test('the fixture is ignored on every non-dev/test role (primary, installed, unknown)', async () => {
  fs.writeFileSync(FIXTURE_PNG, FIXTURE_PNG_BYTES);
  await withFixtureEnv({ CTM_DEV_INSTANCE: undefined, NODE_ENV: 'production', CTM_SCREENSHOT_CAPTURE_FIXTURE: FIXTURE_PNG }, async () => {
    assert.equal(require('../lib/env-flags').screenshotCaptureFixture(), '',
      'the reader must return "" off the dev/test role, however readable the file is');
    const bridged = api.screenshotCaptureCommand('/tmp/x.png', { useBridge: true, disclaim: '/d', realNode: '/n' });
    assert.equal(bridged.cmd, '/d', 'the bridge command must be untouched');
    assert.ok(!bridged.cmdArgs.includes(FIXTURE_PNG), 'the fixture path must not reach the capture command');
    const direct = api.screenshotCaptureCommand('/tmp/x.png', {});
    assert.equal(direct.cmd, '/usr/sbin/screencapture');
    assert.deepEqual(direct.cmdArgs, ['-i', '/tmp/x.png']);
  });
});

test('a missing or unreadable fixture path is ignored (never an empty capture)', async () => {
  await withFixtureEnv({ CTM_DEV_INSTANCE: '1', CTM_SCREENSHOT_CAPTURE_FIXTURE: path.join(FAKE_HOME, 'no-such-fixture.png') }, async () => {
    assert.equal(require('../lib/env-flags').screenshotCaptureFixture(), '');
    assert.equal(api.screenshotCaptureCommand('/tmp/x.png', {}).cmd, '/usr/sbin/screencapture');
  });
  fs.mkdirSync(path.join(FAKE_HOME, 'fixture-dir.png'), { recursive: true });
  await withFixtureEnv({ CTM_DEV_INSTANCE: '1', CTM_SCREENSHOT_CAPTURE_FIXTURE: path.join(FAKE_HOME, 'fixture-dir.png') }, async () => {
    assert.equal(require('../lib/env-flags').screenshotCaptureFixture(), '', 'a directory is not a readable PNG');
  });
});

test('a dev/test fixture capture runs end-to-end with the fixture as its only capture child', async () => {
  fs.writeFileSync(FIXTURE_PNG, FIXTURE_PNG_BYTES);
  await withFixtureEnv({ CTM_DEV_INSTANCE: '1', NODE_ENV: 'production', CTM_SCREENSHOT_CAPTURE_FIXTURE: FIXTURE_PNG }, async () => {
    api._resetScreenshotInFlightForTest();
    api._resetScreenAccessVerdictCache();

    const originalExecFile = cp.execFile;
    const calls = [];
    cp.execFile = (cmd, args, opts, cb) => { calls.push({ cmd, args }); return originalExecFile(cmd, args, opts, cb); };

    const restoreSave = (() => {
      ownerClient.configureOwnerMutations((action) => {
        assert.equal(action, 'saveImageDecoupled');
        return Promise.resolve({ id: 1001, filename: 'screenshot-fixture-test.png', mimeType: 'image/png' });
      });
      return () => ownerClient.configureOwnerMutations(null);
    })();

    try {
      const res = makeRes();
      await api.handleScreenshot(makeReq(), res);
      assert.equal(res.status, 201, `expected a successful capture, got ${res.status}: ${JSON.stringify(res.body)}`);
      const captureCalls = calls.filter((call) => isScreenshotTmpFileArg(call.args[call.args.length - 1]));
      assert.equal(captureCalls.length, 1, 'exactly one capture child ran');
      assert.equal(captureCalls[0].cmd, process.execPath, 'the capture child is the fixture copy');
      assert.equal(captureCalls[0].args[captureCalls[0].args.length - 2], FIXTURE_PNG);
    } finally {
      cp.execFile = originalExecFile;
      restoreSave();
      api._resetScreenshotInFlightForTest();
      api._resetScreenAccessVerdictCache();
      try { fs.rmSync(path.join(FAKE_HOME, 'fixture-dir.png'), { recursive: true, force: true }); } catch {}
    }
  });
});

// --- (5) the recent-capture ring + the failure broadcasts -------------
//
// The ring (`lib/screenshot-recent.js`) is what makes a capture survive a page that missed the
// broadcast; the two broadcasts are what make a permission refusal and a busy collision VISIBLE. Both
// are driven here off a real capture, using the shared fixture so a Linux CI box exercises the same
// code path a macOS hub does. The mount is the module singleton the capture path writes, so the ack
// in the capture case must be read back through it, not through a private copy.

const { Readable } = require('node:stream');
const recentRing = require('../lib/screenshot-recent');

function bodyStream(payload) {
  return Readable.from([Buffer.from(JSON.stringify(payload))]);
}

test('a real fixture capture is listed by GET /api/screenshot/recent and retired by ack', async () => {
  fs.writeFileSync(FIXTURE_PNG, FIXTURE_PNG_BYTES);
  await withFixtureEnv({ CTM_DEV_INSTANCE: '1', NODE_ENV: 'production', CTM_SCREENSHOT_CAPTURE_FIXTURE: FIXTURE_PNG }, async () => {
    api._resetScreenshotInFlightForTest();
    api._resetScreenAccessVerdictCache();

    const captured = [];
    const onCaptured = (result) => captured.push(result);
    sessionEvents.on('screenshot-captured', onCaptured);
    const filename = `screenshot-ring-${process.pid}.png`;
    const restoreSave = (() => {
      ownerClient.configureOwnerMutations((action) => {
        assert.equal(action, 'saveImageDecoupled');
        return Promise.resolve({ id: 2001, filename, mimeType: 'image/png' });
      });
      return () => ownerClient.configureOwnerMutations(null);
    })();

    try {
      const res = makeRes();
      await api.handleScreenshot(makeReq(), res);
      assert.equal(res.status, 201, `expected a successful fixture capture, got ${res.status}: ${JSON.stringify(res.body)}`);
      assert.equal(captured.length, 1, 'the capture was broadcast to open sockets');
      assert.ok(recentRing._recentHotkeyCaptures().some((capture) => capture.filename === filename),
        'the ring remembers the hotkey capture for a page that missed the broadcast');

      // The pull a reconnecting/refreshing page uses: GET /api/screenshot/recent.
      const getRes = makeRes();
      recentRing.handleScreenshotRecent({}, getRes);
      assert.equal(getRes.status, 200);
      assert.ok(getRes.body.captures.some((capture) => capture.filename === filename),
        'the unopened capture is handed back');

      // POST /api/screenshot/recent/:filename/ack retires it — it must not resurface.
      const ackRes = makeRes();
      await recentRing.handleScreenshotRecentAck(bodyStream({ action: 'opened' }), ackRes,
        { pathname: `/api/screenshot/recent/${filename}/ack` });
      assert.equal(ackRes.status, 200);
      assert.deepEqual(ackRes.body, { ok: true });
      assert.ok(!recentRing._recentHotkeyCaptures().some((capture) => capture.filename === filename),
        'an acked capture is gone from the ring');
    } finally {
      sessionEvents.off('screenshot-captured', onCaptured);
      restoreSave();
      api._resetScreenshotInFlightForTest();
      api._resetScreenAccessVerdictCache();
    }
  });
});

test('a capture the OS refuses on Screen Recording emits screenshot-failed {kind:permission}, never a captured event', async () => {
  fs.writeFileSync(FIXTURE_PNG, FIXTURE_PNG_BYTES);
  await withFixtureEnv({ CTM_DEV_INSTANCE: '1', NODE_ENV: 'production', CTM_SCREENSHOT_CAPTURE_FIXTURE: FIXTURE_PNG }, async () => {
    api._resetScreenshotInFlightForTest();
    api._resetScreenAccessVerdictCache();

    const failed = [];
    const captured = [];
    const onFailed = (frame) => failed.push(frame);
    const onCaptured = (result) => captured.push(result);
    sessionEvents.on('screenshot-failed', onFailed);
    sessionEvents.on('screenshot-captured', onCaptured);

    const originalExecFile = cp.execFile;
    // The fixture preflight is granted, so the capture child is the fixture copy; make it fail with
    // the exact OS message that means "no Screen Recording grant" (isScreenRecordingPermissionError).
    cp.execFile = (cmd, args, opts, cb) => {
      if (isScreenshotTmpFileArg(args[args.length - 1])) {
        setTimeout(() => cb(new Error('screencapture: not authorized to capture the screen'), '', ''), 5);
        return;
      }
      setTimeout(() => cb(null, 'granted', ''), 5);
    };

    try {
      const res = makeRes();
      await api.handleScreenshot(makeReq(), res);
      assert.equal(res.status, 403, `expected a 403 permission verdict, got ${res.status}: ${JSON.stringify(res.body)}`);
      assert.equal(res.body.error, 'Screen Recording permission required');
      assert.equal(captured.length, 0, 'a refused capture is never broadcast as captured');
      assert.equal(failed.length, 1, 'exactly one failure frame is broadcast');
      assert.equal(failed[0].kind, 'permission');
      assert.equal(failed[0].file, null);
      assert.ok(failed[0].permission && typeof failed[0].permission.hint === 'string' && failed[0].permission.hint.length > 0,
        'the frame carries the permission payload the page shows as a card');
      assert.equal(failed[0].error, res.body.error, 'the frame names the same error the response does');
    } finally {
      sessionEvents.off('screenshot-failed', onFailed);
      sessionEvents.off('screenshot-captured', onCaptured);
      cp.execFile = originalExecFile;
      api._resetScreenshotInFlightForTest();
      api._resetScreenAccessVerdictCache();
    }
  });
});

test('an Esc-cancelled selection (400) emits nothing at all', async () => {
  fs.writeFileSync(FIXTURE_PNG, FIXTURE_PNG_BYTES);
  await withFixtureEnv({ CTM_DEV_INSTANCE: '1', NODE_ENV: 'production', CTM_SCREENSHOT_CAPTURE_FIXTURE: FIXTURE_PNG }, async () => {
    api._resetScreenshotInFlightForTest();
    api._resetScreenAccessVerdictCache();

    const events = [];
    const record = (frame) => events.push(frame);
    sessionEvents.on('screenshot-failed', record);
    sessionEvents.on('screenshot-captured', record);

    const originalExecFile = cp.execFile;
    // Interactive capture exits 0 when the user presses Esc, writing no file → the "cancelled" path.
    cp.execFile = (cmd, args, opts, cb) => {
      if (isScreenshotTmpFileArg(args[args.length - 1])) { setTimeout(() => cb(null, '', ''), 5); return; }
      setTimeout(() => cb(null, 'granted', ''), 5);
    };

    try {
      const res = makeRes();
      await api.handleScreenshot(makeReq(), res);
      assert.equal(res.status, 400, `expected the cancelled verdict, got ${res.status}: ${JSON.stringify(res.body)}`);
      assert.equal(res.body.error, 'Screenshot cancelled');
      assert.deepEqual(events, [], 'a cancelled selection is silent — no captured and no failed frame');
    } finally {
      sessionEvents.off('screenshot-failed', record);
      sessionEvents.off('screenshot-captured', record);
      cp.execFile = originalExecFile;
      api._resetScreenshotInFlightForTest();
      api._resetScreenAccessVerdictCache();
    }
  });
});
