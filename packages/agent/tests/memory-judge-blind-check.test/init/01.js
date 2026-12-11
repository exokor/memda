'use strict';
const S = require('../state');
const pstubComplete = require('../parts/01-stub-complete');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');


// The repeatable, read-only blind judge check CLI (`packages/agent/bin/memory-judge-blind-check.js`).
//
// This file stays in the UNIT tier: it never `require`s `../brain` / better-sqlite3 / `new Database(`
// directly (the tier classifier reads this file's own source, `tools/classify-test-tier.js`), and its
// temp dir is rooted in `os.tmpdir()`. The brain module is reached only through the shared fixture
// helper, which re-exports the inited handle; the small `brain` adapter below exposes exactly the two
// reads the CLI performs (`getDb` / `getKnowledge`).

{ const __split_t = require('node:test'); S.test = __split_t.test; S.after = __split_t.after; }





S.cli = require('../../../bin/memory-judge-blind-check.js');
{ const __split_t = require('../../helpers/temp-brain-db.js'); S.cloneDb = __split_t.cloneDb; S.ensureTemplate = __split_t.ensureTemplate; }
S.judge = require('../../../memory/memory-judge.js');

S.RUBRIC = require('../../../memory/memory-judge.js').RUBRIC_VERSION;

// ── scratch dirs (os.tmpdir()-rooted, so the unit tier holds) ────────────────────────────────────

S.cleanups = [];
S.after(() => {
  for (const dir of S.cleanups) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* expected: temp dir already gone */ }
  }
});

// ── --score reproduces hand-computed κ, agreement and side-with counts ────────────────────

S.test('--score reproduces the hand-computed κ, 4-way agreement and side-with counts', () => {
  // Synthetic key: 8 items with a stored primary verdict and a cross label (both over the 4-way
  // rubric). Two label files stand in for the pair of independent labellers: part1 labelled items
  // 1-4, part2 labelled items 5-8, so the consensus (later file wins) is just their union.
  //
  //   item           1        2        3        4         5         6        7        8
  //   primary      relevant relevant partial  irrelev.  relevant  partial  irrelev. irrelev.
  //   cross        relevant partial  irrelev. irrelev.  partial   partial  relevant irrelev.
  //   blind        relevant partial  irrelev. irrelev.  relevant  irrelev. irrelev. irrelev.
  //
  // HAND COMPUTATION (binary = `relevant` vs not, R/N):
  //   primary bin  R R N N R N N N   ;  blind bin  R N N N R N N N
  //   primary vs blind: agree 7/8 = 87.5 % ; P(A=R)=3/8, P(B=R)=2/8
  //     pe = (3/8)(2/8)+(5/8)(6/8) = 6/64+30/64 = 0.5625
  //     κ = (0.875-0.5625)/(1-0.5625) = 0.3125/0.4375 = 0.7142857… → 0.714
  //   cross bin    R N N N N N R N   ;  blind bin  R N N N R N N N
  //   cross vs blind: agree 6/8 = 75 % ; P(A=R)=2/8, P(B=R)=2/8
  //     pe = (2/8)²+(6/8)² = 4/64+36/64 = 0.625 ; κ = (0.75-0.625)/0.375 = 0.3333… → 0.333
  //   4-way (exact over {relevant,partial,irrelevant,stale_or_wrong}):
  //     primary vs blind: agree 5/8 = 62.5 %
  //       counts A {rel 3, part 2, irr 3, stale 0}, B {rel 2, part 1, irr 5, stale 0}
  //       pe = 6/64+2/64+15/64 = 0.359375 ; κ = (0.625-0.359375)/0.640625 = 0.4146341… → 0.415
  //     cross vs blind: agree 5/8 = 62.5 %
  //       counts A {rel 2, part 3, irr 3, stale 0}, B {rel 2, part 1, irr 5, stale 0}
  //       pe = 4/64+3/64+15/64 = 0.34375 ; κ = (0.625-0.34375)/0.65625 = 0.4285714… → 0.429
  //   primary vs cross (binary): po 5/8 = 62.5 % ; pe = (3/8)(2/8)+(5/8)(6/8) = 0.5625
  //     κ = (0.625-0.5625)/0.4375 = 0.1428571… → 0.143
  //   disagreements between primary and cross (binary): items 2, 5, 7 → 3
  //     item2 primary R / cross N, blind partial (N) → sides with cross
  //     item5 primary R / cross N, blind relevant (R) → sides with primary
  //     item7 primary N / cross R, blind irrelevant (N) → sides with primary
  //     ⇒ blind_with_primary 2, blind_with_cross 1
  //     by direction (the two judges' own labels): relevant>partial {n 2, blind_with_primary 1} ;
  //       irrelevant>relevant {n 1, blind_with_primary 1}
  //   relevant-only rates: primary 3/8 = 37.5 % ; cross 2/8 = 25 % ; blind 2/8 = 25 %
  const key = [
    { item: '1', receipt_id: 'r1', note_id: 'n1', primary: 'relevant', cross: 'relevant' },
    { item: '2', receipt_id: 'r2', note_id: 'n2', primary: 'relevant', cross: 'partial' },
    { item: '3', receipt_id: 'r3', note_id: 'n3', primary: 'partial', cross: 'irrelevant' },
    { item: '4', receipt_id: 'r4', note_id: 'n4', primary: 'irrelevant', cross: 'irrelevant' },
    { item: '5', receipt_id: 'r5', note_id: 'n5', primary: 'relevant', cross: 'partial' },
    { item: '6', receipt_id: 'r6', note_id: 'n6', primary: 'partial', cross: 'partial' },
    { item: '7', receipt_id: 'r7', note_id: 'n7', primary: 'irrelevant', cross: 'relevant' },
    { item: '8', receipt_id: 'r8', note_id: 'n8', primary: 'irrelevant', cross: 'irrelevant' },
  ];
  const part1 = [
    { item: '1', relevance: 'relevant' }, { item: '2', relevance: 'partial' },
    { item: '3', relevance: 'irrelevant' }, { item: '4', relevance: 'irrelevant' },
  ];
  const part2 = [
    { item: '5', relevance: 'relevant' }, { item: '6', relevance: 'irrelevant' },
    { item: '7', relevance: 'irrelevant' }, { item: '8', relevance: 'irrelevant' },
  ];

  const report = S.cli.scoreBlindCheck({ key, labelFiles: [part1, part2] });

  assert.equal(report.n, 8, 'all 8 key items have a blind label');
  assert.deepEqual(report.readers.primary, { k: 3, n: 8, pct: 37.5, ci: report.readers.primary.ci });
  assert.equal(report.readers.cross.pct, 25);
  assert.equal(report.readers.blind.pct, 25);

  assert.deepEqual(report.primary_vs_blind.four_way, { n: 8, agree: 5, po: 62.5, kappa: 0.415 });
  assert.deepEqual(report.primary_vs_blind.binary, { n: 8, agree: 7, po: 87.5, kappa: 0.714 });
  assert.deepEqual(report.cross_vs_blind.four_way, { n: 8, agree: 5, po: 62.5, kappa: 0.429 });
  assert.deepEqual(report.cross_vs_blind.binary, { n: 8, agree: 6, po: 75, kappa: 0.333 });

  assert.deepEqual(report.primary_vs_cross.binary, { n: 8, agree: 5, po: 62.5, kappa: 0.143 });
  assert.deepEqual(report.primary_vs_cross.disagreements, {
    n: 3,
    blind_with_primary: 2,
    blind_with_cross: 1,
    by_direction: {
      'relevant>partial': { n: 2, blind_with_primary: 1 },
      'irrelevant>relevant': { n: 1, blind_with_primary: 1 },
    },
  });

  // Primary κ 0.714 ≥ 0.6 and ≥ cross κ 0.333 → PASS (n=8 < 40 is a printed warning only).
  assert.equal(report.d6.pass, true);
  assert.equal(report.d6.kappa, 0.714);
  assert.equal(report.d6.cross_kappa, 0.333);
  assert.deepEqual(report.d6.warnings, ['n 8 < 40 (needs at least 40 notes)']);
});

