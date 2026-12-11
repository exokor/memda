'use strict';
/**
 * Loop-prompt discipline.
 *
 * Verifies:
 *   - buildDisciplineHeader emits all the expected anti-hallucination clauses
 *   - wrapWithDiscipline keeps the body prompt intact
 *
 * The "initiative loop prompt integration" suite was deleted with
 * loops/initiative.js -- the discipline helper keeps its own tests above.
 */

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');

const { buildDisciplineHeader, wrapWithDiscipline } =
  require('../loops/loop-prompt-discipline');

describe('buildDisciplineHeader', () => {
  test('throws when loopName is missing', () => {
    assert.throws(() => buildDisciplineHeader({}), /loopName/);
  });

  test('contains the expected anti-hallucination clauses', () => {
    const header = buildDisciplineHeader({
      loopName: 'initiative',
      cadence: 'every 5 minutes',
    });
    assert.match(header, /LOOP CONTEXT — initiative \(running every 5 minutes\)/);
    assert.match(header, /periodic loop tick, NOT a conversation/);
    assert.match(header, /freshest signals/);
    assert.match(header, /Do NOT infer or repeat tasks from prior chats/);
    assert.match(header, /Do NOT hallucinate context/);
    assert.match(header, /NO_ACTION/);
    assert.match(header, /Choosing to do nothing is correct most of the time/);
  });

  test('uses a custom fast-exit token when provided', () => {
    const header = buildDisciplineHeader({
      loopName: 'reflect',
      fastExitToken: 'HEARTBEAT_OK',
    });
    assert.match(header, /HEARTBEAT_OK/);
    assert.doesNotMatch(header, /NO_ACTION/);
  });

  test('cadence is optional', () => {
    const header = buildDisciplineHeader({ loopName: 'skills' });
    assert.match(header, /LOOP CONTEXT — skills/);
    // No "(running ...)" parenthetical when cadence omitted.
    assert.doesNotMatch(header, /\(running/);
  });
});

describe('wrapWithDiscipline', () => {
  test('prepends header to the body prompt', () => {
    const wrapped = wrapWithDiscipline('Body content here.', {
      loopName: 'skills',
      cadence: 'every 5 minutes',
    });
    assert.match(wrapped, /LOOP CONTEXT — skills/);
    // Body must remain at the end, intact.
    assert.ok(wrapped.endsWith('Body content here.'),
      `expected wrapped prompt to end with body; got tail: ${JSON.stringify(wrapped.slice(-50))}`);
  });
});
