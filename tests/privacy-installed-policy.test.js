'use strict';

// The private term policy installed per machine. Unit tier -- the loader, the
// required-ness rule and the compiled gitleaks config, all in-process against a scratch HOME and a
// scratch XDG_CONFIG_HOME. The staged-refusal acceptance cases that spawn the real CLI
// live in tests-integration/repo-boundary.test.js.

const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { loadPolicy, PolicyError, configHomeDir, installedPolicyDir, installedPolicyFiles, readInstalledPolicies, readWorkspaceForPolicy } = require('../tools/privacy/policy');
const { buildGitleaksConfig } = require('../tools/privacy/gitleaks-config');

const PRIVACY_PARTS = ['ctm-memda', 'privacy'];

/** A scratch machine: its own home, config home and data dir, plus a tools root with no routing.json. */
function scratch() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'policy-home-'));
  const dataDir = path.join(home, 'data');
  fs.mkdirSync(dataDir, { recursive: true });
  const toolsRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'policy-tools-'));
  const env = { XDG_CONFIG_HOME: path.join(home, '.config') };
  const dir = path.join(env.XDG_CONFIG_HOME, ...PRIVACY_PARTS);
  return {
    home, dataDir, toolsRoot, env, dir,
    install(name, doc) {
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, name), typeof doc === 'string' ? doc : JSON.stringify(doc));
      return path.join(dir, name);
    },
    workspace(repos) {
      fs.writeFileSync(path.join(dataDir, 'fleet-sync.json'), JSON.stringify({ repos }));
      return path.join(dataDir, 'fleet-sync.json');
    },
  };
}

const load = (fx, extra = {}) => loadPolicy({
  toolsRoot: fx.toolsRoot, dest: 'oss', homeDir: fx.home, genericOnly: true, dataDir: fx.dataDir, env: fx.env, ...extra,
});

test('configHomeDir: XDG_CONFIG_HOME wins; a blank one falls back to <home>/.config', () => {
  assert.equal(configHomeDir({ env: { XDG_CONFIG_HOME: '/xdg' }, homeDir: '/home/me' }), '/xdg');
  assert.equal(configHomeDir({ env: { XDG_CONFIG_HOME: '   ' }, homeDir: '/home/me' }), path.join('/home/me', '.config'));
  assert.equal(configHomeDir({ env: {}, homeDir: '/home/me' }), path.join('/home/me', '.config'));
  assert.equal(installedPolicyDir({ env: { XDG_CONFIG_HOME: '/xdg' }, homeDir: '/h' }), path.join('/xdg', ...PRIVACY_PARTS));
});

test('installedPolicyFiles: only top-level *.json, sorted; a missing directory is empty', () => {
  const fx = scratch();
  assert.deepEqual(installedPolicyFiles(fx.dir), []);
  fx.install('b.json', { schema: 1, terms: [] });
  fx.install('a.json', { schema: 1, terms: [] });
  fx.install('.hidden.json', { schema: 1, terms: [] });
  fs.writeFileSync(path.join(fx.dir, 'notes.txt'), 'x');
  assert.deepEqual(installedPolicyFiles(fx.dir).map((file) => path.basename(file)), ['a.json', 'b.json']);
});

test('shape: literal and regex terms load, namespaced by the file basename, value-free ids', () => {
  const fx = scratch();
  fx.install('acme-policy.json', {
    schema: 1,
    source: 'plugin-repo',
    terms: [{ id: 't1', literal: 'Zebra.Widget' }, { id: 't2', regex: 'Foo[0-9]+' }],
  });
  const policy = load(fx);
  assert.equal(policy.generic, true);
  assert.deepEqual(policy.terms.map((term) => term.id),
    ['installed:acme-policy.json#t1', 'installed:acme-policy.json#t2']);
  assert.equal(policy.terms[0].value, 'Zebra\\.Widget', 'a literal is escaped to a substring');
  assert.equal(policy.terms[0].class, 'installed');
  assert.equal(policy.terms[0].severity, 'error');
  assert.match(policy.terms[0].value, /Zebra/, 'the term carries its value for matching, not for printing');
  // The policy's own input files are excluded from findings, exactly as the denylist chain is.
  assert.deepEqual(policy.inputFiles.map((file) => path.basename(file)), ['acme-policy.json']);
});

test('installed terms are ADDITIVE: the local denylist chain still contributes its own', () => {
  const fx = scratch();
  fx.install('acme-policy.json', { schema: 1, terms: [{ id: 't1', literal: 'ZebraWidget' }] });
  fs.writeFileSync(path.join(fx.toolsRoot, '.private-data-denylist'), '# comment\nLocalTerm\n');
  const policy = load(fx);
  assert.deepEqual(policy.terms.map((term) => term.id), ['local#0', 'installed:acme-policy.json#t1']);
  assert.equal(policy.inputFiles.length, 2);
});

test('a workspace that declares a policy with nothing installed is unmeasured (exit 2)', () => {
  const fx = scratch();
  fx.workspace([{ path: fx.home, role: 'core', policy: 'acme-check' }]);
  assert.throws(() => load(fx), (error) => error instanceof PolicyError
    && error.code === 'installed-policy-missing' && error.exitCode === 2);
});

