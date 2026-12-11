'use strict';

// The folder pre-trust primitive: the key set, the four splice shapes, byte-preservation of everything else,
// the skip/error vocabulary, and the concurrency meta-test (20 concurrent calls, one file, no row lost).
//
// Fresh temp HOME without .claude.json + temp cwd -> file created, projects[realpath(cwd)]
//        .hasTrustDialogAccepted === true, report added:true.
// Existing file with unrelated keys, odd indentation and an existing project row -> the ONLY
//        byte difference is the inserted key (asserted as exact expected bytes, all four shapes).
// Key already true -> no write (mtime and bytes unchanged), skipped:'already_trusted';
//        value false -> becomes true.
// Cwd via a symlink -> symlink path AND realpath keys present; NFD-named folder -> the NFC
//        key is present too.
// Cwd === homeDir -> 'home'; cwd '/' -> 'root'; missing dir -> 'cwd_missing';
//        CTM_CLAUDE_FOLDER_TRUST=0 -> 'disabled_by_env'.
// CLAUDE_CONFIG_DIR set -> writes $CLAUDE_CONFIG_DIR/.claude.json, not HOME's.
// An injected lock/capture that throws (or a capture whose write refuses) -> {added:false,
//        error}, never a throw.
//
// Test hygiene: every test uses a throwaway directory (never the real ~/.claude.json) and passes
// `env`/`homeDir` explicitly, so nothing here mutates process.env.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const claudeFolderTrust = require('../lib/claude-folder-trust');
const {
  ensureClaudeFolderTrust,
  claudeTrustKeys,
  claudeConfigPath,
  isClaudeFolderTrustDisabled,
} = claudeFolderTrust;

const roots = [];
function makeRoot(prefix = 'ctm-claude-trust-') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  roots.push(root);
  return root;
}
function makeDir(parent, name) {
  const dir = path.join(parent, name);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}
function readConfig(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}
test.after(() => {
  for (const root of roots) fs.rmSync(root, { recursive: true, force: true });
});

// A HOME with nothing in it: the caller's config path is always inside a throwaway tree.
function sandbox() {
  const home = makeRoot('ctm-claude-trust-home-');
  const cwd = makeDir(makeRoot('ctm-claude-trust-cwd-'), 'work');
  return { home, cwd, configPath: path.join(home, '.claude.json'), env: { HOME: home } };
}

// The splice each shape must produce, spelled out: `original` with `insertion` appended exactly
// once, so `assert.equal(emitted, expected)` proves BOTH that the key went in and that no other
// byte moved. The anchor must occur exactly once, or the fixture itself is wrong.
function spliced(original, anchor, insertion) {
  assert.equal(original.split(anchor).length, 2, `fixture anchor ${JSON.stringify(anchor)} must occur exactly once`);
  return original.replace(anchor, `${anchor}${insertion}`);
}

test('a fresh HOME with no .claude.json gets the row for the launch cwd', async () => {
  const { home, cwd, configPath, env } = sandbox();
  assert.equal(fs.existsSync(configPath), false);

  const report = await ensureClaudeFolderTrust({ cwd, homeDir: home, env });

  assert.equal(report.added, true);
  assert.equal(report.configPath, configPath);
  assert.equal(report.error, undefined);
  assert.equal(report.skipped, undefined);
  assert.deepEqual(report.keys, [cwd, fs.realpathSync(cwd)].filter((v, i, a) => a.indexOf(v) === i));

  const config = readConfig(configPath);
  assert.deepEqual(Object.keys(config), ['projects'], 'the created file holds projects and nothing else');
  assert.equal(config.projects[fs.realpathSync(cwd)].hasTrustDialogAccepted, true);
  assert.equal(config.projects[cwd].hasTrustDialogAccepted, true);
});

test('an existing document keeps every unrelated byte — only the trust key is inserted', async () => {
  const { home, cwd, configPath, env } = sandbox();
  const other = makeDir(makeRoot('ctm-claude-trust-other-'), 'elsewhere');
  const original = `{\n  "numStartups": 12,\n\t"theme":"dark",\n  "projects": {\n    ${JSON.stringify(other)}: { "hasTrustDialogAccepted": true },\n    ${JSON.stringify(cwd)}: {\n      "allowedTools": ["Bash"]\n    }\n  },\n  "mcpServers": {}\n}\n`;
  fs.writeFileSync(configPath, original);

  const report = await ensureClaudeFolderTrust({ cwd, homeDir: home, env });

  assert.equal(report.added, true);
  // The cwd row's existing object gained exactly one member, appended after its last one; every
  // other byte -- the other row, its odd indentation, the tab in "theme" -- is unchanged.
  assert.equal(
    fs.readFileSync(configPath, 'utf8'),
    spliced(original, '"allowedTools": ["Bash"]', ', "hasTrustDialogAccepted": true'),
  );
  assert.equal(readConfig(configPath).projects[other].hasTrustDialogAccepted, true);
  assert.equal(readConfig(configPath).projects[cwd].hasTrustDialogAccepted, true);
  assert.deepEqual(readConfig(configPath).projects[cwd].allowedTools, ['Bash']);
});

test('a `projects` object with no row for the cwd gains exactly one row', async () => {
  const { home, cwd, configPath, env } = sandbox();
  const other = makeDir(makeRoot('ctm-claude-trust-other-'), 'elsewhere');
  const original = `{"projects":{${JSON.stringify(other)}:{"hasTrustDialogAccepted":true}}}`;
  fs.writeFileSync(configPath, original);

  const report = await ensureClaudeFolderTrust({ cwd, homeDir: home, env });

  assert.equal(report.added, true);
  assert.equal(
    fs.readFileSync(configPath, 'utf8'),
    `{"projects":{${JSON.stringify(other)}:{"hasTrustDialogAccepted":true}, ${JSON.stringify(cwd)}: { "hasTrustDialogAccepted": true }}}`,
  );
  assert.deepEqual(readConfig(configPath).projects, {
    [other]: { hasTrustDialogAccepted: true },
    [cwd]: { hasTrustDialogAccepted: true },
  });
});

test('a root object with no `projects` key gains exactly that key', async () => {
  const { home, cwd, configPath, env } = sandbox();
  const original = '{\n  "hasCompletedOnboarding": true\n}\n';
  fs.writeFileSync(configPath, original);

  const report = await ensureClaudeFolderTrust({ cwd, homeDir: home, env });

  assert.equal(report.added, true);
  assert.equal(
    fs.readFileSync(configPath, 'utf8'),
    `{\n  "hasCompletedOnboarding": true, "projects": { ${JSON.stringify(cwd)}: { "hasTrustDialogAccepted": true } }\n}\n`,
  );
  const config = readConfig(configPath);
  assert.equal(config.hasCompletedOnboarding, true);
  assert.equal(config.projects[cwd].hasTrustDialogAccepted, true);
});

