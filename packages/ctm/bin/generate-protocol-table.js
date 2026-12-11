#!/usr/bin/env node
'use strict';

// Regenerates the ONE shared
// message-type table from lint/ws-golden.json (client->server union, the
// existing ws-router/legacy-switch parity source of truth) plus a curated
// server->client inventory (extracted from the recon's _wsSend/_sendWsJsonBounded/
// worker-message call sites — see docs pointer in protocol/messages.js header).
//
// Writes:
//   protocol/message-table.json           -- canonical source (also Node-requirable)
//   protocol/messages-table.js            -- generated block replaced in place (the table owner;
//                                            protocol/messages.js requires it and re-exports it)
//   public/js/protocol.js                 -- generated block replaced in place, at FILE TOP LEVEL
//                                            (outside the UMD factory, so the ~1,000 lines do not count
//                                            toward protocolFactory's function-size budget; the factory
//                                            receives the table as parameters -- assertClientBlockOutsideFactory)
//   protocol/ws-schema.json               -- packages/shared/protocol/ws-schema.js's buildWsSchema(table)
//   protocol/ws-schema.md                 -- packages/shared/protocol/ws-schema.js's renderWsSchemaMarkdown
//
// The generated block in both .js files is byte-identical by construction; a
// meta-test (tests/protocol-mirror-drift.test.js) guards against manual drift.
// tests/ws-schema.test.js guards ws-schema.json/.md against drift from the table the
// same way. Re-run this script (in its own isolated commit) whenever a WS type is
// added/removed/reclassified -- do NOT hand-edit the GENERATED block in either .js file,
// and do not hand-edit ws-schema.json/.md (they are pure functions of the table).

const fs = require('fs');
const path = require('path');
const { buildWsSchema, renderWsSchemaMarkdown } = require('@memda/shared/protocol/ws-schema');

const ROOT = path.join(__dirname, '..');
const GOLDEN_PATH = path.join(ROOT, 'lint', 'ws-golden.json');
const TABLE_JSON_PATH = path.join(ROOT, 'protocol', 'message-table.json');
const TABLE_MODULE_PATH = path.join(ROOT, 'protocol', 'messages-table.js');
const CLIENT_MODULE_PATH = path.join(ROOT, 'public', 'js', 'protocol.js');
const WS_SCHEMA_JSON_PATH = path.join(ROOT, 'protocol', 'ws-schema.json');
const WS_SCHEMA_MD_PATH = path.join(ROOT, 'protocol', 'ws-schema.md');
const RETIRED_TYPES = new Set([
  'attach-delta',
  'attach-delta-result',
  'ring-seq-query',
  'ring-seq-result',
]);

const BEGIN_MARK = '/* GENERATED:BEGIN -- run `node bin/generate-protocol-table.js` to regenerate; do not hand-edit */';
const END_MARK = '/* GENERATED:END */';

