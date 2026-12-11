'use strict';

// Point MEMDA_LEGACY_BRAND_FILE at the made-up test brand BEFORE any product module loads (the legacy
// brand is private data read at run time; a test must never spell the product's former one).
require('./helpers/legacy-brand-fixture');

// NAMES THAT COLLIDE: the plan-time clash classes and the apply-time `.jsonl.bak` twin rule.
//
// The sibling file `migrate-sessions-consolidate-paths.test.js` pins the move, the stored paths and the
// verifier; this file pins the two rules that decide what happens when MORE THAN ONE source file can
// answer for one destination/session name -- both on the shared fixture in
// `fixtures/sessions-consolidate-helpers.js`.
//
// The clash classes (section (5) of the module's own reading): two source files that would land on the
// same destination name are classified --
//   * byte-identical (one kept, counted);
//   * line-prefix (the longer carried, the shorter copied to
//     `<target>/legacy-archive/sessions-clash/<source dir tag>/<rel>`, never deleted, counted);
//   * divergent (two different histories under one name: the run MERGES -- the longest copy is carried,
//     every other is archived byte for byte like a prefix-class copy, and the list of relative paths is
//     written to a 0600 file in the run's private staging root; counts and directory names only, never a
//     file name, on the summary line).
// The measurement line is printed with all zeros on a clash-free run.
//
// The `.jsonl.bak` twin rule (R5-1) mirrors the product's own boot opener: when a session's only
// surviving file is a content `*.jsonl.bak` twin and no plain log exists, the migrator restores the
// plain log the first boot would open, as a copy (the twin is kept). Two content twins for one session
// are ambiguous and nothing is restored.
//
// Every name is DERIVED from brand.js (LEGACY/CURRENT, renameSpelling) and every id is INVENTED: no
// brand literal, home path or real session id appears here. Safety: the fixtures are SYNTHETIC, under
// fs.mkdtempSync(os.tmpdir()) and asserted to be there before the first write; no real data home
// (~/.memda, ~/.memda, ~/.local/state/ctm-memda, ~/.cache/ctm-memda*), no ~/.claude, no ~/.codex, no
// service, no port and no network is touched.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { runMigrate, formatMigrate } = require('../lib/migrate');
const { readManifest, MIGRATE_DIR_NAME } = require('../lib/migrate/files-manifest');
const {
  formatSessionsConsolidated, clashRefusalLine, fileRelation, CLASH_LIST_NAME, CLASH_ARCHIVE_DIR,
  restoreSessionBakTwins, sessionIdCandidates, stripSessionIdPrefix, resolvePlainSessionId,
  TRANSCRIPT_BAK_SUFFIX, SESSIONS_DIR_NAME, LIVE_DATA_DIR_NAME,
} = require('../lib/migrate/sessions-consolidate');
// The PRODUCT rule this module mirrors (`packages/shared/session-id.js`): the two helpers below are a
// re-implementation (packages/installer/lib requires no product module), and this import is what proves the
// re-implementation still agrees with the real one.
const productSessionId = require('@memda/shared/session-id');
const { LEGACY } = require('../lib/brand');
const {
  fixture, applyOptions, targetRoot, targetSessionsDir, write, transcriptLine, readColumn,
  bakCounts, lineOf, archiveOf, resolvedId, probeOrder, currentTaggedLine, U, PREFIX, HOME_DIR_NAME,
} = require('./fixtures/sessions-consolidate-helpers');

// ── (5) the clash classes ─────────────────────────────────────────────────────────────────────────
//
// Three source files with ONE destination name (`<target home>/sessions/<rel>`), compared at plan time.
// The fixture seeds the extra copies; `fileRelation` is the module's own comparison (pinned in its own
// test below), so a change in the rule shows up here as a class change.

