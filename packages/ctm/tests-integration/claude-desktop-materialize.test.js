'use strict';

/*
 * claude-desktop-materialize.test.js — Step 1 of the Claude Desktop snapshot-and-fork.
 *
 * `materializeForkTranscript` turns a read-only Claude Desktop conversation (cached text
 * only) into a valid, resumable Claude Code `.jsonl` so the fork can be continued in a
 * terminal via `claude --resume <forkId>`. The transcript must satisfy Claude Code's resume
 * contract, which CTM already encodes in lib/resume-preflight.js:
 *   - it lives in claudeProjectDirForCwd(cwd) so `path.dirname` matches the launch cwd,
 *   - it carries real conversation lines (type user/assistant) so transcriptHasConversation
 *     returns true, and
 *   - its parentUuid chain is unbroken so Claude can reconstruct the DAG.
 * Only text carries over (Desktop never recorded tool calls / working dir), and the fork is
 * deduped on the originating Desktop uuid via a first-line sentinel.
 */

const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const desktop = require('../lib/claude-desktop-sessions');
const resumeCwd = require('../lib/resume-cwd');
const resumePreflight = require('../lib/resume-preflight');

// Deterministic uuid generator so we can assert the parentUuid chain.
function counterUuids() {
  let n = 0;
  return () => `u${n++}`;
}

function makeTempRoots() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-desktop-fork-'));
  const claudeConfigDir = path.join(root, '.claude');
  const work = path.join(root, 'work');
  fs.mkdirSync(work, { recursive: true });
  return { root, claudeConfigDir, work };
}

function availableClaudeCli(root) {
  const bin = path.join(root, 'test-bin');
  fs.mkdirSync(bin, { recursive: true });
  const cli = path.join(bin, 'claude');
  fs.writeFileSync(cli, '#!/bin/sh\nexit 0\n');
  fs.chmodSync(cli, 0o755);
  return {
    cacheFile: path.join(root, 'agent-cli-cache.json'),
    env: { PATH: bin },
    extraBinDirs: [],
    now: 1000,
  };
}

const SAMPLE_SESSION = {
  uuid: 'desktop-conv-uuid-123',
  model: 'claude-opus-4-8',
  messages: [
    { role: 'user', text: 'Help me plan a recipe app', timestamp: '2026-06-21T10:00:00.000Z' },
    { role: 'assistant', text: 'Sure — here is a plan.', timestamp: '2026-06-21T10:00:05.000Z' },
    { role: 'user', text: 'Add task management', timestamp: '2026-06-21T10:01:00.000Z' },
  ],
};

test('materializes a transcript resume-preflight accepts from the chosen cwd', async () => {
  const { root, claudeConfigDir, work } = makeTempRoots();
  try {
    const forkSessionId = 'aaaaaaaa-0000-4000-8000-00000000000a';
    const result = await desktop.materializeForkTranscript(SAMPLE_SESSION, {
      forkSessionId,
      cwd: work,
      desktopUuid: SAMPLE_SESSION.uuid,
      homeDir: root,
      claudeConfigDir,
      uuidFn: counterUuids(),
    });

    const expectedDir = resumeCwd.claudeProjectDirForCwd(work, { homeDir: root, claudeConfigDir });
    assert.equal(result.jsonlPath, path.join(expectedDir, `${forkSessionId}.jsonl`));
    assert.equal(result.sessionId, forkSessionId);
    assert.ok(fs.existsSync(result.jsonlPath), 'transcript file written');

    // Recognized as a real conversation, and resume validation passes for THIS cwd.
    assert.equal(resumePreflight.transcriptHasConversation(result.jsonlPath), true);
    const verdict = resumePreflight.validateResumeTarget({
      agentType: 'claude',
      resumeId: forkSessionId,
      cwd: work,
      homeDir: root,
      claudeConfigDir,
      agentCliOpts: availableClaudeCli(root),
    });
    assert.equal(verdict.ok, true, JSON.stringify(verdict));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('writes an unbroken parentUuid chain, cwd on every line, and typed content blocks', async () => {
  const { root, claudeConfigDir, work } = makeTempRoots();
  try {
    const result = await desktop.materializeForkTranscript(SAMPLE_SESSION, {
      forkSessionId: 'bbbbbbbb-0000-4000-8000-00000000000b',
      cwd: work,
      desktopUuid: SAMPLE_SESSION.uuid,
      homeDir: root,
      claudeConfigDir,
      uuidFn: counterUuids(),
    });

    const lines = fs.readFileSync(result.jsonlPath, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    assert.equal(lines.length, 3, 'one line per usable message');

    const expectedCwd = resumeCwd.canonicalizeClaudeProjectPath(work, { homeDir: root });
    let prev = null;
    lines.forEach((line, i) => {
      assert.equal(line.cwd, expectedCwd, `line ${i} carries the resolved cwd`);
      assert.equal(line.sessionId, 'bbbbbbbb-0000-4000-8000-00000000000b');
      assert.equal(line.parentUuid, prev, `line ${i} chains to the previous uuid`);
      assert.ok(line.uuid, `line ${i} has a uuid`);
      prev = line.uuid;
    });

    // user content is a plain string; assistant content is a [{type:'text'}] block array.
    assert.equal(lines[0].type, 'user');
    assert.equal(lines[0].message.content, 'Help me plan a recipe app');
    assert.equal(lines[1].type, 'assistant');
    assert.deepEqual(lines[1].message.content, [{ type: 'text', text: 'Sure — here is a plan.' }]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('stamps the originating Desktop uuid sentinel on the first line only', async () => {
  const { root, claudeConfigDir, work } = makeTempRoots();
  try {
    const result = await desktop.materializeForkTranscript(SAMPLE_SESSION, {
      forkSessionId: 'cccccccc-0000-4000-8000-00000000000c',
      cwd: work,
      desktopUuid: SAMPLE_SESSION.uuid,
      homeDir: root,
      claudeConfigDir,
      uuidFn: counterUuids(),
    });
    const lines = fs.readFileSync(result.jsonlPath, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    assert.equal(lines[0]._ctmForkedFromDesktop, SAMPLE_SESSION.uuid);
    assert.equal(lines[1]._ctmForkedFromDesktop, undefined);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('refuses to overwrite an existing transcript', async () => {
  const { root, claudeConfigDir, work } = makeTempRoots();
  try {
    const forkSessionId = 'dddddddd-0000-4000-8000-00000000000d';
    const dir = resumeCwd.claudeProjectDirForCwd(work, { homeDir: root, claudeConfigDir });
    fs.mkdirSync(dir, { recursive: true });
    const target = path.join(dir, `${forkSessionId}.jsonl`);
    fs.writeFileSync(target, '{"type":"user","message":{"role":"user","content":"pre-existing"}}\n');

    await assert.rejects(desktop.materializeForkTranscript(SAMPLE_SESSION, {
      forkSessionId,
      cwd: work,
      desktopUuid: SAMPLE_SESSION.uuid,
      homeDir: root,
      claudeConfigDir,
    }), /exist/i);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('refuses when there are no usable cached messages', async () => {
  const { root, claudeConfigDir, work } = makeTempRoots();
  try {
    await assert.rejects(desktop.materializeForkTranscript(
      { uuid: 'empty', messages: [{ role: 'system', text: 'note' }, { role: 'user', text: '   ' }] },
      { forkSessionId: 'eeeeeeee-0000-4000-8000-00000000000e', cwd: work, desktopUuid: 'empty', homeDir: root, claudeConfigDir },
    ), /no .*message/i);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
