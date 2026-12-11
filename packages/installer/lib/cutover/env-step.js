'use strict';

// The cut-over switch's env step helpers (lib/cutover/switch.js envStep / keepCheckoutEnvStep): the legacy
// checkout .env -> new checkout .env transform, by key NAMES only (never a value). Pure functions, moved
// out of switch.js unchanged so the driver stays under the installer's file cap.
//
// This module also holds the switch's PREDICTABLE refusal
// predicates, the refusal-class registry
// (PREDICTABLE_REFUSALS / REFUSAL_PREDICATES, enforced by tests/cutover-refusal-classes.test.js), the
// `gitconfig` step, the read-only "predicted" fact probes, and the agent-config snapshot/restore the
// start and rollback steps use. They live here, not in switch.js, for the same reason as the .env
// helpers: the driver is at the installer's 1,500-line cap.

const nodePath = require('node:path');
const nodeFs = require('node:fs');
const { CURRENT, LEGACY } = require('../brand');
// The old tools-checkout CTM directory name is private data (lib/legacy-names.js); a checkout laid out
// the old way is probed through it, never through a literal.
const { TOOLS_LAYOUT } = require('../legacy-names');
const { transformers } = require('../migrate/files');
const { createMaps } = require('../migrate/maps');
const { InstallError } = require('../layout');
// The portable chmod lives in the platform seam (packages/shared/platform/secure-fs.js), so the
// exact-mode restores below reach it through here instead of a raw `chmodSync`.
const { chmodPortable } = require('../../../shared/platform/secure-fs.js');
const serviceUnit = require('../service-unit');
const { cutoverDir } = require('./journal-store');
const { SIBLING_SUFFIX, rollbackStamp, keepFileBeside } = require('./rollback-keep');
// The pool-completion step. Required at load (this module requires pool-step LAZILY back only), so
// the successor-module refusal, the identity proof and the post-start peer report stay out of switch.js.
const poolStep = require('./pool-step');

// A `.env` assignment, the same shape files.js's dotenv transformer claims (key + separator + value).
const DOTENV_ASSIGNMENT = /^([^\S\r\n]*)(export[^\S\r\n]+)?([A-Za-z_][A-Za-z0-9_.]*)([^\S\r\n]*=[^\S\r\n]*)([\s\S]*)$/;

function assignmentKey(line) {
  const match = DOTENV_ASSIGNMENT.exec(line);
  return match ? { key: match[3], rawValue: match[5] } : null;
}

// Keys only a FRESH install's first-.env writer adds, marking a home that never booted (repo trust's
// first-run seed, CTM_REPO_TRUST_FIRST_RUN, written by tools/setup.js runIfNeeded). The switch ADOPTS an existing home, so the new checkout .env must never carry one: it is
// dropped from the carried legacy .env and stripped from a fresh checkout .env the switch keeps.
const FRESH_INSTALL_ONLY_KEYS = Object.freeze(['CTM_REPO_TRUST_FIRST_RUN']);

// dropEnvKeys(text, keySet) -> { text, dropped }: the .env text without the assignments whose key is
// in keySet (each with its line ending), and the dropped KEY NAMES in file order. Values never leave.
function dropEnvKeys(text, keySet) {
  const kept = [];
  const dropped = [];
  const parts = String(text).split(/(\r\n|\n|\r)/);
  for (let i = 0; i < parts.length; i += 2) {
    const parsed = assignmentKey(parts[i]);
    if (parsed && keySet.has(parsed.key)) {
      dropped.push(parsed.key); // dropped whatever it named; the following EOL index goes with it
      continue;
    }
    kept.push(parts[i]);
    if (i + 1 < parts.length) kept.push(parts[i + 1]);
  }
  return { text: kept.join(''), dropped };
}

function envKeysOf(text) {
  return text.split(/\r\n|\n|\r/).map(assignmentKey).filter(Boolean).map((entry) => entry.key);
}

/**
 * Plan the `.env` transform. The data-dir pins (brand.dataDirEnvKeys, both spellings) are ALWAYS
 * dropped, never refused: the target layout is always the
 * default, and the migrator resolves the SOURCE brain from the legacy checkout .env it is handed via
 * `--legacy-source`, so a legacy machine whose pin names a non-default path (e.g.
 * `MEMDA_DATA_DIR=<home>/.memda/live-data`) must migrate, not refuse. The dropped KEY NAMES are
 * returned for reporting; values are never returned, logged or compared. A fresh-install marker
 * (FRESH_INSTALL_ONLY_KEYS) is dropped the same way.
 */
function planEnv({ legacyText, maps, brand = { legacy: LEGACY, current: CURRENT } }) {
  const dropKeys = new Set([
    ...(brand.legacy.dataDirEnvKeys || []), ...(brand.current.dataDirEnvKeys || []), ...FRESH_INSTALL_ONLY_KEYS,
  ]);
  const { text: keptText, dropped } = dropEnvKeys(legacyText, dropKeys);
  const transformed = transformers.dotenv(keptText, maps);
  const text = typeof transformed === 'string' ? transformed : transformed.text;
  return { ok: true, text, keys: envKeysOf(text), dropped };
}

// ---- predictable-refusal predicates + the refusal-class registry --------------------------
//
// Every predictable refusal is a predicate that returns its message (or null) AND
// pushes it onto ctx.result.refusals, so preflight can list EVERY predictable refusal in one pass
// and the owning step can re-evaluate its own just before the effect. "Pure" means deterministic and
// read-only: the only writes are the refusal sink and (for gitconfig) the git config the step owns.