test('an already-true key writes nothing; a false value becomes true', async () => {
  const { home, cwd, configPath, env } = sandbox();
  const trusted = `{"projects":{${JSON.stringify(cwd)}:{"hasTrustDialogAccepted":true}}}`;
  fs.writeFileSync(configPath, trusted);
  const before = fs.statSync(configPath);

  const report = await ensureClaudeFolderTrust({ cwd, homeDir: home, env });

  assert.equal(report.added, false);
  assert.equal(report.skipped, 'already_trusted');
  assert.equal(report.error, undefined);
  assert.equal(fs.readFileSync(configPath, 'utf8'), trusted, 'bytes unchanged');
  assert.equal(fs.statSync(configPath).mtimeMs, before.mtimeMs, 'mtime unchanged');

  const untrusted = `{"projects":{${JSON.stringify(cwd)}:{"hasTrustDialogAccepted":false,"allowedTools":[]}}}`;
  fs.writeFileSync(configPath, untrusted);
  const flipped = await ensureClaudeFolderTrust({ cwd, homeDir: home, env });

  assert.equal(flipped.added, true);
  assert.equal(flipped.skipped, undefined);
  assert.equal(
    fs.readFileSync(configPath, 'utf8'),
    untrusted.replace('"hasTrustDialogAccepted":false', '"hasTrustDialogAccepted":true'),
    'only the value span changed',
  );
  assert.deepEqual(readConfig(configPath).projects[cwd], { hasTrustDialogAccepted: true, allowedTools: [] });
});

test('a symlinked cwd records both the symlink path and the realpath', async () => {
  const { home, configPath, env } = sandbox();
  const root = makeRoot('ctm-claude-trust-link-');
  const real = makeDir(root, 'real-cwd');
  const link = path.join(root, 'link-cwd');
  fs.symlinkSync(real, link, 'dir');

  const report = await ensureClaudeFolderTrust({ cwd: link, homeDir: home, env });

  assert.equal(report.added, true);
  assert.ok(report.keys.includes(link), 'the literal (symlink) spelling is a key');
  assert.ok(report.keys.includes(fs.realpathSync(link)), 'the physical path is a key');
  const config = readConfig(configPath);
  assert.equal(config.projects[link].hasTrustDialogAccepted, true);
  assert.equal(config.projects[fs.realpathSync(link)].hasTrustDialogAccepted, true);
});

test('an NFD-named folder also gets its NFC key', async () => {
  const { home, configPath, env } = sandbox();
  const nfd = path.join(makeRoot('ctm-claude-trust-nfd-'), 'café');
  fs.mkdirSync(nfd, { recursive: true });
  const nfc = nfd.normalize('NFC');
  assert.notEqual(nfc, nfd, 'the fixture really is decomposed');

  const report = await ensureClaudeFolderTrust({ cwd: nfd, homeDir: home, env });

  assert.equal(report.added, true);
  assert.ok(report.keys.includes(nfd) && report.keys.includes(nfc));
  const config = readConfig(configPath);
  assert.equal(config.projects[nfc].hasTrustDialogAccepted, true, 'the NFC spelling is recorded');
  assert.equal(config.projects[nfd].hasTrustDialogAccepted, true, 'the literal spelling is recorded');
});

test('home, root, missing dir and the env kill switch all skip without writing', async () => {
  const { home, configPath, env } = sandbox();
  const homeInCwd = makeDir(makeRoot('ctm-claude-trust-self-'), 'self');

  const asHome = await ensureClaudeFolderTrust({ cwd: homeInCwd, homeDir: homeInCwd, env: { HOME: homeInCwd } });
  assert.equal(asHome.skipped, 'home');
  assert.equal(asHome.added, false);

  const asRoot = await ensureClaudeFolderTrust({ cwd: '/', homeDir: home, env });
  assert.equal(asRoot.skipped, 'root');
  assert.equal(asRoot.added, false);

  const missing = await ensureClaudeFolderTrust({ cwd: path.join(home, 'nope'), homeDir: home, env });
  assert.equal(missing.skipped, 'cwd_missing');
  assert.equal(missing.added, false);

  const notADir = path.join(makeRoot('ctm-claude-trust-file-'), 'a-file');
  fs.writeFileSync(notADir, 'x');
  assert.equal((await ensureClaudeFolderTrust({ cwd: notADir, homeDir: home, env })).skipped, 'cwd_missing');

  const noCwd = await ensureClaudeFolderTrust({ cwd: '', homeDir: home, env });
  assert.equal(noCwd.skipped, 'missing_cwd');

  const { cwd } = sandbox();
  const disabled = await ensureClaudeFolderTrust({ cwd, homeDir: home, env: { ...env, CTM_CLAUDE_FOLDER_TRUST: '0' } });
  assert.equal(disabled.skipped, 'disabled_by_env');
  assert.equal(disabled.added, false);

  for (const flag of ['0', 'false', 'no', 'off', 'FALSE', ' Off ']) {
    assert.equal(isClaudeFolderTrustDisabled({ CTM_CLAUDE_FOLDER_TRUST: flag }), true, `${flag} disables`);
  }
  for (const flag of ['', '1', 'true', 'yes', 'on', 'garbage', undefined]) {
    assert.equal(isClaudeFolderTrustDisabled({ CTM_CLAUDE_FOLDER_TRUST: flag }), false, `${flag} keeps it on (default ON)`);
  }
  assert.equal(fs.existsSync(configPath), false, 'nothing above wrote a config file');
});

test('CLAUDE_CONFIG_DIR wins over HOME', async () => {
  const { home, cwd, env } = sandbox();
  const configDir = makeRoot('ctm-claude-config-dir-');
  const expected = path.join(configDir, '.claude.json');

  const report = await ensureClaudeFolderTrust({ cwd, homeDir: home, env: { ...env, CLAUDE_CONFIG_DIR: configDir } });

  assert.equal(report.configPath, expected);
  assert.equal(report.added, true);
  assert.equal(readConfig(expected).projects[cwd].hasTrustDialogAccepted, true);
  assert.equal(fs.existsSync(path.join(home, '.claude.json')), false, "HOME's config was not touched");

  assert.equal(claudeConfigPath({ homeDir: home, env: {} }), path.join(home, '.claude.json'));
  assert.equal(claudeConfigPath({ homeDir: '', env: {} }), null);
});

