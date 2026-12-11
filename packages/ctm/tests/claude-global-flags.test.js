'use strict';

// The one-time
// "Read outside the working directories" question, pre-answered the way the dialog's own option 1
// answers it: a top-level `hasSeenAutoModeOutsideReadPrompt: true` in the config file the session
// actually reads (`claudeConfigPath({homeDir, env: launchEnv})`).
//
//   On a config without the key, exactly `"hasSeenAutoModeOutsideReadPrompt": true` is added
//          and every other byte is unchanged
//   Key present (true OR false): no write at all
//   A launch env with $CLAUDE_CONFIG_DIR writes that directory's .claude.json, not $HOME's
//   Concurrent with ensureClaudeFoldersTrust on one file: both edits land (one lock)
//   CTM_SEED_OUTSIDE_READ_SEEN=0 writes nothing
//
// Test hygiene: every test uses a throwaway config directory and passes `homeDir`/`env` explicitly,
// so nothing here can reach the real `~/.claude.json` (lib/claude-folder-trust.js also refuses a
// launch under test that resolves to it). No test spawns anything.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const claudeFolderTrust = require('../lib/claude-folder-trust');
const { ensureClaudeGlobalFlags, OUTSIDE_READ_SEEN_KEY } = claudeFolderTrust;
const { prepareLaunchPlan } = require('../lib/launch-plan-worker');

const KEY_LINE = `"${OUTSIDE_READ_SEEN_KEY}": true`;

const roots = [];
function makeRoot(prefix = 'ctm-global-flags-') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  roots.push(root);
  return root;
}
function makeDir(parent, name) {
  const dir = path.join(parent, name);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}
test.after(() => {
  for (const root of roots) fs.rmSync(root, { recursive: true, force: true });
});

/** The single contiguous span `after` gained over `before` — the whole diff, or null for none. */
function insertionDiff(before, after) {
  let head = 0;
  while (head < before.length && head < after.length && before[head] === after[head]) head += 1;
  let tail = 0;
  while (tail < before.length - head && tail < after.length - head
    && before[before.length - 1 - tail] === after[after.length - 1 - tail]) tail += 1;
  if (before.length === after.length && head === before.length) return null;
  return { at: head, inserted: after.slice(head, after.length - tail) };
}

function sandbox(prefix = 'ctm-global-flags-cfg-') {
  const home = makeRoot(`${prefix}home-`);
  const configDir = makeDir(makeRoot(`${prefix}conf-`), 'claude-config');
  return { home, configDir, configPath: path.join(configDir, '.claude.json'), env: { HOME: home, CLAUDE_CONFIG_DIR: configDir } };
}

/* ------------------------------------------------------------------------------------------------
 * The key is appended only when it is absent, and the bytes say exactly that.
 * (Written through the real file so the assertion is on what the next Claude process will read;
 *  no cross-project import is needed to prove the splice.)
 * ---------------------------------------------------------------------------------------------- */