S.test('the printed report carries the κ, the agreements and the side-with counts', () => {
  const report = S.cli.scoreBlindCheck({
    key: [
      { item: '1', primary: 'relevant', cross: 'irrelevant' },
      { item: '2', primary: 'irrelevant', cross: 'irrelevant' },
    ],
    labelFiles: [[{ item: '1', relevance: 'relevant' }, { item: '2', relevance: 'irrelevant' }]],
  });
  const text = S.cli.formatReport(report);
  assert.match(text, /relevant-vs-not/);
  assert.match(text, /Blind-check verdict: target reader = primary/);
  assert.match(text, /disagreements 1: blind with primary 1, with cross 0/);
});

S.test('--build writes packet rows of exactly {item,prompt,reply,next_prompt,note} with no id', async () => {
  const fx = pstubComplete.buildFixture();
  try {
    const out = pstubComplete.collector();
    const err = pstubComplete.collector();
    const code = await S.cli.main(
      ['--build', '--since', '2026-11-01T00:00:00Z', '--until', '2026-12-01T00:00:00Z', '--out', path.join(fx.dir, 'eval', 'blind')],
      { brain: fx.brain, client: fx.client, dataDir: fx.dir, now: () => Date.parse('2026-11-28T00:00:00Z'), output: out, err },
    );
    assert.equal(code, 0, err.get());

    const packetFile = path.join(fx.dir, 'eval', 'blind', 'packet.jsonl');
    const rows = pstubComplete.readJsonl(packetFile);
    assert.equal(rows.length, 2, 'one packet row per judged note');

    for (const row of rows) {
      assert.deepEqual(Object.keys(row).sort(), ['item', 'next_prompt', 'note', 'prompt', 'reply']);
      assert.equal(typeof row.note, 'string');
      assert.ok(row.note.length > 0, 'the delivered note text is present');
    }
    assert.deepEqual(rows.map((row) => row.item), ['1', '2'], 'item is an opaque sequential id');

    // No value anywhere in the packet names a fixture receipt or note id.
    const blob = JSON.stringify(rows);
    for (const id of fx.ids) assert.ok(!blob.includes(id), `packet leaks ${id}`);
    // …and the identity header the delivered text would carry is gone (the note is a blind record).
    assert.ok(!/- \[[^\]]*r\d/.test(blob), 'no bracketed identity header survives in the packet');
    assert.match(rows[0].note, /^- project_log \(owner assertion\):/);

    // Positive control: the KEY does hold the ids and the stored primary verdict.
    const key = pstubComplete.readJsonl(path.join(fx.dir, 'eval', 'blind', 'key.jsonl'));
    assert.deepEqual(key, [
      { item: '1', receipt_id: fx.ids[0], note_id: fx.ids[2], primary: 'relevant' },
      { item: '2', receipt_id: fx.ids[1], note_id: fx.ids[3], primary: 'irrelevant' },
    ]);

    // The seed and its window are recorded (a run is reproducible from the manifest alone).
    const manifest = JSON.parse(fs.readFileSync(path.join(fx.dir, 'eval', 'blind', 'manifest.json'), 'utf8'));
    assert.equal(manifest.seed, S.cli.DEFAULT_SEED);
    assert.equal(manifest.rubric, S.RUBRIC);
    assert.equal(manifest.items, 2);
  } finally {
    fx.db.close();
  }
});

S.test('blindNoteText drops the identity header and redacts the source-id list', () => {
  const delivered = '- [note-xyz r3] project_log (owner assertion):\n  body line\n  scope: repo:abc; sources: note-xyz, other-id';
  const blind = S.cli.blindNoteText(delivered);
  assert.ok(!blind.includes('note-xyz'), 'the note id is gone');
  assert.ok(!blind.includes('other-id'), 'the source ids are gone');
  assert.match(blind, /^- project_log \(owner assertion\):/);
  assert.match(blind, /sources: 2$/m);
  assert.equal(S.cli.blindNoteText('subject — predicate — object'), 'subject — predicate — object');
});

// ── --build runs on a live-data-shaped install, read-only ───────────────────
//
// On a developer install `--build` used to exit non-zero before reading anything: it opened the
// brain through the singleton (`brain.initReadonlyDb`), whose `_assertDevBrainDbPathIsNotPrimary`
// refuses a live-data-shaped dir for a role-less process (`lib/live-data-role-guard.js`
// `assertLiveDataRoleOwnership`; `brain.js:125`) or one carrying `CTM_PROCESS_ROLE`
// (`brain.js:6` `assertNoForeignSqliteOwner`). `--build` now opens the file through the ONE
// sanctioned raw opener the offline eval CLIs share (`openReadonly` in
// `bin/memory-usage-report.js`, reused by `bin/note-merge-report.js`) and needs nothing from the
// brain module. `--cross` still needs the module (its model comes from the store's `model_defaults`
// rows) and stays on the guarded open — the guarded-path test pins that.
//
// The refusal environment reproduced here: `MEMDA_PROCESS_ROLE` unset, no
// `MEMDA_ALLOW_EMBEDDED_BRAIN_IN_CTM` override, and the data dir shaped like the live install's
// (`<home>/.memda/live-data`) — the guard resolves its target from `os.homedir()`, so the run gets a
// faked HOME. The run itself is in-process (`cli.main()` with no `deps.brain` / `deps.dataDir`), not
// a spawned child: `tools/classify-test-tier.js` classifies any file under `tests/` that requires
// `child_process` (or calls spawn/exec*) as integration, and `lint:test-tier`'s baseline is empty
// (never edited). A child-process variant needs a spawner in `tests/helpers/` — skipped by the
// classifier — so it is reported rather than smuggled in here.

S.GUARD_ENV_KEYS = [
  'HOME', 'MEMDA_DATA_DIR', 'MEMDA_PROCESS_ROLE', 'CTM_PROCESS_ROLE',
  'MEMDA_ALLOW_EMBEDDED_BRAIN_IN_CTM', 'MEMDA_BRAIN_OPEN', 'CTM_DATA_DIR',
];

