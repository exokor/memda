'use strict';

// The UNIT tier —
// the set rule, the deterministic maintenance, the recorded proposals, the guarded write and the run
// record, all as pure decisions over the exact row shapes brain/note-set-rows.js produces.
//
// No database is opened here (the tier rule in tools/classify-test-tier.js keeps a unit test free of
// `require('../brain')`): the handle below is a small double that answers the three reads
// brain/note-set-rows.js asks for, and the effect is injected. The REAL brain, the REAL ingest loop
// and the REAL scheduler descriptor are exercised in
// tests-integration/note-dedupe-job.test.js and tests-integration/memory-file-knowledge-maintained.test.js.
//
// Fixture ids are made up; no real model call is ever made.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const {
  noteSets, maintainNoteSet, maintenanceSupersede, judgePairs, proposalRecord, proposalPairs,
  applyProposals, setFingerprint, runNoteMaintenance, noteMaintenanceFreshness,
  noteMaintenanceContinue, noteMaintenanceJobDescriptor, mergeProposalList,
  CHECKPOINT_KEY, PROPOSALS_KEY, LAST_RUN_KEY,
  CHECKPOINT_FLUSH_UNITS, NOTES_PER_CHUNK, PAIRS_PER_CHUNK, NEAR_LIMIT, CONTINUE_DELAY_MS,
  NOTE_MAINTENANCE_WORKER_TIMEOUT_MS, NOTE_MAINTENANCE_BUDGET_MARGIN_MS,
} = require('../memory/note-dedupe');
const { DAY_MS } = require('../lib/source-freshness');

const MARKER = 'ZZ-MARKER-7';

let seq = 0;

// ── the row shapes the storage layer hands over ───────────────────────────────────────────────────
function fileRaw({ project = 'p-one', source = 'claude-memory', revision = 'r1', body, protectedRow = false, firstSeen = null } = {}) {
  seq += 1;
  const id = `r${seq}`;
  const meta = {
    source, source_project: project, file: `/x/${project}/${id}.md`, source_id: `${project}/${id}.md`,
    source_revision: revision, body: body || `Body of ${id}.`,
  };
  if (protectedRow) meta.native_override = { version: 1, action: 'forget', at: null, scope: { kind: '', id: '' } };
  return {
    id, rowid: seq, object: `object ${seq}`, extraction_method: 'memory-file',
    metadata_json: JSON.stringify(meta), first_seen: firstSeen, last_confirmed: null, origin_instance_id: null,
    status: 'active',
  };
}

function canonicalRaw({ scope = { kind: 'global', id: 'owner' }, summary, revision = 1, origin = 'summarized', type = 'preference', firstSeen = null } = {}) {
  seq += 1;
  const id = `r${seq}`;
  return {
    id, rowid: seq, object: summary || `summary ${id}`, extraction_method: 'agent-memory',
    metadata_json: JSON.stringify({
      agent_memory: {
        version: 1, type, key: `k/${id}`, summary: summary || `summary ${id}`, body: null, why: null,
        how_to_apply: null, scope, revision, policy_version: 3, scope_verified: true, origin,
      },
    }),
    first_seen: firstSeen, last_confirmed: null, origin_instance_id: null, status: 'active',
  };
}

// A double of the brain handle the maintenance reads through: it answers the sqlite_master probe, the
// active-note scan and the single-row lookup exactly as brain/note-set-rows.js documents, and records
// every write the guarded supersede performs. It is never a database.
function fixture(rawRows) {
  const byId = new Map(rawRows.map((row) => [String(row.id), row]));
  const writes = [];
  const handle = {
    prepare(sql) {
      if (/sqlite_master/.test(sql)) return { get: () => undefined }; // no ledger: nothing is known foreign
      if (/WHERE k\.id = \?/.test(sql)) return { get: (id) => byId.get(String(id)) };
      return { all: (limit) => rawRows.filter((row) => row.status === 'active').slice(0, Number(limit) || rawRows.length) };
    },
  };
  const brainWrite = (method, ...args) => {
    writes.push([method, ...args]);
    // The write seam is the NARROW owner op (one payload object), never the bare `supersedeKnowledge`.
    if (method === 'noteMaintenanceSupersede') {
      const { oldId, newId } = args[0] || {};
      const row = byId.get(String(oldId));
      if (row) { row.status = 'superseded'; row.superseded_by = newId; }
    }
    return { ok: true };
  };
  return { handle, rows: rawRows, byId, writes, brainWrite };
}

// The status of a row in a fixture, read back through the same single-row lookup the guard uses.
function byIdOf(handle, id) {
  return handle.prepare('SELECT k.id AS id FROM knowledge k WHERE k.id = ?').get(id);
}

describe('noteSets: the set rule', () => {
  it('groups file notes by (source, source_project) and canonical notes by exact scope', () => {
    const a = fileRaw({ project: 'p-one' });
    const b = fileRaw({ project: 'p-one' });
    const other = fileRaw({ project: 'p-two' });
    const canon = canonicalRaw({ scope: { kind: 'global', id: 'owner' } });
    const otherScope = canonicalRaw({ scope: { kind: 'session', id: 'S1' } });
    const writing = canonicalRaw({ type: 'writing' });
    const { handle } = fixture([a, b, other, canon, otherScope, writing]);

    const sets = noteSets(handle);
    const mine = sets.find((s) => s.notes.some((n) => n.id === a.id));
    assert.ok(mine, 'the file set is present');
    assert.equal(mine.kind, 'file');
    assert.deepEqual(mine.notes.map((n) => n.id).sort(), [a.id, b.id].sort());
    assert.ok(!mine.notes.some((n) => n.id === other.id), 'a different project is a different set');

    const canonSet = sets.find((s) => s.notes.some((n) => n.id === canon.id));
    assert.equal(canonSet.kind, 'canonical');
    assert.equal(canonSet.key, 'canonical:global:owner');
    assert.ok(!canonSet.notes.some((n) => n.id === otherScope.id), 'a different scope is a different set');
    assert.ok(!sets.some((s) => s.notes.some((n) => n.id === writing.id)), 'writing notes are excluded');
  });

  it('orders every set oldest first', () => {
    const late = fileRaw({ project: 'p-order', firstSeen: '2026-02-01T00:00:00.000Z' });
    const early = fileRaw({ project: 'p-order', firstSeen: '2026-01-01T00:00:00.000Z' });
    const { handle } = fixture([late, early]);
    const set = noteSets(handle).find((s) => s.kind === 'file');
    assert.deepEqual(set.notes.map((n) => n.id), [early.id, late.id]);
  });
});

describe('maintainNoteSet: deterministic maintenance', () => {
  it('keeps the OLDEST of two identical notes and supersedes the other', async () => {
    const older = fileRaw({ project: 'p-ident', body: `a body repeated twice. ${MARKER}`, firstSeen: '2026-01-01T00:00:00.000Z' });
    const newer = fileRaw({ project: 'p-ident', body: `a body repeated twice. ${MARKER}`, firstSeen: '2026-02-01T00:00:00.000Z' });
    const { handle } = fixture([older, newer]);
    const set = noteSets(handle).find((s) => s.kind === 'file');

    const applied = [];
    const result = await maintainNoteSet(set, { apply: async (op) => { applied.push(op); return { ok: true }; } });
    assert.equal(result.identical, 1);
    assert.equal(applied.length, 1);
    assert.equal(applied[0].id, newer.id, 'the newer copy is the one superseded');
    assert.equal(applied[0].survivor, older.id, 'the survivor is the OLDEST note');
    assert.equal(applied[0].rule, 'identical');
    assert.equal(applied[0].key, set.key);
  });

  it('two notes in different sets are never merged, even with identical text', async () => {
    const text = `identical body across two callers. ${MARKER}`;
    const left = fileRaw({ project: 'p-left', body: text });
    const right = fileRaw({ project: 'p-right', body: text });
    const { handle } = fixture([left, right]);

    const applied = [];
    for (const set of noteSets(handle)) {
      const result = await maintainNoteSet(set, { apply: async (op) => { applied.push(op); return { ok: true }; } });
      assert.equal(result.identical, 0, 'a lone note in its own set has no twin to merge with');
    }
    assert.deepEqual(applied, []);
    assert.equal(byIdOf(handle, left.id).status, 'active');
    assert.equal(byIdOf(handle, right.id).status, 'active');
  });

  it('resolves a three-note containment chain to one survivor, and never supersedes a protected note', async () => {
    const x = fileRaw({ project: 'p-chain', body: 'one sentence here.' });
    const y = fileRaw({ project: 'p-chain', body: 'one sentence here. And a second sentence.' });
    const z = fileRaw({ project: 'p-chain', body: 'one sentence here. And a second sentence. Plus a third one.' });
    const protectedNote = fileRaw({ project: 'p-chain', body: 'one sentence here. And a second sentence. Plus a third one.', protectedRow: true });
    const { handle } = fixture([x, y, z, protectedNote]);
    const set = noteSets(handle).find((s) => s.kind === 'file');

    const applied = [];
    const result = await maintainNoteSet(set, { apply: async (op) => { applied.push(op); return { ok: true }; } });
    // x (1 sentence) and y (2) are each contained in a longer note; z is the longest and is the
    // survivor. The protected note carries z's exact text, so it ties rather than contains.
    assert.equal(result.contained, 2, 'x and y are contained in a longer note');
    assert.ok(!applied.some((op) => op.id === protectedNote.id), 'a protected note is never superseded');
    const survivors = new Set(applied.map((op) => (op.rule === 'contained' ? op.survivor : null)).filter(Boolean));
    assert.equal(survivors.size, 1, 'the chain resolves to ONE final survivor');
    assert.equal([...survivors][0], z.id, 'the longest note is the survivor');
  });

  it('never supersedes a protected canonical note, but may let it survive', async () => {
    const stated = canonicalRaw({ summary: `owner said this. ${MARKER}`, origin: 'stated' });
    const derived = canonicalRaw({ summary: `owner said this. ${MARKER}` });
    const { handle } = fixture([stated, derived]);
    const set = noteSets(handle).find((s) => s.kind === 'canonical');
    assert.equal(set.notes.find((n) => n.id === stated.id).protected, true);
    assert.equal(set.notes.find((n) => n.id === derived.id).protected, false);

    const applied = [];
    const result = await maintainNoteSet(set, { apply: async (op) => { applied.push(op); return { ok: true }; } });
    assert.equal(result.identical, 1);
    assert.deepEqual(applied.map((op) => op.id), [derived.id], 'the protected note is never the one superseded');
    assert.equal(applied[0].survivor, stated.id);
  });
});

