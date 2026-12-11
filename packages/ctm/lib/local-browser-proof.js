'use strict';

// The local browser proof
// primitive. CTM proves "this is a browser and not an agent session" from the operating system — the
// process at the far end of a loopback TCP socket — instead of a pairing ceremony.
//
// Attribution is the whole point: attribute the endpoint, not the message. The kernel-side
// attribution lives in the platform seam, `@memda/shared/platform/socket-peer`: the Linux tcp{,6} table
// scan, the fd-owner scan, the stat/exe/environ reads, and the darwin `lsof`/`ps` calls all live there,
// so this file spells no POSIX primitive of its own (platform-seam ratchet, patterns 9 and 15) and has
// no OS branch to keep in sync. Nothing here trusts a request header; a curl can forge those. The one
// sure input is the kernel's own 4-tuple.
// What stays here is the POLICY: the loopback guard, the deadline, the env-marker and browser
// tables, the verdict, and the CTM-owned pid set.
//
// The policy is fail-closed: any failure — a non-loopback peer, an unsupported platform, a lookup error or a
// timeout — issues nothing. It is never "allow on unknown". The verdict half (localBrowserVerdict) is
// pure and has no I/O so the policy table is unit-testable without a host.
//
// The whole call is bounded by `timeoutMs` (500 ms default) and reports `timeout`. Note what the
// deadline can and cannot do: the seam's Linux pass is SYNCHRONOUS, so the race below cannot interrupt a
// pass already in flight — it can only abandon its result. That is safe because the pass does no
// waiting and is bounded by the process count (observed ≈72 ms over ~900 processes). The
// deadline is the backstop for the darwin path's `lsof`/`ps` children.
//
// Wiring (the caller names these; this module only consumes them so it stays testable):
//   * session host / pty child pids — `require('../server-state').listSessions()` (server-state.js:129):
//     each row carries `.pid` (the spawned PTY root) and `.ptyProcess.pid`. The session-host pool pid
//     is `sessionHostManager._poolPid()` (lib/server-memory-sampler-runtime.js:11-15).
//   * the Memda daemon pid — `memdaSupervisor.getStatus().pid` (lib/memda-supervisor.js:2469, the row
//     built at :2157); the same process also writes `<data dir>/memda.pid` (lib/core-db-shrink.js:127).
// ctmProcessPids() takes both as injected getters and falls back to those accessors when they are
// absent, so a test injects a plain function and the server injects its live registry.

const path = require('node:path');
const fs = require('node:fs');
const { isLoopbackRequest } = require('@memda/shared/request-provenance');
const { socketPeerChain } = require('@memda/shared/platform/socket-peer');

// Any parent chain whose environment is readable and carries one of these keys is an agent
// session, full stop. The seam reads the environment (linux /proc/<pid>/environ, darwin `ps -E`) and
// classifies it against this table, which is passed in — the marker names are policy here, not OS access.
const AGENT_ENV_MARKERS = Object.freeze([
  'CTM_SESSION_ID',
  'CTM_PROCESS_ROLE',
  'CLAUDECODE',
  'CODEX_THREAD_ID',
  'MEMDA_API_TOKEN',
]);

// Positive browser recognition by executable path / name. Order matters: a "Google Chrome
// Helper" is Chrome, and a headless shell is caught earlier by AUTOMATION_BROWSER_PATTERNS. Every
// pattern is case-SENSITIVE on purpose: a path segment `/arc/` is not Arc, and a binary someone
// renamed to `CHROME` in a tmp dir is not a browser the owner is driving.
const BROWSER_EXE_PATTERNS = Object.freeze([
  { name: 'Chrome', re: /Google Chrome|google-chrome|\/opt\/google\/chrome\/chrome/ },
  { name: 'Chromium', re: /chromium/ },
  { name: 'Microsoft Edge', re: /Microsoft Edge|msedge/ },
  { name: 'Brave', re: /Brave Browser|brave-browser|(?:^|\/)brave(?:$|\/)/ },
  { name: 'Arc', re: /(?:^|\/)Arc(?:$|\/)|Arc\.app/ },
  { name: 'Firefox', re: /firefox-bin|Firefox\.app|(?:^|\/)firefox$/ },
  { name: 'Safari', re: /com\.apple\.WebKit\.Networking/ },
]);

