'use strict';

// The ONE
// harness the writing-rules job and the daily claim loop share (memory/claim-harness.js).
//
// WHAT THIS PROVES. (1) The kv encoding is the one both jobs use today, so a checkpoint a job stored
// BEFORE this module existed reads back unchanged: the literal stored strings below are the exact bytes
// `writing-rules:input:<surface>` (an object) and `claim-loop:input:<domain>` (a fingerprint string)
// carry. (2) The "a learned statement restates an owner statement" decision is the one the two
// call sites made privately: statement equality under `normaliseStatement` (whitespace collapsed,
// trimmed, case and punctuation preserved, because that is what the callers normalise), with the claim
// loop's extra same-situation gate passed in. (3) The run-record shape is `{at}` plus the
// caller's own counts-only units, in the caller's order.
//
// No brain, no port, no clock, no process.env: the kv stores are plain in-memory doubles here.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const {
  readCheckpoint, checkpointUnchanged, writeCheckpoint, restatesStated, runRecord,
} = require('../memory/claim-harness');
const { normaliseStatement } = require('../brain/agent-memory-writing');

// ── the two kv shapes the jobs use, byte for byte ─────────────────────────────────────────────────
// The writing job's `defaultKvStore`: a raw pair over JSON strings (a Map in the tests).
function rawStore(seed = {}) {
  const map = new Map(Object.entries(seed));
  return {
    map,
    getKv: (key) => (map.has(key) ? map.get(key) : null),
    setKv: (key, value) => { map.set(key, value); },
  };
}

// The claim loop's own `{get, set}` JSON pair (what `_jsonKv` hands a domain step).
function jsonPair(seed = {}) {
  const map = new Map(Object.entries(seed));
  return {
    map,
    get: (key) => (map.has(key) ? map.get(key) : null),
    set: (key, value) => { map.set(key, value); },
  };
}

// A checkpoint exactly as `writing-rules.js#_writeKv` stores it under `writing-rules:input:<surface>`
// (`_checkpointOf`'s four fields, `JSON.stringify`d).
const WRITING_KEY = 'writing-rules:input:chat';
const WRITING_STORED = '{"rows":60,"newest_at":"2026-01-01T00:00:59.000Z","pairs":12,'
  + '"pairs_newest_at":"2026-01-01T00:00:59.000Z"}';
const WRITING_VALUE = {
  rows: 60, newest_at: '2026-01-01T00:00:59.000Z', pairs: 12, pairs_newest_at: '2026-01-01T00:00:59.000Z',
};
// A checkpoint exactly as `claim-loop.js#_runDomain` stores it under `claim-loop:input:<domain>`: the
// domain's own fingerprint, JSON-encoded by the loop's `{get, set}` pair.
const CLAIM_KEY = 'claim-loop:input:fixture_claims';
const CLAIM_STORED = '"fixture-fp-1"';

