'use strict';

// bootstrap seam. The CTM-side memory API (lib/api/agent-memory.js) is configured and registered
// HERE, and server/init/13.js calls this one function from a single EXISTING physical line.
//
// Why a seam instead of an inline block: server/init/13.js is a SPLIT file. Its plan
// (lint/split-plans/packages-ctm-server.json) pairs every emitted top-level statement with
// the line range it occupied before the split, and tools/logical-source.js refuses the whole entry's
// source-order view when one emitted file's statement count or per-statement line spans stop
// matching the plan ("123 statements do not fit 120 ranges" -> load order, which blinds every test
// that slices packages/ctm/server.js by name). A new top-level statement in init/13.js
// therefore costs the entry its logical source; a single property on the existing ingress configure
// object costs nothing (same statement count, same line count).
//
// The inline block this replaces supplied exactly these dependencies, and the mapping is spelled out
// once, here:
//   getSession                 -> S.getSession
//   findLiveSessionByAnyId     -> broadcastAnalysis.findLiveSessionByAnyId
//   getRepositoryIdentity      -> S._workspaceTrackingRuntime.describeSession(session)?.repo || null
//                                 (the workspace runtime's canonical repo identity, never cwd or
//                                 caller path text)
//   recordSessionDiagnostic    -> wsOutbound.recordSessionDiagnostic
//                                 (the same diagnostic ring every other route writes)
//   captureMemoryHookIdentity  -> S.telemetryReceiver.captureMemoryHookIdentity
// The telemetry receiver already owns the session-token
//                                 capture and the provider-id map; the route only calls it for
//                                 `origin === 'native-hook'`)
//   buildNativeMemoryScope     -> lib/agent-memory-native-scope.js over the server-state
//                                 `listSessions` accessor + S._workspaceTrackingRuntime.describeSession
// /.gitSnapshot and the forward Claude encoder.
//                                 NOTE: `listSessions` is NOT an `S` member — server/init/02.js only sets
//                                 S.sessions / S.sessionEvents / S.getSession / S.requireSession, so
//                                 `S.listSessions` is undefined at runtime. It is required directly from
//                                 ../server-state (the public accessor that owns the session map).
//                                 The CALLER's
//                                 repository id is passed IN so the builder selects that repository
//                                 BEFORE its own binding cap; the builder contributes only storage
//                                 locators proved by fresh canonical descriptors — never a decoded slug.
//                                 Provider roots are resolved HERE (the builder is pure DI and never
//                                 reads process.env itself): an explicit CLAUDE_CONFIG_DIR / CODEX_HOME
//                                 WINS outright, otherwise the conventional <home>/.claude / /.codex.
// prepareRepositoryIdentity -> OPTIONAL preparation seam: an
//                                 ASYNC, bounded,
//                                 single-flight wait on S._workspaceTrackingRuntime.refresh(session)
//                                 for a fresh root session that has a stored cwd but no canonical
//                                 descriptor yet. See createRepositoryPreparation below.
//
// Nothing else is read: only these runtime handles (`S`, `broadcastAnalysis`, `wsOutbound`) plus the
// `../server-state` module's own `listSessions` accessor cross the seam, and every value they
// contribute is an existing public member. `clock` is an OPTIONAL test seam: a complete
// `{ setTimeout, clearTimeout, now }` replaces the preparation wait's timer, so the bounded wait is
// covered without any real elapsed time.
//
// Order: configure() before register(), the same order the inline block used. Because the caller
// evaluates this while building the ingress configure object, the memory API is configured and its
// routes registered BEFORE lib/api/ingress.js is configured or registered, which is what the old
// inline block guaranteed. The configured module is returned so the ingress object can inject it as
// `agentMemoryApi`; nothing else calls register() on it.
function configureForServer({ S, broadcastAnalysis, wsOutbound, clock, situationNotices }) {
  const agentMemoryApi = require('./api/agent-memory');
  // (packages/agent/): the injection
  // ledger's two READ routes (lib/api/agent-memory-injections.js), configured and registered beside the
  // memory API it reads the ledger for. The handle is the FIREHOSE domain accessor the ledger's own
  // writer lives on (lib/turn-route-ledger.js reads `turn_routes` the same way), resolved LAZILY per
  // request so a domain flip is honoured; the transcript rule is the one CTM already applies to a live
  // Claude session (server/init/04.js's `resolveClaudeJsonlPath`) — no discovery, no cwd guess.
  const agentMemoryInjectionsApi = require('./api/agent-memory-injections');
  const { createNativeMemoryScope } = require('./agent-memory-native-scope');
  const { createMemoryRepositoryIdentity } = require('./agent-memory-repository-bootstrap');
  // server/init/02.js sets S.sessions / S.sessionEvents / S.getSession / S.requireSession on the
  // ingress object — it does NOT set S.listSessions, so `S.listSessions` is `undefined` in
  // production. The public accessor is the server-state module export, required here directly.
  const { listSessions } = require('../server-state');
  const { encodeClaudeProjectSegment } = require('./resume-cwd');
  const { strFlag } = require('./env-flags');
  const os = require('os');
  // Resolved ONCE, at configure time: a configured override wins outright (never unioned with, or
  // silently replaced by, the conventional default).
  const configuredRoot = (flagName, fallbackDir) => {
    const configured = strFlag(flagName, '');
    if (configured && configured.trim()) return configured.trim();
    const home = os.homedir();
    return home ? `${home}${require('path').sep}${fallbackDir}` : '';
  };
  const claudeRoot = configuredRoot('CLAUDE_CONFIG_DIR', '.claude');
  const codexRoot = configuredRoot('CODEX_HOME', '.codex');
  // integration: the ONE portable-repository accessor. It is built here, from
  // the same runtime handles the seam already reads, and handed to BOTH consumers — the API scope
  // answer and the controlled prompt runtime's identity — so the two can never report different
  // portable identities for the same session. Every input is an existing public accessor and every
  // one of them is resolved LAZILY per call (the runtime is installed by server/init/11.js, after this
  // seam runs). The accessor itself is pure and I/O-free: see lib/agent-memory-repository-bootstrap.js.
  const getMemoryRepositoryIdentity = createMemoryRepositoryIdentity({
    runtime: {
      describeSession: (session) => S._workspaceTrackingRuntime.describeSession(session),
      gitSnapshot: (session) => S._workspaceTrackingRuntime.gitSnapshot(session),
    },
  });
  agentMemoryApi.configure({
    getSession: S.getSession,
    findLiveSessionByAnyId: broadcastAnalysis.findLiveSessionByAnyId,
    getRepositoryIdentity: (session) => S._workspaceTrackingRuntime.describeSession(session)?.repo || null,
    // The portable axis rides BESIDE the unchanged local one. It is never read from a request, a
    // model argument or the URL — only from this trusted accessor.
    getMemoryRepositoryIdentity,
    recordSessionDiagnostic: wsOutbound.recordSessionDiagnostic,
    // The bounded read-pool seam for source-bound scope authority — the durable conversation item plus the
    // immutable journal binding, resolved OFF this serving thread. The base db path is resolved lazily
    // on every call, so a domain flip or a test override is honoured rather than captured. A pool that
    // is inactive rejects, which the route answers as `unknown` authority (never a guessed owner).
    resolveSourceBoundAuthority: (input) => {
      const dbPath = require('../db').getBaseDbPath();
      return require('./read-pool-client').requestOnActiveReadPool(
        'resolveSourceBoundAuthority',
        { dbPath, args: input },
        { timeoutMs: SOURCE_AUTHORITY_TIMEOUT_MS },
      );
    },
    captureMemoryHookIdentity: (input) => S.telemetryReceiver.captureMemoryHookIdentity(input),
    prepareRepositoryIdentity: createRepositoryPreparation({
      // Lazily resolved on EVERY call: the runtime is installed by server/init/11.js, and reading it
      // here (rather than capturing it) keeps this seam correct even if it is ever re-wired.
      runtime: {
        describeSession: (session) => {
          const runtime = S._workspaceTrackingRuntime;
          return runtime && typeof runtime.describeSession === 'function' ? runtime.describeSession(session) : null;
        },
        refresh: (session) => {
          const runtime = S._workspaceTrackingRuntime;
          if (!runtime || typeof runtime.refresh !== 'function') return null;
          return runtime.refresh(session);
        },
      },
      clock,
    }).prepare,
    buildNativeMemoryScope: (repositoryId) => createNativeMemoryScope({
      listSessions,
      describeSession: (session) => S._workspaceTrackingRuntime.describeSession(session),
      getGitSnapshot: (session) => S._workspaceTrackingRuntime.gitSnapshot(session),
      encodeClaudeProjectSegment,
      claudeRoot: claudeRoot || null,
      codexRoot: codexRoot || null,
      repositoryId,
    }),
    // The live Situation notice's
    // accessor, forwarded to lib/api/agent-memory.js so the native memory-hook route can ride it on its
    // 200 answer. It is passed THROUGH, never built here: this module is itself inside
    // lib/api/agent-memory.js's dependency cycle (it requires that module, and lib/owner-presence-runtime.js
    // requires this one), so requiring lib/situation-notice.js here would re-close it. The composition
    // root (server/init/14.js) owns the require; an instance or a getter that returns one is accepted.
    situationNotices,
  });
  agentMemoryApi.register();
  agentMemoryInjectionsApi.configure({
    // Read-only: the serving thread only ever SELECTs, and the base db path is resolved per call so a
    // domain flip is honoured rather than captured. This IS the handle the ledger's writer writes
    // through (db/init/02.js's recordMemoryInjection -> writeLock.getDomainDb('firehose'), the same
    // base file the FIREHOSE classification resolves dbFor('memory_injections') to), and it is the
    // INLINE reader used only when this process has no read pool (a unit fixture / standalone worker).
    getDb: () => require('../db').dbFor('memory_injections'),
    // The read-pool op's routing key. On the serving thread the bounded ledger page reads
    // through the DECLARED op `readMemoryInjections` (lib/read-pool-op-registry.js), never on the main
    // handle — a synchronous main-thread read inside the request zone is refused by
    // lib/main-db-census.js#_guardRequestDbOp (`CTM_MAIN_DB_REQUEST_FORBIDDEN`), which is the fault the
    // reader used to report as `no_table` on a ledger holding thousands of rows.
    getDbPath: () => require('../db').getDbPath(),
    getSession: S.getSession,
    // The same one-line rule server/init/04.js injects as `resolveClaudeJsonlPath`: the hook-reported
    // path when a hook has arrived, else the session's stored transcript path.
    resolveClaudeJsonlPath: (session) => (session ? (session._claudeHookTranscriptPath || session.jsonlPath || '') : ''),
    // The judge samples OLD ledger rows, so most name sessions that are no longer LOADED
    // `getSession` above is the in-memory map (server-state.js `sessions.get`) and returns null. This
    // seam resolves those transcripts OFF the serving thread through the SAME batch resolver the
    // model-sync gather loop uses (server/init/04.js exposes it on `S`; its body is
    // server/parts/05-db-owner.js#_resolveClaudeJsonlPathsBatchOffThread -> the declared read-pool op
    // `getSessionIdentitiesCompact`). It is resolved LAZILY per call, so a re-wire is honoured, and an
    // absent accessor is `transcript_unavailable` (null), never a main-thread read.
    resolveClaudeJsonlPathsBatch: (items) => {
      const resolveBatch = S.resolveClaudeJsonlPathsBatch;
      return typeof resolveBatch === 'function' ? resolveBatch(items) : null;
    },
  });
  agentMemoryInjectionsApi.register();
  // Record the memory capability versions THIS process actually loaded — the two REAL
  // exports configured immediately above (the API's attempt schema, the broker's request policy)
  // plus the boot build sha the server already froze — into the process-local runtime report
  // (lib/agent-memory-runtime.js). Nothing here is inferred from disk or from a HEAD sha, and CTM
  // deliberately claims NO Memda capture/recall capability: those live in the other process and
  // are reported by it (see the fleet status route's observed report).
  require('./agent-memory-runtime').configure({
    boot_sha: S._bootBuildSha,
    capabilities: {
      broker_policy: require('./agent-memory-broker').BROKER_POLICY_VERSION,
      attempt_schema: agentMemoryApi.ATTEMPT_SCHEMA_VERSION,
      // The three remaining CTM capabilities, each read from the LOADED
      // export that actually implements it — the shared origin schema used by the binder, the
      // repository-scope policy, and the shared automatic-query policy. Nothing is re-declared here,
      // so a version this report advertises is always a version this process actually runs.
      origin_schema: require('@memda/shared/agent-memory-contract').ORIGIN_SCHEMA_VERSION,
      repository_scope: require('./agent-memory-repository-scope').REPOSITORY_SCOPE_POLICY_VERSION,
      query_context_policy: require('@memda/shared/agent-memory-query').QUERY_CONTEXT_POLICY_VERSION,
    },
  });
  // The controlled-delivery qualifier. Configured HERE, from the same existing handles
  // so no server/init file, route or state slot is added. Every dependency is an existing production
  // accessor and every one of them is resolved LAZILY (per request, per adapter), because the read pool,
  // the db-owner worker and the workspace runtime are all installed after this seam runs.
  configurePromptOriginRuntime({ S, wsOutbound, clock, getMemoryRepositoryIdentity });
  return agentMemoryApi;
}

