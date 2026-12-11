'use strict';
/**
 * Tests for lib/message-export.js — the Markdown/JSON/HTML export
 * formatters ported from upstream claude-code-history-viewer.
 *
 * Each formatter is a pure function of (messages, meta). The invariants
 * we test:
 *   - toMarkdown renders a session header + one section per message,
 *     with role labels mapped ("user" → "You", "assistant" → "Assistant")
 *   - toJson is well-formed JSON with messages[] intact and a stable
 *     format_version marker
 *   - toHtml escapes hostile input (no unescaped < or script injection)
 *     and uses CSS white-space: pre-wrap so line breaks survive copy-paste
 *   - sanitizeFilename strips FS-invalid chars and clamps length
 *   - resolveFormat maps md/markdown/json/html to known content types and
 *     returns null for unknown formats (so the HTTP handler can 400)
 */

const { describe, it } = require('node:test');
const assert = require('node:assert');

const {
  toMarkdown, toJson, toHtml, sanitizeFilename, resolveFormat,
} = require('../lib/message-export');

const sampleMessages = [
  { role: 'user', text: 'Hello, Claude.', timestamp: '2026-04-23T10:00:00Z' },
  { role: 'assistant', text: 'Hi! How can I help?', timestamp: '2026-04-23T10:00:05Z', model: 'claude-opus-4-7' },
  { role: 'user', text: 'Write me a poem about SQLite.', timestamp: '2026-04-23T10:01:00Z' },
];

const sampleMeta = {
  sessionName: 'Demo Session',
  sessionId: '0123-abc-demo',
  projectPath: '/Users/example-me/project',
  createdAt: '2026-04-23T09:59:00Z',
};

describe('sanitizeFilename', () => {
  it('strips FS-invalid characters', () => {
    assert.strictEqual(sanitizeFilename('foo<bar>baz*qux?'), 'foo_bar_baz_qux_');
    assert.strictEqual(sanitizeFilename('with/slash\\and|pipe'), 'with_slash_and_pipe');
  });

  it('strips control characters', () => {
    assert.strictEqual(sanitizeFilename('tab\there\x00null'), 'tab_here_null');
  });

  it('clamps length to 200 chars', () => {
    const long = 'a'.repeat(500);
    assert.strictEqual(sanitizeFilename(long).length, 200);
  });

  it('falls back to "conversation" on empty/nullish input', () => {
    assert.strictEqual(sanitizeFilename(''), 'conversation');
    assert.strictEqual(sanitizeFilename(null), 'conversation');
    assert.strictEqual(sanitizeFilename('   '), 'conversation');
  });
});

describe('resolveFormat', () => {
  it('accepts md and markdown with text/markdown', () => {
    const a = resolveFormat('md');
    const b = resolveFormat('markdown');
    assert.strictEqual(a.ext, 'md');
    assert.strictEqual(b.ext, 'md');
    assert.match(a.contentType, /text\/markdown/);
  });

  it('maps json and html', () => {
    assert.match(resolveFormat('json').contentType, /application\/json/);
    assert.match(resolveFormat('html').contentType, /text\/html/);
  });

  it('returns null for unknown formats', () => {
    assert.strictEqual(resolveFormat('pdf'), null);
    assert.strictEqual(resolveFormat(''), null);
    assert.strictEqual(resolveFormat(undefined), null);
  });

  it('is case-insensitive', () => {
    assert.strictEqual(resolveFormat('MD').ext, 'md');
    assert.strictEqual(resolveFormat('HTML').ext, 'html');
  });
});

