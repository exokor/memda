'use strict';

// @test-inputs: ../lib/program/push-guard.js ../lib/api/permissions.js ../lib/api/programs.js ../lib/approval-hook.js ../lib/claude-approval-hook-route.js ../lib/program/owner-questions.js ../lib/program/tl-decisions-flag.js ../lib/storage/program-store.js ../lib/storage/program-owner-question-store.js ../lib/migrations/v70-owner-questions.js

// A program EM's `AskUserQuestion` is CONVERTED — CTM opens the owner question itself, from the
// dialog's own text and options, and refuses with `em_ask_converted`, which names the question id the answer
// will arrive on. Split out of tests/program-push-guard.test.js for the 1500-line cap; the update of the
// pre-existing case (the no-store fallback) stays in that file.
//
// Tier: unit. The real guard runs through lib/api/permissions.js#handleApprovalHook against a hand-written
// db double; the store seam is either a recording fake or the REAL owner-question core over an in-memory
// SQLite handle (the dedupe meta-test).

const assert = require('node:assert/strict');
const { describe, test } = require('node:test');
const Database = require('better-sqlite3');
const guard = require('../lib/program/push-guard');
const permissionsApi = require('../lib/api/permissions');
const approvalHook = require('../lib/approval-hook');
const { resolveClaudeApprovalHookResponse } = require('../lib/claude-approval-hook-route');
// The store seam `lib/api/permissions.js` reads (`programsApi.ownerQuestions`, a getter over the
// `configure({ ownerQuestions })` seam — lib/api/programs/parts/03-register.js:148), plus the REAL
// owner-question wiring the dedupe meta-test drives over its own in-memory handle.
const programsApi = require('../lib/api/programs');
const { createProgramStore } = require('../lib/storage/program-store');
const { createOwnerQuestions } = require('../lib/program/owner-questions');

const TL_ASK_OWNER_TEXT = 'A program lane does not ask the owner. Ask your EM: memda_program_report { question, default } — keep working on your default. Only the EM asks the owner.';
const EM_ASK_OWNER_TEXT = 'You are this program\'s EM: a blocking question dialog holds your session, so CTM cannot deliver lane reports to you until it closes. Ask the owner with memda_owner_question_open (same question, how to answer), then keep working on everything that does not depend on the answer.';

// --- the two doubles the hook reads ---------------------------------------------------------------

function programDb({ member = null } = {}) {
  const programRow = {
    id: 'prog-1', slug: 'p', title: 'P', em_ctm_session_id: 'em-1',
    charter_json: null, charter_version: 1, state: 'active', ended_at: null,
    created_at: null, updated_at: null,
  };
  const handle = {
    prepare(sql) {
      if (/FROM program_members/.test(sql)) {
        return { get: (id) => (member && member.ctm_session_id === String(id) ? { ticket_id: null, rulings_seen_version: 0, joined_at: null, ...member } : undefined) };
      }
      if (/FROM programs\b/.test(sql)) return { get: () => programRow };
      if (/FROM program_grants/.test(sql)) return { all: () => [] };
      return { get: () => undefined, all: () => [] };
    },
  };
  return {
    dbFor: (domain) => (domain === 'programs' ? handle : null),
    getDomainDb: () => handle,
    addApprovalDecision: async () => 1,
  };
}

function configureHook(overrides = {}) {
  permissionsApi.configure({
    now: () => Date.parse('2026-11-06T00:00:00.000Z'),
    findLiveSessionByAnyId: () => null,
    approvalHook,
    resolveClaudeApprovalHookResponse,
    env: {},
    observeSessionCwd: () => {},
    markServerSessionHookActivity: () => {},
    parkHookApproval: async () => 'ask',
    recordSessionDiagnostic: () => {},
    approvalAgent: {
      decideApproval: async () => ({
        decision: 'ask', decidedBy: 'verifier', riskLevel: 'medium',
        reason: 'needs review', reasonCode: 'verifier_offgoal_side_effect',
      }),
    },
    dbModule: { addApprovalDecision: async () => 1 },
    logError: () => {}, logWarn: () => {}, logInfo: () => {},
    ...overrides,
  });
}

