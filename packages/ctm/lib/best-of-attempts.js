'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const SCHEMA_VERSION = 1;
const MIN_ATTEMPTS = 2;
const MAX_ATTEMPTS = 4;
const MAX_PROMPT_BYTES = 128 * 1024;
const DEFAULT_MAX_DIFF_BYTES = 256 * 1024;
const DEFAULT_MAX_FILES = 200;
const VALID_REF = /^(?!-)[A-Za-z0-9_./@{}^~:+-]+$/;

class BestOfError extends Error {
  constructor(message, code, statusCode = 400, details = null) {
    super(message);
    this.name = 'BestOfError';
    this.code = code;
    this.statusCode = statusCode;
    if (details) this.details = details;
  }
}

function clone(value) {
  return value == null ? value : JSON.parse(JSON.stringify(value));
}

function defaultStatePath() {
  const dataDir = require('./data-dir').getDataDir();
  return path.join(dataDir, 'best-of-attempts.json');
}

function boundedUtf8(value, maxBytes) {
  const source = String(value || '');
  const bytes = Buffer.from(source, 'utf8');
  if (bytes.length <= maxBytes) return { text: source, truncated: false, originalBytes: bytes.length };
  let end = Math.max(0, maxBytes);
  while (end > 0 && (bytes[end] & 0xc0) === 0x80) end -= 1;
  return { text: bytes.subarray(0, end).toString('utf8'), truncated: true, originalBytes: bytes.length };
}

function validateLaunch(input) {
  input = input || {};
  const sourceSessionId = String(input.sourceSessionId || '').trim();
  const prompt = String(input.prompt || '');
  const count = Number(input.count);
  const baseRef = String(input.baseRef || 'HEAD').trim() || 'HEAD';
  const requestId = String(input.requestId || '').trim();
  const baseSha = String(input.baseSha || '').trim();
  if (!sourceSessionId) throw new BestOfError('Source session is required', 'BEST_OF_INVALID_INPUT');
  if (!prompt.trim()) throw new BestOfError('Prompt is required', 'BEST_OF_INVALID_INPUT');
  if (Buffer.byteLength(prompt, 'utf8') > MAX_PROMPT_BYTES) {
    throw new BestOfError('Prompt is too large', 'BEST_OF_INVALID_INPUT', 413);
  }
  if (!Number.isInteger(count) || count < MIN_ATTEMPTS || count > MAX_ATTEMPTS) {
    throw new BestOfError(`Attempt count must be between ${MIN_ATTEMPTS} and ${MAX_ATTEMPTS}`, 'BEST_OF_INVALID_INPUT');
  }
  if (!VALID_REF.test(baseRef)) throw new BestOfError('Invalid Git base ref', 'BEST_OF_INVALID_INPUT');
  return { sourceSessionId, prompt, count, baseRef, baseSha, requestId };
}

// CTM's approval hook shape is recognised by the ONE module that builds it (lib/approval-hook.js):
// it knows both the current `type: 'command'` client and the legacy `type: 'http'` entry, so this
// reader cannot drift from the writer (the hook moved to a command client so a CTM
// restart cannot fail its safety checks open).
const { isSourceApprovalHookSettings } = require('./approval-hook');

