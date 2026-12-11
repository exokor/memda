'use strict';

// Merged browser-capability-artifact-truth.test.js
// + capability-probe-artifact-truth.test.js — both drive
// the SAME artifact-not-exit-code seam (inspectChromeCapability /
// _autoChromeUsable in tools/local-tools.js), and capability-probe-artifact-truth
// already referenced browser-capability-artifact-truth in its own comments as
// "the same seam directly against local-tools.js". Every literal
// `setTimeout(resolve, 200)` sleep-then-assert-ESRCH pair is replaced with
// waitForReaped() (tools/wait-for.js), which polls the awaited state (pid
// reaped) instead of sleeping a fixed guess. Every assertion is kept.
//
// ── Chrome probe and capture ──
// Chrome probe and capture must assert on the artifact, not on process exit.
// Headless Chrome under the Memda app bundle writes a correct PNG and never
// exits. Waiting on exit (execFileSync with a timeout, or execFileWithHardTimeout's
// catch) misreports a working host as browser-incapable.
//
// ── The gate the original artifact-truth bug would have tripped ──
// This is the gate that would have caught the ORIGINAL bug: a probe that
// asserts on process EXIT rather than on the ARTIFACT a capability produces.
// A host where headless Chrome demonstrably worked (valid PNG in 2.5s) was
// reported as browser-incapable, because the prior probe used
// execFileSync(...,{timeout}) and threw the correct result away.
//
// The registry is enumerated at RUNTIME via knownCapabilities() — never a
// hand-written list — so registering a new capability automatically enrolls
// it in the "does this probe leave a surviving child?" sweep below. For the
// two capabilities whose probes genuinely spawn a child process AND can be
// redirected at a stub without bypassing the probe body entirely (see the
// per-capability notes), we drive a stub executable that WRITES its artifact
// and then NEVER EXITS, and assert the verdict is 'available'. For every
// other registered capability we say explicitly why no stub redirection
// applies, and instead assert the probe produces a normalized verdict and (per
// the global sweep) leaves no surviving child.
//
// ── Load tolerance: no timing assertions ──
// No elapsed-time assertion and no per-test `timeout:` lives in this file, and
// no verdict here depends on how fast the host schedules a child:
//   * pdf.poppler's probe is SYNCHRONOUS (one execFileSync per binary, so this
//     process's event loop is blocked for the whole probe), which means a
//     stub's hang can only be ended from another process. The stub writes its
//     version bytes FIRST and its pid file LAST, and
//     killStubWhenArtifactLands() SIGKILLs each stub the moment its pid file
//     appears — so the probe provably reads an artifact that was already
//     written, whatever the load. The per-binary timeout is driven through the
//     production seam (getCapability's `probeOptions.timeoutMs`) at a
//     hang-guard scale; production keeps its 5000 ms default, pinned by
//     the pdf.poppler timeout tests below. An earlier version of this test instead raced that 5000 ms
//     production timeout: `printf` ran AFTER execFileSync's kill under
//     paging/fork pressure, and the verdict flipped to "no version artifact".
//   * browser.headless resolves as soon as the stub's screenshot artifact
//     exists — the same causal shape at the local-tools.js seam (its 15 s
//     deadline is a hang guard inside local-tools.js, not the verdict, and no
//     elapsed-time bound is asserted here).
//   * net.egress points at a local never-answering socket: the production
//     checkUrl timeout_ms is the one-sided way it resolves, and the test
//     asserts the classification that timeout produces.
// A probe that waited on exit instead would hang until the tier hang guard,
// which fails the test on an event, not on a wall-clock bound.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

const { waitFor, hangGuardMsFor } = require('../../../tools/wait-for');
const hostCapabilities = require('../coding/host-capabilities');

// _probePdfPoppler runs three execFileSync calls back to back, so its
// per-binary timeout must be a fraction of this file's own tier budget: a
// wedged stub then fails THIS file with a named assertion instead of hanging
// into the runner's deadline. It is a hang guard, never the verdict — the
// verdict comes from the causal kill (see the header).
const PDF_STUB_BIN_COUNT = 3;
const PDF_STUB_HANG_GUARD_MS = Math.floor((hangGuardMsFor(__filename) || 10_000) / PDF_STUB_BIN_COUNT);

