'use strict';

// Regression: a scalar key the base carried that exactly
// ONE side DELETED is a deletion, never `0`.
//
// Live damage: main removed `public/js/state-sync-client.js` from a `lint/file-size-baseline.json`
// when that file was split; a branch based before the split still carried the base value
// (2865, unchanged). mergeCeiling read the missing side as 0, saw `theirs === base`, and returned
// `{ value: ours }` = 0, so the merged ledger gained `"public/js/state-sync-client.js": 0` and
// file-size-lint then rejected every train of that branch ("16 lines exceeds baseline ceiling 0").
// mergeCounter had the same shape (a deleted counter came back as `0 + theirs - base`).
//
// The per-key decision therefore lives in the driver's mergeNode (tools/ledger-merge.js), ahead of
// mergeCounter/mergeCeiling, and holds for every kind:
// key in base, absent on exactly one side, other side equal to base -> DELETED (omit)
// key in base, absent on one side, CHANGED on the other -> delete-vs-edit conflict (exit 1)
// key absent from base, present on one side -> addition (unchanged)
// key present on both sides -> the kind's own rules (unchanged)
// key absent from both sides -> omit (unchanged)
//
// Every case drives the real CLI (`node tools/ledger-merge.js <kind> %O %A %B`), the contract git
// invokes; the last case runs a real `git merge` through a `.gitattributes merge=ledger-ceiling` row.
// All scratch writes live under os.tmpdir() and are removed in `after`.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const { sanitizedGitEnv } = require('../tools/git-test-env');
// The export renames this tree's tools/ directory, so a NEW path into it comes from the resolver rather
// than a literal join (tools/repo-root-join-lint.js; the sibling DRIVER line above is grandfathered).
const { binScript } = require('../packages/shared/repo-root.js');
// A fixture spelling of a project directory comes off the tree (layout-literal-lint): the export
// moves these directories, so a literal would be stale on one side.
const { projectDirs, NAME_TO_PROJECT } = require('../tools/lib-repo-layout');

const ROOT = path.resolve(__dirname, '..');
const DRIVER = path.join(ROOT, 'tools', 'ledger-merge.js');
const AGENT_DIR = projectDirs()[NAME_TO_PROJECT.get('@memda/agent')];

const scratchDirs = [];
function scratch(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  scratchDirs.push(dir);
  return dir;
}
test.after(() => {
  for (const dir of scratchDirs) fs.rmSync(dir, { recursive: true, force: true });
});

function writeJson(file, value) {
  fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);
  return file;
}

// Exactly what git runs for a path: `node tools/ledger-merge.js <kind> %O %A %B`. Returns the result
// plus the bytes %A held before and after (the driver may only write %A on success).
function runDriver(kind, base, ours, theirs) {
  const dir = scratch('ledger-merge-driver-');
  const basePath = writeJson(path.join(dir, 'base.json'), base);
  const oursPath = writeJson(path.join(dir, 'ours.json'), ours);
  const theirsPath = writeJson(path.join(dir, 'theirs.json'), theirs);
  const oursBefore = fs.readFileSync(oursPath, 'utf8');
  const result = spawnSync(process.execPath, [DRIVER, kind, basePath, oursPath, theirsPath], {
    env: sanitizedGitEnv(),
    encoding: 'utf8',
  });
  return { ...result, oursBefore, oursAfter: fs.readFileSync(oursPath, 'utf8') };
}

function merged(result) {
  assert.equal(result.status, 0, `driver exited ${result.status}: ${result.stderr}`);
  return JSON.parse(result.oursAfter);
}

// A resolved merge reproduces the file's own shape: the key is GONE, not present as 0/undefined.
function assertKeyDropped(value, key) {
  assert.ok(!Object.prototype.hasOwnProperty.call(value, key), `${key} must be omitted, got ${JSON.stringify(value)}`);
}

// ---------------------------------------------------------------------------------------------
// 1. ceiling: the regression itself (base carries `a`, main deleted it, the branch kept it)
// ---------------------------------------------------------------------------------------------

test('ceiling: a key main deleted and the branch left at its base value is DELETED, never 0', () => {
  const base = { a: 2865, b: 10 };
  const ours = { b: 10 };              // main: the file was split away
  const theirs = { a: 2865, b: 10 };   // branch: still carries the base value, unmodified

  const result = runDriver('ceiling', base, ours, theirs);
  const value = merged(result);
  assert.deepEqual(value, { b: 10 });
  assertKeyDropped(value, 'a');
  assert.equal(result.oursAfter, `${JSON.stringify({ b: 10 }, null, 2)}\n`);
  assert.ok(!result.oursAfter.includes('"a"'), `merged bytes must not mention a: ${result.oursAfter}`);
});

