'use strict';

// Hub-side proxy for the four picker/create routes, plus the same-repo match helper.
//
// The picker asks the HUB for projects/suggestions/status, but when a machine is selected the
// answers must come from the BOX — the box's filesystem is the truth about where a session on the
// box can start. So each of the four routes gains one optional routing parameter:
//
//   ?machine=<instance_id>   or   X-CTM-Machine: <instance_id>
//
// Routing never reads the body: a POST that is not machine-routed reaches the local handler with
// its request stream untouched.
//
// The single entry point is `maybeProxyMachineRequest(req, res, url, { route })`. It returns
//   true   — it fully answered the request (proxied, or a machine_unknown / machine_unreachable /
//            peer_credential_missing / machine_source_mixed refusal)
//   false  — nothing was decided here; the caller MUST fall through to the local handler
//
// The rules that drive the shape:
//   An unknown machine is a 404 `machine_unknown`; an unreachable one is a 502
//          `machine_unreachable` whose body NAMES the machine (`machineName`), because the copy
//          the picker renders is the only thing the user sees.
//   The ONLY credential is the peer bearer (`buildPeerControlHeaders`, imported from
//          lib/remote-machine-create.js). No new env var, no new secret, no new token mint.
//   The bearer is mandatory on EVERY leg, including a loopback/LAN or SSH-forwarded box:
//          no call is ever sent bare, and a credential the hub does not have is a 503
//          `peer_credential_missing` (never `machine_unreachable`) whose copy names the env var
//          and the machine. Loopback position is not a credential.
//   local  `machine` absent, or `machine` == this instance's own minted id, is BIT-IDENTICAL to
//          today: the hook returns false without touching req or res and the local handler
//          answers. No client/public change is involved.
//
// Dependency note: this module must NOT require lib/hosted-sync-worker.js (dependency-cycle lint —
// machine-registry's header explains it). The peer credential comes from
// lib/remote-machine-create.js, which builds it from env itself; the machine list comes from
// lib/machine-registry.js through the same db-owner Proxy lib/api/machines.js uses.

const { normalizeGitRemote } = require('@memda/shared/git-remote-key');
// The ONE dial ordering. Both proxy legs carry the POOL BEARER, so they take
// `bearerDialCandidates` — the canonical order with every relay-ingress address removed.
const { bearerDialCandidates } = require('./member-dial-candidates');
// Both proxy legs dial a machine ROW url — an SSH-forward row
// (`http://<name>.localhost:<port>`) listens on this host's 127.0.0.1 but its name does not resolve
// on macOS (measured ENOTFOUND). Same rewrite as the three choke points; a pure leaf.
const { loopbackDialUrl } = require('./loopback-dial');
// The peer transport — a row dialled on a LAN https url needs its pin (and is refused without).
const { peerFetch, pinFor, isPrivateLanHost } = require('./peer-transport');
// The ONE extra header a forward may add
// (the hub-minted owner assertion) — lib/program/owner-auth.js is a LEAF (no requires), so this keeps
// the module's dependency shape. The desktop credential (`x-ctm-owner-device`) joins the closed
// set, but ONLY on the owner-ask decide path — see `OWNER_DECIDE_PATHNAME` below.
const { OWNER_ASSERT_HEADER, OWNER_DEVICE_HEADER } = require('./program/owner-auth');
// The ONE route on which a forward may carry the desktop credential, kept as a
// local literal (matching lib/owner-asks-decide.js `DECIDE_PATHNAME`) so this low-level dialer imports
// no route module and the closed header set stays route-scoped here, not merely at the caller.
const OWNER_DECIDE_PATHNAME = '/api/owner-asks/decide';
// The decide token rides the SAME closed forward as the owner assertion. The name
// is imported from the module that owns it rather than re-spelled here — lib/owner-ask-decide-tokens.js
// is a LEAF (node:crypto + lib/reach-ingress; no store, no server, no socket, no db), so this keeps the
// module's dependency shape and the box's reader and this forwarder can never drift apart.
const { TOKEN_HEADER: OWNER_DECIDE_TOKEN_HEADER } = require('./owner-ask-decide-tokens');
// Each machine-routed leg's default dial is `meshFetch` — the global `fetch` with no
// active env proxy (today's behaviour), `directFetch` once one is, so a box dial is never hairpinned.
const { meshFetch } = require('@memda/shared/network/egress-proxy');
// Every refusal this proxy
// renders names the machine by its LABEL (`ownerNameOf`), never `displayName || id`. The helper's
// heavy readers (registry, machine-self) are lazy, so this edge is leaf-ward and adds no load cycle.
const { ownerNameOf } = require('./machine-owner-label');
// The peer-gzip flag (`CTM_PEER_GZIP`, default ON) comes through the shared parser, never a raw
// `process.env` read (tools/flag-lint.js).
const { boolFlag } = require('./env-flags');

const MACHINE_HEADER = 'x-ctm-machine';
const MACHINE_QUERY_PARAM = 'machine';
const DEFAULT_TIMEOUT_MS = 10_000;
// Low-connectivity: the forward's
// budget follows the box's measured RTO — DEFAULT_TIMEOUT_MS is the floor (5 RTO, ceiling 30 s).
const FORWARD_BUDGET = Object.freeze({ rtts: 5, ceilingMs: 30_000 });
const lqWiring = require('./link-quality-wiring');
const BODY_LIMIT_BYTES = 1024 * 1024;
// A box mid fleet-update is silent for a minute or two. A bundle the hub sent inside
// this window is what lets a 502 name the update instead of leaving the user with "unreachable".
const FLEET_UPDATE_MAX_AGE_MS = 10 * 60 * 1000;

// The owner-loopback-only credential family. Never a PROXIED_ROUTE, and `forwardMachineHttp`
// refuses it outright so a caller cannot hand the export route to a proxy hop.
const POOL_CREDENTIALS_PREFIX = '/api/memda/pool-credentials';

