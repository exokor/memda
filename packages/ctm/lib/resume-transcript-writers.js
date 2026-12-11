'use strict';

// Vendor transcript writers for "resume from the CTM store".
// The Claude writer turns the resume context builder's message list into a NEW Claude Code
// transcript with a caller-chosen random id. The record shape is shared with
// claude-desktop-sessions.materializeForkTranscript through buildClaudeTranscriptLines so there is
// exactly one definition of a synthesized Claude record.

const crypto = require('node:crypto');
const fsp = require('node:fs/promises');
const { constants: { COPYFILE_EXCL } } = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');

const resumeCwd = require('./resume-cwd');
const transcriptSource = require('./transcript-source');
const { manifestBlocksBakCopy } = transcriptSource;

const MAX_SEED_BYTES = 4 * (1 << 20);
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function _coded(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

// Pure. `cwd` must already be canonicalized by the caller. Returns one JSON string per record,
// chained by parentUuid, in the exact shape Claude Code writes for a text-only turn.
function buildClaudeTranscriptLines(messages, opts = {}) {
  const nextUuid = typeof opts.uuidFn === 'function' ? opts.uuidFn : () => crypto.randomUUID();
  const fallbackTs = opts.now || new Date().toISOString();
  let parentUuid = null;
  return (Array.isArray(messages) ? messages : []).map((msg, index) => {
    const uuid = nextUuid();
    const role = msg.role === 'assistant' ? 'assistant' : 'user';
    const text = String(msg.text || '');
    const line = {
      parentUuid,
      isSidechain: false,
      userType: 'external',
      cwd: opts.cwd,
      sessionId: opts.sessionId,
      version: opts.version || '',
      gitBranch: opts.gitBranch || '',
      type: role,
      message: {
        role,
        content: role === 'assistant' ? [{ type: 'text', text }] : text,
      },
      uuid,
      timestamp: msg.timestamp || fallbackTs,
    };
    if (index === 0 && opts.desktopUuid) line._ctmForkedFromDesktop = opts.desktopUuid;
    parentUuid = uuid;
    return JSON.stringify(line);
  });
}

// plan: { messages: [{ role, text, timestamp }] } (the builder's output, preface already merged).
// opts: { cwd, version, gitBranch, sessionId, claudeConfigDir?, homeDir?, desktopUuid?, uuidFn?, now?, maxSeedBytes? }
async function writeClaudeTranscript(plan, opts = {}) {
  const sessionId = String(opts.sessionId || '');
  if (!UUID_RE.test(sessionId)) throw _coded('invalid_session_id', 'resume-writer: sessionId must be a uuid');
  if (!opts.cwd) throw _coded('cwd_required', 'resume-writer: cwd is required');
  const messages = Array.isArray(plan && plan.messages) ? plan.messages : [];
  if (messages.length === 0) throw _coded('no_history', 'resume-writer: plan has no messages');

  const projectOpts = { homeDir: opts.homeDir, claudeConfigDir: opts.claudeConfigDir };
  const dir = resumeCwd.claudeProjectDirForCwd(opts.cwd, projectOpts);
  const jsonlPath = path.join(dir, `${sessionId}.jsonl`);
  const lines = buildClaudeTranscriptLines(messages, {
    cwd: resumeCwd.canonicalizeClaudeProjectPath(opts.cwd, projectOpts),
    sessionId,
    version: opts.version,
    gitBranch: opts.gitBranch,
    desktopUuid: opts.desktopUuid,
    uuidFn: opts.uuidFn,
    now: opts.now,
  });
  const bytes = Buffer.from(lines.join('\n') + '\n', 'utf8');
  const seedCap = Number(opts.maxSeedBytes) > 0 ? Number(opts.maxSeedBytes) : MAX_SEED_BYTES;
  if (bytes.length > seedCap) {
    throw _coded('seed_too_large', `resume-writer: ${bytes.length} bytes exceeds the ${seedCap} byte seed cap`);
  }

  await fsp.mkdir(dir, { recursive: true });
  const tmpPath = path.join(dir, `.${sessionId}.jsonl.tmp-${process.pid}-${crypto.randomBytes(4).toString('hex')}`);
  let handle = null;
  try {
    handle = await fsp.open(tmpPath, 'wx', 0o600);
    await handle.writeFile(bytes);
    await handle.sync();
    await handle.close();
    handle = null;
    // link() fails with EEXIST instead of replacing, so an existing target is refused atomically.
    try {
      await fsp.link(tmpPath, jsonlPath);
    } catch (error) {
      if (error && error.code === 'EEXIST') throw _coded('seed_target_exists', `resume-writer: transcript already exists at ${jsonlPath}`);
      throw error;
    }
  } finally {
    if (handle) await handle.close().catch(() => { /* expected: best-effort close while another error is propagating */ });
    await fsp.unlink(tmpPath).catch(() => { /* expected: temp file may already be gone; the real error is already propagating or the link succeeded */ });
  }

  return {
    jsonlPath,
    seedBytes: bytes.length,
    seedSha256: crypto.createHash('sha256').update(bytes).digest('hex'),
    lineCount: lines.length,
  };
}

// ---- Codex ----------------------------------------------------------------------

// UUID v7 (unix-ms prefix + random). Codex accepts v7 thread ids; v4 is not proven, so both the
// thread id and the turn ids use this generator.
function uuidV7(nowMs = Date.now()) {
  const b = crypto.randomBytes(16);
  b.writeUIntBE(Math.max(0, Math.floor(nowMs)) % 0x1000000000000, 0, 6);
  b[6] = (b[6] & 0x0f) | 0x70;
  b[8] = (b[8] & 0x3f) | 0x80;
  const h = b.toString('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

// Pure. Legacy-history rollout records in the shape a native Codex resume uses.
function buildCodexRolloutLines(messages, opts = {}) {
  const threadId = opts.threadId;
  const nextTurnId = typeof opts.turnIdFn === 'function' ? opts.turnIdFn : () => uuidV7();
  const fallbackTs = opts.now || new Date().toISOString();
  const tsOf = (m) => (m && m.timestamp) || fallbackTs;
  const list = Array.isArray(messages) ? messages : [];
  const out = [];
  const push = (timestamp, type, payload) => out.push(JSON.stringify({ timestamp, type, payload }));
  push(tsOf(list[0]), 'session_meta', {
    session_id: threadId, id: threadId, timestamp: tsOf(list[0]), cwd: opts.cwd, originator: 'codex_cli_rs',
    cli_version: opts.cliVersion || '', source: 'cli', thread_source: 'user', model_provider: 'openai', history_mode: 'legacy',
  });
  let turn = null;
  let last = '';
  let lastTs = tsOf(list[0]);
  const close = () => {
    if (turn) push(lastTs, 'event_msg', { type: 'task_complete', turn_id: turn, last_agent_message: last.slice(0, 2000) });
  };
  for (const msg of list) {
    const ts = tsOf(msg);
    const text = String(msg.text || '');
    lastTs = ts;
    if (msg.role === 'assistant') {
      if (!turn) continue; // an assistant message before any user message has no turn to belong to
      last = text;
      push(ts, 'event_msg', { type: 'agent_message', message: text, phase: 'final_answer' });
      push(ts, 'response_item', { type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] });
    } else {
      close();
      turn = nextTurnId();
      last = '';
      push(ts, 'event_msg', { type: 'task_started', turn_id: turn });
      push(ts, 'response_item', { type: 'message', role: 'user', content: [{ type: 'input_text', text }] });
      push(ts, 'event_msg', { type: 'user_message', message: text, images: [], local_images: [], text_elements: [] });
    }
  }
  close();
  return out;
}

// plan: { messages }. opts: { cwd, cliVersion, threadId (uuid), codexHome (required), now?, turnIdFn? }
async function writeCodexRollout(plan, opts = {}) {
  const threadId = String(opts.threadId || '');
  if (!UUID_RE.test(threadId)) throw _coded('invalid_thread_id', 'resume-writer: threadId must be a uuid');
  if (!opts.cwd) throw _coded('cwd_required', 'resume-writer: cwd is required');
  if (!opts.codexHome) throw _coded('codex_home_required', 'resume-writer: codexHome is required');
  const messages = Array.isArray(plan && plan.messages) ? plan.messages : [];
  if (messages.length === 0) throw _coded('no_history', 'resume-writer: plan has no messages');

  const first = new Date(messages[0].timestamp || opts.now || Date.now());
  const startedAt = Number.isNaN(first.getTime()) ? new Date() : first;
  const iso = startedAt.toISOString();
  const dir = path.join(opts.codexHome, 'sessions', String(startedAt.getUTCFullYear()),
    String(startedAt.getUTCMonth() + 1).padStart(2, '0'), String(startedAt.getUTCDate()).padStart(2, '0'));
  const rolloutPath = path.join(dir, `rollout-${iso.slice(0, 19).replace(/:/g, '-')}-${threadId}.jsonl`);
  const lines = buildCodexRolloutLines(messages, {
    threadId, cwd: opts.cwd, cliVersion: opts.cliVersion, now: opts.now, turnIdFn: opts.turnIdFn,
  });
  const bytes = Buffer.from(lines.join('\n') + '\n', 'utf8');
  if (bytes.length > MAX_SEED_BYTES) {
    throw _coded('seed_too_large', `resume-writer: ${bytes.length} bytes exceeds the ${MAX_SEED_BYTES} byte seed cap`);
  }

  await fsp.mkdir(dir, { recursive: true });
  const tmpPath = path.join(dir, `.${threadId}.jsonl.tmp-${process.pid}-${crypto.randomBytes(4).toString('hex')}`);
  let handle = null;
  try {
    handle = await fsp.open(tmpPath, 'wx', 0o600);
    await handle.writeFile(bytes);
    await handle.sync();
    await handle.close();
    handle = null;
    try {
      await fsp.link(tmpPath, rolloutPath);
    } catch (error) {
      if (error && error.code === 'EEXIST') throw _coded('seed_target_exists', `resume-writer: rollout already exists at ${rolloutPath}`);
      throw error;
    }
  } finally {
    if (handle) await handle.close().catch(() => { /* expected: best-effort close while another error is propagating */ });
    await fsp.unlink(tmpPath).catch(() => { /* expected: temp file may already be gone; the real error is already propagating or the link succeeded */ });
  }
  return {
    rolloutPath,
    seedBytes: bytes.length,
    seedSha256: crypto.createHash('sha256').update(bytes).digest('hex'),
    lineCount: lines.length,
  };
}

// Registers the synthesized rollout in Codex's own state database with one app-server
// `thread/read { threadId, includeTurns: false }` call.
// opts: { codexHome, timeoutMs = 20000, spawnFn = child_process.spawn, baseEnv = {} }
function registerCodexThread(threadId, opts = {}) {
  const id = String(threadId || '');
  if (!UUID_RE.test(id)) return Promise.reject(_coded('invalid_thread_id', 'register-codex-thread: threadId must be a uuid'));
  const timeoutMs = Number(opts.timeoutMs) > 0 ? Number(opts.timeoutMs) : 20000;
  const spawnFn = typeof opts.spawnFn === 'function' ? opts.spawnFn : spawn;
  const env = { ...(opts.baseEnv || {}) };
  delete env.CODEX_SQLITE_HOME;
  if (opts.codexHome) env.CODEX_HOME = opts.codexHome;
  return new Promise((resolve, reject) => {
    let child = null;
    let settled = false;
    let timer = null;
    let stderr = '';
    const finish = (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { if (child) child.kill(); } catch (killError) { void killError; /* expected: the child may already have exited */ }
      if (error) reject(error); else resolve();
    };
    try {
      child = spawnFn(opts.command || 'codex', ['app-server'], { env, stdio: ['pipe', 'pipe', 'pipe'] });
    } catch (error) {
      reject(error);
      return;
    }
    timer = setTimeout(() => finish(_coded('register_timeout', `register-codex-thread: no reply within ${timeoutMs} ms`)), timeoutMs);
    const send = (obj) => {
      try { child.stdin.write(JSON.stringify(obj) + '\n'); } catch (error) { finish(error); }
    };
    child.on('error', (error) => finish(error));
    child.on('exit', (code, signal) => finish(_coded('register_child_exit', `register-codex-thread: codex app-server exited (${code ?? signal}) ${stderr.slice(-300)}`)));
    if (child.stdin) child.stdin.on('error', (error) => finish(error));
    if (child.stderr) child.stderr.on('data', (d) => { stderr = (stderr + d).slice(-2000); });
    let buf = '';
    child.stdout.on('data', (d) => {
      buf += d.toString();
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 1);
        if (!line.trim()) continue;
        let msg;
        try { msg = JSON.parse(line); } catch (parseError) { void parseError; continue; /* expected: non-JSON log noise on stdout */ }
        if (msg.id === 1) {
          if (msg.error) return finish(_coded('register_rpc_error', `register-codex-thread: initialize failed: ${msg.error.message || ''}`));
          send({ method: 'initialized' });
          send({ id: 2, method: 'thread/read', params: { threadId: id, includeTurns: false } });
        } else if (msg.id === 2) {
          if (msg.error) return finish(_coded('register_rpc_error', `register-codex-thread: thread/read failed: ${msg.error.message || ''}`));
          const got = msg.result && msg.result.thread && msg.result.thread.id;
          if (String(got || '').toLowerCase() !== id.toLowerCase()) return finish(_coded('register_mismatch', 'register-codex-thread: thread/read returned a different thread'));
          return finish(null);
        }
      }
    });
    send({
      id: 1, method: 'initialize',
      params: { clientInfo: { name: 'ctm-resume', title: 'CTM', version: '1.0.0' }, capabilities: { experimentalApi: true } },
    });
  });
}

