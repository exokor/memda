'use strict';
// Pins resolveWorkerLaunchParams()'s Claude argv shape byte-for-byte (order and
// content, minus the prompt) for the default prompt-diet case and each opt-in shape, plus
// the Codex shape (unchanged) and the universal "--bare never appears" rule.

const test = require('node:test');
const assert = require('node:assert/strict');
const { resolveWorkerLaunchParams, REVIEW_CLAUDE_ALLOWED_TOOLS, buildWorkerPrompt } = require('../lib/create/resolve-launch-params');
// The standing rule the shared buildWorkerPrompt now inserts as the
// second line of BOTH profiles; the expectation renders it from the module, never a copy.
const { renderRealLifeRule } = require('@memda/shared/real-life-rule');
// Every
// Claude worker argv carries the fixed --disallowedTools deny list and exactly one --settings
// (JSON "{}" when no cleanupPeriodDays applies) right after --setting-sources; this adds
// --disable multi_agent/--disable multi_agent_v2 next to codex's --disable apps. The goldens
// below were updated for that shape — nothing they previously checked was dropped.

function fakeToken() {
  return 'ctmw_' + '5'.repeat(32);
}
const BASE_OPTS = {
  agent: 'claude', alias: 'anthropic-oauth', model: 'claude-sonnet-5', token: fakeToken(), proxyPort: 3459,
  briefPath: '/tmp/brief.md', cwd: '/tmp/proj', reportPath: '/tmp/report.md',
};
// a codex-cli worker with a catalog path carries `-c model_catalog_json="<abs>"`
// after approval_policy and before -m; null/absent leaves the argv byte-identical to today;
// a relative path is a TypeError (never a silent no-op).
const CODEX_CATALOG_OPTS = {
  agent: 'codex', alias: 'route-x', model: 'deepseek-v4p1-flash', token: fakeToken(), proxyPort: 3459,
  briefPath: '/tmp/brief.md', cwd: '/tmp/proj', reportPath: '/tmp/worker-reports/abc-123.md',
};
// `## Files owned` is data.
// normalizeOwnedPathList is
// the resume's `owned_paths` gate -- the brief parser's own per-path rule, never a second rule set.
const { ownedPaths: parseOwnedPaths, normalizeOwnedPathList, loadWorkerBrief, WorkerBriefError: BriefError } = require('../lib/session-create/worker-brief');
const SAMPLE_OWNED_BRIEF = [
  '## Files owned (exclusive)',
  '',
  '- `packages/shared/conversation-storage-v2-contract.js`',
  '- `tools/conversation-storage-v2-migration.js`',
  '- `packages/ctm/bin/conversation-storage-generation-evidence.js`',
  '- `packages/ctm/bin/conversation-storage-auto-migration-lib.js`',
  '- `packages/ctm/tests/conversation-storage-contract.test.js`',
  '- `packages/ctm/tests-integration/conversation-storage-service-entry.test.js`',
  '- `packages/ctm/tests/conversation-table-registry-gate.test.js` (its second test asserts exampleMarker; change it to assert exampleRollup and the new example code)',
  '',
  'Any other needed edit → STOP and report the file and required change.',
  '',
  '## Acceptance criteria',
  '',
].join('\n');
// An implementation Claude worker
// with owned paths gets Edit(//<abs>) allow rules, no acceptEdits, and --permission-prompts none.
const OWNED_OPTS = { ...BASE_OPTS, ownedPaths: ['src/a.js', 'src/b.js', 'tests/a.test.js'], claudeVersion: '2.1.296' };
const flagValue = (args, flag) => args[args.indexOf(flag) + 1];
// A Codex LEAD calls Memda's MCP
// tools as direct function calls, never from inside a code-mode `exec` script -- one `-c` pair,
// on the LEAD argv only. A worker is denied memda_worker_wait anyway, so it never carries it.
const codexLaunchHealth = require('../lib/codex-launch-health');
const DIRECT_ONLY_KEY = 'features.code_mode.direct_only_tool_namespaces=["mcp__memda"]';
// (revised): the LEAD default is now the WAIT-split namespace; the whole-namespace key above
// survives as the fallback (`CTM_CODEX_LEAD_WAIT_SPLIT=0`, or no usable `memda` entry).
const WAIT_DIRECT_ONLY_KEY = 'features.code_mode.direct_only_tool_namespaces=["mcp__memda_wait"]';
const DIRECT_ONLY_PREFIX = 'features.code_mode.direct_only_tool_namespaces=';
// The pair as an argv fragment, so "exactly once" means the -c AND its value, adjacent.
function directOnlyPairs(args) {
  const found = [];
  for (let i = 0; i < args.length - 1; i += 1) {
    if (args[i] === '-c' && args[i + 1] === DIRECT_ONLY_KEY) found.push(i);
  }
  return found;
}
// Every direct-only `-c` value on the argv, whichever namespace it names (mode-agnostic).
function directOnlyValues(args) {
  const found = [];
  for (let i = 0; i < args.length - 1; i += 1) {
    if (args[i] === '-c' && String(args[i + 1]).startsWith(DIRECT_ONLY_PREFIX)) found.push(args[i + 1]);
  }
  return found;
}
// A hermetic CODEX_HOME whose config.toml declares the `memda` server the split clones -- so these
// tests never read a real ~/.codex (the split engages only when such an entry exists).
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
function makeMemdaCodexHome() {
  // tmpdir-rooted, spelled canonically so tools/classify-test-tier.js keeps this file in the unit tier.
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-wla02-codex-home-'));
  fs.writeFileSync(path.join(home, 'config.toml'), '[mcp_servers."memda"]\ncommand = "node"\n');
  return home;
}
// The canonicalized owned-paths fixture keeps its explanation as plain text, with exactly one
// backticked file per item. Extra backticked spans are ambiguous even when extensionless.
test('ownedPaths: the sample brief parses to its 7 cwd-relative paths, sorted, trailing prose ignored', () => {
  const got = parseOwnedPaths(SAMPLE_OWNED_BRIEF, '/tmp/proj');
  assert.equal(got.length, 7);
  assert.deepEqual(got, [...got].sort());
  assert.ok(got.includes('packages/ctm/tests/conversation-table-registry-gate.test.js'));
  assert.ok(!got.some((p) => p.includes('exampleMarker')));
});
test('ownedPaths: an absolute path inside cwd becomes relative; a plain `## Files owned` heading parses', () => {
  assert.deepEqual(parseOwnedPaths('## Files owned\n\n- `/tmp/proj/a/b.js`\n* `c.js`\n', '/tmp/proj'), ['a/b.js', 'c.js']);
});
test('ownedPaths: a path outside cwd is refused with details.paths', () => {
  assert.throws(() => parseOwnedPaths('## Files owned\n\n- `/etc/passwd`\n- `ok.js`\n', '/tmp/proj'), (e) => e instanceof BriefError && e.code === 'brief_owned_path_outside_cwd' && e.details.paths.includes('/etc/passwd'));
  assert.throws(() => parseOwnedPaths('## Files owned\n\n- `../x.js`\n', '/tmp/proj'), (e) => e.code === 'brief_owned_path_outside_cwd');
});
test('ownedPaths: missing heading or an empty section -> brief_owned_files_missing', () => {
  assert.throws(() => parseOwnedPaths('## Report path\n\n- `a.js`\n', '/tmp/proj'), (e) => e.code === 'brief_owned_files_missing');
  assert.throws(() => parseOwnedPaths('## Files owned\n\nnothing here\n\n## Next\n- `a.js`\n', '/tmp/proj'), (e) => e.code === 'brief_owned_files_missing');
});
test('ownedPaths: items inside a fenced block and under other headings are skipped', () => {
  const text = '## Files owned\n\n```\n- `fenced.js`\n```\n- `real.js`\n\n## Other\n\n- `other.js`\n';
  assert.deepEqual(parseOwnedPaths(text, '/tmp/proj'), ['real.js']);
});
test('Claude owned-path worker: one Edit(//abs) rule per owned path, no bare Edit/Write, no acceptEdits, prompts none', () => {
  const launch = resolveWorkerLaunchParams(OWNED_OPTS);
  const tools = launch.allowedTools;
  assert.equal(flagValue(launch.args, '--allowedTools'), tools.join(' '));
  const edits = tools.filter((t) => t.startsWith('Edit('));
  assert.deepEqual(edits, ['Edit(//tmp/proj/src/a.js)', 'Edit(//tmp/proj/src/b.js)', 'Edit(//tmp/proj/tests/a.test.js)', 'Edit(//tmp/report.md)']);
  assert.ok(!tools.some((t) => t.includes('Edit(///')));
  assert.ok(!tools.includes('Edit') && !tools.includes('Write'));
  // The default Bash entry is bare `Bash`, never a `Bash(...)` prefix rule.
  assert.ok(tools.includes('Read') && tools.includes('Bash'));
  assert.ok(!tools.some((t) => t.startsWith('Bash(')), 'no Bash( prefix entry in the default list');
  const pm = launch.args.indexOf('--permission-mode');
  assert.deepEqual(launch.args.slice(pm, pm + 4), ['--permission-mode', 'default', '--permission-prompts', 'none']);
  assert.ok(!launch.args.includes('acceptEdits'));
  assert.deepEqual(launch.allowedTools, tools, 'the enforced list is what the caller persists');
  // The --agents role lists bare tool names while --allowedTools keeps the parenthesised rules.
  const roles = JSON.parse(flagValue(launch.args, '--agents'));
  const roleTools = JSON.stringify(roles);
  assert.ok(!roleTools.includes('Edit(//'), 'role tool list carries bare names');
  assert.ok(flagValue(launch.args, '--allowedTools').includes('Edit(//tmp/proj/src/a.js)'));
});
test('Claude owned-path worker: caller-supplied bare Edit/Write/MultiEdit/NotebookEdit and stray Edit( rules are replaced', () => {
  const launch = resolveWorkerLaunchParams({ ...OWNED_OPTS, ownedPaths: ['a.js'], allowedTools: ['Read', 'Edit', 'Write', 'MultiEdit', 'NotebookEdit', 'Edit(//etc/x)', 'Bash(ls:*)'] });
  assert.deepEqual(launch.allowedTools, ['Read', 'Bash(ls:*)', 'Edit(//tmp/proj/a.js)', 'Edit(//tmp/report.md)']);
});
test('Claude owned-path worker: legacy, no-owned-paths and Codex argv are unchanged', () => {
  const legacy = resolveWorkerLaunchParams({ ...OWNED_OPTS, workerProfile: 'legacy' });
  assert.equal(flagValue(legacy.args, '--permission-mode'), 'acceptEdits');
  assert.ok(!legacy.args.includes('--permission-prompts'));
  const none = resolveWorkerLaunchParams({ ...OWNED_OPTS, ownedPaths: [] });
  const base = resolveWorkerLaunchParams(BASE_OPTS);
  assert.deepEqual(none.args, base.args);
  const codex = resolveWorkerLaunchParams({ ...OWNED_OPTS, agent: 'codex', alias: 'codex-route', model: 'gpt-x' });
  assert.ok(!codex.args.includes('--permission-prompts'));
  assert.ok(!codex.args.some((a) => String(a).startsWith('Edit(')));
});
test('Claude owned-path worker: a CLI older than 2.1.259 throws worker_cli_too_old (503); 2.1.259 and 2.1.296 pass', () => {
  assert.throws(() => resolveWorkerLaunchParams({ ...OWNED_OPTS, claudeVersion: '2.1.200' }),
    (e) => e.code === 'worker_cli_too_old' && e.status === 503 && /2\.1\.200/.test(e.message) && /2\.1\.259/.test(e.message));
  assert.doesNotThrow(() => resolveWorkerLaunchParams({ ...OWNED_OPTS, claudeVersion: null }), 'an unreadable version is not too old');
  for (const v of ['2.1.259', '2.1.296', '2.2.0', '3.0.0']) {
    assert.doesNotThrow(() => resolveWorkerLaunchParams({ ...OWNED_OPTS, claudeVersion: v }), v);
  }
  // Without owned paths the version is never consulted.
  assert.doesNotThrow(() => resolveWorkerLaunchParams({ ...BASE_OPTS, claudeVersion: '2.1.1' }));
});
test('Claude owned-path worker: a resume-shaped call with the stored enforced allowedTools yields the same rules once (idempotent) and prompts none', () => {
  const first = resolveWorkerLaunchParams(OWNED_OPTS);
  const resumed = resolveWorkerLaunchParams({ ...OWNED_OPTS, resumeSessionId: 'prov-1', allowedTools: first.allowedTools });
  assert.deepEqual(resumed.allowedTools, first.allowedTools);
  assert.equal(resumed.args[resumed.args.indexOf('--resume') + 1], 'prov-1');
  assert.equal(flagValue(resumed.args, '--permission-prompts'), 'none');
  assert.ok(!resumed.args.includes('acceptEdits'));
  assert.equal(flagValue(resumed.args, '--permission-mode'), 'default');
  assert.equal(resumed.allowedTools.filter((t) => t.startsWith('Edit(')).length, 4);
  // A stored list in the OLD `///` form yields the same new-form list, no duplicates.
  const oldForm = first.allowedTools.map((t) => (t.startsWith('Edit(//') ? t.replace('Edit(//', 'Edit(///') : t));
  const migrated = resolveWorkerLaunchParams({ ...OWNED_OPTS, allowedTools: oldForm });
  assert.deepEqual(migrated.allowedTools, first.allowedTools);
  assert.equal(new Set(migrated.allowedTools).size, migrated.allowedTools.length);
  // A stored list carrying a stray Edit( rule outside the owned set has it stripped.
  const stray = resolveWorkerLaunchParams({ ...OWNED_OPTS, allowedTools: [...first.allowedTools, 'Edit(//etc/passwd)'] });
  assert.deepEqual(stray.allowedTools, first.allowedTools);
});
// ── The read-only `review` worker profile physically cannot change workspace files ──