// The four routes this module proxies. Keyed `METHOD /pathname`, the same spelling the
// lead passes as `{ route }`.
const PROXIED_ROUTES = Object.freeze([
  // Cleanup runs on the selected owner; close still rechecks that owner's lifecycle.
  'POST /api/sessions/cleanup/preview',
  'POST /api/sessions/cleanup/close',
  // The program-scoped
  // "resume the EM" door. A program the hub does not own must never be relaunched here — the request
  // is forwarded to the machine that owns it, exactly like the owner-driven cleanup/close row above.
  'POST /api/programs/:id/em/resume',
  'GET /api/projects',
  'GET /api/path-suggest',
  'POST /api/path-status',
  // The
  // availability PROBE. lib/worktree-cwd.js answers from the filesystem of whichever process runs
  // it, so a box-local folder probed without this row was judged by the HUB's filesystem — the gate
  // that let the user tick "Use Worktree" for a folder the box does not have (the incident's
  // precondition). The wrapper is lib/api/worktrees.js's `machineRouted('GET /api/worktrees', …)`,
  // and this key is the exact spelling it names: a mismatch is SILENT (`maybeProxyMachineRequest`
  // returns false at :597 and the hub answers locally), which is the bug this row closes. A plain
  // read — `read`, mutation false, step-up 'never', `peerControl: true` in lib/auth-rules/init/02.js
  // — so it adds no auth delta on the peer leg.
  //
  // (tests/reach-rule-coverage.test.js): every row here must carry a reach class or a
  // REACH_NEVER entry. This row's rule (lib/auth-rules/init/02.js) carries `reach: 'read'` — a
  // coverage alignment, NOT part of the forward path, which travels the peer leg (`peerControl`,
  // parts/01-rule.js:127). It is not a REACH_NEVER row: a worktree list is a plain local read of
  // paths and branch names, never a credential or owner configuration.
  'GET /api/worktrees',
  'POST /api/worktrees/create',
  // The async create's progress poll + cancel live on the box that owns the job.
  // The wrapper (lib/api/worktrees.js) names these templated keys; the REAL path is forwarded.
  'GET /api/worktrees/create-jobs/:id',
  'POST /api/worktrees/create-jobs/:id/cancel',
  // Host stats are read
  // per machine by the picker/dashboard, over the same ?machine= + peer-bearer leg as the rows
  // above. The box's response is self-describing (`instanceId`), so nothing hub-specific is added.
  'GET /api/host/stats',
  // Fseventsd
  // health, so a hub (or a later UI / agent) can read a BOX's health over the same peer leg.
  'GET /api/host/fsevents-health',
  // The machine's
  // OWN settings (display name / favorite / hidden). A user on any primary edits a remote member
  // through the existing ?machine= + peer-bearer leg, exactly like the routes above — the member
  // sees the pool principal. Both verbs are proxied (GET read + POST admin, peerControl).
  'GET /api/machine-self',
  'POST /api/machine-self',
  // This box's
  // access-methods descriptor, read per machine by the Machines card over the same ?machine= +
  // peer-bearer leg as the rows above. The wrapper is lib/api/access-methods.js's `machineRouted`
  // and this key is the exact spelling it names — a mismatch is SILENT (maybeProxyMachineRequest
  // returns false and the hub answers locally). Its auth row is a `read` (peerControl), adding no
  // mutation right on the peer leg.
  'GET /api/access-methods',
  // The four WRITE rows.
  // A hub DRIVES a remote box's access methods over the same ?machine= + peer-bearer leg as the read
  // above (the client posts `{changes:[…]}` and each route names this exact spelling; a mismatch is
  // again SILENT). Their auth rows (lib/auth-rules/init/03.js) are `admin` + mutation + step-up
  // 'remote' + peerControl + standbyRefused, mirroring POST /api/machine-self — NO `reach` tag, so
  // each is also a REACH_NEVER row (a shared reach link must never flip a box's outbound-only switch).
  'POST /api/access-methods/preview',
  'POST /api/access-methods/apply',
  'POST /api/access-methods/confirm',
  'POST /api/access-methods/rollback',
  // The
  // coding-agent OAuth sign-in trio, so a hub page (desktop or phone) can read a BOX's sign-in
  // truth and start/complete a sign-in ON that box without opening the box's own URL. The two
  // POSTs are admin + remote step-up + peerControl (lib/auth-rules.js); the GET is the plain read
  // it already was. The templated POST keys use the same `:id` spelling as the create-job rows.
  'GET /api/providers/login-state',
  'POST /api/providers/:id/login',
  'POST /api/providers/:id/login/code',
  // The
  // usage-limit surface — episodes belong to the box that RUNS the sessions, so a hub page (desktop
  // or phone) reading a BOX's open episodes, resuming them, or saving an account label reaches that
  // box over the same `?machine=` + peer-bearer leg as the rows above (lib/api/usage-limit.js wraps
  // each in the shared `machineRouted`). The two writes carry `reach: 'drive'` and `peerControl`
  // (lib/auth-rules/init/03.js); the GET is a plain `reach: 'read'` peerControl read. The templated
  // keys use the same `:key` / `:identityRef` spelling the router forwards.
  'GET /api/usage-limit/episodes',
  'POST /api/usage-limit/episodes/:key/resume',
  'PUT /api/usage-limit/accounts/:identityRef/label',
  // The picker's four
  // lead-model calls for a MIRROR session are answered by the BOX that owns the session, through
  // lib/remote-machine-catalog.js `forwardLeadModelRequest`, which names the REAL box path. Declared
  // here so the box-routed route list stays the ONE inventory of what crosses the peer leg (the same
  // `:id` spelling as the templated rows above).
  'GET /api/sessions/:id/lead-model/options',
  'POST /api/sessions/:id/lead-model',
  'GET /api/sessions/:id/lead-model/request',
  'DELETE /api/sessions/:id/lead-model/request',
  // The Delegate pane's ladder read for a BOX-owned session is answered by the box that owns
  // it, through lib/api/memda-bridge.js `handleProxy` → lib/remote-machine-catalog.js
  // `forwardDelegatePrefsRequest` (a MIRROR lookup on the `ctm_session_id` query param, not a path
  // id). Declared here so this list stays the ONE inventory of what crosses the peer leg.
  'GET /api/models/delegate-prefs',
  // The same
  // forward carries the two WRITES that set a rung of that box's own ladder — a pick saved on the
  // hub's Memda is one the box never reads. Same peer leg, same `ctm_session_id` ownership lookup.
  'PUT /api/models/delegate-prefs',
  'DELETE /api/models/delegate-prefs/:scope',
  // The owner default for NEW
  // Claude lead sessions is BOX-LOCAL config — each box spawns its own CLI with its own catalog, so the
  // GET (read) and the PUT (admin + remote step-up) both cross the same `?machine=` + peer-bearer leg
  // as the rows above: the hub shows/edits a BOX's default without opening the box's own URL. The read
  // carries reach: 'read'; the write is a REACH_NEVER row (lib/auth-rules/init/03.js) — a shared reach
  // link may read the box's candidate rows but never write its default.
  'GET /api/models/lead-default',
  'PUT /api/models/lead-default',
  // With a box
  // selected the Recent list, its server-side search and the single-click review transcript all
  // come from that box — the same ?machine= + peer-bearer leg as every row above, so the hub never
  // has to mirror a box's sessions. The box already answers /api/recent-sessions and admits the
  // peer bearer for it (lib/auth-rules.js); the other two rows gain the flag in the same change.
  'GET /api/recent-sessions',
  'GET /api/sessions/search',
  'GET /api/session/messages',
  // The PE conversations
  // list is fleet-wide (api-prompts.js wraps it with fleetRouted), so a stamped row's single-click
  // view is answered by the BOX that owns the conversation — same `?machine=` + peer-bearer leg as
  // the rows above, with lib/auth-rules.js admitting the peer bearer for both shapes.
  'GET /api/conversations/:id',
  // The nine machine-owned GitHub account/login routes. A GitHub connection belongs
  // to ONE execution machine and the credentials never leave it, so the account list, the
  // login flow and every mutation are answered by the DESTINATION box over the same `?machine=` +
  // peer-bearer leg as every row above — the hub reads its own filesystem for none of them. The
  // GET is a plain metadata/discovery read; every POST is admin + remote step-up + peerControl in
  // lib/auth-rules.js, and lib/api/memda-bridge.js intercepts these exact keys BEFORE its generic
  // local Memda proxy so an unavailable destination can never fall back to hub-local credentials.
  'GET /api/memda/github/accounts',
  'GET /api/memda/github/flows/:id',
  'POST /api/memda/github/accounts/adopt',
  'POST /api/memda/github/accounts/connect',
  'POST /api/memda/github/flows/:id/cancel',
  'POST /api/memda/github/accounts/:id/reconnect',
  'POST /api/memda/github/bindings',
  'POST /api/memda/github/accounts/:id/check',
  'POST /api/memda/github/accounts/:id/disconnect',
  // The per-machine
  // OVERRIDE pair. An override is a property of ONE machine by definition (override > pool), so
  // the hub page that shows every machine's state sets a MEMBER's override by forwarding the write to
  // that member over the same `?machine=` + peer-bearer leg as every row above — the hub never keeps a
  // second copy of a member's override. lib/api/pool-config.js wraps both handlers in
  // `machineRouted(...)`, and lib/auth-rules/init/02.js carries the matching
  // respond/mutating/remote + peerControl rows (the tuple its notify-prefs neighbours use).
  //
  // NOT proxied, on purpose: `GET /api/pool/config` (the hub answers its own snapshot — a member's
  // view is read through the pool's own member sweep, not this route) and `PUT /api/pool/config` (the
  // hub → member registers push, which the hub's sweep dials itself through `forwardMachineHttp`).
  'PUT /api/pool/config/:key/override',
  'DELETE /api/pool/config/:key/override',
]);