test('an identical clash keeps one copy and never archives anything', async (t) => {
  const name = `${PREFIX}${U[12]}.jsonl`;
  const f = fixture(t, {
    seeds: ({ sessionsDir, liveSessions }) => {
      // The same bytes under two directories: `<home>/sessions` (kept: it is the first source in order)
      // and `<live-data>/sessions` (dropped).
      write(path.join(sessionsDir, name), lineOf(`${PREFIX}${U[12]}`));
      write(path.join(liveSessions, name), lineOf(`${PREFIX}${U[12]}`));
      // ONE row for the name: two rows would be two paths that become one, and `transcript_files` keys
      // its rows by the path.
      return [path.join(liveSessions, name)];
    },
  });
  const result = await runMigrate(applyOptions(f));
  assert.equal(result.exitCode, 0, result.refusals.join('\n'));
  assert.equal(result.verify.ok, true, JSON.stringify(result.refusals));

  // One name classified identical; the moved twin is not counted as moved (nothing was written from it).
  assert.equal(result.files.sessions.identical, 1);
  assert.equal(result.files.sessions.prefix, 0);
  assert.equal(result.files.sessions.divergent, 0);
  assert.equal(result.files.sessions.archived, 0, 'an identical twin is dropped, never archived');
  assert.equal(result.files.sessions.moved, 8, 'the dropped twin is not carried');
  assert.equal(result.files.sessions.fromLiveData, 4);
  // The one seeded row names the DROPPED twin, and no row names the carried one: not a collision --
  // rule 3, the ordinary rewrite carries it. Counted ONCE, in `transcript_files`, whose `jsonl_path`
  // is BY ITSELF the table's primary key; `core.db agent_sessions` keys by `agent_session_id`, so its
  // path cell is rewritten without any fold accounting (verify.js `isSoleUniqueKey`).
  assert.deepEqual(result.sessionsIndexRows, { folded: 0, rewrittenShorter: 1, refused: 0, redir: 0 });
  assert.deepEqual(formatSessionsConsolidated(result), [
    '  sessions clashes: identical=1 prefix=0 divergent=0',
    '  sessions index rows: folded=0 rewritten_shorter=1 refused=0',
    '  sessions bak restored=1 ambiguous=0',
    '  sessions consolidated: moved=8 from live-data/sessions=4 data/sessions=4',
  ]);

  // Kept once, at the name, with the transform applied; nothing beside the archive; the source files
  // are still where they were.
  const landed = path.join(targetSessionsDir(f), name);
  assert.equal(JSON.parse(fs.readFileSync(landed, 'utf8').split('\n')[0]).sessionId, `${PREFIX}${U[12]}`);
  assert.equal(fs.existsSync(path.join(targetSessionsDir(f), name)), true);
  assert.equal(fs.existsSync(path.join(targetRoot(f), 'legacy-archive', CLASH_ARCHIVE_DIR)), false, 'no archive for an identical twin');
  assert.equal(fs.existsSync(path.join(f.sessionsDir, name)), true, 'the source copy is still there');
  assert.equal(fs.existsSync(path.join(f.liveSessions, name)), true, 'the source twin is still there');

  // The seeded cell (it names the live-data twin) resolves to the ONE carried file, and the guard
  // checked it rather than counting it as skipped: the plan carries the twin that holds the bytes.
  const core = path.join(targetRoot(f), HOME_DIR_NAME, 'core.db');
  const cell = readColumn(core, 'agent_sessions', 'jsonl_path').find((value) => path.basename(value) === name);
  assert.equal(cell, landed, 'the cell names the carried copy');
  assert.equal(result.filesVerify.carriedPaths.missing, 0);
  assert.equal(result.filesVerify.carriedPaths.checked, 17, 'both extra cells were checked, not skipped');
});

for (const longerIn of ['live-data', 'top']) {
  test(`a line-prefix clash carries the longer copy and archives the shorter (longer in ${longerIn})`, async (t) => {
    const name = `${PREFIX}${U[13]}.jsonl`;
    const long = `${lineOf(`${PREFIX}${U[13]}`)}${lineOf(`${PREFIX}${U[13]}`)}`;
    const short = lineOf(`${PREFIX}${U[13]}`); // one whole line: a line-prefix of the longer copy
    const f = fixture(t, {
      seeds: ({ sessionsDir, liveSessions, write: w }) => {
        // The SHORTER copy (the stub) and the LONGER copy, one on each side.
        w(path.join(longerIn === 'top' ? sessionsDir : liveSessions, name), long);
        w(path.join(longerIn === 'top' ? liveSessions : sessionsDir, name), short);
        // The DB cell names the SHORTER copy: after the run it must resolve to the carried LONGER file.
        return [path.join(longerIn === 'top' ? liveSessions : sessionsDir, name)];
      },
    });
    const result = await runMigrate(applyOptions(f));
    assert.equal(result.exitCode, 0, result.refusals.join('\n'));
    assert.equal(result.verify.ok, true, JSON.stringify(result.refusals));

    const shorterTag = longerIn === 'top' ? 'live-data-sessions' : 'sessions';
    const longerDir = path.join(longerIn === 'top' ? f.sessionsDir : f.liveSessions, name);
    const shorterDir = path.join(longerIn === 'top' ? f.liveSessions : f.sessionsDir, name);
    assert.equal(result.files.sessions.prefix, 1);
    assert.equal(result.files.sessions.identical, 0);
    assert.equal(result.files.sessions.divergent, 0);
    // the copy that lands under legacy-archive/sessions-clash/ is counted where it is archived
    // (the sync run's receipt reports `sessions.archived` straight off this summary).
    assert.equal(result.files.sessions.archived, 1, 'the shorter copy is counted as archived');
    assert.equal(result.files.sessions.moved, longerIn === 'top' ? 8 : 9, 'only the kept copy counts as moved');

    // The longer is carried under the name -- its BYTES, so the transform's own fields move with it.
    const landed = path.join(targetSessionsDir(f), name);
    assert.ok(fs.existsSync(landed), 'the longer copy is carried under the name');
    assert.equal(fs.readFileSync(landed, 'utf8').split('\n').length - 1, 2, 'the longer copy has both lines');
    // The shorter is archived, byte-identical, tagged with the directory it came from -- never deleted.
    const archived = archiveOf(f, shorterTag, name);
    assert.ok(fs.existsSync(archived), `the shorter copy is at the archive: ${archived}`);
    assert.equal(fs.readFileSync(archived, 'utf8'), short, 'the archive holds the shorter copy byte for byte');
    assert.equal(fs.existsSync(shorterDir), true, 'the source copy is never deleted');
    assert.equal(fs.readFileSync(longerDir, 'utf8'), long, 'the source is only read');

    // The cell resolves to the carried longer file, and the guard does not refuse it.
    const core = path.join(targetRoot(f), HOME_DIR_NAME, 'core.db');
    const cell = readColumn(core, 'agent_sessions', 'jsonl_path').find((value) => path.basename(value) === name);
    assert.equal(cell, landed, 'the cell names the carried longer copy');
    assert.equal(result.filesVerify.carriedPaths.missing, 0);
  });
}

