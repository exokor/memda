'use strict';

// A SANDBOXED
// FAKE MACHINE the per-machine switch can be rehearsed
// on end to end.
//
// Everything this module builds lives under one `mkdtemp` ROOT and is thrown away with it:
//
//   <root>/home/                        the sandbox HOME (the driver's --home)
//     .cutover-sandbox                  the driver's own soapbox marker (unless opted out)
//     legacy/.memda/                    the LEGACY data home (the migrator's --from)
//       data/  live-data/               the migrator fixtures (core.db, the brain db, file classes)
//       bin/aux-report.js               the manual aux job's script (a classed home entry: 'rebuild')
//     src/project/                         the legacy CLIENT checkout: git init + one commit, clean
//       packages/ctm/server.js   the fake CTM entry (a tiny http server)
//       aux-scripts/check.js            the aux job script: the SAME relative path as in the new one
//       .env                            synthetic keys, no real value anywhere
//       packages/agent/package.json             what the migrator's own legacy-tree probe looks for
//     src/new-checkout/                 the new checkout: git init + one commit, clean
//       packages/ctm/server.js          the fake CTM entry
//       aux-scripts/check.js            the prefix-swap target of the aux job above
//     .config/systemd/user/ctm.service  linux: the LEGACY unit, ExecStart = the legacy fake entry
//     .config/systemd/user/sandbox-aux-*.service (+ a .timer)     linux: the two synthetic AUX jobs
//     Library/LaunchAgents/com.memda.server.plist (+ its launcher)   darwin: the same, as a plist
//     Library/LaunchAgents/sandbox-aux-*.plist                    darwin: the two synthetic AUX jobs
//     bin/                              the directory the darwin launcher is written into
//   <root>/fake-bin/                    the fake systemctl + launchctl (fake-service-manager.js)
//   <root>/service-*.jsonl, *.json      the fake service manager's own state (outside HOME)
//   <root>/fake-runtime/                what the fake entries write (pid + which checkout)
//   <root>/aux-timer-tick.js            the inert script the aux timer fixture names (outside HOME)
//
// ONE brand pair drives both sides: the driver forwards its own `brand` (and the
// manifests the caller passed) into the migrator, so the migrator resolves the same target root the
// driver's service kit uses, exactly as production does. The driver's own state (journal, service
// manifest, backups) sits in the brand-derived sibling `<home>/<current home dir>-cutover`, outside
// that target root, so nothing the driver writes can make the migrator refuse a non-empty target.
// `brandParity: true` hands the driver this tree's SHIPPED pair instead of the export-shaped one, the
// other configuration the rehearsal runs.
//
// Nothing here reads or writes a real data home, a real service, or a real port (3456/3457). The
// three brand identifiers it does spell come from lib/brand.js, never from a literal.

const nodeFs = require('node:fs');
const nodeOs = require('node:os');
const nodePath = require('node:path');
const nodeChild = require('node:child_process');
const { CURRENT, LEGACY, renameSpelling } = require('../brand');
const { TOOLS_LAYOUT } = require('../legacy-names');
// The legacy checkout's CTM project directory: the old tools-checkout name when the private brand
// file names one (lib/legacy-names.js `TOOLS_LAYOUT.ctmDir`), else the export layout's `packages/ctm`
// (a public tree has no tools checkout, and the sandbox models only what the switch is handed).
const legacyCtmDir = TOOLS_LAYOUT.ctmDir || nodePath.join('packages', 'ctm');
const serviceUnit = require('../service-unit');
const { writeFakeServiceManager } = require('./fake-service-manager');
// The fake machine seeds the agent-side artifacts `repoint-agents` re-points, under the SAME
// project-dir names the tool computes -- one encoder, so the fixture cannot drift from the tool.
const { encodeClaudeProjectDir } = require('./agent-repoint');

const SANDBOX_MARKER = '.cutover-sandbox';
const RUNTIME_DIR_NAME = 'fake-runtime';
const FAKE_BIN_DIR_NAME = 'fake-bin';
const SYSTEMD_USER_DIR = 'systemd-user';
const FAIL_NEW_ENTRY = 'fail-new-entry';
const UID = 501;

// The pre-existing target home a REAL machine has and a bare sandbox does not: the owner machines all
// carry a small non-empty `<home>/<current home dir>`, which the migrator renames aside
// (`<target>.pre-migrate-<UTC stamp>`) instead of refusing or deleting. A file at the
// root and one below a directory, so the set-aside manifest and the restore cover both.
const PRE_EXISTING_TARGET = Object.freeze({
  'sentinel.txt': 'a pre-existing target home; the cutover renames it aside, never deletes it\n',
  'nested/kept.txt': 'nested pre-existing content\n',
});
// The mode the seeded files are given: nothing in the cutover invents it, so it is evidence the
// rename-back put the tree back rather than recreated it.
const PRE_EXISTING_MODE = 0o640;

// The AUX fixtures (the switch's `aux` step, lib/cutover/aux-units.js): two SYNTHETIC user jobs, with
// neutral names -- no owner job name, machine nickname or hostname appears here. One runs a script that
// lives at the same relative path in BOTH checkouts, so the pure prefix swap legacy checkout -> new
// checkout has a target and the job is REWRITTEN in place; the other runs a script under the legacy
// DATA home, which the switch can only stop and list for the owner checklist. On linux one of them is a
// `.service` + `.timer` pair.
const AUX_JOBS = Object.freeze({
  rewrite: 'sandbox-aux-check',
  manual: 'sandbox-aux-report',
});
// The relative path the rewritten job's script keeps in both checkouts (a prefix swap is the only
// rewrite the step performs, so the relative path must be the same on both sides of it).
const AUX_SCRIPT_DIR = 'aux-scripts';
const AUX_SCRIPT_NAME = 'check.js';
// The inert script the sibling timer names (see auxTimerContent: the FAKE service manager loads a unit
// by parsing its ExecStart, so the timer fixture carries one). It lives OUTSIDE the sandbox HOME and
// outside every legacy root, so it is never discovered as an aux job and never enters a HOME hash.
const AUX_TIMER_TICK_NAME = 'aux-timer-tick.js';

