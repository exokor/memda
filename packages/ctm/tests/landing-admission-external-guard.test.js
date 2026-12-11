'use strict';
// (external guard at merge-first admission): an admission may be required to ask an EXTERNAL guard
// — a tool this repository does not ship — whether a train may land, BEFORE the CAS, instead of landing
// it and letting the publish/post-merge side notice.
//
// Why the injected runner is the right seam. The guard is a separate process, named by the landing
// repository's own git config (`memda.externalGuard`), so the admission's decision is exactly "what did
// the guard answer for this member's range?" — the config read and the runner are BOTH injected here, and
// the ranges are read from a real scratch repository, so the cases pin the two halves separately:
//   (a) a refusal on one member refuses THAT member and requeues the innocent; (b) a clean verdict admits
//   unchanged; (c) an unmeasured exit (2) is never a pass; (d) exit 3 proceeds and REPORTS the not-run
//   checks; (e) an unset config proceeds with the "not set" line; (e2) a config naming a missing file
//   proceeds with the "not found" line; (f) the switch turns it off.
//
// Tier: unit, on scratch repositories under os.tmpdir() via the shared world helper — never this
// repository's own suite, never a port, never the real landing store. Every planted value is built from
// encoded parts; no real name, term or machine appears.

const { test, describe, after, afterEach } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { createWorldRegistry } = require('./helpers/landing-world');
const guard = require('../lib/landing/admission-external-guard');
const queue = require('../lib/landing/queue');

const {
  mkWorld, makeBranch, seedJob, landingDir, cleanup, killChildren, runOk,
} = createWorldRegistry();

afterEach(async () => {
  await killChildren();
});

after(async () => {
  await cleanup();
});

// A planted value, built from encoded parts, that must never reach a wake or a progress line.
const PLANTED = ['x', '@', 'gm', 'ail', '.com'].join('');

// Where the scratch world's stub lives, RELATIVE to the worktree — the module has no default path, so a
// test must name one through the injected config read. The runner is always injected too, so these bytes
// are never executed.
const GUARD_REL = 'guard/check.js';

function writeGuard(world, body = '// injected external-guard stub (never executed)\n') {
  const target = path.join(world.repo, GUARD_REL);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, body);
}

// The injected config read: the guard this scratch world "has configured".
function configReads(rel = GUARD_REL) {
  return async () => rel;
}

// The injected requirement read: `memda.leakScanRequired` this scratch world "has set". The default
// reads the real scratch repo's git config, which carries no such key, so the proceeding report is
// unchanged for every test that does not inject one.
function requiredReads(value) {
  return async () => value;
}

// The ONE line the required-but-not-run refusal is read by, for each of its three cases.
const REQUIRED_PREFIX = 'admission: external guard required (memda.leakScanRequired=true) but NOT RUN: ';

// One drawn member: a job seeded in the queue and the train entry `admitTrain` would hand the gate.
function drawn(world, { id, branch, files, message }) {
  const tip = makeBranch(world.repo, branch, files, message || `${branch}: change`);
  const job = seedJob(world, { id, branch, tip });
  return { job, base: world.base, tree: tip, train: tip, tip };
}

function ctxOf(world) {
  return { root: landingDir(world) };
}

// The one call the module makes: per member, `{ guard, workdir, base, tip, signal }`. `reply` picks a
// result for a call.
function runner(reply, calls) {
  return async (args) => { calls.push(args); return reply(args); };
}

function gateArgs(world, { deps = {}, member, jobId, builtTrain }) {
  return {
    ctx: ctxOf(world),
    deps,
    config: {},
    workdir: world.repo,
    base: world.base,
    builtTrain: { train: builtTrain || member.tip },
    inTrain: [member],
    rest: [],
    jobId,
    signal: new AbortController().signal,
  };
}

