'use strict';

// The accepted-set seam in `packages/shared/storage-brand.js`.
//
// WHAT IS PINNED HERE
//   * `acceptedStorageBrands(mine, accepted)` — the pure set builder: always contains `mine` first,
//     normalised, de-duplicated; a merely invalid entry is DROPPED and the wildcard `'*'` is refused
//     LOUDLY (it does not match BRAND_RE, so dropping it would silently refuse every peer).
//   * `storageBrandMismatch(mine, theirs, accepted = [])` — the one production line this changes
//     (`if (peer && peer === own)` becomes "or the peer's brand is in the accepted set"). Every row is
//     compared against THE BASE MODULE ITSELF, loaded from git, and not against an expectation this
//     file restates.
//   * the reply judge `replyStorageBrandMismatch(mine, {status, json, headers, accepted})`: of its
//     truth table (`packages/shared/storage-brand.js:100-118`) a non-empty accepted set may move EXACTLY TWO
//     rows — `2xx | differs` and `non-2xx (not the 409 above) | differs`. The table
//     has EIGHT rows, and all eight are pinned (an 8-row pin would fail on a ninth).
//   * the server gate `enforceStorageBrand(req, res, {mine, sendJson, accepted})`: the set reaches the
//     comparison only — the response header still carries this node's OWN brand.
//
// WHY IT LANDS INERT (the fleet auto-restarts onto main, so nothing here may change behaviour):
// This change adds no flag, no store and no environment read. With `accepted` omitted (the default
// `[]`) every verdict is byte-identical to base — asserted twice, by diffing verdicts against the
// base blob loaded from git and by scanning this module's CODE (comments stripped) for `process.env`,
// `require(` and any flag identifier.
//
// Run (from packages/ctm/): node bin/run-test-suite.js tests-integration/brand-accepted-set.test.js
// Integration tier: this file spawns `git` to load the base module below, so it is a process-spawning
// file and belongs in tests-integration/; the spawn is sanitized with sanitizedGitEnv().

const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test, before, after } = require('node:test');
const vm = require('node:vm');

const brand = require('@memda/shared/storage-brand');
const { readLogicalSource } = require('../tests/helpers/source-slice');
const { sanitizedGitEnv } = require('../../../tools/git-test-env.js');
// BASE_SHA pins a base commit for the non-vacuity assertions below; it is not present in a fresh
// single-commit history, so every assertion that loads the base module skips there (the shared
// helper's documented contract). Insert the base commit's own sha to run them.
const { requireGitObject } = require('../tests/helpers/git-history');

const REPO_ROOT = path.join(__dirname, '..', '..', '..');
const MODULE_LOGICAL_PATH = 'packages/shared/storage-brand.js';
// The base this change is diffed against. The comparison below loads this blob, so it is a
// real base comparison.
const BASE_SHA = '0000000000000000000000000000000000000000';
const HEADER = brand.STORAGE_BRAND_HEADER;

// Brand-free synthetic spellings: the mechanical rename in a published tree cannot touch them, so
// this file carries no brand literal of its own (the same convention as tests/brand-family.test.js).
const SELF = 'ctm-self-a0'; // this node's brand
const PEER = 'peerbrand-a0'; // the other family's brand, accepted while a window is open
const THIRD = 'thirdbrand-a0'; // a brand nobody accepted

// The base module's own output, recorded once and embedded as literal data so the proof
// below runs in EVERY layout -- no git object, no history, no skip. Recorded by loading the base
// commit's `packages/shared/storage-brand.js` blob in a vm and printing the verdicts; no value here
// was authored by hand.
//   * mismatch: storageBrandMismatch("ctm-self-a0", theirs) -- the `theirs` spread the tests
//     already use, third argument (accepted) OMITTED.
//   * reply: replyStorageBrandMismatch("ctm-self-a0", {status, json, headers}) over all eight ROWS,
//     `accepted` OMITTED.
//   * enforce: enforceStorageBrand(req, res, { mine }) over the same eight rows -- `request` is the
//     brand the row's request carried (null = no header at all), `header` is what the gate STAMPED,
//     `returned` is its return value.
const GOLDEN = {
  baseSha: "0000000000000000000000000000000000000000",
  mismatch: [
    { theirs: "", verdict: { ok: false, error: "storage_brand_mismatch", mine: "ctm-self-a0", theirs: null } },
    { theirs: "ctm-self-a0", verdict: null },
    { theirs: "peerbrand-a0", verdict: { ok: false, error: "storage_brand_mismatch", mine: "ctm-self-a0", theirs: "peerbrand-a0" } },
    { theirs: "thirdbrand-a0", verdict: { ok: false, error: "storage_brand_mismatch", mine: "ctm-self-a0", theirs: "thirdbrand-a0" } },
    { theirs: "  PeerBrand-A0  ", verdict: { ok: false, error: "storage_brand_mismatch", mine: "ctm-self-a0", theirs: "peerbrand-a0" } },
    { theirs: "Not A Brand", verdict: { ok: false, error: "storage_brand_mismatch", mine: "ctm-self-a0", theirs: null } },
    { theirs: null, verdict: { ok: false, error: "storage_brand_mismatch", mine: "ctm-self-a0", theirs: null } },
    { theirs: undefined, verdict: { ok: false, error: "storage_brand_mismatch", mine: "ctm-self-a0", theirs: null } },
    { theirs: 42, verdict: { ok: false, error: "storage_brand_mismatch", mine: "ctm-self-a0", theirs: null } },
  ],
  reply: [
    { label: "2xx | absent", verdict: { ok: false, error: "storage_brand_mismatch", mine: "ctm-self-a0", theirs: null } },
    { label: "2xx | differs", verdict: { ok: false, error: "storage_brand_mismatch", mine: "ctm-self-a0", theirs: "peerbrand-a0" } },
    { label: "2xx | equal", verdict: null },
    { label: "409 + error=storage_brand_mismatch | any", verdict: { ok: false, error: "storage_brand_mismatch", mine: "ctm-self-a0", theirs: "peerbrand-a0" } },
    { label: "non-2xx (not the 409 above) | absent", verdict: null },
    { label: "non-2xx (not the 409 above) | differs", verdict: { ok: false, error: "storage_brand_mismatch", mine: "ctm-self-a0", theirs: "peerbrand-a0" } },
    { label: "non-2xx (not the 409 above) | equal", verdict: null },
    { label: "0 (transport fault) | any", verdict: null },
  ],
  enforce: [
    { label: "2xx | absent", request: null, header: "ctm-self-a0", returned: false },
    { label: "2xx | differs", request: "peerbrand-a0", header: "ctm-self-a0", returned: false },
    { label: "2xx | equal", request: "ctm-self-a0", header: "ctm-self-a0", returned: true },
    { label: "409 + error=storage_brand_mismatch | any", request: "peerbrand-a0", header: "ctm-self-a0", returned: false },
    { label: "non-2xx (not the 409 above) | absent", request: null, header: "ctm-self-a0", returned: false },
    { label: "non-2xx (not the 409 above) | differs", request: "peerbrand-a0", header: "ctm-self-a0", returned: false },
    { label: "non-2xx (not the 409 above) | equal", request: "ctm-self-a0", header: "ctm-self-a0", returned: true },
    { label: "0 (transport fault) | any", request: "peerbrand-a0", header: "ctm-self-a0", returned: false },
  ],
};

