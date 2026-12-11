#!/usr/bin/env node
'use strict';

// Composer keystroke->paint latency probe for a RUNNING dev CTM instance.
//
// Opens the dashboard in headless Chromium (playwright from the repo's node_modules),
// creates a plain `bash` session, types N printable keys at ~HZ into the terminal's
// helper textarea, and reports per-key keystroke->paint percentiles. Two independent
// client-side measurements are collected for every key:
//
//   1. Event Timing API (`PerformanceObserver({ type: 'event' })`) `duration` for the
//      keydown/keypress entries -- the browser's own keydown->next-paint number.
//   2. keydown->rAF: an in-page capture-phase keydown listener stamps `performance.now()`,
//      then a rAF poll waits until the typed prefix has landed in the xterm buffer.
//
// The server's own typing-interaction trace is pulled afterwards (flat `*Ms` stage deltas
// against `browser-keydown`) when the telemetry is available.
//
// `--mode lines` types L
// lines of K printable keys + Enter, pausing `--line-pause-ms` between them, so EVERY line
// opens a NEW typed-line observation (the first printable keystroke of each line
// runs `getIdentity` -> the trusted-repo lstat walk on the server main thread). It reports the
// overall distribution AND the first key of each line separately, and pulls the server's
// `syncIo` tripwire table so a run shows whether `lstatSync` under `ws:message` grows with the
// line count. `--assert-p95 N` exits 3 on an over-budget overall p95.
//
// Dev-instance only: refuses port 3456 (the running instance) and never writes product state
// beyond one throwaway bash session it kills on exit.
//
// Usage:
//   node packages/ctm/bin/composer-typing-latency.js --port 4209 --keys 200 --hz 10 --label idle
//   node packages/ctm/bin/composer-typing-latency.js --port 4209 --out /tmp/run-b.json
//   node packages/ctm/bin/composer-typing-latency.js --port 4209 --mode lines --lines 20 \
//     --line-keys 8 --hz 10 --label before-inject8 --out /tmp/before.json --assert-p95 60
//
// Options:
//   --port N        dev CTM port (required; 3456 is refused)
//   --host H        host (default 127.0.0.1)
//   --mode M        keys (default) | lines
//   --keys N        number of keys to type in keys mode (default 200)
//   --hz N          target keystroke cadence in Hz (default 10)
//   --warmup N      keys typed before sampling starts, keys mode (default 5)
//   --lines N       lines to type in lines mode (default 20)
//   --line-keys K   printable keys per line in lines mode (default 8)
//   --line-pause-ms MS  pause after Enter before the next line (default 1500)
//   --assert-p95 N  exit 3 when the overall p95 exceeds N ms (default: no assert)
//   --label S       free-form label echoed into the JSON (e.g. idle / rps-load)
//   --out PATH      write the JSON result here (default stdout)
//   --timeout MS    per-key rAF wait budget (default 8000)

const fs = require('fs');
const path = require('path');
const http = require('http');

const ROOT = path.resolve(__dirname, '..', '..', '..');

