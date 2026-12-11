'use strict';

// tests/oss-instance-env.test.js — tools/oss-instance.sh's port policy and its scrubbed `env -i`
// whitelist (the shadow runs its OWN MCP gateway on the instance's port+4, and no primary port or
// primary gateway config may be reachable).
//
// NOTHING REAL IS STARTED. The script is COPIED into a temp dir that models this checkout beside
// stub `dev.sh`, `node-bin.sh`, `curl` and `lsof` (the last two through PATH, which the whitelist
// re-exports), so `start` runs end to end with no server, no real data home and no bound port: the
// stub dev.sh records the environment it was handed, and the stub curl answers 200 so the readiness
// loop ends at once. OSS_DIR is a temp dir, so ~/.memda-oss, every real data home and ports
// 3456-3460 stay untouched.
//
// The brand prefixes are assembled at runtime from the two-element table below, because a
// brand-prefixed name may be spelled only ONCE across the tree (tests/env-name-collisions.test.js:
// the oss export maps every brand prefix onto the destination's one prefix).

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { after, describe, it } = require('node:test');
const { spawnSync } = require('node:child_process');

const { binScript } = require('../packages/shared/repo-root.js');
// The script reads the product's relay domain from the one constant that owns it
// (packages/shared/product-identity.js RELAY_BASE_DOMAIN) instead of spelling a brand literal; the fixture
// mirrors this layout so that read resolves inside the temp root.
const { RELAY_BASE_DOMAIN } = require('../packages/shared/product-identity.js');
// The model proxy's own policy object, built from the env the stub dev.sh recorded: the same
// factory (and the same suffix rule) the running instance installs, so "what the proxy would
// refuse" is asserted rather than restated.
const { createExternalNetworkPolicy } = require('../packages/shared/network/external-network-guard.js');

const REPO_ROOT = path.resolve(__dirname, '..');
const SCRIPT = binScript('oss-instance.sh', __dirname);

// The shared workspace's directory name is DERIVED, never spelled: the export moves `packages/shared/` to
// `packages/shared/` (the export routing registry's pathMap) and re-spells the script's own path, and
// the commit gate's export-layout phase runs this file in that tree. The script under test reads its
// relay constant from `<script root>/<shared dir>/product-identity.js`; the fixture below places the
// copy wherever THIS tree keeps it, so the same fixture body works in both.
const SHARED_REL = ['packages/shared', 'packages/shared']
  .find((rel) => fs.existsSync(path.join(REPO_ROOT, rel, 'product-identity.js')));
if (!SHARED_REL) throw new Error('fixture: no product-identity.js under a known shared directory');

const PORT = 7000; // a free, non-primary base port: the +4 block is 7000..7004
const GATEWAY_PORT = PORT + 4;
const ROLES = { port: 'MCP_GATEWAY_PORT', config: 'MCP_GATEWAY_CONFIG', token: 'MCP_GATEWAY_ADMIN_TOKEN_FILE' };

// The script's own prefix table (GATEWAY_PREFIXES): the tools tree's prefix and the one the export
// renames it to. In the exported tree the rename makes both entries the same string, so BRANDS is
// what the assertions loop over: every name is still covered, and no case contradicts itself there.
const PREFIXES = ['MEMDA_', 'MEMDA_'];
const BRANDS = [...new Set(PREFIXES)];
function pin(prefix, role) {
  return `${prefix}${role}`;
}

const tmpRoots = [];
function tempDir(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpRoots.push(dir);
  return dir;
}

// A child gets a GIT_*-free environment: a leaked GIT_DIR would retarget the copied script's
// `git rev-parse` at the real checkout.
function gitEnv() {
  const env = { ...process.env };
  for (const name of Object.keys(env)) if (name.startsWith('GIT_')) delete env[name];
  return env;
}

function writeScript(file, body) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, body, { mode: 0o755 });
}

