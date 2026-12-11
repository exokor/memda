'use strict';

// Remote-session image-chip owner identity.
//
// The bug (observed on a hub plus a remote box): a pasted image for a session hosted on ANOTHER
// machine was staged with `ownerHostId: _terminalAttachmentCurrentHostId()` (the hub), while the
// server stamps the SESSION OWNER (the box). Every server snapshot then failed the strict owner
// check in validateServerSnapshot, finishImageUpload returned { outcome:'rejected',
// reason:'invalid-publication' } and the two callers dropped it -- the chip hung on "Uploading"
// forever with no failure, no metric, no diagnostic.
//
// Run the REAL adoption protocol (public/js/root-draft-lifetime.js) and the REAL row
// module (public/js/terminal-attachment-draft.js) over the production helpers, in a vm sandbox,
// with the arrival ORDER created by calls -- never by elapsed time (no sleeps).
// These are source contracts over public/.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const { extractFunctionSource } = require('./helpers/source-slice');

const rootDir = path.join(__dirname, '..');
const indexPath = path.join(rootDir, 'public', 'index.html');
const html = fs.readFileSync(indexPath, 'utf8');
const runtime12Path = path.join(rootDir, 'public', 'js', 'terminal', 'runtime-12.js');
const runtime12 = fs.readFileSync(runtime12Path, 'utf8');
const runtime12bPath = path.join(rootDir, 'public', 'js', 'terminal', 'runtime-12-b.js');
const runtime12b = fs.readFileSync(runtime12bPath, 'utf8');

const AttachmentDraft = require('../public/js/terminal-attachment-draft');
const RootDraftLifetime = require('../public/js/root-draft-lifetime');

const indexFn = name => extractFunctionSource(html, name, { kind: 'function', sourcePath: indexPath }).text;
const runtimeFn = name => extractFunctionSource(runtime12, name, { kind: 'function', sourcePath: runtime12Path }).text;
const runtimeBFn = name => extractFunctionSource(runtime12b, name, { kind: 'function', sourcePath: runtime12bPath }).text;

const sessionId = 's-remote';
const CURRENT_HOST = 'hub-1';
const BOX = 'box-1';

// The production staging/owner helpers (index.html) plus the production runtime-12 helpers this
// scenario executes. Same sandbox shape as tests/terminal-attachment-hold-control-bytes.test.js.
function makeHarness({ ownerHostId = BOX } = {}) {
  const renders = [];
  const settles = [];
  const sessions = new Map();
  const draft = AttachmentDraft.createDraft();
  const session = {
    _terminalAttachmentDraft: draft,
    // The client knows the true owner -- _sessionOwnershipMeta(s).executionHostInstanceId.
    meta: { ownership: { executionHostInstanceId: ownerHostId, currentOwnerInstanceId: ownerHostId, ownerInstanceId: ownerHostId } },
  };
  sessions.set(sessionId, session);
  const access = {
    isCurrent: lease => !!lease && lease.retired !== true,
    capture: () => { access.currentLease = { id: 'lease-remote' }; return access.currentLease; },
    registerDisposer: () => true,
  };
  const runtime = {
    continuityKey: lease => (lease === access.currentLease ? 'scope-continuity-hash' : null),
    isCurrent: lease => lease === access.currentLease,
  };
  const sandbox = {
    Date, Number, String, Math, Array, Object, JSON, Set, Map, Boolean, isNaN, AbortController,
    state: { sessions },
    _currentInstanceManifest: { instanceId: CURRENT_HOST },
    _currentInstanceHello: null,
    _rootPrivateRuntime: runtime,
    window: { TerminalAttachmentDraft: AttachmentDraft },
    _terminalRootDraftLifetime: null,
    _terminalRenderAttachmentDraft: id => { renders.push(id); },
    _terminalSettleAttachmentDeferredInput: (id, reason) => { settles.push(reason); },
  };
  const lifetime = RootDraftLifetime.createRootDraftLifetime({
    access, sessions, setTimeout, clearTimeout, Draft: AttachmentDraft,
    continuityKey: id => sandbox._terminalDraftContinuityKey(id),
  });
  const context = lifetime.createDraft(sessionId, session, () => draft);
  session._terminalAttachmentDraftContext = context;
  sandbox._terminalRootDraftLifetime = lifetime;
  vm.createContext(sandbox);
  vm.runInContext([
    runtimeBFn('_terminalDraftUploadOwnership'), runtimeBFn('_terminalDraftContinuityKey'),
    runtimeBFn('_terminalReserveAttachmentUpload'), runtimeBFn('_terminalReleaseAttachmentUpload'),
    runtimeBFn('_terminalFinishAttachmentUpload'), runtimeFn('_terminalReleaseAttachmentSource'),
    runtimeBFn('_terminalTrustedIdentity'), runtimeBFn('_terminalAdoptServerMetadata'),
    runtimeBFn('_terminalApplyServerMetadata'), runtimeBFn('_terminalFailAttachmentUpload'),
    runtimeBFn('_terminalRejectedUploadOutcome'), runtimeBFn('onTerminalImageDraftState'),
    indexFn('_sessionOwnershipMeta'), indexFn('_terminalAttachmentCurrentHostId'),
    indexFn('_terminalAttachmentOwnerHostId'),
  ].join('\n\n'), sandbox);
  return { sandbox, lifetime, context, session, draft, renders, settles, sessions };
}

