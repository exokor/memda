'use strict';
// Acceptance: the RECEIVER of `landing.forward` must resolve the `land` CLI it runs for the
// repo it was handed —
//
//   A repo whose tree carries NO core checkout (`packages/ctm/bin/land.js` absent — a
//          WORKSPACE repo) runs THIS core's own `<this>/bin/land.js`, resolved from `__dirname`,
//          with `cwd: repo` and `--repo repo` unchanged. Before this, every stage of the op (the role
//          read first) spawned a path that did not exist, so a forwarded job into a workspace repo
//          could never be delivered — the deadlock this change fixes.
//   A repo that DOES carry its own CLI resolves to `<repo>/packages/ctm/bin/land.js` — the
//          exact path lib/landing/forward.js#importArgv derives for the ssh carrier — byte for byte;
//          `stat` follows symlinks, so a checkout whose CLI is a symlink to the running core still
//          resolves to its OWN path (today's behaviour preserved).
//   Hold / inspect / import all follow the same one rule, in both directions.
//
// A structural test over the module source pins the rule so a fifth caller cannot reintroduce an
// inline `<repo>/packages/ctm` — every `runChild([...])` argv must start with `await landCliFor(`.
//
// Hermetic: a temp world, an injected launcher. This file spawns no child and touches no real store.

const { test, describe, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { createWorldRegistry } = require('./helpers/landing-world');
const forward = require('../lib/landing/forward');
const forwardOp = require('../lib/landing/forward-op');

const world = createWorldRegistry();

const MACHINE = 'ctm-mirror-box-9000';
const CTX = { machineInstanceId: MACHINE };
const FROM = 'box-b';
// `land integrator status --json` (lib/landing/integrator-cli.js): this box is the integrator.
const STATUS_OK = { contract: 2, ok: true, role: 'integrator', integrator: 'box-a', integratorConfigured: true, boxId: 'box-a', repair: null, ahead: 0, behind: 0, target: 'main' };

let root = '';
let dataDir = '';
let withCore = ''; // carries its own packages/ctm/bin/land.js
let noCore = ''; // a workspace repo: no packages/ctm tree at all
let symlinked = ''; // its CLI is a symlink to this core's own CLI

before(() => {
  root = world.mkTmp('ctm-forward-op-cli-resolve-');
  dataDir = world.mkTmp('ctm-forward-op-cli-resolve-data-');
  withCore = mkRepo('with-core', { core: true });
  noCore = mkRepo('no-core', { core: false });
  symlinked = mkRepo('symlinked', { core: false });
  const cli = path.join(symlinked, 'packages', 'ctm', 'bin', 'land.js');
  fs.mkdirSync(path.dirname(cli), { recursive: true });
  fs.symlinkSync(forwardOp.OWN_LAND_CLI, cli);
});

after(async () => {
  await world.cleanup();
});

/** One scratch landing checkout: a committed `.ctm.json` naming this box the integrator, and (when
 *  `core`) its own `packages/ctm/bin/land.js` at exactly the path the transport derives. */
function mkRepo(name, { core }) {
  const dir = path.join(root, name);
  fs.mkdirSync(dir, { recursive: true });
  world.initRepo(dir);
  fs.writeFileSync(path.join(dir, '.ctm.json'), `${JSON.stringify({
    landing: { target: 'main', gates: [{ name: 'stub', run: 'true', timeoutSeconds: 60 }], integrator: 'box-a' },
  }, null, 2)}\n`);
  if (core) {
    const cli = path.join(dir, 'packages', 'ctm', 'bin', 'land.js');
    fs.mkdirSync(path.dirname(cli), { recursive: true });
    fs.writeFileSync(cli, '#!/usr/bin/env node\n\'use strict\';\n// fixture: the in-repo CLI path the transport derives (never executed here)\n');
  }
  world.runOk(dir, ['add', '-A']);
  world.runOk(dir, ['commit', '-qm', 'base']);
  world.runOk(dir, ['config', 'landing.boxId', 'box-a']);
  return dir;
}

/** The realpath `validateRepo` hands the rest of the op — the argv is built from THIS, not the raw in. */
function real(p) {
  return fs.realpathSync(p);
}

/** The CLI lib/landing/forward.js#importArgv derives for the ssh carrier — the "today's argv" path. */
function sshCarrierCli(repo) {
  return forward.importArgv(repo, 'bundle', 'proofs.json', FROM, null)[1];
}

/** A recording launcher over node's execFile contract; it answers every child this op starts. */
function launcher() {
  const calls = [];
  const exec = (file, argv, options, callback) => {
    calls.push({ file, argv, options });
    if (argv[1] === 'integrator') {
      callback(null, `${JSON.stringify(STATUS_OK)}\n`, '');
      return;
    }
    if (argv[1] === 'hold-ledger') {
      callback(null, `${JSON.stringify({ ok: true, rev: 1 })}\n`, '');
      return;
    }
    // inspect / import: the read-only shape forward.js parses.
    callback(null, `${JSON.stringify({ ok: true })}\n`, '');
  };
  return {
    calls,
    exec,
    bySub: (sub) => calls.filter((call) => call.argv[1] === sub),
  };
}

/** Stage `import` needs both files "committed"; a stub inbox points at a dir that really holds them. */
function importDeps(spy, subdir) {
  const dir = path.join(dataDir, 'landing-inbox', subdir);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'bundle'), 'bundle');
  fs.writeFileSync(path.join(dir, 'proofs.json'), '{}');
  return { execFile: spy.exec, dataDir: () => dataDir, inbox: { dirFor: () => dir }, roleCache: new Map() };
}