// ── controlled Root prompt producer ────────────────────────────────────────────────────────────────────────────────────
// The runtime observes the ACTUAL owned-input boundary and writes at most one immutable journal row per
// physically-confirmed controlled delivery. Nothing here is a new authority: the identity comes from the
// API's own provider/generation derivations, the source custody from the read pool off the serving
// thread, the write from the existing core-owner operation, and the proof from the host adapters'
// private epochs (lib/host-input-ack.js). A missing pool, worker, adapter or source is UNKNOWN -- never a
// guessed owner, and never a failed user prompt.
function configurePromptOriginRuntime({ S, wsOutbound, clock, getMemoryRepositoryIdentity = null }) {
  // integration: the SAME accessor the API scope answer uses, so the journal's
  // portable identity and the caller's scope answer can never disagree. Absent (a caller that did not
  // wire it), the axis stays null — the honest unknown — and never falls back to the local identity.
  const portableRepositoryId = typeof getMemoryRepositoryIdentity === 'function'
    ? (session) => {
      try {
        const id = getMemoryRepositoryIdentity(session);
        return typeof id === 'string' && id ? id : null;
      } catch {
        // REPORT: reason code only; an unprovable portable identity is the session scope, never a guess.
        return null;
      }
    }
    : () => null;
  const report = (event) => {
    try {
      wsOutbound.recordSessionDiagnostic('__host__', 'prompt-origin-runtime', {
        component: event?.component, phase: event?.phase, code: event?.code,
      });
    } catch {
      // expected: a diagnostic sink failure is contained -- it never changes a delivery outcome
    }
  };
  require('./prompt-origin-runtime').configure({
    // The API's own derivations, never a second copy: `providerSessionIdOf` refuses a conflicting
    // runtime link and `sessionGeneration` refuses a missing generation (no `0`, no timestamp).
    getIdentity: (session) => {
      const api = require('./api/agent-memory');
      const provider = api.providerSessionIdOf(session);
      let repositoryId = null;
      try {
        const runtime = S._workspaceTrackingRuntime;
        repositoryId = runtime && typeof runtime.describeSession === 'function'
          ? (runtime.describeSession(session)?.repo || null) : null;
      } catch {
        // REPORT: an unprovable canonical repository is null (session scope), never guessed from cwd.
        repositoryId = null;
      }
      return {
        providerSessionId: provider?.ok === true ? provider.providerSessionId : null,
        processGeneration: api.sessionGeneration(session),
        repositoryId,
        // integration: the portable axis, from the SAME resolver the API answer
        // uses, captured HERE — before any prompt byte is delivered — so the immutable journal row
        // carries the identity the caller was actually scoped to.
        memoryRepositoryId: portableRepositoryId(session),
      };
    },
    // OFF the serving thread, and the base db path is resolved per call so a domain flip is honoured.
    readSourceIdentity: (providerSessionId) => {
      const dbPath = require('../db').getBaseDbPath();
      return require('./read-pool-client').requestOnActiveReadPool(
        'getSessionIdentitiesCompact',
        { dbPath, ids: [providerSessionId] },
        { timeoutMs: SOURCE_AUTHORITY_TIMEOUT_MS },
      ).then((result) => (result && result.identities ? result.identities[providerSessionId] : null) || null);
    },
    statSource: (filePath) => require('fs').promises.stat(filePath),
    // The EXISTING core-owner operation; the row is immutable and carries no prompt text.
    writeOrigin: (payload) => {
      const dbPath = require('../db').getBaseDbPath();
      return require('./db-owner-worker-client').requestOnActiveDbOwner(
        dbPath, 'recordPromptOrigin', payload, { timeoutMs: SOURCE_AUTHORITY_TIMEOUT_MS },
      );
    },
    // The live host adapter for this session: the object whose private epoch binds the frames and ACKs
    // the observation is built from. A session with no hosted adapter (an in-process/native PTY, an ACP
    // lane) has NO observable owned-input boundary, so it stays unknown rather than being assumed.
    resolveAdapter: (input) => {
      const manager = S.sessionHostManager;
      if (!manager || typeof manager.hosts?.get !== 'function') return null;
      return manager.hosts.get(input.sessionId) || null;
    },
    sourceTimeoutMs: SOURCE_AUTHORITY_TIMEOUT_MS,
    clock,
    report,
  });
}