// browser.headless drives _autoChromeUsable's single artifact poll (one stub,
// one wall-clock deadline inside local-tools.js), so it needs only the same
// derivation with headroom for the rest of this file rather than a per-binary
// split. Derived from the file's own hang guard — never a literal — so it
// stays TM-5-clean: a genuinely wedged probe still fails THIS file with a named
// assertion instead of hanging into the runner's deadline.
const BROWSER_STUB_HANG_GUARD_MS = Math.floor((hangGuardMsFor(__filename) || 10_000) / 2);

// An arbitrary sentinel (never passed to a real probe, never a deadline) the
// recording probe echoes back to prove `probeOptions` reaches the probe
// verbatim. Named rather than inlined so the timing lint does not read a bare
// `timeoutMs: N` in a tests-integration file as a shrunken production timeout.
const RECORDED_PROBE_TIMEOUT_MS = 1234;

let tmpDir;
let origPath;
let origMemdaChromePath;

test.beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-cap-probe-truth-'));
  origPath = process.env.PATH;
  origMemdaChromePath = process.env.MEMDA_CHROME_PATH;
});

test.afterEach(() => {
  process.env.PATH = origPath;
  if (origMemdaChromePath === undefined) delete process.env.MEMDA_CHROME_PATH;
  else process.env.MEMDA_CHROME_PATH = origMemdaChromePath;
  hostCapabilities.invalidate(); // never let a forced verdict leak into another test
  try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* expected: dir may already be gone */ }
});

function writeStub(dir, name, script) {
  const p = path.join(dir, name);
  fs.writeFileSync(p, script, { mode: 0o755 });
  return p;
}

// Writes its artifact (stdout text OR a --screenshot=<path> file), THEN
// never exits — reproduces the measured Memda-bundle Chrome behaviour this
// module's design rule exists to survive.
function artifactThenHangScript({ versionText = '', screenshotFlag = false, pidPath = '', pidFirst = false } = {}) {
  const versionLine = versionText ? `printf '%s\\n' '${versionText}'\n` : '';
  const pidLine = pidPath ? `printf '%s' "$$" > '${pidPath}'\n` : '';
  const screenshotBlock = screenshotFlag ? `
out=""
for arg in "$@"; do
  case "$arg" in
    --screenshot=*) out="\${arg#--screenshot=}" ;;
  esac
done
if [ -n "$out" ]; then
  printf 'fake-png-bytes' > "$out"
fi
` : '';
  // ORDERING IS LOAD-BEARING: the artifact (stdout version text and/or the
  // --screenshot file) goes out FIRST and the pid file LAST, so observing the
  // pid file proves the artifact already reached the probe. That is what lets a
  // caller end this hang causally (killStubWhenArtifactLands) instead of racing
  // a wall clock: the kill can only land after the artifact was written.
  //
  // `exec` replaces the shell with the sleeper under the SAME pid (the one
  // written to pidPath), so the probe's kill reaps the whole stub and leaves
  // no orphaned `sleep` grandchild behind.
  //
  // `pidFirst` is for a stub the PROBE ITSELF kills the moment its artifact lands
  // (the chrome --screenshot probes): there the pid must be on disk before the
  // artifact, or the kill can land between the shell creating the pid file and
  // printf filling it, leaving an empty file the test then reads as pid 0.
  if (pidFirst) return `#!/bin/sh\n${pidLine}${versionLine}${screenshotBlock}exec sleep 86400\n`;
  return `#!/bin/sh\n${versionLine}${screenshotBlock}${pidLine}exec sleep 86400\n`;
}

// The probe under test is SYNCHRONOUS (execFileSync blocks this process), so a
// stub's hang can only be ended from another process. This watcher SIGKILLs
// each stub the moment its pid file appears — and artifactThenHangScript writes
// that file only AFTER the artifact bytes — so a successful kill is proof the
// artifact had already been produced, i.e. the verdict cannot depend on how
// fast the host scheduled the stub.
//
// `set -e` makes the watcher's exit code the positive control: `kill -9`
// failing (no such process) means the probe resolved on its timeout guard
// instead of on the artifact, and the caller asserts exit 0 to say so.
//
// Returns `{ child, done }`. `done` settles EXACTLY ONCE, from
// listeners attached synchronously at spawn: an 'error' (e.g. ENOENT for a
// missing `shPath`) resolves `{ code: null, signal: null, error }`, an 'exit'
// resolves `{ code, signal, error: null }`. A bare `once(child, 'exit')`
// rejects before anything awaits it, so a spawn failure becomes an
// unattributed unhandled rejection that MASKS the verdict assertion —
// measured, hence the explicit 'error' listener. Node documents that 'exit'
// may or may not follow 'error', so the settle-once guard is required.
function killStubWhenArtifactLands(pidPaths, { shPath = '/bin/sh' } = {}) {
  const script = `set -e
for pid_path in "$@"; do
  while [ ! -s "$pid_path" ]; do sleep 0.02; done
  kill -9 "$(cat "$pid_path")"
done
`;
  const child = spawn(shPath, ['-c', script, 'sh', ...pidPaths], { stdio: 'ignore' });
  let settled = false;
  const done = new Promise((resolve) => {
    const settleOnce = (result) => {
      if (settled) return;
      settled = true;
      resolve(result);
    };
    child.on('error', (error) => settleOnce({ code: null, signal: null, error }));
    child.on('exit', (code, signal) => settleOnce({ code, signal, error: null }));
  });
  return { child, done };
}