test('a throwing lock, a throwing capture and a refusing write are all reported, never thrown', async () => {
  const { home, cwd, configPath, env } = sandbox();

  const lockFailure = await ensureClaudeFolderTrust({
    cwd, homeDir: home, env,
    deps: { withClientConfigLock: async () => { throw new Error('lock unavailable'); } },
  });
  assert.equal(lockFailure.added, false);
  assert.equal(lockFailure.error, 'lock unavailable');
  assert.equal(lockFailure.configPath, configPath);

  const captureFailure = await ensureClaudeFolderTrust({
    cwd, homeDir: home, env,
    deps: {
      withClientConfigLock: (fn) => fn({}),
      captureClientConfigFile: () => { throw new Error('capture refused'); },
    },
  });
  assert.equal(captureFailure.added, false);
  assert.equal(captureFailure.error, 'capture refused');

  // A capture that reports "the bytes moved" (its write refuses) is the same disposition.
  const refusing = { text: null, replace: () => { throw new Error('CLIENT_CONFIG_OWNERSHIP_LOST'); }, close: () => {} };
  const movedFailure = await ensureClaudeFolderTrust({
    cwd, homeDir: home, env,
    deps: { withClientConfigLock: (fn) => fn({}), captureClientConfigFile: () => refusing },
  });
  assert.equal(movedFailure.added, false);
  assert.equal(movedFailure.error, 'CLIENT_CONFIG_OWNERSHIP_LOST');
  assert.equal(fs.existsSync(configPath), false, 'no failure path wrote a file');
});

test('claudeTrustKeys pins the key set (order stable, deduped)', async () => {
  const { cwd } = sandbox();
  assert.deepEqual(claudeTrustKeys(cwd, fs.realpathSync(cwd)), [cwd, fs.realpathSync(cwd)].filter((v, i, a) => a.indexOf(v) === i));
  assert.deepEqual(claudeTrustKeys('/x'), ['/x']);
  // On win32 each key also gets Claude Code's forward-slash spelling; POSIX is unchanged.
  const winKeys = claudeTrustKeys('/x', 'C:\\Users\\me\\proj', 'win32');
  assert.ok(winKeys.includes('C:/Users/me/proj'), 'the forward-slash key Claude Code looks up');
  assert.ok(winKeys.includes('C:\\Users\\me\\proj'), 'the backslash key an older CTM wrote');
  assert.deepEqual(claudeTrustKeys('/x', 'C:\\Users\\me\\proj', 'linux'), ['/x', 'C:\\Users\\me\\proj']);
});

test('meta-test: 20 launches against one config file lose no row', async () => {
  const home = makeRoot('ctm-claude-trust-meta-home-');
  const configPath = path.join(home, '.claude.json');
  const cwds = Array.from({ length: 20 }, (_, i) => makeDir(makeRoot(`ctm-claude-trust-meta-${i}-`), `work-${i}`));

  // One lock, serialized — exactly the mutual exclusion the real client-config lock provides,
  // without this test depending on SQLite timing.
  let tail = Promise.resolve();
  const withClientConfigLock = (fn) => {
    const run = tail.then(() => fn());
    tail = run.then(() => undefined, () => undefined);
    return run;
  };

  const reports = await Promise.all(cwds.map((cwd) => ensureClaudeFolderTrust({
    cwd, homeDir: home, env: { HOME: home }, deps: { withClientConfigLock },
  })));

  assert.equal(reports.filter((r) => r.added).length, 20, 'every call reported its row added');
  const config = readConfig(configPath); // parses, or this throws
  assert.equal(Object.keys(config.projects).length, 20, 'all 20 rows are present');
  for (const cwd of cwds) {
    assert.equal(config.projects[cwd].hasTrustDialogAccepted, true, `${cwd} is trusted`);
  }
});

/* ------------------------------------------------------------------------------------------------
 * Folded from tests/launch-plan-claude-trust.test.js: prepareLaunchPlan() records the launch cwd's Claude
 * trust before the plan is handed to the spawner — the same primitive (`ensureClaudeFolderTrust`)
 * this file covers, driven through the launch plan.
 * ---------------------------------------------------------------------------------------------- */
// prepareLaunchPlan()
// records the launch cwd's Claude trust before the plan is handed to the spawner.
//
// A Claude spec with a temp HOME and a fresh cwd -> the returned plan carries
//        claudeTrustReport.added === true AND the config file already holds the row when the
//        `claudeTrust` progress step is posted (i.e. before the plan resolves).
// A Codex spec -> claudeTrustReport === null; a maintenanceOnly Claude refresh -> null.
// The single trust-row exception is the one the module's own comment names.
// A throwing trust module (injected) does not fail the plan, and argv is unchanged.
//
// prepareLaunchPlan is driven directly (in-process), the same way
// tests/launch-plan-maintenance-timing.test.js does, so the module under test can be swapped
// and the progress wire can be captured per invocation.

const { prepareLaunchPlan } = require('../lib/launch-plan-worker');

const launchRoots = [];
function makeLaunchRoot(prefix = 'ctm-launch-claude-trust-') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  launchRoots.push(root);
  fs.writeFileSync(path.join(root, 'claude'), '#!/bin/sh\nexit 0\n');
  fs.chmodSync(path.join(root, 'claude'), 0o755);
  fs.writeFileSync(path.join(root, 'codex'), '#!/bin/sh\nexit 0\n');
  fs.chmodSync(path.join(root, 'codex'), 0o755);
  return root;
}
test.after(() => {
  for (const root of launchRoots) fs.rmSync(root, { recursive: true, force: true });
});

function specFor(root, cmd, extra = {}) {
  return {
    sessionId: 'claude-trust-spec',
    generation: 1,
    cmd: path.join(root, cmd),
    args: [],
    cwd: extra.cwd || root,
    env: { HOME: root, PATH: root },
    homeDir: root,
    cliCacheFile: path.join(root, 'agent-cli-cache.json'),
    codexHome: path.join(root, '.codex'),
    memdaPort: 4863,
    skipProjectConfig: true,
    ...extra,
  };
}

