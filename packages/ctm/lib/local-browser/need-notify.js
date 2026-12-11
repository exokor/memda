'use strict';

// ONE
// deduped "tool unavailable" notification when an agent NEEDED the screenshot/browser tool and hit a
// gap, naming the cause and the ONE fix step — instead of failing silently.
//
// A "need" is a call to `capture_page` (MCP or CLI) or to an owner-Chrome tool that ends in one of the
// four unavailable codes below. Listing tools is not a need: nothing fires just because a session
// started. The session itself already gets the code and the fix as the tool result; this module is the
// owner-facing half — the phone push and the in-app toast.
//
// DEDUPE. Key `tool_unavailable:<machineId>:<code>`. ONE notification per key per 12 h; a repeat
// inside the window increments the stored row's counter instead of sending. A SUCCESS clears the key, so
// a later regression notifies again. The state lives in a small JSON file under `getDataDir()`
// (`tool-unavailable-notify.json`, written atomically: tmp + rename) so it survives a CTM restart —
// `reportSuccess` deletes the row, and a fresh process reloads the rows from disk.
//
// SURFACES. (1) the phone, through `lib/mobile-notification-dispatcher.js`'s shared
// instance, category `tool_unavailable`, severity `medium` (NOT a quiet-hours waker); (2) the CTM
// in-app feed/toast the web UI already renders for server-side events — the WS `{type:'toast'}` frame
// (public/index.html `case 'toast'` → `toast(msg.message, {type: msg.level})`). Desktop `osascript` is
// NOT used.
//
// WHY THE SEAMS ARE INJECTED (not required). This module is in `lib/`, which may not reach `server/**`
// (lint/dependency-rules.json's `backend` ladder), so the browser fan-out (`server/parts/30-wait-state.js`
// `broadcastToAll`) is a configuration seam: production wiring installs it with
// `configure({ notifyFeed: (frame) => waitState.broadcastToAll(frame) })`. Every effect is injectable
// (`now`, `notifyMobile`, `notifyFeed`, `machine`, `sessionTitle`, `store`) so a unit test drives the
// 12 h window and the atomic store with no clock, no DB, no port and no real filesystem.

const fs = require('fs');
const path = require('path');
// Owner-only storage (0700 dir / 0600 file) comes through the packages/shared/platform seam
// (platform-seam-lint pattern 6, the "Owner-only mode literal" seam → secure-fs): no raw
// `0o[67]00` literal lives outside packages/shared/platform.
const { ensurePrivateRoot, OWNER_FILE_MODE } = require('@memda/shared/platform/secure-fs.js');
// This machine's own name comes from
// the ONE label policy (machine-self), never from `os.hostname()`; an unnamed machine reads the policy's
// fixed word.
const { ownerNameOf, machineOwnerName, THIS } = require('../machine-owner-label');
// The one file replace (retrying on win32) comes through the seam too (platform-seam-lint pattern 19).
const { renameReplace } = require('@memda/shared/platform/fs-replace.js');

/** One notification per key per 12 h. */
const DEDUPE_WINDOW_MS = 12 * 60 * 60 * 1000;

/** The phone body is ≤ 140 chars after substitution. */
const BODY_MAX = 140;

/** The durable dedupe map's file name inside `getDataDir()`. */
const STATE_FILE_NAME = 'tool-unavailable-notify.json';

/**
 * ONLY these codes notify. Anything else is a `{sent:false}` no-op (a need we do not have a fix
 * step for is not the owner's interruption).
 */
const NOTIFY_CODES = Object.freeze([
  'local_browser_missing',
  'chrome_host_ambiguous',
  'chrome_host_unreachable',
  'chrome_remote_debugging_off',
]);

/** The three owner-lane codes `reportSuccess({code:'owner'})` clears (all but the local one). */
const OWNER_CODES = Object.freeze([
  'chrome_host_ambiguous',
  'chrome_host_unreachable',
  'chrome_remote_debugging_off',
]);

/**
 * `chrome_remote_debugging_off` "(or the door's existing equivalent)". The door
 * (`lib/chrome-door/executor.js`) already answers `chrome_remote_debugging_off`; the extra spellings
 * here let a caller hand over its own code without a second canonical name drifting into the rows.
 */
