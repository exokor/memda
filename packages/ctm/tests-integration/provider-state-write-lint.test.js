'use strict';

// Tests for bin/provider-state-write-lint.js.
// Lives in tests-integration/ (not tests/) because the literal
// contract is to spawn the lint CLI as a child process against a planted tmp
// fixture — tools/classify-test-tier.js correctly flags execFileSync + mkdtemp as
// integration-tier signals. The pure scanSource() cases (no I/O, no child process)
// are still exercised in-process here rather than duplicated across two files.

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { execFileSync } = require('node:child_process');

const { scanSource, scanFiles, checkViolations } = require('../bin/provider-state-write-lint');

const LINT_SCRIPT = path.join(__dirname, '..', 'bin', 'provider-state-write-lint.js');
const SHIPPED_CONFIG = path.join(__dirname, '..', 'lint', 'provider-state-write.config.json');
const PROJECT_ROOT = path.join(__dirname, '..');

let tmpRoot;

before(() => {
  tmpRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'provider-state-write-lint-')));
});

after(() => {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

function runLintCli(args) {
  try {
    const stdout = execFileSync(process.execPath, [LINT_SCRIPT, ...args], { encoding: 'utf8' });
    return { status: 0, stdout, stderr: '' };
  } catch (error) {
    return { status: error.status, stdout: error.stdout || '', stderr: error.stderr || '' };
  }
}

describe('provider-state-write-lint CLI', () => {
  it('exits non-zero on a planted provider-state write and reports file:line', () => {
    const plantedDir = path.join(tmpRoot, 'planted-root');
    fs.mkdirSync(plantedDir, { recursive: true });
    const plantedFile = path.join(plantedDir, 'planted.js');
    fs.writeFileSync(
      plantedFile,
      [
        "'use strict';",
        "const fs = require('node:fs');",
        "const path = require('node:path');",
        "const { codexHome } = require('./codex-paths');",
        '',
        'function writeIndex() {',
        "  fs.appendFileSync(path.join(codexHome(), 'session_index.jsonl'), '');",
        '}',
        '',
        'module.exports = { writeIndex };',
        '',
      ].join('\n'),
    );

    const result = runLintCli(['--config', SHIPPED_CONFIG, '--root', plantedDir]);
    assert.notStrictEqual(result.status, 0, `expected non-zero exit, got 0. stdout=${result.stdout} stderr=${result.stderr}`);
    const combined = `${result.stdout}${result.stderr}`;
    assert.match(combined, /planted\.js:7:/, `expected planted.js:7 in lint output, got: ${combined}`);
  });

  it('exits zero against the shipped CTM tree', () => {
    const result = runLintCli(['--config', SHIPPED_CONFIG, '--root', PROJECT_ROOT]);
    assert.strictEqual(result.status, 0, `expected exit 0 on shipped tree, got ${result.status}. stderr=${result.stderr}`);
  });
});

describe('provider-state-write-lint: scanSource', () => {
  it('flags a planted provider-state write, reporting the right line', () => {
    const source = [
      "'use strict';",
      "const fs = require('node:fs');",
      "const path = require('node:path');",
      "const { codexHome } = require('./codex-paths');",
      '',
      'function writeIndex() {',
      "  fs.appendFileSync(path.join(codexHome(), 'session_index.jsonl'), '');",
      '}',
      '',
      'module.exports = { writeIndex };',
      '',
    ].join('\n');

    const hits = scanSource(source);
    assert.strictEqual(hits.length, 1, `expected exactly one hit, got ${JSON.stringify(hits)}`);
    assert.strictEqual(hits[0].line, 7);
  });

  it('does not flag a write sink with no provider-state marker in its argument list', () => {
    const source = [
      "'use strict';",
      "const fs = require('node:fs');",
      "fs.appendFileSync('/tmp/not-provider-state.log', '');",
      '',
    ].join('\n');
    assert.deepStrictEqual(scanSource(source), []);
  });

  it('does not flag a marker that appears only in a LOG MESSAGE argument, not the write target (false-positive regression)', () => {
    const source = "fs.writeFileSync('/tmp/x.log', 'noting session_index.jsonl update');";
    assert.deepStrictEqual(scanSource(source), [], 'a marker string inside a later (non-path) argument must not be flagged -- only the first argument is the write target');
  });

  it('does not flag a marker that appears only in a LATER argument of a 3-arg sink call', () => {
    const source = "fs.writeFile('/tmp/not-provider-state.log', codexHome(), () => {});";
    assert.deepStrictEqual(scanSource(source), [], 'codexHome() in the 2nd argument (data, not path) must not be flagged');
  });

  it('flags a marker in the FIRST argument even when that argument spans multiple lines', () => {
    const source = [
      'fs.appendFileSync(',
      '  path.join(',
      '    codexHome(),',
      "    'session_index.jsonl'",
      '  ),',
      "  ''",
      ');',
    ].join('\n');
    const hits = scanSource(source);
    assert.strictEqual(hits.length, 1, `expected exactly one hit for a multi-line first argument, got ${JSON.stringify(hits)}`);
  });

  it('does not flag new Database(...) when the call carries readonly: true, even with a provider-state marker in scope', () => {
    const source = [
      "'use strict';",
      "const Database = require('better-sqlite3');",
      "const { codexStateDbPath } = require('./codex-paths');",
      "const db = new Database(codexStateDbPath(), { readonly: true });",
      'module.exports = { db };',
      '',
    ].join('\n');
    assert.deepStrictEqual(scanSource(source), []);
  });

  it('flags new Database(...) against a provider-state path WITHOUT readonly: true', () => {
    const source = [
      "'use strict';",
      "const Database = require('better-sqlite3');",
      "const { codexStateDbPath } = require('./codex-paths');",
      'function open() {',
      '  return new Database(codexStateDbPath());',
      '}',
      'module.exports = { open };',
      '',
    ].join('\n');
    const hits = scanSource(source);
    assert.strictEqual(hits.length, 1, `expected exactly one hit, got ${JSON.stringify(hits)}`);
    assert.strictEqual(hits[0].line, 5);
  });

  it('does not confuse a marker OUTSIDE the sink call\'s own argument list for a hit', () => {
    const source = [
      "'use strict';",
      "const fs = require('node:fs');",
      "const { codexHome } = require('./codex-paths');",
      '',
      'function unrelated() {',
      '  const home = codexHome();', // marker present, but not inside any sink call
      "  fs.appendFileSync('/tmp/scratch.log', home);", // sink call, but its own args have no marker
      '}',
      '',
    ].join('\n');
    assert.deepStrictEqual(scanSource(source), []);
  });
});

describe('provider-state-write-lint: shipped tree', () => {
  it('scores 0 violations beyond the (empty) baseline on the shipped CTM tree', () => {
    const hitsByFile = scanFiles(PROJECT_ROOT);
    const failures = checkViolations({ hitsByFile, baseline: {}, maxNewFileOccurrences: 0 });
    assert.deepStrictEqual(failures, [], `expected 0 provider-state-write violations on the shipped tree, got:\n${failures.join('\n')}`);
  });
});
