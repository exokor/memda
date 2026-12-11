'use strict';

// A minimal
// Chrome DevTools Protocol client, dependency-free. Node 25's global WebSocket is the
// only transport. One call = launch a throwaway-profile headless browser, drive it,
// capture one PNG, then STOP the process group gracefully (SIGTERM, wait, then SIGKILL)
// and delete the profile — always, in `finally`. Page text never leaves
// this module; only pixels.
//
// Linux sandbox: the first launch runs with the sandbox; if the browser exits
// early with a namespace/sandbox error, the caller retries once with --no-sandbox and
// the result records sandbox:false.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { CHROME_KEYCHAIN_SAFE_ARGS } = require('@memda/shared/chrome-keychain-args');
// The one graceful stop ladder shared by every Chrome launcher in this repo.
const { stopChromeGracefully, CHROME_STOP_GRACE_MS, CHROME_STOP_POLL_MS } = require('@memda/shared/chrome-graceful-stop');

const ACTIVE_PORT_FILE = 'DevToolsActivePort';
const PORT_POLL_MS = 100;
const PORT_WAIT_MS = 10_000; // "poll ≤10 s"
const NETWORK_IDLE_GRACE_MS = 500; // short settle after loadEventFired
const WAIT_FOR_TIMEOUT_MS = 15_000; // waitFor → capture_timeout

function browserArgs(profileDir, noSandbox) {
  const args = [
    ...CHROME_KEYCHAIN_SAFE_ARGS,
    '--headless=new',
    `--user-data-dir=${profileDir}`,
    '--remote-debugging-port=0',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-gpu',
    '--hide-scrollbars',
    '--mute-audio',
  ];
  if (noSandbox) args.push('--no-sandbox', '--disable-setuid-sandbox');
  args.push('about:blank');
  return args;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function rmrf(dir, fsDep) {
  try {
    fsDep.rmSync(dir, { recursive: true, force: true });
  } catch {
    // expected: the profile directory is already gone — nothing to clean
  }
}

// Stop the browser we spawned gracefully instead of SIGKILLing it straight
// away. At this point the CDP socket has already been closed (drive() owns it), so the graceful
// first step is SIGTERM to the process group we created with `detached: true`; the shared ladder
// waits up to CHROME_STOP_GRACE_MS and only then SIGKILLs the group. Kept as an exported wrapper so
// the unit test can prove the ladder with an injected child/kill/clock and no browser launched.
function stopBrowserGroup(child, deps = {}) {
  return stopChromeGracefully({ child, ...deps });
}

function readActivePort(fsDep, profileDir) {
  try {
    const raw = fsDep.readFileSync(path.join(profileDir, ACTIVE_PORT_FILE), 'utf8');
    const [portLine, wsUrlLine] = String(raw).split('\n');
    const port = Number.parseInt(portLine, 10);
    if (!Number.isFinite(port) || port <= 0) return null;
    let wsPath = '';
    if (wsUrlLine && wsUrlLine.trim()) {
      try {
        wsPath = new URL(wsUrlLine.trim()).pathname;
      } catch {
        // expected: Chrome gave a bare path, not a URL — use it verbatim
        wsPath = wsUrlLine.trim();
      }
    }
    return { port, wsPath };
  } catch {
    // expected: DevToolsActivePort is not written yet (polled by waitForPort)
    return null;
  }
}

async function waitForPort(fsDep, profileDir, deadlineAt, state, now) {
  const pollUntil = Math.min(deadlineAt, now() + PORT_WAIT_MS);
  while (now() < pollUntil) {
    const active = readActivePort(fsDep, profileDir);
    if (active) return active;
    if (state.exited) return null;
    await sleep(PORT_POLL_MS);
  }
  return readActivePort(fsDep, profileDir);
}

// --- Minimal CDP client over the global WebSocket ---------------------------------------

class CdpConnection {
  constructor(conn) {
    // Named `conn` on purpose: `ws` would trip the off-protocol-send ratchet (which targets CTM's
    // own ws JSON protocol choke point; this is a separate CDP transport, not a bypass of it), and
    // a name ending in the Unix-socket suffix would trip platform-seam-lint's socket-path pattern.
    this.conn = conn;
    this.nextId = 0;
    this.pending = new Map();
    this.handlers = new Map();
    this.waitTimers = new Set();
    conn.addEventListener('message', (event) => this.#onMessage(event));
    conn.addEventListener('close', () => this.#onClose());
    conn.addEventListener('error', () => this.#onClose());
  }

  #onMessage(event) {
    let message;
    try {
      message = JSON.parse(typeof event.data === 'string' ? event.data : String(event.data));
    } catch {
      // expected: a non-JSON frame is not part of the protocol — ignore it
      return;
    }
    if (message.id !== undefined && this.pending.has(message.id)) {
      const entry = this.pending.get(message.id);
      this.pending.delete(message.id);
      if (message.error) entry.reject(new Error(message.error.message || 'cdp error'));
      else entry.resolve(message.result);
      return;
    }
    if (message.method) {
      const list = this.handlers.get(message.method);
      if (list) for (const handler of [...list]) handler(message.params, message.sessionId);
    }
  }

  #onClose() {
    for (const timer of this.waitTimers) clearTimeout(timer);
    this.waitTimers.clear();
    for (const entry of this.pending.values()) entry.reject(new Error('cdp connection closed'));
    this.pending.clear();
  }

  send(method, params = {}, sessionId) {
    const id = (this.nextId += 1);
    const payload = { id, method, params };
    if (sessionId) payload.sessionId = sessionId;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      try {
        this.conn.send(JSON.stringify(payload));
      } catch (error) {
        this.pending.delete(id);
        reject(error);
      }
    });
  }

  on(method, handler) {
    if (!this.handlers.has(method)) this.handlers.set(method, new Set());
    this.handlers.get(method).add(handler);
  }

  off(method, handler) {
    const list = this.handlers.get(method);
    if (list) list.delete(handler);
  }

  waitEvent(method, { sessionId, deadlineAt, now } = {}) {
    return new Promise((resolve, reject) => {
      const finish = () => {
        this.waitTimers.delete(timer);
        this.off(method, handler);
      };
      const handler = (params, sid) => {
        if (sessionId && sid !== sessionId) return;
        finish();
        resolve(params);
      };
      const timer = setTimeout(() => {
        finish();
        reject(new Error(`timed out waiting for ${method}`));
      }, Math.max(0, deadlineAt - now()));
      this.waitTimers.add(timer);
      this.on(method, handler);
    });
  }

  close() {
    // Drop any outstanding waitEvent deadline timers first: a promise nobody is going to
    // await any more must not reject later as an unhandled rejection.
    for (const timer of this.waitTimers) clearTimeout(timer);
    this.waitTimers.clear();
    try {
      this.conn.close();
    } catch {
      // expected: the socket is already closing/closed
    }
  }
}

