'use strict';
// Shell command classifier. `src` = the Codex parse_command.rs test fn this case ports, or 'new'.
const test = require('node:test');
const assert = require('node:assert/strict');
const { classifyShellCommand, isExplorationCommand } = require('../lib/worker-display/classify-command');

const C = (target) => ({ action: 'command', target });
const R = (target) => ({ action: 'read', target });
const L = (target) => ({ action: 'list', target });
const S = (target, searchPath) => (searchPath === undefined ? { action: 'search', target } : { action: 'search', target, searchPath });

const CASES = [
  { src: 'git_status_is_unknown', cmd: 'git status', want: [C('git status')] },
  { src: 'supports_git_grep_and_ls_files', cmd: 'git grep TODO src', want: [S('TODO', 'src')] },
  { src: 'supports_git_grep_and_ls_files', cmd: 'git grep -l TODO src', want: [S('TODO', 'src')] },
  { src: 'supports_git_grep_and_ls_files', cmd: 'git ls-files', want: [L('git ls-files')] },
  { src: 'supports_git_grep_and_ls_files', cmd: 'git ls-files --exclude target src', want: [L('src')] },
  { src: 'handles_git_pipe_wc', cmd: 'bash -lc "git status | wc -l"', want: [C('git status')] },
  { src: 'bash_lc_redirect_not_quoted', cmd: 'bash -lc "echo foo > bar"', want: [C('echo foo > bar')] },
  { src: 'handles_complex_bash_command_head', cmd: "bash -lc 'rg --version && node -v && pnpm -v && rg --files | wc -l && rg --files | head -n 40'", exploration: false },
  { src: 'supports_searching_for_navigate_to_route', cmd: `bash -lc 'rg -n "navigate-to-route" -S'`, want: [S('navigate-to-route')] },
  { src: 'handles_complex_bash_command', cmd: `bash -lc 'rg -n "BUG|FIXME|TODO|XXX|HACK" -S | head -n 200'`, want: [S('BUG|FIXME|TODO|XXX|HACK')] },
  { src: 'supports_rg_files_with_path_and_pipe', cmd: "bash -lc 'rg --files webview/src | sed -n'", want: [L('webview')] },
  { src: 'supports_rg_files_then_head', cmd: "bash -lc 'rg --files | head -n 50'", want: [L('rg --files')] },
  { src: 'keeps_mutating_xargs_pipeline', cmd: "rg -l ExampleBindingController example-app/src/main/java | xargs perl -pi -e 's/Example/Example2/g'", exploration: false },
  { src: 'collapses_pipeline_with_helper_when_later_stage_is_unknown', cmd: 'rg --files | nl -ba | foo', exploration: false },
  { src: 'rg_files_with_matches_flags_are_search', cmd: 'rg -l TODO src', want: [S('TODO', 'src')] },
  { src: 'rg_files_with_matches_flags_are_search', cmd: 'rga -l TODO src', want: [S('TODO', 'src')] },
  { src: 'supports_cat', cmd: "bash -lc 'cat webview/README.md'", want: [R('README.md')] },
  { src: 'zsh_lc_supports_cat', cmd: "zsh -lc 'cat README.md'", want: [R('README.md')] },
  { src: 'supports_bat', cmd: 'bat --theme TwoDark README.md', want: [R('README.md')] },
  { src: 'supports_less', cmd: 'less -p TODO README.md', want: [R('README.md')] },
  { src: 'supports_more', cmd: 'more README.md', want: [R('README.md')] },
  { src: 'cd_then_cat_is_single_read', cmd: 'cd foo && cat foo.txt', want: [R('foo.txt')] },
  { src: 'cd_with_multiple_operands_uses_last', cmd: 'cd dir1 dir2 && cat foo.txt', want: [R('foo.txt')] },
  { src: 'bash_cd_then_bar_is_same_as_bar', cmd: "bash -lc 'cd foo && bar'", want: [C('bar')] },
  { src: 'supports_ls_with_pipe', cmd: `bash -lc "ls -la | sed -n '1,120p'"`, want: [L('ls -la')] },
  { src: 'supports_eza_exa_tree_du', cmd: 'tree -L 2 src/', want: [L('tree -L 2 src/')].map(() => L('src')) },
  { src: 'supports_head_n', cmd: "bash -lc 'head -n 50 Cargo.toml'", want: [R('Cargo.toml')] },
  { src: 'supports_head_file_only', cmd: 'head Cargo.toml', want: [R('Cargo.toml')] },
  { src: 'supports_cat_sed_n', cmd: "cat tui/Cargo.toml | sed -n '1,200p'", want: [R('Cargo.toml')] },
  { src: 'supports_tail_n_plus', cmd: 'tail -n +522 README.md', want: [R('README.md')] },
  { src: 'supports_tail_file_only', cmd: 'tail README.md', want: [R('README.md')] },
  { src: 'supports_npm_run_build_is_unknown', cmd: 'npm run build', want: [C('npm run build')] },
  { src: 'supports_grep_recursive_current_dir', cmd: 'grep -R CODEX_SANDBOX_ENV_VAR -n .', want: [S('CODEX_SANDBOX_ENV_VAR', '.')] },
  { src: 'supports_egrep_and_fgrep', cmd: 'egrep -R foo src', want: [S('foo', 'src')] },
  { src: 'grep_files_with_matches_flags_are_search', cmd: 'grep -l TODO src', want: [S('TODO', 'src')] },
  { src: 'supports_grep_query_with_slashes_not_shortened', cmd: 'rg -n "^src/foo" lib', want: [S('^src/foo', 'lib')] },
  { src: 'supports_cd_and_rg_files', cmd: 'cd codex-rs && rg --files', want: [L('rg --files')] },
  { src: 'supports_single_string_script_with_cd_and_pipe', cmd: `bash -lc "cd /tmp && rg --files | head -n 5"`, want: [L('rg --files')] },
  { src: 'python_without_file_walk_is_unknown', cmd: `bash -lc "python3 -c 'print(1)'"`, exploration: false },
  { src: 'keeps_mutating_sed_in_compound_command', cmd: "bash -lc \"sed -i 's/a/b/' f && cat f\"", exploration: false },
  { src: 'supports_nl_then_sed_reading', cmd: "nl -ba a.txt | sed -n '10,20p'", want: [R('a.txt')] },
  { src: 'supports_sed_n', cmd: "sed -n '2,200p' README.md", want: [R('README.md')] },
  { src: 'supports_awk_with_file', cmd: "awk '{print $1}' Cargo.toml", want: [R('Cargo.toml')] },
  { src: 'filters_out_printf', cmd: `printf "hi" && cat a.txt`, want: [R('a.txt')] },
  { src: 'strips_true_in_sequence', cmd: 'true && rg --files', want: [L('rg --files')] },
  { src: 'strips_true_inside_bash_lc', cmd: "bash -lc 'rg --files || true'", want: [L('rg --files')] },
  { src: 'shorten_path_on_windows', cmd: 'ls "C:\\foo\\bar\\src"', want: [L('bar')] },
  { src: 'head_with_no_space', cmd: 'head -n50 Cargo.toml', want: [R('Cargo.toml')] },
  { src: 'tail_with_no_space', cmd: 'tail -n+10 README.md', want: [R('README.md')] },
  { src: 'grep_with_query_and_path', cmd: 'grep -R TODO src', want: [S('TODO', 'src')] },
  { src: 'supports_ag_ack_pt_rga', cmd: 'ag TODO src', want: [S('TODO', 'src')] },
  { src: 'rg_with_equals_style_flags', cmd: 'rg --colors=never -n foo src', want: [S('foo', 'src')] },
  { src: 'drop_trailing_nl_in_pipeline', cmd: 'rg --files | nl -ba', want: [L('rg --files')] },
  { src: 'ls_with_time_style_and_path', cmd: 'ls --time-style=long-iso ./dist', want: [L('.')] },
  { src: 'fd_file_finder_variants', cmd: 'fd -t f src/', want: [L('src')] },
  { src: 'find_basic_name_filter', cmd: 'find . -name "*.rs"', want: [S('*.rs', '.')] },
  { src: 'find_type_only_path', cmd: 'find src -type f', want: [L('src')] },
  { src: 'bin_bash_lc_sed', cmd: "/bin/bash -lc 'sed -n 1,10p a.txt'", want: [R('a.txt')] },
  // new cases (brief acceptance criteria + deviations)
  { src: 'new', cmd: 'PATH="/x/bin:$PATH" node bin/run.js', want: [C('node bin/run.js')].map(() => C('PATH="/x/bin:$PATH" node bin/run.js')) },
  { src: 'new', cmd: 'grep -rn "isDegraded" /a/b/memda --include="*.js" 2>/dev/null | head -20', want: [S('isDegraded', 'memda')] },
  { src: 'new', cmd: 'ls -la /a/docs/x.html && wc -l /a/docs/x.html', want: [L('x.html')] },
  { src: 'new', cmd: "bash -lc 'cat notes.txt'", want: [R('notes.txt')] },
  { src: 'new', cmd: 'cd /repo && rg --files src', want: [L('src')] },
  { src: 'new', cmd: "sed -i 's/a/b/' f", want: [C("sed -i 's/a/b/' f")] },
  { src: 'new', cmd: 'find . -name x -exec rm {} \\;', want: [C('find . -name x -exec rm {} \\;')] },
  { src: 'new', cmd: 'echo "unbalanced', want: [C('echo "unbalanced')] },
  { src: 'new', cmd: 'FOO=bar cat a.txt 2>&1', want: [R('a.txt')] },
  { src: 'new', cmd: 'cat a.txt | grep -v foo', want: [R('a.txt')] },
  { src: 'new', cmd: 'cat a.txt > out.txt', exploration: false },
  { src: 'new', cmd: 'ls $(pwd)', exploration: false },
  { src: 'new', cmd: 'grep -e foo -r lib', want: [S('foo', 'lib')] },
  { src: 'new', cmd: "grep 'a && b' f.txt", want: [S('a && b', 'f.txt')] },
];

