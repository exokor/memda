'use strict';

/*
 * Poll adapter over lib/imessage/chat-db-reader.js.
 * Cursor = max ROWID seen; the `since` timestamp the ingest
 * loop passes is never used for selection because chat.db has late-arriving
 * rows with an older `date` than a lower ROWID. Every row the reader
 * returns advances the cursor, whether or not it maps to a memory, so a
 * skipped row (tapback, OTP, unsent, ...) is never re-read.
 */

const DEFAULT_SERVICES = ['iMessage', 'SMS', 'RCS'];

const path = require('node:path');
const AdapterBase = require('./adapter-base');
const { decodeAttributedBodyText } = require('../lib/imessage/typedstream-text');
const { editedCurrentText } = require('../lib/imessage/bplist-min');
const { boolFlag } = require('../lib/env-flags');

// SSH path: when the local open is
// EPERM and an `ssh localhost` hop can read the FDA paths, the reader queries the chat-db-serve
// child on the far side of that hop instead of this process's own node. Everything is injected so
// a test never starts a real ssh.
const SERVE_SCRIPT_PATH = path.join(__dirname, '..', 'lib', 'imessage', 'chat-db-serve.js');

function isPermissionError(code) {
  return code === 'EPERM' || code === 'EACCES' || code === 'eperm';
}

// JSON has no Buffer; better-sqlite3 hands back BLOBs (attributed_body, message_summary_info) as
// Buffers, whose toJSON form is { type:'Buffer', data:[...] }. Restore them on the client side so
// the row-level reader helpers (resolveText, editedCurrentText) see a real Buffer.
function reviveBuffers(value) {
  if (Array.isArray(value)) return value.map(reviveBuffers);
  if (value && typeof value === 'object') {
    if (value.type === 'Buffer' && Array.isArray(value.data)) return Buffer.from(value.data);
    const out = {};
    for (const [key, child] of Object.entries(value)) out[key] = reviveBuffers(child);
    return out;
  }
  return value;
}

/**
 * A long-lived client for `chat-db-serve.js` over one fdaSpawn child. Requests are JSON lines
 * `{ id, op, args }`; responses `{ id, ok, result|error }` are matched by id. An unexpected child
 * exit rejects in-flight requests and schedules a restart with exponential backoff; close() kills
 * the child and stops restarting.
 */
class SshChatDbClient {
  // `setTimeout`/`clearTimeout` are injectable so a test can drive the restart deterministically
  // instead of sleeping on a real timer; both default to the globals the production path uses.
  constructor({ spawn, nodePath, dbPath, scriptPath, setTimeout: setTimeoutImpl, clearTimeout: clearTimeoutImpl }) {
    this.via = 'ssh';
    this._spawn = spawn;
    this._nodePath = nodePath;
    this._dbPath = dbPath;
    this._scriptPath = scriptPath;
    this._setTimeout = setTimeoutImpl || setTimeout;
    this._clearTimeout = clearTimeoutImpl || clearTimeout;
    this._child = null;
    this._buffer = '';
    this._pending = new Map();
    this._seq = 0;
    this._closed = false;
    this._restartDelayMs = 500;
    this._restartTimer = null;
    this._spawnChild();
  }

  _spawnChild() {
    const child = this._spawn({ nodePath: this._nodePath, script: this._scriptPath, args: [this._dbPath] });
    this._child = child;
    this._buffer = '';
    if (child.stdout && typeof child.stdout.setEncoding === 'function') child.stdout.setEncoding('utf8');
    if (child.stdout && typeof child.stdout.on === 'function') child.stdout.on('data', (chunk) => this._onData(chunk));
    if (typeof child.on === 'function') {
      child.on('exit', () => this._onChildGone());
      child.on('error', () => this._onChildGone());
    }
  }

  _onData(chunk) {
    this._buffer += chunk;
    let index;
    while ((index = this._buffer.indexOf('\n')) >= 0) {
      const line = this._buffer.slice(0, index);
      this._buffer = this._buffer.slice(index + 1);
      if (!line.trim()) continue;
      let message;
      try {
        message = JSON.parse(line);
      } catch {
        continue; /* expected: a non-JSON line from the child is dropped, not fatal */
      }
      const pending = this._pending.get(message.id);
      if (!pending) continue;
      this._pending.delete(message.id);
      if (message.ok) {
        pending.resolve(reviveBuffers(message.result));
      } else {
        const err = new Error(message.error && message.error.message ? message.error.message : 'chat-db query failed');
        err.code = message.error && message.error.code;
        pending.reject(err);
      }
    }
  }

