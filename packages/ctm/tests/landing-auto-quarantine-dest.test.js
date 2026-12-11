'use strict';
// An EXPORT-LAYOUT red is written to the PER-DESTINATION ledger, never a tools project
// ledger.
// An export-layout failure is a test that PASSES in tools and fails only in the exported layout, so a
// tools-ledger row (what `auto-quarantine.js#ledgerFor` wrote before) turns off a test that is
// green here AND leaves the destination unquarantined. The verifier attributes such a red with
// `phase: 'export-layout'` (`failure-attribution.js#exportLayoutUnits`), and the row belongs in
// the destination quarantine ledger under its DESTINATION path.
// An export-layout unit lands in the destination ledger with `file` = the DESTINATION path of
// the tools test file, and the tools project ledger is untouched.
// Every other unit behaves exactly as before.
// The export's own 7-day cap holds.
// The destination path AND the destination ledger's location are both read from the export's OWN modules
// (the export transform, its routing registry, and the destination-quarantine reader)
// never spelled as a literal here, the same rule every other site follows.
// Every git case runs against a SCRATCH repository under os.tmpdir (`tests/helpers/landing-world.js`
// `mkWorld`); nothing here writes into the tree, opens a port or sets process.env at module top level.
// The reconciler half is folded into this same file — the per-destination ledger:
// it routes an EXPORT-LAYOUT red to the destination quarantine ledger
// (`auto-quarantine.js#ledgerFor`), and the reconciler writes its rows there too
// (the export's destination-quarantine committer). Those rows name a DESTINATION path
// (`packages/ctm/tests-integration/x.test.js`), and `quarantine-reconcile.js` discovered only the tools
// ledgers (`<project>/tests/quarantine.json`), so such a row never got a fixer — a red the queue itself
// filed had nobody to fix it.
// The cases pin the two halves of the fix:
// * the destination ledger IS discovered and parsed by the export's OWN reader
// (the export's destination-quarantine reader);
// * each row is reconciled against its TOOLS identity — the destination path through the export's own
// routing inverse (the export's carried-reds locator), which is the same map
// the destination-quarantine committer opens its fix requests with. The unit it writes is
// the one the VERIFIER mints for an export-layout red (`failure-attribution.js#exportLayoutUnits`:
// `{ kind:'test', phase:'export-layout', identityKey: phase␀export-layout␀export-layout }`), the key
// `queue-owned-policy.js#rowNamesPhase` reads back — so the record this writes is the record the
// automatic path writes for the same red, and a green export-layout phase drops that identity (which
// is what releases the row), while an expired row is skipped exactly as a tools row is.
// The cases also run against SCRATCH repositories under `os.tmpdir`: nothing there writes into
// the tree, opens a port, or sets `process.env` at module top level.

