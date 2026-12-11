'use strict';

// ---------------------------------------------------------------------------------------------
// The HUB RELAY ops
// ---------------------------------------------------------------------------------------------
//
// Split out of lib/hub-bridge-ops.js purely to keep that file under its
// 1500-line `lint/file-size.config.json` cap: the relay factory and its registration are one
// self-contained unit with no state of their own. `lib/hub-bridge-ops.js` still re-exports every name
// below under its old name, so no caller or test changed. Requires here are lazy inside the functions
// (production singletons do not exist at boot) or point at a leaf module (`./machine-labels`), so this
// module adds no load-order edge and no dependency cycle.
//
// The forward leg (`remote-machine-proxy.forwardMachineHttp`) is NO LONGER required
// here — it is injected by `lib/hub-bridge-ops.js` (which already reaches the DB stack), so a test that
// drives a relay op no longer drags `db.js` + its `session-history.js` / `regex-scan-bound.js` closure
// into its require set (test-reach ratchet). The relay default refuses with `relay_forward_unwired`.

const { resolveMachineRef } = require('./machine-labels');
// The durable old->new machine-id graph, so a re-minted id still
// resolves to THIS machine (never to a forward leg). A leaf module — no cycle.
const { canonicalMachineId } = require('./machine-identity-continuity');
// The two leaves (no I/O, no require back), so a relay refusal names the card EXACTLY as the owner's
// inbox renders it — its title and its `#<8-hex ref>` — and never a bare UUID.
const { ownerAskShortRef } = require('./owner-ask-ref');
const { accessAskTitle } = require('./owner-ask-titles');
// A relay names its target through the ONE
// label policy — never `name || id`, and never a bare id.
const { ownerNameOf, machineOwnerName, THIS, ANOTHER } = require('./machine-owner-label');

/** The op refusal shape the whole bridge family uses (`lib/hub-bridge-ops.js` `_namedError`). */
function _namedError(code, message) {
  return Object.assign(new Error(message), { code });
}

// The forward's budget. `exec` may legitimately run 120 s (EXEC_MAX_TIMEOUT_MS), so the
// forward waits 5 s longer than the inner op's OWN deadline — and never past 122 s, whatever a caller
// puts in `timeout_ms` (the inner op clamps itself to 120 s, so 122 000 is the honest ceiling).
const RELAY_EXEC_TIMEOUT_MAX_MS = 122000;
// The forward's budget for a caller that named none, and for the read ops (which have no deadline).
const RELAY_DEFAULT_TIMEOUT_MS = 30000;
const RELAY_TIMEOUT_SLACK_MS = 5000;
// The empty-target refusal's own code (`machine` is the target; without one there is nothing to
// resolve — the caller meant a local op and should not have used a relay name).
const RELAY_TARGET_REQUIRED_CODE = 'bad_request';

/**
 * The relay op's dependencies, with production defaults resolved LAZILY (this module is required by
 * server.js at boot, before the catalog / proxy / access singletons exist — an eager require would
 * just move the load-order problem). Every dep is injectable, so a unit test never opens a socket,
 * a registry or the trust file.
 */
