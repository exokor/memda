'use strict';

// The CTM-side memory API. It owns one bounded broker and the two routes a qualified client uses:
//
//   POST /api/agent-memory/context   { ctm_session_id, provider_session_id, process_generation, client, prompt }
//        -> the broker's { status, context, included_ids, receipt_id, reason? }; the response's
//           `finish` is the DELIVERY acknowledgement (host channel handed off), never "the model
//           read/used it".
//   GET  /api/agent-memory/scope?agent_session_id=<id>
//        -> { ok, session_id, provider_session_id, repository_id, process_generation, client },
//           the trusted identity Memda resolves an MCP caller to. Read-only: it never acknowledges.
//
// Both routes require a NONEMPTY runtime bearer (lib/runtime-goal-api.js `resolveRuntimeGoalToken`)
// that equals the caller's — loopback alone is NOT authorization, because a session id is a claim,
// not authentication. Identity is resolved from CTM session state (getSession, findLiveSessionByAnyId,
// getRepositoryIdentity): never from caller text, never from cwd/path claims, and never by walking up
// to a parent for a child/subagent/delegated-worker caller.
//
// FIRST-TURN SCOPE: a fresh root session
// has a stored cwd but no canonical descriptor yet, so its first turn used to answer `repository_id:
// null`. Both read paths now wait ONCE (bounded, single-flight, best effort) on the OPTIONAL
// `prepareRepositoryIdentity` seam wired by lib/agent-memory-bootstrap.js — which merely awaits the
// workspace runtime's EXISTING refresh — and then RE-PROVE the identity before answering: a session
// replaced or a provider relinked during the wait is refused, and preparation is never authority.
//
// `register()` is called UNCONFIGURED by tools/generate-route-golden.js, so nothing here may touch
// deps at registration time.

const crypto = require('node:crypto');
const { registerApiRoutes } = require('../api-router');
const { resolveRuntimeGoalToken, equalToken } = require('../runtime-goal-api');
// The CLOSED portable-scope reason vocabulary, imported rather than re-declared, so the
// reason this route publishes and the reason the resolver produced can never drift.
const { REPOSITORY_SCOPE_REASONS } = require('../agent-memory-repository-scope');
// The ONE sentinel that asks the SAME native-locator builder for EVERY
// repository this host proves, instead of for one caller's. It is a module constant (a Symbol), never a
// request value: no caller can widen its own scope by naming it.
const { ALL_REPOSITORIES } = require('../agent-memory-native-scope');
// The PURE
// shared contract owns the optional source-binding validation (both options absent or both present
// and bounded) and the closed actor/source vocabulary. This route only ever RELAYS the binding — it
// never derives authority from request fields.
// Also reads TOOL_RECALL_REASONS from it: the SHARED closed tool-layer wrapper
// vocabulary (caller_unresolved / scope_changed / scope_unavailable / invalid_query / invalid_budget).
// The API attempt lane must recognise exactly the reasons the broker can now settle with, and no other
// string can become an attempt reason.
const {
  normalizeSourceBinding, ORIGIN_SCHEMA_VERSION, TOOL_RECALL_REASONS,
  isBoundedId, isSha256Hex,
} = require('@memda/shared/agent-memory-contract');
// The ONE closed delivery-carrier stage vocabulary (pure, no I/O). The API RE-SANITIZES
// the stage the broker handed it — a field crossing a producer/consumer seam is re-checked, not trusted.
const { sanitizeDeliveryCarrierStage } = require('@memda/shared/agent-memory-delivery-contract');
// The ONE closed plan-outcome vocabulary and its two bounds, re-applied at this
// write boundary (a field crossing the broker -> API seam is re-checked, never trusted) before the
// ledger payload is built.
const {
  boundedPlanOutcome, boundedPlannerMs, boundedShadowIds, MAX_SHADOW_IDS, boundedVerifierLabels,
  boundedStageMs, boundedEmptyReason,
} = require('../agent-memory-plan-fields');
// The ONE response-lifecycle owner — the fixed carrier stages, the
// exactly-once settle, the permanent late-`error` sink and the "removes only its own listeners"
// discipline. This route and lib/api/ingress.js are both thin wrappers around it.
const { registerMemoryDeliveryLifecycle } = require('../agent-memory-delivery-lifecycle');
const { detectAgentType } = require('../agent-capabilities');
const { isWorkerSession } = require('../session-class');
// The live "Situation" notice is NOT
// required here. This module sits in a 4-node dependency cycle — lib/agent-memory-bootstrap.js requires
// it, lib/owner-presence-runtime.js requires that bootstrap, and lib/situation-notice.js requires that
// runtime — so a static `require('../situation-notice')` would close the cycle
// (lib/owner-presence-runtime -> lib/situation-notice -> lib/api/agent-memory -> lib/agent-memory-bootstrap)
// and redden the only-down cycle ratchet. The accessor is INJECTED instead, by the composition root,
// through configure({ situationNotices }) — see situationNoticeFor() and server/init/14.js.
const {
  createAgentMemoryBroker, createMemdaRecall,
  // The ONE normalizer owner for the bounded attempt observation/timing and the
  // closed backend-code vocabulary. The API REUSES the broker's exports so the wire vocabulary — the
  // closed 40-literal omission allowlist, the twelve safe backend codes and the count caps — has
  // exactly one definition and the writer cannot drift from the producer.
  boundedObservation: boundedAttemptObservation,
  boundedElapsedMs: boundedAttemptElapsed,
  sanitizeBackendCodes,
} = require('../agent-memory-broker');

const MAX_CONTEXT_BODY_BYTES = 32768;
const SCOPE_DIAGNOSTIC = 'agent-memory-scope';
// The two bases the ONE resolver may produce for a proved source authority. Fixed literals,
// compared by identity: nothing on the request can name a basis, and a third basis would be unknown.
const SOURCE_AUTHORITY_JOURNAL_BASIS = 'journal';
const SOURCE_AUTHORITY_PAIRED_BASIS = 'paired_journal';
// The delivery ledger's own diagnostic kind. Production supplies ONLY recordSessionDiagnostic, so the
// broker's default sink writes here; selected/delivered/failed are the only outcomes.
const DELIVERY_DIAGNOSTIC = 'agent-memory-delivery';
// The ATTEMPT lane is its own kind, deliberately distinct from the delivery
// ledger above and from the scope answer. It observes one broker invocation, not a hand-off, so it
// carries or implies nothing about the model having read (or used) the memory.
const ATTEMPT_DIAGNOSTIC = 'agent-memory-attempt';
// The attempt ENVELOPE version this module actually writes. It is the schema a
// reader must understand to parse the attempt lane, recorded here as the single authority — the
// runtime capability report (lib/agent-memory-runtime.js) reads THIS export rather than
// re-declaring the number, so a report can never advertise a schema the writer does not emit.
// Raised it to 2: the envelope also carries the monotonic elapsed time and the bounded backend
// observation (counts + a fixed-code omission map).
// Raises it to 3: the closed reason vocabulary now also admits the shared tool-layer wrapper
// reasons (caller_unresolved / scope_changed / scope_unavailable / invalid_query / invalid_budget), and
// `backend_codes` can carry the same five codes, so a reader must understand schema 3.
// Raises it to 4: the attempt STATUS vocabulary
// now also admits `skipped` (a harness/machine turn the CTM turn gate did not recall), so a reader
// must understand schema 4.
const ATTEMPT_SCHEMA_VERSION = 4;

// The closed attempt envelope. Every value below is a FIXED code or a bounded
// count: no prompt/query/context/rendered text, no source ids, no provider session or token, no
// repository/absolute path/cwd, no arbitrary exception text and no unknown object field can cross it.
// `skipped` is the CTM turn gate's own settle — the turn was a harness/machine turn, so
// no recall request went out and the single attempt row records it (reason `machine_turn`).
const ATTEMPT_STATUSES = Object.freeze(['ok', 'empty', 'degraded', 'refused', 'skipped']);
// The known result reasons a broker invocation can settle with. A transport HTTP status is a KNOWN,
// bounded code and is normalized to one fixed token (`transport_status`); anything else that is not on
// this list becomes `unknown`, so no raw provider text can ride the reason field.
const ATTEMPT_REASONS = Object.freeze([
  'deadline', 'capacity', 'malformed', 'oversize', 'transport', 'transport_status',
  'jsonrpc_error', 'tool_error', 'recall_degraded', 'recall_failed', 'identity_changed', 'unknown',
  // The per-note verifier's
  // fail-closed empty reason — the recall tool reports it (packages/agent/lib/agent-memory-tools.js) when
  // the verifier ran and kept nothing. Without a literal here `attemptReason` would collapse it to
  // `unknown`, and the gate-health check could not tell a withheld turn from a machine turn. Like the
  // other result reasons it is a fixed literal of this closed set, never caller-supplied text.
  'verifier_withheld',
  // The SHARED closed tool-layer wrapper reasons, imported rather than re-declared so the
  // broker's producers and this writer can never drift. They are literals of a closed set — the
  // "no arbitrary exception string" rule below is unchanged.
  //
  // The same array now also carries the
  // four RESULT reasons the recall tool reports (`caller_deadline`, `budget_omitted`, `no_signal_terms`,
  // `no_candidates`), so a Memda verdict reaches the attempt row with exactly the reason Memda named
  // They arrive through this spread — never as duplicated literals — so the two lists cannot
  // disagree, and `attemptReason` below can never collapse one of them to `unknown`.
  ...TOOL_RECALL_REASONS,
]);
// The clients CTM can actually carry memory to (verified client contract matrix:
// Claude, Codex, Gemini, Cursor, OpenCode). DSH is deliberately absent — its ACP admission rejects
// embedded resource blocks, so CTM must never claim automatic inclusion for it. An identity for a
// client outside this set gets NO attempt observation at all: an unknown client can never nominate
// itself into the diagnostic ring.
const MEMORY_CLIENTS = Object.freeze(['claude', 'codex', 'gemini', 'cursor', 'opencode']);

let _deps = null;
let _broker = null;

