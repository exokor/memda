'use strict';

// The ONE replay runner every tier shares.
//
// ONE runner, the real path. `replayTurn` composes the production pre-recall decisions and the
// production recall exactly as the CTM broker does, and calls the REAL `executeRecall`; nothing here
// re-implements a leg, a filter or a rank. The ONLY injected seams are the two model completions
// (`planComplete`, `verifyComplete`), the scope client, a no-op `brainWrite`, a null `readthrough` and
// the clock — the same six the MCP server wires in `mcp-server/init/01.js:94` (`S.AGENT_MEMORY_DEPS`).
//
// The ordering is the broker's own (`packages/ctm/lib/agent-memory-broker.js#runPrepare`):
//   1. the turn gate (`lib/memory-turn-gate.js`) FIRST, so a machine turn never inherits the last
//      substantive prompt (broker.js:1258);
//   2. control-only substitution with the identity's prior substantive prompt (broker.js:1266-1272),
//      through the ONE shared policy (`packages/shared/agent-memory-query.js#controlOnlyMemoryPrompt`).
// Both are imported, never copied.

const tools = require('../../lib/agent-memory-tools');
const agentMemoryRecall = require('../../brain/agent-memory-recall');
const briefing = require('../../context/agent-memory-briefing');
const { memoryTurnGate } = require('@memda/ctm/lib/memory-turn-gate');
const { controlOnlyMemoryPrompt } = require('@memda/shared/agent-memory-query');
// The deadline is the broker's own pair, imported: Memda's
// window ends DEADLINE_OFFSET_MS before CTM's 7,152 ms race, so its answer is the one CTM records.
//
// REQUEST FIDELITY. The broker's code path (`runRecall`, broker.js:1158-1163) sends
// `budget: recipe.requestBudget` and `client: identity.client`. For the ordinary, non-owner-prose code
// path `noticeBudget === REQUESTED_BUDGET`, so `recipe.requestBudget === REQUESTED_BUDGET -
// NOTICE_WRAPPER_CHARS === RECALL_REQUEST_BUDGET` (broker.js:157) — the exported value this imports.
const {
  DEFAULT_DEADLINE_MS, DEADLINE_OFFSET_MS, RECALL_REQUEST_BUDGET,
} = require('@memda/ctm/lib/agent-memory-broker');

// The replay's own deadline: the broker default minus the broker's offset (7,152 - 300 = 6,852). Kept
// as an expression of the two imported constants so a broker change moves this with it.
const REPLAY_DEADLINE_MS = DEFAULT_DEADLINE_MS - DEADLINE_OFFSET_MS;

// MIRRORED VALUE. The M4 cap `k` is the broker's recall limit. `RECALL_LIMIT` is NOT exported
// from `packages/ctm/lib/agent-memory-broker.js` (it is a module-local `const RECALL_LIMIT = 5`
// at line 120), so this is the ONE production constant the replay mirrors as a literal, with this
// comment as its citation. Do not edit the broker to export it (out of scope for this lane).
const RECALL_K = 5;

/**
 * The caller class a REPLAY runs as.
 *
 * A replay over a frozen set is, BY CONSTRUCTION, a caller whose files are NOT on the replaying machine:
 * the frozen corpus holds rows and the stamps proving them, never the documents themselves. Production
 * defines exactly this class — `remote_caller` (`brain/knowledge-search.js#_isRemoteCaller`, the
 * rule at ~351-370): `buildScopeFilterSql`'s STAMPED-REPLICA branch 3 omits its "KNOWN foreign" origin
 * term for it (knowledge-search.js:517), so a stamped row's own `metadata_json.native_proof` — the
 * portable repository id plus the revision it proved — is its WHOLE eligibility and no file is opened
 * (`brain/agent-memory-native.js` stamped re-proof). This is the identity half of the freeze-time
 * snapshot: the freeze records the turn's portable `memory_repository_id`
 * (`freeze.js#memoryRepositoryBySession`) and the replay presents it as this caller, so a native row
 * delivered in production is admitted here on the same terms it was admitted there.
 *
 * CONSEQUENCE (documented limitation): an UNSTAMPED native row (no `native_proof.memory_repository_id` —
 * 9 of the 292 native rows measured in the last 3 days) has no stamp to stand on and is UNREACHABLE in
 * replay; production admits such a row only through this machine's raw-file proof (branch 2, a live
 * `native_memory` binding, which a frozen set cannot carry).
 */