// ---------------------------------------------------------------------------------------------
// A workspace repo runs THIS core's own CLI
// ---------------------------------------------------------------------------------------------

describe('a repo with no core tree runs this core\'s own land CLI', () => {
  test('landCliFor falls back to OWN_LAND_CLI, which is a real file in this checkout', async () => {
    assert.equal(await forwardOp.landCliFor(noCore), forwardOp.OWN_LAND_CLI);
    assert.equal(await forwardOp.landCliFor(real(noCore)), forwardOp.OWN_LAND_CLI);
    assert.ok(fs.statSync(forwardOp.OWN_LAND_CLI).isFile(), `${forwardOp.OWN_LAND_CLI} must be a file`);
    assert.equal(forwardOp.OWN_LAND_CLI, path.join(__dirname, '..', 'bin', 'land.js'));
  });

  test('the role read spawns OWN_LAND_CLI with cwd: repo and the fixed argv', async () => {
    const spy = launcher();
    const role = await forwardOp.readRepoRole(noCore, { execFile: spy.exec });
    assert.deepEqual(role, { role: 'integrator', integrator: 'box-a', boxId: 'box-a', configured: true });
    assert.equal(spy.calls.length, 1);
    assert.equal(spy.calls[0].file, process.execPath);
    assert.equal(spy.calls[0].argv[0], forwardOp.OWN_LAND_CLI);
    assert.deepEqual(spy.calls[0].argv.slice(1), ['integrator', 'status', '--json']);
    assert.equal(spy.calls[0].options.cwd, noCore);
    assert.notEqual(spy.calls[0].options.shell, true);
  });

  test('an injected stat that faults still falls back rather than failing the role read', async () => {
    const spy = launcher();
    const stat = async () => {
      throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
    };
    const role = await forwardOp.readRepoRole(noCore, { execFile: spy.exec, stat });
    assert.equal(role.role, 'integrator');
    assert.equal(spy.calls[0].argv[0], forwardOp.OWN_LAND_CLI);
  });

  test('a directory at the CLI path (not a file) is not a CLI — falls back', async () => {
    const dirRepo = mkRepo('dir-at-cli', { core: false });
    fs.mkdirSync(path.join(dirRepo, 'packages', 'ctm', 'bin', 'land.js'), { recursive: true });
    assert.equal(await forwardOp.landCliFor(dirRepo), forwardOp.OWN_LAND_CLI);
  });
});

