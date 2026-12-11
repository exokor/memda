'use strict';

// CTM's single owner of macOS permission state.
//
// One place composes the shared permission REGISTRY (`@memda/shared/macos-permissions` — the
// probes) with the grant-identity LEDGER (`@memda/shared/macos-permissions-ledger` — which binary
// identity a TCC grant belongs to), so the `/api/permissions` routes, the boot verification pass and
// any future surface read the SAME snapshot instead of re-deriving it.
//
// Pure-with-injectable-deps, like the two shared modules: every probe, clock, platform, filesystem
// path and exec seam is an argument with a real default, so the whole service is unit-testable
// without a real macOS, a real TCC database, a real helper or a real `open`.
//
// Invariants honoured here:
//   * Never read or write TCC.db, never call tccutil. The only side effects are `open <pane-url>`
//     (from `open()`) and `open -R <path>` (from `reveal()`), and both route through the same
//     `CTM_FDA_OPEN_STUB` seam the existing `/api/capabilities/open-fda` handler uses, so tests and
//     dev instances never really launch System Settings.
//   * A missing helper means the rows read `unavailable`, never `denied`.
//   * The ledger is written ONLY on positive evidence (a `granted` row, or an identity change).
//
// Scope: the macOS permission registry / grant-identity ledger.

const fs = require('fs');
const path = require('path');

const shared = require('@memda/shared/macos-permissions');
const ledgerLib = require('@memda/shared/macos-permissions-ledger');
const { strFlag } = require('./env-flags'); // the one file allowed to read process.env (tools/flag-lint.js)
// Brokered execFile: lib/process-launch.js routes through the spawn broker, so an `open` here does
// not count against bin/main-thread-lint.js's raw child_process launch ceiling.
const { execFile: brokeredExecFile } = require('./process-launch');

const SNAPSHOT_TTL_MS = 10000;
const OPEN_TIMEOUT_MS = 5000;
const REQUEST_TIMEOUT_MS = 15000;
// An Automation consent request BLOCKS
// until the person answers the macOS dialog ("Memda wants to control Messages"), so it gets its own,
// longer bound; every other kind keeps the 15 s REQUEST_TIMEOUT_MS.
const AUTOMATION_REQUEST_TIMEOUT_MS = 120000;
// The host-facts probes (`ioreg` / `profiles`) are a read, not a request; a hung one must
// still resolve so a snapshot never waits on it forever.
const HOST_PROBE_TIMEOUT_MS = 5000;
// Host facts (hardware UUID, MDM enrolment) change rarely; an open permission ask takes a fresh snapshot every
// 120 s, so `fresh` alone must not re-run `ioreg`/`profiles` each time. Re-read at most once per hour.
const HOST_FACTS_TTL_MS = 3600000;

// id -> the (kind, target) the Swift helper takes for `status`/`request`. The registry owns the ids;
// this is the helper-argument half of the same vocabulary (shared/macos-permissions.js keeps its own
// copy private, so a new permission must be registered in both places).
const HELPER_ARGS = Object.freeze({
  screen: { kind: 'screen', target: null },
  automation_messages: { kind: 'automation', target: 'com.apple.MobileSMS' },
  automation_calendar: { kind: 'automation', target: 'com.apple.iCal' },
  automation_reminders: { kind: 'automation', target: 'com.apple.reminders' },
  calendars: { kind: 'calendars', target: null },
  notifications: { kind: 'notifications', target: null },
});

// What CTM can know about the optional capture surfaces, WITHOUT a synchronous filesystem probe.
//
// The screenshot hotkey's install state is only available through lib/hotkey-health.js, whose readers
// are async (launchctl + a log tail) — there is no cheap synchronous "is it installed?" answer. The
// brief's rule is "use it if cheap and synchronous; otherwise false", and a hand-rolled `existsSync`
// here would add a NEW main-thread sync-fs site that bin/main-thread-lint.js forbids (the same reason
// lib/hotkey-health.js reads the daemon state off the main thread). So the default is the honest
// "CTM cannot know synchronously" answer, and the caller injects a real reader when it has one.
function _defaultFeatures() {
  return {
    screenshot: false, imessageChannel: false, calendar: false, reminders: false,
    networkSessions: false, networkSessionCount: 0, networkSessionPaths: [],
  };
}