// Mixed-request refusal: a create that names a REMOTE machine must carry the BOX-owned source
// repo in `cwd`. These are the hub-local worktree identities (the picker would have produced
// them locally) — present alongside a remote machine they disagree about WHERE the worktree lives.
const LOCAL_SOURCE_FIELDS = Object.freeze(['localWorktreePath', 'localPath', 'hubCwd', 'sourceMachine']);

// Recency: the /api/projects row fields that order two checkouts of the SAME repo. Today's
// rows carry none of them (server.js apiGetProjects returns {id, path, exists}); the list is here
// so a row that gains one is preferred without touching this module again, and the array-order
// fallback (first row wins) is what a keyless row set gets.
const RECENCY_FIELDS = Object.freeze([
  'lastUsedAt', 'lastActivityAt', 'updatedAt', 'mtimeMs', 'mtime', 'lastSeenAt', 'createdAt',
]);

let _injected = null;

/** Test/host seam: override any production dependency (registry, db, env, fetch, headers, …). */
function configure(deps) {
  _injected = deps && typeof deps === 'object' ? deps : null;
}

function _string(value, max = 1000) {
  return String(value == null ? '' : value).trim().slice(0, max);
}

function _trimUrl(url) {
  return _string(url, 1000).replace(/\/+$/, '');
}

// A peer dial advertises gzip, so the box's listener compresses its JSON
// (lib/http-response-compression.js — a client that does not ask keeps today's bytes). Every fetch
// impl this dial can use decodes it: global fetch (undici) natively, egress `directFetch` and the
// pinned peer transport through @memda/shared/network/gzip-response.js. `CTM_PEER_GZIP=0` restores
// today's headers exactly. Read through the shared parser (lib/env-flags.js) so this is not a new raw
// flag read; the name is deliberately NOT registered in the feature manifest (that count is a ratchet).
function _peerGzipHeader() {
  return boolFlag('CTM_PEER_GZIP', true) ? { 'Accept-Encoding': 'gzip' } : {};
}

/**
 * The ONLY extra headers a forward may add — the hub-minted owner
 * assertion AND the hub-minted owner-decide token. Everything else a caller passes is IGNORED, never
 * merged, so `forwardMachineHttp`'s header set stays closed (see the function's own header) — two
 * named members, each bounded, nothing caller-chosen. `_ownerAssertOnly` grew this second member
 * because the box's decide door reads `TOKEN_HEADER` (lib/owner-ask-decide-tokens.js); dropping it
 * here made every relayed decision answer `403 token_missing`. The THIRD member is the desktop
 * credential, admitted only when `pathname` is the owner-ask decide route — so the closed set stays
 * two-wide everywhere else.
 */
function _ownerHeadersOnly(extraHeaders, pathname = '') {
  if (!extraHeaders || typeof extraHeaders !== 'object') return {};
  const out = {};
  const assert = _string(extraHeaders[OWNER_ASSERT_HEADER], 200);
  if (assert) out[OWNER_ASSERT_HEADER] = assert;
  const token = _string(extraHeaders[OWNER_DECIDE_TOKEN_HEADER], 200);
  if (token) out[OWNER_DECIDE_TOKEN_HEADER] = token;
  // The desktop credential is admitted to the closed set ONLY on the owner-ask decide route, so
  // an unrelated forward that happens to be handed one is silently dropped (never widened).
  if (pathname === OWNER_DECIDE_PATHNAME) {
    const device = _string(extraHeaders[OWNER_DEVICE_HEADER], 512);
    if (device) out[OWNER_DEVICE_HEADER] = device;
  }
  return out;
}

/**
 * The missing-credential verdict for both lanes this module owns. The code and the
 * copy live in lib/remote-machine-create.js — the ONE module that owns the peer credential — and
 * are required lazily for the same reason the header builder is (this module must never pull
 * lib/hosted-sync-worker.js into its graph; see the dependency note at the top).
 *
 * @returns {{code: string, error: string}}
 */
function _peerCredentialMissing(machineName) {
  const mod = require('./remote-machine-create');
  return { code: mod.PEER_CREDENTIAL_MISSING, error: mod.peerCredentialMissingMessage(machineName) };
}

// Lazy: the pure helpers (matchBoxProject, normalizeGitRemote) and the unit test must never load
// db.js / the owner client. Mirrors lib/remote-machine-create.js's seam.
function _productionDeps() {
  return {
    env: process.env,
    // The same handle server.js hands lib/api/machines.js: the DB-owner Proxy, so the machine
    // list read here is the one the routes read.
    db: require('../db-owner-client'),
    registry: require('./machine-registry'),
  };
}

function _deps(overrides) {
  return Object.assign({}, _productionDeps(), _injected || {}, overrides || {});
}

// ---------------------------------------------------------------------------------------------
// Pure helpers (exported — the unit cases live with the normalization table)
// ---------------------------------------------------------------------------------------------

/**
 * The box path whose checkout is the SAME repo as a hub project.
 *
 * Exact key match on `gitRemoteKey`, never a prefix/substring match (two different repos under
 * one owner must not collide). Several checkouts of one repo are legal — the picker then opens
 * the most recently used one, per RECENCY_FIELDS, falling back to array order so the result is
 * deterministic for a row set that carries no timestamps at all.
 *
 * @param {string} localProjectKey  normalizeGitRemote(...) of the hub-side project
 * @param {Array<{gitRemoteKey?: string, path?: string}>} boxProjects  the BOX's /api/projects rows
 * @returns {{path: string, project: object}|null}
 */
function matchBoxProject(localProjectKey, boxProjects) {
  const key = _string(localProjectKey, 1000);
  if (!key || !Array.isArray(boxProjects)) return null;
  let best = null;
  let bestScore = null;
  for (let index = 0; index < boxProjects.length; index += 1) {
    const row = boxProjects[index];
    if (!row || typeof row !== 'object') continue;
    if (_string(row.gitRemoteKey, 1000) !== key) continue;
    const score = _recencyScore(row, index);
    if (!best || score > bestScore) {
      best = row;
      bestScore = score;
    }
  }
  if (!best) return null;
  return { path: _string(best.path, 4000), project: best };
}

function _recencyScore(row, index) {
  for (const field of RECENCY_FIELDS) {
    const raw = row[field];
    if (raw == null || raw === '') continue;
    const numeric = typeof raw === 'number' ? raw : Date.parse(String(raw));
    if (Number.isFinite(numeric)) return numeric;
  }
  // No timestamp anywhere: the earliest row wins, so the same input always yields the same path.
  // (`index ? -index : 0` rather than `-index`: -0 is never what a score should compare as.)
  return index ? -index : 0;
}

// ---------------------------------------------------------------------------------------------
// The failure trace and the "box is restarting for an update" name.
// ---------------------------------------------------------------------------------------------

/**
 * The box's own failure NAME, and only that name. A non-2xx forward is traced with the
 * box's `code` when — and only when — the body parses as a JSON object carrying one. The body itself
 * is never read into the line: no raw text, no slice, no other field, at any length. A non-JSON body
 * or a JSON body without a `code` yields '' and the line is exactly what it was before.
 */
function _upstreamFailureCode(text) {
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    /* expected: a non-JSON body carries no code */
    return '';
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return '';
  const code = parsed.code;
  if (typeof code !== 'string' && typeof code !== 'number') return '';
  return _string(code, 300);
}

/**
 * ONE line per failed forward, so the next refusal has a record on the hub. `route`, `machine`
 * and `status` are the only identifiers; `detail` is the refusal's own short reason. Headers,
 * bodies and tokens are NEVER logged.
 *
 * `code` is the box's own failure name when the non-2xx body carried one as a
 * JSON `code` (see `_upstreamFailureCode`). It is appended to the SAME single line, bounded by
 * `_string` like `detail`, and omitted entirely when absent — so the earlier shape is unchanged for
 * every caller that passes no code, and the box's payload still never reaches the log.
 *
 * `code` is the ONE field of a box-controlled payload that reaches this line, so it is also
 * newline-normalised: `_string`'s `.trim()` only strips leading/trailing whitespace, so an interior
 * `\n` in `{"code":"x\n[remote-proxy] …"}` would otherwise forge a whole extra log record. CR/LF
 * runs collapse to a single space (length still `<= 300`), keeping the code — never dropping it.
 */