// Guarded physical mutation owner: worker preparation remains read-only.
const RESTORE_STAT_ERROR_CODES = new Set(['EACCES', 'EPERM', 'EIO', 'EMFILE', 'ENFILE', 'EINVAL', 'ELOOP']);
const RESTORE_APPLY_ERROR_CODES = new Set([...RESTORE_STAT_ERROR_CODES,
  'ENOENT', 'ENOTDIR', 'EEXIST', 'EXDEV', 'ENOSPC', 'EROFS', 'EBUSY',
  'SQLITE_BUSY', 'SQLITE_LOCKED', 'SQLITE_CANTOPEN']);

function _assertRestoreLive(assertLive, error) {
  assertLive();
  if (error && (error.name === 'AbortError' || error.code === 'ABORT_ERR'
    || error.code === 'CTM_READ_POOL_REQUEST_CANCELLED'
    || error.code === 'CTM_READ_POOL_REQUEST_EXPIRED')) throw error;
}

async function readRestoreFileFingerprint(filePath) {
  try {
    const stat = await fsp.stat(filePath);
    if (!stat.isFile()) return { state: 'nonfile' };
    return { state: 'file', dev: stat.dev, ino: stat.ino, size: stat.size, mtimeMs: stat.mtimeMs };
  } catch (error) {
    // Cancellation is never an availability observation.
    _assertRestoreLive(() => {}, error);
    if (error && (error.code === 'ENOENT' || error.code === 'ENOTDIR')) return { state: 'missing' };
    return { state: 'unavailable', errorCode: RESTORE_STAT_ERROR_CODES.has(error?.code) ? error.code : 'RESTORE_STAT_FAILED' };
  }
}

