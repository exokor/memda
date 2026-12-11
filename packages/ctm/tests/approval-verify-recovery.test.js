'use strict';

// Regression coverage for the provider-owned execution protocol. Historical
// tests in this file asserted a generic delayed Enter plus Backspace repair.
// That behavior is intentionally gone: the provider mapping is written once,
// and failed transition verification can only suppress future automation.

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert');
const approvalRows = [];


const mockDb = {
  listPermRules: () => [],
  findApprovalRuleBySignature: () => null,
  listApprovalRules: () => [],
  addApprovalDecision: row => { approvalRows.push(row); return approvalRows.length; },
  incrementApprovalRuleMatch: () => {},
  upsertApprovalRule: () => {},
  getSetting: (_key, fallback) => fallback,
};
const dbPath = require.resolve('../db');
let savedCache;

before(() => {
  savedCache = require.cache[dbPath];
  require.cache[dbPath] = { id: dbPath, filename: dbPath, loaded: true, exports: mockDb };
});

after(() => {
  require('../lib/pty-approval-scheduler')._setApprovalClock(null);
  if (savedCache) require.cache[dbPath] = savedCache;
  else delete require.cache[dbPath];
});

const approvalAgent = require('../approval-agent');
const { createFakeApprovalClock } = require('./helpers/fake-approval-clock');
// The scheduler's delivery budget runs on a fake
// now/sleep pair (sleep advances the fake now), so no case waits on real time.
require('../lib/pty-approval-scheduler')._setApprovalClock(createFakeApprovalClock());

// approval-agent.js
// no longer writes session.ptyProcess.write directly -- it routes through an injected
// lifecycle PTY writer (server.js wires the real _writeLifecyclePty in production).
// Wire the SAME passthrough shape here so these tests' fake ptyProcess.write mocks still
// observe the byte, exactly like the old direct write did.
approvalAgent.setLifecyclePtyWriter((session, data) => { if (session && session.ptyProcess && typeof session.ptyProcess.write === 'function') session.ptyProcess.write(data); });

function codexApproval(command = 'ls /tmp') {
  return [
    'Would you like to run the following command?',
    '',
    'Reason: Inspect local development state.',
    '',
    `  $ ${command}`,
    '',
    '› 1. Yes, proceed (y)',
    '  2. No, and tell Codex what to do differently (esc)',
    '',
    'Press enter to confirm or esc to cancel',
  ].join('\n');
}

function codexComposer() {
  return [
    '› Run /review on my current changes',
    '',
    'gpt-5.6-sol medium · ~/ws/project',
  ].join('\n');
}

function claudeApproval(command = 'ls /tmp') {
  return [
    'Bash',
    `  ${command}`,
    '',
    'Run this command',
    '',
    'Do you want to proceed?',
    '❯ 1. Yes',
    "  2. Yes, and don't ask again for Bash commands in this session",
    '  3. No, and tell Claude what to do differently (esc)',
  ].join('\n');
}

function claudeComposer() {
  return [
    '› Improve documentation in @filename',
    '',
    'auto mode on · shift+tab to cycle · ? for shortcuts',
  ].join('\n');
}

function fakeSession(id) {
  const writes = [];
  return {
    id,
    writes,
    ptyProcess: { write: data => writes.push(data) },
  };
}

function harnessOptions(before, after) {
  return {
    snapshotProvider: async () => before,
    verifySnapshotProvider: async () => after,
    verifyDelayMs: 1,
    scheduleTimeoutMs: 1000,
  };
}

