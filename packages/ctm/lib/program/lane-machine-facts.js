'use strict';

// Remote-lane placement: the ONE builder of a
// machine's placement facts.
//
// Before this module the local candidate was built by
// `lib/api/programs/parts/02-handle-post.js#localLaneMachine`, which needs the program API's own
// state (`S.LANE_HARNESS_IDS`, `S._deps`) and therefore cannot be reached from a peer handler.
// This module makes the box answer `program.lane_probe` with EXACTLY the shape `lib/program/placement.js` scores,
// so that shape has one home: `laneMachineFacts()`. `localLaneMachine` (the local candidate) and the
// probe handler both call it — the "one fact builder" require-graph identity.
//
// The output is the local machine's facts TODAY (id `''`, `healthy: true`, `harnesses`, `repos`,
// `sample`) plus the four facts a remote placement needs:
//
//   testSlots  {capacity, free} | null   the host's test-slot census (fallback: see below)
//   plugins    {configHash}     | null   lib/plugin-parity/report.js#collectLocalPluginReport()
//   landing    {role, transport, integratorMachine}   for the resolved repo — `{role: 'none'}` when
//                                       the repo is unknown or its landing config cannot be read
//   probedAt   epoch ms                  the box's own clock (`probedAt`)
//
// Repo resolution: with `repoRemoteKey` (the home's `normalizeGitRemote(origin)`) the checkout is
// found among THIS box's project rows by `matchBoxProject` ("the same attachGitRemoteKeys
// data"), rows supplied through `deps.listProjects`. Without it, `repoRoot` is stat'd as before.
//
// TEST-SLOT CENSUS — the sanctioned fallback (see below). The broker's read-only census belongs
// in `tools/test-slot-broker/init/02.js` (the part that owns the constructor and the scan), but a
// module-level export cannot be added there: the broker's PUBLIC surface is the single
// `S.__module.exports = {...}` map in `tools/test-slot-broker/init/03.js:84`, and the entry
// (`tools/test-slot-broker.js`) is a generated loader that "keeps no statements" — so exposing a
// `slotUsage()` needs a file this change does not own (reported, not changed).
// Requiring the broker from the CTM request path would also drag ~1,900 lines of dev tooling into the
// server's module graph for one directory read. So the SAME formula + directory walk is implemented
// here, naming the broker lines it mirrors:
//   * capacity  — the constructor default `Math.max(2, os.availableParallelism() - 2)`
//                 (`tools/test-slot-broker/init/02.js:55`), clamped to `MAX_PORT_SLOTS = 15` exactly
//                 as the constructor clamps it (`:118-120`, `MAX_PORT_SLOTS` at `init/03.js:12`).
//   * the walk  — `_scanForSlot` (`tools/test-slot-broker/init/02.js:613`) walks the numbered slot
//                 directories `0..capacity-1` of the ONE broker directory; `_readOwner` (`:312`)
//                 answers null ONLY for ENOENT (its own header: "absent and unreadable are NOT the
//                 same fact"), so a slot is HELD exactly when its `owner.json` exists.
//   * the dir   — `path.join(CTM_TEST_HOST_TMPDIR || os.tmpdir(), 'ctm-memda-test-slots')`, the
//                 constructor default (`tools/test-slot-broker/init/02.js:50`).
// It NEVER claims or reaps a slot, and a directory it cannot read answers `null` ("unknown slots"),
// never 0 free ("saturated") — an unread fact is never read as a bad one.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { HARNESSES } = require('./staffing');
const { localMachineIdentity } = require('./local-machine-identity');
const { matchBoxProject } = require('../remote-machine-proxy');

// The coding-agent probe keys (lib/coding-agent-auth.js#AGENTS). Mirrors
// lib/api/programs/init/01.js#LANE_PROBE_AGENTS; kept local so this leaf does not require the program
// API (which requires it back).
const PROBE_AGENTS = Object.freeze({ 'claude-code': 'claude-code', 'codex-cli': 'codex' });

// tools/test-slot-broker/init/02.js:9 — the port-block ceiling the constructor clamps capacity to.
const MAX_PORT_SLOTS = 15;