test('a Claude launch records the trust row before the plan resolves', async () => {
  const root = makeLaunchRoot();
  const cwd = path.join(root, 'fresh-project');
  fs.mkdirSync(cwd, { recursive: true });
  const configPath = path.join(root, '.claude.json');
  assert.equal(fs.existsSync(configPath), false);

  const posted = [];
  let rowPresentWhenProgressPosted = null;
  const progressPort = {
    postMessage: (msg) => {
      posted.push(msg);
      if (msg && msg.step === 'claudeTrust') rowPresentWhenProgressPosted = fs.existsSync(configPath);
    },
  };

  const plan = await prepareLaunchPlan(specFor(root, 'claude', { cwd }), progressPort);

  assert.equal(plan.agentType, 'claude');
  assert.ok(plan.maintenance, 'the plan carries the diagnostics bundle (where codexHealth lives too)');
  assert.ok(plan.maintenance.claudeTrustReport, 'claudeTrustReport is on the returned plan');
  assert.equal(plan.maintenance.claudeTrustReport.added, true);
  assert.equal(plan.maintenance.claudeTrustReport.error, undefined);
  assert.equal(plan.maintenance.claudeTrustReport.configPath, configPath);
  assert.equal(rowPresentWhenProgressPosted, true, 'the row is on disk by the time the step is reported');
  assert.deepEqual(
    posted.filter((m) => m.type === 'progress' && m.step === 'claudeTrust').length,
    1,
    'exactly one claudeTrust progress message',
  );
  assert.equal(JSON.parse(fs.readFileSync(configPath, 'utf8')).projects[cwd].hasTrustDialogAccepted, true);
});

test('a Codex plan and a maintenanceOnly Claude refresh both carry claudeTrustReport: null', async () => {
  const root = makeLaunchRoot();
  const codexPlan = await prepareLaunchPlan(specFor(root, 'codex'), { postMessage: () => {} });
  assert.equal(codexPlan.agentType, 'codex');
  assert.equal(codexPlan.maintenance.claudeTrustReport, null);
  assert.equal(fs.existsSync(path.join(root, '.claude.json')), false, 'a codex launch writes nothing');

  const maintenancePlan = await prepareLaunchPlan(
    specFor(root, 'claude', { maintenanceOnly: true }),
    { postMessage: () => {} },
  );
  assert.equal(maintenancePlan.maintenance.claudeTrustReport, null);
  assert.equal(fs.existsSync(path.join(root, '.claude.json')), false, 'a maintenance refresh writes nothing');
});

test('the single trust-row exception is the one the module\'s own comment names', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'lib', 'launch-plan-worker.js'), 'utf8');
  assert.match(source, /AC-6e AMENDED/);
  assert.match(source, /claude-folder-pretrust/);
});

// Hygiene: the data dir is pinned to an EMPTY throwaway dir. The plan's trust step also
// calls the SINGULAR export for `<getDataDir()>/agent-bundles/trees` (lib/launch-plan-worker.js
// trustBundleTreesRoot), which this test does not patch -- so on a host that carries that folder the
// unpatched call wrote the fixture's own `.claude.json` and the assertion below failed for a
// reason unrelated to the fault it injects. The empty data dir makes the trees folder absent on every
// host, which is the same condition the other cases already rely on.
test('a throwing trust module does not fail the plan and leaves argv unchanged', async () => {
  await withTempDataDir(async () => {
    const root = makeLaunchRoot();
    const cwd = path.join(root, 'fresh-project');
    fs.mkdirSync(cwd, { recursive: true });
    // The plan's trust step calls the
    // PLURAL form (one lock for cwd + every --add-dir), so the injected fault targets that export.
    const original = claudeFolderTrust.ensureClaudeFoldersTrust;
    const posted = [];
    try {
      claudeFolderTrust.ensureClaudeFoldersTrust = () => { throw new Error('trust module exploded'); };
      const plan = await prepareLaunchPlan(
        specFor(root, 'claude', { cwd, args: ['--model', 'sonnet'] }),
        { postMessage: (msg) => posted.push(msg) },
      );
      assert.equal(plan.agentType, 'claude');
      assert.equal(plan.maintenance.claudeTrustReport.added, false);
      assert.equal(plan.maintenance.claudeTrustReport.error, 'trust module exploded');
      assert.ok(plan.args.includes('--model') && plan.args.includes('sonnet'), 'argv is unchanged');
      assert.equal(fs.existsSync(path.join(root, '.claude.json')), false, 'a failed module writes nothing');
      assert.equal(posted.filter((m) => m.type === 'progress' && m.step === 'claudeTrust').length, 1);
    } finally {
      claudeFolderTrust.ensureClaudeFoldersTrust = original;
    }
  });
});

/* ------------------------------------------------------------------------------------------------
 * Claude
 * Code 2.1.326 stops on its directory-trust dialog for every `--add-dir` folder with no trust
 * record, and CTM passes `--add-dir <dataDir>/agent-bundles/trees/<hash>/claude` to every box-side
 * Claude spawn. The same trust step therefore also records trust for the stable trees ROOT (Claude's
 * ancestor walk covers a non-git child), reported as `claudeTrustReport.bundleTrees`.
 *
 * Trees dir present -> bundleTrees.added === true and the temp config holds the trees row
 *        (both spellings: the macOS tmpdir is a symlink) beside the cwd row.
 * No trees dir -> bundleTrees === null and no agent-bundles key in the config.
 * A second run -> bundleTrees.skipped === 'already_trusted' and the config bytes are unchanged.
 * CTM_CLAUDE_FOLDER_TRUST=0 -> bundleTrees.skipped === 'disabled_by_env'; a Codex plan and a
 *        maintenanceOnly Claude refresh still give claudeTrustReport === null.
 * A throwing trees call -> the plan resolves, the cwd report is intact, bundleTrees.error is a
 *        non-empty string.
 * Exactly one claudeTrust progress message covers both calls (the existing pattern).
 *
 * Hygiene: the data dir is read from process.env (lib/data-dir.js), so each test points CTM_DATA_DIR
 * at a throwaway folder inside try/finally and restores CTM_DATA_DIR/MEMDA_DATA_DIR afterwards --
 * never at module top level.
 * ---------------------------------------------------------------------------------------------- */

async function withTempDataDir(body) {
  const dataDir = makeRoot('ctm-adddir-data-');
  const savedCtm = process.env.CTM_DATA_DIR;
  const savedMemda = process.env.MEMDA_DATA_DIR;
  process.env.CTM_DATA_DIR = dataDir;
  delete process.env.MEMDA_DATA_DIR;
  try {
    return await body(dataDir);
  } finally {
    if (savedCtm === undefined) delete process.env.CTM_DATA_DIR; else process.env.CTM_DATA_DIR = savedCtm;
    if (savedMemda === undefined) delete process.env.MEMDA_DATA_DIR; else process.env.MEMDA_DATA_DIR = savedMemda;
  }
}

