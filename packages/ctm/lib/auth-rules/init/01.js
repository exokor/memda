'use strict';
const S = require('../state');
const prule = require('../parts/01-rule');



S.ALL_SCOPES = Object.freeze(['read', 'respond', 'create', 'admin', 'sync']);

// The
// `peer-control` capability. It is deliberately NOT a member of ALL_SCOPES: nothing that
// parses scopes (env-scoped test tokens, device tokens, the admin expansion in parseScopes)
// can ever mint it, so the only credential that carries it is the sync peer bearer
// (CTM_SYNC_PEER_TOKEN / CTM_SYNC_PEER_TOKENS — same secret, no new env var), resolved in
// lib/auth-context.js's resolveSyncPeerToken. `admin` never implies it and it implies nothing:
// hasScope()/authorize() grant it ONLY the rule rows that declare `peerControl: true`.


// The allowlist of WS message types a peer-control identity may send:
// attach, keyframe-req, ack, nack, frame-receipt, wake-resync, submit-prompt,
// approval-resolve, model-change, park, wake, kill, list, create.
//
// Adds the nine types the
// relay forwards VERBATIM from the hub browser to the box PTY and whose reply the hub fans back
// out — without them the box answers `auth-error{code:'insufficient_scope'}` and the relayed
// terminal cannot be typed into: input, interrupt-session, resize, reflow, snapshot, reconcile,
// flow, terminal-bootstrap, terminal-bootstrap-ack. Their scope/mutation/step-up are UNCHANGED
// (only the `peerControl` flag is added, exactly like the rows above).
// This also adds `view` and
// `client-info` the same way: the relay DOES send both upstream (the full-set `view` with
// reason 'hub-view'; `client-info` on every hello), while `detach` and `ping` are not forwarded.
S.WS_AUTH_RULES = Object.freeze({
  list: prule.peerControl('read', false, 'never', { reach: 'read' }),
  attach: prule.peerControl('read', false, 'never', { reach: 'read', rateKind: 'session-sync' }),
  detach: prule.rule('read', false, 'never', { reach: 'read' }),
  // Replaces
  // subscribe/unsubscribe/set-visible/client-visibility with the one full-set
  // declaration. Same viewer-local, read-only class as its predecessors.
  view: prule.peerControl('read', false, 'never', { reach: 'read' }),
  ping: prule.rule('read', false, 'never', { reach: 'read' }), 'relay-recycle': prule.rule('read', false, 'never', { reach: 'read' }), 'relay-prewarm': prule.rule('read', false, 'never', { reach: 'read' }), // relay-prewarm warms the asking page's own viewer link (hub-local, never forwarded), same class as relay-recycle; a page asks the hub to re-dial ITS viewer link (hub-local, never forwarded) — the same read class as ping/view
  'relay-held-discard': prule.rule('read', false, 'never', { reach: 'read' }), // a page asks the hub to throw away ONE session's held keys (hub-local, never forwarded) — the same read class as ping/view/relay-recycle
  'wake-resync': prule.peerControl('read', false, 'never', { reach: 'read' }),
  'subscribe-stream': prule.rule('read', false, 'never'),
  'unsubscribe-stream': prule.rule('read', false, 'never'),
  'subscribe-terminal-tail': prule.rule('read', false, 'never'),
  'unsubscribe-terminal-tail': prule.rule('read', false, 'never'),
  // The relay forwards these viewer-render frames verbatim (resync/repaint), so the
  // peer bearer must reach them; scope/mutation/step-up are unchanged.
  snapshot: prule.peerControl('read', false, 'never', { reach: 'read' }),
  reconcile: prule.peerControl('read', false, 'never', { reach: 'read' }),
  resize: prule.peerControl('read', false, 'never', { reach: 'drive' }),
  reflow: prule.peerControl('read', false, 'never', { reach: 'drive' }),
  // State-sync render protocol: clients acknowledge frames, request bounded
  // keyframes, and report visible sessions. These only affect that viewer's
  // stream/backpressure state, not agent execution or persisted session data.
  //
  // An
  // `ack` is the flow-control CREDIT for a frame this box itself sent (it is a no-op unless
  // `seq === inFlightSeq`), so it is never charged to a token bucket — refusing it stalls the
  // sender, which is how a burst of relayed acks was refused on one box and each
  // refusal waited out the fixed 3 s lost-ack sweep. `frame-receipt` is diagnostics + a DB
  // write (`maybePersistFrameApplyReceipt`), so it keeps a bucket, but its OWN (`receipt`), so
  // receipt overflow can never starve acks or `input`. Both rows otherwise keep their
  // tuple (read / no mutation / never step-up) — `rateKind` is additive.
  ack: prule.peerControl('read', false, 'never', { reach: 'read', rateKind: 'credit' }),
  'frame-receipt': prule.peerControl('read', false, 'never', { reach: 'read', rateKind: 'receipt' }), 'frame-superseded': prule.peerControl('read', false, 'never', { reach: 'read', rateKind: 'credit' }),
  'keyframe-req': prule.peerControl('read', false, 'never', { reach: 'read', rateKind: 'session-sync' }),
  'surface-digest-probe': prule.peerControl('read', false, 'never', { reach: 'read' }), // one-way telemetry relayed to the mirror's box
  'restore-applied': prule.rule('read', false, 'never'),
  // verdict/adopt round-trip ack — same viewer-local render-protocol
  // class as frame-receipt/restore-applied: acknowledges a server-shipped
  // authority verdict, no PTY input or persisted-state mutation.
  'authority-verdict-ack': prule.rule('read', false, 'never'),
  // Delta reattach is the same class as keyframe-req — a viewer asking to (re)receive
  // this session's live output, read-only, no PTY input or persisted-state mutation.
  // Cold bootstrap is the viewer-local bounded terminal baseline and its
  // receipt. Neither message writes PTY input or persisted session state.
  // `attach`, `keyframe-req` and both bootstrap rows declare `rateKind: 'session-sync'`,
  // so the box charges them per SESSION (`<principal>\0<sessionId>`) instead of the hub-wide
  // `default` bucket — additive (scope/mutation/stepUp unchanged, exactly like the `ack`/`frame-receipt`
  // rows above), and a message with no session id still lands in `default`.
  'terminal-bootstrap': prule.peerControl('read', false, 'never', { reach: 'read', rateKind: 'session-sync' }),
  'terminal-bootstrap-ack': prule.peerControl('read', false, 'never', { reach: 'read', rateKind: 'session-sync' }),
  'session-inventory': prule.rule('read', false, 'never'),
  'terminal-geometry-claim-v2': prule.peerControl('read', false, 'never', { reach: 'read' }),
  'secondary-snapshot-retry': prule.rule('read', false, 'never'),
  // Wake paint acknowledgement closes the viewer-local wake timing span. It
  // carries no PTY input and does not mutate durable session state.
  'wake-tui-painted': prule.rule('read', false, 'never'),
  // Backpressure flow control: a viewer asks to pause/resume its own output
  // stream (the server further gates an actual PTY pause to raw-eligible
  // primaries). Same render-control class as reconcile/reflow — read scope.
  flow: prule.peerControl('read', false, 'never', { reach: 'read' }),
  // Client-reported render diagnostics (rows-flap attribution probe) — telemetry
  // into the per-session diagnostics ring; rate-limited + scalar-whitelisted in
  // handleClientDiag, so viewer (read) scope is sufficient.
  // (reverse reach): tagged `read` because B's hub link sends it as the handshake
  // REPLY to H's `hello` on a reach leg (lib/remote-machine-link.js `_onHello`), and H's protocol
  // gate drops a terminal-protocol frame that arrives before a compatible client-info. Flag only —
  // scope/mutation/step-up are byte-for-byte what every other caller is evaluated against.
  'client-info': prule.peerControl('read', false, 'never', { reach: 'read' }),
  'client-theme-report': prule.rule('read', false, 'never'),
  'client-diag': prule.rule('read', false, 'never'),
  'client-error-rollup': prule.rule('read', false, 'never'),
  'client-socket-report': prule.rule('read', false, 'never'), // phone socket-end telemetry
  // The client
  // presence-beat. NON-peerControl on purpose — the peer-control bearer (`sync` + `peer-control`, the
  // machine principal's credential) is NOT admitted, so only an owner door (loopback, owner session,
  // or the phone's non-loopback device token) can report presence; a sync peer / runtime-api socket is
  // refused `insufficient_scope`. It is NOT a mutation: the frame only refreshes the in-memory surface
  // of the socket that already carries it, so `mutation:false` keeps it out of the step-up matrix
  // (tests/auth-stepup-matrix.test.js) and no CSRF origin check is required for it.
  'presence-beat': prule.rule('respond', false, 'never'),
  // The
  // whole-set owner-presence frame a hub sends a BOX on the CONTROL link it dialled. `peerControl`
  // with `reach: 'read'` is the exact shape `client-info` above carries, so only the sync peer bearer
  // (the machine principal) is admitted — an ordinary device/admin socket is refused. Read scope, no
  // mutation, never step-up: the frame only refreshes this machine's in-memory view of the pool.
  'owner-presence': prule.peerControl('read', false, 'never', { reach: 'read' }),
  nack: prule.peerControl('read', false, 'never', { reach: 'read' }),
  'memda-history-request': prule.rule('read', false, 'never'),
  'memda-history-reproject': prule.rule('read', false, 'never'),
  'memda-history-repair-metrics': prule.rule('read', false, 'never'),
  // Like view, draft presence is viewer-local ephemeral protection
  // metadata. It cannot write PTY input or persisted session state.
  'lifecycle-draft': prule.rule('read', false, 'never'),

  // Typing in a hub browser reaches the box PTY through these two; the relay
  // forwards them verbatim and the box echoes the result back. respond + stepUp:'remote' for
  // every other caller is unchanged — only the peerControl flag is added.
  // `input` declares `rateKind:
  // 'terminal-input'` — additive, exactly like the session-sync rows above (scope/mutation/step-up/
  // reach are byte-for-byte unchanged, so the browser-origin gate still applies). A hub browser
  // types one `input` frame per character (~83/s) through the WHOLE hub's single peer-control
  // bearer, and the shared `peer` bucket (600/min, burst 120) silently refused most of a
  // long keystroke prompt. The new kind is keyed per (principal,
  // session) at 6000/min, burst 600 (lib/auth-rate-limit.js).
  input: prule.peerControl('respond', true, 'remote', { reach: 'drive', rateKind: 'terminal-input' }),
  'interrupt-session': prule.peerControl('respond', true, 'remote', { reach: 'drive' }),
  'submit-prompt': prule.peerControl('respond', true, 'remote', { reach: 'drive' }),
  // The hub forwards the
  // resume strip's choice chip for a MIRROR session, so the peer bearer must reach this row or the
  // box answers with `auth-error insufficient_scope` and the click is lost. FLAG ONLY — the
  // (`respond`, mutation true, step-up 'remote') tuple every other caller sees is unchanged, and the
  // box still runs `_selectResumePromptChoice`'s generation/fingerprint/live-screen validation.
  'resume-prompt-select': prule.peerControl('respond', true, 'remote', { reach: 'drive' }),
  'revalidate-recovered-prompt': prule.rule('respond', true, 'remote'),
  'attach-image': prule.rule('respond', true, 'remote'),
  'attach-image-reference': prule.rule('respond', true, 'remote'),
  // "Deliver now" override on a stalled draft chip -- same class as attach-image (it
  // triggers the same PTY paste path, just bypassing the reconciler's readiness gate).
  // The hub forwards this
  // verbatim for a mirror session, so the peer bearer must reach it (flag only; scope/mutation/stepUp
  // unchanged). attach-image/attach-image-reference above stay rule(...) — server-side delivery is
  // default ON, so the client never sends them for a box-owned draft.
  'image-deliver-now': prule.peerControl('respond', true, 'remote', { reach: 'drive' }),
  'memda-message': prule.rule('respond', true, 'remote'),
  'memda-cancel': prule.rule('respond', true, 'remote'),
  'memda-permission-response': prule.rule('respond', true, 'remote'),
  // Resolve a parked protocol-hook approval (allow/deny) — same class as
  // answering any other approval prompt.
  'approval-resolve': prule.peerControl('respond', true, 'remote', { reach: 'drive' }),
  // Session lifecycle controls share the same admin boundary as kill/model
  // changes — EXCEPT `wake`.
  // Waking an already-known session
  // revives it in place (lib/ws/lifecycle.js handleWake); the caller supplies only the session id,
  // never launch parameters, so it is a reply-level act — `respond`, like the phone's
  // `session.activate` (desktop/phone parity; one act, one scope). park, kill, rename,
  // model-change, pin and prewarm stay admin: they change a session's lifecycle, identity or launch
  // state. The mutation/step-up tuple and the peer-control `reach` tag are unchanged.
  'resume-retry': prule.rule('admin', true, 'remote'),
  park: prule.peerControl('admin', true, 'remote', { reach: 'drive' }),
  pin: prule.rule('admin', true, 'remote'),
  wake: prule.peerControl('respond', true, 'remote', { reach: 'drive' }),
  prewarm: prule.rule('admin', true, 'remote'),

  create: prule.peerControl('create', true, 'remote', { reach: 'drive' }),

  kill: prule.peerControl('admin', true, 'remote', { reach: 'drive' }),
  rename: prule.rule('admin', true, 'remote'),
  'update-session-cwd': prule.rule('admin', true, 'remote'),
  // The hub forwards the
  // Term/Conv surface save for a MIRROR session, so the peer bearer must reach this row or the box
  // answers `auth-error insufficient_scope` and the toggle is lost. FLAG ONLY — the
  // (`admin`, mutation true, step-up 'remote') tuple every other caller already saw is unchanged,
  // and the box still validates the surface in its own `handleSessionSurfacePreference`.
  'session-surface-preference': prule.peerControl('admin', true, 'remote', { reach: 'drive' }),
  'model-change': prule.peerControl('admin', true, 'remote', { reach: 'drive' }),
  // The two frames a
  // BOX receives on the socket the HUB dialled — the hub's own identity handshake and its reply to a
  // box `hub-bridge-request`. Read scope, non-mutation, never step-up: they carry no command, only
  // routing. `peerControl` is what admits them: an ordinary device/admin socket is refused, so only
  // the hub's CONTROL link can register itself for the box -> hub lane.
  'hub-bridge-hello': prule.peerControl('read', false, 'never'),
  'hub-bridge-response': prule.peerControl('read', false, 'never'),
  // The third
  // frame a BOX receives on the socket the HUB dialled — the hub announcing its own planned restart.
  // Same tuple as its two siblings: read scope, non-mutation, never step-up. The frame carries no
  // authority either way — the handler (lib/hub-bridge-box.js `noteHubRestarting`) takes the machine
  // id from the socket's own hello entry, never from the frame, so the most a sender can do is enter a
  // bounded 120 s hold for itself. Checked first: no other rule named this type existed (the only
  // other mention is lib/peer-link-frame-policy.js's sessionless-consumed set, which is routing, not
  // authorization), so this widens nothing a browser/device socket could already send.
  'server-restarting': prule.peerControl('read', false, 'never'),
});