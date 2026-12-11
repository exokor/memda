'use strict';

// Register synchronously at the caller's original point, preserving suite and hook scope.
function registerModelScanProofCases({ S, assert, fs, codexOwner, line, write }) {
  S.test('proof transitions: a prior unfinished append lane may not simply be dropped', () => {
    const scanCheckpoint = require('../../lib/coding-session-model-scan-checkpoint');
    const file = write('rollout-drop.jsonl', line({ type: 'session_meta', payload: { id: 'thr-1' } })
      + line({ type: 'turn_context', timestamp: '2026-01-01T00:00:05.000Z', payload: { turn_id: 't1', model: 'gpt-5-codex' } }));
    // ACK the small base file FIRST, so the heavy tail below is a real APPEND interval rather than history.
    const first = S.modelScan.scanNativeModelEvidence({ owner: codexOwner, agentType: 'codex', file, resumeId: 'thr-1' });
    assert.ok(first.checkpoint, 'precondition: the base file was acknowledged');
    let tail = '';
    // ~12 MiB of bounded valid noise: the append interval cannot finish in one or two ticks, so the
    // preconditions below are structural rather than lucky.
    for (let i = 0; i < 3000; i += 1) tail += line({ type: 'event_msg', timestamp: '2026-01-01T00:01:00.000Z', payload: { type: 'agent_message', message: 'w'.repeat(4000) } });
    fs.appendFileSync(file, tail);
    const partial = S.modelScan.scanNativeModelEvidence({ owner: codexOwner, agentType: 'codex', file, resumeId: 'thr-1', checkpoint: first.checkpoint });
    assert.ok(partial.checkpoint, 'the append page publishes a checkpoint');
    assert.ok(partial.checkpoint.append && partial.checkpoint.append.done === false,
      `precondition: the captured append interval is genuinely UNFINISHED (${JSON.stringify(partial.checkpoint.append && partial.checkpoint.append.done)})`);
    assert.equal(partial.checkpoint.acceptedEnd, first.checkpoint.acceptedEnd,
      'precondition: an unfinished interval does not advance the accepted endpoint');
    // The mutant is built from the ACTUAL NEXT legitimate checkpoint, so every unrelated relation stays
    // exactly as production produced it; only the dropped lane is mutated.
    const nextLegit = S.modelScan.scanNativeModelEvidence({ owner: codexOwner, agentType: 'codex', file, resumeId: 'thr-1', checkpoint: partial.checkpoint });
    assert.ok(nextLegit.checkpoint, 'the following legitimate page publishes a checkpoint');
    assert.ok(nextLegit.checkpoint.append && nextLegit.checkpoint.append.done === false,
      'precondition: the following legitimate page still carries the UNFINISHED lane');
    /*
     * gen15 rule 4: the mutant is the PRIVATE PRIOR (the unfinished cp) with only the lane dropped and the
     * revision advanced to the ACTUAL next revision. Starting from the already-completed successor and
     * rewinding its endpoint produced a shape that was invalid for unrelated reasons.
     */
    const forged = JSON.parse(JSON.stringify(partial.checkpoint));
    forged.append = null;                     // the prior lane is still unfinished: this may not vanish
    forged.nextLane = 'history';              // acceptedEnd / proof / source are preserved verbatim
    forged.revision = nextLegit.checkpoint.revision;
    assert.ok(scanCheckpoint.normalizeModelScanCheckpoint(forged, codexOwner),
      'the STANDALONE validator accepts the forged shape (so only the relation can refuse it)');
    assert.equal(scanCheckpoint.normalizeModelScanCheckpointTransition(partial.checkpoint, forged), null,
      'an unfinished prior append lane cannot be dropped by a non-reset transition');
    // POSITIVE control: once the lane is COMPLETE, a follow-up with no append lane is a legitimate continuation.
    const completed = JSON.parse(JSON.stringify(nextLegit.checkpoint));
    completed.append.done = true;
    completed.append.searchBefore = completed.append.low;
    completed.append.rightEnd = completed.append.low;
    completed.acceptedEnd = completed.append.high;
    // gen17 rule 2: the fixture must advance the revision itself -- the strict revision guard is a real
    // contract, not something to relax for a fixture.
    completed.revision = nextLegit.checkpoint.revision + 1;
    assert.ok(scanCheckpoint.normalizeModelScanCheckpoint(completed, codexOwner), 'the completed-lane shape is valid');
    assert.ok(scanCheckpoint.normalizeModelScanCheckpointTransition(nextLegit.checkpoint, completed),
      'completing the lane is a legitimate transition');
    const afterCompletion = JSON.parse(JSON.stringify(completed));
    afterCompletion.append = null;
    afterCompletion.nextLane = 'history';
    afterCompletion.revision = completed.revision + 1;
    assert.ok(scanCheckpoint.normalizeModelScanCheckpoint(afterCompletion, codexOwner), 'the no-lane shape is valid');
    assert.ok(scanCheckpoint.normalizeModelScanCheckpointTransition(completed, afterCompletion),
      'a COMPLETED prior lane may legitimately be followed by no lane');
  });

  /*
   * gen10 permanent transition controls: the
   * VALIDATOR must reject a proof that jumps across an earlier unparsed gap, and must accept the two
   * legitimate advances (a clean append interval, and the null-partial bootstrap for a context that lies
   * inside an accepted lane). The scenarios run the REAL scanner, so the checkpoints under test are the
   * ones production produces.
   */
  S.test('proof transitions: a jump across a recorded gap is rejected, clean advances are accepted', () => {
    // gen11 rule 1: the transition validator is exported by the PURE checkpoint module -- the scanner
    // re-exports only normalizeModelScanCheckpoint, and no production export is added just for a test.
    const scanCheckpoint = require('../../lib/coding-session-model-scan-checkpoint');
    const probeOwner = Object.freeze({ ctmSessionId: 'ctm-probe', agentType: 'codex', providerSessionId: 'thr-probe', processGeneration: 0 });
    const probeLine = (value) => `${JSON.stringify(value)}\n`;
    const head = probeLine({ type: 'session_meta', payload: { id: probeOwner.providerSessionId } })
      + probeLine({ type: 'event_msg', timestamp: '2026-01-01T00:00:00Z', payload: { type: 'thread_settings_applied', thread_id: probeOwner.providerSessionId, thread_settings: { model: 'gpt-5-codex', reasoning_effort: 'high' } } })
      + probeLine({ type: 'turn_context', timestamp: '2026-01-01T00:00:01Z', payload: { turn_id: 't1', model: 'gpt-5-codex', effort: 'high' } });
    const terminalLine = probeLine({ type: 'event_msg', timestamp: '2026-01-01T00:00:03Z', payload: { type: 'task_complete', turn_id: 't1' } });
    const runScenario = (name, middle) => {
      const file = write(`${name}.jsonl`, name === 'initial-clean' ? head + middle : head);
      const pages = [];
      let checkpoint = null;
      const steps = name === 'initial-clean' ? ['', terminalLine] : ['', middle, terminalLine];
      for (const text of steps) {
        if (text) fs.appendFileSync(file, text);
        const result = S.modelScan.scanNativeModelEvidence({ owner: probeOwner, agentType: 'codex', file, resumeId: probeOwner.providerSessionId,
          wantTurnContext: true, ...(checkpoint ? { checkpoint } : {}) });
        assert.ok(result.checkpoint, `${name}: a checkpoint is produced`);
        checkpoint = result.checkpoint;
        pages.push({ result, checkpoint });
      }
      return pages;
    };
    const clean = runScenario('clean', probeLine({ type: 'event_msg', payload: { type: 'agent_message', message: 'work' } }));
    const initialClean = runScenario('initial-clean', probeLine({ type: 'event_msg', payload: { type: 'agent_message', message: 'work' } }));
    const gapped = runScenario('gap', '{malformed\n');

    // Behavioural preconditions: clean advance completes, the initial clean suffix completes, a gap refuses.
    assert.equal(clean[2].result.observations.some((fact) => fact.kind === 'completed-turn'), true,
      'a clean intervening append permits the completion');
    assert.equal(initialClean[1].result.observations.some((fact) => fact.kind === 'completed-turn'), true,
      'a clean initial suffix permits the completion');
    assert.equal(gapped[2].result.observations.some((fact) => fact.kind === 'completed-turn'), false,
      'an unparsed intervening append refuses the completion');
    assert.equal(gapped[2].checkpoint.evidence.latestContext.clearThrough, gapped[1].checkpoint.evidence.latestContext.clearThrough,
      'the gap stops the proof where it was (it never advances across unparsed bytes)');

    // POSITIVE CONTROLS: every real page pair is a legitimate transition.
    assert.ok(scanCheckpoint.normalizeModelScanCheckpointTransition(clean[0].checkpoint, clean[1].checkpoint),
      'a clean append advance is accepted');
    assert.ok(scanCheckpoint.normalizeModelScanCheckpointTransition(clean[1].checkpoint, clean[2].checkpoint),
      'the completing clean append advance is accepted');
    assert.ok(scanCheckpoint.normalizeModelScanCheckpointTransition(initialClean[0].checkpoint, initialClean[1].checkpoint),
      'the initial clean-suffix advance is accepted');
    assert.ok(scanCheckpoint.normalizeModelScanCheckpointTransition(gapped[0].checkpoint, gapped[1].checkpoint),
      'the gapped page itself is a legitimate continuation (it simply refuses the PROOF advance)');

    // NEGATIVE: the SAME context with its proof forged to the new accepted endpoint, jumping the gap.
    const forged = JSON.parse(JSON.stringify(gapped[2].checkpoint));
    forged.evidence.latestContext.clearThrough = forged.acceptedEnd;
    assert.ok(scanCheckpoint.normalizeModelScanCheckpoint(forged, probeOwner), 'the forged checkpoint is shape-valid');
    assert.equal(scanCheckpoint.normalizeModelScanCheckpointTransition(gapped[1].checkpoint, forged), null,
      'a proof jumping across an earlier unparsed gap is rejected');
  });

  /*
   * permanent diagnostic: the durable proof must advance over
   * every ACCEPTED CLEAN interval even when no terminal exists, and a gap must stop it. Without the
   * pre-join advancement the bridge never reaches the captured interval, so a completion appended later is
   * never paired.
   */
  S.test('codex: the bridge proof advances over clean appends with no terminal, and a gap stops it', () => {
    const codexScan = (extra = {}) => S.modelScan.scanNativeModelEvidence({ owner: codexOwner, agentType: 'codex', file, resumeId: 'thr-1', ...extra });
    const inert = (at) => line({ type: 'event_msg', timestamp: at, payload: { type: 'agent_message', message: 'noise' } });
    const file = write('rollout-clean.jsonl', line({ type: 'session_meta', payload: { id: 'thr-1' } })
      + line({ type: 'turn_context', timestamp: '2026-01-01T00:00:05.000Z', payload: { turn_id: 't1', model: 'gpt-5-codex' } }));
    const pages = [codexScan()];
    assert.equal(pages[0].checkpoint.evidence.latestContext.outcome, 'pending', 'precondition: no terminal yet');
    for (const at of ['2026-01-01T00:01:00.000Z', '2026-01-01T00:02:00.000Z']) {
      fs.appendFileSync(file, inert(at));
      pages.push(codexScan({ checkpoint: pages[pages.length - 1].checkpoint }));
    }
    const proofs = pages.map((page) => page.checkpoint.evidence.latestContext.clearThrough);
    const accepted = pages.map((page) => page.checkpoint.acceptedEnd);
    assert.ok(proofs.every((value) => value !== null), `every clean page certifies a prefix (${JSON.stringify(proofs)})`);
    assert.ok(proofs[1] >= accepted[0], 'the first clean append extends the proof over the interval it accepted');
    assert.ok(proofs[2] >= accepted[1], 'the second clean append extends it again');
    assert.equal(proofs[2], accepted[2], 'the proof reaches the newest accepted endpoint');
    // ...and a completion appended AFTER those clean intervals is paired through that proof.
    fs.appendFileSync(file, line({ type: 'event_msg', timestamp: '2026-01-01T00:03:00.000Z', payload: { type: 'task_complete', turn_id: 't1' } }));
    const settled = codexScan({ checkpoint: pages[2].checkpoint });
    const completed = settled.observations.find((fact) => fact.kind === 'completed-turn');
    assert.ok(completed, 'the clean-interval proof carries a later completion');
    assert.equal(completed.sourceRevision, 't1');
    // INITIAL CLEAN SUFFIX: a file whose context is followed by a clean inert record must certify that
    // suffix at delivery, so the first later append is already adjacent and its completion pairs.
    const initial = write('rollout-initial-clean.jsonl', line({ type: 'session_meta', payload: { id: 'thr-1' } })
      + line({ type: 'turn_context', timestamp: '2026-01-01T00:00:05.000Z', payload: { turn_id: 't1', model: 'gpt-5-codex' } })
      + inert('2026-01-01T00:00:06.000Z'));
    const initialFirst = S.modelScan.scanNativeModelEvidence({ owner: codexOwner, agentType: 'codex', file: initial, resumeId: 'thr-1' });
    assert.equal(initialFirst.checkpoint.evidence.latestContext.clearThrough, initialFirst.checkpoint.acceptedEnd,
      'the initial clean suffix is certified at delivery');
    fs.appendFileSync(initial, line({ type: 'event_msg', timestamp: '2026-01-01T00:07:00.000Z', payload: { type: 'task_complete', turn_id: 't1' } }));
    const initialSettled = S.modelScan.scanNativeModelEvidence({ owner: codexOwner, agentType: 'codex', file: initial, resumeId: 'thr-1', checkpoint: initialFirst.checkpoint });
    assert.ok(initialSettled.observations.find((fact) => fact.kind === 'completed-turn'),
      'a completion appended after the initial clean suffix is paired');

    // GAP CONTROL: the same shape, but the first append holds an unparsed record, must NOT pair.
    const gapped = write('rollout-gap.jsonl', line({ type: 'session_meta', payload: { id: 'thr-1' } })
      + line({ type: 'turn_context', timestamp: '2026-01-01T00:00:05.000Z', payload: { turn_id: 't1', model: 'gpt-5-codex' } }));
    const gapPages = [S.modelScan.scanNativeModelEvidence({ owner: codexOwner, agentType: 'codex', file: gapped, resumeId: 'thr-1' })];
    fs.appendFileSync(gapped, '{ not json\n');
    gapPages.push(S.modelScan.scanNativeModelEvidence({ owner: codexOwner, agentType: 'codex', file: gapped, resumeId: 'thr-1', checkpoint: gapPages[0].checkpoint }));
    fs.appendFileSync(gapped, line({ type: 'event_msg', timestamp: '2026-01-01T00:02:00.000Z', payload: { type: 'task_complete', turn_id: 't1' } }));
    const refused = S.modelScan.scanNativeModelEvidence({ owner: codexOwner, agentType: 'codex', file: gapped, resumeId: 'thr-1', checkpoint: gapPages[1].checkpoint });
    assert.equal(refused.observations.some((fact) => fact.kind === 'completed-turn'), false,
      'an unparsed would-be intervening context forbids the pairing');
  });
}

module.exports = { registerModelScanProofCases };
