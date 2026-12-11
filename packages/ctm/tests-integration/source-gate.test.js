'use strict';

// The source-fidelity half of the publish gate, end to end over the REAL seams —
//
//   * a send whose covering check ran with the source comparison skipped is denied with
//     SOURCE_SKIPPED_REASON;
//   * a send containing a blocking claim is denied, and the reason names the first 160
//     characters of that claim;
//   * the SAME send after a re-check that disputes the claim is allowed;
//   * the same send with the sentence changed is allowed without a re-check, and the turn's
//     `sent_after_blocking` becomes 1;
//   * CTM_SOURCE_GATE=0 restores today's verdict for the skipped and blocking cases;
//   * an unparseable `tool_response` records status `unknown` and never denies;
//   * a sentinel sentence present in the draft, the sources, the findings and a gap
//     `detail` appears in no table, and `evidence_json` holds exactly the six evidence keys;
//   * checkEvidenceCounts (lib/owner-sink-evidence.js) reads the gap CODE off the gap
//     OBJECTS as well as bare strings, drops malformed entries and de-duplicates;
//   * the Codex hook path (/hook/codex/pre-tool-use, bin/codex-lead-work-hook.js:73) gets the
//     same two denies.
//
// Modelled on tests-integration/owner-sink-gate.test.js: same temp sqlite database, same real ledger
// over the temp store, the same way of posting hook payloads through lib/api/ingress.js.
//
// @test-inputs: ../lib/api/ingress.js ../lib/owner-sink-evidence.js ../lib/turn-route-ledger.js ../lib/storage/turn-routes-store.js ../lib/migrations/v72-turn-routes.js ../lib/hook-response-text.js ../bin/claude-hook.js ../../shared/owner-sinks.js