function _relayDeps(deps = {}) {
  const d = deps && typeof deps === 'object' ? deps : {};
  return {
    machineRows: typeof d.machineRows === 'function'
      ? d.machineRows
      : () => require('./remote-machine-catalog').machineRows(),
    selfInstanceId: typeof d.selfInstanceId === 'function'
      ? d.selfInstanceId
      : () => require('./hub-bridge').selfIdentity().instanceId,
    // The SAME `selfIdentity()` display name the hub publishes (the one `selfName` on every frame
    // carries) — the caller-name fallback and the refusal's `memda_owner_ask_status {"machine":…}`
    // rider both name THIS machine, never its raw instance id.
    selfDisplayName: typeof d.selfDisplayName === 'function'
      ? d.selfDisplayName
      : () => require('./hub-bridge').selfIdentity().displayName,
    now: typeof d.now === 'function' ? d.now : () => Date.now(),
    // The forward leg to the target's own `POST /api/hub-bridge/relay`. It is WIRED by
    // `lib/hub-bridge-ops.js` (`registerRelayOps` / `createRelayOp`), which injects the production
    // `remote-machine-proxy.forwardMachineHttp` — this module must NOT require the DB-stack proxy
    // itself, or every test that reaches a relay op drags the whole db.js require closure in and
    // pushes `lib/regex-scan-bound.js` over the test-reach ratchet. An op built with no
    // `forward` therefore refuses LOUDLY instead of silently following an accidental default.
    forward: typeof d.forward === 'function'
      ? d.forward
      : () => Promise.reject(_namedError(
        'relay_forward_unwired',
        'relay forward is not wired: build the relay op through lib/hub-bridge-ops.js '
        + 'registerRelayOps()/createRelayOp(), which injects the remote-machine-proxy forward leg',
      )),
    access: d.access && typeof d.access.decideRelay === 'function' ? d.access : require('./hub-bridge-access'),
    // The pair policy read on its OWN, so the
    // self-brokered lane can honour a `never` without paying for the pair-keyed ask `decideRelay` would
    // raise. Resolved through the SAME access dep the pair decision uses (its production default is
    // lib/hub-bridge-access, whose `relayTrust` this is) and injectable on its own for a unit test.
    relayTrust: typeof d.relayTrust === 'function'
      ? d.relayTrust
      : (actorId, targetId) => (d.access && typeof d.access.relayTrust === 'function'
        ? d.access.relayTrust(actorId, targetId)
        : require('./hub-bridge-access').relayTrust(actorId, targetId)),
    runLocalOp: typeof d.runLocalOp === 'function'
      ? d.runLocalOp
      : (...args) => require('./hub-bridge').runLocalOp(...args),
    // The SAME resolver the calling box uses, so the hub accepts `coordinator` and
    // excludes the phone-alias label too. NO `self` is passed (steps (c)/(d) keep today's behaviour).
    coordinatorId: typeof d.coordinatorId === 'function'
      ? d.coordinatorId
      : () => { try { return String((require('./population-configuration').currentPopulationConfiguration().assignment || {}).coordinatorIds?.[0] || ''); } catch { return ''; /* expected: no configured population — no role name */ } },
    excludeLabels: typeof d.excludeLabels === 'function'
      ? d.excludeLabels
      : () => { try { const p = require('./phone-origin-follow'); return [p.activePhoneOriginStatus()?.slug || p.DEFAULT_SLUG]; } catch { return []; /* expected: no phone alias wired — nothing to exclude */ } },
  };
}

/** This machine's own relay origins, read off its row in `rows` when it has one, so a
 *  `target` naming THIS machine by a relay label still resolves to it (and is then refused as
 *  ambiguous rather than silently sent elsewhere). No row, or an unreadable one, is `[]`. */
function _selfRelayOrigins(rows, selfId) {
  const row = rows.find((candidate) => String((candidate && candidate.instanceId) || '') === selfId);
  const origins = row && row.peer && Array.isArray(row.peer.relayOrigins) ? row.peer.relayOrigins : [];
  return origins;
}

/** Is `id` this machine — same string, or the same machine under a
 *  PROVEN earlier id (lib/machine-identity-continuity's alias graph)? With no proof recorded every id
 *  canonicalizes to itself, so this is plain equality and never widens on a guess. */
function _sameMachine(id, selfId) {
  const left = String(id || '');
  const right = String(selfId || '');
  if (!left || !right || left === right) return left === right;
  return canonicalMachineId(left) === canonicalMachineId(right);
}

/** The enabled pool members a target name may resolve against (a registry fault matches none). */
function _relayMemberRows(deps) {
  try {
    const rows = deps.machineRows();
    return Array.isArray(rows) ? rows.filter((row) => row && row.enabled !== false) : [];
  } catch {
    return []; // REPORT via the machine_unknown refusal below: an unreadable registry matches nothing
  }
}