function freshCwd(root) {
  const cwd = path.join(root, 'fresh-project');
  fs.mkdirSync(cwd, { recursive: true });
  return cwd;
}

test('the plan trusts the bundle-trees root beside the cwd row', async () => {
  await withTempDataDir(async (dataDir) => {
    const trees = makeDir(dataDir, 'agent-bundles/trees');
    const root = makeLaunchRoot();
    const cwd = freshCwd(root);
    const configPath = path.join(root, '.claude.json');

    const plan = await prepareLaunchPlan(specFor(root, 'claude', { cwd }), { postMessage: () => {} });

    const report = plan.maintenance.claudeTrustReport;
    assert.equal(report.bundleTrees.added, true);
    assert.equal(report.bundleTrees.error, undefined);
    assert.equal(report.bundleTrees.configPath, configPath);
    const config = readConfig(configPath);
    // The macOS tmpdir is a symlink (/var -> /private/var): the module records the resolved spelling
    // AND the realpath, and BOTH must be present.
    assert.equal(config.projects[fs.realpathSync(trees)].hasTrustDialogAccepted, true, 'realpath key');
    assert.equal(config.projects[trees].hasTrustDialogAccepted, true, 'literal key');
    assert.equal(config.projects[cwd].hasTrustDialogAccepted, true, 'the cwd row is beside it');
  });
});

test('no bundle-trees directory -> bundleTrees null and no trees key written', async () => {
  await withTempDataDir(async (dataDir) => {
    assert.equal(fs.existsSync(path.join(dataDir, 'agent-bundles')), false, 'the fixture has no bundle trees');
    const root = makeLaunchRoot();
    const cwd = freshCwd(root);

    const plan = await prepareLaunchPlan(specFor(root, 'claude', { cwd }), { postMessage: () => {} });

    const report = plan.maintenance.claudeTrustReport;
    assert.equal(report.bundleTrees, null);
    assert.equal(report.added, true, 'the cwd row is still recorded');
    const config = readConfig(path.join(root, '.claude.json'));
    assert.equal(
      Object.keys(config.projects).filter((key) => key.includes('agent-bundles')).length,
      0,
      'no bundle-trees key in the config',
    );
  });
});

test('a second run reports already_trusted and leaves the config bytes unchanged', async () => {
  await withTempDataDir(async (dataDir) => {
    makeDir(dataDir, 'agent-bundles/trees');
    const root = makeLaunchRoot();
    const cwd = freshCwd(root);
    const configPath = path.join(root, '.claude.json');

    const first = await prepareLaunchPlan(specFor(root, 'claude', { cwd }), { postMessage: () => {} });
    assert.equal(first.maintenance.claudeTrustReport.bundleTrees.added, true);
    const bytes = fs.readFileSync(configPath, 'utf8');

    const second = await prepareLaunchPlan(specFor(root, 'claude', { cwd }), { postMessage: () => {} });
    assert.equal(second.maintenance.claudeTrustReport.bundleTrees.skipped, 'already_trusted');
    assert.equal(second.maintenance.claudeTrustReport.bundleTrees.added, false);
    assert.equal(fs.readFileSync(configPath, 'utf8'), bytes, 'the file is byte-for-byte unchanged');
  });
});

test('the kill switch skips the trees call; codex and maintenanceOnly stay null', async () => {
  await withTempDataDir(async (dataDir) => {
    makeDir(dataDir, 'agent-bundles/trees');
    const root = makeLaunchRoot();
    const cwd = freshCwd(root);
    const configPath = path.join(root, '.claude.json');

    const disabled = await prepareLaunchPlan(
      specFor(root, 'claude', { cwd, env: { HOME: root, PATH: root, CTM_CLAUDE_FOLDER_TRUST: '0' } }),
      { postMessage: () => {} },
    );
    assert.equal(disabled.maintenance.claudeTrustReport.bundleTrees.skipped, 'disabled_by_env');
    assert.equal(disabled.maintenance.claudeTrustReport.bundleTrees.added, false);
    // The plan's trust step calls
    // the PLURAL form, whose disabled report is `{ skipped: [], disabled: true }` -- the kill switch
    // is reported as `disabled`, not as the singular form's `skipped: 'disabled_by_env'`.
    assert.equal(disabled.maintenance.claudeTrustReport.disabled, true, 'one flag covers both calls');
    assert.equal(fs.existsSync(configPath), false, 'a disabled trust step writes nothing');

    const codexPlan = await prepareLaunchPlan(specFor(root, 'codex'), { postMessage: () => {} });
    assert.equal(codexPlan.maintenance.claudeTrustReport, null);
    const maintenancePlan = await prepareLaunchPlan(
      specFor(root, 'claude', { maintenanceOnly: true }),
      { postMessage: () => {} },
    );
    assert.equal(maintenancePlan.maintenance.claudeTrustReport, null);
    assert.equal(fs.existsSync(configPath), false, 'neither writes the config');
  });
});

test('a throwing trees call is reported and never fails the plan', async () => {
  await withTempDataDir(async (dataDir) => {
    const trees = makeDir(dataDir, 'agent-bundles/trees');
    const root = makeLaunchRoot();
    const cwd = freshCwd(root);
    const configPath = path.join(root, '.claude.json');
    const original = claudeFolderTrust.ensureClaudeFolderTrust;
    try {
      // Throws ONLY for the trees cwd: the cwd call must still land its row, so the failure cannot be
      // faked by making .claude.json a directory (that would break the cwd call too).
      claudeFolderTrust.ensureClaudeFolderTrust = (options) => {
        if (path.resolve(options.cwd) === path.resolve(trees)) throw new Error('trees trust exploded');
        return original(options);
      };
      const plan = await prepareLaunchPlan(specFor(root, 'claude', { cwd }), { postMessage: () => {} });

      const report = plan.maintenance.claudeTrustReport;
      assert.equal(typeof report.bundleTrees.error, 'string');
      assert.ok(report.bundleTrees.error.length > 0, 'a non-empty error string');
      assert.equal(report.bundleTrees.added, false);
      assert.equal(report.bundleTrees.configPath, null);
      assert.equal(report.added, true, 'the cwd report is intact');
      assert.equal(report.error, undefined);
      assert.equal(readConfig(configPath).projects[fs.realpathSync(cwd)].hasTrustDialogAccepted, true);
    } finally {
      claudeFolderTrust.ensureClaudeFolderTrust = original;
    }
  });
});

