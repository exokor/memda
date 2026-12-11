'use strict';
// Carry a program's hold from
// its HOME box to the box that INTEGRATES the repository.
//
// WHY. A ledger entry (`lib/landing/publication-hold-ledger.js`) is a LOCAL fact: the CTM that hosts the
// program writes it into the landing root of each of its own lane worktrees (the hold route, lane
// creation, the reseed tick). With ONE integrator per pool, a program whose home box is a MIRROR has no
// entry on the integrator box — so its forwarded jobs wait as `publication_hold_unverified` for ever and
// a hold or release never reaches the box that would act on it.
//
// WHAT THIS DOES. When the home box writes an entry, it also SHIPS it to the integrator over the same
// purpose-scoped hub op a forward uses: `landing.forward {stage:'hold', repo, programId, held, at,
// reason, from}` (`lib/landing/forward-op.js`), which the integrator turns into one
// `land hold-ledger record`. If THIS box is the integrator, there is nothing to send: the local
// write is already the integrator's own ledger, and a hop would only duplicate it.
//
// WHICH CARRIER. The hub bridge can only address a box that is a connected pool member, so a mirror
// whose integrator runs on the SAME host (local git config `landing.transport = local`) was refused
// `machine_unknown` ("no connected hub has pool member 'bx-…'") and its hold never reached the ledger
// that acts on it. This module therefore chooses its carrier the way `lib/landing/forward.js#transportFor`
// does: `local` runs forward-op's own `hold` stage IN PROCESS against `landing.integratorRepo`
// (`sendHoldLocal` → `forward-op.js#runHoldStage`, the same fixed argv, through the async child — never
// `localTransport`'s synchronous `spawnSync`); `pool` and unset keep the hub bridge; an unknown value is
// a named `integrator_unreachable` refusal.
//
// ASYNC, AND IT NEVER THROWS. This module runs on CTM's single event loop, so every fact it needs is
// read through an ASYNC child — never `integrator.selfBoxId`/`loadTargetLandingConfig`, whose git is
// synchronous:
//   * the ROLE (mirror vs integrator), this box's own id, and the integrator's box id come from the
//     same one child `forward-op.readRepoRole` already uses (`land integrator status --json`);
//   * the integrator's CHECKOUT PATH the receiver must be handed comes from local git config
//     `landing.integratorRepo` — the same key `lib/landing/integrator-cli.js#probeForward` names.
// A failure at any step is REPORTED (`{sent:false, skipped, failures:[{code,message}]}`), never thrown:
// the caller (the hold route, the reseed tick) turns it into an operator-visible field.
//
// Acknowledgement. "Shipped" is not "in force". The integrator acknowledges a `hold` stage
// only when its `land hold-ledger record` child exited 0 AND printed `{ok:true}` — which happens only
// after the ledger document's atomic rename completed (`lib/landing/publication-hold-ledger.js`). So
// this module reports a per-repo STATE, not just a boolean: `local` (this box IS the integrator — its
// own rename was the write), `acknowledged`, `pending` (the leg was still open at the bounded deadline)
// or `failed`. The caller turns "every root local|acknowledged" into the hold route's `effective`.

const util = require('node:util');

const { execFile: processExecFile } = require('../process-launch');
const forwardOp = require('../landing/forward-op');

// The two carrier names `lib/landing/forward.js#transportFor` resolves from local git config
// `landing.transport`. Spelled here (not required from forward.js) so this CTM-main-thread module keeps
// its light graph — `forward.js` loads the whole packet/queue/transport tree, and requiring it here would
// drag that into every hold. forward.js stays the source of truth for the vocabulary.
const LOCAL_TRANSPORT = 'local';
const POOL_TRANSPORT = 'pool';

