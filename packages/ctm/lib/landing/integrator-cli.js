'use strict';
// `land integrator identify | status | handover` — the cut-over runbook's own verbs.
//
//   identify --box-id <id>   write LOCAL git config `landing.boxId` for this clone. This is the one
//                            box-local fact the landing policy needs: `.ctm.json#landing.integrator` (committed,
//                            so every box agrees) names the integrator, and each clone learns its own
//                            id here. It is deliberately NOT committed — a box id in the shared config
//                            would be a different value in every clone.
//   status                   this box's role, the configured integrator, this box's id, `main` vs the
//                            origin tracking ref (a read verb: no fetch) and — on a MIRROR that
//                            forwards over the pool link — the flip-time probe line `forward: ok
//                            (<boxId>, op v<n>)` / `forward: REFUSED <code>`.
//   handover [--check] [--outgoing]
//                            the preflight. A box never acts as integrator while its `main`
//                            differs from `origin/main`; with `--outgoing` the outgoing box must also
//                            have an empty queue. `--check` turns a refusal into a NON-ZERO exit
//                            (0 = "this box is ready"), and without it the same facts are printed
//                            as a report.
//
// The runbook itself is prose; this module is only the machine-checkable half.

const { spawnSync } = require('node:child_process');
const { runGitRaw, commonDir } = require('./git');
const { loadLandingConfig, loadTargetLandingConfig } = require('./config');
const state = require('./state');
const queue = require('./queue');
const sync = require('./sync');
const integrator = require('./integrator');
const { LOCAL_TRANSPORT, POOL_TRANSPORT, transportFor, localTransport, integratorCliPath } = require('./forward');

const EXIT = Object.freeze({ ok: 0, refused: 1, usage: 2 });
// The local probe is a same-host child, so it gets the same generous bound the ssh exec does
// (lib/landing/forward.js#EXEC_TIMEOUT_MS): nothing here is a gate, and a hung child must fail the
// read, never hold the status verb.
const LOCAL_PROBE_TIMEOUT_MS = 5 * 60 * 1000;
// The local git-config key `land integrator identify` writes and lib/landing/integrator.js reads.
const BOX_ID_KEY = 'landing.boxId';
const USAGE = 'usage: land integrator identify --box-id <id> | status | handover [--check] [--outgoing] [--json]';

function usageError(message) {
  const error = new Error(message);
  error.code = 'usage';
  return error;
}

/**
 * The COMMITTED landing policy (the integrator is a config commit, so the target tree's copy is
 * the truth). A repository whose target branch does not exist yet (or whose committed `.ctm.json` is
 * unreadable) falls back to the working tree's own config: every verb here must still be able to say
 * which box this is.
 */
function configOf(cwd) {
  try {
    return loadTargetLandingConfig(cwd);
  } catch (error) {
    /* expected: no target branch, or a policy only the working tree has — the fallback below is the
       same loader with the same validation */
    try {
      return loadLandingConfig(cwd);
    } catch (inner) {
      /* HANDLE: no usable config at all (not a repository, or an invalid `.ctm.json`). The verbs
         still run: with no config there is no integrator, so this box is an integrator by the
         earlier rule. */
      return null;
    }
  }
}

// `integrator.role` shells to git for this box's id. A git that cannot be spawned reads as "no id",
// which is exactly the mirror case — reported, never thrown out of a status verb.
function roleOf(config, cwd) {
  try {
    return integrator.role(config, cwd);
  } catch (error) {
    return { role: 'mirror', integrator: integrator.integratorOf(config), boxId: null, configured: true, error: String((error && error.message) || error) };
  }
}

function boxIdOf(cwd) {
  try {
    return integrator.selfBoxId(cwd);
  } catch (error) {
    /* expected: git missing, or a cwd that is not a work tree — "no id", which is the mirror case */
    return null;
  }
}

function identify(cwd, boxId, opts) {
  const id = typeof boxId === 'string' ? boxId.trim() : '';
  if (!id) throw usageError('land integrator identify needs --box-id <id>');
  const res = runGitRaw(cwd, ['config', '--local', BOX_ID_KEY, id]);
  if (res.status !== 0) {
    return { exitCode: EXIT.refused, payload: { contract: 2, ok: false, error: 'git_failed', boxId: id, stderr: String(res.stderr || '').trim() || null } };
  }
  const payload = { contract: 2, ok: true, error: null, boxId: id, key: BOX_ID_KEY };
  emit(opts, payload, `integrator: this box is ${id} (local git config ${BOX_ID_KEY})`);
  return { exitCode: EXIT.ok, payload };
}

