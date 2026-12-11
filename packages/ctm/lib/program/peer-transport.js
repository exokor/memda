'use strict';

// The transport primitive every program op crosses a machine boundary with, plus the
// op registry that makes every later op a handler-only addition.
//
//   A (sender) --sendToMachine({machineInstanceId, callerSessionId, op, args})-->
//        deps.hubBridgeBox.call({ machine, callerSessionId, op, args, deadlineMs })
//          * the named machine holds a CONTROL link to us (it IS a connected hub): the frame goes
//            there unchanged — the DIRECT path.
//          * otherwise, for a RELAYABLE op: relayed one hop through a connected machine as
//            `relay.<op>` with args {target, args} (lib/hub-bridge-box.js `_selectAndSend`); the hub
//            resolves the name, decides the pair policy and forwards to the target's own
//            POST /api/hub-bridge/relay, where the op runs (lib/hub-bridge-ops.js `createRelayOp`).
//        -> {ok:true, result} | {ok:false, code, message, retryable}
//
// "Peers are pool members over direct links … Program ops go over the direct mesh link. If
// there is none, they are relayed through any pool member that has a link to the target. If there is
// neither, the answer is machine_unreachable (typed, never a local fallback)." Membership, pairing
// and trust are the hub lane's business (lib/machine-registry.js, lib/hub-bridge-access.js); this
// module only names the outcome and never runs anything locally.
//
// the wire is NAMED OPS ONLY and the set is closed (PROGRAM_OPS, lib/program/program-op-names.js).
// An op this module does not know is refused locally (`op_not_allowed`) — it is never put on the
// wire as a free-form call.
//
// one flag (CTM_PROGRAM_POOL, lib/program/pool-flag.js). OFF: nothing is sent
// (`program_pool_disabled`), and — because registerProgramOps is not called either — a peer that
// still asks for a program op gets the hub lane's own `op_unknown`, which maps to
// `peer_without_program_pool` here. That is exactly the answer a peer running earlier code gives,
// which is why the two cases need no separate code.
//
// RELAY IDENTITY (read end to end; the caller is not verified on the target — reported
// to the owner (recorded in the work report): on a RELAYED op the target's op sees the ORIGINAL
// caller's machine id in `callCtx.machineInstanceId` and the original `callerSessionId`, both taken
// from the hub-supplied body `{actor}` (lib/api/hub-bridge.js:155-160) — the hub asserts them after
// its OWN check on the frame it received (lib/hub-bridge.js:411-433), and the target
// authenticates the HUB with the peer bearer (lib/auth-rules.js:420 `peerControl: true`). The
// target does not — and with today's route cannot — re-derive the caller session's owning machine.
// A handler registered here must therefore treat `callCtx.callerSessionId` as HUB-ATTESTED, not as
// target-verified authority.

const { programPoolEnabled } = require('./pool-flag');
const { PROGRAM_OPS } = require('./program-op-names');
// The session-group replica trio has no
// caller SESSION — replication is machine-level traffic (`callerSessionId: ''`) — so the hub's
// caller-session ownership check must be skipped for these three ops and no other. The set is read
// from lib/hub-bridge.js (the same one lib/hub-bridge-box.js's local-origin lane consults), so the
// lane and this registry can never drift apart.
const { MACHINE_SCOPED_RELAY_OPS } = require('../hub-bridge');
// The relay factory (lib/hub-bridge-ops.js:834). Top-level on purpose: hub-bridge-ops.js requires
// lib/hub-bridge.js only INSIDE its functions, so this edge is not part of a cycle, and
// lib/hub-bridge.js reads PROGRAM_OPS from the leaf module above rather than from this file.
const { createRelayOp } = require('../hub-bridge-ops');

/** "= the Memda program tools' default timeout_ms" — one deadline for every program op. */
const PEER_DEADLINE_MS = 30000;

