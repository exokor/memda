'use strict';
const S = require('../state');
const peerCredential = require('./02-peer-credential');
// Every refusal this file
// renders names the machine by its LABEL, never `machine ${id}` / `displayName || instanceId`.
const { machineOwnerName, ownerNameOf } = require('../../machine-owner-label');
const MACHINE_CREATE_UNCONFIRMED = 'machine_create_unconfirmed';
const PEER_CREDENTIAL_MISSING = 'peer_credential_missing';
const MACHINE_FORWARD_LOOP = 'machine_forward_loop';
const DSH_AGENT_KEY = 'dsh';



function _sendFrame(ctx, frame) {
  try {
    if (ctx && ctx.ws && ctx.ws.readyState === 1 && typeof ctx.send === 'function') {
      ctx.send(JSON.stringify(frame));
    }
  } catch {
    // expected: the requesting browser socket died while the box was answering — the session
    // exists on the box and the catalog merge is what re-surfaces it.
  }
}

/**
 * Refuse a forwarded create on the requesting browser socket (one frame, one result).
 *
 * `machine`/`machineName` ride every refusal so it is VISIBLE. Both clients gate the
 * machine-error toast on `/^machine_/.test(code) || !!msg.machine` (public/index.html:4467,
 * public/m/app.js:5638), so a hub code such as `peer_credential_missing`, or any box code relayed
 * from a forwarded create (`rate_limited`, `create_in_progress`, …), was console-only before this.
 * `machine` is the requested instance id as a STRING — the desktop dedupes its toast key on
 * `String(msg.machine)`. Same shape as `forwardLifecycleRequest`'s 503 body
 * (lib/remote-machine-catalog.js). `code`/`message` are untouched.
 *
 * The optional 6th `id` is the create's own idempotency key. It is added
 * AFTER the machine fields and only when non-empty, so the client can match the refusal to the
 * pending create it is holding and an id-less caller's frame keeps its exact key set.
 */
function _fail(ctx, code, detail, machineId, machineName, id = '') {
  const frame = {
    type: 'error',
    code: code || 'machine_unreachable',
    message: detail || 'The machine could not be reached.',
    machine: peerCredential._string(machineId, 200),
    machineName: peerCredential._string(machineName, 200),
  };
  const refusalId = peerCredential._string(id, 200);
  if (refusalId) frame.id = refusalId;
  _sendFrame(ctx, frame);
  return { ok: false, code: code || 'machine_unreachable', error: detail || '' };
}

/**
 * The hub's ONE line per forwarded create. Keys are a FIXED set in a fixed order
 * and `-` is the "no value" token (`<n|-1>` for the two durations, where `-1` means the push/dial
 * phase was never reached). The line is built for humans and greps, never parsed by code — the
 * machine-readable form of the same facts is the frame's own `timings` and the `_fail` code.
 *
 * The push's own sub-phases follow `totalMs=` (buildMs missingMs readMs uploadMs
 * manifestMs), read from `pushTimings` -- the SAME `timings` object push.js measures. Absent
 * or non-finite reads -1, and every pre-existing key keeps its position and spelling.
 *
 * appends ONE more key AFTER them -- `haveTreeMs`, the hub's O(1) "does the box already
 * hold this tree?" probe. It is last rather than first so its five keys keep the exact order and
 * spelling a reader already greps for; the phase runs before the missing check, but this line is
 * ordered for its readers, not chronologically.
 *
 * @param {{id: string, machine: string, agent: string,
 *          outcome: 'created'|'failed'|'unconfirmed'|'refused'|'blocked',
 *          code: string, pushMs: number, pushCode: string, timings: object,
 *          pushTimings: object, totalMs: number}} f
 */
