'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { Terminal } = require('@xterm/headless');
const { waitFor } = require('../../../tools/wait-for');
const { computeAnsiPatch } = require('../lib/state-sync/cell-diff');
const { viewportFingerprint } = require('../lib/headless-term-service');
const headlessService = require('../lib/headless-term-service');
const stateSyncClient = require('../public/js/state-sync-client');
const {
  createCompletedSyncFrameCoalescer,
  shouldReleaseCompletedInteractiveSyncFrame,
} = require('../lib/terminal-output-flush');
const { coalesceSyncFrames, SYNC_ON, SYNC_OFF } = require('../lib/coalesce-sync-frames');
const { createTerminalClassifierCarry } = require('../lib/terminal-output-classifier');
const { createBoundedOutputHold } = require('../lib/bounded-output-hold');
const { createInteractionConvergenceBudget } = require('../lib/interaction-convergence-budget');
const { detectAgentType } = require('../public/js/agent-command');
const { installAttachmentRuntime } = require('../lib/session-create/attachment');
const fixture = require('./fixtures/codex-status-pty');

const write = (term, data) => new Promise((resolve) => term.write(data, resolve));

// Drive the REAL `_holdOrCompleteInteractiveSyncFrame` (lib/session-create/attachment.js)
// with the real coalescer + release predicate + agent detection, so the "which bytes are released
// while a torn frame trails" contract is executed, not copied.
function createInteractiveSyncRuntime(cmd) {
  const runtime = {
    id: 'interactive-sync-frame-session',
    session: { cmd },
    sessionEvents: { emit() {} },
    recordSessionDiagnostic() {},
    _flushRedrawMarkers: { DEFAULT_TAIL_BYTES: 64 },
    INTERACTIVE_SYNC_TORN_FRAME_MS: 250,
    coalesceSyncFrames,
    createCompletedSyncFrameCoalescer,
    createTerminalClassifierCarry,
    createBoundedOutputHold,
    createInteractionConvergenceBudget,
    shouldReleaseCompletedInteractiveSyncFrame,
    detectAgentType,
  };
  installAttachmentRuntime(runtime);
  return runtime;
}

// A complete synchronized frame. `full` => leading full-screen clear (the "latest frame wins"
// boundary the coalescer keys on).
function syncFrame(label, full = false) {
  return SYNC_ON + (full ? '\x1b[2J\x1b[3J\x1b[H' : '') + '\x1b[1;1H\x1b[K' + label + SYNC_OFF;
}

// The Claude composer redraw batch the sticky-block spec replays: boot banner + N obsolete
// synchronized frames + the final full-clear frame.
function composerRedrawBatch(staleCount = 24) {
  let batch = '===CLAUDE_COMPOSER_BOOT===\r\n';
  for (let i = 0; i < staleCount; i += 1) batch += syncFrame(`CLAUDE_STALE_FRAME_${i}`);
  return batch + syncFrame('CLAUDE_LATEST_PROMPT_READY', true);
}

async function replayStateSyncFrames(name, outputFrames) {
  const id = `codex-${name}-${Date.now()}`;
  const client = new Terminal({ cols: 150, rows: 36, scrollback: 1000, allowProposedApi: true });
  const session = {};
  const frames = [];
  headlessService.bindHeadlessTerminalService({
    postMessage: (msg) => {
      if (!msg || msg.type !== 'frame' || msg.sessionId !== id) return;
      frames.push(msg);
      stateSyncClient.applyFrame(session, client, msg, {
        sendAck: (seq) => headlessService.handleMessage({
          type: 'ack', sessionId: id, seq, clientId: 'test-viewer', socketGeneration: 1,
        }),
      });
    },
  });
  await headlessService.handleMessage({ type: 'create', sessionId: id, cols: 150, rows: 36 });
  // A frame is minted only from a per-viewer delivery -- a real client must attach
  // before the worker will emit anything.
  await headlessService.handleMessage({ type: 'client-attached', sessionId: id, clientId: 'test-viewer', socketGeneration: 1 });
  // 'set-visibility' is
  // replaced by 'set-viewing' -- attach alone no longer implies visibility.
  await headlessService.handleMessage({
    type: 'set-viewing', sessionId: id, viewers: [{ clientId: 'test-viewer', socketGeneration: 1 }],
  });
  // Gaining the viewer forces its own immediate (blank) keyframe -- ack it so one-frame-in-
  // flight does not hold the real initial-output frame below.
  await waitFor(() => frames.some((f) => f.sessionId === id), {
    intervalMs: 10, label: `gain-keyframe settled for ${id}`,
  });
  const gainFrame = frames.find((f) => f.sessionId === id);
  if (gainFrame) {
    await headlessService.handleMessage({
      type: 'ack', sessionId: id, seq: gainFrame.seq, clientId: 'test-viewer', socketGeneration: 1,
    });
  }
  // EVENT: each feed mints one delivery for this viewer. Wait for that frame to reach
  // the client's postMessage handler (which queues the paint synchronously), then drain the
  // terminal's write queue -- an empty write's callback runs after every write queued before it --
  // so the grid is read only after the paint, with no elapsed-time window.
  const framesBeforeInitial = frames.length;
  await headlessService.handleMessage({ type: 'feed', sessionId: id, data: fixture.initial });
  await waitFor(() => frames.length > framesBeforeInitial, { intervalMs: 10, label: `initial frame delivered for ${id}` });
  await write(client, '');
  const before = client.buffer.active.baseY;
  for (const frame of outputFrames) {
    const framesBeforeFeed = frames.length;
    await headlessService.handleMessage({ type: 'feed', sessionId: id, data: frame });
    await waitFor(() => frames.length > framesBeforeFeed, { intervalMs: 10, label: `frame delivered for ${id}` });
    await write(client, '');
  }
  await headlessService.handleMessage({ type: 'destroy', sessionId: id });
  return { before, after: client.buffer.active.baseY, frames };
}

