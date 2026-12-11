'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert');

const { evaluateDrift, driftIfUnrecognized } = require('../lib/approval-drift');

// A live approval menu (selection cursor + Allow-style options + the dialog footer the live-choice
// rule requires) that no provider
// recognized — the exact "detection drifted" shape the alarm exists to surface.
const APPROVAL_MENU = [
  'Allow the some-new-mcp MCP server to run tool "do_thing"?',
  '  1. Allow            Run the tool and continue.',
  '› 2. Allow for this session   Run the tool and remember this choice for this session.',
  '  3. Always allow      Run the tool and remember this choice for future tool calls.',
  '',
  'Enter to confirm \u00b7 Esc to cancel',
].join('\n');

// A generic agent question — a menu, but NOT an approval (no Allow/Approve verbs).
// Must NOT raise: it's the agent asking the user to pick, not a missed permission.
const GENERIC_MENU = [
  'Which file should I edit?',
  '  1. server.js',
  '› 2. index.html',
  '  3. db.js',
  '',
  'Enter to confirm \u00b7 Esc to cancel',
].join('\n');

describe('approval-drift.evaluateDrift', () => {
  it('raises when waiting + no provider + an approval menu is present', () => {
    const drift = evaluateDrift({ text: APPROVAL_MENU, providerMatched: false, waitingForInput: true });
    assert.ok(drift, 'expected a drift event');
    assert.strictEqual(drift.kind, 'numbered');
    assert.strictEqual(drift.optionCount, 3);
    assert.ok(drift.fingerprint, 'expected a dedup fingerprint');
    assert.ok(drift.tail.includes('do_thing'), 'tail should carry the captured screen');
  });

  it('stays silent when a provider DID match (not a drift)', () => {
    assert.strictEqual(evaluateDrift({ text: APPROVAL_MENU, providerMatched: true, waitingForInput: true }), null);
  });

  it('stays silent when the session is not waiting on input', () => {
    assert.strictEqual(evaluateDrift({ text: APPROVAL_MENU, providerMatched: false, waitingForInput: false }), null);
  });

  it('stays silent on a generic question menu (no approval verbs)', () => {
    assert.strictEqual(evaluateDrift({ text: GENERIC_MENU, providerMatched: false, waitingForInput: true }), null);
  });

  it('stays silent on plain output with no menu', () => {
    assert.strictEqual(evaluateDrift({ text: 'building...\ndone.\n', providerMatched: false, waitingForInput: true }), null);
  });

  it('stays silent on empty text', () => {
    assert.strictEqual(evaluateDrift({ text: '', providerMatched: false, waitingForInput: true }), null);
  });
});

// The single entry point callers use at the moment they PUNT on a live menu.
// It owns the "no provider matched" decision so the caller cannot forget it (the original
// bug: the alarm was only reachable on a branch the rejection made unreachable).
describe('approval-drift.driftIfUnrecognized', () => {
  it('returns null when a provider recognizes the screen', () => {
    assert.strictEqual(
      driftIfUnrecognized({ text: APPROVAL_MENU, detectProvider: () => ({ id: 'codex' }) }),
      null,
    );
  });

  it('returns the drift for an unrecognized approval menu', () => {
    const drift = driftIfUnrecognized({ text: APPROVAL_MENU, detectProvider: () => null });
    assert.ok(drift, 'expected a drift event');
    assert.strictEqual(drift.kind, 'numbered');
    assert.ok(drift.tail.includes('do_thing'));
  });

  it('returns null (and does not throw) when detectProvider throws', () => {
    assert.strictEqual(
      driftIfUnrecognized({ text: APPROVAL_MENU, detectProvider: () => { throw new Error('regex blew up'); } }),
      null,
    );
  });
});
