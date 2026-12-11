'use strict';
// forwarding a landing job from a MIRROR box to the configured INTEGRATOR.
//
// A mirror never lands and never pushes, so `land submit` there builds ONE forward
// packet — a `git bundle` of `origin/<target>..tip`, the commit-gate proofs of every commit in that
// range, and the submit metadata — sends it to the integrator, and records a LOCAL job in state
// `forwarded` so `land status` shows where the work went and `land wait` can follow it back.
//
// The integrator's `land import` fetches the bundle into `refs/landing/inbox/<from>/<jobId>`,
// accepts only the proofs whose `gatesHash` matches its OWN committed gates (a proof is
// (tree, planBaseTree, gatesHash), so a policy change invalidates it), runs the existing
// `conflict_at_submit` precheck against ITS main (the refusal is relayed to the author's
// session, never merged here) and otherwise enqueues the job with
// `forwarded = { from, session, originalJobId }`.
//
// The transport is a two-carrier interface — `put(localPath) -> remotePath` + `exec(argv) ->
// { status, stdout, stderr }` for scp/ssh, and `probe({repo})` + `inspect({repo, jobId})` +
// `forwardPacket({bundlePath, packetPath, repo, from, jobId, session}) -> { status, stdout, stderr }`
// for the CTM pool link — so the CLI is testable without ssh, and a pool-channel transport can
// replace the shell path (lib/landing/forward-pool-transport.js: selected by
// `landing.transport = pool`, carrying the same packet, and the read-back a mirror follows it with,
// over the purpose-scoped hub-bridge op `landing.forward` instead of `fs.put` + `exec`, which this
// fleet refuses behind a user grant). The DEFAULT transport is `scp` / `ssh -o BatchMode=yes`,
// configured by LOCAL git config ONLY (never committed, never pushed):
//   landing.integratorRemote   the ssh destination of the integrator box
//   landing.integratorRepo     absolute path of the tools checkout ON the integrator
// landing.transport 'pool' to use the CTM pool link instead of ssh
// landing.integratorMachine the pool member to hand the packet to (pool only)

const fsp = require('fs/promises');
const os = require('os');
const path = require('path');

const { createPoolTransport } = require('./forward-pool-transport');
// the host carriers and the argv/path builders they share, split out beside the pool
// carrier (lib/landing/forward-host-transport.js) and re-exported below under the same names.
const {
  LOCAL_TRANSPORT, EXEC_TIMEOUT_MS, sshTransport, localTransport, integratorCliPath, importArgv,
} = require('./forward-host-transport');
// the mirror's own reach-link KIND for THIS peer, fed to the preflight.
const { integratorLinkKind } = require('./forward-link-kind');
const { remedyForError, refusalCarry } = require('./remedies');
const { remoteHoldCarry } = require('./queue-holds'); // what a mirror keeps of the integrator's hold — ONE builder, in the module that WRITES one.
// the "nothing ran, keep your fallback" class is NOT re-spelled here — the hub-bridge
// population ops own it (lib/hub-bridge-population-ops.js:59, a leaf that requires nothing).
const { LINK_PRE_DISPATCH_CODES } = require('../hub-bridge-population-ops');
const integrator = require('./integrator');
const proof = require('./proof');
const queue = require('./queue'); const forwardProgram = require('./forward-program');
const state = require('./state');
const submit = require('./submit'); // the program round trip record → meta.program → record, in one place (this file's line budget is frozen at 1500)
const { landingError, runGitRaw, revParse, toplevel, commonDir } = require('./git');
const { loadTargetLandingConfig, gatesHash } = require('./config');
// the reconciliation sweep's kill switch — the ONE place a `CTM_*` flag may be read
// (tools/flag-lint.js). Default ON in source, so `land sync` reconciles a handed-off job on every tick.
const { landingForwardReconcileEnabled } = require('../env-flags');

const CONTRACT = 1;
// the transport name that selects the CTM pool link (local git config `landing.transport`, or
// `deps.via`); anything else — including unset — is the scp/ssh default above.
const POOL_TRANSPORT = 'pool';
// the SESSION-PLANE reach kind `lib/reach-links.js:75` declares as KIND_GRANT. Read as a
// literal on purpose: the landing CLI classifies a link kind it was HANDED, and requiring the reach-link
// store here would pull its WebSocket server into every forward.
const LINK_KIND_GRANT = 'grant';
// the carrier names this build resolves, in fixed order.
const CARRIER_NAMES = Object.freeze(['pool', 'peer', 'ssh', 'local']);
// The packet format this build writes AND accepts; a packet from another format is refused rather
// than half-read (the bundle ref, the proof keys and the metadata are all load-bearing).
const FORMAT = 'landing-forward/1';
// The metrics-schema version an EVENT row carries (`queue.appendMetric`'s `refused`/`batch` rows).
const EVENT_CONTRACT = 2;
// The proof store refuses anything that is not a git object name, and so does a packet: the values
// become path components and ref names.
const OID_RE = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
// A ref path segment (the box id, the job id) is validated rather than interpolated.
const SEGMENT_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
// a forward is not a one-shot. The pool link the transport rides goes down for stretches,
// and most outages are short — so a TRANSIENT transport failure parks the job (`forwarding`) and the
// same packet
// is replayed until the link is back, instead of failing the submitter's work.
//
// The replay schedule doubles: REPLAY_BASE_MS after the first attempt, ×2 per attempt, capped at
// REPLAY_MAX_MS. It NEVER gives up: a link down for a long stretch keeps being retried, and past
// STALE_AFTER_MS exactly ONE `forward_pending_stale` row per job makes a stuck forward visible without
// inventing a failure.
const REPLAY_BASE_MS = 30 * 1000;
const REPLAY_MAX_MS = 5 * 60 * 1000;
const STALE_AFTER_MS = 6 * 60 * 60 * 1000;
// A replay CLAIMS its attempt before it sends: the watcher (5 s), `land wait` and `land sync` may all
// ask for the same job, and only the one that moved `nextAttemptAt` past the send's own worst case may
// send. A process that dies mid-send leaves the claim to expire, so the job is retried, never lost.
const REPLAY_CLAIM_MS = EXEC_TIMEOUT_MS + 60 * 1000;
const REPLAY_MUTEX_NAME = 'forward-replay';
// The `detail.code` values the POOL transport (forward-pool-transport.js) raises for a failure that is
// merely a rollout or a link state, plus the `*unreachable` family so a new code of that convention
// needs no change here.
//
// `op_unknown`,
// `relay_op_not_allowed` and `relay_unsupported` are TRANSIENT. `relay_unsupported` is the box's own
// rewrite of an OLD HUB's `op_unknown` for a `relay.*` op (lib/hub-bridge-box.js `_mapRelayError`):
// during a rollout, a forward can fail for good. A NEW mirror meets an OLD integrator (or an old hub that does
// not relay `landing.forward` yet) for as long as the rollout takes; failing the job there would strand
// the submitter's work on a machine that can never land it, so the packet is parked and replayed until
// the integrator's restart supplies the op. Every refusal the receiver's own checks produce
// (`not_integrator`, `repo_invalid`, `segment_invalid`, `hub_grant_required`) is PERMANENT, as before.
const TRANSIENT_DETAIL_CODES = new Set(['hub_unreachable', 'machine_unreachable', 'timed_out', 'deadline', 'socket_closed', 'op_unknown', 'relay_op_not_allowed', 'relay_unsupported', 'peer_restarting', 'forward_link_down', 'hub_busy']);
// G5: the ONE poll interval both followers of a landing job use — this module's `land wait`
// on a mirror and the rewake watcher (`lib/landing/rewake-watch.js`, which re-exports this under its
// existing `DEFAULT_POLL_MS` name). It is defined HERE, not there, because the watcher is the module
// that must reach back into this one (`syncForwardedOnce`, G2) for a forwarded job: the dependency
// runs one way only, so `..bin/dependency-lint.js` sees no cycle.
const DEFAULT_POLL_MS = 5000;

function repoContext(cwd) {
  return { cwd, top: toplevel(cwd), common: commonDir(cwd), root: state.landingDir(cwd) };
}

// Read-only local git config (`landing.*`, written by the operator/`land integrator identify`). An
// unset key is `null`, never an empty string — every caller treats "unset" as its own refusal.
function localConfig(cwd, key) {
  const res = runGitRaw(cwd, ['config', '--get', key]);
  return res.status === 0 && res.stdout.trim() ? res.stdout.trim() : null;
}

// --- the transport -------------------------------------------------------------------------

// The transport for `cwd`, or a typed refusal naming the ONE thing to set. Both values are read from
// local git config: a mirror with no `landing.integratorRemote` cannot forward, and silently
// landing locally instead is exactly the split brain refuses.
//
// the SAME two-method seam can be
// carried by the CTM pool link instead of scp/ssh (forward-pool-transport.js), for a fleet where
// direct ssh between members is not available. Selected by
// `landing.transport = pool` in local git config (or an explicit `deps.via`); scp/ssh stays the
// default, and a transport name this build does not know is a refusal, never a silent fallback.
function transportFor(cwd, deps = {}) {
  if (deps.transport) return deps.transport;
  const via = deps.via || localConfig(cwd, 'landing.transport');
  if (via === POOL_TRANSPORT) {
    // The BOX-LOCAL pool member wins over `deps.machine`: every caller fills that with the committed
    // `.ctm.json#landing.integrator`, which is a neutral box id (never a machine name, so it is safe to
    // commit) and is therefore NOT a pool member the hub can resolve. `landing.integratorMachine` is
    // this clone's own mapping from that id to the member; with none set, the id is tried as is.
    const machine = localConfig(cwd, 'landing.integratorMachine') || deps.machine;
    const repo = deps.integratorRepo || localConfig(cwd, 'landing.integratorRepo');
    if (!machine || !repo) {
      throw landingError('integrator_unreachable', 'this box forwards over the pool link (landing.transport = pool) but has no target; set `git config landing.integratorMachine <pool member>` and `git config landing.integratorRepo <tools checkout on it>`', {
        missing: [!machine ? 'landing.integratorMachine' : null, !repo ? 'landing.integratorRepo' : null].filter(Boolean),
      });
    }
    // the pool transport carries the purpose-scoped op `landing.forward` (its `probe` /
    // `forwardPacket`), so it takes no `putFile` seam and never builds an `exec` command.
    // the same seams reach the pool carrier's route guard (`uplinkRoute` / its `linkState` +
    // `now` / `sleep`), so a test drives the outbound-only wait with no socket and no real sleep.
    return createPoolTransport({ machine, callerSessionId: deps.session, callerLead: deps.callerLead, callBridge: deps.callBridge, uplinkRoute: deps.uplinkRoute, linkState: deps.linkState, now: deps.now, sleep: deps.sleep });
  }
  if (via === LOCAL_TRANSPORT) {
    // the same-host carrier names the integrator's own checkout on THIS machine.
    const local = deps.integratorRepo || localConfig(cwd, 'landing.integratorRepo');
    if (!local) {
      throw landingError('integrator_unreachable', 'this box forwards on the same host (landing.transport = local) but has no target; set `git config landing.integratorRepo <integrator checkout>`', { missing: ['landing.integratorRepo'] });
    }
    return localTransport({ repo: local, cwd });
  }
  if (via) {
    throw landingError('integrator_unreachable', `landing.transport ${JSON.stringify(via)} is not a forward transport this build knows (only "pool" or "local")`, { via });
  }
  const remote = localConfig(cwd, 'landing.integratorRemote');
  const repo = localConfig(cwd, 'landing.integratorRepo');
  if (!remote || !repo) {
    throw landingError('integrator_unreachable', 'this box is a mirror (landing.integrator names another box) but has no forwarding transport; set `git config landing.integratorRemote <ssh-destination>` and `git config landing.integratorRepo <tools checkout on it>`', {
      missing: [!remote ? 'landing.integratorRemote' : null, !repo ? 'landing.integratorRepo' : null].filter(Boolean),
    });
  }
  return sshTransport({ remote, repo });
}

