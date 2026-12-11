'use strict';

// The per-note verifier.
//
// The verifier labels each candidate note
// relevant / partial / irrelevant / stale_or_wrong from the PROMPT ALONE and keeps exactly the notes it
// labels `relevant` — the blind three-way selector.
//
// Everything here runs against the REAL module over an INJECTED completion seam — never a provider,
// never a port. The timeout paths are driven by the module's own `AbortSignal.timeout` and by a caller
// abort; no case sleeps and no case bounds a measured duration (tools/test-timing-lint.js TM-1/TM-2).

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const verifier = require('../memory/memory-verifier');
const planner = require('../memory/memory-planner');
const judge = require('../memory/memory-judge');
// The shared relevance vocabulary lives in its own LEAF module both the judge and the verifier
// require, so the verifier no longer depends on the judge module (and the test-reach cycle stays flat).
const rubric = require('../memory/memory-relevance-rubric');
const { TASK_ROLE } = require('../llm/model-roles');
// The tool layer whose recall legs read VERIFIER_CARD_SIZE and
// carry a note's `recall_provenance` out to CTM, pinned at the bottom.
const tools = require('../lib/agent-memory-tools');
// The ONE delivered-text renderer the judge and the
// verifier both grade. The verifier's card text must be this text, cut at NOTE_TEXT_MAX — never a second
// rendering of the row.
const { deliveredNoteText } = require('../context/agent-memory-briefing');

const VERIFIER_FLAG = 'MEMDA_MEMORY_VERIFIER';
// v4 (2026-12-03): the need-test flag, default ON; `=0` restores the v3 prompt text byte for byte.
const NEED_TEST_FLAG = 'MEMDA_MEMORY_VERIFIER_NEED_TEST';
// The prompt-version seam, SOURCE default 4; `=5` selects the v5
// system text (the currency rule + the need test), any other value falls back to the source default.
const PROMPT_VERSION_FLAG = 'MEMDA_MEMORY_VERIFIER_PROMPT_VERSION';
// The ordering kill switch, default ON; `=0` restores
// retrieval-order delivery byte for byte.
const RANK_ORDER_FLAG = 'MEMDA_MEMORY_VERIFIER_RANK_ORDER';
// The recorded system-prompt hashes the seam must reproduce byte for byte. V4_PROMPT_SHA is main's
// shipped text, computed from this checkout before the edit; V5 adds the currency-rule paragraph.
const V4_PROMPT_SHA = 'c1cb14d4ff4c8b1707ab61c669a616bd8604e25aa97110d4788bd87b081f8bdf';
const V5_PROMPT_SHA = 'b7cc53b7e6d7637cbbccb486509f13905c0943f51eaf2e902cd69eb73100dd0e';
// v6: the v6 system text, pinned byte for byte.
const V6_PROMPT_SHA = '77a148018a530594fcc0ea6be2c4c195dfd3182052b1e3fbe535054ab20c77d7';
const ANSWER = (value) => ({ content: JSON.stringify(value) });
// v3 (2026-11-28): the answer is POSITIONAL — one label per note, in the order the notes are shown, so
// `labels('relevant', 'irrelevant')` labels note [1] relevant and note [2] irrelevant. The label
// vocabulary still comes from the judge's own export.
const labels = (...ls) => ANSWER({ labels: ls });
const note = (id, extra = {}) => ({ id, summary: `summary-${id}`, ...extra });
const sha256 = (text) => crypto.createHash('sha256').update(text, 'utf8').digest('hex');

/** The injected seam: records every options object it was called with. */
function seamOf(content) {
  const seen = [];
  const complete = async (options) => {
    seen.push(options);
    return typeof content === 'function' ? content(options) : content;
  };
  complete.seen = seen;
  return complete;
}

/**
 * The module's flag read per call (`lib/env-flags.js` does not memoise), restored in `finally`. The env
 * is set here, never at module top level, so each case sees exactly the value it set.
 */
async function withEnvFlag(name, value, body) {
  const previous = process.env[name];
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
  try {
    return await body();
  } finally {
    if (previous === undefined) delete process.env[name];
    else process.env[name] = previous;
  }
}

const withFlag = (value, body) => withEnvFlag(VERIFIER_FLAG, value, body);
const withNeedTestFlag = (value, body) => withEnvFlag(NEED_TEST_FLAG, value, body);
const withPromptVersionFlag = (value, body) => withEnvFlag(PROMPT_VERSION_FLAG, value, body);
const withRankOrderFlag = (value, body) => withEnvFlag(RANK_ORDER_FLAG, value, body);

/** The ONE log line per verified turn, captured without printing it. */
async function catchLog(body) {
  const lines = [];
  const original = console.log;
  console.log = (...args) => lines.push(args.join(' '));
  try {
    await body();
  } finally {
    console.log = original;
  }
  return lines;
}

describe('verifyNotes parses the strict positional answer', () => {
  it('maps positions to ids: 3 notes, [relevant, irrelevant, partial] keeps only the first', async () => {
    const complete = seamOf(labels('relevant', 'irrelevant', 'partial'));
    const verdict = await verifier.verifyNotes({
      prompt: 'p', notes: [note('a'), note('b'), note('c')], complete,
    });
    assert.equal(verdict.outcome, 'verified');
    assert.deepEqual(verdict.keepIds, ['a'], 'only labels[0] (note [1], id `a`) is `relevant`');
    assert.deepEqual(verdict.withheldIds, ['b', 'c'], 'irrelevant / partial are withheld');
    assert.equal(Number.isFinite(verdict.ms) && verdict.ms >= 0, true);
  });

  it('labels four candidates by position and keeps exactly the one it calls relevant', async () => {
    const complete = seamOf(labels('relevant', 'partial', 'irrelevant', 'stale_or_wrong'));
    const verdict = await verifier.verifyNotes({
      prompt: 'p', notes: [note('a'), note('b'), note('c'), note('d')], complete,
    });
    assert.equal(verdict.outcome, 'verified');
    assert.deepEqual(verdict.keepIds, ['a'], 'only the relevant note is kept');
    assert.deepEqual(verdict.withheldIds, ['b', 'c', 'd'], 'partial / irrelevant / stale_or_wrong are all withheld');
    assert.equal(Number.isFinite(verdict.ms) && verdict.ms >= 0, true);
  });

  it('a fenced answer parses, and so does one wrapped in prose', async () => {
    const fenced = seamOf({ content: `\`\`\`json\n${JSON.stringify({ labels: ['relevant'] })}\n\`\`\`` });
    const fencedVerdict = await verifier.verifyNotes({ prompt: 'p', notes: [note('a')], complete: fenced });
    assert.equal(fencedVerdict.outcome, 'verified');
    assert.deepEqual(fencedVerdict.keepIds, ['a']);

    const prose = seamOf({ content: `Here you go: ${JSON.stringify({ labels: ['irrelevant'] })} — done.` });
    const proseVerdict = await verifier.verifyNotes({ prompt: 'p', notes: [note('a')], complete: prose });
    assert.equal(proseVerdict.outcome, 'verified');
    assert.deepEqual(proseVerdict.keepIds, [], 'a non-relevant verdict keeps nothing');
    assert.deepEqual(proseVerdict.withheldIds, ['a']);
  });

  it('a positional answer labels notes under their SHOWN id, in rank order — never the id in the text', async () => {
    // labels[0] is note [1] (id `a`), labels[1] is note [2] (id `b`): the split follows position, so a
    // `partial` at position 0 withholds `a`, and a `relevant` at position 1 keeps `b`.
    const complete = seamOf(labels('partial', 'relevant'));
    const verdict = await verifier.verifyNotes({ prompt: 'p', notes: [note('a'), note('b')], complete });
    assert.equal(verdict.outcome, 'verified');
    assert.deepEqual(verdict.keepIds, ['b']);
    assert.deepEqual(verdict.withheldIds, ['a']);
  });

  it('a short array, a long array, an unknown/non-string label, the OLD notes shape and non-JSON all fail closed (v3)', async () => {
    const cases = [
      ['a short array (a note omitted)', ANSWER({ labels: [] })],
      ['a long array (a note invented)', ANSWER({ labels: ['relevant', 'irrelevant'] })],
      ['an unknown label', ANSWER({ labels: ['maybe'] })],
      ['a non-string label', ANSWER({ labels: [1] })],
      ['the OLD {"notes":[…]} shape', ANSWER({ notes: [{ id: 'a', relevance: 'relevant' }] })],
      ['the v1 boolean-use shape', ANSWER({ notes: [{ id: 'a', use: true }] })],
      ['a non-object entry in notes', ANSWER({ notes: ['a'] })],
      ['not JSON at all', { content: 'I would show all of them.' }],
      ['an empty answer', { content: '   ' }],
      ['a bare array', { content: JSON.stringify(['relevant']) }],
      ['no labels array', ANSWER({ decisions: [] })],
      ['no content at all', {}],
    ];
    for (const [what, content] of cases) {
      const verdict = await verifier.verifyNotes({ prompt: 'p', notes: [note('a')], complete: seamOf(content) });
      assert.equal(verdict.outcome, 'verifier_parse', what);
      assert.deepEqual(verdict.keepIds, [], what);
      assert.deepEqual(verdict.withheldIds, ['a'], what);
    }
  });

  it('a candidate with no usable id takes no position, and the positions stay contiguous', async () => {
    // The card is `[a]` alone: the id-less entries are skipped and never shift `a`'s position, so a
    // ONE-label answer is the complete answer for this card.
    const complete = seamOf(labels('irrelevant'));
    const verdict = await verifier.verifyNotes({
      prompt: 'p', notes: [note('a'), { summary: 'no id' }, null], complete,
    });
    assert.equal(verdict.outcome, 'verified');
    assert.deepEqual(verdict.keepIds, []);
    assert.deepEqual(verdict.withheldIds, ['a'], 'an unidentifiable candidate is not a withheld id');

    const kept = seamOf(labels('relevant'));
    const withUnidentified = await verifier.verifyNotes({
      prompt: 'p', notes: [note('a'), { summary: 'no id' }, null], complete: kept,
    });
    assert.deepEqual(withUnidentified.keepIds, ['a']);
    assert.deepEqual(withUnidentified.withheldIds, [], 'an unidentifiable candidate is not a withheld id');
  });

  it('the seam is called ONCE, with the fixed prompt, temperature 0, the ceiling, recordAbort and no model id', async () => {
    const complete = seamOf(labels('relevant'));
    await verifier.verifyNotes({ prompt: 'p', notes: [note('a')], contextTail: 'tail', complete });
    assert.equal(complete.seen.length, 1);
    const options = complete.seen[0];
    assert.equal(options.task, 'memory-verifier');
    assert.equal(options.system, verifier.VERIFIER_SYSTEM);
    assert.equal(options.temperature, 0);
    assert.equal(options.maxTokens, verifier.VERIFIER_MAX_TOKENS);
    assert.equal(options.maxTokens, 512, 'the ceiling fits 10 candidates in the positional label shape');
    assert.deepEqual(options.messages.map((entry) => entry.role), ['user']);
    assert.equal('model' in options, false, 'the task names the role; no model id is ever sent');
    assert.ok(options.signal, 'the call carries an abort signal');
    // Since 2026-11-28 the verifier opts into the aborted-call ledger row.
    assert.equal(options.recordAbort, true, 'an aborted verifier call records exactly one ledger row');
  });
});

