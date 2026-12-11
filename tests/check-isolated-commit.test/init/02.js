'use strict';
const S = require('../state');
const browserMetadata = require('../parts/01-browser-metadata');
const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const SPLIT_MANIFEST = 'lint/split-manifests/packages-ctm-server.js.json';
const PLAN_TEXT = '{"entry":"packages/ctm/server.js"}\n';



test('checkCommitMessage passes the right trailer and blocks every wrong one', () => {
  const files = [SPLIT_MANIFEST, S.SPLIT_PLAN];
  const options = { readStaged: browserMetadata.stagedSplit() };

  assert.equal(S.checkCommitMessage(`split\n\n${S.REQUIRED_TRAILER}\n`, files, options).ok, true);

  const missing = S.checkCommitMessage('split\n\nno trailer\n', files, options);
  assert.equal(missing.ok, false);
  assert.match(missing.reason, /must end with the trailer line/);
  assert.ok(missing.reason.includes(S.REQUIRED_TRAILER), missing.reason);

  const wrongSha = S.checkCommitMessage(`split\n\nSplit-File: ${S.SPLIT_ENTRY} plan=${'8'.repeat(64)}\n`, files, options);
  assert.equal(wrongSha.ok, false);
  assert.match(wrongSha.reason, /does not name this commit's split/);
  assert.ok(wrongSha.reason.includes(S.REQUIRED_TRAILER), wrongSha.reason);

  const wrongEntry = S.checkCommitMessage(`split\n\nSplit-File: packages/ctm/other.js plan=${'8'.repeat(64)}\n`, files, options);
  assert.equal(wrongEntry.ok, false);

 // Trailer present but not in the LAST paragraph: the committing message ends with prose.
  const notLast = S.checkCommitMessage(`split\n\n${S.REQUIRED_TRAILER}\n\nmore prose\n`, files, options);
  assert.equal(notLast.ok, false);
  assert.match(notLast.reason, /must end with the trailer line/);
});

test('by merge: a manifest inherited byte-identical from a parent is not re-proven and needs no trailer', () => {
  const files = [...S.SPLIT_FILES, SPLIT_MANIFEST, S.SPLIT_PLAN];
  for (const ref of ['HEAD', 'MERGE_HEAD']) {
    const options = {
      mergeCommit: true,
      readStaged: browserMetadata.stagedSplit(),
      readParent: browserMetadata.parentReader({ [ref]: { [SPLIT_MANIFEST]: S.MANIFEST_TEXT } }),
      runVerify: () => { throw new Error(`verify must not run for a manifest inherited from ${ref}`); },
    };
    assert.equal(S.detectSplitCommit(files, options), null, ref);
    const result = S.checkIsolatedCommit(files, options);
    assert.equal(result.ok, true, result.reason);
    assert.match(result.reason, /merge commit integrates already-isolated parent histories/);
    assert.equal(S.checkCommitMessage('merge(main): integrate\n\nbody\n', files, options).ok, true, ref);
  }
});

test('by merge: a manifest the merge itself writes or edits is still a split that needs its proof', () => {
  const files = [...S.SPLIT_FILES, SPLIT_MANIFEST, S.SPLIT_PLAN];
  let asked = null;
  const options = {
    mergeCommit: true,
    readStaged: browserMetadata.stagedSplit(),
    readParent: browserMetadata.parentReader({ MERGE_HEAD: { [SPLIT_MANIFEST]: S.MANIFEST_TEXT.replace('01.js', '02.js') } }),
    runVerify: (args) => { asked = args; return { status: 1, stdout: 'MISMATCH\n', stderr: '' }; },
  };
  assert.equal(S.detectSplitCommit(files, options).manifestPath, SPLIT_MANIFEST);
  const result = S.checkIsolatedCommit(files, options);
  assert.equal(result.ok, false);
  assert.deepEqual(asked, ['verify', '--staged', '--plan', S.SPLIT_PLAN, '--merge-original']);
  assert.match(S.checkCommitMessage('merge\n\nbody\n', files, options).reason, /must end with the trailer line/);
});

test('by merge: without an explicit mergeCommit the parent bytes are never consulted', () => {
  const options = {
    readStaged: browserMetadata.stagedSplit(),
    readParent: () => { throw new Error('readParent must not run outside a declared merge'); },
  };
  assert.equal(S.detectSplitCommit([SPLIT_MANIFEST], options).entry, S.SPLIT_ENTRY);
});

test('checkCommitMessage passes a non-split commit and blocks a stray trailer', () => {
  const plain = [`${S.CTM_DIR}/lib/ws/router.js`];
  assert.equal(S.checkCommitMessage('ordinary commit\n\nbody\n', plain, {}).ok, true);

  const stray = S.checkCommitMessage(`ordinary commit\n\n${S.REQUIRED_TRAILER}\n`, plain, {});
  assert.equal(stray.ok, false);
  assert.match(stray.reason, /trailer on a commit that stages no split manifest/);
});

test('the --check-commit-message CLI reads the real index and the message file', (t) => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'g6-split-cli-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const git = (...args) => S.spawnSync('git', args, { cwd: root, encoding: 'utf8' });
  assert.equal(git('init', '-q').status, 0);
  browserMetadata.writeFixtureFile(root, SPLIT_MANIFEST, S.MANIFEST_TEXT);
  browserMetadata.writeFixtureFile(root, S.SPLIT_PLAN, PLAN_TEXT);
  assert.equal(git('add', '-A').status, 0);
  const listFile = path.join(root, 'staged.txt');
  fs.writeFileSync(listFile, `${SPLIT_MANIFEST}\n${S.SPLIT_PLAN}\n`);
  const script = path.join(S.__dirname, '..', 'tools', 'check-isolated-commit.js');

  const goodFile = path.join(root, 'good.txt');
  fs.writeFileSync(goodFile, `split\n\n${S.REQUIRED_TRAILER}\n`);
  const good = S.spawnSync(process.execPath, [
    script, '--check-commit-message', goodFile, '--staged-files', listFile, '--repo-root', root,
  ], { cwd: root, encoding: 'utf8' });
  assert.equal(good.status, 0, `${good.stdout}${good.stderr}`);

  const badFile = path.join(root, 'bad.txt');
  fs.writeFileSync(badFile, 'split\n\nno trailer\n');
  const bad = S.spawnSync(process.execPath, [
    script, '--check-commit-message', badFile, '--staged-files', listFile, '--repo-root', root,
  ], { cwd: root, encoding: 'utf8' });
  assert.equal(bad.status, 1);
  assert.ok(bad.stderr.includes(S.REQUIRED_TRAILER), bad.stderr);
});




test('a batch split proves every staged plan and requires every matching trailer', () => {
  const otherEntry = 'bin/another-owner.js';
  const otherPlan = S.planPathFor(otherEntry);
  const otherManifest = 'lint/split-manifests/bin-another-owner.js.json';
  const otherText = JSON.stringify({ entry: otherEntry });
  const bytes = { [SPLIT_MANIFEST]: S.MANIFEST_TEXT, [S.SPLIT_PLAN]: PLAN_TEXT,
    [otherManifest]: JSON.stringify({ entry: otherEntry }), [otherPlan]: otherText };
  const files = [...S.SPLIT_FILES, SPLIT_MANIFEST, S.SPLIT_PLAN, otherManifest, otherPlan];
  let asked;
  const options = { readStaged: browserMetadata.stagedReader(bytes), runVerify(args) {
    asked = args;
    return { status: args.includes(otherPlan) ? 0 : 1, stdout: 'missing batch plan' };
  } };
  const result = S.checkIsolatedCommit(files, options);
  assert.equal(result.ok, true, result.reason);
  assert.deepEqual(asked, ['verify', '--staged', '--plan', S.SPLIT_PLAN, '--plan', otherPlan]);
  const otherTrailer = `Split-File: ${otherEntry} plan=${crypto.createHash('sha256').update(otherText).digest('hex')}`;
  assert.equal(S.checkCommitMessage(`split\n\n${S.REQUIRED_TRAILER}\n${otherTrailer}\n`, files, options).ok, true);
  assert.equal(S.checkCommitMessage(`split\n\n${S.REQUIRED_TRAILER}\n`, files, options).ok, false,
    'a trailer for only the first plan cannot authorize the entire batch');
  delete bytes[otherPlan];
  const refused = S.checkIsolatedCommit(files, { readStaged: browserMetadata.stagedReader(bytes),
    runVerify() { assert.fail('every plan must exist before any proof starts'); } });
  assert.equal(refused.ok, false);
  assert.match(refused.reason, /but not its plan/);
});