function gridFrom(term) {
  const buf = term.buffer.active;
  const rowAnsi = [];
  for (let row = 0; row < term.rows; row += 1) {
    const line = buf.getLine(buf.baseY + row);
    rowAnsi.push(line ? line.translateToString(true).replace(/\s+$/, '') : '');
  }
  return {
    cols: term.cols,
    rows: term.rows,
    rowAnsi,
    baseRow: buf.baseY,
    cursor: { row: buf.cursorY + 1, col: buf.cursorX + 1 },
  };
}

test('completed Codex synchronized frames release immediately by default', () => {
  assert.equal(
    shouldReleaseCompletedInteractiveSyncFrame('codex', true),
    true,
    'a complete Codex redraw must not wait on a timer that event-loop stalls can stretch'
  );
  assert.equal(shouldReleaseCompletedInteractiveSyncFrame('claude', true), false);
  assert.equal(shouldReleaseCompletedInteractiveSyncFrame('codex', false), false);
});

test('a released complete frame is coalesced even when an unterminated frame trails it', () => {
  // The released prefix must be the COALESCED bytes, never the raw slice taken before
  // coalescing. The trailing unterminated frame stays behind raw, so the next frame that
  // completes it is delivered on its own.
  const runtime = createInteractiveSyncRuntime('/usr/bin/codex');
  const torn = SYNC_ON + '\x1b[1;1HCLAUDE_TORN_TAIL';
  const released = runtime._holdOrCompleteInteractiveSyncFrame(composerRedrawBatch() + torn, true);

  assert.equal(released.held, false, 'a complete Codex frame releases immediately instead of waiting on a timer');
  assert.ok(released.batch.includes('CLAUDE_LATEST_PROMPT_READY'), 'the final frame is delivered');
  assert.ok(
    !released.batch.includes('CLAUDE_STALE_FRAME_'),
    'obsolete synchronized frames before the last full clear must never reach the payload'
  );
  assert.ok(
    !released.batch.includes('CLAUDE_TORN_TAIL'),
    'the unterminated frame is not delivered as part of the completed batch'
  );

  // The torn tail stayed raw in the buffer; the call that completes it releases it.
  const completed = runtime._holdOrCompleteInteractiveSyncFrame(`${SYNC_ON}\x1b[1;1HCLAUDE_TORN_TAIL${SYNC_OFF}`, true);
  assert.equal(completed.held, false, 'completing the trailing frame releases it');
  assert.ok(completed.batch.includes('CLAUDE_TORN_TAIL'), 'the completed tail is delivered');
});

test('a Claude session with a trailing torn frame stays on its bounded backstop (release is Codex-only)', () => {
  // Documents the reach of the release predicate above: `shouldReleaseCompletedInteractiveSyncFrame`
  // is Codex-only, so the same trailing-torn-frame batch must keep being held for Claude -- the
  // change coalesces the released bytes, it does not move the release boundary.
  const runtime = createInteractiveSyncRuntime('/tmp/ctm-fake-claude-composer-node');
  const held = runtime._holdOrCompleteInteractiveSyncFrame(
    composerRedrawBatch() + `${SYNC_ON}\x1b[1;1HCLAUDE_TORN_TAIL`,
    true
  );
  assert.equal(held.held, true, 'Claude keeps the batch buffered behind the torn-frame timer');
  assert.equal(held.batch, '');
});

test('state-sync preserves Codex /status history semantics without duplicate footer scrollout', async () => {
  const { before, after, frames } = await replayStateSyncFrames('status', fixture.statusFrames);
  assert.ok(frames.length >= 2, 'worker emitted initial and status frames');
  assert.equal(after - before, fixture.expectedScrollDelta, '/status adds its output to native terminal history once');
});

test('state-sync honors the sanitized /model scrollback purge without replaying old history', async () => {
  const { before, after, frames } = await replayStateSyncFrames('model', fixture.modelFrames);
  assert.ok(frames.some((frame) => frame.clearScrollback === true), 'provider clear intent reaches the client');
  assert.equal(before, 0, 'fixture starts without browser scrollback');
  assert.equal(after, 0, 'provider purge remains authoritative after the selector closes');
});

test('state-sync patch converges after /status without a repair reflow', async () => {
  const options = { cols: 150, rows: 36, scrollback: 1000, allowProposedApi: true };
  const server = new Terminal(options);
  const client = new Terminal(options);
  await Promise.all([write(server, fixture.initial), write(client, fixture.initial)]);
  const previous = gridFrom(server);

  await write(server, fixture.status);
  const next = gridFrom(server);
  const scrolledOutRows = [];
  const serverBuffer = server.buffer.active;
  for (let row = previous.baseRow; row < next.baseRow; row += 1) {
    const line = serverBuffer.getLine(row);
    scrolledOutRows.push(line ? line.translateToString(true).replace(/\s+$/, '') : '');
  }
  const patch = computeAnsiPatch(previous, next, { scrolledOutRows }).ansi;
  assert.ok(patch, 'the status transition emits a state-sync patch');
  await write(client, patch);

  assert.equal(client.buffer.active.baseY, server.buffer.active.baseY);
  assert.equal(viewportFingerprint(client), viewportFingerprint(server));

  const stable = computeAnsiPatch(next, gridFrom(server));
  assert.equal(stable.ansi, '', 'the settled status frame needs no follow-up repair');
});