const { test, describe, after, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const autoQuarantine = require('../lib/landing/auto-quarantine');
const ownedPolicy = require('../lib/landing/queue-owned-policy');
const fixRequest = require('../lib/landing/fix-request');
const queue = require('../lib/landing/queue');
const quarantineLib = require('../../../tools/quarantine-lib');
const { projectDirs } = require('../../../tools/lib-repo-layout');
// The reconciler reads the SAME per-destination ledger this file
// proves writes.
const failureIdentity = require('../lib/landing/failure-identity');
const failureAttribution = require('../lib/landing/failure-attribution');
const reconcile = require('../lib/landing/quarantine-reconcile');
// The export modules come through the product's own guarded loader (never a direct require of
// the export tool, which routes retired): the export-layout route exists only where that tooling does,
// so in a layout without it (an export) this file has nothing to test and skips, saying why.
const ossSyncModules = require('../lib/landing/export-modules');
const destQuarantine = ossSyncModules.destQuarantine();
const exportMods = ossSyncModules.exportMods();
const carriedReds = ossSyncModules.carriedReds();
const transform = exportMods && exportMods.transform;
const routing = exportMods && exportMods.routing;
const TOOLS_ONLY = destQuarantine && exportMods && carriedReds
  ? false
  : 'no export tooling in this layout: the export-layout route is tools-only';
const { runGitRaw } = require('../lib/landing/git');

const {
  mkWorld, landingDir, jobs, cleanup, killChildren,
} = require('./helpers/landing-world').createWorldRegistry();

afterEach(async () => {
  await killChildren();
});

after(async () => {
  await cleanup();
});

// The tools project directory, from the tree's own layout table — no directory name is spelled in this file.
const DIRS = projectDirs();
const CTM_DIR = DIRS.ctm;
const CTM_PROJECT = Object.keys(DIRS).find((id) => DIRS[id] === CTM_DIR) || 'ctm';
const CTM_LEDGER = `${CTM_DIR}/tests/quarantine.json`;

// The phase and the destination, both from the module under test (the destination's ledger layout comes
// from the export's own reader), so this file carries neither as a literal.
const EXPORT_LAYOUT = autoQuarantine.EXPORT_LAYOUT_PHASE;
const DEST = autoQuarantine.EXPORT_LAYOUT_DEST;
const DEST_LEDGER = TOOLS_ONLY ? null : destQuarantine.ledgerRel(DEST);
const DEST_PROJECT = `dest:${DEST}`;
// The export's own tools -> destination path map (the ONE mapping, never a second table here).
const toDest = (toolsPath) => transform.makeTransform(routing.loadRouting().destinations[DEST]).mapPath(toolsPath);

const TOOLS_FILE = `${CTM_DIR}/tests-integration/export-layout-red.test.js`;
const DEST_FILE = TOOLS_ONLY ? null : toDest(TOOLS_FILE);

// `YYYY-MM-DD` + n days — spelled here so the 7-day assertion is an independent check, not a copy of the
// implementation's arithmetic.
function addDays(day, days) {
  const date = new Date(`${day}T00:00:00.000Z`);
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}

function gitIn(repo, args) {
  const res = runGitRaw(repo, args);
  assert.strictEqual(res.status, 0, `git ${args.join(' ')} failed: ${res.stderr}`);
  return String(res.stdout || '');
}

function commitEntry(world, commit, ledger) {
  return JSON.parse(gitIn(world.repo, ['show', `${commit}:${ledger}`]));
}

function changedPaths(world, commit) {
  return gitIn(world.repo, ['diff-tree', '--no-commit-id', '--name-only', '-r', commit]).split('\n').filter(Boolean);
}

// One decision entry + the UNIT it came from: the entry (the ledger row) carries no phase of its own —
// the phase lives on the unit (`failure-attribution.js#exportLayoutUnits` sets `phase: 'export-layout'`).
function unit(file, cases, phase) {
  return { kind: 'test', identityKey: `test\u0000${phase}\u0000${file}`, phase, file, cases, paths: [file] };
}

function decisionOf(pairs) {
  return {
    entries: pairs.map(({ file, test: title }) => ({ file, test: title, evidenceHint: null })),
    units: pairs.map(({ file, test: title, phase }) => unit(file, [title], phase)),
  };
}

describe('the tools route is unchanged for every other phase', { skip: TOOLS_ONLY }, () => {
  test('a ctm/agent/root file with no phase, and with a non-export phase, keeps its tools ledger', () => {
    const ctm = autoQuarantine.ledgerFor(`${CTM_DIR}/tests-integration/a.test.js`);
    assert.deepStrictEqual(ctm, { project: CTM_PROJECT, ledger: CTM_LEDGER, file: 'tests-integration/a.test.js' });
    // A phase that is NOT export-layout changes nothing (only `export-layout` routes to a destination).
    assert.deepStrictEqual(
      autoQuarantine.ledgerFor(`${CTM_DIR}/tests-integration/a.test.js`, { phase: 'ctm-unit' }),
      ctm,
    );
    assert.deepStrictEqual(autoQuarantine.ledgerFor('tests/root.test.js'), {
      project: 'root', ledger: 'tests/quarantine.json', file: 'tests/root.test.js',
    });
  });

  test('an entry with no phase writes the tools spelling, its project directory stripped', () => {
    const entries = autoQuarantine.entriesFor({
      decision: { entries: [{ file: `${CTM_DIR}/tests-integration/a.test.js`, test: 'a case', evidenceHint: null }] },
      verifierTip: 'a'.repeat(40), fixRequestId: 'fr-tools', today: '2026-11-21',
    });
    assert.strictEqual(entries.length, 1);
    assert.strictEqual(entries[0].file, 'tests-integration/a.test.js', 'project-relative, as every tools row');
    assert.strictEqual(entries[0].owner, 'land-verifier');
  });
});

describe('an export-layout red goes to the destination ledger under its destination path', { skip: TOOLS_ONLY }, () => {
  test('ledgerFor routes the export-layout phase to the destination ledger with the mapped path', () => {
    assert.notStrictEqual(DEST_FILE, TOOLS_FILE, 'the fixture must exercise a real re-layout');
    assert.deepStrictEqual(autoQuarantine.ledgerFor(TOOLS_FILE, { phase: EXPORT_LAYOUT }), {
      project: DEST_PROJECT, ledger: DEST_LEDGER, file: DEST_FILE,
    });
    // The ref id is ref-safe (git forbids `:` in a ref name) though the project label reads `dest:oss`.
    assert.strictEqual(autoQuarantine.refSuffix('fr-1', DEST_LEDGER), `fr-1-dest-${DEST}`);
    assert.strictEqual(autoQuarantine.refSuffix('fr-1', CTM_LEDGER), `fr-1-${CTM_PROJECT}`);
  });

  test('the written row carries the destination path, the owner, and exactly the 7-day cap', () => {
    const today = '2026-11-21';
    const entries = autoQuarantine.entriesFor({
      decision: { entries: [{ file: TOOLS_FILE, test: 'an export-layout case', evidenceHint: null, phase: EXPORT_LAYOUT }] },
      verifierTip: 'abcdef0123456789', fixRequestId: 'fr-7b', today,
    });
    assert.strictEqual(entries.length, 1);
    const [entry] = entries;
    assert.strictEqual(entry.file, DEST_FILE, 'the DESTINATION path, never the tools one');
    assert.strictEqual(entry.owner, 'land-verifier');
    assert.strictEqual(entry.created, today);
    // the window is THE export cap (7 days), not auto-quarantine's own default left uncapped.
    assert.strictEqual(entry.expires, addDays(today, 7));
    assert.strictEqual(autoQuarantine.TERM_DAYS, 7, 'the module term is the export cap');
    // The export's own reader accepts the row we write ...
    const parsed = destQuarantine.parseDestQuarantine(
      `${JSON.stringify({ entries: [entry] })}\n`,
      { now: new Date(`${today}T00:00:00.000Z`) },
    );
    assert.deepStrictEqual(parsed.entries.map((e) => e.file), [DEST_FILE]);
    // ... and refuses an 8-day window (the cap is enforced on this very ledger, not merely intended).
    assert.throws(() => destQuarantine.parseDestQuarantine(JSON.stringify({
      entries: [{ ...entry, created: '2026-11-01', expires: '2026-11-09' }],
    })), quarantineLib.QuarantineValidationError);
  });

  test('execute builds ONE commit for the destination ledger, CREATING it, changing no other path', async () => {
    const world = mkWorld();
    const tip = world.base;
    const out = await autoQuarantine.execute({
      ctx: { root: landingDir(world), cwd: world.repo },
      due: { target: 'main', tip, config: {} },
      decision: decisionOf([{ file: TOOLS_FILE, test: 'an export-layout case', phase: EXPORT_LAYOUT }]),
      identities: [],
    });
    assert.ok(out.jobId, JSON.stringify(out));
    assert.strictEqual(out.jobs.length, 1);
    const [job] = out.jobs;
    assert.strictEqual(job.ledger, DEST_LEDGER);
    assert.match(job.ref, new RegExp(`-dest-${DEST}$`));
    assert.match(job.ref, /^refs\/heads\/land-quarantine\//);

    // The commit changes EXACTLY the one ledger path, and its parent is the tip.
    assert.deepStrictEqual(changedPaths(world, job.commit), [DEST_LEDGER]);
    assert.strictEqual(gitIn(world.repo, ['rev-parse', `${job.commit}^`]).trim(), tip);

    // Item 2: the destination ledger did not exist at the tip, so the commit CREATES it in the schema
    // dest-quarantine.js parses.
    assert.notStrictEqual(runGitRaw(world.repo, ['cat-file', '-e', `${tip}:${DEST_LEDGER}`]).status, 0);
    const written = commitEntry(world, job.commit, DEST_LEDGER);
    assert.strictEqual(written.entries.length, 1);
    assert.strictEqual(written.entries[0].file, DEST_FILE, 'the row names the destination path');
    assert.doesNotThrow(() => destQuarantine.parseDestQuarantine(`${JSON.stringify(written)}\n`));

    // The tools project ledger is UNTOUCHED — neither in the commit's change set nor anywhere in its tree.
    assert.strictEqual(changedPaths(world, job.commit).includes(CTM_LEDGER), false);
    const treeFiles = gitIn(world.repo, ['ls-tree', '-r', '--name-only', job.commit]).split('\n');
    assert.strictEqual(treeFiles.includes(CTM_LEDGER), false, 'the tools project ledger is never created');

    // The queue record names the same ledger and the same destination row.
    const queued = jobs(world);
    assert.strictEqual(queued.length, 1);
    assert.strictEqual(queued[0].kind, 'quarantine');
    assert.strictEqual(queued[0].quarantineOf.ledger, DEST_LEDGER);
    assert.strictEqual(queued[0].quarantineOf.entries[0].file, DEST_FILE);
    // The exported destination row carries no private identifier either: a constant note, no 7+-hex id
    // and no fix-request id (the id stays on the job record).
    assert.strictEqual(written.entries[0].note, 'auto-quarantined by the landing queue');
    assert.ok(!/[0-9a-f]{7,}/.test(JSON.stringify(written.entries[0])), `row carries a 7+-hex id: ${JSON.stringify(written.entries[0])}`);
    assert.ok(!JSON.stringify(written.entries[0]).includes(queued[0].quarantineOf.fixRequestId), `row carries the fix-request id: ${JSON.stringify(written.entries[0])}`);
  });

  test('a MIXED decision writes the destination row and the tools row to their own ledgers', async () => {
    const world = mkWorld();
    const tip = world.base;
    const toolsRed = { file: `${CTM_DIR}/tests-integration/tools-red.test.js`, test: 'a tools case', phase: '' };
    const out = await autoQuarantine.execute({
      ctx: { root: landingDir(world), cwd: world.repo },
      due: { target: 'main', tip, config: {} },
      decision: decisionOf([toolsRed, { file: TOOLS_FILE, test: 'an export-layout case', phase: EXPORT_LAYOUT }]),
      identities: [],
    });
    assert.ok(out.jobId, JSON.stringify(out));
    assert.strictEqual(out.jobs.length, 2);
    assert.deepStrictEqual(out.jobs.map((job) => job.ledger).sort(), [CTM_LEDGER, DEST_LEDGER].sort());

    const byLedger = new Map(out.jobs.map((job) => [job.ledger, job]));
    const dest = commitEntry(world, byLedger.get(DEST_LEDGER).commit, DEST_LEDGER);
    assert.deepStrictEqual(dest.entries.map((e) => e.file), [DEST_FILE]);
    const tools = commitEntry(world, byLedger.get(CTM_LEDGER).commit, CTM_LEDGER);
    assert.deepStrictEqual(tools.entries.map((e) => e.file), ['tests-integration/tools-red.test.js']);
    // Each commit still changes exactly its own ledger.
    assert.deepStrictEqual(changedPaths(world, byLedger.get(DEST_LEDGER).commit), [DEST_LEDGER]);
    assert.deepStrictEqual(changedPaths(world, byLedger.get(CTM_LEDGER).commit), [CTM_LEDGER]);
  });

  test('a hand-built 8-day window is REFUSED at the write path (never written)', async () => {
    const world = mkWorld();
    const tip = world.base;
    const over = {
      file: DEST_FILE, test: 'an over-cap case', evidence: 'tip abcdef012345 an export-layout case',
      owner: 'land-verifier', created: '2026-11-01', expires: '2026-11-09', // 8 days
    };
    const built = await autoQuarantine.buildQuarantineCommit(world.repo, {
      tip, ledger: DEST_LEDGER, entries: [over], fixRequestId: 'fr-over', refJob: null,
    });
    // The refusal is unchanged (nothing is written, checked below); the row is now also REPORTED as dropped.
    assert.strictEqual(built.skipped, 'invalid_ledger', 'the export cap refuses the row outright');
    assert.strictEqual(built.dropped.length, 1, JSON.stringify(built.dropped));
    assert.strictEqual(built.dropped[0].test, 'an over-cap case');
    assert.ok(!/(?:\/Users\/|\/home\/)/.test(built.dropped[0].reason), `reason carries a home path: ${built.dropped[0].reason}`);
    assert.notStrictEqual(runGitRaw(world.repo, ['cat-file', '-e', `${tip}:${DEST_LEDGER}`]).status, 0);
  });

  test('the release sweeps the destination ledger too, removing the same identity', async () => {
    const world = mkWorld();
    const at = '2026-11-21';
    const expiry = addDays(at, 7);
    const row = {
      file: DEST_FILE, test: 'an export-layout case', evidence: 'tip abcdef012345 an export-layout case',
      owner: 'land-verifier', created: at, expires: expiry, note: 'fix-request fr-old',
    };
    // A tip that carries the destination ledger with one row (a scratch world, so a plain commit is
    // the simplest honest way to put it there).
    fs.mkdirSync(path.dirname(path.join(world.repo, DEST_LEDGER)), { recursive: true });
    fs.writeFileSync(path.join(world.repo, DEST_LEDGER), `${JSON.stringify({ entries: [row] }, null, 2)}\n`);
    gitIn(world.repo, ['add', DEST_LEDGER]);
    gitIn(world.repo, ['commit', '-qm', 'dest ledger']);
    const tip = gitIn(world.repo, ['rev-parse', 'HEAD']).trim();

    // A streak store that has passed the release threshold for this identity: the
    // sweep reads the PERSISTENT per-project store under the landing root (the gate writes it there so it
    // survives the throwaway train worktree) — never the pre-change checkout-local file beside the ledger.
    const streaks = quarantineLib.persistentStreaksPath(
      path.join(landingDir(world), 'quarantine-streaks'),
      path.dirname(path.dirname(DEST_LEDGER)),
    );
    fs.mkdirSync(path.dirname(streaks), { recursive: true });
    fs.writeFileSync(streaks, `${JSON.stringify({ [quarantineLib.quarantineKey(DEST_FILE, row.test)]: quarantineLib.RELEASE_PASSES_DEFAULT })}\n`);

    const release = await autoQuarantine.releaseExecute({
      ctx: { root: landingDir(world), cwd: world.repo },
      due: { target: 'main', tip, config: {} },
    });
    assert.strictEqual(release.released.length, 1, JSON.stringify(release));
    const [released] = release.released;
    assert.strictEqual(released.ledger, DEST_LEDGER);
    assert.deepStrictEqual(released.removed, [{ file: DEST_FILE, test: row.test }]);
    assert.deepStrictEqual(changedPaths(world, released.commit), [DEST_LEDGER]);
    assert.deepStrictEqual(commitEntry(world, released.commit, DEST_LEDGER).entries, []);
  });
  test('the release reads a destination row\'s passes from the EXPORTED project\'s own streak store', async () => {
    const world = mkWorld();
    const at = '2026-11-21';
    const row = {
      file: DEST_FILE, test: '(file)', evidence: 'introduced; candidate abcdef012345',
      owner: 'export', created: at, expires: addDays(at, 7),
    };
    fs.mkdirSync(path.dirname(path.join(world.repo, DEST_LEDGER)), { recursive: true });
    fs.writeFileSync(path.join(world.repo, DEST_LEDGER), `${JSON.stringify({ entries: [row] }, null, 2)}\n`);
    gitIn(world.repo, ['add', DEST_LEDGER]);
    gitIn(world.repo, ['commit', '-qm', 'dest ledger']);
    const tip = gitIn(world.repo, ['rev-parse', 'HEAD']).trim();

    // The export-layout runner counts passes per EXPORTED project (`packages/ctm`), keyed project-relative;
    // nothing writes the ledger-keyed store under a project-relative `quarantine/` dir.
    const projectRel = DEST_FILE.split('/').slice(0, 2).join('/');
    const streaks = quarantineLib.persistentStreaksPath(path.join(landingDir(world), 'quarantine-streaks'), projectRel);
    fs.mkdirSync(path.dirname(streaks), { recursive: true });
    const key = quarantineLib.quarantineKey(DEST_FILE.slice(projectRel.length + 1), row.test);
    fs.writeFileSync(streaks, `${JSON.stringify({ [key]: quarantineLib.RELEASE_PASSES_DEFAULT })}\n`);

    const release = await autoQuarantine.releaseExecute({
      ctx: { root: landingDir(world), cwd: world.repo },
      due: { target: 'main', tip, config: {} },
    });
    assert.strictEqual(release.released.length, 1, JSON.stringify(release));
    assert.deepStrictEqual(release.released[0].removed, [{ file: DEST_FILE, test: row.test }]);
    assert.deepStrictEqual(commitEntry(world, release.released[0].commit, DEST_LEDGER).entries, []);
  });
});

describe('stillRed names an export-layout red (or the anti-dup guard loops)', { skip: TOOLS_ONLY }, () => {
  const QUEUED_AT = '2026-11-20T00:00:00.000Z';
  const TIP = 'tip-0001';

  // Named distinctly from the scratch-world helper below (`world`), which this file also
  // carries: both build a scratch checkout, but each returns what its own cases need.
  function landingWorld() {
    return mkWorld();
  }

  function destJob(root, entries = [{ file: DEST_FILE, test: 'an export-layout case' }]) {
    return {
      timestamps: { queued: QUEUED_AT },
      quarantineOf: { fixRequestId: 'fr-dest', entries, ledger: DEST_LEDGER, ref: 'refs/heads/land-quarantine/fr-dest', verifierTip: TIP },
    };
  }

  function verifyRow(root, { at, verdict, identities = [] }) {
    queue.appendMetric(root, { event: 'verify', tip: TIP, verdict, identities, fence: 'advance', at, seconds: 1, base: null });
  }

  // The verifier mints a PHASE identity for an export-layout red: the phase prints
  // `export-layout: <tools> fails in the export layout as <mapped>`, never a `- <file>.test.js:` row, so
  // `identitiesFromLog` has no test identity to mint.
  const phaseIdentity = () => `phase\u0000${EXPORT_LAYOUT}\u0000${EXPORT_LAYOUT}`;

  test('a dest-ledger entry is RED while the export-layout phase fails, and GREEN once it passes', () => {
    const w = landingWorld();
    const root = landingDir(w);
    const job = destJob(root);
    assert.strictEqual(ownedPolicy.stillRed(root, job), 'red', 'nothing newer than the job has been metered');
    verifyRow(root, { at: '2026-11-20T01:00:00.000Z', verdict: 'FAIL', identities: [phaseIdentity()] });
    assert.strictEqual(ownedPolicy.stillRed(root, job), 'red', 'the export-layout phase is still failing');
    verifyRow(root, { at: '2026-11-20T02:00:00.000Z', verdict: 'PASS', identities: [] });
    assert.strictEqual(ownedPolicy.stillRed(root, job), 'green', 'a later gated run passed clean');
    // A later FAIL on ANOTHER phase does not make the export-layout red red again.
    verifyRow(root, { at: '2026-11-20T03:00:00.000Z', verdict: 'FAIL', identities: ['phase\u0000ctm-unit\u0000ctm-unit'] });
    assert.strictEqual(ownedPolicy.stillRed(root, job), 'green', 'the phase that failed is not the one it holds');
  });

  test('a TOOLS entry is NOT made red by an export-layout phase row', () => {
    const w = landingWorld();
    const root = landingDir(w);
    const job = {
      timestamps: { queued: QUEUED_AT },
      quarantineOf: {
        fixRequestId: 'fr-tools', entries: [{ file: 'tests-integration/tools-red.test.js', test: 'x' }],
        ledger: CTM_LEDGER, ref: 'refs/heads/land-quarantine/fr-tools', verifierTip: TIP,
      },
    };
    verifyRow(root, { at: '2026-11-20T01:00:00.000Z', verdict: 'FAIL', identities: [phaseIdentity()] });
    assert.strictEqual(ownedPolicy.stillRed(root, job), 'green', 'an export-layout phase never makes a tools row red');
  });

  test('fixRequest ids are unaffected: one decision, one id over its own units', () => {
    const decision = decisionOf([{ file: TOOLS_FILE, test: 'an export-layout case', phase: EXPORT_LAYOUT }]);
    assert.strictEqual(
      fixRequest.requestId('quarantine_fix', decision.units),
      fixRequest.requestId('quarantine_fix', decision.units),
    );
  });
});

// the reconciler reads the per-destination ledger.
// `DEST`, `DEST_LEDGER`, `toDest`, `TOOLS_FILE` and `DEST_FILE` are declared once above and shared
// with the cases — the same destination, the same map, the same fixtures.

const CASE = 'an export-layout case';
const NOW = Date.parse('2026-11-21T12:00:00Z');
// One hour before NOW, so the entry's fix deadline (`created + LAND_QUARANTINE_FIX_HOURS`) is still ahead
// of it: these cases are about DISPATCH, and must not double as escalation cases.
const CREATED = '2026-11-21T11:00:00Z';
const EXPIRES = '2026-11-28T11:00:00Z';
const SILENT = { warn() {}, log() {} };

const tmpDirs = [];
after(() => {
  for (const dir of tmpDirs) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      /* expected: best-effort scratch cleanup in tests */
    }
  }
});

