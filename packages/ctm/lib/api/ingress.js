'use strict';

const { registerApiRoutes, ROUTE_DECLINED } = require('../api-router');
// The publish
// gate's flag reader and its ONE tool-shape registry (packages/shared/owner-sinks.js — the same module the
// hook processes use, so the two sides can never disagree about what a sink is).
const envFlags = require('../env-flags');
const ownerSinks = require('@memda/shared/owner-sinks');
// The check-result decoder and its pure reductions live in their own
// module now (lib/owner-sink-evidence.js) — the file-size cap forced the split, and the decoder is
// pure and self-contained. This file reads a check's status, offsets and gap CODES through it.
const ownerSinkEvidence = require('../owner-sink-evidence');
const workerNotices = require('../session-create/worker-notices'); const emWaitStop = require('../program/em-wait-stop'); // The EM Stop notice — on this line because this file sits at its 1,500-line ceiling.
const leadWorkPolicy = require('../lead-work-policy'); const { isProgramLaneSpawn } = require('../lead-session-policy'); // The program-lane marker — on this line because this file sits at its 1,500-line ceiling.
const leadWorkTracker = require('../lead-work-tracker');
// The owner-approval
// delta rides this same hook notice path for a Claude program session. Wired from the ingress
// dbModule it already receives — no server/ change, and no new dependency surface for any session
// that is not a program member.
const { createRulingsForDbModule } = require('../program/rulings');
// The program RIDE
// carrier for a Claude session. Built from the SAME ingress dbModule the rulings surface above uses,
// so the hook path gains no wiring and no second store — the rows come from `program_events` through
// lib/program/events.js#takeRideNotices, which is where the settlement decision lives.
const { createRideCarrierForDbModule } = require('../program/events');
// The EM INTAKE line.
// The rule and the response shape live in lib/program/em-intake.js (this file is under the 1500-line
// file-size ceiling and may not grow a second function); the call site below is the whole wiring.
const { composeEmIntakeNotice } = require('../program/em-intake');
const { promotionNoticeBody } = require('../program/session-promotion'); // The promotion notice — the one line a session promoted to EM reads about the program it now leads. The rule, the text and the once-per-event-id claim live in lib/program/session-promotion.js; the call site below is the wiring (one line, this file is at its 1,500-line cap).
// The memory notice renderer is the BROKER's, so the wrapper's bytes and the broker's hard
// 8000-char cap can never drift apart — the notice is inside the budget, not added on top of it.
const { renderMemoryNotice } = require('../agent-memory-broker');
// The ONE response-lifecycle owner. The notice path and the API's own
// context route both delegate to it, so the fixed stages, the exactly-once settle and the permanent
// late-`error` sink have a single definition.
const { registerMemoryDeliveryLifecycle } = require('../agent-memory-delivery-lifecycle');
// The Stop hook is the
// ONE point that fires once per park, so it is where a parked program LANE above 250k tokens is asked
// to `/compact` itself — or re-seated into a fresh session. Every effect comes from `_deps.programPark`
// (absent -> byte-identical to the earlier hook); the lane reader is built here from the ingress
// dbModule it already has, exactly as the rulings surface is.
const { onLeadParked, createLaneReader, parkIdFor } = require('../program/park');
// The ONE stop-compact decision, fired from the same Stop route the park point uses.
const { runStopCompact } = require('../stop-compact');
// The ONE parser for CTM_CODEX_APPSERVER_READINESS (lib/codex-readiness-flag.js), the same
// module server/init/02.js:174-176 uses to set S.CTM_CODEX_APPROVAL_PROXY_CANARY — so the Codex
// lead-work route and the boot can never disagree about which decider is live.
const { codexReadinessMode } = require('../codex-readiness-flag');
// The ONE feed of the one-off unblock ladder's hook facts. It rides the hook
// routes this file already serves (no new hook kind, route or server/ wiring) and is best-effort: it never fails a hook.
const oneOffHookFacts = require('../oneoff/hook-facts');
const approvalHook = require('../approval-hook');
const situation = require('../situation-notice'); const { composeSessionArtifactsNotice } = require('../session-artifacts-notice'); // The live "Situation" notice; then the compact artifact carry — both on this line because this file sits at its 1,500-line ceiling.

let _deps = null;
let _usageLimitService = null; // Set by server/init/03.js. A `_deps` key cannot carry it (configure() replaces `_deps` wholesale); `observeHook` owns the routing.
// The rulings surface for the configured dbModule, resolved once (see rulingsSurface below).
let _rulings = null;
// The RIDE carrier for the configured dbModule, resolved once (see rideCarrier below).
let _rideCarrier = null;
// The lane reader for the configured dbModule, resolved once (see parkReader below).
let _parkReader = null;
// One-shot log for a delegation PostToolUse whose response field is absent (a
// provider payload change is worth knowing about once, not on every call).
let _delegationResponseFieldLogged = false;

function configure(deps = {}) {
  _deps = deps;
  _rulings = null; // Rebuilt lazily from the dbModule below (a reconfigure re-resolves it)
  _rideCarrier = null; // Same lifecycle — a reconfigure re-resolves the ride carrier
  _parkReader = null; // Same lifecycle — a reconfigure re-resolves the lane reader
  // The tracker's DB fallback ("this prompt launched a worker") reads
  // worker_sessions through the ingress dbModule.
  leadWorkTracker.configure({ dbModule: deps.dbModule });
}

// One rulings surface per configured dbModule, built on first use. Nothing here throws for a
// module that cannot answer for a program handle (lib/program/membership.js#resolveProgramDb answers
// null), and a null surface simply means "no delta on this hook".
function rulingsSurface() {
  if (_rulings) return _rulings;
  const dbModule = _deps && _deps.dbModule;
  if (!dbModule) return null;
  try {
    _rulings = createRulingsForDbModule(dbModule);
  } catch {
    // expected: a db module without the program store plumbing has no rulings surface — the hook
    // answers exactly as it did before
    _rulings = null;
  }
  return _rulings;
}

// One RIDE carrier per configured dbModule, built on first use — the same lifecycle and the
// same null-answering contract as the rulings surface above. A null carrier simply means "no ride
// notice on this hook", which is exactly today's behaviour for a CTM with no program store.
function rideCarrier() {
  if (_rideCarrier) return _rideCarrier;
  const dbModule = _deps && _deps.dbModule;
  if (!dbModule) return null;
  try {
    _rideCarrier = createRideCarrierForDbModule(dbModule);
  } catch {
    // expected: a db module without the program store plumbing has no carrier — the hook answers
    // exactly as it did before the ride carrier existed
    _rideCarrier = null;
  }
  return _rideCarrier;
}

// One lane reader per configured dbModule, built on first use. A module that cannot answer for
// a program handle (lib/program/membership.js#resolveProgramDb answers null) yields null, and a null
// reader simply means "no action on this Stop".
function parkReader() {
  if (_parkReader) return _parkReader;
  const dbModule = _deps && _deps.dbModule;
  if (!dbModule) return null;
  try {
    _parkReader = createLaneReader({ dbModule });
  } catch {
    // expected: a db module without the program store plumbing has no lane reader — the Stop hook
    // answers exactly as it did before
    _parkReader = null;
  }
  return _parkReader;
}

// A parked program lane above the threshold is compacted. DETACHED BY CONTRACT: the
// hook's answer is already decided, the decision itself is a Promise chain fired from here, and every
// failure is REPORTed (console.error) rather than raised — the compaction must never delay or fail a
// hook. `lastCacheRead`/`lastCompaction` are supplied by the caller's read pool.
function maybeCompactParkedLane(payload, verdict) {
  const report = (error) => console.error('[program-park] parked-lane compaction failed:', (error && error.message) || error);
  try {
    // A Stop that arrived after a newer UserPromptSubmit is stale — it is not a park.
    if (verdict && verdict.stale) return;
    const deps = _deps && _deps.programPark;
    if (!deps) return; // not wired: byte-identical to the earlier hook
    const sessionId = payload && typeof payload.ctm_id === 'string' ? payload.ctm_id : '';
    if (!sessionId) return;
    const reader = parkReader();
    if (!reader) return;
    if (typeof deps.lastParkedCacheRead !== 'function') return;
    const parkId = parkIdFor({
      sessionId,
      promptId: payload.prompt_id,
      transcriptPath: payload.transcript_path,
    });
    Promise.resolve(deps.lastParkedCacheRead(sessionId))
      .then((reading) => {
        // The caller answers {cacheRead, ts} — the LEAD's own newest call — or null.
        const cacheRead = reading ? Number(reading.cacheRead) : NaN;
        if (!Number.isFinite(cacheRead) || cacheRead <= 0) return undefined;
        return onLeadParked({
          sessionId,
          lastCacheRead: cacheRead,
          lastCallAtMs: reading ? Number(reading.ts) : undefined,
          openWaits: typeof deps.openWaits === 'function' ? deps.openWaits(sessionId) : [],
          parkId,
        }, {
          readLane: reader,
          lastCompaction: deps.lastCompaction,
          isIdle: deps.isIdle,
          // The hold park-wiring already builds
          // was never passed here, so the owner-stop hold was not read on this path.
          ownerHoldOf: deps.ownerHoldOf,
          submitPrompt: deps.submitPrompt,
        });
      })
      .catch(report);
  } catch (error) {
    report(error); // REPORT: the compaction is best-effort and never fails the Stop hook
  }
}

// The SECOND caller of the
// one stop-compact decision: the Stop hook that the park point already rides. DETACHED BY
// CONTRACT, exactly like the park point above — the hook's answer is already decided and a failure is
// REPORTed, never raised. The reader set is park-wiring's `buildStopCompactDeps`
// (`_deps.programPark.stopCompact`); absent -> byte-identical to the hook before this change. The rule itself
// (the idle gate, the warm band, the class scope, the once-per-episode mark) lives in
// lib/stop-compact.js — nothing about that decision is made here.
function maybeStopCompact(payload, verdict) {
  const report = (error) => console.error('[stop-compact] action failed:', (error && error.message) || error);
  try {
    // A Stop that arrived after a newer UserPromptSubmit is stale — the turn did not end here.
    if (verdict && verdict.stale) return;
    const deps = _deps && _deps.programPark && _deps.programPark.stopCompact;
    if (!deps) return; // not wired: byte-identical to the hook before this change
    const sessionId = payload && typeof payload.ctm_id === 'string' ? payload.ctm_id : '';
    if (!sessionId) return;
    // The diagnostic recorder is the ingress one (configured) when the reader set carries none.
    const recordDiagnostic = typeof _deps.recordSessionDiagnostic === 'function' ? _deps.recordSessionDiagnostic : deps.recordDiagnostic;
    Promise.resolve(runStopCompact(sessionId, { ...deps, recordDiagnostic, trigger: 'stop', stopAtMs: Date.now() })).catch(report); // stopAtMs: idle anchor
  } catch (error) {
    report(error); // REPORT: the rule is best-effort and never fails the Stop hook
  }
}

