'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const {
  SHELL_SEMANTIC_REVISION,
} = require('../tools/shell-semantic-analysis');
const { createShellSemanticAnalyzer } = require('@memda/shared/shell-semantic-runner');

const cwd = path.resolve(__dirname, '..');
let testParser;

async function loadTestParser() {
  if (testParser) return testParser;
  const TS = require('web-tree-sitter');
  const ParserClass = TS.Parser || TS.default?.Parser || TS;
  if (typeof ParserClass.init === 'function') await ParserClass.init();
  const parser = new ParserClass();
  const LanguageClass = TS.Language || TS.default?.Language;
  parser.setLanguage(await LanguageClass.load(require.resolve('tree-sitter-bash/tree-sitter-bash.wasm')));
  testParser = parser;
  return parser;
}

function analysisOptions() {
  return { cwd, shellDialect: 'bash', source: { kind: 'provider_structured', complete: true } };
}

const { analyzeShellStructure } = createShellSemanticAnalyzer({
  loadParser: loadTestParser,
  now: () => 0,
});

test('classifies quoted apply_patch heredoc as literal stdin with patch targets', async () => {
  const command = [
    "command apply_patch <<'PATCH'",
    '*** Begin Patch',
    '*** Update File: packages/ctm/db.js',
    '@@',
    '- * old comment',
    '+ * halt either migration ladder',
    '*** End Patch',
    'PATCH',
  ].join('\n');

  const result = await analyzeShellStructure(command, {
    cwd,
    projectRoot: cwd,
    shellDialect: 'bash',
    source: { kind: 'pty_reconstructed', complete: true, digest: 'raw-fixture-digest' },
  });

  assert.equal(result.status, 'complete');
  assert.equal(result.revision, SHELL_SEMANTIC_REVISION);
  assert.equal(result.actions.length, 1);
  assert.equal(result.actions[0].executable, 'apply_patch');
  assert.equal(result.inputs.length, 1);
  assert.equal(result.inputs[0].consumerAction, 0);
  assert.equal(result.inputs[0].kind, 'heredoc');
  assert.equal(result.inputs[0].quotedDelimiter, true);
  assert.match(result.inputs[0].text, /halt either migration ladder/);
  assert.deepEqual(result.fileChanges.map((change) => ({ operation: change.operation, target: change.target })), [
    { operation: 'update', target: path.resolve(cwd, 'packages/ctm/db.js') },
  ]);
  assert.notEqual(result.actionDigest, 'raw-fixture-digest');
});

test('keeps executable actions after a quoted heredoc', async () => {
  const result = await analyzeShellStructure([
    "apply_patch <<'PATCH'",
    '*** Begin Patch',
    '*** Update File: note.md',
    '@@',
    '+halt is documentation',
    '*** End Patch',
    'PATCH',
    '/sbin/halt',
  ].join('\n'), {
    cwd,
    projectRoot: cwd,
    shellDialect: 'bash',
    source: { kind: 'provider_structured', complete: true },
  });

  assert.equal(result.status, 'complete');
  assert.deepEqual(result.actions.map((action) => action.executable), ['apply_patch', 'halt']);
  assert.match(result.inputs[0].text, /halt is documentation/);
});

test('analyzes a shell-consumed heredoc body as nested executable input', async () => {
  const result = await analyzeShellStructure("sh <<'SCRIPT'\nhalt\nSCRIPT", {
    cwd,
    projectRoot: cwd,
    shellDialect: 'bash',
    source: { kind: 'provider_structured', complete: true },
  });

  assert.equal(result.status, 'complete');
  assert.equal(result.inputs[0].semanticRole, 'nested_shell_program');
  assert.ok(result.actions.some((action) => action.executable === 'halt'));
});

test('unquoted heredoc command substitution remains an executable nested action', async () => {
  const result = await analyzeShellStructure("cat <<EOF\n$(halt)\nEOF", {
    cwd,
    projectRoot: cwd,
    shellDialect: 'bash',
    source: { kind: 'provider_structured', complete: true },
  });

  assert.equal(result.status, 'complete');
  assert.ok(result.actions.some((action) => action.executable === 'halt'));
});

test('rejects parse errors and incomplete reconstructed source for automatic policy', async () => {
  const parseError = await analyzeShellStructure("echo 'unterminated", analysisOptions());
  assert.equal(parseError.status, 'error');
  assert.ok(parseError.diagnostics.some((diagnostic) => diagnostic.code === 'shell_parse_error'));

  const incomplete = await analyzeShellStructure('halt', {
    cwd,
    shellDialect: 'bash',
    source: { kind: 'pty_reconstructed', complete: false },
  });
  assert.equal(incomplete.status, 'error');
  assert.ok(incomplete.diagnostics.some((diagnostic) => diagnostic.code === 'source_incomplete'));
});