const CODE_ALIASES = Object.freeze({
  remote_debugging_off: 'chrome_remote_debugging_off',
  chrome_debugging_off: 'chrome_remote_debugging_off',
  debugging_off: 'chrome_remote_debugging_off',
});

/** The canonical code for a caller's code, or '' when the code does not notify. */
function resolveCode(code) {
  const raw = String(code == null ? '' : code).trim();
  if (!raw) return '';
  const canonical = CODE_ALIASES[raw] || raw;
  return NOTIFY_CODES.includes(canonical) ? canonical : '';
}

/** The hub names a caller passed, as clean non-empty strings. */
function _hubs(hubNames) {
  return (Array.isArray(hubNames) ? hubNames : []).map((name) => String(name == null ? '' : name).trim()).filter(Boolean);
}

/** Clamp to the body budget. */
function _clampBody(body) {
  const text = String(body || '');
  return text.length <= BODY_MAX ? text : `${text.slice(0, BODY_MAX - 1)}…`;
}

/**
 * Append ` Needed by <title>.` when the requesting session's title is known. The session title is
 * truncated FIRST (the sentence above is the actionable half), and the whole body stays ≤ 140 chars; a
 * body that cannot fit even without a title is clamped on its own.
 */
function _withSession(body, sessionTitle) {
  const title = String(sessionTitle || '').trim();
  if (!title) return _clampBody(body);
  const suffix = (name) => ` Needed by ${name}.`;
  const candidate = `${body}${suffix(title)}`;
  if (candidate.length <= BODY_MAX) return candidate;
  // Room left for the title once the base body and the ` Needed by … .` frame are accounted for.
  const room = BODY_MAX - String(body).length - suffix('').length;
  if (room < 1) return _clampBody(body);
  const shortened = title.length > room ? `${title.slice(0, Math.max(1, room - 1))}…` : title;
  return _clampBody(`${body}${suffix(shortened)}`);
}

/**
 * The title/body for a code, with `<machine>`, the hub names and the requesting session's
 * title substituted. PURITY: no clock, no fs — a pure function of its arguments, so the table is a
 * table test. Returns null for a code that does not notify.
 *
 * @param {string} code one of NOTIFY_CODES (canonical)
 * @param {{machine?: string, hubNames?: string[], sessionTitle?: string}} [context]
 * @returns {{title: string, body: string}|null}
 */
function wordsFor(code, { machine = '', hubNames = [], sessionTitle = '' } = {}) {
  const canonical = resolveCode(code);
  if (!canonical) return null;
  const m = String(machine || '').trim() || 'this machine';
  const hubs = _hubs(hubNames);
  const hub = hubs[0] || 'this hub';
  let title;
  let body;
  switch (canonical) {
    case 'local_browser_missing':
      title = `Screenshots unavailable on ${m}`;
      body = 'No Chrome or Chromium found for agent screenshots. Fix: install Google Chrome, or run npx playwright install chromium.';
      break;
    case 'chrome_host_ambiguous':
      title = "Browser tools can't pick a hub";
      body = `${m} sees ${hubs.length || 2} hubs (${hubs.join(', ') || 'A, B'}). Fix: set CTM_CHROME_HUB=<name> on ${m}, or disconnect one hub. Local screenshots still work.`;
      break;
    case 'chrome_remote_debugging_off':
      title = "Your Chrome isn't reachable by agents";
      body = `An agent needed your Chrome on ${hub}. Fix: open chrome://inspect/#remote-debugging and turn it on (Chrome 144+).`;
      break;
    case 'chrome_host_unreachable':
      title = 'Browser host unreachable';
      body = `${m} could not reach the Chrome host ${hub}. Fix: check the pool link on the Machines page. Local screenshots still work.`;
      break;
    default:
      return null;
  }
  return { title, body: _withSession(body, sessionTitle) };
}

/** REPORT one non-fatal fault (a misplaced push/feed/store must never fail the caller's capture). */
function _report(stage, error) {
  const message = error && error.message ? error.message : error;
  console.warn(`[need-notify] ${stage}: ${message}`);
}

// --- lazily-resolved configuration -----------------------------------------------------------------