function freshAgentArgs(agentType, args, context = {}) {
  const list = Array.isArray(args) ? args.slice() : [];
  const provider = String(agentType || '').toLowerCase();
  const result = [];
  const valueFlags = provider === 'claude'
    ? new Set(['--resume', '-r', '--session-id', '--from-pr'])
    : provider === 'codex'
      ? new Set(['--thread'])
      : provider === 'gemini' || provider === 'opencode'
        ? new Set(['--session'])
        : provider === 'cursor'
          ? new Set(['--resume'])
          : new Set(['--resume', '--session', '--session-id', '--thread']);
  const booleanFlags = provider === 'claude'
    ? new Set(['--continue', '-c', '--fork-session'])
    : provider === 'opencode'
      ? new Set(['--continue'])
      : new Set();
  for (let index = 0; index < list.length; index += 1) {
    const arg = String(list[index]);
    if (provider === 'claude' && arg === '--settings'
        && isSourceApprovalHookSettings(list[index + 1], context.approvalHookToken)) {
      index += 1;
      continue;
    }
    if ([...valueFlags].some((flag) => arg.startsWith(`${flag}=`))) continue;
    if (valueFlags.has(arg)) {
      if (index + 1 < list.length && !String(list[index + 1]).startsWith('-')) index += 1;
      continue;
    }
    if (booleanFlags.has(arg)) continue;
    if (provider === 'codex' && arg === 'resume') {
      if (index + 1 < list.length && !String(list[index + 1]).startsWith('-')) index += 1;
      continue;
    }
    result.push(list[index]);
  }
  return result;
}

function classifyAttemptRuntime({ live, hasOpenTurn, everTurn, queue } = {}) {
  const queueStatus = String(queue?.status || '');
  const queueError = String(queue?.error || '');
  if (!live) {
    if (queue && queueStatus !== 'done') {
      return { status: 'unavailable', error: queueError || 'Coding session exited before its queued prompt completed' };
    }
    return { status: 'completed', error: '' };
  }
  if (queueStatus === 'paused' && queueError) return { status: 'unavailable', error: queueError };
  if (queue && queueStatus !== 'done') return { status: 'running', error: '' };
  // A prompt-operand launch (no queue) has no open turn until the agent's first turn arrives; an explicit
  // everTurn === false means that turn has never been observed, so the attempt is still starting, not ready.
  if (!queue && !hasOpenTurn && everTurn === false) return { status: 'running', error: '' };
  return { status: hasOpenTurn ? 'running' : 'ready', error: '' };
}