describe('the same-set guard', () => {
  it('refuses a supersede across sets and allows one inside a set', async () => {
    const a = fileRaw({ project: 'g-one' });
    const b = fileRaw({ project: 'g-two' });
    const c = fileRaw({ project: 'g-one' });
    const { handle, writes, brainWrite } = fixture([a, b, c]);
    assert.deepEqual(await maintenanceSupersede(a.id, b.id, { db: handle, brainWriteFn: brainWrite }), { ok: false, reason: 'cross_set' });
    assert.deepEqual(writes, [], 'a refused supersede performs no write');

    assert.deepEqual(await maintenanceSupersede(a.id, c.id, { db: handle, brainWriteFn: brainWrite }), { ok: true, reason: null, key: 'file::claude-memory:g-one' });
    assert.deepEqual(writes, [['noteMaintenanceSupersede', { oldId: a.id, newId: c.id }]]);
  });

  it('refuses a row that no caller can be given, and a self-supersede', async () => {
    const noBinding = fileRaw({ project: null });
    const bound = fileRaw({ project: 'g-three' });
    const { handle, writes, brainWrite } = fixture([noBinding, bound]);
    assert.equal((await maintenanceSupersede(noBinding.id, bound.id, { db: handle, brainWriteFn: brainWrite })).reason, 'not_maintainable');
    assert.equal((await maintenanceSupersede(bound.id, bound.id, { db: handle, brainWriteFn: brainWrite })).reason, 'same_row');
    assert.equal((await maintenanceSupersede('', bound.id, { db: handle, brainWriteFn: brainWrite })).reason, 'invalid_ids');
    assert.deepEqual(writes, []);
  });

  it('refuses to supersede a protected note, a note that is no longer active, or onto a survivor that is not served', async () => {
    const guarded = fileRaw({ project: 'g-four', protectedRow: true });
    const plain = fileRaw({ project: 'g-four' });
    const gone = fileRaw({ project: 'g-four' });
    gone.status = 'superseded';
    const { handle, writes, brainWrite } = fixture([guarded, plain, gone]);
    assert.equal((await maintenanceSupersede(guarded.id, plain.id, { db: handle, brainWriteFn: brainWrite })).reason, 'protected');
    assert.equal((await maintenanceSupersede(gone.id, plain.id, { db: handle, brainWriteFn: brainWrite })).reason, 'not_active');
    assert.equal((await maintenanceSupersede(plain.id, gone.id, { db: handle, brainWriteFn: brainWrite })).reason, 'survivor_not_active');
    assert.deepEqual(writes, [], 'none of the three reaches the write owner');
  });

  it('reports a refused write as a refusal, never as ok (the owner-routed seam is async)', async () => {
    const a = fileRaw({ project: 'g-four' });
    const b = fileRaw({ project: 'g-four' });
    const { handle } = fixture([a, b]);
    const refused = async () => { const err = new Error('brainCall method not whitelisted'); err.code = 'MEMDA_BRAIN_CALL_FORBIDDEN'; throw err; };
    await assert.rejects(
      () => maintenanceSupersede(a.id, b.id, { db: handle, brainWriteFn: refused }),
      (err) => err.code === 'MEMDA_BRAIN_CALL_FORBIDDEN',
      'the refusal reaches the caller instead of being reported as a successful write',
    );
  });
});

describe('proposals: recorded, never applied', () => {
  it('records ids only, counts malformed entries, and never supersedes on a model word', async () => {
    const text = `two notes saying one thing. ${MARKER}`;
    const a = fileRaw({ project: 'p-prop', body: `${text} First.` });
    const b = fileRaw({ project: 'p-prop', body: `${text} Second.` });
    const { handle } = fixture([a, b]);
    const set = noteSets(handle).find((s) => s.kind === 'file');
    const pairs = [{
      index: 1, set: set.key,
      a: { id: a.id, text: set.notes.find((n) => n.id === a.id).text },
      b: { id: b.id, text: set.notes.find((n) => n.id === b.id).text },
    }];
    const complete = async () => JSON.stringify([
      { pair: 1, same: true },
      { pair: 99, same: true }, // an index this run never sent
      { pair: 'nope' },         // malformed
      'not an object',
    ]);
    const judged = await judgePairs(pairs, { complete, log: { warn: () => {} } });
    assert.deepEqual(judged.same, [{ set: set.key, a: a.id, b: b.id }]);
    assert.equal(judged.rejected, 3);

    const stored = JSON.stringify(proposalRecord(judged.same, '2026-11-18T00:00:00.000Z'));
    assert.ok(!stored.includes(MARKER), 'no note text reaches the proposals key');
    assert.equal(byIdOf(handle, a.id).status, 'active', 'a model word supersedes nothing');
    assert.equal(byIdOf(handle, b.id).status, 'active');
  });

  it('applyProposals exists and supersedes through the injected effect', async () => {
    const calls = [];
    const results = await applyProposals(
      [{ set: 'k', a: 'x1', b: 'x2', at: 'now' }, { junk: true }],
      { apply: async (entry) => { calls.push(entry); return { ok: true }; } },
    );
    assert.deepEqual(calls, [{ set: 'k', a: 'x1', b: 'x2', at: 'now' }]);
    assert.deepEqual(results, [{ a: 'x1', b: 'x2', ok: true, reason: null }]);
  });

  it('proposalPairs bounds the work and stays inside one set', async () => {
    const a = fileRaw({ project: 'p-pairs', body: 'first note text.' });
    const b = fileRaw({ project: 'p-pairs', body: 'second note text.' });
    const { handle } = fixture([a, b]);
    const set = noteSets(handle).find((s) => s.kind === 'file');
    // rank() names only an id in ANOTHER set: no pair is ever proposed from it.
    const pairs = await proposalPairs([set], { db: handle, rank: async () => [{ id: 'not-in-this-set' }] });
    assert.deepEqual(pairs, []);

    const both = await proposalPairs([set], { db: handle, rank: async () => [{ id: b.id }] });
    assert.equal(both.length, 1, 'a hit inside the set becomes one pair');
    assert.equal(both[0].set, set.key);
    assert.deepEqual(Object.keys(both[0]).sort(), ['a', 'b', 'index', 'set']);
    assert.equal(both[0].a.id < both[0].b.id, true, 'the pair is ordered by id');
  });
});

