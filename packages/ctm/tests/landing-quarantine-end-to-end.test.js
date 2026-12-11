'use strict';
// THE QUARANTINE
// PATH RUNS END TO END.
//
// WHY THIS FILE EXISTS. `lib/landing/auto-quarantine.js` is a complete, flag-on quarantine writer that
// had never run in production: across the 19 h main red there were 0 quarantines. The change made
// `never-block.js#decide` able to RETURN `{ action: 'quarantine' }`; this file proves the rest of the
// path — decide() → `never-block-settle.js#executeDecision` → `auto-quarantine.js#execute` → a real
// commit on `refs/heads/land-quarantine/<id>-<project>` → ONE urgent queue job → the project's own
// `tests/quarantine.json` — by driving the SAME `settle()` the verifier calls, with NO injected
// executor (`LAND_AUTO_QUARANTINE` unset, so the module default of ON is what runs).
//
// `tests/landing-auto-quarantine.test.js` owns the unit-level contract of `auto-quarantine.js` itself
// (its ledgers, its commit builder, its dedupe). This file owns the END-TO-END assertions that unit
// contract cannot express: the REF the job landed on, the REQUEST the ledger's `note` names, the
// runner's own reader admitting the entry, and the refusal path through the real executor.
//
// Everything runs against a SCRATCH repository under `os.tmpdir()` (`tests/helpers/landing-world.js`
// `mkWorld`), with the ledger paths derived from `tools/lib-repo-layout.js#projectDirs()` — no directory
// name is spelled here (`tools/layout-literal-lint.js`'s rule).

const { test, describe, after, afterEach } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const neverBlockSettle = require('../lib/landing/never-block-settle');
const failureIdentity = require('../lib/landing/failure-identity');
const fixRequest = require('../lib/landing/fix-request');
const quarantineLib = require('../../../tools/quarantine-lib');
const checkIsolated = require('../../../tools/check-isolated-commit');
const { projectDirs } = require('../../../tools/lib-repo-layout');
const { binScript } = require('@memda/shared/repo-root');
const { runGitRaw } = require('../lib/landing/git');

const {
  mkWorld, commitFile, landingDir, jobs, metricLines, cleanup, killChildren,
} = require('./helpers/landing-world').createWorldRegistry();

afterEach(async () => {
  await killChildren();
});

after(async () => {
  await cleanup();
});

// The project that owns `<CTM_DIR>` in THIS tree (`ctm` here, `ctm` in the OSS export too — the id
// comes from the layout table, never from the directory's spelling).
const DIRS = projectDirs();
const CTM_DIR = DIRS.ctm;
const CTM_PROJECT = Object.keys(DIRS).find((id) => DIRS[id] === CTM_DIR) || 'ctm';
const CTM_LEDGER = `${CTM_DIR}/tests/quarantine.json`;
const EMPTY_LEDGER = '{\n  "entries": []\n}\n';

// A file NAMED by the gate log but never written to disk: the whole point is that the queue builds the
// ledger commit from git objects and the tip only, never from a checkout of the failing file.
const RED_FILE = `${CTM_DIR}/tests/never-block-quarantine-e2e.test.js`;

function gitIn(repo, args) {
  const res = runGitRaw(repo, args);
  assert.strictEqual(res.status, 0, `git ${args.join(' ')} failed: ${res.stderr}`);
  return String(res.stdout || '');
}

// The adapter's source as the runner itself holds it: `tools/test-runner-adapter.js` is a thin split
// loader, so most of its statements — including the verdict
// reclassification that the second assertion names — now live in the part/init files it requires.
// Read the entry AND every file under its own `<entry>/` directory, concatenated, so the claim stays
// tied to the code that makes it across any future re-split of the same file.
function readAdapterSource() {
  const entry = binScript('test-runner-adapter.js', __dirname);
  const dir = path.join(path.dirname(entry), path.basename(entry, '.js'));
  const files = [entry];
  const collect = (from) => {
    for (const name of fs.readdirSync(from).sort()) {
      const full = path.join(from, name);
      if (fs.statSync(full).isDirectory()) collect(full);
      else files.push(full);
    }
  };
  if (fs.existsSync(dir)) collect(dir);
  return files.map((file) => fs.readFileSync(file, 'utf8')).join('\n');
}

