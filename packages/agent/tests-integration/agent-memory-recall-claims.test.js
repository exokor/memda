'use strict';

// The recall read
// path delivers CLAIMS with their authority — `claim: true`, their origin and (for a learned claim) the
// `basis` that is their proof — and never delivers a learned claim the domain's own `conflicts` pairs
// with an active stated claim in the SAME result (the owner's words win).
//
// WHY THESE CASES NEED THE REAL STORE. A stated claim is proved at the write door under
// `CLAIM_PROOF_SCOPE` (not by a generalization phrase in its text), and a learned claim carries no owner
// quotation at all — its proof is its own `basis`. Only the real door and the real read path can show
// that a stored claim re-derives as verified rather than reading `assertion_unverified`. The conflicting
// learned claim is written BEFORE the stated one (the door refuses a conflict it can see), so the read
// path — not the write door — is the one that has to drop it.
//
// The fixture brain is tests/helpers/temp-brain-db.js (`cloneDb`) — a byte copy of the migrated
// template, never the live data dir, no port, no sleep — and the writes ride the production seam
// (`brainWrite('commitAgentMemory', …)`), the same one the tool and the loop job use. Fixture ids,
// session ids and paths are made up; nothing here reads a path, a name or an id specific to one install.

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const brain = require('../brain');
const { cloneDb } = require('../tests/helpers/temp-brain-db');
const recall = require('../brain/agent-memory-recall');
const briefing = require('../context/agent-memory-briefing');
const {
  CLAIM_TYPE, claimKey, claimSlot, createClaimNotes,
  registerClaimDomain, _resetClaimDomainsForTest,
} = require('../brain/agent-memory-claims');
const { brainWrite } = require('../loops/brain-write');
const { hashSourceContent } = require('../brain/agent-memory-evidence');

const DOMAIN = 'fixture_notes';
const SESSION = 'claims-recall-fixture-session';

// The fixture domain: two declared facets and a `conflicts` predicate that pairs two claims on payload
// (`follow`), exactly as brain/agent-memory-claims.js documents a domain without free-form facets.
function fixtureDomain(overrides = {}) {
  return {
    name: DOMAIN,
    facets: ['surface', 'tone'],
    facetValue: (facet, value) => {
      if (facet === 'surface') return ['chat', 'email'].includes(value);
      if (facet === 'tone') return ['terse', 'warm'].includes(value);
      return false;
    },
    checkpoint: async () => ({ fingerprint: 'fingerprint-fixture-1' }),
    reprove: async () => [],
    render: (note) => `Keep replies at ${note.basis.measures[0].value} words.`,
    conflicts: (a, b) => {
      const left = a && a.payload;
      const right = b && b.payload;
      if (!left || !right) return false;
      return left.follow !== right.follow;
    },
    ...overrides,
  };
}

const measureBasis = () => ({
  kind: 'measure',
  population: { episodes: 12, sessions: 4 },
  measures: [{ name: 'median_words_per_reply', value: 9, n: 12 }],
  method: 'fixture_token_count',
  computed_at: '2026-11-18T00:00:00.000Z',
});

const supportBasis = () => ({
  kind: 'support',
  support: { for: 8, against: 2, episodes: 12, sessions: 4 },
  post: { for: 1, against: 0, since: '2026-11-19T00:00:00.000Z' },
  evidence: [{ store: 'fixture-notes', id: 'note-fixture-2' }],
  model: 'fixture-model',
  promoted_at: '2026-11-19T00:00:00.000Z',
  computed_at: '2026-11-19T06:00:00.000Z',
});

// The user's stated text, stored as the authorizing source for the stated claim. `orchard` is
// the one signal term that pulls the stated claim (and the conflicting learned one) into one result.
const STATED_TEXT = 'Prefer the orchard wording when the surface is chat and the tone is terse.';

const readerIdentity = () => ({
  session_id: SESSION, repository_id: null, allow_global: true, native_memory: null,
});

// ONE note through the REAL write door (the same seam the claims unit test's door-level slice uses).
async function doorWrite(note, evidence) {
  return brainWrite('commitAgentMemory', {
    action: 'remember', note, evidence,
    context: { session_id: SESSION, repository_id: null, allow_global: false, native_memory: null },
  });
}

let testDir = null;

