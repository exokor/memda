'use strict';
// @test-inputs: ../../server/parts/51-compute-worktree.js
// Fixtures extracted from tests-integration/worktree-api.test.js so the test file
// stays under the file-size cap. Moved verbatim; only require paths changed.

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const gitUtils = require('../../git-utils');
const { sanitizedGitEnv } = require('../../../../tools/git-test-env.js');

// `seconds` slows the checkout; `'blocked'` never finishes it, so a timeout under test is the only
// event that can settle the call (one-sided at any host load). The timeout signals git's whole
// process group, which ends this filter too.
function addSlowCheckoutFile(d, seconds = '0.2') {
  const wait = seconds === 'blocked' ? 'sleep 3600' : `sleep ${seconds}`;
  execFileSync('git', ['config', 'filter.ctm-slow.smudge', `sh -c "${wait}; cat"`], { cwd: d, env: sanitizedGitEnv() });
  execFileSync('git', ['config', 'filter.ctm-slow.clean', 'cat'], { cwd: d, env: sanitizedGitEnv() });
  fs.writeFileSync(path.join(d, '.gitattributes'), '*.slow filter=ctm-slow\n');
  fs.writeFileSync(path.join(d, 'checkout.slow'), 'slow checkout\n');
  execFileSync('git', ['add', '.gitattributes', 'checkout.slow'], { cwd: d, env: sanitizedGitEnv() });
  execFileSync('git', ['commit', '-q', '-m', 'add slow checkout file'], { cwd: d, env: sanitizedGitEnv() });
}

const Module = require('module');

const REMOVE_HANDLER_PATH = path.join(__dirname, '..', '..', 'server/parts/51-compute-worktree.js');

function loadRemoveWorktreeHandler(overrides = {}) {
  const calls = [];
  const invalidations = [];
  const state = { _projectRoot: overrides.projectRoot || '', sessions: overrides.sessions || new Map() };
  // The handler's pre-check is ONE op — the inventory read, the target resolution
  // and the unmerged lookup happen inside it, on the worker's interactive class. The ops below are
  // the real git-utils implementations, so the tests keep exercising real repos and real refusals.
  const ops = {
    prepareWorktreeRemoval: async ({ cwd, name, worktreePath, checkUnmerged, baseBranch }) =>
      gitUtils.prepareWorktreeRemoval(cwd, { name, worktreePath, checkUnmerged, baseBranch }),
    removeWorktree: async ({ cwd, worktreePath, deleteBranch }) => gitUtils.removeWorktree(cwd, worktreePath, deleteBranch),
    ...(overrides.ops || {}),
  };
  const m = new Module(REMOVE_HANDLER_PATH, module);
  m.filename = REMOVE_HANDLER_PATH;
  m.paths = Module._nodeModulePaths(path.dirname(REMOVE_HANDLER_PATH));
  const native = m.require.bind(m);
  m.require = (id) => {
    if (id === '../state') return state;
    if (id === './06-run-ctm') {
      return {
        _runWorktreeWorkerOp: async (op, opts) => {
          calls.push({ op, opts });
          const fn = ops[op];
          if (!fn) throw new Error(`unexpected worktree worker op: ${op}`);
          return fn(opts);
        },
      };
    }
    if (id === './50-api-capabilities') return { _resolveWorktreeApiCwd: async () => overrides.cwd };
    if (id === './39-handle-kill') {
      return {
        // The real helper canonicalises (S._memoizedSafeRealpath); an identity stub made a session on
        // /var/... miss the /private/var/... path git reports on macOS, so the in-use 409 never fired.
        _safePathForCompare: (p) => { if (!p) return ''; try { return fs.realpathSync(String(p)); } catch { return String(p); } },
        _invalidateWorktreeCaches: (cwd) => invalidations.push(cwd),
      };
    }
    if (id.startsWith('./')) return {};
    return native(id);
  };
  m._compile(fs.readFileSync(REMOVE_HANDLER_PATH, 'utf8'), REMOVE_HANDLER_PATH);
  return { apiRemoveWorktree: m.exports.apiRemoveWorktree, calls, invalidations, state };
}

function fakeRes() {
  return {
    status: 0,
    body: null,
    writeHead(status) { this.status = status; return this; },
    end(body) { this.body = body === undefined ? null : JSON.parse(body); return this; },
  };
}

// The response, not the handler's return value, is the completion signal:
// apiRemoveWorktree answers from its own async continuation (historically it did
// not even return that flow), so awaiting only the call would read status 0.
async function callRemoveWorktree(handler, url) {
  const res = fakeRes();
  let answered;
  const response = new Promise(resolve => { answered = resolve; });
  const end = res.end.bind(res);
  res.end = (body) => { const out = end(body); answered(); return out; };
  await handler({ url }, res);
  await response;
  return res;
}

function destructiveOps(calls) {
  return calls.filter(c => c.op === 'removeWorktree' || c.op === 'deleteBranch');
}

function gitOut(d, ...args) {
  return execFileSync('git', ['-C', d, ...args], { env: sanitizedGitEnv() }).toString();
}

module.exports = {
  addSlowCheckoutFile,
  REMOVE_HANDLER_PATH,
  loadRemoveWorktreeHandler,
  fakeRes,
  callRemoveWorktree,
  destructiveOps,
  gitOut,
};
