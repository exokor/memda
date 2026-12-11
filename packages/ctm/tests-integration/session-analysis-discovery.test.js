'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { getAllSessionFiles } = require('../session-utils');

function failure(code, target) {
  return Object.assign(new Error(`${code}: ${target}`), { code, path: target });
}

function discoveryOptions(fsModule) {
  return {
    strict: true,
    fsModule,
    claudeProjectsDir: '/claude-projects',
    memdaSessionsDir: '/memda-sessions',
    codexSessionRoots: ['/codex-sessions'],
    includeDesktop: false,
  };
}

test('strict scheduled discovery propagates project/provider readdir and stat I/O failures', () => {
  const cases = [
    {
      name: 'project root readdir', code: 'EACCES',
      readdirSync(target) { if (target === '/claude-projects') throw failure('EACCES', target); return []; },
      statSync() { throw new Error('unexpected stat'); },
    },
    {
      name: 'project directory stat', code: 'EIO',
      readdirSync(target) { if (target === '/claude-projects') return ['project']; return []; },
      statSync(target) { throw failure('EIO', target); },
    },
    {
      name: 'project directory readdir', code: 'EACCES',
      readdirSync(target) {
        if (target === '/claude-projects') return ['project'];
        if (target === '/claude-projects/project') throw failure('EACCES', target);
        return [];
      },
      statSync() { return { isDirectory: () => true }; },
    },
    {
      name: 'Memda provider readdir', code: 'EIO',
      readdirSync(target) {
        if (target === '/claude-projects') throw failure('ENOENT', target);
        if (target === '/memda-sessions') throw failure('EIO', target);
        return [];
      },
      statSync() { throw new Error('unexpected stat'); },
    },
    {
      name: 'Memda provider stat', code: 'EACCES',
      readdirSync(target) {
        if (target === '/claude-projects') throw failure('ENOENT', target);
        if (target === '/memda-sessions') return ['memda-session.jsonl'];
        return [];
      },
      statSync(target) { throw failure('EACCES', target); },
    },
    {
      name: 'Codex provider readdir', code: 'EIO',
      readdirSync(target) {
        if (target === '/claude-projects' || target === '/memda-sessions') throw failure('ENOENT', target);
        if (target === '/codex-sessions') throw failure('EIO', target);
        return [];
      },
      statSync() { throw new Error('unexpected stat'); },
    },
  ];

  for (const subject of cases) {
    assert.throws(
      () => getAllSessionFiles(discoveryOptions(subject)),
      (error) => error?.code === subject.code,
      subject.name,
    );
  }
});

test('real filesystem traversal observes cooperative cancellation between discovered files', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-analysis-discovery-cancel-'));
  const claudeProjectsDir = path.join(dir, 'projects');
  const projectDir = path.join(claudeProjectsDir, 'project');
  fs.mkdirSync(projectDir, { recursive: true });
  for (let index = 0; index < 500; index++) {
    fs.writeFileSync(path.join(projectDir, `session-${index}.jsonl`), '{}');
  }
  let checks = 0;
  try {
    assert.throws(() => getAllSessionFiles({
      strict: true,
      assertLive() {
        checks += 1;
        if (checks === 30) throw Object.assign(new Error('cancelled during discovery'), {
          code: 'CTM_READ_POOL_REQUEST_CANCELLED',
        });
      },
      claudeProjectsDir,
      memdaSessionsDir: path.join(dir, 'missing-memda'),
      codexSessionRoots: [path.join(dir, 'missing-codex')],
      includeDesktop: false,
    }), (error) => error?.code === 'CTM_READ_POOL_REQUEST_CANCELLED');
    assert.equal(checks, 30);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
