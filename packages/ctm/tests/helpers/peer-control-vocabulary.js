'use strict';

// The literal peer-control reach vocabulary peer-control-auth.test.js's enforcement tests
// assert against: the WS type list (plus the relay amendment), the HTTP route list,
// and the WS types a hub must NOT be able to send. Moved here VERBATIM — arrays and every adjacent
// explanatory comment — when the test file crossed its size ceiling.
//
// These arrays are a hand-kept EXPECTATION table. They must never be derived from lib/auth-rules.js
// or any other production source: a test that computes its expectation from the implementation
// asserts the implementation against itself and can never catch a widened reach.

// The Memda HTTP protocol root: a stable route prefix, not a repository path, spelled here so the
// route rows below compose the prefix instead of repeating it.
const MEMDA_API = '/api/memda';

// Verbatim, plus the relay amendment.
// The nine message types the relay forwards VERBATIM for a viewed remote session — the
// viewer-render resync set (`snapshot`, `reconcile`, `resize`, `reflow`, `terminal-bootstrap`,
// `terminal-bootstrap-ack`, `flow`), the keystroke pair (`input`, `interrupt-session`). Without
// them the box answers `auth-error{code:'insufficient_scope'}` for a relayed keystroke and the hub
// terminal is read-only. Anything not named here must stay out of a peer's reach.
const PEER_CONTROL_WS_TYPES = [
  'attach', 'keyframe-req', 'ack', 'frame-superseded', 'nack', 'frame-receipt', 'wake-resync', 'submit-prompt',
  // The relayed, read-scope row-digest probe (one-way telemetry).
  'surface-digest-probe',
  'approval-resolve', 'model-change', 'park', 'wake', 'kill', 'list', 'create',
  // The relay amendment:
  'input', 'interrupt-session', 'resize', 'reflow', 'snapshot', 'reconcile', 'flow',
  'terminal-bootstrap', 'terminal-bootstrap-ack',
  // The hub forwards
  // "Deliver now" verbatim for a mirror session's stalled draft chip.
  'image-deliver-now',
  // The hub forwards the resume
  // prompt's choice chip verbatim for a mirror session. Without this flag the box answers the relayed
  // frame with `auth-error{code:'insufficient_scope'}` and the click is lost. Flag only — the rule
  // tuple (`respond`, mutation true, step-up 'remote') is unchanged, exactly like its neighbours.
  'resume-prompt-select',
  // The hub forwards
  // the Term/Conv surface save for a MIRROR session, so the box's row gains `peerControl` — flag
  // only; the rule tuple (`admin`, mutation true, step-up 'remote') is byte-for-byte unchanged.
  'session-surface-preference',
  // The hub relays a mirror viewer's size claim to the box that owns the PTY, so the box must
  // admit `terminal-geometry-claim-v2` from the peer bearer or it answers
  // `auth-error{code:'insufficient_scope'}` and the box PTY keeps its spawn size. Flag only — the
  // rule tuple (`read`, mutation false, step-up 'never') is byte-for-byte unchanged.
  'terminal-geometry-claim-v2',
  // The two frames a box receives
  // on the socket the HUB dialled — the hub's hello and its reply to a box `hub-bridge-request`. Only
  // the hub's CONTROL link (a peer-control socket) may register itself for the box -> hub lane.
  'hub-bridge-hello', 'hub-bridge-response',
  // The relay DOES send both of these upstream — the full-set `view` (reason
  // 'hub-view') on every tab change and the peer `client-info` on every hello (socket supersede) —
  // so the box must admit them for the peer bearer or it answers `auth-error insufficient_scope` and
  // a session the hub stopped showing keeps streaming forever. They were listed as NON-peer (below)
  // from a stale picture of what the relay emits. Flag only — scope/mutation/step-up are unchanged
  // (`read`, false, 'never').
  'view', 'client-info',
  // The whole-set owner-presence frame a hub sends a BOX on the CONTROL link it dialled. `peerControl`
  // with `reach: 'read'` is the exact shape of `client-info` above — flag only; the rule tuple stays
  // (`read`, false, 'never').
  'owner-presence',
  // A restarting hub
  // announces `server-restarting` on the CONTROL link it dialled before closing it 1012, so the box
  // can enter the planned-restart hold and answer the peer's next request `peer_restarting` instead
  // of reading the connection as dead (1012 vs 1006). The box admits it only from the peer-control
  // socket; the handler takes the machine id from the socket's hello entry, never from the frame.
  // Flag only — the rule tuple (`read`, false, 'never') matches its `hub-bridge-hello` sibling.
  'server-restarting',
];
const PEER_CONTROL_HTTP_ROUTES = [
  // Hub B decides an ask the box holds by forwarding
  // it over the peer bearer (the box re-checks ownerAuthOf in the handler).
  ['POST', '/api/owner-asks/decide'],
  // A hub reads an ask's status from the machine that
  // OWNS it over the same peer-control leg (a pure read: `read`/false/`never`).
  ['GET', '/api/owner-asks/status'],
  // A hub forwards the receipts for the asks ANOTHER
  // machine owns over the same peer-control leg, one POST per machine (`{surface, ids, hub,
  // hubName}` body; the owner accepts it only from a peer-control principal).
  ['POST', '/api/owner-asks/seen'],
  ['POST', '/api/sessions/cleanup/preview'],
  ['POST', '/api/sessions/cleanup/close'],
  // The program head's
  // "resume the EM" click, forwarded to the computer that OWNS the program — the same peer-control
  // class as the owner-driven cleanup/close twin above (admin, mutation, remote step-up).
  ['POST', '/api/programs/prg-1/em/resume'],
  ['GET', '/api/projects'],
  ['GET', '/api/path-suggest'],
  ['POST', '/api/path-status'],
  ['GET', '/api/recent-sessions'],
  // Forwarded Conv read; Recent search + review.
  ['GET', '/api/sessions/search'],
  ['GET', '/api/session/messages'],
  // Phone prompt history + attention dismiss for a box session.
  ['GET', '/api/session/prompts'],
  ['POST', '/api/sessions/s-1/attention-dismiss'],
  // Conversation list across machines, then a single conversation read.
  ['GET', '/api/conversations'],
  ['GET', '/api/conversations/0123abcd-0000-4000-8000-0123456789ab'],
  // The hub's per-box agent-presence read.
  ['GET', '/api/models/available-agents'],
  ['GET', '/api/access/status'],
  ['GET', '/api/sessions/s-1/transcripts'],
  ['POST', '/api/sessions/s-1/park'],
  ['POST', '/api/sessions/s-1/wake'],
  ['POST', '/api/sessions/s-1/revive'],
  ['POST', '/api/sessions/s-1/pin'],
  ['POST', '/api/worktrees/create'],
  ['GET', '/api/worktrees'],
  // The hub reads a BOX's own sign-in truth with the peer
  // bearer before it forwards a create — a reachable box with no signed-in Claude/Codex CLI must be
  // refused at the hub, not answered with a login prompt.
  ['GET', '/api/providers/login-state'],
  // The hub starts and
  // completes a coding-agent sign-in ON the box that runs the login tab, over the same peer bearer.
  ['POST', '/api/providers/claude/login'],
  ['POST', '/api/providers/claude/login/code'],
  // A hub reads a member's
  // own hardware counters through the picker. It is the only reach delta added.
  ['GET', '/api/host/stats'],
  // The hub reads a box's fseventsd health
  // through the same PROXIED_ROUTES peer leg — read-only, with the same reach as host/stats.
  ['GET', '/api/host/fsevents-health'],
  // The box's own
  // owner-presence view — the machine-principal leg of "ask your hub for ITS view". Scope `read`,
  // no mutation, never steps up; the same read class as fsevents-health above.
  ['GET', '/api/owner-presence'],
  // The hub resolves a plugin remote op's owner and
  // forwards it to the box that holds the store, over the same peer bearer.
  ['POST', '/api/plugins/ops'],
  // The box-side
  // bundle ingress — the hub pushes its skills to the machine that runs a forwarded session.
  ['POST', '/api/agent-bundles/missing'],
  // The batch blob leg — the
  // same reach as the per-blob PUT below, over the same identity rule, with fewer requests.
  ['POST', '/api/agent-bundles/blobs'],
  ['PUT', '/api/agent-bundles/blobs/0000000000000000000000000000000000000000000000000000000000000000'],
  ['PUT', '/api/agent-bundles/manifests/sha256:0000000000000000000000000000000000000000000000000000000000000000'],
  // The O(1) "do you already hold
  // tree T?" probe the hub sends in FRONT of `POST /missing` — the same ingress family, same peer
  // bearer, and a READ (admin / no mutation / no step-up).
  ['GET', '/api/agent-bundles/have-tree/sha256:0000000000000000000000000000000000000000000000000000000000000000'],
  // The box's capabilities read the hub asks
  // before it builds — a READ in the same ingress family.
  ['GET', '/api/agent-bundles/capabilities'],
  // The RETURN path — a hub
  // reads the box's own skill inventory with the peer bearer, on the same identity rule as the three
  // ingress rows above. It reads only: nothing here writes to either side.
  ['GET', '/api/agent-skills/inventory'],
  // The ONE-SKILL
  // exchange, box side. `export` ships one item's bytes and `retire` MOVES that item aside on the box
  // — both machine-to-machine, keyed by req.ctmAuth.peerInstanceId, exactly like the row above.
  ['GET', '/api/agent-skills/export'],
  ['POST', '/api/agent-skills/retire'],
  // The pool's
  // member-to-member surface. `machine-self` is the box's own machine-owned settings;
  // roster/rotate are the pool's membership + secret ops. All three are
  // member-to-member: a hub principal must never read the roster or rotate the pool.
  ['GET', '/api/machine-self'],
  ['POST', '/api/machine-self'],
  ['GET', '/api/pool/roster'],
  ['POST', '/api/pool/roster'],
  ['POST', '/api/pool/rotate'],
  // The SECOND pool read on
  // the peer leg, and the reason the rotation window can wait for a sleeping member at all. The row is
  // `GET` + admin + no mutation + no step-up (exactly the class of its neighbours) — what it adds is
  // only that the OWNER route `POST /api/pool/rotate-start` is not the only way to learn the current
  // secret: a member that comes back holding the PREVIOUS secret asks here and catches up, instead of
  // being locked out and re-paired by hand. The handler refuses anyone already on the current secret
  // (409 nothing_to_do) and anyone outside the window (403 rotation_window_expired), so the peer
  // bearer cannot use it to probe: presenting the current secret is the only way to get 409 rather
  // than 403, and presenting nothing at all is refused before the pool is even read.
  ['GET', '/api/pool/rotation'],
  // adopt-invite is a member-to-member
  // act like its neighbours — the machine already in the pool hands the pool secret to a legacy peer —
  // so it rides the same peer leg. The handler refuses every principal whose source is NOT
  // 'sync-peer-token' (403 env_peer_only), so the pool secret and the plain reach bearer stay refused.
  ['POST', '/api/pool/adopt-invite'],
  // The pool-config register read.
  // The paired machine reads this box's register snapshot with the peer bearer; the row is
  // read/no-mutation/no-step-up, so `peerControl: true` is the addition. The fix folded the deleted
  // notification-pref pair onto these registers.
  ['GET', '/api/pool/config'],
  // The pool-config PUT — the hub pushes
  // a member's registers (its own newer ones) over the pool leg. Respond scope, mutating, step-up
  // 'remote' for every other caller; the paired machine is the intended principal. `peerControl: true`
  // is the addition.
  ['PUT', '/api/pool/config'],
  // The per-machine OVERRIDE pair —
  // the hub UI sets/clears a member's own override by forwarding to it with peer-control headers, so
  // both verbs are the same respond/mutating/remote tuple plus the flag as the pool-config PUT above.
  // A concrete key path is used because the row is a regex on `<key>` (dots and all); one sample key
  // is enough for the vocabulary to name the row.
  ['PUT', '/api/pool/config/memda.model_default.chat/override'],
  ['DELETE', '/api/pool/config/memda.model_default.chat/override'],
  // The hub dials a
  // member's credential snapshot (GET), pushes envelopes (PUT), and tells a LEAVING member to forget
  // (POST) over the same peer-control leg; none is reach-tagged, so credentials never cross a link.
  ['GET', '/api/pool/credentials'], ['PUT', '/api/pool/credentials'], ['POST', '/api/pool/credentials/forget'],
  // The box's own
  // checkout status (channel/branch/clean + the restart guard's blocking count), which a hub reads
  // over the peer bearer to decide whether this box may be updated. Read-only, so it is a reach
  // delta only — nothing here writes.
  ['GET', '/api/fleet/status'],
  // The hub's push
  // leg — one fast-forward bundle the box verifies into refs/fleet/incoming and applies.
  // A MUTATION (it moves a ref and spawns the apply helper), so unlike the status row above it is
  // admin + step-up 'remote' for every other caller; the paired machine is the intended principal.
  ['POST', '/api/fleet/bundle'],
  // The box-owned async create job's poll + cancel.
  ['GET', '/api/worktrees/create-jobs/11111111-2222-4333-8444-555555555555'],
  ['POST', '/api/worktrees/create-jobs/11111111-2222-4333-8444-555555555555/cancel'],
  // The ten
  // image-draft rows the hub forwards for a MIRROR session — the shape mirrors
  // lib/remote-session-forward.js FORWARDED_SESSION_ROUTES exactly.
  ['GET', '/api/sessions/s-1/image-drafts'],
  ['GET', '/api/sessions/s-1/image-drafts/att-1/content'],
  ['POST', '/api/sessions/s-1/image-drafts'],
  ['PUT', '/api/sessions/s-1/image-drafts/att-1'],
  ['DELETE', '/api/sessions/s-1/image-drafts'],
  ['DELETE', '/api/sessions/s-1/image-drafts/att-1'],
  ['POST', '/api/sessions/s-1/image-drafts/att-1/delivery'],
  ['POST', '/api/sessions/s-1/image-drafts/att-1/freeze'],
  ['POST', '/api/sessions/s-1/image-drafts/att-1/submit'],
  ['POST', '/api/sessions/s-1/image-drafts/att-1/retry'],
  ['POST', '/api/sessions/s-1/image-refs'],
  ['POST', '/api/sessions/s-1/images'], // session image store
  ['POST', '/api/sessions/s-1/queue-send'], // one-trip remote Queue send
  // The phone's owner-routed command plane, its status read, and attachment upload.
  ['POST', '/api/remote/messages'],
  ['GET', '/api/remote/submissions'],
  ['POST', '/api/mobile/attachments/upload'],
  // The session image
  // SERVE — the GET sibling of the store above, plus its HEAD probe. A box session's conversation
  // thumbnails name this URL and the hub streams the bytes from the owning box.
  ['GET', '/api/sessions/s-1/images/ab.webp'],
  ['HEAD', '/api/sessions/s-1/images/ab.webp'],
  // The box answers what
  // IT can reach, to the paired hub asking with the peer bearer — the hub must never infer a box's
  // routes from its own. The probe itself carries NO credential of any kind, and the
  // row is a READ: no mutation, no step-up, admin scope because it enumerates this machine's route
  // config. Reach delta = this one row, and nothing else in the /api/models family.
  ['GET', '/api/models/availability'],
  // "Remove from <box>" — the hub asks the
  // box to delete its OWN route rows, because only the box may write them. The hub route is the
  // human act (admin + step-up remote, NOT flagged); this box row is the forwarded leg, flagged like
  // every other member-to-member mutation here (the peer bearer cannot run a passkey ceremony).
  ['POST', '/api/models/remove'],
  // "Use on <box>" — the hub
  // asks the box to write ONE route the hub holds, because only the box may write its own rows.
  // The hub route is the human act (admin + step-up remote, NOT flagged); this box row is the
  // forwarded leg. It is the one flagged row whose body carries a credential — ONE route's key, on
  // the user's explicit click, never a bulk export.
  ['POST', '/api/models/import'],
  // The model picker of a
  // session the BOX owns asks the BOX. All four lead-model calls cross on the peer bearer — the
  // hub does not hold the session, so its own handlers can only 404. Flag-only retags: the
  // scope/mutation/step-up of each row is exactly what it was for every other caller.
  ['POST', '/api/sessions/s-1/lead-model'],
  ['GET', '/api/sessions/s-1/lead-model/options'],
  ['GET', '/api/sessions/s-1/lead-model/request'],
  ['DELETE', '/api/sessions/s-1/lead-model/request'],
  // The Delegate pane of a BOX-owned session reads the BOX's own delegate ladder, so the hub
  // forwards the GET /api/models/delegate-prefs read over the same peer bearer. A plain peer READ —
  // read scope, no mutation, no step-up; `peerControl: true` is the only addition.
  ['GET', '/api/models/delegate-prefs'],
  // The pane's WRITES (PUT /api/models/delegate-prefs, DELETE .../<scope>) take the same peer leg as the
  // read above — the box owns the session, so it owns the pick; a pick saved on the hub's Memda is
  // one the box never reads. Flag-only retags: the scope/mutation/step-up
  // of each row is exactly what it was for every other caller.
  ['PUT', '/api/models/delegate-prefs'],
  ['DELETE', '/api/models/delegate-prefs/session%3As-1'],
  // The box's owner default model for NEW Claude sessions, read and set over the same peer leg (rows in
  // lib/auth-rules/init/02.js: GET read/never, PUT admin/mutation/remote step-up).
  ['GET', '/api/models/lead-default'],
  ['PUT', '/api/models/lead-default'],
  // The three terminal-history reads the hub forwards to the box for a BOX-owned (mirror) session, over
  // the same peer bearer. Note the SINGULAR `/api/session/` — they are registered as
  // `/^\/api\/session\/([^/]+)\/(scrollback|history-window|painted-rows)$/` in lib/api/sessions.js.
  ['GET', '/api/session/s-1/history-window'],
  ['GET', '/api/session/s-1/scrollback'],
  ['GET', '/api/session/s-1/painted-rows'],
  // The child transcript and the native runtime live on the BOX that owns a
  // mirror session, so the two review reads and the native clear cutoff are forwarded over the peer
  // bearer. Flag-only retags (read/false/never and respond/true/never are unchanged).
  ['GET', '/api/sessions/s-1/native-subagents/claude:abc/messages'],
  ['GET', '/api/sessions/s-1/worker-transcript/messages'],
  ['POST', '/api/sessions/s-1/native-subagents/clear'],
  // "Clear N finished" for a BOX-owned lead. This one is NOT a FORWARDED_SESSION_ROUTES
  // member — the ids travel in the BODY, so lib/api/sessions.js forwards it keyed on the parsed body
  // (remoteMachineCatalog.forwardWorkersRetireRequest). The box row must still be flagged or the
  // forwarded POST dies on the box as 403 insufficient_scope.
  ['POST', '/api/sessions/workers/retire'],
  // A rename or star of a BOX-owned session is forwarded to the box's own route (server.js
  // apiRenameSession/apiSessionStar → remoteMachineCatalog.forwardSessionTitleWrite), so BOTH box rows
  // must accept the hub's peer bearer or the forwarded POST dies on the box as 403 insufficient_scope.
  // Scope/mutation/step-up are exactly what every other caller already saw (respond|admin, mutate).
  ['POST', '/api/sessions/rename'],
  ['POST', '/api/session/star'],
  // The hub's owner
  // resolver forwards a single-session context read (and a pool search) to the member that
  // OWNS the session, over the same peer-bearer HTTP leg as every row above. Both GETs are plain
  // read/no-mutation/no-step-up rows; `peerControl` is the only addition. `GET
  // /api/ctm/session-memory/health` is deliberately NOT here — it reports the answering machine's own
  // tables, and this table splits the old combined regex rather than widening it.
  ['GET', '/api/ctm/session-memory/context'],
  ['GET', '/api/ctm/session-memory/search'],
  // The six flag-only rows on the box. lib/review-owner-route.js's REVIEW_ROUTE_TABLE classifies
  // every review key, and the hub forwards the 'forward'/'scope-routed' ones VERBATIM to the box that
  // owns the target (the hub never reads, writes, hashes or stores a box target itself), so the
  // box must admit them from the peer bearer or the promise ("a remote target is the box's answer")
  // breaks as 403 insufficient_scope. ONE sample per ROW, and the row-level tuples
  // (read/false/never, respond|admin/true/remote) are byte-for-byte what every other caller saw.
  // POST /api/reviews/reveal (local-only in effect) and POST /api/reviews/sources (local-only) are deliberately NOT here — they fall through to the unflagged catch-alls below
  // (lib/auth-rules.js:775-776) and stay out of a peer's reach.
  ['GET', '/api/reviews/documents'],
  ['GET', '/api/reviews/document'],
  ['GET', '/api/reviews/file-raw'],
  ['GET', '/api/reviews/tree'],
  ['GET', '/api/reviews/7'],
  ['GET', '/api/reviews/7/compose'],
  ['GET', '/api/reviews/file-preview-scope'],
  ['GET', `/api/reviews/file-preview-resource/${'0'.repeat(32)}/style.css`],
  ['POST', '/api/reviews'],
  ['POST', '/api/reviews/document-review'],
  ['POST', '/api/reviews/refresh'],
  ['POST', '/api/reviews/7/comments'],
  ['PUT', '/api/reviews/file'],
  ['PUT', '/api/reviews/7'],
  ['PUT', '/api/review-comments/7'],
  ['DELETE', '/api/reviews/7'],
  ['DELETE', '/api/review-comments/7'],
  // The TARGET half of the
  // box-to-box relay — a peer hub POSTs one relayable op for this machine to run LOCALLY. The peer
  // bearer is the paired machine and cannot run a passkey ceremony; this machine vetoes with its own
  // trust file before anything runs and audits every executed op.
  ['POST', '/api/hub-bridge/relay'],
  // The ON-DEMAND tool path — a peer box with no CONTROL link to the machine that
  // owns a session posts ONE bridge request; the handler dispatches it through the EXISTING bridge
  // lane (same ownership, same grants/trust, same audit row). It EXECUTES an operation, so it
  // keeps the flag and the relay's outer class (admin, mutating, never); the handler demands the
  // CURRENT pool secret and refuses `relay.*` and every actor/owner/trust/url field in the body.
  // NOT here any more: `/api/pool/directory/member` and `/api/population/history`
  // are durable machine-to-machine writes that now declare the peer's own `sync` scope, no flag.
  ['POST', '/api/hub-bridge/demand'],
  // The SIGNED direct
  // peer route — a pool member posts ONE bridge request here and this machine runs it locally through
  // the EXISTING bridge lane. It keeps the demand row's outer class (admin, mutating, never) because
  // it executes; the caller machine comes from a verified Ed25519 signature over a current member's
  // stored key, and the route refuses `relay.*` outright. It is the ONE route exempted from the
  // plugin-ingress refusal, and only when it carries a `Signature-Input` header.
  ['POST', '/api/hub-bridge/peer'],
  // B's link-creation row is written by H over the POOL
  // PEER leg, so it carries `peerControl: true` — this is the one reach-link row a peer principal
  // may reach. It is deliberately NOT reach-tagged, so a reach principal is refused
  // `reach_not_allowed` and a link can never be created THROUGH another link. B's own
  // `GET /api/reach/links` (a plain admin read on B's loopback/tailnet ingress) and
  // `DELETE /api/reach/links/:id` ("Forget", B's owner) are deliberately NOT here.
  ['POST', '/api/reach/links'],
  // The bounded population runtime's INTEREST renewal — the peer
  // bearer's constant-size renewal of what this machine holds (lib/auth-rules.js: scope `read` plus
  // peerControl, mutation (browser-origin gate only), no step-up) — so this is the one population row in the closed peer
  // set. The paired STATUS read is a plain `read` row and stays out; lib/api/population.js requires
  // the auth-resolved peer id and refuses any other principal with `population_peer_required`.
  ['POST', '/api/population/interest'],
  // The narrow memory read-through — `POST /api/population/read`, scope `read`
  // plus peerControl, no mutation, no step-up, NOT loopbackOnly. It has exactly two callers: this
  // box's own LOCAL Memda (loopback, non-peer) and the paired machine's CTM on the pool peer leg
  // when this machine is the population PRIMARY. lib/population-readthrough.js independently demands
  // the authenticated peer id AND this box's CURRENT pool secret AND a known enabled registered
  // member, and refuses a reach grant outright; nothing on the row can write, change a role or grant
  // a home.
  ['POST', '/api/population/read'],
  // `/api/population/history` is deliberately ABSENT — a `sync`-scoped
  // durable write with no flag (same class as /api/sync/*/v2/apply), asserted in the first test.
  // The DIRECTORY read — a leaf's exact lookup for its primary legitimately travels the
  // pool peer leg, so the row keeps its `read`/false/never tuple and only gains the flag. The handler
  // independently proves the peer id, the CURRENT pool secret and a known enabled member; an ordinary
  // local read (loopback carries no peer-control chip) is unchanged.
  ['GET', '/api/pool/directory'],
  // The machine-owned GitHub account/login rows. A GitHub connection belongs to ONE
  // execution machine, so the hub/phone reaches a member's accounts over the CTM peer leg and the
  // destination box alone reads its own native roots. The account LIST is a plain read; the eight
  // management rows are the credential-adjacent mutation class (admin + CSRF + remote step-up for a
  // human, admitted for the paired machine).
  ['GET', `${MEMDA_API}/github/accounts`],
  ['GET', `${MEMDA_API}/github/flows/flow-1`],
  ['POST', `${MEMDA_API}/github/accounts/adopt`],
  ['POST', `${MEMDA_API}/github/accounts/connect`],
  ['POST', `${MEMDA_API}/github/bindings`],
  ['POST', `${MEMDA_API}/github/flows/flow-1/cancel`],
  ['POST', `${MEMDA_API}/github/accounts/11111111-1111-4111-8111-111111111111/reconnect`],
  ['POST', `${MEMDA_API}/github/accounts/11111111-1111-4111-8111-111111111111/check`],
  ['POST', `${MEMDA_API}/github/accounts/11111111-1111-4111-8111-111111111111/disconnect`],
  // The session GitHub account SELECTOR write — a MIRROR session's canonical
  // row lives on the box that runs it, so the paired machine records the selector there.
  ['POST', '/api/sessions/s-1/github-account'],
  // The owner grant-card calls the hub forwards for a box-owned EM;
  // the box's own owner gate (lib/program/owner-auth.js) still decides.
  ['GET', '/api/programs/grants/pending'],
  ['GET', '/api/programs/grants/g_1/card'],
  ['POST', '/api/programs/grants/g_1/approve'],
  ['POST', '/api/programs/grants/g_1/deny'],
  // The usage-limit
  // surface — a hub forwards an episode list / a resume / a label write to the box that OWNS the
  // accounts and the sessions, over the same peer bearer (lib/remote-machine-proxy.js PROXIED_ROUTES).
  // The GET keeps the plain read class; the two writes keep their automated-input-into-a-session class
  // (respond, mutation, 'remote' step-up), exactly as lib/auth-rules/init/03.js declares them.
  ['GET', '/api/usage-limit/episodes'],
  ['POST', '/api/usage-limit/episodes/ep-1/resume'],
  ['PUT', '/api/usage-limit/accounts/ref-1/label'],
  // The desktop-browser
  // owner credential's three CARRIER doors — the page's box relays the ISSUE (`create`), the relayed
  // page's first-after-approval POLL, and the box-fallback VERIFY — to the pool COORDINATOR, so each
  // carries `peerControl: true` (the handler additionally demands a PROVEN pool machine). One
  // concrete sample path per row, as the review/pool-config rows above do; the poll row is a regex on
  // `<id>` in lib/auth-rules/init/03.js, and the pin is looked up through the real resolver.
  ['POST', '/api/auth/desktop-pairing'],
  ['POST', '/api/auth/desktop-pairing/dpair_1/poll'],
  ['POST', '/api/auth/desktop-token/verify'],
];
// WS types a hub must NOT be able to send: viewer-local state the relay never forwards upstream
// (`detach`, `ping`), and the admin lifecycle rows left out.
const NON_PEER_CONTROL_WS_TYPES = [
  'ping', 'detach', 'pin', 'prewarm', 'rename', 'resume-retry',
  'update-session-cwd', 'subscribe-stream',
  // Server-side delivery
  // is default ON, so a box-owned draft is pasted by the box's own reconciler and the client never
  // sends these two; the relay does not forward them and the peer stays refused.
  'attach-image', 'attach-image-reference',
];

module.exports = {
  PEER_CONTROL_WS_TYPES,
  PEER_CONTROL_HTTP_ROUTES,
  NON_PEER_CONTROL_WS_TYPES,
};