describe('every failure outcome is fail-closed', () => {
  it('a throwing seam is verifier_error, keeping nothing and withholding everything', async () => {
    const verdict = await verifier.verifyNotes({
      prompt: 'p',
      notes: [note('a'), note('b')],
      complete: async () => { throw new Error('provider down'); },
    });
    assert.equal(verdict.outcome, 'verifier_error');
    assert.deepEqual(verdict.keepIds, []);
    assert.deepEqual(verdict.withheldIds, ['a', 'b']);
  });

  it('no seam at all is verifier_error — never a silent pass, never a throw', async () => {
    const verdict = await verifier.verifyNotes({ prompt: 'p', notes: [note('a')] });
    assert.equal(verdict.outcome, 'verifier_error');
    assert.deepEqual(verdict.withheldIds, ['a']);
  });

  it('a seam that outlives the budget is verifier_timeout, and the request observes its abort', async () => {
    let observedAbort = false;
    const complete = (options) => new Promise((resolve) => {
      options.signal.addEventListener('abort', () => {
        observedAbort = true;
        resolve(ANSWER({ labels: ['relevant'] }));
      }, { once: true });
    });
    // remainingMs 450 → the budget is the minimum (300 ms), the shortest window that still calls.
    const verdict = await verifier.verifyNotes({ prompt: 'p', notes: [note('a')], remainingMs: 450, complete });
    assert.equal(verdict.outcome, 'verifier_timeout');
    assert.deepEqual(verdict.keepIds, []);
    assert.deepEqual(verdict.withheldIds, ['a']);
    assert.equal(observedAbort, true, 'the in-flight request is cancelled through the signal');
  });

  it('a caller abort is verifier_timeout too, and the seam sees the aborted signal', async () => {
    const control = new AbortController();
    let observedAbort = false;
    const complete = (options) => new Promise((resolve) => {
      options.signal.addEventListener('abort', () => {
        observedAbort = true;
        resolve(ANSWER({ labels: ['relevant'] }));
      }, { once: true });
    });
    const pending = verifier.verifyNotes({ prompt: 'p', notes: [note('a')], signal: control.signal, complete });
    control.abort();
    const verdict = await pending;
    assert.equal(verdict.outcome, 'verifier_timeout');
    assert.equal(observedAbort, true);
    assert.deepEqual(verdict.withheldIds, ['a']);
  });

  it('remainingMs 400 leaves no room: verifier_no_room, and the seam is never called', async () => {
    const complete = seamOf(labels('relevant'));
    const verdict = await verifier.verifyNotes({ prompt: 'p', notes: [note('a')], remainingMs: 400, complete });
    assert.equal(verdict.outcome, 'verifier_no_room');
    assert.equal(complete.seen.length, 0, 'no call is started when the budget is below the minimum');
    assert.deepEqual(verdict.keepIds, []);
    assert.deepEqual(verdict.withheldIds, ['a']);
  });

  it('the budget is min(1500, remainingMs - 150) — a wide window still calls', async () => {
    assert.equal(verifier.VERIFIER_BUDGET_MS, 1500);
    assert.equal(verifier.VERIFIER_RESERVE_MS, 150);
    assert.equal(verifier.VERIFIER_MIN_MS, 300);
    const complete = seamOf(labels('relevant'));
    const verdict = await verifier.verifyNotes({ prompt: 'p', notes: [note('a')], remainingMs: 5_000, complete });
    assert.equal(verdict.outcome, 'verified');
    assert.equal(complete.seen.length, 1);
  });
});

describe('the flag: ON by default, 0 restores today', () => {
  it('unset means ON: the seam is called', async () => {
    await withFlag(undefined, async () => {
      assert.equal(verifier.memoryVerifierEnabled(), true, 'the verifier is ON unless it is switched off');
      const complete = seamOf(labels('relevant'));
      const verdict = await verifier.verifyNotes({ prompt: 'p', notes: [note('a')], complete });
      assert.equal(verdict.outcome, 'verified');
      assert.equal(complete.seen.length, 1);
    });
  });

  it('0 (and false/off, the canonical spellings) is verifier_off: everything is kept, the seam is never called', async () => {
    for (const value of ['0', 'false', 'off', 'no']) {
      await withFlag(value, async () => {
        const complete = seamOf(labels('irrelevant'));
        const verdict = await verifier.verifyNotes({ prompt: 'p', notes: [note('a')], complete });
        assert.equal(verdict.outcome, 'verifier_off', value);
        assert.deepEqual(verdict.keepIds, ['a'], value);
        assert.deepEqual(verdict.withheldIds, [], value);
        assert.equal(complete.seen.length, 0, `${value}: no call is made`);
      });
    }
  });
});

describe('the pins', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'memory', 'memory-verifier.js'), 'utf8');

  it('VERIFIER_SYSTEM_V4 is main\'s v4 (need-test) text byte for byte — pinned by sha256', () => {
    // The v4 text is the text this file pinned before the edit; it stays reachable
    // (`MEMDA_MEMORY_VERIFIER_PROMPT_VERSION=4`) and byte-identical, so the version seam adds no drift.
    assert.equal(
      sha256(verifier.VERIFIER_SYSTEM_V4),
      V4_PROMPT_SHA,
      'the v4 text is main\'s shipped prompt; changing it means bumping the prompt version',
    );
    // The flag-OFF text is the PREVIOUS (v3) prompt byte for byte: its hash is the one this file pinned
    // before the v4 edit, so `MEMDA_MEMORY_VERIFIER_NEED_TEST=0` is provably today's behaviour.
    assert.equal(
      sha256(verifier.VERIFIER_SYSTEM_V3),
      'c8ab16bc96a33998f87d1a8a844bbee10f5b442c4a1cc500e38b4f2e64f1eb4a',
      'the flag-off text is the recorded v3 prompt, byte for byte',
    );
    assert.equal(verifier.VERIFIER_SYSTEM_V3.includes(verifier.VERIFIER_NEED_TEST), false, 'v3 carries no need-test paragraph');
    // The SELECTED version is the source default here (no env set): the version reports what the process
    // would send. The literal default lives in the flip test below, not here, so a flip moves one line.
    assert.equal(verifier.VERIFIER_PROMPT_VERSION, verifier.DEFAULT_PROMPT_VERSION);
    assert.equal(verifier.VERIFIER_SYSTEM.includes('Return STRICT JSON only, no prose:'), true);
    assert.equal(verifier.NOTE_TEXT_MAX, 600);
  });

  it('VERIFIER_SYSTEM is composed from the shared pieces — by reference, never a pasted copy', () => {
    // The judge's OWN relevance definitions, imported (asserting against the export, not a literal)…
    assert.equal(verifier.VERIFIER_SYSTEM.includes(judge.RELEVANCE_DEFINITIONS), true);
    assert.equal(judge.RELEVANCE_DEFINITIONS.includes('relevance = relevant'), true);
    // …and they are the SAME string as the leaf module both sides require — the ONE source, not two copies
    // (the judge re-exports the leaf's constant).
    assert.equal(judge.RELEVANCE_DEFINITIONS, rubric.RELEVANCE_DEFINITIONS);
    assert.equal(verifier.VERIFIER_SYSTEM.includes(rubric.RELEVANCE_DEFINITIONS), true);
    assert.deepEqual(judge.RELEVANCE_LABELS, rubric.RELEVANCE_LABELS);
    assert.equal(judge.RELEVANCE_LABELS, rubric.RELEVANCE_LABELS, 'the judge re-exports the leaf array itself');
    // The blind sentence — the reply and the next prompt are not available at injection time.
    assert.equal(
      verifier.VERIFIER_SYSTEM.includes('Judge from the prompt alone; the reply and next prompt are not available.'),
      true,
    );
    // …and the prompt never names REPLY / NEXT PROMPT as an input.
    assert.equal(verifier.VERIFIER_SYSTEM.includes('REPLY'), false);
    assert.equal(verifier.VERIFIER_SYSTEM.includes('NEXT PROMPT'), false);
    // The output contract, its positional label list built from the judge's own vocabulary, and the keep set.
    assert.equal(verifier.VERIFIER_SYSTEM.includes(`{"labels":["${judge.RELEVANCE_LABELS.join('|')}"`), true);
    assert.equal(verifier.VERIFIER_SYSTEM.includes('"notes"'), false, 'v3 no longer echoes note ids in the "notes" shape');
    assert.equal(verifier.VERIFIER_SYSTEM.includes('"id"'), false, 'v3 never asks the model to echo a note id');
    assert.equal(verifier.VERIFIER_SYSTEM.includes('"usage"'), false, 'no usage field — unknown at injection time');
    assert.equal(verifier.VERIFIER_SYSTEM.includes('"needed"'), false, 'no needed field — unknown at injection time');
    assert.deepEqual(verifier.VERIFIER_KEEP_LABELS, ['relevant']);
  });

  it('the judge RUBRIC is byte-identical — the shared definitions were factored out, not changed', () => {
    // Computed from the CURRENT main text before the edit; the factor-out must not move it.
    assert.equal(sha256(judge.RUBRIC), 'eaa9497824c3c0ad6dd0354a38bc55ea662af4f365ec818de8ef59a154e14c58');
    assert.equal(judge.RUBRIC.includes(judge.RELEVANCE_DEFINITIONS), true, 'RUBRIC carries the shared text');
    assert.equal(judge.RUBRIC_VERSION, 4, 'the card text is the delivered text — a new window');
  });

  it('the task resolves to the owner\'s background row, and the module carries no model id', () => {
    assert.equal(TASK_ROLE['memory-verifier'], 'background');
    assert.equal(verifier.TASK, 'memory-verifier');
    assert.equal(Object.keys(TASK_ROLE).includes(verifier.TASK), true, 'the task map carries the row it resolves through');
    const modelId = /\b(gpt-[0-9a-z.-]+|o[0-9]-[a-z]+|claude-[0-9a-z.-]+|opus-[0-9]|sonnet-[0-9]|haiku-[0-9]|gemini-[0-9a-z.-]+|llama[0-9a-z.-]*|qwen[0-9a-z.-]*|deepseek-[0-9a-z.-]+|mistral-[0-9a-z.-]+)\b/i;
    assert.equal(modelId.test(source), false, 'memory-verifier.js names no model');
  });
});