// The provider session id the native runtime is CURRENTLY linked to. Both spellings are the same
// value in different eras of the receiver (lib/telemetry-receiver.js:281-299, 403-404); if they
// disagree the mapping is conflicting and there is no trustworthy provider id at all.
function providerSessionIdOf(session) {
  const claudeSessionId = typeof session._claudeSessionId === 'string' && session._claudeSessionId ? session._claudeSessionId : '';
  const sessionToken = typeof session.sessionToken === 'string' && session.sessionToken ? session.sessionToken : '';
  if (claudeSessionId && sessionToken && claudeSessionId !== sessionToken) return { ok: false, reason: 'provider_conflict' };
  const providerSessionId = claudeSessionId || sessionToken;
  if (!providerSessionId) return { ok: false, reason: 'provider_unknown' };
  return { ok: true, providerSessionId };
}

// The SAME derivation lib/telemetry-receiver.js#sessionProcessGeneration performs (line 323): an
// unknown/missing generation is null and refuses — never substituted with `0` or a timestamp.
function sessionGeneration(session) {
  const raw = session._modelProcessGeneration ?? session._ptySpawnedAt ?? session.createdAt;
  if (Number.isSafeInteger(raw) && raw >= 0) return raw;
  if (typeof raw !== 'string' || !/^(0|[1-9][0-9]*)$/.test(raw)) return null;
  const generation = Number(raw);
  return Number.isSafeInteger(generation) ? generation : null;
}

function repositoryIdentity(session) {
  const getRepositoryIdentity = _deps && _deps.getRepositoryIdentity;
  if (typeof getRepositoryIdentity !== 'function') return null;
  try {
    const repo = getRepositoryIdentity(session);
    return typeof repo === 'string' && repo ? repo : null;
  } catch {
    // REPORT: an unprovable repository identity is reported as null (the session scope), never
    // guessed from cwd. Only a reason code is logged — the error text may carry private paths.
    console.error('[agent-memory] getRepositoryIdentity failed (reason=repository_identity_failed)');
    return null;
  }
}

// Integration: the SEPARATE, nullable portable `memory_repository_id`.
// It is derived by the injected resolver (lib/agent-memory-repository-bootstrap.js) from the runtime's
// own fresh registered observation plus the host's registrations (the environment spelling, or the
// owner-only `trusted_repo_roots` setting) — never from a request, a claim, a URL, an MCP
// argument or a prompt body, and never from the local `repository_id` above. An unprovable identity is
// null (the session scope), never a guess, never a fallback.
//
// The accessor may publish the richer sibling `resolution(session)` beside the id
// string. When it does, ONE call answers the id, the FIXED reason and the since-boot counts, so this
// module never re-runs (and never re-counts) a lookup. The plain string accessor keeps exactly its old
// behaviour, and NOTHING about the portable axis is read from the request.
const PORTABLE_REASON_CODES = Object.freeze([...REPOSITORY_SCOPE_REASONS, 'repository_scope_failed']);
const MAX_PORTABLE_REASON_KEYS = 16;

// The bounded diagnostics block, or null when there is nothing to explain: no richer seam, or no
// registration was in play at all. A FIXED reason code (or null = resolved), the registration source
// and the since-boot counts — never a path, a remote, a label or an exception string.
function portableDiagnostics(resolved) {
  if (!resolved || typeof resolved !== 'object') return null;
  const source = resolved.registration_source === 'env' || resolved.registration_source === 'setting'
    ? resolved.registration_source : null;
  if (!source) return null;
  const reason = typeof resolved.reason === 'string' && PORTABLE_REASON_CODES.includes(resolved.reason)
    ? resolved.reason : null;
  const raw = resolved.lookups && typeof resolved.lookups === 'object' ? resolved.lookups : null;
  const lookups = { resolved: 0, unresolved: {} };
  if (raw) {
    if (Number.isSafeInteger(raw.resolved) && raw.resolved >= 0) lookups.resolved = raw.resolved;
    const unresolved = raw.unresolved && typeof raw.unresolved === 'object' ? raw.unresolved : null;
    if (unresolved) {
      for (const key of Object.keys(unresolved).slice(0, MAX_PORTABLE_REASON_KEYS)) {
        // Only the CLOSED reason vocabulary can become a counter key: a foreign string is dropped, so no
        // caller-supplied text can ever ride this payload.
        if (!PORTABLE_REASON_CODES.includes(key)) continue;
        const count = unresolved[key];
        if (Number.isSafeInteger(count) && count >= 0) lookups.unresolved[key] = count;
      }
    }
  }
  return { reason, registration_source: source, lookups };
}

function portableRepositoryAxis(session) {
  const getMemoryRepositoryIdentity = _deps && _deps.getMemoryRepositoryIdentity;
  if (typeof getMemoryRepositoryIdentity !== 'function') return { memory_repository_id: null, diagnostics: null };
  try {
    if (typeof getMemoryRepositoryIdentity.resolution === 'function') {
      const resolved = getMemoryRepositoryIdentity.resolution(session);
      const id = resolved && typeof resolved.memory_repository_id === 'string' && resolved.memory_repository_id
        ? resolved.memory_repository_id : null;
      return { memory_repository_id: id, diagnostics: portableDiagnostics(resolved) };
    }
    const id = getMemoryRepositoryIdentity(session);
    return {
      memory_repository_id: typeof id === 'string' && id ? id : null,
      diagnostics: null,
    };
  } catch {
    // REPORT: a FIXED reason code only — the error text may carry private paths or a remote URL.
    console.error('[agent-memory] getMemoryRepositoryIdentity failed (reason=repository_scope_failed)');
    return { memory_repository_id: null, diagnostics: null };
  }
}

// The scope VERDICT the diagnostic ring records keeps the portable reason beside `ok`, and
// only for the answers whose registration source actually participated — an answer with nothing to
// explain stays the byte-for-byte `{ ok: true }` row it has always been.
function scopeVerdictDetails(identity) {
  if (!identity || !('memory_repository_reason' in identity)) return { ok: true };
  return { ok: true, memory_repository_reason: identity.memory_repository_reason };
}

// The TRUSTED native-memory locator bindings, computed by the injected
// builder (lib/agent-memory-native-scope.js, wired by lib/agent-memory-bootstrap.js) from FRESH
// canonical workspace descriptors — never from caller text, cwd or a decoded slug. The builder is
// synchronous and I/O-free; a missing/failing builder yields an EMPTY binding set (never a guess).
//
// The builder's FIXED reason codes ride along on the scope answer, so
// an operator (and the memory caller) can tell "no repository session" from "ambiguous namespace"
// from "no builder wired" instead of seeing one indistinguishable empty set. The codes are
// allow-listed here, deduped and bounded: a raw error, a path or any other builder text can never
// cross this boundary.
const NATIVE_REASON_CODES = Object.freeze([
  'native_binding_unavailable',
  'native_main_root_unproven',
  'native_namespace_ambiguous',
  'native_namespace_unencodable',
  'native_repository_unbound',
  'native_repository_unresolved',
  'native_scope_empty',
  'native_scope_unavailable',
]);
const MAX_NATIVE_REASONS = 8;

function _nativeReasons(raw) {
  const list = Array.isArray(raw) ? raw : [];
  const out = [];
  for (const reason of list) {
    if (typeof reason === 'string' && NATIVE_REASON_CODES.includes(reason) && !out.includes(reason)) out.push(reason);
    if (out.length >= MAX_NATIVE_REASONS) break;
  }
  return out;
}

function nativeMemoryBinding(repositoryId) {
  if (typeof repositoryId !== 'string' || !repositoryId) {
    return { version: 1, bindings: [], reasons: ['native_binding_unavailable'] };
  }
  const build = _deps && _deps.buildNativeMemoryScope;
  if (typeof build !== 'function') {
    return { version: 1, bindings: [], reasons: ['native_binding_unavailable'] };
  }
  let built = null;
  try {
    // The caller's repository is passed IN, so the builder can select it BEFORE its own binding cap
    // (a global cap would otherwise hand a caller in a later-sorting repository an empty set).
    built = build(repositoryId);
  } catch {
    // REPORT: reason code only — a builder failure is "no native scope", never a private read.
    console.error('[agent-memory] buildNativeMemoryScope failed (reason=native_scope_failed)');
    return { version: 1, bindings: [], reasons: ['native_scope_unavailable'] };
  }
  if (!built || typeof built !== 'object' || !Array.isArray(built.bindings)) {
    return { version: 1, bindings: [], reasons: ['native_scope_unavailable'] };
  }
  // Every binding's `repository_id` is EXACTLY the caller's scope repository. A binding
  // for another repository is not this caller's native storage and is dropped here.
  const bindings = built.bindings.filter((binding) => binding && binding.repository_id === repositoryId);
  const reasons = _nativeReasons(built.reasons);
  if (!bindings.length && !reasons.includes('native_binding_unavailable')) reasons.push('native_binding_unavailable');
  return { version: 1, bindings, reasons };
}

// ── The REGISTERED-REPOSITORY list ────────────────────────────────
//
// WHY IT EXISTS. A native memory-file note can only be PROVEN on the machine that holds its file
// (binding -> symlink-free path -> SHA equality), so a replica of that row on another machine is never
// recallable. The import loop therefore records, on the ORIGIN machine and at import time, which
// repository it proved the note against — and it can only name a repository by its PORTABLE id if CTM
// tells it which repositories this machine registers, and with which locators.
//
// The list is built by the SAME builder the scope answer uses: `ALL_REPOSITORIES` asks it for every
// proved repository instead of for one caller's, and each entry's portable id is resolved through the
// SAME bootstrap accessor the scope answer resolves through. There is no second locator builder and
// no second registration reader, so the two answers can never disagree about a repository.
//
// A repository that proves a checkout but resolves NO portable id is not listed: it is COUNTED under
// its FIXED reason code (the closed REPOSITORY scope vocabulary), so "nothing is registered on this
// machine" is distinguishable from "the answer was empty" — and the caller can count the same thing.
// Registers, and proves, nothing about a repository that has no live fresh descriptor.

