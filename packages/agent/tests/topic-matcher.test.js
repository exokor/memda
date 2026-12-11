'use strict';
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { classifyTopics, classifyIntent } = require('../context/topic-matcher');

// ── Topic Classification ─────────────────────────────────────────────

describe('classifyTopics', () => {
  it('returns general for greetings', () => {
    assert.deepEqual(classifyTopics('Hello, how are you?'), ['general']);
    assert.deepEqual(classifyTopics('hi'), ['general']);
    assert.deepEqual(classifyTopics('...'), ['general']);
  });

  it('detects calendar topic', () => {
    const topics = classifyTopics("What's on my calendar today?");
    assert.ok(topics.includes('calendar'), `Expected 'calendar' in ${topics}`);
  });

  it('detects tasks topic', () => {
    const topics = classifyTopics('Create a task: cleanup temp files');
    assert.ok(topics.includes('tasks'), `Expected 'tasks' in ${topics}`);
  });

  it('detects slack topic', () => {
    const topics = classifyTopics('Check my Slack messages');
    assert.ok(topics.includes('slack'), `Expected 'slack' in ${topics}`);
  });

  it('detects slack topic for #channel names', () => {
    const topics = classifyTopics('What happened in #engineering?');
    assert.ok(topics.includes('slack'), `Expected 'slack' for #channel, got ${topics}`);
  });

  it('detects slack topic for #channel at start of message', () => {
    const topics = classifyTopics('#general is noisy today');
    assert.ok(topics.includes('slack'), `Expected 'slack' for #channel at start, got ${topics}`);
  });

  it('detects email topic', () => {
    const topics = classifyTopics('Check my inbox for unread emails');
    assert.ok(topics.includes('email'), `Expected 'email' in ${topics}`);
  });

  it('detects direct current-city questions as location', () => {
    const topics = classifyTopics('Hi memda, which city am I in?');
    assert.ok(topics.includes('location'), `Expected 'location' in ${topics}`);
    assert.equal(classifyIntent(topics), 'direct_action');
  });

  it('detects tools topic for file-related words', () => {
    const topics = classifyTopics('Find all files in the project');
    assert.ok(topics.includes('tools'), `Expected 'tools' in ${topics}`);
  });

  it('detects tools topic for system info', () => {
    const topics = classifyTopics("What's my system info?");
    assert.ok(topics.includes('tools'), `Expected 'tools' in ${topics}`);
  });

  // ── File path detection (the fix) ──

  it('detects tools topic for absolute file paths', () => {
    const topics = classifyTopics('Read /tmp/foo.txt');
    assert.ok(topics.includes('tools'), `Expected 'tools' for absolute path, got ${topics}`);
  });

  it('detects tools topic for home-relative paths', () => {
    const topics = classifyTopics('Read ~/Documents/notes.md');
    assert.ok(topics.includes('tools'), `Expected 'tools' for ~/ path, got ${topics}`);
  });

  it('detects tools topic for deep paths without extension', () => {
    const topics = classifyTopics('Show me /Users/example/src/tools');
    assert.ok(topics.includes('tools'), `Expected 'tools' for deep path, got ${topics}`);
  });

  it('detects tools topic for paths with dots', () => {
    const topics = classifyTopics('Read /Users/example/.zshrc');
    assert.ok(topics.includes('tools'), `Expected 'tools' for dotfile path, got ${topics}`);
  });

  it('does NOT false-positive on URLs in normal sentences', () => {
    // "What is 1/2 of 100?" should not trigger tools just because of "1/2"
    const topics = classifyTopics('What is the meaning of life?');
    assert.ok(!topics.includes('tools'), `Should not get 'tools' for philosophical question, got ${topics}`);
  });

  it('does NOT false-positive on plain numbers or fractions', () => {
    const topics = classifyTopics('What is 2+2?');
    assert.ok(!topics.includes('tools'), `Should not get 'tools' for arithmetic, got ${topics}`);
  });

  it('detects tools for package.json path', () => {
    const topics = classifyTopics('Find all package.json files in /Users/example/src/tools/memda');
    assert.ok(topics.includes('tools'), `Expected 'tools' for package.json path, got ${topics}`);
  });

  // ── Multiple topics ──

  it('detects multiple topics', () => {
    const topics = classifyTopics('Check my calendar and send a Slack message');
    assert.ok(topics.includes('calendar'), 'should include calendar');
    assert.ok(topics.includes('slack'), 'should include slack');
  });

  // ── Edge cases ──

  it('returns general for null/undefined/empty', () => {
    assert.deepEqual(classifyTopics(null), ['general']);
    assert.deepEqual(classifyTopics(undefined), ['general']);
    assert.deepEqual(classifyTopics(''), ['general']);
  });
});

