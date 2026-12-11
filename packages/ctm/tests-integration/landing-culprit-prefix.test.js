'use strict';
// The prefix culprit search, END TO END (`lib/landing/culprit.js`).
//
// The unit half (`tests/landing-culprit.test.js`) proves the scan names the right member on scratch
// repositories. This file drives the real batch runner (`bin/land.js` as a child process) through a
// scripted gate, so the WIRING is observed rather than mocked:
//
//   A ratchet pair (m3 lowers a ceiling, m5 grows over it) ejects m5 and lands the other seven
//          members on ONE re-gate — two gates, not the ⌈log₂8⌉+1 the halving ladder needs;
//   The ejected member's record carries the wake text with the identity and its exact rerun
//          command;
//   A failure no prefix reproduces costs ONE full re-gate and then the INCONCLUSIVE hold;
//   The batch metric row carries `culprit: { reason, runs, seconds, index }`.
//
// The scripted gate is never this repository's own suite: it runs a toy count-ceiling lint committed
// into the scratch repository, and it writes the two artifacts the real gate writes — the lint phase
// header plus `[lint-parallel] FAIL <cmd> (<N>ms)` with that lint's violation rows.

const { test, describe, after, afterEach } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const { createWorldRegistry } = require('../tests/helpers/landing-world');
// The scratch repository is shaped like THIS repo, so the fixture's project directory comes from the
// layout table (`tools/lib-repo-layout.js`) rather than a literal.
const { projectDirs } = require('../../../tools/lib-repo-layout');

const CTM = projectDirs().ctm;

const {
  mkTmp, mkWorld, makeBranch, seedJob, addWorktree, landAsync, payloadOf,
  jobs, jobById, metricLines, batchRows, waitBatchRows, waitAllTerminal, waitNoRunner,
  gateCount, seedWindow, runOk, commitFile, cleanup, killChildren, landingDir,
} = createWorldRegistry();

afterEach(async () => {
  await killChildren();
});

after(async () => {
  await cleanup();
});

// The toy lint: `counter.txt` must not exceed `ceiling.txt`. The violation row is the `  - <file>: …`
// shape every lint in this repo prints, so `failure-identity.violationLines` reads it unchanged.
const TOY_LINT = `'use strict';
const fs = require('fs');
const counter = Number(fs.readFileSync('counter.txt', 'utf8').trim());
const ceiling = Number(fs.readFileSync('ceiling.txt', 'utf8').trim());
if (counter > ceiling) {
  process.stdout.write('  - counter.txt: ' + counter + ' exceeds ceiling ' + ceiling + '\\n');
  process.exit(1);
}
process.exit(0);
`;

const LINT_CMD = 'node toy-ceiling-lint.js';

// A gate that runs the toy lint the way the real `ctm-lint` phase runs its own, and exits non-zero
// when it fails. `$LAND_SENTINEL_DIR` counts invocations (what `gateCount()` reads).
function lintGate() {
  return [
    '#!/bin/sh',
    '# fixture gate — never this repository’s own suite.',
    'set -u',
    'dir=${LAND_SENTINEL_DIR:?}',
    'mkdir -p "$dir"',
    'n=$(cat "$dir/gate-count" 2>/dev/null || echo 0)',
    "case \"$n\" in '' | *[!0-9]*) n=0 ;; esac",
    'n=$((n + 1))',
    'printf \'%s\\n\' "$n" > "$dir/gate-count"',
    "printf '\\n[test-gate] >>> ctm-lint\\n'",
    `out=$(cd ${CTM} && node toy-ceiling-lint.js 2>&1); rc=$?`,
    'if [ "$rc" -ne 0 ]; then',
    `  printf '[lint-parallel] FAIL ${LINT_CMD} (12ms)\\n'`,
    '  printf \'%s\\n\' "$out"',
    "  printf '[test-gate] failing: phase=ctm-lint rc=1 at=2026-11-10T00:00:00Z\\n'",
    '  exit 1',
    'fi',
    `printf '[lint-parallel] PASS ${LINT_CMD} (12ms)\\n'`,
    'exit 0',
    '',
  ].join('\n');
}