function requireLocalhost(req, res) {
  if (_deps.isLocalhost(req)) return true;
  res.writeHead(403, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ error: 'localhost only' }));
  return false;
}

// Follow-up (long owner documents): two hook requests can LEGITIMATELY be a whole
// document — the PostToolUse of `memda_writing_check` (its `tool_input.draft` AND its
// `tool_response` result) and the PreToolUse of an owner sink (the text being published). Their
// wrappers declare that with this header; every other request keeps the historical 100 KB bound, so
// no other route's behaviour changes.
//
// The name and its two values are ALSO spelled in bin/claude-hook.js (both values) and
// bin/codex-workspace-hook.js (writing-check). Those are hot per-call hook binaries that
// deliberately pull in no module graph, so there is no shared home for these three literals without
// adding a require to a hook binary; tests-integration/codex-owner-sink-receipt.test.js pins
// the three sites equal instead.
const HOOK_KIND_HEADER = 'x-ctm-hook-kind';
const HOOK_KIND_WRITING_CHECK = 'writing-check';
const HOOK_KIND_OWNER_SINK = 'owner-sink';
// The large bound is DERIVED from the wrappers' own sink cap, not copied from another route.
// Worst case, one level of JSON string escaping turns one character into two (`"` -> `\"`) and a JSON
// string embedded in a JSON string into four — exactly what happens to a sink text, which travels both
// as `owner_sink.text` and inside the raw hook JSON on `payload`. So a draft at the wrappers'
// OWNER_SINK_TEXT_MAX (800000) can occupy 4 x 800000 = 3.2e6 characters of a body; the payload's
// `tool_input` copy plus the envelope and a margin bring the honest worst case to about 3.4e6, and 4e6
// is the next round bound with real headroom. The wrappers keep themselves under this with
// HOOK_BODY_SAFE_MAX = 3800000, so a sink text of at most 800000 characters is ALWAYS delivered whole —
// a body this receiver destroys is no verdict at all, and a sink that gets no verdict runs ungated.
const LARGE_HOOK_BODY_LIMIT = 4e6;
// A sink whose text the wrapper had to cut (bin/claude-hook.js / bin/codex-lead-work-hook.js
// OWNER_SINK_TEXT_MAX) is refused outright rather than compared as if the prefix were the whole text.
// A prefix scores far below MATCH_JACCARD against a whole-draft receipt, so comparing it would refuse
// a document the check actually ran on — and would hide a blocking sentence past the cut. The answer
// is an explicit "send it in parts" instead, and it comes BEFORE the covering-check lookup.
const TOO_LONG_SINK_REASON = 'This text is longer than the owner-publish check can compare in one call. Send it in smaller parts and run memda_writing_check on each part first.';
// The historical hook bound: every request that does not declare a document-sized kind.
const DEFAULT_HOOK_BODY_LIMIT = 1e5;

/** The declared hook kind (`x-ctm-hook-kind`), trimmed and lower-cased, or '' when absent. */
function hookKindOf(req) {
  const raw = req && req.headers ? req.headers[HOOK_KIND_HEADER] : undefined;
  const value = Array.isArray(raw) ? raw[0] : raw;
  return typeof value === 'string' ? value.trim().toLowerCase() : '';
}

/** The body bound for one hook request: 4 MB for the two document-sized kinds, 100 KB otherwise. */
function hookBodyLimitFor(req) {
  const kind = hookKindOf(req);
  return kind === HOOK_KIND_WRITING_CHECK || kind === HOOK_KIND_OWNER_SINK
    ? LARGE_HOOK_BODY_LIMIT
    : DEFAULT_HOOK_BODY_LIMIT;
}

function collectJsonBody(req, limitBytes, onPayload) {
  const chunks = []; let bytes = 0; // bytes, decoded once at end: a split multi-byte char stays intact
  req.on('data', (chunk) => {
    chunks.push(Buffer.from(chunk)); bytes += chunks[chunks.length - 1].length;
    if (bytes > limitBytes) req.destroy();
  });
  req.on('end', () => {
    let payload = null; const body = Buffer.concat(chunks).toString('utf8');
    try { payload = body ? JSON.parse(body) : null; }
    catch (error) { void error; }
    onPayload(payload);
  });
}

// Feed the lead-work tracker from the same Claude hook
// stream the notices already ride on. A UserPromptSubmit opens a new prompt (counter reset);
// a PostToolUse on an edit tool counts a self-edit, and on a delegation tool records that
// this prompt launched a worker (which exempts the edit budget). Best-effort: the tracker is
// an optimisation of the deny decision, never a reason to fail the hook.
//
// The Codex lead path has no PostToolUse tool name, so it relies on the tracker's
// worker_sessions fallback instead — see lib/lead-work-tracker.js#snapshot.
const DELEGATION_TOOL_RE = /memda_delegate_implementation|memda_resume_worker$/;

function _toolResponseText(payload) {
  const raw = payload?.tool_response !== undefined ? payload.tool_response
    : payload?.tool_result !== undefined ? payload.tool_result : undefined;
  if (raw === undefined) return null;
  if (typeof raw === 'string') return raw;
  try { return JSON.stringify(raw); } catch { return ''; }
}

// Persist the lead's edit path on the SAME PostToolUse the tracker counts. Only
// structured locations cross the hook boundary (file_path / cwd / prompt_id), so nothing here can
// carry command text. Best-effort by contract: a storage failure is logged and swallowed, never
// raised into the hook.
function recordLeadEditPath(leadId, payload) {
  try {
    const input = payload && payload.tool_input && typeof payload.tool_input === 'object' ? payload.tool_input : {};
    const filePath = input.file_path || input.filePath;
    if (!filePath) return;
    const dbModule = _deps && _deps.dbModule;
    if (!dbModule || typeof dbModule.recordSessionEditPath !== 'function') return;
    // bin/claude-hook.js sends the session cwd at the top level on every hook; the tool_input
    // copies are the rare explicit overrides. No cwd at all stores the absolute path (relPathFor).
    const cwd = payload.cwd || input.cwd || input.workdir || '';
    // Owner-routed (db.js DB_OWNER_MUTATION_ACTIONS.recordSessionEditPath -> lib/storage/
    // session-edit-paths-store.js); detached on purpose: the hook answers now, the row lands later.
    void dbModule.recordSessionEditPath({ ctmSessionId: leadId, promptId: payload.prompt_id, ts: Date.now(), filePath, cwd });
  } catch { /* expected: the lead-edit store is best-effort and never fails the hook */ }
}

// The
// turn-route ledger's ingress half. The SAME PostToolUse the lead-work tracker already reads bumps
// this turn's tool-name counter (names and counts only — a tool INPUT never crosses this boundary),
// and the same edit the tracker counts bumps `edit_paths`.
//
// Best-effort by contract, exactly like the tracker: the ledger write is detached, and a ledger that
// fails (or a process with no DB-owner worker armed) can never fail or delay the hook. An untestable
// seam is worse than an injected one, so the ledger is read from `_deps` when a harness supplies it.
function turnRouteLedger() {
  const injected = _deps && _deps.turnRouteLedger;
  if (injected && typeof injected.recordToolCall === 'function') return injected;
  return require('../turn-route-ledger');
}

// The turn key BOTH writers resolve — the ONE implementation is
// lib/turn-route-ledger.js#turnKeyOf, read lazily like the ledger itself so this module keeps its
// load-order edge (the ledger pulls session-class / lead-session-policy / the db-owner client).
function turnKeyOf(payload) {
  return require('../turn-route-ledger').turnKeyOf(payload);
}

// A provider with NO tool name on this route records nothing (the Codex PostToolUse stream): an
// unnamed bump would be an unattributable count, so the row stays as it is.
//
// The same op carries the publish gate's two booleans — `isSink` for a call the hook
// flagged as a publish sink, and `denied` when the gate refused it. Still names and counts only.
//
// The two are independent on purpose: a DENY is a PreToolUse that never published, so its caller
// passes `isSink: false` — sink_calls counts publishes, sink_denied counts refusals.
//
// The same op carries a check call's evidence COUNTS (`evidence`) and the
// `sent_after_blocking` fact — a publish that completed in a turn whose earlier check found a
// blocking claim. Still names, counts and closed-vocabulary codes only.
//
// The row is keyed by `turnKeyOf(payload)` — the SAME helper the prompt-time writer
// resolves the turn with (lib/api/agent-memory.js#prepareHook). A Codex PostToolUse carries `turn_id`
// and no `prompt_id`, so keying on `prompt_id` alone wrote a second, empty-key row beside the
// decision row and the turn never had both halves on one row.
//
// The same op carries the turn's DESTINATION — `sinkSurface`, the rule surface of the
// sink this call published to or the surface its writing check ran for — and, for a refused publish,
// `denyReason` (the closed-vocabulary code the verdict answered with). The store merges the surface
// last-non-empty-wins and adds the reason counts; no text and no denial sentence ever crosses.
function recordTurnRouteToolCall(leadId, payload, { denied = false, isSink = null, evidence = null, denyReason = null } = {}) {
  const toolName = String((payload && payload.tool_name) || '');
  if (!toolName) return;
  const sinkCall = isSink === null ? isOwnerSinkCall(payload) : isSink === true;
  const turnId = turnKeyOf(payload);
  try {
    void turnRouteLedger().recordToolCall({
      sessionId: leadId,
      promptId: turnId,
      atMs: Date.now(),
      toolName,
      isCheck: require('../turn-route-ledger').isWritingCheckTool(toolName),
      isSink: sinkCall,
      denied: denied === true,
      evidence,
      sentAfterBlocking: sinkCall && denied !== true && turnHasBlockingCheck(leadId, turnId),
      sinkSurface: ownerSinkSurfaceOfCall(payload, toolName),
      // A computed key, bounded by the ledger against its own closed list: a bogus code adds nothing
      // rather than inventing a vocabulary in the row.
      denyReasons: typeof denyReason === 'string' && denyReason ? { [denyReason]: 1 } : null,
    });
  } catch {
    /* expected: the turn-route ledger is best-effort and never fails the hook */
  }
}

