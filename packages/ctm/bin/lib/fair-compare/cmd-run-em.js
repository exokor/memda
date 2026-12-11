'use strict';

// `fair-compare run-em` — the EM PROCESS. It is NOT run by a person; the outer `cmd-run`
// starts it as a dev-CTM session (`cmd:'node', args:[<abs tools/fair-compare.js>, 'run-em', …]`), so the
// dev CTM sets `MEMDA_CTM_TOKEN` + `CTM_SESSION_ID` in its environment (server/init/04.js:680
// lib/create/resolve-launch-params.js:449,482,493). It builds the LANE driver on the dev port and runs
// the tasks, acting as that dev program's EM. Absent those env vars it refuses `not_inside_ctm_session`
// rather than guessing — the EM must never run outside a dev CTM session.
//
//   run-em --dev-port <n> --run-id <id> [--state-root d] [--cap-usd n] [--run-cap-usd 15]
//          [--run-wall-ms 28800000] [--concurrency 3] [--effort e] [--em-done <file>]
//          [--arms OO,OL,DD,DL] [--owner-ctm-dir d]
//   run-em --dev-port <n> --probe --em-done <file> [--strong-model m --strong-route r
//          --economy-model m --economy-route r] [--owner-ctm-dir d]
//
// `--owner-ctm-dir` is the PRIMARY CTM data dir the outer process resolved (its own `CTM_DATA_DIR` is
// unset). The Opus TL pick's `said` is read READ-ONLY from that dir's stored staffing;
// this EM process must NOT resolve it from its own env (a dev-CTM session inherits `CTM_DATA_DIR=<devDir>`).
//
// It ALWAYS writes `<em-done>` (`{ok, records:n, error?}`), even on failure, so the outer process's
// wait is a plain file poll with no RPC back-channel.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const { resolveRepoRootByBinDir } = require('@memda/shared/repo-root');
const flags = require('../../../lib/env-flags');
const { TL_STAFFING_SAID } = require('./arms');
const { runTask } = require('./runner');
const { createLaneDriver, NATIVE_ROUTES } = require('./dev-driver');
const { readCost } = require('./cost');
const { resolveStaffingRoute } = require('./staffing-route');
const { saidForCatalogPick } = require('./owner-words');
// Reuse the CLI's own arm-subset validation + manifest writer (never a second parser).
// `spentSoFar` is the CLI's own lane-deduped run total, so the EM's cap counts each LANE once (a
// nested DD+DL pair is DL's whole lane, never the DD row on top of it).
const { resolveArms, writeArmsManifest, spentSoFar, filterTasks } = require('./cmd-run');

function parseArgs(argv = []) {
  const out = {};
  for (let i = 0; i < argv.length; i += 1) {
    const tok = argv[i];
    if (typeof tok !== 'string' || !tok.startsWith('--')) continue;
    const eq = tok.indexOf('=');
    if (eq !== -1) out[tok.slice(2, eq)] = tok.slice(eq + 1);
    else if (i + 1 < argv.length && !String(argv[i + 1]).startsWith('--')) { out[tok.slice(2)] = argv[i + 1]; i += 1; }
    else out[tok.slice(2)] = true;
  }
  return out;
}

function num(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

/**
 * The program-end door closes its outcome to a two-name vocabulary
 * (`lib/program/program-ops.js` `PROGRAM_END_OUTCOMES = ['completed','dropped']`, refused
 * `invalid_request` at program-ops.js:1252). The EM's own program is finished by the time either
 * call site runs (probe: every lane was ended; preflight: nothing was ever started), so `completed`
 * is the only truthful name — `'ok'`, which the preflight used to send, was never a member and the
 * door answered 400 on every teardown.
 */
const PROGRAM_END_OUTCOME = 'completed';

function defaultStateRoot() {
  const xdg = process.env.XDG_STATE_HOME;
  return xdg && xdg.trim() ? xdg : path.join(os.homedir(), '.local', 'state', 'ctm-memda');
}

function makeGit() {
  return (args, { cwd } = {}) => execFileSync('git', args, { cwd, encoding: 'utf8' });
}

/**
 * The tools checkout root, from which each replay clone borrows node_modules. Resolved
 * by the bin-dir PROBE (packages/shared/repo-root) rather than by counting `..`s: a hand-computed path that
 * lands in a directory holding no dependencies grades every head unresolved (silent all-fail).
 */
function repoRootFromHere() {
  return resolveRepoRootByBinDir(__dirname);
}

function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);
}

