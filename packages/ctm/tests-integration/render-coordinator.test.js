'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');

const {
  MAX_PENDING_RECORDS,
  RenderCoordinator,
} = require(path.resolve(__dirname, '../public/js/render-coordinator.js'));

function waitForWork() {
  return new Promise(resolve => setTimeout(resolve, 0));
}

test('hidden sessions retain only latest keyed state until their view becomes visible', async () => {
  const commits = [];
  let visible = false;
  const coordinator = new RenderCoordinator({
    sessionId: 's-1',
    isVisible: () => visible,
    commit: record => commits.push(record.event.text),
  });

  coordinator.update({ id: 'm-1', text: 'first' });
  coordinator.update({ id: 'm-1', text: 'latest' });
  await waitForWork();
  assert.deepEqual(commits, [], 'hidden state changes do not touch the DOM');

  visible = true;
  coordinator.setVisible(true);
  await coordinator.flush();
  assert.deepEqual(commits, ['latest']);
  assert.equal(coordinator.revision, 2);
  assert.equal(coordinator.records.size, 0, 'committed payloads do not remain retained');
});

test('hidden unique-event state is bounded and retains the newest identities', async () => {
  const coordinator = new RenderCoordinator({
    sessionId: 's-hidden-scale',
    isVisible: () => false,
  });

  for (let index = 0; index < 10_000; index += 1) {
    coordinator.update({ id: `message-${index}`, text: `event-${index}` });
  }
  await waitForWork();

  assert.equal(coordinator.records.size, MAX_PENDING_RECORDS);
  assert.equal(coordinator.dirty.size, MAX_PENDING_RECORDS);
  assert.equal(coordinator.records.has('message:message-0'), false);
  assert.equal(coordinator.records.has('message:message-9999'), true);
});

test('a newer revision aborts stale cooperative work and only commits the replacement', async () => {
  const commits = [];
  let releaseFirst;
  const firstStarted = new Promise(resolve => { releaseFirst = resolve; });
  const coordinator = new RenderCoordinator({
    sessionId: 's-2',
    isVisible: () => true,
    yieldTask: async () => { await firstStarted; },
    now: (() => { let tick = 0; return () => ++tick * 9; })(),
    commit: async (record) => commits.push(record.event.text),
  });

  coordinator.update({ id: 'm-1', text: 'stale' });
  await waitForWork();
  coordinator.update({ id: 'm-1', text: 'fresh' });
  releaseFirst();
  await coordinator.flush();

  assert.deepEqual(commits, ['fresh']);
  assert.equal(coordinator.revision, 2);
});

test('a revision superseded during commit is reconciled again instead of being stranded', async () => {
  const commits = [];
  let releaseFirst;
  let startedFirst;
  const firstStarted = new Promise(resolve => { startedFirst = resolve; });
  const firstGate = new Promise(resolve => { releaseFirst = resolve; });
  const coordinator = new RenderCoordinator({
    sessionId: 's-mid-commit',
    isVisible: () => true,
    yieldTask: async () => {},
    commit: async (record) => {
      commits.push(record.event.text);
      if (commits.length === 1) {
        startedFirst();
        await firstGate;
      }
    },
  });

  coordinator.update({ id: 'm-1', text: 'first' });
  await firstStarted;
  coordinator.update({ id: 'm-1', text: 'newer' });
  releaseFirst();
  await coordinator.flush();

  assert.deepEqual(commits, ['first', 'newer']);
  assert.equal(coordinator.records.size, 0);
  assert.equal(coordinator.dirty.size, 0);
});

test('invalidating a coordinator prevents an old view commit after a view switch', async () => {
  const commits = [];
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const coordinator = new RenderCoordinator({
    sessionId: 's-view',
    isVisible: () => true,
    yieldTask: async () => { await gate; },
    commit: record => commits.push(record.event.text),
  });

  coordinator.update({ id: 'm-1', text: 'latest' });
  await waitForWork();
  coordinator.invalidate();
  release();
  await coordinator.flush();

  assert.deepEqual(commits, ['latest'], 'only the post-switch revision commits');
  assert.equal(coordinator.revision, 2);
});

test('node identities are addressable by message id, parent uuid, and turn id', () => {
  const coordinator = new RenderCoordinator({ sessionId: 's-3' });
  const node = { dataset: { messageId: 'm-1', parentUuid: 'p-1', turnId: 't-1' } };

  coordinator.indexNode(node);
  assert.equal(coordinator.findNode({ messageId: 'm-1' }), node);
  assert.equal(coordinator.findNode({ parentUuid: 'p-1' }), node);
  assert.equal(coordinator.findNode({ turnId: 't-1' }), node);

  coordinator.unindexNode(node);
  assert.equal(coordinator.findNode({ messageId: 'm-1' }), null);
});

test('removing a subtree clears descendant identities', () => {
  const coordinator = new RenderCoordinator({ sessionId: 's-subtree' });
  const child = { dataset: { messageId: 'm-child', parentUuid: 'p-child' }, children: [] };
  const turn = { dataset: { turnId: 't-parent' }, children: [child] };

  coordinator.indexSubtree(turn);
  coordinator.unindexSubtree(turn);

  assert.equal(coordinator.findNode({ turnId: 't-parent' }), null);
  assert.equal(coordinator.findNode({ messageId: 'm-child' }), null);
  assert.equal(coordinator.findNode({ parentUuid: 'p-child' }), null);
});