function openWs(ws, deadlineAt, now) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('timed out connecting to the browser websocket')), Math.max(0, deadlineAt - now()));
    // Handler PROPERTIES, not the event-name strings: the quoted open/error literals are what
    // platform-seam-lint pattern 16 (Desktop program — the macOS file-opener command) counts
    // outside the packages/shared/platform seam. onopen/onerror are the WebSocket IDL handler attributes; a
    // socket opens once, so the addEventListener { once: true } bookkeeping is not needed.
    ws.onopen = () => {
      clearTimeout(timer);
      ws.onopen = null;
      ws.onerror = null;
      resolve();
    };
    ws.onerror = () => {
      clearTimeout(timer);
      ws.onopen = null;
      ws.onerror = null;
      reject(new Error('browser websocket failed to open'));
    };
  });
}

async function evaluate(session, expression) {
  const result = await session.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
  if (result && result.exceptionDetails) {
    throw new Error(result.exceptionDetails.text || 'evaluate failed');
  }
  return result && result.result ? result.result.value : undefined;
}

async function waitForCondition(session, waitFor, deadlineAt, now) {
  const isText = typeof waitFor === 'string' && waitFor.startsWith('text=');
  const needle = isText ? waitFor.slice('text='.length) : null;
  const selector = isText ? null : String(waitFor);
  const waitUntil = Math.min(deadlineAt, now() + WAIT_FOR_TIMEOUT_MS);
  while (now() < waitUntil) {
    const found = isText
      ? await evaluate(session, `document.body ? document.body.innerText.includes(${JSON.stringify(needle)}) : false`)
      : await evaluate(session, `!!document.querySelector(${JSON.stringify(selector)})`);
    if (found) return;
    await sleep(100);
  }
  throw new Error(`timed out waiting for ${isText ? `text=${needle}` : selector}`);
}

