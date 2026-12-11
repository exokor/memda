'use strict';

// Unit tests for lib/worker-replay-lib.js
// (pure transcript parsing/request building/SSE parsing/churn check/rendering) and an
// end-to-end run of bin/worker-replay.js's main() -- driven in-process (never via a
// child_process spawn: main() returns {code, error?} rather than calling
// process.exit(), specifically so this file never needs a real child spawn/listen and
// stays classified as unit by tools/classify-test-tier.js) -- against a fake
// Anthropic-face HTTP server (tests/helpers/fake-anthropic-face-server.js) on a leased
// port. The fixture transcript (tests/fixtures/worker-replay-transcript.jsonl) has 2
// prompt_snapshot attachments and 3 turns; the second snapshot (mid-run, before turn 3)
// adds a tool ("Bash") that is never actually invoked -- this is what makes the
// "default" setting churn while "mintools" (global tool_use names only) stays
// constant across all three turns.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');

const lib = require('../lib/worker-replay-lib');
const { main } = require('../bin/worker-replay');
const { startFakeAnthropicFaceServer } = require('./helpers/fake-anthropic-face-server');
const { pickPort } = require('./helpers/server-fixture');

// NOTE: ".jsonl-fixture", not ".jsonl" -- repo .gitignore has a blanket `*.jsonl`
// rule (transcripts/logs aren't normally committed); a checked-in fixture needs an
// extension that glob doesn't match.
const FIXTURE_PATH = path.join(__dirname, 'fixtures', 'worker-replay-transcript.jsonl-fixture');

// A second small fixture reproducing the real-transcript
// ordering that broke turn 0 -- a toolless prompt_snapshot right after the user
// brief (before the first reply), then the first tools-bearing snapshot only after
// the first tool_result comes back (before the second reply). 2 assistant reply
// groups (thinking+tool_use, then a lone text reply) -> 2 turns.
const TOOLLESS_FIXTURE_PATH = path.join(
  __dirname, 'fixtures', 'worker-replay-transcript-toolless-first.jsonl-fixture',
);

function withTmpDir(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'worker-replay-test-'));
  return fn(dir).finally(() => fs.rmSync(dir, { recursive: true, force: true }));
}

describe('worker-replay-lib: parseTranscript', () => {
  it('parses the fixture into 3 turns with the mid-run snapshot tool churn', () => {
    const text = fs.readFileSync(FIXTURE_PATH, 'utf8');
    const turns = lib.parseTranscript(text);
    assert.equal(turns.length, 3);
    assert.deepEqual(turns.map((t) => t.n), [1, 2, 3]);
    assert.deepEqual(turns.map((t) => t.tools.map((tt) => tt.name)), [
      ['Read', 'Write'],
      ['Read', 'Write'],
      ['Read', 'Write', 'Bash'],
    ]);
    assert.equal(turns[0].systemPrompt, 'You are a coding assistant.');
    assert.equal(turns[2].messages.length, 5);
  });

  it('collectToolUseNames returns only the tools actually invoked, globally', () => {
    const turns = lib.parseTranscript(fs.readFileSync(FIXTURE_PATH, 'utf8'));
    const names = lib.collectToolUseNames(turns);
    assert.deepEqual([...names].sort(), ['Read', 'Write']);
  });
});

describe('worker-replay-lib: parseTranscript -- toolless-first-snapshot ordering', () => {
  const text = fs.readFileSync(TOOLLESS_FIXTURE_PATH, 'utf8');

  it('turn count == number of assistant reply groups (2), not user-line count (2)', () => {
    const turns = lib.parseTranscript(text);
    // 2 user-role lines and 2 assistant reply groups in this fixture -- the real
    // 7/9-request transcripts named in the brief are where the counts actually
    // diverge (8 user lines but 7 replies, since two tool_results answered by one
    // reply were both logged as separate user lines); this fixture instead pins
    // down that turn 0 must not be dropped/duplicated by the boundary change.
    assert.equal(turns.length, 2);
    assert.deepEqual(turns.map((t) => t.n), [1, 2]);
    assert.equal(turns[0].messages.length, 1);
    assert.equal(turns[1].messages.length, 4);
  });

  it('turn 0 carries the tools of the first tools-bearing snapshot (backfilled)', () => {
    const turns = lib.parseTranscript(text);
    assert.deepEqual(turns[0].tools.map((t) => t.name), ['Read', 'Write']);
    assert.deepEqual(turns[1].tools.map((t) => t.name), ['Read', 'Write']);
    // The toolless snapshot's systemPrompt was already in effect by the time
    // turn 0's request went out -- no backfill needed for it, only for tools.
    assert.equal(turns[0].systemPrompt, 'You are a coding assistant.');
  });

  it('no tool-set churn reported for this fixture', () => {
    const setting = lib.parseSettingSpec('default');
    const rows = turns_ => turns_.map((t) => {
      const built = lib.buildRequestForTurn(t, setting, { model: 'm' });
      return lib.buildRow({ turn: t, setting, nTools: built.nTools, timing: null, summary: null });
    });
    const churn = lib.checkToolChurn(rows(lib.parseTranscript(text)));
    assert.equal(churn, null);
  });
});