/** A header bag answering `get(name)` for `value` under the real header name, null otherwise. */
function brandHeader(value) {
  const want = HEADER.toLowerCase();
  return { get: (name) => (String(name).toLowerCase() === want ? value : null) };
}

const ABSENT = { get: () => null };
const EQUAL = brandHeader(SELF);
const DIFFERS = brandHeader(PEER);
const DIFFERS_THIRD = brandHeader(THIRD);

/**
 * The reply judge's truth table (`packages/shared/storage-brand.js:100-118`) — EXACTLY EIGHT ROWS.
 * (`ROWS.length` is asserted). `mismatch` is the verdict AT BASE, which the
 * base module itself re-derives below — this column only says which row the label means.
 */
const ROWS = [
  { label: '2xx | absent', status: 200, headers: ABSENT, mismatch: true },
  { label: '2xx | differs', status: 200, headers: DIFFERS, mismatch: true, moves: true },
  { label: '2xx | equal', status: 200, headers: EQUAL, mismatch: false },
  { label: '409 + error=storage_brand_mismatch | any', status: 409, headers: DIFFERS, mismatch: true },
  { label: 'non-2xx (not the 409 above) | absent', status: 500, headers: ABSENT, mismatch: false },
  { label: 'non-2xx (not the 409 above) | differs', status: 500, headers: DIFFERS, mismatch: true, moves: true },
  { label: 'non-2xx (not the 409 above) | equal', status: 500, headers: EQUAL, mismatch: false },
  { label: '0 (transport fault) | any', status: 0, headers: DIFFERS, mismatch: false },
];

/** One truth-table row judged by `mod.replyStorageBrandMismatch`; `accepted === undefined` omits it. */
function judgeRow(mod, row, accepted) {
  const json = row.status === 409
    ? { ok: false, error: 'storage_brand_mismatch', mine: PEER }
    : { ok: row.status < 400 };
  const options = { status: row.status, json, headers: row.headers };
  if (accepted !== undefined) options.accepted = accepted;
  return mod.replyStorageBrandMismatch(SELF, options);
}

/** A node:http-shaped response double that records the headers the gate stamps. */
function responseDouble() {
  const headers = {};
  return { headers, res: { headersSent: false, setHeader: (name, value) => { headers[name] = value; } } };
}

/** A request double carrying `value` under the brand header (no header at all when undefined). */
function requestDouble(value) {
  return { headers: value === undefined ? {} : { [HEADER]: value } };
}

/**
 * The module AS IT IS AT BASE, loaded for real: the blob `git show <sha>:packages/shared/storage-brand.js` is
 * written to a temp path OUTSIDE the tree and executed there. Every comparison in this file is against
 * this module, so an inertness claim cannot be a restatement of the new implementation.
 */
// BASE_SHA is a commit of the source layout, so its blob sits at the source path even when this file
// runs from a tree whose directory names differ. The path is therefore found in the base commit's
// own tree, by file name: it holds exactly one storage-brand.js.
function basePathInCommit() {
  const names = execFileSync('git', ['ls-tree', '-r', '--name-only', BASE_SHA], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    env: sanitizedGitEnv(),
  }).split('\n').filter((name) => path.posix.basename(name) === 'storage-brand.js');
  assert.equal(names.length, 1, `base ${BASE_SHA} holds exactly one storage-brand.js (found ${JSON.stringify(names)})`);
  return names[0];
}

let baseCache = null;
function baseModule() {
  if (baseCache) return baseCache;
  const source = execFileSync('git', ['show', `${BASE_SHA}:${basePathInCommit()}`], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    maxBuffer: 8 * 1024 * 1024,
    env: sanitizedGitEnv(),
  });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'brand-a0-base-'));
  const file = path.join(dir, 'storage-brand.js');
  fs.writeFileSync(file, source);
  const loaded = { exports: {} };
  const wrapped = vm.runInThisContext(
    `(function (module, exports, __filename, __dirname) {\n${source}\n})`,
    { filename: file },
  );
  wrapped(loaded, loaded.exports, file, dir);
  baseCache = { source, mod: loaded.exports };
  return baseCache;
}

/** `source` with comments removed, so a scan judges what RUNS and not the prose documenting it (the
 *  accepted-set doc block deliberately uses the words "require" and "process.env" to promise neither). */
function stripComments(source) {
  return source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/[^\n]*/g, '$1');
}

/* ------------------------------------------------------------------------------------------------
 * The base comparison, row by row.
 * ---------------------------------------------------------------------------------------------- */

test('all eight truth-table rows return exactly the base verdict, with `accepted` omitted and with `[]`', (t) => {
  if (!requireGitObject(BASE_SHA, t)) return;
  const base = baseModule();
  assert.equal('acceptedStorageBrands' in base.mod, false, 'the loaded module IS the base file (no accepted-set export)');
  assert.equal(ROWS.length, 8, 'the truth table at packages/shared/storage-brand.js:100-118 has exactly eight rows');

  for (const row of ROWS) {
    const baseVerdict = judgeRow(base.mod, row, undefined);
    assert.equal(!!baseVerdict, row.mismatch, `base verdict for ${row.label}`);
    assert.deepEqual(judgeRow(brand, row, undefined), baseVerdict, `accepted omitted, ${row.label}`);
    assert.deepEqual(judgeRow(brand, row, []), baseVerdict, `accepted: [], ${row.label}`);
  }
});

test('the comparison itself — `storageBrandMismatch(mine, theirs)` with no third argument equals base for a spread of `theirs`', (t) => {
  if (!requireGitObject(BASE_SHA, t)) return;
  const base = baseModule();
  for (const theirs of ['', SELF, PEER, THIRD, '  PeerBrand-A0  ', 'Not A Brand', null, undefined, 42]) {
    const label = `theirs=${JSON.stringify(theirs)}`;
    const expected = base.mod.storageBrandMismatch(SELF, theirs);
    assert.deepEqual(brand.storageBrandMismatch(SELF, theirs), expected, `no third argument, ${label}`);
    assert.deepEqual(brand.storageBrandMismatch(SELF, theirs, []), expected, `accepted: [], ${label}`);
  }
  // `mine` resolves the same in both: a blank/invalid `mine` falls back to the build brand.
  for (const mine of [SELF, '', null, 'Not A Brand']) {
    assert.deepEqual(
      brand.storageBrandMismatch(mine, PEER, []),
      base.mod.storageBrandMismatch(mine, PEER),
      `mine=${JSON.stringify(mine)}`,
    );
  }
});

