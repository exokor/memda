'use strict';

const path = require('node:path');
const { execFile } = require('./process-launch');

function _trim(value, max = 2000) {
  return String(value || '').trim().slice(0, max);
}

function _execFile(cmd, args, options = {}) {
  return new Promise((resolve) => {
    execFile(cmd, args, {
      cwd: options.cwd,
      timeout: Math.max(250, Number(options.timeoutMs || 1500)),
      encoding: 'utf8',
      maxBuffer: 1024 * 1024,
    }, (error, stdout, stderr) => {
      if (error) {
        resolve({ ok: false, error: _trim(error.message || stderr || error), stdout: _trim(stdout) });
        return;
      }
      resolve({ ok: true, stdout: _trim(stdout) });
    });
  });
}

async function loadRuntimeVersionInfo(options = {}) {
  const cwd = path.resolve(options.cwd || path.resolve(__dirname, '..', '..', '..'));
  const bootedAt = Number(options.bootedAt || Date.now());
  const [commit, shortCommit, branch, status] = await Promise.all([
    _execFile('git', ['rev-parse', 'HEAD'], { cwd, timeoutMs: options.timeoutMs }),
    _execFile('git', ['rev-parse', '--short=12', 'HEAD'], { cwd, timeoutMs: options.timeoutMs }),
    _execFile('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { cwd, timeoutMs: options.timeoutMs }),
    _execFile('git', ['--no-optional-locks', 'status', '--porcelain'], { cwd, timeoutMs: options.timeoutMs }),
  ]);
  const errors = [commit, shortCommit, branch, status].filter(r => !r.ok).map(r => r.error);
  const statusLines = status.ok && status.stdout ? status.stdout.split('\n').filter(Boolean) : [];
  return {
    ok: commit.ok,
    generatedAt: Date.now(),
    bootedAt,
    bootedAtIso: new Date(bootedAt).toISOString(),
    cwd,
    commit: commit.ok ? commit.stdout : '',
    shortCommit: shortCommit.ok ? shortCommit.stdout : '',
    branch: branch.ok ? branch.stdout : '',
    dirty: status.ok ? statusLines.length > 0 : null,
    dirtyCount: statusLines.length,
    source: 'git',
    errors,
  };
}

function createRuntimeVersionSnapshot(options = {}) {
  const state = {
    ok: false,
    loading: true,
    generatedAt: Date.now(),
    bootedAt: Number(options.bootedAt || Date.now()),
    bootedAtIso: new Date(Number(options.bootedAt || Date.now())).toISOString(),
    cwd: path.resolve(options.cwd || path.resolve(__dirname, '..', '..', '..')),
    commit: '',
    shortCommit: '',
    branch: '',
    dirty: null,
    dirtyCount: 0,
    source: 'git',
    errors: [],
  };
  const ready = loadRuntimeVersionInfo(options)
    .then((info) => {
      Object.assign(state, info, { loading: false });
      return state;
    })
    .catch((error) => {
      Object.assign(state, {
        ok: false,
        loading: false,
        generatedAt: Date.now(),
        errors: [_trim(error && error.message ? error.message : error)],
      });
      return state;
    });
  return {
    ready,
    get() { return { ...state }; },
  };
}

module.exports = {
  createRuntimeVersionSnapshot,
  loadRuntimeVersionInfo,
};