/**
 * The rule surface a LEDGER call names — the sink's own destination, or (for a
 * `memda_writing_check` call) the surface it ran for. '' when the call names neither, which is the
 * honest "this call observed no destination" the store stores as its default.
 */
function ownerSinkSurfaceOfCall(payload, toolName) {
  const sink = ownerSinkFieldOf(payload);
  if (sink) return ownerSinks.RULE_SURFACE_OF_SINK[sink.surface] || '';
  const input = require('../turn-route-ledger').isWritingCheckTool(toolName) ? rawToolInputOf(payload) : null;
  return (input && ownerSinks.ruleSurfaceOf(input.surface)) || '';
}

function recordTurnRouteEditPath(leadId, payload) {
  try {
    void turnRouteLedger().recordEditPath({
      sessionId: leadId,
      promptId: turnKeyOf(payload),
      atMs: Date.now(),
    });
  } catch {
    /* expected: the turn-route ledger is best-effort and never fails the hook */
  }
}

// The publish gate's CTM half.
//
// A tool call that publishes text AS THE OWNER (a "sink", packages/shared/owner-sinks.js) is refused unless a
// `memda_writing_check` ran in the SAME turn on a draft whose 5-word shingle Jaccard with the
// published text is ≥ 0.5. The gate is independent of any classifier, and the check does NOT have to
// pass: the owner may publish over violations — this only makes the check RUN.
//
// The receipts are in-process: a check's draft shingles live in a bounded map keyed by the
// turn, and the map is dropped with the process. A CTM that restarted mid-turn has therefore LOST the
// receipt, so it must not deny on a receipt it never had: a turn whose START this process did not see
// is UNKNOWN and allowed. The same rule makes the whole gate fail open — an unreadable or
// absent flag, a sub-agent call, an unparsable payload and a text we cannot extract all allow.
const SINK_REASON = ownerSinks.SINK_REASON;
// Bounded, like every other in-process map on this path: 512 turns × 8 drafts, oldest evicted first.
const SINK_RECEIPT_MAX_TURNS = 512;
const SINK_RECEIPT_MAX_DRAFTS = 8;

/** turn key -> { drafts: Set<number>[], checks: Array<{draft,status,blocking}>, atMs } (LRU by re-insertion). */
const ownerSinkReceipts = new Map();
/** turn key -> atMs: the turns whose START this process has seen (UserPromptSubmit / a Codex turn). */
const ownerSinkTurnStarts = new Map();

/** The publish-gate switch (CTM_OWNER_SINK_GATE, default ON in source). Off ⇒ CTM never denies. */
function ownerSinkGateEnabled() {
  try {
    return envFlags.boolFlag('CTM_OWNER_SINK_GATE', true) === true;
  } catch {
    return true; // REPORT: an unreadable flag leaves the source default ON, never a silent disable
  }
}

/** The source-fidelity gate switch (CTM_SOURCE_GATE, default ON in source); the SAME reader. */
function sourceGateOn() {
  try {
    return envFlags.boolFlag('CTM_SOURCE_GATE', true) === true;
  } catch {
    return true; // REPORT: an unreadable flag leaves the source default ON, never a silent disable
  }
}

/**
 * The destination-activation switch (CTM_OWNER_SINK_SURFACE, default
 * ON in source); the SAME reader as the two above. Off, `ownerSinkVerdict` behaves exactly as it did
 * before — every receipt in the turn can cover any sink, and the denial is the historical text.
 */
function ownerSinkSurfaceGateEnabled() {
  try {
    return envFlags.boolFlag('CTM_OWNER_SINK_SURFACE', true) === true;
  } catch {
    return true; // REPORT: an unreadable flag leaves the source default ON, never a silent disable
  }
}

/**
 * The turn a sink/check belongs to: the provider's prompt id, or (Codex) its turn id, or ''.
 * This IS the ledger's own turn key — lib/turn-route-ledger.js#turnKeyOf — so the
 * in-process gate receipts and the persisted row can never disagree about which turn they describe
 * (the bounded field is the only difference from the earlier inline spelling: a control-character or
 * over-long id is '' here, exactly as the store would refuse to key on it).
 */
function ownerSinkTurnIdOf(payload) {
  return turnKeyOf(payload);
}

function ownerSinkTurnKey(sessionId, turnId) {
  return `${sessionId}\u0000${turnId}`;
}

function touchBounded(map, key, value, max) {
  map.delete(key);
  map.set(key, value);
  while (map.size > max) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}

/** Record that this process saw the turn START (the fail-open anchor). */
function noteOwnerSinkTurnStart(sessionId, turnId) {
  if (!sessionId || !turnId) return;
  touchBounded(ownerSinkTurnStarts, ownerSinkTurnKey(sessionId, turnId), Date.now(), SINK_RECEIPT_MAX_TURNS);
}

function ownerSinkTurnStarted(sessionId, turnId) {
  if (!sessionId || !turnId) return false;
  return ownerSinkTurnStarts.has(ownerSinkTurnKey(sessionId, turnId));
}

/** The checks this turn has run, oldest first — each `{ draft, status, blocking, surface }`. */
function ownerSinkChecksFor(sessionId, turnId) {
  if (!sessionId || !turnId) return [];
  const entry = ownerSinkReceipts.get(ownerSinkTurnKey(sessionId, turnId));
  return entry && Array.isArray(entry.checks) ? entry.checks : [];
}

/** True when this turn has any check whose blocking set was non-empty (`sent_after_blocking`). */
function turnHasBlockingCheck(sessionId, turnId) {
  return ownerSinkChecksFor(sessionId, turnId).some((check) => Array.isArray(check.blocking) && check.blocking.length > 0);
}

/**
 * The drafts this turn has already had checked, newest last — each `{ set, surface }`, where `surface`
 * is the rule surface the check ran FOR (`ruleSurfaceOf(tool_input.surface)`, or null when the
 * call named none). The surface rides BESIDE the shingles so a send can be covered only by a check of
 * its own destination; the sets themselves are unchanged.
 */
function ownerSinkDraftsFor(sessionId, turnId) {
  if (!sessionId || !turnId) return [];
  const entry = ownerSinkReceipts.get(ownerSinkTurnKey(sessionId, turnId));
  return entry && Array.isArray(entry.drafts) ? entry.drafts : [];
}

/** Record one `memda_writing_check` draft, its rule surface and its evidence outcome (bounded to 8). */
function noteOwnerSinkCheck(sessionId, turnId, draft, evidence, ruleSurface = null) {
  if (!sessionId || !turnId) return;
  const text = typeof draft === 'string' ? draft : '';
  if (!text) return;
  const key = ownerSinkTurnKey(sessionId, turnId);
  const entry = ownerSinkReceipts.get(key) || { drafts: [], checks: [], atMs: Date.now() };
  if (!Array.isArray(entry.drafts)) entry.drafts = [];
  if (!Array.isArray(entry.checks)) entry.checks = [];
  const set = ownerSinks.shingleSet(text);
  const surface = typeof ruleSurface === 'string' && ruleSurface ? ruleSurface : null;
  const outcome = ownerSinkEvidence.checkOutcomeOf(evidence);
  entry.drafts.push({ set, surface });
  entry.checks.push({ draft: set, status: outcome.status, blocking: outcome.blocking, surface });
  while (entry.drafts.length > SINK_RECEIPT_MAX_DRAFTS) entry.drafts.shift();
  while (entry.checks.length > SINK_RECEIPT_MAX_DRAFTS) entry.checks.shift();
  entry.atMs = Date.now();
  touchBounded(ownerSinkReceipts, key, entry, SINK_RECEIPT_MAX_TURNS);
}

// The check-RESULT decoder and its reductions (checkEvidenceObject, checkOutcomeOf,
// checkEvidenceCounts, newestCoveringCheck, …) now live in lib/owner-sink-evidence.js — see the
// `ownerSinkEvidence` require above.

/**
 * The tool_input the WRAPPER stripped out of the body, read back from the raw forwarded payload. The
 * wrapper keeps the provider's raw hook JSON on `payload.payload` (minus the two large free-text
 * fields), so a check's `tool_input.draft` is reachable here without widening the wrapper's own
 * structured-location contract for every call.
 */
function rawToolInputOf(payload) {
  const raw = payload && typeof payload.payload === 'string' ? payload.payload : '';
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw);
    const input = parsed && parsed.tool_input;
    return input && typeof input === 'object' ? input : null;
  } catch {
    // expected: an unparsable raw payload carries no check draft — the turn simply has no receipt
    return null;
  }
}

/**
 * Record one `memda_writing_check` call as this turn's gate receipt — its DRAFT (read
 * from the raw forwarded payload, the one place the provider's own input survives) and its evidence
 * outcome. SHARED by the Claude and Codex PostToolUse seams so the two providers cannot diverge on the
 * same call: `checkEvidence` is the caller's own `ownerSinkEvidence.checkEvidenceObject(payload)` read
 * (the ledger write, where a seam has one, needs it too).
 */
function noteWritingCheckReceipt(leadId, payload, checkEvidence) {
  const input = rawToolInputOf(payload);
  if (input && typeof input.draft === 'string') {
    // The surface the CHECK ran for rides the receipt, so a Slack check cannot
    // cover a document write of the same text. Read from the raw tool_input (the same seam the draft
    // comes from); a call that names no surface stores null, which covers no send.
    noteOwnerSinkCheck(
      leadId, ownerSinkTurnIdOf(payload), input.draft, checkEvidence, ownerSinks.ruleSurfaceOf(input.surface),
    );
  }
}

/** The `owner_sink` object the wrapper attached, or null when this call is not a publish sink. */
function ownerSinkFieldOf(payload) {
  const field = payload && payload.owner_sink;
  if (!field || typeof field !== 'object' || Array.isArray(field)) return null;
  return typeof field.surface === 'string' && field.surface ? field : null;
}

/**
 * True when this tool call is a publish sink. The wrapper's own verdict wins when it is present; a
 * stream whose wrapper sends none (the Codex PostToolUse body bin/codex-workspace-hook.js builds) is
 * still classified from the tool NAME alone, which is all an MCP sink needs.
 */