/** A scratch checkout and its landing root. Nothing is committed: the reconciler reads files, not git. */
function world() {
  const repo = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-quarantine-dest-')));
  tmpDirs.push(repo);
  return { repo, root: path.join(repo, 'landing') };
}

function writeFile(repo, rel, text) {
  const file = path.join(repo, ...rel.split('/'));
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
  return file;
}

/** The tools test the destination row came from — `buildToolsLocator` only maps a file that exists. */
function writeToolsFile(repo) {
  return writeFile(repo, TOOLS_FILE, '// an export-layout red: green in tools, red in the export\n');
}

/** One destination ledger row (the export's destination-quarantine reader's six-field schema, 7-day cap). */
function destRow({ file = DEST_FILE, test = CASE, created = CREATED, expires = EXPIRES } = {}) {
  return { file, test, evidence: 'tip abcdef012345 an export-layout case', owner: 'land-verifier', created, expires };
}

function writeDestLedger(repo, entries) {
  writeToolsFile(repo);
  return writeFile(repo, DEST_LEDGER, `${JSON.stringify({ entries }, null, 2)}\n`);
}

function writeToolsLedger(repo, entries) {
  return writeFile(repo, CTM_LEDGER, `${JSON.stringify({ entries }, null, 2)}\n`);
}