describe('merge-first admission runs the external guard', () => {
  test('(a) a refused member is held with the new reason, the innocent is requeued, and the wake names rules never a value', async () => {
    const world = mkWorld();
    const bad = drawn(world, { id: 'job-bad', branch: 'adds-bad', files: { 'a.txt': 'a\n' } });
    const innocent = drawn(world, { id: 'job-ok', branch: 'adds-ok', files: { 'b.txt': 'b\n' } });
    writeGuard(world);
    const calls = [];
    const lines = [];
    const report = `${JSON.stringify({
      verdict: 'refused',
      checks: { 'author-email': 'refused', term: 'refused' },
      findings: [
        { locator: 'commit:abc1234', check: 'author-email', rule: 'unqualified-author', matched: PLANTED },
        { locator: 'commit:def5678', check: 'term', rule: 'forbidden-term', matched: PLANTED },
      ],
      notRun: [],
    })}\n`;
    const outcome = await guard.gate({
      ...gateArgs(world, {
        jobId: 'train-bad',
        deps: {
          progress: (line) => lines.push(line),
          readExternalGuard: configReads(),
          runExternalGuard: runner((args) => (args.tip === bad.tip
            ? { status: 1, stdout: report, stderr: '' }
            : { status: 0, stdout: '{"verdict":"clean","checks":{},"findings":[],"notRun":[]}\n', stderr: '' }), calls),
        },
        member: bad,
      }),
      inTrain: [bad, innocent],
      builtTrain: { train: bad.tip },
    });

    assert.ok(outcome, 'a refusal refuses the draw');
    assert.strictEqual(calls.length, 2, 'the guard was asked once per member');
    assert.deepStrictEqual(calls.map((c) => c.tip), [bad.tip, innocent.tip], 'each member on its OWN range');
    assert.strictEqual(calls[0].guard, path.join(world.repo, GUARD_REL), 'the configured guard is what runs');

    const held = queue.readJob(ctxOf(world).root, bad.job.id);
    assert.strictEqual(held.hold.reason, 'gate_failed', 'the culprit is held through the queue writer');
    assert.deepStrictEqual(held.hold.failing, ['commit:abc1234', 'commit:def5678'], 'and the finding locators are NAMED');
    assert.ok(outcome.settled.map((job) => job.id).includes(bad.job.id), 'the culprit is the settled member');
    assert.ok(!outcome.requeued.includes(bad.job.id), 'the culprit is not requeued');
    assert.ok(outcome.requeued.includes(innocent.job.id), 'the innocent is requeued unharmed');
    const untouched = queue.readJob(ctxOf(world).root, innocent.job.id);
    assert.notStrictEqual(untouched.hold && untouched.hold.reason, 'gate_failed', 'the innocent is not held');

    const progress = lines.join('\n');
    assert.match(progress, /unqualified-author/, 'the rule names are named');
    assert.match(progress, /forbidden-term/);
    assert.match(progress, /external_guard_failed/, 'the new reason is the family the refusal reads by');

    // The wake paragraph the submitter is woken with: rules + the new reason, never a matched value.
    const wake = held.attributed && held.attributed.wake;
    assert.ok(typeof wake === 'string' && wake.length, 'the held job carries its wake paragraph');
    assert.match(wake, /unqualified-author/);
    assert.match(wake, /forbidden-term/);
    assert.match(wake, /external_guard_failed/);
    assert.match(wake, /fix:/);
    assert.match(wake, /range /, 'and the re-run command');
    assert.ok(!wake.includes(PLANTED), 'the wake never carries a matched value');
    assert.ok(!progress.includes(PLANTED), 'nor does the progress log');
  });

  test('(b) two refused members are BOTH held, and nothing is requeued', async () => {
    const world = mkWorld();
    const one = drawn(world, { id: 'job-bad-1', branch: 'bad-1', files: { '1.txt': '1\n' } });
    const two = drawn(world, { id: 'job-bad-2', branch: 'bad-2', files: { '2.txt': '2\n' } });
    writeGuard(world);
    const lines = [];
    const outcome = await guard.gate({
      ...gateArgs(world, {
        jobId: 'train-both',
        deps: {
          progress: (line) => lines.push(line),
          readExternalGuard: configReads(),
          runExternalGuard: async () => ({ status: 1, stdout: 'commit:deadbee author-email unqualified-author\n', stderr: '' }),
        },
        member: one,
      }),
      inTrain: [one, two],
      builtTrain: { train: one.tip },
    });
    assert.ok(outcome);
    assert.deepStrictEqual(outcome.settled.map((job) => job.id).sort(), ['job-bad-1', 'job-bad-2']);
    assert.deepStrictEqual(outcome.requeued, [], 'no innocent to requeue');
  });

  test('(c) an unmeasured run (exit 2) is never a pass: every member is requeued, none is blamed', async () => {
    const world = mkWorld();
    const member = drawn(world, { id: 'job-unm', branch: 'adds-u', files: { 'u.txt': 'u\n' } });
    writeGuard(world);
    const lines = [];
    const outcome = await guard.gate(gateArgs(world, {
      jobId: 'train-unm',
      member,
      deps: {
        progress: (line) => lines.push(line),
        readExternalGuard: configReads(),
        runExternalGuard: async () => ({ status: 2, stdout: '', stderr: 'guard: term NOT RUN: engine missing\n' }),
      },
    }));
    assert.ok(outcome, 'unmeasured is not a pass — the draw is handed back');
    assert.deepStrictEqual(outcome.requeued, ['job-unm']);
    const job = queue.readJob(ctxOf(world).root, 'job-unm');
    assert.notStrictEqual(job.hold && job.hold.reason, 'gate_failed', 'and the member is never blamed');
    assert.strictEqual(job.externalGuardUnmeasured, 1, 'the retry is counted');
    assert.match(lines.join('\n'), /external_guard_unmeasured/);
  });

  test('(d) exit 3 proceeds AND reports every not-run check', async () => {
    const world = mkWorld();
    const member = drawn(world, { id: 'job-nr', branch: 'adds-nr', files: { 'n.txt': 'n\n' } });
    writeGuard(world);
    const lines = [];
    const report = `${JSON.stringify({
      verdict: 'clean',
      checks: { 'author-email': 'clean', term: 'not_run' },
      findings: [],
      notRun: [{ check: 'term', reason: 'engine missing' }, { check: 'secrets', reason: 'offline' }],
    })}\n`;
    const outcome = await guard.gate(gateArgs(world, {
      jobId: 'train-nr',
      member,
      deps: {
        progress: (line) => lines.push(line),
        readExternalGuard: configReads(),
        runExternalGuard: async () => ({ status: 3, stdout: report, stderr: '' }),
      },
    }));
    assert.strictEqual(outcome, null, 'exit 3 proceeds');
    const progress = lines.join('\n');
    assert.match(progress, /admission: external guard term NOT RUN: engine missing/, 'each not-run check is reported');
    assert.match(progress, /admission: external guard secrets NOT RUN: offline/);
  });

  test('(d2) exit 3 with no `--json` report still reports the stderr not-run lines', async () => {
    const world = mkWorld();
    const member = drawn(world, { id: 'job-nr2', branch: 'adds-nr2', files: { 'n2.txt': 'n2\n' } });
    writeGuard(world);
    const lines = [];
    const outcome = await guard.gate(gateArgs(world, {
      jobId: 'train-nr2',
      member,
      deps: {
        progress: (line) => lines.push(line),
        readExternalGuard: configReads(),
        runExternalGuard: async () => ({ status: 3, stdout: '[guard] clean\n', stderr: 'guard: terms NOT RUN: no corpus\n' }),
      },
    }));
    assert.strictEqual(outcome, null);
    assert.match(lines.join('\n'), /admission: external guard terms NOT RUN: no corpus/);
  });

  test('(e) an UNSET config proceeds with the ONE "not set" line and never spawns', async () => {
    const world = mkWorld();
    const member = drawn(world, { id: 'job-unset', branch: 'adds-uns', files: { 'uns.txt': 'uns\n' } });
    const calls = [];
    const lines = [];
    const outcome = await guard.gate(gateArgs(world, {
      jobId: 'train-unset',
      member,
      deps: {
        progress: (line) => lines.push(line),
        readExternalGuard: async () => null,
        runExternalGuard: runner(() => { throw new Error('must not run'); }, calls),
      },
    }));
    assert.strictEqual(outcome, null, 'an unset config is not a pass and not a refusal');
    assert.strictEqual(calls.length, 0, 'no config → no run');
    assert.deepStrictEqual(lines, ['admission: external guard NOT RUN: memda.externalGuard is not set']);
  });

  test('(e2) a config naming a MISSING file proceeds with the ONE "not found" line and never spawns', async () => {
    const world = mkWorld(); // no stub written
    const member = drawn(world, { id: 'job-gone', branch: 'adds-gone', files: { 'g.txt': 'g\n' } });
    const calls = [];
    const lines = [];
    const outcome = await guard.gate(gateArgs(world, {
      jobId: 'train-gone',
      member,
      deps: {
        progress: (line) => lines.push(line),
        readExternalGuard: configReads('guard/absent.js'),
        runExternalGuard: runner(() => { throw new Error('must not run'); }, calls),
      },
    }));
    assert.strictEqual(outcome, null, 'a missing guard is reported, never a silent pass');
    assert.strictEqual(calls.length, 0, 'a missing file → no run');
    assert.deepStrictEqual(lines, ['admission: external guard NOT RUN: guard/absent.js not found']);
  });

  test('(f) a clean run proceeds, logged and never a refusal', async () => {
    const world = mkWorld();
    const member = drawn(world, { id: 'job-clean', branch: 'adds-c', files: { 'c.txt': 'c\n' } });
    writeGuard(world);
    const calls = [];
    const lines = [];
    const outcome = await guard.gate(gateArgs(world, {
      jobId: 'train-clean',
      member,
      deps: {
        progress: (line) => lines.push(line),
        readExternalGuard: configReads(),
        runExternalGuard: runner(() => ({ status: 0, stdout: '{"verdict":"clean"}\n', stderr: '' }), calls),
      },
    }));
    assert.strictEqual(outcome, null, 'clean admits exactly as before');
    assert.strictEqual(calls.length, 1, 'and the member range WAS scanned');
    assert.match(lines.join('\n'), /external guard is clean/);
  });

  test('(g) LAND_ADMISSION_EXTERNAL_GUARD=0 proceeds and says disabled', async () => {
    const world = mkWorld();
    const member = drawn(world, { id: 'job-off', branch: 'adds-o', files: { 'o.txt': 'o\n' } });
    writeGuard(world);
    const calls = [];
    const lines = [];
    const saved = process.env.LAND_ADMISSION_EXTERNAL_GUARD;
    process.env.LAND_ADMISSION_EXTERNAL_GUARD = '0';
    try {
      const outcome = await guard.gate(gateArgs(world, {
        jobId: 'train-off',
        member,
        deps: {
          progress: (line) => lines.push(line),
          readExternalGuard: configReads(),
          runExternalGuard: runner(() => ({ status: 1, stdout: 'x author-email unqualified-author\n', stderr: '' }), calls),
        },
      }));
      assert.strictEqual(outcome, null);
      assert.strictEqual(calls.length, 0, 'the switch spawns nothing');
      assert.match(lines.join('\n'), /external guard disabled/);
    } finally {
      if (saved === undefined) delete process.env.LAND_ADMISSION_EXTERNAL_GUARD; else process.env.LAND_ADMISSION_EXTERNAL_GUARD = saved;
    }
  });

  test('(h) a runner that throws is unmeasured, never a member verdict', async () => {
    const world = mkWorld();
    const member = drawn(world, { id: 'job-throw', branch: 'adds-t', files: { 't.txt': 't\n' } });
    writeGuard(world);
    const outcome = await guard.gate(gateArgs(world, {
      jobId: 'train-throw',
      member,
      deps: { readExternalGuard: configReads(), runExternalGuard: async () => { throw new Error('spawn failed'); } },
    }));
    assert.ok(outcome, 'a thrown runner is never a pass');
    assert.deepStrictEqual(outcome.requeued, ['job-throw']);
    assert.strictEqual(queue.readJob(ctxOf(world).root, 'job-throw').hold, undefined, 'the job is requeued, not held');
  });

  test('(i) a non-0/1/2/3 exit code is unmeasured', async () => {
    const world = mkWorld();
    const member = drawn(world, { id: 'job-code', branch: 'adds-code', files: { 'k.txt': 'k\n' } });
    writeGuard(world);
    const outcome = await guard.gate(gateArgs(world, {
      jobId: 'train-code',
      member,
      deps: { readExternalGuard: configReads(), runExternalGuard: async () => ({ status: 4, stdout: '', stderr: '' }) },
    }));
    assert.ok(outcome);
    assert.deepStrictEqual(outcome.requeued, ['job-code']);
  });

  test('(j) exit 1 with NO finding is unmeasured, never an unattributable refusal', async () => {
    // `node <file>` exits 1 for a missing/broken file, so a bare exit 1 that names no finding must not be
    // read as a refusal.
    const world = mkWorld();
    const member = drawn(world, { id: 'job-bare', branch: 'adds-bare', files: { 'z.txt': 'z\n' } });
    writeGuard(world);
    const outcome = await guard.gate(gateArgs(world, {
      jobId: 'train-bare',
      member,
      deps: { readExternalGuard: configReads(), runExternalGuard: async () => ({ status: 1, stdout: '', stderr: 'Cannot find module' }) },
    }));
    assert.ok(outcome, 'a bare exit 1 is not a pass');
    assert.deepStrictEqual(outcome.requeued, ['job-bare']);
    const job = queue.readJob(ctxOf(world).root, 'job-bare');
    assert.strictEqual(job.hold, undefined, 'and the member is never blamed for it');
    assert.strictEqual(guard.interpret({ status: 1, stdout: '', stderr: '' }).verdict, 'unmeasured');
    // a finding ROW with exit 1 is still a refusal (the fallback for a JSON-less report)
    assert.strictEqual(guard.interpret({ status: 1, stdout: 'commit:abc author-email unqualified-author\n', stderr: '' }).verdict, 'refused');
    // an explicit `unmeasured` verdict in the report is honoured whatever the exit code
    assert.strictEqual(guard.interpret({ status: 0, stdout: '{"verdict":"unmeasured"}\n', stderr: '' }).verdict, 'unmeasured');
  });

  test('the finding-row parser reads only `<locator> <check> <rule>` rows', () => {
    const stdout = [
      '[guard] author-email clean scanned=2 findings=0',
      'commit:abc1234 author-email unqualified-author',
      'commit:abc1234 message forbidden-term',
      '[guard] verdict refused',
    ].join('\n');
    assert.deepStrictEqual(
      guard.findingRows(stdout),
      [
        { locator: 'commit:abc1234', check: 'author-email', rule: 'unqualified-author' },
        { locator: 'commit:abc1234', check: 'message', rule: 'forbidden-term' },
      ],
      'the summary lines (leading `[`) are never findings',
    );
  });

  test('the argv runs a .js guard with node and anything else directly, and pins --root', () => {
    const jsArgv = guard.guardArgv({ guard: '/opt/g/check.js', base: 'b1', tip: 't1', workdir: '/wt' });
    assert.strictEqual(jsArgv[0], process.execPath, 'a .js guard runs under this node');
    assert.deepStrictEqual(jsArgv.slice(1), ['/opt/g/check.js', 'range', 'b1', 't1', '--root', '/wt', '--json']);
    const exeArgv = guard.guardArgv({ guard: '/opt/g/check', base: 'b1', tip: 't1', workdir: '/wt' });
    assert.deepStrictEqual(exeArgv, ['/opt/g/check', 'range', 'b1', 't1', '--root', '/wt', '--json'], 'a non-.js guard is run directly');
    assert.strictEqual(
      guard.guardCommandText({ guard: 'guard/check.js', base: 'base1', tip: 'tip1', workdir: '/wt' }),
      'node guard/check.js range base1 tip1 --root /wt --json',
      'the re-run command names the tree it was measured on (--root), never the caller cwd',
    );
  });

  test('the wake paragraph names the reason, the findings and a fix: line (never an exemption)', () => {
    const text = guard.refusalWake({
      job: { id: 'j1', branch: 'b', tip: 'abc123456789' },
      findings: [{ locator: 'commit:abc1234', check: 'term', rule: 'forbidden-term' }],
      command: 'node guard/check.js range base tip --root /wt --json',
    });
    assert.match(text, /j1/);
    assert.match(text, /b@abc123456789/);
    assert.match(text, /forbidden-term/);
    assert.match(text, /external_guard_failed/);
    assert.match(text, /fix:/);
    assert.match(text, /never add an external-guard exemption/);
  });
});

