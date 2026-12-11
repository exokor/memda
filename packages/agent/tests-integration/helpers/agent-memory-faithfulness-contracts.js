'use strict';

/*
 * Acceptance contracts for FAITHFUL FORMATION — the shared stored-authority read door, the shared
 * closed quote contract, the capture parser that consumes both, the assertion fingerprint, and the
 * generic knowledge-array admission rule. It also covers the SHARED reach guard: a global
 * reach is admitted only from a source-exact span carrying the owner's own generalization, while a
 * repository hint is a fallible classification that needs no phrase and takes no ID from the model.
 *
 * The helper owns the CASES; the host file (`tests-integration/think.test.js`) owns the runner wiring
 * and calls `registerAgentMemoryFaithfulnessContracts({ test, assert })` once — so this coverage needs
 * no new `.test.js` entry and no file-size-ceiling change.
 *
 * FIXTURE AUTHORITY IS REAL, NOT HAND-WRITTEN. Every stored `authority_json` below is produced by the
 * ACTUAL shared binder (`packages/shared/agent-memory-source-binding.js#bindPromptOrigins`) over a well-formed
 * journal row whose `authority_revision` is computed by the shared
 * `packages/shared/agent-memory-origin-authority.js#computeAuthorityRevision`. No literal 'proved' JSON exists
 * in this file, and a tamper case mutates the document AFTER the fixture rather than recomputing it.
 *
 * The fixture is PURE — no database, no filesystem: it models the projection row SHAPE the real
 * `listUnextractedProjection` hands the parser. The later core-journal->projection->writer pipeline is
 * qualified separately; nothing here claims a row was stored.
 *
 * The corpus is SYNTHETIC (no real PII, no captured owner text).
 */

const { sourceTextSha256 } = require('@memda/shared/agent-memory-source');
const { computeAuthorityRevision } = require('@memda/shared/agent-memory-origin-authority');
const { encodeSourceFence, bindPromptOrigins } = require('@memda/shared/agent-memory-source-binding');
const { readStoredSourceAuthority } = require('@memda/shared/agent-memory-stored-authority');
const {
  validateFaithfulQuote, validateAssertionReach, assertionFingerprint, MAX_SOURCE,
  GLOBAL_PHRASES: SHARED_GLOBAL_PHRASES, REPOSITORY_PHRASES,
} = require('@memda/shared/agent-memory-faithfulness');
const {
  parseAgentMemoryCandidates, readOwnerPromptProof, MAX_PER_SOURCE, MAX_CANDIDATES,
  GLOBAL_PHRASES: PARSER_GLOBAL_PHRASES,
} = require('../../extraction/agent-memory-candidates');
const {
  parseExtractionResponse, buildExtractionPrompt, memoryDirection, memorySender,
} = require('../../extraction/knowledge-extractor');

const SESSION = 'ctm-faithfulness';
const PROVIDER = 'provider-faithfulness';
const SOURCE_ID = 'src-faithfulness';
const SOURCE_FINGERPRINT = 'c'.repeat(64);
const ANSWER_TEXT = 'acknowledged';
const PROMPT_START = 100;

// The owner's own words: an intra-paragraph condition on its own LINE (a single line break is not a
// paragraph boundary) plus a second paragraph.
const OWNER_TEXT = [
  'If the schema changes,',
  'run the migration checks before you touch the data.',
  '',
  'I always use tabs in this repository, across my projects, instead of spaces.',
].join('\n');

const FIRST_PARAGRAPH = 'If the schema changes,\nrun the migration checks before you touch the data.';
const SECOND_PARAGRAPH = 'I always use tabs in this repository, across my projects, instead of spaces.';

// One REAL immutable journal row; the revision is computed by the shared owner of that rule.
function journalRow({ actor, source, text, sessionId = SESSION, providerSessionId = PROVIDER }) {
  const entry = {
    origin_id: `origin-${sessionId}`,
    ctm_session_id: sessionId,
    provider_session_id: providerSessionId,
    process_generation: 1,
    actor,
    source,
    submission_id: null,
    text_sha256: sourceTextSha256(text),
    source_cursor: encodeSourceFence({
      v: 1, unit: 'byte', source_id: SOURCE_ID, source_fingerprint: SOURCE_FINGERPRINT, position: PROMPT_START,
    }),
    coverage_epoch: `epoch-${sessionId}`,
    source_repository_id: null,
    source_memory_repository_id: null,
    matched_stable_key: null,
  };
  entry.authority_revision = computeAuthorityRevision(entry);
  return entry;
}

// One complete ingestion window bound by the REAL shared binder (the only source of authority_json).
function bindCustody({
  text, actor = 'owner', source = 'owner_ui', sessionId = SESSION,
  providerSessionId = PROVIDER, key = 'k1',
}) {
  const promptEnd = PROMPT_START + text.length;
  const items = [
    { stable_key: key, kind: 'user_prompt', text, source_position_start: PROMPT_START, source_position_end: promptEnd },
    {
      stable_key: `${key}-answer`, kind: 'assistant_final', text: ANSWER_TEXT,
      source_position_start: promptEnd, source_position_end: promptEnd + ANSWER_TEXT.length,
    },
  ];
  const bound = bindPromptOrigins({
    items,
    origins: [journalRow({ actor, source, text, sessionId, providerSessionId })],
    window_complete: true, window_start: 0, window_end: promptEnd + ANSWER_TEXT.length,
    position_unit: 'byte', source_id: SOURCE_ID, source_fingerprint: SOURCE_FINGERPRINT,
    ctm_session_id: sessionId, provider_session_id: providerSessionId,
  });
  if (bound.state !== 'ok') throw new Error(`the faithfulness fixture window was refused: ${bound.reason}`);
  return bound.entries.get(key).authority_json;
}

// The memory-shaped projection row the parser is handed: id/source_id/stable_key agree, and `kind`
// and `provenance` are the store's own labels — neither of which is proof.
function projectionRow(key, over = {}) {
  const content = over.content === undefined ? OWNER_TEXT : over.content;
  return {
    id: `conversation-v2:${key}`,
    source: 'ctm',
    source_id: key,
    stable_key: key,
    memory_type: 'coding_session_user_message',
    content,
    kind: 'user_prompt',
    session_id: SESSION,
    turn_id: 'turn-1',
    provenance: 'human',
    // The custody is bound to THIS row's exact text, so a case that changes the content rebinds it
    // (a tamper case overrides `authority_json` instead, after the fixture).
    authority_json: bindCustody({ text: content, key }),
    ...over,
  };
}

function batchOf(...rows) {
  return new Map(rows.map((row) => [row.id, row]));
}

// The ACTUAL native wrapper a question-card reply is persisted
// as — one user row whose raw text is the harness envelope. Only `answer` is the owner's; the question,
// the options and the ids in the same envelope are the agent's own words.
const REPLY_TAG = 'send_user_message_question_reply';
function nativeReply(answers, { question = 'Should I merge example-branch now?', id = 'q1' } = {}) {
  const items = answers.map((answer) => ({ answer, question, questionItemId: id }));
  return `<${REPLY_TAG}>${JSON.stringify(items)}</${REPLY_TAG}>`;
}

function candidateFor(over = {}) {
  return {
    source_id: 'conversation-v2:k1',
    key: 'tabs-vs-spaces',
    kind: 'preference',
    retention: 'reusable',
    assertion_quote: SECOND_PARAGRAPH,
    summary_quote: 'I always use tabs in this repository',
    application_quote: null,
    reason_quote: null,
    qualifier_quotes: [],
    reach_quote: null,
    scope_hint: 'session',
    action: 'remember',
    ...over,
  };
}