S.test('--build runs read-only on a live-data-shaped install and leaves the brain untouched', async () => {
  const fx = pstubComplete.liveDataFixture();
  const saved = pstubComplete.snapshotEnv(S.GUARD_ENV_KEYS);
  try {
    process.env.HOME = fx.home;
    process.env.MEMDA_DATA_DIR = fx.liveDataDir;
    for (const key of ['MEMDA_PROCESS_ROLE', 'CTM_PROCESS_ROLE', 'MEMDA_ALLOW_EMBEDDED_BRAIN_IN_CTM', 'MEMDA_BRAIN_OPEN', 'CTM_DATA_DIR']) {
      delete process.env[key];
    }

    const before = fs.statSync(fx.brainPath);
    const out = pstubComplete.collector();
    const err = pstubComplete.collector();
    // No deps.brain and no deps.dataDir — exactly the production path, in the environment the
    // owner's shell has (MEMDA_PROCESS_ROLE unset, the data dir pointing at live-data).
    const code = await S.cli.main(
      ['--build', '--since', '2026-11-01T00:00:00Z', '--until', '2026-12-01T00:00:00Z', '--out', path.join(fx.liveDataDir, 'eval', 'blind')],
      { client: fx.client, now: () => Date.parse('2026-11-28T00:00:00Z'), output: out, err },
    );
    assert.equal(code, 0, err.get());

    // Exit 0 and a packet written — the same two fixture notes the guarded run writes.
    const dir = path.join(fx.liveDataDir, 'eval', 'blind');
    const rows = pstubComplete.readJsonl(path.join(dir, 'packet.jsonl'));
    assert.equal(rows.length, 2, 'one packet row per judged note');
    assert.deepEqual(rows.map((row) => row.item), ['1', '2']);
    assert.match(out.get(), /blind-check build: 2 items/);
    const manifest = JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8'));
    assert.equal(manifest.candidates, 2);
    assert.equal(manifest.items, 2);
    assert.equal(manifest.skipped_turn_unavailable, 0);

    // The brain file's bytes and mtime are unchanged, and nothing committed a write.
    const after = fs.statSync(fx.brainPath);
    assert.equal(after.size, before.size, 'brain file size unchanged');
    assert.equal(after.mtimeMs, before.mtimeMs, 'brain file mtime unchanged');
    // SQLite shares the wal-index through an EMPTY `-wal` plus a `-shm` even on a read-only open
    // (the live daemon already holds both), so the honest check is that no frame was ever written.
    const walPath = `${fx.brainPath}-wal`;
    if (fs.existsSync(walPath)) assert.equal(fs.statSync(walPath).size, 0, 'no write frame in the -wal');
    assert.ok(!fs.existsSync(`${fx.brainPath}-journal`), 'no rollback journal was created');
    assert.equal(fs.readFileSync(fx.brainPath).length, before.size, 'the brain bytes on disk are the pre-run bytes');
  } finally {
    pstubComplete.restoreEnv(saved);
  }
});

S.test('the guarded brain path is still refused in that environment', async () => {
  const fx = pstubComplete.liveDataFixture();
  const saved = pstubComplete.snapshotEnv(S.GUARD_ENV_KEYS);
  try {
    process.env.HOME = fx.home;
    process.env.MEMDA_DATA_DIR = fx.liveDataDir;
    for (const key of ['MEMDA_PROCESS_ROLE', 'CTM_PROCESS_ROLE', 'MEMDA_ALLOW_EMBEDDED_BRAIN_IN_CTM', 'MEMDA_BRAIN_OPEN', 'CTM_DATA_DIR']) {
      delete process.env[key];
    }

    // The exact gate `brain.initDb()` (the migrating open) runs first, unchanged: a role-less owner
    // open of live-data is refused, so a write through this path cannot even start.
    const guard = require('../../../lib/live-data-role-guard');
    assert.throws(
      () => guard.assertLiveDataRoleOwnership(fx.brainPath),
      (error) => error.code === 'SQLITE_OWNER_VIOLATION' && /refusing direct access to live data/.test(error.message),
    );

    // The real guarded module path is refused too (`--cross` -> `brain.initReadonlyDb` -> the same
    // guard): exit 1 with the guard's own message, so no brain-module consumer was exempted.
    const crossOut = path.join(fx.liveDataDir, 'eval', 'cross');
    pstubComplete.writeJsonl(path.join(crossOut, 'key.jsonl'), [{ item: '1', receipt_id: fx.ids[0], note_id: fx.ids[2], primary: 'relevant' }]);
    const cross = await pstubComplete.runMain(['--cross', '--out', crossOut]);
    assert.equal(cross.code, 1);
    assert.match(cross.err, /refusing direct access to live data/);

    // The writer rule is untouched: a role-bearing non-owner may not run the migrating open.
    assert.throws(
      () => guard.assertMigrationAuthority(fx.brainPath, { env: { MEMDA_PROCESS_ROLE: 'memda-runtime-worker' } }),
      (error) => error.code === 'SQLITE_OWNER_VIOLATION' && /migrations run only in the daemon/.test(error.message),
    );
  } finally {
    pstubComplete.restoreEnv(saved);
  }
});

S.test('exit 3 when the target reader relevant-vs-not κ is below 0.6', async () => {
  // primary all non-relevant vs blind all relevant: binary po 0, pe 0 → κ 0 < 0.6.
  const key = [1, 2, 3, 4].map((n) => ({ item: String(n), primary: 'irrelevant' }));
  const labels = [[1, 2, 3, 4].map((n) => ({ item: String(n), relevance: 'relevant' }))];
  const { code, out } = await pstubComplete.scoreViaMain(key, labels);
  assert.equal(code, 3);
  assert.match(out, /Blind-check verdict: target reader = primary/);
  assert.match(out, /-> FAIL/);
});

S.test('exit 3 when the target reader is below the cross judge (κ ≥ 0.6)', async () => {
  // blind bin R R R N N ; cross bin R R R N N (perfect, κ 1.0) ; primary bin R R N N N
  //   primary vs blind: po 4/5 = 80 %, pe = (2/5)(3/5)+(3/5)(2/5) = 0.48 → κ = 0.32/0.52 = 0.6154
  //   0.615 ≥ 0.6 but < cross 1.0 → fails on the "higher than the other judge" clause.
  const key = [
    { item: '1', primary: 'relevant', cross: 'relevant' },
    { item: '2', primary: 'relevant', cross: 'relevant' },
    { item: '3', primary: 'irrelevant', cross: 'relevant' },
    { item: '4', primary: 'irrelevant', cross: 'irrelevant' },
    { item: '5', primary: 'irrelevant', cross: 'irrelevant' },
  ];
  const labels = [[
    { item: '1', relevance: 'relevant' }, { item: '2', relevance: 'relevant' },
    { item: '3', relevance: 'relevant' }, { item: '4', relevance: 'irrelevant' },
    { item: '5', relevance: 'irrelevant' },
  ]];
  const { code, out } = await pstubComplete.scoreViaMain(key, labels);
  assert.equal(code, 3);
  assert.match(out, /cross vs blind/);
  assert.match(out, /-> FAIL/);
});

S.test('exit 0 when the target reader passes (κ ≥ 0.6 and ≥ the cross judge)', async () => {
  // The passing set: primary κ 0.714 ≥ 0.6 and ≥ cross κ 0.333 → passes.
  const key = [
    { item: '1', primary: 'relevant', cross: 'relevant' },
    { item: '2', primary: 'relevant', cross: 'partial' },
    { item: '3', primary: 'partial', cross: 'irrelevant' },
    { item: '4', primary: 'irrelevant', cross: 'irrelevant' },
    { item: '5', primary: 'relevant', cross: 'partial' },
    { item: '6', primary: 'partial', cross: 'partial' },
    { item: '7', primary: 'irrelevant', cross: 'relevant' },
    { item: '8', primary: 'irrelevant', cross: 'irrelevant' },
  ];
  const labels = [
    [
      { item: '1', relevance: 'relevant' }, { item: '2', relevance: 'partial' },
      { item: '3', relevance: 'irrelevant' }, { item: '4', relevance: 'irrelevant' },
    ],
    [
      { item: '5', relevance: 'relevant' }, { item: '6', relevance: 'irrelevant' },
      { item: '7', relevance: 'irrelevant' }, { item: '8', relevance: 'irrelevant' },
    ],
  ];
  const { code, out } = await pstubComplete.scoreViaMain(key, labels);
  assert.equal(code, 0);
  assert.match(out, /-> PASS/);
});