// ── v4 (2026-12-03, MEMDA_MEMORY_VERIFIER_NEED_TEST) ────────────────────────────────────────────────
// The verifier decides from the PROMPT alone, so a note merely on the same topic used to pass as
// `relevant`. v4 inserts the `VERIFIER_NEED_TEST` paragraph ("would a correct answer be worse without
// it?") before the blind sentence; the flag OFF restores the v3 text byte for byte. Test A fails on the
// pre-v4 code (the paragraph is absent); Test B pins the flag-off bytes; Test C pins the unchanged
// label/keep contract.
describe('v4: the need test — a related note is partial unless the answer needs it (MEMDA_MEMORY_VERIFIER_NEED_TEST)', () => {
  it('A: with the flag unset (default ON) the seam prompt carries the paragraph, immediately before the blind sentence', async () => {
    // v6 (verifier-partial-keep): the default carries the v6 paragraph; `=4` still carries the v4 one.
    // Either way the paragraph sits immediately before the blind sentence.
    for (const [version, paragraph] of [[undefined, verifier.VERIFIER_NEED_TEST_V6], ['4', verifier.VERIFIER_NEED_TEST]]) {
      await withNeedTestFlag(undefined, () => withPromptVersionFlag(version, async () => {
        const complete = seamOf(labels('relevant'));
        await verifier.verifyNotes({ prompt: 'p', notes: [note('a')], complete });
        assert.equal(complete.seen.length, 1);
        const system = complete.seen[0].system;
        assert.ok(system.includes(paragraph), `the need-test paragraph rides the sent prompt (version ${version})`);
        const at = system.indexOf(paragraph);
        assert.equal(
          system.slice(at + paragraph.length, at + paragraph.length + 2),
          '\n\n',
          'a blank line separates the paragraph from the blind sentence',
        );
        assert.equal(
          system.indexOf('Judge from the prompt alone;'),
          at + paragraph.length + 2,
          'the paragraph sits immediately before "Judge from the prompt alone;"',
        );
      }));
    }
  });

  it('B: MEMDA_MEMORY_VERIFIER_NEED_TEST=0 sends the previous text byte for byte; unset sends the recorded v4 text', async () => {
    await withNeedTestFlag('0', async () => {
      const complete = seamOf(labels('relevant'));
      await verifier.verifyNotes({ prompt: 'p', notes: [note('a')], complete });
      assert.equal(complete.seen[0].system, verifier.VERIFIER_SYSTEM_V3, 'byte for byte against the v3 text');
      assert.equal(
        sha256(complete.seen[0].system),
        'c8ab16bc96a33998f87d1a8a844bbee10f5b442c4a1cc500e38b4f2e64f1eb4a',
        'and that text is the prompt this file pinned before v4',
      );
      assert.equal(complete.seen[0].system.includes(verifier.VERIFIER_NEED_TEST), false, 'no need-test paragraph when off');
    });
    // Every canonical off spelling, through the one accessor.
    for (const value of ['0', 'false', 'off', 'no']) {
      await withNeedTestFlag(value, async () => {
        assert.equal(verifier.memoryVerifierNeedTest(), false, value);
        assert.equal(verifier.verifierSystemPrompt(), verifier.VERIFIER_SYSTEM_V3, value);
      });
    }
    // Unset/unknown value falls back to ON and the source-default text (v6 since 2026-12-06).
    await withNeedTestFlag(undefined, async () => {
      assert.equal(verifier.memoryVerifierNeedTest(), true, 'default ON');
      assert.equal(verifier.verifierSystemPrompt(), verifier.VERIFIER_SYSTEM);
      assert.equal(sha256(verifier.verifierSystemPrompt()), V6_PROMPT_SHA);
    });
  });

  it('C: the label contract and keep rule are unchanged — ["partial","relevant"] keeps note 2', async () => {
    await withNeedTestFlag(undefined, async () => {
      const complete = seamOf(labels('partial', 'relevant'));
      const verdict = await verifier.verifyNotes({ prompt: 'p', notes: [note('a'), note('b')], complete });
      assert.equal(verdict.outcome, 'verified');
      assert.deepEqual(verdict.keepIds, ['b'], 'position 1 (partial) withholds a; position 2 (relevant) keeps b');
      assert.deepEqual(verdict.withheldIds, ['a']);
      assert.deepEqual(verifier.VERIFIER_KEEP_LABELS, ['relevant'], 'still a single-label keep set');
      assert.equal(verifier.VERIFIER_KEEP_MAX, 1);
    });
  });
});

// The verifier grades a note whose render carries a `newer:` line. One currency rule is added to
// the rubric: a note whose `newer:` line contradicts the claim the turn depends on is NOT relevant. The
// rule maps "stale" onto the EXISTING label vocabulary (`stale_or_wrong` — "bears on the prompt but is
// outdated or contradicted"), so no label is added. The test pins both halves: the card CARRIES the `newer:`
// line verbatim (the render reaches the verifier), and the SHIPPED system prompt STATES the rule.
describe('the verifier grades a note\'s newer: line as currency', () => {
  // The render: a derived-document note whose newest claim is a `newer:` line.
  // Synthetic fixture: the database name, sizes, host stem and timestamp are invented.
  const superseded = {
    id: 'derived-core',
    kind: 'note',
    provenance: 'derived-document',
    summary: '01-01 plan; sample.db 42 GB SUPERSEDED',
    newer_lines: [{ entity: 'sample.db', display: '1.5 GB', asOf: '2024-02-03T04:05:06Z', stem: 'sample-host' }],
  };
  const NEWER_LINE = '  newer: sample.db 1.5 GB as of 2024-02-03 (sample-host)';

  it('the card carries the note\'s newer: line verbatim — and the SYSTEM prompt states the currency rule', async () => {
    // Half 1 (the card): the verifier grades the DELIVERED render, so the `newer:` line is present
    // verbatim in the note text and in the assembled user content. This half already passed before v5 —
    // the verifier has graded the render since that rule — and is recorded here so a regression is caught.
    assert.equal(verifier.noteTextForVerifier(superseded).includes(NEWER_LINE), true, 'the delivered render carries the newer: line');
    const content = verifier.buildUserContent({ prompt: 'what size is sample.db?', contextTail: null, notes: [superseded] });
    assert.equal(content.includes(NEWER_LINE), true, 'the user content carries the newer: line verbatim');

    // Half 2 (the rubric): the v5 system prompt states the currency rule. This half FAILED before v5 — the
    // v4 prompt carried no currency rule. The version flag selects it; the source default stays v4 for now.
    assert.equal(typeof verifier.VERIFIER_CURRENCY_RULE, 'string', 'the rule is an exported constant');
    assert.equal(verifier.VERIFIER_CURRENCY_RULE.length > 0, true);
    await withPromptVersionFlag('5', async () => {
      assert.equal(verifier.VERIFIER_SYSTEM_V5.includes(verifier.VERIFIER_CURRENCY_RULE), true, 'the v5 prompt carries the rule');
      assert.equal(verifier.verifierSystemPrompt().includes(verifier.VERIFIER_CURRENCY_RULE), true, 'and so does the per-call prompt');
      // The prompt NAMES the `newer:` line, so the rule is actionable…
      assert.equal(verifier.VERIFIER_SYSTEM_V5.includes('newer:'), true, 'the rule names the newer: line');
    });
    // …and maps "stale" onto the EXISTING non-relevant label whose definition fits; no label is invented.
    assert.equal(verifier.VERIFIER_CURRENCY_RULE.includes('stale_or_wrong'), true, 'stale maps to the existing stale_or_wrong label');
    for (const label of ['relevant', 'partial', 'irrelevant', 'stale_or_wrong']) {
      assert.equal(rubric.RELEVANCE_LABELS.includes(label), true, `${label} is an existing label`);
    }
  });
});