// A Codex review worker runs `-s read-only` with NO `--add-dir`. The expectation is
// built FROM the implementation result, so the assertion proves "only these two things differ".
test('Codex review argv is -s read-only and drops --add-dir; every other element equals the implementation argv', () => {
  const base = {
    agent: 'codex', alias: 'route-x', model: 'gpt-5', token: fakeToken(), proxyPort: 3459,
    briefPath: '/tmp/brief.md', cwd: '/tmp/proj', reportPath: '/tmp/worker-reports/worker-1.md',
    // A fixed prompt keeps the trailing positional element identical for both profiles, so the
    // full (prompt-included) arg array is comparable.
    prompt: 'fixed prompt: only the sandbox flags may differ',
  };
  const impl = resolveWorkerLaunchParams({ ...base, workerProfile: 'implementation' });
  const review = resolveWorkerLaunchParams({ ...base, workerProfile: 'review' });
  const expected = [];
  for (let i = 0; i < impl.args.length; i += 1) {
    if (impl.args[i] === '-s' && impl.args[i + 1] === 'workspace-write') { expected.push('-s', 'read-only'); i += 1; continue; }
    if (impl.args[i] === '--add-dir' && impl.args[i + 1] === '/tmp/worker-reports') { i += 1; continue; }
    expected.push(impl.args[i]);
  }
  assert.deepEqual(review.args, expected, 'review = implementation minus --add-dir, with -s read-only');
  assert.equal(review.args[review.args.indexOf('-s') + 1], 'read-only');
  assert.ok(!review.args.includes('--add-dir'), 'a review worker is never granted a writable directory');
  assert.equal(review.args.filter((a) => a === '-s').length, 1);
  assert.equal(review.args.filter((a) => a === '--output-last-message').length, 1);
  assert.equal(review.args[review.args.indexOf('--output-last-message') + 1], '/tmp/worker-reports/worker-1.last.md');
  assert.equal(review.cmd, 'codex');
});
// A Claude review worker emits `--permission-mode default --permission-prompts none`,
// a fixed read-only --allowedTools list plus the one exact report rule, and IGNORES a caller
// allowedTools list (so a caller cannot widen a reviewer).
test('Claude review argv is prompts none with a fixed read-only allowedTools list plus the one report rule; a caller list is ignored', () => {
  const reportPath = '/tmp/worker-reports/worker-1.md';
  const launch = resolveWorkerLaunchParams({
    ...BASE_OPTS,
    workerProfile: 'review',
    claudeVersion: '9.9.9',
    reportPath,
    allowedTools: ['Bash', 'Edit'], // a caller must NOT be able to widen a reviewer
  });
  const pm = launch.args.indexOf('--permission-mode');
  assert.deepEqual(launch.args.slice(pm, pm + 4), ['--permission-mode', 'default', '--permission-prompts', 'none']);
  assert.ok(!launch.args.includes('acceptEdits'));
  assert.deepEqual(launch.allowedTools, [...REVIEW_CLAUDE_ALLOWED_TOOLS, 'Edit(//tmp/worker-reports/worker-1.md)']);
  assert.equal(flagValue(launch.args, '--allowedTools'), launch.allowedTools.join(' '));
  assert.ok(!launch.allowedTools.includes('Bash'), 'the caller bare Bash is dropped');
  assert.ok(!launch.allowedTools.includes('Edit'), 'the caller bare Edit is dropped');
  // No Bash rule of ANY prefix survives -- the read-only git subcommands accept --output=<file>,
  // so a review worker gets no Bash at all (the lead inlines any needed diff/log into the brief).
  assert.equal(launch.allowedTools.some((t) => t.startsWith('Bash')), false, 'no Bash(...) entry for a reviewer');
  // The --agents role args are present and carry the read-only prompt/description.
  const roles = JSON.parse(flagValue(launch.args, '--agents'));
  const role = roles['ctm-implementation-worker'];
  assert.ok(role, 'the named review role is present');
  assert.equal(role.description, 'Read-only review worker for the assigned task.');
  assert.match(role.prompt, /Read and analyze only\./);
  assert.equal(flagValue(launch.args, '--agent'), 'ctm-implementation-worker');
  // The positional prompt states the read-only contract.
  assert.ok(launch.args.at(-1).startsWith('You are a read-only review worker.'), launch.args.at(-1));
});
// --permission-prompts none needs a recent CLI, so a review launch on an old one is
// refused exactly like an owned-path implementation worker (same worker_cli_too_old code).
test('a Claude review launch on a CLI older than 2.1.259 throws worker_cli_too_old (503); newer/unreadable pass', () => {
  assert.throws(() => resolveWorkerLaunchParams({ ...BASE_OPTS, workerProfile: 'review', claudeVersion: '2.0.0' }),
    (e) => e.code === 'worker_cli_too_old' && e.status === 503 && /2\.0\.0/.test(e.message) && /2\.1\.259/.test(e.message));
  assert.doesNotThrow(() => resolveWorkerLaunchParams({ ...BASE_OPTS, workerProfile: 'review', claudeVersion: '2.1.259' }));
  assert.doesNotThrow(() => resolveWorkerLaunchParams({ ...BASE_OPTS, workerProfile: 'review', claudeVersion: null }));
});
// ── The work manifest: one explicit manifest, canonical Edit rules, and the
// prompt/report discipline ──