// A gate whose lint FAILs with a violation line no tree can print (the counter never reaches 999), so
// every prefix — and the base — fails to reproduce it: the non-reproducible case.
function unreproducibleGate() {
  return [
    '#!/bin/sh',
    '# fixture gate — never this repository’s own suite.',
    'set -u',
    'dir=${LAND_SENTINEL_DIR:?}',
    'mkdir -p "$dir"',
    'n=$(cat "$dir/gate-count" 2>/dev/null || echo 0)',
    "case \"$n\" in '' | *[!0-9]*) n=0 ;; esac",
    'n=$((n + 1))',
    'printf \'%s\\n\' "$n" > "$dir/gate-count"',
    "printf '\\n[test-gate] >>> ctm-lint\\n'",
    `printf '[lint-parallel] FAIL ${LINT_CMD} (12ms)\\n'`,
    "printf '  - counter.txt: 999 exceeds ceiling 1\\n'",
    "printf '[test-gate] failing: phase=ctm-lint rc=1 at=2026-11-10T00:00:00Z\\n'",
    'exit 1',
    '',
  ].join('\n');
}

function culpritWorld(script) {
  const dir = mkTmp('landing-culprit-int-');
  const gateFile = path.join(dir, 'gate.sh');
  fs.writeFileSync(gateFile, script);
  const world = mkWorld({ gateRun: `/bin/sh ${gateFile}`, batch: { max: 8, waitSeconds: 0 } });
  // The toy lint and its files are committed on the TARGET, so the base rerun can run it there.
  commitFile(world.repo, `${CTM}/toy-ceiling-lint.js`, TOY_LINT, 'toy ceiling lint');
  commitFile(world.repo, `${CTM}/counter.txt`, '100\n', 'counter');
  commitFile(world.repo, `${CTM}/ceiling.txt`, '150\n', 'ceiling');
  world.gateFile = gateFile;
  world.base = runOk(world.repo, ['rev-parse', 'main']).trim();
  return world;
}

// Eight members in queue order: seven seeded (m1..m7) and one real `land submit` (m8) — the latest
// arrival, so the batch is m1..m8 and the ratchet pair sits at m3/m5.
async function eightMemberBatch(script, members, env = {}) {
  const world = culpritWorld(script);
  seedWindow(world, 8);
  const ids = [];
  let index = 0;
  for (const [name, files] of Object.entries(members)) {
    const tip = makeBranch(world.repo, name, files, `${name}: change`);
    ids.push(seedJob(world, { branch: name, tip, atMs: Date.now() - 60000 + index * 1000 }).id);
    index += 1;
  }
  const wt = path.join(world.dir, 'wt-m8');
  makeBranch(world.repo, 'm8', { 'f8.txt': '8\n' }, 'm8: f8');
  addWorktree(world.repo, wt, 'm8');
  const submit = await landAsync(world, wt, ['submit', '--json'], env);
  assert.strictEqual(submit.code, 0, submit.err);
  ids.push(payloadOf(submit).jobId);
  return { world, ids };
}

const RATCHET = {
  m1: { 'f1.txt': '1\n' },
  m2: { 'f2.txt': '2\n' },
  // The ratchet: the ceiling drops to 120 — still above the counter, so this member alone passes…
  m3: { [`${CTM}/ceiling.txt`]: '120\n' },
  m4: { 'f4.txt': '4\n' },
  // …and this one grows the counter past the tightened ceiling. Neither fails alone; the pair does.
  m5: { [`${CTM}/counter.txt`]: '121\n' },
  m6: { 'f6.txt': '6\n' },
  m7: { 'f7.txt': '7\n' },
};