describe('the run: nothing is deleted, no body is rewritten, a proposal key holds no text', () => {
  it('writes the run record under note-maintenance:last_run and leaves every body byte-identical', async () => {
    const body = `body kept byte for byte. ${MARKER}`;
    const a = fileRaw({ project: 'p-run', body });
    const b = fileRaw({ project: 'p-run', body });
    const { handle, rows, writes, brainWrite } = fixture([a, b]);
    const before = JSON.stringify(rows);
    const kv = new Map();
    const kvKeys = [];
    const kvStore = { getKv: (k) => (kv.has(k) ? kv.get(k) : null), setKv: (k, v) => { kvKeys.push(k); kv.set(k, v); } };
    const complete = async () => JSON.stringify([{ pair: 1, same: true }, { pair: 2, same: false }]);

    const record = await runNoteMaintenance({
      db: handle, kvStore, complete, nowIso: '2026-11-18T00:00:00.000Z',
      log: { warn: () => {}, log: () => {}, error: () => {} },
      deps: { brainWrite, rank: async () => [{ id: b.id }] },
    });

    assert.equal(record.at, '2026-11-18T00:00:00.000Z');
    assert.equal(record.sets, 1);
    assert.equal(record.notes, 2);
    assert.equal(record.superseded.identical, 1);
    assert.equal(record.superseded.contained, 0);
    assert.equal(record.proposals, 1, 'the model said "same" for one pair: it is RECORDED');
    assert.equal(record.rejected, 1, 'the entry naming a pair this run never sent is counted');
    assert.equal(record.failed.count, 0);
    assert.ok(kvKeys.includes(PROPOSALS_KEY) && kvKeys.includes(CHECKPOINT_KEY) && kvKeys.includes(LAST_RUN_KEY));
    assert.deepEqual(kv.get(LAST_RUN_KEY) && JSON.parse(kv.get(LAST_RUN_KEY)), record);

    // Nothing deletes a row and nothing rewrites a note: both rows are still there, with their own bytes.
    assert.equal(rows.length, 2, 'no row is deleted');
    const pristine = new Map(JSON.parse(before).map((r) => [r.id, r]));
    assert.equal(a.metadata_json, pristine.get(a.id).metadata_json, 'no note text is rewritten');
    assert.equal(b.metadata_json, pristine.get(b.id).metadata_json, 'no note text is rewritten');
    assert.equal(a.object, pristine.get(a.id).object);
    assert.equal(b.object, pristine.get(b.id).object);
    assert.equal(byIdOf(handle, a.id).status, 'active', 'the survivor is an existing active note');
    assert.equal(byIdOf(handle, b.id).status, 'superseded', 'the merged note is superseded, never deleted');
    assert.equal(writes.filter((w) => w[0] === 'noteMaintenanceSupersede').length, 1, 'exactly one guarded supersede');

    const stored = kv.get(PROPOSALS_KEY);
    assert.ok(!stored.includes(MARKER), 'the proposals key holds ids and no text');
    assert.ok(!stored.includes('body kept byte for byte'), 'no note text is stored');
    assert.ok(!JSON.stringify(record).includes(MARKER), 'the run record holds counts and no text');
  });

  it('an unchanged set makes no model call and no write on the second run', async () => {
    const a = fileRaw({ project: 'p-stable', body: 'a stable note.' });
    const { handle, writes, brainWrite } = fixture([a]);
    const kv = new Map();
    const kvStore = { getKv: (k) => (kv.has(k) ? kv.get(k) : null), setKv: (k, v) => kv.set(k, v) };
    const log = { warn: () => {}, log: () => {}, error: () => {} };

    const first = await runNoteMaintenance({
      db: handle, kvStore, complete: async () => '[]', nowIso: '2026-11-18T00:00:00.000Z',
      log, deps: { brainWrite, rank: async () => [] },
    });
    assert.equal(first.skipped, undefined);

    let calls = 0;
    const kvKeys = [];
    const kvStore2 = { getKv: kvStore.getKv, setKv: (k, v) => { kvKeys.push(k); kv.set(k, v); } };
    const writesBefore = writes.length;
    const second = await runNoteMaintenance({
      db: handle, kvStore: kvStore2, complete: async () => { calls += 1; return '[]'; },
      nowIso: '2026-11-19T00:00:00.000Z', log, deps: { brainWrite, rank: async () => [] },
    });

    assert.equal(calls, 0, 'an unchanged set makes no model call');
    assert.equal(second.superseded.identical, 0);
    assert.equal(writes.length, writesBefore, 'no supersede write on the unchanged run');
    assert.deepEqual(kvKeys.filter((k) => k !== LAST_RUN_KEY && k !== CHECKPOINT_KEY), [], 'no proposals write');
    assert.equal(second.sets, 1, 'the set is still reported');
  });

  it('with MEMDA_NOTE_MAINTENANCE=0 the run does nothing', async () => {
    const a = fileRaw({ project: 'p-off', body: 'a note that must not be touched.' });
    const { handle, writes, brainWrite } = fixture([a]);
    const previous = process.env.MEMDA_NOTE_MAINTENANCE;
    try {
      process.env.MEMDA_NOTE_MAINTENANCE = '0';
      const record = await runNoteMaintenance({
        db: handle, kvStore: { getKv: () => null, setKv: () => {} }, complete: async () => { throw new Error('no model call'); },
        nowIso: '2026-11-18T00:00:00.000Z', log: { warn: () => {}, log: () => {}, error: () => {} },
        deps: { brainWrite, rank: async () => [] },
      });
      assert.equal(record.skipped, 'flag_off');
      assert.deepEqual(writes, []);
      assert.equal(byIdOf(handle, a.id).status, 'active');
    } finally {
      if (previous === undefined) delete process.env.MEMDA_NOTE_MAINTENANCE;
      else process.env.MEMDA_NOTE_MAINTENANCE = previous;
    }
  });

  it('counts a failed supersede by its short code, never by its text', async () => {
    const text = 'a note whose write fails.';
    const a = fileRaw({ project: 'p-fail', body: text });
    const c = fileRaw({ project: 'p-fail', body: text });
    const { handle } = fixture([a, c]);
    const kv = new Map();
    const kvStore = { getKv: (k) => (kv.has(k) ? kv.get(k) : null), setKv: (k, v) => kv.set(k, v) };
    const failing = () => { const error = new Error('write refused'); error.code = 'write_refused'; throw error; };

    const record = await runNoteMaintenance({
      db: handle, kvStore, complete: async () => '[]', nowIso: '2026-11-18T00:00:00.000Z',
      log: { warn: () => {}, log: () => {}, error: () => {} },
      deps: { brainWrite: failing, rank: async () => [] },
    });
    assert.equal(record.failed.count, 1);
    assert.deepEqual(record.failed.codes, { write_refused: 1 });
    assert.ok(!JSON.stringify(record).includes(text), 'the record names codes, not text');
    assert.equal(byIdOf(handle, c.id).status, 'active', 'a failed write leaves the note alone');
  });

  it('setFingerprint names the ids AND the revision each note carries, and never the text itself', () => {
    const notes = [{ id: 'n1', text: 'one body.' }, { id: 'n2', text: 'two body.' }];
    const set = { key: 'file::claude-memory:p', notes };
    const fp = setFingerprint(set);
    assert.ok(fp.startsWith('file::claude-memory:p#n1:'), 'the key, then the first id and its digest');
    assert.ok(fp.includes(',n2:'), 'every note in the set is named');
    assert.equal(fp, setFingerprint({ key: 'file::claude-memory:p', notes: [{ id: 'n1', text: 'one body.' }, { id: 'n2', text: 'two body.' }] }),
      'the same set fingerprints the same, so an unchanged set is skipped');
    assert.notEqual(fp, setFingerprint({ key: 'file::claude-memory:p', notes: [{ id: 'n1', text: 'one body, edited.' }, { id: 'n2', text: 'two body.' }] }),
      'a note whose text changed in place is not an unchanged set');
    assert.equal(fp, setFingerprint({ key: 'file::claude-memory:p', notes: [{ id: 'n1', text: ' one  body. ' }, { id: 'n2', text: 'two body.' }] }),
      'whitespace alone is not a change: the same normalisation the decision uses');
    assert.ok(!fp.includes('one body.'), 'the checkpoint carries a digest, never note text');
  });
});

// ── the run budget: a run is BOUNDED, its progress is DURABLE as it is made ──
// ONE fake clock, never a sleep: `deps.now` reads it, and every seam call advances it by the cost the
// fixture names — so a whole run's cost is arithmetic and a test can sit exactly on the budget edge.
const QUIET = { warn: () => {}, log: () => {}, error: () => {} };

// Every note of one set carries a DISTINCT body, so the "hit" the similarity seam returns is the
// sibling in the same project and the pair count per set is fixed at (notes in the set).
function rowsOf(projects) {
  const built = [];
  for (const project of projects) {
    built.push(fileRaw({ project, body: `note one of ${project}. ${MARKER}` }));
    built.push(fileRaw({ project, body: `note two of ${project}. ${MARKER}` }));
  }
  return built;
}

function worldOf(rows, { searchMs = 10, callMs = 10 } = {}) {
  const base = fixture(rows);
  const projectById = new Map(rows.map((row) => [row.id, JSON.parse(row.metadata_json).source_project || null]));
  const rowByText = new Map(rows.map((row) => [JSON.parse(row.metadata_json).body, row]));
  const state = { ms: 0, searches: [], calls: [], writes: [] };
  const kv = new Map();
  return {
    ...base,
    state,
    kv,
    kvStore: {
      getKv: (key) => (kv.has(key) ? kv.get(key) : null),
      setKv: (key, value) => { state.writes.push(key); kv.set(key, value); },
    },
    now: () => state.ms,
    // The similarity read as `proposalPairs` issues it: one call per note, priced in fake ms, naming
    // the OTHER notes of the same set (the rows the fixture put in the same project).
    rank: async ({ query }) => {
      state.searches.push(query);
      state.ms += searchMs;
      const note = rowByText.get(query);
      if (!note) return [];
      const project = projectById.get(note.id);
      return rows.filter((row) => row.id !== note.id && projectById.get(row.id) === project).map((row) => ({ id: row.id }));
    },
    complete: async () => {
      state.calls.push(state.ms);
      state.ms += callMs;
      return '[]'; // "no pair is the same" — the seam that records nothing and fails nothing
    },
  };
}

// One slice of the daily run: the world's seams, a budget and a clock read at call time (so a test can
// replace `world.now`/`world.complete` after building it).
const runSlice = (world, budgetMs, at) => runNoteMaintenance({
  db: world.handle,
  kvStore: world.kvStore,
  complete: world.complete,
  nowIso: at,
  log: QUIET,
  deps: { brainWrite: world.brainWrite, rank: world.rank, now: world.now, budgetMs },
});