/** The calling box's display name for the pair key's `machineName` and the relay body.
 *
 * The roster (`_relayMemberRows`) EXCLUDES this
 * machine — it is the peer list — so the local-origin lane (which calls with this machine's own id,
 * lib/hub-bridge-box.js ~:1238) found no row and the caller rendered as a bare instance id
 * (`ctm-box-alpha-3456`). The caller IS this machine in that lane, and `selfIdentity().displayName` is
 * the name the hub already publishes, so it is the honest answer. A caller id that is neither in the
 * roster nor this machine keeps the id (the only fact available) rather than borrowing a name.
 */
function _relayCallerName(rows, callerId, selfId, selfName) {
  const row = rows.find((candidate) => String((candidate && candidate.instanceId) || '') === callerId);
  const listed = String((row && row.displayName) || '');
  if (listed) return listed;
  const own = String(selfName || '').trim();
  if (own && (!callerId || callerId === selfId)) return own;
  // An id that resolves to no roster row and is not this machine reads "another machine", never the
  // raw id (the id stays in the machine-readable `machine`/pair fields).
  return machineOwnerName(callerId, { fallback: ANOTHER });
}

/** The ask's idle life — how long it stays open after its last ACTIVITY
 *  (`lib/hub-bridge-pending.js` ASK_IDLE_TTL_MS, the constant the pending store itself prunes on, so
 *  the rider can never disagree with the store). Read through a lazy require — this module is loaded at
 *  boot, before the store module's own deps exist — so the refusal's expiry rider can never be
 *  "unknown" and never breaks a refusal. The holder's 24 h hard cap still applies on top. */
function _askIdleTtlMs() {
  try {
    const value = Number(require('./hub-bridge-pending').ASK_IDLE_TTL_MS);
    return Number.isFinite(value) && value > 0 ? value : 1800000;
  } catch {
    /* expected: relay refuses before the pending module loads — the documented 30 min idle life */
    return 1800000;
  }
}

/**
 * The refusal a gated relay answers with — the SAME riders the local lane's `_gateRefusal`
 * (`lib/hub-bridge.js` ~:759) carries, so one incident reads the same on either lane:
 *
 *   - every code: `tier` (+ `pendingId` when an ask was raised);
 *   - `hub_grant_required`: `shortRef`, `askTitle` and `askExpiresAt`, and a sentence naming the
 *     card the way the owner's need-you inbox renders it — `"<title>" (#<ref>)` — plus the status read
 *     that answers where it stands. `holderName` is the machine HOLDING the ask: the pair decision (and
 *     with it the pending row) happens HERE, on the machine brokering the relay, so it is this machine.
 *
 * The title is built by the ONE builder (`lib/owner-ask-titles.js` `accessAskTitle`) in its relay form,
 * so it is byte-for-byte the card's own title and never the internal "actor → target" pair label.
 *
 * @param {{code:string, tier:string, callerName:string, targetName:string, pendingId?:string,
 *          holderName?:string, now?:() => number}} fields
 * @returns {Error} the named refusal, riders attached
 */