// The EVIDENCE behind each fda need, so the ask card can say WHY it is asking
// ("Needed because: …") instead of asserting a need. `kind` is the stable identity the decline map
// records; `text` is the owner-facing sentence. The exact copy is fixed here (one place), never
// re-derived by a surface.
const FDA_NEED_TEXTS = Object.freeze({
  imessage: "Memda's Messages reader is on, and macOS blocks it from ~/Library/Messages.",
});

/** The `network_sessions` need sentence, with N = the session count (never "0 session(s)"). */
function _networkNeedText(count) {
  const n = Number.isFinite(count) && count > 0 ? Math.floor(count) : 1;
  return `${n} session(s) work in folders on a network or cloud drive (e.g. ~/Library/CloudStorage/Dropbox/…).`;
}

/**
 * The `needs` array for one row, from the features reader's evidence. Only `fda` has
 * needs today (the two uses its own copy names); every other row answers `[]`.
 */
function _needsFor(rowId, features) {
  if (rowId !== 'fda') return [];
  const f = features && typeof features === 'object' ? features : {};
  const needs = [];
  if (f.imessageChannel === true) needs.push({ kind: 'imessage', text: FDA_NEED_TEXTS.imessage });
  const paths = Array.isArray(f.networkSessionPaths) ? f.networkSessionPaths.filter((p) => typeof p === 'string' && p) : [];
  const count = Number.isFinite(f.networkSessionCount) ? f.networkSessionCount : paths.length;
  if (f.networkSessions === true || count > 0) needs.push({ kind: 'network_sessions', text: _networkNeedText(count) });
  return needs;
}

// The one feature CTM cannot probe: whether Memda's iMessage adapter is on (`cfg.adapters.imessage.enabled`
// in Memda's config). The read is ASYNC and cached, because `features()` is a SYNCHRONOUS reader (see
// `_callFeatures`) and a synchronous fs read on the snapshot path would add a new main-thread sync-fs site
// (bin/main-thread-lint.js). `read()` returns the last cached value and, when the cache is stale, starts
// ONE background refresh (a sealed, never-rejecting promise); a failed or missing read degrades to `false`
// — "do not require Full Disk Access" — and is reported ONCE per reader instance, never thrown.
const IMESSAGE_CONFIG_TTL_MS = 60000;

/** The adapter flag a parsed Memda config carries; only a literal `true` counts. */
function _imessageEnabled(cfg) {
  return !!(cfg && cfg.adapters && cfg.adapters.imessage && cfg.adapters.imessage.enabled === true);
}

/**
 * Build the synchronous `imessageChannel` reader the permissions service's `features` needs.
 *
 * @param {{ configPath: string, readFile?: Function, warn?: Function, now?: () => number, ttlMs?: number }} deps
 * @returns {(() => boolean) & { refresh: () => Promise<void>, cachedEnabled: () => boolean }}
 */
function createImessageFeatureReader({ configPath, readFile = fs.promises.readFile, warn = console.warn, now = Date.now, ttlMs = IMESSAGE_CONFIG_TTL_MS } = {}) {
  let cached = { ts: -Infinity, enabled: false };
  let inFlight = null;
  let failureReported = false;

  async function refresh() {
    try {
      const cfg = JSON.parse(await readFile(configPath, 'utf8'));
      cached = { ts: now(), enabled: _imessageEnabled(cfg) };
    } catch (error) {
      if (!failureReported) {
        failureReported = true;
        try {
          warn(`[permissions] imessage adapter config read failed: ${(error && error.message) || error}`);
        } catch { /* expected: a broken console must not break the reader */ }
      }
      cached = { ts: now(), enabled: false };
    }
  }

  // The synchronous accessor: the caller is the snapshot path, so it never awaits. A stale cache kicks
  // ONE refresh (guarded by `inFlight`) and the last value is returned meanwhile.
  function read() {
    if (now() - cached.ts >= ttlMs && !inFlight) {
      inFlight = refresh().finally(() => { inFlight = null; });
    }
    return cached.enabled;
  }
  read.refresh = refresh;
  read.cachedEnabled = () => cached.enabled;
  return read;
}

