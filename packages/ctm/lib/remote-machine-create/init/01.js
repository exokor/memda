'use strict';
const S = require('../state');
const pconfigure = require('../parts/01-configure');
const peerCredential = require('../parts/02-peer-credential');
const sendFrame = require('../parts/03-send-frame');
const DEFAULT_TIMEOUT_MS = 15000;
const CREATE_ACCEPTED_CEILING_MS = 120000;
const MACHINE_CREATE_UNCONFIRMED = 'machine_create_unconfirmed';
const PEER_CREDENTIAL_MISSING = 'peer_credential_missing';
const X_CTM_FORWARDED_BY = 'x-ctm-forwarded-by';
const MACHINE_FORWARD_LOOP = 'machine_forward_loop';
const GITHUB_ACCOUNT_FORWARD_FIELD = 'github_account_id';



// The canonical agent resolver, used by `remoteCreateAgentKey` below so a DECLARED
// `agentType` is classified through the same table server.js's create path resolves the CLI with
// (aliases such as 'deepseek-harness'/'deepseek_harness'/'claude-code' included). agent-capabilities.js
// is a leaf module (it requires nothing), so this edge adds no cycle to the lib/** graph.
{ const __split_t = require('../../agent-capabilities'); S.normalizeAgentType = __split_t.normalizeAgentType; }
// The ONE
// canonical account-id definition (lower-case hyphenated UUID), shared with the CTM session-selector
// service and its routes so the hub, the wire and the destination box can never disagree about what
// a legal `github_account_id` is.
{ const __split_t = require('../../github-session-context'); S.isCanonicalAccountId = __split_t.isCanonicalAccountId; }
// The
// live-view dial to a peer on a PRIVATE LAN address carries the row's pinned certificate identity,
// and a plaintext (`ws:`) one to such an address is refused outright.
{ const __split_t = require('../../peer-transport'); S.boundedPeerWsOptions = __split_t.boundedPeerWsOptions; }
// The create WS is a mesh dial, pinned direct while a proxy is active.
{ const __split_t = require('@memda/shared/network/egress-proxy'); S.wsDirectAgentOption = __split_t.wsDirectAgentOption; }

// Hub-side remote create. A `create` frame that names a REGISTERED REMOTE machine is never
// prepared locally — it is filtered through the allowlist and forwarded to that box over a
// short-lived WS client connection authenticated with the peer bearer (the ONLY credential
// this feature has — no new env var, no new secret).
//
// Three rules drive every decision here:
//   The forwarded frame is ALLOWLISTED, never the raw client frame. `msg.env`,
//         `agentRole`, `workerRow`, every PUBLIC_CREATE_INTERNAL_CONTROLS field, every
//         underscore-prefixed field and every field nobody classified are stripped by
//         construction: `filterRemoteCreateForward` copies ONLY `REMOTE_CREATE_FORWARD_ALLOWLIST`
//         members, so a new client-side create field is dropped until someone classifies it
//         (tests/create-forward-allowlist.test.js fails on the unclassified field by name).
//         This is the hole these rules name: `msg.env` is not in the local deny list and merges
//         into the spawn env (lib/prepared.js, lib/resolve-launch-params.js), so forwarding a raw
//         frame would let the hub author the BOX's process environment.
//   The ORIGINAL `id` (the create idempotency key) is forwarded verbatim; `clientMessageId`
//         is deliberately NOT part of the forwarded payload. CORRECTED: this module used to claim
//         that the box's `existing?.ptyProcess` dedupe made a
//         same-id retry idempotent. It did not — that branch ATTACHES (a snapshot, no `created`) and
//         the caller then rolled the attempt back as `session_setup_incomplete`, or, when the first
//         launch was still in flight, answered `coding_model_generation_superseded` or spawned a
//         SECOND PTY for the one id. The box's create path now carries the Idempotency-Key rules
//         itself (fingerprint, re-answer `created`, `create_in_progress`), so a
//         same-id retry IS idempotent on the box — but the guarantee lives THERE, not here, and the
//         hub still only forwards and relays whatever the box answers.
//   Env resolution is box-side BY CONSTRUCTION: forwarding happens in
//         lib/ws/terminal-attach.js's handleCreate, BEFORE the local plan is built, so
//         lib/resolve-launch-params.js never runs on the hub for a remote create and the box
//         injects its own ports/hosts into the child environment.
//
// The persistent per-machine link (refcounted, lazy, reconnect/backoff) is the
// lib/remote-machine-link.js and is deliberately NOT built here: this module opens ONE
// short-lived socket per create, waits for the box's reply, and closes it.
//
// Dependency note: the peer credential is built from env in the same shape
// lib/hosted-sync-worker.js's `_authHeaders` uses (that function is not exported, and this module
// must not edit hosted-sync-worker.js — see the dependency-cycle note in lib/machine-registry.js).
// Everything is injectable for tests.