describe('worker-replay-lib: buildRequestForTurn', () => {
  const turns = lib.parseTranscript(fs.readFileSync(FIXTURE_PATH, 'utf8'));
  const mintoolsNames = lib.collectToolUseNames(turns);

  it('default setting sends every tool in the active snapshot, unfiltered', () => {
    const setting = lib.parseSettingSpec('default');
    const built = turns.map((t) => lib.buildRequestForTurn(t, setting, { model: 'm', mintoolsNames }));
    assert.deepEqual(built.map((b) => b.nTools), [2, 2, 3]);
    assert.equal(built[0].body.output_config, undefined);
  });

  it('sends WORKER_MAX_TOKENS (32000), not a truncated default, when the transcript records no max_tokens', () => {
    const setting = lib.parseSettingSpec('default');
    for (const turn of turns) {
      const built = lib.buildRequestForTurn(turn, setting, { model: 'm', mintoolsNames });
      assert.equal(built.body.max_tokens, lib.WORKER_MAX_TOKENS);
      assert.equal(built.body.max_tokens, 32000);
    }
  });

  it("mintools filters to the fixture's globally-used tools, constant across turns", () => {
    const setting = lib.parseSettingSpec('mintools');
    const built = turns.map((t) => lib.buildRequestForTurn(t, setting, { model: 'm', mintoolsNames }));
    assert.deepEqual(built.map((b) => b.nTools), [2, 2, 2]);
    assert.deepEqual(built[2].toolNames.sort(), ['Read', 'Write']);
  });

  it('an effort setting sets output_config.effort (proxy path)', () => {
    const setting = lib.parseSettingSpec('low+mintools');
    const built = lib.buildRequestForTurn(turns[0], setting, { model: 'm', mintoolsNames });
    assert.deepEqual(built.body.output_config, { effort: 'low' });
    assert.equal(built.nTools, 2);
  });

  it('prefers a recorded max_tokens (reference over snapshot) over WORKER_MAX_TOKENS', () => {
    const setting = lib.parseSettingSpec('default');
    const base = turns[0];
    const withSnapshotValue = { ...base, snapshotMaxTokens: 8192 };
    assert.equal(
      lib.buildRequestForTurn(withSnapshotValue, setting, { model: 'm', mintoolsNames }).body.max_tokens,
      8192,
    );
    const withReferenceValue = {
      ...base,
      snapshotMaxTokens: 8192,
      reference: { usage: null, maxTokens: 16384 },
    };
    assert.equal(
      lib.buildRequestForTurn(withReferenceValue, setting, { model: 'm', mintoolsNames }).body.max_tokens,
      16384,
    );
  });

  it('renames the transcript tool schema key to input_schema for the outgoing request', () => {
    const setting = lib.parseSettingSpec('default');
    const built = lib.buildRequestForTurn(turns[0], setting, { model: 'm', mintoolsNames });
    assert.ok(built.body.tools[0].input_schema);
    assert.equal(built.body.tools[0].schema, undefined);
  });
});

describe('worker-replay-lib: checkToolChurn', () => {
  it('flags a differing n_tools between consecutive turns under one setting', () => {
    const churn = lib.checkToolChurn([
      { setting: 'default', turn: 1, n_tools: 2 },
      { setting: 'default', turn: 2, n_tools: 2 },
      { setting: 'default', turn: 3, n_tools: 3 },
    ]);
    assert.deepEqual(churn, { setting: 'default', turnA: 2, turnB: 3, nToolsA: 2, nToolsB: 3 });
  });

  it('returns null when n_tools is constant within every setting', () => {
    const churn = lib.checkToolChurn([
      { setting: 'mintools', turn: 1, n_tools: 2 },
      { setting: 'mintools', turn: 2, n_tools: 2 },
      { setting: 'mintools', turn: 3, n_tools: 2 },
    ]);
    assert.equal(churn, null);
  });
});

describe('worker-replay-lib: SSE parsing', () => {
  it('parses message_start/content_block/message_delta into a summary, carrying cached_tok', () => {
    const text = [
      'event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":42,"cache_read_input_tokens":7}}}\n\n',
      'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"tool_use","id":"t1","name":"Read"}}\n\n',
      'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"hmm"}}\n\n',
      'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"tool_use"},"usage":{"input_tokens":42,"cache_read_input_tokens":7,"output_tokens":5}}\n\n',
      'event: message_stop\ndata: {"type":"message_stop"}\n\n',
    ].join('');
    const summary = lib.summarizeAnthropicEvents(lib.parseAnthropicSseEvents(text));
    assert.equal(summary.promptTok, 42);
    assert.equal(summary.cachedTok, 7);
    assert.equal(summary.completionTok, 5);
    assert.equal(summary.toolCalls, 1);
    assert.deepEqual(summary.toolNames, ['Read']);
    assert.equal(summary.reasoningChars, 3);
    assert.equal(summary.finish, 'tool_use');
  });
});