const REPLAY_CALLER = Object.freeze({ remote_caller: true });

/**
 * The `recall` dependency, with the replay caller's class attached at this runner's OWN seam.
 *
 * `lib/agent-memory-tools.js#_readerIdentity` builds the store identity from the scope answer and does
 * NOT forward `remote_caller` (that file is another lane's recall behaviour; do not edit it).
 * `executeRecall`'s ONLY call on this dependency is `deps.recall.recallAgentMemory(args)`, with the
 * identity on `args.identity` (`_recallLegs`) — `readAgentMemory` belongs to `executeRead` and is never
 * reached from here. Wrapping that ONE entry point is therefore the whole identity change; every other
 * export of the module passes through untouched.
 */
const REPLAY_RECALL = {
  ...agentMemoryRecall,
  recallAgentMemory: (args = {}) => agentMemoryRecall.recallAgentMemory({
    ...args,
    identity: { ...args.identity, ...REPLAY_CALLER },
  }),
};

/**
 * The turn's frozen scope row, shaped exactly like `scopeRow()` in the planner test: the strict shape
 * `lib/agent-memory-tools.js#_scopePrimitives` validates (`ok`, non-empty session/client, integer
 * generation, nullable repository, nullable portable repository, optional native binding).
 *
 * The scope answer must carry the SAME identity fields CTM's `trustedIdentity` names
 * (`packages/ctm/lib/api/agent-memory.js#trustedIdentity`), because those are what the production
 * read path decides on. Without the caller's PORTABLE repository id
 * (`memory_repository_id`, forwarded by `lib/agent-memory-tools.js#_readerIdentity` into the store's
 * scope) `knowledge-search.js#buildScopeFilterSql` never emits its STAMPED-REPLICA branch 3, so a
 * replicated native row (a `memory-file` row another machine proved and stamped with
 * `metadata_json.native_proof.memory_repository_id`) can never be admitted — and native rows are the
 * overwhelming majority of real deliveries. The optional `native_memory` binding rides along exactly as
 * CTM sends it, so a locally-proved native row's own branch is reachable too.
 */
function scopeRowFor(turn) {
  const scope = turn && turn.scope ? turn.scope : {};
  const sessionId = scope.session_id || turn.session_key || 'replay-session';
  const row = {
    ok: true,
    session_id: sessionId,
    provider_session_id: scope.provider_session_id || `${sessionId}-provider`,
    repository_id: scope.repository_id === undefined ? null : scope.repository_id,
    process_generation: Number.isSafeInteger(scope.process_generation) ? scope.process_generation : 1,
    client: scope.client || turn.client || 'claude',
    memory_repository_id: scope.memory_repository_id === undefined ? null : scope.memory_repository_id,
  };
  // Only when the frozen turn actually carries one: `_scopePrimitives` treats an ABSENT key exactly like
  // a null one, but keeping the key out preserves the scope-row shape for every turn whose
  // identity had no native binding.
  if (scope.native_memory !== undefined) row.native_memory = scope.native_memory;
  return row;
}

/**
 * The `executeRecall` dependency bundle (the `makeDeps` shape of the planner test). Only the two model
 * completions, the scope client, a no-op `brainWrite`, a null `readthrough` and the clock are injected;
 * the store (`brain/agent-memory-recall.js`) and the briefing renderer (`context/agent-memory-briefing.js`)
 * are the REAL modules, over whatever brain the caller has initialized (the temp brain).
 *
 * @param {{ brain?: object, planComplete?: Function, verifyComplete?: Function,
 *           scope?: object|Function, now?: Function }} [env]
 */