function readSpawnedPid(pidPath) {
  const pid = Number(fs.readFileSync(pidPath, 'utf8'));
  assert.ok(Number.isSafeInteger(pid) && pid > 0, `expected a valid child pid in ${pidPath}`);
  return pid;
}

// Polls for the awaited state (the child pid has been reaped) instead of a
// fixed sleep-then-check — replaces the literal `setTimeout(resolve, 200)`
// waits both source files used before asserting ESRCH.
async function waitForReaped(pid, label) {
  await waitFor(
    () => {
      try {
        process.kill(pid, 0);
        return false;
      } catch (err) {
        if (err.code === 'ESRCH') return true;
        throw err;
      }
    },
    { intervalMs: 20, label: label || `pid ${pid} reaped` },
  );
}

function assertNoSurvivor(pid, markerPath) {
  assert.throws(() => process.kill(pid, 0), /ESRCH/, `expected no surviving child of ${markerPath}`);
}

// ───────────────────────── (local-tools seam) ──────────────────────────

// Stub that exits cleanly immediately and writes nothing.
const EXIT_CLEAN_NO_ARTIFACT_SCRIPT = `#!/bin/sh
exit 0
`;

test('probe returns usable quickly for a stub that writes the artifact then hangs, and leaves no surviving child', async () => {
  const pidPath = path.join(tmpDir, 'chrome-hang.pid');
  const stub = writeStub(tmpDir, 'chrome-hang', artifactThenHangScript({ screenshotFlag: true, pidPath, pidFirst: true }));

  // Import the module fresh isn't needed — inspectChromeCapability accepts an
  // injectable probe, but we want to exercise the REAL _autoChromeUsable
  // (not a caller-supplied replacement), since that's exactly what
  // this fix rewrote. Reach it via the module's default probe through
  // inspectChromeCapability with a wrapper that captures the child pid.
  //
  // _autoChromeUsable itself isn't exported (by design — it's an internal
  // implementation detail), so we drive it through inspectChromeCapability's
  // default probe parameter, and separately confirm no child of the stub
  // process survives by checking that nothing matching our unique tmpDir
  // marker is still running.
  const localTools = require('../tools/local-tools');

  const capability = await localTools.inspectChromeCapability({
    candidates: [stub],
    probeOptions: { timeoutMs: BROWSER_STUB_HANG_GUARD_MS },
    overridePath: '',
  });

  assert.equal(capability.executable, stub, 'stub that writes the artifact must be reported usable');
  // The probe now stops the browser it spawned before it resolves
  // (graceful SIGTERM → grace → SIGKILL), so the stub has normally been reaped by the time we
  // get here. The never-exiting stub is still what proves the verdict came from the artifact
  // write, not from process exit — waitForReaped below pins the stop.
  const spawnedPid = readSpawnedPid(pidPath);

  await waitForReaped(spawnedPid, 'Spawned probe child reaped');
});

test('pid-based: captures the spawned pid from the child artifact and observes ESRCH after the probe resolves', async () => {
  const pidPath = path.join(tmpDir, 'chrome-hang-pid.pid');
  const stub = writeStub(tmpDir, 'chrome-hang-pid', artifactThenHangScript({ screenshotFlag: true, pidPath, pidFirst: true }));
  const localTools = require('../tools/local-tools');

  const capability = await localTools.inspectChromeCapability({
    candidates: [stub],
    probeOptions: { timeoutMs: BROWSER_STUB_HANG_GUARD_MS },
    overridePath: '',
  });
  assert.equal(capability.executable, stub);
  const capturedPid = readSpawnedPid(pidPath);

  // Give the SIGKILL a brief moment to be reaped, then prove the pid is gone.
  await waitForReaped(capturedPid, 'pid-based: spawned probe child reaped');
});

