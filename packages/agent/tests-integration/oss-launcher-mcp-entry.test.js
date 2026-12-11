'use strict';

// Moved out of mcp-inject.test.js: that file sits at the tools/file-size-lint.js 1500-line
// cap, and the launcher seam is a different subject from the mcp-inject writer seam it was appended
// to. The test names and assertions are unchanged -- this is a move, not a rewrite.

// ── The box materializes its OWN memory entry AND its OWN
// endpoint file, inside its OWN sandbox ──────────────────────────────────────────────────────────
//
// tools/oss-instance.sh starts a "memda"/memda-oss box; the entry a hub-created session needs is the
// one CTM's core profile reads out of the box's own `<home>/.claude.json` (packages/ctm/lib/
// lifecycle-wake-experiment.js resolveCoreClaudeMcpServers — a name that is absent is skipped, never
// an error). The launcher therefore writes that entry itself, through the product's own writer.
//
// Closes the gap a proof harness found: the entry's stdio bridge names no port, so the bridge
// resolves one at spawn — MEMDA_PORT env, then CTM_PORT+1, then the code-root endpoint file
// (packages/agent/lib/mcp-endpoint-file.js resolveMcpPorts), then legacy PORT, then 3457. The endpoint write
// lives in the boot-time auto-config run (packages/agent/lib/mcp-ownership.js), which this launcher's
// deliberate MEMDA_MCP_AUTO_CONFIG=0 pin skips — so a box never wrote one, and a client that spawned
// the bridge with no MEMDA_PORT/CTM_PORT fell back to 3457: a DIFFERENT instance's Memda on a
// developer machine, the cross-instance reach we must avoid. The launcher now also records the box's own
// port in the box's own code root, through the same writer, guarded the same way.
//
// NOTHING REAL IS STARTED: the launcher is COPIED into a temp tree beside stub `dev.sh`,
// `node-bin.sh`, `curl` and `lsof`, its OSS_DIR is a temp dir, and its agent package is materialized
// in the temp tree (its children are symlinks to this checkout, except `lib/mcp-endpoint-file.js`,
// which is a byte copy). Node resolves a required module's realpath, so the endpoint writer has to
// physically live in the fixture for its own `__dirname` to place the write inside the temp root —
// a single symlink for the whole package would send the write into the real checkout instead. The
// stub dev.sh reproduces the one thing the launcher depends on from real dev.sh — `--sandbox-home`
// prep creates `<sandbox home>/.claude.json` — and records the environment it was handed. The real
// ~/.memda-oss, the real data homes and ports 3456-3460 / 5000-5004 are untouched.
//
// The stub is DAEMONIZED by the launcher (`nohup ... dev.sh ... &`), so it outlives the launcher:
// the stub answers the readiness probe only after its own prep is on disk (the launcher writes the
// memory entry after that probe, into the config the prep creates), and the teardown below waits for
// the stub's exit marker before removing the fixture root instead of racing its writes.