// The registry the gate reads: predicate function name -> refusal-class id. Every `refusals.push(`
// in switch.js must sit inside one of these predicates, or carry a `// refusal-class: runtime <reason>`
// comment on the line above (tests/cutover-refusal-classes.test.js enforces it).
const REFUSAL_PREDICATES = Object.freeze({
  refusalCheckoutDir: 'checkout_dir',
  refusalLegacySource: 'legacy_source',
  refusalCheckoutGit: 'checkout_git',
  refusalCheckoutClean: 'checkout_clean',
  refusalStageNotSealed: 'stage_not_sealed',
  refusalMigratorPlan: 'migrator_plan',
  refusalTargetEnv: 'target_env',
  refusalLandingBoxId: 'landing_box_id',
  refusalDeleteRolledBack: 'delete_rolled_back',
  // A mirror's stale pool integrator id, and an unproven integrator checkout path. Both are
  // evaluated in preflight (dry and real) so the dry run lists them too.
  refusalIntegratorMachineStale: 'integrator_machine_stale',
  refusalIntegratorRepoUnproven: 'integrator_repo_unproven',
  // The target checkout has no successor re-key module (or one missing a required export), so a
  // peer could never re-key this box after the switch re-mints its identity. Preflight, dry and real.
  refusalSuccessorModuleMissing: 'successor_module_missing',
});
// The ids, in the order they are listed. Forecast: a predicate the gate cannot place is a
// test failure, not a silent omission.
const PREDICTABLE_REFUSALS = Object.freeze([
  'checkout_dir', 'legacy_source', 'checkout_git', 'checkout_clean',
  'stage_not_sealed', 'migrator_plan', 'target_env', 'landing_box_id', 'delete_rolled_back',
  'integrator_machine_stale', 'integrator_repo_unproven', 'successor_module_missing',
]);
// The landing box-id key: the local git-config key `land integrator identify` writes and
// lib/landing/integrator.js reads (packages/ctm/lib/landing/integrator-cli.js:33, BOX_ID_KEY). Spelled
// here rather than required from the CTM package, which would pull the landing CLI into the installer.
const LANDING_BOX_ID_KEY = 'landing.boxId';
// The other per-clone `landing.*` local keys the switch carries (or, for integratorRemote, refuses
// to carry). Spelled here for the same installer/CTM-decoupling reason as LANDING_BOX_ID_KEY.
const LANDING_TRANSPORT_KEY = 'landing.transport';
const LANDING_INTEGRATOR_MACHINE_KEY = 'landing.integratorMachine';
const LANDING_INTEGRATOR_REPO_KEY = 'landing.integratorRepo';
const LANDING_INTEGRATOR_REMOTE_KEY = 'landing.integratorRemote';
// The keys carried verbatim: both name the MACHINE, not the tree, so they move with the box.
const LANDING_CARRIED_KEYS = Object.freeze([LANDING_BOX_ID_KEY, LANDING_TRANSPORT_KEY]);
// `landing.transport`'s only known value: the CTM pool link. Anything else is the scp/ssh default.
const POOL_TRANSPORT = 'pool';

function statDir(fs, dir) {
  try {
    return fs.statSync(dir);
  } catch {
    return null; // expected: an absent dir is reported by the caller
  }
}

function refusalCheckoutDir(ctx) {
  const stat = statDir(ctx.fs, ctx.checkout);
  if (stat && stat.isDirectory()) return null;
  const message = `--checkout is not a directory: ${ctx.checkout}`;
  ctx.result.refusals.push(message);
  return message;
}

function refusalLegacySource(ctx) {
  if (!ctx.legacySource) {
    const message = '--legacy-source is required: the legacy checkout the cutover retires';
    ctx.result.refusals.push(message);
    return message;
  }
  const stat = statDir(ctx.fs, ctx.legacySource);
  if (stat && stat.isDirectory()) return null;
  const message = `--legacy-source is not a directory: ${ctx.legacySource}`;
  ctx.result.refusals.push(message);
  return message;
}

function refusalCheckoutGit(ctx, { status } = {}) {
  // `null` = the caller skipped the git read (the checkout dir check already refused): no second refusal.
  if (status === null) return null;
  const res = status === undefined ? ctx.run('git', ['-C', ctx.checkout, 'status', '--porcelain']) : status;
  if (res && res.status === 0) return null;
  const message = `--checkout is not a git checkout: ${ctx.checkout}`;
  ctx.result.refusals.push(message);
  return message;
}

function refusalCheckoutClean(ctx, { status } = {}) {
  // Only the DIRTY case is this predicate's: a status that failed is refusalCheckoutGit's.
  if (!status || status.status !== 0) return null;
  if (String(status.stdout || '').trim() === '') return null;
  const message = `--checkout has uncommitted changes; commit or stash them before the cutover: ${ctx.checkout}`;
  ctx.result.refusals.push(message);
  return message;
}

// A `--stage <dir>` whose sync state is not sealed. Evaluated by preflight (both modes)
// and again by the migrate step, so a dry run reports it exactly as a real run refuses it.
function refusalStageNotSealed(ctx, { stageDir = ctx.stage } = {}) {
  if (!stageDir) return null;
  const seal = ctx.sealStatus(stageDir);
  if (seal && seal.ok) return null;
  const message = `stage_not_sealed: ${(seal && seal.reason) || 'the stage seal could not be read'}`;
  ctx.result.refusals.push(message);
  return message;
}

// The migrator's own refusals, verbatim. The
// migrate step is the only owner; it runs in a dry run (as a plan) and a real run (as an apply), so a
// dry run surfaces plan refusals through this predicate.
function refusalMigratorPlan(ctx, res, { verb = 'plan' } = {}) {
  const refusals = (res && res.refusals) || [`migrator ${verb} failed`];
  for (const line of refusals) ctx.result.refusals.push(line);
  return refusals;
}

