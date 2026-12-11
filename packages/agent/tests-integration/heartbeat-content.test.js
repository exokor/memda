'use strict';
/**
 * HEARTBEAT.md / BOOT.md content classification.
 *
 * Port of OpenClaw's isHeartbeatContentEffectivelyEmpty
 * (src/auto-reply/heartbeat.ts:32-60). Recognizes whitespace, ATX headers,
 * fence markers, and empty list-item stubs as "scaffolding" so a workspace
 * contract file with just a template doesn't drive an LLM call.
 */

const { test, describe, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { isEffectivelyEmpty, readContractFile } = require('../utils/heartbeat-content');

describe('isEffectivelyEmpty', () => {
  test('empty string is effectively empty', () => {
    assert.equal(isEffectivelyEmpty(''), true);
  });

  test('only whitespace is effectively empty', () => {
    assert.equal(isEffectivelyEmpty('   \n\t  \n  '), true);
  });

  test('only ATX headers are effectively empty', () => {
    assert.equal(isEffectivelyEmpty('# Top\n## Section\n### Subsection\n'), true);
  });

  test('empty list stubs are effectively empty', () => {
    assert.equal(isEffectivelyEmpty('- \n* \n+ \n- [ ]\n* [x]\n+ [X]'), true);
  });

  test('fence markers without content are effectively empty', () => {
    assert.equal(isEffectivelyEmpty('```\n```\n```javascript\n```'), true);
  });

  test('mixed scaffolding (header + empty list + fence) is effectively empty', () => {
    const fixture = `# TODO

## Today
- [ ]
- [ ]

## Notes
\`\`\`
\`\`\`
`;
    assert.equal(isEffectivelyEmpty(fixture), true);
  });

  test('a real task line counts as content', () => {
    assert.equal(isEffectivelyEmpty('# Today\n- [ ] write the report'), false);
  });

  test('a paragraph counts as content', () => {
    assert.equal(isEffectivelyEmpty('# Notes\nThe meeting is at 3pm.'), false);
  });

  test('hashtag-style line (no space after #) counts as content', () => {
    // OpenClaw's regex requires `\s|$` after the # — so `#TODO` is content.
    assert.equal(isEffectivelyEmpty('#TODO'), false);
  });

  test('checked checkbox with text counts as content', () => {
    assert.equal(isEffectivelyEmpty('- [x] done already'), false);
  });

  test('null/undefined is NOT effectively empty (caller decides)', () => {
    assert.equal(isEffectivelyEmpty(null), false);
    assert.equal(isEffectivelyEmpty(undefined), false);
  });

  test('non-string is NOT effectively empty', () => {
    assert.equal(isEffectivelyEmpty({}), false);
    assert.equal(isEffectivelyEmpty(42), false);
  });
});

describe('readContractFile', () => {
  let tmpDir;

  before(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-heartbeat-'));
  });

  after(() => {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
  });

  test('missing file → status:missing', () => {
    const r = readContractFile(path.join(tmpDir, 'absent.md'));
    assert.equal(r.status, 'missing');
  });

  test('blank file → status:empty', () => {
    const f = path.join(tmpDir, 'blank.md');
    fs.writeFileSync(f, '\n   \n  \n');
    const r = readContractFile(f);
    assert.equal(r.status, 'empty');
  });

  test('scaffolding-only file → status:effectively-empty', () => {
    const f = path.join(tmpDir, 'scaffolding.md');
    fs.writeFileSync(f, '# Today\n- [ ]\n## Tomorrow\n- [ ]\n');
    const r = readContractFile(f);
    assert.equal(r.status, 'effectively-empty');
  });

  test('content file → status:ok with trimmed content', () => {
    const f = path.join(tmpDir, 'content.md');
    const body = '# Today\n- [ ] write the report\n- [x] meeting prep done\n';
    fs.writeFileSync(f, body);
    const r = readContractFile(f);
    assert.equal(r.status, 'ok');
    assert.equal(r.content, body.trim());
  });

  test('directory path → status:error (not crash)', () => {
    const r = readContractFile(tmpDir); // tmpDir is a dir, not a file
    assert.equal(r.status, 'error');
    assert.ok(r.error);
  });
});
