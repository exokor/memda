'use strict';

// the publish gate, end to end over the REAL seams —
//
//   A Slack-send MCP call with 40 words and no check this turn is denied with the sink reason;
//          after a `memda_writing_check` PostToolUse on the same text it is allowed.
//   A Bash python heredoc running `gws docs documents batchUpdate` with 40 inserted words is a
//          sink and is gated.
//   A turn whose start CTM did not see is allowed (a restart can never block a publish).
//   A FAILING check still allows the publish; the ledger shows check_calls >= 1, sink_calls = 1.
//   CTM session messaging, session asks, landing tools, Write/Edit and git are never sinks.
//   meta   200 sink decisions across 20 sessions answer within the 800 ms budget or fail open; no hang;
//          the ledger's counts equal the calls.
//
//   The denial NAMES the destination: `(chat)`/`"slack"`, `(email)`/`"email"`,
//          `(document)`/`"doc"`, each through the real seam;
//   A check covers a send only on the same rule surface (email ≠ slack; slack_dm = chat; a
//          check that named no surface covers nothing), and the row says which reason refused it;
//   Every pre-existing exemption still allows (under 25 words, a sub-agent call, an unseen
//          turn start, a sink whose text did not cross while a check exists);
//   The ledger row holds a COUNT per reason code and a surface — never draft text, never the
//          denial sentence;
//   CTM_OWNER_SINK_SURFACE=0 restores today's verdicts and today's denial sentence, byte for
//          byte.
//
// "CTM unreachable / > 800 ms ⇒ allowed, nothing printed" is exercised against the REAL wrapper
// (bin/claude-hook.js) as a child process, because that is where the budget lives.
//
// @test-inputs: ../lib/api/ingress.js ../lib/turn-route-ledger.js ../lib/storage/turn-routes-store.js ../lib/migrations/v72-turn-routes.js ../bin/claude-hook.js ../../shared/owner-sinks.js

const { test, describe, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const http = require('node:http');
const path = require('node:path');
const { execFile } = require('node:child_process');

const ingress = require('../lib/api/ingress');
const ledger = require('../lib/turn-route-ledger');
const { createTurnRoutesStore } = require('../lib/storage/turn-routes-store');
const claudeHook = require('../bin/claude-hook');
const ownerSinks = require('@memda/shared/owner-sinks');
const text = require('../lib/source-corpus/text');
const { pickPortNumber } = require('../tests/helpers/server-fixture');

const HOOK_BIN = require.resolve('../bin/claude-hook.js');
const SESSION = 'sess-owner-1';
const PROMPT = 'prompt-1';
// Invented text only (repo fixture rule).
const FORTY_WORDS = Array.from({ length: 40 }, (_, i) => `word${i}`).join(' ');
// The denial NAMES the destination — for a Slack send the rule surface is `chat` and the
// check argument is "slack". The shared helper is the one source of that text; the older,
// surface-agnostic sentence is `ownerSinks.SINK_REASON`, kept verbatim as the flag-off fallback.
const REASON = ownerSinks.sinkReason('slack');
const OLD_REASON = ownerSinks.SINK_REASON;

let tmp;
let db;
let store;

before(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-owner-sink-'));
  const Database = require('better-sqlite3');
  db = new Database(path.join(tmp, 'task-manager.db'));
});

after(() => {
  try { db.close(); } catch { /* expected: an already-closed handle has nothing to release */ }
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* expected: temp dir cleanup is best-effort */ }
});

beforeEach(() => {
  db.exec('DROP TABLE IF EXISTS turn_routes');
  store = createTurnRoutesStore({ getDb: () => db });
  ledger.resetLedgerFailureReportForTest();
  ingress._resetOwnerSinkGateForTest();
});

/** The REAL ledger over the temp database — only the owner RPC is replaced by the store. */
function realLedger() {
  return ledger.createTurnRouteLedger({
    transport: (action, payload) => {
      if (action === ledger.OWNER_OPS.decision) return store.recordRouteDecision(payload);
      if (action === ledger.OWNER_OPS.toolCall) return store.recordToolCall(payload);
      return store.recordEditPath(payload);
    },
  });
}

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
    recordSessionDiagnostic: () => {},
    dbModule: { getWorkerSession: () => null, recordSessionEditPath: () => {}, listLiveWorkerSessions: () => [] },
    getSession: () => ({ id: SESSION, cwd: '/proj/repo' }),
    turnRouteLedger: realLedger(),
    ...overrides,
  };
}

/** The answer a hook route wrote, or null when it wrote the empty `{}` body (no opinion). */
function answerOf(res) {
  if (!res.body || res.body === '{}') return null;
  return JSON.parse(res.body);
}