// ── prompt provenance writer seam ────────────────────────────────────────────────────────────────────────────────────
// The main-thread dispatcher for the provenance table's ONE writer, on the SAME active db-owner
// worker the prompt-origin journal uses just above (writeOrigin). It is deliberately FIRE-AND-FORGET:
// the delivery boundary (lib/root-prompt-flow.js) calls this and swallows the outcome, so a writer
// fault can never fail, delay or retry the prompt the user already had delivered. The door
// verdict and any relay stamp are recomputed INSIDE the worker store (lib/prompt-origin-stamp.js) from
// the payload's fresh auth context, so no request body reaches the op as authority.
function recordPromptProvenance(payload) {
  const dbPath = require('../db').getBaseDbPath();
  return require('./db-owner-worker-client').requestOnActiveDbOwner(
    dbPath, 'recordPromptProvenance', payload, { timeoutMs: SOURCE_AUTHORITY_TIMEOUT_MS },
  );
}

// The provenance table's
// retention sweep, on the SAME active db-owner worker. The EXISTING housekeeping tick
// (server/init/06.js) calls this; the sweep itself owns no timer. A caller passes `{ nowMs, maxAgeMs,
// maxRows }` and gets `{ expired, capped }` back.
function prunePromptProvenance(options) {
  const dbPath = require('../db').getBaseDbPath();
  return require('./db-owner-worker-client').requestOnActiveDbOwner(
    dbPath, 'prunePromptProvenance', options || {}, { timeoutMs: SOURCE_AUTHORITY_TIMEOUT_MS },
  );
}