function _logProxyFailure(route, machine, status, detail, startedAt, code) {
  const elapsedMs = Math.max(0, Date.now() - (Number(startedAt) || Date.now()));
  const codePart = code ? ` code=${_string(code, 300).replace(/[\r\n]+/g, ' ')}` : '';
  console.warn(`[remote-proxy] ${route} machine=${machine} status=${status}${codePart} detail=${_string(detail, 300)} elapsedMs=${elapsedMs}`);
}

/**
 * The hub's persisted per-box fleet record -> `{ to, sentAt }` for a box the hub sent a
 * bundle to inside the last 10 minutes, else null. Reads the normalized shape
 * lib/fleet-hub.js `_normalizeHubState` produces: `{ inFlight: {instanceId, target, sentAt}|null,
 * boxes: { [id]: { lastSentAt, attempts: { [target]: {sentAt, verdict, reason} } } } }`.
 */
function _fleetUpdateFromHubState(state, instanceId, now = Date.now()) {
  const id = _string(instanceId, 160);
  if (!state || !id) return null;
  const fresh = (sentAt) => Number.isFinite(sentAt) && sentAt > 0 && now - sentAt < FLEET_UPDATE_MAX_AGE_MS;
  const inFlight = state.inFlight;
  if (inFlight && _string(inFlight.instanceId, 160) === id && fresh(Number(inFlight.sentAt))) {
    return { to: _string(inFlight.target, 200), sentAt: Number(inFlight.sentAt) };
  }
  const box = state.boxes && typeof state.boxes === 'object' ? state.boxes[id] : null;
  const attempts = box && box.attempts && typeof box.attempts === 'object' ? box.attempts : null;
  if (!attempts) return null;
  let best = null;
  for (const [target, attempt] of Object.entries(attempts)) {
    if (!attempt || typeof attempt !== 'object') continue;
    if (String(attempt.verdict || '') !== 'sent') continue;
    const sentAt = Number(attempt.sentAt);
    if (!fresh(sentAt)) continue;
    if (!best || sentAt > best.sentAt) best = { to: _string(target, 200), sentAt };
  }
  return best;
}

/**
 * The injected seam (`deps.fleetUpdateFor(instanceId)`), defaulting to the hub's own
 * `<dataDir>/fleet-hub.json`. A lookup failure — no file, unreadable data dir, a throwing stub —
 * is null and NOTHING else: naming an update may never change the proxy's own outcome.
 */
async function _fleetUpdateFor(deps, instanceId) {
  try {
    if (typeof deps.fleetUpdateFor === 'function') return await deps.fleetUpdateFor(instanceId);
    const state = await require('./fleet-hub').readHubState(require('./data-dir').getDataDir());
    return _fleetUpdateFromHubState(state, instanceId, Date.now());
  } catch {
    return null; /* expected: no fleet record yet (or an unreadable data dir) — the proxy still answers 502 */
  }
}

/**
 * The routing machine id, or '' when this request is not machine-routed at all.
 * Query/header are consulted first so the common GET path never touches the request body.
 */
function _machineFromRequest(req, url) {
  let fromQuery = '';
  try { fromQuery = _string(url && url.searchParams ? url.searchParams.get(MACHINE_QUERY_PARAM) : '', 160); } catch { /* expected: a url-like without searchParams */ }
  if (fromQuery) return fromQuery;
  const headers = (req && req.headers) || {};
  return _string(headers[MACHINE_HEADER] || headers['X-CTM-Machine'] || '', 160);
}

// The process's own MINTED instance id (never hostname, env tag or URL) — the same source
// lib/remote-machine-create.js uses for its local-vs-remote decision.
/** Synchronous pre-check for route wiring: does this request name a machine at all? */
function isMachineRouted(req, url) {
  return !!_machineFromRequest(req, _resolveUrl(req, url));
}

/**
 * Wrap a route
 * handler so a picker request naming another machine (?machine= / X-CTM-Machine) is answered by
 * that box and every other request is the unchanged local handler — the same shape
 * lib/api/misc-ops.js's `_machineRouted` keeps for its own rows. Exported so lib/api/sessions.js
 * can wrap its three rows without a fourth private copy (and without growing past its file-size
 * ceiling). `local` runs exactly when the request is not machine-routed, or when the hook declines
 * (a route it does not own) — the `handled === true` case never touches it.
 *
 * @param {string} route  `'METHOD /pathname'`, the key PROXIED_ROUTES spells
 * @param {(req: any, res: any, url: URL, params?: any) => any} local
 * @returns {(req: any, res: any, url: URL, params?: any) => any}
 */
function machineRouted(route, local) {
  // `...args` forwards the router's fourth argument (`params`) to the local handler unchanged: a
  // REGEX route reads its `:id`/`:key` capture off `params['1']` (api-router.js), so a wrapper that
  // dropped it would read the key off undefined. A regex route was the first to use this shared
  // wrapper — lib/api/providers.js's own copy documents the same reason — and the local call
  // stays byte-identical to a directly-registered handler for every existing caller.
  return (...args) => {
    const [req, res, url] = args;
    return isMachineRouted(req, url)
      ? maybeProxyMachineRequest(req, res, url, { route })
        .then((handled) => (handled ? undefined : local(...args)))
      : local(...args);
  };
}

function _localInstanceId(deps) {
  if (typeof deps.localInstanceId === 'string') return _string(deps.localInstanceId, 160);
  try {
    const identity = require('./instance-identity-access').getInstanceIdentity({ required: false });
    return _string(identity && identity.instanceId, 160);
  } catch {
    return ''; /* expected: identity not minted yet; an unknown local id never matches a box row */
  }
}

function _resolveUrl(req, url) {
  if (url && typeof url.searchParams !== 'undefined') return url;
  try { return new URL((req && req.url) || '/', 'http://localhost'); } catch { return new URL('/', 'http://localhost'); }
}

function _routeKey(req, url, options) {
  if (options && options.route) return String(options.route);
  const method = String((req && req.method) || 'GET').toUpperCase();
  return `${method} ${url.pathname}`;
}

function _sendJson(res, status, payload) {
  const body = JSON.stringify(payload);
  if (res.headersSent) return true;
  res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) });
  res.end(body);
  return true;
}

// ---------------------------------------------------------------------------------------------
// Request-body handling
// ---------------------------------------------------------------------------------------------

/** Read the whole request body (only ever called once the request is known to be machine-routed). */
function _readRawBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let done = false;
    req.on('data', (chunk) => {
      if (done) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8');
      size += buf.length;
      if (size > BODY_LIMIT_BYTES) {
        done = true;
        reject(new Error('request_body_too_large'));
        return;
      }
      chunks.push(buf);
    });
    req.on('end', () => { if (!done) { done = true; resolve(Buffer.concat(chunks).toString('utf8')); } });
    req.on('error', (error) => { if (!done) { done = true; reject(error); } });
  });
}

// ---------------------------------------------------------------------------------------------
// The hook
// ---------------------------------------------------------------------------------------------

/**
 * At the PROXY dial site: is this url a private-LAN `https` address the row
 * pins nothing for? lib/peer-transport.js `peerFetch` refuses exactly this dial with
 * `machine_tls_pin_missing` before a socket is opened, so a proxy that dials it anyway spends a
 * guaranteed failure that hides every other address the row carries.
 *
 * A pin is evidence about ONE origin (lib/peer-transport.js `pinFor`), so this asks about the url,
 * not about the machine. The rule is never weakened: an unpinned LAN address is DROPPED from the dial
 * list, never dialled unverified.
 *
 * @param {object|null} row the machine row (its `lanTls` block is the pin source)
 * @param {string} url one dial candidate
 */
