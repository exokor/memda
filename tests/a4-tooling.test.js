'use strict';

// A4 companions of tools/split-section.js: the file-size lint's exceptions + hard limit, and
// source-pin-lint's virtual targets.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const REPO = path.resolve(__dirname, '..');
const { binScript } = require('../packages/shared/repo-root.js');
const { evaluatePins, virtualEntryPath } = require('../tools/source-pin-lint');

let dir;
before(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'a4-tooling-')); });
after(() => { fs.rmSync(dir, { recursive: true, force: true }); });

test('source pins: <ctm-server> and <a4:...> read the virtual source of a split entry', () => {
  const pkg = path.join(dir, 'pins');
  fs.mkdirSync(pkg, { recursive: true });
  fs.writeFileSync(path.join(pkg, 'package.json'), '{"name":"pins"}\n');
  const original = 'let x = 0;\nfunction movedAway() { x = 1; return x; }\nfunction stays() { return movedAway(); }\n';
  fs.writeFileSync(path.join(pkg, 'server.js'), original);
  const r = spawnSync(process.execPath, [binScript('split-section.js', __dirname), 'apply', path.join(pkg, 'server.js'), '--from', '2', '--to', '2',
    '--out', path.join(pkg, 'server', 'moved.js'), '--module-link', path.join(REPO, 'packages', 'shared', 'module-link.js')], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr + r.stdout);
  assert.equal(virtualEntryPath('<ctm-server>', pkg), path.join(pkg, 'server.js'));
  assert.equal(virtualEntryPath('<a4:server.js>', pkg), path.join(pkg, 'server.js'));
  const pins = [
    { id: 'virtual', target: '<ctm-server>', must: ['function movedAway\\(\\) \\{ x = 1;'], mustNot: ['srv\\.\\$set'] },
    { id: 'generic', target: '<a4:server.js>', must: ['^function stays'] },
    { id: 'physical', target: 'server.js', mustNot: ['function movedAway'] },
  ];
  assert.deepEqual(evaluatePins(pins, pkg).failures, []);
});

test('readLintSource: link entries read as link-virtual text, plain parts and others stay physical', () => {
  const { readLintSource, isLinkSectionFile } = require('../tools/lib/a4-virtual');
  const pkg = path.join(dir, 'pins');
  assert.equal(readLintSource(path.join(pkg, 'server.js')), 'let x = 0;\nfunction movedAway() { x = 1; return x; }\nfunction stays() { return movedAway(); }\n');
  assert.equal(isLinkSectionFile(path.join(pkg, 'server', 'moved.js')), true);
  assert.equal(isLinkSectionFile(path.join(pkg, 'package.json')), false);
  assert.equal(readLintSource(path.join(pkg, 'package.json')), '{"name":"pins"}\n');
});

test('the commit/full gate runs split-section check-all (unrebuilt section edits must not slip through)', () => {
  const gate = fs.readFileSync(binScript('test-gate.sh', __dirname), 'utf8');
  assert.match(gate, /phase_cmd split-check "[^"\n]*split-section\.js' check-all/);
  const guard = gate.split('\n').find((l) => l.includes('split-section.js') && l.startsWith('if '));
  assert.ok(guard && /MODE_COMMIT" -eq 0/.test(guard), 'phase must run in --full (MODE_COMMIT=0) as well as on relevant commits');
});

test('the commit gate selects oss-lint for any packages/ change (function-size is one root-wide check)', () => {
  const gate = fs.readFileSync(binScript('test-gate.sh', __dirname), 'utf8');
  const guard = gate.split('\n').find((l) => l.includes('lint-chain.json') && l.startsWith('if '));
  assert.ok(guard, 'oss-lint guard line not found');
  const files = /grep -qE '([^']+)'/.exec(guard);
  assert.ok(files, 'oss-lint change-file pattern not found');
  const re = new RegExp(files[1]);
  for (const f of ['packages/ctm/lib/x.js', 'packages/agent/a.js', 'packages/shared/s.js', 'tools/x.js', 'lint/y.json', 'package.json']) assert.ok(re.test(f), `${f} must select oss-lint`);
  assert.ok(!re.test('docs/readme.md'), 'docs-only changes must not select oss-lint');
});