// --- the ordered carrier list -------------------------------------------
//
// `transportFor` picks exactly ONE carrier; when it then refuses PRE-DISPATCH, one wrong transport
// strands the work. This is the ORDERED list `maybeForward` walks instead: the operator's
// declared order (`deps.carriers`) → `local` → `pool` → `ssh` ONLY when `git config
// landing.integratorRemote` is set (declared, never inferred — forward-pool-transport.js:43).

// The carrier a legacy single `deps.transport` stands for, inferred from the duck type `send` branches
// on (`forwardPacket` = the pool op carrier; `put`/`exec` = ssh). `null` for anything else.
function transportCarrierName(transport) {
  if (!transport || typeof transport !== 'object') return null;
  // a local transport also has put/exec, so its own `carrier` tag is read FIRST (else it reads ssh).
  if (transport.carrier === LOCAL_TRANSPORT) return LOCAL_TRANSPORT;
  if (typeof transport.forwardPacket === 'function' || typeof transport.probe === 'function') return 'pool';
  if (typeof transport.put === 'function' || typeof transport.exec === 'function') return 'ssh';
  return null;
}

// The operator's declared ORDER (`deps.carriers`: names, or `{name, transport}` entries).
function declaredCarrierNames(deps) {
  const list = Array.isArray(deps.carriers) ? deps.carriers : [];
  return list.map((entry) => (typeof entry === 'string' ? entry : entry && entry.name)).filter((name) => CARRIER_NAMES.includes(name));
}

// The ordered NAMES: the operator's declared order first, then the config-declared `pool`, then `ssh`
// gated on `landing.integratorRemote`. A name is listed only when it is DECLARED — by config, by
// `deps.carriers`, or by an injected `deps.transports`. `peer` is never auto-added: no in-repo builder
// knows this peer is LAN-paired, so only an operator declaration brings it.
function carrierNames(cwd, deps) {
  const single = transportCarrierName(deps.transport);
  // An injected single `deps.transport` IS the caller's choice of carrier (`transportFor`'s own seam,
  // kept), so the walk must not append a carrier the caller never handed over; production
  // (`bin/land.js`) injects nothing and gets the full config-derived order.
  if (single && !deps.transports) return [single];
  const via = deps.via || localConfig(cwd, 'landing.transport');
  const declared = new Set(['peer']);
  if (via === LOCAL_TRANSPORT || single === LOCAL_TRANSPORT) declared.add(LOCAL_TRANSPORT);
  if (via === POOL_TRANSPORT || Boolean(localConfig(cwd, 'landing.integratorMachine')) || single === 'pool') declared.add('pool');
  if (Boolean(localConfig(cwd, 'landing.integratorRemote')) || single === 'ssh') declared.add('ssh');
  const ordered = [];
  for (const name of [...declaredCarrierNames(deps), LOCAL_TRANSPORT, POOL_TRANSPORT, 'ssh']) {
    if (declared.has(name) && !ordered.includes(name)) ordered.push(name);
  }
  return ordered;
}

// The transport for one declared name. `deps.transports[name]` / a matching `deps.transport` win;
// otherwise the carrier is built from config. `null` when it cannot be built — a carrier with no named
// target is EXCLUDED, never half-built.
function carrierTransport(cwd, name, deps) {
  const injected = deps.transports && typeof deps.transports === 'object' ? deps.transports[name] : null;
  if (injected) return injected;
  if (deps.transport && transportCarrierName(deps.transport) === name) return deps.transport;
  const repo = deps.integratorRepo || localConfig(cwd, 'landing.integratorRepo');
  if (name === 'pool') {
    const machine = localConfig(cwd, 'landing.integratorMachine') || deps.machine;
    return machine && repo ? createPoolTransport({ machine, callerSessionId: deps.session, callerLead: deps.callerLead, callBridge: deps.callBridge, uplinkRoute: deps.uplinkRoute, linkState: deps.linkState, now: deps.now, sleep: deps.sleep }) : null;
  }
  if (name === 'ssh') {
    const remote = localConfig(cwd, 'landing.integratorRemote');
    return remote && repo ? sshTransport({ remote, repo }) : null;
  }
  if (name === LOCAL_TRANSPORT) return repo ? localTransport({ repo, cwd }) : null;
  return null; // 'peer': no in-repo builder — injected through `deps.transports.peer`
}

// readiness is per (transport × link kind), NEVER per node — the node is reachable in the
// observed failure, so a node probe would have said "fine". A pool (or peer) carrier rides the
// full-plane hub-bridge lane, which by never rides a SESSION-PLANE reach leg; ssh rides what it can.
function canCarryFor(name) {
  return function canCarry(ctx = {}) {
    const linkKind = ctx && ctx.linkKind != null ? ctx.linkKind : null;
    if (name === 'ssh') return true;
    return linkKind !== LINK_KIND_GRANT;
  };
}

// The ordered list `maybeForward` walks: `{ name, transport, canCarry(ctx) }` per.
function carriersFor(cwd, deps = {}) {
  const out = [];
  for (const name of carrierNames(cwd, deps)) {
    const transport = carrierTransport(cwd, name, deps);
    if (!transport) continue;
    out.push({ name, transport, canCarry: canCarryFor(name) });
  }
  return out;
}

// did this refusal happen BEFORE dispatch — the frame never ran, so the next carrier may
// still be tried? The EXISTING `LINK_PRE_DISPATCH_CODES`, reused rather than re-spelled. Anything else
// is POST-dispatch: the op ran, so re-sending could duplicate the landing — the refusal is FINAL.
function isPreDispatchRefusal(error) {
  const code = forwardDetailCode(error);
  return Boolean(code) && LINK_PRE_DISPATCH_CODES.includes(code);
}

// walk the ordered carriers, RECORDING each hop on the caller's `hops` array. A
// pre-dispatch refusal advances to the next carrier; any other refusal is final.
async function sendOverCarriers(packet, { carriers, integratorRepo, from, session, hops }) {
  for (let index = 0; index < carriers.length; index += 1) {
    const carrier = carriers[index];
    try {
      const result = await send(packet, { transport: carrier.transport, integratorRepo, from, session });
      hops.push({ carrier: carrier.name, used: true });
      return result;
    } catch (error) {
      if (!isPreDispatchRefusal(error) || index + 1 >= carriers.length) throw error;
      hops.push({ carrier: carrier.name, refused: { code: error.code || 'forward_transport_refused', detailCode: forwardDetailCode(error) } });
    }
  }
  // Unreachable: `carriers` is non-empty and the loop returns or throws on its last entry.
  throw landingError('forward_failed', 'no carrier forwarded the packet', {});
}

// the synchronous submit refusal when NO declared carrier can serve this peer's link
// kind, naming the remedy already renders — not a job that reaches the queue and dies there.
function preflightRefusal(carriers, linkKind) {
  const names = carriers.map((carrier) => carrier.name).join(', ');
  const code = linkKind === LINK_KIND_GRANT ? 'hub_bridge_not_on_reach' : 'forward_transport_refused';
  const message = `no declared carrier can serve this peer (link kind ${JSON.stringify(linkKind)}; carrier(s) ${names})`;
  const error = landingError('forward_transport_refused', `${code}: ${message}`, { detail: { code, linkKind, message } });
  const remedy = remedyForError(error, code);
  if (remedy) error.detail.nextStep = remedy;
  return error;
}

// --- the packet ----------------------------------------------------------------------------

function packetPaths(jobId) {
  const dir = os.tmpdir();
  return { bundle: path.join(dir, `land-forward-${jobId}.bundle`), packet: path.join(dir, `land-forward-${jobId}.json`) };
}

// `git rev-list --first-parent <base>..<tip>`: the commits a fast-forward of `base` to `tip` adds.
// The same walk `proof.proofChain` decides, so a packet carries a proof for exactly the commits the
// integrator will ask about.
function commitsInRange(cwd, base, tip) {
  const args = ['rev-list', '--first-parent', `${base}..${tip}`];
  const res = runGitRaw(cwd, args);
  if (res.status !== 0) {
    throw landingError('git_failed', `git ${args.join(' ')} exited ${res.status}: ${String(res.stderr || '').trim()}`, { cwd, args, status: res.status });
  }
  return res.stdout.split('\n').map((line) => line.trim()).filter(Boolean);
}

// The proof of ONE commit, normalized for the wire: the (tree, planBaseTree, gatesHash, verdict)
// quadruple a proof IS, plus what a reader needs to order them. The local `logPath`/`selection` are
// deliberately NOT forwarded — a proof's key is the tree pair, and the author's absolute paths are
// nobody else's business.
function proofFor(cwd, root, commit, hash) {
  const key = proof.commitProofKey(cwd, commit);
  if (!key) return null;
  const record = proof.readProof(root, { tree: key.tree, planBaseTree: key.planBaseTree, gatesHash: hash });
  if (!record) return null;
  return {
    tree: record.tree,
    planBaseTree: record.planBaseTree,
    gatesHash: record.gatesHash,
    verdict: 'PASS',
    commit,
    source: typeof record.source === 'string' ? record.source : 'commit',
    seconds: typeof record.seconds === 'number' ? record.seconds : null,
    at: typeof record.at === 'string' ? record.at : null,
  };
}