// A REAL verifier-log shape (`failure-identity.js` parses it): one gate phase, one failing test file,
// and the gate's own FAIL footer.
function redLog() {
  return [
    '[test-gate] failing: phase=ctm-tests rc=1 at=2026-11-19T00:00:00Z',
    '[test-gate] >>> ctm-tests',
    '[test-suite] FAILED (1 file(s)):',
    `  - ${RED_FILE}: the synthetic case`,
    '[test-gate] FAIL  ctm-tests (exit 1, 10s wall)',
  ].join('\n');
}

// A scratch world whose tip carries the ledger the queue will append to, plus two landed members,
// NEITHER of which touches RED_FILE — the situation the untouched-test case exists for.
function redWorld() {
  assert.ok(CTM_DIR, 'this tree must carry the ctm project for the e2e cases');
  const world = mkWorld();
  commitFile(world.repo, CTM_LEDGER, EMPTY_LEDGER, 'ctm ledger');
  const tips = [
    commitFile(world.repo, `${CTM_DIR}/tests/filler-a.test.js`, 'a\n', 'member a'),
    commitFile(world.repo, `${CTM_DIR}/tests/filler-b.test.js`, 'b\n', 'member b'),
  ];
  return { world, tip: tips[tips.length - 1], tips };
}

// The exact `settle()` inputs the verifier builds — real log parser, real members, real git. Only the
// two side effects this file is not about are stubbed (`recordVerdict`, which `merge-first.js` injects
// in production), and `deps.quarantine` is deliberately ABSENT so `resolveSettleDeps` wires the real
// executor through the flag default.
function settleArgs({ world, tip, tips }) {
  const logText = redLog();
  return {
    ctx: { root: landingDir(world), cwd: world.repo },
    due: { target: 'main', tip, base: world.base, config: { regenerate: [] } },
    logText,
    base: world.base,
    members: tips.map((memberTip, index) => ({ id: `job-${index}`, jobId: `job-${index}`, tip: memberTip })),
    diagnosis: { identities: failureIdentity.identitiesFromLog(logText).identities, triaged: { skipped: null } },
    jobId: 'verify-main-quarantine-e2e',
    row: (entry) => entry,
    deps: { recordVerdict: () => null },
  };
}