// The agent fixtures (`repoint-agents`). `writeAgentFixtures(machine)` seeds, under the
// machine's sandbox HOME:
//   * a LEGACY Claude project dir (memory + a transcript) for the legacy checkout, and one for a
//     legacy agent worktree, so the copy has both a repo-root and a worktree source;
//   * `~/.claude/settings.json` with `mcp__<legacy>__*` (both spellings) plus one brand-spelled tool;
//   * BOTH MCP server entries (`~/.claude.json`, `~/.codex/config.toml`) -- the legacy one to remove
//     and the current one whose presence is the guard that lets the removal run;
//   * BOTH routing-marker blocks in `~/.claude/CLAUDE.md` and `~/.codex/AGENTS.md`.
const AGENT_WORKTREE_NAME = 'sandbox-wt';
const AGENT_WORKTREE_FILE = 'sandbox-note.md';

// The oss export's own CURRENT spellings, position-aligned with LEGACY.spellings (the export's
// renameSpelling contract). The rehearsal needs the export's TWO home dir names -- a single tools HOME
// cannot hold both the legacy and the new data home -- so the driver is handed this pair and forwards
// it into the migrator (see the brand-pair note above).
const EXPORT_SPELLINGS = Object.freeze(['Memda', 'Memda', 'Memda', 'Memda', 'Memda', 'MEMDA', 'MEMDA', 'MEMDA', 'memda', 'memda', 'memda', 'memda']);

function exportBrand() {
  const rename = (value) => renameSpelling(value, LEGACY.spellings, EXPORT_SPELLINGS);
  return Object.freeze({
    legacy: LEGACY,
    current: Object.freeze({
      homeDirName: '.memda',
      spellings: EXPORT_SPELLINGS,
      brainDbFile: rename(LEGACY.brainDbFile),
      brainIdentityFile: rename(LEGACY.brainIdentityFile),
      identityPrefix: rename(LEGACY.identityPrefix),
      routingMarkers: Object.freeze(LEGACY.routingMarkers.map(rename)),
      serviceLabel: rename(LEGACY.serviceLabel),
      checkoutServiceUnit: rename(LEGACY.checkoutServiceUnit),
      dataDirEnvKeys: Object.freeze(LEGACY.dataDirEnvKeys.map(rename)),
      binDirName: rename(LEGACY.binDirName),
      // The agent re-point needs the server name and the registry tool names, which the real
      // export build derives the same way (brand.js CURRENT derives both from LEGACY).
      mcpServerName: rename(LEGACY.mcpServerName),
      mcpToolNames: Object.freeze(LEGACY.mcpToolNames.map(rename)),
    }),
  });
}

// ---- the fake CTM entry ------------------------------------------------------------------------

// A tiny node http server: GET /livez 200 on CTM_PORT, GET /healthz 200 on CTM_PORT+1, its pid and
// checkout written into the sandbox, exits on SIGTERM. `CTM_PORT` comes from the environment (the
// unit/plist sets it) or, failing that, from the checkout's own `.env`.
function entrySource({ root, role, checkout }) {
  return [
    "'use strict';",
    '// generated by packages/installer/lib/cutover/fake-machine.js -- a fake CTM/Memda server for the sandbox.',
    "const http = require('node:http');",
    "const fs = require('node:fs');",
    "const path = require('node:path');",
    `const ROOT = ${JSON.stringify(root)};`,
    `const ROLE = ${JSON.stringify(role)};`,
    `const CHECKOUT = ${JSON.stringify(checkout)};`,
    `const RUNTIME = path.join(ROOT, ${JSON.stringify(RUNTIME_DIR_NAME)});`,
    'fs.mkdirSync(RUNTIME, { recursive: true });',
    `if (ROLE === 'new' && fs.existsSync(path.join(RUNTIME, ${JSON.stringify(FAIL_NEW_ENTRY)}))) {`,
    "  fs.writeFileSync(path.join(RUNTIME, 'new.start-failed'), 'exit 1 at start: the sandbox flag file is present\\n');",
    '  process.exit(1);',
    '}',
    'function portFromEnvFile() {',
    '  try {',
    "    const match = /^\\s*CTM_PORT\\s*=\\s*\"?(\\d+)/m.exec(fs.readFileSync(path.join(CHECKOUT, '.env'), 'utf8'));",
    '    return match ? Number(match[1]) : null;',
    '  } catch (error) {',
    '    // expected: a checkout without a .env relies on the unit/plist environment instead',
    '    return null;',
    '  }',
    '}',
    'const port = Number(process.env.CTM_PORT || 0) || portFromEnvFile();',
    "if (!Number.isInteger(port) || port <= 0) { process.stderr.write('fake entry: no CTM_PORT\\n'); process.exit(2); }",
    "function serve(which, route, listenPort) {",
    "  const server = http.createServer((req, res) => {",
    '    if (req.url === route) {',
    "      res.writeHead(200, { 'content-type': 'text/plain' });",
    "      res.end('ok\\n');",
    '      return;',
    '    }',
    '    res.writeHead(404);',
    '    res.end();',
    '  });',
    '  server.once("error", (error) => {',
    "    process.stderr.write('fake entry (' + ROLE + '): ' + which + ' failed: ' + error.message + '\\n');",
    '    process.exit(3);',
    '  });',
    '  server.listen(listenPort, "127.0.0.1", () => {',
    '    listening += 1;',
    '    if (listening === 2) ready();',
    '  });',
    '}',
    'let listening = 0;',
    'function ready() {',
    "  fs.writeFileSync(path.join(RUNTIME, ROLE + '.json'), JSON.stringify({",
    '    pid: process.pid, role: ROLE, checkout: CHECKOUT, port, cwd: process.cwd(), at: new Date().toISOString(),',
    '  }, null, 2) + "\\n");',
    "  process.stdout.write('fake entry ' + ROLE + ' listening on ' + port + '/' + (port + 1) + ' from ' + CHECKOUT + '\\n');",
    '}',
    "serve('ctm', '/livez', port);",
    "serve('memda', '/healthz', port + 1);",
    "process.on('SIGTERM', () => process.exit(0));",
    "process.on('SIGINT', () => process.exit(0));",
    '',
  ].join('\n');
}

