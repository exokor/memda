'use strict';

// The abuse meta-test — the
// mechanism under adversarial input. It drives the ROW api (the one the runtime wires), not the value
// api, and feeds it the battery below:
//
//   * a KEY column carrying a foreign spelling            (kv_store.key)
//   * a deny-listed class whose value really does differ  (tag / path / mcp-tokens / legacy-default)
//   * fromBrand === toBrand                               (the inert case — NOT a refusal)
//   * a dash-suffixed brand                               (the trap)
//   * null / undefined / numbers / objects as values
//   * an unknown table, an undeclared column
//   * a 10 000-row batch, under a DECLARED deadline
//
// It asserts: no `ok: true` for any FENCED case; every failure carries a named code from the module's
// closed set; nothing throws (except the one documented caller error, an unknown direction); and the
// batch is bounded in wall time, not merely in output.

// Point MEMDA_LEGACY_BRAND_FILE at the made-up test brand BEFORE any product module loads (the legacy
// brand is private data read at run time; a test must never spell the product's former one).
require('./helpers/legacy-brand-fixture');

const { test } = require('node:test');
const assert = require('node:assert/strict');

// Tests are not part of the public runtime closure, so the migrator's class manifest may be required
// HERE: it is the declaration source the module reads from its caller (the module itself reaches no
// packages/installer/lib/migrate/** file — see the module header and the report).
const windowApi = require('../lib/brand-window');
const MANIFEST = require('create-memda/lib/migrate/column-classes.json');

// The two brand literals every call below names, read off the brand table rather than written here.
// `LEGACY` sits inside the table's keep-block directive, so it is byte-identical in the tools tree and
// in the OSS export, while a literal written at this site would be rewritten by the export -- and the
// pair would collapse to `A === B`, i.e. to the INERT case, where every probe below stops
// being the two-brand battery it exists for. `B` is the spelling the export renames `A` to, derived by
// the table's own substitution (`LEGACY.ossBrandSpellings` is position-aligned with `LEGACY.spellings`).
const brandTable = require('create-memda/lib/brand');

const A = brandTable.LEGACY.stateDirId;
const B = brandTable.renameSpelling(A, brandTable.LEGACY.spellings, brandTable.LEGACY.ossBrandSpellings);

// The closed refusal-code set. A refusal that names anything else is a failure of this test.
const CLOSED_CODES = ['column_not_declared', 'brand_class_not_translatable', 'brand_pair_identity', 'storage_brand_mismatch'];

// The declared deadline for the batch case. Measured at ~50 ms for 10 000 rows on a development machine; the
// assertion is deliberately ~40x that, so it fails on a blown-up implementation, never on load.
const BATCH_ROWS = 10000;
const BATCH_DEADLINE_MS = 2000;

/** A one-table class declaration: `table` classes exactly what `columns` says, and nothing else. */
function declarationOf(table, columns) {
  return { schema: 1, dbs: { 'probe.db': { tables: { [table]: columns } } } };
}

/** One table's declaration AS THE CLASS SOURCE STATES IT, minus `omit` — read from the source rather
 *  than restated, so a class reassignment cannot drift. Used by the tests that ask about a table but
 *  must not over-declare it: the runtime refuses a declaration that marks either key column translatable,
 *  and the class source does mark `memories.source_id` translatable. */
function classSourceDeclaration(table, omit = []) {
  const columns = {};
  for (const payload of Object.values(MANIFEST.dbs)) {
    for (const [column, entry] of Object.entries((payload.tables || {})[table] || {})) {
      if (!omit.includes(column)) columns[column] = entry;
    }
  }
  return declarationOf(table, columns);
}