describe('worker-replay-lib: parseArgv', () => {
  it('refuses a primary port', () => {
    assert.throws(
      () => lib.parseArgv(['--transcript', 'x.jsonl', '--port', '3456', '--route', 'a', '--model', 'm']),
      /refusing port 3456/,
    );
  });

  it('rejects --effort-via body with a clear message', () => {
    assert.throws(
      () => lib.parseArgv(['--transcript', 'x.jsonl', '--port', '9999', '--route', 'a', '--model', 'm', '--effort-via', 'body']),
      /--effort-via body is not implemented/,
    );
  });

  it('parses --turns 0-21 style ranges and filters turns', () => {
    const opts = lib.parseArgv(['--transcript', 'x.jsonl', '--port', '9999', '--route', 'a', '--model', 'm', '--turns', '1-2']);
    assert.deepEqual(opts.turnsRange, { start: 1, end: 2 });
    const turns = lib.parseTranscript(fs.readFileSync(FIXTURE_PATH, 'utf8'));
    const filtered = lib.filterTurnsByRange(turns, opts.turnsRange);
    assert.deepEqual(filtered.map((t) => t.n), [1, 2]);
  });
});

describe('bin/worker-replay.js: main() end-to-end against a fake Anthropic face', () => {
  it('writes rows with the expected schema for a non-churning setting', async (t) => {
    const fake = await startFakeAnthropicFaceServer();
    t.after(() => fake.close());
    const prior = process.env.ANTHROPIC_AUTH_TOKEN;
    process.env.ANTHROPIC_AUTH_TOKEN = 'tok123';
    t.after(() => {
      if (prior === undefined) delete process.env.ANTHROPIC_AUTH_TOKEN;
      else process.env.ANTHROPIC_AUTH_TOKEN = prior;
    });

    await withTmpDir(async (outDir) => {
      const result = await main([
        '--transcript', FIXTURE_PATH,
        '--port', String(fake.port),
        '--route', 'test-route',
        '--model', 'test-model',
        '--settings', 'mintools',
        '--out', outDir,
      ]);
      assert.equal(result.code, 0, result.error);

      const jsonlPath = path.join(outDir, 'replay-test-route.jsonl');
      const rows = fs.readFileSync(jsonlPath, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
      assert.equal(rows.length, 3);
      for (const row of rows) {
        assert.equal(row.setting, 'mintools');
        assert.equal(row.n_tools, 2);
        assert.equal(row.prompt_tok, 42);
        assert.equal(row.cached_tok, 7);
        assert.equal(row.completion_tok, 5);
        assert.equal(row.finish, 'tool_use');
        assert.ok(Number.isFinite(row.wall_ms));
        assert.ok(Number.isFinite(row.ttft_ms));
      }

      const mdPath = path.join(outDir, 'replay-test-route.md');
      const md = fs.readFileSync(mdPath, 'utf8');
      assert.match(md, /mintools/);

      assert.equal(fake.requests.length, 3);
      assert.equal(fake.requests[0].tools.length, 2);
      assert.equal(fake.requests[0].messages[0].role, 'user');
      assert.equal(fake.requests[0].output_config, undefined);
    });
  });

  it('returns code 2 on tool-set churn before sending any request', async (t) => {
    const fake = await startFakeAnthropicFaceServer();
    t.after(() => fake.close());

    await withTmpDir(async (outDir) => {
      const result = await main([
        '--transcript', FIXTURE_PATH,
        '--port', String(fake.port),
        '--route', 'test-route',
        '--model', 'test-model',
        '--settings', 'default',
        '--out', outDir,
      ]);
      assert.equal(result.code, 2);
      assert.match(result.error, /tool-set churn/);
      assert.equal(fake.requests.length, 0);
    });
  });

  it('returns code 1 on a connection refused (no server listening)', async () => {
    await withTmpDir(async (outDir) => {
      // Lease-then-close a real ephemeral port so nothing is listening on it.
      const { port, server } = await pickPort();
      if (server) await new Promise((resolve) => server.close(resolve));

      const result = await main([
        '--transcript', FIXTURE_PATH,
        '--port', String(port),
        '--route', 'test-route',
        '--model', 'test-model',
        '--settings', 'mintools',
        '--out', outDir,
      ]);
      assert.equal(result.code, 1);
      assert.match(result.error, /transport error/);
    });
  });

  it('returns code 1 refusing a primary port before touching the network', async () => {
    await withTmpDir(async (outDir) => {
      const result = await main([
        '--transcript', FIXTURE_PATH,
        '--port', '3457',
        '--route', 'test-route',
        '--model', 'test-model',
        '--out', outDir,
      ]);
      assert.equal(result.code, 1);
      assert.match(result.error, /refusing port 3457/);
    });
  });
});
