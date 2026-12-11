'use strict';

const crypto = require('crypto');
const { StorageBackend } = require('./contract');
const { compare } = require('./compare');
const { ShadowExecutor } = require('./shadow-executor');
const { replayOutbox } = require('./shadow-outbox');
const { isShadowSuppressed } = require('./suppress');

// Stable, non-revealing fingerprint of an op's args for the parity log. We log
// the HASH, never the raw values (which could be private memory/session text).
function hashArgs(args) {
  try {
    return crypto.createHash('sha1').update(JSON.stringify(args)).digest('hex').slice(0, 16);
  } catch {
    return null;
  }
}

function monotonicNow() {
  return process.hrtime.bigint();
}

function elapsedMs(start) {
  return Number(process.hrtime.bigint() - start) / 1e6;
}

function delayMs(ms) {
  const n = Math.max(0, Number(ms) || 0);
  if (!n) return Promise.resolve();
  return new Promise((resolve) => setTimeout(resolve, n));
}

function jsonControlClone(value) {
  return JSON.parse(JSON.stringify(value, (_key, v) => (typeof v === 'bigint' ? v.toString() : v)));
}

function keyPart(value) {
  if (value == null) return '';
  return String(value).slice(0, 512);
}

function firstNamedArg(args, ...names) {
  const first = args && args[0];
  if (first && typeof first === 'object' && !Array.isArray(first)) {
    for (const name of names) {
      if (first[name] != null) return first[name];
    }
  }
  return first;
}

function cheapOrderingPart(ctx, args = []) {
  for (const value of args) {
    if (value == null) continue;
    if (typeof value !== 'object') return keyPart(value);
    const candidate = value.id
      ?? value.ctmSessionId
      ?? value.ctm_session_id
      ?? value.sessionId
      ?? value.session_id
      ?? value.key
      ?? value.name
      ?? value.source_id
      ?? value.sourceId;
    if (candidate != null && candidate !== '') return keyPart(candidate);
  }
  return `${(ctx && ctx.name) || 'unknown'}:all`;
}