// The sender's own bound for one `hold` round trip, matching the receiver's FORWARD_HOLD_TIMEOUT_MS
// (`lib/landing/forward-op.js`); the bridge client adds its own grace on top.
const PROPAGATE_DEADLINE_MS = 30_000;
// The four per-repo states a `hold` shipment can end in. Spelled once so the route, the reseed
// tick and the tests cannot drift on the vocabulary.
const HOLD_STATE = Object.freeze({
  LOCAL: 'local',
  ACKNOWLEDGED: 'acknowledged',
  PENDING: 'pending',
  FAILED: 'failed',
});

/** The last JSON object on a child stream (a verb may print progress lines before its payload). */
function parseJsonLine(text) {
  const lines = String(text || '').split('\n').map((line) => line.trim()).filter(Boolean);
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    if (!lines[index].startsWith('{')) continue;
    try {
      return JSON.parse(lines[index]);
    } catch {
      /* expected: a non-JSON line on the channel is skipped — "no payload" is a refusal, never a success */
    }
  }
  return null;
}
// The async git-config read (`landing.integratorRepo`). Bounded like every other server-side read.
const GIT_TIMEOUT_MS = 10_000;
const GIT_MAX_BUFFER = 1 << 20;

/** `(cwd, args) => Promise<stdout>` — the async git runner (no sync git on CTM's thread). */
function asyncGitRunner(execFileAsync) {
  return async function git(cwd, args) {
    const res = await execFileAsync('git', ['--no-optional-locks', ...args], {
      cwd, timeout: GIT_TIMEOUT_MS, maxBuffer: GIT_MAX_BUFFER, encoding: 'utf8',
    });
    return res && res.stdout !== undefined && res.stdout !== null ? String(res.stdout) : '';
  };
}

/**
 * The module's dependencies, every one injectable. `callBridge` is built LAZILY (only when a send is
 * actually attempted) so a caller that only reads the role — or a test — never constructs a client.
 */
function depsOf(deps = {}) {
  const d = deps && typeof deps === 'object' ? deps : {};
  const execFile = typeof d.execFile === 'function' ? d.execFile : processExecFile;
  return {
    execFile,
    git: typeof d.git === 'function' ? d.git : asyncGitRunner(util.promisify(execFile)),
    callBridge: typeof d.callBridge === 'function' ? d.callBridge : lazyCallBridge(),
    callerSessionId: d.callerSessionId === undefined || d.callerSessionId === null ? undefined : String(d.callerSessionId),
    integratorRepo: typeof d.integratorRepo === 'string' ? d.integratorRepo : '',
    // The POOL MEMBER the hub resolves for the integrator (local git config `landing.integratorMachine`),
    // read through the same async git runner as `integratorRepo`. An injected value skips the git read.
    integratorMachine: typeof d.integratorMachine === 'string' ? d.integratorMachine : '',
    // The carrier selector, mirroring lib/landing/forward.js#transportFor: `deps.via` (or the test seam
    // `deps.transport`) names it, otherwise it is read from local git config `landing.transport`. Blank
    // is the pre-existing hub-bridge behaviour; `local` records the hold on THIS host.
    via: typeof d.via === 'string' && d.via ? d.via : (typeof d.transport === 'string' && d.transport ? d.transport : ''),
    // The stat seam the local hold stage's CLI-path probe uses; forward-op's default (fs.promises.stat)
    // applies when unset.
    stat: typeof d.stat === 'function' ? d.stat : undefined,
    // The bounded wait for the integrator's acknowledgement. A caller may shrink it (tests, or a
    // route that wants to answer fast); the default is the op's own 30 s bound above.
    deadlineMs: Number.isFinite(Number(d.deadlineMs)) && Number(d.deadlineMs) > 0 ? Number(d.deadlineMs) : PROPAGATE_DEADLINE_MS,
    now: typeof d.now === 'function' ? d.now : Date.now,
  };
}

/** The loopback CTM bridge client, required only at the moment a send is attempted. */
function lazyCallBridge() {
  let client = null;
  return (request) => {
    if (!client) client = require('../landing/forward-pool-transport').createCtmBridgeClient({});
    return client.callBridge(request);
  };
}

