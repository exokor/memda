'use strict';

// Talks to a short-lived `codex app-server` child on stdio for the lead-model switch: writes
// Codex's own default model (`model` in ~/.codex/config.toml) and lists the models the Codex CLI
// itself offers (`model/list`, the Lead tab's rows). The write is used by the lead-model switch:
// When the user picks "Use and make default" on a
// Codex lead: Codex owns that default, so the write goes through Codex's own config RPC
// (`config/value/write`) instead of CTM editing the TOML.
//
// The newline-delimited-JSON framing below is a deliberate copy of the ~20 lines in
// lib/codex-thread-name.js `_defaultTransport` (itself a copy of spawnCodexTransport), NOT a
// require of lib/codex-app-server-client.js: that module documents itself as UNWIRED (no
// non-test requirer; tests/codex-readiness-flag.test.js enforces it) and this adapter must not
// become one. The child is killed on every path (success, rpc error, timeout, spawn error).
//
// Never throws: writeCodexDefaultModel gives { state: 'written'|'failed', reason, error, filePath };
// listCodexModels gives { state: 'listed'|'failed', reason, error, models }.

const { spawn } = require('child_process');
const { codexHome } = require('./codex-paths');

const DEFAULT_TIMEOUT_MS = 8000;
const STDERR_TAIL_MAX = 2048;

let pkgVersion = '0.0.0';
try {
  pkgVersion = require('../package.json').version || pkgVersion;
} catch (error) {
  // expected: package.json is always present in this project; fall back to a stub version otherwise
  void error;
}

// { write(str), onLine(cb), close() } over a spawned `codex app-server` (stdio, embedded).
function _defaultTransport({ spawnFn = spawn, env } = {}) {
  const child = spawnFn('codex', ['app-server'], { stdio: ['pipe', 'pipe', 'pipe'], env });
  let buf = '';
  let lineCb = null;
  let spawnError = null;
  let stderrTail = '';
  child.on('error', (err) => { spawnError = err; if (lineCb) lineCb(null, err); });
  if (child.stdout) {
    child.stdout.on('data', (d) => {
      buf += d.toString();
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i); buf = buf.slice(i + 1);
        if (line.trim() && lineCb) lineCb(line);
      }
    });
  }
  if (child.stderr) {
    child.stderr.on('data', (d) => { stderrTail = (stderrTail + d.toString()).slice(-STDERR_TAIL_MAX); });
  }
  return {
    write: (s) => { try { child.stdin.write(s + '\n'); } catch (error) { void error; /* expected: child may already be closed */ } },
    onLine: (cb) => { lineCb = cb; },
    close: () => { try { child.kill(); } catch (error) { void error; /* expected: child may already be dead */ } },
    get spawnError() { return spawnError; },
    get stderrTail() { return stderrTail; },
  };
}

// initialize (request) -> initialized (notification) -> `method` (request).
// Resolves { ok:true, result } | { ok:false, message, timedOut?, spawnErrorCode? }; closes the
// transport before resolving on every path.
function _drive({ transport, method = 'config/value/write', params, timeoutMs }) {
  return new Promise((resolve) => {
    let settled = false;
    let timer = null;
    const finish = (outcome) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve(outcome);
    };
    timer = setTimeout(() => finish({ ok: false, timedOut: true, message: `timed out after ${timeoutMs}ms` }), timeoutMs);

    const initializeId = 1;
    const writeId = 2;
    transport.onLine((line, spawnErr) => {
      if (spawnErr) {
        finish({ ok: false, spawnErrorCode: spawnErr.code || '', message: spawnErr.message || String(spawnErr) });
        return;
      }
      let msg;
      try {
        msg = JSON.parse(line);
      } catch (error) {
        // expected: non-JSON-RPC output on the wire is a protocol failure, not a crash
        void error;
        finish({ ok: false, message: `non-JSON-RPC line: ${line}` });
        return;
      }
      if (msg.id === initializeId) {
        if (msg.error) { finish({ ok: false, message: msg.error.message || 'initialize failed' }); return; }
        transport.write(JSON.stringify({ method: 'initialized', params: {} }));
        transport.write(JSON.stringify({ id: writeId, method, params }));
        return;
      }
      if (msg.id === writeId) {
        if (msg.error) { finish({ ok: false, message: msg.error.message || `${method} failed` }); return; }
        finish({ ok: true, result: msg.result });
      }
    });

    if (transport.spawnError) {
      finish({ ok: false, spawnErrorCode: transport.spawnError.code || '', message: transport.spawnError.message });
      return;
    }
    transport.write(JSON.stringify({
      id: initializeId,
      method: 'initialize',
      params: { clientInfo: { name: 'ctm', title: null, version: pkgVersion }, capabilities: {} },
    }));
  }).finally(() => {
    transport.close();
  });
}