  _onChildGone() {
    if (this._child === null && this._pending.size === 0) return;
    this._child = null;
    for (const pending of this._pending.values()) pending.reject(new Error('chat-db-serve exited'));
    this._pending.clear();
    if (!this._closed) this._scheduleRestart();
  }

  _scheduleRestart() {
    if (this._restartTimer || this._closed) return;
    const delay = this._restartDelayMs;
    this._restartDelayMs = Math.min(this._restartDelayMs * 2, 30000);
    this._restartTimer = this._setTimeout(() => {
      this._restartTimer = null;
      if (!this._closed) this._spawnChild();
    }, delay);
    if (typeof this._restartTimer.unref === 'function') this._restartTimer.unref();
  }

  request(op, args) {
    if (this._closed) return Promise.reject(new Error('chat-db client is closed'));
    if (!this._child) {
      try {
        this._spawnChild();
      } catch (err) {
        return Promise.reject(err);
      }
    }
    const id = (this._seq += 1);
    return new Promise((resolve, reject) => {
      this._pending.set(id, { resolve, reject });
      try {
        this._child.stdin.write(`${JSON.stringify({ id, op, args })}\n`);
      } catch (err) {
        this._pending.delete(id);
        reject(err);
      }
    });
  }

  selectMessagesAfter(args) { return this.request('selectMessagesAfter', args); }

  selectEditedSince(args) { return this.request('selectEditedSince', args); }

  close() {
    this._closed = true;
    if (this._restartTimer) {
      this._clearTimeout(this._restartTimer);
      this._restartTimer = null;
    }
    for (const pending of this._pending.values()) pending.reject(new Error('chat-db client is closed'));
    this._pending.clear();
    if (this._child) {
      try { this._child.kill(); } catch { /* expected: the child may have exited between the exit event and close() */ }
      this._child = null;
    }
  }
}

const SSH_PROBE_RETRY_MS = 10 * 60 * 1000;

// The lazy seam: @memda/shared/fda-ssh is required only when the local open is EPERM, so a host
// that never needs the SSH path does not load it. Tests inject `fdaSsh` and never reach here.
function defaultFdaSsh() {
  const mod = require('@memda/shared/fda-ssh');
  return {
    probe: (options) => mod.probeFdaSsh(options),
    spawn: (options) => mod.fdaSpawn(options),
  };
}

function normalizeServices(services) {
  const requested = Array.isArray(services) ? services : [];
  const allowed = requested.filter((s) => DEFAULT_SERVICES.includes(s));
  return allowed.length > 0 ? allowed : DEFAULT_SERVICES.slice();
}

class IMessageAdapter extends AdapterBase {
  constructor({ dbPath, services, batchRows, reader, platform, onHealth, fdaSsh, nodePath } = {}) {
    super('imessage');
    this._reader = reader || require('../lib/imessage/chat-db-reader');
    this.dbPath = dbPath || this._reader.DEFAULT_DB_PATH;
    this.services = normalizeServices(services);
    this.batchRows = batchRows || this._reader.BATCH_ROWS;
    this._platform = platform || process.platform;
    this._onHealth = onHealth || null;
    this._db = null;
    this._fdaSsh = fdaSsh || null;
    this._nodePath = nodePath || process.execPath;
    this._ssh = null;
    this._permReason = null;
    this._cursor = { max_rowid: 0, last_rescan_at: null };
    this._cursorLoaded = false;
    this._health = { available: null };
    this._healthReported = false;
  }

  _setUnavailable(code, reason, report = true) {
    this._health = { available: false, code, reason };
    if (report) this._reportHealthOnce();
  }

