'use strict';

// The NON-OUTPUT WebSocket storm.
//
// Consumed by two places:
//   1. tests/rendering/scenarios/hidden-render-storm.spec.js replays it through the page's real
//      receive path (`_ctmState.ws.onmessage`) while a hold-queue stub rAF is installed, to prove a
//      hidden tab cannot accumulate unbounded animation-frame callbacks from the tab bar.
//   2. bin/hidden-storm-coverage-lint.js slices the real dispatch switch out of the dashboard
//      client source and asserts every `case` label is EITHER a type produced here OR a key of
//      EXEMPT — no dispatcher case may be silently unaudited. (It was a test once; it is a lint
//      now.)
//
// Scope: the traffic that can drive tab / status / sidebar chrome. Payloads are built from the
// handler each type actually reaches (read the `case` body in `_createWebSocketMessageDispatcher`
// and the handler it calls), so a replayed message exercises real work instead of throwing on the
// first missing field — a malformed payload that dies immediately would prove nothing.
//
// EXEMPT is the other bucket: terminal data planes, handshake/transport, boot/destructive frames,
// and anything that needs live server state to be meaningful. Every entry carries its one-line
// reason. The coverage meta-test also fails on a STALE EXEMPT key (a type the dispatcher no longer
// has), so this list cannot rot.

const STORM_MIN_MESSAGES = 500;

// Fixed clock base: the storm array is byte-identical run to run, so a failure is reproducible.
const STORM_NOW = 1_760_000_000_000;

// One plausible row of a `{type:'sessions'}` inventory payload. The client's onSessionsList() reads
// the row's own top level (id/label/branch/cwd/liveStatus/...) and installs `{...row}` as `meta`,
// so these are the fields the render path actually touches.
function sessionRow(id, label, at) {
  return {
    id,
    label,
    branch: '',
    cmd: '/bin/zsh',
    cwd: '/tmp/hidden-render-storm',
    type: 'shell',
    createdAt: at,
    lastActivity: at,
    lastPtyActivity: at,
    liveStatus: 'idle',
    liveStatusAt: at,
  };
}