// ── the stale-fact-miss check ───────────────────────────────────────────
// The need test and the currency rule are INDEPENDENT rubric paragraphs, so v4 (need test, no currency
// rule) and v5 (currency rule + need test) must BOTH stay reachable byte for byte — the same turns can
// then be measured on v4 vs v5. The seam is `MEMDA_MEMORY_VERIFIER_PROMPT_VERSION`; the SOURCE default is
// `DEFAULT_PROMPT_VERSION` (4 today). The need-test flag still outranks it: OFF is always the v3 text.
describe('the prompt-version seam selects the system text (MEMDA_MEMORY_VERIFIER_PROMPT_VERSION)', () => {
  it('4 selects the v4 system text byte for byte (main\'s pin), without the currency rule', async () => {
    await withNeedTestFlag(undefined, () => withPromptVersionFlag('4', async () => {
      const system = verifier.verifierSystemPrompt();
      assert.equal(sha256(system), V4_PROMPT_SHA, 'the v4 text, byte for byte');
      assert.equal(system, verifier.VERIFIER_SYSTEM_V4);
      assert.equal(system.includes(verifier.VERIFIER_CURRENCY_RULE), false, 'v4 carries no currency rule');
      assert.equal(system.includes(verifier.VERIFIER_NEED_TEST), true, 'v4 carries the need-test paragraph');
      // The seam SENDS the selected text, not just exposes it.
      const complete = seamOf(labels('relevant'));
      await verifier.verifyNotes({ prompt: 'p', notes: [note('a')], complete });
      assert.equal(complete.seen[0].system, system, 'the call carries the selected v4 text');
      assert.equal(verifier.VERIFIER_PROMPT_VERSION, 4, 'the reported version reflects the selection');
    }));
  });

  it('5 selects the v5 system text — the currency rule rides immediately before the need test', async () => {
    await withNeedTestFlag(undefined, () => withPromptVersionFlag('5', async () => {
      const system = verifier.verifierSystemPrompt();
      assert.equal(sha256(system), V5_PROMPT_SHA, 'the v5 text, byte for byte');
      assert.equal(system, verifier.VERIFIER_SYSTEM_V5);
      assert.equal(system.includes(verifier.VERIFIER_CURRENCY_RULE), true, 'v5 carries the currency rule');
      assert.equal(system.includes(verifier.VERIFIER_NEED_TEST), true, 'v5 carries the need-test paragraph');
      assert.equal(
        system.indexOf(verifier.VERIFIER_CURRENCY_RULE) < system.indexOf(verifier.VERIFIER_NEED_TEST),
        true,
        'the currency rule sits before the need-test paragraph',
      );
      // The v4 text never drifts into the v5 text: v4 lacks the currency rule.
      assert.equal(verifier.VERIFIER_SYSTEM_V4.includes(verifier.VERIFIER_CURRENCY_RULE), false);
      assert.equal(verifier.VERIFIER_PROMPT_VERSION, 5);
    }));
  });

  it('unset reports and sends the SOURCE default — DEFAULT_PROMPT_VERSION is the ONE flip line', async () => {
    await withNeedTestFlag(undefined, () => withPromptVersionFlag(undefined, async () => {
      // The FLIP: change this literal (and the source `DEFAULT_PROMPT_VERSION`). 4 -> 6 on 2026-12-06.
      assert.equal(verifier.DEFAULT_PROMPT_VERSION, 6, 'the source default — the one line a flip edits');
      assert.equal(verifier.VERIFIER_PROMPT_VERSION, verifier.DEFAULT_PROMPT_VERSION, 'unset reports the default');
      assert.equal(verifier.verifierSystemPrompt(), verifier.VERIFIER_SYSTEM, 'unset sends the default text');
    }));
  });

  it('an unknown value falls back to the source default', async () => {
    await withNeedTestFlag(undefined, () => withPromptVersionFlag('banana', async () => {
      assert.equal(verifier.VERIFIER_PROMPT_VERSION, verifier.DEFAULT_PROMPT_VERSION);
      assert.equal(verifier.verifierSystemPrompt(), verifier.VERIFIER_SYSTEM);
    }));
  });

  it('the need-test flag still outranks the version flag: OFF is the v3 text, whatever the version', async () => {
    await withNeedTestFlag('0', () => withPromptVersionFlag('5', async () => {
      assert.equal(verifier.verifierSystemPrompt(), verifier.VERIFIER_SYSTEM_V3, 'need-test OFF wins');
      assert.equal(verifier.VERIFIER_PROMPT_VERSION, 3);
    }));
  });
});

// v6: the default need test drops ONE sentence — "When the prompt is
// self-contained …, most notes are partial." — which turned long, fully specified prompts into
// all-partial cards.
describe('v6: the default need test has no self-contained sentence (verifier-partial-keep)', () => {
  const SENTENCE = 'When the prompt is self-contained (its instructions, data and\n'
    + 'constraints are all shown), most notes are partial.';

  it('unset sends the v6 text — the need test WITHOUT the self-contained sentence', async () => {
    await withNeedTestFlag(undefined, () => withPromptVersionFlag(undefined, async () => {
      const complete = seamOf(labels('relevant'));
      await verifier.verifyNotes({ prompt: 'p', notes: [note('a')], complete });
      const system = complete.seen[0].system;
      assert.equal(sha256(system), V6_PROMPT_SHA, 'the measured v6 text, byte for byte');
      assert.equal(system.includes(SENTENCE), false, 'the self-contained sentence is gone');
      assert.equal(system.includes('most notes are partial'), false);
      assert.equal(system.includes(verifier.VERIFIER_NEED_TEST_V6), true, 'the rest of the need test stays');
      assert.equal(system.includes(verifier.VERIFIER_CURRENCY_RULE), false, 'v6 carries no currency rule');
      assert.equal(verifier.VERIFIER_PROMPT_VERSION, 6);
    }));
  });

  it('v6 is exactly v4 minus that one sentence — nothing else in the text moves', () => {
    assert.equal(verifier.VERIFIER_SELF_CONTAINED_SENTENCE, SENTENCE);
    assert.equal(verifier.VERIFIER_NEED_TEST, `${verifier.VERIFIER_NEED_TEST_V6} ${SENTENCE}`);
    assert.equal(verifier.VERIFIER_SYSTEM_V4.replace(` ${SENTENCE}`, ''), verifier.VERIFIER_SYSTEM_V6);
  });

  it('=4 is the kill switch back to the previous default, byte for byte', async () => {
    await withNeedTestFlag(undefined, () => withPromptVersionFlag('4', async () => {
      const complete = seamOf(labels('relevant'));
      await verifier.verifyNotes({ prompt: 'p', notes: [note('a')], complete });
      assert.equal(sha256(complete.seen[0].system), V4_PROMPT_SHA);
      assert.equal(complete.seen[0].system.includes(SENTENCE), true);
    }));
  });

  it('=6 selects v6 explicitly; v3 and v5 texts are unchanged by the v6 change', async () => {
    await withNeedTestFlag(undefined, () => withPromptVersionFlag('6', async () => {
      assert.equal(verifier.verifierSystemPrompt(), verifier.VERIFIER_SYSTEM_V6);
      assert.equal(verifier.VERIFIER_PROMPT_VERSION, 6);
    }));
    assert.equal(sha256(verifier.VERIFIER_SYSTEM_V5), V5_PROMPT_SHA);
    assert.equal(sha256(verifier.VERIFIER_SYSTEM_V3), 'c8ab16bc96a33998f87d1a8a844bbee10f5b442c4a1cc500e38b4f2e64f1eb4a');
  });

  it('the keep rule is unchanged — only `relevant` is kept, `partial` is still withheld', async () => {
    assert.deepEqual([...verifier.VERIFIER_KEEP_LABELS], ['relevant']);
    assert.equal(verifier.VERIFIER_KEEP_MAX, 1);
    await withNeedTestFlag(undefined, () => withPromptVersionFlag(undefined, async () => {
      const verdict = await verifier.verifyNotes({
        prompt: 'p', notes: [note('a'), note('b')], complete: seamOf(labels('partial', 'relevant')),
      });
      assert.deepEqual(verdict.keepIds, ['b']);
      assert.deepEqual(verdict.withheldIds, ['a']);
    }));
  });
});

