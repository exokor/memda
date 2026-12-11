'use strict';

// surface-redesign: the chat lane's scheduled-work tools are `create_job`
// and `list_jobs`. The task-era pair (`create_task` / `list_tasks`) went with the
// `tasks` table and brain migration 97, so these cases pin the replacement's
// contract against a fake brain: the trigger grammar (`once` / `calendar` /
// `interval`), the store's own refusal for an unparseable schedule, and
// `list_jobs`'s `enabled` filter plus its 20-row cap.

const test = require('node:test');
const assert = require('node:assert/strict');

const { executeChatToolPhase } = require('../chat/phases/execute-chat-tool');
const { reviewExternalActionGateway } = require('../external-action-gateway');

function createdRow(spec, overrides = {}) {
  return {
    id: 'job-1',
    name: spec.name,
    enabled: true,
    trigger_kind: spec.trigger_kind,
    trigger_spec: spec.trigger_spec,
    next_run_at_ms: null,
    ...overrides,
  };
}

function baseCtx({ writeBrain, readBrain } = {}) {
  const writes = [];
  const reads = [];
  const ctx = {
    normalizeToolCall: (call) => call,
    reviewExternalActionGateway,
    reviewExternalAction: () => ({ admitted: true }),
    isExternalActionTool: () => false,
    chatTools: [],
    opts: {},
    effectiveCwd: null,
    ASSISTANT_SAFE_ALLOW_TOOLS: new Set(),
    sessionId: 'test-session',
    routingMessage: '',
    message: '',
    writeBrain: writeBrain || (async (op, args) => {
      writes.push({ op, args });
      return createdRow(args[0]);
    }),
    readBrain: readBrain || (async (op, args) => {
      reads.push({ op, args });
      return [];
    }),
  };
  return { ctx, writes, reads };
}

test('create_job with no schedule writes a once job and reports the created row', async () => {
  const { ctx, writes } = baseCtx();

  const result = await executeChatToolPhase(ctx, 'create_job', {
    name: 'Review PR #123',
    prompt: 'Review the auth PR and report back',
    due_at: '2026-04-14T17:00:00.000Z',
  });

  assert.equal(writes.length, 1, 'exactly one brain write');
  assert.equal(writes[0].op, 'createJob');
  assert.equal(writes[0].args.length, 1, 'the spec is the single argument');
  const spec = writes[0].args[0];
  assert.equal(spec.name, 'Review PR #123');
  assert.equal(spec.prompt, 'Review the auth PR and report back');
  assert.equal(spec.action_kind, 'prompt');
  assert.equal(spec.source, 'user');
  assert.equal(spec.trigger_kind, 'once');
  assert.equal(spec.trigger_spec, '2026-04-14T17:00:00.000Z');

  assert.equal(result.created, true);
  assert.equal(result.id, 'job-1');
  assert.equal(result.name, 'Review PR #123');
  assert.equal(result.enabled, true);
  assert.equal(result.trigger, 'once:2026-04-14T17:00:00.000Z');
  assert.equal(result.next_run_at, null);
});