/* ------------------------------------------------------------------------------------------------
 * The embedded golden table: THE PROOF THAT ALWAYS RUNS. Every test above compares against the base
 * blob loaded out of git, which the open-source export's fresh, single-commit history cannot reach --
 * so there they SKIP, and the file that exists to prove the seam behaviour-preserving goes quiet
 * exactly where the mixed build matters. This test compares the current module against `GOLDEN`, the
 * base module's own printed verdict table embedded above as literal data: no git object, no history,
 * nothing conditional, in every layout.
 * ---------------------------------------------------------------------------------------------- */

test('the current module reproduces the base verdict table byte-for-byte (embedded — runs in every layout, no git history required)', () => {
  /* GOLDEN-TABLE-BEGIN */
  // 1. The comparison itself, `accepted` omitted, over the `theirs` spread the tests below use.
  for (const { theirs, verdict } of GOLDEN.mismatch) {
    assert.deepEqual(brand.storageBrandMismatch(SELF, theirs), verdict, `storageBrandMismatch(mine, ${JSON.stringify(theirs)})`);
  }

  // 2. The reply judge over all eight rows, `accepted` omitted.
  assert.equal(GOLDEN.reply.length, ROWS.length, 'the golden covers every row of the truth table');
  ROWS.forEach((row, index) => {
    const golden = GOLDEN.reply[index];
    assert.equal(golden.label, row.label, 'the golden rows are in ROWS order');
    assert.deepEqual({ label: row.label, verdict: judgeRow(brand, row, undefined) }, golden, `replyStorageBrandMismatch, accepted omitted, ${row.label}`);
  });

  // 3. The server gate over the same rows: the header it stamps and the value it returns.
  assert.equal(GOLDEN.enforce.length, ROWS.length, 'the golden covers every row of the truth table');
  ROWS.forEach((row, index) => {
    const golden = GOLDEN.enforce[index];
    const request = row.headers.get(HEADER);
    const { headers, res } = responseDouble();
    const returned = brand.enforceStorageBrand(requestDouble(request === null ? undefined : request), res, { mine: SELF });
    assert.deepEqual({ label: row.label, request, header: headers[HEADER], returned }, golden, `enforceStorageBrand, ${row.label}`);
  });
  /* GOLDEN-TABLE-END */

  // This test's own source, read back and searched. The slice between the two markers above
  // is the load-bearing body; the four forbidden mechanisms are spelled here from fragments, so this
  // scanner's own text can never satisfy the search it performs.
  const source = fs.readFileSync(__filename, 'utf8');
  const from = source.indexOf('/* GOLDEN-TABLE-BEGIN */');
  const to = source.indexOf('/* GOLDEN-TABLE-END */');
  assert.ok(from >= 0 && to > from, 'the golden body markers are present, in this order');
  const own = source.slice(from, to);
  assert.ok(own.includes('brand.enforceStorageBrand'), 'the slice really is this test\'s body');
  assert.ok(own.includes('GOLDEN.mismatch'), 'the slice covers all three pinned families');
  for (const [what, token] of [
    ['a git-object gate', ['requireGit', 'Object'].join('')],
    ['a skip', ['t.', 'skip'].join('')],
    ['a git child process', ['execFile', 'Sync'].join('')],
    ['the pinned base binding', ['BASE', '_SHA'].join('')],
  ]) {
    assert.equal(own.includes(token), false, `the embedded proof must not reach for ${what}`);
  }
});

/* ------------------------------------------------------------------------------------------------
 * The refusal body's shape.
 * ---------------------------------------------------------------------------------------------- */

test('a refusal carries exactly the sorted key set {error, mine, ok, theirs} and no extra field', (t) => {
  if (!requireGitObject(BASE_SHA, t)) return;
  const base = baseModule();
  const KEYS = ['error', 'mine', 'ok', 'theirs'];
  let refusals = 0;

  for (const row of ROWS) {
    for (const accepted of [undefined, [], [SELF, PEER]]) {
      const verdict = judgeRow(brand, row, accepted);
      if (!verdict) continue;
      refusals += 1;
      assert.deepEqual(Object.keys(verdict).sort(), KEYS, `${row.label}, accepted=${JSON.stringify(accepted)}`);
      assert.deepEqual(verdict, judgeRow(base.mod, row, undefined), `${row.label} values match base`);
    }
  }

  for (const [mine, theirs, accepted] of [[SELF, PEER, []], [SELF, THIRD, [SELF, PEER]], [SELF, '', [SELF, PEER]]]) {
    const verdict = brand.storageBrandMismatch(mine, theirs, accepted);
    refusals += 1;
    assert.deepEqual(Object.keys(verdict).sort(), KEYS, `storageBrandMismatch(${mine}, ${theirs})`);
    assert.deepEqual(verdict, base.mod.storageBrandMismatch(mine, theirs), `storageBrandMismatch(${mine}, ${theirs}) values match base`);
  }

  assert.ok(refusals > 0, 'the matrix produced refusals to check');
  // `theirs: null` exactly when the peer sent nothing — never a missing key, never ''.
  assert.deepEqual(judgeRow(brand, ROWS[0], []), { ok: false, error: 'storage_brand_mismatch', mine: SELF, theirs: null });
});

/* ------------------------------------------------------------------------------------------------
 * The red-first case, kept: a brand-less non-2xx is the peer's OWN refusal, not a brand
 * mismatch. It passes on the base module and must keep passing with the set omitted, empty, and
 * NON-EMPTY.
 * ---------------------------------------------------------------------------------------------- */

test("a brand-less non-2xx reply is NOT a brand mismatch — at base, with [], and with a non-empty accepted set", (t) => {
  if (!requireGitObject(BASE_SHA, t)) return;
  const base = baseModule();
  for (const status of [401, 403, 404, 413, 429, 500, 503]) {
    const options = { status, json: { ok: false, error: 'unauthorized' }, headers: ABSENT };
    assert.equal(base.mod.replyStorageBrandMismatch(SELF, options), null, `base, status ${status}`);
    assert.equal(brand.replyStorageBrandMismatch(SELF, options), null, `accepted omitted, status ${status}`);
    assert.equal(brand.replyStorageBrandMismatch(SELF, { ...options, accepted: [] }), null, `accepted: [], status ${status}`);
    assert.equal(
      brand.replyStorageBrandMismatch(SELF, { ...options, accepted: brand.acceptedStorageBrands(SELF, [PEER]) }),
      null,
      `accepted non-empty, status ${status}`,
    );
  }
  // The absence rule lives in the JUDGE, not in the comparison: the comparison on an absent brand is
  // still a mismatch (that is what makes a 2xx-with-no-header a refusal), and the judge is what keeps
  // a non-2xx absence out of it. Both halves are pinned here so neither can be "simplified" away.
  assert.notEqual(brand.storageBrandMismatch(SELF, '', [SELF, PEER]), null, 'the comparison refuses an absent brand');
});