// ── owner-presence persistence seam ────────────────────────────────────────────────────────────────────────────────
// The main-thread dispatchers for the owner-presence tables' write, read and retention sweep, on the
// SAME active db-owner worker (the ONE core writer). The runtime (lib/owner-presence-runtime.js) calls
// `persistOwnerPresence` fire-and-forget from the 30 s sweep and swallows the outcome (presence is
// advisory and a writer failure may never reach a delivery); the boot read-back calls `loadOwnerPresence`
// once; the EXISTING hourly housekeeping tick (server/init/06.js) calls `pruneOwnerPresence`.
function persistOwnerPresence(payload) {
  const dbPath = require('../db').getBaseDbPath();
  return require('./db-owner-worker-client').requestOnActiveDbOwner(
    dbPath, 'persistOwnerPresence', payload || {}, { timeoutMs: SOURCE_AUTHORITY_TIMEOUT_MS },
  );
}

function loadOwnerPresence() {
  const dbPath = require('../db').getBaseDbPath();
  return require('./db-owner-worker-client').requestOnActiveDbOwner(
    dbPath, 'loadOwnerPresence', {}, { timeoutMs: SOURCE_AUTHORITY_TIMEOUT_MS },
  );
}

function pruneOwnerPresence(options) {
  const dbPath = require('../db').getBaseDbPath();
  return require('./db-owner-worker-client').requestOnActiveDbOwner(
    dbPath, 'pruneOwnerPresence', options || {}, { timeoutMs: SOURCE_AUTHORITY_TIMEOUT_MS },
  );
}

