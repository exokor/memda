'use strict';
const S = require('../state');
const prule = require('../parts/01-rule');
const PEER_CONTROL_SCOPE = 'peer-control';



// The never-rows — routes that DO cross the peer leg today (they are in
// lib/remote-machine-proxy.js's PROXIED_ROUTES) but must never be reachable through a reach link.
// They are listed HERE, not tagged, because the refusal is structural: an untagged row already gets
// `reach_not_allowed`, so the table is documentation + the coverage assertion's allow-list, and
// `authorize()` never reads it. Keyed exactly like PROXIED_ROUTES (`'METHOD /path'`), so the test
// can look a table entry up without re-deriving the spelling.
S.REACH_NEVER = Object.freeze({
  'POST /api/machine-self': "machine settings belong to the owner",
  'POST /api/providers/:id/login': 'provider credentials never cross a link',
  'POST /api/providers/:id/login/code': 'provider credentials never cross a link',
  // The live
  // login flow and EVERY GitHub management POST — they carry a device-login prompt, adopt a native
  // credential, start/cancel/re-run a browser sign-in, perform a credential lookup, or change this
  // machine's global account configuration. Identical policy to the two provider-login rows above: a
  // reach link is not a credential path, so these are refused structurally (an untagged row gets
  // `reach_not_allowed`) instead of being widened. The ONLY GitHub row with a reach tag is the
  // plain account LIST (read).
  'GET /api/memda/github/flows/:id': 'the live GitHub device-login prompt never crosses a link',
  'POST /api/memda/github/bindings': "changes this machine's global account configuration, never a link",
  'POST /api/memda/github/accounts/:id/disconnect': "disables this machine's own account selection, never a link",
  'POST /api/memda/github/accounts/adopt': 'adopts a native credential into this machine, never a link',
  'POST /api/memda/github/accounts/connect': 'starts a GitHub browser sign-in, never a link',
  'POST /api/memda/github/flows/:id/cancel': 'cancels a credential-bearing sign-in, never a link',
  'POST /api/memda/github/accounts/:id/reconnect': 're-runs a GitHub sign-in for a stored identity, never a link',
  'POST /api/memda/github/accounts/:id/check': 'performs a GitHub credential lookup and API call, never a link',
  // The CTM session GitHub SELECTOR. The read names a LOCAL execution context
  // this process must have resolved itself, and the write records the OWNER's desired account for
  // the next spawn -- neither is a link's to make, so a reach grant is refused on both (untagged
  // rows answer `reach_not_allowed`, exactly like the provider-login rows above). The write is
  // still reachable by the paired-machine peer bearer (its rule carries `peerControl`), which is a
  // machine credential and not a shared link.
  'GET /api/sessions/github-account': "a session's account selection is this machine's own read, never a link",
  'POST /api/sessions/:id/github-account': "records a session's account selection for its next spawn, never a link",
  // The phone's prompt-history list for a
  // box session is forwarded over the paired-machine peer bearer; a shared reach link may not read it.
  'GET /api/session/prompts': "a session's prompt history crosses only the machine peer bearer, never a link",
  'PUT /api/models/delegate-prefs': "the owner's model preferences",
  // The owner default for NEW
  // Claude lead sessions is this machine's own configuration — a shared reach link may read the box's
  // candidate rows but never write the default, so the PUT is a never-row (the GET keeps its read tag).
  'PUT /api/models/lead-default': "the owner's default model for new Claude sessions",
  'DELETE /api/models/delegate-prefs/:scope': "the owner's model preferences",
  'PUT /api/pool/config/:key/override': "the owner's pool-config override (owner configuration)",
  'DELETE /api/pool/config/:key/override': "the owner's pool-config override (owner configuration)",
  // The plugin-parity WRITES. The
  // expected set is ONE pool-config register only the OWNER may write (`PUT /api/pool/plugins/expected`,
  // lib/api/plugin-parity.js; the adapter refuses the generic override path), "adopt" seeds it from a
  // box's own report, and `fix` asks a box to reinstall it. None is a link's to make: a shared reach
  // link is refused structurally (the rows below carry no `reach` tag, so `authorize()` answers
  // `reach_not_allowed`), exactly like the pool-config override pair above. The two READS
  // (`GET /api/plugins/inventory`, `GET /api/pool/plugins`) are ordinary `read` rows and are NOT here.
  'PUT /api/pool/plugins/expected': "the owner's expected plugin set (owner configuration)",
  'POST /api/pool/plugins/expected/adopt': "seeds the owner's expected plugin set from a box's own report",
  'POST /api/pool/plugins/fix': 'asks a box to reinstall the expected plugin set',
  // The four
  // access-methods WRITES (preview/apply/confirm/rollback). They cross the peer leg today — each is in
  // lib/remote-machine-proxy.js's PROXIED_ROUTES and every route is wrapped in
  // lib/api/access-methods.js's `machineRouted` — but a SHARED reach link must never flip a box's
  // outbound-only switch, its relays or its ssh forwards, so they are listed here rather than tagged.
  // The rows (below, in this file) mirror `POST /api/machine-self` exactly: `admin` + mutation +
  // step-up 'remote' + `peerControl` + `standbyRefused`, NO `reach` tag, so `authorize()` refuses a
  // reach principal structurally (`reach_not_allowed`) and the paired-machine peer bearer — a machine
  // credential, not a link — remains the intended caller (the same class the peer row names).
  'POST /api/access-methods/preview': 'previews a change to the owner\'s own box access methods, never a link',
  'POST /api/access-methods/apply': "applies the owner's own box access methods, never a link",
  'POST /api/access-methods/confirm': "keeps the owner's own box access change, never a link",
  'POST /api/access-methods/rollback': "undoes the owner's own box access change, never a link",
  // The phone-auth
  // REPLICA pair (`GET /api/phone-auth/export`, `POST /api/phone-auth/import`) is DELIBERATELY ABSENT
  // from this table, and the property this table requires still holds — it is refused structurally,
  // which is exactly what this table documents.
  //
  // The rows (lib/auth-rules/init/02.js) carry `peerOwner` and NO `reach` tag, so `authorize()`
  // refuses a reach principal on them with `reach_not_allowed` — the same structural refusal every
  // untagged row gets, which is why the table's own header says the listing is "documentation + the
  // Coverage assertion's allow-list". This table's allow-list is `PROXIED_ROUTES` (routes that DO
  // cross the peer leg today) plus the session-selector fixture, and the phone-auth rows are not
  // proxied: they are owner-channel rows, exactly like the population-assignment pair above them,
  // which is likewise absent here. A phone DEVICE token is refused too, for a stronger reason: the
  // rows are admin + loopbackOnly + peerOwner, so a non-loopback device token is 403 `loopback_only`
  // before any handler runs, and lib/api/phone-auth.js independently refuses a non-owner principal.
});

