'use strict';

// The SEND-failure line. A send failure is not an upload
// failure -- the bytes are already on the box and the draft row still holds them -- so the advice is
// "press Enter to try again", never "paste it again" (which would upload a second copy).
//
// Every fixture here is synthetic: the machine name is a placeholder ("Example box").

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { sendFailureLine, SEND_FAILURE_TOAST_KEY_PREFIX } = require('../public/js/ctm-uploader');

const LINE_NAMED = 'Not sent — couldn\'t reach Example box. The image is still attached; press Enter to try again.';
const LINE_LOCAL = "Not sent — CTM didn't answer. The image is still attached; press Enter to try again.";
const LINE_CHANGED = 'Not sent — the image changed or was removed. Remove the chip and paste the image again.';
const LINE_TOO_LARGE = 'Image not sent — it is too large. Try a smaller image.';
// A code token is any `CTM_` prefix or any run of six or more upper-case/underscore characters.
const CODE_TOKEN = /CTM_|[A-Z_]{6,}/;

test('a named 503 send failure names the machine and keeps the image', () => {
  assert.equal(sendFailureLine({ status: 503, code: 'machine_unreachable' }, { machineName: 'Example box' }), LINE_NAMED);
});

test('retryable failures without a name use the local wording', () => {
  for (const error of [
    { status: 503, code: 'machine_unreachable' },
    { status: 0 },
    { status: 429 },
    { status: 500 },
    { status: 502 },
    { status: 599 },
    { code: 'CTM_UPLOAD_NETWORK' },
    { code: 'CTM_UPLOAD_TIMEOUT' },
    { code: 'CTM_UPLOAD_STALLED' },
    { code: 'CTM_UPLOAD_UNVERIFIED' },
  ]) {
    assert.equal(sendFailureLine(error, {}), LINE_LOCAL, JSON.stringify(error));
    assert.equal(sendFailureLine(error, { machineName: '   ' }), LINE_LOCAL, 'a blank name is no name');
  }
});

// "The image changed or was removed" is a claim about the SERVER's answer, so it may only be made
// when the server actually answered with a 4xx. An error that never reached a response -- a fetch
// TypeError, an untyped Error, an empty object -- must keep the retryable wording: the bytes are
// still attached, and a second paste would upload a duplicate.
test('a status-less error keeps the retryable line, never the changed line', () => {
  assert.equal(sendFailureLine(new TypeError('Failed to fetch'), {}), LINE_LOCAL,
    'a plain fetch TypeError is not a 4xx');
  assert.equal(sendFailureLine(new TypeError('Failed to fetch'), { machineName: 'Example box' }),
    LINE_NAMED, 'the same error still names the machine when the refusal carried one');
  assert.equal(sendFailureLine({}, {}), LINE_LOCAL, 'an error with neither status nor code is not a 4xx');
  assert.equal(sendFailureLine(new Error('Failed to fetch'), {}), LINE_LOCAL, 'an untyped Error is not a 4xx');
  assert.equal(sendFailureLine({ code: 'CTM_UPLOAD_OTHER' }, {}), LINE_LOCAL,
    'an unknown code with no status is not a 4xx');
  assert.equal(sendFailureLine({ status: 0 }, {}), LINE_LOCAL, 'a reported status 0 is not a 4xx');
  assert.equal(sendFailureLine({ status: 429 }, {}), LINE_LOCAL, '429 is a throttle, not a refusal');
});