// One bounded `{ <reason>: count }` object, in the FIXED vocabulary order: the keys are the closed
// reason literals only, so no caller-supplied text and no raw error can ever become a key.
function _repositoryListCounts(counts) {
  const out = {};
  for (const reason of PORTABLE_REASON_CODES.slice(0, MAX_PORTABLE_REASON_KEYS)) {
    if (counts[reason]) out[reason] = counts[reason];
  }
  return out;
}

// `{ ok: true, repositories, unregistered }` or `{ ok: false, error }` — the route below is the only
// thing that answers it, and it answers 503 (never an empty list) when the seam cannot be read.
function buildNativeRepositoryList() {
  const build = _deps && _deps.buildNativeMemoryScope;
  if (typeof build !== 'function') return { ok: false, error: 'native_scope_unavailable' };
  let built = null;
  try {
    built = build(ALL_REPOSITORIES);
  } catch {
    // REPORT: reason code only — a builder failure is "no repository list", never an empty one (an
    // empty list would read as "this machine registers nothing" and would unregister every repository).
    console.error('[agent-memory] buildNativeMemoryScope failed (reason=native_scope_failed)');
    return { ok: false, error: 'native_scope_unavailable' };
  }
  if (!built || typeof built !== 'object' || !Array.isArray(built.repositories)) {
    return { ok: false, error: 'native_scope_unavailable' };
  }

  const accessor = _deps && _deps.getMemoryRepositoryIdentity;
  // The richer seam when it is installed; without it NOTHING can be attributed on this host, which
  // is exactly the resolver's own verdict for missing inputs (`repository_scope_unavailable`).
  const resolution = accessor && typeof accessor.resolution === 'function' ? accessor.resolution.bind(accessor) : null;
  const counts = Object.create(null);
  const count = (reason) => {
    const key = typeof reason === 'string' && PORTABLE_REASON_CODES.includes(reason) ? reason : 'repository_scope_failed';
    counts[key] = (counts[key] || 0) + 1;
  };

  const repositories = [];
  for (const entry of built.repositories) {
    if (!entry || typeof entry !== 'object' || typeof entry.repository_id !== 'string' || !entry.repository_id) {
      count('repository_scope_failed'); // a malformed builder entry can never be listed or guessed at
      continue;
    }
    let resolved = null;
    if (resolution) {
      try {
        // The entry's own REPRESENTATIVE ROOT SESSION: the id is resolved from that session's trusted
        // state, exactly as the scope answer resolves its caller's — never from the repository path.
        resolved = resolution(entry.session);
      } catch {
        // REPORT: reason code only — an unprovable identity is counted, never guessed, and never a
        // failed request. The exception text may carry private paths.
        console.error('[agent-memory] getMemoryRepositoryIdentity failed (reason=repository_scope_failed)');
        resolved = null;
      }
    }
    const memoryRepositoryId = resolved && typeof resolved.memory_repository_id === 'string' && resolved.memory_repository_id
      ? resolved.memory_repository_id : null;
    if (!memoryRepositoryId) {
      count(resolved && typeof resolved.reason === 'string' && resolved.reason
        ? resolved.reason
        : resolution ? 'repository_scope_failed' : 'repository_scope_unavailable');
      continue;
    }
    const nativeMemory = entry.native_memory && typeof entry.native_memory === 'object' ? entry.native_memory : null;
    // Every binding's `repository_id` is EXACTLY this entry's repository, the same filter the
    // scope answer applies to its caller's bindings. The binding objects themselves are RELAYED — this
    // route never re-derives a locator.
    const bindings = nativeMemory && Array.isArray(nativeMemory.bindings)
      ? nativeMemory.bindings.filter((binding) => binding && binding.repository_id === entry.repository_id)
      : [];
    repositories.push({
      memory_repository_id: memoryRepositoryId,
      repository_id: entry.repository_id,
      native_memory: { version: 1, bindings },
    });
  }
  return { ok: true, repositories, unregistered: _repositoryListCounts(counts) };
}

function handleRepositories(req, res) {
  // EXACTLY the scope route's caller proof: a nonempty runtime bearer that equals ours. This answer
  // names every repository on the host, so loopback alone is NOT authorization here either.
  if (!requireRuntimeBearer(req, res)) return true;
  const list = buildNativeRepositoryList();
  if (!list.ok) return sendJson(res, 503, { ok: false, error: list.error });
  return sendJson(res, 200, { ok: true, repositories: list.repositories, unregistered: list.unregistered });
}

// The session's OWN focus axes, read from fields ALREADY on the live session record
// — never a request field, never a DB read, never the network. `branch` is the session's Git branch
// (server-state.js:61 typedef; read the same way at lib/api/fleet.js:557 and lib/session-standup.js:551,
// with the same `gitBranch`/`worktreeStatus.branch` alternates those readers accept). An absent value
// returns `''` so the caller adds NO key, keeping a session with no axes byte-identical to the earlier one.
//
// The session record carries NO `program_ids` and NO `model_route` field, so those two keys are simply
// absent from the identity: program membership is a `program_members` table read (stamped onto payload
// rows as `row.program` by lib/program/payload-program.js#annotateProgramRows, never onto the live
// session), and the resolved model route is a PER-TURN value in the `runtime_turns.modelRoute` column
// (lib/memda/turn/parts/02-handle-memda.js:608), not a session property.
function memoryBranchOf(session) {
  const raw = session.branch || session.gitBranch
    || (session.worktreeStatus && session.worktreeStatus.branch);
  return typeof raw === 'string' && raw.trim() ? raw.trim() : '';
}

// The ONE place a live CTM session becomes a trusted identity. `{ ok: false, reason }` is the typed
// refusal; the caller (or broker) never sees a partially resolved identity.
function trustedIdentity(session) {
  if (!session || typeof session !== 'object' || !session.id) return { ok: false, reason: 'unknown_session' };
  // A delegated worker is refused outright rather than resolved to its lead: the worker's memory
  // scope is the worker, and substituting the parent would hand it the lead's private context.
  if (isWorkerSession(session)) return { ok: false, reason: 'delegated_worker' };
  const provider = providerSessionIdOf(session);
  if (!provider.ok) return provider;
  const generation = sessionGeneration(session);
  if (generation === null) return { ok: false, reason: 'generation_unknown' };
  const client = detectAgentType(session.cmd);
  if (!client) return { ok: false, reason: 'client_unknown' };
  const portable = portableRepositoryAxis(session);
  const branch = memoryBranchOf(session);
  return {
    ok: true,
    identity: {
      session_id: String(session.id),
      provider_session_id: provider.providerSessionId,
      // The LOCAL Git identity (unchanged) and, beside it, the nullable PORTABLE identity. Both are
      // derived from this session's own trusted state; neither is ever read from the request.
      repository_id: repositoryIdentity(session),
      memory_repository_id: portable.memory_repository_id,
      process_generation: generation,
      client,
      // The session's own Git branch, so the broker can hand Memda the focus axis
      // a running-facts `branch` subject is keyed on. Added ONLY when the session carries one, so a
      // session without it reads exactly the earlier identity (no key, no shape change).
      ...(branch ? { branch } : {}),
      // When a registration source participated, the portable axis explains itself —
      // the FIXED reason (null = resolved) and the per-reason counts of lookups since boot. Values
      // contain no path, remote or label. An answer with no registration in play adds no field at all,
      // so every earlier caller reads exactly the payload it read before.
      ...(portable.diagnostics ? {
        memory_repository_reason: portable.diagnostics.reason,
        memory_repository_lookups: portable.diagnostics.lookups,
      } : {}),
      // The scope answer carries the trusted native locator bindings beside the existing
      // identity fields. They are STORAGE LOCATORS only — the repository identity above stays the
      // caller's Git common dir, and nothing here widens the caller's reach.
      native_memory: nativeMemoryBinding(repositoryIdentity(session)),
    },
  };
}

// The broker's trusted resolver, injected at configure(). It re-reads the session by its own id and
// returns null for anything that does not resolve — the caller's claim is compared against this by
// the broker, both before the private read and again after every await.
//
// FIRST-TURN SCOPE: a fresh root session
// has a stored cwd but no canonical descriptor yet, so its identity would carry `repository_id: null`
// on the very first turn (the first-turn gap: hook fired, a source-backed preference existed, the model still
// answered UNKNOWN). When — and only when — the claim NAMES this trusted identity, this resolver waits
// (bounded, single-flight, best effort) on the OPTIONAL `prepareRepositoryIdentity` seam, which awaits
// the workspace runtime's existing refresh, and then RE-PROVES the identity before returning it: a
// session replaced or a provider relinked during the wait is refused (`null`), never handed a private
// read. Preparation never rejects and never has authority — the re-read below is the authority.
async function resolveTrustedSession(claim) {
  const getSession = _deps && _deps.getSession;
  if (typeof getSession !== 'function' || !claim || !claim.ctm_session_id) return null;
  let session = null;
  try {
    session = getSession(claim.ctm_session_id);
  } catch {
    // REPORT: a failed session read is "no trusted identity", never a private read. Reason code only.
    console.error('[agent-memory] getSession failed (reason=session_read_failed)');
    return null;
  }
  const trusted = trustedIdentity(session);
  if (!trusted.ok) return null;
  // An invalid claim, another session's alias, a child or a worker is refused by the broker exactly as
  // before and never primes repository work: preparation requires the claim to name this identity.
  if (!claimNamesIdentity(claim, trusted.identity)) return trusted.identity;
  if (!awaitsPreparation(session, trusted.identity)) return trusted.identity;
  return preparedIdentity(session, trusted.identity);
}

// The claim must NAME this trusted identity before any repository work is primed. `repository_id` is
// deliberately NOT compared: that is the field preparation may legitimately establish, and the broker
// still compares the final identity against the claim.
function claimNamesIdentity(claim, identity) {
  if (!claim || typeof claim !== 'object' || !identity) return false;
  return claim.ctm_session_id === identity.session_id
    && claim.provider_session_id === identity.provider_session_id
    && claim.process_generation === identity.process_generation
    && claim.client === identity.client;
}