function _defaultHelperPath() {
  const bundle = strFlag('MEMDA_APP_BUNDLE', '');
  return bundle ? path.join(bundle, 'Contents', 'Helpers', 'memda-perm') : null;
}

// The running checkout's own repo root, resolved from THIS file's location
// (`packages/ctm/lib/…` -> up three). Never a literal path in source, so a dev instance or a
// different clone prints its own command.
function _defaultRepoRoot() {
  return path.resolve(__dirname, '..', '..', '..');
}

// CTM's own port, read through the one sanctioned flag reader (never a raw process.env
// read — tools/flag-lint.js). Mirrors lib/server-config.js's `CTM_PORT || 3456` fallback so the
// command targets the port the server is actually serving.
function _defaultCtmPort() {
  const n = Number.parseInt(strFlag('CTM_PORT', '') || '3456', 10);
  return Number.isFinite(n) && n > 0 ? n : 3456;
}

// The ledger's `mergeLegacyClients` keeps STRINGS only, and `_fdaStaleGrantsNow()` returns rows
// shaped `{ path, reason, target }`, so normalize here (and accept a bare string list) before either
// the snapshot or `nextLedger` sees it.
function _toPathList(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  for (const item of raw) {
    if (typeof item === 'string' && item) out.push(item);
    else if (item && typeof item.path === 'string' && item.path) out.push(item.path);
  }
  return [...new Set(out)];
}

function _callFeatures(source) {
  try {
    const value = typeof source === 'function' ? source() : source;
    return value && typeof value === 'object' ? value : {};
  } catch {
    return {}; /* expected: a broken features reader degrades to "nothing known", never a throw */
  }
}

function _resolvePath(source) {
  try {
    const value = typeof source === 'function' ? source() : source;
    return typeof value === 'string' && value ? value : null;
  } catch {
    return null; /* expected: an unreadable helper/bundle path reads as "missing" */
  }
}

// Mirrors @memda/shared/macos-permissions.js#mapHelperStatus (not exported there).
function _normalizeHelperStatus(value) {
  if (value === 'authorized') return 'granted';
  if (value === 'notDetermined') return 'not_determined';
  if (value === 'granted' || value === 'denied' || value === 'not_determined' || value === 'unknown') return value;
  return 'unknown';
}

// The Mac's IOPlatformUUID from `ioreg -rd1 -c IOPlatformExpertDevice`, i.e. the
// `"IOPlatformUUID" = "XXXXXXXX-…"` line. '' when the line is absent or garbled.
function _parseHardwareUuid(text) {
  const match = /"IOPlatformUUID"\s*=\s*"([^"]*)"/.exec(text == null ? '' : String(text));
  return match ? match[1].trim() : '';
}

// The two booleans in `profiles status -type enrollment` — `MDM enrollment:` is its
// `enrolled`, `Enrolled via DEP:` is `viaAde`. Both lines are observed forms (`MDM enrollment: Yes
// (User Approved)`, `Enrolled via DEP: No`); a missing line reads `null`. The `MDM server:` line names
// another organization, so it is deliberately never captured — never stored, returned or logged.
function _parseEnrollment(text) {
  let enrolled = null;
  let viaAde = null;
  for (const rawLine of (text == null ? '' : String(text)).split(/\r?\n/)) {
    const match = /^([A-Za-z ]+?):\s*(.*)$/.exec(rawLine.trim());
    if (!match) continue;
    const label = match[1].trim();
    const yes = /^yes\b/i.test(match[2].trim());
    if (label === 'MDM enrollment') enrolled = yes;
    else if (label === 'Enrolled via DEP') viaAde = yes;
  }
  return { enrolled, viaAde };
}

