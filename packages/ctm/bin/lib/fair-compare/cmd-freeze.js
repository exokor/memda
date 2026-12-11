'use strict';

// `fair-compare freeze` — hash every run input and write manifest.json.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { freeze } = require('./manifest');

function parseArgs(argv) {
  const out = {};
  const valued = new Set(['--run-id', '--state-root']);
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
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
  const runRoot = path.join(stateRoot, 'fair-compare', args.runId);
  const hiddenRoot = path.join(stateRoot, 'fair-compare-hidden', args.runId);

  if (!fs.existsSync(path.join(runRoot, 'run.json'))) {
    return { exitCode: 1, json: { ok: false, error: 'run_not_found', runRoot } };
  }

  const { digest } = freeze({ runRoot, hiddenRoot });
  return { exitCode: 0, json: { ok: true, runRoot, hiddenRoot, digest } };
}

module.exports = { run };