test('a divergent clash MERGES: the longest copy is carried, the other archived byte for byte, and nothing refuses', async (t) => {
  const name = `${PREFIX}${U[12]}.jsonl`;
  const carriedBody = lineOf(`${PREFIX}${U[12]}`);
  const loserBody = lineOf(U[12]); // different bytes: two histories under one name
  const f = fixture(t, {
    seeds: ({ sessionsDir, liveSessions }) => [
      write(path.join(sessionsDir, name), carriedBody), // longer: the claimant carried under the name
      write(path.join(liveSessions, name), loserBody),  // shorter: archived byte for byte
    ],
  });
  // `--staging-dir` is a directory the run may stage in and never removes, so the list the operator is
  // pointed at is still there when the run is over. The DRY RUN comes first, on the untouched home, so
  // its "writes nothing" claim is about this home and not about the apply below.
  const staging = fs.mkdirSync(path.join(f.base, 'run-staging'), { recursive: true });
  const stagingMode = fs.statSync(staging).mode & 0o777;
  const dryStaging = fs.mkdirSync(path.join(f.base, 'dry-staging'), { recursive: true });
  const dry = await runMigrate(applyOptions(f, { extra: { dryRun: true, stagingDir: dryStaging } }));
  assert.equal(dry.exitCode, 0, `a divergent clash does not refuse on a dry run either: ${dry.refusals.join('\n')}`);
  assert.deepEqual(formatSessionsConsolidated(dry).slice(0, 2), [
    '  sessions clashes: identical=0 prefix=0 divergent=1',
    '  sessions index rows: folded=0 rewritten_shorter=0 refused=0',
  ], 'the dry run reports the same measurement as the apply');
  assert.equal(fs.readFileSync(path.join(dryStaging, CLASH_LIST_NAME), 'utf8'), `${name}\n`, 'the dry run lists the clashing path');
  assert.equal(fs.existsSync(path.join(f.sessionsDir, name)), true, 'the dry run deleted nothing');
  assert.equal(fs.existsSync(path.join(f.liveSessions, name)), true, 'the dry run deleted nothing');
  assert.equal(fs.existsSync(path.join(targetRoot(f), HOME_DIR_NAME, 'core.db')), false, 'the dry run wrote no database');

  const result = await runMigrate(applyOptions(f, { extra: { stagingDir: staging } }));
  assert.equal(result.exitCode, 0, `a divergent clash no longer refuses: ${result.refusals.join('\n')}`);
  assert.equal(result.verify.ok, true, JSON.stringify(result.refusals));

  // The divergence is still MEASURED and listed: one name, its two source directories, counts only.
  assert.equal(result.files.sessions.divergent, 1);
  assert.equal(result.files.sessions.archived, 1, 'the losing copy is counted where archiveLoser ran');
  assert.deepEqual(result.files.sessions.divergentPaths, [name]);
  assert.deepEqual(result.files.sessions.divergentByDir, [`${LIVE_DATA_DIR_NAME}/${SESSIONS_DIR_NAME}`, SESSIONS_DIR_NAME]);
  const listPath = path.join(staging, CLASH_LIST_NAME);
  assert.equal(result.files.sessions.listPath, listPath, 'the list path rides the summary');
  assert.equal(fs.existsSync(listPath), true, `the operator's list is written: ${listPath}`);
  assert.equal(fs.statSync(listPath).mode & 0o777, 0o600, 'the list is owner-only');
  assert.equal(fs.statSync(staging).mode & 0o777, stagingMode, "the operator's --staging-dir is never chmodded");
  assert.equal(fs.readFileSync(listPath, 'utf8'), `${name}\n`, 'exactly the clashing relative path');

  // The longest claimant is carried under the name; the other is archived byte for byte, never deleted.
  const landed = path.join(targetSessionsDir(f), name);
  const archived = archiveOf(f, `${LIVE_DATA_DIR_NAME}-${SESSIONS_DIR_NAME}`, name);
  assert.equal(fs.existsSync(landed), true, 'the longest copy is carried under the name');
  assert.equal(fs.readFileSync(archived, 'utf8'), loserBody, 'the other copy is archived byte for byte');
  assert.equal(fs.existsSync(path.join(f.liveSessions, name)), true, 'the source copy is never deleted');
  assert.equal(fs.existsSync(path.join(f.sessionsDir, name)), true, 'the source is only read');

  // BOTH histories keep their INDEX ROW: the carried row names the consolidated file, the loser's row is
  // MOVED onto the archived file's path (`redir`), so the two never collide on the path primary key.
  const tm = path.join(targetRoot(f), HOME_DIR_NAME, 'task-manager.db');
  const paths = readColumn(tm, 'transcript_files', 'jsonl_path');
  for (const value of paths) assert.equal(fs.existsSync(value), true, `the row names a file that exists: ${value}`);
  assert.deepEqual(paths.filter((value) => path.basename(value) === name).sort(), [archived, landed].sort(),
    'one row per history: the carried file and the archived one, neither deleted');
  assert.deepEqual(result.sessionsIndexRows, { folded: 0, rewrittenShorter: 0, refused: 0, redir: 1 });

  // The summary: the divergent name still rides the clash line, the move rides the index line, and NO
  // summary line ever prints a file name.
  const printed = formatSessionsConsolidated(result);
  assert.equal(printed[0], '  sessions clashes: identical=0 prefix=0 divergent=1');
  assert.equal(printed[1], '  sessions index rows: folded=0 rewritten_shorter=0 refused=0');
  assert.equal(formatMigrate(result).includes(name), false, 'no file name in the summary');
});