/** The battery's rows, and the disposition each one must get. */
const fenced = [
  {
    why: 'a KEY column carrying a foreign spelling',
    call: () => windowApi.translateRow('outbound', 'kv_store', { key: `${A}_provider`, value: 'x' }, { fromBrand: A, toBrand: B, manifest: MANIFEST }),
    column: 'key',
  },
  {
    why: 'a key column, declared carried — still refused (no override exists for a key class)',
    call: () => windowApi.translateRow('inbound', 'kv_store', { key: `${A}_provider` }, { fromBrand: B, toBrand: A, carry: ['key'], manifest: MANIFEST }),
    column: 'key',
  },
  {
    // Declares the column it asks about and nothing else: the whole class manifest also marks
    // `memories.source_id` translatable, which the runtime refuses outright — so this entry would
    // otherwise stop testing the `tag` class it exists for.
    why: 'a deny-listed class (tag) whose value really does differ',
    call: () => windowApi.translateRow('outbound', 'memories', { source: A }, { fromBrand: A, toBrand: B, manifest: declarationOf('memories', { source: 'tag' }) }),
    column: 'source',
  },
  {
    why: 'a deny-listed class (mcp-tokens) whose value really does differ',
    call: () => windowApi.translateRow('outbound', 'memories', { content: `see ${A} docs` }, { fromBrand: A, toBrand: B, manifest: declarationOf('memories', { content: 'mcp-tokens' }) }),
    column: 'content',
  },
  {
    why: 'a dash-suffixed brand',
    call: () => windowApi.translateRow('outbound', 'brain_vv', { origin_instance_id: `${A}-x` }, { fromBrand: `${A}-`, toBrand: B, manifest: MANIFEST }),
    column: null,
  },
  {
    why: 'an empty brand',
    call: () => windowApi.translateRow('outbound', 'brain_vv', { origin_instance_id: `${A}-x` }, { fromBrand: '', toBrand: B, manifest: MANIFEST }),
    column: null,
  },
  {
    why: 'an unknown table',
    call: () => windowApi.translateRow('outbound', 'no_such_table', { anything: 1 }, { fromBrand: A, toBrand: B, manifest: MANIFEST }),
    column: null,
  },
  {
    why: 'an undeclared column',
    call: () => windowApi.translateRow('outbound', 'brain_vv', { origin_instance_id: `${A}-x`, invented: 1 }, { fromBrand: A, toBrand: B, manifest: MANIFEST }),
    column: 'invented',
  },
  {
    why: 'a number in a translated column',
    call: () => windowApi.translateRow('outbound', 'brain_vv', { origin_instance_id: 7 }, { fromBrand: A, toBrand: B, manifest: MANIFEST }),
    column: 'origin_instance_id',
  },
  {
    why: 'an object in a translated column',
    call: () => windowApi.translateRow('outbound', 'brain_vv', { origin_instance_id: { id: `${A}-x` } }, { fromBrand: A, toBrand: B, manifest: MANIFEST }),
    column: 'origin_instance_id',
  },
  {
    why: 'a vector that is not an object',
    call: () => windowApi.translateVector([1, 2], 'outbound', A, B),
    column: null,
  },
  {
    why: 'a vector under a dash-suffixed brand',
    call: () => windowApi.translateVector({ [`${A}-x`]: 1 }, 'outbound', `${A}-`, B),
    column: null,
  },
];

test('no fenced case returns ok:true, and every failure names a code from the closed set', () => {
  for (const entry of fenced) {
    const result = entry.call();
    assert.equal(result.ok, false, `fenced (${entry.why}): ${JSON.stringify(result)}`);
    assert.ok(CLOSED_CODES.includes(result.code), `named code (${entry.why}): ${JSON.stringify(result)}`);
    if (entry.column !== null) assert.equal(result.column, entry.column, `column named (${entry.why})`);
    assert.ok('value' in result, `the refused value is reported (${entry.why})`);
  }
});

test('every deny-listed class refuses at the value api too, whatever the value', () => {
  const values = [`${A}`, `${A}-x`, `__${A}__`, `${A}:abc`, `mcp__${A}__tool`, `${A}_key`, 'plain text'];
  for (const klass of ['tag', 'path', 'mcp-tokens', 'kv-key', 'legacy-default']) {
    for (const value of values) {
      const result = windowApi.translateValue(klass, value, A, B, MANIFEST);
      assert.equal(result.ok, false, `${klass}/${value}`);
      assert.equal(result.code, 'brand_class_not_translatable');
    }
  }
});

