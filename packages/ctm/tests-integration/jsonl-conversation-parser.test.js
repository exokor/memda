// Regression coverage for the JSONL conversation parser after it was extracted
// VERBATIM from server.js into lib/jsonl-conversation-parser.js (so the read
// pool can parse transcripts with identical logic). These assertions pin the
// observable behavior the Conversation tab + #review= page depend on; if the
// extraction had drifted, they would fail. (Render parity is also covered by
// the rendering scenario specs.)

'use strict';

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  _jsonlContentText,
  _isClaudeSubagentJsonlPath,
  _parseJsonlIntoMessages,
  parseSessionFiles,
} = require('../lib/jsonl-conversation-parser');

const line = (obj) => JSON.stringify(obj);

test('_jsonlContentText: string passthrough, array text+image, non-array empty', () => {
  assert.equal(_jsonlContentText('plain'), 'plain');
  assert.equal(_jsonlContentText(null), '');
  assert.equal(_jsonlContentText(42), '');
  assert.equal(
    _jsonlContentText([
      { type: 'text', text: 'a' },
      { type: 'image' },
      { type: 'input_text', text: 'b' },
      { type: 'image_ref' },
    ]),
    'a\n[Image #1]\nb\n[Image #2]'
  );
});

test('_isClaudeSubagentJsonlPath: detects /subagents/ in path (incl. backslashes)', () => {
  assert.equal(_isClaudeSubagentJsonlPath('/home/x/subagents/a.jsonl'), true);
  assert.equal(_isClaudeSubagentJsonlPath('C:\\u\\subagents\\a.jsonl'), true);
  assert.equal(_isClaudeSubagentJsonlPath('/home/x/projects/a.jsonl'), false);
  assert.equal(_isClaudeSubagentJsonlPath(''), false);
});

test('user + assistant messages parse with source tagging (structured: tool_use splits out)', () => {
  const msgs = [];
  const content = [
    line({ type: 'user', message: { role: 'user', content: 'hello' }, timestamp: 't1' }),
    line({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'hi' }, { type: 'tool_use', name: 'Bash', id: 'toolu_1', input: { command: 'ls' } }] }, timestamp: 't2', parentUuid: 'p1' }),
  ].join('\n');
  _parseJsonlIntoMessages(content, msgs, { sourceFile: '/x/y.jsonl' });
  assert.equal(msgs.length, 3);
  assert.deepEqual(msgs[0], {
    role: 'user',
    text: 'hello',
    // Provenance is stamped once, at parse, and rides the row.
    provenance: 'human',
    metadata: { provenance: 'human', provenanceReason: 'default', provenanceFrom: null },
    timestamp: 't1',
    _sourceFile: path.resolve('/x/y.jsonl'),
    _sourceLine: 0,
  });
  // Block order preserved: text first, then the tool_use as its own row
  assert.equal(msgs[1].role, 'assistant');
  assert.equal(msgs[1].text, 'hi');
  // parentUuid is surfaced (not the internal _parent) so the stream-tail merge can dedup
  // a live-ring streaming partial against the cached finalized turn.
  assert.equal(msgs[1].parentUuid, 'p1');
  assert.equal(msgs[2].role, 'system');
  assert.equal(msgs[2].text, '[Tool: Bash]');
  assert.equal(msgs[2].metadata.kind, 'tool_call');
  assert.equal(msgs[2].metadata.callId, 'toolu_1');
  assert.equal(msgs[2].parentUuid, undefined, 'tool rows never carry parentUuid');
});

test('kill switch CTM_STRUCTURED_CAPTURE=0 keeps the legacy inline [Tool: name] shape', () => {
  const prev = process.env.CTM_STRUCTURED_CAPTURE;
  try {
    process.env.CTM_STRUCTURED_CAPTURE = '0';
    const msgs = [];
    _parseJsonlIntoMessages(line({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'hi' }, { type: 'tool_use', name: 'Bash' }] }, timestamp: 't2', parentUuid: 'p1' }), msgs, {});
    assert.equal(msgs.length, 1);
    assert.equal(msgs[0].text, 'hi\n[Tool: Bash]');
  } finally {
    if (prev === undefined) delete process.env.CTM_STRUCTURED_CAPTURE;
    else process.env.CTM_STRUCTURED_CAPTURE = prev;
  }
});

