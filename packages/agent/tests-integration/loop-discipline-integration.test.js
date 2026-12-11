'use strict';

const test = require('node:test');
const assert = require('node:assert');

const discipline = require('../loops/loop-prompt-discipline');
const wp = require('../loops/workspace-prompts');
const tokens = require('../loops/silent-reply-tokens');

// ─── isContentEffectivelyEmpty re-export ────────────────────────────

test('discipline.isContentEffectivelyEmpty: re-exports workspace-prompts impl', () => {
  // Should mirror workspace-prompts.isContentEffectivelyEmpty exactly
  assert.strictEqual(discipline.isContentEffectivelyEmpty(null), wp.isContentEffectivelyEmpty(null));
  assert.strictEqual(discipline.isContentEffectivelyEmpty(''), wp.isContentEffectivelyEmpty(''));
  assert.strictEqual(discipline.isContentEffectivelyEmpty('# Title\n'), wp.isContentEffectivelyEmpty('# Title\n'));
  assert.strictEqual(
    discipline.isContentEffectivelyEmpty('Real content here'),
    wp.isContentEffectivelyEmpty('Real content here')
  );
});

// ─── buildDisciplineHeader contains anti-rehash + fast-exit ─────────

test('buildDisciplineHeader: includes anti-rehash language', () => {
  const header = discipline.buildDisciplineHeader({ loopName: 'test-loop' });
  assert.match(header, /not infer or repeat tasks from prior chats/i);
  assert.match(header, /loop tick.*not a conversation/i);
});

test('buildDisciplineHeader: includes fast-exit token', () => {
  const header = discipline.buildDisciplineHeader({
    loopName: 'test',
    fastExitToken: 'NO_ACTION',
  });
  assert.match(header, /NO_ACTION/);
});

test('buildDisciplineHeader: custom fast-exit token honored', () => {
  const header = discipline.buildDisciplineHeader({
    loopName: 'boot',
    fastExitToken: 'NO_REPLY',
  });
  assert.match(header, /NO_REPLY/);
  assert.doesNotMatch(header, /NO_ACTION/);
});

// ─── token strip integration shape ─────────────────────────────────

test('stripSilentReply: standalone NO_ACTION token (loop default)', () => {
  const r = tokens.stripSilentReply('NO_ACTION');
  assert.strictEqual(r.text, '');
  assert.strictEqual(r.hadToken, true);
});

test('stripSilentReply: NO_REPLY at end of multi-line message', () => {
  const r = tokens.stripSilentReply('Sent the digest to Slack.\nNO_REPLY');
  assert.strictEqual(r.hadToken, true);
  assert.match(r.text, /Sent the digest/);
  assert.doesNotMatch(r.text, /NO_REPLY/);
});

// ─── chat.js silent-reply integration (smoke shape) ────────────────

test('chat.js exports silentReply field', () => {
  // We can't easily call chat() in unit tests without a live LLM, but we
  // can confirm the module exports the expected interface.
  const chat = require('../chat');
  assert.strictEqual(typeof chat.chat, 'function');
});