function identityKey(ctx, args = [], hashFn = hashArgs) {
  switch (ctx && ctx.name) {
    case 'getSetting':
    case 'setSetting':
    case 'getSettingsByPrefix':
      return `ctm.settings:${keyPart(args[0])}`;
    case 'createPrompt':
      return `ctm.prompts:${keyPart(args[1] || hashFn(args))}`;
    case 'getPrompt':
    case 'updatePrompt':
    case 'setPromptParent':
    case 'deletePrompt':
    case 'getPromptVersions':
    case 'restorePromptVersion':
      return `ctm.prompts:${keyPart(args[0])}`;
    case 'listPrompts':
      return `ctm.prompts:list:${hashFn(args) || ''}`;
    case 'listChildPrompts':
      return `ctm.prompts:children:${keyPart(args[0])}`;
    case 'reorderPrompts':
      return 'ctm.prompts:reorder';
    case 'createFolder':
      return `ctm.folders:${keyPart(args[1] || hashFn(args))}`;
    case 'listFolders':
    case 'reorderFolders':
      return 'ctm.folders:all';
    case 'updateFolder':
    case 'deleteFolder':
      return `ctm.folders:${keyPart(args[0])}`;
    case 'createTemplate':
      return `ctm.templates:${keyPart(args[1] || hashFn(args))}`;
    case 'listTemplates':
      return 'ctm.templates:all';
    case 'getTemplate':
    case 'deleteTemplate':
      return `ctm.templates:${keyPart(args[0])}`;
    case 'trackPromptUsage':
    case 'getPromptUsageStats':
      return `ctm.prompt_usage:${keyPart((args[0] && args[0].prompt_id) || args[0])}`;
    case 'createChain':
      return `ctm.chains:${keyPart(args[1] || hashFn(args))}`;
    case 'getChain':
    case 'updateChain':
    case 'deleteChain':
      return `ctm.chains:${keyPart(args[0])}`;
    case 'listChains':
      return 'ctm.chains:all';
    case 'listPermRules':
      return `ctm.perm_rules:${hashFn(args) || 'all'}`;
    case 'addPermRule':
    case 'removePermRule':
    case 'setPermRuleExceptions':
      return `ctm.perm_rules:${keyPart(args[0] && args[0].rule)}:${keyPart(args[0] && (args[0].listType || 'allow'))}:${keyPart(args[0] && (args[0].project || '__global__'))}`;
    case 'setAlwaysAsk':
      return `ctm.perm_rules:always:${keyPart(args[0])}`;
    case 'listPermissionRules':
      return 'ctm.permission_rules:all';
    case 'upsertPermissionRule':
      return `ctm.permission_rules:${keyPart(args[0] && args[0].tool_name)}:${keyPart(args[0] && (args[0].pattern || '*'))}:${keyPart(args[0] && (args[0].project_path || '*'))}`;
    case 'deletePermissionRule':
      return `ctm.permission_rules:${keyPart(args[0])}`;
    case 'listPermissionLog':
      return `ctm.permission_log:${hashFn(args) || 'all'}`;
    case 'addPermissionLog':
      return `ctm.permission_log:${keyPart(args[1] || hashFn(args))}`;
    case 'createReview':
      return `ctm.code_reviews:${keyPart(args[1] || hashFn(args))}`;
    case 'getReview':
    case 'updateReview':
    case 'deleteReview':
      return `ctm.code_reviews:${keyPart(args[0])}`;
    case 'listReviews':
      return `ctm.code_reviews:list:${hashFn(args) || ''}`;
    case 'addReviewComment':
      return `ctm.code_reviews:${keyPart(args[0] && args[0].review_id)}`;
    case 'updateReviewComment':
    case 'deleteReviewComment':
      return `ctm.review_comments:${keyPart(args[0])}`;
    case 'listAutoApprovals':
    case 'upsertAutoApproval':
    case 'toggleAutoApproval':
    case 'deleteAutoApproval':
    case 'getEnabledAutoApprovals':
      // upsert keys by pattern, toggle/delete by id — serialize the whole (small,
      // config-sized) table so those never reorder against each other.
      return 'ctm.auto_approvals';
    // The `tasks`, `task_runs` and `task_notifications`
    // ops (insertTask/getTask/updateTask/deleteTask/listTasks/getDueTasks,
    // insertTaskRun/getTaskRun/updateTaskRun/listTaskRuns/summarizeTaskRuns,
    // insertTaskNotification/listTaskNotifications) are gone with their tables
    // (brain migration 97). The `task_events` pair (appendTaskEvent /
    // listTaskEvents) is gone the same way — brain migration 99 drops the table.
    case 'getKv':
    case 'setKv':
      return `memda.kv_store:${keyPart(args[0])}`;
    case 'getMemory':
    case 'insertMemory':
    case 'deleteMemory':
    case 'touchMemory':
    case 'updateMemoryExtraction':
    case 'updateMemoryClassification':
      return `memda.memories:${keyPart(args[1] || (args[0] && args[0].id) || args[0])}`;
    case 'touchMemories':
      return `memda.memories:touch:${keyPart(args[0])}`;
    case 'decayImportance':
      return 'memda.memories:decayImportance';
    case 'listMemories':
    case 'searchMemories':
      return `memda.memories:query:${hashFn(args) || ''}`;
    case 'getCheckpoint':
    case 'upsertCheckpoint':
      return `memda.loop_checkpoints:${keyPart(firstNamedArg(args, 'loop_name', 'loopName'))}`;
    case 'setCurrentLocation':
    case 'getCurrentLocation':
    case 'clearCurrentLocation':
      return 'memda.current_state:owner-current-location';
    case 'upsertSchedulerJobState':
    case 'getSchedulerJobState':
    case 'deleteSchedulerJobState':
      return `memda.scheduler_job_state:${keyPart(firstNamedArg(args, 'job_name', 'jobName'))}`;
    case 'listSchedulerJobStates':
      return 'memda.scheduler_job_state:all';
    case 'insertKnowledge':
      return `memda.knowledge:${keyPart(args[1] || (args[0] && args[0].id) || hashFn(args))}`;
    case 'getKnowledge':
    case 'supersedeKnowledge':
    case 'updateKnowledgeStatus':
    case 'confirmKnowledge':
    case 'updateKnowledgeEntityLinks':
      return `memda.knowledge:${keyPart(args[0])}`;
    case 'findKnowledge':
      return `memda.knowledge:find:${hashFn(args) || ''}`;
    case 'getKnowledgeTimeline':
      return `memda.knowledge:timeline:${keyPart(args[0])}:${hashFn(args.slice(1)) || ''}`;
    case 'getOwnerName':
      return 'memda.owner:name';
    case 'getOwner':
    case 'setOwner':
      return `memda.owner:${keyPart(args[0] || 'name')}`;
    default:
      return `${(ctx && ctx.name) || 'unknown'}:${hashFn(args) || ''}`;
  }
}

