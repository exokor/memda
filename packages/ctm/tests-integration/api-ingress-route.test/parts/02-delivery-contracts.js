'use strict';

// The delivery-lifecycle contracts, extracted here so init/02.js stays inside the per-file cap.
//
// Two layers, both against PRODUCTION code — never a copy of it:
//   * lib/agent-memory-delivery-lifecycle.js driven directly with a real EventEmitter, which is the ONE
//     place the fixed carrier stages, the exactly-once settle, the permanent late-`error` sink and the
//     "clear only our own listeners" rule are implemented (both API and ingress wrappers delegate here);
//   * the API and ingress endpoints driven through their EXISTING fixtures, so the wiring — not just the
//     helper — is what the assertion observes.
//
// Registered by init/02.js through registerDeliveryContracts(context); `context` carries the shared
// fixtures that already live in the entry (`S`, the response recorder and its delivery-row filter).

const assert = require('node:assert/strict');
const test = require('node:test');
const { EventEmitter } = require('node:events');
const { registerMemoryDeliveryLifecycle } = require('../../../lib/agent-memory-delivery-lifecycle');
const { DELIVERY_CARRIER_STAGES } = require('@memda/shared/agent-memory-delivery-contract');

// A recording ledger: the PRODUCTION helper decides the verdict, this only captures what it settled with.
function ledger() {
  const events = [];
  return { events, acknowledge: (event) => { events.push(event); } };
}

// A response double with the lifecycle a real `ServerResponse` has, plus the two teardown flags the
// helper reads before it will track anything.
function responseDouble({ writableEnded = false, destroyed = false } = {}) {
  const response = new EventEmitter();
  response.writableEnded = writableEnded;
  response.destroyed = destroyed;
  return response;
}

// The one ledger shape every verdict must have: a receipt, one of the two fixed outcomes, and a stage
// drawn from the shared CLOSED list (or null when nothing observed the hand-off — never inferred).
function assertVerdictShape(events, receiptId) {
  for (const event of events) {
    assert.deepEqual(Object.keys(event).sort(), ['carrier_stage', 'outcome', 'receipt_id']);
    assert.equal(event.receipt_id, receiptId);
    assert.ok(event.outcome === 'delivered' || event.outcome === 'failed', event.outcome);
    assert.ok(event.carrier_stage === null || DELIVERY_CARRIER_STAGES.includes(event.carrier_stage),
      `stage ${event.carrier_stage} is not a literal of the shared delivery contract`);
  }
}