// The bundle's own head, read back from `git bundle list-heads`: the name the integrator fetches
// from. `git bundle create <file> <base>..<tip>` names the head after the revision it was given, so
// the name is read, never assumed.
function bundleHead(cwd, bundlePath, tip) {
  const res = runGitRaw(cwd, ['bundle', 'list-heads', bundlePath]);
  if (res.status !== 0) {
    throw landingError('forward_failed', `cannot read the bundle heads: ${String(res.stderr || '').trim()}`, { bundlePath });
  }
  for (const line of res.stdout.split('\n')) {
    const [sha, ref] = line.trim().split(/\s+/);
    if (sha === tip && ref) return ref;
  }
  throw landingError('forward_failed', `the bundle does not carry ${tip.slice(0, 12)}`, { bundlePath, tip });
}

// ONE packet — the bundle of `base..tip`, the proofs of every commit in it, the metadata.
// `base` is the mirror's view of origin/<target>, so the integrator fast-forwards the same range.
function buildPacket(cwd, config, { jobId, base, tip, branch, session, boxId, title, queueAnyway = false, program }) {
  if (!OID_RE.test(String(tip || '')) || !OID_RE.test(String(base || ''))) {
    throw landingError('forward_failed', `a packet is built from two commit ids, got base=${JSON.stringify(base)} tip=${JSON.stringify(tip)}`, { base, tip });
  }
  const files = packetPaths(jobId);
  // The tip is named by its BRANCH (`refs/heads/<branch> --not <base>`), not by `base..tip`: a bundle
  // has to carry a ref NAME, and a bare pair of object ids is refused as an empty bundle ("Refusing to
  // create empty bundle"). The name it writes is read back from the bundle itself, never assumed.
  const args = ['bundle', 'create', '--quiet', files.bundle, `refs/heads/${branch}`, '--not', base];
  const created = runGitRaw(cwd, args);
  if (created.status !== 0) {
    throw landingError('forward_failed', `git ${args.join(' ')} exited ${created.status}: ${String(created.stderr || '').trim()}`, { status: created.status, bundlePath: files.bundle });
  }
  const hash = gatesHash(config.gates);
  const root = state.landingDir(cwd);
  const proofs = commitsInRange(cwd, base, tip).map((commit) => proofFor(cwd, root, commit, hash)).filter(Boolean);
  const meta = {
    jobId,
    from: boxId,
    session: session || null,
    branch,
    target: config.target,
    base,
    tip,
    bundleRef: bundleHead(cwd, files.bundle, tip),
    title: title || null,
    gatesHash: hash,
    queueAnyway: Boolean(queueAnyway),
    sentAt: queue.nowIso(), ...submit.forwardPriorityMeta(root, jobId), ...forwardProgram.jobStamp(forwardProgram.programForJob(root, jobId, program)), // the program the imported job is stamped with (ABSENT for a non-program forward); the priority the imported job keeps (ABSENT for a normal job — read from this box's own record, so the sweep and the submit path stamp alike)
  };
  state.writeJsonAtomic(files.packet, { contract: CONTRACT, format: FORMAT, meta, proofs });
  return { jobId, base, tip, bundlePath: files.bundle, packetPath: files.packet, meta, proofs };
}

function parsePayload(stdout) {
  const lines = String(stdout || '').split('\n').map((line) => line.trim()).filter(Boolean);
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    if (!lines[index].startsWith('{')) continue;
    try {
      return JSON.parse(lines[index]);
    } catch (error) {
      /* expected: a non-JSON line on the channel (an ssh banner, a progress line) is skipped — the
         caller treats "no payload" as a transport failure, never as a silent success */
    }
  }
  return null;
}

// send one packet. Returns `{ ok, integratorJobId, payload, seconds, status, stderr }` and
// NEVER throws for a REFUSAL (the integrator's answer is data the submitter relays to its session);
// a transport that could not run the import at all throws `integrator_unreachable`.
//
// AWAITED: the pool transport is asynchronous (it carries the packet over the CTM HTTP lane),
// so the two methods are awaited here. The ssh transport's own methods are synchronous, and `await`
// on a plain value is a no-op — one code path, both carriers.
//
// a transport that carries the purpose-scoped op (`forwardPacket`, the pool link) ships BOTH files
// itself and runs the import through the ONE op, so nothing here falls back to a shell. A transport
// without it (scp/ssh, and every stub in the tests) keeps put/put/exec byte-for-byte.
async function send(packet, { transport, integratorRepo, from, session }) {
  const started = Date.now();
  const res = typeof transport.forwardPacket === 'function'
    ? await transport.forwardPacket({
      bundlePath: packet.bundlePath,
      packetPath: packet.packetPath,
      repo: integratorRepo,
      from,
      // The ref-path segment the packet is filed under on the integrator: `buildPacket`'s own job id
      // (a parked/replayed packet carries it in `meta`, which is the same value).
      jobId: packet.jobId || (packet.meta && packet.meta.jobId) || null,
      session,
    })
    : await (async () => {
      const remoteBundle = await transport.put(packet.bundlePath);
      const remoteProofs = await transport.put(packet.packetPath);
      return transport.exec(importArgv(integratorRepo, remoteBundle, remoteProofs, from, session));
    })();
  const seconds = Math.max(0, Math.round((Date.now() - started) / 100) / 10);
  const payload = parsePayload(res.stdout);
  if (!payload) {
    throw landingError('integrator_unreachable', `the integrator did not answer with a payload (status ${res.status}): ${String(res.stderr || '').trim().slice(0, 500)}`, { status: res.status, stderr: res.stderr });
  }
  return {
    ok: payload.ok !== false,
    integratorJobId: payload.jobId || null,
    payload,
    seconds,
    status: res.status,
    stderr: res.stderr,
  };
}

// --- `land import` (the integrator half) -----------------------------------------------------------

function usageError(message) {
  return landingError('usage', message);
}

// One ref-path segment: the box id and the job id are given by another process, so they are
// validated, never interpolated.
function segment(value, label) {
  if (typeof value !== 'string' || !SEGMENT_RE.test(value)) {
    throw landingError('forward_packet_invalid', `${label} ${JSON.stringify(value)} is not a plain ref-path segment`, { label, value });
  }
  return value;
}

// `--by-machine` is the forwarding
// op's verified pool machine id — an instance id or display name, so it is validated like one and
// never interpolated into anything. Absent means "this import did not come through the op".
const BY_MACHINE_RE = /^[A-Za-z0-9._:-]{1,128}$/;
function readByMachine(value) {
  if (value === undefined) return null;
  const text = String(value).trim();
  if (!BY_MACHINE_RE.test(text)) {
    throw usageError(`land import --by-machine ${JSON.stringify(value)} is not a pool machine id`);
  }
  return text;
}

// Read the packet, or a typed refusal. A packet is small and entirely self-describing: everything
// the import needs is in `meta`, and `proofs` is a list of key/verdict objects.
function readPacket(file) {

  const packet = state.readJsonSafe(file);
  if (!packet || typeof packet !== 'object') {
    throw landingError('forward_packet_invalid', `cannot read the forward packet ${file}`, { file });
  }
  if (packet.format !== FORMAT) {
    throw landingError('forward_packet_invalid', `packet format ${JSON.stringify(packet.format)} is not ${FORMAT}`, { file, format: packet.format });
  }
  const meta = packet.meta;
  if (!meta || !OID_RE.test(String(meta.tip || '')) || !OID_RE.test(String(meta.base || '')) || typeof meta.branch !== 'string') {
    throw landingError('forward_packet_invalid', `packet metadata is incomplete in ${file}`, { file, meta: meta || null });
  }
  return { meta, proofs: Array.isArray(packet.proofs) ? packet.proofs : [] };
}

// the proofs the integrator ACCEPTS are the ones its own committed gates produced — same
// `gatesHash`, verdict PASS, and a real (tree, planBaseTree) pair. Everything else is counted, never
// written: a proof the integrator cannot read is a cache miss for the job, not a failure of the
// forward (the job simply runs the gate here instead).
function acceptProofs(root, entries, hash, from) {
  const accepted = [];
  let refused = 0;
  for (const entry of entries) {
    if (!entry || entry.verdict !== 'PASS' || entry.gatesHash !== hash
      || !OID_RE.test(String(entry.tree || '')) || !OID_RE.test(String(entry.planBaseTree || ''))) {
      refused += 1;
      continue;
    }
    proof.recordProof(root, {
      tree: entry.tree,
      planBaseTree: entry.planBaseTree,
      gatesHash: entry.gatesHash,
      verdict: 'PASS',
      source: typeof entry.source === 'string' ? entry.source : 'commit',
      commit: typeof entry.commit === 'string' ? entry.commit : null,
      seconds: typeof entry.seconds === 'number' ? entry.seconds : null,
      at: typeof entry.at === 'string' ? entry.at : null,
      // The one field a LOCAL proof never carries: who this proof came from. It rides beside the
      // proof's own key, so a reader can tell a forward-origin proof from a box-local one.
      forwardedFrom: from,
    });
    accepted.push(entry.tree);
  }
  return { accepted, refused };
}