// The complete canonical HTTP completion body the uploader verifies (the DraftSnapshot
// allowlist), as `/api/sessions/:id/image-drafts` returns it to the OWNER's client.
function httpCompletion(overrides) {
  return Object.assign({
    attachmentId: 'server-remote-1', sessionId, clientRequestId: 'request-remote',
    ownerHostId: BOX, stateVersion: 1, state: 'ready', revision: 1, etag: 'etag-1',
    provider: 'claude', mode: 'token', ordinal: 1, providerOrdinal: null, providerLabel: '',
    deliveryAttemptId: 'attempt-1', submittedInputId: '', deliveryConfirmed: false,
    deliveryConfirmedAt: '', stateReason: '', mimeType: 'image/png',
    previewUrl: '/api/sessions/s-remote/image-drafts/server-remote-1/content', editable: true,
    createdAt: '2026-10-25T00:00:00.000Z', updatedAt: '2026-10-25T00:00:00.000Z',
  }, overrides);
}

// The same row as a `terminal-image-draft-state` publication (the WS frame the box relays).
function publication(overrides) {
  return Object.assign(httpCompletion({
    state: 'attached', stateVersion: 3, revision: 4, etag: 'etag-4',
    providerOrdinal: 5, providerLabel: '[Image #5]', deliveryConfirmed: true,
  }), { id: sessionId }, overrides);
}

// Stage one row exactly as the paste site does: owner = the production owner helper.
function stageRow(h, { owner = h.sandbox._terminalAttachmentOwnerHostId(h.session), clientId = 'request-remote' } = {}) {
  const attachment = AttachmentDraft.addUploading(h.draft, {
    clientId, filename: 'dbg.png', ownerHostId: owner,
  });
  attachment._uploadAbortController = new AbortController();
  const reservation = h.sandbox._terminalReserveAttachmentUpload(sessionId, attachment);
  assert.ok(reservation, 'the upload is reserved before dispatch');
  return attachment;
}

test('a row staged with the session owner adopts the box completion (chip leaves uploading)', () => {
  const h = makeHarness({ ownerHostId: BOX });
  // The staging site takes the owner from the SESSION, not from this browser's host.
  assert.equal(h.sandbox._terminalAttachmentCurrentHostId(), CURRENT_HOST, 'this tab runs on the hub');
  assert.equal(h.sandbox._terminalAttachmentOwnerHostId(h.session), BOX, 'the stamped owner is the session owner');
  const attachment = stageRow(h);
  assert.equal(attachment.ownerHostId, BOX);
  assert.equal(attachment.status, 'uploading');

  const outcome = h.sandbox._terminalFinishAttachmentUpload(sessionId, attachment, httpCompletion({}));
  assert.equal(outcome.outcome, 'adopted', 'the box-owned completion is verified-adopted, not refused');
  assert.notEqual(attachment.status, 'uploading', 'the chip must settle out of "Uploading"');
  assert.equal(attachment.status, 'ready');
  assert.equal(attachment.attachmentId, 'server-remote-1', 'the durable id is bound');
  assert.equal(h.lifetime.imageUploadCount(h.context), 0, 'the reservation is released by its own finish');
});

