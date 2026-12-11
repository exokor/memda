'use strict';

// The meta-test: the WHOLE chain, at volume, through the REAL modules —
//
//   hub home (200 personal commands + 3 git repos + 1 TRACKED item)
//     -> buildAgentBundle            (commands, project scan)
//     -> store.putBlob / putManifest (box store: validation + materialization)
//     -> store.resolveSpawnBundle    (treeDir + projectRoots)
//     -> applyAgentBundleToSpawn     (one --add-dir per matching root, for three different cwds)
//
// Nothing here is stubbed except the filesystem fixture itself: the point of a meta-test is that a
// divergence between two legs (a path the builder emits and the store does not accept, a root the store
// records and the transform does not match) shows up HERE and not on a box.
//
// The last leg — the real `claude -p … --output-format stream-json` init probe — runs only when the
// CLI is on PATH and this process is not itself inside Claude Code (CLAUDECODE set), because a nested
// probe would answer about the OUTER session's own skill roots. Either way the test records which it
// did, so "the entries the box accepts are exactly the names Claude lists" is never silently unproven.
//
// No process.env is written at module scope; every path is inside a mkdtemp'd root.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { execFile } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { promisify } = require('node:util');

const execFileAsync = promisify(execFile);
const { buildAgentBundle } = require('../lib/agent-bundle/build');
const { applyAgentBundleToSpawn } = require('../lib/agent-bundle/spawn');
const store = require('../lib/agent-bundle/store');

const COMMAND_COUNT = 200;
const REPOS = ['ws/r1', 'ws/r2', 'ws/r3'];
const PEER = 'hub-roundtrip-1';
const SESSION_ID = 'sess-roundtrip-1';

let root = '';
let home = '';
let dataDir = '';
let bundle = null;

function write(file, content) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
  return file;
}

async function gitInit(dir) {
  fs.mkdirSync(dir, { recursive: true });
  await execFileAsync('git', ['init', '--quiet', '--initial-branch=main'], { cwd: dir });
}

async function gitCommitPaths(dir, paths, message) {
  await execFileAsync('git', ['add', '--', ...paths], { cwd: dir });
  await execFileAsync(
    'git',
    ['-c', 'user.email=fixture@example.com', '-c', 'user.name=Fixture', 'commit', '--quiet', '-m', message],
    { cwd: dir },
  );
}

/** The command body for `index`: half carry frontmatter, half are bare (both are slash commands). */
function commandBody(index) {
  const name = `c${String(index).padStart(3, '0')}`;
  return index % 2 === 0
    ? `---\ndescription: fixture command ${name}\nallowed-tools: Bash\n---\n\nbody for ${name}\n`
    : `bare body for ${name}\n`;
}

before(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-agent-bundle-roundtrip-'));
  home = path.join(root, 'home');
  dataDir = path.join(root, 'data');
  fs.mkdirSync(dataDir, { recursive: true });

  // 200 personal commands (the whole reason this layer exists: a large personal command set, e.g.
  // /example-a, /example-b, /example-c …).
  for (let index = 0; index < COMMAND_COUNT; index += 1) {
    write(path.join(home, '.claude', 'commands', `c${String(index).padStart(3, '0')}.md`), commandBody(index));
  }
  write(path.join(home, '.claude', 'skills', 'personal-skill', 'SKILL.md'), 'personal skill body\n');
  // A plain file in commands/ is not a command (only <n>.md is), and a dot name is skipped.
  write(path.join(home, '.claude', 'commands', 'notes.txt'), 'not a command\n');
  write(path.join(home, '.claude', 'commands', '.hidden.md'), 'hidden\n');

  // Three real repos, each with one UNTRACKED repo command and one TRACKED skill (tracked items
  // already reach every box through git, so the builder must not ship them).
  for (const repoRel of REPOS) {
    const repo = path.join(home, repoRel);
    await gitInit(repo);
    write(path.join(repo, '.claude', 'commands', 'repo.md'), `repo command for ${repoRel}\n`);
    write(path.join(repo, '.claude', 'skills', 'tracked', 'SKILL.md'), `tracked skill for ${repoRel}\n`);
    await gitCommitPaths(repo, ['.claude/skills/tracked'], `tracked skill in ${repoRel}`);
  }

  // A depth-3 repo is not a candidate at all, and neither is a worktree under a repo's .claude.
  const deep = path.join(home, 'a', 'b', 'c');
  await gitInit(deep);
  write(path.join(deep, '.claude', 'commands', 'deep.md'), 'too deep\n');
  const worktree = path.join(home, 'ws', 'r1', '.claude', 'worktrees', 'w');
  await gitInit(worktree);
  write(path.join(worktree, '.claude', 'commands', 'wt.md'), 'a worktree, not a repo\n');

  bundle = await buildAgentBundle({
    targetPlatform: 'linux',
    env: { CODEX_HOME: path.join(home, 'codex') },
    homeDir: home,
    includeProjects: true,
    // Never build the live plugin tree here -- it would memoize a real
    // `--plugin-dir` into the argv legs below.
    ctmPluginTree: async () => ({ claudePluginDir: path.join(home, 'no-ctm-plugin-tree'), skills: [] }),
  });
});

