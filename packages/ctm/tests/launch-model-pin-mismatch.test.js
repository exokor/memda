'use strict';

/*
 * The lead-model-pin mismatch diagnostic:
 * the PURE half, i.e. the recorder's own semantics — the
 * family fold, the five silent skips, the (session, processGeneration) dedupe and its FIFO bound.
 *
 * The IMPURE half (the commit-branch call site in `applyResultLocked` and the new
 * `readLaunchModelPin` runtime option, wired in server.js) is driven through the real runtime in
 * tests-integration/coding-agent-models.test.js. This file needs no DB and no runtime: the recorder
 * takes both of its read/report collaborators by injection, so the whole comparison is testable as a
 * pure function of (owner, observation, pin row).
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const { createLaunchModelPinRecorder, claudeModelFamily } = require('../lib/launch-model-pin-capture');

const ownerOf = (ctmSessionId, processGeneration = 0, extra = {}) => ({
  ctmSessionId, agentType: 'claude', providerSessionId: `${ctmSessionId}-provider`,
  processGeneration, routeId: null, ...extra,
});

// The observation SHAPE the Claude transcript decoder emits for a completed turn
// (lib/coding-session-model-adapters.js:30-42, :111-118): kind `completed-turn`, the served model in
// `value`, the turn's own time in `observedAtMs`.
const turnOf = (owner, value, observedAtMs = 1000) => ({
  ctmSessionId: owner.ctmSessionId, agentType: owner.agentType, providerSessionId: owner.providerSessionId,
  processGeneration: owner.processGeneration, kind: 'completed-turn', value, providerId: null,
  selectionKind: 'concrete', effort: null, source: 'transcript:turn', observedAtMs,
  sourceRevision: null, outcome: 'completed',
});

// The pin row as `db.getSessionLeadModel` returns it (lib/storage/session-lead-model-store.js:13-28),
// `updatedAt` in its durable ISO-string form.
const pinRow = (model, processGeneration, updatedAt = '2026-10-17T00:00:00.000Z') =>
  ({ ctmSessionId: 'pin-row', agent: 'claude', model, source: 'native-command', evidenceId: '1', processGeneration, updatedAt });

function recorderFor(pin, options = {}) {
  const reports = []; const diagnostics = []; const persisted = [];
  const recorder = createLaunchModelPinRecorder({
    diagnostic: (...args) => diagnostics.push(args),
    persist: (request) => { persisted.push(request); return Promise.resolve(1); },
    readPin: options.readPin || (() => pin),
    reportMismatch: options.reportMismatch || ((sessionId, detail) => reports.push({ sessionId, detail })),
  });
  return { recorder, reports, diagnostics, persisted };
}

describe('lead-model-pin-mismatch: the pure family fold', () => {
  it('folds aliases, concrete ids and one bracketed suffix onto their family', () => {
    const table = [
      ['opus', 'opus'],
      ['opus[1m]', 'opus'],
      ['claude-opus-5-5', 'opus'],
      ['claude-opus-5-5[1m]', 'opus'],
      ['OPUS', 'opus'],
      ['sonnet', 'sonnet'],
      ['claude-sonnet-5-5', 'sonnet'],
      ['haiku', 'haiku'],
      ['claude-haiku-4-5', 'haiku'],
      ['fable', 'fable'],
      ['claude-fable-5-1', 'fable'],
      ['claude-fable-5-1[1m]', 'fable'],
      // No Claude family at all: a policy literal, the CLI's Default literal, a foreign wire model,
      // and every non-string/empty value. None of these may ever be reported as a mismatch.
      ['opusplan', null],
      ['default', null],
      ['deepseek-v4-flash', null],
      ['', null],
      [null, null],
      [undefined, null],
      [42, null],
      [{}, null],
      ['claude-', null],
    ];
    for (const [input, expected] of table) {
      assert.equal(claudeModelFamily(input), expected, `claudeModelFamily(${JSON.stringify(input)})`);
    }
  });

  it('a repeated bracketed suffix is harmless — the fold is anchored on the family prefix', () => {
    // The rule is "strip ONE trailing [...] suffix, then match the anchored family prefix". Because
    // the match is anchored at the start and terminated by `$` or `-`, a value that carries more
    // than one suffix folds exactly like the single-suffix form instead of falling through to null.
    assert.equal(claudeModelFamily('claude-opus-5-5[1m]'), 'opus');
    assert.equal(claudeModelFamily('claude-opus-5-5[1m][1m]'), 'opus');
  });
});

describe('lead-model-pin-mismatch: one report per (session, process generation)', () => {
  it('pin opus + committed completed-turn claude-sonnet-5-5 reports once, with the exact detail', () => {
    const owner = ownerOf('owner-basic', 7);
    const { recorder, reports } = recorderFor(pinRow('opus', 7, '2026-10-17T00:00:00.000Z'));

    recorder.observeServed(owner, turnOf(owner, 'claude-sonnet-5-5', Date.parse('2026-10-17T01:00:00.000Z')));
    assert.deepEqual(reports, [{ sessionId: 'owner-basic', detail: 'pin=opus;served=claude-sonnet-5-5;gen=7' }]);

    // A second mismatching turn in the SAME generation: the same (session, generation) key.
    recorder.observeServed(owner, turnOf(owner, 'claude-sonnet-5-5', Date.parse('2026-10-17T02:00:00.000Z')));
    recorder.observeServed(owner, turnOf(owner, 'claude-haiku-4-5', Date.parse('2026-10-17T03:00:00.000Z')));
    assert.equal(reports.length, 1, 'one report per (session, process generation), whatever the served family');

    // The NEXT process generation of the same session is a new key: exactly one more report.
    const next = ownerOf('owner-basic', 8);
    recorder.observeServed(next, turnOf(next, 'claude-sonnet-5-5', Date.parse('2026-10-17T04:00:00.000Z')));
    assert.deepEqual(reports[1], { sessionId: 'owner-basic', detail: 'pin=opus;served=claude-sonnet-5-5;gen=8' });
    assert.equal(reports.length, 2);
  });

  it('the pin model is stored verbatim, so the detail echoes the ALIAS the user chose', () => {
    const owner = ownerOf('owner-verbatim', 0);
    const { recorder, reports } = recorderFor(pinRow('opus[1m]', 0, '2026-10-17T00:00:00.000Z'));
    recorder.observeServed(owner, turnOf(owner, 'claude-sonnet-5-5', Date.parse('2026-10-17T00:00:01.000Z')));
    assert.equal(reports.length, 1);
    assert.equal(reports[0].detail, 'pin=opus[1m];served=claude-sonnet-5-5;gen=0');
  });

  it('a numeric updatedAt is compared as a timestamp, not parsed', () => {
    const owner = ownerOf('owner-numeric', 3);
    const { recorder, reports } = recorderFor({ model: 'opus', processGeneration: 3, updatedAt: 1_000_000 });
    recorder.observeServed(owner, turnOf(owner, 'claude-sonnet-5-5', 999_999));
    assert.equal(reports.length, 0, 'the turn predates the pin');
    recorder.observeServed(owner, turnOf(owner, 'claude-sonnet-5-5', 1_000_000));
    assert.equal(reports.length, 1, 'observedAtMs === pinAt is not "before the pin"');
  });

  it('1,000 mismatching committed turns in one generation produce exactly ONE report', () => {
    const owner = ownerOf('owner-storm', 4);
    const { recorder, reports } = recorderFor(pinRow('opus', 4, '2026-10-17T00:00:00.000Z'));
    for (let index = 0; index < 1000; index += 1) {
      // Alternate the served family so the report cannot be an artifact of one repeated value.
      recorder.observeServed(owner, turnOf(owner, index % 2 === 0 ? 'claude-sonnet-5-5' : 'claude-haiku-4-5',
        Date.parse('2026-10-17T01:00:00.000Z') + index));
    }
    assert.equal(reports.length, 1, 'the dedupe is per (session, generation), not per turn');
  });
});

describe('lead-model-pin-mismatch: silent skips', () => {
  const AT = Date.parse('2026-10-17T01:00:00.000Z');
  const PIN_AT = '2026-10-17T00:00:00.000Z';

  it('same family, an unknown family on either side, or a non-completed-turn kind reports nothing', () => {
    const owner = ownerOf('owner-skip-values', 1);
    const { recorder, reports } = recorderFor(pinRow('opus', 1, PIN_AT));
    const cases = [
      ['equal alias family', 'opus'],
      ['equal concrete family', 'claude-opus-5-5'],
      ['a pin family the served model shares via [1m]', 'claude-opus-5[1m]'],
    ];
    for (const [label, served] of cases) {
      recorder.observeServed(owner, turnOf(owner, served, AT));
      assert.equal(reports.length, 0, label);
    }
    // `default`/`opusplan` pins name no family: they are NOT compared at all (the scope note).
    for (const model of ['default', 'opusplan']) {
      const other = ownerOf(`owner-skip-${model}`, 1);
      const scoped = recorderFor(pinRow(model, 1, PIN_AT));
      scoped.recorder.observeServed(other, turnOf(other, 'claude-sonnet-5-5', AT));
      assert.equal(scoped.reports.length, 0, `a '${model}' pin is never compared`);
    }
    // An unknown SERVED value (a foreign wire model, or a malformed/missing one) never reports either.
    for (const served of ['deepseek-v4-flash', '', null, 42]) {
      recorder.observeServed(owner, turnOf(owner, served, AT));
      assert.equal(reports.length, 0, `served=${JSON.stringify(served)} names no family`);
    }
    // Only a `completed-turn` is served evidence.
    recorder.observeServed(owner, { ...turnOf(owner, 'claude-sonnet-5-5', AT), kind: 'selection' });
    recorder.observeServed(owner, { ...turnOf(owner, 'claude-sonnet-5-5', AT), kind: 'resolved' });
    assert.equal(reports.length, 0, 'selection/resolved are not what was SERVED');
  });

  it('a routed owner, a non-Claude owner, and a missing observation report nothing', () => {
    const routed = ownerOf('owner-routed', 1, { routeId: 'r1' });
    const routedRecorder = recorderFor(pinRow('opus', 1, PIN_AT));
    routedRecorder.recorder.observeServed(routed, turnOf(routed, 'claude-sonnet-5-5', AT));
    assert.equal(routedRecorder.reports.length, 0, 'a routed lead is owned by its route row');

    const codex = ownerOf('owner-codex', 1, { agentType: 'codex' });
    const codexRecorder = recorderFor(pinRow('opus', 1, PIN_AT));
    codexRecorder.recorder.observeServed(codex, turnOf(codex, 'claude-sonnet-5-5', AT));
    assert.equal(codexRecorder.reports.length, 0, 'the pin is a Claude lead concept');

    const owner = ownerOf('owner-nothing', 1);
    const { recorder, reports } = recorderFor(pinRow('opus', 1, PIN_AT));
    for (const observation of [undefined, null, {}, { kind: 'completed-turn' }]) {
      recorder.observeServed(owner, observation);
      assert.equal(reports.length, 0, `observation=${JSON.stringify(observation)}`);
    }
    assert.equal(reports.length, 0);
  });

  it('no pin, a newer pin generation, and a pin written after the turn report nothing', () => {
    const owner = ownerOf('owner-generations', 5);
    for (const [label, pin] of [
      ['no pin row at all', null],
      ['a pin from a NEWER process generation', pinRow('opus', 6, PIN_AT)],
    ]) {
      const { recorder, reports } = recorderFor(pin);
      recorder.observeServed(owner, turnOf(owner, 'claude-sonnet-5-5', AT));
      assert.equal(reports.length, 0, label);
    }
    // The pin is written AFTER the turn: the turn could not have been served by a pin that did not
    // exist yet. Aged pins (and an unparseable updatedAt, which is not evidence of predating) report.
    const after = recorderFor(pinRow('opus', 5, '2026-10-17T02:00:00.000Z'));
    after.recorder.observeServed(owner, turnOf(owner, 'claude-sonnet-5-5', AT));
    assert.equal(after.reports.length, 0, 'turn time < pin time');
    const unparseable = recorderFor({ model: 'opus', processGeneration: 5, updatedAt: 'not-a-date' });
    unparseable.recorder.observeServed(owner, turnOf(owner, 'claude-sonnet-5-5', AT));
    assert.equal(unparseable.reports.length, 1, 'an unparseable updatedAt is not proof the pin is newer');

    // An equal generation is NOT "newer": the pin still describes this turn's process.
    const equal = recorderFor(pinRow('opus', 5, PIN_AT));
    equal.recorder.observeServed(owner, turnOf(owner, 'claude-sonnet-5-5', AT));
    assert.equal(equal.reports.length, 1, 'pin.processGeneration === owner.processGeneration reports');
  });

  it('a throwing readPin is a silent skip and never reaches the caller', () => {
    const owner = ownerOf('owner-readpin-throws', 1);
    const { recorder, reports, diagnostics } = recorderFor(null, {
      readPin: () => { throw new Error('pin store down'); },
    });
    assert.doesNotThrow(() => recorder.observeServed(owner, turnOf(owner, 'claude-sonnet-5-5', AT)));
    assert.equal(reports.length, 0, 'read-only diagnostic: an unreadable pin store is not a report');
    assert.equal(diagnostics.length, 0, 'and not a diagnostic either — it is a normal condition');
  });

  it('a SKIPPED turn never consumes the dedupe slot of its (session, generation)', () => {
    const owner = ownerOf('owner-skip-then-report', 1);
    const { recorder, reports } = recorderFor(pinRow('opus', 1, PIN_AT));
    // Skipped (families equal), then skipped again (turn before the pin), then a real mismatch.
    recorder.observeServed(owner, turnOf(owner, 'claude-opus-5-5', AT));
    recorder.observeServed(owner, turnOf(owner, 'claude-sonnet-5-5', Date.parse('2026-10-16T00:00:00.000Z')));
    recorder.observeServed(owner, turnOf(owner, 'claude-sonnet-5-5', AT));
    assert.equal(reports.length, 1, 'the dedupe keys on REPORTED mismatches, not on every observation');
  });
});

describe('lead-model-pin-mismatch: the dedupe set is FIFO-bounded', () => {
  it('meta: the retained window is exactly the newest 256 (session, generation) keys', () => {
    const { recorder, reports } = recorderFor(null, { readPin: () => pinRow('opus', 0, '2026-10-17T00:00:00.000Z') });
    const observedAtMs = Date.parse('2026-10-17T01:00:00.000Z');
    const gen = (key) => `owner-bound-${key}`;
    const probe = (key) => recorder.observeServed(ownerOf(gen(key), 0), turnOf(ownerOf(gen(key), 0), 'claude-sonnet-5-5', observedAtMs));

    // A 500-key storm: every DISTINCT key reports exactly once, however many turns each session has.
    for (let key = 1; key <= 500; key += 1) probe(key);
    assert.equal(reports.length, 500, 'one report per distinct (session, generation) key');

    // Retained >= 256: the newest 256 keys (245..500) are still deduped, so re-probing them is silent.
    for (let key = 245; key <= 500; key += 1) probe(key);
    assert.equal(reports.length, 500, 'the newest 256 keys are still inside the window');

    // Retained <= 256: keys 1..244 fell out of the window and report again.
    for (let key = 1; key <= 244; key += 1) probe(key);
    assert.equal(reports.length, 500 + 244, 'keys older than the newest 256 were evicted');

    // A re-probed key is remembered again from that point on (the eviction is a window, not a quota).
    probe(1);
    assert.equal(reports.length, 500 + 244, 'a re-probed key is deduped again immediately');
  });
});

describe('lead-model-pin-mismatch: report-only, and the capture path is untouched', () => {
  it('the recorder never writes a pin from an observation, whatever it reports', async () => {
    const owner = ownerOf('owner-read-only', 2);
    const { recorder, reports, persisted, diagnostics } = recorderFor(pinRow('opus', 2, '2026-10-17T00:00:00.000Z'));
    recorder.observeServed(owner, turnOf(owner, 'claude-sonnet-5-5', Date.parse('2026-10-17T01:00:00.000Z')));
    assert.equal(reports.length, 1, 'precondition: the mismatch really was reported');
    assert.deepEqual(persisted, [], 'report-only: the read side never persists a pin');
    assert.deepEqual(diagnostics, [], 'and never goes through the process-lifetime diagnostic sink');
  });

  it('readPin/reportMismatch default to no-ops, so an unwired recorder records nothing', () => {
    const owner = ownerOf('owner-unwired', 0);
    const recorder = createLaunchModelPinRecorder({ diagnostic: () => {}, persist: () => Promise.resolve(1) });
    assert.equal(typeof recorder.observeServed, 'function');
    assert.doesNotThrow(() => recorder.observeServed(owner, turnOf(owner, 'claude-sonnet-5-5', 1)));
  });

  it('observeServed never throws — a throwing reportMismatch sink becomes a launch-pin-observe-failed diagnostic', () => {
    // The recorder owns the never-throw contract (it runs inside the apply loop's commit branch).
    const owner = ownerOf('owner-sink-throws', 0);
    const { recorder, diagnostics: seen } = recorderFor(pinRow('opus', 0, '2026-10-17T00:00:00.000Z'), {
      reportMismatch: () => { throw new Error('sink exploded'); },
    });
    assert.doesNotThrow(() => recorder.observeServed(owner, turnOf(owner, 'claude-sonnet-5-5',
      Date.parse('2026-10-17T01:00:00.000Z'))));
    assert.deepEqual(seen, [['launch-pin-observe-failed', 'owner-sink-throws', 'sink exploded']]);
  });
});