// ---- the synthetic aux jobs --------------------------------------------------------------------

// What an aux job's script contains. The rehearsal reads the job's DEFINITION (the switch rewrites
// the path it names, the fake service manager reads ExecStart out of it); running it is a no-op, and it
// writes nothing anywhere.
function auxScriptSource(name) {
  return `'use strict';\n// generated by packages/installer/lib/cutover/fake-machine.js -- the synthetic aux job ${name}: inert on purpose.\n`;
}

// linux: a systemd --user unit whose ExecStart runs `script` from `checkout` and whose
// WorkingDirectory is that checkout, so both keys name a path the aux step has to consider.
function auxUnitContent({ description, checkout, nodeBin, script }) {
  return [
    '[Unit]',
    `Description=${description}`,
    '',
    '[Service]',
    'Type=oneshot',
    `WorkingDirectory=${checkout}`,
    `ExecStart=${nodeBin} ${script}`,
    '',
    '[Install]',
    'WantedBy=default.target',
    '',
  ].join('\n');
}

// The sibling timer of an aux `.service`. A real timer names no path and carries no ExecStart -- but the
// FAKE service manager (fake-service-manager.js) loads a unit by PARSING its ExecStart and refuses one
// it cannot find, so this fixture carries an inert one. It names the sandbox-root tick script, i.e. a
// path under NEITHER legacy root, so discovery skips the timer and it stays a companion of its service
// (exactly the shape aux-units.js documents: only the service is rewritten).
function auxTimerContent({ unit, tick }) {
  return [
    '[Unit]',
    `Description=${unit} timer`,
    '',
    '[Timer]',
    'OnUnitActiveSec=30min',
    `Unit=${unit}`,
    `ExecStart=${tick}`,
    '',
    '[Install]',
    'WantedBy=timers.target',
    '',
  ].join('\n');
}

// darwin: a launch agent whose ProgramArguments name `script`.
function auxPlistContent({ label, nodeBin, script }) {
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<plist version="1.0">',
    '<dict>',
    '  <key>Label</key>',
    `  <string>${label}</string>`,
    '  <key>ProgramArguments</key>',
    '  <array>',
    `    <string>${nodeBin}</string>`,
    `    <string>${script}</string>`,
    '  </array>',
    '</dict>',
    '</plist>',
    '',
  ].join('\n');
}

// Write the two synthetic aux jobs of a machine: their scripts (the rewritten job's script goes to the
// SAME relative path in both checkouts, so the pure prefix swap has a target; the manual job's script
// goes under the legacy data home) and their unit files. Both checkouts are still clean afterwards --
// nothing here writes inside them that the git commits below do not pick up -- and the unit/plist files
// live under the sandbox HOME, never inside a checkout. Returns the paths the rehearsal asserts on.
function writeAuxJobs({ shape, home, sandbox, checkout, legacyCheckout, legacyHome, nodeBin }) {
  const scripts = {
    legacy: writeFileSync(nodePath.join(legacyCheckout, AUX_SCRIPT_DIR, AUX_SCRIPT_NAME), auxScriptSource(AUX_JOBS.rewrite)),
    next: writeFileSync(nodePath.join(checkout, AUX_SCRIPT_DIR, AUX_SCRIPT_NAME), auxScriptSource(AUX_JOBS.rewrite)),
    // `<legacy data home>/<bin dir>` is a CLASSED home entry ('rebuild') in the migrator's
    // file-classes manifest, so a script here never makes the migrator refuse an unclassified entry.
    home: writeFileSync(nodePath.join(legacyHome, LEGACY.binDirName, 'aux-report.js'), auxScriptSource(AUX_JOBS.manual)),
  };
  // The inert script the timer fixture names (see auxTimerContent): outside the HOME, so it is neither
  // discovered as an aux job nor part of any HOME hash.
  const tick = writeFileSync(nodePath.join(sandbox, AUX_TIMER_TICK_NAME), auxScriptSource(`${AUX_JOBS.rewrite} timer`));
  const files = {
    rewrite: shape === 'linux'
      ? nodePath.join(home, '.config', 'systemd', 'user', `${AUX_JOBS.rewrite}.service`)
      : nodePath.join(home, 'Library', 'LaunchAgents', `${AUX_JOBS.rewrite}.plist`),
    manual: shape === 'linux'
      ? nodePath.join(home, '.config', 'systemd', 'user', `${AUX_JOBS.manual}.service`)
      : nodePath.join(home, 'Library', 'LaunchAgents', `${AUX_JOBS.manual}.plist`),
    timer: nodePath.join(home, '.config', 'systemd', 'user', `${AUX_JOBS.rewrite}.timer`),
  };
  if (shape === 'linux') {
    writeFileSync(files.rewrite, auxUnitContent({
      description: 'sandbox aux job (legacy checkout)', checkout: legacyCheckout, nodeBin, script: scripts.legacy,
    }));
    writeFileSync(files.timer, auxTimerContent({ unit: `${AUX_JOBS.rewrite}.service`, tick: `${nodeBin} ${tick}` }));
    writeFileSync(files.manual, auxUnitContent({
      description: 'sandbox aux job (legacy data home)', checkout: legacyHome, nodeBin, script: scripts.home,
    }));
  } else {
    writeFileSync(files.rewrite, auxPlistContent({ label: AUX_JOBS.rewrite, nodeBin, script: scripts.legacy }));
    writeFileSync(files.manual, auxPlistContent({ label: AUX_JOBS.manual, nodeBin, script: scripts.home }));
  }
  // `unit` is what the fake service manager keys its state on: the unit FILE name on linux, the launchd
  // LABEL on darwin. The sibling timer is the rewritten job's companion (only the service is rewritten).
  return {
    scripts,
    jobs: {
      rewrite: {
        unit: shape === 'linux' ? `${AUX_JOBS.rewrite}.service` : AUX_JOBS.rewrite,
        file: files.rewrite,
        timer: shape === 'linux' ? files.timer : null,
        legacyScript: scripts.legacy,
        newScript: scripts.next,
      },
      manual: {
        unit: shape === 'linux' ? `${AUX_JOBS.manual}.service` : AUX_JOBS.manual,
        file: files.manual,
        legacyScript: scripts.home,
      },
    },
  };
}