function orderingKey(ctx, args = []) {
  return identityKey(ctx, args, (values) => cheapOrderingPart(ctx, values));
}

// Ops whose primary-assigned id must be forwarded to the secondary so the two
// engines agree on the row id. MUST stay in sync with the switch cases below.
const FORWARDED_ID_OPS = new Set([
  'createPrompt', 'createFolder', 'createTemplate', 'createChain', 'createReview',
  'addReviewComment', 'upsertAutoApproval', 'upsertApprovalRule', 'insertKnowledge',
  'insertMemory',
  'createHook', 'addApprovalDecision', 'duplicatePrompt', 'insertTrainingRun',
  'insertAuthProfile', 'insertEntity', 'insertPersona',
  'insertSkill', 'insertSkillExecution', 'recordModelUsage', 'saveApprovalAiRefinementRule',
  'enqueueSyncOutbox',
]);

// The SYNC direct tap (direct-shadow.js) has no primary result, so a forwarded-id
// op must carry its id as args[1] (callers hand-append it: `[input, id]`). When
// that id is absent the Postgres mirror mints its own id and silently drifts from
// SQLite — exactly the failure the forwarding bridge exists to prevent. Pure
// predicate so the tap can surface the drift as a loud warn-once, and it is unit
// testable without a console. Un-tapped ops never reach here, so no false alarms.
function missingForwardedId(name, args = []) {
  return FORWARDED_ID_OPS.has(name) && (args.length < 2 || args[1] == null);
}

function allowIncludes(allow, name) {
  if (allow === '*') return true;
  return Array.isArray(allow) && (allow.includes('*') || allow.includes(name));
}

function shadowWriteArgs(ctx, args = [], primaryResult) {
  switch (ctx && ctx.name) {
    case 'createPrompt':
    case 'createFolder':
    case 'createTemplate':
    case 'createChain':
    case 'createReview':
    case 'addReviewComment':
    case 'upsertAutoApproval':
    case 'createHook':
    case 'upsertApprovalRule':
    // These return the id VALUE directly (a number, or for insertTrainingRun the
    // generated id) — forward primaryResult as the id.
    case 'addApprovalDecision':
    case 'duplicatePrompt':
    case 'insertTrainingRun':
      // SQLite returns the row id (a number); forward it so the Postgres row
      // gets the same id, keeping id-based toggle/delete aligned across engines.
      if (primaryResult != null && args.length === 1) return [args[0], primaryResult];
      return args;
    case 'insertKnowledge':
    case 'insertMemory':
    // These return { id } (or a row whose .id is the surrogate id) — forward that id.
    case 'insertAuthProfile':
    case 'insertEntity':
    case 'insertPersona':
    case 'insertSkill':
    case 'insertSkillExecution':
    case 'recordModelUsage':
    case 'saveApprovalAiRefinementRule':
      // SQLite returns { id } (a surrogate id); forward that id.
      if (primaryResult && primaryResult.id && args.length === 1) return [args[0], primaryResult.id];
      return args;
    case 'enqueueSyncOutbox':
      if (primaryResult && primaryResult.seq && args.length === 1) return [primaryResult, primaryResult.seq];
      return args;
    default:
      return args;
  }
}

/*
 * ShadowBackend — decorator over a primary + secondary backend.
 *
 *   writes: primary commits first (it is the source of truth); the secondary
 *           write is best-effort and may NEVER fail or block the caller.
 *   reads:  served from primary; a sampled fraction also runs against the
 *           secondary and is diffed by the op's equality class, logging
 *           divergences to a ParityLogger.
 *
 * Read comparison runs off the response path so it adds no latency to the
 * caller. For deterministic tests, set { awaitCompare: true } to run it inline,
 * or call await backend.drain() to flush in-flight comparisons.
 */