// Read-only local git config (`landing.*`) — the same read lib/landing/forward.js#localConfig makes,
// for the two values the forward probe needs: which carrier this clone forwards over, and the
// integrator's checkout the probe must name.
function localConfig(cwd, key) {
  const res = runGitRaw(cwd, ['config', '--get', key]);
  return res.status === 0 && res.stdout.trim() ? res.stdout.trim() : null;
}

// The code a probe failure reports: the TRANSPORT's own `detail.code` (the lane's reason —
// `op_unknown`, `hub_grant_required`, `hub_unreachable`…) when it has one, else the error's own code.
function probeCode(error) {
  const detail = error && typeof error.detail === 'object' && error.detail ? error.detail : null;
  const code = detail && typeof detail.code === 'string' ? detail.code : '';
  if (code) return code;
  return (error && typeof error.code === 'string' && error.code) || 'forward_failed';
}

/**
 * The flip-time PROOF that this MIRROR can reach its integrator's
 * purpose-scoped op. It is `status`'s one
 * network read: `landing.forward {stage:'probe', repo}` writes nothing on the integrator and answers
 * the role it decided from its own committed config, so "the op exists and this box may call it" is
 * one round trip — never a real forward, which needs a real session and branch.
 *
 * Returns `null` when there is nothing to prove: this box is the INTEGRATOR (it runs the op itself,
 * and printing a forward line there would invent a hop), or it forwards over scp/ssh, whose transport
 * has no probe. `deps` are the seams lib/landing/forward.js#transportFor already takes (`via`,
 * `callBridge`, `machine`, `integratorRepo`, `session`), so a test needs no repository and no network;
 * `deps.transport` supplies the carrier itself.
 */
async function probeForward(cwd, role, deps) {
  const via = deps.via || localConfig(cwd, 'landing.transport');
  if (role.role !== 'mirror') return null;
  if (!deps.transport && via !== POOL_TRANSPORT && via !== LOCAL_TRANSPORT) return null;
  // The integrator's own checkout: `landing.integratorRepo` is where THIS clone's member keeps it.
  const repo = deps.integratorRepo || localConfig(cwd, 'landing.integratorRepo');
  // A same-host carrier proves itself by the integrator checkout's OWN status verb — run
  // through the same CLI-path rule `importArgv` uses — never by a pool op (there is no hub in the path).
  if (via === LOCAL_TRANSPORT || (deps.transport && deps.transport.carrier === LOCAL_TRANSPORT)) return localForwardProbe(cwd, repo);
  let transport;
  try {
    transport = transportFor(cwd, { ...deps, via: POOL_TRANSPORT, machine: deps.machine || role.integrator });
  } catch (error) {
    // REPORT: a mirror that forwards over the pool link but is not fully configured is exactly the
    // state this line exists to expose — a refusal is reported, never thrown out of a read verb.
    return { ok: false, code: probeCode(error), message: String((error && error.message) || error).slice(0, 300) };
  }
  try {
    const probe = await transport.probe({ repo });
    return {
      ok: true,
      boxId: probe.boxId === undefined ? null : probe.boxId,
      integrator: probe.integrator === undefined ? null : probe.integrator,
      opVersion: probe.opVersion === undefined ? null : probe.opVersion,
      role: probe.role === undefined ? null : probe.role,
    };
  } catch (error) {
    /* REPORT: the integrator's refusal (or an unreachable lane) is DATA on a status verb — the flip
       needs to read it, and a status verb that throws cannot be run from the runbook. */
    return { ok: false, code: probeCode(error), message: String((error && error.message) || error).slice(0, 300) };
  }
}

// The last JSON object on a stream (a child's stdout may carry progress lines before the payload).
function lastJsonLine(stdout) {
  const lines = String(stdout || '').split('\n').map((line) => line.trim()).filter(Boolean);
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    if (!lines[index].startsWith('{')) continue;
    try {
      return JSON.parse(lines[index]);
    } catch (error) {
      /* expected: a non-JSON progress line on the same channel — keep looking for the payload */
    }
  }
  return null;
}

/**
 * The same-host carrier's probe. The integrator checkout is on THIS machine, so the proof is
 * that checkout's OWN `land integrator status --json`, run through the same CLI-path rule `importArgv`
 * uses — its `role` must be `integrator`, else this box's work could never be landed. A refusal here is
 * data on a read verb (the runbook reads it), never a throw: `{ ok:false, code }` matches the pool case.
 */
