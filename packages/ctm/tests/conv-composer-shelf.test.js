'use strict';
// @test-inputs: ../public/js/terminal/conv-composer.js ../public/js/agent-ui-primitives.js ../public/js/core/client-platform.js ../public/js/prompt-outbox.js ../public/js/prompt-outbox-drain.js ../public/js/send-refusal-copy.js ../public/js/session-phase.js ../public/index.html ../public/css/app.css
//
// The Conv
// composer's image SHELF (chip per pasted/dropped/attached image, per-item status, a visible failed
// chip with Retry, a remove ×) and the phone-parity attach GATE (`input.attachments !== false`, null
// caps refused with a visible sentence). The shipped bytes of conv-composer.js and
// agent-ui-primitives.js are driven through their REAL handlers; the DOM shim is the one
// tests/conv-composer.test.js already uses (parts/01-matches-selector.js), so there is one fake
// document in the tree, not two.
//
// The drop path is the primitive's own (createComposer wires dragover/dragleave/drop on the root).

const S = require('./conv-composer.test/state');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

// The deps tests/conv-composer.test.js installs before it calls parts/01 setup().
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

// The SAME sentence conv-composer.js ships (phone parity).
const UNAVAILABLE_SENTENCE =
  'Images are unavailable: this DeepSeek Harness agent did not advertise image prompt support.';

// ============================================================================
// Harness extras: object URLs, a controllable uploader, and the drop event.
// ============================================================================
function stubObjectUrls() {
  const created = [];
  const revoked = [];
  const prior = global.URL;
  let n = 0;
  global.URL = {
    createObjectURL: (file) => { const url = 'blob:preview-' + (++n); created.push({ url, file }); return url; },
    revokeObjectURL: (url) => { revoked.push(url); },
  };
  return { created, revoked, restore: () => { global.URL = prior; } };
}

