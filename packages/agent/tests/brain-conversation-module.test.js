'use strict';

// Direct unit test for packages/agent/brain/conversation.js.
//
// The canonical conversation ledger is where prompt identity lives: if a
// materialization is admitted with a duplicated source identity, a forward parent,
// or an under-counted manifest, the transcript silently forks. The validator and
// the event control-column projection are pure, so they are tested here directly
// against createConversationModule() with fakes — no SQLite, no brain.js.

const { describe, it } = require('node:test');
const assert = require('node:assert');
const createConversationModule = require('../brain/conversation.js');

function makeModule({ db = null } = {}) {
  return createConversationModule({
    getDb: () => {
      if (!db) throw new Error('getDb must not be reached');
      return db;
    },
    _jsonString: (value) => JSON.stringify(value),
    _jsonValue: (raw, fallback) => {
      if (raw == null) return fallback;
      try { const v = JSON.parse(raw); return v == null ? fallback : v; } catch { return fallback; }
    },
    listBackups: () => [],
    runImmediateTransaction: (d, fn) => fn(),
  });
}

const mod = makeModule();

// A well-formed materialization input, so each negative test can perturb exactly
// one field and attribute the resulting error code to that perturbation.
function validInput(overrides = {}) {
  const turn = {
    source_message_id: 'msg-1',
    source_ordinal: 0,
    prompt: 'hello',
    source_aliases: [{ source_message_id: 'msg-1', payload_hash: 'h1', source_ordinal: 0 }],
    attempts: [],
  };
  return {
    schema_version: 1,
    session_id: 'sess-1',
    title: 'T',
    source: { kind: 'ctm', identity_digest: 'digest', prompt_count: 1, row_count: 1 },
    turns: [turn],
    ...overrides,
  };
}

describe('brain/conversation.js factory contract', () => {
  it('returns the documented ledger surface', () => {
    for (const name of [
      'createConversationSession', 'appendConversationTurn', 'appendRunAttempt',
      'materializeConversationTranscript', 'getConversationMaterialization',
      'forkConversationSession', 'revertConversationSession', 'discardConversationSession',
      'registerPromptArtifactProvenance', 'purgePromptFamily', 'fencePromptFamily',
      'resolveConversationItemBySourceMessage', 'getContextSnapshot',
    ]) {
      assert.strictEqual(typeof mod[name], 'function', `${name} should be an exported function`);
    }
  });

  it('exports the three frozen event-column maps', () => {
    for (const key of [
      'CONVERSATION_EVENT_INTEGER_COLUMNS',
      'CONVERSATION_EVENT_TEXT_COLUMNS',
      'CONVERSATION_EVENT_STORAGE_COLUMNS',
    ]) {
      assert.ok(Object.isFrozen(mod[key]), `${key} must be frozen`);
    }
    assert.deepStrictEqual(
      mod.CONVERSATION_EVENT_STORAGE_COLUMNS.slice(-4),
      ['affected_turn_ids_json', 'source_message_ids_json', 'replicas_json', 'permanent'],
    );
  });

  it('fails at construction time when the deps object is missing entirely', () => {
    assert.throws(() => createConversationModule(), TypeError);
  });
});

