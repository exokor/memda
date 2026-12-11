'use strict';

// The DEBUGGER session's effects — the three things lib/oneoff/spawn.js needs to open a top-level
// session that commits in a worktree and lands through the merge queue.
//
// WHY A TOP-LEVEL ONE-OFF, NOT A DELEGATE WORKER. A delegate worker cannot commit and createWorkerSession
// refuses a call with no live parent lead (caller_unresolved/no_caller). The debugger must land a fix,
// so it is an automatic top-level root — the landing red-fixer's shape, not the delegate's.
//
// THE PICK IS THE QUEUE POLICY MODEL, NEVER A DELEGATE PREFERENCE. The
// session is created INSIDE lib/queue-session-policy.js `runAutomaticRoot`, so it IS an automatic
// queue root and the rule governs its launch exactly as it governs the fleet resolver's: claude →
// the policy model, codex → the policy model, and nothing else. `resolvePick` reads that model from its
// ONE owner, lib/queue-session-policy.js `nativeModel` (the module that holds NATIVE_MODELS) — so no
// model id literal is written here and no delegate preference (`resolveSubagentPick`) is ever
// read. An ignored preference read would only add a Memda outage dependence to every debugger launch.
//
// The session is created through the prepared-create path (handleCreatePrepared) inside
// runAutomaticRoot — the one-off door's own scope — with the brief as the CLI's positional prompt
// operand. A native pick rides `--model`; the ROUTED lane is GONE. An automatic queue root REFUSES
// `_launchLeadRoute` outright (lib/queue-session-policy.js:204 throws `queue_model_unproven`).

const crypto = require('node:crypto');
const { launchPromptArgv } = require('./agent-capabilities');
// The policy models live in exactly one place, lib/queue-session-policy.js
// `NATIVE_MODELS`; `nativeModel` reads them, and the fleet resolver's `queuePolicyModel` walks the same
// chain — so the two resolvers cannot disagree on a model. Reading the ONE owner here (rather than
// copying a literal) is what keeps that true for this file. Deliberately NOT importing the fleet
// resolver's private helpers: lib/fleet-resolver-effects.js exports ONLY createResolverEffects (its own
// test pins that), so this file imports the shared owner module instead of widening that surface.
// The deterministic `source` label every queue-policy pick carries (the fleet resolver's own value).
const { nativeModel } = require('./queue-session-policy');
const QUEUE_POLICY_SOURCE = 'queue_policy';

/** The debugger runs in the claude vendor slot, always. The MODEL is the queue policy's. */
const AGENT = 'claude';
/** The prepared-create namespace the resolver lane uses; a debugger worktree is the same shape. */
const WORKTREE_NAMESPACE = 'claude';
/** The diagnostic reader's row cap (db/parts/08-migrate-to-2.js#listSessionDiagnostics clamps to ≤500). */
const DIAGNOSTIC_LIMIT = 50;
/**
 * The diagnostic events a refused prepared-create records, most-specific first. The refusal is
 * recorded ONLY as a session diagnostic — `queue-launch-refused` at
 * lib/session-create/provider-process/parts/02-create-provider.js:129 (the `nativePreSpawnFence` catch)
 * and `session-create-rollback` at lib/session-create/prepared.js:485 — so these two names are the
 * whole vocabulary this reader understands.
 */
const REFUSAL_EVENTS = ['queue-launch-refused', 'session-create-rollback'];

function stringOf(value) {
  return value === undefined || value === null ? '' : String(value);
}

function typedError(code, message) {
  const error = new Error(message || code);
  error.code = code;
  return error;
}

/**
 * The most specific refusal code the rows carry, or '' when none does. Both diagnostics readers spread
 * the writer's `details` at the top level (db/parts/08-migrate-to-2.js#listSessionDiagnostics and the
 * in-memory ring, server/parts/01-ws-outbound.js), so the code is simply `row.code`. Rows come
 * oldest-first from both, so the LAST match per event is the latest. `queue-launch-refused` is
 * preferred over the generic `session-create-rollback`.
 */
function pickRefusalCode(rows) {
  const list = Array.isArray(rows) ? rows : [];
  for (const event of REFUSAL_EVENTS) {
    for (let i = list.length - 1; i >= 0; i -= 1) {
      const row = list[i];
      if (row && typeof row === 'object' && row.event === event && row.code) return stringOf(row.code);
    }
  }
  return '';
}

