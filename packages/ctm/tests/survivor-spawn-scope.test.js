'use strict';
// @test-inputs: ../lib/session-host-adapters.js ../lib/session-host-helpers.js ../lib/session-host-manager.js ../lib/oauth-proxy-supervisor.js ../../agent/lib/mcp-gateway-client.js ../../agent/lib/mcp-gateway-client/

// Enforcement: every survivor spawn (detached + unref) in the listed files must be
// followed, in the same function, by a move into its own systemd scope. Fails closed when a function is renamed.
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { readLogicalSource } = require('./helpers/source-slice');
const path = require('node:path');
const { resolveRepoRoot } = require('@memda/shared/repo-root');

// Repo root by marker walk (packages/shared/repo-root.js), never a hand-counted `__dirname` depth: the walk
// works in the tools layout and in the oss export, where this file moves to packages/ctm/tests/.
// `SITES[].file` is repo-root-relative, so the memda half comes from REPO_ROOT too.
const REPO_ROOT = resolveRepoRoot(__dirname);

const SITES = [
  { file: 'packages/ctm/lib/session-host-adapters.js', fn: '_startDedicated', spawn: /fork\(/ },
  { file: 'packages/ctm/lib/session-host-manager.js', fn: '_ensurePool', spawn: /fork\(/ },
  { file: 'packages/ctm/lib/oauth-proxy-supervisor.js', fn: '_spawnFresh', spawn: /spawn\(/ },
  // The MCP gateway is a survivor too. `unref: false`
  // because it is an IPC child (fork + 'ipc'), never unref'd — so the
  // "move comes after the spawn" anchor is the spawn call itself, and the
  // scope move sits between the fork and the ready wait.
  { file: 'packages/agent/lib/mcp-gateway-client.js', fn: '_spawn', spawn: /forkImpl\(/, unref: false },
];
const MOVE = /moveToOwnScope\(|_startScopeMove\(/;

// Source of the function whose header starts at `name(` at 0-2 spaces of indent plus optional "function"/"async".
function functionBody(src, name) {
  const re = new RegExp(`^[ \\t]*(?:async\\s+)?(?:function\\s+)?${name}\\s*\\([^)]*\\)\\s*\\{`, 'm');
  const m = re.exec(src);
  if (!m) return null;
  let depth = 0;
  for (let i = m.index + m[0].length - 1; i < src.length; i++) {
    if (src[i] === '{') depth++;
    else if (src[i] === '}' && --depth === 0) return src.slice(m.index, i + 1);
  }
  return null;
}

function violations(read) {
  const out = [];
  for (const site of SITES) {
    const src = read(site.file);
    const body = functionBody(src, site.fn);
    if (body === null) { out.push(`${site.file}: function ${site.fn} not found (stale lint)`); continue; }
    const spawnAt = body.search(site.spawn);
    // Default anchor: the `.unref()` that follows a detached spawn (session
    // hosts / OAuth proxy). `unref: false` sites are IPC children that are
    // never unref'd, so the spawn match itself is the anchor.
    const anchorAt = site.unref === false ? spawnAt : body.indexOf('.unref()');
    if (spawnAt < 0 || anchorAt < spawnAt) { out.push(`${site.file}: ${site.fn} no longer has spawn + unref (stale lint)`); continue; }
    const after = body.slice(anchorAt);
    if (!MOVE.test(after)) out.push(`${site.file}: ${site.fn} spawns a survivor without moveToOwnScope after unref()`);
  }
  return out;
}

const readReal = (f) => readLogicalSource(path.join(REPO_ROOT, f));

describe('survivor-spawn-scope lint', () => {
  it('every survivor spawn site moves the child into its own scope', () => {
    assert.deepEqual(violations(readReal), []);
  });

  it('fails when the move is removed from the pool site, and when a function disappears', () => {
    const stripped = (f) => {
      const src = readReal(f);
      if (f !== 'packages/ctm/lib/session-host-manager.js') return src;
      const body = functionBody(src, '_ensurePool');
      return src.replace(body, body.replace(/_startScopeMove\(/g, 'noop('));
    };
    const v = violations(stripped);
    assert.equal(v.length, 1);
    assert.match(v[0], /_ensurePool spawns a survivor without moveToOwnScope/);
    const renamed = violations((f) => readReal(f).replace(/_spawnFresh/g, '_spawnOther'));
    assert.ok(renamed.some((x) => /_spawnFresh not found/.test(x)));
  });

  it('negative: stripping the scope move from the gateway _spawn yields exactly one violation', () => {
    const gateway = 'packages/agent/lib/mcp-gateway-client.js';
    const src = readReal(gateway);
    const body = functionBody(src, '_spawn');
    assert.ok(body, 'the gateway _spawn function must be found');
    const stripped = src.replace(body, body.replace(/moveToOwnScope\(/g, 'noop('));
    const v = violations((f) => (f === gateway ? stripped : readReal(f)));
    assert.equal(v.length, 1);
    assert.match(v[0], /_spawn spawns a survivor without moveToOwnScope/);
  });
});