// ---------------------------------------------------------------------------------------------
// A core repo keeps today's argv, byte for byte (including through a symlink)
// ---------------------------------------------------------------------------------------------

describe('a repo that carries its own CLI keeps today\'s path', () => {
  test('landCliFor returns the repo\'s own bin/land.js — the ssh carrier\'s own path', async () => {
    assert.equal(await forwardOp.landCliFor(withCore), sshCarrierCli(withCore));
    assert.equal(await forwardOp.landCliFor(withCore), path.posix.join(withCore, 'packages', 'ctm', 'bin', 'land.js'));
  });

  test('the role read spawns the repo CLI, byte for byte what the ssh carrier derives', async () => {
    const spy = launcher();
    await forwardOp.readRepoRole(withCore, { execFile: spy.exec });
    assert.equal(spy.calls[0].argv[0], sshCarrierCli(withCore));
    assert.equal(spy.calls[0].options.cwd, withCore);
  });

  test('stat FOLLOWS symlinks — a CLI provisioned as a symlink resolves to its own path', async () => {
    const expected = path.posix.join(symlinked, 'packages', 'ctm', 'bin', 'land.js');
    assert.equal(await forwardOp.landCliFor(symlinked), expected);
    const spy = launcher();
    await forwardOp.readRepoRole(symlinked, { execFile: spy.exec });
    assert.equal(spy.calls[0].argv[0], expected);
  });

  test('a broken symlink is not a file — falls back to this core', async () => {
    const broken = mkRepo('broken-link', { core: false });
    const cli = path.join(broken, 'packages', 'ctm', 'bin', 'land.js');
    fs.mkdirSync(path.dirname(cli), { recursive: true });
    fs.symlinkSync(path.join(broken, 'does-not-exist.js'), cli);
    assert.equal(await forwardOp.landCliFor(broken), forwardOp.OWN_LAND_CLI);
  });
});

// ---------------------------------------------------------------------------------------------
// Hold / inspect / import follow the one rule, both directions
// ---------------------------------------------------------------------------------------------

describe('hold, inspect and import resolve through the same rule', () => {
  const holdArgs = (repo) => ({ stage: 'hold', repo, programId: 'prg-1', held: true, from: FROM });
  const inspectArgs = (repo) => ({ stage: 'inspect', repo, jobId: 'jr-4f2a91' });
  const importArgs = (repo) => ({ stage: 'import', repo, from: FROM, jobId: 'jr-4f2a91', session: null });

  for (const [label, repo, expected] of [
    ['workspace repo', () => noCore, () => forwardOp.OWN_LAND_CLI],
    ['core repo', () => withCore, () => sshCarrierCli(withCore)],
  ]) {
    test(`${label} — hold/inspect/import all run the resolved CLI`, async () => {
      const spy = launcher();
      const r = repo();
      const roleCache = new Map();

      await forwardOp.runForwardOp(holdArgs(r), CTX, { execFile: spy.exec, roleCache });
      const hold = spy.bySub('hold-ledger');
      assert.equal(hold.length, 1);
      assert.equal(hold[0].argv[0], expected());
      assert.equal(hold[0].options.cwd, r);

      await forwardOp.runForwardOp(inspectArgs(r), CTX, { execFile: spy.exec, roleCache });
      const inspect = spy.bySub('inspect');
      assert.equal(inspect.length, 1);
      assert.equal(inspect[0].argv[0], expected());
      assert.deepEqual(inspect[0].argv.slice(1, 3), ['inspect', 'jr-4f2a91']);
      assert.equal(inspect[0].options.cwd, r);

      await forwardOp.runForwardOp(importArgs(r), CTX, importDeps(spy, `${FROM}/jr-4f2a91`));
      const imp = spy.bySub('import');
      assert.equal(imp.length, 1);
      assert.equal(imp[0].argv[0], expected());
      assert.equal(imp[0].argv[imp[0].argv.indexOf('--repo') + 1], r);
      assert.equal(imp[0].options.cwd, r);
    });
  }

  test('the role read paid for by validateRepo is the same CLI for every later stage', async () => {
    const spy = launcher();
    const probe = await forwardOp.runForwardOp({ stage: 'probe', repo: noCore }, CTX, { execFile: spy.exec, roleCache: new Map() });
    assert.equal(probe.ok, true);
    assert.equal(spy.bySub('integrator')[0].argv[0], forwardOp.OWN_LAND_CLI);
  });
});

