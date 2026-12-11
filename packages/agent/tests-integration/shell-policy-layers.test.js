'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { resolveLayeredRule } = require('../tools/permission-checker');
const { resolveShellPolicy, clearShellPolicyCaches } = require('../tools/shell-policy');

test('layered policy is restrictive across layers and last-match within a layer', () => {
  const rows = [
    { layers: [[{ permission: 'bash', pattern: 'gws *', action: 'allow' }]], expected: 'allow' },
    { layers: [[{ permission: 'bash', pattern: 'gws *', action: 'allow' }, { permission: 'bash', pattern: 'gws *', action: 'ask' }]], expected: 'ask' },
    { layers: [[{ permission: 'bash', pattern: 'gws *', action: 'allow' }], [{ permission: 'bash', pattern: 'gws *', action: 'deny' }]], expected: 'deny' },
    { layers: [[{ permission: 'bash', pattern: 'gws *', action: 'ask' }], [{ permission: 'bash', pattern: 'gws *', action: 'allow' }]], expected: 'ask' },
  ];
  for (const row of rows) assert.equal(resolveLayeredRule('bash', 'gws *', row.layers).action, row.expected);
});

test('project allow is ignored for an untrusted root but project deny is honored', () => {
  const project = [{ permission: 'bash', pattern: 'gws *', action: 'allow' }];
  assert.equal(resolveLayeredRule('bash', 'gws *', [[], project], { projectLayer: 1, projectTrusted: false }).action, 'ask');
  project.push({ permission: 'bash', pattern: 'gws *', action: 'deny' });
  assert.equal(resolveLayeredRule('bash', 'gws *', [[], project], { projectLayer: 1, projectTrusted: false }).action, 'deny');
});

test('Memda-installed executable heads join the resolved base allowlist', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-shell-policy-home-'));
  const bin = path.join(home, '.memda', 'bin');
  fs.mkdirSync(bin, { recursive: true });
  fs.writeFileSync(path.join(bin, 'gws'), '#!/bin/sh\n', { mode: 0o755 });
  const previous = process.env.HOME;
  process.env.HOME = home;
  clearShellPolicyCaches();
  try {
    assert.equal(resolveShellPolicy({ projectRoot: home }).allow.has('gws'), true);
  } finally {
    if (previous === undefined) delete process.env.HOME;
    else process.env.HOME = previous;
    clearShellPolicyCaches();
    fs.rmSync(home, { recursive: true, force: true });
  }
});