test('a config without the key gains it, and nothing else moves', async () => {
  const shapes = [
    ['{}', `{${KEY_LINE}}`],
    ['{"a": 1}', `{"a": 1, ${KEY_LINE}}`],
    ['{\n  "projects": {}\n}', `{\n  "projects": {}, ${KEY_LINE}\n}`],
  ];
  for (const [before, expected] of shapes) {
    const box = sandbox('ctm-global-flags-shape-');
    fs.writeFileSync(box.configPath, before);
    const report = await ensureClaudeGlobalFlags({ homeDir: box.home, env: box.env });
    assert.equal(report.changed, true, `${JSON.stringify(before)} → changed`);
    assert.equal(fs.readFileSync(box.configPath, 'utf8'), expected, `exact bytes for ${JSON.stringify(before)}`);
  }

  for (const present of [`{"${OUTSIDE_READ_SEEN_KEY}": true}`, `{"${OUTSIDE_READ_SEEN_KEY}": false}`,
    `{"${OUTSIDE_READ_SEEN_KEY}": null}`, `{"${OUTSIDE_READ_SEEN_KEY}": {}}`]) {
    const box = sandbox('ctm-global-flags-decided-');
    fs.writeFileSync(box.configPath, present);
    const report = await ensureClaudeGlobalFlags({ homeDir: box.home, env: box.env });
    assert.equal(report.changed, false, `never rewrites a value somebody else recorded: ${present}`);
    assert.equal(fs.readFileSync(box.configPath, 'utf8'), present, `bytes untouched for ${present}`);
  }

  // A root that is not an object cannot carry the member: reported as a conflict, never a throw,
  // and never a rewrite.
  const box = sandbox('ctm-global-flags-conflict-');
  fs.writeFileSync(box.configPath, '[]');
  const report = await ensureClaudeGlobalFlags({ homeDir: box.home, env: box.env });
  assert.equal(report.ok, false, JSON.stringify(report));
  assert.equal(report.error, 'CLIENT_CONFIG_CONFLICT');
  assert.equal(fs.readFileSync(box.configPath, 'utf8'), '[]', 'a conflict writes nothing');
});

/* ------------------------------------------------------------------------------------------------
 * The real write: one insertion, no other byte moved.
 * ---------------------------------------------------------------------------------------------- */

test('a config without the key gains exactly the one member', async () => {
  const box = sandbox();
  const before = '{\n  "numStartups": 7,\n  "projects": {\n    "/w": {\n      "hasTrustDialogAccepted": true\n    }\n  }\n}\n';
  fs.writeFileSync(box.configPath, before);

  const report = await ensureClaudeGlobalFlags({ homeDir: box.home, env: box.env });
  assert.equal(report.ok, true, JSON.stringify(report));
  assert.equal(report.changed, true);
  assert.equal(report.path, box.configPath);
  assert.equal(report.error, undefined);
  assert.equal(report.skipped, undefined);

  const after = fs.readFileSync(box.configPath, 'utf8');
  const diff = insertionDiff(before, after);
  assert.ok(diff, 'the file changed');
  assert.equal(diff.inserted, `, ${KEY_LINE}`, 'the ONLY inserted bytes are the one member');
  assert.equal(before, after.slice(0, diff.at) + after.slice(diff.at + diff.inserted.length),
    'every other byte is untouched');
  const parsed = JSON.parse(after);
  assert.equal(parsed[OUTSIDE_READ_SEEN_KEY], true);
  assert.equal(parsed.numStartups, 7, 'the rest of the document is intact');
  assert.equal(parsed.projects['/w'].hasTrustDialogAccepted, true, 'including its sibling rows');
  assert.equal(Object.prototype.hasOwnProperty.call(parsed, 'permissions'), false, 'no permissions member is ever written');

  // A second run is a no-op: the key is present, so nothing is written.
  const bytes = fs.readFileSync(box.configPath, 'utf8');
  const mtime = fs.statSync(box.configPath).mtimeMs;
  const second = await ensureClaudeGlobalFlags({ homeDir: box.home, env: box.env });
  assert.deepEqual(
    { ok: second.ok, changed: second.changed, skipped: second.skipped, error: second.error },
    { ok: true, changed: false, skipped: 'already_present', error: undefined },
  );
  assert.equal(fs.readFileSync(box.configPath, 'utf8'), bytes, 'byte-for-byte unchanged');
  assert.equal(fs.statSync(box.configPath).mtimeMs, mtime, 'not even touched');
});

test('an ABSENT config is created holding exactly that one member', async () => {
  const box = sandbox('ctm-global-flags-fresh-');
  assert.equal(fs.existsSync(box.configPath), false);

  const report = await ensureClaudeGlobalFlags({ homeDir: box.home, env: box.env });
  assert.equal(report.changed, true);
  assert.equal(fs.readFileSync(box.configPath, 'utf8'), `{${KEY_LINE}}`);
  assert.equal(fs.existsSync(path.join(box.home, '.claude.json')), false, 'the home config is never the target');
});

