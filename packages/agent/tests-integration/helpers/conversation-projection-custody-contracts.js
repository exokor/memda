'use strict';

/*
 * The behavioural contracts of TRUSTED PROJECTION CUSTODY — the trusted subscriber page handoff, the two
 * real private owner operations, the sealed projection write door, and the extraction/invalidation
 * consequences of an effective custody change.
 *
 * Registered ONCE from `tests-integration/conversation-subscriber.test.js` (criterion 8), with that
 * file's own runner wiring, so no new `.test.js` file is added and no runner wiring is duplicated here.
 * Every case drives the REAL modules over the REAL temp brain that file clones per test
 * (`tests/helpers/temp-brain-db.cloneDb`): the real `runConversationSubscriberOnce`, the real
 * `applyConversationFeedPage` / `applyConversationSnapshotPage` owner operations,
 * `commitConversationProjectionV2`, `listUnextractedProjection` and `commitAgentMemory`. The custody
 * strings are produced by the REAL shared binder (`bindPromptOrigins`) over real journal rows whose
 * revision is computed by the real shared `computeAuthorityRevision` — never hand-written 'proved' JSON.
 *
 * Every page crosses the client boundary as JSON (`transport()`), exactly like the production IPC hop,
 * so the map's process-local seal is proved to be created INSIDE the owner operation.
 */

const { sourceTextSha256 } = require('@memda/shared/agent-memory-source');
const { computeAuthorityRevision } = require('@memda/shared/agent-memory-origin-authority');
const { encodeSourceFence, bindPromptOrigins } = require('@memda/shared/agent-memory-source-binding');
const { admitDurableText } = require('@memda/shared/conversation-admission');

const {
  runConversationSubscriberOnce,
  readSubscriberState,
  STATE_KEY,
} = require('../../memory/conversation-subscriber');
const {
  commitConversationProjectionV2,
  listUnextractedProjection,
} = require('../../memory/conversation-projection-v2');
const {
  UNKNOWN_AUTHORITY,
  MAX_PROJECTION_BINDINGS,
  splitTrustedProjectionPage,
} = require('../../memory/conversation-projection-custody');
// The REAL CTM-projection provenance registrar (the production API for linking a knowledge artifact to
// the exact projection it quotes). The historical fixture below uses THIS, never a raw ledger INSERT.
const { registerProjectionArtifact } = require('../../memory/projection-artifacts');
const { commitAgentMemory } = require('../../loops/brain-custom-writes');
const { hashSourceContent } = require('../../brain/agent-memory-evidence');

const SESSION = 'ctm-custody-projection';
const PROVIDER = 'provider-custody';
const SOURCE_ID = 'src-projection';
const SOURCE_FINGERPRINT = 'c'.repeat(64);
const PROMPT_TEXT = 'the custody projection probe prompt';
const ANSWER_TEXT = 'the custody projection probe answer';
// Trusted source positions, half-open: the prompt's end IS the answer's start.
const PROMPT_START = 100;
const PROMPT_END = PROMPT_START + PROMPT_TEXT.length;
const ANSWER_START = PROMPT_END;
const ANSWER_END = ANSWER_START + ANSWER_TEXT.length;
const WINDOW_END = ANSWER_END;
const FENCE = encodeSourceFence({
  v: 1, unit: 'byte', source_id: SOURCE_ID, source_fingerprint: SOURCE_FINGERPRINT, position: PROMPT_START,
});

// One REAL immutable journal row: the revision is computed by the shared owner of that rule, so the
// binder's own well-formedness check recomputes it instead of trusting a literal.
function journalRow({ originId, actor, source, text, matchedStableKey = null, providerSessionId = PROVIDER }) {
  const entry = {
    origin_id: originId, ctm_session_id: SESSION, provider_session_id: providerSessionId,
    process_generation: 1, actor, source, submission_id: null, text_sha256: sourceTextSha256(text),
    source_cursor: FENCE, coverage_epoch: `epoch-${originId}`, source_repository_id: null,
    source_memory_repository_id: null, matched_stable_key: matchedStableKey, created_at_ms: 7,
  };
  entry.authority_revision = computeAuthorityRevision(entry);
  return entry;
}