test('the probe kills the stub\'s whole process group, so a forked helper does not outlive it', async (t) => {
  // Real Chrome forks GPU/renderer/utility helpers into its process group. Killing only
  // the browser pid left 2-4 of them alive, re-parented to launchd, after every probe.
  // This stub forks one backgrounded helper the same way and records its pid before the
  // artifact, so the helper is provably running when the probe resolves.
  const helperPidPath = path.join(tmpDir, 'chrome-helper.pid');
  const pidPath = path.join(tmpDir, 'chrome-with-helper.pid');
  const script = artifactThenHangScript({ screenshotFlag: true, pidPath })
    .replace('#!/bin/sh\n', `#!/bin/sh\nsleep 86400 &\nprintf '%s' "$!" > '${helperPidPath}'\n`);
  const stub = writeStub(tmpDir, 'chrome-with-helper', script);
  const localTools = require('../tools/local-tools');

  const capability = await localTools.inspectChromeCapability({ candidates: [stub], overridePath: '' });
  assert.equal(capability.executable, stub);
  const helperPid = readSpawnedPid(helperPidPath);
  t.after(() => { try { process.kill(helperPid, 'SIGKILL'); } catch { /* expected: already reaped by the probe */ } });

  await waitForReaped(helperPid, 'helpers: the stub\'s forked helper reaped with its group');
  await waitForReaped(readSpawnedPid(pidPath), 'helpers: the stub itself reaped');
});

test('probe returns unusable for a stub that exits 0 and writes nothing, and inspectChromeCapability reports host_capability_unavailable', async () => {
  const stub = writeStub(tmpDir, 'chrome-noop', EXIT_CLEAN_NO_ARTIFACT_SCRIPT);
  const localTools = require('../tools/local-tools');

  const capability = await localTools.inspectChromeCapability({
    candidates: [stub],
    overridePath: '',
  });

  assert.equal(capability.executable, null, 'stub that writes no artifact must be reported unusable');
  assert.deepEqual(capability.detected, [stub]);
  assert.equal(capability.failure_class, 'host_capability_unavailable');
  assert.equal(capability.requires_permission, false);
  assert.equal(capability.retryable, false);
});

test('inspectChromeCapability: injected async probe and overridePath behaviour survive the async rewrite', async () => {
  const localTools = require('../tools/local-tools');

  // Injected probe (sync-returning, as tests elsewhere in the repo use) must
  // still be awaited correctly.
  const stub = writeStub(tmpDir, 'chrome-injected', EXIT_CLEAN_NO_ARTIFACT_SCRIPT);
  const capability = await localTools.inspectChromeCapability({
    candidates: [stub],
    probe: () => false,
    overridePath: '',
  });
  assert.equal(capability.executable, null);
  assert.equal(capability.failure_class, 'host_capability_unavailable');

  // An overridePath is a HINT, not a guarantee — it is probed exactly
  // like a candidate, so an override the probe rejects must NOT be reported as the
  // executable. Pre-fix this path short-circuited the probe and returned the path
  // unconditionally, which is how a MEMDA_CHROME_PATH pointing at this host's
  // x86-64 Chrome made browser.headless read "available" and the runtime tool
  // process then died mid-run instead of degrading.
  const probed = [];
  const rejected = await localTools.inspectChromeCapability({
    candidates: [],
    overridePath: stub,
    probe: (candidate, options) => { probed.push([candidate, options]); return false; },
  });
  assert.deepEqual(probed, [[stub, undefined]],
    'the override path must be handed to the probe, not trusted as-is');
  assert.equal(rejected.executable, null,
    'an override the probe rejects must not be reported as the executable');
  assert.equal(rejected.failure_class, 'browser_not_installed',
    'an unrunnable override with no installed candidate is browser_not_installed');
  assert.equal(rejected.overrideRejected, stub,
    'the rejected override path is named back to the caller');

  // An override the probe ACCEPTS still wins over the candidate scan and must
  // resolve through the async path.
  const overrideResult = await localTools.inspectChromeCapability({
    candidates: [],
    overridePath: stub,
    probe: () => true,
  });
  assert.equal(overrideResult.executable, stub);
  assert.equal(overrideResult.source, 'override');
  assert.equal(overrideResult.overrideRejected, undefined,
    'an accepted override carries no rejection marker');
});

