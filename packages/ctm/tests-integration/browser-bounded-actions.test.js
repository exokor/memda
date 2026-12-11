'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { createRuntimeGoalInputKeyring } = require('../lib/runtime-goal-input-keyring');
const { BrowserSessionRegistry } = require('../lib/browser-session-registry');
const { BrowserSessionBroker } = require('../lib/browser-session-broker');
const { BrowserUseAdapter } = require('../lib/browser-use-adapter');

const CORRELATION = { providerTurnId: 'turn-actions', toolCallId: 'call-actions' };
let unsafeSequence = 0;
const unsafeIdentity = () => ({ idempotencyKey: `authoritative-action-${unsafeSequence += 1}` });
const keyring = () => createRuntimeGoalInputKeyring({ activeKid: 'v1', keys: { v1: Buffer.alloc(32, 29) } });

function fakeAdapter() {
  const effects = [];
  return {
    effects,
    async open() { return { browser: { connected: true }, page: {} }; }, isLive() { return true; }, async close() {},
    async navigate(_h, input) { return { url: input.url, title: '', documentGeneration: 'f:l1' }; },
    async observe() { return { url: 'https://app.example.test/', title: '', documentGeneration: 'f:l1', facts: [] }; },
    async action(_h, input) { effects.push(input); return { url: 'https://app.example.test/', documentGeneration: 'f:l1', result: { ok: true } }; },
    async reconcilePreparedExternal() { return { status: 'not_applied' }; },
    async reconcileRevokeExternal() { return { status: 'indeterminate' }; },
  };
}

async function setup(capabilities = ['origin_read', 'origin_interact', 'upload', 'download'], brokerOptions = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-actions-'));
  const adapter = fakeAdapter();
  const registry = new BrowserSessionRegistry({ filePath: path.join(root, 'registry.json'), dataDir: root, keyring: keyring() });
  const broker = new BrowserSessionBroker({ registry, adapter, dataDir: root, uploadRoots: [path.join(root, 'uploads')],
    ...brokerOptions });
  const created = await broker.createContext({ ctmSessionId: 'owner', ...CORRELATION, url: 'https://app.example.test/' });
  const record = await registry.getOwned(created.ref.contextId, 'owner');
  const snapshotRevision = 'snapshot_fixture';
  const snapshotRefs = { node_old: 'dom:old', node_submit: 'dom:submit', node_open: 'dom:open',
    node_password: 'dom:password', node_file: 'dom:file', node_download: 'dom:download' };
  const saved = await registry.compareAndPut({ ...record, status: 'agent_operating', pendingOrigin: '', pendingConsent: null,
    documentGeneration: 'f:l1', grants: capabilities.map((capability) => ({ origin: record.origin, capability, grantedAtMs: Date.now() })),
    domSnapshot: { revision: snapshotRevision, documentGeneration: 'f:l1', pageId: record.pageId,
      leaseGeneration: record.leaseGeneration, navigationEpoch: record.navigationEpoch, refs: snapshotRefs } }, record.recordRevision);
  return { root, adapter, broker, ref: { contextId: saved.contextId, pageId: saved.pageId,
    navigationEpoch: saved.navigationEpoch, leaseGeneration: saved.leaseGeneration, controlOwner: saved.controlOwner,
    snapshotRevision }, targets: snapshotRefs };
}

test('bounded actions require fresh observation refs, capability, and consequential approval', async (t) => {
  const { root, adapter, broker, ref } = await setup();
  t.after(async () => { await broker.close(); fs.rmSync(root, { recursive: true, force: true }); });
  await assert.rejects(() => broker.action({ ctmSessionId: 'owner', ...CORRELATION, ...ref,
    operation: 'click', target: { ref: 'node_open', navigationEpoch: ref.navigationEpoch } }),
  { code: 'BROWSER_IDEMPOTENCY_KEY_REQUIRED' });
  await assert.rejects(() => broker.action({ ...unsafeIdentity(), ctmSessionId: 'owner', ...CORRELATION, ...ref,
    operation: 'click', target: { ref: 'node_old', navigationEpoch: ref.navigationEpoch - 1 } }), { code: 'BROWSER_DOM_REF_STALE' });
  await assert.rejects(() => broker.action({ ...unsafeIdentity(), ctmSessionId: 'owner', ...CORRELATION, ...ref,
    operation: 'click', target: { ref: 'node_submit', navigationEpoch: ref.navigationEpoch }, consequential: true,
    approvalProof: { authorized: true } }),
  { code: 'BROWSER_ACTION_APPROVAL_REQUIRED' });
  const clicked = await broker.action({ ...unsafeIdentity(), ctmSessionId: 'owner', ...CORRELATION, ...ref,
    operation: 'click', target: { ref: 'node_open', navigationEpoch: ref.navigationEpoch } });
  assert.equal(clicked.result.ok, true);
  assert.equal(adapter.effects.length, 1);
  await assert.rejects(() => broker.action({ ...unsafeIdentity(), ctmSessionId: 'owner', ...CORRELATION, ...clicked.ref,
    snapshotRevision: ref.snapshotRevision,
    operation: 'type', target: { ref: 'node_password', navigationEpoch: clicked.ref.navigationEpoch }, text: 'secret' }),
  { code: 'BROWSER_DOM_REF_STALE' });
});