function parseArgs(argv) {
  const out = {
    port: 0, host: '127.0.0.1', mode: 'keys', keys: 200, hz: 10, warmup: 5,
    lines: 20, lineKeys: 8, linePauseMs: 1500, assertP95: null,
    label: '', out: '', timeout: 8000,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    const next = () => argv[++i];
    if (a === '--port') out.port = Number(next());
    else if (a === '--host') out.host = String(next());
    else if (a === '--mode') out.mode = String(next());
    else if (a === '--keys') out.keys = Number(next());
    else if (a === '--hz') out.hz = Number(next());
    else if (a === '--warmup') out.warmup = Number(next());
    else if (a === '--lines') out.lines = Number(next());
    else if (a === '--line-keys') out.lineKeys = Number(next());
    else if (a === '--line-pause-ms') out.linePauseMs = Number(next());
    else if (a === '--assert-p95') out.assertP95 = Number(next());
    else if (a === '--label') out.label = String(next());
    else if (a === '--out') out.out = String(next());
    else if (a === '--timeout') out.timeout = Number(next());
    else if (a === '--help' || a === '-h') { console.log('see the header comment for usage'); process.exit(0); }
    else { console.error(`unknown argument: ${a}`); process.exit(2); }
  }
  if (!Number.isFinite(out.port) || out.port <= 0) { console.error('--port is required'); process.exit(2); }
  if (out.port === 3456) { console.error('refusing to run against the primary CTM on 3456'); process.exit(2); }
  if (out.mode !== 'keys' && out.mode !== 'lines') { console.error(`--mode must be "keys" or "lines" (got ${out.mode})`); process.exit(2); }
  if (out.assertP95 !== null && !Number.isFinite(out.assertP95)) { console.error('--assert-p95 must be a number'); process.exit(2); }
  // A line's first keystroke is a per-line token of at least 6 printable chars (see the lines loop),
  // so a shorter --line-keys would be silently widened to the token length. Refuse instead of lying.
  if (!Number.isFinite(out.lineKeys) || out.lineKeys < 6) {
    console.error(`--line-keys must be a number >= 6 (got ${out.lineKeys}); shorter lines are widened by each line's unique token`);
    process.exit(2);
  }
  return out;
}

// Percentile over a numeric array (nearest-rank, matching tests/event-loop-soak.js).
function pctl(values, p) {
  if (!values.length) return null;
  const sorted = values.slice().sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))];
}

function stats(values) {
  const ok = values.filter((v) => Number.isFinite(v) && v >= 0);
  if (!ok.length) return null;
  const sum = ok.reduce((a, b) => a + b, 0);
  return {
    n: ok.length,
    p50: pctl(ok, 0.5), p95: pctl(ok, 0.95), p99: pctl(ok, 0.99),
    max: Math.max(...ok), mean: Math.round(sum / ok.length),
  };
}

function roundStats(s) {
  if (!s) return null;
  return { n: s.n, p50: Math.round(s.p50), p95: Math.round(s.p95), p99: Math.round(s.p99), max: Math.round(s.max), mean: Math.round(s.mean) };
}

function httpGetJson(host, port, p) {
  return new Promise((resolve) => {
    const req = http.get({ host, port, path: p, timeout: 8000 }, (res) => {
      let b = '';
      res.on('data', (c) => { b += c; });
      res.on('end', () => { try { resolve(JSON.parse(b)); } catch { resolve(null); } });
    });
    req.on('error', () => resolve(null));
    req.on('timeout', () => { req.destroy(); resolve(null); });
  });
}

function loadPlaywright() {
  try { return require('playwright'); }
  catch { /* expected: playwright is hoisted to the repo-root node_modules, so a bare require from bin/ may miss it; the explicit walk below is the fallback */ }
  let fallbackError = null;
  try {
    // A literal path.join(__dirname, ...) walk, so this stays a STATIC specifier the impact graph
    // can follow (tools/dynamic-require-lint.js) — ROOT is the same three-level climb.
    return require(path.join(__dirname, '..', '..', '..', 'node_modules', 'playwright'));
  } catch (error) {
    fallbackError = error;
  }
  console.error(`playwright not resolvable from ${ROOT}/node_modules: ${fallbackError && fallbackError.message}`);
  process.exit(3);
}

// The in-page probe bodies (install / focus / wait) are INLINE function literals at their
// `page.evaluate(...)` call sites below, never module-level named functions serialized with
// `Function.prototype.toString()`: the free identifiers they touch (`window`, `document`,
// `performance`, `requestAnimationFrame`, `PerformanceObserver`) are browser globals, and only an
// inline literal handed straight to `page.evaluate` is statically known to run in the page
// (tools/dangling-global-lint.js). Every timestamp is `performance.now()` on the page
// timeline, so a difference is a real keystroke->paint duration.