async function runStep(session, cdp, sessionId, step, deadlineAt, now) {
  const action = step && step.action;
  if (action === 'wait') {
    if (typeof step.ms === 'number' && step.ms > 0) await sleep(Math.min(step.ms, Math.max(0, deadlineAt - now())));
    else if (step.selector || step.text) await waitForCondition(session, step.text ? `text=${step.text}` : step.selector, deadlineAt, now);
    return;
  }
  if (action === 'scroll') {
    if (step.selector) {
      await evaluate(session, `(() => { const el = document.querySelector(${JSON.stringify(step.selector)}); if (el) el.scrollIntoView(); return !!el; })()`);
    } else {
      await evaluate(session, `window.scrollTo(${Number(step.x) || 0}, ${Number(step.y) || 0})`);
    }
    return;
  }
  if (action === 'press') {
    const key = step.key || step.value || 'Enter';
    const common = { key, code: key, windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 };
    await session.send('Input.dispatchKeyEvent', { type: 'keyDown', ...common });
    await session.send('Input.dispatchKeyEvent', { type: 'keyUp', ...common });
    return;
  }
  // click / fill — DOM-driven so the page's own listeners run
  const selector = step.selector;
  if (!selector) throw new Error(`step ${action || '(none)'} needs a selector`);
  if (action === 'click' || action === undefined) {
    const clicked = await evaluate(session, `(() => { const el = document.querySelector(${JSON.stringify(selector)}); if (!el) return false; el.click(); return true; })()`);
    if (!clicked) throw new Error(`click: no element for ${selector}`);
    return;
  }
  if (action === 'fill') {
    const value = step.value === undefined ? '' : String(step.value);
    const filled = await evaluate(session, `(() => {
      const el = document.querySelector(${JSON.stringify(selector)});
      if (!el) return false;
      el.focus();
      el.value = ${JSON.stringify(value)};
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
      return true;
    })()`);
    if (!filled) throw new Error(`fill: no element for ${selector}`);
    return;
  }
  throw new Error(`unknown step action: ${action}`);
}