test('upload/download paths and byte counts are bounded before browser effects', async (t) => {
  const { root, adapter, broker, ref } = await setup();
  t.after(async () => { await broker.close(); fs.rmSync(root, { recursive: true, force: true }); });
  const uploadRoot = path.join(root, 'uploads'); fs.mkdirSync(uploadRoot); fs.writeFileSync(path.join(uploadRoot, 'rubric.txt'), 'rubric');
  const escaped = path.join(root, 'escaped'); fs.mkdirSync(escaped); fs.writeFileSync(path.join(escaped, 'outside.txt'), 'outside');
  fs.symlinkSync(escaped, path.join(uploadRoot, 'linked-parent'));
  await assert.rejects(() => broker.action({ ...unsafeIdentity(), ctmSessionId: 'owner', ...CORRELATION, ...ref,
    operation: 'upload', target: { ref: 'node_file', navigationEpoch: ref.navigationEpoch },
    paths: [path.join(uploadRoot, 'linked-parent', 'outside.txt')] }), { code: 'BROWSER_UPLOAD_PATH_NOT_ALLOWED' });
  await assert.rejects(() => broker.action({ ...unsafeIdentity(), ctmSessionId: 'owner', ...CORRELATION, ...ref,
    operation: 'upload', target: { ref: 'node_file', navigationEpoch: ref.navigationEpoch }, paths: ['/etc/passwd'] }),
  { code: 'BROWSER_UPLOAD_PATH_NOT_ALLOWED' });
  await broker.action({ ...unsafeIdentity(), ctmSessionId: 'owner', ...CORRELATION, ...ref,
    operation: 'upload', target: { ref: 'node_file', navigationEpoch: ref.navigationEpoch }, paths: [path.join(uploadRoot, 'rubric.txt')] });
  assert.equal(adapter.effects.length, 1);
  assert.notEqual(adapter.effects[0].paths[0], path.join(uploadRoot, 'rubric.txt'));
  assert.deepEqual(adapter.effects[0].uploadFiles, [{
    bytes: 6,
    sourceContentHash: require('node:crypto').createHash('sha256').update('rubric').digest('hex'),
    stagedContentHash: require('node:crypto').createHash('sha256').update('rubric').digest('hex'),
  }], 'the browser effect receives source and immutable-stage hashes, never the source path');
  assert.match(adapter.effects[0].paths[0], /browser-upload-stage/);
  assert.equal(fs.existsSync(adapter.effects[0].paths[0]), false, 'immutable staged copy is removed after the browser effect');
  adapter.action = async () => ({ url: 'https://app.example.test/', documentGeneration: 'f:l1',
    result: { bytes: 20 * 1024 * 1024, mimeType: 'application/octet-stream' } });
  const refreshed = await broker.observe({ ctmSessionId: 'owner', ...CORRELATION, ...ref });
  adapter.observe = async () => ({ url: 'https://app.example.test/', title: '', documentGeneration: 'f:l1',
    facts: [{ kind: 'link', text: 'Download', ref: 'dom:download' }] });
  const downloadObservation = await broker.observe({ ctmSessionId: 'owner', ...CORRELATION, ...ref });
  await assert.rejects(() => broker.action({ ...unsafeIdentity(), ctmSessionId: 'owner', ...CORRELATION, ...downloadObservation.ref,
    snapshotRevision: downloadObservation.observation.snapshotRevision,
    operation: 'download', target: { ref: downloadObservation.observation.facts[0].ref, navigationEpoch: ref.navigationEpoch } }),
  { code: 'BROWSER_DOWNLOAD_LIMIT' });
});

test('upload quarantine rejects a deterministic parent-directory swap before linking the candidate inode', async (t) => {
  let swapped = false;
  let uploadRoot;
  let originalParent;
  let outsideParent;
  const { root, adapter, broker, ref } = await setup(undefined, { checkpoint: async (name) => {
    if (name !== 'after_upload_parent_validated' || swapped) return;
    swapped = true;
    fs.renameSync(originalParent, `${originalParent}-original`);
    fs.symlinkSync(outsideParent, originalParent);
  } });
  t.after(async () => { await broker.close(); fs.rmSync(root, { recursive: true, force: true }); });
  uploadRoot = path.join(root, 'uploads');
  originalParent = path.join(uploadRoot, 'parent');
  outsideParent = path.join(root, 'outside-parent');
  fs.mkdirSync(originalParent, { recursive: true });
  fs.mkdirSync(outsideParent);
  fs.writeFileSync(path.join(originalParent, 'rubric.txt'), 'trusted-rubric');
  fs.writeFileSync(path.join(outsideParent, 'rubric.txt'), 'hostile-rubric');
  await assert.rejects(() => broker.action({ ...unsafeIdentity(), ctmSessionId: 'owner', ...CORRELATION, ...ref,
    operation: 'upload', target: { ref: 'node_file', navigationEpoch: ref.navigationEpoch },
    paths: [path.join(originalParent, 'rubric.txt')] }),
  (error) => ['BROWSER_UPLOAD_CHANGED', 'BROWSER_UPLOAD_PATH_NOT_ALLOWED'].includes(error.code));
  assert.equal(adapter.effects.length, 0);
});