function _failureReason(outcome) {
  if (outcome.timedOut) return 'timeout';
  if (outcome.spawnErrorCode === 'ENOENT') return 'binary_absent';
  return 'rpc_error';
}

// One request on a fresh child. Resolves { ok:true, result } or { ok:false, reason, error }; never throws.
async function _request({ method, params, timeoutMs, spawnFn, transport }) {
  try {
    // Constructed inside the try: a synchronous throw from spawnFn must become a `failed`
    // outcome like every other transport failure, never a rejection out of this adapter.
    const env = { ...process.env, CODEX_HOME: codexHome() };
    const activeTransport = transport || _defaultTransport({ spawnFn, env });
    const outcome = await _drive({ transport: activeTransport, method, params, timeoutMs });
    if (outcome.ok) return { ok: true, result: outcome.result };
    const stderr = activeTransport.stderrTail ? ` | stderr: ${activeTransport.stderrTail}` : '';
    return { ok: false, reason: _failureReason(outcome), error: `${outcome.message || `codex app-server ${method} failed`}${stderr}` };
  } catch (error) {
    // expected: any unexpected throw from the transport plumbing is a failure outcome, never a throw
    return { ok: false, reason: 'transport_error', error: error.message || String(error) };
  }
}

async function writeCodexDefaultModel({ model, timeoutMs = DEFAULT_TIMEOUT_MS, spawnFn, transport } = {}) {
  const value = typeof model === 'string' ? model.trim() : '';
  if (!value) return { state: 'failed', reason: 'model_required', error: 'model is required', filePath: '' };
  const outcome = await _request({
    method: 'config/value/write',
    params: { keyPath: 'model', value, mergeStrategy: 'replace' },
    timeoutMs, spawnFn, transport,
  });
  if (outcome.ok) return { state: 'written', reason: '', error: '', filePath: String(outcome.result?.filePath || '') };
  return { state: 'failed', reason: outcome.reason, error: outcome.error, filePath: '' };
}

// Same write for the Codex default reasoning effort (`model_reasoning_effort`), used by "Use and
// make default" when the request carries an effort.
async function writeCodexDefaultEffort({ effort, timeoutMs = DEFAULT_TIMEOUT_MS, spawnFn, transport } = {}) {
  const value = typeof effort === 'string' ? effort.trim() : '';
  if (!/^[a-z]{2,12}$/.test(value)) return { state: 'failed', reason: 'effort_required', error: 'a valid effort is required', filePath: '' };
  const outcome = await _request({
    method: 'config/value/write',
    params: { keyPath: 'model_reasoning_effort', value, mergeStrategy: 'replace' },
    timeoutMs, spawnFn, transport,
  });
  if (outcome.ok) return { state: 'written', reason: '', error: '', filePath: String(outcome.result?.filePath || '') };
  return { state: 'failed', reason: outcome.reason, error: outcome.error, filePath: '' };
}

// The models the Codex CLI offers a user (`model/list`, hidden ones excluded), for the Lead tab.
// One page of up to LIST_LIMIT; `truncated` says the CLI had more. Same transport as the write.
const LIST_LIMIT = 200;
async function listCodexModels({ timeoutMs = DEFAULT_TIMEOUT_MS, spawnFn, transport } = {}) {
  const outcome = await _request({ method: 'model/list', params: { limit: LIST_LIMIT, includeHidden: false }, timeoutMs, spawnFn, transport });
  if (!outcome.ok) return { state: 'failed', reason: outcome.reason, error: outcome.error, models: [] };
  const data = Array.isArray(outcome.result?.data) ? outcome.result.data : [];
  const models = data
    .filter((m) => m && typeof m === 'object' && (m.model || m.id) && m.hidden !== true)
    .map((m) => ({
      model: String(m.model || m.id),
      displayName: String(m.displayName || m.model || m.id),
      description: String(m.description || ''),
      isDefault: m.isDefault === true,
      // model/list: supportedReasoningEfforts is [{reasoningEffort, description}], defaultReasoningEffort a string.
      supportedReasoningEfforts: (Array.isArray(m.supportedReasoningEfforts) ? m.supportedReasoningEfforts : [])
        .map((e) => (typeof e === 'string' ? e : e && e.reasoningEffort))
        .filter((e) => typeof e === 'string' && e.trim())
        .map((e) => e.trim()),
      defaultReasoningEffort: typeof m.defaultReasoningEffort === 'string' && m.defaultReasoningEffort.trim() ? m.defaultReasoningEffort.trim() : null,
    }));
  return { state: 'listed', reason: '', error: '', models, truncated: !!outcome.result?.nextCursor };
}

module.exports = { writeCodexDefaultModel, writeCodexDefaultEffort, listCodexModels };