test('thinking blocks become reasoning rows in block order, usage/model land on the assistant text', () => {
  const msgs = [];
  _parseJsonlIntoMessages(line({
    type: 'assistant', timestamp: 't1', parentUuid: 'p1',
    message: {
      role: 'assistant',
      model: 'claude-fable-5',
      usage: { input_tokens: 100, output_tokens: 25, cache_read_input_tokens: 9000, service_tier: 'x' },
      content: [
        { type: 'thinking', thinking: 'Let me reason about this.' },
        { type: 'text', text: 'Here is the answer.' },
        { type: 'tool_use', name: 'Edit', id: 'toolu_2', input: { file_path: '/a.js' } },
      ],
    },
  }), msgs, {});
  assert.deepEqual(msgs.map(m => [m.role, m.metadata?.kind || null]), [
    ['system', 'reasoning'],
    ['assistant', null],
    ['system', 'tool_call'],
  ]);
  assert.equal(msgs[0].text, '[Reasoning]\nLet me reason about this.');
  assert.deepEqual(msgs[1].metadata.usage, { input_tokens: 100, output_tokens: 25, cache_read_input_tokens: 9000 });
  assert.equal(msgs[1].metadata.model, 'claude-fable-5');
});

test('tool_result blocks become per-block structured rows enriched from toolUseResult', () => {
  const msgs = [];
  _parseJsonlIntoMessages(line({
    type: 'user', timestamp: 't3',
    message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_2', content: 'edited ok' }] },
    toolUseResult: {
      filePath: '/a.js',
      durationMs: 321,
      structuredPatch: [{ oldStart: 1, oldLines: 1, newStart: 1, newLines: 1, lines: ['-a', '+b'] }],
    },
  }), msgs, {});
  assert.equal(msgs.length, 1);
  assert.equal(msgs[0].role, 'system');
  assert.equal(msgs[0].metadata.kind, 'tool_result');
  assert.equal(msgs[0].metadata.callId, 'toolu_2');
  assert.equal(msgs[0].metadata.filePath, '/a.js');
  assert.equal(msgs[0].metadata.durationMs, 321);
  assert.equal(msgs[0].metadata.structuredPatch.length, 1);
  assert.match(msgs[0].text, /edited ok/);
});

test('isCompactSummary user entries become compact_summary rows, not prompts', () => {
  const msgs = [];
  _parseJsonlIntoMessages(line({
    type: 'user', timestamp: 't4', isCompactSummary: true, isVisibleInTranscriptOnly: true,
    message: { role: 'user', content: 'This session is being continued from a previous conversation…' },
  }), msgs, {});
  assert.equal(msgs.length, 1);
  assert.equal(msgs[0].role, 'system');
  assert.equal(msgs[0].metadata.kind, 'compact_summary');
});

test('streamed re-emission of the same parentUuid replaces the whole contiguous run', () => {
  const msgs = [];
  const partial = { type: 'assistant', timestamp: 't1', parentUuid: 'p1', message: { role: 'assistant', content: [{ type: 'text', text: 'partial' }] } };
  const full = { type: 'assistant', timestamp: 't2', parentUuid: 'p1', message: { role: 'assistant', content: [{ type: 'text', text: 'partial plus more' }, { type: 'tool_use', name: 'Bash', id: 'toolu_3', input: {} }] } };
  _parseJsonlIntoMessages([line(partial), line(full)].join('\n'), msgs, {});
  assert.deepEqual(msgs.map(m => m.text), ['partial plus more', '[Tool: Bash]']);
});

test('run replace never splices away an interleaved non-assistant entry', () => {
  const msgs = [];
  const a1 = { type: 'assistant', timestamp: 't1', parentUuid: 'p1', message: { role: 'assistant', content: [{ type: 'text', text: 'first' }] } };
  const interleaved = { type: 'user', timestamp: 't2', message: { role: 'user', content: 'interrupt' } };
  const a2 = { type: 'assistant', timestamp: 't3', parentUuid: 'p1', message: { role: 'assistant', content: [{ type: 'text', text: 'second' }] } };
  _parseJsonlIntoMessages([line(a1), line(interleaved), line(a2)].join('\n'), msgs, {});
  assert.deepEqual(msgs.map(m => m.text), ['first', 'interrupt', 'second']);
});