test('cooperative work yields after an eight millisecond budget without RAF', async () => {
  let yielded = 0;
  const commits = [];
  const coordinator = new RenderCoordinator({
    sessionId: 's-4',
    isVisible: () => true,
    budgetMs: 8,
    now: (() => { let tick = 0; return () => (tick++ % 2 === 0 ? 0 : 9); })(),
    yieldTask: async () => { yielded += 1; },
    commit: record => commits.push(record.key),
  });

  coordinator.update({ id: 'm-1', text: 'one' });
  coordinator.update({ id: 'm-2', text: 'two' });
  await coordinator.flush();

  assert.deepEqual(commits, ['message:m-1', 'message:m-2']);
  assert.ok(yielded >= 1, 'work is cooperatively continued after the budget');
});

test('callers cannot raise the render slice above eight milliseconds', () => {
  const coordinator = new RenderCoordinator({ sessionId: 's-budget', budgetMs: 500 });
  assert.equal(coordinator.budgetMs, 8);
});

test('render coordinator has no independent turn eviction ownership', () => {
  const coordinator = new RenderCoordinator({ sessionId: 's-window-owned' });
  assert.equal(coordinator.evictTurns, undefined);
});

test('disposing a coordinator releases pending payloads and indexed DOM nodes', () => {
  const coordinator = new RenderCoordinator({ sessionId: 's-dispose', isVisible: () => false });
  const node = { dataset: { messageId: 'm-1', turnId: 't-1' } };
  coordinator.indexNode(node);
  coordinator.trackRenderedTurn(node);
  coordinator.update({ id: 'm-1', text: 'pending' });

  coordinator.dispose();

  assert.equal(coordinator.records.size, 0);
  assert.equal(coordinator.dirty.size, 0);
  assert.equal(coordinator.messageNodes.size, 0);
  assert.equal(coordinator.turnNodes.size, 0);
  assert.equal(coordinator.renderedTurnCount, 0);
  assert.equal(coordinator.container, null);
});

test('rendered turn count is maintained incrementally between full reindexes', () => {
  const coordinator = new RenderCoordinator({ sessionId: 's-turns' });
  const first = { dataset: { turnId: 'turn-1' } };
  const second = { dataset: { turnId: 'turn-2' } };

  coordinator.setRenderedTurns([first]);
  coordinator.trackRenderedTurn(second);
  coordinator.untrackRenderedTurn(first);

  assert.equal(coordinator.renderedTurnCount, 1);
  assert.deepEqual(coordinator.renderedTurnNodes(), [second]);
});

test('stream view wires coordinator rendering, scoped linkification, and non-RAF continuations', () => {
  const root = path.resolve(__dirname, '..');
  const source = fs.readFileSync(path.join(root, 'public/js/stream-view.js'), 'utf8');
  const index = fs.readFileSync(path.join(root, 'public/index.html'), 'utf8');
  const applyStart = source.indexOf('function _applyConversationLiveEvent(');
  const applyEnd = source.indexOf('\nfunction _renderConversationState', applyStart);
  const applySource = source.slice(applyStart, applyEnd);

  assert.ok(index.indexOf('js/render-coordinator.js') < index.indexOf('js/stream-view.js'),
    'the coordinator loads before stream view');
  assert.match(source, /CTMRenderCoordinator\.RenderCoordinator/);
  // The Conv tab folds a live row into the timeline store (re-projecting the changed turn);
  // Review's string path keeps the coordinator append.
  assert.match(applySource, /controller\.deliverLive\(row, \{/);
  assert.match(applySource, /coordinator\.update\(msg\)/);
  assert.doesNotMatch(applySource, /_linkConversationDocumentReferences\(container, container\)/);
  assert.match(source, /function _conversationRenderYield\(\) \{\s*return typeof ctmYield === 'function' \? ctmYield\(\) : Promise\.resolve\(\);\s*\}/);
  assert.doesNotMatch(source, /new MessageChannel|scheduler\.yield/);
  assert.match(source, /_refreshCoordinatorRenderedTurns\(coordinator, convView\)/);
  assert.match(source, /beforeCommit: \(\{ coordinator: activeCoordinator \}\)/);
  assert.match(source, /_pendingConversationPages: new Map\(\)/);
  assert.match(source, /_renderConversationWindowTurns\(\s*sessionId,\s*job\.convView,\s*job\.window\.turns,/);
  assert.doesNotMatch(source, /_pruneConversationTurns|evictTurns|conversation-history-placeholder/);
  assert.match(source, /_conversationControllers\?\.dispose\?\.\(sessionId, 'tab-destroyed'\)/);
  assert.match(source, /_findDuplicateConversationPromptTurn\(container, msg\)/);
  assert.match(source, /coordinator\.unindexSubtree\(existing\)/);
  for (const span of ['render.event_apply', 'render.message_render', 'render.linkify', 'render.reconcile']) {
    assert.match(source, new RegExp(span.replace('.', '\\.')));
  }
  assert.doesNotMatch(source, /function _conversationScrollAnchorCandidates/);
  assert.doesNotMatch(source.slice(source.indexOf('function _conversationRenderYield'), source.indexOf('\nfunction _conversationTopLevelKey')),
    /requestAnimationFrame/);
  const promptJumpStart = source.indexOf('function _conversationPromptTurnAtReadingEdge');
  const promptJumpEnd = source.indexOf('\nfunction _conversationPromptJumpPreview', promptJumpStart);
  const promptJumpSource = source.slice(promptJumpStart, promptJumpEnd);
  assert.match(promptJumpSource, /document\.elementsFromPoint/);
  assert.doesNotMatch(promptJumpSource, /querySelectorAll/);
});