describe('brain/conversation.js event control-column projection', () => {
  it('nulls every storage column when the payload is empty', () => {
    const columns = mod._conversationEventControlColumns({});
    assert.deepStrictEqual(Object.keys(columns).sort(),
      [...mod.CONVERSATION_EVENT_STORAGE_COLUMNS].sort());
    for (const column of mod.CONVERSATION_EVENT_STORAGE_COLUMNS) {
      if (column.endsWith('_json')) assert.strictEqual(columns[column], '[]', column);
      else assert.strictEqual(columns[column], null, column);
    }
  });

  it('maps payload keys onto their renamed storage columns', () => {
    const columns = mod._conversationEventControlColumns({
      turn_seq: 7, turn_id: 't1', status: 'ok', generation: 3,
    });
    assert.strictEqual(columns.turn_seq_ref, 7);
    assert.strictEqual(columns.turn_id_ref, 't1');
    assert.strictEqual(columns.event_status, 'ok');
    assert.strictEqual(columns.generation, 3);
  });

  it('drops keys that are not in the control allowlist', () => {
    const columns = mod._conversationEventControlColumns({ reason: 'edit', prompt: 'SECRET' });
    assert.strictEqual(columns.reason, 'edit');
    assert.ok(!Object.prototype.hasOwnProperty.call(columns, 'prompt'));
    assert.ok(!JSON.stringify(columns).includes('SECRET'),
      'free-text payload must never reach the event row');
  });

  it('truncates integers and rejects non-finite numerics', () => {
    assert.strictEqual(mod._conversationEventControlColumns({ generation: 3.9 }).generation, 3);
    assert.strictEqual(mod._conversationEventControlColumns({ generation: 'abc' }).generation, null);
    assert.strictEqual(mod._conversationEventControlColumns({ generation: null }).generation, null);
  });

  it('caps text columns at 240 chars', () => {
    const long = 'x'.repeat(500);
    assert.strictEqual(mod._conversationEventControlColumns({ reason: long }).reason.length, 240);
  });

  it('normalizes permanent to 0/1 and keeps null distinguishable from false', () => {
    assert.strictEqual(mod._conversationEventControlColumns({ permanent: true }).permanent, 1);
    assert.strictEqual(mod._conversationEventControlColumns({ permanent: false }).permanent, 0);
    assert.strictEqual(mod._conversationEventControlColumns({}).permanent, null);
  });

  it('caps id arrays at 500 entries and drops blanks', () => {
    const ids = mod._conversationEventIdArray([...Array(600).keys()].map(String).concat(['', null]));
    assert.strictEqual(ids.length, 500);
    const withBlanks = mod._conversationEventIdArray(['a', '', null, 'b']);
    assert.deepStrictEqual(withBlanks, ['a', 'b']);
    assert.deepStrictEqual(mod._conversationEventIdArray('not-an-array'), []);
  });

  it('keeps only replicas that name a session', () => {
    assert.deepStrictEqual(
      mod._conversationEventReplicas([
        { session_id: 's1', source_message_ids: ['m1', ''] },
        { source_message_ids: ['m2'] },
      ]),
      [{ session_id: 's1', source_message_ids: ['m1'] }],
    );
  });

  it('round-trips a payload through columns and back', () => {
    const payload = {
      generation: 2, reason: 'revert', turn_seq: 4, turn_id: 't9',
      affected_turn_ids: ['t1', 't2'], permanent: true,
      replicas: [{ session_id: 's2' }],
    };
    const back = mod._conversationEventPayloadFromRow(mod._conversationEventControlColumns(payload));
    assert.deepStrictEqual(back, {
      ...payload,
      replicas: [{ session_id: 's2', source_message_ids: [] }],
    });
  });

  it('CHARACTERIZES A BUG: replica source_message_ids never survive the control payload', () => {
    // _conversationEventControlPayload's depth cap is 3. A replica's id list sits at
    // depth 3 (payload -> replicas[] -> replica -> source_message_ids), so its string
    // items are evaluated at depth 4 and every one is dropped as `undefined` BEFORE
    // _conversationEventReplicas — which handles them correctly on its own — ever
    // sees them. Result: replicas_json always stores empty id lists.
    // Asserted as-is (not fixed here): changing the projection is a production
    // change and belongs to whoever owns the replica readers.
    const replicas = [{ session_id: 's2', source_message_ids: ['m1', 'm2'] }];
    assert.deepStrictEqual(
      mod._conversationEventReplicas(replicas),
      [{ session_id: 's2', source_message_ids: ['m1', 'm2'] }],
      'the normalizer alone preserves the ids',
    );
    assert.strictEqual(
      mod._conversationEventControlColumns({ replicas }).replicas_json,
      '[{"session_id":"s2","source_message_ids":[]}]',
      'but the depth cap has already emptied them by the time it runs',
    );
  });

  it('omits empty arrays and blank text from the reconstructed payload', () => {
    const back = mod._conversationEventPayloadFromRow(mod._conversationEventControlColumns({}));
    assert.deepStrictEqual(back, {});
    assert.deepStrictEqual(
      mod._conversationEventPayloadFromRow({ reason: '', event_status: 'ok' }), { status: 'ok' });
  });

  it('_hydrateConversationEvent attaches payload without dropping the row columns', () => {
    const row = { id: 'e1', session_id: 's1', reason: 'edit' };
    const hydrated = mod._hydrateConversationEvent(row);
    assert.strictEqual(hydrated.id, 'e1');
    assert.deepStrictEqual(hydrated.payload, { reason: 'edit' });
    assert.strictEqual(mod._hydrateConversationEvent(null), null);
  });
});