function isOwnerSinkCall(payload) {
  if (ownerSinkFieldOf(payload)) return true;
  const name = payload && typeof payload.tool_name === 'string' ? payload.tool_name : '';
  if (!name) return false;
  try {
    return ownerSinks.isOwnerSink({ toolName: name }).sink === true;
  } catch {
    return false; // REPORT: an unclassifiable name is never counted as a sink (never a fabricated count)
  }
}

/**
 * The gate's verdict for one PreToolUse payload: `{ reason }` to deny, or null to allow.
 * Allow (null) when: the flag is off, the call is not a sink, a sub-agent made it, the turn's start
 * was not seen by this process, the published text is under MIN_GATED_WORDS, or a check receipt in
 * this turn covers the text (a sink whose text could not be extracted is covered by ANY check
 * in the turn).
 *
 * Once the coverage test would admit the send and CTM_SOURCE_GATE is on, the
 * NEWEST covering check is consulted — a check that ran with the source comparison skipped denies
 * with SOURCE_SKIPPED_REASON, and a blocking, undisputed finding whose claim text is still a
 * substring of the outgoing text denies with sourceBlockedReason. Every path above this point is
 * unchanged, so a lost receipt, a sub-agent call and the flag being off all still fail open.
 */
function ownerSinkVerdict(payload) {
  if (!ownerSinkGateEnabled()) return null;
  const sink = ownerSinkFieldOf(payload);
  if (!sink) return null;
  if (hookPayloadIsSubagent(payload)) return null;
  const leadId = payload && typeof payload.ctm_id === 'string' ? payload.ctm_id : '';
  if (!leadId) return null;
  const turnId = ownerSinkTurnIdOf(payload);
  if (!ownerSinkTurnStarted(leadId, turnId)) return null; // An unseen turn is UNKNOWN → allow
  const words = Number(sink.words);
  if (!Number.isFinite(words) || words < ownerSinks.MIN_GATED_WORDS) return null; // Under 25 words exempt
  // The wrapper cut the text (the document is too large to carry whole), so this is not the
  // text the check ran on. Answer BEFORE the covering-check lookup — a prefix must never be compared
  // against a receipt as if it were the whole text (it would deny a document the check DID run on,
  // and it would hide a blocking sentence that lies past the cut).
  if (sink.truncated === true) return { reason: TOO_LONG_SINK_REASON, code: 'too_long' };
  // Activation by DESTINATION. `surfaceAware` is CTM_OWNER_SINK_SURFACE; off,
  // every line below is the earlier code — every receipt in the turn may cover, and the denial is the
  // historical text. On, only a receipt whose stored rule surface IS this sink's can cover, and the
  // denial names the surface and the `surface` argument the check takes (ownerSinks.sinkReason).
  const surfaceAware = ownerSinkSurfaceGateEnabled();
  const ruleSurface = surfaceAware ? ownerSinks.RULE_SURFACE_OF_SINK[sink.surface] : undefined;
  const denyReason = surfaceAware ? ownerSinks.sinkReason(sink.surface) : SINK_REASON;
  // Every produced code is one of the store's closed vocabulary (`no_check`, `other_surface`,
  // `too_long`, `source_skipped`, `source_blocked`); a caller that cannot name one passes none.
  const drafts = ownerSinkDraftsFor(leadId, turnId);
  const text = typeof sink.text === 'string' ? sink.text : null;
  // A text we cannot extract is covered by ANY check in the turn (unchanged): only the text that
  // exists can be compared against a specific destination.
  if (text === null) return drafts.length ? null : { reason: denyReason, code: 'no_check' };
  const covers = (draft) => ownerSinks.shingleJaccardWithSet(draft.set, text) >= ownerSinks.MATCH_JACCARD;
  // A surface only covers when it is one of the three locked names: an unknown (or missed) mapping
  // leaves `ruleSurface` a non-string and therefore covers NOTHING, rather than silently falling back
  // to "any receipt will do".
  const covering = surfaceAware
    ? drafts.filter((draft) => typeof ruleSurface === 'string' && draft.surface === ruleSurface)
    : drafts;
  if (!covering.some(covers)) {
    // `other_surface` = a receipt DID cover this text, but for another destination; `no_check` =
    // nothing in the turn covered it at all. Both deny with this sink's own surface named.
    const elsewhere = surfaceAware && drafts.some(covers);
    return { reason: denyReason, code: elsewhere ? 'other_surface' : 'no_check' };
  }
  if (!sourceGateOn()) return null;
  // The source comparison reads the SAME same-surface receipts: a check of another destination must
  // not be able to block (or clear) this send. `ruleSurface` is a string here — `covering` was
  // non-empty — so the third argument never disables the filter by accident.
  const check = ownerSinkEvidence.newestCoveringCheck(ownerSinkChecksFor(leadId, turnId), text, surfaceAware ? ruleSurface : undefined);
  if (!check) return null;
  if (check.status === 'skipped') return { reason: ownerSinks.SOURCE_SKIPPED_REASON, code: 'source_skipped' };
  const claim = ownerSinks.blockedClaim(text, check.blocking);
  if (claim) return { reason: ownerSinks.sourceBlockedReason(claim), code: 'source_blocked' };
  return null;
}

/** Test-only: drop the gate's in-process turn state so one test cannot leak a start into the next. */
function _resetOwnerSinkGateForTest() {
  ownerSinkReceipts.clear();
  ownerSinkTurnStarts.clear();
}

// A native sub-agent inherits its lead's CTM_SESSION_ID, so its tool calls land on the
// lead's ctm_id. The provider marks each such call with the child-turn identity — the same four
// fields lib/api/permissions.js#isSubagentHookPayload reads (agent_id/agent_type hoisted by
// bin/claude-hook.js:217; parent_session_id/child_session_id answered `child_turn` by
// lib/telemetry-receiver.js:382) — and such a call is worker work, never the lead's.
const SUBAGENT_HOOK_FIELDS = Object.freeze(['agent_id', 'agent_type', 'parent_session_id', 'child_session_id']);

function hookPayloadIsSubagent(payload) {
  const p = payload && typeof payload === 'object' ? payload : {};
  for (const field of SUBAGENT_HOOK_FIELDS) {
    if (String(p[field] == null ? '' : p[field]).trim()) return true;
  }
  return false;
}

// The ONE delegation fact a hook stream can prove: the tool is a delegation tool AND its own response
// carries the launched worker's ctm_session_id. A response field that is absent is not proof, so it
// leaves the worker_sessions fallback (lib/lead-work-tracker.js#snapshot) to answer instead.
function noteDelegationIfLaunched(leadId, payload, toolName) {
  if (!DELEGATION_TOOL_RE.test(toolName)) return;
  const responseText = _toolResponseText(payload);
  if (responseText === null) {
    if (!_delegationResponseFieldLogged) {
      _delegationResponseFieldLogged = true;
      console.warn('[lead-work] a delegation PostToolUse carried no tool_response/tool_result field; relying on the worker_sessions fallback');
    }
    return;
  }
  if (/ctm_session_id/.test(responseText)) leadWorkTracker.noteDelegation(leadId);
}

// The one-off unblock ladder's hook facts, fed from the SAME
// three routes the tracker above reads. `ctm_id` is the CTM session id exactly as observeLeadWork reads
// it, so a fact lands on the session the one-off ledger row names.
//
//   PostToolUse         -> a tool call that RETURNED          (progress evidence)
//   PostToolUseFailure  -> one failed call, digested          (the loop rung groups these)
//   stop + StopFailure  -> the turn ended on a provider error (wait + resume, never an ending)
//
// The digests are sha256 over a STABLE JSON (lib/oneoff/hook-facts.js#digestOf) of the tool input / of
// the error text — never the raw payload — so nothing here can retain command text or file content.
// BEST-EFFORT BY CONTRACT: the store is additive bookkeeping and must never fail the hook it rides.
function _failureText(payload) {
  const source = payload && typeof payload === 'object' ? payload : {};
  for (const field of ['error', 'tool_error', 'tool_response', 'tool_result']) {
    if (source[field] !== undefined && source[field] !== null) return source[field];
  }
  return '';
}

function observeOneOffHookFacts(route, payload) {
  const sessionId = payload && typeof payload.ctm_id === 'string' ? payload.ctm_id : '';
  if (!sessionId) return;
  const store = oneOffHookFacts.facts();
  if (route === 'PostToolUse') {
    store.noteToolReturn(sessionId, Date.now());
    return;
  }
  if (route === 'PostToolUseFailure') {
    store.noteToolFailure(sessionId, {
      tool: String((payload && payload.tool_name) || ''),
      inputDigest: oneOffHookFacts.digestOf(payload ? payload.tool_input : null),
      errorDigest: oneOffHookFacts.digestOf(_failureText(payload)),
      at: Date.now(),
    });
    return;
  }
  if (route === 'stop' && payload && payload.hook_event_name === 'StopFailure') {
    store.noteStopFailure(sessionId, {
      hookEventName: 'StopFailure',
      error: payload.error === undefined ? null : payload.error,
      at: Date.now(),
    });
  }
}

function setUsageLimitService(service) { _usageLimitService = service || null; } // Install the service (server/init/03.js); its `observeHook` owns the routing.

/**
 * The gate readers the land/sync machinery configured for its own automation,
 * read back by the ONE consumer outside this cluster that needs the SAME guards — the one-off reaper's
 * unblock ladder (lib/oneoff/ladder.js). Its nudge is an automated prompt like any other, so it must
 * pass the same idle + owner-hold + draft gates and go out through the same submit path.
 *
 * These are `server/init/13.js`'s `buildProgramParkDeps(S)` object (`{isIdle, ownerHoldOf,
 * stopCompact:{draftOpen, submitPrompt}, …}`); `null` when this process was never configured with it
 * (a bare harness, a test), which makes the ladder refuse to nudge rather than type unguarded.
 */
function programParkDeps() {
  const deps = _deps && _deps.programPark ? _deps.programPark : null;
  return deps && typeof deps === 'object' ? deps : null;
}