function _unpinnedLanDial(row, url) {
  let parsed;
  try {
    parsed = new URL(String(url));
  } catch {
    return false; // expected: an unparsable url is not a LAN dial — the transport reports it
  }
  if (parsed.protocol !== 'https:') return false;
  if (!isPrivateLanHost(parsed.hostname)) return false;
  return !pinFor(url, row);
}

/**
 * The addresses this machine may dial for one machine row, in dial order:
 * `bearerDialCandidates(row)`'s order (pinned LAN https urls → the row's own url/urls → loopback
 * forwards LAST), with every relay-ingress address removed (this proxy carries the pool bearer).
 *
 * Any private-LAN `https` address the row carries NO pin for is dropped (see `_unpinnedLanDial`), so
 * a request whose first address cannot be verified still reaches the machine over its other addresses
 * instead of failing on a dial the pin rule forbids. The CALLER applies `lib/loopback-dial.js` to each
 * candidate, and every non-LAN url keeps the platform fetch — no existing dial changes shape.
 *
 * Pure: no I/O, no clock, no state.
 *
 * @returns {string[]} the dial list, deduped, in dial order
 */
function machineDialCandidates(row, baseUrl) {
  // The ORDER comes from `bearerDialCandidates` (lan → row → loopback,
  // relay ingress removed), never a private copy. Both call sites pass `baseUrl === row.url`, which is
  // already candidate (b) of that list; it is folded in as a fallback only when the row names nothing.
  const list = bearerDialCandidates(row).map((candidate) => candidate.url);
  const pinned = _trimUrl(baseUrl);
  if (!list.length && pinned) list.push(pinned);
  // The ONE local rule kept: a private-LAN `https` origin this row pins nothing for is dropped BEFORE
  // the dial, so `peerFetch` never spends its guaranteed `machine_tls_pin_missing` refusal.
  return list.filter((url) => !_unpinnedLanDial(row, url));
}

// The failures that prove the request never REACHED the box, so a
// non-idempotent request may be re-tried on another address of the same row without a write possibly
// landing twice. The errno family is NOT kept here — it is the SHARED dial-outcome table
// (`PRE_WIRE_CODES`), which already carries the peer transport's typed refusals (a pin that is
// missing/mismatched, or a plaintext LAN dial, all raised BEFORE a socket is opened), the
// connect/handshake-phase errnos (DNS, TCP, the TLS handshake) and — the connect(2) errnos
// `EHOSTDOWN`/`ENETDOWN`/`EADDRNOTAVAIL`. `EPROTO` (a TLS record fault during the handshake) stays
// this module's own dialect code, as it has always been.
// Anything else — a body-read error after the headers arrived, a reset mid-response, a timeout — may
// have delivered the write, so it is reported as unreachable and never re-sent.
const { PRE_WIRE_CODES, classifyDialError } = require('./dial-outcome');
const PRE_RESPONSE_DIAL_CODES = Object.freeze(new Set([
  ...PRE_WIRE_CODES,
  'EPROTO',
]));

/**
 * The codes a dial failure carries, walking the `cause` chain a platform `fetch` wraps its socket
 * error in (`TypeError: fetch failed` -> `cause` -> the errno Error; the pinned lane raises the errno
 * or the transport refusal itself). A synchronous throw is the same shape as a rejection here.
 */
function _dialErrorCodes(error) {
  const codes = [];
  const message = _string(error && (error.message || error), 300);
  let node = error;
  for (let depth = 0; node && typeof node === 'object' && depth < 4; depth += 1) {
    const code = _string(node.code, 80);
    if (code) codes.push(code);
    node = node.cause;
  }
  for (const known of PRE_RESPONSE_DIAL_CODES) {
    if (message.includes(known)) codes.push(known);
  }
  return codes;
}

/** Did this dial failure happen BEFORE the request could have reached the box? (the retry rule.) */
function _preResponseDialFailure(error) {
  // The shared outcome table is the primary verdict — a connect(2) errno such as
  // EHOSTDOWN/ENETDOWN/EADDRNOTAVAIL proves no byte was written, so a non-GET may walk on.
  if (classifyDialError(error) === 'pre_wire') return true;
  // A platform fetch wraps its socket error in a `TypeError` whose MESSAGE names the errno (the code
  // is on `cause`), so the message scan below stays alongside the classifier; ERR_SSL_/ERR_TLS_ are
  // the platform TLS failure family, which the table does not enumerate.
  return _dialErrorCodes(error).some((code) => (
    PRE_RESPONSE_DIAL_CODES.has(code) || code.startsWith('ERR_SSL_') || code.startsWith('ERR_TLS_')
  ));
}

/**
 * Dial ONE machine-routed request over a row's dial list and return the box's own answer.
 *
 * EVERY dial goes through `peerFetch` under the target row, so a private-LAN https address is dialled
 * with its pin (and refused, typed, without a socket when the row pins nothing) instead of failing as
 * an opaque `fetch failed` against a self-signed leaf. A `GET` is idempotent, so any candidate that
 * does not answer — a reach refusal, a refused connection, a TLS or DNS fault — is not the machine's
 * answer and the next address of the SAME row is tried. A NON-GET request is a write: it may fall
 * through ONLY when the failure happened before the request could have reached the box
 * (`_preResponseDialFailure`); an error after the response started is reported, never re-sent. The
 * caller's total deadline bounds the whole walk either way.
 *
 * `headersForAttempt` is the OPTIONAL refresh a caller that MINTED its own RFC 9421 signature
 * (`forwardMachineHttp`) hands in. The three signature headers `buildPeerControlHeaders`
 * returns carry ONE single-use nonce (lib/peer-sign.js records it on the receiver the moment the proof
 * passes), and a row may carry SEVERAL addresses for the SAME box — so a retry that re-sent the first
 * attempt's nonce would be refused `peer_sig_replay` for a request that never completed. A RETRY
 * therefore asks for a FRESH header set; the first attempt uses the one it was handed, and a caller
 * that passes nothing (`maybeProxyMachineRequest`, whose headers are unsigned) is untouched.
 *
 * @returns {Promise<{outcome: {response: any, text: string}|null, detail: string}>}
 */
async function _dialMachineRequest({ dialList, forwardPath, requestOptions, row, fetchImpl, timeout, headersForAttempt = null }) {
  const mayRetry = String(requestOptions.method || 'GET').toUpperCase() === 'GET';
  let lastDetail = '';
  let attempt = 0;
  for (const candidate of dialList) {
    // See the note above: a retry re-signs, the first attempt keeps the caller's own header set.
    let options = requestOptions;
    if (attempt > 0 && typeof headersForAttempt === 'function') {
      const headers = headersForAttempt(attempt);
      if (headers && typeof headers === 'object') options = { ...requestOptions, headers };
    }
    attempt += 1;
    // The box's headers START the response; a failure after this point means the write may have
    // reached the box, so it is never re-sent to another address.
    let responseStarted = false;
    let raced = null;
    try {
      raced = await Promise.race([
        Promise.resolve()
          // Dial a <name>.localhost forward row on loopback (lib/loopback-dial.js)
          .then(() => peerFetch(loopbackDialUrl(`${candidate}${forwardPath}`), options, { row, fetchImpl }))
          .then(async (response) => {
            if (!response) return null;
            responseStarted = true;
            return { response, text: await response.text() };
          }),
        timeout
      ]);
    } catch (error) {
      lastDetail = _string((error && (error.message || error.code)) || '', 300);
      // GET is idempotent and always walks on. A write walks on ONLY for a failure that provably never
      // reached the box; a response that already started is reported, never re-sent (no double write).
      if (!mayRetry && (responseStarted || !_preResponseDialFailure(error))) {
        return { outcome: null, detail: lastDetail || 'response_body_failed' };
      }
      continue;
    }
    if (raced && raced.__timeout) return { outcome: null, detail: 'timeout' };
    if (raced) return { outcome: raced, detail: '' };
  }
  return { outcome: null, detail: lastDetail || 'unreachable' };
}

