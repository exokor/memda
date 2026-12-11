'use strict';
// @test-inputs: ../tools/test-gate.sh ../tools/node-bin.sh

// Every npm phase in tools/test-gate.sh runs the npm CO-LOCATED with the pinned node
// ($GATE_NPM), never a bare `npm`/`npx` from whatever PATH the caller had: on a non-login ssh PATH
// there may be no npm, and ctm-lint/memda-lint would exit 127.
//
// (a) static -- no phase_cmd / build_node_phase_command / run_render_phase command string invokes bare npm/npx.
// (b) runtime -- the toolchain lines at the top of tools/test-gate.sh, run with every
// variable dropped and PATH=/usr/bin:/bin, yield a $GATE_NPM that
// prints the co-located npm's version through `bash -c` (the
// phase_cmd / build_node_phase_command transport).
//
// Test hygiene: no module-top process.env mutation; the child gets an explicit env.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { spawnSync } = require('node:child_process');

const REPO_ROOT = path.resolve(__dirname, '..');
const { binScript } = require('../packages/shared/repo-root');
// The gate script and the runtime resolver, from this tree's own entry-script directory
// ('tools/…' here, 'tools/…' in the OSS export), and that repository-relative spelling for messages.
const GATE = binScript('test-gate.sh', __dirname);
const GATE_LABEL = path.relative(REPO_ROOT, GATE);
const NODE_BIN = binScript('node-bin.sh', __dirname);
// This repository's own node pin: the file tools/node-bin.sh enforces and CI's actions/setup-node
// reads (`node-version-file: .node-version`). The expectation is read from HERE (see below).
const NODE_PIN_FILE = '.node-version';
const PIN = fs.readFileSync(path.join(REPO_ROOT, NODE_PIN_FILE), 'utf8').trim().replace(/^v/, '');
// The real (passwd) HOME, as an ssh/launchd gate shell has it: the pinned node lives under it
// (~/.memda/notarized-node on macOS, ~/.nvm or fnm on Linux), and the hermetic launcher has
// repointed process.env.HOME at a fixture. tools/node-bin.sh only reads there.
const REAL_HOME = os.userInfo().homedir;

