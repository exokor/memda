'use strict';

// `fair-compare probe` — the ONE permitted end-to-end spend proof. It now
// drives the REAL lane path: start a throwaway dev CTM, seed the economy route, write the
// `default:claude` delegate rung, then launch ONE dev session running `fair-compare run-em --probe`
// whose process is the EM. That EM starts one program, sets staffing, creates ONE `default`-tier lane
// and ONE `economy`-tier lane in two temp clones (outside the tools checkout) with a one-line "report
// ready, make no changes" scope, waits for both ready reports, reads cost for both, ends both lanes and
// the program, and writes its JSON to em-done.json. This outer process only waits for that file and
// stops the dev instance; nothing is committed, landed or reported anywhere.
//
//   fair-compare probe --seed-route <providerId> --strong-model <id> --strong-route <r>
//                      --economy-model <id> --economy-route <r>
//
// fix-up 6 `probe --preflight` (NO SPEND, $0): the same dev-instance shape, but the EM session runs
// `run-em --preflight`, which only starts ONE program, sets the TL staffing, writes the
// `default:claude` delegate rung, reads both back and ends the program — NO lane, NO lead/worker/judge,
// NO model call. The outer process additionally: (a) starts the dev instance in `--mode reuse` (dev.sh
// `--reuse --live-network`; the sibling lane's no-snapshot shape) by default, and (b) checks that each
// of `--seed-route`/`--strong-route`/`--economy-route` resolves on the dev instance (read-only route
// feed) and that the usage ledger grew by ZERO rows. Exit 0 only when every step passed.
//
//   fair-compare probe --preflight [--mode reuse|fresh] --seed-route <providerId>
//                      --strong-model <id> --strong-route <r> --economy-model <id> --economy-route <r>
//
// Model ids arrive on the CLI only (interfaces.md: no model/session/machine/path literal in code).

const os = require('node:os');
const path = require('node:path');
const fs = require('node:fs');
const { DatabaseSync } = require('node:sqlite');

const { binScript } = require('@memda/shared/repo-root');
const ab = require('../../worker-context-ab');
const { startDevInstance, readDevRoutes, routePresent, primaryDataDir, MODE_REUSE, MODE_FRESH } = require('./dev-instance');
const { createLaneDriver, NATIVE_ROUTES } = require('./dev-driver');
const { waitForEmDone } = require('./cmd-run');

const PROBE_TIMEOUT_MS = 1_800_000;
const PROBE_POLL_MS = 5_000;
/** The preflight makes no model call, so it needs only the dev boot + a handful of loopback reads. */
const PREFLIGHT_TIMEOUT_MS = 600_000;

/** The module the EM session runs (repo-root tools/fair-compare.js). */
function cliPath() {
  return binScript('fair-compare.js', __dirname);
}

/** Parse `--flag value` / `--flag=value` / bare `--flag` (bare flags become true; cmd-run's parser). */
function parseArgs(argv = []) {
  const out = {};
  for (let i = 0; i < argv.length; i += 1) {
    const tok = argv[i];
    if (typeof tok !== 'string' || !tok.startsWith('--')) continue;
    const eq = tok.indexOf('=');
    if (eq !== -1) {
      out[tok.slice(2, eq)] = tok.slice(eq + 1);
    } else if (i + 1 < argv.length && !String(argv[i + 1]).startsWith('--')) {
      out[tok.slice(2)] = argv[i + 1];
      i += 1;
    } else {
      out[tok.slice(2)] = true;
    }
  }
  return out;
}

/**
 * Count the rows in a dev instance's usage ledger, READ-ONLY (`<dataDir>/usage.db` `usage_calls`, the
 * table cost.js reads). A missing db/table is 0 — a dev instance that has not written a call simply
 * has none. Never writes, never migrates.
 *
 * @param {string} dataDir the dev instance's data dir
 * @param {{openDb?:Function}} [opts] `openDb` is the injectable opener (default `node:sqlite`)
 * @returns {number}
 */