test('ceiling: the same deletion with ours/theirs swapped is still a deletion', () => {
  const base = { a: 2865, b: 10 };
  const ours = { a: 2865, b: 10 };     // our branch kept the base value
  const theirs = { b: 10 };            // the other side deleted it
  const value = merged(runDriver('ceiling', base, ours, theirs));
  assert.deepEqual(value, { b: 10 });
  assertKeyDropped(value, 'a');
});

// ---------------------------------------------------------------------------------------------
// 2. delete-vs-edit: the survivor MOVED, so the deletion is a real disagreement
// ---------------------------------------------------------------------------------------------

test('ceiling: delete-vs-edit on a scalar key refuses with the path in the message', () => {
  const base = { a: 2865, b: 10 };
  const ours = { b: 10 };
  const theirs = { a: 2900, b: 10 };
  const result = runDriver('ceiling', base, ours, theirs);
  assert.equal(result.status, 1, `expected a refusal, got ${result.status}: ${result.stderr}`);
  assert.match(result.stderr, /\$\.a\b/, 'the message names the key');
  assert.match(result.stderr, /deleted on one side and modified on the other/);
  assert.equal(result.oursAfter, result.oursBefore, '%A must be left exactly as it was');
});

test('ceiling: delete-vs-edit refuses in the swapped direction too', () => {
  const result = runDriver('ceiling', { a: 2865, b: 10 }, { a: 2860, b: 10 }, { b: 10 });
  assert.equal(result.status, 1, `expected a refusal, got ${result.status}: ${result.stderr}`);
  assert.match(result.stderr, /\$\.a\b/);
  assert.equal(result.oursAfter, result.oursBefore);
});

// ---------------------------------------------------------------------------------------------
// 3. count: the same two cases (a counter main deleted must not come back as 0 or as a sum)
// ---------------------------------------------------------------------------------------------

test('count: a counter main deleted and the branch left at its base value is DELETED, never 0', () => {
  const base = { a: 2865, b: 10 };
  const ours = { b: 10 };
  const theirs = { a: 2865, b: 10 };
  const value = merged(runDriver('count', base, ours, theirs));
  assert.deepEqual(value, { b: 10 });
  assertKeyDropped(value, 'a');
 // ...including inside the `$.ceilings.<tier>` counter scope of a real count ledger.
  const scoped = merged(runDriver('count', { ceilings: { tests: 1468, 'tests-integration': 700 } }, { ceilings: { 'tests-integration': 700 } }, { ceilings: { tests: 1468, 'tests-integration': 700 } }));
  assert.deepEqual(scoped, { ceilings: { 'tests-integration': 700 } });
  assertKeyDropped(scoped.ceilings, 'tests');
});

test('count: a counter deleted on one side and moved on the other refuses', () => {
  const result = runDriver('count', { a: 2865, b: 10 }, { b: 10 }, { a: 2900, b: 10 });
  assert.equal(result.status, 1, `expected a refusal, got ${result.status}: ${result.stderr}`);
  assert.match(result.stderr, /\$\.a\b/);
  assert.equal(result.oursAfter, result.oursBefore);
 // The old arithmetic would have composed this silently: 0 + 2900 - 2865 = 35.
  assert.ok(!result.oursAfter.includes('35'), result.oursAfter);
});

// ---------------------------------------------------------------------------------------------
// 4. both sides present: every kind rule is unchanged
// ---------------------------------------------------------------------------------------------

test('ceiling: concurrent growth composes, two shrinks take the tighter value, one moved side wins', () => {
  const at = (n) => ({ files: { 'x.js': n } });
  assert.deepEqual(merged(runDriver('ceiling', at(100), at(110), at(120))), at(130), 'growth composes as ours + theirs - base');
  assert.deepEqual(merged(runDriver('ceiling', at(100), at(90), at(95))), at(90), 'two independent shrinks take the tighter value');
  assert.deepEqual(merged(runDriver('ceiling', at(100), at(100), at(115))), at(115), 'only one side moved: that side wins');
  assert.deepEqual(merged(runDriver('ceiling', at(100), at(95), at(100))), at(95), 'only one side moved down: that side wins');
});

