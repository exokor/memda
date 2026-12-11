'use strict';

// THE DOOR — the one function allowed to create a session on landing's behalf.
//
// WHY A DOOR. Today two modules spawn their own sessions and each stamps its own bookkeeping
// afterwards (lib/landing-fix-sessions.js writes a `fixer` stamp per request, lib/fleet-resolver.js
// writes resolver.json); a crash in between leaves a session nobody owns — the hole this door closes.
// Every spawner therefore calls THIS function, which writes the intent row FIRST and binds the session
// identity after the create returns. `bin/oneoff-door-lint.js` enforces the "no second door" half.
//
// ORDER (a test is a spy over it):
//   ledger.intent → effects.prepareWorkspace → effects.resolvePick → effects.createSession → ledger.bind
//
// FAILURE: any throw AFTER the intent row was written ends that row `dropped` with
// `spawn_failed:<code>`, then rethrows — the caller keeps its own error handling, and the ledger never
// keeps a `spawning` row for a spawn that is over (the 5-minute sweep is for a CRASH, not a throw).
//
// NO LEDGER, NO STAMPS. `ledger` may be null: the door then runs the effects without writing anything.
// That is the unit-test seam only (the existing fixer/resolver suites drive the tick with fake effects
// and no database); production wiring (lib/api/fleet.js) always passes a ledger.

const { ONEOFF_HARD_CAP_MS } = require('./constants');

function typedError(code, message) {
  const error = new Error(message || code);
  error.code = code;
  return error;
}

function stringOf(value) {
  return value === undefined || value === null ? '' : String(value);
}

/** The `spawn_failed:<code>` suffix: a typed error's code, else its name, else the literal `error`. */
function spawnFailureCode(error) {
  const code = error && (error.code || error.name);
  return stringOf(code) || 'error';
}

function effectOf(effects, name) {
  const fn = effects && effects[name];
  if (typeof fn !== 'function') throw new Error(`one-off spawn effects are missing ${name}`);
  return fn;
}

/**
 * Create one session through the door.
 *
 * @param {object} spec
 *   family           'red_fixer' | 'fleet_resolver' | 'adopted'
 *   workKind         'fix_request' | 'sync_job' | 'unknown'
 *   workKeys         the work items this attempt serves (fix-request ids, or ['<base>..<tip>'])
 *   landingRoot      `<git common dir>/landing`
 *   repoRoot         the checkout the worktree is cut from
 *   baseRef          the branch the worktree is based on (default 'main')
 *   worktreeName     the worktree DIRECTORY name
 *   branchName       the branch the attempt works on
 *   title            the session title
 *   label            the work label shown beside the spawner (defaults to `title`)
 *   brief            the launch prompt (the caller's own text; the door never builds one)
 *   agent            the agent to launch (a pick's own `agent` wins when it names one)
 *   key              the work item a naming effect derives its worktree/branch from; an
 *                    effect that does not name its own workspace ignores it. Defaults to workKeys[0]
 *   attempt          the attempt ordinal a naming effect's `-a<n>` suffix reads (default: its own 1)
 *   hardCapMs        the backstop, default ONEOFF_HARD_CAP_MS
 *   ownerInstanceId  the instance that owns the attempt (`''` when the caller has none)
 * @param {{ledger?: object|null, effects: object, logger?: object}} deps
 *   effects  `{prepareWorkspace, resolvePick, createSession}` — the caller's own wired effects.
 *            `createSession` is handed the resolved `pick` object as well as its flattened fields;
 *            an effect that only reads `{cwd, agent, model, title, argv, prompt}` is unaffected.
 *   logger   a console-like sink for the REPORT lines (default console)
 * @returns {Promise<{id: string, ctmSessionId: string, worktreePath: string, branch: string,
 *                    pick: object, workspace: object}>}
 *   `pick` and `workspace` are returned for a caller that keeps its own attempt record (the resolver's
 *   `resolver.json` stores the picked model and its source): they are the SAME objects the effects
 *   returned, so no second resolvePick/read is needed.
 */