// ---- small helpers ----------------------------------------------------------------------------

// Every catch in this file names its disposition, like the rest of the installer (silent-catch
// rule): `expected:` for a state the harness tolerates, HANDLE/RETHROW/REPORT otherwise.

function writeFileSync(file, text, mode = 0o644) {
  nodeFs.mkdirSync(nodePath.dirname(file), { recursive: true });
  nodeFs.writeFileSync(file, text, { mode });
  return file;
}

function writeExecutable(file, text) {
  writeFileSync(file, text, 0o755);
  nodeFs.chmodSync(file, 0o755);
  return file;
}

function git(cwd, args) {
  const result = nodeChild.spawnSync('git', ['-C', cwd, ...args], { encoding: 'utf8' });
  if (result.status !== 0) throw new Error(`git ${args.join(' ')} failed in ${cwd}: ${result.stderr || result.stdout}`);
  return result.stdout;
}

function isAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // HANDLE: EPERM means the process exists but is not ours; ESRCH means it is gone
    return Boolean(error && error.code === 'EPERM');
  }
}

function processCommand(pid) {
  try {
    return nodeFs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\u0000').join(' ').trim();
  } catch (error) {
    // expected: macOS has no /proc; ps below is the documented fallback
    void error;
  }
  const ps = nodeChild.spawnSync('ps', ['-p', String(pid), '-o', 'command='], { encoding: 'utf8' });
  return ps && ps.status === 0 ? String(ps.stdout || '').trim() : '';
}

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function waitFor(predicate, budgetMs = 5000) {
  const deadline = Date.now() + budgetMs;
  for (;;) {
    const value = predicate();
    if (value) return value;
    if (Date.now() >= deadline) return null;
    sleepSync(25);
  }
}

function readJsonl(file) {
  let text;
  try {
    text = nodeFs.readFileSync(file, 'utf8');
  } catch (error) {
    // expected: a file no call has written yet (the guard scenario never reaches the fake manager)
    void error;
    return [];
  }
  return text.split('\n').filter(Boolean).map((line) => JSON.parse(line));
}

// ---- the machine ------------------------------------------------------------------------------

/**
 * Build a sandboxed fake machine.
 *
 * @param {{ shape: 'linux'|'darwin', root?: string, port: number, marker?: boolean, brandParity?: boolean }} options
 *   `shape` picks the legacy service form (systemd unit / launchd plist); `port` is the CTM port the
 *   legacy job is started on (Memda is always `port + 1`); `marker: false` omits `.cutover-sandbox`
 *   (the driver's guard scenario); `root` defaults to a fresh mkdtemp dir; `brandParity: true` hands
 *   the driver this tree's SHIPPED brand pair instead of the export-shaped one (its own data-dir and
 *   data-home test); the driver forwards whichever pair it was handed into the migrator.
 */