// Normative allowlist — the ONLY fields a forwarded create may carry, in the order below.
S.REMOTE_CREATE_FORWARD_ALLOWLIST = Object.freeze([
  'id',
  'cmd',
  'args',
  'cwd',
  'createCwd',
  'label',
  'title',
  // A CTM-composed label (`Shell:`/`Folder:`/…) marks itself
  // `titleIntent:'default'` so the BOX's resolver writes it at tier 3. Without this the hub strips
  // the mark and a remote create promotes its own composed label to a tier-1 (user) name.
  'titleIntent',
  'cols',
  'rows',
  'terminalDimsMeasured',
  'model_id',
  'model_provider',
  'mcp_profile',
  'agentType',
  'chatSessionId',
  // Amendment: the OPTIONAL GitHub account selector for the session
  // being created. It is a token-free REFERENCE — a canonical lower-case UUID minted by the
  // destination machine's own account store — and the receiving launch worker re-validates it
  // against that local store. The hub validates the SHAPE only (canonical UUID, below); no login,
  // no path, no profile root, no credential and no environment value is ever part of this field.
  'github_account_id',
]);

// PHASE A — dial to
// the box's `create-accepted` (or to a final `created`/`error`). Unchanged.


// PHASE B — `create-accepted` to `created`. The hub must never give up before the box
// legitimately could, so this ceiling is derived from the BOX's own bounded create phases (97.5 s)
// and is the same 120 s as the box-local create-intent lease
// (lib/create-intent-lease.js CREATE_INTENT_LEASE_MS) and the push's BACKGROUND_CEILING_MS
// (lib/agent-bundle/push.js). tests/remote-create-ceiling-covers-box.test.js fails if a box-side
// bound is raised without raising this one with it.


// An accepted create that then goes quiet is NOT a failure — the box is still starting
// the session and the hub never cancels it. It gets its own code so the client can show a
// warning and keep the pending create instead of a machine error.


// A missing peer credential is a CONFIGURATION error, not an unreachable box. The box
// may be perfectly reachable — the hub simply has nothing to authenticate with, and no retry can
// change that (env is read at process start). Every hub→box lane reports this one code, so an
// operator sees "set CTM_SYNC_PEER_TOKEN", never a phantom network fault.


// The one-hop guard's header. Every member-to-member request carries it; a receiver
// that sees it and is asked to reach a THIRD machine refuses `machine_forward_loop`.



// The role a hub→box dial
// declares for itself. The reader side is lib/tunnel-ws-compression.js's peerLinkOf (the same
// spelling, pinned by tests/peer-link-role.test.js); these two names are the only values it admits.



// The capability header and the one capability this module defines. The box's
// reader is lib/tunnel-ws-compression.js's `capsOf` (same spelling, pinned by tests/peer-link-role.test.js)
// and its only consumer is lib/broadcast-serialize.js's per-socket delta choice.



// ctm session id -> { machineInstanceId, machineName, at } for every session this hub created
// ON a box (mirror sessions stay OUTSIDE the sessions Map, whose LIST/ATTACH-reachable
// `_ptyProcess` surface is ~16 sites > the ~15 worth merging for). The catalog and the create path read this map; it is
// deliberately in-memory (a restart re-derives nothing and the box remains the authority).
S._mirrorSessions = new Map();

S._injected = null;

// The ONE optional GitHub selector a forwarded create may carry.


/**
 * Which coding agent — if any — a forwarded create is about.
 * The create path picks the CLI from `msg.agentType || detectAgentType(cmd)` (server.js:34024, whose
 * canonical values are 'claude' | 'codex' | 'dsh' — lib/agent-capabilities.js and
 * lib/create/resolve-launch-params.js:692, which also writes the matching bare `cmd` at :772/:824,
 * the same shape public/js/reviews.js:858 sends; a dsh create carries `agentType:'dsh'`/`cmd:'dsh'`,
 * public/m/app.js:13868). Adding 'dsh': a forwarded dsh create runs the SAME handleCreate
 * on the box, which resolves its OWN dsh binary, proxy port and route, so the hub
 * sends nothing dsh-specific. Only claude/codex can be signed out, so a `null` (shell / gemini /
 * memda / anything else) is never refused — the caller checks the sign-in verdict per agent, and a
 * `'dsh'` verdict is never consulted (there is no CTM sign-in for dsh). Pure and total: any other
 * shape reads `null`.
 */


