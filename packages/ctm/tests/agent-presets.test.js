// Unit tests for lib/agent-presets.js — agent detection + OTEL env synthesis.

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  detectPresetId,
  buildTelemetryEnv,
  sanitizeInheritedAgentEnv,
  claudeRendererEnv,
  readClaudeUserSettings,
  buildClaudeRendererLaunchEnv,
  WORKER_STRIPPED_SECRET_KEYS,
} = require('../lib/agent-presets');

test('detectPresetId — recognized agents', () => {
  assert.strictEqual(detectPresetId('claude'), 'claude-code');
  assert.strictEqual(detectPresetId('claude --resume abc-def'), 'claude-code');
  assert.strictEqual(detectPresetId('/usr/local/bin/claude'), 'claude-code');
  assert.strictEqual(detectPresetId('codex'), 'codex');
  assert.strictEqual(detectPresetId('codex resume xyz'), 'codex');
  assert.strictEqual(detectPresetId('gemini'), 'gemini-cli');
  assert.strictEqual(detectPresetId('gemini --resume 123'), 'gemini-cli');
  assert.strictEqual(detectPresetId('opencode'), 'opencode');
  assert.strictEqual(detectPresetId('/opt/homebrew/bin/opencode --model zai/glm-5.2'), 'opencode');
  assert.strictEqual(detectPresetId('cursor-agent'), 'cursor');
  assert.strictEqual(detectPresetId('/Users/example-me/.local/bin/cursor-agent --resume'), 'cursor');
});

test('detectPresetId — unknown / shell returns null', () => {
  assert.strictEqual(detectPresetId('/bin/zsh'), null);
  assert.strictEqual(detectPresetId('/bin/bash'), null);
  assert.strictEqual(detectPresetId(''), null);
  assert.strictEqual(detectPresetId(null), null);
  assert.strictEqual(detectPresetId(undefined), null);
});

test('buildTelemetryEnv — Claude sets OTEL + CTM_SESSION_ID', () => {
  const env = buildTelemetryEnv('sess-123', 'claude', 4000);
  assert.strictEqual(env.CTM_SESSION_ID, 'sess-123');
  assert.strictEqual(env.CTM_PORT, '4000');
  assert.strictEqual(env.CLAUDE_CODE_ENABLE_TELEMETRY, '1');
  assert.strictEqual(env.OTEL_LOGS_EXPORTER, 'otlp');
  assert.strictEqual(env.OTEL_EXPORTER_OTLP_ENDPOINT, 'http://localhost:4000');
  assert.match(env.OTEL_RESOURCE_ATTRIBUTES, /ctm\.session_id=sess-123/);
});

test('buildTelemetryEnv — Codex sets OTEL without the Claude-specific toggle', () => {
  const env = buildTelemetryEnv('sess-codex', 'codex', 4321);
  assert.strictEqual(env.CTM_SESSION_ID, 'sess-codex');
  assert.strictEqual(env.OTEL_EXPORTER_OTLP_ENDPOINT, 'http://localhost:4321');
  assert.strictEqual(env.CLAUDE_CODE_ENABLE_TELEMETRY, undefined);
  assert.match(env.OTEL_RESOURCE_ATTRIBUTES, /ctm\.session_id=sess-codex/);
});

test('buildTelemetryEnv — Gemini omits OTEL exporter env but scopes resource attributes', () => {
  const env = buildTelemetryEnv('sess-gem', 'gemini', 4000);
  assert.strictEqual(env.CTM_SESSION_ID, 'sess-gem');
  assert.strictEqual(env.CTM_PORT, '4000');
  assert.strictEqual(env.OTEL_LOGS_EXPORTER, undefined);
  assert.strictEqual(env.OTEL_EXPORTER_OTLP_ENDPOINT, undefined);
  assert.strictEqual(env.OTEL_RESOURCE_ATTRIBUTES, 'ctm.session_id=sess-gem');
});

test('buildTelemetryEnv — Cursor gets CTM identity without speculative hook env', () => {
  const env = buildTelemetryEnv('sess-cursor', 'cursor-agent', 4000);
  assert.strictEqual(env.CTM_SESSION_ID, 'sess-cursor');
  assert.strictEqual(env.CTM_PORT, '4000');
  assert.strictEqual(env.OTEL_LOGS_EXPORTER, undefined);
  assert.strictEqual(env.OTEL_EXPORTER_OTLP_ENDPOINT, undefined);
  assert.strictEqual(env.OTEL_RESOURCE_ATTRIBUTES, 'ctm.session_id=sess-cursor');
});