test('count: two branches that each added counters sum their additions', () => {
  assert.deepEqual(merged(runDriver('count', { ceilings: { tests: 100 } }, { ceilings: { tests: 112 } }, { ceilings: { tests: 104 } })), { ceilings: { tests: 116 } });
  assert.deepEqual(merged(runDriver('count', { ceilings: {} }, { ceilings: { tests: 6 } }, { ceilings: { tests: 4 } })), { ceilings: { tests: 10 } }, 'a key absent from base keeps the counter arithmetic');
  assert.deepEqual(merged(runDriver('count', { 'TM-1': 9 }, { 'TM-1': 9, 'TM-2': 4 }, { 'TM-1': 9, 'TM-3': 6 })), { 'TM-1': 9, 'TM-2': 4, 'TM-3': 6 }, 'flat timing counters keep additions');
});

test('union: arrays still drop the entry the base carried and only one side kept', () => {
  const base = { entries: [{ key: 'keep', v: 1 }, { key: 'drop', v: 2 }] };
  const dropped = { entries: [{ key: 'keep', v: 1 }] };
  const keeps = { entries: [{ key: 'keep', v: 1 }, { key: 'drop', v: 2 }] };
  assert.deepEqual(merged(runDriver('union', base, dropped, keeps)), { entries: [{ key: 'keep', v: 1 }] });
  assert.deepEqual(merged(runDriver('union', base, keeps, dropped)), { entries: [{ key: 'keep', v: 1 }] });
 // ...additions on both sides still union, and a modified survivor is still a delete-vs-edit conflict.
  assert.deepEqual(merged(runDriver('union', { entries: [] }, { entries: [{ key: 'a' }] }, { entries: [{ key: 'b' }] })), { entries: [{ key: 'a' }, { key: 'b' }] });
  const conflicted = runDriver('union', base, { entries: [{ key: 'keep', v: 1 }] }, { entries: [{ key: 'keep', v: 1 }, { key: 'drop', v: 9 }] });
  assert.equal(conflicted.status, 1, `expected a union refusal, got ${conflicted.status}: ${conflicted.stderr}`);
  assert.equal(conflicted.oursAfter, conflicted.oursBefore);
});

// The `union` kind's object leaves are scalars like every other kind's: a leaf only one side dropped
// under an object that exists on both sides is a deletion there too (only arrays go through
// unionArrays).

test('union: an object leaf the base carried and one side dropped is deleted', () => {
  const base = { version: 1, files: { 'a.js': 'x', 'b.js': 'y' } };
  const ours = { version: 1, files: { 'b.js': 'y' } };
  const theirs = { version: 1, files: { 'a.js': 'x', 'b.js': 'y' } };
  assert.deepEqual(merged(runDriver('union', base, ours, theirs)), { version: 1, files: { 'b.js': 'y' } });
  const conflicted = runDriver('union', base, ours, { version: 1, files: { 'a.js': 'z', 'b.js': 'y' } });
  assert.equal(conflicted.status, 1, `expected a refusal, got ${conflicted.status}: ${conflicted.stderr}`);
  assert.match(conflicted.stderr, /deleted on one side and modified on the other/);
});

// ---------------------------------------------------------------------------------------------
// 5. the .gitattributes-driven path: a real `git merge` in a temp repo
// ---------------------------------------------------------------------------------------------