// The OPTIONAL preparation seam. Absent (any configuration that does not wire it), it is a no-op; a
// missing cwd, a runtime without the refresh entry point, capacity, a throw, a rejection or the bounded
// wait expiring all resolve to "repository unresolved", and ordinary session/global recall continues.
// It never rejects, so no caller can be failed by it.
function prepareRepositoryIdentity(session) {
  const prepare = _deps && _deps.prepareRepositoryIdentity;
  if (typeof prepare !== 'function') return Promise.resolve();
  try {
    return Promise.resolve(prepare(session)).catch(() => {
      // REPORT: reason code only — a preparation failure is an unresolved repository, never a refusal.
      console.error('[agent-memory] prepareRepositoryIdentity failed (reason=repository_prepare_failed)');
    });
  } catch {
    // REPORT: a synchronously throwing seam is the same unresolved repository.
    console.error('[agent-memory] prepareRepositoryIdentity threw (reason=repository_prepare_failed)');
    return Promise.resolve();
  }
}

// Re-proves the identity AFTER an await. The very same object must still be live under the same CTM id
// (a replacement under the same id is refused), and the freshly derived identity must agree on session,
// provider, process generation and client; otherwise the caller is refused BEFORE any private read. The
// repository id is intentionally RE-READ rather than compared, and the native bindings are recomputed
// from the descriptor that exists now: turning `null` into the canonical repository is exactly what the
// preparation is for.
function revalidatedIdentity(session, before) {
  const getSession = _deps && _deps.getSession;
  if (typeof getSession !== 'function' || !session || !before) return null;
  let again = null;
  try {
    again = getSession(session.id);
  } catch {
    // expected: a failed re-read is answered as an unknown identity, never trusted from the old object
    console.error('[agent-memory] getSession re-read failed (reason=session_read_failed)');
    return null;
  }
  if (again !== session) return null;
  const trusted = trustedIdentity(session);
  if (!trusted.ok) return null;
  const after = trusted.identity;
  if (after.session_id !== before.session_id
    || after.provider_session_id !== before.provider_session_id
    || after.process_generation !== before.process_generation
    || after.client !== before.client) return null;
  return after;
}

// The one place both read paths wait for an OPTIONAL preparation and then re-prove the identity. The
// wait happens strictly AFTER authentication, the trusted root/provider/generation checks and the exact
// requested-id validation — never for a worker, a child, an invalid claim or an alias.
async function preparedIdentity(session, before) {
  await prepareRepositoryIdentity(session);
  return revalidatedIdentity(session, before);
}

// A wait is owed ONLY when the OPTIONAL seam is actually configured, the caller's repository is still
// UNRESOLVED (the first turn) AND the session has a stored location to observe. A deployment that
// never wires the seam keeps the old synchronous answer exactly — no await, no extra identity read, no
// extra ruling — and so does every request whose repository is already resolved.
function awaitsPreparation(session, identity) {
  if (!_deps || typeof _deps.prepareRepositoryIdentity !== 'function') return false;
  if (!identity || identity.repository_id) return false;
  const dir = session && (session.worktree_path || session.cwd);
  return typeof dir === 'string' && dir.length > 0;
}

function recordDiagnostic(sessionId, kind, details) {
  const sink = _deps && _deps.recordSessionDiagnostic;
  if (typeof sink !== 'function' || !sessionId) return;
  try {
    // Only structured, non-private fields: never the query or the recalled text.
    sink(sessionId, kind, details);
  } catch (error) {
    // REPORT: the diagnostic ring is an observation; it may never fail the turn it observes.
    console.error('[agent-memory] recordSessionDiagnostic failed (reason=diagnostic_write_failed)');
  }
}

// ── The injection LEDGER ────
// The delivery sink below is the ONE seam EVERY injection passes through (the broker calls it once for
// the selection and once for the terminal settlement), so the durable ledger is written HERE, beside
// the diagnostic ring — never as a second observation path.
//
// TRANSPORT. Both writes are TYPED DB-owner mutations (db/init/02.js's DB_OWNER_MUTATION_ACTIONS,
// dispatched by workers/db-owner-worker/parts/02-run-op.js), reached through the db-owner client
// exactly like lib/turn-route-ledger.js#ownerTransport — so the serving thread never holds a write
// handle and the ledger can never contend with a user-visible write. `injectionTransport` is an
// OPTIONAL injected seam (a test records the dispatch without a database); absent, the production
// transport is the db-owner client.
//
// WHAT CROSSES: the row lib/storage/memory-injections-store.js documents — the receipt id, the
// session id, the provider's turn key, the client label, the closed arm/outcome/stage codes, the note
// IDS with their ranks/scores, their retrieval provenance (a closed leg, a query INDEX and a
// 1-based rank — never the query text), the rendered notice LENGTH and the times. No prompt, no query,
// no note text, no rendered notice: a caller field carrying text is simply not read.
//
// A LEDGER FAILURE IS NEVER A TURN FAILURE. Both dispatches are fire-and-forget: they may not throw,
// may not reject and may not delay the prompt. The first failure in a process prints exactly ONE
// bounded reason-code line (no ids, no payload, no error text) and every later failure is silent, so a
// wedged owner worker cannot turn a prompt into a log storm.
const INJECTION_RECORD_OP = 'recordMemoryInjection';
const INJECTION_MARK_OP = 'markMemoryInjectionDelivery';

function ownerInjectionTransport(op, payload) {
  // Required LAZILY so this module adds no load-order edge to db.js (the turn-route ledger's own rule)
  // and a process that never delivers a notice never loads the owner client at all.
  return require('../../db-owner-client')[op](payload);
}

let injectionTransport = null;

// One reason-code line per PROCESS, and nothing else: no id, no payload, no error text (the sink's
// error text is not ours to trust with private data).
let injectionFailureReported = false;
function reportInjectionFailure() {
  if (injectionFailureReported) return;
  injectionFailureReported = true;
  console.error('[agent-memory] injection ledger write failed (reason=injection_ledger_write_failed)');
}

/** Fire-and-forget: assimilate the transport's return defensively and absorb every failure. */
function dispatchInjection(op, payload) {
  const send = injectionTransport || ownerInjectionTransport;
  let pending;
  try {
    pending = send(op, payload);
  } catch {
    // REPORT: a transport that throws SYNCHRONOUSLY is the same non-failure as one that rejects.
    reportInjectionFailure();
    return;
  }
  Promise.resolve(pending).catch(() => {
    // REPORT: the ledger is an observation; it may never fail, block or reject into the turn it observes.
    reportInjectionFailure();
  });
}

/**
 * The terminal outcome a settled receipt maps to. A hand-off that COMPLETED is
 * `delivered`; every other terminal stage is `failed`. Only the shared contract's own `http_finish`
 * literal counts as success — a stage the broker could not name is never inferred from `outcome`.
 */
function injectionOutcomeFor(record) {
  return sanitizeDeliveryCarrierStage(record.carrier_stage) === 'http_finish' ? 'delivered' : 'failed';
}

/**
 * Record ONE injection: the selection on the `ok` outcome that minted the receipt, then its single
 * terminal settlement. An observation with no receipt, session or client is not written at all (the
 * ledger's own NOT-NULL boundary), and a dispatch is never awaited.
 */
function recordInjectionLedger(record) {
  if (!record || typeof record !== 'object') return;
  const receiptId = typeof record.receipt_id === 'string' ? record.receipt_id : '';
  const sessionId = typeof record.session_id === 'string' ? record.session_id : '';
  const client = typeof record.client === 'string' ? record.client : '';
  if (!receiptId || !sessionId || !client) return;
  // The broker's own observation instant (`record.at`, its injected clock); a record without one uses
  // the wall clock rather than dropping the row.
  const atMs = Number.isFinite(record.at) ? Math.trunc(record.at) : Date.now();
  if (record.outcome === 'selected') {
    const meta = Array.isArray(record.included_meta) ? record.included_meta : [];
    // The turn's PLAN telemetry rides the SAME selection row — the bounded
    // outcome/ms the broker admitted out of the recall result's own `observation`, plus the
    // holdout's `shadow_ids`. The store writes the shadow_ids as the sibling `arm='shadow'` row; the
    // two plan fields are re-bounded here (never trusted from the broker) and an unmeasured value is
    // null, never an invented code or 0 ms.
    const planOutcome = boundedPlanOutcome(record.observation && record.observation.plan_outcome);
    const plannerMs = boundedPlannerMs(record.observation && record.observation.planner_ms);
    const shadowIds = boundedShadowIds(record.shadow_ids);
    // The stage timing, candidate count and empty reason this turn measured, re-bounded here — the reason is a closed literal (agent-memory-plan-fields.js#EMPTY_REASONS) the tools layer writes on the `empty` status only, so a delivered row's stays null, never invented.
    const retrievalMs = boundedStageMs(record.observation && record.observation.retrieval_ms);
    const verifierMs = boundedStageMs(record.observation && record.observation.verifier_ms);
    const candidateCount = boundedStageMs(record.observation && record.observation.candidate_count);
    const emptyReason = boundedEmptyReason(record.observation && record.observation.empty_reason);
    // The verifier's per-note
    // labels for THIS turn, re-bounded here (never trusted from the broker). NULL when no verdict ran; an
    // empty array is a verdict that labelled nothing and is stored as such, distinct from NULL.
    const verifierLabels = boundedVerifierLabels(record.verifier_labels);
    dispatchInjection(INJECTION_RECORD_OP, {
      receipt_id: receiptId,
      session_id: sessionId,
      prompt_id: typeof record.prompt_id === 'string' ? record.prompt_id : '',
      client,
      // The evaluation arm. Every production injection is the `inject` arm; the
      // holdout's `shadow` arm is written as its own sibling row (the store derives it from the
      // bounded `shadow_ids` below), never as the delivered row.
      arm: 'inject',
      outcome: 'selected',
      carrier_stage: 'selected',
      job_kind: record.job_kind == null ? null : record.job_kind,
      note_ids: Array.isArray(record.included_ids) ? record.included_ids.slice() : [],
      ranks: meta.map((entry) => (entry && Number.isInteger(entry.rank) ? entry.rank : null)),
      scores: meta.map((entry) => (entry && Number.isFinite(entry.score) ? entry.score : null)),
      // The per-note retrieval provenance, aligned with `note_ids`. Only the three bounded fields
      // cross — the store re-bounds each one, so anything a caller grows beyond them is dropped here.
      provenance: meta.map((entry) => (entry && typeof entry === 'object'
        ? { leg: entry.leg, query_index: entry.query_index, query_rank: entry.query_rank }
        : null)),
      notice_chars: Number.isSafeInteger(record.notice_chars) && record.notice_chars >= 0 ? record.notice_chars : 0,
      elapsed_ms: boundedAttemptElapsed(record.elapsed_ms),
      // At most MAX_SHADOW_IDS ids: the bound the store re-applies as well, so neither seam can
      // widen what the ledger holds.
      shadow_ids: shadowIds === undefined ? [] : shadowIds.slice(0, MAX_SHADOW_IDS),
      verifier_labels: verifierLabels === undefined ? null : verifierLabels,
      plan_outcome: planOutcome === undefined ? null : planOutcome,
      planner_ms: plannerMs === undefined ? null : plannerMs,
      retrieval_ms: retrievalMs === undefined ? null : retrievalMs,
      verifier_ms: verifierMs === undefined ? null : verifierMs,
      candidate_count: candidateCount === undefined ? null : candidateCount,
      empty_reason: emptyReason === undefined ? null : emptyReason,
      at_ms: atMs,
    });
    return;
  }
  // Every later outcome is the SINGLE terminal settlement of this receipt (the store updates only
  // while the row is still `selected`, so a repeat or a late event is a no-op there).
  dispatchInjection(INJECTION_MARK_OP, {
    receipt_id: receiptId,
    outcome: injectionOutcomeFor(record),
    carrier_stage: sanitizeDeliveryCarrierStage(record.carrier_stage),
    at_ms: atMs,
  });
}