/* ------------------------------------------------------------------ *
 * probe mode: ONE program, two lanes (default + economy), cost each
 * ------------------------------------------------------------------ */

const PROBE_SCOPE = 'Reply by reporting ready immediately with summary OK; make no changes.';
const PROBE_DEADLINE_MS = 900_000;
const PROBE_POLL_MS = 5_000;

async function makeProbeRepo(dest, git) {
  fs.rmSync(dest, { recursive: true, force: true });
  fs.mkdirSync(dest, { recursive: true });
  git(['init', '-q', '-b', 'main'], { cwd: dest });
  git(['config', 'user.email', 'probe@fair-compare.invalid'], { cwd: dest });
  git(['config', 'user.name', 'fair-compare probe'], { cwd: dest });
  fs.writeFileSync(path.join(dest, 'README.md'), '# probe\n');
  git(['add', '-A'], { cwd: dest });
  git(['-c', 'commit.gpgsign=false', 'commit', '-q', '-m', 'probe base'], { cwd: dest });
  return dest;
}

async function waitProbeReady(driver, { programId, ticketId, deadlineMs = PROBE_DEADLINE_MS, pollMs = PROBE_POLL_MS, sleep, now = Date.now }) {
  const wait = sleep || ((ms) => new Promise((r) => { setTimeout(r, ms); }));
  const deadline = now() + deadlineMs;
  for (;;) {
    const snap = await driver.laneSnapshot({ programId, ticketId });
    const ready = snap && Array.isArray(snap.reports) && snap.reports.some((r) => String(r.state) === 'ready');
    if (ready) return true;
    if (now() >= deadline) return false;
    await wait(pollMs);
  }
}

/**
 * @param {object} driver a lane driver built by the outer process
 * @param {object} args parsed flags
 * @param {object} io {sleep, now, write}
 * @returns {Promise<{ok:boolean, lanes:Array, delegatePickVisible:boolean}>}
 */