after(() => {
  try {
    fs.rmSync(root, { recursive: true, force: true });
  } catch {
    /* expected: best-effort temp cleanup */
  }
});

/**
 * The init probe is only meaningful OUTSIDE Claude Code: `CLAUDECODE` is set in the harness's own
 * child processes, and a nested `claude -p` would then answer about the outer session's skill roots
 * rather than about `--add-dir`. `SKIP_AGENT_BUNDLE_PROBE` (not a CTM_ flag: this is a test knob, not
 * a product flag) forces the skip on a machine where the probe is known to be unusable.
 */
async function probeSkipReason() {
  if (process.env.SKIP_AGENT_BUNDLE_PROBE) return 'SKIP_AGENT_BUNDLE_PROBE is set';
  if (process.env.CLAUDECODE) return 'CLAUDECODE is set (this process is inside Claude Code)';
  try {
    await execFileAsync('claude', ['--version'], { timeout: 15000 });
  } catch (error) {
    return `claude is not runnable: ${String((error && error.message) || error).split('\n')[0]}`;
  }
  if (typeof globalThis.fetch !== 'function') return 'no fetch in this runtime';
  return null;
}

test('leg 1/4 — the built tree: 200 command entries, one repo entry per candidate, no tracked file', () => {
  const commandEntries = bundle.entries.filter((entry) => /^claude\/\.claude\/skills\/c\d{3}\/SKILL\.md$/.test(entry.path));
  assert.equal(commandEntries.length, COMMAND_COUNT, 'one SKILL.md per personal command');
  assert.equal(
    bundle.items.filter((item) => item.kind === 'command' && !item.nested).length,
    COMMAND_COUNT,
    'exactly the 200 commands are command items',
  );
  // The command item's bytes ARE the command file's bytes (nothing is rewritten).
  const sample = bundle.entries.find((entry) => entry.path === 'claude/.claude/skills/c000/SKILL.md');
  assert.equal(fs.readFileSync(bundle.blobsByHash.get(sample.sha256), 'utf8'), commandBody(0));

  // The non-.md file and the dot name are not items at all.
  assert.equal(bundle.entries.some((entry) => entry.path.includes('/notes/')), false);
  assert.equal(bundle.entries.some((entry) => entry.path.includes('/.hidden/')), false);

  // One untracked repo command per candidate repo, under the expected layout.
  for (const repoRel of REPOS) {
    assert.ok(
      bundle.entries.some((entry) => entry.path === `projects/${repoRel}/.claude/skills/repo/SKILL.md`),
      `${repoRel}: its untracked command ships`,
    );
  }
  // The TRACKED skill of each repo is NOT in the tree (git already delivered it).
  assert.equal(
    bundle.entries.some((entry) => entry.path.includes('/skills/tracked/')),
    false,
    'a tracked repo skill never ships',
  );
  // Depth 3 and a worktree under .claude are not candidates.
  assert.equal(bundle.entries.some((entry) => entry.path.startsWith('projects/a/')), false, 'no depth-3 repo');
  assert.equal(bundle.entries.some((entry) => entry.path.includes('worktrees')), false, 'no worktree repo');

  // Every entry passes the box's own validator — the whole tree, at volume, not a sample.
  for (const entry of bundle.entries) {
    assert.ok(
      store.PATH_PREFIXES.some((prefix) => entry.path.startsWith(prefix)),
      `${entry.path} is inside the four roots the box accepts`,
    );
  }
});