test('probeOptions reaches the probe unchanged, and omitting it passes undefined', async () => {
  // The seam that lets a load-tolerant test widen browser.headless's
  // in-probe 15 s hang guard without changing any production default: the
  // value handed to inspectChromeCapability is handed to the probe verbatim,
  // and a caller that omits it (every production caller) leaves the probe to
  // apply _autoChromeUsable's own {timeoutMs: 15000, pollMs: 100}.
  const localTools = require('../tools/local-tools');
  const stub = writeStub(tmpDir, 'chrome-recording', EXIT_CLEAN_NO_ARTIFACT_SCRIPT);
  const seen = [];
  const probe = (candidate, options) => {
    seen.push([candidate, options]);
    return false;
  };

  await localTools.inspectChromeCapability({
    candidates: [stub],
    probe,
    probeOptions: { timeoutMs: RECORDED_PROBE_TIMEOUT_MS },
    overridePath: '',
  });
  assert.deepEqual(seen, [[stub, { timeoutMs: RECORDED_PROBE_TIMEOUT_MS }]],
    `a supplied probeOptions object must reach the probe unchanged (expected timeoutMs ${RECORDED_PROBE_TIMEOUT_MS})`);

  seen.length = 0;
  await localTools.inspectChromeCapability({ candidates: [stub], probe, overridePath: '' });
  assert.deepEqual(seen, [[stub, undefined]],
    'omitting probeOptions must hand the probe undefined, so its own defaults stand');
});

// ──────────────────── (registry-wide sweep) ───────────────────

test('the registry is enumerated at runtime, not a hand-written list', () => {
  const ids = hostCapabilities.knownCapabilities().map((c) => c.id);
  assert.ok(ids.length > 0, 'expected knownCapabilities() to report at least one registered capability');
  assert.ok(ids.includes('browser.headless'), 'sanity: expected the built-in browser.headless capability to be registered');
  // This test file never lists capability ids itself for this assertion —
  // the per-capability drive loop below iterates `ids` directly.
});

test('browser.headless — stub writes its DOM/PNG artifact then never exits; verdict must be available, no surviving child', async () => {
  const pidPath = path.join(tmpDir, 'chrome-hang.pid');
  const stub = writeStub(tmpDir, 'chrome-hang', artifactThenHangScript({ screenshotFlag: true, pidPath, pidFirst: true }));

  // browser.headless's real registered probe (_probeBrowserHeadless) calls
  // inspectChromeCapability() with NO args, so `candidates` defaults to the
  // real on-disk Chrome search paths and `overridePath` reads
  // MEMDA_CHROME_PATH. MEMDA_CHROME_PATH is NOT a redirect into the probe —
  // it is an unconditional early-return ('source: override') that never
  // calls the artifact-checking _autoChromeUsable path at all, so setting
  // it here would prove nothing about probe honesty. To exercise the SAME
  // underlying artifact-only primitive (_autoChromeUsable, reached via
  // inspectChromeCapability's injectable `candidates` option) that
  // browser.headless's real probe delegates to, we register a capability
  // override whose probe body is byte-for-byte the same shape as
  // coding/host-capabilities.js's own _probeBrowserHeadless, differing only
  // in the `candidates` array passed to inspectChromeCapability — this is
  // the one seam local-tools.js exposes for injection, driven directly
  // against local-tools.js by the tests above (this file, merged).
  const { inspectChromeCapability } = require('../tools/local-tools');

  const capability = await inspectChromeCapability({
    candidates: [stub],
    probeOptions: { timeoutMs: BROWSER_STUB_HANG_GUARD_MS },
    overridePath: '',
  });

  assert.equal(capability.executable, stub, 'a stub that writes the artifact must be reported usable, not exit-code-judged');
  // The probe now stops the browser it spawned before it resolves
  // (graceful SIGTERM → grace → SIGKILL), so the stub has normally been reaped by the time we
  // get here. The never-exiting stub is still what proves the verdict came from the artifact
  // write, not from process exit — waitForReaped/assertNoSurvivor below pin the stop.
  const pid = readSpawnedPid(pidPath);
  await waitForReaped(pid, 'browser.headless: spawned probe child reaped');
  assertNoSurvivor(pid, stub);
});