test('upload staging rejects a same-size in-place source rewrite by comparing source, quarantine, and staged digests', async (t) => {
  let sourcePath;
  let rewritten = false;
  const { root, adapter, broker, ref } = await setup(undefined, { checkpoint: async (name) => {
    if (name !== 'after_upload_copy' || rewritten) return;
    rewritten = true;
    fs.writeFileSync(sourcePath, 'HOSTILE');
  } });
  t.after(async () => { await broker.close(); fs.rmSync(root, { recursive: true, force: true }); });
  const uploadRoot = path.join(root, 'uploads');
  fs.mkdirSync(uploadRoot);
  sourcePath = path.join(uploadRoot, 'same-size.txt');
  fs.writeFileSync(sourcePath, 'TRUSTED');
  await assert.rejects(() => broker.action({ ...unsafeIdentity(), ctmSessionId: 'owner', ...CORRELATION, ...ref,
    operation: 'upload', target: { ref: 'node_file', navigationEpoch: ref.navigationEpoch }, paths: [sourcePath] }),
  { code: 'BROWSER_UPLOAD_CHANGED' });
  assert.equal(adapter.effects.length, 0);
});

test('successful download may replace the document and returns a fresh fenced reference with digest metadata', async (t) => {
  const { root, adapter, broker, ref } = await setup();
  t.after(async () => { await broker.close(); fs.rmSync(root, { recursive: true, force: true }); });
  adapter.action = async () => ({ url: 'https://app.example.test/downloaded', documentGeneration: 'f:l2',
    result: { bytes: 42, sha256: 'a'.repeat(64), mimeType: 'text/plain' } });
  adapter.observe = async () => ({ url: 'https://app.example.test/', title: '', documentGeneration: 'f:l1',
    facts: [{ kind: 'link', text: 'Download', ref: 'dom:download' }] });
  const observed = await broker.observe({ ctmSessionId: 'owner', ...CORRELATION, ...ref });
  const identity = unsafeIdentity();
  const action = { ...identity, ctmSessionId: 'owner', ...CORRELATION, ...observed.ref,
    snapshotRevision: observed.observation.snapshotRevision,
    operation: 'download', target: { ref: observed.observation.facts[0].ref, navigationEpoch: ref.navigationEpoch } };
  const result = await broker.action(action);
  assert.equal(result.result.bytes, 42);
  assert.equal(result.ref.navigationEpoch, ref.navigationEpoch + 1);
  const replay = await broker.action(action);
  assert.equal(replay.replayed, true);
  assert.deepEqual(replay.result, { bytes: 42, sha256: 'a'.repeat(64), mimeType: 'text/plain' });
  const stored = await broker.registry.getOwned(ref.contextId, 'owner');
  assert.deepEqual(stored.operationReceipts[identity.idempotencyKey].result.safeResult,
    { kind: 'download', bytes: 42, sha256: 'a'.repeat(64), mimeType: 'text/plain' });
  assert.doesNotMatch(JSON.stringify(stored.operationReceipts), /downloaded|browser-upload-stage|content|path/i);
  await assert.rejects(() => broker.observe({ ctmSessionId: 'owner', ...CORRELATION, ...ref }),
    { code: 'BROWSER_NAVIGATION_STALE' });
});

