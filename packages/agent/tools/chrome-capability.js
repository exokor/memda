'use strict';
// packages/agent/tools/chrome-capability.js
//
// The Chrome/browser capability surface, extracted verbatim from tools/local-tools.js
// so that file fits back under its recorded freeze
// (lint/file-size-freeze.json: "tools/local-tools.js"). Nothing here requires
// ./local-tools, so the edge is one-way: local-tools -> chrome-capability.
//
// Owns: the browser viewport table, the auto-Chrome artifact probe and its cache,
// host capability inspection, the CDP-over-pipe client used for full-page captures
// and smoke tests, and the browser screenshot entry point.
//
// Two small exec/path helpers ride along because only this module's tools use them:
// execFileWithHardTimeout() (used solely by the screenshot fallback) and
// expandUserPath() (a ~ expander); local-tools re-imports expandUserPath and
// hostAutomationEnv from here rather than duplicating them.
//
// Env reads go through lib/env-flags.js (strFlag): tools/flag-lint.js flags a raw
// process.env.MEMDA_*/MEMDA_* read in a file that has no baseline row.

const { execFile, spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const os = require('os');

const { CHROME_AUTOMATION_ARGS, CHROME_CANDIDATES } = require('./chrome-automation');
const { terminateForegroundProcessTree } = require('./shell-invocation');
const { homeDir, homeEnv } = require('@memda/shared/platform/fs-path.js');
// The one graceful Chrome stop ladder shared with CTM's local-browser launcher.
const { stopChromeGracefully, CHROME_STOP_GRACE_MS } = require('@memda/shared/chrome-graceful-stop');
const { strFlag } = require('../lib/env-flags');

function execFileWithHardTimeout(file, args, options = {}) {
  const timeoutMs = Math.max(100, Number(options.timeout) || 30_000);
  const killGraceMs = Math.max(50, Number(options.killGraceMs) || 250);
  const childOptions = { ...options, timeout: undefined, killGraceMs: undefined };
  if (process.platform !== 'win32' && childOptions.detached == null) childOptions.detached = true;
  return new Promise((resolve, reject) => {
    let timedOut = false;
    let killTimer = null;
    const child = execFile(file, args, childOptions, (error, stdout, stderr) => {
      clearTimeout(timeoutTimer);
      clearTimeout(killTimer);
      if (timedOut) {
        const timeoutError = new Error(`Command timed out after ${timeoutMs}ms`);
        timeoutError.code = 'ETIMEDOUT';
        timeoutError.killed = true;
        timeoutError.stdout = stdout;
        timeoutError.stderr = stderr;
        reject(timeoutError);
      } else if (error) {
        error.stdout = error.stdout ?? stdout;
        error.stderr = error.stderr ?? stderr;
        reject(error);
      } else {
        resolve({ stdout, stderr });
      }
    });
    const timeoutTimer = setTimeout(() => {
      timedOut = true;
      terminateForegroundProcessTree(child, 'SIGTERM');
      killTimer = setTimeout(() => terminateForegroundProcessTree(child, 'SIGKILL'), killGraceMs);
      killTimer.unref?.();
    }, timeoutMs);
    timeoutTimer.unref?.();
  });
}

function expandUserPath(value) {
  if (typeof value !== 'string' || !value.startsWith('~')) return value;
  const home = homeDir();
  if (value === '~') return home;
  if (value.startsWith('~/')) return path.join(home, value.slice(2));
  return value;
}

const BROWSER_VIEWPORTS = Object.freeze({
  desktop: { width: 1440, height: 900 },
  mobile: { width: 390, height: 844 },
  tablet: { width: 1024, height: 768 },
});

const _chromeProbeCache = new Map();
const CHROME_PROBE_CACHE_MAX_ENTRIES = 16;
const _chromeProbeCacheMetrics = { hits: 0, misses: 0, evictions: 0 };

// Assert on the artifact, reap the process. Chrome under the Memda app bundle
// writes a correct PNG and then never exits; waiting on exit would misreport the host
// as browser-incapable.
async function _autoChromeUsable(chromePath, { timeoutMs = 15000, pollMs = 100, spawnFn = spawn, fsDep = fs, stopDeps = {} } = {}) {
  if (!chromePath) return false;
  if (_chromeProbeCache.has(chromePath)) {
    const value = _chromeProbeCache.get(chromePath);
    _chromeProbeCache.delete(chromePath);
    _chromeProbeCache.set(chromePath, value);
    _chromeProbeCacheMetrics.hits += 1;
    return value;
  }
  _chromeProbeCacheMetrics.misses += 1;
  const userDataDir = fsDep.mkdtempSync(path.join(os.tmpdir(), 'memda-chrome-probe-'));
  const outPath = path.join(userDataDir, 'probe.png');
  let usable = false;
  let child = null;
  try {
    child = spawnFn(chromePath, [
      ...CHROME_AUTOMATION_ARGS,
      '--headless=new',
      '--disable-gpu',
      '--no-sandbox',
      `--user-data-dir=${userDataDir}`,
      `--screenshot=${outPath}`,
      '--window-size=200,200',
      '--virtual-time-budget=2000',
      'data:text/html,<title>memda-probe</title><p>ok</p>',
    // Own process group (detached): Chrome forks GPU/renderer/utility helpers into it,
    // and the cleanup below must reach them, not just the browser pid.
    ], { stdio: 'ignore', env: hostAutomationEnv(), detached: process.platform !== 'win32' });
    child.on('error', () => { /* expected: the poll loop below is the single source of truth for usability, not this event */ });

    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      try {
        const stat = fsDep.statSync(outPath);
        if (stat.size > 0) { usable = true; break; }
      } catch { /* expected: artifact not written yet */ }
      await new Promise((resolve) => setTimeout(resolve, pollMs));
    }
  } catch {
    /* expected: spawn/stat failures (e.g. ENOENT, EACCES) mean unusable, not a bug to surface */
    usable = false;
  } finally {
    // SIGTERM the probe's process group and wait for it to exit before any
    // SIGKILL, then drop the throwaway profile dir. The old straight-to-SIGKILL stop skipped
    // Chrome's own shutdown and left its helpers — and the per-user code_sign_clone scratch — behind
    // after every probe. `stopDeps` are the shared ladder's seams (kill/isAlive/clock); production
    // passes none of them.
    if (child && child.pid) {
      await stopChromeGracefully({ child, ...stopDeps });
    }
    try { fsDep.rmSync(userDataDir, { recursive: true, force: true }); } catch { /* expected: probe child may already be gone */ }
  }
  _chromeProbeCache.set(chromePath, usable);
  while (_chromeProbeCache.size > CHROME_PROBE_CACHE_MAX_ENTRIES) {
    _chromeProbeCache.delete(_chromeProbeCache.keys().next().value);
    _chromeProbeCacheMetrics.evictions += 1;
  }
  return usable;
}