function buildDeps({ brain = null, planComplete = null, verifyComplete = null, scope = null, now = null } = {}) {
  const readScope = typeof scope === 'function'
    ? scope
    : async () => (scope || scopeRowFor({ scope: {} }));
  const deps = {
    ctmContextClient: { agentMemoryScope: async (caller, opts) => readScope(caller, opts) },
    // The store module with the replay caller's class on its recall entry point — see
    // `REPLAY_RECALL` above. Every other export is the real module's, unchanged.
    recall: REPLAY_RECALL,
    // The runner never writes: a recall is read-only, so the write seam is a no-op that satisfies the
    // bundle's shape without touching the temp brain.
    brainWrite: async () => ({ ok: true }),
    briefing,
    readthrough: null,
  };
  if (typeof planComplete === 'function') deps.planComplete = planComplete;
  if (typeof verifyComplete === 'function') deps.verifyComplete = verifyComplete;
  if (typeof now === 'function') deps.now = now;
  return { deps, brain };
}

/**
 * Split an `executeRecall` result's `included_ids` into NOTE ids and RUNNING-FACT ids, keeping the
 * caller's order in both. `included_ids` is the id set the briefing rendered — canonical note ids plus
 * the situation-group fact ids — so a metric must not count a fact as an injected note.
 * A fact id is any included id that is not the id of an entry in `result.notes`.
 *
 * @param {object} result  an `executeRecall` result
 * @returns {{ notes: string[], factIds: string[] }}
 */
function splitIncludedIds(result) {
  const included = Array.isArray(result && result.included_ids) ? result.included_ids : [];
  const noteIds = new Set(
    (Array.isArray(result && result.notes) ? result.notes : [])
      .map((note) => (note && typeof note.id === 'string' ? note.id : null))
      .filter(Boolean),
  );
  const notes = [];
  const factIds = [];
  for (const id of included) {
    if (typeof id !== 'string' || !id) continue;
    if (noteIds.has(id)) notes.push(id);
    else factIds.push(id);
  }
  return { notes, factIds };
}

/**
 * Replay ONE turn through the production pre-recall gate and `executeRecall`.
 *
 * @param {object} turn  a ReplayTurn: turn_key, session_key, ts_ms, prompt, context_tail,
 *   client, prior_substantive_prompt, scope, delivered_before, job_kind.
 * @param {{ brain?: object, planComplete?: Function, verifyComplete?: Function, deadlineMs?: number,
 *           env?: Record<string,string> }} [env]  seams + per-call flag overrides.
 * @returns {Promise<{ gated: 'skipped'|'recalled', query: string, injected_ids: string[],
 *   fact_ids: string[], shadow_ids: string[], plan_outcome: string|null, status: string,
 *   reason: string|null, elapsed_ms: number, scanned: number|null, retrieval_ms: number|null }>}
 */
