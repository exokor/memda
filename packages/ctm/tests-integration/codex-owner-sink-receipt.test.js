'use strict';

// The publish gate's CODEX seam, end to end over the REAL routes bin/codex-workspace-hook.js and
// bin/codex-lead-work-hook.js post to —
//
//   (regression) a Codex turn runs a `Read`, then `memda_writing_check` on a 40-word draft
//        (the PostToolUse body the fixed hook sends), then an owner sink of the same 40 words -> the
//        sink is ALLOWED. Before the fix this denied: the Codex PostToolUse feed recorded the turn
//        start but never the check's receipt, so `ownerSinkVerdict` answered SINK_REASON for every
//        Codex send of 25+ words made after any tool call in the turn.
//   The same turn without the check -> denied with the existing "run the check" reason.
//   The check ran with `evidence.status: 'skipped'` -> denied with SOURCE_SKIPPED_REASON.
//   The check returned one blocking finding whose claim is a sentence of the draft -> denied
//        with the source-blocked reason naming the sentence; a re-check that disputes it -> allowed.
//   A PostToolUse whose forwarded payload has no `tool_response` at all -> the receipt is still
//        recorded (status `unknown`) and the sink is allowed.
//   The check is the turn's FIRST tool call -> the receipt is still recorded and the sink allowed.
//   The hook BINARY (a real child process against a local stub server) forwards a `payload` on
//        the check tool alone; every other tool's body is byte-identical to the pre-change body.
//   An over-bound `tool_response` -> the forwarded payload keeps `tool_input` and drops
//        `tool_response` (the bound; the draft still records a receipt).
//
// The B group below is the LONG-DOCUMENT case (hook bodies over 100 KB) and drives the REAL routes
// over real HTTP, so lib/api/ingress.js#collectHook's body bound is genuinely exercised:
//
//   (regression) The Claude seam: a turn start, a `memda_writing_check` PostToolUse whose draft
//        is 150000+ characters, then an owner-sink PreToolUse of the same text -> the send is
//        ALLOWED. Before the fix BOTH bodies exceeded collectHook's 100000-character bound and were
//        destroyed, so no receipt was recorded and the gate denied the send forever.
//   The same on the Codex routes.
//   The same 150 KB check body WITHOUT the header -> destroyed exactly as before (the receipt is
//        never recorded, so the later sink is refused with the "run the check" reason).
//   A 4.5 MB body WITH the header -> still refused (over the chosen limit; the limit is 4e6).
//   The wrapper binaries: the header is on the writing check's PostToolUse and on the owner-sink
//        `menu` request, and absent on every other request.
//   The sites that spell the header name and its values agree (no shared module: these are hot
//        per-call hook binaries that pull in no module graph).
//   A 150 KB sink PreToolUse in a turn that ran NO check -> denied with the existing "run the
//        check" reason (before the fix the request was destroyed, so it got no verdict at all).
//   A Codex PreToolUse whose stdin is larger than the hook's read bound still reaches the gate
//        (the former 100000-byte bound dropped the call WHOLE, so a long sink ran UNGATED).
//   The body the REAL wrapper sends for a checked 150000-character document is
//        ADMITTED on the Claude seam and on the Codex seam; with a blocking finding whose sentence
//        lies past character 20000 it is denied with the source-blocked reason naming that sentence,
//        on both seams. The pre-fix behavior was the opposite (a 20000-character prefix does not cover a
//        150000-character draft, so the send was refused with the "run the check" reason and a
//        blocking sentence past character 20000 was invisible to the gate).
//   `owner_sink.truncated: true` -> denied with the too-long reason, on both seams, with and
//        without a covering check; the 25-word exemption still wins (`words: 10`) -> allowed.
//   The REAL wrappers against a stub CTM: a 150000-character sink is sent WHOLE (no `truncated`
//        key, header `owner-sink`); a 900000-character sink is capped at 800000 and flagged; every
//        body stays under the receiver's bound.
//   Worst-case JSON escaping — 800000 characters of nothing but `"` and newline, the
//        one text that quadruples inside the body — as a SINK through each wrapper: the body stays
//        under 4e6, the text arrives WHOLE (`text.length === 800000`, no `truncated`), and driven into
//        the real route after a covering check of the same text the send is ALLOWED on both seams.
//        The pre-fix behavior was the opposite on the Claude seam (the body was destroyed, so the sink got no
//        verdict at all): the fix rebuilds `payload` without the raw tool input before it ever cuts the
//        text.
//   The same worst-case text as a CHECK PostToolUse through bin/claude-hook.js and
//        bin/codex-workspace-hook.js: the body stays under 4e6 and the forwarded payload still holds
//        the WHOLE draft; driven into the real routes it records the receipt the covering check uses.
//   800001 worst-case characters as a sink through each wrapper -> flagged `truncated`
//        and the route answers the too-long reason; 2000000 characters of ordinary prose -> the same,
//        with every body under 4e6.
//   A 300-character sink -> the body and `owner_sink` key sets are exactly what they were before
//        the fix (no `truncated` key), and the Claude wrapper still declares `owner-sink`.
//
// Drive the Codex routes directly, so the Claude seam (observeLeadWork) is never called
// there; the B group is the only place a real Claude route is exercised, over HTTP.
//
// @test-inputs: ../lib/api/ingress.js ../lib/owner-sink-evidence.js ../lib/turn-route-ledger.js ../bin/codex-workspace-hook.js ../bin/codex-lead-work-hook.js ../bin/claude-hook.js ../../shared/owner-sinks.js