function sameRestoreFileFingerprint(a, b) {
  if (!a || !b || a.state !== b.state || a.state === 'unavailable') return false;
  if (a.state === 'missing' || a.state === 'nonfile') return true;
  return a.state === 'file' && ['dev', 'ino', 'size', 'mtimeMs'].every((key) => a[key] === b[key]);
}

function _restoreApplyRefusal(reason, stubPath = '', error = null) {
  return { restored: false, reason, ...(stubPath ? { stubPath } : {}),
    ...(error ? { errorCode: RESTORE_APPLY_ERROR_CODES.has(error.code) ? error.code : 'RESTORE_APPLY_FAILED' } : {}) };
}

function _restoreManifestRefusal(livePath, options, stubPath = '') {
  try {
    return manifestBlocksBakCopy(livePath, { db: options.db })
      ? _restoreApplyRefusal('manifest_owned', stubPath) : null;
  } catch (error) {
    return _restoreApplyRefusal('unavailable', stubPath, error);
  }
}

function _validRestoreFileFingerprint(fingerprint) {
  return fingerprint?.state === 'file'
    && ['dev', 'ino', 'size', 'mtimeMs'].every((key) => Number.isFinite(fingerprint[key]));
}

async function applyClaudeRestoreBakDecision(decision, options = {}) {
  if (decision?.eligible !== true) {
    return _restoreApplyRefusal(typeof decision?.reason === 'string' && decision.reason ? decision.reason : 'invalid_candidate');
  }
  const livePath = typeof decision.livePath === 'string' ? decision.livePath.trim() : '';
  const bakPath = typeof decision.bakPath === 'string' ? decision.bakPath.trim() : '';
  if (!livePath || !bakPath || path.resolve(livePath) === path.resolve(bakPath)
    || (decision.live?.state !== 'missing' && !_validRestoreFileFingerprint(decision.live))
    || !_validRestoreFileFingerprint(decision.bak)) return _restoreApplyRefusal('invalid_candidate');
  let manifestRefusal = _restoreManifestRefusal(livePath, options);
  if (manifestRefusal) return manifestRefusal;
  try {
    const live = await readRestoreFileFingerprint(livePath);
    const bak = await readRestoreFileFingerprint(bakPath);
    if (live.state === 'unavailable' || bak.state === 'unavailable') return _restoreApplyRefusal('unavailable');
    if (!sameRestoreFileFingerprint(live, decision.live) || !sameRestoreFileFingerprint(bak, decision.bak)) {
      return _restoreApplyRefusal('changed');
    }
  } catch (error) {
    return _restoreApplyRefusal('unavailable', '', error);
  }
  // This second guard follows the awaited observations and precedes the first mutation.
  manifestRefusal = _restoreManifestRefusal(livePath, options);
  if (manifestRefusal) return manifestRefusal;
  let stubPath = '';
  if (decision.live.state === 'file') {
    const stamp = typeof options.now === 'number' ? options.now : Date.now();
    const candidateStubPath = `${livePath}.stub-${stamp}-${crypto.randomUUID()}`;
    try {
      await fsp.rename(livePath, candidateStubPath);
      stubPath = candidateStubPath;
    } catch (error) {
      return _restoreApplyRefusal('rename_failed', '', error);
    }
  }
  try {
    const bak = await readRestoreFileFingerprint(bakPath);
    if (bak.state === 'unavailable') return _restoreApplyRefusal('unavailable', stubPath);
    if (!sameRestoreFileFingerprint(bak, decision.bak)) return _restoreApplyRefusal('changed', stubPath);
  } catch (error) {
    return _restoreApplyRefusal('unavailable', stubPath, error);
  }
  manifestRefusal = _restoreManifestRefusal(livePath, options, stubPath);
  if (manifestRefusal) return manifestRefusal;
  try {
    await fsp.copyFile(bakPath, livePath, COPYFILE_EXCL);
  } catch (error) {
    // The preserved stub remains recoverable. Never roll it back over a new destination.
    return _restoreApplyRefusal('copy_failed', stubPath, error);
  }
  return { restored: true, reason: stubPath ? 'replaced_stub' : 'restored_missing', ...(stubPath ? { stubPath } : {}) };
}