// The refusal line is no longer produced by a divergent plan. It stays exported for the
// operator report; its own shape is pinned here so a caller that formats it still gets the old text.
test('clashRefusalLine still formats the operator line, even though no plan raises it', () => {
  const line = clashRefusalLine(2, [`${LIVE_DATA_DIR_NAME}/${SESSIONS_DIR_NAME}`, SESSIONS_DIR_NAME], '/tmp/list');
  assert.match(line, /^sessions consolidation refused: 2 divergent names under sessions\/ would be written from more than one source directory \(live-data\/sessions, sessions\); the list of relative paths is at \/tmp\/list$/);
});

test('one of each class at once: identical=1 prefix=1 divergent=1, all three resolved, nothing refused', async (t) => {
  const same = `${PREFIX}${U[12]}.jsonl`;      // identical pair
  const stubbed = `${PREFIX}${U[13]}.jsonl`;   // prefix pair
  const split = `${U[12]}.jsonl`;              // divergent pair
  const f = fixture(t, {
    seeds: ({ sessionsDir, liveSessions, write: w }) => {
      w(path.join(sessionsDir, same), lineOf(`${PREFIX}${U[12]}`));
      w(path.join(liveSessions, same), lineOf(`${PREFIX}${U[12]}`));
      w(path.join(sessionsDir, stubbed), lineOf(`${PREFIX}${U[13]}`));
      w(path.join(liveSessions, stubbed), `${lineOf(`${PREFIX}${U[13]}`)}${lineOf(`${PREFIX}${U[13]}`)}`);
      w(path.join(sessionsDir, split), lineOf(split));
      w(path.join(liveSessions, split), lineOf('other-history'));
      return [];
    },
  });
  const staging = fs.mkdirSync(path.join(f.base, 'run-staging'), { recursive: true });
  const result = await runMigrate(applyOptions(f, { extra: { stagingDir: staging } }));
  assert.equal(result.exitCode, 0, `every class is resolved, nothing refuses: ${result.refusals.join('\n')}`);
  assert.deepEqual(result.refusals, []);
  assert.deepEqual(
    { identical: result.files.sessions.identical, prefix: result.files.sessions.prefix, divergent: result.files.sessions.divergent },
    { identical: 1, prefix: 1, divergent: 1 },
  );
  // Two copies are archived: the prefix stub and the divergent loser (the identical twin is dropped).
  assert.equal(result.files.sessions.archived, 2, 'the two losers are counted as archived');
  assert.deepEqual(formatSessionsConsolidated(result), [
    '  sessions clashes: identical=1 prefix=1 divergent=1',
    // No DB rows name the clashing names in this fixture, so the engine folded, rewrote and redirected
    // nothing: the counts are all zero.
    '  sessions index rows: folded=0 rewritten_shorter=0 refused=0',
    // The run applied, so the twin restore ran on the carried tree.
    '  sessions bak restored=1 ambiguous=0',
    // The prefix pair's LONGER copy is the one under `live-data/sessions`, and the longest copy of every
    // name is the one carried -- so the move counts it (8 base + 1 kept longer copy). The identical and
    // divergent keepers both live under `<home>/sessions`, already counted where they sit.
    '  sessions consolidated: moved=9 from live-data/sessions=5 data/sessions=4',
  ]);
  // Only the DIVERGENT name is listed, and only it needs the operator; the other two classes resolved
  // on their own (one copy kept, one copy archived).
  assert.deepEqual(result.files.sessions.divergentPaths, [split]);
  assert.equal(fs.readFileSync(path.join(staging, CLASH_LIST_NAME), 'utf8'), `${split}\n`, 'only the divergent name is listed');
  // Each class left its loser where the rule says: nothing beside the identical pair, the prefix stub and
  // the divergent loser both under the archive tree, byte for byte.
  assert.equal(fs.readFileSync(archiveOf(f, 'live-data-sessions', split), 'utf8'), lineOf('other-history'), 'the divergent loser is archived');
  assert.equal(fs.readFileSync(archiveOf(f, 'sessions', stubbed), 'utf8'), lineOf(`${PREFIX}${U[13]}`), 'the prefix stub is archived');
  assert.equal(fs.existsSync(path.join(targetRoot(f), SESSIONS_DIR_NAME, same)), true, 'the identical pair keeps its one copy');
});

