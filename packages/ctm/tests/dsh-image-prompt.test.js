'use strict';

// Image prompts in the dsh (DeepSeek Harness) ACP lane.
//
// A dsh (DeepSeek Harness) prompt can carry images ONLY when the live child advertised
// `agentCapabilities.promptCapabilities.image` — the capability lib/acp/dsh-session-runtime.js reads
// off `initialize` and exposes as `get(ctmSessionId).imageInput`. This suite drives the REAL lane
// (lib/acp/dsh-prompt-lane.js), the REAL transcript writer (lib/acp/dsh-transcript.js) and the REAL
// manifest join (lib/session-image-refs.js) with a fake ACP client, a fake runtime and an injected
// byte reader — no child process is spawned, no file is written into the tree, and nothing here
// re-types a wire shape that a golden already owns.
//
// What each case proves:
//   imageInput:true  + one attachment → EXACTLY ONE `session/prompt` whose `blocks` are
//           [{type:'text'}, {type:'image', mimeType, data}] with the base64 of the stored bytes, and a
//           durable user row that carries the image the way a Claude row does (so Conv's parsers and
//           the manifest join work on it unchanged).
//   imageInput:false/absent + an attachment → `dsh_image_unsupported`, ZERO `session/prompt`
//           lines and NO user row: the refusal happens before anything is written to the wire or the
//           transcript. An attachment whose bytes cannot be read is refused the same way, with its own
//           code (`dsh_image_unreadable`).
//   A text-only prompt is passed to the client EXACTLY as before (`{sessionId, text}` — no
//           `blocks` key), so the bytes on the wire for every existing dsh prompt are unchanged.

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fsp = require('node:fs').promises;
const os = require('node:os');
const path = require('node:path');

const {
  createDshPromptLane,
  IMAGE_UNSUPPORTED_CODE,
  IMAGE_UNSUPPORTED_MESSAGE,
  IMAGE_UNREADABLE_CODE,
} = require('../lib/acp/dsh-prompt-lane');
const { createDshTranscriptWriter } = require('../lib/acp/dsh-transcript');
const { buildSessionImageRefs, attachSessionImageRefs } = require('../lib/session-image-refs');

const ACP_SESSION_ID = '5e556ee9-5e55-445a-8574-6e5dcc4c688d';
const IMAGE_PATH_PNG = '/tmp/memda-test-data/images/198b3d4e.png';
// The base64 the store holds for the prompt's one image — what the ACP block must carry verbatim.
const IMAGE_BASE64 = Buffer.from('stored-image-bytes').toString('base64');
const IMAGE_ATTACHMENT = Object.freeze({
  kind: 'image',
  id: 41,
  label: '[Image #1]',
  filename: '198b3d4e.png',
  path: IMAGE_PATH_PNG,
  url: '/api/images/file/198b3d4e.png',
  mimeType: 'image/png',
});

// --- rig ---------------------------------------------------------------------

// A real dsh transcript writer over a fake promises-shaped `fs`: the row a prompt produces is the
// actual serialized JSONL line, not a stand-in for it, and the suite asserts on it directly.
function fakeTranscriptWriter() {
  const lines = [];
  const writer = createDshTranscriptWriter({
    dataDir: path.join(os.tmpdir(), 'memda-dsh-image-prompt-suite'),
    acpSessionId: ACP_SESSION_ID,
    fs: {
      mkdir: async () => {},
      appendFile: async (_file, line) => { lines.push(line); },
    },
    now: () => '2026-10-30T00:00:00.000Z',
    uuid: (() => { let n = 0; return () => `row-${++n}`; })(),
  });
  return { writer, lines, row: (index) => JSON.parse(lines[index]) };
}

