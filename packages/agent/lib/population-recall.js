'use strict';

// The per-prompt AGENT-MEMORY RECALL/READ read-through — the `memda_memory_recall` / `memda_memory_read`
// prelude and the whole-call budget every leg of it runs under.
//
// MOVE, NOT A REWRITE. Every function below is the one lib/population-readthrough.js held, unchanged.
// lib/population-readthrough.js sits against the 1500-line cap and must GROW
// `remoteAgentMemoryRecall` (an automatic recall dials zero or one machine), so the prelude moves
// FIRST, in its own commit, with no behaviour change.
//
// WHAT STAYED BEHIND. The rest of the read-through client — the routing snapshot, the closed operation
// vocabulary, `getClient`, the provenance blocks, the per-member/fan-out status memory and the two
// outcome recorders — is still lib/population-readthrough.js, and this prelude still runs on all of it.
// The pure fan-out leaf (the operation vocabulary, the row extractors, the reciprocal-rank merge and the
// coverage) is required from ./population-fanout directly, exactly as the read-through did.
//
// NO STATE OF ITS OWN. Nothing here starts work on its own, holds a singleton or dials a peer: identity
// is never re-derived on this path — the BOX proves the caller through its own CTM and passes the
// resolved scope IN as arguments.

// The fan-out leaf: pure, dependency-free, and it never back-edges into this module.
const {
  FANOUT_RECALL_RESERVE_MS,
  mergeMemberLegs,
  _fanoutLegs,
  _fanoutCoverage,
  _fanoutProvenance,
} = require('./population-fanout');

// ---- THE ONE-WAY SEAM back into lib/population-readthrough.js -------------------------------------
//
// This module is the LEAF of the pair and requires NOTHING back: `lint/dependency-rules.json` allows
// ZERO require cycles, and a `require('./population-readthrough')` here would close a 2-cycle — that
// module re-exports the two preludes below, so it already points at this file. The helpers are pushed IN
// instead, from the bottom of that module's own body (setReadthroughApi, called exactly once, after its
// `module.exports` exists) — the same one-way seam lib/brain-events.js is for brain.js (see that file's
// header; it is the repo's SCC cut). Load order is therefore irrelevant: whichever module
// is required first, the pair is complete by the time either body runs.
//
// Each binding is a thin delegate rather than a `const` destructured from a require, so the moved bodies
// below stay byte-for-byte the ones lib/population-readthrough.js held, and a call made before the
// read-through installed the api throws LOUDLY here instead of reading a null three frames down.
let installed = null;

function _api() {
  if (!installed) {
    throw new Error('population-recall: the read-through api is not installed — require lib/population-readthrough.js (its module body installs it via setReadthroughApi) before calling the agent-memory recall prelude');
  }
  return installed;
}

/** Called EXACTLY once, by lib/population-readthrough.js, at the bottom of its module body. */
function setReadthroughApi(api) {
  installed = api;
  RECALL_BUDGET_MS = api.RECALL_BUDGET_MS;
}

function getClient(...args) { return _api().getClient(...args); }
function noteReadthroughOutcome(...args) { return _api().noteReadthroughOutcome(...args); }
function noteFanoutOutcome(...args) { return _api().noteFanoutOutcome(...args); }
function provenance(...args) { return _api().provenance(...args); }
function partialProvenance(...args) { return _api().partialProvenance(...args); }
function homeUnavailableCoverage(...args) { return _api().homeUnavailableCoverage(...args); }
function _selfInstanceId(...args) { return _api()._selfInstanceId(...args); }

// The whole-call budget — a NUMBER, so unlike the helpers above it cannot be delegated through
// `_api()`. Every read of it sits inside the moved functions, all of which reach `_api()` through
// `getClient()` first, so this pre-install 0 is unreachable in practice (and the `_api()` throw above is
// what a caller actually sees).
let RECALL_BUDGET_MS = 0;

