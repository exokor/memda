'use strict';

// The coordinator's PPPC sync loop. It reads the hub's merged owner-ask view, groups the `permission`
// asks that a profile can target (`ref.pppc === 'eligible'`) by (machine, fingerprint), turns
// each group into ONE `com.apple.TCC.configuration-profile-policy` profile with the builder
// (`@memda/shared/macos-pppc-profile`), and pushes it to the machine's NanoMDM server as a raw
// `InstallProfile` command. NanoMDM is a dumb pipe here: nothing in this module parses TCC,
// signs anything, or talks to a Mac.
//
// WHY A LEAF MODULE. It owns no HTTP server and no state outside its own file: every seam
// (`readMergedAsks`, `fetchImpl`, `fs`, `now`, `forwardDecide`, `report`) is injected, so a unit test
// drives the whole decision table with plain fakes and no port. The scheduler registration and the
// owner-ask decide forward live in the boot wiring (server/parts/60-run-boot.js), not here.
//
// EVERY ENQUEUE IS IDEMPOTENT BY CONTENT: the profile XML is byte-stable for equal input, so the
// SHA-256 of the built XML is the machine's "what our server holds" marker. A sha that was already
// SENT (`sentSha`) or ACKNOWLEDGED by the box (`ackedSha`) is skipped `unchanged` — a re-tick after a
// restart, or a flapping ask, therefore pushes nothing new.
//
// NOTHING SECRET LEAVES THE FILE READ: the API key is read from `apiKeyFile` at call time,
// trimmed, used to build the one Basic header, and never logged, passed to `report`, written to state,
// or returned by `status()`.
//
// KILL SWITCH: `CTM_MDM_PPPC=0` (default ON in source). The flag is read through the repo's ONE
// truthiness parser (`lib/env-flags.js#boolFlag`), never a raw `process.env` read
// (tools/flag-lint.js) — the same form lib/painted-row-store.js uses.

const crypto = require('node:crypto');
const nodeFs = require('node:fs');
const path = require('node:path');

const { buildPppcProfile, machineSlug } = require('@memda/shared/macos-pppc-profile');
// The owner-only file mode comes from the platform seam, never a raw mode literal
// (platform-seam-lint pattern 6).
const { OWNER_FILE_MODE } = require('@memda/shared/platform/secure-fs.js');
// The one atomic-replace rule (win32 retries a sharing violation).
const { renameReplace } = require('@memda/shared/platform/fs-replace.js');
const { callbackify } = require('node:util');

/** The sync cadence — one scheduler tick per minute. */
const MDM_PPPC_TICK_MS = 60000;
/** The config path, relative to the CTM data dir. */
const MDM_CONFIG_REL = 'mdm/config.json';
/** The persisted per-machine state, relative to the CTM data dir. */
const MDM_STATE_REL = 'mdm/pppc-state.json';
/** The `check` decision: how long after an enqueue the next tick asks the box to re-probe. */
const MDM_PPPC_CHECK_AFTER_MS = 90000;
/** How long `annotate()` may reuse one config read — the hub calls it per merged() item. */
const MDM_PPPC_ANNOTATE_CACHE_MS = 5000;

/** The one truthiness read of the kill switch — via lib/env-flags.js, never raw process.env. */
function mdmPppcEnabled() {
  return require('./env-flags').boolFlag('CTM_MDM_PPPC', true);
}

function _text(value, max = 200) {
  return value === undefined || value === null ? '' : String(value).trim().slice(0, max);
}

function _obj(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
}

// ---------------------------------------------------------------------------------------------
// The raw-command plist
// ---------------------------------------------------------------------------------------------
//
// NanoMDM's `/v1/enqueue/<udid>` takes the raw Apple command plist verbatim and forwards it to the
// device. A `<data>` element carries the base64 profile bytes, so the serializer needs one type the
// Builder's own (profile-only) serializer does not: `{ __data: <base64> }` ⇒ `<data>`. Keys are
// sorted and indentation is tabs, matching the builder, so a byte-compare in a test is trivial.