function createFakeMachine({ shape, root, port, marker = true, brandParity = false }) {
  if (shape !== 'linux' && shape !== 'darwin') throw new Error(`createFakeMachine: unsupported shape ${shape}`);
  if (!Number.isInteger(port) || port <= 0) throw new Error('createFakeMachine: port is required');
  const sandbox = nodeFs.realpathSync(nodeFs.mkdtempSync(nodePath.join(root || nodeOs.tmpdir(), 'cw-fake-machine-')));
  const home = nodePath.join(sandbox, 'home');
  const brand = brandParity ? { legacy: LEGACY, current: CURRENT } : exportBrand();
  const nodeBin = process.execPath;

  const legacyHome = brandParity ? nodePath.join(home, 'legacy', LEGACY.homeDirName) : nodePath.join(home, LEGACY.homeDirName);
  const legacyCheckout = nodePath.join(home, 'src', 'project');
  const checkout = nodePath.join(home, 'src', 'new-checkout');
  const runtimeDir = nodePath.join(sandbox, RUNTIME_DIR_NAME);
  const fakeBinDir = nodePath.join(sandbox, FAKE_BIN_DIR_NAME);

  // 1. the sandbox HOME and its soapbox marker.
  nodeFs.mkdirSync(home, { recursive: true });
  if (marker) writeFileSync(nodePath.join(home, SANDBOX_MARKER), '');
  // The darwin launcher lives at <home>/<brand.current.binDirName>/; pre-create the directory and the
  // systemd user directory so a rollback (which removes files, not their directories) restores the
  // pre-apply tree exactly on both shapes.
  nodeFs.mkdirSync(nodePath.join(home, brand.current.binDirName), { recursive: true });
  nodeFs.mkdirSync(runtimeDir, { recursive: true });

  // 2. the two fake CTM entries.
  const entryFiles = {
    legacy: [
      writeFileSync(nodePath.join(legacyCheckout, legacyCtmDir, 'server.js'), entrySource({ root: sandbox, role: 'legacy', checkout: legacyCheckout })),
      writeFileSync(nodePath.join(legacyCheckout, legacyCtmDir, 'bin', 'ctm-service-entry.js'), entrySource({ root: sandbox, role: 'legacy', checkout: legacyCheckout })),
    ],
    new: [
      writeFileSync(nodePath.join(checkout, 'packages', 'ctm', 'server.js'), entrySource({ root: sandbox, role: 'new', checkout })),
      writeFileSync(nodePath.join(checkout, 'packages', 'ctm', 'bin', 'ctm-service-entry.js'), entrySource({ root: sandbox, role: 'new', checkout })),
    ],
  };

  // 2b. the two synthetic aux jobs (the switch's `aux` step): their scripts and their unit files.
  const aux = writeAuxJobs({ shape, home, sandbox, checkout, legacyCheckout, legacyHome, nodeBin });

  // 3. the legacy client checkout: a clean git repo with a synthetic .env (no real value anywhere).
  // Brand-spelled keys come from LEGACY: a literal is renamed by the export (the export's cutover-legacy-names test).
  const secretKey = `${LEGACY.spellings[6]}_API_TOKEN`;
  const secretValue = 'sk-sandbox-dummy-0000-not-a-real-key';
  const legacyEnvLines = [
    `${secretKey}=${secretValue}`,
    `CTM_PORT=${port}`,
    'CTM_INSTANCE_ID=box-sandbox-0000',
    // A data-dir pin both shapes carry: the env step DROPS it (never refuses) whatever it names.
    `CTM_DATA_DIR=${nodePath.join(legacyHome, 'data')}`,
  ];
  if (shape === 'linux') {
    // The real Linux machine pins the brain's data dir: the env step must DROP this key, never
    // carry it into the new checkout.
    legacyEnvLines.push(`${LEGACY.brainDataDirEnv}=${nodePath.join(legacyHome, 'live-data')}`);
  }
  writeFileSync(nodePath.join(legacyCheckout, '.env'), `${legacyEnvLines.join('\n')}\n`, 0o600);
  // The migrator's own legacy-tree probe (lib/migrate/pinned-defaults.js isLegacyTree): a legacy
  // checkout carries a `packages/agent/package.json`.
  writeFileSync(nodePath.join(legacyCheckout, LEGACY.spellings[8], 'package.json'), '{ "name": "sandbox-legacy-checkout" }\n');
  writeFileSync(nodePath.join(legacyCheckout, 'README.md'), 'sandbox legacy checkout\n');
  git(legacyCheckout, ['init', '-q']);
  git(legacyCheckout, ['add', '-A']);
  git(legacyCheckout, ['-c', 'user.email=sandbox@example.invalid', '-c', 'user.name=sandbox', 'commit', '-q', '-m', 'sandbox legacy checkout']);

  // 4. the new checkout: clean, committed, no .env yet (the driver's env step writes it).
  writeFileSync(nodePath.join(checkout, 'README.md'), 'sandbox new checkout\n');
  git(checkout, ['init', '-q']);
  git(checkout, ['add', '-A']);
  git(checkout, ['-c', 'user.email=sandbox@example.invalid', '-c', 'user.name=sandbox', 'commit', '-q', '-m', 'sandbox new checkout']);

  // 5. the legacy data home, built from the committed manifest (no column can be unclassified).
  writeLegacyDataHome({ legacyHome, shape });

  // 6. the legacy service: linux a systemd --user unit, darwin a launchd plist (+ its launcher).
  const legacyEntry = nodePath.join(legacyCheckout, legacyCtmDir, 'server.js');
  const legacyUnitFile = nodePath.join(home, '.config', 'systemd', 'user', LEGACY.serviceUnit);
  const legacyPlistFile = nodePath.join(home, 'Library', 'LaunchAgents', `${LEGACY.serviceLabel}.plist`);
  const legacyLauncherFile = nodePath.join(home, 'Library', 'LaunchAgents', `${LEGACY.serviceLabel}.sh`);
  if (shape === 'linux') {
    writeFileSync(legacyUnitFile, serviceUnit.systemdUnitContent({
      checkout: legacyCheckout, nodeBin, entry: legacyEntry, port, unitName: LEGACY.serviceUnit,
      description: 'CTM + Memda (sandbox legacy checkout)',
    }));
  } else {
    writeExecutable(legacyLauncherFile, serviceUnit.launcherContent({ checkout: legacyCheckout, nodeBin, entry: legacyEntry }));
    writeFileSync(legacyPlistFile, serviceUnit.plistContent({
      label: LEGACY.serviceLabel, launcher: legacyLauncherFile, checkout: legacyCheckout, home, nodeBin, port,
      out: nodePath.join(runtimeDir, `${LEGACY.serviceLabel}.out`), err: nodePath.join(runtimeDir, `${LEGACY.serviceLabel}.err`),
    }));
  }

  // 7. the fake service manager and the environment the driver runs with. Built from scratch, so every
  // inherited CTM_*/MEMDA_*/MEMDA_*/MEMDA_* variable, DBUS_SESSION_BUS_ADDRESS and XDG_RUNTIME_DIR is
  // absent by construction rather than removed after the fact.
  const manager = writeFakeServiceManager({
    dir: fakeBinDir,
    root: sandbox,
    home,
    systemdUserDir: nodePath.dirname(legacyUnitFile),
    agentsDir: nodePath.dirname(legacyPlistFile),
  });
  const env = {
    HOME: home,
    PATH: [fakeBinDir, nodePath.dirname(nodeBin), '/usr/bin', '/bin'].join(nodePath.delimiter),
    CUTOVER_FAKE_SERVICE_BIN: fakeBinDir,
  };

  const machine = {
    shape,
    root: sandbox,
    home,
    brand,
    brandParity,
    port,
    uid: UID,
    nodeBin,
    env,
    legacyHome,
    legacyCheckout,
    checkout,
    legacyUnitFile,
    legacyPlistFile,
    legacyLauncherFile,
    fakeBinDir,
    manager,
    runtimeDir,
    failNewEntryFile: nodePath.join(runtimeDir, FAIL_NEW_ENTRY),
    secretKey,
    secretValue,
    // The new data home BOTH sides resolve through the one brand pair: the migrator's target root,
    // which the driver now leaves alone (its own journal/manifest/backups live in the sibling
    // `<home>/<current home dir>-cutover`).
    dataHome: nodePath.join(home, brand.current.homeDirName),
    entryFiles,
    // The two synthetic aux jobs (lib/cutover/aux-units.js), written in step 2b above.
    auxJobs: aux.jobs,

    /** Every service call the fakes recorded, newest last. */
    serviceCalls: () => readJsonl(manager.calls),
    /** Every pid a fake recorded when it started a unit, newest last. */
    recordedPids: () => readJsonl(manager.pids),
    /** Every kill a fake refused, newest last. */
    refusals: () => readJsonl(manager.refusals),
    /** The fakes' current state: `{ units: { <name>: { enabled, loaded, pid } } }`. */
    state: () => {
      try {
        return JSON.parse(nodeFs.readFileSync(manager.state, 'utf8'));
      } catch (error) {
        // expected: no call has been made yet, so no state file exists
        void error;
        return { units: {} };
      }
    },
    unit: (name) => machine.state().units[name] || null,

    /** What a fake entry wrote about itself: `{ pid, role, checkout, port, cwd }`, or null. */
    entryReport: (role) => {
      try {
        return JSON.parse(nodeFs.readFileSync(nodePath.join(runtimeDir, `${role}.json`), 'utf8'));
      } catch (error) {
        // expected: the entry has not reached its listening state (or never started)
        void error;
        return null;
      }
    },
    /** The command line of a pid, or '' when it is gone (`/proc/<pid>/cmdline`, else `ps -p`). */
    commandOf: (pid) => processCommand(pid),
    entryAlive: (role) => {
      const report = machine.entryReport(role);
      return Boolean(report && isAlive(report.pid));
    },
    /**
     * Wait for a fake entry to be up again (the fake manager spawns detached, exactly as systemd and
     * launchd do, so the caller has to poll). Returns the report, or null if it never came up.
     */
    awaitEntry: (role, budgetMs = 10_000) => waitFor(() => {
      const report = machine.entryReport(role);
      return report && isAlive(report.pid) ? report : null;
    }, budgetMs),

    /** Make the NEW entry exit(1) at start, for the failure scenario. */
    failNewEntry: () => writeFileSync(machine.failNewEntryFile, 'sandbox failure flag\n'),

    /**
     * The migration scenario's pre-state: a NON-EMPTY current-brand data home (the migrator's target
     * root) already on disk, exactly as every owner machine has it.
     *
     * Nothing in the switch deletes it. The driver passes `--set-aside-existing-target`, so the
     * migrator renames the whole directory aside as `<target>.pre-migrate-<UTC stamp>` and proceeds
     * into a fresh target; its `--rollback` renames the tree back onto this path. Returns what was
     * seeded -- `{ root, contents, files, mode }`, paths and bytes only -- so a scenario can prove the
     * same bytes and the same mode came back at the same paths.
     */
    seedPreExistingTarget: () => {
      const files = {};
      for (const [rel, text] of Object.entries(PRE_EXISTING_TARGET)) {
        files[rel] = writeFileSync(nodePath.join(machine.dataHome, rel), text, PRE_EXISTING_MODE);
        nodeFs.chmodSync(files[rel], PRE_EXISTING_MODE);
      }
      return { root: machine.dataHome, contents: { ...PRE_EXISTING_TARGET }, files, mode: nodeFs.statSync(files['sentinel.txt']).mode & 0o777 };
    },

    /**
     * Start the two synthetic aux jobs through the fake service manager. This is the pre-cutover state
     * a real machine is in: the jobs that run legacy-checkout code are up, so the switch's aux step has
     * something to stop and re-point (and the rollback has something to put back).
     */
    startAuxJobs: () => {
      for (const job of [machine.auxJobs.rewrite, machine.auxJobs.manual]) {
        if (shape === 'linux') runFake(machine, 'systemctl', ['--user', 'enable', '--now', job.unit]);
        else runFake(machine, 'launchctl', ['bootstrap', `gui/${UID}`, job.file]);
      }
      return machine.state();
    },

    /** Start the legacy job through the fake service manager (the pre-apply state). */
    startLegacy: () => {
      const argv = shape === 'linux'
        ? ['--user', 'enable', '--now', LEGACY.serviceUnit]
        : ['bootstrap', `gui/${UID}`, legacyPlistFile];
      runFake(machine, shape === 'linux' ? 'systemctl' : 'launchctl', argv);
      const report = machine.awaitEntry('legacy');
      if (!report) throw new Error('the fake legacy entry never came up');
      return report;
    },

    /** Stop every recorded pid (cmdline-checked) and delete the root. Returns what it stopped. */
    dispose: () => {
      const stopped = machine.stopAll();
      nodeFs.rmSync(sandbox, { recursive: true, force: true });
      return stopped;
    },

    /** Stop every pid the fakes recorded, refusing any whose cmdline is not sandbox-owned. */
    stopAll: () => {
      const pids = machine.recordedPids();
      const report = { stopped: [], refused: [], gone: [] };
      for (const entry of pids) {
        const pid = entry.pid;
        if (!isAlive(pid)) { report.gone.push(pid); continue; }
        const command = processCommand(pid);
        if (!command.includes(sandbox)) { report.refused.push({ pid, command }); continue; }
        try {
          process.kill(pid, 'SIGTERM');
        } catch (error) {
          // HANDLE: a pid that died between the check and the signal is already stopped
          void error;
        }
        if (!waitFor(() => !isAlive(pid), 3000)) {
          try {
            process.kill(pid, 'SIGKILL');
          } catch (error) {
            // expected: the process died between the wait and the signal
            void error;
          }
          waitFor(() => !isAlive(pid), 2000);
        }
        report.stopped.push(pid);
      }
      return report;
    },
  };

  return machine;
}