// PRODUCTION DEFAULT SINK. Server init supplies only `recordSessionDiagnostic`, so without this the
// delivered/failed outcomes would simply disappear. Structured outcome + receipt id + citation count
// only: no query, no context text, no provider token.
function reportDeliveryDiagnostic(record) {
  recordDiagnostic(record.session_id, DELIVERY_DIAGNOSTIC, {
    outcome: record.outcome,
    receipt_id: record.receipt_id,
    included: Array.isArray(record.included_ids) ? record.included_ids.length : 0,
    // The carrier stage the broker recorded, RE-SANITIZED here against the shared closed
    // list. An absent/unknown value is null (honest unknown: nothing observed the hand-off), never
    // inferred from `outcome` and never carried through as text.
    carrier_stage: sanitizeDeliveryCarrierStage(record.carrier_stage),
  });
  // The SAME observation also lands in the durable, text-free injection ledger. It is a
  // SEPARATE write from the diagnostic row above (which keeps exactly its own shape) and it is
  // best-effort: a ledger failure is reported once and never fails the turn.
  recordInjectionLedger(record);
}

/**
 * The shadow-only row's
 * own receipt key. Unlike the holdout sibling (which derives `<receipt>#shadow`), a turn that injected
 * NOTHING minted no receipt, so the key is derived from the TURN itself — session id + prompt id — with
 * a fixed `sh-` prefix. Deterministic, so a replay of the same turn maps to the same key and is a no-op
 * under the store's INSERT OR IGNORE.
 */
function shadowOnlyReceiptId(sessionId, promptId) {
  const digest = crypto.createHash('sha256').update(`${sessionId}\u0000${promptId}`, 'utf8').digest('hex');
  return `sh-${digest.slice(0, 24)}`;
}

function attemptReason(raw) {
  if (typeof raw !== 'string' || !raw) return null;
  if (ATTEMPT_REASONS.includes(raw)) return raw;
  // A transport HTTP status is a KNOWN, bounded code; the raw provider text is never carried.
  if (/^http_[1-5][0-9]{2}$/.test(raw)) return 'transport_status';
  return 'unknown';
}

// The planner's
// closed `task_kind` (bug|feature|other) travels beside plan_outcome/planner_ms so live recognition can
// be COUNTED (no pointer is shipped by this change). The broker's own count-only observation whitelist is
// narrower than this per-lane admission, so the literal is re-read from the raw observation and
// re-bounded HERE — never trusted from the producer — and OMITTED entirely when absent or out of set, so
// an attempt record from before this change is byte-identical.
const TASK_KINDS = Object.freeze(['bug', 'feature', 'other']);
function withTaskKindObservation(bounded, raw) {
  const value = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw.task_kind : null;
  if (typeof value !== 'string' || !TASK_KINDS.includes(value)) return bounded;
  return { ...(bounded || {}), task_kind: value };
}

// The attempt
// statuses of a RECALLED turn that injected NOTHING, so it can still get a shadow-only ledger row (the
// turn gate's `skipped` and an identity `refused` are deliberately absent — judging machine turns is the
// gate's question and refusals are scope safety, never recall; a real `selected`/`ok` turn is a
// different path).
//
// THE CODE'S NAMES, NOT THE DRAFT'S. A draft listed this set as
// ['empty','declined','degraded']. Verified against the code, `declined` is NOT an attempt status: the
// sink admits exactly ATTEMPT_STATUSES above ['ok','empty','degraded','refused','skipped'] and the
// broker returns those same five (lib/agent-memory-broker.js). `declined` is the PLANNER's
// plan_outcome (`PLAN_OUTCOMES` in lib/agent-memory-plan-fields.js), and a planner-declined turn
// reaches this sink as `status: 'empty'` with reason `planner_declined`. So the third draft name is
// already covered by `empty`, and the set holds the code's own spelling.
const ZERO_NOTE_TURN_STATUSES = Object.freeze(['empty', 'degraded']);

// PRODUCTION ATTEMPT SINK. ONE content-free result-level record per authenticated,
// identity-verified root broker invocation. The session id is supplied SEPARATELY, from the trusted
// identity the broker proved — never from the caller's claim — and only a client CTM can actually
// carry memory to is written. This is a THIRD lane beside the delivery ledger and the scope answer:
// it never acknowledges a receipt and never claims the model read anything.
function reportAttemptDiagnostic(record) {
  if (!record || typeof record !== 'object') return;
  if (!ATTEMPT_STATUSES.includes(record.status)) return;
  if (!MEMORY_CLIENTS.includes(record.client)) return;
  recordDiagnostic(record.session_id, ATTEMPT_DIAGNOSTIC, {
    status: record.status,
    reason: attemptReason(record.reason),
    client: record.client,
    included: Number.isSafeInteger(record.included) && record.included >= 0 ? record.included : 0,
    receipt_id: typeof record.receipt_id === 'string' && record.receipt_id ? record.receipt_id : null,
    // (schema 3): the bounded timing and the backend's own bounded observation — the reason
    // evidence the backend produced, instead of flattening every domain degradation to `recall_degraded`.
    elapsed_ms: boundedAttemptElapsed(record.elapsed_ms),
    observation: withTaskKindObservation(boundedAttemptObservation(record.observation), record.observation),
    // The producer's typed reason codes (closed vocabulary, re-sanitized here by the same owner).
    backend_codes: sanitizeBackendCodes(record.backend_codes),
  });
  // A turn that injected NOTHING (empty / declined / no-candidate — never a
  // `selected` selection) can still have had its candidates WITHHELD by the planner/verifier. Those
  // bounded ids ride the attempt record's `shadow_ids`; write them as a shadow-only ledger row so the
  // judge still scores them — the coverage the delivery path, which never ran for this turn, would
  // otherwise lose. A turn with no shadow ids, no turn key or no session writes nothing; a replayed
  // turn maps to the same receipt and is a no-op (the store's INSERT OR IGNORE).
  //
  // The SAME row is ALSO written for a RECALLED turn that injected
  // nothing AND withheld nothing — status `empty`/`degraded` (ZERO_NOTE_TURN_STATUSES above). The
  // judge's need-first label can then see such a turn, which has neither a receipt nor a shadow row
  // today. `ok`/`refused`/`skipped` are not in the set, so a real selection and the out-of-scope
  // machine/refusal turns still write nothing. Both cases take ONE dispatch path below (the same
  // derivation, the same owner op, the same store INSERT OR IGNORE), so there is a single writer.
  const sessionId = typeof record.session_id === 'string' ? record.session_id : '';
  const turnKey = typeof record.prompt_id === 'string' ? record.prompt_id : '';
  const shadowIds = boundedShadowIds(record.shadow_ids);
  // The verifier's per-note labels for a withheld/zero-note turn — the very row the ledger
  // could not attribute before this change (notice_chars=0). Re-bounded here, never trusted from the
  // broker; NULL when no verdict ran, `[]` when a verdict labelled nothing.
  const verifierLabels = boundedVerifierLabels(record.verifier_labels);
  const withheldShadow = Boolean(shadowIds) && record.status !== 'selected';
  const zeroNoteTurn = !shadowIds && ZERO_NOTE_TURN_STATUSES.includes(record.status);
  if (turnKey && sessionId && (withheldShadow || zeroNoteTurn)) {
    // Re-bound both plan fields here exactly as the selected path does, so neither seam can widen them.
    const planOutcome = boundedPlanOutcome(record.observation && record.observation.plan_outcome);
    const plannerMs = boundedPlannerMs(record.observation && record.observation.planner_ms);
    // The shadow-only row's stage timing / candidate count / empty reason, re-bounded.
    const retrievalMs = boundedStageMs(record.observation && record.observation.retrieval_ms);
    const verifierMs = boundedStageMs(record.observation && record.observation.verifier_ms);
    const candidateCount = boundedStageMs(record.observation && record.observation.candidate_count);
    const emptyReason = boundedEmptyReason(record.observation && record.observation.empty_reason);
    // The withheld ids, or none at all for the zero-note turn (empty note_ids/ranks/scores).
    const noteIds = shadowIds ? shadowIds.slice(0, MAX_SHADOW_IDS) : [];
    dispatchInjection(INJECTION_RECORD_OP, {
      receipt_id: shadowOnlyReceiptId(sessionId, turnKey),
      session_id: sessionId,
      prompt_id: turnKey,
      client: record.client,
      arm: 'shadow',
      outcome: 'selected',
      carrier_stage: 'selected',
      job_kind: null,
      note_ids: noteIds,
      ranks: noteIds.map(() => null),
      scores: noteIds.map(() => null),
      notice_chars: 0,
      elapsed_ms: boundedAttemptElapsed(record.elapsed_ms),
      // A shadow row never spawns a sibling (the store's own rule), so it carries none.
      shadow_ids: [],
      verifier_labels: verifierLabels === undefined ? null : verifierLabels,
      plan_outcome: planOutcome === undefined ? null : planOutcome,
      planner_ms: plannerMs === undefined ? null : plannerMs,
      retrieval_ms: retrievalMs === undefined ? null : retrievalMs,
      verifier_ms: verifierMs === undefined ? null : verifierMs,
      candidate_count: candidateCount === undefined ? null : candidateCount,
      empty_reason: emptyReason === undefined ? null : emptyReason,
      at_ms: Number.isFinite(record.at) ? Math.trunc(record.at) : Date.now(),
    });
  }
}

