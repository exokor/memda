'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const script = path.join(__dirname, '..', 'bin', 'mainloop-sync-io-lint.js');

function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-mainloop-sync-io-lint-'));
  fs.mkdirSync(path.join(root, 'lib'), { recursive: true });
  writeLedger(root, []);
  return root;
}

function writeLedger(root, entries) {
  fs.writeFileSync(
    path.join(root, 'lib', 'mainloop-sync-io-exemptions.json'),
    JSON.stringify({ version: 1, entries }, null, 2),
  );
}

function run(root, args = []) {
  return spawnSync(process.execPath, [script, ...args], {
    cwd: path.join(__dirname, '..'),
    env: { ...process.env, CTM_MAINLOOP_SYNC_IO_LINT_ROOT: root },
    encoding: 'utf8',
  });
}

test('fails on an injected setInterval + readdirSync fixture with no ledger entry', () => {
  const root = fixture();
  fs.writeFileSync(path.join(root, 'server.js'), [
    "'use strict';",
    "const fs = require('node:fs');",
    'setInterval(() => {',
    "  const names = fs.readdirSync('/tmp');",
    '  console.log(names);',
    '}, 5000);',
  ].join('\n'));
  const result = run(root);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /new unledgered sync-IO call inside setInterval\(/);
});

test('passes when the timer callback has no sync-IO call', () => {
  const root = fixture();
  fs.writeFileSync(path.join(root, 'server.js'), [
    "'use strict';",
    "setInterval(() => { console.log('tick'); }, 5000);",
  ].join('\n'));
  const result = run(root);
  assert.equal(result.status, 0);
  assert.match(result.stdout, /ok \(0 exemptions, 0 active sites\)/);
});

test('passes when the site is ledgered, and detects namedInterval too', () => {
  const root = fixture();
  fs.writeFileSync(path.join(root, 'server.js'), [
    "'use strict';",
    "const fs = require('node:fs');",
    "_perfTracker.namedInterval('timer:x', () => {",
    "  const names = fs.readdirSync('/tmp');",
    '}, 5000);',
  ].join('\n'));
  const scan = run(root, ['--write-ledger']);
  assert.equal(scan.status, 0);
  const ledgerPath = path.join(root, 'lib', 'mainloop-sync-io-exemptions.json');
  const ledger = JSON.parse(fs.readFileSync(ledgerPath, 'utf8'));
  assert.equal(ledger.entries.length, 1);
  const result = run(root);
  assert.equal(result.status, 0, result.stderr);
});

test('a real tree with the seeded ledger is green (regression guard)', () => {
  const result = spawnSync(process.execPath, [script], {
    cwd: path.join(__dirname, '..'),
    encoding: 'utf8',
  });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  // If the fs-watcher timer regressed to a sync call, the module's own scan would find it
  // (the seeded ledger has 0 entries, so any finding there is a new-unledgered failure above).
  // eslint-disable-next-line global-require
  const { scan } = require(script);
  const fsWatcherSites = scan().filter((site) => site.rel === 'lib/fs-watcher.js');
  assert.deepEqual(fsWatcherSites, [], 'fs-watcher.js timer callback must stay sync-IO free');
});

test('ledger-shrink-only: a fake entry matching nothing is reported removable, not failing', () => {
  const root = fixture();
  fs.writeFileSync(path.join(root, 'server.js'), "'use strict';\n");
  writeLedger(root, [{ key: 'server.js\tfs.readdirSync(\tconst x = fs.readdirSync(\'/tmp\');', justification: 'stale' }]);
  const result = run(root);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stderr, /removable/);
});

test('a finding without a ledger entry fails even alongside other ledgered entries', () => {
  const root = fixture();
  fs.writeFileSync(path.join(root, 'server.js'), [
    "'use strict';",
    "const fs = require('node:fs');",
    'setInterval(() => {',
    "  const a = fs.readdirSync('/tmp');",
    "  const b = fs.statSync('/tmp');",
    '}, 5000);',
  ].join('\n'));
  const scanned = JSON.parse(fs.readFileSync(path.join(root, 'lib', 'mainloop-sync-io-exemptions.json'), 'utf8'));
  // Ledger only the readdirSync site, leave statSync unledgered.
  writeLedger(root, [{
    key: "server.js\tfs.readdirSync(\tconst a = fs.readdirSync('/tmp');",
    justification: 'test',
  }]);
  const result = run(root);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /statSync/);
  void scanned;
});