function observeLeadWork(route, payload) {
  const leadId = payload && typeof payload.ctm_id === 'string' ? payload.ctm_id : '';
  if (!leadId) return;
  if (route === 'start' && payload.hook_event_name === 'UserPromptSubmit') {
    leadWorkTracker.notePrompt(leadId);
    // The turn's START — the anchor the publish gate fails open on when this CTM
    // process never saw it (a restart mid-turn).
    noteOwnerSinkTurnStart(leadId, ownerSinkTurnIdOf(payload));
    return;
  }
  if (route !== 'PostToolUse') return;
  if (hookPayloadIsSubagent(payload)) return;
  const toolName = String(payload.tool_name || '');
  // A `memda_writing_check` result carries the check's own evidence outcome; read it
  // once, beside the draft the receipt stores below.
  const isCheck = require('../turn-route-ledger').isWritingCheckTool(toolName);
  const checkEvidence = isCheck ? ownerSinkEvidence.checkEvidenceObject(payload) : null;
  // Every PostToolUse of the turn bumps its tool-name counter, on the same stream
  // the counts below read.
  recordTurnRouteToolCall(leadId, payload, {
    // A check call ALWAYS carries its counts: an unreadable result is the closed-vocabulary
    // status 'unknown', never a missing-evidence row that reads as "no check ran".
    evidence: isCheck ? ownerSinkEvidence.checkEvidenceCounts(checkEvidence) : null,
  });
  // A `memda_writing_check` call records its DRAFT as this turn's gate receipt. The
  // wrapper's structured `tool_input` carries no draft, so it is read from the raw forwarded payload
  // (noteWritingCheckReceipt -> rawToolInputOf) — the same seam the Codex feed below uses.
  if (isCheck) noteWritingCheckReceipt(leadId, payload, checkEvidence);
  workerNotices.noteLeadReferencesFromHook(leadId, payload, { toolName, dbModule: (_deps && _deps.dbModule) || null, delegateWorker: (_deps && _deps.delegateWorker) || null }); // Seen ledger; before the EDIT_TOOLS return. The re-arm target is injected (server/init/14.js wires it) so the seen write does not resolve it lazily
  if (leadWorkPolicy.EDIT_TOOLS.includes(toolName)) {
    leadWorkTracker.noteEdit(leadId);
    recordLeadEditPath(leadId, payload);
    // The same edit tool call also advances the turn's repo-edit count.
    recordTurnRouteEditPath(leadId, payload);
    return;
  }
  noteDelegationIfLaunched(leadId, payload, toolName);
}

// ---------------------------------------------------------------------------
// The Codex half of the lead-work rule.
// ---------------------------------------------------------------------------
// Before this, decideLeadWork reached a Claude lead through the PreToolUse approval hook
// (lib/api/permissions.js) and a Codex lead only inside the app-server approval proxy's `canary`
// mode — which is off by default — so a Codex lead got neither the deny nor any count. Codex runs
// native `PreToolUse` hooks and reads their stdout, so `POST /hook/codex/pre-tool-use` is the same
// boundary for Codex, and the counting rides the PostToolUse stream CTM already receives.

// Codex's tool names mapped onto the POLICY's names (lib/lead-work-policy.js:27,41 — the policy
// knows Claude's `Bash`/`Edit` spellings only). Codex's shell exec arrives as `shell`/`local_shell`
// (older and newer builds spell it `bash`/`exec_command`), and its file edit as `apply_patch`.
const CODEX_SHELL_TOOLS = Object.freeze(['shell', 'local_shell', 'bash', 'exec_command', 'command', 'Bash', 'Bash command']);
const CODEX_EDIT_TOOLS = Object.freeze(['apply_patch', 'applyPatch', 'edit_file', 'write_file', 'Edit', 'Write', 'MultiEdit']);

function codexPolicyToolName(toolName) {
  const name = String(toolName || '');
  if (CODEX_SHELL_TOOLS.includes(name)) return 'Bash';
  if (CODEX_EDIT_TOOLS.includes(name)) return 'Edit';
  return '';
}

// The boot mode (server/init/02.js:174-176). In `proxy-canary` the app-server approval proxy answers
// Codex directly and is the ONLY noteEdit caller (lib/codex-approval-proxy-runtime.js:121), so this
// seam answers allow and feeds no counts: exactly one decider, exactly one counter.
function codexApprovalProxyCanary() {
  try { return codexReadinessMode(process.env) === 'proxy-canary'; }
  catch { return false; } // RETHROW is unnecessary: an unreadable flag means "not canary", never "canary"
}

// The CTM session a Codex hook belongs to. `ctm_id` is the CTM_SESSION_ID the agent process
// inherited, and the session map is the one authority for its role (server-state.js#getSession —
// the public accessor, exactly as lib/api/session-asks.js:173 reads it). A test may inject
// `_deps.getSession`/`_deps.findLiveSessionByAnyId` (permissions.js's own seam) instead.
function resolveCodexSession(leadId) {
  const injected = _deps && (_deps.findLiveSessionByAnyId || _deps.getSession);
  if (typeof injected === 'function') {
    try { return injected(leadId) || null; } catch { return null; }
  }
  try { return require('../../server-state').getSession(leadId) || null; }
  catch { return null; } // expected: no session map in a unit context — the rule then fails open
}

// The Codex PROMPT BOUNDARY. No Codex prompt-start signal reaches CTM: the UserPromptSubmit hook
// installed for Codex is the memory bridge, which posts to /api/agent-memory/context, never to a
// /hook/codex route (lib/agent-memory-hook-client.js:53). The one per-prompt edge the tool stream
// DOES carry is Codex's own `turn_id`, so a new turn for a session opens a new prompt
// (notePrompt resets the edit count and the delegation flag). A payload with no turn_id opens none:
// the counters then stand for the session, which is the honest reading of what Codex sends.
const MAX_CODEX_TURNS = 512;
const codexTurnBySession = new Map(); // sessionId -> last observed Codex turn id (LRU-ordered)

function noteCodexTurnBoundary(leadId, turnId) {
  const turn = String(turnId == null ? '' : turnId).trim();
  if (!leadId || !turn || codexTurnBySession.get(leadId) === turn) return;
  codexTurnBySession.delete(leadId);
  codexTurnBySession.set(leadId, turn);
  while (codexTurnBySession.size > MAX_CODEX_TURNS) {
    const oldest = codexTurnBySession.keys().next().value;
    if (oldest === undefined) break;
    codexTurnBySession.delete(oldest);
  }
  leadWorkTracker.notePrompt(leadId);
}

// Test-only: drop the Codex turn map so one test file cannot leak a prompt boundary into the next.
function _resetCodexTurnBoundaryForTest() {
  codexTurnBySession.clear();
}

/** The patch paths a Codex PreToolUse payload names (the hook bin parses them out of the patch text). */
function codexPatchPaths(payload) {
  const paths = payload && Array.isArray(payload.patch_paths) ? payload.patch_paths : [];
  return paths.filter((path) => typeof path === 'string' && path);
}

// One `approval-hook` session diagnostic per deny, shaped like the Claude seam's
// (lib/api/permissions.js:408-413) so bin/lead-work-census.js#readDenies counts it — and WITHOUT the
// command text permissions.js carries (`command`), per the status hook's "command text stays in the
// provider" rule: only reasonCode/route/tool are recorded.
function recordCodexLeadWorkDeny(leadId, toolName, decision, durationMs) {
  if (typeof _deps.recordSessionDiagnostic !== 'function') return;
  try {
    _deps.recordSessionDiagnostic(leadId, 'approval-hook', {
      tool: toolName,
      route: 'deny',
      hookEventName: 'PreToolUse',
      decidedBy: 'policy',
      riskLevel: 'medium',
      reasonCode: decision.reasonCode,
      durationMs,
    });
  } catch { /* expected: a diagnostic failure never fails the hook */ }
}

/** The answer for one Codex PreToolUse payload: `{ decision: 'allow' }` or a deny + reason. */
function codexLeadWorkDecision(payload) {
  if (codexApprovalProxyCanary()) return { decision: 'allow' };
  const leadId = payload && typeof payload.ctm_id === 'string' ? payload.ctm_id : '';
  if (!leadId) return { decision: 'allow' };
  noteCodexTurnBoundary(leadId, payload.turn_id);
  const startedAt = Date.now();
  const session = resolveCodexSession(leadId);
  const sessionRole = hookPayloadIsSubagent(payload) ? 'worker'
    : (session ? (session.agentRole === 'worker' ? 'worker' : 'lead') : 'unknown');
  const snapshot = leadWorkTracker.snapshot(leadId);
  const base = {
    cwd: typeof payload.cwd === 'string' ? payload.cwd : '',
    sessionRole, isProgramLane: isProgramLaneSpawn(leadId), // A program-lane repeat refusal ends with the `memda_program_report` suffix
    ...snapshot, // editsThisPrompt, promptHasDelegation, deniesThisPrompt
  };
  const toolName = String(payload.tool_name || '');
  const policyTool = codexPolicyToolName(toolName);
  let deny = null;
  if (policyTool === 'Bash') {
    deny = leadWorkPolicy.decideLeadWork({ ...base, toolName: 'Bash', command: payload.command });
  } else if (policyTool === 'Edit') {
    // ONE decision per path named in the patch, the same rule the Codex approval proxy applies
    // (lib/codex-approval-proxy-runtime.js:49-53): the patch is refused when ANY named path is
    // non-exempt past the budget. A patch that names no path is not judged (no fabricated deny).
    for (const filePath of codexPatchPaths(payload)) {
      const decision = leadWorkPolicy.decideLeadWork({ ...base, toolName: 'Edit', filePath });
      if (decision.deny) { deny = decision; break; }
    }
  }
  if (deny && deny.deny) {
    leadWorkTracker.noteDeny(leadId, deny.denyKey); // One denial per call
    recordCodexLeadWorkDeny(leadId, toolName, deny, Date.now() - startedAt);
    return { decision: 'deny', reason: deny.reason };
  }
  // The publish gate on the same wire. The verdict is the
  // SAME `ownerSinkVerdict` the Claude seam answers, so the two providers cannot diverge; the
  // payload only has to carry `owner_sink` (bin/codex-lead-work-hook.js computes it locally).
  const sinkVerdict = ownerSinkVerdict(payload);
  if (sinkVerdict) {
    recordTurnRouteToolCall(leadId, payload, { denied: true, isSink: false, denyReason: sinkVerdict.code });
    return { decision: 'deny', reason: sinkVerdict.reason };
  }
  return { decision: 'allow' };
}

