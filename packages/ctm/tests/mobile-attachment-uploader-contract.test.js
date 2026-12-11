'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { extractFunctionSource } = require('./helpers/source-slice');

const source = fs.readFileSync(path.join(__dirname, '..', 'public', 'm', 'app.js'), 'utf8');

test('mobile attachments use the shared uploader and retain retryable failed entries', () => {
  assert.match(source, /window\.CTMUploader\.upload\(/);
  assert.match(source, /data-attachment-retry=/);
  assert.match(source, /attachment\.status = 'failed'/);
  assert.match(source, /requestId: attachment\.requestId/);
  assert.match(source, /_uploadFile: file/);
  assert.match(source, /size:\s*file\.size\s*\|\|\s*uploadBlob\.size\s*\|\|\s*0/,
    'successful zero-byte source metadata must not reference an out-of-scope normalization variable');
  assert.doesNotMatch(source, /size:\s*file\.size\s*\|\|\s*blob\.size/);
});

test('mobile send paths reject pending or failed attachment state', () => {
  const guards = source.match(/attachments\.some\(\(item\) => item\.status !== 'ready'\)/g) || [];
  assert.equal(guards.length, 1, 'the session-detail composer gates send');
  assert.match(source, /Wait for uploads to finish, or retry\/remove failed attachments\./);
  // The phone Memda composer is the shared chat conversation, which
  // gates send on the same not-ready attachment state.
  const conversation = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'memda', 'chat-conversation.js'), 'utf8');
  assert.match(conversation, /chatAttachments\.some\(function\(a\) \{ return a && a\.status !== 'ready'; \}\)/,
    'the shared Memda conversation (desktop and phone) gates send on pending or failed attachments');
});

// app.js is a DOMContentLoaded IIFE with no exported internals and no
// existing status-set test, so this is a source-regex assertion on the real
// bytes that ship (not a reimplementation) -- the smallest thing that proves
// 'queued_by_agent' is in the mobile lane's accepted-status set.
test("mobile lane's REMOTE_SUBMISSION_ACCEPTED_STATUSES includes queued_by_agent (sent-class status)", () => {
  const start = source.indexOf('const REMOTE_SUBMISSION_ACCEPTED_STATUSES = new Set([');
  assert.ok(start >= 0, 'REMOTE_SUBMISSION_ACCEPTED_STATUSES must still be a bare Set literal');
  const line = source.slice(start, source.indexOf('\n', start));
  assert.match(line, /'queued_by_agent'/);
  assert.match(line, /'accepted_by_terminal'/);
  assert.match(line, /'durable_user_message_seen'/);
  assert.match(line, /'response_started'/);
});

// ===================================================================
// The phone's image attach is a CAPABILITY gate. A card whose live child did not advertise image prompt support
// (`agentCapabilities.input.attachments === false`) must not upload an image, must disable the
// "Attach image" menu option, and must say WHY in the same sentence the desktop conv-only composer
// uses. `sessionImageAttachAllowed` is lifted from the shipped bytes, so the card matrix below is
// the real predicate, not a reimplementation.
// ===================================================================
const MOBILE_IMAGE_ATTACH_UNAVAILABLE = 'Images are unavailable: this DeepSeek Harness agent did not advertise image prompt support.';

function loadSessionImageAttachAllowed() {
  // The two core modules public/m/index.html loads before app.js ride the realm.
  const context = {
    CTMRemoteOutcomeCodes: require('../public/js/core/remote-outcome-codes'),
    CTMSendOutcome: require('../public/m/send-outcome'),
  };
  vm.createContext(context);
  vm.runInContext([
    extractFunctionSource(source, 'cardCapabilities', { kind: 'function' }).text,
    extractFunctionSource(source, 'sessionImageAttachAllowed', { kind: 'function' }).text,
  ].join('\n'), context);
  return context.sessionImageAttachAllowed;
}

test('sessionImageAttachAllowed reads cardCapabilities(card).input.attachments', () => {
  const allowed = loadSessionImageAttachAllowed();
  assert.equal(allowed({ agentCapabilities: { input: { attachments: false } } }), false,
    'a dsh card whose child advertised no image support is refused');
  assert.equal(allowed({ agentCapabilities: { input: { attachments: true } } }), true,
    'the same card once the child advertises image support');
  assert.equal(allowed({ capabilities: { input: { attachments: false } } }), false,
    'the fallback `capabilities` key is read too');
  assert.equal(allowed({ agentCapabilities: { input: { send: true } } }), true,
    'a card with no attachments flag is not silently gated off');
  assert.equal(allowed({}), true, 'a card with no capability record at all (every non-dsh session) is unchanged');
});

