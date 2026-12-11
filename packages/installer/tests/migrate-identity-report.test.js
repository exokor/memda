// @test-inputs: ../lib/migrate/identity-report.js ../lib/migrate/index.js ../lib/migrate/integrations.js ../lib/brand.js
'use strict';

// Identity outside the
// home is PLANNED, not discovered. The plan's `result.identity` lists every client binding, every
// left-in-place dir and every systemd unit / LaunchAgent plist that names the legacy home, each with
// its action; anything else that names it is `unadopted`, and a real `--apply` refuses while that list
// is non-empty (`--dry-run` prints it and writes nothing).
//
// Everything here is SYNTHETIC and lives under fs.mkdtempSync(os.tmpdir()): the fixture HOME is the
// `homedir` the run is given, so no real client config (~/.claude/**, ~/.codex/**), no real unit dir
// (~/.config/systemd/user, ~/Library/LaunchAgents) and no real state dir is listed, read or written
// -- the unit scan only runs at all when `--from` is inside that `homedir`. Branches are built from
// brand.js LEGACY and driven with an injected export pair, so no brand literal appears here.

// Point MEMDA_LEGACY_BRAND_FILE at the made-up test brand BEFORE any product module loads (the legacy
// brand is private data read at run time; a test must never spell the product's former one).
require('./helpers/legacy-brand-fixture');

const { test } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const { LEGACY: B, renameSpelling } = require('../lib/brand');
const { runMigrate, formatMigrate } = require('../lib/migrate');
const integrations = require('../lib/migrate/integrations');
const { stoppedCheckout } = require('./helpers');
const { planIdentity, formatIdentity, CUT_OVER_ACTION } = require('../lib/migrate/identity-report');
const { devToolingDirs } = require('../lib/migrate/left-in-place');

// brand.js CURRENT as the oss export rewrites it, positionally aligned with LEGACY.spellings.
const EXPORT_SPELLINGS = Object.freeze([
  'Memda', 'Memda', 'Memda', 'Memda', 'Memda',
  'MEMDA', 'MEMDA', 'MEMDA',
  'memda', 'memda', 'memda', 'memda',
]);
const cur = (value) => renameSpelling(value, B.spellings, EXPORT_SPELLINGS);
const CUR = Object.freeze({
  homeDirName: cur(B.homeDirName),
  spellings: EXPORT_SPELLINGS,
  brainDbFile: cur(B.brainDbFile),
  brainIdentityFile: cur(B.brainIdentityFile),
  identityPrefix: cur(B.identityPrefix),
  routingMarkers: Object.freeze(B.routingMarkers.map(cur)),
  serviceLabel: cur(B.serviceLabel),
  hotkeyLabel: cur(B.hotkeyLabel),
  hotkeyBundleId: cur(B.hotkeyBundleId),
  relayClientLabel: cur(B.relayClientLabel),
  binDirName: cur(B.binDirName),
  mcpServerName: cur(B.mcpServerName),
});
const BRAND = Object.freeze({ legacy: B, current: CUR });

const jsonText = (doc) => `${JSON.stringify(doc, null, 2)}\n`;
const write = (file, text, mode = null) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text, mode === null ? undefined : { mode });
};
const read = (file) => fs.readFileSync(file, 'utf8');
const sha = (file) => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');

const mkTmp = (t) => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'migrate-identity-')));
  // SAFETY (assertion-level): the fixture root is under os.tmpdir() before the first write.
  assert.ok(dir.startsWith(fs.realpathSync(os.tmpdir())), `fixture root escaped os.tmpdir(): ${dir}`);
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
};