test('incremental assistant messages dedupe on parentUuid (keep latest)', () => {
  const msgs = [];
  const content = [
    line({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'partial' }] }, timestamp: 't1', parentUuid: 'p1' }),
    line({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'partial more' }] }, timestamp: 't2', parentUuid: 'p1' }),
  ].join('\n');
  _parseJsonlIntoMessages(content, msgs, {});
  assert.equal(msgs.length, 1, 'same parentUuid collapses to one message');
  assert.equal(msgs[0].text, 'partial more');
});

// A tool result is still a system
// row, but a task notification is a USER row typed by provenance — it is
// content the reader should see, nested in the turn it interrupted, not a
// synthetic system row and not a drop.
test('tool results stay system; task notifications become provenance-typed user rows', () => {
  const msgs = [];
  const content = [
    line({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', content: 'out' }, { type: 'text', text: 'result body' }] }, timestamp: 't1' }),
    line({ type: 'user', message: { role: 'user', content: '<task-notification>done</task-notification>' }, timestamp: 't2' }),
  ].join('\n');
  _parseJsonlIntoMessages(content, msgs, {});
  assert.equal(msgs.length, 2);
  assert.equal(msgs[0].role, 'system');
  assert.equal(msgs[0].provenance, undefined, 'a tool result never carries a provenance');
  assert.equal(msgs[1].role, 'user');
  assert.equal(msgs[1].provenance, 'task_notification');
});

test('system-reminder is stripped from real user messages', () => {
  const msgs = [];
  const content = line({ type: 'user', message: { role: 'user', content: 'real text<system-reminder>noise</system-reminder>' }, timestamp: 't1' });
  _parseJsonlIntoMessages(content, msgs, {});
  assert.equal(msgs.length, 1);
  assert.equal(msgs[0].role, 'user');
  assert.equal(msgs[0].text, 'real text');
});

test('memda provider + memda_part entries parse', () => {
  const msgs = [];
  const content = [
    line({ type: 'user', provider: 'memda', content: 'memda question', timestamp: 't1' }),
    line({ type: 'assistant', provider: 'memda', content: 'memda answer', timestamp: 't2' }),
    line({ type: 'memda_part', partType: 'tool_call', data: { name: 'search' }, timestamp: 't3' }),
    line({ type: 'memda_part', partType: 'error', data: { message: 'boom' }, timestamp: 't4' }),
  ].join('\n');
  _parseJsonlIntoMessages(content, msgs, {});
  assert.equal(msgs.length, 4);
  assert.deepEqual(msgs.map(m => m.role), ['user', 'assistant', 'system', 'system']);
  assert.equal(msgs[2].text, '[Tool: search]');
  assert.equal(msgs[3].text, '[Memda error] boom');
});

// A subagent prompt keeps role 'user' and is typed by
// provenance 'subagent'. Rewriting it to role system is what made it look like
// a turn start in one reader and vanish in another.
test('subagent source path keeps role user, typed provenance subagent, and tags metadata', () => {
  const msgs = [];
  const content = line({ type: 'user', message: { role: 'user', content: 'subagent prompt' }, timestamp: 't1' });
  _parseJsonlIntoMessages(content, msgs, { sourceFile: '/x/subagents/s.jsonl' });
  assert.equal(msgs.length, 1);
  assert.equal(msgs[0].role, 'user');
  assert.equal(msgs[0].provenance, 'subagent');
  assert.equal(msgs[0].metadata.sourceKind, 'subagent');
  assert.equal(msgs[0].metadata.promptKind, 'subagent');
  assert.equal(msgs[0].roleLabel, 'Subagent prompt');
});

test('subagent files attach metadata.subagent from the sibling meta.json (exact Task linkage)', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'subagent-meta-'));
  try {
    const agentFile = path.join(dir, 'subagents', 'agent-abc123.jsonl');
    fs.mkdirSync(path.dirname(agentFile), { recursive: true });
    fs.writeFileSync(agentFile + '', line({ type: 'user', slug: 'explore-repo', message: { role: 'user', content: 'Explore the repo' }, timestamp: 't1' }));
    fs.writeFileSync(path.join(dir, 'subagents', 'agent-abc123.meta.json'),
      JSON.stringify({ agentType: 'Explore', description: 'Map the codebase', toolUseId: 'toolu_task_1' }));

    const msgs = [];
    _parseJsonlIntoMessages(fs.readFileSync(agentFile, 'utf8'), msgs, { sourceFile: agentFile });
    assert.equal(msgs.length, 1);
    assert.equal(msgs[0].role, 'user');
    assert.equal(msgs[0].provenance, 'subagent');
    assert.equal(msgs[0].metadata.sourceKind, 'subagent');
    assert.deepEqual(msgs[0].metadata.subagent, {
      id: 'abc123',
      slug: 'explore-repo',
      agentType: 'Explore',
      description: 'Map the codebase',
      parentToolUseId: 'toolu_task_1',
    });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('subagent files without meta.json still get the id from the filename', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'subagent-nometa-'));
  try {
    const agentFile = path.join(dir, 'subagents', 'agent-xyz789.jsonl');
    fs.mkdirSync(path.dirname(agentFile), { recursive: true });
    fs.writeFileSync(agentFile, line({ type: 'user', message: { role: 'user', content: 'prompt' }, timestamp: 't1' }));
    const msgs = [];
    _parseJsonlIntoMessages(fs.readFileSync(agentFile, 'utf8'), msgs, { sourceFile: agentFile });
    assert.equal(msgs[0].metadata.subagent.id, 'xyz789');
    assert.equal(msgs[0].metadata.subagent.parentToolUseId, '');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('inline isSidechain entries stay user rows tagged with metadata.subagent', () => {
  const msgs = [];
  _parseJsonlIntoMessages(line({
    type: 'user', isSidechain: true, agentId: 'agent-77', slug: 'side-fix',
    message: { role: 'user', content: 'sidechain prompt' }, timestamp: 't1',
  }), msgs, {});
  assert.equal(msgs.length, 1);
  assert.equal(msgs[0].role, 'user');
  assert.equal(msgs[0].provenance, 'subagent');
  assert.equal(msgs[0].metadata.sourceKind, 'subagent');
  assert.equal(msgs[0].metadata.subagent.id, 'agent-77');
  assert.equal(msgs[0].metadata.subagent.slug, 'side-fix');
});

test('Task tool_use rows surface taskAgentType/taskDescription for nesting', () => {
  const msgs = [];
  _parseJsonlIntoMessages(line({
    type: 'assistant', timestamp: 't1', parentUuid: 'p1',
    message: {
      role: 'assistant',
      content: [{ type: 'tool_use', name: 'Task', id: 'toolu_task_1', input: { subagent_type: 'Explore', description: 'Map the codebase', prompt: 'go' } }],
    },
  }), msgs, {});
  assert.equal(msgs.length, 1);
  assert.equal(msgs[0].metadata.kind, 'tool_call');
  assert.equal(msgs[0].metadata.tool, 'Task');
  assert.equal(msgs[0].metadata.callId, 'toolu_task_1');
  assert.equal(msgs[0].metadata.taskAgentType, 'Explore');
  assert.equal(msgs[0].metadata.taskDescription, 'Map the codebase');
});

test('malformed lines are skipped without throwing', () => {
  const msgs = [];
  const content = ['{not json', '', line({ type: 'user', message: { role: 'user', content: 'ok' }, timestamp: 't1' })].join('\n');
  assert.doesNotThrow(() => _parseJsonlIntoMessages(content, msgs, {}));
  assert.equal(msgs.length, 1);
  assert.equal(msgs[0].text, 'ok');
});

// parseSessionFiles — the extracted multi-file read+parse loop. This
// is the body the read pool runs, so its output must match the old inline loop.
function withTmpFiles(files, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'psf-test-'));
  try {
    const paths = files.map(({ name, lines, mtimeOffsetMs = 0 }) => {
      const fp = path.join(dir, name);
      fs.writeFileSync(fp, lines.join('\n'));
      if (mtimeOffsetMs) { const t = new Date(Date.now() + mtimeOffsetMs); fs.utimesSync(fp, t, t); }
      return fp;
    });
    return fn(paths, dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('parseSessionFiles: combines files chronologically and returns metadata', () => {
  withTmpFiles([
    { name: 'a.jsonl', lines: [line({ type: 'user', message: { role: 'user', content: 'first' }, timestamp: '2026-01-01T00:00:00Z' })] },
    { name: 'b.jsonl', lines: [line({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'reply' }] }, timestamp: '2026-01-01T00:01:00Z', parentUuid: 'p' })] },
  ], (paths) => {
    const r = parseSessionFiles(paths, {});
    assert.equal(r.totalFiles, 2);
    assert.equal(r.partialLoad, false);
    assert.equal(r.codexParsedFiles.length, 0);
    assert.deepEqual(r.messages.map(m => [m.role, m.text]), [['user', 'first'], ['assistant', 'reply']]);
    // Internal fields stripped before return
    assert.ok(r.messages.every(m => m._sourceFile === undefined && m._parent === undefined));
    // ...but parentUuid is intentionally RETAINED (stream-tail merge dedup key)
    assert.equal(r.messages.find(m => m.role === 'assistant').parentUuid, 'p');
  });
});

