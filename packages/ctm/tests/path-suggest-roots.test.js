'use strict';

// /api/path-suggest must not be an arbitrary-directory
// lister for an authenticated caller. The allowed roots are HOME plus every
// registered project root; anything else answers with empty entries (and
// typedExists=false) unless the owner explicitly asked to browse elsewhere
// (`browse=1`), which the picker sends only on a user action.
//
// The sink is the filesystem access, so these tests drive the real sink with an
// injected roots list and a real (mkdtemp'd) tree — no in-tree writes, no
// network, no server. Both layers are covered: lib/path-suggest.suggestPaths (the
// pure guarded listing) and server/parts/16-recent-session.apiPathSuggest (the
// query-string/route contract).

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const pathSuggest = require('../lib/path-suggest');
const recentSession = require('../server/parts/16-recent-session');
const S = require('../server/state');

const OPENERS = [];

function makeTmpDir(tag) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), tag));
  OPENERS.push(dir);
  return dir;
}

test.after(() => {
  for (const dir of OPENERS.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

// --- an HMAC-free fixture tree: home/ and project/ are siblings, outside/ is a
// --- third sibling that nothing is allowed to reach except via browse=1.
function buildTree() {
  const base = makeTmpDir('path-suggest-roots-');
  const home = path.join(base, 'home');
  const project = path.join(base, 'project');
  const outside = path.join(base, 'outside');
  fs.mkdirSync(path.join(home, 'home-child'), { recursive: true });
  fs.mkdirSync(path.join(project, 'project-child', 'nested'), { recursive: true });
  fs.mkdirSync(path.join(outside, 'secret-child'), { recursive: true });
  return { base, home, project, outside };
}

function fakeRes() {
  const chunks = [];
  return {
    statusCode: null,
    writeHead(status) { this.statusCode = status; },
    end(payload) { chunks.push(payload == null ? '' : String(payload)); },
    json() { return JSON.parse(chunks.join('')); },
  };
}

async function fetchSuggest(home, roots, query, options = {}) {
  const params = new URLSearchParams({ q: query });
  if (options.browse) params.set('browse', '1');
  const url = new URL(`http://localhost/api/path-suggest?${params.toString()}`);
  const res = fakeRes();
  await recentSession.apiPathSuggest({ method: 'GET' }, res, url, { roots, projectPaths: [] });
  assert.equal(res.statusCode, 200);
  return res.json();
}

test.before(() => { S.serverConfig = { ...(S.serverConfig || {}), HOME: '' }; });

test('segment containment: /srv/u2 is not inside /srv/u', () => {
  assert.equal(pathSuggest.isPathInside('/srv/u', '/srv/u2'), false);
  assert.equal(pathSuggest.isPathInside('/srv/u', '/srv/u/sub'), true);
  assert.equal(pathSuggest.isPathInside('/srv/u', '/srv/u'), true);
  assert.equal(pathSuggest.isPathInside('/srv/u', '/srv/u/../u2'), false);
  assert.equal(pathSuggest.isWithinAnyRoot('/srv/u2', ['/srv/u']), false);
});

test('a directory under a project root is listed', async () => {
  const { home, project } = buildTree();
  S.serverConfig.HOME = home;
  const roots = pathSuggest.normalizeRoots([home, project], (p) => { try { return fs.realpathSync(p); } catch { return null; } });
  const body = await fetchSuggest(home, roots, `${project}/`);
  assert.equal(body.outside_roots, false);
  assert.equal(body.parentExists, true);
  assert.deepEqual(body.entries.map((e) => e.name), ['project-child']);
  assert.equal(body.entries[0].path, path.join(project, 'project-child'));
});

test('a directory under HOME is listed', async () => {
  const { home, project } = buildTree();
  S.serverConfig.HOME = home;
  const roots = [fs.realpathSync(home), fs.realpathSync(project)];
  const body = await fetchSuggest(home, roots, `${home}/`);
  assert.equal(body.outside_roots, false);
  assert.deepEqual(body.entries.map((e) => e.name), ['home-child']);
});

test('q=/etc/ is refused: empty entries, typedExists=false, outside_roots', async () => {
  const { home, project } = buildTree();
  S.serverConfig.HOME = home;
  const roots = [fs.realpathSync(home), fs.realpathSync(project)];
  const body = await fetchSuggest(home, roots, '/etc/');
  assert.deepEqual(body.entries, []);
  assert.equal(body.typedExists, false);
  assert.equal(body.parentExists, false);
  assert.equal(body.outside_roots, true);
});

test('q=<HOME>/../ (the parent of home) is refused', async () => {
  const { home, project } = buildTree();
  S.serverConfig.HOME = home;
  const roots = [fs.realpathSync(home), fs.realpathSync(project)];
  const body = await fetchSuggest(home, roots, `${home}/../`);
  assert.deepEqual(body.entries, []);
  assert.equal(body.typedExists, false);
  assert.equal(body.outside_roots, true);
});

test('a symlink under HOME pointing outside the roots is refused, and never probed', async () => {
  const { home, project, outside } = buildTree();
  S.serverConfig.HOME = home;
  fs.symlinkSync(outside, path.join(home, 'escape-link'));
  const roots = [fs.realpathSync(home), fs.realpathSync(project)];

  // "~/escape-link/" — the dir itself resolves outside every root.
  const listed = await fetchSuggest(home, roots, `${home}/escape-link/`);
  assert.deepEqual(listed.entries, []);
  assert.equal(listed.parentExists, false);
  assert.equal(listed.outside_roots, true);

  // The typed-path probe ("do I open it or create it?") is refused too.
  const typed = await fetchSuggest(home, roots, `${home}/escape-link`);
  assert.equal(typed.typedExists, false);
  assert.equal(typed.outside_roots, true);

  // A typed path BELOW the escaping symlink resolves through its nearest existing
  // ancestor (the symlink) and is refused just the same.
  const below = await fetchSuggest(home, roots, `${home}/escape-link/secret-child`);
  assert.equal(below.typedExists, false);
  assert.equal(below.outside_roots, true);
});

test('the escaping symlink is not offered as an entry under HOME', async () => {
  const { home, project, outside } = buildTree();
  S.serverConfig.HOME = home;
  fs.symlinkSync(outside, path.join(home, 'escape-link'));
  const roots = [fs.realpathSync(home), fs.realpathSync(project)];
  const body = await fetchSuggest(home, roots, `${home}/`);
  assert.deepEqual(body.entries.map((e) => e.name), ['home-child']);
  // The query is a directory, not an outside path, so no outside_roots flag.
  assert.equal(body.outside_roots, false);
});

test('browse=1 lists the same outside path (explicit owner action)', async () => {
  const { home, project, outside } = buildTree();
  S.serverConfig.HOME = home;
  fs.symlinkSync(outside, path.join(home, 'escape-link'));
  const roots = [fs.realpathSync(home), fs.realpathSync(project)];

  const linked = await fetchSuggest(home, roots, `${home}/escape-link/`, { browse: true });
  assert.equal(linked.outside_roots, false);
  assert.deepEqual(linked.entries.map((e) => e.name), ['secret-child']);

  const etc = await fetchSuggest(home, roots, '/etc/', { browse: true });
  assert.equal(etc.outside_roots, false);
  assert.equal(etc.parentExists, true);
});

test('suggestPaths: roots=null is the browse-elsewhere "no limit" contract', () => {
  const { home, project } = buildTree();
  const verdict = pathSuggest.pathWithinRoots('/etc', null, () => null);
  assert.equal(verdict.allowed, true);
  const realpath = (p) => { try { return fs.realpathSync(p); } catch { return null; } };
  const body = pathSuggest.suggestPaths({ query: `${project}/`, home, roots: null, realpath, fs });
  assert.deepEqual(body.entries.map((e) => e.name), ['project-child']);
});

test('a yet-to-exist path under a root still gets a verdict from its nearest existing ancestor', () => {
  const { home } = buildTree();
  const realpath = (p) => { try { return fs.realpathSync(p); } catch { return null; } };
  const inside = pathSuggest.pathWithinRoots(path.join(home, 'brand-new', 'deeper'), [fs.realpathSync(home)], realpath);
  assert.equal(inside.allowed, true);
  const outside = pathSuggest.pathWithinRoots('/etc/brand-new', [fs.realpathSync(home)], realpath);
  assert.equal(outside.allowed, false);
});

test('suggestPaths: an EMPTY roots list fails closed (only roots=null lifts the limit)', () => {
  const realpath = (p) => { try { return fs.realpathSync(p); } catch { return null; } };
  assert.equal(pathSuggest.pathWithinRoots(os.tmpdir(), [], realpath).allowed, false);
  const body = pathSuggest.suggestPaths({ query: `${os.tmpdir()}/`, home: os.tmpdir(), roots: [], realpath, fs });
  assert.deepEqual(body.entries, []);
  assert.equal(body.typedExists, false);
  assert.equal(body.outside_roots, true);
});
