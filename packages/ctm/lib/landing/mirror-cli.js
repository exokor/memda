'use strict';
// `land mirror init --integrator-repo <path> [--box-id <id>] [--json]` turns THIS checkout into a
// same-host FORWARDING MIRROR by writing the three LOCAL git-config keys a local carrier reads.
//
// Why this verb exists. Nothing in the `land` CLI ever CONFIGURED a mirror: the forward code only told
// the operator to hand-set the keys (lib/landing/forward.js#transportFor's local branch,
// lib/landing/integrator-cli.js#localForwardProbe), and the one repair line `land integrator status`
// printed for a mirror lacking its own box id was `land integrator identify --box-id <integrator>` — a
// command that turns a MIRROR into a SECOND INTEGRATOR (the integrator's own id on another clone is
// exactly the split brain).
// This verb is the mirror-side repair: it names the INTEGRATOR's checkout and takes this box's own id
// from the operator (or mints one), never from the integrator's id.
//
// The three keys are LOCAL (never committed): `landing.boxId` is different in every clone, and
// `landing.transport`/`landing.integratorRepo` describe THIS host's carrier to the integrator. A
// same-host mirror carries exactly:
//   landing.boxId           bx-<6 lowercase hex>   this clone's own id (minted when absent)
//   landing.transport       local                  the same-host carrier (forward.js#LOCAL_TRANSPORT)
//   landing.integratorRepo  <absolute path>        the integrator checkout on this host
//
// This module stays CLI-only (it shells to git synchronously through lib/landing/git.js, exactly like
// lib/landing/integrator-cli.js); the CTM server never requires it.

const path = require('node:path');
const crypto = require('node:crypto');
const { runGitRaw, landingError, toplevel, commonDir } = require('./git');
const integrator = require('./integrator');
const { LOCAL_TRANSPORT } = require('./forward');
const integratorCli = require('./integrator-cli');

const EXIT = Object.freeze({ ok: 0, refused: 1, usage: 2 });
const BOX_ID_KEY = 'landing.boxId';
const TRANSPORT_KEY = 'landing.transport';
const INTEGRATOR_REPO_KEY = 'landing.integratorRepo';
const USAGE = 'usage: land mirror init --integrator-repo <path> [--box-id <id>] [--json]';

function usageError(message) {
  const error = new Error(message);
  error.code = 'usage';
  return error;
}

// `bx-` + 6 lowercase hex, crypto-random: the opaque shape `.ctm.json#landing.integrator` commits and
// `landing.boxId` holds. No id-minting helper existed in lib/landing (only rule-breakers.js's `rb-…`),
// so the spelling lives here; `randomBytes` is injectable so a caller can pin the value.
function mintBoxId(randomBytes = crypto.randomBytes) {
  return `bx-${randomBytes(3).toString('hex').toLowerCase()}`;
}

// Read-only LOCAL git config, the same read lib/landing/integrator-cli.js#localConfig makes. Unset is
// `null`, never an empty string — every caller treats "unset" as its own case.
function localConfig(cwd, key) {
  const res = runGitRaw(cwd, ['config', '--get', key]);
  return res.status === 0 && res.stdout.trim() ? res.stdout.trim() : null;
}

// The integrator checkout's canonical, symlink-free toplevel — the SAME realpath a local carrier
// compares against (forward-host-transport.js#localTransport). A path that is not a git repository on
// this host (missing, or not a repo) is a typed refusal, not a git stack trace.
function integratorToplevel(repo) {
  try {
    return toplevel(repo);
  } catch (error) {
    throw landingError('integrator_unreachable', `integrator repo ${JSON.stringify(repo)} is not a git repository on this host: ${(error && error.message) || error}`, { detail: { repo, reason: 'not_a_repo' } });
  }
}

// Write ONE local git-config key, or a typed refusal. `--local` is load-bearing: the box id must never
// ride into the committed `.ctm.json`, and a same-host carrier is chosen by LOCAL config alone.
function writeKey(cwd, key, value) {
  const res = runGitRaw(cwd, ['config', '--local', key, value]);
  if (res.status !== 0) {
    throw landingError('git_failed', `git config --local ${key} failed in ${cwd}: ${String(res.stderr || '').trim()}`, { key, value });
  }
}

/**
 * The verb body. Writes nothing until every refusal has been checked, then writes the three
 * keys and proves the hop with the SAME probe `land integrator status` runs.
 *
 * `opts` is bin/land.js's parsed shape (`{flags: Set, values, positionals}`).
 */
