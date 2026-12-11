'use strict';

// Provider reads for native model truth run only in the read-pool worker. This module owns no
// global environment, caches no provider result, and returns facts rather than transcript text.
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const transcriptSource = require('../lib/transcript-source');
const { geminiModelObservations, opencodeModelObservations } = require('../lib/coding-session-model-adapters');
const { scanNativeModelEvidence } = require('../lib/coding-session-model-scan');
const { OPENCODE_DB_PATH } = require('../lib/opencode-conversation-store');
const { strFlag } = require('../lib/env-flags');
const { ownerRejection } = require('../lib/coding-session-model-owner');

const { MAX_AGENT_MODEL_ITEMS } = require('../lib/coding-agent-models-read-limit');
const { homeDir: homeDirectory } = require('@memda/shared/platform/fs-path.js');
const MAX_ITEMS = MAX_AGENT_MODEL_ITEMS;
const TAIL_BYTES = 512 * 1024;
const GEMINI_MAX_BYTES = 8 * 1024 * 1024;
const TURN_FIELDS = ['model', 'effort', 'observedAtMs', 'turnId', 'outcome', 'error', 'cwd', 'approvalPolicy', 'sandbox', 'allowedDomains'];
const ENV_KEYS = ['HOME', 'CODEX_HOME', 'CTM_CODEX_SESSIONS_DIR', 'CLAUDE_CONFIG_DIR', 'GEMINI_CLI_HOME', 'OPENCODE_DATA_DIR', 'XDG_DATA_HOME'];