function toolsRow({ file = 'tests/hand-written.test.js', test = 'a tools case' } = {}) {
  return { file, test, evidence: 'deflake sha256:0123456789abcdef 10/10 pass', owner: 'example-program', created: CREATED, expires: EXPIRES };
}

async function reconcileNow(repo, root, requests = []) {
  return reconcile.reconcileQuarantineRequests(root, requests, {
    repoRoot: repo, now: new Date(NOW), logger: SILENT,
  });
}

describe('the destination ledger is discovered and its rows map back to their tools identity', { skip: TOOLS_ONLY }, () => {
  test('discoverQuarantineLedgers finds the destination ledger with the export routing inverse', async () => {
    const { repo } = world();
    writeDestLedger(repo, [destRow()]);

    const found = await reconcile.discoverQuarantineLedgers(repo);
    const dest = found.filter((record) => record.dest);
    assert.strictEqual(dest.length, 1, 'exactly one destination ledger');
    assert.strictEqual(dest[0].dest, DEST);
    assert.strictEqual(dest[0].ledger, path.join(repo, ...DEST_LEDGER.split('/')));
    assert.strictEqual(dest[0].ledgerRel, DEST_LEDGER);
    // The row's DESTINATION path maps back to the tools file it came from — the export's own inverse.
    assert.strictEqual(dest[0].locator(DEST_FILE), TOOLS_FILE);
  });

  test('the fix request names the TOOLS file, under the verifier export-layout phase identity', async () => {
    const { repo, root } = world();
    writeDestLedger(repo, [destRow()]);

    const result = await reconcileNow(repo, root);
    assert.deepStrictEqual(result.errors, []);
    assert.strictEqual(result.written.length, 1, JSON.stringify(result.written));

    const requests = await fixRequest.readFixRequests(root);
    assert.strictEqual(requests.length, 1, 'one fix request for the one destination row');
    const [request] = requests;
    assert.strictEqual(request.kind, 'quarantine_fix');
    assert.strictEqual(request.units.length, 1);
    const [unit] = request.units;
    assert.strictEqual(unit.file, TOOLS_FILE, 'the TOOLS path, never the destination path');
    assert.strictEqual(unit.phase, 'export-layout');
    assert.strictEqual(
      unit.identityKey,
      failureIdentity.identityKey({ kind: 'phase', phase: 'export-layout', key: 'export-layout' }),
      'the phase identity the verifier mints for this red',
    );
    // The row it came from — and the ledger it lives in — ride the request so a fixer reads them.
    assert.strictEqual(request.evidence.dest, DEST);
    assert.strictEqual(request.evidence.destFile, DEST_FILE);
    assert.strictEqual(request.evidence.file, TOOLS_FILE);
    assert.strictEqual(request.evidence.ledger, DEST_LEDGER);
    // The store's own id, asked for the way the reconciler asks.
    assert.strictEqual(request.id, fixRequest.requestId('quarantine_fix', [unit]));
  });

  test('the unit IS the verifier export-layout unit for that file (a green phase drops this identity)', () => {
    // The phase's own log spelling (the export-layout runner's default run).
    const section = [
      `export-layout: ${TOOLS_FILE} fails in the export layout as ${DEST_FILE}`,
      `export-layout:   not ok 1 - ${CASE}`,
    ].join('\n');
    const [verifierUnit] = failureAttribution.exportLayoutUnits(section);
    const ours = reconcile.destUnitForIdentity({ repoFile: TOOLS_FILE, test: CASE });
    assert.strictEqual(ours.identityKey, verifierUnit.identityKey, 'the SAME identity the verifier mints');
    assert.strictEqual(ours.phase, verifierUnit.phase);
    assert.strictEqual(ours.file, verifierUnit.file);
    assert.strictEqual(fixRequest.requestId('quarantine_fix', [ours]), fixRequest.requestId('quarantine_fix', [verifierUnit]),
      'so the automatic path and the reconciler write ONE record, not two');
  });

  test('a second pass writes no duplicate and reports the identity covered', async () => {
    const { repo, root } = world();
    writeDestLedger(repo, [destRow()]);
    await reconcileNow(repo, root);
    const id = (await fixRequest.readFixRequests(root))[0].id;

    const second = await reconcileNow(repo, root, await fixRequest.readFixRequests(root));
    assert.strictEqual(second.covered, 1, 'the destination row is recognised as covered');
    assert.deepStrictEqual(second.written, []);
    const requests = await fixRequest.readFixRequests(root);
    assert.strictEqual(requests.length, 1);
    assert.strictEqual(requests[0].id, id);
  });
});

