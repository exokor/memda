'use strict';

// A confined (unknown_default) lead posture carries a `reason` naming WHY
// the evidence was unavailable, so the confinement is auditable from the stored posture --
// lead_posture of the worker status echo -- instead of only from a log line. All reason /
// lead_posture.reason assertions live HERE (this file owns them); the status-echo shape tests
// of delegate-worker-status-truth.test.js stay untouched.
//
//   no_thread            no resolver dep, or no thread id on the parent
//   pool_failed          the read-pool resolver threw
//   no_turn_context      the resolver returned no turnContext
//   unknown_sandbox_type a turnContext whose sandbox_policy is missing or of an unknown type
//
// A resolved posture (codex_turn_context / ctm_launch) carries NO reason key.

const test = require('node:test');
const assert = require('node:assert/strict');

const { readLeadPosture } = require('../lib/session-create/worker-launch-sandbox');
const { ledgerStatusFields } = require('../lib/session-create/worker-ledger');

const PARENT = { id: 'ctm-lead-codex', cmd: 'codex', cwd: '/lead', _claudeSessionId: 'thread-lead-1', _providerResumeId: '' };
const CONFINED_BASE = { source: 'unknown_default', sandbox: 'workspace-write', network: 'off', allowedDomains: null, cwd: '/lead', writableRoots: [] };

const resolveWith = (turnContext) => ({ resolveAgentModelsOffThread: async () => [{ id: 'ctm-lead-codex', turnContext }] });

test('each confined reason is named on the posture', async () => {
  const cases = [
    // no_thread: no resolver dep at all.
    {
      label: 'no resolver dep',
      deps: {},
      parent: PARENT,
      reason: 'no_thread',
    },
    // no_thread: a parent with no thread id to probe.
    {
      label: 'no thread id',
      deps: { resolveAgentModelsOffThread: async () => [] },
      parent: { ...PARENT, _claudeSessionId: '', _providerResumeId: '' },
      reason: 'no_thread',
    },
    // pool_failed: the resolver throws.
    {
      label: 'resolver throws',
      deps: { resolveAgentModelsOffThread: async () => { throw new Error('pool down'); } },
      parent: PARENT,
      reason: 'pool_failed',
    },
    // no_turn_context: the resolver returns no turnContext at all.
    {
      label: 'no turnContext in the result',
      deps: { resolveAgentModelsOffThread: async () => [{ id: 'ctm-lead-codex' }] },
      parent: PARENT,
      reason: 'no_turn_context',
    },
    // no_turn_context: a non-object turnContext is the same "nothing returned" case.
    {
      label: 'non-object turnContext',
      deps: { resolveAgentModelsOffThread: async () => [{ id: 'ctm-lead-codex', turnContext: null }] },
      parent: PARENT,
      reason: 'no_turn_context',
    },
    // unknown_sandbox_type: a turnContext with no sandbox at all.
    {
      label: 'turnContext without sandbox',
      deps: resolveWith({ model: 'm1', cwd: '/lead', sandbox: null }),
      parent: PARENT,
      reason: 'unknown_sandbox_type',
    },
    // unknown_sandbox_type: a turnContext whose sandbox type is not understood.
    {
      label: 'unknown sandbox type',
      deps: resolveWith({ model: 'm1', cwd: '/lead', sandbox: { type: 'weird-mode', networkAccess: true, writableRoots: [] } }),
      parent: PARENT,
      reason: 'unknown_sandbox_type',
    },
  ];
  for (const { label, deps, parent, reason } of cases) {
    const posture = await readLeadPosture({ parent, deps });
    assert.deepEqual(posture, { ...CONFINED_BASE, reason }, `${label}: confined with reason '${reason}'`);
  }
});

test('a resolved posture carries no reason key', async () => {
  const parent = { id: 'ctm-lead-claude', cmd: 'claude', cwd: '/lead', _approvalHookEnabled: false };
  const claude = await readLeadPosture({ parent, deps: {} });
  assert.equal(claude.source, 'ctm_launch');
  assert.equal('reason' in claude, false, 'a Claude launch posture has no reason');
  const codex = await readLeadPosture({
    parent: PARENT,
    deps: resolveWith({ sandbox: { type: 'workspace-write', networkAccess: false, writableRoots: ['/lead'] }, allowedDomains: null, cwd: '/lead', model: 'gpt-5.6-terra' }),
  });
  assert.equal(codex.source, 'codex_turn_context');
  assert.equal('reason' in codex, false, 'a resolved Codex posture has no reason');
});

test('the lead_posture status echo copies reason only when it is a string', () => {
  const fields = (leadPosture) => ledgerStatusFields({
    runtime: null,
    row: { generation: 1 },
    recipe: { leadPosture },
    failure: null,
    status: 'exited',
    dataDir: null,
    ctmSessionId: null,
  });
  // A confined posture: reason is copied.
  assert.deepEqual(fields({ ...CONFINED_BASE, reason: 'no_turn_context' }).lead_posture, {
    source: 'unknown_default', sandbox: 'workspace-write', network: 'off', cwd: '/lead', reason: 'no_turn_context',
  });
  // A resolved posture: no reason key at all (not reason:null).
  const resolved = fields({ source: 'codex_turn_context', sandbox: 'workspace-write', network: 'off', cwd: '/lead', allowedDomains: [] });
  assert.deepEqual(resolved.lead_posture, { source: 'codex_turn_context', sandbox: 'workspace-write', network: 'off', cwd: '/lead' });
  assert.equal('reason' in resolved.lead_posture, false);
  // A malformed stored reason (not a string) stays absent, never throws.
  const malformed = fields({ ...CONFINED_BASE, reason: 42 });
  assert.equal('reason' in malformed.lead_posture, false, 'a non-string reason is not echoed');
  // No stored posture at all: null, as today.
  assert.equal(fields(null).lead_posture, null);
});