function safeText(value, cap = 256) {
  if (typeof value !== 'string') return null;
  const clean = value.trim();
  return clean && Buffer.byteLength(clean, 'utf8') <= cap ? clean : null;
}
function digest(value) { return crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex'); }
function contained(root, file) {
  const relative = path.relative(root, file);
  return relative !== '' && relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}
function sourceFile(file, root, basename) {
  const lexicalRoot = path.resolve(root); const lexicalFile = path.resolve(file);
  let realRoot; let realFile;
  try { realRoot = fs.realpathSync(lexicalRoot); } catch (error) { return { reason: 'root_unavailable', error }; }
  if ((!contained(lexicalRoot, lexicalFile) && !contained(realRoot, lexicalFile)) || path.basename(lexicalFile) !== basename) return { reason: 'path_unbound' };
  try { realFile = fs.realpathSync(lexicalFile); } catch (error) { return { reason: 'source_unavailable', error }; }
  if (!contained(realRoot, realFile) || path.basename(realFile) !== basename) return { reason: 'path_unbound' };
  try { if (!fs.statSync(realFile).isFile()) return { reason: 'source_unavailable' }; } catch (error) { return { reason: 'source_unavailable', error }; }
  return { path: realFile, root: realRoot };
}
function jsonlSource(file, root, logicalBasename) {
  const requested = path.resolve(file || '');
  const logical = requested.endsWith('.zst') ? requested.slice(0, -4) : requested;
  if (path.basename(logical) !== logicalBasename) return { reason: 'path_unbound' };
  const physical = requested.endsWith('.zst') ? requested
    : fs.existsSync(requested) ? requested
      : fs.existsSync(`${requested}.zst`) ? `${requested}.zst` : requested;
  const source = sourceFile(physical, root, path.basename(physical));
  return source.path ? { ...source, path: logical, physicalPath: source.path } : source;
}
function envFor(item, options) {
  const env = {};
  for (const key of ENV_KEYS) {
    const fallback = key === 'HOME' ? homeDirectory() || options.homeDir : process.env[key];
    const value = item.providerEnv?.[key] ?? options.providerEnv?.[key] ?? fallback;
    if (typeof value === 'string' && value) env[key] = value;
  }
  return env;
}
function errorFields(error, fallback = 'READ_ERROR') {
  const code = safeText(typeof error?.code === 'string' ? error.code : fallback, 64) || fallback;
  const known = ({ ENOENT: 'Provider data is missing', EACCES: 'Provider data is not readable', SQLITE_CORRUPT: 'Provider database is corrupt', SQLITE_NOTADB: 'Provider database is invalid', CLOSE_ERROR: 'Provider database could not be closed cleanly' })[code];
  return { errorCode: code, error: known || 'Provider model data could not be read' };
}
function statSignature(file) {
  const stat = (name) => {
    try { const st = fs.statSync(name); return [st.size, st.mtimeMs, st.ino]; } catch { return null; }
  };
  return digest([stat(file), stat(`${file}-wal`), stat(`${file}-shm`)]);
}
function dbFactoryDefault(file, DatabaseFactory) {
  const Database = DatabaseFactory || require('better-sqlite3');
  return new Database(file, { readonly: true, fileMustExist: true });
}
function codexHome(env) { return env.CODEX_HOME || path.join(env.HOME || homeDirectory(), '.codex'); }
function codexSessions(env) { return env.CTM_CODEX_SESSIONS_DIR || path.join(codexHome(env), 'sessions'); }
function codexStatePath(env) { return path.join(codexHome(env), 'state_5.sqlite'); }
function codexRolloutDiagnostic(reason, error = null) {
  if (error) return { source: 'codex:rollout', ...errorFields(error) };
  const known = {
    rollout_header_bound_exceeded: ['CODEX_HEADER_BOUND', 'Codex rollout header exceeded the 1 MiB read limit'],
    rollout_header_invalid: ['CODEX_HEADER_INVALID', 'Codex rollout header could not be parsed'],
    rollout_session_mismatch: ['CODEX_SESSION_MISMATCH', 'Codex rollout header does not match the requested thread'],
  }[reason];
  return known ? { source: 'codex:rollout', code: known[0], message: known[1] } : null;
}
function sqliteColumns(db, table, cache) {
  if (!cache.has(table)) cache.set(table, new Set(db.prepare(`PRAGMA table_info("${table}")`).all().map((row) => row.name)));
  return cache.get(table);
}
function selectColumns(db, table, available, requested, where, value) {
  if (!available.has('id')) throw Object.assign(new Error(`missing ${table}.id`), { code: 'SCHEMA' });
  const columns = requested.filter((column) => available.has(column));
  const sql = `SELECT ${columns.map((column) => `"${column}"`).join(', ')} FROM "${table}" WHERE "${where}" = ?`;
  return db.prepare(sql).get(value) || null;
}
function sqliteError(error) {
  if (error?.code) return error;
  const code = /no such table|no such column|missing .*\./i.test(error?.message || '') ? 'SCHEMA' : 'READ_ERROR';
  return Object.assign(error instanceof Error ? error : new Error('Provider database read failed'), { code });
}
function identityResult(item, reason, details = {}) {
  const rejection = ownerRejection(item?.owner, item?.agentType);
  return { id: safeText(item?.id), owner: rejection === null ? item.owner : null, observations: [], reason, sourceRevision: null,
    ...(reason === 'invalid_or_unbound_owner' && rejection ? { ownerRejection: rejection } : {}), ...details };
}
function configuredPathWithin(env, homeDir, kind) {
  const home = env.HOME || homeDirectory;
  if (kind === 'claude') {
    const configDir = env.CLAUDE_CONFIG_DIR || (home ? path.join(home, '.claude') : '');
    return configDir ? path.join(configDir, 'projects') : '';
  }
  if (kind === 'gemini') return env.GEMINI_CLI_HOME || (home ? path.join(home, '.gemini') : '');
  return '';
}

function collectNativeModelObservations(items, options = {}) {
  if (!Array.isArray(items) || items.length > MAX_ITEMS) {
    const error = new Error(`collectNativeModelObservations accepts at most ${MAX_ITEMS} items`);
    error.code = 'CTM_READ_POOL_PAGE_TOO_LARGE';
    throw error;
  }
  const DatabaseFactory = options.databaseFactory;
  const openDatabase = options.openDatabase || ((file) => dbFactoryDefault(file, DatabaseFactory));
  const dbs = new Map();
  let activeResultIndex = -1;
  const getDb = (file) => {
    if (!dbs.has(file)) {
      try { const db = openDatabase(file, { readonly: true, fileMustExist: true }); dbs.set(file, { db, columns: new Map(), error: null, users: new Set() }); }
      catch (error) { dbs.set(file, { db: null, columns: new Map(), error: sqliteError(error), users: new Set() }); }
    }
    const entry = dbs.get(file);
    if (activeResultIndex >= 0) entry.users.add(activeResultIndex);
    return entry;
  };
  const out = [];
  try {
    for (const item of items) {
      activeResultIndex = out.length;
      if (!item || typeof item !== 'object' || typeof item.id !== 'string' || safeText(item.id) !== item.id || !['claude', 'codex', 'gemini', 'opencode', 'dsh'].includes(item.agentType) || ownerRejection(item.owner, item.agentType) !== null) {
        out.push(identityResult(item, 'invalid_or_unbound_owner'));
        continue;
      }
      if (item.id !== item.owner.ctmSessionId) {
        out.push(identityResult(item, 'owner_mismatch'));
        continue;
      }
      const env = envFor(item, options);
      try {
        // dsh (ACP) has no native file to scan: its model facts arrive live from the bridge's configOptions.
        if (item.agentType === 'dsh') out.push(identityResult(item, null));
        else if (item.agentType === 'claude') out.push(collectClaude(item, env, options));
        else if (item.agentType === 'gemini') out.push(collectGemini(item, env, options));
        else if (item.agentType === 'codex') out.push(collectCodex(item, env, options, getDb));
        else out.push(collectOpencode(item, env, options, getDb));
      } catch (error) { out.push(identityResult(item, 'read_error', errorFields(error))); }
    }
    return out;
  } finally {
    activeResultIndex = -1;
    for (const entry of dbs.values()) {
      try { entry.db?.close(); } catch (error) {
        const diagnostic = errorFields(error, 'CLOSE_ERROR');
        for (const index of entry.users) {
          const result = out[index];
          if (!result) continue;
          result.closeErrorCode = diagnostic.errorCode;
          result.closeError = diagnostic.error;
          if (result.reason == null) result.reason = result.observations.length ? 'partial_close_error' : 'database_close_error';
        }
      }
    }
  }
}

/*
 * The wire fields a bounded scan contributes to a result. `modelScanCheckpoint` is the next
 * checkpoint (present only when the scan produced a valid, bounded one), `modelScanInputRevision`
 * echoes the checkpoint revision this scan STARTED from (null for an initial scan) so main can prove
 * the result belongs to the request it issued, and `scanCoverage` is the honest per-facet status.
 */
function scanFields(scan) {
  // The request token is a null-or-positive-safe-INTEGER. It is passed through unchanged: a string
  // revision would be a DIFFERENT value for the same request, and main compares it exactly.
  const fields = { modelScanInputRevision: scan.inputRevision == null ? null : scan.inputRevision };
  if (scan.checkpoint) fields.modelScanCheckpoint = scan.checkpoint;
  if (scan.coverage) fields.scanCoverage = scan.coverage;
  if (Array.isArray(scan.diagnostics) && scan.diagnostics.length) fields.diagnostics = scan.diagnostics;
  if (scan.nativeSettingsAcknowledged) fields.nativeSettingsAcknowledged = true;
  // The scanner's own health verdict is reported verbatim. It is the ONE place that knows about gaps
  // in both lanes, an unfinished window and a refused frame, so the result must not recompute a rosier
  // answer from `coverage` alone.
  if (scan.partial === true) fields.scanPartial = true;
  return fields;
}

function scanReadError(item, scan) {
  const first = Array.isArray(scan.diagnostics) ? scan.diagnostics[0] : null;
  return { ...(first || {}), sourceRevision: null };
}

function collectClaude(item, env, options) {
  const sessionId = item.owner.providerSessionId;
  const projectsRoot = configuredPathWithin(env, options.homeDir, 'claude');
  if (!projectsRoot) return identityResult(item, 'root_unavailable');
  const source = jsonlSource(item.claudeJsonlPath || '', projectsRoot, `${sessionId}.jsonl`);
  if (!source.path) return identityResult(item, source.reason, source.error ? errorFields(source.error) : {});
  const readOptions = options.transcriptSourceOptions || {};
  const view = transcriptSource.statTranscriptSync(source.path, readOptions);
  if (!view.exists) return identityResult(item, 'transcript_missing');
  const scan = scanNativeModelEvidence({
    owner: item.owner, agentType: 'claude', file: source.path, rootKey: source.root,
    checkpoint: item.modelScanCheckpoint, transcriptSourceOptions: readOptions,
  });
  if (!scan.coverage) return identityResult(item, 'read_error', scanReadError(item, scan));
  return { id: item.id, owner: item.owner, observations: scan.observations,
    reason: scan.observations.length ? null : scan.partial ? 'partial_read' : 'unknown',
    sourceRevision: scan.sourceRevision, ...scanFields(scan), ...(scan.partial ? { partial: true } : {}) };
}

function readBoundedFile(file, maxBytes) {
  const fd = fs.openSync(file, 'r');
  try {
    const before = fs.fstatSync(fd);
    if (!before.isFile()) return { stat: before, buffer: null };
    if (before.size > maxBytes) return { stat: before, buffer: null, tooLarge: true };
    const buffer = Buffer.alloc(maxBytes + 1);
    let offset = 0;
    while (offset < buffer.length) {
      const count = fs.readSync(fd, buffer, offset, buffer.length - offset, offset);
      if (count === 0) break;
      offset += count;
    }
    const after = fs.fstatSync(fd);
    if (offset > maxBytes || after.size > maxBytes) return { stat: after, buffer: null, tooLarge: true };
    return { stat: after, buffer: buffer.subarray(0, offset) };
  } finally {
    fs.closeSync(fd);
  }
}

function collectGemini(item, env, options) {
  const root = configuredPathWithin(env, options.homeDir, 'gemini');
  if (!root) return identityResult(item, 'root_unavailable');
  const file = path.resolve(item.geminiTranscriptPath || '');
  let realRoot; let realFile;
  try { realRoot = fs.realpathSync(root); } catch (error) { return identityResult(item, 'root_unavailable', errorFields(error)); }
  try { realFile = fs.realpathSync(file); } catch (error) { return identityResult(item, 'transcript_missing', errorFields(error)); }
  if ((!contained(path.resolve(root), file) && !contained(realRoot, file)) || !contained(realRoot, realFile)) return identityResult(item, 'path_unbound');
  let boundedFile;
  try { boundedFile = readBoundedFile(realFile, GEMINI_MAX_BYTES); } catch (error) { return identityResult(item, 'transcript_missing', errorFields(error)); }
  if (!boundedFile.stat.isFile()) return identityResult(item, 'transcript_missing');
  if (boundedFile.tooLarge) return identityResult(item, 'read_bound_exceeded', { error: 'Gemini transcript exceeds the 8 MiB read limit', errorCode: 'READ_BOUND' });
  let conversation;
  try {
    const text = boundedFile.buffer.toString('utf8');
    if (!text.trimStart().startsWith('{')) return identityResult(item, 'unsupported_format');
    conversation = JSON.parse(text);
  } catch (error) { return identityResult(item, 'invalid_transcript', errorFields(error, 'INVALID_TRANSCRIPT')); }
  if (!conversation || conversation.sessionId !== item.owner.providerSessionId || (conversation.kind != null && conversation.kind !== 'main')) {
    return identityResult(item, 'session_mismatch');
  }
  const observations = geminiModelObservations(item.owner, conversation);
  return { id: item.id, owner: item.owner, observations, reason: observations.length ? null : 'unknown',
    sourceRevision: digest([boundedFile.stat.size, boundedFile.stat.mtimeMs, boundedFile.stat.ino, conversation.sessionId, observations.map((fact) => fact.sourceRevision)]) };
}

function threadRow(db, columns, threadId) {
  const available = sqliteColumns(db, 'threads', columns);
  if (!available.has('id')) throw Object.assign(new Error('missing threads.id'), { code: 'SCHEMA' });
  const wanted = ['id', 'model', 'model_provider', 'reasoning_effort', 'updated_at_ms', 'updated_at', 'name', 'title', 'rollout_path'];
  return selectColumns(db, 'threads', available, wanted, 'id', threadId);
}
function expectedRolloutName(name, ids) {
  if (!name.endsWith('.jsonl') && !name.endsWith('.jsonl.zst')) return false;
  const stem = name.replace(/\.jsonl(?:\.zst)?$/, '');
  return ids.some((id) => stem === id || stem.endsWith(`-${id}`));
}
function listExactRollouts(root, ids) {
  const found = []; let seen = 0;
  const walk = (directory, depth) => {
    if (depth > 3 || seen > 8000) return;
    let entries;
    try { entries = fs.readdirSync(directory, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      seen += 1;
      if (seen > 8000) return;
      const full = path.join(directory, entry.name);
      if (entry.isFile() && expectedRolloutName(entry.name, ids)) found.push(full);
      else if (entry.isDirectory() && depth < 3 && /^(\d{4}|\d{2})$/.test(entry.name)) walk(full, depth + 1);
    }
  };
  walk(root, 0);
  return found.sort();
}
function findCodexRollout(stateRow, env, ids, options) {
  const rootLexical = path.resolve(codexSessions(env));
  let root;
  try { root = fs.realpathSync(rootLexical); } catch { return { path: null, reason: 'rollout_missing' }; }
  const candidate = stateRow?.rollout_path ? path.resolve(stateRow.rollout_path) : null;
  const candidates = candidate ? [candidate] : listExactRollouts(rootLexical, ids);
  for (const requested of candidates) {
    const logical = requested.endsWith('.zst') ? requested.slice(0, -4) : requested;
    const physical = requested.endsWith('.zst') ? requested
      : fs.existsSync(requested) ? requested
        : fs.existsSync(`${requested}.zst`) ? `${requested}.zst` : requested;
    if (!expectedRolloutName(path.basename(logical), ids) || !expectedRolloutName(path.basename(physical), ids)) continue;
    let real;
    try { real = fs.realpathSync(physical); } catch { continue; }
    // A database may store the equivalent /var path while the configured root
    // canonicalizes through /private (or through a second symlink). The final
    // realpath fence is authoritative and still rejects file symlinks outside it.
    if (!contained(root, real) || !expectedRolloutName(path.basename(real), ids)) continue;
    const view = transcriptSource.statTranscriptSync(logical, options.transcriptSourceOptions || {});
    if (view.exists) return { path: logical, physicalPath: real, root, view };
  }
  return { path: null, root, reason: 'rollout_missing' };
}
function sanitizeTurn(turn) {
  if (!turn) return null;
  const out = {};
  for (const key of TURN_FIELDS) {
    const value = turn[key];
    if (typeof value === 'string') out[key] = safeText(value, 256) || null;
    else if (typeof value === 'number' && Number.isFinite(value)) out[key] = value;
    else if (key === 'sandbox' && value && typeof value === 'object') {
      out[key] = { type: safeText(value.type, 128), networkAccess: value.networkAccess === true,
        writableRoots: Array.isArray(value.writableRoots) ? value.writableRoots.slice(0, 16).map((v) => safeText(v, 256)).filter(Boolean) : [] };
    } else if (key === 'allowedDomains' && Array.isArray(value)) out[key] = value.slice(0, 32).map((v) => safeText(v, 256)).filter(Boolean);
    else if (value == null) out[key] = null;
  }
  return out;
}
/*
 * The scanner reports header problems in its own vocabulary; the read-pool result has carried the
 * `codexRolloutDiagnostic` reasons since long before this change, so the scanner's header codes are
 * mapped back onto them (and filtered out of the passthrough list) rather than surfacing a second,
 * differently-named diagnostic for the same condition.
 */
const SCAN_HEADER_REASONS = {
  SCAN_HEADER_FOREIGN: 'rollout_session_mismatch',
  SCAN_HEADER_INVALID: 'rollout_header_invalid',
  SCAN_HEADER_BOUND: 'rollout_header_bound_exceeded',
};

function codexHeaderReason(scan) {
  if (scan && typeof scan.headerRejected === 'string') return scan.headerRejected;
  const entries = scan && Array.isArray(scan.diagnostics) ? scan.diagnostics : [];
  for (const entry of entries) {
    const reason = SCAN_HEADER_REASONS[entry?.code];
    if (reason) return reason;
  }
  return null;
}

function collectCodex(item, env, options, getDb) {
  const threadId = safeText(item.codexThreadId) || item.owner.providerSessionId;
  const canonical = item.owner.providerSessionId;
  const ids = Array.from(new Set([canonical, threadId]));
  const dbPath = codexStatePath(env);
  const handle = getDb(dbPath);
  let stateRow = null; let dbRevision = statSignature(dbPath); let dbError = handle.error;
  if (handle.db) {
    try {
      stateRow = threadRow(handle.db, handle.columns, threadId);
      dbRevision = digest([dbRevision, stateRow]);
    } catch (error) { dbError = sqliteError(error); }
  }
  const found = findCodexRollout(stateRow, env, ids, options);
  // The bounded reverse scan OWNS the rollout read, including the 1 MiB header probe, so the
  // header is read (and budgeted) exactly once instead of once here and once at the tail.
  let scan = null; let rolloutReason = found.reason;
  if (found.path) {
    try {
      scan = scanNativeModelEvidence({
        owner: item.owner, agentType: 'codex', file: found.path, rootKey: found.root, resumeId: threadId,
        checkpoint: item.modelScanCheckpoint, wantTurnContext: item.wantTurnContext === true,
        transcriptSourceOptions: options.transcriptSourceOptions || {},
      });
      if (!scan.coverage) rolloutReason = 'rollout_read_error';
    } catch (error) { rolloutReason = 'rollout_read_error'; }
  }
  const headerReason = codexHeaderReason(scan);
  if (headerReason) rolloutReason = headerReason;
  const observations = scan ? scan.observations.slice() : [];
  // Criterion 12: native-settings presence ACCUMULATES across pages, so a later page whose own bytes
  // no longer hold the settings event cannot reintroduce the fallback candidate underneath it.
  const hasNativeSettings = scan ? scan.nativeSettingsAcknowledged === true
    : observations.some((fact) => fact.source === 'codex:thread-settings');
  if (!hasNativeSettings && stateRow?.model && safeText(String(stateRow.model))) {
    const observedAtMs = Number.isFinite(Number(stateRow.updated_at_ms)) && Number(stateRow.updated_at_ms) >= 0
      ? Number(stateRow.updated_at_ms) : Number.isFinite(Number(stateRow.updated_at)) && Number(stateRow.updated_at) >= 0 ? Number(stateRow.updated_at) * 1000 : 0;
    const model = safeText(String(stateRow.model));
    for (const kind of ['selection', 'resolved']) observations.push({
      ctmSessionId: item.owner.ctmSessionId, agentType: 'codex', providerSessionId: item.owner.providerSessionId,
      processGeneration: item.owner.processGeneration, kind, value: model, providerId: safeText(String(stateRow.model_provider || '')),
      selectionKind: 'concrete', effort: safeText(String(stateRow.reasoning_effort || '')), source: 'codex:state-db',
      observedAtMs, sourceRevision: digest([stateRow.id, model, safeText(String(stateRow.model_provider || '')),
        safeText(String(stateRow.reasoning_effort || '')), observedAtMs]), outcome: null,
    });
  }
  for (const fact of observations) {
    if (!fact.providerId && stateRow?.model_provider) fact.providerId = safeText(String(stateRow.model_provider));
  }
  const diagnostics = (scan && Array.isArray(scan.diagnostics) ? scan.diagnostics : [])
    .filter((entry) => !SCAN_HEADER_REASONS[entry?.code]);
  const rolloutDiagnostic = codexRolloutDiagnostic(rolloutReason, null);
  if (rolloutDiagnostic) diagnostics.push(rolloutDiagnostic);
  if (dbError) diagnostics.push({ source: 'codex:state-db', ...errorFields(dbError) });
  /*
   * Acknowledged progress means a
   * zero-fact page is a SAFE partial. Requiring `observations.length > 0` here lost the scanner's own
   * partial status at the collector boundary, so a valid checkpoint-bearing page with no model facts was
   * reported as a hard `database_error`/`unknown` and the runtime refused it before queueing -- the same
   * source span was then retried forever while older evidence stayed unreachable.
   */
  const progressed = !!(scan && scan.checkpoint && typeof scan.checkpoint === 'object'
    && scan.checkpoint.schemaVersion === 1 && Number.isSafeInteger(scan.checkpoint.revision));
  /*
   * A page is PARTIAL only when the read is ACTUALLY incomplete -- i.e. there is safe
   * progress or a returned fact AND the scanner (or a bounded diagnostic) says so. The previous
   * `progressed || (...)` form made EVERY valid-checkpoint page partial forever, so healthy COMPLETE scans
   * were reported as partial and permanently deferred. A truly complete valid scan with no diagnostics stays
   * partial:false, and a hard failure without a valid checkpoint is still refused below.
   */
  const partial = (progressed || observations.length > 0)
    && (diagnostics.length > 0 || (!!scan && scan.partial === true));
  const result = { id: item.id, owner: item.owner, observations, reason: partial ? 'partial_read'
      : observations.length ? null : dbError ? 'database_error' : rolloutReason || 'unknown',
    sourceRevision: scan ? scan.sourceRevision
      : digest([dbRevision, statSignature(found.path || ''), stateRow && [stateRow.id, stateRow.model, stateRow.model_provider, stateRow.updated_at_ms]]),
    ...(scan ? scanFields(scan) : {}) };
  if (diagnostics.length) result.diagnostics = diagnostics;
  if (partial) result.partial = true;
  if (!observations.length && diagnostics.length && !progressed) {
    result.errorCode = diagnostics[0].code || diagnostics[0].errorCode;
    result.error = diagnostics[0].message || diagnostics[0].error;
  }
  if (item.wantCodexTitle === true && stateRow) result.codexTitle = safeText(String(stateRow.name || stateRow.title || ''), 80) || null;
  const turnContext = scan ? sanitizeTurn(scan.turnContext) : null;
  if (turnContext) result.modelEffort = turnContext.effort || '';
  if (item.wantTurnContext === true && turnContext) result.turnContext = turnContext;
  return result;
}
function collectOpencode(item, env, options, getDb) {
  const explicitProviderRoot = item.providerEnv?.OPENCODE_DATA_DIR || item.providerEnv?.XDG_DATA_HOME ||
    options.providerEnv?.OPENCODE_DATA_DIR || options.providerEnv?.XDG_DATA_HOME;
  const diagnosticPath = explicitProviderRoot ? '' : strFlag('CTM_OPENCODE_DB_PATH', '');
  const dbPath = env.OPENCODE_DB_PATH || diagnosticPath || OPENCODE_DB_PATH(undefined, env);
  const handle = getDb(dbPath);
  if (!handle.db) return identityResult(item, 'database_error', { ...errorFields(handle.error), sourceRevision: statSignature(dbPath) });
  try {
    /*
     * 2.2.x keeps sessions in `session_v2`/`session_message` in the same db file
     * and drops `session`/`message`. Detect the 2.x schema first; the 1.x branch below is unchanged.
     */
    const v2Cols = sqliteColumns(handle.db, 'session_v2', handle.columns);
    // A db holding both schemas (a 1.x install sharing the file) falls through to 1.x when the id is not a 2.x session.
    if (v2Cols.has('id') && v2Cols.has('model') && v2Cols.has('time_updated')) {
      const v2 = collectOpencodeV2(item, handle, dbPath);
      if (v2.reason !== 'session_missing' || !sqliteColumns(handle.db, 'session', handle.columns).has('id')) return v2;
    }
    const sessionCols = sqliteColumns(handle.db, 'session', handle.columns);
    const session = selectColumns(handle.db, 'session', sessionCols, ['id', 'parent_id', 'model', 'time_created', 'time_updated'], 'id', item.owner.providerSessionId);
    if (!session) return identityResult(item, 'session_missing', { sourceRevision: statSignature(dbPath) });
    if (session.parent_id) return identityResult(item, 'child_session', { sourceRevision: digest([statSignature(dbPath), session.id, session.parent_id]) });
    const messageCols = sqliteColumns(handle.db, 'message', handle.columns);
    if (!messageCols.has('session_id') || !messageCols.has('data') || !messageCols.has('time_created')) throw Object.assign(new Error('missing message columns'), { code: 'SCHEMA' });
    const selected = ['id', 'session_id', 'data', 'time_created'].filter((name) => messageCols.has(name));
    const orderId = messageCols.has('id') ? ', "id" DESC' : '';
    const rows = handle.db.prepare(`SELECT ${selected.map((name) => `"${name}"`).join(', ')} FROM "message" WHERE "session_id" = ? ORDER BY "time_created" DESC${orderId} LIMIT 128`).all(item.owner.providerSessionId).reverse();
    const assistantRows = rows.map((row) => ({ id: row.id, session_id: row.session_id, data: row.data }));
    const observations = opencodeModelObservations(item.owner, { sessionRow: session, assistantRows });
    const revision = digest([statSignature(dbPath), session, rows.map((row) => [row.id, row.time_created, row.data])]);
    for (const fact of observations) if (fact.source === 'opencode:session-store') {
      fact.sourceRevision = digest([session.id, fact.value, fact.providerId, fact.effort, session.time_updated]);
    }
    return { id: item.id, owner: item.owner, observations, reason: observations.length ? null : 'unknown', sourceRevision: revision };
  } catch (error) {
    const normalized = sqliteError(error);
    return identityResult(item, 'database_error', { ...errorFields(normalized), sourceRevision: statSignature(dbPath) });
  }
}

/*
 * Map a 2.x `session_message` assistant row onto the 1.x `message.data` shape the unchanged
 * `opencodeModelObservations` adapter already decodes. A `finish:"error"` (or a present `error`) row
 * is mapped to have `data.error` so the adapter refuses it -- no `completed-turn` fact. Unparseable
 * `data` yields null and the caller drops the row.
 */
function v2AssistantRow(row) {
  if (!row || typeof row.data !== 'string') return null;
  let parsed;
  try { parsed = JSON.parse(row.data); } catch { return null; }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const data = { role: 'assistant', modelID: parsed.model?.id, providerID: parsed.model?.providerID, time: parsed.time };
  if (parsed.error || parsed.finish === 'error') data.error = parsed.error || { type: 'finish_error' };
  return { id: row.id, session_id: row.session_id, data: JSON.stringify(data) };
}
function collectOpencodeV2(item, handle, dbPath) {
  const sessionCols = sqliteColumns(handle.db, 'session_v2', handle.columns);
  // `time_created` too: the adapter stamps the session-store facts with it. 2.x bumps `time_updated` to
  // the last turn's completion, so a fact stamped with it ties the newest opencode:message turn and wins.
  const session = selectColumns(handle.db, 'session_v2', sessionCols, ['id', 'parent_id', 'model', 'time_created', 'time_updated'], 'id', item.owner.providerSessionId);
  if (!session) return identityResult(item, 'session_missing', { sourceRevision: statSignature(dbPath) });
  if (session.parent_id) return identityResult(item, 'child_session', { sourceRevision: digest([statSignature(dbPath), session.id, session.parent_id]) });
  const messageCols = sqliteColumns(handle.db, 'session_message', handle.columns);
  if (!messageCols.has('session_id') || !messageCols.has('data') || !messageCols.has('time_created')) throw Object.assign(new Error('missing session_message columns'), { code: 'SCHEMA' });
  const selected = ['id', 'session_id', 'type', 'data', 'time_created'].filter((name) => messageCols.has(name));
  const orderId = messageCols.has('id') ? ', "id" DESC' : '';
  const rows = handle.db.prepare(`SELECT ${selected.map((name) => `"${name}"`).join(', ')} FROM "session_message" WHERE "session_id" = ? AND "type" = 'assistant' ORDER BY "time_created" DESC${orderId} LIMIT 128`).all(item.owner.providerSessionId).reverse();
  const assistantRows = rows.map((row) => v2AssistantRow(row)).filter(Boolean);
  const observations = opencodeModelObservations(item.owner, { sessionRow: session, assistantRows });
  const revision = digest([statSignature(dbPath), session, rows.map((row) => [row.id, row.time_created, row.data])]);
  for (const fact of observations) if (fact.source === 'opencode:session-store') {
    fact.sourceRevision = digest([session.id, fact.value, fact.providerId, fact.effort, session.time_updated]);
  }
  return { id: item.id, owner: item.owner, observations, reason: observations.length ? null : 'unknown', sourceRevision: revision };
}

module.exports = { collectNativeModelObservations, MAX_ITEMS, TAIL_BYTES, GEMINI_MAX_BYTES };
