'use strict';
// The resolver's EFFECTS — the four things lib/fleet-resolver.js
// `start()` needs to open a visible resolver session with its brief already submitted, plus
// `sessionAlive`. This is a new module on purpose: the wiring must not grow server.js past its
// file-size ceiling, so server.js only hands over the functions below.
//
// There is NO new session-create path here, and no queue:
//
//   prepareWorkspace  `_prepareCreatedSessionWorkspace` (server.js) — the same call best-of makes,
//                     plus a branch rename so the checkout lands on exactly `sync/origin-<tip12>`
//                     (the resolver lane the pre-commit hook matches on that string).
//   resolvePick       the QUEUE POLICY model for the resolver's agent, turned into argv
//                     (`--model <model>`). It does NOT consult the delegate/default pick
//                     (`resolveSubagentPick`, lib/session-create/subagent-pick.js) at all: an
//                     automatic queue session is a queue rule, not a delegate, and an ignored
//                     preference read would only add latency and a Memda outage dependence.
//   createSession     `handleCreatePrepared(null, {…})` — the prepared-create entry point, with the
//                     brief as the CLI's POSITIONAL prompt argument (`args = [...policy model argv,
//                     prompt]`), on the NORMALIZED agent. The queue lane is gone: the
//                     queue engine writes text and never Enter, so a server-started session's
//                     prompt sat unsubmitted forever. No nudge, no queue, no timer, no race with TUI
//                     readiness.
//   notify            `dispatchMobileNotification(mobileNotifications.notifyWaitingInput(…))` — the
//                     give-up ping.
//
// `server` is the object server.js passes in; every member is a function, so a test can supply
// fakes and never touch CTM.

const { runGitAsync } = require('./fleet-resolver-tick');
// The resolver and best-of share ONE launch-prompt shape (REPLACE IN PLACE) — the argv
// builder lives in lib/agent-capabilities.js beside the per-agent declaration it reads.
const { launchPromptArgv, normalizeAgentType } = require('./agent-capabilities');
// The registered git module the worktree worker wraps. `removeWorktree` below is
// the ONE non-force removal path, so the reaper never grows a git command of its own.
const gitUtils = require('../git-utils');
// (red fixer silently unstarted): the ONE rollback both workspace creators use — a rename
// that fails must not leave the worktree it was renaming behind. The red fixer's own spawn
// (lib/landing-fix-sessions.js) is the other caller, so the rule has exactly one home.
const { removeWorktreeAndBranch } = require('./landing/fixer-spawn-guard');

const WORKTREE_NAMESPACE = 'claude';

// The idle-nudge rung's text — the one-off ladder's own, verbatim, so the fixer's
// re-prompt and the ladder's `idle_nudge` are the same sentence (there is no second spelling).
const { IDLE_NUDGE_TEXT } = require('./oneoff/ladder');

/**
 * The HONEST liveness fact — a TRI-STATE, because "this process's map does not hold
 * the session" is not the same claim as "the session is dead".
 *
 * `sessionAlive` answers the same question as a boolean, and `Boolean(getSession(id))` reads a session
 * this process cannot SEE as DEAD. The map is process-local (`server-state.js`'s `sessions` Map), while a
 * fixer's PTY is owned by a session-host worker that survives a CTM restart — so a live attempt is absent
 * from this map during re-adoption, on a mirror, and in any second CTM process reading the same landing
 * root. `lib/api/fleet.js:1217-1220` names this exact confusion for the reaper ("whose session map does
 * not hold the primary's one-offs — it would read every live attempt as `gone`"); the fixer path had no
 * equivalent guard. Absence read as death is how a working fixer was ended moments into its attempt
 * (a fix request whose session landed the work minutes later).
 *
 *  - `'alive'`   — the record is here and nothing marks it ended.
 *  - `'gone'`    — the record is here AND positively ended (PTY exited, or a kill was requested).
 *  - `'unknown'` — this process cannot tell (no id, no reader, or no record). NEVER read as death.
 *
 * Module scope on purpose: `createResolverEffects` sits at its own function-size budget.
 * @param {function(string): (object|undefined)} getSession the process-local session reader
 * @param {string} id the fixer session id
 * @returns {'alive'|'gone'|'unknown'}
 */