function formatRemoteCreateLine(f) {
  const fields = f && typeof f === 'object' ? f : {};
  const t = fields.timings && typeof fields.timings === 'object' ? fields.timings : peerCredential._noTimings();
  const p = fields.pushTimings && typeof fields.pushTimings === 'object' ? fields.pushTimings : {};
  const ms = (value) => {
    const n = Number(value);
    return Number.isFinite(n) && n >= 0 ? Math.round(n) : -1;
  };
  const token = (value, max) => peerCredential._string(value, max) || '-';
  return `[remote-create] id=${peerCredential._string(fields.id, 200).slice(0, 8) || '-'}`
    + ` machine=${token(fields.machine, 160)} agent=${token(fields.agent, 40)}`
    + ` outcome=${token(fields.outcome, 40)} code=${token(fields.code, 80)}`
    + ` pushMs=${ms(fields.pushMs)} pushCode=${token(fields.pushCode, 80)}`
    + ` connectMs=${ms(t.connectMs)} helloMs=${ms(t.helloMs)} acceptedMs=${ms(t.acceptedMs)} replyMs=${ms(t.replyMs)}`
    + ` totalMs=${ms(fields.totalMs)}`
    + ` buildMs=${ms(p.buildMs)} missingMs=${ms(p.missingMs)} readMs=${ms(p.readMs)}`
    + ` uploadMs=${ms(p.uploadMs)} manifestMs=${ms(p.manifestMs)} haveTreeMs=${ms(p.haveTreeMs)}`;
}

/**
 * Forward an already-classified remote create. On success the box's own `created` frame is
 * re-emitted to the requesting browser socket with `machine`/`machineName` added and the
 * mirror registration is recorded; on failure the caller's socket gets exactly one typed `error`
 * frame and NOTHING is created locally.
 *
 * Every exit writes exactly ONE `[remote-create]` line (see formatRemoteCreateLine).
 * `outcome` is `created` on the box's `created`, `refused` for the hub-side refusals taken BEFORE the
 * dial (loop guard, the machine-row verdicts, the dsh/sign-in verdicts, a missing peer credential),
 * `failed` for everything after the dial starts (dial failures, timeouts, box error frames) and
 * `unconfirmed` for an ACCEPTED create the hub stopped waiting for.
 * `blocked` is the box's deterministic `resume-blocked`
 * refusal: a dial failure with a real answer, so `replyMs >= 0` and nothing was created.
 */