// One message per dispatcher-worthy type, in dispatcher order. `index` is the position in the storm
// (used only to vary payloads deterministically).
function stormHead(id, ids, index) {
  const at = STORM_NOW + index;
  return [
    // The full session inventory. Rows are the storm's own ids, so the replay is self-consistent:
    // a real list naming sessions the client already has disposes nothing.
    {
      type: 'sessions',
      restoring: false,
      sessions: ids.map(sid => sessionRow(sid, `storm ${sid}`, at)),
    },
    { type: 'session-parking', id },
    { type: 'session-parked', id, idleMin: 5, reason: 'idle' },
    { type: 'session-waking', id, queued: true, position: 1 },
    { type: 'session-wake-ready', id, phase: 'restored', source: 'adopted' },
    { type: 'session-wake-blocked', id },
    {
      type: 'resume-state',
      id,
      resume: { generation: 1, phase: 'ready', inputReady: true },
    },
    {
      type: 'queue-state',
      sessionId: id,
      mode: 'manual',
      status: 'running',
      revision: index + 1,
      currentIndex: 0,
      idleTimeoutMs: 0,
      items: [],
    },
    {
      type: 'session-status',
      sessionId: id,
      phase: index % 2 === 0 ? 'running' : 'idle',
      activeFlags: index % 2 === 0 ? ['working'] : [],
      changedAt: at,
    },
    { type: 'auto-approval', sessionId: id, label: 'Bash(ls)', response: 'allow' },
    {
      type: 'approval-decision',
      sessionId: id,
      decision: 'approved',
      label: 'Bash(ls)',
      riskLevel: 'low',
      fingerprint: `fp-${index}`,
    },
    {
      type: 'approval-attention',
      id,
      seq: index + 1,
      state: { requestId: `req-${index}`, kind: 'permission' },
    },
    { type: 'approval-refinement-warning', sessionId: id, warning: 'refinement', at },
    { type: 'approver-state', sessionId: id, state: index % 2 === 0 ? 'watching' : 'reviewing' },
    { type: 'data-changed', resource: 'sessions', id },
    { type: 'waiting-for-input', id, reason: 'input', label: `storm ${id}`, timestamp: at },
    {
      type: 'session-activity',
      serverNow: at,
      sessions: [{
        id,
        ts: at,
        status: index % 2 === 0 ? 'running' : 'idle',
        waitingForInput: false,
      }],
    },
    { type: 'session.status', id, working: index % 2 === 0, source: 'hook', timestamp: at },
    { type: 'session-badge', id, badge: index % 2 === 0 ? '' : 'viewer-frozen' },
    {
      type: 'agent-linked',
      ctmSessionId: id,
      agentSessionId: `agent-${id}-${index}`,
      agentType: 'claude',
      model_id: 'claude-sonnet-4-5',
      model_provider: 'anthropic',
    },
    { type: 'files-changed', project: '/tmp/hidden-render-storm', fileCount: 3, untracked: 1, files: [] },
    // The hub's relay link-state frame, rendered by the composer's banner
    // (public/js/terminal/relay-link-state.js `handleMessage`). A hidden tab holding a silent relayed
    // session is exactly what the storm models. `machine` is a synthetic id, and the payload carries
    // counts and a state name — never a typed character: the banner is a count and a sentence, with
    // no predictive echo of any kind.
    {
      type: 'relay-link-state',
      machine: `relay-machine-${index}`,
      state: index % 2 === 0 ? 'silent' : 'open',
      silentForMs: index % 2 === 0 ? 4200 : 0,
      heldKeys: index % 2 === 0 ? 2 : 0,
      refusedKeys: index % 2 === 0 ? 0 : 1,
      refusedReason: index % 2 === 0 ? '' : 'relay_replay_overflow',
      // The same frame's held/refused TEXT. Synthetic ids and two short keys — the render path
      // reads `keys[].data`, so the storm must exercise a non-empty block exactly like the live
      // frame does.
      held: index % 2 === 0
        ? { sessionId: `storm-${id}`, keys: [{ seq: 1, data: 'a' }, { seq: 2, data: '\r' }], total: 2, truncated: false }
        : null,
      refused: index % 2 === 0
        ? null
        : { sessionId: `storm-${id}`, keys: [{ seq: 3, data: 'x' }], total: 1, truncated: false },
    },
    { type: 'toast', message: 'hidden storm', level: 'info' },
  ];
}

// The fill: repeated render drivers (the 500-message storm's volume). Every entry here is a type
// already present in stormHead; the fill exists so the storm is long enough to accumulate a backlog,
// not to add coverage.
const stormFill = [
  (id, index) => ({ type: 'session-activity', serverNow: STORM_NOW + index, sessions: [{ id, ts: STORM_NOW + index, status: 'running' }] }),
  (id, index) => ({ type: 'session.status', id, working: true, source: 'hook', timestamp: STORM_NOW + index }),
  (id, index) => ({ type: 'session-badge', id, badge: index % 2 === 0 ? '' : 'viewer-frozen' }),
  (id, index) => ({ type: 'session-status', sessionId: id, phase: 'running', activeFlags: ['working'], changedAt: STORM_NOW + index }),
  (id, index) => ({ type: 'session-waking', id, queued: false, position: 0 }),
  (id, index) => ({ type: 'session-wake-ready', id, phase: 'restored', source: 'adopted' }),
  (id, index) => ({ type: 'data-changed', resource: 'sessions', id }),
  (id, index) => ({ type: 'queue-state', sessionId: id, mode: 'manual', status: 'running', revision: index + 1, currentIndex: 0, items: [] }),
  (id, index) => ({ type: 'approver-state', sessionId: id, state: 'watching' }),
  (id, index) => ({ type: 'approval-refinement-warning', sessionId: id, warning: 'refinement', at: STORM_NOW + index }),
  (id, index) => ({ type: 'session-parking', id }),
  (id, index) => ({ type: 'session-parked', id, idleMin: 5, reason: 'idle' }),
  (id, index) => ({ type: 'resume-state', id, resume: { generation: 1, phase: 'ready', inputReady: true } }),
  (id, index) => ({ type: 'toast', message: `hidden storm ${index}`, level: 'info' }),
];

/**
 * Build the storm. Deterministic: the same ids always produce the same array.
 * @param {string[]} sessionIds ids the storm's messages address (cycled over).
 * @returns {object[]} >= 500 well-formed non-output WS messages.
 */