async function replayTurn(turn, env = {}) {
  const overrides = env.env && typeof env.env === 'object' ? env.env : {};
  const saved = {};
  const keys = Object.keys(overrides);
  for (const key of keys) {
    saved[key] = process.env[key];
    process.env[key] = String(overrides[key]);
  }
  try {
    const client = turn.client || 'claude';
    // 1. The production turn gate (pure). A machine turn is `skipped` and NOTHING is recalled — the
    //    real `executeRecall` is never reached.
    const gate = memoryTurnGate(turn.prompt, client);
    if (!gate.recall) {
      return {
        gated: 'skipped', query: '', injected_ids: [], fact_ids: [], shadow_ids: [],
        plan_outcome: null, status: 'skipped', reason: gate.reason || 'machine_turn', elapsed_ms: 0,
        scanned: null, retrieval_ms: null,
      };
    }
    // 2. The production control-only substitution, in the broker's order: a control-only turn with a
    //    remembered prior substantive prompt recalls THAT prompt (the caller supplies it on the turn).
    let query = turn.prompt;
    if (controlOnlyMemoryPrompt(turn.prompt)
      && typeof turn.prior_substantive_prompt === 'string' && turn.prior_substantive_prompt.trim()) {
      query = turn.prior_substantive_prompt;
    }
    const realStart = Date.now();
    // The clock seam: the turn's own ts_ms plus the REAL elapsed wall time, so a frozen turn replays
    // with a monotonic clock that starts at its own timestamp.
    const now = () => turn.ts_ms + (Date.now() - realStart);
    const scopeRow = scopeRowFor(turn);
    const { deps } = buildDeps({
      brain: env.brain, planComplete: env.planComplete, verifyComplete: env.verifyComplete,
      scope: scopeRow, now,
    });
    const args = {
      parent_agent_session_id: scopeRow.session_id,
      query,
      // Request fidelity with the broker's code path (broker.js:1158-1163): the same budget and the
      // same PROVED client the broker sends. Both come from production — the budget is the imported
      // `RECALL_REQUEST_BUDGET`, the client the frozen scope row.
      budget: RECALL_REQUEST_BUDGET,
      client: scopeRow.client,
      limit: RECALL_K,
      deadline_ms: Number.isSafeInteger(env.deadlineMs) ? env.deadlineMs : REPLAY_DEADLINE_MS,
      exclude_ids: Array.isArray(turn.delivered_before) ? turn.delivered_before : [],
    };
    if (typeof turn.context_tail === 'string') args.context_tail = turn.context_tail;
    if (turn.job_kind) args.job_kind = turn.job_kind;
    // The REAL executor, reached through the module object (never a destructured copy) so a test can
    // wrap the export with a counting spy.
    const result = await tools.executeRecall(deps, args, { memoryTelemetry: { surface: 'automatic' } });
    const observation = result && typeof result.observation === 'object' ? result.observation : null;
    const { notes, factIds } = splitIncludedIds(result);
    return {
      gated: 'recalled',
      query,
      // METRICS COUNT NOTES ONLY ("Injected is the included_ids of notes, excluding situation
      // facts"). `included_ids` also carries the RUNNING-FACT ids the briefing rendered, so the
      // two are separated here and the fact ids are reported on their own field.
      injected_ids: notes,
      fact_ids: factIds,
      shadow_ids: Array.isArray(result && result.shadow_ids) ? result.shadow_ids : [],
      plan_outcome: observation && observation.plan_outcome !== undefined ? observation.plan_outcome : null,
      // The count of native rows recall EXAMINED on this turn (0 means the replay
      // faked its caller identity and the trap fired). Surfaced on the result so a caller reads it
      // directly instead of wrapping `executeRecall` to reach the observation object.
      scanned: observation && Number.isFinite(observation.scanned) ? observation.scanned : null,
      // The RECALL STAGE's own wall ms (`observation.retrieval_ms`), surfaced
      // beside `scanned` so the per-stage p50/p95 can be aggregated over a run. NULL when the observation
      // carries none — a gated turn above, or an executor whose observation has no measured leg (the same
      // honesty `scanned` already keeps). `metrics.js` excludes the NULLs; nothing else reads this field.
      retrieval_ms: observation && Number.isFinite(observation.retrieval_ms) ? observation.retrieval_ms : null,
      status: result && result.status ? result.status : 'unknown',
      reason: result && typeof result.reason === 'string' ? result.reason : null,
      elapsed_ms: Math.max(0, now() - turn.ts_ms),
    };
  } finally {
    // Per-call env overrides are restored NO MATTER WHAT; a key absent before the call
    // is deleted again rather than left as an empty string.
    for (const key of keys) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  }
}

module.exports = {
  replayTurn,
  buildDeps,
  scopeRowFor,
  splitIncludedIds,
  REPLAY_DEADLINE_MS,
  // Re-exported (not re-declared) so a caller — and the test — reads the broker's own value through
  // this module instead of reaching across projects for it.
  RECALL_REQUEST_BUDGET,
  RECALL_K,
};