// A target .env that exists and differs, with no
// --backup-env. `existing === null` means "no target file"; equal text means "already current".
function refusalTargetEnv(ctx, { targetEnv, existing, planned }) {
  if (existing === null || existing === undefined) return null;
  if (!planned || existing === planned.text) return null;
  if (ctx.backupEnv) return null;
  const message = `${targetEnv} already exists and differs; pass the explicit --backup-env flag to back it up and replace it`;
  ctx.result.refusals.push(message);
  return message;
}

// The target checkout already carries a DIFFERENT landing.boxId. Refused in preflight, dry and
// real, before the gitconfig step would overwrite it.
function refusalLandingBoxId(ctx, { legacyBoxId, targetBoxId }) {
  if (!legacyBoxId || !targetBoxId || legacyBoxId === targetBoxId) return null;
  const message = `--checkout has landing.boxId ${targetBoxId} but --legacy-source has ${legacyBoxId}; unset one, then run the switch again`;
  ctx.result.refusals.push(message);
  return message;
}

// `--delete-rolled-back <path>` naming a folder this HOME's journals never recorded. Predictable in
// a rollback dry run.
function refusalDeleteRolledBack(ctx, { known }) {
  const requested = nodePath.resolve(String(ctx.deleteRolledBack));
  const paths = Array.isArray(known) ? known : [];
  const match = paths.find((path) => nodePath.resolve(String(path)) === requested);
  if (match) return null;
  const message = `refusing to delete ${ctx.deleteRolledBack}: it is not a set-aside folder this HOME's journals record${paths.length ? ` (recorded: ${paths.join(', ')})` : ' (no rollback has recorded one)'}; nothing was deleted`;
  ctx.result.refusals.push(message);
  ctx.result.deleteRolledBack = { path: ctx.deleteRolledBack, deleted: false };
  return message;
}

// ---- a mirror's integrator identity across the switch ---------------------------------------
//
// A box that is a MIRROR of an integrator holds three machine-local pointers to it: the pool member to
// forward through (`landing.integratorMachine`), the integrator's checkout path
// (`landing.integratorRepo`) and, for an ssh carrier, its remote (`landing.integratorRemote`). When the
// integrator re-minted its CTM instance id during its OWN switch, the mirror's cached id is stale and
// every forward fails PERMANENTLY (`machine_unknown`). Nothing on a plain mirror can PROVE
// the successor id locally: `machine-pool.renameMember` re-keys the roster by mapping the members list
// and keeps NO old->new record (machine-pool.js:446-453), so there is no lineage to read. The switch
// therefore carries a value only when it can prove it — the value is still a pool member, or the
// operator passes the successor — and refuses, in preflight, otherwise. Never a `<old>-<hex>` guess.

// Is the legacy clone a MIRROR? Yes iff its local `landing.boxId` differs from the NEW checkout's
// committed `.ctm.json#landing.integrator`. The committed value names the integrator box id; a clone
// whose own id differs is that integrator's mirror (packages/ctm/lib/landing/integrator.js:26-37).
function integratorOfCheckout(ctx, dir) {
  try {
    const parsed = JSON.parse(ctx.fs.readFileSync(nodePath.join(dir, '.ctm.json'), 'utf8'));
    const value = parsed && parsed.landing ? parsed.landing.integrator : null;
    return typeof value === 'string' && value.trim() ? value.trim() : null;
  } catch {
    return null; // expected: no committed .ctm.json (or none naming an integrator) is "not a mirror"
  }
}

function mirrorRole(ctx) {
  if (!ctx.legacySource) return { mirror: false, legacyBoxId: null, integrator: null };
  const legacyBoxId = readGitConfig(ctx, ctx.legacySource, LANDING_BOX_ID_KEY);
  const integrator = integratorOfCheckout(ctx, ctx.checkout);
  return { mirror: Boolean(legacyBoxId && integrator && legacyBoxId !== integrator), legacyBoxId, integrator };
}

// The data dir for THIS run's home: `<home>/<current home dir>/data` — what lib/data-dir.js's
// getDataDir() resolves by default, so the pool file is `<dataDir>/machine-pool.json`.
function poolDataDir(ctx) {
  const homeDirName = (ctx.brand && ctx.brand.current && ctx.brand.current.homeDirName) || CURRENT.homeDirName;
  return nodePath.join(ctx.home, homeDirName, 'data');
}

// The pool roster, read LOCALLY. The installer is published ALONE, so it must not
// require @memda/ctm. The file is `<dataDir>/machine-pool.json` (ctm lib/machine-pool.js:65-67,
// `_poolFile()`); `load()` (machine-pool.js:222-261) accepts only a file whose `token` starts with
// `ctmpool1_` and reads `members` through `rotation.normalizeMembers` — a trimmed, non-empty,
// de-duplicated string array (lib/machine-pool-rotation.js). Membership is exactly
// `members.includes(id)` (machine-pool.js:403-408, `isMember`). A missing, unreadable or non-pool
// file is "cannot tell" (`null`), never a throw.
const POOL_TOKEN_PREFIX = 'ctmpool1_';

/** The pool member ids for `dataDir`, or null when there is no readable pool ("cannot tell"). */
function poolMembers(dataDir, fs = nodeFs) {
  let parsed;
  try {
    parsed = JSON.parse(String(fs.readFileSync(nodePath.join(dataDir, 'machine-pool.json'), 'utf8')));
  } catch {
    return null; // expected: no pool file (or unreadable/garbled) is "cannot tell", not "no members"
  }
  const token = String((parsed && parsed.token) || '');
  if (!token.startsWith(POOL_TOKEN_PREFIX)) return null;
  const raw = Array.isArray(parsed.members) ? parsed.members : [];
  return [...new Set(raw.map((id) => String(id == null ? '' : id).trim()).filter(Boolean))];
}

/** Is `id` a member of `dataDir`'s pool? `true`/`false`, or `null` when the roster cannot be read. */
function poolIsMember(dataDir, id, fs = nodeFs) {
  const wanted = String(id == null ? '' : id).trim();
  const members = poolMembers(dataDir, fs);
  if (members === null) return null;
  return Boolean(wanted) && members.includes(wanted);
}