// One complete ingestion window bound by the REAL shared binder (no hand-built 'proved' JSON).
function bindWindow({ rows, key, text = PROMPT_TEXT, answer = true, providerSessionId = PROVIDER, sessionId = SESSION }) {
  const items = [{
    stable_key: key, kind: 'user_prompt', text,
    source_position_start: PROMPT_START, source_position_end: PROMPT_START + text.length,
  }];
  if (answer) {
    items.push({
      stable_key: `${key}-answer`, kind: 'assistant_final', text: ANSWER_TEXT,
      source_position_start: ANSWER_START, source_position_end: ANSWER_END,
    });
  }
  const bound = bindPromptOrigins({
    items, origins: rows, window_complete: true, window_start: 0, window_end: WINDOW_END,
    position_unit: 'byte', source_id: SOURCE_ID, source_fingerprint: SOURCE_FINGERPRINT,
    ctm_session_id: sessionId, provider_session_id: providerSessionId,
  });
  if (bound.state !== 'ok') throw new Error(`the custody probe window was refused: ${bound.reason}`);
  return bound.entries;
}

// The stable key -> raw custody string a CTM page really carries (`_itemFromRow` sets `item.authority`
// to the stored string, and ONLY when the row actually has custody).
function authorityOf(entries, key) {
  const entry = entries.get(key);
  return entry ? entry.authority_json : undefined;
}

function item(overrides = {}) {
  const base = {
    stableKey: 'custody-key-1', sessionId: SESSION, turnId: 'turn-1', kind: 'user_prompt',
    text: PROMPT_TEXT, provenance: 'human', provider: 'claude', model: null,
    createdAtMs: 1_000, positionKey: '0001',
    ...overrides,
  };
  if (overrides.provenance === undefined) base.provenance = base.kind === 'user_prompt' ? 'human' : '';
  return base;
}

// The production wire shape: every page crosses the client boundary as JSON.
function transport(page) {
  return JSON.parse(JSON.stringify(page));
}

// A configured-client-style CTM fixture: a snapshot array plus a programmable change feed, both
// returned through `transport()` with this page's own literal-integer custody flag.
function custodyCtm({ items = [], originSchema = 1, epoch = 'epoch-custody' } = {}) {
  const state = { items, originSchema, epoch, feed: null, calls: [] };
  const client = {
    async getConversationItems({ afterKey = '', limit = 200 } = {}) {
      state.calls.push(['items', afterKey, state.originSchema]);
      const sorted = [...state.items].sort((a, b) => (a.stableKey < b.stableKey ? -1 : 1));
      const rest = sorted.filter((entry) => entry.stableKey > afterKey);
      const page = rest.slice(0, limit);
      return transport({
        ok: true, epoch: state.epoch, max_event_id: 0, max_delete_id: 0,
        items: page, next_after_key: page.length ? page[page.length - 1].stableKey : afterKey,
        has_more: rest.length > page.length, origin_schema: state.originSchema,
      });
    },
    async getConversationChanges({ afterEventId = 0 } = {}) {
      state.calls.push(['changes', afterEventId, state.originSchema]);
      if (state.feed) return transport({ ...state.feed, origin_schema: state.originSchema });
      return transport({
        ok: true, epoch: state.epoch, max_event_id: 0, max_delete_id: 0, deletes: [], more_deletes: false,
        events: [], next_event_id: afterEventId, next_delete_id: 0, has_more: false,
        origin_schema: state.originSchema,
      });
    },
    async ackConversationChanges() { return { ok: true }; },
  };
  return { state, client };
}

