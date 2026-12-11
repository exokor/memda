'use strict';

// The note-maintenance engine, with a STUB model. The engine is domain-free: the caller supplies the
// prompt, the comparison, the proof and the effect, and every one of those is a plain spy here.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const { maintainNotes, parseReply, maintenanceMessages } = require('../memory/note-maintenance');

const PROMPT = 'decide an operation for each candidate';

const EXISTING = [
  { id: 'n1', origin: 'summarized', text: 'keep sentences short', protected: false },
  { id: 'n2', origin: 'stated', text: 'never open with Thanks', protected: true },
  { id: 'n3', origin: 'summarized', text: 'avoid colons', protected: false },
];
const REMOVED = [{ id: 'r1', text: 'a rule the owner deleted' }];

function stubComplete(replies) {
  const calls = [];
  const fn = async (messages, options) => {
    calls.push({ messages, options });
    const reply = replies.shift();
    if (reply instanceof Error) throw reply;
    return reply;
  };
  fn.calls = calls;
  return fn;
}

async function run({ reply, candidates, existing = EXISTING, removed = REMOVED, verify } = {}) {
  const complete = stubComplete([reply]);
  const applies = [];
  const verifyCalls = [];
  const result = await maintainNotes({
    existing,
    removed,
    candidates,
    complete,
    prompt: PROMPT,
    verify: verify || (async (text, candidate, targets) => {
      verifyCalls.push({ text, candidate, targets });
      return { ok: true, basis: { kind: 'stub' } };
    }),
    apply: async (op) => {
      applies.push(op);
      return { ok: true, id: `new-${applies.length}` };
    },
    log: { warn: () => {}, log: () => {} },
  });
  return { result, applies, verifyCalls, complete };
}

describe('maintainNotes: the model answer is data', () => {
  it('turns an unknown op, an unknown target id and a protected update into keep + rejected', async () => {
    const candidates = [{ text: 'alpha' }, { text: 'beta' }, { text: 'gamma' }];
    const reply = JSON.stringify([
      { candidate: 1, op: 'frobnicate', targets: [], summary: '', how_to_apply: '' },
      { candidate: 2, op: 'update', targets: ['n9'], summary: 'x', how_to_apply: '' },
      { candidate: 3, op: 'update', targets: ['n2'], summary: 'x', how_to_apply: '' },
    ]);
    const { result, applies, verifyCalls } = await run({ reply, candidates });
    assert.deepEqual(result.ops, { add: 0, keep: 3, update: 0, merge: 0, same_as_stated: 0, removed: 0 });
    assert.equal(result.rejected, 3);
    assert.deepEqual(result.applied, []);
    assert.equal(applies.length, 0, 'apply is never called for a rejected op');
    assert.equal(verifyCalls.length, 0, 'a rejected update is never verified');
  });

  it('turns a non-JSON reply into keep + rejected for every candidate', async () => {
    const candidates = [{ text: 'alpha' }, { text: 'beta' }];
    const { result, applies } = await run({ reply: 'sorry, I cannot help with that', candidates });
    assert.deepEqual(result.ops, { add: 0, keep: 2, update: 0, merge: 0, same_as_stated: 0, removed: 0 });
    assert.equal(result.rejected, 2);
    assert.equal(applies.length, 0);
  });

  it('turns a keep that names no existing target into keep + rejected', async () => {
    const candidates = [{ text: 'alpha' }];
    const reply = JSON.stringify([{ candidate: 1, op: 'keep', targets: [] }]);
    const { result, applies } = await run({ reply, candidates });
    assert.equal(result.ops.keep, 1, 'a keep with no target is still a keep');
    assert.equal(result.rejected, 1, 'a keep that names nothing is an invalid decision, not a silent drop');
    assert.equal(applies.length, 0, 'nothing is applied for an invalid decision');
  });

  it('accepts a keep that names an existing rule', async () => {
    const candidates = [{ text: 'alpha' }];
    const reply = JSON.stringify([{ candidate: 1, op: 'keep', targets: ['n1'] }]);
    const { result, applies } = await run({ reply, candidates });
    assert.equal(result.ops.keep, 1);
    assert.equal(result.rejected, 0);
    assert.deepEqual(applies.map((op) => op.op), ['keep']);
    assert.deepEqual(applies[0].targets, ['n1']);
    assert.equal(applies[0].text, null, 'a keep carries no model text');
  });

  it('turns a merge naming fewer than two notes into keep + rejected', async () => {
    const candidates = [{ text: 'alpha' }];
    const reply = JSON.stringify([{ candidate: 1, op: 'merge', targets: ['n1'], summary: 'one text', how_to_apply: '' }]);
    const { result, applies } = await run({ reply, candidates });
    assert.equal(result.ops.keep, 1);
    assert.equal(result.rejected, 1);
    assert.equal(applies.length, 0);
  });
});