// The integratorMachine this run would write: the operator's flag, else the legacy value, provided it is
// a pool member. null when neither is PROVEN (an unreadable roster proves nothing).
async function resolveIntegratorMachine(ctx) {
  const flag = ctx.integratorMachine === undefined || ctx.integratorMachine === null ? null : String(ctx.integratorMachine).trim();
  const dataDir = poolDataDir(ctx);
  if (flag) return poolIsMember(dataDir, flag, ctx.fs) === true ? flag : null;
  const legacy = readGitConfig(ctx, ctx.legacySource, LANDING_INTEGRATOR_MACHINE_KEY);
  if (!legacy) return null;
  return poolIsMember(dataDir, legacy, ctx.fs) === true ? legacy : null;
}

// A mirror whose integrator id this run cannot prove. The operator flag must name a member; a
// legacy value must still be a member. An UNREADABLE roster is refused too — a member cannot be proven
// from it — with `pool_unreadable` in the detail. Predictable in preflight, so a dry run lists it.
async function refusalIntegratorMachineStale(ctx) {
  if (!mirrorRole(ctx).mirror) return null;
  const flag = ctx.integratorMachine === undefined || ctx.integratorMachine === null ? null : String(ctx.integratorMachine).trim();
  const legacy = readGitConfig(ctx, ctx.legacySource, LANDING_INTEGRATOR_MACHINE_KEY);
  const wanted = flag || legacy;
  if (!wanted) return null;
  const membership = poolIsMember(poolDataDir(ctx), wanted, ctx.fs);
  if (membership === true) return null;
  const named = flag ? `--integrator-machine ${flag}` : `${LANDING_INTEGRATOR_MACHINE_KEY} ${legacy}`;
  const message = membership === null
    ? `${named} cannot be proven: this box's pool roster (machine-pool.json) is unreadable (pool_unreadable); re-run with --integrator-machine <successor id>`
    : flag
      ? `--integrator-machine ${flag} is not a member of this box's pool; pass the successor instance id`
      : `${LANDING_INTEGRATOR_MACHINE_KEY} ${legacy} is not a member of this box's pool; re-run with --integrator-machine <successor id>`;
  ctx.result.refusals.push(message);
  return message;
}

// A mirror that carries a legacy `landing.integratorRepo` but no `--integrator-repo` flag. The
// path is machine-local and unverifiable from the legacy checkout (no pool op returns it), so
// it is written only from the flag, whose proof is the live `landing.forward` probe in the verify step.
async function refusalIntegratorRepoUnproven(ctx) {
  if (!mirrorRole(ctx).mirror) return null;
  if (ctx.integratorRepo !== undefined && ctx.integratorRepo !== null && String(ctx.integratorRepo).trim()) return null;
  const legacy = readGitConfig(ctx, ctx.legacySource, LANDING_INTEGRATOR_REPO_KEY);
  if (!legacy) return null;
  const message = `${LANDING_INTEGRATOR_REPO_KEY} ${legacy} cannot be proven to hold the integrator box id from here; re-run with --integrator-repo <abs path>`;
  ctx.result.refusals.push(message);
  return message;
}

// The target checkout's successor re-key module, read as TEXT (the installer is published alone and
// the target tree may have no node_modules at preflight -- see pool-step.js). The detected capability set
// is recorded in `result.pool.capabilities` whatever the outcome. Only a box IN a pool is refused: a
// solo box has no peer to re-key, so the module is irrelevant to it. Predictable, so a dry run lists it.
function refusalSuccessorModuleMissing(ctx) {
  const check = poolStep.successorCheck(ctx);
  ctx.result.pool = { ...(ctx.result.pool || {}), capabilities: check.capabilities };
  if (poolMembers(poolDataDir(ctx), ctx.fs) === null) return null;
  if (check.ok) return null;
  const detail = check.reason === 'missing_file'
    ? `${check.file} is missing`
    : `${check.file} does not export ${check.missing.join(', ')}`;
  const message = `successor_module_missing: ${detail}; update the target checkout to a build that includes the successor re-key, then re-run`;
  ctx.result.refusals.push(message);
  return message;
}

// The PRE-switch CTM instance id, recorded at preflight so the verify step can compare it
// with the post-switch one. The reader is the port's own (`instanceIdOfFile`), never a new formula.
function preflightPoolIdentity(ctx) {
  ctx.result.pool = { ...(ctx.result.pool || {}), identity: { fromId: poolStep.legacyInstanceId(ctx), toId: null, changed: false } };
}

// The env transform both envStep and preflight need, from ONE place: the legacy .env reading, the maps
// and planEnv. Keeps `preflight` from reaching the install window with an un-evaluated refusal.
function planCheckoutEnv(ctx, legacyEnv) {
  const maps = createMaps({ legacy: ctx.brand.legacy, current: ctx.brand.current, fromHome: ctx.home, toHome: ctx.home });
  return planEnv({ legacyText: ctx.fs.readFileSync(legacyEnv, 'utf8'), maps, brand: ctx.brand });
}

// The refusal, evaluated from the world (preflight has no `existing`/`planned` yet). Returns the message or null.
function preflightEnvRefusal(ctx) {
  if (!ctx.legacySource) return null;
  const legacyEnv = nodePath.join(ctx.legacySource, '.env');
  if (!ctx.fs.existsSync(legacyEnv)) return null;
  const targetEnv = nodePath.join(ctx.checkout, '.env');
  const planned = planCheckoutEnv(ctx, legacyEnv);
  const existing = ctx.fs.existsSync(targetEnv) ? ctx.fs.readFileSync(targetEnv, 'utf8') : null;
  return refusalTargetEnv(ctx, { targetEnv, existing, planned });
}