describe('the checkpoint encoding both jobs already write', () => {
  it('reads a writing surface checkpoint stored by the current code as an object', () => {
    const store = rawStore({ [WRITING_KEY]: WRITING_STORED });
    assert.deepEqual(readCheckpoint(store, WRITING_KEY), WRITING_VALUE);
  });

  it('reads that stored checkpoint as UNCHANGED against this run\'s value, whatever the key order', () => {
    const store = rawStore({ [WRITING_KEY]: WRITING_STORED });
    const stored = readCheckpoint(store, WRITING_KEY);
    assert.equal(checkpointUnchanged(stored, WRITING_VALUE), true);
    // The same four fields, spelled in another order: key order never decides a comparison.
    const reordered = {
      pairs_newest_at: WRITING_VALUE.pairs_newest_at, pairs: WRITING_VALUE.pairs,
      newest_at: WRITING_VALUE.newest_at, rows: WRITING_VALUE.rows,
    };
    assert.equal(checkpointUnchanged(stored, reordered), true);
    assert.equal(checkpointUnchanged(stored, { ...WRITING_VALUE, rows: 61 }), false, 'a moved row count is a change');
    assert.equal(checkpointUnchanged(stored, { ...WRITING_VALUE, newest_at: '2026-01-01T00:01:00.000Z' }), false);
  });

  it('reads a claim domain fingerprint stored by the current code as unchanged', () => {
    const kv = jsonPair({ [CLAIM_KEY]: 'fixture-fp-1' });
    assert.equal(readCheckpoint(kv, CLAIM_KEY), 'fixture-fp-1');
    assert.equal(checkpointUnchanged(readCheckpoint(kv, CLAIM_KEY), 'fixture-fp-1'), true);
    assert.equal(checkpointUnchanged(readCheckpoint(kv, CLAIM_KEY), 'fixture-fp-2'), false);
    // Over the raw pair the loop writes through, the same fingerprint is a JSON string.
    const raw = rawStore({ [CLAIM_KEY]: CLAIM_STORED });
    assert.equal(readCheckpoint(raw, CLAIM_KEY), 'fixture-fp-1');
  });

  it('treats an absent checkpoint as null, and null as "not unchanged" against a real one', () => {
    const store = rawStore();
    assert.equal(readCheckpoint(store, WRITING_KEY), null);
    assert.equal(readCheckpoint(store, CLAIM_KEY), null);
    assert.equal(checkpointUnchanged(null, WRITING_VALUE), false);
    assert.equal(checkpointUnchanged(undefined, null), true, 'an absent checkpoint is one value');
  });

  it('treats a malformed or unreadable document as absent, never a crash', () => {
    assert.equal(readCheckpoint(rawStore({ k: '{not json' }), 'k'), null);
    assert.equal(readCheckpoint(rawStore({ k: '' }), 'k'), null);
    const throwing = { getKv: () => { throw new Error('no kv_store'); }, setKv: () => {} };
    assert.equal(readCheckpoint(throwing, 'k'), null);
    assert.equal(readCheckpoint(undefined, 'k'), null);
  });

  it('writes the one encoding back, so a value round-trips through either store', () => {
    const store = rawStore();
    writeCheckpoint(store, WRITING_KEY, WRITING_VALUE, null, 'writing-rules');
    assert.equal(store.map.get(WRITING_KEY), JSON.stringify(WRITING_VALUE));
    assert.deepEqual(readCheckpoint(store, WRITING_KEY), WRITING_VALUE);

    const kv = jsonPair();
    writeCheckpoint(kv, CLAIM_KEY, 'fixture-fp-1', null, 'claim-loop');
    assert.equal(kv.map.get(CLAIM_KEY), 'fixture-fp-1');
    assert.equal(readCheckpoint(kv, CLAIM_KEY), 'fixture-fp-1');
  });

  it('REPORTS a failed checkpoint write with the calling job\'s own label, never throws', () => {
    const warnings = [];
    const log = { warn: (message) => warnings.push(message) };
    const broken = { getKv: () => null, setKv: () => { throw new Error('read-only kv'); } };
    assert.doesNotThrow(() => writeCheckpoint(broken, WRITING_KEY, WRITING_VALUE, log, 'writing-rules'));
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /^\[writing-rules\] checkpoint write failed: read-only kv$/);
    // A store with no write at all is the same REPORTED failure, not a throw.
    assert.doesNotThrow(() => writeCheckpoint({}, 'k', 1, log, 'claim-loop'));
    assert.match(warnings[1], /^\[claim-loop\] checkpoint write failed: /);
  });
});

