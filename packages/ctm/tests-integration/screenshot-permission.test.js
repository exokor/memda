const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const ROOT = path.join(__dirname, '..');

test('screen recording helper uses CoreGraphics screen-capture APIs, not Accessibility', () => {
  const swift = fs.readFileSync(path.join(ROOT, 'bin', 'ctm-screen-auth.swift'), 'utf8');

  assert.match(swift, /CGPreflightScreenCaptureAccess\(\)/);
  assert.match(swift, /CGRequestScreenCaptureAccess\(\)/);
  assert.doesNotMatch(swift, /AXIsProcessTrusted/);
  assert.doesNotMatch(swift, /kAXTrustedCheckOptionPrompt/);
});

test('screenshot API installs and preflights Screen Recording before screencapture', () => {
  const api = fs.readFileSync(path.join(ROOT, 'api-prompts.js'), 'utf8');

  assert.match(api, /const SCREEN_AUTH_BINARY = .*ctm-screen-auth/);
  assert.match(api, /const SCREEN_AUTH_SWIFT_SOURCE = .*ctm-screen-auth\.swift/);
  assert.match(api, /const SCREEN_AUTH_NODE_SCRIPT = /);
  assert.match(api, /async function screenshotResponsibleContext\(\)/);
  assert.match(api, /function screenshotCaptureCommand\(tmpFile, context = \{\}\)/);
  assert.match(api, /async function ensureScreenRecordingAuthBinary\(\)/);
  assert.match(api, /await execFileAsync\('swiftc', \['-O', '-o', SCREEN_AUTH_BINARY, SCREEN_AUTH_SWIFT_SOURCE, '-framework', 'CoreGraphics'\]/);
  assert.doesNotMatch(api, /execFileSync\('swiftc'/);
  assert.match(api, /requestScreenRecordingAccess\(captureContext\)/);

  const preflightIndex = api.indexOf('requestScreenRecordingAccess(captureContext)');
  const captureIndex = api.indexOf('const { cmd, cmdArgs } = screenshotCaptureCommand(tmpFile, captureContext);');
  assert.notEqual(preflightIndex, -1, 'handleScreenshot should preflight screen recording');
  assert.notEqual(captureIndex, -1, 'handleScreenshot should still compute a capture command');
  assert.ok(preflightIndex < captureIndex, 'Screen Recording preflight must run before the capture command');
});

test('screenshot permission UI tells users about Screen Recording, not Accessibility', () => {
  // The screen-recording copy lives in the boot block that moved out of index.html into
  // public/js/index/init-01.js (tools/split-file.js), so read the page WITH that part.
  const html = fs.readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8')
    + '\n' + fs.readFileSync(path.join(ROOT, 'public', 'js', 'index', 'init-01.js'), 'utf8');
  const prompts = fs.readFileSync(path.join(ROOT, 'public', 'js', 'prompts.js'), 'utf8');

  assert.match(html, /reason === 'screen_recording_permission'/);
  assert.match(html, /Screen Recording required/);
  assert.match(html, /Screen & System Audio Recording/);
  assert.doesNotMatch(html.slice(html.indexOf('function showScreenRecordingError')), /Accessibility/);

  assert.match(prompts, /reason === 'screen_recording_permission'/);
  assert.match(prompts, /Screen Recording required/);
  assert.match(prompts, /Screen & System Audio Recording/);
});

// --- Regression guard for the "capture attributed to the wrong/ungranted identity" saga ---
// macOS keys Screen Recording on the RESPONSIBLE process. Capture must be attributed (via the
// ctm-disclaim bridge) to a node that actually holds the grant — never the inherited responsible
// process (which breaks once CTM runs directly as the notarized node, or under /ctm-dev).

test('ctm-screen-auth supports --preflight (probe a grant WITHOUT prompting)', () => {
  const swift = fs.readFileSync(path.join(ROOT, 'bin', 'ctm-screen-auth.swift'), 'utf8');
  // The --preflight guard must short-circuit (preflight + exit) BEFORE the prompting call, so a
  // probe never pops a dialog.
  const guardIdx = swift.indexOf('CommandLine.arguments.contains("--preflight")');
  const requestIdx = swift.indexOf('let granted = CGRequestScreenCaptureAccess()'); // the actual call
  assert.ok(guardIdx !== -1, 'helper must accept --preflight');
  assert.ok(requestIdx !== -1, 'helper still has the prompting path for the no-grant case');
  assert.ok(guardIdx < requestIdx, 'preflight guard must come before the prompting call');
  const guardBody = swift.slice(guardIdx, swift.indexOf('}', guardIdx));
  assert.match(guardBody, /CGPreflightScreenCaptureAccess/);
  assert.doesNotMatch(guardBody, /CGRequestScreenCaptureAccess\(\)/);
});

test('capture always bridges to a probed-granted node (no inherited responsibility)', () => {
  const api = fs.readFileSync(path.join(ROOT, 'api-prompts.js'), 'utf8');
  // The old bug: useBridge gated on `realNode !== process.execPath`, disabling the bridge once CTM
  // ran directly as a node. That exact gate must be gone.
  assert.doesNotMatch(api, /realNode\s*!==\s*process\.execPath/);
  assert.match(api, /function pickGrantedScreenshotNode/);
  assert.match(api, /SCREEN_AUTH_PREFLIGHT_SCRIPT/);
});

test('setup-time screenshot node discovery uses asynchronous filesystem reads', () => {
  const api = fs.readFileSync(path.join(ROOT, 'api-prompts.js'), 'utf8');
  const start = api.indexOf('async function screenshotNodeCandidates()');
  const end = api.indexOf('\n}\n', start);
  assert.notEqual(start, -1, 'candidate discovery must be async');
  const body = api.slice(start, end + 3);
  assert.match(body, /await fsp\.readFile/);
  assert.doesNotMatch(body, /readFileSync|existsSync/);
});

test('screenshot responsible-process setup uses asynchronous filesystem probes', () => {
  const api = fs.readFileSync(path.join(ROOT, 'api-prompts.js'), 'utf8');
  const start = api.indexOf('async function screenshotResponsibleContext()');
  const end = api.indexOf('\n}\n', start);
  assert.notEqual(start, -1, 'responsible-process setup must be async');
  const body = api.slice(start, end + 3);
  assert.match(body, /await _pathExists/);
  assert.doesNotMatch(body, /readFileSync|existsSync/);
});

test('screenshotResponsibleContext picks a granted, non-bundle node and bridges to it (live)', async () => {
  const { screenshotResponsibleContext } = require('../api-prompts');
  const ctx = await screenshotResponsibleContext();
  assert.equal(typeof ctx.responsiblePath, 'string');
  assert.equal(typeof ctx.useBridge, 'boolean');
  assert.equal(typeof ctx.granted, 'boolean');

  const disclaim = path.join(require('node:os').homedir(), '.local', 'bin', 'ctm-disclaim');
  if (!(process.platform === 'darwin' && fs.existsSync(disclaim))) return; // CI/Linux: skip live asserts

  assert.equal(ctx.useBridge, true, 'must bridge on macOS when ctm-disclaim is present');
  assert.ok(ctx.responsiblePath && fs.existsSync(ctx.responsiblePath), 'responsible node must exist');
  assert.doesNotMatch(ctx.responsiblePath, /\.app\/Contents\/MacOS\//, 'must not attribute capture to the .app bundle');

  if (ctx.granted) {
    const { probeScreenshotNodeGranted } = require('../api-prompts');
    assert.equal(await probeScreenshotNodeGranted(ctx.responsiblePath, disclaim), true,
      'the chosen node must actually preflight as granted');
  }
});
