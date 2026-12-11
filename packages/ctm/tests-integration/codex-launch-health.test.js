'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const test = require('node:test');

const health = require('../lib/codex-launch-health');
const { CODEX_TUI_NAMESPACE, EXCLUDED_KEY } = require('../lib/codex-tui-thread-tools');
const CODEX_TUI_EXCLUDED_PAIR = ['-c', `${EXCLUDED_KEY}=${JSON.stringify([CODEX_TUI_NAMESPACE])}`];
// The LEAD default splits the Memda waits onto a second `memda-wait` server, so a
// LEAD launch whose CODEX_HOME declares a `memda` entry emits the split fragment (the direct-only
// pair names `mcp__memda_wait`); with no entry the whole-namespace pair is the fallback.
const CODEX_LEAD_WAIT_TOOLS = ['memda_worker_wait', 'memda_landing_wait', 'memda_session_ask_wait'];
const CODEX_LEAD_WAIT_SPLIT_PAIRS = [
  '-c', `mcp_servers.memda.disabled_tools=${JSON.stringify(CODEX_LEAD_WAIT_TOOLS)}`,
  '-c', 'mcp_servers.memda-wait.command="node"',
  '-c', 'mcp_servers.memda-wait.args=[]',
  '-c', 'mcp_servers.memda-wait.env_vars=[]',
  '-c', `mcp_servers.memda-wait.enabled_tools=${JSON.stringify(CODEX_LEAD_WAIT_TOOLS)}`,
  '-c', 'mcp_servers.memda-wait.enabled=true',
];

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-codex-launch-health-'));
}

// A hermetic CODEX_HOME with the `memda` server the split clones (never a real ~/.codex).
function writeMemdaCodexHome(dir) {
  const codexHome = path.join(dir, '.codex');
  fs.mkdirSync(codexHome, { recursive: true });
  fs.writeFileSync(path.join(codexHome, 'config.toml'), '[mcp_servers."memda"]\ncommand = "node"\n');
  return codexHome;
}

function writeSkill(filePath, description) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, `---
name: twilio-enterprise-knowledge
description: >
  ${description}
---

# Body
`, 'utf8');
}