/**
 * The failed-forward result for the program/exec leg, keeping the CAUSE the dial
 * named. `_dialMachineRequest`'s `detail` carries the peer transport's typed refusal VERBATIM for
 * exactly the failures below — lib/peer-transport.js raises them as `Error(code)` (`transportError`),
 * so `error.message === code` — and the exec caller (`lib/hub-bridge-ops.js` `createRelayOp`) reports
 * that code straight back to the hub. A missing pin is a CONFIGURATION fault an operator must see; it
 * must not be flattened to `machine_unreachable`, which sends them hunting for a dead box.
 */
function _dialFailure(detail) {
  const text = _string(detail, 300) || 'unreachable';
  return text.startsWith('machine_') && PRE_RESPONSE_DIAL_CODES.has(text)
    ? { ok: false, code: text, error: text }
    : { ok: false, code: 'machine_unreachable', error: text };
}

/**
 * Entry point. Answers the request itself when it names a machine; otherwise defers.
 *
 * @param {import('http').IncomingMessage} req
 * @param {import('http').ServerResponse} res
 * @param {URL|null} url  parsed request url; derived from req.url when null/omitted
 * @param {{route?: string}} [options]  `'METHOD /pathname'`; derived from req when omitted
 * @returns {Promise<boolean>} true = answered (do NOT run the local handler)
 */
async function maybeProxyMachineRequest(req, res, url, options = {}) {
  const deps = _deps(options.deps);
  const parsed = _resolveUrl(req, url);
  const route = _routeKey(req, parsed, options);
  if (!PROXIED_ROUTES.includes(route)) return false;

  // The body-bearing verbs. PROXIED_ROUTES already lists PUT/DELETE rows (`PUT /api/models/delegate-
  // prefs` and its DELETE twin are dialled by their own forwarder, lib/remote-machine-catalog.js
  // `forwardDelegatePrefsRequest`), but THIS forwarder had only ever seen `POST` — the per-machine
  // override write is the first caller to route a PUT through it (whose `{ value }` body the
  // member's handler reads). Without `PUT` here the route would have been forwarded with NO body and
  // the member would have answered 400 invalid_body. A DELETE carries no body, so it is not listed.
  const isPost = route.startsWith('POST ') || route.startsWith('PUT ') || route.startsWith('PATCH ');
  const machine = _machineFromRequest(req, parsed);
  if (!machine) return false;
  // The clock every `[remote-proxy]` line reports against — the whole machine-routed
  // handling, from the registry read to the box's answer.
  const startedAt = Date.now();
  let rawBody = null;
  let parsedBody = null;

  // This instance IS the named machine -> the local handler is the box handler. Checked
  // BEFORE the registry lookup because a hub does not list ITSELF among its boxes: `machine=<my own
  // id>` is the "I am the box" spelling, not an unknown machine.
  const localId = _localInstanceId(deps);
  if (localId && machine === localId) return false;

  // The one-hop guard. Every member-to-member request carries X-CTM-Forwarded-By. A request
  // that carries it AND names a machine that is NOT this instance is asking us to forward an
  // already-forwarded request to a third machine — the forbidden A→B→C chain / A→B→A loop.
  // Nothing is dialled. A request naming no machine, or naming THIS instance, is unchanged above:
  // the browser's own direct request (no header) and a member's request to run locally both pass.
  const forwardedBy = require('./remote-machine-create').forwardedByOf(req);
  if (forwardedBy) {
    return _sendJson(res, 400, {
      ok: false,
      code: 'machine_forward_loop',
      error: `This request was already forwarded by ${forwardedBy}; a forwarded request is never forwarded again`,
      machine,
      forwardedBy,
    });
  }

  const registry = deps.registry || require('./machine-registry');
  const { machines } = registry.listMachines({ db: deps.db });
  const target = (machines || []).find((row) => row.instanceId === machine);
  if (!target) {
    return _sendJson(res, 404, { ok: false, code: 'machine_unknown', error: `Unknown machine: ${machine}`, machine });
  }

  // The row's owner-facing label — never `|| machine` (the id).
  const machineName = ownerNameOf(target);
  // Every 502 is logged once, and names the update the box is applying when the hub's fleet
  // record says a bundle went to it inside the last 10 minutes.
  const unreachable = async (extra = {}) => {
    const status = 502;
    _logProxyFailure(route, machine, status, extra.detail || extra.error || '', startedAt);
    const update = await _fleetUpdateFor(deps, machine);
    return _sendJson(res, status, {
      ok: false,
      code: 'machine_unreachable',
      error: `Machine ${machineName} is unreachable`,
      machine,
      machineName,
      ...extra,
      ...(update && typeof update === 'object' ? { box_updating: { to: _string(update.to, 200) } } : {}),
    });
  };

  // A create that mixes a hub-local worktree source with a remote machine is refused rather
  // than silently creating a worktree on the hub (whose path the caller would then hand to the box).
  if (route === 'POST /api/worktrees/create') {
    if (parsedBody == null) {
      if (rawBody == null) {
        try { rawBody = await _readRawBody(req); } catch { rawBody = ''; }
      }
      try { parsedBody = rawBody.trim() ? JSON.parse(rawBody) : {}; } catch { parsedBody = null; }
    }
    if (!parsedBody || typeof parsedBody !== 'object') {
      return _sendJson(res, 400, { ok: false, code: 'invalid_json', error: 'Invalid JSON body' });
    }
    const mixed = LOCAL_SOURCE_FIELDS.filter((field) => {
      const value = parsedBody[field];
      if (value == null || value === '' || value === false) return false;
      if (field === 'sourceMachine') return _string(value, 160) !== machine;
      return true;
    });
    if (mixed.length) {
      return _sendJson(res, 400, {
        ok: false,
        code: 'machine_source_mixed',
        error: `Worktree create names machine ${machineName} and a local worktree source (${mixed.join(', ')}); a remote worktree must be created on the machine`,
        machine,
        machineName,
        mixedFields: mixed,
      });
    }
  }

  const baseUrl = _trimUrl(target.url);
  if (!baseUrl) return unreachable({ error: `Machine ${machineName} has no URL` });

  const buildHeaders = deps.buildPeerControlHeaders
    || require('./remote-machine-create').buildPeerControlHeaders;
  // The bearer is chosen per TARGET — `machine` is the box this request is being proxied to,
  // so a legacy env-token box that never joined this hub's pool is dialled with the env bearer.
  const peerHeaders = buildHeaders(deps.env || process.env, { instanceId: machine });
  // The bearer is mandatory on every leg, so a missing one is answered HERE, with
  // its own code and status, and no request is ever sent bare. `unreachable` keeps meaning exactly
  // what it says: the box was dialled and did not answer.
  if (!peerHeaders) {
    const missing = _peerCredentialMissing(machineName);
    _logProxyFailure(route, machine, 503, missing.code, startedAt);
    return _sendJson(res, 503, {
      ok: false,
      code: missing.code,
      error: missing.error,
      machine,
      machineName,
    });
  }

  // Strip the routing field from what the box sees: `machine` is the hub's protocol, not the
  // box's, and the box's own handlers must stay byte-identical to the earlier ones.
  const forwardUrl = new URL(parsed.toString());
  forwardUrl.searchParams.delete(MACHINE_QUERY_PARAM);
  const forwardPath = `${forwardUrl.pathname}${forwardUrl.search}`;
  // The row's dial list — a private-LAN https address the row cannot pin is dropped, so this
  // machine never dials a LAN origin unverified and never loses the request to that refusal
  // while another address of the same machine is dialable.
  const dialList = machineDialCandidates(target, baseUrl);

  const fetchImpl = deps.fetchImpl || deps.fetch || meshFetch;
  if (typeof fetchImpl !== 'function') return unreachable({ error: 'fetch_unavailable' });

  // Low-connectivity: the box's measured RTO stretches the budget; the constant is the floor.
  const timeoutMs = Number(deps.timeoutMs || lqWiring.linkBudgetMs(_string(machine, 160), DEFAULT_TIMEOUT_MS, FORWARD_BUDGET)) || DEFAULT_TIMEOUT_MS;
  const timeoutFn = typeof deps.setTimeoutFn === 'function' ? deps.setTimeoutFn : setTimeout;
  const clearFn = typeof deps.clearTimeoutFn === 'function' ? deps.clearTimeoutFn : clearTimeout;
  const controller = typeof AbortController === 'function' ? new AbortController() : null;
  let timer = null;
  const timeout = new Promise((resolve) => {
    timer = timeoutFn(() => {
      try { if (controller) controller.abort(); } catch { /* expected: abort on a settled fetch */ }
      resolve({ __timeout: true });
    }, timeoutMs);
    if (timer && typeof timer.unref === 'function') timer.unref();
  });

  let payload;
  if (isPost) {
    if (rawBody == null) {
      try { rawBody = await _readRawBody(req); } catch { rawBody = ''; }
    }
    let outBody = {};
    try { outBody = rawBody.trim() ? JSON.parse(rawBody) : {}; } catch { outBody = {}; }
    if (outBody && typeof outBody === 'object') delete outBody.machine;
    payload = JSON.stringify(outBody);
  }

  const requestOptions = {
    method: String(req.method || 'GET').toUpperCase(),
    headers: {
      ...peerHeaders,
      ...(isPost ? { 'Content-Type': 'application/json' } : {}),
    },
    ...(isPost ? { body: payload } : {}),
    ...(controller ? { signal: controller.signal } : {}),
    redirect: 'manual',
  };

  // Keep the existing deadline armed through the response body, including peers
  // that send headers and then stall. Late completion cannot write a response.
  if (!dialList.length) {
    // Every address the row carries is a private-LAN https origin this machine holds no pin for: the
    // refusal is the same one `peerFetch` would raise, named here instead of dialled.
    if (timer) clearFn(timer);
    return unreachable({ code: 'machine_tls_pin_missing', detail: 'no dialable address for this machine' });
  }
  const dial = await _dialMachineRequest({ dialList, forwardPath, requestOptions, row: target, fetchImpl, timeout });
  if (timer) clearFn(timer);
  if (!dial.outcome) return unreachable({ detail: dial.detail });

  const { response, text } = dial.outcome;
  if (res.headersSent) return true;
  // The box's status and body are returned VERBATIM: the picker parses the box's own
  // payload shape, and a hub that re-shaped it would drift from the local case.
  const upstreamStatus = Number(response.status) || 502;
  // A non-2xx answer from the box is a failed forward like any other. The line
  // names the box's own reason — its JSON `code`, and nothing else — because "that folder is not a
  // git repo" must be distinguishable from "the box is down". The body is still never logged; only
  // the one `code` field, bounded, is read out of it.
  if (upstreamStatus < 200 || upstreamStatus >= 300) {
    _logProxyFailure(route, machine, upstreamStatus, 'upstream', startedAt, _upstreamFailureCode(text));
  }
  // This 2xx answer IS the target box's own three-state sign-in verdict — the
  // ambient sweep is opt-in now, so the ALREADY-authenticated one-target read is what carries it
  // back into lib/machine-registry.js (no extra fetch, no roster scan, body/status untouched
  // below). Best-effort: a non-JSON or malformed payload simply leaves the previous observation.
  if (route === 'GET /api/providers/login-state' && upstreamStatus >= 200 && upstreamStatus < 300
    && typeof registry.recordAgentAuthObservation === 'function') {
    try {
      registry.recordAgentAuthObservation(machine, (JSON.parse(text) || {}).providers, deps);
    } catch { /* expected: an unparseable body is not an observation */ }
  }
  res.writeHead(upstreamStatus, {
    'Content-Type': _string(response.headers && response.headers.get && response.headers.get('content-type'), 200)
      || 'application/json',
  });
  res.end(text);
  return true;
}

