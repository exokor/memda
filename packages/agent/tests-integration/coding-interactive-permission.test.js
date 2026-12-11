'use strict';

// End-to-end guard for the fix: an INTERACTIVE coding run that hits a permission
// prompt must WAIT for the user (stay pending, run still in-flight) instead of
// auto-denying after a timeout, and must RESUME and execute the command once
// approved. Exercises the real runAgentLoop -> PermissionService(WAIT_FOR_REPLY)
// -> ask -> reply wiring (the exact path the bug lived in).

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

const orchestrator = require('../coding-orchestrator');
const { PermissionService, clearPendingPermissions } = require('../coding/permission-service');
const { waitFor } = require('../../../tools/wait-for');

// REPLACE_SLEEP_WITH_WAITFOR: shared poll for the pending permission
// request. waitFor owns the deadline (the tier hang guard), so the first
// runAgentLoop in a process may pay its variable cold-start cost without any
// shorter bound of its own.
function pollForPendingPermission(observer) {
  return waitFor(() => {
    const list = observer.list({});
    return list.length ? list[0] : null;
  }, { intervalMs: 20, label: 'pending permission request' });
}

function replyToPending(service, pending, reply) {
  return service.reply({
    requestId: pending.id,
    schemaVersion: 2,
    resolutionId: `res_${crypto.randomUUID()}`,
    expected: pending.intent,
    reply,
    decision: reply === 'deny' ? 'deny' : 'allow',
    mode: 'once',
  });
}

test('interactive runAgentLoop waits on a permission prompt and resumes after approval', async () => {
  clearPendingPermissions();
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-perm-wait-'));
  const target = path.join(cwd, 'delete-me.txt');
  fs.writeFileSync(target, 'delete me');
  let turns = 0;
  const provider = {
    type: 'fake-perm',
    async *chatStream() {
      turns += 1;
      if (turns === 1) {
        // Use an immutable destructive-ask command. Unlisted non-destructive shell
        // commands can become sandbox-allowed as policy evolves and would stop
        // exercising the interactive wait contract.
        yield { type: 'tool_call', data: { id: 'rm', name: 'run_shell', input: { command: `rm ${target}` } } };
        yield { type: 'finish', data: { stopReason: 'tool_use', usage: { input: 10, output: 5 }, model: 'fake-perm', provider: 'fake-perm' } };
        return;
      }
      yield { type: 'text_delta', data: { text: 'Created the directory as requested.' } };
      yield { type: 'finish', data: { stopReason: 'end_turn', usage: { input: 10, output: 5 }, model: 'fake-perm', provider: 'fake-perm' } };
    },
  };

  const runPromise = orchestrator.runAgentLoop('Create the directory.', {
    cwd,
    provider,
    model: 'fake-perm',
    maxTurns: 4,
    // Interactive: not headless, not benchmark -> must wait for approval.
    headless: false,
    persistTranscript: false,
  });

  // A pending permission request must appear (shared pending map across instances).
  const observer = new PermissionService();
  const pending = await pollForPendingPermission(observer).catch(() => null);
  assert.ok(pending, 'interactive run should create a pending permission request');
  assert.equal(pending.tool, 'run_shell');

  // ...and the run must still be blocked waiting (not auto-denied / finished):
  // once the event loop has turned, the run promise is still pending. Only the
  // reply below can settle it — no auto-deny timer may.
  let runSettled = false;
  runPromise.then(() => { runSettled = true; }, () => { runSettled = true; });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(runSettled, false, 'run must block on approval, not time out and stop');

  // Approve -> the command executes and the agent runs to completion.
  replyToPending(observer, pending, 'once');
  const result = await runPromise;

  assert.equal(fs.existsSync(target), false, 'the approved delete command should have executed');
  const ranTools = (result.log || []).flatMap((t) => (t.toolCalls || []).map((c) => c.name));
  assert.ok(ranTools.includes('run_shell'), 'run_shell tool should have run after approval');

  fs.rmSync(cwd, { recursive: true, force: true });
});