test('explicit external attachment exposes one opaque tab and revocation fences it', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-external-tab-'));
  const calls = [];
  const adapter = fakeAdapter();
  adapter.prepareExternal = async (input) => { calls.push(['prepare', input]); return { ...input, preparedHandle: 'prepared-1' }; };
  adapter.attachPreparedExternal = async (input) => { calls.push(['attach', input]); return { opaqueTabHandle: 'opaque-1', origin: input.origin }; };
  adapter.revokeExternal = async (handle) => calls.push({ revoke: handle });
  const broker = new BrowserSessionBroker({ registry: new BrowserSessionRegistry({ filePath: path.join(root, 'registry.json'), dataDir: root, keyring: keyring() }), adapter, dataDir: root,
    maxContextsPerSession: 1, maxContextsGlobal: 1 });
  const attached = await broker.attachExternal({ idempotencyKey: 'attach-external-1', ctmSessionId: 'owner', ...CORRELATION,
    userAction: 'attach_one_tab', origin: 'https://app.example.test', attachmentToken: 'one-use-token' });
  assert.equal(attached.mode, 'external');
  assert.equal(attached.opaqueTabHandle, 'opaque-1');
  assert.match(attached.receiptId, /^browser_external_attach_receipt/);
  const attachReplay = await broker.attachExternal({ idempotencyKey: 'attach-external-1', ctmSessionId: 'owner', ...CORRELATION,
    userAction: 'attach_one_tab', origin: 'https://app.example.test', attachmentToken: 'one-use-token' });
  assert.equal(attachReplay.receiptId, attached.receiptId);
  assert.deepEqual(attachReplay.ref, attached.ref);
  assert.equal(attachReplay.replayed, true);
  await assert.rejects(() => broker.attachExternal({ idempotencyKey: 'attach-external-1', ctmSessionId: 'owner', ...CORRELATION,
    userAction: 'attach_one_tab', origin: 'https://app.example.test', attachmentToken: 'changed-token' }),
  { code: 'BROWSER_IDEMPOTENCY_CONFLICT' });
  assert.equal(Object.hasOwn(attached, 'tabs'), false);
  await broker.revokeExternal({ idempotencyKey: 'revoke-external-1', ctmSessionId: 'owner', ...CORRELATION, contextId: attached.ref.contextId });
  const replay = await broker.revokeExternal({ idempotencyKey: 'revoke-external-1', ctmSessionId: 'owner', ...CORRELATION, contextId: attached.ref.contextId });
  assert.equal(replay.replayed, true);
  await assert.rejects(() => broker.observe({ ctmSessionId: 'owner', ...CORRELATION, ...attached.ref }),
    { code: 'BROWSER_CONTEXT_REVOKED' });
  const reattached = await broker.attachExternal({ idempotencyKey: 'attach-external-2', ctmSessionId: 'owner', ...CORRELATION,
    userAction: 'attach_one_tab', origin: 'https://app.example.test', attachmentToken: 'second-one-use-token' });
  assert.notEqual(reattached.ref.contextId, attached.ref.contextId);
  await broker.close(); fs.rmSync(root, { recursive: true, force: true });
});

test('external attach durably records its encrypted reservation before the irreversible effect', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-external-crash-'));
  const registryPath = path.join(root, 'registry.json');
  let attached = 0;
  let prepared = 0;
  let crashOnce = true;
  const adapter = fakeAdapter();
  adapter.prepareExternal = async (input) => { prepared += 1; return { ...input, preparedHandle: 'sensitive-prepared-handle' }; };
  adapter.attachPreparedExternal = async () => { attached += 1; return { opaqueTabHandle: 'opaque-1',
    origin: 'https://app.example.test', handle: { external: true } }; };
  adapter.revokeExternal = async () => {};
  const broker = new BrowserSessionBroker({
    registry: new BrowserSessionRegistry({ filePath: registryPath, dataDir: root, keyring: keyring() }), adapter, dataDir: root,
    checkpoint: (name) => { if (name === 'after_external_reservation_committed' && crashOnce) {
      crashOnce = false; throw Object.assign(new Error('crash'), { code: 'TEST_CRASH' });
    } },
  });
  t.after(async () => { await broker.close().catch(() => {}); fs.rmSync(root, { recursive: true, force: true }); });
  await assert.rejects(() => broker.attachExternal({ idempotencyKey: 'attach-external-crash', ctmSessionId: 'owner', ...CORRELATION,
    userAction: 'attach_one_tab', origin: 'https://app.example.test', attachmentToken: 'sensitive-one-use-token' }),
  { code: 'TEST_CRASH' });
  assert.equal(attached, 0);
  const raw = fs.readFileSync(registryPath, 'utf8');
  assert.doesNotMatch(raw, /sensitive-one-use-token|sensitive-prepared-handle/);
  const rows = await broker.registry.listOwned('owner');
  assert.equal(rows[0].status, 'external_prepared');
  const recovered = await broker.attachExternal({ idempotencyKey: 'attach-external-crash', ctmSessionId: 'owner', ...CORRELATION,
    userAction: 'attach_one_tab', origin: 'https://app.example.test', attachmentToken: 'sensitive-one-use-token' });
  assert.equal(recovered.opaqueTabHandle, 'opaque-1');
  assert.equal(prepared, 1, 'prepared reservation is reconciled rather than created twice');
  assert.equal(attached, 1);
});

test('fresh broker reconciles a post-attach-effect crash and never repeats the non-idempotent effect', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-external-attach-reconcile-'));
  const registryPath = path.join(root, 'registry.json');
  const applied = new Map();
  let attachEffects = 0;
  const adapter = fakeAdapter();
  adapter.prepareExternal = async (input) => ({ ...input, preparedHandle: 'prepared-reconcile' });
  adapter.attachPreparedExternal = async (input) => {
    attachEffects += 1;
    const result = { status: 'applied', origin: input.origin, opaqueTabHandle: 'opaque-reconciled', handle: { external: true } };
    applied.set(input.attachOperationId, result);
    return result;
  };
  adapter.reconcilePreparedExternal = async (input) => applied.get(input.attachOperationId) || { status: 'not_applied' };
  adapter.revokeExternal = async () => {};
  let broker = new BrowserSessionBroker({
    registry: new BrowserSessionRegistry({ filePath: registryPath, dataDir: root, keyring: keyring() }), adapter, dataDir: root,
    checkpoint: (name) => { if (name === 'after_external_attach_effect') {
      throw Object.assign(new Error('process died after attach'), { code: 'TEST_PROCESS_CRASH' });
    } },
  });
  t.after(async () => { await broker.close().catch(() => {}); fs.rmSync(root, { recursive: true, force: true }); });
  const input = { idempotencyKey: 'attach-post-effect-crash', ctmSessionId: 'owner', ...CORRELATION,
    userAction: 'attach_one_tab', origin: 'https://app.example.test', attachmentToken: 'reconcile-token' };
  await assert.rejects(() => broker.attachExternal(input), { code: 'TEST_PROCESS_CRASH' });
  assert.equal((await broker.registry.listOwned('owner'))[0].status, 'external_prepared');
  await broker.close();
  broker = new BrowserSessionBroker({
    registry: new BrowserSessionRegistry({ filePath: registryPath, dataDir: root, keyring: keyring() }), adapter, dataDir: root,
  });
  const recovered = await broker.attachExternal(input);
  assert.equal(recovered.opaqueTabHandle, 'opaque-reconciled');
  assert.equal(attachEffects, 1);
});