// ── first-turn repository preparation ─────────────────────────────────────────
// A FRESH root session has a stored cwd/worktree_path but no canonical descriptor yet, so
// `describeSession` is null on its first turn and the scope answer carries `repository_id: null` while a
// source-backed repository preference already exists (the isolated-run gap). The descriptor lands
// ASYNCHRONOUSLY: the workspace runtime installs in server/init/11.js with the owner RPC
// `beginSessionWorkspaceEpoch` and `runCtm._runWorktreeWorkerOp('observeWorktree')`, and `refresh(
// session)` is the EXISTING entry point that drives it. This helper therefore only AWAITS that refresh:
// it spawns no Git probe, no scan and no DB read of its own, and never invents a repository from cwd,
// dirname or a decoded slug.
//
// Single-flight, bounded and settlement-driven:
//   * one reservation per SESSION OBJECT — shared callers await the SAME wait, never a second refresh;
//   * at most MAX_PENDING_PREPARATIONS reservations; at capacity the caller proceeds unresolved;
//   * the caller-visible wait is released by the 500 ms budget OR by the refresh settling, while the
//     reservation is released only when the underlying work REALLY settles — so a hung refresh cannot
//     be restarted by later callers, and cannot pin a timer either;
//   * NO result cache and no descriptor returned: the caller re-reads `describeSession` afterwards,
//     which is the only authority on the repository identity.
const PREPARE_TIMEOUT_MS = 500; // half the Memda CTM scope read's 1000 ms budget (packages/agent/memory/ctm-context-client.js)
// The source-authority lookup's own hang guard. It is a THIRD of the caller's 1000 ms scope
// budget, so a slow pool is reported as unknown authority inside the caller's own deadline instead
// of holding the human turn open. A hang guard is not a verdict.
const SOURCE_AUTHORITY_TIMEOUT_MS = 300;
const MAX_PENDING_PREPARATIONS = 128;