/**
 * A caller that described the request (`method`+`path`) and asked
 * `buildPeerControlHeaders` to SIGN it gets a `PeerSignError` (code `peer_sign_failed`) when no
 * signature could be minted — lib/remote-machine-create/parts/02-peer-credential.js refuses rather
 * than hand back an unsigned header set (lib/peer-sign.js's own contract). Never dial an unsigned
 * peer request: name the refusal so the hub forward leg reports `peer_sign_failed`, not the
 * misleading `machine_unreachable`. Returns null for any OTHER throw so unrelated failures keep
 * their own path (the caller rethrows).
 */
function _peerSignRefusal(error) {
  if (error && error.code === 'peer_sign_failed') {
    return { ok: false, code: 'peer_sign_failed', error: `peer_sign_failed: ${_string(error.reason, 120) || 'signer_threw'}` };
  }
  return null;
}

/**
 * (ownership routing): send ONE request to a box over the SAME credential and with
 * the SAME verbatim-response contract `maybeProxyMachineRequest` uses for the picker routes — the
 * caller (`lib/remote-machine-catalog.js`) is what decides that the id belongs to the box, and what
 * its own refusal looks like when the box cannot be reached.
 *
 * `extraHeaders` lets a caller
 * add the ONE header a hub is entitled to write — the owner assertion (lib/program/owner-auth.js
 * `OWNER_ASSERT_HEADER`) it minted itself after its own `ownerAuthOf` passed. The key set is closed
 * on purpose: any other key is IGNORED (never merged), so this seam can never be used to smuggle an
 * arbitrary header (a credential, a hop marker, a spoofed source) onto a peer leg.
 *
 * The dial is SIGNED — `buildPeerControlHeaders` is told the exact
 * `method`/`path`/`body` (see the note at the call site), so the receiver can PROVE the caller and
 * admit an owner forward through `ownerAuthOf` branch (c).
 *
 * @param {{machine: object, pathname: string, search?: string, method?: string, body?: string,
 *   extraHeaders?: object}} request
 * @returns {Promise<{ok: true, status: number, contentType: string, text: string}|{ok: false, code: string, error: string}>}
 */