test('one claudeTrust progress message covers both trust calls', async () => {
  await withTempDataDir(async (dataDir) => {
    makeDir(dataDir, 'agent-bundles/trees');
    const root = makeLaunchRoot();
    const cwd = freshCwd(root);

    const posted = [];
    const plan = await prepareLaunchPlan(
      specFor(root, 'claude', { cwd }),
      { postMessage: (msg) => posted.push(msg) },
    );

    assert.equal(plan.maintenance.claudeTrustReport.bundleTrees.added, true, 'both calls ran');
    assert.deepEqual(
      posted.filter((m) => m.type === 'progress' && m.step === 'claudeTrust').length,
      1,
      'exactly one claudeTrust progress message',
    );
  });
});

/* ------------------------------------------------------------------------------------------------
 * The launch plan's agent type comes from the executable's STEM.
 *
 * On a native Windows install there is no `[claude-trust]` line and no `[mcp-profile]` line, and
 * Claude Code shows its OWN directory-trust dialog. After the PATHEXT resolution the
 * resolved command is `C:\Users\example\.local\bin\claude.exe`, so a `path.basename(cmd).toLowerCase()
 * === 'claude'` comparison saw `claude.exe`, the plan's agentType became `claude.exe`, and every
 * `agentType === 'claude'` gate (this file's trust step, the MCP profile args, the resume branches)
 * silently skipped.
 *
 * `C:\Users\me\.local\bin\claude.exe` -> 'claude' AND the trust row is recorded; `codex.CMD`
 * -> 'codex'; a bare `claude` -> 'claude'; `/usr/local/bin/claude` -> 'claude'; `claudex.exe` is NOT
 * 'claude' and writes nothing. Every POSIX spelling keeps its old answer.
 * ---------------------------------------------------------------------------------------------- */

// A launch root carrying every spelling these legs drive through the resolver (makeLaunchRoot already
// writes executable `claude` and `codex`).
function agentTypeRoot() {
  const root = makeLaunchRoot('ctm-launch-agenttype-');
  for (const name of ['claude.exe', 'codex.CMD', 'claudex.exe']) {
    const file = path.join(root, name);
    fs.writeFileSync(file, '#!/bin/sh\nexit 0\n');
    fs.chmodSync(file, 0o755);
  }
  return root;
}

test('a resolved win32 claude.exe plans as claude and records the trust row', async () => {
  await withTempDataDir(async () => {
    const root = agentTypeRoot();
    const cwd = path.join(root, 'fresh-project');
    fs.mkdirSync(cwd, { recursive: true });
    const configPath = path.join(root, '.claude.json');
    assert.equal(fs.existsSync(configPath), false);

    const posted = [];
    const plan = await prepareLaunchPlan(
      { ...specFor(root, 'claude', { cwd }), cmd: 'C:\\Users\\me\\.local\\bin\\claude.exe' },
      { postMessage: (msg) => posted.push(msg) },
    );

    assert.equal(plan.agentType, 'claude', 'the win32 executable stem is claude, not claude.exe');
    assert.ok(plan.maintenance.claudeTrustReport, 'the trust step ran for a claude.exe launch');
    assert.equal(plan.maintenance.claudeTrustReport.added, true);
    assert.equal(plan.maintenance.claudeTrustReport.error, undefined);
    assert.equal(plan.maintenance.claudeTrustReport.configPath, configPath);
    assert.equal(JSON.parse(fs.readFileSync(configPath, 'utf8')).projects[cwd].hasTrustDialogAccepted, true);
    assert.equal(
      posted.filter((m) => m.type === 'progress' && m.step === 'claudeTrust').length,
      1,
      'exactly one claudeTrust progress message',
    );
  });
});

test('a resolved win32 codex.CMD plans as codex, with no Claude trust step', async () => {
  const root = agentTypeRoot();
  const plan = await prepareLaunchPlan(specFor(root, 'codex.CMD'), { postMessage: () => {} });
  assert.equal(plan.agentType, 'codex');
  assert.equal(plan.maintenance.claudeTrustReport, null);
  assert.equal(fs.existsSync(path.join(root, '.claude.json')), false, 'a codex launch writes nothing');
});

test('a bare `claude` and a POSIX absolute path both still plan as claude', async () => {
  await withTempDataDir(async () => {
    const root = agentTypeRoot();
    const bareCwd = path.join(root, 'bare-project');
    fs.mkdirSync(bareCwd, { recursive: true });
    const bare = await prepareLaunchPlan(
      { ...specFor(root, 'claude', { cwd: bareCwd }), cmd: 'claude' },
      { postMessage: () => {} },
    );
    assert.equal(bare.agentType, 'claude', 'a bare command name is unchanged');
    assert.equal(bare.maintenance.claudeTrustReport.added, true);

    const posixCwd = path.join(root, 'posix-project');
    fs.mkdirSync(posixCwd, { recursive: true });
    const posix = await prepareLaunchPlan(
      { ...specFor(root, 'claude', { cwd: posixCwd }), cmd: '/usr/local/bin/claude' },
      { postMessage: () => {} },
    );
    assert.equal(posix.agentType, 'claude', 'a POSIX absolute path is unchanged');
  });
});

test('claudex.exe is NOT claude and triggers no Claude trust write', async () => {
  const root = agentTypeRoot();
  const plan = await prepareLaunchPlan(specFor(root, 'claudex.exe'), { postMessage: () => {} });
  assert.notEqual(plan.agentType, 'claude');
  assert.equal(plan.agentType, 'claudex', 'only a real Windows extension is stripped');
  assert.equal(plan.maintenance?.claudeTrustReport ?? null, null);
  assert.equal(fs.existsSync(path.join(root, '.claude.json')), false, 'no Claude trust write');
});

/* ------------------------------------------------------------------------------------------------
 * The
 * folder-trust write survives a concurrent VENDOR rewrite. Claude Code rewrites `~/.claude.json`
 * non-atomically from uncoordinated processes and takes no lock, so CTM's locked read-modify-write
 * can lose the compare-and-swap (`CLIENT_CONFIG_OWNERSHIP_LOST`) even while holding the lock. The
 * write is now retried as a WHOLE unit on that code only, and after a successful replace the file is
 * re-read once and every planned key confirmed.
 *
 * A real concurrent writer rewriting a TEMP-HOME config in place while 20 sequential calls
 *        run: no row is lost and at least one call reports attempts > 1 (the retry really fired).
 * A non-contention code is attempted exactly once; an ownership-lost refusal is retried up to
 *        TRUST_WRITE_ATTEMPTS with backoff+jitter; the budget stops a further attempt (fake clock).
 * ---------------------------------------------------------------------------------------------- */