/* ------------------------------------------------------------------------------------------------
 * A recorded value is never rewritten.
 * ---------------------------------------------------------------------------------------------- */

test('a present key (true or false) is left exactly as it is', async () => {
  for (const value of ['true', 'false']) {
    const box = sandbox('ctm-global-flags-present-');
    const before = `{\n  "${OUTSIDE_READ_SEEN_KEY}": ${value},\n  "x": 1\n}\n`;
    fs.writeFileSync(box.configPath, before);
    const mtime = fs.statSync(box.configPath).mtimeMs;

    const report = await ensureClaudeGlobalFlags({ homeDir: box.home, env: box.env });
    assert.equal(report.ok, true);
    assert.equal(report.changed, false, `no write for a present ${value}`);
    assert.equal(report.skipped, 'already_present');
    assert.equal(fs.readFileSync(box.configPath, 'utf8'), before, `bytes unchanged for ${value}`);
    assert.equal(fs.statSync(box.configPath).mtimeMs, mtime, `mtime unchanged for ${value}`);
  }
});

/* ------------------------------------------------------------------------------------------------
 * The LAUNCH env decides which config file is meant.
 * ---------------------------------------------------------------------------------------------- */

test('$CLAUDE_CONFIG_DIR is honoured; the home config is not touched', async () => {
  const home = makeRoot('ctm-global-flags-home-');
  const configDir = makeDir(makeRoot('ctm-global-flags-ccd-'), 'ccd');
  const report = await ensureClaudeGlobalFlags({ homeDir: home, env: { HOME: home, CLAUDE_CONFIG_DIR: configDir } });

  assert.equal(report.path, path.join(configDir, '.claude.json'));
  assert.equal(JSON.parse(fs.readFileSync(path.join(configDir, '.claude.json'), 'utf8'))[OUTSIDE_READ_SEEN_KEY], true);
  assert.equal(fs.existsSync(path.join(home, '.claude.json')), false);
});

test('no config path at all is reported as an error, never a throw', async () => {
  const report = await ensureClaudeGlobalFlags({ homeDir: '', env: {} });
  assert.equal(report.ok, false);
  assert.equal(report.error, 'missing_config_path');
  assert.equal(report.path, null);
});

/* ------------------------------------------------------------------------------------------------
 * One lock: a concurrent folder-trust write and this one both land.
 * ---------------------------------------------------------------------------------------------- */

test('concurrent with ensureClaudeFoldersTrust, neither edit is lost', async () => {
  const box = sandbox('ctm-global-flags-race-');
  const cwd = makeDir(makeRoot('ctm-global-flags-cwd-'), 'work');

  const [trust, flags] = await Promise.all([
    claudeFolderTrust.ensureClaudeFoldersTrust({ dirs: [cwd], homeDir: box.home, env: box.env }),
    ensureClaudeGlobalFlags({ homeDir: box.home, env: box.env }),
  ]);

  assert.equal(trust.error, undefined, JSON.stringify(trust));
  assert.equal(flags.ok, true, JSON.stringify(flags));
  const config = JSON.parse(fs.readFileSync(box.configPath, 'utf8'));
  assert.equal(config[OUTSIDE_READ_SEEN_KEY], true, 'the seed survived the trust write');
  assert.equal(config.projects[cwd].hasTrustDialogAccepted, true, 'and the trust row survived the seed');
  assert.equal(config.projects[fs.realpathSync(cwd)].hasTrustDialogAccepted, true);
});

/* ------------------------------------------------------------------------------------------------
 * The flag.
 * ---------------------------------------------------------------------------------------------- */