function livenessOf(getSession, id) {
  if (typeof getSession !== 'function') return 'unknown';
  const key = id === undefined || id === null ? '' : String(id);
  if (!key) return 'unknown';
  const session = getSession(key);
  if (!session) return 'unknown';
  if (session._exited === true || session._intentionalKill === true || session._closing === true) return 'gone';
  return 'alive';
}

/**
 * The guarded-submit seam a fixer nudge travels on. It is the SAME
 * `programParkDeps()` object the one-off unblock ladder's own nudge reads — `lib/api/fleet.js`'s
 * `buildOneOffGates` via `lib/api/ingress.js#programParkDeps`, built by `lib/program/park-wiring.js`
 * and wired by `server/init/14.js`. The SAME gates, in the same order, and the SAME submit path
 * (`S.remoteSessionsApi._sendRemoteTerminalSubmission`), so an automated prompt looks identical
 * whichever subsystem sent it.
 *
 * Read LAZILY: `lib/api/ingress.js` is the big server-side ingest cluster and this adapter is required
 * at boot by `server/init/13.js`, so it must not drag it in at load time. A process that was never
 * configured with the deps (a bare harness, a unit test) answers `null`, and the nudge then REFUSES
 * (`idle_gate_unwired`) rather than typing into a live session unguarded.
 *
 * `server.programParkDeps` (a function or the object itself) overrides it — the test seam.
 * @returns {object|null} `{isIdle, ownerHoldOf, stopCompact:{draftOpen, submitPrompt}}` or null
 */
function programParkDepsOf(injected) {
  const provided = typeof injected === 'function' ? injected() : injected;
  if (provided && typeof provided === 'object') return provided;
  try {
    const mod = require('./api/ingress');
    const deps = mod && typeof mod.programParkDeps === 'function' ? mod.programParkDeps() : null;
    return deps && typeof deps === 'object' ? deps : null;
  } catch (error) {
    /* expected: a process whose ingest cluster is not loaded has no park deps — the nudge refuses
       rather than typing into a session unguarded */
    void error;
    return null;
  }
}

// Design rule: the model of an AUTOMATICALLY created queue/landing resolver session is a QUEUE POLICY,
// not a delegate pick. It is deliberately independent of the delegate/default pick, of the user's
// stored preference and of the CLI's own default: a stored Sonnet preference, a routed pick, a
// missing pick and a `default` alias all resolve to the same wire id below, WITHOUT the delegate
// preference being read (nothing here can block on a Memda read). Both wire ids are accepted by
// the real staffing catalog.
const QUEUE_POLICY_MODEL_BY_AGENT = Object.freeze({
  claude: 'claude-opus-5-5',
  codex: 'gpt-6.1-sol',
});
// The deterministic `source` every queue-policy pick carries, so a record on disk says WHY the
// session's model is what it is (and so `cli_default_alias`/`agent_default` can never reappear).
const QUEUE_POLICY_SOURCE = 'queue_policy';

function typedError(code, message) {
  const error = new Error(message || code);
  error.code = code;
  return error;
}

/** A close reason is a label on a transcript: a non-string/empty caller value falls back, never throws. */
function stringOfReason(value) {
  const text = value === undefined || value === null ? '' : String(value).trim();
  return text || 'red_fixer_done';
}

/**
 * A close SOURCE is a static call-site label, so only a real non-blank string is one —
 * `String(value)` would turn a malformed object into the literal `'[object Object]'`, a lie about who
 * asked. Distinct from `stringOfReason`, whose coercion is the reason's pre-existing behaviour.
 */
function stringOfSource(value, fallback) {
  if (typeof value !== 'string') return fallback;
  return value.trim() || fallback;
}

/**
 * The ONE model an automatically created resolver may launch on, for its agent. Anything else —
 * an unknown agent, a missing one, a harness CTM has no approved model for — is a typed refusal,
 * never a silent fall-back to the CLI default (the Sonnet-resolver defect this rule fixes).
 */