// The four categories the peer lane can answer with, mapped onto the program lane's own
// vocabulary. `retryable` is the reconciler's hint: only the transport-shaped failures are
// worth a resend — a peer that does not know the op, a caller the hub cannot vouch for, or an
// argument body the lane refuses is a REQUEST problem, and resending it changes nothing.
const PEER_ERROR_MAP = Object.freeze({
  hub_unreachable: { code: 'machine_unreachable', retryable: true },
  machine_unreachable: { code: 'machine_unreachable', retryable: true },
  hub_busy: { code: 'machine_unreachable', retryable: true },
  // The box-side deadline is reported AS `hub_unreachable`/'deadline' (lib/hub-bridge-box.js:_send);
  // both spellings are accepted so a caller-side timeout can never leak through unmapped.
  deadline: { code: 'machine_unreachable', retryable: true },
  op_unknown: { code: 'peer_without_program_pool', retryable: false },
  caller_session_not_on_machine: { code: 'caller_not_verified', retryable: false },
  args_too_large: { code: 'args_too_large', retryable: false },
  // "may have run" is distinct from "never sent". The signed peer lane answers
  // `outcome_unknown` when a byte reached the peer's handler (lib/hub-bridge-peer.js `_outcomeUnknown`)
  // and `peer_deadline` when the call's own total deadline expired (which can be after the write), so
  // both map to `outcome_unknown` with `retryable:false` — a reconciler must NOT resend an op that may
  // already have run. Only the pre-wire failures above stay `machine_unreachable`/retryable.
  outcome_unknown: { code: 'outcome_unknown', retryable: false },
  peer_deadline: { code: 'outcome_unknown', retryable: false },
});

/** A protocol-shaped op/error code, or '' — the same shape check lib/hub-bridge.js applies. */
function _protocolCode(value) {
  const raw = typeof value === 'string' ? value : '';
  return /^[a-z][a-z0-9_]{0,39}$/.test(raw) ? raw : '';
}

/**
 * One peer-lane error -> this module's `{ok:false, code, message, retryable}`. A code
 * the table does not know keeps ITS OWN code (never renamed, never swallowed) and is not retryable.
 */
function mapPeerError(error) {
  const source = error && typeof error === 'object' ? error : {};
  const sourceCode = _protocolCode(source.code) || 'op_failed';
  const mapped = PEER_ERROR_MAP[sourceCode];
  return {
    ok: false,
    code: mapped ? mapped.code : sourceCode,
    message: String(source.message || sourceCode),
    retryable: mapped ? mapped.retryable : false,
  };
}

/** A refusal this module raises itself (never a peer's answer). */
function _refusal(code, message, retryable = false) {
  return { ok: false, code, message, retryable };
}

/** the requested deadline, clamped to [1000, PEER_DEADLINE_MS]; the default otherwise. */
function _deadlineMs(raw) {
  const value = Number(raw);
  if (!Number.isFinite(value) || value <= 0) return PEER_DEADLINE_MS;
  return Math.min(Math.max(1000, Math.floor(value)), PEER_DEADLINE_MS);
}

/**
 * send ONE program op to `machineInstanceId` and get its answer. Resolves
 * `{ok:true, result}` or `{ok:false, code, message, retryable}`; never rejects; never runs the op
 * locally.
 *
 * @param {{machineInstanceId:string, callerSessionId:string, op:string, args?:object, deadlineMs?:number}} req
 *   `deadlineMs` is optional and clamped to [1000, {@link PEER_DEADLINE_MS}] (default
 *   {@link PEER_DEADLINE_MS}) — a later caller passes a shorter deadline for a read-only fetch.
 * @param {{hubBridgeBox:{call:Function}, poolEnabled?:()=>boolean}} deps
 *   `hubBridgeBox.call` is required (lib/hub-bridge-box.js). `poolEnabled` defaults to the
 *   reader (lib/program/pool-flag.js) and is read at CALL time, so a flag flip is picked up.
 * @returns {Promise<{ok:true, result:any, truncated?:boolean}|{ok:false, code:string, message:string, retryable:boolean}>}
 */
