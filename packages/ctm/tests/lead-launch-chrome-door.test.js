'use strict';
// The ctm-chrome mount on a LEAD's launch, and on a RESUMED worker.
//
//   * a claude / codex / dsh LEAD's launch carries the ctm-chrome mount with
//     CTM_CHROME_DOOR on, and none of it with CTM_CHROME_DOOR=0
//   * the argv carries the token PATH and never the token bytes
//   * the capability file is revoked when the session is closed
//   * a resumed `browser: true` worker keeps the mount; a resumed default worker
//     has none
//
// The claude/codex halves run through the REAL launch-plan worker pool (the same harness
// tests/launch-plan-mcp-profile.test.js uses) against a hermetic fake HOME; the dsh half drives
// lib/session-create/dsh-session.js#buildDshMcpServers directly. No real Chrome, no agent CLI.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { createLaunchPlanPool } = require('../lib/launch-plan-pool');
const { waitFor } = require('../../../tools/wait-for');
const { makeRoot } = require('./helpers/launch-plan-argv-matrix');
const { createTokenStore, _resetChromeTokenStoreForTests } = require('../lib/chrome-door/tokens');
const leadMount = require('../lib/chrome-door/lead-mount');
const { buildDshMcpServers } = require('../lib/session-create/dsh-session');
const { createWorkerAdmissionExit } = require('../lib/session-create/worker-admission-exit');
const { resolveWorkerLaunchParams } = require('../lib/create/resolve-launch-params');
// The profile server NAMES come from the ONE constant that defines them (tools/layout-literal-lint
// forbids re-spelling a project name as a literal in a test — 'memda' is a repo directory name).
const [MEMDA_SERVER, MEMORY_SERVER] = require('../lib/lifecycle-wake-experiment').CORE_MCP_SERVERS;

const SESSION_ID = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
const OTHER_SESSION_ID = '99999999-8888-7777-6666-555555555555';
let dataDir = '';
let root = '';
const ORIGINAL_FLAG = process.env.CTM_CHROME_DOOR;
const ORIGINAL_DATA_DIR = process.env.CTM_DATA_DIR;

test.before(() => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-chrome-lead-'));
  process.env.CTM_DATA_DIR = dataDir;
  root = makeRoot();
  _resetChromeTokenStoreForTests();
});

test.after(() => {
  _resetChromeTokenStoreForTests();
  if (ORIGINAL_FLAG === undefined) delete process.env.CTM_CHROME_DOOR;
  else process.env.CTM_CHROME_DOOR = ORIGINAL_FLAG;
  if (ORIGINAL_DATA_DIR === undefined) delete process.env.CTM_DATA_DIR;
  else process.env.CTM_DATA_DIR = ORIGINAL_DATA_DIR;
});

function baseSpec() {
  return {
    cwd: root,
    env: { HOME: root, PATH: root },
    homeDir: root,
    cliCacheFile: path.join(root, 'agent-cli-cache.json'),
    codexHome: path.join(root, '.codex'),
    memdaPort: 4863,
    skipProjectConfig: true,
  };
}

function tokenPathFor(sessionId) {
  return path.join(dataDir, 'chrome-door', 'tokens', sessionId);
}

// One pool per flag value: a launch-plan worker copies process.env when it is constructed, so the
// flag has to be right BEFORE the pool exists. Each call closes its pool, so a restarted worker can
// never re-read a later flag value.
async function planWithFlag(flag, { cmd, args = [], sessionId = SESSION_ID, agentRole } = {}) {
  if (flag === undefined) delete process.env.CTM_CHROME_DOOR;
  else process.env.CTM_CHROME_DOOR = flag;
  const pool = createLaunchPlanPool({ requestTimeoutMs: 20000 });
  try {
    return await pool.prepare({ sessionId, generation: 1, ...baseSpec(), cmd, args, ...(agentRole ? { agentRole } : {}) });
  } finally {
    await pool.close();
  }
}

const claudeCmd = () => path.join(root, 'claude');
const codexCmd = () => path.join(root, 'codex');
const chromeKeys = (args) => args.filter((a) => String(a).includes('ctm-chrome'));
// claudeMcpConfigArgs() emits the config as ONE `--mcp-config=<json>` token: the bare flag is
// variadic and would swallow a positional prompt that follows it (lib/lifecycle-wake-experiment.js).
const mcpConfig = (args) => {
  assert.equal(args.includes('--mcp-config'), false, `a bare --mcp-config token must never appear: ${JSON.stringify(args)}`);
  const token = args.find((a) => String(a).startsWith('--mcp-config='));
  assert.ok(token, `argv must carry one --mcp-config=<json> token: ${JSON.stringify(args)}`);
  return JSON.parse(token.slice('--mcp-config='.length));
};