const { describe, it, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { spawnSync } = require('node:child_process');
const crypto = require('node:crypto');
const { binScript, resolveRepoRoot, resolveAgentDir } = require('@memda/shared/repo-root.js');
const { pickPortNumber } = require('../tests/helpers/reserved-ports.js');

const LAUNCHER_REPO_ROOT = resolveRepoRoot(__dirname);
const LAUNCHER_SCRIPT = binScript('oss-instance.sh', __dirname);
const LAUNCHER_TMP_ROOTS = [];
// Roots with no daemonized stub writer: rm directly, never wait for an exit marker that will not come.
const LAUNCHER_PLAIN_ROOTS = [];
// The agent package (this checkout's memda) and its own endpoint-file writer module, whose realpath
// decides where the launcher's endpoint write lands.
const LAUNCHER_AGENT_DIR = resolveAgentDir(LAUNCHER_REPO_ROOT);
const LAUNCHER_AGENT_REL = path.relative(LAUNCHER_REPO_ROOT, LAUNCHER_AGENT_DIR);
const ENDPOINT_MODULE_REL = path.join('lib', 'mcp-endpoint-file.js');
const ENDPOINT_FILE_NAME = '.mcp-endpoint.json';
// The stub dev.sh's last act: the teardown waits for it before removing the fixture root, because the
// launcher daemonizes that script and it is still writing into the root when the launcher returns.
const LAUNCHER_EXITED_MARKER = 'dev-sh-exited';

function launcherTempDir(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  LAUNCHER_TMP_ROOTS.push(dir);
  return dir;
}

// A temp dir the launcher never runs in (a decoy package tree): no stub dev.sh writes into it, so
// there is no exit marker to wait for — rm it directly.
function launcherPlainTempDir(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  LAUNCHER_PLAIN_ROOTS.push(dir);
  return dir;
}

// The launcher reads its relay constant from `<script root>/<shared dir>/product-identity.js`; the
// fixture mirrors whichever layout this tree uses.
function launcherSharedRel() {
  return ['shared', 'packages/shared']
    .find((rel) => fs.existsSync(path.join(LAUNCHER_REPO_ROOT, rel, 'product-identity.js')));
}

// Materialize the agent package at `dir` inside the fixture: a REAL directory whose children are
// symlinks to this checkout, except `lib/mcp-endpoint-file.js` which is a byte COPY. Node resolves a
// required module's realpath, so the endpoint writer only places `<pkg>/.mcp-endpoint.json` inside
// the fixture when the module itself physically lives there; a whole-package symlink would resolve
// back into the real checkout and the write would land in the source tree.
function materializeAgentDir(dir) {
  fs.mkdirSync(dir, { recursive: true });
  for (const name of fs.readdirSync(LAUNCHER_AGENT_DIR)) {
    // `.mcp-endpoint.json` is left out even if a stray one exists: a symlink here would make the
    // writer's target an alias of the real checkout's file rather than a fresh temp file.
    if (name === 'lib' || name === ENDPOINT_FILE_NAME) continue;
    fs.symlinkSync(path.join(LAUNCHER_AGENT_DIR, name), path.join(dir, name));
  }
  const libDst = path.join(dir, 'lib');
  fs.mkdirSync(libDst, { recursive: true });
  for (const name of fs.readdirSync(path.join(LAUNCHER_AGENT_DIR, 'lib'))) {
    if (name === path.basename(ENDPOINT_MODULE_REL)) continue;
    fs.symlinkSync(path.join(LAUNCHER_AGENT_DIR, 'lib', name), path.join(libDst, name));
  }
  fs.copyFileSync(path.join(LAUNCHER_AGENT_DIR, ENDPOINT_MODULE_REL), path.join(libDst, path.basename(ENDPOINT_MODULE_REL)));
}

async function makeLauncherFixture({ ossDirViaSymlinkedAncestor = false, agentDirOutsideRoot = false } = {}) {
  const root = launcherTempDir('oss-mcp-entry-');
  const binDir = path.join(root, path.basename(path.dirname(LAUNCHER_SCRIPT)));
  const stubDir = path.join(binDir, 'stub');
  // `ossDirViaSymlinkedAncestor` reaches OSS_DIR through a symlink (macOS /tmp -> /private/tmp, a
  // symlinked home): the write target itself is a plain directory, only an ANCESTOR is a link.
  let ossDir = path.join(root, 'oss');
  if (ossDirViaSymlinkedAncestor) {
    fs.mkdirSync(path.join(root, 'real'), { recursive: true });
    fs.symlinkSync(path.join(root, 'real'), path.join(root, 'link'), 'dir');
    ossDir = path.join(root, 'link', 'oss');
  }
  fs.mkdirSync(stubDir, { recursive: true });
  fs.copyFileSync(LAUNCHER_SCRIPT, path.join(binDir, path.basename(LAUNCHER_SCRIPT)));
  const sharedRel = launcherSharedRel();
  if (sharedRel) {
    fs.mkdirSync(path.join(root, sharedRel), { recursive: true });
    fs.copyFileSync(path.join(LAUNCHER_REPO_ROOT, sharedRel, 'product-identity.js'),
      path.join(root, sharedRel, 'product-identity.js'));
  }
  // The launcher finds its agent package beside the checkout root (`<root>/<agent dir>`); the
  // directory's own spelling relative to the root comes from the resolver, so this file spells no
  // layout and reads the same in tools and in the export.
  const agentStub = path.join(root, LAUNCHER_AGENT_REL);
  fs.mkdirSync(path.dirname(agentStub), { recursive: true });
  let agentDecoy = '';
  if (agentDirOutsideRoot) {
    // A package that physically resolves OUTSIDE the checkout (a hub's or another instance's tree):
    // the code-root guard must refuse the endpoint write, so this box's port is never recorded there.
    agentDecoy = launcherPlainTempDir('oss-agent-decoy-');
    materializeAgentDir(agentDecoy);
    fs.symlinkSync(agentDecoy, agentStub, 'dir');
  } else {
    materializeAgentDir(agentStub);
  }
  fs.mkdirSync(ossDir, { recursive: true });

  // The stub dev.sh: records argv + the WHOLE environment it was handed, reproduces dev.sh's own
  // --sandbox-home prep for `<sandbox home>/.claude.json`, marks the prep done, then stays alive
  // briefly (bounded, so no process is left behind) and writes its exit marker last. The launcher
  // daemonizes this script, so the teardown waits for that marker before removing the root.
  const recordFile = path.join(root, 'dev-env.txt');
  const preparedMarker = path.join(root, 'dev-sh-prepared');
  const exitedMarker = path.join(root, LAUNCHER_EXITED_MARKER);
  const sandboxHome = path.join(ossDir, 'home');
  fs.writeFileSync(path.join(binDir, 'dev.sh'), [
    '#!/bin/bash',
    `{ printf 'argv=%s\\n' "$*"; env | sort; } > ${JSON.stringify(recordFile)}.tmp`,
    `mv ${JSON.stringify(recordFile)}.tmp ${JSON.stringify(recordFile)}`,
    `mkdir -p ${JSON.stringify(path.join(sandboxHome, '.claude'))}`,
    `printf '{"tui":"fullscreen"}\\n' > ${JSON.stringify(path.join(sandboxHome, '.claude', 'settings.json'))}`,
    `printf '{"hasCompletedOnboarding":true,"projects":{}}\\n' > ${JSON.stringify(path.join(sandboxHome, '.claude.json'))}`,
    `printf 'prepared\\n' > ${JSON.stringify(preparedMarker)}`,
    'sleep 1',
    `printf 'exited\\n' > ${JSON.stringify(exitedMarker)}`,
    '',
  ].join('\n'), { mode: 0o755 });
  // The pinned Node the launcher runs its inline write with.
  fs.writeFileSync(path.join(binDir, 'node-bin.sh'), `#!/bin/bash\nprintf '%s\\n' ${JSON.stringify(process.execPath)}\n`, { mode: 0o755 });
  // The box answers /livez and /healthz only once the prep above is on disk, the way a real box
  // cannot answer before dev.sh has built its data homes. The launcher writes the memory entry
  // AFTER this probe, so an unconditional `echo 200` would let the write race the very
  // `<sandbox home>/.claude.json` the writer detects a client config through.
  fs.writeFileSync(path.join(stubDir, 'curl'), [
    '#!/bin/bash',
    'for ((i = 0; i < 40; i++)); do',
    `  [ -f ${JSON.stringify(preparedMarker)} ] && { echo 200; exit 0; }`,
    '  sleep 0.05',
    'done',
    'echo 503',
    '',
  ].join('\n'), { mode: 0o755 });
  fs.writeFileSync(path.join(stubDir, 'lsof'), '#!/bin/bash\nexit 1\n', { mode: 0o755 });

  const port = await pickPortNumber();
  return {
    root, ossDir, recordFile, stubDir, port, agentStub, agentDecoy,
    endpointFile: path.join(agentStub, ENDPOINT_FILE_NAME),
    endpointModule: path.join(agentStub, ENDPOINT_MODULE_REL),
    script: path.join(binDir, path.basename(LAUNCHER_SCRIPT)),
    makeSymlinkedSandboxHome() {
      // A sandbox home that is a SYMLINK away from `<OSS_DIR>/home` — the shape a guarded write must
      // refuse, because the writer would otherwise land in whatever that link points at.
      const decoy = path.join(root, 'decoy-home');
      fs.mkdirSync(decoy, { recursive: true });
      fs.symlinkSync(decoy, path.join(ossDir, 'home'), 'dir');
      return decoy;
    },
  };
}

// The port a stdio bridge spawned with NO MEMDA_PORT / CTM_PORT / PORT resolves: a real child
// process, an empty environment and the very module the bridge calls (packages/agent/bin/memda-mcp-stdio/
// init/01.js wires S.resolveMemdaPort to this module). Passing no file argument makes the child read
// the module's own default endpoint path — exactly what a spawned bridge does.
function resolveSpawnedBridgePort(modulePath) {
  const run = spawnSync(process.execPath, [
    '-e', 'process.stdout.write(String(require(process.argv[1]).resolveMemdaPort({})))', modulePath,
  ], { encoding: 'utf8', env: {} });
  assert.equal(run.status, 0, `the bridge-resolution child failed: ${run.stderr}`);
  return Number(run.stdout);
}


function runLauncher(fixture, args = ['start']) {
  return spawnSync('/bin/bash', [fixture.script, ...args], {
    cwd: fixture.root,
    encoding: 'utf8',
    timeout: 120000,
    env: {
      ...process.env,
      PATH: `${fixture.stubDir}:${process.env.PATH}`,
      OSS_DIR: fixture.ossDir,
      OSS_CTM_PORT: String(fixture.port),
    },
  });
}

function readLauncherEnv(fixture) {
  const env = {};
  for (const line of fs.readFileSync(fixture.recordFile, 'utf8').split('\n')) {
    const at = line.indexOf('=');
    if (at > 0) env[line.slice(0, at)] = line.slice(at + 1);
  }
  return env;
}

// The real HOME's client-config files, and what this run must not do to them: create, rewrite or
// even re-mtime. A missing file is recorded as missing.
function realHomeFingerprint() {
  const home = os.homedir();
  const rels = ['.claude.json', '.claude/mcp.json', '.claude/CLAUDE.md', '.codex/config.toml', '.memda/mcp-removed.json'];
  const out = {};
  for (const rel of rels) {
    const file = path.join(home, rel);
    try {
      const stat = fs.statSync(file);
      out[rel] = `${crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex')} ${stat.mtimeMs} ${stat.size}`;
    } catch {
      out[rel] = 'absent';
    }
  }
  return out;
}

// The launcher daemonizes the stub dev.sh, so a fixture root can still be written to after the
// launcher returns. Wait (bounded) for that script's exit marker, then remove the root — retrying a
// recursive rm that lost the race — so teardown can never fail on ENOTEMPTY. A root that still will
// not go away throws: loud, never a silent leftover.
function removeLauncherRoot(root) {
  const deadline = Date.now() + 15000;
  while (!fs.existsSync(path.join(root, LAUNCHER_EXITED_MARKER)) && Date.now() < deadline) {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25);
  }
  for (let attempt = 0; ; attempt += 1) {
    try {
      fs.rmSync(root, { recursive: true, force: true });
      return;
    } catch (error) {
      if (attempt >= 20 || (error.code !== 'ENOTEMPTY' && error.code !== 'EBUSY')) throw error;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
    }
  }
}