/* ------------------------------------------------------------------------------------------------
 * A brand outside the set is still refused, with the same body.
 * ---------------------------------------------------------------------------------------------- */

test('a brand outside the accepted set is still refused, with the base refusal body', (t) => {
  if (!requireGitObject(BASE_SHA, t)) return;
  const base = baseModule();
  const accepted = brand.acceptedStorageBrands(SELF, [PEER]);
  const refused = brand.storageBrandMismatch(SELF, THIRD, accepted);
  assert.deepEqual(refused, base.mod.storageBrandMismatch(SELF, THIRD), 'the body is base\'s, value for value');
  assert.deepEqual(refused, { ok: false, error: 'storage_brand_mismatch', mine: SELF, theirs: THIRD });

  // Through the judge, on the rows a third brand can reach: 2xx | differs, 2xx | absent, non-2xx | differs.
  const thirdRows = [
    { label: '2xx | differs (third brand)', status: 200, headers: DIFFERS_THIRD },
    { label: '2xx | absent', status: 200, headers: ABSENT },
    { label: 'non-2xx | differs (third brand)', status: 500, headers: DIFFERS_THIRD },
  ];
  for (const row of thirdRows) {
    const verdict = judgeRow(brand, row, accepted);
    assert.deepEqual(verdict, judgeRow(base.mod, row, undefined), row.label);
    assert.notEqual(verdict, null, row.label);
  }
});

/* ------------------------------------------------------------------------------------------------
 * The set builder.
 * ---------------------------------------------------------------------------------------------- */

test('acceptedStorageBrands always contains `mine` (first), normalises, de-duplicates', () => {
  assert.deepEqual(brand.acceptedStorageBrands(SELF), [SELF], 'omitted `accepted`');
  assert.deepEqual(brand.acceptedStorageBrands(SELF, []), [SELF], 'empty `accepted`');
  assert.deepEqual(brand.acceptedStorageBrands(SELF, null), [SELF], 'null `accepted`');
  assert.deepEqual(brand.acceptedStorageBrands(SELF, [PEER]), [SELF, PEER]);
  assert.deepEqual(brand.acceptedStorageBrands(PEER, [SELF]), [PEER, SELF], '`mine` stays first even when `accepted` names it');
  assert.deepEqual(brand.acceptedStorageBrands(SELF, [SELF, PEER]), [SELF, PEER], 'naming `mine` does not duplicate it');
  assert.deepEqual(brand.acceptedStorageBrands(SELF, ['  PeerBrand-A0 ', 'peerbrand-a0']), [SELF, PEER], 'normalised, then de-duplicated');
  assert.equal(new Set(brand.acceptedStorageBrands(SELF, [PEER, PEER, THIRD, THIRD])).size, 3, 'duplicates collapse');
});

test('an invalid entry is DROPPED, and the wildcard is refused LOUDLY with a TypeError naming it', () => {
  // Dropped: '' / whitespace / a non-brand string / a non-string. Normalisation is what drops them —
  // the same rule that makes '*' dangerous, which is why '*' is handled BEFORE normalisation.
  assert.deepEqual(brand.acceptedStorageBrands(SELF, ['', '   ', 'Not A Brand', null, 42, {}, [], PEER]), [SELF, PEER]);

  for (const wildcard of ['*', ' * ', '\t*']) {
    assert.throws(
      () => brand.acceptedStorageBrands(SELF, [wildcard]),
      (error) => {
        assert.equal(error instanceof TypeError, true, `${JSON.stringify(wildcard)} is refused with a TypeError`);
        assert.match(error.message, /wildcard/, 'the message names the wildcard');
        assert.match(error.message, /\*/, 'the message quotes the wildcard itself');
        return true;
      },
      `${JSON.stringify(wildcard)} is refused loudly`,
    );
  }
  // Even beside a valid entry the whole call is refused — a set that quietly accepted '*' plus real
  // brands would be a wildcard in disguise.
  assert.throws(() => brand.acceptedStorageBrands(SELF, [PEER, '*']), TypeError);
  // A non-array is a contract violation, not a silent pass.
  assert.throws(() => brand.acceptedStorageBrands(SELF, PEER), TypeError);
});

test('BRAND_RE/normalizeStorageBrand are untouched — which is exactly why `*` must be refused by name', () => {
  assert.equal(brand.normalizeStorageBrand(SELF), SELF);
  assert.equal(brand.normalizeStorageBrand('  PeerBrand-A0  '), PEER);
  assert.equal(brand.normalizeStorageBrand('*'), '', "the wildcard does NOT match BRAND_RE: it normalises to ''");
  assert.equal(brand.normalizeStorageBrand('Not A Brand'), '');
  assert.equal(brand.normalizeStorageBrand(''), '');
  assert.equal(brand.normalizeStorageBrand(null), '');
  assert.equal(brand.normalizeStorageBrand(42), '');
});

/* ------------------------------------------------------------------------------------------------
 * The two moved rows — and only those two.
 * ---------------------------------------------------------------------------------------------- */