/**
 * The real refusal code for a create that resolved without a session. The reason lives only in
 * session diagnostics, and the DURABLE write is BATCHED (server/parts/01-ws-outbound.js `_diagBatcher`
 * flushes off-thread every ~1.5 s), so the durable reader can miss a row this process just wrote — the
 * in-memory ring (`S.sessionDiagnostics`, recorded synchronously AHEAD of the batcher) is the
 * read-through that answers immediately. Both sources are consulted, most-specific first, and BOTH are
 * best-effort: this only LABELS an existing failure, so a missing dep or a reader that throws must
 * never mask or replace the `session_start_failed` failure itself. HANDLE.
 */
function readRefusalCode(server, sessionId) {
  try {
    const rows = [];
    if (typeof server.listSessionDiagnostics === 'function') {
      const durable = server.listSessionDiagnostics(sessionId, DIAGNOSTIC_LIMIT);
      if (Array.isArray(durable)) rows.push(...durable);
    }
    if (server.sessionDiagnostics && typeof server.sessionDiagnostics.get === 'function') {
      const ring = server.sessionDiagnostics.get(sessionId);
      if (Array.isArray(ring)) rows.push(...ring);
    }
    return pickRefusalCode(rows);
  } catch {
    /* expected: the refusal code is a label on the create failure, never the failure -- a reader that
       throws (or a diagnostics store that is down) keeps today's message and masks nothing */
    return '';
  }
}

/**
 * The branch/worktree names for one debugger attempt. PURE, so the family pattern in
 * lib/oneoff/families.js and the name the spawner writes can never drift.
 *
 * @param {{key?: string, attempt?: number}} input
 * @returns {{hash16: string, worktreeName: string, branchName: string}}
 */
function debuggerNames({ key = '', attempt = 1 } = {}) {
  const hash16 = crypto.createHash('sha256').update(stringOf(key) || 'self-restart-incident').digest('hex').slice(0, 16);
  const n = Number(attempt);
  const suffix = `a${Number.isSafeInteger(n) && n > 0 ? n : 1}`;
  return { hash16, worktreeName: `fix-self-restart-${hash16}-${suffix}`, branchName: `fix/self-restart-${hash16}-${suffix}` };
}

/**
 * createSelfRestartAgentEffects(server) → { resolvePick, createSession, prepareWorkspace, debuggerNames }
 *
 * @param {object} server  every member a function (a test supplies fakes and never touches CTM):
 *   handleCreatePrepared  the prepared-create entry point (server/parts/34-api-resume.js)
 *   getSession            the process-local session reader, for the create assertion
 *   randomUUID            () => string
 *   queuePolicy           lib/queue-session-policy.js (optional; the automatic-root scope)
 *   listSessionDiagnostics  the db module's durable session-diagnostics reader (optional)
 *   sessionDiagnostics    the in-memory ring buffer, `.get(sessionId)` (optional; read-through)
 * @param {{runGit?: Function}} [opts]  the async git runner used for the one branch rename
 */