function registerAgentMemoryFaithfulnessContracts({ test, assert }) {
  const parse = (entries, rows = [projectionRow('k1')]) => parseAgentMemoryCandidates(entries, { memoryById: batchOf(...rows) });
  const reasons = (result) => result.rejected.map((entry) => entry.reason);
  const firstReason = (over, rows) => reasons(parse([candidateFor(over)], rows))[0];

  test('fixture: the REAL binder seal proves the owner for exactly this text, key and root', () => {
    const row = projectionRow('k1');
    const proof = readOwnerPromptProof(row);
    assert.equal(proof.ok, true);
    assert.equal(proof.proof.actor, 'owner');
    assert.equal(proof.proof.source, 'owner_ui');
    assert.equal(proof.proof.stable_key, 'k1');
    assert.equal(proof.proof.ctm_session_id, SESSION);
    assert.equal(proof.proof.provider_session_id, PROVIDER);
    assert.equal(proof.proof.source_revision, sourceTextSha256(OWNER_TEXT));
    assert.equal(Number.isSafeInteger(proof.proof.process_generation), true);
    assert.equal(proof.proof.position_start, PROMPT_START);

    const result = parse([candidateFor()]);
    assert.deepEqual(reasons(result), []);
    const [candidate] = result.candidates;
    assert.equal(candidate.revision, sourceTextSha256(OWNER_TEXT), 'the revision is the FULL source hash');
    assert.equal(candidate.session_id, SESSION);
    assert.equal(candidate.turn_id, 'turn-1');
    assert.equal(candidate.body, SECOND_PARAGRAPH, 'the body is the owner span, byte for byte');
    assert.equal(candidate.quote, candidate.body);
    assert.equal(candidate.faithfulness.version, 1);
    assert.equal(candidate.faithfulness.assertion_quote, SECOND_PARAGRAPH);
    assert.equal(candidate.scope, undefined, 'the model proposes no scope id');
    const serialized = JSON.stringify(candidate);
    assert.equal(serialized.includes(row.authority_json), false, 'the stored authority document is never echoed');
    assert.equal(Object.prototype.hasOwnProperty.call(candidate, 'authority_json'), false);

    // The proof snapshot carries the two revision axes READ FROM THE ACTUAL VALIDATED ENVELOPE, and a
    // candidate that claims revisions of its own cannot move them: they are parser facts, not inputs.
    const envelope = JSON.parse(row.authority_json);
    assert.match(candidate.proof.authority_revision, /^[0-9a-f]{64}$/);
    assert.equal(candidate.proof.authority_revision, envelope.origin.authority_revision);
    assert.equal(candidate.proof.binding_revision, envelope.binding_revision);
    const forged = parse([candidateFor({
      authority_revision: 'f'.repeat(64), binding_revision: 'f'.repeat(64),
    })]);
    assert.equal(forged.candidates[0].proof.authority_revision, envelope.origin.authority_revision);
    assert.equal(forged.candidates[0].proof.binding_revision, envelope.binding_revision);
  });

  test('every actor role: only a proved owner is accepted; application/peer/unknown are refused, never relabelled', () => {
    const roles = [
      ['owner', 'owner_ui', true],
      ['application', 'fleet_resolver', false],
      ['peer', 'session_peer', false],
      ['unknown', 'unknown', false],
    ];
    for (const [actor, source, accepted] of roles) {
      const row = projectionRow('k1', { authority_json: bindCustody({ text: OWNER_TEXT, actor, source }) });
      const result = parse([candidateFor()], [row]);
      if (accepted) {
        assert.equal(result.candidates.length, 1, actor);
        assert.equal(result.candidates[0].proof.actor, 'owner', actor);
      } else {
        assert.deepEqual(reasons(result), ['source_authority_unproved'], actor);
      }
      // The rendered attribution uses the validated actor only — never `kind`, never a raw `sender`.
      const rendered = { ...row, sender: 'TestOwner' };
      assert.equal(memoryDirection(rendered), accepted ? 'outbound' : 'unknown', actor);
      assert.equal(memorySender(rendered, 'TestOwner'), accepted ? 'TestOwner' : actor, actor);
    }
  });

  test('a forged role/sender/provenance or a missing authority document is refused', () => {
    const forgedActor = projectionRow('k1', {
      authority_json: bindCustody({ text: OWNER_TEXT, actor: 'application', source: 'fleet_resolver' }),
      sender: 'TestOwner',
    });
    assert.equal(memorySender(forgedActor, 'TestOwner'), 'application', 'a machine row is never labelled the owner');
    assert.equal(memoryDirection(forgedActor), 'unknown');
    assert.deepEqual(reasons(parse([candidateFor()], [forgedActor])), ['source_authority_unproved']);

    assert.equal(firstReason({}, [projectionRow('k1', { provenance: '' })]), 'source_provenance_unproved');
    assert.equal(firstReason({}, [projectionRow('k1', { provenance: undefined })]), 'source_provenance_unproved');
    assert.equal(firstReason({}, [projectionRow('k1', { authority_json: undefined })]), 'source_authority_missing');
    assert.equal(firstReason({}, [projectionRow('k1', { authority_json: '' })]), 'source_authority_missing');
    assert.equal(firstReason({}, [projectionRow('k1', { kind: 'assistant_final' })]), 'source_not_owner_prompt');
    assert.equal(firstReason({}, [projectionRow('k1', { source_id: 'other' })]), 'source_not_owner_prompt');
    assert.equal(firstReason({}, [projectionRow('k1', { stable_key: 'other' })]), 'source_not_owner_prompt');
    const plain = { id: 'm1', content: OWNER_TEXT, memory_type: 'observation' };
    assert.deepEqual(reasons(parse([candidateFor({ source_id: 'm1' })], [plain])), ['source_not_owner_prompt']);
  });

  test('a tampered proof is refused: wrong revision, root, source key or a mutated binding', () => {
    const authorityJson = bindCustody({ text: OWNER_TEXT, key: 'k1' });
    assert.equal(readStoredSourceAuthority(authorityJson, { stable_key: 'k1', text: `${OWNER_TEXT} `, ctm_session_id: SESSION }), null);
    assert.equal(readStoredSourceAuthority(authorityJson, { stable_key: 'k1', text: OWNER_TEXT, ctm_session_id: 'other' }), null);
    assert.equal(readStoredSourceAuthority(authorityJson, { stable_key: 'ghost', text: OWNER_TEXT, ctm_session_id: SESSION }), null);
    const tampered = JSON.parse(authorityJson);
    tampered.binding.position_start += 1;
    assert.equal(readStoredSourceAuthority(JSON.stringify(tampered), { stable_key: 'k1', text: OWNER_TEXT, ctm_session_id: SESSION }), null);
    assert.deepEqual(
      reasons(parse([candidateFor()], [projectionRow('k1', { authority_json: JSON.stringify(tampered) })])),
      ['source_authority_unproved'],
    );
    assert.equal(readStoredSourceAuthority('{not json', { stable_key: 'k1', text: OWNER_TEXT, ctm_session_id: SESSION }), null);
    assert.equal(readStoredSourceAuthority(`{"v":1,"pad":"${'x'.repeat(20_000)}"}`, { stable_key: 'k1', text: OWNER_TEXT, ctm_session_id: SESSION }), null);
  });

  test('a legacy free-form candidate is refused, never silently upgraded to the new contract', () => {
    const legacy = {
      source_id: 'conversation-v2:k1', key: 'tabs-vs-spaces', kind: 'preference',
      summary: 'Owner prefers tabs', body: SECOND_PARAGRAPH, why: null,
      retention: 'reusable', how_to_apply: 'whenever you indent here', quote: 'I always use tabs',
      scope_hint: 'session', action: 'remember',
    };
    assert.deepEqual(reasons(parse([legacy])), ['invalid_assertion']);
  });

  test('paragraph boundaries: a clipped condition is refused; a complete paragraph span is accepted', () => {
    assert.equal(firstReason({ assertion_quote: 'If the schema changes,' }), 'assertion_incomplete_paragraph');
    assert.equal(firstReason({ assertion_quote: 'run the migration checks before you touch the data.' }),
      'assertion_incomplete_paragraph');
    assert.deepEqual(reasons(parse([candidateFor({ assertion_quote: FIRST_PARAGRAPH, summary_quote: 'If the schema changes,' })])), []);
    const oneLine = 'Use staging. Only after approval.';
    const row = projectionRow('k1', { content: oneLine });
    assert.deepEqual(reasons(parse([candidateFor({ assertion_quote: 'Use staging.', summary_quote: 'Use staging.' })], [row])),
      ['assertion_incomplete_paragraph']);
    assert.deepEqual(reasons(parse([candidateFor({ assertion_quote: oneLine, summary_quote: 'Use staging.' })], [row])), []);
  });

  // A native structured reply is validated
  // against its DECODED ANSWER sections, never against the harness envelope. The assertion is the
  // owner's own bytes; the agent's question in the SAME stored row is not the owner speaking.
  test('a native structured reply is quoted only by its decoded answer — never the question or the envelope', () => {
    const ANSWER_A = 'Yes, merge example-branch once the gate is green.';
    const ANSWER_B = 'Never push from a worker without the gate.';
    const wrapper = nativeReply([ANSWER_A, ANSWER_B]);
    // The SAME row object is handed to every call: the projection never mutates the raw content.
    const row = projectionRow('k1', { content: wrapper });
    const rawBefore = row.content;

    const accepted = parse([candidateFor({ assertion_quote: ANSWER_A, summary_quote: 'merge example-branch' })], [row]);
    assert.deepEqual(reasons(accepted), []);
    const [candidate] = accepted.candidates;
    assert.equal(candidate.body, ANSWER_A, 'the chosen decoded answer is the whole assertion, byte for byte');
    assert.equal(candidate.revision, sourceTextSha256(wrapper),
      'custody/revision stay over the RAW row bytes, not the projected answer');
    assert.equal(candidate.faithfulness.assertion_span.start, 0, 'offsets are into the selected answer');
    assert.equal(candidate.faithfulness.assertion_span.end, ANSWER_A.length);
    assert.equal(row.content, rawBefore, 'the raw row is never rewritten by the projection');

    // The second answer is its own section, and the same row still refuses every non-answer reading.
    assert.deepEqual(reasons(parse([candidateFor({ assertion_quote: ANSWER_B, summary_quote: 'Never push from a worker' })], [row])), []);
    // A quote of the agent's own question — which the raw envelope literally contains — is not owner text.
    assert.equal(firstReason({ assertion_quote: 'Should I merge example-branch now?', summary_quote: 'merge example-branch' }, [row]),
      'assertion_not_in_source');
    // Nor is the whole envelope (the question, the ids and the wrapper riding along with the answer).
    assert.equal(firstReason({ assertion_quote: wrapper, summary_quote: 'merge example-branch' }, [row]),
      'assertion_not_in_source');
    assert.equal(firstReason({ assertion_quote: JSON.stringify([{ answer: ANSWER_A, question: 'q', questionItemId: 'q1' }]) }, [row]),
      'assertion_not_in_source');
    // A quote stitched from the TWO answers is not one answer's words — including the EXACT text the
    // extraction display renders for this row: `_projectionOwnerContent` shows the decoded sections
    // joined by a blank line (`Rule one.\n\nRule two.`), which is the string a model actually copies
    // back. It is a DISPLAY, never a single answer, so no section contains it.
    const joined = nativeReply(['Rule one.', 'Rule two.']);
    const joinedRow = projectionRow('k1', { content: joined });
    assert.equal(firstReason({ assertion_quote: 'Rule one.\n\nRule two.', summary_quote: 'Rule one.' }, [joinedRow]),
      'assertion_not_in_source', 'the displayed blank-line join of two answers is not any single answer');
    // Nor is the raw JSON framing that separates them in the stored row.
    assert.equal(firstReason({ assertion_quote: 'Rule one."},{"answer":"Rule two.', summary_quote: 'Rule one.' }, [joinedRow]),
      'assertion_not_in_source', 'a cross-answer span is never admitted');

    // Exactly ONE aligned location succeeds; the same paragraph in TWO answers is ambiguous, not guessed.
    const twice = nativeReply(['Rule one.\n\nShared rule.', 'Other.\n\nShared rule.']);
    const twiceRow = projectionRow('k1', { content: twice });
    assert.equal(firstReason({ assertion_quote: 'Shared rule.', summary_quote: 'Shared rule.' }, [twiceRow]),
      'assertion_ambiguous');
    // …while a paragraph that only ONE answer carries is still admitted from that answer.
    const once = parse([candidateFor({ assertion_quote: 'Rule one.\n\nShared rule.', summary_quote: 'Rule one.' })], [twiceRow]);
    assert.deepEqual(reasons(once), []);
    assert.equal(once.candidates[0].body, 'Rule one.\n\nShared rule.');

    // JSON escape decoding is the runtime's: an escaped quote, backslash and newline in the answer are
    // the owner's bytes once decoded, and the assertion is matched against those decoded bytes.
    const escaped = nativeReply(['Use "tabs" and a backslash \\ here,\nnot four spaces.\n\nAlways.']);
    const escapedRow = projectionRow('k1', { content: escaped });
    const escapedOk = parse([candidateFor({
      assertion_quote: 'Use "tabs" and a backslash \\ here,\nnot four spaces.', summary_quote: 'not four spaces',
    })], [escapedRow]);
    assert.deepEqual(reasons(escapedOk), []);
    assert.equal(escapedOk.candidates[0].body, 'Use "tabs" and a backslash \\ here,\nnot four spaces.');

    // Malformed / partial / mixed / oversize wrappers DETECT the reserved tag and fail closed: no
    // section at all, never a raw fallback and never the question.
    const broken = [
      `<${REPLY_TAG}>not json</${REPLY_TAG}>`,
      `<${REPLY_TAG}>{"answer":"${ANSWER_A}"}</${REPLY_TAG}>`,
      `<${REPLY_TAG}>[]</${REPLY_TAG}>`,
      `<${REPLY_TAG}>[{"question":"${ANSWER_A}"}]</${REPLY_TAG}>`,
      `<${REPLY_TAG}>[{"answer":"   "}]</${REPLY_TAG}>`,
      `<${REPLY_TAG}>[{"answer":"${ANSWER_A}"}]</${REPLY_TAG}> trailing prose`,
      `<${REPLY_TAG}>[{"answer":"${ANSWER_A}"}]`,
    ];
    for (const source of broken) {
      assert.equal(validateFaithfulQuote({ source, assertion_quote: ANSWER_A, summary_quote: 'merge example-branch' }).reason,
        'assertion_not_in_source', `a malformed wrapper carries no owner words: ${source.slice(0, 40)}`);
    }
    // An oversize row is refused on the SAME raw bound as any other source: the recognized wrapper's
    // own 8000-character cap is the existing MAX_SOURCE, so a prefix is never read as the whole reply.
    const oversize = `<${REPLY_TAG}>[{"answer":"${'x'.repeat(MAX_SOURCE)}"}]</${REPLY_TAG}>`;
    assert.equal(validateFaithfulQuote({ source: oversize, assertion_quote: 'x'.repeat(MAX_SOURCE), summary_quote: 'x' }).reason,
      'source_too_long');
    // An empty assertion and a non-string source keep their ORIGINAL precedence and reasons.
    assert.equal(validateFaithfulQuote({ source: wrapper, assertion_quote: '', summary_quote: 'x' }).reason, 'invalid_assertion');
    assert.equal(validateFaithfulQuote({ source: wrapper, assertion_quote: null, summary_quote: 'x' }).reason, 'invalid_assertion');
    assert.equal(validateFaithfulQuote({ source: wrapper, assertion_quote: 'x'.repeat(2001), summary_quote: 'x' }).reason, 'invalid_assertion');
    assert.equal(validateFaithfulQuote({ source: '', assertion_quote: ANSWER_A, summary_quote: 'x' }).reason, 'source_invalid');
    assert.equal(validateFaithfulQuote({ source: 42, assertion_quote: ANSWER_A, summary_quote: 'x' }).reason, 'source_invalid');
    // A plain (tag-free) row is ONE section: the unchanged algorithm still applies, whole-source bounds included.
    assert.equal(validateFaithfulQuote({ source: OWNER_TEXT, assertion_quote: SECOND_PARAGRAPH, summary_quote: 'tabs in this repository' }).ok, true);
    assert.equal(validateFaithfulQuote({ source: `${'a'.repeat(MAX_SOURCE)}\nplain tail`, assertion_quote: 'a'.repeat(MAX_SOURCE), summary_quote: 'a' }).reason,
      'source_too_long');
  });

  test('a condition on an adjacent bullet line stays inside the assertion', () => {
    const bullets = '- always run the gate\n- never push from a worker';
    const row = projectionRow('k1', { content: bullets });
    assert.deepEqual(reasons(parse([candidateFor({ assertion_quote: '- always run the gate' })], [row])),
      ['assertion_incomplete_paragraph']);
    assert.deepEqual(reasons(parse([candidateFor({ assertion_quote: bullets, summary_quote: '- always run the gate' })], [row])), []);
  });

  test('optional spans are literal: an invented condition/reason is refused and an absent one stays null', () => {
    const accepted = parse([candidateFor({ application_quote: null, reason_quote: null })]);
    assert.deepEqual(reasons(accepted), []);
    assert.equal(accepted.candidates[0].how_to_apply, null, 'a reusable statement needs no separate condition');
    assert.equal(accepted.candidates[0].why, null, 'no rationale is invented');

    assert.equal(firstReason({ application_quote: 'whenever you feel like it' }), 'invalid_application_quote');
    assert.equal(firstReason({ reason_quote: 'because I said so' }), 'invalid_reason_quote');
    assert.equal(firstReason({ reach_quote: 'everywhere' }), 'invalid_reach_quote');
    assert.equal(firstReason({ application_quote: '' }), 'invalid_application_quote');
    assert.equal(firstReason({ application_quote: 'x'.repeat(2001) }), 'invalid_application_quote');
    const withReason = parse([candidateFor({ reason_quote: 'instead of spaces' })]);
    assert.deepEqual(reasons(withReason), []);
    assert.equal(withReason.candidates[0].why, 'instead of spaces');
  });

  test('the summary is a literal subspan of the assertion, bounded at 200 characters', () => {
    assert.equal(firstReason({ summary_quote: '' }), 'invalid_summary');
    assert.equal(firstReason({ summary_quote: 'x'.repeat(201) }), 'invalid_summary');
    assert.equal(firstReason({ summary_quote: 'a paraphrase of the statement' }), 'summary_not_in_assertion');
    assert.equal(firstReason({ summary_quote: ['I always use tabs'] }), 'invalid_summary');
    const accepted = parse([candidateFor({ summary_quote: 'tabs in this repository' })]);
    assert.equal(accepted.candidates[0].summary, 'tabs in this repository');
  });

  test('qualifiers are literal, unique, bounded and ordered by their ACTUAL source offset', () => {
    const ordered = parse([candidateFor({ qualifier_quotes: ['instead of spaces', 'in this repository'] })]);
    assert.deepEqual(reasons(ordered), []);
    assert.deepEqual(ordered.candidates[0].qualifiers, ['in this repository', 'instead of spaces'],
      'the model list order is not the canonical order');
    const offsets = ordered.candidates[0].faithfulness.qualifier_quotes
      .map((quote) => SECOND_PARAGRAPH.indexOf(quote));
    assert.deepEqual([...offsets].sort((a, b) => a - b), offsets, 'ordered by offset in the assertion');

    assert.equal(firstReason({ qualifier_quotes: ['in this repository', 'in this repository'] }), 'qualifier_duplicate');
    assert.equal(firstReason({ qualifier_quotes: ['not in the assertion'] }), 'qualifier_not_in_assertion');
    assert.equal(firstReason({ qualifier_quotes: [''] }), 'invalid_qualifier_quotes');
    assert.equal(firstReason({ qualifier_quotes: Array.from({ length: 21 }, (_, i) => `q${i}`) }), 'too_many_qualifiers');
    assert.equal(firstReason({ qualifier_quotes: 'in this repository' }), 'invalid_qualifier_quotes');
  });

  test('a source over the preview cap is a typed refusal — a truncated prefix is never validated', () => {
    const big = `${'a'.repeat(MAX_SOURCE)}\nplain tail`;
    assert.equal(validateFaithfulQuote({ source: big, assertion_quote: 'a'.repeat(MAX_SOURCE), summary_quote: 'a' }).reason, 'source_too_long');
    assert.equal(validateFaithfulQuote({ source: '', assertion_quote: 'a', summary_quote: 'a' }).reason, 'source_invalid');
    assert.equal(validateFaithfulQuote({ source: 42, assertion_quote: 'a', summary_quote: 'a' }).reason, 'source_invalid');
    assert.equal(validateFaithfulQuote({ source: 'abc', assertion_quote: 'x'.repeat(2001), summary_quote: 'x' }).reason, 'invalid_assertion');
    assert.equal(validateFaithfulQuote({ source: 'abc', assertion_quote: 'zzz', summary_quote: 'z' }).reason, 'assertion_not_in_source');
    assert.equal(validateFaithfulQuote({ source: 'abc', assertion_quote: null, summary_quote: 'a' }).reason, 'invalid_assertion');
  });

  test('Unicode, CRLF and multi-paragraph spans preserve the owner bytes exactly', () => {
    const head = 'Première règle — 日本語';
    const tail = 'Second rule: use ≥ 2 reviewers 😀';
    const crlf = `${head}\r\n\r\n${tail}`;
    const multi = `${head}\r\n\r\n${tail}`;
    const ok = validateFaithfulQuote({
      source: crlf, assertion_quote: multi, summary_quote: tail, qualifier_quotes: ['≥ 2 reviewers'],
    });
    assert.equal(ok.ok, true);
    assert.equal(ok.value.body, multi, 'no normalization: the CRLF blank line and the emoji survive');
    assert.equal(ok.value.assertion_span.start, 0);
    assert.equal(ok.value.assertion_span.end, crlf.length);
    assert.equal(validateFaithfulQuote({ source: crlf, assertion_quote: head, summary_quote: head }).ok, true);
    assert.equal(validateFaithfulQuote({ source: crlf, assertion_quote: 'Première règle', summary_quote: 'Première règle' }).ok, false);
  });

  test('global reach needs a literal reach_quote with an explicit phrase; scope and correction gates hold', () => {
    assert.equal(firstReason({ scope_hint: 'global' }), 'global_not_generalized');
    assert.equal(firstReason({ scope_hint: 'global', reach_quote: null }), 'global_not_generalized');
    assert.equal(firstReason({ scope_hint: 'global', reach_quote: 'in this repository' }), 'global_not_generalized');
    const global = parse([candidateFor({ scope_hint: 'global', reach_quote: 'across my projects' })]);
    assert.deepEqual(reasons(global), []);
    assert.equal(global.candidates[0].global_phrase, true, 'the parser, not the model, owns the flag');
    assert.equal(global.candidates[0].reach, 'across my projects', 'the admitted reach is the literal span');
    assert.deepEqual(reasons(parse([candidateFor({ scope_hint: 'global', global_phrase: true, allow_global: true })])),
      ['global_not_generalized']);
    // An explicit phrase is admitted on WORD boundaries only: a substring of a longer word is not one.
    assert.equal(validateAssertionReach({
      scope_kind: 'global', assertion_quote: 'across my projectsish', reach_quote: 'across my projectsish',
    }).reason, 'global_not_generalized');
    // The ordinary first-person + `all` wording the independent gold actually uses is
    // admitted, and only as whole words.
    const variantText = 'Across all my projects, always pin the toolchain version.';
    const variantRow = projectionRow('k1', { content: variantText });
    const variant = parse([candidateFor({
      scope_hint: 'global', reach_quote: 'Across all my projects', assertion_quote: variantText,
      summary_quote: 'always pin the toolchain version',
    })], [variantRow]);
    assert.deepEqual(reasons(variant), []);
    assert.equal(variant.candidates[0].global_phrase, true, 'the flag is the shared guard\'s, case-insensitively');
    assert.equal(validateAssertionReach({
      scope_kind: 'global', assertion_quote: variantText, reach_quote: 'cross all my projects',
    }).reason, 'global_not_generalized', 'a partial word is not the phrase');
    assert.equal(validateAssertionReach({
      scope_kind: 'global', assertion_quote: 'across all my projectsish', reach_quote: 'across all my projectsish',
    }).reason, 'global_not_generalized');

    assert.equal(firstReason({ action: 'correct', assertion_quote: FIRST_PARAGRAPH, summary_quote: 'If the schema changes,' }),
      'correction_marker_missing');
    const corrected = parse([candidateFor({ action: 'correct', assertion_quote: SECOND_PARAGRAPH })]);
    assert.deepEqual(reasons(corrected), [], 'the full assertion carries "instead of"');
    assert.equal(corrected.candidates[0].action, 'correct');
    assert.equal(firstReason({ scope_hint: 'repository-global' }), 'invalid_scope_hint');
    assert.equal(firstReason({ action: 'forget' }), 'invalid_action');
  });

  test('a repository hint is a fallible classification — no phrase required, no ID taken from the candidate', () => {
    // ONE policy: the parser re-exports the SHARED list (it keeps no second copy), and the shared module
    // also owns the repository/project phrasing the guard uses.
    assert.equal(PARSER_GLOBAL_PHRASES, SHARED_GLOBAL_PHRASES);
    assert.equal(Object.isFrozen(SHARED_GLOBAL_PHRASES), true);
    assert.equal(Object.isFrozen(REPOSITORY_PHRASES), true);

    // `session` is the DEFAULT narrow scope: it needs no reach proof, and the owner who stated none is
    // recalled in their own session.
    const session = parse([candidateFor({ scope_hint: 'session', reach_quote: null })]);
    assert.deepEqual(reasons(session), []);
    assert.equal(session.candidates[0].global_phrase, false);
    assert.equal(validateAssertionReach({ scope_kind: 'session', assertion_quote: SECOND_PARAGRAPH }).ok, true);

    // A repository hint is a FALLIBLE CLASSIFICATION, not a reach proof. The repository ID
    // is the source's VERIFIED HISTORICAL PROJECT BOUNDARY, matched later by the planner and the write
    // door, so the note needs no lexical repository phrase here and no ID is ever taken from the model.
    //
    // The INDEPENDENT GOLD's own source input (eval/fixtures/agent-memory-histories.json, scenario
    // `source-revision`) is exactly this case: a bare owner sentence labelled `repository`, with no
    // repository phrase anywhere in it. Under the policy this replaces ("a repository hint needs an
    // explicit project phrase") this fixture could only have been made to pass by EDITING the owner's
    // source — which is why the phrase requirement is gone rather than the gold changed.
    const GOLD_TEXT = 'The sandbox label is copper.';
    const goldRow = projectionRow('k1', { content: GOLD_TEXT });
    const gold = parse([candidateFor({
      key: 'sandbox-label', kind: 'reference', scope_hint: 'repository', reach_quote: null,
      assertion_quote: GOLD_TEXT, summary_quote: 'The sandbox label',
    })], [goldRow]);
    assert.deepEqual(reasons(gold), []);
    const [goldCandidate] = gold.candidates;
    assert.equal(goldCandidate.scope_hint, 'repository', 'the hint survives as a classification');
    assert.equal(goldCandidate.reach, null, 'no reach span was stated and none is invented');
    assert.equal(goldCandidate.repository_phrase, false);
    assert.equal(goldCandidate.global_phrase, false);
    assert.equal(goldCandidate.proof.actor, 'owner', 'the REAL stored proof is what admits the note');
    assert.equal(goldCandidate.session_id, SESSION);

    // A caller-supplied repository id (or scope object) is NEVER copied: the model classifies, the
    // trusted planner/write door resolves the actual project boundary.
    assert.equal(goldCandidate.scope, undefined);
    assert.equal(goldCandidate.scope_id, undefined);
    assert.equal(goldCandidate.repository_id, undefined);
    const forgedScope = parse([candidateFor({
      scope_hint: 'repository', reach_quote: null,
      repository_id: 'repo-evil', scope_id: 'repo-evil', scope: { kind: 'repository', id: 'repo-evil' },
    })]);
    assert.deepEqual(reasons(forgedScope), []);
    assert.equal(forgedScope.candidates[0].repository_id, undefined, 'a claimed repository id is never copied');
    assert.equal(forgedScope.candidates[0].scope_id, undefined);
    assert.equal(forgedScope.candidates[0].scope, undefined);

    // An OPTIONAL supplied span is still validated LITERALLY: empty, non-string, over the bound or
    // outside the validated assertion is refused, whichever scope asked for it.
    assert.equal(firstReason({ scope_hint: 'repository', reach_quote: '' }), 'invalid_reach_quote');
    assert.equal(firstReason({ scope_hint: 'repository', reach_quote: 42 }), 'invalid_reach_quote');
    assert.equal(firstReason({ scope_hint: 'repository', reach_quote: 'x'.repeat(2001) }), 'invalid_reach_quote');
    assert.equal(firstReason({ scope_hint: 'repository', reach_quote: 'everywhere' }), 'invalid_reach_quote');
    assert.equal(validateAssertionReach({
      scope_kind: 'repository', assertion_quote: SECOND_PARAGRAPH, reach_quote: 'not in the assertion',
    }).reason, 'invalid_reach_quote');
    assert.equal(validateAssertionReach({ scope_kind: 'tenant', assertion_quote: SECOND_PARAGRAPH }).reason,
      'invalid_scope_hint');
    assert.equal(validateAssertionReach(null).reason, 'input_invalid');

    // A supplied literal span is admitted WITH or WITHOUT an admitted phrase; `repository_phrase` is a
    // diagnostic count of the owner naming their project, never a condition of admission and never
    // authority over the ID.
    const bare = parse([candidateFor({ scope_hint: 'repository', assertion_quote: SECOND_PARAGRAPH, reach_quote: 'instead of spaces' })]);
    assert.deepEqual(reasons(bare), []);
    assert.equal(bare.candidates[0].reach, 'instead of spaces');
    assert.equal(bare.candidates[0].repository_phrase, false, 'an unrelated span is admitted; the flag is diagnostic');
    const repo = parse([candidateFor({ scope_hint: 'repository', reach_quote: 'in this repository' })]);
    assert.deepEqual(reasons(repo), []);
    assert.equal(repo.candidates[0].scope_hint, 'repository');
    assert.equal(repo.candidates[0].reach, 'in this repository');
    assert.equal(repo.candidates[0].repository_phrase, true, 'the diagnostic flags the owner naming the project');
    assert.equal(repo.candidates[0].global_phrase, false, 'a repository reach is never a global flag');
    assert.equal(validateAssertionReach({ scope_kind: 'repository', assertion_quote: GOLD_TEXT }).value.repository_phrase,
      false, 'no span, no phrase — and still admitted');
    assert.equal(validateAssertionReach({ scope_kind: 'repository', assertion_quote: GOLD_TEXT }).value.reach, null);
    assert.equal(validateAssertionReach({
      scope_kind: 'repository', assertion_quote: SECOND_PARAGRAPH, reach_quote: 'across my projects',
    }).ok, true, 'a global generalization is a fine repository span — it just is not one');
    assert.equal(validateAssertionReach({
      scope_kind: 'repository', assertion_quote: SECOND_PARAGRAPH, reach_quote: 'across my projects',
    }).value.repository_phrase, false);

    // The WHOLE validated paragraph survives a repository hint: the condition and the time qualifier
    // are still the owner's words (and remain the only thing a later reader re-validates).
    const conditional = 'Run the smoke suite in this repository, but only on release days, before you merge.';
    const conditionalRow = projectionRow('k1', { content: conditional });
    const conditionalCandidate = parse([candidateFor({
      scope_hint: 'repository', reach_quote: 'in this repository', assertion_quote: conditional,
      summary_quote: 'the smoke suite in this repository',
    })], [conditionalRow]);
    assert.deepEqual(reasons(conditionalCandidate), []);
    assert.equal(conditionalCandidate.candidates[0].body, conditional, 'the time qualifier is not dropped');

    // A phrase inside a longer word is not a phrase: `repository_phrase` stays false — and admission
    // does not depend on it either way.
    const lookalike = 'Always run the gate in this repositoryish mode.';
    const lookalikeRow = projectionRow('k1', { content: lookalike });
    const lookalikeParsed = parse([candidateFor({
      scope_hint: 'repository', reach_quote: 'in this repositoryish', assertion_quote: lookalike,
      summary_quote: 'Always run the gate',
    })], [lookalikeRow]);
    assert.deepEqual(reasons(lookalikeParsed), []);
    assert.equal(lookalikeParsed.candidates[0].repository_phrase, false);
  });

  test('prompt consistency: a bare reusable project statement is admitted as repository with no reach_quote, and the SAME statement as global is refused', () => {
    // The statement carries no project phrase and no generalization — a bare durable statement about
    // the source project, which is what the corrected prompt tells the model to classify as
    // `repository`. The REAL binder fixture proves the source, the ACTUAL parser decides the scope.
    const bare = 'We keep the migration ledger in SQLite because the sandbox has no network.';
    const row = projectionRow('k1', { content: bare });
    const repository = parse([candidateFor({
      key: 'migration-ledger', kind: 'decision', scope_hint: 'repository', reach_quote: null,
      assertion_quote: bare, summary_quote: 'We keep the migration ledger in SQLite',
    })], [row]);
    assert.deepEqual(reasons(repository), []);
    assert.equal(repository.candidates[0].scope_hint, 'repository', 'the hint survives as a classification');
    assert.equal(repository.candidates[0].reach, null, 'no reach span is required and none is invented');
    assert.equal(repository.candidates[0].repository_phrase, false, 'no project phrase is needed');
    assert.equal(repository.candidates[0].global_phrase, false);

    // The SAME statement as `global` is refused: the owner generalized nothing, and the model's own
    // classification is never authority over the reach. A quoted span that merely repeats the
    // statement is still not a generalization — only the owner's own literal generalization opens it.
    const bareGlobal = {
      scope_hint: 'global', assertion_quote: bare, summary_quote: 'We keep the migration ledger in SQLite',
    };
    assert.deepEqual(reasons(parse([candidateFor({ ...bareGlobal, reach_quote: null })], [row])),
      ['global_not_generalized']);
    assert.deepEqual(reasons(parse([candidateFor({ ...bareGlobal, reach_quote: bare })], [row])),
      ['global_not_generalized']);
    const generalized = `${bare} I want this in every project.`;
    const generalizedRow = projectionRow('k1', { content: generalized });
    const global = parse([candidateFor({
      scope_hint: 'global', reach_quote: 'in every project', assertion_quote: generalized,
      summary_quote: 'in every project',
    })], [generalizedRow]);
    assert.deepEqual(reasons(global), []);
    assert.equal(global.candidates[0].reach, 'in every project', 'the admitted reach is the literal span');
    assert.equal(global.candidates[0].global_phrase, true, 'the parser, not the model, owns the flag');
  });

  test('the fingerprint is stable across key/summary/optional selections and distinct for a changed statement or scope', () => {
    const scope = { kind: 'session', id: SESSION };
    const base = assertionFingerprint({ scope, assertion_quote: SECOND_PARAGRAPH });
    assert.equal(base.ok, true);
    assert.match(base.fingerprint, /^[0-9a-f]{64}$/);
    // Only the SCOPE and the WHOLE assertion participate: two candidates that differ in their model
    // key, their summary and which optional spans they selected are ONE identity.
    const [plain] = parse([candidateFor()]).candidates;
    const [annotated] = parse([candidateFor({
      key: 'another-key', summary_quote: 'tabs in this repository',
      application_quote: 'instead of spaces', reason_quote: 'in this repository',
      qualifier_quotes: ['across my projects'],
    })]).candidates;
    assert.notEqual(plain.key, annotated.key);
    assert.notDeepEqual(plain.faithfulness.qualifier_quotes, annotated.faithfulness.qualifier_quotes);
    assert.equal(plain.faithfulness.assertion_quote, annotated.faithfulness.assertion_quote);
    assert.equal(
      assertionFingerprint({ scope, assertion_quote: annotated.faithfulness.assertion_quote }).fingerprint,
      assertionFingerprint({ scope, assertion_quote: plain.faithfulness.assertion_quote }).fingerprint,
    );
    // Reach is one more optional annotation INSIDE the assertion, so it cannot manufacture a second
    // identity either — the scope proof and the identity stay independent questions.
    const [reachScoped] = parse([candidateFor({ scope_hint: 'repository', reach_quote: 'in this repository' })]).candidates;
    assert.equal(reachScoped.faithfulness.assertion_quote, plain.faithfulness.assertion_quote);
    assert.equal(
      assertionFingerprint({ scope, assertion_quote: reachScoped.faithfulness.assertion_quote }).fingerprint,
      base.fingerprint,
    );
    assert.notEqual(assertionFingerprint({ scope, assertion_quote: 'I never use tabs in this repository.' }).fingerprint, base.fingerprint);
    assert.notEqual(assertionFingerprint({ scope, assertion_quote: FIRST_PARAGRAPH }).fingerprint, base.fingerprint);
    assert.notEqual(assertionFingerprint({ scope, assertion_quote: `${SECOND_PARAGRAPH}!` }).fingerprint, base.fingerprint);
    assert.notEqual(assertionFingerprint({ scope: { kind: 'repository', id: SESSION }, assertion_quote: SECOND_PARAGRAPH }).fingerprint, base.fingerprint);
    assert.notEqual(assertionFingerprint({ scope: { kind: 'session', id: 'other' }, assertion_quote: SECOND_PARAGRAPH }).fingerprint, base.fingerprint);
    assert.equal(assertionFingerprint({ scope: { kind: 'tenant', id: SESSION }, assertion_quote: SECOND_PARAGRAPH }).reason, 'scope_kind_invalid');
    assert.equal(assertionFingerprint({ scope: { kind: 'session', id: '' }, assertion_quote: SECOND_PARAGRAPH }).reason, 'scope_id_invalid');
    assert.equal(assertionFingerprint({ scope: { kind: 'session', id: 'x'.repeat(1025) }, assertion_quote: SECOND_PARAGRAPH }).reason, 'scope_id_invalid');
    assert.equal(assertionFingerprint({ scope, assertion_quote: 'x'.repeat(2001) }).reason, 'invalid_assertion');
    assert.equal(assertionFingerprint({ scope: null, assertion_quote: SECOND_PARAGRAPH }).reason, 'scope_invalid');
  });

  test('bounds and counts: 3 per source, 60 per batch, reason-only rejections with no echoed prose', () => {
    const rows = Array.from({ length: 61 }, (_, i) => projectionRow(`s${i}`, {
      content: OWNER_TEXT, authority_json: bindCustody({ text: OWNER_TEXT, key: `s${i}` }),
    }));
    const four = parse([0, 0, 0, 0].map(() => candidateFor({ source_id: 'conversation-v2:s0' })), [rows[0]]);
    assert.equal(four.candidates.length, MAX_PER_SOURCE);
    assert.deepEqual(reasons(four), ['per_source_cap']);
    const many = parse(rows.map((_, i) => candidateFor({ source_id: `conversation-v2:s${i}` })), rows);
    assert.equal(many.candidates.length, MAX_CANDIDATES);
    assert.deepEqual(reasons(many), ['batch_cap']);
    const rejected = parse([candidateFor({ summary_quote: 'not in the assertion' })]);
    assert.deepEqual(rejected.rejected.map((entry) => Object.keys(entry)), [['reason']]);
    assert.equal(JSON.stringify(rejected.rejected).includes('not in the assertion'), false, 'rejected prose is never echoed');
    assert.deepEqual(parseAgentMemoryCandidates(undefined, { memoryById: batchOf(projectionRow('k1')) }), { candidates: [], rejected: [] });
  });

  // The OBSERVED escape hatch was a generic `knowledge` triple naming a `conversation-v2:`
  // row — the refusal must be by CITATION, before outside-batch ids are dropped, and it must not cost the
  // scoped candidate in the same response. The superseding rule: a CTM session statement has exactly one
  // formation path (the scoped capture lane), whatever its stored owner proof says.
  test('no generic knowledge triple cites a conversation-v2 row, in either response shape', () => {
    const owner = projectionRow('k1');
    const slack = { id: 'm1', source: 'slack', direction: 'inbound', participants: 'Colleague A', content: 'Owner Example prefers vim' };
    const triple = (o = {}) => ({
      category: 'preference', subject: 'Test Owner', predicate: 'prefers', object: 'tabs',
      confidence: 0.9, source_memory_ids: ['conversation-v2:k1'], ...o,
    });
    // The batch is the caller's, never the model's claim, so every call passes its own rows.
    const parseResponse = (entries, rows = [owner, slack], over = {}) => parseExtractionResponse(
      JSON.stringify({ knowledge: entries, classifications: [], ...over }),
      {
        batchIds: rows.map((row) => row.id), ownerName: 'Test Owner',
        memoriesById: new Map(rows.map((row) => [row.id, row])),
      },
    );
    // ONE fixed reason, and the rejection is a reason CODE — never the entry's prose.
    const refused = (entries, rows, over) => {
      const result = parseResponse(entries, rows, over);
      assert.deepEqual(result.knowledge, [], 'a projection citation never becomes durable knowledge');
      assert.deepEqual(result.rejected.map((entry) => entry.reason), ['projection_requires_scoped_capture']);
      assert.deepEqual(Object.keys(result.rejected[0]), ['reason'], 'a refusal carries no content');
      return result;
    };

    // The REAL binder fixture proves this row's owner custody EXACTLY — and the row still backs a scoped
    // note (`parse` above). Its citation is refused from the generic array all the same: the refusal is
    // the CITATION, because a normalized triple cannot carry the whole assertion or its qualifiers.
    assert.equal(parse([candidateFor()]).candidates.length, 1, 'the same row still yields a scoped candidate');
    refused([triple()]);
    refused([triple({ subject: 'Colleague A' })]);
    // An application, a peer and an unknown-actor row get the SAME fixed reason: the actor never picks it.
    for (const [key, actor, source] of [
      ['k2', 'application', 'fleet_resolver'], ['k3', 'peer', 'session_peer'], ['k4', 'unknown', 'unknown'],
    ]) {
      const row = projectionRow(key, { authority_json: bindCustody({ text: OWNER_TEXT, actor, source, key }) });
      refused([triple({ source_memory_ids: [row.id] })], [row]);
    }
    // A MIXED citation cannot launder the refusal through the valid non-projection id beside it, in
    // either order...
    refused([triple({ source_memory_ids: ['m1', 'conversation-v2:k1'] })]);
    refused([triple({ source_memory_ids: ['conversation-v2:k1', 'm1'] })]);
    // ...and the check runs BEFORE outside-batch ids are dropped, so a valid Slack id cannot hide a
    // projection id the batch never contained behind a different reason.
    refused([triple({ source_memory_ids: ['m1', 'conversation-v2:ghost'] })]);

    // The id list is CAPPED at 20 before any normalized entry is judged, so a projection citation past
    // the cap must already have been refused on the RAW field — otherwise the triple would be admitted on
    // its 20 surviving non-projection ids alone. Both variants hold the same 20 valid Slack ids.
    const cap = Array.from({ length: 20 }, (_, i) => ({
      id: `s${i}`, source: 'slack', direction: 'inbound', participants: 'Colleague A', content: `I prefer tabs ${i}`,
    }));
    const capIds = cap.map((row) => row.id);
    refused([triple({ subject: 'Colleague A', source_memory_ids: [...capIds, 'conversation-v2:k1'] })], [owner, ...cap]);
    refused([triple({ subject: 'Colleague A', source_memory_ids: [...capIds, 'conversation-v2:ghost'] })], [owner, ...cap]);
    // 21 pure non-CTM ids keep the old semantics exactly: admitted, the cap retaining the first 20, and
    // classifications parsed as always.
    const twentyOne = parseResponse(
      [triple({ subject: 'Colleague A', source_memory_ids: [...capIds, 's20'] })],
      [...cap, { id: 's20', source: 'slack', direction: 'inbound', participants: 'Colleague A', content: 'I prefer tabs 20' }],
      { classifications: [{ memory_id: 's0', domain: 'technical', topic: 'Tabs' }] },
    );
    assert.equal(twentyOne.knowledge.length, 1);
    assert.deepEqual(twentyOne.knowledge[0].source_memory_ids, capIds);
    assert.deepEqual(twentyOne.rejected, []);
    assert.deepEqual(twentyOne.classifications, [{ memory_id: 's0', domain: 'technical', topic: 'tabs' }]);

    // The LEGACY plain-array response obeys the same contract (the observed response was the object form).
    const legacy = parseExtractionResponse(JSON.stringify([triple()]), {
      batchIds: [owner.id], ownerName: 'Test Owner', memoriesById: batchOf(owner),
    });
    assert.deepEqual(legacy.knowledge, []);
    assert.deepEqual(legacy.rejected.map((entry) => entry.reason), ['projection_requires_scoped_capture']);

    // ONE response, both arrays: the accepted scoped candidate survives while its generic duplicate is
    // refused — the refusal never costs the scoped note, and never creates a second writer for it.
    const dual = parseResponse([triple()], [owner], { agent_memory: [candidateFor()] });
    assert.deepEqual(dual.knowledge, []);
    assert.equal(dual.agentMemory.length, 1);
    assert.equal(dual.agentMemory[0].key, 'tabs-vs-spaces');
    assert.deepEqual(dual.agentMemoryRejected, {});
    // Zero accepted candidates cannot be back-filled from the generic array...
    const noCandidate = parseResponse([triple()], [owner], { agent_memory: [] });
    assert.deepEqual(noCandidate.knowledge, []);
    assert.deepEqual(noCandidate.agentMemory, []);
    // ...and a REFUSED scoped candidate never falls back to the generic triple either.
    const rejectedCandidate = parseResponse([triple()], [owner], {
      agent_memory: [candidateFor({ summary_quote: 'not in the assertion' })],
    });
    assert.deepEqual(rejectedCandidate.knowledge, []);
    assert.deepEqual(rejectedCandidate.agentMemory, []);
    assert.deepEqual(rejectedCandidate.agentMemoryRejected, { summary_not_in_assertion: 1 });

    // Non-CTM sources keep their CURRENT semantics untouched: a Slack-cited triple and its classification
    // are admitted exactly as before, even in a batch that also holds a projection row.
    const positive = parseResponse([triple({ subject: 'Colleague A', source_memory_ids: ['m1'] })], [owner, slack], {
      classifications: [{ memory_id: 'm1', domain: 'technical', topic: 'Vim' }],
    });
    assert.equal(positive.knowledge.length, 1);
    assert.deepEqual(positive.knowledge[0].source_memory_ids, ['m1']);
    assert.deepEqual(positive.rejected, []);
    assert.deepEqual(positive.classifications, [{ memory_id: 'm1', domain: 'technical', topic: 'vim' }]);
  });

  test('the extraction prompt asks for the verbatim contract and renders no stored authority material', () => {
    const prompt = buildExtractionPrompt([projectionRow('k1')], 'Test Owner');
    assert.match(prompt, /assertion_quote/);
    assert.match(prompt, /COMPLETE contiguous paragraphs/);
    assert.match(prompt, /never a\s+paraphrase/);
    assert.match(prompt, /NEVER invent one/);
    assert.match(prompt, /qualifier_quotes/);
    assert.match(prompt, /reach_quote/);
    assert.match(prompt, /across my projects/);
    assert.match(prompt, /REQUIRED and\s+nonempty only when scope_hint is 'global'/);
    assert.match(prompt, /it is OPTIONAL/, 'the repository reach is optional, not a phrase test');
    assert.match(prompt, /verified for this very source/, 'the repository boundary is the source\'s, not the checkout\'s');
    // Prompt consistency: the anti-widening rule is now scoped to the ONE scope it guards
    // (`global`), and the two instructions that required a wider REACH for a repository hint are gone
    // from both builders — the repository answer is a classification of the statement, not a phrase
    // test the owner has to pass.
    assert.match(prompt, /Never widen a reach to 'global' from context, metadata or your\s+own inference/);
    assert.match(prompt, /'repository' for a reusable decision, procedure, reference or preference about\s+the source's own project/);
    assert.match(prompt, /even when the owner's words never name the project/);
    assert.match(prompt, /'session' for a statement explicitly limited to this\s+session or task/);
    // Prompt follow-up (original run 14/14, fresh
    // 5/6, the one miss a generalizing statement the model OMITTED, parser rejections {}): the first
    // correction's "never a negation" was overbroad — it made the model drop a durable PROHIBITION or a
    // statement that denies wider applicability. ONE cohesive assertion keeps the precise distinction
    // in the prompt: a negative RULE stays a durable note (whole, with its limitation), a global grant
    // still needs the owner's own AFFIRMATIVE generalization of reach, and a denial of wider
    // applicability is only a narrower reach — never a global generalization, never a reason to omit.
    assert.match(prompt, /'global' ONLY\s+when the owner's own words AFFIRMATIVELY generalize the reach, quoted in\s+reach_quote/);
    assert.match(prompt, /a general rule phrased as a prohibition is still 'global' when the\s+owner generalized its reach/);
    assert.match(prompt, /a DENIAL that the statement reaches wider is a\s+narrower reach, never a global generalization/);
    assert.match(prompt, /A prohibition, or an explicit\s+limitation on WHERE the statement applies, is still a durable note: keep it whole\s+with that limitation, and never drop it for being negative/);
    assert.match(prompt, /Global is never inferred from\s+context or metadata, and never another person's words/);
    assert.match(prompt, /"global" for the owner's own explicit AFFIRMATIVE generalization of reach quoted\s+in reach_quote \(a denial that the statement reaches wider is not one\)/);
    assert.equal(prompt.includes('never a negation'), false,
      'the overbroad "never a negation" instruction must not come back: a negative RULE is durable, only a denial of wider reach is not a global grant');
    assert.match(prompt, /A one-off statement is not a durable note at all/);
    assert.equal(prompt.includes("use 'session' unless the owner's own words"), false,
      'the contradictory wider-reach-inside-reach_quote default is removed');
    assert.equal(prompt.includes('clearly reach wider'), false,
      'the session-unless-wider-quote sentence is removed from the extraction prompt');
    assert.match(prompt, /FALLIBLE classification/, 'the durability call is stated as fallible');
    assert.match(prompt, /condition, negation, time or task qualifier/);
    assert.match(prompt, /task brief the owner handed to a\s+worker/);
    // The prompt states the EXCLUSION of every conversation-v2 row from the generic array and
    // names the scoped writer as the ONE home for a reusable owner statement — an exclusion, not a
    // de-duplication hint that only fires once a note was already emitted.
    assert.match(prompt, /memory whose id starts with "conversation-v2:" is EXCLUDED from this array ENTIRELY/);
    assert.match(prompt, /a reusable owner statement from such a row has exactly one home: the "agent_memory"/);
    assert.match(prompt, /scoped writer re-validates that statement against the\s+row/);
    assert.match(prompt, /This is an EXCLUSION, not a de-duplication rule/);
    assert.equal(prompt.includes('authority_json'), false);
    assert.equal(prompt.includes('owner_ui'), false, 'no stored provider/root/path material is rendered');
    const line = prompt.split('\n').find((l) => l.startsWith('<memory '));
    assert.match(line, /direction="outbound"/);
    assert.match(line, /sender="Test Owner"/);
    const machineLine = buildExtractionPrompt([
      projectionRow('k1', { authority_json: bindCustody({ text: OWNER_TEXT, actor: 'peer', source: 'session_peer' }) }),
    ], 'Test Owner').split('\n').find((l) => l.startsWith('<memory '));
    assert.match(machineLine, /direction="unknown"/);
    assert.match(machineLine, /sender="peer"/);
    assert.equal(machineLine.includes('sender="Test Owner"'), false, 'a peer row is never attributed to the owner');
  });

  test('the response wrapper keeps its contract: agent_memory rides the same object as knowledge', () => {
    const response = JSON.stringify({
      knowledge: [{ category: 'technical', subject: 'Owner', predicate: 'uses', object: 'tabs', confidence: 0.9, source_memory_ids: [] }],
      classifications: [],
      agent_memory: [candidateFor(), candidateFor({ summary_quote: 'not in the assertion' })],
    });
    const result = parseExtractionResponse(response, { memoriesById: batchOf(projectionRow('k1')) });
    assert.equal(result.knowledge.length, 1, 'generic extraction is preserved');
    assert.equal(result.agentMemory.length, 1);
    assert.equal(result.agentMemory[0].key, 'tabs-vs-spaces');
    assert.deepEqual(result.agentMemoryRejected, { summary_not_in_assertion: 1 });
    assert.deepEqual(parseExtractionResponse('not valid json').agentMemory, []);
    const legacy = JSON.stringify([{ category: 'technical', subject: 'O', predicate: 'p', object: 'o', source_memory_ids: [] }]);
    assert.deepEqual(parseExtractionResponse(legacy).agentMemory, []);
  });
}

module.exports = { registerAgentMemoryFaithfulnessContracts };