// The session ROLE the turn-route ledger records, derived from CTM's OWN session
// state — the very object this module already trusts for identity (never a payload field, never the
// prompt). `turn-route-ledger.js#sessionRoleOf` owns the classification; this function only performs
// the read and answers `other` for anything it cannot prove.
function sessionRoleFromSession(sessionId) {
  const getSession = _deps && _deps.getSession;
  if (typeof getSession !== 'function' || !sessionId) return 'other';
  let session = null;
  try {
    session = getSession(sessionId);
  } catch {
    // REPORT: an unreadable session is `other` — the ledger's honest unknown — never a failed turn.
    console.error('[agent-memory] getSession failed (reason=session_read_failed)');
    return 'other';
  }
  return require('../turn-route-ledger').sessionRoleOf(session, sessionId);
}

function configure(deps = {}) {
  _deps = deps;
  // The injection ledger's dispatch seam. Absent, the production transport is the
  // db-owner client (the typed owner ops below); a test injects a recorder, or a transport that throws,
  // to exercise the writer without a database. Cleared by `_resetForTest()`.
  injectionTransport = typeof deps.injectionTransport === 'function' ? deps.injectionTransport : null;
  _broker = createAgentMemoryBroker({
    recall: typeof deps.recall === 'function' ? deps.recall : createMemdaRecall({}),
    resolveSession: (claim) => resolveTrustedSession(claim),
    clock: deps.clock,
    // A test-injectable MONOTONIC elapsed source; absent, the broker's own default
    // (performance.now / hrtime) is used and behaviour is exactly as before.
    monotonicNow: deps.monotonicNow,
    recordDelivery: typeof deps.recordDelivery === 'function' ? deps.recordDelivery : reportDeliveryDiagnostic,
    recordAttempt: typeof deps.recordAttempt === 'function' ? deps.recordAttempt : reportAttemptDiagnostic,
    deadlineMs: deps.deadlineMs,
    // The turn-route ledger and the session-role reader. Both default to production: the
    // process-wide ledger (lib/turn-route-ledger.js, whose writes are owner-routed) and the session
    // role derived from this module's own trusted session reader. A caller may inject either, which
    // is how the ledger's failure contract is exercised without a database.
    turnRoutes: deps.turnRoutes || require('../turn-route-ledger'),
    sessionRole: typeof deps.sessionRole === 'function' ? deps.sessionRole : sessionRoleFromSession,
  });
  return module.exports;
}

function sendJson(res, status, body) {
  if (res.headersSent || res.writableEnded || res.destroyed) return false;
  const payload = JSON.stringify(body);
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'Content-Length': Buffer.byteLength(payload) });
  res.end(payload);
  return true;
}

function bearerOf(req) {
  return String((req && req.headers && req.headers.authorization) || '').replace(/^Bearer\s+/i, '');
}

function requireRuntimeBearer(req, res) {
  const expected = resolveRuntimeGoalToken(process.env);
  const bearer = bearerOf(req);
  if (!expected || !bearer || !equalToken(bearer, expected)) {
    sendJson(res, 401, { ok: false, error: 'caller_unauthenticated' });
    return false;
  }
  return true;
}

// Bounded JSON body reader. The 32 KiB cap is counted in BYTES as the chunks arrive (a JS string
// length counts UTF-16 units, so a multibyte body would sail past a byte budget); a FATAL TextDecoder
// reassembles a multibyte character split across chunk boundaries but REJECTS genuinely malformed
// UTF-8 (a replacing decoder such as StringDecoder would silently substitute U+FFFD and hand the
// broker a mutated prompt), and any malformed JSON is answered 400 rather than thrown.
function readJsonBody(req, res, onPayload) {
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let body = '';
  let bytes = 0;
  let over = false;
  let malformed = false;
  let aborted = false;
  // One terminal 400 path for a body we will not read: stop buffering, release our half of the
  // connection, answer once (sendJson is a no-op after the first write).
  const fail = (error) => {
    body = '';
    try { req.destroy(); } catch { /* expected: an already-destroyed request ignores a second destroy */ }
    sendJson(res, 400, { ok: false, error });
  };
  req.on('data', (chunk) => {
    if (over || malformed || aborted) return;
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
    bytes += buf.length;
    if (bytes > MAX_CONTEXT_BODY_BYTES) {
      over = true;
      fail('body_too_large');
      return;
    }
    try {
      body += decoder.decode(buf, { stream: true });
    } catch {
      // expected: invalid UTF-8 is answered 400 rather than decoded into replacement characters
      malformed = true;
      fail('malformed_json');
    }
  });
  req.on('aborted', () => {
    // An aborted body is never read: no onPayload, no response from us (the socket is gone).
    aborted = true;
    body = '';
  });
  req.on('error', () => {
    // expected: a destroyed request (client gone / cap tripped) has already been answered or has no
    // reader left; nothing further is owed.
    aborted = true;
  });
  req.on('end', () => {
    if (over || malformed || aborted) return;
    try {
      // Flush the decoder: a stream that ended mid-character is malformed, not silently dropped.
      body += decoder.decode();
    } catch {
      // expected: a truncated multibyte sequence at EOF is malformed UTF-8
      sendJson(res, 400, { ok: false, error: 'malformed_json' });
      return;
    }
    let payload = null;
    try { payload = body ? JSON.parse(body) : null; }
    catch { payload = undefined; /* expected: unparseable JSON is answered 400 below */ }
    if (payload === undefined) {
      sendJson(res, 400, { ok: false, error: 'malformed_json' });
      return;
    }
    onPayload(payload || {});
  });
}

// The response's own lifecycle is the delivery record: `finish` means the host channel was handed the
// bytes; `close`/`error` mean it never was. Exactly one acknowledgement — a response that finishes
// and THEN closes must not record a second (contradictory) outcome.
//
// This runs BEFORE our own send, so `writableEnded`/`destroyed` can only mean the channel was already
// torn down (a disconnected client, or another writer that ended this response) — the briefing was
// never handed over, and claiming `delivered` would invent a delivery that did not happen. The same
// goes for a response object with no observable lifecycle: an unverifiable hand-off is `failed`, not
// a fabricated `delivered`.
//
// Threads ONE fixed carrier stage onto that single terminal verdict, so the ledger says
// WHERE the hand-off stopped instead of only that it did:
//   * `http_finish` is supplied ONLY by the response's own DIRECT `finish` event;
//   * a response already ended/destroyed before a listener could be attached is `pre_handoff_teardown`;
//   * a response with no observable lifecycle at all — or NO response object — is `unobservable_handoff`.
// The behaviour itself lives in ONE place, lib/agent-memory-delivery-lifecycle.js, which the ingress
// notice path uses too, so the two carriers cannot drift. It owns the tracking listeners (removed by
// the same settlement that acknowledges, so any UNRELATED listener survives) AND the permanent no-op
// `error` sink that keeps a late `error` after `finish`/`close` from becoming an unhandled one.
//
// A missing response is no longer an early return: with a receipt in hand the helper records
// `failed`/`unobservable_handoff`, so a receipt can never be stranded as `selected` merely because the
// response object was absent. Nothing here ever fabricates `delivered`.
function acknowledgeOnSocket(res, receiptId) {
  if (!_broker) return;
  registerMemoryDeliveryLifecycle({
    response: res,
    receiptId,
    acknowledge: (event) => _broker.acknowledge(event),
  });
}

// A NATIVE provider bridge posts
// this route on the user's FIRST turn, before any telemetry has linked a provider id to the session.
// The broker resolves identity from the session's captured token, so without this step the first turn
// of every fresh Codex/Gemini/Cursor session would be refused.
//
// The capture runs ONLY for `origin === 'native-hook'`, i.e. AFTER the runtime-bearer check above and
// after the body parsed: it is an authenticated, native event, never a scope an arbitrary model turn
// can claim. Nothing here infers identity from the caller — no cwd, no repository text, no walk up to
// a parent. A refusal means NO broker retrieval at all, so a refused capture cannot leak a briefing.
function captureNativeIdentity(payload) {
  const capture = _deps && _deps.captureMemoryHookIdentity;
  if (typeof capture !== 'function') return 'identity_capture_unavailable';
  let outcome = null;
  try {
    outcome = capture({
      client: payload.client,
      ctm_id: payload.ctm_session_id,
      session_id: payload.provider_session_id,
      process_generation: payload.process_generation,
      // Root-only: the presence of any child field is itself the refusal.
      agent_id: payload.agent_id,
      parent_session_id: payload.parent_session_id,
      child_session_id: payload.child_session_id,
    });
  } catch {
    // REPORT: reason code only — a capture error is a refusal, never a private read.
    console.error('[agent-memory] captureMemoryHookIdentity failed (reason=identity_capture_failed)');
    return 'identity_capture_failed';
  }
  if (!outcome || outcome.matched !== true) return (outcome && outcome.reason) || 'identity_capture_failed';
  return null;
}