describe('recall delivers claims with their authority, and drops a conflicting learned one', () => {
  let statedId = null;
  let measuredId = null;
  let inducedId = null;

  before(async () => {
    testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-claims-recall-'));
    cloneDb(testDir);
    _resetClaimDomainsForTest();
    registerClaimDomain(fixtureDomain());

    // The loop's own write facade (the seam the daily claim loop uses) — a learned claim rides it.
    const notes = createClaimNotes({
      commit: (options) => brainWrite('commitAgentMemory', options),
      brain: { getKnowledge: (id) => brain.getKnowledge(id), getDb: () => brain.getDb() },
    });

    // A learned claim that CONFLICTS with the owner claim written below (payload.follow differs), so
    // the write door can store it — the stated claim does not exist yet. The read path must drop it.
    const induced = await notes.add({
      domain: DOMAIN,
      applies_when: { surface: 'chat', tone: 'terse' },
      origin: 'induced',
      summary: 'Retire the orchard wording when the surface is chat and the tone is terse.',
      payload: { follow: 'long' },
      basis: supportBasis(),
    });
    assert.equal(induced.ok, true, `the induced fixture claim must be stored: ${JSON.stringify(induced)}`);
    inducedId = induced.id;

    // A measured claim the loop wrote: no owner quotation, its `basis` is its proof.
    const measured = await notes.add({
      domain: DOMAIN,
      applies_when: { surface: 'email', tone: 'warm' },
      origin: 'measured',
      summary: 'The lantern wording runs to 12 episodes.',
      payload: { follow: 'short' },
      basis: measureBasis(),
    });
    assert.equal(measured.ok, true, `the measured fixture claim must be stored: ${JSON.stringify(measured)}`);
    measuredId = measured.id;

    // The owner's own claim, proved at the door under CLAIM_PROOF_SCOPE against the verbatim source.
    const memory = brain.insertMemory({
      source: 'memda-chat', memory_type: 'user_message', content: STATED_TEXT,
      timestamp: '2026-11-18T10:00:00.000Z',
    });
    const source = brain.getMemory(memory.id);
    const statedNote = {
      type: CLAIM_TYPE,
      domain: DOMAIN,
      applies_when: { surface: 'chat', tone: 'terse' },
      origin: 'stated',
      summary: STATED_TEXT,
      body: STATED_TEXT,
      payload: { follow: 'short' },
      basis: null,
    };
    statedNote.key = claimKey({
      domain: DOMAIN,
      appliesWhen: statedNote.applies_when,
      origin: 'stated',
      slot: claimSlot({ origin: 'stated', body: statedNote.body, summary: statedNote.summary, basis: null }),
    });
    const stated = await doorWrite(statedNote, [
      { source_id: memory.id, revision: hashSourceContent(source.content), role: 'user', quote: STATED_TEXT },
    ]);
    assert.equal(stated.ok, true, `the stated fixture claim must be stored: ${JSON.stringify(stated)}`);
    statedId = stated.id;
  });

  after(() => {
    try { brain.closeDb(); } catch { /* expected: the fixture brain may already be closed by the runner */ }
    if (testDir) fs.rmSync(testDir, { recursive: true, force: true });
    _resetClaimDomainsForTest();
  });

  it('returns a stated claim written through the real door as claim:true, origin:"stated" (not an omission)', async () => {
    const result = await recall.recallAgentMemory({ query: 'orchard wording', identity: readerIdentity() });
    assert.equal(result.status, 'ok', `diagnostics: ${JSON.stringify(result.diagnostics)}`);
    const stated = result.notes.find((note) => note.id === statedId);
    assert.ok(stated, `the stated claim must be delivered: ${JSON.stringify(result.notes)}`);
    assert.equal(stated.claim, true);
    assert.equal(stated.origin, 'stated');
    assert.equal(stated.domain, DOMAIN);
    assert.equal(stated.basis, null);
    assert.equal(
      result.diagnostics.some((entry) => entry.code === 'assertion_unverified' && entry.id === statedId),
      false,
      'a stated claim re-proves under its own proof scope, never as assertion_unverified',
    );
  });

  it('returns a learned claim written by the loop writer with its basis', async () => {
    const result = await recall.recallAgentMemory({ query: 'lantern wording', identity: readerIdentity() });
    assert.equal(result.status, 'ok', `diagnostics: ${JSON.stringify(result.diagnostics)}`);
    const measured = result.notes.find((note) => note.id === measuredId);
    assert.ok(measured, `the measured claim must be delivered: ${JSON.stringify(result.notes)}`);
    assert.equal(measured.claim, true);
    assert.equal(measured.origin, 'measured');
    assert.deepEqual(measured.basis, measureBasis());
  });

  it('drops a learned claim the domain pairs with an active stated claim, while the stated one is returned', async () => {
    const result = await recall.recallAgentMemory({ query: 'orchard wording', identity: readerIdentity() });
    assert.equal(result.status, 'ok', `diagnostics: ${JSON.stringify(result.diagnostics)}`);
    const ids = result.notes.map((note) => note.id);
    assert.ok(ids.includes(statedId), 'the stated claim is returned');
    assert.equal(ids.includes(inducedId), false, 'the conflicting induced claim is dropped');
    // The drop happens before rank is assigned, so positions stay 1..n and nothing re-orders after.
    result.notes.forEach((note, i) => assert.equal(note.rank, i + 1));
  });
});