test('batch freeze relocation accepts only files emitted by every named split', t => {
  const { freezeLedgerRaises } = require('../../../tools/check-isolated-commit');
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'g6-batch-freeze-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  browserMetadata.git(root, ['init', '-q']); browserMetadata.git(root, ['config', 'user.email', 'fixture@example.test']);
  browserMetadata.git(root, ['config', 'user.name', 'Fixture']);
  const ledger = 'lint/file-size-freeze.json';
  browserMetadata.writeFixtureFile(root, ledger, JSON.stringify({ version: 1, files: { 'bin/one.js': 100, 'bin/two.js': 100 } }, null, 2));
  browserMetadata.git(root, ['add', '-A']); browserMetadata.git(root, ['commit', '-qm', 'base']);
  const first = 'lint/split-manifests/bin-one.js.json';
  const second = 'lint/split-manifests/bin-two.js.json';
  browserMetadata.writeFixtureFile(root, first, JSON.stringify({ entry: 'bin/one.js', files: ['bin/one/parts/large.js'] }));
  browserMetadata.writeFixtureFile(root, second, JSON.stringify({ entry: 'bin/two.js', files: ['bin/two/parts/large.js'] }));
  browserMetadata.writeFixtureFile(root, ledger, JSON.stringify({ version: 1, files: {
    'bin/one/parts/large.js': 90, 'bin/two/parts/large.js': 80,
  } }, null, 2));
  browserMetadata.git(root, ['add', '-A']);
  assert.deepEqual(freezeLedgerRaises(root, [ledger, first, second]), []);
  browserMetadata.writeFixtureFile(root, second, JSON.stringify({ entry: 'bin/two.js', files: ['bin/two/parts/elsewhere.js'] }));
  browserMetadata.git(root, ['add', '-A']);
  assert.deepEqual(freezeLedgerRaises(root, [ledger, first, second]), [ledger],
    'a lower total alone cannot authorize an unrelated new freeze key');
});

// This admission reproduces exact owned metadata paths; it cannot bless source or ratchet edits.
test('test-family relocation admits only complete parent-bound metadata and unchanged member tuples', () => {
  const { checkCommitMessage } = require('../../../tools/check-isolated-commit');
  const { sortValue } = require('../../../tools/split-file');
  const from = `${S.CTM_DIR}/tests/retier.test.js`, to = from.replace('/tests/', '/tests-integration/');
  const dir = from.slice(0, -3), newDir = to.slice(0, -3);
  const paths = entry => ({ plan: `lint/split-plans/${entry.slice(0, -3).replaceAll('/', '-')}.json`,
    manifest: `lint/split-manifests/${entry.replaceAll('/', '-')}.json` });
  const old = paths(from), next = paths(to);
  const plan = { version: 1, kind: 'node-test-shared', entry: from, sourceSha256: 'a'.repeat(64),
    layout: { dir, state: 'state.js', parts: 'parts', init: 'init' },
    parts: [{ id: '01-fn', names: ['fn'], ranges: [[1, 2]] }], init: [{ id: '01', ranges: [[2, 3]] }] };
  const members = [from, `${dir}/state.js`, `${dir}/parts/01-fn.js`, `${dir}/init/01.js`];
  const planText = JSON.stringify(sortValue(plan), null, 2) + '\n';
  const digest = text => require('node:crypto').createHash('sha256').update(text).digest('hex');
  const manifest = { version: 1, kind: plan.kind, entry: from, state: members[1], files: members,
    planSha256: digest(planText), names: { fn: members[2] }, splices: [{ file: members[2], name: 'fn', originalLine: 1 }], oversize: [] };
  const parent = { [old.plan]: planText, [old.manifest]: JSON.stringify(manifest, null, 2) + '\n' };
  for (const file of members) parent[file.replace('/tests/', '/tests-integration/')] = 'maintained body\n';
  const movedPlan = JSON.stringify(sortValue({ ...plan, entry: to, layout: { ...plan.layout, dir: newDir } }), null, 2) + '\n';
  const movedManifest = { ...manifest, entry: to, state: members[1].replace(dir, newDir),
    files: members.map(file => file.replace('/tests/', '/tests-integration/')),
    names: { fn: members[2].replace(dir, newDir) }, planSha256: digest(movedPlan),
    splices: manifest.splices.map(row => ({ ...row, file: row.file.replace(dir, newDir) })) };
  const staged = { ...parent, [next.plan]: movedPlan, [next.manifest]: JSON.stringify(movedManifest, null, 2) + '\n' };
  delete staged[old.plan]; delete staged[old.manifest];
  const files = [old.plan, old.manifest, next.plan, next.manifest];
  const options = (values, base = parent) => ({ readParent: (_ref, file) => base[file] ?? null,
    readStaged: file => values[file] ?? null,
    listManifests: ref => Object.keys(ref === ':' ? values : base).filter(file => /^lint\/split-manifests\/[^/]+\.json$/.test(file)),
    readTuple: (ref, file) => {
      const content = (ref === ':' ? values : base)[file];
      if (content === undefined) return null;
      const bytes = Buffer.isBuffer(content) ? content : Buffer.from(content);
      const oid = require('node:crypto').createHash('sha1').update(Buffer.from(`blob ${bytes.length}\0`)).update(bytes).digest('hex');
      return { oid, mode: '100644', bytes };
    },
    isStagedDeletion: file => values[file] === undefined,
    runVerify: () => ({ status: 1, stderr: 'the split rule refuses an unproven split' }) });
  assert.equal(S.checkIsolatedCommit(files, options(staged)).ok, true);
  assert.equal(checkCommitMessage('relocate maintained test family', files, options(staged)).ok, true);
  const browser = browserMetadata.browserMetadataWorld().values;
  assert.equal(S.checkIsolatedCommit(files, options({ ...staged, ...browser }, { ...parent, ...browser })).ok, true,
    'a valid inherited browser catalog must not block an unrelated node-test family retier');
  for (const mutate of [
    v => { v[next.manifest] = v[next.manifest].replace('"originalLine": 1', '"originalLine": 9'); },
    v => { v[next.plan] = v[next.plan].replace('"version": 1', '"version": 2'); },
    v => { v[movedManifest.files[2]] += 'unauthorized edit\n'; },
    v => { delete v[movedManifest.files[3]]; },
    v => { v[old.plan] = parent[old.plan]; },
    v => { v[next.manifest.replace('/split-manifests/', '/split-positions/')] = '{}'; },
  ]) {
    const values = { ...staged }; mutate(values);
    assert.equal(S.checkIsolatedCommit(files, options(values)).ok, false);
  }
  for (const field of ['entry', 'state', 'files', 'names', 'splices']) {
    const sibling = { entry: `${S.CTM_DIR}/tests/other.test.js`, state: null, files: [], names: {}, splices: [] };
    const claimed = movedManifest.files[2];
    if (field === 'files') sibling.files.push(claimed);
    else if (field === 'names') sibling.names.fn = claimed;
    else if (field === 'splices') sibling.splices.push({ name: 'fn', file: claimed });
    else sibling[field] = claimed;
    const file = `lint/split-manifests/sibling-${field}.json`, text = JSON.stringify(sibling);
    assert.equal(S.checkIsolatedCommit(files, options({ ...staged, [file]: text }, { ...parent, [file]: text })).ok, false,
      `an unchanged sibling ${field} cannot claim a destination member`);
  }
  const rawFile = movedManifest.files[2];
  const rawParent = { ...parent, [rawFile]: Buffer.from('\ufffd') };
  const rawStage = { ...staged, [rawFile]: Buffer.from([0xff]) };
  assert.equal(rawParent[rawFile].toString('utf8'), rawStage[rawFile].toString('utf8'));
  assert.equal(S.checkIsolatedCommit(files, options(rawStage, rawParent)).ok, false,
    'equal decoded text cannot admit different authoritative raw Git blobs');
  assert.equal(S.checkIsolatedCommit([...files, 'unrelated.js'], options(staged)).ok, false);
  const changedMode = options(staged);
  const readTuple = changedMode.readTuple;
  changedMode.readTuple = (ref, file) => { const value = readTuple(ref, file);
    return ref === ':' && file === movedManifest.files[2] ? { ...value, mode: '100755' } : value; };
  assert.equal(S.checkIsolatedCommit(files, changedMode).ok, false);
  assert.equal(S.checkIsolatedCommit([...files, `${S.CTM_DIR}/lint/file-size.config.json`, 'unrelated.js'], options(staged)).ok, false,
    'metadata reproduction does not exempt unrelated ceilings or behavior');
});