function _relayRefusal(fields) {
  const { code, tier, callerName, targetName } = fields;
  const pendingId = String((fields && fields.pendingId) || '');
  const holderName = String((fields && fields.holderName) || '').trim() || targetName;
  const error = _namedError(code, `${tier} is not granted for ${callerName} on ${targetName}`);
  error.tier = tier;
  if (code !== 'hub_grant_required') return error;
  error.pendingId = pendingId;
  // `access:<pendingId>` is the id the card is stamped with (`lib/owner-asks.js` accessAsks),
  // so the ref is the same eight hex characters on both screens.
  error.shortRef = pendingId ? ownerAskShortRef(`access:${pendingId}`) : '';
  error.askTitle = accessAskTitle({
    callerMachineName: callerName,
    tier,
    machineName: targetName,
    relay: { actorName: callerName, targetName },
  });
  // The ask's absolute expiry in ms — the machine-readable twin of the sentence below.
  // Since that instant is 30 min after the last ACTIVITY (the store's own ASK_IDLE_TTL_MS), not
  // 24 h: the relay's refusal must read the same rule the holder prunes on.
  const nowMs = typeof fields.now === 'function' ? Number(fields.now()) : Date.now();
  error.askExpiresAt = (Number.isFinite(nowMs) ? nowMs : Date.now()) + _askIdleTtlMs();
  if (error.shortRef) {
    error.message = `${tier} is not granted for ${callerName} on ${targetName}; the owner must allow "${error.askTitle}" (#${error.shortRef}) in the need-you inbox — it stays open while this session keeps checking (memda_owner_ask_status with wait_s) and closes 30 min after the last check; check it with memda_owner_ask_status {"ref":"${error.shortRef}","machine":"${holderName}"} before asking the owner, and pass wait_s to wait for the decision; one Allow covers this pair for 1 h`;
  }
  return error;
}

/**
 * ONE relayable op, forwarded to the target box over the existing peer HTTP leg and
 * run THERE by its own `POST /api/hub-bridge/relay`. The hub never runs the inner op itself — except
 * in the one case where the hub IS the resolved target (step d), where running it locally is what
 * "the owner executes" means.
 */