// ---------------------------------------------------------------------------------------------
// The structural guard: no fifth caller can build a CLI path of its own
// ---------------------------------------------------------------------------------------------

/** Balanced `[ … ]` starting at `src[i]` (which must be `[`), or `''`. */
function bracket(src, i) {
  if (src[i] !== '[') return '';
  let depth = 0;
  for (let j = i; j < src.length; j += 1) {
    if (src[j] === '[') depth += 1;
    else if (src[j] === ']') {
      depth -= 1;
      if (depth === 0) return src.slice(i, j + 1);
    }
  }
  return '';
}

/**
 * Every argv array handed to `runChild(…)` in `src` — the inline `runChild([ … ])` form AND the
 * `const argv = [ … ]; … runChild(argv, …)` form (the hold and import stages use the latter). The
 * function definition itself is skipped. Anything `runChild` is given that is neither an inline array
 * nor a `const <id> = [ … ]` binding fails loudly — that is the shape this guard exists to refuse.
 */
function argvExpressions(src) {
  const out = [];
  const re = /\brunChild\(/g;
  let match;
  while ((match = re.exec(src))) {
    if (src.slice(Math.max(0, match.index - 9), match.index) === 'function ') continue; // the definition
    let i = match.index + match[0].length;
    while (/\s/.test(src[i] || '')) i += 1;
    if (src[i] === '[') {
      out.push(bracket(src, i));
      continue;
    }
    const ident = /^[A-Za-z_$][\w$]*/.exec(src.slice(i));
    assert.ok(ident, `runChild argv at index ${match.index} is neither an array nor a binding`);
    const decl = src.lastIndexOf(`const ${ident[0]} =`, i);
    assert.ok(decl !== -1, `runChild(${ident[0]}) has no const binding`);
    out.push(bracket(src, src.indexOf('[', decl)));
  }
  return out;
}

describe('every child argv in forward-op.js resolves through landCliFor', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'lib', 'landing', 'forward-op.js'), 'utf8');

  test('the old inline resolver is gone', () => {
    assert.equal(/\blandCliIn\b/.test(src), false, 'landCliIn must not reappear');
  });

  test('exactly four child argv sites, each starting with `await landCliFor(`', () => {
    const argvs = argvExpressions(src);
    assert.equal(argvs.length, 4, 'role, hold, inspect and import are the four child argv sites');
    for (const expr of argvs) {
      assert.match(expr, /^\[\s*await landCliFor\(/, `this argv must go through landCliFor: ${expr.slice(0, 60)}`);
    }
  });

  test('the CLI path is spelled in exactly two places — the resolver and its constant', () => {
    const spelled = src.match(/'bin', 'land\.js'/g) || [];
    assert.equal(spelled.length, 2, 'only landCliFor\'s in-repo path and OWN_LAND_CLI may name bin/land.js');
  });

  test('the guard is SENSITIVE — a fifth caller that inlines a CLI path is refused', () => {
    // Simulate the regression the guard exists for: a caller building `<repo>/packages/ctm/bin/land.js`
    // inline instead of awaiting landCliFor. Both halves of the guard must catch it.
    const mutated = src.replace(
      "await landCliFor(repo, d), 'inspect'",
      "path.join(repo, 'packages', 'ctm', 'bin', 'land.js'), 'inspect'",
    );
    assert.notEqual(mutated, src, 'the fixture mutation must apply to today\'s source');
    assert.equal((mutated.match(/'bin', 'land\.js'/g) || []).length, 3, 'the spelled-path count now exceeds two');
    assert.throws(() => {
      for (const expr of argvExpressions(mutated)) assert.match(expr, /^\[\s*await landCliFor\(/);
    }, /must go through landCliFor|AssertionError/);
  });
});