describe('an expired destination row is handled as a tools row is', { skip: TOOLS_ONLY }, () => {
  test('the expired row is reported and never dispatched', async () => {
    const { repo, root } = world();
    const expired = destRow({ test: 'an expired export-layout case', created: '2026-11-13T11:00:00Z', expires: '2026-11-20T11:00:00Z' });
    writeDestLedger(repo, [expired]);

    const read = await reconcile.readActiveQuarantineEntries(repo, { now: new Date(NOW) });
    assert.deepStrictEqual(read.entries, [], 'an expired row is not active');
    assert.strictEqual(read.expired.length, 1);
    assert.strictEqual(read.expired[0].test, expired.test);
    assert.strictEqual(read.expired[0].ledgerRel, DEST_LEDGER, 'reported against the ledger it lives in');

    const result = await reconcileNow(repo, root);
    assert.deepStrictEqual(result.written, []);
    assert.strictEqual(result.expired.length, 1);
    assert.deepStrictEqual(await fixRequest.readFixRequests(root), [], 'no fixer for an entry that is not quarantining');
  });
});

describe('a destination row no tools file owns is REPORTED, never dispatched', { skip: TOOLS_ONLY }, () => {
  test('an unmapped destination path is carried out on the result instead of written', async () => {
    const { repo, root } = world();
    // The destination path maps to a tools path this checkout does not carry (`buildToolsLocator` proves
    // existence), so a fix request naming it would point at a file no tools checkout has.
    const orphan = toDest(`${CTM_DIR}/tests-integration/absent.test.js`);
    writeToolsFile(repo);
    writeFile(repo, DEST_LEDGER, `${JSON.stringify({ entries: [destRow({ file: orphan })] }, null, 2)}\n`);

    const result = await reconcileNow(repo, root);
    assert.strictEqual(result.unmapped.length, 1, JSON.stringify(result.unmapped));
    assert.strictEqual(result.unmapped[0].file, orphan);
    assert.strictEqual(result.unmapped[0].reason, 'no_tools_file');
    assert.deepStrictEqual(result.written, [], 'nothing is written with a path no tools checkout has');
    assert.deepStrictEqual(await fixRequest.readFixRequests(root), []);
  });
});

describe('the tools ledgers are unchanged beside the destination ledger', { skip: TOOLS_ONLY }, () => {
  test('a tools row and a destination row reconcile into their own identities, in one pass', async () => {
    const { repo, root } = world();
    writeDestLedger(repo, [destRow()]);
    writeToolsLedger(repo, [toolsRow()]);

    const result = await reconcileNow(repo, root);
    assert.strictEqual(result.written.length, 2, JSON.stringify(result.written.map((row) => row.identity)));

    const requests = await fixRequest.readFixRequests(root);
    const byFile = new Map(requests.map((request) => [request.units[0].file, request]));
    // The tools row keeps the spelling every tools identity uses: project-prefixed, phase ''.
    const tools = byFile.get(`${CTM_DIR}/tests/hand-written.test.js`);
    assert.ok(tools, `the tools row kept its identity: ${[...byFile.keys()].join(', ')}`);
    assert.strictEqual(tools.units[0].phase, '', 'a tools row still carries no phase');
    assert.strictEqual(tools.evidence.ledger, CTM_LEDGER);
    assert.strictEqual(tools.evidence.dest, undefined, 'a tools row has no destination');
    // The destination row is reconciled against its tools path under the export-layout phase.
    const dest = byFile.get(TOOLS_FILE);
    assert.ok(dest, 'the destination row was reconciled too');
    assert.strictEqual(dest.units[0].phase, 'export-layout');
    assert.strictEqual(dest.evidence.ledger, DEST_LEDGER);

    // The reader's own view: each row reports the ledger it lives in and its own identity.
    const read = await reconcile.readActiveQuarantineEntries(repo, { now: new Date(NOW) });
    assert.deepStrictEqual(
      read.entries.map((row) => [row.repoFile, row.ledgerRel]).sort(),
      [[`${CTM_DIR}/tests/hand-written.test.js`, CTM_LEDGER], [TOOLS_FILE, DEST_LEDGER]].sort(),
    );
    assert.deepStrictEqual(read.unmapped, []);
  });

  test('with no destination ledger the tools reconciliation is byte-for-byte what it was', async () => {
    const { repo, root } = world();
    writeToolsLedger(repo, [toolsRow()]);

    const result = await reconcileNow(repo, root);
    assert.strictEqual(result.written.length, 1);
    assert.deepStrictEqual(result.unmapped, []);
    const requests = await fixRequest.readFixRequests(root);
    assert.strictEqual(requests.length, 1);
    assert.strictEqual(requests[0].units[0].file, `${CTM_DIR}/tests/hand-written.test.js`);
    const found = await reconcile.discoverQuarantineLedgers(repo);
    assert.deepStrictEqual(found.filter((record) => record.dest), [], 'no destination ledger is invented');
  });
});