describe('a run is bounded and resumable (items 1-4)', () => {
  it('drains a backlog larger than one budget in slices, and the next slice never revisits a finished set', async () => {
    const projects = ['q1', 'q2', 'q3', 'q4', 'q5', 'q6', 'q7', 'q8']; // 8 sets, 30 fake ms each
    const world = worldOf(rowsOf(projects));
    const budgetMs = 150; // exactly five sets' worth, so a slice is a whole number of sets

    const first = await runSlice(world, budgetMs, '2026-11-18T00:00:00.000Z');
    assert.equal(first.sets, 8);
    assert.equal(first.budget_ms, budgetMs, 'the budget the run was given is in the record');
    assert.equal(first.complete, false, 'one budget cannot clear this backlog');
    assert.ok(first.sets_done > 0 && first.sets_done < 8, `a partial slice finished ${first.sets_done} sets`);
    assert.equal(first.sets_remaining, 8 - first.sets_done, 'the record names what is left');
    assert.equal(world.state.searches.length, first.sets_done * 2, 'two near-neighbour searches per finished set');

    // The checkpoint holds exactly the sets THIS slice finished, and the run record was written.
    const checkpoint = JSON.parse(world.kv.get(CHECKPOINT_KEY));
    assert.equal(Object.keys(checkpoint).length, first.sets_done);
    assert.deepEqual(
      Object.keys(checkpoint).sort(),
      projects.slice(0, first.sets_done).map((project) => `file::claude-memory:${project}`).sort(),
      'the finished sets are the head of the deterministic order',
    );
    assert.deepEqual(JSON.parse(world.kv.get(LAST_RUN_KEY)), first, 'the run record is stored');

    // A run that left a backlog asks the scheduler to come back sooner (item 7), not in a day.
    const signalled = noteMaintenanceContinue(first);
    assert.equal(signalled._continue, true);
    assert.equal(signalled._continueDelayMs, CONTINUE_DELAY_MS);

    const firstSearches = [...world.state.searches];
    const second = await runSlice(world, budgetMs, '2026-11-19T00:00:00.000Z');
    const secondSearches = world.state.searches.slice(firstSearches.length);
    assert.equal(secondSearches.length, (8 - first.sets_done) * 2, 'the next slice works on what is left');
    for (const query of secondSearches) {
      assert.ok(!firstSearches.includes(query), `the next slice re-read a set the first one finished: ${query}`);
    }

    assert.equal(second.complete, true);
    assert.equal(second.sets_remaining, 0);
    assert.equal(Object.keys(JSON.parse(world.kv.get(CHECKPOINT_KEY))).length, 8, 'every set is checkpointed');
    assert.equal(noteMaintenanceContinue(second)._continue, undefined, 'a complete run does not ask to come back');
  });

  it('a model call that never answers is counted by its code, and its unjudged set is not checkpointed', async () => {
    const rows = [
      fileRaw({ project: 's-one', body: `one statement. ${MARKER}`, firstSeen: '2026-01-01T00:00:00.000Z' }),
      fileRaw({ project: 's-one', body: `one statement. ${MARKER}`, firstSeen: '2026-02-01T00:00:00.000Z' }),
      fileRaw({ project: 's-two', body: `another statement. ${MARKER}` }),
    ];
    const world = worldOf(rows, { searchMs: 10, callMs: 10 });
    const budgetMs = 100;
    // The seam stands in for the model layer's own abort: it spends the per-call timeout the run
    // derived from the remaining budget, then throws — a call that never answers.
    world.complete = async (_messages, { timeoutMs } = {}) => {
      world.state.calls.push(world.state.ms);
      world.state.ms += Number(timeoutMs) || 0;
      const err = new Error('The operation was aborted due to timeout');
      err.name = 'TimeoutError';
      throw err;
    };

    const record = await runSlice(world, budgetMs, '2026-11-18T00:00:00.000Z');

    assert.equal(world.state.ms, budgetMs, 'the run returns having spent exactly its budget, never past it');
    assert.equal(record.superseded.identical, 1, 'the deterministic result is recorded even though the model failed');
    assert.equal(record.failed.count, 1, 'the model failure is counted');
    assert.deepEqual(record.failed.codes, { model_error: 1 }, 'by its short code, never by its text');
    // The one set reached holds two notes sharing a body, so its near-neighbour read yields ONE pair.
    assert.equal(record.rejected, 1, 'the pair nobody answered for is counted rejected');
    assert.equal(record.proposals, 0);
    assert.equal(record.sets_done, 0, 'no set was fully judged');
    assert.equal(record.sets_remaining, 2);
    assert.equal(record.complete, false);
    assert.equal(world.kv.has(CHECKPOINT_KEY), false, 'the sets whose pairs were not judged are not checkpointed');
    assert.equal(world.kv.has(PROPOSALS_KEY), false, 'nothing is recorded from an unanswered call');
    assert.deepEqual(JSON.parse(world.kv.get(LAST_RUN_KEY)), record);
    assert.equal(noteMaintenanceContinue(record)._continue, undefined, 'a run that finished no set does not hot-loop');
  });

  it('progress is durable as it is made: a run abandoned midway keeps the sets it already finished', async () => {
    const projects = Array.from({ length: 30 }, (_, i) => `z${String(i + 1).padStart(2, '0')}`);
    const world = worldOf(rowsOf(projects), { searchMs: 1, callMs: 1 });
    // One checkpoint write per `CHECKPOINT_FLUSH_UNITS` units, and one unit here is one walked set (two
    // notes = a single chunk), so the run is abandoned exactly after the batch that was written.
    const abandoned = CHECKPOINT_FLUSH_UNITS;
    let kill = false;
    world.complete = async () => {
      world.state.calls.push(world.state.ms);
      world.state.ms += 1;
      // The set whose model call this was finishes; the NEXT read of the clock is the abandonment —
      // standing in for the process being killed, which the run cannot observe from inside.
      if (world.state.calls.length === abandoned) kill = true;
      return '[]';
    };
    world.now = () => {
      if (kill) throw new Error('the worker process was killed');
      return world.state.ms;
    };

    await assert.rejects(() => runSlice(world, 10 * 60 * 1000, '2026-11-18T00:00:00.000Z'), /killed/);

    const checkpoint = JSON.parse(world.kv.get(CHECKPOINT_KEY));
    assert.equal(Object.keys(checkpoint).length, abandoned,
      `the ${abandoned} finished sets were written before the run was abandoned`);
    assert.deepEqual(
      Object.keys(checkpoint).sort(),
      projects.slice(0, abandoned).map((project) => `file::claude-memory:${project}`).sort(),
      'they are the head of the deterministic order, so the next run starts where this one stopped',
    );
    assert.equal(world.kv.has(LAST_RUN_KEY), false, 'an abandoned run has no run record');
  });

  it('merges the proposals it finds into the stored list under MAX_PROPOSALS (item 2)', () => {
    const found = [{ set: 'k', a: 'n2', b: 'n3', at: 'new' }, { set: 'k', a: 'n1', b: 'n2', at: 'new' }];
    const prior = [{ set: 'k', a: 'n2', b: 'n3', at: 'old' }, { set: 'k', a: 'n9', b: 'n8', at: 'old' }];
    const merged = mergeProposalList(prior, found);
    assert.deepEqual(merged.map((entry) => entry.at), ['new', 'new', 'old'], 'newest first, deduplicated by set|a|b');
    assert.equal(merged.length, 3, 'the shared identity appears once, with the newest entry');
    assert.equal(mergeProposalList([], [{ set: 'k', a: 'x', b: 'y' }]).length, 1);
    assert.deepEqual(mergeProposalList([{ junk: true }], [{ nope: 1 }]), [], 'a malformed entry is dropped');
  });
});

// ── follow-up 1: the unit of progress is not a whole set ─────────────────────────────────────────
// A near-neighbour walk that the budget cut short must never be read as a finished set (item 1), and a
// set that cannot be searched and judged inside one budget must still make durable progress instead of
// starting at its first note for ever (item 2). `quietRank` prices a search in fake ms and finds NO
// pair, so the arithmetic below is the walk's own — one search per note, one model call per chunk.
function quietRank(world, searchMs) {
  return async ({ query }) => {
    world.state.searches.push(query);
    world.state.ms += searchMs;
    return [];
  };
}