function queuePolicyModel(agent) {
  const type = normalizeAgentType(agent);
  const model = type ? QUEUE_POLICY_MODEL_BY_AGENT[type] : '';
  if (!model) {
    const seen = agent === undefined ? 'undefined' : JSON.stringify(agent);
    throw typedError(
      'resolver_agent_unsupported',
      `an automatic queue resolver has no approved model for agent ${seen} `
        + `(supported: ${Object.keys(QUEUE_POLICY_MODEL_BY_AGENT).join(', ')})`,
    );
  }
  return { agent: type, model };
}

/**
 * The launch argv a queue policy model implies — the ONE place a resolver's model flag is built, so
 * a resolver argv can never carry two of them. `--model` is the long form BOTH CLIs declare
 * (`claude --model <model>`; `codex -m, --model <MODEL>`), and it is the required shape.
 */
function queuePolicyArgv(model) {
  return ['--model', model];
}

// Both spellings CTM's own model-flag readers accept (lib/native-agent-model-args.js
// `_argSetsModel`, lib/launch-model-override.js), so a caller's model value is never missed.
const MODEL_FLAGS = Object.freeze(['--model', '-m']);

/** The value of a caller-supplied model flag in an argv (`--model x`, `--model=x`, `-m x`, `-m=x`). */
function modelFlagValue(argv) {
  if (!Array.isArray(argv)) return null;
  for (let i = 0; i < argv.length; i += 1) {
    const item = String(argv[i]);
    for (const flag of MODEL_FLAGS) {
      if (item === flag) return i + 1 < argv.length ? String(argv[i + 1]) : '';
      if (item.startsWith(`${flag}=`)) return item.slice(flag.length + 1);
    }
  }
  return null;
}

/**
 * Queue policy: a caller-supplied model/argv may not name a DIFFERENT model than the
 * policy one. `createSession` rebuilds argv from the policy anyway, so a mismatch could only
 * mislead; refusing it makes the caller bug loud instead of silently launching something else.
 */
function assertSuppliedModelAllowed(policyModelValue, { model, argv }) {
  const supplied = [];
  if (typeof model === 'string' && model) supplied.push(['model', model]);
  const fromArgv = modelFlagValue(argv);
  if (fromArgv) supplied.push(['argv', fromArgv]);
  for (const [where, value] of supplied) {
    if (value !== policyModelValue) {
      throw typedError(
        'resolver_model_not_allowed',
        `an automatic queue resolver launches only ${policyModelValue}; the caller supplied ${value} via ${where}`,
      );
    }
  }
}

/**
 * Build the effects from the server functions: the four the resolver tick needs
 * (`prepareWorkspace`/`resolvePick`/`createSession`/`notify`) plus `notifyCodeRed` and the five
 * facts the queue-owned red fixer reads — `sessionAlive`, `sessionIdle`, `sessionSpend`,
 * `closeSession` and `nudgeSession`. The fixer facts carry a
 * typed refusal (`resolver_effect_unwired`) when the box did not wire them; `nudgeSession` instead
 * refuses into `{sent:false, why}` because it is a guarded submit, not a read.
 *
 * Adds the three resource mutations the one-off reaper releases an ended attempt with —
 * `removeWorktree` (non-force by default), `writeArchiveRef` (create-only) and `deleteBranch` — and
 * gives `closeSession` a caller-supplied `reason`. They run on the box's own registered paths (the
 * worktree worker op when wired, else `git-utils.js`; the injected `runGit` runner otherwise), so no
 * caller needs a child-process user of its own.
 *
 * `opts.runGit` is the async git runner used for the one branch check/rename; production omits it
 * (lib/fleet-resolver-tick.js `runGitAsync`), a test injects a recorder.
 */