// A headless / automation browser is an agent's browser, not the owner's. `--headless` cannot be
// seen from the kernel, so match the executable names and the driver-cache paths instead.
const AUTOMATION_BROWSER_PATTERNS = Object.freeze([
  /chrome-headless-shell/i,
  /headless_shell/i,
  /ms-playwright/i,
  /\.cache\/puppeteer/i,
]);

// The socket owner ITSELF must be the recognised browser. A browser's connection is always opened by a
// browser process (Chrome's network service, Firefox's socket process, WebKit.Networking), so an
// ancestor window would only admit non-browsers a browser happened to start (a shell under a terminal
// tab, a curl under a helper). 0 = owner only.
const BROWSER_SEARCH_HOPS = 0;

/** Report a routed failure. Never throws. */
function report(stage, error) {
  try {
    console.warn(`[local-browser-proof] ${stage}: ${(error && (error.message || error.code)) || String(error)}`);
  } catch { /* expected: a logger that itself throws must not become the call's verdict */ }
}

/**
 * Prove a loopback request's peer is a browser and nothing in its chain is CTM, Memda or an
 * agent session. Never throws; see the reason set in the header.
 *
 * @returns {Promise<{ok:true, pid:number, chain:Array<object>} | {ok:false, reason:string}>}
 */