S.test('usage: no mode, an unknown flag and a missing value all exit 2', async () => {
  assert.equal((await pstubComplete.runMain([])).code, 2);
  assert.equal((await pstubComplete.runMain(['--nonsense'])).code, 2);
  assert.equal((await pstubComplete.runMain(['--build', '--since'])).code, 2);
  assert.equal((await pstubComplete.runMain(['--help'])).code, 0);
});

S.test('usage: --out outside the data dir eval/ folder is refused with exit 2', async () => {
  const dir = pstubComplete.tmpDir('outside');
  const { code, err } = await pstubComplete.runMain(
    ['--build', '--since', '2026-11-01T00:00:00Z', '--out', path.join(dir, 'not-eval')],
    { dataDir: dir },
  );
  assert.equal(code, 2);
  assert.match(err, /must resolve under .*eval/);
});

S.test('usage: --score without a key.jsonl under --out exits 2', async () => {
  const dir = pstubComplete.tmpDir('nokey');
  const labels = path.join(dir, 'labels.jsonl');
  pstubComplete.writeJsonl(labels, [{ item: '1', relevance: 'relevant' }]);
  const { code, err } = await pstubComplete.runMain(
    ['--score', '--out', path.join(dir, 'eval', 'empty'), '--labels', labels],
    { dataDir: dir },
  );
  assert.equal(code, 2);
  assert.match(err, /no key\.jsonl/);
});

S.test('usage: --cross without a key.jsonl under --out exits 2 (before any brain open)', async () => {
  const dir = pstubComplete.tmpDir('nokey-cross');
  // No `brain` dep is supplied: the missing-key read must return usage before the brain is opened.
  const { code, err } = await pstubComplete.runMain(
    ['--cross', '--out', path.join(dir, 'eval', 'empty')],
    { dataDir: dir },
  );
  assert.equal(code, 2);
  assert.match(err, /no key\.jsonl/);
});

// ── small pure helpers ───────────────────────────────────────────────────────────────────────────

S.test('parseArgs collects repeated --labels and validates the mode', () => {
  const ok = S.cli.parseArgs(['--score', '--out', '/x/eval/y', '--labels', 'a.jsonl', '--labels', 'b.jsonl']);
  assert.equal(ok.error, null);
  assert.equal(ok.opts.mode, 'score');
  assert.deepEqual(ok.opts.labels, ['a.jsonl', 'b.jsonl']);
  assert.match(S.cli.parseArgs(['--build', '--bogus']).error, /unknown argument/);
});

S.test('isUnderEval accepts the eval root and its children, rejects escapes', () => {
  const dataDir = '/tmp/memda-example';
  assert.equal(S.cli.isUnderEval(path.join(dataDir, 'eval'), dataDir), true);
  assert.equal(S.cli.isUnderEval(path.join(dataDir, 'eval', 'run-1'), dataDir), true);
  assert.equal(S.cli.isUnderEval(path.join(dataDir, 'evalish'), dataDir), false);
  assert.equal(S.cli.isUnderEval(path.join(dataDir, 'other'), dataDir), false);
  assert.equal(S.cli.isUnderEval(path.join(dataDir, 'eval', '..', 'other'), dataDir), false);
});

S.test('sampleChronologicalStratified is deterministic and honours n and the seed', () => {
  const candidates = Array.from({ length: 12 }, (_, index) => ({ type: index % 2 ? 'a' : 'b' }));
  const first = S.cli.sampleChronologicalStratified(candidates, 6, 7);
  const again = S.cli.sampleChronologicalStratified(candidates, 6, 7);
  assert.deepEqual(first, again, 'same seed → same selection');
  assert.equal(first.length, 6);
  assert.deepEqual([...first].sort((x, y) => x - y), first, 'returned in chronological order');
  assert.equal(S.cli.sampleChronologicalStratified(candidates, 99, 7).length, 12, 'n above the population takes all');
});

S.test('cohenKappa returns null when every pair is in the same single class (pe = 1)', () => {
  const pairs = [['relevant', 'relevant'], ['relevant', 'relevant']];
  assert.equal(S.cli.cohenKappa(pairs, ['relevant', 'irrelevant']).kappa, null);
  assert.equal(S.cli.cohenKappa([], ['relevant']), null);
});

S.CALIB_NOW = () => Date.parse('2026-11-28T00:00:00Z');

S.test('κ math — 100% agreement → κ = 1; an all-opposite stub → κ ≤ 0', () => {
  // Pure: perfectly anti-correlated mixed pairs → po 0, pe 0.5 → κ = -1.
  assert.equal(S.cli.kappaBinary([[true, false], [false, true]]).kappa, -1);
  // Pure: perfectly agreeing mixed pairs → κ = 1.
  assert.equal(S.cli.kappaBinary([[true, true], [false, false]]).kappa, 1);
  // The CI is two numbers with lo ≤ κ ≤ hi.
  const [lo, hi] = S.cli.bootstrapKappaCi([[true, true], [false, false]], { seed: 3, resamples: 200 });
  assert.ok(Number.isFinite(lo) && Number.isFinite(hi));
  assert.ok(lo <= 1 && 1 <= hi, `CI ${lo}..${hi} must bracket κ=1`);
  assert.deepEqual(S.cli.confusionOf([[true, true], [false, true]]), { yes_yes: 1, yes_no: 0, no_yes: 1, no_no: 0 });
});

S.test('an agreeing stub cross judge yields κ = 1, a disagreeing one κ ≤ 0', async () => {
  const agree = pstubComplete.calibrationFixture();
  const agreeComplete = pstubComplete.stubComplete({
    relevance: (card, id) => (id === 'calib-note-a' ? 'relevant' : 'irrelevant'),
    need: () => 'no',
  });
  const agreed = await pstubComplete.runCalibration(
    ['--calibrate', '--labels', 'relevance_inject', '--sample-rate', '0.15', '--json'],
    pstubComplete.calibDeps(agree, agreeComplete),
  );
  assert.equal(agreed.code, 0, agreed.err);
  const agreePayload = JSON.parse(agreed.out);
  const agreeEntry = agreePayload.labels[0];
  assert.equal(agreeEntry.eligible, 2);
  assert.equal(agreeEntry.n, 2);
  assert.equal(agreeEntry.agree, 2);
  assert.equal(agreeEntry.kappa, 1);
  assert.deepEqual(agreeEntry.confusion, { yes_yes: 1, yes_no: 0, no_yes: 0, no_no: 1 });
  assert.equal(agreeEntry.cross_model, 'cross-x');
  assert.equal(agreeEntry.primary_model, 'primary-x');
  assert.ok(Array.isArray(agreeEntry.kappa_ci95) && agreeEntry.kappa_ci95.length === 2, 'CI is two numbers');
  assert.ok(agreeEntry.kappa_ci95[0] <= 1 && 1 <= agreeEntry.kappa_ci95[1], 'lo ≤ κ ≤ hi');
  // No id or prompt text leaks into the output.
  assert.ok(!agreed.out.includes('calib-note'), 'no note id in the report');
  assert.ok(!agreed.out.includes('PROMPT '), 'no prompt text in the report');

  const disagreeComplete = pstubComplete.stubComplete({
    relevance: (card, id) => (id === 'calib-note-a' ? 'irrelevant' : 'relevant'),
    need: () => 'no',
  });
  const disagreed = await pstubComplete.runCalibration(
    ['--calibrate', '--labels', 'relevance_inject', '--sample-rate', '0.15', '--json'],
    pstubComplete.calibDeps(pstubComplete.calibrationFixture(), disagreeComplete),
  );
  assert.equal(disagreed.code, 0, disagreed.err);
  assert.ok(JSON.parse(disagreed.out).labels[0].kappa <= 0, 'an all-opposite judge cannot score above 0');
});