test('external prepare is rolled back when its durable reservation cannot commit', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-external-prepare-rollback-'));
  const registry = new BrowserSessionRegistry({ filePath: path.join(root, 'registry.json'), dataDir: root, keyring: keyring() });
  const originalPut = registry.putWithLimits.bind(registry);
  registry.putWithLimits = async () => { throw Object.assign(new Error('registry unavailable'), { code: 'BROWSER_REGISTRY_UNAVAILABLE' }); };
  let revoked = 0;
  const adapter = fakeAdapter();
  adapter.prepareExternal = async (input) => ({ ...input, preparedHandle: 'prepared-rollback' });
  adapter.attachPreparedExternal = async () => { throw new Error('must not attach'); };
  adapter.revokeExternal = async () => { revoked += 1; };
  const broker = new BrowserSessionBroker({ registry, adapter, dataDir: root });
  t.after(async () => { registry.putWithLimits = originalPut; await broker.close().catch(() => {});
    fs.rmSync(root, { recursive: true, force: true }); });
  await assert.rejects(() => broker.attachExternal({ idempotencyKey: 'attach-rollback', ctmSessionId: 'owner', ...CORRELATION,
    userAction: 'attach_one_tab', origin: 'https://app.example.test', attachmentToken: 'rollback-token' }),
  { code: 'BROWSER_REGISTRY_UNAVAILABLE' });
  assert.equal(revoked, 1);
});

test('external recovery requires an explicit reattach capability and never opens a managed fallback', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-external-recover-'));
  const registryPath = path.join(root, 'registry.json');
  const firstAdapter = fakeAdapter();
  firstAdapter.prepareExternal = async (input) => ({ ...input, preparedHandle: 'prepared-recover' });
  firstAdapter.attachPreparedExternal = async (input) => ({ origin: input.origin, opaqueTabHandle: 'opaque-recover',
    handle: { external: true } });
  firstAdapter.revokeExternal = async () => {};
  const registry = new BrowserSessionRegistry({ filePath: registryPath, dataDir: root, keyring: keyring() });
  const first = new BrowserSessionBroker({ registry, adapter: firstAdapter, dataDir: root });
  const attached = await first.attachExternal({ idempotencyKey: 'attach-external-recover', ctmSessionId: 'owner', ...CORRELATION,
    userAction: 'attach_one_tab', origin: 'https://app.example.test', attachmentToken: 'one-use-recover' });
  await first.close();
  let managedOpens = 0;
  const recoveryAdapter = fakeAdapter();
  recoveryAdapter.open = async () => { managedOpens += 1; return { browser: { connected: true }, page: {} }; };
  const restarted = new BrowserSessionBroker({
    registry: new BrowserSessionRegistry({ filePath: registryPath, dataDir: root, keyring: keyring() }),
    adapter: recoveryAdapter, dataDir: root,
  });
  t.after(async () => { await restarted.close().catch(() => {}); fs.rmSync(root, { recursive: true, force: true }); });
  await assert.rejects(() => restarted.observe({ ctmSessionId: 'owner', ...CORRELATION, ...attached.ref }),
    { code: 'BROWSER_EXTERNAL_UNAVAILABLE' });
  assert.equal(managedOpens, 0);
});

test('owner cleanup revokes external attachment before cancellation and preserves reconciliation on revoke failure', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-external-cleanup-'));
  let revokeFails = true;
  const adapter = fakeAdapter();
  adapter.prepareExternal = async (input) => ({ ...input, preparedHandle: 'prepared-cleanup' });
  adapter.attachPreparedExternal = async (input) => ({ origin: input.origin, opaqueTabHandle: 'opaque-cleanup',
    handle: { external: true } });
  adapter.revokeExternal = async () => { if (revokeFails) throw Object.assign(new Error('uncertain revoke'), { code: 'REVOKE_UNCERTAIN' }); };
  adapter.reconcileRevokeExternal = async () => ({ status: revokeFails ? 'indeterminate' : 'applied' });
  const broker = new BrowserSessionBroker({
    registry: new BrowserSessionRegistry({ filePath: path.join(root, 'registry.json'), dataDir: root, keyring: keyring() }),
    adapter, dataDir: root, logger: { warn() {} },
  });
  t.after(async () => { await broker.close().catch(() => {}); fs.rmSync(root, { recursive: true, force: true }); });
  const attached = await broker.attachExternal({ idempotencyKey: 'attach-external-cleanup', ctmSessionId: 'owner', ...CORRELATION,
    userAction: 'attach_one_tab', origin: 'https://app.example.test', attachmentToken: 'cleanup-token' });
  await broker.cleanupOwned('owner', { reason: 'cancelled' });
  assert.equal((await broker.registry.getOwned(attached.ref.contextId, 'owner')).status, 'external_unknown');
  revokeFails = false;
  await broker.cleanupOwned('owner', { reason: 'cancelled' });
  assert.equal((await broker.registry.getOwned(attached.ref.contextId, 'owner')).status, 'cancelled');
});