const { Worker } = require('node:worker_threads');
const {
  writeTrustRowsWithRetry,
  verifyTrustRows,
  TRUST_WRITE_ATTEMPTS,
  TRUST_WRITE_BACKOFF_MS,
  TRUST_WRITE_JITTER_MS,
  TRUST_WRITE_BUDGET_MS,
  resolveDeps,
} = claudeFolderTrust;

// The real machinery every injected seam falls back to: the lib's OWN dependency bag, so this test
// overrides only the one seam it is about and never names a memda path itself.
function realDeps(overrides = {}) {
  return { ...resolveDeps(), ...overrides };
}

function ownershipLost() {
  return Object.assign(new Error('CLIENT_CONFIG_OWNERSHIP_LOST'), { code: 'CLIENT_CONFIG_OWNERSHIP_LOST' });
}

test('the retry constants match the documented budget', () => {
  assert.equal(TRUST_WRITE_ATTEMPTS, 4);
  assert.deepEqual(TRUST_WRITE_BACKOFF_MS, [150, 300, 600]);
  assert.equal(TRUST_WRITE_JITTER_MS, 100);
  assert.equal(TRUST_WRITE_BUDGET_MS, 5000);
});

test('a non-contention code is attempted exactly once (no retry, no budget)', async () => {
  for (const code of ['CLIENT_CONFIG_LOCK_TIMEOUT', 'CLIENT_CONFIG_LOCK_UNAVAILABLE', 'CLIENT_CONFIG_PARSE_REFUSED']) {
    let lockCalls = 0;
    const deps = realDeps({
      withClientConfigLock: async () => { lockCalls += 1; throw Object.assign(new Error('nope'), { code, step: 'lock_runtime' }); },
    });
    const error = await writeTrustRowsWithRetry(
      { d: deps, keys: ['/x'], configPath: '/tmp/x/.claude.json', homeDir: '/tmp/x', launchEnv: {} },
      { sleep: async () => { throw new Error('must not sleep'); }, now: () => 0, random: () => 0 },
    ).then(() => null, (e) => e);
    assert.equal(lockCalls, 1, `${code}: exactly one attempt`);
    assert.equal(error.code, code, `${code}: the code is preserved`);
    assert.equal(error.attempts, 1, `${code}: the refusal carries attempts=1`);
    assert.equal(error.step, 'lock_runtime', `${code}: the fixed attribution rides along`);
  }
});

test('an ownership-lost refusal retries the WHOLE unit up to TRUST_WRITE_ATTEMPTS with backoff+jitter', async () => {
  let lockCalls = 0;
  let captureCalls = 0;
  const slept = [];
  const deps = realDeps({
    withClientConfigLock: async (fn) => { lockCalls += 1; return fn({}); },
    captureClientConfigFile: () => { captureCalls += 1; throw ownershipLost(); },
  });

  const error = await writeTrustRowsWithRetry(
    { d: deps, keys: ['/x'], configPath: '/tmp/x/.claude.json', homeDir: '/tmp/x', launchEnv: {} },
    { sleep: async (ms) => { slept.push(ms); }, now: () => 0, random: () => 0.5 },
  ).then(() => null, (e) => e);

  assert.equal(lockCalls, TRUST_WRITE_ATTEMPTS, 'the lock is re-acquired for every attempt');
  assert.equal(captureCalls, TRUST_WRITE_ATTEMPTS, 'the capture is re-run for every attempt');
  assert.equal(error.attempts, TRUST_WRITE_ATTEMPTS);
  assert.equal(error.code, 'CLIENT_CONFIG_OWNERSHIP_LOST');
  // backoff[i] + floor(0.5 * 100) = 50ms of jitter on each of the first n-1 gaps.
  assert.deepEqual(slept, [200, 350, 650], 'the documented backoff plus the injected jitter');
});

test('a later attempt that succeeds reports its attempt count and stops', async () => {
  let captureCalls = 0;
  const slept = [];
  const deps = realDeps({
    withClientConfigLock: async (fn) => fn({}),
    captureClientConfigFile: () => {
      captureCalls += 1;
      if (captureCalls < 3) throw ownershipLost();
      return { text: '{}', replace: () => ({ written: true }), close() {} };
    },
  });

  const result = await writeTrustRowsWithRetry(
    { d: deps, keys: ['/x'], configPath: '/tmp/x/.claude.json', homeDir: '/tmp/x', launchEnv: {} },
    { sleep: async (ms) => { slept.push(ms); }, now: () => 0, random: () => 0 },
  );
  assert.deepEqual(result, { added: true, attempts: 3 });
  assert.deepEqual(slept, [150, 300], 'one backoff between attempts, never after the last');
});

test('the retry budget stops a further attempt (fake clock past TRUST_WRITE_BUDGET_MS)', async () => {
  // The injected "clock" advances 4 s per failed attempt, so after the second failure the NEXT
  // attempt would start at 8.15 s — past the 5 s budget measured from the first attempt.
  let clock = 0;
  const slept = [];
  const deps = realDeps({
    withClientConfigLock: async () => { clock += 4000; throw ownershipLost(); },
  });

  const error = await writeTrustRowsWithRetry(
    { d: deps, keys: ['/x'], configPath: '/tmp/x/.claude.json', homeDir: '/tmp/x', launchEnv: {} },
    { sleep: async (ms) => { slept.push(ms); clock += ms; }, now: () => clock, random: () => 0 },
  ).then(() => null, (e) => e);

  assert.equal(error.attempts, 2, 'the budget stopped the third attempt');
  assert.deepEqual(slept, [150], 'only the one in-budget backoff ran');
});

test('the report carries attempts and verified (skipped when nothing was written)', async () => {
  const { home, cwd, configPath, env } = sandbox();

  const first = await ensureClaudeFolderTrust({ cwd, homeDir: home, env, deps: { withClientConfigLock: (fn) => fn() } });
  assert.equal(first.added, true);
  assert.equal(first.attempts, 1, 'a clean first write is a single attempt');
  assert.equal(first.verified, 'yes', 'the read-back confirmed the row');
  assert.equal(readConfig(configPath).projects[cwd].hasTrustDialogAccepted, true);

  const second = await ensureClaudeFolderTrust({ cwd, homeDir: home, env, deps: { withClientConfigLock: (fn) => fn() } });
  assert.equal(second.added, false);
  assert.equal(second.skipped, 'already_trusted', 'the singular form reports the already-trusted skip');
  assert.equal(second.verified, 'skipped', 'nothing was written, so there is nothing to read back');
});