function harness({ imageInput, readImageData } = {}) {
  const events = [];
  const statuses = [];
  const promptCalls = [];
  const logs = [];
  const transcript = fakeTranscriptWriter();
  const client = {
    prompt(args) { promptCalls.push(args); events.push('prompt'); return Promise.resolve({ stopReason: 'end_turn' }); },
    cancel() { return 0; },
  };
  const session = {
    id: 's-dsh', type: 'dsh', transport: 'acp', _dshTranscript: transcript.writer,
  };
  const runtime = { acpSessionId: ACP_SESSION_ID, client, configOptions: null };
  if (imageInput !== undefined) runtime.imageInput = imageInput;
  const lane = createDshPromptLane({
    getSession: (id) => (id === session.id ? session : null),
    getRuntime: (id) => (id === session.id ? runtime : null),
    storeStatus: (sessionId, messageId, status, details) => {
      statuses.push({ sessionId, messageId, status, details });
      events.push(`status:${status}`);
    },
    readImageData,
    now: () => 1000,
    log: (entry) => logs.push(entry),
  });
  return {
    lane, session, runtime, client, transcript, events, statuses, promptCalls, logs,
    deliver: (submission) => lane.wrapDeliver(() => { throw new Error('non-ACP deliver path reached'); })(submission),
  };
}

function deliverPrompt(h, extra = {}) {
  return h.deliver({ sessionId: h.session.id, text: 'what is in this shot?', submissionId: 'sub-11', source: 'web', ...extra });
}

// The one byte source the lane is given in the fakes-only cases: the store's bytes for the path the
// attachment names, base64-encoded exactly as the ACP block needs them.
function storeReader(ref) {
  return ref && ref.path === IMAGE_PATH_PNG ? { mimeType: 'image/png', data: IMAGE_BASE64 } : null;
}

// --- ------------------------------------------------------------------

