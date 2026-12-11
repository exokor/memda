'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  InstructionService,
  extractVerificationEntries,
  VERIFICATION_MAX_ENTRIES,
  VERIFICATION_MAX_SCAN_BYTES,
  resetInstructionCaches,
  resetInstructionDedupe,
} = require('../coding/instruction-service');
const { projectDirs } = require('../../../tools/lib-repo-layout');

const REPO_CLAUDE_MD = path.resolve(__dirname, '..', '..', '..', 'CLAUDE.md');
// The CTM project's workspace directory, resolved from this tree's own layout (never a literal).
const CTM_PROJECT_DIR = projectDirs().ctm;

function sourceForRepoCommand(command) {
  const lines = fs.readFileSync(REPO_CLAUDE_MD, 'utf8').split('\n');
  // The scanner reads inline-code spans, so the source line is the one holding `command` as its own
  // span -- not an earlier line that merely embeds the same text (e.g. a bounded.js example wrapping it).
  const index = lines.findIndex(line => line.includes(`\`${command}\``));
  assert.ok(index >= 0, `expected repo CLAUDE.md to contain ${command}`);
  return `CLAUDE.md:${index + 1}`;
}

test('extracts both declared Testing commands from THIS repo CLAUDE.md with real line numbers', () => {
  resetInstructionCaches();
  resetInstructionDedupe();
  assert.ok(fs.existsSync(REPO_CLAUDE_MD), 'repo CLAUDE.md must exist for this test');

  const service = new InstructionService({ logger: null });
  const entries = service.discoverVerificationEntries(REPO_CLAUDE_MD, path.dirname(REPO_CLAUDE_MD), {
    skipPath: '',
  });

  const memdaSource = sourceForRepoCommand('cd packages/agent && npm test');
  const ctmSource = sourceForRepoCommand('cd packages/ctm && npm test');
  const memda = entries.find(e => e.source === memdaSource);
  const ctm = entries.find(e => e.source === ctmSource);
  assert.ok(memda, `expected an entry with source ${memdaSource}, got: ${JSON.stringify(entries.map(e => e.source))}`);
  assert.ok(ctm, `expected an entry with source ${ctmSource}, got: ${JSON.stringify(entries.map(e => e.source))}`);
  assert.equal(memda.command, 'cd packages/agent && npm test');
  assert.equal(ctm.command, 'cd packages/ctm && npm test');
  assert.equal(memda.tier, 'heuristic');
  assert.equal(ctm.tier, 'heuristic');
  assert.equal(memda.cwd, 'packages/agent');
  assert.equal(ctm.cwd, 'packages/ctm');
});

test('plausibility filter: real repo CLAUDE.md heuristic scan excludes prose junk, asserted as the FULL exact array', () => {
  // This is the assertion the earlier version of this test suite lacked: it only
  // checked the two good entries were PRESENT, never that junk was ABSENT. A
  // review caught that the unfiltered heuristic scan returned 14 entries against
  // this file, including bare identifiers/expressions ("catch", "journal_mode",
  // "process.env", "before()", "after()", "readDb", "brain.closeDb()",
  // "brain.initDb()" — a call this repo's own rules forbid), a bare flag
  // ("--test-force-exit"), and a comment ("/* expected: <reason> */").
  //
  // The full corrected output is 3 entries: the two declared per-package
  // `npm test` commands and the commit gate (`bash tools/test-gate.sh --commit`).
  // (Before the OSS contributor rewrite of CLAUDE.md the Testing section also
  // listed deflake, golden-regen, flaky-report and silent-catch-lint commands;
  // those moved out of the Testing section, so 7 became 3. The filter itself is
  // unchanged.) Every one starts with an allowlisted runner token, so a GENERAL
  // filter keeps them all; narrowing the filter to force a count would be
  // hand-special-casing this repo's CLAUDE.md, which is explicitly out of scope.
  // This test pins the full, honest array so any future junk regression fails loudly.
  resetInstructionCaches();
  resetInstructionDedupe();

  const service = new InstructionService({ logger: null });
  const entries = service.discoverVerificationEntries(REPO_CLAUDE_MD, path.dirname(REPO_CLAUDE_MD), {
    skipPath: '',
  });

  assert.deepEqual(entries, [
    {
      command: 'cd packages/agent && npm test',
      cwd: 'packages/agent',
      source: sourceForRepoCommand('cd packages/agent && npm test'),
      tier: 'heuristic',
    },
    {
      command: 'cd packages/ctm && npm test',
      cwd: 'packages/ctm',
      source: sourceForRepoCommand('cd packages/ctm && npm test'),
      tier: 'heuristic',
    },
    {
      command: 'bash tools/test-gate.sh --commit',
      cwd: null,
      source: sourceForRepoCommand('bash tools/test-gate.sh --commit'),
      tier: 'heuristic',
    },
  ]);

  // Explicitly assert every rejected junk string named in the review is gone.
  const junk = [
    '--test-force-exit', 'process.env', 'before()', 'after()', 'readDb',
    'brain.closeDb()', 'brain.initDb()', 'journal_mode', 'catch',
    '/* expected: <reason> */', 'node --test',
  ];
  const commands = entries.map(e => e.command);
  for (const bad of junk) assert.ok(!commands.includes(bad), `junk candidate "${bad}" must be filtered out`);
});