// Run one host-facts probe and settle with `{ ok:true, stdout }` or `{ ok:false, error }`. Never
// rejects: a throw/timeout/ENOENT is one failed probe, reported by the caller.
function _execText(execFileImpl, file, args, timeoutMs) {
  return new Promise((resolve) => {
    let settled = false;
    const done = (value) => { if (!settled) { settled = true; resolve(value); } };
    try {
      execFileImpl(file, args, { timeout: timeoutMs }, (err, stdout) => {
        if (err) return done({ ok: false, error: err });
        done({ ok: true, stdout: typeof stdout === 'string' ? stdout : String(stdout == null ? '' : stdout) });
      });
    } catch (error) {
      done({ ok: false, error }); /* expected: an execFile that throws synchronously is one failed probe */
    }
  });
}

// Run `<helper> <verb> <kind> [target]` and map its output the same way probeHelper maps `status`.
// Never rejects: a throw/timeout/bad output becomes an `unknown` status. With `withError`, the helper
// JSON's own `error` string rides along (`{ status, error? }`) so `request()` can tell `app_not_running`
// apart from a plain unknown; every existing caller keeps the bare status string it always read.
function _runHelper(execFileImpl, helper, args, timeoutMs, withError = false) {
  return new Promise((resolve) => {
    let settled = false;
    const done = (status, error) => {
      if (settled) return;
      settled = true;
      resolve(withError ? (error ? { status, error } : { status }) : status);
    };
    try {
      execFileImpl(helper, args, { timeout: timeoutMs }, (err, stdout) => {
        if (err && (err.killed || err.code === 'ETIMEDOUT')) return done('unknown');
        const text = typeof stdout === 'string' ? stdout.trim() : '';
        if (text) {
          try {
            const parsed = JSON.parse(text);
            if (parsed && typeof parsed === 'object' && !Array.isArray(parsed) && typeof parsed.status === 'string') {
              return done(_normalizeHelperStatus(parsed.status), typeof parsed.error === 'string' && parsed.error ? parsed.error : undefined);
            }
          } catch { /* expected: a non-JSON helper stdout falls through to the exit-code mapping */ }
        }
        if (err && err.code === 'ENOENT') return done('unavailable');
        if (err) return done('denied');
        return done(text === 'granted' ? 'granted' : (text || 'unknown'));
      });
    } catch {
      done('unknown'); /* expected: execFile that throws synchronously is one unknown row */
    }
  });
}

/**
 * Build a permissions service. Every dependency has a real default; tests inject stubs.
 *
 * `ledgerFile` (a path) and `fdaStaleGrants` (a function returning the stale old-home grant rows
 * from `server/parts/50-api-capabilities.js#_fdaStaleGrantsNow`) have no module-level default here
 * because both are CTM-install facts composed by the server wiring, not library concerns.
 */