function createBestOfAttemptService(options = {}) {
  if (typeof options.launchAttempt !== 'function') throw new TypeError('launchAttempt is required');
  if (typeof options.removeAttempt !== 'function') throw new TypeError('removeAttempt is required');
  if (typeof options.inspectAttempt !== 'function') throw new TypeError('inspectAttempt is required');
  const statePath = options.statePath || defaultStatePath();
  const createId = options.createId || ((prefix) => `${prefix}-${crypto.randomUUID()}`);
  const now = options.now || Date.now;
  const maxDiffBytes = Math.max(16, Number(options.maxDiffBytes) || DEFAULT_MAX_DIFF_BYTES);
  const maxFiles = Math.max(1, Number(options.maxFiles) || DEFAULT_MAX_FILES);
  let loaded = false;
  let state = { schemaVersion: SCHEMA_VERSION, groups: [] };
  let mutation = Promise.resolve();

  async function ensureLoaded() {
    if (loaded) return;
    try {
      const parsed = JSON.parse(await fs.promises.readFile(statePath, 'utf8'));
      if (parsed && Array.isArray(parsed.groups)) state = { schemaVersion: SCHEMA_VERSION, groups: parsed.groups };
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    loaded = true;
  }

  async function persist() {
    await fs.promises.mkdir(path.dirname(statePath), { recursive: true, mode: 0o700 });
    const tempPath = `${statePath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
    await fs.promises.writeFile(tempPath, JSON.stringify(state, null, 2) + '\n', { mode: 0o600 });
    await fs.promises.rename(tempPath, statePath);
  }

  function serialized(work) {
    const next = mutation.then(work, work);
    mutation = next.catch(() => {});
    return next;
  }

  function findGroup(id) {
    return state.groups.find((group) => group.id === id) || null;
  }

  async function launch(rawInput) {
    const input = validateLaunch(rawInput);
    return serialized(async () => {
      await ensureLoaded();
      if (input.requestId) {
        const prior = state.groups.find((group) => group.sourceSessionId === input.sourceSessionId && group.requestId === input.requestId);
        if (prior) {
          const sameRequest = prior.prompt === input.prompt
            && prior.count === input.count
            && prior.baseRef === input.baseRef
            && (!input.baseSha || String(prior.baseSha || '') === input.baseSha);
          if (!sameRequest) {
            throw new BestOfError(
              'Idempotency key was already used for a different best-of comparison',
              'BEST_OF_IDEMPOTENCY_CONFLICT',
              409,
            );
          }
          return clone(prior);
        }
      }
      const createdAt = now();
      const group = {
        id: createId('best-of'),
        sourceSessionId: input.sourceSessionId,
        requestId: input.requestId,
        prompt: input.prompt,
        promptSha256: crypto.createHash('sha256').update(input.prompt).digest('hex'),
        count: input.count,
        baseRef: input.baseRef,
        baseSha: input.baseSha,
        status: 'launching',
        selectedAttemptId: '',
        createdAt,
        updatedAt: createdAt,
        attempts: Array.from({ length: input.count }, (_, offset) => ({
          id: createId('attempt'), index: offset + 1, status: 'launching', sessionId: '', cwd: '',
          worktreePath: '', branch: '', baseSha: input.baseSha, modelId: '', error: '', files: [],
          filesTruncated: false, diff: { text: '', truncated: false, originalBytes: 0 },
        })),
      };
      state.groups.push(group);
      await persist();
      const settled = await Promise.allSettled(group.attempts.map(async (attempt) => {
        const result = await options.launchAttempt({
          groupId: group.id, attemptId: attempt.id, index: attempt.index, count: group.count,
          sourceSessionId: group.sourceSessionId, prompt: group.prompt, baseRef: group.baseRef,
          baseSha: group.baseSha, requestId: group.requestId,
        });
        if (!result || !result.sessionId || !result.worktreePath) {
          throw new BestOfError('Attempt launcher returned an incomplete workspace', 'BEST_OF_LAUNCH_FAILED', 500);
        }
        return result;
      }));
      const failures = settled.filter((result) => result.status === 'rejected');
      if (failures.length) {
        const successful = [];
        settled.forEach((result, index) => {
          const attempt = group.attempts[index];
          if (result.status === 'fulfilled') {
            Object.assign(attempt, result.value, { status: 'rolling_back' });
            successful.push(attempt);
          } else {
            attempt.status = 'failed';
            attempt.error = String(result.reason && result.reason.message || result.reason || 'Attempt launch failed');
          }
        });
        await Promise.allSettled(successful.map(async (attempt) => {
          try {
            await options.removeAttempt(clone(attempt));
            attempt.status = 'rolled_back';
          } catch (error) {
            attempt.status = 'rollback_failed';
            attempt.error = String(error && error.message || error || 'Rollback failed');
          }
        }));
        group.status = 'failed';
        group.updatedAt = now();
        await persist();
        throw new BestOfError('One or more attempts failed to launch; successful attempts were rolled back',
          'BEST_OF_LAUNCH_FAILED', 500, { groupId: group.id });
      }
      settled.forEach((result, index) => Object.assign(group.attempts[index], result.value, { status: 'running', error: '' }));
      if (!group.baseSha) group.baseSha = group.attempts[0].baseSha || '';
      const mismatch = group.baseSha && group.attempts.some((attempt) => attempt.baseSha && attempt.baseSha !== group.baseSha);
      if (mismatch) {
        const rollback = await Promise.allSettled(group.attempts.map((attempt) => options.removeAttempt(clone(attempt))));
        group.attempts.forEach((attempt, index) => {
          attempt.status = rollback[index].status === 'fulfilled' ? 'rolled_back' : 'rollback_failed';
          attempt.error = rollback[index].status === 'fulfilled'
            ? 'Base commit mismatch'
            : String(rollback[index].reason?.message || rollback[index].reason || 'Base mismatch rollback failed');
        });
        group.status = 'failed';
        group.updatedAt = now();
        await persist();
        throw new BestOfError('Attempts did not share one immutable base commit', 'BEST_OF_BASE_MISMATCH', 409, { groupId: group.id });
      }
      group.status = 'running';
      group.updatedAt = now();
      await persist();
      return clone(group);
    });
  }

  async function get(groupId) {
    await mutation;
    await ensureLoaded();
    const group = findGroup(String(groupId || ''));
    if (!group) throw new BestOfError('Best-of group not found', 'BEST_OF_GROUP_NOT_FOUND', 404);
    return clone(group);
  }

  async function list(filter = {}) {
    await mutation;
    await ensureLoaded();
    const sourceSessionId = String(filter.sourceSessionId || '');
    return clone(state.groups.filter((group) => !sourceSessionId || group.sourceSessionId === sourceSessionId));
  }

  async function refresh(groupId) {
    return serialized(async () => {
      await ensureLoaded();
      const group = findGroup(String(groupId || ''));
      if (!group) throw new BestOfError('Best-of group not found', 'BEST_OF_GROUP_NOT_FOUND', 404);
      if (group.status === 'failed') return clone(group);
      const inspections = await Promise.allSettled(group.attempts.map((attempt) => options.inspectAttempt(clone(attempt), {
        baseRef: group.baseRef, baseSha: group.baseSha, maxDiffBytes, maxFiles,
      })));
      inspections.forEach((result, index) => {
        const attempt = group.attempts[index];
        if (result.status === 'rejected') {
          attempt.status = 'unavailable';
          attempt.error = String(result.reason && result.reason.message || result.reason || 'Inspection failed');
          return;
        }
        const inspected = result.value || {};
        if (attempt.status !== 'selected') attempt.status = String(inspected.status || attempt.status || 'running');
        attempt.error = String(inspected.error || '');
        const files = Array.isArray(inspected.files) ? inspected.files : [];
        attempt.files = clone(files.slice(0, maxFiles));
        attempt.filesTruncated = files.length > maxFiles;
        attempt.diff = boundedUtf8(inspected.diff, maxDiffBytes);
        attempt.inspectedAt = now();
      });
      const readyStatuses = new Set(['ready', 'completed', 'selected']);
      group.status = group.selectedAttemptId ? 'selected'
        : group.attempts.every((attempt) => readyStatuses.has(attempt.status)) ? 'ready'
          : group.attempts.every((attempt) => attempt.status === 'unavailable') ? 'unavailable' : 'running';
      group.updatedAt = now();
      await persist();
      return clone(group);
    });
  }

  async function pick(groupId, attemptId) {
    return serialized(async () => {
      await ensureLoaded();
      const group = findGroup(String(groupId || ''));
      if (!group) throw new BestOfError('Best-of group not found', 'BEST_OF_GROUP_NOT_FOUND', 404);
      const attempt = group.attempts.find((item) => item.id === String(attemptId || ''));
      if (!attempt) throw new BestOfError('Best-of attempt not found', 'BEST_OF_ATTEMPT_NOT_FOUND', 404);
      if (group.status === 'failed' || ['failed', 'rolled_back', 'rollback_failed'].includes(attempt.status)) {
        throw new BestOfError('Failed attempt cannot be selected', 'BEST_OF_ATTEMPT_NOT_SELECTABLE', 409);
      }
      group.attempts.forEach((item) => {
        if (item.id === attempt.id) item.status = 'selected';
        else if (item.status === 'selected') item.status = 'ready';
      });
      group.selectedAttemptId = attempt.id;
      group.status = 'selected';
      group.selectedAt = now();
      group.updatedAt = group.selectedAt;
      await persist();
      return clone(group);
    });
  }

  return { launch, get, list, refresh, pick, statePath };
}

module.exports = {
  BestOfError,
  createBestOfAttemptService,
  boundedUtf8,
  validateLaunch,
  freshAgentArgs,
  classifyAttemptRuntime,
  MIN_ATTEMPTS,
  MAX_ATTEMPTS,
};
