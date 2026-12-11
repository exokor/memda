'use strict';

// The stdio bridge resolves its Memda/CTM port pair from MEMDA_PORT, then CTM_PORT (Memda =
// CTM+1), then the code-root endpoint file written by the auto-config run, then the legacy PORT env, then the
// defaults. Hermetic: temp dirs only. Resolution is exercised in-process through the shared resolver
// (resolveMcpPorts) that the bridge calls; no child process is spawned.

const { test, describe, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createRequire } = require('node:module');

const { ENDPOINT_FILE, readMcpEndpoint, writeMcpEndpoint, removeMcpEndpoint, resolveMcpPorts, resolveMemdaPort, resolveEndpointCtmPort } = require('../lib/mcp-endpoint-file');

let dir;
before(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-endpoint-')); });
after(() => { fs.rmSync(dir, { recursive: true, force: true }); });

describe('endpoint file', () => {
  test('targets packages/agent next to the bridge package, independent of cwd', () => {
    assert.equal(ENDPOINT_FILE, path.resolve(__dirname, '..', '.mcp-endpoint.json'));
  });

  test('write is atomic, mode 0644, and round-trips', () => {
    const file = path.join(dir, 'ok.json');
    writeMcpEndpoint({ memdaPort: 7601, ctmPort: 7600 }, { file, pid: 4242, now: new Date('2026-10-26T00:00:00Z') });
    assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')),
      { memdaPort: 7601, ctmPort: 7600, pid: 4242, writtenAt: '2026-10-26T00:00:00.000Z' });
    assert.equal(fs.statSync(file).mode & 0o777, 0o644);
    assert.deepEqual(fs.readdirSync(dir).filter((n) => n.endsWith('.tmp')), []);
    assert.deepEqual(readMcpEndpoint(file), { memdaPort: 7601, ctmPort: 7600 });
  });

  test('a failed write leaves the previous file and no tmp', () => {
    const file = path.join(dir, 'keep.json');
    writeMcpEndpoint({ memdaPort: 1111, ctmPort: 1110 }, { file });
    const orig = fs.renameSync;
    fs.renameSync = () => { throw new Error('boom'); };
    try {
      assert.throws(() => writeMcpEndpoint({ memdaPort: 2222, ctmPort: 2221 }, { file }), /boom/);
    } finally { fs.renameSync = orig; }
    assert.equal(readMcpEndpoint(file).memdaPort, 1111);
    assert.deepEqual(fs.readdirSync(dir).filter((n) => n.startsWith('keep.json.')), []);
  });

  test('removeMcpEndpoint deletes only a file this process wrote', () => {
    const file = path.join(dir, 'rm.json');
    writeMcpEndpoint({ memdaPort: 1, ctmPort: 2 }, { file, pid: 111 });
    assert.equal(removeMcpEndpoint({ file, pid: 222 }), false);
    assert.ok(fs.existsSync(file));
    assert.equal(removeMcpEndpoint({ file, pid: 111 }), true);
    assert.equal(fs.existsSync(file), false);
    assert.equal(removeMcpEndpoint({ file, pid: 111 }), false);
  });

  test('missing, garbage, and out-of-range files are ignored', () => {
    assert.deepEqual(readMcpEndpoint(path.join(dir, 'nope.json')), { memdaPort: 0, ctmPort: 0 });
    const bad = path.join(dir, 'bad.json');
    fs.writeFileSync(bad, '{not json');
    assert.deepEqual(readMcpEndpoint(bad), { memdaPort: 0, ctmPort: 0 });
    fs.writeFileSync(bad, JSON.stringify({ memdaPort: 'x', ctmPort: -5 }));
    assert.deepEqual(readMcpEndpoint(bad), { memdaPort: 0, ctmPort: 0 });
    fs.writeFileSync(bad, 'null');
    assert.deepEqual(readMcpEndpoint(bad), { memdaPort: 0, ctmPort: 0 });
  });
});