async function runProbe(driver, args, io = {}) {
  const git = io.git || makeGit();
  const strong = { model: String(args['strong-model'] || ''), route: String(args['strong-route'] || '') };
  const economy = { model: String(args['economy-model'] || ''), route: String(args['economy-route'] || '') };
  const ownerCtmDir = args['owner-ctm-dir'] ? String(args['owner-ctm-dir']) : '';
  const wantStrong = Boolean(args['strong-model']);
  const wantEconomy = Boolean(args['economy-model']);
  if (!wantStrong && !wantEconomy) throw new Error('probe needs --strong-model and/or --economy-model');

  const strongClone = path.join(args['probe-root'] || path.join(os.tmpdir(), 'fair-compare-probe'), 'strong');
  const economyClone = path.join(args['probe-root'] || path.join(os.tmpdir(), 'fair-compare-probe'), 'economy');

  const program = await driver.startProgram({ title: 'fair-compare-probe' });
  const programId = program.programId;
  // The route comes from the dev instance's OWN catalog, never the raw CLI alias (a
  // native alias such as `anthropic-oauth` is not a catalog route, so the door refuses `invalid_model`).
  const strongPick = await resolveStaffingRoute(driver, { harness: 'claude-code', model: strong.model, route: strong.route });
  // The Opus TL pick carries the OWNER's own words (read from the primary's stored
  // staffing); any other model keeps the harness's own line. Never the owner's Opus words elsewhere.
  const { said, staffingSaid } = saidForCatalogPick(strongPick, ownerCtmDir, 'fair-compare probe');
  await driver.setStaffing({ role: 'tl', harness: 'claude-code', model: strongPick.model, route: strongPick.route, effort: null, said });
  // The economy tier resolves through the stored `default:claude` rung — write it on the dev Memda.
  const rung = await driver.setDefaultRung({ model: economy.model, route: economy.route });

  const lanes = [];
  const plan = [];
  if (wantEconomy) plan.push({ tier: 'economy', clone: economyClone, modelTier: 'economy', reviewPolicy: 'none' });
  if (wantStrong) plan.push({ tier: 'default', clone: strongClone, modelTier: 'default', reviewPolicy: 'none' });

  try {
    for (const spec of plan) {
      await makeProbeRepo(spec.clone, git);
      const lane = await driver.createLane({
        programId, slug: `fc-probe-${spec.tier}`, repoRoot: spec.clone, modelTier: spec.modelTier, reviewPolicy: spec.reviewPolicy,
        scopeMd: PROBE_SCOPE, sourceMd: 'Replayed task; see scope.', doneCriteria: ['Report ready with summary OK'],
      });
      await driver.setDelegatePick({ ctmSessionId: lane.leadSessionId, model: economy.model || strong.model, route: economy.route || strong.route });
      const ready = await waitProbeReady(driver, { programId, ticketId: lane.ticketId, sleep: io.sleep, now: io.now });
      const cost = await readCost({ rootCtmSessionIds: [lane.leadSessionId], usageDbPath: driver.usageDbPath, coreDbPath: driver.coreDbPath, settleMs: 3000 });
      lanes.push({ tier: spec.tier, leadModelsObserved: (cost.models && cost.models.lead) || [], usd: cost.usd, settled: cost.settled, ready });
      try { await driver.endLane({ ticketId: lane.ticketId, reason: 'probe_complete' }); } catch { /* expected: teardown never throws */ }
    }
  } finally {
    try { await driver.endProgram({ reason: 'probe_complete', outcome: PROGRAM_END_OUTCOME }); } catch { /* expected: teardown never throws */ }
  }

  return { ok: lanes.length > 0 && lanes.every((l) => l.ready), lanes, delegatePickVisible: Boolean(rung && rung.ok), staffingRoute: strongPick.staffingRoute, staffingSaid };
}

/* ------------------------------------------------------------------ *
 * preflight mode: ONE program, staffing + delegate pick, NO model call
 * ------------------------------------------------------------------ */

/**
 * `run-em --preflight`: the EM-session half of `probe --preflight`. It runs INSIDE a dev
 * CTM session (so it carries the `X-CTM-Session-Id` identity program doors require) and exercises
 * ONLY the non-spending doors: start ONE program, set the TL staffing default exactly as `run-em`
 * would, write the `default:claude` delegate rung the economy arms resolve through, read both back,
 * then end the program. It creates NO lane, launches NO lead/worker/judge and makes NO model call.
 *
 * @param {object} driver a lane driver built inside the dev session
 * @param {object} args parsed flags
 * @returns {Promise<{ok:boolean, programId:string, staffing:object|null, delegatePick:object|null, staffingRoute:object|null, staffingSaid:object|null, staffingResolved:object|null, native:boolean|null, errors:string[]}>}
 */