describe('the "restates an owner statement" decision', () => {
  const stated = [
    { id: 'stated-1', summary: 'Aim for nine words a reply.' },
    { id: 'stated-2', summary: 'Keep  the   opening short.' },
    { id: 'stated-3', summary: 'Avoid passive voice.' },
  ];

  it('returns the stated note a candidate restates', () => {
    const hit = restatesStated({ candidateText: 'Aim for nine words a reply.', stated });
    assert.equal(hit && hit.id, 'stated-1');
  });

  it('returns null when no stated note says the same thing', () => {
    assert.equal(restatesStated({ candidateText: 'Prefer short paragraphs.', stated }), null);
    assert.equal(restatesStated({ candidateText: 'Aim for nine words a reply.', stated: [] }), null);
    assert.equal(restatesStated({ candidateText: 'Aim for nine words a reply.', stated: null }), null);
    assert.equal(restatesStated(), null);
  });

  it('normalises whitespace exactly as the callers do: collapsed and trimmed', () => {
    assert.equal(normaliseStatement('  Keep   the  opening short. \n'), 'Keep the opening short.');
    const hit = restatesStated({ candidateText: 'Keep the opening short.', stated });
    assert.equal(hit && hit.id, 'stated-2');
    assert.equal(restatesStated({ candidateText: '  Keep  the opening   short.  ', stated }).id, 'stated-2');
  });

  it('normalises case and punctuation NOT at all — exactly as the callers do today', () => {
    // `normaliseStatement` collapses whitespace and trims; case and punctuation are content, so a
    // differently-cased or differently-punctuated sentence is a DIFFERENT statement (the behaviour the
    // writing job's `same_as_stated` and the claim loop's restates gate both have today).
    assert.equal(restatesStated({ candidateText: 'aim for nine words a reply.', stated }), null);
    assert.equal(restatesStated({ candidateText: 'Aim for nine words a reply', stated }), null);
    assert.equal(restatesStated({ candidateText: 'Aim for nine words a reply!', stated }), null);
  });

  it('takes its normaliser from the caller when one is passed', () => {
    // A case-folding normaliser is the caller's choice, never this module's: with it, a differently
    // cased candidate restates, and with the default (case is content) it does not.
    const folding = (text) => String(text).toLowerCase();
    assert.equal(
      restatesStated({ candidateText: 'AIM FOR NINE WORDS A REPLY.', stated, normalise: folding }).id,
      'stated-1',
    );
    assert.equal(restatesStated({ candidateText: 'AIM FOR NINE WORDS A REPLY.', stated }), null);
  });

  it('reads a plain text view too, which is what the writing job compares', () => {
    const texts = [{ id: 'rule-1', text: 'Aim for nine words a reply.' }];
    assert.equal(restatesStated({ candidateText: 'Aim for nine words a reply.', stated: texts }).id, 'rule-1');
    assert.equal(restatesStated({ candidateText: 'aim for nine words a reply.', stated: texts }), null);
  });

  it('applies the claim loop\'s SAME-SITUATION gate only when it is passed in', () => {
    const sameSituation = (a, b) => JSON.stringify(a || null) === JSON.stringify(b || null);
    const claims = [
      { id: 'claim-1', applies_when: { surface: 'chat' }, summary: 'Aim for nine words a reply.' },
      { id: 'claim-2', applies_when: { surface: 'email' }, summary: 'Aim for nine words a reply.' },
    ];
    // Without the gate (the writing job's decision): the first statement match wins.
    assert.equal(restatesStated({ candidateText: 'Aim for nine words a reply.', stated: claims }).id, 'claim-1');
    // With it (the claim loop's decision): only the claim in the SAME situation restates.
    const args = { candidateText: 'Aim for nine words a reply.', stated: claims, sameSituation };
    assert.equal(restatesStated({ ...args, situationOf: (c) => c.applies_when, candidateSituation: { surface: 'email' } }).id, 'claim-2');
    assert.equal(restatesStated({ ...args, situationOf: (c) => c.applies_when, candidateSituation: { surface: 'text' } }), null);
  });

  it('skips a non-note entry rather than throwing', () => {
    const mixed = [null, 'a string', 7, { id: 'stated-9', summary: 'Avoid passive voice.' }];
    assert.equal(restatesStated({ candidateText: 'Avoid passive voice.', stated: mixed }).id, 'stated-9');
  });
});

describe('the one run-record shape', () => {
  it('is the run\'s `at`, then the caller\'s own counts-only units, in the caller\'s order', () => {
    const record = runRecord({ at: '2026-11-20T00:00:00.000Z', units: { domains: [1, 2], utility: { rescored: 1 } } });
    assert.deepEqual(record, { at: '2026-11-20T00:00:00.000Z', domains: [1, 2], utility: { rescored: 1 } });
    assert.deepEqual(Object.keys(record), ['at', 'domains', 'utility']);
  });

  it('never lets a unit override the record\'s own stamp', () => {
    const record = runRecord({ at: '2026-11-20T00:00:00.000Z', units: { at: 'nonsense', surfaces: {} } });
    assert.equal(record.at, '2026-11-20T00:00:00.000Z');
    assert.deepEqual(Object.keys(record), ['at', 'surfaces']);
  });

  it('tolerates no units at all', () => {
    assert.deepEqual(runRecord({ at: 'now' }), { at: 'now' });
    assert.deepEqual(runRecord({ at: 'now', units: null }), { at: 'now' });
    assert.deepEqual(runRecord(), { at: undefined });
  });
});