async function attributeLoopbackPeer(req, options = {}) {
  const {
    timeoutMs = 500,
    platform = process.platform,
    fsImpl,
    execFileImpl,
    selfPid = process.pid,
  } = options;

  // Before any lookup. isLoopbackRequest also vetoes proxy/forwarding markers and the
  // reach/plugin/lan ingress socket marks, so a relayed request is never attributed.
  if (!isLoopbackRequest(req)) return { ok: false, reason: 'not_loopback' };

  const clientPort = Number(req?.socket?.remotePort);
  const serverPort = Number(req?.socket?.localPort);
  if (!Number.isInteger(clientPort) || clientPort <= 0) return { ok: false, reason: 'socket_not_found' };

  let timer = null;
  const deadline = new Promise((resolve) => {
    timer = setTimeout(() => resolve({ ok: false, reason: 'timeout' }), timeoutMs);
    if (typeof timer.unref === 'function') timer.unref();
  });
  try {
    // The seam owns the OS readers and their defaults; a test injects fsImpl/execFileImpl to run against
    // a fixture instead of the host's procfs/`lsof`.
    const work = socketPeerChain({
      clientPort,
      serverPort,
      remoteAddress: req?.socket?.remoteAddress,
      selfPid,
      platform,
      markers: AGENT_ENV_MARKERS,
      ...(fsImpl ? { fs: fsImpl } : {}),
      ...(execFileImpl ? { run: execFileImpl } : {}),
    });
    return await Promise.race([work, deadline]);
  } catch (error) {
    report('lookup', error);
    return { ok: false, reason: 'lookup_failed' };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** True when a proc is a headless / driver-cached browser (an agent's browser, never the owner's). */
function isAutomationBrowser(proc) {
  for (const pattern of AUTOMATION_BROWSER_PATTERNS) {
    if (proc.exe && pattern.test(proc.exe)) return true;
    if (proc.name && pattern.test(proc.name)) return true;
  }
  return false;
}

/** The BROWSER_EXE_PATTERNS row matching a proc's exe or name, or null. */
function matchBrowser(proc) {
  for (const pattern of BROWSER_EXE_PATTERNS) {
    if (proc.exe && pattern.re.test(proc.exe)) return pattern;
    if (proc.name && pattern.re.test(proc.name)) return pattern;
  }
  return null;
}

/**
 * Pure verdict over a resolved chain (owner first, ancestors after). No I/O.
 *
 * @param {Array<{pid:number, env?:string, exe?:string, name?:string}>} chain
 * @param {{ctmPids?: Set<number>}} [options]
 * @returns {{ok:true, browser:string} | {ok:false, reason:'chain_unresolved'|'ctm_process'|'agent_marker'|'automation_browser'|'not_browser'}}
 */
function localBrowserVerdict(chain, options = {}) {
  const ctmPids = options.ctmPids instanceof Set ? options.ctmPids : new Set(options.ctmPids || []);
  const procs = Array.isArray(chain) ? chain.filter((proc) => proc && Number.isInteger(proc.pid) && proc.pid > 0) : [];
  if (procs.length === 0) return { ok: false, reason: 'chain_unresolved' };

  for (const proc of procs) if (ctmPids.has(proc.pid)) return { ok: false, reason: 'ctm_process' };
  for (const proc of procs) if (proc.env === 'marker') return { ok: false, reason: 'agent_marker' };
  for (const proc of procs) if (isAutomationBrowser(proc)) return { ok: false, reason: 'automation_browser' };

  // The browser must be the socket owner (BROWSER_SEARCH_HOPS = 0); a browser
  // further up than that is not attributed, so the proof never widens to "some browser exists above".
  const window = procs.slice(0, BROWSER_SEARCH_HOPS + 1);
  for (const proc of window) {
    const match = matchBrowser(proc);
    if (match) return { ok: true, browser: match.name };
  }
  return { ok: false, reason: 'not_browser' };
}

/** Positive pids as a plain array from an array/SO of numbers or `{pid}` rows. */
function toPidList(value) {
  const out = [];
  for (const entry of value || []) {
    const pid = Number(entry && typeof entry === 'object' ? entry.pid : entry);
    if (Number.isInteger(pid) && pid > 0) out.push(pid);
  }
  return out;
}

/** default: the live CTM session PTY roots + their PTY children, from server-state. */
function defaultSessionPids() {
  try {
    const { listSessions } = require('../server-state');
    const out = [];
    for (const session of listSessions() || []) {
      if (Number.isInteger(session?.pid) && session.pid > 0) out.push(session.pid);
      const ptyPid = Number(session?.ptyProcess?.pid);
      if (Number.isInteger(ptyPid) && ptyPid > 0) out.push(ptyPid);
    }
    return out;
  } catch (error) {
    report('session-pids', error);
    return [];
  }
}

/**
 * default: the Memda daemon pid, from `<data dir>/memda.pid`. 0 when absent.
 * Async on purpose: this runs on the CTM main thread at wiring time, so it uses the promise API rather
 * than the sync one the main-thread ratchet forbids (ctmProcessPids awaits it either way).
 */
async function defaultMemdaPid() {
  try {
    const { getDataDir } = require('./data-dir');
    const raw = (await fs.promises.readFile(path.join(getDataDir(), 'memda.pid'), 'utf8')).trim();
    return parseInt(raw.split(/\s+/)[0], 10) || 0;
  } catch {
    return 0; // expected: a stopped Memda has no pid file — "no daemon pid" is the honest answer
  }
}

/**
 * The set of pids CTM itself owns: the server, the Memda daemon, and every live session host / PTY
 * child. A request whose chain touches any of them is an agent session.
 *
 * `deps.getSessionPids()` -> pids; `deps.getMemdaPid()` -> pid (either may be async). Both default to
 * the server's own registries (see the header's wiring note). Never spawns ps over all processes.
 *
 * @param {{getSessionPids?:Function, getMemdaPid?:Function, selfPid?:number}} [deps]
 * @returns {Promise<Set<number>>}
 */
async function ctmProcessPids(deps = {}) {
  const pids = new Set();
  pids.add(Number.isInteger(deps.selfPid) && deps.selfPid > 0 ? deps.selfPid : process.pid);
  try {
    const sessionPids = typeof deps.getSessionPids === 'function' ? await deps.getSessionPids() : defaultSessionPids();
    for (const pid of toPidList(sessionPids)) pids.add(pid);
  } catch (error) {
    report('ctm-process-pids:session', error);
  }
  try {
    const memdaPid = Number(typeof deps.getMemdaPid === 'function' ? await deps.getMemdaPid() : await defaultMemdaPid());
    if (Number.isInteger(memdaPid) && memdaPid > 0) pids.add(memdaPid);
  } catch (error) {
    report('ctm-process-pids:memda', error);
  }
  return pids;
}

module.exports = {
  attributeLoopbackPeer,
  localBrowserVerdict,
  ctmProcessPids,
  BROWSER_EXE_PATTERNS,
  AGENT_ENV_MARKERS,
};