// Run one fake service command, the way the driver's makeServiceExec does: by ABSOLUTE PATH, with the
// sandbox environment.
function runFake(machine, name, argv) {
  const result = nodeChild.spawnSync(nodePath.join(machine.fakeBinDir, name), argv, { encoding: 'utf8', env: machine.env, timeout: 30_000 });
  return { status: result.error ? 127 : result.status, stdout: result.stdout || '', stderr: result.stderr || '' };
}

// ---- the legacy data home ----------------------------------------------------------------------

// The migrator's fixtures: exactly the manifest's tables/columns, so nothing is unclassified, plus the
// file classes the census knows. Modelled on packages/installer/tests/migrate-cli.test.js's fixture() (the
// smallest shape the migrator accepts); `session-hosts/` is deliberately absent.
function writeLegacyDataHome({ legacyHome, shape }) {
  const { DatabaseSync } = require('node:sqlite');
  const columnClasses = JSON.parse(nodeFs.readFileSync(nodePath.join(__dirname, '..', 'migrate', 'column-classes.json'), 'utf8'));
  const integerColumns = new Set(['importance', 'access_count', 'embed_failed_count', 'occurred_at_ms', 'extraction_attempts', 'generation']);
  const qi = (name) => `"${String(name).replace(/"/g, '""')}"`;
  const createTable = (db, table, columns, pk) => {
    const defs = Object.keys(columns).map((column) => `${qi(column)} ${integerColumns.has(column) ? 'INTEGER' : 'TEXT'}${column === pk ? ' PRIMARY KEY' : ''}`);
    db.exec(`CREATE TABLE ${qi(table)} (${defs.join(', ')})`);
  };
  const insertRow = (db, table, row) => {
    const columns = Object.keys(row);
    db.prepare(`INSERT INTO ${qi(table)} (${columns.map(qi).join(', ')}) VALUES (${columns.map(() => '?').join(', ')})`).run(...columns.map((column) => row[column]));
  };

  const dataDir = nodePath.join(legacyHome, 'data');
  nodeFs.mkdirSync(dataDir, { recursive: true });
  // The legacy data dir's own .env: both default-changed settings stated explicitly, so the pinned
  // defaults are a reading of this install rather than an assumed default.
  writeFileSync(nodePath.join(dataDir, '.env'), 'CTM_TELEMETRY=0\nCTM_FEEDBACK_URL=https://feedback.example.invalid/submit\n');

  const core = new DatabaseSync(nodePath.join(dataDir, 'core.db'));
  createTable(core, 'worker_sessions', columnClasses.dbs['core.db'].tables.worker_sessions, 'ctm_session_id');
  insertRow(core, 'worker_sessions', {
    ctm_session_id: 's1',
    parent_ctm_session_id: '',
    parent_input: 'do the thing',
    agent: 'claude',
    route_alias: 'default',
    model: '',
    report_path: `${legacyHome}/data/worker-reports/r1.md`,
    created_at: '2026-01-01T00:00:00Z',
    terminal_at: '',
    terminal_status: '',
    failure_json: '',
    consumed_at: '',
    acknowledged_at: '',
    hidden_at: '',
    launch_json: JSON.stringify({ briefPath: `${legacyHome}/data/brief.md`, cwd: `${legacyHome}/work` }),
    runtime_json: JSON.stringify({ touched_paths: [`${legacyHome}/work/b.js`], progress: [] }),
    generation: 1,
    hide_at: '',
  });
  core.close();

  const brain = new DatabaseSync(nodePath.join(dataDir, LEGACY.brainDbFile));
  createTable(brain, 'memories', columnClasses.dbs[CURRENT.brainDbFile].tables.memories, 'id');
  insertRow(brain, 'memories', {
    id: 'm1',
    source: `${LEGACY.identityPrefix}sandbox`,
    source_id: 'x',
    source_channel: '',
    memory_type: 'note',
    direction: '',
    participants: '',
    subject: '',
    content: 'a sandbox diary entry',
    content_raw: '',
    metadata: JSON.stringify({ cwd: `${legacyHome}/work` }),
    importance: 1,
    timestamp: '2026-01-01T00:00:00Z',
    ingested_at: '2026-01-01T00:00:01Z',
    consolidated_at: '',
    archived_at: '',
    extraction_status: 'done',
    domain: '',
    topic: '',
    last_accessed: '',
    access_count: 0,
    dedup_group: '',
    trigger_hint: '',
    embed_failed_count: 0,
    occurred_at_ms: 1,
    extraction_attempts: 0,
  });
  brain.close();

  writeFileSync(nodePath.join(dataDir, LEGACY.brainIdentityFile), `${JSON.stringify({ instanceId: `${LEGACY.identityPrefix}sandbox`, createdAt: '2026-01-01T00:00:00Z' })}\n`);
  writeFileSync(nodePath.join(dataDir, 'vapid.json'), '{ "publicKey": "PUB", "privateKey": "PRIV" }\n');
  writeFileSync(nodePath.join(dataDir, 'config.json'), `${JSON.stringify({ dataDir: `${legacyHome}/data` })}\n`);
  writeFileSync(nodePath.join(dataDir, 'usage-journals', '2026.jsonl'), '{"t":1}\n');
  // A pid no process can hold, so the migrator's running-source probe never trips. Its NAME is spelled
  // the legacy way, because the file classes are keyed by the current brand and a `*.pid` entry is
  // resolved through the same name map every other entry is.
  writeFileSync(nodePath.join(dataDir, `${LEGACY.spellings[11]}.pid`), '2147483646\n');
  writeFileSync(nodePath.join(dataDir, 'logs', 'ctm.log'), 'skip me\n');
  // The linux shape keeps the brain under live-data (the pin the driver must drop).
  if (shape === 'linux') writeFileSync(nodePath.join(legacyHome, 'live-data', 'state.json'), '{ "ok": true }\n');
  writeFileSync(nodePath.join(legacyHome, 'mcp-gateway.json'), `${JSON.stringify({ mcpServers: {} })}\n`);
  writeFileSync(nodePath.join(legacyHome, 'logs', 'ctm.log'), 'skip me too\n');
}