test('a real git merge through a merge=ledger-ceiling row drops the key main deleted', () => {
  const repo = scratch('ledger-merge-gitrepo-');
  const ledger = path.join(repo, 'ledger.json');
  const git = (...args) => {
    const result = spawnSync('git', args, { cwd: repo, env: sanitizedGitEnv(), encoding: 'utf8' });
    assert.equal(result.status, 0, `git ${args.join(' ')} exited ${result.status}: ${result.stderr}`);
    return result.stdout;
  };
  git('init', '-q', '-b', 'main');
  git('config', 'user.name', 'Ledger Merge Test');
  git('config', 'user.email', 'ledger-merge@example.invalid');
 // git reads a driver command only from config, never from the tree (tools/install-hooks.sh does this
 // for the real repo); this fixture registers the very same command against its own checkout copy.
  git('config', 'merge.ledger-ceiling.driver', `"${process.execPath}" "${DRIVER}" ceiling %O %A %B`);
  fs.writeFileSync(path.join(repo, '.gitattributes'), 'ledger.json merge=ledger-ceiling\n');
  writeJson(ledger, { a: 2865, b: 10 });
  git('add', '.');
  git('commit', '-q', '-m', 'base');

 // main deletes `a`; the branch, based on the same commit, keeps `a` and moves `b`.
  git('checkout', '-q', '-b', 'feature');
  writeJson(ledger, { a: 2865, b: 11 });
  git('add', '.');
  git('commit', '-q', '-m', 'feature moves b');
  git('checkout', '-q', 'main');
  writeJson(ledger, { b: 10 });
  git('add', '.');
  git('commit', '-q', '-m', 'main deletes a');

  const merge = spawnSync('git', ['merge', '--no-edit', 'feature'], { cwd: repo, env: sanitizedGitEnv(), encoding: 'utf8' });
  assert.equal(merge.status, 0, `git merge exited ${merge.status}: ${merge.stdout}${merge.stderr}`);

  const raw = fs.readFileSync(ledger, 'utf8');
  assert.ok(!raw.includes('"a"'), `the merged ledger must not resurrect a: ${raw}`);
  assert.deepEqual(JSON.parse(raw), { b: 11 }, 'the branch moved b, so b is 11');
});

// ---------------------------------------------------------------------------------------------
// 6. released: packages/agent/skills/_templates/<skill>/released-sha256.json is an APPEND-ONLY ledger
// ---------------------------------------------------------------------------------------------
//
// The manifest maps the sha256 of every released template text to the VERSION it shipped under, one
// map per agent (`.gitattributes merge=ledger-released`). The export re-pins the brand-renamed text
// at the exported VERSION and can never re-derive the hashes of the texts it shipped BEFORE the
// rename, while the destination (memda-oss) carries the hashes of the branded texts IT released —
// two of them exist nowhere in tools. A textual merge, and the `union` kind, drops every key the
// base carried that one side no longer has (mergeDeletedKey), so a copy installed from that older
// branded text reads as "not a released version". The `released` kind never omits a hash.

const HASH_A = 'a'.repeat(64);
const HASH_B = 'b'.repeat(64);
const HASH_D = 'd'.repeat(64);
const HASH_E = 'e'.repeat(64);
const HASH_X = '0123456789abcdef'.repeat(4);
const NOTE = 'Generated by tools/delegate-skill-released-hashes.js --write. Do not edit by hand.';

// A manifest in the file's own shape: `schema`/`note` beside one map per agent.
function manifest(agents) {
  return { schema: 1, note: NOTE, ...agents };
}

test('released: the result is the UNION of the hash keys of base, ours and theirs', () => {
  const value = merged(runDriver(
    'released',
    manifest({ claude: { [HASH_A]: '1.0.0' } }),
    manifest({ claude: { [HASH_A]: '1.0.0', [HASH_D]: '1.1.0' } }),
    manifest({ claude: { [HASH_A]: '1.0.0', [HASH_E]: '1.2.0' } }),
  ));

  assert.deepEqual(value, {
    schema: 1,
    note: NOTE,
    claude: { [HASH_A]: '1.0.0', [HASH_D]: '1.1.0', [HASH_E]: '1.2.0' },
  });
});

// THE REGRESSION: base and ours (the destination) both carry X; the export (theirs) re-pinned the
// text, so it no longer carries X. X must survive -- and the same triple under `union` must be shown
// to LOSE it, which is why this needs a kind of its own rather than the existing union driver.
test('released: a hash the export no longer carries is never dropped (union drops it)', () => {
  const base = manifest({ claude: { [HASH_A]: '1.0.0', [HASH_X]: '0.9.0' } });
  const ours = manifest({ claude: { [HASH_A]: '1.0.0', [HASH_X]: '0.9.0' } });
  const theirs = manifest({ claude: { [HASH_A]: '1.0.0' } });

  const value = merged(runDriver('released', base, ours, theirs));
  assert.equal(value.claude[HASH_X], '0.9.0', `the destination's released hash must survive: ${JSON.stringify(value.claude)}`);
  assert.deepEqual(value, manifest({ claude: { [HASH_A]: '1.0.0', [HASH_X]: '0.9.0' } }));

 // The same triple through the existing union kind: mergeDeletedKey reads the missing side as a
 // deletion, exits 0, and writes the manifest without X. This is the defect, demonstrated.
  const union = merged(runDriver('union', base, ours, theirs));
  assert.ok(!Object.prototype.hasOwnProperty.call(union.claude, HASH_X), `union must be shown to drop the hash: ${JSON.stringify(union.claude)}`);
});