describe('progress inside a set: a cut-short search is not a finished set (follow-up 1 items 1-2)', () => {
  it('proposalPairs says whether it searched every note it was given, and still returns a plain array', async () => {
    const set = {
      key: 'file::claude-memory:stats',
      kind: 'file',
      notes: [{ id: 'a', text: 'one.' }, { id: 'b', text: 'two.' }, { id: 'c', text: 'three.' }],
    };
    let ms = 0;
    const rank = async () => { ms += 10; return []; };

    const whole = {};
    const pairs = await proposalPairs([set], { rank, now: () => ms, stats: whole });
    assert.ok(Array.isArray(pairs), 'the return value is the pairs array it always was');
    assert.deepEqual(whole, { complete: true, searched: 3, notes: 3, capped: false },
      'every note was searched, and the walk reached the end');

    const cut = {};
    await proposalPairs([set], { rank, now: () => ms, deadlineMs: ms + 15, stats: cut });
    assert.equal(cut.complete, false, 'the budget stopped the walk, so it did NOT reach the end');
    assert.equal(cut.searched, 2, 'two notes really were searched');
    assert.equal(cut.notes, 3, 'three were given');

    const capped = {};
    const hits = async () => { ms += 1; return [{ id: 'a' }]; };
    const one = await proposalPairs([set], { rank: hits, limit: 1, now: () => ms, stats: capped });
    // follow-up 4: the limit is a between-notes rule, so the count can overshoot `limit` by the last
    // note's hits — exactly 1 here, because this seam answers with one in-set hit per note.
    assert.equal(one.length, 1);
    assert.equal(capped.capped, true, 'the pair limit, not the clock, stopped it');
    assert.equal(capped.complete, false);

    // A caller that passes no out-parameter sees exactly the old shape and nothing more.
    assert.deepEqual(await proposalPairs([], { rank, now: () => ms }), []);
    assert.deepEqual(await proposalPairs([{ key: 'k', notes: [] }], { rank, now: () => ms }), []);
  });

  it('never checkpoints a set whose search stopped early, and counts its unsearched notes as remaining', async () => {
    const rows = [];
    for (let i = 0; i < 4; i += 1) rows.push(fileRaw({ project: 'cut', body: `distinct statement ${i}. ${MARKER}` }));
    const world = worldOf(rows, { searchMs: 10, callMs: 10 });
    world.rank = quietRank(world, 10);
    const key = 'file::claude-memory:cut';

    // 25 fake ms: two searches fit (10 + 10), the third starts at 20 and overshoots, the fourth is
    // never started — so the walk stops with one note of the set unsearched. It yields no pair at all,
    // which is exactly the case that used to be read as a finished set.
    const first = await runSlice(world, 25, '2026-11-18T00:00:00.000Z');

    assert.equal(first.sets_done, 0, 'the set is NOT finished');
    assert.equal(first.sets_remaining, 1, 'and it is counted as remaining');
    assert.equal(first.complete, false);
    assert.equal(first.notes_done, 3, 'the three notes whose search really ran are counted done');
    assert.equal(first.notes_remaining, 1, 'the fourth is not');
    const checkpoint = JSON.parse(world.kv.get(CHECKPOINT_KEY));
    assert.ok(!Object.values(checkpoint).some((value) => typeof value === 'string'),
      'no finished entry is written for a set whose search did not finish');
    assert.equal(checkpoint[key].notes_done, 3, 'the cursor says how far the walk got, as a count');
    assert.ok(!JSON.stringify(checkpoint).includes('distinct statement'), 'and never a note\'s text');
    assert.equal(noteMaintenanceContinue(first)._continue, true, 'an advanced cursor is progress: come back');

    // The next run resumes at the note the first one never reached: the three it searched are not
    // searched again.
    const firstSearches = [...world.state.searches];
    assert.equal(firstSearches.length, 3);
    const second = await runSlice(world, 10 * 60 * 1000, '2026-11-19T00:00:00.000Z');
    const secondSearches = world.state.searches.slice(firstSearches.length);
    assert.equal(secondSearches.length, 1, 'only the note the first run never reached');
    for (const query of secondSearches) {
      assert.ok(!firstSearches.includes(query), 'a note the walk already searched is never searched twice');
    }
    assert.equal(second.sets_done, 1, 'now the set is finished');
    assert.equal(second.complete, true);
    assert.equal(second.notes_done, 1);
    assert.equal(second.notes_remaining, 0);
    assert.equal(typeof JSON.parse(world.kv.get(CHECKPOINT_KEY))[key], 'string',
      'a finished set keeps the plain fingerprint entry');
  });

  it('drains ONE set larger than the budget over several runs, and finishes it (follow-up 1 item 2)', async () => {
    const size = 45; // more than two chunks of NOTES_PER_CHUNK notes
    const rows = [];
    for (let i = 0; i < size; i += 1) rows.push(fileRaw({ project: 'big', body: `statement ${i} of the big set. ${MARKER}` }));
    const world = worldOf(rows, { searchMs: 1, callMs: 1 });
    world.rank = quietRank(world, 1);
    const key = 'file::claude-memory:big';

    // One search costs 1 fake ms and this set yields no pair, so no model call is charged: a 25 ms
    // budget is one whole chunk of NOTES_PER_CHUNK searches, then five more of the next chunk.
    const first = await runSlice(world, 25, '2026-11-18T00:00:00.000Z');
    assert.equal(first.sets_done, 0, 'the set is bigger than one budget');
    assert.equal(first.sets_remaining, 1);
    assert.equal(first.notes_done, NOTES_PER_CHUNK + 5, 'one whole chunk, and five notes of the next');
    assert.equal(first.notes_remaining, size - (NOTES_PER_CHUNK + 5));
    assert.equal(JSON.parse(world.kv.get(CHECKPOINT_KEY))[key].notes_done, NOTES_PER_CHUNK + 5);
    assert.equal(noteMaintenanceContinue(first)._continue, true, 'a moved cursor asks to come back');

    const before = [...world.state.searches];
    const second = await runSlice(world, 10 * 60 * 1000, '2026-11-19T00:00:00.000Z');
    const after = world.state.searches.slice(before.length);
    assert.equal(after.length, size - (NOTES_PER_CHUNK + 5), 'the second run walks only what is left');
    assert.equal(new Set([...before, ...after]).size, size, 'every note of the set was searched exactly once');
    assert.equal(second.sets_done, 1, 'and the set is finished');
    assert.equal(second.complete, true);
    assert.equal(second.notes_remaining, 0);
    assert.equal(typeof JSON.parse(world.kv.get(CHECKPOINT_KEY))[key], 'string', 'finished: a plain fingerprint');
    assert.equal(noteMaintenanceContinue(second)._continue, undefined, 'a complete run does not ask to come back');
  });

  it('starts a partly walked set again when its fingerprint moved (follow-up 1 item 2)', async () => {
    const size = 30;
    const rows = [];
    for (let i = 0; i < size; i += 1) rows.push(fileRaw({ project: 'churn', body: `statement ${i}. ${MARKER}` }));
    const world = worldOf(rows, { searchMs: 1, callMs: 1 });
    world.rank = quietRank(world, 1);
    const key = 'file::claude-memory:churn';

    const first = await runSlice(world, 25, '2026-11-18T00:00:00.000Z');
    assert.equal(first.notes_done, NOTES_PER_CHUNK + 5, 'a partial walk: one chunk and five notes of the next');
    assert.equal(JSON.parse(world.kv.get(CHECKPOINT_KEY))[key].notes_done, NOTES_PER_CHUNK + 5);

    // A note the walk ALREADY passed is edited in place: the set is no longer the one the cursor was
    // written for, so the cursor is not trusted.
    const edited = rows[rows.length - 1]; // the walk's first note (the set's newest)
    const meta = JSON.parse(edited.metadata_json);
    meta.body = `${meta.body} edited.`;
    edited.metadata_json = JSON.stringify(meta);

    const before = [...world.state.searches];
    const second = await runSlice(world, 10 * 60 * 1000, '2026-11-19T00:00:00.000Z');
    const after = world.state.searches.slice(before.length);
    assert.equal(after.length, size, 'the whole set is walked again, from its first note');
    assert.ok(after[0].includes('edited'), 'starting with the note whose text moved');
    assert.equal(second.sets_done, 1);
    assert.equal(second.complete, true);
  });

  it('a run that advanced nothing at all does not ask to come back (item 2)', () => {
    const record = { at: 'x', complete: false, sets_done: 0, sets_remaining: 3, notes_done: 0 };
    assert.equal(noteMaintenanceContinue(record)._continue, undefined, 'nothing durable happened');
    assert.equal(noteMaintenanceContinue({ ...record, notes_done: 4 })._continue, true, 'a cursor moved');
    assert.equal(noteMaintenanceContinue({ ...record, sets_done: 1 })._continue, true, 'a set finished');
  });
});

