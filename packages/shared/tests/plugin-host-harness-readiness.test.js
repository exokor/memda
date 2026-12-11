'use strict';

// The readiness runner (`runHarnessReadiness` / `getHarnessReadiness`). A fake `wsxcli` script
// (made-up name) records its argv, proves stdin was closed, prints a token-like string and exits with
// a chosen code — so the suite proves the exit-code mapping, the timeout, the missing-binary path, the
// closed stdin and that the child's output is never surfaced.

const { test, beforeEach, after } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const host = require('../plugin-host');
const readiness = require('../plugin-host/harness-readiness');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'plugin-host-readiness-'));
const binDir = path.join(tmp, 'bin');
fs.mkdirSync(binDir, { recursive: true });
const argvFile = path.join(tmp, 'argv.log');
const silent = { log() {}, warn() {}, error() {} };

// The fake CLI: records argv, proves stdin is at EOF immediately, prints a token, exits with $1.
const CLI_BODY = `#!/bin/sh
out="\${WSX_ARGV_FILE:-/dev/null}"
{ printf 'argv:'; for a in "$@"; do printf ' %s' "$a"; done; printf '\\n'; } >> "$out"
if read -r _line; then printf 'stdin: data\\n' >> "$out"; else printf 'stdin: eof\\n' >> "$out"; fi
printf 'tok_SYNTHETIC_123\\n'
exit "\${1:-0}"
`;
const cliPath = path.join(binDir, 'wsxcli');
fs.writeFileSync(cliPath, CLI_BODY);
fs.chmodSync(cliPath, 0o755);

// A "slow" CLI that outlives a short probe timeout.
const slowPath = path.join(binDir, 'wsxslow');
fs.writeFileSync(slowPath, '#!/bin/sh\nsleep 5\n');
fs.chmodSync(slowPath, 0o755);

// A CLI that records one line per run, to prove at most one concurrent refresh.
const countFile = path.join(tmp, 'count.log');
const countPath = path.join(binDir, 'wsxcount');
fs.writeFileSync(countPath, `#!/bin/sh\nprintf 'run\\n' >> "${countFile}"\nexit 0\n`);
fs.chmodSync(countPath, 0o755);

const testEnv = { ...process.env, PATH: `${binDir}${path.delimiter}${process.env.PATH}`, WSX_ARGV_FILE: argvFile };

function writePlugin(name, id, body) {
  const dir = path.join(tmp, name);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name, version: '1.0.0', main: 'index.js', memda: { apiVersion: 1 } }));
  fs.writeFileSync(path.join(dir, 'index.js'), `module.exports = { id: ${JSON.stringify(id)}, apiVersion: 1, activate(api) { ${body} } };`);
  return dir;
}

let probeSeq = 0;
function loadProbes(body, id = 'wsx-plugin') {
  probeSeq += 1;
  // A UNIQUE directory per call: `require` caches a plugin module by resolved path.
  const dir = writePlugin(`probes-${probeSeq}`, id, body);
  host.resetPluginHost();
  host.loadPlugins({ host: 'test', env: { MEMDA_PLUGINS: dir }, home: tmp, logger: silent, repoRoot: tmp });
}

async function waitFor(fn, tries = 200) {
  for (let i = 0; i < tries; i += 1) {
    if (fn()) return true;
    await new Promise((resolve) => setTimeout(resolve, 5)); // eslint-disable-line no-promise-executor-return
  }
  return false;
}

beforeEach(() => {
  host.resetPluginHost();
  try { fs.rmSync(argvFile, { force: true }); } catch { /* expected: best-effort scratch cleanup */ }
  try { fs.rmSync(countFile, { force: true }); } catch { /* expected: best-effort scratch cleanup */ }
});
after(() => {
  host.resetPluginHost();
  fs.rmSync(tmp, { recursive: true, force: true });
});

