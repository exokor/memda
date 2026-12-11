'use strict';

const { describe, test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
// An underscore in the tmpdir (macOS /var/folders/xx/xx_xx/T) cannot be recovered from a dash-encoded
// project entry name, so fixtures that exercise the cwd heuristic live under an underscore-free root.
const TMP_ROOT = os.tmpdir().includes('_') && fs.existsSync('/tmp') ? fs.realpathSync('/tmp') : os.tmpdir();
const path = require('path');
const { testFetch } = require('../../../tools/test-http');

const {
  resolveResumeCwd,
  resolveResumeCwdFallback,
  encodeClaudeProjectEntry,
  decodeClaudeProjectEntry,
  deriveClaudeTranscriptPath,
  samePath,
} = require('../lib/resume-cwd');

// Ground truth: a byte-for-byte port of Claude Code's project-dir encoder
// (function `BS` in the Claude binary, v2.1.183):
//   BS(e){let t=e.replace(/[^a-zA-Z0-9]/g,"-");if(t.length<=200)return t;
//          return `${t.slice(0,200)}-${Math.abs(abe(e)).toString(36)}`}
//   abe(e){let t=0;for(let n=0;n<e.length;n++)t=(t<<5)-t+e.charCodeAt(n)|0;return t}
// CTM must predict the SAME directory name or resume/restore is wrongly blocked.
function claudeRealEncode(p) {
  const dashed = p.replace(/[^a-zA-Z0-9]/g, '-');
  if (dashed.length <= 200) return dashed;
  let h = 0;
  for (let i = 0; i < p.length; i++) h = (h << 5) - h + p.charCodeAt(i) | 0;
  return `${dashed.slice(0, 200)}-${Math.abs(h).toString(36)}`;
}

describe('resume cwd resolution', () => {
  test('keeps an existing worktree cwd unchanged', () => {
    const repo = fs.mkdtempSync(path.join(TMP_ROOT, 'ctm-resume-cwd-repo-'));
    const worktree = path.join(repo, '.claude', 'worktrees', 'feature-a');
    fs.mkdirSync(worktree, { recursive: true });
    try {
      const result = resolveResumeCwd(worktree);
      assert.strictEqual(result.missingWorktree, false);
      assert.strictEqual(result.effectiveCwd, worktree);
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });

  test('describes a deleted Claude worktree and offers the project root fallback', () => {
    const repo = fs.mkdtempSync(path.join(TMP_ROOT, 'ctm-resume-cwd-repo-'));
    const worktree = path.join(repo, '.claude', 'worktrees', 'feature-a');
    try {
      const result = resolveResumeCwd(worktree);
      assert.strictEqual(result.missingWorktree, true);
      assert.strictEqual(result.namespace, 'claude');
      assert.strictEqual(result.worktreeName, 'feature-a');
      assert.strictEqual(result.projectRoot, repo);
      assert.strictEqual(result.projectRootExists, true);
      assert.strictEqual(result.effectiveCwd, repo);
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });

  test('describes a deleted Memda worktree with the Memda namespace', () => {
    const repo = fs.mkdtempSync(path.join(TMP_ROOT, 'ctm-resume-cwd-repo-'));
    const worktree = path.join(repo, '.memda', 'worktrees', 'agent-a');
    try {
      const result = resolveResumeCwd(worktree);
      assert.strictEqual(result.missingWorktree, true);
      assert.strictEqual(result.namespace, 'memda');
      assert.strictEqual(result.worktreeName, 'agent-a');
      assert.strictEqual(result.projectRoot, repo);
      assert.strictEqual(result.effectiveCwd, repo);
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });

  test('server fallback only changes cwd when the project root exists', () => {
    const repo = fs.mkdtempSync(path.join(TMP_ROOT, 'ctm-resume-cwd-repo-'));
    const worktree = path.join(repo, '.claude', 'worktrees', 'gone');
    try {
      const fallback = resolveResumeCwdFallback(worktree);
      assert.strictEqual(fallback.changed, true);
      assert.strictEqual(fallback.cwd, repo);
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
    }

    const missingRepoWorktree = path.join(TMP_ROOT, 'ctm-resume-cwd-missing-root', '.claude', 'worktrees', 'gone');
    const fallback = resolveResumeCwdFallback(missingRepoWorktree);
    assert.strictEqual(fallback.changed, false);
    assert.strictEqual(fallback.cwd, missingRepoWorktree);
  });

  test('samePath treats an existing symlink and its real path as one directory', () => {
    const root = fs.mkdtempSync(path.join(TMP_ROOT, 'ctm-resume-cwd-alias-'));
    const target = path.join(root, 'target');
    const alias = path.join(root, 'alias');
    fs.mkdirSync(target);
    fs.symlinkSync(target, alias, 'dir');
    try {
      assert.strictEqual(samePath(alias, target), true);
      assert.strictEqual(samePath(path.join(alias, 'missing'), path.join(target, 'missing')), false);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('claude project-entry encoding matches Claude Code exactly', () => {
  // These paths do not exist on disk, so canonicalizeClaudeProjectPath's
  // realpathSync falls back to the resolved path verbatim — letting us assert
  // the pure encoding without touching the filesystem.
  const enc = (p) => encodeClaudeProjectEntry(p);

  test('REGRESSION: a dot in a path segment (e.g. first.last username) maps to a dash', () => {
    // The bug: CTM left the embedded dot intact ("-Users-example-jane.doe-ws"),
    // so resume preflight mismatched Claude's real "-Users-example-jane-doe-ws"
    // dir and blocked restore with "Terminal restore failed".
    assert.strictEqual(enc('/Users/example-jane.doe/ws'), '-Users-example-jane-doe-ws');
    assert.strictEqual(enc('/Users/example-jane.doe/ws'), claudeRealEncode('/Users/example-jane.doe/ws'));
  });

  test('hidden dir (leading-dot segment) still collapses to a double dash', () => {
    assert.strictEqual(enc('/Users/example-x/.claude/foo'), '-Users-example-x--claude-foo');
    assert.strictEqual(enc('/Users/example-x/.config'), claudeRealEncode('/Users/example-x/.config'));
  });

  test('real hyphens in a segment are preserved', () => {
    assert.strictEqual(enc('/Users/example-a/my-proj'), '-Users-example-a-my-proj');
  });

  test('underscores and spaces map to dashes (Claude replaces every non-alphanumeric)', () => {
    assert.strictEqual(enc('/Users/example-a/my_proj'), '-Users-example-a-my-proj');
    assert.strictEqual(enc('/Users/example-a/my proj'), '-Users-example-a-my-proj');
    assert.strictEqual(enc('/Users/example-a/my_proj'), claudeRealEncode('/Users/example-a/my_proj'));
  });

  test('a very long path is truncated to 200 chars + a base36 hash, like Claude', () => {
    const deep = '/Users/example-jane.doe/' + Array.from({ length: 40 }, (_, i) => `segment_${i}`).join('/');
    assert.strictEqual(enc(deep), claudeRealEncode(deep));
    assert.ok(enc(deep).length <= 200 + 1 + 8, 'encoded length is capped');
  });
});

// deriveClaudeTranscriptPath is the derivation a resume preflight uses when
// agent_sessions.jsonl_path is empty. Pure: no fs, no directory scan -- which path Claude Code
// would have written is a function of (cwd, session id, config dir) alone.
describe('deriveClaudeTranscriptPath', () => {
  test('defaults the home dir to $HOME and joins projects/<entry>/<id>.jsonl', () => {
    const entry = encodeClaudeProjectEntry('/tmp/project');
    assert.strictEqual(
      deriveClaudeTranscriptPath({ cwd: '/tmp/project', agentSessionId: 'abc-123' }),
      path.join(process.env.HOME, '.claude', 'projects', entry, 'abc-123.jsonl'),
    );
  });

  test('an explicit homeDir replaces $HOME', () => {
    const entry = encodeClaudeProjectEntry('/tmp/project', { homeDir: '/home/user' });
    assert.strictEqual(
      deriveClaudeTranscriptPath({ cwd: '/tmp/project', agentSessionId: 'abc-123', homeDir: '/home/user' }),
      path.join('/home/user', '.claude', 'projects', entry, 'abc-123.jsonl'),
    );
  });

  test('an explicit claudeConfigDir wins over homeDir ($CLAUDE_CONFIG_DIR)', () => {
    const entry = encodeClaudeProjectEntry('/tmp/project');
    assert.strictEqual(
      deriveClaudeTranscriptPath({ cwd: '/tmp/project', agentSessionId: 'abc-123', homeDir: '/home/user', claudeConfigDir: '/cfg/claude' }),
      path.join('/cfg/claude', 'projects', entry, 'abc-123.jsonl'),
    );
  });

  test('a missing cwd or session id throws a TypeError instead of deriving a wrong path', () => {
    assert.throws(() => deriveClaudeTranscriptPath({ cwd: '', agentSessionId: 'abc' }), TypeError);
    assert.throws(() => deriveClaudeTranscriptPath({ cwd: '   ', agentSessionId: 'abc' }), TypeError);
    assert.throws(() => deriveClaudeTranscriptPath({ cwd: '/tmp/project', agentSessionId: '' }), TypeError);
    assert.throws(() => deriveClaudeTranscriptPath({}), TypeError);
  });
});

// ---- updateAgentSessionTranscriptLink against a REAL core DB ----
// Moved here from tests/worker-retention.test.js: the guarded statement's safety
// property is the WHERE clause itself, which that file's in-memory fake cannot execute, so this is
// the one resume test that needs the real schema -- and a real sqlite handle makes it
// integration tier (tools/classify-test-tier.js flags `require('../db')` as a heavy require), not
// unit. withClonedDb copies the process-wide template (tests/helpers/temp-db.js) instead of
// rebuilding the DDL, the same pattern tests/conversation-self-link-adoption.test.js uses.
{
const { withClonedDb } = require('../tests/helpers/temp-db');
const { describe, it } = require('node:test');
const crypto = require('node:crypto');
const dbModule = require('../db');

describe('updateAgentSessionTranscriptLink (real core DB)', () => {
  it('fills an empty or NULL link, never overwrites a non-empty one, and writes nothing for an empty path', async () => {
    await withClonedDb(async () => {
      const id = `agent-link-${crypto.randomUUID()}`;
      dbModule.upsertAgentSessionIdentity(id, { provider: 'claude' });
      assert.equal(String(dbModule.getAgentSession(id).jsonl_path || ''), '', 'precondition: the row starts unlinked');

      // Fills an empty link.
      assert.deepEqual(dbModule.updateAgentSessionTranscriptLink(id, '/tmp/claude-config/projects/-tmp-project/provider-session-1.jsonl'), { updated: 1 });
      assert.equal(dbModule.getAgentSession(id).jsonl_path, '/tmp/claude-config/projects/-tmp-project/provider-session-1.jsonl');

      // A later derived guess never replaces a recorded link (the WHERE clause is the safety property).
      assert.deepEqual(dbModule.updateAgentSessionTranscriptLink(id, '/tmp/claude-config/projects/-tmp-project/somewhere-else.jsonl'), { updated: 0 });
      assert.equal(dbModule.getAgentSession(id).jsonl_path, '/tmp/claude-config/projects/-tmp-project/provider-session-1.jsonl');

      // A legacy NULL link counts as empty too, and is filled the same way.
      const nulled = `agent-null-${crypto.randomUUID()}`;
      dbModule.upsertAgentSessionIdentity(nulled, { provider: 'claude' });
      dbModule.getDomainDb('core').prepare('UPDATE agent_sessions SET jsonl_path = NULL WHERE agent_session_id = ?').run(nulled);
      assert.equal(dbModule.getAgentSession(nulled).jsonl_path, null, 'precondition: the legacy row is NULL');
      assert.deepEqual(dbModule.updateAgentSessionTranscriptLink(nulled, '/tmp/derived.jsonl'), { updated: 1 });
      assert.equal(dbModule.getAgentSession(nulled).jsonl_path, '/tmp/derived.jsonl');

      // An empty path (or empty id) is not a write: the guard returns before any statement runs.
      assert.deepEqual(dbModule.updateAgentSessionTranscriptLink(id, '   '), { updated: 0 });
      assert.deepEqual(dbModule.updateAgentSessionTranscriptLink('', '/tmp/derived.jsonl'), { updated: 0 });
      assert.equal(dbModule.getAgentSession(id).jsonl_path, '/tmp/claude-config/projects/-tmp-project/provider-session-1.jsonl');

      // An unknown row is simply nothing updated, never a throw.
      assert.deepEqual(dbModule.updateAgentSessionTranscriptLink(`agent-absent-${crypto.randomUUID()}`, '/tmp/derived.jsonl'), { updated: 0 });
    });
  });
});
}

describe('decodeClaudeProjectEntry recovers the real cwd from the transcript', () => {
  // The encoded dir name is lossy (every non-alphanumeric → '-'), so a dot /
  // underscore / space in a segment can't be string-decoded. Claude records the
  // real cwd inside every transcript line — that is the lossless ground truth.
  function makeProjectDir(realCwd) {
    const configDir = fs.mkdtempSync(path.join(TMP_ROOT, 'ctm-decode-'));
    const entry = realCwd.replace(/[^a-zA-Z0-9]/g, '-'); // Claude's real encoding
    const projectsDir = path.join(configDir, 'projects');
    const projectDir = path.join(projectsDir, entry);
    fs.mkdirSync(projectDir, { recursive: true });
    // A realistic head: first line is metadata (no cwd), cwd appears from line 2.
    fs.writeFileSync(path.join(projectDir, 'abc.jsonl'),
      '{"type":"queue-operation"}\n' +
      `{"type":"user","cwd":"${realCwd}","message":{"role":"user","content":"hi"}}\n`);
    return { configDir, entry };
  }

  test('a dotted username (first.last) decodes to the exact real path, not a dashed guess', () => {
    const realCwd = '/Users/example-jane.doe/ws';
    const { configDir, entry } = makeProjectDir(realCwd);
    try {
      assert.strictEqual(
        decodeClaudeProjectEntry(entry, { projectDir: path.join(configDir, 'projects', entry) }),
        realCwd,
      );
      // Also resolvable via claudeConfigDir (entry located under <configDir>/projects).
      assert.strictEqual(
        decodeClaudeProjectEntry(entry, { claudeConfigDir: configDir }),
        realCwd,
      );
    } finally {
      fs.rmSync(configDir, { recursive: true, force: true });
    }
  });

  test('underscores and spaces in a segment also decode exactly from the transcript', () => {
    for (const realCwd of ['/Users/example-a/my_proj', '/Users/example-a/my proj']) {
      const { configDir, entry } = makeProjectDir(realCwd);
      try {
        assert.strictEqual(
          decodeClaudeProjectEntry(entry, { projectDir: path.join(configDir, 'projects', entry) }),
          realCwd,
        );
      } finally {
        fs.rmSync(configDir, { recursive: true, force: true });
      }
    }
  });

  test('FALLBACK: when the heuristic finds an existing path it is used verbatim (no transcript needed)', () => {
    // Build a real on-disk project so the backtracking heuristic resolves it.
    const repo = fs.mkdtempSync(path.join(TMP_ROOT, 'ctm-decode-real-'));
    const proj = path.join(repo, 'demo-app'); // a real hyphen must survive
    fs.mkdirSync(proj, { recursive: true });
    try {
      const entry = proj.replace(/[^a-zA-Z0-9]/g, '-');
      // No projectDir/transcript supplied; heuristic walks the filesystem.
      assert.strictEqual(decodeClaudeProjectEntry(entry, { existsSync: fs.existsSync }), proj);
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });

  test('a non-encoded entry (no leading dash) is returned unchanged', () => {
    assert.strictEqual(decodeClaudeProjectEntry('desktop-sessions'), 'desktop-sessions');
  });
});

// POST /api/sessions/resume-cwd: when a session's worktree is gone but its provider
// transcript still exists, the response says so (transcriptExists: true) and the client
// skips the "Worktree Removed" dialog -- the server resumes by id from the nearest
// existing folder (lib/resume-preflight.js resolveClaudeResumeCwd). The dialog is only
// for a session whose transcript is gone too.
const Database = require('better-sqlite3');
const { startServer } = require('../tests/helpers/server-fixture');
const { resolveTableDbPath } = require('../lib/domain-db-paths');

test('resume-cwd reports transcriptExists for a missing worktree whose transcript is still on disk', async (t) => {
  const homePath = String(process.env.HOME || '');
  // Under a runner, os.tmpdir() is this FILE's own subdirectory of the run root and the fixture
  // HOME is a sibling inside the same run root (tools/lib-test-env.js perFileTmpDir), so a HOME
  // nested in a run root (isRunTmpRoot walks up) counts as a temp dir too.
  const realHome = homePath && fs.realpathSync(homePath);
  assert.ok(realHome && (realHome.startsWith(fs.realpathSync(os.tmpdir())) || require('../../../tools/lib-test-env').isRunTmpRoot(realHome)), 'HOME must be a temp dir');
  const projectRoot = fs.mkdtempSync(path.join(TMP_ROOT, 'ctm-resume-cwd-api-repo-'));
  const missingWorktree = path.join(projectRoot, '.claude', 'worktrees', 'gone');
  const projectsDir = path.join(homePath, '.claude', 'projects', '-fixture-resume-cwd');
  fs.mkdirSync(projectsDir, { recursive: true });
  const DATA_DIR = fs.mkdtempSync(path.join(TMP_ROOT, 'ctm-resume-cwd-api-'));
  let server = null;
  t.after(async () => {
    if (server) await server.stop();
    fs.rmSync(DATA_DIR, { recursive: true, force: true });
    fs.rmSync(projectRoot, { recursive: true, force: true });
  });

  const withTranscript = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  const withoutTranscript = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
  // The three recoverable shapes lib/resume-preflight.js findClaudeResumeTranscript already knows about:
  // the indexed path is gone but Claude's own `.jsonl.bak` sibling of it is not; the indexed path is stale
  // (the project dir moved) while `<configDir>/projects/<entry>/<id>.jsonl` holds the session; and the row
  // never got a path at all. The off-thread resolver reuses that finder, so all three are "transcript exists".
  const bakSibling = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
  const movedTranscript = 'ffffffff-ffff-4fff-8fff-ffffffffffff';
  const emptyPath = '11111111-1111-4111-8111-111111111111';
  const emptyPathMissing = '22222222-2222-4222-8222-222222222222';
  const codexRollout = '33333333-3333-4333-8333-333333333333';
  const archivedTranscript = '44444444-4444-4444-8444-444444444444';
  // A live stub (metadata only, no conversation) must not hide a content-bearing `.jsonl.bak`:
  // resume-preflight's restoreClaudeLiveTranscriptFromBak replaces exactly that shape on the launch path.
  const stubWithContentBak = '55555555-5555-4555-8555-555555555555';
  const stubNoBak = '66666666-6666-4666-8666-666666666666';
  const stubEmptyBak = '77777777-7777-4777-8777-777777777777';
  const turnLine = '{"type":"user","message":{"role":"user","content":"hi"}}\n';
  const stubLine = '{"type":"queue-operation"}\n'; // real Claude metadata line: not a conversation turn
  const jsonlPath = path.join(projectsDir, `${withTranscript}.jsonl`);
  fs.writeFileSync(jsonlPath, turnLine);
  // (1) the indexed .jsonl is gone; its same-session .jsonl.bak sibling is not.
  fs.writeFileSync(path.join(projectsDir, `${bakSibling}.jsonl.bak`), turnLine);
  // (2) the project dir moved: the stale indexed path lives under a dir that no longer holds the session,
  // while the matching-id transcript sits under this HOME's own projects/<fixture> entry.
  const staleMovedDir = path.join(homePath, '.claude', 'projects', '-fixture-resume-cwd-old');
  fs.mkdirSync(staleMovedDir, { recursive: true });
  fs.writeFileSync(path.join(projectsDir, `${movedTranscript}.jsonl`), turnLine);
  // (3) no stored path at all, transcript present.
  fs.writeFileSync(path.join(projectsDir, `${emptyPath}.jsonl`), turnLine);
  // (4) live stubs: the indexed file is present but holds no turn; only .jsonl.bak content decides.
  for (const id of [stubWithContentBak, stubNoBak, stubEmptyBak]) {
    fs.writeFileSync(path.join(projectsDir, `${id}.jsonl`), stubLine);
  }
  fs.writeFileSync(path.join(projectsDir, `${stubWithContentBak}.jsonl.bak`), turnLine);
  fs.writeFileSync(path.join(projectsDir, `${stubEmptyBak}.jsonl.bak`), stubLine);
  // Native Codex: a non-empty rollout is a present conversation for the Codex provider.
  const codexRolloutPath = path.join(DATA_DIR, `rollout-fixture-${codexRollout}.jsonl`);
  fs.writeFileSync(codexRolloutPath, '{"type":"session_meta"}\n');
  // Archived manifest row: the transcript is gone from disk, the store still holds it (rung restore).
  const archivedPath = path.join(projectsDir, `${archivedTranscript}.jsonl`);
  const baseDbPath = path.join(DATA_DIR, 'task-manager.db');
  // Every fixture transcript above must exist BEFORE the server boots. A .jsonl written
  // while the server is already running is a *new* Claude session to its JSONL watcher
  // (lib/fs-watcher.js), which imports it (server.js _handleClaudeWatcherNew ->
  // upsertSession) and creates ctm_sessions/agent_sessions rows for these very ids --
  // racing the seed below into "UNIQUE constraint failed: ctm_sessions.id". Files already
  // on disk when the watcher's first scan runs are only indexed, never imported.
  server = await startServer({ dataDir: DATA_DIR });
  const seedRows = [
    [withTranscript, jsonlPath],
    [withoutTranscript, path.join(projectsDir, `${withoutTranscript}.jsonl`)],
    [bakSibling, path.join(projectsDir, `${bakSibling}.jsonl`)],
    [movedTranscript, path.join(staleMovedDir, `${movedTranscript}.jsonl`)],
    [emptyPath, ''],
    [emptyPathMissing, ''],
    [archivedTranscript, archivedPath],
    [stubWithContentBak, path.join(projectsDir, `${stubWithContentBak}.jsonl`)],
    [stubNoBak, path.join(projectsDir, `${stubNoBak}.jsonl`)],
    [stubEmptyBak, path.join(projectsDir, `${stubEmptyBak}.jsonl`)],
  ];
  const handles = new Map();
  const handleFor = (file) => {
    if (!handles.has(file)) {
      const handle = new Database(file);
      handle.pragma('busy_timeout = 5000');
      handles.set(file, handle);
    }
    return handles.get(file);
  };
  try {
    const seedDb = handleFor(resolveTableDbPath('ctm_sessions', baseDbPath));
    // Idempotent seed: this fixture -- not any other writer -- owns exactly the columns the
    // assertions read, so a row already present for one of these ids is updated, not fatal.
    for (const [id, p] of seedRows) {
      seedDb.prepare(`INSERT INTO ctm_sessions (id, provider, title) VALUES (?, 'claude', ?)
        ON CONFLICT(id) DO UPDATE SET provider = excluded.provider, title = excluded.title`)
        .run(id, 'resume-cwd fixture');
      seedDb.prepare(`INSERT INTO agent_sessions (agent_session_id, ctm_session_id, provider, jsonl_path) VALUES (?, ?, 'claude', ?)
        ON CONFLICT(agent_session_id) DO UPDATE SET
          ctm_session_id = excluded.ctm_session_id, provider = excluded.provider, jsonl_path = excluded.jsonl_path`)
        .run(id, id, p);
    }
    seedDb.prepare(`INSERT INTO ctm_sessions (id, provider, title) VALUES (?, 'codex', ?)
      ON CONFLICT(id) DO UPDATE SET provider = excluded.provider, title = excluded.title`).run(codexRollout, 'resume-cwd fixture');
    seedDb.prepare(`INSERT INTO agent_sessions (agent_session_id, ctm_session_id, provider, jsonl_path) VALUES (?, ?, 'codex', ?)
      ON CONFLICT(agent_session_id) DO UPDATE SET
        ctm_session_id = excluded.ctm_session_id, provider = excluded.provider, jsonl_path = excluded.jsonl_path`)
      .run(codexRollout, codexRollout, codexRolloutPath);
    handleFor(resolveTableDbPath('source_archive_manifest', baseDbPath))
      .prepare(`INSERT INTO source_archive_manifest
        (source_path, provider, member_kind, unit_id, state, state_changed_at_ms)
        VALUES (?, 'claude', 'main', ?, 'archived', 1)`)
      .run(archivedPath, archivedTranscript);
  } finally {
    for (const handle of handles.values()) handle.close();
  }

  const ask = async (body) => {
    const res = await testFetch(`${server.url}/api/sessions/resume-cwd`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    });
    assert.equal(res.status, 200);
    return res.json();
  };

  const present = await ask({ cwd: missingWorktree, resumeId: withTranscript });
  assert.equal(present.missingWorktree, true);
  assert.equal(present.projectRoot, projectRoot);
  assert.equal(present.transcriptExists, true, 'transcript on disk → no folder dialog');

  const gone = await ask({ cwd: missingWorktree, resumeId: withoutTranscript });
  assert.equal(gone.missingWorktree, true);
  assert.equal(gone.transcriptExists, false, 'transcript gone → the folder dialog stays');

  const unknown = await ask({ cwd: missingWorktree, resumeId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd' });
  assert.equal(unknown.transcriptExists, false, 'no agent row → the folder dialog stays');

  const noId = await ask({ cwd: missingWorktree });
  assert.equal(noId.transcriptExists, false);

  // A stored path that no longer resolves must not read as "transcript gone" when Claude's own recovery
  // locations still hold the session: the `.jsonl.bak` sibling of the indexed path, the same id under
  // another projects entry after a move, or a row that never stored a path. Each still resumes by id.
  const bak = await ask({ cwd: missingWorktree, resumeId: bakSibling });
  assert.equal(bak.missingWorktree, true);
  assert.equal(bak.transcriptExists, true, 'missing indexed .jsonl with a same-session .jsonl.bak sibling → no folder dialog');

  const moved = await ask({ cwd: missingWorktree, resumeId: movedTranscript });
  assert.equal(moved.missingWorktree, true);
  assert.equal(moved.transcriptExists, true, 'stale indexed path with a matching-id transcript under HOME/.claude/projects → no folder dialog');

  const noStoredPath = await ask({ cwd: missingWorktree, resumeId: emptyPath });
  assert.equal(noStoredPath.missingWorktree, true);
  assert.equal(noStoredPath.transcriptExists, true, 'known row with an empty stored path still resolves its matching-id transcript');

  const noStoredPathMissing = await ask({ cwd: missingWorktree, resumeId: emptyPathMissing });
  assert.equal(noStoredPathMissing.transcriptExists, false, 'known row with an empty stored path and no transcript stays false');

  // Reuse only: provider Codex keeps its own plain-rollout rule, and an archived manifest row is still rung
  // restore (the store can put the transcript back) — neither goes through the Claude recovery above.
  const codex = await ask({ cwd: missingWorktree, resumeId: codexRollout });
  assert.equal(codex.transcriptExists, true, 'a non-empty Codex rollout is native');

  const archived = await ask({ cwd: missingWorktree, resumeId: archivedTranscript });
  assert.equal(archived.transcriptExists, true, 'an archived manifest row is the restore rung');

  // A live stub with no conversation must not hide its content-bearing .jsonl.bak (the launch path's
  // restoreClaudeLiveTranscriptFromBak replaces exactly this shape), while a stub with no backup, or with a
  // backup that itself carries no turn, stays false -- the recovered candidate is confirmed by its turn.
  const stubWithBak = await ask({ cwd: missingWorktree, resumeId: stubWithContentBak });
  assert.equal(stubWithBak.missingWorktree, true);
  assert.equal(stubWithBak.transcriptExists, true, 'turn-less live stub + content-bearing .jsonl.bak → no folder dialog');

  const stubMissingBak = await ask({ cwd: missingWorktree, resumeId: stubNoBak });
  assert.equal(stubMissingBak.transcriptExists, false, 'turn-less live stub with no .jsonl.bak stays false');

  const stubTurnlessBak = await ask({ cwd: missingWorktree, resumeId: stubEmptyBak });
  assert.equal(stubTurnlessBak.transcriptExists, false, 'turn-less live stub whose .jsonl.bak carries no turn stays false');

  // The body must be a JSON object. `null` (and other non-object JSON) is valid JSON but
  // not a valid body: destructuring it out of the async 'end' handler rejects the handler's
  // promise, and an unhandledRejection is _fatalShutdown -- the request never gets a
  // response and the server dies. Reject deterministically with 400 instead.
  const postRaw = async (raw) => {
    const res = await testFetch(`${server.url}/api/sessions/resume-cwd`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: raw,
    });
    const text = await res.text();
    let payload;
    try { payload = JSON.parse(text); } catch (e) { payload = { parseError: e.message, text }; }
    return { status: res.status, payload };
  };

  for (const raw of ['null', '[1,2]', '5', '"str"', 'true']) {
    const bad = await postRaw(raw);
    assert.equal(bad.status, 400, `non-object JSON body ${raw} → 400`);
    assert.ok(bad.payload && bad.payload.error, `non-object JSON body ${raw} → JSON error body`);
  }

  // A present cwd/resumeId must be a string. The worst case is an object whose primitive
  // conversion is poisoned ({toString:null}): its String(value) throws -- once in
  // resume-cwd.js normalizeCwd (reached outside the parse catch) and, for a resumeId with a
  // deleted cwd, again in the transcript check's own catch logger -- so the async handler
  // rejects after the response was already skipped. Reject the field shape up front instead.
  const poisoned = { toString: null };
  for (const [field, value] of [
    ['cwd', poisoned], ['cwd', [poisoned]], ['cwd', 5], ['cwd', null], ['cwd', true],
    ['resumeId', poisoned], ['resumeId', [poisoned]], ['resumeId', 5], ['resumeId', null], ['resumeId', true],
  ]) {
    const bad = await postRaw(JSON.stringify({ cwd: missingWorktree, [field]: value }));
    assert.equal(bad.status, 400, `non-string ${field}=${JSON.stringify(value)} → 400`);
    assert.ok(bad.payload && bad.payload.error, `non-string ${field}=${JSON.stringify(value)} → JSON error body`);
  }
  const poisonedAlone = await postRaw(JSON.stringify({ resumeId: poisoned }));
  assert.equal(poisonedAlone.status, 400, 'poisoned resumeId alone → 400');

  const malformed = await postRaw('{"cwd":');
  assert.equal(malformed.status, 400, 'malformed JSON → 400');
  assert.ok(malformed.payload && malformed.payload.error, 'malformed JSON → JSON error body');

  // Absent optional fields and empty strings are still valid bodies (existing behavior).
  const emptyStrings = await postRaw(JSON.stringify({ cwd: '', resumeId: '' }));
  assert.equal(emptyStrings.status, 200, 'empty-string optional fields → 200');

  const stillHealthy = await ask({ cwd: missingWorktree, resumeId: withTranscript });
  assert.equal(stillHealthy.transcriptExists, true, 'server still responsive after rejected bodies');
});