// This file rebuilds the ONE frozen `S.HTTP_AUTH_RULES` array literal (init/02.js) with the rows whose
// POST/GET spelling is added AFTER init/02.js. Both sides append here rather than in 02.js because that
// file's literal already sits exactly on the 1,500-line cap (`tools/file-size-lint.js` rule (b); there is
// no freeze-ledger entry to raise it). This init runs after 02.js and before the module exports below,
// so rows are appended by REBUILDING the frozen array — the lookup (parts/01-rule.js `getHttpAuthRule`)
// and `listHttpAuthRules` both read `S.HTTP_AUTH_RULES` at call time, so one rebuild carrying every row
// is equivalent to having written them all inline.
//
// The two NEW owner-ask READS.
// The tuples mirror `GET /api/owner-asks` (init/02.js: `'read', false, 'never'`): a pure read of what
// is already waiting on the owner.
//   * `/status` ALSO carries `peerControl: true` — mirroring `POST /api/owner-asks/decide` — because a
//     hub forwards a status read to the OWNING machine over the peer-control leg, while `scope`
//     stays `read` and `mutation` stays false (read is broader than decide; it is never an action).
//   * `/ledger-summary` is LOCAL ONLY (no `machine=` query, never forwarded) — the plain read tuple.
//
// The owner-ask
// SEEN RECEIPT (`POST /api/owner-asks/seen`). The tuple is the one lib/auth-rules/init/02.js already
// gives the closest analogue, `POST /api/sessions/:id/attention-dismiss` — a client POSTs "I displayed
// this" state about an item that already exists:
//   * scope `respond` — the caller is ANSWERING a pending owner item, not reading or administering one
//     (the same scope `POST /api/owner-asks/decide` carries);
//   * mutation `true` — it does write (the ledger's `seen[]` row), so it must never be mistaken for a
//     read by anything that keys off `mutation`;
//   * stepUp `'never'` — the phone and the hub pages must be able to report a receipt WITHOUT a
//     step-up prompt; a receipt carries no authority, so there is nothing to confirm;
//   * `peerControl: true` — the hub forwards its other-machine items to the OWNER over the
//     peer-control leg, exactly as `/decide` and `/status` do;
//   * NO `reach` tag — deliberately. A receipt is not the owner driving anything, and this route gives the
//     forward no reach path; an untagged row refuses a shared reach link structurally
//     (`reach_not_allowed`), which is the narrower, correct answer for a bookkeeping beacon.
//
// The chrome-door
// `POST /api/chrome-door/need` row. No POST regex row in the table matches `/api/chrome-door/need`, so
// `getHttpAuthRule()` — the only reader, and it reads `S.HTTP_AUTH_RULES` at call time — finds this row
// whether it is first or last. The tuple is its sibling `/api/chrome-door/call`'s: the CLI's
// need-report ends up writing the 12 h dedupe row in lib/local-browser/need-notify.js (and deleting it
// on success), so the browser-origin gate applies. The token is OPTIONAL at the handler and the route
// carries its own 30/minute cap.
//
// The program publication hold
// that `memda_program_publication_hold` reads and the EM sets. Both rows take the owner's grant rows'
// tuple in init/02.js verbatim (`'respond', true, 'remote'`); the POST handler's own EM check
// (lib/api/program-publication-hold.js `not_em`) authorises the write, not this table.
//
// `POST /api/landing/caller-verify`,
// the mirror's own ext-caller verdict for a `land submit` run by a session CTM did not start. That shell
// holds no CTM token, so the tuple is `/api/hub-bridge/call`'s: loopbackOnly, admin, no peerControl.
//
// Lane trial: the
// trial control door `POST /api/programs/:id/trial` and the checkpoint door
// `POST /api/lane-trials/checkpoint`. They landed with no row, so the wall's null-rule fallback left
// them loopback-only (every post-wall surface has an explicit row). These rows write that
// policy down without widening it, as init/02.js's owner-question rows do: the lane door's class
// (respond / mutation / step-up remote) plus loopbackOnly. The handlers' own checks (the program's EM;
// the caller's own arm-B enrollment) authorise the write. No earlier row matches either path.
//
// The PROBE DOOR,
// `POST /api/lane-probe/run`. The caller is the `ctm-probe-mcp` stdio shim (bin/ctm-probe-mcp.js) — a
// LOCAL process on the machine that owns the checkout, reaching CTM over loopback with its own
// per-session probe token (`X-CTM-Probe-Token`, lib/lane-probe/tokens.js). That is the chrome door's
// Shape exactly, so the tuple is its sibling `POST /api/chrome-door/call`'s (init/02.js:509):
// scope `admin`, mutation true, step-up 'never', `loopbackOnly` and NO `peerControl` (a paired hub must
// never run model-written code in the owner's checkout through a machine credential). No earlier row
// matches this path, so the wall's null-rule fallback would otherwise leave it loopback-only and
// unrecorded; this row writes the policy down without widening it, as the lane-trial rows
// above do.
//
// `mutation: true` is TRUE of this route, not a copied default: a run WRITES (one `probe_receipts` row,
// the table lib/lane-probe/door.js#readBudget reads its budget from, plus the per-rev worktree), and the
// browser-origin gate that `mutation` turns on is applied by the RULE LAYER, not the handler:
// server/parts/11-authorize-ws.js:570 runs `S.authorizeRequestOrigin(req, rule, …)` for every ruled path
// before lib/api/lane-probe.js dispatches, so a cross-site fetch is refused (`fetch_site_not_allowed`)
// and a foreign Origin is refused (`origin_not_allowed`) with no handler-side check needed.
//
// Cross-origin note, identical to the chrome door: the door's identity check is the TOKEN, not this row.
// `X-CTM-Probe-Token` is a custom header, so a cross-origin browser `fetch` would need a CORS preflight
// the server never grants; the `Sec-Fetch-Site: cross-site` refusal plus the Origin allowlist close the
// simple-request path, while lib/transport-security.js deliberately admits an Origin-LESS non-browser
// client (`originState.state === 'absent'` -> ok) — which is exactly what the shim is. Same
// justification chain as `/api/chrome-door/call`: loopback socket peer + per-route token, origin-gated
// by the rule layer, no peer leg.
//
// The box-local
// DECLINE door `POST /api/permissions/decline {row}` — it records the owner's per-Mac refusal in the local
// ledger, and nothing about it crosses a link. The tuple is `POST /api/permissions/check`'s VERBATIM
// (init/02.js: `'admin', true, 'remote', { loopbackOnly: true }`).
//
// This ONE row is PREPENDED below, not appended with the rows that follow, and that is load-bearing:
// `getHttpAuthRule()` (parts/01-rule.js:59-69) returns the FIRST row whose method matches, and init/02.js's
// dashboard catch-all — `prule.regex('POST', /^\/api\/(?:prompts?|…|permissions|…)(?:\/|$)/, 'admin', true,
// 'remote')`, the row at init/02.js:1319 — matches this path and carries NO `loopbackOnly`. Appended, like
// every other row in this file, that catch-all would shadow this row and the door would resolve to a plain
// remote `admin` write: a real widening, and the opposite of the loopback-only tuple the card, the hub and
// the setup page need. An exact-path row can only ever be returned for its own path, so being FIRST is
// unobservable to every other route — a scan for any other path skips this row (parts/01-rule.js:65 tests
// `r.path === pathname` for an exact row).
S.HTTP_AUTH_RULES = Object.freeze([
  prule.exact('POST', '/api/permissions/decline', 'admin', true, 'remote', { loopbackOnly: true }),
  ...S.HTTP_AUTH_RULES,
  // MDM PPPC: the IT-admin profile download
  // `GET /api/mdm/pppc/profile?machine=&fingerprint=` -- a pure read of the hub's merged owner-ask view
  // plus the shared PPPC builder; stores and pushes nothing. `read` scope, no step-up, like the owner-asks
  // inbox GET. NOT loopbackOnly: the hub UI downloads it from a browser on another machine. The handler
  // enforces the owner gate itself (`ownerAuthOf`, 403 owner_required). Here, not init/02.js, because
  // that literal sits on the 1,500-line cap; no earlier row matches /api/mdm/*, so order is unobservable.
  prule.exact('GET', '/api/mdm/pppc/profile', 'read', false, 'never'),
  // The owner's "Grant automatically"
  // push `POST /api/mdm/pppc/push` -- it runs the sync job's group logic and enqueues a profile. The
  // tuple is `POST /api/owner-asks/decide`'s scope/mutation/step-up VERBATIM (`respond`, mutation true,
  // step-up `remote`), narrowed only by dropping that row's `reach`/`peerControl` flags: the hub pushes
  // to NanoMDM ITSELF (no peer leg, no reach link), exactly like the GET row above, and the handler
  // enforces the owner gate (`ownerAuthOf`, 403 owner_required).
  prule.exact('POST', '/api/mdm/pppc/push', 'respond', true, 'remote'),
  // The desktop-browser
  // owner credential — the coordinator ISSUES (desktop-pairing) and VERIFIES (desktop-token/verify).
  // These seven rows moved here from init/02.js, whose literal sits on the 1,500-line cap, exactly as
  // the owner-ask/chrome-door/lane rows below did. RULE ORDER IS SAFE: `getHttpAuthRule()`
  // (parts/01-rule.js:59-69) returns the FIRST row whose method matches, and NO row in init/01.js or
  // init/02.js matches any `/api/auth/desktop-*` path — there is no `/api/auth/...` regex row at all,
  // so nothing earlier can shadow these and their position in the table is not observable.
  //
  // The three CARRIER rows carry `peerControl: true` for exactly the class the pool bearer is for (a
  // machine-to-machine call the page's box relays): the issuing/polling/verifying caller IS a proven
  // pool machine or the coordinator's own loopback — the handler enforces `auth.proven`, which a
  // rule row cannot express. `admin` scope is what admits the coordinator's own loopback (loopback
  // holds every scope but never `peer-control`).
  prule.exact('POST', '/api/auth/desktop-pairing', 'admin', true, 'remote', { peerControl: true }),
  prule.regex('POST', /^\/api\/auth\/desktop-pairing\/[^/]+\/poll$/, 'admin', true, 'remote', { peerControl: true }),
  prule.exact('POST', '/api/auth/desktop-token/verify', 'admin', true, 'remote', { peerControl: true }),
  // The owner's phone reads the pending list and taps approve/deny: the SAME principal class as the
  // phone pairing rows in init/02.js (a paired device), but deliberately NOT loopbackOnly — the phone
  // is a remote device, and the handler requires an owner-proven caller (a phone device token or a
  // Microsoft owner session), refusing loopback, the pool bearer and a desktop token.
  prule.exact('GET', '/api/auth/desktop-pairing/pending', 'respond', false, 'never'),
  prule.regex('POST', /^\/api\/auth\/desktop-pairing\/[^/]+\/(?:approve|deny)$/, 'respond', true, 'never'),
  // The page's OWN machine: start/finish a pairing over its loopback page, exactly like the
  // phone-access rows in init/02.js (loopbackOnly, never reachable from a peer, a relay or the pool
  // bearer).
  prule.exact('POST', '/api/auth/desktop-pairing/start', 'admin', true, 'never', { loopbackOnly: true }),
  prule.regex('POST', /^\/api\/auth\/desktop-pairing\/[^/]+\/complete$/, 'admin', true, 'never', { loopbackOnly: true }),
  // The loopback AUTO-CLAIM door. The
  // design names its class as "loopbackOnly, method POST, scope none (the proof is the handler's)"; the
  // constructors require an ALL_SCOPES member, so it takes the SAME tuple its sibling loopbackOnly
  // writes do (`/desktop-pairing/start`, `/desktop-pairing/:id/complete`): `admin` (loopback holds every
  // scope, and the handler's own proof — not this table — is the real admission), `mutation:
  // true` (it mints a credential row, so the browser-origin gate must run), step-up 'never', and
  // `loopbackOnly`. NO `peerControl` — a paired machine or the pool bearer must never mint a local
  // browser's credential; the handler's own proof is the only path to a row.
  prule.exact('POST', '/api/auth/desktop-browser/claim', 'admin', true, 'never', { loopbackOnly: true }),
  // The presence-approve path
  // carries TWO roles on ONE URL — the page's own loopback machine signs with its enclave key, and the
  // coordinator verifies that signature against its enrolled key. The rule layer cannot split a single
  // path, so the row admits BOTH classes exactly as the poll/create rows do (`admin` scope admits the
  // coordinator's own loopback, which holds every scope but never `peer-control`; `peerControl:true`
  // admits a proven pool machine) and lib/desktop-pairing-api.js#desktopPairingPresenceApprove enforces
  // the role split. `stepUp:'remote'` matches the poll row: a peer caller is the machine class the
  // harness never asks for a fresh login; a loopback page is not remote, so no step-up applies.
  prule.regex('POST', /^\/api\/auth\/desktop-pairing\/[^/]+\/presence-approve$/, 'admin', true, 'remote', { peerControl: true }),
  // The owner's revoke door for a machine's enrolled presence key. Same
  // owner-proven class as the phone approve/deny rows (a paired phone device token or a Microsoft owner
  // session); the handler refuses loopback, the pool bearer and a desktop cookie, so a page can never
  // revoke the very gate that would admit it.
  prule.regex('POST', /^\/api\/auth\/desktop-presence-keys\/[^/]+\/revoke$/, 'respond', true, 'never'),
  prule.exact('GET', '/api/owner-asks/status', 'read', false, 'never', { peerControl: true }),
  prule.exact('GET', '/api/owner-asks/ledger-summary', 'read', false, 'never'),
  prule.exact('POST', '/api/owner-asks/seen', 'respond', true, 'never', { peerControl: true }),
  prule.exact('POST', '/api/chrome-door/need', 'admin', true, 'never', { loopbackOnly: true }),
  prule.regex('GET', /^\/api\/programs\/[^/]+\/publication-hold$/, 'respond', true, 'remote'),
  prule.regex('POST', /^\/api\/programs\/[^/]+\/publication-hold$/, 'respond', true, 'remote'),
  prule.exact('POST', '/api/lane-probe/run', 'admin', true, 'never', { loopbackOnly: true }),
  prule.exact('POST', '/api/lane-probe/related', 'admin', true, 'never', { loopbackOnly: true }),
  prule.exact('POST', '/api/landing/caller-verify', 'admin', true, 'never', { loopbackOnly: true }),
  prule.regex('POST', /^\/api\/programs\/[^/]+\/trial$/, 'respond', true, 'remote', { loopbackOnly: true }),
  prule.exact('POST', '/api/lane-trials/checkpoint', 'respond', true, 'remote', { loopbackOnly: true }),
  // The
  // THREE usage-limit routes. They live here, not init/02.js, because that file's literal is on the
  // 1,500-line cap. Each mirrors an existing row's class:
  //   * the GET mirrors GET /api/providers/login-state (init/02.js:788) — a plain `read`, no mutation,
  //     never steps up, `reach: 'read'`, `peerControl` (the hub forwards a box's episode list over the
  //     peer bearer). No raw identity ref crosses it: the service renders a display label.
  //   * the two writes mirror POST /api/sessions/:id/queue-send (init/02.js:103) — the automated-input-
  //     into-a-session class: `respond`, mutation true, step-up 'remote', `reach: 'drive'`,
  //     `peerControl`. The resume POST types the resumer's guarded keys and the label PUT stores a
  //     display-only preference; neither is a read, so both take the same action class.
  prule.exact('GET', '/api/usage-limit/episodes', 'read', false, 'never', { reach: 'read', peerControl: true }),
  prule.regex('POST', /^\/api\/usage-limit\/episodes\/[^/]+\/resume$/, 'respond', true, 'remote', { reach: 'drive', peerControl: true }),
  prule.regex('PUT', /^\/api\/usage-limit\/accounts\/[^/]+\/label$/, 'respond', true, 'remote', { reach: 'drive', peerControl: true }),
  // The credential-
  // group routes (lib/api/pool-credentials.js). They live here, not init/02.js, because that file's
  // literal is on the 1,500-line cap. The two PEER rows mirror the /api/pool/config pair exactly
  // (`read`/never and `respond`+mutation+step-up 'remote', both `peerControl: true`), because the hub
  // dials a member's snapshot and pushes envelopes over the SAME peer-control leg; neither is
  // `reach`-tagged, so a shared reach link is refused structurally — credentials never cross a link.
  //   * `POST /api/pool/credentials/forget` is the hub's call to a LEAVING member before rotate
  //     (lib/api/machine-directory-pairing.js), which travels the peer-control leg, so it carries the
  //     same respond/mutating/remote + peerControl tuple.
  //   * the two OWNER rows (status read, share switch) are ordinary owner surface: no peerControl (the
  //     owner's browser is the caller, never a machine leg) and no step-up — turning a switch on "asks
  //     for nothing".
  prule.exact('GET', '/api/pool/credentials', 'read', false, 'never', { peerControl: true }),
  prule.exact('PUT', '/api/pool/credentials', 'respond', true, 'remote', { peerControl: true }),
  prule.exact('GET', '/api/pool/credentials/status', 'read', false, 'never'),
  prule.exact('PUT', '/api/pool/credentials/share', 'respond', true, 'never'),
  prule.exact('POST', '/api/pool/credentials/forget', 'respond', true, 'remote', { peerControl: true }),
  // The daily
  // disk reaper's HTTP surface (lib/api/disk-reaper.js; the status/run/alarm routes are not
  // registered yet — these rows write the policy down ahead of them, exactly as the GitHub/lane-trial
  // rows above did). They live here, not init/02.js, because that file's literal is on the 1,500-line
  // cap; `getHttpAuthRule`/`listHttpAuthRules` read `S.HTTP_AUTH_RULES` at call time, so appending here
  // is equivalent to writing them inline (see the file header).
  //   * ownership/status are the plain `read` class — the same tuple as the
  //     /api/worktrees LIST row (init/02.js:1260) minus its `reach`/`peerControl` flags: a local read of
  //     paths and liveness, never forwarded, so neither is a PROXIED_ROUTES/REACH_NEVER row.
  //   * run/alarm-check are the `admin` writes. `mutation: true` is TRUE of both, not a
  //     copied default: run spawns the reaper (a detached child that removes worktrees) and alarm-check
  //     dispatches a disk_low notification, so both must take the browser-origin gate
  //     (tests/auth-rules-mutation-census.test.js). Both are `loopbackOnly` — the
  //     SAME tuple POST /api/lane-probe/run uses (:158) — because a remote caller must not be able to
  //     spawn a removal process or a push storm on the owner's box; the reaper CLI
  //     and the dev web UI both reach them locally, so the gate costs
  //     nothing they need. stepUp is the retired-and-inert admin default.
  prule.exact('GET', '/api/disk-reaper/ownership', 'read', false, 'never'),
  prule.exact('GET', '/api/disk-reaper/status', 'read', false, 'never'),
  prule.exact('POST', '/api/disk-reaper/run', 'admin', true, 'never', { loopbackOnly: true }),
  prule.exact('POST', '/api/disk-reaper/alarm-check', 'admin', true, 'never', { loopbackOnly: true }),
  // The plugin-parity routes. They
  // live here, not init/02.js, because that file's literal is on the 1,500-line cap; `getHttpAuthRule`/
  // `listHttpAuthRules` read `S.HTTP_AUTH_RULES` at call time, so appending here is equivalent to
  // writing them inline (see the file header). The rows are written for ALL FIVE routes the work
  // package names, including the three whose handlers land later (`GET /api/pool/plugins` and
  // `POST /api/pool/plugins/fix`), exactly as the GitHub/lane-trial rows above did.
  //   * the two READS are the plain `read` class: the local plugin inventory
  //     (lib/api/plugins-inventory.js) and the pool-wide drift view. Neither is
  //     `reach`-tagged (so a shared reach link is refused structurally) and neither is forwarded —
  //     they are NOT PROXIED_ROUTES/REACH_NEVER rows.
  //   * the three WRITES are `respond` + `mutation: true` — the class every state-changing browser
  //     route takes (tests/auth-rules-mutation-census.test.js) — and `loopbackOnly`, because only the
  //     owner on the box the dashboard is served from may write the pool's expectation, seed it from a
  //     box's report, or ask a box to reinstall it (lib/api/plugin-parity.js re-proves the owner
  //     principal, so a pool/machine/reach credential is refused `owner_required` even where the wall's
  //     loopback leg admits it). All three are REACH_NEVER rows (init/03.js above).
  //   * Part C: the Fix row ALSO carries `peerOwner: true`, so the owner machine channel can dial
  //     it with the pool peer bearer from a non-loopback socket and the TARGET box runs its OWN
  //     reconcile (lib/api/plugin-parity.js re-reads the row through `peerOwnerContextFor`, so the
  //     handler and the wall agree on exactly this route). The tuple is otherwise unchanged; the two
  //     expected-set writes stay owner-loopback-only.
  prule.exact('GET', '/api/plugins/inventory', 'read', false, 'never'),
  prule.exact('GET', '/api/pool/plugins', 'read', false, 'never'),
  prule.exact('PUT', '/api/pool/plugins/expected', 'respond', true, 'never', { loopbackOnly: true }),
  prule.exact('POST', '/api/pool/plugins/expected/adopt', 'respond', true, 'never', { loopbackOnly: true }),
  prule.exact('POST', '/api/pool/plugins/fix', 'respond', true, 'never', { loopbackOnly: true, peerOwner: true }),
  // The four
  // access-methods WRITES. They live here, not init/02.js, whose literal is on the 1,500-line cap.
  // The class is `POST /api/machine-self`'s EXACTLY (init/02.js:246) — the sibling "this machine's own
  // settings over the peer leg" write, read it; do not invent a weaker class:
  //   * scope `admin`, mutation `true` — the browser-origin gate must run (tests/auth-rules-mutation-
  //     census.test.js), and mutating is TRUE of all four (preview is a pure read of the projection but
  //     it shares the write route's body/answer shape and its 500 on an unwired adapter; the two flag
  //     writes and the ledger rollback are the real mutations);
  //   * step-up 'remote' (the retired-and-inert positional value the sibling carries);
  //   * `peerControl: true` — a hub drives a REMOTE box over the ?machine= peer bearer, exactly like
  //     machine-self (lib/api/access-methods.js wraps each route in the same `machineRouted`);
  //   * `standbyRefused: true` — flipping a box's listeners/relays/forwards is an owner write that a
  //     coordinator-owned standby must refuse, the same guard machine-self carries;
  //   * NO `reach` tag — a shared reach link must never flip a box's outbound-only switch (the
  //     REACH_NEVER rows above). No earlier row matches `/api/access-methods/*`, so the position in
  //     the table is not observable (`getHttpAuthRule` reads `S.HTTP_AUTH_RULES` at call time).
  prule.exact('POST', '/api/access-methods/preview', 'admin', true, 'remote', { peerControl: true, standbyRefused: true }),
  prule.exact('POST', '/api/access-methods/apply', 'admin', true, 'remote', { peerControl: true, standbyRefused: true }),
  prule.exact('POST', '/api/access-methods/confirm', 'admin', true, 'remote', { peerControl: true, standbyRefused: true }),
  prule.exact('POST', '/api/access-methods/rollback', 'admin', true, 'remote', { peerControl: true, standbyRefused: true }),
  // The peer-traffic ledger READ (GET /api/traffic/peer-ledger,
  // lib/api/peer-traffic-ledger.js). It lives here, not init/02.js, whose literal is on the
  // 1,500-line cap. The class is the plain `read` tuple `/api/machines` (init/02.js:153) and
  // `/api/disk-reaper/status` (:314) carry: an owner-authenticated read of the local machine's own
  // traffic accounting, `mutation: false` (no browser-origin gate), no step-up, and NO `reach`/
  // `peerControl` tag — a shared reach link or a pool peer has no business reading it, so neither flag
  // is set. Position in the table is not observable (`getHttpAuthRule` reads `S.HTTP_AUTH_RULES` at
  // call time; see the file header).
  prule.exact('GET', '/api/traffic/peer-ledger', 'read', false, 'never'),
  // The sharp-rise / pre-cap alert DISMISS (POST /api/traffic/alert-dismiss,
  // lib/api/relay-traffic-alert.js). Same principal and scope class as the ledger read beside it —
  // an owner-authenticated action on this machine's own traffic accounting — but `mutation: true`
  // because it writes the server-side dismissal store (`<dataDir>/relay-traffic-dismissals.json`),
  // so the browser-origin / Sec-Fetch-Site gate runs (the tuple `/api/debug/screen-probe` and the
  // auth-receipt rows carry). No step-up (a card dismissal carries no authority) and NO `reach`/
  // `peerControl` tag: a shared reach link or a pool peer has no business hiding this machine's
  // alert, so neither flag is set. Position in the table is not observable (`getHttpAuthRule` reads
  // `S.HTTP_AUTH_RULES` at call time; see the file header).
  prule.exact('POST', '/api/traffic/alert-dismiss', 'read', true, 'never'),
  // The real-life approvals door — the same class as the session-ask rows in init/02.js
  // verbatim (mutations scope `respond` + mutation true + step-up 'remote', reads plain `read`). It
  // lives HERE, not init/02.js, because that literal sits on the 1,500-line cap (tools/file-size-lint.js
  // rule (b)); appending here is unobservable — no earlier row (not 02.js's dashboard catch-all, whose
  // alternation has no `real-life`) matches `/api/real-life/*`, so `getHttpAuthRule` resolves each of
  // these three rows exactly as if they were inline (it reads `S.HTTP_AUTH_RULES` at call time).
  // Every handler enforces the runtime bearer itself, and what authorises a write is the BASIS the
  // handler checks (the owner's own words carrying approval intent, or an active program ruling), never
  // this table.
  prule.exact('POST', '/api/real-life/approvals', 'respond', true, 'remote'),
  prule.regex('GET', /^\/api\/real-life\/approvals\/[^/]+$/, 'read', false, 'never'),
  prule.regex('POST', /^\/api\/real-life\/approvals\/[^/]+\/revoke$/, 'respond', true, 'remote'),
]);

S.__module.exports = {
  ALL_SCOPES: S.ALL_SCOPES,
  PEER_CONTROL_SCOPE,
  HTTP_AUTH_RULES: S.HTTP_AUTH_RULES,
  WS_AUTH_RULES: S.WS_AUTH_RULES,
  REACH_NEVER: S.REACH_NEVER,
  authorize: prule.authorize,
  getHttpAuthRule: prule.getHttpAuthRule,
  getWsAuthRule: prule.getWsAuthRule,
  hasPeerControlScope: prule.hasPeerControlScope,
  hasScope: prule.hasScope,
  listHttpAuthRules: prule.listHttpAuthRules,
  listWsAuthRules: prule.listWsAuthRules,
};