test('a three-way name that is prefix-chained carries the longest and archives both shorter copies', async (t) => {
  const name = `${U[12]}.jsonl`;
  const one = lineOf(U[12]);
  const two = `${one}${lineOf(U[12])}`;
  const f = fixture(t, {
    seeds: ({ sessionsDir, liveSessions, dataSessions, write: w }) => {
      w(path.join(sessionsDir, name), one);            // the shortest
      w(path.join(liveSessions, name), two);           // the longest: carried
      w(path.join(dataSessions, name), one);           // the same length as `sessions`, still a prefix
      return [];
    },
  });
  const result = await runMigrate(applyOptions(f));
  assert.equal(result.exitCode, 0, result.refusals.join('\n'));
  assert.equal(result.files.sessions.prefix, 1, 'one NAME, classified by its worst relation');
  assert.equal(result.files.sessions.identical, 0);
  assert.equal(result.files.sessions.divergent, 0);
  assert.equal(result.files.sessions.archived, 2, 'both shorter copies are counted as archived');

  const landed = path.join(targetSessionsDir(f), name);
  // The carried copy is the family's TRANSFORM class, so its records are re-tagged on the way: what
  // matters is that the LONGER history arrived -- both lines, under the name (the archive copies below
  // are plain copies, so those are compared byte for byte).
  const carried = fs.readFileSync(landed, 'utf8').split('\n').filter(Boolean);
  assert.equal(carried.length, 2, 'the longest copy is carried under the name');
  assert.equal(JSON.parse(carried[0]).sessionId, U[12]);
  assert.equal(fs.readFileSync(archiveOf(f, 'sessions', name), 'utf8'), one, 'the top copy is archived');
  assert.equal(fs.readFileSync(archiveOf(f, 'data-sessions', name), 'utf8'), one, 'the data copy is archived');
  assert.equal(fs.existsSync(archiveOf(f, 'live-data-sessions', name)), false, 'the carried copy is not archived');
  // Every source copy is still there (the archive is a COPY, never a move out of the source).
  for (const dir of [f.sessionsDir, f.liveSessions, f.dataSessions]) assert.equal(fs.existsSync(path.join(dir, name)), true);
});

test('the clash line is printed with all zeros on a clash-free run', async (t) => {
  const f = fixture(t);
  const result = await runMigrate(applyOptions(f, { extra: { dryRun: true } }));
  assert.equal(result.exitCode, 0, result.refusals.join('\n'));
  assert.deepEqual(result.files.sessions, {
    moved: 8, fromLiveData: 4, fromData: 4, identical: 0, prefix: 0, divergent: 0, archived: 0, divergentPaths: [], divergentByDir: [], refusals: [],
  });
  const printed = formatSessionsConsolidated(result);
  assert.equal(printed[0], '  sessions clashes: identical=0 prefix=0 divergent=0');
  assert.match(formatMigrate(result), /^ {2}sessions clashes: identical=0 prefix=0 divergent=0$/m);
  // R5-1: a DRY RUN never reaches the apply step, so the twin-restore counts are printed as zeros --
  // "nothing restored" is visible on the plan report, the same way the clash counts are.
  assert.equal(printed[2], '  sessions bak restored=0 ambiguous=0');
  assert.match(formatMigrate(result), /^ {2}sessions bak restored=0 ambiguous=0$/m);
  // The same measurement reaches `--json` (the counts ride the result object).
  assert.deepEqual(result.files.sessions.divergentPaths, []);
});