describe('the input builder and the shadow-id contract', () => {
  it('the user content is the layout: bounded context, then the prompt, then the POSITIONED candidates', () => {
    const content = verifier.buildUserContent({
      prompt: 'restart when you are ready',
      contextTail: 'user: earlier turn',
      notes: [note('a', { summary: 'the restart rule' }), note('b')],
    });
    assert.equal(content, [
      'RECENT CONTEXT (oldest first):',
      'user: earlier turn',
      '',
      'PROMPT:',
      'restart when you are ready',
      '',
      'NOTES:',
      '[1] - [a r1] note: the restart rule',
      '  scope: unknown; sources: none',
      '[2] - [b r1] note: summary-b',
      '  scope: unknown; sources: none',
    ].join('\n'));
    // v3: the position `[n]` is what the ANSWER maps back to (the answer is positional). The note
    // text is the DELIVERED record, so the record's own `[<id> r<n>] …` prefix is part of the text.
    assert.equal(content.includes('[1] - [a r1]'), true, 'position 1 precedes the delivered record');
    assert.equal(content.includes('summary-b'), true, 'position 2 is note [2]');
    assert.equal(content.includes('"id"'), false);
    assert.equal(
      verifier.buildUserContent({ prompt: 'p', contextTail: null, notes: [] }).includes('(none)'),
      true,
      'no tail and no candidate are both spelled out, never left blank',
    );
  });

  it('positions are 1-based, contiguous and in the caller\'s rank order', () => {
    const notes = [note('uuid-one', { summary: 'first' }), note('uuid-two', { summary: 'second' }), note('uuid-three', { summary: 'third' })];
    const content = verifier.buildUserContent({ prompt: 'p', contextTail: null, notes });
    assert.match(content, /\[1\] - \[uuid-one r1\] note: first/);
    assert.match(content, /\[2\] - \[uuid-two r1\] note: second/);
    assert.match(content, /\[3\] - \[uuid-three r1\] note: third/);
    // The note text is the delivered record, whose own `[<id> r<n>]` prefix is part of the text —
    // the POSITION `[n]` is still what the answer maps back to, never the id inside the record.

    // A malformed candidate (no id) gets NO position, and the real note's position stays contiguous [1].
    const withGap = verifier.buildUserContent({
      prompt: 'p', contextTail: null, notes: [{ summary: 'no id here' }, note('x', { summary: 'real' })],
    });
    assert.match(withGap, /\[1\] - \[x r1\] note: real/);
    assert.equal(withGap.includes('no id here'), false, 'a candidate with no id takes no position');
  });

  it('the note text is the DELIVERED record: the whole assertion for an owner note, else summary + why/how', () => {
    assert.equal(
      verifier.noteTextForVerifier({ id: 'a', owner_assertion: true, body: 'the whole body', summary: 'short' }),
      '- [a r1] note (owner assertion):\n  the whole body\n  scope: unknown; sources: none',
      'an owner assertion renders the whole canonical body',
    );
    assert.equal(
      verifier.noteTextForVerifier({ id: 'a', summary: 'short', body: 'body' }),
      '- [a r1] note: short\n  scope: unknown; sources: none',
      'a non-owner note renders its summary — a stored body is not the delivered text',
    );
    assert.equal(
      verifier.noteTextForVerifier({ id: 'a', summary: 's', why: 'w', how_to_apply: 'h' }),
      '- [a r1] note: s\n  why: w\n  how_to_apply: h\n  scope: unknown; sources: none',
    );
    // The record itself bounds the summary (MAX_SUMMARY 240), so the delivered text stays under the 600 cut.
    assert.ok(verifier.noteTextForVerifier({ id: 'a', summary: 'x'.repeat(900) }).length <= verifier.NOTE_TEXT_MAX);
  });

  it('noteTextForVerifier is EXACTLY deliveredNoteText cut at NOTE_TEXT_MAX, for every note kind', () => {
    // The three shapes the recall path delivers: an owner assertion (whole escaped body), a native derived
    // document (summary + why/how), and a plain agent note (summary). For each, the card text is the one
    // delivered renderer — never `noteTextFromRow`'s longer row text.
    const fixtures = [
      { name: 'owner assertion', note: { id: 'own', owner_assertion: true, body: 'the restart rule', summary: 'ignored summary' } },
      { name: 'derived document', note: { id: 'doc', kind: 'note', provenance: 'derived-document', summary: 'a derived summary', why: 'why it matters', how_to_apply: 'how to use it' } },
      { name: 'agent note', note: { id: 'agent', kind: 'note', summary: 'a plain agent note' } },
      // A delivered record that EXCEEDS the card bound: the slice is what bounds the card, so this case
      // proves the equality holds above the cut too (an owner body of 1,800 chars).
      { name: 'long owner assertion (over the cut)', note: { id: 'long', owner_assertion: true, body: 'x'.repeat(1800) } },
    ];
    for (const { name, note } of fixtures) {
      const delivered = deliveredNoteText(note);
      assert.equal(
        verifier.noteTextForVerifier(note),
        delivered.slice(0, verifier.NOTE_TEXT_MAX),
        `${name}: the card text is the delivered record, cut at NOTE_TEXT_MAX`,
      );
    }
    // The over-cut fixture really is over the cut (so the slice is not a no-op there).
    assert.ok(deliveredNoteText(fixtures[3].note).length > verifier.NOTE_TEXT_MAX, 'the long fixture exceeds the bound');
    assert.equal(verifier.noteTextForVerifier(fixtures[3].note).length, verifier.NOTE_TEXT_MAX);
  });

  it('applyVerifier passes a turn through untouched when no verifier applies to it', async () => {
    const notes = [note('a'), note('b')];
    const explicit = await verifier.applyVerifier({
      surface: 'explicit', notes, prompt: 'p', shadowIds: ['hold-1'],
      complete: async () => { throw new Error('never called'); },
    });
    assert.equal(explicit.kept, notes, 'the caller\'s own array, byte for byte');
    assert.deepEqual(explicit.shadowIds, ['hold-1']);
    assert.equal(explicit.withheldEmpty, false);
    assert.equal(explicit.verdict, null);

    const noSeam = await verifier.applyVerifier({ surface: 'automatic', notes, prompt: 'p', complete: null });
    assert.equal(noSeam.kept, notes);
    assert.equal(noSeam.shadowIds, null);
    const noCandidates = await verifier.applyVerifier({
      surface: 'automatic', notes: [], prompt: 'p', complete: async () => ANSWER({ labels: [] }),
    });
    assert.deepEqual(noCandidates.kept, []);
    assert.equal(noCandidates.shadowIds, null);
  });

  it('a verifier turn injects only the best-ranked keep (k=1) and unions the rest as shadow ids', async () => {
    const notes = [note('a'), note('b'), note('c'), note('d'), note('e'), note('f')];
    const gate = await verifier.applyVerifier({
      surface: 'automatic',
      notes,
      prompt: 'p',
      shadowIds: ['hold-1', 'b'],
      complete: seamOf(labels(
        'irrelevant', 'partial', 'relevant', 'relevant', 'relevant', 'relevant',
      )),
    });
    // k = 1 — only the FIRST kept note in rank order is injected.
    assert.deepEqual(gate.kept.map((entry) => entry.id), ['c']);
    // The other labelled keeps (d, e, f) join the withheld ids, so the live judge still labels them; the
    // union is bounded to the planner's MAX_SHADOW_IDS.
    assert.deepEqual(gate.shadowIds, ['hold-1', 'b', 'a', 'd', 'e'], 'bounded to the planner\'s MAX_SHADOW_IDS');
    assert.equal(gate.shadowIds.length <= planner.MAX_SHADOW_IDS, true);
    assert.equal(gate.withheldEmpty, false);
    assert.deepEqual(gate.withheldIds, ['a', 'b', 'd', 'e', 'f']);

    // `withheldIds` is built in the NOTES' RANK ORDER, so
    // the MAX_SHADOW_IDS bound can never cut a note the verifier labelled `relevant`. Before the fix the
    // beyond-cap keeps were appended LAST, and this exact card lost its relevant keep `k2` to the bound.
    const rankOrder = await verifier.applyVerifier({
      surface: 'automatic',
      notes: [note('k1'), note('w1'), note('k2'), note('w2'), note('w3'), note('w4'), note('w5')],
      prompt: 'p',
      complete: seamOf(labels(
        // Positions follow the NOTES' rank order (k1, w1, k2, w2, …), not the old id->label pair order.
        'relevant', 'irrelevant', 'relevant', 'irrelevant', 'irrelevant', 'irrelevant', 'irrelevant',
      )),
    });
    assert.deepEqual(rankOrder.kept.map((entry) => entry.id), ['k1']);
    assert.deepEqual(rankOrder.withheldIds, ['w1', 'k2', 'w2', 'w3', 'w4', 'w5'], 'rank order, keep interleaved');
    assert.deepEqual(rankOrder.shadowIds, ['w1', 'k2', 'w2', 'w3', 'w4'],
      'the bound keeps the relevant keep `k2`, not the trailing withheld ids');

    const emptied = await verifier.applyVerifier({
      surface: 'automatic',
      notes: [note('a'), note('b')],
      prompt: 'p',
      complete: seamOf(labels('partial', 'irrelevant')),
    });
    assert.deepEqual(emptied.kept, []);
    assert.equal(emptied.withheldEmpty, true, 'the fail-closed turn says verifier_withheld');
    assert.deepEqual(emptied.shadowIds, ['a', 'b']);
    assert.equal(emptied.verdict.outcome, 'verified');
  });

  it('one log line per verified turn, closed outcome and counts only — no id, no text', async () => {
    const lines = await catchLog(async () => {
      await verifier.applyVerifier({
        surface: 'automatic',
        notes: [note('a'), note('b'), note('c')],
        prompt: 'p',
        complete: seamOf(labels('relevant', 'partial', 'irrelevant')),
      });
    });
    assert.equal(lines.length, 1);
    assert.match(lines[0], /^\[memory-verifier\] outcome=verified ms=\d+ kept=1 withheld=2$/);
    assert.equal(lines[0].includes('a'), false, 'no id ever rides the line');

    const silent = await catchLog(async () => {
      await verifier.applyVerifier({ surface: 'explicit', notes: [note('a')], prompt: 'p', complete: null });
    });
    assert.deepEqual(silent, [], 'a turn nothing verified logs nothing');
  });

  // The standing rule skips a stood-down note BEFORE the verifier ever sees it, so without this input
  // the id can never earn a new verdict. `standingWithheldIds` carries those skips into the SAME shadow
  // union, appended LAST and inside the SAME bound, and the early-return path unions them too — so a
  // turn whose every candidate was stood down still records a shadow row.
  describe('the standing rule\'s skips join the shadow union', () => {
    it('the standing ids are appended after the verifier\'s own withheld ids, inside the bound', async () => {
      const out = await verifier.applyVerifier({
        surface: 'automatic',
        notes: [note('k1'), note('w1'), note('k2')],
        prompt: 'p',
        shadowIds: ['hold-1'],
        standingWithheldIds: ['std-1', 'std-2'],
        complete: seamOf(labels('relevant', 'irrelevant', 'relevant')),
      });
      assert.deepEqual(out.kept.map((entry) => entry.id), ['k1']);
      assert.deepEqual(out.withheldIds, ['w1', 'k2']);
      assert.deepEqual(out.shadowIds, ['hold-1', 'w1', 'k2', 'std-1', 'std-2'],
        'prior, then the verifier\'s withheld ids, then the standing ids');
    });

    it('50 standing ids never exceed MAX_SHADOW_IDS with an empty prior', async () => {
      const many = Array.from({ length: 50 }, (_, index) => `std-${index}`);
      const early = await verifier.applyVerifier({
        surface: 'automatic', notes: [], prompt: 'p', complete: null, standingWithheldIds: many,
      });
      assert.equal(early.shadowIds.length, planner.MAX_SHADOW_IDS);
      assert.deepEqual(early.shadowIds, ['std-0', 'std-1', 'std-2', 'std-3', 'std-4']);

      // On a real verifier turn the bound is the SAME: the verifier's own withheld ids and the prior
      // keep priority, and the standing ids fill only what is left.
      const ran = await verifier.applyVerifier({
        surface: 'automatic', notes: [note('a'), note('b')], prompt: 'p',
        shadowIds: ['hold-1'], standingWithheldIds: many,
        complete: seamOf(labels('relevant', 'irrelevant')),
      });
      assert.equal(ran.shadowIds.length, planner.MAX_SHADOW_IDS);
      assert.deepEqual(ran.shadowIds, ['hold-1', 'b', 'std-0', 'std-1', 'std-2']);
    });

    it('an all-stood-down turn (no notes) still reports the standing ids', async () => {
      const out = await verifier.applyVerifier({
        surface: 'automatic', notes: [], prompt: 'p', complete: null,
        standingWithheldIds: ['std-1', 'std-2'],
      });
      assert.deepEqual(out.kept, []);
      assert.equal(out.withheldEmpty, false);
      assert.deepEqual(out.shadowIds, ['std-1', 'std-2'], 'a turn with no candidates still shadow-grades');
    });

    it('an absent or null standingWithheldIds is today\'s behaviour, byte for byte', async () => {
      const notes = [note('a'), note('b')];
      // Compared field by field: the verdict carries a measured `ms`, so the whole object is not stable.
      const call = (extra) => verifier.applyVerifier({
        surface: 'automatic', notes, prompt: 'p', shadowIds: ['hold-1'],
        complete: seamOf(labels('relevant', 'irrelevant')), ...extra,
      });
      const absent = await call({});
      const nulled = await call({ standingWithheldIds: null });
      for (const out of [absent, nulled]) {
        assert.deepEqual(out.kept.map((entry) => entry.id), ['a']);
        assert.deepEqual(out.shadowIds, ['hold-1', 'b']);
        assert.deepEqual(out.withheldIds, ['b']);
        assert.equal(out.withheldEmpty, false);
        assert.equal(out.verdict.outcome, 'verified');
      }

      // The early return is unchanged too: no prior and no standing ids is still `null`.
      const bare = await verifier.applyVerifier({ surface: 'automatic', notes: [], prompt: 'p', complete: null });
      assert.equal(bare.shadowIds, null);
    });
  });
});

