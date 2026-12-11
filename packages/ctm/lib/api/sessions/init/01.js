'use strict';
const S = require('../state');
const functions1 = require('../parts/01-functions');
const functions2 = require('../parts/02-functions');



// Second
// group extracted from handleApi's monolithic if/else chain into the
// lib/api-router.js registry (see lib/api/models.js's header for the
// dispatch-only precedent this mostly follows). Owns the /api/sessions/*,
// /api/session/*, /api/recent-sessions, /api/smart-routing/* and /api/best-of/*
// cluster's dispatch wiring -- the handler bodies
// (apiRecentSessions, apiSessionSearch, etc.) remain top-level functions in
// server.js and are injected via configure().
//
// Two routes carry their FULL body here instead of dispatching to a
// server.js function, because the legacy chain never extracted one:
//   - /api/sessions/integrity, /api/sessions/integrity/fix,
//     /api/sessions/relink-audit: each was a bare _runReadPoolOp/
//     runSessionIntegrityOnDbOwner promise chain inline in the chain, moved
//     here verbatim (same pattern lib/api/diagnostics.js's
//     apiDiagnosticsRestarts uses for a body with no server.js dependency
//     worth threading through -- these DO reach server.js internals, so they
//     take deps, but the promise-chain shape itself had no name to keep).
//   - /api/sessions/repoint: a ~60-line POST body (path/logical-id
//     resolution + startup-task repoint + session mutation) that was never
//     given a top-level function name in server.js either; moved verbatim.
//     Uses getSession() (server-state.js), never raw sessions.get(), to
//     satisfy the session-access ratchet (lint/session-access.config.json,
//     maxNewFileOccurrences: 0 for new files).
//
// NOT moved in this group (left in handleApi for a later pass): the
// session-stream cluster (/api/stream/status, /api/sessions/:id/stream,
// /api/sessions/:id/diagnostics, /api/sessions/:id/summary) and
// /api/debug/clients -- each has more server.js-internal state (SessionStream,
// wss.clients) than the dispatch-only seam buys back cleanly in one pass.
//
// A later group:
// three more session-scoped routes join this file -- /api/sessions/:id/interrupt,
// /api/sessions/:id/workflow-(match|route|outcome), and
// /api/sessions/:id/submit-prompt. None of the three had a top-level
// function name in server.js (each was a bare inline body keyed off a
// `url.pathname.match(...)` the legacy chain's own scanner never counted --
// the regex literals use `[^/]` inside a character class, which the static
// route-golden scanner in tools/generate-route-golden.js can't parse as a
// single regex literal, so they never showed up in lint/route-golden.json's
// chain at all), so all three move here VERBATIM. Each uses getSession()
// (server-state.js), never raw sessions.get(), same ratchet as
// handleSessionsRepoint above.

