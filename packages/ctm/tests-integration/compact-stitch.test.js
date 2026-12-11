'use strict';
/**
 * Tests for lib/compact-stitch.js — detection of Claude Code's context-
 * compact continuation boundary.
 *
 * Coverage:
 *   - firstUserMessageFromJsonl pulls the first user text from a JSONL
 *     blob regardless of whether content is a string or an array with
 *     a text block mixed among other block types
 *   - looksLikeCompactContinuation recognizes both known markers and
 *     rejects normal prose / false positives
 *   - readFirstUserMessageFromFile reads a bounded prefix, handles
 *     empty/missing files, closes fds
 *   - findNewestBakAgentSessionId picks the latest .jsonl.bak, skips
 *     non-bak files, honors the exclude filter
 */

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const os = require('os');

const {
  firstUserMessageFromJsonl,
  looksLikeCompactContinuation,
  readFirstUserMessageFromFile,
  findNewestBakAgentSessionId,
} = require('../lib/compact-stitch');

let tmp;
before(() => {
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'compact-stitch-')));
});
after(() => {
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
});

function jsonl(rows) {
  return rows.map(r => JSON.stringify(r)).join('\n') + '\n';
}

describe('firstUserMessageFromJsonl', () => {
  it('extracts the first user text when content is a string', () => {
    const content = jsonl([
      { type: 'user', message: { role: 'user', content: 'Hello there' } },
      { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'Hi!' }] } },
    ]);
    assert.strictEqual(firstUserMessageFromJsonl(content), 'Hello there');
  });

  it('extracts the first user text when content is an array with text block', () => {
    const content = jsonl([
      { type: 'user', message: { role: 'user', content: [
        { type: 'image', source: { type: 'base64', data: 'Ab==' } },
        { type: 'text', text: 'Please review the attached screenshot' },
      ] } },
    ]);
    assert.strictEqual(firstUserMessageFromJsonl(content), 'Please review the attached screenshot');
  });

  it('skips non-user entries and malformed lines', () => {
    const content = [
      'not-valid-json',
      JSON.stringify({ type: 'system', content: 'system stuff' }),
      JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'hi' }] } }),
      JSON.stringify({ type: 'user', message: { role: 'user', content: 'the real first' } }),
      JSON.stringify({ type: 'user', message: { role: 'user', content: 'second user' } }),
    ].join('\n');
    assert.strictEqual(firstUserMessageFromJsonl(content), 'the real first');
  });

  it('returns empty string for empty or user-less content', () => {
    assert.strictEqual(firstUserMessageFromJsonl(''), '');
    assert.strictEqual(firstUserMessageFromJsonl(null), '');
    assert.strictEqual(firstUserMessageFromJsonl(jsonl([
      { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'hi' }] } },
    ])), '');
  });
});

describe('looksLikeCompactContinuation', () => {
  it('recognizes the "continued from a previous conversation" preamble', () => {
    assert.strictEqual(
      looksLikeCompactContinuation('This session is being continued from a previous conversation that ran out of context.'),
      true,
    );
  });

  it('recognizes a "Compacted" line at the start of a message', () => {
    assert.strictEqual(
      looksLikeCompactContinuation('Compacted. Resuming work from where we left off.'),
      true,
    );
  });

  it('rejects plain user prose', () => {
    assert.strictEqual(looksLikeCompactContinuation('Hello Claude, can you help me with React?'), false);
  });

  it('does not false-positive on the word "compacted" in natural text', () => {
    // Regex is anchored at line start (\s* prefix OK), so mid-sentence
    // "compacted" should not match.
    assert.strictEqual(
      looksLikeCompactContinuation('The data was compacted before upload.'),
      false,
    );
  });

  it('rejects empty/nullish input', () => {
    assert.strictEqual(looksLikeCompactContinuation(''), false);
    assert.strictEqual(looksLikeCompactContinuation(null), false);
    assert.strictEqual(looksLikeCompactContinuation(undefined), false);
  });
});

describe('readFirstUserMessageFromFile', () => {
  it('reads the first user message from a JSONL file', () => {
    const fp = path.join(tmp, 'ru1.jsonl');
    fs.writeFileSync(fp, jsonl([
      { type: 'user', message: { role: 'user', content: 'from disk' } },
    ]));
    assert.strictEqual(readFirstUserMessageFromFile(fp), 'from disk');
  });

  it('returns empty string for missing file', () => {
    assert.strictEqual(readFirstUserMessageFromFile(path.join(tmp, 'does-not-exist.jsonl')), '');
  });

  it('returns empty string for empty file', () => {
    const fp = path.join(tmp, 'empty.jsonl');
    fs.writeFileSync(fp, '');
    assert.strictEqual(readFirstUserMessageFromFile(fp), '');
  });
});

describe('findNewestBakAgentSessionId', () => {
  it('picks the most recently-modified .jsonl.bak', () => {
    const dir = fs.mkdtempSync(path.join(tmp, 'bak-'));
    // Explicit mtimes (seconds since epoch), not write order on a coarse-mtime filesystem.
    fs.writeFileSync(path.join(dir, 'older-aaa-aaa.jsonl.bak'), '{}\n');
    fs.utimesSync(path.join(dir, 'older-aaa-aaa.jsonl.bak'), 1_700_000_000, 1_700_000_000);
    fs.writeFileSync(path.join(dir, 'newer-bbb-bbb.jsonl.bak'), '{}\n');
    fs.utimesSync(path.join(dir, 'newer-bbb-bbb.jsonl.bak'), 1_700_000_100, 1_700_000_100);
    // Also write a non-bak .jsonl that should be ignored entirely.
    fs.writeFileSync(path.join(dir, 'newer-than-all.jsonl'), '{}\n');
    fs.utimesSync(path.join(dir, 'newer-than-all.jsonl'), 1_700_000_200, 1_700_000_200);
    assert.strictEqual(findNewestBakAgentSessionId(dir), 'newer-bbb-bbb');
  });

  it('honors excludeAgentSessionId', () => {
    const dir = fs.mkdtempSync(path.join(tmp, 'bak-exclude-'));
    fs.writeFileSync(path.join(dir, 'old-aaa.jsonl.bak'), '{}\n');
    fs.utimesSync(path.join(dir, 'old-aaa.jsonl.bak'), 1_700_000_000, 1_700_000_000);
    fs.writeFileSync(path.join(dir, 'new-bbb.jsonl.bak'), '{}\n');
    fs.utimesSync(path.join(dir, 'new-bbb.jsonl.bak'), 1_700_000_100, 1_700_000_100);
    assert.strictEqual(
      findNewestBakAgentSessionId(dir, 'new-bbb'),
      'old-aaa',
      'excluded session id is skipped so the older one wins'
    );
  });

  it('returns null when no .jsonl.bak exists', () => {
    const dir = fs.mkdtempSync(path.join(tmp, 'bak-none-'));
    fs.writeFileSync(path.join(dir, 'regular.jsonl'), '{}\n');
    fs.writeFileSync(path.join(dir, 'other.txt'), 'x');
    assert.strictEqual(findNewestBakAgentSessionId(dir), null);
  });

  it('returns null when directory does not exist', () => {
    assert.strictEqual(findNewestBakAgentSessionId(path.join(tmp, 'no-such-dir')), null);
  });
});