test('parseSessionFiles: missing files are tolerated (stat fails → skipped)', () => {
  withTmpFiles([
    { name: 'real.jsonl', lines: [line({ type: 'user', message: { role: 'user', content: 'hi' }, timestamp: 't1' })] },
  ], (paths) => {
    const r = parseSessionFiles([...paths, path.join(path.dirname(paths[0]), 'ghost.jsonl')], {});
    assert.equal(r.totalFiles, 1);
    assert.equal(r.messages.length, 1);
  });
});

test('parseSessionFiles: empty input yields empty result, no throw', () => {
  const r = parseSessionFiles([], {});
  assert.deepEqual(r.messages, []);
  assert.equal(r.totalFiles, 0);
  assert.equal(r.partialLoad, false);
});

// --- Cross-file stitching (post-compact inherited prefixes) + structured entries ---

const SID_A = 'aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa';
const SID_B = 'bbbbbbbb-2222-4222-8222-bbbbbbbbbbbb';

test('claudeFileSessionId: UUID stems only', () => {
  const { claudeFileSessionId } = require('../lib/jsonl-conversation-parser');
  assert.equal(claudeFileSessionId(`/p/${SID_A}.jsonl`), SID_A);
  assert.equal(claudeFileSessionId(`/p/${SID_A}.jsonl.bak`), SID_A);
  assert.equal(claudeFileSessionId('/p/rollout-2026-06-09-x.jsonl'), '');
  assert.equal(claudeFileSessionId(''), '');
});