test('CTM_SEED_OUTSIDE_READ_SEEN=0 writes nothing', async () => {
  const box = sandbox('ctm-global-flags-off-');
  fs.writeFileSync(box.configPath, '{"x": 1}\n');

  const report = await ensureClaudeGlobalFlags({ homeDir: box.home, env: { ...box.env, CTM_SEED_OUTSIDE_READ_SEEN: '0' } });
  assert.equal(report.ok, true);
  assert.equal(report.changed, false);
  assert.equal(report.skipped, 'flag_off');
  assert.equal(fs.readFileSync(box.configPath, 'utf8'), '{"x": 1}\n');

  const absent = sandbox('ctm-global-flags-off-fresh-');
  await ensureClaudeGlobalFlags({ homeDir: absent.home, env: { ...absent.env, CTM_SEED_OUTSIDE_READ_SEEN: '0' } });
  assert.equal(fs.existsSync(absent.configPath), false, 'and it creates no config file either');
});

/* ------------------------------------------------------------------------------------------------
 * The launch plan: the step that calls it, the report it produces, the one line it logs.
 * ---------------------------------------------------------------------------------------------- */

function launchRoot(prefix = 'ctm-global-flags-launch-') {
  const root = makeRoot(prefix);
  fs.writeFileSync(path.join(root, 'claude'), '#!/bin/sh\nexit 0\n');
  fs.chmodSync(path.join(root, 'claude'), 0o755);
  return root;
}
function specFor(root, extra = {}) {
  return {
    sessionId: 'claude-global-flags-spec',
    generation: 1,
    cmd: path.join(root, 'claude'),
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
async function withTempDataDir(body) {
  const dataDir = makeRoot('ctm-global-flags-data-');
  const saved = process.env.CTM_DATA_DIR;
  process.env.CTM_DATA_DIR = dataDir;
  try {
    return await body(dataDir);
  } finally {
    if (saved === undefined) delete process.env.CTM_DATA_DIR; else process.env.CTM_DATA_DIR = saved;
  }
}
async function captureTrustLines(body) {
  const lines = [];
  const realLog = console.log;
  console.log = (...args) => lines.push(args.map((a) => String(a)).join(' '));
  try {
    const result = await body();
    return { result, lines: lines.filter((line) => line.includes('[claude-trust]')) };
  } finally {
    console.log = realLog;
  }
}

test('a Claude plan seeds the LAUNCH env\'s config, and logs one seen= token', async () => {
  await withTempDataDir(async () => {
    const root = launchRoot();
    const cwd = makeDir(root, 'project');
    const configDir = makeDir(root, 'claude-config');

    const { result, lines } = await captureTrustLines(() => prepareLaunchPlan(
      specFor(root, { cwd, env: { HOME: root, PATH: root, CLAUDE_CONFIG_DIR: configDir } }),
      { postMessage: () => {} },
    ));

    const report = result.maintenance.claudeTrustReport;
    assert.equal(report.globalFlags.ok, true, JSON.stringify(report.globalFlags));
    assert.equal(report.globalFlags.changed, true);
    assert.equal(report.globalFlags.path, path.join(configDir, '.claude.json'));
    assert.equal(JSON.parse(fs.readFileSync(path.join(configDir, '.claude.json'), 'utf8'))[OUTSIDE_READ_SEEN_KEY], true);
    assert.equal(fs.existsSync(path.join(root, '.claude.json')), false, '$HOME is not the target');

    assert.equal(lines.length, 1, JSON.stringify(lines));
    assert.match(lines[0], / seen=written( |$)/);
    assert.equal(lines[0].includes('/'), false, 'still no path of any kind on the line');
    assert.equal(lines[0].includes('session'), false, 'still no session field on the line');
  });
});

test('a launch env with CTM_SEED_OUTSIDE_READ_SEEN=0 seeds nothing and says so', async () => {
  await withTempDataDir(async () => {
    const root = launchRoot();
    const cwd = makeDir(root, 'project');
    const configDir = makeDir(root, 'claude-config');

    const { result, lines } = await captureTrustLines(() => prepareLaunchPlan(
      specFor(root, { cwd, env: { HOME: root, PATH: root, CLAUDE_CONFIG_DIR: configDir, CTM_SEED_OUTSIDE_READ_SEEN: '0' } }),
      { postMessage: () => {} },
    ));

    assert.equal(result.maintenance.claudeTrustReport.globalFlags.skipped, 'flag_off');
    assert.equal(result.maintenance.claudeTrustReport.globalFlags.changed, false);
    assert.equal(fs.existsSync(path.join(configDir, '.claude.json')), true, 'the folder trust still wrote its rows');
    assert.equal(JSON.parse(fs.readFileSync(path.join(configDir, '.claude.json'), 'utf8'))[OUTSIDE_READ_SEEN_KEY], undefined);
    assert.equal(lines.length, 1);
    assert.match(lines[0], / seen=flag_off( |$)/);
  });
});

test('a throwing seed is REPORTED on the plan and never fails the launch', async () => {
  await withTempDataDir(async () => {
    const root = launchRoot();
    const cwd = makeDir(root, 'project');
    const configDir = makeDir(root, 'claude-config');
    const original = claudeFolderTrust.ensureClaudeGlobalFlags;
    try {
      claudeFolderTrust.ensureClaudeGlobalFlags = () => { throw new Error(`seed exploded at ${root}`); };
      const { result, lines } = await captureTrustLines(() => prepareLaunchPlan(
        specFor(root, { cwd, env: { HOME: root, PATH: root, CLAUDE_CONFIG_DIR: configDir } }),
        { postMessage: () => {} },
      ));

      assert.equal(result.agentType, 'claude', 'fail-open: the plan still resolves');
      const seed = result.maintenance.claudeTrustReport.globalFlags;
      assert.equal(seed.ok, false);
      assert.equal(seed.changed, false);
      assert.equal(seed.error, `seed exploded at ${root}`, 'the failure is reported, never swallowed');
      assert.equal(result.maintenance.claudeTrustReport.error, undefined, 'the folder-trust report is untouched');
      assert.equal(lines.length, 1);
      assert.match(lines[0], / seen=error:thrown( |$)/);
      assert.equal(lines[0].includes(root), false, 'the message, and the path in it, never reach the line');
      // The folder trust ran first and did land its rows.
      assert.equal(JSON.parse(fs.readFileSync(path.join(configDir, '.claude.json'), 'utf8')).projects[cwd].hasTrustDialogAccepted, true);
    } finally {
      claudeFolderTrust.ensureClaudeGlobalFlags = original;
    }
  });
});

test('a failed folder-trust write skips the seed (a failed step writes nothing)', async () => {
  await withTempDataDir(async () => {
    const root = launchRoot();
    const cwd = makeDir(root, 'project');
    const configDir = makeDir(root, 'claude-config');
    const original = claudeFolderTrust.ensureClaudeFoldersTrust;
    try {
      claudeFolderTrust.ensureClaudeFoldersTrust = () => { throw new Error(`trust write exploded at ${root}`); };
      const { result, lines } = await captureTrustLines(() => prepareLaunchPlan(
        specFor(root, { cwd, env: { HOME: root, PATH: root, CLAUDE_CONFIG_DIR: configDir } }),
        { postMessage: () => {} },
      ));

      assert.equal(result.agentType, 'claude');
      assert.equal(result.maintenance.claudeTrustReport.globalFlags, null, 'the seed did not run');
      assert.equal(fs.existsSync(path.join(configDir, '.claude.json')), false, 'and nothing was written for it');
      assert.equal(lines.length, 1);
      assert.match(lines[0], / seen=skipped( |$)/);
    } finally {
      claudeFolderTrust.ensureClaudeFoldersTrust = original;
    }
  });
});