class ShadowBackend extends StorageBackend {
  constructor({
    primary,
    secondary,
    parity,
    sampleRate = 0.05,
    failMode = 'log',
    awaitCompare = false,
    executor = null,
    executorOptions = {},
    recheckMs = 500,
    recheckAttempts = 5,
    parityDetailMode = 'hash',
    compareSelf = false,
    deferKey = true,
    divergenceLogRateLimitMs = 60 * 1000,
    durableOps = [...FORWARDED_ID_OPS],
  } = {}) {
    super();
    if (!primary || !secondary) {
      throw new Error('ShadowBackend requires both primary and secondary backends');
    }
    this.primary = primary;
    this.secondary = secondary;
    this.parity = parity;
    this.sampleRate = sampleRate;
    this.failMode = failMode; // 'log' | 'alert'
    this.awaitCompare = awaitCompare;
    this.recheckMs = Math.max(0, Math.min(Number(recheckMs) || 0, 60 * 1000));
    this.recheckAttempts = Math.max(1, Math.min(Math.trunc(Number(recheckAttempts)) || 5, 20));
    this.parityDetailMode = parityDetailMode === 'values' ? 'values' : 'hash';
    this.compareSelf = compareSelf === true;
    this.deferKey = deferKey !== false;
    this.divergenceLogRateLimitMs = Math.max(0, Math.min(Number(divergenceLogRateLimitMs) || 0, 24 * 60 * 60 * 1000));
    this.durableOps = durableOps == null ? [...FORWARDED_ID_OPS] : durableOps;
    this._lastDivergenceLogAt = new Map();
    this._lastWriteAt = new Map();
    this._pendingRechecks = new Set();
    const providedOnDrop = executorOptions && executorOptions.onDrop;
    const providedOnError = executorOptions && executorOptions.onError;
    this._reportError = executorOptions && typeof executorOptions.reportError === 'function'
      ? executorOptions.reportError
      : null;
    this._executor = executor || new ShadowExecutor({
      ...(executorOptions || {}),
      onDrop: (rec, taskOpts) => {
        this._recordExecutorMetric('executor_drop', taskOpts, rec);
        if (typeof providedOnDrop === 'function') providedOnDrop(rec, taskOpts);
      },
      onError: (e, taskOpts, rec) => {
        const phase = e && e.code === 'SHADOW_TASK_TIMEOUT' ? 'executor_timeout' : 'executor_error';
        this._recordExecutorMetric(phase, taskOpts, rec);
        if (typeof providedOnError === 'function') providedOnError(e, taskOpts, rec);
      },
    });
    // Live parity stats — the denominator the promotion gate needs (the parity
    // log only records divergences, not total comparisons).
    this.stats = {
      reads: 0,
      writes: 0,
      compares: 0,
      mismatches: 0,
      transientMismatches: 0,
      hotKeyMismatches: 0,
      readErrors: 0,
      writeErrors: 0,
      taskFailures: 0,
      outboxBookkeepingFailures: 0,
    };
  }

  async init(opts) {
    if (this.primary.init) await this.primary.init(opts);
    if (this.secondary.init) await this.secondary.init(opts);
  }

  async close() {
    await this.drain();
    if (this.primary.close) await this.primary.close();
    if (this.secondary.close) await this.secondary.close();
    if (this.parity && typeof this.parity.close === 'function') await this.parity.close();
  }

  async run(ctx, ...args) {
    // Global boot/shutdown suppression: commit the primary (source of truth)
    // but skip ALL secondary mirroring + parity bookkeeping so the shadow
    // firehose can't compete with boot/shutdown work on the main event loop.
    const suppressed = isShadowSuppressed();
    const primaryPhase = ctx && ctx.kind === 'write' ? 'primary_write' : 'primary_read';
    const primaryStart = monotonicNow();
    let p;
    let primaryMs;
    try {
      p = await this.primary.run(ctx, ...args); // truth commits first
      if (suppressed) return p;
      primaryMs = elapsedMs(primaryStart);
    } catch (e) {
      if (suppressed) throw e;
      const ms = elapsedMs(primaryStart);
      if (this.awaitCompare) await this._metric(ctx, primaryPhase, ms, { error: true });
      else this._track(() => this._metric(ctx, primaryPhase, ms, { error: true }), { label: `${ctx && ctx.name}:primary-error-metric`, metricCtx: ctx });
      throw e;
    }

    if (ctx && ctx.kind === 'write') {
      const key = this.deferKey ? orderingKey(ctx, args) : identityKey(ctx, args);
      this._stampWriteKey(key);
      const work = async () => {
        await this._metric(ctx, primaryPhase, primaryMs);
        await this._coverage(ctx, { source: 'shadow', implemented: true, shadowed: true });
        await this._bump(ctx, 'writes');
        await this._secondaryWrite(ctx, args, p);
      };
      if (this.awaitCompare) await work();
      else this._track(work, { key, label: `${ctx.name}:shadow-write`, metricCtx: ctx });
      return p;
    }
    // read
    const key = this.deferKey ? orderingKey(ctx, args) : identityKey(ctx, args);
    const sampled = this._sample();
    const snapshotAt = Date.now();
    const work = async () => {
      await this._metric(ctx, primaryPhase, primaryMs);
      await this._coverage(ctx, { source: 'shadow', implemented: true, shadowed: true });
      await this._bump(ctx, 'reads');
      if (sampled) await this._compareRead(ctx, args, p, { key, snapshotAt });
    };
    if (this.awaitCompare) await work();
    else this._track(work, { key, label: `${ctx.name}:shadow-read`, metricCtx: ctx });
    return p;
  }