test('plausibility filter false negative: a legitimate command outside the runner allowlist is dropped silently-but-counted, never crashes', () => {
  // Explicit false-negative behaviour of the allowlist approach. `lein` is a
  // real Clojure build tool that is NOT in VERIFICATION_RUNNER_TOKENS, and the
  // filter cannot distinguish it from an arbitrary prose token without an
  // ever-growing arms race, so it is dropped. That trade-off is accepted, but
  // it is bounded: the allowlist deliberately spans JS, Python, Ruby, JVM, Go,
  // Rust, .NET, PHP, Elixir and container tooling (see
  // tests/verification-ladder-portability.test.js), so the gap is a long tail
  // rather than "every non-JS ecosystem" — which is what it used to be, and
  // which made whole languages look like they declared no verification.
  //
  // What this test actually guards: the predicate never throws, and a drop is
  // COUNTED and logged rather than vanishing without trace.
  const content = [
    '## Testing',
    '- Run `lein test` before merging.',
    '- Run `npm test` too.',
  ].join('\n');

  const logs = [];
  const entries = extractVerificationEntries(
    { path: 'AGENTS.md', content },
    { logger: { info: msg => logs.push(String(msg)), warn: msg => logs.push(String(msg)) } },
  );

  assert.deepEqual(entries.map(e => e.command), ['npm test']);
  assert.ok(!entries.some(e => e.command === 'lein test'), 'lein is outside the runner allowlist and is dropped');
  assert.ok(logs.some(line => /discarded 1 implausible candidate/.test(line)), 'the drop is counted and logged, not silent-with-no-trace');
});

test('never throws and returns [] for no-testing-section, empty, binary, and unterminated-block content', () => {
  const noSection = extractVerificationEntries({ path: 'AGENTS.md', content: '# Title\nJust prose, no headings match.\n' });
  assert.deepEqual(noSection, []);

  const empty = extractVerificationEntries({ path: 'AGENTS.md', content: '' });
  assert.deepEqual(empty, []);

  const binary = extractVerificationEntries({ path: 'AGENTS.md', content: Buffer.from([0, 1, 2, 255, 254, 0, 10, 0]).toString('binary') });
  assert.deepEqual(binary, []);

  const unterminated = extractVerificationEntries({
    path: 'AGENTS.md',
    content: '<!-- memda:verification v1 -->\n- **when** x\n  **run** `npm test`\n',
  });
  assert.deepEqual(unterminated, []);

  assert.deepEqual(extractVerificationEntries(null), []);
  assert.deepEqual(extractVerificationEntries({ path: 'x' }), []);
});