test('typed browser metadata selects one owner plan and exact trailer for a new v2 catalog', () => {
  const world = browserMetadata.browserMetadataWorld(), { entry, paths, recordPath, values } = world;
  for (const algorithm of ['sha1', 'sha256']) {
    const options = browserMetadata.browserMetadataOptions(values, {}, algorithm), files = Object.keys(values);
    const result = S.checkIsolatedCommit(files, options);
    assert.equal(result.ok, true, result.reason);
    assert.deepEqual(options.seen, [['verify', '--staged', '--plan', paths.plan]]);
    const trailer = `Split-File: ${entry} plan=${crypto.createHash('sha256').update(values[paths.plan]).digest('hex')}`;
    assert.equal(S.checkCommitMessage(`split\n\n${trailer}\n`, files, options).ok, true);
    const decodedReader = { ...options, readStaged: file => file === paths.plan ? values[file] + '\n' : values[file] };
    assert.equal(S.checkCommitMessage(`split\n\n${trailer}\n`, files, decodedReader).ok, true,
      'the trailer binds authoritative plan bytes even if an injected decoded reader disagrees');
    assert.equal(S.checkCommitMessage('split', files, options).ok, false);
    assert.equal(S.checkCommitMessage(`split\n\n${trailer}\n${trailer}\n`, files, options).ok, false);
    assert.ok(files.includes(recordPath));
  }
});

test('an inherited owner is re-proven on record-only edits, including during a merge', () => {
  const { values, paths, entry, recordPath } = browserMetadata.browserMetadataWorld();
  const edited = { ...values, [recordPath]: values[recordPath] + '\n' };
  for (const mergeCommit of [false, true]) {
    const options = { ...browserMetadata.browserMetadataOptions(edited, values), mergeCommit };
    const result = S.checkIsolatedCommit([recordPath], options);
    assert.equal(result.ok, true, result.reason);
    assert.deepEqual(options.seen, [['verify', '--staged', '--plan', paths.plan, ...(mergeCommit ? ['--merge-original'] : [])]]);
    const trailer = `Split-File: ${entry} plan=${crypto.createHash('sha256').update(values[paths.plan]).digest('hex')}`;
    assert.equal(S.checkCommitMessage('record edit', [recordPath], options).ok, false);
    assert.equal(S.checkCommitMessage(`record edit\n\n${trailer}\n`, [recordPath], options).ok, true);
  }
});

test('deleted, malformed and stale records refuse even a positive verifier and still attempt the identifiable owner', () => {
  const { values, paths, recordPath } = browserMetadata.browserMetadataWorld();
  for (const replacement of [undefined, '{', JSON.stringify({ ...JSON.parse(values[recordPath]), planSha256: '0'.repeat(64) })]) {
    const edited = { ...values, [recordPath]: replacement };
    if (replacement === undefined) delete edited[recordPath];
    const options = browserMetadata.browserMetadataOptions(edited, values);
    const result = S.checkIsolatedCommit([recordPath], options);
    assert.equal(result.ok, false, String(replacement));
    assert.deepEqual(options.seen, [['verify', '--staged', '--plan', paths.plan]]);
    assert.equal(S.checkCommitMessage('record mutation', [recordPath], options).ok, false);
  }
});

test('typed metadata refuses unclaimed rows, ambiguous owners and legacy malformed manifests', () => {
  const { values, paths, recordPath } = browserMetadata.browserMetadataWorld();
  for (const mutate of [
    v => { v['lint/split-manifests/unknown.json'] = JSON.stringify({ version: 1, owner: 'public/js/unknown.js' }); },
    v => { v['lint/split-manifests/duplicate.json'] = v[paths.manifest]; },
    v => { v['lint/split-manifests/legacy.logical.json'] = '{'; },
    v => { v['lint/split-manifests/entryless.json'] = JSON.stringify({ version: 1, files: [] }); },
    v => { const m = JSON.parse(v[paths.manifest]); m.metadataFiles.push(recordPath); v[paths.manifest] = JSON.stringify(m); },
    v => { const m = JSON.parse(v[paths.manifest]); m.logical.recordPath = '../escape.json'; v[paths.manifest] = JSON.stringify(m); },
  ]) {
    const edited = { ...values }; mutate(edited);
    const result = S.checkIsolatedCommit(Object.keys(edited), browserMetadata.browserMetadataOptions(edited));
    assert.equal(result.ok, false, result.reason);
  }
});

test('browser metadata binds plan raw bytes, parsed content, source identity and canonical owner namespace', () => {
  const { values, paths, recordPath } = browserMetadata.browserMetadataWorld();
  for (const mutate of [
    v => { v[paths.plan] += '\n'; },
    v => { const r = JSON.parse(v[recordPath]); r.planContentSha256 = '0'.repeat(64); v[recordPath] = JSON.stringify(r); },
    v => { const r = JSON.parse(v[recordPath]); r.sourceSha256 = '0'.repeat(64); v[recordPath] = JSON.stringify(r); },
    v => { const r = JSON.parse(v[recordPath]); r.owner = 'public/js/elsewhere.js'; v[recordPath] = JSON.stringify(r); },
    v => { v['lint/split-manifests/noncanonical.json'] = v[paths.manifest]; delete v[paths.manifest]; },
    v => { delete v[recordPath]; },
  ]) {
    const edited = { ...values }; mutate(edited);
    assert.equal(S.checkIsolatedCommit(Object.keys(edited), browserMetadata.browserMetadataOptions(edited)).ok, false);
  }
});