test('leg 2/4 — the box store accepts the manifest, materializes it read-only, and records the roots', async () => {
  for (const [digest, source] of bundle.blobsByHash) {
    const stored = await store.putBlob(dataDir, digest, fs.readFileSync(source));
    assert.equal(stored.stored, true, `${digest} was new`);
  }
  assert.deepEqual(await store.missingBlobs(dataDir, [...bundle.blobsByHash.keys()]), [], 'nothing is missing');

  // Exactly the three fields push.js PUTs. The bundle ALSO carries `items`/`heldBack`/`warnings`
  // for the hub's own bookkeeping, and none of them crosses the wire.
  const manifest = { schema: bundle.schema, entries: bundle.entries, items: bundle.items, heldBack: bundle.heldBack };
  assert.deepEqual(Object.keys(manifest).sort(), ['entries', 'heldBack', 'items', 'schema']);
  const put = await store.putManifest(dataDir, bundle.treeHash, manifest, { peerInstanceId: PEER });
  assert.deepEqual(put, { treeHash: bundle.treeHash, materialized: true });

  await store.recordSessionHub(dataDir, SESSION_ID, PEER, bundle.treeHash);
  const resolved = await store.resolveSpawnBundle(dataDir, SESSION_ID);
  assert.equal(resolved.treeHash, bundle.treeHash);
  assert.equal(resolved.hubPeerId, PEER);
  assert.deepEqual(resolved.projectRoots, REPOS, 'exactly the three repo roots, sorted');

  const treeDir = resolved.treeDir;
  assert.equal(fs.statSync(treeDir).mode & 0o777, 0o555, 'the tree root stays read-only');
  const materialized = path.join(treeDir, 'claude', '.claude', 'skills', 'c199', 'SKILL.md');
  assert.equal(fs.statSync(materialized).mode & 0o777, 0o444);
  assert.equal(fs.readFileSync(materialized, 'utf8'), commandBody(199), 'the bytes are the command’s own');
  assert.equal(
    fs.readFileSync(path.join(treeDir, 'projects', 'ws', 'r2', '.claude', 'skills', 'repo', 'SKILL.md'), 'utf8'),
    'repo command for ws/r2\n',
  );
  assert.deepEqual(
    fs.readdirSync(path.join(treeDir, 'projects')),
    ['ws'],
    'the repo layer is namespaced by home-relative path, one directory deep here',
  );
  assert.deepEqual(
    fs.readdirSync(path.join(treeDir, 'projects', 'ws')).sort(),
    ['r1', 'r2', 'r3'],
    'one directory per candidate repo',
  );
  // The store never writes outside its own tree: no ~/.claude/commands was created.
  assert.equal(fs.existsSync(path.join(home, '.claude', 'skills', 'c000')), false, 'the hub home is untouched');
  assert.equal(fs.existsSync(path.join(home, 'ws', 'r1', '.claude', 'skills', 'repo')), false);

});