async function inspectChromeCapability({
  candidates = CHROME_CANDIDATES,
  probe = _autoChromeUsable,
  // probeOptions (no default): the same timer seam host-capabilities.js's
  // getCapability() already exposes for pdf.poppler. It is handed to
  // the probe unchanged; production callers omit it, so _autoChromeUsable's
  // own 15000/100 defaults stand.
  probeOptions,
  overridePath = strFlag('MEMDA_CHROME_PATH', ''),
} = {}) {
  // An explicit MEMDA_CHROME_PATH is a HINT, not a guarantee. The path
  // can exist and be +x yet still not launch here — the release-mode runner
  // (tools/lib-test-env.js) hands over the newest Puppeteer-managed Chrome, which on
  // an aarch64 host can be the x86-64 build (its interpreter /lib64/ld-linux-x86-64.so.2
  // is absent, so exec dies immediately). Trusting the path made the capability
  // report "available", so callers ran real browser validation and the runtime
  // tool-process then died mid-run (MEMDA_RUNTIME_PROCESS_EXITED) instead of
  // degrading. Probe the override exactly like a candidate: a rejected override
  // falls through to the candidate scan and then to the honest failure class.
  let overrideRejected = null;
  if (overridePath && fs.existsSync(overridePath)) {
    if (await probe(overridePath, probeOptions)) {
      return { executable: overridePath, detected: [overridePath], source: 'override' };
    }
    overrideRejected = overridePath;
  }
  const detected = candidates.filter((candidate) => fs.existsSync(candidate));
  let executable = null;
  for (const candidate of detected) {
    // eslint-disable-next-line no-await-in-loop -- probes must run sequentially: first usable wins
    if (await probe(candidate, probeOptions)) { executable = candidate; break; }
  }
  if (executable) return { executable, detected, source: 'auto' };
  const installedButUnavailable = detected.length > 0;
  return {
    executable: null,
    detected,
    failure_class: installedButUnavailable ? 'host_capability_unavailable' : 'browser_not_installed',
    requires_permission: false,
    retryable: false,
    // Name the path that was offered but could not launch, so a caller/log
    // can tell "nothing installed" (browser_not_installed) from "the hint I was given is
    // unrunnable" (this field) — additive; existing callers read executable/detected only.
    ...(overrideRejected ? { overrideRejected } : {}),
  };
}