// `land import --repo <dir> --bundle <path> --proofs <json> --from <boxId> [--session <id>] [--json]`.
// Runs ON the integrator. Order matters: fetch (the commits must exist to be proved), proofs, then the
// precheck — so a refused conflict never leaves a proof store or a queue entry behind.
// ): the inbox ref never outlives the job that owns it.
function cmdImport(opts, cwd) {
  const bundle = opts.values.bundle;
  const packetFile = opts.values.proofs;
  const from = opts.values.from;
  if (!bundle || !packetFile || !from) {
    throw usageError('land import --repo <dir> --bundle <path> --proofs <json> --from <boxId> [--session <id>] [--json]');
  }
  const dir = opts.values.repo ? path.resolve(opts.values.repo) : cwd;
  // G1: the import runs ON the integrator, and an import on any other box would fetch another
  // box's commits into a ref nobody drains. The refusal is thrown BEFORE the bundle is read, so it
  // reaches the forwarding mirror through the existing relay (relayRefusal reads its code by name).
  requireIntegrator(dir);
  const ctx = repoContext(dir);
  const config = loadTargetLandingConfig(dir);
  const { meta, proofs } = readPacket(packetFile);
  segment(from, 'the forwarding box id');
  segment(String(meta.jobId || ''), 'the forwarded job id');
  const session = opts.values.session || meta.session || null;
  // the ACTOR — the
  // pool machine this bundle was forwarded from. lib/landing/forward-op.js passes its OWN verified
  // `callCtx.machineInstanceId` here, never a body field, and only a FRESH import records it (a
  // replay answers with the existing job untouched). Optional, so every existing caller — and the ssh
  // transport — keeps producing the record it produced before.
  const byMachine = readByMachine(opts.values['by-machine']);
  const dest = `refs/landing/inbox/${from}/${meta.jobId}`;
  const fetched = runGitRaw(dir, ['fetch', '--no-tags', '--force', bundle, `${meta.bundleRef}:${dest}`]);
  if (fetched.status !== 0) {
    throw landingError('forward_fetch_failed', `git fetch ${bundle} ${meta.bundleRef}:${dest} exited ${fetched.status}: ${String(fetched.stderr || '').trim()}`, { status: fetched.status, bundle, dest });
  }
  try {
    const landed = revParse(dir, dest);
    if (landed !== meta.tip) throw landingError('forward_tip_mismatch', `the bundle put ${landed.slice(0, 12)} on ${dest}, but the packet names ${String(meta.tip).slice(0, 12)}`, { dest, expected: meta.tip, actual: landed });
    // (idempotency): a REPLAYED packet — the first attempt reached this box but its answer was
    // lost on the way back — must not queue the same work twice. The identity is the pair the packet
    // carries, `forwarded.from` + `forwarded.originalJobId`, and this box's own record of an earlier
    // attempt IS the answer (in ANY state: an attempt that already landed is more final still, and
    // re-queueing it would land the same commits again). A packet of unknown provenance falls back to the
    // tip: a job that is not terminal and already holds this exact tip is the same work. The check runs
    // AFTER the fetch/tip check, so a corrupt or foreign packet is still refused rather than deduped.
    const existing = queue.listJobs(ctx.root).find((candidate) => (
      candidate && (
        (candidate.forwarded && candidate.forwarded.from === from && candidate.forwarded.originalJobId === meta.jobId)
        || (candidate.tip === meta.tip && !queue.TERMINAL_STATES.includes(candidate.state))
      )
    ));
    if (existing) {
      // The job already exists: nothing new is written (no proof pass, no queue entry, no second
      // `forwarded` metric row), and the SAME payload shape a fresh import answers with is returned so a
      // replayer cannot tell the two apart.
      if (!queue.TERMINAL_STATES.includes(existing.state)) {
        const restarted = startImportedRunner(ctx);
        if (restarted && restarted.pid !== null) queue.updateJob(ctx.root, existing.id, { runnerPid: restarted.pid });
      }
      if (opts.flags.has('json')) {
        emitJson({ contract: CONTRACT, ok: true, jobId: existing.id, state: existing.state, forwarded: existing.forwarded || null, importRef: existing.importRef || dest, proofs: { accepted: 0, refused: 0 }, deduped: true });
      } else {
        emitLine(`job ${existing.id} already holds this forward (from ${from} as ${meta.jobId}); nothing was queued again`);
      }
      return 0;
    }
    const { accepted, refused } = acceptProofs(ctx.root, proofs, gatesHash(config.gates), from);
    // the integrator's OWN main is the authority, so the answer comes from the same precheck a
    // local submit runs — thrown, which `reportFailure` prints as the JSON payload (with the paths) the
    // submitter relays to its author's session. The job's session is the FORWARDING box's session id, so
    // a second forward of the same branch re-tips or chains here exactly as a local submit would.
    const jobOpts = { flags: new Set(meta.queueAnyway ? ['queue-anyway'] : []), values: meta.title ? { title: meta.title } : {} };
    // the priority the forwarding mirror recorded rides the packet; read it back here so the
    // imported job queues at the SAME level (`priorityFromMeta` clamps an absent/unknown level to
    // normal, so a packet is a plain normal forward). An existing higher-priority integrator
    // job is never lowered: `resolveOwnJob` re-tips in place, and a re-tip keeps the level.
    const { level, reason } = submit.priorityFromMeta(meta);
    const resolved = submit.resolveOwnJob({
      ctx, config, cwd: dir, branch: meta.branch, tip: meta.tip, session, opts: jobOpts, level, reason, via: 'forward', by: { session, via: 'forward' }, program: forwardProgram.programFromMeta(meta), // the program the packet carried (absent → a plain, unstamped forward)
    });
    const job = queue.updateJob(ctx.root, resolved.job.id, {
      // The one thing a locally-submitted job never carries: where it came from — and, when the
      // forwarding op named it, the pool MACHINE that did the forwarding, beside the session that
      // submitted it (RFC 8693's actor/subject pair: `session` is the subject's box-local session).
      forwarded: { from, session, originalJobId: meta.jobId, ...(byMachine ? { byMachine } : {}) },
      importRef: dest,
    });
    // the forward LATENCY, measured at the only place that can measure it — the queue
    // entry here minus the submitter's own `sentAt`. One row per accepted forward.
    const sent = Date.parse(meta.sentAt);
    const seconds = Number.isFinite(sent) ? Math.max(0, Math.round((Date.now() - sent) / 100) / 10) : null;
    queue.appendMetric(ctx.root, {
      contract: EVENT_CONTRACT,
      event: 'forwarded',
      seconds,
      from,
      jobId: job.id,
      originalJobId: meta.jobId,
      jobIds: [job.id],
      session: meta.session || null,
      at: queue.nowIso(),
    });
    if (opts.flags.has('json')) {
      emitJson({ contract: CONTRACT, ok: true, jobId: job.id, state: job.state, forwarded: job.forwarded, importRef: dest, proofs: { accepted: accepted.length, refused } });
    } else {
      emitLine(`job ${job.id} queued (forwarded from ${from} as ${meta.jobId}), proofs ${accepted.length} accepted / ${refused} refused`);
    }
    // G1: the imported job is an ordinary local job on the integrator, so it needs the same
    // writer a local submit gives it — the queue's one runner. Nothing new is spawned here: this is
    // sync-cli's `ensureRunner` (the same call `land submit`'s own path and `land resolve` make), which
    // starts the CLI's detached `land run` only when no live holder exists.
    const started = startImportedRunner(ctx);
    if (started && started.pid !== null) queue.updateJob(ctx.root, job.id, { runnerPid: started.pid });
    return 0;
  } finally { if (!queue.listJobs(ctx.root).some((candidate) => candidate.importRef === dest)) runGitRaw(dir, ['update-ref', '-d', dest]); }
}

// The runner hand-off for an imported job. `require('./sync-cli')` is lazy on purpose: this module is
// loaded by callers that only want the transport (`lib/landing/verify-cli.js`) and never import, and
// a failed start is REPORTED rather than thrown — the job is queued and correct either way, and the
// next `land submit` or `land run` starts a runner again.
function startImportedRunner(ctx) {
  try {
    return require('./sync-cli').ensureRunner(ctx);
  } catch (error) {
    /* REPORT: the launch is best-effort (see runner-launch.js): the job stays queued and a later
       `land submit` / `land run` picks it up, so a launcher fault must not fail a completed import */
    progress(`import: could not start a runner for ${ctx.root} (${(error && error.code) || 'unexpected'}): ${(error && error.message) || error}`);
    return null;
  }
}

// --- the mirror half (`land submit`) ---------------------------------------------------------

function emitJson(payload) {
  process.stdout.write(`${JSON.stringify(payload)}\n`);
}

function emitLine(line) {
  process.stdout.write(`${line}\n`);
}

function progress(line) {
  process.stderr.write(`land: ${line}\n`);
}

// a PARK is not success. A
// `parked_conflict` job HAS an outcome — it left the queue — but nobody decided it, and the old
// fall-through returned 0, i.e. it told the caller "your work landed" about work a human still has to
// salvage. The handed-off states (`forwarded`/`forwarding`) are not outcomes either, so they move to the
// "still pending" code as well. Deliberately byte-identical to the copy in `bin/land.js` (same function,
// the two halves of the mirror/integrator split); the vocabulary gate `bin/landing-state-vocab-lint.js`
// is what keeps the two honest, and this one is exported so `tests/landing-state-vocab.test.js` can call
// it directly.
function exitCodeForState(jobState) {
  if (jobState === 'landed') return 0;
  if (jobState === 'failed' || jobState === 'blocked' || jobState === 'canceled') return 1;
  return jobState === 'parked_conflict' ? 3 : 2;
}

// the mirror's view of the target it forwards against. `origin/<target>` is the base of the
// packet, so the integrator fast-forwards exactly the range this box was built on. A mirror with no
// fetched origin tip has nothing to forward against — a refusal, never a guess.
function originTip(cwd, config) {
  const remote = config.publish && config.publish.remote ? config.publish.remote : 'origin';
  const ref = `refs/remotes/${remote}/${config.target}`;
  const res = runGitRaw(cwd, ['rev-parse', '--verify', '--quiet', ref]);
  const sha = res.status === 0 ? res.stdout.trim() : '';
  if (!OID_RE.test(sha)) {
    throw landingError('integrator_unreachable', `cannot resolve ${ref}; fetch the remote before submitting from a mirror`, { ref });
  }
  return sha;
}

// The refusal the INTEGRATOR's precheck produced, relayed: the mirror records the same
// `conflict_at_submit` refusal event the integrator did and throws the same typed error, so the
// author's session sees one shape whether the conflict was found locally or across the wire.
//
// G1: the payload's code is read from BOTH shapes `bin/land.js#reportFailure` writes — the
// bare string `conflict_at_submit` uses, and the `{ code, message }` object every other refusal
// carries (which is what `not_integrator`, an import on a box that is not the integrator, arrives
// as). Reading only the string form collapsed every one of those to `forward_refused` and dropped the
// integrator's own message, so the mirror's session could not tell "you are not the integrator" from
// "the wire failed". The remote reason text rides through in every branch.
function relayRefusal(ctx, { payload, session, branch, job }) {
  const failure = payload && payload.error;
  const nested = failure && typeof failure === 'object' ? failure : null;
  const code = typeof failure === 'string'
    ? failure
    : (nested && typeof nested.code === 'string' && nested.code ? nested.code : 'forward_refused');
  const message = (nested && typeof nested.message === 'string' && nested.message)
    || (payload && typeof payload.message === 'string' && payload.message)
    || `the integrator refused ${job.id}`;
  // `{base, targetRef}` ride on the MIRROR's own job too, so `land inspect` here answers it.
  const carried = code === 'conflict_at_submit' ? refusalCarry(payload) : null;
  queue.finishJob(ctx.root, job.id, { state: 'failed', reason: code, error: typeof failure === 'string' ? { code, message, ...(carried && carried.base ? { base: carried.base, targetRef: carried.targetRef || null } : {}) } : failure });
  if (code === 'conflict_at_submit') {
    // the payload's `base`/`targetRef`/`remedy` ride through `refusalCarry`, so the
    // mirror's author sees the SAME payload the integrator produced (lib/landing/remedies.js).
    queue.recordRefusal(ctx.root, {
      reason: 'conflict_at_submit', session, branch, base: (payload && payload.base) || null, targetRef: (payload && payload.targetRef) || null,
    });
    throw landingError('conflict_at_submit', message, carried);
  }
  throw landingError('forward_refused', message, { code, integrator: payload || null });
}

