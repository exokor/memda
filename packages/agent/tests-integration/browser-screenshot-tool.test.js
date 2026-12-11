'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');

const {
  browserScreenshot,
  browserSmokeTest,
  findChromeExecutable,
  inspectChromeCapability,
  BROWSER_VIEWPORTS,
  CHROME_CANDIDATES,
  executeLocalTool,
  LOCAL_TOOL_DEFINITIONS,
  checkUrl,
  startStaticServer,
  stopStaticServer,
} = require('../tools/local-tools');
const { screenshotTrackerHook } = require('../coding-orchestrator');
// The screenshot fallback's SIGTERM→SIGKILL grace is the shared named
// constant now, so the mocked clock below advances by that rather than a hard-coded 250 ms.
const { CHROME_STOP_GRACE_MS } = require('@memda/shared/chrome-graceful-stop');
const { waitFor } = require('../../../tools/wait-for');

test('browser_screenshot: tool definition is registered', () => {
  const def = LOCAL_TOOL_DEFINITIONS.find((t) => t.name === 'browser_screenshot');
  assert.ok(def, 'browser_screenshot tool should be registered');
  assert.match(def.description, /headless Chrome|browser_screenshot|UI/i);
  assert.deepStrictEqual(def.input_schema.required, ['url']);
  assert.deepStrictEqual(
    def.input_schema.properties.viewport.enum,
    ['desktop', 'mobile', 'tablet'],
  );
});

test('browser_smoke_test: tool definition is registered', () => {
  const def = LOCAL_TOOL_DEFINITIONS.find((t) => t.name === 'browser_smoke_test');
  assert.ok(def, 'browser_smoke_test tool should be registered');
  assert.match(def.description, /runtime|console|click/i);
  assert.deepStrictEqual(def.input_schema.required, ['url']);
});

test('browser_screenshot: viewport presets cover desktop/mobile/tablet', () => {
  assert.deepStrictEqual(Object.keys(BROWSER_VIEWPORTS).sort(), ['desktop', 'mobile', 'tablet']);
  assert.strictEqual(BROWSER_VIEWPORTS.desktop.width, 1440);
  assert.strictEqual(BROWSER_VIEWPORTS.desktop.height, 900);
  assert.strictEqual(BROWSER_VIEWPORTS.mobile.width, 390);
  assert.strictEqual(BROWSER_VIEWPORTS.mobile.height, 844);
});

test('browser_screenshot: rejects calls without a url', async () => {
  const res = await browserScreenshot({});
  assert.strictEqual(res.ok, false);
  assert.match(res.error, /url is required/);
});

test('browser_smoke_test: rejects calls without a url', async () => {
  const res = await browserSmokeTest({});
  assert.strictEqual(res.ok, false);
  assert.match(res.error, /url is required/);
});

test('browser_screenshot: rejects non-string url', async () => {
  const res = await browserScreenshot({ url: 12345 });
  assert.strictEqual(res.ok, false);
  assert.match(res.error, /url is required/);
});