test('fromBrand === toBrand is the INERT case — ok, unchanged, applied []', () => {
  const cases = [
    ['outbound', 'kv_store', { key: `${A}_provider`, value: 'x' }],
    ['outbound', 'memories', { source: A, content: `${A} docs`, metadata: '{"cwd":"/x"}' }],
    ['inbound', 'brain_vv', { origin_instance_id: `${A}-x`, max_seq: 3 }],
  ];
  for (const [direction, table, row] of cases) {
    for (const options of [{ fromBrand: A }, { fromBrand: A, toBrand: A }, { fromBrand: A, toBrand: A, manifest: MANIFEST }]) {
      const result = windowApi.translateRow(direction, table, row, options);
      assert.deepEqual(result, { ok: true, row, applied: [], carried: [] }, `${table}`);
      assert.equal(result.row, row, 'the row object itself is handed back');
    }
  }
  // Even a deny-listed row and an undeclared column cross untouched while the pair is the same brand:
  // that is the whole point (nothing changes until a window opens).
  const row = { invented: 1 };
  assert.deepEqual(windowApi.translateRow('outbound', 'no_such_table', row, { fromBrand: A }), { ok: true, row, applied: [], carried: [] });
});

test('a declared verbatim column is carried byte-identically — declared, never rewritten', () => {
  // `memories` WITHOUT `source_id`: the class source marks that column translatable and the runtime refuses a
  // declaration that does, so this test declares exactly the columns it asks about. tag and
  // mcp-tokens are carried verbatim, json is copied, and nothing is applied.
  const row = { id: 4, source: `${A} hub`, content: `about ${A}-coding and ${A}`, metadata: '{"cwd":"/home/x"}' };
  const manifest = classSourceDeclaration('memories', ['source_id']);
  const result = windowApi.translateRow('outbound', 'memories', row, { fromBrand: A, toBrand: B, carry: ['source', 'content'], manifest });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.row.source, row.source);
  assert.equal(result.row.content, row.content);
  assert.equal(result.row.metadata, row.metadata);
  assert.deepEqual(result.applied, []);
  assert.deepEqual([...result.carried].sort(), ['mcp-tokens', 'tag']);
});

test('an allow-listed class really is translated — demonstrated on a real pair', () => {
  // The other half of the same demonstration. `slug-prefix` is on the allow-list and really is
  // rewritten, but the window may not rewrite `memories.source_id`, so the proof lives on a
  // SYNTHETIC table carrying the same classes — no key column, no refusal, same rule.
  const row = { id: 4, source: `${A} hub`, content: `about ${A}-coding and ${A}`, source_id: `${A}:abc`, metadata: '{"cwd":"/home/x"}' };
  const manifest = declarationOf('ctm_rows', {
    id: 'semantic', source: 'tag', content: 'mcp-tokens', source_id: 'slug-prefix', metadata: 'json',
  });
  const result = windowApi.translateRow('outbound', 'ctm_rows', row, { fromBrand: A, toBrand: B, carry: ['source', 'content'], manifest });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.row.source_id, `${B}:abc`, 'slug-prefix is on the allow-list and really is translated');
  assert.equal(result.row.source, row.source);
  assert.equal(result.row.content, row.content);
  assert.equal(result.row.metadata, row.metadata);
  assert.deepEqual(result.applied, ['slug-prefix']);
  assert.deepEqual([...result.carried].sort(), ['mcp-tokens', 'tag']);
});

test('null and undefined carry in a translated column; every non-text non-null shape refuses', () => {
  for (const value of [null, undefined]) {
    const result = windowApi.translateRow('outbound', 'brain_vv', { origin_instance_id: value, max_seq: 1 }, { fromBrand: A, toBrand: B, manifest: MANIFEST });
    assert.equal(result.ok, true, `carries ${String(value)}`);
    assert.equal(result.row.origin_instance_id, value);
  }
  for (const value of [7, 0, true, {}, []]) {
    const result = windowApi.translateRow('outbound', 'brain_vv', { origin_instance_id: value }, { fromBrand: A, toBrand: B, manifest: MANIFEST });
    assert.equal(result.ok, false, `refuses ${JSON.stringify(value)}`);
    assert.ok(CLOSED_CODES.includes(result.code));
  }
  // ... but the same shapes in a column nobody brand-classed are simply copied.
  const copied = windowApi.translateRow('outbound', 'brain_vv', { origin_instance_id: `${A}-x`, max_seq: { nested: [1, 2] } }, { fromBrand: A, toBrand: B, manifest: MANIFEST });
  assert.equal(copied.ok, true);
  assert.deepEqual(copied.row.max_seq, { nested: [1, 2] });
});