// The local record of a forwarded job: it stays on disk (so `land status`/`land wait` can follow it) but
// LEAVES the order. Both writes are ONE `state.withMutex` hold, whose body is mutex-FREE.
function recordForwardedLocked(root, id, patch) { const job = queue.readJob(root, id); if (job) queue.writeJob(root, { ...job, ...patch }); queue.writeQueue(root, queue.readQueue(root).order.filter((queuedId) => queuedId !== id)); }
function recordForwarded(root, id, patch) {
  return state.withMutex(root, () => recordForwardedLocked(root, id, patch));
}

// the metric the MIRROR keeps of its own forward — the round trip it observed, next to the
// integrator's `sentAt`-based row. One row per forwarded submit. A forward that had to be
// replayed carries `pendingSeconds` beside the round trip, so the wait the link cost is measurable.
//
// the SAME row shape carries the sweep's own observations, discriminated
// by the optional `phase` (`'reconcile'`) so a reader can tell the mirror's read-back from the
// original forward and from a replay of a parked packet — one ledger, never a second metric channel.
// `remoteState` is what was observed on the integrator; `seconds` is the OUTCOME latency (the hand-off
// to the observation), which is the number a held-forever case is measured in. Existing
// callers pass neither, so their rows stay byte-identical.
function recordForwardMetric(root, { jobId, from, integratorJobId, seconds, pendingSeconds, phase, remoteState }) {
  queue.appendMetric(root, {
    contract: EVENT_CONTRACT,
    event: 'forwarded',
    seconds,
    ...(typeof pendingSeconds === 'number' ? { pendingSeconds } : {}),
    ...(typeof phase === 'string' && phase ? { phase } : {}),
    ...(typeof remoteState === 'string' && remoteState ? { remoteState } : {}),
    from,
    jobId,
    integratorJobId,
    at: queue.nowIso(),
  });
}

// the integrator job's own REVISION — its state plus the instant that state began
// on the integrator — so a mirror record can state which integrator revision it was taken at and
// a repeat observation of the same revision is recognisable as nothing new. The timestamp
// order is the one the rewake watcher already reads (lib/landing/rewake-watch.js:253); a hold carries
// its own `since`, which is the transition that put it there. Total: a job with no timestamps at all
// still gets `state@`, never `undefined`.
function revOf(remote) {
  if (!remote || typeof remote.state !== 'string' || !remote.state) return null;
  const timestamps = remote.timestamps && typeof remote.timestamps === 'object' ? remote.timestamps : {};
  const since = remote.hold && typeof remote.hold.since === 'string' ? remote.hold.since : null;
  const at = since || timestamps[remote.state] || timestamps.landed || timestamps.canceled
    || timestamps.gated || timestamps.started || timestamps.queued || '';
  return `${remote.state}@${at}`;
}

// other half, for the ledger row: how long this job's outcome took to come back — now minus the
// hand-off time `forwarded.at` the forward wrote. `null` when the record carries no readable hand-off
// time (an older job), never a fabricated 0.
function handoffAgeSeconds(forwarded, nowMs) {
  const at = Date.parse(forwarded && typeof forwarded.at === 'string' ? forwarded.at : '');
  return Number.isFinite(at) ? Math.max(0, Math.round((nowMs - at) / 100) / 10) : null;
}

// ONE ledger row per NEW observation the sweep makes of a handed-off job.
// Gated on the integrator's revision: a repeat look at an unchanged remote state appends
// nothing — otherwise a job held for a day would write a row every 15 min and "run the sweep twice"
// would not be a no-op. The observation itself still refreshes `forwarded.observedAt` (that stamp is
// the record's freshness); this row marks a CHANGE.
function recordReconcileMetric(root, job, remote, nowMs) {
  const forwarded = job.forwarded && typeof job.forwarded === 'object' ? job.forwarded : {};
  const rev = revOf(remote);
  if (!rev || forwarded.integratorRev === rev) return null;
  return recordForwardMetric(root, {
    jobId: job.id,
    // The mirror's own box id is not on the job record (only the integrator it was sent TO is), and
    // resolving it costs a `git config` read per tick; `jobId` is this box's job and
    // `integratorJobId` names the far side, which is what a reader joins on. `null` is the same
    // "no box named itself" the queue's own `enqueue` row writes.
    from: null,
    integratorJobId: forwarded.integratorJobId || null,
    seconds: handoffAgeSeconds(forwarded, nowMs),
    phase: 'reconcile',
    remoteState: remote.state,
  });
}

// --- transient vs permanent, parking, and replay -------------------------------------------

// The `detail.code` a typed transport refusal carries (`forward-pool-transport.js#refusal` puts the
// lane's own reason there), or `null` for an error that carries none.
function forwardDetailCode(error) {
  const detail = error && typeof error.detail === 'object' && error.detail ? error.detail : null;
  return detail && typeof detail.code === 'string' && detail.code ? detail.code : null;
}

/** is this forward failure TRANSIENT — i.e. is the integrator merely unreachable, or not
 * yet running the op, so the SAME packet will go through later? `integrator_unreachable` (a dead
 * `scp`/`ssh` hop, and a wire that produced no payload) and a `forward_transport_refused` whose
 * `detail.code` names a dead link (or a rollout gap — `op_unknown`, `relay_op_not_allowed`) are the
 * transient shapes. Everything else — no transport configured, no `landing.boxId`, an unbuildable
 * packet, `hub_grant_required`, a usage error — is PERMANENT and keeps the behaviour (the
 * job finishes `failed/forward_failed` and the error propagates).
 * NOTE: the transient classification is only actionable once `buildPacket` has succeeded — the caller
 * parks a PACKET, so a failure on the way TO the packet (an unconfigured transport, no origin tip) is
 * permanent however it is coded.
 */
function isTransientForwardError(error) {
  if (!error || typeof error !== 'object') return false;
  if (error.code === 'integrator_unreachable') return true;
  if (error.code !== 'forward_transport_refused') return false;
  const detailCode = forwardDetailCode(error);
  return Boolean(detailCode) && (TRANSIENT_DETAIL_CODES.has(detailCode) || detailCode.includes('unreachable'));
}

// The durable spot a parked packet moves to: `<landing root>/forward-outbox/<jobId>/`, so a reboot or a
// tmp sweep cannot lose the one copy of the work.
function outboxDir(root, jobId) {
  return path.join(root, 'forward-outbox', jobId);
}

// `fs.rename`, with the one cross-device fallback: `os.tmpdir()` and the landing root are not
// necessarily the same filesystem (/tmp is often tmpfs). The promises API on purpose — a packet move is
// I/O the CTM main thread must not block on (`bin/main-thread-lint.js`).
async function moveFile(src, dest) {
  try {
    await fsp.rename(src, dest);
  } catch (error) {
    /* RETHROW: only the cross-device case is handled here (copy + unlink); every other failure — a
       missing bundle, a permission fault — is the caller's to report, never a silent half-move */
    if (!error || error.code !== 'EXDEV') throw error;
    await fsp.copyFile(src, dest);
    await fsp.unlink(src);
  }
}

// Move both packet files out of `os.tmpdir()` and into the outbox, keeping their names (so the paths
// stored on the job are the whole record a reader needs).
async function movePacketToOutbox(root, jobId, packet) {
  const dir = outboxDir(root, jobId);
  await fsp.mkdir(dir, { recursive: true });
  const bundlePath = path.join(dir, path.basename(packet.bundlePath));
  const packetPath = path.join(dir, path.basename(packet.packetPath));
  await moveFile(packet.bundlePath, bundlePath);
  await moveFile(packet.packetPath, packetPath);
  return { bundlePath, packetPath };
}

async function removeOutbox(root, jobId) {
  await fsp.rm(outboxDir(root, jobId), { recursive: true, force: true });
}

// The bounded, serializable shape a parked job stores for its last failure (the message is truncated:
// this rides a job record, not a log).
function forwardErrorShape(error) {
  return {
    code: (error && error.code) || 'forward_failed',
    detailCode: forwardDetailCode(error),
    message: String((error && error.message) || error).slice(0, 300),
  };
}

// park a job whose packet was BUILT but whose send failed transiently. The job is NOT
// finished: it moves to `forwarding` (never a verdict, never runnable — `recordForwarded` takes it out
// of the local order), the packet lives in the outbox, and the replay schedule rides `forwardPending`.
// `reason` stays null — the details are all in `forwardPending`, and `land status` shows the state plus
// `timestamps.forwardingSince` (the job's age).
async function parkForward(ctx, job, packet, error, role) {
  const nowMs = Date.now();
  const at = queue.nowIso(nowMs);
  const files = await movePacketToOutbox(ctx.root, job.id, packet);
  const forwardPending = {
    bundlePath: files.bundlePath,
    packetPath: files.packetPath,
    base: packet.base,
    firstAttemptAt: at,
    lastAttemptAt: at,
    attempts: 1,
    lastError: forwardErrorShape(error),
    nextAttemptAt: queue.nowIso(nowMs + REPLAY_BASE_MS),
    staleNotified: false,
  };
  recordForwarded(ctx.root, job.id, {
    state: 'forwarding',
    reason: null,
    runnerPid: null,
    // A mirror never runs this job, so it has no `started`; the parking time is what `land status`
    // needs to show how long the forward has been waiting.
    timestamps: { ...(job.timestamps || {}), forwardingSince: at },
    forwardPending,
  });
  queue.appendMetric(ctx.root, {
    contract: EVENT_CONTRACT,
    event: 'forward_pending',
    jobId: job.id,
    from: role.boxId,
    code: forwardPending.lastError.code,
    detailCode: forwardPending.lastError.detailCode,
    at,
  });
  return forwardPending;
}