// Curated server->client inventory. Best-effort extraction from _wsSend /
// _sendWsJsonBounded / worker-message-forward call sites plus a
// few names known from the StateSync/frame code paths that the
// mechanical `type:` scan near a send call missed. This list is NOT claimed
// exhaustive over the recon's ~135 estimate -- an unregistered type still
// gets warn-mode validated at the client decode point (never strict), so
// completeness here is a documentation/lint-quality concern, not a safety one.
const SERVER_TO_CLIENT_TYPES = [
  // frame family -- EXEMPT from env stamping (byte-budget risk, already has its own
  // seq/baseSeq/gridRevision/surface.epoch resync loop).
  { type: 'frame', family: 'frame', envelope: 'exempt' },
  // lib/state-sync/frame-protocol.js:179 emits the v2 authority frame under its own
  // type name; it is the same byte-budgeted hot path as 'frame' and MUST stay exempt
  // (found live: the client warned missing-env on every v2 frame and the server was
  // stamping env onto them, moving the emit-clamp/drop-throttle byte accounting).
  { type: 'frame-v2', family: 'frame', envelope: 'exempt' },
  { type: 'terminal-dirty', family: 'frame', envelope: 'exempt' },
  // Bootstrap's route-ready proof is correlated by id/baseSeq and has no
  // envelope. It must remain byte-identical to the parser's exact wire shape.
  { type: 'terminal-bootstrap-ready', family: 'frame', envelope: 'exempt' },
  { type: 'terminal-route-rebootstrap', family: 'frame', envelope: 'exempt' },

  // StateSync recovery is ordinary control traffic. Frames themselves remain exempt above.
  { type: 'host-dead', family: 'general' },
  { type: 'state-sync-client-rejected', family: 'general' },
  // Registered ahead of the change,
  // which will start sending it -- keeps the registry test green when it lands.
  { type: 'state-sync-client-fault', family: 'general' },
  { type: 'keyframe-nack', family: 'general' },
  { type: 'keyframe-refused', family: 'general' },
  { type: 'keyframe-request-status', family: 'general' },
  { type: 'stream-resync', family: 'general' },
  { type: 'terminal-frame-delivery-degraded', family: 'general' },

  // geometry family -- ownerGeneration/measurementId.
  { type: 'terminal-geometry-claim-ack-v2', family: 'geometry' },
  { type: 'terminal-geometry-fenced', family: 'geometry' },
  { type: 'terminal-geometry-owner-revoked', family: 'geometry' },
  // The wedge verdict ships the server's compared authority
  // truth (ownerGeneration/measurementId/...) keyed by verdictSerial; client acks with
  // authority-verdict-ack (c2s, from the golden).
  { type: 'authority-verdict', family: 'geometry' },

  // general server->client notifications.
  { type: 'analysis-done', family: 'general' },
  { type: 'approval-resolution-result', family: 'general' },
  { type: 'create-accepted', family: 'general' }, // box -> hub -> client, before any slow phase
  { type: 'created', family: 'general' },
  { type: 'cwd-conflict', family: 'general' },
  { type: 'data-changed', family: 'general' },
  { type: 'error', family: 'general' },
  { type: 'heartbeat', family: 'general' },
  { type: 'input-dropped', family: 'general' },
  // The hub pushes the
  // focused relayed session's transport state (open/silent/closed + the held/refused key counts)
  // to every viewing page socket; `_dispatchWebSocketMessage` handles it via
  // window.CTMRelayLinkState (public/js/terminal/relay-link-state.js).
  { type: 'relay-link-state', family: 'general' },
  { type: 'recovered-prompt-revalidate-result', family: 'general' },
  { type: 'renamed', family: 'general' },
  { type: 'request-error', family: 'general' },
  { type: 'resume-blocked', family: 'general' },
  { type: 'resume-retry-noop', family: 'general' },
  { type: 'resume-input-receipt', family: 'general' },
  { type: 'resume-prompt-result', family: 'general' },
  { type: 'resume-state', family: 'general' },
  { type: 'serialize', family: 'general' },
  { type: 'server-ready', family: 'general' },
  { type: 'server-restarting', family: 'general' },
  { type: 'session-interrupt-result', family: 'general' },
  { type: 'session-lifecycle-result', family: 'general' },
  { type: 'session-parked', family: 'general' },
  { type: 'session-restore-deferred', family: 'general' },
  { type: 'session-restore-failed', family: 'general' },
  { type: 'session-restore-started', family: 'general' },
  { type: 'session-waking', family: 'general' },
  { type: 'snapshot', family: 'general' },
  { type: 'submit-prompt-status', family: 'general' },
  { type: 'terminal-image-attach-result', family: 'general' },
  { type: 'terminal-tail', family: 'general' },
  { type: 'toast', family: 'general' },
  { type: 'tui-mode', family: 'general' },
  { type: 'viewer-role', family: 'general' },
  { type: 'memda-cancel-ack', family: 'general' },
  { type: 'memda-error', family: 'general' },
  { type: 'memda-permission-ack', family: 'general' },
  { type: 'warning', family: 'general' },
  { type: 'work-state', family: 'general' },
  { type: 'worker-error', family: 'general' },
  { type: 'write-stall', family: 'general' },

  // The recon's curated inventory above was never
  // claimed exhaustive (see this file's header) -- tests/ws-protocol-completeness.test.js
  // mechanically scans the client's live dispatcher (every `case` in
  // _dispatchWebSocketMessage plus window.CtmWsLiveDispatch's Memda module types) and
  // found 68 more real s2c types the runtime-reset merge (or the original recon)
  // never registered. All confirmed live -- either a direct sender was found, or the
  // client handler is a real (non-stub) function still wired into production UI, or an
  // explicit compat-alias note exists in docs (`worktree-unmerged-warning`). None are
  // reclassified into the frame/geometry families here; that's a separate, deliberate
  // decision left to whoever restores strict validation for them.
  { type: 'agent-linked', family: 'general' },
  { type: 'analysis-progress', family: 'general' },
  { type: 'approval-attention', family: 'general' },
  { type: 'approval-decision', family: 'general' },
  { type: 'approval-refinement-warning', family: 'general' },
  { type: 'approver-state', family: 'general' },
  { type: 'assistant', family: 'general' },
  { type: 'auto-approval', family: 'general' },
  { type: 'client-update-available', family: 'general' },
  { type: 'conversation-content-generation', family: 'general' },
  { type: 'conversation-updated', family: 'general' },
  { type: 'exit', family: 'general' },
  { type: 'files-changed', family: 'general' },
  { type: 'hello', family: 'general' },
  { type: 'delegate-pref-changed', family: 'general' },
  { type: 'lead-model-request', family: 'general' },
  { type: 'lifecycle-pressure', family: 'general' },
  { type: 'model-alert', family: 'general' },
  { type: 'model-change-result', family: 'general' },
  { type: 'output', family: 'general' },
  { type: 'queue-state', family: 'general' },
  { type: 'recovered-prompt-rescue', family: 'general' },
  { type: 'restarting', family: 'general' },
  { type: 'resume-input-ready', family: 'general' },
  { type: 'review-projects-updated', family: 'general' },
  // lib/api/misc-ops.js sends one
  // live screen probe to the open page; public/index.html dispatches it to CTMScreenTruth.
  { type: 'screen-probe-request', family: 'general' },
  { type: 'screenshot-captured', family: 'general' },
  // A hotkey capture that
  // fails to save is broadcast so the focused window can show an error toast (previously the
  // failure was silent — the PNG was orphaned and the user saw nothing).
  { type: 'screenshot-failed', family: 'general' },
  { type: 'session-activity', family: 'general' },
  { type: 'session-badge', family: 'general' },
  { type: 'session-image-refs-updated', family: 'general' },
  { type: 'session-parking', family: 'general' },
  { type: 'session-resumed', family: 'general' },
  { type: 'session-status', family: 'general' },
  { type: 'session-wake-blocked', family: 'general' },
  { type: 'session-wake-ready', family: 'general' },
  { type: 'session.needsSetup', family: 'general' },
  { type: 'session.sessionToken', family: 'general' },
  { type: 'session.status', family: 'general' },
  { type: 'sessions', family: 'general' },
  // The session-list delta the
  // fan-out sends to a socket that declared the `sessions-delta` capability. `family: 'general'`
  // keeps the additive contract (required `['type']`, unknown payload keys preserved), which is what
  // a consumer needs: the delta's own keys (baseSeq/upsert/remove/order/listSeq) ride along and are
  // validated by the delta module, not by the schema.
  { type: 'sessions-delta', family: 'general' },
  // The contentless poke a `sessions-poke` socket gets instead of the catalog.
  { type: 'sessions-changed', family: 'general' },
  { type: 'stream-event', family: 'general' },
  { type: 'stream-init', family: 'general' },
  { type: 'stream-status', family: 'general' },
  { type: 'summary', family: 'general' },
  // The versioned draft publication is the first type with more than presence-only
  // semantics. Declaring the `draft` family here is what makes packages/shared/protocol/ws-schema.js attach
  // the PROVEN canonical field contract (state-version/identity bounds, the exact eight server
  // states, path/token mode, observed-ordinal/label bounds, the documented legacy-record absence
  // path for stateVersion, and the optional nested hint whose version/attempt must match its
  // enclosing snapshot) to the generated schema. Every other type keeps the generic additive
  // contract: `family: 'general'` -> requiredFields `['type']`, unknown payload keys preserved.
  { type: 'terminal-image-draft-state', family: 'draft' },
  { type: 'terminal-protocol-incompatible', family: 'general' },
  { type: 'terminal.capture', family: 'general' },
  { type: 'tool_result', family: 'general' },
  { type: 'transport-origin-rotated', family: 'general' },
  { type: 'ui-prefs-changed', family: 'general' },
  { type: 'update-available', family: 'general' },
  { type: 'user', family: 'general' },
  { type: 'waiting-for-input', family: 'general' },
  { type: 'wake-manifest', family: 'general' },
  { type: 'memda-history', family: 'general' },
  { type: 'memda-history-reproject-result', family: 'general' },
  { type: 'memda-model', family: 'general' },
  { type: 'memda-progress', family: 'general' },
  { type: 'memda-repair-cleared', family: 'general' },
  { type: 'memda-repair-needed', family: 'general' },
  { type: 'memda-response', family: 'general' },
  { type: 'memda-resume-context-downgraded', family: 'general' },
  { type: 'memda-transcript-append', family: 'general' },
  { type: 'memda-turn-terminal', family: 'general' },
  { type: 'memda-user', family: 'general' },
  { type: 'worktree-active-sync', family: 'general' },
  { type: 'worktree-finish-gate', family: 'general' },
  // The original scan's TYPE_LITERAL_RE excluded hyphens,
  // so it silently missed every kebab-case sent type -- these three surfaced only once that
  // bug in tests/ws-protocol-completeness.test.js was fixed. All three are real
  // broadcastToSession/_sendWsJsonBounded sends with no _dispatchWebSocketMessage `case`, so
  // they currently fall through the client switch (golden's documented
  // unknownBehavior:'fallthrough') rather than a stub -- a real gap, but a dispatch-wiring
  // gap, not a registration gap; registering them here only says "this is a legitimate
  // wire type," which is true regardless of whether the client acts on it yet.
  { type: 'resume-input-echo', family: 'general' },
  { type: 'stream-error', family: 'general' },
  // Compatibility alias for an older server's event name (a retired worktree-lifecycle plan). A
  // current server no longer sends this, but the client keeps the listener for a mixed-version
  // rollout,
  // so it is still a real, receivable wire type.
  { type: 'worktree-unmerged-warning', family: 'general' },
];