S.test('needed_first is re-graded through the note-free need card', async () => {
  const fx = pstubComplete.calibrationFixture();
  const complete = pstubComplete.stubComplete({ relevance: () => 'irrelevant', need: (card) => (card.includes('rcpt-n1') ? 'yes' : 'no') });
  const { code, out, err: errOut } = await pstubComplete.runCalibration(
    ['--calibrate', '--labels', 'needed_first', '--sample-rate', '0.15', '--json'],
    pstubComplete.calibDeps(fx, complete),
  );
  assert.equal(code, 0, errOut);
  const entry = JSON.parse(out).labels[0];
  assert.equal(entry.eligible, 2);
  assert.equal(entry.n, 2);
  assert.equal(entry.kappa, 1, 'the stub agrees with both stored labels');
  assert.ok(complete.calls.every((args) => args.system === S.judge.NEED_RUBRIC), 'the note-free need rubric is used');
});

S.test('needed is re-graded through the cross pass’s turn label row', async () => {
  const fx = pstubComplete.calibrationFixture();
  const complete = pstubComplete.stubComplete({
    relevance: () => 'irrelevant',
    need: () => 'yes',
    pooled: (card) => (card.includes('rcpt-n1') ? 'yes' : 'no'),
  });
  const { code, out, err: errOut } = await pstubComplete.runCalibration(
    ['--calibrate', '--labels', 'needed', '--sample-rate', '0.15', '--json'],
    pstubComplete.calibDeps(fx, complete),
  );
  assert.equal(code, 0, errOut);
  const entry = JSON.parse(out).labels[0];
  assert.equal(entry.eligible, 2);
  assert.equal(entry.kappa, 1, 'the stub’s pooled need matches both stored labels');
  assert.ok(complete.calls.every((args) => args.system === S.judge.RUBRIC), 'the pooled relevance rubric is used');
});

S.test('a calibration run writes nothing to memory_judgments; bad sample rates are refused', async () => {
  const fx = pstubComplete.calibrationFixture();
  const count = () => fx.db.prepare('SELECT count(*) AS c FROM memory_judgments').get().c;
  const before = count();
  const complete = pstubComplete.stubComplete({ relevance: (card, id) => (id === 'calib-note-a' ? 'relevant' : 'irrelevant'), need: () => 'yes' });
  const ok = await pstubComplete.runCalibration(
    ['--calibrate', '--labels', 'relevance_inject,needed_first', '--sample-rate', '0.15'],
    pstubComplete.calibDeps(fx, complete),
  );
  assert.equal(ok.code, 0, ok.err);
  assert.equal(count(), before, 'memory_judgments row count is identical before and after');

  // The rate is refused outside [0.10, 0.20], before anything is opened.
  for (const rate of ['0.3', '0.05']) {
    const bad = await pstubComplete.runCalibration(['--calibrate', '--labels', 'needed', '--sample-rate', rate], { dataDir: fx.dir });
    assert.equal(bad.code, 2, `--sample-rate ${rate} must be refused`);
    assert.match(bad.err, /sample-rate/);
  }
});

S.test('sample sizing follows the floor/cap rule', () => {
  assert.equal(S.cli.sampleSizeFor(0.15, 2000, 150), 300);
  assert.equal(S.cli.sampleSizeFor(0.15, 400, 150), 150);
  assert.equal(S.cli.sampleSizeFor(0.15, 90, 150), 90, 'a population at or below the floor is taken whole');
  assert.equal(S.cli.sampleSizeFor(0.2, 1000, 150), 200);
  assert.equal(S.cli.sampleSizeFor(0.1, 0, 150), 0);
  // Validation + dedupe.
  assert.deepEqual(S.cli.normalizeCalibrationLabels(['needed,needed_first,needed']), { labels: ['needed', 'needed_first'] });
  assert.match(S.cli.normalizeCalibrationLabels(['bogus']).error, /unknown --labels value/);
});

S.test('an estimate above the spend cap exits spend_cap_exceeded with zero requests', async () => {
  const fx = pstubComplete.calibrationFixture();
  const complete = pstubComplete.stubComplete({ relevance: () => 'relevant', need: () => 'yes' });
  const { code, out, err: errOut } = await pstubComplete.runCalibration(
    ['--calibrate', '--labels', 'relevance_inject', '--sample-rate', '0.15', '--spend-cap-usd', '0', '--json'],
    pstubComplete.calibDeps(fx, complete),
  );
  assert.equal(code, 4, errOut);
  assert.equal(JSON.parse(out).error, 'spend_cap_exceeded');
  assert.equal(complete.calls.length, 0, 'the stub judge receives zero calls');
});

S.test('--dry-run prints n and the estimate and makes zero requests', async () => {
  const fx = pstubComplete.calibrationFixture();
  const complete = pstubComplete.stubComplete({ relevance: () => 'relevant', need: () => 'yes' });
  const { code, out } = await pstubComplete.runCalibration(
    ['--calibrate', '--labels', 'relevance_inject', '--sample-rate', '0.15', '--dry-run'],
    pstubComplete.calibDeps(fx, complete),
  );
  assert.equal(code, 0, out);
  assert.equal(complete.calls.length, 0, 'no provider request on a dry run');
  assert.match(out, /dry-run/);
  assert.match(out, /estimate_usd/);
});

S.test('an unset cross judge exits cross_judge_unset with zero requests', async () => {
  const fx = pstubComplete.calibrationFixture();
  const complete = pstubComplete.stubComplete({ relevance: () => 'relevant', need: () => 'yes' });
  const { code, out } = await pstubComplete.runCalibration(
    ['--calibrate', '--labels', 'relevance_inject', '--sample-rate', '0.15', '--json'],
    { ...pstubComplete.calibDeps(fx, complete), crossResolved: { model: null, skipped: 'model_unset' } },
  );
  assert.equal(code, 4);
  assert.equal(JSON.parse(out).error, 'cross_judge_unset');
  assert.equal(complete.calls.length, 0, 'no request while the cross judge is unset');
});

