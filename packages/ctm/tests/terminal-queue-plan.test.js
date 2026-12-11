'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const { buildTerminalQueuePlan, TEXT_PASTE_HOLD_MS, IMAGE_PASTE_HOLD_MS } = require('../public/js/terminal-queue-plan.js');
const { materializeImages } = require('../public/js/session-image-materialize.js');
const { itemRecoveryPolicy } = require('../public/js/queue-panel-submission-reconcile.js');

const PASTE_START = '\x1b[200~';
const PASTE_END = '\x1b[201~';

// Strip the bracketed-paste wrapper to recover the raw content of a step.
function unwrap(data) {
  assert.ok(data.startsWith(PASTE_START) && data.endsWith(PASTE_END), `expected a paste-wrapped step, got: ${JSON.stringify(data)}`);
  return data.slice(PASTE_START.length, data.length - PASTE_END.length);
}

describe('buildTerminalQueuePlan', () => {
  it('plans a three-image run with no text lost, in order', () => {
    const text = '1. tidy up the layout of the sample dashboard. [Image #1]\n\n2. the sidebar overflows when a row is long: [Image #2]. It should wrap instead\n\n3. show a short count summary as the other panels do. [Image #3]';
    const images = [
      { label: '[Image #1]', path: '/tmp/a.png' },
      { label: '[Image #2]', path: '/tmp/b.png' },
      { label: '[Image #3]', path: '/tmp/c.png' },
    ];

    const plan = buildTerminalQueuePlan({ text, images, includeEnter: true });

    // Alternates text, image, text, image, text, image, enter.
    const types = plan.steps.map(s => s.type);
    assert.deepStrictEqual(types, ['paste', 'paste', 'paste', 'paste', 'paste', 'paste', 'enter']);
    assert.strictEqual(plan.substituted, true);

    // Concatenating the text-paste contents (skipping image-path steps) must
    // reproduce the original text with only the labels removed — i.e. no text lost.
    const imagePaths = new Set(['/tmp/a.png', '/tmp/b.png', '/tmp/c.png']);
    const reconstructedText = plan.steps
      .filter(s => s.type === 'paste')
      .map(s => unwrap(s.data))
      .filter(content => !imagePaths.has(content))
      .join('');
    const expectedText = text.replace(/\[Image #\d+\]/g, '');
    assert.strictEqual(reconstructedText, expectedText);

    // Image steps carry the raw (unquoted — no special chars) path, in order.
    const imageSteps = plan.steps.filter(s => s.type === 'paste' && imagePaths.has(unwrap(s.data)));
    assert.deepStrictEqual(imageSteps.map(s => unwrap(s.data)), ['/tmp/a.png', '/tmp/b.png', '/tmp/c.png']);
    for (const s of imageSteps) assert.strictEqual(s.holdMs, IMAGE_PASTE_HOLD_MS);

    // Text steps use the text hold.
    const textSteps = plan.steps.filter(s => s.type === 'paste' && !imagePaths.has(unwrap(s.data)));
    for (const s of textSteps) assert.strictEqual(s.holdMs, TEXT_PASTE_HOLD_MS);

    // Enter appended last with zero hold.
    const last = plan.steps[plan.steps.length - 1];
    assert.strictEqual(last.type, 'enter');
    assert.strictEqual(last.data, '\r');
    assert.strictEqual(last.holdMs, 0);
  });

  it('label at the very start of the text', () => {
    const plan = buildTerminalQueuePlan({
      text: '[Image #1] look at this',
      images: [{ label: '[Image #1]', path: '/tmp/a.png' }],
    });
    assert.strictEqual(plan.substituted, true);
    assert.strictEqual(plan.steps.length, 2);
    assert.strictEqual(unwrap(plan.steps[0].data), '/tmp/a.png');
    assert.strictEqual(unwrap(plan.steps[1].data), ' look at this');
  });

  it('label at the very end of the text', () => {
    const plan = buildTerminalQueuePlan({
      text: 'look at this [Image #1]',
      images: [{ label: '[Image #1]', path: '/tmp/a.png' }],
    });
    assert.strictEqual(plan.steps.length, 2);
    assert.strictEqual(unwrap(plan.steps[0].data), 'look at this ');
    assert.strictEqual(unwrap(plan.steps[1].data), '/tmp/a.png');
  });

  it('two adjacent labels with no text between them (still no text lost around them)', () => {
    const plan = buildTerminalQueuePlan({
      text: 'before [Image #1][Image #2] after',
      images: [
        { label: '[Image #1]', path: '/tmp/a.png' },
        { label: '[Image #2]', path: '/tmp/b.png' },
      ],
    });
    const types = plan.steps.map(s => s.type);
    assert.deepStrictEqual(types, ['paste', 'paste', 'paste', 'paste']);
    // No empty step is emitted for the zero-length gap directly between the
    // two adjacent labels, but the leading and trailing text are preserved.
    assert.deepStrictEqual(plan.steps.map(s => unwrap(s.data)), ['before ', '/tmp/a.png', '/tmp/b.png', ' after']);
  });

  it('two adjacent labels followed by trailing text', () => {
    const plan = buildTerminalQueuePlan({
      text: '[Image #1][Image #2] after',
      images: [
        { label: '[Image #1]', path: '/tmp/a.png' },
        { label: '[Image #2]', path: '/tmp/b.png' },
      ],
    });
    assert.deepStrictEqual(plan.steps.map(s => unwrap(s.data)), ['/tmp/a.png', '/tmp/b.png', ' after']);
  });

  it('the same label appearing twice pastes the image at every occurrence', () => {
    const plan = buildTerminalQueuePlan({
      text: 'first [Image #1] and again [Image #1] done',
      images: [{ label: '[Image #1]', path: '/tmp/a.png' }],
    });
    const imageSteps = plan.steps.filter(s => unwrap(s.data) === '/tmp/a.png');
    assert.strictEqual(imageSteps.length, 2);
    assert.deepStrictEqual(plan.steps.map(s => unwrap(s.data)), ['first ', '/tmp/a.png', ' and again ', '/tmp/a.png', ' done']);
  });

  it('image without a usable path leaves the label as literal text (no image paste)', () => {
    const plan = buildTerminalQueuePlan({
      text: 'see [Image #1] here',
      images: [{ label: '[Image #1]', path: '' }],
    });
    assert.strictEqual(plan.substituted, false);
    assert.strictEqual(plan.steps.length, 1);
    assert.strictEqual(unwrap(plan.steps[0].data), 'see [Image #1] here');
  });

  it('a relative (non-absolute) path is also treated as unusable', () => {
    const plan = buildTerminalQueuePlan({
      text: 'see [Image #1] here',
      images: [{ label: '[Image #1]', path: 'relative/path.png' }],
    });
    assert.strictEqual(plan.substituted, false);
    assert.strictEqual(plan.steps.length, 1);
    assert.strictEqual(unwrap(plan.steps[0].data), 'see [Image #1] here');
  });

  it('text with no images produces a single text paste', () => {
    const plan = buildTerminalQueuePlan({ text: 'just some plain text', images: [] });
    assert.strictEqual(plan.substituted, false);
    assert.strictEqual(plan.steps.length, 1);
    assert.strictEqual(plan.steps[0].type, 'paste');
    assert.strictEqual(unwrap(plan.steps[0].data), 'just some plain text');
    assert.strictEqual(plan.steps[0].holdMs, TEXT_PASTE_HOLD_MS);
  });

  it('empty text produces no steps', () => {
    const plan = buildTerminalQueuePlan({ text: '', images: [] });
    assert.strictEqual(plan.steps.length, 0);
    assert.strictEqual(plan.substituted, false);
  });

  it('empty text with includeEnter still appends the enter step', () => {
    const plan = buildTerminalQueuePlan({ text: '', images: [], includeEnter: true });
    assert.deepStrictEqual(plan.steps, [{ type: 'enter', data: '\r', holdMs: 0 }]);
  });

  it('strips ESC characters from text inside the paste wrapper', () => {
    const plan = buildTerminalQueuePlan({ text: 'before\x1bafter', images: [] });
    assert.strictEqual(plan.steps.length, 1);
    assert.strictEqual(unwrap(plan.steps[0].data), 'beforeafter');
    assert.ok(!plan.steps[0].data.includes('\x1bafter'));
  });

  it('strips ESC characters from an image-adjacent text segment too', () => {
    const plan = buildTerminalQueuePlan({
      text: 'bad\x1btext [Image #1] tail',
      images: [{ label: '[Image #1]', path: '/tmp/a.png' }],
    });
    const textSteps = plan.steps.filter(s => unwrap(s.data) !== '/tmp/a.png');
    for (const s of textSteps) assert.ok(!s.data.includes('\x1b') || s.data === PASTE_START + unwrap(s.data) + PASTE_END && !unwrap(s.data).includes('\x1b'));
    assert.strictEqual(unwrap(plan.steps[0].data), 'badtext ');
  });

  it('quotes an image path containing a space in single quotes', () => {
    const plan = buildTerminalQueuePlan({
      text: 'see [Image #1] here',
      images: [{ label: '[Image #1]', path: '/tmp/my photo.png' }],
    });
    const imageStep = plan.steps.find(s => unwrap(s.data) !== 'see ' && unwrap(s.data) !== ' here');
    assert.strictEqual(unwrap(imageStep.data), "'/tmp/my photo.png'");
  });

  it('does not quote a path containing only safe characters', () => {
    const plan = buildTerminalQueuePlan({
      text: '[Image #1]',
      images: [{ label: '[Image #1]', path: '/tmp/a-b_c.d/e:f,g=h+i@1%2.png' }],
    });
    assert.strictEqual(unwrap(plan.steps[0].data), '/tmp/a-b_c.d/e:f,g=h+i@1%2.png');
  });

  it('escapes embedded single quotes in a quoted path', () => {
    const plan = buildTerminalQueuePlan({
      text: '[Image #1]',
      images: [{ label: '[Image #1]', path: "/tmp/it's a photo.png" }],
    });
    assert.strictEqual(unwrap(plan.steps[0].data), "'/tmp/it'\\''s a photo.png'");
  });

  it('supports file_path as an alternative to path', () => {
    const plan = buildTerminalQueuePlan({
      text: '[Image #1]',
      images: [{ label: '[Image #1]', file_path: '/tmp/alt.png' }],
    });
    assert.strictEqual(plan.substituted, true);
    assert.strictEqual(unwrap(plan.steps[0].data), '/tmp/alt.png');
  });

  it('defaults the label to [Image #N] (1-based) when none is provided', () => {
    const plan = buildTerminalQueuePlan({
      text: 'a [Image #1] b [Image #2] c',
      images: [{ path: '/tmp/a.png' }, { path: '/tmp/b.png' }],
    });
    assert.strictEqual(plan.steps.filter(s => s.type === 'paste').length, 5);
    assert.deepStrictEqual(plan.steps.map(s => unwrap(s.data)), ['a ', '/tmp/a.png', ' b ', '/tmp/b.png', ' c']);
  });
});

// The plan's
// path acceptance and quoting follow the SESSION's machine flavor. The flavor is an argument
// ("A local session's OS is the server's own platform, injected"); a caller that omits it keeps
// today's posix bytes exactly, so no shipping caller's output moves until it threads one through.
describe('buildTerminalQueuePlan flavor', () => {
  it("win32 accepts a Windows absolute path and double-quotes one containing a space", () => {
    const plan = buildTerminalQueuePlan({
      text: '[Image #1]',
      images: [{ label: '[Image #1]', path: 'C:\\a b\\c.png' }],
      flavor: 'win32',
    });
    assert.strictEqual(plan.substituted, true, 'a win32 absolute path must be plannable');
    assert.strictEqual(unwrap(plan.steps[0].data), '"C:\\a b\\c.png"',
      'a win32 path with a space comes out DOUBLE-quoted (a posix shell never sees it)');
  });

  it('win32 leaves a bare (space-free) Windows path unquoted', () => {
    const plan = buildTerminalQueuePlan({
      text: '[Image #1]',
      images: [{ label: '[Image #1]', path: 'C:\\shots\\a.png' }],
      flavor: 'win32',
    });
    assert.strictEqual(plan.substituted, true);
    assert.strictEqual(unwrap(plan.steps[0].data), 'C:\\shots\\a.png');
  });

  it('win32 refuses a posix path — not absolute in that flavor, so the label stays literal', () => {
    const plan = buildTerminalQueuePlan({
      text: '[Image #1] look',
      images: [{ label: '[Image #1]', path: '/tmp/a.png' }],
      flavor: 'win32',
    });
    assert.strictEqual(plan.substituted, false);
    assert.deepStrictEqual(plan.steps.map(s => unwrap(s.data)), ['[Image #1] look']);
  });

  it('posix (the default) refuses a Windows drive path — unchanged from before this change', () => {
    const plan = buildTerminalQueuePlan({
      text: '[Image #1] look',
      images: [{ label: '[Image #1]', path: 'C:\\a b\\c.png' }],
    });
    assert.strictEqual(plan.substituted, false);
    assert.deepStrictEqual(plan.steps.map(s => unwrap(s.data)), ['[Image #1] look']);
  });

  it('an omitted flavor is byte-identical to flavor:"posix" for a mixed plan', () => {
    const input = {
      text: 'see [Image #1] and [Image #2] done',
      images: [
        { label: '[Image #1]', path: '/tmp/a.png' },
        { label: '[Image #2]', path: "/tmp/it's b.png" },
      ],
      includeEnter: true,
    };
    assert.deepStrictEqual(
      buildTerminalQueuePlan(input).steps,
      buildTerminalQueuePlan({ ...input, flavor: 'posix' }).steps,
      'a POSIX session must be byte-identical to today',
    );
  });
});

// Before the Queue panel
// pastes an image path into a session owned by another host, the client copies the bytes to
// that host through POST /api/sessions/:id/images and pastes the OWNER's returned path.
describe('materializeImages', () => {
  const SIXTY_FOUR_HEX = '6ad0cb80' + 'a'.repeat(56); // 64 lowercase hex chars

  function imageBlob(type) { return { type: type || 'image/png', __blob: true }; }
  function getOk(blob) {
    return { ok: true, status: 200, blob: async () => blob, json: async () => ({}) };
  }
  function postOk(body) {
    return { ok: true, status: 201, json: async () => body, blob: async () => ({}) };
  }
  function postFail(status, body) {
    return { ok: false, status, json: async () => body, blob: async () => ({}) };
  }

  // A fetch stub that replays one handler per call and records every call in order.
  function fakeFetch(handlers) {
    const calls = [];
    const impl = async (url, options) => {
      calls.push({ url: String(url), options: options || {} });
      const handler = handlers[calls.length - 1];
      if (!handler) throw new Error('unexpected fetch call #' + calls.length + ': ' + url);
      return handler({ url: String(url), options: options || {} });
    };
    return { impl, calls };
  }

  it('copies two images as GET,POST,GET,POST in order and returns the owner paths', async () => {
    const images = [
      { label: '[Image #1]', path: '/hub/images/a.png', file_path: '/hub/images/a.png' },
      { label: '[Image #2]', path: '/hub/images/b.jpg', file_path: '/hub/images/b.jpg' },
    ];
    const snapshot = JSON.parse(JSON.stringify(images));
    const { impl, calls } = fakeFetch([
      () => getOk(imageBlob('image/png')),
      () => postOk({ ok: true, filename: 'aaaa.png', path: '/box/.memda/data/images/aaaa.png', sha256: 's1', bytes: 3, mimeType: 'image/png' }),
      () => getOk(imageBlob('image/jpeg')),
      () => postOk({ ok: true, filename: 'bbbb.jpg', path: '/box/.memda/data/images/bbbb.jpg', sha256: 's2', bytes: 4, mimeType: 'image/jpeg' }),
    ]);

    const result = await materializeImages({ sessionId: 'sess-1', images, token: 'tok', fetchImpl: impl });

    assert.strictEqual(result.ok, true);
    assert.strictEqual(calls.length, 4);
    assert.deepStrictEqual(calls.map(c => c.options.method || 'GET'), ['GET', 'POST', 'GET', 'POST']);
    assert.strictEqual(calls[0].url, '/api/images/file/a.png?token=tok');
    assert.strictEqual(
      calls[1].url,
      '/api/sessions/sess-1/images?filename=a.png&token=tok',
    );
    assert.strictEqual(calls[1].options.headers['Content-Type'], 'image/png');
    assert.strictEqual(calls[1].options.headers['X-CTM-Upload-Request-Id'], 'materialize:sess-1:a.png');
    assert.strictEqual(calls[3].options.headers['Content-Type'], 'image/jpeg');
    assert.strictEqual(calls[3].options.headers['X-CTM-Upload-Request-Id'], 'materialize:sess-1:b.jpg');

    assert.strictEqual(result.images.length, 2);
    assert.strictEqual(result.images[0].path, '/box/.memda/data/images/aaaa.png');
    assert.strictEqual(result.images[0].file_path, '/box/.memda/data/images/aaaa.png');
    assert.strictEqual(result.images[0].filename, 'aaaa.png');
    assert.strictEqual(result.images[1].path, '/box/.memda/data/images/bbbb.jpg');
    assert.strictEqual(result.images[1].file_path, '/box/.memda/data/images/bbbb.jpg');
    assert.strictEqual(result.images[1].filename, 'bbbb.jpg');

    // The caller's image objects are never mutated (the hub copy stays the item's record).
    assert.deepStrictEqual(images, snapshot);
  });

  it('a failing POST returns ok:false and no partial images', async () => {
    const images = [
      { label: '[Image #1]', path: '/hub/images/a.png' },
      { label: '[Image #2]', path: '/hub/images/b.png' },
    ];
    const { impl, calls } = fakeFetch([
      () => getOk(imageBlob()),
      () => postOk({ ok: true, filename: 'a.png', path: '/box/images/a.png' }),
      () => getOk(imageBlob()),
      () => postFail(500, { ok: false, code: 'boom', error: 'internal' }),
    ]);

    const result = await materializeImages({ sessionId: 'sess-1', images, token: 'tok', fetchImpl: impl });

    assert.strictEqual(result.ok, false);
    assert.strictEqual(result.images, undefined);
    assert.strictEqual(result.code, 'boom');
    assert.strictEqual(result.label, '[Image #2]');
    assert.strictEqual(result.retryable, false);
    assert.strictEqual(calls.length, 4);
  });

  it('sends the stem as sha256 only when it is 64 lowercase hex', async () => {
    const images = [
      { label: '[Image #1]', path: '/hub/images/' + SIXTY_FOUR_HEX + '.png' },
      { label: '[Image #2]', path: '/hub/images/photo.png' },
    ];
    const { impl, calls } = fakeFetch([
      () => getOk(imageBlob()),
      () => postOk({ ok: true, filename: SIXTY_FOUR_HEX + '.png', path: '/box/images/' + SIXTY_FOUR_HEX + '.png' }),
      () => getOk(imageBlob()),
      () => postOk({ ok: true, filename: 'photo.png', path: '/box/images/photo.png' }),
    ]);

    const result = await materializeImages({ sessionId: 'sess-1', images, token: 'tok', fetchImpl: impl });

    assert.strictEqual(result.ok, true);
    assert.ok(calls[1].url.includes('&sha256=' + SIXTY_FOUR_HEX), 'expected sha256 param for a 64-hex stem: ' + calls[1].url);
    assert.ok(!calls[3].url.includes('sha256='), 'expected no sha256 param for a non-hex stem: ' + calls[3].url);
    assert.ok(calls[3].url.endsWith('&token=tok'));
  });

  it('a 503 maps to retryable:true with the code from the body', async () => {
    const { impl } = fakeFetch([
      () => getOk(imageBlob()),
      () => postFail(503, { ok: false, code: 'machine_restarting', error: 'The machine is restarting' }),
    ]);

    const result = await materializeImages({
      sessionId: 'sess-1',
      images: [{ label: '[Image #1]', path: '/hub/images/a.png' }],
      token: 'tok',
      fetchImpl: impl,
    });

    assert.strictEqual(result.ok, false);
    assert.strictEqual(result.code, 'machine_restarting');
    assert.strictEqual(result.retryable, true);
    assert.strictEqual(result.label, '[Image #1]');
  });

  it('rejects a non-absolute owner path (bad response)', async () => {
    const { impl } = fakeFetch([
      () => getOk(imageBlob()),
      () => postOk({ ok: true, filename: 'a.png', path: 'relative/images/a.png' }),
    ]);

    const result = await materializeImages({
      sessionId: 'sess-1',
      images: [{ label: '[Image #1]', path: '/hub/images/a.png' }],
      token: 'tok',
      fetchImpl: impl,
    });

    assert.strictEqual(result.ok, false);
    assert.strictEqual(result.code, 'image_copy_bad_response');
    assert.strictEqual(result.retryable, false);
  });

  it('accepts a Windows-absolute owner path', async () => {
    const { impl } = fakeFetch([
      () => getOk(imageBlob()),
      () => postOk({ ok: true, filename: 'a.png', path: 'C:\\Users\\x\\images\\a.png' }),
    ]);

    const result = await materializeImages({
      sessionId: 'sess-1',
      images: [{ label: '[Image #1]', path: '/hub/images/a.png' }],
      token: 'tok',
      fetchImpl: impl,
    });

    assert.strictEqual(result.ok, true);
    assert.strictEqual(result.images[0].path, 'C:\\Users\\x\\images\\a.png');
  });

  it('maps a GET failure to image_source_unavailable (not retryable)', async () => {
    const { impl } = fakeFetch([
      () => ({ ok: false, status: 404, json: async () => ({}), blob: async () => ({}) }),
    ]);

    const result = await materializeImages({
      sessionId: 'sess-1',
      images: [{ label: '[Image #1]', path: '/hub/images/gone.png' }],
      token: 'tok',
      fetchImpl: impl,
    });

    assert.strictEqual(result.ok, false);
    assert.strictEqual(result.code, 'image_source_unavailable');
    assert.strictEqual(result.retryable, false);
  });

  it('maps a thrown fetch rejection to image_copy_failed, retryable', async () => {
    const impl = async () => { throw new Error('network down'); };

    const result = await materializeImages({
      sessionId: 'sess-1',
      images: [{ label: '[Image #1]', path: '/hub/images/a.png' }],
      token: 'tok',
      fetchImpl: impl,
    });

    assert.strictEqual(result.ok, false);
    assert.strictEqual(result.code, 'image_copy_failed');
    assert.strictEqual(result.retryable, true);
    assert.strictEqual(result.label, '[Image #1]');
  });

  it('copies images sharing a basename only once and reuses the result', async () => {
    const images = [
      { label: '[Image #1]', path: '/hub/images/same.png' },
      { label: '[Image #2]', file_path: '/hub/other/same.png' },
    ];
    const { impl, calls } = fakeFetch([
      () => getOk(imageBlob()),
      () => postOk({ ok: true, filename: 'same.png', path: '/box/images/same.png' }),
    ]);

    const result = await materializeImages({ sessionId: 'sess-1', images, token: 'tok', fetchImpl: impl });

    assert.strictEqual(result.ok, true);
    assert.strictEqual(calls.length, 2); // one GET + one POST, not four calls
    assert.strictEqual(result.images.length, 2);
    assert.strictEqual(result.images[0].path, '/box/images/same.png');
    assert.strictEqual(result.images[1].path, '/box/images/same.png');
    // Labels are preserved from the caller's items.
    assert.strictEqual(result.images[0].label, '[Image #1]');
    assert.strictEqual(result.images[1].label, '[Image #2]');
  });

  it('an "Add to queue" prompt-library item (path + file_path + url) works', async () => {
    const ownerPath = '/box/.memda/data/images/' + SIXTY_FOUR_HEX + '.png';
    const item = {
      id: 'prompt-img-1',
      filename: SIXTY_FOUR_HEX + '.png',
      path: '/Users/example-x/.memda/data/images/' + SIXTY_FOUR_HEX + '.png',
      url: '/api/images/file/' + SIXTY_FOUR_HEX + '.png',
    };
    const { impl, calls } = fakeFetch([
      () => getOk(imageBlob()),
      () => postOk({ ok: true, filename: SIXTY_FOUR_HEX + '.png', path: ownerPath }),
    ]);

    const result = await materializeImages({ sessionId: 'sess-1', images: [item], token: 'tok', fetchImpl: impl });

    assert.strictEqual(result.ok, true);
    assert.strictEqual(calls[0].url, '/api/images/file/' + SIXTY_FOUR_HEX + '.png?token=tok');
    assert.strictEqual(result.images[0].path, ownerPath);
    assert.strictEqual(result.images[0].id, 'prompt-img-1');
    assert.strictEqual(result.images[0].url, item.url);
  });

  // The optional
  // AbortSignal and budget. Either aborts the in-flight fetch and returns a retryable verdict, nothing pasted.
  function hangingFetch() {
    const calls = [];
    const impl = (url, options) => {
      calls.push({ url: String(url), options: options || {} });
      return new Promise((resolve, reject) => {
        const signal = options && options.signal;
        if (signal) signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
      });
    };
    return { impl, calls };
  }

  it('the caller signal aborts the copy with a retryable image_copy_canceled', async () => {
    const { impl, calls } = hangingFetch();
    const controller = new AbortController();
    const pending = materializeImages({ sessionId: 'sess-1', images: [{ label: '[Image #1]', path: '/hub/images/a.png' }], token: 'tok', fetchImpl: impl, signal: controller.signal });
    controller.abort();
    const result = await pending;
    assert.strictEqual(result.ok, false);
    assert.strictEqual(result.code, 'image_copy_canceled');
    assert.strictEqual(result.retryable, true);
    assert.ok(calls[0].options.signal, 'the signal reaches the fetch');
  });

  it('the budget aborts a copy that never answers with image_copy_timeout', async () => {
    const { impl } = hangingFetch();
    const result = await materializeImages({ sessionId: 'sess-1', images: [{ label: '[Image #1]', path: '/hub/images/a.png' }], token: 'tok', fetchImpl: impl, budgetMs: 20 });
    assert.strictEqual(result.code, 'image_copy_timeout');
    assert.strictEqual(result.retryable, true);
  });

  it('no signal and no budget keeps the old fetch call shape', async () => {
    const { impl, calls } = fakeFetch([() => getOk(imageBlob()), () => postOk({ ok: true, filename: 'a.png', path: '/box/a.png' })]);
    await materializeImages({ sessionId: 'sess-1', images: [{ label: '[Image #1]', path: '/hub/images/a.png' }], token: 'tok', fetchImpl: impl });
    assert.deepStrictEqual(calls[0].options, {});
    assert.strictEqual('signal' in calls[1].options, false);
  });

  it('sendQueueFromPanel materializes images before building the paste plan', () => {
    const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
    const start = html.indexOf('async function sendQueueFromPanel(');
    assert.ok(start > -1, 'sendQueueFromPanel not found in public/index.html');
    const rest = html.slice(start);
    const end = rest.indexOf('\n}\n');
    const body = end > -1 ? rest.slice(0, end) : rest;

    const planIdx = body.indexOf('buildTerminalQueuePlan(');
    assert.ok(planIdx > -1, 'expected a buildTerminalQueuePlan( call inside sendQueueFromPanel');

    const guardIdx = body.indexOf('_ctmSessionOwnedElsewhere');
    const materializeIdx = body.indexOf('materializeImages(');
    assert.ok(
      guardIdx > -1 && guardIdx < planIdx && materializeIdx > -1 && materializeIdx < planIdx,
      'Queue-panel paste must materialize images for a session on another host',
    );
  });
});

// A copy failure pastes nothing, so it is certified no-effect. Without an
// explicit recoveryAction, itemRecoveryPolicy reads the unknown action as 'review' and the next
// Send of that item is blocked behind the "Delivery unconfirmed — review this item" gate.
describe('image copy failure recovery policy', () => {
  function sendQueueFromPanelBody() {
    const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
    const start = html.indexOf('async function sendQueueFromPanel(');
    assert.ok(start > -1, 'sendQueueFromPanel not found in public/index.html');
    const rest = html.slice(start);
    const end = rest.indexOf('\n}\n');
    return end > -1 ? rest.slice(0, end) : rest;
  }

  it('records recoveryAction retry on the copy-failure lastAttempt (source shape)', () => {
    const body = sendQueueFromPanelBody();
    const materializeIdx = body.indexOf('materializeImages(');
    const planIdx = body.indexOf('buildTerminalQueuePlan(');
    assert.ok(materializeIdx > -1 && planIdx > materializeIdx, 'expected the materialize call to precede the paste plan');
    const failureBranch = body.slice(materializeIdx, planIdx);
    assert.ok(
      /recoveryAction:\s*'retry'/.test(failureBranch),
      "a copy failure is certified no-effect and must record recoveryAction: 'retry'",
    );
  });

  it('itemRecoveryPolicy dispatches that lastAttempt as retry (never the review gate)', () => {
    assert.strictEqual(
      itemRecoveryPolicy({ lastAttempt: { outcome: 'image_copy_failed', retryable: false, recoveryAction: 'retry' } }),
      'retry',
    );
    // Control: today's shape (no recoveryAction, retryable false) is what blocks the next Send.
    assert.strictEqual(
      itemRecoveryPolicy({ lastAttempt: { outcome: 'image_copy_failed', retryable: false } }),
      'review',
    );
  });
});
