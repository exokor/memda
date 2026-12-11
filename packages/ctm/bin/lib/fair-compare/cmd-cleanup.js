'use strict';

// `fair-compare cleanup` — reclaim a run's working dirs, never its records.
//
// Without --all it removes runRoot's arms/ and mirrors/ (the heavy, regenerable trees). With --all
// it removes runRoot and hiddenRoot outright. Every removal goes through removeRunRoot's guard.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { removeRunRoot } = require('./replay-repo');

const REPO_ROOT_DEFAULT = path.resolve(__dirname, '..', '..', '..', '..', '..');

function parseArgs(argv) {
  const out = { all: false };
  const valued = new Set(['--run-id', '--state-root', '--repo-root']);
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--all') {
      out.all = true;
      continue;
    }
    if (!valued.has(a)) continue;
    const v = argv[i + 1];
    if (v === undefined || v.startsWith('--')) continue;
    i++;
    out[a.slice(2).replace(/-([a-z])/g, (_, c) => c.toUpperCase())] = v;
  }
  return out;
}

function defaultStateRoot() {
  const base = process.env.XDG_STATE_HOME || path.join(os.homedir(), '.local', 'state');
  return path.join(base, 'ctm-memda');
}

async function run(argv) {
  const args = parseArgs(argv);
  if (!args.runId) return { exitCode: 2, json: { ok: false, error: 'missing_run_id' } };

  const stateRoot = args.stateRoot || defaultStateRoot();
  const repoRoot = path.resolve(args.repoRoot || REPO_ROOT_DEFAULT);
  const runRoot = path.join(stateRoot, 'fair-compare', args.runId);
  const hiddenRoot = path.join(stateRoot, 'fair-compare-hidden', args.runId);

  if (!fs.existsSync(path.join(runRoot, 'run.json'))) {
    return { exitCode: 1, json: { ok: false, error: 'run_not_found', runRoot } };
  }

  if (args.all) {
    try {
      removeRunRoot({ root: hiddenRoot, repoRoot });
      removeRunRoot({ root: runRoot, repoRoot });
    } catch (e) {
      return { exitCode: 1, json: { ok: false, error: (e && e.code) || 'cleanup_failed', message: (e && e.message) || String(e) } };
    }
    return { exitCode: 0, json: { ok: true, removed: [runRoot, hiddenRoot] } };
  }

  // Partial: drop only the regenerable working trees, keep run.json / task records / manifest.
  try {
    fs.rmSync(path.join(runRoot, 'arms'), { recursive: true, force: true });
    fs.rmSync(path.join(runRoot, 'mirrors'), { recursive: true, force: true });
  } catch (e) {
    return { exitCode: 1, json: { ok: false, error: 'cleanup_failed', message: (e && e.message) || String(e) } };
  }
  return { exitCode: 0, json: { ok: true, removed: [path.join(runRoot, 'arms'), path.join(runRoot, 'mirrors')] } };
}

module.exports = { run };