test('the refusal sentence is the desktop conv-only composer’s own', () => {
  assert.match(source, new RegExp(`const MOBILE_IMAGE_ATTACH_UNAVAILABLE = '${MOBILE_IMAGE_ATTACH_UNAVAILABLE.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}';`));
  const desktop = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'terminal', 'conv-composer.js'), 'utf8');
  assert.ok(desktop.includes(MOBILE_IMAGE_ATTACH_UNAVAILABLE),
    'phone and desktop must state the same reason for the same capability verdict');
});

test('the image menu option is disabled and titled, and attachMobileFiles refuses before any upload', () => {
  const forEach = source.slice(source.indexOf("document.querySelectorAll('[data-send-menu-attach]')"));
  const block = forEach.slice(0, forEach.indexOf('});') + 3);
  assert.match(block, /sessionImageAttachAllowed\(state\.activeSession\)/, 'the menu option asks the capability predicate');
  assert.match(block, /option\.disabled = state\.composerSending \|\| !state\.activeSession \|\| !attachAllowed/,
    'the image option is disabled when the capability is absent');
  assert.match(block, /option\.title = attachAllowed \? 'Attach image' : MOBILE_IMAGE_ATTACH_UNAVAILABLE/,
    'and its title explains why');

  const attach = extractFunctionSource(source, 'attachMobileFiles', { kind: 'function' }).text;
  assert.match(attach, /if \(requestedKind === 'image' && !sessionImageAttachAllowed\(state\.activeSession\)\) \{[\s\S]{0,120}setAttachmentComposerStatus\(MOBILE_IMAGE_ATTACH_UNAVAILABLE, 'error'[\s\S]{0,40}return;/,
    'attachMobileFiles refuses an image attach with the same sentence, before any upload starts');
  const refusalAt = attach.indexOf('sessionImageAttachAllowed');
  const uploadAt = attach.indexOf('uploadMobileAttachment');
  assert.ok(refusalAt >= 0 && uploadAt > refusalAt, 'the refusal precedes the upload loop');
});

// ===================================================================
// The composer
// no longer copies an image to a session's owning machine at Send — that pre-append copy refused the
// prompt whenever the box was unreachable. It now writes REF objects to the durable row (with
// `origin:'viewer'` when the session is owned elsewhere) and the generic drain copies them at drain
// time. The shipped bytes are loaded into a `node:vm` sandbox; the spies are `_ctmSessionOwnedElsewhere`,
// `SessionImageMaterialize` (present, but MUST NOT be called at Send any more) and the durable outbox.
// The drain-time copy itself is covered by tests/conv-composer-queue-images.test.js.
// ===================================================================
const CONV_ONLY_SOURCE = fs.readFileSync(
  path.join(__dirname, '..', 'public', 'js', 'terminal', 'conv-composer.js'), 'utf8');

/**
 * A minimal durable outbox: `append` records what the row would store, and NOTHING is listable, so the
 * composer's render path (which needs a DOM) never runs. This file only pins the composer's append
 * contract; the drain's copy is exercised in tests/conv-composer-queue-images.test.js.
 */
function memoryOutbox(calls) {
  return {
    append(sessionId, text, attachments, options) {
      const clientMessageId = (options && options.clientMessageId) || 'c-' + (calls.appended.length + 1);
      const row = {
        sessionId, clientMessageId, text: String(text || ''),
        attachments: JSON.parse(JSON.stringify(attachments || [])), state: 'pending',
      };
      calls.appended.push(row);
      return JSON.parse(JSON.stringify(row));
    },
    list() { return []; },
  };
}

function loadConvOnlySubmit({ sessionId, session, remote, withMaterialize = true }) {
  const calls = { appended: [], materialize: [], submit: [], toast: [], warns: [], fetch: [] };
  const window = {
    _ctmSessionOwnedElsewhere: () => remote,
    CTMPromptOutbox: memoryOutbox(calls),
    submitPrompt: (id, text, options) => {
      calls.submit.push({ id, text, options });
      return Promise.resolve({ ok: true, status: 'sent' });
    },
  };
  if (withMaterialize) {
    window.SessionImageMaterialize = {
      materializeImages: (args) => { calls.materialize.push(args); return Promise.resolve({ ok: true, images: [] }); },
    };
  }
  // conv-composer.js ships as an IIFE whose moved internals are module-scoped. The test reads the
  // two it drives (`_convOnlyImages`, `_convOnlySubmit`) from the module's Node-only `__test` seam
  // (`module.exports`), never from the frozen browser global — so the sandbox carries a `module`.
  const sandbox = {
    state: { sessions: new Map([[sessionId, session]]), token: 't' },
    window,
    console: { warn: (...a) => calls.warns.push(a), log() {}, error() {} },
    toast: (...a) => calls.toast.push(a),
    fetch: (url, init) => {
      calls.fetch.push({ url, init });
      return Promise.resolve({ ok: true, json: () => Promise.resolve({ ok: true }) });
    },
    module: { exports: {} },
  };
  vm.createContext(sandbox);
  vm.runInContext(CONV_ONLY_SOURCE, sandbox, { filename: 'conv-composer.js' });
  const seam = sandbox.module.exports && sandbox.module.exports.__test;
  if (!seam) throw new Error('conv-composer.js did not expose its __test seam on module.exports');
  // `_convOnlySubmit` now takes (entry, text) instead of (id, composer, text); the entry carries the
  // session id, the composer and the mount options.
  const submit = (sessionId, composer, text) =>
    seam._convOnlySubmit({ sessionId, composer, options: {}, pending: false }, text);
  return { submit, images: seam._convOnlyImages, calls, window };
}

function convOnlyComposer() {
  const calls = [];
  return {
    input: { value: '' },
    // _convOnlyRunning reads primaryButton.dataset.sendMode; 'send' means idle, not running.
    primaryButton: { dataset: { sendMode: 'send' } },
    setRunningState: (...a) => calls.push(a),
    querySelector: () => null,
    _runningCalls: calls,
  };
}

const HUB_IMAGE = {
  id: 'hub-1', filename: 'hub.png', path: '/hub/data/images/hub.png',
  url: '/api/images/file/hub.png', mimeType: 'image/png', label: '[Image #1]', kind: 'image', status: 'ready',
};

// The ref keys a row may carry: never file/previewUrl/localId/status/error.
const ROW_REF_KEYS = ['filename', 'id', 'kind', 'label', 'mimeType', 'origin', 'path', 'url'];

test('a remote session writes origin:viewer refs at Send and never copies pre-append', async () => {
  const sessionId = 's-remote';
  const session = { _id: sessionId, _convOnly: true };
  const { submit, images, calls } = loadConvOnlySubmit({ sessionId, session, remote: true });
  images.set(sessionId, [HUB_IMAGE]);
  const composer = convOnlyComposer();

  await submit(sessionId, composer, '/review [Image #1] the change');

  assert.equal(calls.materialize.length, 0, 'the copy is no longer at Send time');
  assert.equal(calls.toast.length, 0, 'and there is no "Image not sent" refusal toast any more');
  assert.equal(composer.input.value, '', 'the durable row owns the prompt');
  assert.equal(images.get(sessionId), undefined, 'the shelf is cleared at append');
  assert.equal(calls.appended.length, 1, 'exactly one row is written');
  assert.equal(calls.appended[0].text, '/review [Image #1] the change',
    'the row carries the text as typed: the label sits where it was placed and is never prepended or renumbered');
  const att = calls.appended[0].attachments[0];
  assert.equal(att.origin, 'viewer', 'a viewing-machine ref is marked so the drain copies it');
  assert.deepEqual(Object.keys(att).sort(), ROW_REF_KEYS.slice().sort(), 'the row stores exactly the ref fields');
  assert.equal(att.path, '/hub/data/images/hub.png');
});

test('a missing SessionImageMaterialize does not block the append (no copy at Send)', async () => {
  const sessionId = 's-remote-no-module';
  const session = { _id: sessionId, _convOnly: true };
  const { submit, images, calls } = loadConvOnlySubmit({ sessionId, session, remote: true, withMaterialize: false });
  images.set(sessionId, [HUB_IMAGE]);
  const composer = convOnlyComposer();

  await submit(sessionId, composer, 'hello [Image #1]');

  assert.equal(calls.toast.length, 0, 'a missing copy module is not a Send-time refusal any more');
  assert.equal(calls.appended.length, 1, 'the row is still written');
  assert.equal(calls.appended[0].attachments[0].origin, 'viewer');
});

test('a local session writes refs with no origin and never materializes', async () => {
  const sessionId = 's-local';
  const session = { _id: sessionId, _convOnly: true };
  const { submit, images, calls } = loadConvOnlySubmit({ sessionId, session, remote: false });
  images.set(sessionId, [HUB_IMAGE]);
  const composer = convOnlyComposer();

  await submit(sessionId, composer, 'hello [Image #1]');

  assert.equal(calls.materialize.length, 0, 'a local session copies nothing');
  assert.equal(calls.appended.length, 1);
  const att = calls.appended[0].attachments[0];
  assert.equal(att.origin, undefined, 'a local ref has no origin field');
  assert.deepEqual(Object.keys(att).sort(), ROW_REF_KEYS.filter((k) => k !== 'origin').sort());
});