test('external revoke persists intent before effect and never repeats an unknown effect after crash', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-external-revoke-crash-'));
  const registryPath = path.join(root, 'registry.json');
  let revokes = 0;
  let externallyRevoked = false;
  const adapter = fakeAdapter();
  adapter.prepareExternal = async (input) => ({ ...input, preparedHandle: 'prepared-revoke-crash' });
  adapter.attachPreparedExternal = async (input) => ({ origin: input.origin, opaqueTabHandle: 'opaque-revoke-crash',
    handle: { external: true } });
  adapter.revokeExternal = async () => { revokes += 1; externallyRevoked = true; };
  adapter.reconcileRevokeExternal = async () => ({ status: externallyRevoked ? 'applied' : 'not_applied' });
  let broker = new BrowserSessionBroker({
    registry: new BrowserSessionRegistry({ filePath: registryPath, dataDir: root, keyring: keyring() }),
    adapter, dataDir: root,
  });
  t.after(async () => { await broker.close().catch(() => {}); fs.rmSync(root, { recursive: true, force: true }); });
  const attached = await broker.attachExternal({ idempotencyKey: 'attach-for-revoke-crash', ctmSessionId: 'owner', ...CORRELATION,
    userAction: 'attach_one_tab', origin: 'https://app.example.test', attachmentToken: 'revoke-crash-token' });
  broker.checkpoint = (name) => { if (name === 'after_external_revoke_effect') {
    throw Object.assign(new Error('crash after revoke'), { code: 'TEST_CRASH' });
  } };
  const input = { idempotencyKey: 'revoke-crash-once', ctmSessionId: 'owner', ...CORRELATION,
    contextId: attached.ref.contextId };
  await assert.rejects(() => broker.revokeExternal(input), { code: 'TEST_CRASH' });
  assert.equal(revokes, 1);
  await broker.close();
  broker = new BrowserSessionBroker({
    registry: new BrowserSessionRegistry({ filePath: registryPath, dataDir: root, keyring: keyring() }), adapter, dataDir: root,
  });
  const recovered = await broker.revokeExternal(input);
  assert.equal(recovered.state, 'revoked');
  assert.equal(revokes, 1);
});

test('cancel cleanup retains external reconciliation state and handle until revoke is authoritatively recovered', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-external-cancel-reconcile-'));
  let revokeApplied = false;
  const adapter = fakeAdapter();
  adapter.prepareExternal = async (input) => ({ ...input, preparedHandle: 'prepared-cancel' });
  adapter.attachPreparedExternal = async (input) => ({ origin: input.origin, opaqueTabHandle: 'opaque-cancel', handle: { external: true } });
  adapter.revokeExternal = async () => { revokeApplied = true; throw new Error('response lost after revoke'); };
  adapter.reconcileRevokeExternal = async () => ({ status: revokeApplied ? 'applied' : 'not_applied' });
  const broker = new BrowserSessionBroker({
    registry: new BrowserSessionRegistry({ filePath: path.join(root, 'registry.json'), dataDir: root, keyring: keyring() }),
    adapter, dataDir: root, logger: { warn() {} },
  });
  t.after(async () => { await broker.close().catch(() => {}); fs.rmSync(root, { recursive: true, force: true }); });
  const attached = await broker.attachExternal({ idempotencyKey: 'attach-cancel-reconcile', ctmSessionId: 'owner', ...CORRELATION,
    userAction: 'attach_one_tab', origin: 'https://app.example.test', attachmentToken: 'cancel-token' });
  const interaction = { ctmSessionId: 'owner', browser: { contextId: attached.ref.contextId } };
  assert.equal(await broker.cleanupInteraction(interaction, { reason: 'cancelled' }), false);
  assert.equal((await broker.registry.getOwned(attached.ref.contextId, 'owner')).status, 'external_unknown');
  assert.equal(broker.handles.has(attached.ref.contextId), true);
  assert.equal(await broker.cleanupInteraction(interaction, { reason: 'cancelled' }), true);
  assert.equal((await broker.registry.getOwned(attached.ref.contextId, 'owner')).status, 'cancelled');
  assert.equal(broker.handles.has(attached.ref.contextId), false);
});

