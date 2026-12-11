'use strict';
const S = require('../state');
const crypto = require('node:crypto');
const path = require('node:path');
const { pinSqliteTempDir, TMP_DIR_NAME } = require('@memda/shared/sqlite-tmpdir');
const MAX_ARRAY_ITEMS = 20;
const MAX_DEPTH = 4;
const REDACTED = '[REDACTED]';
const SENSITIVE_KEY = /^(?:authorization|cookie|credential|(?:.*_)?(?:password|passwd|secret|token|credential|api_key|private_key|client_secret))$/i;



function finiteInt(value, fallback, min = 0) {
  const n = Number(value);
  return Number.isFinite(n) ? Math.max(min, Math.trunc(n)) : fallback;
}

function truncateUtf8(value, maxBytes) {
  const text = String(value == null ? '' : value);
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return text;
  let bytes = 0;
  let output = '';
  for (const char of text) {
    const width = Buffer.byteLength(char, 'utf8');
    if (bytes + width > maxBytes) break;
    output += char;
    bytes += width;
  }
  return `${output}[TRUNCATED]`;
}

function redactString(value, maxBytes = S.MAX_STRING_BYTES) {
  return S.redactSecretText(truncateUtf8(value, maxBytes), REDACTED);
}

function isSensitiveKey(key) {
  const normalized = String(key || '')
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replace(/[-.\s]+/g, '_')
    .toLowerCase();
  return SENSITIVE_KEY.test(normalized);
}

function sanitizeValue(value, { key = '', depth = 0, maxBytes = S.MAX_STRING_BYTES } = {}) {
  if (isSensitiveKey(key)) return REDACTED;
  if (value == null || typeof value === 'boolean') return value;
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'string') return redactString(value, maxBytes);
  if (depth >= MAX_DEPTH) return '[TRUNCATED]';
  if (Array.isArray(value)) {
    return S.redactPositionalSecretArray(
      value.slice(0, MAX_ARRAY_ITEMS),
      (item) => sanitizeValue(item, { depth: depth + 1 }),
      REDACTED,
    );
  }
  if (typeof value !== 'object') return redactString(String(value), maxBytes);
  const output = {};
  for (const [childKey, childValue] of Object.entries(value).slice(0, 40)) {
    output[String(childKey).slice(0, 64)] = sanitizeValue(childValue, {
      key: childKey,
      depth: depth + 1,
      maxBytes: /patch|content|new_string|old_string/i.test(childKey) ? S.MAX_PATCH_BYTES : S.MAX_STRING_BYTES,
    });
  }
  return output;
}

function allowlistedObject(value, allowedKeys, { metadataKeys = null } = {}) {
  const source = value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  const output = {};
  for (const [key, childValue] of Object.entries(source)) {
    if (key === 'metadata' && metadataKeys) {
      output.metadata = allowlistedObject(childValue, metadataKeys);
      continue;
    }
    if (!allowedKeys.has(key)) continue;
    output[key] = sanitizeValue(childValue, {
      key,
      maxBytes: /patch|content|new_string|old_string/i.test(key) ? S.MAX_PATCH_BYTES : S.MAX_STRING_BYTES,
    });
  }
  return output;
}

function normalizeOutcome(raw = {}) {
  const success = raw.success === true || raw.ok === true;
  const blocked = raw.blocked === true || raw.denied === true;
  const status = redactString(raw.status || (blocked ? 'blocked' : (success ? 'succeeded' : 'failed')), 40).trim();
  const error = raw.error ? redactString(raw.error, 1024) : '';
  const durationMs = Number(raw.durationMs ?? raw.latencyMs);
  const exitCode = Number(raw.exitCode);
  return {
    status: status || 'unknown',
    confidence: success || error || blocked ? 1 : 0.5,
    verified: raw.verified === true,
    metadata: {
      success,
      blocked,
      error,
      duration_ms: Number.isFinite(durationMs) ? Math.max(0, Math.trunc(durationMs)) : null,
      exit_code: Number.isFinite(exitCode) ? Math.trunc(exitCode) : null,
      result_type: redactString(raw.resultType || '', 80),
    },
  };
}

