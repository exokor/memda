'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('zlib');

const desktop = require('../lib/claude-desktop-sessions');
const { getAllSessionFiles, parseSessionFile } = require('../session-utils');

const SESSION_ID = '11111111-2222-4333-8444-555555555555';

function makeConversation() {
  return {
    uuid: SESSION_ID,
    name: 'Desktop cache test',
    summary: 'A short Desktop summary',
    model: 'claude-sonnet-4-6',
    created_at: '2026-04-20T10:00:00.000Z',
    updated_at: '2026-04-20T10:01:00.000Z',
    chat_messages: [
      {
        uuid: 'm1',
        sender: 'human',
        text: 'Please explain the cache format in practical terms.',
        index: 0,
        created_at: '2026-04-20T10:00:00.000Z',
      },
      {
        uuid: 'm2',
        sender: 'assistant',
        text: 'The Desktop app keeps recent metadata and may cache full JSON responses.',
        index: 1,
        created_at: '2026-04-20T10:01:00.000Z',
      },
    ],
  };
}

function writeCacheConversation(appDir, conversation) {
  const cacheDir = path.join(appDir, 'Cache', 'Cache_Data');
  fs.mkdirSync(cacheDir, { recursive: true });
  const url = `https://claude.ai/api/organizations/00000000-0000-4000-8000-000000000000/chat_conversations/${conversation.uuid}?tree=True&rendering_mode=messages`;
  const body = Buffer.from(JSON.stringify(conversation));
  const payload = typeof zlib.zstdCompressSync === 'function' ? zlib.zstdCompressSync(body) : body;
  const headers = typeof zlib.zstdCompressSync === 'function'
    ? `${url}\0HTTP/1.1 200\0content-type:application/json\0content-encoding:zstd\0\0`
    : `${url}\0HTTP/1.1 200\0content-type:application/json\0\0`;
  fs.writeFileSync(path.join(cacheDir, 'desktop-cache_0'), Buffer.concat([Buffer.from(headers, 'latin1'), payload]));
}

test('parses Claude Desktop conversation lists from React Query cache text', () => {
  const query = {
    state: {
      data: {
        data: [{
          uuid: SESSION_ID,
          name: 'Desktop list item',
          summary: 'Metadata only',
          model: 'claude-sonnet-4-6',
          created_at: '2026-04-20T10:00:00.000Z',
          updated_at: '2026-04-20T10:01:00.000Z',
        }],
        has_more: false,
      },
    },
    queryKey: ['chat_conversation_list', { orgUuid: '00000000-0000-4000-8000-000000000000' }, { limit: 30, starred: false }],
    queryHash: 'hash',
  };
  const sessions = desktop._private.parseConversationListsFromReactQueryText(JSON.stringify({ clientState: { queries: [query] } }));
  assert.equal(sessions.length, 1);
  assert.equal(sessions[0].uuid, SESSION_ID);
  assert.equal(sessions[0].title, 'Desktop list item');
});

test('extracts a full Claude Desktop conversation from Chromium HTTP cache', () => {
  const conversation = makeConversation();
  const body = Buffer.from(JSON.stringify(conversation));
  const payload = typeof zlib.zstdCompressSync === 'function' ? zlib.zstdCompressSync(body) : body;
  const headers = typeof zlib.zstdCompressSync === 'function'
    ? 'https://claude.ai/api/organizations/org/chat_conversations/id?tree=True\0content-encoding:zstd\0\0'
    : 'https://claude.ai/api/organizations/org/chat_conversations/id?tree=True\0\0';
  const parsed = desktop._private.extractJsonFromCacheBuffer(Buffer.concat([Buffer.from(headers, 'latin1'), payload]));
  const normalized = desktop._private.normalizeConversationObject(parsed);
  assert.equal(normalized.uuid, SESSION_ID);
  assert.equal(normalized.messages.length, 2);
  assert.equal(normalized.messages[0].role, 'user');
  assert.equal(normalized.messages[1].role, 'assistant');
});