async function forwardRemoteCreate(ctx, msg, deps = {}) {
  const d = peerCredential._deps(deps);
  const startedAt = Date.now();
  const machineId = peerCredential._string(msg && msg.machine, 160);
  // The create's own idempotency key as the client minted it. It rides every
  // refusal frame (`_fail`'s 6th argument) so the client can match a failure to its pending create.
  const createId = peerCredential._string(msg && msg.id, 200);
  // bookkeeping, shared by every exit below. `_report` is the ONLY writer of the line, so a new
  // return path cannot silently skip it: route the return through `_refuse`/`_report`.
  let logMachine = machineId;
  let logId = createId;
  let pushMs = -1;
  let pushCode = '-';
  // The push's own sub-phases (`push.js`'s `timings`), carried to the line as
  // `pushTimings`. `null` until a push actually ran, so a create with nothing to push reads -1s.
  let pushTimings = null;
  let dialTimings = null;
  const _report = (result, outcome) => {
    console.log(formatRemoteCreateLine({
      id: logId,
      machine: logMachine,
      agent: peerCredential.remoteCreateAgentKey(msg) || '-',
      outcome,
      code: peerCredential._string(result && result.code, 80),
      pushMs,
      pushCode,
      pushTimings,
      timings: dialTimings,
      totalMs: Date.now() - startedAt,
    }));
    return result;
  };
  /** A hub-side refusal taken before any dial — never counted as a dial failure. */
  const _refuse = (result) => _report(result, 'refused');
  // one-hop guard. This function is reached ONLY when the create names a machine that is not
  // this instance (lib/ws/terminal-attach.js checks isRemoteMachineTarget first), so a request that
  // already carries the hop header is by definition a request to forward a forwarded create — the
  // A→B→C chain (and the A→B→A loop) forbids. Nothing is dialled and nothing is created.
  const forwardedBy = peerCredential.forwardedByOf(ctx);
  if (forwardedBy) {
    return _refuse(_fail(ctx, MACHINE_FORWARD_LOOP, `This create was already forwarded by ${forwardedBy}; a forwarded request is never forwarded again`, machineId, '', createId));
  }
  const row = peerCredential._findMachine(machineId, d);
  // The frame's `machineName` and every sentence below read the row's LABEL (a row
  // that is gone or unnamed reads the policy's generic word — never the id). `machine` stays the id.
  const machineName = row ? ownerNameOf(row) : machineOwnerName(machineId);
  if (!row) return _refuse(_fail(ctx, 'machine_unreachable', `machine ${machineName} is not registered on this hub`, machineId, '', createId));
  // The row is authoritative for the line's `machine` once it exists (mirrors `_fail`'s frame field).
  logMachine = peerCredential._string(row.instanceId, 160) || logMachine;
  if (!row.enabled) return _refuse(_fail(ctx, 'machine_unreachable', `machine ${machineName} is disabled`, machineId, machineName, createId));
  if (!peerCredential._string(row.url, 1000)) return _refuse(_fail(ctx, 'machine_unreachable', `machine ${machineName} has no url`, machineId, machineName, createId));
  if (peerCredential._string(row.health, 40) === 'unreachable') {
    return _refuse(_fail(ctx, 'machine_unreachable', `machine ${machineName} is unreachable`, machineId, machineName, createId));
  }
  // A box inside its planned-restart grace is coming back on its own, so the
  // create is refused with its OWN code — the client retries instead of falling back locally.
  if (peerCredential._string(row.health, 40) === 'restarting') {
    return _refuse(_fail(ctx, 'machine_restarting', `${machineName} is restarting — try again in a few seconds`, machineId, machineName, createId));
  }

  const payload = peerCredential.filterRemoteCreateForward(msg);
  // The optional GitHub selector is refused at the HUB when it is not a
  // canonical lower-case UUID -- nothing is dialled, and nothing silently degrades to the box's
  // default/unselected account. The receiving launch worker validates the reference against its OWN
  // store (a shape-valid id for an unknown/disabled/other-machine account is refused THERE).
  if (peerCredential.githubAccountForwardError(payload)) {
    return _refuse(_fail(ctx, 'invalid_argument', 'github_account_id must be a canonical lower-case account id', machineId, machineName, createId));
  }
  // The `dsh_remote_pending` refusal is GONE — a forwarded dsh create runs the
  // same handleCreate on the box, which resolves its own dsh binary, proxy port and route. The ONE
  // remaining dsh gate is the box's own installation verdict below: CTM never installs dsh on a box
  // (843 MB), so a hub that holds "this box has no dsh" refuses rather than dialling into a box-side
  // PATH failure. A box with no verdict at all is dialled exactly like any other agent.
  const agentKey = peerCredential.remoteCreateAgentKey(payload);
  if (agentKey === DSH_AGENT_KEY) {
    const notInstalled = peerCredential._boxAgentMissing(d, row, DSH_AGENT_KEY);
    if (notInstalled) {
      return _refuse(_fail(ctx, 'machine_agent_not_installed', `DeepSeek Harness is not installed on ${machineName}`, machineId, machineName, createId));
    }
  }
  // The box judges a create only by its manifest probe, so a box that is REACHABLE but has no
  // signed-in Claude/Codex CLI would happily spawn a session that opens at a login prompt. Refuse at
  // the hub instead, naming the box and the URL that fixes it. 'unknown' (never probed, unreachable
  // probe, unreadable body) and 'signed_in' both proceed: only an explicit `signedIn:false` refuses.
  // 'dsh' is skipped by construction: it has no CTM sign-in, so no verdict is consulted —
  // `agentAuthFor`'s map is `{claude, codex}` and reading `auth['dsh']` would be meaningless.
  const auth = agentKey && agentKey !== DSH_AGENT_KEY
    && d.registry && typeof d.registry.agentAuthFor === 'function'
    ? d.registry.agentAuthFor(row.instanceId)
    : null;
  if (auth && auth[agentKey] === 'signed_out') {
    const label = agentKey === 'codex' ? 'Codex' : 'Claude Code';
    return _refuse(_fail(ctx, 'machine_agent_signed_out', `${label} is not signed in on ${machineName} — open ${row.url} → AI Providers → Coding Agents → Sign in`, machineId, machineName, createId));
  }
  // Hand the box this hub's skills/plugins BEFORE the dial. A failure here is
  // recorded on the machine row and emitted as a diagnostic, and the forward below runs either way —
  // skills are a convenience, and NOTHING about this call may change the create's outcome (
  // the forwarded frame is untouched by construction; the push never touches `payload`). The decision
  // is synchronous, so a create with nothing to push (a shell create, an unknown platform, no
  // credential) reaches the dial without yielding.
  const bundlePush = peerCredential.pushAgentBundleForCreate(d, row, payload, agentKey);
  if (bundlePush) {
    // The push wait (≤10 s) used to be invisible; it is now pushMs/pushCode on the line.
    // pushMs prefers push.js's own `timings.totalMs` (the push's account of itself) and falls
    // back to the caller's measured wait, so a push that RAN is never reported as `-1`.
    const pushStartedAt = Date.now();
    const pushResult = await bundlePush;
    pushMs = _pushMs(pushResult, Date.now() - pushStartedAt);
    pushCode = pushResult && pushResult.ok === true ? 'ok' : peerCredential._string(pushResult && pushResult.code, 80) || '-';
    // Push.js puts `timings` on EVERY result, success or failure, so the
    // line can always split the push into its own sub-phases.
    pushTimings = pushResult && typeof pushResult.timings === 'object' ? pushResult.timings : null;
  }
  // The machine's DISPLAY name rides the dial deps so a credential-less refusal can name the box
  // the operator has to configure, not just "the machine".
  const result = await peerCredential.sendRemoteCreate({
    machineUrl: row.url,
    payload,
    // The moment the box says it ADMITTED the create (phase A ends here, arms
    // phase B). The mirror registration is recorded and the frame is relayed to the browser with the
    // same machine/machineName shape as the `created` relay below — so the client's pending create
    // turns into "starting on ‹machine›" instead of waiting out the whole box-side create.
    onAccepted: (frame) => {
      recordMirrorSession(frame.id, row);
      _sendFrame(ctx, {
        ...frame,
        machine: peerCredential._string(row.instanceId, 160),
        machineName: peerCredential._string(row.displayName, 200),
      });
    },
    // The TARGET's instanceId rides the dial deps so the credential is chosen per machine
    // a legacy env-token box that never joined the pool is dialled with the env bearer, not with a
    // pool secret it would 401. the row (`deps.row`, read by `_dialRow`) rides
    // them too, so the WS dial of a LAN-paired box carries its pin — this create path holds the row
    // already and the production deps hand it nothing else.
    deps: { ...d, machineName: peerCredential._string(row.displayName, 200), instanceId: peerCredential._string(row.instanceId, 160), row },
  });
  dialTimings = result.timings || null;
  // The box's own refusal (`rate_limited`, `create_in_progress`, `session_exists`, …) and every
  // local dial failure reach the browser HERE: `_fail` re-emits `code`/`message` verbatim and adds
  // the machine fields, so neither a hub code nor a relayed box code is console-only.
  // A missing peer credential is the one dial-path code that is NOT a dial failure: nothing was
  // dialled, so it reads as a hub refusal exactly like the refusals above.
  if (!result.ok) {
    // The box answered with
    // a `resume-blocked` frame. That frame IS the answer the browser already knows how to render (the
    // resume-blocked card), so it is relayed VERBATIM with machine/machineName added — exactly the
    // `created`/`create-accepted` relay shape above — and NO `_fail` error frame is sent alongside it
    // (one create, one terminal frame). Nothing was created, so no mirror row and no catalog refresh.
    // The outcome token is `blocked`, distinct from `failed`/`unconfirmed`/`refused`, with replyMs>=0.
    if (result.blockedFrame) {
      _sendFrame(ctx, {
        ...result.blockedFrame,
        machine: peerCredential._string(row.instanceId, 160),
        machineName: peerCredential._string(row.displayName, 200),
      });
      // The result carries the token as well as the frame, so a programmatic caller (the resume
      // lane in lib/remote-machine-catalog.js) can branch on it without sniffing `blockedFrame`.
      return _report({ ok: false, code: result.code, error: result.error, blocked: true }, 'blocked');
    }
    const failure = _fail(ctx, result.code, result.error, machineId, machineName, createId);
    if (result.code === PEER_CREDENTIAL_MISSING) return _refuse(failure);
    // The box ACCEPTED this create (hence the code) and then went quiet — a warning, not
    // a failure. The box runs the create to completion, so the catalog refresh runs here too,
    // exactly as it does on the success path: the session must appear the moment the box commits it.
    if (result.code === MACHINE_CREATE_UNCONFIRMED) {
      _refreshCatalog(d, row.instanceId);
      return _report(failure, 'unconfirmed');
    }
    return _report(failure, 'failed');
  }

  const frame = result.frame || {};
  const sessionId = peerCredential._string(frame.id || payload.id, 200);
  if (sessionId) {
    logId = sessionId;
    recordMirrorSession(sessionId, row);
  }
  _sendFrame(ctx, {
    ...frame,
    machine: peerCredential._string(row.instanceId, 160),
    machineName: peerCredential._string(row.displayName, 200),
  });
  _refreshCatalog(d, row.instanceId);
  return _report({ ok: true, sessionId, machineInstanceId: peerCredential._string(row.instanceId, 160) }, 'created');
}