function buildLiveActionMemoryEntry(raw = {}) {
  const tool = redactString(raw.tool || raw.toolName || raw.name || '', 120).trim();
  const sessionId = redactString(raw.sessionId || '', 256).trim();
  const toolCallId = redactString(raw.toolCallId || raw.callId || '', 256).trim();
  const context = allowlistedObject(raw.context, S.SAFE_CONTEXT_KEYS, { metadataKeys: S.SAFE_CONTEXT_METADATA_KEYS });
  context.sessionId = sessionId;
  const model = allowlistedObject(raw.model, new Set(['provider', 'providerId', 'modelId', 'model', 'name', 'toolFormat']));
  const actionInput = allowlistedObject(raw.input || raw.action?.input, S.SAFE_INPUT_KEYS);
  const entry = {
    context,
    action: { toolName: tool, input: actionInput },
    outcome: normalizeOutcome(raw.outcome || {}),
    source: {
      kind: 'live-session',
      sessionId,
      toolCallId,
      rowId: redactString(raw.rowId || '', 256),
      timestamp: redactString(raw.timestamp || new Date().toISOString(), 80),
      id: redactString(raw.id || `live_${crypto.createHash('sha256').update(`${sessionId}\0${toolCallId}\0${tool}`).digest('hex').slice(0, 24)}`, 256),
      conversationSessionId: redactString(raw.conversationSessionId || context.conversationSessionId || '', 256).trim(),
      sourceMessageId: redactString(raw.sourceMessageId || context.sourceMessageId || '', 256).trim(),
      sourceTurnId: redactString(raw.sourceTurnId || context.sourceTurnId || '', 256).trim(),
      sourceAttemptId: redactString(raw.sourceAttemptId || context.sourceAttemptId || '', 256).trim(),
      contentGeneration: Number.isFinite(Number(raw.contentGeneration ?? context.contentGeneration))
        ? Math.max(1, Math.trunc(Number(raw.contentGeneration ?? context.contentGeneration))) : null,
    },
    model,
    metadata: {
      live_audit: true,
      schema: 'action-memory-live-v1',
    },
  };
  if (Buffer.byteLength(JSON.stringify(entry), 'utf8') > S.MAX_LIVE_ENTRY_BYTES) {
    entry.action.input = {
      file_path: actionInput.file_path,
      path: actionInput.path,
      target_file: actionInput.target_file,
      command: actionInput.command ? redactString(actionInput.command, 2048) : undefined,
      truncated: true,
    };
    for (const key of Object.keys(entry.action.input)) {
      if (entry.action.input[key] === undefined) delete entry.action.input[key];
    }
  }
  if (Buffer.byteLength(JSON.stringify(entry), 'utf8') > S.MAX_LIVE_ENTRY_BYTES) {
    entry.context = {
      sessionId,
      repoKey: redactString(context.repoKey || context.repo || '', 512),
      familyId: redactString(context.familyId || context.workflowFamilyId || '', 256),
      intent: redactString(context.intent || '', 256),
    };
    for (const key of Object.keys(entry.context)) {
      if (!entry.context[key]) delete entry.context[key];
    }
    entry.model = {
      provider: redactString(model.provider || model.providerId || '', 128),
      modelId: redactString(model.modelId || model.model || model.name || '', 256),
    };
    for (const key of Object.keys(entry.model)) {
      if (!entry.model[key]) delete entry.model[key];
    }
  }
  if (Buffer.byteLength(JSON.stringify(entry), 'utf8') > S.MAX_LIVE_ENTRY_BYTES) {
    entry.action.input = { truncated: true };
  }
  if (Buffer.byteLength(JSON.stringify(entry), 'utf8') > S.MAX_LIVE_ENTRY_BYTES) {
    entry.context = { sessionId: redactString(sessionId, 128) };
    entry.model = {};
    entry.source.rowId = redactString(entry.source.rowId, 64);
    entry.source.id = redactString(entry.source.id, 64);
  }
  if (Buffer.byteLength(JSON.stringify(entry), 'utf8') > S.MAX_LIVE_ENTRY_BYTES) {
    throw Object.assign(new Error(`Action-memory entry exceeds ${S.MAX_LIVE_ENTRY_BYTES} bytes after compaction`), {
      code: 'MEMDA_ACTION_MEMORY_ENTRY_TOO_LARGE',
    });
  }
  return entry;
}