// findChromeExecutable/inspectChromeCapability became async when the capability
// probe stopped waiting on process exit and started polling for the artifact
// Chrome writes. The assertions below are unchanged; only the await is new.
test('findChromeExecutable: honors MEMDA_CHROME_PATH override when file exists', async () => {
  const original = process.env.MEMDA_CHROME_PATH;
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-fake-chrome-'));
  const fakeChrome = path.join(tmp, 'chrome');
  // A MEMDA_CHROME_PATH override is now probed like a candidate, so a
  // faithful fake Chrome must write the artifact the probe asserts on (a real
  // Chrome does, under --screenshot=<path>). The old `exit 0` stub wrote nothing
  // and is now correctly rejected as unusable.
  fs.writeFileSync(fakeChrome, `#!/bin/sh
for arg in "$@"; do
  case "$arg" in
    --screenshot=*) printf x > "\${arg#--screenshot=}" ;;
  esac
done
exit 0
`, { mode: 0o755 });
  try {
    process.env.MEMDA_CHROME_PATH = fakeChrome;
    assert.strictEqual(await findChromeExecutable(), fakeChrome);
  } finally {
    if (original === undefined) delete process.env.MEMDA_CHROME_PATH;
    else process.env.MEMDA_CHROME_PATH = original;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('findChromeExecutable: ignores MEMDA_CHROME_PATH when file does not exist', async () => {
  const original = process.env.MEMDA_CHROME_PATH;
  try {
    process.env.MEMDA_CHROME_PATH = '/nonexistent/path/to/chrome';
    const found = await findChromeExecutable();
    assert.ok(found === null || CHROME_CANDIDATES.includes(found));
  } finally {
    if (original === undefined) delete process.env.MEMDA_CHROME_PATH;
    else process.env.MEMDA_CHROME_PATH = original;
  }
});

test('inspectChromeCapability distinguishes an installed browser blocked by the host', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-blocked-chrome-'));
  const candidate = path.join(tmp, 'chrome');
  fs.writeFileSync(candidate, '#!/bin/sh\nexit 134\n', { mode: 0o755 });
  try {
    const capability = await inspectChromeCapability({
      candidates: [candidate],
      probe: async () => false,
      overridePath: '',
    });
    assert.equal(capability.executable, null);
    assert.deepEqual(capability.detected, [candidate]);
    assert.equal(capability.failure_class, 'host_capability_unavailable');
    assert.equal(capability.requires_permission, false);
    assert.equal(capability.retryable, false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('browser_screenshot: returns graceful failure when no Chrome found', async () => {
  const original = process.env.MEMDA_CHROME_PATH;
  const originalHome = process.env.HOME;
  try {
    process.env.MEMDA_CHROME_PATH = '/nonexistent';
    // Save originals of CHROME_CANDIDATES paths by checking they all don't exist
    // If a real Chrome is installed, this test will be skipped (no point — Chrome is fine)
    const realChromeFound = CHROME_CANDIDATES.some((p) => fs.existsSync(p));
    if (realChromeFound) return;
    const res = await browserScreenshot({ url: 'file:///tmp/anywhere.html' });
    assert.strictEqual(res.ok, false);
    assert.match(res.error, /No Chromium-based browser/);
  } finally {
    if (original === undefined) delete process.env.MEMDA_CHROME_PATH;
    else process.env.MEMDA_CHROME_PATH = original;
    process.env.HOME = originalHome;
  }
});

test('browser_screenshot: expands ~/ in output_path before invoking Chrome', async () => {
  const originalChrome = process.env.MEMDA_CHROME_PATH;
  const originalHome = process.env.HOME;
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-shot-home-'));
  const fakeChrome = path.join(tmp, 'chrome');
  fs.writeFileSync(fakeChrome, [
    '#!/bin/sh',
    'out=""',
    'for arg in "$@"; do',
    '  case "$arg" in --screenshot=*) out="${arg#--screenshot=}" ;; esac',
    'done',
    'mkdir -p "$(dirname "$out")"',
    'printf fake > "$out"',
    'exit 0',
    '',
  ].join('\n'), { mode: 0o755 });
  try {
    process.env.MEMDA_CHROME_PATH = fakeChrome;
    process.env.HOME = tmp;
    const res = await browserScreenshot({
      url: 'file:///tmp/anywhere.html',
      output_path: '~/shot.png',
    });
    assert.strictEqual(res.ok, true, res.error || '');
    assert.strictEqual(res.path, path.join(tmp, 'shot.png'));
    assert.ok(fs.existsSync(path.join(tmp, 'shot.png')));
  } finally {
    if (originalChrome === undefined) delete process.env.MEMDA_CHROME_PATH;
    else process.env.MEMDA_CHROME_PATH = originalChrome;
    if (originalHome === undefined) delete process.env.HOME;
    else process.env.HOME = originalHome;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('browser_screenshot: force-kills Chrome that ignores the graceful timeout', async (t) => {
  const originalChrome = process.env.MEMDA_CHROME_PATH;
  const originalTimeout = process.env.MEMDA_BROWSER_SCREENSHOT_TIMEOUT_MS;
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-hung-chrome-'));
  const fakeChrome = path.join(tmp, 'chrome');
  const pidFile = path.join(tmp, 'started.pid');
  // MEMDA_CHROME_PATH is probed (the probe asserts on the --screenshot
  // artifact) before any screenshot runs, so this fake has to satisfy the probe and
  // then hang for the real invocation. It tells the two apart by --hide-scrollbars,
  // which only the screenshot path passes: the probe gets an artifact and exits; the
  // screenshot invocation writes none (so the "artifact landed" rescue cannot turn
  // the hard timeout into a success) and hangs until it is killed.
  fs.writeFileSync(fakeChrome, [
    '#!/bin/sh',
    'shot=""',
    'hide_scrollbars=0',
    'for arg in "$@"; do',
    '  case "$arg" in',
    '    --screenshot=*) shot="${arg#--screenshot=}" ;;',
    '    --hide-scrollbars) hide_scrollbars=1 ;;',
    '  esac',
    'done',
    'if [ "$hide_scrollbars" = 0 ]; then',
    '  [ -n "$shot" ] && printf fake > "$shot"',
    '  exit 0',
    'fi',
    'trap "" TERM',
    `echo $$ > '${pidFile.replace(/'/g, "'\\''")}'`,
    'while true; do sleep 1; done',
    '',
  ].join('\n'), { mode: 0o755 });
  try {
    process.env.MEMDA_CHROME_PATH = fakeChrome;
    process.env.MEMDA_BROWSER_SCREENSHOT_TIMEOUT_MS = '100';
    // Prime the capability probe cache on REAL timers: the probe polls with
    // setTimeout, and the mocked clock below must be spent only on
    // execFileWithHardTimeout's 100 ms timeout and its SIGKILL grace.
    assert.strictEqual(await findChromeExecutable(), fakeChrome);
    const nativeSetTimeout = setTimeout;
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const screenshot = browserScreenshot({ url: 'file:///tmp/never.html' });
    try {
      const pid = await waitFor(() => {
        try {
          const value = Number(fs.readFileSync(pidFile, 'utf8').trim());
          return Number.isSafeInteger(value) && value > 0 ? value : false;
        } catch { return false; }
      }, { label: 'TERM-resistant Chrome pid', setTimeoutFn: nativeSetTimeout });
      t.mock.timers.tick(100);
      assert.doesNotThrow(() => process.kill(pid, 0), 'the TERM-resistant child is still alive before escalation');
      t.mock.timers.tick(CHROME_STOP_GRACE_MS);
      const res = await screenshot;
      assert.strictEqual(res.ok, false);
      assert.match(res.error, /timed out after 100ms/);
      assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' }, 'forced SIGKILL reaps the TERM-resistant child');
    } finally { t.mock.timers.runAll(); await screenshot; }
  } finally {
    if (originalChrome === undefined) delete process.env.MEMDA_CHROME_PATH;
    else process.env.MEMDA_CHROME_PATH = originalChrome;
    if (originalTimeout === undefined) delete process.env.MEMDA_BROWSER_SCREENSHOT_TIMEOUT_MS;
    else process.env.MEMDA_BROWSER_SCREENSHOT_TIMEOUT_MS = originalTimeout;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('start_static_server: starts a managed server and check_url verifies it', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-static-server-'));
  fs.writeFileSync(path.join(tmp, 'index.html'), '<!doctype html><h1>ready</h1>\n');
  let resourceId = null;
  try {
    const started = await startStaticServer({ directory: tmp, port: 0, route: '/index.html' });
    assert.strictEqual(started.ok, true, started.error || JSON.stringify(started.health));
    resourceId = started.resource_id;
    assert.match(started.url, /^http:\/\/127\.0\.0\.1:\d+\/index\.html$/);
    assert.strictEqual(started.reachability_scope, 'memda-host-loopback');
    assert.strictEqual(started.user_browser_reachability, 'not_proven');
    const checked = await checkUrl({ url: started.url });
    assert.strictEqual(checked.ok, true, checked.error || '');
    assert.strictEqual(checked.status, 200);
    assert.strictEqual(checked.reachability_scope, 'memda-host-loopback');
    assert.strictEqual(checked.user_browser_reachability, 'not_proven');
  } finally {
    if (resourceId) await stopStaticServer({ resource_id: resourceId });
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('start_static_server: rejects directories outside projectRoot', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-static-root-'));
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-static-outside-'));
  fs.writeFileSync(path.join(outside, 'index.html'), '<!doctype html><h1>wrong root</h1>\n');
  try {
    const started = await startStaticServer({ directory: outside, projectRoot: root, route: '/index.html' });
    assert.strictEqual(started.ok, false);
    assert.match(started.error, /outside project directory/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  }
});

test('search_files: rejects directories outside projectRoot', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-search-root-'));
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-search-outside-'));
  try {
    const result = await executeLocalTool('search_files', {
      query: 'cruise-travel-plan',
      directory: outside,
      projectRoot: root,
    });
    assert.strictEqual(result.count, 0);
    assert.match(result.error, /outside project directory/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  }
});

test('executeLocalTool: dispatches browser_screenshot through the switch', async () => {
  const res = await executeLocalTool('browser_screenshot', {});
  assert.strictEqual(res.ok, false);
  assert.match(res.error, /url is required/);
});

test('executeLocalTool: dispatches browser_smoke_test through the switch', async () => {
  const res = await executeLocalTool('browser_smoke_test', {});
  assert.strictEqual(res.ok, false);
  assert.match(res.error, /url is required/);
});

// The real-Chrome smoke test (browser_smoke_test with an actual launched
// browser) moved to tests-e2e/browser-screenshot-tool.e2e.test.js —
// gated on MEMDA_RUN_E2E=1 CTM_TEST_REAL_BROWSER=1, it was 265 s of this
// file's wall time.

test('screenshotTrackerHook: captures successful browser_screenshot results', async () => {
  const sink = [];
  const hook = screenshotTrackerHook(sink);
  await hook({}, 'browser_screenshot', { url: 'file:///x.html', viewport: 'desktop' }, {
    ok: true,
    path: '/tmp/x.png',
    viewport: 'desktop',
    width: 1440,
    height: 900,
    url: 'file:///x.html',
    size: 12345,
  });
  assert.strictEqual(sink.length, 1);
  assert.strictEqual(sink[0].path, '/tmp/x.png');
  assert.strictEqual(sink[0].viewport, 'desktop');
  assert.strictEqual(sink[0].width, 1440);
  assert.strictEqual(sink[0].size, 12345);
  assert.ok(typeof sink[0].ts === 'number');
});

test('screenshotTrackerHook: ignores failed screenshots (ok: false)', async () => {
  const sink = [];
  const hook = screenshotTrackerHook(sink);
  await hook({}, 'browser_screenshot', { url: 'file:///y.html' }, { ok: false, error: 'no Chrome' });
  assert.strictEqual(sink.length, 0);
});

test('screenshotTrackerHook: ignores results from other tools', async () => {
  const sink = [];
  const hook = screenshotTrackerHook(sink);
  await hook({}, 'read_file', { file_path: '/x' }, { content: 'hi', path: '/x' });
  await hook({}, 'edit_file', { file_path: '/x' }, { ok: true, path: '/x' });
  assert.strictEqual(sink.length, 0);
});

test('screenshotTrackerHook: returns the result unchanged (no mutation)', async () => {
  const sink = [];
  const hook = screenshotTrackerHook(sink);
  const result = { ok: true, path: '/tmp/x.png', viewport: 'mobile' };
  const returned = await hook({}, 'browser_screenshot', {}, result);
  assert.strictEqual(returned, result);
});

// The real-Chrome end-to-end screenshot test also moved to
// tests-e2e/browser-screenshot-tool.e2e.test.js.