// Teardown for one test: the plain decoy trees first (a direct rm), then the launcher roots (each
// waiting for its stub dev.sh to exit). Both lists are shared, so whichever describe is running
// cleans up everything that test created.
function cleanupLauncherRoots() {
  while (LAUNCHER_PLAIN_ROOTS.length) fs.rmSync(LAUNCHER_PLAIN_ROOTS.pop(), { recursive: true, force: true });
  while (LAUNCHER_TMP_ROOTS.length) removeLauncherRoot(LAUNCHER_TMP_ROOTS.pop());
}

describe("the box writes its OWN memory MCP entry", () => {
  afterEach(() => {
    cleanupLauncherRoots();
  });

  it('boots with mcpServers["memda"] in its own sandbox home, self-relative (no host, no port)', async () => {
    const fixture = await makeLauncherFixture();
    const realBefore = realHomeFingerprint();

    const run = runLauncher(fixture);
    assert.equal(run.status, 0, `${run.stdout}\n${run.stderr}`);

    const claudeJson = path.join(fixture.ossDir, 'home', '.claude.json');
    assert.ok(fs.existsSync(claudeJson), `the sandbox home carries the box's own client config: ${run.stdout}\n${run.stderr}`);
    const doc = JSON.parse(fs.readFileSync(claudeJson, 'utf8'));
    // The box's OWN entry, by whatever name the product's writer gives it: exactly one, and it is
    // the name CTM's core profile resolves out of this home (mcp-endpoint-file.test.js pins that
    // name to CORE_MCP_SERVERS, so the literal is asserted once, where the two projects meet).
    const names = Object.keys(doc.mcpServers || {});
    assert.equal(names.length, 1, `exactly the box's own memory entry in ${claudeJson}: ${JSON.stringify(doc)}`);
    const entry = doc.mcpServers[names[0]];
    assert.ok(entry, `the box's own memory entry in ${claudeJson}: ${JSON.stringify(doc)}`);

    // self-relative locator: the stdio bridge, no hostname and no port of its own or of any
    // other instance. The bridge resolves MEMDA_PORT at spawn on this box.
    assert.equal(entry.type, 'stdio');
    const serialized = JSON.stringify(entry);
    assert.equal(/https?:\/\//.test(serialized), false, `no host in the entry: ${serialized}`);
    assert.equal(/:\d{2,5}(\/|"|$)/.test(serialized), false, `no host:port in the entry: ${serialized}`);
    assert.match(entry.args[0], /memda-mcp-stdio\.js$/, serialized);
    assert.ok(fs.existsSync(entry.command), `the bridge command resolves on this machine: ${entry.command}`);
    assert.ok(fs.existsSync(entry.args[0]), `the bridge script resolves on this machine: ${entry.args[0]}`);

    // dev.sh still gets its documented instance-side pin; the wrapper is the writer for this box.
    assert.equal(readLauncherEnv(fixture).MEMDA_MCP_AUTO_CONFIG, '0');
    // ...and the write landed in the sandbox home, never in the real one.
    assert.deepEqual(realHomeFingerprint(), realBefore);
  });

  it('refuses, non-fatally, when the write target is not the sandbox home — and touches no real $HOME file', async () => {
    const fixture = await makeLauncherFixture();
    const decoy = fixture.makeSymlinkedSandboxHome();
    const realBefore = realHomeFingerprint();

    const run = runLauncher(fixture);
    assert.equal(run.status, 0, `a refused write is non-fatal: ${run.stdout}\n${run.stderr}`);
    assert.match(run.stderr, /memory MCP entry: refusing to write/, run.stderr);
    assert.match(run.stderr, /is not the sandbox home/, run.stderr);

    // The guard refused BEFORE any write: the directory the symlink points at carries only what the
    // stub dev.sh itself prepared, and no memory entry.
    const decoyDoc = path.join(decoy, '.claude.json');
    if (fs.existsSync(decoyDoc)) {
      assert.equal(JSON.parse(fs.readFileSync(decoyDoc, 'utf8')).mcpServers, undefined, 'the refused target holds no mcpServers');
    }
    assert.deepEqual(realHomeFingerprint(), realBefore, 'no file under the real HOME was created, modified or re-mtimed');
  });

  // The guard compares PHYSICALLY on both sides (realpath). A path-literal comparison would refuse
  // here, and a refusal means no memory entry at all for the box -- the exact silent regression
  // this change exists to end. (Before the realpath comparison the launcher refused with:
  // "refusing to write -- <real>/oss/home is not the sandbox home <link>/oss/home".)
  it('a symlinked ANCESTOR of OSS_DIR is not a refusal: the write still lands in the sandbox home', async () => {
    const fixture = await makeLauncherFixture({ ossDirViaSymlinkedAncestor: true });
    const run = runLauncher(fixture);
    assert.equal(run.status, 0, `${run.stdout}\n${run.stderr}`);
    assert.doesNotMatch(run.stderr, /refusing to write/, run.stderr);
    assert.match(run.stdout, /memory MCP entry: .*written in /, `${run.stdout}\n${run.stderr}`);

    const doc = JSON.parse(fs.readFileSync(path.join(fixture.ossDir, 'home', '.claude.json'), 'utf8'));
    const names = Object.keys(doc.mcpServers || {});
    assert.ok(names.length === 1 && doc.mcpServers[names[0]], `the box's own memory entry behind the symlink: ${JSON.stringify(doc)}`);
  });
});

describe("the box records its OWN endpoint file", () => {
  afterEach(() => {
    cleanupLauncherRoots();
  });

  // The regression the gap describes: before the launcher boots, a bridge spawned with no
  // MEMDA_PORT / CTM_PORT / PORT reads no endpoint file and falls back to 3457 — a DIFFERENT
  // instance's Memda on a developer machine. After the boot it resolves THIS box's own port from the
  // endpoint file the launcher wrote, with no environment at all.
  it('writes its own Memda port to its own code root, and an env-less bridge resolves it', async () => {
    const fixture = await makeLauncherFixture();
    const realBefore = realHomeFingerprint();

    // BEFORE: the gap, measured. The un-booted box has no endpoint file, so the env-less bridge
    // falls back to the 3457 default.
    assert.equal(fs.existsSync(fixture.endpointFile), false, `no endpoint file before boot: ${fixture.endpointFile}`);
    assert.equal(resolveSpawnedBridgePort(fixture.endpointModule), 3457, 'the un-booted box falls back to the 3457 default');

    const run = runLauncher(fixture);
    assert.equal(run.status, 0, `${run.stdout}\n${run.stderr}`);
    assert.match(run.stdout, /memory MCP endpoint: wrote /, `${run.stdout}\n${run.stderr}`);

    // The file exists in the box's OWN code root and names the box's own Memda port
    // (CTM_PORT + 1) — not 3457, not a hub value.
    assert.ok(fs.existsSync(fixture.endpointFile), `the box wrote its own endpoint file: ${run.stdout}\n${run.stderr}`);
    const doc = JSON.parse(fs.readFileSync(fixture.endpointFile, 'utf8'));
    assert.equal(doc.memdaPort, fixture.port + 1, `the box's own Memda port: ${JSON.stringify(doc)}`);
    assert.equal(doc.ctmPort, fixture.port, `the box's own CTM port: ${JSON.stringify(doc)}`);
    assert.notEqual(doc.memdaPort, 3457, 'never the default that names another instance');

    // A bridge with NEITHER MEMDA_PORT NOR CTM_PORT (nor PORT) now resolves the box's own
    // port — via the endpoint file, with no inherited environment.
    assert.equal(resolveSpawnedBridgePort(fixture.endpointModule), fixture.port + 1, 'the box resolves its own Memda');

    // A second boot rewrites the file atomically (the writer is tmp+rename) — still exactly
    // one file, still the box's own ports, no leftover tmp.
    const run2 = runLauncher(fixture);
    assert.equal(run2.status, 0, `${run2.stdout}\n${run2.stderr}`);
    const again = JSON.parse(fs.readFileSync(fixture.endpointFile, 'utf8'));
    assert.equal(again.memdaPort, fixture.port + 1, `still the box's own Memda port: ${JSON.stringify(again)}`);
    assert.equal(again.ctmPort, fixture.port, `still the box's own CTM port: ${JSON.stringify(again)}`);
    const leftovers = fs.readdirSync(path.dirname(fixture.endpointFile)).filter((n) => n.startsWith(`${ENDPOINT_FILE_NAME}.`));
    assert.deepEqual(leftovers, [], 'the atomic write leaves no tmp file behind');

    assert.deepEqual(realHomeFingerprint(), realBefore, 'nothing under the real HOME was created or modified');
  });

  // The guard refuses — logged, non-fatal, the box still boots — when the agent package
  // physically resolves OUTSIDE this box's code root (a hub's or another instance's tree). The
  // endpoint write must never record this box's port there.
  it('refuses the endpoint write when the package resolves outside the box code root', async () => {
    const fixture = await makeLauncherFixture({ agentDirOutsideRoot: true });
    const realBefore = realHomeFingerprint();

    const run = runLauncher(fixture);
    assert.equal(run.status, 0, `a refused write is non-fatal: ${run.stdout}\n${run.stderr}`);
    assert.match(run.stderr, /memory MCP endpoint: refusing to write/, run.stderr);
    assert.match(run.stderr, /is outside this box's code root/, run.stderr);

    // Nothing landed in the out-of-root package tree...
    assert.equal(fs.existsSync(path.join(fixture.agentDecoy, ENDPOINT_FILE_NAME)), false, 'the refused package tree holds no endpoint file');
    // ...and only the endpoint write was skipped: the box still materialized its own memory entry.
    const doc = JSON.parse(fs.readFileSync(path.join(fixture.ossDir, 'home', '.claude.json'), 'utf8'));
    assert.ok(Object.keys(doc.mcpServers || {}).length === 1, `the memory entry is unaffected by the refusal: ${JSON.stringify(doc)}`);

    assert.deepEqual(realHomeFingerprint(), realBefore, 'nothing under the real HOME was created, modified or re-mtimed');
  });
});