test('buildTelemetryEnv — OpenCode gets CTM identity without speculative hook env', () => {
  const env = buildTelemetryEnv('sess-opencode', 'opencode', 4000);
  assert.strictEqual(env.CTM_SESSION_ID, 'sess-opencode');
  assert.strictEqual(env.CTM_PORT, '4000');
  assert.strictEqual(env.OTEL_LOGS_EXPORTER, undefined);
  assert.strictEqual(env.OTEL_EXPORTER_OTLP_ENDPOINT, undefined);
  assert.strictEqual(env.OTEL_RESOURCE_ATTRIBUTES, 'ctm.session_id=sess-opencode');
});

test('buildTelemetryEnv — shell gets CTM identity and scoped resource attributes', () => {
  const env = buildTelemetryEnv('sess-shell', '/bin/zsh', 4000);
  assert.deepStrictEqual(Object.keys(env).sort(), ['CTM_PORT', 'CTM_SESSION_ID', 'OTEL_RESOURCE_ATTRIBUTES']);
  assert.strictEqual(env.OTEL_RESOURCE_ATTRIBUTES, 'ctm.session_id=sess-shell');
});

test('buildTelemetryEnv — port substitution in endpoint url', () => {
  const env = buildTelemetryEnv('s', 'claude', 9999);
  assert.strictEqual(env.OTEL_EXPORTER_OTLP_ENDPOINT, 'http://localhost:9999');
});

test('buildTelemetryEnv — does not clobber existing OTEL_RESOURCE_ATTRIBUTES env', () => {
  const prior = process.env.OTEL_RESOURCE_ATTRIBUTES;
  process.env.OTEL_RESOURCE_ATTRIBUTES = 'team=infra,service=ctm';
  try {
    const env = buildTelemetryEnv('s', 'claude', 4000);
    assert.match(env.OTEL_RESOURCE_ATTRIBUTES, /^team=infra,service=ctm,ctm\.session_id=s$/);
  } finally {
    if (prior === undefined) delete process.env.OTEL_RESOURCE_ATTRIBUTES;
    else process.env.OTEL_RESOURCE_ATTRIBUTES = prior;
  }
});

test('buildTelemetryEnv — replaces inherited CTM resource attributes', () => {
  const env = buildTelemetryEnv('new-session', 'codex', 4000, {
    OTEL_RESOURCE_ATTRIBUTES: 'team=infra,ctm.session_id=old-session,clideck.session_id=older',
  });
  assert.strictEqual(env.OTEL_RESOURCE_ATTRIBUTES, 'team=infra,ctm.session_id=new-session');
});

test('sanitizeInheritedAgentEnv — removes parent agent identity without removing auth', () => {
  const env = {
    HOME: '/tmp/home',
    OPENAI_API_KEY: 'keep',
    CTM_SESSION_ID: 'parent-ctm',
    CCMANAGER_SESSION_ID: 'parent-ccmanager',
    CLIDECK_SESSION_ID: 'parent-clideck',
    CODEX_THREAD_ID: 'old-thread',
    CODEX_SESSION_ID: 'old-session',
    CODEX_TURN_ID: 'old-turn',
    CODEX_CI: '1',
    CODEX_SANDBOX_NETWORK_DISABLED: '1',
    CLAUDE_CODE_ENTRYPOINT: 'cli',
    CLAUDE_CODE_ENABLE_TELEMETRY: '1',
    GEMINI_SESSION_ID: 'gemini-old',
    CTM_MANAGED_BY_LAUNCHD: '1',
    CTM_LAUNCHD_LABEL: 'com.memda.server',
  };
  sanitizeInheritedAgentEnv(env);
  assert.strictEqual(env.CTM_MANAGED_BY_LAUNCHD, undefined, 'primary-only launchd flag never reaches a session PTY');
  assert.strictEqual(env.CTM_LAUNCHD_LABEL, undefined);
  assert.strictEqual(env.HOME, '/tmp/home');
  assert.strictEqual(env.OPENAI_API_KEY, 'keep');
  assert.strictEqual(env.CTM_SESSION_ID, undefined);
  assert.strictEqual(env.CCMANAGER_SESSION_ID, undefined);
  assert.strictEqual(env.CLIDECK_SESSION_ID, undefined);
  assert.strictEqual(env.CODEX_THREAD_ID, undefined);
  assert.strictEqual(env.CODEX_SESSION_ID, undefined);
  assert.strictEqual(env.CODEX_TURN_ID, undefined);
  assert.strictEqual(env.CODEX_CI, undefined);
  assert.strictEqual(env.CODEX_SANDBOX_NETWORK_DISABLED, undefined);
  assert.strictEqual(env.CLAUDE_CODE_ENTRYPOINT, undefined);
  assert.strictEqual(env.CLAUDE_CODE_ENABLE_TELEMETRY, undefined);
  assert.strictEqual(env.GEMINI_SESSION_ID, undefined);
});