test('compact_boundary system entries become structured divider messages', () => {
  const msgs = [];
  const content = [
    line({ type: 'user', message: { role: 'user', content: 'before compact' }, timestamp: 't1' }),
    line({ type: 'system', subtype: 'compact_boundary', content: 'Conversation compacted', timestamp: 't2', logicalParentUuid: 'u-9', compactMetadata: { trigger: 'auto', preTokens: 142000 } }),
  ].join('\n');
  _parseJsonlIntoMessages(content, msgs, {});
  assert.equal(msgs.length, 2);
  assert.equal(msgs[1].role, 'system');
  assert.equal(msgs[1].text, '[Conversation compacted]');
  assert.equal(msgs[1].metadata.kind, 'compact_boundary');
  assert.equal(msgs[1].metadata.trigger, 'auto');
  assert.equal(msgs[1].metadata.preTokens, 142000);
  assert.equal(msgs[1].metadata.logicalParentUuid, 'u-9');
});

test('compact_boundary is dropped when CTM_STRUCTURED_CAPTURE=0 (kill switch)', () => {
  const prev = process.env.CTM_STRUCTURED_CAPTURE;
  try {
    process.env.CTM_STRUCTURED_CAPTURE = '0';
    const msgs = [];
    _parseJsonlIntoMessages(line({ type: 'system', subtype: 'compact_boundary', timestamp: 't1' }), msgs, {});
    assert.equal(msgs.length, 0);
  } finally {
    if (prev === undefined) delete process.env.CTM_STRUCTURED_CAPTURE;
    else process.env.CTM_STRUCTURED_CAPTURE = prev;
  }
});