test('validateAndRepairCodexSkillCache shortens generated plugin descriptions safely', () => {
  const dir = makeTempDir();
  const skillPath = path.join(dir, '.codex', 'plugins', 'cache', 'openai-curated', 'twilio', 'skills', 'twilio-enterprise-knowledge', 'SKILL.md');
  const longDescription = Array.from({ length: 120 }, (_, i) => `sentence-${i}`).join(' ');
  writeSkill(skillPath, longDescription);

  const report = health.validateAndRepairCodexSkillCache({
    codexHome: path.join(dir, '.codex'),
    maxDescriptionLength: 80,
    repairTargetLength: 60,
  });

  assert.equal(report.scanned, 1);
  assert.equal(report.repaired.length, 1);
  assert.equal(report.invalid.length, 0);
  assert.ok(fs.existsSync(`${skillPath}.ctm-bak`));
  const next = fs.readFileSync(skillPath, 'utf8');
  assert.match(next, /^description: "/m);
  assert.ok(health._internals.parseSkillDescription(health._internals.parseSkillMd(next).frontmatter).length <= 80);
});

test('validateAndRepairCodexSkillCache also repairs staged plugin source descriptions', () => {
  const dir = makeTempDir();
  const codexHome = path.join(dir, '.codex');
  const activeSkill = path.join(codexHome, 'plugins', 'cache', 'openai-curated', 'twilio', 'skills', 'twilio-enterprise-knowledge', 'SKILL.md');
  const stagedSkill = path.join(codexHome, '.tmp', 'plugins', 'plugins', 'twilio-developer-kit', 'skills', 'twilio-enterprise-knowledge', 'SKILL.md');
  const longDescription = Array.from({ length: 120 }, (_, i) => `sentence-${i}`).join(' ');
  writeSkill(activeSkill, longDescription);
  writeSkill(stagedSkill, longDescription);

  const report = health.validateAndRepairCodexSkillCache({
    codexHome,
    maxDescriptionLength: 80,
    repairTargetLength: 60,
  });

  assert.equal(report.scanned, 2);
  assert.equal(report.repaired.length, 2);
  assert.equal(report.invalid.length, 0);
  for (const skillPath of [activeSkill, stagedSkill]) {
    const next = fs.readFileSync(skillPath, 'utf8');
    assert.match(next, /^description: "/m);
    assert.ok(health._internals.parseSkillDescription(health._internals.parseSkillMd(next).frontmatter).length <= 80);
  }
});

test('validateAndRepairCodexSkillCache reports unrepairable missing frontmatter', () => {
  const dir = makeTempDir();
  const skillPath = path.join(dir, '.codex', 'plugins', 'cache', 'bad', 'skills', 'missing-frontmatter', 'SKILL.md');
  fs.mkdirSync(path.dirname(skillPath), { recursive: true });
  fs.writeFileSync(skillPath, '# Missing frontmatter\n', 'utf8');

  const report = health.validateAndRepairCodexSkillCache({ codexHome: path.join(dir, '.codex') });

  assert.equal(report.scanned, 1);
  assert.equal(report.repaired.length, 0);
  assert.equal(report.invalid.length, 1);
  assert.equal(report.invalid[0].reason, 'missing_frontmatter');
});

test('prepareCodexLaunch does not throttle a later repair after skill repair is disabled', () => {
  const dir = makeTempDir();
  const projectDir = path.join(dir, 'repo');
  const codexDir = path.join(dir, '.codex');
  const skillPath = path.join(codexDir, 'plugins', 'cache', 'openai-curated', 'twilio', 'skills', 'twilio-enterprise-knowledge', 'SKILL.md');
  fs.mkdirSync(projectDir, { recursive: true });
  writeSkill(skillPath, Array.from({ length: 120 }, (_, i) => `sentence-${i}`).join(' '));
  health._internals._resetCodexLaunchHealthState();

  const disabled = health.prepareCodexLaunch({
    cmd: 'codex',
    args: ['resume', 'thread-id'],
    cwd: projectDir,
    codexHome: codexDir,
    env: { CTM_CODEX_SKILL_REPAIR: '0', CTM_CODEX_HTTP_TRANSPORT: '0' },
    now: 1000,
    minRepairIntervalMs: 5 * 60 * 1000,
  });
  assert.equal(disabled.skillReport.skipped, 'disabled_by_env');

  const repaired = health.prepareCodexLaunch({
    cmd: 'codex',
    args: ['resume', 'thread-id'],
    cwd: projectDir,
    codexHome: codexDir,
    env: { CTM_CODEX_HTTP_TRANSPORT: '0' },
    now: 1001,
    minRepairIntervalMs: 5 * 60 * 1000,
    maxDescriptionLength: 80,
    repairTargetLength: 60,
  });

  assert.equal(repaired.skillReport.scanned, 1);
  assert.equal(repaired.skillReport.repaired.length, 1);
  assert.ok(fs.existsSync(`${skillPath}.ctm-bak`));
  const next = fs.readFileSync(skillPath, 'utf8');
  assert.ok(health._internals.parseSkillDescription(health._internals.parseSkillMd(next).frontmatter).length <= 80);
});

test('prepareCodexLaunch repairs newly rebuilt plugin cache inside normal throttle window', () => {
  const dir = makeTempDir();
  const projectDir = path.join(dir, 'repo');
  const codexDir = path.join(dir, '.codex');
  const firstSkill = path.join(codexDir, 'plugins', 'cache', 'openai-curated', 'twilio', 'oldhash', 'skills', 'twilio-enterprise-knowledge', 'SKILL.md');
  const secondSkill = path.join(codexDir, 'plugins', 'cache', 'openai-curated', 'twilio', 'newhash', 'skills', 'twilio-enterprise-knowledge', 'SKILL.md');
  const longDescription = Array.from({ length: 120 }, (_, i) => `sentence-${i}`).join(' ');
  fs.mkdirSync(projectDir, { recursive: true });
  writeSkill(firstSkill, longDescription);
  health._internals._resetCodexLaunchHealthState();

  const first = health.prepareCodexLaunch({
    cmd: 'codex',
    args: ['resume', 'thread-id'],
    cwd: projectDir,
    codexHome: codexDir,
    env: { CTM_CODEX_HTTP_TRANSPORT: '0' },
    now: 1000,
    minRepairIntervalMs: 5 * 60 * 1000,
    maxDescriptionLength: 80,
    repairTargetLength: 60,
  });
  assert.equal(first.skillReport.repaired.length, 1);

  writeSkill(secondSkill, longDescription);
  const second = health.prepareCodexLaunch({
    cmd: 'codex',
    args: ['resume', 'thread-id'],
    cwd: projectDir,
    codexHome: codexDir,
    env: { CTM_CODEX_HTTP_TRANSPORT: '0' },
    now: 1100,
    minRepairIntervalMs: 5 * 60 * 1000,
    maxDescriptionLength: 80,
    repairTargetLength: 60,
  });

  assert.equal(second.skillReport.repaired.length, 1);
  assert.match(second.skillReport.repaired[0].filePath, /newhash/);
  const next = fs.readFileSync(secondSkill, 'utf8');
  assert.ok(health._internals.parseSkillDescription(health._internals.parseSkillMd(next).frontmatter).length <= 80);
});

test('prepareCodexLaunch repairs same-path plugin rewrites inside normal throttle window', async () => {
  const dir = makeTempDir();
  const projectDir = path.join(dir, 'repo');
  const codexDir = path.join(dir, '.codex');
  const skillPath = path.join(codexDir, 'plugins', 'cache', 'openai-curated', 'twilio', 'samehash', 'skills', 'twilio-enterprise-knowledge', 'SKILL.md');
  const longDescription = Array.from({ length: 120 }, (_, i) => `sentence-${i}`).join(' ');
  fs.mkdirSync(projectDir, { recursive: true });
  writeSkill(skillPath, longDescription);
  health._internals._resetCodexLaunchHealthState();

  const first = health.prepareCodexLaunch({
    cmd: 'codex',
    args: ['resume', 'thread-id'],
    cwd: projectDir,
    codexHome: codexDir,
    env: { CTM_CODEX_HTTP_TRANSPORT: '0' },
    now: 1000,
    minRepairIntervalMs: 5 * 60 * 1000,
    maxDescriptionLength: 80,
    repairTargetLength: 60,
  });
  assert.equal(first.skillReport.repaired.length, 1);

  await new Promise(resolve => setTimeout(resolve, 5));
  writeSkill(skillPath, longDescription);
  const second = health.prepareCodexLaunch({
    cmd: 'codex',
    args: ['resume', 'thread-id'],
    cwd: projectDir,
    codexHome: codexDir,
    env: { CTM_CODEX_HTTP_TRANSPORT: '0' },
    now: 1100,
    minRepairIntervalMs: 5 * 60 * 1000,
    maxDescriptionLength: 80,
    repairTargetLength: 60,
  });

  assert.equal(second.skillReport.repaired.length, 1);
  assert.equal(second.skillReport.repaired[0].filePath, skillPath);
});

test('prepareCodexLaunch retries repairable skill-cache failures on a short interval', { skip: process.platform === 'win32' || (process.getuid && process.getuid() === 0) }, () => {
  const dir = makeTempDir();
  const projectDir = path.join(dir, 'repo');
  const codexDir = path.join(dir, '.codex');
  const skillPath = path.join(codexDir, 'plugins', 'cache', 'openai-curated', 'twilio', 'skills', 'twilio-enterprise-knowledge', 'SKILL.md');
  const skillDir = path.dirname(skillPath);
  fs.mkdirSync(projectDir, { recursive: true });
  writeSkill(skillPath, Array.from({ length: 120 }, (_, i) => `sentence-${i}`).join(' '));
  health._internals._resetCodexLaunchHealthState();

  try {
    fs.chmodSync(skillDir, 0o500);
    const failed = health.prepareCodexLaunch({
      cmd: 'codex',
      args: ['resume', 'thread-id'],
      cwd: projectDir,
      codexHome: codexDir,
      env: { CTM_CODEX_HTTP_TRANSPORT: '0' },
      now: 2000,
      minRepairIntervalMs: 5 * 60 * 1000,
      repairFailureRetryIntervalMs: 100,
      maxDescriptionLength: 80,
      repairTargetLength: 60,
    });
    assert.equal(failed.skillReport.invalid.length, 1);
    assert.equal(failed.skillReport.invalid[0].reason, 'repair_failed');

    const throttled = health.prepareCodexLaunch({
      cmd: 'codex',
      args: ['resume', 'thread-id'],
      cwd: projectDir,
      codexHome: codexDir,
      env: { CTM_CODEX_HTTP_TRANSPORT: '0' },
      now: 2050,
      minRepairIntervalMs: 5 * 60 * 1000,
      repairFailureRetryIntervalMs: 100,
      maxDescriptionLength: 80,
      repairTargetLength: 60,
    });
    assert.equal(throttled.skillReport, null);
  } finally {
    fs.chmodSync(skillDir, 0o700);
  }

  const repaired = health.prepareCodexLaunch({
    cmd: 'codex',
    args: ['resume', 'thread-id'],
    cwd: projectDir,
    codexHome: codexDir,
    env: { CTM_CODEX_HTTP_TRANSPORT: '0' },
    now: 2101,
    minRepairIntervalMs: 5 * 60 * 1000,
    repairFailureRetryIntervalMs: 100,
    maxDescriptionLength: 80,
    repairTargetLength: 60,
  });
  assert.equal(repaired.skillReport.repaired.length, 1);
});

test('parseCodexMcpServers handles quoted and dotted MCP sections', () => {
  const servers = health.parseCodexMcpServers(`
[mcp_servers.slack]
url = "https://mcp.slack.com/mcp"

[mcp_servers."metrics-mcp"]
url = "https://example.test/mcp"
bearer_token_env_var = "METRICS_MCP_TOKEN"

[mcp_servers."metrics-mcp".http_headers]
Authorization = "Bearer redacted"

[mcp_servers."memda"]
command = "/usr/bin/node"
args = ["/tmp/memda.js"]
enabled = true
`);

  const byName = new Map(servers.map((server) => [server.name, server]));
  assert.equal(byName.get('slack').transport, 'http');
  assert.equal(byName.get('metrics-mcp').hasHttpHeaders, true);
  assert.equal(byName.get('metrics-mcp').bearerTokenEnvVar, 'METRICS_MCP_TOKEN');
  assert.equal(byName.get('memda').transport, 'stdio');
  assert.deepEqual(byName.get('memda').args, ['/tmp/memda.js']);
});

test('missing required MCP bearer env disables only optional remote MCPs for a launch', () => {
  const dir = makeTempDir();
  const codexDir = path.join(dir, '.codex');
  fs.mkdirSync(codexDir, { recursive: true });
  fs.writeFileSync(path.join(codexDir, 'config.toml'), `
[mcp_servers.slack]
url = "https://mcp.slack.com/mcp"
bearer_token_env_var = "SLACK_MCP_TOKEN"

[mcp_servers.github]
url = "https://api.githubcopilot.com/mcp/"
bearer_token_env_var = "GITHUB_PERSONAL_ACCESS_TOKEN"

[mcp_servers."memda"]
command = "/usr/bin/node"
args = ["/tmp/memda.js"]
enabled = true
`, 'utf8');

  const result = health.applyMissingMcpEnvOverrides(['resume', 'thread-id'], {
    codexHome: codexDir,
    env: { GITHUB_PERSONAL_ACCESS_TOKEN: 'present' },
  });

  assert.deepEqual(result.disabled, [{ server: 'slack', reason: 'missing_env', env: 'SLACK_MCP_TOKEN' }]);
  assert.ok(result.args.includes('mcp_servers.slack.enabled=false'));
  assert.ok(!result.args.some(arg => String(arg).includes('github.enabled=false')));
  assert.ok(!result.args.some(arg => String(arg).includes('memda.enabled=false')));
  assert.deepEqual(result.args.slice(-2), ['resume', 'thread-id']);
});

test('extractCodexMcpFailures classifies missing MCP env vars', () => {
  const failures = health.extractCodexMcpFailures(
    "MCP client for `slack` failed to start: MCP startup failed: Environment variable SLACK_MCP_TOKEN for MCP server 'slack' is not set"
  );

  assert.deepEqual(failures.map(f => ({ server: f.server, reason: f.reason })), [
    { server: 'slack', reason: 'missing_env' },
  ]);
});

test('extractCodexMcpFailures prefilter: MCP-free output returns [] (no false positives)', () => {
  // The cheap /mcp/i prefilter must not change the result for ordinary output that has no MCP token.
  assert.deepEqual(health.extractCodexMcpFailures('Reading files...\n\x1b[32m✓\x1b[0m done\n> next prompt'), []);
  assert.deepEqual(health.extractCodexMcpFailures(''), []);
  assert.deepEqual(health.extractCodexMcpFailures(null), []);
});

test('extractCodexMcpFailures prefilter: still detects a not-logged-in failure (regression) + case-insensitive', () => {
  const upper = health.extractCodexMcpFailures('The github MCP server is not logged in. Run codex login.');
  assert.deepEqual(upper.map(f => ({ server: f.server, reason: f.reason })), [{ server: 'github', reason: 'not_logged_in' }]);
  // lowercase "mcp" must survive the prefilter (regexes are case-insensitive) — the token still gates in.
  const lower = health.extractCodexMcpFailures('The github mcp server is not logged in.');
  assert.equal(lower.length, 1);
  assert.equal(lower[0].reason, 'not_logged_in');
});

test('learned auth failures disable only optional remote MCPs for a launch', () => {
  const dir = makeTempDir();
  const codexDir = path.join(dir, '.codex');
  fs.mkdirSync(codexDir, { recursive: true });
  fs.writeFileSync(path.join(codexDir, 'config.toml'), `
[mcp_servers.slack]
url = "https://mcp.slack.com/mcp"

[mcp_servers."metrics-mcp"]
url = "https://example.test/mcp"

[mcp_servers."memda"]
command = "/usr/bin/node"
args = ["/tmp/memda.js"]
enabled = true
`, 'utf8');

  const settings = {};
  const dbModule = {
    getSetting(key, fallback) { return Object.prototype.hasOwnProperty.call(settings, key) ? settings[key] : fallback; },
    setSetting(key, value) { settings[key] = value; },
  };
  health.recordCodexMcpFailuresFromOutput('The slack MCP server is not logged in. Run `codex mcp login slack`.', {
    dbModule,
    now: 1000,
  });
  const fakeApiKey = `sk-${'test-redacted-secret-1234567890'}`;
  health.recordCodexMcpFailuresFromOutput(`MCP client for \`metrics-mcp\` failed to start: OAuth token refresh failed: Bearer ${fakeApiKey} Token request failed.`, {
    dbModule,
    now: 1000,
  });
  health.recordCodexMcpFailuresFromOutput('MCP client for `memda` failed to start: connection closed.', {
    dbModule,
    now: 1000,
  });

  const result = health.applyLearnedMcpFailureOverrides(['resume', 'thread-id'], {
    codexHome: codexDir,
    dbModule,
    now: 2000,
  });

  assert.deepEqual(result.disabled.map(item => item.server).sort(), ['metrics-mcp', 'slack']);
  assert.ok(!settings[health.MCP_FAILURE_SETTING]['metrics-mcp'].sample.includes('test-redacted-secret'));
  assert.ok(result.args.includes('mcp_servers.slack.enabled=false'));
  assert.ok(result.args.includes('mcp_servers.metrics-mcp.enabled=false'));
  assert.ok(!result.args.some(arg => String(arg).includes('memda.enabled=false')));
  assert.deepEqual(result.args.slice(-2), ['resume', 'thread-id']);
});

test('prepareCodexLaunch adds an exact project trust override for CTM-started Codex sessions', () => {
  const dir = makeTempDir();
  const projectDir = path.join(dir, 'project with spaces');
  fs.mkdirSync(projectDir, { recursive: true });
  health._internals._resetCodexLaunchHealthState();

  const result = health.prepareCodexLaunch({
    cmd: '/opt/homebrew/bin/codex',
    args: ['resume', 'thread-id'],
    cwd: projectDir,
    codexHome: writeMemdaCodexHome(dir),
    env: { CTM_CODEX_SKILL_REPAIR: '0', CTM_CODEX_HTTP_TRANSPORT: '0' },
    now: 1000,
    minRepairIntervalMs: 0,
  });

  // Every Codex LEAD launch carries the WAIT-split direct-only pair first, then
  // the codex_tui exclusion, then the split fragment (memda hides the waits; memda-wait clones them).
  // The update-check pair rides right
  // behind the codex_tui exclusion pair + the split fragment.
  assert.deepEqual(result.args.slice(0, 22), [
    ...health.CODEX_LEAD_WAIT_DIRECT_ARGS,
    ...CODEX_TUI_EXCLUDED_PAIR,
    ...CODEX_LEAD_WAIT_SPLIT_PAIRS,
    '-c',
    'check_for_update_on_startup=false',
    '-c',
    health._internals.codexProjectTrustConfigArg(projectDir),
    'resume',
    'thread-id',
  ]);
  assert.equal(result.leadDirectReport.added, true);
  assert.equal(result.leadDirectReport.mode, 'wait-split');
  assert.equal(result.projectTrustReport.added, true);
  assert.equal(result.projectTrustReport.projectPath, projectDir);
});

test('prepareCodexLaunch keeps today\'s whole-namespace argv when CTM_CODEX_LEAD_WAIT_SPLIT=0', () => {
  const dir = makeTempDir();
  const projectDir = path.join(dir, 'project with spaces');
  fs.mkdirSync(projectDir, { recursive: true });
  health._internals._resetCodexLaunchHealthState();

  const result = health.prepareCodexLaunch({
    cmd: 'codex',
    args: ['resume', 'thread-id'],
    cwd: projectDir,
    codexHome: writeMemdaCodexHome(dir),
    env: { CTM_CODEX_SKILL_REPAIR: '0', CTM_CODEX_HTTP_TRANSPORT: '0', CTM_CODEX_LEAD_WAIT_SPLIT: '0' },
    now: 1000,
    minRepairIntervalMs: 0,
  });

  assert.equal(result.leadDirectReport.mode, 'whole-namespace');
  assert.equal(result.leadDirectReport.skipped, 'flag_off');
  assert.deepEqual(result.args.slice(0, 10), [
    ...health.CODEX_LEAD_DIRECT_TOOL_ARGS,
    ...CODEX_TUI_EXCLUDED_PAIR,
    '-c',
    'check_for_update_on_startup=false',
    '-c',
    health._internals.codexProjectTrustConfigArg(projectDir),
    'resume',
    'thread-id',
  ]);
  assert.equal(result.args.some((arg) => String(arg).includes('memda-wait')), false);
});

test('prepareCodexLaunch does not duplicate an explicit project trust override', () => {
  const dir = makeTempDir();
  const projectDir = path.join(dir, 'repo');
  fs.mkdirSync(projectDir, { recursive: true });
  const trustArg = health._internals.codexProjectTrustConfigArg(projectDir);
  health._internals._resetCodexLaunchHealthState();

  const result = health.prepareCodexLaunch({
    cmd: 'codex',
    args: ['-c', trustArg, 'resume', 'thread-id'],
    cwd: projectDir,
    codexHome: writeMemdaCodexHome(dir),
    env: { CTM_CODEX_SKILL_REPAIR: '0', CTM_CODEX_HTTP_TRANSPORT: '0' },
    now: 1000,
    minRepairIntervalMs: 0,
  });

  assert.deepEqual(result.args, [
    ...health.CODEX_LEAD_WAIT_DIRECT_ARGS, ...CODEX_TUI_EXCLUDED_PAIR, ...CODEX_LEAD_WAIT_SPLIT_PAIRS,
    '-c', 'check_for_update_on_startup=false', '-c', trustArg, 'resume', 'thread-id',
  ]);
  assert.equal(result.projectTrustReport.skipped, 'already_configured');
});

test('prepareCodexLaunch can disable project trust override with env', () => {
  const dir = makeTempDir();
  const projectDir = path.join(dir, 'repo');
  fs.mkdirSync(projectDir, { recursive: true });
  health._internals._resetCodexLaunchHealthState();

  const result = health.prepareCodexLaunch({
    cmd: 'codex',
    args: ['resume', 'thread-id'],
    cwd: projectDir,
    codexHome: writeMemdaCodexHome(dir),
    env: { CTM_CODEX_SKILL_REPAIR: '0', CTM_CODEX_PROJECT_TRUST: '0', CTM_CODEX_HTTP_TRANSPORT: '0' },
    now: 1000,
    minRepairIntervalMs: 0,
  });

  assert.deepEqual(result.args, [
    ...health.CODEX_LEAD_WAIT_DIRECT_ARGS, ...CODEX_TUI_EXCLUDED_PAIR, ...CODEX_LEAD_WAIT_SPLIT_PAIRS,
    '-c', 'check_for_update_on_startup=false', 'resume', 'thread-id',
  ]);
  assert.equal(result.projectTrustReport.skipped, 'disabled_by_env');
});

test('prepareCodexLaunch does not force API-provider transport for CTM-started Codex sessions by default', () => {
  const dir = makeTempDir();
  const projectDir = path.join(dir, 'repo');
  fs.mkdirSync(projectDir, { recursive: true });
  health._internals._resetCodexLaunchHealthState();

  const result = health.prepareCodexLaunch({
    cmd: 'codex',
    args: ['resume', 'thread-id'],
    cwd: projectDir,
    codexHome: path.join(dir, '.codex'),
    env: { CTM_CODEX_SKILL_REPAIR: '0' },
    now: 1000,
    minRepairIntervalMs: 0,
  });

  assert.equal(result.transportReport.added, false);
  assert.equal(result.transportReport.skipped, 'disabled_by_default');
  assert.ok(!result.args.some(arg => String(arg).includes('ctm-openai-https')));
  assert.deepEqual(result.args.slice(-2), ['resume', 'thread-id']);
});

test('prepareCodexLaunch can opt into the HTTPS OpenAI provider override', () => {
  const dir = makeTempDir();
  const projectDir = path.join(dir, 'repo');
  fs.mkdirSync(projectDir, { recursive: true });
  health._internals._resetCodexLaunchHealthState();

  const result = health.prepareCodexLaunch({
    cmd: 'codex',
    args: ['resume', 'thread-id'],
    cwd: projectDir,
    codexHome: path.join(dir, '.codex'),
    env: { CTM_CODEX_SKILL_REPAIR: '0', CTM_CODEX_HTTP_TRANSPORT: '1' },
    now: 1000,
    minRepairIntervalMs: 0,
  });

  assert.equal(result.transportReport.added, true);
  assert.equal(result.transportReport.providerId, 'ctm-openai-https');
  assert.ok(result.args.includes('model_provider="ctm-openai-https"'));
  assert.ok(result.args.includes('model_providers.ctm-openai-https.supports_websockets=false'));
  assert.ok(result.args.includes('model_providers.ctm-openai-https.requires_openai_auth=true'));
  assert.deepEqual(result.args.slice(-2), ['resume', 'thread-id']);
});

test('prepareCodexLaunch respects explicit Codex model provider overrides', () => {
  const dir = makeTempDir();
  const projectDir = path.join(dir, 'repo');
  fs.mkdirSync(projectDir, { recursive: true });
  const providerArg = 'model_provider="custom-provider"';
  health._internals._resetCodexLaunchHealthState();

  const result = health.prepareCodexLaunch({
    cmd: 'codex',
    args: ['-c', providerArg, 'resume', 'thread-id'],
    cwd: projectDir,
    codexHome: path.join(dir, '.codex'),
    env: { CTM_CODEX_SKILL_REPAIR: '0', CTM_CODEX_HTTP_TRANSPORT: '1' },
    now: 1000,
    minRepairIntervalMs: 0,
  });

  assert.equal(result.transportReport.skipped, 'already_configured');
  assert.ok(result.args.includes(providerArg));
  assert.ok(!result.args.some(arg => String(arg).includes('ctm-openai-https')));
});

test('prepareCodexLaunch treats false HTTPS transport env values as disabled', () => {
  const dir = makeTempDir();
  const projectDir = path.join(dir, 'repo');
  fs.mkdirSync(projectDir, { recursive: true });
  health._internals._resetCodexLaunchHealthState();

  const result = health.prepareCodexLaunch({
    cmd: 'codex',
    args: ['resume', 'thread-id'],
    cwd: projectDir,
    codexHome: path.join(dir, '.codex'),
    env: { CTM_CODEX_SKILL_REPAIR: '0', CTM_CODEX_HTTP_TRANSPORT: '0' },
    now: 1000,
    minRepairIntervalMs: 0,
  });

  assert.equal(result.transportReport.skipped, 'disabled_by_default');
  assert.ok(!result.args.some(arg => String(arg).includes('ctm-openai-https')));
  assert.deepEqual(result.args.slice(-2), ['resume', 'thread-id']);
});

// codexWorkerProviderArgs() emits the arg list for a Codex worker, and — since
// argsContainCodexModelProviderOverride() already makes applyCodexHttpTransportOverride()
// skip when a model_provider override is present — putting the worker args BEFORE the
// HTTPS-transport injector must make it add nothing.
test('codexWorkerProviderArgs emits the ctm-worker provider args', () => {
  const args = health.codexWorkerProviderArgs({ proxyPort: 3459, alias: 'anthropic-oauth', model: 'claude-sonnet-5' });
  assert.ok(args.includes('model_provider="ctm-worker"'));
  assert.ok(args.includes('model_providers.ctm-worker.name="ctm-worker"'));
  assert.ok(args.includes('model_providers.ctm-worker.base_url="http://127.0.0.1:3459/r/anthropic-oauth/v1"'));
  assert.ok(args.includes('model_providers.ctm-worker.wire_api="responses"'));
  assert.ok(args.includes('model_providers.ctm-worker.env_key="CTM_WORKER_TOKEN"'));
  assert.ok(args.includes('model_providers.ctm-worker.requires_openai_auth=false'));
  assert.ok(args.includes('approval_policy="never"'));
  assert.deepEqual(args.slice(-2), ['-m', 'claude-sonnet-5']);
});

test('codexWorkerProviderArgs throws without proxyPort or alias', () => {
  assert.throws(() => health.codexWorkerProviderArgs({ alias: 'x' }), TypeError);
  assert.throws(() => health.codexWorkerProviderArgs({ proxyPort: 3459 }), TypeError);
});

test('argsContainCodexModelProviderOverride makes the HTTPS-transport injector add nothing when worker args are present', () => {
  const dir = makeTempDir();
  const projectDir = path.join(dir, 'repo');
  fs.mkdirSync(projectDir, { recursive: true });
  health._internals._resetCodexLaunchHealthState();

  const workerArgs = health.codexWorkerProviderArgs({ proxyPort: 3459, alias: 'test-route', model: 'gpt-5' });
  assert.equal(health._internals.argsContainCodexModelProviderOverride(workerArgs), true);

  const result = health.prepareCodexLaunch({
    cmd: 'codex',
    args: [...workerArgs, 'exec', '--skip-git-repo-check'],
    cwd: projectDir,
    codexHome: path.join(dir, '.codex'),
    env: { CTM_CODEX_SKILL_REPAIR: '0', CTM_CODEX_HTTP_TRANSPORT: '1' },
    now: 1000,
    minRepairIntervalMs: 0,
  });

  assert.equal(result.transportReport.skipped, 'already_configured');
  assert.ok(!result.args.some(arg => String(arg).includes('ctm-openai-https')));
  assert.ok(result.args.includes('model_provider="ctm-worker"'));
});

// ---------------------------------------------------------------------------
//
// The regression the old tests could not see: they asserted the ARGV STRING, never Codex's
// interpretation of it. Codex splits a `-c` key on every `.` with no quote handling
// (codex-rs/config/src/overrides.rs:22), so the old dotted spelling produced junk keys for any
// path containing a dot — i.e. every `.claude/worktrees/<name>` — and Codex >= 0.166 reports it
// as "ignoring 1 unrecognized configuration setting". The emitter now writes the whole payload on
// the VALUE side, which Codex parses with a real TOML parser.
// ---------------------------------------------------------------------------

// A JS port of Codex's own key split, so the assertion below is about Codex's reading of the
// argument and not about the string CTM happens to print.
function codexSplitConfigKey(arg) {
  return String(arg).split('=')[0].split('.');
}

test('the emitted project-trust argument survives Codex\'s own `-c` key split for a dotted path', () => {
  const emitted = health._internals.codexProjectTrustConfigArg('/a/.claude/b');
  assert.equal(emitted, 'projects={"/a/.claude/b"={trust_level="trusted"}}');
  assert.deepEqual(codexSplitConfigKey(emitted), ['projects']);
  // The whole payload is on the value side; the KEY half is the bare `projects` table name.
  assert.equal(emitted.slice(0, 'projects='.length), 'projects=');
  assert.ok(emitted.endsWith('={trust_level="trusted"}}'));
});

test('a path carrying a quote and a backslash is JSON-escaped on the value side (TOML basic-string escaping)', () => {
  const weird = path.join(os.tmpdir(), 'ctm-q"uote', 'back\\slash', 'proj.dot');
  const emitted = health._internals.codexProjectTrustConfigArg(weird);
  // No TOML reader ships in this repo (no smol-toml / @iarna/toml / toml in node_modules), so
  // assert the exact escaped string. JSON.stringify's escapes for `"`, `\` and the control
  // characters are a subset of TOML basic-string escapes, and the repo's own TOML scalar reader
  // (lib/codex-launch-health.js's parseTomlScalar) parses that literal via JSON.parse — so a
  // JSON-escaped path is a valid TOML basic string by construction.
  assert.equal(emitted, `projects={${JSON.stringify(weird)}={trust_level="trusted"}}`);
  const quoted = emitted.slice('projects={'.length, emitted.lastIndexOf('={trust_level='));
  assert.equal(JSON.parse(quoted), weird, 'the quoted literal must round-trip to the exact path');
  assert.deepEqual(codexSplitConfigKey(emitted), ['projects']);
});

test('an args list already carrying EITHER spelling for the path is left unchanged', () => {
  const dir = makeTempDir();
  const projectDir = path.join(dir, 'repo');
  fs.mkdirSync(projectDir, { recursive: true });
  const inlineArg = health._internals.codexProjectTrustConfigArg(projectDir);
  const legacyArg = `projects.${JSON.stringify(path.resolve(projectDir))}.trust_level="trusted"`;

  for (const [label, existing] of [['new inline-table form', inlineArg], ['legacy dotted form', legacyArg]]) {
    const report = health._internals.applyProjectTrustOverride(['resume', 'thread-id'], {
      cwd: projectDir,
      env: { CTM_CODEX_PROJECT_TRUST: '1' },
    });
    assert.equal(report.added, true, `${label}: sanity — the override is added when absent`);

    const withExisting = health._internals.applyProjectTrustOverride(['-c', existing, 'resume', 'thread-id'], {
      cwd: projectDir,
      env: { CTM_CODEX_PROJECT_TRUST: '1' },
    });
    assert.equal(withExisting.skipped, 'already_configured', `${label}: must not be doubled`);
    assert.deepEqual(withExisting.args, ['-c', existing, 'resume', 'thread-id']);
    assert.equal(health._internals.argsContainProjectTrustOverride(['-c', existing], projectDir), true, label);
  }

  // A DIFFERENT path's override is not the same project and must not suppress this one.
  assert.equal(health._internals.argsContainProjectTrustOverride(['-c', health._internals.codexProjectTrustConfigArg(path.join(dir, 'other'))], projectDir), false);
});

test('wiring: prepareCodexLaunch reports noDaemonReport and gates --no-daemon on a known version', () => {
  const dir = makeTempDir();
  const projectDir = path.join(dir, 'repo');
  fs.mkdirSync(projectDir, { recursive: true });
  health._internals._resetCodexLaunchHealthState();

  const base = {
    cmd: '/opt/homebrew/bin/codex',
    args: ['resume', 'thread-id'],
    cwd: projectDir,
    codexHome: path.join(dir, '.codex'),
    env: { CTM_CODEX_SKILL_REPAIR: '0', CTM_CODEX_HTTP_TRANSPORT: '0' },
    now: 1000,
    minRepairIntervalMs: 0,
  };

  const known = health.prepareCodexLaunch({ ...base, codexVersion: '0.167.0' });
  assert.equal(known.noDaemonReport.added, true);
  // --no-daemon is a ROOT option, so what matters is that it precedes the subcommand (it lands
  // right after the project-trust step, and the lead-direct pair is prepended ahead of it
  // by the next step). The pure function's own contract — `args[0] === '--no-daemon'` — is
  // asserted in tests/codex-launch-no-daemon.test.js.
  assert.equal(known.args[known.args.indexOf('--no-daemon') + 1], '-c');
  assert.ok(known.args.indexOf('--no-daemon') < known.args.indexOf('resume'));
  assert.equal(known.args.filter((arg) => arg === '--no-daemon').length, 1);
  assert.deepEqual(known.args.slice(-2), ['resume', 'thread-id']);

  // No version on the options at all (a caller that did not probe) is unknown -> no flag, and the
  // launch is otherwise exactly what it was before.
  const unknown = health.prepareCodexLaunch({ ...base, args: ['resume', 'thread-id'] });
  assert.equal(unknown.noDaemonReport.skipped, 'version_unknown');
  assert.ok(!unknown.args.includes('--no-daemon'));
  assert.deepEqual(unknown.args, health.prepareCodexLaunch({ ...base, args: ['resume', 'thread-id'], codexVersion: '0.155.0' }).args);
});