// Regression: scanSessions() scans the Electron HTTP cache synchronously on the main thread every
// CACHE_TTL_MS. A per-file memo keyed on
// (size, mtimeMs) must make the steady-state re-scan stat-only: no re-open, no re-read, no
// re-decompress of files that have not changed — while returning byte-identical sessions.
test('listSessions memoizes unchanged cache files and re-reads touched ones', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-claude-desktop-memo-'));
  const prev = process.env.CLAUDE_DESKTOP_APP_SUPPORT_DIR;
  const realOpenSync = fs.openSync;
  const realReadFileSync = fs.readFileSync;
  const cacheDir = path.join(tmp, 'Cache', 'Cache_Data');

  // Observe cache-dir I/O performed *inside* scanSessions(). Node's public sync fs helpers all
  // delegate to each other's public exports (fs.writeFileSync and fs.readFileSync both call
  // fs.openSync), so raw per-syscall counts conflate head-probes with full reads and would even
  // count this test's own setup writes. Two unambiguous metrics instead:
  //   `touched`   - the set of cache files opened at all (the thing the memo must eliminate)
  //   `fullReads` - readFileSync by path (the expensive read + snappy/zstd decompress + parse)
  // Both are gated on `counting` so only the scan itself is measured.
  let counting = false;
  let touched = new Set();
  let fullReads = 0;
  const underCacheDir = p => counting && typeof p === 'string' && p.startsWith(cacheDir);

  fs.openSync = (p, ...rest) => {
    if (underCacheDir(p)) touched.add(p);
    return realOpenSync(p, ...rest);
  };
  fs.readFileSync = (p, ...rest) => {
    if (underCacheDir(p)) fullReads++;
    return realReadFileSync(p, ...rest);
  };

  // Re-scan the dir for real (force:true bypasses the TTL cache) while observing cache-dir I/O.
  const scan = () => {
    touched = new Set();
    fullReads = 0;
    counting = true;
    try { return desktop.scanSessions({ force: true }); } finally { counting = false; }
  };

  try {
    process.env.CLAUDE_DESKTOP_APP_SUPPORT_DIR = tmp;
    writeCacheConversation(tmp, makeConversation());
    // Decoys: non-matching cache files are the ~99% case and must also stop being re-opened.
    fs.writeFileSync(path.join(cacheDir, 'decoy_0'), Buffer.alloc(8192, 0x41));
    fs.writeFileSync(path.join(cacheDir, 'decoy_1'), Buffer.from('https://example.com/nope\0\0{}', 'latin1'));

    // Pass 1: cold. Every file gets opened + head-probed; the matching one gets a full read.
    const cold = scan();
    assert.equal(cold.length, 1, 'expected the one cached Desktop conversation');
    assert.equal(cold[0].uuid, SESSION_ID);
    assert.equal(cold[0].messages.length, 2);
    assert.equal(touched.size, 3, 'cold pass should open all 3 cache files');
    assert.equal(fullReads, 1, 'cold pass should fully read only the marker-matching file');

    // Pass 2: warm. This is a genuine re-scan of the dir, but nothing on disk changed, so the
    // memo must serve it with ZERO file I/O. This is the assertion that pins the fix: before the
    // memo, this pass redid every open + head-probe + decompress for every cache file.
    const warm = scan();
    assert.equal(touched.size, 0, 'warm re-scan must not re-open unchanged cache files');
    assert.equal(fullReads, 0, 'warm re-scan must not re-read unchanged cache files');
    assert.deepEqual(warm, cold, 'memoized re-scan must return identical sessions');

    // Pass 3: touch the conversation file (new content => new size + mtime). It MUST be re-read,
    // and the fresh content must win — a memo that never invalidates is just a stale cache.
    const updated = makeConversation();
    updated.name = 'Desktop cache test (edited)';
    updated.updated_at = '2026-04-20T11:30:00.000Z';
    updated.chat_messages.push({
      uuid: 'm3',
      sender: 'human',
      text: 'A follow-up question that only exists after the file was touched.',
      index: 2,
      created_at: '2026-04-20T11:30:00.000Z',
    });
    writeCacheConversation(tmp, updated);
    fs.utimesSync(path.join(cacheDir, 'desktop-cache_0'), new Date(), new Date(Date.now() + 2000));

    const after = scan();
    assert.deepEqual([...touched], [path.join(cacheDir, 'desktop-cache_0')], 'only the touched file should be re-opened');
    assert.equal(fullReads, 1, 'the touched file should be fully re-read');
    assert.equal(after.length, 1);
    assert.equal(after[0].title, 'Desktop cache test (edited)', 'touched file must produce fresh content');
    assert.equal(after[0].messages.length, 3, 'touched file must pick up the new message');

    // Pass 4: deleting a file must drop it from the memo and from the results (bounded memo).
    fs.rmSync(path.join(cacheDir, 'desktop-cache_0'));
    const gone = scan();
    assert.equal(gone.length, 0, 'removed cache file must drop its session');
    assert.equal(touched.size, 0, 'the two unchanged decoys must still be served from the memo');
  } finally {
    fs.openSync = realOpenSync;
    fs.readFileSync = realReadFileSync;
    if (prev == null) delete process.env.CLAUDE_DESKTOP_APP_SUPPORT_DIR;
    else process.env.CLAUDE_DESKTOP_APP_SUPPORT_DIR = prev;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('session-utils exposes Claude Desktop cached sessions as read-only history', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-claude-desktop-'));
  const prev = process.env.CLAUDE_DESKTOP_APP_SUPPORT_DIR;
  try {
    process.env.CLAUDE_DESKTOP_APP_SUPPORT_DIR = tmp;
    writeCacheConversation(tmp, makeConversation());
    const scanned = desktop.scanSessions({ force: true });
    desktop.installPublishedSnapshot({ generation: 1, sessions: scanned });
    const entry = getAllSessionFiles().find(f => f.projectEntry === desktop.DESKTOP_PROJECT_ENTRY && f.sessionId === SESSION_ID);
    assert.ok(entry, 'expected Desktop session entry');
    const parsed = parseSessionFile(entry.filePath, entry.projectPath, entry.projectEntry);
    assert.equal(parsed.agent, desktop.DESKTOP_AGENT);
    assert.equal(parsed.sessionId, SESSION_ID);
    assert.equal(parsed.userMsgCount, 1);
    assert.match(parsed.firstMessage, /cache format/);
  } finally {
    desktop.clearPublishedSnapshot();
    if (prev == null) delete process.env.CLAUDE_DESKTOP_APP_SUPPORT_DIR;
    else process.env.CLAUDE_DESKTOP_APP_SUPPORT_DIR = prev;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