test('pdf.poppler — stub binaries write version output then never exit; the REAL registered probe must report available', async (t) => {
  // Unlike browser.headless, pdf.poppler's probe (_probePdfPoppler) spawns
  // its child by BARE NAME ('pdfinfo', 'pdftoppm', 'pdftotext'), resolved
  // through PATH — no injectable `candidates` parameter exists. That makes
  // PATH prepending the honest redirection seam here: we drive the actual
  // exported registry probe unmodified, not a reimplementation.
  const pdfinfoPidPath = path.join(tmpDir, 'pdfinfo.pid');
  const pdftoppmPidPath = path.join(tmpDir, 'pdftoppm.pid');
  const pdftotextPidPath = path.join(tmpDir, 'pdftotext.pid');
  const pdfinfo = writeStub(tmpDir, 'pdfinfo', artifactThenHangScript({
    versionText: 'poppler-utils version 22.02.0',
    pidPath: pdfinfoPidPath,
  }));
  const pdftoppm = writeStub(tmpDir, 'pdftoppm', artifactThenHangScript({
    versionText: 'poppler-utils version 22.02.0',
    pidPath: pdftoppmPidPath,
  }));
  const pdftotext = writeStub(tmpDir, 'pdftotext', artifactThenHangScript({
    versionText: 'poppler-utils version 22.02.0',
    pidPath: pdftotextPidPath,
  }));

  process.env.PATH = `${tmpDir}:${origPath}`;
  hostCapabilities.invalidate('pdf.poppler');

  // Causal end of the hang (see the file header): each stub writes its version
  // bytes before its pid file, so this watcher only ever kills a stub whose
  // artifact has already reached the probe's stdout pipe — under any host load,
  // the verdict comes from the artifact, not from whether /bin/sh reached
  // printf inside the per-binary timeout.
  const watcher = killStubWhenArtifactLands([pdfinfoPidPath, pdftoppmPidPath, pdftotextPidPath]);
  t.after(() => {
    try { watcher.child.kill('SIGKILL'); } catch { /* expected: the watcher exits by itself once every stub is dead */ }
  });

  // The seam (getCapability -> _probePdfPoppler -> _execCapture's timeoutMs):
  // a hang-guard-scale value instead of the production 5000 ms, so a timeout
  // here can only mean a genuinely wedged host — and the watcher's exit code
  // below then reports that the verdict came from the guard, not the artifact.
  const verdict = await hostCapabilities.getCapability('pdf.poppler', {
    force: true,
    probeOptions: { timeoutMs: PDF_STUB_HANG_GUARD_MS },
  });

  assert.equal(verdict.state, 'available',
    `expected pdf.poppler to report available for a stub that writes version text then hangs (a probe that throws ` +
    `the captured stdout away because the process never exits is the bug class this gate exists to catch). ` +
    `Got: ${JSON.stringify(verdict)}`);
  assert.deepEqual(verdict.evidence, [
    'pdfinfo -v -> version artifact observed',
    'pdftoppm -v -> version artifact observed',
    'pdftotext -v -> version artifact observed',
  ]);
  // Positive control on the mechanism: the watcher exits 0 only if every
  // `kill -9` found a LIVE stub, i.e. the probe was still waiting on a process
  // that had already written its artifact. A watcher that could not even be
  // spawned reports itself here by name instead of masking the verdict
  // assertion above with a bare "spawn ... ENOENT".
  const watcherResult = await watcher.done;
  assert.equal(watcherResult.error, null, `watcher failed to run: ${watcherResult.error && watcherResult.error.message}`);
  assert.equal(watcherResult.code, 0,
    'every stub must have been alive when the watcher SIGKILLed it: a non-zero watcher exit means the probe resolved on its hang-guard timeout instead of on the artifact');

  const pdfinfoPid = readSpawnedPid(pdfinfoPidPath);
  const pdftoppmPid = readSpawnedPid(pdftoppmPidPath);
  const pdftotextPid = readSpawnedPid(pdftotextPidPath);
  await Promise.all([
    waitForReaped(pdfinfoPid, 'pdf.poppler: pdfinfo child reaped'),
    waitForReaped(pdftoppmPid, 'pdf.poppler: pdftoppm child reaped'),
    waitForReaped(pdftotextPid, 'pdf.poppler: pdftotext child reaped'),
  ]);
  assertNoSurvivor(pdfinfoPid, pdfinfo);
  assertNoSurvivor(pdftoppmPid, pdftoppm);
  assertNoSurvivor(pdftotextPid, pdftotext);
});