// ---- the legacy agent fixtures (what `repoint-agents` re-points) -------------------------------

// These are OPT-IN (`writeAgentFixtures(machine)`, exported below) rather than part of
// createFakeMachine: the machine builder is at its function-size ceiling, and only the agent-repoint scenario
// needs the agent side. The worktree it creates under the LEGACY checkout is written after that
// checkout's commit, so it is a dirty file there -- harmless, because the driver's preflight checks
// the NEW checkout (`git -C <checkout> status --porcelain`), which this never touches.
const agentMemoryText = () => '# sandbox memory\n\nA sandbox memory note; the re-point COPIES it and leaves the original in place.\n';
const agentTranscriptText = () => `${JSON.stringify({ type: 'user', message: 'a sandbox transcript line' })}\n`;

/** An instruction file carrying BOTH marker blocks: the legacy one to remove, the current one to keep. */
function instructionText({ title, brand }) {
  const [legacyBegin, legacyEnd] = brand.legacy.routingMarkers;
  const [currentBegin, currentEnd] = brand.current.routingMarkers;
  return [
    `# ${title}`,
    '',
    'Prose the owner wrote themselves.',
    '',
    legacyBegin,
    `Route memory questions to the \`${brand.legacy.mcpServerName}\` MCP server under ~/${brand.legacy.homeDirName}.`,
    legacyEnd,
    '',
    currentBegin,
    `Route memory questions to the \`${brand.current.mcpServerName}\` MCP server under ~/${brand.current.homeDirName}.`,
    currentEnd,
    '',
    '## Trailing section',
    '',
  ].join('\n');
}