const { test, describe, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const ingress = require('../lib/api/ingress');
const ledger = require('../lib/turn-route-ledger');
const { createTurnRoutesStore, EVIDENCE_STATUSES, EVIDENCE_GAP_CODES } = require('../lib/storage/turn-routes-store');
const ownerSinks = require('@memda/shared/owner-sinks');
const claudeHook = require('../bin/claude-hook');
// The corpus route + scan under the owner-turn flag.
const { scanCorpus } = require('../lib/source-corpus/scan');
const { extractBlocks } = require('../lib/source-corpus/extract');
const { resolveFamily } = require('../lib/source-corpus/family');
const { handleSourceCorpus } = require('../lib/api/source-corpus');
// The ONE origin predicate — the fixture imports the header list rather than hard-coding
// a header, so a row is a real CTM/peer delivery per the classifier, not per this test's spelling.
const { SESSION_HEADER_PATTERNS } = require('../public/js/core/message-origin');

const SESSION = 'sess-source-1';
const PROMPT = 'prompt-src-1';
const PROMPT_2 = 'prompt-src-2';
const CODEX_TURN = 'turn-src-1';
const SLACK_TOOL = 'mcp__slack__slack_send_message';
const CHECK_TOOL = 'mcp__memda__memda_writing_check';

// Invented text only (repo fixture rule).
const WORDS = Array.from({ length: 40 }, (_, i) => `word${i}`);
const FORTY_WORDS = WORDS.join(' ');
// A sentence of the draft a verified source quote contradicts. `blockedClaim` tests membership of the
// normalised outgoing text, so the claim is a contiguous slice of the draft.
const CLAIM = WORDS.slice(4, 9).join(' '); // 'word4 word5 word6 word7 word8'
// A claim longer than the 160-character excerpt the deny reason prints.
const LONG_CLAIM = WORDS.slice(0, 30).join(' '); // 199 characters
// The same send with the contradicted sentence REWRITTEN (the claim text is gone, the rest of
// the draft is untouched, so the check still covers it).
const CHANGED_TEXT = FORTY_WORDS.replace(CLAIM, 'alpha bravo charlie delta echo');
// A sentence that only ever exists in private content — the draft, a finding's claim
// and its quote, and the source the quote came from.
const SENTINEL = 'the zqx9137 packet holds no record of the fixture topic';
const SENTINEL_DRAFT = `${FORTY_WORDS} ${SENTINEL}`;

let tmp;
let db;
let store;

before(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-source-gate-'));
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
  ingress._resetCodexTurnBoundaryForTest();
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

/** Drive the Claude PostToolUse stream (receipt + counter writes). */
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

/** The Codex PreToolUse seam — the REAL route bin/codex-lead-work-hook.js posts to. */
function driveCodexPreToolUse(payload, overrides = {}) {
  ingress.configure(deps(overrides));
  const res = responseRecorder();
  ingress.handleCodexPreToolUse(
    requestStub(JSON.stringify(payload)),
    res,
    new URL('http://localhost/hook/codex/pre-tool-use'),
  );
  return { answer: answerOf(res), status: res.status };
}

/** A sink PreToolUse payload built by the REAL wrapper classifier (so the wire is not a fixture guess). */
function sinkPayload(text, { promptId = PROMPT, sessionId = SESSION } = {}) {
  const hook = { hook_event_name: 'PreToolUse', tool_name: SLACK_TOOL, tool_input: { channel: 'C0FIXTURE', text }, prompt_id: promptId };
  const ownerSink = claudeHook.ownerSinkField(hook, { withText: true });
  return { ctm_id: sessionId, prompt_id: promptId, tool_name: SLACK_TOOL, hook_event_name: 'PreToolUse', ...(ownerSink ? { owner_sink: ownerSink } : {}) };
}

/** A Codex-shaped PreToolUse body (the fields bin/codex-lead-work-hook.js:run posts). */
function codexSinkPayload(text, { turnId = CODEX_TURN, sessionId = SESSION } = {}) {
  const verdict = ownerSinks.isOwnerSink({ toolName: SLACK_TOOL, toolInput: { channel: 'C0FIXTURE', text } });
  const sink = { surface: verdict.surface, words: ownerSinks.wordCount(verdict.text) };
  if (typeof verdict.text === 'string' && verdict.text) sink.text = verdict.text;
  return {
    ctm_id: sessionId,
    session_id: 'codex-thread-fixture',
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
function blockingFinding(claim, { disputed = false, quote = null, source = null } = {}) {
  return {
    code: 'absence_contradicted',
    severity: 'blocking',
    claim,
    quote: quote == null ? FORTY_WORDS : quote,
    quote_verified: true,
    source: source == null ? 'fixture-packet' : source,
    disputed,
  };
}

/** A `memda_writing_check` PostToolUse: the draft and the result ride the raw payload, as the wrapper sends them. */
function checkPostToolUse(draft, evidence, { promptId = PROMPT, turnId = null, sessionId = SESSION } = {}) {
  // The check names the surface it ran for, so its receipt can cover the Slack send
  // this file publishes (`chat`). `surface` rides the raw forwarded tool_input, beside the draft.
  const raw = { tool_name: CHECK_TOOL, tool_input: { draft, surface: 'slack' }, tool_response: { evidence } };
  return {
    ctm_id: sessionId,
    hook_event_name: 'PostToolUse',
    tool_name: CHECK_TOOL,
    tool_input: {},
    ...(turnId === null ? { prompt_id: promptId } : { turn_id: turnId }),
    payload: JSON.stringify(raw),
  };
}

/** The same shape, with the raw forwarded payload given verbatim (a result the decoder cannot read). */
function rawCheckPostToolUse(rawPayload, { promptId = PROMPT, sessionId = SESSION } = {}) {
  return {
    ctm_id: sessionId,
    prompt_id: promptId,
    hook_event_name: 'PostToolUse',
    tool_name: CHECK_TOOL,
    tool_input: {},
    payload: rawPayload,
  };
}

function sinkPostToolUse(text, { promptId = PROMPT } = {}) {
  const hook = { hook_event_name: 'PostToolUse', tool_name: SLACK_TOOL, tool_input: { channel: 'C0FIXTURE', text }, prompt_id: promptId };
  const ownerSink = claudeHook.ownerSinkField(hook, { withText: false });
  return { ctm_id: SESSION, prompt_id: promptId, hook_event_name: 'PostToolUse', tool_name: SLACK_TOOL, tool_input: {}, ...(ownerSink ? { owner_sink: ownerSink } : {}) };
}

function rows() {
  const exists = db.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE type='table' AND name='turn_routes'").get().n;
  if (!exists) return [];
  return db.prepare('SELECT * FROM turn_routes').all();
}

/** Every row of every table in this database, as text. */
function everyRowDump() {
  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map((row) => row.name);
  return tables.map((name) => JSON.stringify(db.prepare(`SELECT * FROM "${name}"`).all())).join('\n');
}

function storedEvidence(row) {
  return JSON.parse(String(row.evidence_json));
}

describe('a send whose covering check skipped the source comparison is denied', () => {
  test('denied with SOURCE_SKIPPED_REASON', () => {
    driveStart();
    drivePostToolUse(checkPostToolUse(FORTY_WORDS, evidenceBlock({ status: 'skipped', findings: [] })));

    const { answer } = driveMenu(sinkPayload(FORTY_WORDS));
    assert.ok(answer, 'the skipped check denies the send');
    assert.equal(answer.deny, true);
    assert.equal(answer.reason, ownerSinks.SOURCE_SKIPPED_REASON);

    // The refusal is counted, and the check's status is what the ledger holds for the turn.
    const row = rows()[0];
    assert.equal(row.sink_denied, 1);
    assert.equal(row.check_calls, 1);
    assert.equal(storedEvidence(row).status, 'skipped');
  });
});

describe('a send containing a blocking claim is denied, and the reason names it', () => {
  test('the reason contains the first 160 characters of the claim', () => {
    driveStart();
    drivePostToolUse(checkPostToolUse(FORTY_WORDS, evidenceBlock({ findings: [blockingFinding(LONG_CLAIM)] })));

    const { answer } = driveMenu(sinkPayload(FORTY_WORDS));
    assert.ok(answer, 'a blocking claim denies the send');
    assert.equal(answer.deny, true);
    assert.equal(answer.reason, ownerSinks.sourceBlockedReason(LONG_CLAIM));
    assert.ok(answer.reason.startsWith('A source this session read contradicts a sentence in this text: "'));
    assert.ok(answer.reason.includes(LONG_CLAIM.slice(0, 160)), 'the reason names the first 160 characters');
    assert.equal(answer.reason.includes(LONG_CLAIM.slice(0, 161)), false, 'and stops there');

    const row = rows()[0];
    assert.equal(row.sink_denied, 1);
    assert.equal(storedEvidence(row).blocking, 1);
    assert.equal(storedEvidence(row).findings, 1);
  });

  test('a finding whose severity is not blocking is advisory and never denies', () => {
    driveStart();
    drivePostToolUse(checkPostToolUse(FORTY_WORDS, evidenceBlock({
      findings: [{ ...blockingFinding(CLAIM), severity: 'advisory' }],
    })));
    assert.equal(driveMenu(sinkPayload(FORTY_WORDS)).answer, null);
  });
});

describe('the same send after a re-check that disputes the claim is allowed', () => {
  test('a disputed blocking finding no longer blocks', () => {
    driveStart();
    drivePostToolUse(checkPostToolUse(FORTY_WORDS, evidenceBlock({ findings: [blockingFinding(CLAIM)] })));
    assert.equal(driveMenu(sinkPayload(FORTY_WORDS)).answer.deny, true, 'the undisputed claim denies first');

    drivePostToolUse(checkPostToolUse(FORTY_WORDS, evidenceBlock({ findings: [blockingFinding(CLAIM, { disputed: true })] })));
    assert.equal(driveMenu(sinkPayload(FORTY_WORDS)).answer, null, 'and the dispute clears it');

    const evidence = storedEvidence(rows()[0]);
    assert.equal(evidence.disputed, 1, "the newest check's disputed count");
    assert.equal(evidence.blocking, 0);
  });
});

describe('the same send with the sentence changed is allowed without a re-check', () => {
  test('allowed, and sent_after_blocking becomes 1', () => {
    // The fixture only works if the rewritten text is still covered by the check (Jaccard
    // test) while no longer containing the claim — assert both so a drifting fixture fails loudly.
    assert.ok(ownerSinks.shingleJaccard(FORTY_WORDS, CHANGED_TEXT) >= ownerSinks.MATCH_JACCARD,
      'the rewritten text is still covered by the same check');
    assert.equal(ownerSinks.blockedClaim(CHANGED_TEXT, [ownerSinks.normaliseClaim(CLAIM)]), null,
      'and the contradicted sentence is gone');

    driveStart();
    drivePostToolUse(checkPostToolUse(FORTY_WORDS, evidenceBlock({ findings: [blockingFinding(CLAIM)] })));
    assert.equal(driveMenu(sinkPayload(FORTY_WORDS)).answer.deny, true, 'the original sentence is denied');

    // No re-check: the rewritten send is the next thing the turn does.
    assert.equal(driveMenu(sinkPayload(CHANGED_TEXT)).answer, null);
    assert.equal(storedEvidence(rows()[0]).sent_after_blocking, 0, 'nothing published yet');

    // The publish then completes: the turn's own record says a send went out over a blocking finding.
    drivePostToolUse(sinkPostToolUse(CHANGED_TEXT));
    const row = rows()[0];
    assert.equal(row.sink_calls, 1);
    assert.equal(row.sink_denied, 1);
    assert.equal(storedEvidence(row).sent_after_blocking, 1);
    assert.equal(storedEvidence(row).blocking, 1, "the newest check's own counts are unchanged");
  });
});

describe('CTM_SOURCE_GATE=0 restores today\'s verdict', () => {
  test('the skipped check and the blocking claim are both allowed with the flag off', () => {
    const previous = process.env.CTM_SOURCE_GATE;
    process.env.CTM_SOURCE_GATE = '0';
    try {
      // A covering check that skipped the comparison no longer denies.
      driveStart();
      drivePostToolUse(checkPostToolUse(FORTY_WORDS, evidenceBlock({ status: 'skipped', findings: [] })));
      assert.equal(driveMenu(sinkPayload(FORTY_WORDS)).answer, null);

      // Nor does a blocking claim.
      driveStart(PROMPT_2);
      drivePostToolUse(checkPostToolUse(FORTY_WORDS, evidenceBlock({ findings: [blockingFinding(CLAIM)] }), { promptId: PROMPT_2 }));
      assert.equal(driveMenu(sinkPayload(FORTY_WORDS, { promptId: PROMPT_2 })).answer, null);

      // The on-by-default path still denies the same two payloads in the same process.
      delete process.env.CTM_SOURCE_GATE;
      driveStart();
      drivePostToolUse(checkPostToolUse(FORTY_WORDS, evidenceBlock({ status: 'skipped', findings: [] })));
      assert.equal(driveMenu(sinkPayload(FORTY_WORDS)).answer.reason, ownerSinks.SOURCE_SKIPPED_REASON);
    } finally {
      if (previous === undefined) delete process.env.CTM_SOURCE_GATE;
      else process.env.CTM_SOURCE_GATE = previous;
    }
  });
});

describe('an unparseable tool_response records status unknown and never denies', () => {
  test('a result that is a plain sentence, not JSON', () => {
    driveStart();
    drivePostToolUse(rawCheckPostToolUse(JSON.stringify({
      tool_name: CHECK_TOOL,
      tool_input: { draft: FORTY_WORDS, surface: 'slack' },
      tool_response: 'the check printed a human sentence and no structured result',
    })));
    assert.equal(storedEvidence(rows()[0]).status, 'unknown');
    assert.equal(storedEvidence(rows()[0]).blocking, 0);
    assert.equal(driveMenu(sinkPayload(FORTY_WORDS)).answer, null, 'nothing is denied on an unreadable result');
  });

  test('a result that is TRUNCATED JSON never yields a fabricated status', () => {
    driveStart();
    drivePostToolUse(rawCheckPostToolUse(JSON.stringify({
      tool_name: CHECK_TOOL,
      tool_input: { draft: FORTY_WORDS, surface: 'slack' },
      tool_response: '{"evidence": {"status": "skipped", "findings": []',
    })));
    assert.equal(storedEvidence(rows()[0]).status, 'unknown', 'the half-written object is not read as skipped');
    assert.equal(driveMenu(sinkPayload(FORTY_WORDS)).answer, null);
  });

  test('a result that is an MCP content-block array DOES resolve (the third wire shape)', () => {
    driveStart();
    const raw = {
      tool_name: CHECK_TOOL,
      tool_input: { draft: FORTY_WORDS, surface: 'slack' },
      tool_response: {
        content: [{ type: 'text', text: JSON.stringify({ evidence: evidenceBlock({ status: 'skipped' }) }) }],
      },
    };
    drivePostToolUse({
      ctm_id: SESSION,
      prompt_id: PROMPT,
      hook_event_name: 'PostToolUse',
      tool_name: CHECK_TOOL,
      tool_input: {},
      payload: JSON.stringify(raw),
    });
    assert.equal(storedEvidence(rows()[0]).status, 'skipped');
    assert.equal(driveMenu(sinkPayload(FORTY_WORDS)).answer.reason, ownerSinks.SOURCE_SKIPPED_REASON);
  });
});

describe('no private text reaches the ledger', () => {
  test('the sentinel is in no table, and evidence_json holds exactly the six expected keys', () => {
    driveStart();
    const finding = blockingFinding(SENTINEL, { quote: SENTINEL, source: SENTINEL });
    // `coverage.gaps` is an array of OBJECTS `{ code, detail, next }` (buildCoverage,
    // packages/agent/lib/linked-coverage.js:124), not bare strings. Only the CODE may be stored — the
    // `detail` here is the sentinel sentence itself, so a decoder that kept it would leak it below.
    drivePostToolUse(checkPostToolUse(SENTINEL_DRAFT, evidenceBlock({
      findings: [finding],
      gaps: [
        { code: 'machine_not_searched', detail: SENTINEL, next: null },
        { code: 'truncated_bytes', detail: 'x', next: null },
      ],
    })));
    // A send, denied because the draft still carries the contradicted sentence.
    assert.equal(driveMenu(sinkPayload(SENTINEL_DRAFT)).answer.deny, true);

    const dump = everyRowDump();
    assert.ok(dump.includes(SESSION), 'the fixture really wrote rows');
    assert.equal(dump.includes('zqx9137'), false, 'the sentinel sentence reaches no table');

    const row = rows()[0];
    const evidence = storedEvidence(row);
    assert.deepEqual(Object.keys(evidence).sort(), ['blocking', 'disputed', 'findings', 'gaps', 'sent_after_blocking', 'status']);
    assert.ok(EVIDENCE_STATUSES.includes(evidence.status));
    for (const key of ['findings', 'blocking', 'disputed', 'sent_after_blocking']) {
      assert.equal(Number.isInteger(evidence[key]) && evidence[key] >= 0, true, `${key} is a non-negative integer`);
    }
    for (const code of evidence.gaps) assert.ok(EVIDENCE_GAP_CODES.includes(code), `${code} is a gap code`);
    // The CODES are read off the gap objects, in order; the `detail` is never stored.
    assert.deepEqual(evidence.gaps, ['machine_not_searched', 'truncated_bytes']);
    assert.equal(JSON.stringify(evidence).includes('zqx9137'), false, 'no gap detail reaches evidence_json');
  });
});

describe('checkEvidenceCounts reads gap codes from objects and strings alike', () => {
  const { checkEvidenceCounts } = require('../lib/owner-sink-evidence');

  test('object gaps yield their code, string gaps pass through, malformed entries are dropped, codes de-duplicate', () => {
    const counts = checkEvidenceCounts({
      status: 'ran',
      findings: [],
      coverage: {
        gaps: [
          'truncated_bytes',
          { code: 'machine_not_searched', detail: 'a private sentence that must not be stored', next: { tool: 'Read' } },
          { code: 'truncated_bytes', detail: 'a duplicate code' },
          { code: 'source_unavailable', detail: 'x' },
          null,
          {},
          42,
          { code: 7 },
          { detail: 'no code at all' },
          '',
        ],
      },
    });
    assert.deepEqual(counts.gaps, ['truncated_bytes', 'machine_not_searched', 'source_unavailable']);
    for (const code of counts.gaps) assert.equal(typeof code, 'string', 'only codes, never detail objects');

    // The counts themselves are unchanged: numbers, the closed-vocabulary status, and the codes.
    const blocking = checkEvidenceCounts({
      status: 'skipped',
      findings: [
        { severity: 'blocking', claim: 'a', disputed: false },
        { severity: 'blocking', claim: 'b', disputed: true },
        { severity: 'advisory', claim: 'c' },
        null,
      ],
      coverage: { gaps: [] },
    });
    assert.deepEqual(blocking, { status: 'skipped', findings: 4, blocking: 1, disputed: 1, gaps: [] });

    // A missing or non-record evidence object is the closed 'unknown' shape.
    assert.deepEqual(checkEvidenceCounts(null), { status: 'unknown', findings: 0, blocking: 0, disputed: 0, gaps: [] });
    assert.deepEqual(checkEvidenceCounts(undefined).gaps, []);
  });
});

describe('the Codex hook path gets the same two denies', () => {
  /**
   * The Codex turn state the decision reads. The receipt map is keyed by (ctm_id, turn) alone and is
   * provider-neutral: the Codex PostToolUse feed (observeCodexLeadWork) is where this process learns a
   * Codex turn exists, and the check's own receipt lands on the SAME key (the Codex PostToolUse body
   * carries no tool result — bin/codex-workspace-hook.js forwards file paths only — so the receipt is
   * recorded through the check's PostToolUse, which is the one seam that records one).
   */
  function seedCodexTurn(evidence) {
    ingress.configure(deps());
    ingress.observeCodexLeadWork('PostToolUse', {
      ctm_id: SESSION, hook_event_name: 'PostToolUse', turn_id: CODEX_TURN, tool_name: 'Read',
    });
    ingress.observeLeadWork('PostToolUse', {
      ctm_id: SESSION,
      hook_event_name: 'PostToolUse',
      turn_id: CODEX_TURN,
      tool_name: CHECK_TOOL,
      payload: JSON.stringify({ tool_name: CHECK_TOOL, tool_input: { draft: FORTY_WORDS, surface: 'slack' }, tool_response: { evidence } }),
    });
  }

  test('a skipped covering check denies, and so does a blocking claim', () => {
    seedCodexTurn(evidenceBlock({ status: 'skipped', findings: [] }));
    const skipped = driveCodexPreToolUse(codexSinkPayload(FORTY_WORDS));
    assert.equal(skipped.status, 200);
    assert.equal(skipped.answer.decision, 'deny');
    assert.equal(skipped.answer.reason, ownerSinks.SOURCE_SKIPPED_REASON);

    // A fresh turn whose covering check found a blocking claim: the same decision, the other reason.
    ingress._resetOwnerSinkGateForTest();
    seedCodexTurn(evidenceBlock({ findings: [blockingFinding(CLAIM)] }));
    const blocked = driveCodexPreToolUse(codexSinkPayload(FORTY_WORDS));
    assert.equal(blocked.answer.decision, 'deny');
    assert.equal(blocked.answer.reason, ownerSinks.sourceBlockedReason(CLAIM));

    // And the Codex refusal is counted too.
    assert.ok(rows().some((row) => Number(row.sink_denied) > 0));
  });
});

// ================================================================================================
// The corpus route can
// return the family ROOT session's owner prompts as a SEPARATE premise pool (`owner_passages`), behind
// the request flag `owner_turns`. Invented text only. Nothing here starts a server or touches 3456/3457.
// ================================================================================================

describe('owner_turns: the corpus returns owner prompts as a separate pool', () => {
  const OWNER_TS_1 = '2026-11-17T09:00:00.000Z';
  const OWNER_TS_2 = '2026-11-17T09:01:00.000Z';
  // Four distinct invented terms; the draft states all four. `retrieve` needs >= 2 shared terms.
  const DRAFT = 'alpha bravo charlie delta';

  function claudeLines(entries) { return `${entries.map((entry) => JSON.stringify(entry)).join('\n')}\n`; }
  function userEntry(text, ts) {
    return { type: 'user', timestamp: ts, message: { role: 'user', content: [{ type: 'text', text }] } };
  }
  /** A harness-injected meta row: a `user` entry Claude Code marks `isMeta: true` (never the owner's words). */
  function metaEntry(text, ts) {
    return { type: 'user', isMeta: true, timestamp: ts, message: { role: 'user', content: [{ type: 'text', text }] } };
  }
  // A CTM / peer delivery stored as a plain user row. The text is NOT hard-coded: it is chosen by asking
  // the imported SESSION_HEADER_PATTERNS which candidate is a real header. It carries alpha
  // + bravo, so the term gate alone would keep it — only the origin predicate rejects it.
  const HEADER_TEXT = [
    '[program alpha] 2 updates bravo',
    '[CTM] alpha bravo notice',
    '<agent-message from="x">alpha bravo</agent-message>',
    '<session-ask id="x">alpha bravo</session-ask>',
  ].find((candidate) => SESSION_HEADER_PATTERNS.some((pattern) => pattern.test(candidate)));
  function toolCallEntry(id) {
    return { type: 'assistant', timestamp: OWNER_TS_1, message: { role: 'assistant', content: [{ type: 'tool_use', id, name: 'Read', input: { file_path: '/tmp/packet.md' } }] } };
  }
  function toolResultEntry(callId, text, ts) {
    return { type: 'user', timestamp: ts, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: callId, content: text }] } };
  }
  function transcriptEntry(filePath, content, { ctmSessionId, mtimeMs = 1000 } = {}) {
    return { path: filePath, provider: 'claude', kind: 'transcript', ctmSessionId, mtimeMs, size: Buffer.byteLength(content) };
  }
  function memOpen(contentByPath) {
    return function open(file) {
      return (async function* lines() {
        const content = contentByPath.get(file.path);
        if (content === undefined) { const error = new Error(`ENOENT: ${file.path}`); error.code = 'ENOENT'; throw error; }
        for (const line of content.split('\n')) yield line;
      })();
    };
  }
  /** A POST body carrying the route's runtime bearer (the same shape requestStub uses). */
  function authedRequest(body) {
    return {
      headers: { authorization: 'Bearer fixture-runtime-token' },
      on(event, cb) { if (event === 'data') cb(body); if (event === 'end') cb(); },
    };
  }

  // A fixture transcript: root session holds (i) two prompts sharing >= 2 terms, (ii) one that shares
  // none, (iii) a user entry carrying a tool_result (pasted tool output), and a tool_result the
  // contradiction pass can see; the worker session holds (iv) a matching prompt of its own.
  const ROOT = '/tmp/fixture/owner-turns-root.jsonl';
  const WORKER = '/tmp/fixture/owner-turns-worker.jsonl';
  const rootContent = claudeLines([
    userEntry('alpha bravo report please', OWNER_TS_1),           // (i-a) shares alpha + bravo
    userEntry('charlie delta summary', OWNER_TS_2),               // (i-b) shares charlie + delta
    userEntry('nothing relevant here at all', OWNER_TS_2),        // (ii)  shares none
    userEntry(HEADER_TEXT, OWNER_TS_2),                           // (v)   a CTM/peer delivery row — not the owner's words
    metaEntry('alpha bravo harness meta row', OWNER_TS_2),        // (vi)  a harness-injected isMeta row — not the owner's words
    toolCallEntry('c1'),
    toolResultEntry('c1', 'alpha bravo source passage of adequate length here', OWNER_TS_2), // tool_result, never an owner passage
  ]);
  const workerContent = claudeLines([
    userEntry('alpha bravo worker prompt', OWNER_TS_1),           // (iv) matches, but the worker is not the root
    toolCallEntry('c2'),
    toolResultEntry('c2', 'alpha bravo worker source passage of length here', OWNER_TS_2),
  ]);
  const FILES = [
    transcriptEntry(ROOT, rootContent, { ctmSessionId: 'sess-root', mtimeMs: 2000 }),
    transcriptEntry(WORKER, workerContent, { ctmSessionId: 'sess-worker', mtimeMs: 1000 }),
  ];
  // A deterministic clock: `stats.scan_ms`/`provenance_ms` would otherwise differ between two runs and
  // make the byte-identity assertion compare only timing noise.
  const fixedNow = () => 1000;
  function realOpen() { return memOpen(new Map([[ROOT, rootContent], [WORKER, workerContent]])); }

  test('without owner_turns the scan output has no owner_passages key and is byte-identical', async () => {
    const withoutFlag = await scanCorpus({ files: FILES, draft: DRAFT, open: realOpen(), now: fixedNow });
    const flagFalse = await scanCorpus({ files: FILES, draft: DRAFT, open: realOpen(), now: fixedNow, ownerTurns: false });
    assert.equal(Object.prototype.hasOwnProperty.call(withoutFlag, 'ownerPassages'), false, 'no owner pool without the flag');
    assert.deepEqual(withoutFlag, flagFalse, 'absent and false are the same result');
  });

  test('owner_turns returns exactly the root plain prompts that match (i), never (ii)/(iii)/(iv)', async () => {
    const result = await scanCorpus({
      files: FILES, draft: DRAFT, open: realOpen(), now: fixedNow, ownerTurns: true, rootCtmSessionId: 'sess-root',
    });
    assert.equal(result.ownerPassages.length, 2, 'the two matching root prompts only');
    for (const item of result.ownerPassages) {
      assert.deepEqual(Object.keys(item).sort(), ['id', 'text', 'ts'], 'each item is { id, text, ts }');
      assert.ok(item.text.length <= 4000, 'text is within MAX_FEEDBACK_CHARS');
    }
    assert.deepEqual(result.ownerPassages.map((p) => p.text), ['alpha bravo report please', 'charlie delta summary']);
    assert.deepEqual(result.ownerPassages.map((p) => p.ts), [OWNER_TS_1, OWNER_TS_2]);
    assert.deepEqual(result.ownerPassages.map((p) => p.id), ['O1', 'O2']);
    // (ii) shares no term, (iii) is a tool result, (iv) is the worker's own prompt.
    const texts = result.ownerPassages.map((p) => p.text).join('\n');
    assert.equal(texts.includes('nothing relevant'), false);
    assert.equal(texts.includes('source passage'), false);
    assert.equal(texts.includes('worker prompt'), false);
    // (v) a CTM/peer delivery row and (vi) a harness-injected meta row are never the owner's words.
    assert.equal(texts.includes('harness meta row'), false, 'an isMeta row is never the owner\'s words');
    assert.equal(texts.includes(HEADER_TEXT), false, 'a CTM/peer delivery row is never the owner\'s words');
    // The header row really is a session header per the imported list (guards the fixture, not a literal).
    assert.ok(HEADER_TEXT && SESSION_HEADER_PATTERNS.some((pattern) => pattern.test(HEADER_TEXT)), 'the fixture header matches SESSION_HEADER_PATTERNS');
  });

  test('a root prompt longer than 4000 characters is truncated to 4000', async () => {
    const longText = `alpha bravo ${'z'.repeat(5000)}`;
    const file = '/tmp/fixture/owner-turns-long.jsonl';
    const content = claudeLines([userEntry(longText, OWNER_TS_1)]);
    const result = await scanCorpus({
      files: [transcriptEntry(file, content, { ctmSessionId: 'sess-root' })],
      draft: DRAFT, open: memOpen(new Map([[file, content]])), now: fixedNow,
      ownerTurns: true, rootCtmSessionId: 'sess-root',
    });
    assert.equal(result.ownerPassages.length, 1, 'the long prompt is still retrieved by its first terms');
    assert.equal(result.ownerPassages[0].text.length, 4000);
    assert.ok(result.ownerPassages[0].text.startsWith('alpha bravo '));
  });

  test('passages and authored_excluded are identical with and without the flag', async () => {
    const withoutFlag = await scanCorpus({ files: FILES, draft: DRAFT, open: realOpen(), now: fixedNow });
    const withFlag = await scanCorpus({ files: FILES, draft: DRAFT, open: realOpen(), now: fixedNow, ownerTurns: true, rootCtmSessionId: 'sess-root' });
    assert.deepEqual(withFlag.passages, withoutFlag.passages, 'the contradiction pool is untouched');
    assert.equal(withFlag.stats.authored_excluded, withoutFlag.stats.authored_excluded);
    assert.ok(withFlag.passages.some((p) => p.text.includes('source passage')), 'the tool results are still passages');
    assert.equal(JSON.stringify(withFlag.passages).includes('report please'), false, 'an owner prompt never leaks into passages');
  });

  test('extraction: an owner_turn block is emitted only with the flag, and never beside a tool_result', () => {
    assert.deepEqual(extractBlocks(userEntry('plain owner prompt', OWNER_TS_1), 'claude'), [], 'no flag, no owner block');
    assert.deepEqual(extractBlocks(userEntry('plain owner prompt', OWNER_TS_1), 'claude', { ownerTurns: true }),
      [{ kind: 'owner_turn', text: 'plain owner prompt', at: OWNER_TS_1 }]);
    const resultBlocks = extractBlocks(toolResultEntry('c', 'x', OWNER_TS_1), 'claude', { ownerTurns: true });
    assert.deepEqual(resultBlocks.map((b) => b.kind), ['tool_result'], 'a user entry carrying a tool_result yields no owner_turn');
  });

  test('extraction: the origin predicate and isMeta gate the owner_turn block, for both providers', () => {
    assert.ok(HEADER_TEXT, 'a candidate header matched the imported SESSION_HEADER_PATTERNS');
    // A CTM/peer delivery stored as a plain user row is not the owner's words; the failure path of
    // the isOwnerPrompt call I added.
    assert.deepEqual(extractBlocks(userEntry(HEADER_TEXT, OWNER_TS_1), 'claude', { ownerTurns: true }), [],
      'a CTM/peer delivery header yields no owner_turn');
    // A harness-injected meta row is skipped explicitly, before the classifier runs.
    assert.deepEqual(extractBlocks(metaEntry('plain owner prompt', OWNER_TS_1), 'claude', { ownerTurns: true }), [],
      'an isMeta row yields no owner_turn');
    // A genuinely plain prompt still yields one — the gate is the classifier, not "always []".
    assert.deepEqual(extractBlocks(userEntry('plain owner prompt', OWNER_TS_1), 'claude', { ownerTurns: true }),
      [{ kind: 'owner_turn', text: 'plain owner prompt', at: OWNER_TS_1 }], 'a plain prompt still yields an owner_turn');
    // Codex asks the same predicate on its own plain user message.
    const codexUser = { type: 'response_item', timestamp: OWNER_TS_1, payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'plain codex prompt' }] } };
    assert.deepEqual(extractBlocks(codexUser, 'codex', { ownerTurns: true }).map((b) => b.kind), ['owner_turn'],
      'a codex plain user message yields an owner_turn');
    const codexHeader = { type: 'response_item', timestamp: OWNER_TS_1, payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: HEADER_TEXT }] } };
    assert.deepEqual(extractBlocks(codexHeader, 'codex', { ownerTurns: true }), [], 'a codex delivery header yields no owner_turn');
  });

  test('a non-boolean owner_turns is refused with 400 and the route error style', async () => {
    const previous = process.env.CTM_TOKEN;
    process.env.CTM_TOKEN = 'fixture-runtime-token';
    try {
      for (const bad of ['yes', 1, null, {}]) {
        const res = responseRecorder();
        await handleSourceCorpus(authedRequest(JSON.stringify({ ctm_session_id: 'sess-x', draft: 'a draft', owner_turns: bad })), res, {});
        assert.equal(res.status, 400, `owner_turns ${JSON.stringify(bad)} is refused`);
        assert.deepEqual(JSON.parse(res.body), { ok: false, code: 'owner_turns_invalid' });
      }
    } finally {
      if (previous === undefined) delete process.env.CTM_TOKEN; else process.env.CTM_TOKEN = previous;
    }
  });

  test('the flag reaches the scan layer as a boolean, and the response carries owner_passages only then', async () => {
    const previous = process.env.CTM_TOKEN;
    process.env.CTM_TOKEN = 'fixture-runtime-token';
    try {
      db.exec('CREATE TABLE IF NOT EXISTS ctm_sessions (id TEXT PRIMARY KEY, provider TEXT)');
      db.prepare('INSERT OR IGNORE INTO ctm_sessions (id, provider) VALUES (?, ?)').run('sess-owner-turns', 'claude');
      const seen = [];
      const scanFamily = async (_family, options) => {
        seen.push(options);
        return { passages: [], quantities: { draft: [], not_in_sources: [] }, stats: {}, gaps: [], ownerPassages: [{ id: 'O1', text: 'alpha bravo report', ts: OWNER_TS_1 }] };
      };
      const routeDeps = { db, resolveFamily: async () => ({ members: [], files: [], remote: [] }), scanFamily };

      const off = responseRecorder();
      await handleSourceCorpus(authedRequest(JSON.stringify({ ctm_session_id: 'sess-owner-turns', draft: 'draft', owner_turns: false })), off, routeDeps);
      assert.equal(off.status, 200);
      assert.equal('owner_passages' in JSON.parse(off.body), false, 'no owner_passages when the flag is false');
      assert.equal(seen[0].ownerTurns, false);
      assert.equal(seen[0].rootCtmSessionId, '', 'no root is looked up when the flag is false');

      const on = responseRecorder();
      await handleSourceCorpus(authedRequest(JSON.stringify({ ctm_session_id: 'sess-owner-turns', draft: 'draft', owner_turns: true })), on, routeDeps);
      assert.equal(on.status, 200);
      assert.deepEqual(JSON.parse(on.body).owner_passages, [{ id: 'O1', text: 'alpha bravo report', ts: OWNER_TS_1 }]);
      assert.equal(seen[1].ownerTurns, true);
      assert.equal(seen[1].rootCtmSessionId, 'sess-owner-turns', 'a resolver with no root falls back to the requested session');

      // The family already walked the parent chain: its `root` — not the requested worker session — is
      // the session whose owner prompts the scan must read.
      const delegated = { db, resolveFamily: async () => ({ members: [], files: [], remote: [], root: 'sess-lead' }), scanFamily };
      const viaWorker = responseRecorder();
      await handleSourceCorpus(authedRequest(JSON.stringify({ ctm_session_id: 'sess-owner-turns', draft: 'draft', owner_turns: true })), viaWorker, delegated);
      assert.equal(viaWorker.status, 200);
      assert.equal(seen[2].rootCtmSessionId, 'sess-lead', 'the family root is threaded through, not the worker session');
    } finally {
      if (previous === undefined) delete process.env.CTM_TOKEN; else process.env.CTM_TOKEN = previous;
    }
  });

  test('resolveFamily.root is the parent-chain end for a worker session and the session itself with no parent', async () => {
    db.exec('CREATE TABLE IF NOT EXISTS worker_sessions (ctm_session_id TEXT PRIMARY KEY, parent_ctm_session_id TEXT)');
    db.prepare('INSERT OR REPLACE INTO worker_sessions (ctm_session_id, parent_ctm_session_id) VALUES (?, ?)').run('sess-w', 'sess-lead');
    db.prepare('INSERT OR REPLACE INTO worker_sessions (ctm_session_id, parent_ctm_session_id) VALUES (?, ?)').run('sess-lead', '');
    // The family walk needs no transcript: a pinned machine id and an empty file resolver keep the
    // assertion on the chain, not on the filesystem.
    const familyDeps = {
      resolveSessionFiles: async () => ({ files: [] }),
      listClaudeSubagentFiles: async () => [],
      readdir: async () => [],
      thisMachineId: 'machine-owner-turns',
    };
    const workerFamily = await resolveFamily(db, 'sess-w', familyDeps);
    assert.equal(workerFamily.root, 'sess-lead', 'a worker session roots at the end of its parent chain');
    const leadFamily = await resolveFamily(db, 'sess-lead', familyDeps);
    assert.equal(leadFamily.root, 'sess-lead', 'a session with no parent is its own root');
    const orphanFamily = await resolveFamily(db, 'sess-unknown', familyDeps);
    assert.equal(orphanFamily.root, 'sess-unknown', 'a session absent from worker_sessions is its own root');
    const blankFamily = await resolveFamily(db, '  ', familyDeps);
    assert.equal(blankFamily.root, '', 'a blank id roots at the empty string (the route 404s before this)');
    // A malformed parent cycle must terminate (the walk keeps a seen-set). The last id reached before
    // the repeat is the root, which is family.js's pre-existing chain semantics, not a new choice.
    db.prepare('INSERT OR REPLACE INTO worker_sessions (ctm_session_id, parent_ctm_session_id) VALUES (?, ?)').run('cyc-a', 'cyc-b');
    db.prepare('INSERT OR REPLACE INTO worker_sessions (ctm_session_id, parent_ctm_session_id) VALUES (?, ?)').run('cyc-b', 'cyc-a');
    const cycleFamily = await resolveFamily(db, 'cyc-a', familyDeps);
    assert.equal(cycleFamily.root, 'cyc-b', 'a parent cycle terminates instead of looping');
  });
});