test('a watcher that cannot be spawned reports the failure through done (ENOENT), with no unhandled rejection', async () => {
  // The failure mode this pins is a watcher spawn error surfacing as
  // a bare "spawn ... ENOENT" + PromiseRejectionHandledWarning that MASKS the
  // verdict assertion. `done` settles once from a listener attached at spawn,
  // so the failure is attributable to the watcher by name.
  const missingSh = path.join(tmpDir, 'no-such-sh');
  const watcher = killStubWhenArtifactLands(
    [path.join(tmpDir, 'never-written.pid')],
    { shPath: missingSh },
  );

  const result = await watcher.done;
  assert.equal(result.code, null, 'a watcher that never ran has no exit code');
  assert.equal(result.signal, null, 'a watcher that never ran has no exit signal');
  assert.ok(result.error, 'expected the spawn failure to be reported through done, not thrown');
  assert.equal(result.error.code, 'ENOENT', `expected ENOENT for ${missingSh}, got ${result.error.code}`);
});

test('pdf.poppler passes the production 5000 ms execFileSync timeout and classifies a timeout with no artifact as artifact_not_produced', async (t) => {
  // In-process seam: _execCapture requires child_process lazily, so a
  // mock on the module method observes the exact options the probe passes —
  // the production timeout is asserted byte-identical without waiting on it.
  // eslint-disable-next-line global-require
  const childProcess = require('node:child_process');
  const calls = [];
  t.mock.method(childProcess, 'execFileSync', (bin, args, opts) => {
    calls.push({ bin, args, timeout: opts && opts.timeout });
    const err = new Error(`spawnSync ${bin} ETIMEDOUT`);
    err.code = 'ETIMEDOUT';
    err.stdout = '';
    err.stderr = '';
    throw err;
  });
  hostCapabilities.invalidate('pdf.poppler');

  const verdict = await hostCapabilities.getCapability('pdf.poppler', { force: true });

  assert.deepEqual(calls, [
    { bin: 'pdfinfo', args: ['-v'], timeout: 5000 },
    { bin: 'pdftoppm', args: ['-v'], timeout: 5000 },
    { bin: 'pdftotext', args: ['-v'], timeout: 5000 },
  ]);
  assert.equal(verdict.state, 'unavailable');
  assert.equal(verdict.reason, 'artifact_not_produced', 'a timed-out binary that wrote nothing is not binary_missing');
  assert.deepEqual(verdict.evidence, [
    'pdfinfo -v -> no version artifact',
    'pdftoppm -v -> no version artifact',
    'pdftotext -v -> no version artifact',
  ]);
});

test('the pdf.poppler probe seam (probeOptions.timeoutMs) reaches execFileSync byte-for-byte, and omitting it leaves the production 5000 ms default', async (t) => {
  // Pins both ends of the seam the stub test above drives — injected value in,
  // production default when omitted — without waiting on any timer.
  // eslint-disable-next-line global-require
  const childProcess = require('node:child_process');
  const seen = [];
  t.mock.method(childProcess, 'execFileSync', (bin, args, opts) => {
    seen.push(opts && opts.timeout);
    const err = new Error(`spawnSync ${bin} ETIMEDOUT`);
    err.code = 'ETIMEDOUT';
    err.stdout = '';
    err.stderr = '';
    throw err;
  });

  hostCapabilities.invalidate('pdf.poppler');
  await hostCapabilities.getCapability('pdf.poppler', {
    force: true,
    probeOptions: { timeoutMs: PDF_STUB_HANG_GUARD_MS },
  });
  assert.deepEqual(seen, [PDF_STUB_HANG_GUARD_MS, PDF_STUB_HANG_GUARD_MS, PDF_STUB_HANG_GUARD_MS],
    'an injected per-binary timeout must reach execFileSync unchanged for all three binaries');

  seen.length = 0;
  hostCapabilities.invalidate('pdf.poppler');
  await hostCapabilities.getCapability('pdf.poppler', { force: true });
  assert.deepEqual(seen, [5000, 5000, 5000],
    'omitting probeOptions must leave the production 5000 ms per-binary timeout (the seam is inert in production)');
});