// `send` needs the two file paths; the integrator needs the proofs and the metadata — both re-read from
// the packet JSON in the outbox, so a replay needs nothing but what is on disk.
function readOutboxPacket(pending) {
  const stored = readPacket(pending.packetPath);
  return { bundlePath: pending.bundlePath, packetPath: pending.packetPath, proofs: stored.proofs, meta: stored.meta };
}

// The backoff: REPLAY_BASE_MS after the first attempt, doubling per attempt, capped at REPLAY_MAX_MS.
function nextAttemptDelayMs(attempts) {
  const grown = REPLAY_BASE_MS * 2 ** Math.max(0, attempts - 1);
  return Math.min(Number.isFinite(grown) ? grown : REPLAY_MAX_MS, REPLAY_MAX_MS);
}

// How long this forward has waited, in seconds to one decimal — the same unit `forwarded`'s `seconds`
// uses (the forward LATENCY, measured here as first attempt → accepted).
function pendingSecondsOf(pending, nowMs) {
  const first = Date.parse(pending.firstAttemptAt);
  if (!Number.isFinite(first)) return null;
  return Math.max(0, Math.round((nowMs - first) / 100) / 10);
}

// A parked forward that cannot be retried (a permanent transport refusal, an unreadable outbox) finishes
// as a failed forward did, but KEEPS its outbox (`forwardOutbox`) — the only copy of the commits once the branch is gone.
async function failPendingForward(ctx, job, error) {
  const shape = forwardErrorShape(error);
  queue.finishJob(ctx.root, job.id, {
    state: 'failed',
    reason: 'forward_failed',
    error: { code: shape.code, message: shape.message },
    forwardPending: null, forwardOutbox: job.forwardPending ? { bundlePath: job.forwardPending.bundlePath, packetPath: job.forwardPending.packetPath } : null,
  });
  return { pending: false, failed: true, error: shape };
}

// One retry that failed TRANSIENTLY: bump the counters, schedule the next attempt (doubling, capped)
// and record why. Past STALE_AFTER_MS the job is STILL retried — the single `forward_pending_stale` row
// per job is the only thing a long outage adds.
function bumpPendingForward(ctx, job, pending, error, from) {
  const nowMs = Date.now();
  const attempts = (Number.isFinite(pending.attempts) ? pending.attempts : 1) + 1;
  const elapsed = nowMs - Date.parse(pending.firstAttemptAt);
  const stale = !pending.staleNotified && Number.isFinite(elapsed) && elapsed >= STALE_AFTER_MS;
  queue.updateJob(ctx.root, job.id, {
    forwardPending: {
      ...pending,
      attempts,
      lastAttemptAt: queue.nowIso(nowMs),
      lastError: forwardErrorShape(error),
      nextAttemptAt: queue.nowIso(nowMs + nextAttemptDelayMs(attempts)),
      ...(stale ? { staleNotified: true } : {}),
    },
  });
  if (stale) {
    queue.appendMetric(ctx.root, {
      contract: EVENT_CONTRACT,
      event: 'forward_pending_stale',
      jobId: job.id,
      from,
      attempts,
      pendingSeconds: pendingSecondsOf(pending, nowMs),
      at: queue.nowIso(nowMs),
    });
  }
  return { pending: true, attempts, stale };
}

/** replay ONE parked forward — the same packet, the same transport seams as `maybeForward`.
 * Returns `null` when `id` holds no parked forward (nothing to do), `{ pending: true, throttled: true }`
 * while the backoff has not elapsed, `{ pending: true, attempts }` after a transient failure,
 * `{ failed: true, error }` when the failure was PERMANENT (the job is then finished
 * `failed/forward_failed`), and `{ pending: false, forwarded }` on success.
 * `deps.transport` / `deps.integratorRepo` are the seams `maybeForward` takes.
 */
// The claim (see REPLAY_CLAIM_MS): under the replay mutex, re-read the job and — only when it is still
// parked and its window is open — push `nextAttemptAt` past the send's worst case. The throttle is the
// STORED schedule, not a process-local clock: one send per backoff window, whichever process asks (the
// rewake watcher, `land wait`, `land sync`) and across restarts.
function claimReplay(root, id, nowMs) {
  return state.withMutex(root, () => {
    const job = queue.readJob(root, id);
    const pending = job && job.state === 'forwarding' && job.forwardPending ? job.forwardPending : null;
    if (!pending) return null;
    const nextAt = Date.parse(pending.nextAttemptAt);
    if (Number.isFinite(nextAt) && nowMs < nextAt) return { job, pending, throttled: true };
    queue.updateJob(root, id, { forwardPending: { ...pending, nextAttemptAt: queue.nowIso(nowMs + REPLAY_CLAIM_MS) } });
    return { job, pending, throttled: false };
  }, { name: REPLAY_MUTEX_NAME });
}

async function replayPendingForward(ctx, id, deps = {}) {
  const nowMs = Date.now();
  const claim = claimReplay(ctx.root, id, nowMs);
  if (!claim) return null;
  if (claim.throttled) return { pending: true, throttled: true };
  const { job, pending } = claim;
  let packet;
  try {
    packet = readOutboxPacket(pending);
  } catch (error) {
    /* REPORT: the outbox is the only copy of the packet, so one that cannot be read is a PERMANENT
       failure (the packet JSON is written atomically, and the claim above means no other replay of
       this job is in flight — so the outbox was removed underneath) */
    progress(`forward replay for ${id}: ${(error && error.message) || error}`);
    return await failPendingForward(ctx, job, error);
  }
  const config = deps.config || loadTargetLandingConfig(ctx.cwd);
  const role = integrator.role(config, ctx.cwd);
  if (!role.boxId) {
    return await failPendingForward(ctx, job, landingError('forward_failed', 'this box is a mirror but has no `git config landing.boxId`, so it cannot be named as the forwarder', {}));
  }
  const session = deps.session !== undefined ? deps.session : (packet.meta.session || null);
  let result;
  try {
    const transport = transportFor(ctx.cwd, { ...deps, via: deps.via, session, machine: deps.machine || role.integrator });
    const integratorRepo = deps.integratorRepo || localConfig(ctx.cwd, 'landing.integratorRepo');
    result = await send(packet, { transport, integratorRepo, from: role.boxId, session });
  } catch (error) {
    if (!isTransientForwardError(error)) {
      progress(`forward replay for ${id}: permanent failure (${(error && error.code) || 'unexpected'}): ${(error && error.message) || error}`);
      return await failPendingForward(ctx, job, error);
    }
    return bumpPendingForward(ctx, job, pending, error, role.boxId);
  }
  // The integrator REFUSED (its own precheck): exactly the shape a first attempt's refusal takes —
  // `relayRefusal` finishes the job and throws, and the outbox goes with it.
  if (!result.ok) {
    try {
      relayRefusal(ctx, { payload: result.payload, session, branch: job.branch, job });
    } finally {
      await removeOutbox(ctx.root, id);
    }
  }
  const pendingSeconds = pendingSecondsOf(pending, nowMs);
  const forwarded = {
    integrator: role.integrator,
    integratorJobId: result.integratorJobId,
    base: pending.base,
    at: queue.nowIso(nowMs),
    proofs: packet.proofs.length,
    pendingSeconds,
  };
  recordForwarded(ctx.root, id, { state: 'forwarded', reason: null, forwarded, forwardPending: null, runnerPid: null });
  recordForwardMetric(ctx.root, { jobId: id, from: role.boxId, integratorJobId: result.integratorJobId, seconds: result.seconds, pendingSeconds });
  await removeOutbox(ctx.root, id);
  return { pending: false, forwarded };
}

/** replay EVERY parked forward in this landing root — the sweep a MIRROR's `land sync` runs
 * on its 15-minute cadence, for the jobs no session is waiting on. Each job's own disposition is
 * `replayPendingForward`'s (a permanent failure finishes THAT job only), and the loop returns what it
 * saw instead of throwing, so a parked packet can never change a caller's verdict.
 * The same sweep is also where a HANDED-OFF job's outcome
 * is re-derived. A mirror's forward is push-only (there is no outcome stage in
 * `forward-op.js#FORWARD_STAGES`), so a job leaves `forwarded` only by PULL — and both old pullers
 * (`land wait`, the rewake hook) die with the submitting process. This tick is the one that outlives
 * it. The bound is ONE FOLLOWER TICK and nothing here changes it: the follower runs `land sync` every
 * `DEFAULT_FOLLOW_INTERVAL_MS = 900000` (lib/fleet-origin-follower.js:245, per-repo
 * `.ctm.json#landing.publish.followIntervalMs`), each pull capped at `LAND_TIMEOUT_MS = 120 s`, and
 * `sync-cli.js:168` already reaches this function on the mirror branch — so no schedule change is
 * needed and none was made (anti-goal no timeout was raised either).
 * The ORDER of the three arms is load-bearing: `queue.isHandedOff` covers `forwarding` as well
 * as `forwarded`, and a `forwarding` job is exactly the job the FIRST arm owns — so the `continue`
 * below is what keeps a parked packet from being read back as if it were an outcome. One job is
 * processed by one arm, never both.
 */
async function replayAllPendingForwards(ctx, deps = {}) {
  const results = [];
  for (const job of queue.listJobs(ctx.root)) {
    if (!job) continue;
    if (job.forwardPending) {                       // existing arm — unchanged
      try {
        // `no-await-in-loop`: the sweep is deliberately SEQUENTIAL — one transport, one packet at a time.
        const outcome = await replayPendingForward(ctx, job.id, deps); // eslint-disable-line no-await-in-loop
        results.push({ jobId: job.id, ...(outcome || {}) });
      } catch (error) {
        progress(`forward replay for ${job.id} failed (${(error && error.code) || 'unexpected'}): ${(error && error.message) || error}`);
        results.push({ jobId: job.id, failed: true, error: forwardErrorShape(error) });
      }
      continue;
    }
    // arm, the kill switch is `CTM_LANDING_FORWARD_RECONCILE` (lib/env-flags.js, default
    // ON in source). A handed-off job has nothing to REPLAY: its outcome lives on the integrator, so
    // it is READ BACK here — the same `syncForwardedOnce` call the dead pullers made, now owned by a
    // timer that does not die with the session. A `null` return is not a fault: it means the job is
    // no longer a forwarded one, which is this module's caller's own local business.
    if (landingForwardReconcileEnabled() && queue.isHandedOff(job)) {
      try {
        const outcome = await syncForwardedOnce(ctx, job.id, deps); // eslint-disable-line no-await-in-loop
        if (outcome && outcome.terminal) results.push({ jobId: job.id, ...outcome });
        if (outcome && outcome.remote) recordReconcileMetric(ctx.root, job, outcome.remote, Date.now());
      } catch (error) {
        /* REPORT: a transport fault on ONE job is never the sweep's verdict — it is named on
           stderr in the existing idiom and carried in the entry below (with the existing
           transient/permanent classifier, so a reader can tell "the link is down, next tick retries"
           from "this job will never read back"), and the sweep CONTINUES with the next job. */
        progress(`forward reconcile for ${job.id} failed (${(error && error.code) || 'unexpected'}): ${(error && error.message) || error}`);
        results.push({ jobId: job.id, failed: true, transient: isTransientForwardError(error), error: forwardErrorShape(error) });
      }
    }
    if (queue.ACTIVE_STATES.includes(job.state)) results.push(...await require('./sync-cli').forwardOrphanActive(ctx, job, deps, { carriersFor, transportFor, buildPacket, sendOverCarriers, recordForwarded, recordForwardMetric, originTip, localConfig })); // eslint-disable-line no-await-in-loop -- the third arm — a mirror's ACTIVE job is forwarded, or alarmed, in this pass (body: sync-cli.js#forwardOrphanActive).
  }
  return results;
}