test('summary entries collect into opts.summaries and never become messages', () => {
  const msgs = [];
  const summaries = [];
  const content = [
    line({ type: 'summary', summary: 'Fix the rendering bug', leafUuid: 'leaf-1' }),
    line({ type: 'user', message: { role: 'user', content: 'hello' }, timestamp: 't1' }),
  ].join('\n');
  _parseJsonlIntoMessages(content, msgs, { summaries });
  assert.equal(msgs.length, 1);
  assert.equal(msgs[0].role, 'user');
  assert.deepEqual(summaries, [{ summary: 'Fix the rendering bug', leafUuid: 'leaf-1' }]);
});

test('parseSessionFiles: drops an inherited post-compact prefix when the owner file is in the set', () => {
  const ownerLines = [
    line({ type: 'user', sessionId: SID_A, message: { role: 'user', content: 'parent prompt' }, timestamp: '2026-01-01T00:00:00Z' }),
    line({ type: 'assistant', sessionId: SID_A, message: { role: 'assistant', content: [{ type: 'text', text: 'parent answer' }] }, timestamp: '2026-01-01T00:00:05Z', parentUuid: 'pa' }),
  ];
  withTmpFiles([
    { name: `${SID_A}.jsonl`, lines: ownerLines },
    { name: `${SID_B}.jsonl`, lines: [
      // Inherited prefix: the child file starts with the PARENT's lines
      ...ownerLines,
      line({ type: 'user', sessionId: SID_B, message: { role: 'user', content: 'child prompt' }, timestamp: '2026-01-01T00:10:00Z' }),
    ], mtimeOffsetMs: 1000 },
  ], (paths) => {
    const r = parseSessionFiles(paths, {});
    assert.deepEqual(r.messages.map(m => m.text), [
      'parent prompt', 'parent answer', 'child prompt',
    ], 'inherited prefix renders once, not twice');
    assert.ok(r.messages.every(m => m._entrySessionId === undefined), 'internal stitch field stripped');
  });
});

test('parseSessionFiles: drops an inherited prefix when the owner file exists on disk but is not in the set', () => {
  withTmpFiles([
    { name: `${SID_A}.jsonl`, lines: [
      line({ type: 'user', sessionId: SID_A, message: { role: 'user', content: 'parent prompt' }, timestamp: '2026-01-01T00:00:00Z' }),
    ] },
    { name: `${SID_B}.jsonl`, lines: [
      line({ type: 'user', sessionId: SID_A, message: { role: 'user', content: 'parent prompt' }, timestamp: '2026-01-01T00:00:00Z' }),
      line({ type: 'user', sessionId: SID_B, message: { role: 'user', content: 'child prompt' }, timestamp: '2026-01-01T00:10:00Z' }),
    ] },
  ], (paths) => {
    // Parse ONLY the child — the owner still exists in the same dir.
    const r = parseSessionFiles([paths[1]], {});
    assert.deepEqual(r.messages.map(m => m.text), ['child prompt']);
  });
});

test('parseSessionFiles: KEEPS an orphan inherited prefix (owner file deleted)', () => {
  withTmpFiles([
    { name: `${SID_B}.jsonl`, lines: [
      line({ type: 'user', sessionId: SID_A, message: { role: 'user', content: 'orphan parent prompt' }, timestamp: '2026-01-01T00:00:00Z' }),
      line({ type: 'user', sessionId: SID_B, message: { role: 'user', content: 'child prompt' }, timestamp: '2026-01-01T00:10:00Z' }),
    ] },
  ], (paths) => {
    const r = parseSessionFiles(paths, {});
    assert.deepEqual(r.messages.map(m => m.text), [
      'orphan parent prompt', 'child prompt',
    ], 'the only surviving copy must not be dropped');
  });
});

test('parseSessionFiles: single-file sessions are untouched by stitching and summaries are returned', () => {
  withTmpFiles([
    { name: `${SID_A}.jsonl`, lines: [
      line({ type: 'summary', summary: 'Session title from summary', leafUuid: 'leaf-2' }),
      line({ type: 'user', sessionId: SID_A, message: { role: 'user', content: 'only prompt' }, timestamp: 't1' }),
    ] },
  ], (paths) => {
    const r = parseSessionFiles(paths, {});
    assert.deepEqual(r.messages.map(m => m.text), ['only prompt']);
    assert.deepEqual(r.summaries, [{ summary: 'Session title from summary', leafUuid: 'leaf-2' }]);
  });
});