test('control: the same workspace with a policy file installed scans normally', () => {
  const fx = scratch();
  fx.workspace([{ path: fx.home, role: 'core', policy: 'acme-check' }]);
  fx.install('acme-policy.json', { schema: 1, terms: [{ id: 't1', literal: 'ZebraWidget' }] });
  const policy = load(fx);
  assert.equal(policy.terms.length, 1);
});

test('a machine with no workspace manifest reads no installed policy and keeps today\'s behaviour', () => {
  const fx = scratch();
  fx.install('acme-policy.json', { schema: 1, terms: [{ id: 't1', literal: 'ZebraWidget' }] });
  // dataDir is given but holds no manifest: the check passes (nothing declares a policy) and the
  // installed file is still additive.
  const policy = load(fx);
  assert.equal(policy.terms.length, 1);
  // A workspace entry WITHOUT `policy` does not require one either.
  fx.workspace([{ path: fx.home, role: 'core' }]);
  assert.equal(load(fx).terms.length, 1);
});

test('dataDir opt-in: a caller that passes none never reads the config directory (library callers unchanged)', () => {
  const fx = scratch();
  fx.install('acme-policy.json', { schema: 1, terms: [{ id: 't1', literal: 'ZebraWidget' }] });
  fx.workspace([{ path: fx.home, role: 'core', policy: 'acme-check' }]);
  const policy = loadPolicy({ toolsRoot: fx.toolsRoot, dest: 'oss', homeDir: fx.home, genericOnly: true, env: fx.env });
  assert.equal(policy.terms.length, 0);
  assert.deepEqual(policy.inputFiles, []);
});

test('a tree with no workspace-manifest reader: no manifest file is fine, a manifest file is unmeasured', () => {
  // The regression this pins: the pre-commit guard fixture copies tools/ into a temp root and carries
  // no packages/, so the reader does not resolve there. That must NOT refuse a machine with no
  // workspace manifest (a scratch HOME); it must refuse only when a manifest really is present and
  // could not be read (an unreadable requirement is never a pass).
  const fx = scratch();
  const noReader = () => null;
  assert.equal(readWorkspaceForPolicy({ dataDir: fx.dataDir, homeDir: fx.home, env: fx.env, reader: noReader }), null);

  fx.workspace([{ path: fx.home, role: 'core', policy: 'acme-check' }]);
  assert.throws(
    () => readWorkspaceForPolicy({ dataDir: fx.dataDir, homeDir: fx.home, env: fx.env, reader: noReader }),
    (error) => error instanceof PolicyError && error.code === 'workspace-manifest-missing' && error.exitCode === 2,
  );
  // A local addendum alone counts as a manifest too (fleet-sync.local.json).
  fs.rmSync(path.join(fx.dataDir, 'fleet-sync.json'));
  fs.writeFileSync(path.join(fx.dataDir, 'fleet-sync.local.json'), JSON.stringify({ repos: [] }));
  assert.throws(
    () => readWorkspaceForPolicy({ dataDir: fx.dataDir, homeDir: fx.home, env: fx.env, reader: noReader }),
    (error) => error instanceof PolicyError && error.code === 'workspace-manifest-missing',
  );
});

test('a present-but-invalid installed policy is unmeasured (exit 2), and never prints the value', () => {
  const invalid = [
    '{not json',
    JSON.stringify({ schema: 2, terms: [] }),
    JSON.stringify({ schema: 1 }),
    JSON.stringify({ schema: 1, terms: [{ id: 't1' }] }),
    JSON.stringify({ schema: 1, terms: [{ id: 't1', literal: 'a', regex: 'b' }] }),
    JSON.stringify({ schema: 1, terms: [{ literal: 'a' }] }),
    JSON.stringify({ schema: 1, terms: [{ id: 't1', regex: '(' }] }),
  ];
  const fx = scratch();
  fs.mkdirSync(fx.dir, { recursive: true });
  invalid.forEach((text, index) => {
    const file = path.join(fx.dir, `bad-${index}.json`);
    fs.writeFileSync(file, text);
    assert.throws(() => readInstalledPolicies([file]), (error) => {
      assert.ok(error instanceof PolicyError, `case ${index} throws a PolicyError`);
      assert.equal(error.exitCode, 2);
      assert.equal(error.code, 'installed-policy-invalid', `case ${index} code`);
      assert.ok(!error.message.includes('Zebra'), 'no term value in the message');
      return true;
    });
    fs.rmSync(file);
  });
});

test('the compiled gitleaks config carries one rule per installed term, keyed by its namespaced id', () => {
  // The generated config MUST carry the term's compiled pattern (gitleaks matches with it); the
  // value-free contract is about reported OUTPUT, not this 0700 temp file (it never leaves the run).
  const fx = scratch();
  fx.install('acme-policy.json', { schema: 1, terms: [{ id: 't1', literal: 'ZebraWidget' }] });
  const { toml, ruleIds } = buildGitleaksConfig(load(fx), { names: false });
  assert.match(toml, /id = "term:installed:acme-policy\.json#t1"/);
  assert.equal(ruleIds.get('term:installed:acme-policy.json#t1'), 'terms');
});