test('metadata rejects executable, symlink, unsupported and unmerged tuples plus invalid UTF8 and forged OIDs', () => {
  const { values, paths, recordPath } = browserMetadata.browserMetadataWorld();
  for (const file of [paths.manifest, paths.plan, recordPath]) {
    for (const mode of ['100755', '120000', '160000', '100600']) {
      const options = browserMetadata.browserMetadataOptions(values), read = options.readTuple;
      options.readTuple = (ref, rel) => { const row = read(ref, rel); return rel === file ? { ...row, mode } : row; };
      assert.equal(S.checkIsolatedCommit(Object.keys(values), options).ok, false, `${file}: ${mode}`);
    }
    for (const replace of [row => ({ ...row, oid: '0'.repeat(40) }), row => ({ ...row, stage: 2 }), () => null]) {
      const options = browserMetadata.browserMetadataOptions(values), read = options.readTuple;
      options.readTuple = (ref, rel) => rel === file ? replace(read(ref, rel)) : read(ref, rel);
      assert.equal(S.checkIsolatedCommit(Object.keys(values), options).ok, false, file);
    }
    const invalid = { ...values, [file]: Buffer.concat([Buffer.from(values[file]), Buffer.from([0xff])]) };
    assert.equal(S.checkIsolatedCommit(Object.keys(values), browserMetadata.browserMetadataOptions(invalid)).ok, false);
  }
});

test('unchanged inherited browser records require neither proof nor trailer for ordinary source work', () => {
  const { values } = browserMetadata.browserMetadataWorld(), options = browserMetadata.browserMetadataOptions(values, values);
  options.runVerify = () => assert.fail('unchanged records are not a new split');
  assert.equal(S.checkIsolatedCommit(['lib/ordinary.js'], options).ok, true);
  assert.equal(S.checkCommitMessage('ordinary source edit', ['lib/ordinary.js'], options).ok, true);
});

test('browser merge inherits only a complete byte-and-mode-identical family from one parent', () => {
  const { entry, paths, recordPath, values } = browserMetadata.browserMetadataWorld();
  const part = 'public/js/catalog/parts/01.js';
  const owner = { ...JSON.parse(values[paths.manifest]), files: [entry, part] };
  const complete = { ...values, [paths.manifest]: JSON.stringify(owner),
    [entry]: 'module.exports = require("./catalog/parts/01");\n', [part]: 'module.exports = {};\n' };
  for (const algorithm of ['sha1', 'sha256']) for (const ref of ['HEAD', 'MERGE_HEAD']) {
    for (const files of [[paths.manifest], [recordPath], Object.keys(complete)]) {
      const options = { ...browserMetadata.browserMetadataOptions(complete, ref === 'HEAD' ? complete : {},
        algorithm, ref === 'MERGE_HEAD' ? complete : {}), mergeCommit: true };
      options.runVerify = () => assert.fail(`inherited ${ref} family must not be re-proven`);
      const result = S.checkIsolatedCommit(files, options);
      assert.equal(result.ok, true, result.reason);
      assert.equal(S.checkCommitMessage('merge verified family', files, options).ok, true);
    }
  }
});

