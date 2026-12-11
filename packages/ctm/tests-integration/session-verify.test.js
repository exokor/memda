// Unit tests for lib/session-verify.js — the content verification helpers
// that prevent cross-tab JSONL misattribution in relink paths.

'use strict';

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const os = require('os');
const {
  readJsonlHeader,
  readFirstUserMessage,
  verifyCandidateForTab,
  normalizeCwd,
  wordOverlap,
} = require('../lib/session-verify');

function makeJsonl(lines) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-verify-'));
  const p = path.join(dir, 'test.jsonl');
  fs.writeFileSync(p, lines.map(JSON.stringify).join('\n') + '\n');
  return { dir, path: p };
}

test('readJsonlHeader — parses first row fields', () => {
  const { dir, path: p } = makeJsonl([
    { sessionId: 'abc-123', cwd: '/foo/bar', timestamp: '2026-04-23T10:00:00Z', type: 'progress' },
  ]);
  try {
    const h = readJsonlHeader(p);
    assert.strictEqual(h.sessionId, 'abc-123');
    assert.strictEqual(h.cwd, '/foo/bar');
    assert.strictEqual(h.timestamp, '2026-04-23T10:00:00Z');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('readJsonlHeader — returns null for missing file', () => {
  assert.strictEqual(readJsonlHeader('/nonexistent/file.jsonl'), null);
});

test('readJsonlHeader — returns null for empty file', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-verify-'));
  const p = path.join(dir, 'empty.jsonl');
  fs.writeFileSync(p, '');
  try { assert.strictEqual(readJsonlHeader(p), null); }
  finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('readJsonlHeader — returns null for corrupt JSON', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-verify-'));
  const p = path.join(dir, 'bad.jsonl');
  fs.writeFileSync(p, 'not valid json\n');
  try { assert.strictEqual(readJsonlHeader(p), null); }
  finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('verifyCandidateForTab — OK when cwd and timestamp match', () => {
  const tabCreatedAt = Date.parse('2026-04-23T10:00:00Z');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-verify-'));
  const sid = '5e55efc0-5e55-4359-83af-25bacb2127fb';
  const p = path.join(dir, `${sid}.jsonl`);
  fs.writeFileSync(p, JSON.stringify({
    sessionId: sid, cwd: '/workspace', timestamp: '2026-04-23T10:05:00Z',
  }) + '\n');
  try {
    const r = verifyCandidateForTab(p, { cwd: '/workspace', createdAt: tabCreatedAt });
    assert.strictEqual(r.ok, true);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('verifyCandidateForTab — FAIL cwd mismatch', () => {
  const tabCreatedAt = Date.parse('2026-04-23T10:00:00Z');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-verify-'));
  const sid = '5e553642-5e55-4040-8462-8b9ec6acf6c5';
  const p = path.join(dir, `${sid}.jsonl`);
  fs.writeFileSync(p, JSON.stringify({
    sessionId: sid, cwd: '/other-project', timestamp: '2026-04-23T10:05:00Z',
  }) + '\n');
  try {
    const r = verifyCandidateForTab(p, { cwd: '/workspace', createdAt: tabCreatedAt });
    assert.strictEqual(r.ok, false);
    assert.strictEqual(r.reason, 'cwd_mismatch');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('verifyCandidateForTab — FAIL file predates tab', () => {
  const tabCreatedAt = Date.parse('2026-04-23T10:00:00Z');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-verify-'));
  const sid = '5e55cd4b-5e55-4978-8471-954665f072bc';
  const p = path.join(dir, `${sid}.jsonl`);
  fs.writeFileSync(p, JSON.stringify({
    sessionId: sid, cwd: '/workspace', timestamp: '2026-04-20T08:00:00Z',
  }) + '\n');
  try {
    const r = verifyCandidateForTab(p, { cwd: '/workspace', createdAt: tabCreatedAt });
    assert.strictEqual(r.ok, false);
    assert.strictEqual(r.reason, 'file_predates_tab');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('verifyCandidateForTab — FAIL sessionid header mismatch', () => {
  const tabCreatedAt = Date.parse('2026-04-23T10:00:00Z');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-verify-'));
  const p = path.join(dir, 'aaaaaa.jsonl');
  // Header sessionId does NOT match filename
  fs.writeFileSync(p, JSON.stringify({
    sessionId: 'bbbbbb', cwd: '/workspace', timestamp: '2026-04-23T10:05:00Z',
  }) + '\n');
  try {
    const r = verifyCandidateForTab(p, { cwd: '/workspace', createdAt: tabCreatedAt });
    assert.strictEqual(r.ok, false);
    assert.strictEqual(r.reason, 'sessionid_header_mismatch');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('normalizeCwd — strips trailing slashes', () => {
  assert.strictEqual(normalizeCwd('/a/b/'), '/a/b');
  assert.strictEqual(normalizeCwd('/a//b'), '/a/b');
  assert.strictEqual(normalizeCwd('//Users/example-foo'), '/Users/example-foo');
});

test('readFirstUserMessage — extracts first user content', () => {
  const { dir, path: p } = makeJsonl([
    { sessionId: 'a', type: 'progress', data: {} },
    { sessionId: 'a', type: 'user', message: { content: 'Hello world' } },
    { sessionId: 'a', type: 'assistant', message: { content: 'Hi!' } },
  ]);
  try {
    assert.strictEqual(readFirstUserMessage(p), 'Hello world');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('readFirstUserMessage — handles array content', () => {
  const { dir, path: p } = makeJsonl([
    { sessionId: 'a', type: 'user', message: { content: [
      { type: 'text', text: 'Part one' },
      { type: 'text', text: 'Part two' },
    ] } },
  ]);
  try {
    assert.strictEqual(readFirstUserMessage(p), 'Part one Part two');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('wordOverlap — identical strings = 1.0', () => {
  assert.strictEqual(wordOverlap('hello world foo bar', 'hello world foo bar'), 1);
});

test('wordOverlap — no common words = 0', () => {
  assert.strictEqual(wordOverlap('apple banana', 'car dog'), 0);
});

test('wordOverlap — partial overlap', () => {
  const overlap = wordOverlap('implement the following plan', 'implement the refactor');
  assert.ok(overlap > 0.3 && overlap < 1.0, `overlap was ${overlap}`);
});

test('wordOverlap — cross-tab regression', () => {
  // Synthetic: a render-smoke tab's first_message vs another tab's first user message —
  // a couple of shared salient words, otherwise unrelated conversations.
  const tabMsg = '<command-message>demo-render-smoke</command-message><command-args>run a quick smoke pass. Review the captures. Open and close tabs, then restart the demo.';
  const crossLinkMsg = 'Read the current source tree and discuss it. I want to build a smoke suite of regression cases from my saved transcripts.';
  const overlap = wordOverlap(tabMsg, crossLinkMsg);
  // Should be LOW — these are unrelated conversations
  assert.ok(overlap < 0.5, `cross-link overlap should be <0.5, got ${overlap}`);
});
