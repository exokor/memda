'use strict';

// The `cli-only-require` rule. lib/landing/{git,config,sync}.js run synchronous git and
// are CLI-only; the lint refuses a new scanned main-thread requirer unless the ledger
// carries a reviewed `cliOnlyModules.requirers` row for that file+module.
//
// The rule is exercised through the lint module's exported API against a fixture root.
// `node bin/main-thread-lint.js` reads the same fixture through its
// CTM_MAIN_THREAD_LINT_ROOT hook (that command form); the API takes the root as
// an argument so this test does not spawn a child process -- a process launch inside a
// tests/ file classifies it as integration in tools/tier-placement-lint.js, which is
// part of `npm run lint`.

const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const lint = require('../bin/main-thread-lint.js');

const CONFIG_MODULE = 'lib/landing/config.js';
const roots = [];

after(() => {
  for (const root of roots) fs.rmSync(root, { recursive: true, force: true });
});

function writeFile(root, relative, source) {
  const file = path.join(root, relative);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, source);
  return file;
}

// cliOnlyModules === null -> the ledger has no `cliOnlyModules` key at all (a
// pre-rule ledger, e.g. every fixture root written before this rule existed).
function fixture(cliOnlyModules) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-main-lint-cli-only-'));
  roots.push(root);
  fs.mkdirSync(path.join(root, 'docs'), { recursive: true });
  fs.writeFileSync(path.join(root, 'docs', 'main-thread-sync-baseline.json'), JSON.stringify({ version: 1, entries: [] }));
  writeFile(root, 'lib/landing/config.js', "'use strict';\nmodule.exports = { loadLandingConfig() { return {}; } };\n");
  const ledger = { version: 1, entries: [] };
  if (cliOnlyModules) ledger.cliOnlyModules = cliOnlyModules;
  writeFile(root, 'lib/main-thread-lint-exemptions.json', JSON.stringify(ledger, null, 2));
  return root;
}

// The failure lines lint() prints to stderr, without the process exit.
function cliOnlyFailures(root) {
  const config = lint.readCliOnlyModules(root);
  return config ? lint.lintCliOnlyRequires(root, config) : [];
}

const REQUIRING_SOURCE = [
  "'use strict';",
  "const { loadLandingConfig } = require('./landing/config');",
  'module.exports = { loadLandingConfig };',
].join('\n');

function configOnlyRequirers(...requirers) {
  return { modules: [CONFIG_MODULE], requirers };
}

test('cli-only-require fails a scanned lib file requiring a CLI-only module with no reviewed row', () => {
  const root = fixture(configOnlyRequirers());
  writeFile(root, 'lib/server-side.js', REQUIRING_SOURCE);
  const failures = cliOnlyFailures(root);
  assert.notEqual(failures.length, 0);
  assert.match(
    failures.join('\n'),
    /cli-only-require: lib\/server-side\.js requires lib\/landing\/config\.js — synchronous git on the server main thread/,
  );
});

test('cli-only-require rejects a row whose cadence is periodic', () => {
  const root = fixture(configOnlyRequirers({
    file: 'lib/server-side.js', module: CONFIG_MODULE, cadence: 'periodic', justification: 'Runs on the program tick.',
  }));
  writeFile(root, 'lib/server-side.js', REQUIRING_SOURCE);
  assert.match(cliOnlyFailures(root).join('\n'), /cadence periodic is not allowed/);
});

test('cli-only-require rejects a cadence outside boot|request|memoised|pure', () => {
  const root = fixture(configOnlyRequirers({
    file: 'lib/server-side.js', module: CONFIG_MODULE, cadence: 'steady', justification: 'Unknown cadence.',
  }));
  writeFile(root, 'lib/server-side.js', REQUIRING_SOURCE);
  assert.match(cliOnlyFailures(root).join('\n'), /cadence steady is not allowed/);
});

test('cli-only-require rejects an empty justification', () => {
  const root = fixture(configOnlyRequirers({
    file: 'lib/server-side.js', module: CONFIG_MODULE, cadence: 'boot', justification: '   ',
  }));
  writeFile(root, 'lib/server-side.js', REQUIRING_SOURCE);
  assert.match(cliOnlyFailures(root).join('\n'), /missing justification/);
});

test('cli-only-require fails a row that no longer names an active require', () => {
  const root = fixture(configOnlyRequirers({
    file: 'lib/removed-requirer.js', module: CONFIG_MODULE, cadence: 'boot', justification: 'Was boot-once.',
  }));
  writeFile(root, 'lib/other.js', "'use strict';\n");
  assert.match(
    cliOnlyFailures(root).join('\n'),
    /stale cli-only-requirers row no longer names an active require: lib\/removed-requirer\.js requires lib\/landing\/config\.js/,
  );
});

test('cli-only-require accepts a reviewed boot row for a file that really requires the module', () => {
  const root = fixture(configOnlyRequirers({
    file: 'lib/server-side.js', module: CONFIG_MODULE, cadence: 'boot', justification: 'Boot-once target landing config; never per request.',
  }));
  writeFile(root, 'lib/server-side.js', REQUIRING_SOURCE);
  assert.deepEqual(cliOnlyFailures(root), []);
});

test('cli-only-require is inert when the ledger has no cliOnlyModules key', () => {
  const root = fixture(null);
  writeFile(root, 'lib/server-side.js', REQUIRING_SOURCE);
  assert.equal(lint.readCliOnlyModules(root), null);
  assert.deepEqual(cliOnlyFailures(root), []);
});

test('cli-only-require ignores a dedicated worker entrypoint requiring the module', () => {
  const root = fixture(configOnlyRequirers());
  const worker = writeFile(root, 'lib/config-worker.js', [
    "'use strict';",
    "const { parentPort } = require('node:worker_threads');",
    "const { loadLandingConfig } = require('./landing/config');",
    "parentPort.on('message', () => { loadLandingConfig(); });",
  ].join('\n'));
  // The rule scans exactly the files the lint scans, so this asserts the fixture is
  // really treated as a worker entrypoint and not merely absent from the tree.
  assert.equal(lint.targetFiles(root).includes(worker), false);
  assert.deepEqual(cliOnlyFailures(root), []);
});

test('cli-only-require exempts the landing library requiring itself', () => {
  const root = fixture(configOnlyRequirers());
  writeFile(root, 'lib/landing/helpers.js', [
    "'use strict';",
    "const { loadLandingConfig } = require('./config');",
    'module.exports = { loadLandingConfig };',
  ].join('\n'));
  assert.deepEqual(cliOnlyFailures(root), []);
});

test('cli-only-require resolves an extensionless directory require to its index.js', () => {
  const root = fixture({ modules: ['lib/landing/scratch/index.js'], requirers: [] });
  writeFile(root, 'lib/server-side.js', "'use strict';\nconst scratch = require('./landing/scratch');\nmodule.exports = { scratch };\n");
  writeFile(root, 'lib/landing/scratch/index.js', "'use strict';\nmodule.exports = {};\n");
  assert.match(
    cliOnlyFailures(root).join('\n'),
    /cli-only-require: lib\/server-side\.js requires lib\/landing\/scratch\/index\.js/,
  );
});

test('cli-only-require does not count a require inside a comment or a string', () => {
  const root = fixture(configOnlyRequirers());
  writeFile(root, 'lib/server-side.js', [
    "'use strict';",
    "// const { loadLandingConfig } = require('./landing/config');",
    "/* require('./landing/config'); */",
    'const doc = "require(\'./landing/config\')";',
    'module.exports = { doc };',
  ].join('\n'));
  assert.deepEqual(cliOnlyFailures(root), []);
});