test('released: a hash both sides record under different versions refuses and leaves %A byte-identical', () => {
  const result = runDriver(
    'released',
    manifest({ claude: { [HASH_A]: '1.0.0' } }),
    manifest({ claude: { [HASH_A]: '1.0.0' } }),
    manifest({ claude: { [HASH_A]: '1.1.0' } }),
  );

  assert.equal(result.status, 1, `expected a refusal, got ${result.status}: ${result.stderr}`);
  assert.match(result.stderr, /\$\.claude\.aaaaaaaaaaaa is recorded under different versions/, 'the message names the agent and the 12-hex prefix');
  assert.ok(!result.stderr.includes('1.0.0') && !result.stderr.includes('1.1.0'), `the reason must be value-free: ${result.stderr}`);
  assert.equal(result.oursAfter, result.oursBefore, '%A must be left exactly as it was');
});

test('released: a side-vs-base disagreement refuses too, when the other side no longer carries the hash', () => {
  const result = runDriver(
    'released',
    manifest({ claude: { [HASH_A]: '1.0.0' } }),
    manifest({ claude: { [HASH_A]: '1.1.0' } }),   // the destination re-pinned it
    manifest({ codex: { [HASH_B]: '2.0.0' } }),    // the export's map for claude is gone entirely
  );

  assert.equal(result.status, 1, `expected a refusal, got ${result.status}: ${result.stderr}`);
  assert.match(result.stderr, /\$\.claude\.aaaaaaaaaaaa is recorded under different versions/);
  assert.equal(result.oursAfter, result.oursBefore);
});

// A key the base carried that BOTH sides dropped is still in the union: the ledger records what was
// released, not what the two trees happen to still carry, so an agreed deletion is not honoured.
test('released: a hash dropped on both sides is still not omitted', () => {
  const value = merged(runDriver(
    'released',
    manifest({ claude: { [HASH_A]: '1.0.0', [HASH_X]: '0.9.0' } }),
    manifest({ claude: { [HASH_A]: '1.0.0' } }),
    manifest({ claude: { [HASH_A]: '1.0.0' } }),
  ));
  assert.deepEqual(value.claude, { [HASH_A]: '1.0.0', [HASH_X]: '0.9.0' });
});

// Determinism AND ordering: `tools/delegate-skill-released-hashes.js` writes `{ schema, note, claude,
// codex }` with each agent map sorted by hash, and the merge keeps the file's own order rather than
// sorting (a top-level sort would give `claude, codex, note, schema`), so a writer-shaped document
// round-trips untouched and the same triple always serializes to the same bytes.
test('released: same input, same bytes, in the writer\'s own order (schema, note, claude, codex)', () => {
  const base = manifest({ claude: { [HASH_A]: '1.0.0' }, codex: { [HASH_A]: '1.0.0' } });
  const ours = manifest({ claude: { [HASH_A]: '1.0.0' }, codex: { [HASH_A]: '1.0.0' } });
  const theirs = manifest({ claude: { [HASH_A]: '1.0.0', [HASH_B]: '1.2.0' }, codex: { [HASH_A]: '1.0.0' } });

  const first = runDriver('released', base, ours, theirs);
  const value = merged(first);
  assert.deepEqual(Object.keys(value), ['schema', 'note', 'claude', 'codex'], "the writer's own top-level order survives");
  assert.deepEqual(Object.keys(value.claude), [HASH_A, HASH_B], 'the agent map is sorted by hash, as the writer emits it');

 // The very same input again: byte-identical.
  const again = runDriver('released', base, ours, theirs);
  assert.equal(again.oursAfter, first.oursAfter, 'the same triple always serializes to the same bytes');

 // The same triple with the agent map spelled in the other key order: still byte-identical, because
 // the map is sorted by hash on the way out.
  const reordered = runDriver(
    'released',
    base,
    manifest({ claude: { [HASH_A]: '1.0.0' }, codex: { [HASH_A]: '1.0.0' } }),
    manifest({ claude: { [HASH_B]: '1.2.0', [HASH_A]: '1.0.0' }, codex: { [HASH_A]: '1.0.0' } }),
  );
  assert.equal(reordered.oursAfter, first.oursAfter, 'a differently-spelled map merges to the same bytes');
});

