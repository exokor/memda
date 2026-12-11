'use strict';

// @test-inputs: ../public/js/core/owner-waiting-rule.js

// The ONE owner-waiting rule. Desktop pill / popover / sidebar
// header, the phone tile/pill/cards and the server's waiting-input push all read this module, so it is
// the single place that decides WHOSE wait a needs-you row is and WHAT the owner must do.
//
// The fixtures below are SYNTHETIC (ids "sess-*", titles "lane alpha" / "my session", machine
// "box-beta") — never a real session, title or transcript.
//
// Pure strings and objects: no DOM, no port, no process. Tier: unit.

const { test } = require('node:test');
const assert = require('node:assert/strict');

const rule = require('../public/js/core/owner-waiting-rule.js');
const { ownerWaitingVerdict, ownerWaitingRows } = rule;

// ── Whose action ────────────────────────────────────────────────────────────────────────────
test('a program TL lane waiting on a dialog is NOT the owner\'s — routeTo em', () => {
  const verdict = ownerWaitingVerdict({ id: 'sess-lane', program: { role: 'tl', label: 'lane alpha' }, wait: { kind: 'dialog' } });
  assert.equal(verdict.owner, false);
  assert.equal(verdict.routeTo, 'em');
  assert.equal(verdict.kind, 'dialog');
});

test('a delegated worker is NOT the owner\'s — routeTo lead (flag and role field)', () => {
  assert.equal(ownerWaitingVerdict({ id: 'w1', worker: true, wait: { kind: 'input' } }).routeTo, 'lead');
  const byRole = ownerWaitingVerdict({ id: 'w2', agentRole: 'worker', wait: { kind: 'approval' } });
  assert.equal(byRole.owner, false);
  assert.equal(byRole.routeTo, 'lead');
  assert.equal(ownerWaitingVerdict({ id: 'w3', agent_role: 'worker' }).owner, false);
});

test('an EM row waiting is the owner\'s own work', () => {
  const verdict = ownerWaitingVerdict({ id: 'sess-em', program: { role: 'em', label: 'prog one' }, wait: { kind: 'input' } });
  assert.equal(verdict.owner, true);
  assert.equal(verdict.routeTo, 'owner');
});

test('an owner\'s own non-program session, and a bare id string, are owner work', () => {
  assert.equal(ownerWaitingVerdict({ id: 'my session', wait: { kind: 'input' } }).owner, true);
  const bare = ownerWaitingVerdict('sess-bare');
  assert.equal(bare.owner, true);
  assert.equal(bare.action, rule.OWNER_WAITING_ANY_ELSE_ACTION);
  assert.equal(bare.why, 'reason: unknown');
});

test('an owner-tier lane approval is the owner\'s (the owner-tier safety net)', () => {
  const verdict = ownerWaitingVerdict({ id: 'sess-lane', program: { role: 'tl', label: 'lane alpha', approval: { tier: 'owner' } } });
  assert.equal(verdict.owner, true);
  assert.equal(verdict.routeTo, 'owner');
  assert.ok(verdict.why.includes('escalated to you'));
  assert.ok(verdict.why.includes('lane alpha'));
  assert.equal(verdict.action, "Approve or deny the lane's request");
});

test('an escalated lane question is the owner\'s', () => {
  const verdict = ownerWaitingVerdict({ id: 'sess-lane', program: { role: 'tl', label: 'lane beta', question: { state: 'escalated' } } });
  assert.equal(verdict.owner, true);
  assert.equal(verdict.action, "Answer the lane's escalated question");
  assert.ok(verdict.why.includes('escalated to you'));
});

test('a lane whose question is only OPEN (not escalated) stays its EM\'s', () => {
  assert.equal(ownerWaitingVerdict({ id: 'sess-lane', program: { role: 'tl', question: { state: 'open' } } }).owner, false);
});

// ── What the owner must do ──────────────────────────────────────────────────────────────────
test('an approval wait names the command and reads "Approve or deny: …"', () => {
  const verdict = ownerWaitingVerdict({ id: 'sess-1', wait: { kind: 'approval', approval: { description: 'git push origin main' } } });
  assert.equal(verdict.owner, true);
  assert.ok(verdict.action.startsWith('Approve or deny:'));
  assert.ok(verdict.action.includes('git push origin main'));
  assert.equal(verdict.why, 'a tool needs your permission');
});

test('one case per action-table row', () => {
  const row = (wait) => ownerWaitingVerdict({ id: 's', wait: wait }).action;
  assert.equal(row({ kind: 'permission', approval: { command: 'npm test' } }), 'Approve or deny: npm test');
  assert.equal(row({ kind: 'plan' }), 'Approve or reject its plan');
  assert.equal(row({ kind: 'choice' }), 'Pick an option in its terminal menu');
  assert.equal(row({ kind: 'dialog' }), 'Answer the dialog in its terminal');
  assert.equal(row({ kind: 'notice' }), 'Acknowledge the notice in its terminal');
  assert.equal(row({ kind: 'stalled' }), 'Check it: no recent output');
  assert.equal(row({ kind: 'interrupted' }), 'Resume it: its turn was interrupted');
  assert.equal(row({ kind: 'input' }), 'Reply: it is waiting for your next prompt');
  assert.equal(row({ kind: 'idle' }), 'Reply: it is waiting for your next prompt');
  assert.equal(row({ kind: 'something-else' }), rule.OWNER_WAITING_ANY_ELSE_ACTION);
});