async function findChromeExecutable() {
  const capability = await inspectChromeCapability();
  return capability.executable;
}

function chromeCapabilityFailure(capability, { url, viewport } = {}) {
  const installedButUnavailable = capability.failure_class === 'host_capability_unavailable';
  return {
    ok: false,
    error: installedButUnavailable
      ? 'A Chromium-based browser is installed, but this Memda host process cannot launch it. This is a host capability restriction, not a user permission request.'
      : 'No Chromium-based browser found at standard /Applications paths. Install Chrome, Chromium, Edge, or Brave; or set MEMDA_CHROME_PATH.',
    failure_class: capability.failure_class,
    requires_permission: false,
    retryable: false,
    detected_browsers: capability.detected,
    url,
    viewport,
  };
}

function hostAutomationEnv() {
  const env = { ...process.env };
  const realHome = strFlag('MEMDA_REAL_HOME', '');
  if (realHome && fs.existsSync(realHome)) Object.assign(env, homeEnv(realHome));
  delete env.MEMDA_DATA_DIR;
  delete env.MEMDA_NOTIFICATIONS;
  return env;
}

// Minimal CDP-over-pipe client. Chrome 86+ supports --remote-debugging-pipe
// which exposes the DevTools Protocol on FD 3 (browser→client) and FD 4
// (client→browser) with null-byte-delimited JSON messages. Lets us drive
// Page.captureScreenshot({ captureBeyondViewport: true }) for true full-
// page captures without depending on puppeteer/playwright/ws.
function _openCdpPipe(chromePath, extraArgs = [], deps = {}) {
  const spawnFn = deps.spawnFn || spawn;
  const fsDep = deps.fsDep || fs;
  const userDataDir = fsDep.mkdtempSync(path.join(os.tmpdir(), 'memda-chrome-cdp-'));
  const args = [
    ...CHROME_AUTOMATION_ARGS,
    '--headless=new',
    '--disable-gpu',
    '--no-sandbox',
    '--hide-scrollbars',
    `--user-data-dir=${userDataDir}`,
    '--remote-debugging-pipe',
    ...extraArgs,
    'about:blank',
  ];
  // stdio: stdin, stdout, stderr, FD3 (browser→client), FD4 (client→browser).
  // Node treats every entry as a pipe when set to 'pipe'.
  const proc = spawnFn(chromePath, args, { stdio: ['ignore', 'pipe', 'pipe', 'pipe', 'pipe'], env: hostAutomationEnv() });
  // CDP-over-pipe wire format: Chrome's FD 3 is its READ side (we write commands
  // there), FD 4 is its WRITE side (we read events/responses there). On the
  // Node side, proc.stdio[N] is the OTHER end — so stdio[3] is our writable
  // and stdio[4] is our readable. Flipping these silently hangs every call.
  const send = proc.stdio[3];
  const recv = proc.stdio[4];
  let msgId = 0;
  const pending = new Map();
  const events = new Map(); // method -> handler
  let buffer = Buffer.alloc(0);

  const rejectPending = (err) => {
    for (const { reject } of pending.values()) reject(err);
    pending.clear();
  };

  recv.on('data', (chunk) => {
    buffer = Buffer.concat([buffer, chunk]);
    let nul;
    while ((nul = buffer.indexOf(0)) !== -1) {
      const frame = buffer.subarray(0, nul).toString('utf8');
      buffer = buffer.subarray(nul + 1);
      if (!frame) continue;
      let msg;
      try { msg = JSON.parse(frame); } catch { continue; }
      if (msg.id != null && pending.has(msg.id)) {
        const { resolve, reject } = pending.get(msg.id);
        pending.delete(msg.id);
        if (msg.error) reject(new Error(`CDP ${msg.error.code || ''}: ${msg.error.message || JSON.stringify(msg.error)}`));
        else resolve(msg.result);
      } else if (msg.method && events.has(msg.method)) {
        // Event handlers receive (params, sessionId) so callers can filter
        // by attached page session vs. browser-level events.
        events.get(msg.method)(msg.params || {}, msg.sessionId);
      }
    }
  });

  // CDP-over-pipe lands on the Browser target. To send Page.*, Runtime.*,
  // Emulation.* etc, attach to a page target via Target.attachToTarget
  // with flatten:true, then pass sessionId on every subsequent message.
  const call = (method, params = {}, sessionId, timeoutMs = 15000) => new Promise((resolve, reject) => {
    const id = ++msgId;
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error(`CDP ${method} timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    pending.set(id, {
      resolve: (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      reject: (err) => {
        clearTimeout(timer);
        reject(err);
      },
    });
    const frame = sessionId
      ? { id, method, params, sessionId }
      : { id, method, params };
    try {
      send.write(JSON.stringify(frame) + '\0');
    } catch (err) {
      clearTimeout(timer);
      pending.delete(id);
      reject(err);
    }
  });
  const on = (method, handler) => { events.set(method, handler); };
  // Send one frame with a callback, so a write into a pipe that is already
  // closing reports through the callback instead of emitting an unhandled 'error' on the stream.
  const writeFrame = (frame) => {
    try { send.write(JSON.stringify(frame) + '\0', () => { /* expected: the pipe may already be closing (Chrome exiting) — nothing to do */ }); }
    catch { /* expected: the pipe is already closed — nothing to send */ }
  };
  // Stop Chrome gracefully — ask it to close over the pipe we already hold
  // (`Browser.close` reaches the browser target on this connection and lets Chrome reap its own
  // helpers on macOS), wait for it to exit, force it only if it outlives the grace, and remove the
  // throwaway profile dir only AFTER that. Async on purpose: callers await it, so the dir is gone
  // only once Chrome has exited (or been forced), and the event loop is never blocked.
  const close = () => stopChromeGracefully({
    child: proc,
    closeBrowser: () => writeFrame({ id: ++msgId, method: 'Browser.close', params: {} }),
    // This browser is NOT spawned detached, so there is no process group of ours to signal — the
    // pid we spawned is the only process we may stop, and Browser.close above is the graceful path.
    signalTree: (target, signal) => {
      try { proc.kill(signal); return { ok: true }; } catch (error) { return { ok: false, code: error && error.code }; }
    },
    ...deps.stopDeps,
  }).finally(() => {
    try { fsDep.rmSync(userDataDir, { recursive: true, force: true }); } catch { /* expected: rmSync(force) of the throwaway memda-chrome-cdp-<rand> profile dir is best-effort; the dir lives under os.tmpdir() and is reaped by the OS */ }
  });

  // Surface spawn failures (e.g. Chrome binary missing) as a usable error.
  const readyOrError = new Promise((resolve, reject) => {
    let resolved = false;
    proc.on('error', (err) => { if (!resolved) { resolved = true; reject(err); } });
    // The pipe is open immediately, but Chrome creates its initial
    // about:blank PAGE TARGET asynchronously. Resolving on next tick made both
    // callers (`_fullPageScreenshotViaCdp`, `browserSmokeTest`) send
    // Target.getTargets ~0 ms after spawn, before the page target exists — Chrome
    // answers with an empty targetInfos and the call throws "No page target found
    // in headless Chrome". Observed on Linux arm64 with SwiftShader software GL,
    // where the page target only appears ~0.3-0.6 s after spawn (probe:
    // getTargets at 0/100 ms -> {"targetInfos":[]}, at 600/1000 ms -> one page).
    // Wait until a page target is actually present before reporting ready; bounded
    // by the callers' own 10 s startup race so a genuinely broken Chrome still
    // surfaces its error rather than hanging here.
    const readyDeadline = Date.now() + 10000;
    const pollForPageTarget = () => {
      if (resolved) return;
      if (proc.exitCode !== null) { resolved = true; resolve(); return; }
      call('Target.getTargets').then((res) => {
        if (resolved) return;
        if ((res.targetInfos || []).some((t) => t.type === 'page')) { resolved = true; resolve(); return; }
        if (Date.now() >= readyDeadline) { resolved = true; resolve(); return; }
        setTimeout(pollForPageTarget, 50);
      }, () => {
        if (resolved) return;
        if (proc.exitCode !== null || Date.now() >= readyDeadline) { resolved = true; resolve(); return; }
        setTimeout(pollForPageTarget, 50);
      });
    };
    pollForPageTarget();
  });
  proc.once('error', (err) => rejectPending(err));
  proc.once('exit', (code, signal) => {
    rejectPending(new Error(`Chrome exited before completing CDP call: ${code ?? signal}`));
  });

  return { proc, call, on, close, ready: readyOrError };
}

async function _fullPageScreenshotViaCdp({ chrome, url, outPath, width, height, settleMs = 2000, timeoutMs = 45000 }) {
  const cdp = _openCdpPipe(chrome);
  let timeoutHandle;
  try {
    await Promise.race([
      cdp.ready,
      new Promise((_, reject) => { timeoutHandle = setTimeout(() => reject(new Error('Chrome CDP startup timed out')), 10000); }),
    ]);
    clearTimeout(timeoutHandle);

    // Browser-target call: find the about:blank page and attach to it.
    // Without an attached page session, Page.*/Runtime.*/Emulation.* are
    // not routable and Chrome returns "method not found".
    const { targetInfos } = await cdp.call('Target.getTargets');
    const pageTarget = (targetInfos || []).find((t) => t.type === 'page');
    if (!pageTarget) throw new Error('No page target found in headless Chrome');
    const { sessionId } = await cdp.call('Target.attachToTarget', {
      targetId: pageTarget.targetId,
      flatten: true,
    });
    if (!sessionId) throw new Error('Target.attachToTarget returned no sessionId');

    // Filter Page.loadEventFired to this session only — other (background)
    // targets can fire the same event under flattened sessions.
    const loaded = new Promise((resolve) => {
      cdp.on('Page.loadEventFired', (_params, sid) => { if (sid === sessionId) resolve(); });
    });
    await cdp.call('Page.enable', {}, sessionId);
    // Emulation lets us simulate the right device pixel + viewport even
    // when capturing beyond it — important so responsive CSS picks the
    // right breakpoint.
    await cdp.call('Emulation.setDeviceMetricsOverride', {
      width,
      height,
      deviceScaleFactor: 1,
      mobile: false,
    }, sessionId);
    await cdp.call('Page.navigate', { url }, sessionId);
    // Cap how long we wait for `load`; static file:// pages usually fire
    // immediately, but a remote URL can stall. After that, give JS a beat
    // to lay out fonts/images before capturing.
    await Promise.race([
      loaded,
      new Promise((resolve) => setTimeout(resolve, Math.max(2000, Math.min(timeoutMs - 5000, 15000)))),
    ]);
    await new Promise((resolve) => setTimeout(resolve, settleMs));

    const result = await cdp.call('Page.captureScreenshot', {
      format: 'png',
      captureBeyondViewport: true,
      fromSurface: true,
    }, sessionId);
    if (!result?.data) throw new Error('Page.captureScreenshot returned no data');
    fs.writeFileSync(outPath, Buffer.from(result.data, 'base64'));
    return outPath;
  } finally {
    clearTimeout(timeoutHandle);
    await cdp.close();
  }
}

async function _navigateCdpPage({
  cdp,
  sessionId,
  url,
  width,
  height,
  timeoutMs = 45000,
  settleMs = 750,
  eventSink,
}) {
  const loaded = new Promise((resolve) => {
    cdp.on('Page.loadEventFired', (_params, sid) => { if (sid === sessionId) resolve({ ok: true }); });
  });
  if (eventSink) {
    cdp.on('Runtime.exceptionThrown', (params, sid) => {
      if (sid !== sessionId) return;
      const details = params.exceptionDetails || {};
      eventSink.runtimeExceptions.push({
        text: details.text || '',
        url: details.url || '',
        lineNumber: details.lineNumber ?? null,
        columnNumber: details.columnNumber ?? null,
        exception: details.exception?.description || details.exception?.value || '',
      });
    });
    cdp.on('Runtime.consoleAPICalled', (params, sid) => {
      if (sid !== sessionId) return;
      if (!['error', 'assert'].includes(params.type)) return;
      eventSink.consoleErrors.push({
        type: params.type,
        args: (params.args || []).map((arg) => arg.value ?? arg.description ?? '').join(' ').slice(0, 1000),
      });
    });
    cdp.on('Network.loadingFailed', (params, sid) => {
      if (sid !== sessionId) return;
      eventSink.failedRequests.push({
        requestId: params.requestId,
        type: params.type,
        errorText: params.errorText || '',
        canceled: Boolean(params.canceled),
      });
    });
  }

  await cdp.call('Page.enable', {}, sessionId);
  await cdp.call('Runtime.enable', {}, sessionId);
  await cdp.call('Network.enable', {}, sessionId);
  await cdp.call('Emulation.setDeviceMetricsOverride', {
    width,
    height,
    deviceScaleFactor: 1,
    mobile: width <= 480,
  }, sessionId);
  await cdp.call('Page.navigate', { url }, sessionId);
  await Promise.race([
    loaded,
    new Promise((resolve) => setTimeout(resolve, Math.max(2000, Math.min(timeoutMs - 5000, 15000)))),
  ]);
  await new Promise((resolve) => setTimeout(resolve, settleMs));
}

async function browserSmokeTest({
  url,
  viewport = 'desktop',
  click_selectors,
  max_clicks = 20,
  settle_ms = 750,
  timeout_ms = 45000,
} = {}) {
  if (!url || typeof url !== 'string') {
    return { ok: false, error: 'url is required (string)' };
  }
  const vp = BROWSER_VIEWPORTS[viewport] || BROWSER_VIEWPORTS.desktop;
  const chromeCapability = await inspectChromeCapability();
  const chrome = chromeCapability.executable;
  if (!chrome) {
    return chromeCapabilityFailure(chromeCapability, { url, viewport });
  }

  const cdp = _openCdpPipe(chrome);
  let timeoutHandle;
  const events = { runtimeExceptions: [], consoleErrors: [], failedRequests: [] };
  try {
    await Promise.race([
      cdp.ready,
      new Promise((_, reject) => { timeoutHandle = setTimeout(() => reject(new Error('Chrome CDP startup timed out')), 10000); }),
    ]);
    clearTimeout(timeoutHandle);

    const { targetInfos } = await cdp.call('Target.getTargets');
    const pageTarget = (targetInfos || []).find((t) => t.type === 'page');
    if (!pageTarget) throw new Error('No page target found in headless Chrome');
    const { sessionId } = await cdp.call('Target.attachToTarget', {
      targetId: pageTarget.targetId,
      flatten: true,
    });
    if (!sessionId) throw new Error('Target.attachToTarget returned no sessionId');

    await _navigateCdpPage({
      cdp,
      sessionId,
      url,
      width: vp.width,
      height: vp.height,
      timeoutMs: timeout_ms,
      settleMs: settle_ms,
      eventSink: events,
    });

    const selectors = Array.isArray(click_selectors) && click_selectors.length
      ? click_selectors
      : ['[onclick]', 'button', '[role="button"]', 'a[href^="#"]'];
    const clickResult = await cdp.call('Runtime.evaluate', {
      awaitPromise: true,
      returnByValue: true,
      expression: `(() => {
        const selectors = ${JSON.stringify(selectors)};
        const maxClicks = ${Math.max(0, Math.min(100, Number(max_clicks) || 20))};
        const seen = new Set();
        const failures = [];
        const clicked = [];
        const describe = (el) => (el.getAttribute('aria-label') || el.textContent || el.id || el.className || el.tagName || '').toString().replace(/\\s+/g, ' ').trim().slice(0, 120);
        const elements = [];
        for (const selector of selectors) {
          for (const el of Array.from(document.querySelectorAll(selector))) {
            if (seen.has(el)) continue;
            seen.add(el);
            if (elements.length >= maxClicks) break;
            elements.push({ el, selector });
          }
          if (elements.length >= maxClicks) break;
        }
        for (const { el, selector } of elements) {
          if (el.disabled || el.getAttribute('aria-disabled') === 'true') continue;
          try {
            el.scrollIntoView({ block: 'center', inline: 'center' });
            el.click();
            clicked.push({ selector, label: describe(el) });
          } catch (err) {
            failures.push({ selector, label: describe(el), error: String(err && (err.message || err)) });
          }
        }
        return {
          readyState: document.readyState,
          title: document.title || '',
          bodyTextLength: document.body ? document.body.innerText.length : 0,
          clicked,
          failures,
        };
      })()`,
    }, sessionId);
    await new Promise((resolve) => setTimeout(resolve, Math.min(1000, Math.max(100, settle_ms))));

    const value = clickResult?.result?.value || {};
    const failures = [];
    for (const item of events.runtimeExceptions) failures.push({ type: 'runtime_exception', ...item });
    for (const item of events.consoleErrors) failures.push({ type: 'console_error', ...item });
    for (const item of value.failures || []) failures.push({ type: 'click_failure', ...item });
    const significantFailedRequests = events.failedRequests.filter((item) => !item.canceled);
    for (const item of significantFailedRequests) failures.push({ type: 'network_failure', ...item });

    return {
      ok: failures.length === 0,
      url,
      viewport,
      width: vp.width,
      height: vp.height,
      chrome,
      readyState: value.readyState || '',
      title: value.title || '',
      bodyTextLength: value.bodyTextLength || 0,
      clicked: value.clicked || [],
      runtimeExceptions: events.runtimeExceptions,
      consoleErrors: events.consoleErrors,
      failedRequests: significantFailedRequests,
      failures,
    };
  } catch (err) {
    return {
      ok: false,
      error: `Chrome CDP browser smoke test failed: ${err.message}`,
      url,
      viewport,
      chrome,
    };
  } finally {
    clearTimeout(timeoutHandle);
    await cdp.close();
  }
}

async function browserScreenshot({ url, output_path, viewport = 'desktop', full_page = false } = {}) {
  if (!url || typeof url !== 'string') {
    return { ok: false, error: 'url is required (string)' };
  }
  const vp = BROWSER_VIEWPORTS[viewport] || BROWSER_VIEWPORTS.desktop;
  const outPath = expandUserPath(output_path) || path.join(os.tmpdir(), `memda-shot-${viewport}${full_page ? '-fullpage' : ''}-${Date.now()}.png`);
  const chromeCapability = await inspectChromeCapability();
  const chrome = chromeCapability.executable;
  if (!chrome) {
    return chromeCapabilityFailure(chromeCapability, { url, viewport });
  }

  // Full-page path: drive Chrome via CDP and use captureBeyondViewport so
  // content below the fold is included. Slower (~3-5s) but captures the
  // entire scrollable page in a single PNG — the only reliable way to
  // self-critique galleries, footers, etc. that sit below the viewport.
  if (full_page) {
    try {
      await _fullPageScreenshotViaCdp({
        chrome,
        url,
        outPath,
        width: vp.width,
        height: vp.height,
      });
    } catch (err) {
      // The CDP call can throw (timeout, dropped pipe, non-exiting Chrome)
      // after the PNG has already landed on disk — check the artifact before
      // declaring failure, same as the success path four lines below.
      const caughtExists = fs.existsSync(outPath);
      const caughtSize = caughtExists ? fs.statSync(outPath).size : 0;
      if (caughtExists && caughtSize > 0) {
        return {
          ok: true,
          path: outPath,
          exists: caughtExists,
          size: caughtSize,
          viewport,
          width: vp.width,
          height: vp.height,
          full_page: true,
          url,
          chrome,
          warnings: [`Chrome CDP full-page capture reported an error but the artifact was written: ${err.message}`],
          artifact: {
            kind: 'screenshot',
            path: outPath,
            mimeType: 'image/png',
            bytes: caughtSize,
            metadata: { viewport, width: vp.width, height: vp.height, full_page: true, url },
          },
        };
      }
      return {
        ok: false,
        error: `Chrome CDP full-page capture failed: ${err.message}`,
        url,
        viewport,
        chrome,
      };
    }
    const exists = fs.existsSync(outPath);
    const size = exists ? fs.statSync(outPath).size : 0;
    return {
      ok: exists && size > 0,
      path: outPath,
      exists,
      size,
      viewport,
      width: vp.width,
      height: vp.height, // viewport height; actual PNG can be taller
      full_page: true,
      url,
      chrome,
      artifact: exists && size > 0 ? {
        kind: 'screenshot',
        path: outPath,
        mimeType: 'image/png',
        bytes: size,
        metadata: { viewport, width: vp.width, height: vp.height, full_page: true, url },
      } : null,
    };
  }

  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-chrome-'));
  const args = [
    ...CHROME_AUTOMATION_ARGS,
    '--headless=new',
    '--disable-gpu',
    '--no-sandbox',
    '--hide-scrollbars',
    `--user-data-dir=${userDataDir}`,
    `--screenshot=${outPath}`,
    `--window-size=${vp.width},${vp.height}`,
    '--virtual-time-budget=3000',
    url,
  ];

  try {
    await execFileWithHardTimeout(chrome, args, {
      timeout: Number(strFlag('MEMDA_BROWSER_SCREENSHOT_TIMEOUT_MS', '')) || 30_000,
      // Give Chrome a real grace to shut its helpers down after SIGTERM before
      // the forced SIGKILL. The helper's 250 ms default is too short for Chrome to finish its own
      // shutdown, which is what left code_sign_clone scratch behind.
      killGraceMs: CHROME_STOP_GRACE_MS,
      maxBuffer: 4 * 1024 * 1024,
      env: hostAutomationEnv(),
    });
  } catch (err) {
    // Chrome under the Memda app bundle writes a correct PNG in ~2.5s and
    // never exits — execFileWithHardTimeout then throws even though the artifact
    // landed. Check outPath before declaring failure, same as the success path
    // four lines below.
    const caughtExists = fs.existsSync(outPath);
    const caughtSize = caughtExists ? fs.statSync(outPath).size : 0;
    if (caughtExists && caughtSize > 0) {
      return {
        ok: true,
        path: outPath,
        exists: caughtExists,
        size: caughtSize,
        viewport,
        width: vp.width,
        height: vp.height,
        url,
        chrome,
        warnings: [`Chrome headless process did not exit cleanly, but the artifact was written: ${err.message}`],
        artifact: {
          kind: 'screenshot',
          path: outPath,
          mimeType: 'image/png',
          bytes: caughtSize,
          metadata: { viewport, width: vp.width, height: vp.height, url },
        },
      };
    }
    return {
      ok: false,
      error: `Chrome headless exited with error: ${err.message}`,
      stderr: String(err.stderr || '').slice(0, 2000),
      url,
      viewport,
      chrome,
    };
  } finally {
    try { fs.rmSync(userDataDir, { recursive: true, force: true }); } catch { /* expected: temp profile dir cleanup is best-effort */ }
  }

  const exists = fs.existsSync(outPath);
  const size = exists ? fs.statSync(outPath).size : 0;
  return {
    ok: exists && size > 0,
    path: outPath,
    exists,
    size,
    viewport,
    width: vp.width,
    height: vp.height,
    url,
    chrome,
    artifact: exists && size > 0 ? {
      kind: 'screenshot',
      path: outPath,
      mimeType: 'image/png',
      bytes: size,
      metadata: { viewport, width: vp.width, height: vp.height, url },
    } : null,
  };
}

module.exports = {
  browserScreenshot, browserSmokeTest, findChromeExecutable, inspectChromeCapability,
  BROWSER_VIEWPORTS, CHROME_CANDIDATES, expandUserPath, hostAutomationEnv,
  // Exported so the unit test can prove the graceful stop ladder with an
  // injected child/kill/clock and no browser launched (the leading underscore keeps them internal).
  _autoChromeUsable, _openCdpPipe,
};

require('../lib/memory-inventory').registerCache('tools.chrome-capability', {
  owner: 'tool-process',
  maxBytes: 64 * 1024,
  pressurePolicy: 'clear',
  getStats() {
    return {
      currentBytes: require('../lib/memory-inventory').estimateBytes(_chromeProbeCache),
      entries: _chromeProbeCache.size,
      ..._chromeProbeCacheMetrics,
    };
  },
  clear() {
    _chromeProbeCacheMetrics.evictions += _chromeProbeCache.size;
    _chromeProbeCache.clear();
  },
});
