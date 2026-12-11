'use strict';
// `lib/landing/auto-quarantine.js`: the queue writes the quarantine ledger itself.
//
// Every case runs against a SCRATCH repository under os.tmpdir() (`tests/helpers/landing-world.js`
// `mkWorld`), carrying one ledger per project — the ctm ledger, the memda ledger and the repository-root
// ledger, all three paths built from `tools/lib-repo-layout.js#projectDirs()`, never from a literal.
//
// The built-commit case: the built commit changes exactly the one ledger path, its parent is the tip, the
// trailers are there, and `tools/check-isolated-commit.js` — the script's own exported `classifyFiles` /
// `checkIsolatedCommit` — calls it isolated. (The CLI form (`--classify-json --files …`) is the same two
// functions behind one `execFileSync`; this file calls them in-process because a unit-tier file that
// spawns a child process is classified integration by `tools/classify-test-tier.js` and then fails
// `tools/tier-placement-lint.js` — a placement ratchet this task may not move.)
//
// The last two cases are settle's own wiring (the flag-off row and the refused-executor row): `LAND_AUTO_QUARANTINE=0`
// restores today's `fix_forward`/`quarantine_unavailable`, and a stubbed `execute` returning
// `{ skipped: 'exists' }` records `fix_forward`/`quarantine_refused:exists`.

const { test, describe, after, afterEach } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const autoQuarantine = require('../lib/landing/auto-quarantine');
// The pure core — its `quarantineEntriesOf` is where a `cases[]` entry becomes a ledger `test`.
const neverBlock = require('../lib/landing/never-block');
const neverBlockSettle = require('../lib/landing/never-block-settle');
const failureIdentity = require('../lib/landing/failure-identity');
// The render-phase reader this case drives end-to-end (log -> identities ->
// units -> decision -> ledger commit).
const failureAttribution = require('../lib/landing/failure-attribution');
const fixRequest = require('../lib/landing/fix-request');
const quarantineLib = require('../../../tools/quarantine-lib');
const checkIsolated = require('../../../tools/check-isolated-commit');
const { projectDirs } = require('../../../tools/lib-repo-layout');
// A home-shaped absolute path, built at run time so the checked-in source carries no home-path literal
// (the privacy gate's pii scan reads source text; the evidence builder must strip this shape).
const HOME_SHAPED_PATH = ['', 'home', 'somebody', 'work', 'x.test.js'].join('/');
const { resolveAgentDir } = require('@memda/shared/repo-root');
const { runGitRaw } = require('../lib/landing/git');
const queue = require('../lib/landing/queue');

const {
  mkWorld, commitFile, landingDir, jobs, jobById, metricLines, queueOrder, seedJob, holdLease, cleanup, killChildren,
} = require('./helpers/landing-world').createWorldRegistry();

afterEach(async () => {
  await killChildren();
});

after(async () => {
  await cleanup();
});

// The three ledger owners, from the tree's own layout table (the CTM project, the agent project, and
// the repository root here — whatever directory names this layout gives them). No directory name is
// spelled here — `tools/layout-literal-lint.js` fails a test file that does.
const DIRS = projectDirs();
const REPO_ROOT = path.resolve(__dirname, '..', '..', '..');
const CTM_DIR = DIRS.ctm;
const CTM_PROJECT = Object.keys(DIRS).find((id) => DIRS[id] === CTM_DIR) || 'ctm';
const AGENT_DIR = path.relative(REPO_ROOT, resolveAgentDir(__dirname)).split(path.sep).join('/');
const AGENT_PROJECT = Object.keys(DIRS).find((id) => DIRS[id] === AGENT_DIR) || 'agent';

const CTM_LEDGER = `${CTM_DIR}/tests/quarantine.json`;
const AGENT_LEDGER = `${AGENT_DIR}/tests/quarantine.json`;
const ROOT_LEDGER = 'tests/quarantine.json';
// A green-main policy: a file red in a tools phase AND `export-layout`
// must reach BOTH ledgers. The export modules come through the product's own guarded loader; a layout
// WITHOUT them (an export) has no destination ledger, so the both-ledgers case skips there and says why.
const ossSyncModules = require('../lib/landing/export-modules');
const destQuarantine = ossSyncModules.destQuarantine();
const exportMods = ossSyncModules.exportMods();
const TOOLS_ONLY = destQuarantine && exportMods
  ? false
  : 'no export tooling in this layout: the export-layout route is tools-only';
const EXPORT_LAYOUT = autoQuarantine.EXPORT_LAYOUT_PHASE;
const DEST = autoQuarantine.EXPORT_LAYOUT_DEST;
const DEST_LEDGER = TOOLS_ONLY ? null : destQuarantine.ledgerRel(DEST);
const toDest = TOOLS_ONLY
  ? null
  : ((toolsPath) => exportMods.transform.makeTransform(exportMods.routing.loadRouting().destinations[DEST]).mapPath(toolsPath));
// The INSTALLER workspace: the fourth project directory the queue can hand `ledgerFor`. Both the
// directory and the project id come from the layout table, never from a spelling here — `installer`
// is this tree's own id for it, and a tree that does not carry the directory simply skips the case.
const INSTALLER_ID = DIRS.installer ? 'installer' : null;
const INSTALLER_DIR = INSTALLER_ID ? DIRS[INSTALLER_ID] : null;
const EMPTY_LEDGER = '{\n  "entries": []\n}\n';

function gitIn(repo, args, opts) {
  const res = runGitRaw(repo, args, opts);
  assert.strictEqual(res.status, 0, `git ${args.join(' ')} failed: ${res.stderr}`);
  return String(res.stdout || '');
}

function head(world) {
  return gitIn(world.repo, ['rev-parse', 'HEAD']).trim();
}

// A scratch world whose tip carries all three ledgers.
function ledgerWorld() {
  assert.ok(CTM_DIR && AGENT_DIR, 'this tree must carry both projects for the three-ledger cases');
  const world = mkWorld();
  commitFile(world.repo, CTM_LEDGER, EMPTY_LEDGER, 'ctm ledger');
  commitFile(world.repo, AGENT_LEDGER, EMPTY_LEDGER, 'agent ledger');
  commitFile(world.repo, ROOT_LEDGER, EMPTY_LEDGER, 'root ledger');
  return world;
}

function decisionEntry(file, title, hint) {
  return { file, test: title, evidenceHint: hint === undefined ? null : hint };
}

function unitFor(file, cases) {
  return { kind: 'test', identityKey: `test:${file}`, phase: '', file, cases, paths: [file] };
}

function decisionFor(entries) {
  return { entries, units: entries.map((entry) => unitFor(entry.file, [entry.test])) };
}

// `YYYY-MM-DD` + n days, the same arithmetic the module does — spelled here so the assertion is an
// independent check rather than a copy of the implementation.
function addDays(day, days) {
  const date = new Date(`${day}T00:00:00.000Z`);
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}

describe('ledgerFor maps a file to the ledger of the project that owns it', () => {
  test('ctm, agent and root test files map to three ledgers, with project-relative entries', () => {
    assert.deepStrictEqual(autoQuarantine.ledgerFor(`${CTM_DIR}/tests-integration/host-death-drain.test.js`), {
      project: CTM_PROJECT, ledger: CTM_LEDGER, file: 'tests-integration/host-death-drain.test.js',
    });
    assert.deepStrictEqual(autoQuarantine.ledgerFor(`${AGENT_DIR}/tests/x.test.js`), {
      project: AGENT_PROJECT, ledger: AGENT_LEDGER, file: 'tests/x.test.js',
    });
    assert.deepStrictEqual(autoQuarantine.ledgerFor('tests/x.test.js'), {
      project: 'root', ledger: ROOT_LEDGER, file: 'tests/x.test.js',
    });
  });

  // The four shapes the QUEUE can actually produce — a repo-root-relative path, a ctm path, an
  // agent path, and a path inside a THIRD project directory (the installer workspace here, its own
  // workspace in the OSS export). Three of the four are ledger-owning workspaces; the repo-root path is
  // the root ledger. Every one resolves to a ledger the tree's own readers know, so a
  // wrong-ledger write is impossible by construction.
  test('the four queue-produced shapes each map to a real ledger, never to a wrong one', () => {
    const cases = [
      ['tests/x.test.js', { project: 'root', ledger: ROOT_LEDGER, file: 'tests/x.test.js' }],
      [`${CTM_DIR}/tests/x.test.js`, { project: CTM_PROJECT, ledger: CTM_LEDGER, file: 'tests/x.test.js' }],
      [`${AGENT_DIR}/tests/x.test.js`, { project: AGENT_PROJECT, ledger: AGENT_LEDGER, file: 'tests/x.test.js' }],
    ];
    if (INSTALLER_DIR) {
      cases.push([`${INSTALLER_DIR}/tests-integration/x.test.js`, {
        project: INSTALLER_ID, ledger: `${INSTALLER_DIR}/tests/quarantine.json`, file: 'tests-integration/x.test.js',
      }]);
    }
    for (const [input, expected] of cases) {
      assert.deepStrictEqual(autoQuarantine.ledgerFor(input), expected, input);
      // The ledger lives in the project that OWNS the file, always as `tests/quarantine.json` — the
      // one path `tools/exemption-expiry-lint.js`'s provider table and `lib/landing/gate.js`'s ledger
      // discovery both read (the root ledger is the tree root's own, `''`-prefixed).
      const owningDir = expected.project === 'root' ? '' : DIRS[expected.project];
      assert.strictEqual(expected.ledger, path.posix.join(owningDir, 'tests/quarantine.json'));
      // Round-trip: the entry's project-relative `file`, resolved from the ledger's own project
      // directory, names the SAME path the queue was handed — a reader of the ledger can always find
      // the file it names, and the mapping never crosses projects.
      assert.strictEqual(path.posix.join(owningDir, expected.file), input, `round-trip for ${input}`);
    }
    // A leading `./` and a Windows-separated spelling of the SAME path resolve identically — the queue
    // never gets to spell one file two ways and land two entries.
    assert.deepStrictEqual(autoQuarantine.ledgerFor(`./${CTM_DIR}/tests/x.test.js`), autoQuarantine.ledgerFor(`${CTM_DIR}/tests/x.test.js`));
    assert.deepStrictEqual(
      autoQuarantine.ledgerFor(`${CTM_DIR}\\tests\\x.test.js`),
      autoQuarantine.ledgerFor(`${CTM_DIR}/tests/x.test.js`),
    );
  });

  // A file the LEDGER cannot carry — an absolute, home-shaped path,
  // which is exactly what a bad attribution would produce — REFUSES the write (`{skipped:
  // 'invalid_ledger'}`) instead of landing in the root ledger and then failing `validateQuarantine` in
  // somebody else's run. The refusal is what `never-block-settle.js` turns into
  // `fix_forward`/`quarantine_refused:invalid_ledger`.
  test('a path no ledger may carry refuses instead of being written to the root ledger', async () => {
    const world = mkWorld();
    commitFile(world.repo, ROOT_LEDGER, EMPTY_LEDGER, 'root ledger');
    const tip = head(world);
    const built = await autoQuarantine.buildQuarantineCommit(world.repo, {
      tip,
      ledger: ROOT_LEDGER,
      entries: autoQuarantine.entriesFor({
        decision: { entries: [{ file: HOME_SHAPED_PATH, test: '(file)', evidenceHint: null }] },
        verifierTip: tip,
        fixRequestId: 'fixreq-unmappable',
      }),
      fixRequestId: 'fixreq-unmappable',
    });
    // This assertion was rebased: the refusal is UNCHANGED (nothing is written — see the ref/ledger
    // checks below), and the result now also REPORTS the single dropped row, whose `reason` carries no path.
    assert.strictEqual(built.skipped, 'invalid_ledger');
    assert.strictEqual(built.dropped.length, 1, JSON.stringify(built.dropped));
    assert.ok(!/(?:\/Users\/|\/home\/)/.test(built.dropped[0].file), `dropped file carries a home path: ${built.dropped[0].file}`);
    assert.strictEqual(built.dropped[0].test, '(file)');
    assert.match(built.dropped[0].reason, /home path/);
    assert.ok(!/(?:\/Users\/|\/home\/)/.test(built.dropped[0].reason), `reason carries a home path: ${built.dropped[0].reason}`);
    // …and NOTHING was created: no ref, no commit, no entry anywhere.
    const ref = runGitRaw(world.repo, ['rev-parse', '--verify', '--quiet', 'refs/heads/land-quarantine/fixreq-unmappable-root']);
    assert.notStrictEqual(ref.status, 0, 'a refused build creates no ref');
    assert.strictEqual(gitIn(world.repo, ['show', `${tip}:${ROOT_LEDGER}`]), EMPTY_LEDGER, 'the ledger at the tip is untouched');
  });
});

