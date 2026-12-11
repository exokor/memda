'use strict';
// @test-inputs: ../lib/auth-rules.js ../lib/auth-context.js ../lib/remote-machine-link.js ../lib/remote-session-forward.js ../lib/review-owner-route.js ../../shared/request-provenance.js ../lib/auth-rules/ ../lib/api/hub-role.js ../lib/owner-machine-channel.js ../lib/remote-machine-link/

// The two enforcement tests for the Remote Machine Hub's peer-control capability.
//
//   (1) peer-control scope allowlist — the set of rules a peer-control identity satisfies is EXACTLY
//       peer-control allowlist plus the relay additions (see PEER_CONTROL_WS_TYPES) plus the
//       `peerOwner` owner-channel rows (PEER_OWNER_HTTP_ROUTES); the failure names the extra/missing
//       rule.
//   (2) forwarded-marker refusal matrix — the relay shape (loopback socket + a proxy-forwarding
//       marker) authenticates as the peer it presents or not at all; it is never trusted as loopback.
//
// Everything here runs through the REAL pipeline pieces: packages/shared/request-provenance.js's
// isLoopbackRequest() (never re-implemented) feeds lib/auth-context.js's resolveAuthContext(), whose
// result is checked against lib/auth-rules.js's real rule tables. No server, no port, no db — this
// stays a unit-tier file. The env peer secret is passed as the explicit `env` argument
// resolveAuthContext already accepts. The phone-ingress cases live in
// peer-control-auth-phone-ingress.test.js (they need lib/machine-pool.js's process singleton).

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const {
  ALL_SCOPES,
  HTTP_AUTH_RULES,
  PEER_CONTROL_SCOPE,
  WS_AUTH_RULES,
  authorize,
  getHttpAuthRule,
  getWsAuthRule,
} = require('../lib/auth-rules');
// The SERVER boundary for the image-upload route is exercised through the SAME real pipeline pieces
// peer-control-auth.01.test.js uses — packages/shared/request-provenance.js's isLoopbackRequest() feeds
// lib/auth-context.js's resolveAuthContext(), whose result is judged by lib/auth-rules.js's real
// rule tables. No server, no port, no db.
const { isLoopbackRequest } = require('@memda/shared/request-provenance');
const { resolveAuthContext } = require('../lib/auth-context');
// The TARGET-side owner rows the owner machine channel dials once the `*.localhost` forward is gone. They
// carry `peerOwner: true` (lib/auth-rules/init/02.js), which — like `peerControl` — makes the pool
// peer bearer reach them from a non-loopback socket, so they join the reach this test pins. Kept as
// literals here, never derived from lib/auth-rules.js (the file's own rule).
const PEER_OWNER_HTTP_ROUTES = [
  ['POST', '/api/hub-role/preflight'], ['PUT', '/api/hub-role'], ['GET', '/api/hub-role/operations/op-1'],
  ['PUT', '/api/machine-responsibilities/memory-home'], ['GET', '/api/population-assignment'], ['PUT', '/api/population-assignment'],
  // The coordinator switch's participant verbs the owner channel dials…
  ['PUT', '/api/coordinator-switch/claim'], ['DELETE', '/api/coordinator-switch/claim/switch-2'],
  ['PUT', '/api/coordinator-switch/fence'], ['POST', '/api/coordinator-switch/rehome'],
  ['GET', '/api/coordinator-switch/capacity'], ['GET', '/api/coordinator-switch/facts'],
  // …and the memory-home ceremony's two responsibility MOVES.
  ['PUT', '/api/machine-responsibilities/memory-home/move'],
  ['PUT', '/api/machine-responsibilities/fleet-updates/move'],
  ['GET', '/api/phone-auth/export'], // the relay follows the coordinator: owner channel only, peerOwner, not peerControl
  ['POST', '/api/phone-auth/import'],
  // The owner's Fix for a PEER box — the owner channel dials it, so the PEER's own handler reads a proven owner caller (loopbackOnly + peerOwner).
  ['POST', '/api/pool/plugins/fix'],
];
// The identity PROBE row (GET /api/instance/manifest) is the one lib/peer-identity.js
// verifyOriginIdentity dials with the pool bearer from EVERY ingress — a hand-kept literal in the
// tables below (never derived from production).