// The fixture: <root>/<bin>/oss-instance.sh (+ stubs) and <root>/<bin>/stub/ for curl and lsof.
// `expectRecord` is for a `start` run: the curl stub then waits (bounded) for the stub dev.sh's
// record, so the readiness loop cannot finish before the environment the test asserts on exists.
function makeFixture({ expectRecord = false } = {}) {
  const root = tempDir('oss-instance-');
  const binDir = path.join(root, path.basename(path.dirname(SCRIPT)));
  const stubDir = path.join(binDir, 'stub');
  const recordFile = path.join(root, 'dev-env.txt');
  fs.mkdirSync(binDir, { recursive: true });
  fs.copyFileSync(SCRIPT, path.join(binDir, path.basename(SCRIPT)));

 // The checkout's own product identity, beside the copied script: `start --network-allowlist-file`
 // reads RELAY_BASE_DOMAIN from it to refuse the product's relay hosts, and the script resolves it
 // as <root>/shared/product-identity.js.
  const sharedDir = path.join(root, SHARED_REL);
  fs.mkdirSync(sharedDir, { recursive: true });
  fs.copyFileSync(path.join(REPO_ROOT, SHARED_REL, 'product-identity.js'), path.join(sharedDir, 'product-identity.js'));

 // The dev.sh stub: records its argv and the WHOLE environment it was handed, then stays alive long
 // enough for the launcher liveness check (bounded, so no process is left behind). The record is
 // written under a temporary name and RENAMED into place: the curl stub below waits only for the
 // record to EXIST, so writing it in place would let the test read it half-written.
  writeScript(path.join(binDir, 'dev.sh'), [
    '#!/bin/bash',
    `{ printf 'argv=%s\\n' "$*"; env | sort; } > ${JSON.stringify(recordFile)}.tmp`,
    `mv ${JSON.stringify(recordFile)}.tmp ${JSON.stringify(recordFile)}`,
    'sleep 2',
    '',
  ].join('\n'));

 // node-bin.sh: the pinned Node the script runs its one inline write with.
  writeScript(path.join(binDir, 'node-bin.sh'), `#!/bin/bash\nprintf '%s\\n' ${JSON.stringify(process.execPath)}\n`);

  writeScript(path.join(stubDir, 'curl'), [
    '#!/bin/bash',
    `if [ -f ${JSON.stringify(path.join(root, 'expect-record'))} ]; then`,
    '  i=0',
    `  while [ ! -f ${JSON.stringify(recordFile)} ] && [ "$i" -lt 200 ]; do i=$((i + 1)); sleep 0.05; done`,
    'fi',
    'echo 200',
    '',
  ].join('\n'));

 // lsof: no listeners, so the pre-start port check sees every port free.
  writeScript(path.join(stubDir, 'lsof'), '#!/bin/bash\nexit 1\n');

  if (expectRecord) fs.writeFileSync(path.join(root, 'expect-record'), '1\n');
  return { root, binDir, stubDir, recordFile, ossDir: path.join(root, 'oss') };
}

// Every name the egress-fence assertions below are about. The RUNNER may itself be inside a fence
// (HTTPS_PROXY set for real) or carry a global NO_PROXY / an agent off-switch, so the child env is
// made deterministic: these names are dropped from the inherited environment and `extraEnv` is the
// only source of them.
const FENCE_VAR_NAMES = [
  'HTTPS_PROXY', 'HTTP_PROXY', 'https_proxy', 'http_proxy',
  'NO_PROXY', 'no_proxy', 'NODE_USE_ENV_PROXY',
  'CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC', 'DISABLE_AUTOUPDATER', 'DISABLE_TELEMETRY',
  'DISABLE_ERROR_REPORTING', 'DO_NOT_TRACK', 'OPENCODE_DISABLE_TELEMETRY',
];

function runInstance(fixture, args, extraEnv = {}) {
  const env = gitEnv();
  for (const name of FENCE_VAR_NAMES) delete env[name];
  return spawnSync('bash', [path.join(fixture.binDir, path.basename(SCRIPT)), ...args], {
    encoding: 'utf8',
    timeout: 30000,
    env: {
      ...env,
      PATH: `${fixture.stubDir}:${process.env.PATH}`,
      OSS_DIR: fixture.ossDir,
      ...extraEnv,
    },
  });
}

// writeAllowlist: a caller-owned allowlist file under the fixture root (0600 unless a mode is
// given). Returns its path, so the caller passes it to `start --network-allowlist-file`.
function writeAllowlist(fixture, text, mode = 0o600) {
  const file = path.join(fixture.root, 'network-allowlist.txt');
  fs.writeFileSync(file, text, { mode });
  fs.chmodSync(file, mode);
  return file;
}