// ================================================================================================
// The CLEAN-SYNC fast path asks the external guard too (sync-cli.js#settleCleanSyncMember)
// ================================================================================================
//
// The clean-sync route lands a merge whose merged tree lints clean with NO gate run: it had the SAME
// hole. It now calls the same scan core (`admission-external-guard.js#syncRefusal`) before its CAS. The
// config read and the runner are INJECTED, so no real guard need exist beyond the scratch stub.

describe('the clean-sync fast path runs the external guard', () => {
  function syncWorld() {
    const world = mkWorld();
    writeGuard(world);
    const job = { contract: 1, id: 'j-sync', kind: 'sync', branch: 'landing/origin-main', tip: world.base };
    queue.enqueue(landingDir(world), job);
    queue.updateJob(landingDir(world), job.id, { state: 'in_progress' });
    return { world, job, ctx: { root: landingDir(world), cwd: world.repo, common: path.join(world.repo, '.git') } };
  }

  test('a refused sync merge is refused, names the reason and the fix line', async () => {
    const { world, job, ctx } = syncWorld();
    const lines = [];
    const refusal = await guard.syncRefusal({
      ctx,
      job,
      workdir: world.repo,
      built: { base: world.base, train: world.base },
      progress: (line) => lines.push(line),
      deps: { readExternalGuard: configReads(), runExternalGuard: async () => ({ status: 1, stdout: 'commit:deadbee message forbidden-term\n', stderr: '' }) },
    });
    assert.ok(refusal, 'a refusal refuses here');
    assert.strictEqual(refusal.verdict, 'refused');
    assert.match(lines.join('\n'), /external_guard_failed/);
    assert.match(lines.join('\n'), /fix:/);
    assert.match(lines.join('\n'), /forbidden-term/);
  });

  test('an unmeasured sync merge is never landed here (gate-first)', async () => {
    const { world, job, ctx } = syncWorld();
    const lines = [];
    const refusal = await guard.syncRefusal({
      ctx,
      job,
      workdir: world.repo,
      built: { base: world.base, train: world.base },
      progress: (line) => lines.push(line),
      deps: { readExternalGuard: configReads(), runExternalGuard: async () => ({ status: 2, stdout: '', stderr: '' }) },
    });
    assert.ok(refusal, 'unmeasured is not a pass');
    assert.strictEqual(refusal.verdict, 'unmeasured');
    assert.match(lines.join('\n'), /gate-first$/);
  });

  test('a clean sync merge proceeds (null) and reports its not-run checks', async () => {
    const { world, job, ctx } = syncWorld();
    const lines = [];
    const refusal = await guard.syncRefusal({
      ctx,
      job,
      workdir: world.repo,
      built: { base: world.base, train: world.base },
      progress: (line) => lines.push(line),
      deps: { readExternalGuard: configReads(), runExternalGuard: async () => ({ status: 3, stdout: '', stderr: 'guard: term NOT RUN: engine missing\n' }) },
    });
    assert.strictEqual(refusal, null, 'clean sync lands as before');
    assert.match(lines.join('\n'), /admission: external guard term NOT RUN: engine missing/);
  });

  test('an unset config on the sync path proceeds with the not-set line', async () => {
    const { world, job, ctx } = syncWorld();
    const lines = [];
    const refusal = await guard.syncRefusal({
      ctx,
      job,
      workdir: world.repo,
      built: { base: world.base, train: world.base },
      progress: (line) => lines.push(line),
      deps: { readExternalGuard: async () => null, runExternalGuard: async () => { throw new Error('must not run'); } },
    });
    assert.strictEqual(refusal, null);
    assert.deepStrictEqual(lines, ['admission: external guard NOT RUN: memda.externalGuard is not set']);
  });

  test('a configured-but-missing guard on the sync path proceeds with the not-found line', async () => {
    const { world, job, ctx } = syncWorld();
    const lines = [];
    const refusal = await guard.syncRefusal({
      ctx,
      job,
      workdir: world.repo,
      built: { base: world.base, train: world.base },
      progress: (line) => lines.push(line),
      deps: { readExternalGuard: configReads('guard/absent.js'), runExternalGuard: async () => { throw new Error('must not run'); } },
    });
    assert.strictEqual(refusal, null);
    assert.deepStrictEqual(lines, ['admission: external guard NOT RUN: guard/absent.js not found']);
  });
});