describe('an image-capable dsh session', () => {
  test('sends ONE session/prompt whose blocks are [text, image] with the stored base64', async () => {
    const h = harness({ imageInput: true, readImageData: storeReader });
    const result = await deliverPrompt(h, { attachments: [IMAGE_ATTACHMENT] });

    assert.equal(result.ok, true);
    assert.equal(h.promptCalls.length, 1, 'exactly one session/prompt');
    assert.deepEqual(h.promptCalls[0], {
      sessionId: ACP_SESSION_ID,
      text: 'what is in this shot?',
      blocks: [
        { type: 'text', text: 'what is in this shot?' },
        { type: 'image', mimeType: 'image/png', data: IMAGE_BASE64 },
      ],
    });
    // The bytes are the store's own: base64 of what CTM serves at /api/images/file/<name>.
    assert.equal(Buffer.from(h.promptCalls[0].blocks[1].data, 'base64').toString('utf8'), 'stored-image-bytes');
    // Order still holds with an image: the durable row lands BEFORE the wire write.
    assert.ok(h.events.indexOf('status:received') < h.events.indexOf('prompt'));
    assert.equal(h.statuses.filter((s) => s.status === 'durable_user_message_seen').length, 1);
    await h.transcript.writer.whenIdle();
  });

  test('the durable user row carries the image the way a Claude row does', async () => {
    const h = harness({ imageInput: true, readImageData: storeReader });
    await deliverPrompt(h, { attachments: [IMAGE_ATTACHMENT] });
    await h.transcript.writer.whenIdle();

    const row = h.transcript.row(0);
    assert.equal(row.type, 'user');
    assert.equal(row.provider, 'dsh');
    assert.equal(row.clientMessageId, 'sub-11');
    assert.deepEqual(row.message.content, [
      { type: 'text', text: 'what is in this shot?' },
      { type: 'image', source: { type: 'base64', media_type: 'image/png', data: IMAGE_BASE64 } },
    ]);
  });

  test('that row is what Conv/Review already understand: the manifest joins and yields image_refs', async () => {
    const h = harness({ imageInput: true, readImageData: storeReader });
    await deliverPrompt(h, { attachments: [IMAGE_ATTACHMENT] });
    await h.transcript.writer.whenIdle();
    const row = h.transcript.row(0);

    // The row as lib/jsonl-conversation-parser.js reads it: the text block plus the image block,
    // which `_jsonlContentText` renders as the compact `[Image #1]` token the join keys on. The
    // label rides the submitted text exactly as the desktop composer's canonical prompt carries it.
    const manifests = buildSessionImageRefs([{
      submitted_at: '20261030T000000000Z',
      links: [{ label: '[Image #1]', filename: '198b3d4e.png', mime_type: 'image/png' }],
    }]);
    const messages = [{
      role: 'user',
      timestamp: row.timestamp,
      text: '[Image #1] what is in this shot?',
    }];
    const joined = attachSessionImageRefs(messages, manifests);
    assert.deepEqual(joined[0].image_refs, [{
      kind: 'image',
      label: '[Image #1]',
      filename: '198b3d4e.png',
      url: '/api/images/file/198b3d4e.png',
      mediaType: 'image/png',
    }]);
  });

  test('two images become two blocks, in order', async () => {
    const second = {
      ...IMAGE_ATTACHMENT, id: 42, label: '[Image #2]', filename: 'b7c1.png',
      path: '/tmp/memda-test-data/images/b7c1.png', url: '/api/images/file/b7c1.png',
    };
    const seen = [];
    const h = harness({
      imageInput: true,
      readImageData: (ref) => {
        seen.push(ref.path);
        return { mimeType: ref.mimeType, data: Buffer.from(`bytes:${ref.filename}`).toString('base64') };
      },
    });
    await deliverPrompt(h, { attachments: [IMAGE_ATTACHMENT, second] });

    assert.deepEqual(seen, [IMAGE_PATH_PNG, second.path]);
    assert.equal(h.promptCalls.length, 1);
    assert.deepEqual(h.promptCalls[0].blocks, [
      { type: 'text', text: 'what is in this shot?' },
      { type: 'image', mimeType: 'image/png', data: Buffer.from('bytes:198b3d4e.png').toString('base64') },
      { type: 'image', mimeType: 'image/png', data: Buffer.from('bytes:b7c1.png').toString('base64') },
    ]);
    await h.transcript.writer.whenIdle();
    assert.equal(h.transcript.row(0).message.content.length, 3);
  });

  test('a non-image attachment is not an image block', async () => {
    const h = harness({ imageInput: true, readImageData: storeReader });
    await deliverPrompt(h, {
      attachments: [{ kind: 'file', filename: 'notes.txt', path: '/tmp/memda-test-data/notes.txt', mimeType: 'text/plain' }],
    });
    assert.deepEqual(h.promptCalls, [{ sessionId: ACP_SESSION_ID, text: 'what is in this shot?' }]);
    await h.transcript.writer.whenIdle();
  });
});

// --- ------------------------------------------------------------------