function _escapeXml(value) {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function _plistValue(value, depth) {
  const pad = '\t'.repeat(depth);
  const childPad = '\t'.repeat(depth + 1);
  if (value && typeof value === 'object' && typeof value.__data === 'string') {
    return `${pad}<data>${value.__data}</data>`;
  }
  if (Array.isArray(value)) {
    if (value.length === 0) return `${pad}<array/>`;
    const items = value.map((item) => _plistValue(item, depth + 1)).join('\n');
    return `${pad}<array>\n${items}\n${pad}</array>`;
  }
  if (value !== null && typeof value === 'object') {
    const keys = Object.keys(value).sort();
    if (keys.length === 0) return `${pad}<dict/>`;
    const entries = keys
      .map((key) => `${childPad}<key>${_escapeXml(key)}</key>\n${_plistValue(value[key], depth + 1)}`)
      .join('\n');
    return `${pad}<dict>\n${entries}\n${pad}</dict>`;
  }
  if (typeof value === 'boolean') return `${pad}<${value ? 'true' : 'false'}/>`;
  if (typeof value === 'number') return `${pad}<integer>${value}</integer>`;
  return `${pad}<string>${_escapeXml(value == null ? '' : value)}</string>`;
}

/** Serialize `{ Command: {RequestType, Payload}, CommandUUID }` as an Apple XML plist. */
function serializeCommandPlist({ requestType, payloadBase64, commandUuid }) {
  const root = {
    Command: { Payload: { __data: payloadBase64 }, RequestType: requestType },
    CommandUUID: commandUuid,
  };
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    _plistValue(root, 0),
    '</plist>',
    '',
  ].join('\n');
}

// ---------------------------------------------------------------------------------------------
// Config + state I/O
// ---------------------------------------------------------------------------------------------
//
// Every read and write is async through a PROMISES-shaped `fs` (the sibling seam
// lib/ssh-agent-socket.js injects), so the CTM main thread never blocks on the filesystem. The
// module default is `require('node:fs').promises`; a caller may inject its own promises-shaped fs.

async function _readJson(fs, file) {
  try {
    const raw = await fs.readFile(file, 'utf8');
    const parsed = JSON.parse(raw);
    return _obj(parsed);
  } catch {
    return null; // REPORT: absent or corrupt reads as "not configured" / empty state, never a throw
  }
}

/** The config, or null when absent/unreadable/incomplete — a missing config is `unconfigured`. */
async function _readConfig(fs, dataDir) {
  const cfg = await _readJson(fs, path.join(dataDir, MDM_CONFIG_REL));
  if (!cfg) return null;
  const apiUrl = _text(cfg.apiUrl, 2000).replace(/\/+$/, '');
  const apiKeyFile = _text(cfg.apiKeyFile, 2000);
  if (!apiUrl || !apiKeyFile) return null;
  const udidByMachine = _obj(cfg.udidByMachine) || {};
  return { apiUrl, apiKeyFile, udidByMachine };
}

/** The API key, read at call time and trimmed; '' when the file cannot be read. */
async function _readApiKey(fs, file) {
  try {
    return String(await fs.readFile(file, 'utf8')).trim();
  } catch {
    return ''; // REPORT: an unreadable key is an enqueue failure, never a silent unauthenticated call
  }
}

/** Atomic write (tmp + rename), mode 0600. Never throws out of a tick. */
async function _writeState(fs, file, state) {
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  try {
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(tmp, `${JSON.stringify(state, null, 2)}\n`, { encoding: 'utf8', mode: OWNER_FILE_MODE });
    // Through the platform seam (win32 retries a sharing-violation replace); the injected fs is
    // promise-style, so adapt it to the callback shape renameReplace calls.
    await renameReplace(tmp, file, { fs: { rename: callbackify(fs.rename.bind(fs)) } });
  } catch {
    try { await fs.unlink(tmp); } catch { /* expected: a tmp file that never existed needs no cleanup */ }
  }
}