// A phase_cmd / build_node_phase_command / run_render_phase call site, in either arity:
// a bare phase key (`phase_cmd ctm-lint "<cmd>"`) or a quoted one
// (`run_render_phase "<key>" "<cmd>"`).
// The captured group is the COMMAND STRING -- the only place a bare npm/npx could hide.
const PHASE_CALL_SITE = /\b(?:phase_cmd|build_node_phase_command|run_render_phase)\b/g;
const PHASE_COMMAND = /(?:^|[\s(])(?:phase_cmd|build_node_phase_command|run_render_phase)\s+(?:"[^"]*"|[^\s"]+)\s+"([^"]*)"/g;
const PHASE_DEFINITION = /^\s*(?:function\s+)?[A-Za-z_]\w*\s*\(\)\s*\{/;

/** Every phase command string in tools/test-gate.sh, plus any call site whose shape
 * this scan could not read (so a new arity fails loudly instead of silently
 * dropping out of coverage). */
function phaseCommandArguments(source) {
  const found = [];
  const unread = [];
  source.split('\n').forEach((line, index) => {
    if (/^\s*#/.test(line) || PHASE_DEFINITION.test(line)) return;
    const sites = [...line.matchAll(PHASE_CALL_SITE)].length;
    if (sites === 0) return;
    const arguments_ = [...line.matchAll(PHASE_COMMAND)].map((match) => match[1]);
    for (const argument of arguments_) found.push({ line: index + 1, argument });
    if (arguments_.length !== sites) {
      unread.push(`${GATE_LABEL}:${index + 1}: ${sites} call site(s), ${arguments_.length} command string(s)`);
    }
  });
  return { found, unread };
}

// A bare invocation of npm/npx: the token, unquoted, at a shell word boundary. The
// approved form is the pre-quoted `$GATE_NPM`, whose expansion is `'<node>' '<npm-cli.js>'`.
const BARE_PACKAGE_RUNNER = /(?:^|[\s'"=;|&(])(?:npm|npx)(?=[\s'"]|$)/;

function run(command, args, options = {}) {
  return spawnSync(command, args, { encoding: 'utf8', ...options });
}

test('no phase command in the gate script invokes a bare npm/npx', () => {
  const source = fs.readFileSync(GATE, 'utf8');
  const { found, unread } = phaseCommandArguments(source);
  assert.deepEqual(unread, [], `unreadable phase_cmd/build_node_phase_command/run_render_phase call site(s) -- extend this scanner:\n${unread.join('\n')}`);
  assert.ok(found.length >= 20, `expected the phase command strings to be found, saw ${found.length}`);
  for (const expected of ['$GATE_NPM run lint', '$GATE_NPM run test:render:smoke']) {
    assert.ok(
      found.some(({ argument }) => argument.includes(expected)),
      `the scan must discover the phase command using ${expected} (else this check is stale)`,
    );
  }

  const offenders = found
    .filter(({ argument }) => BARE_PACKAGE_RUNNER.test(argument))
    .map(({ line, argument }) => `${GATE_LABEL}:${line}: ${argument}`);
  assert.deepEqual(offenders, [], `phase commands must use $GATE_NPM, never bare npm/npx:\n${offenders.join('\n')}`);
});

test('with PATH=/usr/bin:/bin the gate resolves npm next to the pinned node', () => {
  const source = fs.readFileSync(GATE, 'utf8');
  const toolchain = source.split('\n').filter((line) => /^(export PATH=|GATE_NODE=|GATE_NPM=)/.test(line));
  assert.equal(toolchain.length, 3, `expected the PATH, GATE_NODE and GATE_NPM lines, got:\n${toolchain.join('\n')}`);
  const shq = (v) => `'${String(v).replace(/'/g, `'\\''`)}'`;
  const script = `SCRIPT_ROOT=${shq(REPO_ROOT)}\n${toolchain.join('\n')}\nprintf '%s\\n' "$GATE_NODE"\nbash -c "$GATE_NPM --version"`;
 // The real (passwd) HOME, as an ssh/launchd gate shell has it: the pinned node lives under it
 // (~/.memda/notarized-node on macOS, ~/.nvm or fnm on Linux), and the hermetic launcher has
 // repointed process.env.HOME at a fixture. tools/node-bin.sh only reads there.
  const res = run('/bin/bash', ['-c', script], { env: { HOME: os.userInfo().homedir, PATH: '/usr/bin:/bin' } });
  assert.equal(res.status, 0, `stderr:\n${res.stderr}`);
  const [nodeBin, version] = res.stdout.trim().split('\n');
  assert.ok(path.isAbsolute(nodeBin), `GATE_NODE must resolve to an absolute node, got ${JSON.stringify(nodeBin)}`);

 // What this tree pins is the TREE's own business: `<repo>/.node-version` -- the file CI's
 // actions/setup-node reads (`node-version-file: .node-version`), and the one tools/node-bin.sh
 // enforces. The expectation is read from HERE, never from a guessed host layout, so the test
 // states a property of the repository and not of the box the gate happens to run on.
  const pin = fs.readFileSync(path.join(REPO_ROOT, NODE_PIN_FILE), 'utf8').trim().replace(/^v/, '');
  const resolvedNode = run(nodeBin, ['--version']).stdout.trim().replace(/^v/, '');
  assert.equal(resolvedNode, pin, `$GATE_NODE (${nodeBin}) must be the node ${NODE_PIN_FILE} pins (v${pin}), got v${resolvedNode}`);

 // ...and the npm it ran is the one CO-LOCATED with that node: $GATE_NPM spells its expansion
 // `'$GATE_NODE' '<node root>/lib/node_modules/npm/bin/npm-cli.js'`, so the cli path is derived
 // from the resolved node rather than assumed, and its own package.json is the version oracle.
  const npmPackage = path.join(path.dirname(path.dirname(nodeBin)), 'lib', 'node_modules', 'npm', 'package.json');
  assert.equal(version, JSON.parse(fs.readFileSync(npmPackage, 'utf8')).version);
});

// ── the pin ROOT: resolved by the tree's own MARKER, in BOTH shipped layouts ──────────────────────
//
// tools/node-bin.sh's root walk used to identify an application root by TWO of its directory NAMES,
// which do not match every layout: the OSS export relocates the packages, so the
// probe matched no tree there, PIN_ROOT stayed empty and the SOURCE branch took its documented
// fall-through -- PATH node. A bare `/usr/bin/node` then ran the gate, and every `$GATE_NPM` phase
// died on a missing npm-cli.js.
//
// The root is now found by what the tree IS: the root `package.json` carrying the runtime marker the
// rest of the tree resolves by (packages/shared/repo-root.js MARKER_KEY), which both layouts keep. The two
// rows below are the two shapes, taking their project-directory NAMES from the repository's own
// layout table -- the only thing the old probe keyed on -- so neither layout is spelled here (a
// literal naming either one fails tools/layout-literal-lint.js; `workspaceDir` is that lint's own
// recommended form, as tests/generate-feature-manifest.test.js uses it). The script directory is THIS
// tree's, taken from the script the fixture copies.

const { projectDirs, NAME_TO_PROJECT } = require('../tools/lib-repo-layout');
const AGENT_ID = NAME_TO_PROJECT.get('@memda/agent');
const CTM_ID = NAME_TO_PROJECT.get('@memda/ctm');
const TREE_DIRS = projectDirs(REPO_ROOT);
// The export's spelling of a project's workspace directory (`workspaceDir` is the form
// tools/layout-literal-lint.js recommends, and tests/generate-feature-manifest.test.js already uses).
const workspaceDir = (project) => [...NAME_TO_PROJECT]
  .find(([name, id]) => id === project && name.includes('/') && !name.startsWith('@'))[0];
const LAYOUTS = [
  { name: 'tools', projectDirs: [TREE_DIRS[AGENT_ID], TREE_DIRS[CTM_ID]] },
  { name: 'oss export', projectDirs: [workspaceDir(AGENT_ID), workspaceDir(CTM_ID)] },
];
// A version no host has, so the pinned-node-missing path is reached deterministically.
const ABSENT_PIN = '99.99.99';

const tempDirs = [];
function makeTempDir(prefix) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  tempDirs.push(dir);
  return dir;
}

test.after(() => {
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

/** An application root of `layout`, holding this tree's OWN root manifest (whatever runtime marker
 * this tree's copy of the resolver greps for), its OWN node-bin.sh, the pin, and the layout's
 * project-directory names. The script keeps THIS tree's script-directory name, so it finds its
 * metadata-bootstrap helper where its own text looks for it; that helper is a one-line STAND-IN
 * printing the SOURCE role -- this test is about the pin ROOT, and the real helper's require closure
 * is the whole tree (tests-integration/node-bin-bootstrap.test.js owns that half). */
function makeAppRoot(layout, pin) {
  const root = makeTempDir(`node-bin-root-${layout.name.replace(/\W+/g, '-')}-`);
  const binDir = path.join(root, path.basename(path.dirname(NODE_BIN)));
  fs.mkdirSync(binDir, { recursive: true });
  for (const dir of layout.projectDirs) fs.mkdirSync(path.join(root, dir), { recursive: true });
  fs.copyFileSync(path.join(REPO_ROOT, 'package.json'), path.join(root, 'package.json'));
  fs.writeFileSync(path.join(root, NODE_PIN_FILE), `${pin}\n`);
  fs.copyFileSync(NODE_BIN, path.join(binDir, 'node-bin.sh'));
  fs.writeFileSync(path.join(binDir, 'managed-node-bin.js'), "process.stdout.write('source\\n');\n");
  return path.join(binDir, 'node-bin.sh');
}

/** Run the copied resolver with an explicit env (never this process's): a HOME the caller chose and
 * a PATH (`/usr/bin:/bin`) pointing at a node other than the one under test. */
function runResolver(script, home) {
  return run('/bin/bash', [script], { env: { HOME: home, PATH: '/usr/bin:/bin' } });
}

for (const layout of LAYOUTS) {
  test(`the resolver finds the pin root by the tree's marker, not its directory names (${layout.name} layout)`, () => {
    const script = makeAppRoot(layout, PIN);
    const res = runResolver(script, REAL_HOME);
    assert.equal(res.status, 0, `stderr:\n${res.stderr}`);
    const nodeBin = res.stdout.trim();
    assert.ok(path.isAbsolute(nodeBin), `the resolver must print an absolute node, got ${JSON.stringify(nodeBin)}`);
 // The pin, not the PATH node -- the whole point of the SOURCE branch, in either layout.
    const version = run(nodeBin, ['--version']).stdout.trim().replace(/^v/, '');
    assert.equal(version, PIN, `resolved ${nodeBin} (v${version}) must be the pinned v${PIN}`);
  });
}

for (const layout of LAYOUTS) {
  test(`a pin the resolved root declares but cannot find fails loudly, never by PATH node (${layout.name} layout)`, () => {
    const home = makeTempDir('node-bin-home-');
 // A node under the fake HOME's own manager path, at the (absent) pinned version: a candidate the
 // ladder must refuse on its exact-version gate, and the only bootstrap this PATH has off Linux.
 // Spelled as a template, not path.join: `<...>/bin/node` is the manager layout tools/node-bin.sh's
 // own bootstrap glob names, and a `'bin'` join segment is a layout literal
 // (tools/layout-literal-lint.js).
    const decoy = `${home}/.nvm/versions/node/v${ABSENT_PIN}/bin/node`;
    fs.mkdirSync(path.dirname(decoy), { recursive: true });
    fs.symlinkSync(process.execPath, decoy);
    const res = runResolver(makeAppRoot(layout, ABSENT_PIN), home);
    assert.notEqual(res.status, 0, `a pinned root with no pinned node must not succeed; stdout:\n${res.stdout}`);
    assert.equal(res.stdout.trim(), '', 'no node path may be printed when the pin is unresolved');
    assert.match(res.stderr, new RegExp(`\\[node-bin\\] Pinned Node v${ABSENT_PIN.replace(/\./g, '\\.')} not found`));
  });
}