// ================================================================================================
// The required-guard rule (memda.leakScanRequired=true) — a NOT RUN case is itself the refusal
// ================================================================================================
//
// The commit hooks already refuse an unrun guard when `git config --bool memda.leakScanRequired`
// is true (tools/pre-commit-hook.sh, tools/commit-msg-hook.sh). The admission now asks the SAME
// question through its own injectable seam (`deps.readLeakScanRequired`), read from the SAME workdir the
// guard path is read from, so a policy machine cannot have an unrun guard read as a landing pass. Unset
// or false reproduces today's proceeding report byte for byte; a guard that RAN and exited 3 is unchanged.

describe('the required-guard rule refuses a NOT RUN admission', () => {
  test('gate: required + unset guard is REFUSED (the whole draw is held, none requeued)', async () => {
    const world = mkWorld();
    const member = drawn(world, { id: 'job-req-unset', branch: 'adds-ru', files: { 'ru.txt': 'ru\n' } });
    const calls = [];
    const lines = [];
    const outcome = await guard.gate(gateArgs(world, {
      jobId: 'train-req-unset',
      member,
      deps: {
        progress: (line) => lines.push(line),
        readLeakScanRequired: requiredReads(true),
        readExternalGuard: async () => null,
        runExternalGuard: runner(() => { throw new Error('must not run'); }, calls),
      },
    }));
    assert.ok(outcome, 'required + unset is a refusal, never a pass');
    assert.strictEqual(calls.length, 0, 'no configured guard → nothing is spawned');
    assert.deepStrictEqual(outcome.settled.map((job) => job.id), ['job-req-unset'], 'the whole draw is settled');
    assert.deepStrictEqual(outcome.requeued, [], 'a configuration state no retry can clear — nothing is requeued');
    const held = queue.readJob(ctxOf(world).root, member.job.id);
    assert.strictEqual(held.hold.reason, 'gate_failed', 'the member is held through the queue writer');
    const progress = lines.join('\n');
    assert.match(progress, new RegExp(REQUIRED_PREFIX.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + 'memda\\.externalGuard is not set'));
    assert.match(progress, /external_guard_failed/);
  });

  test('gate: required + a configured-but-missing guard is REFUSED', async () => {
    const world = mkWorld(); // no stub written
    const member = drawn(world, { id: 'job-req-gone', branch: 'adds-rg', files: { 'rg.txt': 'rg\n' } });
    const calls = [];
    const lines = [];
    const outcome = await guard.gate(gateArgs(world, {
      jobId: 'train-req-gone',
      member,
      deps: {
        progress: (line) => lines.push(line),
        readLeakScanRequired: requiredReads(true),
        readExternalGuard: configReads('guard/absent.js'),
        runExternalGuard: runner(() => { throw new Error('must not run'); }, calls),
      },
    }));
    assert.ok(outcome, 'a required but missing guard is a refusal');
    assert.strictEqual(calls.length, 0);
    assert.deepStrictEqual(outcome.settled.map((job) => job.id), ['job-req-gone']);
    assert.deepStrictEqual(outcome.requeued, []);
    assert.match(lines.join('\n'), /required \(memda\.leakScanRequired=true\) but NOT RUN: guard\/absent\.js not found/);
  });

  test('gate: required + LAND_ADMISSION_EXTERNAL_GUARD=0 is REFUSED', async () => {
    const world = mkWorld();
    const member = drawn(world, { id: 'job-req-off', branch: 'adds-ro', files: { 'ro.txt': 'ro\n' } });
    writeGuard(world);
    const lines = [];
    const saved = process.env.LAND_ADMISSION_EXTERNAL_GUARD;
    process.env.LAND_ADMISSION_EXTERNAL_GUARD = '0';
    try {
      const outcome = await guard.gate(gateArgs(world, {
        jobId: 'train-req-off',
        member,
        deps: {
          progress: (line) => lines.push(line),
          readLeakScanRequired: requiredReads(true),
          readExternalGuard: configReads(),
          runExternalGuard: async () => { throw new Error('must not run'); },
        },
      }));
      assert.ok(outcome, 'the switch cannot turn a required guard into a pass');
      assert.deepStrictEqual(outcome.settled.map((job) => job.id), ['job-req-off']);
      assert.match(lines.join('\n'), /required \(memda\.leakScanRequired=true\) but NOT RUN: LAND_ADMISSION_EXTERNAL_GUARD=0/);
    } finally {
      if (saved === undefined) delete process.env.LAND_ADMISSION_EXTERNAL_GUARD; else process.env.LAND_ADMISSION_EXTERNAL_GUARD = saved;
    }
  });

  test('gate: required + a guard present exiting 0 is unchanged (null)', async () => {
    const world = mkWorld();
    const member = drawn(world, { id: 'job-req-ok', branch: 'adds-rk', files: { 'rk.txt': 'rk\n' } });
    writeGuard(world);
    const calls = [];
    const outcome = await guard.gate(gateArgs(world, {
      jobId: 'train-req-ok',
      member,
      deps: {
        readLeakScanRequired: requiredReads(true),
        readExternalGuard: configReads(),
        runExternalGuard: runner(() => ({ status: 0, stdout: '{"verdict":"clean"}\n', stderr: '' }), calls),
      },
    }));
    assert.strictEqual(outcome, null, 'a guard that ran clean keeps today\'s behaviour');
    assert.strictEqual(calls.length, 1, 'the member range WAS scanned');
  });

  test('gate: required + exit 3 (a check did not run, no finding) is unchanged (null)', async () => {
    const world = mkWorld();
    const member = drawn(world, { id: 'job-req-nr', branch: 'adds-rn', files: { 'rn.txt': 'rn\n' } });
    writeGuard(world);
    const lines = [];
    const outcome = await guard.gate(gateArgs(world, {
      jobId: 'train-req-nr',
      member,
      deps: {
        progress: (line) => lines.push(line),
        readLeakScanRequired: requiredReads(true),
        readExternalGuard: configReads(),
        runExternalGuard: async () => ({ status: 3, stdout: '', stderr: 'guard: term NOT RUN: engine missing\n' }),
      },
    }));
    assert.strictEqual(outcome, null, 'exit 3 keeps today\'s behaviour');
    assert.match(lines.join('\n'), /admission: external guard term NOT RUN: engine missing/);
  });

  test('gate: NOT required + unset guard is unchanged (null) with the same ONE line', async () => {
    const world = mkWorld();
    const member = drawn(world, { id: 'job-req-no', branch: 'adds-rno', files: { 'rno.txt': 'rno\n' } });
    const calls = [];
    const lines = [];
    const outcome = await guard.gate(gateArgs(world, {
      jobId: 'train-req-no',
      member,
      deps: {
        progress: (line) => lines.push(line),
        readLeakScanRequired: requiredReads(false),
        readExternalGuard: async () => null,
        runExternalGuard: runner(() => { throw new Error('must not run'); }, calls),
      },
    }));
    assert.strictEqual(outcome, null, 'not required is not a refusal');
    assert.strictEqual(calls.length, 0);
    assert.deepStrictEqual(lines, ['admission: external guard NOT RUN: memda.externalGuard is not set'], 'byte-for-byte the old line');
  });

  test('sync: required + unset guard is REFUSED (truthy verdict, gate-first owns the job)', async () => {
    const world = mkWorld();
    const job = { contract: 1, id: 'j-sync-req', kind: 'sync', branch: 'landing/origin-main', tip: world.base };
    queue.enqueue(landingDir(world), job);
    queue.updateJob(landingDir(world), job.id, { state: 'in_progress' });
    const ctx = { root: landingDir(world), cwd: world.repo, common: path.join(world.repo, '.git') };
    const lines = [];
    const refusal = await guard.syncRefusal({
      ctx,
      job,
      workdir: world.repo,
      built: { base: world.base, train: world.base },
      progress: (line) => lines.push(line),
      deps: {
        readLeakScanRequired: requiredReads(true),
        readExternalGuard: async () => null,
        runExternalGuard: async () => { throw new Error('must not run'); },
      },
    });
    assert.ok(refusal, 'required + unset refuses the sync path');
    assert.strictEqual(refusal.verdict, 'refused');
    assert.match(lines.join('\n'), new RegExp(REQUIRED_PREFIX.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + 'memda\\.externalGuard is not set'));
  });

  test('sync: required + a configured-but-missing guard is REFUSED', async () => {
    const world = mkWorld();
    const job = { contract: 1, id: 'j-sync-req2', kind: 'sync', branch: 'landing/origin-main', tip: world.base };
    queue.enqueue(landingDir(world), job);
    queue.updateJob(landingDir(world), job.id, { state: 'in_progress' });
    const ctx = { root: landingDir(world), cwd: world.repo, common: path.join(world.repo, '.git') };
    const lines = [];
    const refusal = await guard.syncRefusal({
      ctx,
      job,
      workdir: world.repo,
      built: { base: world.base, train: world.base },
      progress: (line) => lines.push(line),
      deps: {
        readLeakScanRequired: requiredReads(true),
        readExternalGuard: configReads('guard/absent.js'),
        runExternalGuard: async () => { throw new Error('must not run'); },
      },
    });
    assert.ok(refusal);
    assert.strictEqual(refusal.verdict, 'refused');
    assert.match(lines.join('\n'), /required \(memda\.leakScanRequired=true\) but NOT RUN: guard\/absent\.js not found/);
  });

  test('sync: required + LAND_ADMISSION_EXTERNAL_GUARD=0 is REFUSED', async () => {
    const world = mkWorld();
    const job = { contract: 1, id: 'j-sync-req3', kind: 'sync', branch: 'landing/origin-main', tip: world.base };
    queue.enqueue(landingDir(world), job);
    queue.updateJob(landingDir(world), job.id, { state: 'in_progress' });
    const ctx = { root: landingDir(world), cwd: world.repo, common: path.join(world.repo, '.git') };
    const lines = [];
    const saved = process.env.LAND_ADMISSION_EXTERNAL_GUARD;
    process.env.LAND_ADMISSION_EXTERNAL_GUARD = '0';
    try {
      const refusal = await guard.syncRefusal({
        ctx,
        job,
        workdir: world.repo,
        built: { base: world.base, train: world.base },
        progress: (line) => lines.push(line),
        deps: {
          readLeakScanRequired: requiredReads(true),
          readExternalGuard: configReads(),
          runExternalGuard: async () => { throw new Error('must not run'); },
        },
      });
      assert.ok(refusal, 'the switch cannot turn a required guard into a pass');
      assert.match(lines.join('\n'), /required \(memda\.leakScanRequired=true\) but NOT RUN: LAND_ADMISSION_EXTERNAL_GUARD=0/);
    } finally {
      if (saved === undefined) delete process.env.LAND_ADMISSION_EXTERNAL_GUARD; else process.env.LAND_ADMISSION_EXTERNAL_GUARD = saved;
    }
  });

  test('sync: required + a guard present exiting 0 is unchanged (null)', async () => {
    const world = mkWorld();
    writeGuard(world);
    const job = { contract: 1, id: 'j-sync-req4', kind: 'sync', branch: 'landing/origin-main', tip: world.base };
    queue.enqueue(landingDir(world), job);
    queue.updateJob(landingDir(world), job.id, { state: 'in_progress' });
    const ctx = { root: landingDir(world), cwd: world.repo, common: path.join(world.repo, '.git') };
    const refusal = await guard.syncRefusal({
      ctx,
      job,
      workdir: world.repo,
      built: { base: world.base, train: world.base },
      deps: {
        readLeakScanRequired: requiredReads(true),
        readExternalGuard: configReads(),
        runExternalGuard: async () => ({ status: 0, stdout: '{"verdict":"clean"}\n', stderr: '' }),
      },
    });
    assert.strictEqual(refusal, null, 'a guard that ran clean keeps today\'s behaviour');
  });

  test('sync: required + exit 3 is unchanged (null)', async () => {
    const world = mkWorld();
    writeGuard(world);
    const job = { contract: 1, id: 'j-sync-req5', kind: 'sync', branch: 'landing/origin-main', tip: world.base };
    queue.enqueue(landingDir(world), job);
    queue.updateJob(landingDir(world), job.id, { state: 'in_progress' });
    const ctx = { root: landingDir(world), cwd: world.repo, common: path.join(world.repo, '.git') };
    const lines = [];
    const refusal = await guard.syncRefusal({
      ctx,
      job,
      workdir: world.repo,
      built: { base: world.base, train: world.base },
      progress: (line) => lines.push(line),
      deps: {
        readLeakScanRequired: requiredReads(true),
        readExternalGuard: configReads(),
        runExternalGuard: async () => ({ status: 3, stdout: '', stderr: 'guard: term NOT RUN: engine missing\n' }),
      },
    });
    assert.strictEqual(refusal, null, 'exit 3 keeps today\'s behaviour');
    assert.match(lines.join('\n'), /admission: external guard term NOT RUN: engine missing/);
  });

  test('sync: NOT required + unset guard is unchanged (null) with the same ONE line', async () => {
    const world = mkWorld();
    const job = { contract: 1, id: 'j-sync-req6', kind: 'sync', branch: 'landing/origin-main', tip: world.base };
    queue.enqueue(landingDir(world), job);
    queue.updateJob(landingDir(world), job.id, { state: 'in_progress' });
    const ctx = { root: landingDir(world), cwd: world.repo, common: path.join(world.repo, '.git') };
    const lines = [];
    const refusal = await guard.syncRefusal({
      ctx,
      job,
      workdir: world.repo,
      built: { base: world.base, train: world.base },
      progress: (line) => lines.push(line),
      deps: {
        readLeakScanRequired: requiredReads(false),
        readExternalGuard: async () => null,
        runExternalGuard: async () => { throw new Error('must not run'); },
      },
    });
    assert.strictEqual(refusal, null);
    assert.deepStrictEqual(lines, ['admission: external guard NOT RUN: memda.externalGuard is not set'], 'byte-for-byte the old line');
  });

  // ── the DEFAULT seam (no injected reader): the real `git config --bool` in the scratch repo ──────
  test('the default reader maps git config --bool: true / false / unset / garbage', () => {
    const world = mkWorld();
    runOk(world.repo, ['config', 'memda.leakScanRequired', 'true']);
    assert.strictEqual(guard.readLeakScanRequired(world.repo), true, 'true is required');
    runOk(world.repo, ['config', 'memda.leakScanRequired', 'false']);
    assert.strictEqual(guard.readLeakScanRequired(world.repo), false, 'false is not required');
    runOk(world.repo, ['config', '--unset', 'memda.leakScanRequired']);
    assert.strictEqual(guard.readLeakScanRequired(world.repo), false, 'an unset key is not required');
    // `git config --bool` exits non-zero for a value that is not a boolean — treated as not required.
    runOk(world.repo, ['config', 'memda.leakScanRequired', 'garbage']);
    assert.strictEqual(guard.readLeakScanRequired(world.repo), false, 'a non-boolean value is not required');
    // The failure path: a workdir that is not a git repository makes git exit non-zero, read as
    // "not required" (today's proceeding behaviour), never a throw.
    const noRepo = fs.mkdtempSync(path.join(os.tmpdir(), 'not-a-repo-'));
    try {
      assert.strictEqual(guard.readLeakScanRequired(noRepo), false, 'a non-repo workdir is not required');
    } finally {
      fs.rmSync(noRepo, { recursive: true, force: true });
    }
  });

  test('gate: with no injected reader, the repository\'s own git config refuses an unset guard', async () => {
    const world = mkWorld();
    const member = drawn(world, { id: 'job-def', branch: 'adds-def', files: { 'def.txt': 'def\n' } });
    runOk(world.repo, ['config', 'memda.leakScanRequired', 'true']);
    const outcome = await guard.gate(gateArgs(world, {
      jobId: 'train-def',
      member,
      deps: {
        readExternalGuard: async () => null,
        runExternalGuard: async () => { throw new Error('must not run'); },
      },
    }));
    assert.ok(outcome, 'the default seam reads the repo config and refuses');
    assert.deepStrictEqual(outcome.settled.map((job) => job.id), ['job-def']);
  });
});
