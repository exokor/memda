'use strict';

// Coalescing guard for POST /api/screenshot (handleScreenshot, api-prompts.js).
//
// Bug it fixes: interactive `screencapture -i` can't run twice concurrently — a second
// concurrent invocation hard-fails with "screencapture: cannot run two interactive screen
// captures at a time". Under load the crosshair can appear late; the user re-presses the
// hotkey, firing a second POST while the first capture is still in flight, and the second
// one used to spawn its own (doomed) screencapture and 500. Fix: a module-level in-flight
// guard coalesces the second request onto the first's outcome instead of starting a new
// capture, plus a defense-in-depth 409 mapping for the (rarer) case where the collision is
// with a capture CTM didn't itself start (e.g. the user's own Cmd-Shift-4).
//
// Seams used here (see screenshot-verdict-cache.test.js / screenshot-permission.test.js for
// the same pattern already established in this suite):
//   - `_rememberScreenAccessGranted` / a real `screenshotResponsibleContext()` call prime the
//     Screen Recording verdict cache so handleScreenshot's preflight is skipped (warm path),
//     without spawning the real ctm-screen-auth helper per test.
//   - `require('node:child_process').execFile` is destructured FRESH inside handleScreenshot
//     on every call (not captured at module-load time), so reassigning the property here is
//     picked up immediately — the real seam the production code already exposes.
//   - `db-owner-client`'s `configureOwnerMutations` intercepts `saveImageDecoupled` (it's a
//     DB_OWNER_MUTATION_ACTION) so no real sqlite write happens.

const assert = require('node:assert/strict');
const { test, before, after } = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const cp = require('node:child_process');
const { EventEmitter } = require('node:events');

const TEST_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-screenshot-inflight-'));

// CTM_DATA_DIR must be set BEFORE `../db-owner-client` (-> `../db`) is first required:
// DEFAULT_IMAGES_DIR is derived from it at module load. Keeping the mutation in a hook (rather
// than at module top level) stops it leaking into every other file in a shared `node --test`
// process; after() restores it exactly.
let api;
let ownerClient;
let sessionEvents;
let __originalCtmDataDir;

before(() => {
  __originalCtmDataDir = process.env.CTM_DATA_DIR;
  process.env.CTM_DATA_DIR = TEST_DATA_DIR;
  api = require('../api-prompts');
  ownerClient = require('../db-owner-client');
  ({ sessionEvents } = require('../server-state'));
  fs.mkdirSync(ownerClient.raw.DEFAULT_IMAGES_DIR, { recursive: true });
});

after(() => {
  ownerClient.configureOwnerMutations(null);
  if (__originalCtmDataDir === undefined) delete process.env.CTM_DATA_DIR;
  else process.env.CTM_DATA_DIR = __originalCtmDataDir;
  try { fs.rmSync(TEST_DATA_DIR, { recursive: true, force: true }); } catch {}
});

// --- test helpers ---------------------------------------------------------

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

// One real (non-mocked) probe primes both the granted-node cache (pickGrantedScreenshotNode)
// and, via _rememberScreenAccessGranted, the verdict cache — so handleScreenshot's preflight
// takes the warm path on every subsequent call in this file instead of spawning the real
// ctm-screen-auth helper.
let _sharedCtx = null;
async function primeGrantedAccess() {
  if (!_sharedCtx) _sharedCtx = await api.screenshotResponsibleContext();
  api._rememberScreenAccessGranted(_sharedCtx);
  return _sharedCtx;
}

function installExecFileMock(fn) {
  const original = cp.execFile;
  cp.execFile = fn;
  return () => { cp.execFile = original; };
}

function installSaveImageMock(resultFactory) {
  // The hotkey path no longer uses a file-path save helper. With no
  // imageSaveRunner wired, saveImageViaOwner falls through to db.saveImageDecoupled, so the
  // owner-mutation interceptor keys on that instead.
  ownerClient.configureOwnerMutations((action, args) => {
    assert.equal(action, 'saveImageDecoupled', 'only saveImageDecoupled should be routed as an owner mutation here');
    return Promise.resolve(resultFactory(args));
  });
  return () => ownerClient.configureOwnerMutations(null);
}