for (const c of CASES) {
  test(`classify [${c.src}] ${c.cmd}`, () => {
    const got = classifyShellCommand(c.cmd);
    if (c.want) assert.deepEqual(got, c.want);
    if (c.exploration !== undefined) assert.equal(isExplorationCommand(c.cmd), c.exploration);
  });
}

test('table has >= 30 cases, >= 20 ported from Rust', () => {
  assert.ok(CASES.length >= 30);
  assert.ok(CASES.filter((c) => c.src !== 'new').length >= 20);
});

test('exploration verdicts', () => {
  assert.equal(isExplorationCommand('cat a.txt && ls'), true);
  assert.equal(isExplorationCommand('cat a.txt && npm test'), false);
  assert.equal(isExplorationCommand('ls -la /a/docs/x.html && wc -l /a/docs/x.html'), true);
  assert.equal(isExplorationCommand(''), false);
});

test('never throws on hostile input', () => {
  for (const s of ['', ' ', '"', "'", '\\', '$(', '`', '&', '| |', '&& ||', ';;', '>', '2>', 'bash -c', 'bash -lc "', null, undefined, 42, 'a\u0000b', 'cat \'x', '(((']) {
    assert.doesNotThrow(() => classifyShellCommand(s));
    assert.ok(Array.isArray(classifyShellCommand(s)) && classifyShellCommand(s).length >= 1);
  }
});

