'use strict';

// The ceiling gate of a remote create that is accepted first and completed later.
//
// The hub's phase-B wait (`create-accepted` → `created`) is CREATE_ACCEPTED_CEILING_MS =
// 120 s, derived from the BOX's own bounded create phases (they sum to 97.5 s). That is a
// ratchet, not a coincidence: the moment a box-side bound is raised, the hub would start giving up on
// a create the box could still legitimately finish — the exact failure the two-phase wait exists to remove
// (an observed create that finished seconds after the hub had already reported failure).
//
// So every term of that sum is read from the code that owns it, never copied:
//   * imported when the module exports the constant (LAUNCH_PLAN_DEFAULT_REQUEST_TIMEOUT_MS,
//     SUBAGENT_PICK_READ_TIMEOUT_MS) — a change there moves this test with no edit here;
//   * read out of the source text when it is a private literal (lib/db-owner-worker-client.js does NOT
//     export DEFAULT_REQUEST_TIMEOUT_MS; the readLaunchMetadata / readResumeReadyHistory calls pass a
//     bare `timeoutMs:`; the codex MCP wait is a destructuring default). The reads run over the source
//     with comments stripped (`tools/lib/lint-mask.js` stripComments), so prose cannot satisfy them. Reading
//     the text keeps this file unit-tier: server.js is never required, so nothing boots.
//
// The failure message names every term and its value, because "the ceiling is too small" is only
// actionable with the arithmetic in front of you.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { stripComments } = require('../../../tools/lib/lint-mask');
const { CREATE_ACCEPTED_CEILING_MS, DEFAULT_TIMEOUT_MS } = require('../lib/remote-machine-create');
const { LAUNCH_PLAN_DEFAULT_REQUEST_TIMEOUT_MS } = require('../lib/launch-plan-pool');
const { SUBAGENT_PICK_READ_TIMEOUT_MS } = require('../lib/session-create/subagent-pick');

const PROJECT_ROOT = path.join(__dirname, '..');

/**
 * The source of a project file with its COMMENTS masked out: a numeric literal that only appears in
 * prose cannot satisfy a read, while string literals (the op names the reads are anchored on) survive.
 */
function codeOf(relativePath) {
  const absolute = path.join(PROJECT_ROOT, relativePath);
  assert.ok(fs.existsSync(absolute), `${relativePath} still exists`);
  // server.js is a split loader: its text is the logical program it composes, read through
  // tests/helpers/source-slice.js. Every other file is read as before.
  const text = relativePath.split(path.sep).join('/') === 'server.js'
    ? require('./helpers/source-slice').readLogicalSource('packages/ctm/server.js')
    : fs.readFileSync(absolute, 'utf8');
  return stripComments(text);
}

/** `NAME = <n>` / `NAME = <n> * <n>` (the repo writes long durations as a product, e.g. `30 * 1000`). */
function declaredMs(source, name, file) {
  const match = source.match(new RegExp(`\\b${name}\\s*=\\s*([0-9][0-9_]*(?:\\s*\\*\\s*[0-9][0-9_]*)*)`));
  assert.ok(match, `${file}: ${name} is still declared`);
  return match[1].split('*').reduce((product, part) => product * Number(part.trim().replace(/_/g, '')), 1);
}

/** The `<ms>` of the first `timeoutMs: <ms>` inside the call that carries `marker`. */
function callTimeoutMs(source, marker, file) {
  const at = source.indexOf(marker);
  assert.notEqual(at, -1, `${file}: the ${marker} call is still there`);
  const match = source.slice(at, at + 800).match(/timeoutMs:\s*([0-9][0-9_]*)/);
  assert.ok(match, `${file}: the ${marker} call still declares its own bounded timeoutMs`);
  return Number(match[1].replace(/_/g, ''));
}

/** `maxWaitMs = <n>` — the codex MCP wait's own destructuring default. */
function defaultedMaxWaitMs(source, file) {
  const match = source.match(/\bmaxWaitMs\s*=\s*([0-9][0-9_]*)/);
  assert.ok(match, `${file}: maxWaitMs still has a numeric default`);
  return Number(match[1].replace(/_/g, ''));
}