function registerConversationProjectionCustodyContracts(context) {
  const { test, assert, brain, openBrain } = context;

  async function runToDone(client) {
    let last = null;
    for (let attempt = 0; attempt < 50; attempt += 1) {
      last = await runConversationSubscriberOnce({ brain, client });
      if (readSubscriberState(brain).bootstrap.state === 'done') return last;
    }
    throw new Error('bootstrap did not finish');
  }

  const db = () => brain.getDb();
  const row = (stableKey) => db().prepare(
    `SELECT stable_key,session_id,turn_id,kind,text,provenance,authority_json,content_version
       FROM conversation_projection_v2 WHERE stable_key=?`,
  ).get(stableKey) || null;
  const jsonOf = (stableKey) => row(stableKey).authority_json;
  const extractionMark = (stableKey) => db().prepare(
    'SELECT status,attempts FROM conversation_projection_extraction_v2 WHERE stable_key=?',
  ).get(stableKey) || null;
  const totalChanges = () => Number(db().prepare('SELECT total_changes() AS n').get().n);
  const seedExtractionMark = (stableKey) => db().prepare(
    `INSERT INTO conversation_projection_extraction_v2(stable_key,status,attempts,updated_at_ms)
     VALUES (?,'done',1,1)`,
  ).run(stableKey);
  // The feed page that carries ONE corrected item, driven through the real feed owner operation.
  const feedWith = (target, pageItem, eventId) => {
    target.state.feed = {
      ok: true, epoch: target.state.epoch, max_event_id: eventId, max_delete_id: 0, deletes: [],
      more_deletes: false,
      events: [{
        event_id: eventId, change_kind: 'corrected', stable_key: pageItem.stableKey,
        session_id: pageItem.sessionId, visible: 1, item: pageItem,
      }],
      next_event_id: eventId, next_delete_id: 0, has_more: false,
    };
  };
  const provedEntry = (originId, key, actor = 'owner', source = 'owner_ui') => bindWindow({
    rows: [journalRow({ originId, actor, source, text: PROMPT_TEXT })], key,
  });

  // A real derived note, registered against the exact projection source through the real scoped writer.
  // The note is EXTRACTIVE: its body IS the source's own complete paragraph and its
  // evidence quote IS that whole body — a paraphrased body or a clipped quote is refused by the write
  // door, so the fixture states exactly what the source carries. The summary is a literal subspan.
  function writeCustodyNote(pageItem) {
    const stored = row(pageItem.stableKey);
    return commitAgentMemory({
      action: 'remember',
      note: {
        key: 'custody-projection-rule', type: 'preference', summary: 'the custody projection probe',
        body: stored.text, why: null, how_to_apply: null,
        scope: { kind: 'session', id: pageItem.sessionId },
      },
      evidence: [{
        source_id: `conversation-v2:${pageItem.stableKey}`,
        revision: hashSourceContent(stored.text), role: 'user', quote: stored.text,
      }],
      context: { session_id: pageItem.sessionId },
    });
  }

  // ── the labelled HISTORICAL fixture (not a legitimate new write) ─────────────────────────────────
  //
  // The policy-3 write door no longer derives a note from a source whose retained custody is
  // `unknown` — `commitAgentMemory` refuses exactly that, `source_authority_unproved`, and the test
  // below asserts it. A scenario that STARTS from such a note therefore describes a HISTORICAL row:
  // this fixture seeds it as labelled legacy data (policy 1, no fidelity record) through the store's
  // own record API, and links it with the REAL CTM-projection registrar
  // (memory/projection-artifacts.js#registerProjectionArtifact), which re-checks the exact
  // source/session/turn/kind/revision and the recorded CTM origin. Nothing here writes a protected
  // ledger table by hand, invents a canonical Chat row, or relaxes the write door.
  const HISTORICAL_NOTE_KEY = 'custody-projection-rule';
  const HISTORICAL_NOTE_SUMMARY = 'the custody projection probe';

  function seedHistoricalCustodyNote(stableKey) {
    const stored = row(stableKey);
    const artifactId = brain.insertKnowledge({
      category: 'preference', subject: stored.session_id, predicate: HISTORICAL_NOTE_KEY,
      object: HISTORICAL_NOTE_SUMMARY, confidence: 0.5, extraction_method: 'agent-memory',
      metadata_json: JSON.stringify({
        agent_memory: {
          version: 1, type: 'preference', kind: 'preference', key: HISTORICAL_NOTE_KEY,
          summary: HISTORICAL_NOTE_SUMMARY, body: stored.text, why: null, how_to_apply: null,
          scope: { kind: 'session', id: stored.session_id }, evidence: [], revision: 1,
          policy_version: 1, scope_verified: true,
        },
      }),
    }).id;
    registerProjectionArtifact(db(), {
      artifactId, sourceId: `conversation-v2:${stableKey}`, sessionId: stored.session_id,
      turnId: stored.turn_id, revision: hashSourceContent(stored.text),
    });
    return artifactId;
  }

  // READ-ONLY: the knowledge artifacts the REAL registrar linked to one projection source — the same
  // ledger rows invalidateProjectionArtifacts reads.
  const registeredArtifacts = (stableKey) => db().prepare(
    "SELECT artifact_id FROM conversation_artifact_provenance WHERE artifact_store = 'knowledge'"
    + " AND artifact_type = 'agent-memory-projection' AND source_message_id = ?",
  ).all(`conversation-v2:${stableKey}`).map((entry) => entry.artifact_id);

  // ── criterion 3/4: the trusted page handoff splits custody; admission still rejects everything else ──

  test('projection custody: the CTM item shape with a shared map is dropped by admission alone', () => {
    const entries = provedEntry('o-shape', 'custody-key-1');
    const pageItem = { ...item(), authority: authorityOf(entries, 'custody-key-1') };
    // The hazard this substep exists to close: the real mapper's extra field is not in the closed durable
    // key set, so a page item is refused outright if it is handed to admission unchanged.
    const refused = admitDurableText(pageItem);
    assert.equal(refused.action, 'drop');
    assert.equal(refused.reason, 'unknown_durable_field');
    // The trusted split removes exactly that one field; the item then admits normally.
    const split = splitTrustedProjectionPage([pageItem], { originSchema: 1 });
    assert.equal(split.ok, true);
    assert.equal(Object.prototype.hasOwnProperty.call(split.candidates[0], 'authority'), false);
    assert.equal(admitDurableText(split.candidates[0]).action, 'persist_text');
    // Every OTHER unknown field is deliberately left in place, so it still reaches admission and is refused.
    const withOther = splitTrustedProjectionPage([{ ...pageItem, somethingElse: 1 }], { originSchema: 1 });
    assert.equal(admitDurableText(withOther.candidates[0]).reason, 'unknown_durable_field');
  });

  test('projection custody: a snapshot page carries stored custody to the real owner operation', async () => {
    const entries = provedEntry('o-snap', 'custody-key-1');
    const raw = authorityOf(entries, 'custody-key-1');
    assert.notEqual(raw, undefined, 'the fixture really has custody');
    const { client } = custodyCtm({ items: [{ ...item(), authority: raw }], originSchema: 1 });
    await runToDone(client);

    const stored = row('custody-key-1');
    assert.ok(stored, 'the item was not dropped by admission');
    assert.equal(stored.text, PROMPT_TEXT, 'body text is ingested unchanged');
    assert.equal(stored.provenance, 'human');
    assert.equal(stored.authority_json, raw, 'the raw authority string is stored byte-for-byte');
    assert.equal(JSON.parse(raw).state, 'proved');
    assert.equal(JSON.parse(raw).origin.actor, 'owner');
    assert.equal(JSON.parse(stored.authority_json).binding.ctm_session_id, SESSION);
  });

  test('projection custody: a change-feed page carries custody to the real owner operation too', async () => {
    const plain = custodyCtm({ items: [item()], originSchema: 0 });
    await runToDone(plain.client);
    assert.equal(jsonOf('custody-key-1'), UNKNOWN_AUTHORITY);
    const versionBefore = row('custody-key-1').content_version;

    const entries = provedEntry('o-feed', 'custody-key-1');
    const raw = authorityOf(entries, 'custody-key-1');
    const feed = custodyCtm({ items: [item()], originSchema: 1 });
    await runToDone(feed.client);
    feedWith(feed, { ...item(), authority: raw }, 5);
    const corrected = await runConversationSubscriberOnce({ brain, client: feed.client });
    assert.equal(corrected.applied, 1);
    assert.equal(jsonOf('custody-key-1'), raw, 'an authority-only correction reaches the row');
    assert.equal(row('custody-key-1').content_version, versionBefore,
      'an authority-only correction invents no second content revision');
  });

  test('projection custody: owner, application, peer and unknown documents are each stored exactly', async () => {
    const cases = [
      { actor: 'owner', source: 'owner_ui' },
      { actor: 'application', source: 'fleet_resolver' },
      { actor: 'peer', source: 'session_peer' },
    ];
    for (const [index, entry] of cases.entries()) {
      brain.closeDb(true);
      openBrain();
      const key = `custody-actor-${entry.actor}`;
      const raw = authorityOf(provedEntry(`o-${entry.actor}`, key, entry.actor, entry.source), key);
      const { client } = custodyCtm({
        items: [{ ...item({ stableKey: key, turnId: `turn-${index}` }), authority: raw }], originSchema: 1,
      });
      await runToDone(client);
      const stored = row(key);
      assert.equal(stored.authority_json, raw, `${entry.actor}: the raw document is stored`);
      assert.equal(JSON.parse(stored.authority_json).state, 'proved');
      assert.equal(JSON.parse(stored.authority_json).origin.actor, entry.actor,
        `${entry.actor} is persisted as itself, never laundered`);
      assert.equal(stored.provenance, 'human',
        'the provenance string is persisted alongside it, and never implies owner by itself');
    }

    // An UNKNOWN document with RETAINED custody (no closing assistant turn yet) is stored exactly too, so
    // a later page can complete it — and it mints no origin while it is unknown.
    brain.closeDb(true);
    openBrain();
    const openRows = [journalRow({ originId: 'o-unclosed', actor: 'owner', source: 'owner_ui', text: PROMPT_TEXT })];
    const unknownRaw = authorityOf(bindWindow({ rows: openRows, key: 'custody-unknown', answer: false }), 'custody-unknown');
    assert.equal(JSON.parse(unknownRaw).state, 'unknown');
    const page = custodyCtm({
      items: [{ ...item({ stableKey: 'custody-unknown' }), authority: unknownRaw }], originSchema: 1,
    });
    await runToDone(page.client);
    assert.equal(jsonOf('custody-unknown'), unknownRaw);
    assert.equal(JSON.parse(jsonOf('custody-unknown')).origin, null, 'an unknown document mints no origin');
  });

  // ── criterion 4/5: only a process-local seal inside the trusted operation can write authority ──────

  test('projection custody: generic candidates, copied seals and arbitrary labels can never promote', async () => {
    const raw = authorityOf(provedEntry('o-door', 'custody-key-1'), 'custody-key-1');
    const { client } = custodyCtm({ items: [{ ...item(), authority: raw }], originSchema: 1 });
    await runToDone(client);
    assert.equal(jsonOf('custody-key-1'), raw);
    const before = totalChanges();

    // (a) Generic item JSON carrying an authority field is refused by admission, not written.
    for (const field of ['authority', 'authority_json', 'origin_authority']) {
      assert.throws(() => commitConversationProjectionV2(db(), [item({ [field]: 'ctm' })]),
        /not admissible|unknown_durable_field/, `${field} must never reach a write`);
    }
    // (b) An arbitrary label, a spread copy, a JSON round-trip, a structuredClone, a hand-written object,
    //     a mis-keyed entry, a non-Map and an array are all refused — as a WHOLE map, so no accepted
    //     subset of a caller's own claims ever lands.
    const sealed = splitTrustedProjectionPage([{ ...item(), authority: raw }], { originSchema: 1 }).bindings;
    const misKeyed = splitTrustedProjectionPage(
      [{ ...item({ stableKey: 'other-key' }), authority: raw }], { originSchema: 1 },
    ).bindings.get('other-key');
    const forged = [
      ['arbitrary label', new Map([['custody-key-1', { authority: 'ctm' }]])],
      ['spread copy', new Map([['custody-key-1', { ...sealed.get('custody-key-1') }]])],
      ['JSON round-trip', new Map([['custody-key-1', JSON.parse(JSON.stringify(sealed.get('custody-key-1'))) ]])],
      ['structuredClone', new Map([['custody-key-1', structuredClone(sealed.get('custody-key-1'))]])],
      ['hand-written object', new Map([['custody-key-1', { stable_key: 'custody-key-1', authority_json: raw }]])],
      ['mis-keyed entry', new Map([['custody-key-1', misKeyed]])],
      ['non-Map', { 'custody-key-1': sealed.get('custody-key-1') }],
      ['array', [sealed.get('custody-key-1')]],
    ];
    for (const [label, map] of forged) {
      const result = commitConversationProjectionV2(db(), [item()], { trustedProjectionBindings: map });
      assert.ok(result, `${label}: the call still returns a typed result`);
      assert.equal(jsonOf('custody-key-1'), raw, `${label}: the stored proof must be untouched`);
      assert.equal(totalChanges(), before, `${label}: no write may be invented`);
    }
  });

  test('projection custody: schema 0, missing, malformed and oversized custody downgrade to unknown', async () => {
    const raw = authorityOf(provedEntry('o-down', 'custody-key-1'), 'custody-key-1');
    const downgrades = [
      ['origin_schema 0', item(), 0],
      ['origin_schema "1" (a string is not the literal integer)', { ...item(), authority: raw }, '1'],
      ['missing custody', item(), 1],
      ['malformed custody', { ...item(), authority: '{not json' }, 1],
      ['truncated custody', { ...item(), authority: raw.slice(0, raw.length - 4) }, 1],
      ['oversized custody', { ...item(), authority: `{"v":1,"pad":"${'x'.repeat(20000)}"}` }, 1],
    ];
    for (const [label, pageItem, originSchema] of downgrades) {
      brain.closeDb(true);
      openBrain();
      const seed = custodyCtm({ items: [{ ...item(), authority: raw }], originSchema: 1 });
      await runToDone(seed.client);
      assert.equal(jsonOf('custody-key-1'), raw, `${label}: precondition — the source starts proved`);
      const text = row('custody-key-1').text;
      const version = row('custody-key-1').content_version;

      const target = custodyCtm({ items: [pageItem], originSchema });
      await runToDone(target.client);
      feedWith(target, pageItem, 3);
      await runConversationSubscriberOnce({ brain, client: target.client });
      assert.equal(jsonOf('custody-key-1'), UNKNOWN_AUTHORITY,
        `${label}: a declared-unknown page CLEARS a stale proof for the same text`);
      assert.equal(row('custody-key-1').text, text, `${label}: the text is untouched`);
      assert.equal(row('custody-key-1').content_version, version, `${label}: still no second content revision`);
    }
  });

  test('projection custody: a foreign root, key, revision, window or provider binding is refused', async () => {
    const raw = authorityOf(provedEntry('o-foreign', 'custody-key-1'), 'custody-key-1');
    const tampered = (mutate) => {
      const parsed = JSON.parse(raw);
      mutate(parsed);
      return JSON.stringify(parsed);
    };
    const cases = [
      ['another root session', item({ sessionId: 'some-other-session' }), raw, 'custody-key-1'],
      ['another stable key', item({ stableKey: 'another-key' }), raw, 'another-key'],
      ['another text revision', item({ text: 'a completely different body' }), raw, 'custody-key-1'],
      ['a tampered source revision', item(), tampered((doc) => { doc.binding.source_revision = 'd'.repeat(64); }), 'custody-key-1'],
      ['a tampered provider lifetime', item(), tampered((doc) => { doc.binding.provider_session_id = 'provider-elsewhere'; }), 'custody-key-1'],
      ['a tampered window end', item(), tampered((doc) => { doc.binding.window_end = 999999; }), 'custody-key-1'],
      ['a tampered binding revision', item(), tampered((doc) => { doc.binding_revision = 'e'.repeat(64); }), 'custody-key-1'],
    ];
    for (const [label, pageItem, authority, storedKey] of cases) {
      brain.closeDb(true);
      openBrain();
      const { client } = custodyCtm({ items: [{ ...pageItem, authority }], originSchema: 1 });
      await runToDone(client);
      assert.ok(row(storedKey), `${label}: the row itself is still ingested`);
      assert.equal(jsonOf(storedKey), UNKNOWN_AUTHORITY,
        `${label}: a binding that does not describe this precise row is stored as unknown`);
    }
  });

  test('projection custody: a page overflow refuses the whole map and never mints a first-500 subset', () => {
    const many = Array.from({ length: MAX_PROJECTION_BINDINGS + 1 }, (_, index) => item({
      stableKey: `overflow-${index}`, turnId: `turn-${index}`, positionKey: String(index).padStart(6, '0'),
    }));
    const split = splitTrustedProjectionPage(many, { originSchema: 1 });
    assert.equal(split.ok, false);
    assert.equal(split.reason, 'page_overflow');
    assert.equal(split.bindings, null, 'no partial map is ever returned');
    assert.equal(split.candidates.length, many.length, 'the page bodies still reach admission');
    assert.equal(splitTrustedProjectionPage(many.slice(0, MAX_PROJECTION_BINDINGS), { originSchema: 1 }).ok, true,
      'exactly the bound is still accepted');
  });

  // ── criterion 6: an effective custody change invalidates and requeues; a replay does nothing ──────

  test('projection custody: a late unknown -> owner completion invalidates the note and requeues extraction', async () => {
    // Start from a page that declares custody but has no closing assistant turn: an unknown WITH retained
    // custody. The row is extracted in that state, so it carries a done mark and a derived note.
    const rows = [journalRow({ originId: 'o-late', actor: 'owner', source: 'owner_ui', text: PROMPT_TEXT })];
    const unknownRaw = authorityOf(bindWindow({ rows, key: 'custody-key-1', answer: false }), 'custody-key-1');
    const first = custodyCtm({ items: [{ ...item(), authority: unknownRaw }], originSchema: 1 });
    await runToDone(first.client);
    assert.equal(JSON.parse(jsonOf('custody-key-1')).state, 'unknown');

    // The CURRENT boundary, tested rather than relaxed: a NEW note may not be derived from an
    // unknown-custody source, so this scenario cannot be built by the write door any more.
    const refused = writeCustodyNote(item());
    assert.equal(refused.ok, false, 'the policy-3 write door refuses a note over an unknown-custody source');
    assert.equal(refused.reason, 'source_authority_unproved');

    // ...so the note this scenario starts from is the HISTORICAL row such a source really carried: it is
    // seeded as labelled legacy data (policy 1) and linked through the REAL registrar — see
    // seedHistoricalCustodyNote. Verify it exists, and is registered against its exact source, BEFORE
    // the completion page arrives.
    seedExtractionMark('custody-key-1');
    const noteId = seedHistoricalCustodyNote('custody-key-1');
    assert.ok(brain.getKnowledge(noteId), 'the historical derived note exists before the completion');
    assert.deepEqual(registeredArtifacts('custody-key-1'), [noteId],
      'and the real registrar linked it to its exact CTM projection');
    const text = row('custody-key-1').text;
    const version = row('custody-key-1').content_version;

    // The next page closes the window: the SAME text, now proved owner.
    const provedRaw = authorityOf(bindWindow({ rows, key: 'custody-key-1' }), 'custody-key-1');
    assert.notEqual(provedRaw, unknownRaw);
    const next = custodyCtm({ items: [{ ...item(), authority: provedRaw }], originSchema: 1 });
    await runToDone(next.client);
    feedWith(next, { ...item(), authority: provedRaw }, 4);
    await runConversationSubscriberOnce({ brain, client: next.client });

    assert.equal(jsonOf('custody-key-1'), provedRaw, 'the completion is stored');
    assert.equal(JSON.parse(jsonOf('custody-key-1')).state, 'proved');
    assert.equal(row('custody-key-1').text, text, 'the completion changes no text');
    assert.equal(row('custody-key-1').content_version, version, 'and no content revision');
    assert.equal(brain.getKnowledge(noteId), null, 'the historical note captured under the unknown proof is invalidated');
    assert.deepEqual(registeredArtifacts('custody-key-1'), [], 'and its provenance rows went with it');
    assert.equal(extractionMark('custody-key-1'), null, 'the done mark is removed so the existing tick re-extracts');
    assert.ok(listUnextractedProjection(db(), { sinceMs: 0, limit: 10 })
      .some((entry) => entry.stable_key === 'custody-key-1'),
    'the exact source is eligible again on the next existing think tick');
    const listed = listUnextractedProjection(db(), { sinceMs: 0, limit: 10 })
      .find((entry) => entry.stable_key === 'custody-key-1');
    assert.equal(listed.provenance, 'human', 'the reader sees the actual stored provenance');
    assert.equal(listed.authority_json, provedRaw, 'and the actual bounded stored custody');

    // A TRUE replay of the identical completion is a zero-write no-op: no re-invalidation, no mark churn.
    const before = totalChanges();
    const replay = commitConversationProjectionV2(db(), [item()], {
      trustedProjectionBindings: splitTrustedProjectionPage(
        [{ ...item(), authority: provedRaw }], { originSchema: 1 },
      ).bindings,
    });
    assert.equal(replay.result, 'noop');
    assert.equal(totalChanges(), before, 'an identical replay emits zero SQL writes');
    assert.equal(extractionMark('custody-key-1'), null, 'and does not recreate a mark');
  });

  test('projection custody: a reclassification invalidates the note and clears the proof for that exact source', async () => {
    const raw = authorityOf(provedEntry('o-reclass', 'custody-key-1'), 'custody-key-1');
    const first = custodyCtm({ items: [{ ...item(), authority: raw }], originSchema: 1 });
    await runToDone(first.client);
    const note = writeCustodyNote(item());
    seedExtractionMark('custody-key-1');

    // The same source is reclassified as assistant output: an owner proof cannot live on that row contract.
    const assistant = { ...item({ kind: 'assistant_final', provenance: '', text: PROMPT_TEXT }), authority: raw };
    const next = custodyCtm({ items: [assistant], originSchema: 1 });
    await runToDone(next.client);
    feedWith(next, assistant, 6);
    await runConversationSubscriberOnce({ brain, client: next.client });
    assert.equal(row('custody-key-1').kind, 'assistant_final');
    assert.equal(jsonOf('custody-key-1'), UNKNOWN_AUTHORITY, 'the owner proof cannot survive the reclassification');
    assert.equal(brain.getKnowledge(note.id), null, 'the note that quoted it goes with it');
    assert.equal(extractionMark('custody-key-1'), null, 'the reclassified source is queued for its own turn');
  });

  test('projection custody: unchanged content with no supplied map keeps the proof; a correction drops it', async () => {
    const raw = authorityOf(provedEntry('o-keep', 'custody-key-1'), 'custody-key-1');
    const { client } = custodyCtm({ items: [{ ...item(), authority: raw }], originSchema: 1 });
    await runToDone(client);
    // A generic caller that supplies no bindings at all, with byte-identical content.
    const result = commitConversationProjectionV2(db(), [item()], { nowMs: 5_000 });
    assert.equal(result.result, 'noop');
    assert.equal(jsonOf('custody-key-1'), raw, 'unchanged content with no supplied authority keeps the proof');
    // The same caller correcting the TEXT drops it, exactly as before this substep.
    commitConversationProjectionV2(db(), [item({ text: 'a corrected body' })], { nowMs: 6_000 });
    assert.equal(jsonOf('custody-key-1'), UNKNOWN_AUTHORITY, 'a corrected text never re-uses an old proof');
    // And the fast path is not a hole either: the SAME call with matched bindings stays a zero-write noop.
    const before = totalChanges();
    const again = commitConversationProjectionV2(db(), [item({ text: 'a corrected body' })], { nowMs: 7_000 });
    assert.equal(again.result, 'noop');
    assert.equal(totalChanges(), before);
  });

  // ── criterion 6: origin 'memda' rows stay protected ───────────────────────────────────────────────

  test("projection custody: a malicious same-key CTM page never touches an origin='memda' row", async () => {
    const raw = authorityOf(provedEntry('o-protect', 'custody-key-1'), 'custody-key-1');
    commitConversationProjectionV2(db(), [item({ text: 'memda owned text' })]);
    db().prepare("INSERT INTO conversation_projection_origins_v2(stable_key, origin) VALUES ('custody-key-1','memda')").run();

    const { client } = custodyCtm({
      items: [{ ...item({ text: 'ctm replacement text' }), authority: raw }], originSchema: 1,
    });
    await runToDone(client);
    assert.equal(row('custody-key-1').text, 'memda owned text', 'the memda row is never written over');
    assert.equal(row('custody-key-1').authority_json, UNKNOWN_AUTHORITY, 'and it gains no CTM custody');
    assert.equal(db().prepare('SELECT origin FROM conversation_projection_origins_v2 WHERE stable_key=?')
      .get('custody-key-1').origin, 'memda');
  });

  // ── criterion 6: one failure rolls the whole page back ────────────────────────────────────────────

  test('projection custody: a failed custody write rolls page rows, state, artifacts and the mark back together', async () => {
    const provedRaw = authorityOf(provedEntry('o-rollback', 'custody-key-1'), 'custody-key-1');
    const failing = custodyCtm({ items: [{ ...item(), authority: provedRaw }], originSchema: 1 });
    await runToDone(failing.client);
    const note = writeCustodyNote(item());
    seedExtractionMark('custody-key-1');
    const stateBefore = brain.getKv(STATE_KEY);

    // The next page DOWNGRADES custody: the write is a real UPDATE, and the injected trigger aborts it.
    db().exec(`
      CREATE TRIGGER custody_projection_fail BEFORE UPDATE ON conversation_projection_v2
      BEGIN SELECT RAISE(ABORT, 'injected projection custody failure'); END;
    `);
    const page = custodyCtm({ items: [item()], originSchema: 1 });
    await runToDone(page.client);
    feedWith(page, item(), 9);
    await assert.rejects(() => runConversationSubscriberOnce({ brain, client: page.client }),
      /injected projection custody failure/);
    db().exec('DROP TRIGGER custody_projection_fail');

    assert.equal(jsonOf('custody-key-1'), provedRaw, 'the custody write rolled back with the page');
    assert.equal(brain.getKv(STATE_KEY), stateBefore, 'the subscriber state rolled back too');
    assert.notEqual(extractionMark('custody-key-1'), null, 'the extraction mark is back');
    assert.notEqual(brain.getKnowledge(note.id), null, 'and so is the note the page had invalidated');
  });
}

module.exports = { registerConversationProjectionCustodyContracts };