// The generalised local-git reader: `landing.boxId` was the only key read here; the switch now
// carries several, so read any key by name through one seam.
function readGitConfig(ctx, dir, key) {
  if (!dir) return null;
  const res = ctx.run('git', ['-C', dir, 'config', '--local', '--get', key]);
  if (!res || res.status !== 0) return null;
  const value = String(res.stdout || '').trim();
  return value || null;
}

function readGitBoxId(ctx, dir) {
  return readGitConfig(ctx, dir, LANDING_BOX_ID_KEY);
}

function refusalLandingBoxIdForCheckout(ctx) {
  if (!ctx.legacySource) return null;
  return refusalLandingBoxId(ctx, { legacyBoxId: readGitBoxId(ctx, ctx.legacySource), targetBoxId: readGitBoxId(ctx, ctx.checkout) });
}

/**
 * The preflight sweep: call every predicate preflight can evaluate and list EVERY predictable refusal,
 * not just the first. Returns true when at least one refused. The migrator-plan predicate is the
 * one exception -- it is the migrate step's own (the migrator's plan is what produces it), and this
 * function does not run the migrator.
 */
async function preflightRefusalChecks(ctx) {
  const outcomes = [];
  outcomes.push(refusalCheckoutDir(ctx));
  outcomes.push(refusalLegacySource(ctx));
  // Only ask git about a checkout that exists: a missing dir already refused, and `git -C <missing>` would
  // add a redundant "not a git checkout".
  const status = outcomes[0] === null ? ctx.run('git', ['-C', ctx.checkout, 'status', '--porcelain']) : null;
  outcomes.push(refusalCheckoutGit(ctx, { status }));
  outcomes.push(refusalCheckoutClean(ctx, { status }));
  outcomes.push(refusalStageNotSealed(ctx));
  outcomes.push(preflightEnvRefusal(ctx));
  outcomes.push(refusalLandingBoxIdForCheckout(ctx));
  // The mirror's integrator identity. Async because pool membership is a file read.
  outcomes.push(await refusalIntegratorMachineStale(ctx));
  outcomes.push(await refusalIntegratorRepoUnproven(ctx));
  // The successor re-key module, and the pre-switch identity proof the verify step compares against.
  preflightPoolIdentity(ctx);
  outcomes.push(refusalSuccessorModuleMissing(ctx));
  return outcomes.some(Boolean);
}

// ---- the `gitconfig` step -------------------------------------------------------------
//
// The switch moves this machine from --legacy-source to --checkout, a DIFFERENT .git/config. The
// checkout-local `landing.boxId` names the machine, not the tree, so it is carried when the target has
// none; a differing target value was already refused in preflight. The undo removes only the value
// this step wrote.

async function gitconfigStep(ctx) {
  if (!ctx.legacySource) return { postcondition: 'no legacy checkout to read landing.* from' };
  // The keys carried verbatim (boxId, transport), plus the two integrator pointers resolved below. Each
  // is recorded so rollback unsets exactly what this run wrote and nothing else.
  const carried = [];
  const boxIdRefusal = refusalLandingBoxIdForCheckout(ctx);
  if (boxIdRefusal) return { refused: true, postcondition: null };
  for (const key of LANDING_CARRIED_KEYS) {
    const legacyValue = readGitConfig(ctx, ctx.legacySource, key);
    if (!legacyValue) continue;
    const targetValue = readGitConfig(ctx, ctx.checkout, key);
    if (targetValue === legacyValue) continue;
    if (targetValue !== null) {
      // A differing boxId is refused in preflight, so only a non-boxId conflict reaches here: leave it, note it.
      ctx.note(`left ${key} in ${ctx.checkout}: it is ${targetValue}, not the legacy ${legacyValue}`);
      continue;
    }
    carried.push({ key, value: legacyValue });
  }
  const mirror = mirrorRole(ctx).mirror;
  if (mirror) {
    // The owning step re-evaluates its own refusals just before the effect.
    if (await refusalIntegratorMachineStale(ctx)) return { refused: true, postcondition: null };
    if (await refusalIntegratorRepoUnproven(ctx)) return { refused: true, postcondition: null };
    const machine = await resolveIntegratorMachine(ctx);
    if (machine) carried.push({ key: LANDING_INTEGRATOR_MACHINE_KEY, value: machine });
    const repo = ctx.integratorRepo === undefined || ctx.integratorRepo === null ? '' : String(ctx.integratorRepo).trim();
    if (repo) carried.push({ key: LANDING_INTEGRATOR_REPO_KEY, value: nodePath.resolve(repo) });
    const remote = readGitConfig(ctx, ctx.legacySource, LANDING_INTEGRATOR_REMOTE_KEY);
    if (remote) ctx.note(`left ${LANDING_INTEGRATOR_REMOTE_KEY} uncarried: this legacy clone has it set; set it by hand in ${ctx.checkout} if this clone still forwards over ssh`);
  }
  if (!carried.length) return { postcondition: 'no landing.* to carry' };
  const rendered = carried.map((entry) => `${entry.key} ${entry.value}`).join(', ');
  if (ctx.dryRun) return { postcondition: `dry run: would carry ${rendered} into ${ctx.checkout}` };
  const undo = { gitconfigKeys: carried.map((entry) => ({ unsetKey: entry.key, cwd: ctx.checkout, value: entry.value })) };
  return {
    undo,
    work: async () => {
      for (const entry of carried) {
        const res = ctx.run('git', ['-C', ctx.checkout, 'config', '--local', entry.key, entry.value]);
        if (!res || res.status !== 0) throw new InstallError(`could not write ${entry.key} in ${ctx.checkout}`);
      }
      ctx.result.gitconfig = carried.map((entry) => ({ key: entry.key, value: entry.value, cwd: ctx.checkout }));
      ctx.note(`carried ${rendered} into ${ctx.checkout}`);
      return { postcondition: rendered };
    },
  };
}