// ── the verifier card and the k = 1 keep rule ─────────────────────────────────
// The selector rule: the verifier judges a card of VERIFIER_CARD_SIZE candidates and only the
// best-ranked keep is injected (VERIFIER_KEEP_MAX = 1). The prompt text is unchanged, so its version
// stays 2.
describe('the card size and the k = 1 keep rule', () => {
  it('pins the card size, the keep cap and the positional (v3) prompt version', () => {
    assert.equal(verifier.VERIFIER_CARD_SIZE, 10);
    assert.equal(verifier.VERIFIER_KEEP_MAX, 1);
    assert.equal(verifier.VERIFIER_PROMPT_VERSION, verifier.DEFAULT_PROMPT_VERSION, 'the selected version is the source default here');
    // The card is bounded by the recall wire's own MAX_LIMIT (lib/agent-memory-tools.js `MAX_LIMIT` = 10):
    // a leg cannot be asked for more than the contract can return.
    assert.equal(verifier.VERIFIER_CARD_SIZE <= 10, true);
  });

  it('recallLegLimit asks a verifying turn for a full card and leaves every other caller alone', () => {
    const seam = () => {};
    // A turn that verifies: the automatic surface, the flag on and a model seam wired.
    assert.equal(
      verifier.recallLegLimit({ surface: 'automatic', complete: seam, requested: 5 }),
      verifier.VERIFIER_CARD_SIZE,
    );
    assert.equal(verifier.recallLegLimit({ surface: 'automatic', complete: seam, requested: 3 }), 10);
    // Every pass-through keeps its OWN requested limit byte for byte.
    assert.equal(verifier.recallLegLimit({ surface: 'explicit', complete: seam, requested: 5 }), 5);
    assert.equal(verifier.recallLegLimit({ surface: 'automatic', complete: null, requested: 5 }), 5);
    assert.equal(verifier.recallLegLimit({ surface: null, complete: seam, requested: 2 }), 2);
    assert.equal(verifier.recallLegLimit({ requested: 7 }), 7);
  });

  it('applyVerifier injects nothing on a timeout — every candidate is shadowed (fail closed)', async () => {
    const notes = [note('a'), note('b')];
    const complete = (options) => new Promise((resolve) => {
      options.signal.addEventListener('abort', () => resolve(ANSWER({ labels: ['relevant'] })), { once: true });
    });
    const out = await verifier.applyVerifier({ surface: 'automatic', notes, prompt: 'p', remainingMs: 450, complete });
    assert.deepEqual(out.kept, []);
    assert.equal(out.withheldEmpty, true);
    assert.deepEqual(out.shadowIds, ['a', 'b']);
    assert.equal(out.verdict.outcome, 'verifier_timeout');
  });

  it('applyVerifier injects nothing on a provider error — every candidate is shadowed (fail closed)', async () => {
    const out = await verifier.applyVerifier({
      surface: 'automatic',
      notes: [note('a')],
      prompt: 'p',
      complete: async () => { throw new Error('provider down'); },
    });
    assert.deepEqual(out.kept, []);
    assert.equal(out.withheldEmpty, true);
    assert.deepEqual(out.shadowIds, ['a']);
    assert.equal(out.verdict.outcome, 'verifier_error');
  });
});

//
// The verifier runs LAST in `executeRecall`, so its window used to be whatever a slow planner and legs
// left — sometimes under VERIFIER_MIN_MS, and the turn then injected nothing. V = VERIFIER_SLOT_MS
// (a fixed verifier worst case plus an offset) is reserved from the caller's window BEFORE the
// planner starts. The reservation must be taken for exactly the turns that COULD call the model, and
// `verifiesTurn` is the one predicate both `verifierSlotMs` and `applyVerifier` read, so the two can
// never drift about which turns those are.
describe('the verifier\'s own slot in the caller window', () => {
  it('V on a turn that would call the model, 0 for every pass-through condition', async () => {
    await withFlag(undefined, async () => {
      assert.equal(verifier.VERIFIER_SLOT_MS, 1152, 'V is the reserved verifier slot');
      assert.equal(verifier.verifierSlotMs({ surface: 'automatic', complete: () => {} }), 1152);
      // Each pass-through condition, one at a time.
      assert.equal(verifier.verifierSlotMs({ surface: 'automatic', complete: null }), 0, 'no model seam, no call');
      assert.equal(verifier.verifierSlotMs({ surface: 'explicit', complete: () => {} }), 0, 'an explicit caller never verifies');
      assert.equal(verifier.verifierSlotMs({ surface: 'unknown', complete: () => {} }), 0);
      assert.equal(verifier.verifierSlotMs({ complete: () => {} }), 0, 'no surface at all is not automatic');
      assert.equal(verifier.verifierSlotMs({}), 0);
    });
    await withFlag('0', async () => {
      assert.equal(verifier.verifierSlotMs({ surface: 'automatic', complete: () => {} }), 0, 'the flag off makes no call at all');
    });
    // A turn with NO candidates still reserves V: candidates are only known after the legs run, and the
    // slot is a RESERVATION, not a cost (`verifiesTurn` deliberately never looks at the notes).
    await withFlag(undefined, async () => {
      const quiet = seamOf(labels());
      assert.equal(verifier.verifierSlotMs({ surface: 'automatic', complete: quiet }), 1152);
    });
  });

  it('the slot and applyVerifier read the SAME predicate, so they cannot disagree', async () => {
    const notes = [note('a')];
    const cases = [
      { label: 'automatic + seam', input: { surface: 'automatic', complete: seamOf(labels('relevant')) }, calls: true },
      { label: 'automatic, no seam', input: { surface: 'automatic', complete: null }, calls: false },
      { label: 'explicit + seam', input: { surface: 'explicit', complete: seamOf(labels('relevant')) }, calls: false },
      // No candidates: the slot is still RESERVED (decided before the legs), but nothing is called.
      { label: 'automatic + seam, no candidates', input: { surface: 'automatic', complete: seamOf(labels()), notes: [] }, calls: false, slot: 1152 },
    ];
    await withFlag(undefined, async () => {
      await catchLog(async () => {
        for (const c of cases) {
          const slot = verifier.verifierSlotMs({ surface: c.input.surface, complete: c.input.complete });
          const out = await verifier.applyVerifier({
            prompt: 'p', notes: c.input.notes === undefined ? notes : c.input.notes, ...c.input,
          });
          assert.equal(slot, c.slot === undefined ? (c.calls ? 1152 : 0) : c.slot, `${c.label}: the slot`);
          assert.equal(out.verdict !== null, c.calls, `${c.label}: applyVerifier called the model?`);
        }
      });
    });
    await withFlag('0', async () => {
      const seam = seamOf(labels('relevant'));
      const out = await verifier.applyVerifier({ surface: 'automatic', notes, prompt: 'p', complete: seam });
      assert.equal(verifier.verifierSlotMs({ surface: 'automatic', complete: seam }), 0);
      assert.equal(out.verdict, null, 'flag off: the same turn is a pass-through for both');
      assert.equal(seam.seen.length, 0, 'and the model is never called');
    });
  });
});