test('expiry retains failed external revoke against caps until a later authoritative sweep reconciles it', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-external-expiry-reconcile-'));
  let now = 1_000;
  let revokeApplied = false;
  const adapter = fakeAdapter();
  adapter.prepareExternal = async (input) => ({ ...input, preparedHandle: `prepared-${input.attachmentToken}` });
  adapter.attachPreparedExternal = async (input) => ({ origin: input.origin,
    opaqueTabHandle: `opaque-${input.attachmentToken}`, handle: { external: true } });
  adapter.revokeExternal = async () => { revokeApplied = true; throw new Error('response lost after revoke'); };
  adapter.reconcileRevokeExternal = async () => ({ status: revokeApplied ? 'applied' : 'not_applied' });
  const broker = new BrowserSessionBroker({
    registry: new BrowserSessionRegistry({ filePath: path.join(root, 'registry.json'), dataDir: root, keyring: keyring() }),
    // The TTLs are the subject of this test and are aged on the injected clock (`now`), swept explicitly —
    // no real timer and no wall-clock read decides the verdict.
    adapter, dataDir: root, now: () => now, idleHandleTtlMs: 100, pendingTtlMs: 100, /* fake-clock: TTLs are the subject, aged by the injected now and swept explicitly */
    maxContextsPerSession: 1, maxContextsGlobal: 1, logger: { warn() {} },
  });
  t.after(async () => { await broker.close().catch(() => {}); fs.rmSync(root, { recursive: true, force: true }); });
  const first = await broker.attachExternal({ idempotencyKey: 'attach-expiry-first', ctmSessionId: 'owner', ...CORRELATION,
    userAction: 'attach_one_tab', origin: 'https://app.example.test', attachmentToken: 'expiry-first' });
  now += 200;
  await broker.sweep();
  assert.equal((await broker.registry.getOwned(first.ref.contextId, 'owner')).status, 'external_unknown');
  assert.equal(broker.handles.has(first.ref.contextId), true);
  await assert.rejects(() => broker.attachExternal({ idempotencyKey: 'attach-expiry-blocked', ctmSessionId: 'owner', ...CORRELATION,
    userAction: 'attach_one_tab', origin: 'https://app.example.test', attachmentToken: 'expiry-blocked' }),
  { code: 'BROWSER_GLOBAL_CONTEXT_LIMIT' });
  now += 200;
  await broker.sweep();
  assert.equal((await broker.registry.getOwned(first.ref.contextId, 'owner')).status, 'orphaned');
  assert.equal(broker.handles.has(first.ref.contextId), false);
  const replacement = await broker.attachExternal({ idempotencyKey: 'attach-expiry-replacement', ctmSessionId: 'owner', ...CORRELATION,
    userAction: 'attach_one_tab', origin: 'https://app.example.test', attachmentToken: 'expiry-replacement' });
  assert.equal(replacement.mode, 'external');
});

test('external adapter fences the origin before attaching one opaque tab and supports revocation', async () => {
  const calls = [];
  const adapter = new BrowserUseAdapter({ externalAttachmentResolver: {
    operationIdentity: 'opaque_idempotent',
    async prepareOneTab(input) { calls.push(['prepare', input]); return { preparedHandle: 'prepared-tab', origin: input.origin }; },
    async attachPrepared(input) { calls.push(['attach', input]); return { opaqueTabHandle: 'opaque-tab', origin: input.origin,
      handle: { external: true, page: {
        setRequestInterception: async () => {}, on: () => {}, mainFrame: () => ({}),
      } } }; },
    async reconcilePreparedExternal() { return { status: 'not_applied' }; },
    async revoke(handle) { calls.push(['revoke', handle]); },
    async reconcileRevokeExternal() { return { status: 'applied' }; },
  } });
  const attached = await adapter.attachExternal({ origin: 'https://app.example.test', attachmentToken: 'one-use',
    operationId: 'opaque-attach-operation' });
  assert.deepEqual({ opaqueTabHandle: attached.opaqueTabHandle, origin: attached.origin },
    { opaqueTabHandle: 'opaque-tab', origin: 'https://app.example.test' });
  assert.deepEqual(calls[0][1], { origin: 'https://app.example.test', attachmentToken: 'one-use',
    operationId: 'opaque-attach-operation' });
  assert.equal(calls[1][1].preparedHandle, 'prepared-tab');
  await adapter.revokeExternal({ handle: attached.handle, revokeOperationId: 'opaque-revoke-operation' });
  assert.equal(calls[2][0], 'revoke');
  const unsupported = new BrowserUseAdapter({ externalAttachmentResolver: { attachOneTab: async () => {
    throw new Error('must not attach before an origin fence');
  } } });
  await assert.rejects(() => unsupported.attachExternal({ origin: 'https://app.example.test', attachmentToken: 'one-use' }),
    { code: 'BROWSER_EXTERNAL_UNAVAILABLE' });
});