// The two typing loops `main` drives (split out of it to keep it under the function-size limit).
// `probe` carries the page, the parsed options, the result being filled, the shared key helpers and
// the pacing interval; each loop pushes its keystroke->paint durations into `rtt`.
async function runLinesMode(probe, rtt) {
  const { page, opts, result, pressAndWait, focusTerminal, intervalMs, alphabet } = probe;
  // ── lines mode: L lines of K printable keys + Enter, pausing between lines ──────────────
  const lines = Math.max(1, Math.floor(opts.lines) || 1);
  const lineKeys = Math.max(1, Math.floor(opts.lineKeys) || 1);
  const pauseMs = Math.max(0, Math.floor(opts.linePauseMs) || 0);
  const firstKeyRtt = [];
  const restKeyRtt = [];
  const perLine = [];
  result.perLine = perLine;
  for (let li = 0; li < lines; li += 1) {
    // A UNIQUE per-line token is the line's FIRST printable keystroke and keeps the typed tail
    // collision-proof (no earlier echo can satisfy `endsWith`). Random suffix → no cross-line
    // or cross-run match.
    const token = 'z' + li.toString(36) + require('crypto').randomBytes(2).toString('hex');
    let text = token;
    for (let i = 0; text.length < lineKeys; i += 1) text += alphabet[i % alphabet.length];
    text = text.slice(0, Math.max(lineKeys, token.length));
    const lineRtt = [];
    for (let i = 0; i < text.length; i += 1) {
      const { paintedAt, keydown, cycleStart, focus } = await pressAndWait(text[i], text.slice(0, i + 1), 'tail');
      if (!focus || !focus.ok) result.focusFailures.push({ line: li, i, focus });
      if (keydown && Number.isFinite(paintedAt) && paintedAt >= 0) lineRtt.push(paintedAt - keydown.t);
      result.samples.push(paintedAt >= 0 ? Math.round(paintedAt - (keydown ? keydown.t : paintedAt)) : -1);
      const elapsed = Date.now() - cycleStart;
      if (elapsed < intervalMs) await page.evaluate((ms) => new Promise((r) => setTimeout(r, ms)), intervalMs - elapsed);
    }
    // Enter closes the line's observation; the pause lets the next line open a fresh one.
    await focusTerminal();
    await page.keyboard.press('Enter');
    if (lineRtt.length) { firstKeyRtt.push(lineRtt[0]); restKeyRtt.push(...lineRtt.slice(1)); }
    perLine.push({ line: li, n: lineRtt.length, first: lineRtt.length ? Math.round(lineRtt[0]) : null });
    if (pauseMs) await page.evaluate((ms) => new Promise((r) => setTimeout(r, ms)), pauseMs);
  }
  result.firstKey = roundStats(stats(firstKeyRtt));
  result.restKeys = roundStats(stats(restKeyRtt));
  rtt.push(...firstKeyRtt, ...restKeyRtt);
}