test('the relaying box publication then moves the row to attached through the real handler', () => {
  const h = makeHarness({ ownerHostId: BOX });
  const attachment = stageRow(h);
  assert.equal(h.sandbox._terminalFinishAttachmentUpload(sessionId, attachment, httpCompletion({})).outcome, 'adopted');

  h.sandbox.onTerminalImageDraftState(publication({}));
  assert.equal(attachment.status, 'attached', 'the relaying box frame is accepted, not refused on owner');
  assert.equal(attachment.providerOrdinal, 5, 'the observed provider ordinal survives');
  assert.equal(attachment.label, '[Image #5]');
  assert.equal(h.renders.length, 1, 'exactly one render for the adopted publication');
});

test('the same completion with the row staged as the hub reproduces the reported bug', () => {
  const h = makeHarness({ ownerHostId: BOX });
  // Today's stamp: the tab's own host. This is the fixture the failure cases prove against.
  const attachment = stageRow(h, { owner: h.sandbox._terminalAttachmentCurrentHostId() });
  assert.equal(attachment.ownerHostId, CURRENT_HOST);

  const outcome = h.sandbox._terminalFinishAttachmentUpload(sessionId, attachment, httpCompletion({}));
  assert.equal(outcome.outcome, 'rejected', 'without the owner stamp the box snapshot is refused');
  assert.equal(outcome.reason, 'invalid-publication');
  assert.equal(attachment.status, 'uploading', 'and the chip stays on "Uploading" -- the reported bug');
});

test('for a local session the owner helper is still this host', () => {
  const h = makeHarness({ ownerHostId: CURRENT_HOST });
  assert.equal(h.sandbox._terminalAttachmentOwnerHostId(h.session), CURRENT_HOST);
  const attachment = stageRow(h);
  assert.equal(attachment.ownerHostId, CURRENT_HOST, 'no change for the 90/92 local sessions');
});

test('a rejected completion fails visibly with one metric and one diagnostic', () => {
  const h = makeHarness({ ownerHostId: BOX });
  const attachment = stageRow(h, { owner: CURRENT_HOST });   // fixture: a real rejection
  const outcome = h.sandbox._terminalFinishAttachmentUpload(sessionId, attachment, httpCompletion({}));
  assert.equal(outcome.outcome, 'rejected');

  const metrics = [];
  const diagnostics = [];
  const failed = h.sandbox._terminalRejectedUploadOutcome(sessionId, attachment, outcome, {
    metric: (id, event, details) => metrics.push({ id, event, details }),
    postDiagnostic: (id, event, row, details) => diagnostics.push({ id, event, row, details }),
  });

  assert.equal(failed, true, 'the row was live, so the failure was reported');
  assert.equal(attachment.status, 'failed');
  assert.equal(attachment.errorCode, 'CTM_UPLOAD_PUBLICATION_REJECTED');
  assert.equal(attachment.failureRetryable, false, 'never retryable -- a re-upload duplicates the image');
  assert.match(attachment.error, /invalid-publication/, 'the message names the reason');
  assert.match(attachment.error, /Reload/, 'and tells the user the way back to the true state');
  assert.equal(metrics.length, 1, 'exactly one metric');
  assert.equal(metrics[0].event, 'upload_publication_rejected');
  assert.equal(metrics[0].details.reason, 'invalid-publication');
  assert.equal(diagnostics.length, 1, 'exactly one diagnostic');
  assert.equal(diagnostics[0].event, 'upload_publication_rejected');
  assert.equal(diagnostics[0].details.reason, 'invalid-publication');
  assert.equal(diagnostics[0].row, attachment);
});

