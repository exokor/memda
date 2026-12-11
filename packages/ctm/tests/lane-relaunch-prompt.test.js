'use strict';

// @test-inputs: ../lib/program/lane-launch.js ../lib/program/lane-close.js ../lib/program/lane-launch-failure.js
//   ../lib/program/lane-brief-ack.js ../lib/agent-capabilities.js

// The RELAUNCH PROMPT a lane's restarted process is woken with, and the LAUNCH STAMP that goes with it.
//
//   * `laneResumePrompt(...)` opens with the brief's own first line (so the turn it produces is the
//     turn lib/program/lane-brief-ack.js watches for), names the ticket, the relaunch instant, the
//     unchanged brief above it, the pending EM messages, and asks for the one report that clears the
//     lane's launch failure — and it is argv-safe for BOTH harnesses.
//   * `buildLaneArgv` lands it as the LAST operand, after every flag.
//   * `relaunchClosedLane` hands it to the lane runtime and, on success, re-stamps the lane row
//     `{state:'pending', at, launched_at, epoch:'resume', session_id}` and arms the delivery watch over
//     the restarted session — one shared helper for both relaunch paths.
//   * the CREATE path (`launchLaneSession`) stamps its own launch (`epoch:'create'`) into the same watch,
//     so lib/program/lane-launch-failure.js can tell this launch's reports from a later relaunch's.
//
// Tier: unit. No port, no child process, no real store: the runtime, the owner mutation and the watch
// are recording fakes.

const assert = require('node:assert/strict');
const test = require('node:test');

const {
  LANE_BRIEF_HEADER_LINE, laneResumePrompt, buildLaneArgv, launchLaneSession,
} = require('../lib/program/lane-launch');
const { relaunchClosedLane, armRelaunchedLaneBrief, laneBriefFirstLineOf } = require('../lib/program/lane-close');
const { createLaneResumeCore } = require('../lib/program/lane-resume-core');
const { launchPromptArgv } = require('../lib/agent-capabilities');

const TICKET = 'lane_test0001';
const SESSION = 'sess-test-0001';
const RELAUNCHED_AT = '2026-01-01T16:50:00.000Z';
const RELAUNCHED_MS = Date.parse(RELAUNCHED_AT);

// --- the prompt itself ------------------------------------------------------------------------------

