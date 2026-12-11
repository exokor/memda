'use strict';

// Reads a delegate-skill template exactly as committed at an old commit (`git show`), for the
// installer tests that need the REAL historical text of a field copy (e.g. 3.0.0). Lives in a
// helper so the unit-tier test file itself spawns nothing. Returns null when git or the commit is
// unavailable (shallow clone, packaged tree) so callers can t.skip with a reason.

const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { sanitizedGitEnv } = require('../../../../tools/git-test-env');

const REPO_ROOT = path.resolve(__dirname, '..', '..', '..', '..');

function gitTemplateText(commit, agent) {
  const spec = `${commit}:packages/agent/skills/_templates/delegate-worker/templates/${agent}/SKILL.md`;
  const r = spawnSync('git', ['show', spec], { cwd: REPO_ROOT, env: sanitizedGitEnv(), maxBuffer: 16 * 1024 * 1024 });
  return r.status === 0 && r.stdout.length > 0 ? r.stdout : null;
}

module.exports = { gitTemplateText };