  async transaction(ops) {
    const suppressed = isShadowSuppressed();
    const txCtx = { name: 'transaction', kind: 'write', equality: 'exact' };
    const primaryStart = monotonicNow();
    let p;
    let primaryMs;
    try {
      p = await this.primary.transaction(ops);     // atomic on truth, commits first
      if (suppressed) return p;
      primaryMs = elapsedMs(primaryStart);
    } catch (e) {
      if (suppressed) throw e;
      const ms = elapsedMs(primaryStart);
      if (this.awaitCompare) await this._metric(txCtx, 'primary_tx', ms, { error: true, count: Array.isArray(ops) ? ops.length : 1 });
      else this._track(() => this._metric(txCtx, 'primary_tx', ms, { error: true, count: Array.isArray(ops) ? ops.length : 1 }), { label: 'transaction:primary-error-metric', metricCtx: txCtx });
      throw e;
    }
    for (const op of (Array.isArray(ops) ? ops : [])) {
      this._stampWriteKey(identityKey(op, (op && op.args) || []));
    }
    const work = async () => {
      await this._metric(txCtx, 'primary_tx', primaryMs, {
        count: Array.isArray(ops) ? ops.length : 1,
      });
      await Promise.all((Array.isArray(ops) ? ops : []).map((op) => this._bump(op, 'writes')));
      await this._secondaryTransaction(ops);
    };
    if (this.awaitCompare) await work();
    else this._track(work, { key: 'transaction', label: 'transaction:shadow-write', metricCtx: txCtx });
    return p;
  }

  async _secondaryTransaction(ops) {
    const start = monotonicNow();
    const ctx = { name: 'transaction', kind: 'write', equality: 'exact' };
    const durable = Array.isArray(ops) && ops.some((op) => allowIncludes(this.durableOps, op && op.name));
    let outboxId = durable ? await this._outbox(ctx, [ops], { source: 'shadow', transaction: true }) : null;
    try {
      await this.secondary.transaction(ops);
      await this._outboxDone(outboxId);
      await this._metric(ctx, 'secondary_tx', elapsedMs(start), { count: Array.isArray(ops) ? ops.length : 1 });
    } catch (e) {
      await this._metric(ctx, 'secondary_tx', elapsedMs(start), { error: true, count: Array.isArray(ops) ? ops.length : 1 });
      await this._bump(ctx, 'writeErrors');
      if (!outboxId) outboxId = await this._outbox(ctx, [ops], { source: 'shadow', transaction: true, lazyFailure: true });
      await this._outboxError(outboxId, e);
      await this._log(ctx, { kind: 'tx-error', error: e.message });
    }
  }

  async _secondaryWrite(ctx, args, primaryResult) {
    const start = monotonicNow();
    const secondaryArgs = shadowWriteArgs(ctx, args, primaryResult);
    const durable = allowIncludes(this.durableOps, ctx && ctx.name);
    let outboxId = durable ? await this._outbox(ctx, secondaryArgs, { source: 'shadow' }) : null;
    try {
      await this.secondary.run(ctx, ...secondaryArgs);
      await this._outboxDone(outboxId);
      await this._metric(ctx, 'secondary_write', elapsedMs(start));
    } catch (e) {
      await this._metric(ctx, 'secondary_write', elapsedMs(start), { error: true });
      await this._bump(ctx, 'writeErrors');
      if (!outboxId) outboxId = await this._outbox(ctx, secondaryArgs, { source: 'shadow', lazyFailure: true });
      await this._outboxError(outboxId, e);
      await this._log(ctx, { kind: 'write-error', argsHash: hashArgs(secondaryArgs), error: e.message });
    }
  }

  async replayOutbox(opts = {}) {
    return replayOutbox({
      parity: this.parity,
      backend: this.secondary,
      source: opts.source || 'shadow',
      op: opts.op,
      status: opts.status || 'error',
      due: opts.due !== false,
      limit: opts.limit,
      maxAttempts: opts.maxAttempts,
      runner: opts.runner,
      staleCheck: opts.staleCheck,
    });
  }

