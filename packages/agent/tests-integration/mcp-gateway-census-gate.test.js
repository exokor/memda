'use strict';
// Fast contract boundary: repository-authored plugin fixtures and fake CLI safety.
// Actual Claude precedence/spawn suppression remains mandatory native qualification
// in tests-slow/mcp-gateway-survival-soak.test.js. Fakes do NOT prove it.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { runMcpList, registerNativeCensusTests, buildNativeCensusEnv } = require('../tests/helpers/mcp-census-harness');
const { applyPluginOverrides, revertPluginOverrides, discoverPluginProvidedServers } = require('../lib/mcp-gateway-migrate');
const { SHIM_DIR } = require('@memda/shared/sandbox-cli-env');

test('native census environment owns HOME and config without provisioning credentials', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-census-env-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const fixture = { fixtureRoot: root, claudeDir: path.join(root, '.claude') };
  fs.mkdirSync(fixture.claudeDir);
  fs.writeFileSync(path.join(fixture.claudeDir, 'settings.json'), '{}');
  const original = { ...process.env, HOME: '/not-the-fixture-home', GH_TOKEN: 'synthetic-credential' };
  const env = buildNativeCensusEnv(fixture, original);
  assert.equal(env.HOME, root, 'a native CLI must never fall back to the real account home');
  assert.equal(env.CLAUDE_CONFIG_DIR, fixture.claudeDir);
  assert.equal(env.GH_CONFIG_DIR, path.join(root, 'gh-disabled'));
  assert.equal(env.PATH.split(path.delimiter)[0], SHIM_DIR);
  assert.equal(env.BROWSER, path.join(SHIM_DIR, 'open'));
  assert.equal(Object.hasOwn(env, 'GH_TOKEN'), false);
  assert.equal(original.HOME, '/not-the-fixture-home', 'do not mutate the caller environment');
  assert.equal(fs.existsSync(path.join(root, 'gh-disabled')), false);
  assert.equal(fs.existsSync(path.join(fixture.claudeDir, '.credentials.json')), false);
  assert.deepEqual(fs.readdirSync(fixture.claudeDir), ['settings.json']);
});

test('native census registration is explicit and retains all three real CLI contracts', () => {
  const registrations = [];
  registerNativeCensusTests((name, ...rest) => registrations.push({ name, options: rest.length > 1 ? rest[0] : undefined, body: rest.at(-1) }));
  assert.deepEqual(registrations.map((row) => row.name), [
    'applyPluginOverrides suppresses the real stdio spawn (positive)',
    'NEGATIVE CONTROL — without applyPluginOverrides the stdio pair spawns',
    'plugin cache version churn does not break suppression',
  ]);
  for (const row of registrations) {
    assert.equal(typeof row.body, 'function');
    // No per-test cap below the file's hang guard: a slow host must not turn into a verdict.
    assert.equal(row.options?.timeout, undefined);
  }
});

test('census preflight refuses an unauthenticated CLI before any MCP list launch', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-census-auth-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const authWitness = path.join(root, 'auth-checked');
  const listWitness = path.join(root, 'mcp-started');
  const fake = path.join(root, 'claude');
  const source = '#!' + process.execPath + '\n' +
    "const fs = require('node:fs');\n" +
    "if (process.argv.slice(2).join(' ') === 'auth status --json') {\n" +
    '  fs.writeFileSync(' + JSON.stringify(authWitness) + ", 'checked');\n" +
    "  process.stdout.write(JSON.stringify({loggedIn:false}));\n" +
    "} else if (process.argv[2] === 'mcp') {\n" +
    '  fs.writeFileSync(' + JSON.stringify(listWitness) + ", 'started');\n" +
    "} else { process.exitCode = 2; }\n";
  fs.writeFileSync(fake, source, { mode: 0o755 });
  const env = { ...process.env, CLAUDE_CONFIG_DIR: path.join(root, '.claude') };
  let error;
  try { await runMcpList(env, root, { claudeBin: fake }); } catch (caught) { error = caught; }
  const authChecked = fs.existsSync(authWitness), listStarted = fs.existsSync(listWitness);
  t.diagnostic(JSON.stringify({ authChecked, listStarted }));
  assert.equal(listStarted, false, 'an unauthenticated CLI must never reach MCP startup');
  assert.equal(authChecked, true, 'the safe auth-status preflight must actually run');
  assert.equal(error?.code, 'sandbox_cli_unauthenticated');
  assert.equal(error?.reason, 'not_logged_in');
});

test('census tripwire refuses a login screen after authenticated preflight', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-census-tripwire-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const fake = path.join(root, 'claude');
  fs.writeFileSync(fake, '#!' + process.execPath + '\n' +
    "if (process.argv[2] === 'auth') process.stdout.write(JSON.stringify({loggedIn:true}));\n" +
    "else { process.stdout.write('Select login method:'); require('node:fs').watch(" +
    JSON.stringify(root) + ", () => {}); }\n", { mode: 0o755 });
  await assert.rejects(runMcpList({ ...process.env, HOME: root }, root, { claudeBin: fake }),
    (error) => {
      t.diagnostic(JSON.stringify({ code: error?.code, signalCode: error?.signalCode }));
      return error?.code === 'sandbox_cli_login_blocked';
    });
});