test('browser inheritance refuses partial, edited, mixed-parent and tampered member tuples', () => {
  const { entry, paths, recordPath, values } = browserMetadata.browserMetadataWorld();
  const part = 'public/js/catalog/parts/01.js';
  const complete = { ...values, [paths.manifest]: JSON.stringify({
    ...JSON.parse(values[paths.manifest]), files: [entry, part] }),
    [entry]: 'module.exports = require("./catalog/parts/01");\n', [part]: 'module.exports = {};\n' };
  const extra = 'public/js/catalog/parts/02.js';
  const extended = { ...complete, [extra]: 'module.exports = 4;\n',
    [paths.manifest]: JSON.stringify({ ...JSON.parse(complete[paths.manifest]), files: [entry, part, extra] }) };
  const cases = [
    { staged: { ...complete, [part]: 'module.exports = 2;\n' } },
    { staged: { ...complete, [part]: undefined } },
    { staged: { ...complete, [paths.manifest]: complete[paths.manifest] + '\n' } },
    { staged: { ...complete, [recordPath]: complete[recordPath] + '\n' } },
    { incoming: { ...complete, [recordPath]: undefined } },
    { staged: { ...complete, [part]: 'module.exports = 2;\n' },
      incoming: { ...complete, [entry]: 'module.exports = 3;\n', [part]: 'module.exports = 2;\n' }, head: complete },
    { staged: { ...extended, [extra]: 'module.exports = 5;\n' }, head: complete, incoming: extended,
      files: [recordPath] },
    { tuple: row => ({ ...row, mode: '100755' }) },
    { tuple: row => ({ ...row, oid: '0'.repeat(40) }) },
    { tuple: row => ({ ...row, stage: 2 }) },
    { head: {}, incoming: {} },
    { mergeCommit: false },
  ];
  for (const [index, scenario] of cases.entries()) {
    const staged = scenario.staged || complete;
    const options = { ...browserMetadata.browserMetadataOptions(staged, scenario.head || {}, 'sha1',
      scenario.incoming || complete), mergeCommit: scenario.mergeCommit !== false };
    if (scenario.tuple) {
      const read = options.readTuple;
      options.readTuple = (ref, file) => ref === ':' && file === part
        ? scenario.tuple(read(ref, file)) : read(ref, file);
    }
    options.runVerify = args => { options.seen.push(args); return { status: 1, stdout: 'fresh proof required' }; };
    const files = scenario.files || [paths.manifest, recordPath];
    const result = S.checkIsolatedCommit(files, options);
    assert.equal(result.ok, false, `scenario ${index}: ${result.reason}`);
    assert.equal(options.seen.length, 1, `scenario ${index} must request a fresh proof`);
    assert.equal(S.checkCommitMessage('merge without fresh proof', files, options).ok, false);
  }
});
// The split metadata-relocation
// contract lives in its own registration helper; every symbol it uses is handed in here.
{
  const { isSplitMetadataRelocation, parseStagedChanges, manifestPathFor, layoutDirFor } =
    require('../../../tools/split-file/metadata-relocation');
  const { entryHeader, stateText } = require('../../../tools/split-file/emit-cjs.js');
  const { stagedIdenticalRenames, retargetRenamedPaths, checkIsolatedCommit } = require('../../../tools/check-isolated-commit');
  require('../../helpers/split-metadata-relocation-contracts.js').registerSplitMetadataRelocationContracts({
    test, assert, crypto, CTM_DIR: S.CTM_DIR, RULE_TEXT: S.RULE_TEXT,
    planPathFor: S.planPathFor, manifestPathFor, layoutDirFor, entryHeader, stateText, parseStagedChanges,
    isSplitMetadataRelocation, stagedIdenticalRenames, retargetRenamedPaths,
    detectSplitCommit: S.detectSplitCommit, checkIsolatedCommit, checkCommitMessage: S.checkCommitMessage,
    stagedReader: browserMetadata.stagedReader, parentReader: browserMetadata.parentReader,
  });
}
// design rule: THE QUARANTINE RELEASE FENCE (tools/quarantine-release-guard.js). A commit
// that REMOVES a quarantine-ledger entry is refused until `refs/landing/validated/main` (V) has proved
// the commit that ADDED that entry, and an override via a commit-message trailer is possible. (a)-(g)
// drive the staged (commit-msg) half, (h) the landed RANGE half the landing queue re-runs, (i) the
// queue's own release sweep. Every case builds its own scratch repo, so no ref can be read through
// another case's.
{
  const guard = require('../../../tools/quarantine-release-guard.js');
  const FENCE_LEDGER = 'tests/quarantine.json';
  const fenceEntry = (over = {}) => ({
    file: 'tests/example.test.js', test: 'a flaky case', evidence: 'deflake 10/10',
    owner: 'fixture', created: '2026-11-01', expires: '2099-01-01', ...over,
  });
  const fenceLedger = (entries) => `${JSON.stringify({ entries }, null, 2)}\n`;

 // The ADD commit is `quarantine`'s commit; `stage` writes a new ledger body, stages it and runs the
 // staged half against V as it stands. Returned shas are what V is moved to, never computed by hand.
  function fenceRepo(t, { quarantine = fenceEntry(), base = fenceLedger([]) } = {}) {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'g6-quarantine-fence-')));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const git = (...args) => S.spawnSync('git', args, { cwd: root, encoding: 'utf8' });
    git('init', '-q');
    git('config', 'user.email', 'fixture@example.test');
    git('config', 'user.name', 'Fixture');
 // The fence SKIPS a released row whose file the release tree does not carry (a
 // test the release deletes). This fixture releases a row whose test is still present, so the file
 // must exist from the base commit on -- otherwise `blobAt` reads the staged index as missing and
 // the whole-file receipt rule is skipped, letting every release look valid.
    browserMetadata.writeFixtureFile(root, fenceEntry().file, "'use strict';\n// the quarantined test\n");
    browserMetadata.writeFixtureFile(root, FENCE_LEDGER, base);
    git('add', '-A');
    git('commit', '-qm', 'base');
    const baseSha = git('rev-parse', 'HEAD').stdout.trim();
    browserMetadata.writeFixtureFile(root, FENCE_LEDGER, fenceLedger([quarantine]));
    git('add', '-A');
    git('commit', '-qm', `quarantine ${quarantine.test}`);
    const addSha = git('rev-parse', 'HEAD').stdout.trim();
    const stage = (text, message = null) => {
      browserMetadata.writeFixtureFile(root, FENCE_LEDGER, text);
      git('add', '-A');
      return guard.checkQuarantineRelease({ cwd: root, files: [FENCE_LEDGER], message });
    };
    const commit = (text, message) => {
      browserMetadata.writeFixtureFile(root, FENCE_LEDGER, text);
      git('add', '-A');
      git('commit', '-qm', message);
      return git('rev-parse', 'HEAD').stdout.trim();
    };
    return { root, git, baseSha, addSha, stage, commit };
  }
  const validateAt = (repo, sha) => repo.git('update-ref', 'refs/landing/validated/main', sha);
 // V passing the quarantine commit is
 // NOT enough — `git merge-base --is-ancestor X X` is true, so a V moved ONTO the quarantine commit by a
 // probe that SKIPPED the quarantined cases released them with no fix at all. V must be moved PAST it
 // with one ordinary (non-ledger) change, which is what a real fix commit is.
  const fixPast = (repo, name = 'lib/fixed-after-quarantine.js') => {
    fs.mkdirSync(path.join(repo.root, path.dirname(name)), { recursive: true });
    fs.writeFileSync(path.join(repo.root, name), '// the fix the release is waiting for\n');
    repo.git('add', '-A');
    repo.git('commit', '-qm', `fix: repair ${name}`);
    const sha = repo.git('rev-parse', 'HEAD').stdout.trim();
    validateAt(repo, sha);
    return sha;
  };

  // The release receipt (carried as a commit MESSAGE trailer): the whole-file
  // pass receipt a release must carry. `sha` is the commit the run tested (the main tip for the
  // commit-msg phase). It is NO LONGER a tracked tree file: the fence reads it from the release commit's
  // MESSAGE (`receiptLib.receiptsFromMessage`) or, for the queue sweep, from the producer's STORE -- so a
  // case builds the trailer with the module's own `receiptTrailerLine` and appends it to the message.
  const receiptLib = require('../../../tools/whole-file-pass-receipt.js');
  function receiptDoc(file, sha, layout = 'tools') {
    return receiptLib.buildReceipt({
      file, layout, sha, testBlob: '', runs: 3, passed: 3, failed: 0, at: '2026-12-01T00:00:00.000Z', producer: 'test-fixture',
    });
  }
  function receiptTrailer(file, sha, layout = 'tools') {
    return receiptLib.receiptTrailerLine(receiptDoc(file, sha, layout));
  }
  // The commit-msg phase reads the receipt from the MESSAGE it is handed and compares its sha to
  // `refs/heads/main`; point that ref at the run's commit so the receipt names the main tip the release
  // is checked against. Returns the trailer line the caller appends to the release message.
  function stageReceipt(repo, file, sha, layout = 'tools') {
    repo.git('update-ref', 'refs/heads/main', sha);
    return receiptTrailer(file, sha, layout);
  }
  // The SWEEP has no release commit to carry the receipt, so it reads the detached producer's STORE
  // (`<storeRoot>/<flat>.<layout>.json`, the store-relative name `receiptPath` yields). Write the copy
  // the sweep's reader looks for.
  function writeStoreReceipt(storeRoot, file, sha, layout = 'tools') {
    const abs = path.join(storeRoot, receiptLib.receiptPath(file, layout));
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, `${JSON.stringify(receiptDoc(file, sha, layout))}\n`);
    return storeRoot;
  }

  test('(a) a release V has not proved is refused, naming the entry, its quarantine commit and V', (t) => {
    const repo = fenceRepo(t);
    validateAt(repo, repo.baseSha);
    const result = repo.stage(fenceLedger([]), 'release the flaky case');
    assert.equal(result.ok, false, result.reason);
    assert.match(result.reason, /QUARANTINE RELEASE REFUSED/);
    assert.ok(result.reason.includes('tests/example.test.js :: a flaky case'), result.reason);
    assert.ok(result.reason.includes(repo.addSha), result.reason);
    assert.ok(result.reason.includes(repo.baseSha), result.reason);
    assert.match(result.reason, /Quarantine-Release-Override/);
  });

  test('(b) the same release is accepted once V passes the quarantine commit', (t) => {
    const repo = fenceRepo(t);
    validateAt(repo, repo.baseSha);
    assert.equal(repo.stage(fenceLedger([]), 'release').ok, false);
    validateAt(repo, repo.addSha);
 // The release must also carry a whole-file pass receipt naming the main tip; without it the
 // release is refused, and with it (V proven) it is admitted.
    assert.equal(repo.stage(fenceLedger([]), 'release').ok, false);
    const trailer = stageReceipt(repo, fenceEntry().file, repo.addSha);
    const result = repo.stage(fenceLedger([]), `release\n\n${trailer}`);
    assert.equal(result.ok, true, result.reason);
    assert.match(result.reason, /no unvalidated release/);
  });

  test('(c) the override trailer with text is accepted, and an empty one is refused', (t) => {
    const repo = fenceRepo(t);
    validateAt(repo, repo.baseSha);
    const accepted = repo.stage(fenceLedger([]), 'release\n\nQuarantine-Release-Override: an explicit release authorization\n');
    assert.equal(accepted.ok, true, accepted.reason);
    assert.equal(accepted.override, 'an explicit release authorization');
    const empty = repo.stage(fenceLedger([]), 'release\n\nQuarantine-Release-Override:\n');
    assert.equal(empty.ok, false);
    assert.equal(empty.override, undefined);
 // Trailing prose after the trailer does not hide it, and a bare mention in the body is not a trailer.
    assert.equal(repo.stage(fenceLedger([]), 'release\n\nQuarantine-Release-Override: an explicit release authorization\n\nmore prose\n').ok, true);
    assert.equal(repo.stage(fenceLedger([]), 'the Quarantine-Release-Override: is discussed here\n').ok, false);
  });

  test('(d) a missing V ref is a notice, never a refusal', (t) => {
    const repo = fenceRepo(t);
    repo.git('update-ref', '-d', 'refs/landing/validated/main');
    const result = repo.stage(fenceLedger([]), 'release');
    assert.equal(result.ok, true, result.reason);
    assert.equal(result.notice, true);
    assert.match(result.reason, /does not resolve/);
    assert.doesNotMatch(result.reason, /REFUSED/);
  });

  test('(e) removing an expired entry is expiry, not a release', (t) => {
    const repo = fenceRepo(t, { quarantine: fenceEntry({ expires: '2020-01-01' }) });
    validateAt(repo, repo.baseSha);
    assert.equal(repo.stage(fenceLedger([]), 'drop the expired entry').ok, true);
  });

  test('(f) adding an entry is unaffected, and an unrelated commit skips the fence', (t) => {
    const repo = fenceRepo(t);
    validateAt(repo, repo.baseSha);
    const added = repo.stage(fenceLedger([fenceEntry(), fenceEntry({ test: 'a second flaky case' })]), 'add another');
    assert.equal(added.ok, true, added.reason);
    const staged = repo.stage(fenceLedger([]), 'release');
    assert.equal(staged.ok, false, 'the first entry is still unproved');
    const unrelated = guard.checkQuarantineRelease({ cwd: repo.root, files: ['lib/other.js'], message: 'x' });
    assert.equal(unrelated.ok, true);
    assert.equal(unrelated.skipped, true);
  });

  test('(h) the RANGE half refuses a release inside V..tip and honours the range trailer', (t) => {
    const repo = fenceRepo(t);
    validateAt(repo, repo.baseSha);
    // The release commit carries the tools receipt as a `Whole-File-Pass-Receipt:` trailer in its
    // OWN message -- the range phase reads the release commit's message, never a tree file.
    const trailer = receiptTrailer(fenceEntry().file, repo.addSha);
    const tip = repo.commit(fenceLedger([]), `release the flaky case (auto)\n\n${trailer}`);
    const refused = guard.checkQuarantineReleaseRange({ cwd: repo.root, from: repo.baseSha, to: tip });
    assert.equal(refused.ok, false, refused.reason);
    assert.ok(refused.reason.includes('tests/example.test.js :: a flaky case'), refused.reason);
    assert.ok(refused.reason.includes(repo.addSha), refused.reason);
    assert.equal(refused.releases.length, 1);
    // An explicit trailer on the range's own commit admits it... (the receipt trailer stays, so the only
    // rule under test is the override).
    repo.git('commit', '-q', '--amend', '-m', `release the flaky case (auto)\n\n${trailer}\nQuarantine-Release-Override: an explicit release authorization\n`);
    const overridden = guard.checkQuarantineReleaseRange({ cwd: repo.root, from: repo.baseSha, to: repo.git('rev-parse', 'HEAD').stdout.trim() });
    assert.equal(overridden.ok, true, overridden.reason);
    assert.equal(overridden.override, 'an explicit release authorization');
    // ...and so does the fence passing the quarantine commit, with no override trailer at all.
    repo.git('commit', '-q', '--amend', '-m', `release the flaky case (auto)\n\n${trailer}`);
    const amended = repo.git('rev-parse', 'HEAD').stdout.trim();
    assert.equal(guard.checkQuarantineReleaseRange({ cwd: repo.root, from: repo.baseSha, to: amended }).ok, false);
    validateAt(repo, repo.addSha);
    assert.equal(guard.checkQuarantineReleaseRange({ cwd: repo.root, from: repo.baseSha, to: amended }).ok, true);
  });

  test('(i) the queue sweep holds an unproved candidate and keeps a proved one', (t) => {
    const repo = fenceRepo(t);
    validateAt(repo, repo.baseSha);
    const held = guard.filterReleaseCandidates({ cwd: repo.root, ledger: FENCE_LEDGER, candidates: [{ ...fenceEntry(), reason: '3 passes' }] });
    assert.equal(held.validated, repo.baseSha);
    assert.equal(held.kept.length, 0);
    assert.equal(held.held.length, 1);
    assert.equal(held.held[0].add, repo.addSha);
    assert.equal(held.held[0].reason, 'quarantine_release_unvalidated');
 // V ON the quarantine commit is still not proof: the row was landed by that very commit and
 // nothing has changed since, so the sweep holds it exactly as it held the candidate above.
    validateAt(repo, repo.addSha);
    const onQuarantine = guard.filterReleaseCandidates({ cwd: repo.root, ledger: FENCE_LEDGER, candidates: [{ ...fenceEntry(), reason: '3 passes' }] });
    assert.equal(onQuarantine.kept.length, 0);
    assert.equal(onQuarantine.held[0].reason, 'no_fix_in_v');
 // A real fix PAST the quarantine commit is what releases it -- and so is the whole-file pass
 // receipt at the tip the sweep reads.
    const fix = fixPast(repo);
    assert.notEqual(fix, repo.addSha);
    // The SWEEP reads the receipt from the producer's STORE, not a tree file -- and
    // without a store root it holds the row as `receipt_missing`.
    const storeRoot = path.join(repo.root, 'receipt-producer', 'store');
    const sweptWithoutStore = guard.filterReleaseCandidates({ cwd: repo.root, ledger: FENCE_LEDGER, candidates: [{ ...fenceEntry(), reason: '3 passes' }] });
    assert.equal(sweptWithoutStore.kept.length, 0);
    assert.equal(sweptWithoutStore.held[0].reason, 'receipt_missing');
    writeStoreReceipt(storeRoot, fenceEntry().file, fix);
    const proved = guard.filterReleaseCandidates({ cwd: repo.root, ledger: FENCE_LEDGER, candidates: [{ ...fenceEntry(), reason: '3 passes' }], receiptStore: storeRoot });
    assert.equal(proved.kept.length, 1);
    assert.equal(proved.held.length, 0);
 // An expired candidate is never held, and a checkout with no fence holds nothing.
    repo.git('update-ref', '-d', 'refs/landing/validated/main');
    const noFence = guard.filterReleaseCandidates({ cwd: repo.root, ledger: FENCE_LEDGER, candidates: [{ ...fenceEntry(), reason: '3 passes' }] });
    assert.equal(noFence.validated, null);
    assert.equal(noFence.kept.length, 1);
  });

 // merge-first's train is a MERGE (`train.buildBatchTrain` -> `commit-tree <tree> -p <head> -p
 // <member.tip>`), and `git diff-tree -r <merge>` prints NOTHING -- so this case pins the reader the
 // queue actually needs: a release that entered through a submitted branch and was resolved into the
 // merge must still be refused, even though no commit after V looks like a plain removal on its own
 // parent chain.
  test('(j) a release resolved into a MERGE commit is still refused (the merge-first train shape)', (t) => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'g6-quarantine-merge-')));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const git = (...args) => S.spawnSync('git', args, { cwd: root, encoding: 'utf8' });
    const write = (text) => browserMetadata.writeFixtureFile(root, FENCE_LEDGER, text);
    git('init', '-q');
    git('config', 'user.email', 'fixture@example.test');
    git('config', 'user.name', 'Fixture');
    write(fenceLedger([]));
    git('add', '-A');
    git('commit', '-qm', 'base');
    const baseSha = git('rev-parse', 'HEAD').stdout.trim();
    const trunk = git('rev-parse', '--abbrev-ref', 'HEAD').stdout.trim();
    write(fenceLedger([fenceEntry()]));
    git('add', '-A');
    git('commit', '-qm', 'quarantine the flaky case');
    git('checkout', '-q', '-b', 'feature', baseSha);
    write(fenceLedger([fenceEntry({ test: 'the other case' })]));
    git('add', '-A');
    git('commit', '-qm', 'add another entry');
    git('checkout', '-q', trunk);
    assert.notEqual(git('merge', '--no-ff', '-m', 'train: merge feature', 'feature').status, 0,
      'the two branches both rewrite the ledger, so the train has a conflict to resolve');
    write(fenceLedger([]));
    git('add', '-A');
    git('commit', '-qm', 'train: resolve the ledger');
    const tip = git('rev-parse', 'HEAD').stdout.trim();
    git('update-ref', 'refs/landing/validated/main', baseSha);
 // The gap this case exists for: a merge commit has no `diff-tree -r` output at all.
    assert.equal(git('diff-tree', '--no-commit-id', '--name-only', '-r', tip).stdout.trim(), '');
    assert.match(git('diff', '--name-only', `${tip}^`, tip).stdout, /tests\/quarantine\.json/);
    const refused = guard.checkQuarantineReleaseRange({ cwd: root, from: baseSha, to: tip });
    assert.equal(refused.ok, false, refused.reason);
    assert.ok(refused.reason.includes('tests/example.test.js :: a flaky case'), refused.reason);
  });

 // incident: a release must not OUTLIVE its fix. The red-fixer convention stamps the same
 // red-fixer request id on the fix commit and on the release (`(red-fixer <id> ...)`), so the guard can
 // resolve the release to its fix and refuse once the never_block responder has auto-reverted that fix
 // (the release then re-adds a red main had already proved green).
  test('(k) a release whose fix was reverted after it committed is refused', (t) => {
    const repo = fenceRepo(t);
    browserMetadata.writeFixtureFile(repo.root, 'lib/fixed.js', 'module.exports = 1;\n');
    repo.git('add', '-A');
    repo.git('commit', '-qm', 'fix(ctm): dial the thing (red-fixer deadbeefdeadbeef cafebabecafebabe)');
    const fixSha = repo.git('rev-parse', 'HEAD').stdout.trim();
    // The release commit carries the tools receipt as a trailer in its own message (the sha it names
    // is the fix commit's).
    const kTrailer = receiptTrailer(fenceEntry().file, fixSha);
    const releaseTip = repo.commit(fenceLedger([]), `chore(quarantine): release tests/example.test.js (red-fixer deadbeefdeadbeef, isolated)\n\n${kTrailer}`);
    validateAt(repo, repo.addSha);
 // While the fix is on main the release is admitted -- the rule is not a blanket refusal.
    const onMain = guard.checkQuarantineReleaseRange({ cwd: repo.root, from: repo.baseSha, to: releaseTip });
    assert.equal(onMain.ok, true, onMain.reason);
 // The responder reverts the fix AFTER the release committed: main no longer carries it.
    repo.git('revert', '--no-edit', fixSha);
    const afterRevert = repo.git('rev-parse', 'HEAD').stdout.trim();
    const refused = guard.checkQuarantineReleaseRange({ cwd: repo.root, from: repo.baseSha, to: afterRevert });
    assert.equal(refused.ok, false, refused.reason);
    assert.match(refused.reason, /not on main/);
    assert.ok(refused.reason.includes(fixSha), refused.reason);
    assert.deepStrictEqual(refused.fixReverts.map((row) => row.sha), [fixSha]);
    assert.equal(refused.fixReverts[0].reason, 'fix_reverted');
 // An explicit override clears this refusal exactly as it clears the unvalidated-release one (the
 // revert line is kept, so the fix is still read as reverted and only the trailer admits it).
    const revertMsg = repo.git('log', '-1', '--format=%B', afterRevert).stdout.trimEnd();
    repo.git('commit', '-q', '--amend', '-m', `${revertMsg}\n\nQuarantine-Release-Override: an explicit release authorization`);
    const overridden = guard.checkQuarantineReleaseRange({ cwd: repo.root, from: repo.baseSha, to: repo.git('rev-parse', 'HEAD').stdout.trim() });
    assert.equal(overridden.ok, true, overridden.reason);
    assert.equal(overridden.override, 'an explicit release authorization');
  });

 // The STRUCTURAL spelling of the same fact: a machine-generated release names its fix with the
 // `Quarantine-Release-Fix:` trailer. A fix still on main is allowed; a sha this history does not hold
 // (a rollback, or a trailer naming a foreign commit) is refused.
  test('(l) a release whose trailer-named fix is on main is allowed; a foreign sha is refused', (t) => {
    const repo = fenceRepo(t);
    browserMetadata.writeFixtureFile(repo.root, 'lib/fixed.js', 'module.exports = 1;\n');
    repo.git('add', '-A');
    repo.git('commit', '-qm', 'fix(ctm): the thing');
    const fixSha = repo.git('rev-parse', 'HEAD').stdout.trim();
    validateAt(repo, repo.addSha);
    // The release must carry a whole-file pass receipt naming the main tip (`refs/heads/main`).
    const trailer = stageReceipt(repo, fenceEntry().file, fixSha);
    const named = repo.stage(fenceLedger([]), `chore(quarantine): release tests/example.test.js (isolated)\n\nQuarantine-Release-Fix: ${fixSha}\n${trailer}`);
    assert.equal(named.ok, true, named.reason);
    const foreign = repo.stage(
      fenceLedger([]),
      `chore(quarantine): release tests/example.test.js (isolated)\n\nQuarantine-Release-Fix: 0123456789abcdef0123456789abcdef01234567\n${trailer}`,
    );
    assert.equal(foreign.ok, false, foreign.reason);
    assert.match(foreign.reason, /not in this history/);
  });

 // A release with V proved but NO whole-file pass receipt is refused on the receipt,
 // and the refusal names the producer command. With the receipt staged it is admitted (the (b) shape).
  test('(m) a release with no whole-file pass receipt is refused, naming the producer command', (t) => {
    const repo = fenceRepo(t);
    validateAt(repo, repo.addSha);
    const result = repo.stage(fenceLedger([]), 'release the flaky case');
    assert.equal(result.ok, false, result.reason);
    assert.match(result.reason, /whole-file pass receipt/);
    assert.equal(result.receipts.length, 1, JSON.stringify(result.receipts));
    assert.equal(result.receipts[0].reason, 'missing');
    assert.equal(result.receipts[0].layout, 'tools');
    assert.ok(result.reason.includes('bash tools/deflake.sh tests/example.test.js 3'), result.reason);
    // The receipt trailer the release message carries is the proof; it turns the same release green.
    const trailer = stageReceipt(repo, fenceEntry().file, repo.addSha);
    assert.equal(repo.stage(fenceLedger([]), `release the flaky case\n\n${trailer}`).ok, true);
  });

 // A LANE THAT MERGES THE TARGET INTO ITS BRANCH IS NOT RELEASING ANYTHING. `main`
 // had an isolated quarantine release; the lane branched from the base and merges main, so the STAGED index
 // carries main's release hunk. Read against the lane's first parent (HEAD) that looks like a release
 // the lane authored, and the fence refuses a merge commit as a stale-receipt release -- forcing lanes
 // to rebase instead of merge. The removal is INHERITED from a parent other than the first (MERGE_HEAD)
 // and is exempt from the release and receipt rules, judged PER ROW.
 //
 // `mergeRepo` builds the merge IN PROGRESS (MERGE_HEAD set): base carries two rows; `main` releases
 // `released` with a whole-file pass receipt -- or keeps it, with `targetReleases: false`; the
 // lane branches off the base and an unrelated change, then merges `main` and stages a resolution.
  function mergeRepo(t, { targetReleases = true } = {}) {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'g6-quarantine-merge-release-')));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const git = (...args) => S.spawnSync('git', args, { cwd: root, encoding: 'utf8' });
    const write = (rel, text) => browserMetadata.writeFixtureFile(root, rel, text);
    git('init', '-q');
    git('config', 'user.email', 'fixture@example.test');
    git('config', 'user.name', 'Fixture');
    git('checkout', '-q', '-b', 'main');
    const released = fenceEntry();
 // `kept` gets its OWN file. The whole-file receipt is keyed by FILE, so while both rows
 // shared `tests/example.test.js` the receipt main wrote for `released` also covered `kept`, and the
 // old commit-msg tree-equality arm refused `kept` only because main's TREE differed -- never because
 // the file failed. The commit path now uses the sweep's range arm (a receipt naming an older ancestor
 // is accepted while the file is untouched), so `kept` must be a file with NO receipt for the
 // "no receipt" premise to hold. Every assertion is unchanged.
    const kept = fenceEntry({ file: 'tests/example-kept.test.js', test: 'the target keeps this row' });
 // EACH row's test FILE must be present in the tree, or the whole-file receipt rule is skipped
 // for it (see the same note in `fenceRepo`). `released` (main releases it carrying a receipt) and
 // `kept` (the LANE releases it with none) both need their file to exist -- `kept`'s is its own, so
 // a shared `tests/example.test.js` write alone leaves `kept` absent from the tree and the fence
 // finds no unvalidated release.
    write(released.file, "'use strict';\n// the quarantined test\n");
    write(kept.file, "'use strict';\n// the row the target keeps\n");
    write(FENCE_LEDGER, fenceLedger([released, kept]));
    git('add', '-A');
    git('commit', '-qm', 'base: quarantine two rows');
    const baseSha = git('rev-parse', 'HEAD').stdout.trim();
    let mainTrailer = '';
    if (targetReleases) {
      // main releases `released`, carrying the receipt it was proved with as a trailer in its OWN
      // commit message -- the receipt names the tip main deflaked (the base), exactly as the commit-msg
      // phase stages it.
      mainTrailer = `\n\n${receiptTrailer(released.file, baseSha)}`;
      write(FENCE_LEDGER, fenceLedger([kept]));
    } else {
 // main keeps both rows; its own commit is unrelated to the ledger.
      write('lib/main-other.js', 'module.exports = 2;\n');
    }
    git('add', '-A');
    git('commit', '-qm', `${targetReleases ? 'chore(quarantine): release the first row (isolated)' : 'feat: unrelated main change'}${mainTrailer}`);
    const mainTip = git('rev-parse', 'HEAD').stdout.trim();
 // V has passed the quarantine, so the V rule is satisfied: the only rule that can fire on an
 // inherited removal is the receipt one.
    git('update-ref', 'refs/landing/validated/main', mainTip);
    git('checkout', '-q', '-b', 'lane', baseSha);
    write('lib/lane-feature.js', 'module.exports = 1;\n');
    git('add', '-A');
    git('commit', '-qm', 'feat: unrelated lane change');
    git('merge', '--no-commit', '--no-ff', 'main');
    const stageLedger = (text, message = 'merge(main): integrate main into the lane\n') => {
      write(FENCE_LEDGER, text);
      git('add', '-A');
      const files = git('diff', '--cached', '--no-renames', '--name-only').stdout.split('\n').filter(Boolean);
      return guard.checkQuarantineRelease({ cwd: root, files, message });
    };
    return { root, git, baseSha, mainTip, released, kept, stageLedger };
  }

  test('merging a target that released a row with a receipt is allowed (the removal is inherited)', (t) => {
    const repo = mergeRepo(t);
    const result = repo.stageLedger(fenceLedger([repo.kept]));
    assert.equal(result.ok, true, result.reason);
    assert.equal(result.receipts, undefined, 'the inherited row must not be reported as a release');
    assert.equal(result.violations, undefined);
  });

  test('a merge that also removes a row of its own with no receipt is refused, naming only its own row', (t) => {
    const repo = mergeRepo(t);
    const result = repo.stageLedger(fenceLedger([]));
    assert.equal(result.ok, false, result.reason);
    assert.ok(result.reason.includes(repo.kept.test), result.reason);
    assert.ok(!result.reason.includes(repo.released.test),
      `the inherited row must not be named as the lane's release:\n${result.reason}`);
  });

  test('a plain (non-merge) commit that removes the same row with no receipt is still refused', (t) => {
    const repo = fenceRepo(t);
    validateAt(repo, repo.addSha);
    const result = repo.stage(fenceLedger([]), 'release the flaky case');
    assert.equal(result.ok, false, result.reason);
    assert.match(result.reason, /whole-file pass receipt/);
    assert.equal(result.receipts.length, 1, JSON.stringify(result.receipts));
  });

  test("a merge whose resolution differs from the target's blob for the row is authored, so it is checked", (t) => {
 // The target KEEPS the row the lane's resolution removes: the staged blob (absent) differs from the
 // target's blob (present), so the row is the lane's own release and is refused, not inherited.
    const keptByTarget = mergeRepo(t, { targetReleases: false });
    const refused = keptByTarget.stageLedger(fenceLedger([keptByTarget.kept]));
    assert.equal(refused.ok, false, refused.reason);
    assert.ok(refused.reason.includes(keptByTarget.released.test), refused.reason);
    assert.equal(refused.receipts.length, 1, JSON.stringify(refused.receipts));
 // The other direction: the lane RE-ADDS (edits) the row the target released, so the staged blob
 // differs from the target's for that row too -- and a re-add is judged the lane's own change, never
 // an inherited absence, so it is not a release at all.
    const releasedByTarget = mergeRepo(t);
    const edited = { ...releasedByTarget.released, evidence: 'edited by the lane, differs from the target blob' };
    const readded = releasedByTarget.stageLedger(fenceLedger([edited, releasedByTarget.kept]));
    assert.equal(readded.ok, true, readded.reason);
    assert.equal(readded.receipts, undefined);
  });

 // The other half of the judgment, and the reason absence from the target alone is NOT enough: a row the
 // LANE added after the fork is absent from the target's ledger simply because the target never had it.
 // The staged twin of case (j) above (same rule, the staged half): the lane adds the row, merges the
 // target and resolves the ledger without it, and the row's add commit is not on the target's history --
 // so the release is the lane's own, not an inherited one, and is checked.
  test('a merge whose resolution drops a row the other parent never held is authored, so it is refused', (t) => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'g6-quarantine-merge-lane-own-')));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const git = (...args) => S.spawnSync('git', args, { cwd: root, encoding: 'utf8' });
    const write = (rel, text) => browserMetadata.writeFixtureFile(root, rel, text);
    git('init', '-q');
    git('config', 'user.email', 'fixture@example.test');
    git('config', 'user.name', 'Fixture');
    git('checkout', '-q', '-b', 'main');
    write(FENCE_LEDGER, fenceLedger([]));
    git('add', '-A');
    git('commit', '-qm', 'base: no rows');
    const baseSha = git('rev-parse', 'HEAD').stdout.trim();
 // The fence must be active: with no V at all the guard declines to check (nothing is proved yet).
    git('update-ref', 'refs/landing/validated/main', baseSha);
 // The target moves on with an unrelated change. It never holds the row the lane adds.
    write('lib/main-other.js', 'module.exports = 2;\n');
    git('add', '-A');
    git('commit', '-qm', 'feat: unrelated main change');
    git('checkout', '-q', '-b', 'lane', baseSha);
    const laneRow = fenceEntry({ test: 'the lane quarantined this one itself' });
    write(FENCE_LEDGER, fenceLedger([laneRow]));
    git('add', '-A');
    git('commit', '-qm', 'quarantine the lane row');
    git('merge', '--no-commit', '--no-ff', 'main');
    assert.ok(fs.existsSync(path.join(root, '.git', 'MERGE_HEAD')), 'the merge must be in progress');
    write(FENCE_LEDGER, fenceLedger([]));
    git('add', '-A');
    const files = git('diff', '--cached', '--no-renames', '--name-only').stdout.split('\n').filter(Boolean);
    const result = guard.checkQuarantineRelease({ cwd: root, files, message: 'merge(main): integrate main into the lane\n' });
    assert.equal(result.ok, false, result.reason);
    assert.ok(result.reason.includes(laneRow.test), result.reason);
  });
}