// `land submit` on a mirror: build the packet, send it, record the local job, report. Returns the
// exit code the caller returns, or `null` when this box IS the integrator (the caller then does
// exactly what it did before Track B).
async function maybeForward({ ctx, config, cwd, job, branch, tip, session, callerLead, opts }, deps = {}) {
  const role = integrator.role(config, cwd);
  if (role.role !== 'mirror') return null;
  const via = deps.via || (opts.values ? opts.values.via : null) || null;
  // G3: everything that can fail on the WAY OUT (no boxId to name this box, no transport
  // configured, no origin tip to forward against, an unbuildable packet, a transport that threw)
  // leaves the local job exactly where `resolveOwnJob` put it — ENQUEUED — so it is finished
  // `failed/forward_failed` with the failure's own text before the error propagates. A mirror can
  // never run that job, so leaving it `queued` would strand it in this box's order for ever.
  // `relayRefusal` (below, outside this try) keeps its own path: it has already written the
  // integrator's verdict onto the same job.
  // every hop this forward takes, in order — the refused carrier (with its reason) then the used
  // one. Recorded on the job, never silent. Empty when the FIRST declared carrier served the packet.
  const hops = [];
  let packet;
  let result;
  let base;
  try {
    // a mirror with no `landing.boxId` is refused INSIDE the try, so the job
    // `resolveOwnJob` just enqueued is finished by the catch below, not stranded `queued` for ever.
    // the repair is `land mirror init --integrator-repo <path> (this box's own
    // `landing.integratorRepo`, when set)` — it mints/keeps THIS box's own id and the local carrier
    // keys. It is NOT `land integrator identify --box-id <integrator>`: that would write the
    // INTEGRATOR's id here and turn this mirror into a second integrator (the split brain).
    if (!role.boxId) {
      const integratorRepo = localConfig(cwd, 'landing.integratorRepo');
      throw landingError('forward_failed', `this box is a mirror but has no \`git config landing.boxId\`; run \`land mirror init --integrator-repo ${integratorRepo || '<path>'}\` first`, { integrator: role.integrator });
    }
    // `landing.integrator` names the integrator BOX; the pool link addresses a MEMBER, so the
    // same id is the default target and `landing.integratorMachine` overrides it.
    const machine = deps.machine || role.integrator;
    const carriers = carriersFor(cwd, { ...deps, via, session, machine, callerLead });
    if (!carriers.length) {
      // No carrier the operator declared: reuse `transportFor`'s own typed refusal (the ONE message
      // operators already know) instead of inventing a second one — it throws here.
      transportFor(cwd, { ...deps, via, session, machine, callerLead });
    }
    // exclude every carrier that cannot serve THIS peer's link kind BEFORE anything is built —
    // a submit whose only carrier cannot serve the peer fails HERE, synchronously, with the remedy.
    // `deps.linkKind` seam had no production caller — read the peer's kind from the
    // mirror's own reach-link store (the box-local pool target; rows key by INSTANCE id, forward.js:167).
    // UNKNOWN never narrows: record the skip (and why), then walk the carriers unchanged.
    const preflight = deps.linkKind === undefined ? integratorLinkKind({ id: localConfig(cwd, 'landing.integratorMachine') || machine, deps }) : null;
    if (preflight && preflight.kind == null) queue.updateJob(ctx.root, job.id, { forwardPreflight: { skipped: true, reason: preflight.reason } });
    const linkKind = preflight ? preflight.kind : deps.linkKind;
    const viable = carriers.filter((carrier) => carrier.canCarry({ linkKind }));
    if (!viable.length) throw preflightRefusal(carriers, linkKind);
    const integratorRepo = deps.integratorRepo || localConfig(cwd, 'landing.integratorRepo');
    base = originTip(cwd, config);
    packet = buildPacket(cwd, config, {
      jobId: job.id,
      base,
      tip,
      branch,
      session,
      boxId: role.boxId,
      title: job.title, program: forwardProgram.programOfJob(job), // the mirror job's program, carried into the packet
      queueAnyway: opts.flags.has('queue-anyway'),
    });
    result = await sendOverCarriers(packet, { carriers: viable, integratorRepo, from: role.boxId, session, hops });
  } catch (error) {
    // a TRANSIENT failure of a packet that was BUILT parks the job instead of failing the
    // submitter's work — the integrator is merely unreachable, and the same packet replays later. Every
    // other failure (and every failure on the way to a packet) keeps the disposition below.
    if (packet && isTransientForwardError(error)) {
      let pending;
      try {
        pending = await parkForward(ctx, job, packet, error, role);
      } catch (parkError) {
        /* REPORT: parking itself can only fail on the local filesystem (the packet cannot be moved into
           the outbox). The invariant `parkForward` exists for still holds — a mirror never RUNS this job
           so fall back to the disposition and never leave it queued here. */
        progress(`forward for ${job.id}: could not park the packet (${(parkError && parkError.code) || 'unexpected'}): ${(parkError && parkError.message) || parkError}`);
        queue.finishJob(ctx.root, job.id, {
          state: 'failed',
          reason: 'forward_failed',
          error: { code: (error && error.code) || 'forward_failed', message: String((error && error.message) || error) },
        });
        throw error;
      }
      const nextStep = `Integrator ${role.integrator} is unreachable (${pending.lastError.code}); job ${job.id} is parked and replays automatically`;
      if (!opts.flags.has('json')) progress(`${nextStep}. \`land wait ${job.id}\` follows it.`);
      if (opts.flags.has('wait')) return await waitForwarded(ctx, job.id, deps, Number.MAX_SAFE_INTEGER);
      if (opts.flags.has('json')) {
        emitJson({ contract: CONTRACT, jobId: job.id, state: 'forwarding', forwarded: null, forwardPending: pending, next_step: nextStep });
      } else {
        emitLine(`job ${job.id} parked (integrator ${role.integrator} unreachable: ${pending.lastError.code}); it replays automatically`);
      }
      return 0;
    }
    // a TERMINAL forward failure names its repair, from the ONE remedy table (lib/landing/remedies
    // .js) — never a bare mechanism. The hop history (if any carrier refused before this one) rides the
    // job beside it, so a fallback is never silent.
    const failureRemedy = remedyForError(error, (error && error.code) || 'forward_failed');
    queue.finishJob(ctx.root, job.id, {
      state: 'failed',
      reason: 'forward_failed',
      error: { code: (error && error.code) || 'forward_failed', message: String((error && error.message) || error), ...(failureRemedy ? { nextStep: failureRemedy } : {}) },
      ...(hops.length ? { forwardHops: hops } : {}),
    });
    throw error;
  }
  if (!result.ok) relayRefusal(ctx, { payload: result.payload, session, branch, job });
  const forwarded = {
    integrator: role.integrator,
    integratorJobId: result.integratorJobId,
    base,
    at: queue.nowIso(),
    proofs: packet.proofs.length,
  };
  recordForwarded(ctx.root, job.id, { state: 'forwarded', reason: null, forwarded, ...(hops.length ? { forwardHops: hops } : {}), runnerPid: null });
  recordForwardMetric(ctx.root, { jobId: job.id, from: role.boxId, integratorJobId: result.integratorJobId, seconds: result.seconds });
  const nextStep = `Job ${job.id} is forwarded to ${role.integrator} as ${result.integratorJobId}. The integrator lands it; \`land wait ${job.id}\` follows it.`;
  // The human line goes to stderr and the receipt to stdout, exactly as a local submit does.
  if (!opts.flags.has('json')) progress(nextStep);
  if (opts.flags.has('wait')) return await waitForwarded(ctx, job.id, deps, Number.MAX_SAFE_INTEGER);
  if (opts.flags.has('json')) emitJson({ contract: CONTRACT, jobId: job.id, state: 'forwarded', forwarded, next_step: nextStep });
  else emitLine(`job ${job.id} forwarded to ${role.integrator} as ${result.integratorJobId} (runner: integrator)`);
  return 0;
}

// The integrator's OWN view of the job it was handed, through the same transport. `land inspect
// <id>` is already the integrator-side read the local CLI serves (it always prints JSON — there is
// no `--json` flag on that verb), so the mirror needs no new verb, and the answer is parsed the same
// way whichever carrier produced it.
//
// the POOL transport carries no
// `exec` — its read is the purpose-scoped op's own `inspect` stage, which runs the same read-only
// `land inspect <id> --repo <repo>` child on the integrator. So a mirror follows its forwarded job
// without a grant, exactly as it forwards without one (an OLD integrator answers `op_unknown`, which
// is transient: the wait loop and the watcher report it and retry). The ssh transport keeps `exec`.
async function remoteJobState(transport, integratorRepo, forwardedJobId) {
  const cli = integratorCliPath(integratorRepo);
  const res = typeof transport.inspect === 'function'
    ? await transport.inspect({ repo: integratorRepo, jobId: forwardedJobId })
    : await transport.exec(['node', cli, 'inspect', forwardedJobId, '--repo', integratorRepo]);
  const payload = parsePayload(res.stdout);
  return payload && payload.job ? payload.job : null;
}