// ---- The agent-memory recall/read read-through ---------------------------
//
// The per-prompt hook recall (packages/ctm/lib/agent-memory-broker.js → Memda's
// `memda_memory_recall`) and the explicit `memda_memory_read` run on EVERY prompt, so their
// read-through carries a WHOLE-CALL budget: past it the caller's own local recall answers,
// marked partial. Identity is never re-derived on this path: the BOX proves the caller through
// its own CTM (lib/agent-memory-tools.js `_resolveScope`) and passes the resolved scope IN here, and
// the projection below is the ONLY identity this module ever puts on the wire — no `session`, no
// `scope`, no `owner` and (deliberately) no `native_memory`, which is a LOCAL checkout proof.

/** ONE deadline over a whole call (the routing status read AND the forward). */
function budgetDeadline(budgetMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => {
    try {
      controller.abort(new Error('population_read_deadline'));
    } catch {
      /* expected: an already-aborted controller ignores a second abort */
    }
  }, Math.max(1, Math.floor(Number(budgetMs) || 0)));
  if (typeof timer.unref === 'function') timer.unref();
  return {
    signal: controller.signal,
    dispose: () => {
      try {
        clearTimeout(timer);
      } catch {
        /* expected: nothing left to clear */
      }
    },
  };
}

/**
 * The EFFECTIVE whole-call budget is the TIGHTER of the client's configured
 * canvas (`recallBudgetMs`, RECALL_BUDGET_MS by default) and the budget the CALLER handed in — the
 * automatic recall path passes what is LEFT of CTM's own deadline, so the nested leg must fit inside
 * it. A `min` (never a hard override) keeps every existing call site exactly where it was, and a
 * malformed value falls back to RECALL_BUDGET_MS.
 */
function _effectiveBudget(client, budgetMs) {
  const configured = Number.isFinite(client.recallBudgetMs) && client.recallBudgetMs > 0 ? client.recallBudgetMs : RECALL_BUDGET_MS;
  const requested = Number.isFinite(budgetMs) && budgetMs > 0 ? budgetMs : RECALL_BUDGET_MS;
  return Math.min(configured, requested);
}

/**
 * One read under a WHOLE-CALL budget. `getClient().read()`'s own deadline covers the transport hop
 * only, and the routing status read that precedes it has its own — the budget bounds the SUM, so the race
 * below is what decides: an exhausted budget is the named `population_read_timeout`, never an
 * unbounded wait on a prompt. The held signal also aborts the underlying fetch, so a caller that
 * moved on leaves nothing running.
 */
async function readWithBudget(operation, payload, budgetMs) {
  const client = getClient();
  const budget = _effectiveBudget(client, budgetMs);
  const held = budgetDeadline(budget);
  const deadline = new Promise((resolve) => {
    held.signal.addEventListener('abort', () => {
      const refusal = { handled: true, ok: false, code: 'population_read_timeout', error: `population recall exceeded ${budget}ms`, route: null };
      // An exhausted whole-call budget IS a typed read-through refusal, so it is recorded here —
      // this outcome is produced by the race, not by the client's own `read()`, so it is the one site
      // outside that wrapper that must stamp the status snapshot.
      noteReadthroughOutcome(operation, refusal, Date.now());
      resolve(refusal);
    }, { once: true });
  });
  try {
    return await Promise.race([client.read(operation, payload, { signal: held.signal }), deadline]);
  } finally {
    held.dispose();
  }
}

/**
 * One agent-memory read outcome in the partial shape: `null` = not ours (stay local), `{result,
 * readThrough}` = the home's answer, `{result, partial:true, readThrough, coverage}` = the caller's
 * own local read, LOUDLY marked partial on both a typed refusal and an exhausted budget.
 */
async function _agentMemoryOutcome(operation, outcome, local) {
  if (!outcome.handled) return null;
  if (outcome.ok) return { result: outcome.result, readThrough: provenance(operation, outcome) };
  return {
    result: typeof local === 'function' ? await local() : null,
    partial: true,
    readThrough: partialProvenance(operation, outcome),
    coverage: homeUnavailableCoverage(),
  };
}

/** The FEDERATED `agent_memory.recall`, in `_agentMemoryOutcome`'s exact shape: this box's own
 * recall merged with every member leg. `partial` is true whenever a member did not answer. */