// A new file declared in PROSE inside the manifest section (the old incident shape) is
// NOT a declaration -- only `- \`path\`` bullets count -- so the prose line is ignored and the bullet
// list is what the section owns. A section whose ONLY content is prose still gets
// brief_owned_files_missing (armed below), so nothing is silently owned by accident.
test('a prose line inside Files owned declares nothing; only the `- `path`` bullets are owned', () => {
  const brief = [
    '## Files owned',
    '',
    '- `packages/ctm/lib/session-create/worker-brief.js`',
    '',
    'New file you create: `packages/ctm/public/js/memda/location.js`',
    '',
    '## Acceptance criteria',
    '',
  ].join('\n');
  assert.deepEqual(parseOwnedPaths(brief, '/tmp/proj'), ['packages/ctm/lib/session-create/worker-brief.js']);
  // A section with no bullet at all declares nothing -> missing, not a silently-empty manifest.
  assert.throws(
    () => parseOwnedPaths('## Files owned\n\nNew file you create: `lib/location.js`\n', '/tmp/proj'),
    (e) => e.code === 'brief_owned_files_missing',
  );
});
// Every non-item path declaration is refused for a named reason -- a malformed bullet, an
// ambiguous multi-path bullet, a glob/brace/NUL that would widen an exact `Edit(//<abs>)` rule.
test('malformed bullets, multi-path bullets and glob/brace/NUL paths are refused with a reason each', () => {
  const cases = [
    ['- NEW `src/location.js`\n', 'malformed', ['src/location.js']],
    ['- src/location.js\n', 'malformed', ['src/location.js']],
    ['- `src/a.js`, `src/b.js`\n', 'ambiguous', ['src/b.js']],
    ['- `src/a.js` (see also `docs/notes.md`)\n', 'ambiguous', ['docs/notes.md']],
    ['- `src/*.js`\n', 'unsafe', ['src/*.js']],
    ['- `src/a?.js`\n', 'unsafe', ['src/a?.js']],
    ['- `src/a[b].js`\n', 'unsafe', ['src/a[b].js']],
    ['- `src/{a,b}.js`\n', 'unsafe', ['src/{a,b}.js']],
    ['- `/etc/*`\n', 'unsafe', ['/etc/*']],
    ['- `src/a\0b.js`\n', 'unsafe', ['src/a\0b.js']],
  ];
  for (const [line, reason, paths] of cases) {
    assert.throws(() => parseOwnedPaths(`## Files owned\n\n- \`keep.js\`\n${line}`, '/tmp/proj'), (e) => {
      assert.equal(e.code, 'brief_owned_files_invalid', JSON.stringify(line));
      assert.deepEqual(e.details.reasons, [reason], JSON.stringify(line));
      assert.deepEqual(e.details.paths, paths, JSON.stringify(line));
      assert.deepEqual(e.details.lines, [4], JSON.stringify(line));
      return true;
    }, JSON.stringify(line));
  }
});
// Compatibility that must survive the stricter grammar -- blank lines, genuinely path-free
// (and backtick-free) prose, fenced examples, a `###` subsection
// inside the section, dedupe/sort, and the two pre-existing refusals (outside cwd, missing section).
test('blanks, path-free prose, fences and `###` subsections stay compatible; dedupe/sort and cwd refusals hold', () => {
  const text = [
    '## Files owned (exclusive)',
    '',
    '- `src/a.js`',
    '- `src/a.js`',
    '* `src/b.js` (its second test asserts prohibitedRows)',
    'See the notes above for context.',
    '',
    'Explanatory prose with no file path in it at all.',
    '',
    '```',
    'New file you create: `src/fenced.js`',
    '- NEW `src/also-fenced.js`',
    '```',
    '',
    '### Detail',
    '',
    '- `src/c.js`',
    '',
    '# Objective',
    '',
    'New file you create: `src/after-the-section.js`',
    '',
  ].join('\n');
  assert.deepEqual(parseOwnedPaths(text, '/tmp/proj'), ['src/a.js', 'src/b.js', 'src/c.js']);
  // Prose INSIDE the section declares nothing and is never refused -- it neither owns a
  // path nor trips the door (an advisory naming src/not-owned.js is ignored, as is a heading).
  assert.deepEqual(
    parseOwnedPaths('## Files owned\n\n- `src/a.js`\n\nAdvisory: do not change src/not-owned.js even though it is adjacent.\n', '/tmp/proj'),
    ['src/a.js'],
  );
  // The same explanation moved OUTSIDE the section grants nothing and refuses nothing.
  assert.deepEqual(
    parseOwnedPaths('## Files owned\n\n- `src/a.js`\n\n## Notes\n\nAdvisory: do not change src/not-owned.js even though it is adjacent.\n', '/tmp/proj'),
    ['src/a.js'],
  );
  // A `##` heading ends the section too (same level); the pre-existing refusals are unchanged.
  assert.deepEqual(parseOwnedPaths('## Files owned\n\n- `a.js`\n\n## Objective\n\n- `b.js`\n', '/tmp/proj'), ['a.js']);
  // An Objective / read-reference section is never consulted: a path named there is a file to
  // inspect, not a permission -- neither refused nor granted.
  assert.deepEqual(
    parseOwnedPaths('## Objective\n\nCreate `src/new/location.js` and read `docs/plan.md`.\n\n## Files owned\n\n- `src/a.js`\n', '/tmp/proj'),
    ['src/a.js'],
  );
  assert.throws(() => parseOwnedPaths('## Files owned\n\n- `/etc/passwd`\n', '/tmp/proj'), (e) => e.code === 'brief_owned_path_outside_cwd' && e.details.paths.includes('/etc/passwd'));
  assert.throws(() => parseOwnedPaths('## Files owned\n\nOnly prose, no paths at all.\n', '/tmp/proj'), (e) => e.code === 'brief_owned_files_missing');
});
// (lead review of the first pass): the BULLET shapes the door
// still refuses -- a malformed bullet, a multi-path bullet, an unbalanced backtick, a glob/brace/
// control character. Each case appends after a valid first owned path, so the refused bullet is the
// ONLY thing the parse reports. Prose forms were admitted before this pass and are now ignored
// (covered by the prose cases above), so they are no longer in this list.
test('malformed, ambiguous, unbalanced and unsafe BULLETS are refused with a reason each', () => {
  const cases = [
    ['- `Makefile', 'unbalanced', ['Makefile']],
    ['- NEW `Makefile`', 'malformed', ['Makefile']],
    ['- Makefile', 'malformed', ['Makefile']],
    ['- `src/a.js` and `Dockerfile`', 'ambiguous', ['Dockerfile']],
    ['- lib/location.js', 'malformed', ['lib/location.js']],
    ['- `lib/@(foo|bar).js`', 'unsafe', ['lib/@(foo|bar).js']],
    ['- `lib/!(foo).js`', 'unsafe', ['lib/!(foo).js']],
    ['- `lib/a\tb.js`', 'unsafe', ['lib/a\tb.js']],
    ['- `src/a.js` (see also `lib/b.js`)', 'ambiguous', ['lib/b.js']],
    ['- `src/a.js` (see lib/b.js)', 'ambiguous', ['lib/b.js']],
  ];
  for (const [line, reason, paths] of cases) {
    assert.throws(() => parseOwnedPaths(`## Files owned\n\n- \`keep.js\`\n${line}`, '/tmp/proj'), (e) => {
      assert.equal(e.code, 'brief_owned_files_invalid', JSON.stringify(line));
      assert.deepEqual(e.details.reasons, [reason], JSON.stringify(line));
      assert.deepEqual(e.details.paths, paths, JSON.stringify(line));
      assert.deepEqual(e.details.lines, [4], JSON.stringify(line));
      // The refusal names the brief line and gives the exact rewrite.
      assert.match(e.message, /line 4:/, JSON.stringify(line));
      assert.match(e.message, /Fix:/, JSON.stringify(line));
      return true;
    }, JSON.stringify(line));
  }
  // The same prose forms that used to be refused now declare nothing and are ignored.
  for (const prose of [
    'New file you create: lib/location.js',
    'New file you create: `Dockerfile`',
    'New file you create: `lib/component.vue`',
    'See `docs/plan.md` for the rationale.',
  ]) {
    assert.deepEqual(parseOwnedPaths(`## Files owned\n\n- \`keep.js\`\n${prose}\n`, '/tmp/proj'), ['keep.js'], prose);
  }
  // A declaration split across two lines: the BULLET half (an unbalanced backtick on a `- ` line) is
  // still refused; the continuation half is a non-bullet line, which declares nothing and is
  // ignored (only `- \`path\`` bullets are read).
  assert.throws(() => parseOwnedPaths('## Files owned\n\n- `keep.js`\n- `new\nfile`\n', '/tmp/proj'), (e) => {
    assert.equal(e.code, 'brief_owned_files_invalid');
    assert.deepEqual(e.details.reasons, ['unbalanced']);
    assert.deepEqual(e.details.paths, ['new']);
    assert.deepEqual(e.details.lines, [4]);
    return true;
  });
  // The grammar judges FORM, never a source-extension list: a well-formed item declares whatever it
  // backticks, so an extensionless or unusual file is owned (and gets its own Edit rule), not dropped.
  assert.deepEqual(
    parseOwnedPaths('## Files owned\n\n- `Dockerfile`\n- `lib/component.vue`\n- `Makefile`\n', '/tmp/proj'),
    ['Dockerfile', 'Makefile', 'lib/component.vue'],
  );
});
// The canonical rule set is Edit-only and exact -- a listed file that does not exist yet is
// covered by its own `Edit(//<abs>)` rule (vendor semantics: Edit covers Write), an unlisted path is
// not covered by any prefix, and no `Write(...)` rule is ever emitted.
test('a declared new-file path gets exactly its own Edit(//abs) grant; an unlisted path gets none; no Write(...) rule exists', () => {
  // Pure argv contract: rule construction must not depend on the file existing. Real Write
  // permission is verified separately through the installed CLI, not by this temp-file fixture.
  const nodePath = require('node:path');
  const dir = '/tmp/ctm-worker-new-file';
  const owned = 'packages/ctm/public/js/memda/location.js';
  const absOwned = nodePath.join(dir, owned);
  const absReport = nodePath.join(dir, 'report.md');
  const rule = (p) => `Edit(//${p.replace(/^\/+/, '')})`;
  const launch = resolveWorkerLaunchParams({
    ...OWNED_OPTS,
    cwd: dir,
    reportPath: absReport,
    ownedPaths: [owned],
    allowedTools: ['Read', 'Write', `Write(//${absOwned.replace(/^\/+/, '')})`],
  });
  assert.deepEqual(launch.allowedTools, ['Read', rule(absOwned), rule(absReport)]);
  // The grant is one exact file: no unlisted sibling, no directory prefix, and the report path is
  // covered by the same canonical Edit shape (never a separate Write rule).
  assert.equal(launch.allowedTools.some((t) => t.includes('views/chat.js')), false);
  assert.equal(launch.allowedTools.some((t) => t.endsWith('public/js/memda/)')), false);
  assert.ok(launch.allowedTools.includes(rule(absReport)));
  assert.equal(JSON.stringify(launch.args).includes('Write('), false, 'no Write(...) rule is ever generated');
  assert.ok(!launch.allowedTools.includes('Edit') && !launch.allowedTools.includes('Write'));
  // Resume reuses recipe.ownedPaths idempotently: the stored enforced list regenerates unchanged.
  const resumed = resolveWorkerLaunchParams({ ...OWNED_OPTS, cwd: dir, reportPath: absReport, ownedPaths: [owned], allowedTools: launch.allowedTools, resumeSessionId: 'prov-9' });
  assert.deepEqual(resumed.allowedTools, launch.allowedTools);
  assert.equal(resumed.allowedTools.filter((t) => t.startsWith('Edit(')).length, 2);
});
// The implementation prompt carries the report/denial discipline; the read-only wording and
// the parent constraints are retained.
test('the implementation prompt reports after named checks, at milestones, on an unlisted file/denial, and falls back to the final message', () => {
  const { buildWorkerPrompt } = require('../lib/create/resolve-launch-params');
  const prompt = buildWorkerPrompt({ briefPath: '/tmp/brief.md', cwd: '/tmp/proj', reportPath: '/tmp/report.md' });
  assert.match(prompt, /Report after the acceptance checks the brief names, before any optional exploration, and update a concise progress report after each implementation or verification milestone\./);
  assert.match(prompt, /If you need a file your brief does not list, or an operation is denied, report the path and the required change and stop that action; never change tools, permissions or settings to bypass the denial\./);
  assert.match(prompt, /If the report path cannot be written, return the complete report as your final message\./);
  assert.match(prompt, /Do not commit, merge, push, deploy, restart services, or run repository-wide gates\./);
  assert.match(prompt, /Do not spawn sub-agents or reviewers; review is the lead's job\./);
  assert.match(prompt, /Edit only the files your brief assigns you/);
  const review = buildWorkerPrompt({ briefPath: '/tmp/brief.md', cwd: '/tmp/proj', reportPath: '/tmp/report.md', profile: 'review' });
  assert.ok(review.startsWith('You are a read-only review worker.'));
  assert.match(review, /You cannot and must not change any file in the workspace\./);
  assert.match(review, /otherwise return the complete report as your final message\./);
  assert.equal(/never change tools/.test(review), false, 'the bypass sentence is not part of the read-only wording');
});
// The same discipline in the `--agents` role definition; the review role stays
// report-only and keeps its identity, report path and inherited tool set.
test('the implementation role definition carries the same discipline and keeps its identity, report path and review wording', () => {
  const { buildWorkerRoleArgs } = require('../lib/create/worker-role-profile');
  const reportPath = '/tmp/worker-reports/w.md';
  const impl = JSON.parse(buildWorkerRoleArgs({ allowedTools: ['Read'], reportPath })[1])['ctm-implementation-worker'];
  assert.match(impl.prompt, /Report after the acceptance checks the brief names/);
  assert.match(impl.prompt, /never change tools, permissions or settings to bypass the denial\./);
  assert.match(impl.prompt, /If that path cannot be written, return the complete report as your final message\./);
  assert.match(impl.prompt, /Inspect and verify the implementation before reporting\./);
  assert.match(impl.prompt, /Do not commit, push, or deploy\./);
  assert.match(impl.prompt, /Do not spawn agents or reviewers, or claim final review sign-off\./);
  // The
  // role prompt is a per-PROFILE constant -- it names the report path's ROLE ("the report path your
  // task message names"), never the per-worker absolute path, which used to break the shared cache
  // prefix for every worker. The path still reaches the worker through the first user message.
  assert.match(impl.prompt, /When finished, write the final result report to the report path your task message names\./);
  assert.equal(impl.prompt.includes(reportPath), false, 'the role prompt carries no per-worker path');
  assert.equal(/(?:^|\s)\//.test(impl.prompt), false, 'the role prompt carries no absolute path');
  const { buildWorkerPrompt } = require('../lib/create/resolve-launch-params');
  assert.ok(buildWorkerPrompt({ briefPath: '/tmp/brief.md', cwd: '/tmp/proj', reportPath }).includes(reportPath), 'the first user message still names the report path');
  assert.equal(impl.description, 'Scoped implementation worker for the assigned task.');
  const review = JSON.parse(buildWorkerRoleArgs({ allowedTools: ['Read'], reportPath, profile: 'review' })[1])['ctm-implementation-worker'];
  assert.match(review.prompt, /Read and analyze only\. Do not modify, create, or delete any workspace file\./);
  assert.equal(review.prompt.includes('never change tools'), false);
  assert.ok(!Object.hasOwn(review, 'tools'), 'the review role still inherits the native tool set');
});
// The proxied sentence multiplies the host-awake base by the CURRENT lease, names the
// separate 24 h absolute expiry the generation was MINTED with (never multiplied, never
// extended by a renewal), keeps the task request cap and the bounded final response; the proxyless
// sentence is untouched.
test('the proxied budget sentence names awake base x lease, the separate generation-mint absolute expiry and the bounded final response', () => {
  const { budgetSentence } = require('../lib/session-create/worker-brief');
  const values = { maxProviderRequests: 128, deadlineMs: 30 * 60 * 1000 };
  const sentence = budgetSentence({ proxied: true, values, task: { lease: 2, ceiling: 4, used: 300 } });
  assert.match(sentence, /128 provider requests per lease/);
  assert.match(sentence, /this task may use up to 512 \(300 used so far, 0 left at lease 2 of 4\)/);
  assert.match(sentence, /Work time is host-awake time: 30 minutes per lease, so this lease allows 60 minutes of awake work/);
  assert.match(sentence, /independently, this generation expires 24 hours after it was minted, and a renewal never extends that absolute expiry/);
  // The absolute expiry is per GENERATION, minted once -- never a task-wide clock and never a
  // function of the lease (so it is neither multiplied nor re-started by a renewal).
  assert.equal(/after it started|task expires/.test(sentence), false, 'the expiry is not a task-start clock');
  assert.match(sentence, /A lease renews in place while you make verifiable progress \(file writes\), and a resume by your lead never costs one\./);
  assert.match(sentence, /Near the allowance CTM may ask for one final bounded response; make no new tool calls or edits after it\./);
  assert.equal(/48 hours|60 hours/.test(sentence), false, 'the absolute expiry is never multiplied by the lease');
  assert.equal(budgetSentence({ proxied: false, values: { maxTurns: 60 } }), 'Budget: 60 turns. Write your report by turn 48; your lead can resume you.');
});
test('the exported constants are the frozen direct-only pairs Codex parses', () => {
  assert.ok(Array.isArray(codexLaunchHealth.CODEX_LEAD_DIRECT_TOOL_ARGS));
  assert.deepEqual([...codexLaunchHealth.CODEX_LEAD_DIRECT_TOOL_ARGS], ['-c', DIRECT_ONLY_KEY]);
  assert.equal(Object.isFrozen(codexLaunchHealth.CODEX_LEAD_DIRECT_TOOL_ARGS), true);
  // It is the same object every launch reads -- a caller cannot rewrite the shape mid-process.
  assert.equal(codexLaunchHealth._internals.CODEX_LEAD_DIRECT_TOOL_ARGS, codexLaunchHealth.CODEX_LEAD_DIRECT_TOOL_ARGS);
  // (revised): the NEW default pair + its constants (the waits stay direct under their own
  // namespace; the whole-namespace value above is now only the fallback).
  assert.deepEqual([...codexLaunchHealth.CODEX_LEAD_WAIT_DIRECT_ARGS], ['-c', WAIT_DIRECT_ONLY_KEY]);
  assert.equal(Object.isFrozen(codexLaunchHealth.CODEX_LEAD_WAIT_DIRECT_ARGS), true);
  assert.deepEqual([...codexLaunchHealth.CODEX_LEAD_WAIT_TOOLS], ['memda_worker_wait', 'memda_landing_wait', 'memda_session_ask_wait']);
  assert.equal(codexLaunchHealth.CODEX_LEAD_WAIT_SERVER, 'memda-wait');
  assert.equal(codexLaunchHealth.CODEX_LEAD_WAIT_NAMESPACE, 'mcp__memda_wait');
  assert.equal(codexLaunchHealth.CODEX_LEAD_WAIT_SPLIT_FLAG, 'CTM_CODEX_LEAD_WAIT_SPLIT');
});
test('a native Codex lead argv carries the wait-split direct-only pair exactly once, transport on or off', () => {
  const nativeLeadArgs = ['--yolo', 'resume', 'T1'];
  const codexHome = makeMemdaCodexHome();
  try {
    for (const transport of ['0', '1']) {
      const report = codexLaunchHealth.prepareCodexLaunch({
        cmd: 'codex', args: nativeLeadArgs, skipSkillRepair: true, codexHome, env: { CTM_CODEX_HTTP_TRANSPORT: transport },
      });
      assert.equal(report.leadDirectReport.added, true, `transport=${transport}: the lead step adds the pair`);
      assert.equal(report.leadDirectReport.mode, 'wait-split', `transport=${transport}: the new default is the wait split`);
      assert.deepEqual(directOnlyValues(report.args), [WAIT_DIRECT_ONLY_KEY], `transport=${transport}: exactly one -c pair`);
      // The caller's own argv is untouched and still last: only config blocks were prepended.
      assert.deepEqual(report.args.slice(-nativeLeadArgs.length), nativeLeadArgs);
    }
    // The flag off restores today's exact whole-namespace argv (only the direct-only value moves back).
    const off = codexLaunchHealth.prepareCodexLaunch({
      cmd: 'codex', args: nativeLeadArgs, skipSkillRepair: true, codexHome,
      env: { CTM_CODEX_HTTP_TRANSPORT: '0', CTM_CODEX_LEAD_WAIT_SPLIT: '0' },
    });
    assert.equal(off.leadDirectReport.mode, 'whole-namespace');
    assert.deepEqual(directOnlyValues(off.args), [DIRECT_ONLY_KEY]);
    assert.equal(off.args.some((arg) => String(arg).includes('memda-wait')), false);

    // Idempotent: a second pass over an argv that already carries the pair adds nothing.
    const servers = codexLaunchHealth.parseCodexMcpServers(fs.readFileSync(path.join(codexHome, 'config.toml'), 'utf8'));
    const once = codexLaunchHealth.applyCodexLeadDirectToolArgs(nativeLeadArgs, { mcpServers: servers });
    const twice = codexLaunchHealth.applyCodexLeadDirectToolArgs(once.args, { mcpServers: servers });
    assert.equal(twice.skipped, 'already_configured');
    assert.deepEqual(twice.args, once.args);
  } finally {
    fs.rmSync(codexHome, { recursive: true, force: true });
  }
});
test('a routed Codex lead argv carries the direct-only pair exactly once', async () => {
  const { prepareLeadRoute } = require('../lib/session-create/lead-route-launch');

  // Injected fakes only: no real proxy, no network, no DB (the token store is a stub, so the
  // route never reaches a real writer).
  const supervisor = {
    DEFAULT_PORT: 3459,
    isRunning: () => true,
    registerLeadToken: async () => ({ ok: true, token: 'ctml_' + '7'.repeat(32) }),
    revokeLeadToken: async () => ({ ok: true }),
  };
  const factsRevision = 'a'.repeat(64);
  const readiness = {
    resolveRoute: async ({ route, model, agent }) => ({
      alias: route, model, agent, baseUrl: 'http://upstream.invalid', upstreamApis: ['openai-responses'],
      deployment: {
        version: 1, providerId: route, routeId: route, wireModelId: model, identityId: model,
        factsRevision, protocol: 'openai-responses', contextTokens: 1000000, inputTokens: null,
        maxOutputTokens: 65536, limitsSource: 'vendor', sourceKey: 'test-vendor',
        observedAt: '2026-10-13T00:00:00.000Z', inputModalities: ['text'], toolCalling: null,
        reasoningLevels: ['low'],
      },
    }),
    waitForProxyHealth: async () => true,
    pushRoutesIfNeeded: async () => {},
    probeUpstream: async () => {},
    profileLoader: async () => ({
      fingerprint: 'f'.repeat(64), factsRevision, catalogPath: '/tmp/ctm-test-model-profile.json',
      artifactBytes: 32, effectiveContext: 950000, autoCompactThreshold: 900000, historyKinds: ['text'],
      nativeCompact: 'unsupported', evidenceReceipt: 'test-profile', contextEnv: {},
    }),
  };
  const store = { setSessionLeadToken: async () => true, stageSessionLeadToken: async () => true };

  const lr = await prepareLeadRoute(
    { sessionId: 'routed-codex-lead', agent: 'codex', routeId: 'r1', model: 'gpt-5', plannedGeneration: 1 },
    { supervisor, readiness, store },
  );
  assert.equal(lr.ok, true, JSON.stringify(lr));

  // The real order: the launch plan runs prepareCodexLaunch first (the routed lead has no provider
  // override yet, so the lead step adds the pair), then provider-process.js applies argsTransform.
  const codexHome = makeMemdaCodexHome();
  try {
    const planned = codexLaunchHealth.prepareCodexLaunch({ cmd: 'codex', args: ['--yolo', 'resume', 'T1'], skipSkillRepair: true, codexHome, env: {} });
    assert.equal(planned.leadDirectReport.added, true);
    const args = lr.argsTransform(planned.args);
    assert.deepEqual(directOnlyValues(args), [WAIT_DIRECT_ONLY_KEY], 'exactly one -c pair on the routed LEAD argv');
    assert.equal(codexLaunchHealth._internals.argsContainCodexModelProviderOverride(args), true, 'the routed override rides on the same argv');
    // Insert-only, like every other routed-lead arg: the caller's resume subcommand and its thread
    // id are still the last two elements.
    assert.deepEqual(args.slice(-2), ['resume', 'T1']);
  } finally {
    fs.rmSync(codexHome, { recursive: true, force: true });
  }
});
test('no Codex worker argv ever carries the direct-only pair', () => {
  const workerArgs = codexLaunchHealth.codexWorkerProviderArgs({ proxyPort: 3459, alias: 'route-x', model: 'gpt-5' });
  assert.equal(directOnlyPairs(workerArgs).length, 0);

  for (const modelCatalogPath of [null, '/tmp/worker-reports/abc-123.codex-models.json']) {
    const launch = resolveWorkerLaunchParams({ ...CODEX_CATALOG_OPTS, modelCatalogPath });
    assert.equal(directOnlyPairs(launch.args).length, 0, `worker argv (catalog ${modelCatalogPath})`);
    // The launch plan's lead step sees the worker's own model_provider override and adds nothing.
    const planned = codexLaunchHealth.prepareCodexLaunch({ cmd: 'codex', args: launch.args, skipSkillRepair: true, env: {} });
    assert.equal(planned.leadDirectReport.skipped, 'worker_provider_override');
    assert.equal(directOnlyPairs(planned.args).length, 0);
  }
});
// Codex's built-in codex_tui
// namespace carries cross-session thread tools (send_message_to_thread, read_thread, ...) that let
// one CTM session resume ANOTHER session's thread inside its own process. Every Codex argv CTM
// builds loses the whole namespace; the pair is INSERTED before any subcommand/positional -- right
// after the lead's direct-only pair when that leads, else at index 0 -- so `resume <id>`/the exec
// prompt stay last and the direct-only block is still the first `-c`. Probed on codex-cli 0.167.0:
// namespace-granular, per-tool spellings do not work.
const EXCLUDED_KEY = 'features.code_mode.excluded_tool_namespaces';
const EXCLUDED_PAIR = `${EXCLUDED_KEY}=["mcp__codex_tui"]`;
const tuiThreadTools = require('../lib/codex-tui-thread-tools');
const excludedValues = (args) => args.filter((arg) => String(arg).startsWith(`${EXCLUDED_KEY}=`));

test('the codex_tui exclusion inserts one -c pair ahead of the subcommand, is idempotent, and never mutates its input', () => {
  const input = ['resume', 'X'];
  const once = tuiThreadTools.applyCodexTuiThreadToolExclusion(input, { env: {} });
  assert.deepEqual(once, { args: ['-c', EXCLUDED_PAIR, 'resume', 'X'], added: true });
  assert.deepEqual(input, ['resume', 'X'], "the caller's argv array is never mutated");
  assert.equal(tuiThreadTools.CODEX_TUI_NAMESPACE, 'mcp__codex_tui');
  assert.equal(tuiThreadTools.EXCLUDED_KEY, EXCLUDED_KEY);

  const twice = tuiThreadTools.applyCodexTuiThreadToolExclusion(once.args, { env: {} });
  assert.equal(twice.skipped, 'already_configured');
  assert.equal(twice.added, false);
  assert.deepEqual(twice.args, once.args, 'a second pass over its own output is a no-op');

  // Behind the lead's direct-only pair when that is args[0..1]: the direct-only block stays first.
  const afterDirect = tuiThreadTools.applyCodexTuiThreadToolExclusion(
    ['-c', `${'features.code_mode.direct_only_tool_namespaces='}["mcp__memda"]`, 'resume', 'X'], { env: {} },
  );
  assert.deepEqual(afterDirect.args, [
    '-c', 'features.code_mode.direct_only_tool_namespaces=["mcp__memda"]', '-c', EXCLUDED_PAIR, 'resume', 'X',
  ]);
  assert.equal(afterDirect.added, true);
});

test('the off-switch is read from the CTM process env when options.env does not set it', () => {
  // The CTM process env is the escape hatch for pooled launches that pass their own env object.
  const previous = process.env.CTM_CODEX_TUI_THREAD_TOOLS;
  process.env.CTM_CODEX_TUI_THREAD_TOOLS = '0';
  try {
    const off = tuiThreadTools.applyCodexTuiThreadToolExclusion(['resume', 'X'], { env: {} });
    assert.deepEqual(off, { args: ['resume', 'X'], added: false, skipped: 'disabled_by_env' });
    // An explicit options.env value wins over the process env.
    const on = tuiThreadTools.applyCodexTuiThreadToolExclusion(['resume', 'X'], { env: { CTM_CODEX_TUI_THREAD_TOOLS: '1' } });
    assert.equal(on.added, true);
  } finally {
    if (previous === undefined) delete process.env.CTM_CODEX_TUI_THREAD_TOOLS;
    else process.env.CTM_CODEX_TUI_THREAD_TOOLS = previous;
  }
});

test('an existing excluded_tool_namespaces value is merged in place; unparseable values and the off-switch leave argv alone', () => {
  const merged = tuiThreadTools.applyCodexTuiThreadToolExclusion(['-c', `${EXCLUDED_KEY}=["web"]`], { env: {} });
  assert.deepEqual(merged, { args: ['-c', `${EXCLUDED_KEY}=["web","mcp__codex_tui"]`], added: true });
  assert.equal(excludedValues(merged.args).length, 1, 'a user exclusion survives in the SAME -c pair, not a second one');

  const unparseable = tuiThreadTools.applyCodexTuiThreadToolExclusion(['-c', `${EXCLUDED_KEY}=[web`], { env: {} });
  assert.equal(unparseable.skipped, 'unparseable_existing');
  assert.equal(unparseable.added, false);
  assert.deepEqual(unparseable.args, ['-c', `${EXCLUDED_KEY}=[web`], 'the value is left exactly as the user wrote it');
  // Parses as JSON, but is not an array of strings: still "not this key's shape" -> untouched.
  const notStrings = tuiThreadTools.applyCodexTuiThreadToolExclusion(['-c', `${EXCLUDED_KEY}=[1,2]`], { env: {} });
  assert.equal(notStrings.skipped, 'unparseable_existing');
  assert.deepEqual(notStrings.args, ['-c', `${EXCLUDED_KEY}=[1,2]`]);

  const off = tuiThreadTools.applyCodexTuiThreadToolExclusion(['resume', 'X'], { env: { CTM_CODEX_TUI_THREAD_TOOLS: '0' } });
  assert.deepEqual(off, { args: ['resume', 'X'], added: false, skipped: 'disabled_by_env' });
});

test('every prepared Codex launch carries the codex_tui exclusion exactly once, inserted after the direct-only pair', () => {
  // A codexHome that does not exist: no real ~/.codex is read by this test.
  const codexHome = require('node:path').join(require('node:os').tmpdir(), 'ctm-em-native-thread-tools-codex-home');
  const report = codexLaunchHealth.prepareCodexLaunch({
    cmd: 'codex', args: ['resume', 'T'], skipSkillRepair: true, env: {}, codexHome,
  });
  assert.equal(report.tuiThreadReport.added, true);
  assert.equal(excludedValues(report.args).length, 1, 'exactly one element carries the key');
  assert.deepEqual(report.args.slice(0, 2), ['-c', DIRECT_ONLY_KEY], 'the first -c pair is still the direct-only pair');
  assert.deepEqual(report.args.slice(2, 4), ['-c', EXCLUDED_PAIR], 'the exclusion rides right behind it');
  assert.deepEqual(report.args.slice(-2), ['resume', 'T'], 'the caller subcommand/positional stays last');

  // (cont.): every Codex worker argv carries the exclusion too -- there is no direct-only pair,
  // so the pair lands at index 0 and nothing is displaced.
  const workerArgs = codexLaunchHealth.codexWorkerProviderArgs({ proxyPort: 3459, alias: 'route-x', model: 'gpt-5' });
  const worker = codexLaunchHealth.prepareCodexLaunch({ cmd: 'codex', args: workerArgs, skipSkillRepair: true, env: {}, codexHome });
  assert.equal(worker.tuiThreadReport.added, true);
  assert.deepEqual(worker.args.slice(0, 2), ['-c', EXCLUDED_PAIR], 'no direct-only pair -> the exclusion leads');
  assert.equal(directOnlyPairs(worker.args).length, 0, 'a worker never gains the direct-only pair');
  assert.equal(directOnlyPairs(report.args).length, 1);
  assert.equal(
    report.args.filter((arg, i) => arg === '-c' && String(report.args[i + 1]).startsWith(`${EXCLUDED_KEY}=`)).length,
    1,
    'exactly one -c pair carries the key',
  );

  // Idempotent end to end: an argv that already carries the key gains nothing on a second launch.
  const again = codexLaunchHealth.prepareCodexLaunch({
    cmd: 'codex', args: report.args, skipSkillRepair: true, env: {}, codexHome,
  });
  assert.equal(again.tuiThreadReport.skipped, 'already_configured');
  assert.equal(excludedValues(again.args).length, 1);

  // Non-codex commands never run the step (their report carries no tuiThreadReport, like the
  // lead-direct report they also lack).
  const claude = codexLaunchHealth.prepareCodexLaunch({ cmd: 'claude', args: ['--model', 'sonnet'], skipSkillRepair: true, env: {} });
  assert.equal(claude.tuiThreadReport, undefined);
  assert.deepEqual(claude.args, ['--model', 'sonnet']);
});

// ── Resume scope: normalizeOwnedPathList ──
// A resume re-issues the worker's scope. The list passes the brief manifest's own gates and is the
// ONLY source of the next generation's Edit(//<abs>) rules: a file named in the resume prose earns
// nothing. normalizeOwnedPathList is what _resume calls; these are its unit rules plus the argv the
// normalised list produces.
test('normalizeOwnedPathList sorts, dedupes and POSIX-ifies cwd-relative paths (an in-cwd absolute path becomes relative)', () => {
  assert.deepEqual(normalizeOwnedPathList(['b.js', 'a.js', 'b.js', './a.js'], '/tmp/proj'), ['a.js', 'b.js']);
  assert.deepEqual(normalizeOwnedPathList(['/tmp/proj/src/b.js', 'src/a.js'], '/tmp/proj'), ['src/a.js', 'src/b.js']);
  assert.deepEqual(normalizeOwnedPathList(['src/x.js', 'src/../src/y.js'], '/tmp/proj'), ['src/x.js', 'src/y.js']);
  assert.deepEqual(normalizeOwnedPathList([], '/tmp/proj'), [], 'an empty list normalises to an empty list; emptiness is the resume policy\'s call, not the normaliser\'s');
});

test('normalizeOwnedPathList refuses a path outside cwd with the parser\'s own brief_owned_path_outside_cwd', () => {
  for (const outside of ['/etc/passwd', '../x.js', '/tmp/other/x.js']) {
    assert.throws(() => normalizeOwnedPathList(['ok.js', outside], '/tmp/proj'),
      (e) => e instanceof BriefError && e.code === 'brief_owned_path_outside_cwd' && e.details.paths.includes(outside), outside);
  }
});

test('normalizeOwnedPathList refuses anything the manifest cannot read as one path with brief_owned_files_invalid', () => {
  const bad = ['', 42, '`quoted.js`', 'src/*.js', 'src/{a,b}.js', 'a\0b', 'x\ny'];
  for (const entry of bad) {
    // `paths` echoes the caller's own entry (stringified -- the contract is a list of strings), so a
    // refusal names the entry that was wrong.
    assert.throws(() => normalizeOwnedPathList(['ok.js', entry], '/tmp/proj'),
      (e) => e.code === 'brief_owned_files_invalid' && e.details.paths.includes(String(entry)), JSON.stringify(entry));
  }
  assert.throws(() => normalizeOwnedPathList('a.js', '/tmp/proj'), (e) => e.code === 'brief_owned_files_invalid', 'a non-array is refused, never coerced');
  // The shared rule set: a list entry the normaliser accepts is one the manifest parser accepts too.
  assert.deepEqual(parseOwnedPaths('## Files owned\n\n- `Dockerfile`\n- `lib/component.vue`\n', '/tmp/proj'),
    normalizeOwnedPathList(['Dockerfile', 'lib/component.vue'], '/tmp/proj'));
});

test('the normalised list renders exactly one Edit(//abs) rule per owned path plus the report rule', () => {
  const owned = normalizeOwnedPathList(['b.js', 'a.js', 'a.js'], '/tmp/proj');
  const launch = resolveWorkerLaunchParams({ ...OWNED_OPTS, ownedPaths: owned, allowedTools: undefined });
  assert.deepEqual(launch.allowedTools.filter((t) => t.startsWith('Edit(')),
    ['Edit(//tmp/proj/a.js)', 'Edit(//tmp/proj/b.js)', 'Edit(//tmp/report.md)']);
  const pm = launch.args.indexOf('--permission-mode');
  assert.deepEqual(launch.args.slice(pm, pm + 4), ['--permission-mode', 'default', '--permission-prompts', 'none']);
  assert.ok(!launch.args.includes('acceptEdits'));
});

test('a path named only in the resume message gets no Edit(//…) rule', () => {
  // The resume prompt is prose, appended verbatim; the rules come from the list alone.
  const launch = resolveWorkerLaunchParams({ ...OWNED_OPTS, ownedPaths: ['a.js'], prompt: 'You may also edit src/promised.js.' });
  assert.ok(flagValue(launch.args, '--allowedTools').includes('Edit(//tmp/proj/a.js)'));
  assert.ok(!launch.allowedTools.some((t) => t.includes('promised.js')), 'prose grants nothing');
  const prompt = JSON.stringify(launch.args);
  assert.ok(prompt.includes('promised.js'), 'the message still reaches the worker -- as text, not as a permission');
});

// ── The worker's private TMPDIR scratch root ──
// A delegated worker's private TMPDIR (workerTmpOverlayFor -> CTM_WORKER_TMPDIR) IS the sanctioned
// scratch root: exactly one `Edit(//<root>/**)` allow rule and exactly one prompt line, both omitted
// when the overlay is empty (CTM_WORKER_PRIVATE_TMPDIR=0 kill switch, or a non-UUID report path).
const { workerScratchRoot } = require('../lib/create/resolve-launch-params');
const { workerTmpEnv } = require('../lib/worker-tmp-root');
const SCRATCH_UUID = '5c5c5c5c-5c5c-4c5c-8c5c-5c5c5c5c5c5c';
const SCRATCH_REPORT = `/tmp/worker-reports/${SCRATCH_UUID}.md`;
// The root as workerTmpOverlayFor names it, derived independently from the session id, never by
// re-calling the module under test (the equality is then a real check, not a tautology).
const scratchRootFor = (reportPath) => workerTmpEnv(path.basename(reportPath, '.md')).CTM_WORKER_TMPDIR;
const editRule = (absPath) => `Edit(//${String(absPath).replace(/^\/+/, '')})`;

test('an implementation Claude worker gets exactly one scratch rule Edit(//<root>/**) for workerTmpOverlayFor(reportPath).CTM_WORKER_TMPDIR', () => {
  const root = scratchRootFor(SCRATCH_REPORT);
  assert.ok(root, 'a UUID report path yields a private TMPDIR root');
  const launch = resolveWorkerLaunchParams({ ...OWNED_OPTS, reportPath: SCRATCH_REPORT });
  const edits = launch.allowedTools.filter((t) => t.startsWith('Edit('));
  // The owned rules, then the one report rule, then the one scratch rule -- in that order.
  assert.deepEqual(edits, [
    editRule('/tmp/proj/src/a.js'),
    editRule('/tmp/proj/src/b.js'),
    editRule('/tmp/proj/tests/a.test.js'),
    editRule(SCRATCH_REPORT),
    `Edit(//${root.replace(/^\/+/, '')}/**)`,
  ]);
  // Exactly one rule names the root, on both the returned list and the argv value.
  assert.equal(launch.allowedTools.filter((t) => t.includes(root)).length, 1);
  assert.equal(flagValue(launch.args, '--allowedTools').split(' ').filter((t) => t.includes(root)).length, 1);
  // No second /private/tmp spelling (the one /tmp spelling already covers it).
  assert.equal(launch.allowedTools.some((t) => t.includes(`/private${root}`)), false);
});

test('CTM_WORKER_PRIVATE_TMPDIR=0, or a non-UUID report path, adds no scratch rule and no scratch line', () => {
  const prev = process.env.CTM_WORKER_PRIVATE_TMPDIR;
  try {
    process.env.CTM_WORKER_PRIVATE_TMPDIR = '0';
    assert.equal(workerScratchRoot(SCRATCH_REPORT), null, 'the kill switch empties the overlay -> null');
    const killed = resolveWorkerLaunchParams({ ...OWNED_OPTS, reportPath: SCRATCH_REPORT });
    assert.equal(killed.allowedTools.some((t) => t.includes('ctmworkers')), false);
    assert.equal(killed.allowedTools.some((t) => t.endsWith('/**)')), false, 'no glob rule under the kill switch');
    assert.equal(killed.args.at(-1).includes('Scratch files'), false, 'no scratch line in the prompt');
  } finally {
    if (prev === undefined) delete process.env.CTM_WORKER_PRIVATE_TMPDIR; else process.env.CTM_WORKER_PRIVATE_TMPDIR = prev;
  }
  // A non-UUID report path (an older caller, a scratch test) is workerTmpOverlayFor's own never-throw rule.
  assert.equal(workerScratchRoot('/tmp/report.md'), null);
  const nonUuid = resolveWorkerLaunchParams({ ...OWNED_OPTS, reportPath: '/tmp/report.md' });
  assert.equal(nonUuid.allowedTools.some((t) => t.includes('ctmworkers')), false);
  assert.equal(nonUuid.args.at(-1).includes('Scratch files'), false);
});

test('a review worker allow list and prompt are unchanged (no scratch rule, no scratch line)', () => {
  const launch = resolveWorkerLaunchParams({ ...BASE_OPTS, workerProfile: 'review', claudeVersion: '9.9.9', reportPath: SCRATCH_REPORT });
  // The fixed read-only set plus the one exact report rule -- the scratch root earns nothing.
  assert.deepEqual(launch.allowedTools, [...REVIEW_CLAUDE_ALLOWED_TOOLS, editRule(SCRATCH_REPORT)]);
  assert.equal(launch.allowedTools.some((t) => t.includes('ctmworkers') || t.endsWith('/**)')), false);
  // The review prompt is byte-identical to the pre-change text apart from the standing rule line
  // (no "Scratch files" line); the rule is rendered from its module.
  assert.equal(launch.args.at(-1), [
    `You are a read-only review worker. Read the brief at ${BASE_OPTS.briefPath} first; it is the whole task.`,
    renderRealLifeRule({ heading: '' }),
    `Work only inside ${BASE_OPTS.cwd}. You cannot and must not change any file in the workspace.`,
    `Write your report to ${SCRATCH_REPORT} if your tools allow it; otherwise return the complete report as your final message.`,
    'Report findings with file:line evidence, distinguishing verified facts from inferences.',
    'Do not spawn sub-agents or reviewers. This is a subtask, not sign-off.',
  ].join('\n'));
});

test('a Codex worker argv is unchanged apart from the shared prompt line', () => {
  const base = { ...OWNED_OPTS, agent: 'codex', alias: 'codex-route', model: 'gpt-x', reportPath: SCRATCH_REPORT };
  const withScratch = resolveWorkerLaunchParams(base);
  // No Edit rule and no --allowedTools on a Codex argv, whatever the scratch root.
  assert.equal(withScratch.args.includes('--allowedTools'), false);
  assert.equal(withScratch.args.some((a) => String(a).startsWith('Edit(')), false);
  const prev = process.env.CTM_WORKER_PRIVATE_TMPDIR;
  let withoutScratch;
  try {
    process.env.CTM_WORKER_PRIVATE_TMPDIR = '0';
    withoutScratch = resolveWorkerLaunchParams(base);
  } finally {
    if (prev === undefined) delete process.env.CTM_WORKER_PRIVATE_TMPDIR; else process.env.CTM_WORKER_PRIVATE_TMPDIR = prev;
  }
  // Everything but the trailing positional prompt is byte-identical; only the prompt gained the line.
  assert.deepEqual(withScratch.args.slice(0, -1), withoutScratch.args.slice(0, -1));
  const count = (l) => l.split('\n').filter((line) => line.startsWith('Scratch files')).length;
  assert.equal(count(withoutScratch.args.at(-1)), 0);
  assert.equal(count(withScratch.args.at(-1)), 1, 'the shared buildWorkerPrompt adds it for Codex too');
});

test('the implementation prompt has exactly one "Scratch files" line, and it names the root', () => {
  const root = scratchRootFor(SCRATCH_REPORT);
  const prompt = buildWorkerPrompt({ briefPath: BASE_OPTS.briefPath, cwd: BASE_OPTS.cwd, reportPath: SCRATCH_REPORT });
  const lines = prompt.split('\n').filter((line) => line.startsWith('Scratch files'));
  assert.equal(lines.length, 1);
  assert.ok(lines[0].includes(root), 'the line names the same root the rule grants');
  assert.ok(lines[0].includes('go only in'), 'it says scratch goes only there');
});

// ── The fenced-reference and manifest rules the brief door enforces ──
// Every test uses a fresh temp cwd so a `## Files owned`/fenced path is judged against it.
function tempCwd(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

// The fixtures below use NEUTRAL directory names (a package root `proj/` with a script under its own
// `tools/` dir) -- the door rules are generic, so nothing here needs this repository's real layout.
test('a fenced output path (redirection, tee, --out, -o, /tmp) is not required to exist; a plain missing input still is', async (t) => {
  const dir = tempCwd(t, 'ctm-fenced-out-');
  const reportPath = path.join(dir, 'report.md');
  fs.mkdirSync(path.join(dir, 'scripts'));
  fs.writeFileSync(path.join(dir, 'scripts', 'run.js'), '');
  const write = (body) => { const p = path.join(dir, `brief-${crypto.randomUUID()}.md`); fs.writeFileSync(p, body); return p; };

  // Every output position (and an absolute /tmp path outside cwd) is exempt -> the brief loads clean.
  const ok = write([
    '# brief',
    '',
    '```',
    'node scripts/run.js >out/a.json',
    'node scripts/run.js > out/b.json',
    'node scripts/run.js | tee out/c.json',
    'node scripts/run.js --out out/d.json',
    'node scripts/run.js -o out/e.json',
    'node /tmp/ctm-scratch-outside/some.js',
    '```',
    '',
  ].join('\n'));
  await loadWorkerBrief(ok, { reportPath, cwd: dir });

  // A plain missing input argument is still refused, naming its line and the fix.
  const bad = write('```\nnode scripts/run.js tests/missing.test.js\n```\n');
  await assert.rejects(loadWorkerBrief(bad, { reportPath, cwd: dir }), (e) => {
    assert.equal(e.code, 'brief_references_missing_paths');
    assert.deepEqual(e.details.missing, ['tests/missing.test.js']);
    assert.deepEqual(e.details.lines, [2]);
    assert.match(e.message, /line 2: `tests\/missing\.test\.js`/);
    assert.match(e.message, /Fix:/);
    return true;
  });

  // `tee`'s arguments end at the next control operator: the input after `&&` is still checked.
  const badTee = write('```\nnode scripts/run.js | tee out/c.json && node scripts/run.js tests/missing.test.js\n```\n');
  await assert.rejects(loadWorkerBrief(badTee, { reportPath, cwd: dir }), (e) => {
    assert.equal(e.code, 'brief_references_missing_paths');
    assert.deepEqual(e.details.missing, ['tests/missing.test.js']);
    return true;
  });
});

test('a `node <script>` runner argument resolves against the script package root; a typo is refused', async (t) => {
  const dir = tempCwd(t, 'ctm-pkgroot-');
  const reportPath = path.join(dir, 'report.md');
  fs.mkdirSync(path.join(dir, 'proj', 'scripts'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'proj', 'tests'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'proj', 'package.json'), '{}');
  fs.writeFileSync(path.join(dir, 'proj', 'scripts', 'runner.js'), '');
  fs.writeFileSync(path.join(dir, 'proj', 'tests', 'foo.test.js'), '');
  const write = (body) => { const p = path.join(dir, `brief-${crypto.randomUUID()}.md`); fs.writeFileSync(p, body); return p; };

  // tests/foo.test.js is absent under cwd but present under proj/ (the script's own package root).
  await loadWorkerBrief(write('```\nnode proj/scripts/runner.js tests/foo.test.js\n```\n'), { reportPath, cwd: dir });

  // A typo'd test name is still refused.
  await assert.rejects(
    loadWorkerBrief(write('```\nnode proj/scripts/runner.js tests/typo.test.js\n```\n'), { reportPath, cwd: dir }),
    (e) => {
      assert.equal(e.code, 'brief_references_missing_paths');
      assert.deepEqual(e.details.missing, ['tests/typo.test.js']);
      return true;
    },
  );
});

test('two consecutive `cd <dir> && node ...` lines each scope to their own line (they never compound)', async (t) => {
  const dir = tempCwd(t, 'ctm-cdscope-');
  const reportPath = path.join(dir, 'report.md');
  // No package.json: the package-root rule cannot rescue a wrong base, so this test proves the cd scoping alone.
  fs.mkdirSync(path.join(dir, 'proj', 'scripts'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'proj', 'tests'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'proj', 'scripts', 'runner.js'), '');
  fs.writeFileSync(path.join(dir, 'proj', 'tests', 'a.test.js'), '');
  const briefPath = path.join(dir, 'brief.md');
  fs.writeFileSync(briefPath, [
    '```',
    'cd proj && node scripts/runner.js tests/a.test.js',
    'cd proj && node scripts/runner.js tests/a.test.js',
    '```',
    '',
  ].join('\n'));
  // Both lines resolve against proj/ (never proj/proj/).
  await loadWorkerBrief(briefPath, { reportPath, cwd: dir });
});

test('prose under `## Files owned` declares nothing; only `- `path`` bullets are owned', () => {
  const text = [
    '## Files owned',
    '',
    '- `lib/a.js`',
    '',
    'New file you create: `lib/other.js` and docs/plan.md are extra notes.',
    '',
    '## Next',
    '',
  ].join('\n');
  assert.deepEqual(parseOwnedPaths(text, '/tmp/proj'), ['lib/a.js']);
  // A bare-path bullet is still refused, with its exact rewrite.
  assert.throws(() => parseOwnedPaths('## Files owned\n\n- bin/x.js (edit)\n', '/tmp/proj'), (e) => {
    assert.equal(e.code, 'brief_owned_files_invalid');
    assert.deepEqual(e.details.paths, ['bin/x.js']);
    assert.deepEqual(e.details.lines, [3]);
    assert.match(e.message, /line 3:/);
    assert.match(e.message, /write it as "- `bin\/x\.js`"/);
    return true;
  });
});

test('every refusal names its brief line (and a fix); details.lines is right for the missing-path case', async (t) => {
  const dir = tempCwd(t, 'ctm-refusal-');
  const reportPath = path.join(dir, 'report.md');
  fs.mkdirSync(path.join(dir, 'scripts'));
  fs.writeFileSync(path.join(dir, 'scripts', 'run.js'), '');
  const write = (body) => { const p = path.join(dir, `brief-${crypto.randomUUID()}.md`); fs.writeFileSync(p, body); return p; };

  // missing path: line + Fix in the message, details.lines present.
  await assert.rejects(loadWorkerBrief(write('x\n\n```\nnode scripts/run.js tests/nope.test.js\n```\n'), { reportPath, cwd: dir }), (e) => {
    assert.equal(e.code, 'brief_references_missing_paths');
    assert.deepEqual(e.details.lines, [4]);
    assert.match(e.message, /line 4:/);
    assert.match(e.message, /Fix:/);
    return true;
  });
  // unknown placeholder: line + Fix in the message.
  await assert.rejects(loadWorkerBrief(write('# x\nWrite to {{report_dir}}/a\n'), { reportPath, cwd: dir }), (e) => {
    assert.equal(e.code, 'brief_placeholder_unknown');
    assert.deepEqual(e.details.placeholders, ['report_dir']);
    assert.match(e.message, /line 2: `\{\{report_dir\}\}`/);
    assert.match(e.message, /Fix:/);
    return true;
  });
  // owned-manifest refusals name the line too (they are raised by parseOwnedPaths, which the door calls).
  assert.throws(() => parseOwnedPaths('## Files owned\n\n- bin/x.js (edit)\n', dir), (e) => {
    assert.equal(e.code, 'brief_owned_files_invalid');
    assert.match(e.message, /line 3:/);
    return true;
  });
  // owned missing: no line, but a Fix.
  assert.throws(() => parseOwnedPaths('## Files owned\n\njust prose, no bullet\n', dir), (e) => {
    assert.equal(e.code, 'brief_owned_files_missing');
    assert.ok(!/line \d/.test(e.message), `owned-missing carries no line: ${e.message}`);
    assert.match(e.message, /Fix:/);
    return true;
  });
  // outside cwd: line + Fix.
  assert.throws(() => parseOwnedPaths('## Files owned\n\n- `/etc/passwd`\n', dir), (e) => {
    assert.equal(e.code, 'brief_owned_path_outside_cwd');
    assert.deepEqual(e.details.paths, ['/etc/passwd']);
    assert.deepEqual(e.details.lines, [3]);
    assert.match(e.message, /line 3:/);
    assert.match(e.message, /Fix:/);
    return true;
  });
});