// The counts for Codex, fed from the PostToolUse stream that already reaches CTM
// (bin/codex-workspace-hook.js -> /hook/codex/stop). Custom user content never increments the
// tracker: the tool name -> policy-name mapping is a closed set, so `Read`/`Grep` and every other
// provider tool falls through to the delegation check and then to nothing.
function observeCodexLeadWork(route, payload) {
  if (codexApprovalProxyCanary()) return; // the proxy is the only counter in canary mode
  const leadId = payload && typeof payload.ctm_id === 'string' ? payload.ctm_id : '';
  if (!leadId) return;
  if (route === 'UserPromptSubmit') {
    leadWorkTracker.notePrompt(leadId);
    // Codex's UserPromptSubmit (a build that has one) is the same start anchor Claude has.
    noteOwnerSinkTurnStart(leadId, ownerSinkTurnIdOf(payload));
    return;
  }
  if (route !== 'PostToolUse') return;
  if (hookPayloadIsSubagent(payload)) return;
  // bin/codex-workspace-hook.js:26 forwards turn_id too, so the prompt boundary also opens here when
  // a Codex build runs PostToolUse but not PreToolUse (a same-turn call is a no-op).
  noteCodexTurnBoundary(leadId, payload.turn_id);
  // Codex has no prompt-start hook reaching CTM (its UserPromptSubmit is the memory
  // bridge, lib/agent-memory-hook-client.js:53), so the FIRST completion of a turn is the earliest
  // evidence this process can have that the turn exists. Recording the start HERE — never on the
  // PreToolUse — keeps the fail-open property exact: a turn whose start this process did not see
  // (a call before any completion, or a restart mid-turn) is UNKNOWN and allowed.
  noteOwnerSinkTurnStart(leadId, ownerSinkTurnIdOf(payload));
  const toolName = String(payload.tool_name || '');
  // A `memda_writing_check` that COMPLETED on the Codex
  // stream records the SAME turn receipt the Claude seam records — the draft and the check's evidence
  // outcome — so the Codex PreToolUse sink decision below can be satisfied by a check the session
  // really ran. bin/codex-workspace-hook.js forwards the provider's own
  // `{ tool_name, tool_input, tool_response }` JSON on `payload.payload`, which is where both are read.
  // This runs AFTER noteOwnerSinkTurnStart above, so a check that is the turn's first tool call opens
  // the turn (the fail-open anchor) and records its receipt in the same call.
  const isCheck = require('../turn-route-ledger').isWritingCheckTool(toolName);
  if (isCheck) noteWritingCheckReceipt(leadId, payload, ownerSinkEvidence.checkEvidenceObject(payload));
  // A publish that COMPLETED on the Codex stream is the ledger's sink_calls + 1. Only
  // a sink is recorded here — the Codex PostToolUse stream feeds no other turn-route counter (in
  // particular it writes NO ledger row for a check call, unlike the Claude seam above).
  if (isOwnerSinkCall(payload)) recordTurnRouteToolCall(leadId, payload);
  if (codexPolicyToolName(toolName) === 'Edit') { leadWorkTracker.noteEdit(leadId); return; }
  noteDelegationIfLaunched(leadId, payload, toolName);
}

function handleLivez(req, res) {
  void req;
  return _deps.sendLivez(res);
}

function handleReadyz(req, res) {
  void req;
  return _deps.sendReadyz(res);
}

function handleLogs(req, res) {
  if (!requireLocalhost(req, res)) return;
  collectJsonBody(req, 2e6, (payload) => {
    req.body = payload;
    if (!req.body) {
      res.writeHead(400).end('{"error":"bad json"}');
      return;
    }
    // Accounting-enabled receivers acknowledge only after the DB owner commits.
    // Always consume the Promise so a failing optional sink cannot become an
    // unhandled rejection after this request has returned to the server loop.
    const result = _deps.telemetryReceiver.handleLogs(req, res);
    if (result && typeof result.catch === 'function') {
      result.catch(() => {
        if (!res.writableEnded) res.writeHead(503).end('{"error":"usage accounting unavailable"}');
      });
    }
  });
}

// onPayload may return a response body object (default `{}`), or a PROMISE of one.
//
// The memory broker is asynchronous, so a Claude UserPromptSubmit's answer is
// composed off a promise. Every ordinary hook keeps its current synchronous response (the object path
// below is unchanged), and a handler that throws is answered as an empty hook body rather than
// becoming an uncaught exception in the request listener.
function collectHook(req, res, onPayload) {
  if (!requireLocalhost(req, res)) return;
  // The bound is chosen per request from the wrapper's declared hook kind (see HOOK_KIND_* above):
  // a `writing-check` or `owner-sink` request may carry a whole document, everything else keeps the
  // historical 100 KB bound. A body over the CHOSEN limit is still destroyed, exactly as before.
  collectJsonBody(req, hookBodyLimitFor(req), (payload) => {
    const finish = (body) => {
      if (res.writableEnded || res.destroyed) return;
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(body && typeof body === 'object' ? JSON.stringify(body) : '{}');
    };
    let result;
    try {
      result = onPayload(payload || {});
    } catch (error) {
      // REPORT: a handler throw is answered as an empty hook body and logged, never a hung request.
      console.error('[ingress] hook handler failed:', (error && error.message) || error);
      finish(undefined);
      return;
    }
    if (result && typeof result.then === 'function') {
      result.then(finish, (error) => {
        // REPORT: a rejected async handler is the same empty-body answer as a sync throw.
        console.error('[ingress] async hook handler failed:', (error && error.message) || error);
        finish(undefined);
      });
      return;
    }
    finish(result);
  });
}

// `memory_query` and the conversation `memory_context` are private prompt content derived
// by the hook bridge. Both are stripped from the payload every OTHER consumer sees (telemetry,
// lead-work tracker, observers) so they cannot land in a raw audit payload or a diagnostic.
function withoutMemoryQuery(payload) {
  if (!payload || typeof payload !== 'object' || (!('memory_query' in payload) && !('memory_context' in payload))) return payload;
  const { memory_query: _query, memory_context: _context, ...rest } = payload;
  return rest;
}

// The response's lifecycle IS the delivery record (delivery means the host channel was handed
// the bytes — never that the model read or followed them). Exactly one acknowledgement: a response
// that finishes and then closes keeps the delivered verdict.
//
// This is called BEFORE the hook's own send, so a response that is already finished or destroyed was
// torn down while the recall was in flight (the client went away): the notice never reached it, and
// the honest verdict is `failed`. A response object with no observable lifecycle cannot verify any
// hand-off at all, so it is `failed` too — never a fabricated `delivered`. Waiting for an event that
// already happened would strand the receipt as permanently "selected" and leak the listener.
//
// The behaviour itself lives in ONE place,
// lib/agent-memory-delivery-lifecycle.js — the SAME helper the API's own context route uses — so the
// two carriers cannot drift on the fixed stages, the exactly-once settle, the "clear only our own
// listeners" rule or the permanent late-`error` sink. This function is only the wiring.
function registerMemoryDelivery(res, receiptId) {
  const api = _deps && _deps.agentMemoryApi;
  if (!receiptId || !api || typeof api.acknowledgeDelivery !== 'function') return;
  registerMemoryDeliveryLifecycle({
    response: res,
    receiptId,
    acknowledge: (event) => api.acknowledgeDelivery(event),
  });
}

// Append the memory briefing to the SAME notices array the worker notices ride. The broker's
// receipt id is its own (the response's single `finish` records exactly one delivery), and a missing,
// refused, empty or degraded result appends NOTHING — the hook's answer is byte-identical to before.
//
// The attempt observation lives INSIDE the broker, so this ingress path and the
// native direct POST both reach it exactly once — nothing here (and nothing in lib/api/agent-memory.js)
// writes a second attempt record. A client with no server-side carrier (DSH) is refused before any
// request is made, so it is honestly UNOBSERVED and never receives a delivery claim from this path.
function composeMemoryNotice(req, payload, res, body) {
  const api = _deps && _deps.agentMemoryApi;
  if (!api || typeof api.prepareHook !== 'function') return body;
  if (!payload || typeof payload !== 'object' || payload.hook_event_name !== 'UserPromptSubmit') return body;
  if (!payload.memory_query) return body;
  let pending;
  try {
    pending = Promise.resolve(api.prepareHook(req, payload));
  } catch {
    // REPORT: a synchronous prepareHook failure is a missing notice, never a failed hook. Reason code
    // only — this path handles the private recall query, and an error message can echo its content.
    console.error('[ingress] memory prepare failed (reason=memory_prepare_failed)');
    return body;
  }
  return pending.then((result) => {
    if (!result || result.status !== 'ok' || !result.context) return body;
    registerMemoryDelivery(res, result.receipt_id);
    const notices = body && Array.isArray(body.notices) ? body.notices.slice() : [];
    notices.push({ receipt_id: result.receipt_id, text: renderMemoryNotice(result.context) });
    return { ...(body || {}), notices };
  }, () => {
    // REPORT: a rejected prepare is a missing notice; the turn continues with the existing body.
    // Reason code only — never the rejection text (it can carry recalled private content).
    console.error('[ingress] memory prepare rejected (reason=memory_prepare_rejected)');
    return body;
  });
}

// One
// notice per response, carrying the owner's rulings the session has not seen. The seen version moves
// on the response's `finish` — the SAME commit-on-finish discipline the worker notices use, so a
// response that closes or errors first leaves the watermark where it was and the delta comes back.
// A session with no program_members row (or a CTM whose program tables do not exist yet) reads null
// and writes nothing: the hook's answer is byte-identical to the earlier body.
function programRulingNotice(leadId, res) {
  const rulings = rulingsSurface();
  if (!rulings || !leadId) return null;
  let delta = null;
  try {
    delta = rulings.rulingsDelta(leadId);
  } catch {
    // expected: no readable program state for this session — no delta, and the hook is unaffected
    return null;
  }
  if (!delta) return null;
  const text = rulings.renderDelta(delta);
  const release = () => {
    // REPORT: a lost watermark re-sends the same delta on the next hook (idempotent), which is
    // strictly better than failing the response this notice already rode out on. markRulingsSeen is
    // async (the production store is a db-owner promise), so the disposition rides the promise.
    const report = (error) => console.error('[program-rulings] markRulingsSeen failed:', (error && error.message) || error);
    try {
      Promise.resolve(rulings.markRulingsSeen(leadId, delta.toVersion)).catch(report);
    } catch (error) {
      report(error);
    }
  };
  if (res && typeof res.once === 'function') {
    res.once('finish', release); // 'close'/'error' deliberately do NOT advance the watermark
  } else {
    release();
  }
  return { receipt_id: null, text };
}

