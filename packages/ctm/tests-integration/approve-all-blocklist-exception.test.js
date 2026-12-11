'use strict';

// The "Approve all" bulk path resolves blocklist-escalated groups exactly like the
// per-row "Exception & resolve" button: it appends a NARROW, validated, deduped
// "never block" exception to approval_blocklist_config and dismisses the rows.
// This covers the shared append helper (_appendBlocklistExceptions): it persists
// once, dedupes by source, and skips un-validatable patterns instead of throwing.

const { describe, it, after } = require('node:test');
const assert = require('node:assert');

const state = { settings: { approval_blocklist_config: null } };
let setCalls = 0;
const mockDb = {
  getSetting: (k, d) => (k in state.settings ? state.settings[k] : d),
  setSetting: (k, v) => { state.settings[k] = v; setCalls += 1; },
};

const dbResolved = require.resolve('../db');
const saved = require.cache[dbResolved];
require.cache[dbResolved] = { id: dbResolved, filename: dbResolved, loaded: true, exports: mockDb };

const { _appendBlocklistExceptions } = require('../api-prompts');

after(() => { if (saved) require.cache[dbResolved] = saved; else delete require.cache[dbResolved]; });

describe('_appendBlocklistExceptions', () => {
  it('appends a valid narrow exception and persists once', async () => {
    state.settings.approval_blocklist_config = null;
    setCalls = 0;
    const added = await _appendBlocklistExceptions(['^/bin/rm\\b[^|;&$()`"\']*\\s/tmp/[^|;&$()`"\']*$'], 'Approved in bulk');
    assert.equal(added, 1);
    assert.equal(setCalls, 1);
    assert.equal(state.settings.approval_blocklist_config.exceptions.length, 1);
    assert.equal(state.settings.approval_blocklist_config.exceptions[0].reason, 'Approved in bulk');
  });

  it('dedupes by source — re-adding the same pattern is a no-op (no write)', async () => {
    const src = '^rm\\b[^|;&$()`"\']*\\s/tmp/[^|;&$()`"\']*$';
    state.settings.approval_blocklist_config = { exceptions: [{ source: src, flags: '', reason: 'x' }] };
    setCalls = 0;
    const added = await _appendBlocklistExceptions([src], 'again');
    assert.equal(added, 0);
    assert.equal(setCalls, 0, 'no persist when nothing new');
  });

  it('skips un-validatable / empty patterns instead of throwing', async () => {
    state.settings.approval_blocklist_config = null;
    setCalls = 0;
    // empty string and a ReDoS-y nested-quantifier pattern are both rejected by validateUserPattern
    const added = await _appendBlocklistExceptions(['', '(a+)+'], 'bad');
    assert.equal(added, 0);
    assert.equal(setCalls, 0);
  });

  it('handles a non-array / empty input gracefully', async () => {
    assert.equal(await _appendBlocklistExceptions(null, 'x'), 0);
    assert.equal(await _appendBlocklistExceptions([], 'x'), 0);
  });
});