function failure(code, message) {
  return { code, message: String(message === undefined || message === null ? code : message).slice(0, 300) };
}

/**
 * This box's role for `repo`, from the ONE async child `forward-op` already runs. `null` when it
 * cannot be read — never a throw.
 *
 * @returns {Promise<{role:string, integrator:string|null, boxId:string|null, configured:boolean}|null>}
 */
async function readRole(repo, deps = {}) {
  const d = depsOf(deps);
  const text = typeof repo === 'string' ? repo.trim() : '';
  if (!text) return null;
  try {
    return await forwardOp.readRepoRole(text, { execFile: d.execFile });
  } catch {
    /* REPORT via null: "this box cannot say its role for this repo" is the caller's answer */
    return null;
  }
}

/** This box's own id (local git config `landing.boxId`) via the async role child, or `''`. */
async function localBoxId(repo, deps = {}) {
  const role = await readRole(repo, deps);
  return role && typeof role.boxId === 'string' && role.boxId ? role.boxId : '';
}

/** The integrator's checkout path on ITS box (local git config `landing.integratorRepo`), or `null`. */
async function integratorRepoOf(repo, deps = {}) {
  const d = depsOf(deps);
  if (d.integratorRepo) return d.integratorRepo;
  try {
    const out = await d.git(repo, ['config', '--get', 'landing.integratorRepo']);
    return String(out || '').trim() || null;
  } catch {
    /* REPORT via null: unset (git exit 1) or no git at all — the caller reports "cannot reach" */
    return null;
  }
}

/**
 * The POOL MEMBER the hub resolves for the integrator (local git config `landing.integratorMachine`),
 * or `null`. This is NOT the committed box id (`role.integrator`, a neutral `.ctm.json` value the hub
 * cannot map to a member — it answers `machine_unknown`): it is this clone's own id→member mapping,
 * exactly the key `lib/landing/forward.js#transportFor` reads for a job forward. Read through the module's
 * ASYNC git runner (no sync git on CTM's event loop); unset (git exit 1) or no git at all is `null`.
 */
async function integratorMachineOf(repo, deps = {}) {
  const d = depsOf(deps);
  if (d.integratorMachine) return d.integratorMachine;
  try {
    const out = await d.git(repo, ['config', '--get', 'landing.integratorMachine']);
    return String(out || '').trim() || null;
  } catch {
    /* REPORT via null: unset (git exit 1) or no git at all — the caller falls back to the role's box id */
    return null;
  }
}

/**
 * The carrier this clone forwards a hold over (local git config `landing.transport`), or `null` when it
 * is unset — a string when it names one (`pool`/`local`) or an unknown value the caller must refuse.
 * Read through the module's ASYNC git runner, exactly like `landing.integratorRepo`/`landing.integratorMachine`
 * (`lib/landing/forward.js#transportFor` reads the same key); an injected `deps.via`/`deps.transport`
 * skips the read. Unset (git exit 1) or no git at all is `null`, never a throw.
 */
async function transportNameOf(repo, deps = {}) {
  const d = depsOf(deps);
  if (d.via) return d.via;
  try {
    const out = await d.git(repo, ['config', '--get', 'landing.transport']);
    return String(out || '').trim() || null;
  } catch {
    /* REPORT via null: unset (git exit 1) or no git at all — the caller keeps the hub-bridge carrier */
    return null;
  }
}

/**
 * ONE `landing.forward {stage:'hold'}` call, its reply normalized to `{sent, acked, rev, failures}`.
 *
 * `sent` is "the op reached the integrator"; `acked` is the stronger "the integrator's ledger write
 * finished" — the op result carries `ok:true` only when `land hold-ledger record` exited 0 AND printed
 * `{ok:true}`, which the receiver's `hold` stage sets after the child's rename (`lib/landing/forward-op.js`).
 * An op result that came back `ok:false` (a `hold_home_mismatch`, a non-zero exit) is a FAILURE, never a
 * silent success — the defect this change fixes.
 */