// ---- Worker event normalizer ----
const { createNormalizerState, normalizeClaudeRecord, normalizeCodexRecord, normalizeNonJsonLine } = require('../lib/worker-display/normalize');

test('claude-code bracket line becomes one notice', () => {
  const [e] = normalizeNonJsonLine(createNormalizerState(), '[claude-code:rate_limited] {"a":"x","n":1,"b":"y"}');
  assert.equal(e.text, 'claude-code: rate_limited x y');
  assert.deepEqual(normalizeNonJsonLine(createNormalizerState(), '  '), []);
});

test('unknown and malformed records never throw', () => {
  const state = createNormalizerState();
  assert.deepEqual(normalizeClaudeRecord(state, { type: 'brand_new' }), []);
  assert.deepEqual(normalizeCodexRecord(state, { type: 'brand.new' }), []);
  assert.equal(state.unknownTypes.brand_new, 1);
  assert.equal(state.unknownTypes['brand.new'], 1);
  for (const bad of [null, undefined, 42, 'x', [], {}, { type: 'assistant', message: { content: 'x' } }, { type: 'user', message: { content: [null, { type: 'tool_result' }] } },
    { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't9', content: 5 }] }, tool_use_result: null }]) {
    assert.doesNotThrow(() => normalizeClaudeRecord(createNormalizerState(), bad));
    assert.doesNotThrow(() => normalizeCodexRecord(createNormalizerState(), bad));
  }
  assert.doesNotThrow(() => normalizeCodexRecord(createNormalizerState(), { type: 'item.completed', item: null }));
});