function localForwardProbe(cwd, repo) {
  if (!repo) {
    return { ok: false, code: 'integrator_unreachable', message: 'this box forwards on the same host (landing.transport = local) but has no target; set `git config landing.integratorRepo <integrator checkout>`' };
  }
  try {
    localTransport({ repo, cwd }); // the same absolute/exists/self validation a real forward runs
  } catch (error) {
    // REPORT: a wrong `landing.integratorRepo` is exactly the state this line exists to expose.
    return { ok: false, code: probeCode(error), message: String((error && error.message) || error).slice(0, 300) };
  }
  const cli = integratorCliPath(repo);
  const res = spawnSync('node', [cli, 'integrator', 'status', '--json'], { cwd: repo, encoding: 'utf8', timeout: LOCAL_PROBE_TIMEOUT_MS });
  if (res.error) return { ok: false, code: 'integrator_unreachable', message: `running ${cli} on this host failed: ${res.error.message}` };
  const payload = lastJsonLine(res.stdout);
  if (!payload) {
    return { ok: false, code: 'integrator_unreachable', message: `the checkout at ${repo} did not answer with a payload (status ${res.status}): ${String(res.stderr || '').trim().slice(0, 300)}` };
  }
  if (payload.role !== 'integrator') {
    return { ok: false, code: 'not_integrator', message: `${repo} reports role ${JSON.stringify(payload.role)}; a same-host forward needs a checkout that integrates` };
  }
  return { ok: true, local: true, repo, boxId: payload.boxId === undefined ? null : payload.boxId, role: payload.role };
}

// The one line the runbook 
// tells the operator to look for, and its refusal twin.
function forwardLine(probe) {
  if (probe.ok) {
    // The same-host line names the local target, not a pool op version.
    if (probe.local) return `forward: ok (local, ${probe.repo})`;
    const op = Number.isInteger(probe.opVersion) ? `op v${probe.opVersion}` : 'op v?';
    return `forward: ok (${probe.boxId || 'unnamed'}, ${op})`;
  }
  return `forward: REFUSED ${probe.code}`;
}

// One read verb, no fetch — ahead/behind against the LOCAL origin tracking ref, exactly like
// `land status`'s origin line (lib/landing/sync.js#originStatus).
//
// The boxId line says what is TRUE. With no integrator configured this box is an
// integrator (`integrator.role` says so) and calling it a mirror was a lie that hid the real state —
// "nobody is configured to integrate, and by the earlier rule that is every box". With an
// integrator configured and no `landing.boxId` the box really is a mirror, and the ONE command that
// would configure it as one is printed beside it.
//
// That command is `land mirror init --integrator-repo <path>`, NOT
// `land integrator identify --box-id <integrator>`: the latter writes the INTEGRATOR's own id into this
// clone, turning a MIRROR into a SECOND INTEGRATOR (the split brain, and how a runtime checkout
// became a rogue integrator). The repair names the integrator's checkout — this clone's
// own `landing.integratorRepo` when it is set — so the operator has the real path to hand to the verb.
async function status(cwd, opts, deps = {}) {
  const config = configOf(cwd);
  const role = roleOf(config, cwd);
  const boxId = role.boxId || boxIdOf(cwd);
  const origin = sync.originStatus({
    runGit: sync.gitRunner(cwd),
    target: config ? config.target : null,
    config,
    common: commonDir(cwd),
  });
  const repairRepo = localConfig(cwd, 'landing.integratorRepo');
  const repair = role.configured && !boxId ? `land mirror init --integrator-repo ${repairRepo || '<integrator-repo>'}` : null;
  const payload = {
    contract: 2,
    ok: true,
    role: role.role,
    integrator: role.integrator,
    integratorConfigured: role.configured,
    boxId,
    repair,
    ahead: origin.ahead,
    behind: origin.behind,
    target: config ? config.target : null,
  };
  const lines = [`integrator: ${role.role}`];
  if (!role.configured) {
    lines.push('integrator box: (none configured — every box integrates)');
    lines.push(`boxId: ${boxId || '(unset — nothing to be the integrator OF until landing.integrator is committed)'}`);
  } else {
    lines.push(`integrator box: ${role.integrator}`);
    lines.push(`boxId: ${boxId || `(unset — this box is a MIRROR of ${role.integrator})`}`);
  }
  if (repair) lines.push(`repair: run \`${repair}\` here to configure this box as a MIRROR that forwards to ${role.integrator}`);
  lines.push(`main: ${count(origin.ahead)} ahead / ${count(origin.behind)} behind ${config && config.publish ? `${config.publish.remote}/${config.publish.branch}` : 'origin'}`);
  // A MIRROR that forwards over the pool link proves it here — `forward: ok (<boxId>, op
  // v<n>)` or `forward: REFUSED <code>`. The INTEGRATOR prints nothing new (probeForward returns
  // null), so this verb's output on the box that runs the op is unchanged.
  const forwardProbe = await probeForward(cwd, role, deps);
  if (forwardProbe) {
    payload.forward_probe = forwardProbe;
    lines.push(forwardLine(forwardProbe));
  }
  emit(opts, payload, lines.join('\n'));
  return { exitCode: EXIT.ok, payload };
}

function count(value) {
  return Number.isInteger(value) ? String(value) : '?';
}