  async _compareRead(ctx, args, primaryResult, opts = {}) {
    let s;
    const secondaryStart = monotonicNow();
    try {
      s = this.compareSelf ? await this.primary.run(ctx, ...args) : await this.secondary.run(ctx, ...args);
      await this._metric(ctx, 'secondary_read', elapsedMs(secondaryStart));
      await this._bump(ctx, 'compares');
    } catch (e) {
      await this._metric(ctx, 'secondary_read', elapsedMs(secondaryStart), { error: true });
      await this._bump(ctx, 'readErrors');
      await this._log(ctx, { kind: 'read-error', argsHash: hashArgs(args), error: e.message });
      return;
    }

    const compareStart = monotonicNow();
    try {
      const verdict = compare(ctx.equality, primaryResult, s, { idKey: ctx.idKey, detailMode: this.parityDetailMode });
      await this._metric(ctx, 'compare', elapsedMs(compareStart));
      if (!verdict.ok) {
        await this._bump(ctx, 'transientMismatches');
        if (!this.awaitCompare) {
          this._scheduleReadRecheck(ctx, args, primaryResult, verdict, opts);
          return;
        }
        const persistent = await this._recheckReadMismatch(ctx, args, primaryResult, verdict, opts);
        if (!persistent) return;
        if (persistent.hot || this._writeAfter(opts.key || identityKey(ctx, args), opts.snapshotAt)) {
          await this._bump(ctx, 'hotKeyMismatches');
          return;
        }
        const finalVerdict = persistent.verdict || verdict;
        await this._bump(ctx, 'mismatches');
        await this._logDivergence(ctx, args, finalVerdict);
      }
    } catch (e) {
      await this._metric(ctx, 'compare', elapsedMs(compareStart), { error: true });
      await this._bump(ctx, 'readErrors');
      await this._log(ctx, { kind: 'read-error', argsHash: hashArgs(args), error: e.message });
    }
  }

  async _recheckReadMismatch(ctx, args, primaryResult, firstVerdict, opts = {}) {
    let lastVerdict = firstVerdict;
    for (let attempt = 1; attempt <= this.recheckAttempts; attempt++) {
      await delayMs(this.recheckMs);
      const outcome = await this._readRecheckAttempt(ctx, args, primaryResult);
      if (!outcome) return null;
      if (outcome.verdict) lastVerdict = outcome.verdict;
    }
    if (this._writeAfter(opts.key || identityKey(ctx, args), opts.snapshotAt)) return { hot: true, verdict: lastVerdict };
    return { verdict: lastVerdict };
  }

  _scheduleReadRecheck(ctx, args, primaryResult, firstVerdict, opts = {}) {
    const key = opts.key || identityKey(ctx, args || []);
    let lastVerdict = firstVerdict;
    const startedAt = Date.now();
    const maxWallMs = Math.max(this.recheckMs, 5000);
    const pending = new Promise((resolve, reject) => {
      const scheduleAttempt = (attempt) => {
        const timer = setTimeout(() => {
          this._executor.chainAfterKey(key, () => this._readRecheckAttempt(ctx, args, primaryResult), {
            key,
            label: `${ctx.name}:recheck`,
            metricCtx: ctx,
          }).then((outcome) => {
            if (!outcome) {
              resolve(null);
              return;
            }
            if (outcome.verdict) lastVerdict = outcome.verdict;
            if (attempt >= this.recheckAttempts || Date.now() - startedAt >= maxWallMs) {
              resolve({ verdict: lastVerdict });
              return;
            }
            scheduleAttempt(attempt + 1);
          }, reject);
        }, this.recheckMs);
        if (typeof timer.unref === 'function') timer.unref();
      };
      scheduleAttempt(1);
    }).then(async (persistent) => {
      if (!persistent) return;
      if (this._writeAfter(key, opts.snapshotAt || startedAt)) {
        await this._bump(ctx, 'hotKeyMismatches');
        return;
      }
      const finalVerdict = persistent.verdict || firstVerdict;
      await this._bump(ctx, 'mismatches');
      await this._logDivergence(ctx, args, finalVerdict);
    }).catch(async (e) => {
      await this._bump(ctx, 'readErrors');
      await this._log(ctx, { kind: 'read-error', argsHash: hashArgs(args), error: e && e.message ? e.message : String(e), phase: 'recheck' });
    });
    this._pendingRechecks.add(pending);
    pending.finally(() => this._pendingRechecks.delete(pending)).catch(() => { /* expected: derived recheck-cleanup tail — it re-raises only a rejection of `pending`'s own .catch handler above (read-error already bumped into stats.readErrors); `pending` itself is returned to the caller */ });
    return pending;
  }