async function _recallFanout(fan, payload, local) {
  const localResult = typeof local === 'function' ? await local() : null;
  const localRecall = localResult && typeof localResult === 'object' && !Array.isArray(localResult) ? localResult : {};
  const localNotes = Array.isArray(localRecall.notes) ? localRecall.notes : [];
  const selfId = _selfInstanceId();
  const legs = _fanoutLegs('agent_memory.recall', fan, selfId, localNotes);
  const notes = mergeMemberLegs('agent_memory.recall', legs, payload.limit);
  const coverage = _fanoutCoverage(selfId, fan, legs);
  return {
    result: { ...localRecall, notes },
    partial: !coverage.complete,
    readThrough: _fanoutProvenance('agent_memory.recall', coverage),
    coverage,
  };
}

/**
 * One FAN-OUT under a WHOLE-CALL budget, the sibling of `readWithBudget`: the member legs get
 * `Math.max(100, budget - FANOUT_RECALL_RESERVE_MS)` so the local recall that answers past them still
 * fits the caller's own budget. An exhausted budget is the named `population_read_timeout`, never an
 * unbounded wait on a prompt.
 */
async function readMembersWithBudget(operation, payload, budgetMs) {
  const client = getClient();
  // The caller's remaining nested budget (`budgetMs`) tightens the leg.
  const budget = _effectiveBudget(client, budgetMs);
  const deadlineMs = Math.max(100, budget - FANOUT_RECALL_RESERVE_MS);
  const held = budgetDeadline(budget);
  const deadline = new Promise((resolve) => {
    held.signal.addEventListener('abort', () => {
      const refusal = { handled: true, ok: false, code: 'population_read_timeout', error: `population fan-out exceeded ${budget}ms`, members: [], route: null };
      // The race, not the client's own wrapper, produced this outcome — so it is recorded here.
      noteFanoutOutcome(operation, refusal, Date.now());
      resolve(refusal);
    }, { once: true });
  });
  try {
    return await Promise.race([client.readMembers(operation, payload, { deadlineMs, signal: held.signal }), deadline]);
  } finally {
    held.dispose();
  }
}

// ---- Step B: automatic recall dials ZERO or ONE machine ----
//
// The automatic per-prompt recall is a cost the PROMPT pays, and the fan-out must earn what it buys
// there: the primary IS the home and a standby is fed a full replica of it, so on those two roles
// this box already holds the rows the fan-out was asking the pool for. Only a THIRD member —
// configured, fed by replication, holding no full copy — has anything left to ask for, and then it
// asks exactly ONE machine, the primary, which is what `readWithBudget` already addresses
// (`snapshot.primaryInstanceId`). Every other surface keeps today's member fan-out byte for byte.

/**
 * The routing snapshot an automatic recall decides on, read the SAME way every other
 * read-through leg reads it (`getClient().route()` — one singleflight status call, TTL-cached, and it
 * never throws: an unreachable or malformed status is `{ mode: 'unknown' }`). `null` only when this
 * process has no client to read it from, which the caller treats exactly like `unknown`.
 */
async function _automaticRoute() {
  const client = getClient();
  if (!client || typeof client.route !== 'function') return null;
  return client.route();
}

/**
 * Does THIS machine already hold the assignment's data? `true` for the primary (`roots[0]`) and
 * for every standby root — a root is fed the home's rows, so its answer IS the pool's answer.
 * `_selfInstanceId()` reads the snapshot just cached and never dials; an unknown self is never
 * treated as a root, so the worst case is one dial, never zero-with-nothing.
 */
function _selfHoldsReplica(snapshot) {
  const roots = snapshot && Array.isArray(snapshot.roots) ? snapshot.roots : [];
  const self = _selfInstanceId();
  return Boolean(self) && roots.includes(self);
}

/**
 * The `agent_memory.recall` prelude for lib/agent-memory-tools.js's executeRecall. The caller's
 * resolved scope arrives as ARGUMENTS (never read from this module's own environment), and `local`
 * is the caller's own local recall, passed IN so this module holds no edge into the store.
 *
 * `options.surface` is the transport surface the caller arrived on: `'automatic'` is the
 * per-prompt hook recall, which dials ZERO or ONE machine (below); every other surface — and a caller
 * that names none, which is every earlier caller — keeps today's fan-out-then-home path.
 */