S.test('--calibrate is selected by --sample-rate and by --calibrate; unknown labels are usage', async () => {
  const fx = pstubComplete.calibrationFixture();
  const complete = pstubComplete.stubComplete({ relevance: () => 'relevant', need: () => 'yes' });
  // No explicit mode flag: --sample-rate selects calibrate.
  const inferred = await pstubComplete.runCalibration(
    ['--labels', 'relevance_inject', '--sample-rate', '0.15', '--dry-run'],
    pstubComplete.calibDeps(fx, complete),
  );
  assert.equal(inferred.code, 0, inferred.err);
  const explicit = await pstubComplete.runCalibration(
    ['--calibrate', '--labels', 'relevance_inject', '--sample-rate', '0.15', '--dry-run'],
    pstubComplete.calibDeps(fx, complete),
  );
  assert.equal(explicit.code, 0, explicit.err);
  const bad = await pstubComplete.runCalibration(['--calibrate', '--labels', 'nope', '--sample-rate', '0.15'], { dataDir: fx.dir });
  assert.equal(bad.code, 2);
  assert.match(bad.err, /unknown --labels value/);
});

S.test('--cross-model skips role resolution, pins the run’s cross model and writes nothing', async () => {
  const fx = pstubComplete.calibrationFixture();
  pstubComplete.registerModel(fx.db, 'judge-provider', 'judge-model');
  const count = () => fx.db.prepare('SELECT count(*) AS c FROM memory_judgments').get().c;
  const before = count();
  const complete = pstubComplete.stubComplete({ relevance: (card, id) => (id === 'calib-note-a' ? 'relevant' : 'irrelevant'), need: () => 'yes' });

  const original = S.judge.resolveCrossJudgeModel;
  let roleReads = 0;
  S.judge.resolveCrossJudgeModel = () => { roleReads += 1; throw new Error('the stored role must not be read'); };
  let result;
  try {
    result = await pstubComplete.runCalibration(
      ['--calibrate', '--labels', 'relevance_inject', '--sample-rate', '0.15', '--cross-model', 'judge-provider:judge-model', '--json'],
      // The role is UNSET in the deps seam: without the flag this run would refuse with cross_judge_unset.
      { ...pstubComplete.calibDeps(fx, complete), crossResolved: { model: null, skipped: 'model_unset' } },
    );
  } finally {
    S.judge.resolveCrossJudgeModel = original;
  }

  assert.equal(result.code, 0, result.err);
  assert.equal(roleReads, 0, '--cross-model never reads (or writes) the memory-judge-cross role');
  const payload = JSON.parse(result.out);
  assert.equal(payload.cross_model, 'judge-provider:judge-model');
  assert.equal(payload.labels[0].cross_model, 'judge-provider:judge-model');
  assert.ok(complete.calls.length > 0, 'the run really judged the sample');
  assert.ok(
    complete.calls.every((args) => args.model === 'judge-provider:judge-model'),
    'the flag rides every call as the explicit model pin',
  );
  assert.equal(count(), before, 'memory_judgments row count is identical before and after');
});

S.test('--max-per-label caps the sized n and reports both', async () => {
  const fx = pstubComplete.calibrationFixture(); // 2 eligible relevance_inject items
  const complete = pstubComplete.stubComplete({ relevance: (card, id) => (id === 'calib-note-a' ? 'relevant' : 'irrelevant'), need: () => 'yes' });
  const { code, out, err: errOut } = await pstubComplete.runCalibration(
    ['--calibrate', '--labels', 'relevance_inject', '--sample-rate', '0.15', '--min-per-label', '2', '--max-per-label', '1', '--json'],
    pstubComplete.calibDeps(fx, complete),
  );
  assert.equal(code, 0, errOut);
  const entry = JSON.parse(out).labels[0];
  assert.equal(entry.eligible, 2);
  assert.equal(entry.n_sized, 2, 'the sizing saw both eligible items');
  assert.equal(entry.n, 1, 'the per-label cap reduced the sample');
  assert.equal(entry.graded, 1);
  assert.equal(complete.calls.length, 1, 'only the capped sample was judged');

  // A malformed cap is usage, before anything is opened.
  const bad = await pstubComplete.runCalibration(['--calibrate', '--labels', 'relevance_inject', '--sample-rate', '0.15', '--max-per-label', '0'], { dataDir: fx.dir });
  assert.equal(bad.code, 2);
  assert.match(bad.err, /max-per-label/);
});

S.test('the priced estimate counts a shared-receipt call once and refuses above the cap', async () => {
  // Two relevance rows on ONE receipt: the cross pass makes ONE `buildVerdict` call for both, and the
  // estimate must count the CALL, not the two items.
  const fx = pstubComplete.pricingFixture([
    { receipt_id: 'rcpt-shared', note_id: 'price-note-a', relevance: 'relevant' },
    { receipt_id: 'rcpt-shared', note_id: 'price-note-b', relevance: 'irrelevant' },
  ]);
  const priced = { in: 4, out: 20 };
  const inputTokens = (2 * S.cli.estimateCharsPerItem('relevance_inject')) / S.cli.EST_CHARS_PER_TOKEN;
  const oneCall = S.cli.callCostUsd({ inputTokens, outputTokens: 1 * 800, priced });
  const twoCalls = S.cli.callCostUsd({ inputTokens, outputTokens: 2 * 800, priced });
  assert.equal(
    S.cli.estimateLabelUsd({ label: 'relevance_inject', items: fx.items, priced, crossMaxTokens: 800, needMaxTokens: 200 }),
    oneCall,
    'the two rows of one receipt share ONE call (per-receipt dedupe)',
  );
  assert.ok(oneCall < twoCalls, 'counting calls, not items');

  const complete = pstubComplete.stubComplete({ relevance: () => 'relevant', need: () => 'yes' });
  const { code, out, err: errOut } = await pstubComplete.runCalibration(
    ['--calibrate', '--labels', 'relevance_inject', '--sample-rate', '0.15', '--min-per-label', '2',
      '--price-in-usd-per-mtok', '4', '--price-out-usd-per-mtok', '20', '--spend-cap-usd', '0.01', '--json'],
    pstubComplete.calibDeps(fx, complete),
  );
  assert.equal(code, 4, errOut);
  const payload = JSON.parse(out);
  assert.equal(payload.error, 'spend_cap_exceeded');
  assert.equal(payload.requests, 0);
  assert.equal(payload.estimate_usd, Math.round(oneCall * 10000) / 10000, 'the printed estimate is the priced one-call estimate');
  assert.equal(complete.calls.length, 0, 'refused before any request');

  // One price alone is usage: the estimate cannot be priced with half a price pair.
  const half = await pstubComplete.runCalibration(
    ['--calibrate', '--labels', 'relevance_inject', '--sample-rate', '0.15', '--price-in-usd-per-mtok', '4'],
    { dataDir: fx.dir },
  );
  assert.equal(half.code, 2);
  assert.match(half.err, /price-/);
});