function buildWorkerEnv({ dbPath, artifactsDir, maxWorkerQueue }, sourceEnv = process.env) {
  const env = {};
  for (const key of S.OWNER_ENV_KEYS) {
    if (sourceEnv[key] != null && sourceEnv[key] !== '') env[key] = String(sourceEnv[key]);
  }
  for (const [key, value] of Object.entries(sourceEnv)) {
    if (!/^MEMDA_ACTION_MEMORY_(?:SQLITE_|PREVIEW_BYTES|WRITER_)/.test(key)) continue;
    if (value != null && value !== '') env[key] = String(value);
  }
  // SQLite's temp-file placement (packages/shared/sqlite-tmpdir.js), the same pin lib/brain-owner-env.js
  // installs for the db owner. The daemon pins $SQLITE_TMPDIR at boot, but this writer is FORKED with
  // an env REBUILT from the allowlist above, which used to drop it: the child then fell back to
  // $TMPDIR and -- under a write fence (Landlock, or a host whose /var/tmp is missing or read-only) --
  // died with SQLITE_CANTOPEN/"unable to open database file", reported against the DATABASE path, on
  // the store's first spilling statement. The key is allowlisted above, so a caller value passes
  // through unchanged; with none, the writer gets its own data home's placement, created 0700 here
  // through the same helper the daemons use (the child never creates that directory itself).
  if (env.SQLITE_TMPDIR == null || env.SQLITE_TMPDIR === '') {
    const dataDir = path.dirname(path.resolve(dbPath));
    const pinned = pinSqliteTempDir({ dataDir, env });
    // A pin that could not be created is still stated (never $TMPDIR): SQLite then falls back to its
    // own default exactly as it did before this line existed, which is the behaviour the helper keeps.
    if (!pinned.dir) env.SQLITE_TMPDIR = path.join(dataDir, TMP_DIR_NAME);
  }
  env.MEMDA_PROCESS_ROLE = 'action-memory-writer';
  env.MEMDA_BRAIN_OPEN = 'readonly';
  env.MEMDA_ACTION_MEMORY_WRITER_DB_PATH = path.resolve(dbPath);
  env.MEMDA_ACTION_MEMORY_WRITER_ARTIFACTS_DIR = path.resolve(artifactsDir);
  env.MEMDA_ACTION_MEMORY_WRITER_MAX_QUEUE = String(maxWorkerQueue);
  return env;
}

function killChild(child) {
  if (!child || child.exitCode != null || child.signalCode) return;
  try { child.kill('SIGKILL'); } catch {}
}

function killAndWaitForExit(child, timeoutMs = 100) {
  if (!child || child.exitCode != null || child.signalCode) return Promise.resolve();
  return new Promise((resolve) => {
    let timer = null;
    const finish = () => {
      if (timer) clearTimeout(timer);
      child.removeListener('exit', finish);
      resolve();
    };
    child.once('exit', finish);
    killChild(child);
    timer = setTimeout(finish, Math.max(1, timeoutMs));
    timer.unref?.();
  });
}

function getSharedActionMemoryWriterClient() {
  return S.sharedActionMemoryWriterClient;
}

function setSharedActionMemoryWriterClient(client) {
  if (client != null && typeof client.enqueueToolOutcome !== 'function') {
    throw new TypeError('Shared action-memory writer must implement enqueueToolOutcome');
  }
  if (client && S.sharedActionMemoryWriterClient && S.sharedActionMemoryWriterClient !== client) {
    throw new Error('A different shared action-memory writer is already installed');
  }
  S.sharedActionMemoryWriterClient = client || null;
  return S.sharedActionMemoryWriterClient;
}

async function closeSharedActionMemoryWriterClient() {
  if (S.sharedActionMemoryWriterClosePromise) return await S.sharedActionMemoryWriterClosePromise;
  const client = S.sharedActionMemoryWriterClient;
  if (!client) return null;
  S.sharedActionMemoryWriterClosePromise = Promise.resolve()
    .then(() => client.close())
    .finally(() => {
      if (S.sharedActionMemoryWriterClient === client) S.sharedActionMemoryWriterClient = null;
      S.sharedActionMemoryWriterClosePromise = null;
    });
  return await S.sharedActionMemoryWriterClosePromise;
}
exports.finiteInt = finiteInt;
exports.truncateUtf8 = truncateUtf8;
exports.redactString = redactString;
exports.isSensitiveKey = isSensitiveKey;
exports.sanitizeValue = sanitizeValue;
exports.allowlistedObject = allowlistedObject;
exports.normalizeOutcome = normalizeOutcome;
exports.buildLiveActionMemoryEntry = buildLiveActionMemoryEntry;
exports.buildWorkerEnv = buildWorkerEnv;
exports.killChild = killChild;
exports.killAndWaitForExit = killAndWaitForExit;
exports.getSharedActionMemoryWriterClient = getSharedActionMemoryWriterClient;
exports.setSharedActionMemoryWriterClient = setSharedActionMemoryWriterClient;
exports.closeSharedActionMemoryWriterClient = closeSharedActionMemoryWriterClient;