// ---------------------------------------------------------------------------------------------
// The LEAD's argv carries the mount with the flag on
// ---------------------------------------------------------------------------------------------

test('a claude LEAD gets the ctm-chrome server in its --mcp-config map, next to its profile servers', async () => {
  const plan = await planWithFlag('1', { cmd: claudeCmd(), args: ['--model', 'sonnet'] });
  const servers = mcpConfig(plan.args).mcpServers;
  assert.ok(servers['ctm-chrome'], 'ctm-chrome is mounted');
  assert.ok(servers[MEMDA_SERVER], 'the profile servers are still there');
  assert.ok(servers[MEMORY_SERVER], 'the profile servers are still there');
  const entry = servers['ctm-chrome'];
  assert.equal(entry.type, 'stdio');
  assert.equal(entry.command, process.execPath);
  assert.ok(entry.args.includes(tokenPathFor(SESSION_ID)), 'argv names the token PATH');
  assert.equal(fs.readFileSync(tokenPathFor(SESSION_ID), 'utf8').trim().length > 20, true, 'the token file exists');
});

test('a codex LEAD gets the two -c mcp_servers.ctm-chrome.* keys', async () => {
  const plan = await planWithFlag('1', { cmd: codexCmd(), args: [] });
  const keys = chromeKeys(plan.args);
  assert.equal(keys.length, 2, `exactly two ctm-chrome -c keys, got ${JSON.stringify(keys)}`);
  assert.match(keys[0], /^mcp_servers\.ctm-chrome\.command=/);
  assert.match(keys[1], /^mcp_servers\.ctm-chrome\.args=/);
  assert.ok(keys[1].includes(tokenPathFor(SESSION_ID)), 'the args key names the token PATH');
});

test('a dsh LEAD gets the ctm-chrome ACP entry alongside the profile servers', async () => {
  delete process.env.CTM_CHROME_DOOR;
  // The profile map itself is the caller's (lib/session-create/dsh-session.js resolves it from the
  // user's ~/.claude.json); a stub with one absolute-command server is the map the door must JOIN,
  // not replace.
  const profileServers = { [MEMDA_SERVER]: { name: MEMDA_SERVER, command: process.execPath, args: [path.join(root, 'memda.js')], env: {} } };
  const deps = { logError: () => {}, resolveMcpServers: async () => profileServers };
  const { mcpServers } = await buildDshMcpServers(deps, {
    profileSource: {}, env: { HOME: root }, cwd: root, ctmSessionId: OTHER_SESSION_ID,
  });
  const entry = mcpServers.find((s) => s.name === 'ctm-chrome');
  assert.ok(entry, `ctm-chrome is mounted: ${JSON.stringify(mcpServers.map((s) => s.name))}`);
  assert.equal(entry.command, process.execPath);
  assert.equal(entry.type, undefined, 'stdio entries carry no type key (dsh requires that)');
  assert.ok(entry.args.includes(tokenPathFor(OTHER_SESSION_ID)), 'argv names the token PATH');
  assert.ok(mcpServers.some((s) => s.name === MEMDA_SERVER), 'the profile servers are still there');
  // Flag off: the profile map, byte-for-byte what the resolver returned.
  process.env.CTM_CHROME_DOOR = '0';
  const off = await buildDshMcpServers(deps, { profileSource: {}, env: { HOME: root }, cwd: root, ctmSessionId: OTHER_SESSION_ID });
  assert.deepEqual(off.mcpServers.map((s) => s.name), [MEMDA_SERVER]);
  delete process.env.CTM_CHROME_DOOR;
});

// ---------------------------------------------------------------------------------------------
// CTM_CHROME_DOOR=0 leaves every lead argv exactly as it was
// ---------------------------------------------------------------------------------------------