// ================================================================================================
// `owner_verify_text`: the
// corpus says whether a caller's text is a VERBATIM (whitespace-normalised) span of a family ROOT
// owner prompt, compared against the FULL untruncated prompt. Invented text only. Nothing here starts
// a server or touches 3456/3457.
// ================================================================================================

describe('owner_verify_text: a verbatim span of a root owner prompt is found', () => {
  const OWNER_TS_1 = '2026-11-17T09:00:00.000Z';
  const OWNER_TS_2 = '2026-11-17T09:01:00.000Z';
  const DRAFT = 'alpha bravo charlie delta';

  const ROOT = '/tmp/fixture/owner-verify-root.jsonl';
  const WORKER = '/tmp/fixture/owner-verify-worker.jsonl';
  const LONG = '/tmp/fixture/owner-verify-long.jsonl';

  function claudeLines(entries) { return `${entries.map((entry) => JSON.stringify(entry)).join('\n')}\n`; }
  function userEntry(text, ts) {
    return { type: 'user', timestamp: ts, message: { role: 'user', content: [{ type: 'text', text }] } };
  }
  /** A harness-injected meta row: a `user` entry Claude Code marks `isMeta: true` (never the owner's words). */
  function metaEntry(text, ts) {
    return { type: 'user', isMeta: true, timestamp: ts, message: { role: 'user', content: [{ type: 'text', text }] } };
  }
  function toolCallEntry(id) {
    return { type: 'assistant', timestamp: OWNER_TS_1, message: { role: 'assistant', content: [{ type: 'tool_use', id, name: 'Read', input: { file_path: '/tmp/packet.md' } }] } };
  }
  function toolResultEntry(callId, text, ts) {
    return { type: 'user', timestamp: ts, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: callId, content: text }] } };
  }
  function transcriptEntry(filePath, content, { ctmSessionId, mtimeMs = 1000 } = {}) {
    return { path: filePath, provider: 'claude', kind: 'transcript', ctmSessionId, mtimeMs, size: Buffer.byteLength(content) };
  }
  function memOpen(contentByPath) {
    return function open(file) {
      return (async function* lines() {
        const content = contentByPath.get(file.path);
        if (content === undefined) { const error = new Error(`ENOENT: ${file.path}`); error.code = 'ENOENT'; throw error; }
        for (const line of content.split('\n')) yield line;
      })();
    };
  }
  /** A POST body carrying the route's runtime bearer (the same shape requestStub uses). */
  function authedRequest(body) {
    return {
      headers: { authorization: 'Bearer fixture-runtime-token' },
      on(event, cb) { if (event === 'data') cb(body); if (event === 'end') cb(); },
    };
  }
  const fixedNow = () => 1000;

  // The root owner prompt is FOUR sentences, so the 2-sentence span below is a MIDDLE span — neither
  // the start nor the end — and cannot be produced by a start/end anchor.
  const ROOT_PROMPT = [
    'Alpha bravo opening sentence of the prompt.',
    'The middle sentence carries the evidence we need.',
    'A second middle sentence also carries evidence.',
    'Closing sentence that ends the prompt.',
  ].join(' ');
  const ROOT_SPAN = 'The middle sentence carries the evidence we need. A second middle sentence also carries evidence.';
  // The very same span, with its internal whitespace altered: double spaces, a newline and a tab.
  const ROOT_SPAN_ALTERED = ROOT_SPAN.replace(' carries the evidence', '  carries\nthe\tevidence');
  // One word changed → no longer a verbatim span.
  const ROOT_SPAN_REWORDED = ROOT_SPAN.replace('A second', 'A third');
  // A span from the WORKER session's own prompt (the same vocabulary, but the worker is not the root).
  const WORKER_PROMPT = 'Alpha bravo worker-only sentence carrying other evidence.';
  // A span from a tool_result user entry (pasted tool output is never an owner prompt).
  const TOOL_RESULT_TEXT = 'Alpha bravo tool result passage of adequate length here.';
  // A span from the harness-injected isMeta row (never the owner's words).
  const META_TEXT = 'Alpha bravo harness meta sentence.';
  // A span that shares NO retrieval term with the draft: the term gate must not decide this answer.
  const NO_SHARED_TERMS_SPAN = 'Closing sentence that ends the prompt.';

  const rootContent = claudeLines([
    userEntry(ROOT_PROMPT, OWNER_TS_1),
    metaEntry(META_TEXT, OWNER_TS_2),
    toolCallEntry('c1'),
    toolResultEntry('c1', TOOL_RESULT_TEXT, OWNER_TS_2),
  ]);
  const workerContent = claudeLines([
    userEntry(WORKER_PROMPT, OWNER_TS_1),
    toolCallEntry('c2'),
    toolResultEntry('c2', 'Alpha bravo worker source passage of length here.', OWNER_TS_2),
  ]);
  const FILES = [
    transcriptEntry(ROOT, rootContent, { ctmSessionId: 'sess-root', mtimeMs: 2000 }),
    transcriptEntry(WORKER, workerContent, { ctmSessionId: 'sess-worker', mtimeMs: 1000 }),
  ];
  function realOpen() { return memOpen(new Map([[ROOT, rootContent], [WORKER, workerContent]])); }

  function scan(ownerVerifyText) {
    return scanCorpus({
      files: FILES, draft: DRAFT, open: realOpen(), now: fixedNow,
      ownerTurns: true, rootCtmSessionId: 'sess-root', ownerVerifyText,
    });
  }

  test('a middle 2-sentence span with its internal whitespace altered is found', async () => {
    assert.notEqual(ROOT_SPAN_ALTERED, ROOT_SPAN, 'the fixture really alters the whitespace');
    assert.ok(ROOT_PROMPT.includes(ROOT_SPAN), 'the span really sits inside the root prompt');
    assert.equal((await scan(ROOT_SPAN_ALTERED)).ownerTextFound, true);
  });

  test('the same span reworded by one word is not found', async () => {
    assert.equal((await scan(ROOT_SPAN_REWORDED)).ownerTextFound, false);
  });

  test('a span taken from the worker session prompt is not found', async () => {
    assert.ok(WORKER_PROMPT.length > 0);
    assert.equal((await scan(WORKER_PROMPT)).ownerTextFound, false);
  });

  test('a span taken from the tool_result user entry is not found', async () => {
    assert.equal((await scan(TOOL_RESULT_TEXT)).ownerTextFound, false);
  });

  test('a matching span after char 4000 of a long root prompt is found (untruncated compare)', async () => {
    const tail = 'unique tail marker sentence for the truncation proof';
    const longPrompt = `alpha bravo ${'z'.repeat(4000)} ${tail}`;
    assert.ok(longPrompt.indexOf(tail) > 4000, 'the fixture really puts the span past char 4000');
    const content = claudeLines([userEntry(longPrompt, OWNER_TS_1)]);
    const result = await scanCorpus({
      files: [transcriptEntry(LONG, content, { ctmSessionId: 'sess-root' })],
      draft: DRAFT, open: memOpen(new Map([[LONG, content]])), now: fixedNow,
      ownerTurns: true, rootCtmSessionId: 'sess-root', ownerVerifyText: tail,
    });
    assert.equal(result.ownerTextFound, true, 'the FULL prompt is compared, not the retrieved copy');
    // The retrieval pool DID truncate the same prompt at 4000, so the tail cannot be there.
    assert.ok(result.ownerPassages.length >= 1, 'the long prompt is still retrieved by its first terms');
    assert.equal(result.ownerPassages[0].text.includes(tail), false, 'the retrieved copy is truncated before the span');
  });

  test('owner_verify_text without owner_turns is refused with the route error style', async () => {
    const previous = process.env.CTM_TOKEN;
    process.env.CTM_TOKEN = 'fixture-runtime-token';
    try {
      for (const body of [
        { ctm_session_id: 'sess-x', draft: 'a draft', owner_verify_text: 'hi' },
        { ctm_session_id: 'sess-x', draft: 'a draft', owner_turns: false, owner_verify_text: 'hi' },
      ]) {
        const res = responseRecorder();
        await handleSourceCorpus(authedRequest(JSON.stringify(body)), res, {});
        assert.equal(res.status, 400, `${JSON.stringify(body)} is refused`);
        assert.deepEqual(JSON.parse(res.body), { ok: false, code: 'owner_verify_text_requires_owner_turns' });
      }
    } finally {
      if (previous === undefined) delete process.env.CTM_TOKEN; else process.env.CTM_TOKEN = previous;
    }
  });

  test('a non-string or over-long owner_verify_text is refused', async () => {
    const previous = process.env.CTM_TOKEN;
    process.env.CTM_TOKEN = 'fixture-runtime-token';
    try {
      const bad = [123, null, {}, true, ['a'], 'x'.repeat(4001)];
      for (const value of bad) {
        const res = responseRecorder();
        await handleSourceCorpus(authedRequest(JSON.stringify({ ctm_session_id: 'sess-x', draft: 'a draft', owner_turns: true, owner_verify_text: value })), res, {});
        assert.equal(res.status, 400, `${JSON.stringify(value)} is refused`);
        assert.deepEqual(JSON.parse(res.body), { ok: false, code: 'owner_verify_text_invalid' });
      }
      // Exactly the bound is valid: it reaches the session lookup (404 here) rather than a 400.
      const atBound = responseRecorder();
      await handleSourceCorpus(authedRequest(JSON.stringify({ ctm_session_id: 'sess-x', draft: 'a draft', owner_turns: true, owner_verify_text: 'x'.repeat(4000) })), atBound, { db });
      assert.equal(atBound.status, 404, 'a 4000-char value passes validation');
    } finally {
      if (previous === undefined) delete process.env.CTM_TOKEN; else process.env.CTM_TOKEN = previous;
    }
  });

  test('without owner_verify_text the response has no owner_text_found key, and the pools are unchanged', async () => {
    const withoutField = await scanCorpus({ files: FILES, draft: DRAFT, open: realOpen(), now: fixedNow, ownerTurns: true, rootCtmSessionId: 'sess-root' });
    const withField = await scan(ROOT_SPAN);
    assert.equal(Object.prototype.hasOwnProperty.call(withoutField, 'ownerTextFound'), false, 'no owner_text_found key when absent');
    assert.deepEqual(withField.passages, withoutField.passages, 'the contradiction pool is untouched');
    assert.deepEqual(withField.ownerPassages, withoutField.ownerPassages, 'the retrieval pool is untouched');
    assert.equal(withField.stats.authored_excluded, withoutField.stats.authored_excluded);
    // Dropping the one added key makes the two results deep-equal — the field changes nothing else.
    const { ownerTextFound, ...rest } = withField;
    assert.equal(typeof ownerTextFound, 'boolean');
    assert.deepEqual(rest, withoutField);
  });

  test('the route adds owner_text_found only when owner_verify_text is present', async () => {
    const previous = process.env.CTM_TOKEN;
    process.env.CTM_TOKEN = 'fixture-runtime-token';
    try {
      db.exec('CREATE TABLE IF NOT EXISTS ctm_sessions (id TEXT PRIMARY KEY, provider TEXT)');
      db.prepare('INSERT OR IGNORE INTO ctm_sessions (id, provider) VALUES (?, ?)').run('sess-owner-verify', 'claude');
      const seen = [];
      const scanFamily = async (_family, options) => {
        seen.push(options);
        return { passages: [], quantities: { draft: [], not_in_sources: [] }, stats: {}, gaps: [], ownerPassages: [], ownerTextFound: true };
      };
      const routeDeps = { db, resolveFamily: async () => ({ members: [], files: [], remote: [], root: 'sess-owner-verify' }), scanFamily };

      const off = responseRecorder();
      await handleSourceCorpus(authedRequest(JSON.stringify({ ctm_session_id: 'sess-owner-verify', draft: 'draft', owner_turns: true })), off, routeDeps);
      assert.equal(off.status, 200);
      assert.equal('owner_text_found' in JSON.parse(off.body), false, 'no owner_text_found when the field is absent');
      assert.equal(seen[0].ownerVerifyText, undefined, 'no verify text crosses the scan boundary when absent');

      const on = responseRecorder();
      await handleSourceCorpus(authedRequest(JSON.stringify({ ctm_session_id: 'sess-owner-verify', draft: 'draft', owner_turns: true, owner_verify_text: 'hi' })), on, routeDeps);
      assert.equal(on.status, 200);
      assert.equal(JSON.parse(on.body).owner_text_found, true, 'the scan verdict is surfaced as a boolean');
      assert.equal(seen[1].ownerVerifyText, 'hi', 'the string is threaded to the scan');

      // A scan that returns no verdict reports false, never null/undefined.
      const noVerdict = responseRecorder();
      const stub = { ...routeDeps, scanFamily: async () => ({ passages: [], quantities: { draft: [], not_in_sources: [] }, stats: {}, gaps: [], ownerPassages: [] }) };
      await handleSourceCorpus(authedRequest(JSON.stringify({ ctm_session_id: 'sess-owner-verify', draft: 'draft', owner_turns: true, owner_verify_text: 'hi' })), noVerdict, stub);
      assert.equal(JSON.parse(noVerdict.body).owner_text_found, false);
    } finally {
      if (previous === undefined) delete process.env.CTM_TOKEN; else process.env.CTM_TOKEN = previous;
    }
  });

  test('unlisted shapes: empty/whitespace-only, full-prompt, isMeta row, no-shared-terms span', async () => {
    // An empty or whitespace-only needle is never found.
    assert.equal((await scan('')).ownerTextFound, false);
    assert.equal((await scan('   \n\t  ')).ownerTextFound, false);
    // The whole prompt, and a prefix of it, are verbatim spans.
    assert.equal((await scan(ROOT_PROMPT)).ownerTextFound, true);
    assert.equal((await scan('Alpha bravo opening sentence of the prompt.')).ownerTextFound, true);
    // A harness-injected isMeta row is not the owner's words, so its text is never found.
    assert.equal((await scan(META_TEXT)).ownerTextFound, false);
    // A span sharing NO draft term is still found — the retrieval term gate does not decide the proof.
    assert.equal((await scan(NO_SHARED_TERMS_SPAN)).ownerTextFound, true);
    // The field is only honoured beside owner_turns: without the flag the scan emits no verdict at all.
    const noFlag = await scanCorpus({ files: FILES, draft: DRAFT, open: realOpen(), now: fixedNow, ownerVerifyText: ROOT_SPAN });
    assert.equal(Object.prototype.hasOwnProperty.call(noFlag, 'ownerTextFound'), false);
  });

  test('the client threads ownerVerifyText through scanFamily to the injected scan', async () => {
    const { scanFamily } = require('../lib/source-corpus/client');
    const seen = [];
    await scanFamily({ files: [] }, { draft: 'a draft', ownerTurns: true, ownerVerifyText: 'needle text', scan: async (options) => { seen.push(options); return {}; } });
    assert.equal(seen.length, 1);
    assert.equal(seen[0].ownerVerifyText, 'needle text');
    assert.equal(seen[0].ownerTurns, true);
  });
});