// A screencapture success: writes the tmp file (last execFile arg) like the real binary does,
// then resolves — asynchronously, so overlapping requests actually overlap in time.
//
// Regression guard: this mock intercepts EVERY execFile call handleScreenshot makes, not
// just the screencapture invocation — including the bridge-mode auth preflight
// (`[realNode, '-e', SCREEN_AUTH_NODE_SCRIPT, SCREEN_AUTH_BINARY]`), whose last argument is the
// REAL ctm-screen-auth helper path, not a tmp file. Writing the fixture there once clobbered the
// live helper binary on disk. So this must write the fixture ONLY when the last arg is plainly a
// screenshot tmp file living in the images dir — any other intercepted call (auth preflight,
// etc.) gets a canned "granted" stdout and touches no file.
function isScreenshotTmpFileArg(tmpFile) {
  return typeof tmpFile === 'string'
    && path.dirname(tmpFile) === ownerClient.raw.DEFAULT_IMAGES_DIR
    && /^screenshot-\d+\.png$/.test(path.basename(tmpFile));
}

// The capture path now
// times `execFile()` → child 'spawn' (spawnMs) and registers a 'spawn' listener on the returned
// child, exactly like the real ChildProcess does. Node's real execFile always returns a
// ChildProcess, so the stub must too — a stub returning undefined would silently leave spawnMs at
// its 0 fallback and couldn't tell a broken seam from a fast machine.
function fakeCaptureChild() {
  const child = new EventEmitter();
  child.spawnListenerAttached = false;
  child.spawnEmitCount = 0;
  const realOnce = child.once.bind(child);
  child.once = (event, handler) => {
    if (event === 'spawn') child.spawnListenerAttached = true;
    return realOnce(event, handler);
  };
  // Real children emit 'spawn' on a later tick, never synchronously inside execFile(), and always
  // before the exec callback — libuv fires timers in expiry order, so this stays before the 25 ms
  // callback even if the loop is blocked.
  setTimeout(() => { child.spawnEmitCount++; child.emit('spawn'); }, 10);
  return child;
}

function successfulCaptureExec(onCall) {
  return (cmd, args, opts, cb) => {
    const child = fakeCaptureChild();
    if (onCall) onCall(cmd, args, opts, child);
    const tmpFile = args[args.length - 1];
    if (!isScreenshotTmpFileArg(tmpFile)) {
      // Not the screencapture call (e.g. the auth preflight bridge invocation) — never write to
      // its last argument. Resolve with a benign "granted" stdout so any auth probe in the same
      // flow proceeds without popping a real dialog or touching the real helper binary.
      setTimeout(() => cb(null, 'granted', ''), 5);
      return child;
    }
    setTimeout(() => {
      fs.writeFileSync(tmpFile, 'fake-png-bytes');
      cb(null, '', '');
    }, 25);
    return child;
  };
}

// --- tests -----------------------------------------------------------------

test('two overlapping requests produce ONE capture invocation and share the same outcome', async () => {
  await primeGrantedAccess();
  api._resetScreenshotInFlightForTest();

  let execFileCalls = 0;
  const restoreExec = installExecFileMock(successfulCaptureExec(() => { execFileCalls++; }));

  let saveCalls = 0;
  const restoreSave = installSaveImageMock(() => {
    saveCalls++;
    return { id: 4242, filename: 'screenshot-test.png', mimeType: 'image/png' };
  });

  let notifyCount = 0;
  const onNotify = () => { notifyCount++; };
  sessionEvents.on('screenshot-captured', onNotify);

  try {
    const res1 = makeRes();
    const res2 = makeRes();
    // Fired back-to-back, with NO await in between: request 1 sets the in-flight slot
    // synchronously (before its own first real await), so request 2 sees it already
    // populated and coalesces instead of starting a second capture.
    const p1 = api.handleScreenshot(makeReq(), res1);
    const p2 = api.handleScreenshot(makeReq(), res2);
    await Promise.all([p1, p2]);

    assert.equal(execFileCalls, 1, 'only ONE screencapture invocation for two overlapping requests');
    assert.equal(saveCalls, 1, 'only ONE DB save for two overlapping requests');
    assert.equal(res1.status, 201);
    assert.equal(res2.status, 201);
    assert.equal(res1.body.id, 4242);
    assert.deepEqual(res1.body, res2.body, 'both requests receive the identical outcome (same image id)');
    assert.equal(notifyCount, 1, 'the coalesced joiner must not double-notify browser clients');
  } finally {
    sessionEvents.off('screenshot-captured', onNotify);
    restoreSave();
    restoreExec();
    api._resetScreenshotInFlightForTest();
  }
});