function registerDeliveryContracts({ S, presponseRecorder, deliveryRows }) {
  test('lifecycle: finish is the delivery, and every later close/error is a safe no-op', () => {
    const response = responseDouble();
    const { events, acknowledge } = ledger();
    registerMemoryDeliveryLifecycle({ response, receiptId: 'r-finish', acknowledge });
    assert.equal(response.listenerCount('finish'), 1, 'the finish tracking listener is armed');
    assert.equal(response.listenerCount('close'), 1);
    // ONE permanent sink plus this call's own terminal listener.
    assert.equal(response.listenerCount('error'), 2);

    response.emit('finish');
    assert.deepEqual(events, [{ receipt_id: 'r-finish', outcome: 'delivered', carrier_stage: 'http_finish' }]);
    assertVerdictShape(events, 'r-finish');

    // ONLY this call's tracking listeners were cleared...
    assert.equal(response.listenerCount('finish'), 0);
    assert.equal(response.listenerCount('close'), 0);
    assert.equal(response.listenerCount('error'), 1, 'the permanent sink stays for the response lifetime');
    // ...and a late close, then several late errors, cannot re-settle or throw ERR_UNHANDLED_ERROR.
    assert.doesNotThrow(() => {
      response.emit('close');
      response.emit('error');
      response.emit('error');
    });
    assert.equal(events.length, 1, 'exactly one terminal verdict per receipt');
  });

  test('lifecycle: close or error arriving FIRST is the only terminal verdict, with its own stage', () => {
    for (const [event, stage] of [['close', 'http_closed'], ['error', 'http_error']]) {
      const response = responseDouble();
      const { events, acknowledge } = ledger();
      registerMemoryDeliveryLifecycle({ response, receiptId: `r-${event}`, acknowledge });
      response.emit(event);
      assert.deepEqual(events, [{ receipt_id: `r-${event}`, outcome: 'failed', carrier_stage: stage }], event);
      // The same event repeated after the settle is still safe, and never a second verdict.
      assert.doesNotThrow(() => { response.emit(event); response.emit(event); });
      assert.equal(events.length, 1, event);
    }
  });

  test('lifecycle: a response already ended or destroyed is pre_handoff_teardown, keeps ONLY the permanent sink, and survives repeated late errors', () => {
    for (const torn of ['writableEnded', 'destroyed']) {
      const response = responseDouble({ [torn]: true });
      const { events, acknowledge } = ledger();
      registerMemoryDeliveryLifecycle({ response, receiptId: 'r-torn', acknowledge });
      assert.deepEqual(events, [{ receipt_id: 'r-torn', outcome: 'failed', carrier_stage: 'pre_handoff_teardown' }], torn);
      // Nothing WAITS for an event that already happened …
      assert.equal(response.listenerCount('finish'), 0, torn);
      assert.equal(response.listenerCount('close'), 0, torn);
      // … but an already-torn-down response is still a LIVE EventEmitter: a real ServerResponse can
      // emit a late `error` after we return, so the ONE permanent no-op sink is armed here too — and
      // it is the ONLY listener attached on this path.
      assert.equal(response.listenerCount('error'), 1, torn);
      assert.doesNotThrow(() => { response.emit('error'); response.emit('error'); }, `${torn}: repeated late errors are safe`);
      assert.equal(response.listenerCount('error'), 1, `${torn}: the sink is never multiplied`);
      assert.deepEqual(events, [{ receipt_id: 'r-torn', outcome: 'failed', carrier_stage: 'pre_handoff_teardown' }],
        `${torn}: a late error adds no second verdict`);
    }
  });

  test('lifecycle: an absent response, or one with no lifecycle API, settles failed/unobservable_handoff', () => {
    // The helper is the ONE place both carriers delegate to, so this is the shared answer for BOTH:
    // a receipt in hand can never be left `selected` forever merely because nothing could be observed.
    for (const response of [null, undefined, {}, { once() {} }, { on() {} }]) {
      const { events, acknowledge } = ledger();
      registerMemoryDeliveryLifecycle({ response, receiptId: 'r-unobservable', acknowledge });
      assert.deepEqual(events, [{ receipt_id: 'r-unobservable', outcome: 'failed', carrier_stage: 'unobservable_handoff' }],
        String(response && typeof response === 'object' ? Object.keys(response) : response));
    }
    // No receipt, or no ledger to write to: nothing to observe, and NOTHING is recorded.
    const noReceipt = ledger();
    registerMemoryDeliveryLifecycle({ response: null, receiptId: '', acknowledge: noReceipt.acknowledge });
    registerMemoryDeliveryLifecycle({ response: responseDouble(), receiptId: 'r-sinkless' });
    assert.deepEqual(noReceipt.events, []);
  });

  test('lifecycle: two tracking calls share ONE permanent sink and never multiply it', () => {
    const response = responseDouble();
    const first = ledger();
    const second = ledger();
    registerMemoryDeliveryLifecycle({ response, receiptId: 'r-first', acknowledge: first.acknowledge });
    registerMemoryDeliveryLifecycle({ response, receiptId: 'r-second', acknowledge: second.acknowledge });
    // One sink total — not one per call — and one independent tracking listener per call.
    assert.equal(response.listenerCount('error'), 3, 'one permanent sink plus one terminal listener per call');
    assert.equal(response.listenerCount('finish'), 2);

    response.emit('finish');
    assert.deepEqual(first.events, [{ receipt_id: 'r-first', outcome: 'delivered', carrier_stage: 'http_finish' }]);
    assert.deepEqual(second.events, [{ receipt_id: 'r-second', outcome: 'delivered', carrier_stage: 'http_finish' }]);
    assert.equal(response.listenerCount('error'), 1, 'the single sink outlives both settles');
    assert.doesNotThrow(() => response.emit('error'));
    assert.equal(first.events.length + second.events.length, 2);
  });

  test('lifecycle: an unrelated listener on the response is never removed by a settle', () => {
    const response = responseDouble();
    const seen = [];
    response.on('finish', () => seen.push('finish'));
    response.on('close', () => seen.push('close'));
    response.on('error', () => seen.push('error'));
    const { events, acknowledge } = ledger();
    registerMemoryDeliveryLifecycle({ response, receiptId: 'r-shared', acknowledge });

    response.emit('finish');
    assert.deepEqual(seen, ['finish'], 'the unrelated finish listener still ran');
    assert.equal(response.listenerCount('finish'), 1, 'and is still attached');
    assert.equal(response.listenerCount('close'), 1);
    assert.equal(response.listenerCount('error'), 2, 'the unrelated error listener plus the permanent sink');
    response.emit('close');
    response.emit('error');
    assert.deepEqual(seen, ['finish', 'close', 'error']);
    assert.equal(events.length, 1);
  });

  test('lifecycle: a throwing ledger sink cannot fail the response it observes, and never logs its text', () => {
    const response = responseDouble();
    const logged = [];
    const originalError = console.error;
    console.error = (...args) => { logged.push(args.map(String).join(' ')); };
    try {
      assert.doesNotThrow(() => {
        registerMemoryDeliveryLifecycle({
          response,
          receiptId: 'r-throwing',
          acknowledge: () => { throw new Error('PRIVATE LEDGER TEXT'); },
        });
        response.emit('finish');
      });
      assert.doesNotThrow(() => { response.emit('error'); response.emit('error'); });
    } finally {
      console.error = originalError;
    }
    assert.deepEqual(logged, ['[agent-memory] delivery acknowledge failed (reason=delivery_ack_failed)']);
    assert.equal(response.listenerCount('error'), 1, 'the sink is still armed after a failed settle');
  });

  test('API: a response that keeps emitting late errors after its verdict never re-settles or throws', async () => {
    const rows = [];
    S.agentMemoryApi.configure({
      clock: presponseRecorder.fakeClock(),
      getSession: () => presponseRecorder.claudeSession(),
      getRepositoryIdentity: () => '/repo/ctm',
      recordSessionDiagnostic: (id, kind, details) => rows.push({ id, kind, details }),
      recall: () => ({ status: 'ok', prompt_context: 'c', included_ids: [] }),
    });
    await presponseRecorder.withRuntimeToken('tok', async () => {
      const req = presponseRecorder.jsonRequest({ ctm_session_id: 'sess-1', provider_session_id: 'prov-1', process_generation: 7, client: 'claude', prompt: 'p' }, S.bearer('tok'));
      const res = presponseRecorder.socketResponse();
      S.agentMemoryApi.handleContext(req, res);
      req.send();
      await res.ended;
      assert.deepEqual(deliveryRows(rows).map((row) => row.details.outcome), ['selected'], 'nothing terminal yet');
      res.emit('finish');
      // A real ServerResponse can emit `error` after `finish`; with no listener Node THROWS
      // ERR_UNHANDLED_ERROR. The permanent sink keeps every late event a no-op.
      assert.doesNotThrow(() => { res.emit('close'); res.emit('error'); res.emit('error'); });
      assert.deepEqual(deliveryRows(rows).map((row) => [row.details.outcome, row.details.carrier_stage]),
        [['selected', 'selected'], ['delivered', 'http_finish']], 'finish wins, exactly once');
      assert.equal(rows.filter((row) => row.kind === S.agentMemoryApi.ATTEMPT_DIAGNOSTIC).length, 1, 'and no second attempt');
      // Exactly ONE permanent sink survives the settle, and no tracking listener is left behind.
      assert.equal(res.listenerCount('error'), 1);
      assert.equal(res.listenerCount('finish'), 0);
      assert.equal(res.listenerCount('close'), 0);
    });
  });

  // MOVED here verbatim from init/02.js so the entry stays inside the per-file cap; the
  // ingress notice path is the SECOND carrier, and it must observe the same one-verdict discipline.
  test('ingress: the response lifecycle acknowledges delivery exactly once (finish beats close)', async () => {
    const rows = [];
    S.agentMemoryApi.configure({
      clock: presponseRecorder.fakeClock(),
      getSession: () => presponseRecorder.claudeSession(),
      getRepositoryIdentity: () => '/repo/ctm',
      recordSessionDiagnostic: (id, kind, details) => rows.push({ id, kind, details }),
      recall: () => ({ status: 'ok', prompt_context: 'c', included_ids: [] }),
    });
    S.ingressApi.configure(presponseRecorder.baseDeps({
      dbModule: { listTerminalWorkerSessionsSince: () => [], getWorkerSession: () => null, updateWorkerSession: () => true },
      telemetryReceiver: { ...presponseRecorder.baseDeps().telemetryReceiver, hookClaude: () => ({ matched: true }) },
      agentMemoryApi: S.agentMemoryApi,
    }));
    const run = async (prompt, prepare) => {
      const req = presponseRecorder.jsonRequest({ ctm_id: 'sess-1', session_id: 'prov-1', process_generation: 7, hook_event_name: 'UserPromptSubmit', memory_query: prompt }, S.bearer('tok'));
      const res = presponseRecorder.socketResponse();
      if (prepare) prepare(res);
      S.ingressApi.handleClaudeHook(req, res, new URL('http://localhost/hook/claude/start'));
      req.send();
      await S.flush();
      await S.flush();
      return res;
    };
    const outcomes = () => deliveryRows(rows).map((row) => row.details.outcome);
    await presponseRecorder.withRuntimeToken('tok', async () => {
      // The socket died before the notice was flushed, so `finish` never fires: only `close` could
      // settle this receipt, and waiting for it would strand it as permanently "selected".
      const closed = await run('first', (res) => { res.destroyed = true; });
      assert.equal(closed.body, '', 'nothing was written to a torn-down response');
      assert.equal(closed.listenerCount('finish'), 0, 'no listener waits for an event that already happened');
      assert.equal(closed.listenerCount('close'), 0);
      // A destroyed response is still a live EventEmitter, so the ONE permanent sink is
      // armed for it — and a late error after the settle is a no-op, not an unhandled one.
      assert.equal(closed.listenerCount('error'), 1, 'the one permanent error sink is still armed');
      assert.doesNotThrow(() => { closed.emit('error'); closed.emit('error'); });
      assert.deepEqual(outcomes(), ['selected', 'failed'], 'a response that closed before finishing never delivered');

      // The ordinary path: the notice is written and the response flushes, so `finish` is the delivery —
      // and a later close/error must not record a second, contradictory outcome.
      rows.length = 0;
      const delivered = await run('second');
      assert.equal(JSON.parse(delivered.body).notices.length, 1, 'the notice is written to the response');
      assert.deepEqual(outcomes(), ['selected'], 'nothing is terminal until the response finishes');
      delivered.emit('finish');
      assert.deepEqual(outcomes(), ['selected', 'delivered'], 'the flush is the delivery');
      delivered.emit('close');
      delivered.emit('error');
      // Repeated late errors after the settle are safe no-ops, and the
      // permanent sink is the ONE listener that outlives them.
      delivered.emit('error');
      await S.flush();
      assert.deepEqual(outcomes(), ['selected', 'delivered'], 'finish wins and no second outcome is recorded');
      assert.equal(delivered.listenerCount('error'), 1, 'exactly one permanent sink survives the settle');

      // A close or error arriving FIRST is the ONLY terminal event — `failed`, own stage.
      for (const [evt, stage] of [['close', 'http_closed'], ['error', 'http_error']]) {
        rows.length = 0;
        const died = await run(evt);
        died.emit(evt);
        assert.deepEqual(deliveryRows(rows).map((r) => [r.details.outcome, r.details.carrier_stage]),
          [['selected', 'selected'], ['failed', stage]], evt);
      }
    });
  });

  // The PRODUCER-side wrapper refusal, end to end through the real
  // route. `packages/agent/lib/agent-memory-tools.js` answers a caller it cannot resolve with
  // `{status:'refused',reason:'caller_unresolved'}` — an already-content-free envelope — and the whole
  // point of the shared vocabulary is that this exact reason survives the producer/consumer seam instead
  // of being flattened to `malformed`. HTTP 403 with a flat `ok:false` body is the EXISTING identity
  // refusal semantics (the route's own refusal shape is unchanged); what this test pins is that the
  // reason, the missing receipt and the attempt record all agree.
  test('API: a known tool-layer wrapper refusal is 403/refused with its exact reason, no receipt and no delivery', async () => {
    const rows = [];
    S.agentMemoryApi.configure({
      clock: presponseRecorder.fakeClock(),
      getSession: () => presponseRecorder.claudeSession(),
      getRepositoryIdentity: () => '/repo/ctm',
      recordSessionDiagnostic: (id, kind, details) => rows.push({ id, kind, details }),
      // The recall TOOL's own refusal envelope, exactly as the producer emits it.
      recall: () => ({ status: 'refused', reason: 'caller_unresolved' }),
    });
    await presponseRecorder.withRuntimeToken('tok', async () => {
      const req = presponseRecorder.jsonRequest({
        ctm_session_id: 'sess-1', provider_session_id: 'prov-1', process_generation: 7, client: 'claude', prompt: 'PRIVATE-PROMPT-TEXT',
      }, S.bearer('tok'));
      const res = presponseRecorder.responseRecorder();
      S.agentMemoryApi.handleContext(req, res);
      req.send();
      await res.ended;
      const body = JSON.parse(res.body);
      assert.equal(res.status, 403, 'an identity refusal is HTTP 403, unchanged');
      assert.equal(body.ok, false);
      assert.equal(body.status, 'refused');
      assert.equal(body.reason, 'caller_unresolved', 'the wrapper reason crosses EXACTLY, never flattened');
      assert.equal(body.context, '');
      assert.deepEqual(body.included_ids, []);
      assert.equal(body.receipt_id, null, 'a wrapper refusal never mints a selection receipt');
      // No receipt means NO delivery observation at all — not a `selected` stranded on nothing.
      assert.deepEqual(deliveryRows(rows), []);
      // …while the attempt lane still records the ONE invocation, with the same exact reason as evidence.
      const attempts = rows.filter((row) => row.kind === S.agentMemoryApi.ATTEMPT_DIAGNOSTIC);
      assert.equal(attempts.length, 1, 'one attempt for the one proved invocation');
      assert.equal(attempts[0].id, 'sess-1');
      assert.equal(attempts[0].details.status, 'refused');
      assert.equal(attempts[0].details.reason, 'caller_unresolved');
      assert.deepEqual(attempts[0].details.backend_codes, ['caller_unresolved']);
      assert.equal(attempts[0].details.receipt_id, null);
      assert.equal(attempts[0].details.included, 0);
      assert.equal(JSON.stringify(rows).includes('PRIVATE'), false, 'the query is never written into a diagnostic');
    });
  });
}

module.exports = { registerDeliveryContracts };
