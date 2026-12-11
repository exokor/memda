'use strict';
// The POOL-CHANNEL
// transport for `land forward` — the MIRROR's half of the purpose-scoped hub-bridge op
// `landing.forward` (`lib/landing/forward-op.js` is the integrator's half).
//
// The seam `lib/landing/forward.js#send` branches on is
//
//   probe({ repo }) -> { ok, opVersion, boxId, integrator, role }
//   forwardPacket({ bundlePath, packetPath, repo, from, jobId, session }) -> { status, stdout, stderr }
//
// — the ssh transport keeps `put` / `exec`, and a transport carrying `forwardPacket` ships the SAME
// two files over the CTM hub-bridge lane instead of scp/ssh (direct scp/ssh between members can be
// refused with `Permission denied (publickey)`), while the lane every `hub_*` tool already uses works: a process on
// the box asks the CTM that dialled it (loopback `POST /api/hub-bridge/call`), which relays the op to
// the named pool member.
//
//   probe         `{ stage:'probe', repo }` -> `{ ok:true, op_version, role, boxId, integrator }`. A
//                 READ: it writes nothing, and it is what `land integrator status` on a mirror runs to
//                 prove the integrator knows the op.
//   forwardPacket for EACH of the two files, 160 KiB `stage:'chunk'` slices — `PUT_CHUNK_BYTES`, the
//                 slice size `lib/hub-bridge-put.js` drives, so one chunk stays inside the lane's
//                 256 KiB args cap — then `stage:'commit'`; then ONE `stage:'import'` whose answer is
//                 `{ status, stdout, stderr }`, the shape the ssh path gets from `exec` and
//                 `forward.js` parses unchanged. A failed chunk or commit sends `stage:'abort'` (best
//                 effort) and throws the refusal; the packet's file names and its inbox directory are
//                 DERIVED by the receiver from `from`/`jobId`/`file` (lib/landing/forward-op.js),
//                 never named here.
//   inspect       `{ stage:'inspect', repo, jobId }` -> `{ status, stdout, stderr }`: the receiver runs
//                 its own read-only `land inspect <jobId> --json`-less argv (`land inspect` always
//                 prints the payload) and hands the child's answer back verbatim. This is how a
//                 mirror's `land wait` / rewake watcher follows the job it forwarded — the read once
//                 carried by `exec`, now by the same purpose-scoped op, so it needs no grant either.
//
// Why a purpose-scoped op instead of the general-purpose `fs.put` + `exec` relays it replaces: both
// are tier `exec`, so they run only behind a user grant, and every forward depended on an owner click
// on the receiving machine (forwards refused `hub_grant_required`). `landing.forward`
// is tier `none` and the RECEIVER authorizes on facts it OWNS — its own committed integrator role and
// its own derived inbox. Nothing new is granted here, no trust file is read or written
// anywhere in this path, and the destination is never named by the caller.
//
// Every refusal — `hub_grant_required`, `op_unknown`, `relay_op_not_allowed`, `not_integrator`,
// `hub_unreachable`, `caller_session_not_on_machine` — is surfaced as ONE typed error: code
// `forward_transport_refused` with the lane's own code in `detail.code`. There is NO local fallback,
// and in particular never a silent fall back to ssh (the failure this transport exists to remove).

const crypto = require('node:crypto');
const fsp = require('node:fs/promises');

const { strFlag } = require('../env-flags');
const { PUT_CHUNK_BYTES } = require('../hub-bridge-put-op');
const { landingError } = require('./git');
// The route guard an outbound-only
// member's forward must pass — it waits, bounded, for THIS box's own coordinator uplink before the call
// is put on the local CTM's relay, so the forward can never be relayed by a mesh peer
// (see forward-uplink-route.js).
const { createUplinkRoute } = require('./forward-uplink-route');
// The bridge client's default transport is `meshFetch` — the global `fetch` with no
// active env proxy (today's behaviour), `directFetch` once one is. The default base url is loopback
// (already NO_PROXY-covered); the env override (`CTM_API_BASE_URL` et al.) stays a mesh dial.
const { meshFetch } = require('@memda/shared/network/egress-proxy');