test('control sequences never reach entry strings', () => {
  const evil = 'a\x1b]8;;http://x\x07link\x1b[2Jb\x9bc\x07';
  const state = createNormalizerState();
  const all = [
    ...normalizeClaudeRecord(state, { type: 'assistant', message: { id: 'm1', content: [{ type: 'tool_use', id: 't1', name: 'Bash', input: { command: `echo ${evil}` } }, { type: 'text', text: evil }] } }),
    ...normalizeClaudeRecord(state, { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't1', is_error: true, content: evil }] }, tool_use_result: `Error: Exit code 3\n${evil}` }),
    ...normalizeCodexRecord(state, { type: 'item.completed', item: { id: 'c1', type: 'command_execution', command: `echo ${evil}`, aggregated_output: evil, exit_code: 0, status: 'completed' } }),
    ...normalizeNonJsonLine(state, evil),
  ];
  assert.ok(all.length >= 4);
  assert.doesNotMatch(JSON.stringify(all), /\\u001b|\\u009b|\\u0007/);
});

/* ---------------------------- ANSI renderer ---------------------------- */

const { createRenderState, renderEntries } = require('../lib/worker-display/render-ansi');
const { formatWorkerTerminalOutput, flushWorkerTerminalOutput } = require('../lib/worker-terminal-output');

const TOKENS = [['\x1b[0m', '{/}'], ['\x1b[1m', '{bold}'], ['\x1b[2m', '{dim}'], ['\x1b[31m', '{red}'], ['\x1b[32m', '{green}'], ['\x1b[33m', '{yellow}'], ['\x1b[36m', '{cyan}']];
const tokenize = (s) => TOKENS.reduce((acc, [raw, tok]) => acc.split(raw).join(tok), s);
const SGR_RE = /\x1b\[(?:0|1|2|31|32|33|36)m/g;

function renderRecords(agent, records) {
  const session = { agentRole: 'worker', _workerAgent: agent };
  return formatWorkerTerminalOutput(session, records.map((r) => `${JSON.stringify(r)}\n`).join('')).replace(/\r\n/g, '\n');
}

test('escape safety: hostile provider strings never add escapes beyond the seven SGR sequences', () => {
  const evil = 'a\x1b]8;;http://x\x07link\x1b[2Jb\x9bc\x07d';
  const claude = renderRecords('claude', [
    { type: 'system', subtype: 'init', model: evil, cwd: `/w/${evil}`, session_id: evil },
    { type: 'assistant', message: { id: 'e1', content: [{ type: 'text', text: evil }, { type: 'tool_use', id: 't1', name: `Bash${evil}`, input: { command: `echo ${evil}` } }] } },
    { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't1', is_error: true, content: evil }] }, tool_use_result: `Error: Exit code 3\n${evil}` },
    { type: 'assistant', message: { id: 'e2', content: [{ type: 'tool_use', id: 't2', name: 'Edit', input: { file_path: `/w/${evil}` } }] } },
    { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't2', content: 'ok' }] }, tool_use_result: { filePath: `/w/${evil}`, structuredPatch: [{ lines: [`+${evil}`, `-${evil}`] }] } },
    { type: 'assistant', message: { id: 'e3', content: [{ type: 'tool_use', id: 't3', name: 'Read', input: { file_path: `/w/${evil}` } }] } },
    { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't3', content: 'x' }] } },
    { type: 'result', subtype: evil, is_error: true, result: evil },
  ]);
  const codex = renderRecords('codex', [
    { type: 'item.completed', item: { id: 'c1', type: 'command_execution', command: `echo ${evil}`, aggregated_output: evil, exit_code: 2, status: 'failed' } },
    { type: 'item.completed', item: { id: 'c2', type: 'file_change', status: 'completed', changes: [{ path: `/w/${evil}`, kind: 'update' }] } },
    { type: 'turn.failed', error: { message: evil } },
  ]);
  for (const out of [claude, codex]) {
    assert.ok(out.length > 40);
    const stripped = out.replace(SGR_RE, '');
    assert.doesNotMatch(stripped, /\x1b|\x9b|\x07/);
  }
});