test('CTM_CHROME_DOOR=0 — no lead argv mentions ctm-chrome, on any harness', async () => {
  const claudePlan = await planWithFlag('0', { cmd: claudeCmd(), args: ['--model', 'sonnet'], sessionId: 'lead-off-1' });
  assert.deepEqual(chromeKeys(claudePlan.args), []);
  assert.deepEqual(Object.keys(mcpConfig(claudePlan.args).mcpServers).sort(), [MEMDA_SERVER, MEMORY_SERVER].sort());
  const codexPlan = await planWithFlag('0', { cmd: codexCmd(), args: [], sessionId: 'lead-off-2' });
  assert.deepEqual(chromeKeys(codexPlan.args), []);
  assert.equal(fs.existsSync(tokenPathFor('lead-off-1')), false, 'no token is minted for a flag-off lead');
  assert.equal(fs.existsSync(tokenPathFor('lead-off-2')), false, 'no token is minted for a flag-off lead');
  process.env.CTM_CHROME_DOOR = '0';
  const dsh = await buildDshMcpServers({ logError: () => {} }, {
    profileSource: {}, env: { HOME: root }, cwd: root, ctmSessionId: 'lead-off-dsh',
  });
  assert.deepEqual(dsh.mcpServers.filter((s) => s.name === 'ctm-chrome'), []);
  delete process.env.CTM_CHROME_DOOR;
});

test('a worker launch is never treated as a lead — the role and the worker mark both win', async () => {
  // The plan's own trusted role (lib/session-create/prepared.js#agentRole) covers the case a restored
  // worker's launch env no longer carries the mark.
  const workerPlan = await planWithFlag(undefined, { cmd: codexCmd(), args: ['-c', 'mcp_servers={}'], sessionId: 'worker-off', agentRole: 'worker' });
  assert.deepEqual(chromeKeys(workerPlan.args), [], 'a worker plan never gets the lead mount');
  assert.equal(fs.existsSync(tokenPathFor('worker-off')), false, 'and never mints a token');
  const workerEnv = { HOME: root, CTM_WORKER_AGENT: 'claude' };
  delete process.env.CTM_CHROME_DOOR;
  assert.equal(await leadMount.resolveLeadChromeMount({ sessionId: SESSION_ID, env: workerEnv }), null);
  assert.equal(await leadMount.resolveLeadChromeMount({ sessionId: SESSION_ID, env: workerEnv, profile: 'core' }), null);
  // The same call WITHOUT the mark mounts (the flag is on by default) — so the null above is the
  // worker mark, not a vacuous pass.
  assert.ok(await leadMount.resolveLeadChromeMount({ sessionId: SESSION_ID, env: { HOME: root } }));
});

// ---------------------------------------------------------------------------------------------
// The token PATH only
// ---------------------------------------------------------------------------------------------

test('the built lead argv carries the token PATH and never the token bytes', async () => {
  delete process.env.CTM_CHROME_DOOR;
  const parsed = await leadMount.resolveLeadChromeMount({ sessionId: 'lead-path-only', env: {} });
  const tokenBytes = fs.readFileSync(tokenPathFor('lead-path-only'), 'utf8').trim();
  assert.ok(tokenBytes.length >= 32, 'the token is a real 32-byte capability');
  assert.deepEqual(parsed.args.filter((a) => a.includes(tokenBytes)), [], 'no argv element carries the bytes');
  assert.ok(parsed.args.includes(tokenPathFor('lead-path-only')));
});

// ---------------------------------------------------------------------------------------------
// Revoked at the session's end
// ---------------------------------------------------------------------------------------------

test('closing a lead session removes its capability file (the one lib exit hook)', async () => {
  delete process.env.CTM_CHROME_DOOR;
  const sessionId = 'lead-close-1';
  await leadMount.resolveLeadChromeMount({ sessionId, env: {} });
  assert.equal(fs.existsSync(tokenPathFor(sessionId)), true, 'minted at spawn');
  // The seam every PTY-exit branch reaches (lib/api/session-attach.js, lib/session-create/response.js),
  // which is where server/parts/39-handle-kill.js#closeSessionByOwner's close lands.
  const exit = createWorkerAdmissionExit({ admission: { onWorkerEnd: () => {} }, computeExitFailure: () => null, getSupervisor: () => null });
  exit.releaseAdmissionOnExit({ id: sessionId, agentRole: 'lead' }, 0);
  // The release is fire-and-forget by design (a teardown must never await it); waitFor — the
  // repo's own synchronization helper — is how this test observes it land.
  await waitFor(() => !fs.existsSync(tokenPathFor(sessionId)), { label: 'lead token file released' });
  assert.equal(fs.existsSync(tokenPathFor(sessionId)), false, 'the file is gone with the session');
  // Idempotent: a second exit event for the same session is a no-op, not a throw.
  exit.releaseAdmissionOnExit({ id: sessionId, agentRole: 'lead' }, 0);
  assert.equal(await leadMount.revokeLeadChromeToken(sessionId), false, 'nothing left to revoke');
});

// ---------------------------------------------------------------------------------------------
// A resumed worker keeps the mount its create had
// ---------------------------------------------------------------------------------------------