/** Drive the PreToolUse `menu` route (the sink gate's Claude seam) and return its parsed answer. */
function driveMenu(payload, overrides = {}) {
  ingress.configure(deps(overrides));
  const res = responseRecorder();
  ingress.handleClaudeHook(requestStub(JSON.stringify(payload)), res, new URL('http://localhost/hook/claude/menu'));
  return { answer: answerOf(res), status: res.status };
}

/** Drive the PostToolUse stream (receipt + counter writes). */
function drivePostToolUse(payload, overrides = {}) {
  ingress.configure(deps(overrides));
  const res = responseRecorder();
  ingress.handleClaudeHook(requestStub(JSON.stringify(payload)), res, new URL('http://localhost/hook/claude/PostToolUse'));
  return { answer: answerOf(res), status: res.status };
}

function driveStart(promptId = PROMPT, overrides = {}) {
  ingress.configure(deps(overrides));
  const res = responseRecorder();
  ingress.handleClaudeHook(
    requestStub(JSON.stringify({ ctm_id: SESSION, hook_event_name: 'UserPromptSubmit', prompt_id: promptId })),
    res,
    new URL('http://localhost/hook/claude/start'),
  );
  return res;
}

/** A sink PreToolUse payload built by the REAL wrapper classifier (so the wire is not a fixture guess). */
function menuPayload(toolName, toolInput, { promptId = PROMPT, sessionId = SESSION } = {}) {
  const hook = { hook_event_name: 'PreToolUse', tool_name: toolName, tool_input: toolInput, prompt_id: promptId };
  const ownerSink = claudeHook.ownerSinkField(hook, { withText: true });
  return { ctm_id: sessionId, prompt_id: promptId, tool_name: toolName, hook_event_name: 'PreToolUse', ...(ownerSink ? { owner_sink: ownerSink } : {}) };
}

/**
 * A `memda_writing_check` PostToolUse: the draft rides the raw payload, exactly as the wrapper sends
 * it. `surface` is the check's own argument (`memda_writing_check`'s `surface`), which decides the
 * rule surface the receipt can cover; omitted, the call names no surface and covers
 * no send.
 */
function checkPostToolUse(draft, { promptId = PROMPT, isError = false, surface = null } = {}) {
  const toolInput = { draft, ...(typeof surface === 'string' ? { surface } : {}) };
  return {
    ctm_id: SESSION,
    prompt_id: promptId,
    hook_event_name: 'PostToolUse',
    tool_name: 'mcp__memda__memda_writing_check',
    tool_input: {},
    payload: JSON.stringify({ tool_name: 'mcp__memda__memda_writing_check', tool_input: toolInput, tool_response: { is_error: isError } }),
  };
}

function sinkPostToolUse(toolName, toolInput, { promptId = PROMPT } = {}) {
  const hook = { hook_event_name: 'PostToolUse', tool_name: toolName, tool_input: toolInput, prompt_id: promptId };
  const ownerSink = claudeHook.ownerSinkField(hook, { withText: false });
  return { ctm_id: SESSION, prompt_id: promptId, hook_event_name: 'PostToolUse', tool_name: toolName, tool_input: {}, ...(ownerSink ? { owner_sink: ownerSink } : {}) };
}

function rows() {
  const exists = db.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE type='table' AND name='turn_routes'").get().n;
  if (!exists) return [];
  return db.prepare('SELECT * FROM turn_routes').all();
}