test('sanitizeInheritedAgentEnv — strips parent Claude Code session markers, keeps unrelated CLAUDE_* keys', () => {
  const out = sanitizeInheritedAgentEnv({
    CLAUDE_CODE_CHILD_SESSION: '1',
    CLAUDE_CODE_SESSION_ID: 'parent',
    CLAUDE_PID: '123',
    CLAUDE_CODE_SESSION_ATTENDED: '1',
    CLAUDE_EFFORT: 'high',
  });
  assert.strictEqual(out.CLAUDE_CODE_CHILD_SESSION, undefined, 'transcript-saving-off marker never reaches a session');
  assert.strictEqual(out.CLAUDE_CODE_SESSION_ID, undefined);
  assert.strictEqual(out.CLAUDE_PID, undefined);
  assert.strictEqual(out.CLAUDE_CODE_SESSION_ATTENDED, undefined);
  assert.strictEqual(out.CLAUDE_EFFORT, 'high');
});

// ── Claude renderer env ───────────────────────────────────────
// Every fixture dir is a fresh mkdtemp under the OS temp dir — the real ~/.claude is never
// read or written, and nothing here depends on process.env.

function makeConfigDir(settings) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-claude-settings-'));
  if (settings !== undefined) {
    fs.writeFileSync(path.join(dir, 'settings.json'), typeof settings === 'string' ? settings : JSON.stringify(settings));
  }
  return dir;
}

test('claudeRendererEnv — fullscreen sets the override, everything else is silent', () => {
  assert.deepStrictEqual(claudeRendererEnv({ tui: 'fullscreen' }), { CLAUDE_CODE_NO_FLICKER: '1' });
  assert.deepStrictEqual(claudeRendererEnv({ tui: 'default' }), {});
  assert.deepStrictEqual(claudeRendererEnv({}), {});
  assert.deepStrictEqual(claudeRendererEnv(null), {});
  assert.deepStrictEqual(claudeRendererEnv(undefined), {});
  // Exact, case-sensitive match — "Fullscreen" is not the setting Claude writes.
  assert.deepStrictEqual(claudeRendererEnv({ tui: 'Fullscreen' }), {});
  assert.deepStrictEqual(claudeRendererEnv({ tui: true }), {});
});