async function runPreflight(driver, args = {}) {
  const strong = { model: String(args['strong-model'] || ''), route: String(args['strong-route'] || '') };
  const economy = { model: String(args['economy-model'] || ''), route: String(args['economy-route'] || '') };
  const ownerCtmDir = args['owner-ctm-dir'] ? String(args['owner-ctm-dir']) : '';
  const errors = [];
  const describe = (error) => String((error && (error.code || error.message)) || error).slice(0, 300);

  let programId = '';
  let staffing = null;
  let delegatePick = null;
  let workerDelegatePick = null;
  let staffingRoute = null;
  let staffingSaid = null;
  let staffingResolved = null;
  let native = null;
  try {
    const program = await driver.startProgram({ title: 'fair-compare-preflight' });
    programId = program.programId;
  } catch (error) {
    errors.push(`program_start: ${describe(error)}`);
  }
  if (programId) {
    if (strong.model) {
      try {
        // Resolve the route from the dev instance's OWN coding catalog. A native alias
        // (`anthropic-oauth`) is never a catalog route; with SEVERAL catalog routes the pick is sent with
        // NO route (mirroring the owner's own Opus TL pick) and the door resolves it.
        const pick = await resolveStaffingRoute(driver, { harness: 'claude-code', model: strong.model, route: strong.route });
        staffingRoute = pick.staffingRoute;
        // The Opus TL pick carries the OWNER's own words; any other model keeps the
        // harness's own line (the owner's Opus words are never attached to another model). The
        // fallback is TL_STAFFING_SAID, exactly what the real run passes (run-em `run()`), so the
        // preflight's Opus pick is byte-for-byte the one the run makes.
        const resolved = saidForCatalogPick(pick, ownerCtmDir, TL_STAFFING_SAID);
        staffingSaid = resolved.staffingSaid;
        await driver.setStaffing({ role: 'tl', harness: 'claude-code', model: pick.model, route: pick.route, effort: null, said: resolved.said });
        // Read the written entry back. The stored route is what the door resolved; a
        // null/absent route is the owner's own no-route pick (native). A NON-native route is reported.
        staffing = await driver.readStaffing();
        const entry = staffing && staffing.staffing && staffing.staffing.tl && staffing.staffing.tl['claude-code'];
        staffingResolved = entry ? { model: entry.model, effort: entry.effort == null ? null : entry.effort, route: entry.route || null } : null;
        native = staffingResolved ? NATIVE_ROUTES.has(String(staffingResolved.route || '')) : null;
        if (staffingResolved && native === false) errors.push(`staffing_route_not_native: ${staffingResolved.route}`);
      } catch (error) {
        errors.push(`staffing: ${describe(error)}`);
      }
    }
    if (economy.model) {
      try {
        await driver.setDefaultRung({ model: economy.model, route: economy.route });
        delegatePick = await driver.readDelegatePick({ ctmSessionId: driver.emSessionId, agent: 'claude' });
        const effective = (delegatePick && delegatePick.effective) || null;
        const matches = Boolean(effective)
          && String(effective.model || '') === economy.model
          && (!economy.route || String(effective.route_id || '') === economy.route);
        if (!matches) errors.push(`delegate_pick: read-back did not report the written default rung (${JSON.stringify(effective)})`);
      } catch (error) {
        errors.push(`delegate_pick: ${describe(error)}`);
      }
    }
    // OO runs OPUS workers and OL runs deepseek workers, so the preflight must also
    // exercise the SESSION-scoped worker pick the runner writes for an OO lane — a model it never
    // picked. This is the SAME door `runner.js#runTask` uses per arm
    // (`setDelegatePick({ctmSessionId: lane.leadSessionId, ...models.worker})`), on the preflight's own EM
    // session, read back. The Opus TL staffing pick above already carries the staffing directive; this
    // worker pick is the model-level preference, so a door refusal (e.g. a 409) is reported VERBATIM here.
    if (strong.model) {
      try {
        workerDelegatePick = await driver.setDelegatePick({ ctmSessionId: driver.emSessionId, model: strong.model, route: strong.route });
        const effective = (workerDelegatePick && workerDelegatePick.effective) || null;
        const visible = Boolean(effective) && String(effective.model || '') === strong.model;
        if (!visible) errors.push(`worker_delegate_pick: read-back did not report the written Opus pick (${JSON.stringify(effective)})`);
      } catch (error) {
        errors.push(`worker_delegate_pick: ${describe(error)}`);
      }
    }
    try {
      await driver.endProgram({ reason: 'preflight_complete', outcome: PROGRAM_END_OUTCOME });
    } catch (error) {
      errors.push(`program_end: ${describe(error)}`);
    }
  }
  return { ok: errors.length === 0, programId, staffing, delegatePick, workerDelegatePick, staffingRoute, staffingSaid, staffingResolved, native, errors };
}

