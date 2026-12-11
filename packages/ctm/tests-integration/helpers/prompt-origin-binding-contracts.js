'use strict';

/*
 * The behavioural contracts of the SHARED pure source
 * binder (`packages/shared/agent-memory-source-binding.js`), registered into the existing storage integration
 * file instead of a new `.test.js`.
 *
 * The helper owns the CASES; the host file owns the runner wiring (`test`, `assert`, its in-memory
 * prompt-origin DB factory and its real journal row factory) and calls
 * `registerPromptOriginBindingContracts({...})` once. Positions come from the REAL bounded line reader
 * (`lib/conversation-import/bounded-line-reader.js`) over a real temporary file, so the half-open byte
 * ranges the ingestor will actually see are the ones under test — never a hand-written convention.
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { sourceTextSha256 } = require('@memda/shared/agent-memory-source');
const { computeAuthorityRevision } = require('@memda/shared/agent-memory-origin-authority');
const sharedBinding = require('@memda/shared/agent-memory-source-binding');
const ctmBinding = require('../../lib/prompt-origin-binding');
const { readCompleteLines } = require('../../lib/conversation-import/bounded-line-reader');

const {
  encodeSourceFence, parseSourceFence, bindPromptOrigins,
  validateStoredSourceAuthority, readBoundSourceAuthority, AUTHORITY_MAX_CHARS,
} = sharedBinding;

const PROMPT_TEXT = 'first line\nsecond — 日本語 line\n\tthird';
const ANSWER_TEXT = 'answer\nmulti-line — 日本語';
const SOURCE_FINGERPRINT = 'c'.repeat(64);
const SOURCE_ID = 'src-1';

// The REAL source positions of two adjacent lines, read through the production reader. A bounded line
// reader emits half-open byte ranges: line N's byteEnd IS line N+1's byteStart.
function readAdjacentLines() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wp1-binding-'));
  const file = path.join(dir, 'rollout.jsonl');
  try {
    fs.writeFileSync(file, `${JSON.stringify({ role: 'user', text: PROMPT_TEXT })}\n`
      + `${JSON.stringify({ role: 'assistant', text: ANSWER_TEXT })}\n`);
    const read = readCompleteLines(file, { maxBytes: 1 << 20 });
    if (read.lines.length !== 2) throw new Error(`expected two complete lines, saw ${read.lines.length}`);
    return { user: read.lines[0], answer: read.lines[1], nextOffset: read.nextOffset };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function fenceAt(position, overrides = {}) {
  return {
    v: 1, unit: 'byte', source_id: SOURCE_ID, source_fingerprint: SOURCE_FINGERPRINT, position, ...overrides,
  };
}

function registerPromptOriginBindingContracts(context) {
  const { test, assert, promptOriginDb, originRow, recordPromptOrigin } = context;
  const source = readAdjacentLines();
  const BASE = source.user.byteStart;
  const PROMPT_FENCE = fenceAt(BASE);
  // The reader's own trusted custody: the pinned CLOSURE end, not the poll cursor.
  const PINNED_CUSTODY = {
    ctm_session_id: 's1', provider_session_id: 'p1', source_id: SOURCE_ID,
    source_fingerprint: SOURCE_FINGERPRINT, position_unit: 'byte', window_end: source.answer.byteEnd,
  };

  function promptItem(overrides = {}) {
    return {
      stable_key: 'sk-1', kind: 'user_prompt', text: PROMPT_TEXT,
      source_position_start: source.user.byteStart, source_position_end: source.user.byteEnd, ...overrides,
    };
  }

  function answerItem(overrides = {}) {
    return {
      stable_key: 'sk-2', kind: 'assistant_final', text: ANSWER_TEXT,
      source_position_start: source.answer.byteStart, source_position_end: source.answer.byteEnd, ...overrides,
    };
  }

  // A journal row exactly as the store writes it, carrying a real canonical source fence.
  function fenceRow(overrides = {}) {
    return originRow({
      ctm_session_id: 's1', provider_session_id: 'p1', actor: 'owner', source: 'owner_ui',
      text_sha256: sourceTextSha256(PROMPT_TEXT), source_cursor: encodeSourceFence(PROMPT_FENCE), ...overrides,
    });
  }

  function bindInput(overrides = {}) {
    return {
      ctm_session_id: 's1', provider_session_id: 'p1', source_id: SOURCE_ID,
      source_fingerprint: SOURCE_FINGERPRINT, position_unit: 'byte',
      window_start: 0, window_end: source.nextOffset, window_complete: true,
      items: [promptItem(), answerItem()], origins: [fenceRow()], ...overrides,
    };
  }

  function authorityFor(input, key = 'sk-1') {
    const result = bindPromptOrigins(input);
    assert.equal(result.state, 'ok');
    const entry = result.entries.get(key);
    assert.ok(entry, `no entry for ${key}`);
    return { entry, authority: JSON.parse(entry.authority_json) };
  }

  function reasonFor(input, key = 'sk-1') {
    const { authority } = authorityFor(input, key);
    assert.equal(authority.state, 'unknown');
    return authority.reason;
  }

  test('the source fence is canonical JSON; byte and event are never converted', () => {
    const canonical = encodeSourceFence(PROMPT_FENCE);
    assert.equal(canonical, `{"v":1,"unit":"byte","source_id":"src-1","source_fingerprint":"${SOURCE_FINGERPRINT}","position":${BASE}}`);
    assert.ok(canonical.length <= 512);
    assert.deepEqual(parseSourceFence(canonical), PROMPT_FENCE);
    assert.equal(parseSourceFence(encodeSourceFence(fenceAt(0, { unit: 'event' }))).unit, 'event');
    for (const nonCanonical of [
      canonical.replace('{', '{ '), canonical.replace(',"unit"', ', "unit"'), ` ${canonical}`,
      `{"position":${BASE},"v":1,"unit":"byte","source_id":"src-1","source_fingerprint":"${SOURCE_FINGERPRINT}"}`,
      `{"v":1,"unit":"byte","source_id":"src-1","source_fingerprint":"${SOURCE_FINGERPRINT}"}`,
    ]) assert.equal(parseSourceFence(nonCanonical), null, nonCanonical);
    for (const malformed of [
      { ...PROMPT_FENCE, v: 2 }, { ...PROMPT_FENCE, unit: 'token' }, { ...PROMPT_FENCE, position: -1 },
      { ...PROMPT_FENCE, position: 1.5 }, { ...PROMPT_FENCE, source_id: '' },
      { ...PROMPT_FENCE, source_fingerprint: 'nope' }, { ...PROMPT_FENCE, extra: 1 }, null, 7, 'src-1',
    ]) {
      assert.throws(() => encodeSourceFence(malformed), (error) => error.code === 'CTM_ORIGIN_FENCE_INVALID'
        && error.message === 'source fence invalid');
    }
  });

  test('the real reader half-open byte ranges bind an owner proof pinned to its closure', () => {
    // The parser fact this proof depends on: line N's end IS line N+1's start, so an assistant turn that
    // starts EXACTLY at the prompt's end is the next event (>=, never >).
    assert.equal(source.user.byteEnd, source.answer.byteStart);
    assert.ok(source.user.byteStart < source.user.byteEnd);
    // The CTM lib path is the shared module, not a second copy.
    assert.equal(ctmBinding.bindPromptOrigins, bindPromptOrigins);
    assert.equal(ctmBinding.encodeSourceFence, encodeSourceFence);
    const input = bindInput();
    const { entry, authority } = authorityFor(input);
    assert.deepEqual(Object.keys(entry), ['stable_key', 'authority_json']);
    assert.equal(Object.isFrozen(entry), true);
    assert.equal(authority.state, 'proved');
    assert.equal(authority.reason, null);
    assert.equal(authority.origin.actor, 'owner');
    assert.equal(authority.origin.source, 'owner_ui');
    assert.equal(authority.origin.origin_id, 'o1');
    assert.equal(authority.binding.source_revision, sourceTextSha256(PROMPT_TEXT));
    assert.equal(authority.binding.position_start, source.user.byteStart);
    assert.equal(authority.binding.position_end, source.user.byteEnd);
    // PINNED to the first closing assistant's end — never the caller's read cursor / window_end.
    assert.equal(authority.binding.window_end, source.answer.byteEnd);
    assert.equal(authority.binding.ctm_session_id, 's1');
    assert.equal(authority.binding.provider_session_id, 'p1');
    assert.match(authority.binding_revision, /^[0-9a-f]{64}$/);
    assert.equal(readBoundSourceAuthority(entry, input.items[0]).state, 'proved');
  });

  test('later ingestion and a larger complete window leave the proof byte-identical', () => {
    const first = authorityFor(bindInput()).entry.authority_json;
    const extended = bindInput({
      window_end: source.nextOffset + 5000,
      items: [
        promptItem(), answerItem(),
        promptItem({ stable_key: 'sk-3', text: 'later prompt', source_position_start: source.nextOffset + 10, source_position_end: source.nextOffset + 20 }),
        answerItem({ stable_key: 'sk-4', text: 'later answer', source_position_start: source.nextOffset + 30, source_position_end: source.nextOffset + 40 }),
      ],
    });
    assert.equal(authorityFor(extended).entry.authority_json, first);
    // ...but a DIFFERENT first closing turn is a different fact, so the proof moves with it.
    const moved = bindInput({
      window_end: source.nextOffset + 5000,
      items: [promptItem(), answerItem({ source_position_start: source.answer.byteStart + 1, source_position_end: source.answer.byteEnd + 1 })],
    });
    assert.notEqual(authorityFor(moved).entry.authority_json, first);
  });

  test('the seal is process-local, and an UNKNOWN envelope still carries its custody', () => {
    const input = bindInput();
    const { entry } = authorityFor(input);
    assert.equal(readBoundSourceAuthority(JSON.parse(JSON.stringify(entry)), input.items[0]), null);
    assert.equal(readBoundSourceAuthority(structuredClone(entry), input.items[0]), null);
    assert.equal(readBoundSourceAuthority({ ...entry }, input.items[0]), null);
    assert.equal(readBoundSourceAuthority({ stable_key: 'sk-1', authority_json: entry.authority_json }, input.items[0]), null);
    assert.equal(readBoundSourceAuthority(entry, { ...input.items[0], stable_key: 'sk-other' }), null);
    assert.equal(readBoundSourceAuthority(entry, { ...input.items[0], text: `${PROMPT_TEXT} ` }), null);
    assert.equal(readBoundSourceAuthority(entry, { ...input.items[0], source_position_end: source.user.byteEnd + 1 }), null);
    assert.equal(readBoundSourceAuthority(entry, { ...input.items[0], text: 42 }), null);

    // An item with NO origin still answers with its own custody — the historical root, provider, source
    // identity and pinned closure — so the next chunk can complete it, and both readers hand it back.
    const { entry: unknownEntry, authority: unknown } = authorityFor(bindInput({ origins: [] }));
    assert.equal(unknown.state, 'unknown');
    assert.equal(unknown.reason, 'origin_absent');
    assert.equal(unknown.origin, null);
    assert.equal(unknown.binding_revision, null);
    assert.equal(unknown.binding.ctm_session_id, 's1');
    assert.equal(unknown.binding.provider_session_id, 'p1');
    assert.equal(unknown.binding.window_end, source.answer.byteEnd);
    assert.equal(readBoundSourceAuthority(unknownEntry, input.items[0]).state, 'unknown');
    assert.equal(validateStoredSourceAuthority(unknownEntry.authority_json, input.items[0], PINNED_CUSTODY).state, 'unknown');
    // An unknown that could not even establish custody is NOT usable custody.
    const bare = authorityFor(bindInput({ items: [promptItem({ text: 42 }), answerItem()] }));
    assert.equal(bare.authority.reason, 'text_invalid');
    assert.equal(bare.authority.binding, null);
    assert.equal(readBoundSourceAuthority(bare.entry, input.items[0]), null);
    assert.equal(validateStoredSourceAuthority(bare.entry.authority_json, input.items[0], PINNED_CUSTODY), null);
    // The assistant turn itself is context, not a prompt-origin question.
    assert.equal(reasonFor(input, 'sk-2'), 'not_a_prompt');
  });

  test('a tampered, replayed or re-spelled authority_json never validates', () => {
    const input = bindInput();
    const { entry, authority } = authorityFor(input);
    const item = input.items[0];
    const valid = (json, exactItem = item, custody = PINNED_CUSTODY) => validateStoredSourceAuthority(json, exactItem, custody);
    assert.equal(valid(entry.authority_json).state, 'proved');
    for (const tampered of [
      entry.authority_json.replace('"proved"', '"unknown"'),
      entry.authority_json.replace(`"origin_id":"${authority.origin.origin_id}"`, '"origin_id":"other-origin"'),
      entry.authority_json.replace('"ctm_session_id":"s1"', '"ctm_session_id":"s9"'),
      entry.authority_json.replace('"provider_session_id":"p1"', '"provider_session_id":"p9"'),
      entry.authority_json.replace(`"position_start":${source.user.byteStart}`, `"position_start":${source.user.byteStart + 1}`),
      entry.authority_json.replace(`"window_end":${source.answer.byteEnd}`, `"window_end":${source.answer.byteEnd + 1}`),
      entry.authority_json.replace('"actor":"owner"', '"actor":"application"'),
      entry.authority_json.replace(`"source_revision":"${authority.binding.source_revision}"`, `"source_revision":"${'d'.repeat(64)}"`),
      entry.authority_json.replace(SOURCE_FINGERPRINT, 'e'.repeat(64)),
      `{"extra":1,${entry.authority_json.slice(1)}`,
      ` ${entry.authority_json}`,
      '',
      'x'.repeat(AUTHORITY_MAX_CHARS + 1),
    ]) assert.equal(valid(tampered), null, tampered);
    // A replay against another item or another trusted custody is refused, never "close enough".
    assert.equal(valid(entry.authority_json, { ...item, text: ANSWER_TEXT }), null);
    assert.equal(valid(entry.authority_json, { ...item, stable_key: 'sk-other' }), null);
    assert.equal(valid(entry.authority_json, item, { ...PINNED_CUSTODY, provider_session_id: 'p-other' }), null);
    assert.equal(valid(entry.authority_json, item, { ...PINNED_CUSTODY, ctm_session_id: 's-other' }), null);
    assert.equal(valid(entry.authority_json, item, { ...PINNED_CUSTODY, source_id: 'src-other' }), null);
    assert.equal(valid(entry.authority_json, item, { ...PINNED_CUSTODY, position_unit: 'event' }), null);
    assert.equal(valid(entry.authority_json, item, { ...PINNED_CUSTODY, window_end: source.answer.byteEnd + 1 }), null);
    // `valid`'s default parameters substitute PINNED_CUSTODY for an explicitly `undefined` third argument,
    // so missing custody must be exercised by calling the validator directly, never through the helper.
    assert.equal(validateStoredSourceAuthority(entry.authority_json, item, undefined), null);
    assert.equal(validateStoredSourceAuthority(entry.authority_json, item, null), null);
  });

  test('the unknown reason is a closed vocabulary and the document is length-bounded', () => {
    const input = bindInput({ origins: [] });
    const { entry } = authorityFor(input);
    const item = input.items[0];
    const valid = (json) => validateStoredSourceAuthority(json, item, PINNED_CUSTODY);
    assert.equal(valid(entry.authority_json).reason, 'origin_absent');
    for (const reason of ['private_reason', 'PRIVATE\uE000', 'arbitrary reason', '', 'Origin_Absent', 7]) {
      assert.equal(valid(entry.authority_json.replace('"origin_absent"', JSON.stringify(reason))), null, String(reason));
    }
    assert.equal(valid(entry.authority_json.replace('"reason":"origin_absent"', '"reason":"origin_absent","private":1')), null);
    assert.equal(valid(entry.authority_json.replace('"reason":"origin_absent"', '"reason":"origin_absent","origin_id":"o1"')), null);
    // A MAXIMAL legitimate bounded document still fits the cap, and validates.
    const wide = 'w'.repeat(512);
    // The FENCE is itself bounded at 512 characters, so the source id a fence and its binding can carry
    // is bounded by that envelope; the snapshot's other bounded columns use the contract's 512.
    const wideSource = 'w'.repeat(370);
    assert.ok(encodeSourceFence(fenceAt(BASE, { source_id: wideSource })).length <= 512);
    const wideInput = bindInput({
      source_id: wideSource,
      origins: [fenceRow({
        origin_id: wide, submission_id: wide, coverage_epoch: wide,
        source_cursor: encodeSourceFence(fenceAt(BASE, { source_id: wideSource })),
        source_repository_id: wide, source_memory_repository_id: wide,
      })],
    });
    const maximal = authorityFor(wideInput);
    assert.equal(maximal.authority.state, 'proved');
    assert.ok(maximal.entry.authority_json.length < AUTHORITY_MAX_CHARS, `${maximal.entry.authority_json.length} chars`);
    assert.equal(validateStoredSourceAuthority(maximal.entry.authority_json, wideInput.items[0], {
      ...PINNED_CUSTODY, source_id: wideSource,
    }).state, 'proved');
  });

  test('only the fenced occurrence of the prompt revision counts, and a repeat refuses', () => {
    // The fence was recorded for the LATER occurrence: the identical earlier prompt stays unknown.
    const laterFence = fenceAt(BASE + 300);
    const wideWindow = { window_start: 0, window_end: BASE + 1000 };
    const twoOccurrences = bindInput({
      ...wideWindow,
      items: [
        promptItem({ stable_key: 'old' }),
        promptItem({ stable_key: 'new', source_position_start: BASE + 300, source_position_end: BASE + 360 }),
        answerItem({ source_position_start: BASE + 400, source_position_end: BASE + 460 }),
      ],
      origins: [fenceRow({ source_cursor: encodeSourceFence(laterFence) })],
    });
    assert.equal(reasonFor(twoOccurrences, 'old'), 'fence_mismatch');
    assert.equal(authorityFor(twoOccurrences, 'new').authority.state, 'proved');
    // Two identical occurrences INSIDE the fence cannot be told apart: neither is proved.
    const repeated = bindInput({
      ...wideWindow,
      items: [
        promptItem({ stable_key: 'a', source_position_start: BASE + 300, source_position_end: BASE + 320 }),
        promptItem({ stable_key: 'b', source_position_start: BASE + 330, source_position_end: BASE + 350 }),
        answerItem({ source_position_start: BASE + 400, source_position_end: BASE + 460 }),
      ],
      origins: [fenceRow({ source_cursor: encodeSourceFence(laterFence) })],
    });
    assert.equal(reasonFor(repeated, 'a'), 'duplicate_prompt_revision');
    assert.equal(reasonFor(repeated, 'b'), 'duplicate_prompt_revision');
    // An ASSISTANT that echoes the exact prompt text is the answer, not a second occurrence.
    const echo = bindInput({ items: [promptItem(), answerItem({ text: PROMPT_TEXT })] });
    assert.equal(authorityFor(echo).authority.state, 'proved');
    // A same-revision PROMPT whose position cannot be evaluated vetoes instead of being filtered away.
    assert.equal(reasonFor(bindInput({
      items: [promptItem(), answerItem(), promptItem({ stable_key: 'sk-x', source_position_end: -1 })],
    })), 'duplicate_prompt_revision');
  });

  test('only a valid assistant turn closes a prompt', () => {
    assert.equal(reasonFor(bindInput({ items: [promptItem()] })), 'window_unclosed');
    for (const broken of [
      answerItem({ source_position_end: source.answer.byteStart }),
      answerItem({ source_position_start: source.answer.byteEnd, source_position_end: source.answer.byteStart }),
      answerItem({ text: 42 }),
      answerItem({ source_position_end: source.nextOffset + 99 }),
      answerItem({ source_position_start: -1 }),
    ]) {
      assert.equal(reasonFor(bindInput({ items: [promptItem(), broken] })), 'window_unclosed', JSON.stringify(broken));
    }
    // A duplicate-key assistant cannot close (nor be proved), and two valid turns at the same first
    // position are ambiguous.
    const duplicateKey = bindInput({ items: [promptItem(), answerItem(), answerItem()] });
    assert.equal(reasonFor(duplicateKey, 'sk-2'), 'duplicate_stable_key');
    assert.equal(reasonFor(duplicateKey, 'sk-1'), 'window_unclosed');
    assert.equal(reasonFor(bindInput({
      items: [promptItem(), answerItem(), answerItem({ stable_key: 'sk-2b' })],
    })), 'closure_ambiguous');
    // An unrecognized kind is not an assistant turn at all.
    const wrongKind = bindInput({ items: [promptItem(), answerItem({ kind: 'reasoning_notes' })] });
    assert.equal(reasonFor(wrongKind, 'sk-2'), 'kind_unrecognized');
    assert.equal(reasonFor(wrongKind, 'sk-1'), 'window_unclosed');
  });

  test('overflow and an incomplete window are fixed refusals, never a partial answer', () => {
    const overflow = bindPromptOrigins(bindInput({
      items: Array.from({ length: 501 }, (unused, index) => promptItem({ stable_key: `k-${index}` })),
    }));
    assert.deepEqual([overflow.state, overflow.reason, overflow.entries.size], ['refused', 'overflow', 0]);
    assert.equal(bindPromptOrigins({
      ...bindInput(), origins: Array.from({ length: 1001 }, () => fenceRow()),
    }).reason, 'overflow');
    for (const [overrides, reason] of [
      [{ window_complete: false }, 'window_not_complete'], [{ window_complete: undefined }, 'window_not_complete'],
      [{ window_start: 10, window_end: 5 }, 'window_invalid'], [{ window_end: 1.5 }, 'window_invalid'],
      [{ position_unit: 'token' }, 'position_unit_invalid'], [{ source_id: '' }, 'source_id_invalid'],
      [{ source_fingerprint: 'nope' }, 'source_fingerprint_invalid'], [{ ctm_session_id: '' }, 'session_invalid'],
      [{ provider_session_id: null }, 'provider_invalid'], [{ items: [null] }, 'item_invalid'],
      [{ items: [promptItem({ stable_key: '' })] }, 'item_invalid'], [{ items: undefined }, 'input_invalid'],
    ]) {
      const refused = bindPromptOrigins(bindInput(overrides));
      assert.deepEqual([refused.state, refused.reason, refused.entries.size], ['refused', reason, 0]);
    }
  });

  test('a hazardous item is unknown, never filtered away', () => {
    assert.equal(reasonFor(bindInput({ items: [promptItem({ text: 42 }), answerItem()] })), 'text_invalid');
    assert.equal(reasonFor(bindInput({ items: [promptItem({ kind: 'user_prompt_v2' }), answerItem()] })), 'kind_unrecognized');
    assert.equal(reasonFor(bindInput({ items: [promptItem({ source_position_end: source.user.byteStart }), answerItem()] })), 'position_invalid');
    assert.equal(reasonFor(bindInput({
      items: [promptItem({ source_position_start: source.nextOffset - 5, source_position_end: source.nextOffset + 5 }), answerItem()],
    })), 'position_out_of_window');
    assert.equal(reasonFor(bindInput({
      items: [promptItem({ source_position_end: source.answer.byteStart + 1 }), answerItem()],
    })), 'item_overlap');
    assert.equal(reasonFor(bindInput({
      items: [promptItem(), promptItem({ text: ANSWER_TEXT }), answerItem()],
    })), 'duplicate_stable_key');
  });

  test('only ONE well-formed origin in this exact root/provider/source space can prove', () => {
    assert.equal(reasonFor(bindInput({ origins: [fenceRow(), fenceRow({ origin_id: 'o-gen5', process_generation: 5 })] })), 'origin_ambiguous');
    assert.equal(reasonFor(bindInput({ origins: [fenceRow(), fenceRow({ origin_id: 'o2' })] })), 'origin_ambiguous');
    assert.equal(reasonFor(bindInput({ origins: [] })), 'origin_absent');
    // An unknown actor is the journal saying authorship is NOT proved — never owner, never laundered.
    assert.equal(reasonFor(bindInput({ origins: [fenceRow({ actor: 'unknown', source: 'unknown' })] })), 'origin_actor_unknown');
    // A machine row is proved AS the machine's (application/peer pairs are legal), never as the owner.
    const machine = authorityFor(bindInput({ origins: [fenceRow({ actor: 'application', source: 'fleet_resolver' })] })).authority;
    assert.deepEqual([machine.state, machine.origin.actor, machine.origin.source], ['proved', 'application', 'fleet_resolver']);
    // A machine JSON row whose revision does not recompute, or whose pair is illegal, proves nothing.
    const forged = fenceRow({ origin_id: 'forged' });
    forged.authority_revision = 'f'.repeat(64);
    assert.equal(reasonFor(bindInput({ origins: [forged] })), 'malformed_candidate_row');
    assert.equal(reasonFor(bindInput({ origins: [fenceRow({ actor: 'owner', source: 'fleet_resolver' })] })), 'malformed_candidate_row');
    assert.equal(reasonFor(bindInput({ origins: [fenceRow({ origin_id: '' })] })), 'malformed_candidate_row');
    assert.equal(reasonFor(bindInput({ origins: [fenceRow({ source_cursor: 'not-a-fence' })] })), 'malformed_candidate_row');
    // A conflicting durable binding, a foreign lifetime/root, another unit and another source space are
    // all refusals — never a convenient row.
    assert.equal(reasonFor(bindInput({ origins: [fenceRow({ matched_stable_key: 'sk-other' })] })), 'binding_conflict');
    assert.equal(reasonFor(bindInput({ origins: [fenceRow({ provider_session_id: 'p-other' })] })), 'origin_absent');
    assert.equal(reasonFor(bindInput({ origins: [fenceRow({ ctm_session_id: 's-other' })] })), 'origin_absent');
    assert.equal(reasonFor(bindInput({ position_unit: 'event' })), 'fence_mismatch');
    assert.equal(reasonFor(bindInput({ source_id: 'src-other' })), 'fence_mismatch');
    // A changed prompt revision is simply not this row's revision.
    assert.equal(reasonFor(bindInput({ items: [promptItem({ text: `${PROMPT_TEXT}?` }), answerItem()] })), 'origin_absent');
    // The item's own exact owner binding IS accepted.
    assert.equal(authorityFor(bindInput({ origins: [fenceRow({ matched_stable_key: 'sk-1' })] })).authority.state, 'proved');
  });

  test('the rows the core-owner writer stores bind a prompt, and a second one is ambiguous', () => {
    const db = promptOriginDb();
    try {
      const stored = recordPromptOrigin(db, {
        origin_id: 'bind-1', ctm_session_id: 's1', provider_session_id: 'p1', process_generation: 4,
        actor: 'owner', source: 'owner_ui', text_sha256: sourceTextSha256(PROMPT_TEXT),
        source_cursor: encodeSourceFence(PROMPT_FENCE), coverage_epoch: 'e1', matched_stable_key: 'sk-1', created_at_ms: 1,
      });
      const rows = db.prepare('SELECT * FROM ctm_prompt_origins').all();
      assert.equal(rows.length, 1);
      const input = bindInput({ origins: rows });
      const { entry, authority } = authorityFor(input);
      assert.equal(authority.state, 'proved');
      assert.equal(authority.origin.origin_id, 'bind-1');
      assert.equal(authority.origin.authority_revision, stored.authority_revision);
      assert.equal(authority.origin.matched_stable_key, 'sk-1');
      assert.equal(readBoundSourceAuthority(entry, input.items[0]).origin.origin_id, 'bind-1');
      assert.equal(validateStoredSourceAuthority(entry.authority_json, input.items[0], PINNED_CUSTODY).state, 'proved');
      // A later machine row on the same revision at the same scope is ambiguous, not owner.
      recordPromptOrigin(db, {
        origin_id: 'bind-2', ctm_session_id: 's1', provider_session_id: 'p1', process_generation: 4,
        actor: 'application', source: 'fleet_resolver', text_sha256: sourceTextSha256(PROMPT_TEXT),
        source_cursor: encodeSourceFence(PROMPT_FENCE), coverage_epoch: 'e1', created_at_ms: 1,
      });
      assert.equal(reasonFor(bindInput({ origins: db.prepare('SELECT * FROM ctm_prompt_origins').all() })), 'origin_ambiguous');
    } finally {
      db.close();
    }
  });

  test('the extracted shared primitives keep the values CTM already committed to', () => {
    const row = fenceRow();
    assert.equal(row.authority_revision, computeAuthorityRevision(row));
    assert.equal(sharedBinding.encodeSourceFence(PROMPT_FENCE), ctmBinding.encodeSourceFence(PROMPT_FENCE));
    assert.equal(ctmBinding.validateStoredSourceAuthority, validateStoredSourceAuthority);
    assert.equal(ctmBinding.readBoundSourceAuthority, readBoundSourceAuthority);
    assert.equal(ctmBinding.parseSourceFence, parseSourceFence);
  });

  return { registered: 'prompt-origin-binding-contracts', base: BASE };
}

module.exports = { registerPromptOriginBindingContracts };