// REPORT-only: the caller keeps going with an unresolved repository, so only a reason code is logged —
// never a path, a session id or the error text.
function reportPrepareFailure(reason) {
  console.error(`[agent-memory] repository preparation failed (reason=${reason})`);
}

function createRepositoryPreparation({ runtime, clock }) {
  const pending = new Map();
  // A "complete" clock only: a partial one would silently mix injected and real timers.
  const injected = clock
    && typeof clock.setTimeout === 'function'
    && typeof clock.clearTimeout === 'function'
    && typeof clock.now === 'function';
  const armTimer = injected ? (fn, ms) => clock.setTimeout(fn, ms) : (fn, ms) => setTimeout(fn, ms);
  const dropTimer = injected ? (handle) => clock.clearTimeout(handle) : (handle) => clearTimeout(handle);

  const describe = (session) => {
    if (!runtime || typeof runtime.describeSession !== 'function') return null;
    try {
      return runtime.describeSession(session) || null;
    } catch {
      // REPORT: an undescribable session is still worth ONE bounded prepare attempt, never a failure.
      reportPrepareFailure('descriptor_read_failed');
      return null;
    }
  };

  // Only a root session object with a stored location AND no canonical descriptor yet is prepared. A
  // ready descriptor is REUSED exactly as it is: a memory request never forces a fresh collection (the
  // runtime owns its own probe cache), and a worker/child/invalid caller never reaches here at all —
  // the API refuses those identities before it calls this seam.
  const needsPreparation = (session) => {
    if (!session || typeof session !== 'object' || !session.id) return false;
    if (!runtime || typeof runtime.refresh !== 'function') return false;
    const dir = session.worktree_path || session.cwd;
    if (typeof dir !== 'string' || !dir) return false;
    return describe(session) === null;
  };

  const prepare = (session) => {
    if (!needsPreparation(session)) return Promise.resolve();
    const shared = pending.get(session);
    if (shared) return shared.wait;
    if (pending.size >= MAX_PENDING_PREPARATIONS) return Promise.resolve();
    let release = null;
    // The CALLER-VISIBLE bounded wait. It is a separate thing from the reservation below: the wait is
    // released by the 500 ms budget (or by the refresh actually settling), while the RESERVATION lives
    // until the underlying work really settles — so a hung refresh keeps its slot, every later caller
    // of that session gets this same (already released) wait instead of launching more work, and the
    // cap counts ACTUAL outstanding work rather than waiters.
    const wait = new Promise((resolve) => { release = resolve; });
    const entry = { wait, released: false };
    pending.set(session, entry);
    let timer = null;
    const finishWait = () => {
      if (entry.released) return;
      entry.released = true;
      if (timer !== null) dropTimer(timer);
      release();
    };
    const releaseWork = () => {
      // Only the entry that is still OURS is dropped: a late settlement of an older refresh must never
      // delete a newer reservation for the same session object.
      if (pending.get(session) === entry) pending.delete(session);
      finishWait();
    };
    // The bounded wait is armed BEFORE the refresh is started, so even a synchronously throwing refresh
    // cannot leave an unguarded timer or an unsettled caller.
    timer = armTimer(finishWait, PREPARE_TIMEOUT_MS);
    let work = null;
    try {
      work = runtime.refresh(session);
    } catch {
      // REPORT: a synchronous throw is an unresolved repository, never a failed memory request.
      reportPrepareFailure('refresh_threw');
      work = null;
    }
    // Assimilated INSIDE the guard: a throwing `then` getter (a foreign thenable) is an unresolved
    // repository too, never a crash. Both callbacks are handled, so no rejection escapes.
    try {
      Promise.resolve(work).then(releaseWork, () => {
        // REPORT: a rejected refresh is an unresolved repository — HANDLED here, never unhandled.
        reportPrepareFailure('refresh_failed');
        releaseWork();
      });
    } catch {
      // REPORT: reason code only — an unassimilable refresh result is the same unresolved repository.
      reportPrepareFailure('refresh_unassimilable');
      releaseWork();
    }
    return wait;
  };

  return { prepare };
}

module.exports = {
  configureForServer, createRepositoryPreparation, configurePromptOriginRuntime,
  recordPromptProvenance,
  prunePromptProvenance,
  persistOwnerPresence,
  loadOwnerPresence,
  pruneOwnerPresence,
  PREPARE_TIMEOUT_MS, MAX_PENDING_PREPARATIONS, SOURCE_AUTHORITY_TIMEOUT_MS,
};
