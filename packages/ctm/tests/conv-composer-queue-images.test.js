'use strict';
// @test-inputs: ../public/js/terminal/conv-composer.js ../public/js/prompt-outbox.js ../public/js/prompt-outbox-drain.js ../public/js/session-image-materialize.js ../public/js/agent-ui-primitives.js ../public/js/core/client-platform.js ../public/js/send-refusal-copy.js ../public/js/session-phase.js
//
// Queue facts, rows for the queued-image fix: a queued Conv prompt keeps its images.
//
//   At append the ready images move into the row; the shelf is empty after Send whether the row
//         was sent or queued;
//   A remote session whose owner is unreachable is appended (Queued, machine_unreachable) with
//         `origin:'viewer'` refs — no "Image not sent" toast, text not restored;
//   A later drain copies the images, rewrites the row to owner paths, and submits the owner paths
//         plus the original text with its [Image #N] labels and any /skill text;
//   The image manifest is posted exactly once for a row a later drain accepts;
//   A local session is byte-identical (no copy, no origin);
//   A queued row's text (skill text + labels) and attachments survive a reload of the outbox.
//
// The shipped bytes are driven through the real Conv composer handlers; the sandbox/DOM helpers are the
// ones tests/conv-composer-shelf.test.js and tests/conv-composer.test.js already share.

const S = require('./conv-composer.test/state');
const test = require('node:test');
const assert = require('node:assert/strict');

S.PromptOutboxFactory = require('../public/js/prompt-outbox.js');
S.PromptOutboxDrain = require('../public/js/prompt-outbox-drain.js');
S.sendRefusalCopy = require('../public/js/send-refusal-copy.js');
S.SessionPhase = require('../public/js/session-phase.js');
S.AgentUIPrimitives = require('../public/js/agent-ui-primitives');
S.CtmClientPlatform = require('../public/js/core/client-platform.js');
S.capsById = new Map();
S.toasts = [];
S.submittedPrompts = [];

global.window = global;
global.AgentUIPrimitives = S.AgentUIPrimitives;
global.CtmClientPlatform = S.CtmClientPlatform;
global.state = { sessions: new Map(), token: 'test-token' };
global._sessionClientCapsFor = (id) => S.capsById.get(id) || null;
global.toast = (message, options) => { S.toasts.push({ message, options }); };
S.convComposer = require('../public/js/terminal/conv-composer.js');

const p = require('./conv-composer.test/parts/01-matches-selector');

test.afterEach(() => {
  S.PromptOutboxDrain.dispose();
  if (window.CTMPromptOutbox && typeof window.CTMPromptOutbox.dispose === 'function') window.CTMPromptOutbox.dispose();
});

function imageFile(name) {
  return { name: name || 'shot.png', type: 'image/png', size: 4 };
}

function chipsOf(composer) {
  return composer.shelf ? composer.shelf.querySelectorAll('.conv-composer-chip') : [];
}

/** A materializeImages stub whose verdict the test flips through `state.mode`. */
function stubMaterialize(mode) {
  const calls = [];
  window.SessionImageMaterialize = {
    materializeImages: (args) => {
      calls.push(args);
      const verdict = typeof mode === 'function' ? mode(args) : mode;
      return Promise.resolve(verdict);
    },
  };
  return calls;
}

/** The owner-path copy the real module returns for a hub ref. */
function ownerImage(hub) {
  return Object.assign({}, hub, {
    filename: 'own.png', path: '/owner/data/images/own.png', file_path: '/owner/data/images/own.png',
  });
}

/** Upload + attach one image through the composer's real file-input handler. */
async function attachOne(composer, name) {
  composer.fileInput.files = [imageFile(name)];
  composer.fileInput._listeners.change[0]();
  await p.settle();
}

/**
 * Type `text` at the end of the textarea (keeping whatever tokens are already in it, so their labels
 * stay bound), then press Enter and let the module's promise chains run.
 */
async function send(composer, text) {
  composer.input.value = String(composer.input.value || '') + text;
  p.setCaret(composer, composer.input.value.length);
  p.inputEvent(composer, 'insertText');
  p.pressEnter(composer);
  await p.settle();
}

// Keys a durable row may carry: refs only, never `file`/`previewUrl`/`localId`/`status`/`error`.
const ROW_REF_KEYS = ['filename', 'id', 'kind', 'label', 'mimeType', 'origin', 'path', 'url'];