// Hermetic TMPDIR. The migrator's stale-staging sweep PROBES THE SYSTEM TEMP DIR with the real fs
// (packages/installer/lib/migrate/run-staging.js `staleCandidates()`: "The system temp dir is PROBED with the
// real fs, not the caller's seam"), then reads everything INSIDE a candidate through the caller's fs
// seam. A `.migrate-stage-*` root another run left behind in the slot's SHARED TMPDIR -- a dry run's
// `mkdtemp` root that a killed run never removed -- is therefore read through the recording fs and
// lands OUTSIDE `--home`, which is the load flake (`reads.every((entry) => entry.startsWith(
// f.machineHome))`). Each fixture gets its own TMPDIR inside the fixture home, so the only candidates
// the sweep can ever find are this run's own: set here, restored in `t.after`, never at module top
// level. It also stops this file leaking stage roots into the shared dir for anyone else.
function privateTmpdir(t, machineHome) {
  const dir = path.join(machineHome, 'tmp');
  fs.mkdirSync(dir, { recursive: true });
  const saved = process.env.TMPDIR;
  process.env.TMPDIR = dir;
  t.after(() => {
    if (saved === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = saved;
  });
  return dir;
}

const SETTINGS_REL = '.claude/settings.json';
const KNOWN_REL = path.join('.claude', 'plugins', 'known_marketplaces.json');
const CODEX_REL = path.join('.codex', 'config.toml');
const UNIT_DIR_REL = path.join('.config', 'systemd', 'user');
const PLIST_DIR_REL = path.join('Library', 'LaunchAgents');
const UNIT_NAME = 'ctm-tunnel.service';
const UNRELATED_UNIT = 'unrelated.timer';
const PLIST_NAME = 'com.example.agent.plist';
const UNKNOWN_KEY = 'statusLine';

/**
 * A synthetic machine HOME:
 *   <base>/alice                      the machine HOME (`homedir`, and the run's `--home`)
 *   <base>/alice/<legacy home dir>    the legacy install (`--from`)
 *   <base>/alice/<legacy home>/data   its (empty) data dir
 * plus the three client configs, two units, one plist and a left-in-place state dir.
 */
function fixture(t, { unknownKey = true, legacyHomeRef = true, tomlUnknown = false } = {}) {
  const machineHome = mkTmp(t);
  privateTmpdir(t, machineHome);
  const sourceRoot = path.join(machineHome, B.homeDirName);
  const legacy = (rel) => path.join(sourceRoot, rel);
  fs.mkdirSync(path.join(sourceRoot, 'data'), { recursive: true });
  // A real legacy install always has its service logs dir (the `logs` skip class, layout.js): the run's
  // own brand sentinel is written under it, and the plan that already covers the directory absorbs it.
  fs.mkdirSync(path.join(sourceRoot, 'logs'), { recursive: true });
  // The legacy env states the default-changed settings, so a real `--apply` is a reading rather
  // than an assumed default (which the pinned-defaults verify rule refuses before it writes anything).
  write(path.join(sourceRoot, 'data', '.env'), 'CTM_TELEMETRY=0\nCTM_FEEDBACK_URL=https://feedback.example.invalid/submit\n');

  write(path.join(machineHome, '.claude.json'), jsonText({
    mcpServers: { [B.mcpServerName]: { command: '/opt/node/bin/node', args: [legacy('source/bin/mcp-stdio.js')] } },
  }));
  const [begin, end] = B.routingMarkers;
  for (const rel of ['.claude/CLAUDE.md', '.codex/AGENTS.md']) {
    write(path.join(machineHome, rel), [
      '# Notes',
      '',
      begin,
      `Route memory questions to the \`${B.mcpServerName}\` MCP server under ~/${B.homeDirName}.`,
      end,
      '',
    ].join('\n'));
  }
  write(path.join(machineHome, SETTINGS_REL), jsonText({
    extraKnownMarketplaces: {
      [integrations.MARKETPLACE_NAME]: {
        source: { source: 'directory', path: legacy(path.join('data', 'ctm-plugin', 'claude-marketplace')) },
      },
    },
    ...(unknownKey ? { [UNKNOWN_KEY]: { type: 'command', command: `node ~/${B.homeDirName}/bin/statusline.js` } } : {}),
    hooks: {
      Stop: [{ hooks: [{ type: 'command', command: `node ${legacy(path.join(B.binDirName, 'claude-hook.js'))} 3456 stop` }] }],
    },
  }));
  write(path.join(machineHome, KNOWN_REL), jsonText({
    [integrations.MARKETPLACE_NAME]: {
      source: { source: 'directory', path: legacy(path.join('data', 'ctm-plugin', 'claude-marketplace')) },
      installLocation: legacy(path.join('data', 'ctm-plugin', 'claude-marketplace')),
      lastUpdated: '2026-01-01T00:00:00.000Z',
    },
  }));
  write(path.join(machineHome, CODEX_REL), [
    `notify = [${JSON.stringify(legacy(path.join(B.binDirName, 'ctm-hook-3456')))}]`,
    '',
    `[mcp_servers."${B.mcpServerName}"]`,
    'command = "/opt/node/bin/node"',
    `args = [${JSON.stringify(legacy('source/bin/mcp-stdio.js'))}]`,
    '',
    `[marketplaces.${integrations.MARKETPLACE_NAME}]`,
    'source_type = "local"',
    `source = ${JSON.stringify(legacy(path.join('data', 'ctm-plugin', 'marketplace')))}`,
    '',
    ...(tomlUnknown ? ['[other.tool]', `path = ${JSON.stringify(legacy('other/thing'))}`, ''] : []),
  ].join('\n'));

  // Two units (one names the legacy home) and one plist (it does too).
  write(path.join(machineHome, UNIT_DIR_REL, UNIT_NAME), [
    '# a comment line in the unit file',
    '[Service]',
    `ExecStart=/usr/bin/env ${legacyHomeRef ? `~/${B.homeDirName}/ctm-devtunnel/tunnel` : '/opt/elsewhere/tunnel'}`,
    '',
  ].join('\n'));
  write(path.join(machineHome, UNIT_DIR_REL, UNRELATED_UNIT), [
    '[Timer]',
    'OnCalendar=daily',
    '',
  ].join('\n'));
  write(path.join(machineHome, PLIST_DIR_REL, PLIST_NAME), [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<plist version="1.0"><dict>',
    '  <key>ProgramArguments</key>',
    `  <array><string>${legacy('bin/relay-client.js')}</string></array>`,
    '</dict></plist>',
    '',
  ].join('\n'));

  // The state dir, so the report has a `left_in_place` row too.
  const [state] = devToolingDirs({ home: machineHome });
  write(path.join(state.dir, 'gate-runs', 'run-1.json'), '{"status":"pass"}\n');

  return { machineHome, sourceRoot, stateDisplay: state.display };
}

// Every path the run reads or lists, so "nothing outside the fixture" is evidence, not a promise.
function recordingFs(reads) {
  const watched = new Set(['readFileSync', 'readdirSync', 'statSync', 'lstatSync', 'existsSync', 'realpathSync', 'openSync']);
  return new Proxy(fs, {
    get(target, prop) {
      const value = target[prop];
      if (typeof value !== 'function') return value;
      if (!watched.has(prop)) return value.bind(target);
      return (...args) => {
        reads.push(String(args[0]));
        return value.apply(target, args);
      };
    },
  });
}

// The system seams a real apply needs, all fakes: nothing here starts a service or runs a command.
// `systemctl --user is-active` reads "not active" (the quiesce probe's supervisor reading), and every
// other command exits 0 with no output.
function fakeExec() {
  const calls = [];
  const exec = (file, args = []) => {
    calls.push([file, ...args]);
    if (file === 'systemctl' && args.includes('is-active')) return { status: 0, stdout: 'inactive\n', stderr: '' };
    if (file === 'launchctl' && args[0] === 'print') return { status: 1, stdout: '', stderr: '' };
    return { status: 0, stdout: '', stderr: '' };
  };
  exec.calls = calls;
  return exec;
}

const runOpts = (f, extra = {}) => ({
  from: f.sourceRoot,
  home: f.machineHome,
  homedir: f.machineHome,
  brand: BRAND,
  log: () => {},
  ...extra,
});

const byAction = (identity, action) => identity.planned.filter((entry) => entry.action === action);

// ── the report itself ───────────────────────────────────────────────────────────────────────────

test('the plan lists every binding, the left-in-place dir and each unit/plist naming the legacy home', async (t) => {
  const f = fixture(t);
  const result = await runMigrate(runOpts(f, { dryRun: true }));

  assert.equal(result.exitCode, 0, result.refusals.join('; '));
  assert.ok(result.identity, 'the plan carries an identity report');
  const identity = result.identity;

  // Every entry is `{ item, path, action }` and nothing else: names and paths only.
  for (const entry of [...identity.planned, ...identity.unadopted]) {
    assert.deepEqual(Object.keys(entry).sort(), ['action', 'item', 'path'], JSON.stringify(entry));
    assert.equal(typeof entry.item, 'string');
    assert.equal(typeof entry.path, 'string');
  }

  const plannedIds = identity.planned.map((entry) => entry.item);
  for (const id of ['marketplace-claude-settings', 'marketplace-claude-known', 'marketplace-codex', 'claude-hooks', 'codex-notify', 'mcp-claude-code-user', 'mcp-codex', 'instructions-claude', 'instructions-codex']) {
    assert.ok(plannedIds.includes(id), `planned lists ${id}: ${JSON.stringify(plannedIds)}`);
  }
  // The units and the plist that name the legacy home...
  const cutOver = byAction(identity, CUT_OVER_ACTION).map((entry) => entry.item).sort();
  assert.deepEqual(cutOver, [PLIST_NAME, UNIT_NAME].sort());
  // ... and the one that does not is not reported at all.
  assert.equal(plannedIds.includes(UNRELATED_UNIT), false);

  // The left-in-place dir, tagged with its own action.
  const leftInPlace = byAction(identity, 'left_in_place');
  assert.deepEqual(leftInPlace.map((entry) => entry.path), [f.stateDisplay]);

  // The unknown client-config key is the one unadopted entry, named by its JSON pointer and its file.
  assert.equal(identity.unadopted.length, 1, JSON.stringify(identity.unadopted));
  assert.equal(identity.unadopted[0].item, `/${UNKNOWN_KEY}/command`);
  assert.equal(identity.unadopted[0].path, path.join(f.machineHome, SETTINGS_REL));
  assert.equal(identity.unadopted[0].action, 'unadopted');
});

test('the human summary prints the counts plus one line per unadopted item, and no file content', async (t) => {
  const f = fixture(t);
  const result = await runMigrate(runOpts(f, { dryRun: true }));
  const summary = formatMigrate(result);

  assert.match(summary, /identity: \d+ planned, 1 unadopted/);
  assert.match(summary, new RegExp(`! unadopted: /${UNKNOWN_KEY}/command \\(.*settings\\.json\\) names the legacy home`));
  assert.equal(summary.includes('statusline.js'), false, 'the summary names the KEY, never the value');
  assert.deepEqual(formatIdentity({}), []);
});

test('a run whose --from is not inside the run home scans no unit at all', async (t) => {
  // `elsewhere` is created BEFORE `fixture()` switches TMPDIR, so the run home stays a sibling of the
  // fixture home rather than a directory under it.
  const elsewhere = mkTmp(t);
  const f = fixture(t, { unknownKey: false });
  const reads = [];
  const result = await runMigrate(runOpts(f, { dryRun: true, homedir: elsewhere, fs: recordingFs(reads) }));

  assert.equal(result.exitCode, 0, result.refusals.join('; '));
  assert.deepEqual(byAction(result.identity, CUT_OVER_ACTION), [], 'no machine unit is read for a foreign home');
  assert.deepEqual(result.identity.unadopted, [], 'and no client binding is left unadopted');
  for (const file of [path.join(f.machineHome, UNIT_DIR_REL, UNIT_NAME), path.join(f.machineHome, PLIST_DIR_REL, PLIST_NAME)]) {
    assert.equal(reads.includes(file), false, `${file} was read`);
  }

});

test('the report never writes: the units, the plist and the client configs are byte-identical after a full apply', async (t) => {
  const f = fixture(t, { unknownKey: false });
  const watched = [
    path.join(f.machineHome, UNIT_DIR_REL, UNIT_NAME),
    path.join(f.machineHome, UNIT_DIR_REL, UNRELATED_UNIT),
    path.join(f.machineHome, PLIST_DIR_REL, PLIST_NAME),
  ];
  const before = watched.map((file) => [file, sha(file)]);
  const reads = [];
  const result = await runMigrate(runOpts(f, {
    verb: 'apply',
    fs: recordingFs(reads),
    service: { startService: async () => ({ running: true, started: false }) },
    exec: fakeExec(),
    ...stoppedCheckout(f.machineHome),
  }));

  assert.equal(result.exitCode, 0, result.refusals.join('; '));
  for (const [file, digest] of before) assert.equal(sha(file), digest, `${file} was written`);
  assert.ok(reads.length > 0, 'the recording fs saw the run');
  assert.equal(reads.every((entry) => entry.startsWith(f.machineHome)), true, reads.filter((entry) => !entry.startsWith(f.machineHome)).join(', '));

  // The cut-over rows are reported by the run that acts, and they name the files it must NOT write.
  assert.deepEqual(byAction(result.identity, CUT_OVER_ACTION).map((entry) => entry.path).sort(), [
    path.join(f.machineHome, UNIT_DIR_REL, UNIT_NAME),
    path.join(f.machineHome, PLIST_DIR_REL, PLIST_NAME),
  ].sort());
  // The bindings it DOES adopt carry the mapped marketplace paths, and the apply re-pointed them.
  assert.deepEqual(result.identity.unadopted, []);
  const settings = JSON.parse(read(path.join(f.machineHome, SETTINGS_REL)));
  assert.equal(
    settings.extraKnownMarketplaces[integrations.MARKETPLACE_NAME].source.path,
    path.join(f.machineHome, CUR.homeDirName, 'data', 'ctm-plugin', 'claude-marketplace'),
  );
});

// ── the refusal ─────────────────────────────────────────────────────────────────────────────────

test('a real --apply refuses while an item is unadopted, and names it; nothing is written', async (t) => {
  const f = fixture(t);
  const before = fs.readdirSync(f.machineHome).sort();
  const result = await runMigrate(runOpts(f, {
    verb: 'apply',
    service: { startService: async () => ({ running: true }) },
    exec: fakeExec(),
  }));

  assert.equal(result.exitCode, 1, result.refusals.join('; '));
  assert.equal(result.ok, false);
  assert.match(result.refusals.join('\n'), /identity unadopted: \/statusLine\/command \(.*settings\.json\) names the legacy home and has no planned action/);
  // The message names the flag as the way to proceed.
  assert.match(result.refusals.join('\n'), /pass --leave-unadopted-identity to leave it in place and go on/);
  assert.equal(result.identity.unadopted.length, 1);
  assert.equal(fs.existsSync(path.join(f.machineHome, CUR.homeDirName, 'migrate')), false, 'the refusal is at the plan stage: no journal, no lock');
  assert.deepEqual(fs.readdirSync(f.machineHome).sort(), before, 'nothing was created under the run home');
  assert.match(formatMigrate(result), /refused \(exit 1\)/);
});

test('--dry-run and a sandboxed apply print the unadopted list without refusing', async (t) => {
  const f = fixture(t);
  const dry = await runMigrate(runOpts(f, { dryRun: true }));
  assert.equal(dry.exitCode, 0, dry.refusals.join('; '));
  assert.equal(dry.identity.unadopted.length, 1);

  const sandbox = await runMigrate(runOpts(f, { verb: 'apply', sandbox: true }));
  assert.notEqual(sandbox.exitCode, 1, `a sandboxed apply must not refuse on the identity list: ${sandbox.refusals.join('; ')}`);
  assert.equal(sandbox.identity.unadopted.length, 1);
});

// `--leave-unadopted-identity` accepts the identity report's non-empty unadopted list instead of
// refusing a real `--apply`. The codex config here holds ONLY the unadopted table, so nothing in it is
// adopted and the file must come through the apply byte for byte.
function unadoptedOnlyHome(t) {
  const f = fixture(t, { unknownKey: false });
  write(path.join(f.machineHome, CODEX_REL), [
    '[other.tool]',
    `path = ${JSON.stringify(path.join(f.sourceRoot, 'other', 'thing'))}`,
    '',
  ].join('\n'));
  return f;
}

test('--leave-unadopted-identity turns the refusal into a recorded leave-in-place, file untouched', async (t) => {
  const f = unadoptedOnlyHome(t);
  const configFile = path.join(f.machineHome, CODEX_REL);
  const before = sha(configFile);

  // Without the flag: refused as today, and the message names the flag as the way to proceed.
  const refused = await runMigrate(runOpts(f, {
    verb: 'apply',
    service: { startService: async () => ({ running: true }) },
    exec: fakeExec(),
  }));
  assert.equal(refused.exitCode, 1, refused.refusals.join('; '));
  assert.match(refused.refusals.join('\n'), /identity unadopted: \[other\.tool\] \(.*config\.toml\) names the legacy home and has no planned action; pass --leave-unadopted-identity to leave it in place and go on/);
  assert.equal(sha(configFile), before, 'the refused run wrote nothing');

  // With the flag: the apply goes on, the codex config is byte-identical, and the entry is recorded as
  // left in place by the flag -- never as planned, never hidden.
  const applied = await runMigrate(runOpts(f, {
    verb: 'apply',
    leaveUnadoptedIdentity: true,
    service: { startService: async () => ({ running: true, started: false }) },
    exec: fakeExec(),
    ...stoppedCheckout(f.machineHome),
  }));
  assert.equal(applied.exitCode, 0, applied.refusals.join('; '));
  assert.equal(sha(configFile), before, 'the codex config is byte-identical after the apply');
  assert.deepEqual(applied.identity.unadopted, [], 'nothing is left unadopted');
  assert.deepEqual(applied.identity.leftInPlaceByFlag, [
    { item: '[other.tool]', path: configFile, action: 'left_in_place_by_flag' },
  ]);
  // `planned` is unchanged: the flag neither promotes nor drops an entry.
  assert.ok(applied.identity.planned.some((entry) => entry.item === 'claude-hooks'), JSON.stringify(applied.identity.planned));
  // The human summary names the count the flag left in place.
  assert.match(formatMigrate(applied), /identity: 1 left in place by --leave-unadopted-identity/);

  // The receipt (receipt.js) lists the entry as left in place by the flag, and it is NOT counted against
  // `go` as unadopted.
  const { buildRehearsalReceipt } = require('../lib/migrate/receipt');
  const receipt = buildRehearsalReceipt({
    at: '2026-01-01T00:00:00.000Z', brand: BRAND, sourceRoot: f.sourceRoot, homedir: f.machineHome,
    layout: { brainPath: null, source: 'default', carried: [] }, apply: applied, verify: { ok: true, mismatches: 0, dbs: 0 },
    targetRoot: path.join(f.machineHome, CUR.homeDirName), result: { refusals: [], rehearse: { sourceUnchanged: true } },
  });
  assert.deepEqual(receipt.identityLeftInPlace.map((entry) => entry.item), ['[other.tool]']);
  assert.equal(receipt.counts.identityUnadopted, 0, 'an entry left by the flag is not an unadopted count');
  assert.match(receipt.identityLeftInPlace[0].path, /config\.toml$/);
});

// ── the module's own contract ───────────────────────────────────────────────────────────────────

test('planIdentity is read-only, walks nothing without a home, and never names a value', (t) => {
  const f = fixture(t);
  assert.deepEqual(planIdentity({}), { planned: [], unadopted: [] });
  assert.deepEqual(planIdentity({ home: null }), { planned: [], unadopted: [] });

  const reads = [];
  const calls = [];
  const spy = {
    readFileSync: (...args) => { reads.push(String(args[0])); return fs.readFileSync(...args); },
    readdirSync: (...args) => { calls.push(String(args[0])); return fs.readdirSync(...args); },
    statSync: fs.statSync, lstatSync: fs.lstatSync, existsSync: fs.existsSync, realpathSync: fs.realpathSync,
  };
  const identity = planIdentity({
    home: f.machineHome, legacy: B, fsImpl: spy, homedir: f.machineHome, sourceRoot: f.sourceRoot,
    plan: { items: [{ id: 'mcp-codex', kind: 'mcp-toml', state: 'present', file: CODEX_REL }] },
    leftInPlace: [{ path: '~/.local/state/ctm-fixture' }],
  });
  assert.deepEqual(identity.planned[0], { item: 'mcp-codex', path: CODEX_REL, action: 'planned' });
  assert.deepEqual(identity.planned.find((entry) => entry.action === 'left_in_place'), { item: '~/.local/state/ctm-fixture', path: '~/.local/state/ctm-fixture', action: 'left_in_place' });
  assert.ok(reads.length >= 1 && calls.length >= 1, 'the scan read the configs and listed the unit dirs');
  for (const entry of [...identity.planned, ...identity.unadopted]) {
    assert.equal(typeof entry.item, 'string');
    assert.equal(/pass|status\b/.test(entry.item), false, `a value leaked into item: ${entry.item}`);
  }
});

test('the two file lists agree: the identity scan covers exactly the marketplace bindings', () => {
  const { SCANNED_CONFIGS } = require('../lib/migrate/identity-report');
  assert.deepEqual(
    [...SCANNED_CONFIGS].sort(),
    integrations.MARKETPLACE_BINDINGS.map((binding) => binding.file).sort(),
  );
});

test('a unit the run cannot read is unadopted, never silently skipped', (t) => {
  const f = fixture(t, { unknownKey: false });
  const unreadable = path.join(f.machineHome, UNIT_DIR_REL, 'locked.service');
  write(unreadable, '[Service]\nExecStart=/bin/true\n');

  const identity = planIdentity({
    home: f.machineHome, legacy: B, fsImpl: readingAsRoot(fs), homedir: f.machineHome, sourceRoot: f.sourceRoot,
  });
  assert.deepEqual(
    identity.unadopted.map((entry) => entry.item),
    ['locked.service'],
    'a unit the run may not read is reported',
  );
});

// A root process reads a 0000 file anyway, so the unreadable case is modelled by refusing the read.
function readingAsRoot(fsImpl) {
  return {
    readdirSync: (...args) => fsImpl.readdirSync(...args),
    readFileSync: (file, ...rest) => {
      if (String(file).endsWith('locked.service')) {
        const error = new Error('EACCES: permission denied');
        error.code = 'EACCES';
        throw error;
      }
      return fsImpl.readFileSync(file, ...rest);
    },
  };
}

test('the legacy-home match respects a path boundary: `~/.memda-extra` is not `~/.memda`', async (t) => {
  const f = fixture(t, { unknownKey: false });
  const settings = path.join(f.machineHome, SETTINGS_REL);
  write(settings, jsonText({
    ...JSON.parse(read(settings)),
    otherTool: { command: `node ${path.join(f.machineHome, `${B.homeDirName}-extra`, 'statusline.js')}` },
  }));

  const result = await runMigrate(runOpts(f, { dryRun: true }));
  assert.equal(result.exitCode, 0, result.refusals.join('; '));
  assert.deepEqual(result.identity.unadopted, [], 'a neighbouring directory is not the legacy home');
});

test('a legacy-home reference under a table the migrator does not own is unadopted', async (t) => {
  // `[other.tool]` is not a binding the migrator knows, and its value names the legacy home.
  const f = fixture(t, { unknownKey: false, tomlUnknown: true });
  const result = await runMigrate(runOpts(f, { dryRun: true }));
  assert.equal(result.exitCode, 0, result.refusals.join('; '));
  assert.deepEqual(result.identity.unadopted.map((entry) => entry.item), ['[other.tool]']);
  assert.equal(result.identity.unadopted[0].path, path.join(f.machineHome, CODEX_REL));
  // The TOML the migrator DOES own stays adopted, and the run is otherwise unaffected.
  assert.equal(result.census.unclassified, 0);
  assert.equal(result.files.unclassified, 0);
});
