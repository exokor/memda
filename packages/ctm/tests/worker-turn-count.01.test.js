'use strict';
// WorkerStreamObserver replaces WorkerTurnCounter (Claude-only) with a
// provider-aware two-grammar parser. It still buffers
// partial lines across chunk boundaries and caps a runaway pending buffer, but `feed()` now
// returns a boolean (true iff a new turn was counted this call) and the
// class also tracks activity, a throttle signal, and a terminal outcome. The old name
// (`WorkerTurnCounter`) is kept as an alias so the three PTY feed sites compile unchanged.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { WorkerStreamObserver, WorkerTurnCounter } = require('../lib/worker-turn-counter');
const { formatWorkerTerminalOutput, flushWorkerTerminalOutput } = require('../lib/worker-terminal-output');
function jsonl(obj) { return JSON.stringify(obj) + '\n'; }
function assistantLine(id) { return jsonl({ type: 'assistant', message: { id } }); }
// The projection now emits SGR (worker-display/render-ansi.js); match on the plain text.
const plain = (text) => String(text).replace(/\x1b\[(?:0|1|2|31|32|33|36)m/g, '');
const RETRY_LIMIT_429_TEXT = 'exceeded retry limit, last status: 429 Too Many Requests';
// A stateful stand-in for git over a real temp directory (unit-tier files spawn no processes): `head` is the committed
// content, the worktree is read from disk; status/diff honour a trailing `-- <pathspec...>` exactly like the real commands.
function createFakeGit(dir, head) {
  const walk = (rel = '') => fs.readdirSync(path.join(dir, rel), { withFileTypes: true }).flatMap((entry) => {
    const child = rel ? `${rel}/${entry.name}` : entry.name;
    return entry.isDirectory() ? walk(child) : [child];
  });
  const calls = [];
  const runGit = async (args) => {
    calls.push(args);
    const at = args.indexOf('--');
    const spec = at >= 0 ? args.slice(at + 1) : [];
    const inSpec = (file) => spec.length === 0 || spec.some((p) => file === p || file.startsWith(`${p.replace(/\/+$/, '')}/`));
    const files = walk().filter(inSpec).sort();
    const changed = files.filter((f) => f in head && fs.readFileSync(path.join(dir, f), 'utf8') !== head[f]);
    const untracked = files.filter((f) => !(f in head));
    if (args[0] === 'status') return Buffer.from([...changed.map((f) => ` M ${f}\0`), ...untracked.map((f) => `?? ${f}\0`)].join(''));
    if (args[0] === 'rev-parse') return Buffer.from('abc123\n');
    if (args.includes('--numstat')) return Buffer.from(changed.map((f) => `1\t1\t${f}\0`).join(''));
    if (args.includes('--binary')) return Buffer.from(changed.map((f) => `diff ${f}\n${fs.readFileSync(path.join(dir, f), 'utf8')}`).join('\n'));
    throw new Error(`unexpected git command ${args[0]}`);
  };
  return { runGit, calls };
}
describe('worker terminal output projection', () => {
  it('projects Claude assistant JSONL to readable text while the raw observer keeps lifecycle evidence', () => {
    const session = { agentRole: 'worker', _workerAgent: 'claude' };
    const raw = jsonl({ type: 'assistant', message: { id: 'm1', content: [{ type: 'text', text: 'Readable answer' }] } });
    const observer = new WorkerStreamObserver({ agent: 'claude' });
    observer.feed(raw);
    assert.equal(observer.count, 1);
    assert.equal(plain(formatWorkerTerminalOutput(session, raw)), '• Readable answer\r\n');
  });

  it('keeps tool and terminal failure evidence on the raw observer, showing capped tool output but never protocol payloads', () => {
    const session = { agentRole: 'worker', _workerAgent: 'claude' };
    const observer = new WorkerStreamObserver({ agent: 'claude' });
    const failureObserver = new WorkerStreamObserver({ agent: 'claude' });
    const raw = jsonl({ type: 'assistant', message: { id: 'm2', content: [
      { type: 'tool_use', id: 'tool1', name: 'Bash', input: { command: 'echo safe' } },
      { type: 'text', text: 'Final report' },
    ] } }) + jsonl({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'tool1', is_error: true, content: 'SECRET BODY' }] } }) +
      jsonl({ type: 'result', subtype: 'error_during_execution', is_error: true, result: '429 Too Many Requests' });
    observer.feed(raw);
    failureObserver.feed(jsonl({ type: 'result', subtype: 'error_during_execution', is_error: true, result: '429 Too Many Requests' }));
    const shown = plain(formatWorkerTerminalOutput(session, raw));
    assert.equal(observer.count, 1);
    assert.equal(observer.toolCounts.Bash, 1);
    assert.equal(failureObserver.terminal.ok, false);
    const successObserver = new WorkerStreamObserver({ agent: 'claude' });
    successObserver.feed(jsonl({ type: 'result', subtype: 'success', result: 'Final report' }));
    assert.equal(successObserver.finalText, 'Final report');
    assert.match(shown, /• Ran echo safe \(failed\)/);
    assert.match(shown, /└ SECRET BODY/, 'tool output is shown under its tool');
    assert.match(shown, /Final report/);
    assert.match(shown, /Worker failed: error_during_execution/);
    assert.doesNotMatch(shown, /"type"|"subtype"/);
  });

  it('sanitizes retained Claude tool names before failed and successful completion labels', () => {
    const session = { agentRole: 'worker', _workerAgent: 'claude' };
    const dangerousName = 'Bash\x1b[2J\x1b]8;;https://evil.test\x07\r\nFORGED';
    const raw = jsonl({ type: 'assistant', message: { id: 'unsafe-tool-name', content: [
      { type: 'tool_use', id: 'unsafe-tool', name: dangerousName, input: { command: 'echo safe' } },
    ] } }) + jsonl({ type: 'user', message: { content: [
      { type: 'tool_result', tool_use_id: 'unsafe-tool', is_error: true },
      { type: 'tool_result', tool_use_id: 'unsafe-tool', is_error: false },
    ] } });
    const output = formatWorkerTerminalOutput(session, raw);
    assert.equal(plain(output).match(/• Called Bash FORGED\(echo safe\)/g)?.length, 2, 'failed and successful completions each render once');
    assert.doesNotMatch(plain(output).replace(/\r\n/g, ''), /[\x00-\x1f\x7f]|evil\.test/);
    assert.doesNotMatch(output.replace(/\x1b\[(?:0|1|2|31|32|33|36)m/g, '').replace(/\r\n/g, ''), /[\x00-\x1f\x7f]|evil\.test/);
  });

  it('shows result text repeated from an earlier message and deduplicates repeated result records', () => {
    const session = { agentRole: 'worker', _workerAgent: 'claude' };
    const earlier = jsonl({ type: 'assistant', message: { id: 'm1', content: [{ type: 'text', text: 'Shared wording' }] } });
    const latest = jsonl({ type: 'assistant', message: { id: 'm2', content: [{ type: 'text', text: 'Different final answer' }] } });
    const result = jsonl({ type: 'result', subtype: 'success', result: 'Shared wording' });
    const output = formatWorkerTerminalOutput(session, earlier + latest + result + result);
    assert.equal(output.match(/Shared wording/g)?.length, 2);
    assert.equal(output.match(/Worked/g)?.length, 1);
  });

  it('buffers split UTF-8 JSONL, handles CRLF and EOF, and leaves non-worker bytes untouched', () => {
    const session = { agentRole: 'worker', _workerAgent: 'claude' };
    const raw = jsonl({ type: 'assistant', message: { id: 'emoji', content: [{ type: 'text', text: 'snowman ☃ and smile 😀\nsecond line' }] } });
    const split = raw.indexOf('😀') + 1;
    assert.equal(formatWorkerTerminalOutput(session, raw.slice(0, split)), '');
    assert.equal(plain(formatWorkerTerminalOutput(session, raw.slice(split).replace(/\n$/, '\r\n'))), '• snowman ☃ and smile 😀\r\n  second line\r\n');
    const partial = { agentRole: 'worker', _workerAgent: 'claude' };
    assert.equal(formatWorkerTerminalOutput(partial, '{"type":"assistant","message":{"id":"eof","content":[{"type":"text","text":"last"}]}}'), '');
    assert.equal(plain(flushWorkerTerminalOutput(partial)), '• last\r\n');
    const bytes = '\x1b[31mplain\x1b[0m\r\n';
    assert.equal(formatWorkerTerminalOutput({ agentRole: 'session' }, bytes), bytes);
  });

  it('flushes an unterminated final JSON record through both raw observer and display paths', () => {
    const session = { agentRole: 'worker', _workerAgent: 'claude' };
    const observer = new WorkerStreamObserver({ agent: 'claude' });
    const raw = JSON.stringify({ type: 'result', subtype: 'success', result: 'final at EOF' });
    observer.feed(raw);
    assert.equal(formatWorkerTerminalOutput(session, raw), '');
    observer.feed('\n');
    assert.match(formatWorkerTerminalOutput(session, '\n'), /final at EOF/);
    assert.equal(observer.terminal.ok, true);
    assert.equal(observer.finalText, 'final at EOF');
    assert.equal(flushWorkerTerminalOutput(session), '');
  });

  it('bounds oversized records, recovers after newline, reports malformed JSON briefly, and resets per generation', () => {
    const session = { agentRole: 'worker', _workerAgent: 'claude', _workerTurnCounter: {} };
    const notice = formatWorkerTerminalOutput(session, `{"huge":"${'x'.repeat(1024 * 1024)}`);
    assert.match(notice, /oversized worker record discarded/);
    assert.doesNotMatch(notice, /x{100}/);
    const recovered = formatWorkerTerminalOutput(session, '\n{"not":}\n{"type":"assistant","message":{"id":"same","content":[{"type":"text","text":"once"}]}}\n');
    assert.match(plain(recovered), /⚠ unreadable worker record/);
    assert.doesNotMatch(plain(recovered), /protocol/);
    assert.equal(recovered.match(/once/g)?.length, 1);
    assert.equal(formatWorkerTerminalOutput(session, '{"type":"assistant","message":{"id":"same","content":[{"type":"text","text":"once"}]}}\n'), '');
    session._workerTurnCounter = {};
    assert.equal(plain(formatWorkerTerminalOutput(session, '{"type":"assistant","message":{"id":"same","content":[{"type":"text","text":"once"}]}}\n')), '• once\r\n');
    const completeOversize = { agentRole: 'worker', _workerAgent: 'claude' };
    const recoveredAfterComplete = formatWorkerTerminalOutput(completeOversize, `{"large":"${'y'.repeat(1024 * 1024)}"}\n{"type":"assistant","message":{"id":"after","content":[{"type":"text","text":"after record"}]}}\n`);
    assert.match(recoveredAfterComplete, /oversized worker record discarded/);
    assert.match(recoveredAfterComplete, /after record/);
    assert.doesNotMatch(recoveredAfterComplete, /y{100}/);
    const messageCap = { agentRole: 'worker', _workerAgent: 'claude' };
    const capped = formatWorkerTerminalOutput(messageCap, jsonl({ type: 'assistant', message: { id: 'cap', content: [
      { type: 'text', text: 'a'.repeat(40000) }, { type: 'text', text: 'b'.repeat(40000) },
    ] } }));
    // The 64 KiB cap applies to the message text; the renderer adds only the bullet + SGR framing (a few bytes per record).
    assert.ok(Buffer.byteLength(plain(capped), 'utf8') <= 64 * 1024 + 16);
    const newlineHeavy = formatWorkerTerminalOutput({ agentRole: 'worker', _workerAgent: 'claude' }, jsonl({
      type: 'assistant', message: { id: 'lines', content: [{ type: 'text', text: '\n'.repeat(40000) }] },
    }));
    assert.ok(Buffer.byteLength(newlineHeavy, 'utf8') <= 64 * 1024 + 2);
  });

  it('renders Codex items once, shows capped command output, and sanitizes terminal controls from provider text', () => {
    const session = { agentRole: 'worker', _workerAgent: 'codex' };
    const agent = jsonl({ type: 'item.completed', item: { id: 'a1', type: 'agent_message', text: 'Answer\u001b]8;;https://evil.test\u0007\rHACK' } });
    const cmd = jsonl({ type: 'item.started', item: { id: 'c1', type: 'command_execution', command: 'make secret', stdout: 'DO NOT SHOW' } }) +
      jsonl({ type: 'item.completed', item: { id: 'c1', type: 'command_execution', command: 'make secret', aggregated_output: 'built ok\u001b[2J', exit_code: 0, status: 'completed', stdout: 'DO NOT SHOW' } }) +
      jsonl({ type: 'turn.failed', error: { message: '429 Too Many Requests\r\nforged header' } });
    const output = plain(formatWorkerTerminalOutput(session, agent + cmd));
    assert.match(output, /• Answer HACK/);
    assert.doesNotMatch(output, /Running/, 'start and completion in one batch: the redundant Running line is skipped');
    assert.match(output, /• Ran make secret/);
    assert.match(output, /└ built ok/, 'aggregated_output is shown under the Ran cell');
    assert.match(output, /✗ 429 Too Many Requests forged header/);
    assert.doesNotMatch(output, /DO NOT SHOW|evil\.test|\x1b|\r(?!\n)/);
    const failedCommand = formatWorkerTerminalOutput(session, jsonl({ type: 'item.completed', item: {
      id: 'failed-cmd', type: 'command_execution', command: 'run checks', exit_code: 2,
    } }));
    assert.match(plain(failedCommand), /• Ran run checks \(exit 2\)/);
    assert.match(failedCommand, /\x1b\[31m•/, 'failed command has a red bullet');
    assert.equal(formatWorkerTerminalOutput(session, agent), '');
    const updatedSession = { agentRole: 'worker', _workerAgent: 'codex' };
    const updated = jsonl({ type: 'item.updated', item: { id: 'm', type: 'agent_message', text: 'draft' } }) +
      jsonl({ type: 'item.completed', item: { id: 'm', type: 'agent_message', text: 'completed message' } });
    assert.match(plain(formatWorkerTerminalOutput(updatedSession, updated)), /completed message/);
    assert.doesNotMatch(formatWorkerTerminalOutput(updatedSession, jsonl({ type: 'item.completed', item: { id: 'm', type: 'agent_message', text: 'completed message' } })), /completed message/);
    assert.match(plain(formatWorkerTerminalOutput(session, jsonl({ type: 'turn.completed' }))), /─ Worked/);
  });

  it('bounds identity state and tolerates malformed user content containers', () => {
    const session = { agentRole: 'worker', _workerAgent: 'claude' };
    let stream = '';
    for (let i = 0; i < 1100; i += 1) {
      stream += jsonl({ type: 'assistant', message: { id: `id-${i}`, content: [{ type: 'text', text: `t${i}` }] } });
    }
    stream += jsonl({ type: 'user', message: { content: { type: 'tool_result' } } });
    formatWorkerTerminalOutput(session, stream);
    assert.ok(session._workerTerminalOutputState.normalizer.emitted.size <= 1024);
    assert.ok(session._workerTerminalOutputState.normalizer.messageDisplayBytes.size <= 1024);
    assert.ok(session._workerTerminalOutputState.normalizer.toolsById.size <= 1024);
  });
});
describe('WorkerTurnCounter alias', () => {
  it('WorkerTurnCounter is the same class as WorkerStreamObserver', () => {
    assert.equal(WorkerTurnCounter, WorkerStreamObserver);
  });
});
describe('WorkerStreamObserver: Claude grammar', () => {
  it('counts one turn per complete assistant line, feed() returns true only on a new turn', () => {
    const observer = new WorkerStreamObserver({ agent: 'claude' });
    assert.equal(observer.feed(assistantLine('msg_1')), true);
    assert.equal(observer.feed(assistantLine('msg_2')), true);
    assert.equal(observer.count, 2);
  });

  it('splits a line across chunks and still counts it exactly once', () => {
    const observer = new WorkerStreamObserver({ agent: 'claude' });
    const line = assistantLine('msg_split');
    const mid = Math.floor(line.length / 2);
    assert.equal(observer.feed(line.slice(0, mid)), false);
    assert.equal(observer.feed(line.slice(mid)), true);
    assert.equal(observer.count, 1);
  });

  it('a duplicate message.id is counted only once', () => {
    const observer = new WorkerStreamObserver({ agent: 'claude' });
    observer.feed(assistantLine('msg_dup'));
    observer.feed(assistantLine('msg_dup'));
    assert.equal(observer.count, 1);
  });

  it('non-JSON / ANSI garbage lines are ignored, not errors', () => {
    const observer = new WorkerStreamObserver({ agent: 'claude' });
    const chunk =
      '\x1b[2J\x1b[1;1H some ANSI-decorated text\n' +
      'not json at all\n' +
      assistantLine('msg_after_garbage') +
      '{"type":"user","message":{"id":"msg_user"}}\n' +
      '{"type":"assistant","message":{}}\n'; // no string message.id -> ignored
    observer.feed(chunk);
    assert.equal(observer.count, 1);
  });

  it('feed() returns true iff that call added at least one NEW turn', () => {
    const observer = new WorkerStreamObserver({ agent: 'claude' });
    assert.equal(observer.feed(assistantLine('a') + assistantLine('b')), true);
    assert.equal(observer.feed(assistantLine('c')), true);
    assert.equal(observer.feed(assistantLine('a')), false); // duplicate
  });

  it('caps the pending (no-newline-yet) buffer and still completes once the terminator arrives', () => {
    const observer = new WorkerStreamObserver({ agent: 'claude' });
    // A huge run of ANSI noise with no newline -- must never grow unbounded.
    assert.equal(observer.feed('\x1b[0m'.repeat(400000)), false);
    // Terminate that (now-truncated, still garbage) pending line -- ignored, not an error.
    assert.equal(observer.feed('\n'), false);
    // A fresh, real assistant line after the cap still completes normally.
    assert.equal(observer.feed(assistantLine('msg_after_cap')), true);
    assert.equal(observer.count, 1);
  });

  it('any assistant/user line marks activity', () => {
    const observer = new WorkerStreamObserver({ agent: 'claude' });
    assert.equal(observer.lastActivityAt, 0);
    observer.feed(jsonl({ type: 'user', message: { id: 'u1' } }));
    assert.ok(observer.lastActivityAt > 0);
  });

  it('system/api_retry sets throttledAt with error_status/error carried in the raw line', () => {
    const observer = new WorkerStreamObserver({ agent: 'claude' });
    assert.equal(observer.throttledAt, 0);
    observer.feed(jsonl({ type: 'system', subtype: 'api_retry', attempt: 1, max_retries: 5, error_status: 429, error: 'rate_limited' }));
    assert.ok(observer.throttledAt > 0);
    assert.equal(observer.terminal, null, 'a retry signal is not terminal');
  });

  it('result subtype success -> terminal ok', () => {
    const observer = new WorkerStreamObserver({ agent: 'claude' });
    observer.feed(jsonl({ type: 'result', subtype: 'success', is_error: false, num_turns: 3 }));
    assert.deepEqual(observer.terminal, { ok: true, message: '', http_status: null, subtype: 'success' });
  });

  // The CLI's own total_cost_usd on the result
  // record -- display-only spend for a proxyless (anthropic-oauth) worker.
  it('captures result total_cost_usd as costUsd, stays null when absent or non-finite', () => {
    const observer = new WorkerStreamObserver({ agent: 'claude' });
    assert.equal(observer.costUsd, null, 'costUsd starts null');
    observer.feed(jsonl({ type: 'result', subtype: 'success', is_error: false, num_turns: 2 }));
    assert.equal(observer.costUsd, null, 'a result without total_cost_usd keeps null');
    observer.feed(jsonl({ type: 'result', subtype: 'success', is_error: false, num_turns: 3, total_cost_usd: 'nonsense' }));
    assert.equal(observer.costUsd, null, 'a non-finite total_cost_usd keeps null');
    observer.feed(jsonl({ type: 'result', subtype: 'success', is_error: false, num_turns: 4, total_cost_usd: 0.42 }));
    assert.equal(observer.costUsd, 0.42, 'the result total_cost_usd is captured');
    observer.feed(jsonl({ type: 'result', subtype: 'error_during_execution', is_error: true, total_cost_usd: 1.5 }));
    assert.equal(observer.costUsd, 1.5, 'any result record with a finite total_cost_usd overwrites (the spec records in the result branch)');
    observer.feed(jsonl({ type: 'result', subtype: 'error_during_execution', is_error: true }));
    assert.equal(observer.costUsd, 1.5, 'a result without total_cost_usd keeps the captured cost');
    const codex = new WorkerStreamObserver({ agent: 'codex' });
    codex.feed(jsonl({ type: 'turn.completed', usage: { total_cost_usd: 9.99 } }));
    assert.equal(codex.costUsd, null, 'the codex lane has no CLI-reported cost');
  });

  it('captures bounded successful final text and latest context usage without duplicate turn counting', () => {
    const observer = new WorkerStreamObserver({ agent: 'claude' });
    observer.feed(jsonl({ type: 'assistant', message: { id: 'm1', usage: { input_tokens: 10, cache_creation_input_tokens: 2, cache_read_input_tokens: 3 } } }));
    observer.feed(jsonl({ type: 'assistant', message: { id: 'm1', usage: { input_tokens: 20, cache_creation_input_tokens: 4, cache_read_input_tokens: 6 } } }));
    assert.equal(observer.count, 1);
    assert.equal(observer.contextTokens, 30);
    observer.feed(jsonl({ type: 'system', subtype: 'compact_boundary', compactMetadata: { trigger: 'auto', preTokens: 30, durationMs: 42 } }));
    observer.feed(jsonl({ type: 'system', subtype: 'compact_boundary', compact_metadata: { trigger: 'manual', pre_tokens: 20, duration_ms: 13 } }));
    observer.feed(jsonl({ type: 'result', subtype: 'success', result: 'finished work' }));
    assert.equal(observer.finalText, 'finished work');
    assert.deepEqual(observer.compactions, [
      { trigger: 'auto', preTokens: 30, durationMs: 42 },
      { trigger: 'manual', preTokens: 20, durationMs: 13 },
    ]);
    const bounded = new WorkerStreamObserver({ agent: 'claude' });
    bounded.feed(jsonl({ type: 'result', subtype: 'success', result: 'é'.repeat(40_000) }));
    assert.ok(Buffer.byteLength(bounded.finalText, 'utf8') <= 64 * 1024);
  });

  it('keeps absent usage unknown and does not capture failed Claude result text as success output', () => {
    const observer = new WorkerStreamObserver({ agent: 'claude' });
    observer.feed(jsonl({ type: 'assistant', message: { id: 'm1' } }));
    observer.feed(jsonl({ type: 'result', subtype: 'error_during_execution', result: 'failure detail' }));
    assert.equal(observer.contextTokens, null);
    assert.equal(observer.finalText, '');
  });

  it('keeps all-zero proxy usage unknown and does not erase the latest known context', () => {
    const observer = new WorkerStreamObserver({ agent: 'claude' });
    const zeroUsage = {
      input_tokens: 0,
      cache_creation_input_tokens: 0,
      cache_read_input_tokens: 0,
    };
    observer.feed(jsonl({
      type: 'assistant',
      message: {
        id: 'zero-usage-message',
        usage: zeroUsage,
        content: [
          { type: 'text', text: 'A substantial assistant response despite placeholder usage.' },
          { type: 'tool_use', id: 'tool-1', name: 'Read' },
        ],
      },
    }));
    assert.equal(observer.contextTokens, null);
    assert.equal(observer.peakContextTokens, null);
    assert.equal(observer.count, 1);
    assert.equal(observer.readToolCalls, 1);

    observer.feed(jsonl({ type: 'assistant', message: { id: 'known', usage: { input_tokens: 12, cache_creation_input_tokens: 3, cache_read_input_tokens: 5 } } }));
    assert.equal(observer.contextTokens, 20);
    assert.equal(observer.peakContextTokens, 20);

    observer.feed(jsonl({ type: 'assistant', message: { id: 'later-zero', usage: zeroUsage } }));
    assert.equal(observer.contextTokens, 20);
    assert.equal(observer.peakContextTokens, 20);

    observer.feed(jsonl({ type: 'assistant', message: { id: 'later-positive', usage: { input_tokens: 18, cache_creation_input_tokens: 4, cache_read_input_tokens: 6 } } }));
    assert.equal(observer.contextTokens, 28);
    assert.equal(observer.peakContextTokens, 28);
  });

  it('result subtype != success (real 429-exhausted-retry text) -> terminal error, http_status parsed', () => {
    const observer = new WorkerStreamObserver({ agent: 'claude' });
    observer.feed(jsonl({ type: 'result', subtype: 'error_during_execution', is_error: true, result: RETRY_LIMIT_429_TEXT }));
    const terminal = observer.terminal;
    assert.equal(terminal.ok, false);
    assert.equal(terminal.http_status, 429);
    assert.equal(terminal.subtype, 'error_during_execution');
    assert.match(terminal.message, /429/);
  });

  it('result subtype error_max_turns, no message text -> terminal error, subtype carries the reason', () => {
    const observer = new WorkerStreamObserver({ agent: 'claude' });
    observer.feed(jsonl({ type: 'result', subtype: 'error_max_turns', is_error: true, num_turns: 60 }));
    const terminal = observer.terminal;
    assert.equal(terminal.ok, false);
    assert.equal(terminal.subtype, 'error_max_turns');
    assert.equal(terminal.http_status, null);
  });
});
describe('WorkerStreamObserver: Codex grammar', () => {
  it('counts one turn per item.completed{item.type:"agent_message"}, dedupe by item.id', () => {
    const observer = new WorkerStreamObserver({ agent: 'codex' });
    assert.equal(observer.feed(jsonl({ type: 'item.completed', item: { id: 'item_1', type: 'agent_message' } })), true);
    assert.equal(observer.feed(jsonl({ type: 'item.completed', item: { id: 'item_1', type: 'agent_message' } })), false);
    assert.equal(observer.feed(jsonl({ type: 'item.completed', item: { id: 'item_2', type: 'agent_message' } })), true);
    assert.equal(observer.count, 2);
  });

  it('a non-agent_message item.completed (e.g. command_execution) does not count a turn but marks activity', () => {
    const observer = new WorkerStreamObserver({ agent: 'codex' });
    assert.equal(observer.feed(jsonl({ type: 'item.completed', item: { id: 'item_1', type: 'command_execution' } })), false);
    assert.equal(observer.count, 0);
    assert.ok(observer.lastActivityAt > 0);
  });

  it('turn.started marks activity without counting a turn', () => {
    const observer = new WorkerStreamObserver({ agent: 'codex' });
    observer.feed(jsonl({ type: 'turn.started' }));
    assert.equal(observer.count, 0);
    assert.ok(observer.lastActivityAt > 0);
  });

  it('turn.completed -> terminal ok', () => {
    const observer = new WorkerStreamObserver({ agent: 'codex' });
    observer.feed(jsonl({ type: 'turn.completed', usage: { input_tokens: 10 } }));
    assert.deepEqual(observer.terminal, { ok: true, message: '', http_status: null, subtype: 'turn.completed' });
  });

  it('captures Codex thread identity and final agent message only when the turn completes', () => {
    const observer = new WorkerStreamObserver({ agent: 'codex' });
    observer.feed(jsonl({ type: 'thread.started', thread_id: 'thread-123' }));
    observer.feed(jsonl({ type: 'item.completed', item: { id: 'msg-1', type: 'agent_message', text: 'finished work' } }));
    assert.equal(observer.finalText, '');
    observer.feed(jsonl({ type: 'turn.completed' }));
    assert.equal(observer.providerThreadId, 'thread-123');
    assert.equal(observer.finalText, 'finished work');
  });

  it('turn.failed{error.message} with the real 429-exhausted-retry text -> terminal error, throttledAt set, http_status 429', () => {
    const observer = new WorkerStreamObserver({ agent: 'codex' });
    assert.equal(observer.throttledAt, 0);
    observer.feed(jsonl({ type: 'turn.failed', error: { message: RETRY_LIMIT_429_TEXT } }));
    const terminal = observer.terminal;
    assert.equal(terminal.ok, false);
    assert.equal(terminal.http_status, 429);
    assert.equal(terminal.subtype, 'turn.failed');
    assert.match(terminal.message, /429/);
    // The Codex rule: "throttled ... inferred when the terminal error message contains 429".
    assert.ok(observer.throttledAt > 0);
  });

  it('a code token from an earlier Codex error event (JSON body) is carried onto the terminal failure; none seen -> code stays empty', () => {
    const withBody = new WorkerStreamObserver({ agent: 'codex' });
    withBody.feed(jsonl({ type: 'error', message: 'Reconnecting... 2/5 (unexpected status 429: {"error":{"code":"1302","message":"rate limited"}})' }));
    withBody.feed(jsonl({ type: 'turn.failed', error: { message: RETRY_LIMIT_429_TEXT } }));
    assert.equal(withBody.terminal.code, '1302');

    const bare = new WorkerStreamObserver({ agent: 'codex' });
    bare.feed(jsonl({ type: 'turn.failed', error: { message: RETRY_LIMIT_429_TEXT } }));
    assert.equal(bare.terminal.code, '');
  });

  it('top-level type:"error"{message} -> terminal error', () => {
    const observer = new WorkerStreamObserver({ agent: 'codex' });
    observer.feed(jsonl({ type: 'error', message: 'unauthorized: 401' }));
    const terminal = observer.terminal;
    assert.equal(terminal.ok, false);
    assert.equal(terminal.http_status, 401);
    assert.equal(terminal.subtype, 'error');
  });

  it('an unrecognized item.type never produces a false terminal ok/failed', () => {
    const observer = new WorkerStreamObserver({ agent: 'codex' });
    observer.feed(jsonl({ type: 'item.started', item: { id: 'item_x', type: 'mcp_tool_call' } }));
    observer.feed(jsonl({ type: 'item.updated', item: { id: 'item_x', type: 'mcp_tool_call' } }));
    assert.equal(observer.terminal, null);
    assert.ok(observer.lastActivityAt > 0);
  });
});
// Drift guard (unchanged): three PTY output sites strip provider replies via
// `_stripPtyOutputReplies(...)` -- server.js's 'feed-attached' handler, server.js's
// adopt-path `ptyDataHandler` ('feed-primary' on the raw `String(data || '')` chunk, not
// through `_stripPtyOutputReplies`), and lib/session-create/response.js's create-path
// 'feed-primary' handler. Every one of the three must feed a `_workerTurnCounter` a few
// lines later, or a delegated worker's `worker-status.turns` silently goes back to 0 for
// sessions created (or adopted) through that path.
describe('WorkerStreamObserver PTY-site drift guard', () => {
  const serverSrc = require('./helpers/source-slice').readLogicalSource('packages/ctm/server.js')
  + '\n' + fs.readFileSync(path.join(__dirname, '..', 'lib', 'terminal-attach-geometry.js'), 'utf8').replace(/\b_deps\./g, '').replace(/\nmodule\.exports = [\s\S]*$/, '').replace(/require\('\.\.\//g, "require('./lib/") /* moved ws attach/geometry handlers */
  + '\n' + fs.readFileSync(path.join(__dirname, '..', 'lib', 'api', 'session-attach.js'), 'utf8').replace(/\b_deps\./g, '').replace(/\nmodule\.exports = [\s\S]*$/, '').replace(/require\('\.\.\//g, "require('./lib/") /* moved apiAttachSession */;
  const responseSrc = fs.readFileSync(
    path.join(__dirname, '..', 'lib', 'session-create', 'response.js'),
    'utf8',
  );

  it('exactly three PTY output sites feed the worker turn counter', () => {
    const feedCalls = (src) => (src.match(/_workerTurnCounter\.feed\(/g) || []).length;
    assert.equal(feedCalls(serverSrc) + feedCalls(responseSrc), 3);
    assert.equal(feedCalls(responseSrc), 1, 'response.js create-path feed-primary site must hook the counter');
  });

  it('each known PTY output anchor is followed within 15 lines by the counter feed', () => {
    const anchors = [
      { src: serverSrc, name: 'server.js feed-attached', needle: "_stripPtyOutputReplies(session, tabId, data, 'feed-attached')" },
      { src: serverSrc, name: 'server.js adopt-path ptyDataHandler', needle: 'const rawTerminalData = String(data || \'\');' },
      { src: responseSrc, name: 'response.js create-path feed-primary', needle: "_stripPtyOutputReplies(runtime.session, runtime.id, data, 'feed-primary')" },
    ];
    for (const { src, name, needle } of anchors) {
      const at = src.indexOf(needle);
      assert.notEqual(at, -1, `missing anchor: ${name}`);
      const restLines = src.slice(at).split('\n').slice(0, 15);
      assert.match(restLines.join('\n'), /_workerTurnCounter\.feed\(/, `${name}: no _workerTurnCounter.feed( within 15 lines`);
    }
  });

  it('all three sites construct the counter with { agent: session._workerAgent }', () => {
    const combined = serverSrc + '\n' + responseSrc;
    const constructions = combined.match(/new WorkerTurnCounter\([^)]*\)/g) || [];
    assert.equal(constructions.length, 3);
    for (const construction of constructions) {
      assert.match(construction, /_workerAgent/, construction);
    }
  });

  it('all three sites project only after the raw worker counter feed', () => {
    const formatterCalls = (src) => (src.match(/formatWorkerTerminalOutput\(/g) || []).length;
    assert.equal(formatterCalls(serverSrc) + formatterCalls(responseSrc), 3);
    for (const { src, name, needle } of [
      { src: serverSrc, name: 'attached', needle: "_stripPtyOutputReplies(session, tabId, data, 'feed-attached')" },
      { src: serverSrc, name: 'adopt', needle: 'const rawTerminalData = String(data || \'\');' },
      { src: responseSrc, name: 'create', needle: "_stripPtyOutputReplies(runtime.session, runtime.id, data, 'feed-primary')" },
    ]) {
      const at = src.indexOf(needle);
      const site = src.slice(at, at + 1400);
      assert.ok(site.indexOf('_workerTurnCounter.feed(rawTerminalData)') < site.indexOf('formatWorkerTerminalOutput('), `${name}: formatter must follow raw observer feed`);
    }
  });

  it('both session hosts and both exported formatter functions gate on isWorkerDisplaySession', () => {
    const read = (...p) => fs.readFileSync(path.join(__dirname, '..', ...p), 'utf8');
    for (const file of ['session-host-process.js', 'session-host-pool-process.js']) {
      assert.match(read('workers', file), /isWorkerDisplaySession\(\{ env: msg\.env \}\)/, `${file} must build its display context with isWorkerDisplaySession`);
    }
    const fmt = read('lib', 'worker-terminal-output.js');
    for (const fn of ['formatWorkerTerminalOutput', 'flushWorkerTerminalOutput']) {
      const at = fmt.indexOf(`function ${fn}(`);
      assert.ok(at >= 0, fn);
      assert.match(fmt.slice(at, at + 160), /isWorkerDisplaySession\(session\)/, `${fn} must gate on isWorkerDisplaySession`);
    }
  });

  it('create-path worker exit drains queued raw bytes and flushes EOF before lifecycle retirement', () => {
    const exit = responseSrc.slice(responseSrc.indexOf('const onPtyExit = async'));
    const drain = exit.indexOf('runtime.session._drainPtyData(true)');
    const eof = exit.indexOf("processPtyData('\\n')");
    const retire = exit.indexOf('retireWorkerOnExit(runtime.session)');
    assert.ok(drain >= 0 && eof > drain && retire > eof);
  });
});
describe('WorkerStreamObserver: api_retry error_status', () => {
  it('a Claude error result whose text has no status takes http_status from the last api_retry error_status', () => {
    const observer = new WorkerStreamObserver({ agent: 'claude' });
    observer.feed(jsonl({ type: 'system', subtype: 'api_retry', attempt: 1, error_status: 429, error: 'rate_limited' }));
    observer.feed(jsonl({ type: 'result', subtype: 'error_during_execution', is_error: true, result: 'API Error: request failed' }));
    assert.equal(observer.terminal.ok, false);
    assert.equal(observer.terminal.http_status, 429);
  });

  it('a status present in the result text wins over the retry status', () => {
    const observer = new WorkerStreamObserver({ agent: 'claude' });
    observer.feed(jsonl({ type: 'system', subtype: 'api_retry', error_status: 429 }));
    observer.feed(jsonl({ type: 'result', subtype: 'error_during_execution', is_error: true, result: 'API Error: 503 Service Unavailable' }));
    assert.equal(observer.terminal.http_status, 503);
  });

  it('with no api_retry seen, a statusless error result keeps http_status null', () => {
    const observer = new WorkerStreamObserver({ agent: 'claude' });
    observer.feed(jsonl({ type: 'result', subtype: 'error_during_execution', is_error: true, result: 'boom' }));
    assert.equal(observer.terminal.http_status, null);
  });
});
describe('WorkerStreamObserver: tool activity counts', () => {
  it('deduplicates Claude tool IDs, counts explicit read tools, and keeps Bash separate', () => {
    const observer = new WorkerStreamObserver({ agent: 'claude' });
    const tool = (id, name) => ({ type: 'tool_use', id, name, input: { source: 'not-retained' } });
    observer.feed(jsonl({ type: 'assistant', message: { id: 'assistant-1', content: [tool('tool-read', 'Read'), tool('tool-bash', 'Bash')] } }));
    observer.feed(jsonl({ type: 'assistant', message: { id: 'assistant-2', content: [tool('tool-read', 'Read'), tool('tool-grep', 'Grep'), tool('tool-glob', 'Glob'), tool('tool-edit', 'Edit'), tool('tool-write', 'Write')] } }));
    assert.deepEqual(observer.toolCounts, { Read: 1, Bash: 1, Grep: 1, Glob: 1, Edit: 1, Write: 1 });
    assert.equal(observer.readToolCalls, 3);
    assert.equal(observer.bashCalls, 1);
    assert.equal(observer.writerActions, 0, 'tool_use is not proof a write completed');
    observer.toolCounts.Read = 99;
    assert.equal(observer.toolCounts.Read, 1, 'callers cannot mutate observer state');
  });

  it('counts completed Claude write intents once and observes 60 read/Bash calls without attributing writes', () => {
    const observer = new WorkerStreamObserver({ agent: 'claude' });
    for (let i = 0; i < 30; i += 1) {
      observer.feed(jsonl({ type: 'assistant', message: { id: `read-turn-${i}`, content: [
        { type: 'tool_use', id: `read-${i}`, name: 'Read' },
        { type: 'tool_use', id: `bash-${i}`, name: 'Bash' },
      ] } }));
    }
    assert.equal(observer.readToolCalls + observer.bashCalls, 60);
    assert.equal(observer.writerActions, 0);
    const tool = { type: 'tool_use', id: 'edit-1', name: 'Edit' };
    observer.feed(jsonl({ type: 'assistant', message: { id: 'write-turn', content: [tool, tool] } }));
    const result = { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'edit-1' }] } };
    observer.feed(jsonl(result));
    observer.feed(jsonl(result));
    assert.equal(observer.writerActions, 1, 'completion is deduplicated by stable tool ID');
  });

  it('does not attribute failed Claude write results and deduplicates successful results by tool ID', () => {
    const observer = new WorkerStreamObserver({ agent: 'claude' });
    observer.feed(jsonl({ type: 'assistant', message: { id: 'write-tools', content: [
      { type: 'tool_use', id: 'failed-edit', name: 'Edit' },
      { type: 'tool_use', id: 'good-write', name: 'Write' },
    ] } }));
    observer.feed(jsonl({ type: 'user', message: { content: [
      { type: 'tool_result', tool_use_id: 'failed-edit', is_error: true },
      { type: 'tool_result', tool_use_id: 'good-write', is_error: false },
      { type: 'tool_result', tool_use_id: 'good-write', is_error: false },
    ] } }));
    assert.equal(observer.writerActions, 1);
  });

  it('counts only successful status-bearing Codex file_change items as writer actions once', () => {
    const observer = new WorkerStreamObserver({ agent: 'codex' });
    observer.feed(jsonl({ type: 'item.completed', item: { id: 'change-1', type: 'file_change', status: 'completed' } }));
    observer.feed(jsonl({ type: 'item.completed', item: { id: 'change-failed', type: 'file_change', status: 'failed' } }));
    observer.feed(jsonl({ type: 'item.completed', item: { id: 'change-unknown', type: 'file_change' } }));
    observer.feed(jsonl({ type: 'item.completed', item: { id: 'change-1', type: 'file_change', status: 'completed' } }));
    assert.equal(observer.writerActions, 1);
    assert.equal(observer.bashCalls, 0);
  });

  it('counts completed Codex command and file-change items under their emitted item types', () => {
    const observer = new WorkerStreamObserver({ agent: 'codex' });
    const item = (id, type) => jsonl({ type: 'item.completed', item: { id, type, command: 'not-retained', changes: ['not-retained'] } });
    observer.feed(item('cmd-1', 'command_execution'));
    observer.feed(item('cmd-1', 'command_execution'));
    observer.feed(item('change-1', 'file_change'));
    observer.feed(item('mcp-1', 'mcp_tool_call'));
    assert.deepEqual(observer.toolCounts, { command_execution: 1, file_change: 1 });
    assert.equal(observer.bashCalls, 1);
    assert.equal(observer.readToolCalls, 0, 'a shell command is not treated as an explicit read');
  });

  it('tracks pending Claude Bash calls until their tool result, including failures', () => {
    const observer = new WorkerStreamObserver({ agent: 'claude' });
    observer.feed(jsonl({ type: 'assistant', message: { id: 'shell-turn', content: [
      { type: 'tool_use', id: 'shell-1', name: 'Bash' },
    ] } }));
    assert.equal(observer.pendingShellCalls, 1);
    assert.equal(observer.feed(jsonl({ type: 'user', message: { content: [
      { type: 'tool_result', tool_use_id: 'shell-1', is_error: true },
    ] } })), false, 'tool resolution does not change the turn-count contract');
    assert.equal(observer.pendingShellCalls, 0);
  });

  it('tracks Codex command_execution from item.started through item.completed and leaves missing IDs unknown', () => {
    const observer = new WorkerStreamObserver({ agent: 'codex' });
    observer.feed(jsonl({ type: 'item.started', item: { id: 'command-1', type: 'command_execution' } }));
    assert.equal(observer.pendingShellCalls, 1);
    observer.feed(jsonl({ type: 'item.completed', item: { id: 'command-1', type: 'command_execution' } }));
    assert.equal(observer.pendingShellCalls, 0);
    observer.feed(jsonl({ type: 'item.started', item: { type: 'command_execution' } }));
    assert.equal(observer.pendingShellCalls, null);
  });

  it('does not reopen completed shell actions when the provider replays duplicate IDs', () => {
    const claude = new WorkerStreamObserver({ agent: 'claude' });
    const bashCall = jsonl({ type: 'assistant', message: { id: 'same-assistant', content: [
      { type: 'tool_use', id: 'same-bash', name: 'Bash' },
    ] } });
    claude.feed(bashCall);
    claude.feed(jsonl({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'same-bash' }] } }));
    claude.feed(bashCall);
    assert.equal(claude.pendingShellCalls, 0);

    const codex = new WorkerStreamObserver({ agent: 'codex' });
    const started = jsonl({ type: 'item.started', item: { id: 'same-command', type: 'command_execution' } });
    codex.feed(started);
    codex.feed(jsonl({ type: 'item.completed', item: { id: 'same-command', type: 'command_execution' } }));
    codex.feed(started);
    assert.equal(codex.pendingShellCalls, 0);
  });
});
describe('captureWorkerProgress: injected git observations', () => {
  it('parses NUL-delimited numstat paths and leaves binary line counts unknown', async () => {
    const { captureWorkerProgress } = require('../lib/session-create/worker-progress');
    const commands = [];
    const result = await captureWorkerProgress('/tmp/worktree', {
      now: () => 1234,
      runGit: async (args, options) => {
        commands.push({ args, options });
        if (args[0] === 'status') return Buffer.from(' M line\nname\tfile.txt\0 M image.bin\0');
        if (args[0] === 'rev-parse') return Buffer.from('abc123\n');
        if (args.includes('--numstat')) return Buffer.from('4\t1\tline\nname\tfile.txt\0-\t-\timage.bin\0');
        if (args.includes('--binary')) return Buffer.from('patch body is internal only');
        throw new Error('unexpected git command');
      },
    });
    assert.deepEqual(result, {
      scope: 'workspace', editAttribution: 'unattributed_workspace', atMs: 1234, filesChanged: 2, linesAdded: null, linesRemoved: null,
      untrackedFiles: 0, fingerprint: result.fingerprint, changedPaths: ['image.bin', 'line\nname\tfile.txt'],
    });
    assert.match(result.fingerprint, /^[0-9a-f]{64}$/);
    assert.ok(commands.every(({ options }) => options.timeoutMs === 5000 && options.maxBufferBytes > 0));
  });

  it('returns unknown measurements on git failure without exposing process output', async () => {
    const { captureWorkerProgress } = require('../lib/session-create/worker-progress');
    const result = await captureWorkerProgress('/missing/repo', {
      now: () => 55,
      runGit: async () => { throw new Error('credential-shaped command output'); },
    });
    assert.deepEqual(result, {
      scope: 'workspace', editAttribution: 'unattributed_workspace', atMs: 55, filesChanged: null, linesAdded: null, linesRemoved: null,
      untrackedFiles: null, fingerprint: null, error: 'git_measurement_failed',
    });
  });

  it('marks incomplete untracked metadata when the observation limit is exceeded', async () => {
    const { captureWorkerProgress } = require('../lib/session-create/worker-progress');
    const records = Array.from({ length: 65 }, (_, i) => `?? file-${i}.txt\0`).join('');
    const result = await captureWorkerProgress('/tmp/worktree', {
      runGit: async (args) => {
        if (args[0] === 'status') return Buffer.from(records);
        if (args[0] === 'rev-parse') return Buffer.from('abc123\n');
        if (args.includes('--numstat')) return Buffer.alloc(0);
        if (args.includes('--binary')) return Buffer.alloc(0);
        throw new Error('unexpected git command');
      },
    });
    assert.equal(result.filesChanged, 65);
    assert.equal(result.untrackedFiles, 65);
    assert.equal(result.fingerprint, null);
    assert.equal(result.partial, true);
    assert.equal(result.error, 'untracked_metadata_limit');
    assert.equal(result.changedPaths.length, 65);
  });

  it('changedPaths is sorted and bounded at 256 with changedPathsTruncated beyond', async () => {
    const { captureWorkerProgress } = require('../lib/session-create/worker-progress');
    const names = Array.from({ length: 300 }, (_, i) => `f${String(299 - i).padStart(3, '0')}.js`);
    const result = await captureWorkerProgress('/tmp/worktree', {
      runGit: async (args) => {
        if (args[0] === 'status') return Buffer.from(names.map((n) => ` M ${n}\0`).join(''));
        if (args[0] === 'rev-parse') return Buffer.from('abc123\n');
        return Buffer.alloc(0);
      },
    });
    assert.equal(result.changedPaths.length, 256);
    assert.deepEqual(result.changedPaths, [...result.changedPaths].sort());
    assert.equal(result.changedPaths[0], 'f000.js');
    assert.equal(result.changedPathsTruncated, true);
    assert.equal('partial' in result, false, 'truncating the path list does not make the fingerprint incomparable');
  });

  it('keeps changed workspace fingerprints explicitly unattributed', async () => {
    const { captureWorkerProgress } = require('../lib/session-create/worker-progress');
    let revision = 0;
    const runGit = async (args) => {
      if (args[0] === 'status') return Buffer.from(' M shared.txt\0');
      if (args[0] === 'rev-parse') return Buffer.from('abc123\n');
      if (args.includes('--numstat')) return Buffer.from('1\t0\tshared.txt\0');
      if (args.includes('--binary')) return Buffer.from(`workspace changed by another actor ${revision++}`);
      throw new Error('unexpected git command');
    };
    const before = await captureWorkerProgress('/tmp/worktree', { runGit });
    const after = await captureWorkerProgress('/tmp/worktree', { runGit });
    assert.notEqual(before.fingerprint, after.fingerprint);
    assert.equal(after.editAttribution, 'unattributed_workspace');
    assert.equal(after.filesChanged, 1);
    assert.equal(after.linesAdded, 1, 'workspace diff statistics remain available');
  });
});
describe('captureWorkerProgress: owned paths', () => {
  const os = require('node:os');
  const { captureWorkerProgress: capture } = require('../lib/session-create/worker-progress');
  const { beforeEach, afterEach } = require('node:test');
  let dir; let fake;
  const captureWorkerProgress = (cwd, opts = {}) => capture(cwd, { runGit: fake.runGit, ...opts });
  const write = (rel, text) => { fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true }); fs.writeFileSync(path.join(dir, rel), text); };
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'worker-prog-'));
    write('a.js', 'a\n'); write('b.js', 'b\n'); write('src/c.js', 'c\n');
    fake = createFakeGit(dir, { 'a.js': 'a\n', 'b.js': 'b\n', 'src/c.js': 'c\n' });
  });
  afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

  it('an unowned edit leaves the owned fingerprint unchanged; an owned edit changes it', async () => {
    const base = await captureWorkerProgress(dir, { paths: ['a.js'] });
    assert.equal(base.scope, 'owned_paths');
    assert.equal(base.editAttribution, 'owned_paths');
    assert.equal(base.ownedFilesChanged, 0);
    write('b.js', 'b changed\n');
    const unowned = await captureWorkerProgress(dir, { paths: ['a.js'] });
    assert.equal(unowned.fingerprint, base.fingerprint);
    assert.equal(unowned.ownedFilesChanged, 0);
    write('a.js', 'a changed\n');
    const owned = await captureWorkerProgress(dir, { paths: ['a.js'] });
    assert.notEqual(owned.fingerprint, base.fingerprint);
    assert.equal(owned.ownedFilesChanged, 1);
  });

  it('untracked files outside the owned set are ignored; untracked under an owned directory path are counted', async () => {
    const base = await captureWorkerProgress(dir, { paths: ['a.js', 'src'] });
    write('stray.js', 'x\n');
    const outside = await captureWorkerProgress(dir, { paths: ['a.js', 'src'] });
    assert.equal(outside.fingerprint, base.fingerprint);
    assert.equal(outside.untrackedFiles, 0);
    write('src/new1.js', '1\n'); write('src/deep/new2.js', '2\n');
    write('a.js', 'edited\n');
    const inside = await captureWorkerProgress(dir, { paths: ['a.js', 'src'] });
    assert.notEqual(inside.fingerprint, base.fingerprint);
    assert.equal(inside.untrackedFiles, 2);
    assert.equal(inside.ownedFilesChanged, 3, 'equals the owned entries in git status --porcelain -- <paths>');
    const status = (await fake.runGit(['status', '--porcelain=v1', '-z', '--untracked-files=all', '--', 'a.js', 'src'])).toString('utf8').split(' ').filter(Boolean).length;
    assert.equal(inside.ownedFilesChanged, status, 'matches the owned entries git status reports under the pathspec');
    assert.ok(fake.calls.every((c) => c.includes('--') || c[0] === 'rev-parse'), 'every status/diff call carries the pathspec');
  });

  it('paths: null (or empty) is the workspace snapshot, byte-for-byte the historic keys', async () => {
    write('b.js', 'b changed\n');
    const legacy = await captureWorkerProgress(dir, { now: () => 5 });
    for (const arg of [null, []]) {
      const r = await captureWorkerProgress(dir, { now: () => 5, paths: arg });
      assert.deepEqual(r, legacy);
    }
    assert.equal(legacy.scope, 'workspace');
    assert.equal(legacy.editAttribution, 'unattributed_workspace');
    assert.equal('ownedFilesChanged' in legacy, false);
    assert.deepEqual(Object.keys(legacy).sort(), ['atMs', 'changedPaths', 'editAttribution', 'filesChanged', 'fingerprint', 'linesAdded', 'linesRemoved', 'scope', 'untrackedFiles']);
  });

  it('rejects absolute or escaping paths as owned_path_unsupported without running git', async () => {
    let calls = 0;
    for (const bad of ['/etc/passwd', '../outside.js']) {
      const r = await captureWorkerProgress(dir, { paths: [bad], runGit: async () => { calls += 1; return Buffer.alloc(0); } });
      assert.equal(r.error, 'owned_path_unsupported');
      assert.equal(r.fingerprint, null);
    }
    assert.equal(calls, 0);
  });
});
describe('captureWorkerProgress: abort signal', () => {
  const { captureWorkerProgress } = require('../lib/session-create/worker-progress');
  const happyGit = (calls) => async (args, options) => {
    calls.push({ args, options });
    if (args[0] === 'status') return Buffer.from(' M a.txt\0');
    if (args[0] === 'rev-parse') return Buffer.from('abc123\n');
    if (args.includes('--numstat')) return Buffer.from('1\t0\ta.txt\0');
    return Buffer.from('patch');
  };

  it('hands the signal to every git call', async () => {
    const calls = [];
    const controller = new AbortController();
    const result = await captureWorkerProgress('/tmp/worktree', { runGit: happyGit(calls), signal: controller.signal });
    assert.equal(result.error, undefined);
    assert.ok(calls.length >= 4);
    assert.ok(calls.every(({ options }) => options.signal === controller.signal));
  });

  it('an already-aborted signal returns the unknown snapshot without calling git', async () => {
    const calls = [];
    const controller = new AbortController();
    controller.abort();
    const result = await captureWorkerProgress('/tmp/worktree', { now: () => 7, runGit: happyGit(calls), signal: controller.signal });
    assert.deepEqual(calls, []);
    assert.equal(result.error, 'git_measurement_failed');
    assert.equal(result.fingerprint, null);
  });

  it('aborting between git commands stops before the next command', async () => {
    const calls = [];
    const controller = new AbortController();
    const git = happyGit(calls);
    const result = await captureWorkerProgress('/tmp/worktree', {
      signal: controller.signal,
      runGit: async (args, options) => { const out = await git(args, options); if (args[0] === 'rev-parse') controller.abort(); return out; },
    });
    assert.deepEqual(calls.map(({ args }) => args[0]), ['status', 'rev-parse']);
    assert.equal(result.error, 'git_measurement_failed');
  });
});
