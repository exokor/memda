'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { parseTranscriptTail } = require('../lib/transcript-store');
const {
  createMemdaDeltaCheckpoint,
  readMemdaIncrementalDelta,
} = require('../lib/memda-incremental-import');

// Pin bounded tail reads at both sizes using byte/read counts and parsed output.
// CPU ratios at this scale measured run-to-run noise rather than the read mechanism.
const HISTORY_SIZES = [1024 * 1024, 1024 * 1024 * 1024];
const line = (value) => `${JSON.stringify(value)}\n`;

function sparseHistory(filePath, size, append) {
  const fd = fs.openSync(filePath, 'w');
  try { fs.ftruncateSync(fd, size); } finally { fs.closeSync(fd); }
  fs.appendFileSync(filePath, append);
}

test('Claude, Codex, and compact-member warm reads are independent of history size', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-import-scale-'));
  const fixtures = [
    {
      name: 'claude-active', provider: 'claude',
      append: line({
        type: 'user', timestamp: '2026-07-17T00:00:00.000Z',
        message: { role: 'user', content: [{ type: 'text', text: 'claude append' }] },
      }),
      expected: 'claude append',
    },
    {
      name: 'codex-rollout', provider: 'codex',
      append: line({
        type: 'event_msg', timestamp: '2026-07-17T00:00:00.000Z',
        payload: { type: 'user_message', message: 'codex append' },
      }),
      expected: 'codex append',
    },
    {
      name: 'claude-compact-active', provider: 'claude',
      append: line({
        type: 'assistant', timestamp: '2026-07-17T00:00:01.000Z',
        message: { role: 'assistant', content: [{ type: 'text', text: 'compact active append' }] },
      }),
      expected: 'compact active append',
    },
    {
      name: 'claude-compact-archive', provider: 'claude',
      append: line({
        type: 'user', timestamp: '2026-07-17T00:00:02.000Z',
        message: { role: 'user', content: [{ type: 'text', text: 'compact archive append' }] },
      }),
      expected: 'compact archive append',
    },
  ];
  try {
    for (const fixture of fixtures) {
      for (const size of HISTORY_SIZES) {
        const filePath = path.join(dir, `${fixture.name}-${size}.jsonl`);
        sparseHistory(filePath, size, fixture.append);
        const result = parseTranscriptTail({
          filePath,
          provider: fixture.provider,
          fromOffset: size,
          maxBytes: Buffer.byteLength(fixture.append),
        });
        assert.equal(result.metrics.sourceBytesRead, Buffer.byteLength(fixture.append));
        assert.equal(result.metrics.prefixBytesRead, 0);
        assert.equal(result.metrics.fsReadCalls, 1);
        assert.equal(result.messages.length, 1);
        assert.equal(result.messages[0].text, fixture.expected);
      }
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Memda restart checkpoint reads the same bounded delta at 1MB and sparse 1GB', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-memda-import-scale-'));
  const append = line({
    type: 'user', provider: 'memda', uuid: 'scale-user',
    content: 'memda append', timestamp: '2026-07-17T00:00:00.000Z',
  });
  try {
    for (const size of HISTORY_SIZES) {
      const filePath = path.join(dir, `memda-${size}.jsonl`);
      sparseHistory(filePath, size, append);
      const checkpoint = createMemdaDeltaCheckpoint({
        consumedBytes: size,
        prefixGuard: crypto.createHash('sha256').update(Buffer.alloc(256)).digest('hex'),
      });
      const result = await readMemdaIncrementalDelta({
        filePath,
        checkpoint: JSON.parse(JSON.stringify(checkpoint)),
        maxBytes: 1024 * 1024,
      });
      assert.equal(result.metrics.sourceBytesRead, Buffer.byteLength(append));
      assert.equal(result.messages[0].text, 'memda append');
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