test('a coalesced joiner never notifies even when the OWNER request was token-authenticated', async () => {
  // shouldNotify is decided from the OWNING request's own URL and threaded through — a joiner
  // must mirror that decision, never re-derive it from its own URL. Owner has a token (would
  // normally suppress notification); joiner has none (would normally allow it). The joiner
  // must still emit nothing, because the owner already decided "no notify" for this capture.
  await primeGrantedAccess();
  api._resetScreenshotInFlightForTest();

  const restoreExec = installExecFileMock(successfulCaptureExec());
  const restoreSave = installSaveImageMock(() => ({ id: 7, filename: 'x.png' }));

  let notifyCount = 0;
  const onNotify = () => { notifyCount++; };
  sessionEvents.on('screenshot-captured', onNotify);

  try {
    const res1 = makeRes();
    const res2 = makeRes();
    const p1 = api.handleScreenshot(makeReq('/api/screenshot?token=abc'), res1); // owner: no notify
    const p2 = api.handleScreenshot(makeReq('/api/screenshot'), res2); // joiner: would notify alone
    await Promise.all([p1, p2]);

    assert.equal(res1.status, 201);
    assert.equal(res2.status, 201);
    assert.equal(notifyCount, 0, 'notification fires once, from the OWNER — never re-derived per-joiner');
  } finally {
    sessionEvents.off('screenshot-captured', onNotify);
    restoreSave();
    restoreExec();
    api._resetScreenshotInFlightForTest();
  }
});

test('a "cannot run two interactive" screencapture failure maps to 409 capture_in_progress, not 500', async () => {
  await primeGrantedAccess();
  api._resetScreenshotInFlightForTest();

  const restoreExec = installExecFileMock((cmd, args, opts, cb) => {
    const err = new Error(
      'Command failed: /usr/sbin/screencapture -i /tmp/x.png\n' +
      'screencapture: cannot run two interactive screen captures at a time\n'
    );
    cb(err, '', '');
  });

  try {
    const res = makeRes();
    await api.handleScreenshot(makeReq(), res);
    assert.equal(res.status, 409);
    assert.deepEqual(res.body, { error: 'capture_in_progress', retryable: true });
  } finally {
    restoreExec();
    api._resetScreenshotInFlightForTest();
  }
});

test('isScreenshotBusyCaptureError matches the macOS concurrency message, not unrelated errors', () => {
  assert.equal(api.isScreenshotBusyCaptureError(
    'screencapture: cannot run two interactive screen captures at a time'
  ), true);
  assert.equal(api.isScreenshotBusyCaptureError('cannot run multiple interactive screen captures'), true);
  assert.equal(api.isScreenshotBusyCaptureError('not authorized'), false);
  assert.equal(api.isScreenshotBusyCaptureError('operation not permitted'), false);
  assert.equal(api.isScreenshotBusyCaptureError(''), false);
  assert.equal(api.isScreenshotBusyCaptureError(undefined), false);
});

test('the in-flight slot clears after a completed capture, so a later request gets its own', async () => {
  await primeGrantedAccess();
  api._resetScreenshotInFlightForTest();

  let execCalls = 0;
  const restoreExec = installExecFileMock(successfulCaptureExec(() => { execCalls++; }));
  let nextId = 100;
  const restoreSave = installSaveImageMock(() => ({ id: nextId++, filename: 'x.png' }));

  try {
    const res1 = makeRes();
    await api.handleScreenshot(makeReq(), res1);
    assert.equal(res1.status, 201);

    // Sequential — NOT overlapping. If the slot didn't clear, this would wrongly coalesce
    // onto the first (already-settled) capture instead of starting its own.
    const res2 = makeRes();
    await api.handleScreenshot(makeReq(), res2);
    assert.equal(res2.status, 201);

    assert.equal(execCalls, 2, 'a later, non-overlapping request must trigger its OWN capture');
    assert.notEqual(res1.body.id, res2.body.id, 'sequential captures are independent, not coalesced');
  } finally {
    restoreSave();
    restoreExec();
    api._resetScreenshotInFlightForTest();
  }
});

test('the in-flight slot clears after a failed capture too, so it cannot wedge screenshots forever', async () => {
  await primeGrantedAccess();
  api._resetScreenshotInFlightForTest();

  let execCalls = 0;
  const restoreExec = installExecFileMock((cmd, args, opts, cb) => {
    execCalls++;
    cb(new Error('boom: unrelated capture failure'), '', '');
  });

  try {
    const res1 = makeRes();
    await api.handleScreenshot(makeReq(), res1);
    assert.equal(res1.status, 500);

    const res2 = makeRes();
    await api.handleScreenshot(makeReq(), res2);
    assert.equal(res2.status, 500);

    assert.equal(execCalls, 2, 'the slot must clear even after an error, so the next request gets its own attempt');
  } finally {
    restoreExec();
    api._resetScreenshotInFlightForTest();
  }
});