describe('the built quarantine commit', () => {
  test('exactly the one ledger path changes, parent is the tip, trailers are present, and the commit is isolated', async () => {
    const world = ledgerWorld();
    const tip = head(world);
    const built = await autoQuarantine.buildQuarantineCommit(world.repo, {
      tip,
      ledger: CTM_LEDGER,
      entries: autoQuarantine.entriesFor({
        decision: decisionFor([decisionEntry(`${CTM_DIR}/tests-integration/a.test.js`, 'the scratch case')]),
        verifierTip: tip,
        fixRequestId: 'fixreq-4a',
      }),
      fixRequestId: 'fixreq-4a',
    });
    assert.ok(built.commit, JSON.stringify(built));

    const changed = gitIn(world.repo, ['diff-tree', '--no-commit-id', '--name-only', '-r', built.commit])
      .split('\n').filter(Boolean);
    assert.deepStrictEqual(changed, [CTM_LEDGER]);
    assert.strictEqual(gitIn(world.repo, ['rev-parse', `${built.commit}^`]).trim(), tip);

    const body = gitIn(world.repo, ['log', '-1', '--format=%B', built.commit]);
    assert.match(body, /land: quarantine 1 case\(s\) for fix-request fixreq-4a \(auto\)/);
    assert.match(body, /Quarantine-By: land-verifier/);
    assert.match(body, /Fix-Request: fixreq-4a/);

    // The classifier's own two functions, on the commit's own path list.
    assert.deepStrictEqual(checkIsolated.classifyFiles(changed), { batchFiles: [], followupFiles: [CTM_LEDGER] });
    assert.strictEqual(checkIsolated.checkIsolatedCommit(changed).ok, true);
    assert.strictEqual(built.ref, `refs/heads/land-quarantine/fixreq-4a-${CTM_PROJECT}`);
  });

  test('the resulting ledger passes validateQuarantine; owner, term and evidence hold', async () => {
    const world = ledgerWorld();
    const tip = head(world);
    const built = await autoQuarantine.buildQuarantineCommit(world.repo, {
      tip,
      ledger: CTM_LEDGER,
      entries: autoQuarantine.entriesFor({
        decision: decisionFor([decisionEntry(`${CTM_DIR}/tests/x.test.js`, 'the case', `EXIT-HANG\n  at ${HOME_SHAPED_PATH}:1`)]),
        verifierTip: tip,
        fixRequestId: 'fixreq-4b',
      }),
      fixRequestId: 'fixreq-4b',
    });
    assert.ok(built.commit, JSON.stringify(built));

    const raw = gitIn(world.repo, ['show', `${built.commit}:${CTM_LEDGER}`]);
    // Throws `QuarantineValidationError` on any schema problem, home path or deny term.
    const validated = quarantineLib.validateQuarantine(JSON.parse(raw));
    assert.strictEqual(validated.entries.length, 1);
    const [entry] = validated.entries;
    assert.strictEqual(entry.file, 'tests/x.test.js');
    assert.strictEqual(entry.test, 'the case');
    assert.strictEqual(entry.owner, 'land-verifier');
    assert.strictEqual(entry.expires, addDays(entry.created, 7));
    // The ledger is EXPORTED, so the row may carry no private identifier: the note is a constant and the
    // evidence names the failure generically — never the verified landing tip (`verify-main-<sha>.log`,
    // "failed on <sha>") and never the fix-request id.
    assert.strictEqual(entry.note, 'auto-quarantined by the landing queue');
    assert.match(entry.evidence, /^landing verifier: failed on the merged tip/);
    assert.match(entry.evidence, /EXIT-HANG/);
    assert.ok(!/[0-9a-f]{7,}/.test(entry.evidence), `evidence carries a 7+-hex id: ${entry.evidence}`);
    assert.ok(!JSON.stringify(entry).includes('fixreq-4b'), `a fix-request id reached the row: ${JSON.stringify(entry)}`);
    assert.ok(!/(?:\/Users\/|\/home\/)/.test(entry.evidence), `home path in evidence: ${entry.evidence}`);
    assert.ok(!/(^|[\s('"[=:])\//.test(entry.evidence), `absolute path in evidence: ${entry.evidence}`);
  });

  test('a ref is not proof — coverage is read from the tip ledger, never the job', async () => {
    // A second build read as a bare `{ skipped: 'exists' }` — "a ref with this name is already there" —
    // means a landed job's ref keeps being refused, so the ledger entry it should have carried is not
    // honoured: the
    // red was never covered and never re-quarantined. An earlier fix made the JOB that owns the ref decide instead —
    // and experience then showed the job is not proof either: a release lifted the
    // rows off main while the ref (and its landed job) survived, so `already_quarantined` was reported with
    // ZERO rows actually in the ledger. Coverage is now read from `git show <tip>:<ledger>` alone.
    const world = ledgerWorld();
    const tip = head(world);
    const input = {
      ledger: CTM_LEDGER,
      entries: autoQuarantine.entriesFor({
        decision: decisionFor([decisionEntry(`${CTM_DIR}/tests/x.test.js`, 'the third case')]),
        verifierTip: tip,
        fixRequestId: 'fixreq-t2',
      }),
      fixRequestId: 'fixreq-t2',
    };
    const first = await autoQuarantine.buildQuarantineCommit(world.repo, { ...input, tip });
    assert.ok(first.commit, JSON.stringify(first));
    assert.strictEqual(first.requarantined, false);

    // (a) the ref EXISTS, its job LANDED **and the row is in the ledger at the verified tip** → covered:
    //     `exists`, nothing rebuilt, the base ref untouched.
    commitFile(world.repo, CTM_LEDGER, `${JSON.stringify({ entries: first.entries }, null, 2)}\n`, 'the landed quarantine row');
    const landedTip = head(world);
    const covered = await autoQuarantine.buildQuarantineCommit(world.repo, { ...input, tip: landedTip, refJob: { state: 'landed' } });
    assert.strictEqual(covered.skipped, 'exists', JSON.stringify(covered));
    assert.strictEqual(covered.covered, true);
    assert.strictEqual(gitIn(world.repo, ['rev-parse', first.ref]).trim(), first.commit);

    // (a2) the job is still IN FLIGHT (queued): the tip cannot carry its rows yet, and it WILL add them →
    //      covered `pending`, nothing rebuilt (a second sighting before the first job lands).
    const inFlight = await autoQuarantine.buildQuarantineCommit(world.repo, { ...input, tip, refJob: { state: 'queued' } });
    assert.strictEqual(inFlight.skipped, 'exists', JSON.stringify(inFlight));
    assert.strictEqual(inFlight.covered, true);
    assert.strictEqual(inFlight.pending, true);
    assert.deepStrictEqual(inFlight.entryKeys, []);

    // (b) the re-based fixture: the SAME covered job, but the tip ledger does NOT carry the
    //     row (a release lifted it) → NOT covered. RE-QUARANTINE under the first free `-r<N>` (here `-r2`),
    //     never a force-update of the old ref — the assertion the live incident failed.
    const released = await autoQuarantine.buildQuarantineCommit(world.repo, { ...input, tip, refJob: { state: 'landed' } });
    assert.ok(released.commit, JSON.stringify(released));
    assert.strictEqual(released.covered, undefined);
    assert.strictEqual(released.requarantined, true);
    assert.strictEqual(released.ref, `refs/heads/land-quarantine/fixreq-t2-${CTM_PROJECT}-r2`);
    assert.match(gitIn(world.repo, ['log', '-1', '--format=%B', released.commit]), /Re-Quarantine: the red is not covered/);
    assert.strictEqual(gitIn(world.repo, ['rev-parse', first.ref]).trim(), first.commit, 'the old ref is never force-updated');

    // (c) the job FAILED → the ref is not proof either; the next free ref is `-r3`.
    const again = await autoQuarantine.buildQuarantineCommit(world.repo, { ...input, tip, refJob: { state: 'failed' } });
    assert.ok(again.commit, JSON.stringify(again));
    assert.strictEqual(again.requarantined, true);
    assert.strictEqual(again.ref, `refs/heads/land-quarantine/fixreq-t2-${CTM_PROJECT}-r3`);

    // (d) a MISSING job is treated the same way, and the next free ref is `-r4` — the cap counts up.
    const third = await autoQuarantine.buildQuarantineCommit(world.repo, { ...input, tip, refJob: null });
    assert.strictEqual(third.ref, `refs/heads/land-quarantine/fixreq-t2-${CTM_PROJECT}-r4`);
  });

  test('an entry the ledger already carries is never appended twice', async () => {
    const world = mkWorld();
    // The row is IN DATE, which is the only case this claim is about: the expiry rule says a lapsed row stops
    // quarantining, so a lapsed one is RENEWED (the case below), never silently treated as coverage.
    const existing = {
      file: 'tests/x.test.js',
      test: 'the third case',
      evidence: `${CTM_DIR}/tests/.deflake/x.log 3/10 pass`,
      owner: 'maintainer',
      created: '2026-11-01',
      expires: '2099-01-01',
    };
    commitFile(world.repo, CTM_LEDGER, `${JSON.stringify({ entries: [existing] }, null, 2)}\n`, 'ledger with one entry');
    const tip = head(world);
    const built = await autoQuarantine.buildQuarantineCommit(world.repo, {
      tip,
      ledger: CTM_LEDGER,
      entries: autoQuarantine.entriesFor({
        decision: decisionFor([
          decisionEntry(`${CTM_DIR}/tests/x.test.js`, 'the third case'),
          decisionEntry(`${CTM_DIR}/tests/y.test.js`, 'the other case'),
        ]),
        verifierTip: tip,
        fixRequestId: 'fixreq-dup',
      }),
      fixRequestId: 'fixreq-dup',
    });
    assert.ok(built.commit, JSON.stringify(built));
    const written = JSON.parse(gitIn(world.repo, ['show', `${built.commit}:${CTM_LEDGER}`]));
    assert.deepStrictEqual(written.entries.map((entry) => entry.test), ['the third case', 'the other case']);
    quarantineLib.validateQuarantine(written);

    // …and a build whose entries are ALL already there writes nothing at all.
    const allDuplicate = await autoQuarantine.buildQuarantineCommit(world.repo, {
      tip,
      ledger: AGENT_LEDGER,
      entries: [],
      fixRequestId: 'fixreq-dup',
    });
    // The refusal now also carries the entry keys the tip ledger already holds, so the caller
    // can report `already_quarantined` + `ledgerNotHonoured` instead of a bare fix-forward.
    assert.deepStrictEqual(allDuplicate, { skipped: 'duplicate_entries', entryKeys: [] });
  });

  test('an EXPIRED row for a still-red test is RENEWED in place — never a duplicate, never skipped', async () => {
    // Expiry: a lapsed row STAYS in the ledger (the runner reports it, the nightly fails on it) but it
    // no longer quarantines, so a run that still names the red must get a fresh row. Reading the lapsed row
    // as coverage answered `duplicate_entries`: the red was reported `already_quarantined` while the gate
    // kept failing it, and no path ever renewed the row — so the red held the fence for good.
    const world = mkWorld();
    const lapsed = {
      file: 'tests/x.test.js',
      test: 'the third case',
      evidence: `${CTM_DIR}/tests/.deflake/x.log 3/10 pass`,
      owner: 'maintainer',
      created: '2026-11-01',
      expires: '2026-11-20',
    };
    commitFile(world.repo, CTM_LEDGER, `${JSON.stringify({ entries: [lapsed] }, null, 2)}\n`, 'ledger whose one row has lapsed');
    const tip = head(world);
    const built = await autoQuarantine.buildQuarantineCommit(world.repo, {
      tip,
      ledger: CTM_LEDGER,
      entries: autoQuarantine.entriesFor({
        decision: decisionFor([decisionEntry(`${CTM_DIR}/tests/x.test.js`, 'the third case')]),
        verifierTip: tip,
        fixRequestId: 'fixreq-renew',
      }),
      fixRequestId: 'fixreq-renew',
    });
    assert.ok(built.commit, `a lapsed row is not coverage: ${JSON.stringify(built)}`);
    assert.notStrictEqual(built.skipped, 'duplicate_entries');
    const written = JSON.parse(gitIn(world.repo, ['show', `${built.commit}:${CTM_LEDGER}`]));
    // ONE row for the key — the renewed one — and it is IN DATE (created today, `created` + 7).
    assert.deepStrictEqual(written.entries.map((entry) => entry.test), ['the third case']);
    assert.strictEqual(written.entries[0].expires, addDays(written.entries[0].created, 7));
    assert.ok(new Date(written.entries[0].expires).getTime() > Date.now(), 'the renewed row quarantines again');
    quarantineLib.validateQuarantine(written);
    // The guarantee is untouched: the renewal commit still changes exactly the one ledger path.
    const changed = gitIn(world.repo, ['diff-tree', '--no-commit-id', '--name-only', '-r', built.commit]).split('\n').filter(Boolean);
    assert.deepStrictEqual(changed, [CTM_LEDGER]);
  });
});

// --- stale-tip duplicate quarantines --------------
//
// The verifier FAILED the culprit, then kept walking and FAILED several STALE tips of main while the FIRST
// quarantine job for that red was in flight and then landed AHEAD of them. Coverage and dedupe were read
// from `git show <tip>:<ledger>` ALONE, so every stale tip looked "not covered": each built its own commit
// on that stale tip and main ended up with duplicate `(file)` rows. The two cases below pin the two
// sources a row may be present in OTHER than the verified tip — the TARGET head's ledger, and the rows an
// IN-FLIGHT append job will add — and prove neither produces a second commit, job or `-r<N>` ref.
describe('a stale verified tip never re-quarantines what main already carries', () => {
  const STALE_FILE = `${CTM_DIR}/tests-integration/stale-tip.test.js`;
  const STALE_TITLE = '(file)';

  test('already covered (a): the row landed on the target AHEAD of the verified tip → no second commit and no `-r2` ref', async () => {
    const world = ledgerWorld();
    const staleTip = head(world);
    const root = landingDir(world);
    const decision = decisionFor([decisionEntry(STALE_FILE, STALE_TITLE)]);

    const first = await autoQuarantine.execute({
      ctx: { root, cwd: world.repo },
      due: { target: 'main', tip: staleTip, config: {} },
      decision,
      identities: [],
    });
    assert.ok(first.jobId, JSON.stringify(first));
    const [firstJob] = jobs(world);
    assert.ok(firstJob.tip, 'the quarantine job carries the commit it built');

    // The queue LANDS it: main moves to the quarantine commit, which sits AHEAD of the verified tip.
    gitIn(world.repo, ['update-ref', 'refs/heads/main', firstJob.tip]);
    queue.updateJob(root, firstJob.id, { state: 'landed' });
    const targetHead = head(world);
    assert.notStrictEqual(targetHead, staleTip, 'main moved ahead of the verified tip');
    assert.match(gitIn(world.repo, ['show', `${targetHead}:${CTM_LEDGER}`]), /stale-tip\.test\.js/, 'main carries the row');
    assert.doesNotMatch(gitIn(world.repo, ['show', `${staleTip}:${CTM_LEDGER}`]), /stale-tip\.test\.js/, 'the verified tip does not');

    // …and now the verifier FAILs the STALE tip for the same file: nothing may be built.
    const again = await autoQuarantine.execute({
      ctx: { root, cwd: world.repo },
      due: { target: 'main', tip: staleTip, config: {} },
      decision,
      identities: [],
    });
    assert.ok(!again.jobId, JSON.stringify(again));
    assert.strictEqual(again.skipped, 'exists', JSON.stringify(again));
    assert.strictEqual(again.refusals.length, 1);
    assert.strictEqual(again.refusals[0].covered, true, JSON.stringify(again.refusals[0]));
    assert.strictEqual(jobs(world).length, 1, 'the stale tip built no second quarantine job');
    const r2 = runGitRaw(world.repo, ['rev-parse', '--verify', '--quiet', `refs/heads/${firstJob.branch}-r2`]);
    assert.notStrictEqual(r2.status, 0, 'no `-r2` re-quarantine ref was created');

    // The fixture distinguishes the two: the SAME build with NO target ref re-quarantines under `-r2` —
    // byte for byte the pre-fix behaviour. The target head's ledger is what
    // saves this red, so this case can never pass for the wrong reason.
    const preFix = await autoQuarantine.buildQuarantineCommit(world.repo, {
      tip: staleTip,
      ledger: CTM_LEDGER,
      entries: autoQuarantine.entriesFor({
        decision,
        verifierTip: staleTip,
        fixRequestId: firstJob.quarantineOf.fixRequestId,
      }),
      fixRequestId: firstJob.quarantineOf.fixRequestId,
      refJob: jobById(world, firstJob.id),
    });
    assert.ok(preFix.commit, JSON.stringify(preFix));
    assert.strictEqual(preFix.requarantined, true);
    assert.strictEqual(preFix.ref, `refs/heads/${firstJob.branch}-r2`);
  });

  test('already covered (b): a first job still IN FLIGHT already covers the row → a second fix request adds nothing', async () => {
    const world = ledgerWorld();
    const tip = head(world);
    const root = landingDir(world);
    const decision = decisionFor([decisionEntry(STALE_FILE, STALE_TITLE)]);

    const first = await autoQuarantine.execute({
      ctx: { root, cwd: world.repo },
      due: { target: 'main', tip, config: {} },
      decision,
      identities: [],
      fixRequestId: 'fixreq-stale-inflight-a',
    });
    assert.ok(first.jobId, JSON.stringify(first));
    assert.strictEqual(jobs(world)[0].state, 'queued', 'the first job has not landed — it is in flight');

    // A DIFFERENT fix-request id for the same file: the ref check cannot cover it, so only the in-flight
    // job's own rows can — which is exactly what the pre-fix path lacked.
    const second = await autoQuarantine.execute({
      ctx: { root, cwd: world.repo },
      due: { target: 'main', tip, config: {} },
      decision,
      identities: [],
      fixRequestId: 'fixreq-stale-inflight-b',
    });
    assert.ok(!second.jobId, JSON.stringify(second));
    assert.strictEqual(second.skipped, 'duplicate_entries', JSON.stringify(second));
    assert.strictEqual(jobs(world).length, 1, 'the in-flight job is the red\'s one quarantine');

    // The fixture distinguishes the two: without the in-flight job's rows the same build APPENDS a second
    // identical entry under its own commit — a duplicate the pre-fix path could land more than once.
    const preFix = await autoQuarantine.buildQuarantineCommit(world.repo, {
      tip,
      ledger: CTM_LEDGER,
      entries: autoQuarantine.entriesFor({
        decision,
        verifierTip: tip,
        fixRequestId: 'fixreq-stale-inflight-b',
      }),
      fixRequestId: 'fixreq-stale-inflight-b',
    });
    assert.ok(preFix.commit, JSON.stringify(preFix));
    assert.strictEqual(preFix.entries.length, 1);
  });
});

// --- the duplicate-rows incident, second half: the RELEASE of duplicate rows ----------------------------------
//
// `buildQuarantineReleaseCommit` matches a candidate to an entry by `file\ttest` and keeps every entry the
// key set does not name, so ONE release commit removes ALL rows sharing the released key — the cleanup the
// three duplicate rows above will eventually need. The case proves the whole chain (the pure candidate
// selector and the commit builder) rather than trusting the filter's shape by reading it.
describe('a release removes EVERY row that shares the released key', () => {
  test('two identical rows for one key are both removed in the ONE release commit', async () => {
    const world = mkWorld();
    const row = (note) => ({
      file: 'tests/dup.test.js',
      test: '(file)',
      evidence: 'landing log verify-main-abcdef123456.log: failed on abcdef123456',
      owner: 'maintainer',
      created: '2026-11-20',
      expires: '2026-11-27',
      note,
    });
    const entries = [row('fix-request 0'), row('fix-request 0')];
    commitFile(world.repo, CTM_LEDGER, `${JSON.stringify({ entries }, null, 2)}\n`, 'the duplicated ledger');
    const tip = head(world);
    // The key, spelled the way `tools/quarantine-lib.js#quarantineKey` spells it.
    assert.strictEqual(quarantineLib.quarantineKey('tests/dup.test.js', '(file)'), 'tests/dup.test.js\t(file)');

    const candidates = quarantineLib.releaseCandidates(
      entries,
      { 'tests/dup.test.js\t(file)': 3 },
      { passes: 3 },
    );
    assert.strictEqual(candidates.length, 2, 'BOTH duplicate rows are release candidates');
    assert.deepStrictEqual(candidates.map((c) => c.reason), ['consecutive_passes', 'consecutive_passes']);

    const built = await autoQuarantine.buildQuarantineReleaseCommit(world.repo, { tip, ledger: CTM_LEDGER, candidates });
    assert.ok(built.commit, JSON.stringify(built));
    assert.strictEqual(built.removed.length, 2, 'the one commit removed both rows');
    const changed = gitIn(world.repo, ['diff-tree', '--no-commit-id', '--name-only', '-r', built.commit])
      .split('\n').filter(Boolean);
    assert.deepStrictEqual(changed, [CTM_LEDGER]);
    const written = JSON.parse(gitIn(world.repo, ['show', `${built.commit}:${CTM_LEDGER}`]));
    assert.deepStrictEqual(written.entries, [], 'no duplicate row survives the release');
    quarantineLib.validateQuarantine(written);
  });
});

describe('execute — one commit and one job per ledger', () => {
  test('entries for a ctm file and a root file produce two urgent quarantine jobs', async () => {
    const world = ledgerWorld();
    const tip = head(world);
    const entries = [
      decisionEntry(`${CTM_DIR}/tests-integration/a.test.js`, 'a ctm case'),
      decisionEntry('tests/b.test.js', 'a root case'),
    ];
    const decision = decisionFor(entries);
    const out = await autoQuarantine.execute({
      ctx: { root: landingDir(world), cwd: world.repo },
      due: { target: 'main', tip, config: {} },
      decision,
      identities: [],
    });
    assert.ok(out.jobId, JSON.stringify(out));
    assert.strictEqual(out.jobs.length, 2);
    assert.deepStrictEqual(out.jobs.map((job) => job.ledger).sort(), [CTM_LEDGER, ROOT_LEDGER].sort());

    const queued = jobs(world);
    assert.strictEqual(queued.length, 2);
    assert.deepStrictEqual(queueOrder(world).sort(), queued.map((job) => job.id).sort());
    for (const job of queued) {
      assert.strictEqual(job.kind, 'quarantine');
      assert.strictEqual(job.priority, 'urgent');
      assert.strictEqual(job.priorityHistory[0].reason, 'auto_quarantine');
      assert.strictEqual(job.submittedBy.session, null);
      assert.strictEqual(job.state, 'queued');
      assert.strictEqual(job.quarantineOf.fixRequestId, fixRequest.requestId('quarantine_fix', decision.units));
      assert.strictEqual(job.quarantineOf.verifierTip, tip);
      assert.match(job.branch, /^land-quarantine\//);
      const changed = gitIn(world.repo, ['diff-tree', '--no-commit-id', '--name-only', '-r', job.tip])
        .split('\n').filter(Boolean);
      assert.deepStrictEqual(changed, [job.quarantineOf.ledger]);
      const written = JSON.parse(gitIn(world.repo, ['show', `${job.tip}:${job.quarantineOf.ledger}`]));
      assert.strictEqual(written.entries.length, 1);
      // The written row carries no private identifier: no 7+-hex commit id and no fix-request id (the
      // real 16-hex digest the queue minted stays on the job record, `quarantineOf.fixRequestId`).
      assert.strictEqual(written.entries[0].note, 'auto-quarantined by the landing queue');
      assert.ok(!/[0-9a-f]{7,}/.test(JSON.stringify(written.entries[0])), `row carries a 7+-hex id: ${JSON.stringify(written.entries[0])}`);
      assert.ok(!JSON.stringify(written.entries[0]).includes(job.quarantineOf.fixRequestId), `row carries the fix-request id: ${JSON.stringify(written.entries[0])}`);
      assert.ok(job.quarantineOf.fixRequestId, 'the fixture must carry a real fix-request id');
    }
  });

  test('the ref suffix id is the id settle PASSED IN, never one recomputed from decision.units', async () => {
    // `settle` hashes its request id over `requestUnits = [...units, ...phaseUnitsFrom(
    // unattributable)]` — the test units PLUS a phase-level unit for every unattributable identity — and
    // hands that same id to `execute`. Here the decision's OWN units hash to a DIFFERENT id (no phase
    // unit), so the two spellings are distinguishable: the old `execute` recomputed from `decision.units`
    // and the ref, the ledger note and the row named different requests for one red.
    const world = ledgerWorld();
    const tip = head(world);
    const decision = decisionFor([decisionEntry(`${CTM_DIR}/tests-integration/a.test.js`, 'a ctm case')]);
    // The id `settle` writes: the same `kind` over `decision.units` PLUS an unattributable phase unit.
    const supplied = fixRequest.requestId('quarantine_fix', [
      ...decision.units,
      { kind: 'phase', identityKey: 'phase\u0000memda-unit\u0000memda-unit', phase: 'memda-unit', file: null, cases: [], paths: [] },
    ]);
    const recomputed = fixRequest.requestId('quarantine_fix', decision.units);
    assert.notStrictEqual(supplied, recomputed, 'the fixture must distinguish the two ids');

    const out = await autoQuarantine.execute({
      ctx: { root: landingDir(world), cwd: world.repo },
      due: { target: 'main', tip, config: {} },
      decision,
      identities: [],
      fixRequestId: supplied,
    });
    assert.ok(out.jobId, JSON.stringify(out));
    const [job] = jobs(world);
    assert.strictEqual(job.quarantineOf.fixRequestId, supplied, 'the job names the id settle wrote');
    assert.strictEqual(job.branch, `land-quarantine/${supplied}-${CTM_PROJECT}`, 'the ref suffix is that id');
    const written = JSON.parse(gitIn(world.repo, ['show', `${job.tip}:${job.quarantineOf.ledger}`]));
    // The id correlation lives on the job record and the ref, NEVER in the exported ledger row.
    assert.strictEqual(written.entries[0].note, 'auto-quarantined by the landing queue', 'the ledger note is constant');
    assert.ok(!JSON.stringify(written.entries[0]).includes(supplied), `the ledger row carries the fix-request id: ${JSON.stringify(written.entries[0])}`);
    assert.ok(!/[0-9a-f]{7,}/.test(JSON.stringify(written.entries[0])), `row carries a 7+-hex id: ${JSON.stringify(written.entries[0])}`);
  });

  test('execute with no entries refuses with a reason instead of building anything', async () => {
    const world = ledgerWorld();
    const out = await autoQuarantine.execute({
      ctx: { root: landingDir(world), cwd: world.repo },
      due: { target: 'main', tip: head(world), config: {} },
      decision: { entries: [] },
      identities: [],
    });
    assert.deepStrictEqual(out, { skipped: 'no_entries' });
    assert.strictEqual(jobs(world).length, 0);
  });
});

// --- an enqueued quarantine asks the RUNNING job to stop ---------
//
// `queue.enqueue` only SORTS the job — it never asks the running lower-priority gate to stop. The
// quarantine is urgent, so it must issue the same preempt `land submit --priority urgent` issues
// (`queue-priority.js#requestPreemptFor`), or it waits behind a whole normal batch (measured 282 s). The
// job is already queued, so a preempt that cannot be written is REPORTED, never fatal.
describe('enqueueing a quarantine preempts the running lower-ranked job', () => {
  test('the running normal job carries the preempt request for the new quarantine job', async () => {
    const world = ledgerWorld();
    const tip = head(world);
    const root = landingDir(world);
    // A NORMAL job, already running under a LIVE lease that carries the `stop` cap (the helper writes
    // this process's own pid), so `requestPreemptLocked` reaches the write.
    const running = seedJob(world, { id: 'aaa-running-normal', branch: 'b-normal', tip: world.base, session: null });
    queue.updateJob(root, running.id, { state: 'in_progress' });
    holdLease(world);

    const out = await autoQuarantine.execute({
      ctx: { root, cwd: world.repo },
      due: { target: 'main', tip, config: {} },
      decision: decisionFor([decisionEntry(`${CTM_DIR}/tests-integration/a.test.js`, 'preempt a ctm case')]),
      identities: [],
    });
    assert.ok(out.jobId, JSON.stringify(out));

    // The running job carries the preempt request the fresh urgent job wrote — `forJob` names it.
    const stopped = jobById(world, running.id);
    assert.ok(stopped.stopRequest, JSON.stringify(stopped));
    assert.strictEqual(stopped.stopRequest.kind, 'preempt');
    assert.strictEqual(stopped.stopRequest.forJob, out.jobId);
    assert.strictEqual(stopped.stopRequest.reason, 'auto_quarantine');
    assert.strictEqual(stopped.stopRequest.by, 'land-verifier');
  });

  test('with nothing running the preempt is a no-op — the quarantine job is still queued', async () => {
    const world = ledgerWorld();
    const tip = head(world);
    const out = await autoQuarantine.execute({
      ctx: { root: landingDir(world), cwd: world.repo },
      due: { target: 'main', tip, config: {} },
      decision: decisionFor([decisionEntry(`${CTM_DIR}/tests-integration/b.test.js`, 'preempt nothing running')]),
      identities: [],
    });
    assert.ok(out.jobId, JSON.stringify(out));
    assert.strictEqual(jobs(world).length, 1, 'the quarantine job is queued regardless of the preempt outcome');
  });
});

// --- a pre-existing bad ledger row never sinks a quarantine batch ------------------
describe('a bad row already in the ledger does not refuse the new entries', () => {
  // A ledger whose ONE existing row carries a home path (`test`), which `validateQuarantine` refuses.
  // Built at RUN TIME so the checked-in source carries no home-path literal.
  const BAD_LEDGER = `${JSON.stringify({
    entries: [{
      file: 'tests/bad.test.js',
      test: `diagnostic report(s): ${HOME_SHAPED_PATH}`,
      evidence: 'landing log verify-deadbeef.log: failed on deadbeef',
      owner: 'land-verifier',
      created: '2026-11-20',
      expires: '2026-12-01',
      note: 'fix-request preexisting',
    }],
  }, null, 2)}\n`;

  test('2 clean new entries are written; the bad existing row is surfaced as `preexisting`, and NOT invalid_ledger', async () => {
    const world = mkWorld();
    commitFile(world.repo, CTM_LEDGER, BAD_LEDGER, 'ctm ledger already carrying one bad row');
    const tip = head(world);
    const clean = [
      decisionEntry(`${CTM_DIR}/tests/unit-a.test.js`, 'bad-row clean a'),
      decisionEntry(`${CTM_DIR}/tests/unit-b.test.js`, 'bad-row clean b'),
    ];
    const built = await autoQuarantine.buildQuarantineCommit(world.repo, {
      tip,
      ledger: CTM_LEDGER,
      entries: autoQuarantine.entriesFor({ decision: decisionFor(clean), verifierTip: tip, fixRequestId: 'fixreq-f3' }),
      fixRequestId: 'fixreq-f3',
    });

    // The batch IS built — the pre-existing refusal does not sink it, and nothing new was dropped.
    assert.ok(built.commit, `a pre-existing bad row must not refuse the batch: ${JSON.stringify(built)}`);
    assert.strictEqual(built.skipped, undefined, JSON.stringify(built));
    assert.deepStrictEqual(built.entries.map((entry) => entry.test), clean.map((entry) => entry.test), 'BOTH clean rows are written');
    assert.deepStrictEqual(built.dropped || [], [], 'no NEW entry was dropped');

    // The bad row ALREADY in the ledger is surfaced, identified, with a path-free reason.
    assert.strictEqual(built.preexisting.length, 1, JSON.stringify(built.preexisting));
    assert.strictEqual(built.preexisting[0].file, 'tests/bad.test.js');
    assert.ok(!/(?:\/Users\/|\/home\/)/.test(built.preexisting[0].test), `preexisting test carries a home path: ${built.preexisting[0].test}`);
    assert.match(built.preexisting[0].reason, /home path/);
    assert.ok(!/(?:\/Users\/|\/home\/)/.test(built.preexisting[0].reason), `preexisting reason carries a home path: ${built.preexisting[0].reason}`);

    // The committed ledger carries the pre-existing row PLUS the 2 clean rows.
    const written = JSON.parse(gitIn(world.repo, ['show', `${built.commit}:${CTM_LEDGER}`]));
    assert.strictEqual(written.entries.length, 3);
    // The guarantee is untouched: the commit still changes exactly the one ledger path.
    const changed = gitIn(world.repo, ['diff-tree', '--no-commit-id', '--name-only', '-r', built.commit])
      .split('\n').filter(Boolean);
    assert.deepStrictEqual(changed, [CTM_LEDGER]);
  });

  test('a clean ledger returns NO preexisting field (the shape is unchanged)', async () => {
    const world = ledgerWorld();
    const tip = head(world);
    const built = await autoQuarantine.buildQuarantineCommit(world.repo, {
      tip,
      ledger: CTM_LEDGER,
      entries: autoQuarantine.entriesFor({
        decision: decisionFor([decisionEntry(`${CTM_DIR}/tests/clean.test.js`, 'bad-row clean')]),
        verifierTip: tip,
        fixRequestId: 'fixreq-f3-clean',
      }),
      fixRequestId: 'fixreq-f3-clean',
    });
    assert.ok(built.commit, JSON.stringify(built));
    assert.strictEqual(Object.hasOwn(built, 'preexisting'), false, 'a clean ledger adds no `preexisting` key');
  });
});

// --- settle's own wiring (the flag-off row, and the refused-executor row) --------------------------------

const SCRATCH_TEST = `${CTM_DIR}/tests/never-block-quarantine-scratch.test.js`;

// A scratch world with two members — neither of which touches SCRATCH_TEST — and the settle inputs of a
// quarantine decision (`never-block.test.js#makeCase`'s shape, with every other side effect stubbed).
function settleCase() {
  const world = mkWorld();
  const tips = [
    commitFile(world.repo, `${CTM_DIR}/tests/filler-a.test.js`, 'a\n', 'member a'),
    commitFile(world.repo, `${CTM_DIR}/tests/filler-b.test.js`, 'b\n', 'member b'),
  ];
  const reason = 'the settle scratch case';
  const logText = [
    '[test-gate] >>> ctm-tests',
    '[test-suite] FAILED (1 file(s)):',
    `  - ${SCRATCH_TEST}: ${reason}`,
  ].join('\n');
  return {
    world,
    args: {
      ctx: { root: landingDir(world), cwd: world.repo },
      due: { target: 'main', tip: tips[tips.length - 1], base: world.base, config: { regenerate: [] } },
      logText,
      base: world.base,
      members: tips.map((tip, index) => ({ id: `job-${index}`, jobId: `job-${index}`, tip })),
      diagnosis: {
        identities: [{ kind: 'test', phase: '', key: SCRATCH_TEST, project: null, detail: [], reason, loadAttributed: false }],
        triaged: { skipped: null },
      },
      jobId: 'verify-main-auto-quarantine',
      row: (entry) => entry,
      deps: { recordVerdict: () => null },
    },
  };
}

function withEnv(name, value, body) {
  const original = process.env[name];
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
  try {
    return body();
  } finally {
    if (original === undefined) delete process.env[name];
    else process.env[name] = original;
  }
}

describe('settle defaults deps.quarantine to the real executor while the flag is on', () => {
  test('LAND_AUTO_QUARANTINE=0 → fix_forward quarantine_unavailable, no job', async () => {
    const { world, args } = settleCase();
    await withEnv('LAND_AUTO_QUARANTINE', '0', async () => {
      const result = await neverBlockSettle.settle(args);
      assert.strictEqual(result.reason, 'never_block_fix_forward');
      assert.strictEqual(result.action, 'fix_forward');
      assert.strictEqual(result.decision, 'quarantine_unavailable');
      assert.strictEqual(jobs(world).length, 0);
      assert.strictEqual(fs.existsSync(fixRequest.fixRequestsDir(args.ctx.root)), true);
    });
  });

  test('a refused executor records fix_forward quarantine_refused:<why>, one row', async () => {
    const { world, args } = settleCase();
    const original = autoQuarantine.execute;
    autoQuarantine.execute = async () => ({ skipped: 'exists' });
    try {
      const result = await neverBlockSettle.settle(args);
      assert.strictEqual(result.action, 'fix_forward');
      assert.strictEqual(result.decision, 'quarantine_refused:exists');
      assert.strictEqual(jobs(world).length, 0);
      const rows = metricLines(world).filter((line) => line.event === 'never_block');
      assert.strictEqual(rows.length, 1);
      assert.strictEqual(rows[0].action, 'fix_forward');
      assert.strictEqual(rows[0].reason, 'quarantine_refused:exists');
    } finally {
      autoQuarantine.execute = original;
    }
  });

  test('with the default executor wire, settle quarantines and enqueues one urgent job', async () => {
    const { world, args } = settleCase();
    const result = await neverBlockSettle.settle(args);
    assert.strictEqual(result.action, 'quarantine');
    assert.strictEqual(result.decision, 'quarantined');
    assert.ok(result.job, JSON.stringify(result));
    const queued = jobs(world);
    assert.strictEqual(queued.length, 1);
    assert.strictEqual(queued[0].kind, 'quarantine');
    assert.strictEqual(queued[0].id, result.job);
  });
});

// --- every untouched-test identity reaches the EXISTING 7-day ledger ---------------
//
// Observably, settling a red appends one 7-day ledger row per untouched test identity: the row lands
// in the owning project's own ledger, keyed by the project-relative file path, exactly like a hand
// entry. Nothing about an untouched test is handed to a fix session.
//
// THE GAP THIS CLOSES. `decide()`'s step-4 guard used to be `!staticOrLint.length`, which read the units rule as a
// property of the RED rather than of the UNITS — so a verifier run that named a failing TEST and a LINT
// row quarantined nothing at all and handed the untouched test to a fix session instead. That rule is about
// units (a lint/static unit is never turned into a ledger entry); the guard is now narrowed to the test
// units, so the untouched test reaches the ledger it always should have.
//
// NO new ledger is introduced: this is `tests/quarantine.json` of the project that OWNS the file,
// through `auto-quarantine.js#ledgerFor`, exactly the file every hand entry lives in.

// A verifier-log shape: TWO phases. `ctm-tests` names one failing test file whose row carries CASE
// TITLES; `ctm-lint` names one lint command and its violated path. The mixed red is the case the old
// guard dropped on the floor; both paths come from the layout table, never a literal.
const MIXED_TEST = `${CTM_DIR}/tests/never-block-mixed-red.test.js`;
const MIXED_LINT_PATH = `${CTM_DIR}/lib/landing/mixed-red.js`;

function mixedRedLog() {
  return [
    '[test-gate] failing: phase=ctm-tests rc=1 at=2020-01-02T22:20:56Z',
    '[test-gate] >>> ctm-tests',
    '[test-suite] FAILED (1 file(s)):',
    `  - ${MIXED_TEST}: the mixed case; the other mixed case`,
    '[test-gate] FAIL  ctm-tests (exit 1, 10s wall)',
    '[test-gate] failing: phase=ctm-lint rc=1 at=2020-01-02T22:21:10Z',
    '[test-gate] >>> ctm-lint',
    '[lint-parallel] FAIL node tools/layout-literal-lint.js',
    `  - ${MIXED_LINT_PATH}: 12: a hardcoded directory literal`,
    '[test-gate] FAIL  ctm-lint (exit 1, 4s wall)',
  ].join('\n');
}

// Two members, NEITHER of which touches MIXED_TEST: the untouched case this is for.
function mixedRedWorld() {
  const world = ledgerWorld();
  const tips = [
    commitFile(world.repo, `${CTM_DIR}/tests/filler-a.test.js`, 'a\n', 'member a'),
    commitFile(world.repo, `${CTM_DIR}/tests/filler-b.test.js`, 'b\n', 'member b'),
  ];
  return { world, tip: tips[tips.length - 1], tips };
}

describe('an untouched test in a MIXED red reaches the existing ledger', () => {
  test('a failing test beside a lint row quarantines BOTH — the test in the CTM ledger, the lint phase in the root ledger', async () => {
    const { world, tip, tips } = mixedRedWorld();
    const result = await neverBlockSettle.settle({
      ctx: { root: landingDir(world), cwd: world.repo },
      due: { target: 'main', tip, base: world.base, config: { regenerate: [] } },
      logText: mixedRedLog(),
      base: world.base,
      members: tips.map((memberTip, index) => ({ id: `job-${index}`, jobId: `job-${index}`, tip: memberTip })),
      // The REAL parser, so the units settle acts on are the ones the log actually names; the base
      // rerun's NEW-vs-V verdict (the other half of the rule) is owned by `triage.js` and its own tests,
      // so this reads "the gate named these".
      diagnosis: { identities: failureIdentity.identitiesFromLog(mixedRedLog()).identities, triaged: { skipped: null } },
      jobId: 'verify-main-mixed-red',
      row: (entry) => entry,
      deps: { recordVerdict: () => null },
    });

    // The test is quarantined — the lint row in the SAME red no longer withholds it.
    assert.strictEqual(result.action, 'quarantine', JSON.stringify(result));
    assert.strictEqual(result.decision, 'quarantined');

    // The ledger count was rebased: the lint row is quarantinable too now ("quarantine the ratchet
    // failures too"), as a whole-PHASE entry in the ROOT ledger, so the mixed red opens TWO jobs — one per
    // ledger — and each job changes exactly its own one ledger path.
    const queued = jobs(world);
    assert.strictEqual(queued.length, 2, JSON.stringify(queued.map((job) => job.quarantineOf && job.quarantineOf.ledger)));
    assert.deepStrictEqual(
      queued.map((job) => job.quarantineOf.ledger).sort(),
      [CTM_LEDGER, ROOT_LEDGER].sort(),
    );
    for (const job of queued) {
      const changed = gitIn(world.repo, ['diff-tree', '--no-commit-id', '--name-only', '-r', job.tip])
        .split('\n').filter(Boolean);
      assert.deepStrictEqual(changed, [job.quarantineOf.ledger], 'exactly the one existing ledger path changed');
    }

    // The CTM ledger carries the TEST entries: the case titles PARSED FROM THE LOG, the
    // project-relative file, the owner, the 7-day term and the fix request the queue just wrote.
    const ctmJob = queued.find((job) => job.quarantineOf.ledger === CTM_LEDGER);
    const added = JSON.parse(gitIn(world.repo, ['show', `${ctmJob.tip}:${CTM_LEDGER}`]));
    quarantineLib.validateQuarantine(added);
    assert.deepStrictEqual(added.entries.map((entry) => entry.test), ['the mixed case', 'the other mixed case']);
    for (const entry of added.entries) {
      assert.strictEqual(entry.file, 'tests/never-block-mixed-red.test.js', 'project-relative, as every entry is');
      assert.strictEqual(entry.owner, 'land-verifier');
      assert.strictEqual(entry.expires, addDays(entry.created, 7));
      assert.strictEqual(entry.note, 'auto-quarantined by the landing queue');
      // No private identifier in the exported row: no 7+-hex commit id, no fix-request id.
      assert.ok(!/[0-9a-f]{7,}/.test(JSON.stringify(entry)), `row carries a 7+-hex id: ${JSON.stringify(entry)}`);
      assert.ok(!JSON.stringify(entry).includes(result.fixRequest), `row carries the fix-request id: ${JSON.stringify(entry)}`);
    }
    assert.ok(!added.entries.some((entry) => (entry.file || '').includes('mixed-red.js')), 'a lint path is never an entry');

    // The ROOT ledger carries the LINT phase entry: `{ file: 'phase:<phase>', test: '<cmd>' }` — the shared
    // spelling the runner worker consumes, never a per-file entry.
    const rootJob = queued.find((job) => job.quarantineOf.ledger === ROOT_LEDGER);
    const rootAdded = JSON.parse(gitIn(world.repo, ['show', `${rootJob.tip}:${ROOT_LEDGER}`]));
    quarantineLib.validateQuarantine(rootAdded);
    assert.deepStrictEqual(rootAdded.entries.map((entry) => ({ file: entry.file, test: entry.test })),
      [{ file: 'phase:ctm-lint', test: 'node tools/layout-literal-lint.js' }]);
    assert.strictEqual(rootAdded.entries[0].owner, 'land-verifier');
    assert.strictEqual(rootAdded.entries[0].note, 'auto-quarantined by the landing queue');
    assert.ok(!/[0-9a-f]{7,}/.test(JSON.stringify(rootAdded.entries[0])), `row carries a 7+-hex id: ${JSON.stringify(rootAdded.entries[0])}`);

    // The lint unit is ALSO named on the REQUEST (the request carries every unit of the red).
    const requests = await fixRequest.readFixRequests(landingDir(world));
    assert.strictEqual(requests.length, 1);
    assert.strictEqual(requests[0].kind, 'quarantine_fix');
    assert.deepStrictEqual(requests[0].units.map((unit) => unit.kind), ['test', 'lint']);
    // The request names the touchers of the quarantined files — here, none (both members touched only
    // the filler files), so the list is empty rather than the whole range.
    assert.deepStrictEqual(requests[0].members, []);
  });

  test('a red whose only test row names no case title quarantines the whole file', async () => {
    // The units rule is about UNITS, not rows: a lint/static unit is never turned into a ledger entry,
    // and that rule is still kept — the mixed-red case above proves a lint path never becomes an entry.
    // What changed is that a case-less TEST unit is now quarantinable at FILE level, so a
    // red whose only row is the runner's own reason quarantines the file instead of falling through.
    // The earlier concern ("an entry that quarantines nothing") is still answered: a case-less unit
    // produces a REAL whole-file `(file)` entry that the runner matches by name — it is not an empty
    // entry. The old predicate `(cases.length || loadAttributed)` is exactly what made every untouched
    // whole-file failure unreachable and produced 0 quarantines across the 19 h red.
    const world = ledgerWorld();
    const tips = [
      commitFile(world.repo, `${CTM_DIR}/tests/filler-a.test.js`, 'a\n', 'member a'),
      commitFile(world.repo, `${CTM_DIR}/tests/filler-b.test.js`, 'b\n', 'member b'),
    ];
    const tip = tips[tips.length - 1];
    const runnerLog = [
      '[test-gate] failing: phase=ctm-tests rc=1 at=2020-01-02T22:20:56Z',
      '[test-gate] >>> ctm-tests',
      '[test-suite] FAILED (1 file(s)):',
      `  - ${MIXED_TEST}: terminal attempt failed`,
      '[test-gate] FAIL  ctm-tests (exit 1, 10s wall)',
    ].join('\n');
    const result = await neverBlockSettle.settle({
      ctx: { root: landingDir(world), cwd: world.repo },
      due: { target: 'main', tip, base: world.base, config: { regenerate: [] } },
      logText: runnerLog,
      base: world.base,
      members: tips.map((memberTip, index) => ({ id: `job-${index}`, jobId: `job-${index}`, tip: memberTip })),
      diagnosis: { identities: failureIdentity.identitiesFromLog(runnerLog).identities, triaged: { skipped: null } },
      jobId: 'verify-main-runner-reason',
      row: (entry) => entry,
      deps: { recordVerdict: () => null },
    });
    assert.strictEqual(result.action, 'quarantine');
    assert.strictEqual(result.decision, 'quarantined');
    const queued = jobs(world);
    assert.strictEqual(queued.length, 1, 'one ledger job, carrying the (file) entry');
    // The entry is REAL, not an empty row: the written ledger carries exactly one entry whose `test` is
    // the runner's whole-file sentinel `(file)` for this file — the name `tools/test-runner-adapter.js`
    // matches a whole-file red by. Read with the same reader every other case here uses.
    const written = JSON.parse(gitIn(world.repo, ['show', `${queued[0].tip}:${CTM_LEDGER}`]));
    quarantineLib.validateQuarantine(written);
    assert.strictEqual(written.entries.length, 1, 'exactly one entry');
    assert.strictEqual(written.entries[0].test, '(file)', 'a case-less unit is a real whole-file entry');
    assert.strictEqual(written.entries[0].file, path.posix.relative(CTM_DIR, MIXED_TEST));
  });
});

// --- a green-main policy -------------------------------------------
//
// An investigation caveat: `phasesByFile` was a last-write-wins `Map<file, phase>`, so a file red
// in BOTH a tools phase and `export-layout` — two units, two phases, two DIFFERENT ledgers — kept only
// one phase and the other ledger's row was lost. It now keeps every distinct phase per file and `execute`
// writes the row once per distinct ledger, so neither the tools row nor the destination row is dropped.
describe('a file red in a tools phase AND export-layout reaches BOTH ledgers', { skip: TOOLS_ONLY }, () => {
  test('ctm-changed and export-layout units for one file write a tools-ledger row AND a destination-ledger row', async () => {
    const world = ledgerWorld();
    const tip = head(world);
    const file = `${CTM_DIR}/tests-e2e/export-layout-both-ledgers.test.js`;
    const dest = toDest(file);
    assert.notStrictEqual(dest, file, 'the fixture must exercise a real re-layout');
    // ONE file, TWO units with two phases — exactly the shape the caveat names.
    const decision = {
      entries: [
        { file, test: 'the tools case', evidenceHint: null },
        { file, test: 'the exported case', evidenceHint: null },
      ],
      units: [
        { kind: 'test', identityKey: `test\u0000ctm-changed\u0000${file}`, phase: 'ctm-changed', file, cases: ['the tools case'], paths: [file] },
        { kind: 'test', identityKey: 'phase\u0000export-layout\u0000export-layout', phase: EXPORT_LAYOUT, file, cases: ['the exported case'], paths: [file] },
      ],
    };
    const out = await autoQuarantine.execute({
      ctx: { root: landingDir(world), cwd: world.repo },
      due: { target: 'main', tip, config: {} },
      decision,
      identities: [],
    });
    assert.ok(out.jobId, JSON.stringify(out));
    assert.deepStrictEqual(
      out.jobs.map((job) => job.ledger).sort(),
      [CTM_LEDGER, DEST_LEDGER].sort(),
      'BOTH ledgers get a job — neither row is dropped',
    );

    // The tools ledger keeps the TOOLS path ...
    const ctmJob = out.jobs.find((job) => job.ledger === CTM_LEDGER);
    const ctmRows = JSON.parse(gitIn(world.repo, ['show', `${ctmJob.commit}:${CTM_LEDGER}`])).entries;
    quarantineLib.validateQuarantine({ entries: ctmRows });
    assert.deepStrictEqual(
      [...new Set(ctmRows.map((row) => row.file))],
      [path.posix.relative(CTM_DIR, file)],
      `the tools-ledger row names the tools path: ${JSON.stringify(ctmRows)}`,
    );

    // ... and the destination ledger keeps the DESTINATION path, read with the export's own reader.
    const destJob = out.jobs.find((job) => job.ledger === DEST_LEDGER);
    const destWritten = gitIn(world.repo, ['show', `${destJob.commit}:${DEST_LEDGER}`]);
    destQuarantine.parseDestQuarantine(destWritten);
    const destRows = JSON.parse(destWritten).entries;
    assert.deepStrictEqual(
      [...new Set(destRows.map((row) => row.file))],
      [dest],
      `the destination-ledger row names the dest path: ${JSON.stringify(destRows)}`,
    );
  });
});

// --- one bad unit must not sink a whole batch --------
//
// The failure this closes: a verify FAIL carried 10 failing test files. One was an EXIT-HANG whose
// identity REASON is the runner's diagnostic detail, and `failure-attribution.js#caseTitles` split that
// reason into fragments — one of them `diagnostic report(s): /home/…/report.json` — which were handed to
// `quarantineEntriesOf` as if they were case titles. A ledger `test` may not carry a home path
// (`tools/quarantine-lib.js#residueReason`), so `buildQuarantineCommit` refused the WHOLE 10-row batch and
// the other NINE clean units were never quarantined. Two fixes: the path-quoting fragments are never
// titles (the unit collapses to the whole-file sentinel), and each NEW entry is validated on its own so a
// bad row is DROPPED-and-REPORTED rather than failing the batch.
//
// The made-up path below is built at RUN TIME (never a checked-in home-path literal — the privacy gate's
// pii scan reads source text).
describe('one bad entry never sinks the batch, and no path ever reaches a ledger field', () => {
  const BAD_TEST = `diagnostic report(s): ${['', 'home', 'someone', 'ws', 'landing', 'evidence', 'report.json'].join('/')}`;
  const RELAY_FILE = `${CTM_DIR}/tests-e2e/phone-egress/relay.test.js`;

  function noHomePath(value) {
    return !/(?:\/Users\/|\/home\/)/.test(String(value));
  }
  function noAbsolutePath(value) {
    return !/(^|[\s('"[=:])\//.test(String(value));
  }

  test('9 clean rows + one path-quoting row → the 9 are written, the bad one is dropped with a path-free reason, and no ledger field holds a path', async () => {
    const world = ledgerWorld();
    const tip = head(world);
    const clean = Array.from({ length: 9 }, (_, i) => decisionEntry(`${CTM_DIR}/tests/unit-${i}.test.js`, '(file)'));
    // The 10th is the EXIT-HANG file's row: its `test` quotes an absolute home path (what the runner's
    // diagnostic detail carried), which the ledger's own validator refuses.
    const bad = decisionEntry(RELAY_FILE, BAD_TEST);
    const built = await autoQuarantine.buildQuarantineCommit(world.repo, {
      tip,
      ledger: CTM_LEDGER,
      entries: autoQuarantine.entriesFor({ decision: decisionFor([...clean, bad]), verifierTip: tip, fixRequestId: 'fixreq-relay' }),
      fixRequestId: 'fixreq-relay',
    });

    // The batch IS built (9 rows landed) — it is not refused whole.
    assert.ok(built.commit, `a partial batch must still be written: ${JSON.stringify(built)}`);
    // The one bad row is REPORTED, identified, with a reason that carries no path.
    assert.strictEqual(built.dropped.length, 1, JSON.stringify(built.dropped));
    assert.strictEqual(built.dropped[0].file, path.posix.relative(CTM_DIR, RELAY_FILE));
    assert.strictEqual(built.dropped[0].test, 'diagnostic report(s): <path>', 'the dropped title is reported path-stripped');
    assert.ok(built.dropped[0].reason && built.dropped[0].reason.length, 'the drop names why');
    assert.ok(noHomePath(built.dropped[0].reason), `drop reason carries a home path: ${built.dropped[0].reason}`);
    assert.ok(noAbsolutePath(built.dropped[0].reason), `drop reason carries an absolute path: ${built.dropped[0].reason}`);

    // The committed ledger carries EXACTLY the 9 clean rows, and passes the ledger's own validator.
    const raw = gitIn(world.repo, ['show', `${built.commit}:${CTM_LEDGER}`]);
    const written = JSON.parse(raw);
    quarantineLib.validateQuarantine(written);
    assert.strictEqual(written.entries.length, 9, JSON.stringify(written.entries.map((entry) => entry.test)));
    assert.deepStrictEqual(written.entries.map((entry) => entry.test), clean.map(() => '(file)'));

    // NO ledger field, anywhere, quotes a home or absolute path — not just `test`/`evidence`.
    for (const entry of written.entries) {
      for (const [field, value] of Object.entries(entry)) {
        assert.ok(noHomePath(value), `${field} carries a home path: ${value}`);
        assert.ok(noAbsolutePath(value), `${field} carries an absolute path: ${value}`);
      }
    }
    assert.ok(noHomePath(raw), 'the committed ledger bytes carry no home path');

    // The guarantee is untouched: the commit still changes exactly the one ledger path.
    const changed = gitIn(world.repo, ['diff-tree', '--no-commit-id', '--name-only', '-r', built.commit])
      .split('\n').filter(Boolean);
    assert.deepStrictEqual(changed, [CTM_LEDGER]);
  });

  test('an EXIT-HANG unit whose cases are runner diagnostic fragments collapses to the whole-file sentinel, its evidence path-stripped', () => {
    // The runner's own exit-hang detail (`tools/test-runner-adapter/parts/01-load-cache.js#exitHangDetail`),
    // which `caseTitles` splits on `;` — every fragment below is real runner TEXT, not a test name.
    const relayUnit = {
      kind: 'test',
      identityKey: `test\u0000ctm-e2e\u0000${RELAY_FILE}`,
      phase: 'ctm-e2e',
      file: RELAY_FILE,
      cases: [
        'EXIT-HANG — all 4 TAP records passed but the process never printed its plan (stalled 90000 ms; loadavg 0.5 → 0.9 on 8 cores, idle 6 cores, foreign 0)',
        `diagnostic report(s): ${HOME_SHAPED_PATH}`,
        'suite requested-release cleanup unverified',
      ],
      paths: [RELAY_FILE],
      reason: 'EXIT-HANG — all 4 TAP records passed but the process never printed its plan '
        + `(stalled 90000 ms; loadavg 0.5 → 0.9 on 8 cores); diagnostic report(s): ${HOME_SHAPED_PATH}`,
    };
    const { entries } = neverBlock.quarantineEntriesOf({ testUnits: [relayUnit] });
    // The unit's rows COLLAPSE to ONE whole-file row — never three diagnostic strings.
    assert.strictEqual(entries.length, 1, JSON.stringify(entries.map((entry) => entry.test)));
    assert.strictEqual(entries[0].test, '(file)');

    const rows = autoQuarantine.entriesFor({ decision: { entries }, verifierTip: 'deadbeefcafe', fixRequestId: 'fixreq-relay-two' });
    assert.strictEqual(rows.length, 1);
    assert.strictEqual(rows[0].test, '(file)', 'the whole-file sentinel, never the diagnostic fragment');
    assert.strictEqual(rows[0].file, path.posix.relative(CTM_DIR, RELAY_FILE));
    // The diagnostic text is KEPT — path-stripped — in `evidence` only.
    assert.match(rows[0].evidence, /EXIT-HANG/);
    assert.ok(noHomePath(rows[0].evidence), `home path in evidence: ${rows[0].evidence}`);
    assert.ok(noAbsolutePath(rows[0].evidence), `absolute path in evidence: ${rows[0].evidence}`);
  });

  test('a mixed unit (a real title + a diagnostic fragment) collapses to the whole-file sentinel, so the diagnostic red is covered too', () => {
    const title = 'with sliceMs: 50 every slice returns within the budget plus one page';
    const unit = {
      kind: 'test',
      identityKey: `test\u0000ctm-tests\u0000${CTM_DIR}/tests/x.test.js`,
      phase: 'ctm-tests',
      file: `${CTM_DIR}/tests/x.test.js`,
      cases: [title, `diagnostic report(s): ${HOME_SHAPED_PATH}`],
      paths: [`${CTM_DIR}/tests/x.test.js`],
    };
    const { entries } = neverBlock.quarantineEntriesOf({ testUnits: [unit] });
    assert.deepStrictEqual(entries.map((entry) => entry.test), ['(file)'], 'a title-only row would leave the exit-hang red failing');
    // A real title that quotes a ROUTE (not a filesystem path) is still a title, byte-identical.
    const route = 'GET /api/auth/identity is conditional (ETag/304, no-store) and never mints the device cookie';
    const routed = neverBlock.quarantineEntriesOf({ testUnits: [{ ...unit, cases: [route] }] });
    assert.deepStrictEqual(routed.entries.map((entry) => entry.test), [route]);
  });

  test('a real test title with no path passes through BYTE-IDENTICAL', () => {
    const title = 'with sliceMs: 50 every slice returns within the budget plus one page';
    const unit = {
      kind: 'test',
      identityKey: `test\u0000ctm-tests\u0000${CTM_DIR}/tests/x.test.js`,
      phase: 'ctm-tests',
      file: `${CTM_DIR}/tests/x.test.js`,
      cases: [title],
      paths: [`${CTM_DIR}/tests/x.test.js`],
    };
    const { entries } = neverBlock.quarantineEntriesOf({ testUnits: [unit] });
    assert.strictEqual(entries.length, 1);
    assert.strictEqual(entries[0].test, title);
    // The predicate the fix is built on, asserted directly (one spelling of the rule).
    assert.strictEqual(neverBlock.hasPathResidue(title), false);
    assert.strictEqual(neverBlock.hasPathResidue(HOME_SHAPED_PATH), true);
  });
});

// ====================================================================================================
// A failing `ctm-render-edited` case reaches `tests/quarantine.json`.
//
// The end-to-end proof that the fix closes the main-red: the render phase's OWN Playwright output (the
// bytes `tools/test-render-lane.js` writes, with a made-up spec name) goes through the REAL chain —
// `identitiesFromLog` -> `unitsFromFailure` -> `neverBlock.decide` -> `autoQuarantine.entriesFor` — and
// lands a ledger row in the CTM ledger with a PROJECT-RELATIVE `file` and the case title as `test`, the
// two fields `tools/quarantine-lib.js#findQuarantineEntry` matches the reporter's `name` against.
// ====================================================================================================

const RENDER_SPEC = 'tests/rendering/scenarios/example-widget-chip.spec.js';
const RENDER_DESCRIBE = 'example widget-chip';
const RENDER_TITLE = 'a slow frame shows the chip and no parked card';

// A `ctm-render-edited` FAIL: first pass (one ✘ + one ✓), then the lane's isolated rerun of the one failed
// case, which failed again (`[render-lane] VERDICT: FAIL`). The shape a render-lane FAIL writes.
function renderFailLog() {
  return [
    '[test-gate] >>> ctm-render-edited',
    'Running 2 tests using 1 worker',
    `  ✘  1 [full] › ${RENDER_SPEC}:98:3 › ${RENDER_DESCRIBE} › ${RENDER_TITLE} (30.0s)`,
    `  ✓  2 [full] › ${RENDER_SPEC}:145:3 › ${RENDER_DESCRIBE} › a warm select settles "timeout" (5.0s)`,
    '  1 failed',
    `    [full] › ${RENDER_SPEC}:98:3 › ${RENDER_DESCRIBE} › ${RENDER_TITLE} `,
    '  1 passed (45.0s)',
    '[render-lane] rerun 1/1: 1 failed case(s) alone (CTM_TEST_RERUN_FAILED_ONCE=0 disables)',
    'Running 1 test using 1 worker',
    `  ✘  1 [full] › ${RENDER_SPEC}:98:3 › ${RENDER_DESCRIBE} › ${RENDER_TITLE} (30.0s)`,
    '  1 failed',
    `    [full] › ${RENDER_SPEC}:98:3 › ${RENDER_DESCRIBE} › ${RENDER_TITLE} `,
    `[render-lane] VERDICT: FAIL (rerun: ${RENDER_SPEC} :: full › ${RENDER_DESCRIBE} › ${RENDER_TITLE} failed again)`,
    '[test-gate] FAIL  ctm-render-edited (exit 1, 120s wall, 60.0 cpu-s)',
  ].join('\n');
}

describe('a failing render case writes a CTM-ledger row', () => {
  test('the render red attributes per case, maps to the CTM ledger, and the built commit carries the row', async () => {
    const log = renderFailLog();
    const { identities, sawGatePhase } = failureIdentity.identitiesFromLog(log);
    const { units, unattributable } = failureAttribution.unitsFromFailure(identities, log);
    assert.strictEqual(unattributable.length, 0, 'the render red is ATTRIBUTABLE');

    // The pure decision the settle path hands `autoQuarantine.entriesFor`.
    const decision = neverBlock.decide({ units, unattributable, sawGatePhase, members: [], pathTouchers: new Map() });
    assert.strictEqual(decision.action, 'quarantine', JSON.stringify(decision));
    assert.deepStrictEqual(decision.entries.map((entry) => [entry.file, entry.test]), [
      [`${CTM_DIR}/${RENDER_SPEC}`, RENDER_TITLE],
    ]);

    // The row's file maps to the CTM ledger (the project that owns the render spec), project-relative.
    const ledger = autoQuarantine.ledgerFor(decision.entries[0].file);
    assert.strictEqual(ledger.ledger, CTM_LEDGER);
    assert.strictEqual(ledger.project, CTM_PROJECT);
    assert.strictEqual(ledger.file, RENDER_SPEC);

    // And the built commit really writes it: exactly the CTM ledger path changes, and the row survives
    // validateQuarantine with the spec file + case title the reporter matches on.
    const world = ledgerWorld();
    const tip = head(world);
    const built = await autoQuarantine.buildQuarantineCommit(world.repo, {
      tip,
      ledger: ledger.ledger,
      entries: autoQuarantine.entriesFor({ decision, verifierTip: tip, fixRequestId: 'fixreq-render' }),
      fixRequestId: 'fixreq-render',
    });
    assert.ok(built.commit, JSON.stringify(built));
    const changed = gitIn(world.repo, ['diff-tree', '--no-commit-id', '--name-only', '-r', built.commit])
      .split('\n').filter(Boolean);
    assert.deepStrictEqual(changed, [CTM_LEDGER]);

    const raw = gitIn(world.repo, ['show', `${built.commit}:${CTM_LEDGER}`]);
    const validated = quarantineLib.validateQuarantine(JSON.parse(raw));
    assert.strictEqual(validated.entries.length, 1);
    const [entry] = validated.entries;
    assert.strictEqual(entry.file, RENDER_SPEC, 'project-relative, exactly as the reporter compares');
    assert.strictEqual(entry.test, RENDER_TITLE, 'the case title, never the describe path');
    // The evidence describes the failure generically — the exported ledger must carry no landing tip.
    assert.match(entry.evidence, /^landing verifier: failed on the merged tip/);
    assert.ok(!/[0-9a-f]{7,}/.test(JSON.stringify(entry)), `row carries a 7+-hex id: ${JSON.stringify(entry)}`);
  });
});