function deferred() {
  let resolve; let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

/** A CTMUploader whose Promise the test resolves by hand, so the uploading state is observable. */
function stubDeferredUploader() {
  const calls = [];
  const gate = deferred();
  window.CTMImage = { normalizeForProvider: async (file, opts) => ({ blob: file, filename: opts.filename, mimeType: 'image/png' }) };
  window.CTMUploader = { upload: (request) => { calls.push(request); return gate.promise; } };
  window.fetch = async () => ({ ok: true, json: async () => ({ ok: true }) });
  return { calls, gate };
}

function imageFile(name, size) {
  return { name: name || 'shot.png', type: 'image/png', size: size || 4 };
}

function chipsOf(composer) {
  return composer.shelf ? composer.shelf.querySelectorAll('.conv-composer-chip') : [];
}

function dragEvent(dataTransfer) {
  const event = { dataTransfer, prevented: 0, preventDefault() { event.prevented += 1; } };
  return event;
}

function fire(composer, type, event) {
  const listeners = composer._listeners[type] || [];
  assert.ok(listeners.length, 'the primitive bound a ' + type + ' listener on the composer root');
  listeners.forEach((fn) => fn(event));
  return event;
}

function fileDataTransfer(files) {
  return { types: ['Files'], items: [], files };
}

/**
 * Type `text` at the end of the textarea through the composer's own edit path: the value grows, the
 * caret lands after it, and an `input` event fires — the labels already in the text stay bound.
 */
function typeAtEnd(composer, text) {
  composer.input.value = String(composer.input.value || '') + text;
  p.setCaret(composer, composer.input.value.length);
  p.inputEvent(composer, 'insertText');
}

test.afterEach(() => {
  S.PromptOutboxDrain.dispose();
  if (window.CTMPromptOutbox && typeof window.CTMPromptOutbox.dispose === 'function') window.CTMPromptOutbox.dispose();
});

// ============================================================================
// The shelf.
// ============================================================================

test('a pasted image shows a chip with a preview before the upload finishes, then goes ready', async () => {
  const { container } = p.setup();
  const urls = stubObjectUrls();
  try {
    S.capsById.set('s-a', { input: { attachments: true } });
    const { gate } = stubDeferredUploader();
    const composer = S.convComposer.ensure('s-a', container(), {});
    assert.ok(composer.shelf, 'createComposer exposes rootNode.shelf');
    assert.equal(composer.shelf.getAttribute('role'), 'list', 'the shelf is a role=list container');
    assert.equal(composer.shelf.hidden, true, 'an empty shelf is hidden');

    p.pasteInto(composer, p.imagePaste([imageFile('shot.png')]));

    // The chip exists BEFORE the upload settles, in the uploading state, with the object URL.
    const uploading = chipsOf(composer);
    assert.equal(uploading.length, 1, 'a chip appears immediately');
    assert.equal(composer.shelf.hidden, false, 'a non-empty shelf is shown');
    assert.equal(uploading[0].dataset.status, 'uploading', 'the chip starts uploading');
    const thumb = uploading[0].querySelector('.conv-composer-chip-thumb');
    assert.ok(thumb && thumb.src, 'the chip carries a thumbnail image');
    assert.match(String(thumb.src), /^blob:preview-/, 'the thumbnail is the local object URL while uploading');
    assert.equal(urls.created.length, 1, 'one object URL was created for the preview');

    gate.resolve({ id: 'img-1', filename: 'pasted.png', path: '/data/images/pasted.png' });
    await p.settle();

    const ready = chipsOf(composer);
    assert.equal(ready[0].dataset.status, 'ready', 'on 201 the chip is ready');
    assert.equal(ready[0].querySelector('.conv-composer-chip-thumb').src, '/api/images/file/pasted.png',
      'once ready the thumbnail is the served file');
  } finally { urls.restore(); }
});

test('dropping an image file does the same; a non-file drag is not intercepted', async () => {
  const { container } = p.setup();
  const urls = stubObjectUrls();
  try {
    S.capsById.set('s-b', { input: { attachments: true } });
    p.stubUploader();
    const composer = S.convComposer.ensure('s-b', container(), {});

    // A text drag never gets preventDefault-ed and never lights the drop target.
    const textOver = fire(composer, 'dragover', dragEvent({ types: ['text/plain'], files: [] }));
    assert.equal(textOver.prevented, 0, 'a non-file dragover is left to the browser');
    assert.equal(composer.classList.contains('is-drop-target'), false, 'a non-file drag does not light the target');
    const textDrop = fire(composer, 'drop', dragEvent({ types: ['text/plain'], files: [] }));
    assert.equal(textDrop.prevented, 0, 'a non-file drop is untouched');
    assert.equal(chipsOf(composer).length, 0, 'a non-file drop attaches nothing');

    // A file drag cancels dragover (required for drop to fire) and lights the target.
    const fileOver = fire(composer, 'dragover', dragEvent(fileDataTransfer([imageFile('dropped.png')])));
    assert.equal(fileOver.prevented, 1, 'dragover for Files is cancelled so drop fires');
    assert.equal(composer.classList.contains('is-drop-target'), true, 'the root shows the drop target class');
    fire(composer, 'dragleave', dragEvent(fileDataTransfer([imageFile('dropped.png')])));
    assert.equal(composer.classList.contains('is-drop-target'), false, 'dragleave clears the drop target');

    const drop = fire(composer, 'drop', dragEvent(fileDataTransfer([imageFile('dropped.png')])));
    assert.equal(drop.prevented, 1, 'the file drop is handled');
    assert.equal(composer.classList.contains('is-drop-target'), false, 'drop clears the drop target');
    await p.settle();
    const chips = chipsOf(composer);
    assert.equal(chips.length, 1, 'the dropped image is on the same shelf');
    assert.equal(chips[0].dataset.status, 'ready');
  } finally { urls.restore(); }
});

test('the primitive routes a drop through options.onDropFiles, falling back to options.onFiles', () => {
  const byDrop = [];
  const onlyFiles = [];
  const withDrop = S.AgentUIPrimitives.createComposer({ document: S.documentShim, onFiles: () => onlyFiles.push(1), onDropFiles: (files) => byDrop.push(files) });
  fire(withDrop, 'drop', dragEvent(fileDataTransfer([imageFile('x.png')])));
  assert.equal(byDrop.length, 1, 'onDropFiles wins when present');
  assert.equal(onlyFiles.length, 0, 'onFiles is not also called');
  const fallback = S.AgentUIPrimitives.createComposer({ document: S.documentShim, onFiles: (files) => onlyFiles.push(files) });
  fire(fallback, 'drop', dragEvent(fileDataTransfer([imageFile('y.png')])));
  assert.equal(onlyFiles.length, 1, 'onFiles is the fallback when onDropFiles is absent');
});

test('the remove button drops the chip and deletes its token text; the preview stays for an undo', async () => {
  const { container } = p.setup();
  const urls = stubObjectUrls();
  try {
    S.capsById.set('s-c', { input: { attachments: true } });
    p.stubUploader();
    const composer = S.convComposer.ensure('s-c', container(), {});
    p.pasteInto(composer, p.imagePaste([imageFile('shot.png')]));
    await p.settle();
    assert.equal(chipsOf(composer).length, 1);
    const preview = urls.created[0].url;

    composer.shelf.querySelectorAll('.conv-composer-chip')[0]
      .querySelector('.conv-composer-chip-remove').click();

    assert.equal(chipsOf(composer).length, 0, 'the remove × drops the chip');
    assert.equal(composer.shelf.hidden, true, 'the shelf hides again when empty');
    assert.doesNotMatch(String(composer.input.value), /\[Image #1\]/, 'the remove × deletes the token text too');
    assert.ok(!urls.revoked.includes(preview), 'the preview is kept while the removed image sits in the detached pool');

    composer.input.value = 'no image left';
    p.pressEnter(composer);
    await p.settle();
    assert.equal(S.submittedPrompts.length, 1);
    assert.equal(S.submittedPrompts[0].text, 'no image left', 'removed image leaves no label in the wire text');
  } finally { urls.restore(); }
});

test('a failed upload leaves a failed chip with the reason and a Retry; never only a console line', async () => {
  const { container } = p.setup();
  const urls = stubObjectUrls();
  try {
    S.capsById.set('s-d', { input: { attachments: true } });
    const { gate } = stubDeferredUploader();
    const composer = S.convComposer.ensure('s-d', container(), {});
    p.pasteInto(composer, p.imagePaste([imageFile('boom.png')]));
    gate.reject(new Error('server said no'));
    await p.settle();

    const chips = chipsOf(composer);
    assert.equal(chips.length, 1, 'the failed image stays as a chip');
    assert.equal(chips[0].dataset.status, 'failed', 'the chip is failed');
    const reason = chips[0].querySelector('.conv-composer-chip-error');
    assert.ok(reason, 'the reason is rendered, not just logged');
    assert.match(String(reason.textContent), /server said no/, 'the reason names the failure');
    assert.match(String(reason.title || ''), /server said no/, 'the reason is available as a title too');
    assert.ok(chips[0].querySelector('.conv-composer-chip-retry'), 'a Retry button is offered');

    // A failed chip blocks Send with one visible line and keeps the text.
    typeAtEnd(composer, 'keep me');
    p.pressEnter(composer);
    await p.settle();
    assert.equal(composer.input.value, '[Image #1] keep me', 'a failed chip keeps the draft');
    assert.equal(p.outboxRows('s-d').length, 0, 'nothing is appended while a chip is failed');
    const outcome = composer.querySelector('.conv-composer-outcome');
    assert.equal(outcome.hidden, false);
    assert.equal(outcome.textContent, 'Remove or retry the failed image.');
  } finally { urls.restore(); }
});

test('Retry re-uploads a failed chip to ready', async () => {
  const { container } = p.setup();
  const urls = stubObjectUrls();
  try {
    S.capsById.set('s-retry', { input: { attachments: true } });
    const { gate } = stubDeferredUploader();
    const composer = S.convComposer.ensure('s-retry', container(), {});
    p.pasteInto(composer, p.imagePaste([imageFile('flaky.png')]));
    gate.reject(new Error('transient'));
    await p.settle();
    assert.equal(chipsOf(composer)[0].dataset.status, 'failed');

    // Arm a fresh uploader for the retry.
    let calls = 0;
    window.CTMUploader = { upload: async () => { calls += 1; return { id: 'img-r', filename: 'recovered.png', path: '/data/images/recovered.png' }; } };
    chipsOf(composer)[0].querySelector('.conv-composer-chip-retry').click();
    await p.settle();
    assert.equal(calls, 1, 'Retry re-uploads exactly once');
    assert.equal(chipsOf(composer)[0].dataset.status, 'ready', 'the chip recovers to ready');
  } finally { urls.restore(); }
});

test('Send with an uploading chip shows one line and keeps the text and chips', async () => {
  const { container } = p.setup();
  const urls = stubObjectUrls();
  try {
    S.capsById.set('s-e', { input: { attachments: true } });
    const { gate } = stubDeferredUploader();
    const composer = S.convComposer.ensure('s-e', container(), {});
    typeAtEnd(composer, 'wait for it');
    p.pasteInto(composer, p.imagePaste([imageFile('slow.png')]));
    p.pressEnter(composer);
    await p.settle();

    assert.equal(composer.input.value, 'wait for it [Image #1] ', 'the text is kept');
    assert.equal(chipsOf(composer).length, 1, 'the chip is kept');
    assert.equal(p.outboxRows('s-e').length, 0, 'nothing is appended');
    const outcome = composer.querySelector('.conv-composer-outcome');
    assert.equal(outcome.textContent, 'Wait for the image to finish uploading.');

    // Once ready, the same send goes through with the label.
    gate.resolve({ id: 'img-w', filename: 'slow.png', path: '/data/images/slow.png' });
    await p.settle();
    p.pressEnter(composer);
    await p.settle();
    assert.equal(S.submittedPrompts.length, 1, 'the prompt is sent once the upload finishes');
    assert.equal(S.submittedPrompts[0].text, 'wait for it [Image #1]');
  } finally { urls.restore(); }
});

test('the Attach button feeds the same shelf and keeps its count', async () => {
  const { container } = p.setup();
  const urls = stubObjectUrls();
  try {
    S.capsById.set('s-f', { input: { attachments: true } });
    p.stubUploader();
    const composer = S.convComposer.ensure('s-f', container(), {});
    composer.fileInput.files = [imageFile('one.png'), imageFile('two.png')];
    composer.fileInput._listeners.change[0]();
    await p.settle();
    assert.equal(chipsOf(composer).length, 2, 'the Attach button feeds the same shelf');
    assert.equal(p.attachButton(composer).textContent, 'Attach (2)', 'the count still shows on the button');
  } finally { urls.restore(); }
});

test('shelf: Send keeps the labels exactly where the owner put them, with attachments in token order', async () => {
  const { container } = p.setup();
  const urls = stubObjectUrls();
  try {
    S.capsById.set('s-num', { input: { attachments: true } });
    p.stubUploader();
    const composer = S.convComposer.ensure('s-num', container(), {});
    p.pasteInto(composer, p.imagePaste([imageFile('a.png')]));
    p.pasteInto(composer, p.imagePaste([imageFile('b.png')]));
    await p.settle();
    assert.equal(chipsOf(composer).length, 2);

    // Retype the text so the two labels sit in the opposite order: nothing is renumbered or prepended.
    composer.input.value = 'A [Image #2] B [Image #1]';
    p.inputEvent(composer, 'insertText');
    p.pressEnter(composer);
    await p.settle();
    assert.equal(S.submittedPrompts.length, 1);
    assert.equal(S.submittedPrompts[0].text, 'A [Image #2] B [Image #1]', 'the wire text is the textarea value as typed');
    assert.deepEqual(S.submittedPrompts[0].options.attachments.map((att) => att.label), ['[Image #2]', '[Image #1]'],
      'attachments follow the first occurrence of each label in the text');
  } finally { urls.restore(); }
});

test('shelf: dropping a non-image file attaches nothing (only images reach the shelf)', async () => {
  const { container } = p.setup();
  const urls = stubObjectUrls();
  try {
    S.capsById.set('s-nonimg', { input: { attachments: true } });
    p.stubUploader();
    const composer = S.convComposer.ensure('s-nonimg', container(), {});
    const text = { name: 'notes.txt', type: 'text/plain' };
    fire(composer, 'drop', dragEvent(fileDataTransfer([text])));
    await p.settle();
    assert.equal(chipsOf(composer).length, 0, 'a non-image file never reaches the shelf');
  } finally { urls.restore(); }
});

// ============================================================================
// Gate parity.
// ============================================================================

test('caps with no input.attachments key (agent session) accept an image', async () => {
  const { container } = p.setup();
  const urls = stubObjectUrls();
  try {
    S.capsById.set('s-2a', { input: { queue: true } }); // no `attachments` key
    const { calls } = stubDeferredUploader();
    const composer = S.convComposer.ensure('s-2a', container(), {});
    assert.equal(p.attachButton(composer).hidden, false, 'the Attach button is shown when caps only omit attachments');
    p.pasteInto(composer, p.imagePaste([imageFile('ok.png')]));
    await p.settle();
    assert.equal(calls.length, 1, 'the image is accepted and uploaded');
    assert.equal(chipsOf(composer).length, 1);
  } finally { urls.restore(); }
});

test('input.attachments === false refuses with the visible sentence for ~4 s; nothing uploads', async (t) => {
  const { container } = p.setup();
  const urls = stubObjectUrls();
  t.mock.timers.enable({ apis: ['setTimeout'] });
  try {
    S.capsById.set('s-2b', { input: { attachments: false } }); // dsh-like
    const { calls } = stubDeferredUploader();
    const composer = S.convComposer.ensure('s-2b', container(), {});
    assert.equal(p.attachButton(composer).hidden, true, 'the Attach button is hidden for a refusing session');

    const prevented = p.pasteInto(composer, p.imagePaste([imageFile('nope.png')]));
    assert.equal(prevented, 1, 'the image paste is still intercepted');

    const outcome = composer.querySelector('.conv-composer-outcome');
    assert.ok(outcome, 'the refusal is a visible composer line');
    assert.equal(outcome.hidden, false);
    assert.equal(outcome.textContent, UNAVAILABLE_SENTENCE, 'the existing unavailable sentence is shown');
    assert.equal(calls.length, 0, 'nothing is uploaded on a refusal');
    assert.equal(chipsOf(composer).length, 0, 'no chip is created on a refusal');

    // ~4 s later the line clears itself.
    t.mock.timers.tick(4000);
    assert.equal(outcome.hidden, true, 'the transient refusal line clears itself');
  } finally { urls.restore(); }
});

test('null caps (a plain shell) refuse the same way, and a drop is refused too', async (t) => {
  const { container } = p.setup();
  const urls = stubObjectUrls();
  t.mock.timers.enable({ apis: ['setTimeout'] });
  try {
    const { calls } = stubDeferredUploader();
    const composer = S.convComposer.ensure('s-shell', container(), {}); // capsById has no entry → null caps
    assert.equal(p.attachButton(composer).hidden, true, 'null caps hide the Attach button');
    fire(composer, 'drop', dragEvent(fileDataTransfer([imageFile('x.png')])));
    await p.settle();
    assert.equal(calls.length, 0, 'a drop on a null-caps session uploads nothing');
    assert.equal(chipsOf(composer).length, 0);
    const outcome = composer.querySelector('.conv-composer-outcome');
    assert.equal(outcome.textContent, UNAVAILABLE_SENTENCE, 'null caps show the same sentence');
  } finally { urls.restore(); }
});

// ============================================================================
// Unlisted shapes: paths the acceptance list does not name but a real user
// reaches (a text paste, a multi-file drop, a remove mid-upload, recovery out
// of the blocked-Send state).
// ============================================================================

test('unlisted: a paste carrying no image is left to the browser — no chip, no refusal line', async () => {
  const { container } = p.setup();
  const urls = stubObjectUrls();
  try {
    S.capsById.set('s-u1', { input: { attachments: true } });
    const { calls } = stubDeferredUploader();
    const composer = S.convComposer.ensure('s-u1', container(), {});
    const prevented = p.pasteInto(composer, p.imagePaste([{ name: 'notes.txt', type: 'text/plain' }]));
    await p.settle();
    assert.equal(prevented, 0, 'a text-only paste is never intercepted');
    assert.equal(calls.length, 0, 'nothing uploads for a non-image paste');
    assert.equal(chipsOf(composer).length, 0, 'no chip for a non-image paste');
    const outcome = composer.querySelector('.conv-composer-outcome');
    assert.ok(!outcome || outcome.hidden === true, 'no refusal line is shown when caps allow images');
  } finally { urls.restore(); }
});

test('unlisted: several images in one drop become separate chips numbered 1..N in drop order', async () => {
  const { container } = p.setup();
  const urls = stubObjectUrls();
  try {
    S.capsById.set('s-u2', { input: { attachments: true } });
    p.stubUploader();
    const composer = S.convComposer.ensure('s-u2', container(), {});
    composer.input.value = 'go';
    p.setCaret(composer, 0);
    fire(composer, 'drop', dragEvent(fileDataTransfer([imageFile('one.png'), imageFile('two.png')])));
    await p.settle();
    const chips = chipsOf(composer);
    assert.equal(chips.length, 2, 'both dropped images reach the shelf');
    assert.equal(chips[0].dataset.status, 'ready');
    assert.equal(chips[1].dataset.status, 'ready');
    p.pressEnter(composer);
    await p.settle();
    assert.equal(S.submittedPrompts.length, 1);
    assert.equal(S.submittedPrompts[0].text, '[Image #1] [Image #2] go', 'drop order numbers the labels');
    assert.equal(S.submittedPrompts[0].options.attachments.length, 2);
  } finally { urls.restore(); }
});

test('unlisted: removing a chip while its upload is still in flight never resurrects it', async () => {
  const { container } = p.setup();
  const urls = stubObjectUrls();
  try {
    S.capsById.set('s-u3', { input: { attachments: true } });
    const { gate } = stubDeferredUploader();
    const composer = S.convComposer.ensure('s-u3', container(), {});
    p.pasteInto(composer, p.imagePaste([imageFile('in-flight.png')]));
    assert.equal(chipsOf(composer).length, 1);
    const preview = urls.created[0].url;

    chipsOf(composer)[0].querySelector('.conv-composer-chip-remove').click();
    assert.equal(chipsOf(composer).length, 0, 'the × drops the uploading chip');
    assert.ok(!urls.revoked.includes(preview), 'the preview is kept while the removed image sits in the detached pool');

    // The in-flight upload now settles: it must not put the removed chip back.
    gate.resolve({ id: 'img-late', filename: 'late.png', path: '/data/images/late.png' });
    await p.settle();
    assert.equal(chipsOf(composer).length, 0, 'the settled upload does not resurrect the removed chip');
    assert.equal(composer.shelf.hidden, true, 'the shelf stays hidden');
    composer.input.value = 'plain';
    p.pressEnter(composer);
    await p.settle();
    assert.equal(S.submittedPrompts.length, 1);
    assert.equal(S.submittedPrompts[0].text, 'plain', 'a removed image leaves no label in the wire text');
    assert.deepEqual(S.submittedPrompts[0].options.attachments, [], 'no attachment is sent for the removed image');
  } finally { urls.restore(); }
});

test('unlisted: after a failed chip blocks Send, removing it lets the same draft through and clears the line', async () => {
  const { container } = p.setup();
  const urls = stubObjectUrls();
  try {
    S.capsById.set('s-u4', { input: { attachments: true } });
    const { gate } = stubDeferredUploader();
    const composer = S.convComposer.ensure('s-u4', container(), {});
    p.pasteInto(composer, p.imagePaste([imageFile('bad.png')]));
    gate.reject(new Error('nope'));
    await p.settle();
    assert.equal(chipsOf(composer)[0].dataset.status, 'failed');

    typeAtEnd(composer, 'retry me');
    p.pressEnter(composer);
    await p.settle();
    assert.equal(S.submittedPrompts.length, 0, 'the failed chip blocks the send');
    const outcome = composer.querySelector('.conv-composer-outcome');
    assert.equal(outcome.textContent, 'Remove or retry the failed image.');
    assert.equal(composer.input.value, '[Image #1] retry me', 'the draft is kept');

    chipsOf(composer)[0].querySelector('.conv-composer-chip-remove').click();
    p.pressEnter(composer);
    await p.settle();
    assert.equal(S.submittedPrompts.length, 1, 'the same draft now sends');
    assert.equal(S.submittedPrompts[0].text, 'retry me');
    assert.equal(outcome.hidden, true, 'a successful send clears the blocked-Send line');
  } finally { urls.restore(); }
});

// ============================================================================
// The gate predicate itself, on the shipped bytes (source pin), so a later
// edit cannot silently restore `=== true`.
// ============================================================================
test('_convOnlyAttachAllowed is `caps && caps.input.attachments !== false`', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'public/js/terminal/conv-composer.js'), 'utf8');
  const start = source.indexOf('function _convOnlyAttachAllowed(');
  assert.ok(start > 0, 'the predicate still exists');
  const body = source.slice(start, start + 400);
  assert.doesNotMatch(body, /=== true/, 'the old `=== true` gate is gone');
  assert.match(body, /attachments !== false/, 'the phone parity check');
  assert.match(body, /!caps|!caps\b|caps == null|caps === null|\bif \(!caps\)/, 'null caps are refused');
});