// The rollback half: unset ONLY a value this run wrote. A value since changed (or the wrong key) is left,
// with a note; a value already unset is a no-op.
function undoGitConfig(ctx, { unsetKey = LANDING_BOX_ID_KEY, cwd, value }) {
  if (ctx.dryRun) {
    ctx.note(`would unset ${unsetKey} in ${cwd}`);
    return;
  }
  const current = readGitConfig(ctx, cwd, unsetKey);
  if (current === null) return;
  if (value !== undefined && current !== value) {
    ctx.note(`left ${unsetKey} in ${cwd}: it is now ${current}, not the value this run wrote`);
    return;
  }
  const res = ctx.run('git', ['-C', cwd, 'config', '--local', '--unset', unsetKey]);
  if (res && res.status === 0) ctx.note(`unset ${unsetKey} in ${cwd}`);
}

// ---- the verify-step integrator proof --------------------------------------------------------
//
// The pool `landing.forward` probe is the only proof that a checkout path "holds the integrator box id".
// It needs the new CTM running, so it runs in the verify step, through the same code path
// `land integrator status --json` uses: spawn that verb in the new checkout.
function findLandJs(ctx) {
  const candidates = [
    nodePath.join(ctx.checkout, 'packages', 'ctm', 'bin', 'land.js'),
    TOOLS_LAYOUT.ctmDir
      ? nodePath.join(ctx.checkout, TOOLS_LAYOUT.ctmDir, 'bin', 'land.js')
      : null,
  ].filter(Boolean);
  return candidates.find((candidate) => ctx.fs.existsSync(candidate)) || null;
}

async function runIntegratorStatusProbe(ctx) {
  if (typeof ctx.integratorProbe === 'function') return ctx.integratorProbe(ctx);
  const landJs = findLandJs(ctx);
  if (!landJs) return { ok: false, code: 'land_cli_missing', message: `no land.js under ${ctx.checkout}` };
  const nodeBin = ctx.nodeBin || process.execPath;
  const res = ctx.run(nodeBin, [landJs, 'integrator', 'status', '--json']);
  if (!res || res.status !== 0) {
    const detail = String((res && (res.stderr || res.stdout)) || '').trim().split('\n')[0];
    return { ok: false, code: `exit_${res ? res.status : 'none'}`, message: detail || 'the integrator status probe did not run' };
  }
  try {
    const payload = JSON.parse(String(res.stdout || ''));
    return { ok: true, code: null, message: null, role: payload.role || null, boxId: payload.boxId || null, integrator: payload.integrator || null };
  } catch {
    return { ok: false, code: 'probe_unreadable', message: 'the integrator status probe returned no JSON' };
  }
}

/**
 * The verify-step proof, run after start (the new CTM live). When THIS run wrote
 * `landing.integratorMachine`/`landing.integratorRepo`, probe the flag's repo through the pool; keep the
 * keys only when the probe reports `role:'integrator'` and `boxId` equal to the committed
 * `.ctm.json#landing.integrator`. Otherwise unset exactly those two keys (the box stays switched — landing
 * identity is never a reason to roll the whole switch back), record `landing_integrator_unverified` with
 * the probe's code/message, and return a suffix for the step postcondition. Never throws.
 */
async function verifyLandingIntegrator(ctx) {
  const written = Array.isArray(ctx.result.gitconfig) ? ctx.result.gitconfig : [];
  const keys = written.filter((entry) => entry.key === LANDING_INTEGRATOR_MACHINE_KEY || entry.key === LANDING_INTEGRATOR_REPO_KEY);
  if (!keys.length) return '';
  const integrator = integratorOfCheckout(ctx, ctx.checkout);
  let probe;
  try {
    probe = await runIntegratorStatusProbe(ctx);
  } catch (error) {
    probe = { ok: false, code: 'probe_failed', message: String((error && error.message) || error).slice(0, 300) };
  }
  const verified = Boolean(probe && probe.ok === true && probe.role === 'integrator' && integrator && probe.boxId === integrator);
  if (verified) return '';
  for (const entry of keys) undoGitConfig(ctx, { unsetKey: entry.key, cwd: entry.cwd, value: entry.value });
  ctx.result.gitconfig = written.filter((entry) => entry.key !== LANDING_INTEGRATOR_MACHINE_KEY && entry.key !== LANDING_INTEGRATOR_REPO_KEY);
  ctx.result.landing_integrator_unverified = {
    code: (probe && probe.code) || 'unverified',
    message: (probe && probe.message) || `the probe did not confirm the integrator box id (${LANDING_INTEGRATOR_MACHINE_KEY}/${LANDING_INTEGRATOR_REPO_KEY})`,
  };
  ctx.note(`landing integrator unverified (${ctx.result.landing_integrator_unverified.code}); unset ${keys.map((entry) => entry.key).join(', ')} in ${ctx.checkout}`);
  return '; landing integrator unverified';
}

// The ctx seams the carry/probe need, lifted from the switch options in ONE place so switch.js stays
// at its line cap.
function integratorSeams(options) {
  return {
    integratorMachine: options.integratorMachine,
    integratorRepo: options.integratorRepo,
    integratorProbe: options.integratorProbe,
    // The post-start peer probe seam (tests inject it; production posts the local hub-bridge lane).
    peerProbe: options.peerProbe,
  };
}

// ---- read-only "predicted" facts ---------------
//
// A dry run cannot run the start step, but it CAN observe two facts now: whether the legacy checkout
// still has live workers, and whether the port it needs is held by something that is not the legacy
// checkout. They are reported under result.predicted; neither is a refusal here.