test('screenshot-shaped exploration renders ONE Explored header with <= 8 rows', () => {
  const use = (id, name, input) => ({ type: 'assistant', message: { id: `m-${id}`, content: [{ type: 'tool_use', id, name, input }] } });
  const ok = (id, tur) => ({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: id, content: 'x' }] }, tool_use_result: tur });
  const bash = { stdout: 'x', stderr: '' };
  const records = [
    use('a', 'Read', { file_path: '/w/brief.md' }), ok('a'),
    use('b', 'Bash', { command: 'grep -n isDegraded api-memda.js | head -50' }), ok('b', bash),
    use('c', 'Bash', { command: 'grep -rn isDegraded memda --include="*.js" | grep -v node_modules' }), ok('c', bash),
    use('d', 'Read', { file_path: '/w/api-memda.js' }), ok('d'),
    use('e', 'Read', { file_path: '/w/brain-service.js' }), ok('e'),
    use('f', 'Read', { file_path: '/w/brain-owner-worker-client.js' }), ok('f'),
    use('g', 'Bash', { command: 'ls -la a.html && wc -l a.html' }), ok('g', bash),
    use('h', 'Read', { file_path: '/w/a.html' }), ok('h'),
  ];
  const out = tokenize(renderRecords('claude', records)).trimEnd();
  const lines = out.split('\n');
  assert.equal(lines.filter((l) => l.includes('• Explored')).length, 1);
  assert.equal(lines.length - 1, lines.filter((l) => /^(\{dim\}  └ \{\/\}|    )/.test(l)).length, 'every other line is a row');
  assert.ok(lines.length - 1 <= 8, `rows: ${lines.length - 1}`);
  assert.match(out, /\{cyan\}Read\{\/\} api-memda\.js, brain-service\.js, brain-owner-worker-client\.js/, 'consecutive reads merge');
  assert.ok(!/• Ran/.test(out), 'ls && wc is exploration, not a Ran cell');
});

test('failing Bash shows red (exit 2) and its first stderr line; no-match grep shows (no matches)', () => {
  const out = tokenize(renderRecords('claude', [
    { type: 'assistant', message: { id: 'f1', content: [{ type: 'tool_use', id: 'x1', name: 'Bash', input: { command: 'make build' } }, { type: 'tool_use', id: 'x2', name: 'Bash', input: { command: 'grep -rn zzz .' } }] } },
    { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'x1', is_error: true, content: 'Exit code 2\nmake: *** No rule\nsecond' }] }, tool_use_result: 'Error: Exit code 2\nmake: *** No rule\nsecond' },
    { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'x2', content: '' }] }, tool_use_result: { stdout: '', stderr: '', returnCodeInterpretation: 'No matches found' } },
  ]));
  assert.match(out, /\{red\}•\{\/\} \{bold\}Ran\{\/\} make build\{red\} \(exit 2\)\{\/\}/);
  assert.match(out, /\{dim\}  └ make: \*\*\* No rule\{\/\}/);
  assert.match(out, /Search\{\/\} zzz \{dim\}in\{\/\} \.\{dim\} \(no matches\)\{\/\}/);
});

test('non-worker bytes pass through untouched', () => {
  const data = '\x1b[31mplain\x1b[0m {"type":"assistant"}\r\n';
  assert.equal(formatWorkerTerminalOutput({ agentRole: 'user' }, data), data);
});

test('volume: 5,000 records render and keep bounded state', (t) => {
  // A synthetic stream of assistant tool_use / tool_result pairs in the shapes the normalizer reads,
  // so the bounded-state guarantee is exercised without a captured fixture.
  const records = [];
  for (let i = 0; records.length < 5000; i += 1) {
    records.push(JSON.stringify({ type: 'assistant', message: { id: `m-${i}`, content: [{ type: 'tool_use', id: `t-${i}`, name: 'Bash', input: { command: `echo sample-${i}` } }] } }));
    records.push(JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: `t-${i}`, content: 'ok' }] }, tool_use_result: { stdout: 'ok', stderr: '' } }));
  }
  const session = { agentRole: 'worker', _workerAgent: 'claude' };
  const { performance } = require('node:perf_hooks');
  // Timing is reported, never asserted (measured 36-60 ms on an idle host).
  const t0 = performance.now();
  const out = formatWorkerTerminalOutput(session, `${records.join('\n')}\n`);
  t.diagnostic(`5000 records in ${(performance.now() - t0).toFixed(1)} ms, ${out.length} output chars`);
  assert.ok(out.length > 1000);
  const st = session._workerTerminalOutputState;
  for (const [k, v] of Object.entries(st.normalizer)) {
    const size = v instanceof Map || v instanceof Set ? v.size : (v && typeof v === 'object' ? Object.keys(v).length : 0);
    assert.ok(size <= 1024, `${k} holds ${size}`);
  }
});