// The two facts a hand-over needs. `main == origin/main` is the incoming box's precondition
// (a box never integrates while it is behind or ahead of origin); `--outgoing` adds the outgoing
// box's, an empty queue (nothing left to publish).
//
// The third fact is whether this box is the integrator AT ALL. The runbook's failure mode
// is a config commit whose `landing.integrator` reaches a box whose own `landing.boxId` was never set:
// that box is a mirror, so the flip "succeeds" and NOBODY integrates. The check therefore refuses a
// box that is not the integrator — except in `--outgoing` mode, which is the outgoing box judging
// itself, and the whole point of the hand-over is that it is about to stop being the integrator.
function handover(cwd, opts) {
  const config = configOf(cwd);
  const role = roleOf(config, cwd);
  const boxId = role.boxId || boxIdOf(cwd);
  const box = boxId || role.integrator || 'this box';
  const origin = sync.originStatus({
    runGit: sync.gitRunner(cwd),
    target: config ? config.target : null,
    config,
    common: commonDir(cwd),
  });
  // A `null` count is "cannot tell" (no `landing.publish` policy, or no origin tracking ref) and is a
  // refusal, not a pass: a hand-over must never be blessed on an unverifiable `main == origin/main`.
  const originRef = config && config.publish ? `${config.publish.remote}/${config.publish.branch}` : 'origin/main';
  const known = Number.isInteger(origin.ahead) && Number.isInteger(origin.behind);
  const diverged = !known || origin.ahead !== 0 || origin.behind !== 0;
  const outgoing = opts.flags.has('outgoing');
  const notIntegrator = role.configured && role.role !== 'integrator' && !outgoing;
  const pendings = outgoing ? queue.readQueue(state.landingDir(cwd)).order.length : 0;
  const outgoingBlocked = outgoing && pendings > 0;
  const lines = [
    `integrator handover: box ${box} (${role.role})`,
    `main: ${count(origin.ahead)} ahead / ${count(origin.behind)} behind origin`,
  ];
  if (outgoing) lines.push(`queue: ${pendings} job(s) still queued`);
  const refused = notIntegrator || diverged || outgoingBlocked;
  if (!refused) {
    lines.push('ready: main == origin and no pending work; the config commit may flip');
  } else if (notIntegrator) {
    lines.push(`refused: ${box} is NOT the integrator for this repository (that is ${role.integrator}) — flipping the config here would leave nobody integrating; run \`land integrator identify --box-id ${role.integrator}\` on the box meant to integrate`);
  } else if (outgoingBlocked) {
    lines.push(`refused: ${box} still has ${pendings} queued job(s); drain or forward them before the hand-over`);
  } else if (!known) {
    lines.push(`refused: ${box}'s main cannot be compared with ${originRef} (no publish policy or no tracking ref); converge first`);
  } else {
    lines.push(`refused: ${box}'s main is ${count(origin.ahead)} ahead / ${count(origin.behind)} behind ${originRef} — converge before the hand-over`);
  }
  const payload = {
    contract: 2,
    ok: !refused,
    error: refused ? (notIntegrator ? 'not_integrator' : (outgoingBlocked ? 'queue_not_empty' : 'main_diverged')) : null,
    box,
    role: role.role,
    integrator: role.integrator,
    ahead: origin.ahead,
    behind: origin.behind,
    pending: outgoing ? pendings : null,
  };
  emit(opts, payload, lines.join('\n'));
  // `--check` is the preflight: refusing means a NON-ZERO exit. Without it this verb only reports.
  return { exitCode: refused && opts.flags.has('check') ? EXIT.refused : EXIT.ok, payload };
}

function emit(opts, payload, text) {
  if (opts.flags.has('json')) {
    process.stdout.write(`${JSON.stringify(payload)}\n`);
    return;
  }
  for (const line of String(text).split('\n')) process.stdout.write(`[integrator] ${line}\n`);
}

/**
 * `land integrator <verb>`. Reads the caller's already-parsed opts (`{flags: Set, values, positionals}`)
 * — the same shape every other verb in bin/land.js hands its command function. `deps` are the seams
 * `status`'s forward probe takes (a test passes a carrier); production passes none.
 */
async function cmdIntegrator(opts, cwd, deps = {}) {
  const verb = opts.positionals[0];
  if (verb === 'identify') {
    const result = identify(cwd, opts.values['box-id'], opts);
    return result.exitCode;
  }
  if (verb === 'status') return (await status(cwd, opts, deps)).exitCode;
  if (verb === 'handover') return handover(cwd, opts).exitCode;
  throw usageError(USAGE);
}

module.exports = {
  EXIT,
  BOX_ID_KEY,
  USAGE,
  cmdIntegrator,
  identify,
  status,
  handover,
  configOf,
  probeForward,
  forwardLine,
};
