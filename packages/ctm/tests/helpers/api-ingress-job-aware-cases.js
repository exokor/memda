'use strict';
const S = require('../../tests-integration/api-ingress-route.test/state');
const presponseRecorder = require('../../tests-integration/api-ingress-route.test/parts/01-response-recorder');
const assert = require('node:assert/strict');
const test = require('node:test');

// The recall recipe. On every turn the broker classifies the (bounded) prompt with the ONE shared
// classifier and passes `job_kind` to Memda ONLY for owner prose. Every other family — and the
// flag being off — is the pre-change request byte for byte; the owner-prose recipe
// widens the notice budget to OWNER_PROSE_BUDGET and the oversize refusal follows that budget
// The RPC arguments are captured at the REAL transport seam (createMemdaRecall), so what
// is compared is the wire payload the daemon would receive, not an internal intermediate.

const { classifyJobKind } = require('@memda/shared/job-kind');
// Required directly (not read off `S`) so this part is runnable on its own through the project's
// single-file runner as well as through the split entry: `require` is cached, so both loaders share
// the ONE broker module instance.
const brokerModule = require('../../lib/agent-memory-broker');
const FLAG = 'MEMDA_JOB_AWARE_CONTEXT';

// Ten-plus CODE prompts: with the flag on and off, each must produce byte-identical RPC arguments.
const CODE_PROMPTS = [
  'fix the failing test in brain.js',
  'add a reply endpoint to the API',
  'refactor the broker to split normalizeRecallPayload',
  'debug the stack trace in mcp-server.js',
  'migrate the memories table to add an index',
  'write a function that formats the release note string',
  'rename handleApi to dispatchApi in lib/api-router.js',
  'review this diff for the route extraction',
  'implement retry with backoff in the memda client',
  'why does the recall broker degrade with oversize',
  'wire up a websocket handler for the terminal',
  'the flaky test in agent-memory-broker keeps failing on CI',
];

const OWNER_PROMPT = 'help me write a demo day note for [recipient] in '
  + 'https://example.slack.com/archives/C0123ABCD/p1700000000000000';

// The owner-document turn and its edit follow-up. The follow-up names no owner object of its own, so
// it is owner ONLY because the broker's bounded owner-kind memo remembers the turn before it — and an
// intervening substantive CODE turn clears that memo, after which the same follow-up is not owner.
const OWNER_DOC_PROMPT = 'help me write a promotion case for [colleague]';
const OWNER_DOC_FOLLOW_UP = 'can you make the doc a little clearer? yes, please tighten the wording';
const INTERVENING_CODE_PROMPT = 'fix the failing test in landing.js';

// One test owns the flag for the duration of its own calls and restores every alias afterwards
// (hygiene: never leave process.env set).
async function withFlag(value, fn) {
  const saved = process.env[FLAG];
  if (value === undefined) delete process.env[FLAG]; else process.env[FLAG] = value;
  try {
    return await fn();
  } finally {
    if (saved === undefined) delete process.env[FLAG]; else process.env[FLAG] = saved;
  }
}

// The REAL transport seam with only its HTTP call replaced: the captured `params` are exactly the
// JSON-RPC tool arguments the broker would put on the wire.
function capturingTransport(captures, payload) {
  return brokerModule.createMemdaRecall({
    port: 3456,
    token: 'tok',
    requestJson: async (pathname, options) => {
      captures.push({
        pathname,
        params: JSON.parse(JSON.stringify(options.body.params)),
        headers: { ...options.headers },
      });
      return { status: 200, json: { result: { structuredContent: payload } } };
    },
  });
}

async function runRecall(prompts, payload = { status: 'ok', prompt_context: 'ctx', included_ids: ['m1'] }) {
  const captures = [];
  const results = [];
  const broker = brokerModule.createAgentMemoryBroker({
    clock: presponseRecorder.fakeClock(),
    resolveSession: async () => presponseRecorder.identity(),
    recall: capturingTransport(captures, payload),
  });
  for (const prompt of prompts) results.push(await broker.prepare(presponseRecorder.claim({ prompt })));
  return { captures, results };
}

test('code turns send byte-identical RPC arguments with the flag on and off', async () => {
  assert.ok(CODE_PROMPTS.length >= 10, 'the identity case is exercised on at least ten prompts');
  const unset = await withFlag(undefined, () => runRecall(CODE_PROMPTS));
  const on = await withFlag('1', () => runRecall(CODE_PROMPTS));
  const off = await withFlag('0', () => runRecall(CODE_PROMPTS));
  assert.equal(unset.captures.length, CODE_PROMPTS.length);
  assert.deepEqual(unset.captures, on.captures, 'the default is the flag ON');
  assert.deepEqual(on.captures, off.captures, 'the whole captured call (arguments + headers) is byte-identical');
  for (const capture of on.captures) {
    assert.equal(capture.pathname, '/mcp');
    assert.equal(capture.params.name, 'memda_memory_recall');
    assert.equal(Object.prototype.hasOwnProperty.call(capture.params.arguments, 'job_kind'), false, 'a code turn never carries job_kind');
    assert.equal(capture.params.arguments.budget, brokerModule.RECALL_REQUEST_BUDGET);
    assert.equal(capture.headers['X-Memda-Memory-Surface'], 'automatic');
  }
  assert.deepEqual(on.results.map((result) => result.status), CODE_PROMPTS.map(() => 'ok'));
});