describe('one synthetic red produces exactly ONE quarantine job and ONE ledger append', () => {
  test('settle quarantines on the project ref, and the note names the request that exists', async () => {
    const { world, tip, tips } = redWorld();
    const result = await neverBlockSettle.settle(settleArgs({ world, tip, tips }));

    // Reachability: the flag is UNSET, so `resolveSettleDeps` wires the real executor and
    // the decision becomes a real job.
    assert.strictEqual(result.action, 'quarantine', JSON.stringify(result));
    assert.strictEqual(result.decision, 'quarantined');
    assert.ok(result.job, JSON.stringify(result));

    const queued = jobs(world);
    assert.strictEqual(queued.length, 1, 'exactly ONE job');
    const [job] = queued;
    assert.strictEqual(job.id, result.job);
    assert.strictEqual(job.kind, 'quarantine');
    assert.strictEqual(job.priority, 'urgent');
    assert.strictEqual(job.state, 'queued');

    // The ONE ref this (decision, ledger) pair owns: `<fixRequestId>-<project>`, create-only,
    // pointing at the job's own commit.
    const ref = `refs/heads/land-quarantine/${result.fixRequest}-${CTM_PROJECT}`;
    assert.strictEqual(job.branch, `land-quarantine/${result.fixRequest}-${CTM_PROJECT}`);
    assert.strictEqual(job.quarantineOf.ref, ref);
    assert.strictEqual(gitIn(world.repo, ['rev-parse', ref]).trim(), job.tip);

    // The ordering: the id `auto-quarantine.js#execute` derives for the ledger's `note` is
    // the SAME id `never-block-settle.js#executeDecision` writes the fix request under, so the note
    // names a request that exists — never the literal `fix-request undefined`.
    assert.strictEqual(job.quarantineOf.fixRequestId, result.fixRequest, 'one id, both sides');
    const requests = await fixRequest.readFixRequests(landingDir(world));
    assert.strictEqual(requests.length, 1);
    assert.strictEqual(requests[0].id, result.fixRequest);
    assert.strictEqual(requests[0].kind, 'quarantine_fix');
    assert.strictEqual(requests[0].quarantineJobId, result.job, 'the request names the job that exists');

    // ONE ledger append, in the project's OWN ledger, project-relative as every entry is.
    const written = JSON.parse(gitIn(world.repo, ['show', `${job.tip}:${CTM_LEDGER}`]));
    assert.strictEqual(written.entries.length, 1, 'exactly ONE append');
    const [entry] = written.entries;
    assert.strictEqual(entry.file, 'tests/never-block-quarantine-e2e.test.js', 'project-relative');
    assert.strictEqual(entry.test, 'the synthetic case');
    assert.strictEqual(entry.owner, 'land-verifier');
    assert.strictEqual(entry.note, `fix-request ${result.fixRequest}`);
    assert.ok(!/undefined/.test(entry.note), `a phantom request id in the ledger: ${entry.note}`);
    quarantineLib.validateQuarantine(written);

    // The happy path HOLDS nothing and defers nothing.
    const rows = metricLines(world).filter((line) => line.event === 'never_block');
    assert.strictEqual(rows.length, 1, 'exactly one never_block row');
    assert.strictEqual(rows[0].action, 'quarantine');
    assert.strictEqual(rows[0].reason, 'quarantined');
    assert.strictEqual(rows[0].deferred, undefined, 'a quarantine is a side effect, never a deferral');
  });
});

describe('the quarantine commit is isolated by construction', () => {
  test('the settle-produced commit touches exactly the one ledger path', async () => {
    const { world, tip, tips } = redWorld();
    const result = await neverBlockSettle.settle(settleArgs({ world, tip, tips }));
    assert.strictEqual(result.action, 'quarantine', JSON.stringify(result));
    const [job] = jobs(world);

    const changed = gitIn(world.repo, ['diff-tree', '--no-commit-id', '--name-only', '-r', job.tip])
      .split('\n').filter(Boolean);
    assert.deepStrictEqual(changed, [CTM_LEDGER], 'only the project ledger is written');
    assert.strictEqual(gitIn(world.repo, ['rev-parse', `${job.tip}^`]).trim(), tip, 'parent is the verified tip');
    // The classifier's own two functions, on the commit's own path list (`tools/check-isolated-commit.js`).
    assert.deepStrictEqual(checkIsolated.classifyFiles(changed), { batchFiles: [], followupFiles: [CTM_LEDGER] });
    assert.strictEqual(checkIsolated.checkIsolatedCommit(changed).ok, true);
  });
});

