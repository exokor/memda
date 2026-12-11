'use strict';

// Regression for H-3's port matcher in tools/test-hygiene-lint.js.
//
// H3_PORT_RE used to be a bare /port/i, applied per LINE over the ±3-line window around
// every Math.random(). Any word containing "port" in that window was a hit -- report,
// support, import, export, exports, portal, transport, important -- so `module.exports`
// alone put nearly every top-of-file Math.random() at risk. Both projects' H-3 baselines
// are empty, so the next test written near one of those words would have gone red with
// nothing to grandfather it (a latent false positive, not a live one).
//
// This file pins both directions of the tighter matcher: the ordinary-word corpus stays
// quiet, and every real port line the old /port/i matched still matches. It also pins the
// two deliberate surroundings -- the ±3-line window stays (that is what catches a
// `randomPort()` helper above the draw), and a port word just outside it stays quiet.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const { checkH3 } = require('../tools/test-hygiene-lint');
const { maskNonCode } = require('../tools/lib/lint-mask');
const { binScript } = require('../packages/shared/repo-root');

// This directory is `tools/` in the tools checkout and `tools/` in the OSS export, so ask the
// tree's own resolver for the script instead of spelling the layout name (layout-literal-lint).
const LINT_BIN = binScript('test-hygiene-lint.js', __dirname);

// Scratch trees are removed by the file-level after() hook: the host TMPDIR has no sweep.
const scratchDirs = [];
test.after(() => {
  for (const dir of scratchDirs) fs.rmSync(dir, { recursive: true, force: true });
});

// checkH3 reads the MASKED source, exactly as scanProject hands it over.
function h3(source) {
  return checkH3(maskNonCode(source));
}

// A seven-line file with the draw on line 4 and `line` three above it -- inside the window.
function windowWith(line) {
  return [
    'const a = 1;',
    line,
    'const b = 2;',
    'const draw = Math.random();',
    'const c = 3;',
    'const d = 4;',
    'const e = 5;',
  ].join('\n');
}

// A word that merely CONTAINS "port" is not a port line. Every one of these was a
// violation under the old /port/i.
test('report/support/import/export near Math.random() is not a violation', () => {
  const benign = [
    'const report = buildReport();',
    'const support = { supported: true };',
    'const imported = require("node:path");',
    'module.exports = { report: 1 };',
    'const exported = true;',
    'const portal = makePortal();',
    'const transport = "tcp";',
    'const important = 1;',
    'const REPORT_LIMIT = 3;',
    'const porter = 1;',
    // The ephemeral bind this rule's own reason recommends, in each spelling.
    'server.listen(0);',
    'server.listen( 0 );',
    'server.listen(\t0);',
    // A unix socket path is not a port, and a bare identifier is neither numeric nor
    // port-named: the literal form is H3_LISTEN_RE's (file-wide), a port-named identifier
    // is alt 1/alt 2, and alt 3 stays out of both.
    "server.listen('/tmp/ctm.sock');",
    'server.listen(sockPath);',
    'server.listen(p);',
  ];
  for (const line of benign) {
    assert.deepEqual(h3(windowWith(line)), [], `expected no H-3 violation for: ${line}`);
  }

  // The same words on the draw's own line (the top-of-file module.exports shape).
  assert.deepEqual(h3('const draw = Math.random(); module.exports = { draw };'), []);
  assert.deepEqual(h3('const draw = Math.random(); // report support import export'), []);

  // A multi-line ephemeral bind: the `.listen(` line carries nothing after "(" at all, so a
  // line-at-a-time window must not read it as a fixed port literal.
  const multiLineZero = [
    'const draw = Math.random();',
    'server.listen(',
    '  0,',
    '  () => {},',
    ');',
  ].join('\n');
  assert.deepEqual(h3(multiLineZero), []);

  // ...while a multi-line REAL port literal is still a port line.
  const multiLinePort = [
    'const draw = Math.random();',
    'server.listen(',
    '  3456,',
    '  () => {},',
    ');',
  ].join('\n');
  assert.ok(h3(multiLinePort).length >= 1, 'a multi-line listen(3456) is still a port line');
});

