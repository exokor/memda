'use strict';
// Which provider TUI the render lane publishes as `claude` on a pair's PATH.
//
// `dev-server.js` publishes `tests/fixtures/resume-agents/claude` (the resume fake) by default. A spec
// that needs a DIFFERENT `claude`-classified TUI -- e.g. `tests/fixtures/slash-command-agent/claude`,
// the phone slash-command census provider -- sets
// `CTM_RENDER_CLAUDE_FIXTURE` to that source file before the pair boots and then restarts the pair:
// `_renderEnv()` reads this per boot, so the restart publishes the spec's own file and verifies it.
// Absent/empty keeps today's behaviour byte-for-byte.
//
// The choice lives in its own module because `dev-server.js` is size-frozen
// (`lint/file-size-freeze.json`, "frozen files only shrink"): the call site there stays a single line.

const path = require('node:path');
const { projectDirs } = require('../../../../../tools/lib-repo-layout');

/** The default source file published as `claude`: the resume-agent fake. */
function defaultRenderClaudeFixture(root) {
  return path.join(root, projectDirs(root).ctm, 'tests', 'fixtures', 'resume-agents', 'claude');
}

/**
 * The source file `_renderEnv()` must copy to `<fakeBin>/claude` for this boot.
 * @param {string} root the repo root
 * @param {NodeJS.ProcessEnv} [env]
 */
function resolveRenderClaudeFixture(root, env = process.env) {
  const override = String((env && env.CTM_RENDER_CLAUDE_FIXTURE) || '').trim();
  return override || defaultRenderClaudeFixture(root);
}

module.exports = { resolveRenderClaudeFixture, defaultRenderClaudeFixture };
