'use strict';

// One
// resolver for the Claude Code projects root, so the JSONL watcher and the boot restore-index
// scan agree with the directory the spawned `claude` child actually writes transcripts under.
// The child honors a non-empty CLAUDE_CONFIG_DIR (`spawnEnv.CLAUDE_CONFIG_DIR || <HOME>/.claude`,
// lib/session-create/provider-launch-context.js); the watcher's old default was the module-load
// constant `<home>/.claude/projects`, which ignored it — so a box running CTM with
// CLAUDE_CONFIG_DIR set watched the wrong tree and rows stayed `no-jsonl-path` until the next boot
// backfill.
//
// Fails before the fix: the `JsonlWatcher default claude root` case with the env set below saw
// `<home>/.claude/projects` instead of `<CLAUDE_CONFIG_DIR>/projects`.

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { resolveClaudeProjectsRoot } = require('../lib/resume-cwd');
const { JsonlWatcher } = require('../lib/fs-watcher');

let scratch;

before(() => { scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-resume-cwd-')); });
after(() => { fs.rmSync(scratch, { recursive: true, force: true }); });

describe('resolveClaudeProjectsRoot', () => {
  it('uses <homeDir>/.claude/projects when CLAUDE_CONFIG_DIR is blank', () => {
    assert.equal(
      resolveClaudeProjectsRoot({ homeDir: '/home/u', claudeConfigDir: '' }),
      path.join('/home/u', '.claude', 'projects'),
    );
    assert.equal(
      resolveClaudeProjectsRoot({ homeDir: '/home/u', env: {} }),
      path.join('/home/u', '.claude', 'projects'),
    );
  });

  it('uses <CLAUDE_CONFIG_DIR>/projects when set, trimming surrounding whitespace', () => {
    assert.equal(
      resolveClaudeProjectsRoot({ homeDir: '/home/u', claudeConfigDir: '  /cfg/claude  ' }),
      path.join('/cfg/claude', 'projects'),
    );
    assert.equal(
      resolveClaudeProjectsRoot({ homeDir: '/home/u', env: { CLAUDE_CONFIG_DIR: '/cfg/claude' } }),
      path.join('/cfg/claude', 'projects'),
    );
  });

  it('treats a whitespace-only CLAUDE_CONFIG_DIR as unset', () => {
    assert.equal(
      resolveClaudeProjectsRoot({ homeDir: '/home/u', claudeConfigDir: '   ' }),
      path.join('/home/u', '.claude', 'projects'),
    );
  });
});

describe('JsonlWatcher default claude root', () => {
  // Env is set in before()/per-test and restored in after(); never at module top level.
  let saved;

  before(() => { saved = process.env.CLAUDE_CONFIG_DIR; });
  after(() => {
    if (saved === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = saved;
  });

  it('watches <CLAUDE_CONFIG_DIR>/projects when the env is set at construction', () => {
    const configDir = path.join(scratch, 'cfg');
    process.env.CLAUDE_CONFIG_DIR = configDir;
    const watcher = new JsonlWatcher();
    try {
      assert.equal(watcher.rootHealthSnapshot()[0].configuredPath, path.join(configDir, 'projects'));
    } finally {
      watcher.stop();
    }
  });

  it('falls back to <home>/.claude/projects when the env is unset', () => {
    delete process.env.CLAUDE_CONFIG_DIR;
    const watcher = new JsonlWatcher();
    try {
      assert.equal(watcher.rootHealthSnapshot()[0].configuredPath, path.join(os.homedir(), '.claude', 'projects'));
    } finally {
      watcher.stop();
    }
  });
});