test('with the peer family brand accepted, EXACTLY the two `differs` rows stop being mismatches; the other six are base', (t) => {
  if (!requireGitObject(BASE_SHA, t)) return;
  const base = baseModule();
  const accepted = brand.acceptedStorageBrands(SELF, [PEER]);
  assert.deepEqual(accepted, [SELF, PEER]);

  for (const row of ROWS) {
    const verdict = judgeRow(brand, row, accepted);
    const baseVerdict = judgeRow(base.mod, row, undefined);
    if (row.moves) {
      assert.equal(verdict, null, `${row.label} stops being a mismatch`);
      assert.notEqual(baseVerdict, null, `${row.label} IS a mismatch at base`);
      continue;
    }
    assert.deepEqual(verdict, baseVerdict, `${row.label} must not move`);
  }
  assert.equal(ROWS.filter((row) => row.moves).length, 2, 'exactly two rows are marked as moving');

  // The peer's OWN 409 refusal is never swallowed, even when the brand it names is one we accept.
  const peerRefusal = brand.replyStorageBrandMismatch(SELF, {
    status: 409,
    json: { ok: false, error: 'storage_brand_mismatch', mine: PEER },
    headers: ABSENT,
    accepted,
  });
  assert.deepEqual(peerRefusal, { ok: false, error: 'storage_brand_mismatch', mine: SELF, theirs: PEER });
  assert.deepEqual(peerRefusal, base.mod.replyStorageBrandMismatch(SELF, { status: 409, json: { ok: false, error: 'storage_brand_mismatch', mine: PEER }, headers: ABSENT }));

  // A transport fault (status 0) is still judged before any brand field.
  assert.equal(brand.replyStorageBrandMismatch(SELF, { status: 0, headers: DIFFERS, accepted }), null);

  // The comparison's own view of the same question.
  assert.equal(brand.storageBrandMismatch(SELF, PEER, accepted), null, 'an accepted brand agrees');
  assert.equal(brand.storageBrandMismatch(SELF, SELF, accepted), null, 'and so does our own');
  assert.notEqual(brand.storageBrandMismatch(SELF, THIRD, accepted), null, 'an unaccepted brand still disagrees');
});

/* ------------------------------------------------------------------------------------------------
 * The server gate: `accepted` is passed through; the response header is still the node's OWN brand.
 * ---------------------------------------------------------------------------------------------- */

test('enforceStorageBrand passes `accepted` through and still stamps this node\'s OWN brand on the response', () => {
  const accepted = brand.acceptedStorageBrands(SELF, [PEER]);

  // A peer on the accepted brand: allowed, and the stamped header is STILL ours (never the peer's).
  const allowed = responseDouble();
  assert.equal(brand.enforceStorageBrand(requestDouble(PEER), allowed.res, { mine: SELF, accepted }), true);
  assert.equal(allowed.headers[HEADER], SELF, 'the response is stamped with our own brand, not the accepted set');
  assert.deepEqual(allowed.headers, { [HEADER]: SELF }, 'no other header is written');

  // A brand nobody accepted: refused, with the base 409 body, and still stamped with our own brand.
  const refused = responseDouble();
  const sent = [];
  assert.equal(
    brand.enforceStorageBrand(requestDouble(THIRD), refused.res, { mine: SELF, accepted, sendJson: (res, status, body) => sent.push([res, status, body]) }),
    false,
  );
  assert.equal(refused.headers[HEADER], SELF);
  assert.equal(sent.length, 1);
  assert.equal(sent[0][1], 409);
  assert.deepEqual(sent[0][2], { ok: false, error: 'storage_brand_mismatch', mine: SELF, theirs: THIRD });

  // With `accepted` omitted the gate is base: the peer family brand is refused.
  const baseish = responseDouble();
  assert.equal(brand.enforceStorageBrand(requestDouble(PEER), baseish.res, { mine: SELF }), false);
  assert.equal(baseish.headers[HEADER], SELF);
});

/* ------------------------------------------------------------------------------------------------
 * The inertness proof: no flag read, no store, no environment — this file's "lands INERT" evidence.
 * ---------------------------------------------------------------------------------------------- */