// ── the tool-layer halves that need no brain DB ─────────
// Folded here from a retired recall unit file. Its
// depth + source pins now live beside the store they read them from
// (tests-integration/agent-memory-recall-planner.test.js); the two describes below are the CARD wiring
// and the PROVENANCE pass-through, both TRUE UNIT tests — injected seams and a stubbed recall dep,
// never a brain DB, never a port.

const FIXTURE_SESSION = 'ctm-fixture-session-recall';
const FIXTURE_REPO = '/repo/fixture/recall';

function fixtureScopeRow() {
  return {
    ok: true, session_id: FIXTURE_SESSION, provider_session_id: `${FIXTURE_SESSION}-provider`,
    repository_id: FIXTURE_REPO, process_generation: 1, client: 'claude',
  };
}

function fixtureNote(id, extra = {}) {
  return { id, revision: `rev-${id}`, kind: 'preference', scope: { kind: 'repository', id: FIXTURE_REPO }, sources: [], ...extra };
}

function fixtureBriefingFormat({ notes = [] } = {}) {
  const ids = notes.map((entry) => entry.id);
  return { text: ids.map((id) => `NOTE:${id}`).join('\n'), included_ids: ids, omitted_count: 0 };
}

// The executeRecall dep bundle: a stubbed local store and scope resolver, no read-through. The verifier
// seam is injected only when a case asks for it.
function fixtureMakeDeps({ local = null, briefing = fixtureBriefingFormat, verifyComplete = null } = {}) {
  const counts = { localArgs: [] };
  const deps = {
    ctmContextClient: { agentMemoryScope: async () => fixtureScopeRow() },
    recall: {
      recallAgentMemory: async (args) => {
        counts.localArgs.push(args);
        return typeof local === 'function'
          ? local(args)
          : { status: 'ok', notes: [fixtureNote('local-1')], diagnostics: [], observation: null };
      },
    },
    briefing: { format: briefing },
  };
  if (typeof verifyComplete === 'function') deps.verifyComplete = verifyComplete;
  return { deps, counts };
}

const fixtureRecall = (deps, args = {}, surface = 'automatic') => tools.executeRecall(
  deps,
  { parent_agent_session_id: FIXTURE_SESSION, query: 'which indentation style do I prefer', ...args },
  surface === 'automatic' ? { memoryTelemetry: { surface: 'automatic' } } : {},
);

const fixtureVerifierSeam = () => async () => ({ content: JSON.stringify({ labels: [] }) });

describe('the verifier card on the automatic surface', () => {
  it('a verifying automatic turn asks the recall legs for VERIFIER_CARD_SIZE (10)', async () => {
    const { deps, counts } = fixtureMakeDeps({ verifyComplete: fixtureVerifierSeam() });
    await fixtureRecall(deps, { limit: 5 }, 'automatic');
    assert.equal(counts.localArgs.length >= 1, true);
    for (const args of counts.localArgs) {
      assert.equal(args.limit, verifier.VERIFIER_CARD_SIZE, 'the legs read the verifier card');
    }
    assert.equal(verifier.VERIFIER_CARD_SIZE, 10);
  });

  it('every non-verifying caller keeps its own limit byte for byte', async () => {
    // An explicit caller: no verifier, the caller's own limit.
    const explicit = fixtureMakeDeps({ verifyComplete: fixtureVerifierSeam() });
    await fixtureRecall(explicit.deps, { limit: 3 }, 'explicit');
    assert.equal(explicit.counts.localArgs[0].limit, 3);

    // An automatic turn with no model seam wired (an older wiring) is a pass-through too.
    const noSeam = fixtureMakeDeps();
    await fixtureRecall(noSeam.deps, { limit: 3 }, 'automatic');
    assert.equal(noSeam.counts.localArgs[0].limit, 3);
    assert.equal(verifier.recallLegLimit({ surface: 'automatic', complete: null, requested: 3 }), 3);

    // A caller that named no limit keeps the tool's own default.
    const dflt = fixtureMakeDeps({ verifyComplete: fixtureVerifierSeam() });
    await fixtureRecall(dflt.deps, {}, 'explicit');
    assert.equal(dflt.counts.localArgs[0].limit, tools.DEFAULT_LIMIT === undefined ? 5 : tools.DEFAULT_LIMIT);
  });
});

describe('the retrieval provenance survives the tool layer', () => {
  const provenance = { leg: 'planned', query_index: 1, query: 'second query', query_rank: 3 };

  it('a rendered note keeps its recall_provenance on the tool output', async () => {
    const { deps } = fixtureMakeDeps({
      local: () => ({
        status: 'ok',
        notes: [fixtureNote('n1', { recall_provenance: provenance })],
        diagnostics: [],
        observation: null,
      }),
    });
    const out = await fixtureRecall(deps, { limit: 5 }, 'explicit');
    assert.equal(out.status, 'ok');
    const delivered = out.notes.find((entry) => entry.id === 'n1');
    assert.deepEqual(delivered.recall_provenance, provenance);
  });

  it('a note the renderer did NOT deliver still reports it (the content-free identity carries it)', async () => {
    // The briefing delivers nothing, so the owner-assertion note is returned content-free.
    const { deps } = fixtureMakeDeps({
      local: () => ({
        status: 'ok',
        notes: [fixtureNote('n2', { owner_assertion: true, body: 'the whole body', recall_provenance: provenance })],
        diagnostics: [],
        observation: null,
      }),
      briefing: () => ({ text: '', included_ids: [], omitted_count: 1 }),
    });
    const out = await fixtureRecall(deps, { limit: 5 }, 'explicit');
    const contentFree = out.notes.find((entry) => entry.id === 'n2');
    assert.deepEqual(contentFree.recall_provenance, provenance);
    assert.equal('body' in contentFree, false, 'the content-free identity never carries the content');
  });
});

// The verifier labels EVERY candidate (relevant/partial/irrelevant/stale_or_wrong) and keeps only the
// `relevant` ones, but until now it parsed the label Map and threw it away — the ledger could not tell
// which label a WITHHELD note earned. `verifyNotes` now returns `labels: [{id, label}]` in the order the
// notes were shown, so a turn that injected nothing (ledger row `arm='shadow'`, `notice_chars=0`) can
// still be attributed from one row. The `[memory-verifier]` log line stays BYTE-IDENTICAL — counts
// only, never an id or a label (in the module): the labels ride the RESULT, never the log.
describe('the verifier returns its per-note labels in the shown order', () => {
  it('applyVerifier returns verdict.labels deep-equal to the notes\' shown order', async () => {
    const complete = seamOf(labels('irrelevant', 'relevant'));
    const out = await verifier.applyVerifier({
      surface: 'automatic', notes: [note('n1'), note('n2')], prompt: 'p', complete,
    });
    assert.equal(out.verdict.outcome, 'verified');
    assert.deepEqual(out.verdict.labels, [
      { id: 'n1', label: 'irrelevant' },
      { id: 'n2', label: 'relevant' },
    ], 'one {id, label} per shown note, in the caller\'s rank order');
  });

  it('verifyNotes labels every shown note and keeps exactly the relevant ones', async () => {
    const verdict = await verifier.verifyNotes({
      prompt: 'p',
      notes: [note('a'), note('b'), note('c')],
      complete: seamOf(labels('relevant', 'partial', 'stale_or_wrong')),
    });
    assert.deepEqual(verdict.labels, [
      { id: 'a', label: 'relevant' },
      { id: 'b', label: 'partial' },
      { id: 'c', label: 'stale_or_wrong' },
    ], 'every note carries its label, including the withheld ones');
    assert.deepEqual(verdict.keepIds, ['a']);
    assert.deepEqual(verdict.withheldIds, ['b', 'c']);
  });

  it('every fail-closed outcome carries an EMPTY labels array (error/parse/no-room/off)', async () => {
    const thrown = await verifier.verifyNotes({
      prompt: 'p', notes: [note('a')], complete: async () => { throw new Error('down'); },
    });
    assert.equal(thrown.outcome, 'verifier_error');
    assert.deepEqual(thrown.labels, [], 'a provider error labels nothing');

    const unparsed = await verifier.verifyNotes({
      prompt: 'p', notes: [note('a')], complete: seamOf({ content: 'I would show all of them.' }),
    });
    assert.equal(unparsed.outcome, 'verifier_parse');
    assert.deepEqual(unparsed.labels, [], 'an unparseable answer labels nothing');

    const noRoom = await verifier.verifyNotes({ prompt: 'p', notes: [note('a')], remainingMs: 400, complete: seamOf(labels('relevant')) });
    assert.equal(noRoom.outcome, 'verifier_no_room');
    assert.deepEqual(noRoom.labels, [], 'no room labels nothing');

    const off = await withFlag('0', () => verifier.verifyNotes({ prompt: 'p', notes: [note('a')], complete: seamOf(labels('relevant')) }));
    assert.equal(off.outcome, 'verifier_off');
    assert.deepEqual(off.labels, [], 'the flag off ran no verifier');
  });

  it('the [memory-verifier] log line is unchanged with labels present — counts only, no id, no label', async () => {
    const lines = await catchLog(async () => {
      await verifier.applyVerifier({
        surface: 'automatic',
        notes: [note('a'), note('b'), note('c')],
        prompt: 'p',
        complete: seamOf(labels('relevant', 'partial', 'irrelevant')),
      });
    });
    assert.equal(lines.length, 1);
    assert.match(lines[0], /^\[memory-verifier\] outcome=verified ms=\d+ kept=1 withheld=2$/);
    assert.equal(lines[0].includes('a'), false, 'no id ever rides the line');
    assert.equal(lines[0].includes('irrelevant'), false, 'no label ever rides the line');
    assert.equal(lines[0].includes('partial'), false, 'no label ever rides the line');
  });
});