// The top level is ours' order, then any key only base or theirs carries — never a sort.
test('released: a top-level key only theirs carries is appended after ours\' keys', () => {
  const value = merged(runDriver(
    'released',
    manifest({ claude: { [HASH_A]: '1.0.0' } }),
    manifest({ claude: { [HASH_A]: '1.0.0' } }),
    manifest({ claude: { [HASH_A]: '1.0.0' }, codex: { [HASH_A]: '1.0.0' } }),
  ));

  assert.deepEqual(Object.keys(value), ['schema', 'note', 'claude', 'codex']);
  assert.deepEqual(value.codex, { [HASH_A]: '1.0.0' });
});

// `--import` is the sync's flag for `ceiling` only; every other kind accepts and ignores it.
test('released: --import is accepted and ignored', () => {
  const dir = scratch('ledger-merge-released-');
  const p = (name, value) => writeJson(path.join(dir, name), value);
  const base = p('base.json', manifest({ claude: { [HASH_A]: '1.0.0' } }));
  const ours = p('ours.json', manifest({ claude: { [HASH_A]: '1.0.0', [HASH_X]: '0.9.0' } }));
  const theirs = p('theirs.json', manifest({ claude: { [HASH_A]: '1.0.0' } }));
  const result = spawnSync(process.execPath, [DRIVER, 'released', base, ours, theirs, '--import'], { env: sanitizedGitEnv(), encoding: 'utf8' });
  assert.equal(result.status, 0, String(result.stderr));
  assert.deepEqual(JSON.parse(fs.readFileSync(ours, 'utf8')).claude, { [HASH_A]: '1.0.0', [HASH_X]: '0.9.0' });
});

test('a real git merge through a merge=ledger-released row keeps the destination-only hash', () => {
  const repo = scratch('ledger-merge-released-git-');
  const manifestPath = `${AGENT_DIR}/skills/_templates/fleet-sync/released-sha256.json`;
  const git = (...args) => {
    const result = spawnSync('git', args, { cwd: repo, env: sanitizedGitEnv(), encoding: 'utf8' });
    assert.equal(result.status, 0, `git ${args.join(' ')} exited ${result.status}: ${result.stderr}`);
    return result.stdout;
  };
  git('init', '-q', '-b', 'main');
  git('config', 'user.name', 'Ledger Merge Test');
  git('config', 'user.email', 'ledger-merge@example.invalid');
  git('config', 'merge.ledger-released.driver', `"${process.execPath}" "${DRIVER}" released %O %A %B`);
  fs.writeFileSync(path.join(repo, '.gitattributes'), `${manifestPath} merge=ledger-released\n`);
  fs.mkdirSync(path.dirname(path.join(repo, manifestPath)), { recursive: true });
  writeJson(path.join(repo, manifestPath), manifest({ claude: { [HASH_A]: '1.0.0', [HASH_X]: '0.9.0' } }));
  git('add', '.');
  git('commit', '-q', '-m', 'base');

 // The tools-side branch: the export re-pinned the new text and no longer carries the old branded X.
  git('checkout', '-q', '-b', 'feature');
  writeJson(path.join(repo, manifestPath), manifest({ claude: { [HASH_A]: '1.0.0', [HASH_B]: '1.2.0' } }));
  git('add', '.');
  git('commit', '-q', '-m', 'export re-pins the renamed text');
 // main (the destination) released X and keeps its own hash.
  git('checkout', '-q', 'main');
  writeJson(path.join(repo, manifestPath), manifest({ claude: { [HASH_A]: '1.0.0', [HASH_X]: '0.9.0', [HASH_D]: '1.1.0' } }));
  git('add', '.');
  git('commit', '-q', '-m', 'destination releases a branded text');

  const merge = spawnSync('git', ['merge', '--no-edit', 'feature'], { cwd: repo, env: sanitizedGitEnv(), encoding: 'utf8' });
  assert.equal(merge.status, 0, `git merge exited ${merge.status}: ${merge.stdout}${merge.stderr}`);

  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(repo, manifestPath), 'utf8')).claude, {
    [HASH_A]: '1.0.0', [HASH_X]: '0.9.0', [HASH_B]: '1.2.0', [HASH_D]: '1.1.0',
  });
});

