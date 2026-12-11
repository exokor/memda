const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert');
const { QuestionManager, ASK_USER_TOOL, DEFAULT_TIMEOUT_MS } = require('../tools/question-manager');
const { CodingEvents } = require('../tools/coding-events');

describe('QuestionManager', () => {
  let qm, events;

  beforeEach(() => {
    events = new CodingEvents();
    qm = new QuestionManager(events);
  });

  afterEach(() => { qm.clear(); });

  it('should ask a question and resolve when answered', async () => {
    let emittedEvent = null;
    events.on('question.asked', (evt) => { emittedEvent = evt; });

    const promise = qm.ask('s1', { question: 'Which approach?' }, { timeoutMs: 5000 });

    assert.strictEqual(qm.pendingCount, 1);
    assert.ok(emittedEvent);
    assert.strictEqual(emittedEvent.sessionId, 's1');
    assert.strictEqual(emittedEvent.question, 'Which approach?');

    const pending = qm.list();
    assert.strictEqual(pending.length, 1);
    const questionId = pending[0].id;

    const answered = qm.answer(questionId, ['Option A']);
    assert.strictEqual(answered, true);

    const result = await promise;
    assert.deepStrictEqual(result, ['Option A']);
    assert.strictEqual(qm.pendingCount, 0);
  });

  it('should resolve with null when rejected', async () => {
    const promise = qm.ask('s1', { question: 'Confirm?' }, { timeoutMs: 5000 });

    const pending = qm.list();
    const rejected = qm.reject(pending[0].id);
    assert.strictEqual(rejected, true);

    const result = await promise;
    assert.strictEqual(result, null);
  });

  it('should timeout and resolve with null', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const promise = qm.ask('s1', { question: 'Slow question' }, { timeoutMs: 50 });
    t.mock.timers.tick(50);

    const result = await promise;
    assert.strictEqual(result, null);
    assert.strictEqual(qm.pendingCount, 0);
  });

  it('should emit question.replied event on answer', async () => {
    let repliedEvent = null;
    events.on('question.replied', (evt) => { repliedEvent = evt; });

    const promise = qm.ask('s1', { question: 'Pick one' }, { timeoutMs: 5000 });
    const id = qm.list()[0].id;
    qm.answer(id, ['B']);
    await promise;

    assert.ok(repliedEvent);
    assert.deepStrictEqual(repliedEvent.answers, ['B']);
    assert.strictEqual(repliedEvent.sessionId, 's1');
  });

  it('should emit question.rejected event on reject', async () => {
    let rejectedEvent = null;
    events.on('question.rejected', (evt) => { rejectedEvent = evt; });

    const promise = qm.ask('s1', { question: 'Hmm?' }, { timeoutMs: 5000 });
    const id = qm.list()[0].id;
    qm.reject(id);
    await promise;

    assert.ok(rejectedEvent);
    assert.strictEqual(rejectedEvent.sessionId, 's1');
  });

  it('should emit question.rejected on timeout', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    let rejectedEvent = null;
    events.on('question.rejected', (evt) => { rejectedEvent = evt; });

    const pending = qm.ask('s1', { question: 'Slow' }, { timeoutMs: 30 });
    t.mock.timers.tick(30);
    await pending;

    assert.ok(rejectedEvent);
    assert.strictEqual(rejectedEvent.reason, 'timeout');
  });

  it('should return false when answering unknown question', () => {
    assert.strictEqual(qm.answer('nonexistent', ['X']), false);
  });

  it('should return false when rejecting unknown question', () => {
    assert.strictEqual(qm.reject('nonexistent'), false);
  });

  it('should filter list by sessionId', async () => {
    const p1 = qm.ask('s1', { question: 'Q1' }, { timeoutMs: 5000 });
    const p2 = qm.ask('s2', { question: 'Q2' }, { timeoutMs: 5000 });

    assert.strictEqual(qm.list('s1').length, 1);
    assert.strictEqual(qm.list('s2').length, 1);
    assert.strictEqual(qm.list().length, 2);

    // Cleanup
    qm.clear();
    await p1;
    await p2;
  });

  it('clear cancels every owned timer and resolves parked and waiting questions', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const expire = t.mock.method(qm, '_expire');
    const waiting = qm.ask('s1', { question: 'wait' });
    qm.park('s2', { question: 'parked' });
    assert.equal(qm.pendingCount, 2);
    qm.clear();
    assert.equal(qm.pendingCount, 0);
    assert.equal(await waiting, null);
    assert.equal(expire.mock.callCount(), 2);
    t.mock.timers.tick(DEFAULT_TIMEOUT_MS + 1);
    assert.equal(expire.mock.callCount(), 2, 'cleared deadlines must never invoke expiration again');
    assert.equal(qm.pendingCount, 0);
  });

  it('should clear all pending questions', async () => {
    const p1 = qm.ask('s1', { question: 'Q1' }, { timeoutMs: 5000 });
    const p2 = qm.ask('s1', { question: 'Q2' }, { timeoutMs: 5000 });

    assert.strictEqual(qm.pendingCount, 2);
    qm.clear();
    assert.strictEqual(qm.pendingCount, 0);

    const [r1, r2] = await Promise.all([p1, p2]);
    assert.strictEqual(r1, null);
    assert.strictEqual(r2, null);
  });

  it('should work without events bus', async () => {
    const qmNoEvents = new QuestionManager(null);
    const promise = qmNoEvents.ask('s1', { question: 'Test' }, { timeoutMs: 5000 });
    const id = qmNoEvents.list()[0].id;
    qmNoEvents.answer(id, ['yes']);
    const result = await promise;
    assert.deepStrictEqual(result, ['yes']);
  });

  it('should include options in emitted event', async () => {
    let emitted = null;
    events.on('question.asked', (evt) => { emitted = evt; });

    const promise = qm.ask('s1', {
      question: 'Which?',
      header: 'Approach',
      options: [{ label: 'A', description: 'First' }, { label: 'B' }],
      multiple: true,
    }, { timeoutMs: 5000 });

    assert.ok(emitted);
    assert.strictEqual(emitted.header, 'Approach');
    assert.strictEqual(emitted.options.length, 2);
    assert.strictEqual(emitted.multiple, true);

    qm.clear();
    await promise;
  });
});

describe('ASK_USER_TOOL', () => {
  it('should have correct tool definition shape', () => {
    assert.strictEqual(ASK_USER_TOOL.name, 'ask_user');
    assert.ok(ASK_USER_TOOL.description.length > 0);
    assert.strictEqual(ASK_USER_TOOL.input_schema.type, 'object');
    assert.ok(ASK_USER_TOOL.input_schema.properties.question);
    assert.deepStrictEqual(ASK_USER_TOOL.input_schema.required, ['question']);
  });
});

describe('DEFAULT_TIMEOUT_MS', () => {
  it('should be 5 minutes', () => {
    assert.strictEqual(DEFAULT_TIMEOUT_MS, 5 * 60 * 1000);
  });
});