async function forwardMachineHttp({ machine, pathname, search = '', method = 'POST', body = '', extraHeaders = null, purpose = '', ifNoneMatch = '', deps = {} } = {}) {
  const d = _deps(deps);
  const baseUrl = _trimUrl(machine && machine.url);
  if (!baseUrl) return { ok: false, code: 'machine_unreachable', error: 'machine_url_missing' };
  // The pool-credentials family is owner-loopback-only on each machine (its export route
  // hands back plaintext credentials); never forward it through a proxy hop. `maybeProxyMachineRequest`
  // already refuses the prefix via the PROXIED_ROUTES allowlist, so this is the low-level dialer's own
  // guard for a caller that supplies the pathname directly.
  if (pathname === POOL_CREDENTIALS_PREFIX || pathname.startsWith(`${POOL_CREDENTIALS_PREFIX}/`)) {
    return { ok: false, code: 'route_refused', error: 'pool_credentials_not_forwardable' };
  }
  const verb = String(method || 'POST').toUpperCase();
  const hasBody = verb !== 'GET' && verb !== 'HEAD';
  const buildHeaders = d.buildPeerControlHeaders || require('./remote-machine-create').buildPeerControlHeaders;
  // The SAME signing pattern lib/remote-session-forward.js uses on the
  // owner rows. `buildPeerControlHeaders` covers `@method` + `@path` + `content-digest`
  // (lib/remote-machine-create/parts/02-peer-credential.js `_signedPeerHeaders`), so it is told the
  // exact request this dial will send: the receiver admits a hub forward (lib/program/owner-auth.js
  // `ownerAuthOf` branch (c)) ONLY for a caller whose identity came from its RFC 9421 signature
  // (`auth.proven === true`) — an unsigned forward is refused `403 owner_required`, which the
  // forwarding hub stamps `502 owner_refused_relay`. `_signedPeerHeaders` returns the headers
  // UNSIGNED when it is not told what is sent, so it must be told here.
  //
  // The digest must describe the bytes actually on the wire, so `body` is exactly what
  // `requestOptions` carries below (`''` for a bodyless verb — `_contentDigest(undefined)` and
  // `_contentDigest('')` are the same sha-256). `path` is the dial target's path + query; the
  // signature covers the PATHNAME only (`lib/peer-sign.js` `_pathOnly`), which is the very value the
  // receiver re-derives from `req.url` — so the two can never disagree over the query.
  //
  // A caller that hands a body whose bytes are not yet known (a stream: neither string nor Buffer) is
  // left EXACTLY as before — no method/path/body, no signature — because signing bytes we cannot
  // hash would put a `content-digest` on the wire that lies about the payload.
  const signableBody = !hasBody || typeof body === 'string' || Buffer.isBuffer(body);
  // The closed extra-header set (computed FIRST so the signer can be told about the
  // desktop credential it must therefore COVER — presence must equal coverage, lib/peer-sign.js).
  const extra = _ownerHeadersOnly(extraHeaders, pathname);
  const ownerDevice = _string(extra[OWNER_DEVICE_HEADER], 512);
  // Same per-target choice as maybeProxyMachineRequest — the catalog knows which box this is.
  const peerHeadersFor = () => buildHeaders(d.env || process.env, {
    instanceId: _string(machine && machine.instanceId, 160),
    ...(signableBody
      ? { method: verb, path: `${pathname}${search}`, body: hasBody ? (body || '') : '' }
      : {}),
    // Presence⟺coverage: the signer adds `x-ctm-owner-device` as a fourth covered component IFF the
    // value rides the wire (and only ever on the decide route, per the closed set above).
    ...(ownerDevice ? { ownerDevice } : {}),
  });
  let peerHeaders;
  try {
    peerHeaders = peerHeadersFor();
  } catch (error) {
    // It ASKED to sign (the exact method/path/body were passed above) and no signature could be
    // minted — refuse locally rather than send the bearer UNSIGNED (which the receiver would refuse
    // `403 relay_actor_untrusted … (unsigned)` with no signal back to this hub).
    const refused = _peerSignRefusal(error);
    if (refused) return refused;
    throw error;
  }
  // The caller (lib/remote-machine-catalog.js) turns this code into a 503 with the
  // same body; keeping `machine_unreachable` out of it is what makes the config error greppable.
  if (!peerHeaders) {
    const missing = _peerCredentialMissing(_string(machine && machine.displayName, 200));
    return { ok: false, code: missing.code, error: missing.error };
  }
  const fetchImpl = d.fetchImpl || d.fetch || meshFetch;
  if (typeof fetchImpl !== 'function') return { ok: false, code: 'machine_unreachable', error: 'fetch_unavailable' };
  const budgetMs = lqWiring.linkBudgetMs(_string(machine && machine.instanceId, 160), DEFAULT_TIMEOUT_MS, FORWARD_BUDGET);
  const timeoutMs = Number(d.timeoutMs || budgetMs) || DEFAULT_TIMEOUT_MS;
  const timeoutFn = typeof d.setTimeoutFn === 'function' ? d.setTimeoutFn : setTimeout;
  const clearFn = typeof d.clearTimeoutFn === 'function' ? d.clearTimeoutFn : clearTimeout;
  const controller = typeof AbortController === 'function' ? new AbortController() : null;
  let timer = null;
  const timeout = new Promise((resolve) => {
    timer = timeoutFn(() => {
      try { if (controller) controller.abort(); } catch { /* expected: abort on a settled fetch */ }
      resolve({ __timeout: true });
    }, timeoutMs);
    if (timer && typeof timer.unref === 'function') timer.unref();
  });
  // Low-connectivity: a caller that holds the last body asks with its validator; the
  // 304 comes back as `status: 304` with no text and the caller reuses what it holds.
  const validator = !hasBody && typeof ifNoneMatch === 'string' && /^(?:W\/)?"[\x21\x23-\x7e]{1,128}"$/.test(ifNoneMatch) ? ifNoneMatch : '';
  const requestOptions = {
    method: verb,
    headers: { ...peerHeaders, ...extra, ...(hasBody ? { 'Content-Type': 'application/json' } : {}), ...(validator ? { 'If-None-Match': validator } : {}), ..._peerGzipHeader() },
    ...(hasBody ? { body: body || '' } : {}),
    ...(controller ? { signal: controller.signal } : {}),
    redirect: 'manual',
    // The pinned transport's [peer-request] line names who asked.
    ...(purpose ? { purpose: _string(purpose, 40) } : {}),
  };
  // See `_dialMachineRequest`'s note: a retry on another address of the SAME row must carry a FRESH
  // nonce, so the walk is handed a way to re-mint these headers (same credential, same method/path/body
  // — only the signature's nonce changes).
  const headersForAttempt = () => {
    const refreshed = peerHeadersFor() || peerHeaders;
    return {
      ...refreshed,
      ...extra,
      ...(hasBody ? { 'Content-Type': 'application/json' } : {}),
      ...(validator ? { 'If-None-Match': validator } : {}),
      ..._peerGzipHeader(),
    };
  };
  // Dial a <name>.localhost forward row on loopback (lib/loopback-dial.js)
  // Dial the row's WHOLE candidate list, exactly as the picker
  // lane does — this is the program/exec forward (`/api/hub-bridge/relay`), the one proxy dial that
  // still took `machine.url` alone. A private-LAN https `url` the row PINS is dialled under its pin;
  // one it pins nothing for is DROPPED for a dialable sibling (`_unpinnedLanDial`) instead of being
  // attempted as an opaque `fetch failed` that hid every other address. The walk is `_dialMachineRequest`,
  // so a NON-GET forward obeys the same POST no-resend rule (it falls through only on a failure that
  // provably never reached the box).
  const dialList = machineDialCandidates(machine, baseUrl);
  if (!dialList.length) {
    // Every address the row carries is a private-LAN https origin this machine holds no pin for: name
    // the same refusal `peerFetch` would raise instead of dialling it, never a bare unreachable.
    return { ok: false, code: 'machine_tls_pin_missing', error: 'no dialable address for this machine' };
  }
  let dial;
  try {
    dial = await _dialMachineRequest({ dialList, forwardPath: `${pathname}${search}`, requestOptions, row: machine, fetchImpl, timeout, headersForAttempt });
  } catch (error) {
    // A RETRY re-mints the signature (`headersForAttempt`), and THAT refresh can throw `PeerSignError`
    // (the member identity went away between attempts). The walk ends here as the same named refusal —
    // never an unhandled rejection, never an unsigned re-dial.
    if (timer) clearFn(timer);
    const refused = _peerSignRefusal(error);
    if (refused) return refused;
    throw error;
  }
  if (timer) clearFn(timer);
  if (!dial.outcome) return _dialFailure(dial.detail);
  const { response, text } = dial.outcome;
  const etag = _string(response.headers && response.headers.get && response.headers.get('etag'), 200);
  return {
    ok: true,
    status: Number(response.status) || 502,
    contentType: _string(response.headers && response.headers.get && response.headers.get('content-type'), 200) || 'application/json',
    text,
    // The box's validator, for a caller that revalidates (lib/pool-config.js).
    ...(etag ? { etag } : {}),
  };
}

module.exports = {
  MACHINE_HEADER,
  MACHINE_QUERY_PARAM,
  DEFAULT_TIMEOUT_MS,
  FLEET_UPDATE_MAX_AGE_MS,
  PROXIED_ROUTES,
  POOL_CREDENTIALS_PREFIX,
  configure,
  isMachineRouted,
  machineRouted,
  maybeProxyMachineRequest,
  forwardMachineHttp,
  // The pool-config/pool-credentials dial list (bearer lane), exported so its link-vs-LAN-origin
  // behaviour is unit-testable without a server (tests/coordinator-dials-member-over-link.test.js).
  machineDialCandidates,
  matchBoxProject,
  normalizeGitRemote,
  _recencyScore,
  _fleetUpdateFromHubState,
  // The closed extra-header rule of forwardMachineHttp (exported for its unit test)
  _ownerHeadersOnly,
};