// ── The RIDE
// carrier's hook half.
//
// Gives a non-urgent producer the `ride` verdict and holds its row 24 h out, so the ordinary
// drain never takes it alone (a hold that runs out is settled `ride_expired`, never delivered).
// The fact rides the receiver's OWN next call instead — and for a Claude session that call IS this
// hook response: bin/claude-hook.js#formatHookOutput joins `notices[].text` into `additionalContext` on
// PostToolUse / UserPromptSubmit / Stop. So the ride rows are appended to the SAME array the worker
// notices and the memory briefing ride; nothing here wakes a session, types into a PTY or starts a turn,
// and the settlement decision stays in lib/program/events.js#takeRideNotices.
//
// Codex needs no twin: it has no hook carrier, and its ride rows already travel through the MCP inbox
// (`takeInbox`, the same per-target claim op) on its next program call.
//
// ONLY the three events the wrapper renders are claimed. Any other hook_event_name produces a response
// the wrapper prints nothing for, and settling a row no reader was ever handed would be a silent loss.
const RIDE_CARRIER_EVENTS = Object.freeze(['PostToolUse', 'UserPromptSubmit', 'Stop']);

// The response's notices plus this session's ride rows, or the response unchanged. SYNCHRONOUS
// whenever there is nothing to append — a CTM with no program store, a session-less hook, or an event
// the wrapper does not render — so the hook answer is byte for byte the one the caller would have got
// before this carrier existed, and no existing caller's timing changes.
function appendRideNotices(payload, body) {
  const carrier = rideCarrier();
  const sessionId = payload && typeof payload.ctm_id === 'string' ? payload.ctm_id : '';
  const event = String((payload && payload.hook_event_name) || '');
  if (!carrier || !sessionId || !RIDE_CARRIER_EVENTS.includes(event)) return body;
  return rideBody(carrier, sessionId, body);
}

// The async half: await the composed body, then the ride rows. A carrier fault is REPORTED and the
// composed body is answered unchanged — the ride notice is the only thing that can be lost here.
async function rideBody(carrier, sessionId, body) {
  const composed = await body;
  let result = null;
  try {
    result = await carrier.rideNoticesFor(sessionId);
  } catch (error) {
    // REPORT: a carrier fault is a missing notice, never a failed hook.
    console.error('[program-ride] carrier failed:', (error && error.message) || error);
    return composed;
  }
  if (!result || !Array.isArray(result.notices) || !result.notices.length) return composed;
  const notices = composed && Array.isArray(composed.notices) ? composed.notices.slice() : [];
  notices.push(...result.notices);
  return { ...(composed || {}), notices };
}

// A lead hears its delegated worker stopped on its next PostToolUse / UserPromptSubmit / Stop hook; a notice counts as delivered only once the response carrying it finished, else it re-queues for the next hook.
function workerNoticeBody(route, payload, res, verdict) {
  const isPrompt = route === 'start' && payload.hook_event_name === 'UserPromptSubmit';
  const isToolUse = route === 'PostToolUse';
  const isStop = route === 'stop';
  const leadId = typeof payload.ctm_id === 'string' ? payload.ctm_id : '';
  if ((!isToolUse && !isPrompt && !isStop) || !leadId) return undefined;
  // The loop guard counts TOOL CALLS, so every PostToolUse advances the epoch even when the
  // lead has no notice waiting.
  if (isToolUse) emWaitStop.noteToolEpoch(leadId, workerNotices.noteLeadToolUse(leadId)); // The same counter re-arms the EM Stop notice's loop guard
  // A Stop that arrived after a newer UserPromptSubmit is stale -- no notices and no nudge.
  if (isStop && verdict && verdict.stale) return undefined;
  const drained = workerNotices.drainNotices(leadId, { now: Date.now(), dbModule: _deps.dbModule || null, delegateWorker: _deps.delegateWorker || null });
  const nudge = isStop
    ? workerNotices.stopNudge(leadId, { backgroundTasks: payload.background_tasks, sessionCrons: payload.session_crons })
    : null;
  // The Stop RECONCILE.
  const stopList = isStop ? emWaitStop.stopNotices(leadId, { dbModule: _deps.dbModule || null, now: Date.now(), drainedNotices: drained.notices, res, recordSessionDiagnostic: _deps.recordSessionDiagnostic }) : []; // The Stop notice LIST — the EM-owed-wait list FIRST, then the worker-unread reconcile's own notice
  // The receiver's per-task quiet notices for this Stop, in the order it rendered them.
  const bgNudges = isStop && verdict && Array.isArray(verdict.backgroundNudges) ? verdict.backgroundNudges : [];
  // The per-prompt cost notice, on a PostToolUse only, appended to the SAME response
  // as the worker notices (it carries no receipt_id: nothing is acknowledged by delivering it).
  const leadWorkNotice = isToolUse ? leadWorkNoticeFor(payload, leadId) : null;
  // A program session's ruling delta is one more notice on the SAME response. It is
  // computed before the emptiness return below, because a member that is behind is a reason to answer
  // the hook even when no worker notice and no nudge is waiting.
  const rulingNotice = programRulingNotice(leadId, res);
  const situationNotice = (isPrompt || isToolUse) ? situation.noticesFor(_deps).noticeFor(leadId, payload.hook_event_name, res) : null; // Ride the prompt/tool-use routes
  if (!drained.notices.length && !nudge && !bgNudges.length && !rulingNotice && !situationNotice && !leadWorkNotice && !stopList.length) return undefined;
  // One session_diagnostics row per nudge, so the census can count leads that were held.
  if (nudge && typeof _deps.recordSessionDiagnostic === 'function') {
    try { _deps.recordSessionDiagnostic(leadId, 'lead-stop-nudge', { workers: nudge.workers, background_running: false }); }
    catch (err) { console.error('[worker-notices] lead-stop-nudge diagnostic failed:', err && err.message); }
  }
  // The same census row for the quiet-background ask, so the census can count it.
  if (bgNudges.length && typeof _deps.recordSessionDiagnostic === 'function') {
    try { _deps.recordSessionDiagnostic(leadId, 'background-quiet-nudge', { ids: bgNudges.map((n) => n.id), count: bgNudges.length }); }
    catch (err) { console.error('[worker-notices] background-quiet-nudge diagnostic failed:', err && err.message); }
  }
  if (drained.notices.length) {
    if (res && typeof res.once === 'function') {
      res.once('finish', () => drained.commit());
      res.once('close', () => drained.abandon()); // after 'finish' this is a no-op
      res.once('error', () => drained.abandon());
    } else drained.commit();
  }
  const notices = drained.notices.map((n) => ({ receipt_id: n.receipt_id, text: n.text }));
  // A nudge is not a receipt-backed notice, so it carries no receipt_id.
  if (nudge) notices.push({ receipt_id: null, text: nudge.text });
  for (const n of bgNudges) notices.push({ receipt_id: null, text: n.text });
  if (rulingNotice) notices.push(rulingNotice);
  if (situationNotice) notices.push(situationNotice);
  if (leadWorkNotice) notices.push(leadWorkNotice);
  if (stopList.length) { notices.unshift(...stopList.filter((n) => n.em_wait)); notices.push(...stopList.filter((n) => !n.em_wait)); } // The EM list at the HEAD, the worker notice where it was
  return { notices };
}

// ── The
// per-prompt lead-work cost notice.
//
// The class arrives as the wrapper's `work_class` enum (it is computed inside bin/claude-hook.js
// from the RAW input, and command text never crosses the hook boundary), so nothing here re-derives a
// class from anything private. The notice is advice: it denies nothing and it is recorded once per
// firing as a `lead-work-notice` diagnostic for the census.
const LEAD_WORK_ROLE_CACHE_MAX = 1024;
// A delegated worker runs under its OWN CTM_SESSION_ID and its tool calls arrive on this same hook
// stream, so a worker session is never a lead. The answer is a property of the id and never changes,
// so it is memoized (bounded, like the tracker's own map) and costs at most one worker_sessions read
// per id.
const _workerSessionIds = new Set();
const _notWorkerSessionIds = new Set();

function isWorkerSessionId(ctmId) {
  if (_workerSessionIds.has(ctmId)) return true;
  if (_notWorkerSessionIds.has(ctmId)) return false;
  const db = _deps && _deps.dbModule;
  let row = null;
  try {
    row = db && typeof db.getWorkerSession === 'function' ? db.getWorkerSession(ctmId) : null;
  } catch {
    /* expected: an unreadable worker row reads as "not a worker" — the notice is advice, and it is
       never a reason to fail the hook */
  }
  const cache = row ? _workerSessionIds : _notWorkerSessionIds;
  cache.add(ctmId);
  while (cache.size > LEAD_WORK_ROLE_CACHE_MAX) {
    const oldest = cache.values().next().value;
    if (oldest === undefined) break;
    cache.delete(oldest);
  }
  return !!row;
}

// The notice for ONE PostToolUse, or null. A lead only: a native sub-agent call (it inherits
// the lead's ctm_id) and a worker session are both worker work. `delegatedThisPrompt` is the tracker's
// own per-prompt delegation fact, so a prompt that already handed a brief to a worker is never told to
// delegate.
function leadWorkNoticeFor(payload, leadId) {
  const workClass = typeof payload.work_class === 'string' ? payload.work_class : '';
  if (!workClass) return null; // no class: not a PostToolUse body this wrapper built
  if (hookPayloadIsSubagent(payload)) return null;
  if (isWorkerSessionId(leadId)) return null;
  let delegatedThisPrompt = false;
  try {
    delegatedThisPrompt = leadWorkTracker.snapshot(leadId).promptHasDelegation === true;
  } catch {
    /* expected: an unreadable delegation fact leaves the count unsuppressed — the notice is advice
       and never a reason to fail the hook */
  }
  let notice = null;
  try {
    notice = workerNotices.noteLeadWork(leadId, { promptId: payload.prompt_id, workClass, delegatedThisPrompt });
  } catch (err) {
    console.error('[lead-work] cost notice failed:', err && err.message);
    return null;
  }
  if (!notice) return null;
  // Exactly ONE `lead-work-notice` row per fired notice, for the census. Counts and classes
  // only — the class is the enum the wrapper sent, and no command text exists on this path at all.
  if (_deps && typeof _deps.recordSessionDiagnostic === 'function') {
    try {
      const snapshot = workerNotices.leadWorkSnapshot(leadId);
      _deps.recordSessionDiagnostic(leadId, 'lead-work-notice', {
        workerCalls: snapshot.workerCalls, classes: snapshot.classes, fired: snapshot.fired,
      });
    } catch (err) {
      console.error('[lead-work] lead-work-notice diagnostic failed:', err && err.message);
    }
  }
  return { receipt_id: null, text: notice.text };
}