test('the module never throws at the caller — one documented caller error excepted', () => {
  const junk = [undefined, null, 0, '', [], {}, () => {}, Symbol.iterator, NaN];
  for (const row of junk) {
    for (const options of [undefined, null, {}, { fromBrand: A, toBrand: B, manifest: MANIFEST }, { fromBrand: null, toBrand: 1 }, { carry: 'not-an-array' }]) {
      const result = windowApi.translateRow('outbound', 'brain_vv', row, options);
      assert.equal(typeof result, 'object');
      assert.equal(typeof result.ok, 'boolean');
      if (!result.ok) assert.ok(CLOSED_CODES.includes(result.code), `named code: ${JSON.stringify(result)}`);
    }
  }
  for (const brand of [undefined, null, 5, {}, `${A}-`, 'MEMDA', 'not a brand', 'not$brand']) {
    const result = windowApi.translateValue('identity', `${A}-x`, brand, B);
    assert.equal(result.ok, false, `refuses brand ${JSON.stringify(brand)}`);
    assert.equal(result.code, 'brand_class_not_translatable');
  }
  // The ONE throw: an unknown direction is a caller error (a static bug in the wiring), not data.
  assert.throws(() => windowApi.translateRow('sideways', 'brain_vv', {}, { fromBrand: A, toBrand: B, manifest: MANIFEST }), TypeError);
  assert.throws(() => windowApi.translateVector({}, 'sideways', A, B), TypeError);
});

test('a 10 000-row batch completes under the declared deadline, and is deterministic', () => {
  const rows = [];
  for (let i = 0; i < BATCH_ROWS; i += 1) {
    rows.push({ origin_instance_id: `${A}-host-${i}`, max_seq: i });
  }
  const started = process.hrtime.bigint();
  const first = rows.map((row) => windowApi.translateRow('outbound', 'brain_vv', row, { fromBrand: A, toBrand: B, manifest: MANIFEST }));
  const elapsedMs = Number(process.hrtime.bigint() - started) / 1e6;
  for (const result of first) {
    assert.equal(result.ok, true);
    assert.deepEqual(result.applied, ['identity']);
  }
  assert.equal(first.length, BATCH_ROWS);
  assert.equal(first[BATCH_ROWS - 1].row.origin_instance_id, `${B}-host-${BATCH_ROWS - 1}`);
  // BOUNDED TIME, not just bounded output: the batch is far inside its declared deadline.
  assert.ok(elapsedMs < BATCH_DEADLINE_MS, `batch took ${elapsedMs.toFixed(1)} ms (deadline ${BATCH_DEADLINE_MS} ms)`);
  // Stateless — the same args give equal output on a second pass.
  const second = windowApi.translateRow('outbound', 'brain_vv', rows[7], { fromBrand: A, toBrand: B, manifest: MANIFEST });
  assert.deepEqual(second, first[7]);
});

test('brandWindowRefusal is the refusal shape — both sides always, closed-set facts only', () => {
  const refusal = windowApi.brandWindowRefusal({ code: 'storage_brand_mismatch', mine: A, theirs: B, status: 409, brandHeader: 'absent' });
  assert.deepEqual(refusal, { code: 'storage_brand_mismatch', mine: A, theirs: B, status: 409, brandHeader: 'absent' });
  // A peer that presented no brand reports `theirs: null` — never a missing key, never a bare boolean.
  assert.deepEqual(windowApi.brandWindowRefusal({ code: 'brand_class_not_translatable', mine: A, theirs: null }), {
    code: 'brand_class_not_translatable', mine: A, theirs: null,
  });
  assert.equal(windowApi.brandWindowRefusal({ code: 'brand_class_not_translatable', mine: A, theirs: 7 }).theirs, null);
  // An unknown code is not invented; a code outside the set cannot widen the ring (closed set).
  assert.ok(CLOSED_CODES.includes(windowApi.brandWindowRefusal({ code: 'made_up', mine: A }).mine === A
    ? windowApi.brandWindowRefusal({ code: 'made_up', mine: A }).code
    : 'brand_class_not_translatable'));
  // The status/brandHeader pair goes through the SAME closed filter lib/replication-outcomes.js uses.
  assert.equal('status' in windowApi.brandWindowRefusal({ code: 'brand_class_not_translatable', mine: A, status: 0 }), false);
  assert.equal('brandHeader' in windowApi.brandWindowRefusal({ code: 'brand_class_not_translatable', mine: A, brandHeader: 'squashed' }), false);
});