test('the [screenshot] ok line carries preflight/spawn/capture/stall with spawn <= capture', async () => {
  // Before this, the ok line reported only total/capture/write, so
  // "the crosshair appeared late" and "the user deliberated" were indistinguishable. The line now
  // splits preflight (responsible-context + access verdict), spawn (execFile → child 'spawn'), and
  // capture (execFile → callback), plus the stall=<overlapMs>/<signal|none> suffix.
  await primeGrantedAccess();
  api._resetScreenshotInFlightForTest();

  const children = [];
  const restoreExec = installExecFileMock(successfulCaptureExec((cmd, args, opts, child) => { children.push(child); }));
  const restoreSave = installSaveImageMock(() => ({ id: 99, filename: 'screenshot-test.png' }));

  const lines = [];
  const originalWarn = console.warn;
  console.warn = (...args) => { lines.push(args.map(value => String(value)).join(' ')); };
  try {
    const res = makeRes();
    await api.handleScreenshot(makeReq(), res);
    assert.equal(res.status, 201);
  } finally {
    console.warn = originalWarn;
    restoreSave();
    restoreExec();
    api._resetScreenshotInFlightForTest();
  }

  assert.equal(children.length, 1, 'exactly one capture child was spawned');
  assert.equal(children[0].spawnListenerAttached, true,
    'the capture path registered a "spawn" listener on the execFile child');
  assert.equal(children[0].spawnEmitCount, 1, 'the stub emitted spawn exactly once');

  const ok = lines.filter(line => line.startsWith('[screenshot] ok '));
  assert.equal(ok.length, 1, `exactly one ok line (got: ${lines.join(' | ')})`);
  const match = /^\[screenshot\] ok id=(\S+) total=(\d+)ms preflight=(\d+)ms spawn=(\d+)ms capture=(\d+)ms write=(\d+)ms stall=(\d+)\/(\S+) sessions=(\d+)$/.exec(ok[0]);
  assert.ok(match, `the ok line keeps the field order and units (got: ${ok[0]})`);
  const [, , totalMs, preflightMs, spawnMs, captureMs] = match.map((value, index) => (index === 0 ? value : Number(value)));
  assert.ok(Number.isInteger(spawnMs) && spawnMs >= 0, `spawn=${spawnMs} is a non-negative integer`);
  // The stub emits 'spawn' 10 ms in and only calls back at 25 ms, so a real measurement lands
  // strictly inside the capture span — spawnMs === 0 would mean the seam silently fell back.
  assert.ok(spawnMs > 0 && spawnMs < captureMs,
    `spawn (${spawnMs} ms) is measured inside capture (${captureMs} ms), not the 0 fallback`);
  assert.ok(spawnMs <= captureMs, `spawn (${spawnMs} ms) can never exceed capture (${captureMs} ms)`);
  assert.ok(preflightMs <= totalMs, `preflight (${preflightMs} ms) is inside total (${totalMs} ms)`);
  assert.ok(totalMs >= captureMs, `total (${totalMs} ms) covers capture (${captureMs} ms)`);
  assert.match(match[7], /^(none|\S+)$/, 'stall carries an overlap count and a signal name or none');
});

test('a slot older than the 120s capture timeout + margin is treated as stale, not permanently wedged', () => {
  // Behavioral (130s real-time) coverage isn't practical in a unit test — this pins the
  // structural contract instead: the constant, and that ONLY a fresh (non-stale) slot causes
  // a join, so a wedged/abandoned slot always falls through to a fresh capture.
  const src = fs.readFileSync(path.join(__dirname, '..', 'api-prompts.js'), 'utf8');
  assert.match(src, /SCREENSHOT_INFLIGHT_STALE_MS\s*=\s*130000/, 'stale threshold = 120s execFile timeout + 10s margin');

  const start = src.indexOf('async function handleScreenshot');
  const end = src.indexOf('\n}\n', start);
  assert.notEqual(start, -1, 'handleScreenshot must exist');
  const body = src.slice(start, end);

  assert.match(body, /stale\s*=\s*inFlight\s*&&\s*\(now\s*-\s*inFlight\.startedAt\s*>\s*SCREENSHOT_INFLIGHT_STALE_MS\)/);
  assert.match(body, /if\s*\(inFlight\s*&&\s*!stale\)/, 'only a fresh in-flight slot joins; a stale one starts a new capture');
});