async function sendHold(request, deps) {
  const d = depsOf(deps);
  const args = {
    stage: 'hold',
    repo: request.repo,
    programId: request.programId,
    held: request.held === true,
    ...(request.at ? { at: request.at } : {}),
    ...(request.reason ? { reason: request.reason } : {}),
    from: request.from,
  };
  let reply;
  try {
    reply = await d.callBridge({
      callerSessionId: d.callerSessionId,
      op: forwardOp.FORWARD_OP,
      args,
      machine: request.machine,
      deadlineMs: PROPAGATE_DEADLINE_MS,
    });
  } catch (error) {
    /* REPORT: a transport that THREW (rather than answering `{ok:false}`) is the same named refusal. */
    return { sent: false, acked: false, rev: null, failures: [failure((error && error.code) || 'hub_unreachable', (error && error.message) || error)] };
  }
  if (!reply || reply.ok !== true) {
    const error = (reply && reply.error) || {};
    return { sent: false, acked: false, rev: null, failures: [failure(String(error.code || 'hub_unreachable'), error.message || 'hub_unreachable')] };
  }
  const result = reply.result && typeof reply.result === 'object' ? reply.result : {};
  if (result.ok === true) return { sent: true, acked: true, rev: Number.isInteger(result.rev) ? result.rev : null, failures: [] };
  // The op ANSWERED but its child did not write: a refusal the caller must report (never swallow).
  const code = String((result && result.error) || 'hold_not_acknowledged');
  const payload = parseJsonLine(result.stdout);
  const message = (payload && payload.error) || code;
  return { sent: true, acked: false, rev: null, failures: [failure(code, `the integrator did not acknowledge the hold: ${message}`)] };
}

/**
 * The SAME-HOST hold — `landing.transport = local`. The integrator's clone is on THIS machine, so
 * the hold is recorded here by running forward-op's hold stage IN PROCESS against the integrator
 * checkout (`request.repo`), never over the hub bridge: a box that is not a connected hub member has no
 * pool link to address, which surfaces as `machine_unknown` (no connected hub has a pool member for it).
 * The stage runs through forward-op's async, shell-less child (never
 * `localTransport`'s synchronous `spawnSync`), and the reply is normalized to the same
 * `{sent, acked, rev, failures}` shape `sendHold` produces, so the caller's acknowledgement logic is unchanged.
 */
async function sendHoldLocal(request, deps) {
  const d = depsOf(deps);
  let result;
  try {
    result = await forwardOp.runHoldStage({
      programId: request.programId,
      held: request.held === true,
      at: request.at,
      reason: request.reason,
      from: request.from,
    }, request.repo, { execFile: d.execFile, stat: d.stat });
  } catch (error) {
    /* REPORT: a launcher fault (`hold_failed`) or a validation refusal is the same "not delivered" the
       bridge path reports — a named failure, never a throw out of propagateHold. */
    return { sent: false, acked: false, rev: null, failures: [failure((error && error.code) || 'hold_failed', (error && error.message) || error)] };
  }
  // `ok` is the child's own acknowledgement (exit 0 AND `{ok:true}`, i.e. the ledger rename
  // completed). `sent` here is "the child ran on this host" — the local analogue of "the op reached the
  // integrator" — and `acked` is the stronger write-finished fact.
  if (result && result.ok === true) return { sent: true, acked: true, rev: Number.isInteger(result.rev) ? result.rev : null, failures: [] };
  const code = String((result && result.error) || 'hold_not_acknowledged');
  const payload = parseJsonLine(result && result.stdout);
  const message = (payload && payload.error) || code;
  return { sent: true, acked: false, rev: null, failures: [failure(code, `the integrator did not acknowledge the hold: ${message}`)] };
}