/**
 * The durable store's default: a tiny JSON file under `configDir`, written atomically (tmp + rename) so
 * a crash mid-write leaves the previous file intact. ASYNC on purpose — this module runs on CTM's main
 * thread, and the main-thread lint refuses a blocking sync-fs call here (the same reason
 * lib/connection-alerts.js is async).
 */
function _fileStore(configDir) {
  const file = path.join(configDir, STATE_FILE_NAME);
  // One write at a time, coalescing: a save that arrives mid-write only replaces `pending`, so the LAST
  // state always wins and two writers can never interleave tmp/rename.
  let pending = null;
  let inFlight = null;
  return {
    file,
    async load() {
      try {
        const parsed = JSON.parse(await fs.promises.readFile(file, 'utf8'));
        return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
      } catch (error) {
        if (error && error.code === 'ENOENT') return {}; // the first run: no file yet, not a fault
        throw error;
      }
    },
    save(payload) {
      pending = payload;
      if (inFlight) return inFlight;
      inFlight = (async () => {
        try {
          while (pending) {
            const next = pending;
            pending = null;
            const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
            await ensurePrivateRoot(path.dirname(file))
              .catch((error) => { /* expected: the data dir normally exists; EEXIST/EPERM must not block the write */ void error; });
            await fs.promises.writeFile(tmp, JSON.stringify(next), { mode: OWNER_FILE_MODE });
            await renameReplace(tmp, file);
          }
        } finally {
          inFlight = null;
        }
      })();
      return inFlight;
    },
  };
}

/** The phone sink's default: the process's ONE dispatcher instance (server/init/05.js), resolved lazily. */
function _defaultNotifyMobile(event) {
  let dispatcher = null;
  try {
    dispatcher = require('../mobile-notification-dispatcher').getSharedMobileNotificationDispatcher();
  } catch (error) {
    /* expected: a process that never built a dispatcher (a bare unit test, a CLI) has no phone sink */
    void error;
  }
  if (dispatcher && typeof dispatcher.notifyToolUnavailable === 'function') {
    return dispatcher.notifyToolUnavailable(event);
  }
  return undefined;
}

const DEFAULTS = Object.freeze({
  now: () => Date.now(),
  notifyMobile: _defaultNotifyMobile,
  // No in-app sink exists inside lib/: the WS `toast` frame needs the server's `waitState.broadcastToAll`,
  // which `lib/**` may not require. Production wiring installs it here; unset means "no in-app surface".
  notifyFeed: null,
  machine: null,
  sessionTitle: null,
  store: null,
});

let _deps = null;
let _rows = null;
let _defaultStore = null;

function _d() {
  return _deps || DEFAULTS;
}

/** This machine's `{id, name}` — a string/injected seam wins, else the pool identity, else the hostname. */
function _machineIdentity() {
  const d = _d();
  try {
    if (typeof d.machine === 'function') {
      const value = d.machine();
      if (value && typeof value === 'object') {
        const id = String(value.instanceId || value.id || '');
        // The name is the object's own name fields, else the policy's label for its id — never the id.
        const name = String(value.name || value.displayName || '').trim() || machineOwnerName(id, { fallback: THIS });
        if (id || name || value) return { id: id || name, name: name || id };
      }
      const text = String(value == null ? '' : value).trim();
      if (text) return { id: text, name: text };
    } else if (typeof d.machine === 'string' && d.machine.trim()) {
      const text = d.machine.trim();
      return { id: text, name: text };
    }
  } catch (error) {
    /* expected: an injected read that throws just falls through to the pool identity below */
    void error;
  }
  try {
    const self = require('../hub-bridge').selfIdentity() || {};
    // The name is the machine-self label through the ONE policy, never the id and never a hostname.
    return { id: String(self.instanceId || ''), name: ownerNameOf(self, { fallback: THIS }) };
  } catch (error) {
    /* expected: hub-bridge is unready very early in boot — an unnamed machine reads the policy's word */
    void error;
    return { id: '', name: THIS };
  }
}

/** The requesting session's display title, resolved through server-state's accessor (never the raw map). */
function _sessionTitle(sessionId) {
  const d = _d();
  if (typeof d.sessionTitle === 'function') {
    try { return String(d.sessionTitle(sessionId) || ''); } catch (error) { /* expected: an injected read that throws just means "no title" */ void error; return ''; }
  }
  if (typeof d.sessionTitle === 'string') return d.sessionTitle;
  if (!sessionId) return '';
  try {
    const session = require('../../server-state').getSession(String(sessionId));
    return session ? String(session.title || session.label || '') : '';
  } catch (error) {
    /* expected: no session map in a bare unit test, or a gone session — an unknown title is fine */
    void error;
    return '';
  }
}

