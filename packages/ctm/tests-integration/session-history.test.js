'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const {
  codexRolloutIdFromPath,
  codexRolloutFileMatchesThread,
  codexMessageFromEntry,
  extractResumeTarget,
  findCodexSessionFiles,
  findCodexSessionFilesByFilename,
  findCodexThreadForCtmSession,
  findCodexThreadForSession,
  getCodexThreadById,
  getCodexThreadResumeCwdInfo,
  getCodexThreadResumeCwd,
  getResumeSpec,
  listCodexSessionsFromRollouts,
  normalizeCodexRecentThreadRows,
  parseSessionStartMs,
  parseCodexJsonlIntoMessages,
  parseCodexJsonlFileIntoMessages,
  parseCodexJsonlTailFileIntoMessages,
  readCodexRolloutMetadata,
  _resetCodexRolloutMetadataMemoForTests,
  classifyCodexUserText,
  isCodexSyntheticUserText,
  searchCodexRolloutMessages,
} = require('../lib/session-history');

describe('Codex rollout metadata memo', () => {
  it('reads an unchanged young prefix once and re-reads after append', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-codex-young-memo-'));
    const threadId = '5e55320d-5e55-7d31-8468-83fc790d64b9';
    const rolloutPath = path.join(root, `rollout-2026-04-28T06-54-17-${threadId}.jsonl`);
    const originalReadSync = fs.readSync;
    let reads = 0;
    try {
      fs.writeFileSync(rolloutPath, [
        JSON.stringify({
          type: 'session_meta',
          payload: { id: threadId, cwd: '/tmp/repo', timestamp: '2026-04-28T13:54:17.000Z' },
        }),
        JSON.stringify({ type: 'event_msg', payload: { type: 'user_message', message: 'first prompt' } }),
      ].join('\n') + '\n');
      _resetCodexRolloutMetadataMemoForTests();
      fs.readSync = (...args) => {
        reads += 1;
        return originalReadSync(...args);
      };

      assert.equal(readCodexRolloutMetadata(rolloutPath).first_user_message, 'first prompt');
      assert.equal(readCodexRolloutMetadata(rolloutPath).first_user_message, 'first prompt');
      assert.equal(reads, 1, 'unchanged young rollout reads its prefix once');

      fs.appendFileSync(rolloutPath,
        `${JSON.stringify({ type: 'ai-title', aiTitle: 'title after append' })}\n`);
      assert.equal(readCodexRolloutMetadata(rolloutPath).title, 'title after append');
      assert.equal(reads, 2, 'size-changing append invalidates and re-reads the young prefix');
    } finally {
      fs.readSync = originalReadSync;
      _resetCodexRolloutMetadataMemoForTests();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('session-history resume helpers', () => {
  it('builds claude resume args', () => {
    assert.deepStrictEqual(getResumeSpec('claude', 'abc'), {
      cmd: 'claude',
      args: ['--resume', 'abc'],
    });
  });

  it('builds codex resume args', () => {
    assert.deepStrictEqual(getResumeSpec('codex', 'thread-123'), {
      cmd: 'codex',
      args: ['resume', 'thread-123'],
    });
  });

  it('builds gemini resume args', () => {
    assert.deepStrictEqual(getResumeSpec('gemini', 'gemini-session-123'), {
      cmd: 'gemini',
      args: ['--session', 'gemini-session-123'],
    });
  });

  it('extracts claude resume target', () => {
    assert.deepStrictEqual(extractResumeTarget('claude', ['--resume', 'abc']), {
      index: 0,
      valueIndex: 1,
      sessionId: 'abc',
    });
  });

  it('extracts codex resume target', () => {
    assert.deepStrictEqual(extractResumeTarget('codex', ['resume', 'thread-123']), {
      index: 0,
      valueIndex: 1,
      sessionId: 'thread-123',
    });
  });

  it('extracts gemini resume target', () => {
    assert.deepStrictEqual(extractResumeTarget('gemini', ['--session', 'gemini-session-123']), {
      index: 0,
      valueIndex: 1,
      sessionId: 'gemini-session-123',
    });
  });
});

describe('session-history codex transcript helpers', () => {
  it('does not treat Codex turn_aborted control records as human prompts', () => {
    const controlText = '<turn_aborted>\nThe user interrupted the previous turn on purpose.\n</turn_aborted>';
    assert.equal(classifyCodexUserText(controlText), 'provider_control');
    assert.equal(isCodexSyntheticUserText(controlText), true);
    // A control record is no longer DROPPED --
    // it is kept as a non-human row that owns no turn, and the verdict is
    // stamped once, here, at ingest.
    assert.deepStrictEqual(codexMessageFromEntry({
      timestamp: '2026-05-18T19:32:42.276Z',
      type: 'response_item',
      payload: {
        type: 'message',
        role: 'user',
        content: [{ type: 'input_text', text: controlText }],
      },
    }), {
      role: 'user',
      text: controlText,
      provenance: 'interrupted',
      timestamp: '2026-05-18T19:32:42.276Z',
      metadata: { provenance: 'interrupted', provenanceReason: 'turn_aborted', provenanceFrom: null },
    });

    const messages = [];
    parseCodexJsonlIntoMessages([
      JSON.stringify({
        timestamp: '2026-05-18T19:32:42.276Z',
        type: 'response_item',
        payload: {
          type: 'message',
          role: 'user',
          content: [{ type: 'input_text', text: controlText }],
        },
      }),
      JSON.stringify({
        timestamp: '2026-05-18T19:33:54.135Z',
        type: 'response_item',
        payload: {
          type: 'message',
          role: 'user',
          content: [{ type: 'input_text', text: 'Real follow-up prompt' }],
        },
      }),
    ].join('\n'), messages);

    assert.deepStrictEqual(messages.map(m => [m.role, m.provenance, m.text]), [
      ['user', 'interrupted', controlText],
      ['user', 'human', 'Real follow-up prompt'],
    ]);
  });

  it('classifies Codex context records separately from human prompts', () => {
    assert.equal(classifyCodexUserText('<environment_context>\nCurrent date: 2026-05-18\n</environment_context>'), 'provider_context');
    assert.equal(classifyCodexUserText('# AGENTS.md instructions for /tmp/project\n\n<INSTRUCTIONS>...</INSTRUCTIONS>'), 'provider_context');
    assert.equal(classifyCodexUserText('Please fix the session output renderer.'), 'human_prompt');
  });

  it('filters current-format Codex injected-context blocks that leaked as fake human prompts', () => {
    // Provider-injected user-role response_items the allow-list can miss, so they must not render
    // as human prompts in the Conv view. They must classify as
    // provider_context (→ cleanCodexUserText '' → not stored as a prompt).
    // AGENTS.md: the current harness omits the trailing "for <dir>" the old pattern required.
    assert.equal(classifyCodexUserText('# AGENTS.md instructions\n\n<INSTRUCTIONS>\n## Memda MCP Memory Routing\n...'), 'provider_context');
    assert.equal(classifyCodexUserText('<memda-context>\nRoute: memda_session_context; reason: ...\n</memda-context>'), 'provider_context');
    assert.equal(classifyCodexUserText('<user_action>\n  <context>User initiated a review task.</context>\n</user_action>'), 'provider_context');
    assert.equal(classifyCodexUserText('<subagent_notification>\n{"agent_path":"00000000-0000-00"}'), 'provider_context');
    assert.equal(codexMessageFromEntry({
      timestamp: '2026-06-24T10:00:00Z',
      type: 'response_item',
      payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '# AGENTS.md instructions\n\n<INSTRUCTIONS>...' }] },
    }), null, 'injected AGENTS.md is dropped, not stored as a prompt');

    // Guard: human prompts must still classify as prompts — including skill-prefixed ones
    // ($example-mode ...) and plain follow-ups, which superficially resemble the leaked shapes.
    assert.equal(classifyCodexUserText('$example-mode Please look up the release notes and summarize them.'), 'human_prompt');
    assert.equal(classifyCodexUserText('go ahead and fix the failing checks'), 'human_prompt');
    assert.equal(classifyCodexUserText('# Rendering\n\nThe following has been a recurring rendering bug...'), 'human_prompt');
  });

  it('audits Codex prompt provenance: composer coverage + injected-looking kept (observe-only)', () => {
    // event_msg/user_message is the composer channel (definitely human); response_item role:user is
    // the model-input replay (mixes injection, prompt echoes, and resume-history prompts). The audit
    // measures, per import, how many kept human prompts have a composer source (coverage) and how many
    // kept prompts still LOOK injected (a new leak shape) — the gate for the provenance flip.
    const u = (text, ts) => JSON.stringify({ timestamp: ts, type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text }] } });
    const composer = (text, ts) => JSON.stringify({ timestamp: ts, type: 'event_msg', payload: { type: 'user_message', message: text } });
    const messages = [];
    const res = parseCodexJsonlIntoMessages([
      u('hello world', '2026-06-24T10:00:00.000Z'),          // replay echo of a composer prompt
      composer('hello world', '2026-06-24T10:00:00.500Z'),   // composer twin → covered
      u('# AGENTS.md instructions\n\n<INSTRUCTIONS>...', '2026-06-24T10:01:00Z'), // injection → dropped
      u('fix the bug', '2026-06-24T10:02:00Z'),              // replay-only (resume history) → uncovered
      u('<customtag>new injection shape', '2026-06-24T10:03:00Z'), // not denylisted → KEPT but looks injected
    ].join('\n'), messages);

    assert.ok(res.audit, 'parse result carries an audit summary');
    assert.equal(res.audit.keptUserPrompts, 3, 'hello world + fix the bug + <customtag> kept; AGENTS.md dropped');
    assert.equal(res.audit.composerCovered, 1, 'only "hello world" has a composer twin');
    assert.equal(res.audit.injectedLookingKept, 1, 'the <customtag> prompt passed the denylist but looks injected → flagged');
    // Sanity: the stored user messages are exactly the 3 kept prompts (injection filtered).
    assert.deepStrictEqual(messages.filter(m => m.role === 'user').map(m => m.text),
      ['hello world', 'fix the bug', '<customtag>new injection shape']);
  });

  it('can parse a bounded latest Codex tail, typing control records as non-human', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-codex-tail-'));
    const file = path.join(root, 'rollout-2026-05-18T12-00-00-5e55660c-5e55-7e8e-857f-5e4d082d4f0f.jsonl');
    try {
      const largePrefix = JSON.stringify({
        timestamp: '2026-05-18T19:00:00.000Z',
        type: 'response_item',
        payload: {
          type: 'message',
          role: 'assistant',
          content: [{ type: 'output_text', text: 'x'.repeat(1024 * 1024) }],
        },
      });
      fs.writeFileSync(file, [
        largePrefix,
        JSON.stringify({
          timestamp: '2026-05-18T19:32:42.276Z',
          type: 'response_item',
          payload: {
            type: 'message',
            role: 'user',
            content: [{ type: 'input_text', text: '<turn_aborted>\nThe user interrupted the previous turn on purpose.\n</turn_aborted>' }],
          },
        }),
        JSON.stringify({
          timestamp: '2026-05-18T19:42:40.634Z',
          type: 'response_item',
          payload: {
            type: 'message',
            role: 'user',
            content: [{ type: 'input_text', text: 'Latest real prompt' }],
          },
        }),
        JSON.stringify({
          timestamp: '2026-05-18T20:04:37.376Z',
          type: 'response_item',
          payload: {
            type: 'message',
            role: 'assistant',
            content: [{ type: 'output_text', text: 'Latest assistant progress' }],
          },
        }),
      ].join('\n') + '\n');

      const messages = [];
      const parsed = parseCodexJsonlTailFileIntoMessages(file, messages, { maxBytes: 32 * 1024 });
      assert.equal(parsed.partial, true);
      // The control record is kept as a non-human row, not filtered away.
      assert.deepStrictEqual(messages.map(m => [m.timestamp, m.role, m.provenance, m.text]), [
        ['2026-05-18T19:32:42.276Z', 'user', 'interrupted',
          '<turn_aborted>\nThe user interrupted the previous turn on purpose.\n</turn_aborted>'],
        ['2026-05-18T19:42:40.634Z', 'user', 'human', 'Latest real prompt'],
        ['2026-05-18T20:04:37.376Z', 'assistant', undefined, 'Latest assistant progress'],
      ]);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('finds codex rollout files by thread id', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-codex-'));
    const nested = path.join(root, '2026', '04', '25');
    fs.mkdirSync(nested, { recursive: true });
    const threadId = '5e552871-5e55-7877-82fc-b213cfb9f517';
    const older = path.join(nested, `rollout-2026-04-25T13-58-08-${threadId}.jsonl`);
    const newer = path.join(nested, `rollout-2026-04-26T08-10-30-${threadId}.jsonl`);
    const other = path.join(nested, 'rollout-2026-04-25T13-58-08-5e550838-5e55-7b43-8669-4ca77b44b50a.jsonl');
    const copied = path.join(nested, `copy-${threadId}.jsonl`);
    fs.writeFileSync(older, '{}\n');
    fs.writeFileSync(newer, '{}\n');
    fs.writeFileSync(other, '{}\n');
    fs.writeFileSync(copied, '{}\n');

    assert.deepStrictEqual(findCodexSessionFiles(threadId, root), [newer, older]);
    assert.deepStrictEqual(findCodexSessionFiles(threadId.slice(0, 8), root), []);
    assert.strictEqual(codexRolloutIdFromPath(newer), threadId);
    assert.strictEqual(codexRolloutIdFromPath(copied), '');
  });

  it('searches active and archived Codex rollout roots by full UUID', () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-codex-home-roots-'));
    try {
      const threadId = '5e552871-5e55-7877-82fc-b213cfb9f517';
      const activeDir = path.join(home, '.codex', 'sessions', '2026', '04', '24');
      const archivedDir = path.join(home, '.codex', 'archived_sessions', '2026', '04', '26');
      fs.mkdirSync(activeDir, { recursive: true });
      fs.mkdirSync(archivedDir, { recursive: true });
      const activePath = path.join(activeDir, `rollout-2026-04-24T08-10-30-${threadId}.jsonl`);
      const archivedPath = path.join(archivedDir, `rollout-2026-04-26T08-10-30-${threadId}.jsonl`);
      fs.writeFileSync(activePath, '{}\n');
      fs.writeFileSync(archivedPath, '{}\n');

      assert.deepStrictEqual(findCodexSessionFiles(threadId, null, home), [archivedPath, activePath]);
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it('uses Codex state rollout_path when present', () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-codex-state-path-'));
    const threadId = '5e552871-5e55-7877-82fc-b213cfb9f517';
    const rolloutDir = path.join(home, 'custom-rollouts');
    const rolloutPath = path.join(rolloutDir, `rollout-2026-04-27T21-03-26-${threadId}.jsonl`);
    let db = null;
    try {
      fs.mkdirSync(path.join(home, '.codex'), { recursive: true });
      fs.mkdirSync(rolloutDir, { recursive: true });
      fs.writeFileSync(rolloutPath, '{}\n');
      const Database = require('better-sqlite3');
      db = new Database(path.join(home, '.codex', 'state_5.sqlite'));
      db.exec(`CREATE TABLE threads (
        id TEXT PRIMARY KEY,
        title TEXT,
        created_at INTEGER,
        updated_at INTEGER,
        rollout_path TEXT
      )`);
      db.prepare('INSERT INTO threads (id, title, created_at, updated_at, rollout_path) VALUES (?, ?, ?, ?, ?)')
        .run(threadId, 'state path', 1777384457, 1777384460, rolloutPath);

      assert.deepStrictEqual(findCodexSessionFiles(threadId, null, home), [rolloutPath]);
    } finally {
      try { if (db) db.close(); } catch {}
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it('uses the filename UUID over a mismatched Codex state rollout_path', () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-codex-state-alias-'));
    const threadId = '5e55111d-5e55-7311-8aff-93e3f0473052';
    const rolloutId = '5e552c6d-5e55-75de-8241-c386b08366a5';
    const rolloutDir = path.join(home, '.codex', 'sessions', '2026', '04', '28');
    const rolloutPath = path.join(rolloutDir, `rollout-2026-04-28T06-54-17-${rolloutId}.jsonl`);
    const staleDir = path.join(home, '.codex', 'sessions', '2026', '04', '30');
    const stalePath = path.join(staleDir, `rollout-2026-04-30T20-24-42-${threadId}.jsonl`);
    let db = null;
    try {
      fs.mkdirSync(path.join(home, '.codex'), { recursive: true });
      fs.mkdirSync(rolloutDir, { recursive: true });
      fs.mkdirSync(staleDir, { recursive: true });
      fs.writeFileSync(rolloutPath, [
        JSON.stringify({
          timestamp: '2026-04-28T13:54:17.000Z',
          type: 'session_meta',
          payload: { id: rolloutId, timestamp: '2026-04-28T13:54:17.000Z', cwd: '/tmp/repo' },
        }),
        JSON.stringify({
          timestamp: '2026-05-03T15:47:53.000Z',
          type: 'event_msg',
          payload: { type: 'user_message', message: 'current live prompt' },
        }),
      ].join('\n') + '\n');
      fs.writeFileSync(stalePath, [
        JSON.stringify({
          timestamp: '2026-04-30T20:24:42.000Z',
          type: 'session_meta',
          payload: { id: threadId, timestamp: '2026-04-30T20:24:42.000Z', cwd: '/tmp/repo' },
        }),
        JSON.stringify({
          timestamp: '2026-05-01T03:24:54.000Z',
          type: 'event_msg',
          payload: { type: 'user_message', message: 'stale original prompt' },
        }),
      ].join('\n') + '\n');

      const Database = require('better-sqlite3');
      db = new Database(path.join(home, '.codex', 'state_5.sqlite'));
      db.exec(`CREATE TABLE threads (
        id TEXT PRIMARY KEY,
        title TEXT,
        created_at INTEGER,
        updated_at INTEGER,
        rollout_path TEXT
      )`);
      db.prepare('INSERT INTO threads (id, title, created_at, updated_at, rollout_path) VALUES (?, ?, ?, ?, ?)')
        .run(threadId, 'alias thread', 1777384457, 1777823273, rolloutPath);

      assert.deepStrictEqual(findCodexSessionFiles(threadId, null, home), [stalePath]);
      assert.strictEqual(codexRolloutFileMatchesThread(rolloutPath, threadId), false);
    } finally {
      try { if (db) db.close(); } catch {}
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it('hydrates Codex state aliases from rollout JSONL without treating prompts as titles', () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-codex-state-title-'));
    const resumeThreadId = '5e55111d-5e55-7311-8aff-93e3f0473052';
    const rolloutId = '5e552c6d-5e55-75de-8241-c386b08366a5';
    const rolloutDir = path.join(home, '.codex', 'sessions', '2026', '04', '28');
    const rolloutPath = path.join(rolloutDir, `rollout-2026-04-28T06-54-17-${rolloutId}.jsonl`);
    let db = null;
    try {
      fs.mkdirSync(path.join(home, '.codex'), { recursive: true });
      fs.mkdirSync(rolloutDir, { recursive: true });
      fs.writeFileSync(rolloutPath, [
        JSON.stringify({
          timestamp: '2026-04-28T13:54:17.000Z',
          type: 'session_meta',
          payload: { id: rolloutId, timestamp: '2026-04-28T13:54:17.000Z', cwd: '/tmp/repo', model: 'gpt-5.5' },
        }),
        JSON.stringify({
          timestamp: '2026-04-28T13:54:18.000Z',
          type: 'event_msg',
          payload: { type: 'user_message', message: 'real rollout prompt' },
        }),
      ].join('\n') + '\n');

      const Database = require('better-sqlite3');
      db = new Database(path.join(home, '.codex', 'state_5.sqlite'));
      db.exec(`CREATE TABLE threads (
        id TEXT PRIMARY KEY,
        title TEXT,
        first_user_message TEXT,
        model TEXT,
        cwd TEXT,
        git_branch TEXT,
        created_at INTEGER,
        updated_at INTEGER,
        rollout_path TEXT
      )`);
      db.prepare('INSERT INTO threads (id, title, first_user_message, model, cwd, git_branch, created_at, updated_at, rollout_path) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
        .run(resumeThreadId, 'stale state title', 'stale state prompt', 'gpt-old', '/stale', 'old', 1777384457, 1777823273, rolloutPath);

      const row = getCodexThreadById(resumeThreadId, home);
      assert.strictEqual(row.id, resumeThreadId);
      assert.strictEqual(row._rolloutSessionId, rolloutId);
      assert.strictEqual(row.first_user_message, 'real rollout prompt');
      assert.strictEqual(row.title, '');
      assert.strictEqual(row.model, 'gpt-5.5');
      assert.strictEqual(row.cwd, '/tmp/repo');
      assert.strictEqual(row._jsonlPath, rolloutPath);
    } finally {
      try { if (db) db.close(); } catch {}
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it('reads Codex provider title records separately from the first prompt', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-codex-title-'));
    const threadId = '5e553477-5e55-7546-8633-44c950f3c82f';
    const rolloutPath = path.join(root, `rollout-2026-04-28T06-54-17-${threadId}.jsonl`);
    try {
      fs.writeFileSync(rolloutPath, [
        JSON.stringify({
          timestamp: '2026-04-28T13:54:17.000Z',
          type: 'session_meta',
          payload: { id: threadId, timestamp: '2026-04-28T13:54:17.000Z', cwd: '/tmp/repo', model: 'gpt-5.5' },
        }),
        JSON.stringify({
          timestamp: '2026-04-28T13:54:18.000Z',
          type: 'event_msg',
          payload: { type: 'user_message', message: '$example-mode fix a subtle bug with a long prompt' },
        }),
        JSON.stringify({
          timestamp: '2026-04-28T13:54:19.000Z',
          type: 'ai-title',
          aiTitle: 'Fix subtle session bug',
        }),
      ].join('\n') + '\n');

      const meta = readCodexRolloutMetadata(rolloutPath);
      assert.strictEqual(meta.first_user_message, '$example-mode fix a subtle bug with a long prompt');
      assert.strictEqual(meta.title, 'Fix subtle session bug');
      assert.strictEqual(meta.provider_title, 'Fix subtle session bug');
      assert.strictEqual(meta.title_source, 'provider_title');
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('can resolve Codex rollout files by filename without following state aliases', () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-codex-filename-'));
    const threadId = '5e55111d-5e55-7311-8aff-93e3f0473052';
    const aliasRolloutId = '5e552c6d-5e55-75de-8241-c386b08366a5';
    const aliasDir = path.join(home, '.codex', 'sessions', '2026', '04', '28');
    const directDir = path.join(home, '.codex', 'sessions', '2026', '04', '30');
    const aliasPath = path.join(aliasDir, `rollout-2026-04-28T06-54-17-${aliasRolloutId}.jsonl`);
    const directPath = path.join(directDir, `rollout-2026-04-30T20-24-42-${threadId}.jsonl`);
    let db = null;
    try {
      fs.mkdirSync(path.join(home, '.codex'), { recursive: true });
      fs.mkdirSync(aliasDir, { recursive: true });
      fs.mkdirSync(directDir, { recursive: true });
      fs.writeFileSync(aliasPath, '{}\n');
      fs.writeFileSync(directPath, '{}\n');

      const Database = require('better-sqlite3');
      db = new Database(path.join(home, '.codex', 'state_5.sqlite'));
      db.exec(`CREATE TABLE threads (
        id TEXT PRIMARY KEY,
        title TEXT,
        created_at INTEGER,
        updated_at INTEGER,
        rollout_path TEXT
      )`);
      db.prepare('INSERT INTO threads (id, title, created_at, updated_at, rollout_path) VALUES (?, ?, ?, ?, ?)')
        .run(threadId, 'alias thread', 1777384457, 1777823273, aliasPath);

      assert.deepStrictEqual(findCodexSessionFiles(threadId, null, home), [directPath]);
      assert.deepStrictEqual(findCodexSessionFilesByFilename(threadId, null, home), [directPath]);
    } finally {
      try { if (db) db.close(); } catch {}
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it('canonicalizes Codex recent-session state aliases to the rollout filename id', () => {
    const resumeThreadId = '5e55111d-5e55-7311-8aff-93e3f0473052';
    const rolloutId = '5e552c6d-5e55-75de-8241-c386b08366a5';
    const rolloutPath = `/tmp/rollout-2026-04-28T06-54-17-${rolloutId}.jsonl`;

    const rows = normalizeCodexRecentThreadRows([
      {
        id: resumeThreadId,
        title: 'alias thread',
        first_user_message: 'alias prompt',
        cwd: '/tmp/repo',
        created_at: 1777384457,
        updated_at: 1777823273,
        rollout_path: rolloutPath,
      },
      {
        id: rolloutId,
        title: 'canonical thread',
        first_user_message: 'canonical prompt',
        cwd: '/tmp/repo',
        created_at: 1777384457,
        updated_at: 1777823272,
        rollout_path: rolloutPath,
      },
    ], (row) => ({ rolloutPath: row.rollout_path, fileSize: 123, modifiedAt: '2026-05-01T00:00:00.000Z' }));

    assert.strictEqual(rows.length, 1);
    assert.strictEqual(rows[0].id, rolloutId);
    assert.strictEqual(rows[0].providerResumeId, resumeThreadId);
    assert.deepStrictEqual(rows[0].providerResumeIds, [resumeThreadId]);
    assert.strictEqual(rows[0]._jsonlPath, rolloutPath);
    assert.strictEqual(rows[0]._fileSize, 123);
  });

  it('preserves Codex subagent parent metadata from rollout session_meta', () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-codex-subagent-'));
    const parentThreadId = '5e552cf5-5e55-7d24-82e6-2156b0b9a399';
    const childThreadId = '5e559fbd-5e55-7000-8509-fc62de6371b9';
    const dir = path.join(home, '.codex', 'sessions', '2026', '05', '24');
    const rolloutPath = path.join(dir, `rollout-2026-05-24T21-41-25-${childThreadId}.jsonl`);
    try {
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(rolloutPath, [
        JSON.stringify({
          timestamp: '2026-05-25T04:41:25.000Z',
          type: 'session_meta',
          payload: {
            id: childThreadId,
            timestamp: '2026-05-25T04:41:25.000Z',
            cwd: '/repo',
            thread_source: 'subagent',
            agent_nickname: 'Example Agent',
            agent_role: 'explorer',
            source: {
              subagent: {
                thread_spawn: {
                  parent_thread_id: parentThreadId,
                },
              },
            },
          },
        }),
        JSON.stringify({ type: 'event_msg', payload: { type: 'user_message', message: 'Inspect reference project' } }),
      ].join('\n') + '\n');

      const meta = readCodexRolloutMetadata(rolloutPath);
      assert.strictEqual(meta.thread_source, 'subagent');
      assert.strictEqual(meta.parent_agent_session_id, parentThreadId);
      assert.strictEqual(meta.parent_thread_id, parentThreadId);
      assert.strictEqual(meta.agent_nickname, 'Example Agent');
      assert.strictEqual(meta.agent_role, 'explorer');

      const rows = normalizeCodexRecentThreadRows([meta], () => ({
        rolloutPath,
        fileSize: 2048,
        modifiedAt: '2026-05-25T04:41:26.000Z',
      }));
      assert.strictEqual(rows.length, 1);
      assert.strictEqual(rows[0].id, childThreadId);
      assert.strictEqual(rows[0].thread_source, 'subagent');
      assert.strictEqual(rows[0].parent_agent_session_id, parentThreadId);
      assert.strictEqual(rows[0].agent_nickname, 'Example Agent');
      assert.strictEqual(rows[0].agent_role, 'explorer');

      const messages = [];
      const parsed = parseCodexJsonlFileIntoMessages(rolloutPath, messages, { chunkSize: 64 });
      assert.strictEqual(parsed.sessionMeta.thread_source, 'subagent');
      assert.strictEqual(parsed.sessionMeta.parent_agent_session_id, parentThreadId);
      assert.strictEqual(parsed.sessionMeta.agent_nickname, 'Example Agent');
      assert.strictEqual(parsed.sessionMeta.agent_role, 'explorer');
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it('rollout scan ignores stale state redirects by default', () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-codex-rollout-redirect-'));
    const resumeThreadId = '5e55111d-5e55-7311-8aff-93e3f0473052';
    const rolloutId = '5e552c6d-5e55-75de-8241-c386b08366a5';
    const canonicalDir = path.join(home, '.codex', 'sessions', '2026', '04', '28');
    const staleDir = path.join(home, '.codex', 'sessions', '2026', '04', '30');
    const canonicalPath = path.join(canonicalDir, `rollout-2026-04-28T06-54-17-${rolloutId}.jsonl`);
    const stalePath = path.join(staleDir, `rollout-2026-04-30T20-24-42-${resumeThreadId}.jsonl`);
    let db = null;
    try {
      fs.mkdirSync(path.join(home, '.codex'), { recursive: true });
      fs.mkdirSync(canonicalDir, { recursive: true });
      fs.mkdirSync(staleDir, { recursive: true });
      fs.writeFileSync(canonicalPath, [
        JSON.stringify({
          timestamp: '2026-04-28T13:54:17.000Z',
          type: 'session_meta',
          payload: { id: rolloutId, timestamp: '2026-04-28T13:54:17.000Z', cwd: '/tmp/repo' },
        }),
        JSON.stringify({ type: 'event_msg', payload: { type: 'user_message', message: 'current prompt' } }),
      ].join('\n') + '\n');
      fs.writeFileSync(stalePath, [
        JSON.stringify({
          timestamp: '2026-04-30T20:24:42.000Z',
          type: 'session_meta',
          payload: { id: resumeThreadId, timestamp: '2026-04-30T20:24:42.000Z', cwd: '/tmp/repo' },
        }),
        JSON.stringify({ type: 'event_msg', payload: { type: 'user_message', message: 'stale prompt' } }),
      ].join('\n') + '\n');

      const Database = require('better-sqlite3');
      db = new Database(path.join(home, '.codex', 'state_5.sqlite'));
      db.exec('CREATE TABLE threads (id TEXT PRIMARY KEY, rollout_path TEXT)');
      db.prepare('INSERT INTO threads (id, rollout_path) VALUES (?, ?)')
        .run(resumeThreadId, canonicalPath);

      const rows = listCodexSessionsFromRollouts(home, 10);
      assert.ok(rows.some(row => row.id === resumeThreadId));
      const canonical = rows.find(row => row.id === rolloutId);
      assert.ok(canonical);
      assert.deepStrictEqual(canonical.providerResumeIds || [], []);
      assert.strictEqual(canonical.providerResumeId || '', '');
      assert.strictEqual(canonical._jsonlPath, canonicalPath);
    } finally {
      try { if (db) db.close(); } catch {}
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it('can opt into Codex state redirects only as resume alias metadata', () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-codex-rollout-redirect-opt-'));
    const resumeThreadId = '5e55111d-5e55-7311-8aff-93e3f0473052';
    const rolloutId = '5e552c6d-5e55-75de-8241-c386b08366a5';
    const canonicalDir = path.join(home, '.codex', 'sessions', '2026', '04', '28');
    const staleDir = path.join(home, '.codex', 'sessions', '2026', '04', '30');
    const canonicalPath = path.join(canonicalDir, `rollout-2026-04-28T06-54-17-${rolloutId}.jsonl`);
    const stalePath = path.join(staleDir, `rollout-2026-04-30T20-24-42-${resumeThreadId}.jsonl`);
    let db = null;
    try {
      fs.mkdirSync(path.join(home, '.codex'), { recursive: true });
      fs.mkdirSync(canonicalDir, { recursive: true });
      fs.mkdirSync(staleDir, { recursive: true });
      fs.writeFileSync(canonicalPath, [
        JSON.stringify({
          timestamp: '2026-04-28T13:54:17.000Z',
          type: 'session_meta',
          payload: { id: rolloutId, timestamp: '2026-04-28T13:54:17.000Z', cwd: '/tmp/repo' },
        }),
        JSON.stringify({ type: 'event_msg', payload: { type: 'user_message', message: 'current prompt' } }),
      ].join('\n') + '\n');
      fs.writeFileSync(stalePath, [
        JSON.stringify({
          timestamp: '2026-04-30T20:24:42.000Z',
          type: 'session_meta',
          payload: { id: resumeThreadId, timestamp: '2026-04-30T20:24:42.000Z', cwd: '/tmp/repo' },
        }),
        JSON.stringify({ type: 'event_msg', payload: { type: 'user_message', message: 'stale prompt' } }),
      ].join('\n') + '\n');

      const Database = require('better-sqlite3');
      db = new Database(path.join(home, '.codex', 'state_5.sqlite'));
      db.exec('CREATE TABLE threads (id TEXT PRIMARY KEY, rollout_path TEXT)');
      db.prepare('INSERT INTO threads (id, rollout_path) VALUES (?, ?)')
        .run(resumeThreadId, canonicalPath);

      const rows = listCodexSessionsFromRollouts(home, 10, { useStateRedirects: true });
      assert.strictEqual(rows.some(row => row.id === resumeThreadId), false);
      const canonical = rows.find(row => row.id === rolloutId);
      assert.ok(canonical);
      assert.strictEqual(canonical.providerResumeId, resumeThreadId);
      assert.deepStrictEqual(canonical.providerResumeIds, [resumeThreadId]);
      assert.strictEqual(canonical._jsonlPath, canonicalPath);
    } finally {
      try { if (db) db.close(); } catch {}
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it('treats Codex session_meta id as authoritative over rollout basename', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-codex-meta-id-'));
    const wanted = '5e552871-5e55-7877-82fc-b213cfb9f517';
    const wrongBasenameId = '5e550838-5e55-7b43-8669-4ca77b44b50a';
    const nested = path.join(root, '2026', '04', '27');
    const rolloutPath = path.join(nested, `rollout-2026-04-27T21-03-26-${wrongBasenameId}.jsonl`);
    try {
      fs.mkdirSync(nested, { recursive: true });
      fs.writeFileSync(rolloutPath, [
        JSON.stringify({
          timestamp: '2026-04-27T21:03:26.000Z',
          type: 'session_meta',
          payload: { id: wanted, timestamp: '2026-04-27T21:03:26.000Z', cwd: '/tmp/repo', originator: 'codex-tui' },
        }),
        JSON.stringify({
          timestamp: '2026-04-27T21:03:27.000Z',
          type: 'event_msg',
          payload: { type: 'user_message', message: 'Check identity handling' },
        }),
      ].join('\n') + '\n');

      assert.strictEqual(codexRolloutIdFromPath(rolloutPath), wrongBasenameId);
      assert.strictEqual(codexRolloutFileMatchesThread(rolloutPath, wanted), true);
      assert.strictEqual(codexRolloutFileMatchesThread(rolloutPath, wrongBasenameId), false);
      assert.deepStrictEqual(findCodexSessionFiles(wanted, root), [rolloutPath]);
      assert.deepStrictEqual(findCodexSessionFiles(wrongBasenameId, root), []);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('parses codex rollout messages into review transcript messages', () => {
    const content = [
      JSON.stringify({
        timestamp: '2026-04-25T20:58:08.445Z',
        type: 'session_meta',
        payload: { id: 'thread-123', cwd: '/tmp/repo', originator: 'codex-tui' },
      }),
      JSON.stringify({
        timestamp: '2026-04-25T20:58:09.000Z',
        type: 'event_msg',
        payload: { type: 'user_message', message: 'Investigate session restore' },
      }),
      JSON.stringify({
        timestamp: '2026-04-25T20:58:10.000Z',
        type: 'response_item',
        payload: {
          type: 'message',
          role: 'assistant',
          content: [{ type: 'output_text', text: 'Tracing the restore path now.' }],
          phase: 'commentary',
        },
      }),
      JSON.stringify({
        timestamp: '2026-04-25T20:58:11.000Z',
        type: 'response_item',
        payload: {
          type: 'message',
          role: 'assistant',
          content: [{ type: 'output_text', text: 'Resume handling is Claude-only today.' }],
          phase: 'final_answer',
        },
      }),
    ].join('\n');

    const messages = [];
    parseCodexJsonlIntoMessages(content, messages);

    assert.deepStrictEqual(messages, [
      {
        role: 'user', text: 'Investigate session restore', provenance: 'human',
        timestamp: '2026-04-25T20:58:09.000Z', metadata: { provenance: 'human' },
      },
      { role: 'assistant', text: 'Tracing the restore path now.', timestamp: '2026-04-25T20:58:10.000Z' },
      { role: 'assistant', text: 'Resume handling is Claude-only today.', timestamp: '2026-04-25T20:58:11.000Z' },
    ]);
  });

  it('parses codex response_item user messages when event_msg is absent', () => {
    const content = [
      JSON.stringify({
        timestamp: '2026-04-25T20:58:08.000Z',
        type: 'session_meta',
        payload: { id: 'thread-123', cwd: '/tmp/repo', originator: 'codex-tui' },
      }),
      JSON.stringify({
        timestamp: '2026-04-25T20:58:09.000Z',
        type: 'response_item',
        payload: {
          type: 'message',
          role: 'user',
          content: [{ type: 'input_text', text: 'Fix the prompt dropdown' }],
        },
      }),
    ].join('\n');

    const messages = [];
    parseCodexJsonlIntoMessages(content, messages);

    assert.deepStrictEqual(messages, [
      {
        role: 'user', text: 'Fix the prompt dropdown', provenance: 'human',
        timestamp: '2026-04-25T20:58:09.000Z', metadata: { provenance: 'human', provenanceReason: 'default', provenanceFrom: null },
      },
    ]);
  });

  // Injected context is KEPT as a non-human row
  // (it is context the model saw), not dropped -- only the duplicate composer
  // echo is still deduplicated.
  it('types codex injected user-role context as non-human and deduplicates event echoes', () => {
    const content = [
      JSON.stringify({
        timestamp: '2026-04-25T20:58:08.000Z',
        type: 'response_item',
        payload: {
          type: 'message',
          role: 'user',
          content: [{ type: 'input_text', text: '<environment_context>\n  <cwd>/tmp/repo</cwd>\n</environment_context>' }],
        },
      }),
      JSON.stringify({
        timestamp: '2026-04-25T20:58:08.500Z',
        type: 'response_item',
        payload: {
          type: 'message',
          role: 'user',
          content: [{
            type: 'input_text',
            text: '# AGENTS.md instructions for /tmp/repo\n\n<INSTRUCTIONS>\nUse project memory.\n</INSTRUCTIONS>',
          }],
        },
      }),
      JSON.stringify({
        timestamp: '2026-04-25T20:58:09.000Z',
        type: 'response_item',
        payload: {
          type: 'message',
          role: 'user',
          content: [{ type: 'input_text', text: '<image name=[Image #1]>\n[input_image]\n</image>\nFix the prompt dropdown' }],
        },
      }),
      JSON.stringify({
        timestamp: '2026-04-25T20:58:10.000Z',
        type: 'event_msg',
        payload: { type: 'user_message', message: 'Fix the prompt dropdown' },
      }),
    ].join('\n');

    const messages = [];
    parseCodexJsonlIntoMessages(content, messages);

    assert.deepStrictEqual(messages, [
      {
        role: 'user',
        text: '<environment_context>\n  <cwd>/tmp/repo</cwd>\n</environment_context>',
        provenance: 'harness_context',
        timestamp: '2026-04-25T20:58:08.000Z',
        metadata: { provenance: 'harness_context', provenanceReason: 'environment_context', provenanceFrom: null },
      },
      {
        role: 'user',
        text: '# AGENTS.md instructions for /tmp/repo\n\n<INSTRUCTIONS>\nUse project memory.\n</INSTRUCTIONS>',
        provenance: 'harness_context',
        timestamp: '2026-04-25T20:58:08.500Z',
        metadata: { provenance: 'harness_context', provenanceReason: 'agents_md', provenanceFrom: null },
      },
      {
        role: 'user', text: 'Fix the prompt dropdown', provenance: 'human',
        timestamp: '2026-04-25T20:58:09.000Z',
        metadata: { provenance: 'human', provenanceReason: 'unknown_envelope', provenanceFrom: null },
      },
    ]);
  });

  it('keeps repeated codex prompts when they are separate human turns', () => {
    const content = [
      JSON.stringify({
        timestamp: '2026-04-25T20:58:09.000Z',
        type: 'response_item',
        payload: {
          type: 'message',
          role: 'user',
          content: [{ type: 'input_text', text: 'Research the example agent' }],
        },
      }),
      JSON.stringify({
        timestamp: '2026-04-25T20:58:09.500Z',
        type: 'event_msg',
        payload: { type: 'user_message', message: 'Research the example agent' },
      }),
      JSON.stringify({
        timestamp: '2026-05-19T16:57:17.630Z',
        type: 'response_item',
        payload: {
          type: 'message',
          role: 'user',
          content: [{ type: 'input_text', text: 'Research the example agent' }],
        },
      }),
      JSON.stringify({
        timestamp: '2026-05-19T16:57:17.631Z',
        type: 'event_msg',
        payload: { type: 'user_message', message: 'Research the example agent' },
      }),
    ].join('\n');

    const messages = [];
    parseCodexJsonlIntoMessages(content, messages);

    assert.deepStrictEqual(messages, [
      {
        role: 'user', text: 'Research the example agent', provenance: 'human',
        timestamp: '2026-04-25T20:58:09.000Z', metadata: { provenance: 'human', provenanceReason: 'default', provenanceFrom: null },
      },
      {
        role: 'user', text: 'Research the example agent', provenance: 'human',
        timestamp: '2026-05-19T16:57:17.630Z', metadata: { provenance: 'human', provenanceReason: 'default', provenanceFrom: null },
      },
    ]);
  });

  it('streams full codex rollout files and returns session metadata', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-codex-stream-'));
    const filePath = path.join(root, 'rollout-2026-04-25T13-58-08-thread-123.jsonl');
    try {
      fs.writeFileSync(filePath, [
        JSON.stringify({
          timestamp: '2026-04-25T20:58:08.445Z',
          type: 'session_meta',
          payload: { id: 'thread-123', cwd: '/tmp/repo', model: 'gpt-5.5', git_branch: 'main' },
        }),
        JSON.stringify({
          timestamp: '2026-04-25T20:58:09.000Z',
          type: 'event_msg',
          payload: { type: 'user_message', message: 'Run the evaluation baseline' },
        }),
        JSON.stringify({
          timestamp: '2026-04-25T20:58:10.000Z',
          type: 'response_item',
          payload: {
            type: 'message',
            role: 'assistant',
            content: [{ type: 'output_text', text: 'Evaluation started.' }],
          },
        }),
      ].join('\n') + '\n');

      const messages = [];
      const parsed = parseCodexJsonlFileIntoMessages(filePath, messages, { chunkSize: 32 });

      assert.strictEqual(parsed.sessionMeta.id, 'thread-123');
      assert.strictEqual(parsed.sessionMeta.cwd, '/tmp/repo');
      assert.strictEqual(parsed.sessionMeta.model, 'gpt-5.5');
      assert.strictEqual(parsed.messagesAdded, 2);
      assert.deepStrictEqual(messages, [
        {
          role: 'user', text: 'Run the evaluation baseline', provenance: 'human',
          timestamp: '2026-04-25T20:58:09.000Z', metadata: { provenance: 'human' },
        },
        { role: 'assistant', text: 'Evaluation started.', timestamp: '2026-04-25T20:58:10.000Z' },
      ]);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('session-history codex state helpers', () => {
  function makeCodexHome() {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-codex-home-'));
    const dir = path.join(home, '.codex');
    fs.mkdirSync(dir, { recursive: true });
    const Database = require('better-sqlite3');
    const db = new Database(path.join(dir, 'state_5.sqlite'));
    db.prepare(`CREATE TABLE threads (
      id TEXT PRIMARY KEY,
      title TEXT,
      first_user_message TEXT,
      model TEXT,
      cwd TEXT,
      git_branch TEXT,
      created_at INTEGER,
      updated_at INTEGER
    )`).run();
    return { home, db };
  }

  function writeCodexRollout(home, id, timestamp, cwd = '/repo') {
    const dir = path.join(home, '.codex', 'sessions', '2026', '04', '28');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(
      path.join(dir, `rollout-2026-04-28T06-54-17-${id}.jsonl`),
      JSON.stringify({
        type: 'session_meta',
        timestamp,
        payload: { id, timestamp, cwd, originator: 'codex-tui' },
      }) + '\n'
    );
  }

  function writeCodexRolloutLines(home, id, lines, date = '2026-05-01') {
    const dir = path.join(home, '.codex', 'sessions', '2026', '05', '01');
    fs.mkdirSync(dir, { recursive: true });
    const filePath = path.join(dir, `rollout-${date}T10-00-00-${id}.jsonl`);
    fs.writeFileSync(filePath, lines.map(line => JSON.stringify(line)).join('\n') + '\n');
    return filePath;
  }

  it('parses SQLite UTC timestamps as milliseconds', () => {
    assert.strictEqual(parseSessionStartMs('2026-04-28 13:54:08'), Date.parse('2026-04-28T13:54:08Z'));
    assert.strictEqual(parseSessionStartMs(1777384457), 1777384457000);
  });

  it('searches later Codex rollout transcript turns without matching injected skill context', () => {
    const { home, db } = makeCodexHome();
    try {
      const threadId = '5e55f37a-5e55-7394-8879-ca837b3d93aa';
      writeCodexRolloutLines(home, threadId, [
        {
          timestamp: '2026-05-01T17:00:00.000Z',
          type: 'session_meta',
          payload: { id: threadId, cwd: '/repo', model: 'gpt-5.5', git_branch: 'main' },
        },
        {
          timestamp: '2026-05-01T17:00:01.000Z',
          type: 'response_item',
          payload: {
            type: 'message',
            role: 'developer',
            content: [{ type: 'input_text', text: '<skill><name>publish</name></skill>' }],
          },
        },
        {
          timestamp: '2026-05-01T17:00:02.000Z',
          type: 'event_msg',
          payload: { type: 'user_message', message: 'debug search first' },
        },
        {
          timestamp: '2026-05-01T17:00:03.000Z',
          type: 'response_item',
          payload: {
            type: 'message',
            role: 'user',
            content: [{ type: 'input_text', text: '$publish npm after the fix lands' }],
          },
        },
      ]);

      const hits = searchCodexRolloutMessages('publish', { homeDir: home, maxFiles: 10, limit: 5 });
      const prefixedHits = searchCodexRolloutMessages('$publish', { homeDir: home, maxFiles: 10, limit: 5 });

      assert.strictEqual(hits.length, 1);
      assert.strictEqual(prefixedHits.length, 1);
      assert.strictEqual(hits[0].id, threadId);
      assert.strictEqual(prefixedHits[0].id, threadId);
      assert.strictEqual(hits[0]._match.role, 'user');
      assert.match(hits[0]._match.snippet, /\$publish npm/);
      assert.strictEqual(hits[0].first_user_message, 'debug search first');
    } finally {
      db.close();
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it('does not match Codex rollout searches against injected developer context', () => {
    const { home, db } = makeCodexHome();
    try {
      const threadId = '5e55d95c-5e55-7b68-8595-562b89a7732f';
      writeCodexRolloutLines(home, threadId, [
        {
          timestamp: '2026-05-01T17:00:00.000Z',
          type: 'session_meta',
          payload: { id: threadId, cwd: '/repo', model: 'gpt-5.5', git_branch: 'main' },
        },
        {
          timestamp: '2026-05-01T17:00:01.000Z',
          type: 'response_item',
          payload: {
            type: 'message',
            role: 'developer',
            content: [{ type: 'input_text', text: '<skill><name>publish</name></skill>' }],
          },
        },
        {
          timestamp: '2026-05-01T17:00:02.000Z',
          type: 'response_item',
          payload: {
            type: 'message',
            role: 'assistant',
            content: [{ type: 'output_text', text: 'No matching command here.' }],
          },
        },
      ]);

      const hits = searchCodexRolloutMessages('publish', { homeDir: home, maxFiles: 10, limit: 5 });

      assert.deepStrictEqual(hits, []);
    } finally {
      db.close();
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it('finds the closest Codex thread in a bounded post-spawn window', () => {
    const { home, db } = makeCodexHome();
    try {
      const insert = db.prepare('INSERT INTO threads VALUES (?, ?, ?, ?, ?, ?, ?, ?)');
      insert.run('too-old', 'old', 'old', 'gpt-5.5', '/repo', 'main', 1777380000, 1777380000);
      insert.run('wanted', 'wanted title', 'wanted prompt', 'gpt-5.5', '/repo', 'main', 1777384457, 1777384460);
      insert.run('too-new', 'new', 'new', 'gpt-5.5', '/repo', 'main', 1777389000, 1777389000);

      const found = findCodexThreadForSession({
        cwd: '/repo',
        createdAtMs: '2026-04-28 13:54:08',
        homeDir: home,
        maxDelaySec: 180,
      });

      assert.strictEqual(found.id, 'wanted');
      assert.strictEqual(getCodexThreadById('wanted', home).title, 'wanted title');
    } finally {
      db.close();
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it('matches Codex threads across macOS /tmp realpath aliases', () => {
    const { home, db } = makeCodexHome();
    try {
      const insert = db.prepare('INSERT INTO threads VALUES (?, ?, ?, ?, ?, ?, ?, ?)');
      insert.run('wanted', 'wanted title', 'wanted prompt', 'gpt-5.5', '/private/tmp/repo', 'main', 1777384457, 1777384460);

      const found = findCodexThreadForSession({
        cwd: '/tmp/repo',
        createdAtMs: '2026-04-28 13:54:08',
        homeDir: home,
        maxDelaySec: 180,
      });

      assert.strictEqual(found.id, 'wanted');
      assert.strictEqual(found.cwd, '/private/tmp/repo');
    } finally {
      db.close();
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it('falls back to Codex rollout metadata when state DB has no matching thread', () => {
    const { home, db } = makeCodexHome();
    try {
      writeCodexRollout(home, 'rollout-only', '2026-04-28T13:54:09.250Z');

      const found = findCodexThreadForSession({
        cwd: '/repo',
        createdAtMs: '2026-04-28 13:54:08',
        homeDir: home,
        maxDelaySec: 180,
      });

      assert.strictEqual(found.id, 'rollout-only');
      assert.strictEqual(found.cwd, '/repo');
      assert.strictEqual(found.created_at, 1777384449);
    } finally {
      db.close();
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it('matches Codex rollout metadata across macOS /tmp realpath aliases', () => {
    const { home, db } = makeCodexHome();
    try {
      writeCodexRollout(home, 'rollout-only', '2026-04-28T13:54:09.250Z', '/private/tmp/repo');

      const found = findCodexThreadForSession({
        cwd: '/tmp/repo',
        createdAtMs: '2026-04-28 13:54:08',
        homeDir: home,
        maxDelaySec: 180,
      });

      assert.strictEqual(found.id, 'rollout-only');
      assert.strictEqual(found.cwd, '/private/tmp/repo');
    } finally {
      db.close();
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it('recovers a Codex thread for a CTM session whose startup task missed the agent id', () => {
    const { home, db } = makeCodexHome();
    try {
      const insert = db.prepare('INSERT INTO threads VALUES (?, ?, ?, ?, ?, ?, ?, ?)');
      insert.run('wanted', 'wanted title', 'wanted prompt', 'gpt-5.5', '/repo', 'main', 1777384457, 1777384460);

      const found = findCodexThreadForCtmSession({
        task: { cmd: 'codex', cwd: '/repo', created_at: '2026-04-28 13:54:08' },
        homeDir: home,
        maxDelaySec: 180,
      });

      assert.strictEqual(found.id, 'wanted');
    } finally {
      db.close();
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it('cwd/time discovery never adopts a newer subagent thread; explicit id and excludeSubagents:false still can', () => {
    const { home, db } = makeCodexHome();
    try {
      db.exec('ALTER TABLE threads ADD COLUMN thread_source TEXT');
      db.exec('ALTER TABLE threads ADD COLUMN source TEXT');
      const insert = db.prepare('INSERT INTO threads (id, title, first_user_message, model, cwd, git_branch, created_at, updated_at, thread_source, source) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)');
      insert.run('user-thread', 'user', 'u', 'gpt-5.5', '/repo', 'main', 1777384457, 1777384460, 'user', 'cli');
      insert.run('sub-thread', 'sub', 's', 'gpt-5.4-mini', '/repo', 'main', 1777384458, 1777384461, 'subagent',
        JSON.stringify({ subagent: { thread_spawn: { parent_thread_id: 'user-thread' } } }));
      const task = { cmd: 'codex', cwd: '/repo', created_at: '2026-04-28 13:54:18' };
      assert.strictEqual(findCodexThreadForCtmSession({ task, homeDir: home, maxDelaySec: 180 }).id, 'user-thread');
      assert.strictEqual(findCodexThreadForCtmSession({ task, homeDir: home, maxDelaySec: 180, excludeSubagents: false }).id, 'sub-thread');
      const explicit = findCodexThreadForCtmSession({ row: { provider: 'codex', agent_session_id: 'sub-thread' }, homeDir: home });
      assert.strictEqual(explicit.id, 'sub-thread');
      // A rollout-only subagent (source object with a `subagent` key) is skipped too.
      const only = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-codex-home-'));
      try {
        const d = path.join(only, '.codex', 'sessions', '2026', '04', '28');
        fs.mkdirSync(d, { recursive: true });
        const ts = '2026-04-28T13:54:09.250Z';
        fs.writeFileSync(path.join(d, 'rollout-2026-04-28T06-54-17-rollout-sub.jsonl'), JSON.stringify({
          type: 'session_meta', timestamp: ts, payload: { id: 'rollout-sub', timestamp: ts, cwd: '/repo', source: { subagent: { thread_spawn: {} } } },
        }) + '\n');
        assert.strictEqual(findCodexThreadForSession({ cwd: '/repo', createdAtMs: '2026-04-28 13:54:08', homeDir: only, maxDelaySec: 180 }), null);
        assert.strictEqual(findCodexThreadForSession({ cwd: '/repo', createdAtMs: '2026-04-28 13:54:08', homeDir: only, maxDelaySec: 180, excludeSubagents: false }).id, 'rollout-sub');
      } finally {
        fs.rmSync(only, { recursive: true, force: true });
      }
    } finally {
      db.close();
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it('the rollout-file fallback thread never carries the live session model_id', () => {
    const { home, db } = makeCodexHome();
    try {
      const id = '5e55f37a-5e55-7394-8879-ca837b3d93aa';
      const d = path.join(home, '.codex', 'sessions', '2026', '04', '28');
      fs.mkdirSync(d, { recursive: true });
      fs.writeFileSync(path.join(d, `rollout-2026-04-28T06-54-17-${id}.jsonl`), '{}\n');
      const found = findCodexThreadForCtmSession({
        row: { provider: 'codex', agent_session_id: id },
        liveSession: { model_id: 'LIVE-MODEL', cwd: '/repo' },
        homeDir: home,
      });
      assert.strictEqual(found.id, id);
      assert.strictEqual(found.model, '');
    } finally {
      db.close();
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it('prefers Codex provider_resume_id over the rollout filename id when recovering a CTM session', () => {
    const { home, db } = makeCodexHome();
    try {
      const rolloutFileId = '5e5537c3-5e55-76d4-8fcc-61685021e20e';
      const resumeThreadId = '5e55f37a-5e55-7394-8879-ca837b3d93aa';
      const insert = db.prepare('INSERT INTO threads VALUES (?, ?, ?, ?, ?, ?, ?, ?)');
      insert.run(rolloutFileId, 'old rollout', 'old prompt', 'gpt-5.5', '/repo', 'main', 1777384400, 1777384401);
      insert.run(resumeThreadId, 'resumed thread', 'new prompt', 'gpt-5.5', '/repo', 'main', 1777384457, 1777384460);

      const found = findCodexThreadForCtmSession({
        task: { cmd: 'codex', cwd: '/repo', created_at: '2026-04-28 13:54:08' },
        row: {
          provider: 'codex',
          agent_session_id: rolloutFileId,
          provider_resume_id: resumeThreadId,
          cwd: '/repo',
        },
        homeDir: home,
        maxDelaySec: 180,
      });

      assert.strictEqual(found.id, resumeThreadId);
      assert.strictEqual(found.title, 'resumed thread');
    } finally {
      db.close();
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it('resolves the Codex resume cwd from the thread store before CTM fallback cwd', () => {
    const { home, db } = makeCodexHome();
    try {
      const threadId = '5e55dedc-5e55-7bf5-8046-c2df6e1d6640';
      db.prepare('INSERT INTO threads VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
        .run(threadId, 'wanted title', 'wanted prompt', 'gpt-5.5', '/repo', 'main', 1777384457, 1777384460);

      assert.strictEqual(
        getCodexThreadResumeCwd(threadId, { fallbackCwd: '/repo/.claude/worktrees/evaluation', homeDir: home }),
        '/repo',
      );
    } finally {
      db.close();
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it('prefers Codex state cwd over stale rollout metadata for resume', () => {
    const { home, db } = makeCodexHome();
    try {
      const threadId = '5e55f6bd-5e55-7f42-8018-c2d04e0b6c7c';
      writeCodexRollout(home, threadId, '2026-04-28T13:54:09.250Z', '/repo');
      db.prepare('INSERT INTO threads VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
        .run(
          threadId,
          'moved thread',
          'old prompt',
          'gpt-5.5',
          '/repo/.claude/worktrees/codex-remote',
          'codex-remote',
          1777384457,
          1777384460,
        );

      assert.strictEqual(
        getCodexThreadResumeCwd(threadId, { fallbackCwd: '/repo', homeDir: home }),
        '/repo/.claude/worktrees/codex-remote',
      );
    } finally {
      db.close();
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it('keeps CTM mapped cwd when Codex state cwd drifts to another worktree', () => {
    const { home, db } = makeCodexHome();
    try {
      const threadId = '5e551194-5e55-7e4a-83de-b3d33fb3f720';
      writeCodexRollout(home, threadId, '2026-04-28T13:54:09.250Z', '/repo');
      db.prepare('INSERT INTO threads VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
        .run(
          threadId,
          'drifted thread',
          'old prompt',
          'gpt-5.5',
          '/repo/.claude/worktrees/codex-remote',
          'codex-remote',
          1777384457,
          1777384460,
        );

      const info = getCodexThreadResumeCwdInfo(threadId, {
        expectedCwd: '/repo',
        fallbackCwd: '/repo/.claude/worktrees/codex-remote',
        homeDir: home,
      });

      assert.strictEqual(info.cwd, '/repo');
      assert.strictEqual(info.source, 'ctm_expected_rollout');
      assert.strictEqual(info.mismatch, true);
      assert.strictEqual(
        getCodexThreadResumeCwd(threadId, {
          expectedCwd: '/repo',
          fallbackCwd: '/repo/.claude/worktrees/codex-remote',
          homeDir: home,
        }),
        '/repo',
      );
    } finally {
      db.close();
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it('does not let unrelated expected cwd override Codex state cwd', () => {
    const { home, db } = makeCodexHome();
    try {
      const threadId = '5e551965-5e55-7ea9-82f8-5d9bcebdd1a0';
      writeCodexRollout(home, threadId, '2026-04-28T13:54:09.250Z', '/repo');
      db.prepare('INSERT INTO threads VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
        .run(
          threadId,
          'moved thread',
          'old prompt',
          'gpt-5.5',
          '/repo/.claude/worktrees/codex-remote',
          'codex-remote',
          1777384457,
          1777384460,
        );

      const info = getCodexThreadResumeCwdInfo(threadId, {
        expectedCwd: '/other/repo',
        fallbackCwd: '/repo',
        homeDir: home,
      });

      assert.strictEqual(info.cwd, '/repo/.claude/worktrees/codex-remote');
      assert.strictEqual(info.source, 'codex_state');
      assert.strictEqual(info.mismatch, true);

      const guarded = getCodexThreadResumeCwdInfo(threadId, {
        expectedCwd: '/other/repo',
        fallbackCwd: '/repo',
        homeDir: home,
        preferExpectedCwd: true,
      });
      assert.strictEqual(guarded.cwd, '/other/repo');
      assert.strictEqual(guarded.source, 'ctm_expected');
      assert.strictEqual(guarded.mismatch, true);
    } finally {
      db.close();
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it('resolves the Codex resume cwd from rollout metadata when the thread DB is unavailable', () => {
    const { home, db } = makeCodexHome();
    try {
      const threadId = '5e55f6bd-5e55-7f42-8018-c2d04e0b6c7c';
      writeCodexRollout(home, threadId, '2026-04-28T13:54:09.250Z');
      db.close();
      fs.rmSync(path.join(home, '.codex', 'state_5.sqlite'), { force: true });

      assert.strictEqual(
        getCodexThreadResumeCwd(threadId, { fallbackCwd: '/repo/.claude/worktrees/evaluation', homeDir: home }),
        '/repo',
      );
    } finally {
      try { db.close(); } catch {}
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it('does not timestamp-match non-Codex startup tasks', () => {
    const { home, db } = makeCodexHome();
    try {
      const insert = db.prepare('INSERT INTO threads VALUES (?, ?, ?, ?, ?, ?, ?, ?)');
      insert.run('wanted', 'wanted title', 'wanted prompt', 'gpt-5.5', '/repo', 'main', 1777384457, 1777384460);

      const found = findCodexThreadForCtmSession({
        task: { cmd: 'bash', cwd: '/repo', created_at: '2026-04-28 13:54:08' },
        homeDir: home,
        maxDelaySec: 180,
      });

      assert.strictEqual(found, null);
    } finally {
      db.close();
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it('does not guess when the closest Codex timestamp is ambiguous', () => {
    const { home, db } = makeCodexHome();
    try {
      const insert = db.prepare('INSERT INTO threads VALUES (?, ?, ?, ?, ?, ?, ?, ?)');
      insert.run('a', 'a', 'a', 'gpt-5.5', '/repo', 'main', 1777384457, 1777384460);
      insert.run('b', 'b', 'b', 'gpt-5.5', '/repo', 'main', 1777384457, 1777384461);

      const found = findCodexThreadForSession({
        cwd: '/repo',
        createdAtMs: '2026-04-28 13:54:08',
        homeDir: home,
      });
      assert.strictEqual(found, null);
    } finally {
      db.close();
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it('uses Codex rollout millisecond timestamps to break state-db second ties', () => {
    const { home, db } = makeCodexHome();
    try {
      const idA = '5e55f37a-5e55-7394-8879-ca837b3d93aa';
      const idB = '5e55d95c-5e55-7b68-8595-562b89a7732f';
      const insert = db.prepare('INSERT INTO threads VALUES (?, ?, ?, ?, ?, ?, ?, ?)');
      insert.run(idA, 'a', 'a', 'gpt-5.5', '/repo', 'main', 1777384457, 1777384460);
      insert.run(idB, 'b', 'b', 'gpt-5.5', '/repo', 'main', 1777384457, 1777384461);
      writeCodexRollout(home, idA, '2026-04-28T13:54:17.900Z');
      writeCodexRollout(home, idB, '2026-04-28T13:54:17.100Z');

      const found = findCodexThreadForSession({
        cwd: '/repo',
        createdAtMs: '2026-04-28 13:54:08',
        homeDir: home,
      });
      assert.strictEqual(found.id, idB);
    } finally {
      db.close();
      fs.rmSync(home, { recursive: true, force: true });
    }
  });
});