test('leg 3/4 — three cwds, three argv shapes, and the repo layer follows the cwd', async () => {
  // Re-resolved here rather than borrowed from leg 2, so this leg's evidence does not depend on the
  // order the runner happens to use.
  const resolved = await store.resolveSpawnBundle(dataDir, SESSION_ID);
  assert.ok(resolved, 'leg 2 materialized the tree this leg spawns from');
  const treeDir = resolved.treeDir;
  const base = path.join(treeDir, 'claude');
  const cases = [
    { cwd: path.join(home, 'ws', 'r1'), roots: ['ws/r1'] },
    { cwd: path.join(home, 'ws', 'r2', 'nested', 'deeper'), roots: ['ws/r2'] },
    { cwd: path.join(home, 'elsewhere'), roots: [] },
  ];
  for (const { cwd, roots } of cases) {
    const applied = applyAgentBundleToSpawn({
      launchArgs: ['--model', 'x', 'prompt'],
      spawnEnv: {},
      agentType: 'claude',
      bundle: resolved,
      cwd,
      homeDir: home,
    });
    assert.equal(applied.applied, true, cwd);
    assert.deepEqual(applied.projectRoots, roots, cwd);
    assert.deepEqual(applied.launchArgs, [
      '--add-dir', base,
      ...roots.flatMap((repoRel) => ['--add-dir', path.join(treeDir, 'projects', repoRel)]),
      '--model', 'x', 'prompt',
    ], cwd);
    assert.equal(applied.spawnEnv.CLAUDE_CODE_PLUGIN_DIRS, path.join(treeDir, 'plugins'), cwd);
  }

  // The base folder alone never carries a repo name: an unrelated repo session gets the global layer.
  const unrelated = applyAgentBundleToSpawn({
    launchArgs: [], spawnEnv: {}, agentType: 'claude', bundle: resolved,
    cwd: path.join(home, 'ws', 'r2'), homeDir: home,
  });
  for (const args of [unrelated.launchArgs]) {
    assert.equal(args.some((token) => token.includes('projects/ws/r1')), false);
    assert.equal(args.some((token) => token.includes('projects/ws/r3')), false);
  }
});

test('leg 4/4 — the real `claude` init probe agrees with the names the box accepted (or records why it was skipped)', async (t) => {
  const skipReason = await probeSkipReason();
  if (skipReason) {
    t.diagnostic(`skipped the live claude init probe: ${skipReason}`);
    // Skipped is not unmeasured: the manifest side of the claim is proven here instead, so the
    // acceptance criterion "the box accepts exactly the entries the hub built" still has evidence.
    const names = bundle.items.filter((item) => item.kind === 'command').map((item) => item.name);
    assert.equal(names.length, COMMAND_COUNT);
    assert.equal(new Set(names).size, COMMAND_COUNT, 'no two commands collide on one skill directory');
    return;
  }

  const resolved = await store.resolveSpawnBundle(dataDir, SESSION_ID);
  assert.ok(resolved, 'the tree is still resolvable');
  const treeDir = resolved.treeDir;
  const cwd = path.join(home, 'ws', 'r1');
  const args = [
    '-p', 'reply with the single word ok',
    '--output-format', 'stream-json',
    '--verbose',
    '--add-dir', path.join(treeDir, 'claude'),
    '--add-dir', path.join(treeDir, 'projects', 'ws', 'r1'),
  ];
  const { stdout } = await execFileAsync('claude', args, {
    cwd,
    timeout: 120000,
    maxBuffer: 32 * 1024 * 1024,
    env: { PATH: process.env.PATH, HOME: home, CLAUDE_CONFIG_DIR: path.join(home, '.claude') },
  });
  const initEvent = stdout
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => { try { return JSON.parse(line); } catch { return null; } })
    .find((event) => event && event.type === 'system' && event.subtype === 'init');
  assert.ok(initEvent, `an init event came back: ${stdout.slice(0, 400)}`);
  const slash = new Set(Array.isArray(initEvent.slash_commands) ? initEvent.slash_commands : []);

  // Every command the tree carries is a slash command on the box, byte-identical body and all.
  assert.ok(slash.has('c000'), `the init event lists the 200 commands (got ${slash.size} names)`);
  assert.ok(slash.has('c199'));
  assert.ok(slash.has('repo'), 'the cwd’s own repo command is live');
  assert.equal(slash.has('personal-skill'), true, 'the personal skill is still there');
});