test('the closed set is the whole surface — every refusal names one of the four codes', () => {
  const calls = [
    ...fenced.map((entry) => entry.call()),
    windowApi.translateValue('tag', `${A}-x`, A, B, MANIFEST),
    windowApi.translateValue('identity', `${A}-x`, `${A}-`, B, MANIFEST),
    windowApi.translateRow('outbound', 'no_such_table', {}, { fromBrand: A, toBrand: B, manifest: MANIFEST }),
  ];
  for (const result of calls) {
    assert.equal(result.ok, false);
    assert.ok(CLOSED_CODES.includes(result.code), JSON.stringify(result));
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// The two brain-member key columns.
//
// `memories.source` (class `tag`) and `memories.source_id` (class `slug-prefix`) sit together in
// `CREATE UNIQUE INDEX idx_memories_source_unique ON memories(source, source_id)` (packages/agent/brain.js:962,
// :1004), and `slug-prefix` IS on the translator's allow-list — so a caller whose declaration marks
// either column translatable would have the window rewrite a key column, and a collision there is
// SILENT (packages/agent/brain/brain-sync-v2.js:308-313 `INSERT OR IGNORE` no-ops; :795-807 the receiver drops
// the row as `memory_identity_conflict`; packages/agent/brain.js:938-957 `dedupeMemorySourceRows` deletes one).
//
// The refusal is therefore STRUCTURAL: it fires on the caller's DECLARATION, before any value is read,
// and is independent of the row, the direction and the brand pair. Only a declaration that gives these
// columns an allow-listed class fires it — a declaration that classes them off the allow-list, carries
// them, or omits them is untouched (the intended, currently-shipped state).
// ─────────────────────────────────────────────────────────────────────────────

const KEY_REASON = 'key_column_declared_translatable';

test('a declaration that marks a key column translatable is refused, naming that column', () => {
  const declarations = [
    ['source', declarationOf('memories', { source: 'identity' })],
    ['source_id', declarationOf('memories', { source_id: 'slug-prefix' })],
  ];
  for (const [column, manifest] of declarations) {
    for (const direction of ['outbound', 'inbound']) {
      // An EMPTY row is refused: the declaration is the unit, not the row.
      const empty = windowApi.translateRow(direction, 'memories', {}, { fromBrand: A, toBrand: B, manifest });
      assert.equal(empty.ok, false, `${column}/${direction}: ${JSON.stringify(empty)}`);
      assert.equal(empty.code, 'brand_class_not_translatable');
      assert.equal(empty.column, column, `${column}/${direction}: names its own column`);
      assert.equal(empty.reason, KEY_REASON, `${column}/${direction}: names the refusal`);
      assert.ok('value' in empty, `${column}/${direction}: the refusal reports the value it did not read`);
      // ... and so is a row whose value would not have changed anyway: the check never reads a value.
      const unchanged = windowApi.translateRow(direction, 'memories', { [column]: 'no brand token here' }, { fromBrand: A, toBrand: B, manifest });
      assert.equal(unchanged.ok, false, `${column}/${direction}: ${JSON.stringify(unchanged)}`);
      assert.equal(unchanged.column, column, `${column}/${direction}: names its own column`);
      assert.equal(unchanged.reason, KEY_REASON);
    }
  }
});

test('the refusal is structural — every brand pair, and no row required', () => {
  const manifest = declarationOf('memories', { source_id: 'slug-prefix' });
  for (const [fromBrand, toBrand] of [[A, B], [B, A], ['alpha', 'beta']]) {
    const result = windowApi.translateRow('outbound', 'memories', {}, { fromBrand, toBrand, manifest });
    assert.equal(result.ok, false, `${fromBrand} -> ${toBrand}: ${JSON.stringify(result)}`);
    assert.equal(result.column, 'source_id');
    assert.equal(result.reason, KEY_REASON);
  }
  // The refusal is scoped to the translatable pair: the same declaration on another table is untouched, and an
  // allow-listed class on ANOTHER column of `memories` is not this refusal's business.
  const otherTable = windowApi.translateRow('outbound', 'brain_vv', { origin_instance_id: `${A}-x` }, { fromBrand: A, toBrand: B, manifest });
  assert.equal(otherTable.code, 'column_not_declared', JSON.stringify(otherTable));
  const otherColumnManifest = declarationOf('memories', { id: 'identity' });
  const otherColumn = windowApi.translateRow('outbound', 'memories', { id: `${A}-x` }, { fromBrand: A, toBrand: B, manifest: otherColumnManifest });
  assert.equal(otherColumn.ok, true, JSON.stringify(otherColumn));
  assert.equal(otherColumn.row.id, `${B}-x`, 'an allow-listed class off the translatable pair still translates');
  assert.deepEqual(otherColumn.applied, ['identity']);
  // ... and the inert pair is still the inert pair: with no window open nothing is
  // declared, nothing is translated and nothing is refused.
  const row = { source_id: `${A}:abc` };
  assert.deepEqual(windowApi.translateRow('outbound', 'memories', row, { fromBrand: A, manifest }), { ok: true, row, applied: [], carried: [] });
});

test('a declaration that marks them non-translatable is untouched', () => {
  // Fenced / verbatim — a brand-bearing class off the allow-list, declared carried: the shipped path.
  const carried = windowApi.translateRow('outbound', 'memories', { source_id: `${A}:abc` }, {
    fromBrand: A, toBrand: B, carry: ['source_id'], manifest: declarationOf('memories', { source: 'tag', source_id: 'tag' }),
  });
  assert.equal(carried.ok, true, JSON.stringify(carried));
  assert.equal(carried.row.source_id, `${A}:abc`);
  assert.deepEqual(carried.carried, ['tag']);
  // ... and without `carry` it refuses by the class's own code, exactly as before this refusal existed.
  const uncarried = windowApi.translateRow('outbound', 'memories', { source_id: `${A}:abc` }, {
    fromBrand: A, toBrand: B, manifest: declarationOf('memories', { source: 'tag', source_id: 'tag' }),
  });
  assert.equal(uncarried.ok, false);
  assert.equal(uncarried.code, 'brand_class_not_translatable');
  assert.equal(uncarried.reason, 'class_not_declared_verbatim');
  // Absent from the declaration: `column_not_declared`, never a guess.
  const absent = windowApi.translateRow('outbound', 'memories', { source_id: `${A}:abc` }, {
    fromBrand: A, toBrand: B, manifest: declarationOf('memories', { id: 'semantic' }),
  });
  assert.equal(absent.ok, false);
  assert.equal(absent.code, 'column_not_declared');
  // A non-brand-bearing class is copied, and never mistaken for the translatable pair.
  const copied = windowApi.translateRow('outbound', 'memories', { id: 4 }, { fromBrand: A, toBrand: B, manifest: declarationOf('memories', { id: 'semantic' }) });
  assert.equal(copied.ok, true);
  assert.equal(copied.row.id, 4);
});

test('the migrator\'s own declaration of `memories` trips the refusal', () => {
  // `packages/installer/lib/migrate/column-classes.json` classes `memories.source_id` `slug-prefix`, which is on
  // the allow-list, so a caller that hands this module the class declaration AS-IS is refused for
  // `memories` before any row is read. That is the point: the window cannot carry this table on a
  // declaration the migrator itself would translate, and the hold-back the crossing manifest records as
  // `verbatim` is enforced here rather than trusted.
  const result = windowApi.translateRow('outbound', 'memories', {}, { fromBrand: A, toBrand: B, manifest: MANIFEST });
  assert.equal(result.ok, false, JSON.stringify(result));
  assert.equal(result.column, 'source_id');
  assert.equal(result.reason, KEY_REASON);
  assert.ok(CLOSED_CODES.includes(result.code));
});