// The ONE op this transport sends (lib/hub-bridge.js RELAYABLE_OPS, lib/hub-bridge-ops.js
// `relay.landing.forward`). No `exec` op and no `fs.put` op is ever called from here.
const FORWARD_OP = 'landing.forward';
// One chunk is a bounded round trip, so it never inherits the whole packet's budget — the same 30 s
// `lib/hub-bridge-put.js` gives its own chunks. Its expiry is the lane's `timed_out`, which
// `forward.js` classes TRANSIENT (a slow link parks the job instead of failing it).
const CHUNK_DEADLINE_MS = 30 * 1000;
// ONE file's stream (chunk…commit). A 64 MiB bundle is ~410 chunks, so this is the budget that
// turns a pathological target into one named refusal instead of hours of chunks.
const FILE_DEADLINE_MS = 600 * 1000;
// The import stage: the receiver's own execFile bound (lib/landing/forward-op.js
// FORWARD_IMPORT_TIMEOUT_MS = 120 s), which is also the lane's own maximum deadline.
const IMPORT_TIMEOUT_MS = 120 * 1000;
// The inspect stage: the receiver's own read-only child bound (lib/landing/forward-op.js
// FORWARD_INSPECT_TIMEOUT_MS = 30 s). A read of the integrator's own queue, so it is bounded like one.
const INSPECT_TIMEOUT_MS = 30 * 1000;
// The role probe: the receiver reads its role from one short-lived child (30 s there), so the round
// trip is bounded by that plus the client's grace below.
const PROBE_DEADLINE_MS = 30 * 1000;
// The box-side deadline outlasts the request it bounds by the client's 2 s grace, so a call that
// reaches its own timeout is reported by CTM (`timed_out`), never by a local abort that cannot say
// what happened (packages/agent/memory/hub-bridge-client.js DEADLINE_GRACE_MS).
const DEADLINE_GRACE_MS = 2000;
// The ONE code every failure of this transport wears; forward.js relays it like any other typed
// forward refusal, and the lane's own code rides `detail.code`.
const REFUSED_CODE = 'forward_transport_refused';
// The read of THIS box's own link facts (`GET /api/machine-self`) is a small, local, loopback
// status read — bounded like one, and never allowed to outlast a forward.
const SELF_LINK_TIMEOUT_MS = 5000;
// The loopback leg is CTM on THIS host (the same 127.0.0.1 the other CTM clients use).
const DEFAULT_CTM_PORT = '3456';
/** The one refusal shape: `forward_transport_refused` + the lane's (or our own) reason in `detail`. */
function refusal(code, message, detail = {}) {
  return landingError(REFUSED_CODE, `${code}: ${message}`, {
    detail: { code, message, ...detail },
  });
}

/**
 * A `{ok:false, error:{code,message}}` bridge body as the typed refusal above (never a fallback).
 *
 * The hub's additive `error.nextStep` remedy and `error.linkKind` are lifted
 * into `detail` alongside the code/message, so a remedy the hub sent survives the transport instead of
 * being dropped here (this is the one place its body is picked apart).
 */
function bridgeRefusal(body, detail = {}) {
  const error = body && typeof body === 'object' ? body.error : null;
  const code = String((error && error.code) || 'hub_unreachable');
  const message = String((error && error.message) || code);
  const carried = {};
  if (error && error.nextStep !== undefined && error.nextStep !== null) carried.nextStep = error.nextStep;
  if (error && error.linkKind !== undefined && error.linkKind !== null) carried.linkKind = error.linkKind;
  return refusal(code, message, { ...carried, ...detail });
}

/**
 * The CTM base URL, resolved the way packages/agent/memory/hub-bridge-client.js resolves it (its
 * `resolveApiBaseUrl`), read through `lib/env-flags.js` so this file adds no raw `process.env.CTM_*`
 * read to the flag-read ratchet.
 */