function createRelayOp(innerOp, tier, deps = {}) {
  const d = _relayDeps(deps);
  return {
    tier,
    run: async (rawArgs, callCtx = {}) => {
      const args = rawArgs && typeof rawArgs === 'object' ? rawArgs : {};
      const callerId = String(callCtx.machineInstanceId || '');
      const callerSessionId = String(callCtx.callerSessionId || '');
      const innerArgs = args.args && typeof args.args === 'object' ? args.args : {};

      // (a): the target name is required — an absent one is a malformed relay call.
      const wanted = String(args.target || '').trim();
      if (!wanted) throw _namedError(RELAY_TARGET_REQUIRED_CODE, `relay.${innerOp} requires a 'target' machine name`);

      // (b): resolve over the ENABLED members only — exact instance id, then a UNIQUE
      // case-insensitive display label, then a UNIQUE base label. Two boxes that published the same
      // name both carry the disambiguated label, so the bare name is REFUSED (machine_ambiguous)
      // instead of being sent to whichever row happened to sort first. A miss names every member, so
      // the caller can correct the name in one shot.
      //
      // Resolved through `resolveMachineRef` (not `resolveMemberByName`) so the resolver's
      // `via` rides out with the answer — the SAME name space and the SAME `machine_ambiguous` /
      // `machine_unknown` refusals, plus the self match this machine can now see. `opts.self` is this
      // machine's own identity, so a name that resolves HERE is recognised as such rather than
      // silently executed elsewhere.
      const rows = _relayMemberRows(d);
      const selfId = String(d.selfInstanceId() || '');
      // This machine's own display name — the caller-name fallback for the local-origin lane and
      // the machine HOLDING the ask a refusal names (the pair decision runs here).
      const selfName = String(d.selfDisplayName() || '').trim();
      const resolved = resolveMachineRef(rows, wanted, {
        coordinatorId: d.coordinatorId(),
        excludeLabels: d.excludeLabels(),
        self: selfId ? { instanceId: selfId, displayName: selfName, relayOrigins: _selfRelayOrigins(rows, selfId) } : null,
      });
      if (resolved.code) throw _namedError(resolved.code, resolved.message);
      const isSelf = resolved.self === true;
      const target = isSelf ? null : resolved.row;
      const targetId = isSelf ? selfId : String(target.instanceId || '');
      // The target's owner-facing label — the local name for a self match, the row's label
      // otherwise — never the raw id.
      const targetName = isSelf
        ? (selfName || machineOwnerName(selfId, { fallback: THIS }))
        : ownerNameOf({ ...(target || {}), instanceId: targetId });
      // The resolver's provenance, carried into the audit/result below and the ONE thing
      // that decides whether a self match may run locally (step d).
      const resolveVia = String(resolved.via || '');

      // (c): the caller's own machine — exact id, or a PROVEN alias (refuse-only; see step d) — is never relayed to.
      if (targetId === callerId || _sameMachine(targetId, callerId)) {
        throw _namedError('relay_target_is_caller', `'${targetName}' is the calling machine; run it locally with Bash/Read`);
      }

      const callerName = _relayCallerName(rows, callerId, selfId, selfName);

      // (d): the hub IS the target. Running it locally is the owner executing, not a fallback —
      // `#relay-self` keeps this run's in-flight count separate from the outer frame's, so the cap
      // counts two real frames rather than colliding with itself.
      //
      // Local execution is allowed ONLY when the name matched this machine by its EXACT
      // instance id (`via === 'id'`). A self match by display name, base label, relay label or the
      // `coordinator` role word is the collision the relay must never resolve by accident — it is
      // refused instead of quietly running here.
      //
      // ALIAS-AWARE: an id this machine was PROVEN to be is this machine,
      // so a re-mint stays invisible here too — `machineRows` still carrying the retired id lands on the
      // same local run the exact id would. The `via === 'id'` rule is unchanged: a name match stays
      // ambiguous however it canonicalizes.
      if (selfId && (targetId === selfId || _sameMachine(targetId, selfId))) {
        if (resolveVia !== 'id') {
          throw _namedError(
            'relay_target_ambiguous_self',
            `'${wanted}' resolves to this machine by ${resolveVia || 'name'}; name it by its exact instance id (${selfId}) to run it here`,
          );
        }
        const verdict = await d.runLocalOp(innerOp, innerArgs, {
          machineInstanceId: `${callerId}#relay-self`,
          callerSessionId,
          via: 'relay:self',
          resolveVia,
        });
        if (!verdict || verdict.ok !== true) {
          const error = (verdict && verdict.error) || {};
          throw _namedError(
            String(error.code || 'op_failed'),
            String(error.message || error.code || `relay ${innerOp} failed on this machine`),
          );
        }
        return verdict.result;
      }

      // (e): the PAIR decision — for every caller EXCEPT this machine brokering its OWN call.
      //
      // The LOCAL-ORIGIN lane
      // (lib/hub-bridge-box.js ~:1290) runs `relay.<op>` with `machineInstanceId = self`, so the broker
      // and the caller are the SAME machine there. A pair verdict on that lane is the machine gating
      // itself: it adds no authority over the caller's own, and keying the ask by
      // `relayKey(self, target)` SPLITS the grant the owner already holds — the incident's whole
      // complaint was a second Allow for a pair the refusal copy says one Allow already covers for 1 h.
      // The target re-runs its OWN gate on the relay route under the ACTOR key (`lib/api/hub-bridge.js`
      // handleRelay -> bridge.handleRequest({kind:'relay', machineInstanceId: actor})), so forwarding is
      // sound: the target's gate is the whole decision, and its refusal (step g) is what the caller
      // quotes. A `never` is the CALLER's own veto, though, and is still honoured here exactly as today
      // (`hub_bridge_denied`, no pending row). Every non-self caller (a hub brokering box A -> box B)
      // keeps today's pair gate byte for byte.
      if (!(selfId && callerId === selfId)) {
        const decision = d.access.decideRelay({
          actorId: callerId,
          actorName: callerName,
          targetId,
          targetName,
          callerSessionId,
          tier,
          op: `relay.${innerOp}`,
          args: rawArgs.args,
        });
        if (!decision || decision.allow !== true) {
          const code = String((decision && decision.code) || 'hub_bridge_denied');
          throw _relayRefusal({
            code,
            tier,
            callerName,
            targetName,
            pendingId: String((decision && decision.pendingId) || ''),
            holderName: selfName,
            now: d.now,
          });
        }
      } else if (d.relayTrust(callerId, targetId) === 'never') {
        // The self-brokered lane's ONE local gate: a `never` on either member (or the pair) still
        // refuses, with NO pending row — exactly the code and shape `decideRelay` answers `never` with.
        throw _relayRefusal({ code: 'hub_bridge_denied', tier, callerName, targetName, holderName: selfName, now: d.now });
      }

      // (f)/(g): forward to the TARGET's own relay route and decode its answer.
      return _forwardRelayRequest(d, { innerOp, innerArgs, callerId, callerName, callerSessionId, target, targetId, targetName, resolveVia, selfId });
    },
  };
}