function countUsageRows(dataDir, opts = {}) {
  if (!dataDir) return 0;
  const file = path.join(dataDir, 'usage.db');
  const open = opts.openDb || ((f) => new DatabaseSync(f, { readOnly: true, fileMustExist: true }));
  let db = null;
  try { db = open(file); } catch { return 0; /* expected: no usage.db yet */ }
  try {
    const row = db.prepare('SELECT COUNT(*) AS n FROM usage_calls').get();
    return Number(row && row.n) || 0;
  } catch {
    return 0; // expected: no usage_calls table yet
  } finally {
    try { db.close(); } catch { /* expected: a close failure never masks the count */ }
  }
}

/** The route ids the preflight checks, de-duplicated and non-empty. */
function preflightRouteIds({ seedRoute, strong, economy }) {
  const ids = [seedRoute, strong.route, economy.route].map((id) => String(id || '')).filter(Boolean);
  return [...new Set(ids)];
}

/**
 * `probe --preflight` — start a dev instance (reuse by default), check the routes resolve, run ONE
 * no-spend EM preflight, and assert the usage ledger grew by zero rows. Never launches a lane.
 *
 * @param {object} args parsed flags
 * @param {object} io injection seams: {fetch, WebSocket, write, env, worktreeRoot, sleep, now,
 *   openUsageDb, deps}
 * @returns {Promise<{exitCode:number, json:object}>}
 */