describe('provider-owned approval execution and verification', () => {
  it('writes only the Codex-declared hotkey and verifies a provider transition', async () => {
    const before = codexApproval();
    approvalRows.length = 0;
    const session = fakeSession('codex-provider-exact');
    const broadcasts = [];
    const { handled } = await approvalAgent.handleApprovalCheck(
      session.id,
      session,
      before,
      (_sid, _session, event) => broadcasts.push(event),
      'codex',
      null,
      harnessOptions(before, codexComposer()),
    );

    assert.strictEqual(handled, true);
    assert.deepStrictEqual(session.writes, ['y']);
    assert.ok(broadcasts.some(event => event.decision === 'approved'));
    assert.equal(approvalRows.filter(row => row.decision === 'approved').length, 1);
  });

  it('writes the Claude provider mapping as one ordered byte sequence', async () => {
    const before = claudeApproval();
    const session = fakeSession('claude-provider-exact');
    const { handled } = await approvalAgent.handleApprovalCheck(
      session.id,
      session,
      before,
      () => {},
      'claude-code',
      null,
      harnessOptions(before, claudeComposer()),
    );

    assert.strictEqual(handled, true);
    assert.deepStrictEqual(session.writes, ['1\r']);
  });

  it('does not send Backspace, Enter, or any repair bytes when verification fails', async () => {
    const before = codexApproval();
    approvalRows.length = 0;
    const session = fakeSession('codex-provider-failed-transition');
    const { handled } = await approvalAgent.handleApprovalCheck(
      session.id,
      session,
      before,
      () => {},
      'codex',
      null,
      harnessOptions(before, 'provider changed to an unknown screen'),
    );

    assert.strictEqual(handled, false);
    assert.deepStrictEqual(session.writes, ['y']);
    assert.strictEqual(session.writes.includes('\x7f'), false);
    assert.strictEqual(session.writes.includes('\r'), false);
    assert.equal(approvalRows.filter(row => row.decision === 'approved').length, 0);
  });

  it('blocks the same failed prompt from writing again until new human input', async () => {
    const before = codexApproval();
    const session = fakeSession('codex-provider-repeat-failure');
    const options = harnessOptions(before, 'provider changed to an unknown screen');

    const { handled: first } = await approvalAgent.handleApprovalCheck(
      session.id, session, before, () => {}, 'codex', null, options,
    );
    const { handled: second } = await approvalAgent.handleApprovalCheck(
      session.id, session, before, () => {}, 'codex', null, options,
    );

    assert.strictEqual(first, false);
    assert.strictEqual(second, false);
    assert.deepStrictEqual(session.writes, ['y']);
  });

  it('fails closed when the exact provider identity is unavailable', async () => {
    const before = claudeApproval();
    const session = fakeSession('provider-identity-missing');
    const { handled } = await approvalAgent.handleApprovalCheck(
      session.id,
      session,
      before,
      () => {},
      undefined,
      null,
      harnessOptions(before, claudeComposer()),
    );

    assert.strictEqual(handled, false);
    assert.deepStrictEqual(session.writes, []);
  });

  it('retries a pre-write unavailable snapshot and sends exactly once when the current frame arrives', async () => {
    const before = codexApproval();
    const session = fakeSession('provider-snapshot-recovers');
    let samples = 0;
    const { handled } = await approvalAgent.handleApprovalCheck(
      session.id,
      session,
      before,
      () => {},
      'codex',
      null,
      {
        snapshotProvider: async () => {
          samples++;
          if (samples === 1) {
            return {
              state: 'missing', text: '', writesPending: true,
              frameGeneration: 17, queueWaitMs: 284, evidenceCode: 'headless_writes_pending',
            };
          }
          return before;
        },
        verifySnapshotProvider: async () => codexComposer(),
        verifyDelayMs: 1,
        scheduleTimeoutMs: 2000,
      },
    );

    assert.strictEqual(handled, true);
    assert.ok(samples >= 2);
    assert.deepStrictEqual(session.writes, ['y']);
  });

  it('fails closed when a fresh provider snapshot is unavailable', async () => {
    const before = codexApproval();
    const session = fakeSession('provider-snapshot-missing');
    const { handled } = await approvalAgent.handleApprovalCheck(
      session.id,
      session,
      before,
      () => {},
      'codex',
      null,
      { snapshotProvider: async () => null, scheduleTimeoutMs: 1000 },
    );

    assert.strictEqual(handled, false);
    assert.deepStrictEqual(session.writes, []);
  });
});