const { test, describe, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const path = require('node:path');
const { spawn } = require('node:child_process');

const ingress = require('../lib/api/ingress');
const ownerSinks = require('@memda/shared/owner-sinks');

const SESSION = 'sess-codex-receipt-1';
const TURN = 'turn-codex-receipt-1';
const CHECK_TOOL = 'mcp__memda__memda_writing_check';
const SLACK_TOOL = 'mcp__slack__slack_send_message';
// The reason the gate answers with when the turn ran no covering check for THIS sink's
// surface (lib/api/ingress.js: ownerSinks.sinkReason names the destination). The fixture's sinks are
// Slack sends, so the denial is the chat one — read from the ONE source, never re-typed here.
const SINK_REASON = ownerSinks.sinkReason('slack');

// Invented text only (repo fixture rule).
const WORDS = Array.from({ length: 40 }, (_, i) => `word${i}`);
const FORTY_WORDS = WORDS.join(' ');
// A sentence of the draft a verified source quote contradicts (the `blockedClaim` membership test).
const CLAIM = WORDS.slice(4, 9).join(' '); // 'word4 word5 word6 word7 word8'

const HOOK_BIN = require.resolve('../bin/codex-workspace-hook.js');

let previousGate;
let previousSourceGate;

before(() => {
  // Pin the two gate flags INSIDE this test process (never the shell): the routes read them through
  // lib/env-flags.js, and an ambient CTM_SOURCE_GATE=0 would silently turn the checks green for the
  // wrong reason. Restored in after().
  previousGate = process.env.CTM_OWNER_SINK_GATE;
  previousSourceGate = process.env.CTM_SOURCE_GATE;
  process.env.CTM_OWNER_SINK_GATE = '1';
  process.env.CTM_SOURCE_GATE = '1';
});

after(() => {
  if (previousGate === undefined) delete process.env.CTM_OWNER_SINK_GATE;
  else process.env.CTM_OWNER_SINK_GATE = previousGate;
  if (previousSourceGate === undefined) delete process.env.CTM_SOURCE_GATE;
  else process.env.CTM_SOURCE_GATE = previousSourceGate;
});

beforeEach(() => {
  ingress._resetOwnerSinkGateForTest();
  ingress._resetCodexTurnBoundaryForTest();
});

function requestStub(body) {
  return {
    headers: {},
    on(event, cb) { if (event === 'data') cb(body); if (event === 'end') cb(); },
  };
}

function responseRecorder() {
  return {
    status: 0,
    body: '',
    writeHead(status) { this.status = status; return this; },
    end(body) { this.body = String(body || ''); return this; },
  };
}

function deps(overrides = {}) {
  return {
    isLocalhost: () => true,
    telemetryReceiver: { hookClaude: () => null, hookCodexStop: () => {} },
    observeHookCwd: () => {},
    observeWorkspaceActivity: () => {},
    recordSessionDiagnostic: () => {},
    dbModule: { getWorkerSession: () => null, recordSessionEditPath: () => {}, listLiveWorkerSessions: () => [] },
    getSession: () => ({ id: SESSION, cwd: '/proj/repo' }),
    // The ledger is not the subject here; a recorder keeps the route's best-effort write off a DB.
    turnRouteLedger: { recordToolCall: () => {}, recordEditPath: () => {} },
    ...overrides,
  };
}

/** Drive the PostToolUse feed (`/hook/codex/stop`) exactly as bin/codex-workspace-hook.js posts it. */
function driveCodexPostToolUse(payload, overrides = {}) {
  ingress.configure(deps(overrides));
  const res = responseRecorder();
  ingress.handleCodexHook(requestStub(JSON.stringify(payload)), res, new URL('http://localhost/hook/codex/stop'));
  return { status: res.status };
}

/** Drive the PreToolUse seam (`/hook/codex/pre-tool-use`) exactly as bin/codex-lead-work-hook.js posts. */
function driveCodexPreToolUse(payload, overrides = {}) {
  ingress.configure(deps(overrides));
  const res = responseRecorder();
  ingress.handleCodexPreToolUse(requestStub(JSON.stringify(payload)), res, new URL('http://localhost/hook/codex/pre-tool-use'));
  return { answer: res.body ? JSON.parse(res.body) : null, status: res.status };
}

/**
 * The PostToolUse body bin/codex-workspace-hook.js posts after this change: the same structured
 * fields it always sent, plus `payload` — the provider's own `{ tool_name, tool_input, tool_response }`
 * JSON for the writing check (the one place the draft and the check's result reach CTM on this wire).
 */
function codexPostToolUseBody(toolName, toolInput, toolResponse) {
  const raw = { tool_name: toolName, tool_input: toolInput };
  if (toolResponse !== undefined) raw.tool_response = toolResponse;
  const body = {
    ctm_id: SESSION,
    session_id: 'codex-thread-receipt',
    'thread-id': 'codex-thread-receipt',
    hook_event_name: 'PostToolUse',
    tool_use_id: '',
    tool_name: toolName,
    turn_id: TURN,
    agent_id: '',
    cwd: '/proj/repo',
    tool_input: { file_path: '', filePath: '', cwd: '', workdir: '' },
  };
  if (toolName.endsWith('memda_writing_check')) body.payload = JSON.stringify(raw);
  return body;
}

/** The Codex PreToolUse sink body bin/codex-lead-work-hook.js:run posts (its `owner_sink` field). */
function codexSinkPayload(text, { turnId = TURN, sessionId = SESSION } = {}) {
  const verdict = ownerSinks.isOwnerSink({ toolName: SLACK_TOOL, toolInput: { channel: 'C0FIXTURE', text } });
  const sink = { surface: verdict.surface, words: ownerSinks.wordCount(verdict.text) };
  if (typeof verdict.text === 'string' && verdict.text) sink.text = verdict.text;
  return {
    ctm_id: sessionId,
    session_id: 'codex-thread-receipt',
    tool_name: SLACK_TOOL,
    cwd: '/proj/repo',
    command: '',
    patch_paths: [],
    turn_id: turnId,
    owner_sink: sink,
  };
}

/** The evidence block a check returns (counts and closed-vocabulary values only). */
function evidenceBlock({ status = 'ran', findings = [], gaps = [] } = {}) {
  return {
    status,
    ok: !findings.some((finding) => finding && finding.severity === 'blocking' && finding.disputed !== true),
    findings,
    unused_source_facts: [],
    sources: {},
    coverage: { gaps },
  };
}

/** One blocking finding whose claim is `claim`, with the verified quote and its source. */
function blockingFinding(claim, { disputed = false } = {}) {
  return {
    code: 'absence_contradicted',
    severity: 'blocking',
    claim,
    quote: FORTY_WORDS,
    quote_verified: true,
    source: 'fixture-packet',
    disputed,
  };
}

/** Run the real hook binary as a child against the stub server, with `hook` JSON on stdin. */
function runWorkspaceHook(port, hook) {
  return new Promise((resolve) => {
    const env = { ...process.env, CTM_SESSION_ID: SESSION };
    // The binary prefers CODEX_THREAD_ID over the hook's own session_id; clear it so the fixture's
    // session_id is what CTM reads (never an ambient value from the caller's shell).
    delete env.CODEX_THREAD_ID;
    const child = spawn(process.execPath, [HOOK_BIN, String(port)], { env, stdio: ['pipe', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    child.stdout.on('data', (chunk) => { out += chunk; });
    child.stderr.on('data', (chunk) => { err += chunk; });
    child.on('close', (code) => resolve({ code, out, err }));
    child.stdin.end(JSON.stringify(hook));
  });
}

describe('a Codex turn that ran the check admits the same 40-word sink', () => {
  test('Read, then the check, then the sink -> allowed', () => {
    driveCodexPostToolUse(codexPostToolUseBody('Read', { file_path: '/proj/repo/lib/x.js' }, undefined));
    driveCodexPostToolUse(codexPostToolUseBody(CHECK_TOOL, { draft: FORTY_WORDS, surface: 'slack' }, { evidence: evidenceBlock({ findings: [] }) }));

    const { status, answer } = driveCodexPreToolUse(codexSinkPayload(FORTY_WORDS));
    assert.equal(status, 200);
    assert.equal(answer.decision, 'allow', `the covering check admits the send (got ${JSON.stringify(answer)})`);
  });
});

describe('the same turn without the check is denied', () => {
  test('Read, then the sink -> denied with the "run the check" reason', () => {
    driveCodexPostToolUse(codexPostToolUseBody('Read', { file_path: '/proj/repo/lib/x.js' }, undefined));

    const { answer } = driveCodexPreToolUse(codexSinkPayload(FORTY_WORDS));
    assert.equal(answer.decision, 'deny');
    assert.ok(answer.reason.startsWith(SINK_REASON), `got: ${answer.reason}`);
  });
});

describe('a covering check whose source comparison was skipped denies', () => {
  test('status "skipped" -> SOURCE_SKIPPED_REASON', () => {
    driveCodexPostToolUse(codexPostToolUseBody('Read', { file_path: '/proj/repo/lib/x.js' }, undefined));
    driveCodexPostToolUse(codexPostToolUseBody(CHECK_TOOL, { draft: FORTY_WORDS, surface: 'slack' }, { evidence: evidenceBlock({ status: 'skipped', findings: [] }) }));

    const { answer } = driveCodexPreToolUse(codexSinkPayload(FORTY_WORDS));
    assert.equal(answer.decision, 'deny');
    assert.equal(answer.reason, ownerSinks.SOURCE_SKIPPED_REASON);
  });
});

describe('a blocking claim denies, and a disputed re-check clears it', () => {
  test('the reason names the sentence; a disputed finding allows the resend', () => {
    driveCodexPostToolUse(codexPostToolUseBody('Read', { file_path: '/proj/repo/lib/x.js' }, undefined));
    driveCodexPostToolUse(codexPostToolUseBody(CHECK_TOOL, { draft: FORTY_WORDS, surface: 'slack' }, { evidence: evidenceBlock({ findings: [blockingFinding(CLAIM)] }) }));

    const blocked = driveCodexPreToolUse(codexSinkPayload(FORTY_WORDS));
    assert.equal(blocked.answer.decision, 'deny');
    assert.equal(blocked.answer.reason, ownerSinks.sourceBlockedReason(CLAIM));
    assert.ok(blocked.answer.reason.includes(CLAIM), 'the reason names the contradicted sentence');

    // A re-check of the same draft that disputes the same finding clears the send.
    driveCodexPostToolUse(codexPostToolUseBody(CHECK_TOOL, { draft: FORTY_WORDS, surface: 'slack' }, { evidence: evidenceBlock({ findings: [blockingFinding(CLAIM, { disputed: true })] }) }));
    const cleared = driveCodexPreToolUse(codexSinkPayload(FORTY_WORDS));
    assert.equal(cleared.answer.decision, 'allow', 'the dispute clears the claim');
  });
});

describe('a build that sends no tool_response still records the receipt', () => {
  test('payload with tool_input only -> allowed (status unknown)', () => {
    driveCodexPostToolUse(codexPostToolUseBody('Read', { file_path: '/proj/repo/lib/x.js' }, undefined));
    const body = codexPostToolUseBody(CHECK_TOOL, { draft: FORTY_WORDS, surface: 'slack' }, undefined);
    assert.equal('tool_response' in JSON.parse(body.payload), false, 'the fixture really omits the result');
    driveCodexPostToolUse(body);

    const { answer } = driveCodexPreToolUse(codexSinkPayload(FORTY_WORDS));
    assert.equal(answer.decision, 'allow', `an unreadable result records "unknown" and never denies (got ${JSON.stringify(answer)})`);
  });
});

describe('a check that is the turn\'s FIRST tool call still records both', () => {
  test('the check alone opens the turn and records the receipt -> allowed', () => {
    driveCodexPostToolUse(codexPostToolUseBody(CHECK_TOOL, { draft: FORTY_WORDS, surface: 'slack' }, { evidence: evidenceBlock({ findings: [] }) }));

    const { answer } = driveCodexPreToolUse(codexSinkPayload(FORTY_WORDS));
    assert.equal(answer.decision, 'allow');
  });
});

describe('the hook binary forwards `payload` for the writing check alone', () => {
  let server;
  let port;
  let seen;

  before(async () => {
    seen = [];
    server = http.createServer((req, res) => {
      let body = '';
      req.on('data', (chunk) => { body += chunk; });
      req.on('end', () => {
        seen.push({ url: req.url, body: JSON.parse(body) });
        res.writeHead(200, { 'Content-Type': 'application/json' }).end('{}');
      });
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    port = server.address().port;
  });

  after(async () => { await new Promise((resolve) => server.close(resolve)); });

  test('the check body carries the raw draft and result; the Read body is the pre-change body', async () => {
    seen.length = 0;
    const evidence = evidenceBlock({ findings: [] });
    const checkHook = { session_id: 'codex-thread-receipt', tool_name: CHECK_TOOL, tool_input: { draft: FORTY_WORDS }, tool_response: { evidence }, turn_id: TURN };
    const checkRun = await runWorkspaceHook(port, checkHook);
    assert.equal(checkRun.code, 0, checkRun.err);

    const readHook = { session_id: 'codex-thread-receipt', tool_name: 'Read', tool_input: { file_path: '/proj/repo/lib/x.js' }, cwd: '/proj/repo', turn_id: TURN };
    const readRun = await runWorkspaceHook(port, readHook);
    assert.equal(readRun.code, 0, readRun.err);
    assert.equal(seen.length, 2, 'both runs reached the stub server');

    for (const hit of seen) assert.equal(hit.url, '/hook/codex/stop');

    // The check body: `payload` is the provider's own JSON, draft and result intact.
    const checkBody = seen[0].body;
    assert.equal(typeof checkBody.payload, 'string', 'the check carries a payload string');
    const forwarded = JSON.parse(checkBody.payload);
    assert.equal(forwarded.tool_name, CHECK_TOOL);
    assert.deepEqual(forwarded.tool_input, { draft: FORTY_WORDS });
    assert.deepEqual(forwarded.tool_response, { evidence });

    // The Read body: no `payload` key at all, and byte-identical to the pre-change body.
    const readBody = seen[1].body;
    assert.equal('payload' in readBody, false);
    assert.deepEqual(
      Object.keys(readBody).sort(),
      ['agent_id', 'ctm_id', 'cwd', 'hook_event_name', 'session_id', 'thread-id', 'tool_input', 'tool_name', 'tool_use_id', 'turn_id'],
    );
    const preChange = JSON.stringify({
      ctm_id: SESSION,
      session_id: 'codex-thread-receipt',
      'thread-id': 'codex-thread-receipt',
      hook_event_name: 'PostToolUse',
      tool_use_id: '',
      tool_name: 'Read',
      turn_id: TURN,
      agent_id: '',
      cwd: '/proj/repo',
      tool_input: { file_path: '/proj/repo/lib/x.js', filePath: '', cwd: '', workdir: '' },
    });
    assert.equal(JSON.stringify(readBody), preChange);
  });
});

describe('an over-bound tool_response is dropped from the forwarded payload', () => {
  let server;
  let port;
  let seen;

  before(async () => {
    seen = [];
    server = http.createServer((req, res) => {
      let body = '';
      req.on('data', (chunk) => { body += chunk; });
      req.on('end', () => { seen.push({ body: JSON.parse(body) }); res.writeHead(200, { 'Content-Type': 'application/json' }).end('{}'); });
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    port = server.address().port;
  });

  after(async () => { await new Promise((resolve) => server.close(resolve)); });

  test('an over-bound result -> payload has tool_input and no tool_response', async () => {
    seen.length = 0;
    // The forwarded bound is 1800000 characters (bin/codex-workspace-hook.js#MAX_FORWARDED_PAYLOAD_CHARS,
    // raised so a long document's whole body stays under the receiver's 2e6 limit), so the fixture must
    // exceed THAT to exercise the drop.
    const hook = { session_id: 'codex-thread-receipt', tool_name: CHECK_TOOL, tool_input: { draft: FORTY_WORDS }, tool_response: 'x'.repeat(2000000), turn_id: TURN };
    const run = await runWorkspaceHook(port, hook);
    assert.equal(run.code, 0, run.err);
    assert.equal(seen.length, 1, 'the oversized result still produced a body');

    const forwarded = JSON.parse(seen[0].body.payload);
    assert.deepEqual(forwarded.tool_input, { draft: FORTY_WORDS });
    assert.equal('tool_response' in forwarded, false);
  });
});

// ── B: the publish gate on a LONG DOCUMENT (hook bodies over 100 KB) ─────────────────────────────
// lib/api/ingress.js#collectHook reads every hook body through collectJsonBody, whose historical
// bound is 100000 characters: a larger body is `req.destroy()`ed, so the route answers NOTHING (the
// wrapper sees a reset connection) and the turn records no receipt. Two calls the gate depends on can
// legitimately be that large — the writing check's PostToolUse (draft AND result) and the owner-sink
// PreToolUse that carries the published text. The wrappers now declare those two kinds with the
// `x-ctm-hook-kind` header and collectHook raises the bound to 2e6 for them alone. These tests drive
// the REAL routes over real HTTP, so the bound is genuinely exercised.

const HOOK_KIND_HEADER = 'x-ctm-hook-kind';
const WRITING_CHECK_KIND_HEADERS = { [HOOK_KIND_HEADER]: 'writing-check' };
const OWNER_SINK_KIND_HEADERS = { [HOOK_KIND_HEADER]: 'owner-sink' };
// The reason lib/api/ingress.js#TOO_LONG_SINK_REASON answers for a truncated sink. Spelled
// here as the contract literal; another pin holds the source's own constant to it.
const TOO_LONG_REASON = 'This text is longer than the owner-publish check can compare in one call. Send it in smaller parts and run memda_writing_check on each part first.';
// The wrapper's own text cap (bin/claude-hook.js / bin/codex-lead-work-hook.js).
const WRAPPER_TEXT_MAX = 800000;
// The receiver's per-request bound for the two document kinds, and the bound the wrappers keep
// themselves under (bin/claude-hook.js#HOOK_BODY_SAFE_MAX / bin/codex-lead-work-hook.js). Both are
// contract constants here as well as in the sources.
const RECEIVER_BODY_LIMIT = 4e6;
const WRAPPER_BODY_SAFE_MAX = 3800000;

/**
 * `n` characters that are the JSON-escaping worst case: `"` and newline are the two characters that one
 * level of JSON escaping doubles (and that a JSON string embedded in a JSON string quadruples, which is
 * what happens to the `payload` copy). A prose prefix carries the 25-word floor — a text of ONLY quotes
 * and newlines has no words, and the gate would then be exempt by the under-25-word RULE rather than by
 * the rule under test.
 */
function worstCaseEscapeText(n) {
  const unit = '"' + '\n';
  return `${WORDS.join(' ')} ${unit.repeat(Math.ceil(n / 2) + 1)}`.slice(0, n);
}
const CLAUDE_HOOK_BIN = require.resolve('../bin/claude-hook.js');
const LEAD_WORK_HOOK_BIN = require.resolve('../bin/codex-lead-work-hook.js');
// The CTM directory off the layout table (never spelled): readLogicalSource takes a repo-relative path.
const CTM_DIR = require('../../../tools/lib-repo-layout').projectDirs().ctm;
const { readLogicalSource } = require('../tests/helpers/source-slice');

// 150000+ characters of varied INVENTED prose (repo fixture rule). Each word is unique so the
// shingle comparison cannot be satisfied by a trivial repeat.
const LONG_WORDS = (() => {
  const words = [];
  let length = 0;
  for (let i = 0; length < 150000; i += 1) {
    const word = `word${i}-${(i * 7919) % 9973}`;
    words.push(word);
    length += word.length + 1;
  }
  return words;
})();
const LONG_DRAFT = LONG_WORDS.join(' ');
// A five-word sentence of the draft BEYOND the wrapper's OWNER_SINK_TEXT_MAX window (20000 chars):
// word index 5000 sits around character 40000.
const LATE_CLAIM = LONG_WORDS.slice(5000, 5005).join(' ');

/** The `owner_sink` field bin/claude-hook.js / bin/codex-lead-work-hook.js attach for a sink call. */
function sinkPayload(text) {
  return { surface: 'slack', words: ownerSinks.wordCount(text), text };
}

/** A `text` of exactly `n` characters of plain invented prose (no JSON escaping needed). */
function proseOf(n) {
  const words = [];
  // Overshoot by 2: `words.join(' ')` is one character shorter than the running total (it has one
  // separator fewer than the count of `+1`s accumulated), so the slice below must not land short.
  let length = 0;
  for (let i = 0; length < n + 2; i += 1) {
    const word = `p${i}-${(i * 104729) % 99991}`;
    words.push(word);
    length += word.length + 1;
  }
  return words.join(' ').slice(0, n);
}

/**
 * The raw Claude hook JSON a sink PreToolUse carries (the shape bin/claude-hook.js reads on stdin):
 * `menu` is the ONE Claude route that carries the published text.
 */
function claudeSinkHook(text, extra = {}) {
  return {
    session_id: 'codex-thread-receipt', hook_event_name: 'PreToolUse', tool_name: SLACK_TOOL,
    tool_input: { channel: 'C0FIXTURE', text }, cwd: '/proj/repo', tool_use_id: 'tu-sink', prompt_id: 'p-sink',
    ...extra,
  };
}

/** The raw Codex hook JSON a sink PreToolUse carries (the shape bin/codex-lead-work-hook.js reads). */
function codexSinkHook(text, extra = {}) {
  return {
    session_id: 'codex-thread-receipt', hook_event_name: 'PreToolUse', tool_name: SLACK_TOOL,
    tool_input: { channel: 'C0FIXTURE', text }, cwd: '/proj/repo', turn_id: 'turn-sink',
    ...extra,
  };
}

/** The JSON body bin/claude-hook.js posts for a `memda_writing_check` PostToolUse. */
function claudeCheckBody(promptId, draft, evidence = evidenceBlock({ findings: [] })) {
  return {
    ctm_id: SESSION,
    hook_event_name: 'PostToolUse',
    prompt_id: promptId,
    tool_name: CHECK_TOOL,
    // The check names the surface it ran for, so its receipt can cover a send to
    // that destination — the fixture's sinks are Slack sends, i.e. the `chat` rule surface.
    payload: JSON.stringify({ tool_name: CHECK_TOOL, tool_input: { draft, surface: 'slack' }, tool_response: { evidence } }),
  };
}

/** The JSON body bin/codex-workspace-hook.js posts for a `memda_writing_check` PostToolUse. */
function codexCheckBody(turnId, draft, evidence = evidenceBlock({ findings: [] })) {
  return {
    ctm_id: SESSION,
    session_id: 'codex-thread-receipt',
    'thread-id': 'codex-thread-receipt',
    hook_event_name: 'PostToolUse',
    tool_name: CHECK_TOOL,
    turn_id: turnId,
    // The check names the surface it ran for, so its receipt can cover a send to
    // that destination — the fixture's sinks are Slack sends, i.e. the `chat` rule surface.
    payload: JSON.stringify({ tool_name: CHECK_TOOL, tool_input: { draft, surface: 'slack' }, tool_response: { evidence } }),
  };
}

/** A real HTTP server over the REAL ingress routes, so the body bound is exercised for real. */
function startIngressServer() {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      const url = new URL(`http://localhost${req.url}`);
      if (url.pathname.startsWith('/hook/claude/')) return ingress.handleClaudeHook(req, res, url);
      if (url.pathname === '/hook/codex/stop') return ingress.handleCodexHook(req, res);
      if (url.pathname === '/hook/codex/pre-tool-use') return ingress.handleCodexPreToolUse(req, res);
      res.writeHead(404, { 'Content-Type': 'application/json' }).end('{"error":"unknown hook route"}');
    });
    server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port }));
  });
}

/**
 * POST one hook body over real HTTP. A body over the receiver's chosen bound is destroyed, so the
 * honest observable is a RESET connection with no response at all: `{ reset: true, status: 0 }`.
 */
function postHook(port, pathname, body, headers = {}) {
  return new Promise((resolve) => {
    const payload = JSON.stringify(body);
    const done = (result) => resolve(result);
    const req = http.request({
      hostname: '127.0.0.1',
      port,
      path: pathname,
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload), ...headers },
    }, (res) => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => { text += chunk; });
      res.on('end', () => done({ status: res.statusCode, reset: false, text }));
      res.on('error', () => done({ status: 0, reset: true, text: '' }));
    });
    req.on('error', () => done({ status: 0, reset: true, text: '' }));
    req.end(payload);
  });
}