S.test('actual spend comes from response usage and the hard cap stops the run mid-way', async () => {
  const fx = pstubComplete.pricingFixture(Array.from({ length: 4 }, (_, index) => ({
    receipt_id: `rcpt-cap-${index}`, note_id: `cap-note-${index}`, relevance: 'relevant',
  })));
  // Each call reports a large usage: after the first, the NEXT worst-case call would breach the cap.
  const complete = pstubComplete.stubCompleteWithUsage({ relevance: () => 'relevant', need: () => 'yes' }, { input: 60000, output: 1000 });
  const { code, out, err: errOut } = await pstubComplete.runCalibration(
    ['--calibrate', '--labels', 'relevance_inject', '--sample-rate', '0.10', '--min-per-label', '4',
      '--price-in-usd-per-mtok', '4', '--price-out-usd-per-mtok', '20', '--spend-cap-usd', '0.2', '--json'],
    pstubComplete.calibDeps(fx, complete),
  );
  assert.equal(code, 0, errOut);
  const payload = JSON.parse(out);
  assert.equal(payload.stopped_at_cap, true, 'the hard cap stopped the run');
  assert.ok(payload.requests >= 1 && payload.requests < 4, `expected a partial run, got ${payload.requests} request(s)`);
  assert.equal(complete.calls.length, payload.requests, 'each counted request is exactly one stub call');
  const perCall = (60000 * 4 + 1000 * 20) / 1e6;
  assert.equal(payload.spend_usd, Math.round(payload.requests * perCall * 1000000) / 1000000);
  assert.equal(payload.labels[0].requests, payload.requests);
  assert.equal(payload.labels[0].n, 4, 'the whole sample is still reported');
  assert.ok(payload.labels[0].graded >= 1, 'the graded-before-stop items are reported');
});

S.test('a truncated or unparseable cross answer is dropped and counted under unparsed', async () => {
  const fx = pstubComplete.calibrationFixture(); // 2 relevance_inject receipts
  // (a) An EMPTY reply that the provider stopped on max_tokens: no re-ask, one call per receipt.
  const calls = [];
  const emptyReply = (args) => {
    calls.push(args);
    return { content: '', usage: { input: 10, output: 5 }, stopReason: 'max_tokens', model: args.model };
  };
  const { code, out, err: errOut } = await pstubComplete.runCalibration(
    ['--calibrate', '--labels', 'relevance_inject', '--sample-rate', '0.15', '--json'],
    pstubComplete.calibDeps(fx, emptyReply),
  );
  assert.equal(code, 0, errOut);
  const entry = JSON.parse(out).labels[0];
  assert.equal(entry.n, 2);
  assert.equal(entry.graded, 0, 'a truncated answer yields no cross label');
  assert.equal(entry.unparsed, 2, 'both receipts are reported unparsed');
  assert.equal(entry.requests, 2, 'an empty reply earns no re-ask');
  assert.equal(calls.length, 2, 'exactly one call per receipt, never a re-ask');

  // (b) A NON-empty unparseable reply: the judge re-asks once per receipt, and both are still unparsed.
  const garbageCalls = [];
  const garbageReply = (args) => {
    garbageCalls.push(args);
    return { content: 'not a json object', usage: { input: 10, output: 5 }, stopReason: 'end_turn', model: args.model };
  };
  const second = await pstubComplete.runCalibration(
    ['--calibrate', '--labels', 'relevance_inject', '--sample-rate', '0.15', '--json'],
    pstubComplete.calibDeps(fx, garbageReply),
  );
  assert.equal(second.code, 0, second.err);
  const secondEntry = JSON.parse(second.out).labels[0];
  assert.equal(secondEntry.graded, 0);
  assert.equal(secondEntry.unparsed, 2);
  assert.equal(secondEntry.requests, 4, 'a bad non-empty answer is re-asked once per receipt');
  assert.equal(garbageCalls.length, 4);
});

S.test('the real-run brain module passes the assert the raw adapter fails (ROLE_BRAIN_INVALID)', () => {
  const modelRoles = require('../../../llm/model-roles.js');
  // The bug: the two-read raw adapter exposes none of the brain readers, so completeForRole's
  // assertBrainModule rejects it before any request (ROLE_BRAIN_INVALID).
  const rawAdapter = { getDb: () => null, getKnowledge: () => null };
  assert.throws(
    () => modelRoles.resolveRoleModel(rawAdapter, { task: S.judge.CROSS_TASK, model: 'claude-opus-5-5' }),
    (error) => error.code === 'ROLE_BRAIN_INVALID',
    'the raw read-only adapter is the ROLE_BRAIN_INVALID the fix removes',
  );
  // The fix: a real run opens the brain MODULE read-only (`openCalibrationBrain({dryRun:false})` ->
  // `brain.initReadonlyDb`); that object passes the assert, and a bare `--cross-model` id resolves as an
  // explicit pin — no compound registry row required. `ensureTemplate()` is the pre-migrated checkpointed
  // brain the module has NOT opened, so it proves the read-only open itself: `initReadonlyDb` reuses a
  // write handle it already holds for the same path, so a just-`cloneDb`'d path would not show it.
  const brainPath = S.ensureTemplate();
  const opened = S.cli.openCalibrationBrain({ brainPath, dryRun: false });
  try {
    assert.equal(typeof opened.getModelDefault, 'function', 'the module reader set is present, not the raw handle');
    const resolved = modelRoles.resolveRoleModel(opened, { task: S.judge.CROSS_TASK, model: 'claude-opus-5-5' });
    assert.equal(resolved.source, 'explicit', 'a bare id is used as-is (no compound registry row needed)');
    assert.equal(resolved.model, 'claude-opus-5-5');
    assert.equal(resolved.providerId, null, 'a bare id names no registry provider row');
    assert.equal(opened.getDb().readonly, true, 'a real run reads the brain read-only');
  } finally {
    opened.closeDb(true);
  }
});

S.test('--checkpoint appends one counts-only line per finished request, file mode 0600', async () => {
  const fx = pstubComplete.neededFirstFixture(4);
  const file = path.join(fx.dir, 'calib.jsonl');
  const complete = pstubComplete.stubComplete(pstubComplete.needDecider(['rcpt-need-0']));
  const { code, err: errOut } = await pstubComplete.runCalibration(pstubComplete.needArgv(['--checkpoint', file]), pstubComplete.calibDeps(fx, complete));
  assert.equal(code, 0, errOut);

  const text = fs.readFileSync(file, 'utf8');
  const rows = pstubComplete.readJsonl(file);
  assert.equal(rows.length, 5, 'a header plus one line per finished item');
  assert.equal(rows[0].seed, S.cli.DEFAULT_SEED);
  assert.deepEqual(rows[0].labels, ['needed_first']);
  assert.equal(rows[0].min_per_label, 4);
  assert.equal(rows[0].cross_model, 'cross-x');
  assert.equal(rows[0].version, 1);

  const data = rows.slice(1);
  assert.deepEqual(data.map((line) => line.position).sort((a, b) => a - b), [0, 1, 2, 3]);
  for (const line of data) {
    assert.equal(line.label, 'needed_first');
    assert.equal(typeof line.primary, 'string');
    assert.equal(line.cross === null || typeof line.cross === 'string', true);
    assert.equal(line.requests, 1, 'one provider request per item');
    assert.equal(typeof line.input_tokens, 'number');
    assert.equal(typeof line.output_tokens, 'number');
    assert.equal(line.usd, 0, 'unpriced run books no usd');
  }
  // Counts only: no receipt id, note id or turn text anywhere in the file.
  assert.ok(!text.includes('rcpt-need'), 'no receipt id in the checkpoint');
  assert.ok(!text.includes('PROMPT'), 'no turn text in the checkpoint');
  assert.equal(fs.statSync(file).mode & 0o777, 0o600, 'the checkpoint is created mode 0600');
});