/**
 * The fire-and-forget catalog refresh. "right after a forwarded create" is a
 * catalog refresh trigger — the new session must appear in the hub's merged list at once, not on the
 * next ~15 s probe sweep. Fire-and-forget: the in-memory mirror registration already makes the relay
 * work, so a catalog fault is a stale list, never a failed create. Both the `created` outcome and the
 * `unconfirmed` one take it — the box owns the create in either case.
 */
function _refreshCatalog(d, instanceId) {
  if (typeof d.refreshCatalog !== 'function') return;
  try { d.refreshCatalog(peerCredential._string(instanceId, 160)); } catch { /* expected: a catalog fault never fails a create */ }
}

/**
 * The push's own account of how long it cost when it has one
 * else the caller's measured wait. Never a negative number: a push that RAN is `>= 0`, and only a
 * push that never ran is `-1` (which the call site simply does not call this for).
 */
function _pushMs(result, measuredMs) {
  const total = Number(result && result.timings && result.timings.totalMs);
  if (Number.isFinite(total) && total >= 0) return Math.round(total);
  const measured = Number(measuredMs);
  return Number.isFinite(measured) && measured >= 0 ? Math.round(measured) : -1;
}

/** Record (or refresh) the in-memory mirror registration for a session this hub created on a box. */
function recordMirrorSession(sessionId, machineRow) {
  const id = peerCredential._string(sessionId, 200);
  if (!id) return null;
  const entry = {
    machineInstanceId: peerCredential._string(machineRow && machineRow.instanceId, 160),
    machineName: peerCredential._string(machineRow && machineRow.displayName, 200),
    at: Date.now(),
  };
  S._mirrorSessions.set(id, entry);
  return entry;
}