test('a row already removed from the draft is not mutated and reports nothing', () => {
  const h = makeHarness({ ownerHostId: BOX });
  const attachment = stageRow(h, { owner: CURRENT_HOST });
  h.draft.attachments.splice(h.draft.attachments.indexOf(attachment), 1);   // retired row
  const revision = h.draft.revision;

  const metrics = [];
  const diagnostics = [];
  const failed = h.sandbox._terminalRejectedUploadOutcome(sessionId, attachment, { reason: 'invalid-publication' }, {
    metric: (...args) => metrics.push(args),
    postDiagnostic: (...args) => diagnostics.push(args),
  });

  assert.equal(failed, false);
  assert.equal(attachment.status, 'uploading', 'a retired row keeps its own state');
  assert.equal(attachment.errorCode, undefined);
  assert.equal(metrics.length, 0, 'no metric for a row this tab no longer owns');
  assert.equal(diagnostics.length, 0, 'no diagnostic for a row this tab no longer owns');
  assert.equal(h.draft.revision, revision, 'no draft mutation');
});

// ---------------------------------------------------------------------------------------------
// Source contract: the paste staging site stamps the SESSION OWNER.
// ---------------------------------------------------------------------------------------------
function sliceTopLevelFunction(source, name) {
  const marker = `function ${name}(`;
  const start = source.indexOf(marker);
  assert.notEqual(start, -1, `public/index.html must still define ${name}()`);
  const rest = source.slice(start + 1);   // +1 so the declaration line cannot match itself
  const next = rest.match(/^  (?:async )?function /m);
  assert.ok(next, `a following top-level function must close the ${name}() slice`);
  return rest.slice(0, next.index);
}

test('_terminalInsertPastedImageFiles stages the owner from _terminalAttachmentOwnerHostId', () => {
  const fn = sliceTopLevelFunction(html, '_terminalInsertPastedImageFiles');
  const derived = fn.match(/const\s+(\w+)\s*=\s*_terminalAttachmentOwnerHostId\(/);
  assert.ok(derived, 'the slice must derive the staged owner from _terminalAttachmentOwnerHostId()');
  const addUploading = fn.slice(fn.indexOf('addUploading('));
  const owner = addUploading.match(/ownerHostId:\s*([^,\n]+)/);
  assert.ok(owner, 'the staging site must still pass ownerHostId');
  assert.equal(owner[1].trim(), derived[1], 'the addUploading owner must be that derived session owner');
  assert.equal(fn.includes('_terminalAttachmentCurrentHostId('), false,
    'the staging site must not stamp this browser\'s host');
});

// ---------------------------------------------------------------------------------------------
// Source contract: no `... === 'rejected'` branch in public/ may be a bare return.
// ---------------------------------------------------------------------------------------------
function jsFilesUnder(dir) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === 'vendor' || entry.name === 'node_modules') continue;
      out.push(...jsFilesUnder(full));
    } else if (entry.name.endsWith('.js')) {
      out.push(full);
    }
  }
  return out;
}