describe('maintainNotes: the accepted ops', () => {
  it('keeps a candidate an existing note already says, with no model call', async () => {
    const complete = stubComplete([]);
    const applies = [];
    const result = await maintainNotes({
      existing: EXISTING,
      removed: [],
      candidates: [{ text: 'avoid colons' }],
      complete,
      prompt: PROMPT,
      verify: async () => ({ ok: true }),
      apply: async (op) => { applies.push(op); return { ok: true }; },
      log: { warn: () => {} },
    });
    assert.equal(result.ops.keep, 1);
    assert.equal(result.rejected, 0);
    assert.equal(complete.calls.length, 0, 'an exact twin costs no model call');
    assert.equal(applies.length, 0, 'a keep writes nothing');
  });

  it('applies a proven update and a proven merge, and verifies each rewritten text', async () => {
    const candidates = [{ text: 'alpha' }, { text: 'beta' }];
    const reply = JSON.stringify([
      { candidate: 1, op: 'update', targets: ['n1'], summary: 'keep it very short', how_to_apply: 'cut' },
      { candidate: 2, op: 'merge', targets: ['n1', 'n3'], summary: 'one short colon-free rule', how_to_apply: 'do both' },
    ]);
    const { result, applies, verifyCalls } = await run({ reply, candidates });
    assert.deepEqual(result.ops, { add: 0, keep: 0, update: 1, merge: 1, same_as_stated: 0, removed: 0 });
    assert.equal(result.rejected, 0);
    assert.deepEqual(applies.map((op) => op.op), ['update', 'merge']);
    assert.deepEqual(applies[1].targets, ['n1', 'n3']);
    assert.equal(applies[0].basis.kind, 'stub');
    assert.deepEqual(verifyCalls.map((call) => call.text), ['keep it very short', 'one short colon-free rule']);
    assert.deepEqual(result.applied.map((entry) => entry.ok), [true, true]);
  });

  it('turns a failed proof of a rewritten text into keep + rejected, without applying it', async () => {
    const candidates = [{ text: 'alpha' }];
    const reply = JSON.stringify([{ candidate: 1, op: 'update', targets: ['n1'], summary: 'numbers 42 here', how_to_apply: '' }]);
    const { result, applies } = await run({ reply, candidates, verify: async () => ({ ok: false, basis: null }) });
    assert.equal(result.ops.keep, 1);
    assert.equal(result.rejected, 1);
    assert.equal(applies.length, 0);
  });

  it('applies add, same_as_stated and removed ops', async () => {
    const candidates = [{ text: 'alpha' }, { text: 'beta' }, { text: 'gamma' }];
    const reply = JSON.stringify([
      { candidate: 1, op: 'add', targets: [], summary: 'a brand new rule', how_to_apply: '' },
      { candidate: 2, op: 'same_as_stated', targets: ['n2'], summary: '', how_to_apply: '' },
      { candidate: 3, op: 'removed', targets: ['r1'], summary: '', how_to_apply: '' },
    ]);
    const { result, applies } = await run({ reply, candidates });
    assert.deepEqual(result.ops, { add: 1, keep: 0, update: 0, merge: 0, same_as_stated: 1, removed: 1 });
    assert.deepEqual(applies.map((op) => op.op), ['add', 'same_as_stated', 'removed']);
    assert.deepEqual(applies.map((op) => op.text), [null, null, null], 'none of the three carries model text');
  });

  it('never forwards model text for an add: the caller writes the candidate it verified', async () => {
    const candidates = [{ text: 'the candidate the job proved' }];
    const reply = JSON.stringify([{
      candidate: 1, op: 'add', targets: [], summary: 'the model reworded this', how_to_apply: 'and added advice',
    }]);
    const { result, applies } = await run({ reply, candidates });
    assert.equal(result.ops.add, 1);
    assert.equal(applies.length, 1);
    assert.equal(applies[0].text, null, 'a rewording no verify saw never reaches apply');
    assert.equal(applies[0].how_to_apply, null);
    assert.equal(applies[0].candidate.text, 'the candidate the job proved', 'the candidate travels intact');
    assert.equal(applies[0].basis, undefined, 'an add carries no verified basis');
  });

  it('still applies an add the model sent with no summary at all', async () => {
    const candidates = [{ text: 'the candidate the job proved' }];
    const reply = JSON.stringify([{ candidate: 1, op: 'add', targets: [] }]);
    const { result, applies } = await run({ reply, candidates });
    assert.equal(result.ops.add, 1, 'a missing summary is not a rejection: the candidate is the text');
    assert.equal(applies[0].text, null);
    assert.equal(applies[0].candidate.text, 'the candidate the job proved');
  });

  it('records a refusal from apply instead of retrying it', async () => {
    const candidates = [{ text: 'alpha' }];
    const reply = JSON.stringify([{ candidate: 1, op: 'add', targets: [], summary: 'a rule', how_to_apply: '' }]);
    const complete = stubComplete([reply]);
    const result = await maintainNotes({
      existing: [], removed: [], candidates, complete, prompt: PROMPT,
      verify: async () => ({ ok: true }),
      apply: async () => ({ ok: false, reason: 'owner_removed' }),
      log: { warn: () => {} },
    });
    assert.equal(result.ops.add, 1);
    assert.deepEqual(result.applied, [{ op: 'add', targets: [], ok: false, reason: 'owner_removed', id: null }]);
  });

  it('counts the decision, not the write: `applied` carries the store refusal for the caller to tally', async () => {
    const candidates = [{ text: 'alpha' }];
    const reply = JSON.stringify([{ candidate: 1, op: 'add', targets: [] }]);
    const complete = stubComplete([reply]);
    const result = await maintainNotes({
      existing: [], removed: [], candidates, complete, prompt: PROMPT,
      verify: async () => ({ ok: true }),
      apply: async () => ({ ok: false, reason: 'invalid_basis' }),
      log: { warn: () => {} },
    });
    assert.equal(result.ops.add, 1, 'the engine counts decisions; the caller reconciles refusals');
    assert.deepEqual(result.applied.map((entry) => [entry.op, entry.ok, entry.reason]), [['add', false, 'invalid_basis']]);
  });

  it('leaves a note no candidate mentions alone: apply is called only for candidates', async () => {
    const candidates = [{ text: 'alpha' }];
    const reply = JSON.stringify([{ candidate: 1, op: 'add', targets: [], summary: 'a rule', how_to_apply: '' }]);
    const { result, applies } = await run({ reply, candidates });
    assert.equal(applies.length, 1);
    assert.equal(result.ops.keep, 0);
  });
});

describe('note-maintenance prompt shape', () => {
  it('numbers candidates by their position and lists EXISTING/REMOVED as JSON', () => {
    const messages = maintenanceMessages({
      prompt: PROMPT,
      existing: EXISTING,
      removed: REMOVED,
      candidates: [{ index: 1, text: 'alpha' }, { index: 2, text: 'beta' }],
    });
    const content = messages[0].content;
    assert.match(content, /EXISTING:/);
    assert.match(content, /REMOVED:/);
    assert.match(content, /CANDIDATES:/);
    assert.match(content, /"candidate":1,"text":"alpha"/);
    assert.match(content, /"candidate":2,"text":"beta"/);
  });

  it('tolerates a fenced JSON reply', () => {
    assert.deepEqual(parseReply('```json\n[{"candidate":1,"op":"add"}]\n```'),
      [{ candidate: 1, op: 'add' }]);
    assert.equal(parseReply('not json'), null);
  });
});