describe('the ratchet pair is ejected by the prefix scan, and the rest lands once', () => {
  test('m5 is ejected with its identity; m1..m4 and m6..m8 land after ONE re-gate (2 gates, not 4)', async () => {
    const { world, ids } = await eightMemberBatch(lintGate(), RATCHET);
    // ids[0..7] are m1..m8; the culprit is the fifth (index 4).
    const culpritId = ids[4];

    const all = await waitAllTerminal(world);
    assert.strictEqual(all.length, 8, JSON.stringify(all.map((job) => [job.id, job.state])));
    const byId = new Map(jobs(world).map((job) => [job.id, job]));

    const ejected = byId.get(culpritId);
    // The ejected lane member is HELD in place, not killed — it keeps `queued` and its
    // position, and the hold names the attribution that put it there.
    assert.strictEqual(ejected.state, 'queued', JSON.stringify(ejected));
    assert.strictEqual(ejected.hold.reason, 'gate_failed');
    assert.strictEqual(ejected.hold.by, 'attribution');
    assert.deepStrictEqual(ejected.hold.failing, [LINT_CMD]);
    assert.strictEqual(ejected.verdict, null, 'a hold names no verdict — the gate judged the train, not this member');
    assert.deepStrictEqual(ejected.attributed.failingFiles, [LINT_CMD]);

    for (const id of ids) {
      if (id === culpritId) continue;
      assert.strictEqual(byId.get(id).state, 'landed', `${id}: ${JSON.stringify(byId.get(id))}`);
      assert.strictEqual(byId.get(id).verdict, 'PASS');
    }
    assert.strictEqual(new Set(ids.filter((id) => id !== culpritId).map((id) => byId.get(id).train)).size, 1,
      'the seven innocent members landed on ONE train');

    // TWO gates: the failing batch and the one attributed re-gate. Halving would need ⌈log₂8⌉ + 1 = 4.
    assert.strictEqual(gateCount(world), 2, 'the prefix scan must not cost a gate per probe');

    const rows = await waitBatchRows(world, 2);
    assert.deepStrictEqual(rows[0].members, ids);
    assert.strictEqual(rows[0].reason, 'attributed');
    assert.deepStrictEqual(rows[0].ejected, [culpritId]);
    assert.deepStrictEqual([rows[0].windowBefore, rows[0].windowAfter], [8, 8], 'an eject does not halve the window');
    assert.strictEqual(rows[1].verdict, 'PASS');
    await waitNoRunner(world);
  });
});

describe('the wake text and the scan record', () => {
  test('the ejected member carries the identity and its exact rerun command; the row carries the scan cost', async () => {
    const { world, ids } = await eightMemberBatch(lintGate(), RATCHET);
    const culpritId = ids[4];

    const all = await waitAllTerminal(world);
    assert.strictEqual(all.length, 8);
    const rows = await waitBatchRows(world, 2);

    const ejected = jobById(world, culpritId);
    const wake = ejected.attributed.wake;
    assert.ok(typeof wake === 'string' && wake.length, JSON.stringify(ejected.attributed));
    assert.match(wake, /node toy-ceiling-lint\.js/, 'the identity');
    // The rerun command is `cd <the identity's project> && <cmd>`, and that project directory is the
    // LAYOUT's (`packages/ctm/` in the OSS export, `packages/ctm/` here — see `CTM` above), so
    // the expectation is composed from the layout table and a project literal never reaches this file.
    const rerun = `cd ${CTM} && ${LINT_CMD}`;
    assert.ok(wake.includes(rerun), `the exact rerun command (${rerun}): ${wake}`);
    assert.match(wake, new RegExp(culpritId));

    // `{ reason, runs, seconds, index }` on the batch metric row.
    assert.strictEqual(rows[0].culprit.reason, 'found');
    assert.strictEqual(rows[0].culprit.index, 4, 'm5 is the fifth member');
    assert.ok(Number.isInteger(rows[0].culprit.runs) && rows[0].culprit.runs >= 1, JSON.stringify(rows[0].culprit));
    assert.ok(rows[0].culprit.runs <= 4, `the scan must stay inside the 4-run bound: ${rows[0].culprit.runs}`);
    assert.ok(typeof rows[0].culprit.seconds === 'number' && rows[0].culprit.seconds >= 0);

    // The runner's OWN line in the batch log, so the run count is read off the run and not inferred
    // from the row: eight members are ⌈log₂7⌉ = 3 probes (T_4 green, T_6 red, T_5 red).
    const logs = path.join(landingDir(world), 'logs');
    const logText = fs.readdirSync(logs).map((name) => fs.readFileSync(path.join(logs, name), 'utf8')).join('\n');
    assert.match(logText, /culprit scan found — 3 run\(s\) in [\d.]+s, culprit /);
    assert.strictEqual(rows[0].culprit.runs, 3);
    await waitNoRunner(world);
  });
});