/** The store seam: injected wins; `false` opts out (process-local only); else the data-dir JSON file. */
function _storeFor() {
  const d = _d();
  if (d.store === false) return null;
  if (d.store) return d.store;
  if (!_defaultStore) {
    try {
      _defaultStore = _fileStore(require('../data-dir').getDataDir());
    } catch (error) {
      /* expected: a data-dir resolution fault leaves the map process-local rather than failing the need */
      _report('store', error);
      _defaultStore = null;
    }
  }
  return _defaultStore;
}

/** Rebuild the in-memory map from a persisted payload (`{version, rows}`), defensively. */
function _rowsFromPayload(payload) {
  const out = new Map();
  const rows = payload && typeof payload === 'object' && payload.rows && typeof payload.rows === 'object' ? payload.rows : {};
  for (const [key, row] of Object.entries(rows)) {
    if (!row || typeof row !== 'object') continue;
    const count = Number(row.count);
    const sentAt = Number(row.sentAt);
    const lastSeenAt = Number(row.lastSeenAt);
    out.set(key, {
      key,
      code: String(row.code || ''),
      machine: String(row.machine || ''),
      count: Number.isFinite(count) && count > 0 ? count : 1,
      sentAt: Number.isFinite(sentAt) ? sentAt : 0,
      lastSeenAt: Number.isFinite(lastSeenAt) ? lastSeenAt : 0,
    });
  }
  return out;
}

function _payloadFromRows() {
  const rows = {};
  for (const [key, row] of _rows) rows[key] = row;
  return { version: 1, rows };
}

/**
 * Load the rows once. A SYNCHRONOUS store (the test seam) fills the map immediately; an async store (the
 * production file store) fills it when the read resolves, and a row this process just wrote wins over the
 * read (the process is the fresher writer).
 */
function _ensureLoaded() {
  if (_rows) return;
  _rows = new Map();
  const store = _storeFor();
  if (!store || typeof store.load !== 'function') return;
  let data;
  try {
    data = store.load();
  } catch (error) {
    _report('load', error);
    return;
  }
  if (data && typeof data.then === 'function') {
    data.then((resolved) => {
      for (const [key, row] of _rowsFromPayload(resolved)) if (!_rows.has(key)) _rows.set(key, row);
    }).catch((error) => { /* REPORT: an unreadable state file means "no dedupe yet", never a failed need */ _report('load', error); });
    return;
  }
  for (const [key, row] of _rowsFromPayload(data)) _rows.set(key, row);
}

/** Write the rows through, best-effort: a store fault must never fail the caller's need. */
function _persist() {
  const store = _storeFor();
  if (!store || typeof store.save !== 'function') return;
  try {
    Promise.resolve(store.save(_payloadFromRows())).catch((error) => { /* REPORT: the in-memory map still dedupes this process */ _report('save', error); });
  } catch (error) {
    /* REPORT: a synchronously-throwing save is reported and ignored, same as an async rejection */
    _report('save', error);
  }
}

/** Fan a need out to the two surfaces (phone + in-app). Each is guarded: one fault never blocks the other. */
function _deliver(event) {
  const d = _d();
  const mobile = typeof d.notifyMobile === 'function' ? d.notifyMobile : _defaultNotifyMobile;
  try {
    Promise.resolve(mobile(event)).catch((error) => { /* REPORT: a push that fails is not a failed capture */ _report('mobile', error); });
  } catch (error) {
    _report('mobile', error);
  }
  if (typeof d.notifyFeed === 'function') {
    try {
      d.notifyFeed({ type: 'toast', level: 'warning', message: `${event.title} — ${event.body}` });
    } catch (error) {
      _report('feed', error);
    }
  }
}

/**
 * Report a NEED that met a gap. `code` is one of NOTIFY_CODES (or a known alias); any other code is
 * a `{sent:false}` no-op. Returns `{sent, key, count}` — `count` is the row's counter AFTER this call.
 *
 * @param {{code?: string, message?: string, fix?: string, sessionId?: string, source?: string,
 *          tool?: string, hubNames?: string[]}} [input]
 * @returns {{sent: boolean, key: string, count: number}}
 */