test('census authenticated fake reaches MCP list and completes with native close', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-census-success-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const fake = path.join(root, 'claude');
  fs.writeFileSync(fake, '#!' + process.execPath + '\n' +
    "if (process.argv[2] === 'auth') process.stdout.write(JSON.stringify({loggedIn:true}));\n" +
    "else process.stdout.write('census-probe-complete');\n", { mode: 0o755 });
  const result = await runMcpList({ ...process.env, HOME: root }, root, { claudeBin: fake });
  assert.equal(result.stdout, 'census-probe-complete');
  assert.equal(result.code, 0);
  assert.equal(result.signal, null);
  assert.equal(result.closed, true);
  assert.equal(result.timedOut, false);
});

test('failed observation is refused rather than interpreted as zero descendants', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-census-observation-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const fake = path.join(root, 'claude');
  fs.writeFileSync(fake, '#!' + process.execPath + '\n' +
    "if (process.argv[2] === 'auth') process.stdout.write(JSON.stringify({loggedIn:true}));\n" +
    "else process.stdin.resume();\n", { mode: 0o755 });
  await assert.rejects(runMcpList({ ...process.env, HOME: root }, root, {
    claudeBin: fake,
    psSnapshotImpl() { throw new Error('synthetic secret must not escape'); },
  }), (error) => error.code === 'mcp_census_observation_failed' &&
    !error.message.includes('synthetic secret'));
});

test('a post-preflight spawn failure still reaches native close and refuses evidence', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-census-spawn-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const fake = path.join(root, 'claude');
  fs.writeFileSync(fake, '#!' + process.execPath + '\n' +
    "require('node:fs').unlinkSync(__filename);\n" +
    "process.stdout.write(JSON.stringify({loggedIn:true}));\n", { mode: 0o755 });
  await assert.rejects(runMcpList({ ...process.env, HOME: root }, root, { claudeBin: fake }),
    (error) => error.code === 'mcp_census_spawn_failed');
});

test('production disable+shadow contract preserves neighbors, version churn and exact revert', async (t) => {
  for (const version of ['fixture-v1', 'fixture-v2']) {
    await t.test(version, async (t) => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-census-config-'));
      t.after(() => fs.rmSync(root, { recursive: true, force: true }));
      const claudeDir = path.join(root, '.claude');
      const plugins = path.join(claudeDir, 'plugins');
      fs.mkdirSync(plugins, { recursive: true });
      const installed = { version: 2, plugins: {} };
      const enabledPlugins = {};
      for (const name of ['context7', 'playwright']) {
        const pluginId = name + '@claude-plugins-official';
        const installPath = path.join(plugins, 'cache', name, version);
        fs.mkdirSync(installPath, { recursive: true });
        const definition = name === 'context7'
          ? { type: 'http', url: 'https://context7.invalid/mcp' }
          : { command: 'npx', args: ['-y', '@playwright/mcp@latest'] };
        fs.writeFileSync(path.join(installPath, '.mcp.json'), JSON.stringify({ [name]: definition }));
        installed.plugins[pluginId] = [{ scope: 'user', installPath, version }];
        enabledPlugins[pluginId] = true;
      }
      fs.writeFileSync(path.join(plugins, 'installed_plugins.json'), JSON.stringify(installed));
      fs.writeFileSync(path.join(claudeDir, 'settings.json'), JSON.stringify({ enabledPlugins }));
      const target = path.join(root, '.claude.json');
      const project = path.join(root, 'cwd');
      const neighbor = { type: 'http', url: 'https://neighbor.invalid/mcp' };
      const original = JSON.stringify({
        mcpServers: { neighbor },
        projects: { [project]: { disabledMcpServers: ['unrelated'] } },
      }, null, 2) + '\n';
      fs.writeFileSync(target, original);
      const discovered = discoverPluginProvidedServers({ homeDir: root });
      assert.deepEqual(discovered.filter((row) => row.managed).map((row) => row.name).sort(),
        ['context7', 'playwright']);
      const options = { homeDir: root, port: 1, lockDir: path.join(root, 'locks') };
      const applied = await applyPluginOverrides(options);
      assert.equal(applied.skipped.length, 0);
      const after = JSON.parse(fs.readFileSync(target, 'utf8'));
      assert.deepEqual(after.mcpServers.neighbor, neighbor);
      for (const name of ['context7', 'playwright']) {
        assert.deepEqual(after.mcpServers[name], {
          type: 'http', url: 'http://127.0.0.1:1/mcp/' + name,
        });
      }
      assert.deepEqual(after.projects[project].disabledMcpServers, [
        'unrelated', 'plugin:context7:context7', 'plugin:playwright:playwright',
      ]);
      const reapplied = await applyPluginOverrides(options);
      assert.deepEqual(reapplied.written, []);
      await revertPluginOverrides({ homeDir: root, lockDir: options.lockDir });
      assert.equal(fs.readFileSync(target, 'utf8'), original);
    });
  }
});