test('keeps the production 50 ms parser budget under an injected monotonic clock', async () => {
  const ticks = [0, 51];
  const { analyzeShellStructure: analyzeWithBudgetClock } = createShellSemanticAnalyzer({
    loadParser: loadTestParser,
    now() { return ticks.shift() ?? 51; },
  });
  const timedOut = await analyzeWithBudgetClock('echo bounded', analysisOptions());
  assert.equal(timedOut.status, 'unsupported');
  assert.ok(timedOut.diagnostics.some((diagnostic) => diagnostic.code === 'parse_timeout' && diagnostic.limit === 50));
});

test('rejects unsupported shell dialects and bounded inputs', async () => {
  const dialect = await analyzeShellStructure('halt', {
    cwd,
    shellDialect: 'fish',
    source: { kind: 'provider_structured', complete: true },
  });
  assert.equal(dialect.status, 'unsupported');

  const oversized = await analyzeShellStructure('x'.repeat(33), {
    cwd,
    shellDialect: 'bash',
    source: { kind: 'provider_structured', complete: true },
    limits: { maxBytes: 32 },
  });
  assert.equal(oversized.status, 'unsupported');
  assert.ok(oversized.diagnostics.some((diagnostic) => diagnostic.code === 'input_too_large'));
});

test('body-aware digest changes when only literal stdin changes', async () => {
  const analyze = (body) => analyzeShellStructure(`apply_patch <<'PATCH'\n${body}\nPATCH`, {
    cwd,
    shellDialect: 'bash',
    source: { kind: 'provider_structured', complete: true },
  });
  const first = await analyze('halt in docs');
  const second = await analyze('stop in docs');
  assert.notEqual(first.actionDigest, second.actionDigest);
});

test('normalizes quoted and escaped executable spellings without scanning literal arguments', async () => {
  for (const command of ["'halt'", 'ha\\lt', "ha'lt'"]) {
    const result = await analyzeShellStructure(command, {
      cwd,
      shellDialect: 'bash',
      source: { kind: 'provider_structured', complete: true },
    });
    assert.equal(result.status, 'complete', command);
    assert.equal(result.actions[0].executable, 'halt', command);
  }
  const literal = await analyzeShellStructure("printf '%s\\n' 'halt'", {
    cwd,
    shellDialect: 'bash',
    source: { kind: 'provider_structured', complete: true },
  });
  assert.equal(literal.actions[0].executable, 'printf');
  assert.equal(literal.actions.some((action) => action.executable === 'halt'), false);
});

test('accepts common zsh syntax but rejects zsh-specific constructs under the Bash grammar', async () => {
  const common = await analyzeShellStructure('command /sbin/halt', {
    cwd,
    shellDialect: 'zsh',
    source: { kind: 'provider_structured', complete: true },
  });
  assert.equal(common.status, 'complete');
  assert.equal(common.actions[0].executable, 'halt');

  const zshOnly = await analyzeShellStructure("print -P '%F{red}halt%f'", {
    cwd,
    shellDialect: 'zsh',
    source: { kind: 'provider_structured', complete: true },
  });
  assert.equal(zshOnly.status, 'unsupported');
  assert.ok(zshOnly.diagnostics.some((diagnostic) => diagnostic.code === 'unsupported_zsh_syntax'));
});

test('executable span names the effective executable after wrappers and assignments', async () => {
  for (const [command, expected] of [['command halt', 'halt'], ['SAFE=1 halt', 'halt']]) {
    const result = await analyzeShellStructure(command, {
      cwd, shellDialect: 'bash', source: { kind: 'provider_structured', complete: true },
    });
    assert.equal(result.status, 'complete');
    const span = result.actions[0].executableSpan;
    assert.equal(command.slice(span.start, span.end), expected);
  }
  const wrapped = await analyzeShellStructure("env SAFE=1 sh -c 'halt'", {
    cwd, shellDialect: 'bash', source: { kind: 'provider_structured', complete: true },
  });
  assert.ok(wrapped.actions[0].launchChain.length > 0);
});

test('does not classify unknown interpreter stdin as inert literal data', async () => {
  const result = await analyzeShellStructure("python - <<'PY'\nimport os\nos.system('halt')\nPY", {
    cwd,
    shellDialect: 'bash',
    source: { kind: 'provider_structured', complete: true },
  });
  assert.equal(result.status, 'unsupported');
  assert.ok(result.diagnostics.some((diagnostic) => diagnostic.code === 'unknown_stdin_semantics'));
});

test('preserves heredoc fd and rejects ambiguous consumer association', async () => {
  const fd = await analyzeShellStructure('cat 3<<EOF\ndata\nEOF', {
    cwd,
    shellDialect: 'bash',
    source: { kind: 'provider_structured', complete: true },
  });
  assert.equal(fd.status, 'complete');
  assert.equal(fd.inputs[0].fd, 3);

  const ambiguous = await analyzeShellStructure('{ cat; } <<EOF\ndata\nEOF', {
    cwd,
    shellDialect: 'bash',
    source: { kind: 'provider_structured', complete: true },
  });
  assert.notEqual(ambiguous.status, 'complete');
  assert.ok(ambiguous.diagnostics.some((diagnostic) => diagnostic.code === 'ambiguous_input_consumer'));
});