// Bootstrap is intentionally a compact, exact-shape protocol rather than an env-stamped
// control message. These entries are explicit because the c2s golden predates this protocol.
const BOOTSTRAP_PROTOCOL_TYPES = [
  { type: 'session-inventory', direction: 'c2s', family: 'frame', envelope: 'exempt' },
  { type: 'terminal-bootstrap', direction: 'c2s', family: 'frame', envelope: 'exempt' },
  { type: 'terminal-bootstrap-ack', direction: 'c2s', family: 'frame', envelope: 'exempt' },
  { type: 'terminal-bootstrap-flush-complete', direction: 's2c', family: 'frame', envelope: 'exempt' },
  { type: 'terminal-bootstrap-result', direction: 's2c', family: 'frame', envelope: 'exempt' },
  { type: 'terminal-bootstrap-failed', direction: 's2c', family: 'frame', envelope: 'exempt' },
];

function classifyClientToServer(type) {
  if (/geometry/.test(type)) return 'geometry';
  return 'general';
}

function buildTable() {
  const golden = JSON.parse(fs.readFileSync(GOLDEN_PATH, 'utf8'));
  const c2sTypes = Array.from(new Set(golden.union || []))
    .filter(type => !RETIRED_TYPES.has(type))
    .sort();
  const types = {};
  for (const type of c2sTypes) {
    types[type] = {
      direction: 'c2s',
      family: classifyClientToServer(type),
      envelope: 'required',
    };
  }
  for (const entry of SERVER_TO_CLIENT_TYPES) {
    types[entry.type] = {
      direction: 's2c',
      family: entry.family || 'general',
      envelope: entry.envelope || 'required',
    };
  }
  for (const entry of BOOTSTRAP_PROTOCOL_TYPES) {
    types[entry.type] = {
      direction: entry.direction,
      family: entry.family,
      envelope: entry.envelope,
    };
  }
  return { version: 1, generatedFrom: 'lint/ws-golden.json + curated s2c inventory', types };
}