function escapeRe(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function readRecord(fixture) {
  const text = fs.readFileSync(fixture.recordFile, 'utf8');
  const lines = text.split('\n');
  const argv = lines[0].replace(/^argv=/, '');
  const env = {};
  for (const line of lines.slice(1)) {
    const at = line.indexOf('=');
    if (at > 0) env[line.slice(0, at)] = line.slice(at + 1);
  }
  return { argv, env };
}

after(() => {
  for (const dir of tmpRoots) fs.rmSync(dir, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------
// the port policy
// ---------------------------------------------------------------------------

describe('oss-instance port policy: the whole +0..+4 block belongs to the instance', () => {
  it('refuses a base port whose block reaches a primary range, +4 included', () => {
    for (const base of [3452, 3455, 3456, 5000, 5001]) {
      const fixture = makeFixture();
      const run = runInstance(fixture, ['status'], { OSS_CTM_PORT: String(base) });
      assert.notEqual(run.status, 0, `OSS_CTM_PORT=${base} must be refused`);
      assert.match(run.stderr, /refusing port \d+: 5000-5004 and 3456-3460 belong to a primary CTM\/Memda/);
      assert.equal(fs.existsSync(fixture.ossDir), false, 'a refused port creates nothing');
    }
  });

  it('refuses an out-of-range base port before anything is created', () => {
    const fixture = makeFixture();
    const run = runInstance(fixture, ['status'], { OSS_CTM_PORT: '65533' });
    assert.notEqual(run.status, 0);
    assert.match(run.stderr, /\+4 must be a TCP port/);
    assert.equal(fs.existsSync(fixture.ossDir), false);
  });
});

// ---------------------------------------------------------------------------
// the MCP gateway pins
// ---------------------------------------------------------------------------

describe('oss-instance MCP gateway pins', () => {
  it('defaults the gateway to port+4 with its config and token file under OSS_DIR', () => {
    const fixture = makeFixture({ expectRecord: true });
    const run = runInstance(fixture, ['start'], { OSS_CTM_PORT: String(PORT) });
    assert.equal(run.status, 0, run.stderr);
    assert.match(run.stdout, /\[oss\] up/);
    const { argv, env } = readRecord(fixture);
    assert.match(argv, /--reuse --sandbox-home/);
    for (const prefix of PREFIXES) {
      assert.equal(env[pin(prefix, ROLES.port)], String(GATEWAY_PORT), `${prefix} gateway port`);
      assert.equal(env[pin(prefix, ROLES.config)], path.join(fixture.ossDir, 'data', 'mcp-gateway.json'));
      assert.equal(env[pin(prefix, ROLES.token)], path.join(fixture.ossDir, 'data', 'live-data', `mcp-gateway-admin-${GATEWAY_PORT}.token`));
    }
  });

  it('passes through a caller pin inside the block, in either brand spelling', () => {
    const fixture = makeFixture({ expectRecord: true });
    const config = path.join(fixture.ossDir, 'data', 'custom-gateway.json');
    const token = path.join(fixture.ossDir, 'data', 'live-data', 'custom.token');
    const defaultConfig = path.join(fixture.ossDir, 'data', 'mcp-gateway.json');
    const defaultToken = path.join(fixture.ossDir, 'data', 'live-data', `mcp-gateway-admin-${GATEWAY_PORT}.token`);
    const first = BRANDS[0];
    const last = BRANDS[BRANDS.length - 1];
    const run = runInstance(fixture, ['start'], {
      OSS_CTM_PORT: String(PORT),
      [pin(first, ROLES.config)]: config,
      [pin(last, ROLES.token)]: token,
    });
    assert.equal(run.status, 0, run.stderr);
    const { env } = readRecord(fixture);
 // The caller's own spelling wins ...
    assert.equal(env[pin(first, ROLES.config)], config, 'the caller config wins in its own spelling');
    assert.equal(env[pin(last, ROLES.token)], token, 'the caller token file wins in its own spelling');
 // ... and every OTHER distinct spelling keeps the shadow's own pin.
    for (const prefix of BRANDS) {
      if (prefix !== first) assert.equal(env[pin(prefix, ROLES.config)], defaultConfig, 'the other spelling keeps the shadow default');
      if (prefix !== last) assert.equal(env[pin(prefix, ROLES.token)], defaultToken);
    }
  });

  it('refuses a gateway port outside the instance\'s own +4, in either spelling', () => {
    for (const prefix of PREFIXES) {
      const fixture = makeFixture();
      const run = runInstance(fixture, ['start'], {
        OSS_CTM_PORT: String(PORT),
        [pin(prefix, ROLES.port)]: '3458',
      });
      assert.notEqual(run.status, 0, `${prefix} port 3458 must be refused`);
      assert.match(run.stderr, /runs its OWN MCP gateway on the instance port \+4 \(:7004\)/);
      assert.equal(fs.existsSync(fixture.ossDir), false, 'a refused pin starts nothing');
    }
  });

  it('refuses a gateway config or token file outside OSS_DIR', () => {
    for (const prefix of PREFIXES) {
      const fixture = makeFixture();
      const run = runInstance(fixture, ['start'], {
        OSS_CTM_PORT: String(PORT),
        [pin(prefix, ROLES.config)]: path.join(fixture.root, 'outside-gateway.json'),
      });
      assert.notEqual(run.status, 0);
      assert.match(run.stderr, /must stay under OSS_DIR/);
      assert.equal(fs.existsSync(fixture.ossDir), false);
    }
  });
});

// ---------------------------------------------------------------------------
// the scrubbed environment
// ---------------------------------------------------------------------------

describe('oss-instance env -i whitelist', () => {
  it('drops every unrelated CTM_*, brand and provider variable', () => {
    const fixture = makeFixture({ expectRecord: true });
    const run = runInstance(fixture, ['start'], {
      OSS_CTM_PORT: String(PORT),
      CTM_SESSION_ID: 'must-not-leak',
      CTM_INSTANCE_ID: 'must-not-leak',
      CTM_MANAGED_BY_LAUNCHD: '1',
      CTM_SYNC_PEER_TOKEN: 'must-not-leak',
      ANTHROPIC_API_KEY: 'must-not-leak',
      OPENAI_API_KEY: 'must-not-leak',
      MEMDA_API_TOKEN: 'must-not-leak',
      MEMDA_PLUGINS_PATH: '/should/not/leak',
      MEMDA_SESSIONS_DIR: '/should/not/leak',
    });
    assert.equal(run.status, 0, run.stderr);
    const { env } = readRecord(fixture);
    for (const name of ['CTM_SESSION_ID', 'CTM_INSTANCE_ID', 'CTM_MANAGED_BY_LAUNCHD', 'CTM_SYNC_PEER_TOKEN',
      'ANTHROPIC_API_KEY', 'OPENAI_API_KEY', 'MEMDA_API_TOKEN', 'MEMDA_PLUGINS_PATH', 'MEMDA_SESSIONS_DIR']) {
      assert.equal(Object.prototype.hasOwnProperty.call(env, name), false, `${name} reached the instance`);
    }
 // ...while the shadow's own instance vars, its data dir and its MCP gateway pins do reach it.
    assert.equal(env.DEV_CTM_PORT, String(PORT));
    assert.equal(env.DEV_INSTANCE_TAG, `dev-oss-${PORT}`);
    assert.equal(env.MEMDA_DEV_DIR, path.join(fixture.ossDir, 'data'));
    assert.equal(env.MEMDA_PLUGINS_CONFIG, path.join(fixture.ossDir, 'config.json'));
    assert.equal(env.MEMDA_DEV_PLUGIN_HOME, fixture.ossDir, 'the plugin home pin: without it dev.sh re-points MEMDA_PLUGINS_CONFIG at <data>/plugin-home');
    assert.equal(env.MEMDA_MCP_AUTO_CONFIG, '0');
    assert.equal(env[pin(PREFIXES[0], ROLES.port)], String(GATEWAY_PORT));
 // The scrubbed env carries no inherited identity: none of the caller's own HOME/USER came from
 // anywhere but the passwd database.
    assert.equal(env.OSS_DIR, undefined, 'OSS_DIR is consumed by the script, never exported to dev.sh');
  });

  it('passes the shadow off-switches through only with the value 0', () => {
    const fixture = makeFixture({ expectRecord: true });
    const run = runInstance(fixture, ['start'], {
      OSS_CTM_PORT: String(PORT),
      CTM_SUPER_AGENT: '0',
      CTM_QUEUE_AUTOSEND: '0',
      CTM_TELEMETRY: '1',
      [pin(PREFIXES[1], 'TELEMETRY')]: '0',
    });
    assert.equal(run.status, 0, run.stderr);
    const { env } = readRecord(fixture);
    assert.equal(env.CTM_SUPER_AGENT, '0');
    assert.equal(env.CTM_QUEUE_AUTOSEND, '0');
    assert.equal(env[pin(PREFIXES[1], 'TELEMETRY')], '0');
    assert.equal(Object.prototype.hasOwnProperty.call(env, 'CTM_TELEMETRY'), false, 'a non-zero value never passes: nothing can turn a feature on');
  });

  it('reports the gateway in the operator-facing URLs', () => {
    const fixture = makeFixture();
    const run = runInstance(fixture, ['status'], { OSS_CTM_PORT: String(PORT) });
    assert.match(run.stdout, new RegExp(`MCP gateway:   127\\.0\\.0\\.1:${GATEWAY_PORT}`));
    assert.match(run.stdout, new RegExp(`config: ${fixture.ossDir}/data/mcp-gateway\\.json`));
  });
});

// ---------------------------------------------------------------------------
// the egress fence's proxy environment
// ---------------------------------------------------------------------------
// The fence's inner environment starts this script inside a network namespace whose only exit is an
// HTTP CONNECT proxy on loopback, and hands it the four proxy spellings, NO_PROXY/no_proxy,
// NODE_USE_ENV_PROXY=1 and the six agent off-switches. `env -i` rebuilds dev.sh's WHOLE environment
// (tools/oss-instance.sh), so without a pass-through every one of them is dropped and the fenced
// instance cannot reach any upstream. Only a LOOPBACK proxy may be passed on; a remote proxy (or
// credentials in the URL) is refused before anything is created.

const PROXY_PORT = 7450;
const LOOPBACK_PROXY = `http://127.0.0.1:${PROXY_PORT}`;
const OFF_SWITCHES = [
  'CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC', 'DISABLE_AUTOUPDATER', 'DISABLE_TELEMETRY',
  'DISABLE_ERROR_REPORTING', 'DO_NOT_TRACK', 'OPENCODE_DISABLE_TELEMETRY',
];

function innerEnv(overrides = {}) {
  return {
    HTTPS_PROXY: LOOPBACK_PROXY, HTTP_PROXY: LOOPBACK_PROXY,
    https_proxy: LOOPBACK_PROXY, http_proxy: LOOPBACK_PROXY,
    NO_PROXY: '127.0.0.1,localhost,::1', no_proxy: '127.0.0.1,localhost,::1',
    NODE_USE_ENV_PROXY: '1',
    ...Object.fromEntries(OFF_SWITCHES.map((name) => [name, '1'])),
    ...overrides,
  };
}

describe('oss-instance egress fence pass-through', () => {
  it('carries the inner\'s proxy and off-switch environment through to dev.sh', () => {
    const fixture = makeFixture({ expectRecord: true });
    const run = runInstance(fixture, ['start'], { OSS_CTM_PORT: String(PORT), ...innerEnv() });
    assert.equal(run.status, 0, run.stderr);
    const { env } = readRecord(fixture);
    for (const name of ['HTTPS_PROXY', 'HTTP_PROXY', 'https_proxy', 'http_proxy']) {
      assert.equal(env[name], LOOPBACK_PROXY, `${name} must reach dev.sh`);
    }
    assert.equal(env.NO_PROXY, '127.0.0.1,localhost,::1');
    assert.equal(env.no_proxy, '127.0.0.1,localhost,::1');
    assert.equal(env.NODE_USE_ENV_PROXY, '1');
    for (const name of OFF_SWITCHES) {
      assert.equal(env[name], '1', `${name} must reach dev.sh`);
    }
  });

  it('refuses a non-loopback proxy with exit 2 and starts nothing', () => {
    for (const value of [
      'http://proxy.example.test:8080', // a remote proxy
      'http://127.0.0.1:0', // port out of range
      'http://127.0.0.1:65536',
      'https://127.0.0.1:7450', // only http:// may be passed on
      'http://127.0.0.1', // no port
    ]) {
      const fixture = makeFixture();
      const run = runInstance(fixture, ['start'], { OSS_CTM_PORT: String(PORT), ...innerEnv({ HTTPS_PROXY: value }) });
      assert.equal(run.status, 2, `HTTPS_PROXY=${value} must be refused with exit 2\n${run.stderr}`);
      assert.match(run.stderr, /refusing HTTPS_PROXY/, run.stderr);
      assert.equal(fs.existsSync(fixture.recordFile), false, `${value}: dev.sh is never called`);
      assert.equal(fs.existsSync(fixture.ossDir), false, `${value}: a refused proxy creates nothing`);
    }
  });

  it('refuses credentials in a loopback proxy URL', () => {
    const fixture = makeFixture();
    const run = runInstance(fixture, ['start'], {
      OSS_CTM_PORT: String(PORT),
      ...innerEnv({ HTTPS_PROXY: 'http://u:p@127.0.0.1:1' }),
    });
    assert.equal(run.status, 2, run.stderr);
    assert.match(run.stderr, /refusing HTTPS_PROXY/, run.stderr);
    assert.doesNotMatch(run.stderr, /u:p@/, 'a refused proxy value is never echoed (it may carry credentials)');
    assert.equal(fs.existsSync(fixture.ossDir), false);
  });

  it('accepts localhost and the port bounds (1 and 65535)', () => {
    for (const value of ['http://localhost:1', 'http://127.0.0.1:65535', `http://localhost:${PROXY_PORT}`]) {
      const fixture = makeFixture({ expectRecord: true });
      const run = runInstance(fixture, ['start'], { OSS_CTM_PORT: String(PORT), ...innerEnv({ HTTPS_PROXY: value }) });
      assert.equal(run.status, 0, `HTTPS_PROXY=${value}\n${run.stderr}`);
      assert.equal(readRecord(fixture).env.HTTPS_PROXY, value);
    }
  });

  it('passes an off-switch only with the value 1', () => {
    const fixture = makeFixture({ expectRecord: true });
    const run = runInstance(fixture, ['start'], {
      OSS_CTM_PORT: String(PORT),
      ...innerEnv({
        DO_NOT_TRACK: '0',
        DISABLE_TELEMETRY: 'true',
        DISABLE_AUTOUPDATER: '',
 // ...while a real 1 in the same run does pass.
      }),
    });
    assert.equal(run.status, 0, run.stderr);
    const { env } = readRecord(fixture);
    for (const name of ['DO_NOT_TRACK', 'DISABLE_TELEMETRY', 'DISABLE_AUTOUPDATER']) {
      assert.equal(Object.prototype.hasOwnProperty.call(env, name), false, `${name} must not be passed`);
    }
    assert.equal(env.DISABLE_ERROR_REPORTING, '1', 'a 1 value still passes');
  });

  it('without a proxy: no proxy variable reaches dev.sh', () => {
    const fixture = makeFixture({ expectRecord: true });
    const run = runInstance(fixture, ['start'], {
      OSS_CTM_PORT: String(PORT),
 // A caller's own NO_PROXY / NODE_USE_ENV_PROXY, with no proxy: nothing to route through.
      NO_PROXY: 'smuggled.example-three.test',
      NODE_USE_ENV_PROXY: '1',
    });
    assert.equal(run.status, 0, run.stderr);
    const { env } = readRecord(fixture);
    for (const name of ['HTTPS_PROXY', 'HTTP_PROXY', 'https_proxy', 'http_proxy', 'NO_PROXY', 'no_proxy', 'NODE_USE_ENV_PROXY']) {
      assert.equal(Object.prototype.hasOwnProperty.call(env, name), false, `${name} reached dev.sh with no proxy set`);
    }
  });
});

// ---------------------------------------------------------------------------
// the narrow outbound allowlist (start --network-allowlist-file)
// ---------------------------------------------------------------------------
// Nothing is dialed: the policy is built from the env the STUB dev.sh recorded, and every refusal
// happens before a launcher exists at all (no record file). Host names are invented
// (<name>.model-one.test / .example-two.test / .example-three.test); the only real names here are
// the deny-list entries the brief names, plus the product's relay domain, which is READ from
// packages/shared/product-identity.js rather than spelled.

describe('oss-instance network allowlist', () => {
  it('hands a caller-owned 0600 list to dev.sh verbatim, and the proxy policy admits exactly it', () => {
    const fixture = makeFixture({ expectRecord: true });
    const file = writeAllowlist(fixture, [
      '# the routed provider hosts this shadow may reach',
      '',
      'api.model-one.test',
      'models.example-two.test   # inline comment',
      '',
    ].join('\n'));
    const run = runInstance(fixture, ['start', '--network-allowlist-file', file], { OSS_CTM_PORT: String(PORT) });
    assert.equal(run.status, 0, run.stderr);
    const { argv, env } = readRecord(fixture);
    assert.match(argv, /--live-network/, 'the allowlist is what makes dev.sh run the live network');
    assert.equal(env.CTM_DEV_NETWORK_ALLOWLIST, 'api.model-one.test,models.example-two.test',
      'comments, blank lines and surrounding whitespace never reach the list');
 // dev.sh derives CTM_NETWORK_MODE=allowlist + CTM_NETWORK_ALLOWLIST=<this list> (tools/dev.sh:723,
 // which is the value it passes on verbatim and the reason it skips its plugin dev-host append),
 // so the policy the model proxy child installs is exactly this list.
    const policy = createExternalNetworkPolicy({ ...env, CTM_NETWORK_MODE: 'allowlist', CTM_NETWORK_ALLOWLIST: env.CTM_DEV_NETWORK_ALLOWLIST });
    assert.equal(policy.mode, 'allowlist');
    assert.equal(policy.allows('api.model-one.test'), true, 'a listed host is allowed');
    assert.equal(policy.allows('unlisted.example-three.test'), false, 'an unlisted host is refused');
    assert.equal(policy.allows('mcp.slack.com'), false, 'a denied host is refused: it is simply not on the list');
  });

  it('keeps a model host under googleapis.com allowed (exact Google hosts are denied, not the suffix)', () => {
    const fixture = makeFixture({ expectRecord: true });
    const file = writeAllowlist(fixture, 'generativelanguage.googleapis.com\napi.model-one.test\n');
    const run = runInstance(fixture, ['start', '--network-allowlist-file', file], { OSS_CTM_PORT: String(PORT) });
    assert.equal(run.status, 0, run.stderr);
    const { env } = readRecord(fixture);
    assert.equal(env.CTM_DEV_NETWORK_ALLOWLIST, 'generativelanguage.googleapis.com,api.model-one.test');
    const policy = createExternalNetworkPolicy({ ...env, CTM_NETWORK_MODE: 'allowlist', CTM_NETWORK_ALLOWLIST: env.CTM_DEV_NETWORK_ALLOWLIST });
    assert.equal(policy.allows('generativelanguage.googleapis.com'), true, 'the model host stays reachable');
    assert.equal(policy.allows('mail.google.com'), false, 'while Gmail stays refused');
  });

  it('refuses a denied host, names the entry, and never reaches dev.sh', () => {
    const denied = ['slack.com', 'mcp.slack.com', 'slack-edge.com', 'gmail.googleapis.com', 'mail.google.com',
      'calendar.google.com', 'drive.google.com', 'api.github.com', 'ghcr.io', 'x.ts.net', 'box.tailscale.io',
      RELAY_BASE_DOMAIN, `box.${RELAY_BASE_DOMAIN}`,
 // parents of a denied host: the guard's suffix match would admit the denied host through them
      'googleapis.com', 'google.com',
      ...(RELAY_BASE_DOMAIN.split('.').length > 2 ? [RELAY_BASE_DOMAIN.split('.').slice(1).join('.')] : [])];
    for (const host of denied) {
      const fixture = makeFixture();
      const file = writeAllowlist(fixture, `api.model-one.test\n${host}\n`);
      const run = runInstance(fixture, ['start', '--network-allowlist-file', file], { OSS_CTM_PORT: String(PORT) });
      assert.notEqual(run.status, 0, `${host} must be refused`);
      assert.match(run.stderr, /denied: /, run.stderr);
      assert.match(run.stderr, new RegExp(escapeRe(host)), `the refusal must name ${host}`);
      assert.equal(fs.existsSync(fixture.recordFile), false, `${host}: dev.sh is never called`);
      assert.equal(fs.existsSync(fixture.ossDir), false, `${host}: a refused list creates nothing`);
    }
  });

  it('refuses a wildcard, an IP literal, a URL, a port, an empty list and a non-0600 file', () => {
    const cases = [
      ['*.model-one.test\n', 0o600, /no wildcard/],
      ['10.0.0.1\n', 0o600, /IP literals are not allowed/],
      ['2606:4700::1111\n', 0o600, /no scheme, no port and no IPv6 literal/],
      ['https://api.model-one.test\n', 0o600, /no URL, scheme or path/],
      ['api.model-one.test:443\n', 0o600, /no scheme, no port and no IPv6 literal/],
      ['nodot\n', 0o600, /not an exact lowercase DNS host name/],
      ['.leading.example-two.test\n', 0o600, /no leading or trailing dot/],
      ['# comments only\n\n', 0o600, /lists no hosts/],
      ['api.model-one.test\n', 0o644, /mode 0600/],
    ];
    for (const [text, mode, pattern] of cases) {
      const fixture = makeFixture();
      const file = writeAllowlist(fixture, text, mode);
      const run = runInstance(fixture, ['start', '--network-allowlist-file', file], { OSS_CTM_PORT: String(PORT) });
      assert.notEqual(run.status, 0, `${JSON.stringify(text)} must be refused`);
      assert.match(run.stderr, pattern, run.stderr);
      assert.equal(fs.existsSync(fixture.recordFile), false, 'dev.sh is never called');
      assert.equal(fs.existsSync(fixture.ossDir), false, 'a refused list creates nothing');
    }
 // A path that is not a regular file at all: a missing file, and a directory.
    for (const missing of [path.join(makeFixture().root, 'not-written.txt'), makeFixture().root]) {
      const fixture = makeFixture();
      const run = runInstance(fixture, ['start', '--network-allowlist-file', missing], { OSS_CTM_PORT: String(PORT) });
      assert.notEqual(run.status, 0);
      assert.match(run.stderr, /--network-allowlist-file/);
      assert.equal(fs.existsSync(fixture.ossDir), false);
    }
  });

  it('without the option: local-only, no CTM_DEV_NETWORK_ALLOWLIST and no --live-network', () => {
    const fixture = makeFixture({ expectRecord: true });
    const run = runInstance(fixture, ['start'], {
      OSS_CTM_PORT: String(PORT),
 // A caller's own value is dropped with everything else by `env -i`, even now that the option
 // exists: only a validated file may set the child's list.
      CTM_DEV_NETWORK_ALLOWLIST: 'smuggled.example-three.test',
    });
    assert.equal(run.status, 0, run.stderr);
    const { argv, env } = readRecord(fixture);
    assert.doesNotMatch(argv, /--live-network/);
    assert.equal(Object.prototype.hasOwnProperty.call(env, 'CTM_DEV_NETWORK_ALLOWLIST'), false, 'no list reaches dev.sh');
    assert.equal(Object.prototype.hasOwnProperty.call(env, 'CTM_NETWORK_ALLOWLIST'), false, 'the wrapper never sets one');
 // dev.sh's own default for this run: local-only, which refuses a provider host.
    const policy = createExternalNetworkPolicy({ ...env, CTM_NETWORK_MODE: 'local-only' });
    assert.equal(policy.mode, 'local-only');
    assert.equal(policy.allows('api.model-one.test'), false, 'a provider host is refused under local-only');
  });

  it('accepts the allowlist on copied data, while a plain --live-network still refuses there', () => {
    const marker = (fixture) => fs.writeFileSync(path.join(fixture.ossDir, '.copied-from-primary'), '1\n', { mode: 0o600 });

    const copied = makeFixture({ expectRecord: true });
    fs.mkdirSync(copied.ossDir, { recursive: true });
    marker(copied);
    const file = writeAllowlist(copied, 'api.model-one.test\n');
    const run = runInstance(copied, ['start', '--network-allowlist-file', file], { OSS_CTM_PORT: String(PORT) });
    assert.equal(run.status, 0, run.stderr);
    assert.match(readRecord(copied).argv, /--live-network/);

    const plain = makeFixture();
    fs.mkdirSync(plain.ossDir, { recursive: true });
    marker(plain);
    const refused = runInstance(plain, ['start', '--live-network'], { OSS_CTM_PORT: String(PORT) });
    assert.notEqual(refused.status, 0);
    assert.match(refused.stderr, /refusing --live-network on data copied from the primary/);
    assert.equal(fs.existsSync(plain.recordFile), false, 'dev.sh is never reached');
  });

  it('documents the option in --help', () => {
    const fixture = makeFixture();
    const run = runInstance(fixture, ['--help']);
    assert.equal(run.status, 0, run.stderr);
    assert.match(run.stdout, /--network-allowlist-file/);
  });
});