// ---------------------------------------------------------------------------------------------
// The hub's agent-skill
// push at forwarded create.
//
// The push happens BEFORE the dial and can never change its outcome: the box's container gets
// the hub's skills and plugins, and a hub that cannot deliver them still forwards the create exactly
// as it did before this change existed.
// ---------------------------------------------------------------------------------------------

/** The box os values a bundle can be built for; anything else means "do not guess". */
S.AGENT_BUNDLE_PLATFORMS = Object.freeze(['darwin', 'linux', 'win32']);

/** The create-time push failures this lane names itself (push.js owns the transport ones). */




S.__module.exports = {
  REMOTE_CREATE_FORWARD_ALLOWLIST: S.REMOTE_CREATE_FORWARD_ALLOWLIST,
  DEFAULT_TIMEOUT_MS,
  // Phase B's ceiling, the code an accepted-but-silent box reports, and the
  // shared dial prologue below. The ceiling's coverage of every box-side bound is enforced by
  // tests/remote-create-ceiling-covers-box.test.js.
  CREATE_ACCEPTED_CEILING_MS,
  MACHINE_CREATE_UNCONFIRMED,
  configure: pconfigure.configure,
  filterRemoteCreateForward: peerCredential.filterRemoteCreateForward,
  // The optional GitHub selector's field name and its hub-side shape check.
  GITHUB_ACCOUNT_FORWARD_FIELD,
  githubAccountForwardError: peerCredential.githubAccountForwardError,
  remoteCreateAgentKey: peerCredential.remoteCreateAgentKey,
  isRemoteMachineTarget: peerCredential.isRemoteMachineTarget,
  forwardRemoteCreate: sendFrame.forwardRemoteCreate,
  // The hub's one-line-per-create formatter — exported so the line's fixed key
  // set is assertable without driving a whole dial through a console capture.
  formatRemoteCreateLine: sendFrame.formatRemoteCreateLine,
  // The platform reader, the peer
  // header choice the push shares with the dial, and the push call site itself.
  AGENT_BUNDLE_PLATFORMS: S.AGENT_BUNDLE_PLATFORMS,
  agentBundlePlatformFor: peerCredential.agentBundlePlatformFor,
  bundlePeerHeadersFor: peerCredential.bundlePeerHeadersFor,
  pushAgentBundleForCreate: peerCredential.pushAgentBundleForCreate,
  sendRemoteCreate: peerCredential.sendRemoteCreate,
  buildPeerControlHeaders: peerCredential.buildPeerControlHeaders,
  // A caller that asked to sign a peer-control request and could not is refused with THIS class
  // (code `peer_sign_failed`), never sent unsigned — re-exported so a caller can branch on it.
  PeerSignError: peerCredential.PeerSignError,
  // The missing-credential code, its operator copy, and the hub-local state.
  PEER_CREDENTIAL_MISSING,
  peerCredentialMissingMessage: peerCredential.peerCredentialMissingMessage,
  peerCredentialState: peerCredential.peerCredentialState,
  // The hop header name, its refusal code, and the inbound-header reader both the
  // WS create path and (via lib/remote-machine-proxy.js) the HTTP proxy path use.
  X_CTM_FORWARDED_BY,
  MACHINE_FORWARD_LOOP,
  forwardedByOf: peerCredential.forwardedByOf,
  // The shared dial/handshake prologue both lanes use (lib/remote-machine-link.js).
  preparePeerDial: peerCredential.preparePeerDial,
  peerClientInfoFrame: peerCredential.peerClientInfoFrame,
  recordMirrorSession: sendFrame.recordMirrorSession,
  forgetMirrorSession: sendFrame.forgetMirrorSession,
  getMirrorSessionMachine: sendFrame.getMirrorSessionMachine,
  getLocalMirrorSession: sendFrame.getLocalMirrorSession,
  listMirrorSessions: sendFrame.listMirrorSessions,
  _resetMirrorSessionsForTests: sendFrame._resetMirrorSessionsForTests,
};