test('resets the parser after cancellation before analyzing a different source', async () => {
  const cancelled = await analyzeShellStructure('echo x '.repeat(2_000), {
    cwd,
    shellDialect: 'bash',
    source: { kind: 'provider_structured', complete: true },
    limits: { maxParseMs: -1 },
  });
  assert.equal(cancelled.status, 'unsupported');
  assert.ok(cancelled.diagnostics.some((diagnostic) => diagnostic.code === 'parse_timeout'));

  const next = await analyzeShellStructure('halt', {
    cwd,
    shellDialect: 'bash',
    source: { kind: 'provider_structured', complete: true },
  });
  assert.equal(next.status, 'complete');
  assert.equal(next.actions[0].executable, 'halt');
});

test('analyzes sh -c source as a nested executable action', async () => {
  const result = await analyzeShellStructure("sh -c 'halt'", {
    cwd,
    shellDialect: 'bash',
    source: { kind: 'provider_structured', complete: true },
  });
  assert.equal(result.status, 'complete');
  assert.deepEqual(result.actions.map((action) => action.executable), ['sh', 'halt']);
});

test('requires review when shell stdin or script-file data flow is not proven', async () => {
  for (const command of [
    "sh <<< 'halt'",
    "cat <<'EOF' | sh\nhalt\nEOF",
    'bash /path/to/script',
  ]) {
    const result = await analyzeShellStructure(command, {
      cwd,
      shellDialect: 'bash',
      source: { kind: 'provider_structured', complete: true },
    });
    assert.notEqual(result.status, 'complete', command);
    assert.ok(result.diagnostics.length > 0, command);
  }
});

test('rejects dynamic, ANSI-C, and glob executable forms', async () => {
  for (const command of ['$cmd', "$'halt'", 'h?lt']) {
    const result = await analyzeShellStructure(command, {
      cwd,
      shellDialect: 'bash',
      source: { kind: 'provider_structured', complete: true },
    });
    assert.notEqual(result.status, 'complete', command);
  }
});

test('requires review for unmodeled code-loading commands and execution proxies', async () => {
  for (const command of [
    "eval 'halt'",
    'source script.sh',
    'xargs sh -c halt',
    'find . -exec sh -c halt \\;',
    "timeout -- bash -c 'halt'",
    'exec -a display-name halt',
  ]) {
    const result = await analyzeShellStructure(command, {
      cwd,
      shellDialect: 'bash',
      source: { kind: 'provider_structured', complete: true },
      limits: { maxParseMs: 500 },
    });
    assert.notEqual(result.status, 'complete', command);
  }
});

test('enforces apply_patch operation grammar and move association', async () => {
  const options = { cwd, projectRoot: cwd, shellDialect: 'bash', source: { kind: 'provider_structured', complete: true } };
  const valid = await analyzeShellStructure("apply_patch <<'PATCH'\n*** Begin Patch\n*** Add File: added.txt\n+hello\n*** Delete File: removed.txt\n*** Update File: old.txt\n*** Move to: new.txt\n@@\n-old\n+new\n*** End Patch\nPATCH", options);
  assert.equal(valid.status, 'complete');
  assert.deepEqual(valid.fileChanges.map(change => change.operation), ['add', 'delete', 'update', 'move_to']);
  assert.equal(valid.fileChanges.at(-1).target, path.resolve(cwd, 'new.txt'));

  for (const patch of [
    "*** Begin Patch\n*** Move to: new.txt\n*** End Patch",
    "*** Begin Patch\n*** Update File: old.txt\n*** Move to: a.txt\n*** Move to: b.txt\n*** End Patch",
    "*** Begin Patch\n*** Add File: added.txt\nnot-added\n*** End Patch",
    "*** Begin Patch\n*** Add File: added.txt\n+ok",
  ]) {
    const result = await analyzeShellStructure(`apply_patch <<'PATCH'\n${patch}\nPATCH`, options);
    assert.equal(result.status, 'unsupported', patch);
    assert.ok(result.diagnostics.some(diagnostic => diagnostic.code === 'patch_payload_malformed'), patch);
  }
});

test('rejects unproven patch environment and cwd identity', async () => {
  const options = { cwd, projectRoot: cwd, shellDialect: 'bash', source: { kind: 'provider_structured', complete: true } };
  for (const command of [
    "apply_patch <<'PATCH'\n*** Begin Patch\n*** Environment ID: remote\n*** Add File: x.txt\n+x\n*** End Patch\nPATCH",
    "cd /tmp && apply_patch <<'PATCH'\n*** Begin Patch\n*** Add File: x.txt\n+x\n*** End Patch\nPATCH",
    "env -C /tmp apply_patch <<'PATCH'\n*** Begin Patch\n*** Add File: x.txt\n+x\n*** End Patch\nPATCH",
    "apply_patch <<'PATCH'\n*** Begin Patch\n*** Add File: scheme://outside\n+x\n*** End Patch\nPATCH",
  ]) {
    const result = await analyzeShellStructure(command, options);
    assert.equal(result.status, 'unsupported', command);
  }
});