/** The sentinel `withDeadline` resolves with when the acknowledgement did not arrive in time. */
const C_A_TIMEOUT = Symbol('hold-ack-timeout');

/** Settle `promise` against a bounded timer. `C_A_TIMEOUT` marks the deadline (send still open). */
function withDeadline(promise, deadlineMs) {
  let timer = null;
  const expired = new Promise((resolve) => {
    /* deadline-exempt: the ONE bounded acknowledgement wait of a hold forward — one one-shot, unref'd timer, cleared in the `.finally` the instant the send settles, so it bounds one request and never survives it; never a recovery or resume deadline */
    timer = setTimeout(() => resolve(C_A_TIMEOUT), deadlineMs);
    // Never hold the process open for the ack timer (a CLI or a test that finishes first).
    if (timer && typeof timer.unref === 'function') timer.unref();
  });
  return Promise.race([promise, expired]).finally(() => { if (timer) clearTimeout(timer); });
}

/**
 * Ship `programId`'s entry to the integrator, if this box is a MIRROR of `repo`.
 *
 * `request.role` (a role object already read by the caller) skips the role child; otherwise it is read
 * here. Returns `{sent, acked, skipped, state, at, boxId, rev, failures}` and NEVER throws — a caller
 * (the hold route, the reseed tick) reports `failures` and keeps going.
 *
 * `state` is one of `local` (this box integrates; its own write was the ledger), `acknowledged`,
 * `pending` (the leg was still open at `deps.deadlineMs`) or `failed`. `sent` is true only for a send
 * that reached the integrator (acked or not); `acked` is the stronger "its ledger write finished".
 *
 * `skipped` is one of: `null` (a send was attempted — see `sent`), `'invalid_request'`, `'integrator'`,
 * `'role_unreadable'`, `'box_id_unset'`, `'integrator_repo_unset'`, `'integrator_unset'`,
 * `'integrator_unreachable'` (an unknown `landing.transport`), `'pending'`, `'refused'`.
 */