// The live "Situation" notice for the
// native memory-hook route (Codex/Gemini/Cursor/OpenCode), composed by the SAME process singleton the
// ingress (Claude) notice path uses — lib/situation-notice.js#noticesFor keys that singleton on the
// dbModule OBJECT, and both carriers pass the one `S.dbModule`, so a session can never hold two
// watermarks. The accessor arrives through `_deps.situationNotices` (the composition root wires it —
// server/init/14.js), as either an instance or a getter that returns one; this module never requires
// lib/situation-notice itself (that would close the cycle documented at the top of this file).
//
// The call is treated as `'UserPromptSubmit'`, so the FIRST prompt delivers and the watermark commits
// on this response's `finish` — the same discipline as the ingress path.
//
// It is INDEPENDENT of memory: it is computed outside the broker result, so it rides whichever 200
// answer the broker produces (ok / empty / degraded / skipped). Returns null for a Claude caller — its
// session already receives the notice on its own hook path, and a second copy here would double-deliver
// it — and null for an unnamed client, a request with no CTM session id, no injected accessor, a
// single-machine world or an unchanged watermark.
function situationNoticeFor(payload, res) {
  const client = payload && typeof payload.client === 'string' ? payload.client : '';
  if (!client || client === 'claude') return null;
  const sessionId = typeof payload.ctm_session_id === 'string' ? payload.ctm_session_id : '';
  if (!sessionId) return null;
  const source = _deps && _deps.situationNotices;
  // Fail open: an unconfigured (or misconfigured) deployment gets no notice, never a failed turn.
  if (!source) return null;
  try {
    const notices = typeof source === 'function' ? source() : source;
    if (!notices || typeof notices.noticeFor !== 'function') return null;
    return notices.noticeFor(sessionId, 'UserPromptSubmit', res);
  } catch (error) {
    // REPORT: a notice fault is a missing notice, never a failed turn — the same fail-open the ingress
    // path applies. Reason code only.
    console.error('[agent-memory] situation notice failed (reason=situation_notice_failed)');
    return null;
  }
}

async function handleContext(req, res) {
  if (!requireRuntimeBearer(req, res)) return true;
  readJsonBody(req, res, (payload) => {
    if (payload && payload.origin === 'native-hook') {
      const refusal = captureNativeIdentity(payload);
      if (refusal) return sendJson(res, 403, { ok: false, status: 'refused', reason: refusal });
    }
    // The notice budget the broker answered this turn under, captured out of band (the
    // broker's own result envelope is unchanged) and published on THIS route's response, which is what
    // lets a native bridge enforce the budget the server actually used — an owner-prose briefing may
    // legitimately exceed the 1800-character code budget.
    let noticeBudget = null;
    Promise.resolve()
      .then(() => _broker.prepare({
        ctm_session_id: payload.ctm_session_id,
        provider_session_id: payload.provider_session_id,
        process_generation: payload.process_generation,
        client: payload.client,
        prompt: payload.prompt,
        // The provider's own turn key, when its hook payload carried one — the
        // SAME lib/turn-route-ledger.js#turnKeyOf rule the PostToolUse writer applies, so a native
        // client that names its turn `turn_id` still meets its own tool rows. Absent, the ledger writes
        // '' (an honest "this provider names no turn").
        prompt_id: turnKeyOf(payload),
        onNoticeBudget: (budget) => { noticeBudget = budget; },
      }))
      .then((result) => {
        if (result.status === 'refused') return sendJson(res, 403, { ok: false, ...result });
        // The broker's default delivery sink records the SELECTION for this receipt; the
        // delivered/failed terminal observation needs the socket, below.
        acknowledgeOnSocket(res, result.receipt_id);
        // The live Situation notice rides this 200 answer for a non-Claude native client. It is
        // computed OUTSIDE the broker result, so it is delivered even when memory returned no context
        // (empty/degraded/skipped). Its watermark commits on this response's `finish` (see
        // situationNoticeFor) — a response that closes first re-sends next hook.
        const situationNotice = situationNoticeFor(payload, res);
        return sendJson(res, 200, {
          ok: true,
          ...result,
          // Only a real, positive budget is published; an unobserved one adds no field at all, so the
          // bridge falls back to its conservative default rather than trusting a fabricated number.
          ...(Number.isSafeInteger(noticeBudget) && noticeBudget > 0 ? { notice_budget: noticeBudget } : {}),
          ...(situationNotice ? { situation: { text: situationNotice.text } } : {}),
        });
      })
      .catch((error) => {
        // REPORT: an unexpected broker throw is a typed degradation, never a hung response. Reason
        // code only — the error text may carry private content.
        console.error('[agent-memory] context route failed (reason=context_route_failed)');
        sendJson(res, 503, { ok: false, status: 'degraded', error: 'memory_unavailable' });
      });
  });
  return true;
}

function handleScope(req, res, url) {
  if (!requireRuntimeBearer(req, res)) return true;
  const agentSessionId = String(url.searchParams.get('agent_session_id') || '').trim();
  if (!agentSessionId) return sendJson(res, 400, { ok: false, error: 'agent_session_id_required' });
  // The source-bound extension is OPTIONAL and both-or-neither. It is validated
  // BEFORE any read, and an incomplete or malformed pair is refused rather than silently defaulted
  // — so the existing no-source request is byte-for-byte what it always was.
  const binding = normalizeSourceBinding({
    sourceKey: url.searchParams.get('source_key'),
    sourceRevision: url.searchParams.get('source_revision'),
  });
  if (!binding.ok) return sendJson(res, 400, { ok: false, error: binding.reason });
  const findLiveSessionByAnyId = _deps && _deps.findLiveSessionByAnyId;
  const getSession = _deps && _deps.getSession;
  if (typeof findLiveSessionByAnyId !== 'function' || typeof getSession !== 'function') {
    return sendJson(res, 503, { ok: false, error: 'identity_unavailable' });
  }
  let live = null;
  try {
    live = findLiveSessionByAnyId(agentSessionId);
  } catch {
    // expected: an unreadable session map resolves to no session, which is answered as unknown
    console.error('[agent-memory] findLiveSessionByAnyId failed (reason=session_map_read_failed)');
    live = null;
  }
  if (!live || !live.id) return sendJson(res, 404, { ok: false, error: 'session_unknown' });
  // The live-map value is a CACHE ENTRY, and it may be an old provider alias. `getSession` must
  // return the very same object for us to trust that this session is still the live one; a matching
  // id alone is not enough, since the object may have been replaced under the same CTM id.
  let session = null;
  try {
    session = getSession(live.id);
  } catch {
    // expected: a failed re-read is answered as unknown rather than trusting the stale object
    console.error('[agent-memory] getSession re-read failed (reason=session_read_failed)');
    session = null;
  }
  if (!session || session !== live) {
    recordDiagnostic(String(live.id), SCOPE_DIAGNOSTIC, { ok: false, reason: 'stale_identity' });
    return sendJson(res, 409, { ok: false, error: 'stale_identity' });
  }
  const trusted = trustedIdentity(session);
  if (!trusted.ok) {
    recordDiagnostic(String(live.id), SCOPE_DIAGNOSTIC, { ok: false, reason: trusted.reason });
    return sendJson(res, 409, { ok: false, error: trusted.reason });
  }
  // The caller asked about a SPECIFIC id; it must be this session's current provider id or its exact
  // CTM id. An old cached provider alias resolves to the session but does not name it any more.
  if (agentSessionId !== trusted.identity.session_id && agentSessionId !== trusted.identity.provider_session_id) {
    recordDiagnostic(trusted.identity.session_id, SCOPE_DIAGNOSTIC, { ok: false, reason: 'stale_identity' });
    return sendJson(res, 409, { ok: false, error: 'stale_identity' });
  }
  // Only NOW — authenticated, trusted and exact-id validated — may the request wait (bounded)
  // for the OPTIONAL preparation seam, and only while its repository is still unresolved. The answer
  // carries the identity (including its native bindings) derived from the descriptor that exists after
  // the wait; the settled state above keeps the synchronous answer it always had.
  // A SOURCE-BOUND request resolves provenance authority through the bounded
  // read-pool seam instead. Its repository facts come from the journal ROW (source-time), so it does
  // NOT need the first-turn preparation wait — and it never guesses a repository from the checkout.
  if (binding.bound) return sourceBoundScopeAnswer(res, session, trusted.identity, binding);
  if (!awaitsPreparation(session, trusted.identity)) {
    recordDiagnostic(trusted.identity.session_id, SCOPE_DIAGNOSTIC, scopeVerdictDetails(trusted.identity));
    return sendJson(res, 200, { ok: true, ...trusted.identity });
  }
  return preparedScopeAnswer(res, session, trusted.identity);
}

// ── source-bound scope authority ────────────────────────────────────────────
// The caller names a SOURCE (a stable key + its exact content revision). The lookup runs in the READ
// POOL against the durable conversation item and the immutable journal binding; the caller's claim is
// the question, never the answer. Nothing here knows or guesses a generation, a provider or a
// repository — those come from the journal row or are reported unknown.
function unknownSourceAuthority(binding, reason) {
  return {
    schema: ORIGIN_SCHEMA_VERSION,
    source_key: binding.sourceKey,
    source_revision: binding.sourceRevision,
    actor: 'unknown',
    source: 'unknown',
    authority_revision: null,
    source_process_generation: null,
    source_provider_session_id: null,
    source_repository_id: null,
    source_memory_repository_id: null,
    // The two BOUNDED provenance fields the canonical resolver computes internally
    // (`agent-memory-source-scope.js#_canonicalRootAuthority`) are part of the envelope's fixed
    // shape. An unknown authority proves none of them, so they are null — never a request-supplied
    // hint and never a fallback to the caller's current checkout.
    origin_id: null,
    binding_revision: null,
    state: 'unknown',
    reason: reason || null,
  };
}