test('adapter classifies consequential targets before executing a browser effect', async () => {
  const adapter = new BrowserUseAdapter();
  adapter._documentGeneration = async () => 'f:l1';
  let clicks = 0;
  const element = { evaluate: async () => ({ sensitive: false, consequential: true }), click: async () => { clicks += 1; } };
  const handle = { disconnected: false, browser: { connected: true }, page: {
    isClosed: () => false,
  }, domHandles: new Map([['dom:1', element]]) };
  await assert.rejects(() => adapter.action(handle, { operation: 'click', target: { ref: 'dom:1' } }),
    { code: 'BROWSER_ACTION_APPROVAL_REQUIRED' });
  assert.equal(clicks, 0);
});

test('crash after an unsafe browser effect never replays it without explicit reconciliation', async (t) => {
  const { root, adapter, broker, ref } = await setup();
  t.after(async () => { await broker.close(); fs.rmSync(root, { recursive: true, force: true }); });
  const originalSave = broker._save.bind(broker);
  let saves = 0;
  broker._save = async (record) => {
    saves += 1;
    if (saves === 2) throw Object.assign(new Error('simulated crash after effect'), { code: 'SIMULATED_CRASH' });
    return originalSave(record);
  };
  const input = { ctmSessionId: 'owner', ...CORRELATION, ...ref, idempotencyKey: 'unsafe-effect-1',
    operation: 'click', target: { ref: 'node_open', navigationEpoch: ref.navigationEpoch } };
  await assert.rejects(() => broker.action(input), { code: 'SIMULATED_CRASH' });
  assert.equal(adapter.effects.length, 1);
  broker._save = originalSave;
  await assert.rejects(() => broker.action(input), { code: 'BROWSER_ACTION_OUTCOME_UNKNOWN' });
  assert.equal(adapter.effects.length, 1, 'an unknown unsafe effect is never executed twice');
});

test('observations issue opaque snapshot-bound DOM references and the next observation stales them', async (t) => {
  const { root, adapter, broker, ref } = await setup();
  t.after(async () => { await broker.close(); fs.rmSync(root, { recursive: true, force: true }); });
  adapter.observe = async () => ({ url: 'https://app.example.test/', title: 'Actions',
    documentGeneration: 'f:l1', facts: [{ kind: 'button', text: 'Open', ref: 'dom:internal-7' }] });
  const first = await broker.observe({ ctmSessionId: 'owner', ...CORRELATION, ...ref });
  const target = first.observation.facts[0];
  assert.match(first.observation.snapshotRevision, /^snapshot_[a-zA-Z0-9._:-]+$/);
  assert.match(target.ref, /^node_[a-zA-Z0-9._:-]+$/);
  assert.notEqual(target.ref, 'dom:internal-7');
  const second = await broker.observe({ ctmSessionId: 'owner', ...CORRELATION, ...first.ref });
  await assert.rejects(() => broker.action({ ...unsafeIdentity(), ctmSessionId: 'owner', ...CORRELATION, ...second.ref,
    operation: 'click', snapshotRevision: first.observation.snapshotRevision,
    target: { ref: target.ref, navigationEpoch: second.ref.navigationEpoch } }), { code: 'BROWSER_DOM_REF_STALE' });
  const freshTarget = second.observation.facts[0];
  await broker.action({ ...unsafeIdentity(), ctmSessionId: 'owner', ...CORRELATION, ...second.ref,
    operation: 'click', snapshotRevision: second.observation.snapshotRevision,
    target: { ref: freshTarget.ref, navigationEpoch: second.ref.navigationEpoch } });
  assert.equal(adapter.effects.at(-1).target.ref, 'dom:internal-7', 'only the host resolves the opaque reference');
});

test('consequential actions consume only an authoritative durable interaction approval', async (t) => {
  const { root, adapter, broker, ref } = await setup();
  t.after(async () => { await broker.close(); fs.rmSync(root, { recursive: true, force: true }); });
  const validations = [];
  broker.approvalValidator = async (input) => { validations.push(input); return input.approvalInteractionId === 'approved-interaction'; };
  await assert.rejects(() => broker.action({ ...unsafeIdentity(), ctmSessionId: 'owner', ...CORRELATION, ...ref,
    operation: 'click', consequential: true, approvalProof: { authorized: true },
    target: { ref: 'node_submit', navigationEpoch: ref.navigationEpoch } }), { code: 'BROWSER_ACTION_APPROVAL_REQUIRED' });
  const result = await broker.action({ ...unsafeIdentity(), ctmSessionId: 'owner', ...CORRELATION, ...ref,
    operation: 'click', consequential: true, approvalInteractionId: 'approved-interaction',
    target: { ref: 'node_submit', navigationEpoch: ref.navigationEpoch } });
  assert.equal(result.result.ok, true);
  assert.equal(validations.length, 1);
  assert.equal(validations[0].approvalInteractionId, 'approved-interaction');
  assert.match(validations[0].operationDigest, /^[a-f0-9]{64}$/,
    'the host validator must receive the exact target/payload operation digest');
  assert.equal(adapter.effects.at(-1).consequentialApproved, true);
  const stored = await broker.registry.getOwned(ref.contextId, 'owner');
  assert.match(stored.approvalConsumptions['approved-interaction'].operationDigest, /^[a-f0-9]{64}$/);
});