async function applyTranscriptTruncatePlan(plan, { db } = {}) {
  const sourceOptions = { db, learnSiblingLength: false };
  const changed = () => Object.assign(new Error('Session JSONL changed while preparing truncation'), { code: 'source_changed', statusCode: 409 });
  const matches = (st) => plan.fence.state === 'plain' && st && st.dev === plan.fence.dev && st.ino === plan.fence.ino
    && st.size === plan.fence.size && st.mtimeMs === plan.fence.mtimeMs;
  async function guard() {
    try {
      const source = await transcriptSource.requirePlainForWrite(plan.filePath, sourceOptions);
      // Physical plain precedence in the resolver does not authorize writing a newly manifest-owned
      // source. This authoritative point lookup runs at both mutation checkpoints.
      if (transcriptSource.manifestBlocksBakCopy(plan.filePath, sourceOptions)) {
        throw Object.assign(new Error('Restore the transcript before modifying it'), { code: 'restore_first' });
      }
      if (source.state !== 'plain' || !matches(source)) throw changed();
    } catch (e) {
      if (e.code === 'restore_first') e.statusCode = 409;
      throw e;
    }
  }
  await guard();
  let handle;
  try { handle = await fsp.open(plan.filePath, 'r+'); }
  catch (e) { if (e.code === 'ENOENT' || e.code === 'ENOTDIR') throw changed(); throw e; }
  try {
    const first = await handle.stat();
    if (!first.isFile() || !matches(first) || plan.prefixEnd > first.size) throw changed();
    const backupPath = `${plan.filePath}.truncate-backup.${Date.now()}`;
    try { await fsp.copyFile(plan.filePath, backupPath, COPYFILE_EXCL); }
    catch (e) { if (e.code === 'ENOENT' || e.code === 'ENOTDIR') throw changed(); throw e; }
    const after = await handle.stat();
    let current;
    try { current = await fsp.stat(plan.filePath); }
    catch (e) { if (e.code === 'ENOENT' || e.code === 'ENOTDIR') throw changed(); throw e; }
    if (!matches(after) || !matches(current)) throw changed();
    await guard();
    await handle.truncate(plan.prefixEnd);
    const { bytesWritten } = await handle.write(Buffer.from('\n'), 0, 1, plan.prefixEnd);
    if (bytesWritten !== 1) throw new Error('Truncated transcript newline write was incomplete');
    return { backupPath };
  } finally {
    await handle.close();
  }
}

module.exports = {
  readRestoreFileFingerprint, sameRestoreFileFingerprint, applyClaudeRestoreBakDecision, applyTranscriptTruncatePlan,
  writeClaudeTranscript, buildClaudeTranscriptLines, MAX_SEED_BYTES,
  writeCodexRollout, buildCodexRolloutLines, registerCodexThread, uuidV7,
};
