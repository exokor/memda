'use strict';

// Source contract on public/index.html:
// under CTM_IMAGE_SERVER_DELIVERY the attachment chip renders the server's
// wait broadcast (onTerminalImageDraftState is the sole writer of
// waitingForComposer/waitReason), and a blocked Enter names the blocker in
// words from TERMINAL_ATTACHMENT_WAIT_REASON_TEXT. Reads the file as text,
// in the style of tests/env-flags.test.js.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');

// The extraction window: from `function <name>` up to (not including) the
// next top-level (2-space indented) `function` / `async function` line.
function sliceTopLevelFunction(name) {
  const marker = `function ${name}(`;
  const start = html.indexOf(marker);
  assert.notEqual(start, -1, `public/index.html must still define ${name}()`);
  const rest = html.slice(start + 1); // +1 so the declaration line cannot match itself
  const next = rest.match(/^  (?:async )?function /m);
  assert.ok(next, `a following top-level function must close the ${name}() slice`);
  return rest.slice(0, next.index);
}

test('waitingForComposer is written only by the legacy branch, never the server-mode branch', () => {
  const fn = sliceTopLevelFunction('_terminalMaybeDeliverReadyAttachments');

  const assignments = [...fn.matchAll(/waitingForComposer\s*=/g)];
  assert.equal(assignments.length, 1,
    `expected exactly one waitingForComposer assignment, found ${assignments.length}`);

  const legacyRead = fn.indexOf('const composerReady = _terminalComposerReadyForImage(s)');
  assert.notEqual(legacyRead, -1, 'the legacy (flag-off) branch must keep its composerReady read');
  assert.ok(assignments[0].index > legacyRead,
    'the single waitingForComposer assignment must sit in the legacy branch, after composerReady');

  const serverIf = fn.indexOf('if (window.CTM_IMAGE_SERVER_DELIVERY === true) {');
  assert.notEqual(serverIf, -1, 'the server-mode branch must exist');
  const open = fn.indexOf('{', serverIf);
  let depth = 0;
  let close = -1;
  for (let i = open; i < fn.length; i += 1) {
    if (fn[i] === '{') depth += 1;
    else if (fn[i] === '}' && --depth === 0) { close = i; break; }
  }
  assert.notEqual(close, -1, 'the server-mode branch must close');
  const serverBlock = fn.slice(open + 1, close);
  assert.equal(serverBlock.includes('attachment.'), false,
    'the server-mode branch must not write attachment.* fields');
  assert.match(serverBlock, /^\s*return\s+true;\s*$/m,
    'the server-mode branch body is just `return true;`');
});

test('every broadcast WAIT_REASONS value has chip text (composer_unknown included)', () => {
  const { WAIT_REASONS } = require('../lib/image-delivery-reconciler');
  assert.ok(Array.isArray(WAIT_REASONS) && WAIT_REASONS.length > 0,
    'lib/image-delivery-reconciler must export the WAIT_REASONS array');

  const mapMatch = html.match(/const TERMINAL_ATTACHMENT_WAIT_REASON_TEXT = \{([^}]*)\}/);
  assert.ok(mapMatch, 'public/index.html must declare the TERMINAL_ATTACHMENT_WAIT_REASON_TEXT map');
  const keys = new Set([...mapMatch[1].matchAll(/^\s*([A-Za-z_][\w$]*)\s*:/gm)].map(m => m[1]));

  for (const reason of WAIT_REASONS) {
    if (reason === 'none' || reason === 'ack_blind') continue; // no chip text by design
    assert.ok(keys.has(reason), `TERMINAL_ATTACHMENT_WAIT_REASON_TEXT is missing "${reason}"`);
  }
  assert.ok(keys.has('composer_unknown'), 'composer_unknown must have chip text');
});

// The local "N image(s) not attached yet" submit-guard toast naming the blocker
// through waitReasonText is RETIRED: that guard was removed -- Enter with a pending
// image now holds and sends text + image as one prompt. The replacement wording is pinned by
// tests/terminal-attachment-draft.test.js (heldChipText) and
// tests-integration/attachment-chip-status.test.js.