describe('bridge port resolution', () => {
  const file = () => path.join(dir, 'res.json');
  before(() => writeMcpEndpoint({ memdaPort: 7601, ctmPort: 7600 }, { file: file() }));

  test('MEMDA_PORT wins and pairs with CTM_PORT, else port-1', () => {
    assert.deepEqual(resolveMcpPorts({ MEMDA_PORT: '9001', CTM_PORT: '9500', PORT: '9002' }, file()), { memdaPort: 9001, ctmPort: 9500 });
    assert.deepEqual(resolveMcpPorts({ MEMDA_PORT: '9001', PORT: '9002' }, file()), { memdaPort: 9001, ctmPort: 9000 });
  });

  test('CTM_PORT alone implies Memda = CTM+1 and beats the file and legacy PORT', () => {
    assert.deepEqual(resolveMcpPorts({ CTM_PORT: '9000' }, file()), { memdaPort: 9001, ctmPort: 9000 });
    assert.deepEqual(resolveMcpPorts({ CTM_PORT: '9000', PORT: '9100' }, file()), { memdaPort: 9001, ctmPort: 9000 });
    assert.equal(resolveMemdaPort({ CTM_PORT: '5000' }, file()), 5001);
    assert.equal(resolveEndpointCtmPort({ CTM_PORT: '9000' }, file()), 9000);
  });

  test('CTM_PORT=65535 cannot imply an out-of-range Memda port', () => {
    assert.deepEqual(resolveMcpPorts({ CTM_PORT: '65535' }, file()), { memdaPort: 7601, ctmPort: 7600 });
  });

  test('file pair is used when MEMDA_PORT and CTM_PORT are absent, and beats legacy PORT', () => {
    assert.deepEqual(resolveMcpPorts({}, file()), { memdaPort: 7601, ctmPort: 7600 });
    assert.deepEqual(resolveMcpPorts({ PORT: '9002' }, file()), { memdaPort: 7601, ctmPort: 7600 });
    assert.equal(resolveMemdaPort({}, file()), 7601);
    assert.equal(resolveEndpointCtmPort({}, file()), 7600);
  });

  test('legacy PORT applies only without env pair or file', () => {
    const absent = path.join(dir, 'absent-legacy.json');
    assert.deepEqual(resolveMcpPorts({ PORT: '9002' }, absent), { memdaPort: 9002, ctmPort: 9001 });
  });

  test('garbage or missing file falls back to 3457 / 0', () => {
    const bad = path.join(dir, 'res-bad.json');
    fs.writeFileSync(bad, 'garbage');
    assert.equal(resolveMemdaPort({}, bad), 3457);
    assert.equal(resolveMemdaPort({}, path.join(dir, 'absent.json')), 3457);
    assert.equal(resolveEndpointCtmPort({}, bad), 0);
    assert.deepEqual(resolveMcpPorts({}, bad), { memdaPort: 3457, ctmPort: 0 });
  });

  test('MEMDA_PORT is honoured at the first tier', () => {
    assert.deepEqual(resolveMcpPorts({ MEMDA_PORT: '9101', CTM_PORT: '9100' }, file()), { memdaPort: 9101, ctmPort: 9100 });
    assert.deepEqual(resolveMcpPorts({ MEMDA_PORT: '9101' }, file()), { memdaPort: 9101, ctmPort: 9100 });
    assert.equal(resolveMemdaPort({ MEMDA_PORT: '9101', PORT: '9300' }, file()), 9101);
    assert.equal(resolveEndpointCtmPort({ MEMDA_PORT: '9101' }, file()), 9100);
    // an invalid MEMDA_PORT falls through to the next tier
    assert.equal(resolveMemdaPort({ MEMDA_PORT: '99999' }, file()), 7601);
  });
});

describe('autoConfigureMemdaMcp writer gating', () => {
  const { autoConfigureMemdaMcp } = require('../server');

  test('skipped run (transient env) writes nothing', async () => {
    let calls = 0;
    await autoConfigureMemdaMcp({ env: { NODE_TEST_CONTEXT: '1' }, homeDir: dir, writeEndpoint: () => { calls += 1; } });
    assert.equal(calls, 0);
    await autoConfigureMemdaMcp({ env: { MEMDA_MCP_AUTO_CONFIG: '0' }, homeDir: dir, writeEndpoint: () => { calls += 1; } });
    assert.equal(calls, 0);
  });

  test('each real run writes the endpoint exactly once per call, even when nothing changed', async () => {
    const home = fs.mkdtempSync(path.join(dir, 'home-'));
    const prevHome = process.env.HOME;
    const prevForce = process.env.MEMDA_MCP_AUTO_CONFIG;
    process.env.HOME = home;
    delete process.env.MEMDA_MCP_AUTO_CONFIG;
    const seen = [];
    try {
      await autoConfigureMemdaMcp({ env: { MEMDA_MCP_AUTO_CONFIG: 'force' }, homeDir: home, writeEndpoint: (v) => seen.push(v) });
      await autoConfigureMemdaMcp({ env: { MEMDA_MCP_AUTO_CONFIG: 'force' }, homeDir: home, writeEndpoint: (v) => seen.push(v) });
    } finally {
      if (prevHome === undefined) delete process.env.HOME; else process.env.HOME = prevHome;
      if (prevForce !== undefined) process.env.MEMDA_MCP_AUTO_CONFIG = prevForce;
    }
    assert.equal(seen.length, 2);
    assert.equal(typeof seen[0].memdaPort, 'number');
  });
});