function predictLiveFacts(ctx, { isPortFree } = {}) {
  const predicted = [];
  // The legacy checkout's worker processes. A host scan can fail (no ps/lsof); that is "unknown".
  try {
    const helpers = require('./checkout-helpers');
    const procs = ctx.listProcesses ? ctx.listProcesses() : helpers.listProcesses({ run: ctx.run });
    const workers = helpers.helperProcesses(procs, ctx.legacySource, ctx.selfPid || process.pid);
    if (workers.length) predicted.push({ kind: 'workers', count: workers.length, pids: workers.map((entry) => entry.pid) });
  } catch {
    // expected: a host process listing (ps/lsof) may be unavailable; that is "no fact", not a refusal
  }
  // The port, when it is held and the holder is not the legacy checkout.
  if (typeof isPortFree === 'function') {
    return Promise.resolve(isPortFree(ctx.port)).then((free) => {
      if (free) return predicted;
      const holder = typeof ctx.portHolder === 'function' ? ctx.portHolder(ctx.port) : null;
      if (holder && holder.pid && !String(holder.command || '').includes(ctx.legacySource)) {
        predicted.push({ kind: 'port_holder', port: ctx.port, pid: holder.pid, command: holder.command || null });
        ctx.note(`port ${ctx.port} is held by pid ${holder.pid}${holder.command ? ` (${holder.command})` : ''}, which is not the legacy checkout`);
      }
      return predicted;
    });
  }
  return Promise.resolve(predicted);
}

// ---- the legacy health probes for a rollback ----------------------------------------
//
// These live here (not switch.js) for the same 1,500-line-cap reason as the helpers: the
// driver keeps only the rollback's own wiring. The probes read the world through ctx seams and never
// touch the real service manager themselves.

/** The legacy CTM's /livez, up to ctx.verifyTimeoutMs for the FIRST 200. A dry run started nothing, so
 *  it is trivially "up". */
async function legacyAnswers(ctx, port) {
  if (ctx.dryRun) return { ok: true, code: null };
  const deadline = Date.now() + (Number.isInteger(ctx.verifyTimeoutMs) ? ctx.verifyTimeoutMs : 60_000);
  for (;;) {
    const code = await ctx.httpGet(`http://127.0.0.1:${port}/livez`);
    if (code === 200) return { ok: true, code };
    if (Date.now() >= deadline) return { ok: false, code };
    await ctx.sleep(1000);
  }
}

// A rollback is only "rolled back" when the legacy job STAYS up. One 200 is not enough:
// launchd restarts a crash-looping job at most every 10 s (launchd.plist(5)), so a boot-then-crash reads
// as healthy on a single probe. This keeps `legacyAnswers` as its first phase (the up-to-verifyTimeoutMs
// wait for the FIRST 200), then probes every `intervalMs` for a stability window and requires a 200 on
// every probe AND an unchanged run count across the window.
//
// The window DEFAULTS to 60 s (DEFAULT_STABILITY_WINDOW_MS), not the earlier 20 s: on a real box the
// legacy CTM answered one 200 after a rollback and then crash-looped, and a 20 s window is only two
// restart-throttle intervals. A caller may shorten it explicitly (`windowMs` / `ctx.stabilityWindowMs`)
// -- the tests do, with a fake `ctx.sleep` -- but never by accident.
//
// A run count that cannot be read (null) is "unknown": the window still runs and still requires every
// probe to answer 200, but the result records `runs.measured = false`, so a caller never reads an
// unmeasured restart check as a measured pass.
const DEFAULT_STABILITY_WINDOW_MS = 60_000;
async function legacyStaysUp(ctx, port, { windowMs, intervalMs = 1_000, unit } = {}) {
  const unitName = unit || (ctx.platform === 'darwin' ? ctx.brand.legacy.serviceLabel : ctx.brand.legacy.serviceUnit);
  const readRuns = () => (ctx.serviceExec && typeof ctx.serviceExec.runCount === 'function' ? ctx.serviceExec.runCount(unitName) : null);
  const out = { ok: false, code: null, firstOkAt: null, runs: { before: null, after: null, measured: false } };
  if (ctx.dryRun) { out.ok = true; return out; } // a dry run starts nothing, so there is no window to hold
  const first = await legacyAnswers(ctx, port);
  out.code = first.code;
  if (!first.ok) return out;
  out.firstOkAt = Date.now();
  out.runs.before = readRuns();
  const win = Number.isInteger(windowMs) ? windowMs : (Number.isInteger(ctx.stabilityWindowMs) ? ctx.stabilityWindowMs : DEFAULT_STABILITY_WINDOW_MS);
  const probes = Math.max(1, Math.ceil(win / intervalMs));
  for (let i = 0; i < probes; i += 1) {
    await ctx.sleep(intervalMs);
    const code = await ctx.httpGet(`http://127.0.0.1:${port}/livez`);
    if (code !== 200) { out.code = code; return out; }
  }
  out.runs.after = readRuns();
  // The restart count is only "measured" when BOTH reads returned a number; an unreadable count is
  // recorded as unmeasured (never silently treated as an unchanged one).
  out.runs.measured = out.runs.before !== null && out.runs.after !== null;
  if (out.runs.measured && out.runs.after !== out.runs.before) return out; // the job restarted: not stable
  out.ok = true;
  return out;
}

/** The legacy job's last `lines` log lines (read-only), for a failed rollback's report. Never throws; a
 * missing or unreadable log is the empty list. The reader is service-unit.js's, one definition. */
function tailUnitLog(ctx, unit, lines = 40) {
  return serviceUnit.tailUnitLog({ exec: ctx.exec, fs: ctx.fs, home: ctx.home, brand: ctx.brand, platform: ctx.platform, unit, lines });
}