test('laneResumePrompt opens with the brief first line and says what the lane must do', () => {
  const prompt = laneResumePrompt({ ticketId: TICKET, briefFirstLine: LANE_BRIEF_HEADER_LINE, relaunchedAt: RELAUNCHED_AT });

  assert.ok(prompt.startsWith(`${LANE_BRIEF_HEADER_LINE}\n`), `the brief's own first line leads: ${JSON.stringify(prompt.slice(0, 40))}`);
  assert.ok(prompt.includes(TICKET), 'the ticket id is named');
  assert.ok(prompt.includes(RELAUNCHED_AT), 'the relaunch instant is named');
  assert.match(prompt, /CTM relaunched this program lane/);
  assert.match(prompt, /unchanged/, 'the brief above it is stated unchanged');
  assert.match(prompt, /Pending messages from the program's manager follow/);
  assert.match(prompt, /program_report/);
  assert.match(prompt, /state: progress/);
});

test('laneResumePrompt falls back to the rendered header line, never to an empty needle', () => {
  for (const missing of [undefined, null, '', '   ']) {
    const prompt = laneResumePrompt({ ticketId: TICKET, briefFirstLine: missing, relaunchedAt: RELAUNCHED_AT });
    assert.ok(prompt.startsWith(`${LANE_BRIEF_HEADER_LINE}\n`), `briefFirstLine=${JSON.stringify(missing)} still opens with the header`);
  }
});

test('laneResumePrompt is argv-safe for the harnesses that take a positional prompt', () => {
  const prompt = laneResumePrompt({ ticketId: TICKET, briefFirstLine: LANE_BRIEF_HEADER_LINE, relaunchedAt: RELAUNCHED_AT });

  assert.notEqual(prompt[0], '-', 'a leading "-" would parse as an option');
  assert.match(prompt, /\s/, 'more than one bare word, so it cannot be read as a subcommand');
  assert.deepEqual(launchPromptArgv('codex', prompt), [prompt]);
  assert.deepEqual(launchPromptArgv('claude', prompt), [prompt]);
});

test('buildLaneArgv lands the relaunch prompt last, after the resume argv of both harnesses', () => {
  const prompt = laneResumePrompt({ ticketId: TICKET, relaunchedAt: RELAUNCHED_AT });

  const claude = buildLaneArgv({ harness: 'claude-code', model: 'claude-opus-4-5', args: ['--resume', 'agent-1'], launchPrompt: prompt });
  assert.equal(claude.applied, true, claude.reason);
  assert.deepEqual(claude.args.slice(-1), [prompt], 'the prompt is the LAST operand');
  assert.deepEqual(claude.args.slice(0, 2), ['--resume', 'agent-1'], 'the resume argv is untouched');

  const codex = buildLaneArgv({ harness: 'codex-cli', model: 'gpt-5-codex', args: ['resume', 'agent-2'], launchPrompt: prompt, ticketId: TICKET });
  assert.equal(codex.applied, true, codex.reason);
  assert.deepEqual(codex.args.slice(-1), [prompt], 'the prompt is the LAST operand');
  assert.ok(codex.args.includes('resume') && codex.args.includes('agent-2'), 'the resume subcommand is untouched');
});

test('buildLaneArgv refuses a prompt a CLI could misread, and no prompt means no operand', () => {
  const unsafe = buildLaneArgv({ harness: 'claude-code', model: 'claude-opus-4-5', args: ['--resume', 'agent-1'], launchPrompt: '--oops' });
  assert.equal(unsafe.applied, false);
  assert.equal(unsafe.reason, 'prompt_not_argv_safe');
  assert.deepEqual(unsafe.args, []);

  const none = buildLaneArgv({ harness: 'claude-code', model: 'claude-opus-4-5', args: ['--resume', 'agent-1'] });
  assert.deepEqual(none.args, ['--resume', 'agent-1', '--model', 'claude-opus-4-5'], 'no prompt: exactly the old argv');
});

// --- the shared relaunch arm ------------------------------------------------------------------------

/** The deps `relaunchClosedLane` reads, all recorded. `resumeLaneRuntime` is the door under test. */
function relaunchDeps({ ok = true, code = null, firstLine = LANE_BRIEF_HEADER_LINE, watch = true } = {}) {
  const calls = { runtime: [], writes: [], watched: [], firstLine: [] };
  return {
    calls,
    deps: {
      now: () => RELAUNCHED_MS,
      laneBriefFirstLine: (lane) => { calls.firstLine.push(lane.ticketId); return firstLine; },
      resumeLaneRuntime: async (input) => {
        calls.runtime.push(input);
        return ok ? { ok: true, id: SESSION } : { ok: false, code, message: 'nope' };
      },
      mutate: async (op, args) => { calls.writes.push([op, args]); },
      ...(watch ? { watchBriefDelivery: (args) => { calls.watched.push(args); } } : {}),
    },
  };
}

const LANE = { ticketId: TICKET, ctmSessionId: SESSION, harness: 'codex-cli', modelChoice: { model: 'gpt-5-codex' } };

test('relaunchClosedLane wakes the restarted process with the prompt and re-stamps the launch', async () => {
  const r = relaunchDeps();
  const result = await relaunchClosedLane(LANE, r.deps);

  assert.equal(result.ok, true);
  assert.equal(result.id, SESSION);
  assert.equal(r.calls.runtime.length, 1, 'the one runtime door was called once');
  const prompt = r.calls.runtime[0].launchPrompt;
  assert.ok(prompt && prompt.includes(TICKET), 'the runtime was handed the relaunch prompt');
  assert.ok(prompt.startsWith(`${LANE_BRIEF_HEADER_LINE}\n`));
  assert.deepEqual(r.calls.firstLine, [TICKET], 'the stored brief first line was read for the prompt');

  assert.equal(r.calls.writes.length, 1);
  const [op, args] = r.calls.writes[0];
  assert.equal(op, 'programLaneUpdate');
  assert.equal(args.ticketId, TICKET);
  assert.deepEqual(JSON.parse(args.briefJson), {
    state: 'pending',
    at: RELAUNCHED_AT,
    launched_at: RELAUNCHED_AT,
    epoch: 'resume',
    session_id: SESSION,
  });

  assert.equal(r.calls.watched.length, 1, 'the delivery watch was armed over the restarted session');
  assert.deepEqual(r.calls.watched[0], {
    sessionId: SESSION, ticketId: TICKET, firstLine: LANE_BRIEF_HEADER_LINE,
    startedAt: RELAUNCHED_MS, launchedAt: RELAUNCHED_MS, epoch: 'resume', timeoutMs: undefined,
  });
  assert.equal(result.brief.armed, true);
});

test('a refused runtime neither stamps the row nor arms a watch', async () => {
  const r = relaunchDeps({ ok: false, code: 'resume_no_transcript' });
  const result = await relaunchClosedLane(LANE, r.deps);

  assert.deepEqual(result, { ok: false, code: 'resume_no_transcript', message: 'nope' });
  assert.deepEqual(r.calls.writes, [], 'nothing was written for a relaunch that never started');
  assert.deepEqual(r.calls.watched, []);
});

test('an unwired arm is REPORTED on the result, never thrown and never a failed relaunch', async () => {
  const r = relaunchDeps({ watch: false });
  const result = await relaunchClosedLane(LANE, r.deps);

  assert.equal(result.ok, true, 'the relaunch already started');
  assert.equal(result.brief.armed, true, 'the row stamp went through');
  assert.match(result.brief.watch_error, /watchBriefDelivery is not wired/);
});

test('armRelaunchedLaneBrief reports a refused write and never throws', async () => {
  const deps = {
    watchBriefDelivery: () => {},
    mutate: async () => { throw new Error('store refused'); },
  };
  const armed = await armRelaunchedLaneBrief({ lane: LANE, atMs: RELAUNCHED_MS, deps });

  assert.equal(armed.armed, false);
  assert.equal(armed.write_error, 'store refused');
  assert.equal(armed.at, RELAUNCHED_AT);
  assert.equal(armed.first_line, LANE_BRIEF_HEADER_LINE, 'the prompt needle survives a refused write');
});

test('the submit door types the relaunch prompt once; the argv door never types it', async () => {
  const typed = [];
  const shared = {
    mutate: async () => {},
    watchBriefDelivery: () => {},
    submitPrompt: async (args) => { typed.push(args); return true; },
  };

  const submitted = await armRelaunchedLaneBrief({ lane: LANE, atMs: RELAUNCHED_MS, promptDelivery: 'submit', deps: shared });
  assert.equal(submitted.prompt_delivery, 'submit');
  assert.equal(typed.length, 1, 'exactly one prompt for one relaunch');
  assert.equal(typed[0].sessionId, SESSION);
  assert.equal(typed[0].clientMessageId, `lane-resume-${TICKET}-${RELAUNCHED_MS}`);
  assert.ok(typed[0].text.startsWith(`${LANE_BRIEF_HEADER_LINE}\n`), 'the typed prompt is the prompt under test');
  assert.ok(typed[0].text.includes(TICKET));
  assert.equal(submitted.prompt, typed[0].text, 'the result carries the very string that was sent');

  const onArgv = await armRelaunchedLaneBrief({ lane: LANE, atMs: RELAUNCHED_MS, deps: shared });
  assert.equal(onArgv.prompt_delivery, 'argv');
  assert.equal(typed.length, 1, 'a prompt that already rode the argv is never typed as well');
  assert.equal(onArgv.prompt, submitted.prompt, 'and both doors hand out the same string');
});

test('a prompt the caller already built is reused verbatim, and a refused/absent door is REPORTED', async () => {
  const seen = [];
  const unbuilt = 'not the prompt';
  const reused = await armRelaunchedLaneBrief({
    lane: LANE, atMs: RELAUNCHED_MS, prompt: unbuilt, deps: { mutate: async () => {}, watchBriefDelivery: () => {} },
  });
  assert.equal(reused.prompt, unbuilt, 'one relaunch never builds a second, possibly different prompt');
  assert.equal(reused.first_line, unbuilt, 'the needle is the built prompt own first line');

  const unwired = await armRelaunchedLaneBrief({ lane: LANE, atMs: RELAUNCHED_MS, promptDelivery: 'submit', deps: { mutate: async () => {}, watchBriefDelivery: () => {} } });
  assert.equal(unwired.prompt_error, 'deps.submitPrompt is not wired');

  const refused = await armRelaunchedLaneBrief({
    lane: LANE, atMs: RELAUNCHED_MS, promptDelivery: 'submit',
    deps: {
      mutate: async () => {}, watchBriefDelivery: () => {},
      submitPrompt: async (args) => { seen.push(args); throw new Error('composer busy'); },
    },
  });
  assert.equal(refused.armed, true, 'a refused prompt never fails the relaunch');
  assert.equal(refused.prompt_error, 'composer busy');
  assert.equal(seen.length, 1);
});

test('a submission door that ANSWERS a refusal is reported, not read as a delivery', async () => {
  const quiet = {
    mutate: async () => {}, watchBriefDelivery: () => {},
    submitPrompt: async () => false, // the watchdog seam's own "no wire on this box" answer
  };
  const unwired = await armRelaunchedLaneBrief({ lane: LANE, atMs: RELAUNCHED_MS, promptDelivery: 'submit', deps: quiet });
  assert.equal(unwired.prompt_error, 'the prompt was not delivered', 'an answered false is not a delivery');

  const refused = await armRelaunchedLaneBrief({
    lane: LANE, atMs: RELAUNCHED_MS, promptDelivery: 'submit',
    deps: { ...quiet, submitPrompt: async () => ({ ok: false, error: 'terminal_input_refused', reason: 'session_not_live' }) },
  });
  assert.equal(refused.prompt_error, 'session_not_live', 'the remote door own reason is carried through');

  const delivered = await armRelaunchedLaneBrief({
    lane: LANE, atMs: RELAUNCHED_MS, promptDelivery: 'submit',
    deps: { ...quiet, submitPrompt: async () => ({ ok: true, submission_id: 'm-1' }) },
  });
  assert.equal(delivered.prompt_error, undefined, 'a delivered prompt reports nothing');
});

test('a lane with no session id reports the prompt as unwired rather than submitting nowhere', async () => {
  const typed = [];
  const armed = await armRelaunchedLaneBrief({
    lane: { ticketId: TICKET, ctmSessionId: '' },
    atMs: RELAUNCHED_MS, promptDelivery: 'submit',
    deps: { mutate: async () => {}, watchBriefDelivery: () => {}, submitPrompt: async (args) => { typed.push(args); } },
  });

  assert.equal(typed.length, 0);
  assert.equal(armed.prompt_error, 'deps.submitPrompt is not wired');
  assert.match(armed.watch_error, /watchBriefDelivery is not wired/);
});

test('laneBriefFirstLineOf survives a reader that throws, and prefers what it answers', () => {
  assert.equal(laneBriefFirstLineOf(LANE, { laneBriefFirstLine: () => '# Program lane brief' }), '# Program lane brief');
  assert.equal(laneBriefFirstLineOf(LANE, { laneBriefFirstLine: () => { throw new Error('boom'); } }), LANE_BRIEF_HEADER_LINE);
  assert.equal(laneBriefFirstLineOf(LANE, { laneBriefFirstLine: () => '   ' }), LANE_BRIEF_HEADER_LINE);
  assert.equal(laneBriefFirstLineOf(LANE, {}), LANE_BRIEF_HEADER_LINE);
});

// --- the CREATE path stamps its own launch ----------------------------------------------------------

test('launchLaneSession stamps its own launch kind and instant into the delivery watch', async () => {
  const watched = [];
  const result = await launchLaneSession(
    {
      ticketId: TICKET, title: 'prog/lane', cwd: '/repo', harness: 'claude-code', model: 'claude-opus-4-5',
      briefText: `${LANE_BRIEF_HEADER_LINE}\nlane ${TICKET}\n`,
    },
    {
      newSessionId: () => SESSION,
      createSession: async (msg) => ({ id: msg.id, _startupPersistence: Promise.resolve() }),
      recordBriefSubmission: async () => ({ id: 'row-1' }),
      watchBriefDelivery: (args) => { watched.push(args); },
    },
  );

  assert.equal(result.ok, true, result.code || result.message);
  assert.equal(watched.length, 1);
  assert.equal(watched[0].epoch, 'create', 'a fresh launch names itself as the create');
  assert.equal(typeof watched[0].launchedAt, 'number');
  assert.equal(watched[0].launchedAt, watched[0].startedAt, 'the stamp and the freshness floor are the same instant');
  assert.ok(watched[0].launchedAt > 0 && watched[0].launchedAt <= Date.now());
  assert.equal(watched[0].firstLine, LANE_BRIEF_HEADER_LINE, 'the needle is the brief own first line');
});

// --- the stranded-lead relaunch: the SAME arm, its second call site --------------------------------

/** The resume core over a live-but-stranded lane, with every relaunch dep recorded. */
function strandedCore({ submit = true } = {}) {
  const typed = [];
  const watched = [];
  const core = createLaneResumeCore({
    laneLiveness: () => ({ state: 'live', credential_lost: { reason: 'admin_rejected', at: 1 } }),
    relaunchDeadLead: async () => ({ ok: true }),
    mutate: async () => {},
    watchBriefDelivery: (args) => { watched.push(args); },
    ...(submit ? { submitPrompt: async (args) => { typed.push(args); } } : {}),
    now: () => RELAUNCHED_MS,
  });
  return { core, typed, watched };
}

test('a stranded-lead relaunch re-stamps the launch and TYPES its prompt (the restore path carries none)', async () => {
  const { core, typed, watched } = strandedCore();
  const result = await core.resumeLaneCore({ ticketId: TICKET, ctmSessionId: SESSION }, { actor: 'system:lane-survival' });

  assert.equal(result.ok, true);
  assert.equal(result.state, 'relaunched');
  assert.equal(result.reason, 'credential_lost');
  assert.equal(result.brief.armed, true);
  assert.equal(result.brief.prompt_delivery, 'submit', 'this path cannot hand the prompt to the runtime');
  assert.equal(result.brief.at, RELAUNCHED_AT);
  assert.equal(typed.length, 1);
  assert.equal(typed[0].sessionId, SESSION);
  assert.ok(typed[0].text.startsWith(`${LANE_BRIEF_HEADER_LINE}\n`));
  assert.deepEqual(watched.map((w) => w.startedAt), [RELAUNCHED_MS], 'the watch is armed at the relaunch instant');
});

test('a stranded-lead relaunch with no submission door reports the gap on its brief', async () => {
  const { core, typed } = strandedCore({ submit: false });
  const result = await core.resumeLaneCore({ ticketId: TICKET, ctmSessionId: SESSION }, { actor: 'system:lane-survival' });

  assert.equal(result.ok, true, 'a wiring gap in the wake is never a refused relaunch');
  assert.equal(typed.length, 0);
  assert.equal(result.brief.prompt_error, 'deps.submitPrompt is not wired');
});

test('a live lane WITHOUT a stranded lead never reaches the arm', async () => {
  const typed = [];
  const core = createLaneResumeCore({
    laneLiveness: () => ({ state: 'live' }), relaunchDeadLead: async () => ({ ok: true }),
    mutate: async () => {}, watchBriefDelivery: () => {}, submitPrompt: async (args) => { typed.push(args); },
    now: () => RELAUNCHED_MS,
  });
  const result = await core.resumeLaneCore({ ticketId: TICKET, ctmSessionId: SESSION }, {});

  assert.equal(result.state, 'live');
  assert.equal(result.brief, undefined);
  assert.deepEqual(typed, []);
});

test('a delivery watch whose promise REJECTS is reported, never an unhandled rejection', async () => {
  let unhandled = 0;
  const onUnhandled = () => { unhandled += 1; };
  process.on('unhandledRejection', onUnhandled);
  try {
    const armed = await armRelaunchedLaneBrief({
      lane: LANE, atMs: RELAUNCHED_MS,
      deps: { mutate: async () => {}, watchBriefDelivery: () => Promise.reject(new Error('watch died')) },
    });
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(armed.armed, true, 'the row stamp is unaffected by a watch that dies later');
    assert.equal(unhandled, 0, 'the rejection is handled inside the arm, not left to the process');
  } finally {
    process.removeListener('unhandledRejection', onUnhandled);
  }
});