  async _readRecheckAttempt(ctx, args, fallbackPrimaryResult) {
    let primaryResult = fallbackPrimaryResult;
    const primaryStart = monotonicNow();
    try {
      primaryResult = await this.primary.run(ctx, ...args);
      await this._metric(ctx, 'primary_read_recheck', elapsedMs(primaryStart));
    } catch (e) {
      await this._metric(ctx, 'primary_read_recheck', elapsedMs(primaryStart), { error: true });
      await this._bump(ctx, 'readErrors');
      await this._log(ctx, { kind: 'read-error', argsHash: hashArgs(args), error: e.message, phase: 'primary-recheck' });
    }

    let s;
    const secondaryStart = monotonicNow();
    try {
      s = this.compareSelf ? await this.primary.run(ctx, ...args) : await this.secondary.run(ctx, ...args);
      if (this.compareSelf) s = jsonControlClone(s);
      await this._metric(ctx, 'secondary_read_recheck', elapsedMs(secondaryStart));
    } catch (e) {
      await this._metric(ctx, 'secondary_read_recheck', elapsedMs(secondaryStart), { error: true });
      await this._bump(ctx, 'readErrors');
      await this._log(ctx, { kind: 'read-error', argsHash: hashArgs(args), error: e.message, phase: 'recheck' });
      return { verdict: null };
    }

    const compareStart = monotonicNow();
    try {
      const verdict = compare(ctx.equality, primaryResult, s, { idKey: ctx.idKey, detailMode: this.parityDetailMode });
      await this._metric(ctx, 'compare_recheck', elapsedMs(compareStart));
      return verdict.ok ? null : { verdict };
    } catch (e) {
      await this._metric(ctx, 'compare_recheck', elapsedMs(compareStart), { error: true });
      await this._bump(ctx, 'readErrors');
      await this._log(ctx, { kind: 'read-error', argsHash: hashArgs(args), error: e.message, phase: 'recheck' });
      return { verdict: null };
    }
  }

  _shouldLogDivergence(ctx, args) {
    if (!this.divergenceLogRateLimitMs) return true;
    const key = `${ctx && ctx.name}:${identityKey(ctx, args) || hashArgs(args) || 'unknown'}`;
    const now = Date.now();
    const last = this._lastDivergenceLogAt.get(key) || 0;
    if (now - last < this.divergenceLogRateLimitMs) return false;
    this._lastDivergenceLogAt.set(key, now);
    if (this._lastDivergenceLogAt.size > 10000) {
      for (const [k, ts] of this._lastDivergenceLogAt) {
        if (now - ts > this.divergenceLogRateLimitMs) this._lastDivergenceLogAt.delete(k);
      }
    }
    return true;
  }

  async _logDivergence(ctx, args, verdict) {
    if (!this._shouldLogDivergence(ctx, args)) return;
    await this._log(ctx, {
      kind: 'read-divergence',
      argsHash: hashArgs(args),
      reason: verdict.reason || 'values differ',
      overlap: verdict.overlap,
      diff: verdict.diff,
      rechecked: true,
    });
  }

  async _log(ctx, detail) {
    if (!this.parity || typeof this.parity.log !== 'function') return;
    try { await this.parity.log(ctx, detail); } catch (error) { this._reportError?.('parity-log', error, { kind: detail && detail.kind, op: ctx && ctx.name }); }
  }

  async _coverage(ctx, detail = {}) {
    if (!this.parity || typeof this.parity.recordCoverage !== 'function') return;
    try {
      await this.parity.recordCoverage(ctx, {
        source: detail.source || 'shadow',
        implemented: detail.implemented !== false,
        shadowed: detail.shadowed !== false,
      });
    } catch (error) { this._reportError?.('parity-coverage', error, { op: ctx && ctx.name }); }
  }

  async _outbox(ctx, args, opts = {}) {
    if (!this.parity || typeof this.parity.enqueueOutbox !== 'function') return null;
    try {
      return await this.parity.enqueueOutbox(ctx, args, opts);
    } catch (error) {
      this.stats.outboxBookkeepingFailures += 1;
      this._reportError?.('outbox-bookkeeping', error, { operation: 'enqueue', label: ctx?.name || '' });
      return null;
    }
  }