describe('brain/conversation.js _conversationSourcePayloadHash', () => {
  const h = mod._conversationSourcePayloadHash;

  it('is a stable 64-char sha256 hex digest', () => {
    const digest = h('user', 'hello', 'parent-1');
    assert.match(digest, /^[0-9a-f]{64}$/);
    assert.strictEqual(digest, h('user', 'hello', 'parent-1'));
  });

  it('changes when role, text, or parent changes', () => {
    const base = h('user', 'hello', 'p');
    assert.notStrictEqual(base, h('assistant', 'hello', 'p'));
    assert.notStrictEqual(base, h('user', 'hello!', 'p'));
    assert.notStrictEqual(base, h('user', 'hello', 'q'));
  });

  it('coerces null/undefined to the same empty-field digest', () => {
    assert.strictEqual(h(null, null, null), h('', '', ''));
    assert.strictEqual(h(undefined, undefined, undefined), h('', '', ''));
  });
});

describe('brain/conversation.js materialization validation', () => {
  function codeFor(input) {
    try {
      mod._validatedConversationMaterialization(input);
      return null;
    } catch (error) {
      return error.code;
    }
  }

  it('accepts a well-formed input and normalizes it', () => {
    const out = mod._validatedConversationMaterialization(validInput());
    assert.strictEqual(out.sessionId, 'sess-1');
    assert.strictEqual(out.title, 'T');
    assert.strictEqual(out.turns.length, 1);
    assert.strictEqual(out.turns[0].prompt, 'hello');
    assert.deepStrictEqual(out.turns[0].attachments, []);
    assert.strictEqual(out.turns[0].parent_source_message_id, null);
  });

  it('rejects any schema_version other than 1', () => {
    assert.strictEqual(codeFor(validInput({ schema_version: 2 })), 'canonical_schema_unsupported');
    assert.strictEqual(codeFor(validInput({ schema_version: undefined })), 'canonical_schema_unsupported');
    assert.strictEqual(codeFor(null), 'canonical_schema_unsupported');
  });

  it('requires a session_id', () => {
    assert.strictEqual(codeFor(validInput({ session_id: '   ' })), 'canonical_session_id_required');
  });

  it('requires a complete CTM source manifest', () => {
    assert.strictEqual(
      codeFor(validInput({ source: { kind: 'other', identity_digest: 'd', prompt_count: 1, row_count: 1 } })),
      'canonical_source_invalid');
    assert.strictEqual(
      codeFor(validInput({ source: { kind: 'ctm', identity_digest: '  ', prompt_count: 1, row_count: 1 } })),
      'canonical_source_invalid');
  });

  it('rejects a prompt_count that disagrees with the turn list', () => {
    assert.strictEqual(
      codeFor(validInput({ source: { kind: 'ctm', identity_digest: 'd', prompt_count: 2, row_count: 2 } })),
      'canonical_source_incomplete');
  });

  it('rejects a row_count that omits mutable transcript items', () => {
    // one turn + one attempt = 2 primary items; row_count 1 under-counts.
    const input = validInput();
    input.turns[0].attempts = [{
      source_message_id: 'msg-1a', source_ordinal: 1,
      source_aliases: [{ source_message_id: 'msg-1a', payload_hash: 'h2', source_ordinal: 1 }],
    }];
    assert.strictEqual(codeFor(input), 'canonical_source_incomplete');
    input.source.row_count = 2;
    assert.strictEqual(codeFor(input), null);
  });

  it('rejects duplicate turn source identities', () => {
    const input = validInput();
    input.turns.push({ ...input.turns[0], source_ordinal: 1 });
    input.source.prompt_count = 2;
    input.source.row_count = 2;
    assert.strictEqual(codeFor(input), 'canonical_source_identity_conflict');
  });

  it('rejects a turn whose alias list omits its own primary identity', () => {
    const input = validInput();
    input.turns[0].source_aliases = [
      { source_message_id: 'someone-else', payload_hash: 'h', source_ordinal: 0 },
    ];
    assert.strictEqual(codeFor(input), 'canonical_source_incomplete');
  });

  it('rejects an alias with a missing payload_hash or a negative ordinal', () => {
    const noHash = validInput();
    noHash.turns[0].source_aliases = [{ source_message_id: 'msg-1', source_ordinal: 0 }];
    assert.strictEqual(codeFor(noHash), 'canonical_source_invalid');

    const negative = validInput();
    negative.turns[0].source_aliases = [
      { source_message_id: 'msg-1', payload_hash: 'h', source_ordinal: -1 },
    ];
    assert.strictEqual(codeFor(negative), 'canonical_source_invalid');
  });

  it('rejects one source identity claimed by two different items', () => {
    const input = validInput();
    input.turns[0].attempts = [{
      source_message_id: 'msg-1a', source_ordinal: 1,
      source_aliases: [
        { source_message_id: 'msg-1a', payload_hash: 'h2', source_ordinal: 1 },
        { source_message_id: 'msg-1', payload_hash: 'h1', source_ordinal: 0 },
      ],
    }];
    input.source.row_count = 2;
    assert.strictEqual(codeFor(input), 'canonical_source_identity_conflict');
  });

  it('rejects an incomplete turn (missing prompt or ordinal)', () => {
    const noPrompt = validInput();
    delete noPrompt.turns[0].prompt;
    assert.strictEqual(codeFor(noPrompt), 'canonical_source_invalid');

    const noOrdinal = validInput();
    noOrdinal.turns[0].source_ordinal = 'first';
    assert.strictEqual(codeFor(noOrdinal), 'canonical_source_invalid');
  });

  it('rejects an incomplete attempt', () => {
    const input = validInput();
    input.turns[0].attempts = [{ source_ordinal: 1 }];
    input.source.row_count = 2;
    assert.strictEqual(codeFor(input), 'canonical_source_invalid');
  });

  it('rejects a forward or dangling parent reference', () => {
    const input = validInput();
    input.turns[0].parent_source_message_id = 'msg-later';
    assert.strictEqual(codeFor(input), 'canonical_source_topology_invalid');
  });

  it('accepts a backward parent reference and sorts turns by source_ordinal', () => {
    const input = validInput();
    input.turns = [
      {
        source_message_id: 'msg-2', source_ordinal: 1, prompt: 'second',
        parent_source_message_id: 'msg-1',
        source_aliases: [{ source_message_id: 'msg-2', payload_hash: 'h2', source_ordinal: 1 }],
      },
      input.turns[0],
    ];
    input.source.prompt_count = 2;
    input.source.row_count = 2;
    const out = mod._validatedConversationMaterialization(input);
    assert.deepStrictEqual(out.turns.map((t) => t.source_message_id), ['msg-1', 'msg-2']);
    assert.strictEqual(out.turns[1].parent_source_message_id, 'msg-1');
  });

  it('tags each error with a code and leaves the caller a real Error', () => {
    const error = mod._conversationMaterializationError('some_code', 'boom', { a: 1 });
    assert.ok(error instanceof Error);
    assert.strictEqual(error.code, 'some_code');
    assert.deepStrictEqual(error.details, { a: 1 });
    assert.strictEqual(
      Object.prototype.hasOwnProperty.call(
        mod._conversationMaterializationError('c', 'm'), 'details'), false);
  });
});