/** The persisted state, tolerant of absence and corruption. */
async function _readState(fs, file) {
  const raw = await _readJson(fs, file);
  const machines = raw ? _obj(raw.machines) : null;
  return {
    version: 1,
    reportedFailures: raw && Array.isArray(raw.reportedFailures) ? raw.reportedFailures.filter((k) => typeof k === 'string') : [],
    machines: machines || {},
  };
}

// ---------------------------------------------------------------------------------------------
// The sync object
// ---------------------------------------------------------------------------------------------

function _defaultReport(event, detail) {
  try {
    const machine = detail && detail.machine ? ` machine=${detail.machine}` : '';
    const status = detail && detail.status !== undefined ? ` status=${detail.status}` : '';
    console.warn(`[mdm-pppc] ${event}${machine}${status}`);
  } catch { /* expected: a broken console must never break a tick */ }
}

/** One (machine, fingerprint) group of eligible permission asks, in merged order. */
function _groupAsks(asks) {
  const groups = new Map();
  for (const ask of asks) {
    if (!ask || ask.kind !== 'permission') continue;
    const ref = _obj(ask.ref);
    if (!ref || ref.pppc !== 'eligible') continue;
    const machine = _text(ask.machine, 160);
    const fingerprint = _text(ref.fingerprint, 200);
    if (!machine || !fingerprint) continue;
    const key = `${machine}\u0000${fingerprint}`;
    let group = groups.get(key);
    if (!group) {
      group = { machine, fingerprint, ref, rowIds: [], askId: _text(ask.id, 200) };
      groups.set(key, group);
    }
    const rowId = _text(ref.rowId, 120);
    if (rowId && !group.rowIds.includes(rowId)) group.rowIds.push(rowId);
    if (!group.askId) group.askId = _text(ask.id, 200);
  }
  return groups;
}

/** Rebuild the builder's identity from the ask ref. */
function _identityFromRef(ref) {
  return {
    kind: ref.identityKind,
    clientId: ref.clientId,
    path: ref.identityPath,
    tier: ref.tier === undefined ? null : ref.tier,
    designatedRequirement: ref.designatedRequirement,
  };
}

function _union(base, extra) {
  const seen = new Set();
  const out = [];
  for (const id of [...base, ...extra]) {
    const value = _text(id, 120);
    if (value && !seen.has(value)) { seen.add(value); out.push(value); }
  }
  return out;
}

/**
 * Build the coordinator's PPPC sync loop.
 *
 * @param {{ dataDir: string,
 *           readMergedAsks: () => {asks?: object[]}|null,
 *           fetchImpl?: Function, fs?: object, now?: () => number,
 *           forwardDecide?: (machine: string, askId: string, decision: string) => Promise<object|null>,
 *           report?: (event: string, detail: object) => void }} deps
 *   `fs` is a PROMISES-shaped fs (defaults to `fs.promises`), the seam lib/ssh-agent-socket.js uses,
 *   so no read or write blocks the CTM main thread.
 * @returns {{ tick(): Promise<{state: string}>, status(): object, refresh(): Promise<void>,
 *             annotate(machine: string, item: object): object,
 *             pushNow(machine: string, fingerprint: string): Promise<{ok: boolean, state: string}> }}
 */