// ---------------------------------------------------------------------------------------------
// The reload race (rendering/scenarios/terminal-image-attachments.spec.js, "refresh after the upload is
// durable restores and delivers the same draft row"): a client that
// has never seen the draft -- the normal shape after a reload -- learns its rows from the restore
// LIST, but the server publishes the moment the row commits, so a terminal publication can arrive
// while that list is still in flight. It has no row to correlate to (and no upload reservation
// either: the upload was this page's PREVIOUS incarnation), and `onTerminalImageDraftState` used
// to drop it on the floor, leaving the restored chip on the list's older `delivery_pending`
// ('attaching') projection for the life of the page while its title already said "Attached ✓".
//
// These run the REAL handler (runtime-12.js), the REAL RootDraftLifetime and the REAL Draft
// module in a vm sandbox, in the style of tests/terminal-attachment-hold-control-bytes.test.js's
// vm harness. The arrival ORDER is created by controlling calls (publication, then the
// restore list that creates the row), never by elapsed time.
// ---------------------------------------------------------------------------------------------

const vm = require('node:vm');
const { extractFunctionSource } = require('./helpers/source-slice');

const rootDir = path.join(__dirname, '..');
const runtime12Path = path.join(rootDir, 'public', 'js', 'terminal', 'runtime-12.js');
const runtime12 = fs.readFileSync(runtime12Path, 'utf8');
const runtime12bPath = path.join(rootDir, 'public', 'js', 'terminal', 'runtime-12-b.js');
const runtime12b = fs.readFileSync(runtime12bPath, 'utf8');
const AttachmentDraft = require('../public/js/terminal-attachment-draft');
const RootDraftLifetime = require('../public/js/root-draft-lifetime');

const draftStateSource = extractFunctionSource(runtime12b, 'onTerminalImageDraftState',
  { kind: 'function', sourcePath: runtime12bPath }).text;
const uploadOwnershipSource = extractFunctionSource(runtime12b, '_terminalDraftUploadOwnership',
  { kind: 'function', sourcePath: runtime12bPath }).text;
const continuityKeySource = extractFunctionSource(runtime12b, '_terminalDraftContinuityKey',
  { kind: 'function', sourcePath: runtime12bPath }).text;
const trustedIdentitySource = extractFunctionSource(runtime12b, '_terminalTrustedIdentity',
  { kind: 'function', sourcePath: runtime12bPath }).text;

// A reloaded client: one session, a draft it created itself, no rows at all, and the production
// handler installed over the real modules.
function makeRestoreHarness() {
  const renders = [];
  const sessions = new Map();
  const draft = AttachmentDraft.createDraft();
  const session = { _terminalAttachmentDraft: draft };
  sessions.set('s-draft', session);
  const access = {
    isCurrent: lease => !!lease && lease.retired !== true,
    capture: () => { access.currentLease = { id: 'lease-restore' }; return access.currentLease; },
    registerDisposer: () => true,
  };
  const runtime = {
    continuityKey: lease => (lease === access.currentLease ? 'scope-continuity-hash' : null),
    isCurrent: lease => lease === access.currentLease,
  };
  const sandbox = {
    Date, Number, String, Math, Array, Object, JSON, Set, Map, Boolean, isNaN, AbortController,
    state: { sessions },
    _rootPrivateRuntime: runtime,
    window: { TerminalAttachmentDraft: AttachmentDraft },
    _terminalRootDraftLifetime: null,
    _terminalRenderAttachmentDraft: id => { renders.push(id); },
    _terminalSettleAttachmentDeferredInput: () => {},
  };
  const lifetime = RootDraftLifetime.createRootDraftLifetime({
    access, sessions, setTimeout, clearTimeout, Draft: AttachmentDraft,
    continuityKey: id => sandbox._terminalDraftContinuityKey(id),
  });
  const context = lifetime.createDraft('s-draft', session, () => draft);
  session._terminalAttachmentDraftContext = context;
  sandbox._terminalRootDraftLifetime = lifetime;
  vm.createContext(sandbox);
  vm.runInContext([uploadOwnershipSource, continuityKeySource, trustedIdentitySource,
    draftStateSource].join('\n\n'), sandbox);
  return { sandbox, lifetime, context, draft, renders };
}