// ── follow-up 1 item 3: the DETERMINISTIC pass is deadline-aware and resumable ────────────────────
// `maintainNoteSet` is O(n² · L) (memory/note-dedupe.js: the containment scan builds a sentence `Set`
// for every standing note, per standing note). A set may hold as many notes as the read allows
// (brain/note-set-rows.js:26 DEFAULT_LIMIT = 5000), where the pass measures ~413 s of a 555 s run
// budget, so the run gives it the deadline and the pass stops at its safe point. These two tests pin
// that: the scan reports how far it got, the next run picks it up there, and the verdicts are exactly
// the ones an uninterrupted pass would have made.
describe('the deterministic pass yields and resumes (follow-up 1 item 3)', () => {
  // 12 notes with distinct sentences; the LAST one is a strict sentence-subset of the first, so the
  // pass supersedes exactly one note — a verdict that must survive being computed in two slices.
  function passSet() {
    const notes = [];
    for (let i = 0; i < 12; i += 1) {
      notes.push({
        id: `n${i}`,
        text: `sentence a${i}. sentence b${i}. sentence c${i}.`,
        created: `2026-01-01T00:00:${String(i).padStart(2, '0')}.000Z`,
        rowid: i,
      });
    }
    notes[11].text = 'sentence a3. sentence b3.';
    return { key: 'file::claude-memory:pass', kind: 'file', notes };
  }

  it('yields at a safe point, says how far it got, and resumes without changing a verdict', async () => {
    const wholeOps = [];
    const whole = await maintainNoteSet(passSet(), {
      apply: async (op) => { wholeOps.push(op); return { ok: true }; },
    });
    assert.equal(whole.complete, true, 'with no deadline the pass always finishes');
    assert.equal(whole.decided, 12, 'and it decided every note');
    assert.deepEqual(wholeOps.map((op) => [op.id, op.survivor, op.rule]), [['n11', 'n3', 'contained']]);

    // A clock that costs 10 ms per reading: a 40 ms deadline is four readings, so the scan decides
    // three notes and stops BEFORE touching the fourth — nothing of it is computed, so it is simply
    // where the next pass starts.
    let ms = 0;
    const now = () => { ms += 10; return ms; };
    const cutOps = [];
    const cut = await maintainNoteSet(passSet(), {
      apply: async (op) => { cutOps.push(op); return { ok: true }; },
      deadlineMs: 40,
      now,
    });
    assert.equal(cut.complete, false, 'the deadline stopped the scan');
    assert.equal(cut.decided, 3, 'exactly the notes it decided');
    assert.equal(cut.identical, 0);
    assert.equal(cut.contained, 0);
    assert.deepEqual(cutOps, [], 'the contained note is further along the order, so nothing was applied yet');

    const restOps = [];
    const rest = await maintainNoteSet(passSet(), {
      apply: async (op) => { restOps.push(op); return { ok: true }; },
      from: cut.decided,
    });
    assert.equal(rest.complete, true, 'resumed, the scan reaches the end');
    assert.equal(rest.decided, 12 - 3, 'and decides exactly the notes the cut pass did not');
    assert.deepEqual(restOps.map((op) => [op.id, op.survivor, op.rule]), [['n11', 'n3', 'contained']]);
    assert.deepEqual(
      [...cutOps, ...restOps].map((op) => [op.id, op.survivor]),
      wholeOps.map((op) => [op.id, op.survivor]),
      'the two slices supersede exactly what the uninterrupted pass supersedes',
    );

    // `from` at or past the end is not an error and decides nothing, and a resumed pass still applies
    // the writes it decided (the caller's `from` is a count, never a note's text).
    const past = await maintainNoteSet(passSet(), { from: 99 });
    assert.equal(past.complete, true);
    assert.equal(past.decided, 0);
  });

  it('checkpoints a pass that cannot fit, resumes it, and finishes the set (follow-up 1 item 3)', async () => {
    const size = 20;
    const rows = [];
    for (let i = 0; i < size; i += 1) rows.push(fileRaw({ project: 'slowpass', body: `distinct statement ${i} of the slow set.` }));
    // The contained note is the LAST one in the pass's order (oldest first, ties by rowid), so it can
    // only be reached by a run that continues where the previous one stopped.
    const firstMeta = JSON.parse(rows[0].metadata_json);
    firstMeta.body = 'alpha beta. gamma delta.';
    rows[0].metadata_json = JSON.stringify(firstMeta);
    const lastMeta = JSON.parse(rows[rows.length - 1].metadata_json);
    lastMeta.body = 'alpha beta.';
    rows[rows.length - 1].metadata_json = JSON.stringify(lastMeta);
    const lastId = rows[rows.length - 1].id;

    const world = worldOf(rows, { searchMs: 0, callMs: 0 });
    world.rank = quietRank(world, 0);
    const key = 'file::claude-memory:slowpass';
    // A clock that costs 10 ms per READING and never winds back: each run spends one reading on its
    // deadline and one on the set loop, so a 40 ms budget is two decided notes (see the arithmetic in
    // the direct test above).
    let ms = 0;
    world.now = () => { ms += 10; return ms; };

    const sliceOne = await runSlice(world, 40, '2026-11-18T00:00:00.000Z');
    assert.equal(sliceOne.sets_done, 0, 'the pass did not finish, so the set is not finished');
    assert.equal(sliceOne.complete, false);
    assert.equal(sliceOne.notes_done, 2, 'the record says how much of the pass this run decided');
    assert.equal(sliceOne.notes_remaining, size - 2);
    assert.equal(world.state.searches.length, 0, 'the walk waits for a pass that finishes: no note is searched yet');
    const entryOne = JSON.parse(world.kv.get(CHECKPOINT_KEY))[key];
    assert.equal(typeof entryOne, 'object', 'a cut pass is a partial entry, never the plain fingerprint');
    assert.equal(entryOne.pass_done, 2, 'the position the scan stopped at, as a count');
    assert.equal(entryOne.notes_done, 0, 'the walk has not moved');
    assert.ok(!JSON.stringify(entryOne).includes('distinct statement'), 'a checkpoint never carries a note\'s text');
    assert.equal(noteMaintenanceContinue(sliceOne)._continue, true, 'a resumed slice is durable progress');

    // The next slice RESUMES the scan: two more decided notes land at positions 2 and 3, not at 0 and
    // 1 — a pass that restarted would report 2 again.
    const sliceTwo = await runSlice(world, 40, '2026-11-19T00:00:00.000Z');
    const entryTwo = JSON.parse(world.kv.get(CHECKPOINT_KEY))[key];
    assert.equal(sliceTwo.notes_done, 2);
    assert.equal(entryTwo.pass_done, 4, 'the scan continued where it stopped, it did not start again');
    assert.equal(world.state.searches.length, 0, 'still nothing searched');

    // A run with room finishes the pass, and only then walks the set.
    world.now = () => ms; // the clock stops: the rest of the work fits
    const sliceThree = await runSlice(world, 10 * 60 * 1000, '2026-11-20T00:00:00.000Z');
    assert.equal(sliceThree.sets_done, 1, 'the run that continues the scan finishes the set');
    assert.equal(sliceThree.complete, true);
    assert.equal(sliceThree.notes_remaining, 0);
    assert.equal(world.state.searches.length, size, 'then the walk searched every note of the set exactly once');
    assert.equal(typeof JSON.parse(world.kv.get(CHECKPOINT_KEY))[key], 'string', 'finished: the plain fingerprint');
    assert.equal(noteMaintenanceContinue(sliceThree)._continue, undefined, 'a complete run does not ask to come back');

    // WHAT it supersedes is unchanged by the slices: exactly the containment the direct test pins.
    const ops = world.writes.filter(([method]) => method === 'noteMaintenanceSupersede').map(([, payload]) => payload);
    assert.deepEqual(ops.map((payload) => [String(payload.oldId), String(payload.newId)]), [[lastId, rows[0].id]]);
  });

  it('starts the pass again when the fingerprint moved (follow-up 1 item 3)', async () => {
    const size = 12;
    const rows = [];
    for (let i = 0; i < size; i += 1) rows.push(fileRaw({ project: 'passchurn', body: `distinct statement ${i} of the churning set.` }));
    const world = worldOf(rows, { searchMs: 0, callMs: 0 });
    world.rank = quietRank(world, 0);
    const key = 'file::claude-memory:passchurn';
    let ms = 0;
    world.now = () => { ms += 10; return ms; };

    const sliceOne = await runSlice(world, 40, '2026-11-18T00:00:00.000Z');
    assert.equal(sliceOne.notes_done, 2);
    assert.equal(JSON.parse(world.kv.get(CHECKPOINT_KEY))[key].pass_done, 2);

    // A note the scan already decided is edited: the set is no longer the one the cursor was written
    // for, so the cursor is not trusted and the pass starts from its first note.
    const edited = JSON.parse(rows[0].metadata_json);
    edited.body = `${edited.body} Edited.`;
    rows[0].metadata_json = JSON.stringify(edited);

    const sliceTwo = await runSlice(world, 40, '2026-11-19T00:00:00.000Z');
    assert.equal(JSON.parse(world.kv.get(CHECKPOINT_KEY))[key].pass_done, 2,
      'the scan started again, so this slice is two decisions of a fresh pass');
    assert.equal(sliceTwo.notes_remaining, size - 2);
  });
});