  // Resolve the data source: the local better-sqlite3 handle when it opens, else (only on a
  // permission error) the ssh child. Returns `{ via, client }` or null when neither is usable
  // (health is set). Mirrors the pre-SSH probe/open classification, with the EPERM branch added.
  // `reportHealth` keeps reconcile()'s historical contract: it records health but raises no alert.
  async _openSource({ reportHealth = true } = {}) {
    if (this._ssh) return { via: 'ssh', client: this._ssh };
    if (this._db) return { via: 'local', client: this._db };

    const probe = this._reader.probeChatDb({ dbPath: this.dbPath, platform: this._platform });
    if (probe.ok) {
      try {
        this._db = this._reader.openChatDb({ dbPath: this.dbPath });
        return { via: 'local', client: this._db };
      } catch (err) {
        if (!isPermissionError(err.code)) {
          this._setUnavailable(err.code || 'open_failed', err.message, reportHealth);
          return null;
        }
        this._permReason = err.message;
      }
    } else if (!isPermissionError(probe.code)) {
      this._setUnavailable(probe.code, probe.detail || probe.code, reportHealth);
      return null;
    } else {
      this._permReason = probe.detail || 'operation not permitted';
    }

    return this._startSsh({ reportHealth });
  }

  async _startSsh({ reportHealth = true } = {}) {
    const fda = this._fdaSsh || defaultFdaSsh();
    // A failed probe is cached for
    // SSH_PROBE_RETRY_MS, so a Mac without the SSH grant does not spawn `ssh` on every poll.
    let probe;
    if (this._sshProbeFailedAt && Date.now() - this._sshProbeFailedAt < SSH_PROBE_RETRY_MS) {
      probe = this._sshProbeFailure;
    } else {
      try {
        probe = await fda.probe({ platform: this._platform });
      } catch (err) {
        // HANDLE: a probe that throws is a failed probe, never a thrown poll().
        probe = { ok: false, reason: 'probe_error', detail: err && err.message };
      }
      if (!probe || !probe.ok) { this._sshProbeFailedAt = Date.now(); this._sshProbeFailure = probe; } else { this._sshProbeFailedAt = 0; }
    }
    if (!probe || !probe.ok) {
      this._setUnavailable('eperm', this._permReason || `ssh probe failed: ${probe && probe.reason ? probe.reason : 'error'}`, reportHealth);
      return null;
    }
    try {
      this._ssh = new SshChatDbClient({
        spawn: (options) => fda.spawn(options),
        nodePath: this._nodePath,
        dbPath: this.dbPath,
        scriptPath: SERVE_SCRIPT_PATH,
      });
    } catch (err) {
      this._setUnavailable('eperm', this._permReason || err.message, reportHealth);
      return null;
    }
    return { via: 'ssh', client: this._ssh };
  }

  async _query(source, op, args) {
    if (source.via === 'ssh') return source.client[op](args);
    return this._reader[op](source.client, args);
  }

  loadCursor(checkpoint) {
    this._cursor = {
      max_rowid: Number(checkpoint?.max_rowid) || 0,
      last_rescan_at: checkpoint?.last_rescan_at || null,
    };
    this._cursorLoaded = true;
    return this._cursor;
  }

  cursorState() {
    return {
      max_rowid: this._cursor.max_rowid,
      last_rescan_at: this._cursor.last_rescan_at,
      db_path: this.dbPath,
      health: this._health,
    };
  }

  // At most one alert + one console.warn per adapter instance lifetime,
  // no matter how many polls come back unavailable.
  _reportHealthOnce() {
    if (this._healthReported) return;
    this._healthReported = true;
    console.warn('[imessage-adapter] unavailable:', this._health.code, this._health.reason);
    if (typeof this._onHealth === 'function') {
      try {
        this._onHealth(this._health);
      } catch {
        /* expected: a broken health sink must not take down ingest polling */
      }
    }
  }

  async poll(since, ctx = {}) {
    if (ctx.checkpoint && !this._cursorLoaded) this.loadCursor(ctx.checkpoint);

    const source = await this._openSource();
    if (!source) return [];

    let rows;
    try {
      rows = await this._query(source, 'selectMessagesAfter', {
        afterRowid: this._cursor.max_rowid,
        limit: this.batchRows,
        services: this.services,
      });
    } catch (err) {
      // HANDLE: contract — classify and surface via health, never throw
      // out of poll() (the ingest loop's per-adapter try/catch would treat a
      // throw as a one-off failure, not a persistent unavailable state).
      this._setUnavailable(err.code || 'read_failed', err.message);
      return [];
    }

    const memories = [];
    for (const row of rows) {
      // Cursor advances for every row returned, including ones normalize()
      // drops -- otherwise a skipped row would be re-selected on
      // every subsequent tick forever.
      this._cursor.max_rowid = row.rowid;
      const memory = this.normalize(row);
      if (memory) memories.push(memory);
    }

    // While the read comes over the ssh hop, status reports via:'ssh' so the caller can
    // show the fda row as granted-by-ssh instead of raising a card.
    this._health = source.via === 'ssh' ? { available: true, via: 'ssh' } : { available: true };
    return memories;
  }