// ---- the agent config the new service's first boot rewrites (moved out of switch.js for the cap) ----
// Measured on a merged tree: the new CTM's first boot
// installs its skills plugin and hooks for both agent CLIs and rewrites these files in HOME. The start
// step snapshots them right before the new service starts; the rollback puts them back (bytes and mode,
// or removes one that did not exist) once the new service is stopped. The plugin caches that boot
// fills (~/.claude/plugins/cache, ~/.codex/plugins/cache) are versioned content directories that only
// these files point at, so they are left in place.
const AGENT_CONFIG_FILES = Object.freeze([
  '.claude.json',
  nodePath.join('.claude', 'settings.json'),
  nodePath.join('.claude', 'plugins', 'installed_plugins.json'),
  nodePath.join('.claude', 'plugins', 'known_marketplaces.json'),
  nodePath.join('.codex', 'config.toml'),
]);

function agentConfigPlan(ctx) {
  const dir = nodePath.join(cutoverDir(ctx.home, ctx.brand), 'agent-config');
  const files = AGENT_CONFIG_FILES.map((rel) => {
    const full = nodePath.join(ctx.home, rel);
    const existed = ctx.fs.existsSync(full);
    return { rel, existed, mode: existed ? ctx.fs.statSync(full).mode & 0o777 : null };
  });
  return { dir, files };
}

function snapshotAgentConfig(ctx, plan) {
  for (const file of plan.files.filter((entry) => entry.existed)) {
    const backup = nodePath.join(plan.dir, file.rel);
    ctx.fs.mkdirSync(nodePath.dirname(backup), { recursive: true, mode: 0o700 });
    ctx.fs.copyFileSync(nodePath.join(ctx.home, file.rel), backup);
    chmodPortable(backup, 0o600, { platform: ctx.platform, fs: ctx.fs });
  }
}

// True when the two files hold exactly the same bytes (the config files here are small).
function sameBytes(fs, left, right) {
  try {
    return fs.readFileSync(left).equals(fs.readFileSync(right));
  } catch {
    return false; // HANDLE: a file that cannot be read is not "the same", so it is kept, never lost
  }
}

// Put the agent config back as it was before the new service first started, and KEEP what the run (or
// the new service's first boot) left there when its bytes differ from the snapshot: the live file is
// renamed to `<file>.rolled-back-<UTC>` first, so nothing is ever overwritten without keeping it. A
// file that did not exist before the switch is moved beside the same way, never `rmSync`'d.
//
// A file that existed but has no backup (the apply stopped between journaling the start and taking the
// snapshot, so the new service never ran) is left exactly as it is.
function restoreAgentConfig(ctx, plan) {
  const restored = [];
  const kept = [];
  const at = ctx.now();
  for (const file of plan.files) {
    const full = nodePath.join(ctx.home, file.rel);
    const backup = nodePath.join(plan.dir, file.rel);
    if (file.existed && ctx.fs.existsSync(backup)) {
      const changed = ctx.fs.existsSync(full) && !sameBytes(ctx.fs, full, backup);
      if (ctx.dryRun) {
        restored.push(file.rel);
        if (changed) kept.push(`${full}${SIBLING_SUFFIX}${rollbackStamp(at)}`);
        continue;
      }
      if (changed) kept.push(keepFileBeside(full, at, ctx.fs));
      ctx.fs.copyFileSync(backup, full);
      chmodPortable(full, file.mode, { platform: ctx.platform, fs: ctx.fs });
      restored.push(file.rel);
    } else if (!file.existed && ctx.fs.existsSync(full)) {
      if (ctx.dryRun) {
        restored.push(file.rel);
        kept.push(`${full}${SIBLING_SUFFIX}${rollbackStamp(at)}`);
        continue;
      }
      kept.push(keepFileBeside(full, at, ctx.fs));
      restored.push(file.rel);
    }
  }
  ctx.result.agentConfigRestored = restored;
  ctx.result.agentConfigKept = kept;
  if (ctx.dryRun) {
    ctx.note(`dry run: would restore the agent config (${plan.files.length} file(s)) and keep ${kept.length} file(s) beside: ${kept.join(', ') || 'nothing'}`);
    return;
  }
  if (kept.length) ctx.note(`kept ${kept.length} changed agent-config file(s) beside the restore: ${kept.join(', ')}`);
  ctx.note(`restored the agent config the new service wrote: ${restored.join(', ') || 'nothing changed'}`);
}

module.exports = {
  DOTENV_ASSIGNMENT, FRESH_INSTALL_ONLY_KEYS, LANDING_BOX_ID_KEY, PREDICTABLE_REFUSALS, REFUSAL_PREDICATES,
  LANDING_TRANSPORT_KEY, LANDING_INTEGRATOR_MACHINE_KEY, LANDING_INTEGRATOR_REPO_KEY,
  LANDING_INTEGRATOR_REMOTE_KEY, LANDING_CARRIED_KEYS, POOL_TRANSPORT,
  assignmentKey, dropEnvKeys, envKeysOf, planEnv, planCheckoutEnv,
  refusalCheckoutDir, refusalLegacySource, refusalCheckoutGit, refusalCheckoutClean, refusalStageNotSealed,
  refusalMigratorPlan, refusalTargetEnv, refusalLandingBoxId, refusalDeleteRolledBack,
  refusalIntegratorMachineStale, refusalIntegratorRepoUnproven, refusalSuccessorModuleMissing,
  preflightRefusalChecks, preflightEnvRefusal, gitconfigStep, undoGitConfig, readGitConfig, readGitBoxId,
  integratorOfCheckout, mirrorRole, resolveIntegratorMachine, verifyLandingIntegrator, integratorSeams,
  poolMembers, poolIsMember, poolDataDir, verifyPool: poolStep.verifyPool,
  predictLiveFacts, legacyAnswers, legacyStaysUp, DEFAULT_STABILITY_WINDOW_MS, tailUnitLog,
  AGENT_CONFIG_FILES, agentConfigPlan, snapshotAgentConfig, sameBytes, restoreAgentConfig,
};
