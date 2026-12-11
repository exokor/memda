'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const wp = require('../loops/workspace-prompts');
const boot = require('../loops/boot');
const tokens = require('../loops/silent-reply-tokens');

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'memda-wp-'));
}

/** Run `fn` with `vars` applied to process.env, restoring every key after. */
function withEnv(vars, fn) {
  const saved = Object.entries(vars).map(([key]) => [key, process.env[key]]);
  for (const [key, value] of Object.entries(vars)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  delete require.cache[require.resolve('../loops/workspace-prompts')];
  try {
    return fn();
  } finally {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    delete require.cache[require.resolve('../loops/workspace-prompts')];
  }
}

test.beforeEach(() => {
  wp.clearWorkspacePromptsCache();
});

// ─── workspace dir (MEMDA_WORKSPACE_DIR) ─────────────────────────────

test('workspace dir: MEMDA_DATA_DIR never moves it — the default stays $HOME/.memda', () => {
  const home = tmpDir();
  const dataDir = tmpDir();
  fs.mkdirSync(path.join(home, '.memda'), { recursive: true });
  fs.writeFileSync(path.join(home, '.memda', 'IDENTITY.md'), 'home workspace identity', 'utf8');
  fs.writeFileSync(path.join(dataDir, 'IDENTITY.md'), 'data dir identity', 'utf8');

  withEnv({ HOME: home, MEMDA_DATA_DIR: dataDir, MEMDA_WORKSPACE_DIR: undefined }, () => {
    const wp2 = require('../loops/workspace-prompts');
    assert.strictEqual(wp2.WORKSPACE_DIR, path.join(home, '.memda'));
    assert.strictEqual(wp2.readWorkspacePrompt('IDENTITY'), 'home workspace identity');
  });
});

test('workspace dir: MEMDA_WORKSPACE_DIR wins over HOME and MEMDA_DATA_DIR', () => {
  const home = tmpDir();
  const dataDir = tmpDir();
  const wsDir = tmpDir();
  fs.mkdirSync(path.join(home, '.memda'), { recursive: true });
  fs.writeFileSync(path.join(home, '.memda', 'IDENTITY.md'), 'home workspace identity', 'utf8');
  fs.writeFileSync(path.join(dataDir, 'IDENTITY.md'), 'data dir identity', 'utf8');
  fs.writeFileSync(path.join(wsDir, 'IDENTITY.md'), 'explicit workspace identity', 'utf8');

  withEnv({ HOME: home, MEMDA_DATA_DIR: dataDir, MEMDA_WORKSPACE_DIR: wsDir }, () => {
    const wp2 = require('../loops/workspace-prompts');
    assert.strictEqual(wp2.WORKSPACE_DIR, wsDir);
    assert.strictEqual(wp2.readWorkspacePrompt('IDENTITY'), 'explicit workspace identity');
  });
});

test('boot: reads BOOT.md from the workspace dir, never from MEMDA_DATA_DIR', async () => {
  const home = tmpDir();
  const dataDir = tmpDir();
  fs.writeFileSync(path.join(dataDir, 'BOOT.md'), '# Boot\n\nDo the thing.', 'utf8');

  const saved = [['HOME', process.env.HOME], ['MEMDA_DATA_DIR', process.env.MEMDA_DATA_DIR], ['MEMDA_WORKSPACE_DIR', process.env.MEMDA_WORKSPACE_DIR]];
  process.env.HOME = home;
  process.env.MEMDA_DATA_DIR = dataDir;
  delete process.env.MEMDA_WORKSPACE_DIR;
  try {
    // No BOOT.md under $HOME/.memda: if the data dir were consulted the run
    // would proceed to the LLM path instead of reporting the file missing.
    assert.deepStrictEqual(await boot.runBootCheck(), { status: 'missing' });
  } finally {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

// ─── isContentEffectivelyEmpty ─────────────────────────────────────────

test('isContentEffectivelyEmpty: null / undefined / "" → true', () => {
  assert.strictEqual(wp.isContentEffectivelyEmpty(null), true);
  assert.strictEqual(wp.isContentEffectivelyEmpty(undefined), true);
  assert.strictEqual(wp.isContentEffectivelyEmpty(''), true);
});

test('isContentEffectivelyEmpty: only headers + fences + list stubs → true', () => {
  const content = `# Title

## Section

\`\`\`markdown
\`\`\`

-
- [ ]

---
`;
  assert.strictEqual(wp.isContentEffectivelyEmpty(content), true);
});

test('isContentEffectivelyEmpty: HTML comments are ignored', () => {
  const content = `# Title

<!--
- Don't do this
- Don't do that either
-->

`;
  assert.strictEqual(wp.isContentEffectivelyEmpty(content), true);
});

test('isContentEffectivelyEmpty: a real paragraph → false', () => {
  const content = `# Title\n\nDo the thing every Monday.`;
  assert.strictEqual(wp.isContentEffectivelyEmpty(content), false);
});

test('isContentEffectivelyEmpty: italics-only meta lines treated as empty', () => {
  const content = `# Title\n\n_Save at ~/.memda/X.md_\n`;
  assert.strictEqual(wp.isContentEffectivelyEmpty(content), true);
});

test('isContentEffectivelyEmpty: a populated list item → false', () => {
  const content = `- Send Slack DM at 9am`;
  assert.strictEqual(wp.isContentEffectivelyEmpty(content), false);
});

// ─── readWorkspacePrompt ───────────────────────────────────────────────

function withTmpHome(fn) {
  const home = tmpDir();
  fs.mkdirSync(path.join(home, '.memda'), { recursive: true });
  const origHome = process.env.HOME;
  const origData = process.env.MEMDA_DATA_DIR;
  const origWorkspace = process.env.MEMDA_WORKSPACE_DIR;
  process.env.HOME = home;
  delete process.env.MEMDA_DATA_DIR;
  delete process.env.MEMDA_WORKSPACE_DIR;
  try {
    delete require.cache[require.resolve('../loops/workspace-prompts')];
    const wp2 = require('../loops/workspace-prompts');
    return fn(wp2, path.join(home, '.memda'));
  } finally {
    process.env.HOME = origHome;
    if (origData !== undefined) process.env.MEMDA_DATA_DIR = origData;
    if (origWorkspace !== undefined) process.env.MEMDA_WORKSPACE_DIR = origWorkspace;
    delete require.cache[require.resolve('../loops/workspace-prompts')];
  }
}

test('readWorkspacePrompt: returns null when file absent', () => {
  withTmpHome((wp2) => {
    assert.strictEqual(wp2.readWorkspacePrompt('IDENTITY'), null);
  });
});

test('readWorkspacePrompt: rejects path traversal', () => {
  assert.strictEqual(wp.readWorkspacePrompt('../etc/passwd'), null);
  assert.strictEqual(wp.readWorkspacePrompt('/etc/passwd'), null);
  assert.strictEqual(wp.readWorkspacePrompt('foo/bar'), null);
});

test('readWorkspacePrompt: reads an actual file when present', () => {
  withTmpHome((wp2, memdaDir) => {
    fs.writeFileSync(path.join(memdaDir, 'IDENTITY.md'), '# Hi\n\nI am Memda.', 'utf8');
    const content = wp2.readWorkspacePrompt('IDENTITY');
    assert.match(content, /I am Memda\./);
  });
});

test('readWorkspacePrompt: mtime-cached, busts on file change', () => {
  withTmpHome((wp2, memdaDir) => {
    const f = path.join(memdaDir, 'IDENTITY.md');
    fs.writeFileSync(f, 'first', 'utf8');
    assert.strictEqual(wp2.readWorkspacePrompt('IDENTITY'), 'first');
    // Update file content + bump mtime
    fs.writeFileSync(f, 'second', 'utf8');
    const ts = fs.statSync(f);
    // Force mtime forward by 1s to ensure cache invalidation regardless of FS resolution
    fs.utimesSync(f, ts.atime, new Date(ts.mtime.getTime() + 1000));
    assert.strictEqual(wp2.readWorkspacePrompt('IDENTITY'), 'second');
  });
});

// ─── composePersonaBlock ──────────────────────────────────────────────

test('composePersonaBlock: empty workspace → empty string', () => {
  withTmpHome((wp2) => {
    assert.strictEqual(wp2.composePersonaBlock(), '');
  });
});

test('composePersonaBlock: only one section populated → only that section returned', () => {
  withTmpHome((wp2, memdaDir) => {
    fs.writeFileSync(path.join(memdaDir, 'IDENTITY.md'), '# Memda\n\nI am Memda, the digital twin.', 'utf8');
    const block = wp2.composePersonaBlock();
    assert.match(block, /workspace IDENTITY/);
    assert.match(block, /I am Memda, the digital twin\./);
    assert.doesNotMatch(block, /workspace SOUL/);
    assert.doesNotMatch(block, /workspace USER/);
  });
});

test('composePersonaBlock: skips effectively-empty files', () => {
  withTmpHome((wp2, memdaDir) => {
    fs.writeFileSync(path.join(memdaDir, 'SOUL.md'), '# Soul\n\n## Boundaries\n', 'utf8');
    fs.writeFileSync(path.join(memdaDir, 'USER.md'), '# User\n\nName: Alice\nTimezone: UTC', 'utf8');
    const block = wp2.composePersonaBlock();
    assert.match(block, /workspace USER/);
    assert.doesNotMatch(block, /workspace SOUL/);
  });
});

test('stable persona excludes USER while volatile persona contains only USER', () => {
  withTmpHome((wp2, memdaDir) => {
    fs.writeFileSync(path.join(memdaDir, 'IDENTITY.md'), 'Identity v1', 'utf8');
    fs.writeFileSync(path.join(memdaDir, 'SOUL.md'), 'Soul v1', 'utf8');
    fs.writeFileSync(path.join(memdaDir, 'USER.md'), 'Live user context', 'utf8');
    fs.writeFileSync(path.join(memdaDir, 'TOOLS.md'), 'Tool guidance', 'utf8');
    fs.writeFileSync(path.join(memdaDir, 'AGENTS.md'), 'Agent policy', 'utf8');

    const stable = wp2.composeStablePersonaBlock();
    const volatile = wp2.composeVolatilePersonaBlock();
    assert.match(stable, /workspace IDENTITY/);
    assert.match(stable, /workspace SOUL/);
    assert.match(stable, /workspace TOOLS/);
    assert.match(stable, /workspace AGENTS/);
    assert.doesNotMatch(stable, /workspace USER/);
    assert.match(volatile, /workspace USER/);
    assert.doesNotMatch(volatile, /workspace IDENTITY/);
  });
});

// ─── initWorkspaceFromTemplates ──────────────────────────────────────

test('initWorkspaceFromTemplates: copies all bundled templates', () => {
  const dir = tmpDir();
  const result = wp.initWorkspaceFromTemplates({ targetDir: dir });
  // 7 templates ship: IDENTITY, SOUL, USER, TOOLS, AGENTS, BOOT, HEARTBEAT
  assert.deepStrictEqual(result.initialized.sort(), ['AGENTS', 'BOOT', 'HEARTBEAT', 'IDENTITY', 'SOUL', 'TOOLS', 'USER']);
  assert.deepStrictEqual(result.skipped, []);
  assert.deepStrictEqual(result.errors, []);
  // Files exist
  for (const name of ['IDENTITY', 'SOUL', 'USER', 'TOOLS', 'AGENTS', 'BOOT', 'HEARTBEAT']) {
    assert.ok(fs.existsSync(path.join(dir, `${name}.md`)));
  }
});

test('initWorkspaceFromTemplates: never overwrites existing files', () => {
  const dir = tmpDir();
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'IDENTITY.md'), 'CUSTOM', 'utf8');
  const result = wp.initWorkspaceFromTemplates({ targetDir: dir });
  assert.ok(result.skipped.includes('IDENTITY'));
  assert.ok(!result.initialized.includes('IDENTITY'));
  // Custom content preserved
  assert.strictEqual(fs.readFileSync(path.join(dir, 'IDENTITY.md'), 'utf8'), 'CUSTOM');
});

// ─── silent-reply tokens (Item D) ─────────────────────────────────────

test('isSilentReply: recognizes all canonical tokens', () => {
  assert.strictEqual(tokens.isSilentReply('NO_REPLY'), true);
  assert.strictEqual(tokens.isSilentReply('HEARTBEAT_OK'), true);
  assert.strictEqual(tokens.isSilentReply('NO_ACTION'), true);
  assert.strictEqual(tokens.isSilentReply('no_reply'), true);
  assert.strictEqual(tokens.isSilentReply('NoReply'), true);
});

test('isSilentReply: case-insensitive variants accepted', () => {
  assert.strictEqual(tokens.isSilentReply('no_reply'), true);
  assert.strictEqual(tokens.isSilentReply('No_Reply'), true);
  assert.strictEqual(tokens.isSilentReply('heartbeat_ok'), true);
});

test('isSilentReply: rejects regular text', () => {
  assert.strictEqual(tokens.isSilentReply('Sent the DM.'), false);
  assert.strictEqual(tokens.isSilentReply(''), false);
  assert.strictEqual(tokens.isSilentReply(null), false);
  assert.strictEqual(tokens.isSilentReply('no_replyx'), false);
});

test('isSilentReply: trims whitespace', () => {
  assert.strictEqual(tokens.isSilentReply('  NO_REPLY  '), true);
  assert.strictEqual(tokens.isSilentReply('\nNO_REPLY\n'), true);
});

test('stripSilentReply: standalone token → empty string', () => {
  assert.deepStrictEqual(tokens.stripSilentReply('NO_REPLY'), { text: '', hadToken: true });
});

test('stripSilentReply: trailing token → message preserved', () => {
  const r = tokens.stripSilentReply('Sent the DM. NO_REPLY');
  assert.strictEqual(r.hadToken, true);
  assert.strictEqual(r.text, 'Sent the DM');
});

test('stripSilentReply: no token → message unchanged', () => {
  const r = tokens.stripSilentReply('Just a normal reply.');
  assert.strictEqual(r.hadToken, false);
  assert.strictEqual(r.text, 'Just a normal reply.');
});

test('instructionLine: produces the canonical line', () => {
  assert.strictEqual(
    tokens.instructionLine(),
    'If nothing needs attention, reply with ONLY: NO_REPLY.'
  );
  assert.strictEqual(
    tokens.instructionLine('HEARTBEAT_OK'),
    'If nothing needs attention, reply with ONLY: HEARTBEAT_OK.'
  );
});