function createSelfRestartAgentEffects(server = {}, { runGit = null } = {}) {
  const s = server || {};
  const gitRunner = typeof runGit === 'function' ? runGit : null;

  /**
   * The debugger is an AUTOMATIC QUEUE ROOT, so its model is
   * the QUEUE POLICY for its agent — nothing else, and no delegate preference is read. The fleet
   * resolver's own helpers supply the policy model and its argv, so this file holds no model id
   * literal and stays a pure, server-free resolution.
   */
  async function resolvePick() {
    const model = nativeModel(AGENT);
    return { agent: AGENT, lane: 'native', model, routeId: '', source: QUEUE_POLICY_SOURCE, argv: ['--model', model] };
  }

  /**
   * A fresh worktree, then force the branch name to EXACTLY `fix/self-restart-<hash16>-a<n>` (the
   * reaper classifies that name — lib/oneoff/families.js). A rename that fails removes the worktree it
   * was renaming, so a failed attempt never leaks one per pass (the fixer's own lesson).
   */
  async function prepareWorkspace({ repoRoot, baseRef = 'main', worktreeName, branchName, key, attempt } = {}) {
    const names = debuggerNames({ key, attempt });
    const treeName = stringOf(worktreeName) || names.worktreeName;
    const branch = stringOf(branchName) || names.branchName;
    const id = (typeof s.randomUUID === 'function' ? s.randomUUID() : crypto.randomUUID());
    const workspace = await s.prepareCreatedSessionWorkspace(
      { id, cwd: repoRoot, title: treeName },
      { cwd: repoRoot, baseRef, worktreeName: treeName, branchName: branch, namespace: WORKTREE_NAMESPACE },
    );
    const cwd = workspace && workspace.cwd ? stringOf(workspace.cwd) : '';
    if (!cwd) throw typedError('workspace_failed', 'prepareWorkspace returned no worktree path');
    if (branch && gitRunner) {
      const current = String(await gitRunner(['rev-parse', '--abbrev-ref', 'HEAD'], { cwd }) || '').trim();
      if (current !== branch) {
        try {
          await gitRunner(['branch', '-m', branch], { cwd });
        } catch (error) {
          // HANDLE (rollback + rethrow): the worktree and its temp branch go, then the ORIGINAL error
          // is what the caller sees — the door records `spawn_failed:<code>` on the ledger row.
          try {
            await gitRunner(['worktree', 'remove', '--force', cwd], { cwd: repoRoot });
          } catch (cleanupError) {
            // REPORT: a rollback failure is a real leak; it is named, never allowed to replace the throw.
            /* eslint-disable-next-line no-console */
            console.warn(`[self-restart-agent] worktree rollback failed: ${(cleanupError && cleanupError.message) || cleanupError}`);
          }
          throw error;
        }
      }
    }
    return { cwd, branch };
  }

  /**
   * The prepared create, inside the automatic-root scope, with the brief as the CLI's positional
   * prompt operand (last, never preceded by `--`). The pick is always a NATIVE queue-policy
   * pick (resolvePick), so the model rides `--model`; the routed lane is gone — an automatic queue root
   * refuses `_launchLeadRoute` (lib/queue-session-policy.js:204, `queue_model_unproven`).
   */
  async function createSession({ cwd, agent, model, title, argv, prompt, pick } = {}) {
    if (!stringOf(prompt)) throw typedError('prompt_required', 'a debugger session needs its brief as the launch prompt');
    const pickView = pick && typeof pick === 'object' ? pick : null;
    const modelValue = pickView && stringOf(pickView.model) ? stringOf(pickView.model) : stringOf(model);
    const modelArgv = Array.isArray(argv) && argv.length ? argv : (modelValue ? ['--model', modelValue] : []);
    const args = [...modelArgv, ...launchPromptArgv(AGENT, prompt)];
    const id = (typeof s.randomUUID === 'function' ? s.randomUUID() : crypto.randomUUID());
    const queuePolicy = s.queuePolicy || require('./queue-session-policy');
    await queuePolicy.runAutomaticRoot({ sessionId: id, agent: AGENT }, async () => {
      await s.handleCreatePrepared(null, {
        id,
        title,
        label: title,
        titleIntent: 'default',
        cmd: AGENT,
        args,
        cwd,
        agentType: AGENT,
        model_id: modelValue,
      });
      const created = typeof s.getSession === 'function' ? s.getSession(id) : null;
      if (!created) {
        // The created-null case is the queue policy's fail-closed refusal — surface its
        // REAL code from the session diagnostics instead of a bare "was not created".
        const refusalCode = readRefusalCode(s, id);
        const error = typedError('session_start_failed',
          `session ${id} was not created${refusalCode ? ` (${refusalCode})` : ''}`);
        if (refusalCode) error.refusalCode = refusalCode;
        throw error;
      }
      if (created._startupPersistence && await created._startupPersistence !== true) {
        throw typedError('queue_origin_persistence_failed', 'Queue root persistence failed.');
      }
    });
    return { sessionId: id, lane: 'native', model: modelValue, routeId: '' };
  }

  return { resolvePick, createSession, prepareWorkspace, debuggerNames };
}

module.exports = {
  createSelfRestartAgentEffects,
  debuggerNames,
  AGENT,
  WORKTREE_NAMESPACE,
};