async function propagateHold(request = {}, deps = {}) {
  const d = depsOf(deps);
  const repo = typeof request.repo === 'string' ? request.repo.trim() : '';
  const programId = typeof request.programId === 'string' ? request.programId.trim() : '';
  const failed = (skipped, failures, boxId = null) => ({ sent: false, acked: false, skipped, state: HOLD_STATE.FAILED, at: null, boxId, rev: null, failures });
  if (!repo || !programId) return failed('invalid_request', [failure('invalid_request', 'repo and programId are required')]);
  // A caller that already read the role (the hold route, the reseed tick) passes it — including `null`,
  // which means "this box could not say" and must NOT trigger a second child.
  const role = request.role === undefined ? await readRole(repo, deps) : request.role;
  if (!role || typeof role.role !== 'string') return failed('role_unreadable', [failure('role_unreadable', `this box cannot read its role for ${repo}`)]);
  const boxId = typeof role.boxId === 'string' && role.boxId ? role.boxId : null;
  // This box IS the integrator — its own local write already seeded the ledger it reads, and
  // that write's rename completing IS the acknowledgement (its `local`).
  if (role.role === 'integrator') return { sent: false, acked: true, skipped: 'integrator', state: HOLD_STATE.LOCAL, at: isoOf(d), boxId, rev: null, failures: [] };
  const from = typeof request.from === 'string' && request.from.trim() ? request.from.trim() : (boxId || '');
  if (!from) return failed('box_id_unset', [failure('box_id_unset', 'this box has no landing.boxId to home the entry with')], boxId);
  // The CARRIER, chosen the way `lib/landing/forward.js#transportFor` chooses one (local git config
  // `landing.transport`): `local` records the hold on THIS host against `landing.integratorRepo`;
  // `pool`/unset keeps the hub bridge; any other value is a NAMED refusal, never a silent fallback.
  const via = await transportNameOf(repo, deps);
  let send;
  if (via === LOCAL_TRANSPORT) {
    // The integrator checkout on THIS machine — no hub member, no pool link. The stage is forward-op's,
    // run in process (sendHoldLocal); the bridge is never built.
    const target = request.integratorRepo || await integratorRepoOf(repo, deps);
    if (!target) return failed('integrator_repo_unset', [failure('integrator_repo_unset', 'this box records the hold on this host (landing.transport = local) but has no target; set `git config landing.integratorRepo <integrator checkout>`')], boxId);
    send = sendHoldLocal({ repo: target, programId, held: request.held === true, at: request.at, reason: request.reason, from }, deps);
  } else if (via === null || via === POOL_TRANSPORT) {
    // The bridge `machine` must be the POOL MEMBER the hub can resolve, never the committed box id
    // (`role.integrator`) — the hub maps only real pool members ("no connected hub has pool member 'bx-…'"
    // for a box id). Read `landing.integratorMachine` (this clone's id→member mapping), or take an injected
    // value; fall back to the role's box id ONLY when neither is set.
    const machine = (typeof request.integratorMachine === 'string' && request.integratorMachine)
      || (await integratorMachineOf(repo, deps))
      || (typeof role.integrator === 'string' && role.integrator ? role.integrator : '');
    if (!machine) return failed('integrator_unset', [failure('integrator_unset', 'no integrator box is configured for this repository; set `git config landing.integratorMachine <pool member>` (or a landing.integrator box id)')], boxId);
    const target = request.integratorRepo || await integratorRepoOf(repo, deps);
    if (!target) return failed('integrator_repo_unset', [failure('integrator_repo_unset', `set \`git config landing.integratorRepo <checkout on ${machine}>\` to forward this hold`)], boxId);
    send = sendHold({ repo: target, programId, held: request.held === true, at: request.at, reason: request.reason, from, machine }, deps);
  } else {
    // An unknown `landing.transport` is refused by name, exactly as transportFor refuses it — never
    // silently sent over the bridge, which would hide a mistyped carrier.
    return failed('integrator_unreachable', [failure('integrator_unreachable', `landing.transport ${JSON.stringify(via)} is not a forward transport this build knows (only "pool" or "local")`)], boxId);
  }
  let outcome;
  try {
    outcome = await withDeadline(send, d.deadlineMs);
  } catch (error) {
    /* REPORT: any throw from the bridge seam is the same "not delivered" the caller reports. */
    return failed('refused', [failure((error && error.code) || 'propagate_failed', (error && error.message) || error)], boxId);
  }
  if (outcome === C_A_TIMEOUT) {
    // The leg was still open at the deadline: the write may yet land, and the reseed tick retries. This
    // is NOT a success — the caller must report `effective:false` and a next step.
    return { sent: false, acked: false, skipped: 'pending', state: HOLD_STATE.PENDING, at: null, boxId, rev: null, failures: [] };
  }
  if (outcome && outcome.acked === true) {
    return { sent: true, acked: true, skipped: null, state: HOLD_STATE.ACKNOWLEDGED, at: isoOf(d), boxId, rev: outcome.rev, failures: [] };
  }
  return { sent: Boolean(outcome && outcome.sent), acked: false, skipped: 'refused', state: HOLD_STATE.FAILED, at: null, boxId, rev: null, failures: (outcome && outcome.failures) || [failure('hold_not_acknowledged', 'the integrator did not acknowledge the hold')] };
}

/** The acknowledgement instant, ISO — the caller stamps `integrator.at` with it. */
function isoOf(d) {
  const ms = Number(d.now());
  return new Date(Number.isFinite(ms) ? ms : Date.now()).toISOString();
}

module.exports = {
  PROPAGATE_DEADLINE_MS,
  HOLD_STATE,
  parseJsonLine,
  readRole,
  localBoxId,
  integratorRepoOf,
  integratorMachineOf,
  transportNameOf,
  sendHold,
  sendHoldLocal,
  propagateHold,
};