/**
 * (f)/(g): forward the resolved relay frame to the TARGET's own relay route over the
 * peer HTTP leg and decode its answer. A success returns the target's result; every refusal throws the
 * named error the inline block threw. Split out of `createRelayOp`'s `run` so that function stays inside
 * its function-size budget. Caller: the `run` body.
 */
async function _forwardRelayRequest(d, { innerOp, innerArgs, callerId, callerName, callerSessionId, target, targetId, targetName, resolveVia, selfId }) {
  // (f): forward to the TARGET's own relay route over the peer HTTP leg. The timeout
  // tracks the inner op's own deadline (exec may run 120 s) and never exceeds 122 s.
  const timeoutMs = innerOp === 'exec'
    ? Math.min(RELAY_EXEC_TIMEOUT_MAX_MS, (Number(innerArgs.timeout_ms) || RELAY_DEFAULT_TIMEOUT_MS) + RELAY_TIMEOUT_SLACK_MS)
    : RELAY_DEFAULT_TIMEOUT_MS;
  const forwarded = await d.forward({
    machine: target,
    pathname: '/api/hub-bridge/relay',
    method: 'POST',
    body: JSON.stringify({
      v: 1,
      op: innerOp,
      args: innerArgs,
      actor: { machineInstanceId: callerId, machineName: callerName, callerSessionId },
      // The resolver's provenance rides the relay envelope's own `via` (additive, and
      // omitted when empty) so HOW the target name resolved is recorded on the wire.
      via: { hubInstanceId: selfId, ...(resolveVia ? { resolvedVia: resolveVia } : {}) },
      // The resolved TARGET this frame is addressed to, so the receiver can prove the
      // frame names IT (lib/api/hub-bridge.js handleRelay, `relay_target_mismatch`) instead of
      // running whatever arrives. Without it a relay leg is addressless and a mis-routed frame
      // executes on the wrong machine (the incident).
      target: targetId,
    }),
    deps: { timeoutMs },
  });

  // (g): every failure names the target in display-name terms; a target with no relay route
  // is its OWN code (`relay_unsupported`). A TARGET refusal rides `targetRefusal` out.
  // Follow-up: a peer request this hub could not SIGN (`forwardMachineHttp` returns
  // `peer_sign_failed`) keeps that code — it does NOT mean the target is down, and flattening it to
  // `machine_unreachable` would tell the caller to retry a request that can never be signed.
  if (!forwarded || forwarded.ok !== true) {
    if (forwarded && forwarded.code === 'peer_sign_failed') {
      throw _namedError('peer_sign_failed', String(forwarded.error || `peer_sign_failed: '${targetName}' cannot be reached over a signed peer request`));
    }
    throw _namedError('machine_unreachable', `'${targetName}' is unreachable: ${(forwarded && forwarded.error) || 'unknown'}`);
  }
  const status = Number(forwarded.status) || 0;
  if (status === 404) {
    throw _namedError('relay_unsupported', `'${targetName}' has no relay route; update its CTM`);
  }
  let body = null;
  let decodable = true;
  try {
    body = JSON.parse(String(forwarded.text == null ? '' : forwarded.text));
  } catch {
    decodable = false;
  }
  // A STRUCTURED refusal rides out under its OWN name at ANY status: the relay pin refuses a
  // frame that does not name the receiver 409 `relay_target_mismatch`, and flattened to
  // `machine_unreachable` that reads as a machine that is DOWN — so the caller retries a misrouted frame
  // against a machine that is up and deliberately refusing. A non-refusal body keeps the status-only
  // codes below, byte for byte.
  if (body && body.ok === false) {
    const error = body.error && typeof body.error === 'object' ? body.error : {};
    const refusal = _namedError(String(error.code || 'op_failed'), String(error.message || error.code || 'relay failed'));
    // Keep the target's structured refusal object whole (existing consumers read `servingMachine` /
    // `callerMachine` / … from it via `lib/hub-bridge.js` RELAY_REFUSAL_FIELDS)…
    refusal.targetRefusal = error;
    // …AND hoist its ask riders to THIS error's top level. The
    // local-origin lane surfaces a relay refusal through `lib/hub-bridge.js` `runLocalOp`, whose
    // catch copies `tier`/`pendingId`/`shortRef`/`askTitle`/`askExpiresAt` from the THROWN error
    // (never from `targetRefusal`, whose RELAY_REFUSAL_FIELDS deliberately excludes the ask-card
    // cues). Without this hoist the target's `#<ref>` and card title are dropped on the way back and
    // the caller's agent cannot quote the card the owner actually holds. Each rider is copied only
    // when present, so a target refusal without them is unchanged, byte for byte.
    if (typeof error.tier === 'string' && error.tier) refusal.tier = error.tier;
    if (typeof error.pendingId === 'string' && error.pendingId) refusal.pendingId = error.pendingId;
    if (typeof error.shortRef === 'string' && error.shortRef) refusal.shortRef = error.shortRef;
    if (typeof error.askTitle === 'string' && error.askTitle) refusal.askTitle = error.askTitle;
    if (Number.isFinite(error.askExpiresAt)) refusal.askExpiresAt = error.askExpiresAt;
    throw refusal;
  }
  if (status >= 200 && status < 300) {
    if (!decodable) {
      throw _namedError('machine_unreachable', `'${targetName}' sent an unreadable answer`);
    }
    return body ? body.result : null;
  }
  throw _namedError('machine_unreachable', `'${targetName}' is unreachable: HTTP ${status}`);
}