// Regression guard: the coding runtime must forward permission/lane events to
// onProgress with their TOP-LEVEL `type` intact. CTM (server.js onEvent keys on
// event.type === 'lane_event'/'permission_resolved') and the browser
// (memda-session.js switch(ev.type) -> case 'permission_request') both dispatch
// on the top-level type. A prior wrapper in coding-orchestrator collapsed every
// non-tool event into {phase,step,message,detail:evt} -> top-level type was lost
// -> the live approval card never rendered and the session never flipped to
// "Needs You", so the turn parked until a manual reload. This asserts the events
// stay un-wrapped end-to-end through runAgentLoop.
test('interactive runAgentLoop forwards permission_request + lane_event to onProgress with top-level type', async () => {
  clearPendingPermissions();
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-perm-evt-'));
  const target = path.join(cwd, 'delete-me.txt');
  fs.writeFileSync(target, 'delete me');
  let turns = 0;
  const provider = {
    type: 'fake-perm-evt',
    async *chatStream() {
      turns += 1;
      if (turns === 1) {
        // Keep this on the immutable destructive-ask path; sandbox policy changes
        // must not silently turn the approval-event regression into an allow test.
        yield { type: 'tool_call', data: { id: 'rm', name: 'run_shell', input: { command: `rm ${target}` } } };
        yield { type: 'finish', data: { stopReason: 'tool_use', usage: { input: 1, output: 1 }, model: 'fake-perm-evt', provider: 'fake-perm-evt' } };
        return;
      }
      yield { type: 'text_delta', data: { text: 'Done.' } };
      yield { type: 'finish', data: { stopReason: 'end_turn', usage: { input: 1, output: 1 }, model: 'fake-perm-evt', provider: 'fake-perm-evt' } };
    },
  };

  const progressEvents = [];
  const runPromise = orchestrator.runAgentLoop('Create the directory.', {
    cwd,
    provider,
    model: 'fake-perm-evt',
    maxTurns: 4,
    headless: false,
    persistTranscript: false,
    onProgress: (event) => progressEvents.push(event),
  });

  const observer = new PermissionService();
  const pending = await pollForPendingPermission(observer).catch(() => null);
  assert.ok(pending, 'a pending permission request should appear');
  replyToPending(observer, pending, 'once');
  await runPromise;

  const permEvent = progressEvents.find((e) => e && e.type === 'permission_request');
  assert.ok(permEvent, 'a top-level type:permission_request progress event must be forwarded (not wrapped in {message,detail})');
  assert.equal(permEvent.tool, 'run_shell');
  assert.ok(permEvent.permId, 'permission_request event must carry a top-level permId for the card');

  const waitingLane = progressEvents.find((e) => e && e.type === 'lane_event'
    && (e.data?.name === 'session.waiting' || e.name === 'session.waiting'));
  assert.ok(waitingLane, 'a top-level type:lane_event (session.waiting) must be forwarded so CTM flips to "Needs You"');

  // The wrapped form (no top-level type, payload buried in detail) must NOT be how
  // these structured events are delivered.
  const wrappedPerm = progressEvents.find((e) => e && !e.type && e.detail && e.detail.type === 'permission_request');
  assert.equal(wrappedPerm, undefined, 'permission_request must not be delivered wrapped in {message,detail}');

  fs.rmSync(cwd, { recursive: true, force: true });
});

// The client approval card must only offer the options the server
// actually granted for a destructive ask — allow_once/deny, no "always"
// escalation. That contract is carried end to end on the top-level
// `permission_request` progress event's `approvalOptions` field (stream-
// processor.js onPermissionAsked -> this._emit -> runAgentLoop onProgress),
// the same field memda-session.js's renderPermissionCard() reads to decide
// which buttons to render (all four when the field is absent/empty).
test('interactive runAgentLoop forwards approvalOptions ["allow_once","deny"] on the permission_request event for a destructive ask', async () => {
  clearPendingPermissions();
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-perm-destructive-'));
  const target = path.join(cwd, 'delete-me.txt');
  fs.writeFileSync(target, 'bye');
  let turns = 0;
  const provider = {
    type: 'fake-perm-destructive',
    async *chatStream() {
      turns += 1;
      if (turns === 1) {
        yield { type: 'tool_call', data: { id: 'rm1', name: 'run_shell', input: { command: `rm ${target}` } } };
        yield { type: 'finish', data: { stopReason: 'tool_use', usage: { input: 1, output: 1 }, model: 'fake-perm-destructive', provider: 'fake-perm-destructive' } };
        return;
      }
      yield { type: 'text_delta', data: { text: 'Deleted.' } };
      yield { type: 'finish', data: { stopReason: 'end_turn', usage: { input: 1, output: 1 }, model: 'fake-perm-destructive', provider: 'fake-perm-destructive' } };
    },
  };

  const progressEvents = [];
  const runPromise = orchestrator.runAgentLoop('Delete the file.', {
    cwd,
    provider,
    model: 'fake-perm-destructive',
    maxTurns: 4,
    headless: false,
    persistTranscript: false,
    onProgress: (event) => progressEvents.push(event),
  });

  const observer = new PermissionService();
  const pending = await pollForPendingPermission(observer).catch(() => null);
  assert.ok(pending, 'a pending destructive-ask permission request should appear');
  assert.deepEqual(pending.metadata?.approvalOptions, ['allow_once', 'deny']);
  replyToPending(observer, pending, 'deny');
  await runPromise;

  const permEvent = progressEvents.find((e) => e && e.type === 'permission_request');
  assert.ok(permEvent, 'a top-level type:permission_request progress event must be forwarded');
  assert.equal(permEvent.tool, 'run_shell');
  assert.deepEqual(permEvent.approvalOptions, ['allow_once', 'deny'],
    'the client-facing permission_request event must carry the destructive-ask option set so the approval card renders only Allow-once/Deny');

  fs.rmSync(cwd, { recursive: true, force: true });
});