function renderGeneratedBlock(table) {
  // Sort only the top-level type keys (a JSON.stringify replacer array would
  // also allowlist-filter each entry's OWN keys, dropping direction/family/
  // envelope) -- rebuild a plain object in sorted key order instead.
  const sortedTypes = {};
  for (const key of Object.keys(table.types).sort()) sortedTypes[key] = table.types[key];
  const lines = [];
  lines.push(BEGIN_MARK);
  lines.push(`const MESSAGE_TABLE = ${JSON.stringify(sortedTypes, null, 2)};`);
  lines.push(`const MESSAGE_TABLE_VERSION = ${table.version};`);
  lines.push(END_MARK);
  return lines.join('\n');
}

function spliceGeneratedBlock(filePath, block) {
  const src = fs.readFileSync(filePath, 'utf8');
  const beginIdx = src.indexOf(BEGIN_MARK);
  const endIdx = src.indexOf(END_MARK);
  if (beginIdx === -1 || endIdx === -1) {
    throw new Error(`${filePath}: missing GENERATED markers`);
  }
  const before = src.slice(0, beginIdx);
  const after = src.slice(endIdx + END_MARK.length);
  fs.writeFileSync(filePath, `${before}${block}${after}`);
}

// The client block must sit OUTSIDE function protocolFactory. The function-size ratchet
// (docs/contributing/function-size.md) counts a function's own lines, and a ~1,000-line table
// declared inside the factory pushes it past its ceiling -- the factory takes the table as
// parameters instead, mirroring protocol/messages-table.js. This guard keeps a future edit to the
// client file's wrapper from silently moving the block back inside the factory (which would pass
// every other test and only surface at the next oss sync as a function-size failure).
function assertClientBlockOutsideFactory() {
  const src = fs.readFileSync(CLIENT_MODULE_PATH, 'utf8');
  const beginIdx = src.indexOf(BEGIN_MARK);
  const factoryIdx = src.indexOf('function protocolFactory(');
  if (beginIdx === -1) throw new Error(`${CLIENT_MODULE_PATH}: missing GENERATED:BEGIN marker`);
  if (factoryIdx === -1) throw new Error(`${CLIENT_MODULE_PATH}: missing \`function protocolFactory(\``);
  if (beginIdx > factoryIdx) {
    throw new Error(
      `${CLIENT_MODULE_PATH}: the GENERATED block must sit ABOVE function protocolFactory `
      + "(function-size ratchet: the table must not count toward the factory's own lines)",
    );
  }
}

function main() {
  const table = buildTable();
  fs.writeFileSync(TABLE_JSON_PATH, `${JSON.stringify(table, null, 2)}\n`);
  const block = renderGeneratedBlock(table);
  spliceGeneratedBlock(TABLE_MODULE_PATH, block);
  spliceGeneratedBlock(CLIENT_MODULE_PATH, block);
  assertClientBlockOutsideFactory();
  const schema = buildWsSchema(table);
  fs.writeFileSync(WS_SCHEMA_JSON_PATH, `${JSON.stringify(schema, null, 2)}\n`);
  fs.writeFileSync(WS_SCHEMA_MD_PATH, renderWsSchemaMarkdown(schema));
  const c2s = Object.values(table.types).filter((t) => t.direction === 'c2s').length;
  const s2c = Object.values(table.types).filter((t) => t.direction === 's2c').length;
  console.log(`[generate-protocol-table] wrote ${Object.keys(table.types).length} types (${c2s} c2s, ${s2c} s2c) to protocol/message-table.json, protocol/messages-table.js, public/js/protocol.js, protocol/ws-schema.json, protocol/ws-schema.md`);
}

main();