// The wire envelope. Only trusted, server-derived fields; no prompt text, no path and no token. A
// coverage-derived entry is deliberately NOT usable proof here: this endpoint requires the durable
// matched_stable_key binding (an unbound source stays unknown until it is bound).
// The nested historical facts (generation, provider, repository) come ONLY from the journal row that
// proves the source — never from the caller's current live identity, which stays at the top level of
// the response for backward compatibility. A consumer that attributes or reaches historical text must
// read these nested fields; the top-level identity describes only the session making the request now.
function toSourceAuthority(binding, entry) {
  // The ONE producer of a proved entry decides the basis (`journal` for this process's own
  // core journal, `paired_journal` when a paired-service receipt admitted the stored snapshot). Both are
  // this endpoint's proof; the REQUEST never names one, and an entry from anywhere else — including one
  // whose basis came off the wire — is unknown.
  if (!entry || entry.state !== 'proved'
      || (entry.basis !== SOURCE_AUTHORITY_JOURNAL_BASIS && entry.basis !== SOURCE_AUTHORITY_PAIRED_BASIS)) {
    return unknownSourceAuthority(binding, entry && entry.reason);
  }
  return {
    schema: ORIGIN_SCHEMA_VERSION,
    source_key: binding.sourceKey,
    source_revision: binding.sourceRevision,
    actor: entry.actor,
    source: entry.source,
    authority_revision: entry.revision || null,
    source_process_generation: entry.source_process_generation === undefined ? null : entry.source_process_generation,
    source_provider_session_id: typeof entry.source_provider_session_id === 'string'
      ? entry.source_provider_session_id : null,
    source_repository_id: entry.source_repository_id || null,
    source_memory_repository_id: entry.source_memory_repository_id || null,
    // ONLY a proved entry from the ACTUAL resolver may name these. They are read off the
    // resolver's own returned entry (`_canonicalRootAuthority` sets them from the immutable core row and
    // the recomputed binding revision) — never from the request, and never re-derived here. Each is
    // re-validated at this seam: a malformed value degrades to null rather than putting an unproven
    // string on the wire. The legacy provider-key path does not compute them, so they stay null there.
    origin_id: isBoundedId(entry.origin_id) ? entry.origin_id : null,
    binding_revision: isSha256Hex(entry.binding_revision) ? entry.binding_revision : null,
    state: 'proved',
    reason: null,
  };
}

async function sourceBoundScopeAnswer(res, session, before, binding) {
  const resolve = _deps && _deps.resolveSourceBoundAuthority;
  let entry = null;
  if (typeof resolve === 'function') {
    try {
      entry = await resolve({
        identity: {
          session_id: before.session_id,
          provider_session_id: before.provider_session_id,
          client: before.client,
        },
        sourceKey: binding.sourceKey,
        sourceRevision: binding.sourceRevision,
      });
    } catch {
      // REPORT: a failed lookup is unknown authority, never a refused human turn.
      console.error('[agent-memory] source authority lookup failed (reason=source_authority_failed)');
      entry = null;
    }
  }
  // The SAME current identity is rechecked AFTER the await. A replaced or relinked session is
  // refused rather than answered with the pre-await identity (or a stale authority envelope).
  const after = revalidatedIdentity(session, before);
  if (!after) {
    recordDiagnostic(before.session_id, SCOPE_DIAGNOSTIC, { ok: false, reason: 'stale_identity' });
    return sendJson(res, 409, { ok: false, error: 'stale_identity' });
  }
  const authority = toSourceAuthority(binding, entry);
  recordDiagnostic(after.session_id, SCOPE_DIAGNOSTIC, { ok: true, source_authority: authority.state });
  return sendJson(res, 200, { ok: true, ...after, source_authority: authority });
}

// The fresh-turn answer: one bounded wait, then the re-proof. The wait is best effort and never
// authority — whatever the identity says afterwards is what goes out (including an unresolved
// repository, when the runtime had nothing to add).
async function preparedScopeAnswer(res, session, before) {
  const identity = await preparedIdentity(session, before);
  if (!identity) {
    // A replacement or a relink during the wait: refused as stale, exactly like the same race seen
    // synchronously above, and never answered with the pre-await identity.
    recordDiagnostic(before.session_id, SCOPE_DIAGNOSTIC, { ok: false, reason: 'stale_identity' });
    return sendJson(res, 409, { ok: false, error: 'stale_identity' });
  }
  recordDiagnostic(identity.session_id, SCOPE_DIAGNOSTIC, scopeVerdictDetails(identity));
  return sendJson(res, 200, { ok: true, ...identity });
}

// The turn key BOTH ledger writers agree on — the ONE implementation lives in
// lib/turn-route-ledger.js#turnKeyOf (`prompt_id`, else `turn_id`, else ''), required lazily exactly
// like `turnRoutes` above so this module's load-order edges are unchanged.
function turnKeyOf(payload) {
  return require('../turn-route-ledger').turnKeyOf(payload);
}

// The hook path's internal entry point (called by lib/api/ingress.js). It authenticates with the SAME
// bearer and returns a broker result — or null — for a ROOT Claude UserPromptSubmit only. It writes
// nothing: the caller owns the response.
//
//   * root only: a child/subagent payload (agent_id / parent_session_id / child_session_id) is never
//     promoted to its parent.
//   * the query is the hook's own bounded `memory_query` field, never the raw prompt, so the raw
//     audit payload never carries new private content.
async function prepareHook(req, payload) {
  if (!_broker) return null;
  const expected = resolveRuntimeGoalToken(process.env);
  const bearer = bearerOf(req);
  if (!expected || !bearer || !equalToken(bearer, expected)) return null;
  if (!payload || typeof payload !== 'object') return null;
  if (payload.hook_event_name !== 'UserPromptSubmit') return null;
  if (payload.agent_id || payload.parent_session_id || payload.child_session_id) return null;
  const memoryQuery = typeof payload.memory_query === 'string' ? payload.memory_query : '';
  if (!memoryQuery) return null;
  try {
    return await _broker.prepare({
      ctm_session_id: payload.ctm_id,
      provider_session_id: payload.session_id,
      process_generation: payload.process_generation,
      client: 'claude',
      prompt: memoryQuery,
      // The hook's own bounded conversation tail, forwarded as the broker's `context`
      // input. It is the planner's follow-up signal ("fix this properly") and rides its own field, so
      // the raw audit payload still never carries it. A non-string value is forwarded as nothing.
      context: typeof payload.memory_context === 'string' ? payload.memory_context : undefined,
      // The turn key is the LEDGER's own rule (lib/turn-route-ledger.js#turnKeyOf), read
      // off this very payload — Claude Code's `prompt_id`, else its `turn_id`, else ''. The wrapper
      // (bin/claude-hook.js) already hoists both fields, so the decision row and the PostToolUse tool
      // rows resolve the SAME key and land on one row. Dropping it here was the whole split: the
      // decision row was written with '' while every tool row carried the provider's prompt id.
      prompt_id: turnKeyOf(payload),
    });
  } catch (error) {
    // REPORT: a broker failure is a missing notice, never a failed hook — the user prompt continues.
    console.error('[agent-memory] prepareHook failed (reason=hook_prepare_failed)');
    return null;
  }
}

// The delivery acknowledgement seam the hook path calls when its response finished (delivered) or
// closed without finishing (failed). Exactly one call per receipt moves it to a terminal state.
function acknowledgeDelivery(input) {
  if (!_broker) return { ok: false, reason: 'unconfigured' };
  return _broker.acknowledge(input);
}

function register() {
  // The source-corpus read model route,
  // registered beside the two memory routes behind the SAME runtime-bearer check. Its own module owns
  // the handler; it is required lazily so a route-table read (tools/generate-route-golden.js) touches no
  // dependency at registration time.
  registerApiRoutes('agent-memory', [
    { method: 'POST', path: '/api/agent-memory/context', handler: (req, res) => handleContext(req, res) },
    { method: 'GET', path: '/api/agent-memory/scope', handler: (req, res, url) => handleScope(req, res, url) },
    // The registered-repository list, beside the scope answer its bindings come from.
    // Same bearer proof, same builder, same portable-id accessor.
    { method: 'GET', path: '/api/agent-memory/repositories', handler: (req, res) => handleRepositories(req, res) },
    { method: 'POST', path: '/api/session/source-corpus', handler: (req, res) => require('./source-corpus').handleSourceCorpus(req, res) },
  ]);
}

function _resetForTest() {
  _deps = null;
  _broker = null;
  // The injection-ledger seam is per-configuration, exactly like `_deps`/`_broker`, and the
  // process-wide one-shot failure flag is reset so a later test can observe its own first failure.
  injectionTransport = null;
  injectionFailureReported = false;
}

module.exports = {
  configure,
  register,
  // The session-role reader the broker records on every turn, exported so its own test
  // can prove the role comes from CTM's session state (and never from a payload).
  sessionRoleFromSession,
  // The CTM delivery sink, exported so its own test can drive it with a
  // plan-bearing record and prove the ledger write reads `observation.plan_outcome` / `planner_ms` and
  // the top-level `shadow_ids` (and re-bounds every one of them at this seam).
  reportDeliveryDiagnostic,
  // The CTM attempt sink and the shadow-only receipt key, exported so their own test
  // can drive an empty turn with `shadow_ids` and prove exactly one shadow-only row is written (and that
  // a replay is a no-op).
  reportAttemptDiagnostic,
  shadowOnlyReceiptId,
  prepareHook,
  acknowledgeDelivery,
  handleContext,
  handleScope,
  // The registered-repository list route, exported so its own test drives it directly.
  handleRepositories,
  captureNativeIdentity,
  trustedIdentity,
  providerSessionIdOf,
  sessionGeneration,
  MAX_CONTEXT_BODY_BYTES,
  DELIVERY_DIAGNOSTIC,
  ATTEMPT_DIAGNOSTIC,
  ATTEMPT_SCHEMA_VERSION,
  // (Vocabulary guard): the attempt-row reason allowlist is exported so its own test can
  // prove every reason Memda reports is a member of it.
  ATTEMPT_REASONS,
  MEMORY_CLIENTS,
  attemptReason,
  boundedAttemptElapsed,
  boundedAttemptObservation,
  _resetForTest,
};