function resolveApiBaseUrl() {
  const explicit = strFlag('CTM_SESSION_MEMORY_API_BASE_URL') || strFlag('CTM_API_BASE_URL') || strFlag('CTM_BASE_URL');
  if (explicit) return explicit.replace(/\/+$/, '');
  return `http://127.0.0.1:${strFlag('CTM_PORT') || strFlag('DEV_CTM_PORT') || DEFAULT_CTM_PORT}`;
}

/** The bearer CTM accepts, if this session's environment carries one (loopback needs none). */
function resolveToken() {
  return strFlag('CTM_TOKEN') || strFlag('MEMDA_CTM_TOKEN') || strFlag('CTM_API_TOKEN') || '';
}

/**
 * The default `callBridge`: the LOCAL CTM's own box-side route (`POST /api/hub-bridge/call`), which
 * relays the op to the named member. It follows the one contract the memda client keeps — resolve the
 * bridge body verbatim (`{ok:true, result}` or `{ok:false, error:{code,message}}`) and NEVER throw, so
 * a transport fault is the same named `hub_unreachable` a refusal is and this module has exactly one
 * error shape to map.
 */
function createCtmBridgeClient({ fetchImpl = meshFetch } = {}) {
  async function post(pathname, body, timeoutMs) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), Math.max(1, Number(timeoutMs) || 1));
    try {
      const headers = { Accept: 'application/json', 'Content-Type': 'application/json' };
      const token = resolveToken();
      if (token) headers.Authorization = `Bearer ${token}`;
      const response = await fetchImpl(`${resolveApiBaseUrl()}${pathname}`, {
        method: 'POST', headers, body: JSON.stringify(body), signal: controller.signal,
      });
      const text = await response.text();
      const parsed = text ? JSON.parse(text) : {};
      if (!parsed || typeof parsed !== 'object' || typeof parsed.ok !== 'boolean') {
        return { ok: false, error: { code: 'hub_unreachable', message: 'hub bridge returned an unexpected body' } };
      }
      return parsed;
    } catch (error) {
      // REPORT: a refused/aborted/timed-out request is the named hub_unreachable the lane itself
      // answers, so the caller maps a socket fault and a bridge refusal identically.
      return { ok: false, error: { code: 'hub_unreachable', message: String((error && error.message) || error) } };
    } finally {
      clearTimeout(timer);
    }
  }

  return {
    callBridge: (request) => post('/api/hub-bridge/call', request, (Number(request && request.deadlineMs) || 30000) + DEADLINE_GRACE_MS),
  };
}

/**
 * The PRODUCTION `linkState` — this box's own facts, read over the SAME loopback base url and
 * token the bridge call uses (`GET /api/machine-self`, lib/api/machine-pool/parts/01-refuse-non.js
 * `handleMachineSelfGet`), which carries BOTH facts in one body: `inForce` (the outbound-only policy,
 * lib/outbound-only.js) and `links` (this box's uplink/mesh link rows, lib/pool-uplink-boot.js
 * `outboundLinkStatus`). `linked` is the coordinator UPLINK row (`kind:'uplink'`), the one link that
 * makes the local CTM's relay go over the coordinator instead of a mesh peer.
 *
 * NEVER throws: a socket fault, a non-JSON body or an older CTM without the fields all answer `null`
 * (UNKNOWN), which the route guard treats as "no fact" — an unreadable status must not park a healthy
 * member's work (`forward-uplink-route.js` `readState`).
 */
function createSelfLinkState({ fetchImpl = meshFetch } = {}) {
  return async function selfLinkState() {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), SELF_LINK_TIMEOUT_MS);
    try {
      const headers = { Accept: 'application/json' };
      const token = resolveToken();
      if (token) headers.Authorization = `Bearer ${token}`;
      const response = await fetchImpl(`${resolveApiBaseUrl()}/api/machine-self`, { method: 'GET', headers, signal: controller.signal });
      const text = await response.text();
      const parsed = text ? JSON.parse(text) : null;
      if (!parsed || typeof parsed !== 'object') return null;
      const links = Array.isArray(parsed.links) ? parsed.links : [];
      return {
        // `inForce` is the AUTHORITATIVE policy flag (`lib/outbound-only.js#outboundOnlyInForce`, the
        // same value `handleMachineSelfGet` puts in the body); `outboundOnly` is the raw `machine_self`
        // row the handler also carries, read only as a fallback for an older CTM that predates
        // `inForce`. A body that SAYS `inForce:false` is not an outbound-only box, whatever the raw row
        // says — the guard must never wait on a box that has its inbound listener.
        inForce: parsed.inForce === true || (parsed.inForce === undefined && parsed.outboundOnly === true),
        linked: links.some((link) => link && link.kind === 'uplink' && link.state === 'linked'),
      };
    } catch {
      // REPORT: this is the UNKNOWN answer — the guard keeps today's routing rather than parking work
      // on a status read this box could not complete.
      return null;
    } finally {
      clearTimeout(timer);
    }
  };
}