async function sendToMachine(req = {}, deps = {}) {
  const machineInstanceId = String(req.machineInstanceId || '');
  const callerSessionId = String(req.callerSessionId || '');
  const op = String(req.op || '');
  const args = req.args === undefined ? {} : req.args;
  const deadlineMs = _deadlineMs(req.deadlineMs);

  const poolEnabled = typeof deps.poolEnabled === 'function' ? deps.poolEnabled : programPoolEnabled;
  // the flag is the FIRST read, so a disabled pool never touches a link — not even to learn
  // the target is unknown.
  if (poolEnabled() !== true) {
    return _refusal('program_pool_disabled', 'CTM_PROGRAM_POOL=0 on this machine');
  }
  // the closed set. A name outside it is refused HERE, before any frame exists.
  if (!PROGRAM_OPS.includes(op)) {
    return _refusal('op_not_allowed', `'${op}' is not a program op (${PROGRAM_OPS.join(', ')})`);
  }
  // a program op is addressed to a POOL MEMBER, always. An absent target must not fall through
  // to lib/hub-bridge-box.js `_selectAndSend` no-`machine` branch (the session's creator hub),
  // which would run the op on the HUB — a local fallback, exactly what forbids. Fail closed.
  if (!machineInstanceId.trim()) {
    return _refusal('machine_required', 'machineInstanceId is required: a program op is addressed to a pool member');
  }
  if (typeof deps.hubBridgeBox?.call !== 'function') {
    // A wiring fault, named rather than thrown: the caller (a route or the reconciler) answers with
    // a status, and "the box lane is not wired" must not read as "the machine is unreachable".
    return _refusal('bridge_not_wired', 'hubBridgeBox.call is not wired on this machine');
  }

  let answer;
  try {
    answer = await deps.hubBridgeBox.call({
      machine: machineInstanceId,
      callerSessionId,
      op,
      args,
      deadlineMs,
    });
  } catch (error) {
    // REPORT: `call()` is documented never to reject ; a reject is still a named refusal here
    // rather than a rejection escaping into the caller's request path.
    return mapPeerError(error);
  }
  if (answer && answer.ok === true) {
    return {
      ok: true,
      result: answer.result === undefined ? null : answer.result,
      // the lane caps a result at 1 MiB. The flag is passed through rather than dropped — a
      // truncated answer that looked complete would be worse than the truncation itself.
      ...(answer.truncated ? { truncated: true } : {}),
    };
  }
  return mapPeerError(answer && answer.error ? answer.error : {});
}

/**
 * register the six program ops plus the six `relay.program.*` ops that make a target which is NOT this machine
 * reachable in one hop, via the SAME relay factory the fs/exec ops use.
 *
 * `deps.handlers[op](args, callCtx)` is the handler slot later ops fill; `callCtx` is what
 * lib/hub-bridge.js:278-281 passes ({link, machineInstanceId, callerSessionId, op, tier, now,
 * hubInstanceId}) and the caller is already verified by the hub's check at :420-433 before the
 * handler is reached. Call this ONLY when the flag is on (server/init/13.js): with the flag
 * off nothing is registered, so a peer's program op is the lane's own `op_unknown`.
 *
 * @param {{registerOp:Function, listOps?:Function}} hubBridge
 * @param {{handlers?:Record<string,Function>}} [deps]
 */
function registerProgramOps(hubBridge, deps = {}) {
  if (!hubBridge || typeof hubBridge.registerOp !== 'function') {
    throw new TypeError('registerProgramOps: hubBridge.registerOp must be a function');
  }
  const handlers = deps && typeof deps.handlers === 'object' && deps.handlers ? deps.handlers : {};
  // The session-group replica trio carries no caller session, so BOTH names it is
  // reachable under — the direct op and its `relay.` form — must tell the hub's `handleRequest` to
  // skip its caller-session ownership check (`def.machineScoped === true`, lib/hub-bridge.js:270/624).
  // Every other program op keeps today's guard byte for byte. The list is the shared frozen set
  // (lib/hub-bridge.js), not a second copy, so this registry and lib/hub-bridge-box.js agree.
  const machineScoped = (op) => MACHINE_SCOPED_RELAY_OPS.includes(op);
  for (const op of PROGRAM_OPS) {
    const handler = handlers[op];
    hubBridge.registerOp(op, {
      tier: 'none',
      ...(machineScoped(op) ? { machineScoped: true } : {}),
      run: async (args, callCtx) => (typeof handler === 'function'
        ? handler(args, callCtx)
        // This change ships the transport only: every op is present and NAMED, so a caller gets
        // `op_not_ready` (the op exists, its handler does not) rather than `op_unknown`.
        : { ok: false, error: { code: 'op_not_ready' } }),
    });
  }
  for (const op of PROGRAM_OPS) {
    const relayOp = createRelayOp(op, 'none', deps);
    hubBridge.registerOp(`relay.${op}`, machineScoped(op) ? { ...relayOp, machineScoped: true } : relayOp);
  }
  return hubBridge;
}

module.exports = {
  PROGRAM_OPS,
  PEER_DEADLINE_MS,
  mapPeerError,
  sendToMachine,
  registerProgramOps,
};