describe('the descriptor: an explicit worker timeout, and a budget derived below it (items 5-7)', () => {
  it('carries workerTimeoutMs and passes the run a budget below it', async () => {
    const seen = [];
    const descriptor = noteMaintenanceJobDescriptor({
      runIfHome: (name, fn) => fn(),
      log: QUIET,
      deps: { runNoteMaintenance: async (args) => { seen.push(args); return { at: 'x', complete: true, sets_done: 1 }; } },
    });
    assert.equal(descriptor.workerTimeoutMs, NOTE_MAINTENANCE_WORKER_TIMEOUT_MS);
    assert.ok(descriptor.workerTimeoutMs > 120 * 1000, 'far above the 120 s default the run used to be killed by');

    const result = await descriptor.run();
    assert.equal(seen.length, 1, 'the descriptor drives the run');
    assert.ok(seen[0].deps.budgetMs > 0 && seen[0].deps.budgetMs < descriptor.workerTimeoutMs,
      `the run budget (${seen[0].deps.budgetMs} ms) is below the worker timeout (${descriptor.workerTimeoutMs} ms)`);
    assert.equal(seen[0].deps.budgetMs, NOTE_MAINTENANCE_WORKER_TIMEOUT_MS - NOTE_MAINTENANCE_BUDGET_MARGIN_MS,
      'derived in ONE place from the descriptor\'s own timeout');
    assert.equal(result._continue, undefined, 'a complete run does not ask to come back');
  });

  it('derives the budget from an injected workerTimeoutMs, keeping the margin', async () => {
    const seen = [];
    const descriptor = noteMaintenanceJobDescriptor({
      runIfHome: (name, fn) => fn(),
      log: QUIET,
      deps: { workerTimeoutMs: 120 * 1000, runNoteMaintenance: async (args) => { seen.push(args); return { at: 'x', complete: true }; } },
    });
    assert.equal(descriptor.workerTimeoutMs, 120 * 1000);
    await descriptor.run();
    assert.equal(seen[0].deps.budgetMs, 120 * 1000 - NOTE_MAINTENANCE_BUDGET_MARGIN_MS);
  });

  it('asks the scheduler to come back sooner only when the run finished work (item 7)', async () => {
    const runOf = (record) => noteMaintenanceJobDescriptor({
      runIfHome: (name, fn) => fn(),
      log: QUIET,
      deps: { runNoteMaintenance: async () => record },
    });
    const partial = await runOf({ at: 'x', complete: false, sets_done: 3, sets_remaining: 4 }).run();
    assert.equal(partial._continue, true, 'a backlog drains in slices, not one slice a day');
    assert.equal(partial._continueDelayMs, CONTINUE_DELAY_MS);
    const stalled = await runOf({ at: 'x', complete: false, sets_done: 0, sets_remaining: 4 }).run();
    assert.equal(stalled._continue, undefined, 'a run that finished nothing must not hot-loop');
    const done = await runOf({ at: 'x', complete: true, sets_done: 4, sets_remaining: 0 }).run();
    assert.equal(done._continue, undefined, 'a complete run waits for its interval');
  });
});

describe('noteMaintenanceFreshness: the job\'s own last run as a freshness entry', () => {
  const storeOf = (value) => ({ getKv: (key) => (key === LAST_RUN_KEY ? value : null), setKv: () => {} });

  it('names the job, is `unknown` before the first run, and reads fresh/stale from the run record', () => {
    const now = Date.parse('2026-11-18T12:00:00.000Z');

    assert.deepEqual(noteMaintenanceFreshness(storeOf(null), { nowMs: now }), [{
      source: 'note-maintenance', memory_type: 'job_run', rows_sampled: 0,
      newest_at: null, threshold_ms: 2 * DAY_MS, age_ms: null, state: 'unknown',
    }]);

    const fresh = noteMaintenanceFreshness(storeOf(JSON.stringify({ at: '2026-11-18T06:00:00.000Z' })), { nowMs: now });
    assert.equal(fresh.length, 1, 'one entry, the shape the freshness alert already reads');
    assert.equal(fresh[0].state, 'fresh');
    assert.equal(fresh[0].rows_sampled, 1);
    assert.equal(fresh[0].newest_at, '2026-11-18T06:00:00.000Z');
    assert.equal(fresh[0].age_ms, 6 * 60 * 60 * 1000);
    assert.equal(fresh[0].threshold_ms, 2 * DAY_MS);

    const stale = noteMaintenanceFreshness(storeOf(JSON.stringify({ at: '2026-11-01T06:00:00.000Z' })), { nowMs: now });
    assert.equal(stale[0].state, 'stale', 'a job that stopped running is named by its own record');
    assert.equal(stale[0].rows_sampled, 1);
    assert.ok(!JSON.stringify(stale).includes('note-maintenance:'), 'no note text and no key leak into the alert');
  });

  it('never throws on an unreadable kv store, and an unparsable stamp is `unknown`, not `stale`', () => {
    const broken = { getKv: () => { throw new Error('no kv store'); }, setKv: () => {} };
    assert.equal(noteMaintenanceFreshness(broken, { nowMs: 0 })[0].state, 'unknown');
    assert.equal(noteMaintenanceFreshness(storeOf('not json'), { nowMs: 0 })[0].state, 'unknown');
    assert.equal(noteMaintenanceFreshness(storeOf(JSON.stringify({ at: 'never' })), { nowMs: 0 })[0].state, 'unknown');
  });
});

// The memory jobs' worker-side bodies live with their registration. A job registered in
// memory/memory-jobs.js without a worker body (or the reverse) would run on the main thread or throw
// in the worker, so the two lists are pinned equal, and so is the worker's supported-job list.
describe('memory jobs: registration and worker bodies agree', () => {
  const { registerMemoryJobs, MEMORY_WORKER_JOBS, runMemoryWorkerJob } = require('../memory/memory-jobs');

  it('every job registerMemoryJobs registers has a worker body, and no body is unregistered', () => {
    const registered = [];
    registerMemoryJobs({
      scheduler: { register: (descriptor) => registered.push(descriptor.name) },
      runIfHome: (name, fn) => fn(),
      config: {},
      telemetry: { track() {}, trackError() {} },
      brain: {},
    });
    // `claim-loop` runs on the MAIN THREAD (it has no worker body), so it is deliberately NOT a
    // member of MEMORY_WORKER_JOBS; every OTHER job registered here must be. Adding `claim-loop` to
    // MEMORY_WORKER_JOBS instead would demand a `runMemoryWorkerJob` case that does not exist.
    // `running-facts` is also a main-thread
    // job: its descriptor's run() does local reads only and has no worker-side body either.
    const MAIN_THREAD_JOBS = ['claim-loop', 'running-facts'];
    assert.deepEqual([...registered].sort(), [...MEMORY_WORKER_JOBS, ...MAIN_THREAD_JOBS].sort());
    const supported = require('../lib/scheduler-worker-jobs').supportedSchedulerWorkerJobs();
    for (const name of MEMORY_WORKER_JOBS) assert.ok(supported.includes(name), `${name} must be worker-routed`);
  });

  it('the worker body derives the run budget from the payload\'s workerTimeoutMs, and defaults without one (item 6)', async () => {
    // No notes: no set, so no near-neighbour read and no model call — only the budget is under test.
    const { handle, brainWrite } = fixture([]);
    const stubBrain = { getDb: () => handle, getKv: () => null };

    const asked = await runMemoryWorkerJob('note-maintenance', { brain: stubBrain, brainWrite, workerTimeoutMs: 120 * 1000 });
    assert.equal(asked.budget_ms, 120 * 1000 - NOTE_MAINTENANCE_BUDGET_MARGIN_MS,
      'the SAME one derivation the descriptor\'s own `run` uses');
    assert.equal(asked.sets, 0);
    assert.equal(asked.complete, true);

    const silent = await runMemoryWorkerJob('note-maintenance', { brain: stubBrain, brainWrite });
    assert.equal(silent.budget_ms, NOTE_MAINTENANCE_WORKER_TIMEOUT_MS - NOTE_MAINTENANCE_BUDGET_MARGIN_MS,
      'a payload with no timeout falls back to the same constant, never to something smaller');
  });

  it('an unknown name is refused with a typed error', async () => {
    await assert.rejects(
      () => runMemoryWorkerJob('not-a-memory-job', { brain: {} }),
      (err) => err.code === 'MEMDA_UNSUPPORTED_MEMORY_WORKER_JOB',
    );
  });
});

// ── follow-up 3: a chunked walk is still a walk of the WHOLE set ──────────────────────────────────
// The run searches `NOTES_PER_CHUNK` notes at a time, so `proposalPairs` is handed the whole set for
// MEMBERSHIP and the chunk for the WALK. Before this, the membership map was built from the chunk
// alone, so every hit naming a note of the same set outside the chunk was silently dropped — invisible
// to the fixtures above, which put near notes next to each other, and fatal on a real population where
// the 42 near pairs of one 304-note set are spread across the walk.
const CHUNK_SIZE = NOTES_PER_CHUNK;

// `n` notes of ONE project (one set), spelled out: the walk order decides who shares a chunk.
function partnerRows(n) {
  const rows = [];
  for (let i = 0; i < n; i += 1) rows.push(fileRaw({ project: 'far', body: `far statement ${i} of ${n}. ${MARKER}` }));
  return rows;
}

// The pairs a model call was shown, as `idA|idB` — read out of the prompt `proposalMessages` built, so
// the assertion is on exactly what the model was asked, and on ids rather than text.
function pairsShownIn(messages, idByText) {
  const shown = [];
  for (const message of messages) {
    const content = String((message && message.content) || '');
    const cut = content.indexOf('PAIRS:');
    if (cut === -1) continue;
    for (const line of content.slice(cut + 'PAIRS:'.length).trim().split('\n')) {
      const entry = JSON.parse(line);
      shown.push([idByText.get(entry.a), idByText.get(entry.b)].sort().join('|'));
    }
  }
  return shown;
}