describe('the quarantined test still RUNS; its failure is reported, and it blocks no landing', () => {
  test('the written ledger is admitted by the runner\'s own reader, keyed the way the runner keys it', async () => {
    const { world, tip, tips } = redWorld();
    const result = await neverBlockSettle.settle(settleArgs({ world, tip, tips }));
    assert.strictEqual(result.action, 'quarantine', JSON.stringify(result));
    const [job] = jobs(world);
    const written = JSON.parse(gitIn(world.repo, ['show', `${job.tip}:${CTM_LEDGER}`]));

    // The ledger, materialized where a checkout of that commit would put it, through the SAME reader the
    // runners use (`tools/quarantine-lib.js#loadQuarantine` -> `validateQuarantine`): the entry is ACTIVE
    // (7-day term not yet lapsed), so it quarantines — it does not silently stop quarantining.
    const ledgerPath = path.join(world.repo, CTM_LEDGER);
    fs.writeFileSync(ledgerPath, `${JSON.stringify(written, null, 2)}\n`);
    const loaded = quarantineLib.loadQuarantine(ledgerPath);
    assert.strictEqual(loaded.entries.length, 1, 'the entry is active, not expired');

    // The runner finds the entry through its OWN matcher, `findQuarantineEntry` (exact `file\ttest`,
    // then the same-file substring fallback) — here on the case title the gate log named, which is the
    // name the TAP row carries (`tools/test-runner-adapter/parts/02-read-delegated.js:551`).
    const index = quarantineLib.buildQuarantineIndex(loaded.entries);
    const [entry] = loaded.entries;
    assert.ok(
      quarantineLib.findQuarantineEntry(index, entry.file, entry.test),
      'the runner matches the entry on the case title its TAP row carries',
    );
    // …and it is matched through the runner's own file-key derivation (project-relative), which is what
    // the file's own TAP rows are compared against.
    assert.strictEqual(entry.file, path.posix.relative(CTM_DIR, RED_FILE), 'project-relative, as the runner keys it');
    const quarantinedFiles = new Set(loaded.entries.map((row) => row.file));
    assert.ok(quarantinedFiles.has(entry.file), 'the runner keys quarantine by the project-relative file');

    // A quarantined file is never REMOVED from a run — the adapter RECLASSIFIES its verdict
    // (`tools/test-runner-adapter/parts/01-load-cache.js:259`: a quarantined attempt is `QUARANTINED` in
    // development and `FAIL` in release mode; `:672` prints "QUARANTINED (n), not hidden"). Read the
    // source so this claim is tied to the line that makes it, not to a comment here. The entry is a
    // thin split loader, so `readAdapterSource()` reads it AND the files it requires.
    const adapter = readAdapterSource();
    assert.match(
      adapter,
      /return mode === 'release' \? 'FAIL' : 'QUARANTINED'/,
      'the adapter reclassifies a quarantined verdict rather than dropping the file',
    );
  });

  test('a whole-file red lands a `(file)` entry, which the runner matches by its synthetic name', async () => {
    const { world, tip, tips } = redWorld();
    // The corpus shape (the vocabulary defect): the row text is the RUNNER's own reason, not
    // a case title, so the unit carries no cases. That makes it quarantinable at FILE level and the
    // entry falls back to `(file)`.
    const logText = [
      '[test-gate] failing: phase=ctm-tests rc=1 at=2026-11-19T00:00:00Z',
      '[test-gate] >>> ctm-tests',
      '[test-suite] FAILED (1 file(s)):',
      `  - ${RED_FILE}: terminal attempt failed`,
      '[test-gate] FAIL  ctm-tests (exit 1, 10s wall)',
    ].join('\n');
    const result = await neverBlockSettle.settle({
      ...settleArgs({ world, tip, tips }),
      logText,
      diagnosis: { identities: failureIdentity.identitiesFromLog(logText).identities, triaged: { skipped: null } },
    });
    assert.strictEqual(result.action, 'quarantine', JSON.stringify(result));
    const [job] = jobs(world);
    const written = JSON.parse(gitIn(world.repo, ['show', `${job.tip}:${CTM_LEDGER}`]));
    assert.deepStrictEqual(written.entries.map((row) => row.test), ['(file)']);
    quarantineLib.validateQuarantine(written);

    // `tools/test-runner-adapter/parts/02-read-delegated.js:571-575` tries BOTH synthetic names against
    // every test row of the file, independently of any TAP record — so a `(file)` entry is honoured:
    // the file still RUNS and its failure is reclassified rather than failing the gate.
    const index = quarantineLib.buildQuarantineIndex(written.entries);
    assert.ok(
      quarantineLib.findQuarantineEntry(index, written.entries[0].file, '(file)'),
      'a whole-file entry is matched by the runner\'s own (file) key',
    );
  });
});