describe('a failure no prefix reproduces costs one re-gate, then INCONCLUSIVE', () => {  test('the batch is re-gated in full once and then HELD, with the scan recorded on the row', async () => {
    const members = {
      m1: { 'f1.txt': '1\n' },
      m2: { 'f2.txt': '2\n' },
      m3: { 'f3.txt': '3\n' },
      m4: { 'f4.txt': '4\n' },
      m5: { 'f5.txt': '5\n' },
      m6: { 'f6.txt': '6\n' },
      m7: { 'f7.txt': '7\n' },
    };
    const { world, ids } = await eightMemberBatch(unreproducibleGate(), members);

    // The hold is not a terminal state, so wait for the metric rows that record it rather than for
    // job states: one FAIL (the scan found nothing) and one INCONCLUSIVE (the flake re-gate spent).
    const rows = await waitBatchRows(world, 2, 90000);
    assert.strictEqual(rows.length, 2, JSON.stringify(rows));
    assert.strictEqual(rows[0].reason, 'culprit_not_reproduced');
    assert.strictEqual(rows[0].verdict, 'FAIL');
    assert.strictEqual(rows[0].culprit.reason, 'not_reproduced');
    assert.strictEqual(rows[0].culprit.index, null);
    assert.ok(rows[0].culprit.runs >= 1, JSON.stringify(rows[0].culprit));
    assert.strictEqual(rows[1].verdict, 'INCONCLUSIVE');
    assert.strictEqual(rows[1].reason, 'culprit_not_reproduced');

    // EXACTLY two gates: the failing one and the one full re-gate. No halving, no third gate.
    await waitNoRunner(world);
    assert.strictEqual(gateCount(world), 2, 'one full re-gate, then the hold');

    const held = jobs(world);
    assert.strictEqual(held.length, 8);
    for (const job of held) {
      assert.ok(!['landed', 'failed', 'blocked', 'canceled'].includes(job.state), JSON.stringify(job));
      assert.strictEqual(job.inconclusiveAttempts, 1);
      assert.ok(job.retryNotBefore > Date.now() - 60000, 'the hold is a wall-clock one');
    }
    assert.strictEqual(metricLines(world).filter((line) => line.event === 'batch').length, 2);
  });
});

describe('LAND_CULPRIT_SCAN=0 is the old behaviour: halve, never scan', () => {
  test('the same ratchet batch is BISECTED — the row carries no scan record', async () => {
    const { world } = await eightMemberBatch(lintGate(), RATCHET, { LAND_CULPRIT_SCAN: '0' });

    // One row is enough: the FIRST decision after the FAIL is what the flag governs. `reason` is the
    // GATE's reason (pre-existing semantics); `bisectReason` is the decision this test is about.
    const rows = await waitBatchRows(world, 1);
    assert.strictEqual(rows[0].verdict, 'FAIL');
    assert.strictEqual(rows[0].reason, 'gate_failed');
    assert.strictEqual(rows[0].bisectReason, 'lint', 'the pre-existing halving ladder');
    assert.ok(!('culprit' in rows[0]), JSON.stringify(rows[0]));
    assert.deepStrictEqual([rows[0].windowBefore, rows[0].windowAfter], [8, 4], 'halving splits the window');
    // The runner is still working through the halves; `afterEach` kills it and `cleanup` reaps the world.
  });
});