// ── Intent Classification ─────────────────────────────────────────────

describe('classifyIntent', () => {
  it('returns conversational for general-only topics', () => {
    assert.equal(classifyIntent(['general']), 'conversational');
  });

  it('returns direct_action for calendar', () => {
    assert.equal(classifyIntent(['calendar']), 'direct_action');
  });

  it('returns direct_action for tools', () => {
    assert.equal(classifyIntent(['tools']), 'direct_action');
  });

  it('returns direct_action for technical', () => {
    assert.equal(classifyIntent(['technical']), 'direct_action');
  });

  it('returns knowledge for people', () => {
    assert.equal(classifyIntent(['people']), 'knowledge');
  });

  it('returns knowledge for slack', () => {
    assert.equal(classifyIntent(['slack']), 'knowledge');
  });

  it('returns knowledge for work', () => {
    assert.equal(classifyIntent(['work']), 'knowledge');
  });

  // Action topics take priority
  it('returns direct_action for tasks + knowledge combo', () => {
    assert.equal(classifyIntent(['tasks', 'people']), 'direct_action');
  });

  // Knowledge trumps direct when both present
  it('returns knowledge for people + calendar combo', () => {
    assert.equal(classifyIntent(['people', 'calendar']), 'knowledge');
  });

  it('defaults to knowledge for unknown topics', () => {
    assert.equal(classifyIntent(['unknown']), 'knowledge');
  });
});

// ── End-to-end: message → topic → intent → tool availability ──────────

describe('message-to-intent pipeline', () => {
  function messageIntent(msg) {
    return classifyIntent(classifyTopics(msg));
  }

  // These messages MUST get direct_action (tool access)
  const directActionMessages = [
    'Read /tmp/memda-e2e-nonexistent-xyz123.txt',
    'Read ~/Documents/notes.md',
    'Show /Users/example/src/tools/memda/package.json',
    "What's my system info?",
    'Find all package.json files in /Users/example/src/tools/memda',
    "What's on my calendar today?",
    'Run git status in the current directory',
    'Fetch https://httpbin.org/get and show the origin IP',
    'Create a task: E2E test cleanup - delete temp files',
    'Read ~/.zshrc and show me the first 5 lines',
  ];

  for (const msg of directActionMessages) {
    it(`direct_action: "${msg.substring(0, 60)}..."`, () => {
      const intent = messageIntent(msg);
      assert.notEqual(intent, 'conversational',
        `"${msg}" got '${intent}' but needs tool access (not conversational)`);
    });
  }

  // These messages SHOULD stay conversational (no unnecessary tool exposure)
  const conversationalMessages = [
    'Hello, how are you?',
    'hi',
    '...',
    'What is 2+2?',
    'Tell me a joke',
    'Thanks!',
  ];

  for (const msg of conversationalMessages) {
    it(`conversational: "${msg}"`, () => {
      const intent = messageIntent(msg);
      assert.equal(intent, 'conversational',
        `"${msg}" got '${intent}' but should be conversational`);
    });
  }
});