test('fileRelation: identical, line-prefix (both ways, boundary included) and divergent', (t) => {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'migrate-clash-relation-')));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  assert.ok(base.startsWith(fs.realpathSync(os.tmpdir())), `fixture root escaped os.tmpdir(): ${base}`);
  const one = 'line-one\n';
  const two = `${one}line-two\n`;
  const cases = [
    ['same', write(path.join(base, 'same'), two), write(path.join(base, 'same.twin'), two), 'identical'],
    ['empty', write(path.join(base, 'empty'), ''), write(path.join(base, 'empty.long'), two), 'prefix'],
    ['whole-line', write(path.join(base, 'whole'), one), write(path.join(base, 'whole.long'), two), 'prefix'],
    ['mid-line', write(path.join(base, 'mid'), one.slice(0, 4)), write(path.join(base, 'mid.long'), two), 'other'],
    ['split-line', write(path.join(base, 'split'), `${one}line`), write(path.join(base, 'split.long'), `${one}line-two\n`), 'other'],
    ['different-same-length', write(path.join(base, 'len'), 'aaaa\n'), write(path.join(base, 'len.twin'), 'bbbb\n'), 'other'],
  ];
  for (const [label, a, b, expected] of cases) {
    const stat = (file) => ({ src: file, size: fs.statSync(file).size });
    assert.equal(fileRelation(stat(a), stat(b)), expected, `${label} (shorter first)`);
    assert.equal(fileRelation(stat(b), stat(a)), expected === 'identical' ? 'identical' : 'other', `${label} (longer first is not a prefix)`);
  }
});

// ── R5-1: the `.jsonl.bak` twin restore ───────────────────────────────────────────────────────────
//
// The product rule this mirrors is `packages/ctm/lib/memda-transcript.js:179-245` (`sessionTranscriptBakCandidates`,
// `contentBakTwinsForSession`, `restoreBakTwinForSession`) reached from the boot opener `:278-283`, on the
// spelling list of `packages/shared/session-id.js:127-131` (`sessionIdCandidates`) and the id the resolver opens the
// session under (`:147-166` `resolveSessionAgentId`). The migrator applies it at APPLY time, on the
// consolidated sessions tree, so the first boot finds a plain log already there instead of writing one.

test('R5-1: the module\'s id helpers are the product\'s own (monotonic mirror of packages/shared/session-id.js)', () => {
  // Every spelling the product resolves, asked of both implementations: they must agree exactly, or this
  // step would probe a twin the boot never probes.
  const ids = [`${LEGACY.identityPrefix}${U[0]}`, U[0], `${PREFIX}${PREFIX}${U[1]}`, 'memda-not-a-uuid', ''];
  for (const id of ids) {
    assert.deepEqual(sessionIdCandidates(id), productSessionId.sessionIdCandidates(id), `candidates of ${JSON.stringify(id)}`);
    assert.equal(stripSessionIdPrefix(id), productSessionId.stripSessionIdPrefix(id), `strip of ${JSON.stringify(id)}`);
  }
  // `resolvePlainSessionId` is `resolveSessionAgentId`: the first PROBED spelling wins, and with no plain
  // log the CURRENT prefix is minted -- the probe asks the same question, of the same spellings, in the
  // resolver's own order (the carried legacy prefix first).
  const seen = [];
  const resolved = resolvePlainSessionId(U[2], { exists: (id) => { seen.push(id); return false; } });
  assert.equal(resolved, resolvedId(U[2]), 'a bare id resolves to the minted (current-prefixed) spelling');
  assert.equal(resolved, productSessionId.resolveSessionAgentId(U[2], { exists: () => false }));
  assert.deepEqual(seen, probeOrder().map((prefix) => `${prefix}${U[2]}`), 'the probed ids are the resolver\'s own order');
  const present = resolvePlainSessionId(`${LEGACY.identityPrefix}${U[3]}`, { exists: (id) => id === `${LEGACY.identityPrefix}${U[3]}` });
  assert.equal(present, `${LEGACY.identityPrefix}${U[3]}`, 'a present plain log keeps the id it was given');
});