/** The Codex config with BOTH `[mcp_servers."<name>"]` tables, and prose around them to preserve. */
function codexConfigText({ brand, legacyBridge, currentBridge }) {
  return [
    '# Codex config -- kept by hand, do not reformat',
    'model = "gpt-5"',
    '',
    '[features]',
    'web_search = true',
    '',
    `[mcp_servers."${brand.legacy.mcpServerName}"]`,
    'command = "/opt/node/bin/node"',
    `args = [${JSON.stringify(legacyBridge)}]`,
    'enabled = true',
    '',
    `[mcp_servers."${brand.current.mcpServerName}"]`,
    'command = "/opt/node/bin/node"',
    `args = [${JSON.stringify(currentBridge)}]`,
    'enabled = true',
    '',
    '[project]',
    'trust = true',
    '',
  ].join('\n');
}

/**
 * Seed a machine (from createFakeMachine) with the agent-side artifacts `repoint-agents`
 * re-points, and return what a scenario asserts on: the legacy and current project-dir paths, the
 * worktree's, and every file the tool edits. The legacy checkout gets an agent WORKTREE too, so the
 * repo root's dir is not the only source the copy has.
 */
function writeAgentFixtures(machine) {
  const { home, brand, legacyCheckout, checkout } = machine;
  writeFileSync(nodePath.join(legacyCheckout, '.claude', 'worktrees', AGENT_WORKTREE_NAME, AGENT_WORKTREE_FILE), 'sandbox agent worktree\n');
  const projects = nodePath.join(home, '.claude', 'projects');
  const legacyProjectDir = nodePath.join(projects, encodeClaudeProjectDir(legacyCheckout, nodeFs));
  const newProjectDir = nodePath.join(projects, encodeClaudeProjectDir(checkout, nodeFs));
  const worktree = nodePath.join(legacyCheckout, '.claude', 'worktrees', AGENT_WORKTREE_NAME);
  const worktreeProjectDir = nodePath.join(projects, encodeClaudeProjectDir(worktree, nodeFs));
  const newWorktreeProjectDir = nodePath.join(projects, encodeClaudeProjectDir(
    nodePath.join(checkout, '.claude', 'worktrees', AGENT_WORKTREE_NAME), nodeFs,
  ));

  writeFileSync(nodePath.join(legacyProjectDir, 'memory', 'MEMORY.md'), agentMemoryText());
  writeFileSync(nodePath.join(legacyProjectDir, 'transcript.jsonl'), agentTranscriptText());
  writeFileSync(nodePath.join(worktreeProjectDir, 'memory', 'MEMORY.md'), agentMemoryText());

  const legacyServer = brand.legacy.mcpServerName;
  const legacyServerNormalized = String(legacyServer).replace(/[^A-Za-z0-9_]/g, '_');
  const brandSpelledTool = (brand.legacy.mcpToolNames || [])
    .find((name) => renameSpelling(name, brand.legacy.spellings, brand.current.spellings) !== name) || null;
  const allow = ['Bash(git status)', `mcp__${legacyServer}__*`, `mcp__${legacyServerNormalized}__*`];
  if (brandSpelledTool) allow.push(`mcp__${legacyServer}__${brandSpelledTool}`);
  const settings = nodePath.join(home, '.claude', 'settings.json');
  writeFileSync(settings, `${JSON.stringify({ permissions: { allow, deny: ['Bash(rm -rf /)'] } }, null, 2)}\n`, 0o644);

  const claudeJson = nodePath.join(home, '.claude.json');
  writeFileSync(claudeJson, `${JSON.stringify({
    mcpServers: {
      [legacyServer]: { command: '/opt/node/bin/node', args: [nodePath.join(legacyCheckout, brand.legacy.spellings[8], 'bin', 'mcp-stdio.js')] },
      [brand.current.mcpServerName]: { command: '/opt/node/bin/node', args: [nodePath.join(checkout, brand.current.spellings[8], 'bin', 'mcp-stdio.js')] },
    },
  }, null, 2)}\n`);

  const codexToml = nodePath.join(home, '.codex', 'config.toml');
  writeFileSync(codexToml, codexConfigText({
    brand,
    legacyBridge: nodePath.join(legacyCheckout, brand.legacy.spellings[8], 'packages', 'agent', 'bin', 'mcp-stdio.js'),
    currentBridge: nodePath.join(checkout, brand.current.spellings[8], 'packages', 'agent', 'bin', 'mcp-stdio.js'),
  }));

  const claudeMd = nodePath.join(home, '.claude', 'CLAUDE.md');
  const agentsMd = nodePath.join(home, '.codex', 'AGENTS.md');
  writeFileSync(claudeMd, instructionText({ title: 'Claude notes', brand }));
  writeFileSync(agentsMd, instructionText({ title: 'Codex notes', brand }));

  return {
    worktree,
    projects,
    legacyProjectDir,
    newProjectDir,
    worktreeProjectDir,
    newWorktreeProjectDir,
    files: { settings, claudeJson, codexToml, claudeMd, agentsMd },
    legacyServerNormalized,
    brandSpelledTool,
  };
}

module.exports = {
  SANDBOX_MARKER,
  RUNTIME_DIR_NAME,
  FAKE_BIN_DIR_NAME,
  FAIL_NEW_ENTRY,
  UID,
  PRE_EXISTING_TARGET,
  PRE_EXISTING_MODE,
  AUX_JOBS,
  AGENT_WORKTREE_NAME,
  AGENT_WORKTREE_FILE,
  EXPORT_SPELLINGS,
  exportBrand,
  createFakeMachine,
  writeAgentFixtures,
};