// ============================================================================
// The unreachable owner: the row is appended, the shelf clears.
// ============================================================================
test('a remote session queues at Send with origin refs; the shelf empties and nothing toasts', async () => {
  const sessionId = 's-remote-q';
  const { container, storage } = p.setup();
  S.capsById.set(sessionId, { input: { attachments: true } });
  p.stubUploader();
  window._ctmSessionOwnedElsewhere = () => true;
  const matCalls = stubMaterialize({ ok: false, code: 'machine_unreachable', message: 'the box is down', retryable: true });
  const composer = S.convComposer.ensure(sessionId, container(), {});
  await attachOne(composer, 'shot.png');
  assert.equal(chipsOf(composer).length, 1, 'the image is on the shelf before Send');

  await send(composer, '/review the change');

  const rows = p.outboxRows(sessionId);
  assert.equal(rows.length, 1, 'the prompt is queued, never refused');
  assert.equal(rows[0].state, 'waiting');
  assert.equal(rows[0].waitReason, 'machine_unreachable');
  assert.equal(rows[0].text, '[Image #1] /review the change', 'the label and the skill text are verbatim');
  assert.equal(matCalls.length, 1, 'the drain tries the copy at send time');
  assert.equal(matCalls[0].sessionId, sessionId);
  assert.equal(matCalls[0].token, 'test-token');
  assert.equal(S.toasts.length, 0, 'no "Image not sent" toast any more');
  assert.equal(composer.input.value, '', 'the durable row owns the prompt');
  assert.equal(chipsOf(composer).length, 0, 'the shelf is empty after Send');
  assert.equal(composer.shelf.hidden, true, 'the empty shelf is hidden again');

  // Refs only. No `file`, `previewUrl`, `localId`, `status` or `error` ever reaches the row.
  const att = rows[0].attachments[0];
  assert.deepEqual(Object.keys(att).sort(), ROW_REF_KEYS.slice().sort(),
    'the row stores exactly the ref fields (plus origin)');
  assert.equal(att.origin, 'viewer', 'a viewing-machine ref is marked so the drain copies it');
  assert.equal(att.filename, 'conv-image-1.png');
  assert.equal(att.path, '/data/images/conv-image-1.png');
  assert.equal(att.label, '[Image #1]');

  // The row survives a reload of the outbox (text + attachments).
  const reloaded = S.PromptOutboxFactory.createPromptOutbox({ storage, keyPrefix: 'ctm.promptOutbox.', isCurrent: () => true });
  const reloadedRow = reloaded.list(sessionId)[0];
  assert.equal(reloadedRow.text, '[Image #1] /review the change', 'the text survives reload verbatim');
  assert.equal(reloadedRow.attachments.length, 1, 'the attachment refs survive reload');
  assert.equal(reloadedRow.attachments[0].path, '/data/images/conv-image-1.png');
});

// ============================================================================
// The later drain copies, rewrites the row, and posts the manifest once.
// ============================================================================
test('a later drain submits the owner paths and the original text, and posts the manifest once', async () => {
  const sessionId = 's-remote-drain';
  const { container } = p.setup();
  S.capsById.set(sessionId, { input: { attachments: true } });
  const { posts } = p.stubUploader();
  window._ctmSessionOwnedElsewhere = () => true;
  let mode = { ok: false, code: 'machine_unreachable', message: 'down', retryable: true };
  const matCalls = stubMaterialize(() => mode);
  const composer = S.convComposer.ensure(sessionId, container(), {});
  await attachOne(composer, 'shot.png');
  await send(composer, '/review the change');
  assert.equal(p.outboxRows(sessionId)[0].state, 'waiting');

  // The box comes back: the reconnect drain (or Send now) accepts the row.
  mode = { ok: true, images: [ownerImage({ id: 'img-1', filename: 'conv-image-1.png', path: '/data/images/conv-image-1.png', url: '/api/images/file/conv-image-1.png', mimeType: 'image/png', kind: 'image', label: '[Image #1]', origin: 'viewer' })] };
  window.CTMPromptOutboxDrain.drainAll({ reset: true });
  await p.settle();

  assert.equal(S.submittedPrompts.length, 1, 'the later drain sends the row once');
  assert.equal(S.submittedPrompts[0].id, sessionId);
  assert.equal(S.submittedPrompts[0].text, '[Image #1] /review the change', 'the original text, verbatim');
  assert.equal(S.submittedPrompts[0].options.attachments.length, 1);
  assert.equal(S.submittedPrompts[0].options.attachments[0].path, '/owner/data/images/own.png',
    'submitPrompt receives the OWNER path, never the hub path');

  // The row is rewritten to the owner paths so a redrain never copies twice.
  const row = p.outboxRows(sessionId)[0];
  assert.equal(row.attachments[0].path, '/owner/data/images/own.png', 'the row now names the owner path');
  assert.equal(row.attachments[0].origin, undefined, 'the viewer origin is dropped after the copy');

  // Exactly one manifest, naming the owner path.
  assert.equal(posts.length, 1, 'the manifest is posted exactly once for the accepted row');
  assert.match(posts[0].url, /\/api\/sessions\/s-remote-drain\/image-refs\?token=test-token$/);
  const body = JSON.parse(posts[0].init.body);
  assert.equal(body.promptText, '[Image #1] /review the change');
  assert.equal(body.images[0].path, '/owner/data/images/own.png', 'the manifest names the owner path');
  assert.equal(body.images[0].label, '[Image #1]');
  assert.equal(matCalls.length, 2, 'one copy attempt at the first send, one at the successful drain');
});