// A world whose similarity seam answers with exactly `partner(index)` (indices into `rows`), priced in
// fake ms, and whose model seam records every pair line it was shown and proposes nothing.
function worldOfPartners(rows, partner, { searchMs = 1, callMs = 1 } = {}) {
  const base = fixture(rows);
  const bodies = rows.map((row) => JSON.parse(row.metadata_json).body);
  const idByText = new Map(rows.map((row, i) => [bodies[i], row.id]));
  const indexOfText = new Map(bodies.map((text, i) => [text, i]));
  const state = { ms: 0, searches: [], messages: [], calls: 0 };
  const kv = new Map();
  return {
    ...base,
    state,
    idByText,
    kv,
    kvStore: {
      getKv: (key) => (kv.has(key) ? kv.get(key) : null),
      setKv: (key, value) => { kv.set(key, value); },
    },
    now: () => state.ms,
    rank: async ({ query }) => {
      state.searches.push(query);
      state.ms += searchMs;
      const index = indexOfText.get(query);
      if (index === undefined) return [];
      return partner(index).filter((other) => other !== index).map((other) => ({ id: rows[other].id }));
    },
    complete: async (messages) => {
      state.calls += 1;
      state.messages.push(...messages);
      state.ms += callMs;
      return '[]';
    },
  };
}

describe('a chunked walk is still a walk of the whole set (follow-up 3)', () => {
  it('proposes every pair whose two notes are in different chunks', async () => {
    const n = 2 * CHUNK_SIZE + 8; // 48 notes, 24 pairs
    const rows = partnerRows(n);
    // partner(i) = i + n/2: the far half. In walk order (newest first) a pair's two notes are 24
    // positions apart, so no chunk of `CHUNK_SIZE` ever holds both of them.
    const partner = (i) => [(i + n / 2) % n];
    const world = worldOfPartners(rows, partner);

    const record = await runSlice(world, DAY_MS, '2026-11-18T00:00:00.000Z');
    assert.equal(record.complete, true, 'one budget finishes this set');
    assert.equal(world.state.searches.length, n, 'every note was searched, chunk by chunk');

    const expected = [];
    for (let i = 0; i < n / 2; i += 1) expected.push([rows[i].id, rows[i + n / 2].id].sort().join('|'));
    const shown = [...new Set(pairsShownIn(world.state.messages, world.idByText))].sort();
    assert.deepEqual(shown, [...expected].sort(), 'every far-apart pair reached the model');

    // The defect this fixes, pinned against the OLD call shape (membership = the chunk alone): the very
    // same walk over the very same rank seam proposes nothing, because each chunk's hits name notes its
    // membership map does not hold.
    const set = noteSets(world.handle, {})[0];
    const firstChunk = [...set.notes].reverse().slice(0, CHUNK_SIZE);
    const oldShape = await proposalPairs([{ key: set.key, kind: set.kind, notes: firstChunk }], { rank: world.rank });
    assert.equal(oldShape.length, 0, 'with the chunk as membership, a far pair cannot be seen at all');
    const fixedShape = await proposalPairs(
      [{ key: set.key, kind: set.kind, notes: set.notes, walk: firstChunk }], { rank: world.rank, stats: {} },
    );
    assert.equal(fixedShape.length, CHUNK_SIZE, 'with the whole set as membership, that chunk finds its pairs');

    // A slice walks only itself: the walk counters stay counts of the notes SEARCHED, not of the set.
    const stats = {};
    await proposalPairs([{ key: set.key, kind: set.kind, notes: set.notes, walk: firstChunk }], { rank: world.rank, stats });
    assert.deepEqual(stats, { complete: true, searched: CHUNK_SIZE, notes: CHUNK_SIZE, capped: false });
  });

  it('asks the model about a pair reachable from both notes exactly once per run', async () => {
    const n = 2 * CHUNK_SIZE + 8;
    const rows = partnerRows(n);
    const partner = (i) => [(i + n / 2) % n]; // its own inverse: the two notes of a pair name each other
    const world = worldOfPartners(rows, partner);

    const record = await runSlice(world, DAY_MS, '2026-11-18T00:00:00.000Z');
    assert.equal(record.complete, true);

    const shown = pairsShownIn(world.state.messages, world.idByText);
    const distinct = new Set(shown);
    assert.equal(distinct.size, n / 2, 'one identity per pair of notes');
    assert.equal(shown.length, distinct.size, 'each of them asked about exactly once, never twice');
  });

  it('proposes exactly what one unchunked call over the same set proposes', async () => {
    const n = 60;
    const rows = partnerRows(n);
    // 19 * 19 = 361 = 6 * 60 + 1, so i -> 19i (mod 60) is its own inverse: the two notes of a pair name
    // each other. Its partners sit at distances 6, 18, 24, 36, 42, 54 in row order — some inside one
    // chunk, some far outside it — so both the same-chunk and the cross-chunk path are exercised.
    const partner = (i) => [(19 * i) % n];
    const world = worldOfPartners(rows, partner);

    let record = await runSlice(world, DAY_MS, '2026-11-18T00:00:00.000Z');
    for (let slice = 1; slice <= 10 && !record.complete; slice += 1) {
      record = await runSlice(world, DAY_MS, new Date(Date.UTC(2026, 10, 18 + slice)).toISOString());
    }
    assert.equal(record.complete, true, 'the chunked run finishes the set');
    const chunked = [...new Set(pairsShownIn(world.state.messages, world.idByText))].sort();

    // The reference: ONE call over the whole set, no chunking and no run budget.
    const set = noteSets(world.handle, {})[0];
    const whole = await proposalPairs([{ key: set.key, kind: set.kind, notes: set.notes }], { rank: world.rank });
    const unchunked = [...new Set(whole.map((pair) => [pair.a.id, pair.b.id].sort().join('|')))].sort();

    assert.ok(unchunked.length > 0, 'the fixture really does have near pairs');
    assert.deepEqual(chunked, unchunked, 'the chunked walk proposed exactly the whole-set walk\'s pairs');
  });
});

describe('a dense chunk loses none of its hits (follow-up 4)', () => {
  it('keeps every in-set hit of a chunk whose notes have more hits than PAIRS_PER_CHUNK', async () => {
    const n = 2 * CHUNK_SIZE; // 40 notes, three partners each = 120 pairs
    const rows = partnerRows(n);
    // partner(i) = the NEXT THREE notes, and the relation is deliberately NOT symmetric: a pair is
    // reachable from one of its notes only, so nothing can re-propose a pair a truncated search dropped.
    // Three hits per note also puts the batch boundary MID-note: 6 notes fill 18 of the 20 pairs, and it
    // is the 7th note whose hit list the old inside-the-loop check cut (20 kept of its 21) while still
    // counting it as searched — the cursor then moved past it and its third hit was lost for good.
    const partner = (i) => [1, 2, 3].map((d) => (i + d) % n);
    const world = worldOfPartners(rows, partner);

    let record = await runSlice(world, DAY_MS, '2026-11-18T00:00:00.000Z');
    for (let slice = 1; slice <= 40 && !record.complete; slice += 1) {
      record = await runSlice(world, DAY_MS, new Date(Date.UTC(2026, 10, 18 + slice)).toISOString());
    }
    assert.equal(record.complete, true, 'the chunked run finished the set across its slices');
    const chunked = [...new Set(pairsShownIn(world.state.messages, world.idByText))].sort();

    // The reference: ONE unchunked, uncapped walk over the same set — the identity set it yields is the
    // honest target, not the number of entries (a mutual pair is listed once per direction there).
    const set = noteSets(world.handle, {})[0];
    const ref = {};
    const whole = await proposalPairs([{ key: set.key, kind: set.kind, notes: set.notes }], {
      rank: world.rank, limit: 10 * n, stats: ref,
    });
    assert.equal(ref.complete, true, 'the reference walk reached the end of the set');
    assert.equal(ref.capped, false, 'and never hit its own limit');
    const unchunked = [...new Set(whole.map((pair) => [pair.a.id, pair.b.id].sort().join('|')))].sort();

    assert.equal(unchunked.length, 3 * n, 'the fixture really is dense: three distinct pairs per note');
    assert.ok(unchunked.length > PAIRS_PER_CHUNK, 'and denser than one model batch');
    assert.deepEqual(chunked, unchunked, 'the dense chunked walk lost none of the whole-set walk\'s pairs');
  });

  it('overshoots `limit` by at most one note\'s hits, and counts only the notes it fully consumed', async () => {
    const n = 10;
    const rows = partnerRows(n);
    const partner = (i) => [1, 2, 3].map((d) => (i + d) % n);
    const world = worldOfPartners(rows, partner);
    const set = noteSets(world.handle, {})[0];
    const stats = {};
    const pairs = await proposalPairs([{ key: set.key, kind: set.kind, notes: set.notes }], {
      rank: world.rank, limit: 5, stats,
    });
    // Two notes of three hits each: the limit is checked before the THIRD note, so the second note's
    // hits are all kept and the walk stops at 6 — never more than `limit + NEAR_LIMIT - 1`.
    assert.equal(pairs.length, 6, 'the last note before the stop contributes all of its hits');
    assert.ok(pairs.length <= 5 + NEAR_LIMIT - 1, 'and the overshoot is bounded by one note\'s hits');
    assert.equal(stats.searched, 2, 'the third note was never searched, so it is not counted as done');
    assert.equal(stats.capped, true, 'the limit, not the clock, stopped the walk');
    assert.equal(stats.complete, false);
  });
});