test('R5-1: a twin with content and no plain log is restored at apply, and the twin is kept', async (t) => {
  // The fixture's own `<U[8]>.jsonl.bak` (content, no plain log) is the seed: the hub shape the rule
  // exists for -- the twin carries the history, the id the boot opens is the PREFIXED spelling.
  const f = fixture(t);
  const result = await runMigrate(applyOptions(f));
  assert.equal(result.exitCode, 0, result.refusals.join('\n'));
  assert.equal(result.verify.ok, true, JSON.stringify(result.refusals));

  const twin = path.join(targetSessionsDir(f), `${U[8]}${TRANSCRIPT_BAK_SUFFIX}`);
  const main = path.join(targetSessionsDir(f), `${resolvedId(U[8])}.jsonl`);
  assert.equal(fs.existsSync(twin), true, 'the twin itself is carried');
  assert.equal(fs.existsSync(main), true, 'the plain log the boot opens is restored');
  // A COPY, byte for byte, and the twin is still there (the operation stays reversible).
  assert.deepEqual(fs.readFileSync(main), fs.readFileSync(twin), 'the restored log is the twin byte for byte');
  assert.deepEqual(fs.readFileSync(main), fs.readFileSync(f.files.liveBak), 'and the source twin is only read');

  // The counts, on the result and in the summary (counts only: no file name reaches the line).
  assert.deepEqual(bakCounts(result), { restored: 1, ambiguous: 0 });
  assert.equal(formatSessionsConsolidated(result).includes('  sessions bak restored=1 ambiguous=0'), true);
  assert.match(formatMigrate(result), /^ {2}sessions bak restored=1 ambiguous=0$/m);

  // RECORDED, so verify-files hashes the restored file instead of meeting an unrecorded one (its entry
  // count is read back after the restore).
  const manifest = readManifest(targetRoot(f));
  const entry = manifest.entries.find((item) => item.rel === path.posix.join(SESSIONS_DIR_NAME, `${resolvedId(U[8])}.jsonl`));
  assert.ok(entry, 'the restored file is on the manifest');
  assert.equal(entry.action, 'copy', 'it is a byte copy, not a re-derivable transform');
  assert.equal(entry.bytes, fs.statSync(main).size);
  assert.equal(result.filesVerify.ok, true, JSON.stringify(result.filesVerify));
  assert.equal(result.filesVerify.mismatches, 0);
});

test('R5-1: a present plain log is never touched, and nothing is restored beside it', async (t) => {
  // The plain log the boot opens, ALREADY there (under the carried LEGACY spelling, which the resolver
  // probes FIRST), beside the fixture's `<U[8]>.jsonl.bak` twin.
  const seeded = currentTaggedLine(`${PREFIX}${U[8]}`);
  const f = fixture(t, {
    seeds: ({ liveSessions, write: w }) => [w(path.join(liveSessions, `${PREFIX}${U[8]}.jsonl`), seeded)],
  });
  const result = await runMigrate(applyOptions(f));
  assert.equal(result.exitCode, 0, result.refusals.join('\n'));

  const main = path.join(targetSessionsDir(f), `${PREFIX}${U[8]}.jsonl`);
  assert.deepEqual(bakCounts(result), { restored: 0, ambiguous: 0 }, 'a present plain log is not a twin restore');
  assert.equal(formatMigrate(result).includes('sessions bak restored=0 ambiguous=0'), true);
  // The carried plain log holds the CARRIED bytes (the transform is the identity for a line already
  // tagged with the current brand's spellings), and the twin beside it was not copied over it.
  assert.equal(fs.readFileSync(main, 'utf8'), seeded, 'the present log is untouched');
  assert.equal(fs.existsSync(path.join(targetSessionsDir(f), `${U[8]}${TRANSCRIPT_BAK_SUFFIX}`)), true);
});

test('R5-1: two content twins for one session are counted ambiguous and restore nothing', async (t) => {
  const f = fixture(t, {
    seeds: ({ liveSessions, write: w }) => [
      // The second spelling of the SAME session: `<PREFIX><U[8]>.jsonl.bak` beside the fixture's own
      // `<U[8]>.jsonl.bak`. Two counting twins is exactly what the boot refuses.
      w(path.join(liveSessions, `${PREFIX}${U[8]}${TRANSCRIPT_BAK_SUFFIX}`), transcriptLine(`${PREFIX}${U[8]}`)),
    ],
  });
  const result = await runMigrate(applyOptions(f));
  assert.equal(result.exitCode, 0, result.refusals.join('\n'));

  assert.deepEqual(bakCounts(result), { restored: 0, ambiguous: 1 }, 'one session, refused');
  assert.match(formatMigrate(result), /^ {2}sessions bak restored=0 ambiguous=1$/m);
  // NEITHER plain spelling was written: the migrator does not guess which twin is the history.
  for (const spelling of [...probeOrder().map((prefix) => `${prefix}${U[8]}`), U[8]]) {
    assert.equal(fs.existsSync(path.join(targetSessionsDir(f), `${spelling}.jsonl`)), false, `${spelling}.jsonl must not exist`);
  }
  // Both twins are carried (they are copies in the plan), and the source is untouched.
  assert.equal(fs.existsSync(path.join(targetSessionsDir(f), `${U[8]}${TRANSCRIPT_BAK_SUFFIX}`)), true);
  assert.equal(fs.existsSync(path.join(targetSessionsDir(f), `${PREFIX}${U[8]}${TRANSCRIPT_BAK_SUFFIX}`)), true);
});