// ---------------------------------------------------------------------------------------------
// 7.
// the two ceiling ledgers that had NO row, and the lint that keeps a new one from shipping bare.
// ---------------------------------------------------------------------------------------------
//
// Measured: one test-reach ceiling job landed and three queued jobs "will conflict on
// lint/test-reach-baseline.json" -- the ledger had no `merge=` row while every other measuring ledger
// did. The cases drive a REAL merge through `git merge-tree --write-tree`, which honours
// `merge=<driver>` exactly like `git merge` (verified: the same triple exits 1 with a content
// conflict while the row is absent -- the control). The case runs tools/ledger-driver-lint.js, the
// lint that fails a ledger under `lint/` with no driver, in a fixture repo.
//
// The drivers are registered the way tools/install-hooks.sh registers them (lines 279-292): the script
// is COPIED beside the hook bootstrap in the common git dir and `merge.ledger-<kind>.driver` is
// `node "<copy>" <kind> %O %A %B`, because git reads a driver command only from the repository's git
// config, never from the tree. The interpreter is spelled process.execPath -- the same command with
// the interpreter resolved, so the fixture never depends on `node` being on PATH.

const LINT = binScript('ledger-driver-lint.js', __dirname);
const LEDGER_KINDS = ['count', 'ceiling', 'union', 'released'];
// The two rows .gitattributes gained: a flat counter ledger and a two-map ledger.
const REACH_ROW = 'lint/test-reach-baseline.json';
const OSS_ISOLATION_ROW = 'lint/oss-isolation-baseline.json';

function gitIn(repo, ...args) {
  const result = spawnSync('git', args, { cwd: repo, env: sanitizedGitEnv(), encoding: 'utf8' });
  assert.equal(result.status, 0, `git ${args.join(' ')} exited ${result.status}: ${result.stderr}`);
  return result.stdout;
}

function initRepo(prefix) {
  const repo = scratch(prefix);
  gitIn(repo, 'init', '-q', '-b', 'main');
  gitIn(repo, 'config', 'user.name', 'Ledger Merge Test');
  gitIn(repo, 'config', 'user.email', 'ledger-merge@example.invalid');
  return repo;
}

function registerLedgerDrivers(repo) {
  const bootstrap = path.join(repo, '.git', 'ctm-test-broker-bootstrap');
  fs.mkdirSync(bootstrap, { recursive: true });
  const copy = path.join(bootstrap, 'ledger-merge.js');
  fs.copyFileSync(DRIVER, copy);
  for (const kind of LEDGER_KINDS) {
    gitIn(repo, 'config', `merge.ledger-${kind}.name`, `ledger-${kind} (tools/ledger-merge.js)`);
    gitIn(repo, 'config', `merge.ledger-${kind}.driver`, `"${process.execPath}" "${copy}" ${kind} %O %A %B`);
  }
}

// One ledger path, three commits: `main` holds the base, `ours`/`theirs` each move it once. `row`
// null leaves the path with no `merge=` attribute, which is what main looked like before.
function divergedRepo(prefix, ledgerRel, row, base, ours, theirs) {
  const repo = initRepo(prefix);
  const ledger = path.join(repo, ledgerRel);
  fs.mkdirSync(path.dirname(ledger), { recursive: true });
  if (row) fs.writeFileSync(path.join(repo, '.gitattributes'), `${ledgerRel} merge=${row}\n`);
  registerLedgerDrivers(repo);
  writeJson(ledger, base);
  gitIn(repo, 'add', '-A');
  gitIn(repo, 'commit', '-q', '-m', 'base');
  gitIn(repo, 'checkout', '-q', '-b', 'ours');
  writeJson(ledger, ours);
  gitIn(repo, 'commit', '-qam', 'ours');
  gitIn(repo, 'checkout', '-q', 'main');
  gitIn(repo, 'checkout', '-q', '-b', 'theirs');
  writeJson(ledger, theirs);
  gitIn(repo, 'commit', '-qam', 'theirs');
  return repo;
}

function mergeTree(repo) {
  return spawnSync('git', ['merge-tree', '--write-tree', 'ours', 'theirs'], {
    cwd: repo, env: sanitizedGitEnv(), encoding: 'utf8',
  });
}

const REACH_BASE = { hubFilesOver25Pct: 60, dbForwardClosure: 556, largestCycle: 55 };
const REACH_OURS = { hubFilesOver25Pct: 66, dbForwardClosure: 580, largestCycle: 55 };
const REACH_THEIRS = { hubFilesOver25Pct: 60, dbForwardClosure: 571, largestCycle: 55 };

