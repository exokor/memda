'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  bracketedPastePayload,
  providerAcceptsImagePathPaste,
  providerExplicitReferencePastePayload,
  providerPathPastePayload,
  providerPathReferenceText,
  providerPromptMarker,
  quoteProviderPath,
} = require('../lib/terminal-image-transport');

test('provider image transport uses bracketed paste and shell-safe quoting without control-byte injection', () => {
  assert.equal(providerPathPastePayload('/tmp/image.png'), '\x1b[200~/tmp/image.png\x1b[201~');
  assert.equal(providerPathPastePayload("/tmp/a user's image.png"), "\x1b[200~'/tmp/a user'\\''s image.png'\x1b[201~");
  assert.equal(providerPathPastePayload('/tmp/a\x1b[2J.png').includes('\x1b[2J'), false);
});

test('path reference mode preserves the legacy visible reference text without native image paste markers', () => {
  assert.equal(
    providerPathReferenceText('/tmp/image with space.png'),
    ' [Attached image: "/tmp/image with space.png"] ',
  );
  assert.equal(providerPathReferenceText('/tmp/a\u001b[2J.png').includes('\u001b'), false);
});

test('shared transport owns provider capability, prompt marker, quoting, and paste wrapping', () => {
  assert.equal(providerAcceptsImagePathPaste('claude'), true);
  assert.equal(providerAcceptsImagePathPaste('codex'), true);
  assert.equal(providerAcceptsImagePathPaste('shell'), false);
  assert.deepEqual(providerPromptMarker('claude', '❯ hello'), { contentStart: 2 });
  assert.deepEqual(providerPromptMarker('codex', '› hello'), { contentStart: 2 });
  assert.equal(providerPromptMarker('claude', '> fake prompt'), null);
  assert.equal(quoteProviderPath('/tmp/image.png'), '/tmp/image.png');
  assert.equal(quoteProviderPath('/tmp/image with space.png'), "'/tmp/image with space.png'");
  assert.equal(bracketedPastePayload('hello\x1b[2J'), '\x1b[200~hello[2J\x1b[201~');
});

test('explicit reference transport accepts only bounded absolute image paths', () => {
  assert.equal(providerExplicitReferencePastePayload('/tmp/image.png'), '\x1b[200~/tmp/image.png\x1b[201~');
  assert.throws(() => providerExplicitReferencePastePayload('relative.png'));
  assert.throws(() => providerExplicitReferencePastePayload('/tmp/not-an-image.txt'));
  assert.throws(() => providerExplicitReferencePastePayload('/tmp/image.png\nignored'));
});

// The path is
// absolute in the flavor of the session's machine, and a win32 shell quotes with double quotes.
test('POSIX quoting and absolute-path acceptance are byte-identical (flavor omitted or posix)', () => {
  assert.equal(quoteProviderPath('/tmp/image.png'), '/tmp/image.png');
  assert.equal(quoteProviderPath('/tmp/image with space.png'), "'/tmp/image with space.png'");
  assert.equal(providerPathPastePayload('/tmp/image.png', 'posix'), '\x1b[200~/tmp/image.png\x1b[201~');
  assert.equal(providerExplicitReferencePastePayload('/tmp/image.png', 'posix'), '\x1b[200~/tmp/image.png\x1b[201~');
  assert.throws(() => providerExplicitReferencePastePayload('/tmp/image.png\nignored', 'posix'));
  // A Windows drive path is NOT absolute in posix, so the default flavor still refuses it.
  assert.throws(() => providerExplicitReferencePastePayload('C:\\work\\c.png'));
});

test('win32 flavor double-quotes only when needed and escapes an inner double quote', () => {
  assert.equal(quoteProviderPath('C:\\a b\\c.png', 'win32'), '"C:\\a b\\c.png"');
  assert.equal(quoteProviderPath('C:\\work\\c.png', 'win32'), 'C:\\work\\c.png');
  assert.equal(quoteProviderPath("C:\\example's\\c.png", 'win32'), '"C:\\example\'s\\c.png"');
  assert.equal(quoteProviderPath('C:\\a"b\\c.png', 'win32'), '"C:\\a\\"b\\c.png"');
});

test('win32 flavor accepts a drive path and a UNC path, and still rejects a relative one', () => {
  assert.equal(providerExplicitReferencePastePayload('C:\\work\\c.png', 'win32'), '\x1b[200~C:\\work\\c.png\x1b[201~');
  assert.equal(providerExplicitReferencePastePayload('C:/work/c.png', 'win32'), '\x1b[200~C:/work/c.png\x1b[201~');
  assert.equal(providerExplicitReferencePastePayload('\\\\server\\share\\c.png', 'win32'), '\x1b[200~\\\\server\\share\\c.png\x1b[201~');
  assert.equal(providerExplicitReferencePastePayload('C:\\a b\\c.png', 'win32'), '\x1b[200~"C:\\a b\\c.png"\x1b[201~');
  assert.throws(() => providerExplicitReferencePastePayload('relative.png', 'win32'));
  assert.throws(() => providerExplicitReferencePastePayload('C:\\work\\not-an-image.txt', 'win32'));
});
