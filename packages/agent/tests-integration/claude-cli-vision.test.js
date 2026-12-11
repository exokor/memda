'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');

const { _serializeMessages } = require('../llm/claude-cli');

const TINY_PNG_B64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=';

function cleanup(tempDirs) {
  for (const dir of tempDirs || []) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  }
}

test('claude-cli _serializeMessages: text-only messages produce no temp dirs', () => {
  const { prompt, tempDirs } = _serializeMessages(
    [{ role: 'user', content: 'hello' }],
    'be helpful',
  );
  try {
    assert.match(prompt, /\[system\]\nbe helpful/);
    assert.match(prompt, /\[user\]\nhello/);
    assert.deepStrictEqual(tempDirs, []);
  } finally {
    cleanup(tempDirs);
  }
});

test('claude-cli _serializeMessages: multimodal user message extracts text + writes images', () => {
  const { prompt, tempDirs } = _serializeMessages(
    [{
      role: 'user',
      content: [
        { type: 'text', text: 'please review these:' },
        { type: 'image', source: { type: 'base64', media_type: 'image/png', data: TINY_PNG_B64 } },
        { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: TINY_PNG_B64 } },
      ],
    }],
  );
  try {
    assert.match(prompt, /please review these:/);
    assert.match(prompt, /IMAGES ATTACHED/);
    assert.match(prompt, /Read tool/);
    assert.strictEqual(tempDirs.length, 1, 'one shared temp dir per call');
    const files = fs.readdirSync(tempDirs[0]).sort();
    assert.strictEqual(files.length, 2);
    assert.ok(files.some((f) => f.endsWith('.png')), 'has .png');
    assert.ok(files.some((f) => f.endsWith('.jpg')), 'has .jpg');
    for (const f of files) {
      assert.match(prompt, new RegExp(path.join(tempDirs[0], f).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
    }
  } finally {
    cleanup(tempDirs);
  }
});

test('claude-cli _serializeMessages: image source.type=path passes through without copying', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-cli-vision-'));
  const filePath = path.join(tmp, 'real.png');
  fs.writeFileSync(filePath, Buffer.from(TINY_PNG_B64, 'base64'));
  try {
    const { prompt, tempDirs } = _serializeMessages(
      [{
        role: 'user',
        content: [
          { type: 'text', text: 'see attached' },
          { type: 'image', source: { type: 'path', path: filePath } },
        ],
      }],
    );
    try {
      assert.match(prompt, new RegExp(filePath.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
      assert.strictEqual(tempDirs.length, 0, 'no temp dir when path is provided');
    } finally {
      cleanup(tempDirs);
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('claude-cli _serializeMessages: ignores image blocks with missing source data', () => {
  const { prompt, tempDirs } = _serializeMessages(
    [{
      role: 'user',
      content: [
        { type: 'text', text: 'no image here' },
        { type: 'image', source: { type: 'base64', media_type: 'image/png' } },
        { type: 'image', source: { type: 'path', path: '/definitely/not/a/real/file.png' } },
      ],
    }],
  );
  try {
    assert.match(prompt, /no image here/);
    assert.doesNotMatch(prompt, /IMAGES ATTACHED/);
    assert.strictEqual(tempDirs.length, 0);
  } finally {
    cleanup(tempDirs);
  }
});

test('claude-cli _serializeMessages: skips empty messages with no text and no images', () => {
  const { prompt, tempDirs } = _serializeMessages(
    [
      { role: 'user', content: 'real message' },
      { role: 'user', content: [] },
      { role: 'user', content: [{ type: 'unknown', other: 'stuff' }] },
    ],
  );
  try {
    assert.match(prompt, /real message/);
    const userBlocks = prompt.split('[user]').length - 1;
    assert.strictEqual(userBlocks, 1);
    assert.strictEqual(tempDirs.length, 0);
  } finally {
    cleanup(tempDirs);
  }
});