test('runHarnessReadiness maps exit 0/1/3 to states and any other exit to error', async () => {
  loadProbes(`
    api.harness.registerReadinessProbe({ id: 'p0', label: 'zero', command: 'wsxcli', args: ['0'] });
    api.harness.registerReadinessProbe({ id: 'p1', label: 'one', command: 'wsxcli', args: ['1'] });
    api.harness.registerReadinessProbe({ id: 'p3', label: 'three', command: 'wsxcli', args: ['3'] });
    api.harness.registerReadinessProbe({ id: 'p2', label: 'two', command: 'wsxcli', args: ['2'] });
  `);
  const rows = await host.runHarnessReadiness({ env: testEnv, now: () => 'T' });
  assert.deepEqual(rows.map((r) => [r.key, r.state, r.reason, r.checkedAt]), [
    ['wsx-plugin.p0', 'authenticated', 'exit_0', 'T'],
    ['wsx-plugin.p1', 'not_authenticated', 'exit_1', 'T'],
    ['wsx-plugin.p3', 'unverified', 'exit_3', 'T'],
    ['wsx-plugin.p2', 'error', 'exit_2', 'T'],
  ]);
  // The child's output is never surfaced in ANY returned field.
  assert.equal(JSON.stringify(rows).includes('tok_SYNTHETIC_123'), false, 'the token never appears in a record');
  // The argv log holds no `login`, and stdin was closed for every run.
  const log = fs.readFileSync(argvFile, 'utf8');
  assert.equal(/login/i.test(log), false, 'no probe run received a login argument');
  assert.equal(log.split('stdin: eof').length - 1, 4, 'every run saw stdin at EOF');
});

test('runHarnessReadiness maps a missing binary to not_installed with reason enoent', async () => {
  loadProbes(`
    api.harness.registerReadinessProbe({ id: 'absent', label: 'absent', command: '/nonexistent/wsxcli-absent' });
  `);
  const rows = await host.runHarnessReadiness({ env: testEnv, now: () => 'T' });
  assert.deepEqual(rows, [
    { key: 'wsx-plugin.absent', label: 'absent', state: 'not_installed', reason: 'enoent', checkedAt: 'T' },
  ]);
});

test('runHarnessReadiness kills a probe that outlives its timeout and reports reason timeout', async () => {
  loadProbes(`
    api.harness.registerReadinessProbe({ id: 'slow', label: 'slow', command: '${slowPath}', timeoutMs: 150 });
  `);
  const started = Date.now();
  const rows = await host.runHarnessReadiness({ env: testEnv, now: () => 'T' });
  assert.equal(rows.length, 1);
  assert.equal(rows[0].state, 'error');
  assert.equal(rows[0].reason, 'timeout');
  assert.ok(Date.now() - started < 4000, 'the probe was killed well before the sleep finished');
});

test('getHarnessReadiness returns the cached result and starts at most one refresh; a stale age refreshes', async () => {
  loadProbes(`
    api.harness.registerReadinessProbe({ id: 'count', label: 'count', command: '${countPath}' });
  `);
  // Three immediate calls: no cache yet, so exactly ONE background run starts.
  host.getHarnessReadiness();
  host.getHarnessReadiness();
  const first = host.getHarnessReadiness();
  assert.deepEqual(first, [], 'with no cached result the getter returns an empty list immediately');
  assert.ok(await waitFor(() => fs.existsSync(countFile)), 'the background refresh ran');
  assert.ok(await waitFor(() => host.getHarnessReadiness().length === 1), 'the cache fills in');
  assert.equal(fs.readFileSync(countFile, 'utf8').split('\n').filter(Boolean).length, 1, 'only one run started while refreshing');
  const cached = host.getHarnessReadiness();
  assert.equal(cached[0].state, 'authenticated');
  assert.equal(fs.readFileSync(countFile, 'utf8').split('\n').filter(Boolean).length, 1, 'a fresh cache does not re-run');
  // maxAgeMs 0 forces a refresh.
  host.getHarnessReadiness({ maxAgeMs: 0 });
  assert.ok(await waitFor(() => fs.readFileSync(countFile, 'utf8').split('\n').filter(Boolean).length === 2), 'a stale cache refreshes');
});

test('resetPluginHost clears registered probes and the readiness cache', async () => {
  loadProbes(`
    api.harness.registerReadinessProbe({ id: 'count', label: 'count', command: '${countPath}' });
  `);
  assert.equal(host.listReadinessProbes().length, 1);
  host.resetPluginHost();
  assert.deepEqual(host.listReadinessProbes(), []);
  assert.deepEqual(await host.runHarnessReadiness({ env: testEnv }), [], 'no probes run after a reset');
});

// ── probeEnv: a probe child never inherits runtime bearers, provider keys or secrets ──────────────