// The Memda HTTP protocol root: a stable route prefix, not a repository path. Composed from here so
// no test literal spells it as a directory. `..._RE` is the same root escaped for the regex rows:
// ONE escaped slash per slash, the exact runtime form these keys are compared against —
// `rule.path.source` (`publicRule` in lib/auth-rules.js) as recorded in lint/route-golden.json —
// never two.
const MEMDA_API = '/api/memda';
const MEMDA_API_RE = MEMDA_API.replace(/\//g, '\\/');
// A `peerOwner` row passes ONLY for a PROVEN caller whose proven id is an owner machine (`isOwnerMachine` = this box, or the pool
// coordinator). These tests only exercise `authorize`/`ownerContextFor`, so the proven owner is built
// directly. `ownedByThisMachine` makes `isOwnerMachine(OWNER_PEER_ID)` true through the ONE test-only
// seam lib/peer-identity.js already exports (no test edits the identity module).
// The self-id test seam lives in the LEAF core (lib/peer-sign.js), so this test adds no roster/db
// closure to its require graph (the override it sets is read by lib/peer-identity.js's `_selfInstanceId`).
const peerIdentity = require('../lib/peer-sign');
const OWNER_PEER_ID = 'hub-owner-1';
test.before(() => { peerIdentity._setProbeSelfInstanceIdForTests(() => OWNER_PEER_ID); });
test.after(() => { peerIdentity._setProbeSelfInstanceIdForTests(null); });
function request({ headers = {}, remoteAddress = '203.0.113.9' } = {}) {
  return {
    method: 'GET',
    url: '/ws',
    headers: { host: 'box.example:3456', ...headers },
    socket: { remoteAddress },
  };
}
// The owner channel over a NON-.localhost transport. `.localhost` is byte-for-byte unchanged and sends NO credential; a non-.localhost row URL the POOL ROSTER holds is
// a `direct` channel presenting the pool peer headers from the ONE builder; a URL outside the roster
// builds no channel at all. Every switch route must work over `direct` too.
const SWITCH = { target: 'box-b', self: 'hub-1' };
const PEER_BUILDER = (env, deps) => ({ authorization: 'Bearer ctmpool1_test', 'x-ctm-sync-peer': deps.instanceId });
function recordingHttp() {
  const { EventEmitter } = require('node:events');
  const calls = [];
  return { calls, httpRequest: (options, cb) => {
    calls.push(options);
    const req = new EventEmitter();
    req.write = () => {}; req.destroy = () => {};
    req.end = () => {
      const res = new EventEmitter();
      res.statusCode = 200; res.complete = true;
      cb(res); res.emit('data', Buffer.from('{"ok":true}')); res.emit('end');
    };
    return req;
  } };
}
const ownerChannel = require('../lib/owner-machine-channel');
// Moved verbatim from tests/auth-rules.test.js (frozen at its file-size cap) when the cross-box review
// rows joined the peerControl table.
test('the peerControl rows keep their scope/mutation/step-up', () => {
  const { listHttpAuthRules, listWsAuthRules } = require('../lib/auth-rules');
  const httpPeerControl = [
    // [method, pathname, scope, mutation, stepUp]
    ['GET', '/api/projects', 'read', false, 'never'],
    // The box's access-methods descriptor — a peer READ, the exact tuple of GET /api/access/status below (flag only).
    ['GET', '/api/access-methods', 'read', false, 'never'],
    // The four access-methods WRITES — the paired hub drives a
    // box's methods with the peer bearer, so each is flag-only on POST /api/machine-self's tuple
    // (admin + mutation + step-up 'remote' + peerControl + standbyRefused; no reach tag).
    ['POST', '/api/access-methods/preview', 'admin', true, 'remote'],
    ['POST', '/api/access-methods/apply', 'admin', true, 'remote'],
    ['POST', '/api/access-methods/confirm', 'admin', true, 'remote'],
    ['POST', '/api/access-methods/rollback', 'admin', true, 'remote'],
    ['GET', '/api/path-suggest', 'read', false, 'never'],
    ['POST', '/api/path-status', 'read', true, 'never'], // mutation for the browser-origin gate (create-intent lease)
    ['GET', '/api/recent-sessions', 'read', false, 'never'],
    // With a box selected, Recent's search and single-click review run ON that box over the same peer leg as
    // the recent-sessions row above — flag-only retags, `read`/never for every other caller.
    ['GET', '/api/sessions/search', 'read', false, 'never'],
    ['GET', '/api/session/messages', 'read', false, 'never'],
    // The phone's box reach: flag-only retags.
    ['GET', '/api/session/prompts', 'read', false, 'never'],
    ['POST', '/api/sessions/s-1/attention-dismiss', 'respond', true, 'never'],
    // The fleet conversations leg + one view.
    ['GET', '/api/conversations', 'read', false, 'never'],
    ['GET', '/api/conversations/0123abcd-0000-4000-8000-0123456789ab', 'read', false, 'never'],
    ['GET', '/api/providers/login-state', 'read', false, 'never'],
    // The hub forwards a sign-in to the box that must run it, so the two POSTs are flag-only retags.
    ['POST', '/api/providers/claude/login', 'admin', true, 'remote'],
    ['POST', '/api/providers/claude/login/code', 'admin', true, 'remote'],
    ['GET', '/api/sessions/s-1/transcripts', 'read', false, 'never'],
    ['GET', '/api/worktrees', 'read', false, 'never'],
    ['POST', '/api/worktrees/create', 'create', true, 'remote'],
    ['POST', '/api/sessions/s-1/park', 'admin', true, 'remote'],
    ['POST', '/api/sessions/s-1/wake', 'admin', true, 'remote'],
    ['POST', '/api/sessions/s-1/revive', 'admin', true, 'remote'],
    ['POST', '/api/sessions/s-1/pin', 'admin', true, 'remote'],
    ['GET', '/api/worktrees/create-jobs/11111111-2222-4333-8444-555555555555', 'read', false, 'never'],
    ['POST', '/api/worktrees/create-jobs/11111111-2222-4333-8444-555555555555/cancel', 'admin', true, 'remote'], ['POST', '/api/owner-asks/decide', 'respond', true, 'remote'], ['GET', '/api/owner-asks/status', 'read', false, 'never'], ['POST', '/api/owner-asks/seen', 'respond', true, 'never'], // owner-asks decide; the status read; the seen receipt (bookkeeping, no step-up)
    // Remote-session image upload.
    ['GET', '/api/sessions/s-1/image-drafts', 'read', false, 'never'],
    ['GET', '/api/sessions/s-1/image-drafts/att-1/content', 'read', false, 'never'],
    ['POST', '/api/sessions/s-1/image-drafts', 'respond', true, 'remote'],
    ['PUT', '/api/sessions/s-1/image-drafts/att-1', 'respond', true, 'remote'],
    ['DELETE', '/api/sessions/s-1/image-drafts', 'respond', true, 'remote'],
    ['DELETE', '/api/sessions/s-1/image-drafts/att-1', 'respond', true, 'remote'],
    ['POST', '/api/sessions/s-1/image-drafts/att-1/delivery', 'respond', true, 'remote'],
    ['POST', '/api/sessions/s-1/image-drafts/att-1/freeze', 'respond', true, 'remote'],
    ['POST', '/api/sessions/s-1/image-drafts/att-1/submit', 'respond', true, 'remote'],
    ['POST', '/api/sessions/s-1/image-drafts/att-1/retry', 'respond', true, 'remote'],
    // Remote agent skills: the box-side bundle ingress the hub pushes to.
    ['POST', '/api/agent-bundles/missing', 'admin', true, 'remote'],
    // The batch blob leg — the same tuple as the per-blob PUT below, because it writes the same store the same way.
    ['POST', '/api/agent-bundles/blobs', 'admin', true, 'remote'],
    ['PUT', '/api/agent-bundles/blobs/0000000000000000000000000000000000000000000000000000000000000000', 'admin', true, 'remote'],
    ['PUT', '/api/agent-bundles/manifests/sha256:0000000000000000000000000000000000000000000000000000000000000000', 'admin', true, 'remote'],
    // Remote agent skills, the return path — the hub reads the box's own skill
    // inventory. Same identity and scope as the three ingress rows above, but it is a READ: no
    // mutation, no step-up (tests/auth-stepup-matrix.test.js lists only peer-control MUTATIONS).
    ['GET', '/api/agent-skills/inventory', 'admin', false, 'never'],
    // The bundle capabilities read — same tuple as have-tree.
    ['GET', '/api/agent-bundles/capabilities', 'admin', false, 'never'],
    // The box answers what IT can reach, to the paired hub asking with the peer bearer. A READ — and the row must sit
    // ABOVE the /^\/api\/models/ catch-all, which carries no peerControl (asserted below).
    ['GET', '/api/models/availability', 'admin', false, 'never'],
    // The BOX end of "Remove from <box>" — the paired hub asks THIS machine to delete its own route rows. A MUTATION, same tuple as
    // POST /api/agent-skills/retire (the caller is the hub's peer bearer).
    ['POST', '/api/models/remove', 'admin', true, 'remote'],
    // The BOX end of "Use on <box>" — the same peer MUTATION family, and the one peer row whose body
    // carries a credential (ONE route's key, by the user's explicit click; never a bulk export).
    ['POST', '/api/models/import', 'admin', true, 'remote'],
    // The hub forwards the picker's four lead-model calls of a MIRROR session to the box that owns it — flag-only retags,
    // exactly like the lifecycle rows above (the human's step-up happens on the HUB route).
    ['POST', '/api/sessions/s-1/lead-model', 'admin', true, 'remote'],
    ['GET', '/api/sessions/s-1/lead-model/options', 'read', false, 'never'],
    ['GET', '/api/sessions/s-1/lead-model/request', 'read', false, 'never'],
    ['DELETE', '/api/sessions/s-1/lead-model/request', 'admin', true, 'remote'],
    // The box-owned child-transcript routes — the two review reads and the native
    // clear cutoff — plus the body-keyed "Clear N finished" retire row. Flag-only retags.
    ['GET', '/api/sessions/s-1/native-subagents/claude%3Aabc/messages', 'read', false, 'never'],
    ['GET', '/api/sessions/s-1/worker-transcript/messages', 'read', false, 'never'],
    ['POST', '/api/sessions/s-1/native-subagents/clear', 'respond', true, 'never'],
    ['POST', '/api/sessions/workers/retire', 'respond', true, 'never'],
    // Image-ref recording is session-scoped in its path so it forwards to the box that owns a MIRROR
    // session's draft — a flag-only retag: respond + no step-up is the tuple every other caller saw.
    ['POST', '/api/sessions/s-1/image-refs', 'respond', true, 'never'],
    ['POST', '/api/sessions/s-1/images', 'respond', true, 'remote'], ['POST', '/api/sessions/s-1/queue-send', 'respond', true, 'remote'], // queued images and low-connectivity sends reach the box
    // The phone's reply to a box session: flag-only retags; every other caller keeps the same tuple.
    ['POST', '/api/remote/messages', 'respond', true, 'never'],
    ['GET', '/api/remote/submissions', 'read', false, 'never'],
    ['POST', '/api/mobile/attachments/upload', 'respond', true, 'never'],
    // The session image serve is a peer READ — the exact tuple of the image-draft content GET above.
    // HEAD is its own row because the rule table matches the method exactly (as measured).
    ['GET', '/api/sessions/s-1/images/ab.webp', 'read', false, 'never'],
    ['HEAD', '/api/sessions/s-1/images/ab.webp', 'read', false, 'never'],
    // A BOX-owned session's rename/star is forwarded to the box's own route — flag-only retags.
    ['POST', '/api/sessions/rename', 'respond', true, 'never'],
    ['POST', '/api/session/star', 'admin', true, 'remote'],
    // The hub's owner resolver forwards a session-memory read to the member that owns the session.
    // Flag-only retags
    // (`read`/false/never, the pre-change tuple for every other caller); `health` is NOT retagged —
    // the old combined regex is split into this flagged pair plus a plain exact health row.
    ['GET', '/api/ctm/session-memory/context', 'read', false, 'never'],
    ['GET', '/api/ctm/session-memory/search', 'read', false, 'never'],
    // Cross-box document review: flag-only review rows — scope/mutation/step-up are exactly the catch-alls' tuples for every other caller.
    ['GET', '/api/reviews/document', 'read', false, 'never'],
    ['GET', '/api/reviews/tree', 'read', false, 'never'],
    ['GET', '/api/reviews/7/compose', 'read', false, 'never'],
    ['GET', '/api/reviews/file-preview-scope', 'read', false, 'never'],
    ['GET', `/api/reviews/file-preview-resource/${'0'.repeat(32)}/style.css`, 'read', false, 'never'],
    ['POST', '/api/reviews/document-review', 'respond', true, 'remote'],
    ['POST', '/api/reviews/7/comments', 'respond', true, 'remote'],
    ['PUT', '/api/reviews/file', 'respond', true, 'remote'],
    ['DELETE', '/api/reviews/7', 'admin', true, 'remote'],
    ['PUT', '/api/review-comments/7', 'respond', true, 'remote'],
    ['DELETE', '/api/review-comments/7', 'respond', true, 'remote'],
    // The TARGET half of the box-to-box relay — admin, mutating, and permanently no step-up for the peer bearer (the tuple
    // is the neighbouring mutation class; the peer machine cannot run a passkey ceremony).
    ['POST', '/api/hub-bridge/relay', 'admin', true, 'never'],
    // The directory READ's tuple is unchanged (`read`/no-mutation/no-step-up) — only the flag.
    ['GET', '/api/pool/directory', 'read', false, 'never'],
    // Multi-hub: the on-demand bridge EXECUTION takes the relay's own outer class
    // (admin / mutation / never) plus the flag — a read tuple would have hidden the execution.
    // The directory MEMBER row is deliberately absent here: it is now `sync`-scoped with no flag.
    ['POST', '/api/hub-bridge/demand', 'admin', true, 'never'],
    // The signed peer route executes through the SAME bridge lane, so it takes the demand tuple exactly.
    ['POST', '/api/hub-bridge/peer', 'admin', true, 'never'],
    // Reverse reach: box B's link-creation row, written by hub H over the pool peer leg. It is
    // admin + mutation, and its step-up is `never` on purpose — the peer bearer is a machine
    // credential that cannot run a passkey ceremony, exactly like the peer-control rows above.
    ['POST', '/api/reach/links', 'admin', true, 'never'],
    // The hub forwards a plugin remote op to the box that owns it. Same neighbouring tuple — the peer bearer cannot run a passkey ceremony.
    ['POST', '/api/plugins/ops', 'admin', true, 'never'], ['POST', '/api/programs/prg-1/em/resume', 'admin', true, 'remote'], ['GET', '/api/instance/manifest', 'read', false, 'never'], ['GET', '/api/owner-presence', 'read', false, 'never'], ['GET', '/api/usage-limit/episodes', 'read', false, 'never'], ['POST', '/api/usage-limit/episodes/ep-1/resume', 'respond', true, 'remote'], ['PUT', '/api/usage-limit/accounts/ref-1/label', 'respond', true, 'remote'], // the program head's EM resume (the cleanup/close twin); the identity PROBE row — flag only, the read/false/never tuple every other caller already saw; the owner-presence tuple; and the three usage-limit tuples: the GET keeps the plain read class, the two writes the automated-input-into-a-session class their lib/auth-rules/init/03.js rows declare.
  ];
  for (const [method, pathname, scope, mutation, stepUp] of httpPeerControl) {
    const rule = getHttpAuthRule(method, pathname);
    assert.ok(rule, `${method} ${pathname} is registered`);
    assert.equal(rule.scope, scope, `${method} ${pathname} scope`);
    assert.equal(rule.mutation, mutation, `${method} ${pathname} mutation`);
    assert.equal(rule.stepUp, stepUp, `${method} ${pathname} stepUp`);
    assert.equal(rule.peerControl, true, `${method} ${pathname} declares peerControl`);
  }
  // The lifecycle trio must be its own row, never the unanchored /^\/api\/sessions\// catch-all:
  // flagging the catch-all would hand the peer bearer every unmatched session POST.
  const park = getHttpAuthRule('POST', '/api/sessions/s-1/park');
  assert.ok(park.path instanceof RegExp, 'the lifecycle trio is the anchored regex row');
  assert.equal(park.path.source, '^\\/api\\/sessions\\/[^/]+\\/(?:park|wake|revive|pin)$',
    'and not the /^\\/api\\/sessions\\// fallthrough, which must stay unflagged');
  // The hub's own session-streaming reads that are NOT allowlisted must stay out of reach.
  assert.notEqual(getHttpAuthRule('GET', '/api/services/status').peerControl, true);
  assert.notEqual(getHttpAuthRule('POST', '/api/sessions/s-1/submit-prompt').peerControl, true);

  const wsPeerControl = new Set([
    'attach', 'keyframe-req', 'ack', 'frame-superseded', 'nack', 'frame-receipt', 'wake-resync', 'list',
    // Whole-surface convergence: read scope, no mutation, never steps up (same tuple as keyframe-req).
    'surface-digest-probe',
    'submit-prompt', 'approval-resolve', 'model-change', 'park', 'wake', 'kill', 'create',
    // The relay's verbatim forward set — the viewer-render resync group and the
    // keystroke pair. Scope/mutation/step-up unchanged; only the flag was added.
    'input', 'interrupt-session', 'resize', 'reflow', 'snapshot', 'reconcile', 'flow',
    'terminal-bootstrap', 'terminal-bootstrap-ack',
    // Remote-session image upload.
    'image-deliver-now',
    // The relay now carries the resume prompt's choice chip for a mirror session, so its box WS row must declare peerControl —
    // the flag only; scope/mutation/step-up stay `respond, true, 'remote'`.
    'resume-prompt-select',
    // The relay carries the Term/Conv surface save for a mirror session, so its box WS row must declare peerControl — flag only;
    // scope/mutation/step-up stay `admin, true, 'remote'`.
    'session-surface-preference',
    // The hub relays a mirror viewer's size claim to the box that owns the PTY, so the box WS row
    // must declare peerControl — flag only; scope/mutation/step-up stay `read, false, 'never'`.
    'terminal-geometry-claim-v2',
    // The remote-session hub bridge: the box admits `hub-bridge-hello` / `hub-bridge-response` from
    // the CONTROL link (also `view`/`client-info`, `owner-presence` and `server-restarting`) — flag only.
    'hub-bridge-hello', 'hub-bridge-response', 'view', 'client-info', 'owner-presence', 'server-restarting',
  ]);
  for (const type of wsPeerControl) {
    assert.equal(getWsAuthRule(type).peerControl, true, `${type} declares peerControl`);
  }
  // Same table, other direction: exactly these types and no others.
  const flagged = listWsAuthRules().filter((r) => r.peerControl).map((r) => r.type).sort();
  assert.deepEqual(flagged, Array.from(wsPeerControl).sort());
  // A flagged WS row keeps the scope it always had (no scope union widening).
  assert.equal(getWsAuthRule('list').scope, 'read');
  assert.equal(getWsAuthRule('submit-prompt').scope, 'respond');
  assert.equal(getWsAuthRule('create').scope, 'create');
  assert.equal(getWsAuthRule('kill').scope, 'admin');
  assert.equal(getWsAuthRule('model-change').scope, 'admin');
  // The resume choice row is a FLAG-ONLY retag — its scope/mutation/step-up tuple is byte-for-byte what every non-peer caller
  // already saw, so only a peer-control identity gains the type and nothing else moves.
  assert.equal(getWsAuthRule('resume-prompt-select').scope, 'respond');
  assert.equal(getWsAuthRule('resume-prompt-select').mutation, true);
  assert.equal(getWsAuthRule('resume-prompt-select').stepUp, 'remote');
  // The Term/Conv surface save row is the same FLAG-ONLY retag — admin/mutation/remote step-up for every non-peer caller,
  // byte-for-byte what it was before; only a peer-control identity gains the type.
  assert.equal(getWsAuthRule('session-surface-preference').scope, 'admin');
  assert.equal(getWsAuthRule('session-surface-preference').mutation, true);
  assert.equal(getWsAuthRule('session-surface-preference').stepUp, 'remote');
  // …and every unflagged WS row is untouched by the flag (view/client-info are flagged, see above).
  for (const type of ['ping', 'detach', 'pin', 'prewarm', 'rename',
    'resume-retry', 'update-session-cwd']) {
    assert.notEqual(getWsAuthRule(type).peerControl, true, `${type} stays unreachable`);
  }
  // Rule count guard: exactly the allowlisted rows declare the flag on the HTTP side too.
  const httpFlagged = listHttpAuthRules().filter((r) => r.peerControl)
    .map((r) => `${r.method} ${r.path}`).sort();
  assert.deepEqual(httpFlagged, [
    'POST /api/sessions/cleanup/preview', 'POST /api/sessions/cleanup/close', 'POST ^\\/api\\/programs\\/[^/]+\\/em\\/resume$', // the program head's "resume the EM", the cleanup/close twin
    // Remote agent skills: the box-side bundle ingress.
    'POST /api/agent-bundles/missing',
    // The batch blob leg.
    'POST /api/agent-bundles/blobs',
    'PUT ^\\/api\\/agent-bundles\\/blobs\\/[0-9a-f]{64}$',
    'PUT ^\\/api\\/agent-bundles\\/manifests\\/[^/]+$',
    // The have-tree probe — the same ingress family, flagged the same way.
    'GET ^\\/api\\/agent-bundles\\/have-tree\\/[^/]+$',
    // The bundle capabilities read.
    'GET /api/agent-bundles/capabilities',
    // Remote agent skills: the inventory read, the push rows' counterpart.
    'GET /api/agent-skills/inventory',
    // The box's own model availability — a peer READ, the hub's one source for what a
    // box can serve. Its own row, never the /^\/api\/models/ catch-all.
    'GET /api/models/availability',
    // The Delegate pane's ladder read for a BOX-owned session is answered by the box that owns
    // it — a peer READ (read / no-mutation / never), flagged like the availability row above. Its own
    // row, never the /^\/api\/models/ catch-all.
    'GET /api/models/delegate-prefs',
    // The two WRITES take the same peer leg as the read above, so their rows carry the same flag — the tuple
    // (admin / mutation / step-up remote) is unchanged for every non-peer caller.
    'PUT /api/models/delegate-prefs',
    'DELETE ^\\/api\\/models\\/delegate-prefs\\/[^/]+$',
    'GET /api/models/lead-default', 'PUT /api/models/lead-default', // lead launch model: owner default for new Claude sessions (peer READ + admin/remote-step-up WRITE)
    // The box end of "Remove from <box>", a peer MUTATION in the same family — the hub
    // holds no route rows of the box's, so the removal is asked of the machine that owns them.
    'POST /api/models/remove',
    // The box end of "Use on <box>" — same family, box-side write of ONE
    // route (artifacts), reachable only by the paired peer (the hub does the human step-up).
    'POST /api/models/import',
    // Remote agent skills: the one-skill exchange, box side (the export/retire rows below). Deliberately
    // flagged exactly like the two rows above — the same member-to-member channel.
    // The access-methods descriptor read — flag only, the access/status tuple beside it.
    'GET /api/access-methods',
    // The four access-methods WRITES — flag only on the machine-self tuple (admin / mutation / step-up remote + peerControl + standbyRefused).
    'POST /api/access-methods/preview',
    'POST /api/access-methods/apply',
    'POST /api/access-methods/confirm',
    'POST /api/access-methods/rollback',
    'GET /api/access/status',
    'GET /api/agent-skills/export',
    'POST /api/agent-skills/retire',
    'GET /api/host/stats', 'GET /api/instance/manifest', 'GET /api/path-suggest', 'GET /api/projects', 'GET /api/providers/login-state', 'GET /api/recent-sessions', // the manifest is the identity PROBE row — read/false/never, flag only.
    // The hub forwards a box-owned session's Conv read, and Recent's search + review on a selected box.
    'GET /api/sessions/search', 'GET /api/session/messages', 'GET /api/session/prompts',
    // The hub's fleet fan-out reads a box's PE conversations list and opens one of them on the box that owns it.
    'GET /api/conversations', 'GET ^\\/api\\/conversations\\/[a-f0-9-]+$',
    // The hub's per-box agent-presence read.
    'GET /api/models/available-agents',
    // The pool's member-to-member rows — the box's own machine-owned settings and the roster/rotate
    // ops. A hub principal never reaches any of them.
    'GET /api/machine-self', 'POST /api/machine-self',
    'GET /api/pool/roster', 'POST /api/pool/roster', 'POST /api/pool/rotate',
    // The returning member's read of the pool's CURRENT secret, so a rotation can wait for a sleeping laptop instead of locking it
    // out. Read class, same peer leg as the roster row above; the handler is what refuses a caller
    // that presents anything but the previous secret.
    'GET /api/pool/rotation',
    // The adopt-invite row — the pool's own membership act, handed from a member to a legacy peer over the ENV credential.
    'POST /api/pool/adopt-invite',
    // The pool-config register rows — the HUB reads a member's snapshot and pushes its own newer registers, both
    // member-to-member on the pool leg like the rows above; GET is read/no-mutation/never, PUT and the
    // OVERRIDE pair are respond/mutating/remote, none reach-tagged. A later change folded the
    // notification-pref pair onto these registers (the pref is now one pool key) and deleted its rows.
    'GET ^\\/api\\/pool\\/config$', 'PUT ^\\/api\\/pool\\/config$', 'PUT ^\\/api\\/pool\\/config\\/[^/]+\\/override$', 'DELETE ^\\/api\\/pool\\/config\\/[^/]+\\/override$', 'GET /api/pool/credentials', 'PUT /api/pool/credentials', 'POST /api/pool/credentials/forget', // + credential share groups (lib/auth-rules/init/03.js)
    // rename/star of a BOX-owned session is forwarded to the box's own route.
    'POST /api/sessions/rename', 'POST /api/session/star',
    // The box's own checkout status a hub reads before it decides to update the box. Read-only; the flag is what lets the
    // paired-machine bearer reach it.
    'GET /api/fleet/status',
    // The hub's read-only fseventsd health probe.
    'GET /api/host/fsevents-health', 'GET /api/owner-presence', 'GET /api/usage-limit/episodes', 'POST ^\\/api\\/usage-limit\\/episodes\\/[^/]+\\/resume$', 'PUT ^\\/api\\/usage-limit\\/accounts\\/[^/]+\\/label$', // + the box's owner-presence view — a peer READ (read/false/never) — and the three usage-limit names: the reads keep the plain read class, the two writes the automated-input-into-a-session class their lib/auth-rules/init/03.js rows declare.
    // The hub's push leg — one fast-forward bundle the box applies.
    // The flag is what lets the paired-machine bearer reach it; a human admin still needs a passkey.
    'POST /api/fleet/bundle',
    'GET ^\\/api\\/sessions\\/[^/]+\\/transcripts$', 'GET /api/worktrees',
    'POST /api/path-status', 'POST ^\\/api\\/sessions\\/[^/]+\\/(?:park|wake|revive|pin)$', 'POST ^\\/api\\/sessions\\/[^/]+\\/attention-dismiss$',
    'POST /api/worktrees/create', 'POST /api/owner-asks/decide', 'GET /api/owner-asks/status', 'POST /api/owner-asks/seen', // + owner asks reach every hub: decide, the status read, the seen receipt
    // The owner's decision for a box-owned EM's grant — the one WRITE of the three
    // forwarded owner calls (the same reach a human owner has through the hub).
    'POST ^\\/api\\/programs\\/grants\\/[^/]+\\/(?:approve|deny)$',
    // The picker's four lead-model calls for a MIRROR session — the box owns the session, its CLI and its rules.
    'POST ^\\/api\\/sessions\\/[^/]+\\/lead-model$',
    'GET ^\\/api\\/sessions\\/[^/]+\\/lead-model\\/(?:request|options)$',
    'DELETE ^\\/api\\/sessions\\/[^/]+\\/lead-model\\/request$',
    // The sign-in pair the hub forwards to the box that runs the login tab.
    'POST ^\\/api\\/providers\\/[^/]+\\/login$',
    'POST ^\\/api\\/providers\\/[^/]+\\/login\\/code$',
    'GET ^\\/api\\/worktrees\\/create-jobs\\/[a-zA-Z0-9_-]+(?:-[a-zA-Z0-9_-]+)*$',
    'POST ^\\/api\\/worktrees\\/create-jobs\\/[a-zA-Z0-9_-]+(?:-[a-zA-Z0-9_-]+)*\\/cancel$',
    'GET ^\\/api\\/sessions\\/[^/]+\\/image-drafts(?:\\/[^/]+\\/content)?$',
    'POST ^\\/api\\/sessions\\/[^/]+\\/image-drafts$',
    'PUT ^\\/api\\/sessions\\/[^/]+\\/image-drafts\\/[^/]+$',
    'DELETE ^\\/api\\/sessions\\/[^/]+\\/image-drafts$',
    'DELETE ^\\/api\\/sessions\\/[^/]+\\/image-drafts\\/[^/]+$',
    'POST ^\\/api\\/sessions\\/[^/]+\\/image-drafts\\/[^/]+\\/delivery$',
    'POST ^\\/api\\/sessions\\/[^/]+\\/image-drafts\\/[^/]+\\/freeze$',
    'POST ^\\/api\\/sessions\\/[^/]+\\/image-drafts\\/[^/]+\\/submit$',
    'POST ^\\/api\\/sessions\\/[^/]+\\/image-drafts\\/[^/]+\\/retry$',
    // The three terminal-history reads the hub forwards to the box for a box-owned session.
    'GET ^\\/api\\/session\\/[^/]+\\/(?:history-window|scrollback|painted-rows)$',
    // The child transcript and the native runtime live on the box that
    // owns a mirror session, so the two review READS and the native clear cutoff are forwarded over
    // the peer bearer; "Clear N finished" for a box-owned lead (workers/retire) is forwarded
    // body-keyed by lib/api/sessions.js. Flag-only retags — the tuples are unchanged.
    'GET ^\\/api\\/sessions\\/[^/]+\\/native-subagents\\/[^/]+\\/messages$',
    'GET ^\\/api\\/sessions\\/[^/]+\\/worker-transcript\\/messages$',
    'POST /api/sessions/workers/retire',
    'POST ^\\/api\\/sessions\\/[^/]+\\/native-subagents\\/clear$',
    // Image-ref recording, session-scoped so it forwards for a MIRROR session. The singular
    // /api/session/image-refs row was removed, not aliased.
    'POST ^\\/api\\/sessions\\/[^/]+\\/image-refs$',
    'POST ^\\/api\\/sessions\\/[^/]+\\/images$', 'POST ^\\/api\\/sessions\\/[^/]+\\/queue-send$', // + low-connectivity sends
    // The session image SERVE the hub streams from the owning box — its GET plus the HEAD probe row
    // (the rule table matches the method exactly, so HEAD needs its own row).
    'GET ^\\/api\\/sessions\\/[^/]+\\/images\\/[^/]+$',
    'HEAD ^\\/api\\/sessions\\/[^/]+\\/images\\/[^/]+$',
    // The hub's owner resolver forwards a session-memory read (and a pool search) to the member that owns
    // the session. ONE flagged regex row replaces the combined health|search|context row; the health
    // read is its own plain exact row and is NOT flagged.
    'GET ^\\/api\\/ctm\\/session-memory\\/(?:search|context)$',
    // The owner's grant card for a BOX-owned EM — the hub forwards the card read and the pending list
    // to the machine that owns the session, and the decision write. Flag + reach only: the box's
    // ownerAuthOf gate still refuses every caller that cannot prove the owner, the assertion header the
    // hub mints included. See the pairing test above for the three sample paths.
    'GET ^\\/api\\/programs\\/grants\\/[^/]+\\/card$', 'GET ^\\/api\\/programs\\/grants\\/pending$',
    // Cross-box document review: the box admits the hub's peer bearer on the forwarded review keys only — six exact rows above the unflagged catch-alls.
    "GET ^\\/api\\/reviews(?:\\/(?:documents|document|diff|diff-stat|base-info|file-lines|file-resolve|file-raw|text|source|commits|commit-log|branch|tracked-projects|file|tree|file-preview-scope|file-preview-resource\\/[a-f0-9]{32}\\/.+|\\d+|\\d+\\/compose))?$",
    "POST ^\\/api\\/reviews(?:\\/(?:document-review|verify-commits|refresh|\\d+\\/comments))?$",
    "PUT ^\\/api\\/reviews\\/(?:file|\\d+)$",
    "DELETE ^\\/api\\/reviews\\/\\d+$",
    "PUT ^\\/api\\/review-comments\\/\\d+$",
    "DELETE ^\\/api\\/review-comments\\/\\d+$",
    // The TARGET half of the box-to-box relay — one relayable op the peer hub asks this machine to run LOCALLY.
    'POST /api/hub-bridge/relay',
    // Reverse reach: box B's link-creation row, written by hub H over the pool peer leg — the ONE
    // reach row here. `GET /api/reach/links` and `DELETE /api/reach/links/:id`
    // stay unflagged: they are B's own UI on B's loopback/tailnet ingress, not a peer leg.
    'POST /api/reach/links',
    // The hub forwards a plugin remote op to the box that owns it — the ONE peer row for plugin ops.
    'POST /api/plugins/ops',
    // The bounded population runtime's INTEREST renewal — the exact row `listHttpAuthRules()`
    // reports. Scope `read` plus peerControl, mutation (browser-origin gate only), no step-up, so a
    // sync-only principal is still refused; the handler requires the peer id. The owner-only
    // assignment writes above stay unflagged and unchanged.
    'POST /api/population/interest',
    // Multi-hub: the ON-DEMAND hub-bridge tool path — the relay's outer class plus the
    // flag (it dispatches through the existing bridge lane); the handler gates the dispatch.
    'POST /api/hub-bridge/demand',
    // The signed direct peer route — the same bridge lane, and the ONE exemption, and only with a
    // `Signature-Input`.
    'POST /api/hub-bridge/peer',
    // The exact row `listHttpAuthRules()` reports for the memory read-through —
    // `read` scope plus peerControl (so a sync-only principal is still refused), no mutation, no
    // step-up. The handler owns the identity proof; the row is only reach.
    'POST /api/population/read',
    // Multi-hub: `POST /api/pool/directory/member` and `POST /api/population/history` are
    // NOT flagged — both are `sync`-scoped durable writes reached by the peer's baseline scope.
    // The directory READ — the exact row `listHttpAuthRules()` reports (`read` + peerControl).
    'GET /api/pool/directory',
    // The phone's reply to a box session: the owner-routed command plane,
    // its status read and the attachment upload for a box session.
    'POST /api/remote/messages',
    'GET /api/remote/submissions',
    'POST /api/mobile/attachments/upload',
    // The session GitHub account SELECTOR write — the box that OWNS a mirror session records the
    // selector, so the paired-machine bearer reaches it (admin + step-up 'remote' for a human; the
    // row is NOT reach-tagged, so a shared link is still refused).
    'POST ^\\/api\\/sessions\\/[^/]+\\/github-account$',
    // The nine machine-owned GitHub account/login rows, spelled exactly as they
    // resolve through getHttpAuthRule — the account LIST (reach: 'read') plus the eight management
    // rows (adopt, connect, bindings, cancel, reconnect, check, disconnect), which alter the
    // DESTINATION machine's global account configuration and are therefore reached over the peer
    // leg rather than by a shared reach link.
    `GET ${MEMDA_API}/github/accounts`,
    `GET ^${MEMDA_API_RE}\\/github\\/flows\\/[^/]+$`,
    `POST ${MEMDA_API}/github/accounts/adopt`,
    `POST ${MEMDA_API}/github/accounts/connect`,
    `POST ${MEMDA_API}/github/bindings`,
    `POST ^${MEMDA_API_RE}\\/github\\/flows\\/[^/]+\\/cancel$`,
    `POST ^${MEMDA_API_RE}\\/github\\/accounts\\/[^/]+\\/reconnect$`,
    `POST ^${MEMDA_API_RE}\\/github\\/accounts\\/[^/]+\\/check$`,
    `POST ^${MEMDA_API_RE}\\/github\\/accounts\\/[^/]+\\/disconnect$`,
    // Cross-machine owner proof: the coordinator's desktop-pairing carrier doors.
    'POST /api/auth/desktop-pairing',
    'POST ^\\/api\\/auth\\/desktop-pairing\\/[^/]+\\/poll$',
    'POST ^\\/api\\/auth\\/desktop-pairing\\/[^/]+\\/presence-approve$',
    'POST /api/auth/desktop-token/verify',
  ].sort());
});
// ---------------------------------------------------------------------------------------------
// The closed-forwarded-set PIN, moved here from tests-integration/remote-session-forward.test.js, which
// grew past lint/file-size.config.json's 1500-line cap. It is a pure assertion over
// lib/remote-session-forward's frozen tables and needs no box/hub harness, so it belongs beside the
// forwarded-route pairing meta-test above.
// ---------------------------------------------------------------------------------------------

test('isForwardedSessionRoute pins the closed forwarded set (10 image-draft + 1 image-refs + 3 box-history reads + 1 canonical Conv read + 3 child transcripts + 1 session image store + 1 queue send + 2 session image serve + 1 phone attachment upload + 1 session github-account selector + 4 owner grant-card calls)', () => {
  const forward = require('../lib/remote-session-forward');
  assert.equal(forward.FORWARD_DEADLINE_MS, 30_000);
  assert.deepEqual([...forward.STRIPPED_QUERY_PARAMS], ['token', 'machine']);
  assert.equal(forward.FORWARDED_SESSION_ROUTES.length, 29);
  const expected = [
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
    // Image-ref recording, session-scoped so it forwards to the box that owns the draft.
    ['POST', '/api/sessions/s-1/image-refs'],
    // The SINGULAR box-owned terminal-history reads.
    ['GET', '/api/session/s-1/history-window'],
    ['GET', '/api/session/s-1/scrollback'],
    ['GET', '/api/session/s-1/painted-rows'],
    // The CANONICAL conversation read — the session id rides the `?id=` query, so the pathname is fixed.
    ['GET', '/api/session/messages'],
    // The phone's prompt-history list, `?id=` query.
    ['GET', '/api/session/prompts'],
    // The PLURAL box-owned child-transcript routes — the transcript and the native runtime live on
    // the box.
    ['GET', '/api/sessions/s-1/native-subagents/claude:abc/messages'],
    ['GET', '/api/sessions/s-1/worker-transcript/messages'],
    ['POST', '/api/sessions/s-1/native-subagents/clear'],
    ['POST', '/api/sessions/s-1/images'], ['POST', '/api/sessions/s-1/queue-send'], // + low-connectivity sends
    // The session image SERVE; HEAD is its own member because the method match is exact and the client probe sends HEAD.
    ['GET', '/api/sessions/s-1/images/ab.webp'],
    ['HEAD', '/api/sessions/s-1/images/ab.webp'],
    // The phone attachment upload; the session id rides the `session_id` query.
    ['POST', '/api/mobile/attachments/upload'],
    // The session GitHub account SELECTOR write — a box-owned session's selector lives on the box.
    ['POST', '/api/sessions/s-1/github-account'],
    // The three OWNER grant-card calls for a BOX-owned EM; the session id rides the `session` query value, the same
    // way the phone upload rides `session_id`. Local sessions never leave the hub (serveMirrorOrLocal).
    ['GET', '/api/programs/grants/pending'],
    ['GET', '/api/programs/grants/g_1/card'],
    ['POST', '/api/programs/grants/g_1/approve'],
    ['POST', '/api/programs/grants/g_1/deny'],
  ];
  for (const [method, pathname] of expected) {
    assert.equal(forward.isForwardedSessionRoute(method, pathname), true, `${method} ${pathname} must be forwarded`);
    assert.equal(forward.isForwardedSessionRoute(method.toLowerCase(), pathname), true, 'the verb is case-insensitive');
  }
  // Not the family: lifecycle, diagnostics, and a nested path the box does not serve.
  assert.equal(forward.isForwardedSessionRoute('POST', '/api/sessions/s-1/park'), false);
  // The three new members are anchored — the wrong verb, the singular prefix, and a deeper path
  // all stay on the hub.
  assert.equal(forward.isForwardedSessionRoute('POST', '/api/sessions/s-1/native-subagents/claude:abc/messages'), false);
  assert.equal(forward.isForwardedSessionRoute('GET', '/api/session/s-1/native-subagents/claude:abc/messages'), false);
  assert.equal(forward.isForwardedSessionRoute('GET', '/api/sessions/s-1/native-subagents/claude:abc/messages/x'), false);
  assert.equal(forward.isForwardedSessionRoute('GET', '/api/sessions/s-1/native-subagents/claude:abc/messages'), true);
  assert.equal(forward.isForwardedSessionRoute('GET', '/api/sessions/s-1/worker-transcript/messages/extra'), false);
  assert.equal(forward.isForwardedSessionRoute('POST', '/api/sessions/workers/retire'), false,
    'the retire call is forwarded body-keyed by lib/api/sessions.js, never as a pathname member');
  // The Conv read member is anchored — the plural neighbourhood, the wrong verb, and a
  // deeper path all stay on this host (the collection-ish `/api/session/messages/<x>` is nobody's).
  assert.equal(forward.isForwardedSessionRoute('POST', '/api/session/messages'), false);
  assert.equal(forward.isForwardedSessionRoute('GET', '/api/session/messages/extra'), false);
  assert.equal(forward.isForwardedSessionRoute('GET', '/api/sessions/messages'), false);
  assert.equal(forward.isForwardedSessionRoute('POST', '/api/sessions/s-1/image-drafts/diagnostics'), false);
  assert.equal(forward.isForwardedSessionRoute('GET', '/api/sessions/s-1/image-drafts/att-1'), false);
  assert.equal(forward.isForwardedSessionRoute('POST', '/api/sessions/s-1/image-drafts/att-1'), false);
  assert.equal(forward.isForwardedSessionRoute('GET', '/api/sessions/s-1/image-drafts/att-1/content/extra'), false);
  assert.equal(forward.isForwardedSessionRoute('GET', ''), false);
  assert.equal(forward.isForwardedSessionRoute('', '/api/sessions/s-1/image-drafts'), false);
  // The image-refs member is anchored the same way — the REMOVED singular path, the
  // wrong verb, and a deeper path all stay on this host.
  assert.equal(forward.isForwardedSessionRoute('POST', '/api/sessions/s-1/image-refs'), true);
  assert.equal(forward.isForwardedSessionRoute('POST', '/api/session/s-1/image-refs'), false,
    'the singular /api/session/image-refs path was removed, not aliased');
  assert.equal(forward.isForwardedSessionRoute('GET', '/api/sessions/s-1/image-refs'), false);
  assert.equal(forward.isForwardedSessionRoute('POST', '/api/sessions/s-1/image-refs/x'), false);
  assert.equal(forward.isForwardedSessionRoute('POST', '/api/sessions/s-1/images'), true);
  assert.equal(forward.isForwardedSessionRoute('GET', '/api/sessions/s-1/images'), false);
  assert.equal(forward.isForwardedSessionRoute('POST', '/api/sessions/s-1/images/x'), false);
  assert.equal(forward.isForwardedSessionRoute('POST', '/api/sessions/s-1/image'), false);
});
// The hub forwards the owner's grant-card calls for a BOX-owned EM under the MACHINE-POOL peer principal
// (lib/auth-context.js:203-226), not the env-token principal the older tests above use. The two are
// the same two scopes ({'sync','peer-control'}) and the same rule table decides both, but the pool
// branch is the one the queue-flush repair lost the rows for — so it is pinned directly.
// The pool secret bearer can neither run a passkey ceremony nor hold `respond`/`read` on its own, so
// a row that lost its `peerControl` flag refuses it with `403 {"error":"insufficient_scope"}` — the
// exact observed failure this test would have caught on the base.
test('a machine-pool principal is admitted on the six forwarded owner/pool rows and refused on consume/revoke', () => {
  // The shape resolveAuthContext returns for a `ctmpool1_` bearer: authenticated, source
  // 'machine-pool', NOT loopback, exactly the two scopes — and no step-up.
  const pool = {
    authenticated: true,
    isLoopback: false,
    source: 'machine-pool',
    scopes: new Set(['sync', PEER_CONTROL_SCOPE]),
    stepUpFresh: false,
  };
  // The rows the hub's forwarded owner/pool calls resolve to on the box. All carry the flag (the
  // hand-kept expectation table above lists four of them; the pool-config pair is covered by the
  // vocabulary list), and each must be REACHED by the pool principal's flag — not by a scope it does
  // not hold.
  const admitted = [
    ['GET', '/api/programs/grants/pending'],
    ['GET', '/api/programs/grants/g_1/card'],
    ['POST', '/api/programs/grants/g_1/approve'],
    ['POST', '/api/programs/grants/g_1/deny'],
  ];
  for (const [method, pathname] of admitted) {
    const rule = getHttpAuthRule(method, pathname);
    assert.ok(rule, `${method} ${pathname} must have a rule row`);
    assert.equal(rule.peerControl, true, `${method} ${pathname} must carry the peerControl flag`);
    assert.deepEqual(authorize(pool, rule, { enforceStepUp: true }), { ok: true },
      `${method} ${pathname} must be admitted for the machine-pool peer principal`);
  }
  // The consume/revoke pair is the owner's RUNTIME-BEARER door, never an owner-card door, so it stays
  // unflagged and the pool principal is refused on it — exactly as the env peer is.
  const refused = [
    ['POST', '/api/programs/grants/g_1/consume'],
    ['POST', '/api/programs/grants/g_1/revoke'],
  ];
  for (const [method, pathname] of refused) {
    const rule = getHttpAuthRule(method, pathname);
    assert.ok(rule, `${method} ${pathname} must have a rule row`);
    assert.notEqual(rule.peerControl, true, `${method} ${pathname} must stay unflagged`);
    const denied = authorize(pool, rule, { enforceStepUp: true });
    assert.equal(denied.ok, false, `${method} ${pathname} must be refused for the machine-pool peer principal`);
    assert.equal(denied.code, 'insufficient_scope', `${method} ${pathname}`);
  }
});
// The HANDLER's own owner decision. The wall above admits the pool peer bearer on the `peerOwner` rows;
// lib/api/hub-role.js#ownerContextFor must then produce a `via:'peer-owner'` owner context on EXACTLY
// those rows and nowhere else — the switch's OWN orchestrator start/cancel included.
test('a peer principal gets an owner context on the peerOwner rows and on nothing else', () => {
  const hubRoleApi = require('../lib/api/hub-role');
  // The owner context now requires a PROVEN identity that is an owner machine — the
  // IDENTITY the signed peer route proves, not the raw `x-ctm-sync-peer` header the pool bearer carries.
  const peerAuth = { authenticated: true, isLoopback: false, scopes: new Set(['sync', 'peer-control']), stepUpFresh: false, source: 'sync-peer-token', deviceId: 'machine-pool-box-b', proven: true, provenInstanceId: OWNER_PEER_ID, claimedInstanceId: OWNER_PEER_ID, keyid: OWNER_PEER_ID };
  const request = (method, url, ctmAuth = peerAuth) => ({ method, url, ctmAuth });
  // An UNSIGNED peer (today's env bearer) gets NO owner context on an owner row — the tightening.
  const unsignedPeer = { ...peerAuth, proven: false, provenInstanceId: '', keyid: '' };
  assert.equal(hubRoleApi.ownerContextFor(request('PUT', '/api/hub-role', unsignedPeer)), null,
    'an unproven peer is not the owner channel');
  for (const [method, path] of PEER_OWNER_HTTP_ROUTES) {
    const ctx = hubRoleApi.ownerContextFor(request(method, path));
    assert.ok(ctx, `${method} ${path} yields an owner context`);
    assert.equal(ctx.isOwner, true, `${method} ${path}`);
    assert.equal(ctx.via, 'peer-owner', `${method} ${path} is marked for audit`);
  }
  // A trailing slash is not the row the wall decided on, so it yields no owner context.
  assert.equal(hubRoleApi.ownerContextFor(request('PUT', '/api/population-assignment/')), null);
  // Every other owner route keeps its refusal: the dashboard orchestrators (a second hop), the
  // switch's own start/cancel/preflight, the pool's own verbs and a plain owner read.
  for (const [method, path] of [
    ['PUT', '/api/machines/box-b/population-assignment'], ['POST', '/api/machines/box-b/hub-role/preflight'],
    ['POST', '/api/coordinator-switch'], ['POST', '/api/coordinator-switch/preflight'],
    ['DELETE', '/api/coordinator-switch/switch-1'], ['POST', '/api/pool/reset-local'],
    ['POST', '/api/population-assignment/auto'], ['GET', '/api/machine-responsibilities'],
    ['GET', '/api/phone-access/plan'],
  ]) assert.equal(hubRoleApi.ownerContextFor(request(method, path)), null, `${method} ${path}`);
  // A device token from a non-loopback socket is not the owner; the owner's own loopback is unchanged.
  const device = { authenticated: true, isLoopback: false, scopes: new Set(['admin', 'read']), stepUpFresh: true, source: 'device-token' };
  assert.equal(hubRoleApi.ownerContextFor(request('PUT', '/api/population-assignment', device)), null);
  const loopback = { authenticated: true, isLoopback: true, scopes: new Set(['read', 'admin']), stepUpFresh: true, source: 'loopback' };
  const owner = hubRoleApi.ownerContextFor(request('PUT', '/api/population-assignment', loopback));
  assert.equal(owner.isOwner, true);
  assert.equal(owner.via, undefined);
});
test('direct vs forward vs no channel, and every switch route over direct', async () => {
  const recorder = recordingHttp();
  const deps = { httpRequest: recorder.httpRequest, buildPeerControlHeaders: PEER_BUILDER };
  const resolve = (instanceId, url, isPoolMember) => ownerChannel.resolveOwnerMachineChannel({ machine: { instanceId, url }, selfInstanceId: SWITCH.self, isPoolMember });

  const direct = resolve(SWITCH.target, 'https://192.0.2.9:3566', (id) => id === SWITCH.target);
  assert.equal(direct.kind, 'direct');
  assert.deepEqual([direct.host, direct.port], ['192.0.2.9', 3566]);
  assert.equal((await ownerChannel.ownerChannelRequest(direct, 'populationRead', undefined, deps)).ok, true);
  assert.equal(recorder.calls[0].host, '192.0.2.9', 'the direct channel dials the row host, not loopback');
  assert.deepEqual([recorder.calls[0].path, recorder.calls[0].headers.authorization, recorder.calls[0].headers['x-ctm-sync-peer']],
    ['/api/population-assignment', 'Bearer ctmpool1_test', SWITCH.target]);
  // No resolvable credential ⇒ refused before anything connects.
  const noCred = await ownerChannel.ownerChannelRequest(direct, 'populationRead', undefined, { httpRequest: recorder.httpRequest, buildPeerControlHeaders: () => null });
  assert.deepEqual([noCred.ok, noCred.status, noCred.code], [false, 503, 'peer_credential_missing']);

  // The `.localhost` forward is unchanged: loopback dial, the row's Host header, no credential.
  const forward = resolve(SWITCH.target, 'http://box-b.localhost:3556', () => true);
  assert.deepEqual([forward.kind, forward.host, forward.hostHeader], ['forward', '127.0.0.1', 'box-b.localhost:3556']);
  assert.equal((await ownerChannel.ownerChannelRequest(forward, 'populationRead', undefined, deps)).ok, true);
  assert.equal(recorder.calls[1].host, '127.0.0.1');
  assert.equal(recorder.calls[1].headers.host, 'box-b.localhost:3556');
  assert.equal(recorder.calls[1].headers.authorization, undefined, 'the forward never carries a credential');

  // A non-.localhost row the roster does NOT hold is no channel: the bearer never travels.
  const none = resolve('box-other', 'https://192.0.2.9:3566', () => false);
  assert.deepEqual([none.kind, none.reason], ['none', 'owner_channel_required']);
  const refused = await ownerChannel.ownerChannelRequest(none, 'populationRead', undefined, deps);
  assert.deepEqual([refused.status, refused.code], [403, 'owner_channel_required']);
  assert.equal(recorder.calls.length, 2, 'nothing outside the roster was ever dialled');

  // Every coordinator-switch owner-channel route works over `direct` — verb, path, headers, and each
  // one really resolves to a `peerOwner` row the auth wall admits the pool bearer on.
  for (const [name, params, method, path] of [
    ['switchClaim', undefined, 'PUT', '/api/coordinator-switch/claim'],
    ['switchClaimRelease', { requestId: 'switch-1' }, 'DELETE', '/api/coordinator-switch/claim/switch-1'],
    ['switchFence', undefined, 'PUT', '/api/coordinator-switch/fence'],
    ['switchCapacity', undefined, 'GET', '/api/coordinator-switch/capacity'],
    ['switchRehome', undefined, 'POST', '/api/coordinator-switch/rehome'],
    ['switchFacts', undefined, 'GET', '/api/coordinator-switch/facts'],
    ['responsibilityMoveHome', undefined, 'PUT', '/api/machine-responsibilities/memory-home/move'],
    ['responsibilityMoveUpdates', undefined, 'PUT', '/api/machine-responsibilities/fleet-updates/move'],
  ]) {
    const route = ownerChannel.buildOwnerChannelRoute(name, params);
    assert.ok(route, `${name} is a known owner-channel route`);
    // eslint-disable-next-line no-await-in-loop
    const res = await ownerChannel.ownerChannelRequest(direct, route, undefined, deps);
    assert.equal(res.ok, true, name);
    const options = recorder.calls[recorder.calls.length - 1];
    assert.deepEqual([options.method, options.path, options.host, options.headers.authorization, options.headers['x-ctm-sync-peer']],
      [method, path, '192.0.2.9', 'Bearer ctmpool1_test', SWITCH.target], name);
    assert.equal(getHttpAuthRule(method, path).peerOwner, true, `${name} targets a peerOwner row`);
  }
});

// =============================================================================================
// NEGATIVE SECURITY tests for `POST /api/sessions/:id/image-drafts`.
//
// An image upload needs the same trust as typing a prompt into THAT session —
// never owner authority — and that the server ALREADY enforces exactly that. These cases pin the
// SERVER boundary, so the client-side tri-state change (a separate change) can never be mistaken for a
// widening: a credential without `respond`, and a forwarded request without a valid peer proof, are
// refused here, and an admitted `respond` principal is not.
//
// The route is lib/auth-rules/init/02.js:97 — `respond`, mutation, reach `drive`, `peerControl` —
// i.e. the same reach as typing into the session. Dispatch is api-prompts.js:825-832 (mirror →
// remoteSessionForward.maybeForwardSessionRequest, else handleTerminalImageDraft); the wall runs
// FIRST (server/parts/11-authorize-ws.js:524-567), so a refused request never reaches either the
// forward or the handler — that is what "no draft is written" and "nothing is forwarded" mean here.
//
// What credential a worker/agent session holds is a FINDING, not a case, because no agent
// credential is admitted by this route at all: a DELEGATED worker holds NO CTM HTTP credential — the
// launch env strips every runtime-token alias (lib/agent-presets.js:255 WORKER_STRIPPED_TOKEN_KEYS:
// MEMDA_CTM_TOKEN / MEMDA_API_TOKEN / CTM_TOKEN / CTM_API_TOKEN) and the CTM API address
// (lib/agent-presets.js:267). A LEAD keeps `CTM_TOKEN`/`MEMDA_CTM_TOKEN`/`CTM_API_TOKEN`, but that
// bearer is accepted ONLY by the runtime goal API's own token-equality authenticate
// (lib/runtime-goal-api.js:135-139) on /api/internal/runtime-goals/* and
// /api/memda/coding/interactions/* — lib/auth-context.js's resolveAuthContext() has NO branch for
// it, so it resolves `invalid-token` (unauthenticated) on every other route. A `ctmw_` token is the
// model-proxy credential only (lib/sanitize-anthropic-auth.js:8). So no agent credential reaches this
// route, so no case is added for it.
// =============================================================================================

const IMAGE_DRAFTS_POST = ['POST', '/api/sessions/s-1/image-drafts'];
const IMAGE_DRAFTS_URL = new URL('http://box.example:3456/api/sessions/s-1/image-drafts');
// The relay leg (peer-control-auth.01.test.js's shape): the box sees the SSH forward on 127.0.0.1
// with the tunnel's forwarding markers, which is exactly the shape packages/shared/request-provenance.js
// refuses to call loopback.
const UPLOAD_RELAY_MARKERS = { 'x-forwarded-for': '203.0.113.9', 'x-forwarded-proto': 'https' };
const UPLOAD_PEER_ID = 'hub-example';
const UPLOAD_PEER_TOKEN = 'peer-bearer-upload';
const UPLOAD_PEER_ENV = { CTM_SYNC_PEER_TOKENS: JSON.stringify({ [UPLOAD_PEER_ID]: UPLOAD_PEER_TOKEN }) };

function imageDraftRequest(extraHeaders = {}, remoteAddress = '203.0.113.9') {
  return {
    method: 'POST',
    url: '/api/sessions/s-1/image-drafts',
    headers: { host: 'box.example:3456', ...extraHeaders },
    socket: { remoteAddress },
  };
}
// Mirrors server.js's getAuthToken for the two shapes a probe measured (bearer header, and the
// `?token=` query form on a non-sync path) — nothing else is accepted here.
function uploadAuthToken(req, url) {
  const header = String(req?.headers?.authorization || '');
  const bearer = /^bearer\s+(\S+)/i.exec(header);
  if (bearer) return bearer[1];
  return url?.searchParams?.get('token') || null;
}
function uploadAuthFor(req, url = IMAGE_DRAFTS_URL, env = {}) {
  return resolveAuthContext(req, url, { config: {}, env, getAuthToken: uploadAuthToken, isLocalhost: isLoopbackRequest });
}
// Mint two real remote principals through the env-scoped-token path (the same mechanism
// tests/auth-context.test.js uses): one read-only, one holding `respond`. The scoped-token branch of
// resolveAuthContext reads process.env.CTM_AUTH_TEST_TOKENS directly, so the caller sets it and
// restores it (never a module-top-level write).
function withScopedTokens(tokens, run) {
  const previous = process.env.CTM_AUTH_TEST_TOKENS;
  process.env.CTM_AUTH_TEST_TOKENS = JSON.stringify(tokens);
  try { return run(); }
  finally {
    if (previous === undefined) delete process.env.CTM_AUTH_TEST_TOKENS;
    else process.env.CTM_AUTH_TEST_TOKENS = previous;
  }
}

test('a credential without respond is refused on the image-drafts POST and no draft is written', () => {
  const rule = getHttpAuthRule(...IMAGE_DRAFTS_POST);
  assert.ok(rule, 'the image-drafts POST has a rule row');
  // The row is exactly "typing into the session": respond + mutation + reach drive + the peer flag.
  assert.equal(rule.scope, 'respond', 'an upload needs the session-write trust, never owner authority');
  assert.equal(rule.mutation, true);
  assert.equal(rule.reach, 'drive');
  assert.equal(rule.peerControl, true);

  withScopedTokens({ 'upload-read-only': { label: 'read-only', scopes: ['read'] } }, () => {
    const readOnly = uploadAuthFor(imageDraftRequest({ authorization: 'Bearer upload-read-only' }));
    assert.equal(readOnly.authenticated, true, 'the read-only token authenticates');
    assert.equal(readOnly.source, 'env-scoped-token');
    assert.deepEqual([...readOnly.scopes], ['read'], 'and holds only read');
    // The wall refuses BEFORE the handler: server/parts/11-authorize-ws.js:551-566 answers 403 and
    // never calls api-prompts.js's dispatch, so no draft is written and nothing is forwarded.
    assert.deepEqual(authorize(readOnly, rule, { enforceStepUp: true }),
      { ok: false, status: 403, code: 'insufficient_scope' });
    // No owner-only reach either: this route hands a caller no owner context.
    const hubRoleApi = require('../lib/api/hub-role');
    assert.equal(hubRoleApi.ownerContextFor({ method: 'POST', url: '/api/sessions/s-1/image-drafts', ctmAuth: readOnly }), null,
      'an image upload is not an owner-authority action');

    // Sensitivity (proves the case is tied to the rule, not vacuous): the SAME read-only caller is
    // ADMITTED by a widened copy of the row (`respond` -> `read`), so a real widening of
    // lib/auth-rules/init/02.js:97 would flip this case red. The shipped row still says `respond`.
    assert.deepEqual(authorize(readOnly, { ...rule, scope: 'read' }, { enforceStepUp: true }), { ok: true });
    assert.equal(getHttpAuthRule(...IMAGE_DRAFTS_POST).scope, 'respond', 'the shipped row was not widened');
  });
});

test('an admitted respond principal is admitted (loopback, respond token, valid peer forward)', () => {
  const rule = getHttpAuthRule(...IMAGE_DRAFTS_POST);
  // (1) the owner's own on-box page: loopback is the full-scope local principal.
  const loopback = uploadAuthFor(imageDraftRequest({ host: '127.0.0.1:3456' }, '127.0.0.1'));
  assert.equal(loopback.isLoopback, true);
  assert.equal(loopback.authenticated, true);
  assert.deepEqual(authorize(loopback, rule, { enforceStepUp: true }), { ok: true });

  // (2) a remote principal that really holds `respond`.
  withScopedTokens({ 'upload-respond': { label: 'respond', scopes: ['respond'] } }, () => {
    const respond = uploadAuthFor(imageDraftRequest({ authorization: 'Bearer upload-respond' }));
    assert.equal(respond.source, 'env-scoped-token');
    assert.deepEqual([...respond.scopes], ['respond']);
    assert.deepEqual(authorize(respond, rule, { enforceStepUp: true }), { ok: true });
  });

  // (3) the hub's proven peer bearer on the box: the same forward a mirror session's paste uses.
  const peer = uploadAuthFor(imageDraftRequest({
    ...UPLOAD_RELAY_MARKERS,
    authorization: `Bearer ${UPLOAD_PEER_TOKEN}`,
    'x-ctm-sync-peer': UPLOAD_PEER_ID,
  }, '127.0.0.1'), IMAGE_DRAFTS_URL, UPLOAD_PEER_ENV);
  assert.equal(peer.authenticated, true);
  assert.equal(peer.isLoopback, false, 'a forwarded request is never loopback');
  assert.equal(peer.source, 'sync-peer-token');
  assert.deepEqual([...peer.scopes].sort(), ['peer-control', 'sync']);
  assert.deepEqual(authorize(peer, rule, { enforceStepUp: true }), { ok: true });
});

test('a hub-forwarded image-drafts POST with no peer proof, or a forged peer bearer, is refused', () => {
  const rule = getHttpAuthRule(...IMAGE_DRAFTS_POST);

  // (1) the relay shape with NO bearer: refused, never the loopback blanket.
  const anonymous = uploadAuthFor(imageDraftRequest({ ...UPLOAD_RELAY_MARKERS }, '127.0.0.1'), IMAGE_DRAFTS_URL, UPLOAD_PEER_ENV);
  assert.equal(anonymous.authenticated, false, 'a marker without a bearer must not authenticate');
  assert.equal(anonymous.isLoopback, false, 'a forwarded request is never loopback');
  assert.equal(anonymous.source, 'missing-token');
  assert.deepEqual(authorize(anonymous, rule), { ok: false, status: 401, code: 'unauthorized' });

  // (2) the same shape with a FORGED / wrong bearer: still refused, identified as an invalid token.
  const forged = uploadAuthFor(imageDraftRequest({
    ...UPLOAD_RELAY_MARKERS,
    authorization: 'Bearer not-the-peer-token',
    'x-ctm-sync-peer': UPLOAD_PEER_ID,
  }, '127.0.0.1'), IMAGE_DRAFTS_URL, UPLOAD_PEER_ENV);
  assert.equal(forged.authenticated, false, 'a forged bearer is not a peer');
  assert.equal(forged.source, 'invalid-token');
  assert.deepEqual(authorize(forged, rule), { ok: false, status: 401, code: 'unauthorized' });

  // (3) a real machine identity that lacks the peer-control capability is refused too — the peer flag
  // is what admits a forward, and it is never a scope union (a plain sync peer gets nothing here).
  const syncOnly = { authenticated: true, isLoopback: false, scopes: new Set(['sync']), stepUpFresh: false, source: 'sync-peer-token' };
  assert.deepEqual(authorize(syncOnly, rule), { ok: false, status: 403, code: 'insufficient_scope' });

  // (4) nothing is forwarded onward: on the box this session is LOCAL, so the dispatch's mirror
  // predicate is false (api-prompts.js:825-829 takes the handleTerminalImageDraft branch, never
  // maybeForwardSessionRequest). The empty catalog keeps this a pure unit check (no db closure).
  const forward = require('../lib/remote-session-forward');
  assert.equal(forward.isForwardedSessionRoute('POST', '/api/sessions/s-1/image-drafts'), true);
  assert.equal(forward.isMirrorSessionRequest(
    { method: 'POST', url: '/api/sessions/s-1/image-drafts' }, IMAGE_DRAFTS_URL, 's-1',
    { catalog: { getMirrorSessionMachine: () => null } }), false,
  'a box-owned session is not a mirror on its own box, so nothing is relayed on');

  // Sensitivity: with the peerControl flag removed, even the VALID peer bearer would be refused — the
  // flag (not a scope union) is what the forward leg depends on.
  const peer = uploadAuthFor(imageDraftRequest({
    ...UPLOAD_RELAY_MARKERS,
    authorization: `Bearer ${UPLOAD_PEER_TOKEN}`,
    'x-ctm-sync-peer': UPLOAD_PEER_ID,
  }, '127.0.0.1'), IMAGE_DRAFTS_URL, UPLOAD_PEER_ENV);
  assert.deepEqual(authorize(peer, rule, { enforceStepUp: true }), { ok: true });
  assert.equal(authorize(peer, { ...rule, peerControl: false }).ok, false,
    'without the peer flag the forward is refused, so the flag is load-bearing');
});