test('409 and other 4xx tell the owner to remove and re-paste; 413 keeps the too-large line', () => {
  for (const error of [
    { status: 409, code: 'etag_mismatch' },
    { status: 400 },
    { status: 401 },
    { status: 403 },
    { status: 404 },
    { status: 422 },
    { status: 409 },
    { status: 404 },
  ]) {
    assert.equal(sendFailureLine(error, { machineName: 'Example box' }), LINE_CHANGED, JSON.stringify(error));
  }
  assert.equal(sendFailureLine({ status: 413 }, {}), LINE_TOO_LARGE);
  assert.equal(sendFailureLine({ code: 'CTM_UPLOAD_TOO_LARGE', status: 0 }, {}), LINE_TOO_LARGE);
  // The one status-less code that means the request itself was refused rather than unanswered.
  assert.equal(sendFailureLine({ code: 'CTM_UPLOAD_STALE' }, { machineName: 'Example box' }), LINE_CHANGED,
    'a changed page identity can never be sent from here, so "press Enter again" would loop');
});

test('no line ever carries a code, and a retryable line never says "paste it again"', () => {
  const errors = [
    {},
    undefined,
    null,
    new Error('Machine Example box is unreachable'),
    { code: 'CTM_UPLOAD_HTTP', status: 503 },
    { code: 'machine_origin_demoted', status: 503, machineName: 'Example box' },
    { code: 'CTM_UPLOAD_STALE', status: 0 },
    { code: 'CTM_UPLOAD_CANCELED' },
    { status: 0 },
    { status: 429 },
    { status: 500 },
    { status: 401 },
    { status: 413 },
    { code: 'CTM_UPLOAD_UNVERIFIED' },
  ];
  for (const error of errors) {
    for (const opts of [{}, { machineName: 'Example box' }, { machineName: '' }, { enterSent: true }]) {
      const line = sendFailureLine(error, opts);
      assert.equal(typeof line, 'string', 'a send failure always renders some line');
      assert.ok(line.length > 0);
      assert.ok(!CODE_TOKEN.test(line), `no code token in ${JSON.stringify(line)}`);
    }
  }
  // The retryable wordings are the two that keep the image and ask for Enter.
  for (const opts of [{}, { machineName: 'Example box' }]) {
    const line = sendFailureLine({ status: 503 }, opts);
    assert.ok(!/paste it again/i.test(line), `a retryable line never says "paste it again": ${line}`);
    assert.ok(/press Enter to try again/i.test(line), `a retryable line asks for Enter: ${line}`);
  }
  // A cancel is the one error with nothing to say.
  assert.equal(sendFailureLine({ code: 'CTM_UPLOAD_CANCELED', status: 0 }, {}), LINE_LOCAL,
    'sendFailureLine has no cancel branch: a caller reaches it only after a real refusal');
});

test('the toast key prefix is exported so index.html and the tests share one string', () => {
  assert.equal(SEND_FAILURE_TOAST_KEY_PREFIX, 'terminal-image-send:');
});

// The two throws that can refuse a send copy the response body's identity onto the Error, so
// the line above can name the machine. This is a source assertion (the throws are not exported).
test('the freeze and finalize throws carry machineName and detail from the response body', () => {
  const ctmRoot = path.join(__dirname, '..');
  const freeze = fs.readFileSync(path.join(ctmRoot, 'public/js/terminal/runtime-10-b.js'), 'utf8');
  assert.match(freeze, /machineName: data\.machineName/,
    'the freeze throw copies machineName onto the Error');
  assert.match(freeze, /detail: data\.detail/, 'the freeze throw copies detail onto the Error');

  const indexHtml = fs.readFileSync(path.join(ctmRoot, 'public/index.html'), 'utf8');
  // Anchor on the MAIN submit path's body ("submittedInputId: started.submission.id"); the
  // after-Enter RESUME path is deliberately left alone, so a bare text search would find it.
  const anchor = indexHtml.indexOf('submittedInputId: started.submission.id');
  assert.ok(anchor > 0, 'the main submit path exists');
  const finalize = indexHtml.slice(anchor, anchor + 900);
  assert.match(finalize, /machineName: data\.machineName/, 'the finalize throw copies machineName');
  assert.match(finalize, /detail: data\.detail/, 'the finalize throw copies detail');
  assert.match(finalize, /code: data\.code/, 'the finalize throw copies code');
  assert.match(finalize, /status: response\.status/, 'the finalize throw copies status');
});