describe('brain/conversation.js _appendConversationEvent', () => {
  function fakeDb({ purgeFenced = 0, existing = undefined } = {}) {
    const prepared = [];
    const runs = [];
    return {
      prepared,
      runs,
      prepare(sql) {
        prepared.push(sql);
        if (sql.includes('SELECT purge_fenced')) return { get: () => ({ purge_fenced: purgeFenced }) };
        if (sql.includes('AND source_key = ?')) return { get: () => existing };
        // The SQL is `COALESCE(MAX(session_seq), 0) + 1 AS seq` — SQLite does the
        // increment, so the fake returns the ALREADY-NEXT value.
        if (sql.includes('MAX(session_seq)')) return { get: () => ({ seq: 6 }) };
        return { run: (row) => runs.push(row) };
      },
    };
  }

  it('refuses to append while the session is fenced for prompt purge', () => {
    const d = fakeDb({ purgeFenced: 1 });
    assert.throws(
      () => mod._appendConversationEvent(d, { session_id: 's1', event_type: 'turn_appended' }),
      (error) => error.code === 'conversation_purge_fenced',
    );
    assert.strictEqual(d.runs.length, 0, 'a fenced session must not get a new event row');
  });

  it('returns the existing event for a repeated source_key instead of inserting a twin', () => {
    const existing = { id: 'e-old', session_id: 's1', reason: 'edit' };
    const d = fakeDb({ existing });
    const out = mod._appendConversationEvent(d, {
      session_id: 's1', event_type: 'turn_appended', source_key: 'k1',
    });
    assert.strictEqual(out.id, 'e-old');
    assert.deepStrictEqual(out.payload, { reason: 'edit' });
    assert.strictEqual(d.runs.length, 0, 'idempotent replay must not INSERT');
  });

  it('assigns the next session_seq and stores only control columns', () => {
    const d = fakeDb();
    const out = mod._appendConversationEvent(d, {
      session_id: 's1', event_type: 'turn_appended', entity_type: 'turn', entity_id: 't1',
      payload: { turn_seq: 2, reason: 'append', prompt: 'SECRET' },
    });
    assert.strictEqual(d.runs.length, 1);
    const row = d.runs[0];
    assert.strictEqual(row.session_seq, 6, 'the event takes the seq the probe handed back');
    assert.strictEqual(row.turn_seq_ref, 2);
    assert.strictEqual(row.reason, 'append');
    assert.ok(!Object.prototype.hasOwnProperty.call(row, 'prompt'));
    assert.match(row.id, /^[0-9a-f-]{36}$/);
    assert.deepStrictEqual(out.payload, { turn_seq: 2, reason: 'append' });
  });

  it('does not run the source_key dedup probe when no source_key is given', () => {
    const d = fakeDb();
    mod._appendConversationEvent(d, { session_id: 's1', event_type: 'x' });
    assert.ok(!d.prepared.some((sql) => sql.includes('AND source_key = ?')));
  });
});

describe('brain/conversation.js read guards', () => {
  it('getConversationMaterialization returns null for a blank session id without a query', () => {
    const m = makeModule();
    assert.strictEqual(m.getConversationMaterialization(''), null);
  });

  it('resolveConversationItemBySourceMessage returns null when either id is blank', () => {
    const m = makeModule();
    assert.strictEqual(m.resolveConversationItemBySourceMessage('', 'msg'), null);
    assert.strictEqual(m.resolveConversationItemBySourceMessage('sess', ''), null);
  });

  it('getContextSnapshot never leaks stored messages_json to the caller', () => {
    const db = {
      prepare: () => ({ get: () => ({ id: 'snap-1', messages_json: '["SECRET"]', token_count: 9 }) }),
    };
    const snapshot = makeModule({ db }).getContextSnapshot('snap-1');
    assert.deepStrictEqual(snapshot.messages, []);
    assert.strictEqual(snapshot.provider_request_ref, null);
    assert.strictEqual(snapshot.token_count, 9);
  });

  it('getContextSnapshot returns null when the row is gone', () => {
    const db = { prepare: () => ({ get: () => undefined }) };
    assert.strictEqual(makeModule({ db }).getContextSnapshot('nope'), null);
  });
});