/** Run one hook binary as a child with `hook` JSON on stdin (CTM_SESSION_ID pinned to the fixture). */
function runHookBinary(scriptPath, args, hook, envExtra = {}) {
  return new Promise((resolve) => {
    const env = { ...process.env, CTM_SESSION_ID: SESSION, CTM_OWNER_SINK_GATE: '1', ...envExtra };
    // The Codex bridges prefer CODEX_THREAD_ID over the hook's own session_id; clear it so the
    // fixture's session_id is what CTM reads (never an ambient value from the caller's shell).
    delete env.CODEX_THREAD_ID;
    const child = spawn(process.execPath, [scriptPath, ...args], { env, stdio: ['pipe', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    child.stdout.on('data', (chunk) => { out += chunk; });
    child.stderr.on('data', (chunk) => { err += chunk; });
    child.on('close', (code) => resolve({ code, out, err }));
    child.stdin.end(JSON.stringify(hook));
  });
}

/** A stub CTM that records every request's url, headers and raw body. */
function startStubServer() {
  return new Promise((resolve) => {
    const seen = [];
    const server = http.createServer((req, res) => {
      let raw = '';
      req.on('data', (chunk) => { raw += chunk; });
      req.on('end', () => {
        seen.push({ url: req.url, headers: req.headers, raw });
        res.writeHead(200, { 'Content-Type': 'application/json' }).end('{}');
      });
    });
    server.listen(0, '127.0.0.1', () => resolve({ server, seen, port: server.address().port }));
  });
}

describe('B: the publish gate on a long document (hook bodies over 100 KB)', () => {
  let ingressServer;
  let ingressPort;
  let stub;
  let stubPort;
  let stubRequests;

  /** Every request the stub CTM has seen, in order (reset by the caller before each run). */
  const stubSeen = () => stubRequests;

  before(async () => {
    ({ server: ingressServer, port: ingressPort } = await startIngressServer());
    const started = await startStubServer();
    stub = started.server;
    stubPort = started.port;
    stubRequests = started.seen;
  });

  after(async () => {
    await new Promise((resolve) => ingressServer.close(resolve));
    await new Promise((resolve) => stub.close(resolve));
  });

  describe('the Claude seam admits the send of a document the check ran on', () => {
    test('a 150 KB check PostToolUse and the sink of the same text are both read, and the send is allowed', async () => {
      ingress.configure(deps());
      assert.ok(LONG_DRAFT.length >= 150000, `the fixture is ${LONG_DRAFT.length} characters`);

      const started = await postHook(ingressPort, '/hook/claude/start', {
        ctm_id: SESSION, hook_event_name: 'UserPromptSubmit', prompt_id: 'p-long-1', tool_name: '',
      });
      assert.equal(started.status, 200, 'the turn start is read');

      const check = await postHook(ingressPort, '/hook/claude/PostToolUse',
        claudeCheckBody('p-long-1', LONG_DRAFT), WRITING_CHECK_KIND_HEADERS);
      assert.equal(check.reset, false, 'the writing-check body must not be destroyed');
      assert.equal(check.status, 200, `the check is answered (reset=${check.reset})`);

      const sink = await postHook(ingressPort, '/hook/claude/menu', {
        ctm_id: SESSION, hook_event_name: 'PreToolUse', prompt_id: 'p-long-1', tool_name: SLACK_TOOL,
        owner_sink: sinkPayload(LONG_DRAFT),
      }, OWNER_SINK_KIND_HEADERS);
      assert.equal(sink.reset, false, 'the owner-sink body must not be destroyed');
      assert.equal(sink.status, 200, `the sink is answered (reset=${sink.reset})`);
      assert.notEqual(JSON.parse(sink.text).deny, true, `the covering check admits the send (got ${sink.text})`);
    });
  });

  describe('the Codex routes admit the send of a document the check ran on', () => {
    test('the same 150 KB check and sink bodies are read and the send is allowed', async () => {
      ingress.configure(deps());
      const turn = 'turn-long-codex-1';
      // A Codex turn has no prompt-start hook: its first completion opens the turn (ingress
      // observeCodexLeadWork), so the check below is what makes the turn known to the gate.
      const check = await postHook(ingressPort, '/hook/codex/stop', codexCheckBody(turn, LONG_DRAFT), WRITING_CHECK_KIND_HEADERS);
      assert.equal(check.reset, false, 'the writing-check body must not be destroyed');
      assert.equal(check.status, 200, `the check is answered (reset=${check.reset})`);

      const sink = await postHook(ingressPort, '/hook/codex/pre-tool-use', {
        ctm_id: SESSION, session_id: 'codex-thread-receipt', tool_name: SLACK_TOOL, turn_id: turn,
        owner_sink: sinkPayload(LONG_DRAFT),
      }, OWNER_SINK_KIND_HEADERS);
      assert.equal(sink.reset, false, 'the owner-sink body must not be destroyed');
      assert.equal(JSON.parse(sink.text).decision, 'allow', `the covering check admits the send (got ${sink.text})`);
    });
  });

  describe('an unmarked 150 KB body is refused exactly as before the change', () => {
    test('no header -> the request is destroyed, no receipt is recorded, and the sink is refused', async () => {
      ingress.configure(deps());
      await postHook(ingressPort, '/hook/claude/start', {
        ctm_id: SESSION, hook_event_name: 'UserPromptSubmit', prompt_id: 'p-long-3', tool_name: '',
      });

      // Today's observable outcome (recorded BEFORE the fix): the receiver destroys the request, so
      // the client sees a reset connection and never a response.
      const check = await postHook(ingressPort, '/hook/claude/PostToolUse', claudeCheckBody('p-long-3', LONG_DRAFT));
      assert.equal(check.reset, true, 'a body over the 100 KB bound is destroyed');
      assert.equal(check.status, 0, 'a destroyed request is answered with nothing');

      // And the consequence the fix exists for: no receipt was recorded, so the send is never
      // admitted. Post-fix CTM answers the explicit refusal; a destroyed request is equally not an
      // admit (and is what this test observed before the fix).
      const sink = await postHook(ingressPort, '/hook/claude/menu', {
        ctm_id: SESSION, hook_event_name: 'PreToolUse', prompt_id: 'p-long-3', tool_name: SLACK_TOOL,
        owner_sink: sinkPayload(LONG_DRAFT),
      }, OWNER_SINK_KIND_HEADERS);
      const admitted = sink.reset === false && JSON.parse(sink.text || '{}').deny !== true;
      assert.equal(admitted, false, `the unchecked send is refused (reset=${sink.reset}, body=${sink.text})`);
      if (!sink.reset) assert.ok(JSON.parse(sink.text).reason.startsWith(SINK_REASON), `got: ${sink.text}`);
    });
  });

  describe('a body over the raised bound is still refused', () => {
    test('a 4.5 MB marked body -> destroyed', async () => {
      ingress.configure(deps());
      await postHook(ingressPort, '/hook/claude/start', {
        ctm_id: SESSION, hook_event_name: 'UserPromptSubmit', prompt_id: 'p-long-4', tool_name: '',
      });
      const sink = await postHook(ingressPort, '/hook/claude/menu', {
        ctm_id: SESSION, hook_event_name: 'PreToolUse', prompt_id: 'p-long-4', tool_name: SLACK_TOOL,
        owner_sink: sinkPayload('x'.repeat(4500000)),
      }, OWNER_SINK_KIND_HEADERS);
      assert.equal(sink.reset, true, 'a body over the 4 MB bound is destroyed');
      assert.equal(sink.status, 0);
    });
  });

  describe('the wrapper binaries declare the hook kind on exactly the document-sized requests', () => {
    const checkHookFor = () => ({
      session_id: 'codex-thread-receipt', hook_event_name: 'PostToolUse', tool_name: CHECK_TOOL,
      tool_input: { draft: FORTY_WORDS },
      tool_response: { evidence: evidenceBlock({ findings: [] }) }, cwd: '/proj/repo', turn_id: TURN,
    });
    const readHookFor = () => ({
      session_id: 'codex-thread-receipt', hook_event_name: 'PostToolUse', tool_name: 'Read',
      tool_input: { file_path: '/proj/repo/lib/x.js' },
      cwd: '/proj/repo', turn_id: TURN,
    });
    const sinkHookFor = () => ({
      session_id: 'codex-thread-receipt', hook_event_name: 'PreToolUse', tool_name: SLACK_TOOL,
      tool_input: { channel: 'C0FIXTURE', text: FORTY_WORDS }, cwd: '/proj/repo', tool_use_id: 'tu-sink',
    });

    test('the check carries the header, every other request does not', async () => {
      const cases = [
        ['claude-hook PostToolUse on the writing check', CLAUDE_HOOK_BIN, [String(stubPort), 'PostToolUse'], checkHookFor(), 'writing-check'],
        ['claude-hook PostToolUse on Read', CLAUDE_HOOK_BIN, [String(stubPort), 'PostToolUse'], readHookFor(), undefined],
        ['claude-hook menu on an owner sink', CLAUDE_HOOK_BIN, [String(stubPort), 'menu'], sinkHookFor(), 'owner-sink'],
        ['claude-hook menu on a non-sink Bash call', CLAUDE_HOOK_BIN, [String(stubPort), 'menu'],
          { session_id: 's', hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'ls' }, cwd: '/proj/repo' }, undefined],
        ['codex-workspace-hook on the writing check', HOOK_BIN, [String(stubPort)], checkHookFor(), 'writing-check'],
        ['codex-workspace-hook on Read', HOOK_BIN, [String(stubPort)], readHookFor(), undefined],
        // The Codex lead-work bridge is the FOURTH site — its sink body carries the text and
        // can exceed 100 KB, so it declares `owner-sink` too.
        ['codex-lead-work-hook on an owner sink', LEAD_WORK_HOOK_BIN, [String(stubPort), 'PreToolUse'], sinkHookFor(), 'owner-sink'],
        ['codex-lead-work-hook on a non-sink Read', LEAD_WORK_HOOK_BIN, [String(stubPort), 'PreToolUse'], readHookFor(), undefined],
      ];
      for (const [label, scriptPath, args, hook, expected] of cases) {
        stubSeen().length = 0;
        const run = await runHookBinary(scriptPath, args, hook);
        assert.equal(run.code, 0, `${label}: ${run.err}`);
        const hits = stubSeen();
        assert.equal(hits.length, 1, `${label}: exactly one request`);
        assert.equal(hits[0].headers[HOOK_KIND_HEADER], expected, `${label}: the declared hook kind`);
      }
    });
  });

  describe('the sites that spell the header name and its values agree', () => {
    test('ingress.js (the reader) and the three wrapper binaries declare the same constants', () => {
      const sites = [
        `${CTM_DIR}/lib/api/ingress.js`,
        `${CTM_DIR}/bin/claude-hook.js`,
        `${CTM_DIR}/bin/codex-workspace-hook.js`,
        `${CTM_DIR}/bin/codex-lead-work-hook.js`,
      ];
      for (const site of sites) {
        const source = readLogicalSource(site);
        assert.match(source, /const HOOK_KIND_HEADER = 'x-ctm-hook-kind';/, `${site} declares the header name`);
      }
      for (const site of [`${CTM_DIR}/lib/api/ingress.js`, `${CTM_DIR}/bin/claude-hook.js`, `${CTM_DIR}/bin/codex-workspace-hook.js`]) {
        assert.match(readLogicalSource(site), /const HOOK_KIND_WRITING_CHECK = 'writing-check';/, `${site} declares the writing-check value`);
      }
      // The owner-sink value: the reader, the Claude wrapper and the Codex lead-work bridge.
      for (const site of [`${CTM_DIR}/lib/api/ingress.js`, `${CTM_DIR}/bin/claude-hook.js`, `${CTM_DIR}/bin/codex-lead-work-hook.js`]) {
        assert.match(readLogicalSource(site), /const HOOK_KIND_OWNER_SINK = 'owner-sink';/, `${site} declares the owner-sink value`);
      }
    });
  });

  describe('a 150 KB sink in a turn that ran no check is denied with the existing reason', () => {
    test('the marked sink body is read and refused; before the fix it got no verdict at all', async () => {
      ingress.configure(deps());
      await postHook(ingressPort, '/hook/claude/start', {
        ctm_id: SESSION, hook_event_name: 'UserPromptSubmit', prompt_id: 'p-long-7', tool_name: '',
      });
      const sink = await postHook(ingressPort, '/hook/claude/menu', {
        ctm_id: SESSION, hook_event_name: 'PreToolUse', prompt_id: 'p-long-7', tool_name: SLACK_TOOL,
        owner_sink: sinkPayload(LONG_DRAFT),
      }, OWNER_SINK_KIND_HEADERS);
      assert.equal(sink.reset, false, 'the owner-sink body must not be destroyed');
      const answer = JSON.parse(sink.text);
      assert.equal(answer.deny, true, `an unchecked send is refused (got ${sink.text})`);
      assert.ok(answer.reason.startsWith(SINK_REASON), `got: ${answer.reason}`);
    });
  });

  describe('a Codex PreToolUse larger than the hook read bound still reaches the gate', () => {
    test('a long sink is forwarded (now under the owner-sink bound) and is gated like a short one', async () => {
      ingress.configure(deps());
      // The bound this file used to read (100000 bytes) is smaller than the fixture's stdin, so the
      // call was dropped WHOLE and the gate never saw it: the tool call ran UNGATED. Pin the premise.
      const longSinkHook = {
        session_id: 'codex-thread-receipt', hook_event_name: 'PreToolUse', tool_name: SLACK_TOOL,
        tool_input: { channel: 'C0FIXTURE', text: LONG_DRAFT }, cwd: '/proj/repo', turn_id: 'turn-long-8',
      };
      assert.ok(JSON.stringify(longSinkHook).length > 100000, 'the fixture really overflows the old read bound');

      // 1. Against the stub CTM: the request is made, and it declares the owner-sink kind —
      // its body now carries the WHOLE 150000-character text, so it is over the default 100 KB bound.
      const seen = stubSeen();
      seen.length = 0;
      const forwardedRun = await runHookBinary(LEAD_WORK_HOOK_BIN, [String(stubPort), 'PreToolUse'], longSinkHook);
      assert.equal(forwardedRun.code, 0, forwardedRun.err);
      assert.equal(seen.length, 1, 'an oversized stdin is no longer dropped without a request');
      assert.equal(seen[0].url, '/hook/codex/pre-tool-use');
      const forwardedBody = JSON.parse(seen[0].raw);
      assert.equal(forwardedBody.owner_sink.text.length, LONG_DRAFT.length, 'the whole text is forwarded');
      assert.equal('truncated' in forwardedBody.owner_sink, false, 'a text under the cap is not flagged');
      assert.ok(seen[0].raw.length < 2000000, `the forwarded body stays under the receiver bound (${seen[0].raw.length})`);
      assert.equal(seen[0].headers[HOOK_KIND_HEADER], 'owner-sink', 'the sink declares its kind');

      // 2. Against the REAL routes: same turn, no covering check -> the deny reaches Codex's stdout.
      const turn = 'turn-long-8';
      const opened = await postHook(ingressPort, '/hook/codex/stop', {
        ctm_id: SESSION,
        session_id: 'codex-thread-receipt',
        'thread-id': 'codex-thread-receipt',
        hook_event_name: 'PostToolUse',
        tool_name: 'Read',
        turn_id: turn,
        tool_input: { file_path: '/proj/repo/lib/x.js', filePath: '', cwd: '', workdir: '' },
      });
      assert.equal(opened.status, 200, 'the turn is opened');

      const longVerdict = await runHookBinary(LEAD_WORK_HOOK_BIN, [String(ingressPort), 'PreToolUse'], longSinkHook);
      assert.equal(longVerdict.code, 0, longVerdict.err);
      const longLine = JSON.parse(longVerdict.out.trim().split('\n').pop());
      assert.equal(longLine.hookSpecificOutput.permissionDecision, 'deny', `the long sink is gated (got ${longVerdict.out})`);

      const shortVerdict = await runHookBinary(LEAD_WORK_HOOK_BIN, [String(ingressPort), 'PreToolUse'], {
        ...longSinkHook, tool_input: { channel: 'C0FIXTURE', text: FORTY_WORDS },
      });
      const shortLine = JSON.parse(shortVerdict.out.trim().split('\n').pop());
      assert.equal(shortLine.hookSpecificOutput.permissionDecision, 'deny', 'the short sink is gated the same way');
      assert.equal(longLine.hookSpecificOutput.permissionDecisionReason, shortLine.hookSpecificOutput.permissionDecisionReason);
    });
  });

  // ── The WHOLE text is compared, so a long document is admitted and a late blocking
  // sentence is visible. Every case below drives the REAL wrapper binaries against the REAL routes.

  describe('the wrapper bodies for a checked 150000-character document are admitted on both seams', () => {
    test('admitted on the Claude and Codex seams, and a blocking sentence past character 20000 denies naming it', async () => {
      ingress.configure(deps());
      assert.ok(LONG_DRAFT.length >= 150000, `the fixture is ${LONG_DRAFT.length} characters`);
      assert.ok(LONG_DRAFT.indexOf(LATE_CLAIM) > 20000, 'the claim really lies beyond character 20000');

      // ── the Claude seam: the real bin/claude-hook.js, `start` then the check then the sink ──────
      const claudeSession = 'sess-claude-long-9';
      const claudePrompt = 'p-long-9-claude';
      const started = await runHookBinary(CLAUDE_HOOK_BIN, [String(ingressPort), 'start'], {
        session_id: claudeSession, hook_event_name: 'UserPromptSubmit', prompt_id: claudePrompt, tool_name: '',
      });
      assert.equal(started.code, 0, started.err);
      const claudeCheck = await runHookBinary(CLAUDE_HOOK_BIN, [String(ingressPort), 'PostToolUse'], {
        session_id: claudeSession, hook_event_name: 'PostToolUse', prompt_id: claudePrompt, tool_name: CHECK_TOOL,
        tool_input: { draft: LONG_DRAFT, surface: 'slack' }, tool_response: { evidence: evidenceBlock({ findings: [] }) },
      });
      assert.equal(claudeCheck.code, 0, claudeCheck.err);
      const claudeSink = await runHookBinary(CLAUDE_HOOK_BIN, [String(ingressPort), 'menu'],
        claudeSinkHook(LONG_DRAFT, { session_id: claudeSession, prompt_id: claudePrompt }));
      assert.equal(claudeSink.out.trim(), '', `the Claude seam admits the send (got ${claudeSink.out})`);

      // ── the Codex seam: the real bin/codex-workspace-hook.js then bin/codex-lead-work-hook.js ────
      const codexTurn = 'turn-long-9-codex';
      const codexCheck = await runHookBinary(HOOK_BIN, [String(ingressPort)], {
        session_id: 'codex-thread-receipt', hook_event_name: 'PostToolUse', tool_name: CHECK_TOOL, turn_id: codexTurn,
        tool_input: { draft: LONG_DRAFT, surface: 'slack' }, tool_response: { evidence: evidenceBlock({ findings: [] }) },
      });
      assert.equal(codexCheck.code, 0, codexCheck.err);
      const codexSink = await runHookBinary(LEAD_WORK_HOOK_BIN, [String(ingressPort), 'PreToolUse'],
        codexSinkHook(LONG_DRAFT, { turn_id: codexTurn }));
      assert.equal(codexSink.out.trim(), '', `the Codex seam admits the send (got ${codexSink.out})`);

      // ── a blocking sentence BEYOND character 20000: the source gate must see it and name it ─────
      const lateSession = 'sess-claude-long-9-late';
      const latePrompt = 'p-long-9-late';
      await runHookBinary(CLAUDE_HOOK_BIN, [String(ingressPort), 'start'], {
        session_id: lateSession, hook_event_name: 'UserPromptSubmit', prompt_id: latePrompt, tool_name: '',
      });
      await runHookBinary(CLAUDE_HOOK_BIN, [String(ingressPort), 'PostToolUse'], {
        session_id: lateSession, hook_event_name: 'PostToolUse', prompt_id: latePrompt, tool_name: CHECK_TOOL,
        tool_input: { draft: LONG_DRAFT, surface: 'slack' },
        tool_response: { evidence: evidenceBlock({ findings: [blockingFinding(LATE_CLAIM)] }) },
      });
      const claudeBlocked = await runHookBinary(CLAUDE_HOOK_BIN, [String(ingressPort), 'menu'],
        claudeSinkHook(LONG_DRAFT, { session_id: lateSession, prompt_id: latePrompt }));
      const claudeDeny = JSON.parse(claudeBlocked.out.trim().split('\n').pop());
      assert.equal(claudeDeny.hookSpecificOutput.permissionDecision, 'deny', `the Claude seam denies (got ${claudeBlocked.out})`);
      assert.equal(claudeDeny.hookSpecificOutput.permissionDecisionReason,
        ownerSinks.sourceBlockedReason(ownerSinks.normaliseClaim(LATE_CLAIM)));

      const lateTurn = 'turn-long-9-late';
      await runHookBinary(HOOK_BIN, [String(ingressPort)], {
        session_id: 'codex-thread-receipt', hook_event_name: 'PostToolUse', tool_name: CHECK_TOOL, turn_id: lateTurn,
        tool_input: { draft: LONG_DRAFT, surface: 'slack' },
        tool_response: { evidence: evidenceBlock({ findings: [blockingFinding(LATE_CLAIM)] }) },
      });
      const codexBlocked = await runHookBinary(LEAD_WORK_HOOK_BIN, [String(ingressPort), 'PreToolUse'],
        codexSinkHook(LONG_DRAFT, { turn_id: lateTurn }));
      const codexDeny = JSON.parse(codexBlocked.out.trim().split('\n').pop());
      assert.equal(codexDeny.hookSpecificOutput.permissionDecision, 'deny', `the Codex seam denies (got ${codexBlocked.out})`);
      assert.equal(codexDeny.hookSpecificOutput.permissionDecisionReason,
        ownerSinks.sourceBlockedReason(ownerSinks.normaliseClaim(LATE_CLAIM)));
    });
  });

  describe('owner_sink.truncated -> the too-long reason, before any covering-check lookup', () => {
    test('denied on both seams with and without a covering check; the 25-word exemption still wins', async () => {
      ingress.configure(deps());
      const covered = LONG_DRAFT.slice(0, WRAPPER_TEXT_MAX);

      // The literal is pinned to the source's own constant, so the two can never drift.
      assert.equal(ingress.TOO_LONG_SINK_REASON, TOO_LONG_REASON);

      // (1) Claude, a turn that ran NO check.
      await postHook(ingressPort, '/hook/claude/start', {
        ctm_id: SESSION, hook_event_name: 'UserPromptSubmit', prompt_id: 'p-long-10a', tool_name: '',
      });
      const noCheck = await postHook(ingressPort, '/hook/claude/menu', {
        ctm_id: SESSION, hook_event_name: 'PreToolUse', prompt_id: 'p-long-10a', tool_name: SLACK_TOOL,
        owner_sink: { ...sinkPayload(covered), truncated: true },
      }, OWNER_SINK_KIND_HEADERS);
      const noCheckAnswer = JSON.parse(noCheck.text);
      assert.equal(noCheckAnswer.deny, true, `the truncated sink is refused (got ${noCheck.text})`);
      assert.equal(noCheckAnswer.reason, TOO_LONG_REASON);
      assert.notEqual(noCheckAnswer.reason, SINK_REASON, 'it is NOT the "run the check" reason');

      // (2) Claude, a turn WITH a covering check: the truncated verdict still comes FIRST (a prefix is
      // never compared against a whole-draft receipt as if it were the whole text).
      await postHook(ingressPort, '/hook/claude/start', {
        ctm_id: SESSION, hook_event_name: 'UserPromptSubmit', prompt_id: 'p-long-10b', tool_name: '',
      });
      await postHook(ingressPort, '/hook/claude/PostToolUse', claudeCheckBody('p-long-10b', LONG_DRAFT), WRITING_CHECK_KIND_HEADERS);
      const withCheck = await postHook(ingressPort, '/hook/claude/menu', {
        ctm_id: SESSION, hook_event_name: 'PreToolUse', prompt_id: 'p-long-10b', tool_name: SLACK_TOOL,
        owner_sink: { ...sinkPayload(covered), truncated: true },
      }, OWNER_SINK_KIND_HEADERS);
      assert.equal(JSON.parse(withCheck.text).reason, TOO_LONG_REASON);

      // (3) the same on the Codex seam, with a covering check.
      const turn = 'turn-long-10';
      await postHook(ingressPort, '/hook/codex/stop', codexCheckBody(turn, LONG_DRAFT), WRITING_CHECK_KIND_HEADERS);
      const codex = await postHook(ingressPort, '/hook/codex/pre-tool-use', {
        ctm_id: SESSION, session_id: 'codex-thread-receipt', tool_name: SLACK_TOOL, turn_id: turn,
        owner_sink: { ...sinkPayload(covered), truncated: true },
      }, OWNER_SINK_KIND_HEADERS);
      const codexAnswer = JSON.parse(codex.text);
      assert.equal(codexAnswer.decision, 'deny', `the Codex seam refuses (got ${codex.text})`);
      assert.equal(codexAnswer.reason, TOO_LONG_REASON);

      // (4) the 25-word exemption is checked FIRST and is unchanged: an under-25-word call is allowed
      // even when it is flagged truncated (the flag can never widen the gate).
      const exempt = await postHook(ingressPort, '/hook/claude/menu', {
        ctm_id: SESSION, hook_event_name: 'PreToolUse', prompt_id: 'p-long-10b', tool_name: SLACK_TOOL,
        owner_sink: { surface: 'slack', words: 10, truncated: true, text: FORTY_WORDS },
      }, OWNER_SINK_KIND_HEADERS);
      assert.notEqual(JSON.parse(exempt.text).deny, true, `under 25 words is exempt (got ${exempt.text})`);
    });
  });

  describe('the REAL wrapper bodies for a 150000- and a 900000-character sink', () => {
    test('sent whole at 150000; capped and flagged at 900000; every body under the receiver bound', async () => {
      const short = proseOf(150000);
      const long = proseOf(900000);
      assert.equal(short.length, 150000);
      assert.equal(long.length, 900000);
      const cases = [
        ['claude-hook.js', CLAUDE_HOOK_BIN, ['menu'], claudeSinkHook],
        ['codex-lead-work-hook.js', LEAD_WORK_HOOK_BIN, ['PreToolUse'], codexSinkHook],
      ];
      for (const [label, scriptPath, args, hookFor] of cases) {
        const seen = stubSeen();
        seen.length = 0;
        const shortRun = await runHookBinary(scriptPath, [String(stubPort), ...args], hookFor(short));
        assert.equal(shortRun.code, 0, `${label}: ${shortRun.err}`);
        assert.equal(seen.length, 1, `${label}: one request for the short sink`);
        const shortBody = JSON.parse(seen[0].raw);
        assert.equal(shortBody.owner_sink.text.length, 150000, `${label}: the whole text is sent`);
        assert.equal('truncated' in shortBody.owner_sink, false, `${label}: a text under the cap is not flagged`);
        assert.equal(seen[0].headers[HOOK_KIND_HEADER], 'owner-sink', `${label}: declares the owner-sink kind`);
        assert.ok(seen[0].raw.length < 2000000, `${label}: short body ${seen[0].raw.length} under 2e6`);

        seen.length = 0;
        const longRun = await runHookBinary(scriptPath, [String(stubPort), ...args], hookFor(long));
        assert.equal(longRun.code, 0, `${label}: ${longRun.err}`);
        assert.equal(seen.length, 1, `${label}: one request for the long sink`);
        assert.ok(seen[0].raw.length < 2000000, `${label}: long body ${seen[0].raw.length} under 2e6`);
        const longBody = JSON.parse(seen[0].raw);
        // The contract: the capped text, OR (when the body would exceed the safe bound) no text at all
        // — and `truncated` in either case, so the gate answers the too-long reason.
        if ('text' in longBody.owner_sink) {
          assert.equal(longBody.owner_sink.text.length, WRAPPER_TEXT_MAX, `${label}: the text is capped at 800000`);
        }
        assert.equal(longBody.owner_sink.truncated, true, `${label}: the sink is flagged truncated`);
      }
    });
  });

  describe('worst-case JSON escaping through each wrapper as a sink', () => {
    test('800000 characters of quotes and newlines arrive WHOLE under 4e6, and a covering check admits the send', async () => {
      ingress.configure(deps());
      const escaped = worstCaseEscapeText(WRAPPER_TEXT_MAX);
      assert.equal(escaped.length, WRAPPER_TEXT_MAX, 'the fixture is exactly the wrapper cap');
      assert.ok(ownerSinks.wordCount(escaped) >= 25, 'the fixture still clears the 25-word floor');
      assert.ok(JSON.stringify(escaped).length > escaped.length * 1.9, 'the fixture really is the escaping worst case');

      // 1. The bodies the REAL wrappers produce (against the stub CTM): the text is whole, unflagged, and
      //    the body is under the receiver's bound. The pre-fix behavior was the opposite on the Claude seam — the
      //    body was DESTROYED, so the sink got no verdict at all.
      const cases = [
        ['claude-hook.js', CLAUDE_HOOK_BIN, ['menu'], claudeSinkHook],
        ['codex-lead-work-hook.js', LEAD_WORK_HOOK_BIN, ['PreToolUse'], codexSinkHook],
      ];
      for (const [label, scriptPath, args, hookFor] of cases) {
        const seen = stubSeen();
        seen.length = 0;
        const run = await runHookBinary(scriptPath, [String(stubPort), ...args], hookFor(escaped));
        assert.equal(run.code, 0, `${label}: ${run.err}`);
        assert.equal(seen.length, 1, `${label}: one request`);
        assert.equal(seen[0].headers[HOOK_KIND_HEADER], 'owner-sink', `${label}: declares the owner-sink kind`);
        assert.ok(seen[0].raw.length < RECEIVER_BODY_LIMIT, `${label}: body ${seen[0].raw.length} under 4e6`);
        assert.ok(seen[0].raw.length <= WRAPPER_BODY_SAFE_MAX,
          `${label}: body ${seen[0].raw.length} within the wrapper's own safe bound`);
        const recorded = JSON.parse(seen[0].raw);
        assert.equal(recorded.owner_sink.text.length, WRAPPER_TEXT_MAX, `${label}: the WHOLE text is sent`);
        assert.equal('truncated' in recorded.owner_sink, false, `${label}: a text at the cap is never flagged`);
        if (label.startsWith('claude')) {
          // The mechanism: the raw tool-input copy on `payload` (escaped TWICE on the wire) is where this
          // pathological body's weight is, so the wrapper drops THAT copy and keeps the text — never the
          // other way round. Nothing on this route reads `payload.tool_input`.
          assert.equal('tool_input' in JSON.parse(recorded.payload), false,
            `${label}: the redundant payload copy is dropped before the text is cut`);
        }
      }

      // 2. End to end on the real routes: the check is run on this exact text and the send is ALLOWED.
      const claudeSession = 'sess-claude-12';
      const claudePrompt = 'p-long-12-claude';
      await runHookBinary(CLAUDE_HOOK_BIN, [String(ingressPort), 'start'], {
        session_id: claudeSession, hook_event_name: 'UserPromptSubmit', prompt_id: claudePrompt, tool_name: '',
      });
      const claudeCheck = await runHookBinary(CLAUDE_HOOK_BIN, [String(ingressPort), 'PostToolUse'], {
        session_id: claudeSession, hook_event_name: 'PostToolUse', prompt_id: claudePrompt, tool_name: CHECK_TOOL,
        tool_input: { draft: escaped, surface: 'slack' }, tool_response: { evidence: evidenceBlock({ findings: [] }) },
      });
      assert.equal(claudeCheck.code, 0, claudeCheck.err);
      const claudeSink = await runHookBinary(CLAUDE_HOOK_BIN, [String(ingressPort), 'menu'],
        claudeSinkHook(escaped, { session_id: claudeSession, prompt_id: claudePrompt }));
      assert.equal(claudeSink.out.trim(), '', `the Claude seam admits the worst-case send (got ${claudeSink.out})`);

      const codexTurn = 'turn-long-12';
      const codexCheck = await runHookBinary(HOOK_BIN, [String(ingressPort)], {
        session_id: 'codex-thread-receipt', hook_event_name: 'PostToolUse', tool_name: CHECK_TOOL, turn_id: codexTurn,
        tool_input: { draft: escaped, surface: 'slack' }, tool_response: { evidence: evidenceBlock({ findings: [] }) },
      });
      assert.equal(codexCheck.code, 0, codexCheck.err);
      const codexSink = await runHookBinary(LEAD_WORK_HOOK_BIN, [String(ingressPort), 'PreToolUse'],
        codexSinkHook(escaped, { turn_id: codexTurn }));
      assert.equal(codexSink.out.trim(), '', `the Codex seam admits the worst-case send (got ${codexSink.out})`);
    });
  });

  describe('the worst-case text as a CHECK body — the whole draft is forwarded, and the receipt covers the sink', () => {
    test('the recorded check bodies stay under 4e6, hold the whole draft, and then admit the sink', async () => {
      ingress.configure(deps());
      const escaped = worstCaseEscapeText(WRAPPER_TEXT_MAX);
      const claudePrompt = 'p-long-14';
      const codexTurn = 'turn-long-14';
      const checkHooks = [
        ['claude-hook.js', CLAUDE_HOOK_BIN, ['PostToolUse'], {
          session_id: 'sess-claude-14', hook_event_name: 'PostToolUse', prompt_id: claudePrompt, tool_name: CHECK_TOOL,
          tool_input: { draft: escaped, surface: 'slack' }, tool_response: { evidence: evidenceBlock({ findings: [] }) },
        }],
        ['codex-workspace-hook.js', HOOK_BIN, [], {
          session_id: 'codex-thread-receipt', hook_event_name: 'PostToolUse', tool_name: CHECK_TOOL, turn_id: codexTurn,
          tool_input: { draft: escaped, surface: 'slack' }, tool_response: { evidence: evidenceBlock({ findings: [] }) },
        }],
      ];

      // 1. The bodies the two CHECK wrappers really produce, against the stub CTM.
      const recordedBodies = [];
      for (const [label, scriptPath, args, hook] of checkHooks) {
        const seen = stubSeen();
        seen.length = 0;
        const run = await runHookBinary(scriptPath, [String(stubPort), ...args], hook);
        assert.equal(run.code, 0, `${label}: ${run.err}`);
        assert.equal(seen.length, 1, `${label}: one request`);
        assert.equal(seen[0].headers[HOOK_KIND_HEADER], 'writing-check', `${label}: declares the writing-check kind`);
        assert.ok(seen[0].raw.length < RECEIVER_BODY_LIMIT, `${label}: check body ${seen[0].raw.length} under 4e6`);
        const forwarded = JSON.parse(JSON.parse(seen[0].raw).payload);
        const draft = forwarded.tool_input.draft;
        assert.equal(draft.length, WRAPPER_TEXT_MAX, `${label}: the WHOLE draft is forwarded`);
        assert.equal(draft.slice(-64), escaped.slice(-64), `${label}: ...byte for byte, tail included`);
        assert.equal(draft.slice(0, 64), escaped.slice(0, 64), `${label}: ...from the first character`);
        recordedBodies.push([label, seen[0].raw]);
      }

      // 2. Those SAME recorded bodies, posted to the real routes, record the receipt that covers the sink
      //    — then the real sink wrapper sends the same text and is admitted.
      await postHook(ingressPort, '/hook/claude/start', {
        ctm_id: SESSION, hook_event_name: 'UserPromptSubmit', prompt_id: claudePrompt, tool_name: '',
      });
      const claudeCheck = await postHook(ingressPort, '/hook/claude/PostToolUse',
        JSON.parse(recordedBodies[0][1]), WRITING_CHECK_KIND_HEADERS);
      assert.equal(claudeCheck.reset, false, 'the recorded Claude check body is not destroyed');
      assert.equal(claudeCheck.status, 200, `the receipt is recorded (reset=${claudeCheck.reset})`);
      const claudeSink = await runHookBinary(CLAUDE_HOOK_BIN, [String(ingressPort), 'menu'],
        claudeSinkHook(escaped, { prompt_id: claudePrompt }));
      assert.equal(claudeSink.out.trim(), '', `the receipt covers the sink (got ${claudeSink.out})`);

      const codexCheck = await postHook(ingressPort, '/hook/codex/stop',
        JSON.parse(recordedBodies[1][1]), WRITING_CHECK_KIND_HEADERS);
      assert.equal(codexCheck.reset, false, 'the recorded Codex check body is not destroyed');
      assert.equal(codexCheck.status, 200, `the receipt is recorded (reset=${codexCheck.reset})`);
      const codexSink = await runHookBinary(LEAD_WORK_HOOK_BIN, [String(ingressPort), 'PreToolUse'],
        codexSinkHook(escaped, { turn_id: codexTurn }));
      assert.equal(codexSink.out.trim(), '', `the receipt covers the Codex sink (got ${codexSink.out})`);
    });
  });

  describe('a text past the wrapper cap is flagged and refused', () => {
    test('800001 worst-case characters and 2000000 characters of prose -> truncated, under 4e6, the too-long reason', async () => {
      ingress.configure(deps());
      const overByOne = worstCaseEscapeText(WRAPPER_TEXT_MAX + 1);
      const prose = proseOf(2000000);
      assert.equal(overByOne.length, WRAPPER_TEXT_MAX + 1, 'one character past the wrapper cap');
      assert.equal(prose.length, 2000000);
      assert.ok(ownerSinks.wordCount(prose) >= 25, 'the prose fixture clears the 25-word floor');

      const cases = [
        ['claude-hook.js', CLAUDE_HOOK_BIN, ['menu'], claudeSinkHook, '/hook/claude/menu'],
        ['codex-lead-work-hook.js', LEAD_WORK_HOOK_BIN, ['PreToolUse'], codexSinkHook, '/hook/codex/pre-tool-use'],
      ];
      let nth = 0;
      for (const [label, scriptPath, args, hookFor, pathname] of cases) {
        for (const [kind, text] of [['800001 worst-case characters', overByOne], ['2000000 characters of prose', prose]]) {
          nth += 1;
          const turnKey = `turn-long-15-${nth}`;
          const hook = hookFor(text, label.startsWith('claude') ? { prompt_id: turnKey } : { turn_id: turnKey });
          const seen = stubSeen();
          seen.length = 0;
          const run = await runHookBinary(scriptPath, [String(stubPort), ...args], hook);
          assert.equal(run.code, 0, `${label} / ${kind}: ${run.err}`);
          assert.equal(seen.length, 1, `${label} / ${kind}: one request`);
          assert.ok(seen[0].raw.length < RECEIVER_BODY_LIMIT, `${label} / ${kind}: body ${seen[0].raw.length} under 4e6`);
          const recorded = JSON.parse(seen[0].raw);
          assert.equal(recorded.owner_sink.truncated, true, `${label} / ${kind}: the cut is flagged`);
          assert.ok(recorded.owner_sink.words >= 25, `${label} / ${kind}: words is counted over the WHOLE text`);

          // The turn is opened, then the body the wrapper REALLY produced is posted verbatim with the
          // header the wrapper declared.
          if (label.startsWith('claude')) {
            await postHook(ingressPort, '/hook/claude/start', {
              ctm_id: SESSION, hook_event_name: 'UserPromptSubmit', prompt_id: turnKey, tool_name: '',
            });
          } else {
            await postHook(ingressPort, '/hook/codex/stop', {
              ctm_id: SESSION, session_id: 'codex-thread-receipt', 'thread-id': 'codex-thread-receipt',
              hook_event_name: 'PostToolUse', tool_name: 'Read', turn_id: turnKey,
              tool_input: { file_path: '/proj/repo/lib/x.js', filePath: '', cwd: '', workdir: '' },
            });
          }
          const answer = await postHook(ingressPort, pathname, recorded, OWNER_SINK_KIND_HEADERS);
          assert.equal(answer.reset, false, `${label} / ${kind}: the recorded body is not destroyed`);
          const parsed = JSON.parse(answer.text);
          if (label.startsWith('claude')) {
            assert.equal(parsed.deny, true, `${label} / ${kind}: refused (got ${answer.text.slice(0, 200)})`);
          } else {
            assert.equal(parsed.decision, 'deny', `${label} / ${kind}: refused (got ${answer.text.slice(0, 200)})`);
          }
          assert.equal(parsed.reason, TOO_LONG_REASON, `${label} / ${kind}`);
        }
      }
    });
  });

  describe('a short sink body is unchanged', () => {
    test('a 300-character sink -> the same key sets as before, and the Claude wrapper still declares owner-sink', async () => {
      const short = (WORDS.join(' ') + ' ').padEnd(300, 'x').slice(0, 300);
      assert.equal(short.length, 300);
      // CTM_MODEL_PROCESS_GENERATION is pinned empty so the key set does not depend on the caller's
      // shell (the wrapper omits `process_generation` for an empty value).
      const envPin = { CTM_MODEL_PROCESS_GENERATION: '' };
      // The key sets as they were before this change, captured from the earlier wrappers.
      const CLAUDE_BODY_KEYS = ['agent_id', 'child_session_id', 'ctm_id', 'cwd', 'from_model', 'hook_event_name',
        'last_assistant_message_len', 'model', 'new_cwd', 'notification_type', 'owner_sink', 'parent_session_id',
        'payload', 'prompt_id', 'requested_model', 'session_id', 'source', 'stop_reason', 'to_model', 'tool_input',
        'tool_name', 'tool_use_id', 'transcript_path', 'turn_id'];
      const SINK_KEYS = ['surface', 'text', 'words'];
      const LEAD_BODY_KEYS = ['agent_id', 'agent_type', 'command', 'ctm_id', 'cwd', 'owner_sink', 'patch_paths',
        'session_id', 'tool_name', 'turn_id'];

      const seen = stubSeen();
      seen.length = 0;
      const claudeRun = await runHookBinary(CLAUDE_HOOK_BIN, [String(stubPort), 'menu'], claudeSinkHook(short), envPin);
      assert.equal(claudeRun.code, 0, claudeRun.err);
      const claudeBody = JSON.parse(seen[0].raw);
      assert.deepEqual(Object.keys(claudeBody).sort(), CLAUDE_BODY_KEYS, 'the Claude body key set is unchanged');
      assert.deepEqual(Object.keys(claudeBody.owner_sink).sort(), SINK_KEYS, 'the Claude owner_sink key set is unchanged');
      assert.equal(seen[0].headers[HOOK_KIND_HEADER], 'owner-sink', 'the Claude wrapper still declares owner-sink');

      seen.length = 0;
      const leadRun = await runHookBinary(LEAD_WORK_HOOK_BIN, [String(stubPort), 'PreToolUse'], codexSinkHook(short), envPin);
      assert.equal(leadRun.code, 0, leadRun.err);
      const leadBody = JSON.parse(seen[0].raw);
      assert.deepEqual(Object.keys(leadBody).sort(), LEAD_BODY_KEYS, 'the Codex lead body key set is unchanged');
      assert.deepEqual(Object.keys(leadBody.owner_sink).sort(), SINK_KEYS, 'the Codex lead owner_sink key set is unchanged');
    });
  });
});

describe('boundHookBody — the body rebuild, branch by branch', () => {
  // The over-bound rebuild moved out of bin/claude-hook.js's stdin `end` callback into
  // boundHookBody so each branch is directly drivable (it was guarded code with no test).
  // A small `safeMax` keeps every case a handful of characters, and the DEFAULT bound is exercised once.
  const { boundHookBody } = require('../bin/claude-hook.js');
  const SINK_TOOL = 'mcp__slack__slack_send_message';
  const CHECK = 'mcp__memda__memda_writing_check';
  const SAFE = 2000;

  test('(1) under the bound -> the body is unchanged, the text kept, nothing flagged', () => {
    const obj = {
      ctm_id: 'c',
      owner_sink: { surface: 'slack', words: 40, text: 'keep me' },
      payload: JSON.stringify({ tool_name: SINK_TOOL, tool_input: { draft: 'd'.repeat(20) } }),
    };
    const before = JSON.parse(JSON.stringify(obj));
    const body = boundHookBody(obj, { route: 'menu', toolName: SINK_TOOL, safeMax: SAFE });
    assert.equal(body, JSON.stringify(obj));
    assert.ok(body.length <= SAFE, 'a small body stays under the bound');
    assert.equal(obj.owner_sink.text, 'keep me');
    assert.equal('truncated' in obj.owner_sink, false, 'no truncated key');
    assert.deepEqual(obj, before, 'the object is untouched when nothing has to go');
  });

  test('(2) a sink over the bound -> payload loses tool_input, the text is kept whole', () => {
    const text = 'w '.repeat(500); // ~1000 chars: over the bound only via the payload copy
    const payload = JSON.stringify({ tool_name: SINK_TOOL, tool_input: { draft: 'x'.repeat(1500) } });
    const obj = { ctm_id: 'c', owner_sink: { surface: 'slack', words: 1000, text }, payload };
    assert.ok(JSON.stringify(obj).length > SAFE, 'the case really starts over the bound');
    const body = boundHookBody(obj, { route: 'menu', toolName: SINK_TOOL, safeMax: SAFE });
    assert.ok(body.length <= SAFE, 'the rebuild brings it under the bound');
    assert.equal(obj.owner_sink.text.length, 1000, 'the text is kept WHOLE');
    assert.equal('truncated' in obj.owner_sink, false, 'a text that arrived whole is never flagged');
    assert.equal('tool_input' in JSON.parse(obj.payload), false, 'the redundant payload copy went first');
  });

  test('(3) a sink still over the bound -> the text is dropped and flagged truncated', () => {
    const obj = {
      ctm_id: 'c',
      owner_sink: { surface: 'slack', words: 3000, text: 'a'.repeat(3000) },
      payload: JSON.stringify({ tool_name: SINK_TOOL, tool_input: { draft: 'x' } }),
    };
    const body = boundHookBody(obj, { route: 'menu', toolName: SINK_TOOL, safeMax: SAFE });
    assert.ok(body.length <= SAFE, 'dropping the text brings it under the bound');
    assert.equal('text' in obj.owner_sink, false, 'the over-cap text is dropped');
    assert.equal(obj.owner_sink.truncated, true, 'and flagged, which the gate answers with TOO_LONG_SINK_REASON');
    assert.equal(obj.owner_sink.surface, 'slack', 'the rest of the field survives (the flag rides the same shape)');
  });

  test('(4) a check over the bound -> payload loses the result, the draft stays whole', () => {
    const draft = 'd'.repeat(600);
    const payload = JSON.stringify({
      tool_name: CHECK, tool_input: { draft }, tool_response: { content: ['x'.repeat(1500)] },
    });
    const obj = { ctm_id: 'c', payload };
    assert.ok(JSON.stringify(obj).length > SAFE, 'the case really starts over the bound');
    const body = boundHookBody(obj, { route: 'PostToolUse', toolName: CHECK, safeMax: SAFE });
    assert.ok(body.length <= SAFE, 'the result was the disposable half');
    const parsed = JSON.parse(obj.payload);
    assert.equal(parsed.tool_input.draft.length, 600, 'the whole draft is still forwarded');
    assert.equal('tool_response' in parsed, false, 'the result went');
  });

  test('(5) a check still over the bound -> the draft goes too (no receipt)', () => {
    const payload = JSON.stringify({
      tool_name: CHECK, tool_input: { draft: 'd'.repeat(2500) }, tool_response: { content: ['y'.repeat(50)] },
    });
    const obj = { ctm_id: 'c', payload };
    const body = boundHookBody(obj, { route: 'PostToolUse', toolName: CHECK, safeMax: SAFE });
    assert.ok(body.length <= SAFE, 'the draft is the second thing to go');
    const parsed = JSON.parse(obj.payload);
    assert.equal('tool_input' in parsed, false, 'a draft past the cap is not forwarded');
    assert.equal('tool_result' in parsed, false);
  });

  test('(6) neither a sink nor a check over the bound -> the body is unchanged', () => {
    const payload = JSON.stringify({ tool_name: SINK_TOOL, tool_input: { message: 'm'.repeat(2500) } });
    const obj = { ctm_id: 'c', tool_name: SINK_TOOL, payload };
    const body = boundHookBody(obj, { route: 'PostToolUse', toolName: SINK_TOOL, safeMax: SAFE });
    assert.equal(body, JSON.stringify(obj), 'no rebuild applies: the serialization is returned as-is');
    assert.equal(JSON.parse(obj.payload).tool_input.message.length, 2500);
  });

  test('the default bound is the wrapper\'s own HOOK_BODY_SAFE_MAX', () => {
    assert.equal(boundHookBody({ a: 1 }, { route: 'menu', toolName: '' }), '{"a":1}');
  });
});