describe('one owner per HOME and write ordering', () => {
  const { autoConfigureMemdaMcp } = require('../server');
  const ownScript = path.resolve(__dirname, '..', 'bin', 'memda-mcp-stdio.js');

  function homeWith(claudeJson) {
    const home = fs.mkdtempSync(path.join(dir, 'own-home-'));
    if (claudeJson) fs.writeFileSync(path.join(home, '.claude.json'), JSON.stringify(claudeJson));
    return home;
  }

  test('the endpoint file is written BEFORE the bridge is registered, and only once registered it exists', async () => {
    const home = homeWith({ mcpServers: {} });
    const claudeJson = path.join(home, '.claude.json');
    const registeredAtWrite = [];
    await autoConfigureMemdaMcp({
      env: { MEMDA_MCP_AUTO_CONFIG: 'force' },
      homeDir: home,
      writeEndpoint: () => { registeredAtWrite.push(!!JSON.parse(fs.readFileSync(claudeJson, 'utf8')).mcpServers['memda']); },
    });
    assert.deepEqual(registeredAtWrite, [false]);
    assert.ok(JSON.parse(fs.readFileSync(claudeJson, 'utf8')).mcpServers['memda']);
  });

  test('a memda entry owned by another code root: no endpoint file, client config untouched', async () => {
    const live = path.join(dir, 'other-checkout', 'memda-mcp-stdio.js');
    fs.mkdirSync(path.dirname(live), { recursive: true });
    fs.writeFileSync(live, '// live foreign bridge');
    const original = { mcpServers: { 'memda': { type: 'stdio', command: 'node', args: [live] } } };
    const home = homeWith(original);
    const before = fs.readFileSync(path.join(home, '.claude.json'), 'utf8');
    let calls = 0;
    await autoConfigureMemdaMcp({ env: { MEMDA_MCP_AUTO_CONFIG: 'force' }, homeDir: home, writeEndpoint: () => { calls += 1; } });
    assert.equal(calls, 0);
    assert.equal(fs.readFileSync(path.join(home, '.claude.json'), 'utf8'), before);
  });

  test('a registration whose bridge script is missing from disk is stale (a deleted install): this instance adopts it', async () => {
    const home = homeWith({ mcpServers: { 'memda': { type: 'stdio', command: 'node', args: [path.join(dir, 'gone-checkout', 'packages', 'agent', 'bin', 'memda-mcp-stdio.js')] } } });
    let calls = 0;
    await autoConfigureMemdaMcp({ env: { MEMDA_MCP_AUTO_CONFIG: 'force' }, homeDir: home, writeEndpoint: () => { calls += 1; } });
    assert.equal(calls, 1);
  });

  test('an entry registered to THIS code root is owned', async () => {
    const home = homeWith({ mcpServers: { 'memda': { type: 'stdio', command: process.execPath, args: [ownScript] } } });
    let calls = 0;
    await autoConfigureMemdaMcp({ env: { MEMDA_MCP_AUTO_CONFIG: 'force' }, homeDir: home, writeEndpoint: () => { calls += 1; } });
    assert.equal(calls, 1);
  });

  test('ownership lost during registration: the endpoint file this run wrote is removed again', async () => {
    const home = homeWith({ mcpServers: {} });
    const claudeJson = path.join(home, '.claude.json');
    const foreignScript = path.join(dir, 'live-foreign-bridge', 'memda-mcp-stdio.js');
    fs.mkdirSync(path.dirname(foreignScript), { recursive: true });
    fs.writeFileSync(foreignScript, '// live foreign bridge');
    const events = [];
    await autoConfigureMemdaMcp({
      env: { MEMDA_MCP_AUTO_CONFIG: 'force' },
      homeDir: home,
      // another instance registers itself right after our endpoint write and our own registration
      writeEndpoint: () => {
        events.push('write');
        const doc = JSON.parse(fs.readFileSync(claudeJson, 'utf8'));
        doc.mcpServers = { 'memda': { type: 'stdio', command: 'node', args: [foreignScript] } };
        fs.writeFileSync(claudeJson, JSON.stringify(doc));
      },
      removeEndpoint: () => { events.push('remove'); },
    });
    assert.deepEqual(events, ['write', 'remove']);
    assert.equal(JSON.parse(fs.readFileSync(claudeJson, 'utf8')).mcpServers['memda'].args[0], foreignScript, 'the foreign entry is left alone');
  });

  for (const path_ of ['re-check after a completed registration', 'registration refused because the configs changed under it']) test(`ownership lost during registration (${path_}) also replaces the cached decision: gateway migrate then sees "not owner"`, async () => {
    const { getMcpClientOwnership, _resetForTests } = require('../lib/mcp-client-ownership');
    const { memdaMcpUrl } = require('../lib/mcp-integration');
    const { autoMigrateMcpGateway } = require('../lib/mcp-gateway-boot');
    const home = homeWith({ mcpServers: {} });
    const claudeJson = path.join(home, '.claude.json');
    const foreignScript = path.join(dir, 'live-foreign-bridge-m3', 'memda-mcp-stdio.js');
    fs.mkdirSync(path.dirname(foreignScript), { recursive: true });
    fs.writeFileSync(foreignScript, '// live foreign bridge');
    const ownUrl = memdaMcpUrl(parseInt(process.env.MEMDA_PORT, 10) || 3457);
    const prevHome = process.env.HOME;
    process.env.HOME = home;   // consumers without an injected homeDir read this temp HOME, never the real one
    _resetForTests();
    const integration = require('../lib/mcp-integration');
    const realEnsure = integration.ensureMcpIntegrations;
    const takeOver = () => {
      const doc = JSON.parse(fs.readFileSync(claudeJson, 'utf8'));
      doc.mcpServers = { 'memda': { type: 'stdio', command: 'node', args: [foreignScript] } };
      fs.writeFileSync(claudeJson, JSON.stringify(doc));
    };
    // 're-check' path: the other instance registers after our registration completed (server.js resolves the
    // function from the module at call time, so this seam is the real call site).
    if (path_.startsWith('re-check')) integration.ensureMcpIntegrations = async () => { takeOver(); return []; };
    try {
      // boot-time decision: nothing registered, so this instance is the owner and the answer is cached
      assert.equal(getMcpClientOwnership({ ownHttpUrl: ownUrl, log: () => {} }).owner, true);
      await autoConfigureMemdaMcp({
        env: { MEMDA_MCP_AUTO_CONFIG: 'force' },
        homeDir: home,
        writeEndpoint: () => { if (!path_.startsWith('re-check')) takeOver(); },
        removeEndpoint: () => {},
      });
      const lines = [];
      assert.equal(getMcpClientOwnership({ ownHttpUrl: ownUrl, log: (m) => lines.push(m) }).owner, false, 'cached decision was replaced');
      assert.deepEqual(lines, [], 'served from the cache, no re-evaluation');
      const before = fs.readdirSync(home).sort();
      await autoMigrateMcpGateway({ MEMDA_MCP_AUTO_CONFIG: 'force', MEMDA_PORT: String(parseInt(process.env.MEMDA_PORT, 10) || 3457) }, () => {});
      assert.deepEqual(fs.readdirSync(home).sort(), before, 'gateway migrate did nothing as a non-owner');
      assert.equal(JSON.parse(fs.readFileSync(claudeJson, 'utf8')).mcpServers['memda'].args[0], foreignScript);
    } finally {
      integration.ensureMcpIntegrations = realEnsure;
      _resetForTests();
      if (prevHome === undefined) delete process.env.HOME; else process.env.HOME = prevHome;
    }
  });
});