test('verifyTrustRows reports yes/no and never throws', async () => {
  const { home, cwd, configPath, env } = sandbox();
  await ensureClaudeFolderTrust({ cwd, homeDir: home, env, deps: { withClientConfigLock: (fn) => fn() } });

  assert.equal(await verifyTrustRows({ configPath, keys: [cwd] }, realDeps()), 'yes');
  assert.equal(await verifyTrustRows({ configPath, keys: ['/not/present'] }, realDeps()), 'no');
  // A READ FAILURE is 'no', never a throw — the write landed; a later vendor write may have moved it.
  assert.equal(await verifyTrustRows({ configPath: path.join(home, 'missing', '.claude.json'), keys: [cwd] }, realDeps()), 'no');
});

// The vendor writer: a WORKER THREAD that rewrites the SAME config path every 2-10 ms with fresh
// bytes, union-preserving (it re-reads and keeps every row it finds), until the main thread tells it
// to stop. Writes go through a temp leaf + rename, exactly as a real non-atomic vendor rewrite does —
// so the contended class is the capture's compare-and-swap refusal, never a torn/invalid JSON
// document. A Worker (not child_process, and not an async task on this event loop) is what makes the
// contention REAL: `writeTrustRows` is synchronous inside the lock callback, so only a second thread
// can interleave a rename between CTM's capture and its replace. It is also what keeps this file in
// the unit tier — tools/classify-test-tier.js tags a spawned process as e2e, never a Worker
// (precedent: tests/agent-cli-single-resolver.test.js).
const VENDOR_WRITER_SRC = `
const { parentPort, workerData } = require('node:worker_threads');
const fs = require('fs');
const file = workerData.file;
const vendorKey = workerData.vendorKey;
let n = 0;
function writeOnce() {
  let doc = {};
  try { doc = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { doc = {}; }
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) doc = {};
  if (!doc.projects || typeof doc.projects !== 'object' || Array.isArray(doc.projects)) doc.projects = {};
  doc.projects[vendorKey] = { hasTrustDialogAccepted: true };
  doc.vendorSeq = (typeof doc.vendorSeq === 'number' ? doc.vendorSeq : 0) + 1;
  const tmp = file + '.vendor-' + n;
  fs.writeFileSync(tmp, JSON.stringify(doc));
  fs.renameSync(tmp, file);
  n += 1;
}
// The stop message is the ONLY stop condition (never a wall-clock deadline): the vendor answers it
// with one LAST union-preserving write — keeping whatever CTM wrote meanwhile — and reports back, so
// the main thread waits on that message rather than on a timer.
parentPort.on('message', () => { writeOnce(); parentPort.postMessage('stopped'); });
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
(async () => {
  writeOnce();
  for (;;) {
    await sleep(2 + Math.floor(Math.random() * 8)); // the 2-10 ms vendor cadence
    writeOnce();
  }
})();
`;

test('20 sequential writes survive a real concurrent vendor writer', async (t) => {
  const home = makeRoot('ctm-claude-trust-race-home-');
  const configPath = path.join(home, '.claude.json');
  const cwds = Array.from({ length: 20 }, (_, i) => makeDir(makeRoot(`ctm-claude-trust-race-${i}-`), `work-${i}`));
  const vendorDir = makeDir(makeRoot('ctm-claude-trust-race-vendor-'), 'vendor');
  // A wider document means a wider capture→replace window, so the contention is reached reliably.
  const seeded = { projects: {} };
  for (let i = 0; i < 1200; i += 1) seeded.projects[`/seed/${i}`] = { hasTrustDialogAccepted: true };
  fs.writeFileSync(configPath, JSON.stringify(seeded));

  const vendor = new Worker(VENDOR_WRITER_SRC, { eval: true, workerData: { file: configPath, vendorKey: vendorDir } });
  t.after(() => vendor.terminate());

  // The same serialized lock the real client-config lock provides for the CTM side; the vendor
  // writer takes no lock at all — that is exactly the contention under test.
  let tail = Promise.resolve();
  const withClientConfigLock = (fn) => {
    const run = tail.then(() => fn());
    tail = run.then(() => undefined, () => undefined);
    return run;
  };

  const reports = [];
  try {
    for (const cwd of cwds) {
      reports.push(await ensureClaudeFolderTrust({ cwd, homeDir: home, env: { HOME: home }, deps: { withClientConfigLock } }));
    }
  } finally {
    // Stop the vendor and wait on its own 'stopped' report (a condition, never a wall-clock
    // deadline), then join the thread so nothing is still writing while the document is asserted.
    const stopped = new Promise((resolve) => vendor.once('message', resolve));
    vendor.postMessage('stop');
    await stopped;
    await vendor.terminate();
  }

  assert.equal(reports.every((r) => Number.isInteger(r.attempts) && r.attempts >= 1), true, 'every report carries its attempt count');
  assert.ok(Math.max(...reports.map((r) => r.attempts)) > 1,
    `the retry fired at least once (attempts: ${reports.map((r) => r.attempts).join(',')})`);

  // The vendor is stopped. Its last union-preserving write kept whatever CTM had written while it
  // ran; a vendor rename landing just AFTER a successful CTM write can still drop that one row
  // (which `verified=no` is exactly what measures). One idempotent convergence pass
  // — the same call the next launch makes — therefore lands every remaining row, and the final
  // document is asserted complete: no row is ever permanently lost.
  for (const cwd of cwds) {
    const trusted = readConfig(configPath).projects[cwd]?.hasTrustDialogAccepted === true;
    if (trusted) continue;
    const repair = await ensureClaudeFolderTrust({ cwd, homeDir: home, env: { HOME: home }, deps: { withClientConfigLock: (fn) => fn() } });
    assert.equal(repair.added, true, `${cwd} was re-written by the convergence pass`);
  }

  const config = readConfig(configPath); // parses, or this throws
  for (const cwd of cwds) {
    assert.equal(config.projects[cwd]?.hasTrustDialogAccepted, true, `${cwd} is trusted`);
  }
  assert.equal(config.projects[vendorDir].hasTrustDialogAccepted, true, "the vendor writer's last key survived");
});