/**
 * The pool-channel transport. `machine` names the TARGET pool member (an instance id or a
 * display name — the bridge body's top-level `machine` field); `callerSessionId` is THIS box's CTM
 * session, which is what the hub resolves the caller's machine from. `callBridge` / `now` are injected
 * (tests, and any caller that already holds a client); both default to the local-CTM client and the
 * real clock above.
 *
 * `uplinkRoute` (or a raw `linkState` reader, plus `sleep`) is the route guard `forwardPacket`
 * awaits — see forward-uplink-route.js. It defaults to the production loopback reader; `null` disables
 * it. `probe` / `inspect` are deliberately NOT gated: they are reads, and only a PACKET SEND may be
 * refused by the link being down.
 *
 * @returns {{
 *   probe: (request: {repo: string}) => Promise<{ok: true, opVersion: *, role: *, boxId: *, integrator: *}>,
 *   inspect: (request: {repo: string, jobId: string}) => Promise<{status: *, stdout: string, stderr: string}>,
 *   forwardPacket: (request: {bundlePath: string, packetPath: string, repo: string, from: string, jobId: string, session?: string}) =>
 *     Promise<{status: *, stdout: string, stderr: string}>,
 * }}
 */
function createPoolTransport({ machine, callBridge, callerSessionId, callerLead, now, uplinkRoute, linkState, sleep } = {}) {
  const client = createCtmBridgeClient();
  const call = callBridge || client.callBridge;
  const clock = typeof now === 'function' ? now : Date.now;
  // The route guard `forwardPacket` passes before it puts anything on the lane.
  //   * an injected `uplinkRoute` (or a raw `linkState` reader) is used as given — the unit-test seam;
  //   * with neither, the PRODUCTION loopback reader is built ONLY for the real local-CTM client. A
  //     caller that injected its own `callBridge` is a harness (or an in-process caller with its own
  //     routing), and keeps its own path — exactly as it did before
  //   * an explicit `null` disables the guard.
  const wantsLoopbackGuard = typeof callBridge !== 'function';
  const route = uplinkRoute === null
    ? null
    : (uplinkRoute || ((linkState || wantsLoopbackGuard) && createUplinkRoute({ linkState: linkState || createSelfLinkState(), now: clock, sleep })));
  // The caller's CTM session on THIS box (what the hub resolves the caller's machine from), defaulting
  // to the session this process was started in — the same read memda's client does via its env.
  const session = callerSessionId == null || callerSessionId === ''
    ? strFlag('CTM_SESSION_ID')
    : String(callerSessionId);
  const target = String(machine == null ? '' : machine).trim();
  // An unnamed member is "the machine driving this session" (the hub) — a forward that put its
  // packet on the hub's own inbox would be silently wrong, so it is a refusal instead.
  if (!target) {
    throw refusal('machine_required', 'the pool transport needs the target pool member (an instance id or display name)');
  }

  /** An outbound-only member's busy-hub refusal stays on its uplink as a retryable park (see the route guard). */
  const keepOnUplink = (error) => (route && route.keepOnUplink ? route.keepOnUplink(error) : error);

  /** ONE call of the ONE op this transport sends, with the caller identity the lane resolves. */
  function callOp(args, deadlineMs) {
    const body = { callerSessionId: session, op: FORWARD_OP, args, machine: target, deadlineMs };
    // The ext: caller's own process evidence rides the loopback-only body to the mirror's box
    // bridge (which re-verifies it). A CTM-started (uuid) caller has no `callerLead`, so its body is
    // byte-identical to before — this key is added ONLY when set.
    if (callerLead) body.callerLead = callerLead;
    return call(body);
  }

  /** The lane's answer as an object, or the typed refusal it maps to (never a silent `{}`). */
  async function resultOf(reply, detail) {
    if (!reply || reply.ok !== true) throw keepOnUplink(bridgeRefusal(reply, detail));
    return reply.result && typeof reply.result === 'object' ? reply.result : {};
  }

  /**
   * The `{status, stdout, stderr}` projection BOTH child-running stages answer with (import, inspect).
   * It is the shape the ssh path got from `exec`, so `forward.js` parses either carrier identically —
   * and an answer that carries no status reads as "no status", never as a success.
   */
  function childResult(result) {
    return {
      status: result.status === undefined ? null : result.status,
      stdout: typeof result.stdout === 'string' ? result.stdout : '',
      stderr: typeof result.stderr === 'string' ? result.stderr : '',
    };
  }

  return {
    /** The read that proves the integrator runs a build that knows `landing.forward`. */
    async probe({ repo } = {}) {
      const result = await resultOf(await callOp({ stage: 'probe', repo: String(repo == null ? '' : repo) }, PROBE_DEADLINE_MS));
      const version = Number(result.op_version);
      return {
        ok: true,
        opVersion: Number.isInteger(version) ? version : null,
        role: typeof result.role === 'string' ? result.role : null,
        boxId: typeof result.boxId === 'string' && result.boxId ? result.boxId : null,
        integrator: typeof result.integrator === 'string' && result.integrator ? result.integrator : null,
      };
    },

    /**
     * Follow a job this mirror forwarded — the read-only round trip `forward.js`'s
     * `remoteJobState` uses, in place of the `exec` that needed a grant. ONE `{stage:'inspect'}` call
     * naming the INTEGRATOR-side job id; the answer is the child's own `{status, stdout, stderr}`. An
     * older integrator that does not know the stage answers `op_unknown`, which `forward.js` classes
     * transient — the wait loop and the watcher report it and retry, exactly as they always have.
     */
    async inspect({ repo, jobId } = {}) {
      const request = { stage: 'inspect', repo: String(repo == null ? '' : repo), jobId: String(jobId == null ? '' : jobId) };
      return childResult(await resultOf(await callOp(request, INSPECT_TIMEOUT_MS), request));
    },

    /**
     * Ship the packet's two files into the receiver's derived inbox and run ITS `land import`.
     * The returned `{status, stdout, stderr}` is the import child's own answer, so a REFUSAL (a
     * conflict, a non-integrator repo) is data `forward.js` relays, exactly as the ssh path's `exec`
     * produced it.
     */
    async forwardPacket({ bundlePath, packetPath, repo, from, jobId, session: forwardSession } = {}) {
      // The ONE route guard, BEFORE a byte leaves this box. An outbound-only member's forward may
      // only ride its own coordinator uplink; with the link down this waits (bounded) and then throws
      // the typed retryable `forward_link_down`, so nothing is ever relayed by a mesh peer. A box that is
      // not outbound-only (and an UNKNOWN link state) passes straight through — routing unchanged.
      if (route) await route.awaitReady();
      // The two ref-path segments and the repo are validated by the RECEIVER (`segment_invalid` /
      // `repo_invalid` before anything is written); they are carried verbatim, never interpolated here.
      const scope = { repo: String(repo == null ? '' : repo), from: String(from == null ? '' : from), jobId: String(jobId == null ? '' : jobId) };
      // The import records the SUBMITTING session beside the forwarder (`--session`); with none given,
      // the lane's own caller session is the same session in production.
      const importSession = forwardSession || session;

      /**
       * `stage:'abort'` after a failed chunk/commit — BEST EFFORT, and only ever a report: the caller
       * already holds the refusal that explains the forward, and a leftover part file is stale state
       * the receiver's own sweep removes (lib/hub-bridge-put-op `_sweepInbox`). It must never replace
       * that first refusal with a second fault.
       */
      async function abortFile(file, uploadId) {
        try {
          await callOp({ stage: 'abort', ...scope, file, uploadId }, CHUNK_DEADLINE_MS);
        } catch (error) {
          /* REPORT via the refusal the caller already has (see above). */
          void error;
        }
      }

      /** One file: chunk…commit, with the abort owed from the first slice that may have landed. */
      async function sendFile(file, localPath) {
        const startedAt = clock();
        const remaining = () => startedAt + FILE_DEADLINE_MS - clock();
        const source = String(localPath == null ? '' : localPath);
        let bytes;
        try {
          bytes = await fsp.readFile(source);
        } catch (error) {
          // RETHROW as the transport's one refusal shape: the caller reads a named code, never a bare
          // ENOENT (nothing has left this box, so there is no abort to send — the read is first).
          throw refusal('source_unreadable', `${source} cannot be read: ${String((error && error.message) || error)}`, { path: source });
        }
        const sha256 = crypto.createHash('sha256').update(bytes).digest('hex');
        // The receiver's inbox takes a 32-hex upload id (lib/hub-bridge-put-op PUT_UPLOAD_ID_RE): one
        // per file per attempt, so a replayed forward cannot interleave with its own earlier slices.
        const uploadId = crypto.randomBytes(16).toString('hex');
        let uploadStarted = true;
        try {
          for (let offset = 0; offset < bytes.length; offset += PUT_CHUNK_BYTES) {
            if (remaining() <= 0) {
              throw refusal('forward_deadline', `${file} exceeded its ${FILE_DEADLINE_MS} ms budget after ${offset} bytes`, { file, offset });
            }
            const slice = bytes.subarray(offset, offset + PUT_CHUNK_BYTES);
            const chunkSha256 = crypto.createHash('sha256').update(slice).digest('hex');
            const reply = await callOp({
              stage: 'chunk', ...scope, file, uploadId, offset, data: slice.toString('base64'), chunkSha256,
            }, Math.min(CHUNK_DEADLINE_MS, Math.max(1, remaining())));
            // The FIRST refusal is the answer (its code is what forward.js classifies): the abort is
            // owed, then that same refusal is thrown.
            if (!reply || reply.ok !== true) throw bridgeRefusal(reply, { file, offset });
          }
          if (remaining() <= 0) {
            throw refusal('forward_deadline', `${file} exceeded its ${FILE_DEADLINE_MS} ms budget before commit`, { file });
          }
          const committed = await callOp({
            stage: 'commit', ...scope, file, uploadId, size: bytes.length, sha256,
          }, Math.min(CHUNK_DEADLINE_MS, Math.max(1, remaining())));
          if (!committed || committed.ok !== true) throw bridgeRefusal(committed, { file });
          uploadStarted = false;
          return resultOf(committed, { file });
        } catch (error) {
          /* RETHROW the refusal, after the one best-effort abort this stage owes (see abortFile). */
          if (uploadStarted) await abortFile(file, uploadId);
          throw keepOnUplink(error);
        }
      }

      await sendFile('bundle', bundlePath);
      await sendFile('proofs', packetPath);
      const imported = await resultOf(await callOp({
        stage: 'import', ...scope, ...(importSession ? { session: String(importSession) } : {}),
      }, IMPORT_TIMEOUT_MS), scope);
      return childResult(imported);
    },
  };
}

module.exports = {
  createPoolTransport,
  createCtmBridgeClient,
  createSelfLinkState,
  bridgeRefusal,
  refusal,
  resolveApiBaseUrl,
  resolveToken,
  FORWARD_OP,
  CHUNK_DEADLINE_MS,
  PUT_DEADLINE_MS: FILE_DEADLINE_MS,
  EXEC_MAX_TIMEOUT_MS: IMPORT_TIMEOUT_MS,
  PROBE_DEADLINE_MS,
  INSPECT_TIMEOUT_MS,
  DEADLINE_GRACE_MS,
  PUT_CHUNK_BYTES,
  REFUSED_CODE,
};