/**
 * Is `repoRoot` a local git checkout? The hub can host a lane only
 * in a repo it actually has; the box-relay leg is where `matchBoxProject` matches a HUB
 * project to a BOX checkout. Cheap and true — two stat calls, no git subprocess.
 *
 * ASYNC on purpose: this runs on the request path of a live CTM, so it uses `fs.promises` rather than
 * a blocking `existsSync` (bin/main-thread-lint.js). A worktree's `.git` is a FILE, not a directory —
 * both are accepted.
 */
async function isLocalRepo(repoRoot) {
  const root = String(repoRoot || '').trim();
  if (!root) return false;
  try {
    const [rootStat, gitStat] = await Promise.all([
      fs.promises.stat(root),
      fs.promises.stat(path.join(root, '.git')),
    ]);
    return rootStat.isDirectory() && (gitStat.isDirectory() || gitStat.isFile());
  } catch {
    /* expected: an unreadable/permission-denied path is not a repo this machine can host a lane in */
    return false;
  }
}

/**
 * This host's test-slot census — the read-only `{capacity, free}` of the ONE broker directory.
 *
 * Held ⟺ the slot directory's `owner.json` exists: `readOwnerStamp` (`tools/test-slot-broker/init/02.js:82`)
 * answers null ONLY for ENOENT, so a torn/unreadable stamp counts as HELD here exactly as it does
 * there (`_readOwner`, `:371`). A directory that cannot be listed at all answers `null`.
 *
 * @param {{testSlotDir?:string, env?:object}} [deps]
 * @returns {Promise<{capacity:number, free:number}|null>}
 */
async function testSlotUsage(deps = {}) {
  const env = deps && deps.env ? deps.env : process.env;
  const dir = deps && typeof deps.testSlotDir === 'string' && deps.testSlotDir
    ? deps.testSlotDir
    : path.join(env.CTM_TEST_HOST_TMPDIR || os.tmpdir(), 'ctm-memda-test-slots');
  const requested = Number(deps && deps.testSlotCapacity);
  const capacity = Number.isSafeInteger(requested) && requested > 0
    ? Math.min(requested, MAX_PORT_SLOTS)
    : Math.min(Math.max(2, os.availableParallelism() - 2), MAX_PORT_SLOTS);
  let entries;
  try {
    entries = await fs.promises.readdir(dir);
  } catch (error) {
    if (error && error.code === 'ENOENT') return { capacity, free: capacity }; // no broker dir yet: every slot is free
    return null; // unreadable: unknown slots, never "saturated"
  }
  let held = 0;
  for (const entry of entries) {
    if (!/^\d+$/.test(entry)) continue;
    const n = Number(entry);
    if (!Number.isInteger(n) || n < 0 || n >= capacity) continue;
    if (await _slotHeld(path.join(dir, entry, 'owner.json'))) held += 1;
  }
  return { capacity, free: Math.max(0, capacity - held) };
}

/** A slot is held unless its stamp is provably ABSENT: ENOENT is free, every other answer is held. */
async function _slotHeld(ownerFile) {
  try {
    await fs.promises.stat(ownerFile);
    return true;
  } catch (error) {
    return !(error && error.code === 'ENOENT');
  }
}

/**
 * The three landing readers, resolved ONCE per call. The default is `lib/program/hold-propagate.js`,
 * the module that already owns "this box's landing role + its two box-local git-config keys" — the
 * role from the ONE async `land integrator status --json` child (`forward-op.readRepoRole`, whose own
 * CLI path calls `lib/landing/integrator.js#role`), and `landing.transport` /
 * `landing.integratorMachine` through its async git runner, exactly the keys
 * `lib/landing/forward.js:138-158` reads for a job forward.
 *
 * It is reused rather than re-derived on purpose: `lib/landing/git.js` and `lib/landing/config.js` are
 * `cliOnlyModules` in `bin/main-thread-lint.js` (their sync git must never run on CTM's event loop —
 * hold-propagate's own header records that rule), so a leaf module on the request path cannot require
 * them. Each reader is injectable for a unit test (`deps.readRepoRole` / `deps.transportNameOf` /
 * `deps.integratorMachineOf`), and `deps.landingDeps` is passed straight through to whichever default
 * is used.
 */