test('create_job with no schedule and no due_at defaults the once trigger to now', async () => {
  const { ctx, writes } = baseCtx();

  await executeChatToolPhase(ctx, 'create_job', { name: 'Ad hoc', prompt: 'Do it now' });

  const spec = writes[0].args[0];
  assert.equal(spec.trigger_kind, 'once');
  assert.match(spec.trigger_spec, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
});

test('create_job with a calendar schedule writes a calendar trigger', async () => {
  const { ctx, writes } = baseCtx();

  const result = await executeChatToolPhase(ctx, 'create_job', {
    name: 'Morning digest',
    prompt: 'Summarize overnight activity',
    schedule: 'daily at 7am',
  });

  const spec = writes[0].args[0];
  assert.equal(spec.trigger_kind, 'calendar');
  assert.equal(spec.trigger_spec, 'daily at 7am');
  assert.equal(result.created, true);
  assert.equal(result.trigger, 'calendar:daily at 7am');
});

test('create_job with an interval schedule writes an interval trigger', async () => {
  const { ctx, writes } = baseCtx();

  await executeChatToolPhase(ctx, 'create_job', {
    name: 'Watch the queue',
    prompt: 'Check the deploy queue',
    schedule: 'every 2h',
  });

  const spec = writes[0].args[0];
  assert.equal(spec.trigger_kind, 'interval');
  assert.equal(spec.trigger_spec, 'every 2h');
});

test('create_job refuses an unparseable schedule and writes nothing', async () => {
  const { ctx, writes } = baseCtx();

  const result = await executeChatToolPhase(ctx, 'create_job', {
    name: 'Nonsense',
    prompt: 'Never runs',
    schedule: 'nonsense',
  });

  assert.equal(result.created, false);
  assert.match(result.error, /invalid_job/);
  assert.equal(writes.length, 0, 'a refused schedule must not reach the store');
});

test('create_job surfaces the store refusal as created:false', async () => {
  const refusal = Object.assign(new Error('trigger_spec is not a valid schedule'), { code: 'invalid_job' });
  const { ctx } = baseCtx({ writeBrain: async () => { throw refusal; } });

  const result = await executeChatToolPhase(ctx, 'create_job', { name: 'Bad due', prompt: 'x', due_at: 'not-a-date' });

  assert.equal(result.created, false);
  assert.match(result.error, /invalid_job: trigger_spec is not a valid schedule/);
});

test('list_jobs asks for disabled rows, filters by enabled, and caps at 20', async () => {
  const jobs = [];
  for (let index = 0; index < 25; index++) {
    jobs.push({
      id: `job-${index}`,
      name: `Job ${index}`,
      enabled: index % 2 === 0,
      trigger_kind: 'interval',
      trigger_spec: 'every 1h',
      next_run_at_ms: null,
      last_run: null,
    });
  }
  const { ctx, reads } = baseCtx({ readBrain: async (op, args) => { reads.push({ op, args }); return jobs; } });

  const all = await executeChatToolPhase(ctx, 'list_jobs', {});
  assert.equal(reads[0].op, 'listJobs');
  assert.deepEqual(reads[0].args, [{ includeDisabled: true }], 'the store read must include disabled rows');
  assert.equal(all.count, 25, 'count is the filtered population, before the cap');
  assert.equal(all.jobs.length, 20, 'the tool caps the returned rows at 20');
  assert.equal(all.jobs[0].name, 'Job 0');
  assert.equal(all.jobs[0].enabled, true);
  assert.equal(all.jobs[0].trigger, 'interval:every 1h');
  assert.equal(all.jobs[0].next_run_at, null);
  assert.equal(all.jobs[0].last_status, null);

  const onlyEnabled = await executeChatToolPhase(ctx, 'list_jobs', { enabled: true });
  assert.equal(onlyEnabled.count, 13);
  assert.equal(onlyEnabled.jobs.length, 13);
  assert.ok(onlyEnabled.jobs.every((job) => job.enabled === true));

  const onlyDisabled = await executeChatToolPhase(ctx, 'list_jobs', { enabled: false });
  assert.equal(onlyDisabled.count, 12);
  assert.ok(onlyDisabled.jobs.every((job) => job.enabled === false));
});

test('list_jobs reports the trigger and the last run status of each job', async () => {
  const rows = [
    { id: 'job-a', name: 'Digest', enabled: true, trigger_kind: 'calendar', trigger_spec: 'daily at 07:00', next_run_at_ms: Date.parse('2026-04-15T07:00:00.000Z'), last_run: { status: 'success' } },
    { id: 'job-b', name: 'Watcher', enabled: false, trigger_kind: 'once', trigger_spec: '2026-04-14T17:00:00.000Z', next_run_at_ms: null, last_run: { status: 'failed' } },
  ];
  const { ctx } = baseCtx({ readBrain: async () => rows });

  const result = await executeChatToolPhase(ctx, 'list_jobs', {});

  assert.deepEqual(result.jobs, [
    { id: 'job-a', name: 'Digest', enabled: true, trigger: 'calendar:daily at 07:00', next_run_at: '2026-04-15T07:00:00.000Z', last_status: 'success' },
    { id: 'job-b', name: 'Watcher', enabled: false, trigger: 'once:2026-04-14T17:00:00.000Z', next_run_at: null, last_status: 'failed' },
  ]);
});
