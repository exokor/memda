'use strict';

// Proves tools/lint-model-facts.js actually catches the two regression classes it exists
// for (a G-4 analog; the caller-list gate itself is exercised
// separately, in packages/agent/tests-integration/model-registry-write-invariant.test.js), and that
// it stays clean on the real tree (the ratchet: this is what makes a future PR that adds a
// third violation fail loudly instead of silently).
//
// Uses LINT_MODEL_FACTS_ROOT (mirrors CTM_SILENT_CATCH_LINT_ROOT / DANGLING_GLOBAL_LINT_ROOT)
// to point the lint at a minimal synthetic tree rather than a full copy of either project --
// the lint's file-collection walks real directories, so only the specific relative paths a
// given check cares about need to exist under the temp root.
//
// Every fixture path below comes from the layout table (tools/lib-repo-layout.js) rather than
// from a literal: the export relocates both project directories into packages/ and its brand
// rename spells the agent project `memda`, so a literal directory name here would be true in
// one tree only.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const REPO_ROOT = path.resolve(__dirname, '..');
const { projectDirs } = require('../tools/lib-repo-layout');
const { binScript } = require('../packages/shared/repo-root');

// The project directories the fixtures are planted under, and the lint entry points. Both are
// resolved from the tree, never spelled: see the header.
const DIRS = projectDirs(REPO_ROOT);
const AGENT_DIR = DIRS['memda'];
const CTM_DIR = DIRS.ctm;
const BIN = binScript('lint-model-facts.js', __dirname);

// Escapes a literal path segment so it can be embedded in an expectation regex.
const reSrc = (literal) => literal.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function makeTmpRoot() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'lint-model-facts-'));
}

function writeFile(tmpRoot, rel, contents) {
  const full = path.join(tmpRoot, rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, contents);
}

function run(tmpRoot, extraArgs = []) {
  return spawnSync(process.execPath, [BIN, ...extraArgs], {
    encoding: 'utf8',
    env: { ...process.env, LINT_MODEL_FACTS_ROOT: tmpRoot },
  });
}

test.after(() => {
 // no shared fixture state to tear down -- each test makes and removes its own tmpdir.
});