async function remoteAgentMemoryRecall({ query, limit, sessionId, repositoryId, memoryRepositoryId, allowGlobal = true, type = null } = {}, local = null, options = {}) {
  if (typeof sessionId !== 'string' || !sessionId) return null; // no proved caller -> stay local (the tool layer refuses)
  // The AUTOMATIC path (lib/agent-memory-tools.js#executeRecall) hands in what is
  // LEFT of the caller's deadline as `{ budgetMs }`, and BOTH legs below are carved out of that one
  // number. Absent (every explicit caller, every older dep bundle) it is RECALL_BUDGET_MS — today's path.
  const budgetMs = Number.isFinite(options && options.budgetMs) && options.budgetMs > 0 ? Math.floor(options.budgetMs) : RECALL_BUDGET_MS;
  const payload = {
    query: typeof query === 'string' ? query : '',
    limit,
    session_id: sessionId,
    repository_id: typeof repositoryId === 'string' && repositoryId ? repositoryId : null,
    // A verified global owner note is admitted by the BOX's own resolved scope — hence an explicit
    // `true` only, and only because the box already proved the caller.
    allow_global: allowGlobal === true,
    // The PORTABLE repository identity the caller's own scope answer proved. Unlike
    // `repository_id` (a machine-local git path) it names the same repository on every pool member, so a
    // member holding a replicated stamped note for it can serve it. Absent -> null, and today's answer.
    memory_repository_id: typeof memoryRepositoryId === 'string' && memoryRepositoryId ? memoryRepositoryId : null,
  };
  // The OPTIONAL closed knowledge-type filter (`'routing'`) rides the SAME closed
  // projection as the scope — but ONLY when the caller actually asked for one, so an untyped recall
  // sends the exact bytes it always has (no `type: null` on the wire) and every earlier caller, member
  // leg and home stays byte-identical. The home validates the value against the same closed set; this
  // module only bounds it (a non-string or blank value is simply no filter).
  const recallType = typeof type === 'string' && type.trim() ? type.trim() : null;
  if (recallType !== null) payload.type = recallType;
  // The AUTOMATIC surface dials ZERO or ONE machine, and never fans out.
  // The primary is the home and a standby holds a full replica, so both answer from here; an
  // unreadable or unconfigured assignment (`unknown` / `legacy`) answers from here too — a prompt is
  // never made to wait on a fan-out it cannot need. Only a THIRD member dials, and it dials the
  // PRIMARY alone, under the caller's own remaining budget and in the home leg's exact shape: a
  // refusal or an exhausted budget is this box's own answer, marked `partial`.
  if (options && options.surface === 'automatic') {
    const snapshot = await _automaticRoute();
    if (snapshot && snapshot.mode === 'readthrough' && !_selfHoldsReplica(snapshot)) {
      const outcome = await readWithBudget('agent_memory.recall', payload, budgetMs);
      return _agentMemoryOutcome('agent_memory.recall', outcome, local);
    }
    return null;
  }
  // The fan-out runs first, inside the same whole-call budget.
  const fan = await readMembersWithBudget('agent_memory.recall', payload, budgetMs);
  if (fan.handled) return _recallFanout(fan, payload, local);
  const outcome = await readWithBudget('agent_memory.recall', payload, budgetMs);
  return _agentMemoryOutcome('agent_memory.recall', outcome, local);
}

/** The `agent_memory.read` prelude (one note by id) for executeRead — the same contract as above. */
async function remoteAgentMemoryRead({ id, sessionId, repositoryId, allowGlobal = true } = {}, local = null) {
  if (typeof sessionId !== 'string' || !sessionId) return null;
  if (typeof id !== 'string' || !id) return null;
  const outcome = await readWithBudget('agent_memory.read', {
    id,
    session_id: sessionId,
    repository_id: typeof repositoryId === 'string' && repositoryId ? repositoryId : null,
    allow_global: allowGlobal === true,
  }, RECALL_BUDGET_MS);
  return _agentMemoryOutcome('agent_memory.read', outcome, local);
}

module.exports = {
  setReadthroughApi,
  remoteAgentMemoryRecall,
  remoteAgentMemoryRead,
};