describe('a Slack send with no check this turn is denied, and allowed after one', () => {
  test('denied with the sink reason, then allowed once the check ran on the same text', () => {
    driveStart();
    const payload = menuPayload('mcp__slack__slack_send_message', { channel: 'C0FIXTURE', text: FORTY_WORDS });
    assert.equal(payload.owner_sink.surface, 'slack', 'the wrapper classified the MCP sink');
    assert.equal(payload.owner_sink.words, 40);

    const first = driveMenu(payload);
    assert.equal(first.answer.deny, true);
    assert.match(first.answer.reason, /^This call publishes text as the owner \(chat\)\./);
    assert.ok(first.answer.reason.includes(REASON));
    assert.equal(rows()[0].sink_denied, 1);

    // The check runs on the SAME text: the gate's receipt.
    drivePostToolUse(checkPostToolUse(FORTY_WORDS, { surface: 'slack' }));
    const second = driveMenu(payload);
    assert.equal(second.answer, null, 'no deny once a covering check ran');

    // The publish completed: the ledger counts it.
    drivePostToolUse(sinkPostToolUse('mcp__slack__slack_send_message', { text: FORTY_WORDS }));
    const row = rows()[0];
    assert.equal(row.sink_calls, 1);
    assert.equal(row.check_calls, 1);
  });

  test('a check on OTHER text does not cover the publish', () => {
    driveStart();
    drivePostToolUse(checkPostToolUse('a completely different draft about another subject entirely and its own words', { surface: 'slack' }));
    const answer = driveMenu(menuPayload('mcp__slack__slack_send_message', { text: FORTY_WORDS })).answer;
    assert.equal(answer.deny, true);
  });

  test('a publish under MIN_GATED_WORDS is exempt', () => {
    driveStart();
    const short = 'a short note of only ten words here';
    const answer = driveMenu(menuPayload('mcp__slack__slack_send_message', { text: short })).answer;
    assert.equal(answer, null);
  });

  test('the REAL wrapper renders CTM\'s deny as the PreToolUse permissionDecision line', async () => {
    // The whole seam, end to end: a sink PreToolUse through bin/claude-hook.js against a CTM stub
    // that answers the gate's wire. This is the line Claude Code refuses the call on.
    const server = http.createServer((req, res) => {
      let body = '';
      req.on('data', (chunk) => { body += chunk; });
      req.on('end', () => {
        const parsed = JSON.parse(body);
        assert.equal(parsed.owner_sink.surface, 'slack');
        assert.equal(parsed.owner_sink.words, 40);
        assert.ok(parsed.owner_sink.text.includes('word0'));
        res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ deny: true, reason: `DENIED:${parsed.owner_sink.surface}` }));
      });
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;
    const payload = JSON.stringify({ ctm_id: SESSION, prompt_id: PROMPT, hook_event_name: 'PreToolUse', tool_name: 'mcp__slack__slack_send_message', tool_input: { text: FORTY_WORDS } });
    try {
      const result = await new Promise((resolve) => {
        const child = execFile(process.execPath, [HOOK_BIN, String(port), 'menu'], { env: { ...process.env, CTM_SESSION_ID: SESSION } }, (error, stdout, stderr) => resolve({ error, stdout, stderr }));
        child.stdin.end(payload);
      });
      assert.equal(result.error, null, `stderr: ${result.stderr}`);
      const line = JSON.parse(result.stdout.trim());
      assert.deepEqual(line, {
        hookSpecificOutput: {
          hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: 'DENIED:slack',
        },
      });
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });

  test('the wrapper renders an allow answer as NOTHING (the call proceeds)', async () => {
    const server = http.createServer((req, res) => {
      req.resume();
      req.on('end', () => res.writeHead(200, { 'Content-Type': 'application/json' }).end('{}'));
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;
    const payload = JSON.stringify({ ctm_id: SESSION, prompt_id: PROMPT, hook_event_name: 'PreToolUse', tool_name: 'mcp__slack__slack_send_message', tool_input: { text: FORTY_WORDS } });
    try {
      const result = await new Promise((resolve) => {
        const child = execFile(process.execPath, [HOOK_BIN, String(port), 'menu'], { env: { ...process.env, CTM_SESSION_ID: SESSION } }, (error, stdout, stderr) => resolve({ error, stdout, stderr }));
        child.stdin.end(payload);
      });
      assert.equal(result.error, null, `stderr: ${result.stderr}`);
      assert.equal(result.stdout, '');
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });
});

describe('a Bash heredoc writing a Doc is gated', () => {
  const command = [
    "python3 - <<'PY'",
    'import gws_cli',
    `gws_cli.cli('gws','docs','documents','batchUpdate',DOC,'{"requests":[{"insertText":{"text":"${FORTY_WORDS}"}}]}')`,
    'PY',
  ].join('\n');

  test('the wrapper classifies it as a doc sink and CTM denies it with no check', () => {
    driveStart();
    const payload = menuPayload('Bash', { command });
    assert.equal(payload.owner_sink.surface, 'doc');
    assert.ok(payload.owner_sink.words >= 25);
    assert.equal(driveMenu(payload).answer.deny, true);
  });

  test('a check on the published text allows the same call', () => {
    driveStart();
    const payload = menuPayload('Bash', { command });
    // The check names the SAME rule surface (a doc sink needs a `surface: "doc"` check).
    drivePostToolUse(checkPostToolUse(payload.owner_sink.text, { surface: 'doc' }));
    assert.equal(driveMenu(payload).answer, null);
  });
});

describe('the gate fails open', () => {
  test('a turn whose start CTM did not see is allowed', () => {
    // No driveStart: this process never saw the turn's UserPromptSubmit (a restart mid-turn).
    const answer = driveMenu(menuPayload('mcp__slack__slack_send_message', { text: FORTY_WORDS })).answer;
    assert.equal(answer, null);
  });

  test('the gate flag off ⇒ CTM never denies', () => {
    const previous = process.env.CTM_OWNER_SINK_GATE;
    process.env.CTM_OWNER_SINK_GATE = '0';
    try {
      driveStart();
      assert.equal(driveMenu(menuPayload('mcp__slack__slack_send_message', { text: FORTY_WORDS })).answer, null);
    } finally {
      if (previous === undefined) delete process.env.CTM_OWNER_SINK_GATE;
      else process.env.CTM_OWNER_SINK_GATE = previous;
    }
  });

  test('an unreachable CTM prints NOTHING and exits 0 (the real wrapper, a closed port)', async () => {
    const port = await pickPortNumber();
    const payload = JSON.stringify({ ctm_id: SESSION, prompt_id: PROMPT, hook_event_name: 'PreToolUse', tool_name: 'mcp__slack__slack_send_message', tool_input: { text: FORTY_WORDS } });
    const result = await new Promise((resolve) => {
      const child = execFile(process.execPath, [HOOK_BIN, String(port), 'menu'], { env: { ...process.env, CTM_SESSION_ID: SESSION } }, (error, stdout, stderr) => resolve({ error, stdout, stderr }));
      child.stdin.end(payload);
    });
    assert.equal(result.error, null, `the hook must exit 0 (stderr: ${result.stderr})`);
    assert.equal(result.stdout, '', 'nothing is printed when CTM cannot answer');
  });

  test('a CTM that never answers: the wrapper ABANDONS the request (bounded), prints nothing, and exits 0', async () => {
    // The bound is proved CAUSALLY, not by a clock read: the stub CTM never writes a byte, the child
    // therefore exits only because its own request deadline fired, and the stub observes the client's
    // socket close with the response unfinished. A wrapper with no budget would hang here, and the
    // test's own hang guard would name it.
    let clientGaveUp = false;
    const server = http.createServer((req, res) => {
      req.resume();
      res.on('close', () => { if (!res.writableEnded) clientGaveUp = true; });
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;
    const payload = JSON.stringify({ ctm_id: SESSION, prompt_id: PROMPT, hook_event_name: 'PreToolUse', tool_name: 'mcp__slack__slack_send_message', tool_input: { text: FORTY_WORDS } });
    try {
      const result = await new Promise((resolve) => {
        const child = execFile(process.execPath, [HOOK_BIN, String(port), 'menu'], { env: { ...process.env, CTM_SESSION_ID: SESSION } }, (error, stdout, stderr) => resolve({ error, stdout, stderr }));
        child.stdin.end(payload);
      });
      assert.equal(result.error, null, `the hook must exit 0 (stderr: ${result.stderr})`);
      assert.equal(result.stdout, '', 'nothing is printed for an answer that never came');
      assert.equal(clientGaveUp, true, 'the wrapper destroyed its request instead of waiting for ever');
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });

  test('the wrapper asks nothing for a non-sink call', () => {
    assert.equal(claudeHook.ownerSinkField({ hook_event_name: 'PreToolUse', tool_name: 'send_message', tool_input: { text: FORTY_WORDS } }, { withText: true }), undefined);
  });
});

describe('a FAILING check still allows the publish (the owner override)', () => {
  test('check_calls >= 1 and sink_calls = 1 in the ledger', () => {
    driveStart();
    // The check RAN and FAILED (its own tool result is an error) — the gate only needs it to have run.
    drivePostToolUse(checkPostToolUse(FORTY_WORDS, { isError: true, surface: 'slack' }));
    assert.equal(driveMenu(menuPayload('mcp__slack__slack_send_message', { text: FORTY_WORDS })).answer, null);
    drivePostToolUse(sinkPostToolUse('mcp__slack__slack_send_message', { text: FORTY_WORDS }));
    const row = rows()[0];
    assert.equal(row.check_calls, 1);
    assert.equal(row.sink_calls, 1);
    assert.equal(row.sink_denied, 0);
  });
});

describe('never-sink calls are never denied through the seam', () => {
  test('session messaging, asks, landing tools, Write/Edit and git are allowed', () => {
    driveStart();
    const NEVER = [
      ['send_message', { text: FORTY_WORDS }],
      ['SendMessage', { message: FORTY_WORDS }],
      ['mcp__ctm__send_message', { text: FORTY_WORDS }],
      ['memda_session_ask', { question: FORTY_WORDS }],
      ['memda_session_reply', { text: FORTY_WORDS }],
      ['memda_landing_submit', {}],
      ['Write', { file_path: '/tmp/x.md', content: FORTY_WORDS }],
      ['Edit', { file_path: '/tmp/x.md', new_string: FORTY_WORDS }],
      ['Bash', { command: 'git push origin main' }],
    ];
    for (const [toolName, toolInput] of NEVER) {
      const answer = driveMenu(menuPayload(toolName, toolInput)).answer;
      assert.equal(answer, null, toolName);
    }
  });
});

describe('the gate is language-neutral, and its English numbers do not move', () => {
  // Invented Chinese clauses only (repo fixture rule). Chinese is written without spaces, so under the
  // OLD letter-run rule the whole send was a handful of tokens and never reached the 25-word gate.
  const CLAUSES = [
    '市场周报已经完成，本周新增订单数量比上周增加了百分之十二点五。',
    '库存数字每天更新一次，负责人在周二复核了全部记录并确认无误。',
    '客户咨询次数连续三周下降，服务团队已经调整了排班和响应流程。',
    '下一阶段计划包括扩充数据来源、完善校验规则并加强周度回顾。',
  ];
  const L8_TEXT = Array.from({ length: 11 }, (_, i) => CLAUSES[i % CLAUSES.length]).join('');

  test('a 300-character Chinese send is denied for want of a check, and allowed after one', () => {
    assert.ok(L8_TEXT.length >= 300, `the send is at least 300 characters (${L8_TEXT.length})`);
    // What the previous tokenizer saw: one token per punctuation-separated run, well under the gate.
    const oldTokens = L8_TEXT.match(/[\p{L}\p{N}]+/gu) || [];
    assert.ok(oldTokens.length < ownerSinks.MIN_GATED_WORDS, `exempt before this change (${oldTokens.length} tokens)`);
    assert.ok(ownerSinks.wordCount(L8_TEXT) >= ownerSinks.MIN_GATED_WORDS,
      `gated now (${ownerSinks.wordCount(L8_TEXT)} words)`);

    driveStart();
    const payload = menuPayload('mcp__slack__slack_send_message', { channel: 'C0FIXTURE', text: L8_TEXT });
    assert.equal(payload.owner_sink.surface, 'slack');
    assert.ok(payload.owner_sink.words >= ownerSinks.MIN_GATED_WORDS, `the wrapper counts ${payload.owner_sink.words}`);

    const denied = driveMenu(payload);
    assert.equal(denied.answer.deny, true, 'a Chinese send is gated like any other');
    assert.ok(denied.answer.reason.includes(REASON), denied.answer.reason);

    // The check runs on the SAME text: the receipt covers it and the publish goes through.
    drivePostToolUse(checkPostToolUse(L8_TEXT, { surface: 'slack' }));
    assert.equal(driveMenu(payload).answer, null, 'covered by its own check');
  });

  test('an English paragraph counts and shingles exactly as it did before the change', () => {
    const paragraph = [
      'The review programme ran on a weekly cadence through the whole year.',
      'Every session in the tracker was recorded by the planning desk.',
      'No source in the packet defines the review metric or its denominator.',
      'The count of forty three stands as the programme total for the cycle.',
    ].join(' ');
    // Literal values recorded from the implementation BEFORE the language-neutral change.
    assert.equal(ownerSinks.wordCount(paragraph), 48);
    assert.deepEqual(ownerSinks.shingleHashes(paragraph), [
      8302133070595959, 2382099995097378, 1597227120572547, 8660931745258924, 7617084336222599,
      4417986505511822, 8613551251667777, 6661292014791966, 4883373522600993, 7164282456374423,
      600892317966667, 8227445009923342, 1757179150646215, 78556931974660, 6638550519872139,
      538533945397434, 5931955007821574, 1824900712833385, 6929304603040604, 3329315330281750,
      4504156132368202, 1871699620875903, 7093637033948492, 892174924803910, 3562675264395041,
      6773904962494713, 1736689122386614, 8213700915756378, 3856403650410868, 1480395098531236,
      569840159059524, 2576141088632765, 3871431760623575, 7436709127003833, 794406447651375,
      3611001916827870, 8139362076902710, 4392701456103586, 5207929047688087, 2295159952610142,
      449970309434420, 3417701807298617, 683538676465550, 5015732243742384,
    ]);
  });
});

describe('a text typed in NFC and the same text typed in NFD are the same text', () => {
  // Invented sentences, deliberately full of marks that NFC composes and NFD decomposes. The
  // comparison is over values, not spellings: same tokens, same terms, same shingles, same word count.
  const NFC = [
    'The café programme in Việt Nam covered the São Paulo region.',
    'Every résumé in the tracker was reviewed by the Zürich desk.',
    'The naïve plan for the façade was recorded in the archive.',
    'No source in the packet defines the métrique or its denominator.',
  ].join(' ');
  const NFD = NFC.normalize('NFD');

  test('NFC/NFD give equal tokens, terms, shingles and word count, and one covers the other', () => {
    assert.notEqual(NFD, NFC, 'the fixture really is decomposed');
    assert.ok(NFD.length > NFC.length, `NFD spells each marked letter out (${NFD.length} > ${NFC.length})`);

    assert.deepEqual(text.tokens(NFD), text.tokens(NFC));
    assert.deepEqual(text.terms(NFD), text.terms(NFC));
    assert.deepEqual(text.shingleHashes(NFD), text.shingleHashes(NFC));
    assert.ok(text.shingleHashes(NFC).length > 0, 'the paragraph is long enough to shingle');

    assert.deepEqual(ownerSinks.tokenize(NFD), ownerSinks.tokenize(NFC));
    assert.equal(ownerSinks.wordCount(NFD), ownerSinks.wordCount(NFC));
    assert.ok(ownerSinks.wordCount(NFC) >= ownerSinks.MIN_GATED_WORDS, `gated (${ownerSinks.wordCount(NFC)} words)`);
    assert.deepEqual([...ownerSinks.shingleHashes(NFD)], [...ownerSinks.shingleHashes(NFC)]);

    // The gate itself: publish the composed text, run the check on the decomposed spelling.
    driveStart();
    const payload = menuPayload('mcp__slack__slack_send_message', { channel: 'C0FIXTURE', text: NFC });
    assert.equal(payload.owner_sink.surface, 'slack');
    const denied = driveMenu(payload);
    assert.equal(denied.answer.deny, true, 'an unchecked send is gated');
    assert.ok(denied.answer.reason.includes(REASON), denied.answer.reason);

    drivePostToolUse(checkPostToolUse(NFD, { surface: 'slack' }));
    assert.equal(driveMenu(payload).answer, null, 'an NFD check covers the NFC send');
  });
});

// ── Activation by DESTINATION. The denial names the surface; a check
// covers a send only on the SAME rule surface; the turn's row records the surface and the
// closed-vocabulary reason each refusal answered with — counts and a name, never the text.

describe('the denial names the destination and the `surface` the check takes', () => {
  // surface (the wrapper's), rule surface (the parenthetical), the check's `surface` argument, the noun.
  const CASES = [
    ['mcp__slack__slack_send_message', { text: FORTY_WORDS }, 'slack', 'chat', 'slack', 'chat'],
    ['mcp__gmail__gmail_send_message', { body: FORTY_WORDS }, 'email', 'email', 'email', 'email'],
    ['mcp__google_docs__documents_batch_update', { requests: [{ insertText: { text: FORTY_WORDS } }] }, 'doc', 'document', 'doc', 'documents'],
  ];

  for (const [toolName, toolInput, surface, rule, arg, noun] of CASES) {
    test(`${surface}: "(${rule})", with surface "${arg}", for ${noun}`, () => {
      driveStart();
      const payload = menuPayload(toolName, toolInput);
      assert.equal(payload.owner_sink.surface, surface, 'the wrapper classified the sink surface');
      const { answer } = driveMenu(payload);
      assert.equal(answer.deny, true);
      // The ONE source of the sentence (packages/shared/owner-sinks.js#sinkReason), so no second copy is pinned.
      assert.equal(answer.reason, ownerSinks.sinkReason(surface));
      assert.ok(answer.reason.startsWith(`This call publishes text as the owner (${rule}).`), answer.reason);
      assert.ok(answer.reason.includes(`with surface "${arg}" first`), answer.reason);
      assert.ok(answer.reason.includes(`writing rules for ${noun}.`), answer.reason);
    });
  }
});

describe('a check covers a send only on the same rule surface', () => {
  test('an email check does not cover a Slack send of the same text', () => {
    driveStart();
    drivePostToolUse(checkPostToolUse(FORTY_WORDS, { surface: 'email' }));
    const { answer } = driveMenu(menuPayload('mcp__slack__slack_send_message', { text: FORTY_WORDS }));
    assert.equal(answer.deny, true, 'the same text, but checked for email');
    assert.equal(answer.reason, ownerSinks.sinkReason('slack'), 'the denial names THIS sink\'s surface');
    const row = rows()[0];
    assert.equal(row.sink_surface, 'chat', 'the row names the send\'s rule surface');
    assert.deepEqual(JSON.parse(row.deny_reasons_json), { other_surface: 1 },
      'the text WAS covered — by another destination');
  });

  test('a slack_dm check DOES cover the Slack send (both are the chat rule surface)', () => {
    driveStart();
    drivePostToolUse(checkPostToolUse(FORTY_WORDS, { surface: 'slack_dm' }));
    assert.equal(driveMenu(menuPayload('mcp__slack__slack_send_message', { text: FORTY_WORDS })).answer, null);
    const row = rows()[0];
    assert.equal(row.sink_surface, 'chat');
    assert.equal(row.check_calls, 1);
    assert.deepEqual(JSON.parse(row.deny_reasons_json), {}, 'nothing was refused');
  });

  test('a check that named no surface covers nothing', () => {
    driveStart();
    drivePostToolUse(checkPostToolUse(FORTY_WORDS));
    const { answer } = driveMenu(menuPayload('mcp__slack__slack_send_message', { text: FORTY_WORDS }));
    assert.equal(answer.deny, true, 'an un-surfaced check may not stand in for a chat one');
    const row = rows()[0];
    assert.equal(row.sink_surface, 'chat');
    assert.equal(JSON.parse(row.deny_reasons_json).other_surface, 1);
  });
});

describe('every exemption that allowed a call before still allows it', () => {
  test('under MIN_GATED_WORDS is exempt', () => {
    driveStart();
    assert.equal(driveMenu(menuPayload('mcp__slack__slack_send_message', { text: 'a short note of only ten words here' })).answer, null);
  });

  test('a sub-agent call is exempt (its tool calls land on the lead\'s ctm_id)', () => {
    driveStart();
    const payload = { ...menuPayload('mcp__slack__slack_send_message', { text: FORTY_WORDS }), agent_id: 'agent-fixture-1' };
    assert.equal(driveMenu(payload).answer, null);
  });

  test('a turn whose start this process did not see is exempt', () => {
    // No driveStart: a CTM restart mid-turn lost the receipts, so it must not deny on them.
    assert.equal(driveMenu(menuPayload('mcp__slack__slack_send_message', { text: FORTY_WORDS })).answer, null);
  });

  test('a payload naming no lead session is exempt', () => {
    driveStart();
    const payload = { ...menuPayload('mcp__slack__slack_send_message', { text: FORTY_WORDS }), ctm_id: '' };
    assert.equal(ingress.ownerSinkVerdict(payload), null, 'no session, no receipts to compare against');
  });

  test('a sink whose text did not cross is covered by ANY check in the turn', () => {
    driveStart();
    // The wire shape the gate reads when the published text is not extractable: the wrapper's own
    // field, with the word count of the real document and no `text` to compare against (only a text
    // that EXISTS can be compared against a specific destination).
    const payload = {
      ctm_id: SESSION, prompt_id: PROMPT, hook_event_name: 'PreToolUse',
      tool_name: 'mcp__google_docs__documents_batch_update',
      owner_sink: { surface: 'doc', words: 40 },
    };
    assert.deepEqual(ingress.ownerSinkVerdict(payload), { reason: ownerSinks.sinkReason('doc'), code: 'no_check' },
      'with no check at all it is still refused');
    drivePostToolUse(checkPostToolUse('some other draft entirely, checked for chat', { surface: 'slack' }));
    assert.equal(ingress.ownerSinkVerdict(payload), null, 'any check in the turn covers a text we cannot read');
  });
});

describe('the ledger row holds a count per denial reason and no text', () => {
  test('two refusals with different reasons are counted, and no column carries any text', () => {
    // An invented marker, in the published text and in the checked draft: it must not reach the row.
    const MARKED = `ZZ-MARKER-7 ${FORTY_WORDS}`;
    driveStart();
    // 1) nothing in the turn covered the text -> no_check
    assert.equal(driveMenu(menuPayload('mcp__slack__slack_send_message', { channel: 'C0FIXTURE', text: MARKED })).answer.deny, true);
    // 2) the SAME text was checked — for email -> other_surface
    drivePostToolUse(checkPostToolUse(MARKED, { surface: 'email' }));
    assert.equal(driveMenu(menuPayload('mcp__slack__slack_send_message', { channel: 'C0FIXTURE', text: MARKED })).answer.deny, true);

    const all = rows();
    assert.equal(all.length, 1, 'one ledger row per turn');
    const row = all[0];
    assert.deepEqual(JSON.parse(row.deny_reasons_json), { no_check: 1, other_surface: 1 });
    assert.equal(row.sink_surface, 'chat', 'the turn\'s last sink/check surface');
    for (const [column, value] of Object.entries(row)) {
      const printed = String(value);
      assert.ok(!printed.includes('ZZ-MARKER-7'), `${column} carries no draft text`);
      assert.ok(!printed.includes('word0'), `${column} carries no draft text`);
      assert.ok(!printed.includes('publishes text as the owner'), `${column} carries no denial sentence`);
    }
  });
});

describe('CTM_OWNER_SINK_SURFACE=0 restores today\'s verdicts and today\'s text', () => {
  // The surface-agnostic sentence, verbatim from packages/ctm/lib/api/ingress.js at HEAD (the same
  // string packages/shared/owner-sinks.js#SINK_REASON now holds). Pinned literally so this test proves the
  // flag-off path does NOT go through sinkReason, rather than comparing a constant with itself.
  const HISTORICAL_REASON = 'This call publishes text as the owner. Run memda_writing_check on this exact text first (memda_writing_pack if you have not loaded the owner\'s voice), then retry. The check does not have to pass.';

  function withSurfaceFlagOff(fn) {
    const previous = process.env.CTM_OWNER_SINK_SURFACE;
    process.env.CTM_OWNER_SINK_SURFACE = '0';
    try { fn(); } finally {
      if (previous === undefined) delete process.env.CTM_OWNER_SINK_SURFACE;
      else process.env.CTM_OWNER_SINK_SURFACE = previous;
    }
  }

  test('the denial is the historical sentence, byte for byte', () => {
    withSurfaceFlagOff(() => {
      driveStart();
      const { answer } = driveMenu(menuPayload('mcp__slack__slack_send_message', { text: FORTY_WORDS }));
      assert.equal(answer.deny, true);
      assert.equal(answer.reason, HISTORICAL_REASON);
      assert.equal(answer.reason, OLD_REASON);
      assert.ok(!answer.reason.includes('(chat)'), 'the surface is not named when the flag is off');
    });
  });

  test('any check in the turn covers any sink again — the older rule', () => {
    withSurfaceFlagOff(() => {
      driveStart();
      drivePostToolUse(checkPostToolUse(FORTY_WORDS, { surface: 'email' }));
      assert.equal(driveMenu(menuPayload('mcp__slack__slack_send_message', { text: FORTY_WORDS })).answer, null,
        'off, the surface is not part of the cover test');
    });
  });
});

describe('meta: 200 sink decisions across 20 sessions resolve or fail open, with no hang', () => {
  test('every decision answers within the budget and the ledger counts equal the calls', async () => {
    const sessions = Array.from({ length: 20 }, (_, i) => `sess-${i}`);
    // One UserPromptSubmit per session: the turn START the gate keys its fail-open on.
    for (let i = 0; i < sessions.length; i += 1) {
      ingress.configure(deps({ getSession: () => ({ id: sessions[i], cwd: '/proj/repo' }) }));
      const res = responseRecorder();
      ingress.handleClaudeHook(
        requestStub(JSON.stringify({ ctm_id: sessions[i], hook_event_name: 'UserPromptSubmit', prompt_id: `prompt-${i}` })),
        res,
        new URL('http://localhost/hook/claude/start'),
      );
    }

    let denied = 0;
    const decisions = [];
    for (let i = 0; i < 200; i += 1) {
      const sessionId = sessions[i % sessions.length];
      const promptId = `prompt-${i % sessions.length}`;
      const payload = menuPayload('mcp__slack__slack_send_message', { text: FORTY_WORDS }, { promptId, sessionId });
      // The decision is SYNCHRONOUS by construction (lib/api/ingress.js#ownerSinkVerdict reads two
      // in-process maps and returns), which is what keeps every call inside the wrapper's 800 ms
      // budget: nothing here awaits, so a call cannot time out. The wrapper's own budget is proved
      // causally in the abandoned request, never by a clock read here.
      const { answer } = driveMenu(payload, { getSession: () => ({ id: sessionId, cwd: '/proj/repo' }) });
      decisions.push(answer);
      if (answer && answer.deny) denied += 1;
    }
    assert.equal(denied, 200, 'every sink call with no check is denied');
    assert.equal(decisions.length, 200);
    assert.equal(ingress.ownerSinkVerdict({}), null,
      'a synchronous decision — a promise here would mean the route could not answer the hook in time');

    // The ledger's counts equal the calls: one sink_denied per denial, one sink_calls per publish —
    // and the 20 sessions' totals add up to the calls (the per-turn row caps at one turn each).
    const all = rows();
    assert.equal(all.reduce((sum, row) => sum + Number(row.sink_denied), 0), 200);
    assert.equal(all.filter((row) => Number(row.sink_denied) > 0).length, 20, 'one row per session turn');
  });
});