describe('a session without the live image capability', () => {
  for (const imageInput of [false, undefined]) {
    test(`imageInput=${String(imageInput)} refuses with ${IMAGE_UNSUPPORTED_CODE} and writes nothing`, async () => {
      let reads = 0;
      const h = harness({ imageInput, readImageData: (ref) => { reads += 1; return storeReader(ref); } });
      const result = await deliverPrompt(h, { attachments: [IMAGE_ATTACHMENT] });

      assert.deepEqual(result, {
        ok: false,
        status: 'failed',
        code: IMAGE_UNSUPPORTED_CODE,
        error: IMAGE_UNSUPPORTED_CODE,
        retryable: false,
        message: IMAGE_UNSUPPORTED_MESSAGE,
      });
      assert.equal(h.promptCalls.length, 0, 'no session/prompt line is written');
      assert.equal(reads, 0, 'the store is not even read: the capability door is first');
      assert.equal(h.statuses.length, 0, 'no submission status is stored');
      assert.equal(h.lane.turnState('s-dsh'), null, 'no turn is opened');
      await h.transcript.writer.whenIdle();
      assert.deepEqual(h.transcript.lines, [], 'no user row is appended');
    });
  }

  test('a text-only prompt still goes through on the same session', async () => {
    const h = harness({ imageInput: false, readImageData: storeReader });
    const result = await deliverPrompt(h);
    assert.equal(result.ok, true);
    assert.deepEqual(h.promptCalls, [{ sessionId: ACP_SESSION_ID, text: 'what is in this shot?' }]);
    await h.transcript.writer.whenIdle();
    assert.equal(h.transcript.row(0).message.content.length, 1);
  });

  test('an unreadable image is refused with its own code, before the wire', async () => {
    const h = harness({ imageInput: true, readImageData: () => null });
    const result = await deliverPrompt(h, { attachments: [IMAGE_ATTACHMENT] });
    assert.equal(result.ok, false);
    assert.equal(result.code, IMAGE_UNREADABLE_CODE);
    assert.equal(result.retryable, false);
    assert.equal(h.promptCalls.length, 0);
    assert.equal(h.statuses.length, 0);
    await h.transcript.writer.whenIdle();
    assert.deepEqual(h.transcript.lines, []);
  });
});

// --- ------------------------------------------------------------------

describe('a text-only prompt is unchanged on the wire', () => {
  test('the prompt call has exactly the two keys it always had (no `blocks`)', async () => {
    const h = harness({ imageInput: true, readImageData: storeReader });
    await deliverPrompt(h, { attachments: [] });
    assert.equal(h.promptCalls.length, 1);
    assert.deepEqual(Object.keys(h.promptCalls[0]).sort(), ['sessionId', 'text']);
    assert.equal(JSON.stringify(h.promptCalls[0]),
      JSON.stringify({ sessionId: ACP_SESSION_ID, text: 'what is in this shot?' }));
    await h.transcript.writer.whenIdle();
    assert.deepEqual(h.transcript.row(0).message.content, [{ type: 'text', text: 'what is in this shot?' }]);
  });
});

// --- the production byte source ----------------------------------------------

describe('the default byte source is CTM\'s upload store', () => {
  test('base64 of <dataDir>/images/<basename>, and nothing outside it', async () => {
    const dataDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'ctm-dsh-image-'));
    const previous = process.env.CTM_DATA_DIR;
    process.env.CTM_DATA_DIR = dataDir;
    try {
      await fsp.mkdir(path.join(dataDir, 'images'), { recursive: true });
      await fsp.writeFile(path.join(dataDir, 'images', '198b3d4e.png'), Buffer.from('stored-image-bytes'));

      // No injected reader: the lane's own default (`defaultReadImageData`) is what resolves the bytes.
      const h = harness({ imageInput: true });
      const result = await deliverPrompt(h, {
        attachments: [{ ...IMAGE_ATTACHMENT, path: path.join(dataDir, 'images', '198b3d4e.png') }],
      });
      assert.equal(result.ok, true);
      assert.deepEqual(h.promptCalls[0].blocks[1], { type: 'image', mimeType: 'image/png', data: IMAGE_BASE64 });

      // A reference that escapes the store (a bare name that is not there) refuses rather than reading
      // an arbitrary path.
      const miss = harness({ imageInput: true });
      const refused = await deliverPrompt(miss, { attachments: [{ ...IMAGE_ATTACHMENT, filename: 'nope.png', path: '', url: '' }] });
      assert.equal(refused.ok, false);
      assert.equal(refused.code, IMAGE_UNREADABLE_CODE);
      assert.equal(miss.promptCalls.length, 0);
      await h.transcript.writer.whenIdle();
      await miss.transcript.writer.whenIdle();
    } finally {
      if (previous === undefined) delete process.env.CTM_DATA_DIR;
      else process.env.CTM_DATA_DIR = previous;
      await fsp.rm(dataDir, { recursive: true, force: true });
    }
  });
});