/**
 * The SINGLE read seam every relaying caller uses — "which machine owns this ctm
 * session id". It is the UNION over the in-memory registrations above, the live catalog
 * (lib/remote-machine-catalog.js) and the at-rest sync mirror rows, so a hub RESTART restores
 * relaying from the first catalog fetch (or from the sync mirror rows) with no user action — the
 * in-memory map alone would forget every relay.
 *
 * The union lives in lib/remote-machine-catalog.js. The require is lazy and one-directional (this
 * module -> the catalog; the catalog takes this module as an injected peer, wired by server.js), so
 * the lib/** graph stays acyclic and boot order is never load-bearing. The raw-map read below stays
 * O(1) for this module's own callers.
 */
function getMirrorSessionMachine(ctmSessionId) {
  try {
    return require('../../remote-machine-catalog').getMirrorSessionMachine(ctmSessionId) || null;
  } catch {
    // REPORT: a catalog fault degrades to the in-memory registrations, which is strictly less
    // knowledge — never more.
    return getLocalMirrorSession(ctmSessionId);
  }
}

/**
 * Drop a registration once the hub relayed the session's kill: the box is the authority from then
 * on (the catalog re-reads it as exited), and without this every create this process ever relayed
 * would stay pinned in the map for the life of the process.
 */
function forgetMirrorSession(sessionId) {
  return S._mirrorSessions.delete(peerCredential._string(sessionId, 200));
}

/** The in-memory registrations ONLY (no catalog, no sync mirror) — one map read. */
function getLocalMirrorSession(ctmSessionId) {
  return S._mirrorSessions.get(peerCredential._string(ctmSessionId, 200)) || null;
}

/** read seam: every mirror registration this process holds. */
function listMirrorSessions() {
  return [...S._mirrorSessions.entries()].map(([sessionId, row]) => ({ sessionId, ...row }));
}

/** Test seam: the mirror map is module state and must never leak between tests. */
function _resetMirrorSessionsForTests() {
  S._mirrorSessions.clear();
}
exports._sendFrame = _sendFrame;
exports._fail = _fail;
exports.formatRemoteCreateLine = formatRemoteCreateLine;
exports.forwardRemoteCreate = forwardRemoteCreate;
exports._refreshCatalog = _refreshCatalog;
exports._pushMs = _pushMs;
exports.recordMirrorSession = recordMirrorSession;
exports.getMirrorSessionMachine = getMirrorSessionMachine;
exports.forgetMirrorSession = forgetMirrorSession;
exports.getLocalMirrorSession = getLocalMirrorSession;
exports.listMirrorSessions = listMirrorSessions;
exports._resetMirrorSessionsForTests = _resetMirrorSessionsForTests;