{ const __split_t = require('../../../api-router'); S.registerApiRoutes = __split_t.registerApiRoutes; }
// The mirror-session lifecycle seam. Required here rather than
// injected so the route table needs no server.js plumbing beyond the deps it already has; the
// module resolves its own dependencies lazily and is inert until a machine is registered.
S.remoteMachineCatalog = require('../../../remote-machine-catalog');
S.remoteSessionForward = require('../../../remote-session-forward'); // Box-owned terminal-history reads forwarded to the owning machine.
// The mirror dial
// this hub makes for a BOX-owned session must be row-PINNED. A box's row advertises a self-signed LAN
// https url (`lanTls`), which the plain global fetch can never dial (DEPTH_ZERO_SELF_SIGNED_CERT).
// The process singleton (lib/peer-row-fetch.js) is installed as the forwarder's production transport;
// a caller/test `deps.fetchImpl` still wins (lib/remote-session-forward.js's own order). This file's
// split `S` is its own object, so `S.peerRowFetch` is read here rather than off server state.
S.peerRowFetch = require('../../../peer-row-fetch').peerRowFetch;
S.remoteSessionForward.configure({ fetchImpl: (url, init) => S.peerRowFetch(url, init) });
S.workerAdmission = require('../../../worker-admission');
S.workerObservability = require('../../../session-create/worker-observability');
{ const __split_t = require('../../../session-create/worker-wait-watcher'); S.createWaitWatcherReadTail = __split_t.createWaitWatcherReadTail; S.WATCH_MODES = __split_t.WATCH_MODES; }
// Caller door: the runtime bearer the four caller-context routes require even on
// loopback. resolveRuntimeGoalToken reads CTM_TOKEN -> MEMDA_CTM_TOKEN -> CTM_API_TOKEN
// (server.js boot sets MEMDA_CTM_TOKEN to the runtime token); equalToken is the existing
// constant-time compare -- an EMPTY token never authenticates (equalToken('','') is false).
{ const __split_t = require('../../../runtime-goal-api'); S.resolveRuntimeGoalToken = __split_t.resolveRuntimeGoalToken; S.equalToken = __split_t.equalToken; }
{ const __split_t = require('../../../worker-failure-classify'); S.NEXT_STEPS = __split_t.NEXT_STEPS; S.waitNextStep = __split_t.waitNextStep; }
// The lead's wake mode ('hook' = the worker-watch hook wakes it, so it
// ends its turn after delegating), the harness read both it and the Codex cap use, and the carry-over.
{ const __split_t = require('../../../session-create/lead-wake'); S.leadHarnessType = __split_t.leadHarnessType; S.capWaitMsForLead = __split_t.capWaitMsForLead; S.leadWakeMode = __split_t.leadWakeMode; S.waitWakeMode = __split_t.waitWakeMode; S.codexWaitCarryOver = __split_t.codexWaitCarryOver; S.leadNextStep = __split_t.leadNextStep; S.callerLeadWake = __split_t.callerLeadWake; }
{ const __split_t = require('../../native-subagent-review'); S.serveNativeSubagentReview = __split_t.serveNativeSubagentReview; S.resolveWorkerTranscriptTarget = __split_t.resolveWorkerTranscriptTarget; }
{ const __split_t = require('../../../agent-capabilities'); S.normalizeAgentType = __split_t.normalizeAgentType; }
{ const __split_t = require('../../../program/membership'); S.programRouteReasonRefusal = __split_t.programRouteReasonRefusal; } // In a program, explicit model/route needs route_reason
// The override-basis gate,
// wired beside the program rule above — the two refusals sit in that order in handleDelegateSession.
// The gate's owner-words reader rides the deps bag (`configure({ ownerEvidence })`, the same DI shape
// lib/program/watch.js takes at lib/program/events-wiring.js:726) and is NOT required from here: the
// reader lives in lib/api/session-asks.js, whose graph reaches the program/landing chain, and the
// sessions API loads this file — a require either place newly hub-ifies tools/test-broker-context.js
// (tools/test-reach-lint.js: hubFilesOver25Pct 94 > 93; 91 with the edge cut).
{ const __split_t = require('../../../session-create/delegate-override-basis'); S.delegateOverrideBasis = __split_t.delegateOverrideBasis; }

S._deps = null;

// The launch
// CLASSES that install a native-subagent override in a RUNNING lead process (Codex role files and
// Claude's SUBAGENT_MODEL[_FORCE] env, both written by lib/session-create/subagent-pick.js's
// planSubagentLaunch). 'none'/'unservable' pin nothing; ACTIVE_SUBAGENT_LAUNCH_KINDS are only held
// by sessions the launcher actually launched with them, which is why a non-empty projection is
// "known": it is what the process is FORCING, never what today's saved preference now says.
S.ACTIVE_SUBAGENT_LAUNCH_KINDS = new Set(['native', 'routed', 'inherit']);

// GET /api/sessions/:id/worker-status. ?include_report=1 appends report_text (the report file's
// contents, capped at 64 KB) when the report is present -- memda_worker_status needs the
// text itself, not just report_present, so a lead agent can read a finished worker's report
// through the MCP tool without a second round-trip.
// The cap has ONE definition,
// in worker-observability, shared with the status reader that counts citations from the same text.
{ const __split_t = S.workerObservability; S.WORKER_REPORT_TEXT_CAP_BYTES = __split_t.WORKER_REPORT_TEXT_CAP_BYTES; S.isTerminalWorkerRow = __split_t.isTerminalWorkerRow; }

// Lifecycle: the terminal statuses the retain-then-hide clock applies to.
//
// The ACK grace is scoped to failed/exited only -- a status read of a `report_ready`
// worker must never shorten its retention. Consuming the report (the include_report=1
// read below) remains the only fast path for report_ready; a bare status read of it just
// falls through to the retainMs fallback, same as an unread worker would.
S._WORKER_ACK_STATUSES = new Set(['exited', 'failed']);

S._WORKER_TERMINAL_STATUSES = new Set(['report_ready', 'failed', 'exited']);



// The caller's harness read, the Codex
// wait cap and the wake-mode decision all live in lib/session-create/lead-wake.js -- the
// harness read has ONE definition there, shared with `leadWakeMode`. This file supplies its own
// injected dep bag, so every existing call site keeps its exact behaviour.
S.capWaitMs = (waitMs, id) => S.capWaitMsForLead(waitMs, id, S._deps);

S.__module.exports = { configure: functions1.configure, register: functions2.register };