async function runPreflight(args, io = {}) {
  const now = io.now || Date.now;
  const started = now();
  const mode = args.mode ? String(args.mode) : MODE_REUSE;
  const seedRoute = args['seed-route'] ? String(args['seed-route']) : '';
  const strong = { model: String(args['strong-model'] || ''), route: String(args['strong-route'] || '') };
  const economy = { model: String(args['economy-model'] || ''), route: String(args['economy-route'] || '') };
  const fetchImpl = io.fetch || fetch;
  const WebSocketImpl = io.WebSocket || undefined;
  const write = typeof io.write === 'function' ? io.write : () => {};
  const probeRoot = args['probe-root'] ? String(args['probe-root']) : fs.mkdtempSync(path.join(os.tmpdir(), 'fair-compare-preflight-'));
  const emDone = path.join(probeRoot, 'em-done.json');
  // fix-up 8 (C): capture the dev instance's own stdout+stderr to a file under the probe's scratch
  // root and surface its path as `devLog`, so a refusal can be diagnosed from the run itself instead
  // of a throwaway reproduction. `deps.logStream` already exists on startDevInstance (fix-up 7).
  const devLog = path.join(probeRoot, 'dev.log');
  let logStream = io.devLogStream || null;
  if (!logStream) {
    try { logStream = fs.createWriteStream(devLog, { flags: 'a' }); } catch { logStream = null; /* expected: the path is surfaced either way */ }
  }

  const errors = [];
  const routes = [];
  let dev = null;
  let driver = null;
  let em = null;
  let usageRowsAdded = 0;

  const result = (ok) => ({
    ok,
    mode,
    ctmPort: 'dev',
    routes,
    staffing: (em && em.staffing) || null,
    delegatePick: (em && em.delegatePick) || null,
    // fix-up 16: the Opus session-scoped WORKER pick OO/OL need (the default rung above is the
    // economy pick; this is the strong-model pick the corpus run never made).
    workerDelegatePick: (em && em.workerDelegatePick) || null,
    // fix-up 9 (D1): the route substitution the EM made (null when the asked route was a catalog route).
    staffingRoute: (em && em.staffingRoute) || null,
    // The stored staffing words the pick was written with (null for a non-Opus pick).
    staffingSaid: (em && em.staffingSaid) || null,
    // fix-up 9 (E2): the entry the door stored (its resolved route) and whether it launches natively.
    staffingResolved: (em && em.staffingResolved) || null,
    native: em && em.native !== undefined ? em.native : null,
    usageRowsAdded,
    devLog,
    elapsedMs: now() - started,
    errors,
  });

  try {
    const devDeps = { fetchImpl, log: write, sleep: io.sleep, now: io.now, ...(io.deps || {}) };
    if (logStream && !devDeps.logStream) devDeps.logStream = logStream;
    dev = await startDevInstance({
      mode,
      worktreeRoot: io.worktreeRoot,
      // A `fresh` instance has empty databases, so it needs the seeded route; a `reuse` instance's own
      // snapshot supplies its routes and the harness writes NOTHING into it.
      seedRouteProviderId: mode === MODE_FRESH ? seedRoute : '',
      env: io.env || {},
      deps: devDeps,
    });

    const usageBefore = countUsageRows(dev.dataDir, { openDb: io.openUsageDb });

    // (a) every requested route resolves on the dev instance (read-only feed), and lists the model
    //     when the feed's deployment metadata says so.
    const ids = preflightRouteIds({ seedRoute, strong, economy });
    let feed = [];
    try {
      feed = await readDevRoutes(dev.ctmPort, { memdaPort: dev.memdaPort, fetchImpl });
    } catch (error) {
      errors.push(`route_feed: ${String((error && error.message) || error).slice(0, 200)}`);
    }
    for (const id of ids) {
      const entry = (Array.isArray(feed) ? feed : []).find((route) => route && String(route.id) === id) || null;
      // A proxy route resolves from the feed; a native alias (e.g. the OAuth native lead) resolves
      // natively and carries no feed row.
      const native = NATIVE_ROUTES.has(id);
      const present = native || routePresent(feed, id);
      const model = id === strong.route ? strong.model : (id === economy.route ? economy.model : '');
      routes.push({
        id,
        present,
        ...(native ? { native: true } : {}),
        ...(entry && model ? { model, servesModel: ab.routeListsModel(entry, model) } : {}),
      });
      if (!present) errors.push(`route_missing: "${id}" is not in the dev instance's route feed`);
    }

    // (b) ONE EM session running `run-em --preflight` (program + staffing + pick only; no lanes).
    driver = createLaneDriver({ ctmPort: dev.ctmPort, token: dev.token, dataDir: dev.dataDir, fetch: fetchImpl, WebSocket: WebSocketImpl, log: write });
    // fix-up 9 (E1): the OUTER process resolves the PRIMARY CTM data dir and passes it down; the EM
    // session inherits `CTM_DATA_DIR=<devDir>`, so it must never resolve the primary dir from its own env.
    const ownerCtmDir = primaryDataDir({ ...process.env, ...(io.env || {}) });
    const emArgs = [
      cliPath(), 'run-em', '--dev-port', String(dev.ctmPort), '--data-dir', dev.dataDir, '--preflight',
      '--em-done', emDone,
      '--strong-model', strong.model, '--strong-route', strong.route,
      '--economy-model', economy.model, '--economy-route', economy.route,
      '--owner-ctm-dir', ownerCtmDir,
    ];
    await driver.openSession({ cwd: probeRoot, cmd: 'node', args: emArgs, label: 'fair-compare preflight-em' });
    em = await waitForEmDone(emDone, { timeoutMs: PREFLIGHT_TIMEOUT_MS, pollMs: PROBE_POLL_MS, sleep: io.sleep, now: io.now });
    if (!em) errors.push(`preflight_timeout: no em-done.json within ${PREFLIGHT_TIMEOUT_MS} ms`);
    else if (em.ok === false) errors.push(`preflight_em: ${JSON.stringify(em.errors || em.error || 'failed')}`);

    // (c) the dev instance's usage ledger grew by ZERO rows since the preflight began.
    const usageAfter = countUsageRows(dev.dataDir, { openDb: io.openUsageDb });
    usageRowsAdded = usageAfter - usageBefore;
    if (usageRowsAdded !== 0) errors.push(`usage_rows_added: ${usageRowsAdded} (expected 0)`);

    return { exitCode: errors.length === 0 ? 0 : 1, json: result(errors.length === 0) };
  } catch (error) {
    errors.push(String((error && error.code) || (error && error.message) || error).slice(0, 300));
    return { exitCode: 1, json: result(false) };
  } finally {
    if (driver && typeof driver.close === 'function') { try { driver.close(); } catch { /* expected: already closed */ } }
    if (dev) { try { await dev.stop(); } catch { /* expected: teardown never throws */ } }
    // The devLog file survives for the operator (the dev data dir does not); close the writer we own.
    if (logStream && typeof logStream.end === 'function') { try { logStream.end(); } catch { /* expected: already ended */ } }
  }
}