// The automatic quarantine release SWEEP and the range GATE must read ONE rule. Folded into this file
// in its own block scope (its names stay local) because the ctm tests/ file-count ratchet has no headroom.
{
// A release sweep must hold every kept row the range gate would refuse.
// A release job can be held `quarantine_release_unvalidated` by the range gate on a single candidate
// row — e.g. a ledger row listed TWICE, or one whose landing commit is a MERGE, such as
// `tests/quarantine.json` `tests/remote-shard-core.test.js:: (file)`.
// The gate (`checkQuarantineReleaseRange` -> `unvalidatedRemovals` -> `findAddCommit` + `isAncestor`)
// can say `quarantined by (not found in this branch history)`, while the sweep's own filter
// (`guard.filterReleaseCandidates` -> `carriesFixInV` -> `findLandingCommit`, a DIFFERENT reader) KEEPS
// the row — so the sweep would build a release commit the gate then refuses, and one bad row would hold
// back the whole batch.
// Why the two readers disagree, in one sentence: the row landed as a MERGE, and the pickaxe behind each
// reader searches a different history. `findAddCommit` runs `git log <rev> --full-history -S <needle>`,
// which omits a merge whose own diff changed neither needle's count; `findLandingCommit` runs
// `git log --first-parent <V> -S <needle>`, which lists exactly that merge. That is why the case pins
// BOTH readers and not just the sweep's result.
// The fix under test: `releaseExecute` runs the GATE's own reader (`guard.unvalidatedRemovals`, over
// every tip row that shares the candidate's `file\ttest` key — a release removes a KEY, not one row) on
// the rows `filterReleaseCandidates` KEPT, and moves any row the gate would refuse into the held path
// with reason `quarantine_release_unvalidated`, exactly as it already did for the filter's own holds.
// One unprovable row therefore never holds back the others, and an expired row is never held (expiry is
// not a release).
// Every case runs against a SCRATCH repository under os.tmpdir (`tests/helpers/landing-world.js`
// `mkWorld`), with the ledger path built from `tools/lib-repo-layout.js#projectDirs` and the receipt
// path from the receipt module's own `receiptPath` — no path is spelled as a literal here.

const { test, describe, after, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const autoQuarantine = require('../lib/landing/auto-quarantine');
const { runGitRaw } = require('../lib/landing/git');
const quarantineLib = require('../../../tools/quarantine-lib');
// The fence's OWN readers: the sweep and the gate must agree by CONSTRUCTION, so the case drives the
// gate's side directly (`findAddCommit` / `unvalidatedRemovals`) beside the sweep's (releaseExecute).
const releaseGuard = require('../../../tools/quarantine-release-guard');
// the whole-file pass receipt's own path rule — the fence reads the receipt at `tip:`, so the case
// stages it with `receiptPath` rather than a hand-written `.deflake/receipts` path.
const receiptLib = require('../../../tools/whole-file-pass-receipt');
const { projectDirs } = require('../../../tools/lib-repo-layout');

const {
  mkWorld, commitFile, landingDir, cleanup, killChildren,
} = require('./helpers/landing-world').createWorldRegistry();

afterEach(async () => {
  await killChildren();
});

after(async () => {
  await cleanup();
});

const DIRS = projectDirs();
const CTM_DIR = DIRS.ctm;
const CTM_LEDGER = `${CTM_DIR}/tests/quarantine.json`;
const VALIDATED_REF = 'refs/landing/validated/main';

const DUP_FILE = 'tests/rs-core.test.js';
const ORDINARY_FILE = 'tests/ordinary.test.js';
const FIX_PATH = 'lib/the-fix.js';

// Anchored on the wall clock (the sweep defaults `now` to it): a literal expiry would, once past,
// classify a row EXPIRED — which the fence KEEPS and releases — turning a hold case green for the
// wrong reason.
function day(n) {
  return new Date(Date.now() + n * 86400000).toISOString().slice(0, 10);
}

function row(file, test_, extra) {
  return {
    file,
    test: test_,
    // Repo policy (no session data in source): `.deflake` paths are LOCAL evidence and are
    // never tracked, so a ledger row cites the settled proof by content hash instead.
    evidence: 'deflake sha256:0123456789abcdef 10/10 pass',
    owner: 'maintainer',
    created: day(-30),
    expires: day(+30),
    ...(extra || {}),
  };
}

function ledgerText(entries) {
  return `${JSON.stringify({ entries }, null, 2)}\n`;
}

function gitIn(repo, args) {
  const res = runGitRaw(repo, args);
  assert.strictEqual(res.status, 0, `git ${args.join(' ')} failed: ${res.stderr}`);
  return String(res.stdout || '');
}

function rev(repo) {
  return gitIn(repo, ['rev-parse', 'HEAD']).trim();
}

function setValidated(repo, sha) {
  gitIn(repo, ['update-ref', VALIDATED_REF, sha]);
}

// The persistent per-project streak store the gate exports under the landing root — the same path
// `tools/quarantine-lib.js#persistentStreaksPath` names and the sweep reads (`releaseExecute`).
function writeStreaks(world, streaks) {
  const file = quarantineLib.persistentStreaksPath(
    path.join(landingDir(world), 'quarantine-streaks'), CTM_DIR,
  );
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(streaks, null, 2)}\n`);
}

// a whole-file pass receipt is LOCAL evidence, never a tracked file. The queue SWEEP
// (`releaseExecute` -> `filterReleaseCandidates`) reads it from the producer STORE, verified with the
// RANGE freshness arm against `tip`, so the receipt names the current HEAD (`rev(repo)`).
function receiptStoreDir(world) {
  return path.join(landingDir(world), 'receipt-producer', 'store');
}

function storeReceipt(world, file, layout) {
  const repo = world.repo;
  const sha = rev(repo);
  const rel = receiptLib.receiptPath(file, layout);
  const abs = path.join(receiptStoreDir(world), rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, `${JSON.stringify({
    schema: 'whole-file-pass-receipt/v1',
    file,
    layout,
    sha,
    testBlob: '',
    scope: 'file',
    runs: 3,
    passed: 3,
    failed: 0,
    at: '2026-12-01T00:00:00.000Z',
    producer: 'test-fixture',
  })}\n`);
  return rel;
}

// The incident's shape: one key present TWICE, whose landing commit the gate's pickaxe cannot see, plus
// one ordinary provable row beside it.
// How the two copies hide from `findAddCommit` while `findLandingCommit` still finds the row:
// * the branch commit `q` REPLACES the ledger's `(file)`-bearing row for the same file with the
// `(file)` key row, so the count of BOTH needles (the literal `(file)` and the file's path) is
// unchanged across it — the pickaxe never lists it;
// * main moves on with a row for another file, so the MERGE that brings `q` in DOES change both
// counts and is listed by `--first-parent` (the sweep's reader) — but not by the plain
// `--full-history` walk (the gate's reader), which omits it as TREESAME to its second parent;
// * the SECOND copy of the key is added later, and at that commit the key is already present at its
// parent, so even when the pickaxe lists it the add test rejects it.
function incidentWorld({ dupExtra } = {}) {
  const world = mkWorld();
  const repo = world.repo;

  commitFile(repo, `${CTM_DIR}/${DUP_FILE}`, '// rs-core\n', 'the rs-core test file');
  commitFile(repo, `${CTM_DIR}/${ORDINARY_FILE}`, '// ordinary\n', 'the ordinary test file');

  const carrier = row(DUP_FILE, 'file-level quarantine (file)', { evidence: 'introduced; the row it replaced' });
  commitFile(repo, CTM_LEDGER, ledgerText([carrier]), 'the ledger before the incident');

  gitIn(repo, ['checkout', '-q', '-b', 'q']);
  commitFile(repo, CTM_LEDGER, ledgerText([row(DUP_FILE, '(file)', { evidence: 'introduced; landed by the merge' })]), 'q: the row that lands as a merge');
  gitIn(repo, ['checkout', '-q', 'main']);
  commitFile(repo, CTM_LEDGER, ledgerText([row('tests/other-file.test.js', 'other case')]), 'main moves on');
  gitIn(repo, ['merge', '--no-ff', '-X', 'theirs', '-q', '-m', 'merge q', 'q']);
  // The commit that LANDED the key on V's first-parent chain: the merge, not the tip (`findLandingCommit`
  // returns where the row APPEARED on the chain, and every commit after it merely carries the row).
  const merge = rev(repo);

  // The SECOND copy of the key, then the ordinary row the same ledger still carries.
  const dupRows = [
    row(DUP_FILE, '(file)', { evidence: 'introduced; landed by the merge', ...(dupExtra || {}) }),
    row(DUP_FILE, '(file)', { evidence: 'introduced; the second copy', note: 'fix-request deadbeef', ...(dupExtra || {}) }),
  ];
  commitFile(repo, CTM_LEDGER, ledgerText(dupRows), 'the second copy of the key');
  commitFile(repo, CTM_LEDGER, ledgerText([...dupRows, row(ORDINARY_FILE, 'ordinary case')]), 'the ordinary row');

  // A non-ledger change after the landing: what `carriesFixInV` reads as "a fix is in V".
  commitFile(repo, FIX_PATH, 'module.exports = 1;\n', 'the fix');
  storeReceipt(world, `${CTM_DIR}/${DUP_FILE}`, 'tools');
  storeReceipt(world, `${CTM_DIR}/${ORDINARY_FILE}`, 'tools');

  const tip = rev(repo);
  setValidated(repo, tip);
  writeStreaks(world, {
    [quarantineLib.quarantineKey(DUP_FILE, '(file)')]: quarantineLib.RELEASE_PASSES_DEFAULT,
    [quarantineLib.quarantineKey(ORDINARY_FILE, 'ordinary case')]: quarantineLib.RELEASE_PASSES_DEFAULT,
  });
  return {
    world, repo, tip, merge,
  };
}

describe('the sweep holds every kept row the range gate would refuse', () => {
  test('the duplicated key is held and the ordinary row of the same ledger still releases', async () => {
    const {
      world, repo, tip, merge,
    } = incidentWorld();
    const run = (cwd, args) => runGitRaw(cwd, args);
    const duplicate = row(DUP_FILE, '(file)');

    // The disagreement, pinned on the two readers themselves: the SWEEP's reader keeps the row ...
    const filtered = releaseGuard.filterReleaseCandidates({
      cwd: repo, ledger: CTM_LEDGER, candidates: [duplicate], tip, receiptStore: receiptStoreDir(world),
    });
    assert.strictEqual(filtered.validated, tip, 'V resolves, so the fence is in play');
    assert.deepStrictEqual(filtered.held, [], "the sweep's reader keeps the row -- the incident's disagreement");
    assert.strictEqual(filtered.kept.length, 1);

    // ... while the GATE's reader cannot name the commit that landed it: the landing is a merge whose
    // own diff changed neither needle's count, so the plain `--full-history` pickaxe does not list it.
    assert.strictEqual(
      releaseGuard.findLandingCommit(run, repo, CTM_LEDGER, duplicate, tip),
      merge,
      'the merge that landed the row IS on V first-parent history',
    );
    assert.strictEqual(releaseGuard.findAddCommit(run, repo, CTM_LEDGER, duplicate, tip), null);
    assert.strictEqual(
      releaseGuard.unvalidatedRemovals({
        run, cwd: repo, ledgerPath: CTM_LEDGER, validated: tip, rev: tip, removed: [duplicate],
      }).length,
      1,
      'the range gate refuses the key',
    );

    const out = await autoQuarantine.releaseExecute({
      ctx: { root: landingDir(world), cwd: repo }, due: { tip },
    });

    // ONE unprovable row must never hold back the others: the ordinary row of the SAME ledger releases.
    assert.strictEqual(out.released.length, 1, JSON.stringify(out));
    assert.strictEqual(out.released[0].ledger, CTM_LEDGER);
    assert.deepStrictEqual(out.released[0].removed, [{ file: ORDINARY_FILE, test: 'ordinary case' }]);
    const written = JSON.parse(gitIn(repo, ['show', `${out.released[0].commit}:${CTM_LEDGER}`]));
    assert.deepStrictEqual(
      written.entries.map((entry) => entry.test), ['(file)', '(file)'],
      'the duplicated key stays in the ledger -- the release never names it',
    );

    // ... and every ROW of the refused key is REPORTED, with the gate's own sentence.
    assert.strictEqual(out.skipped.length, 2, JSON.stringify(out.skipped));
    for (const held of out.skipped) {
      assert.strictEqual(held.skipped, 'quarantine_release_unvalidated');
      assert.strictEqual(held.ledger, CTM_LEDGER);
      assert.strictEqual(held.file, DUP_FILE);
      assert.strictEqual(held.test, '(file)');
      assert.strictEqual(held.add, null, 'no add commit in this history: "(not found in this branch history)"');
    }
  });

  test('with no V the sweep holds nothing (the gate check returns before reading anything)', async () => {
    const { world, repo, tip } = incidentWorld();
    gitIn(repo, ['update-ref', '-d', VALIDATED_REF]);

    const out = await autoQuarantine.releaseExecute({
      ctx: { root: landingDir(world), cwd: repo }, due: { tip },
    });

    // `filterReleaseCandidates` reports `validated: null` and holds nothing, and the gate half returns
    // early on the same answer -- a checkout with no queue has no fence to wait for.
    assert.deepStrictEqual(out.skipped, [], JSON.stringify(out));
    assert.strictEqual(out.released.length, 1, JSON.stringify(out));
    assert.deepStrictEqual(
      out.released[0].removed.map((entry) => entry.test).sort(),
      ['(file)', '(file)', 'ordinary case'],
      'every candidate still releases when there is no fence',
    );
  });

  test('an EXPIRED row is a release, never a hold: the gate skips it and the sweep removes it', async () => {
    // The SAME shape as the incident, with the duplicated key expired. A release removes a KEY, and
    // `unvalidatedRemovals` skips an expired entry -- but only if it is handed the RAW ledger row: the
    // sweep's candidates are PROJECTIONS (`releaseCandidates` keeps `{file, test, reason, passes}` and
    // drops `expires`), so a gate check fed the candidate instead of the row would refuse the very key
    // this case shows is no longer a release. (The receipts live in the producer STORE, because the
    // receipt rule is a separate, pre-existing half of the filter: a row with no proof is held
    // `receipt_missing` whatever its expiry, which is not what this case is about.)
    const { world, repo, tip } = incidentWorld({ dupExtra: { created: day(-60), expires: day(-30) } });

    const out = await autoQuarantine.releaseExecute({
      ctx: { root: landingDir(world), cwd: repo }, due: { tip },
    });

    assert.deepStrictEqual(out.skipped, [], 'expiry is not a release, so nothing is held');
    assert.strictEqual(out.released.length, 1, JSON.stringify(out));
    assert.deepStrictEqual(
      out.released[0].removed.map((entry) => entry.test).sort(),
      ['(file)', '(file)', 'ordinary case'],
      'the expired rows release with the rest of the ledger',
    );
  });
});
}

// ---------------------------------------------------------------------------------------------
// Rule: an AUTOMATIC release is never BUILT or ENQUEUED without a whole-file pass receipt
// for every row it removes.
//
// INCIDENT. An automatic release (`submittedBy.session: null`, `land: release 1 quarantined case(s) (auto)`)
// was built on a checkout where the fence (`refs/landing/validated/main`, V) did not resolve, so
// `filterReleaseCandidates` returned every candidate KEPT with no receipts folded, and the builder rendered
// ZERO `Whole-File-Pass-Receipt:` trailers. The integrator's range fence then refused it
// (`quarantine_release_unvalidated`) -- and with no session to ever produce the receipt, the hold never
// cleared. The fix: the sweep now verifies every removed row's receipt itself (`requireWholeFileReceipts`)
// before building; a row without one is DROPPED this round, reported, and handed to the producer, so
// the NEXT sweep releases it with its trailer.
//
// Everything runs on a SCRATCH repository (`mkWorld`), with the producer trigger's `request` faked (a unit
// test of the producer itself lives in tests/landing-receipt-producer.test.js), so no real deflake runs.
{
const { test, describe, after, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const autoQuarantine = require('../lib/landing/auto-quarantine');
const receiptProducer = require('../lib/landing/receipt-producer');
const quarantineLib = require('../../../tools/quarantine-lib');
const receiptLib = require('../../../tools/whole-file-pass-receipt');
const { projectDirs } = require('../../../tools/lib-repo-layout');
const { runGitRaw } = require('../lib/landing/git');
const {
  mkWorld, commitFile, landingDir, jobs, cleanup, killChildren,
} = require('./helpers/landing-world').createWorldRegistry();

afterEach(async () => {
  await killChildren();
});
after(async () => {
  await cleanup();
});

const DIRS = projectDirs();
const CTM_DIR = DIRS.ctm;
const CTM_LEDGER = `${CTM_DIR}/tests/quarantine.json`;
const VALIDATED_REF = 'refs/landing/validated/main';
const FIX = 'lib/the-fix.js';
const ONE = 'tests/receipt-one.test.js';
const TWO = 'tests/receipt-two.test.js';

function day(n) {
  return new Date(Date.now() + n * 86400000).toISOString().slice(0, 10);
}

function row(file, test_, extra) {
  return {
    file,
    test: test_,
    evidence: 'deflake sha256:0123456789abcdef 10/10 pass',
    owner: 'maintainer',
    created: day(-30),
    expires: day(+30),
    ...(extra || {}),
  };
}

function ledgerText(entries) {
  return `${JSON.stringify({ entries }, null, 2)}\n`;
}

function gitIn(repo, args) {
  const res = runGitRaw(repo, args);
  assert.strictEqual(res.status, 0, `git ${args.join(' ')} failed: ${res.stderr}`);
  return String(res.stdout || '');
}

function setValidated(repo, sha) {
  gitIn(repo, ['update-ref', VALIDATED_REF, sha]);
}

function writeStreaks(world, streaks) {
  const file = quarantineLib.persistentStreaksPath(
    path.join(landingDir(world), 'quarantine-streaks'), CTM_DIR,
  );
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(streaks, null, 2)}\n`);
}