// `land wait <jobId>` on the job a mirror FORWARDED — or one it has PARKED and is still
// trying to forward. The state that decides it lives on the integrator, so this polls that box through
// the transport (a local state change still wins) and reports the integrator's terminal state. Returns
// an exit code.
//
// G2: the poll goes through `syncForwardedOnce`, so the local job is made terminal with the
// integrator's own answer instead of this loop reporting a state its own record never carries — and a
// parked job (`forwarding`) is REPLAYED by that same call, so `land wait` is the replay loop for a
// session that is waiting. G5: the interval is the one shared `DEFAULT_POLL_MS` (`deps.pollMs` is the
// test seam).
async function waitForwarded(ctx, id, deps, timeoutMs) {
  if (!followsForward(queue.readJob(ctx.root, id))) return null;
  // `deps.now` / `deps.sleep` are the clock seams the unit cases drive; production passes
  // neither and gets the real ones.
  const now = typeof deps.now === 'function' ? deps.now : Date.now;
  const deadline = now() + (Number.isFinite(timeoutMs) ? timeoutMs : 0);
  const pollMs = Number.isFinite(deps.pollMs) ? deps.pollMs : DEFAULT_POLL_MS;
  const sleep = typeof deps.sleep === 'function' ? deps.sleep : (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });
  for (;;) {
    const local = queue.readJob(ctx.root, id);
    if (local && queue.TERMINAL_STATES.includes(local.state)) {
      emitLine(`job ${id} ${local.state}${local.reason ? ` (${local.reason})` : ''}`);
      return exitCodeForState(local.state);
    }
    // Read per iteration, never once: a parked job this loop just replayed is `forwarded` with the
    // integrator's job id by the next line, and the label has to name it.
    const forwarded = local && local.forwarded ? local.forwarded : null;
    const at = forwarded && forwarded.integratorJobId ? ` on ${forwarded.integrator} (as ${forwarded.integratorJobId})` : '';
    let remote = null;
    try {
      const synced = await syncForwardedOnce(ctx, id, deps);
      if (synced && synced.terminal) {
        const state = synced.remote.state;
        emitLine(`job ${id} ${state}${at}${synced.remote.reason ? ` (${synced.remote.reason})` : ''}`);
        return exitCodeForState(state);
      }
      remote = synced ? synced.remote : null;
    } catch (error) {
      /* REPORT: a transport hiccup is not the job's verdict — the loop retries until the deadline
         and the caller is told (75) rather than being given an invented state */
      progress(`job ${id}: cannot read the integrator${at || ' (the forward is parked for replay)'} (${error && error.code ? error.code : 'unexpected'})`);
    }
    if (now() >= deadline) {
      emitLine(`job ${id} still ${remote ? remote.state : 'unknown'}${at} after ${Math.round((timeoutMs || 0) / 1000)}s`);
      return 75;
    }
    await sleep(pollMs); // eslint-disable-line no-await-in-loop
  }
}

/** G2: read the integrator's OWN view of a forwarded job ONCE and write what it says back onto
 * the LOCAL job — the mirror's record then becomes terminal (`forwarded.remoteState` and, when the
 * integrator reported one, `forwarded.landedCommit`) through the queue's own writer, so `land status`,
 * `land wait` and the rewake watcher all see the same answer a local job would give.
 * A NON-terminal remote is no longer just "still working" — when it carries a `hold`
 * the reason and the conflicting paths are copied onto the local record (`forwarded.remoteHold`) and
 * the local job stays non-terminal (a hold is not a landing). That read is what the mirror's follower
 * tick drives (see `replayAllPendingForwards`), so the hold is visible and releasable without a
 * session of the submitter's being alive.
 * Returns `{ terminal: true, remote }` when the write happened, `{ terminal: false, remote }` while
 * the integrator is still working, and `null` when `id` is not (or is no longer) a forwarded job —
 * the caller's own local path then decides. A transport failure PROPAGATES: the caller owns the
 * disposition (the wait loop reports and retries; the watcher reports and keeps polling; the sweep
 * reports and moves on), so no shape here invents a state from a fault. `deps.transport` /
 * `deps.remote` are the test seams.
 */
async function syncForwardedOnce(ctx, id, deps = {}) {
  const job = queue.readJob(ctx.root, id);
  if (!job) return null;
  // a PARKED forward is replayed FIRST here, because this is the call the rewake watcher
  // (5 s) and `land wait` already make for a forwarded job — parking needs no second loop. A still
  // parked job has nothing to write back, and a replay that failed PERMANENTLY has just finished the
  // job `failed/forward_failed`, which is the terminal answer the caller reports.
  if (job.state === 'forwarding' && job.forwardPending) {
    let replayed;
    try {
      replayed = await replayPendingForward(ctx, id, deps);
    } catch (error) {
      /* HANDLE: the integrator REFUSED the replayed packet — `relayRefusal` already finished the job,
         so its terminal record is the answer; anything that left the job open is rethrown */
      const after = queue.readJob(ctx.root, id);
      if (after && queue.TERMINAL_STATES.includes(after.state)) return { terminal: true, remote: { state: after.state, reason: after.reason || null } };
      throw error;
    }
    if (!replayed) return null;
    if (replayed.failed) return { terminal: true, remote: { state: 'failed', reason: 'forward_failed' } };
    // Throttled, or just re-failed transiently: still pending. A SUCCESSFUL replay falls through the
    // same way — the job is `forwarded` now, and the NEXT poll reads the integrator's own state.
    return { terminal: false, remote: null };
  }
  const forwarded = job.forwarded ? job.forwarded : null;
  if (job.state !== 'forwarded' || !forwarded || !forwarded.integratorJobId) return null;
  const integratorRepo = deps.integratorRepo || localConfig(ctx.cwd, 'landing.integratorRepo');
  // the same job's state is read back over whichever transport forwarded it — `forwarded.integrator`
  // is the box (or pool member) it went to, and `landing.transport` says which carrier that is.
  const remote = deps.remote !== undefined
    ? deps.remote
    : await remoteJobState(deps.transport || transportFor(ctx.cwd, { ...deps, machine: deps.machine || forwarded.integrator }), integratorRepo, forwarded.integratorJobId);
  if (!remote) return { terminal: false, remote: null };
  if (queue.TERMINAL_STATES.includes(remote.state)) {
    queue.finishJob(ctx.root, id, {
      state: remote.state,
      reason: typeof remote.reason === 'string' ? remote.reason : null,
      forwarded: {
        ...forwarded,
        // The integrator's answer, kept beside where the job went and what it was sent as.
        remoteState: remote.state,
        landedCommit: remote.train || remote.tip || null,
        observedAt: queue.nowIso(),
      },
    });
    return { terminal: true, remote };
  }
  // a HELD integrator state (conflict hold, fence, gate) is INFORMATION, not a
  // landing — without this arm the mirror shows a bare `forwarded` for the whole hold and no
  // notice can ever say why. The reason and the conflicting paths are copied so
  // `land status` renders `HELD (remote: <reason>)` (queue/parts/03-held-cell.js#forwardedCell) and the
  // hold can be released automatically when it clears. The LOCAL job stays non-terminal: only
  // `finishJob` above moves it, and a hold is not a landing. The record also states WHEN this was
  // observed (`observedAt`) and WHICH integrator revision it was observed at (`integratorRev`), so a
  // reader can tell a stale record from a fresh one. It is built by `remoteHoldCarry`
  // (lib/landing/queue-holds.js), so the mirror's OWN job carries the `{base, targetRef}` names.
  if (remote.hold) {
    queue.updateJob(ctx.root, id, {
      forwarded: {
        ...forwarded,
        remoteState: remote.state,
        remoteHold: remoteHoldCarry(remote.hold),
        observedAt: queue.nowIso(),
        integratorRev: revOf(remote),
      },
    });
  }
  return { terminal: false, remote };
}

// is this job one that is followed THROUGH the integrator — forwarded, or parked for replay
// (`forwarding`)? A job that is neither is the caller's own local business, never this module's.
function followsForward(job) {
  if (!job) return false;
  if (job.state === 'forwarded') return Boolean(job.forwarded && job.forwarded.integratorJobId);
  if (job.state === 'forwarding') return Boolean(job.forwardPending);
  return false;
}

// `land wait <jobId>` on the local box: the forwarded (or parked-for-replay) branch, or `null` for
// every other job (the caller's own local path then runs unchanged).
async function waitIfForwarded(opts, ctx, id, timeoutMs, deps = {}) {
  if (!followsForward(queue.readJob(ctx.root, id))) return null;
  return waitForwarded(ctx, id, deps, timeoutMs);
}

// the runner (`land run`) on a mirror refuses BEFORE it claims the lease, so a
// mirror can never move `refs/heads/main` by landing.
//
// G7: when the box has no `landing.boxId` at all the refusal also names the ONE command that
// fixes it — otherwise the box that was MEANT to be the integrator reads as "not the integrator" and
// nobody lands, with nothing in the message saying why or what to do.
function requireIntegrator(cwd) {
  const config = loadTargetLandingConfig(cwd);
  const role = integrator.role(config, cwd);
  if (role.role === 'mirror') {
    const repair = role.boxId ? '' : `; this box has no \`git config landing.boxId\` — if it is meant to be the integrator, run \`land integrator identify --box-id ${role.integrator}\` here`;
    throw landingError('not_integrator', `this box (${role.boxId || 'no landing.boxId'}) is not the integrator for ${config.target} (${role.integrator}); only the integrator runs the landing queue${repair}`, {
      integrator: role.integrator, boxId: role.boxId, target: config.target,
    });
  }
  return role;
}

module.exports = {
  FORMAT,
  POOL_TRANSPORT,
  LOCAL_TRANSPORT,
  transportFor,
  // the ordered carrier list beside `transportFor`, and the pre-dispatch classifier the
  // fallback advances on.
  carriersFor,
  isPreDispatchRefusal,
  sshTransport,
  // the same-host carrier and the CLI-path rule the local probe shares with `importArgv`.
  localTransport,
  integratorCliPath,
  buildPacket,
  importArgv,
  send,
  cmdImport,
  ...require('./forward-caller-session'), // assertCallerSession + resolveCallerIdentity + resolveCallerSession
  maybeForward,
  waitIfForwarded,
  waitForwarded,
  // the mirror half's state→exit-code mapping, exported so the vocabulary test can assert
  // it beside the `bin/land.js` copy it must stay byte-identical to.
  exitCodeForState,
  syncForwardedOnce,
  requireIntegrator,
  originTip,
  // the transient/permanent classifier, the single-job replay, and the sweep `land sync` runs
  // for the jobs no session is waiting on.
  isTransientForwardError,
  replayPendingForward,
  replayAllPendingForwards,
  recordForwarded, // exported so its mutex hold is testable directly.
  // G5: the ONE poll interval (see its definition above), re-exported by
  // lib/landing/rewake-watch.js so both followers share it.
  DEFAULT_POLL_MS,
};