// A complete canonical wire publication (the DraftSnapshot allowlist), as the server's
// publisher emits it.
function publication(overrides) {
  return Object.assign({
    id: 's-draft', sessionId: 's-draft', ownerHostId: 'host-a',
    attachmentId: 'server-restored', clientRequestId: 'request-original',
    deliveryAttemptId: 'attempt-1', submittedInputId: '',
    stateVersion: 3, revision: 4, etag: 'etag-4', state: 'attached',
    provider: 'claude', mode: 'token', ordinal: 1, providerOrdinal: 5, providerLabel: '[Image #5]',
    deliveryConfirmed: true, deliveryConfirmedAt: '', stateReason: '', mimeType: 'image/png',
    previewUrl: '/api/image-preview', editable: true,
    createdAt: '2026-10-22T00:00:00.000Z', updatedAt: '2026-10-22T00:00:00.000Z',
  }, overrides);
}

// The same row as `GET /api/sessions/<id>/image-drafts` (the restore list) carries it.
function listRow(overrides) {
  return Object.assign({
    attachmentId: 'server-restored', sessionId: 's-draft', ownerHostId: 'host-a',
    clientRequestId: 'request-original', deliveryAttemptId: 'attempt-1', submittedInputId: '',
    stateVersion: 2, revision: 3, etag: 'etag-3', state: 'delivery_pending',
    provider: 'claude', mode: 'token', ordinal: 1, providerOrdinal: null, providerLabel: '',
    deliveryConfirmed: false, deliveryConfirmedAt: '', stateReason: '', mimeType: 'image/png',
    previewUrl: '/api/image-preview', editable: true,
    createdAt: '2026-10-22T00:00:00.000Z', updatedAt: '2026-10-22T00:00:00.000Z',
  }, overrides);
}

test('a terminal publication that beats the restore list is adopted by the row the list creates', () => {
  const h = makeRestoreHarness();
  assert.equal(h.draft.attachments.length, 0, 'the reloaded client starts with no rows');

  // The server's terminal publication arrives first: no row matches the durable id and this page
  // never held an upload reservation for it (the upload belongs to the pre-reload page).
  h.sandbox.onTerminalImageDraftState(publication({}));
  assert.equal(h.draft.attachments.length, 0, 'a publication never creates a row by itself');
  assert.equal(h.renders.length, 0, 'nothing is rendered while there is no row');

  // The restore list, read BEFORE the attach committed, still says delivery_pending. Applying it
  // creates the row; the retained terminal publication must win over that older list state.
  const attachAfterRestore = h.lifetime.mergeServerSnapshot(h.context, [listRow({})], 'restore-token', AttachmentDraft);

  const row = h.draft.attachments[0];
  assert.equal(h.draft.attachments.length, 1);
  assert.equal(row.clientId, 'server_server-restored');
  assert.equal(row.status, 'attached',
    'the restored row adopts the terminal publication it beat (was stuck on delivery_pending/attaching)');
  assert.equal(row.stateVersion, 3, 'the row holds the publication watermark, not the list watermark');
  assert.equal(row.providerOrdinal, 5, 'the observed provider ordinal comes from the publication');
  assert.equal(row.deliveryConfirmed, true);
  assert.deepEqual(attachAfterRestore, [], 'an already attached row is never re-delivered after restore');
});

test('the restore list stays the existence authority (no row is invented, and no retained publication is replayed)', () => {
  const h = makeRestoreHarness();
  h.sandbox.onTerminalImageDraftState(publication({ attachmentId: 'server-other', stateVersion: 7 }));
  assert.equal(h.lifetime.unmatchedPublicationCount(h.context), 1);

  // A restore that never lists the attachment creates no row for it -- a chip the user dismissed
  // (or one retired by a submitted snapshot) is never resurrected by a later publication.
  h.lifetime.mergeServerSnapshot(h.context, [listRow({ attachmentId: 'server-listed' })], 't', AttachmentDraft);
  assert.deepEqual(h.draft.attachments.map(item => item.attachmentId), ['server-listed']);

  // A LATER restore that does list it (the page's own recovery sweep re-reads the list) consumes
  // the retained publication then, and only once.
  h.lifetime.mergeServerSnapshot(h.context, [listRow({ attachmentId: 'server-other', stateVersion: 6 })], 't', AttachmentDraft);
  const other = h.draft.attachments.find(item => item.attachmentId === 'server-other');
  assert.equal(other.status, 'attached');
  assert.equal(other.stateVersion, 7);
  assert.equal(h.lifetime.unmatchedPublicationCount(h.context), 0, 'consumed exactly once');
});