  async _outboxDone(id) {
    if (!id || !this.parity) return;
    if (typeof this.parity.deleteOutbox === 'function') {
      try {
        await this.parity.deleteOutbox(id);
        return;
      } catch (error) {
        this.stats.outboxBookkeepingFailures += 1;
        this._reportError?.('outbox-bookkeeping', error, { operation: 'delete' });
      }
    }
    if (typeof this.parity.markOutbox !== 'function') return;
    try {
      await this.parity.markOutbox(id, 'done');
    } catch (error) {
      this.stats.outboxBookkeepingFailures += 1;
      this._reportError?.('outbox-bookkeeping', error, { operation: 'mark-done' });
    }
  }

  async _outboxError(id, e) {
    if (!id || !this.parity || typeof this.parity.markOutbox !== 'function') return;
    try {
      await this.parity.markOutbox(id, 'error', { error: e && e.message });
    } catch (error) {
      this.stats.outboxBookkeepingFailures += 1;
      this._reportError?.('outbox-bookkeeping', error, { operation: 'mark-error' });
    }
  }

  _bump(ctx, field, count = 1) {
    this.stats[field] = (this.stats[field] || 0) + count;
    return this._record(ctx, field, count);
  }

  async _record(ctx, field, count) {
    if (!this.parity || typeof this.parity.record !== 'function') return;
    try { await this.parity.record(ctx, field, count, { source: 'shadow' }); } catch (error) { this._reportError?.('parity-stat', error, { field, op: ctx && ctx.name }); }
  }

  async _metric(ctx, phase, ms, opts = {}) {
    if (!this.parity || typeof this.parity.recordMetric !== 'function') return;
    try {
      await this.parity.recordMetric(ctx, {
        source: 'shadow',
        phase,
        ms,
        error: opts.error === true,
        count: opts.count || 1,
        pending: this._executor.depth,
      });
    } catch (error) { this._reportError?.('parity-metric', error, { phase, op: ctx && ctx.name }); }
  }

  _executorMetricCtx(opts = {}) {
    if (opts.metricCtx && opts.metricCtx.name) return opts.metricCtx;
    const label = opts.label ? String(opts.label) : '';
    const name = label.split(':')[0] || 'shadow_executor';
    return { name, kind: 'write', equality: 'exact' };
  }

  _recordExecutorMetric(phase, opts = {}, rec = {}) {
    if (!this.parity || typeof this.parity.recordMetric !== 'function') return;
    try {
      const durationMs = Number(rec && rec.durationMs);
      const timeoutMs = Number(rec && rec.timeoutMs);
      const ms = Number.isFinite(durationMs) ? durationMs : (Number.isFinite(timeoutMs) ? timeoutMs : 0);
      const depthValue = rec && rec.depth == null ? this._executor.depth : rec && rec.depth;
      const depth = Math.max(0, Math.trunc(Number(depthValue) || 0));
      Promise.resolve(this.parity.recordMetric(this._executorMetricCtx(opts), {
        source: 'shadow',
        phase,
        ms,
        error: true,
        count: 1,
        pending: depth,
        maxPending: depth,
      })).catch((error) => {
        this._reportError?.('parity-metric', error, { phase, executor: true });
      });
    } catch (error) {
      this._reportError?.('parity-metric', error, { phase, executor: true, sync: true });
    }
  }

  _sample() {
    if (this.sampleRate >= 1) return true;
    if (this.sampleRate <= 0) return false;
    return Math.random() < this.sampleRate;
  }

  _track(task, opts = {}) {
    return this._executor.schedule(task, opts).catch((error) => {
      this.stats.taskFailures += 1;
      this._reportError?.('task-failure', error, { label: opts.label || '', lane: opts.lane || '' });
    });
  }

  _stampWriteKey(key) {
    if (!key) return;
    const now = Date.now();
    this._lastWriteAt.set(key, now);
    if (this._lastWriteAt.size > 10000) {
      const cutoff = now - 10 * 60 * 1000;
      for (const [k, ts] of this._lastWriteAt) {
        if (ts < cutoff) this._lastWriteAt.delete(k);
      }
    }
  }

  _writeAfter(key, snapshotAt) {
    if (!key || !snapshotAt) return false;
    const ts = this._lastWriteAt.get(key) || 0;
    return ts >= snapshotAt;
  }

  // Flush all in-flight secondary writes / read comparisons. Used at close() and
  // by tests to make the parity log deterministic.
  async drain() {
    await this._executor.drain({ timeoutMs: 0 });
    await Promise.allSettled([...this._pendingRechecks]);
    await this._executor.drain({ timeoutMs: 0 });
  }
}

module.exports = {
  ShadowBackend,
  hashArgs,
  identityKey,
  orderingKey,
  shadowWriteArgs,
  missingForwardedId,
  FORWARDED_ID_OPS,
};