// The statement (or block) the match introduces: to end of line for a one-liner, to the matching
// close brace when the line opens a block.
function statementWindow(source, matchIndex) {
  const lineEnd = source.indexOf('\n', matchIndex);
  const line = source.slice(matchIndex, lineEnd === -1 ? source.length : lineEnd);
  const rest = source.slice(matchIndex);
  if (!/\{\s*$/.test(line)) return rest.slice(0, line.length);
  const open = matchIndex + line.length - 1;
  let depth = 0;
  for (let i = open; i < source.length; i += 1) {
    if (source[i] === '{') depth += 1;
    else if (source[i] === '}') { depth -= 1; if (depth === 0) return source.slice(matchIndex, i + 1); }
  }
  return rest;
}

test('every rejected-outcome branch in public/ is loud', () => {
  const files = [indexPath, ...jsFilesUnder(path.join(rootDir, 'public', 'js'))];
  const failures = [];
  for (const file of files) {
    const source = fs.readFileSync(file, 'utf8');
    const pattern = /\.?outcome\s*===\s*'rejected'/g;
    for (const match of source.matchAll(pattern)) {
      const window = statementWindow(source, match.index);
      if (!/\bthrow\b|_terminalRejectedUploadOutcome\(/.test(window)) {
        const line = source.slice(0, match.index).split('\n').length;
        failures.push(`${path.relative(rootDir, file)}:${line}`);
      }
    }
  }
  assert.deepEqual(failures, [],
    'a rejected upload outcome must throw or report through _terminalRejectedUploadOutcome');
});

// ---------------------------------------------------------------------------------------------
// Low-connectivity operation: a foreign mirror row that carries
// no owner id must NOT be claimed as THIS host. `_terminalAttachmentOwnerHostId` returns '' for it, so
// the paste/send path refuses ("not sent: owner unknown") instead of pasting an image path the owner
// cannot read. A local row (no origin, or an origin in the same-host set) is unchanged.
// ---------------------------------------------------------------------------------------------
function loadOwnerHelpers() {
  const sandbox = {
    Date, Number, String, Math, Array, Object, JSON, Set, Map, Boolean, isNaN,
    _currentInstanceManifest: { instanceId: CURRENT_HOST },
    _currentInstanceHello: null,
    window: {},
  };
  vm.createContext(sandbox);
  vm.runInContext([
    indexFn('_sessionOwnershipMeta'),
    indexFn('_terminalAttachmentCurrentHostId'),
    indexFn('_terminalAttachmentOwnerHostId'),
    indexFn('_terminalAttachmentSameHostIds'),
    indexFn('_terminalRefuseUnknownOwner'),
    html.match(/window\._ctmSessionOwnedElsewhere = [^\n]+/)[0],
  ].join('\n\n'), sandbox);
  return sandbox;
}

test('a foreign mirror row with no owner id is owner-unknown, never this host', () => {
  const h = loadOwnerHelpers();
  const owner = (row) => h._terminalAttachmentOwnerHostId(row);
  const elsewhere = (row) => h.window._ctmSessionOwnedElsewhere(row);

  // (1) a readonly mirror row with no owner id.
  const readonlyMirror = { meta: { ownership: { readonly: true } } };
  assert.equal(owner(readonlyMirror), '', 'owner unknown, never this host');
  assert.equal(elsewhere(readonlyMirror), true, 'so the send is routed away from the local paste path');

  // (2) a row whose origin is a foreign id and has no owner id.
  const foreignOrigin = { meta: { ownership: { originInstanceId: 'box-2', readonly: false } } };
  assert.equal(owner(foreignOrigin), '', 'owner unknown, never this host');
  assert.equal(elsewhere(foreignOrigin), true);

  // (3) a local row with no ids is still this host, byte-for-byte as today.
  assert.equal(owner({}), CURRENT_HOST);
  assert.equal(elsewhere({}), false);

  // (3b) an origin in the same-host set (a lineage alias) is local too.
  assert.equal(owner({ meta: { ownership: { originInstanceId: CURRENT_HOST } } }), CURRENT_HOST);

  // (4) a row with executionHostInstanceId set keeps that id.
  assert.equal(owner({ meta: { ownership: { executionHostInstanceId: BOX } } }), BOX);
});

test('pasting for an owner-unknown row refuses with "owner unknown" and never pastes locally', async () => {
  const h = loadOwnerHelpers();
  const toasts = [];
  const localPaste = [];
  Object.assign(h, {
    state: { sessions: new Map([[sessionId, { meta: { ownership: { readonly: true } } }]]) },
    id: sessionId,
    toast: (message) => toasts.push(message),
    console,
    // any local-paste machinery that is reached is recorded here:
    _terminalStagedAttachmentsEnabled: () => true,
    _terminalUploadPastedImage: async () => { localPaste.push('upload'); return { filename: 'x' }; },
    _terminalRecordImageAttachments: () => [],
    _terminalForwardImageAttachments: () => { localPaste.push('forward'); },
    _terminalImagePathText: () => 'x',
    _terminalImageTokenText: () => 'x',
  });
  const src = indexFn('_terminalInsertPastedImageFiles');
  // eslint-disable-next-line no-new-func -- the page's own function, evaluated against stubs (sloppy `with` scope)
  const fn = new Function('scope', 'with (scope) { return (' + src + '); }')(h);
  await fn([{ name: 'shot.png' }], { mode: 'token' });
  assert.deepEqual(localPaste, [], 'nothing is uploaded or pasted locally for an owner-unknown row');
  assert.deepEqual(toasts, ['Not sent: owner unknown']);
});