async function runHook(payload) {
  const body = JSON.stringify(payload);
  const res = {
    status: 0, headers: null, body: '',
    writeHead(status, headers) { this.status = status; this.headers = headers || null; return this; },
    end(value) { this.body = String(value == null ? '' : value); return this; },
  };
  await new Promise((resolve) => {
    permissionsApi.handleApprovalHook({
      headers: {},
      on(event, cb) {
        if (event === 'data') cb(body);
        if (event === 'end') Promise.resolve(cb()).then(resolve);
      },
    }, res);
  });
  return res;
}

describe('EM AskUserQuestion conversion', () => {
  const TL_SESSION = 'claude-sess-1';

  // The hook output for a tool the hook does not map (`AskUserQuestion`): the empty
  // pass-through body Claude treats as "fall through to your own native prompt".
  const UNMAPPED_GOLDEN = '{}';

  const parks = [];

  // These cases were written against their own clock; keep it so nothing about the assertion set
  // changes now that the fixtures are shared with the rest of the file.
  function configureTlAskHook(overrides = {}) {
    configureHook({ now: () => Date.parse('2026-11-12T00:00:00.000Z'), ...overrides });
  }

  function askPayload(extras = {}) {
    return {
      session_id: TL_SESSION, cwd: '/tmp', tool_name: 'AskUserQuestion',
      tool_input: { questions: [{ question: 'which branch?', header: 'branch', options: [{ label: 'main' }] }] },
      permission_mode: 'default', ...extras,
    };
  }

  function memberDb(role) {
    return programDb({ member: { ctm_session_id: TL_SESSION, program_id: 'prog-1', role } });
  }

  // ================================================================================================
  // A program EM's AskUserQuestion is CONVERTED — CTM opens the owner question itself (from the dialog's
  // own question and options) and refuses with `em_ask_converted`, which names the question id the
  // answer will arrive on — instead of the plain refusal, which asked the EM to re-ask.
  // ================================================================================================

  /** The ONE owner-question instance the guard reads — `require('../lib/api/programs').ownerQuestions`,
   *  a getter over the `configure({ ownerQuestions })` seam (lib/api/programs/parts/03-register.js:148).
   *  A fake here so the cases assert WHAT the guard asked for, not the store's own SQL. */
  function fakeOwnerQuestionStore() {
    const calls = [];
    const ids = [];
    return {
      calls,
      async open(args) {
        calls.push(args);
        const id = `oq_${String(ids.length + 1).padStart(16, '0')}`;
        ids.push(id);
        return { ok: true, reused: false, question: { id, question: args.question } };
      },
    };
  }

  /** The REAL owner-question store over its own in-memory handle (the real wiring), for the dedupe
   *  meta-test: two identical dialogs must resolve to ONE open row. */
  function realOwnerQuestions() {
    const db = new Database(':memory:');
    const store = createProgramStore({ getCoreDb: () => db });
    store.ensureOnce(db);
    const questions = createOwnerQuestions({
      store: (op, args) => store.mutate(op, args),
      db: () => db,
      nowMs: () => Date.parse('2026-11-12T00:00:00.000Z'),
      ownerEvidence: async () => ({ transcriptRows: [], programmaticSubmissions: [] }),
    });
    return { db, questions, rows: () => db.prepare('SELECT * FROM owner_questions ORDER BY rowid ASC').all() };
  }

  /** A `programDb` double that RECORDS the ledger rows the hook writes, so `<reasonCode>` is assertable. */
  function ledgerDb(role, ledger) {
    const db = programDb({ member: { ctm_session_id: TL_SESSION, program_id: 'prog-1', role } });
    return { ...db, addApprovalDecision: async (row) => { ledger.push(row); return 1; } };
  }

  /** Inject the owner-question store for the duration of `fn`, then put the module back to "no store". */
  async function withOwnerQuestions(store, fn) {
    programsApi.configure({ ownerQuestions: store, getSetting: () => null, setSetting: () => {} });
    try { return await fn(); } finally {
      programsApi.configure({ ownerQuestions: null, getSetting: () => null, setSetting: () => {} });
    }
  }

  const NO_STORE = { ownerQuestions: null, getSetting: () => null, setSetting: () => {} };

  test('the reason, the text builder and the flag reader carry the agreed names', () => {
    assert.equal(guard.REASON.EM_ASK_CONVERTED, 'em_ask_converted');
    assert.equal(guard.OPTION_HOW_TO_ANSWER, 'Tap an option, or reply in your own words.');
    const text = guard.emAskConvertedText('oq_abc');
    assert.match(text, /oq_abc/);
    assert.match(text, /memda_owner_question_close/);
    // `emAskConvertEnabled`: only '0' turns it off.
    for (const env of [{}, { CTM_PROGRAM_EM_ASK_CONVERT: '' }, { CTM_PROGRAM_EM_ASK_CONVERT: '1' }, { CTM_PROGRAM_EM_ASK_CONVERT: 'true' }]) {
      assert.equal(guard.emAskConvertEnabled(env), true, JSON.stringify(env));
    }
    assert.equal(guard.emAskConvertEnabled({ CTM_PROGRAM_EM_ASK_CONVERT: '0' }), false);
  });

  test('ownerQuestionFromAskUser is pure — one question keeps its header, several become numbered', () => {
    assert.equal(guard.ownerQuestionFromAskUser([]), null);
    assert.equal(guard.ownerQuestionFromAskUser(null), null);
    assert.deepEqual(
      guard.ownerQuestionFromAskUser([{ question: 'which branch?', header: 'branch', options: [{ label: 'main' }, { label: 'dev' }] }]),
      { question: 'branch: which branch?', options: ['main', 'dev'] },
    );
    // No header -> the question alone; a short text gets the provenance prefix.
    assert.deepEqual(guard.ownerQuestionFromAskUser([{ question: 'go?', options: [] }]),
      { question: 'Question from the main session: go?', options: [] });
    // Several questions -> numbered text, NO options (only a single single-select dialog has usable ones).
    // (Under 20 chars, so the provenance prefix applies to the numbered text too.)
    assert.deepEqual(
      guard.ownerQuestionFromAskUser([{ question: 'a?', options: [{ label: 'x' }] }, { question: 'b?', options: [{ label: 'y' }] }]),
      { question: 'Question from the main session: 1. a? 2. b?', options: [] },
    );
    // multiSelect === true -> free text, no options.
    assert.deepEqual(guard.ownerQuestionFromAskUser([{ question: 'pick some?', multiSelect: true, options: [{ label: 'x' }] }]),
      { question: 'Question from the main session: pick some?', options: [] });
    // The 1000-char cap keeps the first 999 + an ellipsis.
    const long = guard.ownerQuestionFromAskUser([{ question: 'x'.repeat(1200) }]);
    assert.equal(long.question.length, 1000);
    assert.ok(long.question.endsWith('…'));
  });

  test('an EM\'s single-select dialog opens ONE owner question and denies with em_ask_converted naming its id', async () => {
    const store = fakeOwnerQuestionStore();
    const ledger = [];
    await withOwnerQuestions(store, async () => {
      configureTlAskHook({ dbModule: ledgerDb('em', ledger) });
      const out = JSON.parse((await runHook(askPayload())).body).hookSpecificOutput;
      assert.equal(out.hookEventName, 'PreToolUse');
      assert.equal(out.permissionDecision, 'deny');
      assert.equal(out.permissionDecisionReason, guard.emAskConvertedText('oq_0000000000000001'));
      assert.match(out.permissionDecisionReason, /oq_0000000000000001/);
    });
    assert.equal(store.calls.length, 1);
    assert.deepEqual(store.calls[0], {
      ask: 'branch: which branch?',
      askerSessionId: TL_SESSION,
      programId: 'prog-1',
      question: 'branch: which branch?',
      howToAnswer: guard.OPTION_HOW_TO_ANSWER,
      options: ['main'],
    });
    assert.equal(ledger.length, 1, 'one closed ledger row');
    assert.equal(ledger[0].decidedBy, 'program-push-guard');
    assert.equal(ledger[0].reasonCode, 'em_ask_converted');
  });

  test('several questions, or one multi-select question, become numbered/plain text with NO options', async () => {
    const store = fakeOwnerQuestionStore();
    await withOwnerQuestions(store, async () => {
      configureTlAskHook({ dbModule: memberDb('em') });
      await runHook(askPayload({ tool_input: { questions: [
        { question: 'which branch?', header: 'branch', options: [{ label: 'main' }] },
        { question: 'how many?', header: 'count', options: [{ label: '1' }] },
      ] } }));
      await runHook(askPayload({ tool_input: { questions: [
        { question: 'pick some', multiSelect: true, options: [{ label: 'a' }, { label: 'b' }] },
      ] } }));
      assert.deepEqual(store.calls.map((c) => c.question),
        ['1. which branch? 2. how many?', 'Question from the main session: pick some']);
      assert.deepEqual(store.calls.map((c) => c.options), [[], []]);
    });
  });

  test('no store at all falls back to today\'s EM_ASK_OWNER refusal, byte-for-byte', async () => {
    programsApi.configure(NO_STORE);
    configureTlAskHook({ dbModule: memberDb('em') });
    const out = JSON.parse((await runHook(askPayload())).body).hookSpecificOutput;
    assert.equal(out.permissionDecision, 'deny');
    assert.equal(out.permissionDecisionReason, EM_ASK_OWNER_TEXT);
  });

  test('a store whose open() THROWS falls back to EM_ASK_OWNER and logs exactly one line', async () => {
    const logged = [];
    const store = { async open() { throw Object.assign(new Error('boom'), { code: 'no_core_handle' }); } };
    await withOwnerQuestions(store, async () => {
      configureTlAskHook({ dbModule: memberDb('em'), logError: (...args) => logged.push(args.join(' ')) });
      const out = JSON.parse((await runHook(askPayload())).body).hookSpecificOutput;
      assert.equal(out.permissionDecision, 'deny');
      assert.equal(out.permissionDecisionReason, EM_ASK_OWNER_TEXT);
    });
    assert.equal(logged.length, 1, `one report line, got ${JSON.stringify(logged)}`);
    assert.match(logged[0], /em ask convert failed/);
    assert.match(logged[0], /no_core_handle/);
  });

  test('dedupe meta: the SAME dialog twice opens ONE row (reused) and names the same id both times', async () => {
    const world = realOwnerQuestions();
    try {
      await withOwnerQuestions(world.questions, async () => {
        configureTlAskHook({ dbModule: memberDb('em') });
        const first = JSON.parse((await runHook(askPayload())).body).hookSpecificOutput.permissionDecisionReason;
        const second = JSON.parse((await runHook(askPayload())).body).hookSpecificOutput.permissionDecisionReason;
        assert.equal(first, second);
        assert.equal(world.rows().length, 1, 'one open row for the same normalized question');
        const row = world.rows()[0];
        assert.match(first, new RegExp(row.id));
        assert.equal(row.options_json, JSON.stringify(['main']), 'the dialog\'s labels are persisted');
      });
    } finally { world.db.close(); }
  });

  test('CTM_PROGRAM_EM_ASK_CONVERT=0 restores the plain em_ask_owner refusal and never touches the store', async () => {
    const previous = process.env.CTM_PROGRAM_EM_ASK_CONVERT;
    process.env.CTM_PROGRAM_EM_ASK_CONVERT = '0';
    const store = fakeOwnerQuestionStore();
    try {
      await withOwnerQuestions(store, async () => {
        configureTlAskHook({ dbModule: memberDb('em') });
        const out = JSON.parse((await runHook(askPayload())).body).hookSpecificOutput;
        assert.equal(out.permissionDecision, 'deny');
        assert.equal(out.permissionDecisionReason, EM_ASK_OWNER_TEXT);
        assert.equal(store.calls.length, 0, 'the flag-off path must not open a question');
      });
    } finally {
      if (previous === undefined) delete process.env.CTM_PROGRAM_EM_ASK_CONVERT;
      else process.env.CTM_PROGRAM_EM_ASK_CONVERT = previous;
    }
  });

  test('the TL branch and a non-member are byte-identical with the conversion ON and a store reachable', async () => {
    const store = fakeOwnerQuestionStore();
    await withOwnerQuestions(store, async () => {
      configureTlAskHook({ dbModule: memberDb('tl') });
      assert.equal(JSON.parse((await runHook(askPayload())).body).hookSpecificOutput.permissionDecisionReason, TL_ASK_OWNER_TEXT);
      configureTlAskHook({ dbModule: programDb({ member: null }) });
      assert.equal((await runHook(askPayload())).body, UNMAPPED_GOLDEN);
    });
    assert.equal(store.calls.length, 0, 'neither the TL nor a non-member ever opens an owner question');
  });


  test('a 120-char dialog label is TRUNCATED to 80 (79 + \u2026), so the conversion still opens', async () => {
    const longLabel = 'L'.repeat(120);
    const store = fakeOwnerQuestionStore();
    await withOwnerQuestions(store, async () => {
      configureTlAskHook({ dbModule: memberDb('em') });
      const out = JSON.parse((await runHook(askPayload({
        tool_input: { questions: [{ question: 'which branch?', header: 'branch', options: [{ label: longLabel }] }] },
      }))).body).hookSpecificOutput;
      assert.equal(out.permissionDecision, 'deny');
      // The CONVERTED refusal, naming the question the answer arrives on — never the plain EM_ASK_OWNER one.
      assert.equal(out.permissionDecisionReason, guard.emAskConvertedText('oq_0000000000000001'));
      assert.notEqual(out.permissionDecisionReason, EM_ASK_OWNER_TEXT);
      assert.equal(store.calls.length, 1, 'the store accepted the open (one over-long label must not refuse it whole)');
      assert.deepEqual(store.calls[0].options.length, 1);
      assert.equal(store.calls[0].options[0].length, 80, `the label is 80 chars, got ${store.calls[0].options[0].length}`);
      assert.ok(store.calls[0].options[0].endsWith('\u2026'), 'truncated with the same ellipsis the question text uses');
    });
  });

  test('the builder truncates before it dedupes, and never hands the store an over-long label', () => {
    const head = 'L'.repeat(79);
    assert.deepEqual(
      guard.ownerQuestionFromAskUser([{ question: 'which branch?', options: [{ label: `${head}xx` }, { label: `${head}yy` }] }]).options,
      [`${head}\u2026`],
      'two 81-char labels that differ only past character 79 collapse to one button',
    );
    assert.equal(guard.ownerQuestionFromAskUser([{ question: 'which branch?', options: [{ label: 'y'.repeat(500) }] }]).options[0].length, 80);
    // The store's own validator accepts what the builder produces (it refuses a whole array on one long label).
    const { normalizeOptions, OPTION_LABEL_MAX } = require('../lib/program/owner-questions');
    const built = guard.ownerQuestionFromAskUser([{ question: 'which branch?', options: [{ label: 'z'.repeat(400) }] }]);
    assert.deepEqual(normalizeOptions(built.options), { ok: true, options: built.options });
    assert.equal(OPTION_LABEL_MAX, 80);
  });
});
