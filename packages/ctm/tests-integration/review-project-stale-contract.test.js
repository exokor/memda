'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const api = require('../api-reviews');

function projectMainFunction(name, deps) {
  const source = require('../tests/helpers/source-slice').readLogicalSource('packages/ctm/server.js');
  const text = require('../tests/helpers/source-slice').extractFunctionSource(source, name).text;
  return new Function(...Object.keys(deps), `${text}\nreturn ${name};`)(...Object.values(deps));
}

test('rules listing prepares project paths off-thread before output and preserves global/user/root/dot order', async () => {
  const calls = [];
  let syncDecode = 0;
  const deps = {
    path, serverConfig: { HOME: '/home/example-user' }, readClaudeProjectEntries: () => ['entry', 'orphan'],
    fs: { existsSync: (p) => p !== '/missing' && p !== '/home/example-user/.claude/projects/entry/CLAUDE.md', statSync: () => ({ isDirectory: () => true }) },
    decodeProjectEntry: () => { syncDecode += 1; return '/work'; },
    _mainTranscriptReads: { prepareProjectEntries: async (items) => { calls.push(items); return [
      { projectEntry: 'entry', projectPath: '/work' }, { projectEntry: 'orphan', projectPath: '/missing' },
    ]; } },
  };
  const res = { writeHead(status) { this.status = status; }, end(body) { this.body = JSON.parse(body); } };
  await projectMainFunction('apiListRules', deps)({}, res);
  assert.equal(syncDecode, 0, 'no main transcript-backed project decoder');
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].map((item) => item.projectEntry), ['entry', 'orphan']);
  assert.equal(res.status, 200);
  assert.deepEqual(res.body.map((rule) => rule.type), ['global', 'project-user', 'project-root', 'project-dot']);
  assert.equal(res.body[1].exists, false);
  assert.equal(res.body[1].projectPath, '/work');
});

test('rules listing returns503 when project preparation is unknown, not an empty success response', async () => {
  const deps = { path, serverConfig: { HOME: '/home' }, readClaudeProjectEntries: () => ['entry'],
    fs: { existsSync: () => true, statSync: () => ({ isDirectory: () => true }) }, decodeProjectEntry: () => '/work',
    _mainTranscriptReads: { prepareProjectEntries: async () => { throw Object.assign(new Error('worker unavailable'), { code: 'READ_POOL_UNAVAILABLE', statusCode: 503 }); } } };
  const res = { writeHead(status) { this.status = status; }, end(body) { this.body = JSON.parse(body); } };
  await projectMainFunction('apiListRules', deps)({}, res);
  assert.equal(res.status, 503);
  assert.equal(Array.isArray(res.body), false);
});

test('review projects use16-item display-profile batches, preserve DB titles/grouping and mark failed observations stale', async () => {
  const files = Array.from({ length: 18 }, (_, i) => ({ filePath: `/f-${i}`, projectPath: '/work', projectEntry: 'entry' }));
  const batches = [];
  let mainParses = 0;
  const parsed = (filePath) => ({ sessionId: filePath.slice(1), cwd: '/work', projectEntry: 'entry', firstMessage: 'Prompt',
    isEmpty: false, title: 'Provider', modifiedAt: '2026-01-01T00:00:00Z', fileModifiedAt: '2026-01-01T00:00:00Z', gitBranch: 'main' });
  const deps = {
    getAllSessionFilesAsyncOnMain: async () => files,
    parseSessionFile: (filePath) => { mainParses += 1; return parsed(filePath); },
    _parseSessionMetaBatchOffThread: async (items, options) => {
      batches.push({ items, options });
      return items.map((item) => item.filePath === '/f-17' ? { filePath: item.filePath, error: 'unavailable' }
        : { filePath: item.filePath, parsed: parsed(item.filePath) });
    },
    _reviewProjectsYield: async () => {}, _recentSessionRowsMapCache: { map: { 'f-0': { title: 'User rename', user_renamed: 1 } }, at: Date.now() },
    _RECENT_SESSIONS_CACHE_TTL: 100000, _scheduleRecentSessionsRebuild: () => {},
    sessionEmpty: { applyRecentSessionEmptyState: () => {} }, sessions: new Map([['f-0', {}]]), isCtmInternalSession: () => false,
  };
  const result = await projectMainFunction('_buildReviewProjectBaseEntries', deps)();
  assert.equal(mainParses, 0);
  assert.deepEqual(batches.map((batch) => batch.items.length), [16, 2]);
  assert.equal(batches.every((batch) => batch.options.metadataProfile === 'display'), true);
  assert.equal(result.stale, true);
  assert.equal(result.entries[0].sessions.length, 17, 'successful rows survive partial worker failure');
  assert.equal(result.entries[0].sessions.find((s) => s.id === 'f-0').label, 'User rename');
  assert.equal(result.entries[0].sessions.find((s) => s.id === 'f-0').active, true);
});

function callTrackedProjects() {
  return new Promise((resolve) => {
    const res = {
      status: 0,
      headers: {},
      writeHead(status, headers) {
        this.status = status;
        this.headers = headers || {};
      },
      end(body) {
        resolve({
          status: this.status,
          headers: this.headers,
          body: JSON.parse(String(body || '{}')),
        });
      },
    };
    api.handleReviewApi(
      { method: 'GET' },
      res,
      new URL('http://localhost/api/reviews/tracked-projects'),
    );
  });
}

test('tracked-projects preserves the server stale marker', async () => {
  const original = api._getTrackedProjects;
  api._getTrackedProjects = async () => ({
    projects: [{ path: '/tmp/example', name: 'example' }],
    scan: { running: false },
    stale: true,
  });
  try {
    const response = await callTrackedProjects();
    assert.equal(response.status, 200);
    assert.equal(response.body.stale, true);
    assert.equal(response.body.projects.length, 1);
  } finally {
    api._getTrackedProjects = original;
  }
});

test('review project discovery marks failed title reads stale instead of publishing them fresh', () => {
  // A later change replaced the transcript-walk
  // cache (`_reviewProjectsCache`) with the DB-backed review_repos registry — the session-title
  // read failure this test guards still degrades to `stale`, but now through
  // lib/review-repo-registry.js's discover() (fed by _getReviewProjectSessionRows, unchanged
  // below) and api-reviews.js's tracked-projects route, not through the deleted cache object.
  const server = require('../tests/helpers/source-slice').readLogicalSource('packages/ctm/server.js');
  const apiReviews = fs.readFileSync(path.resolve(__dirname, '..', 'api-reviews.js'), 'utf8');
  const reviews = fs.readFileSync(path.resolve(__dirname, '..', 'public', 'js', 'reviews.js'), 'utf8');
  assert.match(server, /onFail: \(\) => \(\{ rows: \[\], providerChildMappings: \[\], stale: true \}\)/);
  assert.match(apiReviews, /const stale = Boolean\(result && result\.stale\)/);
  assert.match(reviews, /projectChooserState\.stale = Boolean\(data\.stale\)/);
  assert.match(reviews, /Session titles unavailable/);
});
