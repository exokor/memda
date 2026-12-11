'use strict';

// One owner per HOME: only the instance whose code root is registered as the `memda` bridge (or
// when the entry is absent) may rewrite client configs / migrate the gateway. Hermetic: temp HOME
// only, injected readers/dependencies, no real ~/.claude.json or ~/.codex is read.

const { test, describe, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { evaluateMcpClientOwnership, getMcpClientOwnership, _resetForTests } = require('../lib/mcp-client-ownership');

const OWN_URL = 'http://localhost:7701/mcp';

// OWN is compared by realpath (falling back to the lexical path), so it need not exist. A registered
// script that is not ours is foreign WHEN IT EXISTS on disk; a `memda-mcp-stdio.js` script that does
// not exist is a deleted install and is adopted.
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-own-'));
const OWN = path.join(dir, 'code', 'a', 'packages', 'agent', 'bin', 'memda-mcp-stdio.js');
const OTHER = path.join(dir, 'code', 'b', 'packages', 'agent', 'bin', 'memda-mcp-stdio.js');
fs.mkdirSync(path.dirname(OTHER), { recursive: true });
fs.writeFileSync(OTHER, '// foreign bridge\n');
const GONE = path.join(dir, 'code', 'removed', 'packages', 'agent', 'bin', 'memda-mcp-stdio.js');
after(() => { fs.rmSync(dir, { recursive: true, force: true }); });

function reader(files) {
  return (file) => {
    const rel = path.relative(dir, file);
    if (!(rel in files)) { const e = new Error('nope'); e.code = 'ENOENT'; throw e; }
    return files[rel];
  };
}
const evalWith = (files, extra) => evaluateMcpClientOwnership({
  homeDir: dir, readFile: reader(files), ownScript: OWN, ownHttpUrl: OWN_URL, ...extra,
});
const claude = (entry) => JSON.stringify({ mcpServers: entry === undefined ? {} : { 'memda': entry } });

describe('evaluateMcpClientOwnership', () => {
  test('no config files, or no memda entry: owner', () => {
    assert.equal(evalWith({}).owner, true);
    assert.equal(evalWith({ '.claude.json': claude(undefined) }).owner, true);
    assert.equal(evalWith({ '.claude.json': '' }).owner, true);
  });

  test('stdio entry at this code root: owner; at another root: not owner with the path', () => {
    assert.equal(evalWith({ '.claude.json': claude({ type: 'stdio', command: 'node', args: [OWN] }) }).owner, true);
    const other = evalWith({ '.claude.json': claude({ type: 'stdio', command: 'node', args: [OTHER] }) });
    assert.equal(other.owner, false);
    assert.equal(other.conflictPath, path.join(dir, '.claude.json'));
  });

  test('HTTP entry: owner only at this instance\'s exact URL', () => {
    assert.equal(evalWith({ '.claude.json': claude({ type: 'http', url: OWN_URL }) }).owner, true);
    assert.equal(evalWith({ '.claude.json': claude({ type: 'http', url: 'http://localhost:7801/mcp' }) }).owner, false);
    assert.equal(evalWith({ '.claude.json': claude({ type: 'http', url: OWN_URL }) }, { ownHttpUrl: '' }).owner, false);
  });

  // An entry naming a `memda-mcp-stdio.js` script that is GONE from
  // disk cannot belong to a running install, so it is STALE and adopted -- the install that follows a
  // deleted one may rewrite it. "Gone" is ENOENT/ENOTDIR only; every other stat error keeps the
  // historical refusal, and a script that DOES exist is still a live competing install.
  test('a registered stdio bridge whose script does not exist is stale and adopted', () => {
    const reg = (script, extra) => evalWith({ '.claude.json': claude({ type: 'stdio', command: 'node', args: [script] }) }, extra);
    const missing = reg(GONE);
    assert.equal(missing.owner, true, 'a deleted install is not a competing live install');
    assert.deepEqual(missing.stale, [{ path: path.join(dir, '.claude.json'), script: GONE }]);

    // A missing PARENT (the whole install tree was deleted) is the same story, POSIX and win32 alike:
    // the lexical path shape never decides, only the stat answer does.
    assert.equal(reg(path.join(dir, 'code', 'legacy-removed', 'memda', 'bin', 'memda-mcp-stdio.js')).owner, true);
    assert.equal(reg('C:\\Users\\example\\ws\\install\\memda\\releases\\v1\\memda\\bin\\memda-mcp-stdio.js').owner, true);

    // A LIVE foreign script (it exists on disk) still makes this instance non-owner.
    const live = reg(OTHER);
    assert.equal(live.owner, false);
    assert.equal(live.owningScript, OTHER);
    assert.equal(live.conflictPath, path.join(dir, '.claude.json'));

    // A dangling ancestor symlink (its release slot is gone) resolves to ENOENT too, so it is stale.
    const slot = path.join(dir, 'managed', 'memda');
    fs.mkdirSync(path.dirname(slot), { recursive: true });
    fs.symlinkSync(path.join(dir, 'no-such-release'), slot);
    assert.equal(reg(path.join(slot, 'bin', 'memda-mcp-stdio.js')).owner, true);

    // ...and ONLY ENOENT/ENOTDIR proves absence: EACCES/EPERM/EIO keep the refusal, so an unmounted
    // or unreadable drive is never reclaimed by a re-install.
    for (const code of ['EACCES', 'EPERM', 'EIO']) {
      const denied = reg(GONE, { stat: () => { const error = new Error(code); error.code = code; throw error; } });
      assert.equal(denied.owner, false, `${code} must keep the refusal`);
      assert.equal(denied.owningScript, GONE);
    }
  });

  test('a non-`memda-mcp-stdio.js` registration keeps the historical verdict', () => {
    // No matching script argument, an url entry, and a non-object entry are untouched by the stale rule.
    assert.equal(evalWith({ '.claude.json': claude({ command: 'wrapper.sh' }) }).owner, false);
    assert.equal(evalWith({ '.claude.json': claude('string') }).owner, false);
    assert.equal(evalWith({ '.claude.json': claude({ type: 'http', url: 'http://localhost:1/mcp' }) }).owner, false);
  });

  test('our own script reached through a symlink is owner (realpath compare)', () => {
    const real = path.join(dir, 'real-own', 'packages', 'agent', 'bin', 'memda-mcp-stdio.js');
    fs.mkdirSync(path.dirname(real), { recursive: true });
    fs.writeFileSync(real, '// own bridge\n');
    const link = path.join(dir, 'own-link');
    fs.symlinkSync(path.join(dir, 'real-own'), link);
    const viaLink = path.join(link, 'packages', 'agent', 'bin', 'memda-mcp-stdio.js');
    const verdict = evaluateMcpClientOwnership({
      homeDir: dir, readFile: reader({ '.claude.json': claude({ type: 'stdio', command: 'node', args: [viaLink] }) }), ownScript: real, ownHttpUrl: OWN_URL,
    });
    assert.equal(verdict.owner, true);
  });

  test('a tombstoned target that still holds a foreign live entry is foreign; a tombstoned empty one is fine', () => {
    // Real tombstone source: the file mcp-integration's readMcpTombstones reads, in a real temp HOME, with the real
    // fs reader (no injected readFile).
    const { readMcpTombstones } = require('../lib/mcp-integration');
    const home = fs.mkdtempSync(path.join(dir, 'tomb-home-'));
    fs.mkdirSync(path.join(home, '.memda'), { recursive: true });
    fs.writeFileSync(path.join(home, '.memda', 'mcp-removed.json'), JSON.stringify({ removed: ['cursor:memda'] }));
    assert.deepEqual(readMcpTombstones(home), ['cursor:memda'], 'the tombstone is live for this HOME');
    fs.mkdirSync(path.join(home, '.cursor'), { recursive: true });
    const cursorCfg = path.join(home, '.cursor', 'mcp.json');
    fs.writeFileSync(cursorCfg, JSON.stringify({ mcpServers: { 'memda': { command: 'node', args: [OTHER] } } }));
    const foreign = evaluateMcpClientOwnership({ homeDir: home, ownScript: OWN, ownHttpUrl: OWN_URL });
    assert.equal(foreign.owner, false);
    assert.equal(foreign.conflictPath, cursorCfg);
    fs.writeFileSync(cursorCfg, JSON.stringify({ mcpServers: {} }));
    assert.equal(evaluateMcpClientOwnership({ homeDir: home, ownScript: OWN, ownHttpUrl: OWN_URL }).owner, true);
  });

  test('foreign shapes are not owner: non-object entry, user-edited wrapper', () => {
    assert.equal(evalWith({ '.claude.json': claude('string') }).owner, false);
    assert.equal(evalWith({ '.claude.json': claude({ command: 'wrapper.sh' }) }).owner, false);
  });

  test('an unreadable/unparseable config is UNKNOWN, never a reason to be non-owner', () => {
    const bad = evalWith({ '.claude.json': '{ not json' });
    assert.equal(bad.owner, true);
    assert.deepEqual(bad.unknown, [path.join(dir, '.claude.json')]);
    const eacces = evaluateMcpClientOwnership({
      homeDir: dir, ownScript: OWN, readFile: () => { const e = new Error('x'); e.code = 'EACCES'; throw e; },
    });
    assert.equal(eacces.owner, true);
    assert.equal(eacces.unknown.length >= 1, true);
    // A bad Codex TOML next to an owned Claude entry does not block the Claude side...
    const toml = evalWith({
      '.claude.json': claude({ type: 'stdio', command: 'node', args: [OWN] }),
      '.codex/config.toml': '[mcp_servers\nnot toml',
    });
    assert.equal(toml.owner, true);
    // ...but a positively foreign entry elsewhere still makes us non-owner, bad file or not.
    const mixed = evalWith({
      '.claude.json': '{ not json',
      '.cursor/mcp.json': JSON.stringify({ mcpServers: { 'memda': { command: 'node', args: [OTHER] } } }),
    });
    assert.equal(mixed.owner, false);
    assert.equal(mixed.conflictPath, path.join(dir, '.cursor', 'mcp.json'));
    assert.equal(mixed.owningScript, OTHER);
  });

  test('every MCP_TARGETS client config counts (Cursor, Windsurf, Claude Desktop)', () => {
    const foreign = JSON.stringify({ mcpServers: { 'memda': { command: 'node', args: [OTHER] } } });
    const ours = JSON.stringify({ mcpServers: { 'memda': { command: 'node', args: [OWN] } } });
    for (const rel of ['.cursor/mcp.json', '.codeium/windsurf/mcp_config.json', 'Library/Application Support/Claude/claude_desktop_config.json']) {
      const verdict = evalWith({ '.claude.json': claude({ type: 'stdio', command: 'node', args: [OWN] }), [rel]: foreign });
      assert.equal(verdict.owner, false, rel);
      assert.equal(verdict.conflictPath, path.join(dir, rel));
      assert.equal(evalWith({ [rel]: ours }).owner, true, rel);
    }
    // absent memda entries are fine (a tombstoned target holding a foreign entry is NOT, see above)
    assert.equal(evalWith({ '.cursor/mcp.json': JSON.stringify({ mcpServers: {} }) }).owner, true);
  });

  test('our script is compared by realpath (symlinked/stable script, managed shape)', () => {
    const real = path.join(dir, 'slot-1', 'packages', 'agent', 'bin', 'memda-mcp-stdio.js');
    fs.mkdirSync(path.dirname(real), { recursive: true });
    fs.writeFileSync(real, '// bridge');
    const stableDir = path.join(dir, 'current-bin');
    fs.mkdirSync(stableDir, { recursive: true });
    const stable = path.join(stableDir, 'memda-mcp-stdio.js');
    fs.symlinkSync(real, stable);
    // registered = the stable symlink, our captured script = the physical file, and the reverse
    assert.equal(evalWith({ '.claude.json': claude({ type: 'stdio', command: 'node', args: [stable] }) }, { ownScript: real }).owner, true);
    assert.equal(evalWith({ '.claude.json': claude({ type: 'stdio', command: 'node', args: [real] }) }, { ownScript: stable }).owner, true);
    // a different file is still foreign
    const other = path.join(dir, 'slot-2', 'memda-mcp-stdio.js');
    fs.mkdirSync(path.dirname(other), { recursive: true });
    fs.writeFileSync(other, '// other');
    assert.equal(evalWith({ '.claude.json': claude({ type: 'stdio', command: 'node', args: [other] }) }, { ownScript: real }).owner, false);
  });

  test('default "our script" is mcp-integration\'s own runtime capture', () => {
    const { ownStdioScript, memdaMcpStdioScript } = require('../lib/mcp-integration');
    const script = ownStdioScript();
    assert.equal(script, memdaMcpStdioScript()); // unmanaged source layout
    const verdict = evaluateMcpClientOwnership({
      homeDir: dir, readFile: reader({ '.claude.json': claude({ type: 'stdio', command: 'node', args: [script] }) }),
    });
    assert.equal(verdict.owner, true);
  });

  test('Codex config: foreign bridge refuses even when Claude config is absent or owned', () => {
    const toml = (script) => `[mcp_servers."memda"]\ncommand = "node"\nargs = ["${script}"]\nenabled = true\n`;
    assert.equal(evalWith({ '.codex/config.toml': toml(OWN) }).owner, true);
    const foreign = evalWith({
      '.claude.json': claude({ type: 'stdio', command: 'node', args: [OWN] }),
      '.codex/config.toml': toml(OTHER),
    });
    assert.equal(foreign.owner, false);
    assert.equal(foreign.conflictPath, path.join(dir, '.codex', 'config.toml'));
  });
});

describe('getMcpClientOwnership', () => {
  test('logs the refusal once with the conflicting path', () => {
    _resetForTests();
    const lines = [];
    const files = { '.claude.json': claude({ type: 'stdio', command: 'node', args: [OTHER] }) };
    getMcpClientOwnership({ homeDir: dir, readFile: reader(files), ownScript: OWN, log: (m) => lines.push(m) });
    assert.equal(lines.length, 1);
    assert.match(lines[0], /another instance owns this user's MCP client registrations: .*\.claude\.json registers memda at .*memda-mcp-stdio\.js; skipping client config changes, endpoint file and gateway migration\. Remove the `memda` entry from .*\.claude\.json if that installation no longer exists\./);
  });

  // A stale registration (its script is gone) is not a refusal at all -- it is announced
  // as an adoption, so the log never tells the owner an installation that no longer exists still owns
  // the configs.
  test('a stale registration logs the adoption, never the refusal', () => {
    _resetForTests();
    const lines = [];
    const files = { '.claude.json': claude({ type: 'stdio', command: 'node', args: [GONE] }) };
    const decision = getMcpClientOwnership({ homeDir: dir, readFile: reader(files), ownScript: OWN, log: (m) => lines.push(m) });
    assert.equal(decision.owner, true);
    assert.equal(lines.length, 1);
    assert.match(lines[0], /adopting a stale MCP registration from a deleted install: .*\.claude\.json registers memda at .*memda-mcp-stdio\.js; that script does not exist, so this install may rewrite it\./);
    assert.doesNotMatch(lines[0], /another instance owns/);
  });
});

describe('gateway boot is gated on the same decision', () => {
  test('non-owner: autoMigrateMcpGateway returns before bootAutoMigrate (nothing written under HOME)', async () => {
    const { autoMigrateMcpGateway } = require('../lib/mcp-gateway-boot');
    const home = fs.mkdtempSync(path.join(dir, 'boot-home-'));
    const prev = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
    process.env.HOME = home;
    process.env.USERPROFILE = home;
    const asked = [];
    try {
      await autoMigrateMcpGateway(
        { MEMDA_MCP_AUTO_CONFIG: 'force', MEMDA_PORT: '7701' },
        () => {},
        { ownership: (opts) => { asked.push(opts.ownHttpUrl); return { owner: false }; } },
      );
    } finally {
      for (const [k, v] of Object.entries(prev)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    }
    assert.deepEqual(asked, ['http://localhost:7701/mcp']);
    assert.deepEqual(fs.readdirSync(home), []);
  });

  test('a skipped auto-config (disabled/transient) never consults ownership', async () => {
    const { autoMigrateMcpGateway } = require('../lib/mcp-gateway-boot');
    let asked = 0;
    await autoMigrateMcpGateway({ MEMDA_MCP_AUTO_CONFIG: '0' }, () => {}, { ownership: () => { asked += 1; return { owner: false }; } });
    assert.equal(asked, 0);
  });
});

describe('gateway config path honours MEMDA_MCP_GATEWAY_CONFIG', () => {
  const migrate = require('../lib/mcp-gateway-migrate');
  test('env pins the config file and live-data snapshot roots next to it', () => {
    const cfg = path.join(dir, 'inst', 'mcp-gateway.json');
    const prev = process.env.MEMDA_MCP_GATEWAY_CONFIG;
    process.env.MEMDA_MCP_GATEWAY_CONFIG = cfg;
    try {
      assert.equal(migrate._gatewayConfigPath('/some/home'), cfg);
      assert.equal(migrate._snapshotRoot('/some/home'), path.join(dir, 'inst', 'live-data', 'mcp-gateway-snapshots'));
    } finally {
      if (prev === undefined) delete process.env.MEMDA_MCP_GATEWAY_CONFIG; else process.env.MEMDA_MCP_GATEWAY_CONFIG = prev;
    }
    assert.equal(migrate._gatewayConfigPath('/some/home'), path.join('/some/home', '.memda', 'mcp-gateway.json'));
    assert.equal(migrate._snapshotRoot('/some/home'), path.join('/some/home', '.memda', 'live-data', 'mcp-gateway-snapshots'));
  });
});

describe('HTTP inject and CTM session auto-config obey the ownership gate', () => {
  const FOREIGN = JSON.stringify({ mcpServers: { 'memda': { command: 'node', args: [OTHER] } } });

  test('CTM ensureMemdaMcpForAgentSession refuses for a non-owner and writes nothing', async () => {
    const ctmAuto = require('@memda/ctm/lib/memda-mcp-auto-config');
    ctmAuto._resetMemdaMcpAutoConfigState();
    const home = fs.mkdtempSync(path.join(dir, 'ctm-home-'));
    fs.mkdirSync(path.join(home, '.codex'));
    fs.mkdirSync(path.join(home, '.cursor'));
    fs.writeFileSync(path.join(home, '.cursor', 'mcp.json'), FOREIGN);
    const logs = [];
    const res = await ctmAuto.ensureMemdaMcpForAgentSession({
      cmd: 'codex', memdaPort: 7799, homeDir: home, env: { MEMDA_MCP_AUTO_CONFIG: 'force' },
      logger: { log: (m) => logs.push(m), warn: (m) => logs.push(m) }, minIntervalMs: 0,
    });
    assert.deepEqual(res, { skipped: 'not_owner' });
    assert.deepEqual(fs.readdirSync(path.join(home, '.codex')), []);
    assert.equal(fs.readFileSync(path.join(home, '.cursor', 'mcp.json'), 'utf8'), FOREIGN);
    assert.equal(fs.existsSync(path.join(home, '.claude')), false);
    assert.equal(logs.length, 1);
  });

  test('POST /api/memda/mcp/inject: 409 naming the owning script for a non-owner', async () => {
    const { handleMcpApi } = require('../http/mcp-api');
    const home = fs.mkdtempSync(path.join(dir, 'api-home-'));
    fs.mkdirSync(path.join(home, '.cursor'));
    fs.writeFileSync(path.join(home, '.cursor', 'mcp.json'), FOREIGN);
    const prevHome = process.env.HOME;
    process.env.HOME = home;
    // os.homedir() follows HOME on posix
    try {
      const out = await new Promise((resolve) => {
        const res = {
          writeHead(status) { this.status = status; },
          end(body) { resolve({ status: this.status, body: JSON.parse(body) }); },
          setHeader() {},
        };
        handleMcpApi({ method: 'POST' }, res, new URL('http://x/api/memda/mcp/inject'));
      });
      assert.equal(out.status, 409);
      assert.equal(out.body.ok, false);
      assert.equal(out.body.owningScript, OTHER);
      assert.match(out.body.error, new RegExp(OTHER.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
    } finally {
      if (prevHome === undefined) delete process.env.HOME; else process.env.HOME = prevHome;
    }
    assert.equal(fs.readFileSync(path.join(home, '.cursor', 'mcp.json'), 'utf8'), FOREIGN);
  });
});

describe('one gateway path resolver', () => {
  const { resolveGatewayPaths } = require('../lib/mcp-gateway-paths');
  test('primary (no env) paths are the historical ~/.memda ones', () => {
    const r = resolveGatewayPaths({ homeDir: '/h', env: {} });
    assert.equal(r.configPath, '/h/.memda/mcp-gateway.json');
    assert.equal(r.liveDataRoot, '/h/.memda/live-data');
    assert.equal(r.snapshotRoot, '/h/.memda/live-data/mcp-gateway-snapshots');
    assert.equal(r.inventoryCachePath, '/h/.memda/live-data/mcp-gateway-inventory.json');
    assert.equal(r.ownedBoundary, '/h');
  });
  test('MEMDA_MCP_GATEWAY_CONFIG moves config, live-data, snapshots and inventory next to it', () => {
    const r = resolveGatewayPaths({ homeDir: '/h', env: { MEMDA_MCP_GATEWAY_CONFIG: '/inst/data/mcp-gateway.json' } });
    assert.equal(r.configPath, '/inst/data/mcp-gateway.json');
    assert.equal(r.snapshotRoot, '/inst/data/live-data/mcp-gateway-snapshots');
    assert.equal(r.inventoryCachePath, '/inst/data/live-data/mcp-gateway-inventory.json');
    assert.equal(r.ownedBoundary, '/inst/data');
  });
  test('ensureMcpIntegrations snapshots and plugin routing resolve through it (no HOME/.memda/live-data; the client-config lock stays global)', async () => {
    const { ensureMcpIntegrations } = require('../lib/mcp-integration');
    const home = fs.realpathSync(fs.mkdtempSync(path.join(dir, 'ens-home-')));
    const data = fs.realpathSync(fs.mkdtempSync(path.join(dir, 'ens-data-')));
    fs.writeFileSync(path.join(home, '.claude.json'), JSON.stringify({ mcpServers: {} }, null, 2));
    const env = { ...process.env, MEMDA_MCP_GATEWAY_CONFIG: path.join(data, 'mcp-gateway.json'), MEMDA_MCP_AUTO_CONFIG: 'force' };
    await ensureMcpIntegrations(7799, { homeDir: home, env, stdioScript: undefined });
    assert.equal(fs.existsSync(path.join(home, '.memda', 'live-data')), false, 'no ~/.memda snapshot root was created');
    assert.equal(fs.existsSync(path.join(data, 'live-data', 'mcp-gateway-snapshots')), true);
    assert.match(fs.readFileSync(path.join(home, '.claude.json'), 'utf8'), /memda/);
  });
});


describe('the process-wide decision is keyed by the own HTTP URL', () => {
  test('a second call with another own URL is not served the first call\'s cached decision', () => {
    _resetForTests();
    const prev = process.env.HOME;
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-own-cache-'));
    try {
      process.env.HOME = home;
      fs.writeFileSync(path.join(home, '.claude.json'), claude({ type: 'http', url: 'http://localhost:7701/mcp' }));
      const logs = [];
      const log = (m) => logs.push(m);
      assert.equal(getMcpClientOwnership({ ownHttpUrl: 'http://localhost:7701/mcp', log }).owner, true);
      assert.equal(getMcpClientOwnership({ ownHttpUrl: 'http://localhost:7801/mcp', log }).owner, false);
      assert.equal(getMcpClientOwnership({ ownHttpUrl: 'http://localhost:7701/mcp', log }).owner, true);
    } finally {
      if (prev === undefined) delete process.env.HOME; else process.env.HOME = prev;
      _resetForTests();
      fs.rmSync(home, { recursive: true, force: true });
    }
  });
});