// ---------------------------------------------------------------------------------------------
// A session created from a hub on the box must get a `--mcp-config` that
// includes the box's memory server. The END-TO-END form (boot a real memda-oss box, create a hub
// session, read the launched argv) was NOT run here. This is the unit-level proof the brief
// allows: feed the box's own written client config to the SAME resolver CTM's core profile uses
// (`buildClaudeMcpArgs` -> `resolveCoreClaudeMcpServers`) and read the argv back.
// ---------------------------------------------------------------------------------------------
describe('a hub session on the box resolves the memory server into --mcp-config', () => {
  // eslint-disable-next-line global-require
  const { ensureMcpIntegrations } = require('../lib/mcp-integration.js');
  // eslint-disable-next-line global-require
  const { projectDirs, REPO_ROOT } = require('../../../tools/lib-repo-layout.js');
  // CTM's own module, reached by a require ROOTED AT CTM's package.json (the idiom
  // tools/real-cli-spawn-lint.js:127 documents for the same reason): a memda test file may neither
  // spell the other project's directory (layout-literal-lint) nor hand `require()` a computed
  // specifier (dynamic-require-lint, zero tolerance in this tree), and the directory itself still
  // comes from the layout table, so this resolves the same in tools (`packages/ctm/`) and in
  // the export (`packages/ctm/`).
  const ctmFrom = createRequire(path.join(REPO_ROOT, projectDirs().ctm, 'package.json'));
  const {
    buildClaudeMcpArgs, resolveCoreClaudeMcpServers, CORE_MCP_SERVERS, MCP_PROFILE_CORE,
  } = ctmFrom('./lib/lifecycle-wake-experiment');

  const hubHome = () => fs.mkdtempSync(path.join(dir, 'hub-home-'));

  // CTM builds the launch pair as one `--mcp-config=<json>` token; read the record back the way a
  // launched session (and its loader) would see it.
  function claudeConfigArg(argv) {
    const pair = argv.find((a) => a.startsWith('--mcp-config='));
    assert.ok(pair, `--mcp-config present in ${JSON.stringify(argv)}`);
    return JSON.parse(pair.slice('--mcp-config='.length));
  }

  test('REGRESSION (the box before this change): no box-written entry -> the core profile carries no memda', () => {
    const home = hubHome();
    fs.writeFileSync(path.join(home, '.claude.json'), JSON.stringify({ hasCompletedOnboarding: true, projects: {} }));
    const argv = buildClaudeMcpArgs(MCP_PROFILE_CORE, { homeDir: home, cwd: path.join(home, 'proj') });
    assert.deepEqual(claudeConfigArg(argv), { mcpServers: {} }, 'a name absent from the config is silently skipped');
    assert.deepEqual(resolveCoreClaudeMcpServers(CORE_MCP_SERVERS, { homeDir: home, cwd: path.join(home, 'proj') }), {});
  });

  test('after the box writes its OWN entry, the session argv carries the memory server, self-relative', async () => {
    const home = hubHome();
    fs.writeFileSync(path.join(home, '.claude.json'), JSON.stringify({ hasCompletedOnboarding: true, projects: {} }));
    // The exact write the launcher performs: the reused writer, against this box's own home.
    await ensureMcpIntegrations(7100, { homeDir: home });

    const argv = buildClaudeMcpArgs(MCP_PROFILE_CORE, { homeDir: home, cwd: path.join(home, 'proj') });
    assert.deepEqual(argv.slice(0, 1), ['--strict-mcp-config']);
    // The server's name is read back out of the config the box wrote, never spelled here: that the
    // name is one CTM's core profile resolves is the property under test, and it is asserted, not assumed.
    const written = JSON.parse(fs.readFileSync(path.join(home, '.claude.json'), 'utf8'));
    const memoryNames = Object.keys(written.mcpServers);
    assert.equal(memoryNames.length, 1, `the box wrote exactly its own entry: ${JSON.stringify(written)}`);
    const memoryName = memoryNames[0];
    assert.ok(CORE_MCP_SERVERS.includes(memoryName),
      `the box's entry is a name the core profile resolves: ${memoryName} vs ${JSON.stringify(CORE_MCP_SERVERS)}`);

    const config = claudeConfigArg(argv);
    assert.ok(config.mcpServers[memoryName], `the core profile carries the box's memory server: ${JSON.stringify(config)}`);
    assert.equal(config.mcpServers[memoryName].type, 'stdio');
    // At the argv a hub session would actually receive: no host, no port but the box's own
    // (the bridge resolves the box's MEMDA_PORT at spawn, so the entry itself is self-relative).
    const serialized = JSON.stringify(config);
    assert.equal(/https?:\/\//.test(serialized), false, `no host in the session config: ${serialized}`);
    assert.equal(/:\d{2,5}(\/|"|$)/.test(serialized), false, `no foreign port in the session config: ${serialized}`);
  });
});