test('the reach ceiling row composes both raises instead of a "both modified"', () => {
  const repo = divergedRepo('ledger-driver-reach-', REACH_ROW, 'ledger-count', REACH_BASE, REACH_OURS, REACH_THEIRS);

  const merged = mergeTree(repo);
  assert.equal(merged.status, 0, `merge-tree exited ${merged.status}: ${merged.stdout}${merged.stderr}`);
  const tree = merged.stdout.trim().split('\n')[0];
  assert.match(tree, /^[0-9a-f]{40}$/, `expected a written tree oid, got: ${merged.stdout}`);

 // ours + theirs - base: 66 + 60 - 60 = 66 hubs, 580 + 571 - 556 = 595 closure files, 55 + 55 - 55
 // = 55 (the counter rule, tools/ledger-merge.js mergeCounter). The reach lint fails only on "exceeds"
 // (tools/test-reach-lint.js:340-349), so this composed ceiling is a safe upper bound.
  assert.deepEqual(JSON.parse(gitIn(repo, 'show', `${tree}:${REACH_ROW}`)), {
    hubFilesOver25Pct: 66, dbForwardClosure: 595, largestCycle: 55,
  });
});

test('control: the same triple with no .gitattributes row is a real conflict', () => {
  const repo = divergedRepo('ledger-driver-reach-bare-', REACH_ROW, null, REACH_BASE, REACH_OURS, REACH_THEIRS);

  const merged = mergeTree(repo);
  assert.equal(merged.status, 1, `expected a content conflict, got ${merged.status}: ${merged.stdout}`);
  assert.match(`${merged.stdout}${merged.stderr}`, /lint\/test-reach-baseline\.json/, 'the conflicted path is named');
  assert.match(`${merged.stdout}${merged.stderr}`, /CONFLICT/);
});

test('the oss-isolation row unions the two maps and keeps the scalar keys', () => {
  const repo = divergedRepo(
    'ledger-driver-oss-', OSS_ISOLATION_ROW, 'ledger-union',
    { schema: 1, generatedFrom: 'x', term: {}, crossRequire: {} },
    { schema: 1, generatedFrom: 'x', term: { alpha: 1 }, crossRequire: {} },
    { schema: 1, generatedFrom: 'x', term: {}, crossRequire: { beta: 2 } },
  );

  const merged = mergeTree(repo);
  assert.equal(merged.status, 0, `merge-tree exited ${merged.status}: ${merged.stdout}${merged.stderr}`);
  const tree = merged.stdout.trim().split('\n')[0];

 // Both sides' additions survive, and the scalars they agree on keep the ordinary 3-way rule.
  assert.deepEqual(JSON.parse(gitIn(repo, 'show', `${tree}:${OSS_ISOLATION_ROW}`)), {
    schema: 1, generatedFrom: 'x', term: { alpha: 1 }, crossRequire: { beta: 2 },
  });
});

test('ledger-driver-lint fails a new baseline with no row and passes once it has one', () => {
  const repo = initRepo('ledger-driver-lint-');
  const ledger = path.join(repo, 'lint', 'new-baseline.json');
  fs.mkdirSync(path.dirname(ledger), { recursive: true });
  writeJson(ledger, { hubFilesOver25Pct: 1, dbForwardClosure: 2, largestCycle: 3 });
  gitIn(repo, 'add', '-A');

  const run = () => spawnSync(process.execPath, [LINT], { cwd: repo, env: sanitizedGitEnv(), encoding: 'utf8' });

  const missing = run();
  assert.equal(missing.status, 1, `expected exit 1, got ${missing.status}: ${missing.stdout}${missing.stderr}`);
  assert.match(missing.stderr, /lint\/new-baseline\.json: no merge driver/, 'the failure line names the path');
  assert.match(missing.stderr, /merge=ledger-count/, 'a flat counter ledger is suggested the counter kind');
  assert.match(missing.stderr, /git check-attr merge = unspecified/);

  fs.writeFileSync(path.join(repo, '.gitattributes'), 'lint/new-baseline.json merge=ledger-count\n');
  gitIn(repo, 'add', '-A');

  const covered = run();
  assert.equal(covered.status, 0, `expected exit 0, got ${covered.status}: ${covered.stdout}${covered.stderr}`);
  assert.match(covered.stdout, /1 ledger\(s\) checked, 1 with a driver, 0 exempt/);
});