// ── (claim supersession and its meta-test) ──────────────────────────────────
// KEYED CLAIM SUPERSESSION ACROSS NOTES. Two active native notes state a value for the same (entity,
// dimension) key at different dates; the OLDER note's render gains one `newer:` line naming the newer
// value and its file stem. Nothing is dropped, filtered or reordered — the older note is annotated only.
//
// The fixtures ride the SAME path the agent sees: adapter scan/ingest -> knowledge row ->
// noteProjectionForRow (the recall module's projection) -> renderNoteRecord / format. Synthetic text
// only; nothing here reads a real note, path or id.
const ingest = require('../loops/ingest');
const ClaudeMemoryAdapter = require('../adapters/claude-memory');
const { noteProjectionForRow } = require('../brain/agent-memory-recall');
const { renderNoteRecord } = require('../context/agent-memory-briefing');
const {
  buildClaimIndex, newerLines, MAX_NEWER_LINES,
} = require('../brain/note-claims');

describe('keyed claim supersession: an older native note renders a `newer:` line', () => {
  const claimsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-claims-'));
  const claimsRoot = path.join(claimsDir, 'projects');
  const writeNote = (name, description, modified, body) => {
    const file = path.join(claimsRoot, 'proj-claims', 'memory', `${name}.md`);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, `---\nname: ${name}\ndescription: ${description}\nmetadata:\n  type: project\n  modified: ${modified}\n---\n\n${body}\n`);
    return file;
  };
  const activeRow = (predicate) => brain.getDb()
    .prepare("SELECT * FROM knowledge WHERE predicate = ? AND status = 'active'").get(predicate);

  before(async () => {
    // This describe owns its OWN fixture brain (the claims describe above closed its own in `after`),
    // so it re-clones and sets the owner the ingest path needs — never the live data dir, no port.
    cloneDb(claimsDir);
    brain.setOwner('name', 'Test Owner');
    // A: the stale note (11-28) states db.sqlite 78 GB in its description.
    writeNote('note-a', 'refresh fails (db.sqlite 78 GB)', '2026-11-28T00:00:00.000Z', 'refresh fails (db.sqlite 78 GB)');
    // B: the newer note (12-04) states the shrunk size in its body.
    writeNote('note-b', 'cutover plan doc', '2026-12-04T00:00:00.000Z', 'db.sqlite shrunk to 3.6 GB');
    await ingest.runOnce([new ClaudeMemoryAdapter({ roots: [claimsRoot] })]);
  });

  after(() => {
    try { brain.closeDb(); } catch { /* expected: the fixture brain may already be closed by the runner */ }
    fs.rmSync(claimsDir, { recursive: true, force: true });
  });

  it('(regression): A gains one `newer:` line naming B\'s value, date and stem; B gains none', () => {
    const rowA = activeRow('note-a');
    const rowB = activeRow('note-b');
    assert.ok(rowA && rowB, 'both fixture notes derived active knowledge rows');
    const renderA = renderNoteRecord(noteProjectionForRow(rowA)).lines.join('\n');
    const renderB = renderNoteRecord(noteProjectionForRow(rowB)).lines.join('\n');
    assert.match(renderA, /^ {2}newer: db\.sqlite 3\.6GB as of 2026-12-04 \(note-b\)$/m, renderA);
    assert.equal(renderB.includes('newer:'), false, renderB);
  });

  it('values within 10% (78 vs 79 GB) produce no line; a different dimension never pairs', () => {
    const base = buildClaimIndex([
      { id: 'x1', object: 'db.sqlite 78 GB', valid_from: '2026-11-28T00:00:00.000Z',
        metadata_json: JSON.stringify({ source_summary: 'db.sqlite 78 GB', body: '', modified: '2026-11-28T00:00:00.000Z', file: '/x/x1.md' }) },
      { id: 'x2', object: 'db.sqlite 79 GB', valid_from: '2026-12-04T00:00:00.000Z',
        metadata_json: JSON.stringify({ source_summary: 'db.sqlite 79 GB', body: '', modified: '2026-12-04T00:00:00.000Z', file: '/x/x2.md' }) },
      { id: 'x3', object: 'db.sqlite 5 min', valid_from: '2026-12-05T00:00:00.000Z',
        metadata_json: JSON.stringify({ source_summary: 'db.sqlite 5 min', body: '', modified: '2026-12-05T00:00:00.000Z', file: '/x/x3.md' }) },
    ]);
    assert.deepEqual(newerLines('x1', base), [], '78 vs 79 GB is within 10%, so no line');
    assert.deepEqual(newerLines('x3', base), [], 'a duration never pairs with a bytes claim');
    assert.deepEqual(newerLines('x2', base), [], 'B is newest, so nothing is newer than it');
  });

  it('the recalled id list (order included) is identical with the flag on and off', () => {
    const rowA = activeRow('note-a');
    const rowB = activeRow('note-b');
    const notes = [noteProjectionForRow(rowA), noteProjectionForRow(rowB)]
      .map((note) => ({ ...note, rank: undefined }));
    const on = briefing.format({ notes, budget: 8000 });
    const previous = process.env.MEMDA_NOTE_CLAIM_SUPERSEDE;
    process.env.MEMDA_NOTE_CLAIM_SUPERSEDE = '0';
    let off;
    try {
      // A fresh require is not needed: env-flags resolves the value per read.
      off = briefing.format({ notes, budget: 8000 });
    } finally {
      if (previous === undefined) delete process.env.MEMDA_NOTE_CLAIM_SUPERSEDE;
      else process.env.MEMDA_NOTE_CLAIM_SUPERSEDE = previous;
    }
    assert.deepEqual(off.included_ids, on.included_ids);
    assert.equal(on.text.includes('newer:'), true);
    assert.equal(off.text.includes('newer:'), false);
  });

  // meta-test (abuse): 200 fixture notes stating 50 values for one key across 30 dates. Under this
  // collision pressure every note still gets ≤ MAX_NEWER_LINES `newer:` lines, each points to a strictly
  // later date than the note's own claim, none points to itself, and the delivered id list is unchanged.
  it('meta-test: 200 notes / 50 values / 30 dates — ≤2 lines each, strictly later, never itself, ids unchanged', () => {
    const noteCount = 200;
    const valueCount = 50;
    const dateCount = 30;
    const day = (n) => `2026-01-${String((n % 28) + 1).padStart(2, '0')}`;
    const dates = Array.from({ length: dateCount }, (_, i) => day(i));
    const rows = [];
    const ownDate = new Map();
    for (let i = 0; i < noteCount; i += 1) {
      const value = 10 * ((i % valueCount) + 1); // 10..500 GB
      const date = dates[i % dateCount];
      const id = `meta-${i}`;
      ownDate.set(id, date);
      rows.push({
        id,
        object: `db.sqlite ${value} GB`,
        valid_from: `${date}T00:00:00.000Z`,
        metadata_json: JSON.stringify({
          source_summary: `db.sqlite ${value} GB`, body: '', modified: `${date}T00:00:00.000Z`, file: `/x/${id}.md`,
        }),
      });
    }
    const index = buildClaimIndex(rows);
    const notes = [];
    for (const row of rows) {
      const newer = newerLines(row.id, index);
      assert.ok(newer.length <= MAX_NEWER_LINES, `${row.id} has at most ${MAX_NEWER_LINES} lines`);
      for (const line of newer) {
        assert.ok(line.asOf > ownDate.get(row.id), `${row.id}'s newer line points to a strictly later date`);
        assert.notEqual(line.stem, row.id, `${row.id}'s newer line never points to itself`);
      }
      notes.push({
        id: row.id, revision: 1, kind: 'project', summary: JSON.parse(row.metadata_json).source_summary,
        provenance: 'derived-document', as_of: ownDate.get(row.id), latest_updates: [], newer_lines: newer,
        scope: { kind: 'session', id: 's' }, sources: ['src'],
      });
    }
    // "id list unchanged" — the feature ANNOTATES, it never drops or reorders a record. At this
    // scale a `format` budget would bind on the renderer's FIXED 8,000-char cap, not on the feature (the
    // 200-note render overflows it either way), so the comparison is made over the renderer's own
    // per-note output: the layer the `newer:` lines actually change.
    const renderIds = () => notes.map((note) => {
      const block = renderNoteRecord(note);
      return block ? block.id : null;
    });
    const renderText = () => notes.map((note) => renderNoteRecord(note).lines.join('\n')).join('\n');
    const previous = process.env.MEMDA_NOTE_CLAIM_SUPERSEDE;
    let offIds;
    let offText;
    try {
      process.env.MEMDA_NOTE_CLAIM_SUPERSEDE = '0';
      offIds = renderIds();
      offText = renderText();
    } finally {
      if (previous === undefined) delete process.env.MEMDA_NOTE_CLAIM_SUPERSEDE;
      else process.env.MEMDA_NOTE_CLAIM_SUPERSEDE = previous;
    }
    const onIds = renderIds();
    const onText = renderText();
    assert.equal(onIds.length, noteCount, 'every fixture note renders a record');
    assert.equal(onIds.includes(null), false, 'every fixture note has an identity');
    assert.deepEqual(offIds, onIds, 'the delivered id list (order included) is identical with the flag on and off');
    assert.equal(onText.includes('newer:'), true, 'the flag-on render carries the claim lines');
    assert.equal(offText.includes('newer:'), false, 'the flag-off render is byte-identical to before');
  });
});