test('the approval target falls back description → command → label → "a tool request"', () => {
  const target = (wait) => ownerWaitingVerdict({ id: 's', wait: wait }).action;
  assert.equal(target({ kind: 'approval', approval: { command: 'ls' } }), 'Approve or deny: ls');
  assert.equal(target({ kind: 'approval', label: 'a tool wants to run' }), 'Approve or deny: a tool wants to run');
  assert.equal(target({ kind: 'approval' }), 'Approve or deny: a tool request');
});

test('the approval description is truncated to 80 chars', () => {
  const action = ownerWaitingVerdict({ id: 's', wait: { kind: 'approval', approval: { description: 'x'.repeat(200) } } }).action;
  assert.equal(action.length, 'Approve or deny: '.length + rule.OWNER_WAITING_APPROVAL_MAX);
});

test('the kind comes from waitingReason, else statusReason/reason, else wait.kind, prefix stripped', () => {
  assert.equal(ownerWaitingVerdict({ id: 's', waitingReason: 'dialog' }).action, 'Answer the dialog in its terminal');
  assert.equal(ownerWaitingVerdict({ id: 's', statusReason: 'waiting:stalled' }).action, 'Check it: no recent output');
  assert.equal(ownerWaitingVerdict({ id: 's', reason: 'waiting:plan' }).action, 'Approve or reject its plan');
  // The "anything else" line names the RAW reason (with its prefix stripped for the kind, kept for why).
  const unknown = ownerWaitingVerdict({ id: 's', statusReason: 'waiting:weird' });
  assert.equal(unknown.action, rule.OWNER_WAITING_ANY_ELSE_ACTION);
  assert.equal(unknown.why, 'reason: waiting:weird');
});

test('a raw reason outranks the projection\'s folded wait.kind (a dialog is not "reply")', () => {
  // lib/session-wait-projection.js:17-23 waitKindFromReason folds dialog/notice -> 'input' and
  // plan -> 'choice'. Reading wait.kind FIRST would tell the owner to "reply" to a blocking dialog;
  // the row's own raw reason must win.
  const dialog = ownerWaitingVerdict({ id: 's', waitingReason: 'dialog', wait: { kind: 'input' } });
  assert.equal(dialog.action, 'Answer the dialog in its terminal');
  assert.equal(dialog.why, 'a dialog is blocking it');
  const plan = ownerWaitingVerdict({ id: 's', statusReason: 'waiting:plan', wait: { kind: 'choice' } });
  assert.equal(plan.action, 'Approve or reject its plan');
  assert.equal(plan.why, 'it stopped at plan review');
});

test('wait.kind is the fallback when the row carries no reason at all', () => {
  const verdict = ownerWaitingVerdict({ id: 's', wait: { kind: 'approval', approval: { description: 'run a synthetic build' } } });
  assert.equal(verdict.action, 'Approve or deny: run a synthetic build');
  assert.equal(verdict.why, 'a tool needs your permission');
});

test('an interrupted turn tells the owner to resume it', () => {
  const verdict = ownerWaitingVerdict({ id: 's', waitingReason: 'interrupted' });
  assert.equal(verdict.action, 'Resume it: its turn was interrupted');
  assert.equal(verdict.why, 'a restart or stop cut its turn short');
});

// ── ownerWaitingRows ─────────────────────────────────────────────────────────────────────────────
test('ownerWaitingRows keeps only owner rows, in order, each carrying its .verdict', () => {
  const rows = [
    { id: 'sess-a', program: { role: 'tl', label: 'lane alpha' }, wait: { kind: 'dialog' } }, // lane → dropped
    { id: 'sess-b', wait: { kind: 'approval', approval: { description: 'git push' } } },      // owner
    'sess-c',                                                                                 // bare id → owner
    { id: 'sess-d', worker: true, wait: { kind: 'input' } },                                  // worker → dropped
  ];
  const kept = ownerWaitingRows(rows);
  assert.deepEqual(kept.map((r) => r.id), ['sess-b', 'sess-c']);
  assert.equal(kept[0].verdict.owner, true);
  assert.equal(kept[1].verdict.action, rule.OWNER_WAITING_ANY_ELSE_ACTION);
  // A shallow copy per row: the caller's row object is never mutated with a verdict.
  assert.equal('verdict' in rows[1], false);
});

test('ownerWaitingRows is pure and total: [] for a non-array, never throws', () => {
  assert.deepEqual(ownerWaitingRows(null), []);
  assert.deepEqual(ownerWaitingRows(undefined), []);
  assert.deepEqual(ownerWaitingRows({}), []);
  assert.equal(ownerWaitingVerdict(null).owner, true, 'a null row reads as owner work, never throws');
});

// ── the module surface ───────────────────────────────────────────────────────────────────────────
test('the module exposes both globals and CommonJS exports (classic <script> + node)', () => {
  assert.equal(typeof globalThis.CtmOwnerWaitingRule.ownerWaitingVerdict, 'function');
  assert.equal(typeof globalThis.CtmOwnerWaitingRule.ownerWaitingRows, 'function');
  assert.equal(typeof ownerWaitingVerdict, 'function');
  assert.equal(typeof ownerWaitingRows, 'function');
});