test('probeEnv drops CTM_*/MEMDA_* namespaces, secret-shaped keys and provider prefixes, keeping the rest', () => {
  const filtered = readiness.probeEnv({
    MEMDA_API_TOKEN: 'tok_MEMDA_SYNTHETIC',
    MEMDA_DATA_DIR: '/tmp/wsx-home/.memda/data',
    CTM_PORT: '3456',
    CTM_PROCESS_ROLE: 'server',
    ANTHROPIC_API_KEY: 'sk_ANTHROPIC_SYNTHETIC',
    ANTHROPIC_BASE_URL: 'https://example.invalid',
    OPENAI_API_KEY: 'sk_OPENAI_SYNTHETIC',
    GH_TOKEN: 'gh_GH_SYNTHETIC',
    API_KEY: 'bare_api_key',
    MY_SECRET: 's',
    DB_PASSWORD: 'p',
    SOME_AUTH_TOKEN: 't',
    HOME: '/tmp/wsx-home',
    PATH: '/usr/bin:/bin',
    USER: 'wsx',
    LANG: 'en_US.UTF-8',
    TMPDIR: '/tmp/wsx',
    XDG_DATA_HOME: '/tmp/wsx-home/.local/share',
    WSX_ARGV_FILE: '/tmp/wsx-argv.log',
  });
  assert.deepEqual(filtered, {
    HOME: '/tmp/wsx-home',
    PATH: '/usr/bin:/bin',
    USER: 'wsx',
    LANG: 'en_US.UTF-8',
    TMPDIR: '/tmp/wsx',
    XDG_DATA_HOME: '/tmp/wsx-home/.local/share',
    WSX_ARGV_FILE: '/tmp/wsx-argv.log',
    BROWSER: '/usr/bin/false',
    CI: '1',
    NO_BROWSER: '1',
  });
});

test('probeEnv tolerates a missing or non-object env and always adds the suppression keys', () => {
  for (const bad of [null, 'nope', 7, true, []]) {
    assert.deepEqual(readiness.probeEnv(bad), { BROWSER: '/usr/bin/false', CI: '1', NO_BROWSER: '1' }, `env ${JSON.stringify(bad)}`);
  }
  // No argument defaults to the process env, still filtered.
  const fromProcess = readiness.probeEnv();
  assert.equal(fromProcess.BROWSER, '/usr/bin/false');
  assert.equal('CTM_PROCESS_ROLE' in fromProcess, false);
  assert.equal('MEMDA_API_TOKEN' in fromProcess, false);
});

test('runHarnessReadiness hands the probe only the filtered env (bearers, provider keys and secrets never reach spawn)', async () => {
  loadProbes(`api.harness.registerReadinessProbe({ id: 'p0', label: 'zero', command: 'wsxcli' });`);
  const seen = [];
  const fakeSpawn = (command, args, options) => {
    seen.push({ command, args, env: options.env });
    const child = new EventEmitter();
    child.stdout = { resume() {} };
    child.stderr = { resume() {} };
    child.kill = () => {};
    process.nextTick(() => child.emit('close', 0));
    return child;
  };
  const bearerEnv = {
    MEMDA_API_TOKEN: 'tok_MEMDA_SYNTHETIC',
    CTM_PORT: '3456',
    CTM_PROCESS_ROLE: 'server',
    ANTHROPIC_API_KEY: 'sk_ANTHROPIC_SYNTHETIC',
    GH_TOKEN: 'gh_GH_SYNTHETIC',
    HOME: '/tmp/wsx-home',
    PATH: '/usr/bin',
  };
  const rows = await host.runHarnessReadiness({ spawn: fakeSpawn, env: bearerEnv, now: () => 'T' });
  assert.deepEqual(rows, [{ key: 'wsx-plugin.p0', label: 'zero', state: 'authenticated', reason: 'exit_0', checkedAt: 'T' }]);
  assert.equal(seen.length, 1);
  assert.deepEqual(seen[0].args, []);
  assert.deepEqual(seen[0].env, {
    HOME: '/tmp/wsx-home',
    PATH: '/usr/bin',
    BROWSER: '/usr/bin/false',
    CI: '1',
    NO_BROWSER: '1',
  });
  // No bearer / key VALUE survives into the child env.
  const serialized = JSON.stringify(seen[0].env);
  for (const secret of ['tok_MEMDA_SYNTHETIC', 'sk_ANTHROPIC_SYNTHETIC', 'gh_GH_SYNTHETIC', '3456']) {
    assert.equal(serialized.includes(secret), false, `${secret} never reaches the probe env`);
  }
});