function createPermissionsService(deps = {}) {
  const probeAll = deps.probeAll || shared.probeAll;
  const currentIdentity = deps.currentIdentity || ledgerLib.currentIdentity;
  const readLedger = deps.readLedger || ledgerLib.readLedger;
  const writeLedger = deps.writeLedger || ledgerLib.writeLedger;
  const diffLedger = deps.diffLedger || ledgerLib.diffLedger;
  const nextLedger = deps.nextLedger || ledgerLib.nextLedger;
  const dismissKey = deps.dismissKey || ledgerLib.dismissKey;
  // The per-Mac decline map's pure helpers (read/with/without).
  const declinedMap = deps.declinedMap || ledgerLib.declinedMap;
  const withDecline = deps.withDecline || ledgerLib.withDecline;
  const withoutDecline = deps.withoutDecline || ledgerLib.withoutDecline;
  // THIS Mac's slice of the hub-synced decline register — a function returning
  // `{ rowId: { at, needKinds, reason? } }` (or nothing). Wired in server/parts/50-api-capabilities.js
  // to `db.getSetting('permissions.declined')`; a test injects it directly. Absent = local ledger only.
  const readSyncedDeclines = deps.readSyncedDeclines || null;
  const mergeDeclinedRows = deps.mergeDeclinedRows || ledgerLib.mergeDeclinedRows;
  const getPermission = deps.getPermission || shared.getPermission;
  const paneUrlsFor = deps.paneUrlsFor || shared.paneUrlsFor;
  const features = deps.features || _defaultFeatures;
  const helperPath = deps.helperPath || _defaultHelperPath;
  const execFileOpen = deps.execFileOpen || brokeredExecFile;
  const execFileHelper = deps.execFileHelper || brokeredExecFile;
  // The host-facts probes use their own seam so a test never runs a real `ioreg`/`profiles`.
  const execFileHost = deps.execFileHost || brokeredExecFile;
  const ledgerFile = deps.ledgerFile || null;
  const now = deps.now || (() => Date.now());
  const platform = deps.platform || process.platform;
  const fdaStaleGrants = deps.fdaStaleGrants || (() => []);
  const repoRoot = deps.repoRoot || _defaultRepoRoot();
  const ctmPort = deps.port || _defaultCtmPort;

  let _cache = null; // { ts, value }
  let _identity = null;
  // The Mac's own host facts (`ioreg` hardware UUID + `profiles` MDM enrolment),
  // read with ASYNC execFile so nothing blocks the main thread. They change rarely, so they are read
  // once per service instance; an explicit `fresh` snapshot re-reads them. A failed read is reported
  // ONCE per instance (below) and degrades to `hardwareUuid:''` / `enrolled:null`.
  let _host = null;
  let _hostFailureReported = false;
  // The last
  // value `snapshot()` COMPUTED (fresh or cacheable), with the ms it was computed at — the sync read
  // `permissionAsks` uses to decide whether a background refresh is due. A cache HIT leaves it
  // untouched, so the ts stays the time the value was actually probed.
  let _last = null;

  function resolveIdentity() {
    if (_identity) return _identity;
    const bundlePath = strFlag('MEMDA_APP_BUNDLE', '') || null;
    _identity = bundlePath
      ? currentIdentity({ bundlePath, platform })
      : currentIdentity({ execPath: process.execPath, platform });
    return _identity;
  }

  function currentFeatures() {
    return _callFeatures(features);
  }

  function currentHelperPath() {
    return _resolvePath(helperPath);
  }

  function _ctmPort() {
    try {
      const value = typeof ctmPort === 'function' ? ctmPort() : ctmPort;
      const n = Number.parseInt(String(value), 10);
      if (Number.isFinite(n) && n > 0) return n;
    } catch { /* expected: an unreadable port falls back to the CTM_PORT default */ }
    return _defaultCtmPort();
  }

  // The "switch this Mac to Memda.app" command, or null when it does not apply. It is
  // present only for a NON-bundle identity on darwin (a bundle already IS Memda.app, and off macOS
  // there is no TCC identity to switch). The command is composed at runtime — the running checkout's
  // repo root and CTM port — and only ever SHOWN to the owner; nothing here runs it.
  function launcherSwitchFor(identity) {
    if (platform !== 'darwin') return null;
    if (!identity || identity.kind === 'bundle') return null;
    const script = path.join(repoRoot, 'packages', 'installer', 'bin', 'create-memda.js');
    return { command: `node ${script} service --checkout ${repoRoot} --port ${_ctmPort()} --build-memda-app` };
  }

  async function legacyClientsNow() {
    try {
      return _toPathList(await fdaStaleGrants());
    } catch {
      return []; /* expected: an unreadable stale-grant reader contributes no legacy clients */
    }
  }

  async function probeRows(id) {
    const rows = await probeAll({
      features: currentFeatures(),
      helperPath: currentHelperPath(),
      execFile: execFileHelper,
      platform,
      now: now(),
    });
    const all = Array.isArray(rows) ? rows : [];
    return id ? all.filter((row) => row && row.id === id) : all;
  }

  // REPORT ONCE: a host-facts probe that fails is logged once per service instance; the
  // snapshot still carries `hardwareUuid:''` / `enrolled:null` and the ask is still emitted.
  function _reportHostFailure(results) {
    if (_hostFailureReported) return;
    _hostFailureReported = true;
    const failed = results.find((result) => !result.ok);
    const reason = (failed && failed.error && failed.error.message) || 'probe failed';
    try {
      console.warn(`[permissions] host facts probe failed: ${reason}`);
    } catch { /* expected: a broken console must not break a snapshot */ }
  }

  async function readHostFacts() {
    const [uuid, enrollment] = await Promise.all([
      _execText(execFileHost, 'ioreg', ['-rd1', '-c', 'IOPlatformExpertDevice'], HOST_PROBE_TIMEOUT_MS),
      _execText(execFileHost, 'profiles', ['status', '-type', 'enrollment'], HOST_PROBE_TIMEOUT_MS),
    ]);
    if (!uuid.ok || !enrollment.ok) _reportHostFailure([uuid, enrollment]);
    const mdm = enrollment.ok ? _parseEnrollment(enrollment.stdout) : { enrolled: null, viaAde: null };
    return {
      hardwareUuid: uuid.ok ? _parseHardwareUuid(uuid.stdout) : '',
      mdm: { enrolled: mdm.enrolled, viaAde: mdm.viaAde },
    };
  }

  // Darwin only. Read once; a `fresh` snapshot re-reads only after HOST_FACTS_TTL_MS. `null` off
  // macOS, so the snapshot carries no `host` key at all there.
  async function hostFacts(fresh) {
    if (platform !== 'darwin') return null;
    if (_host && (!fresh || now() - _host.ts < HOST_FACTS_TTL_MS)) return _host.value;
    _host = { value: await readHostFacts(), ts: now() };
    return _host.value;
  }

  // Decorate one probe row with its EVIDENCE (`needs`) and this Mac's recorded
  // DECLINE (`declined`). Additive — a row with neither is a fresh copy of the probe row, so an older
  // caller keeps its exact shape. `declined` rides the row so the producer can decide without a
  // second ledger read on the read path.
  function _decorateRow(row, features, declined) {
    if (!row || typeof row !== 'object') return row;
    const out = { ...row };
    const needs = _needsFor(out.id, features);
    if (needs.length) out.needs = needs;
    const entry = declined ? declined[out.id] : null;
    // `delete` (not just a skip) so RE-decorating a row that already carries a `declined` — which is what
    // `_resyncLast` does after `undecline()` — drops it instead of leaving the old one in the spread.
    if (entry) out.declined = entry; else delete out.declined;
    return out;
  }

  // The decline map a snapshot decorates with — this Mac's LOCAL ledger unioned with
  // its slice of the hub-synced register (the owner may have declined from the hub, with no call to this
  // Mac). A row declined in EITHER is declined; the union keeps a need kind either saw, so the
  // "new evidence re-asks" rule still holds. `readSyncedDeclines` is read per call (the register moves
  // under us), and a fault reads as "no synced declines" rather than failing the snapshot.
  function currentDeclines(ledger) {
    const local = declinedMap(ledger);
    if (typeof readSyncedDeclines !== 'function') return local;
    let synced = null;
    try { synced = readSyncedDeclines(); }
    catch (error) {
      // REPORT: a broken register read degrades to the local ledger rather than breaking the snapshot.
      try { console.warn(`[permissions] synced decline read failed: ${(error && error.message) || error}`); } catch { /* expected: a broken console must not break a snapshot */ }
      synced = null;
    }
    if (!synced || typeof synced !== 'object' || Array.isArray(synced) || !Object.keys(synced).length) return local;
    return mergeDeclinedRows(local, synced);
  }

  async function snapshot({ fresh = false, id = null } = {}) {
    const cacheable = !fresh && !id;
    if (cacheable && _cache && now() - _cache.ts < SNAPSHOT_TTL_MS) return _cache.value;
    const rawRows = await probeRows(id);
    const identity = resolveIdentity();
    const prev = ledgerFile ? readLedger(ledgerFile) : null;
    const declined = currentDeclines(prev);
    const rows = rawRows.map((row) => _decorateRow(row, currentFeatures(), declined));
    const losses = (diffLedger(prev, identity, rows) || []).map((loss) => ({
      ...loss,
      dismissKey: dismissKey(loss),
      banner: loss.cause !== 'never_granted',
    }));
    const legacyClients = await legacyClientsNow();
    const value = { identity, tier: identity.tier, rows, losses, legacyClients, platform };
    // The host facts ride the value the owner-ask ref reads. Absent (not null) off macOS.
    const host = await hostFacts(fresh);
    if (host) value.host = host;
    // The key is ABSENT (not null) for a bundle identity or off macOS — the client keys the
    // card off its presence.
    const launcherSwitch = launcherSwitchFor(identity);
    if (launcherSwitch) value.launcherSwitch = launcherSwitch;
    if (cacheable) _cache = { ts: now(), value };
    // Record the value just computed (fresh OR cacheable — never on a cache hit, which returns
    // above), so `lastSnapshot()` is what `permissionAsks` reads without probing.
    _last = { value, ts: now() };
    return value;
  }

  // The last value `snapshot()` computed, with its ts — or null before the first compute.
  // Synchronous and probe-free (a cache hit does not move it), so `lib/owner-asks-permission.js` can
  // read it on every producer round without ever probing on the read path.
  function lastSnapshot() {
    return _last;
  }

  // After the ledger moves, `lastSnapshot()` must stop serving a value computed
  // against the OLD ledger — `lib/owner-asks-permission.js` reads it to decide whether to ask, so a
  // stale value would keep a just-declined row asking (and hide a just-undeclined one). Re-decorate the
  // rows we already probed against the NEW decline map: no extra probe, and no failure mode — the ledger
  // write has already landed by the time this runs. `base` is a snapshot value (`{ value }`) or null, in
  // which case the read path goes quiet until the next real snapshot rather than re-asking.
  function _resyncLast(base, ledger) {
    _cache = null;
    const value = base && base.value ? base.value : null;
    if (!value || !Array.isArray(value.rows)) { _last = null; return; }
    const declined = currentDeclines(ledger);
    _last = {
      value: { ...value, rows: value.rows.map((row) => _decorateRow(row, currentFeatures(), declined)) },
      ts: now(),
    };
  }

  async function recordVerified() {
    const snap = await snapshot({ fresh: true });
    const identity = snap.identity;
    const prev = ledgerFile ? readLedger(ledgerFile) : null;
    const prevFingerprint = prev && prev.identity ? prev.identity.fingerprint : null;
    const fingerprintChanged = !!(prev && prevFingerprint !== identity.fingerprint);
    const anyGranted = snap.rows.some((row) => row && row.status === 'granted');
    if (!anyGranted && !fingerprintChanged) return { written: false };
    if (!ledgerFile) return { written: false, reason: 'no_ledger_file' };
    const next = nextLedger(prev, identity, snap.rows, { legacyClients: snap.legacyClients, now: new Date(now()) });
    writeLedger(ledgerFile, next);
    _cache = null; // the ledger moved: the next cached snapshot must re-diff against it
    return { written: true, ledger: next };
  }

  /**
   * Record the owner's decline of `rowId` ON THIS MAC, capturing the CURRENT need
   * kinds so a later probe that grows a NEW need kind raises the ask again (new evidence). The write
   * happens whatever the row's live ask state is — declining a row with no open ask is still a fact.
   */
  async function decline(rowId) {
    const id = rowId == null ? '' : String(rowId).trim();
    if (!id || !getPermission(id)) return { ok: false, error: 'unknown_permission' };
    if (!ledgerFile) return { ok: false, error: 'no_ledger_file' };
    const snap = await snapshot({ fresh: true });
    const row = (Array.isArray(snap.rows) ? snap.rows : []).find((r) => r && r.id === id);
    const needKinds = (row && Array.isArray(row.needs) ? row.needs : []).map((n) => n && n.kind).filter(Boolean);
    const prev = readLedger(ledgerFile);
    const next = withDecline(prev, id, needKinds, new Date(now()));
    writeLedger(ledgerFile, next);
    _resyncLast({ value: snap }, next); // the ledger moved: both read paths must re-read the decline
    const entry = next && next.declined ? next.declined[id] : null;
    return { ok: true, rowId: id, needKinds, at: (entry && entry.at) || '' };
  }

  /** Forget this Mac's decline of `rowId` (the owner changed their mind). */
  async function undecline(rowId) {
    const id = rowId == null ? '' : String(rowId).trim();
    if (!id) return { ok: false, error: 'unknown_permission' };
    if (!ledgerFile) return { ok: false, error: 'no_ledger_file' };
    const prev = readLedger(ledgerFile);
    const next = withoutDecline(prev, id);
    writeLedger(ledgerFile, next);
    _resyncLast(_last, next); // the ledger moved: both read paths must drop the decline
    return { ok: true, rowId: id };
  }

  function _openOnce(args) {
    const opener = strFlag('CTM_FDA_OPEN_STUB', '') || 'open';
    return new Promise((resolve) => {
      let settled = false;
      const done = (code) => { if (!settled) { settled = true; resolve(code); } };
      try {
        execFileOpen(opener, args, { timeout: OPEN_TIMEOUT_MS }, (err) => {
          if (!err) return done(0);
          done(typeof err.code === 'number' ? err.code : 1);
        });
      } catch {
        done(1); /* expected: a throwing opener is a failed open, never a rejected promise */
      }
    });
  }

  // `open` opens ONLY the System Settings pane URL(s). It never runs `open -R`, so Finder can
  // never steal focus from the pane. Every failed URL is returned; `ok` is true only when a pane
  // actually opened (a failed `open` that happens to succeed at nothing is no longer swallowed).
  async function open(id) {
    const opened = [];
    const failed = [];
    for (const url of (paneUrlsFor(id) || [])) {
      const code = await _openOnce([url]);
      if (code === 0) { opened.push(url); break; } // stop at the first pane that opens
      failed.push({ url, code });
    }
    return { ok: opened.length > 0, opened, failed };
  }

  // The Finder reveal is its own on-demand action. Only `fda` has a revealable target; every
  // other id is rejected without launching anything.
  async function reveal(id) {
    if (id !== 'fda') return { ok: false, error: 'unsupported' };
    const target = strFlag('MEMDA_APP_BUNDLE', '') || process.execPath;
    const code = await _openOnce(['-R', target]);
    return { ok: code === 0, target, code };
  }

  async function request(id) {
    const permission = getPermission(id);
    if (!permission || permission.canRequest !== true) return { ok: false, error: 'not_requestable' };
    const helper = currentHelperPath();
    if (!helper) return { ok: false, status: 'unavailable', error: 'helper_missing' };
    const spec = HELPER_ARGS[id];
    if (!spec) return { ok: false, error: 'not_requestable' };
    const args = ['request', spec.kind, ...(spec.target ? [spec.target] : [])];
    // An Automation request blocks on the consent dialog, so it gets the long bound; the helper
    // JSON's own `error` (e.g. `app_not_running`) rides back so the card can name the honest next step.
    const timeoutMs = spec.kind === 'automation' ? AUTOMATION_REQUEST_TIMEOUT_MS : REQUEST_TIMEOUT_MS;
    const result = await _runHelper(execFileHelper, helper, args, timeoutMs, true);
    return result.error ? { ok: result.status === 'granted', status: result.status, error: result.error } : { ok: result.status === 'granted', status: result.status };
  }

  return {
    snapshot,
    lastSnapshot,
    features: currentFeatures,
    recordVerified,
    decline,
    undecline,
    open,
    reveal,
    request,
    identity: resolveIdentity,
    helperPath: currentHelperPath,
  };
}

module.exports = {
  createPermissionsService,
  SNAPSHOT_TTL_MS,
  HOST_FACTS_TTL_MS,
  IMESSAGE_CONFIG_TTL_MS,
  HELPER_ARGS,
  FDA_NEED_TEXTS,
  _normalizeHelperStatus,
  _parseHardwareUuid,
  _parseEnrollment,
  _defaultFeatures,
  _defaultHelperPath,
  _imessageEnabled,
  _needsFor,
  _networkNeedText,
  createImessageFeatureReader,
};