async function runKeysMode(probe, rtt) {
  const { page, opts, result, pressAndWait, intervalMs, alphabet } = probe;
  // A per-run random marker is typed (and echoed) FIRST, so the growing prefix this probe
  // waits for can never be satisfied by unrelated buffer text (a shell prompt, banner output).
  // Without it every short prefix matches somewhere on screen and the measurement collapses to
  // one rAF frame (~16 ms) — which is exactly the artifact this guards against.
  const marker = 'z' + require('crypto').randomBytes(4).toString('hex');
  result.marker = marker;

  // Type the marker itself first (unmeasured). Its prefix is the anchor every later wait uses.
  const markerChars = marker.split('');
  for (let i = 0; i < markerChars.length; i += 1) {
    const { cycleStart } = await pressAndWait(markerChars[i], markerChars.slice(0, i + 1).join(''), 'prefix');
    const elapsed = Date.now() - cycleStart;
    if (elapsed < intervalMs) await page.evaluate((ms) => new Promise((r) => setTimeout(r, ms)), intervalMs - elapsed);
  }

  // ONE monotonic character sequence: the warm-up keys are the first `opts.warmup` chars of the
  // very same sequence the sampled keys continue. Two separate sequences would both start at
  // 'a', so the buffer would read `…ab` + `abc…` = `…ababc…` while the probe waited for the
  // contiguous `…abc…` — a prefix that can never appear, so every sampled key timed out.
  const total = opts.warmup + opts.keys;
  const seq = [];
  for (let i = 0; i < total; i += 1) seq.push(alphabet[i % alphabet.length]);
  for (let i = 0; i < total; i += 1) {
    const prefix = marker + seq.slice(0, i + 1).join('');
    const { paintedAt, keydown, cycleStart, focus } = await pressAndWait(seq[i], prefix, 'prefix');
    if (!focus || !focus.ok) result.focusFailures.push({ i, focus });
    if (i < opts.warmup) { await page.evaluate((ms) => new Promise((r) => setTimeout(r, ms)), intervalMs); continue; }
    if (keydown && Number.isFinite(paintedAt) && paintedAt >= 0) rtt.push(paintedAt - keydown.t);
    result.samples.push(paintedAt >= 0 ? Math.round(paintedAt - (keydown ? keydown.t : paintedAt)) : -1);
    const elapsed = Date.now() - cycleStart;
    if (elapsed < intervalMs) {
      await page.evaluate((ms) => new Promise((r) => setTimeout(r, ms)), intervalMs - elapsed);
    }
  }
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const { chromium } = loadPlaywright();
  const base = `http://${opts.host}:${opts.port}`;

  const browser = await chromium.launch({ headless: true });
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await context.newPage();
  const pageErrors = [];
  page.on('pageerror', (e) => pageErrors.push(String(e && e.message || e)));

  const result = {
    label: opts.label || null, port: opts.port, host: opts.host,
    node: process.version, commit: null, startedAt: new Date().toISOString(),
    mode: opts.mode,
    keys: opts.keys, hz: opts.hz, marker: null, stateSync: null, sessions: null,
    lines: opts.mode === 'lines' ? opts.lines : null,
    lineKeys: opts.mode === 'lines' ? opts.lineKeys : null,
    linePauseMs: opts.mode === 'lines' ? opts.linePauseMs : null,
    n: 0, p50: null, p95: null, p99: null, max: null, mean: null,
    firstKey: null, restKeys: null, perLine: null,
    eventTiming: null, eventTimingFallback: null,
    stageP95: null, stageCounts: null, interactionsSeen: 0,
    slowRowStageP95: null, slowRowStageCounts: null, slowRows: 0,
    syncIo: null, assertP95: null, assertP95Pass: null, assertP95Failed: null,
    samples: [], focusFailures: [], pageErrors,
  };
  const sessionId = require('crypto').randomUUID();

  try {
    await page.goto(`${base}/index.html`, { waitUntil: 'domcontentloaded', timeout: 30000 });
    await page.waitForFunction(() => window._ctmState && window._ctmState.ws && window._ctmState.ws.readyState === 1, null, { timeout: 30000 });
    await page.waitForFunction(() => window._ctmState && window._ctmState._serverReady === true, null, { timeout: 60000 });
    result.stateSync = await page.evaluate(() => window.CTM_STATE_SYNC === true);
    result.commit = await page.evaluate(() => (window.__CTM_BUILD__ && window.__CTM_BUILD__.commit) || null);
    result.sessions = await page.evaluate(() => (window._ctmState.sessions ? window._ctmState.sessions.size : null));

    // Plain bash session, created over the page's own authenticated socket.
    await page.evaluate((id) => new Promise((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error('create timeout')), 30000);
      const onMessage = (ev) => {
        let m; try { m = JSON.parse(ev.data); } catch { return; }
        if (m.type === 'created' && m.id === id) { clearTimeout(timeout); window._ctmState.ws.removeEventListener('message', onMessage); resolve(); }
        else if (m.type === 'error' && m.id === id) { clearTimeout(timeout); reject(new Error(m.code || 'error')); }
      };
      window._ctmState.ws.addEventListener('message', onMessage);
      window._ctmState.ws.send(JSON.stringify({ type: 'create', id, cmd: 'bash', cols: 120, rows: 30 }));
    }), sessionId);

    await page.waitForFunction((sid) => {
      const s = window._ctmState && window._ctmState.sessions.get(sid);
      return s && s.term && document.querySelector(`[id="term-${sid}"] .xterm-helper-textarea`);
    }, sessionId, { timeout: 30000, polling: 250 });
    await page.waitForFunction((sid) => window._ctmState && window._ctmState.activeTab === sid, sessionId, { timeout: 30000 });

    // Install the capture keydown stamp, the Event Timing observer, and the buffer reader. Inline
    // literal (see the note above): `window`/`document`/`performance`/`PerformanceObserver` are
    // browser globals this code only ever runs against inside the page.
    await page.evaluate(({ sel, sid }) => {
      const textarea = document.querySelector(sel);
      if (!textarea) throw new Error('xterm helper textarea not found');
      textarea.focus();
      const probe = {
        sid,
        bufferText() {
          const s = window._ctmState.sessions.get(probe.sid);
          const b = s.term.buffer.active;
          let t = '';
          for (let i = 0; i < b.length; i += 1) { const line = b.getLine(i); if (line) t += line.translateToString(true) + '\n'; }
          return t;
        },
      };
      probe.events = [];
      probe.keydown = null;
      probe.observer = null;
      probe.onKeyDown = (event) => {
        // Match by CLASS, not by the element captured at install time: the terminal DOM is rebuilt
        // on some state-sync repaints, so a captured node goes stale and would stop recording.
        const target = event.target;
        if (!target || !target.classList || !target.classList.contains('xterm-helper-textarea')) return;
        probe.keydown = { key: event.key, t: performance.now() };
      };
      try {
        probe.observer = new PerformanceObserver((list) => {
          for (const entry of list.getEntries()) {
            if (entry.entryType === 'event' && (entry.name === 'keydown' || entry.name === 'keypress')) {
              probe.events.push({ name: entry.name, duration: entry.duration, interactionId: entry.interactionId, startTime: entry.startTime });
            }
          }
        });
        // durationThreshold 0: Event Timing otherwise reports only events slower than 104 ms
        // (the spec default), which would hide the very distribution this probe exists to measure.
        probe.observer.observe({ type: 'event', buffered: false, durationThreshold: 0 });
      } catch { /* expected: Event Timing may be unsupported in this Chromium build; rAF timing still stands */ }
      document.addEventListener('keydown', probe.onKeyDown, true);
      window.__ctmTypingProbe = probe;
    }, { sel: `[id="term-${sessionId}"] .xterm-helper-textarea`, sid: sessionId });

    const alphabet = 'abcdefghijklmnopqrstuvwxyz0123456789';
    const focusSel = `[id="term-${sessionId}"] .xterm-helper-textarea`;
    // Re-resolve the helper textarea from the live DOM and focus it. The terminal subtree can be
    // rebuilt between keys, which detaches a node captured earlier and silently drops every later
    // keystroke (the browser sends keys to `document.activeElement`, which falls back to <body>).
    // Returns whether the *current* textarea is focused, so a lost focus is visible.
    const focusTerminal = () => page.evaluate((sel) => {
      const el = document.querySelector(sel);
      if (!el) return { ok: false, reason: 'missing' };
      if (document.activeElement !== el) el.focus();
      return { ok: document.activeElement === el, activeEl: String(document.activeElement && document.activeElement.className || '') };
    }, focusSel);
    // Wait for the typed needle to land: keys mode matches it anywhere in the flattened buffer,
    // lines mode matches the LAST non-empty line's tail (a 1-char prefix cannot be `includes`-matched
    // reliably — prompt text or an earlier echo — but the line being typed is always the last one,
    // so `endsWith` names the first keystroke too, the one the server's `getIdentity` path runs on).
    const waitForPaint = (mode, needle) => page.evaluate(({ mode: m, needle: n, timeoutMs }) => {
      const probe = window.__ctmTypingProbe;
      const flat = () => probe.bufferText().replace(/[\r\n]/g, '');
      return new Promise((resolve) => {
        const deadline = performance.now() + timeoutMs;
        const tick = () => {
          if (m === 'tail') {
            const lines = probe.bufferText().split('\n').map((l) => l.replace(/\s+$/, '')).filter((l) => l.length);
            const last = lines.length ? lines[lines.length - 1] : '';
            if (last.endsWith(n)) return resolve(performance.now());
          } else if (flat().includes(n)) {
            return resolve(performance.now());
          }
          if (performance.now() > deadline) return resolve(-1);
          requestAnimationFrame(tick);
        };
        tick();
      });
    }, { mode, needle, timeoutMs: opts.timeout });

    const pressAndWait = async (ch, needle, mode) => {
      const cycleStart = Date.now();
      // Re-resolve + re-focus the live textarea every key: without this a rebuilt terminal subtree
      // detaches the node and later keys are dropped on the floor.
      const focus = await focusTerminal();
      await page.evaluate(() => { window.__ctmTypingProbe.keydown = null; });
      await page.keyboard.press(ch);
      const paintedAt = await waitForPaint(mode, needle);
      const keydown = await page.evaluate(() => { const p = window.__ctmTypingProbe.keydown; return p ? { key: p.key, t: p.t } : null; });
      return { paintedAt, keydown, cycleStart, focus };
    };

    const intervalMs = Math.max(1, Math.round(1000 / Math.max(1, opts.hz)));
    const rtt = [];

    const probe = { page, opts, result, pressAndWait, focusTerminal, intervalMs, alphabet };
    if (opts.mode === 'lines') await runLinesMode(probe, rtt);
    else await runKeysMode(probe, rtt);

    const eventEntries = await page.evaluate(() => window.__ctmTypingProbe.events);
    result.eventTiming = stats(eventEntries.filter((e) => e.name === 'keydown').map((e) => e.duration));
    if (!result.eventTiming) result.eventTimingFallback = stats(eventEntries.map((e) => e.duration));

    const overall = stats(rtt);
    if (overall) { result.n = overall.n; result.p50 = Math.round(overall.p50); result.p95 = Math.round(overall.p95); result.p99 = Math.round(overall.p99); result.max = Math.round(overall.max); result.mean = overall.mean; }

    // The server's sync-I/O tripwire, so a lines run shows whether the first keystroke's
    // `getIdentity` walk landed: `syncIo.top` rows `{fn, context, count, sumMs, maxMs}`. Widened
    // past the default 10 so `lstatSync` under `ws:message` cannot fall off the ranked slice.
    const perf = await httpGetJson(opts.host, opts.port, '/api/diagnostics/perf-summary?censusLimit=256');
    const syncTop = perf && perf.syncIo && Array.isArray(perf.syncIo.top) ? perf.syncIo.top : [];
    result.syncIo = {
      enabled: !!(perf && perf.syncIo && perf.syncIo.enabled),
      censusEnabled: !!(perf && perf.syncIo && perf.syncIo.censusEnabled),
      lstatUnderWsMessage: syncTop
        .filter((r) => r && r.fn === 'lstatSync' && r.context === 'ws:message')
        .map((r) => ({ fn: r.fn, context: r.context, count: r.count, sumMs: r.sumMs, maxMs: r.maxMs })),
      top: syncTop.slice(0, 20),
    };

    // Server-side per-interaction stages, from the perf-summary snapshot: every stage's delta in
    // ms measured against this interaction's own `browser-keydown` (the same delta
    // lib/typing-interaction-trace.js#stageDelta reports). Covers EVERY interaction for this
    // session, not only the slow rows.
    const interactions = (perf && perf.typingInteractions && Array.isArray(perf.typingInteractions.interactions)
      ? perf.typingInteractions.interactions : []).filter((row) => row && row.sessionId === sessionId);
    const stageNames = ['server-received', 'host-posted', 'pty-written', 'pty-output', 'worker-received',
      'mirror-written', 'frame-posted', 'frame-arrived', 'mirror-revision', 'frame-sent',
      'socket-received', 'apply-started', 'applied', 'ack-received', 'painted'];
    const stageP95 = {}; const stageCounts = {};
    for (const name of stageNames) {
      const vals = interactions
        .map((row) => {
          const end = row.stages && row.stages[name] && Number(row.stages[name].at);
          const start = row.stages && row.stages['browser-keydown'] && Number(row.stages['browser-keydown'].at);
          if (!Number.isFinite(end) || !Number.isFinite(start)) return null;
          return Math.max(0, end - start);
        })
        .filter((v) => v !== null);
      if (vals.length) { stageP95[name] = pctl(vals, 0.95); stageCounts[name] = vals.length; }
    }
    result.stageP95 = Object.keys(stageP95).length ? stageP95 : null;
    result.stageCounts = Object.keys(stageCounts).length ? stageCounts : null;
    result.interactionsSeen = interactions.length;

    // The durable `typing-interaction-slow` rows (only interactions slow enough to be recorded) --
    // flat `*Ms` deltas against browser-keydown.
    const diag = await httpGetJson(opts.host, opts.port, '/api/diagnostics/session-diagnostics?event=typing-interaction-slow&limit=500');
    const rows = (diag && Array.isArray(diag.rows) ? diag.rows : []).map((r) => (r && r.payload && typeof r.payload === 'object' ? r.payload : r)).filter(Boolean);
    const slowNames = ['serverReceivedMs', 'ptyWrittenMs', 'ptyOutputMs', 'framePostedMs', 'frameSentMs', 'mirrorRevisionMs', 'paintedMs', 'ktpMs'];
    const slowStageP95 = {}; const slowStageCounts = {};
    for (const name of slowNames) {
      const vals = rows.map((r) => r[name]).filter((v) => Number.isFinite(v) && v >= 0);
      if (vals.length) { slowStageP95[name] = pctl(vals, 0.95); slowStageCounts[name] = vals.length; }
    }
    result.slowRowStageP95 = Object.keys(slowStageP95).length ? slowStageP95 : null;
    result.slowRowStageCounts = Object.keys(slowStageCounts).length ? slowStageCounts : null;
    result.slowRows = rows.length;
  } finally {
    try { await page.evaluate((sid) => { try { window._ctmState.ws.send(JSON.stringify({ type: 'kill', id: sid })); } catch { /* expected: the socket may already be closed when the page is going away; the session dies with the process */ } }, sessionId); } catch { /* expected: the page may be gone before the kill is sent; the throwaway session is torn down with the browser below */ }
    try { await page.evaluate(() => { const p = window.__ctmTypingProbe; if (p && p.observer) p.observer.disconnect(); if (p && p.onKeyDown) document.removeEventListener('keydown', p.onKeyDown, true); }); } catch { /* expected: the page may be gone; its observer and listener die with it */ }
    try { await context.close(); } catch { /* expected: the context may already be closed after a page crash; shutdown still proceeds to browser.close() */ }
    try { await browser.close(); } catch { /* expected: the browser process may already be gone; nothing left to close */ }
  }

  // `--assert-p95 N` fails the run (exit 3) when the OVERALL p95 exceeds N. Recorded in the
  // JSON either way so a caller can read the verdict without parsing stderr.
  if (opts.assertP95 !== null) {
    result.assertP95 = opts.assertP95;
    if (!Number.isFinite(result.p95)) {
      // FAIL CLOSED: a run that measured nothing cannot certify a budget. An unmeasured p95 (n=0 —
      // every key timed out) is a FAILED gate, never a silent pass: the caller asked for a verdict.
      result.assertP95Pass = false;
      result.assertP95Failed = `overall p95 unmeasured (n=${result.n}); --assert-p95 cannot be certified`;
    } else {
      result.assertP95Pass = result.p95 <= opts.assertP95;
      if (!result.assertP95Pass) result.assertP95Failed = `overall p95 ${result.p95}ms > ${opts.assertP95}ms`;
    }
  }

  result.finishedAt = new Date().toISOString();
  const json = JSON.stringify(result, null, 2);
  if (opts.out) { fs.mkdirSync(path.dirname(opts.out), { recursive: true }); fs.writeFileSync(opts.out, json + '\n'); console.log(`wrote ${opts.out}`); }
  console.log(json);
  if (result.assertP95Failed) {
    console.error(`[assert-p95] FAIL: ${result.assertP95Failed}`);
    process.exitCode = 3;
  }
}

main().catch((error) => { console.error('composer-typing-latency error:', error && error.stack || error); process.exit(1); });