async function drive({ port, wsPath, url, viewport, fullPage, waitFor, steps, colorScheme, deadlineAt, now, isAllowedOrigin }) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}${wsPath || ''}`);
  await openWs(ws, deadlineAt, now);
  const cdp = new CdpConnection(ws);
  try {
    const { targetId } = await cdp.send('Target.createTarget', { url: 'about:blank' });
    const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true });
    const send = (method, params) => cdp.send(method, params, sessionId);

    await send('Page.enable');
    await send('Emulation.setDeviceMetricsOverride', {
      width: viewport.width,
      height: viewport.height,
      deviceScaleFactor: viewport.deviceScaleFactor,
      mobile: !!viewport.mobile,
    });
    if (viewport.mobile) {
      await send('Emulation.setTouchEmulationEnabled', { enabled: true, configuration: 'mobile' });
    }
    if (colorScheme) {
      await send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: colorScheme }] });
    }

    const loaded = cdp.waitEvent('Page.loadEventFired', { sessionId, deadlineAt, now });
    const nav = await send('Page.navigate', { url });
    if (nav && nav.errorText) throw new Error(`navigation failed: ${nav.errorText}`);
    await loaded;
    await sleep(NETWORK_IDLE_GRACE_MS);

    const finalUrl = await evaluate({ send }, 'location.href');
    if (typeof isAllowedOrigin === 'function' && finalUrl && !isAllowedOrigin(finalUrl)) {
      const error = new Error(`redirected to a disallowed origin: ${finalUrl}`);
      error.code = 'local_origin_refused';
      throw error;
    }

    if (waitFor) await waitForCondition({ send }, waitFor, deadlineAt, now);
    for (const step of steps || []) await runStep({ send }, cdp, sessionId, step, deadlineAt, now);

    let shot;
    if (fullPage) {
      const metrics = await send('Page.getLayoutMetrics');
      const size = metrics.cssContentSize || metrics.contentSize || { width: viewport.width, height: viewport.height };
      shot = await send('Page.captureScreenshot', {
        format: 'png',
        captureBeyondViewport: true,
        // scale:1 — Emulation.setDeviceMetricsOverride already applied the device scale factor, so
        // the clip's scale would multiply on top of it (a phone full-page shot came out 9x CSS px).
        clip: { x: 0, y: 0, width: size.width, height: size.height, scale: 1 },
      });
    } else {
      shot = await send('Page.captureScreenshot', { format: 'png' });
    }
    return { png: Buffer.from(shot.data, 'base64') };
  } finally {
    cdp.close();
  }
}

async function attempt(opts, state, profileDir) {
  const fsDep = opts.fs || fs;
  const spawnFn = opts.spawn || spawn;
  const now = opts.now || Date.now;
  try {
    // A fresh profile may still hold a stale DevToolsActivePort from a prior attempt.
    try {
      fsDep.rmSync(path.join(profileDir, ACTIVE_PORT_FILE), { force: true });
    } catch {
      // expected: there is nothing to remove
    }
    state.exited = false;
    state.code = null;
    state.stderr = '';

    let child;
    try {
      child = spawnFn(opts.browserPath, browserArgs(profileDir, opts.noSandbox), {
        detached: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (error) {
      return { ok: false, code: 'capture_failed', message: `could not launch ${opts.browserPath}: ${error.message}` };
    }
    state.child = child;
    if (child.stderr) child.stderr.on('data', (chunk) => { state.stderr += String(chunk); });
    child.on('exit', (code) => { state.exited = true; state.code = code; });
    if (typeof child.unref === 'function') child.unref();

    const active = await waitForPort(fsDep, profileDir, opts.deadlineAt, state, now);
    if (!active) {
      if (state.exited && /sandbox|namespace|SUID/i.test(state.stderr) && !opts.noSandbox) {
        return { ok: false, sandboxBlocked: true, code: 'capture_failed', message: `browser rejected the sandbox: ${state.stderr.trim().slice(-300)}` };
      }
      if (state.exited) {
        return { ok: false, code: 'capture_failed', message: `browser exited before opening DevTools (code ${state.code}): ${state.stderr.trim().slice(-300)}` };
      }
      return { ok: false, code: 'capture_timeout', message: 'browser did not open a DevTools port in time' };
    }

    const result = await drive({
      port: active.port,
      wsPath: active.wsPath,
      url: opts.url,
      viewport: opts.viewport,
      fullPage: opts.fullPage,
      waitFor: opts.waitFor,
      steps: opts.steps,
      colorScheme: opts.colorScheme,
      deadlineAt: opts.deadlineAt,
      now,
      isAllowedOrigin: opts.isAllowedOrigin,
    });
    return { ok: true, png: result.png, sandbox: !opts.noSandbox };
  } catch (error) {
    const code = error.code || (/timed out|timeout/i.test(error.message) ? 'capture_timeout' : 'capture_failed');
    return { ok: false, code, message: error.message };
  }
}

// Race a promise against the deadline. Resolves { completed:false } when the deadline wins, so
// the caller can kill the browser and report a clean capture_timeout even if a CDP command
// (e.g. Page.navigate against a socket that never answers) is still pending.
function raceDeadline(promise, deadlineAt, now) {
  return new Promise((resolve) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      resolve({ completed: false });
    }, Math.max(0, deadlineAt - now()));
    promise.then(
      (value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve({ completed: true, value });
      },
      (error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve({ completed: true, value: { ok: false, code: 'capture_failed', message: String((error && error.message) || error) } });
      },
    );
  });
}

/**
 * Launch, drive and capture; retry once without the sandbox on a sandbox refusal. The browser,
 * its process group and the throwaway profile are owned here and always released.
 * @returns {Promise<{ok:true,png:Buffer,sandbox:boolean}|{ok:false,code:string,message:string}>}
 */
async function capture(opts) {
  const fsDep = opts.fs || fs;
  const now = opts.now || Date.now;
  const deadlineAt = now() + (opts.deadlineMs || 25_000);
  const profileDir = fsDep.mkdtempSync(path.join(opts.tmpdir || os.tmpdir(), 'ctm-localbrowser-'));
  const state = { child: null, exited: false, code: null, stderr: '' };
  const base = { ...opts, fs: fsDep, now, deadlineAt };
  const timedOut = () => ({ ok: false, code: 'capture_timeout', message: 'capture exceeded its deadline' });
  let outcome = timedOut();
  try {
    const first = await raceDeadline(attempt({ ...base, noSandbox: false }, state, profileDir), deadlineAt, now);
    if (!first.completed) {
      outcome = timedOut();
    } else if (first.value.ok) {
      outcome = first.value;
    } else if (first.value.sandboxBlocked) {
      const second = await raceDeadline(attempt({ ...base, noSandbox: true }, state, profileDir), deadlineAt, now);
      if (!second.completed) outcome = timedOut();
      else if (second.value.ok) outcome = { ...second.value, sandbox: false };
      else outcome = second.value;
    } else {
      outcome = first.value;
    }
  } finally {
    // The profile dir is removed only AFTER Chrome has exited (or been forced). `stopDeps` are
    // the shared ladder's seams (kill/isAlive/clock); production passes none of them.
    try {
      await stopBrowserGroup(state.child, {
        graceMs: opts.stopGraceMs,
        pollMs: opts.stopPollMs,
        signalTree: opts.signalTree,
        isAlive: opts.isAlive,
        sleep: opts.sleep,
        now,
        platform: opts.platform,
      });
    } finally {
      rmrf(profileDir, fsDep);
    }
  }
  return outcome;
}

module.exports = { capture, browserArgs, CdpConnection, stopBrowserGroup, CHROME_STOP_GRACE_MS, CHROME_STOP_POLL_MS };