/**
 * Register the relay ops on a hub bridge (lib/hub-bridge.js): `relay.exec` (tier `exec`),
 * `relay.fs.read` / `relay.fs.list` (tier `read`) and the `relay.fs.put` (tier `exec`,
 * which is what makes `machine` work for a
 * file hand-off). The hub forwards each to the resolved target; registering them is what makes a
 * name that is NOT this hub's map to a relay instead of a refusal.
 */
function registerRelayOps(hubBridge, deps = {}) {
  if (!hubBridge || typeof hubBridge.registerOp !== 'function') {
    throw new TypeError('registerRelayOps: hubBridge.registerOp must be a function');
  }
  hubBridge.registerOp('relay.exec', createRelayOp('exec', 'exec', deps));
  hubBridge.registerOp('relay.fs.read', createRelayOp('fs.read', 'read', deps));
  hubBridge.registerOp('relay.fs.list', createRelayOp('fs.list', 'read', deps));
  hubBridge.registerOp('relay.fs.put', createRelayOp('fs.put', 'exec', deps));
  // The relay form, so `machine=<name>` on `hub_machine_state` reaches a member
  // that is not this hub. Tier `read`, exactly as the local op is.
  hubBridge.registerOp('relay.machine.state', createRelayOp('machine.state', 'read', deps));
  // The relay form of the
  // population member read, so a fan-out leg reaches a member this machine holds no link to (one hop
  // through the hub). Tier `none`: membership authorizes it, exactly as it authorizes `population.read`;
  // the target's own `never` veto and pair policy still run in `createRelayOp`. `machineScoped` is
  // REQUIRED here — the hub's `handleRequest` otherwise refuses the leg's empty caller session with
  // `caller_session_not_on_machine` (lib/hub-bridge.js ~:514).
  hubBridge.registerOp('relay.population.member_read', { ...createRelayOp('population.member_read', 'none', deps), machineScoped: true });
  // The relay form of the interest
  // renewal, so a member reaches a root it can only reach THROUGH the hub (the root's row is the hub's
  // ssh forward, served on the hub alone). Tier `none`: membership authorizes it, exactly as it
  // authorizes `population.read` / `population.member_read`, and the target's own `never` veto, pair
  // policy and `acceptInterest` guards all still run in `createRelayOp` / the inner op.
  // `machineScoped` is REQUIRED here for the same reason as the member read: an interest round has no
  // caller session, so the hub's `handleRequest` would otherwise refuse the frame with
  // `caller_session_not_on_machine` (lib/hub-bridge.js ~:514). `createRelayOp` forwards
  // `actor.machineInstanceId` (the ORIGINAL caller), so the target admits the MEMBER, never the hub.
  for (const op of ['population.interest', 'population.directory_announce', 'population.directory_read']) hubBridge.registerOp(`relay.${op}`, { ...createRelayOp(op, 'none', deps), machineScoped: true });
  // The relay form
  // of the session read, so `hub_session_read {machine: <sibling>}` reaches a member through the hub
  // and the member resolves the ref with its OWN local resolver. Tier `none` — exactly the inner op's
  // tier (createSessionReadOp), and the machine-less path already reads any pool session without a
  // grant, so naming a machine must not cost a grant it never cost before. The target's own `never`
  // veto and both-ends audit still run (createRelayOp step (e)) and the target's relay route re-checks
  // its own trust file.
  hubBridge.registerOp('relay.session.read', createRelayOp('session.read', 'none', deps));
  // The relay form of the typed diagnostics read, so
  // `hub_machine_state {machine: <member>, include: ['diagnostics']}` reaches a member through the hub.
  // Tier `read`, exactly as the local op is.
  hubBridge.registerOp('relay.machine.diagnostics', createRelayOp('machine.diagnostics', 'read', deps));
  // The relay form of
  // the owner-presence read, so `memda_owner_presence {machine: <member>}` reaches a member that is not
  // this hub and the member answers with its OWN view (`observedBy` = the member). Tier `read`, exactly
  // as the local op is — and NOT machine-scoped for the same reason (see lib/hub-bridge.js
  // RELAYABLE_OPS): a machine-scoped op has no caller session, which lib/hub-bridge-access.js `decide()`
  // refuses for any tier but `none`.
  hubBridge.registerOp('relay.presence.read', createRelayOp('presence.read', 'read', deps));
  // The relay form of the landing
  // forward, so a mirror's `landing.forward` reaches the INTEGRATOR (which is not this machine, and
  // which the mirror reaches only one hop through the hub). Tier `none` — the inner op's own tier:
  // membership authorizes the call and the receiving handler checks its own preconditions (the
  // caller's verified machine id, and a repo whose committed config names THIS receiver as its
  // integrator). No exec grant is involved, which is the whole point of the op.
  hubBridge.registerOp('relay.landing.forward', createRelayOp('landing.forward', 'none', deps));
  // The relay form of the session-index transfer — tier
  // `none` and `machineScoped`, like the inner op (lib/session-index-transfer-op.js explains why).
  hubBridge.registerOp('relay.session_index.transfer', { ...createRelayOp('session_index.transfer', 'none', deps), machineScoped: true });
  return hubBridge;
}

module.exports = {
  RELAY_EXEC_TIMEOUT_MAX_MS,
  RELAY_DEFAULT_TIMEOUT_MS,
  RELAY_TIMEOUT_SLACK_MS,
  RELAY_TARGET_REQUIRED_CODE,
  createRelayOp,
  registerRelayOps,
};