/* ------------------------------------------------------------------ *
 * run
 * ------------------------------------------------------------------ */

async function run(argv = [], io = {}) {
  const args = parseArgs(argv);
  const stateRoot = args['state-root'] ? String(args['state-root']) : defaultStateRoot();
  const emDone = args['em-done']
    ? String(args['em-done'])
    : path.join(stateRoot, 'fair-compare', String(args['run-id'] || 'run'), 'em-done.json');

  const finish = (json) => { try { writeJson(emDone, json); } catch { /* expected: the outer process polls, best-effort write */ } return { exitCode: json.ok ? 0 : 1, json }; };

  const token = flags.strFlag('MEMDA_CTM_TOKEN', '');
  const emSessionId = flags.strFlag('CTM_SESSION_ID', '');
  if (!token || !emSessionId) {
    return finish({ ok: false, error: 'not_inside_ctm_session', detail: 'MEMDA_CTM_TOKEN/CTM_SESSION_ID are absent; run-em must run inside a dev CTM session' });
  }

  const devPort = num(args['dev-port'], 0);
  if (!devPort) return finish({ ok: false, error: 'missing_dev_port' });

  const driver = createLaneDriver({
    ctmPort: devPort, token, emSessionId, dataDir: args['data-dir'] ? String(args['data-dir']) : '',
    fetch: io.fetch || fetch, WebSocket: io.WebSocket, log: io.write || (() => {}),
    // The runner reads the CLI version off this driver (`runner.js` → `deps.driver.claudeVersion()`), and
    // the EM is the only production `runTask` caller, so the resolver is injected HERE rather than
    // required inside dev-driver.js: the driver must not statically reach lib/create/resolve-launch-params
    // (its launch/session/db closure is a reach-ratchet hub).
    deps: { claudeCliVersion: () => require('../../../lib/create/resolve-launch-params').claudeCliVersion() },
  });

  try {
    if (args.probe) {
      const json = await runProbe(driver, args, io);
      return finish(json);
    }
    if (args.preflight) {
      const json = await runPreflight(driver, args);
      return finish(json);
    }

    // Refuse an unknown/empty arm subset BEFORE any file read or lane.
    const chosen = resolveArms(args);
    if (!chosen.ok) return finish({ ok: false, error: chosen.error, detail: chosen.detail });

    const runRoot = path.join(stateRoot, 'fair-compare', String(args['run-id']));
    const hiddenRoot = path.join(stateRoot, 'fair-compare-hidden', String(args['run-id']));
    const runConfig = JSON.parse(fs.readFileSync(path.join(runRoot, 'run.json'), 'utf8'));
    const allTasks = (runConfig.tasks || []).map((taskId) => {
      const dir = path.join(hiddenRoot, 'tasks', taskId);
      return { task: JSON.parse(fs.readFileSync(path.join(dir, 'task.json'), 'utf8')), briefText: fs.readFileSync(path.join(dir, 'brief.md'), 'utf8') };
    });
    // fair-compare (test-only) `--force-t4` / `--task`: the outer CLI validates the flag and forwards
    // `--task <id>`; the EM must HONOUR it (it was inert before — the CLI parsed the flags but the dev
    // path ran every task). The same `unknown_task` refusal as the CLI, so the two agree.
    const tasks = filterTasks(allTasks, args.task);
    if (args.task && !tasks.length) return finish({ ok: false, error: 'unknown_task', detail: String(args.task) });
    const git = makeGit();
    const caps = {
      concurrency: num(args.concurrency, 3),
      totalUsd: num(args['cap-usd'], 0),
      runUsd: num(args['run-cap-usd'], 15),
      runWallMs: num(args['run-wall-ms'], 28800000),
      effort: args.effort !== undefined ? args.effort : null,
    };
    // Resolve the TL `said` ONCE for the run manifest. The Opus strong pick carries the
    // OWNER's own words (read from the primary's stored staffing via `--owner-ctm-dir`); any other model
    // keeps the harness's own line (TL_STAFFING_SAID). Refuses (no fallback) if the Opus words are
    // unreadable — the run never launches on invented words.
    const ownerCtmDir = args['owner-ctm-dir'] ? String(args['owner-ctm-dir']) : '';
    const strongModel = (runConfig.models && runConfig.models.strong) || {};
    let staffingSaid = null;
    let tlSaid = TL_STAFFING_SAID;
    if (strongModel.model) {
      const strongPick = await resolveStaffingRoute(driver, { harness: 'claude-code', model: strongModel.model, route: strongModel.route });
      const resolved = saidForCatalogPick(strongPick, ownerCtmDir, TL_STAFFING_SAID);
      tlSaid = resolved.said;
      staffingSaid = resolved.staffingSaid;
    }
    const deps = {
      driver,
      git,
      replay: require('./replay-repo'),
      depsSourceRoot: repoRootFromHere(),
      clock: () => Date.now(),
      sleep: (ms) => new Promise((resolve) => { setTimeout(resolve, ms); }),
      readCost: (window) => readCost({ ...window, usageDbPath: driver.usageDbPath, coreDbPath: driver.coreDbPath, settleMs: 3000 }),
      spentSoFar: () => spentSoFar(runRoot),
      // The per-attempt dev-ledger snapshot dir the OUTER process passes down, recorded on
      // every RunRecord so `report --replay`/`recost` read this record's own attempt.
      ledgersDir: args['ledgers-dir'] ? String(args['ledgers-dir']) : null,
      log: io.write || (() => {}),
      // The runner writes the TL staffing with this `said` (the staffing directive for the Opus pick).
      tlSaid,
    };
    try { writeArmsManifest(runRoot, chosen.arms, 'run-em'); } catch { /* expected: the run dir is written by the outer process */ }
    let count = 0;
    // The run JSON totals the transient-read retries every record already carries, so a run's
    // dev-CTM flakiness is visible in `em-done.json` (and in the outer run's own `em` block).
    let emRetries = 0;
    // `--rerun <taskId:arm,...>|<arm,...>` — the arms this run must REPLAY even though a
    // final record already exists on disk (`runner.js#runTask`'s own gate). Without it every final
    // record is kept as-is, which is exactly what a partial rerun wants; it was only honoured by the
    // in-process fake path before, so the dev path silently replayed everything.
    const rerunArms = args.rerun ? String(args.rerun).split(',').map((s) => s.trim()).filter(Boolean) : undefined;
    // fair-compare (test-only) `--force-t4`: forwarded verbatim by the outer CLI as `--force-t4`; the
    // EM hands it to `runTask`, which seeds the DL lane's phantom T4 row (bin/lib/fair-compare/force-t4.js).
    const forceT4 = Boolean(args['force-t4']);
    for (const { task, briefText } of tasks) {
      const recs = await runTask({ task, runRoot, hiddenRoot, runConfig, arms: chosen.arms, seed: runConfig.seed, caps, deps, briefText, rerunArms, forceT4 });
      count += recs.length;
      emRetries += recs.reduce((total, rec) => total + (Number(rec.emRetries) || 0), 0);
    }
    return finish({ ok: true, records: count, emRetries, staffingSaid, arms: chosen.arms, rerun: rerunArms || [] });
  } catch (error) {
    return finish({ ok: false, error: String((error && error.code) || 'run_em_failed'), detail: String((error && error.message) || error).slice(0, 400) });
  } finally {
    try { driver.close && driver.close(); } catch { /* expected: already closed */ }
  }
}

module.exports = { run, parseArgs, runProbe, runPreflight, waitProbeReady, PROBE_SCOPE };