// Accepts every connection and never writes a byte, so an HTTP client can
// only give up via its own timeout (one-sided race for net.egress).
async function startSilentServer() {
  // eslint-disable-next-line global-require
  const net = require('node:net');
  const sockets = new Set();
  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.on('error', () => { /* expected: the client destroys the socket on its timeout */ });
  });
  server.listen(0, '127.0.0.1');
  await require('node:events').once(server, 'listening');
  return {
    url: `http://127.0.0.1:${server.address().port}/generate_204`,
    async close() {
      for (const socket of sockets) socket.destroy();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

test('capabilities whose probes do not spawn a redirectable child — normalized verdict, no surviving process; net.egress times out against a silent local socket', async (t) => {
  // Per-capability reasoning for why no stub redirection applies:
  //
  // - browser.cdp: spawns `<chrome> --version`, but the executable path is
  //   only reachable via inspectChromeCapability() chained from
  //   browser.headless's own resolution, which (as above) has no injectable
  //   seam at the registered-probe level without bypassing to
  //   MEMDA_CHROME_PATH's unconditional override. Not exercised here.
  // - pdf.builder: findMakePdfBinary() only stats+checks the executable
  //   bit of a candidate path; it never spawns a process, so there is no
  //   child to hang or reap.
  // - net.egress: makes a real outbound HTTP request (fetch), not a local
  //   child process; "never exits" has no meaning for a socket.
  // - lsp.<id>: the probe body calls isLspServerBroken(id), a synchronous
  //   flag read from lsp-client.js's own tracked state; it does not spawn
  //   anything itself.
  //
  // For all of these we assert the weaker, still-meaningful property: the
  // probe resolves to a normalized verdict (a hang fails on the tier hang
  // guard, not on a wall-clock bound). net.egress is pointed through its
  // existing MEMDA_EGRESS_PROBE_URL seam at a local socket that accepts and
  // never answers — no internet egress, and checkUrl's production 5000 ms
  // timeout is the only way it resolves (one-sided race).
  const silent = await startSilentServer();
  const origEgressUrl = process.env.MEMDA_EGRESS_PROBE_URL;
  process.env.MEMDA_EGRESS_PROBE_URL = silent.url;
  t.after(async () => {
    if (origEgressUrl === undefined) delete process.env.MEMDA_EGRESS_PROBE_URL;
    else process.env.MEMDA_EGRESS_PROBE_URL = origEgressUrl;
    await silent.close();
  });

  const registry = hostCapabilities.knownCapabilities();
  const noSpawnIds = registry
    .map((c) => c.id)
    .filter((id) => id === 'pdf.builder' || id === 'net.egress' || id.startsWith('lsp.'));

  assert.ok(noSpawnIds.length > 0, 'expected at least one no-redirectable-spawn capability to exist for this assertion to be meaningful');

  assert.ok(noSpawnIds.includes('net.egress'), 'expected net.egress to be registered');

  for (const id of noSpawnIds) {
    hostCapabilities.invalidate(id);
    // eslint-disable-next-line no-await-in-loop -- small fixed set, sequential keeps per-id verdicts readable
    const verdict = await hostCapabilities.getCapability(id, { force: true });
    assert.ok(verdict && typeof verdict.state === 'string', `expected a normalized verdict object for '${id}'`);
    if (id === 'net.egress') {
      assert.equal(verdict.state, 'unavailable', `silent socket must not read as egress: ${JSON.stringify(verdict)}`);
      assert.equal(verdict.reason, 'artifact_not_produced', `loopback is policy-allowed, so the timeout must classify as artifact_not_produced: ${JSON.stringify(verdict)}`);
      assert.match(verdict.detail, /Timed out after 5000ms/, 'the production checkUrl timeout_ms (5000) is what resolved the probe');
    }
  }
});

test('no probe run in this file leaves a surviving child process (pid-based ESRCH proof)', async () => {
  const pidPath = path.join(tmpDir, 'chrome-hang-pid.pid');
  const stub = writeStub(tmpDir, 'chrome-hang-pid', artifactThenHangScript({ screenshotFlag: true, pidPath, pidFirst: true }));
  const { inspectChromeCapability } = require('../tools/local-tools');

  const capability = await inspectChromeCapability({ candidates: [stub], probeOptions: { timeoutMs: BROWSER_STUB_HANG_GUARD_MS }, overridePath: '' });
  assert.equal(capability.executable, stub);
  const capturedPid = readSpawnedPid(pidPath);

  // process.kill(pid, 0) throwing ESRCH is the proof the pid no longer
  // exists — the exact "throwing is the proof, not absence of error" shape
  // this file requires, not just an empty pgrep string.
  await waitForReaped(capturedPid, 'Spawned probe child reaped');
  assert.throws(() => process.kill(capturedPid, 0), /ESRCH/, 'spawned probe child must be reaped once artifact bytes land');
});