describe('a second sighting of an already-quarantined red reports already_quarantined (never a refusal)', () => {
  test('a second verifier run of the same red never force-updates the ref, and reports quarantine/already_quarantined', async () => {
    const { world, tip, tips } = redWorld();
    // Run ONE — the production first sighting: the ref is created and one job is enqueued.
    const first = await neverBlockSettle.settle(settleArgs({ world, tip, tips }));
    assert.strictEqual(first.action, 'quarantine', JSON.stringify(first));
    const ref = `refs/heads/land-quarantine/${first.fixRequest}-${CTM_PROJECT}`;
    const [job] = jobs(world);
    assert.strictEqual(job.id, first.job);
    assert.strictEqual(gitIn(world.repo, ['rev-parse', ref]).trim(), job.tip);

    // Run TWO — the same red, the same tip: the ref already exists. An existing ref whose
    // job is COVERED (queued/running/landed) is NOT a refusal — the red is ALREADY quarantined, so the
    // resolver reports `quarantine`/`already_quarantined` (quarantine-first: a covered refusal is a
    // reported success, never `fix_forward`), and the CAS ref is never force-updated.
    const second = await neverBlockSettle.settle(settleArgs({ world, tip, tips }));
    assert.strictEqual(second.action, 'quarantine', JSON.stringify(second));
    assert.strictEqual(second.decision, 'already_quarantined');
    // The entry is not yet in the TIP ledger (the run-ONE job has not landed), so nothing is
    // `ledgerNotHonoured` here — that field is for entries the tip ledger DOES carry yet the gate still
    // names red (a `duplicate_entries` refusal). It is OMITTED, never null.
    assert.ok(!Object.prototype.hasOwnProperty.call(second, 'ledgerNotHonoured'), JSON.stringify(second));
    assert.strictEqual(jobs(world).length, 1, 'no second job');
    // The ref is UNTOUCHED: the CAS is create-only, so a covered refusal can never move it.
    assert.strictEqual(gitIn(world.repo, ['rev-parse', ref]).trim(), job.tip);
    // The red is still main's and still needs a session: the fix request IS written, and it still names
    // the one job that exists (idempotent write).
    const requests = await fixRequest.readFixRequests(landingDir(world));
    assert.strictEqual(requests.length, 1);
    assert.strictEqual(requests[0].kind, 'quarantine_fix');
    assert.strictEqual(requests[0].quarantineJobId, first.job);
    // A covered refusal is never a hold and never a silent success — the row says which and why.
    const rows = metricLines(world).filter((line) => line.event === 'never_block');
    assert.strictEqual(rows.length, 2, 'one row per settle');
    assert.strictEqual(rows[1].action, 'quarantine');
    assert.strictEqual(rows[1].reason, 'already_quarantined');
    assert.notStrictEqual(rows[1].action, 'hold');
  });
});

describe('no path in the quarantine flow holds, refuses or delays a landing', () => {
  // The quarantine path is a SIDE EFFECT on a ref, never a brake. These two sources are the whole of
  // the quarantine flow: neither may introduce a wait, a timer or a blocking park on the settle path.
  const SOURCES = ['never-block-settle.js', 'auto-quarantine.js']
    .map((name) => path.join(__dirname, '..', 'lib', 'landing', name));
  const DELAY_RE = /\b(?:setTimeout|setInterval|Atomics\.wait|execSync\s*\(\s*['"]sleep)\b/;

  for (const file of SOURCES) {
    test(`${path.basename(file)} carries no timer, sleep or blocking wait`, () => {
      const text = fs.readFileSync(file, 'utf8');
      assert.ok(!DELAY_RE.test(text), `${path.basename(file)} must not delay a settle`);
    });
  }

  test('the executor-off fallback is fix_forward/quarantine_unavailable — never a hold', async () => {
    const { world, tip, tips } = redWorld();
    const args = settleArgs({ world, tip, tips });
    const original = process.env.LAND_AUTO_QUARANTINE;
    process.env.LAND_AUTO_QUARANTINE = '0';
    try {
      const result = await neverBlockSettle.settle(args);
      assert.strictEqual(result.action, 'fix_forward');
      assert.strictEqual(result.decision, 'quarantine_unavailable');
      assert.strictEqual(jobs(world).length, 0);
      const rows = metricLines(world).filter((line) => line.event === 'never_block');
      assert.strictEqual(rows.length, 1);
      assert.notStrictEqual(rows[0].action, 'hold');
    } finally {
      if (original === undefined) delete process.env.LAND_AUTO_QUARANTINE;
      else process.env.LAND_AUTO_QUARANTINE = original;
    }
  });
});