// ── The ONE helper executeRecall calls instead of writing two inline fields ──────────────────
// `lib/agent-memory-tools.js` sits exactly at its 1500-line cap, so the two top-level writes live here
// `shadow_ids` keeps the EXACT key-presence rule the
// inline `if (shadowIds)` had; `verifier_labels` guards `verdict.labels || []` so a labels-less verdict
// can never throw.
describe('recallVerdictFields builds the recall result\'s top-level verdict fields', () => {
  it('writes nothing when there is neither a shadow id list nor a verdict', () => {
    assert.deepEqual(verifier.recallVerdictFields(null, null), {}, 'no keys at all');
    assert.deepEqual(verifier.recallVerdictFields(undefined, undefined), {});
    assert.equal('shadow_ids' in verifier.recallVerdictFields(null, null), false);
  });

  it('writes shadow_ids ONLY for a truthy list, with the SAME reference the inline write carried', () => {
    const ids = ['a', 'b'];
    const out = verifier.recallVerdictFields(ids, null);
    assert.deepEqual(out, { shadow_ids: ['a', 'b'] });
    assert.equal(out.shadow_ids, ids, 'the caller\'s own array is carried, never copied');
    assert.equal('verifier_labels' in out, false, 'no verdict, no labels key');
    // The inline rule was `if (shadowIds)`: an EMPTY array is truthy, so the key was set — pinned here.
    assert.deepEqual(verifier.recallVerdictFields([], null), { shadow_ids: [] });
    // …and a falsy value wrote NO key, exactly as before.
    assert.equal('shadow_ids' in verifier.recallVerdictFields('', null), false);
  });

  it('writes verifier_labels ONLY when a verdict exists, capped at VERIFIER_CARD_SIZE', () => {
    const verdict = { labels: [{ id: 'a', label: 'relevant' }, { id: 'b', label: 'partial' }] };
    assert.deepEqual(verifier.recallVerdictFields(null, verdict), { verifier_labels: verdict.labels });
    const many = { labels: Array.from({ length: 12 }, (_, i) => ({ id: `n${i}`, label: 'relevant' })) };
    const out = verifier.recallVerdictFields(null, many);
    assert.equal(out.verifier_labels.length, verifier.VERIFIER_CARD_SIZE, 'capped at the card size');
    assert.deepEqual(out.verifier_labels, many.labels.slice(0, verifier.VERIFIER_CARD_SIZE));
    assert.equal('shadow_ids' in out, false, 'no shadow ids, no key');
  });

  it('a labels-less verdict yields [] and never throws', () => {
    assert.deepEqual(verifier.recallVerdictFields(null, {}), { verifier_labels: [] });
    assert.deepEqual(verifier.recallVerdictFields(null, { labels: null }), { verifier_labels: [] });
    assert.deepEqual(verifier.recallVerdictFields(null, { labels: undefined }), { verifier_labels: [] });
    assert.deepEqual(verifier.recallVerdictFields(null, { outcome: 'verifier_off' }), { verifier_labels: [] });
  });

  it('carries both fields when both are present', () => {
    const ids = ['x'];
    const verdict = { labels: [{ id: 'x', label: 'relevant' }] };
    assert.deepEqual(verifier.recallVerdictFields(ids, verdict), {
      shadow_ids: ['x'], verifier_labels: [{ id: 'x', label: 'relevant' }],
    });
  });
});

// The verifier's own rank decides which kept note is DELIVERED, not retrieval's first. The v3
// answer is POSITIONAL — one label per note, in display order (`_parseDecisions`) — so it carries no order
// of its own: `verifyNotes` returns `rankIds: []`, never the retrieval order dressed up as a rank, and the
// live path is INERT until the answer schema can carry a rank. The tests below
// drive `applyVerifier` through the injected `verify` verdict seam — the seam this needs — so the
// ordering + cap + shadow-union path is exercised, and pin every rank-less case to today's order.
describe('deliver the verifier\'s best kept note', () => {
  it('orderByVerifierRank: ranked ids first in rank order, the rest in retrieval order — and never mutates', () => {
    const input = [note('n1'), note('n2'), note('n3')];
    const out = verifier.orderByVerifierRank(input, ['n3', 'n1']);
    assert.deepEqual(out.map((entry) => entry.id), ['n3', 'n1', 'n2'], 'rank order leads, retrieval order follows');
    assert.deepEqual(input.map((entry) => entry.id), ['n1', 'n2', 'n3'], 'the input array is never mutated');
  });

  it('orderByVerifierRank: unknown ids are ignored and a repeated id is honoured once', () => {
    assert.deepEqual(
      verifier.orderByVerifierRank([note('n1'), note('n2')], ['zzz', 'n2', 'n2']).map((entry) => entry.id),
      ['n2', 'n1'],
      'an id no kept note matches is dropped; a repeated id takes its first position only',
    );
  });

  it('orderByVerifierRank: an empty/absent/unusable rank returns the SAME array in the SAME order', () => {
    const input = [note('n1'), note('n2')];
    assert.equal(verifier.orderByVerifierRank(input, []), input, 'empty list: the input array itself');
    assert.equal(verifier.orderByVerifierRank(input, undefined), input, 'absent: the input array itself');
    assert.equal(verifier.orderByVerifierRank(input, null), input, 'null: the input array itself');
    assert.equal(verifier.orderByVerifierRank(input, ['', 7]).length, 2, 'non-string / blank entries carry no rank');
  });

  it('the verifier\'s rank decides the delivered note before the cap; the other keep is shadowed', async () => {
    // Verifier output order [n3, n1], retrieval order [n1, n2, n3], both n1 and n3 kept, KEEP_MAX = 1.
    const verdict = {
      outcome: 'verified', keepIds: ['n1', 'n3'], withheldIds: ['n2'],
      labels: [], rankIds: ['n3', 'n1'], ms: 0,
    };
    const out = await verifier.applyVerifier({
      surface: 'automatic', prompt: 'p', complete: () => {},
      notes: [note('n1'), note('n2'), note('n3')], verify: async () => verdict,
    });
    assert.deepEqual(out.kept.map((entry) => entry.id), ['n3'], 'the note the verifier ranks first is delivered');
    assert.equal(out.shadowIds.includes('n1'), true, 'the capped keep joins shadowIds');
    assert.deepEqual(out.withheldIds, ['n1', 'n2'], 'the withheld union is unchanged');
    assert.equal(out.verdict, verdict, 'the raw verdict still rides out');
    assert.equal(out.withheldEmpty, false);
  });

  it('a rank-less verdict is today\'s order — computed from retrieval, flag on and off', async () => {
    // The expectation is computed the OLD way, from the retrieval order: labels
    // [relevant, irrelevant, relevant] keep n1 and n3; k = 1 delivers the FIRST labelled note (n1) and
    // shadows the rest (n2 withheld, n3 kept-beyond-cap).
    const call = () => verifier.applyVerifier({
      surface: 'automatic', prompt: 'p',
      notes: [note('n1'), note('n2'), note('n3')],
      complete: seamOf(labels('relevant', 'irrelevant', 'relevant')),
    });
    const on = await call();
    assert.deepEqual(on.kept.map((entry) => entry.id), ['n1']);
    assert.deepEqual(on.withheldIds, ['n2', 'n3']);
    assert.deepEqual(on.shadowIds, ['n2', 'n3']);
    assert.deepEqual(on.verdict.rankIds, [], 'the positional answer carries no rank of its own');
    await withRankOrderFlag('0', async () => {
      const off = await call();
      assert.deepEqual(off.kept.map((entry) => entry.id), ['n1'], 'flag 0: retrieval order');
      assert.deepEqual(off.withheldIds, ['n2', 'n3']);
      assert.deepEqual(off.shadowIds, ['n2', 'n3']);
    });
  });

  it('kill switch: flag 0 ignores a present rank — retrieval order exactly', async () => {
    const verdict = {
      outcome: 'verified', keepIds: ['n1', 'n3'], withheldIds: ['n2'],
      labels: [], rankIds: ['n3', 'n1'], ms: 0,
    };
    const call = () => verifier.applyVerifier({
      surface: 'automatic', prompt: 'p', complete: () => {},
      notes: [note('n1'), note('n2'), note('n3')], verify: async () => verdict,
    });
    await withRankOrderFlag(undefined, async () => {
      assert.deepEqual((await call()).kept.map((entry) => entry.id), ['n3'], 'default ON: the ranked note');
    });
    await withRankOrderFlag('0', async () => {
      const off = await call();
      assert.deepEqual(off.kept.map((entry) => entry.id), ['n1'], 'flag 0: retrieval order, byte for byte');
      assert.deepEqual(off.withheldIds, ['n2', 'n3']);
    });
  });

  it('the flag reads through the canonical accessor and is ON unless it is switched off', async () => {
    await withRankOrderFlag(undefined, () => assert.equal(verifier.memoryVerifierRankOrder(), true));
    await withRankOrderFlag('1', () => assert.equal(verifier.memoryVerifierRankOrder(), true));
    for (const value of ['0', 'false', 'off', 'no']) {
      await withRankOrderFlag(value, () => assert.equal(verifier.memoryVerifierRankOrder(), false, value));
    }
  });

  it('verifyNotes exposes rankIds: [] on the parsed answer and on every fail-closed outcome', async () => {
    const verified = await verifier.verifyNotes({
      prompt: 'p', notes: [note('a')], complete: seamOf(labels('relevant')),
    });
    assert.equal(verified.outcome, 'verified');
    assert.deepEqual(verified.rankIds, [], 'the positional answer carries no order of its own');
    const thrown = await verifier.verifyNotes({
      prompt: 'p', notes: [note('a')], complete: async () => { throw new Error('down'); },
    });
    assert.equal(thrown.outcome, 'verifier_error');
    assert.deepEqual(thrown.rankIds, [], 'a provider error carries no rank');
    const unparsed = await verifier.verifyNotes({
      prompt: 'p', notes: [note('a')], complete: seamOf({ content: 'nope' }),
    });
    assert.equal(unparsed.outcome, 'verifier_parse');
    assert.deepEqual(unparsed.rankIds, [], 'an unparseable answer carries no rank');
  });
});