function createResolverEffects(server = {}, { runGit = runGitAsync } = {}) {
  const s = server || {};

  /**
   * A fresh worktree based on `baseRef`, then force the branch name to EXACTLY `branchName`.
   * The prepared-create path may pick its own name (or reuse a suffixed one); the resolver lane the
   * pre-commit hook reads matches `sync/origin-*` literally, so a mismatch is renamed in place.
   *
   * A RENAME that fails is the case that leaked. The red fixer hit
   * `fatal: a branch named 'fix/red-<id>-a1' already exists` on every 30 s pass and left the worktree
   * the prepared-create had just made behind, one per pass, until every name slot was taken. So the
   * failed rename now removes that worktree and deletes the temp branch the prepared-create gave it
   * (only that branch, and only when it carries no commit past `baseRef`), then rethrows the original
   * error — the callers above decide what a failed workspace means; this function only refuses to leak.
   */
  async function prepareWorkspace({ repoRoot, baseRef, worktreeName, branchName }) {
    const id = s.randomUUID();
    const workspace = await s.prepareCreatedSessionWorkspace(
      { id, cwd: repoRoot, title: worktreeName },
      { cwd: repoRoot, baseRef, worktreeName, branchName, namespace: WORKTREE_NAMESPACE },
    );
    const cwd = workspace && workspace.cwd ? workspace.cwd : '';
    if (!cwd) throw typedError('workspace_failed', 'prepareWorkspace returned no worktree path');
    if (branchName) {
      const current = String(await runGit(['rev-parse', '--abbrev-ref', 'HEAD'], { cwd }) || '').trim();
      if (current !== branchName) {
        try {
          // `git -C <cwd> branch -m <branchName>` — an exact-match rename, never a checkout (the
          // worktree is brand new, so the branch is not checked out anywhere else).
          await runGit(['branch', '-m', branchName], { cwd });
        } catch (error) {
          // HANDLE (rollback + rethrow): the worktree and its temp branch go, then the ORIGINAL error
          // is what the caller sees — a rollback failure is REPORTed on its own line, never instead.
          for (const line of await removeWorktreeAndBranch(runGit, {
            repoRoot, cwd, branch: current, baseRef,
          })) {
            console.warn(`[fleet-resolver] prepareWorkspace cleanup: ${line}`);
          }
          throw error;
        }
      }
    }
    return { cwd, branch: branchName || (workspace && workspace.branch) || '' };
  }

  /**
   * Queue policy, design rule: an automatic resolver's model is the QUEUE POLICY
   * for its agent — claude → `claude-opus-5-5`, codex → `gpt-6.1-sol` — and nothing else. A stored
   * native pick, a routed pick, a pick with no model, a missing pick and the CLI's `default` alias
   * all fold into that same answer, so no delegate preference can put a Sonnet resolver in front of
   * the user. An agent with no policy model is a typed refusal.
   *
   * The delegate preference is NOT READ: this is the queue's rule, not the user's, and an ignored
   * read would only add latency and a Memda outage dependence to every queue launch.
   */
  async function resolvePick({ agent } = {}) {
    const policy = queuePolicyModel(agent);
    return { model: policy.model, source: QUEUE_POLICY_SOURCE, argv: queuePolicyArgv(policy.model) };
  }

  /**
   * The prepared-create entry point (same call best-of makes), then assert the session
   * exists. `args` is `[...queue-policy model argv, prompt]`: the brief is the CLI's positional
   * prompt operand, LAST, and it is never preceded by `--` (lib/create/resolve-launch-params.js
   * declines its approval-hook injection for an argv whose real terminator is not last, :327). An
   * empty prompt is a caller bug, not a session to open, so it throws `prompt_required`.
   *
   * The model and its argv are REBUILT here from the queue policy (never taken from `model`/
   * `argv`), so a caller cannot hand this session a stale or disallowed `--model` — there is exactly
   * one flag, and `model_id` can never disagree with argv. All refusals happen before the side
   * effect: an unsupported agent is `resolver_agent_unsupported`, a mismatching supplied model is
   * `resolver_model_not_allowed`, and a brief the CLI could read as a flag or subcommand is
   * `prompt_not_argv_safe` (lib/agent-capabilities.js `launchPromptArgv`).
   *
   * The NORMALIZED agent is what is launched: `cmd`, `agentType` and the prompt-argv mode all come
   * from the policy's own `claude`/`codex`, so an alias the caller passed (e.g. `claude-code`,
   * `Codex`) can never reach CTM as an executable name of its own.
   */
  async function createSession({ cwd, agent, model, title, argv, prompt }) {
    if (!prompt) throw typedError('prompt_required', 'a resolver session needs its brief as the launch prompt');
    const policy = queuePolicyModel(agent);
    assertSuppliedModelAllowed(policy.model, { model, argv });
    const args = [...queuePolicyArgv(policy.model), ...launchPromptArgv(policy.agent, prompt)];
    const id = s.randomUUID();
    const queuePolicy = s.queuePolicy || require('./queue-session-policy');
    await queuePolicy.runAutomaticRoot({ sessionId: id, agent: policy.agent }, async () => {
      await s.handleCreatePrepared(null, {
        id,
        title,
        label: title,
        titleIntent: 'default',
        cmd: policy.agent,
        args,
        cwd,
        agentType: policy.agent,
        model_id: policy.model,
      });
      const created = s.getSession(id);
      if (!created) throw typedError('session_start_failed', `session ${id} was not created`);
      if (created._startupPersistence && await created._startupPersistence !== true) {
        throw typedError('queue_origin_persistence_failed', 'Queue root persistence failed.');
      }
    });
    return { sessionId: id };
  }

  /** One mobile "needs you" ping, plus a stderr line an operator reading the log sees. */
  async function notify({ title, body, sessionId }) {
    console.warn(`[fleet-resolver] ${title}: ${body}`);
    if (!s.mobileNotifications || typeof s.dispatchMobileNotification !== 'function') return;
    s.dispatchMobileNotification(s.mobileNotifications.notifyWaitingInput({
      sessionId,
      source: 'fleet-resolver',
      privatePreview: `${title}: ${body}`,
      stateKey: `fleet-resolver:${sessionId}`,
    }));
  }

  /**
   * The landing CODE RED push — the same dispatcher and the same guard
   * as `notify` above, on the code-red category (severity `high`, so quiet hours do not suppress it).
   * The caller (`lib/landing-fix-sessions.js#createCodeRedNotifier`, wired in lib/api/fleet.js) owns the
   * summary text; this function owns the wire shape, including the `stateKey` that makes one code red one
   * notification however many ticks run.
   * @param {{id?: string, privatePreview?: string}} event
   * @returns {boolean} whether a push was handed to the dispatcher
   */
  function notifyCodeRed({ id = '', privatePreview = '' } = {}) {
    if (!s.mobileNotifications || typeof s.dispatchMobileNotification !== 'function') return false;
    s.dispatchMobileNotification(s.mobileNotifications.notifyLandingCodeRed({
      id: String(id || ''),
      stateKey: `landing-code-red:${String(id || '')}`,
      privatePreview: String(privatePreview || ''),
    }));
    return true;
  }

  /** "is the resolver's session still in CTM's map" — the liveness fact the fixer reads. */
  function sessionAlive(id) {
    return Boolean(id && s.getSession(id));
  }

  /** The tri-state liveness fact beside `sessionAlive` — see `livenessOf`. */
  function sessionLiveness(id) {
    return livenessOf(s.getSession, id);
  }

  /**
   * The fixer's ONE re-prompt — a REAL submit into the live CTM session, through
   * the guarded path every automated prompt already uses (`programParkDepsOf`), with the ladder's own
   * `idle_nudge` sentence. It exists because two fix sessions ended without the fixer
   * having acted on its own request: an idle fixer that merely finished its turn is not a fixer that
   * gave up, so `planFixer` emits this rung INSTEAD of the idle end and the attempt only ends if the
   * fixer is still idle after the nudge was spent.
   *
   * The guard ORDER is the ladder's (`lib/api/fleet.js#buildOneOffLadderEffects`): owner hold → open
   * draft → idle → submit. A refusal is the point of the guard, not an error — the session is left
   * strictly alone, and the answer says `{sent:false, why}` so the caller can REPORT it. It never
   * throws: a broken seam answers `{sent:false, why:'submit_failed'}` and the attempt still ends on the
   * next idle pass (the caller spends the nudge either way).
   *
   * @param {string} sessionId the live fixer session
   * @param {{rung?: string}} [opts] the ladder rung being executed (`'idle_nudge'`), for the message id
   * @returns {Promise<{sent: boolean, why?: string}>}
   */
  async function nudgeSession(sessionId, { rung = '' } = {}) {
    const id = sessionId === undefined || sessionId === null ? '' : String(sessionId);
    if (!id) return { sent: false, why: 'no_session' };
    const deps = programParkDepsOf(s.programParkDeps) || {};
    const stopCompact = deps.stopCompact && typeof deps.stopCompact === 'object' ? deps.stopCompact : {};
    try {
      if (typeof deps.ownerHoldOf === 'function' && deps.ownerHoldOf(id)) return { sent: false, why: 'owner_hold' };
      if (typeof stopCompact.draftOpen === 'function' && stopCompact.draftOpen(id)) return { sent: false, why: 'user_driving' };
      if (typeof deps.isIdle !== 'function') return { sent: false, why: 'idle_gate_unwired' };
      // Only an explicit `false` is "busy"; an unreadable verdict is never read as idle and interrupted.
      if ((await deps.isIdle(id)) === false) return { sent: false, why: 'not_idle' };
      if (typeof deps.submitPrompt !== 'function') return { sent: false, why: 'submit_unwired' };
      await deps.submitPrompt({
        sessionId: id,
        text: IDLE_NUDGE_TEXT,
        clientMessageId: `landing-fixer-${id}-${rung || 'idle_nudge'}-${Date.now()}`,
      });
      return { sent: true };
    } catch (error) {
      // REPORT: a refused/failed delivery is not a rung — the caller spends it and ends the attempt on
      // the next idle pass, so a broken seam can never nudge for ever.
      console.warn(`[fleet-resolver] fixer nudge to ${id} failed: ${(error && error.message) || error}`);
      return { sent: false, why: 'submit_failed' };
    }
  }

  /** The ONE refusal a half-wired box gets — a named code, never a silent `false`. */
  function unwiredOf(effect) {
    return typedError('resolver_effect_unwired', `the red fixer needs the server's ${effect}, which this process did not hand over`);
  }

  /**
   * "is the session mid-turn?" — the SAME reader the program drain calls
   * `isLocalIdle` (`lib/program/events-wiring.js:340`), on the same status ledger verdict, so two CTM
   * subsystems can never disagree about what "idle" means. An unknown session is `false` (a fixer that
   * is gone is ended by `sessionAlive`, not here), and a box without the ledger reader is a typed
   * `resolver_effect_unwired` — the tick REPORTs it and never ends an attempt it cannot judge.
   */
  function sessionIdle(id) {
    if (typeof s.getSession !== 'function' || typeof s.statusLedgerVerdict !== 'function') throw unwiredOf('getSession/statusLedgerVerdict');
    const session = s.getSession(id);
    if (!session) return false;
    const verdict = s.statusLedgerVerdict(session, Date.now());
    return Boolean(verdict) && verdict.status === 'idle';
  }

  /**
   * The fixer session's provider-call count, off the ONE usage-ledger reader the program
   * board and the watchdog already take (`lib/program/program-spend.js#createProgramSpendReader`, wired
   * at `server/init/13.js`): the whole ledger window (`sinceMs: 0` — an attempt is minutes old) for this
   * one session. A stale/failed reading is `{calls: 0, costMicros: 0, stale: true}`, never a throw and
   * never a silent zero the caller cannot tell from a real one — a cap must be SOFT, not wrong.
   * @param {string} id the fixer session id
   * @returns {Promise<{calls: number, costMicros: number, stale?: boolean}>}
   */
  async function sessionSpend(id) {
    if (typeof s.readSessionSpend !== 'function') throw unwiredOf('readSessionSpend');
    const read = await s.readSessionSpend({ sessionIds: [id], sinceMs: 0, nowMs: Date.now() });
    if (!read || read.stale === true) return { calls: 0, costMicros: 0, stale: true };
    const bySession = read.by_session && typeof read.by_session === 'object' ? read.by_session : {};
    const row = bySession[id] && typeof bySession[id] === 'object' ? bySession[id] : null;
    const calls = row && Number.isFinite(Number(row.calls)) ? Number(row.calls) : 0;
    const usd = row && Number.isFinite(Number(row.usd)) ? Number(row.usd) : 0;
    return { calls, costMicros: Math.round(usd * 1e6) };
  }

  /**
   * Close the fixer session when its attempt ends — through the server's ONE
   * owner close path (`server/parts/39-handle-kill.js#closeSessionByOwner`, the × on a tab), with the
   * reason that says why.
   *
   * The reason is now the CALLER'S (the signature changed): the red fixer passes its own
   * `red_fixer_done`, and the one-off reaper passes `oneoff_<state>` (`oneoff_landed`,
   * `oneoff_dropped`, …), so one close path serves both and the transcript's own record says which
   * machine ended it. CLOSE, never park: a finished fixer holds no single-flight slot and costs
   * nothing.
   * The SOURCE label rides the same opt-through signature — `'fleet-resolver'` by default (the
   * red fixer), caller-supplied otherwise, so the close record names the pass that ended the session.
   * @param {string} id the fixer session id
   * @param {{reason?: string, source?: string}} [opts]
   */
  async function closeSession(id, { reason = 'red_fixer_done', source = 'fleet-resolver' } = {}) {
    if (typeof s.closeSessionByOwner !== 'function') throw unwiredOf('closeSessionByOwner');
    return await s.closeSessionByOwner(id, { reason: stringOfReason(reason), source: stringOfSource(source, 'fleet-resolver') });
  }

  /**
   * Step 3: remove an attempt's worktree, WITHOUT `--force` unless the caller asks for it.
   *
   * The removal goes through the worktree worker when this box wires it (the serialized git lane every
   * other worktree mutation uses) and otherwise through the same registered git module the worker
   * wraps (`git-utils.js#removeWorktree`) — never a new child-process user. `force: false` is what
   * makes a dirty tree a REFUSAL rather than a deletion ("a dirty tree is never forced").
   * @param {{repoRoot: string, worktreePath: string, force?: boolean}} args
   */
  async function removeWorktree({ repoRoot, worktreePath, force = false } = {}) {
    if (typeof s.runWorktreeWorkerOp === 'function') {
      return await s.runWorktreeWorkerOp(
        'removeWorktree',
        { cwd: repoRoot, worktreePath, deleteBranch: false, force: force === true },
        { timeoutMs: 120_000 },
      );
    }
    return await gitUtils.removeWorktree(repoRoot, worktreePath, false, { force: force === true });
  }

  /**
   * Archive an attempt's unlanded commits BEFORE its branch is deleted —
   * `git update-ref <ref> <sha> ''`, where the EMPTY old-value makes the write create-only (a second
   * release can never move an existing archive ref). Runs on the same injected git runner every other
   * git read in this module uses.
   * @param {{repoRoot: string, ref: string, sha: string}} args
   */
  async function writeArchiveRef({ repoRoot, ref, sha } = {}) {
    await runGit(['update-ref', String(ref), String(sha), ''], { cwd: repoRoot });
    return { ref: String(ref), sha: String(sha) };
  }

  /**
   * Step 4: delete an attempt's branch — reached only when its work is merged into base
   * or its tip is archived (`lib/oneoff/reaper.js` checks that before calling, and refuses to call
   * for a branch that still holds unlanded work).
   * @param {{repoRoot: string, branch: string}} args
   */
  async function deleteBranch({ repoRoot, branch } = {}) {
    await runGit(['branch', '-D', String(branch)], { cwd: repoRoot });
    return { branch: String(branch) };
  }

  return {
    prepareWorkspace, resolvePick, createSession, notify, notifyCodeRed, sessionAlive, sessionIdle, sessionSpend,
    // The tri-state liveness fact beside the boolean `sessionAlive` — the one the
    // red fixer reads, so a session this process merely cannot see is never reported `gone`.
    sessionLiveness,
    closeSession,
    // The fixer's re-prompt — the fifth red-fixer fact, beside the four above.
    nudgeSession,
    // The three resource mutations the one-off reaper calls.
    removeWorktree, writeArchiveRef, deleteBranch,
  };
}

module.exports = {
  createResolverEffects,
};