test('a resumed browser:true worker keeps the mount; a resumed default worker has none', async () => {
  delete process.env.CTM_CHROME_DOOR;
  const browserWorker = 'worker-browser-1';
  const defaultWorker = 'worker-default-1';
  const mount = await leadMount.resolveResumedWorkerChromeMount({ sessionId: browserWorker, browser: true });
  assert.ok(mount, 'the stored browser flag re-mounts');
  assert.ok(mount.args.includes(tokenPathFor(browserWorker)), 'the resumed mount names the same token PATH');
  assert.equal(await leadMount.resolveResumedWorkerChromeMount({ sessionId: defaultWorker }), null);
  assert.equal(await leadMount.resolveResumedWorkerChromeMount({ sessionId: defaultWorker, browser: false }), null);
  // …and the mount the resume threads in is the one the worker argv builders consume.
  const claude = resolveWorkerLaunchParams({
    agent: 'claude', alias: 'anthropic-oauth', model: 'claude-sonnet-5', token: 'ctmw_' + '1'.repeat(40),
    proxyPort: 3459, briefPath: '/tmp/brief.md', cwd: '/tmp/proj', reportPath: '/tmp/report.md',
    chrome: mount, claudeVersion: '2.1.300',
  });
  assert.ok(claude.args.some((a) => a.includes('ctm-chrome')), 'the resumed claude argv names the mount');
  const plain = resolveWorkerLaunchParams({
    agent: 'codex', alias: 'route-x', model: 'gpt-5-codex', token: 'ctmw_' + '2'.repeat(40),
    proxyPort: 3459, briefPath: '/tmp/brief.md', cwd: '/tmp/proj', reportPath: '/tmp/reports/x.md',
  });
  assert.deepEqual(chromeKeys(plain.args), []);
});

test('the resumed mount is idempotent — it re-uses the token file already held', () => {
  const store = createTokenStore({ dataDir });
  return store.ensure('idempotence-probe').then(async ({ path: file }) => {
    const first = fs.readFileSync(file, 'utf8');
    const again = await store.ensure('idempotence-probe');
    assert.equal(again.path, file);
    assert.equal(fs.readFileSync(file, 'utf8'), first, 'a resume never rotates a live capability');
  });
});

// ---------------------------------------------------------------------------------------------
// CTM mints, the turn body
// carries the PATH only
// ---------------------------------------------------------------------------------------------

test('memdaTurnChromeDoor mints the session token (0600 under 0700) and carries the path, not the bytes', async () => {
  const { memdaTurnChromeDoor } = require('../lib/chrome-door/memda-turn-door');
  delete process.env.CTM_CHROME_DOOR;
  _resetChromeTokenStoreForTests();
  const door = await memdaTurnChromeDoor(SESSION_ID);
  assert.deepEqual(Object.keys(door), ['token_path'], 'only token_path crosses the wire');
  assert.equal(door.token_path, tokenPathFor(SESSION_ID), 'the path is the session-keyed capability file');
  assert.equal(fs.statSync(door.token_path).mode & 0o777, 0o600, 'the token file is 0600');
  assert.equal(fs.statSync(path.dirname(door.token_path)).mode & 0o777, 0o700, 'the tokens dir is 0700');
  const bytes = fs.readFileSync(door.token_path, 'utf8').trim();
  assert.equal(JSON.stringify(door).includes(bytes), false, 'the token bytes never reach the caller');
  // Idempotent: a second turn in the same session re-uses the live capability file.
  assert.equal((await memdaTurnChromeDoor(SESSION_ID)).token_path, door.token_path);
});

test('CTM_CHROME_DOOR=0 (or no session id) mints nothing and returns null', async () => {
  const { memdaTurnChromeDoor } = require('../lib/chrome-door/memda-turn-door');
  // A dedicated id no earlier case touches, so "no file was minted" is a real observation.
  const offId = 'turn-off-1';
  delete process.env.CTM_CHROME_DOOR;
  process.env.CTM_CHROME_DOOR = '0';
  _resetChromeTokenStoreForTests();
  try {
    assert.equal(await memdaTurnChromeDoor(offId), null);
    assert.equal(fs.existsSync(tokenPathFor(offId)), false, 'a flag-off turn mints no file');
    process.env.CTM_CHROME_DOOR = '1';
    assert.equal(await memdaTurnChromeDoor(''), null, 'no session id is no door');
  } finally {
    delete process.env.CTM_CHROME_DOOR;
    _resetChromeTokenStoreForTests();
  }
});