S.test('a killed run resumes from the checkpoint and reproduces the uninterrupted κ', async () => {
  const fx = pstubComplete.neededFirstFixture(4);

  // The uninterrupted reference run: same judge, no checkpoint.
  const whole = await pstubComplete.runCalibration(pstubComplete.needArgv(), pstubComplete.calibDeps(fx, pstubComplete.stubComplete(pstubComplete.needDecider(['rcpt-need-0']))));
  assert.equal(whole.code, 0, whole.err);
  const wholeEntry = JSON.parse(whole.out).labels[0];

  // Run 1: the 3rd request throws, so the run aborts after two finished items.
  const file = path.join(fx.dir, 'resume.jsonl');
  const inner = pstubComplete.stubComplete(pstubComplete.needDecider(['rcpt-need-0']));
  let calls = 0;
  const killed = (args) => {
    calls += 1;
    if (calls === 3) throw new Error('provider died');
    return inner(args);
  };
  const run1 = await pstubComplete.runCalibration(pstubComplete.needArgv(['--checkpoint', file]), pstubComplete.calibDeps(fx, killed));
  assert.equal(run1.code, 1, 'the aborted run exits 1');
  assert.equal(pstubComplete.readJsonl(file).length, 3, 'the header and two finished items survive the kill');

  // Run 2: resumes — the two remaining items are the only requests issued.
  const resumed = pstubComplete.stubComplete(pstubComplete.needDecider(['rcpt-need-0']));
  const run2 = await pstubComplete.runCalibration(pstubComplete.needArgv(['--checkpoint', file]), pstubComplete.calibDeps(fx, resumed));
  assert.equal(run2.code, 0, run2.err);
  assert.equal(resumed.calls.length, 2, 'only the remaining requests are issued');
  const entry = JSON.parse(run2.out).labels[0];
  assert.equal(entry.n, 4);
  assert.equal(entry.graded, 4, 'the report is rebuilt from checkpoint + new results');
  assert.equal(entry.requests, 4, 'every request is counted once across both runs');
  assert.equal(entry.kappa, wholeEntry.kappa, 'κ equals the uninterrupted run');
  assert.equal(entry.agree, wholeEntry.agree);
  assert.equal(pstubComplete.readJsonl(file).length, 5, 'no item is written twice');
});

S.test('a mismatching --checkpoint header refuses with exit 4 before any request', async () => {
  const fx = pstubComplete.neededFirstFixture(4);
  const file = path.join(fx.dir, 'stale.jsonl');
  const header = S.cli.checkpointHeader({
    seed: S.cli.DEFAULT_SEED + 1, labels: ['needed_first'], rate: 0.15, minPerLabel: 4,
    maxPerLabel: null, days: 7, sinceMs: 0, untilMs: 1, crossModel: null,
  });
  fs.writeFileSync(file, `${JSON.stringify(header)}\n`);
  const complete = pstubComplete.stubComplete(pstubComplete.needDecider(['rcpt-need-0']));
  const { code, err: errOut } = await pstubComplete.runCalibration(pstubComplete.needArgv(['--checkpoint', file]), pstubComplete.calibDeps(fx, complete));
  assert.equal(code, 4);
  assert.match(errOut, /--checkpoint header does not match/);
  assert.equal(complete.calls.length, 0, 'refused before any provider request');
});

S.test('spend resumes from the checkpoint and the hard cap counts it', async () => {
  const fx = pstubComplete.neededFirstFixture(4);
  const file = path.join(fx.dir, 'spend.jsonl');
  const priced = ['--price-in-usd-per-mtok', '4', '--price-out-usd-per-mtok', '20'];
  const perCall = (60000 * 4 + 1000 * 20) / 1e6;

  // Run 1: killed on the 3rd request; two priced calls are on disk.
  const inner = pstubComplete.stubCompleteWithUsage(pstubComplete.needDecider(['rcpt-need-0']), { input: 60000, output: 1000 });
  let calls = 0;
  const killed = (args) => { calls += 1; if (calls === 3) throw new Error('killed'); return inner(args); };
  const run1 = await pstubComplete.runCalibration(pstubComplete.needArgv(['--checkpoint', file, ...priced, '--spend-cap-usd', '5']), pstubComplete.calibDeps(fx, killed));
  assert.equal(run1.code, 1, run1.err);
  const lines = pstubComplete.readJsonl(file).slice(1);
  assert.equal(lines.length, 2);
  assert.equal(lines[0].usd, perCall, 'each priced line carries its own call cost');
  const killedSpend = lines.reduce((sum, line) => sum + line.usd, 0);

  // Run 2: cap exactly the resumed spend — the seeded spend already breaches it, so no new request.
  const resumed = pstubComplete.stubCompleteWithUsage(pstubComplete.needDecider(['rcpt-need-0']), { input: 60000, output: 1000 });
  const run2 = await pstubComplete.runCalibration(pstubComplete.needArgv(['--checkpoint', file, ...priced, '--spend-cap-usd', String(killedSpend)]), pstubComplete.calibDeps(fx, resumed));
  assert.equal(run2.code, 0, run2.err);
  const payload = JSON.parse(run2.out);
  assert.equal(payload.stopped_at_cap, true, 'the resumed spend counts against the hard cap');
  assert.equal(payload.requests, 2, 'the two checkpointed requests are counted');
  assert.equal(payload.spend_usd, killedSpend, 'spend resumes from the checkpoint lines');
  assert.equal(payload.labels[0].requests, 2);
  assert.equal(payload.labels[0].graded, 2);
  assert.equal(resumed.calls.length, 0, 'no new request once the resumed spend breaches the cap');
});

S.test('a compound --cross-model id rides every call unchanged', async () => {
  const fx = pstubComplete.calibrationFixture();
  pstubComplete.registerModel(fx.db, 'provider-x', 'model-y');
  const complete = pstubComplete.stubComplete({ relevance: () => 'relevant', need: () => 'no' });
  const { code, err: errOut } = await pstubComplete.runCalibration(
    ['--calibrate', '--labels', 'relevance_inject', '--sample-rate', '0.15', '--cross-model', 'provider-x:model-y', '--json'],
    pstubComplete.calibDeps(fx, complete),
  );
  assert.equal(code, 0, errOut);
  assert.ok(complete.calls.length > 0, 'the run judged the sample');
  assert.ok(
    complete.calls.every((args) => args.model === 'provider-x:model-y'),
    'the compound `<provider>:<model>` id is passed through as the explicit pin',
  );
});

S.test('--probe issues exactly one cross request and reports the resolved model', async () => {
  const fx = pstubComplete.neededFirstFixture(4);
  const complete = pstubComplete.stubCompleteWithUsage(pstubComplete.needDecider(['rcpt-need-0']), { input: 12, output: 8 });
  const { code, out, err: errOut } = await pstubComplete.runCalibration(pstubComplete.needArgv(['--probe']), pstubComplete.calibDeps(fx, complete));
  assert.equal(code, 0, errOut);
  const payload = JSON.parse(out);
  assert.equal(payload.probe, true);
  assert.equal(payload.model, 'cross-x');
  assert.equal(payload.label, 'needed_first');
  assert.equal(payload.requests, 1);
  assert.equal(payload.cross_label, 'yes');
  assert.equal(payload.input_tokens, 12);
  assert.equal(payload.output_tokens, 8);
  assert.equal(payload.stop_reason, 'end_turn');
  assert.equal(complete.calls.length, 1, 'exactly one provider request');
});