function reportNeed(input = {}) {
  const canonical = resolveCode(input.code);
  if (!canonical) return { sent: false, key: '', count: 0 };
  const now = Number(_d().now()) || 0;
  const identity = _machineIdentity();
  // The dedupe key names THIS machine by its machine-self id, never a hostname; the id is a
  // machine-readable field and never reaches the owner-facing sentence.
  const machineId = identity.id || identity.name || '';
  const key = `tool_unavailable:${machineId}:${canonical}`;
  _ensureLoaded();
  if (!_rows) _rows = new Map();

  const previous = _rows.get(key);
  if (previous && now - Number(previous.sentAt) < DEDUPE_WINDOW_MS) {
    previous.count = (Number(previous.count) || 1) + 1;
    previous.lastSeenAt = now;
    _rows.set(key, previous);
    _persist();
    return { sent: false, key, count: previous.count };
  }

  // The owner-facing name never falls back to the id — the policy names it (a fixed word last).
  const machineName = identity.name || machineOwnerName(identity.id, { fallback: THIS });
  const hubNames = _hubs(input.hubNames);
  const words = wordsFor(canonical, { machine: machineName, hubNames, sessionTitle: _sessionTitle(input.sessionId) });
  const row = { key, code: canonical, machine: machineName, count: 1, sentAt: now, lastSeenAt: now };
  _rows.set(key, row);
  _deliver({
    code: canonical,
    title: words.title,
    body: words.body,
    message: String(input.message || ''),
    fix: String(input.fix || ''),
    sessionId: String(input.sessionId || ''),
    source: String(input.source || ''),
    tool: String(input.tool || ''),
    machine: machineName,
    hubNames,
    at: now,
  });
  _persist();
  return { sent: true, key, count: 1 };
}

/**
 * A SUCCESS on this machine clears the key, so a later regression notifies again.
 *   `reportSuccess({code:'local'})` clears `local_browser_missing`.
 *   `reportSuccess({code:'owner'})` clears the three owner-lane codes.
 *
 * @param {{code?: 'local'|'owner', source?: string}} [input]
 * @returns {void}
 */
function reportSuccess(input = {}) {
  const kind = String(input.code || '').trim();
  const targets = kind === 'local_browser_missing' || kind === 'local'
    ? ['local_browser_missing']
    : kind === 'owner'
      ? [...OWNER_CODES]
      : [];
  if (!targets.length) return;
  _ensureLoaded();
  if (!_rows) return;
  const identity = _machineIdentity();
  // The same machine-self id `reportNeed` keys on — never a hostname.
  const machineId = identity.id || identity.name || '';
  let removed = false;
  for (const code of targets) {
    if (_rows.delete(`tool_unavailable:${machineId}:${code}`)) removed = true;
  }
  if (removed) _persist();
}

/**
 * Install the seams. Production wiring resolves the defaults lazily (an unset `notifyMobile` reads
 * the shared dispatcher; an unset `notifyFeed` means no in-app surface), and a test drives everything.
 * Re-configuring reloads the rows from the (possibly new) store.
 *
 * @param {{now?: Function, notifyMobile?: Function, notifyFeed?: Function, machine?: string|Function,
 *          sessionTitle?: string|Function, store?: object|false}} [options]
 */
function configure(options = {}) {
  _deps = { ...DEFAULTS, ...(options || {}) };
  _rows = null;
  _defaultStore = null;
  _ensureLoaded(); // preload, so the first need after a restart already sees the persisted rows
  return _deps;
}

/** Test seam: forget every injected seam, the loaded rows and the lazily-built store (a fresh process). */
function _resetForTests() {
  _deps = null;
  _rows = null;
  _defaultStore = null;
}

module.exports = {
  DEDUPE_WINDOW_MS,
  BODY_MAX,
  STATE_FILE_NAME,
  NOTIFY_CODES,
  OWNER_CODES,
  CODE_ALIASES,
  resolveCode,
  wordsFor,
  reportNeed,
  reportSuccess,
  configure,
  _resetForTests,
};