/**
 * @param {string[]} argv the args after the `probe` subcommand
 * @param {{fetch?:Function, WebSocket?:Function, worktreeRoot?:string, sleep?:Function, now?:Function, write?:Function}} [io]
 * @returns {Promise<{exitCode:number, json:object}>}
 */
async function run(argv = [], io = {}) {
  const args = parseArgs(argv);
  if (args.preflight) return runPreflight(args, io);

  const seedRoute = args['seed-route'] ? String(args['seed-route']) : '';
  const strong = { model: String(args['strong-model'] || ''), route: String(args['strong-route'] || '') };
  const economy = { model: String(args['economy-model'] || ''), route: String(args['economy-route'] || '') };
  if (!seedRoute || (!strong.model && !economy.model)) {
    return { exitCode: 1, json: { ok: false, error: 'missing_flags', detail: 'need --seed-route and at least one of --strong-model / --economy-model (with their routes)' } };
  }

  const fetchImpl = io.fetch || fetch;
  const WebSocketImpl = io.WebSocket || undefined;
  const write = typeof io.write === 'function' ? io.write : () => {};
  const probeRoot = args['probe-root'] ? String(args['probe-root']) : fs.mkdtempSync(path.join(os.tmpdir(), 'fair-compare-probe-'));
  const emDone = path.join(probeRoot, 'em-done.json');

  let dev = null;
  let driver = null;
  try {
    dev = await startDevInstance({
      worktreeRoot: io.worktreeRoot, seedRouteProviderId: seedRoute, env: io.env || {},
      deps: { fetchImpl, log: write, sleep: io.sleep, now: io.now },
    });
    driver = createLaneDriver({ ctmPort: dev.ctmPort, token: dev.token, dataDir: dev.dataDir, fetch: fetchImpl, WebSocket: WebSocketImpl, log: write });
    // The economy tier resolves through the stored `default:claude` rung.
    if (economy.model) await driver.setDefaultRung({ model: economy.model, route: economy.route });

    const emArgs = [
      cliPath(), 'run-em', '--dev-port', String(dev.ctmPort), '--data-dir', dev.dataDir, '--probe',
      '--em-done', emDone, '--probe-root', probeRoot,
      '--strong-model', strong.model, '--strong-route', strong.route,
      '--economy-model', economy.model, '--economy-route', economy.route,
      '--owner-ctm-dir', primaryDataDir({ ...process.env, ...(io.env || {}) }),
    ];
    await driver.openSession({ cwd: probeRoot, cmd: 'node', args: emArgs, label: 'fair-compare probe-em' });

    const done = await waitForEmDone(emDone, { timeoutMs: PROBE_TIMEOUT_MS, pollMs: PROBE_POLL_MS, sleep: io.sleep, now: io.now });
    if (!done) return { exitCode: 1, json: { ok: false, error: 'probe_timeout', detail: `no em-done.json within ${PROBE_TIMEOUT_MS} ms` } };
    return { exitCode: done.ok ? 0 : 1, json: done };
  } catch (error) {
    return { exitCode: 1, json: { ok: false, error: String((error && error.code) || 'probe_failed'), detail: String((error && error.message) || error).slice(0, 400) } };
  } finally {
    if (driver && typeof driver.close === 'function') { try { driver.close(); } catch { /* expected: already closed */ } }
    if (dev) { try { await dev.stop(); } catch { /* expected: teardown never throws */ } }
  }
}

module.exports = { run, runPreflight, parseArgs, cliPath, countUsageRows, preflightRouteIds, PROBE_TIMEOUT_MS, PREFLIGHT_TIMEOUT_MS };