// ---------- v2 text-lane parity ----------
// The memda_part branch used to keep only tool_call/tool_result/error/cancelled, silently
// dropping reasoning/reasoning_state/turn_terminal parts. Fixture: turn A (user umsg-ba12c770…
// → error → turn_terminal failed), turn B (user umsg-c93f7a2f… → reasoning_state → 6 reasoning
// deltas (same messageId+sectionId) → 2 tool_call → assistant answer → turn_terminal completed).
test('reasoning deltas coalesce into ONE message per section, a non-completed turn_terminal becomes a notice, user rows keep their umsg identity', () => {
  const fixturePath = path.join(__dirname, '../tests/fixtures/memda-session-view-truth/session.jsonl');
  const content = fs.readFileSync(fixturePath, 'utf8');
  const messages = [];
  _parseJsonlIntoMessages(content, messages, {});

  const userMessages = messages.filter((m) => m.role === 'user');
  assert.deepEqual(userMessages.map((m) => m.uuid), [
    'umsg-5e55f28c-5e55-48f8-802f-7ad42587b69a',
    'umsg-5e550c5f-5e55-49fb-84a7-dc1eb5061ea1',
  ], 'both prompts must keep their umsg-* transcript uuid');

  const reasoningMessages = messages.filter((m) => m.metadata && m.metadata.kind === 'reasoning');
  assert.equal(reasoningMessages.length, 1, 'the 6 reasoning deltas (same messageId+sectionId) must coalesce into ONE row');
  assert.match(reasoningMessages[0].text, /fixture reasoning delta 1.*fixture reasoning delta 6/s);
  // The leading reasoning_state (different messageId/sectionId, empty text, visibility
  // 'unknown') must never itself become a visible reasoning row.
  assert.ok(!reasoningMessages[0].text.includes('fixture reasoning delta 0'));

  const terminalNotices = messages.filter((m) => m.metadata && m.metadata.kind === 'assistant_progress_summary');
  assert.equal(terminalNotices.length, 1, 'only the non-completed (failed) turn_terminal becomes a notice — the completed one must not');
  assert.equal(terminalNotices[0].role, 'assistant');
  assert.equal(terminalNotices[0].text, '[Memda failed] Brain query service unavailable');
  assert.equal(terminalNotices[0].metadata.status, 'failed');

  // Existing legacy-lane behavior (the raw system-role "[Memda error]" row) is unchanged.
  const errorMessages = messages.filter((m) => m.metadata && m.metadata.partType === 'error');
  assert.equal(errorMessages.length, 1);
  assert.equal(errorMessages[0].text, '[Memda error] Brain query service unavailable');
});

test('a redacted/omitted reasoning_state section with no deltas becomes a one-line notice, not a silent drop', () => {
  const messages = [];
  const content = [
    line({ type: 'memda_part', partType: 'reasoning_state', timestamp: 't1', data: { messageId: 'm1', sectionId: 's1', visibility: 'redacted' } }),
    line({ type: 'memda_part', partType: 'tool_call', timestamp: 't2', data: { name: 'run_shell' } }),
  ].join('\n');
  _parseJsonlIntoMessages(content, messages, {});
  const reasoningMessages = messages.filter((m) => m.metadata && m.metadata.kind === 'reasoning');
  assert.equal(reasoningMessages.length, 1);
  assert.match(reasoningMessages[0].text, /redacted/i);
});

test('an EOF right after the final reasoning delta still flushes the pending section', () => {
  const messages = [];
  const content = [
    line({ type: 'memda_part', partType: 'reasoning', timestamp: 't1', data: { text: 'trailing delta', messageId: 'm1', sectionId: 's1', visibility: 'raw' } }),
  ].join('\n');
  _parseJsonlIntoMessages(content, messages, {});
  const reasoningMessages = messages.filter((m) => m.metadata && m.metadata.kind === 'reasoning');
  assert.equal(reasoningMessages.length, 1);
  assert.match(reasoningMessages[0].text, /trailing delta/);
});