test('CREATE_ACCEPTED_CEILING_MS covers every bounded phase of the box\'s create path', () => {
  // (1) The db-owner read the box's create path issues. lib/db-owner-worker-client.js does not export
  // the constant (its exports are the client class/factory and the parent-wedge watchdog), so the
  // declaration is read from the source text rather than required.
  const dbOwnerClient = codeOf(path.join('lib', 'db-owner-worker-client.js'));
  const dbOwnerRequestTimeoutMs = declaredMs(dbOwnerClient, 'DEFAULT_REQUEST_TIMEOUT_MS', 'lib/db-owner-worker-client.js');

  // (2) The launch plan is prepared through this pool, and the create path allows the rung retry to run the
  // whole plan a second time (prepared.js:243 `runLaunchPlan`), hence ×2.
  const launchPlanRequestTimeoutMs = LAUNCH_PLAN_DEFAULT_REQUEST_TIMEOUT_MS;

  // (3) The codex MCP readiness gate the plan waits behind (lib/codex-mcp-launch-wait.js).
  const codexMcpMaxWaitMs = defaultedMaxWaitMs(codeOf(path.join('lib', 'codex-mcp-launch-wait.js')), 'lib/codex-mcp-launch-wait.js');

  // (4) The subagent-pick read (lib/session-create/subagent-pick.js) — imported, since it is exported.
  const subagentPickReadTimeoutMs = SUBAGENT_PICK_READ_TIMEOUT_MS;

  // (5) `readLaunchMetadata` (lib/session-create/prepared.js) — the first op of the admitted create,
  // once per plan attempt, hence ×2.
  const launchMetadataTimeoutMs = callTimeoutMs(
    codeOf(path.join('lib', 'session-create', 'prepared.js')), "'readLaunchMetadata'", 'lib/session-create/prepared.js',
  );

  // (6) `readResumeReadyHistory` (server.js, the resume-ready estimator's history read) — read from the
  // SOURCE TEXT on purpose: this file is unit-tier and never requires server.js.
  const resumeReadyHistoryTimeoutMs = callTimeoutMs(codeOf('server.js'), "'readResumeReadyHistory'", 'server.js');

  const terms = [
    ['DEFAULT_REQUEST_TIMEOUT_MS (lib/db-owner-worker-client.js)', dbOwnerRequestTimeoutMs],
    ['LAUNCH_PLAN_DEFAULT_REQUEST_TIMEOUT_MS × 2 (lib/launch-plan-pool.js)', 2 * launchPlanRequestTimeoutMs],
    ['codex MCP maxWaitMs (lib/codex-mcp-launch-wait.js)', codexMcpMaxWaitMs],
    ['SUBAGENT_PICK_READ_TIMEOUT_MS (lib/session-create/subagent-pick.js)', subagentPickReadTimeoutMs],
    ['readLaunchMetadata timeoutMs × 2 (lib/session-create/prepared.js)', 2 * launchMetadataTimeoutMs],
    ['readResumeReadyHistory timeoutMs (server.js)', resumeReadyHistoryTimeoutMs],
  ];
  const sum = terms.reduce((total, [, ms]) => total + ms, 0);

  assert.ok(CREATE_ACCEPTED_CEILING_MS >= sum,
    `CREATE_ACCEPTED_CEILING_MS (${CREATE_ACCEPTED_CEILING_MS} ms) must be >= the box's bounded create phases (${sum} ms) = `
    + terms.map(([label, ms]) => `${label}=${ms}`).join(' + ')
    + ' — raise the ceiling in lib/remote-machine-create.js when a box bound grows');

  // The two phases must also be ordered: phase A is the short admission wait,
  // phase B the long one. Phase A itself is pinned unchanged by the phase-A tests in
  // tests-integration/remote-machine-create.test.js.
  assert.ok(DEFAULT_TIMEOUT_MS < CREATE_ACCEPTED_CEILING_MS,
    `phase A (${DEFAULT_TIMEOUT_MS} ms) must be shorter than phase B (${CREATE_ACCEPTED_CEILING_MS} ms)`);
});
