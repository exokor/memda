'use strict';

// A METADATA RELOCATION of an existing split is not a new split.
//
// An earlier rule tried to keep the ORIGINAL metadata filenames through a move of a split. That was wrong:
// tools/logical-source.js planPathFor, the export's split-ledger check and
// tools/split-file/{verify,rebase}.js all derive the metadata name from the CURRENT entry, so a plan
// left under the historical name is a plan nothing can find (the OSS export exits 2 with
// OSS_SPLIT_LEDGER). The current rule renames BOTH metadata files to the canonical current-entry slug and
// reproduces, byte for byte, the two generated files (the loader's six-comment header and the state
// file) the producer derives from the plan. That is what this suite proves: the proof accepts exactly
// that pair, and every deviation stays on the ordinary split path -- staged plan, `verify --staged`,
// and a `Split-File:` trailer.
//
// This whole block used to be the tail of tests/check-isolated-commit.test.js, which had reached the
// 1500-line entry cap. It is an authorised structural extraction: every dependency is handed to the
// registration call below, and the adversarial semantic cases of the earlier rule remain covered under the canonical identity
// contract (extended for the relocation).
//
// Nothing here stages anything, reads the real index, or depends on the clock or the environment:
// the readers are maps.

function registerSplitMetadataRelocationContracts({
  test, assert, crypto, CTM_DIR, RULE_TEXT,
  planPathFor, manifestPathFor, layoutDirFor, entryHeader, stateText, parseStagedChanges,
  isSplitMetadataRelocation, stagedIdenticalRenames, retargetRenamedPaths,
  detectSplitCommit, checkIsolatedCommit, checkCommitMessage, stagedReader, parentReader,
}) {
  const sha256 = (text) => crypto.createHash('sha256').update(text).digest('hex');
  const ZERO_OID = '0'.repeat(40);
  const escapeRe = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

 // The two dirs of one relocation: a test-tier move, exactly the shape of the real one
 // (`packages/ctm/tests/…` -> `packages/ctm/tests-integration/…`).
  const OLD_LAYOUT = `${CTM_DIR}/tests/legacy`;
  const NEW_LAYOUT = `${CTM_DIR}/tests-integration/legacy`;

 // A complete relocation world: the HEAD metadata/sources, the staged metadata/sources, and the raw
 // Git records the commit must carry for it. Built from producer output (entryHeader/stateText)
 // rather than from hand-copied text, so "the two generated files are exactly the ones
 // tools/split-file.js writes" is the fixture's premise, not its assumption.
  function buildRelocation(oldDir, newDir) {
    const oldEntry = `${oldDir}.js`;
    const newEntry = `${newDir}.js`;
    const oldManifestPath = manifestPathFor(oldEntry);
    const newManifestPath = manifestPathFor(newEntry);
    const oldPlanPath = planPathFor(oldEntry);
    const newPlanPath = planPathFor(newEntry);
 // The relocation as an INDEPENDENT textual substitution of the moved directory (deliberately NOT
 // the checker's own retargetRenamedPaths walk).
    const moved = (rel) => rel.split(oldDir).join(newDir);

    const oldFiles = [oldEntry, `${oldDir}/state.js`, `${oldDir}/parts/01.js`,
      `${oldDir}/parts/02.js`, `${oldDir}/init/01.js`, `${oldDir}/init/02.js`];
    const newFiles = oldFiles.map(moved);

    const headPlanText = `${JSON.stringify({
      version: 1,
      entry: oldEntry,
      kind: 'node-test-shared',
      target: 1000,
      cap: 1500,
      sourceSha256: 'ab'.repeat(32),
      layout: { dir: oldDir, state: 'state.js', parts: 'parts', init: 'init' },
      parts: [{ id: '01', alias: 'pthing', names: ['thing'], ranges: [[1, 12]] },
        { id: '02', alias: 'pother', names: ['other'], ranges: [[13, 24]] }],
      init: [{ id: '01', ranges: [[1, 4]] }, { id: '02', ranges: [[5, 9]] }],
      state: { pure: ['thing', 'other'], bound: [`${oldDir}/state.js`],
        kinds: { thing: `${oldDir}/parts/01.js`, other: `${oldDir}/parts/02.js` } },
      ledgers: { manual: [], regenerate: [], relocate: [], retarget: [] },
      notes: [],
      refusals: [],
    }, null, 2)}\n`;
    const headManifestText = `${JSON.stringify({
      version: 1,
      entry: oldEntry,
      kind: 'node-test-shared',
      planSha256: sha256(headPlanText),
      state: `${oldDir}/state.js`,
      files: [...oldFiles],
      names: { thing: `${oldDir}/parts/01.js`, other: `${oldDir}/parts/02.js` },
      splices: [{ file: `${oldDir}/parts/01.js`, name: 'thing', originalLine: 27 }],
      oversize: [],
    }, null, 2)}\n`;

    const newPlanText = moved(headPlanText);
    const newManifestText = (() => {
      const manifest = JSON.parse(moved(headManifestText));
      manifest.planSha256 = sha256(newPlanText);
      return `${JSON.stringify(manifest, null, 2)}\n`;
    })();

 // The loader: the producer's own six-comment header, then a body that does NOT move (every require
 // is relative to the loader). The state file is exactly stateText for its own plan.
    const loaderBody = [
      "'use strict';",
      "const S = require('./thing.test/state');",
      'S.__module = module; S.__require = require;',
      "require('./thing.test/parts/01');",
      "require('./thing.test/parts/02');",
      "require('./thing.test/init/01');",
      "require('./thing.test/init/02');",
      '',
    ].join('\n');
    const headLoaderText = `${entryHeader(JSON.parse(headPlanText), oldPlanPath).join('\n')}\n${loaderBody}`;
    const newLoaderText = `${entryHeader(JSON.parse(newPlanText), newPlanPath).join('\n')}\n${loaderBody}`;
    const part01 = 'module.exports = { thing: 1 };\n';
    const part02 = 'module.exports = { other: 2 };\n';
    const init01 = "// init one\nrequire('./state');\n";
    const init02 = '// init two\n';

 // The raw Git records the commit carries: D/A for the four files whose bytes change (both metadata
 // files, the loader header, the state header) and R100 for the files that only move.
    const record = (oldMode, newMode, oldOid, newOid, status, oldPath, newPath) =>
      `:${oldMode} ${newMode} ${oldOid} ${newOid} ${status}\0${oldPath}\0${newPath ? `${newPath}\0` : ''}`;
    const deleted = (rel, oid) => record('100644', '000000', oid, ZERO_OID, 'D', rel);
    const added = (rel, oid) => record('000000', '100644', ZERO_OID, oid, 'A', rel);
    const renamed = (from, to, oid, mode = '100644') => record(mode, mode, oid, oid, 'R100', from, to);
    const raw = [
      deleted(oldManifestPath, '1'.repeat(40)), added(newManifestPath, '2'.repeat(40)),
      deleted(oldPlanPath, '3'.repeat(40)), added(newPlanPath, '4'.repeat(40)),
      deleted(oldEntry, '5'.repeat(40)), added(newEntry, '6'.repeat(40)),
      deleted(`${oldDir}/state.js`, '7'.repeat(40)), added(`${newDir}/state.js`, '8'.repeat(40)),
      renamed(`${oldDir}/parts/01.js`, `${newDir}/parts/01.js`, 'a'.repeat(40)),
      renamed(`${oldDir}/parts/02.js`, `${newDir}/parts/02.js`, 'b'.repeat(40)),
      renamed(`${oldDir}/init/01.js`, `${newDir}/init/01.js`, 'c'.repeat(40)),
      renamed(`${oldDir}/init/02.js`, `${newDir}/init/02.js`, 'd'.repeat(40)),
    ].join('');

    return {
      oldDir, newDir, oldEntry, newEntry, oldManifestPath, newManifestPath, oldPlanPath, newPlanPath,
      oldFiles, newFiles, headPlanText, newPlanText, headManifestText, newManifestText,
      headLoaderText, newLoaderText, raw, deleted, added, renamed, record, moved,
      head: {
        [oldManifestPath]: headManifestText,
        [oldPlanPath]: headPlanText,
        [oldEntry]: headLoaderText,
        [`${oldDir}/state.js`]: stateText(oldPlanPath),
        [`${oldDir}/parts/01.js`]: part01,
        [`${oldDir}/parts/02.js`]: part02,
        [`${oldDir}/init/01.js`]: init01,
        [`${oldDir}/init/02.js`]: init02,
      },
      staged: {
        [newManifestPath]: newManifestText,
        [newPlanPath]: newPlanText,
        [newEntry]: newLoaderText,
        [`${newDir}/state.js`]: stateText(newPlanPath),
        [`${newDir}/parts/01.js`]: part01,
        [`${newDir}/parts/02.js`]: part02,
        [`${newDir}/init/01.js`]: init01,
        [`${newDir}/init/02.js`]: init02,
      },
    };
  }

  const RELOCATED = buildRelocation(OLD_LAYOUT, NEW_LAYOUT);
 // A SECOND complete relocation, of a different source tree, for the "a valid pair is exactly one
 // pair" rule: a commit can name more than one candidate manifest, and only the one whose own layout
 // closure the staged manifest carries may prove.
  const SECOND = buildRelocation(`${CTM_DIR}/tests/legacy-floor`, `${CTM_DIR}/tests-integration/legacy-floor`);

 // A world a test hands the checker. `readParent` answers only for HEAD (a metadata proof relocates
 // FROM HEAD; MERGE_HEAD is a separate rule), `readRawRenames` is the raw change text the one
 // strict parser consumes, and the default verifier reports the proof NOT holding -- which is where
 // every refusal case must end up.
 // A reader that throws for ONE path and answers normally for every other: the fault lands on a single
 // read, so the proof reaches the leg under test instead of refusing at the first content read. That
 // matters because the proof reads two KINDS of thing -- content it must compare, and the ABSENCE of a
 // path from a revision -- and only the second kind can be faked by a swallowed fault.
 // `readStaged(rel)` takes one argument and `readParent(ref, rel)` two; the path is always the last.
  function faultOn(reader, paths) {
    const faults = new Set([].concat(paths || []));
    return (...args) => {
      const rel = args[args.length - 1];
      if (faults.has(rel)) throw new Error(`fixture selective read fault: ${rel}`);
      return reader(...args);
    };
  }

  function relocationWorld(overrides = {}) {
    const sets = [RELOCATED, ...(overrides.extra || [])];
    const head = Object.assign({}, ...sets.map((set) => set.head), overrides.head || {});
    const staged = Object.assign({}, ...sets.map((set) => set.staged), overrides.staged || {});
    return {
      files: overrides.files || [RELOCATED.newManifestPath, RELOCATED.newPlanPath, ...RELOCATED.newFiles],
      options: {
        readStaged: faultOn(stagedReader(staged), overrides.faultStagedOn),
        readParent: faultOn(parentReader({ HEAD: head }), overrides.faultHeadOn),
        readRawRenames: overrides.rawThrows
          ? () => { throw new Error('fixture raw-reader fault'); }
          : () => (overrides.raw === undefined ? sets.map((set) => set.raw).join('') : overrides.raw),
        runVerify: overrides.runVerify || (() => ({ status: 1, stdout: 'MISMATCH\n', stderr: '' })),
      },
    };
  }

  function editJson(text, edit) {
    const document = JSON.parse(text);
    edit(document);
    return `${JSON.stringify(document, null, 2)}\n`;
  }

  test('the strict raw parser accepts a complete diff and refuses every malformed one', () => {
    const records = parseStagedChanges(RELOCATED.raw);
    assert.equal(records.length, 12);
    assert.deepEqual({ ...records[0] }, {
      oldMode: '100644', newMode: '000000', oldOid: '1'.repeat(40), newOid: ZERO_OID,
      status: 'D', oldPath: RELOCATED.oldManifestPath, newPath: RELOCATED.oldManifestPath,
    });
    assert.deepEqual({ ...records[8] }, {
      oldMode: '100644', newMode: '100644', oldOid: 'a'.repeat(40), newOid: 'a'.repeat(40),
      status: 'R100', oldPath: `${OLD_LAYOUT}/parts/01.js`, newPath: `${NEW_LAYOUT}/parts/01.js`,
    });
    assert.deepEqual(parseStagedChanges(''), []);
 // The R100 filter the ledgers already used is exactly this parser plus mode/oid equality: only the
 // moved untouched files count, and a mode or a blob change removes one.
    assert.deepEqual([...stagedIdenticalRenames(RELOCATED.raw)], [
      [`${OLD_LAYOUT}/parts/01.js`, `${NEW_LAYOUT}/parts/01.js`],
      [`${OLD_LAYOUT}/parts/02.js`, `${NEW_LAYOUT}/parts/02.js`],
      [`${OLD_LAYOUT}/init/01.js`, `${NEW_LAYOUT}/init/01.js`],
      [`${OLD_LAYOUT}/init/02.js`, `${NEW_LAYOUT}/init/02.js`],
    ]);
 // A mode change or a blob change on the moved path is NOT an identical rename, so the ledgers keep
 // their existing semantics: one filter over one parser.
    assert.equal(stagedIdenticalRenames(
      `:100644 100755 ${'e'.repeat(40)} ${'e'.repeat(40)} R100\0${RELOCATED.oldEntry}\0${RELOCATED.newEntry}\0`).size, 0);
    assert.equal(stagedIdenticalRenames(
      `:100644 100644 ${'e'.repeat(40)} ${'f'.repeat(40)} R100\0a\0b\0`).size, 0);
 // A D/A pair is the same move: the filter is about identity, not about which record shape git chose.
    assert.equal(stagedIdenticalRenames(
      RELOCATED.deleted(RELOCATED.oldEntry, 'e'.repeat(40)) + RELOCATED.added(RELOCATED.newEntry, 'e'.repeat(40))).size, 0);

 // Scores. git-diff-format: C and R are ALWAYS followed by a similarity score, and M MAY carry a
 // dissimilarity score for a rewrite -- so a scored M is a real record, not a malformed one, and the
 // score never exceeds 100. One valid diff carries all three shapes at once, and the R100 extraction
 // the ledgers rely on is untouched by the two non-R100 records beside it.
    const scored = `:100644 100644 ${'a'.repeat(40)} ${'b'.repeat(40)} M80\0${OLD_LAYOUT}/parts/01.js\0`
      + `:100644 100644 ${'c'.repeat(40)} ${'c'.repeat(40)} R100\0${OLD_LAYOUT}/parts/02.js\0${NEW_LAYOUT}/parts/02.js\0`
      + `:100644 100644 ${'d'.repeat(40)} ${'e'.repeat(40)} C75\0${OLD_LAYOUT}/init/01.js\0${NEW_LAYOUT}/init/01.js\0`;
    const parsedScored = parseStagedChanges(scored);
    assert.deepEqual(parsedScored.map((record) => record.status), ['M80', 'R100', 'C75']);
    assert.deepEqual({ ...parsedScored[0] }, {
      oldMode: '100644', newMode: '100644', oldOid: 'a'.repeat(40), newOid: 'b'.repeat(40),
      status: 'M80', oldPath: `${OLD_LAYOUT}/parts/01.js`, newPath: `${OLD_LAYOUT}/parts/01.js`,
    });
    assert.deepEqual({ ...parsedScored[1] }, {
      oldMode: '100644', newMode: '100644', oldOid: 'c'.repeat(40), newOid: 'c'.repeat(40),
      status: 'R100', oldPath: `${OLD_LAYOUT}/parts/02.js`, newPath: `${NEW_LAYOUT}/parts/02.js`,
    });
    assert.deepEqual({ ...parsedScored[2] }, {
      oldMode: '100644', newMode: '100644', oldOid: 'd'.repeat(40), newOid: 'e'.repeat(40),
      status: 'C75', oldPath: `${OLD_LAYOUT}/init/01.js`, newPath: `${NEW_LAYOUT}/init/01.js`,
    });
    assert.deepEqual([...stagedIdenticalRenames(scored)], [[`${OLD_LAYOUT}/parts/02.js`, `${NEW_LAYOUT}/parts/02.js`]],
      'a scored M and a C are not identical renames: only the R100 pair counts');
 // A bare M and both boundary scores are inside the documented 0..100 range.
    assert.equal(parseStagedChanges(`:100644 100644 ${'a'.repeat(40)} ${'a'.repeat(40)} M\0x\0`)[0].status, 'M');
    assert.equal(parseStagedChanges(`:100644 100644 ${'a'.repeat(40)} ${'a'.repeat(40)} M0\0x\0`)[0].status, 'M0');
    assert.equal(parseStagedChanges(`:100644 100644 ${'a'.repeat(40)} ${'a'.repeat(40)} M100\0x\0`)[0].status, 'M100');
    assert.equal(parseStagedChanges(`:100644 100644 ${'a'.repeat(40)} ${'a'.repeat(40)} R0\0x\0y\0`)[0].status, 'R0');

    const rejects = {
      'a non-string': null,
      'a partial trailing record': RELOCATED.raw.slice(0, -1),
      'a header with four fields': `:100644 100644 ${'a'.repeat(40)} M\0x\0`,
      'a header with six fields': `:100644 100644 ${'a'.repeat(40)} ${'a'.repeat(40)} M extra\0x\0`,
      'an unknown status': `:100644 100644 ${'a'.repeat(40)} ${'a'.repeat(40)} Q\0x\0`,
      'a short object id': `:100644 100644 ${'a'.repeat(39)} ${'a'.repeat(40)} M\0x\0`,
      'a non-hex object id': `:100644 100644 ${'z'.repeat(40)} ${'a'.repeat(40)} M\0x\0`,
      'a mode that is not six octal digits': `:10644 100644 ${'a'.repeat(40)} ${'a'.repeat(40)} M\0x\0`,
      'a rename without its score': `:100644 100644 ${'a'.repeat(40)} ${'a'.repeat(40)} R\0x\0y\0`,
      'a copy without its score': `:100644 100644 ${'a'.repeat(40)} ${'a'.repeat(40)} C\0x\0y\0`,
      'a rename scored above 100': `:100644 100644 ${'a'.repeat(40)} ${'a'.repeat(40)} R101\0x\0y\0`,
      'a copy scored above 100': `:100644 100644 ${'a'.repeat(40)} ${'a'.repeat(40)} C101\0x\0y\0`,
      'a scored modify above 100': `:100644 100644 ${'a'.repeat(40)} ${'a'.repeat(40)} M101\0x\0`,
      'a four-digit score': `:100644 100644 ${'a'.repeat(40)} ${'a'.repeat(40)} M1000\0x\0`,
 // Only C, R (always) and M (for a rewrite) are ever scored: a score on any other status is a
 // record git does not write, so the whole diff is not one this proof understands.
      'a score on a status git never scores': `:100644 100644 ${'a'.repeat(40)} ${'a'.repeat(40)} A90\0x\0`,
      'a score on a delete': `:100644 000000 ${'a'.repeat(40)} ${ZERO_OID} D90\0x\0`,
      'a rename missing its new path': `:100644 100644 ${'a'.repeat(40)} ${'a'.repeat(40)} R100\0x\0`,
      'an empty path': `:100644 100644 ${'a'.repeat(40)} ${'a'.repeat(40)} M\0\0`,
      'a repeated path': `:100644 100644 ${'a'.repeat(40)} ${'a'.repeat(40)} M\0x\0`
        + `:100644 100644 ${'a'.repeat(40)} ${'a'.repeat(40)} M\0x\0`,
    };
    for (const [label, raw] of Object.entries(rejects)) {
      assert.equal(parseStagedChanges(raw), null, label);
    }
 // SHA-256 object ids are a real repository shape and parse like SHA-1 ones.
    assert.equal(parseStagedChanges(`:100644 100644 ${'a'.repeat(64)} ${'a'.repeat(64)} M\0x\0`).length, 1);
  });

  test('the pure proof accepts the canonical relocation and refuses every unprovable input', () => {
    const args = {
      manifestPath: RELOCATED.newManifestPath,
      readStaged: stagedReader(RELOCATED.staged),
 // One-argument readers, the shape the pure proof calls: the manifest and the plan are asked for by
 // PATH, and HEAD is the only revision it may consult (MERGE_HEAD is a separate rule).
      readHead: (rel) => (Object.prototype.hasOwnProperty.call(RELOCATED.head, rel) ? RELOCATED.head[rel] : null),
      changes: parseStagedChanges(RELOCATED.raw),
      planPathFor,
      retargetRenamedPaths,
    };
 // The canonical identity itself: BOTH metadata names are derived from their own entry, so the
 // pair really did move, and the plan name is not the historical one.
    assert.equal(RELOCATED.oldManifestPath, `lint/split-manifests/${OLD_LAYOUT.split('/').join('-')}.js.json`);
    assert.equal(RELOCATED.newManifestPath, `lint/split-manifests/${NEW_LAYOUT.split('/').join('-')}.js.json`);
    assert.notEqual(RELOCATED.oldManifestPath, RELOCATED.newManifestPath);
    assert.equal(layoutDirFor(RELOCATED.oldEntry), OLD_LAYOUT);
    assert.equal(layoutDirFor(RELOCATED.newEntry), NEW_LAYOUT);
    assert.notEqual(RELOCATED.oldPlanPath, RELOCATED.newPlanPath);

    assert.equal(isSplitMetadataRelocation(args), true);
    const no = (label, overrides) => assert.equal(isSplitMetadataRelocation({ ...args, ...overrides }), false, label);
    no('no manifest path', { manifestPath: '' });
    no('no readers', { readStaged: undefined, readHead: undefined });
    no('no planPathFor', { planPathFor: undefined });
    no('no retarget walk', { retargetRenamedPaths: undefined });
    no('no change records', { changes: [] });
    no('a null change list', { changes: null });
    no('a non-array change list', { changes: {} });
    no('HEAD holds no manifest', { readHead: () => null });
    no('HEAD manifest is not JSON', { readHead: () => '<html>' });
    no('HEAD holds no plan', { readHead: (rel) => (rel === RELOCATED.oldPlanPath ? null : RELOCATED.head[rel] ?? null) });
    no('the plan is not staged', { readStaged: (rel) => (rel === RELOCATED.newPlanPath ? null : RELOCATED.staged[rel] ?? null) });
    no('the staged plan is not JSON', { readStaged: (rel) => (rel === RELOCATED.newPlanPath ? 'not json' : RELOCATED.staged[rel] ?? null) });
    no('a stale HEAD plan digest', { readHead: (rel) => (rel === RELOCATED.oldManifestPath
      ? RELOCATED.headManifestText.replace(/"[0-9a-f]{64}"/, `"${'e'.repeat(64)}"`) : RELOCATED.head[rel] ?? null) });
    no('an unsafe entry', { readHead: (rel) => (rel === RELOCATED.oldManifestPath
      ? editJson(RELOCATED.headManifestText, (m) => { m.entry = '../escape.js'; }) : RELOCATED.head[rel] ?? null) });
    no('no change records for the pair', { changes: parseStagedChanges(RELOCATED.renamed('x', 'y', 'e'.repeat(40))) });
 // A reader that THROWS is "cannot prove", not a crash and not consent: the boolean contract is total.
    no('a throwing HEAD reader', { readHead: () => { throw new Error('fixture read fault'); } });
    no('a throwing staged reader', { readStaged: () => { throw new Error('fixture read fault'); } });
 // SELECTIVE faults: a reader that answers everything except ONE path -- the path a NEGATIVE leg asks
 // about. "The index no longer holds the old loader" and "HEAD does not hold the new loader" are
 // claims only a reader that ANSWERED can support; a swallowed fault must never be read as absence,
 // or a reader that simply cannot see a path would fabricate the relocation proof.
    no('a faulted index read of the moved-away loader', {
      readStaged: faultOn(args.readStaged, RELOCATED.oldEntry),
    });
    no('a faulted index read of the moved-away state file', {
      readStaged: faultOn(args.readStaged, `${OLD_LAYOUT}/state.js`),
    });
    no('a faulted HEAD read of the new loader', {
      readHead: faultOn(args.readHead, RELOCATED.newEntry),
    });
    no('a faulted HEAD read of the new manifest', {
      readHead: faultOn(args.readHead, RELOCATED.newManifestPath),
    });

 // The metadata name is part of the identity this proof claims: a manifest staged under the
 // HISTORICAL (alias) name, or a plan left there, is not the canonical pair however faithful its
 // bytes are -- the earlier rule admitted exactly this, and it is what broke the OSS export.
    assert.equal(isSplitMetadataRelocation({ ...args, manifestPath: RELOCATED.oldManifestPath }), false,
      'a manifest under the historical alias is not the canonical pair');
    assert.equal(isSplitMetadataRelocation({
      ...args,
      readStaged: (rel) => (rel === RELOCATED.oldPlanPath ? null : RELOCATED.staged[rel] ?? null),
      readHead: (rel) => (rel === RELOCATED.oldPlanPath ? null : RELOCATED.head[rel] ?? null),
    }), false, 'a plan left under the historical name is not the canonical pair');
  });

  test('a canonical relocation is not a split at pre-commit, commit-msg or batch level, and runs no verifier', () => {
    const world = relocationWorld({ runVerify: () => { throw new Error('a proved relocation must not run the split verifier'); } });
    assert.equal(detectSplitCommit([RELOCATED.newManifestPath], world.options), null);
    const result = checkIsolatedCommit(world.files, world.options);
    assert.equal(result.ok, true, result.reason);
    assert.equal(result.exemption, undefined, 'no split exemption is claimed: there is no split here');
    assert.equal(checkCommitMessage('chore(tests): move the split into its tier\n\nbody\n', world.files, world.options).ok, true);
  });

  test('a new or edited manifest stays on the existing full-proof path, refused without plan or trailer', () => {
    const stagedManifest = (edit) => ({ staged: { [RELOCATED.newManifestPath]: editJson(RELOCATED.newManifestText, edit) } });
    const stagedPlan = (edit) => ({ staged: { [RELOCATED.newPlanPath]: editJson(RELOCATED.newPlanText, edit) } });
 // The entry and its files moved but the plan's own `layout.dir` still spells the old directory: a
 // PARTIAL retarget is not a relocation, even with a self-consistent manifest digest.
    const partialRetarget = RELOCATED.headPlanText.replace(OLD_LAYOUT, NEW_LAYOUT);
    const partialMove = relocationWorld({
      staged: { [RELOCATED.newPlanPath]: partialRetarget,
        [RELOCATED.newManifestPath]: editJson(RELOCATED.newManifestText, (m) => { m.planSha256 = sha256(partialRetarget); }) },
    });
 // A pair whose plan REHASHES COHERENTLY on both sides -- each manifest carries the digest of its own
 // plan bytes -- so a refusal has to come from the plan/entry/layout coherence itself, never from a
 // stale digest. An unrelated path value is simply not a key in the substitution, so the
 // exact-retarget comparison alone would admit these: the proof checks the plans name THIS pair first.
    const rehashedPair = (edit) => {
      const headPlan = editJson(RELOCATED.headPlanText, edit);
      const stagedPlan = editJson(RELOCATED.newPlanText, edit);
      const withDigest = (planText, manifestText) => editJson(manifestText, (m) => { m.planSha256 = sha256(planText); });
      return relocationWorld({
        head: { [RELOCATED.oldPlanPath]: headPlan,
          [RELOCATED.oldManifestPath]: withDigest(headPlan, RELOCATED.headManifestText) },
        staged: { [RELOCATED.newPlanPath]: stagedPlan,
          [RELOCATED.newManifestPath]: withDigest(stagedPlan, RELOCATED.newManifestText) },
      });
    };
 // A generated-LOOKING header that is not the producer's exact bytes (one extra space), and the
 // producer's header with one of its six comment lines stripped: neither is the emitter's output, and
 // nothing here strips or normalises comments to make them match.
    const inexactHeader = (text) => text.replace('// Load order:', '//  Load order:');
    const strippedHeader = (text) => text.replace('// Do not edit by hand; edit the part or init file the code moved to.\n', '');
    const cases = [
      ['a brand-new manifest', relocationWorld({ head: { [RELOCATED.oldManifestPath]: null } })],
      ['the manifest staged under the historical alias', relocationWorld({
        staged: { [RELOCATED.oldManifestPath]: RELOCATED.newManifestText, [RELOCATED.newManifestPath]: null },
        files: [RELOCATED.oldManifestPath, RELOCATED.newPlanPath, ...RELOCATED.newFiles],
      })],
      ['a dropped emitted file', relocationWorld(stagedManifest((m) => { m.files = m.files.filter((f) => !f.endsWith('init/02.js')); }))],
      ['an added emitted file', relocationWorld(stagedManifest((m) => { m.files.push(`${NEW_LAYOUT}/parts/03-extra.js`); }))],
      ['an added manifest field', relocationWorld(stagedManifest((m) => { m.oversize = [{ path: RELOCATED.newEntry, lines: 1600, cap: 1500 }]; }))],
      ['an emitted file outside the one layout prefix', relocationWorld({
        head: { [RELOCATED.oldManifestPath]: editJson(RELOCATED.headManifestText, (m) => { m.files.push(`${OLD_LAYOUT}-other/parts/01.js`); }) },
      })],
      ['changed plan ranges', relocationWorld(stagedPlan((p) => { p.init[0].ranges = [[1, 5]]; }))],
      ['a changed sourceSha256', relocationWorld(stagedPlan((p) => { p.sourceSha256 = 'cd'.repeat(32); }))],
      ['a stale plan digest', relocationWorld(stagedManifest((m) => { m.planSha256 = sha256(RELOCATED.headPlanText); }))],
      ['a missing staged plan', relocationWorld({ staged: { [RELOCATED.newPlanPath]: null } })],
      ['an unreadable staged manifest', relocationWorld({ staged: { [RELOCATED.newManifestPath]: null } })],
      ['a malformed staged manifest', relocationWorld({ staged: { [RELOCATED.newManifestPath]: 'not json' } })],
      ['a partial move', relocationWorld({ raw: RELOCATED.raw.replace(RELOCATED.renamed(`${OLD_LAYOUT}/init/02.js`, `${NEW_LAYOUT}/init/02.js`, 'd'.repeat(40)), '') })],
      ['a moved file whose mode changed', relocationWorld({
        raw: RELOCATED.raw.replace(RELOCATED.added(RELOCATED.newEntry, '6'.repeat(40)),
          `:000000 100755 ${ZERO_OID} ${'6'.repeat(40)} A\0${RELOCATED.newEntry}\0`),
      })],
      ['a moved file whose body changed', relocationWorld({
        staged: { [`${NEW_LAYOUT}/parts/02.js`]: `${RELOCATED.staged[`${NEW_LAYOUT}/parts/02.js`]}// grafted\n` },
        raw: RELOCATED.raw.replace(RELOCATED.renamed(`${OLD_LAYOUT}/parts/02.js`, `${NEW_LAYOUT}/parts/02.js`, 'b'.repeat(40)),
          RELOCATED.deleted(`${OLD_LAYOUT}/parts/02.js`, 'b'.repeat(40)) + RELOCATED.added(`${NEW_LAYOUT}/parts/02.js`, 'f'.repeat(40))),
      })],
      ['a mutated body in an untouched emitted file', relocationWorld({
        staged: { [`${NEW_LAYOUT}/parts/01.js`]: `${RELOCATED.staged[`${NEW_LAYOUT}/parts/01.js`]}// grafted\n` },
      })],
      ['a generated-looking header that is not the producer\'s', relocationWorld({
        staged: { [RELOCATED.newEntry]: inexactHeader(RELOCATED.newLoaderText) },
      })],
      ['a stripped header comment', relocationWorld({
        staged: { [RELOCATED.newEntry]: strippedHeader(RELOCATED.newLoaderText) },
      })],
      ['a state file that is not exactly stateText', relocationWorld({
        staged: { [`${NEW_LAYOUT}/state.js`]: `${stateText(RELOCATED.newPlanPath)}// extra\n` },
      })],
      ['the old source kept in the index (a copy)', relocationWorld({
        staged: { [RELOCATED.oldEntry]: RELOCATED.headLoaderText },
      })],
      ['a target that already exists at HEAD', relocationWorld({
        head: { [RELOCATED.newEntry]: RELOCATED.newLoaderText },
      })],
      ['an unreadable change list', relocationWorld({ raw: null })],
      ['a malformed change list', relocationWorld({ raw: RELOCATED.raw.slice(0, -1) })],
 // The change set names the SAME candidate manifest twice: git never writes a path twice, so the
 // evidence is not a diff this proof understands and the manifest keeps its ordinary proof.
      ['a duplicated candidate path', relocationWorld({ raw: `${RELOCATED.raw}${RELOCATED.deleted(RELOCATED.oldManifestPath, '9'.repeat(40))}` })],
 // The records are a complete, valid relocation -- of a DIFFERENT split. Records and bytes must
 // agree on the SAME pair, so naming a candidate the staged pair is not a relocation of proves
 // nothing: the manifest stays a split owing its own verify proof.
      ['a candidate that names a different relocation', relocationWorld({ raw: SECOND.raw })],
      ['an unsafe emitted path', relocationWorld({
        head: { [RELOCATED.oldManifestPath]: editJson(RELOCATED.headManifestText, (m) => { m.files.push('../escape.js'); }) },
        staged: { [RELOCATED.newManifestPath]: editJson(RELOCATED.newManifestText, (m) => { m.files.push('../escape.js'); }) },
      })],
      ['a partial metadata retarget', partialMove],
      ['a rehashed plan naming an unrelated entry', rehashedPair((p) => { p.entry = `${OLD_LAYOUT}/..other.test.js`; })],
      ['a rehashed plan naming another layout directory', rehashedPair((p) => { p.layout.dir = `${OLD_LAYOUT}/other.test`; })],
      ['a rehashed plan carrying no layout directory', rehashedPair((p) => { delete p.layout; })],
      ['a throwing raw reader', relocationWorld({ rawThrows: true })],
 // Selective readers: everything answers except the one path the absence leg asks about. The proof
 // must NOT read that fault as "the path is gone" -- an unreadable revision cannot prove absence, so
 // the manifest keeps its ordinary split proof.
      ['a faulted index read of the moved-away loader', relocationWorld({ faultStagedOn: RELOCATED.oldEntry })],
      ['a faulted index read of the moved-away manifest', relocationWorld({ faultStagedOn: RELOCATED.oldManifestPath })],
      ['a faulted HEAD read of the new loader', relocationWorld({ faultHeadOn: RELOCATED.newEntry })],
      ['a faulted HEAD read of the new manifest', relocationWorld({ faultHeadOn: RELOCATED.newManifestPath })],
    ];
    for (const [label, world] of cases) {
      assert.ok(detectSplitCommit([world.files[0]], world.options), `${label}: the manifest must still be read as a split`);
      const result = checkIsolatedCommit(world.files, world.options);
      assert.equal(result.ok, false, `${label}: ${result.reason}`);
      assert.equal(checkCommitMessage('chore(tests): move the split\n\nbody\n', world.files, world.options).ok, false, label);
    }
 // The refusal still names the plan the existing rule asks for -- and that plan is the NEW entry's
 // canonical path, which is the whole point of the canonical name: nothing looks for the historical name.
    const refused = checkIsolatedCommit([RELOCATED.newManifestPath], relocationWorld({
      head: { [RELOCATED.oldManifestPath]: null }, staged: { [RELOCATED.newPlanPath]: null },
    }).options);
    assert.match(refused.reason, new RegExp(`but not its plan ${escapeRe(RELOCATED.newPlanPath)}`));
  });

  test('a genuinely new split is still admitted by its own proof and trailer', () => {
    const files = [RELOCATED.newManifestPath, RELOCATED.newPlanPath, ...RELOCATED.newFiles];
    const options = {
      readStaged: stagedReader({ [RELOCATED.newManifestPath]: RELOCATED.newManifestText, [RELOCATED.newPlanPath]: RELOCATED.newPlanText }),
      readParent: parentReader({ HEAD: {} }),
      readRawRenames: () => RELOCATED.raw,
      runVerify: () => ({ status: 0, stdout: '', stderr: '' }),
    };
    assert.deepEqual(detectSplitCommit([RELOCATED.newManifestPath], options), {
      entry: RELOCATED.newEntry, plan: RELOCATED.newPlanPath, manifestPath: RELOCATED.newManifestPath,
    });
    assert.equal(checkIsolatedCommit(files, options).ok, true);
    const trailer = `Split-File: ${RELOCATED.newEntry} plan=${sha256(RELOCATED.newPlanText)}`;
    assert.equal(checkCommitMessage(`split\n\n${trailer}\n`, files, options).ok, true);
    assert.equal(checkCommitMessage('split\n\nno trailer\n', files, options).ok, false);
    assert.equal(checkIsolatedCommit(files, { ...options,
      runVerify: () => ({ status: 1, stdout: 'DIFF\n', stderr: '' }) }).ok, false);
 // A faulted raw reader is the same story from the other side: the relocation proof cannot run, so the
 // split is proved the ordinary way -- verify plus trailer -- and is still admitted.
    const faulted = { ...options, readRawRenames: () => { throw new Error('fixture raw-reader fault'); } };
    assert.equal(checkIsolatedCommit(files, faulted).ok, true);
    assert.equal(checkCommitMessage(`split\n\n${trailer}\n`, files, faulted).ok, true);
  });

  test('an unrelated sensitive ratchet is still refused, not admitted because one manifest moved', () => {
    const baseline = `${CTM_DIR}/lint/test-file-count-baseline.json`;
    const world = relocationWorld();
    const result = checkIsolatedCommit([...world.files, baseline], world.options);
    assert.equal(result.ok, false);
    assert.ok(result.reason.startsWith(RULE_TEXT), result.reason);
    assert.deepEqual(result.sensitive, [baseline]);
 // The refusal names the ratchet as sensitive and every relocated file as the unrelated co-staged
 // edit: proving a relocation exempts the manifest/plan pair and nothing else in the commit.
    assert.deepEqual(result.offenders, world.files);
    assert.match(result.reason, new RegExp(`sensitive: ${escapeRe(baseline)}$`, 'm'));
 // With the ratchet on its own -- the isolation the rule asks for -- the same staged set passes.
    assert.equal(checkIsolatedCommit(world.files, world.options).ok, true);
  });
}

module.exports = { registerSplitMetadataRelocationContracts };