test('buildClaudeRendererLaunchEnv — claude honors a fullscreen settings.json via CLAUDE_CONFIG_DIR', () => {
  const dir = makeConfigDir({ tui: 'fullscreen' });
  try {
    const env = { CLAUDE_CONFIG_DIR: dir };
    assert.deepStrictEqual(buildClaudeRendererLaunchEnv('claude --resume x', env), { CLAUDE_CODE_NO_FLICKER: '1' });
    assert.deepStrictEqual(buildClaudeRendererLaunchEnv('/usr/local/bin/claude', env), { CLAUDE_CODE_NO_FLICKER: '1' });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('buildClaudeRendererLaunchEnv — non-Claude commands never get the override', () => {
  const dir = makeConfigDir({ tui: 'fullscreen' });
  try {
    const env = { CLAUDE_CONFIG_DIR: dir };
    assert.deepStrictEqual(buildClaudeRendererLaunchEnv('codex', env), {});
    assert.deepStrictEqual(buildClaudeRendererLaunchEnv('/bin/zsh', env), {});
    assert.deepStrictEqual(buildClaudeRendererLaunchEnv(null, env), {});
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('buildClaudeRendererLaunchEnv — an explicit env value always wins, even "0" or ""', () => {
  const dir = makeConfigDir({ tui: 'fullscreen' });
  try {
    for (const value of ['0', '1', '']) {
      assert.deepStrictEqual(
        buildClaudeRendererLaunchEnv('claude', { CLAUDE_CONFIG_DIR: dir, CLAUDE_CODE_NO_FLICKER: value }),
        {},
        `value ${JSON.stringify(value)} must be kept as-is`,
      );
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('buildClaudeRendererLaunchEnv — tui default does not set the override', () => {
  const dir = makeConfigDir({ tui: 'default' });
  try {
    assert.deepStrictEqual(buildClaudeRendererLaunchEnv('claude', { CLAUDE_CONFIG_DIR: dir }), {});
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('readClaudeUserSettings — falls back to <HOME>/.claude/settings.json without CLAUDE_CONFIG_DIR', () => {
  const home = makeConfigDir(); // dir itself acts as HOME
  fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
  fs.writeFileSync(path.join(home, '.claude', 'settings.json'), JSON.stringify({ tui: 'fullscreen' }));
  try {
    assert.deepStrictEqual(readClaudeUserSettings({ HOME: home }), { tui: 'fullscreen' });
    assert.deepStrictEqual(buildClaudeRendererLaunchEnv('claude', { HOME: home }), { CLAUDE_CODE_NO_FLICKER: '1' });
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('readClaudeUserSettings — missing and corrupt files yield null, never a throw', () => {
  const missing = makeConfigDir(); // no settings.json written
  try {
    assert.strictEqual(readClaudeUserSettings({ CLAUDE_CONFIG_DIR: missing }), null);
    assert.deepStrictEqual(buildClaudeRendererLaunchEnv('claude', { CLAUDE_CONFIG_DIR: missing }), {});
  } finally {
    fs.rmSync(missing, { recursive: true, force: true });
  }

  const corrupt = makeConfigDir('{ not json');
  try {
    assert.strictEqual(readClaudeUserSettings({ CLAUDE_CONFIG_DIR: corrupt }), null);
    assert.deepStrictEqual(buildClaudeRendererLaunchEnv('claude', { CLAUDE_CONFIG_DIR: corrupt }), {});
  } finally {
    fs.rmSync(corrupt, { recursive: true, force: true });
  }

  const scalar = makeConfigDir('"just a string"');
  try {
    assert.strictEqual(readClaudeUserSettings({ CLAUDE_CONFIG_DIR: scalar }), null);
  } finally {
    fs.rmSync(scalar, { recursive: true, force: true });
  }
});

// ── a dsh (DeepSeek Harness) WORKER env ────────────────────
// deepseek-harness-acp-agent before the strip fired only for
// claude/codex, so a delegated `dsh` worker (an ACP child, not a PTY) kept MEMDA_API_TOKEN /
// MEMDA_CTM_TOKEN / CTM_TOKEN / CTM_API_TOKEN and the CTM API addresses -- a worker that could
// authenticate to the CTM runtime API. The worker mark is the ONE signal the strip reads
// (resolve-launch-params.js sets CTM_WORKER_AGENT: 'dsh' on the launch env, which reaches this
// function through the create path's own `msg.env.CTM_WORKER_AGENT`), so 'dsh' must join the
// claude/codex set. Values are deliberately distinct per key so a leak names itself.
test('sanitizeInheritedAgentEnv — a dsh worker keeps no runtime token and no CTM API address', () => {
  const dshEnv = {
    HOME: '/tmp/home',
    CTM_WORKER_AGENT: 'dsh',
    MEMDA_CTM_TOKEN: 'memda-ctm-token',
    MEMDA_API_TOKEN: 'memda-api-token',
    CTM_TOKEN: 'ctm-token',
    CTM_API_TOKEN: 'ctm-api-token',
    CTM_SESSION_MEMORY_API_BASE_URL: 'http://127.0.0.1:3456',
    CTM_API_BASE_URL: 'http://127.0.0.1:3456',
    CTM_BASE_URL: 'http://127.0.0.1:3456',
    CTM_SESSION_ID: 'parent-ctm',
    MEMDA_CTM_API: '1',
  };
  sanitizeInheritedAgentEnv(dshEnv, 'dsh');
  for (const key of ['MEMDA_CTM_TOKEN', 'MEMDA_API_TOKEN', 'CTM_TOKEN', 'CTM_API_TOKEN']) {
    assert.strictEqual(dshEnv[key], undefined, `${key} never reaches a dsh worker's child env`);
  }
  for (const key of ['CTM_API_BASE_URL', 'CTM_BASE_URL', 'CTM_SESSION_MEMORY_API_BASE_URL']) {
    assert.strictEqual(dshEnv[key], undefined, `${key} never reaches a dsh worker's child env`);
  }
  // CTM_SESSION_ID is parent-agent IDENTITY (INHERITED_AGENT_ENV_KEYS, stripped for EVERY
  // session, interactive included) -- not part of the worker token/address cut under test.
  assert.strictEqual(dshEnv.CTM_SESSION_ID, undefined);
  assert.strictEqual(dshEnv.MEMDA_CTM_API, '0', 'the resolver switch, never an address');
  assert.strictEqual(dshEnv.CTM_WORKER_AGENT, 'dsh');
  assert.strictEqual(dshEnv.HOME, '/tmp/home');

  // claude/codex are unchanged by the widening: same strip, same switch, same mark.
  for (const agent of ['claude', 'codex']) {
    const env = { MEMDA_API_TOKEN: 'x', CTM_TOKEN: 'y', CTM_API_BASE_URL: 'http://127.0.0.1:3456', MEMDA_CTM_API: '1' };
    sanitizeInheritedAgentEnv(env, agent);
    assert.strictEqual(env.MEMDA_API_TOKEN, undefined, agent);
    assert.strictEqual(env.CTM_TOKEN, undefined, agent);
    assert.strictEqual(env.CTM_API_BASE_URL, undefined, agent);
    assert.strictEqual(env.MEMDA_CTM_API, '0', agent);
    assert.strictEqual(env.CTM_WORKER_AGENT, agent, agent);
  }
  // An INTERACTIVE session (no worker mark) still keeps the runtime tokens and the CTM API
  // address -- the strip is a worker capability cut, not a session-wide one.
  const interactive = { MEMDA_API_TOKEN: 'x', CTM_API_BASE_URL: 'http://127.0.0.1:3456' };
  sanitizeInheritedAgentEnv(interactive);
  assert.strictEqual(interactive.MEMDA_API_TOKEN, 'x');
  assert.strictEqual(interactive.CTM_API_BASE_URL, 'http://127.0.0.1:3456');
});

// ─── a delegated worker env carries no provider secret ────────────
// A worker has an unsandboxed shell with network and authenticates ONLY through CTM's loopback
// proxy (ANTHROPIC_AUTH_TOKEN, the ctmw_ token; CTM_WORKER_TOKEN for Codex), so every provider
// key CTM inherited -- by name and by the /_API_KEY$/ shape -- is a live exposure with no
// launch-time consumer. Values are deliberately distinct per key so a leak names itself; they are
// fake. `{ shieldPath: null }` keeps the test independent of whether the shield is installed.
test('sanitizeInheritedAgentEnv strips every provider secret from a worker env and keeps the proxy credential', () => {
  assert.ok(Array.isArray(WORKER_STRIPPED_SECRET_KEYS), 'WORKER_STRIPPED_SECRET_KEYS is exported');
  assert.ok(WORKER_STRIPPED_SECRET_KEYS.includes('CTM_SYNC_PEER_TOKEN'));
  // A fake env with each named key plus a shape-only sibling, and the two KEPT credentials.
  const plant = () => {
    const env = { HOME: '/tmp/home', ANTHROPIC_AUTH_TOKEN: 'x', CTM_WORKER_TOKEN: 'x' };
    for (const key of WORKER_STRIPPED_SECRET_KEYS) env[key] = 'x';
    env.FOO_API_KEY = 'x';
    return env;
  };
  const strippedNames = [...WORKER_STRIPPED_SECRET_KEYS, 'FOO_API_KEY'];

  for (const agent of ['claude', 'codex', 'dsh']) {
    const env = sanitizeInheritedAgentEnv(plant(), agent, { shieldPath: null });
    for (const key of strippedNames) {
      assert.strictEqual(env[key], undefined, `${key} never reaches a ${agent} worker's child env`);
    }
    assert.strictEqual(env.ANTHROPIC_AUTH_TOKEN, 'x', `${agent} keeps the ctmw_ proxy credential`);
    assert.strictEqual(env.CTM_WORKER_TOKEN, 'x', `${agent} keeps CTM_WORKER_TOKEN`);
    assert.strictEqual(env.HOME, '/tmp/home', `${agent} keeps unrelated keys`);
  }

  // An INTERACTIVE session (no worker mark) is untouched: every provider key stays.
  const interactive = sanitizeInheritedAgentEnv(plant(), undefined, { shieldPath: null });
  for (const key of strippedNames) {
    assert.strictEqual(interactive[key], 'x', `${key} stays for an interactive session`);
  }
  assert.strictEqual(interactive.ANTHROPIC_AUTH_TOKEN, 'x');
  assert.strictEqual(interactive.CTM_WORKER_TOKEN, 'x');
});

// ─── the Claude preset installs a StopFailure row ───────────────────────────────
// Claude Code fires `StopFailure` (not `Stop`) when a turn ends on an API error, so without this
// row an API-error turn end reaches CTM only via the transcript or the 10-minute stall bound
// (a relaunch/provider-turn truth detail).
test('the Claude preset lists exactly one StopFailure row (matcher null, bin claude-hook, route stop)', () => {
  const { getPreset } = require('../lib/agent-presets');
  const hooks = getPreset('claude-code').hooks;
  const rows = hooks.filter((h) => h.kind === 'StopFailure');
  assert.strictEqual(rows.length, 1, 'exactly one StopFailure row');
  assert.deepStrictEqual(rows[0], { kind: 'StopFailure', matcher: null, bin: 'claude-hook', route: 'stop' });
  // Directly after the Stop row, so the pair reads as one turn-end event family.
  const stopIndex = hooks.findIndex((h) => h.kind === 'Stop');
  assert.ok(stopIndex >= 0, 'the Stop row still exists');
  assert.strictEqual(hooks[stopIndex + 1].kind, 'StopFailure', 'StopFailure sits directly after Stop');
});

// ─── the Claude preset installs the quota-notification row ───────────────────────
// The three documented `quota_auto_resume_*` notification types ride ONE new `quota` route rather
// than being folded into `waiting`/`idle`/`stop`, each of which already carries another meaning
// (a turn-close, a needs-input card); routing them through those would close a turn that is in fact
// waiting on a usage limit. lib/api/ingress.js hands this route to the usage-limit service.
test('the Claude preset lists exactly one quota row (the three quota_auto_resume_* notices)', () => {
  const { getPreset } = require('../lib/agent-presets');
  const hooks = getPreset('claude-code').hooks;
  const rows = hooks.filter((h) => h.route === 'quota');
  assert.strictEqual(rows.length, 1, 'exactly one quota row');
  assert.deepStrictEqual(rows[0], {
    kind: 'Notification',
    matcher: 'quota_auto_resume_fired|quota_auto_resume_stale|quota_auto_resume_disabled',
    bin: 'claude-hook',
    route: 'quota',
  });
  // A quota notice is not a permission/idle notification: the route stays distinct from both.
  assert.strictEqual(hooks.filter((h) => h.kind === 'Notification' && h.route === 'waiting').length, 1);
  assert.strictEqual(hooks.filter((h) => h.kind === 'Notification' && h.route === 'idle').length, 1);
  // No other preset installs it.
  for (const agent of ['codex', 'gemini-cli', 'cursor', 'opencode']) {
    assert.strictEqual(getPreset(agent).hooks.filter((h) => h.route === 'quota').length, 0, agent);
  }
});

// ─── the landing rewake row ─────────────────────────────────────────────────
test('the Claude preset lists exactly one landing-watch row, directly after the PostToolUse catch-all', () => {
  const { getPreset } = require('../lib/agent-presets');
  const hooks = getPreset('claude-code').hooks;
  const rows = hooks.filter((h) => h.route === 'landing-watch');
  assert.strictEqual(rows.length, 1, 'exactly one landing-watch row');
  assert.deepStrictEqual(rows[0], {
    kind: 'PostToolUse',
    matcher: 'mcp__memda__memda_landing_submit|Bash',
    bin: 'claude-hook',
    route: 'landing-watch',
    asyncRewake: true,
    timeoutS: 43200,
  });
  // immediately after the PostToolUse `.*` row it specialises.
  const catchAll = hooks.findIndex((h) => h.kind === 'PostToolUse' && h.matcher === '.*');
  assert.ok(catchAll >= 0, 'the PostToolUse catch-all still exists');
  assert.strictEqual(hooks[catchAll + 1].route, 'landing-watch', 'the watcher sits directly after it');
  // No other preset installs a Claude-only asyncRewake row.
  for (const agent of ['codex', 'gemini-cli', 'cursor', 'opencode']) {
    assert.strictEqual(getPreset(agent).hooks.filter((h) => h.asyncRewake).length, 0, agent);
  }
});

// ─── the gate-watch rewake row ──────────────────────────────────────────────────────────
test('the Claude preset lists exactly one gate-watch row, directly after the landing-watch row', () => {
  const { getPreset } = require('../lib/agent-presets');
  const hooks = getPreset('claude-code').hooks;
  const rows = hooks.filter((h) => h.route === 'gate-watch');
  assert.strictEqual(rows.length, 1, 'exactly one gate-watch row');
  assert.deepStrictEqual(rows[0], {
    kind: 'PostToolUse',
    matcher: 'Bash',
    bin: 'claude-hook',
    route: 'gate-watch',
    asyncRewake: true,
    timeoutS: 7200,
  });
  const landing = hooks.findIndex((h) => h.route === 'landing-watch');
  assert.ok(landing >= 0, 'the landing-watch row still exists');
  assert.strictEqual(hooks[landing + 1].route, 'gate-watch', 'gate-watch sits directly after it');
  // The row is installed before the generic PostToolUseFailure rows, and no other agent gets it.
  for (const agent of ['codex', 'gemini-cli', 'cursor', 'opencode']) {
    assert.strictEqual(getPreset(agent).hooks.filter((h) => h.route === 'gate-watch').length, 0, agent);
  }
});

// ─── the lint-watch row stays withdrawn ─────────────────────────────────────────────────
// (landed inert, then withdrawn -- 114 s / 44 entries per edited lib file is too
// heavy for a per-edit hook)
test('no preset installs the lint-watch row (withdrawn until a per-edit cost of ~10 s p90 is proved)', () => {
  const { getPreset } = require('../lib/agent-presets');
  for (const agent of ['claude-code', 'codex', 'gemini-cli', 'cursor', 'opencode']) {
    assert.strictEqual(getPreset(agent).hooks.filter((h) => h.route === 'lint-watch').length, 0, agent);
  }
});

// ─── The inbox watcher re-arms at Stop and SessionStart ─────────────────────────
// The PostToolUse `inbox-watch` row alone misses a session that ends its turn with an
// unread inbox record (or one that just started). Claude Code's hooks doc: "an asyncRewake hook
// that exits with code 2 wakes Claude immediately even when the session is idle", so Stop and
// SessionStart get their own null-matcher rows running the SAME lib/session-inbox-watch.js.
test('the Claude preset lists Stop and SessionStart inbox-watch rows, rendered with asyncRewake + 43200s', () => {
  const { getPreset } = require('../lib/agent-presets');
  const hooks = getPreset('claude-code').hooks;
  for (const kind of ['Stop', 'SessionStart']) {
    const rows = hooks.filter((h) => h.kind === kind && h.route === 'inbox-watch');
    assert.strictEqual(rows.length, 1, `exactly one ${kind} inbox-watch row`);
    assert.deepStrictEqual(rows[0], {
      kind, matcher: null, bin: 'claude-hook', route: 'inbox-watch', asyncRewake: true, timeoutS: 43200,
    });
  }
  // Rendered through the REAL installer renderer (patchClaudeSettings): the null matcher is omitted
  // from the group and asyncRewake + the 43 200 s timeout ride the entry.
  const ai = require('../lib/agent-hooks-installer');
  const next = ai._internals.patchClaudeSettings({}, 4321);
  for (const kind of ['Stop', 'SessionStart']) {
    const groups = next.hooks[kind];
    assert.ok(Array.isArray(groups), `${kind} has a hook group`);
    const entry = groups.find((g) => Array.isArray(g.hooks) && g.hooks.some((hk) => /inbox-watch/.test(hk.command || '')));
    assert.ok(entry, `${kind} carries the inbox-watch entry`);
    assert.strictEqual(entry.matcher, undefined, 'matcher:null is omitted from the group');
    const hk = entry.hooks.find((h) => /inbox-watch/.test(h.command || ''));
    assert.strictEqual(hk.asyncRewake, true);
    assert.strictEqual(hk.timeout, 43200);
    assert.strictEqual(hk.type, 'command');
  }
});