function buildStorm(sessionIds) {
  const ids = Array.isArray(sessionIds) && sessionIds.length
    ? sessionIds.map(String)
    : ['s1'];
  const messages = [];
  const idFor = index => ids[index % ids.length];

  // One head per id: every seeded session is addressed by every type (25 messages per id), and the
  // array is already >= 500 long for the 75-session storm. The fill then covers the small-id callers
  // (the coverage meta-test runs buildStorm(['s1','s2'])).
  for (let i = 0; i < ids.length; i += 1) {
    messages.push(...stormHead(ids[i], ids, messages.length));
  }
  let fillIndex = 0;
  while (messages.length < STORM_MIN_MESSAGES) {
    const index = messages.length;
    messages.push(stormFill[fillIndex % stormFill.length](idFor(index), index));
    fillIndex += 1;
  }
  return messages;
}

/**
 * Every dispatcher case deliberately NOT replayed, with the reason. Keys must match a real
 * `case '<type>'` label of the dispatch switch in `_createWebSocketMessageDispatcher`
 * (public/index.html) — the coverage meta-test fails on a stale key or an empty reason.
 */
const EXEMPT = Object.freeze({
  // --- handshake / transport / boot orchestration ---
  hello: 'handshake: drives the terminal-handshake FSM and the readiness beacons, not a render',
  heartbeat: 'transport keepalive: no render path',
  'remote-submission-status': 'delivery-confirm fan-out: prompt-outbox-confirm.js settles a sent outbox row from it, no render path of its own; covered by tests-integration/prompt-outbox-confirm-relay.test.js',
  'server-ready': 'boot orchestration: resolves the restore manifest and activates a tab — the test owns that',
  'server-restarting': 'destructive: flips the transport FSM and expects the socket to close',
  'client-update-available': 'update banner: page-level reload affordance, not a chrome render',
  'host-dead': 'restart banner fact: setHostDeadFacts writes the app shell banner, not a tab render',
  'update-available': 'update banner: showUpdateBanner writes the app shell, not a tab render',
  'viewer-role': 'transport role assignment: owns terminal input/geometry ownership',
  'transport-origin-rotated': 'transport: rewrites the socket origin, needs a live reconnect',
  'state-sync-client-rejected': 'state-sync transport: rolls back a real subscription and re-bootstraps',
  'authority-verdict': 'authority arbitration: only meaningful inside a live claim transaction',
  'ui-prefs-changed': 'server prefs fan-out: would rewrite the test client\'s own prefs mid-run',
  'session-surface-preference': 'surface-pref fan-out: needs a persisted preference to project',
  'error': 'console-only (console.error of msg.message); no UI path',
  // --- debug routes (lead-initiated, answered by the page, never a chrome render) ---
  'screen-probe-request': 'debug route (live probe): one request per lead-initiated POST /api/debug/screen-probe, answered by the page as a client-diag reply -- not a frame storm',
  // --- terminal data planes ---
  output: 'terminal data plane: PTY bytes, not chrome',
  frame: 'terminal data plane: state-sync frame delivery',
  'frame-v2': 'terminal data plane: state-sync frame delivery',
  snapshot: 'terminal data plane: full-screen snapshot',
  'terminal-dirty': 'terminal data plane: dirty-region hint',
  'tui-mode': 'terminal data plane: alt-screen/TUI mode verdict for the renderer',
  'terminal.capture': 'reserved no-op case (a legacy menu-capture behaviour)',
  'terminal-image-attach-result': 'terminal data plane: image attach transaction result',
  'terminal-image-draft-state': 'terminal data plane: image draft state',
  'terminal-geometry-fenced': 'terminal geometry ownership: needs a live claim lease',
  'terminal-geometry-owner-revoked': 'terminal geometry ownership: needs a live claim lease',
  'terminal-geometry-claim-ack-v2': 'terminal geometry ownership: needs a live claim transaction',
  'terminal-frame-delivery-degraded': 'terminal delivery plane: degradation verdict for a live subscription',
  'terminal-protocol-incompatible': 'transport: retires the client build and forces a reload',
  'terminal-bootstrap-result': 'terminal bootstrap transaction: needs an in-flight attach',
  'terminal-bootstrap-ready': 'terminal bootstrap transaction: needs an in-flight attach',
  'terminal-bootstrap-failed': 'terminal bootstrap transaction: needs an in-flight attach',
  'terminal-bootstrap-flush-complete': 'terminal bootstrap transaction: needs an in-flight attach',
  'terminal-route-rebootstrap': 'terminal bootstrap transaction: needs an in-flight attach',
  'wake-manifest': 'wake transport: the staged wake resync manifest, replayed by the away-wake suite',
  'stream-init': 'stream plane: conversation-stream subscription life cycle',
  'stream-event': 'stream plane: conversation-stream event delivery',
  'stream-status': 'stream plane: conversation-stream status',
  'conversation-updated': 'conversation store: kicks a stale-row fetch against a live subscription',
  'conversation-content-generation': 'conversation store: generation counter for a subscribed view',
  'session-image-refs-updated': 'conversation store: re-restores image attachments for a real session',
  'session.sessionToken': 'provider-session token capture: needs a live agent mapping',
  // --- session lifecycle / creation / restore transactions ---
  'sessions-delta': 'session-list delta needs a base cursor the storm sessions frame does not carry; the browser check covers it',
  created: 'session creation ack: mints a terminal and activates the tab (the test seeds its own)',
  exit: 'destructive: disposes the session and its terminal renderer',
  restarting: 'destructive: tears down and rebuilds the client session state',
  'session-restore-deferred': 'restore transaction: arms a deferred-restore cover awaiting server bootstrap',
  'session-restore-started': 'restore transaction: marks a restore attempt in flight',
  'session-restore-failed': 'restore transaction: retires the attempt and surfaces a failure banner',
  'session-lifecycle-result': 'lifecycle transaction: verdict for a park/wake request this client issued',
  'lifecycle-pressure': 'live host pressure verdict: needs a real host/pool reading',
  'session-resumed': 'resume transaction: needs a real resume attempt to resolve',
  'resume-input-ready': 'resume transaction: gates terminal input on a matching resume generation',
  'resume-prompt-result': 'resume transaction: resolves a prompt the client actually sent',
  'resume-blocked': 'resume transaction: surfaces the blocker for an in-flight attempt',
  'resume-retry-noop': 'resume transaction: bookkeeping for a retry this client did not start',
  'create-accepted': 'create flow: a per-click pending-create toast update for PendingCreate, not a chrome render',
  'recovered-prompt-rescue': 'recovery transaction: needs a persisted pending approval to rescue',
  'recovered-prompt-revalidate-result': 'recovery transaction: verdict for a revalidation this client sent',
  'session.needsSetup': 'setup panel: opens the coding-agent hook setup dialog',
  'input-dropped': 'input wire: correlated to a send this client made',
  'submit-prompt-status': 'submission wire: correlated to a prompt this client sent',
  'worktree-finish-gate': 'destructive: prompts to finish/remove a worktree',
  'worktree-unmerged-warning': 'worktree transaction: warning for a finish attempt in flight',
  'worktree-active-sync': 'worktree transaction: sync for a worktree operation in flight',
  'cwd-conflict': 'dialog: opens the resume-cwd chooser',
  'model-alert': 'alert banner: needs a model-registry alert payload',
  'review-projects-updated': 'review panel: refetches the project list from the server',
  'screenshot-captured': 'screenshot transaction: resolves a capture this client requested',
  'screenshot-failed': 'screenshot transaction: fails a capture this client requested',
  'analysis-progress': 'analysis panel: progress for a run this client started',
  'analysis-done': 'analysis panel: result for a run this client started',
  'memda-repair-needed': 'Memda repair transaction: needs a live repair request',
  'memda-repair-cleared': 'Memda repair transaction: clears the repair banner',
  // --- conversation record planes ---
  user: 'conversation record plane: needs a mounted conversation surface',
  assistant: 'conversation record plane: needs a mounted conversation surface',
  tool_result: 'conversation record plane: needs a mounted conversation surface',
  summary: 'conversation record plane: needs a mounted conversation surface',
});

module.exports = { buildStorm, EXEMPT, STORM_MIN_MESSAGES };