describe('toMarkdown', () => {
  it('includes session metadata and all messages', () => {
    const md = toMarkdown(sampleMessages, sampleMeta);
    assert.ok(md.includes('# Demo Session'), 'renders the title');
    assert.ok(md.includes('**Project:** `/Users/example-me/project`'), 'renders project path');
    assert.ok(md.includes('**Messages:** 3'), 'counts messages');
    assert.ok(md.includes('### You'), 'user role mapped to You');
    assert.ok(md.includes('### Assistant'), 'assistant role label');
    assert.ok(md.includes('Hello, Claude.'));
    assert.ok(md.includes('Write me a poem about SQLite.'));
  });

  it('includes assistant model when present', () => {
    const md = toMarkdown(sampleMessages, sampleMeta);
    assert.ok(md.includes('claude-opus-4-7'));
  });

  it('handles empty messages array', () => {
    const md = toMarkdown([], { sessionName: 'Empty' });
    assert.ok(md.includes('# Empty'));
    assert.ok(md.includes('**Messages:** 0'));
  });

  it('normalizes CRLF to LF in message bodies', () => {
    const md = toMarkdown([{ role: 'user', text: 'line1\r\nline2' }], {});
    assert.ok(md.includes('line1\nline2'), 'CRLF normalized');
    assert.ok(!md.includes('\r\n'), 'no CRLF remains');
  });
});

describe('toJson', () => {
  it('produces valid JSON with session metadata and messages', () => {
    const json = toJson(sampleMessages, sampleMeta);
    const parsed = JSON.parse(json); // throws if invalid
    assert.strictEqual(parsed.format_version, 1);
    assert.strictEqual(parsed.session.name, 'Demo Session');
    assert.strictEqual(parsed.session.id, '0123-abc-demo');
    assert.strictEqual(parsed.message_count, 3);
    assert.strictEqual(parsed.messages.length, 3);
    assert.strictEqual(parsed.messages[0].text, 'Hello, Claude.');
  });

  it('embeds an exported_at ISO timestamp', () => {
    const parsed = JSON.parse(toJson(sampleMessages, sampleMeta));
    assert.match(parsed.exported_at, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/);
  });

  it('handles empty inputs', () => {
    const parsed = JSON.parse(toJson([], {}));
    assert.strictEqual(parsed.message_count, 0);
    assert.strictEqual(parsed.messages.length, 0);
  });
});

describe('toHtml', () => {
  it('produces a self-contained HTML5 document', () => {
    const html = toHtml(sampleMessages, sampleMeta);
    assert.ok(html.startsWith('<!doctype html>'));
    assert.ok(html.includes('<html lang="en">'));
    assert.ok(html.includes('<title>Demo Session</title>'));
    assert.ok(html.includes('</html>'));
  });

  it('escapes HTML-unsafe characters in all user-provided fields', () => {
    const hostile = toHtml(
      [{ role: 'user', text: '<script>alert(1)</script>', timestamp: '2026-04-23T00:00:00Z' }],
      { sessionName: '<b>name</b>', projectPath: '/a & b', createdAt: 'x<y' },
    );
    assert.ok(!hostile.includes('<script>'), 'script tag not echoed raw');
    assert.ok(hostile.includes('&lt;script&gt;alert(1)&lt;/script&gt;'), 'text escaped');
    assert.ok(hostile.includes('&lt;b&gt;name&lt;/b&gt;'), 'title escaped');
    assert.ok(hostile.includes('/a &amp; b'), 'ampersand escaped');
    assert.ok(hostile.includes('x&lt;y'), 'lt escaped in createdAt');
  });

  it('uses CSS white-space: pre-wrap so copy-paste preserves newlines', () => {
    const html = toHtml([{ role: 'user', text: 'line1\nline2' }], {});
    assert.ok(html.includes('white-space: pre-wrap'));
    // Text should be rendered literally inside the body div (no <br>).
    assert.ok(html.includes('line1\nline2'));
  });

  it('distinguishes user and assistant messages via CSS class', () => {
    const html = toHtml(sampleMessages, sampleMeta);
    assert.ok(html.includes('class="msg msg-user"'));
    assert.ok(html.includes('class="msg msg-assistant"'));
  });

  it('renders assistant model name inside a .model span', () => {
    const html = toHtml(sampleMessages, sampleMeta);
    assert.ok(html.includes('<span class="model">claude-opus-4-7</span>'));
  });
});