function _landingReaders(deps) {
  const holders = require('./hold-propagate');
  return {
    readRole: typeof deps.readRepoRole === 'function' ? deps.readRepoRole : holders.readRole,
    transportNameOf: typeof deps.transportNameOf === 'function' ? deps.transportNameOf : holders.transportNameOf,
    integratorMachineOf: typeof deps.integratorMachineOf === 'function' ? deps.integratorMachineOf : holders.integratorMachineOf,
    inner: deps.landingDeps && typeof deps.landingDeps === 'object' ? deps.landingDeps : {},
  };
}

/** One reader, guarded: a throw is `null` ("cannot say"), never a failed probe. */
async function _landingRead(fn, repo, inner) {
  try {
    const value = await fn(repo, inner);
    return value === undefined ? null : value;
  } catch {
    return null; // expected: an unreadable role/config is "cannot land", never a thrown probe
  }
}

/**
 * The `landing` block for the RESOLVED repo: this clone's landing role plus its two box-local
 * git-config keys. Every read is guarded: a repo that is not a git checkout, an unreadable config, or a
 * `repo_not_trusted` refusal all answer `{role: 'none'}` — the candidate is then filtered
 * `landing_unconfigured` by placement (remote machines only), never mis-reported as able to land.
 *
 * @param {string} repoRoot an absolute box-local checkout
 * @param {object} deps optional seams — see `_landingReaders`
 * @returns {Promise<{role:string, transport:string, integratorMachine:string}>}
 */
async function landingFacts(repoRoot, deps = {}) {
  const root = String(repoRoot || '').trim();
  if (!root) return { role: 'none', transport: '', integratorMachine: '' };
  const readers = _landingReaders(deps);
  const [roleAnswer, transport, integratorMachine] = await Promise.all([
    _landingRead(readers.readRole, root, readers.inner),
    _landingRead(readers.transportNameOf, root, readers.inner),
    _landingRead(readers.integratorMachineOf, root, readers.inner),
  ]);
  const role = roleAnswer && typeof roleAnswer.role === 'string' && roleAnswer.role ? roleAnswer.role : 'none';
  return {
    role,
    transport: typeof transport === 'string' ? transport : '',
    integratorMachine: typeof integratorMachine === 'string' ? integratorMachine : '',
  };
}

/** This box's plugin config hash, or null when the report cannot be built. */
async function pluginConfigHash(deps = {}) {
  try {
    const collect = typeof deps.collectLocalPluginReport === 'function'
      ? deps.collectLocalPluginReport
      : require('../plugin-parity/report').collectLocalPluginReport;
    const report = await collect();
    const hash = report && report.plugins ? report.plugins.configHash : null;
    return typeof hash === 'string' && hash ? hash : null;
  } catch {
    return null; // expected: an unbuildable report is "unknown hash", never a failed probe
  }
}

/** The box's project rows (`{path, gitRemoteKey}`), or [] when no reader is wired. */
async function listProjects(deps = {}) {
  try {
    if (typeof deps.listProjects === 'function') {
      const rows = await deps.listProjects();
      return Array.isArray(rows) ? rows : [];
    }
    if (Array.isArray(deps.listProjects)) return deps.listProjects;
    return [];
  } catch {
    return []; // expected: a row source that throws is "no rows", never a failed probe
  }
}

/** The box-local checkout for the home's `repoRemoteKey`, or '' when this box does not hold it. */
async function resolveRepoFor(repoRemoteKey, deps = {}) {
  const key = String(repoRemoteKey || '').trim();
  if (!key) return '';
  const match = matchBoxProject(key, await listProjects(deps));
  return match && match.path ? String(match.path) : '';
}