test('R5-1: an empty twin is not a twin, and a twin in a nested project directory is restored there', async (t) => {
  const empty = `${U[9]}`;
  const nested = `${U[10]}`;
  const f = fixture(t, {
    seeds: ({ dataSessions, sessionsDir, write: w }) => [
      // 0 bytes: the product's `contentBakTwinsForSession` needs a plain file with `size > 0`.
      w(path.join(dataSessions, `${empty}${TRANSCRIPT_BAK_SUFFIX}`), ''),
      // One project level down: the family nests, so the plain log is restored BESIDE its twin.
      w(path.join(sessionsDir, 'proj-b', `${nested}${TRANSCRIPT_BAK_SUFFIX}`), transcriptLine(nested)),
    ],
  });
  const result = await runMigrate(applyOptions(f));
  assert.equal(result.exitCode, 0, result.refusals.join('\n'));

  // The fixture's own `<U[8]>` twin (content) plus the nested one; the empty one is not counted.
  assert.deepEqual(bakCounts(result), { restored: 2, ambiguous: 0 }, JSON.stringify(result.files.applied));
  assert.equal(fs.existsSync(path.join(targetSessionsDir(f), `${empty}.jsonl`)), false, 'an empty twin is not restored');
  assert.equal(fs.existsSync(path.join(targetSessionsDir(f), `${empty}${TRANSCRIPT_BAK_SUFFIX}`)), true, 'the empty twin is still carried');
  const nestedMain = path.join(targetSessionsDir(f), 'proj-b', `${resolvedId(nested)}.jsonl`);
  const nestedTwin = path.join(targetSessionsDir(f), 'proj-b', `${nested}${TRANSCRIPT_BAK_SUFFIX}`);
  assert.equal(fs.existsSync(nestedMain), true, 'the nested twin is restored beside itself');
  assert.deepEqual(fs.readFileSync(nestedMain), fs.readFileSync(nestedTwin));
});

test('R5-1: restoreSessionBakTwins on a bare directory, and its own id resolution', (t) => {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'migrate-bak-twin-')));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  assert.ok(base.startsWith(fs.realpathSync(os.tmpdir())), `fixture root escaped os.tmpdir(): ${base}`);
  // One fresh sessions directory per case: the counts are per run, and a case must not inherit the
  // shapes another case left behind.
  let caseNo = 0;
  const freshDir = () => {
    caseNo += 1;
    const dir = path.join(base, `case-${caseNo}`, SESSIONS_DIR_NAME);
    fs.mkdirSync(dir, { recursive: true });
    return dir;
  };

  // (a) one bare twin, no plain log -> the PREFIXED spelling is written (what the boot opens).
  const a = freshDir();
  const bare = U[0];
  write(path.join(a, `${bare}${TRANSCRIPT_BAK_SUFFIX}`), 'A\n');
  assert.deepEqual(restoreSessionBakTwins({ sessionsDir: a }), { restored: 1, ambiguous: 0, files: [path.join(a, `${resolvedId(bare)}.jsonl`)] });
  assert.equal(fs.readFileSync(path.join(a, `${resolvedId(bare)}.jsonl`), 'utf8'), 'A\n');
  assert.equal(fs.existsSync(path.join(a, `${bare}${TRANSCRIPT_BAK_SUFFIX}`)), true, 'the twin is kept');

  // (b) re-run: the plain log is present now, so nothing is restored and nothing is touched.
  assert.deepEqual(restoreSessionBakTwins({ sessionsDir: a }), { restored: 0, ambiguous: 0, files: [] });

  // (c) two content twins of ONE session (both spellings) -> ambiguous, nothing written.
  const c = freshDir();
  const two = U[1];
  write(path.join(c, `${two}${TRANSCRIPT_BAK_SUFFIX}`), 'B\n');
  write(path.join(c, `${LEGACY.identityPrefix}${two}${TRANSCRIPT_BAK_SUFFIX}`), 'B2\n');
  assert.deepEqual(restoreSessionBakTwins({ sessionsDir: c }), { restored: 0, ambiguous: 1, files: [] });
  assert.equal(fs.existsSync(path.join(c, `${resolvedId(two)}.jsonl`)), false);

  // (d) 0 bytes is not a twin; a directory named `*.jsonl.bak` is not a file either.
  const d = freshDir();
  write(path.join(d, `${U[2]}${TRANSCRIPT_BAK_SUFFIX}`), '');
  fs.mkdirSync(path.join(d, `${U[3]}${TRANSCRIPT_BAK_SUFFIX}`));
  assert.deepEqual(restoreSessionBakTwins({ sessionsDir: d }), { restored: 0, ambiguous: 0, files: [] });
  assert.equal(fs.existsSync(path.join(d, `${resolvedId(U[3])}.jsonl`)), false);

  // (e) an absent sessions directory is simply nothing to restore.
  assert.deepEqual(restoreSessionBakTwins({ sessionsDir: path.join(base, 'not-there') }), { restored: 0, ambiguous: 0, files: [] });
});