test('running line is skipped when the completion is in the same batch, shown when it arrives in a later call', () => {
  const started = `${JSON.stringify({ type: 'item.started', item: { id: 'r1', type: 'command_execution', command: 'make all', status: 'in_progress' } })}\n`;
  const done = `${JSON.stringify({ type: 'item.completed', item: { id: 'r1', type: 'command_execution', command: 'make all', aggregated_output: 'ok', exit_code: 0, status: 'completed' } })}\n`;
  const same = tokenize(formatWorkerTerminalOutput({ agentRole: 'worker', _workerAgent: 'codex' }, started + done));
  assert.doesNotMatch(same, /Running/);
  assert.match(same, /• Ran\{\/\} make all/);
  const session = { agentRole: 'worker', _workerAgent: 'codex' };
  const first = tokenize(formatWorkerTerminalOutput(session, started));
  assert.match(first, /\{dim\}• Running make all\{\/\}/);
  assert.match(tokenize(formatWorkerTerminalOutput(session, done)), /• Ran\{\/\} make all/);
});

test('session.cwd seeds relative Edited paths; a session entry cwd overrides it', () => {
  const edit = { kind: 'tool', id: 'e', parentId: '', tool: { name: 'file_change', action: 'edit', status: 'success', target: '/home/user/work/src/a.js' } };
  assert.match(renderEntries(createRenderState({ cwd: '/home/user/work' }), [edit]), /Edited\x1b\[0m src\/a\.js/);
  const rs = createRenderState({ cwd: '/other' });
  assert.match(renderEntries(rs, [{ kind: 'session', id: '', parentId: '', cwd: '/home/user/work', sessionId: 'abcdefghij' }, edit]), /Edited\x1b\[0m src\/a\.js/);
});

// The display gate keys on the launch env, which exists at session construction, not on
// `agentRole`, which is stamped after createSession resolves.
const { isWorkerDisplaySession, workerAgentOf } = require('../lib/worker-terminal-output');

test('a session known only by _launchEnvOverrides.CTM_WORKER_AGENT=claude is formatted', () => {
  const line = `${JSON.stringify({ type: 'assistant', message: { id: 'm1', role: 'assistant', content: [{ type: 'text', text: 'hello from claude' }] } })}\n`;
  const out = formatWorkerTerminalOutput({ _launchEnvOverrides: { CTM_WORKER_AGENT: 'claude' } }, line);
  assert.match(out, /•/);
  assert.match(out, /hello from claude/);
  assert.doesNotMatch(out, /\{"type"/);
});

test('a session known only by _launchEnvOverrides.CTM_WORKER_AGENT=codex is formatted by the Codex normalizer', () => {
  const line = `${JSON.stringify({ type: 'item.completed', item: { id: 'i1', type: 'agent_message', text: 'hello from codex' } })}\n`;
  const out = formatWorkerTerminalOutput({ _launchEnvOverrides: { CTM_WORKER_AGENT: 'codex' } }, line);
  assert.match(out, /•/);
  assert.match(out, /hello from codex/);
  assert.doesNotMatch(out, /\{"type"/);
});

test('non-worker and unknown-agent sessions pass through; flush honours the same gate', () => {
  const d = '{"type":"assistant"}\n';
  assert.equal(formatWorkerTerminalOutput({ agentRole: 'user' }, d), d);
  assert.equal(formatWorkerTerminalOutput({ _launchEnvOverrides: { CTM_WORKER_AGENT: 'gemini' } }, d), d);
  assert.equal(flushWorkerTerminalOutput({ _launchEnvOverrides: { CTM_WORKER_AGENT: 'gemini' } }), '');
  assert.equal(isWorkerDisplaySession({ agentRole: 'worker' }), true);
  assert.equal(isWorkerDisplaySession({ env: { CTM_WORKER_AGENT: 'codex' } }), true);
  assert.equal(isWorkerDisplaySession(null), false);
  assert.equal(workerAgentOf({ _workerAgent: 'claude', env: { CTM_WORKER_AGENT: 'codex' } }), 'claude');
});