/**
 * The facts for ONE machine, built per call (the repo depends on the request, the sample is live).
 *
 * - `id: ''` — the LOCAL machine is the hub. A caller that reports these facts for
 *   ANOTHER machine stamps its own id over this field (lib/program/peer-handlers-lane.js).
 * - `healthy: true` — this process is answering, and CTM has no separate liveness read for its own host.
 *   Recorded as true rather than guessed from a missing field.
 * - installed/authed — lib/coding-agent-auth.js's existing probe (the SAME one the login surfaces
 *   read). A probe that cannot answer (non-primary instance, CLI probe error) yields `true` for both,
 *   i.e. "not proven bad": the probe's own failure is not evidence the CLI is missing, and the launch
 *   path is the authority that will refuse a CLI that cannot start.
 * - `sample` — `deps.hostSample()`, i.e. `S._hostStats.latest()` in production; null when no sampler
 *   is wired, in which case placement scores the machine on the ratios it can answer.
 *
 * `deps.probeAll` / `deps.hostSample` / `deps.instanceIdentityAccess` / `deps.machineSelfStore` /
 * `deps.hostname` exist so a unit test can build facts WITHOUT spawning `claude`/`codex` (the real
 * probe shells out). Production passes `lib/api/programs`' own `_deps` and gets the real readers.
 *
 * `deps.localOnly`: the HOME's own row, built for the local candidate of a placement. The
 * two REMOTE-only blocks — `plugins` and `landing` — are only ever compared for a probed candidate
 * (Filters `landing_unconfigured`/`plugins_differ` are `machine.remote === true` gates), so reading
 * them for the hub would spend a plugin report build and three landing git reads for facts no filter
 * reads. `localOnly` skips both (`plugins: null`, `landing: {role:'none',...}`) and keeps `testSlots`,
 * which the local overload predicate (`isOverloaded`) DOES read.
 *
 * @param {{repoRoot?:string, repoRemoteKey?:string, deps?:object}} [input]
 * @returns {Promise<object>} the placement machine row
 */
async function laneMachineFacts(input = {}) {
  const repoRoot = String(input.repoRoot || '').trim();
  const repoRemoteKey = String(input.repoRemoteKey || '').trim();
  const deps = input.deps && typeof input.deps === 'object' ? input.deps : {};
  const localOnly = deps.localOnly === true;

  const probeAll = typeof deps.probeAll === 'function'
    ? deps.probeAll
    : (require('../coding-agent-auth').probeAll);
  let probes = null;
  try {
    probes = await probeAll({});
  } catch (error) {
    // REPORT: a probe failure is "unknown", never "missing" — the machine stays feasible for both
    // harnesses and the launch path is left to refuse a CLI that truly cannot start.
    console.warn('[programs] coding-agent probe failed:', (error && error.message) || error);
    probes = null;
  }
  const harnesses = {};
  for (const harness of HARNESSES) {
    const status = probes ? probes[PROBE_AGENTS[harness]] : null;
    const installed = status ? String(status.reason || '') !== 'cli_missing' : true;
    // signedIn null = the probe could not answer (probe_unavailable off-primary, probe_error): unknown, not signed out.
    harnesses[harness] = { installed, authed: installed && (status ? status.signedIn !== false : true) };
  }

  let sample = null;
  if (typeof deps.hostSample === 'function') {
    try {
      sample = deps.hostSample() || null;
    } catch (error) {
      // REPORT: a sampler that throws costs this placement its scores (null sample), never the lane.
      console.warn('[programs] host sample read failed:', (error && error.message) || error);
      sample = null;
    }
  }

  const resolvedRepo = repoRemoteKey ? await resolveRepoFor(repoRemoteKey, deps) : '';
  const repos = repoRemoteKey
    ? (resolvedRepo ? [resolvedRepo] : [])
    : ((await isLocalRepo(repoRoot)) ? [String(repoRoot)] : []);

  return {
    id: '', ...localMachineIdentity(deps),
    healthy: true,
    harnesses,
    repos,
    sample,
    testSlots: await testSlotUsage(deps),
    // `plugins` and `landing` are REMOTE-only comparisons — a localOnly row skips both reads.
    plugins: localOnly ? null : await _pluginsBlock(deps),
    landing: localOnly ? { role: 'none', transport: '', integratorMachine: '' } : await landingFacts(repos[0] || repoRoot, deps),
    probedAt: Date.now(),
  };
}

/** `{configHash}` when the report built, else null (placement treats a null block as "unknown"). */
async function _pluginsBlock(deps) {
  const configHash = await pluginConfigHash(deps);
  return configHash ? { configHash } : null;
}

module.exports = {
  laneMachineFacts,
  isLocalRepo,
  testSlotUsage,
  landingFacts,
  resolveRepoFor,
  MAX_PORT_SLOTS,
};