  normalize(row) {
    const { text, decode } = this._reader.resolveText(row);
    if (!text) return null;
    if (this._reader.isOtpOrShortCode(row, text)) return null;

    const { label, isGroup, participants } = this._reader.chatLabel(row);
    const ts = this._reader.appleDateToIso(row.date);
    if (!ts) return null;

    return {
      source: 'imessage',
      source_id: row.guid,
      source_channel: label,
      memory_type: row.is_from_me ? 'message_sent' : 'message_received',
      direction: row.is_from_me ? 'outbound' : 'inbound',
      participants: JSON.stringify(row.is_from_me ? ['me'] : [row.handle_id || 'unknown']),
      subject: row.reply_to_guid ? `reply:${row.reply_to_guid}` : null,
      content: text,
      metadata: JSON.stringify({
        chat_guid: row.chat_guid || null,
        chat_identifier: row.chat_identifier || null,
        is_group: isGroup,
        participants,
        service: row.service || null,
        handle: row.handle_id || null,
        rowid: row.rowid,
        reply_to_guid: row.reply_to_guid || null,
        has_attachments: !!row.has_attachments,
        decode,
        edited: (row.date_edited || 0) > 0,
      }),
      timestamp: ts,
    };
  }

  // edits/unsends never flow through poll()
  // a mutation re-scan is not a new ROWID, so a re-poll of it would
  // duplicate exchange rows. reconcile() re-scans a trailing
  // window instead, keyed on date_edited rather than ROWID, and calls the two
  // owner RPCs the caller wires up in ctx. It never inserts a memory.
  async reconcile(ctx = {}) {
    // reconcile() has always classified its failures via health without raising the one-time
    // alert (poll() owns that); keep reportHealth:false here.
    const source = await this._openSource({ reportHealth: false });
    if (!source) return { tombstoned: 0, updated: 0, scanned: 0 };

    const since = this._cursor.last_rescan_at;
    // No prior rescan: "1 hour before the oldest possible" collapses to 0 --
    // date_edited > 0 AND date_edited > 0 already matches every edited/unsent
    // row, so the first tick re-scans everything currently edited.
    const editedAfterAppleNs = since
      ? Math.round((Date.parse(since) / 1000 - this._reader.APPLE_EPOCH_OFFSET_S - 3600) * 1e9)
      : 0;

    let rows;
    try {
      rows = await this._query(source, 'selectEditedSince', { editedAfterAppleNs, services: this.services });
    } catch (err) {
      // HANDLE: mirrors poll()'s contract -- classify via health, never throw out of
      // reconcile() (the ingest loop's per-adapter try/catch would treat a throw as a one-off
      // failure, not a persistent unavailable state). No alert: reconcile() never raises one.
      this._setUnavailable(err.code || 'read_failed', err.message, false);
      return { tombstoned: 0, updated: 0, scanned: 0 };
    }
    let tombstoned = 0;
    let updated = 0;
    for (const row of rows) {
      const isUnsent = Number(row.is_empty || 0) === 1 || Number(row.date_retracted || 0) > 0;
      if (isUnsent) {
        if (typeof ctx.tombstone === 'function') {
          // Count from the RPC's own {changes} rather than "we called
          // it" -- ingestTombstoneMemory is a no-op (changes:0) on an already-
          // tombstoned row re-selected by the trailing rescan window, and the
          // report should reflect real writes, not RPC calls.
          const r = await ctx.tombstone('imessage', row.guid);
          if (!r || r.changes !== 0) tombstoned += 1;
        }
        continue;
      }
      const editedText = editedCurrentText(row.summary_info, decodeAttributedBodyText);
      const text = editedText || this._reader.resolveText(row).text;
      if (text && typeof ctx.updateContent === 'function') {
        // Same real-write accounting as the tombstone branch above --
        // ingestUpdateMemoryContent is a no-op when the content is unchanged.
        const r = await ctx.updateContent('imessage', row.guid, text, {
          edited: true,
          edited_at: this._reader.appleDateToIso(row.date_edited),
        });
        if (!r || r.changes !== 0) updated += 1;
      }
    }

    this._cursor.last_rescan_at = new Date().toISOString();
    return { tombstoned, updated, scanned: rows.length };
  }