// Every real port shape the old /port/i matched still violates.
test('port / PORT / ports / .listen(3456) / address().port near Math.random() still violate', () => {
  const real = [
    'const port = 3000;',
    'const PORT = 8080;',
    'const ports = [3000, 3001];',
    'server.listen(3456);',
    'const bound = server.address().port;',
    'const portNumber = nextPort();',
    'const portMap = new Map();',
    'const basePort = 3000;',
    'const base_port = 3000;',
    'const PORT_MAX = 9000;',
    'const listenerPort = 3000;',
    'const HTTPPort = 3000;',
    'const TCPPort = 1;',
    'server.listen(aPort);',
    'server.listen( 3456);',
  ];
  for (const line of real) {
    assert.ok(h3(windowWith(line)).length >= 1, `expected an H-3 violation for: ${line}`);
  }
  // The canonical shape: the draw picks the port on one line.
  const canonical = h3('const port = 3000 + Math.floor(Math.random() * 1000);');
  assert.equal(canonical.length, 1);
  assert.match(canonical[0].reason, /Math\.random\(\) used near a port-related line/);
});

// The ±3-line window is kept on purpose: a helper that NAMES the port above the draw is
// the same defect as a `port` variable, and line-shape matching alone would miss it.
test('the ±3-line window still catches a randomPort() helper above the draw', () => {
  const helper = [
    'function randomPort() {',
    '  return 2000 + Math.floor(Math.random() * 1000);',
    '}',
  ].join('\n');
  assert.equal(h3(helper).length, 1);
});

// ...and the window is a bound, not a file-wide grep: a port word 4+ lines away is clean.
test('a port word outside the ±3-line window does not flag the draw', () => {
  const far = [
    'const port = 3000;',
    'const a = 1;',
    'const b = 2;',
    'const c = 3;',
    'const draw = Math.random();',
  ].join('\n');
  assert.deepEqual(h3(far), []);
});

// End to end through the CLI: the benign file needs no baseline row, the real one is
// baselined -- i.e. this fix is what keeps both projects' H-3 baselines empty.
test('the CLI baselines the real port file only', () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'h3-port-regex-'));
  scratchDirs.push(tmpRoot);
  const tierDir = path.join(tmpRoot, 'hygiene-fixtures');
  const lintDir = path.join(tmpRoot, 'lint');
  fs.mkdirSync(tierDir, { recursive: true });
  fs.mkdirSync(lintDir, { recursive: true });

  fs.writeFileSync(path.join(tierDir, 'benign-report.test.js'), [
    "'use strict';",
    "const { test } = require('node:test');",
    '',
    "test('benign', () => {",
    '  const exported = { supported: true, report: 1 };',
    '  const draw = Math.random();',
    '  assert.ok(draw >= 0);',
    '});',
    '',
    'module.exports = {};',
    '',
  ].join('\n'));

  fs.writeFileSync(path.join(tierDir, 'real-port.test.js'), [
    "'use strict';",
    "const { test } = require('node:test');",
    '',
    "test('real port', () => {",
    '  const port = 3000 + Math.floor(Math.random() * 1000);',
    '  void port;',
    '});',
    '',
  ].join('\n'));

  const configPath = path.join(lintDir, 'test-hygiene.config.json');
  fs.writeFileSync(configPath, JSON.stringify({
    tiers: ['hygiene-fixtures'],
    rules: ['H-3'],
    baselinePath: 'test-hygiene-baseline.json',
    whitelist: [],
  }));

  const run = (args) => spawnSync(process.execPath, [LINT_BIN, ...args], { encoding: 'utf8' });

  const init = run(['--config', configPath, '--init-baseline']);
  assert.equal(init.status, 0, init.stderr);
  const rows = JSON.parse(fs.readFileSync(path.join(lintDir, 'test-hygiene-baseline.json'), 'utf8'))['H-3'] || [];
  assert.ok(
    rows.some((row) => row.startsWith('hygiene-fixtures/real-port.test.js#')),
    `the fixed-port file must be baselined, got: ${JSON.stringify(rows)}`,
  );
  assert.ok(
    !rows.some((row) => row.startsWith('hygiene-fixtures/benign-report.test.js#')),
    `the report/support/exports file must NOT be baselined, got: ${JSON.stringify(rows)}`,
  );

  const check = run(['--config', configPath]);
  assert.equal(check.status, 0, check.stderr);
  assert.match(check.stdout, /ok \(\d+ baselined violation\(s\), 0 new\)/);
});
