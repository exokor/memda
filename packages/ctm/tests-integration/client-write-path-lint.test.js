'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const root = path.join(__dirname, '..');
const script = path.join(root, 'bin', 'client-write-path-lint.js');

function fixture(html = '<script></script>\n') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-client-write-lint-'));
  fs.mkdirSync(path.join(dir, 'public', 'js'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'lib'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'public', 'index.html'), html);
  writeLedger(dir, []);
  return dir;
}

function writeLedger(dir, entries) {
  fs.writeFileSync(path.join(dir, 'lib', 'client-write-path-lint-exemptions.json'),
    JSON.stringify({ version: 2, entries }, null, 2));
}

function run(dir, args = []) {
  return spawnSync(process.execPath, [script, ...args], {
    cwd: root,
    env: { ...process.env, CTM_CLIENT_WRITE_PATH_LINT_ROOT: dir },
    encoding: 'utf8',
  });
}

function exemption(key, justification = 'Reviewed fixture site.') {
  return { key, justification };
}

test('inline scripts retain original HTML line offsets and detect s.term.write', () => {
  const dir = fixture([
    '<main>not javascript: term.write(fake)</main>',
    '<script>',
    'function restoreCache(s) {',
    '  const before = true;',
    '  s.term.write(payload);',
    '}',
    '</script>',
  ].join('\n'));
  const result = run(dir);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /public\/index\.html:5 new unledgered terminal-write/);
});

test('L1 fails closed for write aliases regardless of receiver name', () => {
  const dir = fixture([
    '<script>',
    'function writePump(xterm, session, writer) {',
    '  xterm.write(one);',
    '  session.xterm.write(two);',
    '  writer.write(three);',
    '}',
    '</script>',
  ].join('\n'));
  const result = run(dir);
  assert.notEqual(result.status, 0);
  assert.equal((result.stderr.match(/new unledgered terminal-write/g) || []).length, 3, result.stderr);
});

test('duplicate identical sites consume one exemption each and line moves remain stable', () => {
  const html = [
    '<script>',
    'function writePump(term) {',
    '  term.write(payload);',
    '  term.write(payload);',
    '}',
    '</script>',
  ].join('\n');
  const dir = fixture(html);
  const key = 'public/index.html\tterminal-write\twritePump\tterm.write(payload);';
  writeLedger(dir, [exemption(key)]);
  const duplicate = run(dir);
  assert.notEqual(duplicate.status, 0);
  assert.match(duplicate.stderr, /new unledgered terminal-write/);

  writeLedger(dir, [exemption(key), exemption(key, 'Second reviewed occurrence.')]);
  assert.equal(run(dir).status, 0);
  fs.writeFileSync(path.join(dir, 'public', 'index.html'), `\n\n${html}`);
  assert.equal(run(dir).status, 0, 'line-only moves must not invalidate the stable key');
});

test('stale and empty exemptions fail independently with multiplicity', () => {
  const dir = fixture('<script>function writePump(term) { term.write(payload); }</script>\n');
  const key = 'public/index.html\tterminal-write\twritePump\tfunction writePump(term) { term.write(payload); }';
  writeLedger(dir, [exemption(key), exemption(key, '')]);
  const empty = run(dir);
  assert.notEqual(empty.status, 0);
  assert.match(empty.stderr, /missing justification/);
  assert.match(empty.stderr, /stale exemption/);

  writeLedger(dir, [exemption('public/js/gone.js\tterminal-write\tgone\tterm.write(payload);')]);
  const stale = run(dir);
  assert.notEqual(stale.status, 0);
  assert.match(stale.stderr, /stale exemption/);
});

test('lexer masks strings, comments, regexes, and template text but scans template expressions', () => {
  const dir = fixture([
    '<script>',
    'function scan(term, line) {',
    '  const a = "term.write(payload)";',
    "  const b = 'line.translateToString(true)';",
    '  const c = /scheduler\\.yield\\(\\)/;',
    '  const d = `term.write(fake) ${line.translateToString(true)}`;',
    '  // term.write(commented);',
    '  /* new MessageChannel(); */',
    '  term.write(payload);',
    '}',
    '</script>',
  ].join('\n'));
  const result = run(dir);
  assert.notEqual(result.status, 0);
  const violations = result.stderr.match(/new unledgered/g) || [];
  assert.equal(violations.length, 2, result.stderr);
  assert.match(result.stderr, /terminal-scan/);
  assert.match(result.stderr, /terminal-write/);
  assert.doesNotMatch(result.stderr, /yield-implementation/);
});

test('second yield outside the canonical helper and automatic exemption writes fail', () => {
  const dir = fixture();
  fs.writeFileSync(path.join(dir, 'public', 'js', 'main-thread-budget.js'),
    'async function ctmYield() { return scheduler.yield(); }\n');
  fs.writeFileSync(path.join(dir, 'public', 'js', 'bad.js'),
    'function secondYield() { const channel = new MessageChannel(); }\n');
  const result = run(dir);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /yield-implementation/);

  const write = run(dir, ['--write-exemptions']);
  assert.equal(write.status, 2);
  assert.match(write.stderr, /explicit owner review/);
});

test('repository scan descends into nested public JavaScript modules', () => {
  const dir = fixture();
  fs.mkdirSync(path.join(dir, 'public', 'js', 'terminal'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'public', 'js', 'vendor'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'public', 'js', 'terminal', 'runtime.js'),
    'function nestedWrite(term) { term.write(payload); }\n');
  fs.writeFileSync(path.join(dir, 'public', 'js', 'vendor', 'bundle.js'),
    'function vendoredWrite(term) { term.write(payload); }\n');
  const result = run(dir);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /public\/js\/terminal\/runtime\.js:1 new unledgered terminal-write/);
  assert.doesNotMatch(result.stderr, /public\/js\/vendor\/bundle\.js/);
});

test('reviewed repository tree passes with no empty justifications', () => {
  const ledger = JSON.parse(fs.readFileSync(
    path.join(root, 'lib', 'client-write-path-lint-exemptions.json'), 'utf8'));
  assert.ok(ledger.entries.length > 0);
  assert.ok(ledger.entries.every((entry) => String(entry.justification || '').trim()));
  const result = run(root);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /\[client-write-path-lint\] ok/);
});