test('a restored row that is already at (or newer than) the retained version keeps its own state', () => {
  const h = makeRestoreHarness();

  // Retained: delivery_pending at version 2. The list is NEWER (attached, version 3): the row must
  // keep the list's state -- a late/stale publication never regresses it, and never re-delivers it.
  h.sandbox.onTerminalImageDraftState(publication({
    state: 'delivery_pending', stateVersion: 2, revision: 3, etag: 'etag-3',
    providerOrdinal: null, providerLabel: '', deliveryConfirmed: false,
  }));
  const attachAfterRestore = h.lifetime.mergeServerSnapshot(h.context, [listRow({
    state: 'attached', stateVersion: 3, revision: 4, etag: 'etag-4', providerOrdinal: 5,
    providerLabel: '[Image #5]', deliveryConfirmed: true,
  })], 't', AttachmentDraft);

  const row = h.draft.attachments[0];
  assert.equal(row.status, 'attached');
  assert.equal(row.stateVersion, 3);
  assert.equal(row.providerOrdinal, 5);
  assert.equal(row._serverSnapshotStale, undefined, 'the newer list row is never marked stale');
  assert.deepEqual(attachAfterRestore, []);
  assert.equal(h.lifetime.unmatchedPublicationCount(h.context), 0);

  // And an equal-version retained publication is a no-op, not a conflict.
  const second = makeRestoreHarness();
  second.sandbox.onTerminalImageDraftState(publication({}));
  second.lifetime.mergeServerSnapshot(second.context, [listRow({
    state: 'attached', stateVersion: 3, revision: 4, etag: 'etag-4', providerOrdinal: 5,
    providerLabel: '[Image #5]', deliveryConfirmed: true,
  })], 't', AttachmentDraft);
  assert.equal(second.draft.attachments[0].status, 'attached');
  assert.equal(second.draft.attachments[0]._serverSnapshotConflict, undefined);
  assert.equal(second.lifetime.unmatchedPublicationCount(second.context), 0);
});

// HTTP success alone does not authorize removing an upload already admitted by the server.
function cancellation(h, response, attachment = { clientId: 'upload-request' }) {
  return h.lifetime.deleteServerDraft({
    id: 's-draft', context: h.context, attachment,
    options: { cancelRequest: true }, token: 'test-token', retry: async () => response,
  });
}

test('request cancellation requires an explicit dispatchCancelled acknowledgment', async () => {
  for (const body of [{ dispatchCancelled: false }, {}, { dispatchCancelled: 'true' },
    { dispatchCancelled: 1 }, null, { dispatchCancelled: true }]) {
    const h = makeRestoreHarness();
    let reads = 0;
    const result = await cancellation(h, { ok: true, status: 200,
      json: async () => { reads += 1; return body; } });
    assert.equal(result, body?.dispatchCancelled === true, JSON.stringify(body));
    assert.equal(reads, 1, 'read the server verdict exactly once');
  }
});

test('404 and durable-id deletion preserve body-free idempotent cleanup', async () => {
  for (const [status, attachment] of [[404, { clientId: 'request' }],
    [200, { clientId: 'request', attachmentId: 'durable', etag: 'revision' }]]) {
    const h = makeRestoreHarness();
    const response = { ok: status === 200, status,
      json: async () => { assert.fail('this response does not require a cancellation verdict'); } };
    assert.equal(await cancellation(h, response, attachment), true);
  }
});

test('malformed cancellation acknowledgment propagates the parser error', async () => {
  const h = makeRestoreHarness();
  const error = new SyntaxError('invalid cancellation JSON');
  await assert.rejects(cancellation(h, { ok: true, status: 200,
    json: async () => { throw error; } }), failure => failure === error);
});

test('cleanup awaits the acknowledgment body and refuses a retired owner', async () => {
  for (const retire of [false, true]) {
    const h = makeRestoreHarness();
    let enterBody;
    let releaseBody;
    const entered = new Promise(resolve => { enterBody = resolve; });
    const body = new Promise(resolve => { releaseBody = resolve; });
    let settled = false;
    const before = JSON.stringify(h.draft);
    const operation = cancellation(h, { ok: true, status: 200,
      json: () => { enterBody(); return body; } }).then(value => { settled = true; return value; });
    await entered;
    assert.equal(settled, false, 'body consumption remains part of the owned operation');
    if (retire) h.context.lease.retired = true;
    releaseBody({ dispatchCancelled: true });
    assert.equal(await operation, !retire);
    assert.equal(JSON.stringify(h.draft), before);
    assert.deepEqual(h.renders, []);
  }
});