test('a retransmit of an accepted row never copies again and never double-posts the manifest', async () => {
  const sessionId = 's-remote-again';
  const { container } = p.setup();
  S.capsById.set(sessionId, { input: { attachments: true } });
  const { posts } = p.stubUploader();
  window._ctmSessionOwnedElsewhere = () => true;
  const matCalls = stubMaterialize({
    ok: true, images: [ownerImage({ id: 'img-1', filename: 'conv-image-1.png', path: '/data/images/conv-image-1.png', url: '/api/images/file/conv-image-1.png', mimeType: 'image/png', kind: 'image', label: '[Image #1]', origin: 'viewer' })],
  });
  const composer = S.convComposer.ensure(sessionId, container(), {});
  await attachOne(composer, 'shot.png');
  await send(composer, 'go');
  assert.equal(S.submittedPrompts.length, 1);
  assert.equal(matCalls.length, 1, 'the copy runs once');
  assert.equal(posts.length, 1, 'the manifest is posted once');

  // A retransmit: put the (already rewritten) row back to waiting and drain again.
  const cmid = p.outboxRows(sessionId)[0].clientMessageId;
  window.CTMPromptOutbox.markWaiting(sessionId, cmid, 'transport_unavailable');
  window.CTMPromptOutboxDrain.drainAll({ reset: true });
  await p.settle();

  assert.equal(S.submittedPrompts.length, 2, 'the retransmit sends again');
  assert.equal(matCalls.length, 1, 'the row no longer carries origin:viewer, so nothing is copied again');
  assert.equal(posts.length, 1, 'the manifest is not posted twice for the same clientMessageId');
});

// ============================================================================
// A non-retryable copy failure fails the row visibly.
// ============================================================================
test('an image_source_unavailable copy failure fails the row visibly (no submit)', async () => {
  const sessionId = 's-remote-gone';
  const { container } = p.setup();
  S.capsById.set(sessionId, { input: { attachments: true } });
  p.stubUploader();
  window._ctmSessionOwnedElsewhere = () => true;
  stubMaterialize({ ok: false, code: 'image_source_unavailable', message: 'The image is no longer available on this machine', retryable: false });
  const composer = S.convComposer.ensure(sessionId, container(), {});
  await attachOne(composer, 'shot.png');

  await send(composer, 'gone');
  await p.settle();

  assert.equal(S.submittedPrompts.length, 0, 'a non-retryable copy failure never submits');
  assert.equal(chipsOf(composer).length, 0, 'the shelf still cleared at append');
  const outcome = composer.querySelector('.conv-composer-outcome');
  assert.ok(outcome && outcome.hidden === false, 'the failure is shown in the composer');
  assert.match(String(outcome.textContent), /no longer available/, 'the reason names the failure');
  assert.equal(S.toasts.length, 0, 'the copy failure is not an "Image not sent" toast any more');
  // The row was retired by the restore path; its text came back to the composer.
  assert.equal(p.outboxRows(sessionId).length, 0, 'the impossible row is retired, never left queued');
});

// ============================================================================
// A local session is byte-identical: no copy, no origin.
// ============================================================================
test('a local session never copies and its attachments carry no origin', async () => {
  const sessionId = 's-local';
  const { container } = p.setup();
  S.capsById.set(sessionId, { input: { attachments: true } });
  const { posts } = p.stubUploader();
  const matCalls = stubMaterialize({ ok: true, images: [] }); // present, must never be called
  const composer = S.convComposer.ensure(sessionId, container(), {});
  await attachOne(composer, 'shot.png');

  await send(composer, 'local please');
  await p.settle();

  assert.equal(matCalls.length, 0, 'a local session copies nothing');
  assert.equal(S.submittedPrompts.length, 1);
  assert.equal(S.submittedPrompts[0].text, '[Image #1] local please');
  const att = S.submittedPrompts[0].options.attachments[0];
  assert.equal(att.origin, undefined, 'a local attachment has no origin field');
  assert.deepEqual(Object.keys(att).sort(), ROW_REF_KEYS.filter((k) => k !== 'origin').sort(),
    'the local wire carries exactly the ref fields');
  assert.equal(att.path, '/data/images/conv-image-1.png', 'the local path is unchanged');
  assert.equal(posts.length, 1, 'the local send still posts its manifest once');
});