async function init(cwd, opts) {
  const requestedRepo = opts.values['integrator-repo'];
  if (typeof requestedRepo !== 'string' || !requestedRepo.trim()) throw usageError(USAGE);
  const repoArg = requestedRepo.trim();

  // (1): THIS checkout must not be the integrator. `integrator.role` is the ONE role reader every
  // verb shares; with no integrator configured it says `integrator`, and with this box's
  // id equal to the committed one it says `integrator` too — either way there is nothing to forward.
  const config = integratorCli.configOf(cwd);
  const role = integrator.role(config, cwd);
  if (role.role === 'integrator') {
    throw landingError('mirror_init_integrator', `this checkout is the integrator (integrator.js role 'integrator'), so it cannot be made a mirror`, { role: role.role, boxId: role.boxId });
  }

  // (2): the target must be a git repository on this host, and must not BE this checkout — by
  // realpath OR by git common dir, so a linked worktree of this repository is refused too. A clone
  // forwarding to its own tree could only ever land locally (the split brain the local carrier refuses).
  const repo = integratorToplevel(path.resolve(cwd, repoArg));
  if (repo === toplevel(cwd) || commonDir(repo) === commonDir(cwd)) {
    throw landingError('mirror_init_self', `integrator repo ${JSON.stringify(repo)} is this checkout's own repository; a mirror forwards to a DIFFERENT checkout`, { repo });
  }

  // (3): the box id is the operator's, else this clone's existing one, else a minted `bx-<6 hex>`.
  // It may never equal the INTEGRATOR repo's own `landing.boxId` — that would make two boxes claim the
  // one integrator, which is the very state this verb exists to avoid.
  const explicit = typeof opts.values['box-id'] === 'string' ? opts.values['box-id'].trim() : '';
  const integratorBoxId = localConfig(repo, BOX_ID_KEY);
  const existingBoxId = localConfig(cwd, BOX_ID_KEY);
  const boxId = explicit || existingBoxId || mintBoxId();
  if (integratorBoxId && boxId === integratorBoxId) {
    throw landingError('mirror_init_box_id_conflict', `box id ${JSON.stringify(boxId)} is the integrator repo's own ${BOX_ID_KEY}; a mirror needs its OWN id`, { boxId, integratorRepo: repo });
  }

  // (4): idempotent no-op — all three keys already hold the requested values. An existing
  // `landing.boxId` that is not the integrator's is KEPT, never re-minted.
  const existingTransport = localConfig(cwd, TRANSPORT_KEY);
  const existingRepo = localConfig(cwd, INTEGRATOR_REPO_KEY);
  const already = existingTransport === LOCAL_TRANSPORT && existingRepo === repo && existingBoxId === boxId;

  if (!already) {
    writeKey(cwd, TRANSPORT_KEY, LOCAL_TRANSPORT);
    writeKey(cwd, INTEGRATOR_REPO_KEY, repo);
    writeKey(cwd, BOX_ID_KEY, boxId);
  }

  // Prove the hop exactly as `land integrator status` does — the same `probeForward` / the same
  // `forward: …` line — so a mirror that cannot reach its integrator learns it HERE, at configuration.
  const probe = await integratorCli.probeForward(cwd, { role: 'mirror', integrator: role.integrator }, {});
  const lines = [
    `repo: ${repo}`,
    `boxId: ${boxId}${explicit ? '' : (existingBoxId ? ' (kept)' : ' (minted)')}`,
    `transport: ${LOCAL_TRANSPORT}`,
    `integratorRepo: ${repo}`,
  ];
  if (already) lines.push('already configured: the three local keys already hold these values (left untouched)');

  if (!probe || !probe.ok) {
    const code = probe ? probe.code : 'not_mirror';
    const message = probe ? probe.message : 'this checkout did not read back as a mirror';
    lines.push(`forward: REFUSED ${code}`);
    lines.push(already ? 'the keys were already configured' : 'the keys were written; fix the refusal above and re-run `land mirror init --integrator-repo <path>`');
    lines.push(message);
    const payload = {
      contract: 2, ok: false, error: 'forward_refused', code, message,
      boxId, transport: LOCAL_TRANSPORT, integratorRepo: repo,
      written: !already, alreadyConfigured: already, forward_probe: probe,
    };
    emit(opts, payload, lines.join('\n'));
    return { exitCode: EXIT.refused, payload };
  }

  lines.push(integratorCli.forwardLine(probe));
  const payload = {
    contract: 2, ok: true, error: null,
    boxId, transport: LOCAL_TRANSPORT, integratorRepo: repo,
    written: !already, alreadyConfigured: already, forward_probe: probe,
  };
  emit(opts, payload, lines.join('\n'));
  return { exitCode: EXIT.ok, payload };
}

function emit(opts, payload, text) {
  if (opts.flags.has('json')) {
    process.stdout.write(`${JSON.stringify(payload)}\n`);
    return;
  }
  for (const line of String(text).split('\n')) process.stdout.write(`[mirror] ${line}\n`);
}

/**
 * `land mirror <verb>`. Only `init` exists; the caller's already-parsed opts are the same shape every
 * bin/land.js verb hands its command function.
 */
async function cmdMirror(opts, cwd) {
  const verb = opts.positionals[0];
  if (verb === 'init') return (await init(cwd, opts)).exitCode;
  throw usageError(USAGE);
}

module.exports = {
  EXIT,
  BOX_ID_KEY,
  TRANSPORT_KEY,
  INTEGRATOR_REPO_KEY,
  USAGE,
  mintBoxId,
  init,
  cmdMirror,
};