async function spawnOneOff(spec = {}, { ledger = null, effects = {}, logger = console } = {}) {
  const source = spec || {};
  const prepareWorkspace = effectOf(effects, 'prepareWorkspace');
  const resolvePick = effectOf(effects, 'resolvePick');
  const createSession = effectOf(effects, 'createSession');
  const family = stringOf(source.family);
  const baseRef = stringOf(source.baseRef) || 'main';
  const agent = stringOf(source.agent) || 'claude';
  const title = stringOf(source.title);
  const label = source.label === undefined || source.label === null ? title : stringOf(source.label);
  const brief = stringOf(source.brief);

  // 1. intent — BEFORE anything is prepared.
  const written = ledger
    ? ledger.intent({
      family,
      workKind: stringOf(source.workKind),
      workKeys: Array.isArray(source.workKeys) ? source.workKeys : [],
      landingRoot: stringOf(source.landingRoot),
      repoRoot: stringOf(source.repoRoot),
      ownerInstanceId: stringOf(source.ownerInstanceId),
      baseRef,
      hardCapMs: source.hardCapMs === undefined ? ONEOFF_HARD_CAP_MS : source.hardCapMs,
      spawner: source.spawner,
      workLabel: label,
    })
    : null;
  const id = written ? stringOf(written.id) : '';

  try {
    // 2. the workspace (the caller's own effect — the fixer symlinks node_modules inside its wrapper).
    const workspace = await prepareWorkspace({
      repoRoot: stringOf(source.repoRoot),
      baseRef,
      worktreeName: stringOf(source.worktreeName),
      branchName: stringOf(source.branchName),
      // An effect that derives its own names (the self-restart debugger's
      // `fix-self-restart-<hash16>-a<n>`) reads them from the work item and the attempt number; a
      // caller that already knows the names passes them above and these are then ignored.
      key: stringOf(source.key) || (Array.isArray(source.workKeys) && source.workKeys.length ? stringOf(source.workKeys[0]) : ''),
      attempt: source.attempt,
    });
    const cwd = workspace && workspace.cwd ? stringOf(workspace.cwd) : '';
    if (!cwd) throw typedError('workspace_failed', 'prepareWorkspace returned no worktree path');

    // 3. the queue-policy pick (never a stored user preference — the effects own that rule).
    const pick = await resolvePick({ agent });

    // 4. the session itself, through the caller's prepared-create effect.
    const created = await createSession({
      cwd,
      agent: pick && pick.agent ? stringOf(pick.agent) : agent,
      model: pick && pick.model ? stringOf(pick.model) : '',
      title,
      argv: pick && Array.isArray(pick.argv) ? pick.argv : [],
      prompt: brief,
      // The RESOLVED pick travels with the create as well as its flattened fields, so an
      // effect whose launch shape depends on the LANE (routed rides `_launchLeadRoute`, native rides
      // `--model`) does not have to re-derive it or guess. It is the same object this door resolved.
      pick: pick || null,
    });
    const ctmSessionId = created && created.sessionId ? stringOf(created.sessionId) : '';
    if (!ctmSessionId) throw typedError('session_start_failed', 'createSession returned no session id');

    const branch = workspace && workspace.branch ? stringOf(workspace.branch) : stringOf(source.branchName);
    // 5. bind — spawning → running, with the identity the caller needs afterwards.
    if (ledger) ledger.bind(id, { ctmSessionId, worktreePath: cwd, branch });
    return { id, ctmSessionId, worktreePath: cwd, branch, pick: pick || null, workspace: workspace || null };
  } catch (error) {
    if (ledger) {
      try {
        ledger.end(id, { state: 'dropped', reason: `spawn_failed:${spawnFailureCode(error)}` });
      } catch (endError) {
        // REPORT: the original spawn failure is what the caller must see. A ledger that cannot record
        // the drop is a real defect (it would strand a `spawning` row), so it is named loudly — but it
        // never replaces the throw the caller's own error handling is built on.
        if (logger && typeof logger.warn === 'function') {
          logger.warn(`[oneoff] could not record spawn_failed:${spawnFailureCode(error)} for ${id}: ${(endError && endError.message) || endError}`);
        }
      }
    }
    throw error;
  }
}

module.exports = { spawnOneOff, spawnFailureCode };