test('a planted `const DEFAULT_CONTEXT_WINDOW = 200000` fails G-2, naming file:line', () => {
  const tmpRoot = makeTmpRoot();
  try {
    writeFile(tmpRoot, `${AGENT_DIR}/some-module.js`, [
      "'use strict';",
      '',
      'const DEFAULT_CONTEXT_WINDOW = 200000;',
      '',
      'module.exports = { DEFAULT_CONTEXT_WINDOW };',
      '',
    ].join('\n'));

    const result = run(tmpRoot);
    assert.equal(result.status, 1, result.stdout + result.stderr);
    assert.match(
      result.stdout + result.stderr,
      new RegExp(`${reSrc(AGENT_DIR)}/some-module\\.js:3: banned identifier 'DEFAULT_CONTEXT_WINDOW'`),
    );
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('a clean synthetic tree with no planted violation passes G-2 (exit 0)', () => {
  const tmpRoot = makeTmpRoot();
  try {
    writeFile(tmpRoot, `${AGENT_DIR}/some-module.js`, [
      "'use strict';",
      '',
      'const someUnrelatedConstant = 42;',
      '',
      'module.exports = { someUnrelatedConstant };',
      '',
    ].join('\n'));

    const result = run(tmpRoot);
    assert.equal(result.status, 0, result.stdout + result.stderr);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('a planted bare literal in an UNLISTED file now fails G-2b (was a curated-7-file gap before)', () => {
 // G-2b's bare-literal ban was a curated
 // 7-file scan -- `const W = 200000;` planted in an unlisted file (the
 // review used the agent project's context/compactor.js) passed silently. The fix made
 // G-2b full-width over the same roots as G-2a; this proves a planted
 // literal in a file that was NEVER in the old curated list now fails.
  const tmpRoot = makeTmpRoot();
  try {
    writeFile(tmpRoot, `${AGENT_DIR}/context/compactor.js`, [
      "'use strict';",
      '',
      'const W = 200000;',
      '',
      'module.exports = { W };',
      '',
    ].join('\n'));

    const result = run(tmpRoot);
    assert.equal(result.status, 1, result.stdout + result.stderr);
    assert.match(result.stdout + result.stderr, /context\/compactor\.js:3.*200000.*G-2b/);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('split renderer keeps the numeric exemption only at its exact fmtTokens owner', () => {
  const owner = `${CTM_DIR}/lib/codex-history-terminal-renderer/parts/01-functions.js`;
  const source = [
    'function fmtTokens(n) {',
    '  const value = Number(n);',
    "  if (!Number.isFinite(value) || value <= 0) return '';",
    "  if (value >= 1_000_000) return (value / 1_000_000).toFixed(1).replace(/\\.0$/, '') + 'M';",
    "  if (value >= 1000) return Math.round(value / 1000) + 'k';",
    '  return String(value);',
    '}',
  ].join('\n');
  const cases = [
    { file: owner, body: source, count: 0 },
    { file: owner, body: source + '\nfunction plantedWindow() { return 1_000_000; }', count: 1 },
    { file: `${CTM_DIR}/lib/codex-history-terminal-renderer/parts/01-functions-copy.js`, body: source, count: 2 },
    { file: `${CTM_DIR}/lib/codex-history-terminal-renderer.js`, body: source, count: 2 },
  ];
  for (const { file, body, count } of cases) {
    const tmpRoot = makeTmpRoot();
    try {
      writeFile(tmpRoot, file, body);
      const result = run(tmpRoot);
      const output = result.stdout + result.stderr;
      assert.equal(result.status, count ? 1 : 0, output);
      assert.equal((output.match(/bare numeric literal .*G-2b/g) || []).length, count, output);
      if (count) assert.match(output, new RegExp(reSrc(file) + ':\\d+: bare numeric literal'));
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  }
});

test('split catalog limits pass-through reads to normalizeCatalogModel in its exact owner', () => {
  const owner = `${AGENT_DIR}/llm/model-catalog/parts/03-manifest-models.js`;
  const source = 'function normalizeCatalogModel(model) { return model.context_window || model.max_context_tokens || model.maxContextTokens || null; }';
  const cases = [
    { file: owner, body: source, count: 0 },
    { file: owner, body: source + '\nfunction plantedResolver(row) { return row.context_window; }', count: 1 },
    { file: `${AGENT_DIR}/llm/model-catalog/parts/03-manifest-models-copy.js`, body: source, count: 3 },
    { file: `${AGENT_DIR}/llm/model-catalog.js`, body: source, count: 3 },
  ];
  for (const { file, body, count } of cases) {
    const tmpRoot = makeTmpRoot();
    try {
      writeFile(tmpRoot, file, body);
      const result = run(tmpRoot);
      const output = result.stdout + result.stderr;
      assert.equal(result.status, count ? 1 : 0, output);
      assert.equal((output.match(/resolver-monopoly violation \(G-4\)/g) || []).length, count, output);
      if (count) assert.match(output, new RegExp(reSrc(file) + ':\\d+: resolver-monopoly violation'));
      if (file === owner && count) assert.match(output, /function 'plantedResolver'/);
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  }
});

test('structural history record caps are exempt only at the exact MAX_RECORDS initializer', () => {
  const tmpRoot = makeTmpRoot();
  try {
    writeFile(tmpRoot, `${CTM_DIR}/lib/codex-native-history-prefix.js`, [
      'const MAX_RECORDS = 200_000;',
      'const DEFAULT_CONTEXT_WINDOW = 200_000;',
    ].join('\n'));
    const result = run(tmpRoot);
    assert.equal(result.status, 1, result.stdout + result.stderr);
    assert.match(result.stdout + result.stderr, /codex-native-history-prefix\.js:2.*200_000.*G-2b/);
    assert.doesNotMatch(result.stdout + result.stderr, /codex-native-history-prefix\.js:1/);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('the G2_LITERAL_ALLOWLIST_FILES stay whole-file exempt from G-2b under full-width scanning', () => {
  const tmpRoot = makeTmpRoot();
  try {
    writeFile(tmpRoot, `${AGENT_DIR}/lib/model-facts.js`, [
      "'use strict';",
      '',
      'const SEED_WINDOW = 1000000;',
      '',
      'module.exports = { SEED_WINDOW };',
      '',
    ].join('\n'));
    writeFile(tmpRoot, `${CTM_DIR}/lib/session-token-usage.js`, [
      "'use strict';",
      '',
      'const TIER = 200000;',
      '',
      'module.exports = { TIER };',
      '',
    ].join('\n'));
 // The tier literal moved here from session-token-usage.js: the leaf
 // keeps the same window-constant exemption, so a bare tier literal here must not fail.
    writeFile(tmpRoot, `${CTM_DIR}/lib/ctx-window-tiers.js`, [
      "'use strict';",
      '',
      'const CTX_WINDOW_TIERS = Object.freeze([200000, 1000000]);',
      '',
      'module.exports = { CTX_WINDOW_TIERS };',
      '',
    ].join('\n'));

    const result = run(tmpRoot);
    assert.equal(result.status, 0, result.stdout + result.stderr);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('a planted registry-row read outside the allowed functions in a G-4 function-scoped file fails G-4', () => {
  const tmpRoot = makeTmpRoot();
  try {
 // brain/models.js is function-scoped (G4_FUNCTION_SCOPED_FILES): only
 // upsertModelRegistryEntry / getModelFactsBootCensusRouteCounts may read
 // .max_context_tokens / .maxContextTokens / .context_window. A read in any OTHER named
 // function is the resolver-monopoly violation G-4 exists to catch.
    writeFile(tmpRoot, `${AGENT_DIR}/brain/models.js`, [
      "'use strict';",
      '',
      'function upsertModelRegistryEntry(input) {',
      '  return input;',
      '}',
      '',
      'function planted_leftover_reader(row) {',
      '  return row.max_context_tokens || 200;',
      '}',
      '',
      'module.exports = { upsertModelRegistryEntry, planted_leftover_reader };',
      '',
    ].join('\n'));

    const result = run(tmpRoot);
    assert.equal(result.status, 1, result.stdout + result.stderr);
    assert.match(
      result.stdout + result.stderr,
      new RegExp(`${reSrc(AGENT_DIR)}/brain/models\\.js:8: resolver-monopoly violation \\(G-4\\).*'planted_leftover_reader'`),
    );
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('a registry-row read inside an allowed function in a G-4 function-scoped file passes', () => {
  const tmpRoot = makeTmpRoot();
  try {
    writeFile(tmpRoot, `${AGENT_DIR}/brain/models.js`, [
      "'use strict';",
      '',
      'function upsertModelRegistryEntry(input) {',
      '  const maxContextTokens = input.maxContextTokens;',
      '  return { maxContextTokens };',
      '}',
      '',
      'module.exports = { upsertModelRegistryEntry };',
      '',
    ].join('\n'));

    const result = run(tmpRoot);
    assert.equal(result.status, 0, result.stdout + result.stderr);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('--report prints the allowlists and exits 0 even with a violation present', () => {
  const tmpRoot = makeTmpRoot();
  try {
    writeFile(tmpRoot, `${AGENT_DIR}/some-module.js`, 'const DEFAULT_CONTEXT_WINDOW = 200000;\n');
    const result = run(tmpRoot, ['--report']);
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.match(result.stdout, /G-4 function-scoped files/);
 // G-2b is now full-width, so this fixture trips BOTH G-2a (banned
 // identifier) and G-2b (the bare 200000 literal, no longer curated-file-only) -- 2
 // violations, not 1.
    assert.match(result.stdout, /2 violation\(s\)/);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('the ratchet: the real, current tree is clean (exit 0, no LINT_MODEL_FACTS_ROOT override)', () => {
  const result = spawnSync(process.execPath, [BIN], { cwd: REPO_ROOT, encoding: 'utf8' });
  assert.equal(result.status, 0, result.stdout + result.stderr);
});

// G-4 is FULL-WIDTH over every non-test *.js under the agent project, not a
// curated 7-file universe -- a new bypass resolver in ANY other file used to pass
// silently. The three tests below prove the full-width scan actually catches a bypass
// resolver in a file that was never on any allowlist.

test('a bypass resolver in a brand-new, unlisted file fails G-4 full-width', () => {
  const tmpRoot = makeTmpRoot();
  try {
    writeFile(tmpRoot, `${AGENT_DIR}/some/new/file.js`, [
      "'use strict';",
      '',
      'function pickWindow(row) {',
      '  const w = row.max_context_tokens || 200000;',
      '  return w;',
      '}',
      '',
      'module.exports = { pickWindow };',
      '',
    ].join('\n'));

    const result = run(tmpRoot);
    assert.equal(result.status, 1, result.stdout + result.stderr);
    assert.match(
      result.stdout + result.stderr,
      new RegExp(`${reSrc(AGENT_DIR)}/some/new/file\\.js:4: resolver-monopoly violation \\(G-4\\).*'\\.max_context_tokens'.*'pickWindow'`),
    );
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('an unlisted file with only a write (object-literal key) and a DDL-shaped string passes G-4', () => {
  const tmpRoot = makeTmpRoot();
  try {
    writeFile(tmpRoot, `${AGENT_DIR}/some/new/file.js`, [
      "'use strict';",
      '',
      'function projectModel(m) {',
      "  return { maxContextTokens: m.inputTokenLimit };",
      '}',
      '',
      "const DDL = 'max_context_tokens INTEGER';",
      '',
      'module.exports = { projectModel, DDL };',
      '',
    ].join('\n'));

    const result = run(tmpRoot);
    assert.equal(result.status, 0, result.stdout + result.stderr);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('a destructuring read of a decision identifier in an unlisted file fails G-4', () => {
  const tmpRoot = makeTmpRoot();
  try {
    writeFile(tmpRoot, `${AGENT_DIR}/some/new/file.js`, [
      "'use strict';",
      '',
      'function pickWindow(row) {',
      '  const { max_context_tokens } = row;',
      '  return max_context_tokens || 200000;',
      '}',
      '',
      'module.exports = { pickWindow };',
      '',
    ].join('\n'));

    const result = run(tmpRoot);
    assert.equal(result.status, 1, result.stdout + result.stderr);
    assert.match(
      result.stdout + result.stderr,
      new RegExp(`${reSrc(AGENT_DIR)}/some/new/file\\.js:4: resolver-monopoly violation \\(G-4\\).*'\\{max_context_tokens\\}'.*'pickWindow'`),
    );
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

// The header documented "a READ is NOT ... an assignment
// where the property access is the LHS" but findDecisionReads never implemented it -- a
// planted `row.max_context_tokens = 5;` in an unlisted file was flagged as a violation.

test('a plain assignment (`row.max_context_tokens = 5;`) in an unlisted file is a WRITE, not a read -- passes G-4', () => {
  const tmpRoot = makeTmpRoot();
  try {
    writeFile(tmpRoot, `${AGENT_DIR}/some/new/file.js`, [
      "'use strict';",
      '',
      'function setWindow(row) {',
      '  row.max_context_tokens = 5;',
      '  return row;',
      '}',
      '',
      'module.exports = { setWindow };',
      '',
    ].join('\n'));

    const result = run(tmpRoot);
    assert.equal(result.status, 0, result.stdout + result.stderr);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('a compound assignment (`row.max_context_tokens ||= 5;`) in an unlisted file still reads -- fails G-4', () => {
  const tmpRoot = makeTmpRoot();
  try {
    writeFile(tmpRoot, `${AGENT_DIR}/some/new/file.js`, [
      "'use strict';",
      '',
      'function setWindow(row) {',
      '  row.max_context_tokens ||= 5;',
      '  return row;',
      '}',
      '',
      'module.exports = { setWindow };',
      '',
    ].join('\n'));

    const result = run(tmpRoot);
    assert.equal(result.status, 1, result.stdout + result.stderr);
    assert.match(
      result.stdout + result.stderr,
      new RegExp(`${reSrc(AGENT_DIR)}/some/new/file\\.js:4: resolver-monopoly violation \\(G-4\\).*'\\.max_context_tokens'.*'setWindow'`),
    );
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('a comparison (`if (row.max_context_tokens === 5)`) in an unlisted file is a read -- fails G-4', () => {
  const tmpRoot = makeTmpRoot();
  try {
    writeFile(tmpRoot, `${AGENT_DIR}/some/new/file.js`, [
      "'use strict';",
      '',
      'function checkWindow(row) {',
      '  if (row.max_context_tokens === 5) return true;',
      '  return false;',
      '}',
      '',
      'module.exports = { checkWindow };',
      '',
    ].join('\n'));

    const result = run(tmpRoot);
    assert.equal(result.status, 1, result.stdout + result.stderr);
    assert.match(
      result.stdout + result.stderr,
      new RegExp(`${reSrc(AGENT_DIR)}/some/new/file\\.js:4: resolver-monopoly violation \\(G-4\\).*'\\.max_context_tokens'.*'checkWindow'`),
    );
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

// Model management: tools/lint-model-roles.js keeps model choice in one place.
const { describe } = require('node:test');
const ROLES_BIN = binScript('lint-model-roles.js', __dirname);
const rolesLint = require('../tools/lint-model-roles.js');

describe('lint-model-roles', () => {
  const scan = (files, allowList = []) => {
    const tmpRoot = makeTmpRoot();
    try {
      for (const [rel, body] of Object.entries(files)) writeFile(tmpRoot, rel, body);
      return rolesLint.scanTree(tmpRoot, allowList).findings;
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  };
  const rules = (findings) => findings.map((f) => f.rule);

  test('the real tree exits 0', () => {
    const result = spawnSync(process.execPath, [ROLES_BIN], { encoding: 'utf8' });
    assert.equal(result.status, 0, result.stdout + result.stderr);
  });

  test('env read of MEMDA_MODEL / destructure / serverConfig read fails', () => {
    assert.deepEqual(rules(scan({ [`${AGENT_DIR}/a.js`]: 'const m = process.env.MEMDA_MODEL;\n' })), ['R-1']);
    assert.deepEqual(rules(scan({ [`${AGENT_DIR}/a.js`]: 'const { MEMDA_PROVIDER } = process.env;\n' })), ['R-1']);
    assert.deepEqual(rules(scan({ [`${CTM_DIR}/lib/a.js`]: 'const m = serverConfig.MEMDA_MODEL_FAST;\n' })), ['R-1']);
    assert.deepEqual(rules(scan({ [`${AGENT_DIR}/a.js`]: "// process.env.MEMDA_MODEL\nconst s = 'process.env.MEMDA_MODEL';\n" })), []);
  });

  test('assignment to process.env.MEMDA_MODEL and `.env` string writes fail', () => {
    assert.deepEqual(rules(scan({ [`${AGENT_DIR}/a.js`]: "process.env.MEMDA_MODEL = 'x';\n" })), ['R-2']);
    assert.deepEqual(rules(scan({ [`${AGENT_DIR}/a.js`]: 'const line = `MEMDA_PROVIDER=${p}`;\n' })), ['R-2']);
    assert.deepEqual(rules(scan({ [`${AGENT_DIR}/a.js`]: "const k = 'MEMDA_MODEL=';\n" })), ['R-2']);
  });

  test('a literal task that is not a TASK_ROLE key or role fails', () => {
    assert.deepEqual(rules(scan({ [`${AGENT_DIR}/a.js`]: "completeForRole({ task: 'made_up_task', prompt: 'x' });\n" })), ['R-3']);
    assert.deepEqual(rules(scan({ [`${AGENT_DIR}/a.js`]: "callBackgroundLlm(p, { feature: 'nope' });\n" })), ['R-3']);
    assert.deepEqual(rules(scan({ [`${AGENT_DIR}/a.js`]: "completeForRole({ task: 'chat', prompt: 'x' });\n" })), []);
  });

  test('decision shapes (i)-(iv) fail', () => {
    assert.deepEqual(rules(scan({ [`${AGENT_DIR}/a.js`]: "const m = cfg.model || 'claude-haiku-4-5';\n" })), ['R-4']);
    assert.deepEqual(rules(scan({ [`${AGENT_DIR}/a.js`]: "const m = x ?? 'gpt-5-mini';\n" })), ['R-4']);
    assert.deepEqual(rules(scan({ [`${AGENT_DIR}/a.js`]: "const o = { judgeModel: 'claude-haiku-4-5' };\n" })), ['R-4']);
    assert.deepEqual(rules(scan({ [`${AGENT_DIR}/a.js`]: "const DEFAULT_MODEL = 'claude-sonnet-5';\n" })), ['R-4']);
    assert.deepEqual(rules(scan({ [`${AGENT_DIR}/a.js`]: "await _testStoredProvider('google', 'gemini-2.5-flash');\n" })), ['R-4']);
  });

  test('regex family test, lookup table, alias list, comment and prose pass', () => {
    assert.deepEqual(rules(scan({ [`${AGENT_DIR}/a.js`]: 'const ok = /^gemma4:/.test(id) || /^claude-opus-5/.test(id);\n' })), []);
    assert.deepEqual(rules(scan({ [`${AGENT_DIR}/a.js`]: "const NAMES = { 'claude-opus-5': 'Claude Opus 5', 'gpt-5-mini': 'GPT 5 mini' };\n" })), []);
    assert.deepEqual(rules(scan({ [`${AGENT_DIR}/a.js`]: "const hit = ['kimi', 'kimi-k2.6'].includes(id);\n" })), []);
    assert.deepEqual(rules(scan({ [`${AGENT_DIR}/a.js`]: "// x || 'claude-opus-5'\nconst msg = 'use claude-opus-5 here';\n" })), []);
  });

  test('portkey base-url / header tests in public/ fail; outside public/ they do not', () => {
    assert.deepEqual(rules(scan({ [`${CTM_DIR}/public/js/a.js`]: 'if (/portkey\\.ai/.test(u)) {}\n' })), ['R-5']);
    assert.deepEqual(rules(scan({ [`${CTM_DIR}/public/js/a.js`]: "var h = headers['x-portkey-config'];\n" })), ['R-5']);
    assert.deepEqual(rules(scan({ [`${CTM_DIR}/lib/a.js`]: "var h = headers['x-portkey-config'];\n" })), []);
  });

  test('a model literal in a delegate SKILL.md template fails; the clean templates and a missing one pass', () => {
    const T = rolesLint.DELEGATE_TEMPLATES;
    const clean = 'Call the Agent tool with `model: <result.model>`.\n';
    assert.deepEqual(rules(scan({ [T[0]]: clean, [T[1]]: clean })), []);
    assert.deepEqual(rules(scan({})), []);
    for (const literal of ['model: "sonnet"', 'Use Sonnet as default', 'gpt-5.6-terra', 'claude-opus-5', 'an Opus worker', 'haiku', 'fable', 'gpt-5.5']) {
      const f = scan({ [T[0]]: clean, [T[1]]: `${clean}Spawn with ${literal} now.\n` });
      assert.deepEqual(rules(f), ['R-6'], literal);
      assert.equal(f[0].file, T[1]);
      assert.equal(f[0].line, 2);
    }
 // a bare word that only contains an alias is not a literal
    assert.deepEqual(rules(scan({ [T[0]]: 'sonnets and haikus and the opuses\n' })), []);
 // CLI: names file:line R-6 and exits 1
    const tmpRoot = makeTmpRoot();
    try {
      writeFile(tmpRoot, T[0], 'x\nmodel: "sonnet"\n');
      const r = spawnSync(process.execPath, [ROLES_BIN], { encoding: 'utf8', env: { ...process.env, LINT_MODEL_ROLES_ROOT: tmpRoot } });
      assert.equal(r.status, 1, r.stdout + r.stderr);
      assert.match(r.stderr, /delegate-worker\/templates\/claude\/SKILL\.md:2 R-6 /);
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  test('allow-list entries suppress a matching finding; stale entries are findings', () => {
    const src = 'function seed() { return process.env.MEMDA_MODEL; }\n';
    const entry = { rule: 'R-1', path: `${AGENT_DIR}/a.js`, fn: 'seed', reason: 'boot seed' };
    assert.deepEqual(scan({ [`${AGENT_DIR}/a.js`]: src }, [entry]), []);
 // zero matches
    assert.ok(scan({ [`${AGENT_DIR}/a.js`]: 'const x = 1;\n' }, [entry]).some((f) => f.stale));
 // path gone
    assert.ok(scan({ [`${AGENT_DIR}/b.js`]: 'const x = 1;\n' }, [entry]).some((f) => f.stale && /no longer exists/.test(f.excerpt)));
 // fn gone
    assert.ok(scan({ [`${AGENT_DIR}/a.js`]: 'const m = process.env.MEMDA_MODEL;\n' }, [entry]).some((f) => f.stale && /fn no longer occurs/.test(f.excerpt)));
 // CLI prints STALE and exits 1 under a root override with an allow-list file
    const tmpRoot = makeTmpRoot();
    try {
      writeFile(tmpRoot, `${AGENT_DIR}/a.js`, 'const x = 1;\n');
      const listFile = path.join(tmpRoot, 'allow.json');
      fs.writeFileSync(listFile, JSON.stringify([entry]));
      const r = spawnSync(process.execPath, [ROLES_BIN], { encoding: 'utf8', env: { ...process.env, LINT_MODEL_ROLES_ROOT: tmpRoot, LINT_MODEL_ROLES_ALLOWLIST: listFile } });
      assert.equal(r.status, 1);
      assert.match(r.stderr, /STALE allow-list entry/);
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  test('allow-list matching is exact on path and owning fn: an old-wrapper path or a sibling fn in the member suppresses nothing', () => {
    const wrapper = `${CTM_DIR}/public/js/app/split.js`;
    const member = `${CTM_DIR}/public/js/app/split/parts/01.js`;
    const files = {
      [wrapper]: '// wrapper: no code\n',
      [member]: [
        "function gatewayUrl() { return 'https://api.portkey.ai'; }",
        "function classifyRow(u) { return /portkey\\.ai/.test(u); }",
        '',
      ].join('\n'),
    };
    const reason = 'gateway setup';
 // the entry left on the old wrapper path: the member finding stays and the entry is stale
    const atWrapper = scan(files, [{ rule: 'R-5', path: wrapper, fn: 'gatewayUrl', reason }]);
    assert.deepEqual(atWrapper.filter((f) => !f.stale).map((f) => `${f.file}:${f.line} ${f.rule} ${f.fn}`), [
      `${member}:1 R-5 gatewayUrl`,
      `${member}:2 R-5 classifyRow`,
    ]);
    assert.ok(atWrapper.some((f) => f.stale && f.file === wrapper && /fn no longer occurs/.test(f.excerpt)));
 // the entry on the member path covers its own fn only; the sibling fn's finding remains
    const atMember = scan(files, [{ rule: 'R-5', path: member, fn: 'gatewayUrl', reason }]);
    assert.deepEqual(atMember.map((f) => `${f.file}:${f.line} ${f.rule} ${f.fn}${f.stale ? ' stale' : ''}`), [
      `${member}:2 R-5 classifyRow`,
    ]);
  });

  test('a copy of `process.env.MEMDA_MODEL || getDefaultModel()` fails R-1 via the CLI', () => {
    const tmpRoot = makeTmpRoot();
    try {
      writeFile(tmpRoot, `${AGENT_DIR}/copy.js`, "function pick() { return process.env.MEMDA_MODEL || getDefaultModel(); }\n");
      const r = spawnSync(process.execPath, [ROLES_BIN], { encoding: 'utf8', env: { ...process.env, LINT_MODEL_ROLES_ROOT: tmpRoot } });
      assert.equal(r.status, 1, r.stdout + r.stderr);
      assert.match(r.stderr, new RegExp(`${reSrc(AGENT_DIR)}/copy\\.js:1 R-1 `));
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});
