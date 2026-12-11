'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { createRuntimeGoalInputKeyring } = require('../lib/runtime-goal-input-keyring');
const { BrowserSessionRegistry } = require('../lib/browser-session-registry');
const { BrowserSessionBroker } = require('../lib/browser-session-broker');

test('fresh process reconciles an external tab after terminal interaction DB commit before callback', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-terminal-external-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const registry = new BrowserSessionRegistry({ filePath: path.join(root, 'registry.json'), dataDir: root,
    keyring: createRuntimeGoalInputKeyring({ activeKid: 'v1', keys: { v1: Buffer.alloc(32, 37) } }) });
  let revokeEffects = 0;
  const revokedOperations = new Set();
  const adapter = {
    async open() { return { browser: {}, page: {} }; }, async navigate() {}, async observe() {}, async close() {},
    async prepareExternal({ origin, operationId }) { return { origin, preparedHandle: `prepared:${operationId}` }; },
    async attachPreparedExternal({ origin }) { return { origin, opaqueTabHandle: 'tab-1', handle: { external: true } }; },
    async reconcilePreparedExternal() { return { status: 'not_applied' }; },
    async revokeExternal({ revokeOperationId }) { revokeEffects += 1; revokedOperations.add(revokeOperationId); },
    async reconcileRevokeExternal({ revokeOperationId }) {
      return { status: revokedOperations.has(revokeOperationId) ? 'applied' : 'not_applied' };
    },
  };
  const common = { registry, adapter, dataDir: root, sweepIntervalMs: 60_000 };
  const first = new BrowserSessionBroker(common);
  const attached = await first.attachExternal({ ctmSessionId: 'session-1', providerTurnId: 'turn-1', toolCallId: 'call-1',
    idempotencyKey: 'attach-1', userAction: 'attach_one_tab', origin: 'https://docs.example.test', attachmentToken: 'one-tab' });
  const record = await registry.getOwned(attached.ref.contextId, 'session-1');
  await registry.compareAndPut({ ...record, interactionId: 'interaction-1' }, record.recordRevision);
  await first.close();

  // The authoritative DB terminalized before its best-effort browser callback,
  // then the process crashed. A fresh process must not wait for idle TTL.
  const interactionStore = { getExternalInteraction: async () => ({ interactionId: 'interaction-1',
    ctmSessionId: 'session-1', status: 'cancelled', browser: { contextId: attached.ref.contextId } }) };
  const restarted = new BrowserSessionBroker({ ...common, interactionStore });
  t.after(() => restarted.close());
  const firstPass = await restarted.reconcileTerminalInteractions();
  assert.equal(firstPass.reconciled, 1);
  assert.equal(revokeEffects, 1);
  assert.equal((await registry.getOwned(attached.ref.contextId, 'session-1')).status, 'cancelled');
  const replay = await restarted.reconcileTerminalInteractions();
  assert.equal(replay.reconciled, 0);
  assert.equal(revokeEffects, 1, 'periodic replay never duplicates the external revoke effect');
});

test('resolved delivery preserves external tab until continuation is acked and complete', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-terminal-delivery-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const registry = new BrowserSessionRegistry({ filePath: path.join(root, 'registry.json'), dataDir: root,
    keyring: createRuntimeGoalInputKeyring({ activeKid: 'v1', keys: { v1: Buffer.alloc(32, 38) } }) });
  let revokeEffects = 0;
  const adapter = {
    async open() { return { browser: {}, page: {} }; }, async navigate() {}, async observe() {}, async close() {},
    async prepareExternal({ origin, operationId }) { return { origin, preparedHandle: `prepared:${operationId}` }; },
    async attachPreparedExternal({ origin }) { return { origin, opaqueTabHandle: 'tab-delivery', handle: { external: true } }; },
    async reconcilePreparedExternal() { return { status: 'not_applied' }; },
    async revokeExternal() { revokeEffects += 1; },
    async reconcileRevokeExternal() { return { status: revokeEffects ? 'applied' : 'not_applied' }; },
  };
  let authoritative = { interactionId: 'interaction-delivery', ctmSessionId: 'session-1', status: 'resolved',
    deliveryStatus: 'available', resolution: { continuation: { completed: false } }, browser: {} };
  const broker = new BrowserSessionBroker({ registry, adapter, dataDir: root, sweepIntervalMs: 60_000,
    interactionStore: { getExternalInteraction: async () => authoritative } });
  t.after(() => broker.close());
  const attached = await broker.attachExternal({ ctmSessionId: 'session-1', providerTurnId: 'turn-1', toolCallId: 'call-1',
    idempotencyKey: 'attach-delivery', userAction: 'attach_one_tab', origin: 'https://docs.example.test', attachmentToken: 'one-tab' });
  const record = await registry.getOwned(attached.ref.contextId, 'session-1');
  await registry.compareAndPut({ ...record, interactionId: authoritative.interactionId }, record.recordRevision);

  assert.equal((await broker.reconcileTerminalInteractions()).reconciled, 0);
  authoritative = { ...authoritative, deliveryStatus: 'claimed' };
  assert.equal((await broker.reconcileTerminalInteractions()).reconciled, 0);
  authoritative = { ...authoritative, deliveryStatus: 'acked' };
  assert.equal((await broker.reconcileTerminalInteractions()).reconciled, 0,
    'acked delivery still preserves the tab while the exact continuation is pending');
  authoritative = { ...authoritative, resolution: { continuation: { completed: true } } };
  assert.equal((await broker.reconcileTerminalInteractions()).reconciled, 1);
  assert.equal(revokeEffects, 1);
});