function handleClaudeHook(req, res, url) {
  const route = url.pathname.slice('/hook/claude/'.length);
  collectHook(req, res, (payload) => {
    // Every consumer below sees the payload WITHOUT the private recall query; only
    // composeMemoryNotice (below) is allowed to read `memory_query`.
    const observed = withoutMemoryQuery(payload);
    // The Stop verdict says whether this Stop is stale; the notice body needs it.
    const verdict = _deps.telemetryReceiver.hookClaude(route, observed);
    // Feed the lead's native subagent lifecycle from the same hook stream.
    // Best-effort -- a runtime failure never fails the hook (the telemetry receiver above already owns the status/background writes).
    if (typeof _deps.observeNativeSubagentHook === 'function') {
      try { _deps.observeNativeSubagentHook(route, observed); } catch (err) { console.error('[native-subagents] hook observe failed:', err && err.message); }
    }
    // Launch/default cwd is status metadata only. Executed tool observations go through the separate activity adapter and never rewrite resume cwd.
    if (!['PostToolUse', 'PostToolUseFailure', 'CwdChanged'].includes(route)) _deps.observeHookCwd(observed, `claude.${route}`);
    if (typeof _deps.observeWorkspaceActivity === 'function') _deps.observeWorkspaceActivity('claude', route, observed);
    try { observeLeadWork(route, observed); } catch { /* expected: the lead-work tracker is best-effort and never fails the hook */ }
    // One-off hook facts, then (PostToolUse AskUserQuestion / Stop / UserPromptSubmit releases a held question); both best-effort.
    try { observeOneOffHookFacts(route, observed); } catch { /* expected: the one-off hook-fact store is best-effort and never fails the hook */ }
    try { _usageLimitService?.observeHook?.('claude-code', route, observed); } catch { /* expected: the usage-limit hook feed is best-effort and never fails the hook */ }
    try { approvalHook.releaseQuestionParkForHookPayload(observed); } catch { /* expected: the question-park release is best-effort and never fails the hook */ }
    // The same Stop verdict decides whether this was a park at all (the rule that a stale Stop is not one). Detached — the notice body below and the hook's response do not wait.
    if (route === 'stop') { maybeCompactParkedLane(observed, verdict); maybeStopCompact(observed, verdict); }
    let body;
    try { body = workerNoticeBody(route, observed, res, verdict); } catch { body = undefined; /* expected: a notice failure never fails the hook */ }
    // A compact SessionStart carries this session's own artifact ledger back to the model; lib/session-artifacts-notice.js owns the event/source check and the CTM_SESSION_ARTIFACT_CARRY gate.
    if (route === 'start') body = composeSessionArtifactsNotice(observed, body, _deps && _deps.dbModule);
    // The memory briefing is one more notice on the same response. The raw `payload` (with the
    // query) reaches only this call; the response body carries the rendered, delimited context.
    // The program EM's intake line is one more notice on the SAME response, for a
    // `UserPromptSubmit` whose prompt opens with a work skill — the session id is the payload's own
    // `ctm_id`, the prompt is the bounded `prompt_head` the wrapper already sends (never the private
    // recall query, so the line does not depend on `memory_query`).
    // The session's RIDE rows are the last notices on the same response — the info class
    // rides the next call the session was making anyway, and never a wake of its own.
    const composed = promotionNoticeBody(observed, appendRideNotices(observed, composeEmIntakeNotice(
      payload, composeMemoryNotice(req, payload, res, body), { dbModule: _deps && _deps.dbModule },
    )), _deps && _deps.dbModule); // The promotion notice is one more notice on this SAME response (delivered once per event id, to the EM session) — same dbModule, no new wiring.
    // The publish gate answers on the PreToolUse `menu` route — the ONE Claude route the
    // wrapper waits on for a sink (`{ deny: true, reason }` -> `permissionDecision: 'deny'`). Every
    // other route, and every non-sink call, answers exactly what it answered before.
    if (route === 'menu') {
      const sinkVerdict = ownerSinkVerdict(observed);
      if (sinkVerdict) {
        const leadId = typeof observed.ctm_id === 'string' ? observed.ctm_id : '';
        recordTurnRouteToolCall(leadId, observed, { denied: true, isSink: false, denyReason: sinkVerdict.code });
        return { ...(composed || {}), deny: true, reason: sinkVerdict.reason };
      }
    }
    return composed;
  });
}

function handleCodexHook(req, res) {
  collectHook(req, res, (payload) => {
    const route = payload.hook_event_name || 'stop';
    if (route === 'stop') { _deps.telemetryReceiver.hookCodexStop(payload); _deps.observeHookCwd(payload, 'codex.stop'); }
    if (typeof _deps.observeWorkspaceActivity === 'function') _deps.observeWorkspaceActivity('codex', route, payload);
    // The same stream feeds the tracker for a Codex lead (an apply_patch = one self-edit, a proven delegation = the prompt launched a worker). Best-effort, exactly like the Claude feed.
    try { observeCodexLeadWork(route, payload); } catch { /* expected: the lead-work tracker is best-effort and never fails the hook */ }
    try { _usageLimitService?.observeHook?.('codex', route, payload); } catch { /* expected: the usage-limit hook feed is best-effort and never fails the hook */ } // The codex seam (no factFromHook today — the wiring stays honest)
  });
}

// The Codex PreToolUse seam. Loopback-only through collectHook's requireLocalhost, exactly
// like /hook/codex/stop, and answered in the `{ decision }` shape bin/codex-lead-work-hook.js
// renders onto Codex's PreToolUse wire.
function handleCodexPreToolUse(req, res) {
  return collectHook(req, res, (payload) => codexLeadWorkDecision(payload));
}

function handleGeminiHook(req, res, url) {
  const route = url.pathname.slice('/hook/gemini/'.length);
  collectHook(req, res, (payload) => {
    _deps.telemetryReceiver.hookGemini(route, payload);
    _deps.observeHookCwd(payload, `gemini.${route}`);
  });
}

function handleOpencodeHook(req, res, url) {
  const route = url.pathname.slice('/hook/opencode/'.length);
  collectHook(req, res, (payload) => {
    _deps.telemetryReceiver.hookOpencode(route, payload);
    _deps.observeHookCwd(payload, `opencode.${route}`);
  });
}

function handleCursorHook(req, res, url) {
  const route = url.pathname.slice('/hook/cursor/'.length);
  collectHook(req, res, (payload) => {
    _deps.telemetryReceiver.hookCursor(route, payload);
  });
}

function handleUnknownHook(req, res, url) {
  if (url.pathname.startsWith('/hook/claude/')
    || url.pathname === '/hook/codex/stop'
    || url.pathname.startsWith('/hook/gemini/')
    || url.pathname.startsWith('/hook/opencode/')
    || url.pathname.startsWith('/hook/cursor/')) {
    return ROUTE_DECLINED;
  }
  if (!requireLocalhost(req, res)) return undefined;
  res.writeHead(404, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ error: 'unknown hook route' }));
  return undefined;
}

function register() {
  registerApiRoutes('liveness', [
    { phase: 'liveness', method: 'GET', path: '/livez', handler: handleLivez },
    { phase: 'liveness', method: 'GET', path: '/readyz', handler: handleReadyz },
  ]);
  registerApiRoutes('agent-ingest', [
    { phase: 'ingest', method: 'POST', path: '/v1/logs', handler: handleLogs },
    { phase: 'ingest', method: 'POST', path: '/api/otlp/v1/logs', handler: handleLogs },
    { phase: 'ingest', method: 'POST', prefix: '/hook/', handler: handleUnknownHook },
    { phase: 'ingest', method: 'POST', prefix: '/hook/claude/', handler: handleClaudeHook },
    { phase: 'ingest', method: 'POST', path: '/hook/codex/stop', handler: handleCodexHook },
    { phase: 'ingest', method: 'POST', path: '/hook/codex/pre-tool-use', handler: handleCodexPreToolUse },
    { phase: 'ingest', method: 'POST', prefix: '/hook/gemini/', handler: handleGeminiHook },
    { phase: 'ingest', method: 'POST', prefix: '/hook/opencode/', handler: handleOpencodeHook },
    { phase: 'ingest', method: 'POST', prefix: '/hook/cursor/', handler: handleCursorHook },
  ]);
}

module.exports = {
  configure, setUsageLimitService, // Seam, kept on one line: this file sits at its size cap
  observeLeadWork,
  // The one-off unblock ladder's hook-fact feed (exported for its own test) and the gate readers the ladder reuses (the park deps server/init/13.js configured on this cluster).
  observeOneOffHookFacts,
  programParkDeps,
  // The Codex seam. `observeCodexLeadWork` is the PostToolUse counter feed, and
  // `codexLeadWorkDecision` the pure decision the route answers with (exported for the tests).
  observeCodexLeadWork,
  codexLeadWorkDecision,
  _resetCodexTurnBoundaryForTest,
  // The publish gate's pure decision (`ownerSinkVerdict`, exported for its own test)
  // and the in-process turn state's test reset.
  ownerSinkVerdict,
  _resetOwnerSinkGateForTest,
  // The reason a truncated sink is answered with, exported so its own test pins the literal.
  TOO_LONG_SINK_REASON,
  handleLivez,
  handleReadyz,
  handleLogs,
  handleClaudeHook,
  handleCodexHook,
  handleCodexPreToolUse,
  handleGeminiHook,
  handleOpencodeHook,
  handleCursorHook,
  handleUnknownHook,
  // The Stop-hook half of the stop-compact rule, exported for its own test (the decision
  // itself is lib/stop-compact.js's).
  maybeStopCompact,
  register,
};