function createMdmPppcSync({ dataDir, readMergedAsks, fetchImpl = null, fs = nodeFs.promises, now = Date.now, forwardDecide = null, report = _defaultReport } = {}) {
  const _fetch = fetchImpl || globalThis.fetch;
  const configFile = path.join(dataDir, MDM_CONFIG_REL);
  const stateFile = path.join(dataDir, MDM_STATE_REL);
  let _lastTickAt = 0;
  // `annotate()` runs SYNCHRONOUSLY inside the hub's `merged()`, so it must never touch
  // the filesystem. It reads this in-memory snapshot — `{ config, state }` plus the read time —
  // instead. `state` is loaded once and kept (tick()/pushNow() mutate and persist that same object);
  // `config` is re-read by every refresh. null until the first refresh completes, so annotate() says
  // `unconfigured` until then rather than blocking the main thread on a read.
  let _snapshot = null;
  let _refreshPromise = null;
  let _state = null;

  async function _loadSnapshot() {
    const config = await _readConfig(fs, dataDir);
    if (!_state) _state = await _readState(fs, stateFile);
    _snapshot = { config, state: _state, at: now() };
  }

  /**
   * Refresh the annotate() snapshot asynchronously. Single-flight: a second caller while a refresh is
   * in flight joins it instead of starting a second read. The filesystem work starts on a microtask,
   * never in the caller's synchronous frame, so `annotate()` itself stays fs-free.
   */
  function refresh() {
    if (_refreshPromise) return _refreshPromise;
    _refreshPromise = Promise.resolve()
      .then(() => _loadSnapshot())
      .catch((error) => {
        // A failed refresh keeps the previous snapshot; annotate()/tick() then read `unconfigured`.
        // Report it through the same seam the read failures below use, rather than swallowing it.
        report('mdm_pppc_read_failed', { machine: '', status: Number(error && error.status) || 0 });
      })
      .finally(() => { _refreshPromise = null; });
    return _refreshPromise;
  }

  function _reportFailure(state, udid, sha, machine, status) {
    const key = `${udid}\u0000${sha}`;
    if (state.reportedFailures.includes(key)) return;
    state.reportedFailures.push(key);
    if (state.reportedFailures.length > 500) state.reportedFailures.shift();
    report('mdm_pppc_enqueue_failed', { machine, status });
  }

  /** PUT the raw command plist, then PUT the push. Returns true on 2xx of both. */
  async function _enqueue({ apiUrl, apiKey, udid, xml, machine, sha, state }) {
    const commandUuid = crypto.randomUUID().toUpperCase();
    const body = serializeCommandPlist({
      requestType: 'InstallProfile',
      payloadBase64: Buffer.from(xml, 'utf8').toString('base64'),
      commandUuid,
    });
    const headers = {
      Authorization: `Basic ${Buffer.from(`nanomdm:${apiKey}`, 'utf8').toString('base64')}`,
      'Content-Type': 'application/xml',
    };
    try {
      const enqueued = await _fetch(`${apiUrl}/v1/enqueue/${encodeURIComponent(udid)}`, { method: 'PUT', headers, body });
      const status = enqueued && Number(enqueued.status) || 0;
      if (!enqueued || enqueued.ok !== true) {
        _reportFailure(state, udid, sha, machine, status);
        return null;
      }
      const pushed = await _fetch(`${apiUrl}/v1/push/${encodeURIComponent(udid)}`, { method: 'PUT', headers });
      const pushStatus = pushed && Number(pushed.status) || 0;
      if (!pushed || pushed.ok !== true) {
        _reportFailure(state, udid, sha, machine, pushStatus);
        return null;
      }
      return commandUuid;
    } catch (error) {
      // REPORT: a network error is reported once per (udid, sha) and retried on a later tick.
      _reportFailure(state, udid, sha, machine, 0);
      void error;
      return null;
    }
  }

  /** After 90 s, ask the owning machine ONCE per sent sha to re-probe its permission state. */
  async function _maybeCheck(machine, rec, at) {
    if (typeof forwardDecide !== 'function') return;
    if (!rec || !rec.sentAt || !rec.sentSha || !rec.askId) return;
    if (rec.ackedSha === rec.sentSha || rec.checkedSha === rec.sentSha) return;
    if (at - rec.sentAt < MDM_PPPC_CHECK_AFTER_MS) return;
    rec.checkedSha = rec.sentSha;
    let answer = null;
    try {
      answer = await forwardDecide(machine, rec.askId, 'check');
    } catch (error) {
      report('mdm_pppc_check_failed', { machine, status: Number(error && error.status) || 0 });
      return;
    }
    const payload = _obj(answer && answer.payload) || _obj(answer) || {};
    if (payload.state === 'granted') rec.ackedSha = rec.sentSha;
  }

  /**
   * ONE (machine, fingerprint) group's disposition — the shared body of `tick()` and `pushNow()`.
   * Mutates `state.machines[machine]` and returns the reason: `'enqueued'` on a successful push, else the
   * skip reason the caller records (`unchanged`, `managed_elsewhere`, `no_udid`, `identity_*`,
   * `enqueue_failed`). `force` (pushNow) skips the unchanged short-circuit so the owner's click
   * re-enqueues even when the sha matches.
   */
  async function _processGroup(group, { config, apiKey, at, force, state }) {
    const { machine, fingerprint } = group;
    const rec = _obj(state.machines[machine]) || {};
    // The profile carries the UNION of every row this identity has ever been asked for (so a
    // row that stops asking is not silently dropped) and the rows asking right now.
    const rowIds = _union(Array.isArray(rec.rows) ? rec.rows : [], group.rowIds);
    let slug = '';
    try {
      slug = machineSlug(machine);
    } catch {
      rec.skipped = 'identity_invalid'; /* expected: a machine id with no slug characters cannot be targeted */
      state.machines[machine] = rec;
      return 'identity_invalid';
    }
    let built = null;
    try {
      built = buildPppcProfile({ identity: _identityFromRef(group.ref), rowIds, machineSlug: slug });
    } catch {
      built = { ok: false, error: 'identity_invalid' }; /* expected: an un-sluggable machine cannot be targeted */
    }
    rec.fingerprint = fingerprint;
    rec.rows = rowIds;
    if (!built || built.ok !== true) {
      rec.skipped = _text(built && built.error, 40) || 'identity_invalid';
      state.machines[machine] = rec;
      return rec.skipped;
    }
    // An explicitly configured udid is OURS; otherwise the ask's own hardware UUID names the
    // device. No udid at all means nothing can be pushed.
    const configured = _text(config.udidByMachine[machine], 200);
    const udid = configured || _text(group.ref.hardwareUuid, 200);
    if (!udid) {
      rec.skipped = 'no_udid';
      state.machines[machine] = rec;
      return 'no_udid';
    }
    // A Mac enrolled in somebody ELSE's MDM reads `mdmEnrolled === true`; the explicit
    // `udidByMachine` entry (or a prior successful enqueue of ours) is what marks it as ours.
    const knownToUs = !!configured || !!rec.sentSha;
    if (group.ref.mdmEnrolled === true && !knownToUs) {
      rec.skipped = 'managed_elsewhere';
      state.machines[machine] = rec;
      return 'managed_elsewhere';
    }
    rec.udid = udid;
    // Our server already holds this exact profile — sent and awaiting the box, or acknowledged.
    if (!force && (rec.sentSha === built.sha256 || rec.ackedSha === built.sha256)) {
      rec.skipped = 'unchanged';
      state.machines[machine] = rec;
      return 'unchanged';
    }
    if (!apiKey) {
      _reportFailure(state, udid, built.sha256, machine, 0);
      rec.skipped = 'enqueue_failed';
      state.machines[machine] = rec;
      return 'enqueue_failed';
    }
    const commandUuid = await _enqueue({ apiUrl: config.apiUrl, apiKey, udid, xml: built.xml, machine, sha: built.sha256, state });
    if (!commandUuid) {
      rec.skipped = 'enqueue_failed';
      state.machines[machine] = rec;
      return 'enqueue_failed';
    }
    rec.udid = udid;
    rec.fingerprint = fingerprint;
    rec.rows = rowIds;
    rec.sentSha = built.sha256;
    rec.commandUuid = commandUuid;
    rec.sentAt = at;
    rec.askId = group.askId;
    rec.skipped = 'enqueued';
    delete rec.checkedSha; // a NEW sha needs its own one-shot check
    state.machines[machine] = rec;
    return 'enqueued';
  }

  async function tick() {
    const at = now();
    _lastTickAt = at;
    const pushed = [];
    const skipped = [];
    if (!mdmPppcEnabled()) return { pushed, skipped, state: 'disabled' };
    await refresh();
    // refresh() swallows a failed load, so the snapshot can still be null on a first-call failure:
    // report `unconfigured` (as annotate() does) instead of throwing out of an async tick.
    if (!_snapshot) return { pushed, skipped, state: 'unconfigured' };
    const config = _snapshot.config;
    if (!config) return { pushed, skipped, state: 'unconfigured' };
    const state = _snapshot.state;

    let view = null;
    try {
      view = readMergedAsks();
    } catch (error) {
      // REPORT: an unreadable hub view is "nothing to sync this tick", never a thrown tick.
      report('mdm_pppc_read_failed', { machine: '', status: 0 });
      void error;
      return { pushed, skipped, state: 'ok' };
    }
    const asks = view && Array.isArray(view.asks) ? view.asks : [];
    const groups = _groupAsks(asks);
    const apiKey = await _readApiKey(fs, config.apiKeyFile);

    for (const group of groups.values()) {
      const reason = await _processGroup(group, { config, apiKey, at, force: false, state });
      if (reason === 'enqueued') pushed.push(group.machine);
      else skipped.push({ machine: group.machine, reason });
    }

    // The post-enqueue re-probe — one forward per sent sha, on the first tick at least 90 s later.
    for (const machine of Object.keys(state.machines)) {
      await _maybeCheck(machine, state.machines[machine], at);
    }

    await _writeState(fs, stateFile, state);
    return { pushed, skipped, state: 'ok' };
  }

  /**
   * The ONE hub annotation for a `permission` item — what the card's primary
   * action should be, plus the IT-admin profile URL. Runs SYNCHRONOUSLY inside the hub's hot
   * `merged()` loop, so it reads the in-memory `_snapshot` and never the filesystem: when the snapshot
   * is missing or older than `MDM_PPPC_ANNOTATE_CACHE_MS`, it starts a non-awaited, single-flight
   * refresh and answers from the snapshot it has (empty until the first refresh completes).
   */
  function annotate(machine, item) {
    const ref = _obj(item && item.ref) || {};
    const machineId = _text(machine, 160);
    const fingerprint = _text(ref.fingerprint, 200);
    const pppc = _text(ref.pppc, 40);
    const out = {};
    // The IT-admin download reads only the hub view + the builder, so its URL is offered whenever
    // the producer said this identity is targetable — never gated on MDM config.
    if (pppc === 'eligible' && machineId && fingerprint) {
      out.profileUrl = `/api/mdm/pppc/profile?machine=${encodeURIComponent(machineId)}&fingerprint=${encodeURIComponent(fingerprint)}`;
    }
    if (!mdmPppcEnabled()) return { ...out, state: 'unconfigured' };
    if (pppc && pppc !== 'eligible') return { ...out, state: pppc };
    const at = now();
    if (!_snapshot || at - _snapshot.at >= MDM_PPPC_ANNOTATE_CACHE_MS) refresh(); // kick, never await
    const snapshot = _snapshot;
    if (!snapshot) return { ...out, state: 'unconfigured' }; // until the first refresh completes
    const config = snapshot.config;
    if (!config) return { ...out, state: 'unconfigured' };
    const rec = _obj(snapshot.state.machines[machineId]) || {};
    const configured = _text(config.udidByMachine[machineId], 200);
    // The explicit `udidByMachine` entry (or a prior successful enqueue) marks the machine as OURS.
    const ours = !!configured || !!rec.sentSha;
    if (ref.mdmEnrolled === true && !ours) return { ...out, state: 'managed_elsewhere' };
    const udid = configured || _text(ref.hardwareUuid, 200);
    if (!udid) return { ...out, state: 'unconfigured' };
    // `sent` = the state holds a sentSha for THIS udid equal to the profile this identity builds now,
    // and the box has not acked it. A mismatch (a rebuild) reads `ready` so the button offers the push.
    const rowIds = _union(Array.isArray(rec.rows) ? rec.rows : [], [_text(ref.rowId, 120)]);
    let built = null;
    try {
      built = buildPppcProfile({ identity: _identityFromRef(ref), rowIds, machineSlug: machineSlug(machineId) });
    } catch {
      built = null; /* expected: a machine id with no slug characters cannot be targeted */
    }
    const udidMatches = !rec.udid || _text(rec.udid, 200) === udid;
    const sent = !!(built && built.ok === true && udidMatches
      && rec.sentSha === built.sha256 && rec.ackedSha !== built.sha256);
    return { ...out, state: sent ? 'sent' : 'ready' };
  }

  /**
   * The owner's "Grant automatically" click — run the group logic for ONE
   * (machine, fingerprint) group and FORCE the enqueue even when the sha is unchanged (a re-send is a
   * deliberate act). Returns `{ ok, state }`: `{ok:true, state:'sent'}` on success, else the skip reason
   * (`bad_request` | `unconfigured` | `managed_elsewhere` | `no_udid` | `no_ask` | `read_failed` |
   * `enqueue_failed`), which the route turns into a 4xx. A NON-eligible identity never groups
   * (`_groupAsks` requires `ref.pppc === 'eligible'`), so it reports `no_ask`, not its own reason.
   */
  async function pushNow(machine, fingerprint) {
    const machineId = _text(machine, 160);
    const fp = _text(fingerprint, 200);
    if (!machineId || !fp) return { ok: false, state: 'bad_request' };
    if (!mdmPppcEnabled()) return { ok: false, state: 'unconfigured' };
    await refresh();
    if (!_snapshot) return { ok: false, state: 'unconfigured' };
    const config = _snapshot.config;
    if (!config) return { ok: false, state: 'unconfigured' };
    const state = _snapshot.state;
    let view = null;
    try {
      view = readMergedAsks();
    } catch (error) {
      // REPORT: an unreadable hub view is "nothing to push", never a thrown request.
      report('mdm_pppc_read_failed', { machine: machineId, status: 0 });
      void error;
      return { ok: false, state: 'read_failed' };
    }
    const groups = _groupAsks(view && Array.isArray(view.asks) ? view.asks : []);
    const group = groups.get(`${machineId}\u0000${fp}`);
    if (!group) return { ok: false, state: 'no_ask' };
    const at = now();
    _lastTickAt = at;
    const apiKey = await _readApiKey(fs, config.apiKeyFile);
    const reason = await _processGroup(group, { config, apiKey, at, force: true, state });
    await _writeState(fs, stateFile, state);
    return reason === 'enqueued' ? { ok: true, state: 'sent' } : { ok: false, state: reason };
  }

  /** The read surface — never a key, a udid-for-another-tenant, or a raw profile. */
  function status() {
    const machines = {};
    const state = _state || { machines: {} };
    for (const [machine, rec] of Object.entries(state.machines)) {
      const row = _obj(rec) || {};
      machines[machine] = {
        udid: _text(row.udid, 200),
        sentSha: _text(row.sentSha, 200),
        ackedSha: _text(row.ackedSha, 200),
        skipped: _text(row.skipped, 40),
      };
    }
    return { state: mdmPppcEnabled() ? 'ok' : 'disabled', lastTickAt: _lastTickAt, machines };
  }

  return { tick, status, configFile, stateFile, annotate, pushNow, refresh };
}

module.exports = {
  MDM_PPPC_TICK_MS,
  MDM_CONFIG_REL,
  MDM_STATE_REL,
  MDM_PPPC_CHECK_AFTER_MS,
  MDM_PPPC_ANNOTATE_CACHE_MS,
  createMdmPppcSync,
  serializeCommandPlist,
  mdmPppcEnabled,
};