  close() {
    if (this._ssh) {
      this._ssh.close();
      this._ssh = null;
    }
    if (this._db) {
      this._db.close();
      this._db = null;
    }
  }
}

// This adapter is OFF on a `role:'box'` machine — such a machine
// may share the hub's identity, so both would ingest the same
// chat.db and double-extract it. A machine with a DIFFERENT identity opts in with
// MEMDA_IMESSAGE_INGEST=1. Ingest itself is host-local and never duplicates rows (deterministic
// ids), so a role we cannot read keeps today's behaviour: the adapter stays active.
function imessageIngestEnabled(placement) {
  if (!placement || placement.role !== 'box') return true;
  return boolFlag('MEMDA_IMESSAGE_INGEST', false);
}

// A probe code that means "this platform has no chat.db at all" is not
// a fault to show the owner. `not_darwin` (lib/imessage/chat-db-reader.js#probeChatDb,
// platform !== 'darwin') is the only such code today — on Linux/Windows the adapter
// would otherwise raise a permanent `iMessage history unavailable (not_darwin): …`
// service alert the user can neither fix nor dismiss. This set is the seam: extend
// it only with codes that are structurally impossible on the current platform.
const NOT_APPLICABLE_CODES = new Set(['not_darwin']);

// The one-line full-disk-access remedy is owned by the shared permission registry
// (@memda/shared/macos-permissions, id 'fda'), which lands in the same commit. Required lazily
// inside the function so a consumer that only needs adapter metadata does not pull it in.
function defaultFdaGuidance() {
  return require('@memda/shared/macos-permissions').guidanceFor('fda');
}

// service-alert-store's addServiceAlert() is async and needs a kvStore
// ({getKv,setKv}) rather than a single call, so this is the "tiny helper"
// both callers need -- shared by agent.js and lib/scheduler-worker-jobs.js
// so both live-loop and worker ctor-opts maps report health the same way.
function buildHealthReporter(kvStore, { addServiceAlert, clearServiceAlerts, fdaGuidance } = {}) {
  const addAlert = addServiceAlert || require('../lib/service-alert-store').addServiceAlert;
  const clearAlerts = clearServiceAlerts || require('../lib/service-alert-store').clearServiceAlerts;
  return (health) => {
    if (!health || health.available !== false) return;
    // Not applicable on this platform -> never alert, and clear any alert a
    // previous (macOS) run left behind. Other codes, `eperm` included, are
    // unchanged and still raise the Full Disk Access guidance.
    if (NOT_APPLICABLE_CODES.has(health.code)) {
      clearAlerts(kvStore, 'imessage').catch(() => {
        /* expected: a failed clear must not surface as an uncaught rejection
           from inside the adapter's health-report path */
      });
      return;
    }
    const isFda = health.code === 'eperm';
    const injected = isFda && typeof fdaGuidance === 'function' ? fdaGuidance() : null;
    const guidanceHint = injected && injected.hint ? injected.hint : null;
    const message = guidanceHint
      || (isFda
        ? defaultFdaGuidance()
        : `iMessage history unavailable (${health.code}): ${health.reason || 'chat.db not reachable'}`);
    addAlert(kvStore, {
      service: 'imessage',
      type: 'no_full_disk_access',
      message,
    }).catch(() => {
      /* expected: a failed alert write must not surface as an uncaught rejection
         from inside the adapter's health-report path */
    });
  };
}

module.exports = IMessageAdapter;
module.exports.IMessageAdapter = IMessageAdapter;
module.exports.buildHealthReporter = buildHealthReporter;
module.exports.NOT_APPLICABLE_CODES = NOT_APPLICABLE_CODES;
module.exports.defaultFdaGuidance = defaultFdaGuidance;
module.exports.imessageIngestEnabled = imessageIngestEnabled;
module.exports.normalizeServices = normalizeServices;
module.exports.DEFAULT_SERVICES = DEFAULT_SERVICES;
module.exports.SshChatDbClient = SshChatDbClient;
module.exports.isPermissionError = isPermissionError;
module.exports.reviveBuffers = reviveBuffers;
module.exports.SERVE_SCRIPT_PATH = SERVE_SCRIPT_PATH;