test('the module lands INERT: its code reads no environment, loads no module and names no flag', (t) => {
  if (!requireGitObject(BASE_SHA, t)) return;
  const code = stripComments(readLogicalSource(MODULE_LOGICAL_PATH));
  for (const [what, pattern] of [
    ['process.env', /process\s*\.\s*env/],
    ['a require(', /\brequire\s*\(/],
    ['an import(', /\bimport\s*\(/],
    ['an `import … from` with a module path', /\bfrom\s+['"][^'"]+['"]/],
    ['the CTM_BRAND_WINDOW flag', /\bCTM_BRAND_WINDOW\b/],
    ['a BRAND_WINDOW identifier', /\bBRAND_WINDOW\b/],
    ['a clock read', /\bDate\s*\.\s*now\b|\bnew\s+Date\b/],
    ['a store or file handle', /\b(?:readFileSync|writeFileSync|createWriteStream)\s*\(/],
  ]) {
    assert.doesNotMatch(code, pattern, `packages/shared/storage-brand.js CODE must contain no ${what}`);
  }
  // The seam is real (the scan above is not passing on an untouched file), and the file still exports
  // exactly what it did before plus the new builder.
  assert.equal(typeof brand.acceptedStorageBrands, 'function');
  assert.equal(typeof brand.storageBrandMismatch, 'function');
  // Added two more: the window-exclusion code the conversation gate stamps on its 409
  // (CONVERSATION_LEG_EXCLUDED_FROM_WINDOW — the one definition, required by both the gate and the
  // dial), and the sibling predicate the dialling side tells it apart with (isWindowExclusion). They
  // are pinned here exactly as `acceptedStorageBrands` is, so the census stays EXACT: a dropped,
  // renamed or silently widened export fails this assertion, which is its whole purpose.
  assert.equal(typeof brand.CONVERSATION_LEG_EXCLUDED_FROM_WINDOW, 'string');
  assert.equal(typeof brand.isWindowExclusion, 'function');
  const base = baseModule();
  const added = Object.keys(brand).filter((key) => !(key in base.mod));
  assert.deepEqual(
    added.sort(),
    ['CONVERSATION_LEG_EXCLUDED_FROM_WINDOW', 'acceptedStorageBrands', 'isWindowExclusion'],
    'the module lands exactly three exports over its base',
  );
});

/* ================================================================================================
 * THE THREE GATE SITES.
 *
 * An earlier change landed the brand-window control plane, whose `acceptedBrandsFor(mine)` is the seam its call
 * sites must use — but nothing called it, so the accepted set was always empty and a legitimate peer
 * brand was refused whatever the window said. This section drives the ACTUAL gate at each of the three
 * production call sites:
 *
 *   * lib/api/memory-sync-routes.js#_gated          (through the real router)
 *   * lib/api/conversation-sync-routes.js#_gated    (through the real router)
 *   * lib/api/population-history.js#handlePopulationHistory (its exported handler)
 *
 * against a REAL settings store — a cloned temp DB, the store the window record lives in — and pins:
 *
 *   Closed -> `acceptedBrandsFor(mine)` is exactly `[mine]`, and each gate's verdict is
 *          byte-for-byte the base gate's (`enforceStorageBrand(req, res, { mine })`, no `accepted`),
 *          for a peer brand, an unaccepted brand, a non-brand and no header at all.
 *   A PEER brand is REFUSED while the window is closed and ACCEPTED once it is open — at all
 *          three sites, with a handler-reached marker proving the gate really let the peer through
 *          (and an unaccepted brand still refused).
 *
 * Opening a window is not permitted in this build (`openBrandWindow` refuses), so the record
 * is written DIRECTLY into the store, exactly as tests/brand-window-control.test.js does. Nothing here
 * opens, closes or re-derives a window, and no brand literal is spelled: the fixtures are the
 * brand-free synthetic spellings the tests above already use.
 *
 * ------------------------------------------------------------------------------------------------
 * This change amends the accepted-brand rule, and this comment records why the amendment is not a weakening. The change wired all
 * THREE sites to `acceptedBrandsFor(mine)`, so the rule (as landed) asserted that an open window admits a
 * peer brand at every one of them — including `lib/api/conversation-sync-routes.js#_gated`. That
 * expectation is the bug this change exists to fix: the conversation leg must NOT participate in a
 * window, because a turn's id is a hash whose input carries the provider token RAW and the token is
 * the brand word itself, so the same logical turn keys to two different ids on the two build families
 * and no reader-side merge can exist. Admitting a peer here would store one turn twice. The rule now
 * loops the two window PARTICIPANTS, and the new excluded-third tests pin the third site: it refuses the
 * very peer brand the window names — with the named code — in the same open window whose other two
 * gates still admit it. Nothing here is relaxed: the exclusion is asserted MORE strictly than before,
 * and every assertion the rule made about the two participating sites is kept verbatim.
 * ============================================================================================== */

const tempDb = require('../tests/helpers/temp-db');
const db = require('../db.js');
const control = require('../lib/brand-window-control');
const { dispatchApi } = require('../lib/api-router');
const memorySyncApi = require('../lib/api/memory-sync-routes');
const conversationSyncApi = require('../lib/api/conversation-sync-routes');
const populationHistoryApi = require('../lib/api/population-history');

const WINDOW_SETTING = control.BRAND_WINDOW_SETTING;
// The capability opt-in, read per call through lib/env-flags.js — set/cleared per test, never at module
// top level. The name is the parser's, not a second source of truth.
const WINDOW_FLAG = 'CTM_BRAND_WINDOW';
const MEMORY_VECTOR_PATH = '/api/sync/brain/v2/vector';
const CONVERSATION_VECTOR_PATH = '/api/sync/conversation/v2/vector';
// The three production gate sites.
const GATE_SITES = Object.freeze(['memory-sync-routes', 'conversation-sync-routes', 'population-history']);
// The conversation leg is EXCLUDED from a brand window, so only the other two are window
// PARTICIPANTS. The two lists are asserted (below) to partition GATE_SITES exactly, so a fourth site
// cannot be added to one of them and forgotten in the other.
const WINDOW_PARTICIPATING_SITES = Object.freeze(['memory-sync-routes', 'population-history']);
const CONVERSATION_SITE = 'conversation-sync-routes';
// The named code the excluded leg's refusal carries while a window is open.
const EXCLUDED_FROM_WINDOW = 'conversation_leg_excluded_from_window';

let scratchDir = null;

before(() => {
  scratchDir = fs.mkdtempSync(path.join(os.tmpdir(), 'brand-a2-gate-'));
  // The scratch control dir and the flag live only for this file's run.
  process.env.CTM_STORAGE_CONTROL_DIR = path.join(scratchDir, 'control');
  fs.mkdirSync(process.env.CTM_STORAGE_CONTROL_DIR, { recursive: true });
  delete process.env[WINDOW_FLAG];
  // ONE initDb per file, on a fresh scratch clone (never a real data home).
  tempDb.cloneDb(scratchDir, { dbModule: db });
  // The router throws on a duplicate exact registration, so each family registers exactly once.
  memorySyncApi.register();
  conversationSyncApi.register();
});

after(() => {
  try { db.closeDb(); } catch { /* expected: teardown must not mask a failure */ }
  try { fs.rmSync(scratchDir, { recursive: true, force: true }); } catch { /* expected: scratch-dir cleanup */ }
  delete process.env.CTM_STORAGE_CONTROL_DIR;
  delete process.env[WINDOW_FLAG];
});

/** Write the window record DIRECTLY into the store (opening is refused in this build). */
function recordOpenWindow({ peers = [PEER], ttlMs = 600_000 } = {}) {
  const openedAtMs = Date.now() - 1_000;
  db.setSetting(WINDOW_SETTING, {
    schema: control.BRAND_WINDOW_SCHEMA,
    node: 'gate-site-test',
    peers,
    opener: 'gate-site-test',
    openedAt: new Date(openedAtMs).toISOString(),
    expiresAt: new Date(openedAtMs + ttlMs).toISOString(),
    acceptedBrands: peers,
  });
}

function clearWindowRecord() {
  db.getDb().prepare('DELETE FROM settings WHERE key = ?').run(WINDOW_SETTING);
}

/** Run `fn` with the window CLOSED (flag off, no record); restore both the flag and the store after. */
async function withWindowClosed(fn) {
  const previous = process.env[WINDOW_FLAG];
  delete process.env[WINDOW_FLAG];
  clearWindowRecord();
  try {
    return await fn();
  } finally {
    clearWindowRecord();
    if (previous === undefined) delete process.env[WINDOW_FLAG];
    else process.env[WINDOW_FLAG] = previous;
  }
}

/** Run `fn` with an OPEN window: the capability flag ON and a live record naming PEER. */
async function withWindowOpen(fn) {
  const previous = process.env[WINDOW_FLAG];
  process.env[WINDOW_FLAG] = '1';
  recordOpenWindow();
  try {
    return await fn();
  } finally {
    clearWindowRecord();
    if (previous === undefined) delete process.env[WINDOW_FLAG];
    else process.env[WINDOW_FLAG] = previous;
  }
}

/** A request double carrying `value` under the brand header (no header at all when undefined). */
function gateRequest(value) {
  const headers = {};
  if (value !== undefined) headers[HEADER.toLowerCase()] = value;
  return { method: 'GET', headers, complete: true };
}

/** A response double: enough for node:http-shaped writes; the gate's sendJson is captured separately. */
function gateResponse() {
  return {
    status: null,
    headersSent: false,
    setHeader() {},
    writeHead(status) { this.status = status; this.headersSent = true; },
    end() {},
  };
}

/**
 * Drive ONE gate site with `brandHeader` on the request. Returns the response the site SENT — the brand
 * gate's own 409 when it refuses, the handler's answer when it admits — plus the receiver double, whose
 * `classifyCalls` length is the marker for "the brand gate admitted this request and the handler ran".
 */
async function driveGateSite(site, brandHeader) {
  const sent = [];
  const sendJsonResponse = (_res, status, payload) => sent.push({ status, payload });
  // The population receiver the handlers call FIRST once the brand wall is passed; the brand gate runs
  // before it, so an empty `classifyCalls` on a refusal is exactly "the gate stopped it".
  const receiver = { classifyCalls: [], classify() { this.classifyCalls.push(1); return { ok: true, mode: 'legacy' }; } };
  const req = gateRequest(brandHeader);
  const res = gateResponse();

  if (site === 'memory-sync-routes') {
    memorySyncApi.configure({
      sendJsonResponse,
      populationReceiver: receiver,
      memdaClient: { requestJson: async () => ({ status: 200, json: { ok: true, instanceId: 'gate-stub' } }) },
      storageBrand: SELF,
    });
    await dispatchApi(req, res, new URL(MEMORY_VECTOR_PATH, 'http://127.0.0.1'));
  } else if (site === 'conversation-sync-routes') {
    conversationSyncApi.configure({
      sendJsonResponse,
      populationReceiver: receiver,
      runMutation: async () => ({ instanceId: SELF, vector: {}, seedDone: true }),
      storageBrand: SELF,
    });
    await dispatchApi(req, res, new URL(CONVERSATION_VECTOR_PATH, 'http://127.0.0.1'));
  } else {
    populationHistoryApi._resetForTests();
    populationHistoryApi.configure({
      sendJsonResponse,
      populationReceiver: receiver,
      storageBrand: SELF,
      selfInstanceId: SELF,
    });
    await populationHistoryApi.handlePopulationHistory(req, res);
  }

  return { response: sent.length ? sent[0] : null, receiver };
}

/** What EACH gate site did before this change: `enforceStorageBrand(req, res, { mine })`, no `accepted`. */
function baseGateVerdict(brandHeader) {
  const sent = [];
  const ok = brand.enforceStorageBrand(gateRequest(brandHeader), gateResponse(), {
    mine: SELF,
    sendJson: (_res, status, payload) => sent.push({ status, payload }),
  });
  return { ok, response: sent.length ? sent[0] : null };
}

/** The `theirs` a refusal names: the peer's normalised brand, or null when it sent none/none valid. */
function refusalTheirs(brandHeader) {
  return brand.normalizeStorageBrand(brandHeader) || null;
}

/* ------------------------------------------------------------------------------------------------
 * Byte-identical while the window is closed.
 * ---------------------------------------------------------------------------------------------- */

test('the closed accepted set `[mine]` is inert in `enforceStorageBrand` — every truth-table row matches the no-`accepted` gate', () => {
  const closedSet = brand.acceptedStorageBrands(SELF, []);
  assert.deepEqual(closedSet, [SELF], 'a closed window yields exactly the one-brand set');

  for (const row of ROWS) {
    const request = row.headers.get(HEADER);
    const withSet = responseDouble();
    const sentWithSet = [];
    const returnedWithSet = brand.enforceStorageBrand(requestDouble(request === null ? undefined : request), withSet.res, {
      mine: SELF, accepted: closedSet, sendJson: (_res, status, body) => sentWithSet.push({ status, body }),
    });
    const without = responseDouble();
    const sentWithout = [];
    const returnedWithout = brand.enforceStorageBrand(requestDouble(request === null ? undefined : request), without.res, {
      mine: SELF, sendJson: (_res, status, body) => sentWithout.push({ status, body }),
    });
    assert.equal(returnedWithSet, returnedWithout, `${row.label}: same verdict`);
    assert.equal(withSet.headers[HEADER], without.headers[HEADER], `${row.label}: same stamped header`);
    assert.deepEqual(sentWithSet, sentWithout, `${row.label}: same refusal body`);
  }
});

test('closed, `acceptedBrandsFor(mine)` is exactly `[mine]` — and each gate site refuses byte-for-byte as the base gate', async () => {
  await withWindowClosed(async () => {
    // The seam itself, read at the instant the gates read it.
    assert.equal(control.resolveBrandWindow().open, false, 'no window is open');
    assert.deepEqual(control.resolveBrandWindow().acceptedBrands, [], 'the closed window names no brand');
    assert.deepEqual(control.acceptedBrandsFor(SELF), [SELF], 'the set every gate now passes is exactly [mine]');
    assert.deepEqual(control.acceptedBrandsFor(SELF), brand.acceptedStorageBrands(SELF, []));

    for (const site of GATE_SITES) {
      // A peer family brand, an unaccepted brand, a non-brand and no header at all: all refused, with
      // THIS node's own brand stamped and the base gate's exact body.
      for (const brandHeader of [PEER, THIRD, 'Not A Brand', '', undefined]) {
        const base = baseGateVerdict(brandHeader);
        assert.equal(base.ok, false, `${site}: the base gate refuses ${JSON.stringify(brandHeader)}`);
        const { response } = await driveGateSite(site, brandHeader);
        assert.deepEqual(response, base.response, `${site}: ${JSON.stringify(brandHeader)} is refused byte-for-byte as at base`);
        assert.deepEqual(response, {
          status: 409,
          payload: { ok: false, error: 'storage_brand_mismatch', mine: SELF, theirs: refusalTheirs(brandHeader) },
        }, `${site}: ${JSON.stringify(brandHeader)}`);
      }

      // Our OWN brand is admitted by both — the closed set adds nothing and removes nothing.
      assert.equal(baseGateVerdict(SELF).ok, true, `${site}: the base gate admits our own brand`);
      const own = await driveGateSite(site, SELF);
      assert.notEqual(own.response && own.response.payload && own.response.payload.error, 'storage_brand_mismatch', `${site}: so does the wired gate`);
    }
  });
});

/* ------------------------------------------------------------------------------------------------
 * A peer is accepted only while the window is open — per gate site.
 * ---------------------------------------------------------------------------------------------- */

test('a PEER brand is refused while the window is closed and accepted once it is open — at the two window-participating gate sites', async () => {
  // The site split is asserted here, so the two lists cannot drift apart silently.
  assert.deepEqual(
    [...WINDOW_PARTICIPATING_SITES, CONVERSATION_SITE].sort(),
    [...GATE_SITES].sort(),
    'the participating sites plus the excluded conversation leg are exactly the three gate sites',
  );
  assert.deepEqual(
    WINDOW_PARTICIPATING_SITES.filter((site) => site === CONVERSATION_SITE),
    [],
    'the conversation leg is not a window participant — it is pinned separately',
  );

  const peerRefusal = { status: 409, payload: { ok: false, error: 'storage_brand_mismatch', mine: SELF, theirs: PEER } };

  for (const site of WINDOW_PARTICIPATING_SITES) {
    await withWindowClosed(async () => {
      assert.deepEqual(control.acceptedBrandsFor(SELF), [SELF], `${site}: closed window`);
      const { response, receiver } = await driveGateSite(site, PEER);
      assert.deepEqual(response, peerRefusal, `${site}: a peer brand is REFUSED while the window is closed`);
      assert.deepEqual(receiver.classifyCalls, [], `${site}: and the refusal precedes any handler work`);
    });

    await withWindowOpen(async () => {
      assert.deepEqual(control.acceptedBrandsFor(SELF), [SELF, PEER], `${site}: the open window names the peer`);
      const { response, receiver } = await driveGateSite(site, PEER);
      assert.equal(receiver.classifyCalls.length, 1, `${site}: the gate ADMITTED the peer — the handler ran`);
      assert.notEqual(
        response && response.payload && response.payload.error,
        'storage_brand_mismatch',
        `${site}: and the answer to the framed peer is no longer a brand refusal`,
      );
      // The set is a named peer list, never a wildcard: a brand nobody named is still refused.
      const third = await driveGateSite(site, THIRD);
      assert.deepEqual(third.response, {
        status: 409,
        payload: { ok: false, error: 'storage_brand_mismatch', mine: SELF, theirs: THIRD },
      }, `${site}: an unaccepted brand is still refused with the window open`);
    });
  }
});

/* ================================================================================================
 * THE CONVERSATION LEG NEVER PARTICIPATES IN A WINDOW.
 *
 * `lib/api/conversation-sync-routes.js#_gated` is the one gate in this family that must pass ONLY
 * `[mine]`, in every state. The reason is a hash, not a policy: a turn's id is minted from an input
 * that carries the provider token RAW, and the canonical token is the brand word itself, so the SAME
 * logical turn keys to two different ids on the two build families — no reader-side normalisation can
 * merge them afterwards. Widening this gate on an open window would therefore store one turn twice.
 *
 * What is pinned here, with a window GENUINELY OPEN (the same direct-record fixture the rule uses):
 *   * the conversation leg REFUSES the peer brand, with the named code;
 *   * the memory and population gates still ACCEPT that same peer brand in that same window —
 *            so the exclusion is this leg only and not a regression of the rule;
 *   * the CLOSED state is unchanged for all three gates, byte-for-byte.
 * ============================================================================================== */

test('with a window OPEN the conversation leg refuses the peer brand it names, with the named code, and still refuses an unaccepted brand as a plain mismatch', async () => {
  await withWindowOpen(async () => {
    // The window really is open, and it really does name PEER — asserted through the same seam the
    // production gates read, so this test cannot pass by the window having failed to open.
    assert.equal(control.resolveBrandWindow().open, true, 'the window is open');
    assert.deepEqual(control.acceptedBrandsFor(SELF), [SELF, PEER], 'the open window names the peer brand');

    // The conversation leg: the peer brand is REFUSED, with the named code, and the handler never ran.
    const peer = await driveGateSite(CONVERSATION_SITE, PEER);
    assert.deepEqual(peer.response, {
      status: 409,
      payload: { ok: false, error: EXCLUDED_FROM_WINDOW, mine: SELF, theirs: PEER },
    }, 'an open window does NOT widen the conversation leg: the peer is refused with the named code');
    assert.deepEqual(peer.receiver.classifyCalls, [], 'the refusal precedes any handler work — nothing was read or written');
    // The refusal keeps the gate's four keys: it is relabelled, not reshaped.
    assert.deepEqual(Object.keys(peer.response.payload).sort(), ['error', 'mine', 'ok', 'theirs']);

    // A brand the window never named keeps the plain foreign-brand refusal: the two are distinguishable.
    const third = await driveGateSite(CONVERSATION_SITE, THIRD);
    assert.deepEqual(third.response, {
      status: 409,
      payload: { ok: false, error: 'storage_brand_mismatch', mine: SELF, theirs: THIRD },
    }, 'a brand outside the window is still a plain storage_brand_mismatch');

    // Our OWN brand is still admitted — the leg is narrowed to [mine], never closed. This must be
    // POSITIVE: a fix that refused everything while a window is open would satisfy a bare
    // "not the named code" check while silently breaking this node's own sync, so assert that the
    // gate let the request through (no 409) and that the handler actually ran.
    const own = await driveGateSite(CONVERSATION_SITE, SELF);
    assert.equal(baseGateVerdict(SELF).ok, true, 'the base gate admits our own brand');
    assert.notEqual(own.response && own.response.status, 409, 'our own brand is admitted, not refused');
    assert.equal(own.receiver.classifyCalls.length, 1, 'our own brand reaches the handler — the leg is narrowed, not closed');
  });
});

test('the exclusion is THIS LEG ONLY — the same open window still admits the peer brand at the memory and population gates', async () => {
  await withWindowOpen(async () => {
    assert.deepEqual(control.acceptedBrandsFor(SELF), [SELF, PEER], 'the window names the peer brand');

    for (const site of WINDOW_PARTICIPATING_SITES) {
      const { response, receiver } = await driveGateSite(site, PEER);
      assert.equal(receiver.classifyCalls.length, 1, `${site}: the gate ADMITTED the peer — the handler ran`);
      assert.notEqual(
        response && response.payload && response.payload.error,
        'storage_brand_mismatch',
        `${site}: the rule is intact — the peer is still admitted while the window is open`,
      );
      assert.notEqual(
        response && response.payload && response.payload.error,
        EXCLUDED_FROM_WINDOW,
        `${site}: and it is never relabelled with the conversation leg's code`,
      );
    }

    // In the SAME open window, the conversation leg refuses that very peer brand. This pair of
    // assertions is what would have caught the mistake this change exists to fix.
    const peer = await driveGateSite(CONVERSATION_SITE, PEER);
    assert.deepEqual(peer.response, {
      status: 409,
      payload: { ok: false, error: EXCLUDED_FROM_WINDOW, mine: SELF, theirs: PEER },
    }, 'the conversation leg refuses the same peer brand the other two gates admit');
  });
});

test('the CLOSED state is unchanged at all three gate sites — byte-for-byte the base gate, with `storage_brand_mismatch`', async () => {
  await withWindowClosed(async () => {
    assert.equal(control.resolveBrandWindow().open, false, 'no window is open');
    assert.deepEqual(control.acceptedBrandsFor(SELF), [SELF], 'a closed window names no peer brand');

    for (const site of GATE_SITES) {
      const base = baseGateVerdict(PEER);
      assert.equal(base.ok, false, `${site}: the base gate refuses the peer`);
      const { response, receiver } = await driveGateSite(site, PEER);
      assert.deepEqual(response, base.response, `${site}: the refusal is byte-for-byte the base gate's`);
      assert.deepEqual(response, {
        status: 409,
        payload: { ok: false, error: 'storage_brand_mismatch', mine: SELF, theirs: PEER },
      }, `${site}: and the code is exactly storage_brand_mismatch — the named code is window-only`);
      assert.deepEqual(receiver.classifyCalls, [], `${site}: the refusal precedes any handler work`);
    }
  });
});
