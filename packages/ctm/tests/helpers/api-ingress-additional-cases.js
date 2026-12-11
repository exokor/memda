'use strict';

// The bounded attempt diagnostics and the
// preserved observation, relocated out of init/01.js so that split entry stays inside its per-file
// cap. The SHARED closed vocabularies are required from their single owners here, not in the entry.
const { TOOL_RECALL_REASONS, SOURCE_INTEGRITY_OMISSION_REASONS } = require('@memda/shared/agent-memory-contract');
const { DELIVERY_CARRIER_STAGES } = require('@memda/shared/agent-memory-delivery-contract');

// Register synchronously at the caller's original point, preserving suite and hook scope.
function registerIngressAttemptDiagnosticCases({ S, test, assert, presponseRecorder, monotonicSequence, assertAttemptShape }) {
  // ── (schema 2): bounded attempt diagnostics and the preserved observation ─────────
  test('the attempt envelope reports schema 4 and carries the backend observation', async () => {
    // Raised to 4: the attempt STATUS
    // vocabulary now also admits `skipped` (a harness/machine turn the CTM turn gate did not recall).
    assert.equal(S.agentMemoryApi.ATTEMPT_SCHEMA_VERSION, 4, 'the loaded writer reports its real schema');
    const attempts = [];
    const broker = S.brokerModule.createAgentMemoryBroker({
      clock: presponseRecorder.fakeClock(),
      monotonicNow: monotonicSequence([2000, 2007]),
      resolveSession: async () => presponseRecorder.identity(),
      recordAttempt: (record) => attempts.push(record),
      // A DEGRADED domain answer with the observation attached: the reason evidence must survive
      // instead of collapsing to a bare `recall_degraded` with no counts.
      recall: () => ({
        status: 'degraded',
        prompt_context: '',
        included_ids: [],
        diagnostics: [{ code: 'candidate_window_exhausted', scan_limit: 50 }],
        observation: {
          selected: 0,
          scanned: 50,
          omitted: 50,
          scan_limit: 50,
          window_exhausted: true,
          omission_counts: { legacy_capture_unverified: 3, stale_evidence: 1 },
        },
      }),
    });
    const result = await broker.prepare(presponseRecorder.claim());
    assert.equal(result.status, 'degraded');
    assert.equal(result.reason, 'recall_degraded', 'the caller-facing reason is unchanged');
    assert.equal(attempts.length, 1);
    assertAttemptShape(attempts[0], 'degraded-with-observation');
    assert.deepEqual(attempts[0].observation, {
      selected: 0, scanned: 50, omitted: 50, scan_limit: 50, window_exhausted: true,
      omission_counts: { legacy_capture_unverified: 3, stale_evidence: 1 },
    });
    assert.equal(attempts[0].elapsed_ms, 7, 'the injected monotonic source supplies the elapsed time');
    assert.deepEqual(attempts[0].backend_codes, ['candidate_window_exhausted']);
    // The caller-facing result is EXACTLY the documented envelope: the internal observation/backend
    // lanes never leak outward, on this branch or any other.
    assert.deepEqual(Object.keys(result).sort(),
      ['context', 'included_ids', 'reason', 'receipt_id', 'status'], 'no internal lane leaks outward');

    // Every LATER refusal branch (shape/size/id checks) must keep the SAME already-sanitized
    // observation and backend_codes in the internal attempt record, and still emit only that same
    // five-key caller-facing envelope.
    const boundedObservation = {
      selected: 1, scanned: 2, omitted: 1, scan_limit: 50, window_exhausted: true,
      omission_counts: { stale_evidence: 1 },
    };
    const typedDiagnostics = [{ code: 'candidate_window_exhausted' }, { code: 'search_unavailable' }];
    const laterRefusals = [
      ['a non-string prompt_context', { status: 'ok', prompt_context: 7, included_ids: [] }, 'malformed'],
      ['oversized rendered text', { status: 'ok', prompt_context: 'x'.repeat(S.brokerModule.MAX_CONTEXT_CHARS + 1), included_ids: [] }, 'oversize'],
      ['an oversized ID list', { status: 'ok', prompt_context: 'c', included_ids: new Array(S.brokerModule.MAX_INCLUDED_IDS + 1).fill('m') }, 'oversize'],
      ['a bad ID', { status: 'ok', prompt_context: 'c', included_ids: ['m', 'i'.repeat(S.brokerModule.MAX_ID_CHARS + 1)] }, 'malformed'],
    ];
    for (const [name, payload, reason] of laterRefusals) {
      const seen = [];
      const rejectingBroker = S.brokerModule.createAgentMemoryBroker({
        clock: presponseRecorder.fakeClock(),
        monotonicNow: monotonicSequence([5000, 5000]),
        resolveSession: async () => presponseRecorder.identity(),
        recordAttempt: (record) => seen.push(record),
        recall: () => ({ ...payload, observation: boundedObservation, diagnostics: typedDiagnostics }),
      });
      const rejected = await rejectingBroker.prepare(presponseRecorder.claim());
      assert.equal(rejected.status, 'degraded', name);
      assert.equal(rejected.reason, reason, name);
      assert.deepEqual(Object.keys(rejected).sort(),
        ['context', 'included_ids', 'reason', 'receipt_id', 'status'], `${name}: no internal lane leaks outward`);
      assert.equal(seen.length, 1, name);
      assertAttemptShape(seen[0], name);
      assert.deepEqual(seen[0].observation, boundedObservation, `${name}: the bounded observation is retained`);
      assert.deepEqual(seen[0].backend_codes, ['candidate_window_exhausted', 'search_unavailable'],
        `${name}: the bounded backend codes are retained`);
    }
  });

  test('the observation is bounded by a CLOSED code allowlist — no arbitrary key can escape', () => {
    const api = S.agentMemoryApi;
    const bounded = api.boundedAttemptObservation({
      selected: 9999,
      scanned: 10 ** 9,
      omitted: 60,
      window_exhausted: 'yes',
      omission_counts: {
        legacy_capture_unverified: 3,
        // Every one of these is a plausible snake_case token or a real private key, and NOTHING here
        // may become a metric key: only the closed producer vocabulary survives.
        source_private: 2,
        'note-id-4f9a1c': 5,
        '/abs/private/path': 2,
        'has spaces': 1,
        uppercase: 7,
        private_note_marker: 4,
        session_private_marker: 6,
        provider_token_fixture: 8,
        source_notes: 1,
        source_priv: 1,
        private: 1,
        not_really_a_code: 9,
        stale_evidence: 'not-a-number',
        source_unavailable: 10 ** 6,
      },
    });
    assert.deepEqual(bounded, {
      selected: 10,
      scanned: 50,
      omitted: 50,
      // Only codes from the producer's own closed vocabulary (its 40-literal base plus the 3 shared
      // source-integrity codes) survive; each count is clamped and a non-numeric value is dropped (not
      // coerced).
      omission_counts: { legacy_capture_unverified: 3, source_private: 2, source_unavailable: 50 },
    });
    assert.equal('window_exhausted' in bounded, false, 'an invalid boolean is omitted, never defaulted false');
    assert.equal(JSON.stringify(bounded).includes('private_note_marker'), false);
    assert.equal(JSON.stringify(bounded).includes('provider_token_fixture'), false);
    assert.equal(api.boundedAttemptObservation(null), null);
    assert.equal(api.boundedAttemptObservation([1, 2, 3]), null);
    // HONEST UNKNOWN: nothing known (including a bare `{}`) is null, never an invented zero set.
    assert.equal(api.boundedAttemptObservation({}), null);
    assert.equal(api.boundedAttemptObservation({ unknown_field: 1, other: 'x' }), null);
    // A PARTIAL observation keeps ONLY the known-and-valid fields — an absent/invalid field is omitted,
    // never defaulted to 0/false; a real 0/false is preserved as measured.
    assert.deepEqual(api.boundedAttemptObservation({ selected: 0 }), { selected: 0 });
    assert.deepEqual(api.boundedAttemptObservation({ omitted: -4 }), null, 'a negative count is not known');
    assert.deepEqual(api.boundedAttemptObservation({ window_exhausted: false }), { window_exhausted: false });
    assert.deepEqual(api.boundedAttemptObservation({ window_exhausted: 'yes' }), null);
    assert.deepEqual(api.boundedAttemptObservation({ scan_limit: 0 }), { scan_limit: 0 });
    assert.equal(api.boundedAttemptObservation({ selected: '20' }), null, 'a string is not a known count');
    // elapsed_ms: null when unknown, 0 is a REAL zero, finite non-negative values clamp to 15 minutes.
    assert.equal(api.boundedAttemptElapsed(10 ** 12), 900000, 'elapsed_ms is capped at 15 minutes');
    assert.equal(api.boundedAttemptElapsed(0), 0, 'an actual zero is a known value');
    assert.equal(api.boundedAttemptElapsed(Number.NaN), null);
    assert.equal(api.boundedAttemptElapsed(-5), null);
    assert.equal(api.boundedAttemptElapsed('nonsense'), null);
    assert.equal(api.boundedAttemptElapsed(undefined), null);
  });

  // The ONE normalizer owner is the broker module, and it exposes the closed backend
  // reason-code vocabulary beside the observation. An unknown code is dropped even when it looks like a
  // plausible code, and only `code` is ever read from a diagnostic object.
  test('the broker owns the closed observation/backend-code vocabulary', () => {
    const broker = S.brokerModule;
    // The producer's own vocabulary is a FIXED base of 40 literals; the fix unions the three
    // shared source-integrity omission codes in, so the closed list is `40 + SOURCE_INTEGRITY_OMISSION_REASONS.length`.
    assert.equal(broker.OMISSION_CODES.length, 40 + SOURCE_INTEGRITY_OMISSION_REASONS.length,
      'the producer omission vocabulary is the fixed 40-literal base plus the shared source-integrity codes');
    for (const code of SOURCE_INTEGRITY_OMISSION_REASONS) {
      assert.ok(broker.OMISSION_CODES.includes(code), code);
    }
    // The producer codes UNIONED with the shared tool-layer reason vocabulary
    // (TOOL_RECALL_REASONS, now eleven literals after `machine_turn` and `planner_declined` were added)…
    assert.equal(broker.BACKEND_DIAGNOSTIC_CODES.length, 19);
    // …and the cap stays DERIVED from the two closed lists (43 + 19), never hand-maintained.
    assert.equal(broker.MAX_BACKEND_CODES, broker.OMISSION_CODES.length + broker.BACKEND_DIAGNOSTIC_CODES.length);
    for (const code of TOOL_RECALL_REASONS) assert.ok(broker.BACKEND_DIAGNOSTIC_CODES.includes(code), code);
    assert.equal(broker.boundedObservation({}), null);
    assert.equal(broker.boundedObservation(null), null);
    assert.deepEqual(broker.boundedObservation({ scanned: 50, window_exhausted: true }), { scanned: 50, window_exhausted: true });
    // Adversarial wire payloads: a real private key, a regex-shaped marker and a note id all vanish.
    assert.deepEqual(broker.boundedBackendCodes([
      { code: 'search_unavailable' },
      { code: 'source_private' },
      { code: 'private_note_marker', note_id: 'note-abc', message: 'PRIVATE' },
      { code: 'provider_token_fixture' },
      { code: '' },
      'not-an-object',
      { code: 'search_unavailable' },
    ]), ['search_unavailable', 'source_private'], 'only closed-vocabulary codes survive, deduplicated');
    assert.deepEqual(broker.sanitizeBackendCodes(['candidate_window_exhausted', 'nope', 7, null]), ['candidate_window_exhausted']);
    // The cap is the vocabulary size: duplicates and padding cannot grow the list past 43 + 19 = 62.
    const padded = broker.sanitizeBackendCodes([...broker.OMISSION_CODES, ...broker.BACKEND_DIAGNOSTIC_CODES, 'omitted']);
    assert.equal(padded.length, broker.MAX_BACKEND_CODES);
    // The closed receipt-stage vocabulary is fixed, not merely "whatever the API passes".
    assert.deepEqual([...DELIVERY_CARRIER_STAGES], ['selected', 'http_finish', 'http_closed', 'http_error', 'pre_handoff_teardown', 'unobservable_handoff']);
  });

  // ── The TOOL LAYER's own content-free failure envelope
  // (packages/agent/lib/agent-memory-tools.js#_failure) is a legitimate answer, not a malformed payload. ─────
  test('broker: known tool-layer wrapper reasons survive; unknown ones can mint nothing', () => {
    const { normalizeRecallPayload } = S.brokerModule;
    assert.equal(TOOL_RECALL_REASONS.length, 11, 'the shared tool-layer vocabulary is eleven literals');
    for (const reason of TOOL_RECALL_REASONS) {
      const refused = normalizeRecallPayload({ status: 'refused', reason, prompt_context: 'LEAKED', included_ids: ['LEAKED'], observation: { scanned: 9999 } });
      assert.deepEqual([refused.status, refused.reason, refused.backend_codes, refused.context, refused.included_ids, refused.receipt_id],
        ['refused', reason, [reason], '', [], null], `${reason}: nothing was selected, and the reason is the evidence`);
      assert.deepEqual(refused.observation, { scanned: 50 }, `${reason}: re-bounded, never re-invented`);
      const degradedPayload = normalizeRecallPayload({ status: 'degraded', reason, diagnostics: [{ code: reason }, { code: 'search_unavailable' }] });
      assert.deepEqual([degradedPayload.status, degradedPayload.reason, degradedPayload.backend_codes],
        ['degraded', reason, [reason, 'search_unavailable']], `${reason}: deduplicated, reason first`);
    }
    for (const evil of ['PRIVATE-NOTE-MARKER provider_token_fixture /abs/private/path', 'http_503', 'caller_unresolved ', 7, null, {}]) {
      assert.deepEqual(normalizeRecallPayload({ status: 'refused', reason: evil }),
        { status: 'degraded', context: '', included_ids: [], receipt_id: null, reason: 'malformed', observation: null, backend_codes: [] }, JSON.stringify(evil));
      assert.deepEqual(normalizeRecallPayload({ status: 'degraded', reason: evil, diagnostics: [{ code: 'provider_token_fixture' }] }).backend_codes, [], JSON.stringify(evil));
    }
    for (const shape of [null, [], 'refused', { status: 'weird', reason: 'caller_unresolved' }]) assert.equal(normalizeRecallPayload(shape).reason, 'malformed');
  });

  test('broker/API: a refused tool wrapper mints NO receipt and records exactly ONE attempt', async () => {
    const deliveries = [];
    const attempts = [];
    const result = await S.brokerModule.createAgentMemoryBroker({
      clock: presponseRecorder.fakeClock(), monotonicNow: monotonicSequence([8000, 8004]),
      resolveSession: async () => presponseRecorder.identity(),
      recordDelivery: (record) => deliveries.push(record), recordAttempt: (record) => attempts.push(record),
      // The REAL packages/agent/lib/agent-memory-tools.js envelope for a caller that cannot be resolved.
      recall: () => ({ status: 'refused', reason: 'caller_unresolved', notes: [], prompt_context: '', included_ids: [], omitted_count: 0, sources: { count: 0, source_ids: [], stale: 0 }, diagnostics: [{ code: 'caller_unresolved' }] }),
    }).prepare(presponseRecorder.claim());
    assert.deepEqual(result, { status: 'refused', context: '', included_ids: [], receipt_id: null, reason: 'caller_unresolved' });
    assert.deepEqual(deliveries, [], 'a refusal selected nothing, so no delivery observation exists at all');
    assert.deepEqual(attempts.map((a) => [a.status, a.reason, a.receipt_id, a.backend_codes]), [['refused', 'caller_unresolved', null, ['caller_unresolved']]]);
  });
}

module.exports = { registerIngressAttemptDiagnosticCases };