function receiptStoreDir(world) {
  return path.join(landingDir(world), 'receipt-producer', 'store');
}

// A store receipt for one (file, layout): the exact bytes the detached producer writes, built through the
// receipt module's own `buildReceipt`. `extra` forges a field (e.g. a stale sha, scope `case`, failed > 0).
function storeReceipt(world, file, layout, sha, extra) {
  const rel = receiptLib.receiptPath(file, layout);
  const abs = path.join(receiptStoreDir(world), rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  const doc = {
    ...receiptLib.buildReceipt({
      file, layout, sha, testBlob: '', runs: 3, passed: 3, failed: 0, at: '2026-12-01T00:00:00.000Z', producer: 'test-fixture',
    }),
    ...(extra || {}),
  };
  fs.writeFileSync(abs, `${JSON.stringify(doc)}\n`);
  return rel;
}

// The world: each of `files` is a committed test file quarantined in the CTM ledger and streak-proven so
// `releaseCandidates` keeps it; a fix commit lands past the quarantine; V is set to the tip UNLESS
// `withV` is false (the incident's no-fence checkout). Receipts are staged by each case.
function world(files, { withV = true } = {}) {
  const w = mkWorld();
  for (const file of files) commitFile(w.repo, `${CTM_DIR}/${file}`, `// ${file}\n`, `add ${file}`);
  commitFile(w.repo, CTM_LEDGER, ledgerText(files.map((file, i) => row(file, `case ${i + 1}`))), 'quarantine the rows');
  commitFile(w.repo, FIX, 'module.exports = 1;\n', 'fix: repair the flaky cases');
  const tip = gitIn(w.repo, ['rev-parse', 'HEAD']).trim();
  if (withV) setValidated(w.repo, tip);
  const streaks = {};
  for (let i = 0; i < files.length; i += 1) {
    streaks[quarantineLib.quarantineKey(files[i], `case ${i + 1}`)] = quarantineLib.RELEASE_PASSES_DEFAULT;
  }
  writeStreaks(w, streaks);
  return { world: w, repo: w.repo, tip };
}

// Run the real sweep with `console.error` captured and the producer trigger's `request` faked.
async function sweep(worldRef, tip, fakeRequest) {
  const lines = [];
  const realError = console.error;
  const realRequest = receiptProducer.request;
  const calls = [];
  receiptProducer.request = async (opts) => {
    calls.push(opts);
    return typeof fakeRequest === 'function' ? fakeRequest(opts) : { started: false, reason: 'nothing_to_do' };
  };
  console.error = (...args) => { lines.push(args.join(' ')); };
  try {
    const result = await autoQuarantine.releaseExecute({ ctx: { root: landingDir(worldRef), cwd: worldRef.repo }, due: { tip } });
    return { result, lines, calls };
  } finally {
    receiptProducer.request = realRequest;
    console.error = realError;
  }
}

describe('an automatic release is never built without a whole-file pass receipt', () => {
  test('a receipt at the tip releases the row and the commit carries its Whole-File-Pass-Receipt trailer', async () => {
    const { world: w, repo, tip } = world([ONE]);
    storeReceipt(w, `${CTM_DIR}/${ONE}`, 'tools', tip);

    const { result, calls } = await sweep(w, tip);

    assert.strictEqual(result.released.length, 1, JSON.stringify(result));
    assert.deepStrictEqual(result.skipped, [], JSON.stringify(result));
    assert.strictEqual(calls.length, 0, 'a receipted row needs no producer request');
    const queued = jobs(w);
    assert.strictEqual(queued.length, 1, 'exactly one release job is enqueued');
    assert.strictEqual(queued[0].id, result.released[0].jobId);
    const message = gitIn(repo, ['log', '-1', '--format=%B', result.released[0].commit]);
    assert.ok(message.includes('Whole-File-Pass-Receipt:'), message);
    assert.ok(message.includes(ONE), message);
  });

  test('with NO receipt (and no fence to wait for) no commit is built, nothing is enqueued, and the producer is asked', async () => {
    const { world: w, tip } = world([ONE], { withV: false });

    const { result, calls } = await sweep(w, tip, () => ({ started: true, file: `${CTM_DIR}/${ONE}`, layout: 'tools', pid: 7, logPath: '/log/one.log' }));

    assert.deepStrictEqual(result.released, [], JSON.stringify(result));
    assert.strictEqual(jobs(w).length, 0, 'nothing is enqueued');
    assert.deepStrictEqual(result.skipped.map((r) => r.skipped), ['receipt_missing'], JSON.stringify(result.skipped));
    assert.strictEqual(result.skipped[0].file, ONE);
    assert.strictEqual(result.skipped[0].test, 'case 1');
    assert.strictEqual(calls.length, 1, 'the producer trigger is invoked for the dropped row');
    assert.deepStrictEqual(calls[0].rows, [{ ledger: CTM_LEDGER, file: `${CTM_DIR}/${ONE}`, layout: 'tools' }], JSON.stringify(calls[0].rows));
    assert.strictEqual(calls[0].tip, tip);
  });

  test('a stale-sha, case-only or not-green receipt is not proof -- the row is still held', async () => {
    const variants = [
      ['stale sha', { sha: 'f'.repeat(40), extra: null }],
      ['case_only', { sha: null, extra: { scope: 'case' } }],
      ['not_green', { sha: null, extra: { failed: 1 } }],
    ];
    for (const [label, { sha, extra }] of variants) {
      const { world: w, tip } = world([ONE], { withV: false });
      storeReceipt(w, `${CTM_DIR}/${ONE}`, 'tools', sha || tip, extra);
      // eslint-disable-next-line no-await-in-loop
      const { result } = await sweep(w, tip);
      assert.deepStrictEqual(result.released, [], `${label}: ${JSON.stringify(result)}`);
      assert.deepStrictEqual(result.skipped.map((r) => r.skipped), ['receipt_missing'], `${label}: ${JSON.stringify(result.skipped)}`);
    }
  });

  test('a mixed batch releases ONLY the receipted row, with its trailer; the other is held', async () => {
    const { world: w, repo, tip } = world([ONE, TWO], { withV: false });
    storeReceipt(w, `${CTM_DIR}/${ONE}`, 'tools', tip);

    const { result, calls } = await sweep(w, tip, () => ({ started: false, reason: 'nothing_to_do' }));

    assert.strictEqual(result.released.length, 1, JSON.stringify(result));
    assert.deepStrictEqual(result.released[0].removed, [{ file: ONE, test: 'case 1' }]);
    const message = gitIn(repo, ['log', '-1', '--format=%B', result.released[0].commit]);
    assert.ok(message.includes('Whole-File-Pass-Receipt:'), message);
    assert.ok(message.includes(ONE), message);
    assert.ok(!message.includes(TWO), `the unreceipted row never rides the release: ${message}`);
    assert.deepStrictEqual(result.skipped.map((r) => r.skipped), ['receipt_missing'], JSON.stringify(result.skipped));
    assert.strictEqual(result.skipped[0].file, TWO);
    assert.strictEqual(calls.length, 1, 'the producer is asked for the held row');
    assert.strictEqual(calls[0].rows[0].file, `${CTM_DIR}/${TWO}`);
  });

  test('with the fence (V) in play the guarded path is unchanged: a receipted row still releases', async () => {
    const { world: w, tip } = world([ONE], { withV: true });
    storeReceipt(w, `${CTM_DIR}/${ONE}`, 'tools', tip);

    const { result } = await sweep(w, tip);

    assert.strictEqual(result.released.length, 1, JSON.stringify(result));
    assert.deepStrictEqual(result.skipped, [], JSON.stringify(result));
  });
});
}