test('an owner-prose turn carries job_kind and the widened 4000-char notice budget', async () => {
  const { captures } = await withFlag(undefined, () => runRecall([OWNER_PROMPT]));
  assert.equal(captures.length, 1);
  const args = captures[0].params.arguments;
  assert.deepEqual(args.job_kind, classifyJobKind(OWNER_PROMPT), "the SHARED classifier's own verdict rides the wire");
  assert.equal(args.job_kind.family, 'prose');
  assert.equal(args.job_kind.author, 'owner');
  assert.equal(args.job_kind.genre, 'celebration');
  assert.equal(args.job_kind.surface, 'slack_thread');
  assert.equal(args.query, OWNER_PROMPT, 'the prompt crosses unmodified');
  assert.ok(args.budget > brokerModule.RECALL_REQUEST_BUDGET, 'the owner-prose request budget is wider than the 1800 total');
  assert.equal(args.budget, brokerModule.OWNER_PROSE_BUDGET - brokerModule.NOTICE_WRAPPER_CHARS);
  assert.equal(brokerModule.OWNER_PROSE_BUDGET, 4000);
});

test('the oversize refusal follows the recipe budget (2500 rendered chars fit owner prose, not code)', async () => {
  const big = 'x'.repeat(2500);
  const owner = await withFlag(undefined, () => runRecall([OWNER_PROMPT], { status: 'ok', prompt_context: big, included_ids: ['m1'] }));
  assert.equal(owner.results[0].status, 'ok', '2500 rendered chars fit inside the owner-prose notice');
  assert.equal(owner.results[0].context.length, 2500);
  const code = await withFlag(undefined, () => runRecall([CODE_PROMPTS[0]], { status: 'ok', prompt_context: big, included_ids: ['m1'] }));
  assert.equal(code.results[0].status, 'degraded');
  assert.equal(code.results[0].reason, 'oversize');
  assert.equal(code.results[0].context, '', 'a code turn is still bounded by the 1800 total');
});

test('with the flag off the owner prompt is the pre-change request, exactly like a code turn', async () => {
  const off = await withFlag('0', () => runRecall([OWNER_PROMPT, CODE_PROMPTS[0]]));
  const [ownerArgs, codeArgs] = off.captures.map((capture) => capture.params.arguments);
  assert.equal(Object.prototype.hasOwnProperty.call(ownerArgs, 'job_kind'), false, 'no job_kind off the flag');
  assert.equal(ownerArgs.budget, brokerModule.RECALL_REQUEST_BUDGET);
  const { query: ownerQuery, ...ownerRest } = ownerArgs;
  const { query: codeQuery, ...codeRest } = codeArgs;
  assert.equal(ownerQuery, OWNER_PROMPT);
  assert.equal(codeQuery, CODE_PROMPTS[0]);
  assert.deepEqual(ownerRest, codeRest, 'the flag-off owner request is a code request in every other field');

  // ...and the widened budget really is gone: the 2500-char notice is refused again.
  const big = 'x'.repeat(2500);
  const refused = await withFlag('0', () => runRecall([OWNER_PROMPT], { status: 'ok', prompt_context: big, included_ids: ['m1'] }));
  assert.equal(refused.results[0].status, 'degraded');
  assert.equal(refused.results[0].reason, 'oversize');
});

test('an edit follow-up inherits the session owner kind; an intervening code turn clears it', async () => {
  const inherits = await withFlag(undefined, () => runRecall([OWNER_DOC_PROMPT, OWNER_DOC_FOLLOW_UP]));
  assert.equal(inherits.captures.length, 2);
  // turn 1 is the owner document itself, classified by its own cues
  const doc = inherits.captures[0].params.arguments.job_kind;
  assert.equal(doc.family, 'prose');
  assert.equal(doc.author, 'owner');
  assert.equal(doc.genre, 'evaluation');
  assert.equal(doc.surface, 'doc');
  assert.deepEqual(doc, classifyJobKind(OWNER_DOC_PROMPT), 'the document turn is the shared verdict');
  // turn 2 names no owner object: it is owner only through the broker's owner-kind memo
  const followUp = inherits.captures[1].params.arguments;
  assert.deepEqual(followUp.job_kind, classifyJobKind(OWNER_DOC_FOLLOW_UP, { priorOwnerKind: doc }));
  assert.equal(followUp.job_kind.author, 'owner');
  assert.deepEqual(followUp.job_kind.cues, ['owner_prose_followup']);
  assert.equal(followUp.job_kind.surface, 'doc');
  assert.equal(followUp.job_kind.genre, 'evaluation');
  assert.equal(followUp.budget, brokerModule.OWNER_PROSE_BUDGET - brokerModule.NOTICE_WRAPPER_CHARS, 'the follow-up gets the owner recipe');

  // A substantive code turn in between clears the memo: the same follow-up is then not owner, and
  // carries the pre-change request exactly.
  const cleared = await withFlag(undefined, () => runRecall([OWNER_DOC_PROMPT, INTERVENING_CODE_PROMPT, OWNER_DOC_FOLLOW_UP]));
  assert.equal(cleared.captures.length, 3);
  assert.equal(Object.prototype.hasOwnProperty.call(cleared.captures[1].params.arguments, 'job_kind'), false, 'the code turn is a code turn');
  assert.equal(Object.prototype.hasOwnProperty.call(cleared.captures[2].params.arguments, 'job_kind'), false, 'the memo was cleared');
  assert.equal(cleared.captures[2].params.arguments.budget, brokerModule.RECALL_REQUEST_BUDGET);
  assert.equal(cleared.captures[2].params.arguments.query, OWNER_DOC_FOLLOW_UP, 'the follow-up still crosses unmodified');

  // With the flag off the memo is never consulted and nothing changes.
  const off = await withFlag('0', () => runRecall([OWNER_DOC_PROMPT, OWNER_DOC_FOLLOW_UP]));
  for (const capture of off.captures) {
    assert.equal(Object.prototype.hasOwnProperty.call(capture.params.arguments, 'job_kind'), false);
    assert.equal(capture.params.arguments.budget, brokerModule.RECALL_REQUEST_BUDGET);
  }
});