test('discoverVerificationEntries calls the real discoverForFile walk unmodified (spied, not reimplemented)', () => {
  resetInstructionCaches();
  resetInstructionDedupe();
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-verification-spy-'));
  try {
    fs.writeFileSync(path.join(tmpDir, 'CLAUDE.md'), '## Testing\n- **Memda**: `npm test`\n', 'utf8');
    const target = path.join(tmpDir, 'src', 'file.js');
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, 'module.exports = {};\n', 'utf8');

    const service = new InstructionService({ logger: null });
    const originalDiscoverForFile = service.discoverForFile.bind(service);
    const calls = [];
    service.discoverForFile = (...args) => {
      const result = originalDiscoverForFile(...args);
      calls.push({ args, result });
      return result;
    };

    const entries = service.discoverVerificationEntries(target, tmpDir);

    assert.equal(calls.length, 1, 'discoverForFile must be invoked exactly once');
    assert.equal(calls[0].args[0], target);
    assert.equal(calls[0].args[1], tmpDir);
    assert.equal(calls[0].result.instructions.length, 1, 'the real walk found the CLAUDE.md file');
    assert.ok(entries.some(e => e.command === 'npm test'));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('heuristic scan caps at 20 entries and logs when the cap is hit', () => {
  const lines = ['## Testing'];
  for (let i = 0; i < 30; i += 1) lines.push(`- cmd ${i}: \`npm run test:${i}\``);
  const content = lines.join('\n');

  const warnings = [];
  const entries = extractVerificationEntries(
    { path: 'AGENTS.md', content },
    { logger: { warn: msg => warnings.push(String(msg)) } },
  );

  assert.equal(entries.length, VERIFICATION_MAX_ENTRIES);
  assert.equal(entries.length <= 20, true);
  assert.ok(warnings.length >= 1, 'cap hit must be logged, never silent');
  assert.match(warnings.join('\n'), /more than 20 entries/);
});

test('scan is bounded to 8 KB per file and logs when the byte cap is hit', () => {
  const body = 'x'.repeat(VERIFICATION_MAX_SCAN_BYTES + 4096);
  const content = `## Testing\n- \`npm test\`\n${body}\n- \`npm run tail-beyond-cap\`\n`;
  assert.ok(Buffer.byteLength(content, 'utf8') > VERIFICATION_MAX_SCAN_BYTES);

  const warnings = [];
  const entries = extractVerificationEntries(
    { path: 'AGENTS.md', content },
    { logger: { warn: msg => warnings.push(String(msg)) } },
  );

  assert.ok(entries.some(e => e.command === 'npm test'));
  assert.ok(!entries.some(e => e.command === 'npm run tail-beyond-cap'), 'content past the 8KB cap must not be scanned');
  assert.ok(warnings.length >= 1, 'byte cap hit must be logged, never silent');
  assert.match(warnings.join('\n'), /exceeds 8192 bytes/);
});

test('delimited memda:verification v1 block is parsed with precedence over heuristic scan', () => {
  const content = [
    '## Testing',
    '- **Memda**: `should-not-be-used`',
    '',
    '<!-- memda:verification v1 -->',
    '- **when** any source under `packages/agent/` changes',
    '  **run** `cd memda && npm test`',
    '  **proves** unit + lint for the memda package',
    '  **takes** ~180s · **known failures** 13 (pre-existing baseline)',
    '  **source** CLAUDE.md:41 · **proven** exit 0 · 2026-08-16T18:52:11Z · rev 41',
    '<!-- /memda:verification -->',
  ].join('\n');

  const entries = extractVerificationEntries({ path: 'CLAUDE.md', content }, { logger: null });

  assert.equal(entries.length, 1);
  const entry = entries[0];
  assert.equal(entry.tier, 'delimited');
  assert.equal(entry.command, 'cd memda && npm test');
  assert.equal(entry.cwd, 'memda');
  assert.equal(entry.source, 'CLAUDE.md:41');
  assert.equal(entry.when, 'any source under `packages/agent/` changes');
  assert.equal(entry.proves, 'unit + lint for the memda package');
  assert.equal(entry.takes, '~180s');
  assert.equal(entry.knownFailures, '13 (pre-existing baseline)');
  assert.equal(entry.provenExit, 'exit 0');
  assert.equal(entry.provenAt, '2026-08-16T18:52:11Z');
  assert.equal(entry.rev, '41');
});

test('delimited entries with missing optional fields report null, never invented', () => {
  const content = [
    '<!-- memda:verification v1 -->',
    '- **when** something changes',
    '  **run** `npm test`',
    '<!-- /memda:verification -->',
  ].join('\n');

  const entries = extractVerificationEntries({ path: 'AGENTS.md', content }, { logger: null });
  assert.equal(entries.length, 1);
  const entry = entries[0];
  assert.equal(entry.command, 'npm test');
  assert.equal(entry.proves, null);
  assert.equal(entry.takes, null);
  assert.equal(entry.knownFailures, null);
  assert.equal(entry.provenExit, null);
  assert.equal(entry.provenAt, null);
  assert.equal(entry.rev, null);
});

test('fenced commands under a Verification heading are captured by the heuristic scan', () => {
  const content = [
    '## Verification',
    'Run this before merging:',
    '```',
    `cd ${CTM_PROJECT_DIR} && npm test`,
    '```',
  ].join('\n');

  const entries = extractVerificationEntries({ path: 'AGENTS.md', content }, { logger: null });
  assert.equal(entries.length, 1);
  assert.equal(entries[0].command, `cd ${CTM_PROJECT_DIR} && npm test`);
  assert.equal(entries[0].cwd, CTM_PROJECT_DIR);
  assert.equal(entries[0].tier, 'heuristic');
});
