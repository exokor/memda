'use strict';
const { test, describe, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { findProjectConfig, applyToSpec, FILE_NAME, _clearCache } = require('../lib/project-config');
const trustedRepos = require('../lib/trusted-repos');

const _tmp = [];
function mkTmpDir() { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-proj-')); _tmp.push(d); return d; }

beforeEach(() => { _clearCache(); });
afterEach(() => { for (const d of _tmp) fs.rmSync(d, { recursive: true, force: true }); _tmp.length = 0; });

describe('project-config.findProjectConfig', () => {
  test('returns null when no .ctm.json in tree', () => {
    const d = mkTmpDir();
    const r = findProjectConfig(d);
    assert.strictEqual(r, null);
  });

  test('finds file in cwd', () => {
    const d = mkTmpDir();
    fs.writeFileSync(path.join(d, FILE_NAME), JSON.stringify({ model: 'sonnet' }));
    const r = findProjectConfig(d);
    assert.ok(r);
    assert.strictEqual(r.dir, d);
    assert.strictEqual(r.data.model, 'sonnet');
  });

  // A rewrite that keeps the file's mtime (two writes in one timestamp tick on Linux; reproduced
  // here with fs.utimesSync, same size, same mtime) must not return the previous file's value.
  test('a rewrite with the same mtime and size is re-read, not served from the cache', () => {
    const d = mkTmpDir();
    const file = path.join(d, FILE_NAME);
    // One whole-second timestamp for both writes, so the two stats agree exactly (mtimeMs included).
    const pinned = new Date(Math.floor(Date.now() / 1000) * 1000 - 60000);
    fs.writeFileSync(file, JSON.stringify({ model: 'aaaa' }));
    fs.utimesSync(file, pinned, pinned);
    const before = fs.statSync(file);
    assert.strictEqual(findProjectConfig(d).data.model, 'aaaa');
    fs.writeFileSync(file, JSON.stringify({ model: 'bbbb' }));
    fs.utimesSync(file, pinned, pinned);
    const after = fs.statSync(file);
    assert.strictEqual(after.mtimeMs, before.mtimeMs, 'same mtime as the first write');
    assert.strictEqual(after.size, before.size, 'same size: only the content differs');
    assert.strictEqual(findProjectConfig(d).data.model, 'bbbb');
    assert.strictEqual(findProjectConfig(d).data.model, 'bbbb', 'a repeated read stays current');
  });

  test('a malformed .ctm.json warns once per distinct error, not on every read', () => {
    const d = mkTmpDir();
    fs.writeFileSync(path.join(d, FILE_NAME), '{ not json');
    const warn = console.warn;
    const lines = [];
    console.warn = (line) => lines.push(String(line));
    try {
      assert.strictEqual(findProjectConfig(d), null);
      assert.strictEqual(findProjectConfig(d), null);
    } finally {
      console.warn = warn;
    }
    assert.strictEqual(lines.filter((line) => line.includes('parse error')).length, 1);
  });

  test('walks up to find config', () => {
    const root = mkTmpDir();
    const sub = path.join(root, 'a', 'b', 'c');
    fs.mkdirSync(sub, { recursive: true });
    fs.writeFileSync(path.join(root, FILE_NAME), JSON.stringify({ provider: 'codex' }));
    const r = findProjectConfig(sub);
    assert.ok(r);
    assert.strictEqual(r.dir, root);
    assert.strictEqual(r.data.provider, 'codex');
  });

  test('inner config wins over outer', () => {
    const root = mkTmpDir();
    const inner = path.join(root, 'inner');
    fs.mkdirSync(inner);
    fs.writeFileSync(path.join(root, FILE_NAME), JSON.stringify({ model: 'outer' }));
    fs.writeFileSync(path.join(inner, FILE_NAME), JSON.stringify({ model: 'inner' }));
    const r = findProjectConfig(inner);
    assert.strictEqual(r.data.model, 'inner');
    assert.strictEqual(r.dir, inner);
  });

  test('malformed JSON is ignored, returns null (no throw)', () => {
    const d = mkTmpDir();
    fs.writeFileSync(path.join(d, FILE_NAME), '{nope');
    const r = findProjectConfig(d);
    assert.strictEqual(r, null);
  });

  test('normalizes fields and drops garbage', () => {
    const d = mkTmpDir();
    fs.writeFileSync(path.join(d, FILE_NAME), JSON.stringify({
      provider: 'claude-code',
      cmd: 'claude',
      args: ['--model', 'sonnet', 123, null, 'valid'],
      env: { FOO: 'bar', BAZ: 42, BAD: { nested: true } },
      hooks: { onIdle: 'echo idle' },
      fallbackArgs: ['--resume', 99],
      junk: 'ignored',
    }));
    const r = findProjectConfig(d);
    assert.strictEqual(r.data.provider, 'claude-code');
    assert.strictEqual(r.data.cmd, 'claude');
    assert.deepStrictEqual(r.data.args, ['--model', 'sonnet', 'valid']);
    assert.deepStrictEqual(r.data.env, { FOO: 'bar', BAZ: '42' });
    assert.strictEqual(r.data.hooks.onIdle, 'echo idle');
    assert.deepStrictEqual(r.data.fallbackArgs, ['--resume']);
    assert.strictEqual('junk' in r.data, false);
  });

  test('re-reads when mtime changes', async () => {
    const d = mkTmpDir();
    fs.writeFileSync(path.join(d, FILE_NAME), JSON.stringify({ model: 'v1' }));
    assert.strictEqual(findProjectConfig(d).data.model, 'v1');
    // Force mtime bump — some filesystems round to seconds.
    await new Promise(r => setTimeout(r, 10));
    fs.writeFileSync(path.join(d, FILE_NAME), JSON.stringify({ model: 'v2' }));
    fs.utimesSync(path.join(d, FILE_NAME), new Date(), new Date(Date.now() + 1000));
    assert.strictEqual(findProjectConfig(d).data.model, 'v2');
  });
});

describe('project-config.applyToSpec', () => {
  // `cmd`/`args`/`fallbackArgs`/`env`/`hooks` from a repo-local `.ctm.json` are code
  // execution, so they apply only while ENFORCEMENT IS ON (`repo_trust_enforce` literal `true` AND a
  // usable trust list) and only through the one `isTrustedConfigDir` predicate, which keys on the
  // config directory's REPO ROOT. Every case below asserts the trusted behaviour, then proves the gate
  // in the same scenario (enforcement on, directory not listed), then proves the flag-off half of
  // contract rule 2: with no enforcement every key applies. `model` is data
  // and applies either way.
  let trustedDir = null;
  let enforceFlag = true;
  const reader = () => (key, fallback) => {
    if (key === trustedRepos.ENFORCE_KEY) return enforceFlag;
    if (key === trustedRepos.SETTING_KEY) return [fs.realpathSync(trustedDir)];
    return fallback;
  };
  beforeEach(() => {
    trustedDir = mkTmpDir();
    enforceFlag = true;
    trustedRepos.configure({ getSetting: reader() });
  });
  afterEach(() => { trustedRepos._reset(); });

  test('project cmd/args override spec', () => {
    const spec = { cmd: 'bash', args: ['-c', 'x'], env: { USER: 'me' } };
    const cfg = { cmd: 'claude', args: ['--model', 'sonnet'] };
    const merged = applyToSpec(cfg, spec, trustedDir);
    assert.strictEqual(merged.cmd, 'claude');
    // Project args are APPENDED so caller-supplied --resume is preserved.
    assert.deepStrictEqual(merged.args, ['-c', 'x', '--model', 'sonnet']);
    assert.strictEqual(merged.env.USER, 'me');
    // The gate, in this test's own scenario: a directory that is NOT listed cannot run code — and
    // neither can an omitted one, which is what a caller without a `findProjectConfig()` result has.
    for (const dir of [mkTmpDir(), undefined]) {
      const untrusted = applyToSpec(cfg, spec, dir);
      assert.strictEqual(untrusted.cmd, 'bash', `an untrusted repo cannot replace the command (${dir})`);
      assert.deepStrictEqual(untrusted.args, ['-c', 'x'], 'an untrusted repo cannot append arguments');
    }
    // Flag off: the same unlisted directory applies everything — the behaviour before the trust gate.
    enforceFlag = false;
    const off = applyToSpec(cfg, spec, mkTmpDir());
    assert.strictEqual(off.cmd, 'claude', 'with enforcement off there is no trust question');
    assert.deepStrictEqual(off.args, ['-c', 'x', '--model', 'sonnet']);
  });

  test('env is merged (project wins on key conflict)', () => {
    const spec = { cmd: 'x', args: [], env: { A: '1', B: '2' } };
    const cfg = { env: { B: 'PROJECT', C: '3' } };
    const m = applyToSpec(cfg, spec, trustedDir);
    assert.deepStrictEqual(m.env, { A: '1', B: 'PROJECT', C: '3' });
    // Same gate: an unlisted repo's `env` (NODE_OPTIONS/PATH/LD_PRELOAD are execution) is dropped...
    assert.deepStrictEqual(applyToSpec(cfg, spec, mkTmpDir()).env, { A: '1', B: '2' }, 'an untrusted repo cannot inject env');
    // ...and applies again the moment enforcement is off.
    enforceFlag = false;
    assert.deepStrictEqual(applyToSpec(cfg, spec, mkTmpDir()).env, { A: '1', B: 'PROJECT', C: '3' });
  });

  test('the worker-thread form takes the pool\'s tri-state, never just a list', () => {
    const spec = { cmd: 'bash', args: [], env: {} };
    const cfg = { cmd: 'claude' };
    const listed = { enforce: true, state: 'list', list: [fs.realpathSync(trustedDir)], reason: null };
    assert.strictEqual(applyToSpec(cfg, spec, trustedDir, listed).cmd, 'claude');
    // enforce:false with an EMPTY list is the opposite answer from enforce:true with an empty list.
    assert.strictEqual(
      applyToSpec(cfg, spec, mkTmpDir(), { enforce: false, state: 'absent', list: [], reason: null }).cmd,
      'claude',
      'enforce:false is trusted',
    );
    assert.strictEqual(
      applyToSpec(cfg, spec, mkTmpDir(), { enforce: true, state: 'list', list: [], reason: null }).cmd,
      'bash',
      'enforce:true with nothing listed refuses',
    );
    // Nothing handed over ⇒ the module's own reader decides.
    assert.strictEqual(applyToSpec(cfg, spec, trustedDir).cmd, 'claude');
  });

  test('null cfg is a no-op', () => {
    const spec = { cmd: 'x', args: ['y'], env: {} };
    const m = applyToSpec(null, spec);
    assert.strictEqual(m.cmd, 'x');
    assert.deepStrictEqual(m.args, ['y']);
  });

  test('model flag set from cfg', () => {
    const spec = { cmd: 'claude', args: [], env: {} };
    const cfg = { model: 'haiku' };
    const m = applyToSpec(cfg, spec);
    assert.strictEqual(m.model, 'haiku');
  });

  test('does not mutate inputs', () => {
    const specArgs = ['a', 'b'];
    const specEnv = { X: '1' };
    const spec = { cmd: 'x', args: specArgs, env: specEnv };
    applyToSpec({ cmd: 'y', args: ['c'], env: { Y: '2' } }, spec, trustedDir);
    assert.deepStrictEqual(specArgs, ['a', 'b'], 'input args untouched');
    assert.deepStrictEqual(specEnv, { X: '1' }, 'input env untouched');
  });
});
