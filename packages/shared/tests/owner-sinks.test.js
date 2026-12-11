'use strict';

// Sink-registry test: every tool name in a fixture list of real hub tool names is classified,
// and the CTM-internal messaging tools are asserted non-sinks.
//
//   A Bash call running `gws docs documents batchUpdate` (a python heredoc whose
//          argv list names gws) is a sink, and its `insertText.text` is the published text.
//   CTM session messaging, `memda_session_ask`/`memda_session_reply`, the landing tools, the
//          file-write tools and git are NEVER sinks.
//   The shingle Jaccard, and the two constants the gate keys on.
//   The denial names the RULE surface and the `surface` argument the check takes.
//   RULE_SURFACE_OF_SINK / ruleSurfaceOf: both surface vocabularies map to one rule surface.
//
// @test-inputs: ../owner-sinks.js ../../ctm/lib/agent-doc-writes.js

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');

const owners = require('../owner-sinks');

// Invented text and ids only (the repo rule for fixtures).
const FORTY_WORDS = Array.from({ length: 40 }, (_, i) => `word${i}`).join(' ');

function sink(toolName, toolInput) {
  return owners.isOwnerSink({ toolName, toolInput });
}

describe('a sink is recognized from its tool shape', () => {
  test('a Slack MCP send is a sink, and its text is the message argument', () => {
    for (const name of [
      'mcp__slack__slack_send_message',
      'mcp__slack__send_message',
      'mcp__claude_ai_Slack__slack_post_message',
      'mcp__memda__slack_send_message',
      'slack_send_message',
    ]) {
      const verdict = sink(name, { text: FORTY_WORDS });
      assert.equal(verdict.sink, true, name);
      assert.equal(verdict.surface, 'slack', name);
      assert.equal(verdict.text, FORTY_WORDS, name);
    }
  });

  test('a Gmail MCP send/reply is a sink; a Gmail READ is not', () => {
    assert.deepEqual(sink('mcp__gmail__send', { body: 'Dear team, here it is.' }), {
      sink: true, surface: 'email', text: 'Dear team, here it is.',
    });
    for (const name of ['mcp__memda__mail_send', 'mail_reply', 'mcp__gmail__create_draft']) {
      assert.equal(sink(name, { body: 'x' }).sink, true, name);
      assert.equal(sink(name, { body: 'x' }).surface, 'email', name);
    }
    for (const name of ['mcp__memda__mail_messages', 'mail_read', 'mail_search', 'mcp__gmail__get_message']) {
      assert.equal(sink(name, {}).sink, false, name);
    }
  });

  test('a Google Docs MCP mutation is a sink; the read of the same doc is not', () => {
    const verdict = sink('mcp__google_docs__batch_update', {
      documentId: 'doc_0123456789abcdefghijklmnop',
      requests: [{ insertText: { location: { index: 1 }, text: 'first paragraph' } }, { insertText: { text: 'second' } }],
    });
    assert.equal(verdict.sink, true);
    assert.equal(verdict.surface, 'doc');
    assert.equal(verdict.text, 'first paragraph\n\nsecond');
    assert.equal(sink('google_docs__get_document', { documentId: 'x' }).sink, false);
  });

  test('a Bash python heredoc running gws docs batchUpdate is a sink', () => {
    const command = [
      'python3 - <<\'PY\'',
      'import gws_cli',
      `gws_cli.cli('gws','docs','documents','batchUpdate',DOC,'{"requests":[{"insertText":{"text":"${FORTY_WORDS}"}}]}')`,
      'PY',
    ].join('\n');
    const verdict = sink('Bash', { command });
    assert.equal(verdict.sink, true);
    assert.equal(verdict.surface, 'doc');
    assert.ok(verdict.text.includes(FORTY_WORDS), 'the inserted text is the published text');
    assert.ok(owners.wordCount(verdict.text) >= owners.MIN_GATED_WORDS);
  });

  test('a gws Gmail send is a sink on every shell tool spelling Codex and Claude use', () => {
    for (const name of ['Bash', 'shell', 'local_shell', 'exec_command', 'command', 'bash']) {
      const verdict = sink(name, { command: ['gws', 'gmail', 'users', 'messages', 'send'] });
      assert.equal(verdict.sink, true, name);
      assert.equal(verdict.surface, 'email', name);
    }
    assert.equal(sink('Bash', { command: 'gws gmail users messages list' }).sink, false);
  });

  test('a non-publishing Bash command is never a sink', () => {
    for (const command of [
      'git commit -F - <<\'EOF\'\nfix: a message\nEOF',
      'node bin/run-test-suite.js tests/x.test.js',
      'gws docs documents get --params \'{"documentId":"x"}\'',
      'gws drive files export --params \'{"fileId":"x"}\'',
      'ls -la',
    ]) {
      assert.equal(sink('Bash', { command }).sink, false, command);
    }
    // The gws rule is the shared TEXT matcher (agent-doc-writes' DOC_WRITE_CMD_RE), deliberately not a
    // second parser: a command that merely SPELLS the write shape is treated as one. The direction is
    // safe — an over-match asks CTM for a check, it never blocks a call that was not going to run.
    assert.equal(sink('Bash', { command: 'echo "gws docs documents batchUpdate"' }).sink, true);
  });
});

describe('the never-sink table', () => {
  test('CTM session messaging, session asks, landing tools, file writes and git are never sinks', () => {
    const NEVER = [
      ['send_message', { text: FORTY_WORDS }],
      ['SendMessage', { to: 'worker', message: FORTY_WORDS }],
      ['mcp__ctm__send_message', { text: FORTY_WORDS }],
      ['mcp__memda__send_message', { text: FORTY_WORDS }],
      ['memda_session_ask', { question: FORTY_WORDS }],
      ['memda_session_reply', { text: FORTY_WORDS }],
      ['memda_landing_submit', { branch: 'x' }],
      ['memda_landing_status', {}],
      ['Write', { file_path: '/tmp/a.md', content: FORTY_WORDS }],
      ['Edit', { file_path: '/tmp/a.md', old_string: 'a', new_string: FORTY_WORDS }],
      ['Bash', { command: 'git push origin main' }],
      ['Bash', { command: 'git commit -m "a publish"' }],
      ['mcp__memda__memda_writing_check', { draft: FORTY_WORDS }],
      ['mcp__memda__memda_writing_pack', { genre: 'announcement' }],
    ];
    for (const [toolName, toolInput] of NEVER) {
      const verdict = sink(toolName, toolInput);
      assert.equal(verdict.sink, false, toolName);
      assert.equal(verdict.surface, null, toolName);
      assert.equal(verdict.text, null, toolName);
    }
  });

  test('a read-only Slack/Docs tool names the surface but fails the publish-verb test', () => {
    for (const name of ['slack_search', 'slack_read_channel', 'pull_slack', 'mcp__slack__conversations_history']) {
      assert.equal(sink(name, { query: FORTY_WORDS }).sink, false, name);
    }
  });
});

describe('the shingle overlap test', () => {
  test('identical text scores 1 and disjoint text scores 0', () => {
    assert.equal(owners.shingleJaccard(FORTY_WORDS, FORTY_WORDS), 1);
    const other = Array.from({ length: 40 }, (_, i) => `other${i}`).join(' ');
    assert.equal(owners.shingleJaccard(FORTY_WORDS, other), 0);
  });

  test('a reworded copy of the same draft still clears MATCH_JACCARD', () => {
    const words = FORTY_WORDS.split(' ');
    const reworded = [...words, 'and', 'one', 'more', 'sentence'].join(' ');
    assert.ok(owners.shingleJaccard(FORTY_WORDS, reworded) >= owners.MATCH_JACCARD);
  });

  test('a text shorter than n words has no shingle and scores 0 (never NaN)', () => {
    assert.equal(owners.shingleJaccard('one two', 'one two'), 0);
    assert.equal(owners.shingleJaccard('', ''), 0);
    assert.equal(Number.isNaN(owners.shingleJaccard('a b c d e', 'f g h i j')), false);
  });

  test('wordCount counts the words the 25-word exemption is measured against', () => {
    assert.equal(owners.wordCount('one two three'), 3);
    assert.equal(owners.wordCount(FORTY_WORDS), 40);
    assert.equal(owners.MIN_GATED_WORDS, 25);
    assert.equal(owners.MATCH_JACCARD, 0.5);
  });
});

describe('the rule surface of a sink destination', () => {
  test('every sink surface AND rule surface maps to its rule surface', () => {
    assert.deepEqual({ ...owners.RULE_SURFACE_OF_SINK }, { slack: 'chat', email: 'email', doc: 'document' });
    for (const name of ['slack', 'slack_thread', 'slack_dm', 'chat']) {
      assert.equal(owners.ruleSurfaceOf(name), 'chat', name);
    }
    assert.equal(owners.ruleSurfaceOf('email'), 'email');
    for (const name of ['doc', 'card_doc', 'document']) {
      assert.equal(owners.ruleSurfaceOf(name), 'document', name);
    }
    // `text` is a rule surface (the owner's iMessage/SMS sent rows). Its spellings
    // map onto it, and the sink map above is UNCHANGED — no send tool publishes a text, so no publish
    // gate can name it.
    for (const name of ['imessage', 'sms', 'text']) {
      assert.equal(owners.ruleSurfaceOf(name), 'text', name);
    }
  });

  test('anything else is null — never a surface it merely resembles', () => {
    for (const value of ['', 'Slack', 'slacky', 'chat_thread', 'mail', 'docs', 'google_doc', null, undefined, 7, {}, ['slack']]) {
      assert.equal(owners.ruleSurfaceOf(value), null, JSON.stringify(value) ?? String(value));
    }
  });

  test('the denial names the rule surface AND the surface the check takes', () => {
    const slack = owners.sinkReason('slack');
    assert.match(slack, /publishes text as the owner \(chat\)/);
    assert.match(slack, /with surface "slack" first/);
    assert.match(slack, /writing rules for chat\./);
    const email = owners.sinkReason('email');
    assert.match(email, /publishes text as the owner \(email\)/);
    assert.match(email, /with surface "email" first/);
    assert.match(email, /writing rules for email\./);
    const doc = owners.sinkReason('doc');
    assert.match(doc, /publishes text as the owner \(document\)/);
    assert.match(doc, /with surface "doc" first/);
    assert.match(doc, /writing rules for documents\./);
    for (const reason of [slack, email, doc]) {
      assert.match(reason, /The check does not have to pass\.$/);
    }
  });

  test('a surface the map does not know denies with the historical text, unchanged', () => {
    for (const value of ['chat', 'slack_thread', 'slack_dm', 'card_doc', 'document', 'mastodon', '', null, undefined, 'constructor']) {
      assert.equal(owners.sinkReason(value), owners.SINK_REASON, String(value));
    }
    assert.equal(
      owners.SINK_REASON,
      'This call publishes text as the owner. Run memda_writing_check on this exact text first (memda_writing_pack if you have not loaded the owner\'s voice), then retry. The check does not have to pass.',
    );
  });
});
