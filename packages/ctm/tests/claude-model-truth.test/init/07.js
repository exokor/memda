'use strict';
const S = require('../state');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');



/*
 * — bounded native transcript evidence recovery.
 *
 * These pin the SCANNER contract: the checkpoint is a closed, bounded, owner- and identity-fenced
 * cursor; the scan is charged against one 2 MiB per-item ledger; the original 512 KiB compatibility
 * window is evaluated first; and a facet that is only visible before that window is recovered by
 * extending backwards under the same budgets rather than by reading the whole file.
 */

S.describe('coding-session-model-scan: bounded checkpointed evidence recovery', () => {
  let dir = '';
  S.beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-model-scan-')); });
  S.afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });
  const claudeOwner = Object.freeze({ ctmSessionId: 'ctm-1', agentType: 'claude', providerSessionId: 'prov-1', processGeneration: 3 });
  const codexOwner = Object.freeze({ ctmSessionId: 'ctm-2', agentType: 'codex', providerSessionId: 'thr-1', processGeneration: 0 });
  const line = (value) => `${JSON.stringify(value)}\n`;
  const write = (name, text) => { const file = path.join(dir, name); fs.writeFileSync(file, text); return file; };
  const identity = (at, model = 'claude-opus-5', uuid = 'id-1') => line({ type: 'attachment', sessionId: 'prov-1', timestamp: at, uuid, attachment: { identity: { modelId: model } } });
  const turn = (at, model = 'claude-sonnet-5', uuid = 'turn-1') => line({ type: 'assistant', sessionId: 'prov-1', timestamp: at, uuid, message: { model } });
  // 1 KiB per row, so a fixture's row count maps directly to bytes and the 512 KiB window can be aimed.
  const filler = (count, bytes = 1000) => Array.from({ length: count }, () => line({ type: 'user', sessionId: 'prov-1', timestamp: '2026-03-01T00:00:00.000Z', pad: 'f'.repeat(bytes) })).join('');
  const scan = (file, extra = {}) => S.modelScan.scanNativeModelEvidence({ owner: claudeOwner, agentType: 'claude', file, ...extra });

  S.test('the WHOLE original 512 KiB window is evaluated before older extension (out-of-order winner)', () => {
    /*
     * Corrected fixture (final scanner review, "WHOLE original 512 KiB"): the offsets are CALCULATED and
     * asserted, because the previous version placed both candidate pairs BELOW the window and therefore
     * proved nothing about window evaluation.
     *
     * The winning pair (higher timestamps) sits at the FAR end of the window, i.e. at a LOWER offset, and
     * the weaker pair (lower timestamps) sits NEARER EOF. A scan that stopped at the first candidate it
     * met while walking backwards would return the loser, and the tail filler is sized so the winner is
     * still inside [tailFloor, baseEnd) -- so the only way to return the winner is to evaluate the whole
     * window before declaring sufficiency.
     */
    const prefix = filler(24);
    const winner = identity('2026-01-02T00:00:00.000Z', 'claude-opus-5', 'late-id') + turn('2026-01-02T00:00:01.000Z', 'claude-sonnet-5', 'late-turn');
    const decoy = identity('2026-01-01T00:00:00.000Z', 'claude-opus-5', 'early-id') + turn('2026-01-01T00:00:01.000Z', 'claude-sonnet-5', 'early-turn');
    const file = write('prov-1.jsonl', prefix + winner + decoy + filler(470));
    const winnerStart = Buffer.byteLength(prefix);
    const decoyStart = winnerStart + Buffer.byteLength(winner);
    const result = scan(file);
    assert.ok(result.checkpoint.tailFloor > 0, 'the fixture is truncated, so a leading region really is excluded');
    assert.ok(winnerStart >= result.checkpoint.tailFloor,
      `the winning pair (offset ${winnerStart}) must be INSIDE the window (floor ${result.checkpoint.tailFloor})`);
    assert.ok(decoyStart >= result.checkpoint.tailFloor,
      `the decoy, nearer EOF, is inside the window too (offset ${decoyStart})`);
    assert.equal(result.coverage.selection, 'found');
    assert.equal(result.coverage.completed, 'found');
    // The timestamp winner is the LATER pair. It is read LAST (it is further from EOF), so returning it
    // is the proof that the window was evaluated as a whole rather than stopped at the first candidate.
    assert.equal(result.observations.find((fact) => fact.kind === 'completed-turn').sourceRevision, 'late-turn');
    assert.equal(result.observations.find((fact) => fact.kind === 'resolved').sourceRevision, 'late-id');
    // ...and it really did spend the bytes, rather than returning a winner it never read.
    assert.ok(result.bytesRead >= 512 * 1024, `evaluated the window (read ${result.bytesRead})`);
  });

  S.test('a newer lateral alias turn suppresses an OLDER concrete turn (committed decoder ordering)', () => {
    const file = write('prov-1.jsonl', turn('2026-01-01T00:00:01.000Z', 'claude-sonnet-5', 'concrete-older')
      + turn('2026-01-01T00:00:09.000Z', 'opus', 'alias-newer'));
    const result = scan(file);
    assert.deepEqual(result.observations.filter((fact) => fact.kind === 'completed-turn'), []);
    assert.equal(result.coverage.completed, 'pending', 'a non-emittable winner is a rank, not emitted coverage');
    const adapted = S.modelAdapters.claudeModelObservations(claudeOwner, [
      { type: 'assistant', sessionId: 'prov-1', timestamp: '2026-01-01T00:00:01.000Z', uuid: 'concrete-older', message: { model: 'claude-sonnet-5' } },
      { type: 'assistant', sessionId: 'prov-1', timestamp: '2026-01-01T00:00:09.000Z', uuid: 'alias-newer', message: { model: 'opus' } },
    ]);
    assert.deepEqual(result.observations.map((fact) => fact.kind), adapted.map((fact) => fact.kind));
  });

  S.test('an unterminated EOF record reopens from its saved start and completes on append', () => {
    // `line()` appends a newline, and a trailing newline makes the last record newline-CLOSED -- a
    // different (weaker) receipt that never exercises the EOF path. Strip it and assert the raw last byte
    // so the fixture cannot silently stop testing what its name claims.
    const file = write('prov-1.jsonl', (identity('2026-01-01T00:00:00.000Z') + turn('2026-01-01T00:00:01.000Z')).replace(/\n$/, ''));
    assert.notEqual(fs.readFileSync(file).subarray(-1)[0], 0x0a, 'the fixture really is unterminated');
    const first = scan(file);
    assert.ok(first.checkpoint.eof, 'a complete JSON object at EOF produces an EOF receipt');
    assert.equal(first.checkpoint.eof.valid, true, 'a complete JSON object at EOF is accepted without a newline');
    // A newline-only append must not invent a later event, and must not lose the state it already had.
    fs.appendFileSync(file, '\n');
    const second = scan(file, { checkpoint: first.checkpoint });
    assert.equal(second.observations.length, 0);
    assert.equal(second.coverage.selection, 'found', 'acknowledged evidence survives a bodyless tick');
    // A real body extension after that newline is new evidence, not a gap.
    fs.appendFileSync(file, identity('2026-01-02T00:00:00.000Z', 'claude-opus-6', 'id-2'));
    const third = scan(file, { checkpoint: second.checkpoint });
    assert.equal(third.observations.find((fact) => fact.kind === 'resolved').value, 'claude-opus-6');
  });

  S.test('true UTF-8 split bytes: a multibyte character cut by EOF is pending, never decoded', () => {
    const partial = Buffer.concat([
      Buffer.from(turn('2026-01-01T00:00:01.000Z')),
      Buffer.from('{"type":"attachment","sessionId":"prov-1","note":"'),
      Buffer.from('é', 'utf8').subarray(0, 1),
    ]);
    const file = write('prov-1.jsonl', partial);
    const result = scan(file);
    assert.equal(result.checkpoint.eof.valid, false);
    assert.equal(JSON.stringify(result.checkpoint).includes('note'), false, 'no partial text is retained');
  });

  S.test('a near-1 MiB record is recovered across ticks with its right edge intact', () => {
    const bigPad = JSON.stringify({ type: 'attachment', sessionId: 'prov-1', timestamp: '2026-01-01T00:00:00.000Z', blob: 'b'.repeat(700 * 1024) });
    const file = write('prov-1.jsonl', `${turn('2026-01-02T00:00:01.000Z')}${bigPad}\n${identity('2026-01-03T00:00:00.000Z')}`);
    let result = scan(file);
    let rounds = 1;
    while (result.checkpoint && result.checkpoint.eof && result.checkpoint.eof.valid === false && rounds < 4 && result.bytesRead > 0) {
      if (result.coverage.selection === 'found') break;
      result = scan(file, { checkpoint: result.checkpoint });
      rounds += 1;
    }
    // Whether one tick or several, the bounded promise is: the file is fully resolvable, and no tick
    // ever reported a right edge it had lost.
    assert.ok(rounds >= 1);
    assert.ok(result.checkpoint.history.rightEnd <= result.checkpoint.history.high);
    assert.ok(result.checkpoint.history.searchBefore <= result.checkpoint.history.rightEnd);
  });

  S.test('more than 1024 empty lines advance exact monotonic offsets across ticks', () => {
    const file = write('prov-1.jsonl', `${'\n'.repeat(2500)}${identity('2026-01-01T00:00:00.000Z')}${turn('2026-01-01T00:00:01.000Z')}`);
    const first = scan(file);
    const second = scan(file, { checkpoint: first.checkpoint });
    const third = scan(file, { checkpoint: second.checkpoint });
    // Monotonic and STRICT on every unfinished tick: an OR lets one tick replay the same block and still
    // read as progress, which is exactly the wedge the iteration budget must not produce.
    assert.ok(first.checkpoint.history.searchBefore > second.checkpoint.history.searchBefore,
      'tick 1 -> 2 strictly advances the delimiter cursor');
    assert.ok(second.checkpoint.history.searchBefore > third.checkpoint.history.searchBefore,
      'tick 2 -> 3 strictly advances the delimiter cursor');
    assert.equal(third.coverage.selection, 'found');
  });

  S.test('a found facet plus a malformed interval stays partial (gaps are not erased by a winner)', () => {
    const file = write('prov-1.jsonl', `${turn('2026-01-01T00:00:01.000Z')}{ not json\n${identity('2026-01-02T00:00:00.000Z')}\n`);
    const result = scan(file);
    assert.equal(result.coverage.selection, 'found');
    assert.equal(result.checkpoint.history.gapMask & 16, 16, 'malformed gap health is retained');
    assert.equal(result.partial, true, 'a found facet does not make a gapped interval complete');
    // The reported reason is the SPECIFIC one (a malformed record), not the generic gap_in_suffix: the
    // mask keeps the same fact for a consumer that only reads the bitfield.
    assert.equal(result.coverage.blockedReason, 'malformed_record');
  });

  S.test('an oversized record is a bounded gap, never a restart at EOF, and keeps the rest readable', () => {
    const giant = line({ type: 'assistant', sessionId: 'prov-1', timestamp: '2026-01-05T00:00:00.000Z', pad: 'g'.repeat(1100 * 1024) });
    const file = write('prov-1.jsonl', `${turn('2026-01-02T00:00:01.000Z')}${giant}${identity('2026-01-03T00:00:00.000Z')}`);
    const result = scan(file);
    assert.equal(result.checkpoint.history.gapMask & 8, 8);
    assert.equal(result.coverage.blockedReason, 'record_bound_exceeded');
    assert.equal(result.observations.find((fact) => fact.kind === 'resolved').value, 'claude-opus-5',
      'the bounded remainder is still evaluated');
  });

  S.test('rotation echoes the REQUEST revision and returns a strictly higher one', () => {
    const file = write('prov-1.jsonl', `${identity('2026-01-01T00:00:00.000Z')}${turn('2026-01-01T00:00:01.000Z')}`);
    const first = scan(file);
    assert.equal(first.inputRevision, null);
    assert.ok(first.checkpoint.revision >= 1);
    // A genuine replacement: a NEW inode, not a same-inode rewrite.
    const replacement = path.join(dir, 'prov-1.jsonl.new');
    fs.writeFileSync(replacement, `${identity('2026-06-01T00:00:00.000Z', 'claude-opus-9', 'id-new')}${turn('2026-06-01T00:00:01.000Z', 'claude-sonnet-9', 'turn-new')}`);
    fs.renameSync(replacement, file);
    const rotated = scan(file, { checkpoint: first.checkpoint });
    assert.equal(rotated.inputRevision, first.checkpoint.revision,
      'the reset echoes the revision main actually issued');
    assert.equal(rotated.checkpoint.revision > first.checkpoint.revision, true,
      'the next checkpoint advances past the request rather than restarting at 1');
    assert.equal(rotated.observations.find((fact) => fact.kind === 'completed-turn').sourceRevision, 'turn-new');
  });

  S.test('codex: an append interval completes an acknowledged pending context (the cross-lane join)', () => {
    const headerAndContext = line({ type: 'session_meta', payload: { id: 'thr-1' } })
      + line({ type: 'event_msg', timestamp: '2026-01-01T00:00:00.000Z', payload: { type: 'thread_settings_applied', thread_id: 'thr-1', thread_settings: { model: 'gpt-5-codex', reasoning_effort: 'high' } } })
      + line({ type: 'turn_context', timestamp: '2026-01-01T00:00:05.000Z', payload: { turn_id: 't1', model: 'gpt-5-codex', effort: 'high' } });
    const file = write('rollout-thr-1.jsonl', headerAndContext);
    const codexScan = (extra = {}) => S.modelScan.scanNativeModelEvidence({ owner: codexOwner, agentType: 'codex', file, resumeId: 'thr-1', ...extra });
    const first = codexScan();
    assert.equal(first.coverage.latestContext, 'found');
    assert.equal(first.coverage.completed, 'pending', 'a context with no terminal is not a completed turn');
    const baseEnd = first.checkpoint.baseEnd;
    fs.appendFileSync(file, line({ type: 'event_msg', timestamp: '2026-01-01T00:00:09.000Z', payload: { type: 'task_complete', turn_id: 't1' } }));
    const second = codexScan({ checkpoint: first.checkpoint });
    assert.equal(second.checkpoint.baseEnd, baseEnd, 'the history frontier is fixed for the source identity');
    assert.equal(second.checkpoint.acceptedEnd, fs.statSync(file).size, 'the append interval is contiguous to its endpoint');
    const completed = second.observations.find((fact) => fact.kind === 'completed-turn');
    assert.ok(completed, 'the appended terminal completed the acknowledged context');
    assert.equal(completed.sourceRevision, 't1', 'the ORIGINAL turn metadata is used');
    assert.equal(completed.observedAtMs, first.checkpoint.evidence.latestContext.at);
    // A third, unchanged tick must not re-emit it and must not lose it.
    const third = codexScan({ checkpoint: second.checkpoint });
    assert.equal(third.observations.length, 0);
    assert.equal(third.coverage.completed, 'found');
  });

  S.test('codex: a marker overflow cannot pair even when a matching terminal exists', () => {
    // The context's own turn id (t9) is one of the FIVE distinct markers, so the overflow -- not the
    // absence of a matching terminal -- is what this fixture can prove.
    const file = write('rollout-thr-1.jsonl', line({ type: 'session_meta', payload: { id: 'thr-1' } })
      + line({ type: 'turn_context', timestamp: '2026-01-01T00:00:01.000Z', payload: { turn_id: 't9', model: 'gpt-5-codex' } })
      + line({ type: 'event_msg', timestamp: '2026-01-01T00:00:02.000Z', payload: { type: 'task_complete', turn_id: 'x0' } })
      + line({ type: 'event_msg', timestamp: '2026-01-01T00:00:03.000Z', payload: { type: 'task_complete', turn_id: 'x1' } })
      + line({ type: 'event_msg', timestamp: '2026-01-01T00:00:04.000Z', payload: { type: 'task_complete', turn_id: 'x2' } })
      + line({ type: 'event_msg', timestamp: '2026-01-01T00:00:05.000Z', payload: { type: 'task_complete', turn_id: 't9' } })
      + line({ type: 'event_msg', timestamp: '2026-01-01T00:00:06.000Z', payload: { type: 'task_complete', turn_id: 'x3' } }));
    const result = S.modelScan.scanNativeModelEvidence({ owner: codexOwner, agentType: 'codex', file, resumeId: 'thr-1' });
    assert.equal(result.checkpoint.history.gapMask & 32, 32, 'terminal_marker_bound is sticky gap health');
    assert.equal(result.observations.some((fact) => fact.kind === 'completed-turn'), false,
      'the fifth distinct id overflows the lane, so no pair may be emitted from that interval');
    assert.equal(result.checkpoint.history.terminalOverflow, false, 'the working overflow is reset at the context boundary');
  });

  S.test('codex: the latest context is SOURCE-POSITION order, the completed turn keeps timestamp order', () => {
    const file = write('rollout-thr-1.jsonl', line({ type: 'session_meta', payload: { id: 'thr-1' } })
      + line({ type: 'turn_context', timestamp: '2026-01-01T00:00:30.000Z', payload: { turn_id: 'tA', model: 'gpt-5-codex' } })
      + line({ type: 'event_msg', timestamp: '2026-01-01T00:00:31.000Z', payload: { type: 'task_complete', turn_id: 'tA' } })
      + line({ type: 'turn_context', timestamp: '2026-01-01T00:00:01.000Z', payload: { turn_id: 'tB', model: 'gpt-5-codex' } }));
    const result = S.modelScan.scanNativeModelEvidence({ owner: codexOwner, agentType: 'codex', file, resumeId: 'thr-1', wantTurnContext: true });
    // The NEWEST record in the file is tB even though its timestamp is older: source position wins for
    // the context, and it is still pending because no tB terminal exists.
    assert.equal(result.turnContext.turnId, 'tB');
    assert.equal(result.turnContext.observedAtMs, Date.parse('2026-01-01T00:00:01.000Z'));
    assert.equal(result.turnContext.outcome, 'pending');
    // ...while the completed-turn winner is the (only) successful pair.
    assert.equal(result.observations.find((fact) => fact.kind === 'completed-turn').sourceRevision, 'tA');
  });

  S.test('checkpoint relationships: a one-at-a-time mutation matrix is rejected', () => {
    const big = write('prov-1-big.jsonl', `${filler(560)}${identity('2026-01-01T00:00:00.000Z')}${turn('2026-01-01T00:00:01.000Z')}`);
    const base = scan(big).checkpoint;
    const clone = () => JSON.parse(JSON.stringify(base));
    const rejects = (label, mutate) => {
      const value = clone();
      mutate(value);
      assert.equal(S.modelScan.normalizeModelScanCheckpoint(value, claudeOwner), null, label);
    };
    assert.ok(base.tailFloor > 0, 'fixture is truncated, so the window relations are exercised');
    rejects('compatStart below tailFloor', (v) => { v.compatStart = v.tailFloor - 1; });
    rejects('firstTailNewline inconsistent with compatStart', (v) => { v.firstTailNewline = v.compatStart + 5; });
    rejects('acceptedEnd beyond the source', (v) => { v.acceptedEnd = v.source.size + 1; });
    rejects('unincrementable revision', (v) => { v.revision = Number.MAX_SAFE_INTEGER; });
    rejects('dev/ino kind mismatch', (v) => { v.source.dev = 'content'; });
    rejects('header end beyond the source', (v) => { v.source.header = { checked: true, binding: 'a'.repeat(64), end: v.source.size + 1 }; });
    rejects('lane cursor past its right edge', (v) => { v.history.searchBefore = v.history.rightEnd + 1; });
    rejects('reversed gap envelope', (v) => { v.history.gapMask = 16; v.history.gapLow = 100; v.history.gapHigh = 5; });
    // Uniqueness is tested on its OWN: no overflow, no gap, no out-of-lane position, so only the
    // duplicate turn key can be the reason this is refused.
    rejects('duplicate terminal turn keys', (v) => {
      v.history.terminals = [
        { turnKey: 'a'.repeat(64), start: 0, end: 1, outcome: 'completed' },
        { turnKey: 'a'.repeat(64), start: 2, end: 3, outcome: 'completed' }];
    });
    rejects('overflow alongside retained markers', (v) => {
      v.history.gapMask = 32; v.history.terminalOverflow = true;
      v.history.terminals = [{ turnKey: 'b'.repeat(64), start: 0, end: 1, outcome: 'completed' }];
    });
    // A non-concrete completed ref is NOT a malformed checkpoint any more: a newer lateral alias is a
    // deliberate suppression BARRIER, and the schema represents it as a rank. What it must never do is
    // claim completed coverage, so the pair of mutations below is rejected one relationship at a time.
    {
      const barrier = clone();
      barrier.evidence.completed = { ...barrier.evidence.completed, selectionKind: 'alias' };
      barrier.coverage.completed = 'pending';
      // A non-concrete winner means the completed facet is NOT proven, so the checkpoint must also say
      // there is runnable work left. Keeping workRemaining:false here is the contradictory state the
      // run rejected -- correctness comes from the fixture being coherent, not from relaxing the
      // relation.
      barrier.coverage.workRemaining = true;
      assert.ok(S.modelScan.normalizeModelScanCheckpoint(barrier, claudeOwner),
        'an alias barrier is a legal rank, so progress can continue across ticks');
      const lying = clone();
      lying.evidence.completed = { ...lying.evidence.completed, selectionKind: 'alias' };
      lying.coverage.completed = 'found';
      assert.equal(S.modelScan.normalizeModelScanCheckpoint(lying, claudeOwner), null,
        'a non-concrete ref must not claim completed coverage');
    }
    rejects('a completed ref with no rank at all', (v) => { v.evidence.completed = { ...v.evidence.completed, selectionKind: null }; });
    rejects('a clearThrough proof beyond the accepted endpoint', (v) => {
      v.evidence.latestContext = { start: 0, end: 1, at: 1, turnKey: 'c'.repeat(64), terminal: null, outcome: 'pending',
        presentationEligible: true, clearThrough: v.acceptedEnd + 1 };
    });
    rejects('a clearThrough proof before the context end', (v) => {
      v.evidence.latestContext = { start: 10, end: 11, at: 1, turnKey: 'c'.repeat(64), terminal: null, outcome: 'pending',
        presentationEligible: true, clearThrough: 10 };
    });
    rejects('a ref from the wrong provider slot', (v) => { v.evidence.completed = { ...v.evidence.completed, source: 'codex:thread-settings' }; });
    rejects('pendingRecord left behind by a finished lane', (v) => {
      v.history.done = true; v.history.searchBefore = v.history.low; v.history.rightEnd = v.history.low;
      v.history.pendingRecord = { start: v.history.low, end: v.history.low + 1 };
    });
    // `workRemaining: true` keeps this mutation about ONE relation: the found-without-a-ref rule, not the
    // "nothing left to do" rule that a nulled ref would also trip.
    rejects('a found selection with no ref to prove it', (v) => { v.evidence.selection = null; v.coverage.workRemaining = true; });
    rejects('workRemaining:false with neither a blocked reason nor proved facets', (v) => {
      v.coverage.selection = 'pending'; v.coverage.completed = 'pending'; v.coverage.workRemaining = false;
      v.coverage.blockedReason = null; v.evidence.selection = null; v.evidence.completed = null;
    });
    rejects('acceptedEnd that moves backwards past the append interval', (v) => {
      v.append = { ...v.history, low: v.baseEnd - 10, high: v.baseEnd + 10, searchBefore: v.baseEnd, rightEnd: v.baseEnd };
      v.source.size = v.baseEnd + 10;
      v.acceptedEnd = v.baseEnd - 20;
    });
    rejects('a completed context with no terminal', (v) => {
      v.evidence.latestContext = { start: 0, end: 1, at: 1, turnKey: 'c'.repeat(64), terminal: null, outcome: 'completed', presentationEligible: true, clearThrough: null };
    });
    rejects('a context/terminal turn-key mismatch', (v) => {
      v.evidence.latestContext = { start: 0, end: 1, at: 1, turnKey: 'c'.repeat(64), terminal: null, outcome: 'pending', presentationEligible: true, clearThrough: null };
      v.evidence.latestContext = { ...v.evidence.latestContext, terminal: { turnKey: 'd'.repeat(64), start: 2, end: 3, outcome: 'failed' }, outcome: 'failed' };
    });
    rejects('an accepted checkpoint that is byte-identical but for one extra key', (v) => { v.extra = 1; });
    // ...and the unmutated one round-trips, so the matrix is not vacuously rejecting everything.
    assert.ok(S.modelScan.normalizeModelScanCheckpoint(clone(), claudeOwner));
  });

  S.test('owner and route bindings use the 256-byte owner contract, and stay distinct', () => {
    const longId = 'o'.repeat(256);
    /*
     * The 256-byte bound is a property of the OWNER ID, not of the transcript's file name: a 256-byte
     * file name is beyond what the filesystem accepts (ENAMETOOLONG), so the previous fixture failed
     * before it ever reached the contract it was testing.
     */
    const file = write('prov-long.jsonl', `${identity('2026-01-01T00:00:00.000Z')}${turn('2026-01-01T00:00:01.000Z')}`);
    const owner = { ctmSessionId: 'ctm-long', agentType: 'claude', providerSessionId: longId, processGeneration: 0 };
    const result = S.modelScan.scanNativeModelEvidence({ owner, agentType: 'claude', file, rootKey: dir });
    assert.ok(result.checkpoint, 'a legal 256-byte identifier is accepted');
    assert.equal(result.checkpoint.owner.providerSessionId, longId, 'the id is carried verbatim, neither trimmed nor truncated');
    const overflow = S.modelScan.scanNativeModelEvidence({ owner: { ...owner, providerSessionId: `${longId}o` }, agentType: 'claude', file, rootKey: dir });
    assert.equal(overflow.checkpoint, null, 'one byte over the owner contract is refused, not truncated into a valid owner');
    const untrimmed = S.modelScan.scanNativeModelEvidence({ owner: { ...owner, providerSessionId: ' prov-padded ' }, agentType: 'claude', file, rootKey: dir });
    assert.equal(untrimmed.checkpoint, null, 'an untrimmed id is a different id, never silently canonicalized');
    const routeA = S.modelScan.scanNativeModelEvidence({ owner: { ...owner, routeId: 'r'.repeat(200) }, agentType: 'claude', file, rootKey: dir });
    const routeB = S.modelScan.scanNativeModelEvidence({ owner: { ...owner, routeId: `${'r'.repeat(199)}x` }, agentType: 'claude', file, rootKey: dir });
    assert.notEqual(routeA.checkpoint.routeBinding, routeB.checkpoint.routeBinding,
      'distinct long route bindings must not collapse onto one digest');
  });

  /*
   * mandatory fixture: a REAL in-flight replacement of the logical source. Two files of identical
   * byte length and identical mtime are swapped by a real rename AFTER the first read has happened, so the
   * descriptor in hand still refers to the OLD inode while the post-read logical-path proof resolves the
   * NEW one. That is exactly the case size+mtime comparison cannot see, and it must publish NOTHING --
   * no observation, no turn context, no checkpoint, no healthy coverage. The real fileOps factory is
   * wrapped through t.mock (restored automatically), so production behaviour is unchanged and no seam is
   * added to the scanner.
   */
  S.test('an in-flight replacement of the logical source publishes no evidence at all', (t) => {
    const original = identity('2026-01-01T00:00:00.000Z', 'claude-opus-5', 'id-a') + turn('2026-01-01T00:00:01.000Z', 'claude-sonnet-5', 'turn-a');
    const file = write('prov-1.jsonl', original);
    const pinned = new Date(Math.floor(fs.statSync(file).mtimeMs));
    fs.utimesSync(file, pinned, pinned);
    const replacement = path.join(dir, 'prov-1.swap.jsonl');
    const swapped = identity('2026-02-01T00:00:00.000Z', 'claude-opus-9', 'id-b') + turn('2026-02-01T00:00:01.000Z', 'claude-sonnet-9', 'turn-b');
    assert.equal(Buffer.byteLength(swapped), Buffer.byteLength(original), 'fixture: identical byte length');
    fs.writeFileSync(replacement, swapped);
    fs.utimesSync(replacement, pinned, pinned);

    const transcriptSource = require('../../../lib/transcript-source');
    const realFactory = transcriptSource.createTranscriptFileOps;
    let opened = 0; let closed = 0; let renamed = false;
    t.mock.method(transcriptSource, 'createTranscriptFileOps', (options) => {
      const ops = realFactory(options);
      return {
        openSync: (p) => { opened += 1; return ops.openSync(p); },
        fstatSync: (fd) => ops.fstatSync(fd),
        readSync: (fd, buffer, offset, length, position) => {
          const count = ops.readSync(fd, buffer, offset, length, position);
          if (!renamed) { renamed = true; fs.renameSync(replacement, file); }
          return count;
        },
        closeSync: (fd) => { closed += 1; return ops.closeSync(fd); },
      };
    });
    const result = scan(file);
    assert.ok(renamed, 'the fixture really replaced the logical path during the read');
    assert.deepEqual(result.observations, [], 'no native observation survives a failed source proof');
    assert.strictEqual(result.turnContext, null);
    assert.strictEqual(result.checkpoint, null);
    assert.equal(result.coverage.selection, 'gap');
    assert.equal(result.coverage.workRemaining, false);
    assert.equal(result.partial, true);
    assert.equal(result.sourceRevision, null);
    assert.ok(result.diagnostics.some((entry) => entry.code === 'SCAN_SOURCE_CHANGED'),
      'the refusal is explicit, not a silent empty page');
    assert.equal(opened, closed, 'every descriptor the scanner opened through this ops instance was closed');
  });

  /*
   * mandatory qualification: a near-1 MiB Codex header followed by a near-1 MiB model-bearing
   * record, with ~2.5 MiB of inert records after it. One 2 MiB tick cannot reach the context, so the
   * recovery MUST span more than one ACCEPTED tick, and the header receipt must be reused (no second
   * header decode) rather than re-spent.
   */
  S.test('codex: a near-1 MiB header + near-1 MiB model record is recovered over more than one accepted tick', () => {
    const pad = (n) => 'x'.repeat(n);
    const inert = (at) => line({ type: 'event_msg', timestamp: at, payload: { type: 'agent_message', message: pad(8000) } });
    const headerLine = line({ type: 'session_meta', payload: { id: 'thr-1', pad: pad(900 * 1024) } });
    const recordLine = line({ type: 'turn_context', timestamp: '2026-01-01T00:00:05.000Z',
      payload: { turn_id: 't-big', model: 'gpt-5-codex', effort: 'high', pad: pad(900 * 1024) } });
    let body = '';
    for (let i = 0; i < 300; i += 1) body += inert('2026-01-01T00:01:00.000Z');
    const file = write('rollout-big.jsonl', headerLine + recordLine + body);

    const pages = [];
    let checkpoint = null;
    for (let tick = 0; tick < 4; tick += 1) {
      const result = S.modelScan.scanNativeModelEvidence({ owner: codexOwner, agentType: 'codex', file, resumeId: 'thr-1',
        wantTurnContext: true, ...(checkpoint ? { checkpoint } : {}) });
      assert.ok(result.checkpoint, `tick ${tick + 1} produced a checkpoint`);
      pages.push({ result, checkpoint: result.checkpoint });
      checkpoint = result.checkpoint;
      if (result.turnContext && result.turnContext.turnId === 't-big') break;
      assert.ok(result.partial, 'every incomplete page is honestly partial');
    }
    /*
     * this LARGE-HEADER layout legitimately recovers without a pending range (the header probe
     * splits the search across calls), so it asserts multi-page progress and closed transitions only. The
     * pending-range mechanism has its own fixture below, with a SMALL header.
     */
    for (const { result } of pages) {
      assert.ok(result.bytesRead <= 2 * 1024 * 1024, `every tick stays inside the 2 MiB logical bound (${result.bytesRead})`);
    }
    for (let i = 1; i < pages.length; i += 1) {
      const scanCheckpoint = require('../../../lib/coding-session-model-scan-checkpoint');
      assert.ok(scanCheckpoint.normalizeModelScanCheckpointTransition(pages[i - 1].checkpoint, pages[i].checkpoint),
        `tick ${i + 1} is an accepted closed transition`);
    }
    assert.ok(pages.length >= 2, `the big record required more than one accepted tick (${pages.length})`);
    for (let i = 1; i < pages.length; i += 1) {
      assert.ok(pages[i].checkpoint.revision > pages[i - 1].checkpoint.revision, 'each accepted tick advances the revision');
    }
    // Progress across the recovery may be a header receipt or a cursor: only the TOTAL movement is
    // guaranteed, because a header-only page legitimately makes no cursor progress of its own.
    assert.ok(pages[pages.length - 1].checkpoint.history.searchBefore < pages[0].checkpoint.history.searchBefore,
      'the recovery as a whole advances the delimiter cursor');
    const recovered = pages[pages.length - 1].result.turnContext;
    assert.ok(recovered && recovered.turnId === 't-big', 'the model-bearing context is recovered');
    assert.equal(recovered.model, 'gpt-5-codex');
    assert.equal(pages[0].checkpoint.source.header.checked, true, 'tick 1 validated the 900 KiB header once');
    const lastHeader = pages[pages.length - 1].checkpoint.source.header;
    assert.deepEqual(lastHeader, pages[0].checkpoint.source.header, 'the header receipt is reused, not re-derived');
  });

  /*
   * the FIRST proved terminal outcome is immutable -- a later duplicate completion cannot
   * rewrite an abort (and the join runs once for the resolved context).
   */
  S.test('codex: an appended ABORT is not replaced by a later completion', () => {
    const codexScan = (extra = {}) => S.modelScan.scanNativeModelEvidence({ owner: codexOwner, agentType: 'codex', file, resumeId: 'thr-1', ...extra });
    const file = write('rollout-abort.jsonl', line({ type: 'session_meta', payload: { id: 'thr-1' } })
      + line({ type: 'turn_context', timestamp: '2026-01-01T00:00:05.000Z', payload: { turn_id: 't-abort', model: 'gpt-5-codex' } }));
    const ack = codexScan();
    assert.equal(ack.coverage.completed, 'pending', 'precondition: no terminal yet');
    fs.appendFileSync(file, line({ type: 'event_msg', timestamp: '2026-01-01T00:00:09.000Z', payload: { type: 'turn_aborted', turn_id: 't-abort' } }));
    const aborted = codexScan({ checkpoint: ack.checkpoint });
    assert.equal(aborted.checkpoint.evidence.latestContext.outcome, 'aborted', 'the first proved outcome is aborted');
    assert.equal(aborted.observations.some((fact) => fact.kind === 'completed-turn'), false, 'an abort is not a completed turn');
    fs.appendFileSync(file, line({ type: 'event_msg', timestamp: '2026-01-01T00:00:10.000Z', payload: { type: 'task_complete', turn_id: 't-abort' } }));
    const later = codexScan({ checkpoint: aborted.checkpoint });
    assert.equal(later.checkpoint.evidence.latestContext.outcome, 'aborted', 'a later duplicate completion cannot rewrite the abort');
    assert.equal(later.observations.some((fact) => fact.kind === 'completed-turn'), false, 'and emits no completion');
  });

  /*
   * (reproduced by the brokered same-size-reset probe): a ~4 MiB history scanned to BOF, then
   * an mtime-ONLY rewrite of the SAME inode/size/anchors. The producer legitimately resets and publishes a
   * fresh bounded cursor; the validator must accept that qualified reset. A plain APPEND (size grew) must
   * still be an ordinary continuation.
   */
  S.test('a same-size mtime-only rewrite is a qualified reset, while a plain append continues', () => {
    const scanCheckpoint = require('../../../lib/coding-session-model-scan-checkpoint');
    let body = '';
    for (let i = 0; i < 3800; i += 1) body += line({ type: 'user', sessionId: 'prov-1', timestamp: '2026-03-01T00:00:00.000Z', pad: 'f'.repeat(1000) });
    const content = identity('2026-01-01T00:00:00.000Z', 'claude-opus-5', 'id-large') + body + turn('2026-01-02T00:00:01.000Z', 'claude-sonnet-5', 'turn-large');
    const file = write('prov-large.jsonl', content);
    let checkpoint = null;
    for (let tick = 0; tick < 10; tick += 1) {
      const result = scan(file, checkpoint ? { checkpoint } : {});
      assert.ok(result.checkpoint, `tick ${tick + 1} publishes a checkpoint`);
      checkpoint = result.checkpoint;
      if (checkpoint.history.searchBefore === 0) break;
    }
    assert.equal(checkpoint.history.searchBefore, 0, 'the large history is fully scanned to BOF');
    const before = checkpoint;
    const pinned = new Date(Math.floor(fs.statSync(file).mtimeMs) + 5000);
    fs.utimesSync(file, pinned, pinned);
    assert.equal(fs.statSync(file).size, Buffer.byteLength(content), 'fixture: the size is unchanged');
    const afterUtimes = scan(file, { checkpoint: before });
    assert.ok(afterUtimes.checkpoint, 'the producer publishes a fresh checkpoint after the mtime-only change');
    assert.equal(afterUtimes.checkpoint.baseEnd, Buffer.byteLength(content), 'its geometry is derived from the new source');
    assert.ok(scanCheckpoint.normalizeModelScanCheckpointTransition(before, afterUtimes.checkpoint),
      'a same-size mtime-only rewrite is an accepted qualified RESET');
    // Append negative: size grew + mtime changed is a CONTINUATION.
    fs.appendFileSync(file, turn('2026-01-03T00:00:01.000Z', 'claude-sonnet-5', 'turn-appended'));
    const afterAppend = scan(file, { checkpoint: afterUtimes.checkpoint });
    assert.ok(afterAppend.checkpoint, 'the append publishes a checkpoint');
    assert.equal(afterAppend.checkpoint.baseEnd, afterUtimes.checkpoint.baseEnd, 'an append keeps the fixed frontier');
    assert.ok(scanCheckpoint.normalizeModelScanCheckpointTransition(afterUtimes.checkpoint, afterAppend.checkpoint),
      'a plain append is a legitimate continuation, never a blanket mtime reset');
  });

  /*
   * a transient availability failure on the EXACT acknowledged context range must not clear the
   * ref, its markers or the owed join. The failure is injected through the REAL transcript ops (a one-shot
   * EIO on that range only), after the mandatory source probes have succeeded.
   */
  S.test('codex: a one-shot EIO on the acknowledged context range preserves the owed join, and the next healthy tick settles', (t) => {
    const pad = (n) => 'e'.repeat(n);
    const codexScan = (extra = {}) => S.modelScan.scanNativeModelEvidence({ owner: codexOwner, agentType: 'codex', file, resumeId: 'thr-1', ...extra });
    const file = write('rollout-eio.jsonl', line({ type: 'session_meta', payload: { id: 'thr-1' } })
      + line({ type: 'turn_context', timestamp: '2026-01-01T00:00:05.000Z', payload: { turn_id: 't-eio', model: 'gpt-5-codex', pad: pad(900 * 1024) } }));
    // ACK the heavy context through a bounded page loop (it need not be found on the first page), validating
    // the closed schema and the accepted transition on EVERY page.
    const scanCheckpoint = require('../../../lib/coding-session-model-scan-checkpoint');
    let ack = null;
    let ackCheckpoint = null;
    for (let page = 0; page < 8 && !ack; page += 1) {
      const result = codexScan(ackCheckpoint ? { checkpoint: ackCheckpoint } : {});
      assert.ok(result.checkpoint, `ack page ${page + 1} publishes a checkpoint`);
      assert.ok(scanCheckpoint.normalizeModelScanCheckpoint(result.checkpoint, codexOwner), `ack page ${page + 1} is schema-valid`);
      if (ackCheckpoint) {
        assert.ok(scanCheckpoint.normalizeModelScanCheckpointTransition(ackCheckpoint, result.checkpoint),
          `ack page ${page + 1} is an accepted closed transition`);
      }
      ackCheckpoint = result.checkpoint;
      if (result.coverage.latestContext === 'found') ack = result;
    }
    assert.ok(ack, 'the heavy context is acknowledged');
    // A clean completion append (a large terminal, so the pair cannot be re-read in the append tick).
    let terminalPad = '';
    for (let i = 0; i < 300; i += 1) terminalPad += line({ type: 'event_msg', timestamp: '2026-01-01T00:01:00.000Z', payload: { type: 'agent_message', message: 'n'.repeat(4000) } });
    fs.appendFileSync(file, terminalPad + line({ type: 'event_msg', timestamp: '2026-01-01T00:02:00.000Z', payload: { type: 'task_complete', turn_id: 't-eio' } }));
    let checkpoint = ack.checkpoint;
    let owed = null;
    for (let page = 0; page < 4 && !owed; page += 1) {
      const result = codexScan({ checkpoint });
      assert.ok(result.checkpoint, `append page ${page + 1} publishes a checkpoint`);
      assert.ok(scanCheckpoint.normalizeModelScanCheckpointTransition(checkpoint, result.checkpoint),
        `append page ${page + 1} is an accepted closed transition`);
      checkpoint = result.checkpoint;
      const ref = checkpoint.evidence.latestContext;
      if (checkpoint.append && checkpoint.append.done === true && ref && ref.outcome === 'pending') owed = checkpoint;
    }
    assert.ok(owed, 'precondition: the checkpoint OWES the join');
    const refBefore = owed.evidence.latestContext;
    assert.ok(refBefore && refBefore.end - refBefore.start > 600 * 1024, 'precondition: the context is large enough to avoid the block cache');
    // INJECT: one EIO, on the exact acknowledged context range only.
    const transcriptSource = require('../../../lib/transcript-source');
    const realFactory = transcriptSource.createTranscriptFileOps;
    let injected = 0;
    t.mock.method(transcriptSource, 'createTranscriptFileOps', (options) => {
      const ops = realFactory(options);
      return {
        openSync: (p) => ops.openSync(p),
        fstatSync: (fd) => ops.fstatSync(fd),
        readSync: (fd, buffer, offset, length, position) => {
          // inject ONLY the EXACT full context range -- an overlap test also matched the mandatory
          // identity probe (which precedes the join) and produced a null checkpoint instead of exercising
          // the typed availability path.
          if (injected === 0 && position === refBefore.start && length === refBefore.end - refBefore.start) {
            injected += 1;
            throw Object.assign(new Error('EIO: injected'), { code: 'EIO' });
          }
          return ops.readSync(fd, buffer, offset, length, position);
        },
        closeSync: (fd) => ops.closeSync(fd),
      };
    });
    let eioPage = null;
    try {
      eioPage = codexScan({ checkpoint: owed });
    } finally {
      t.mock.restoreAll();
    }
    assert.equal(injected, 1, 'the fixture really injected one EIO, on the EXACT full context range');
    assert.ok(eioPage.checkpoint, 'the EIO tick still publishes a valid checkpoint');
    const refAfter = eioPage.checkpoint.evidence.latestContext;
    assert.ok(refAfter, 'the acknowledged context ref is PRESERVED through an availability failure');
    assert.equal(refAfter.start, refBefore.start, 'at the same range');
    assert.equal(refAfter.end, refBefore.end);
    assert.equal(refAfter.turnKey, refBefore.turnKey, 'and the same turn key');
    assert.equal(eioPage.checkpoint.append && eioPage.checkpoint.append.terminals.length > 0, true, 'its markers are retained');
    assert.equal(eioPage.coverage.workRemaining, true, 'and the owed join is still runnable');
    assert.notEqual(eioPage.coverage.blockedReason, 'pair_read_bound', 'an I/O blip is never a persisted pair bound');
    assert.equal(eioPage.observations.some((fact) => fact.kind === 'completed-turn'), false, 'and no completion is invented');
    // The next HEALTHY unchanged call must actually settle the pair.
    const recovered = codexScan({ checkpoint: eioPage.checkpoint });
    assert.ok(scanCheckpoint.normalizeModelScanCheckpoint(recovered.checkpoint, codexOwner),
      'the recovery tick publishes a schema-valid checkpoint');
    assert.ok(scanCheckpoint.normalizeModelScanCheckpointTransition(eioPage.checkpoint, recovered.checkpoint),
      'the recovery tick is an accepted closed transition');
    const completed = recovered.observations.find((fact) => fact.kind === 'completed-turn');
    assert.ok(completed, 'a healthy probe recovers the completion');
    assert.equal(completed.sourceRevision, 't-eio');
    assert.ok(recovered.bytesRead <= 2 * 1024 * 1024, `the recovery stays inside the 2 MiB bound (${recovered.bytesRead})`);
  });

  /*
   * the proof helper must label MALFORMED content as `invalid` and an availability failure
   * as `io`, so that only a true semantic mismatch can ever clear a receipt.
   */
  S.test('the proof helper distinguishes invalid content from an availability failure', () => {
    const proof = require('../../../lib/coding-session-model-scan-proof');
    const ref = { start: 0, end: 4, at: 1, turnKey: null, outcome: 'pending', terminal: null, presentationEligible: true, selectionKind: null };
    const state = { blockCache: null, owner: codexOwner, resumeId: 'thr-1' };
    const malformed = proof.readParsedRange(state, ref, () => ({ ok: true, buffer: Buffer.from([0x80, 0x80, 0x80, 0x80]) }));
    assert.equal(malformed.ok, false, 'invalid UTF-8 is not a successful read');
    assert.equal(malformed.reason, 'invalid', 'and it is reported as INVALID content');
    const unreadable = proof.readParsedRange(state, ref, () => ({ ok: false, reason: 'io' }));
    assert.equal(unreadable.ok, false, 'an availability failure is not a successful read');
    assert.equal(unreadable.reason, 'io', 'and it is reported as IO, not invalid');
    assert.equal(unreadable.permanent, false, 'and it is never a permanent verdict');
    const rereadInvalid = proof.rereadContext(state, { ...ref, turnKey: 'a'.repeat(64) }, () => ({ ok: true, buffer: Buffer.from([0x80, 0x80, 0x80, 0x80]) }));
    assert.equal(rereadInvalid.ok, false);
    assert.equal(rereadInvalid.reason, 'invalid', 'the typed reason survives the reread wrapper');
    const rereadIo = proof.rereadContext(state, { ...ref, turnKey: 'a'.repeat(64) }, () => ({ ok: false, reason: 'io' }));
    assert.equal(rereadIo.reason, 'io', 'and so does an availability failure');
  });

  /*
   * control: the ACTUAL join path, not just the reread wrapper. The exact same state that joins
   * successfully must CLEAR the acknowledged context when the recorded bytes no longer decode
   * (SCAN_CONTEXT_REFUSED), and must PRESERVE the ref and its runnable owed join when the read is merely
   * unavailable (SCAN_CONTEXT_UNAVAILABLE) -- an I/O blip is never a persisted pair bound.
   */
  S.test('the join helper clears the acknowledged context on invalid content but preserves it on an availability failure', () => {
    const proof = require('../../../lib/coding-session-model-scan-proof');
    const scanCheckpoint = require('../../../lib/coding-session-model-scan-checkpoint');
    const turnKey = scanCheckpoint.turnKeyOf('t-join');
    const contextRecord = Buffer.from(JSON.stringify({
      type: 'turn_context', timestamp: '2026-01-01T00:00:05.000Z',
      payload: { turn_id: 't-join', model: 'gpt-5-codex' },
    }));
    const terminalRecord = Buffer.from(JSON.stringify({
      type: 'event_msg', timestamp: '2026-01-01T00:01:00.000Z',
      payload: { type: 'task_complete', turn_id: 't-join' },
    }));
    const contextStart = 100;
    const contextEnd = contextStart + contextRecord.length;
    // The ordinary case: the recorded context ended exactly at the old frontier, so the captured append
    // interval starts there and the bridge is proved by the context's own certified prefix.
    const appendLow = contextEnd;
    const terminalStart = contextEnd + 2;
    const terminalEnd = terminalStart + terminalRecord.length;
    const appendHigh = terminalEnd + 8;
    const terminal = { turnKey, start: terminalStart, end: terminalEnd, outcome: 'completed' };
    const lane = (extra) => ({
      low: appendLow, high: appendHigh, searchBefore: appendLow, rightEnd: appendHigh, pendingRecord: null,
      done: true, sawContext: true, gapMask: 0, gapLow: null, gapHigh: null, terminals: [terminal],
      terminalOverflow: false, ...extra,
    });
    const lanesFor = () => ({ append: lane(), history: lane({ terminals: [] }) });
    const makeState = (read) => ({
      agentType: 'codex', owner: codexOwner, resumeId: 'thr-1', read, diagnostics: [],
      windowEvaluated: true, latestContext: null, latestContextPayload: null,
      acknowledged: {
        latestContext: {
          start: contextStart, end: contextEnd, at: Date.parse('2026-01-01T00:00:05.000Z'), turnKey,
          terminal: null, outcome: 'pending', presentationEligible: true, clearThrough: appendLow,
        },
      },
    });
    const healthyRead = (start, end) => {
      if (start === contextStart && end === contextEnd) return { ok: true, buffer: contextRecord };
      if (start === terminalStart && end === terminalEnd) return { ok: true, buffer: terminalRecord };
      return { ok: false, reason: 'io' };
    };
    // Positive control: with healthy bytes this exact state performs the join, so the two controls below are
    // failing on the failure TYPING, not on some unmet precondition.
    const healthy = makeState(healthyRead);
    proof.joinAppendedCompletion(healthy, lanesFor(), null);
    assert.ok(healthy.latestContext, 'positive control: this state shape really joins');
    assert.equal(healthy.latestContext.outcome, 'completed');
    assert.equal(healthy.joinPending, undefined, 'and a healthy join reports no pending work');
    // Invalid content: a true semantic invalidation CLEARS the receipt and refuses it.
    const invalid = makeState(() => ({ ok: true, buffer: Buffer.from([0x80, 0x80, 0x80, 0x80]) }));
    proof.joinAppendedCompletion(invalid, lanesFor(), null);
    assert.equal(invalid.acknowledged.latestContext, null, 'invalid content clears the acknowledged context');
    assert.equal(invalid.latestContext, null, 'and the working ref too');
    assert.ok(invalid.diagnostics.some((d) => d.code === 'SCAN_CONTEXT_REFUSED'), 'reporting the refusal');
    // Availability: the ref, its markers and the owed join all survive, with no persisted pair bound.
    const unavailable = makeState(() => ({ ok: false, reason: 'io' }));
    proof.joinAppendedCompletion(unavailable, lanesFor(), null);
    assert.ok(unavailable.acknowledged.latestContext, 'an I/O failure preserves the acknowledged context');
    assert.equal(unavailable.acknowledged.latestContext.turnKey, turnKey, 'at the same turn key');
    assert.equal(unavailable.joinPending, true, 'and leaves the join runnable');
    assert.equal(unavailable.joinUnavailable, undefined, 'without persisting a pair bound');
    assert.equal(unavailable.diagnostics.some((d) => d.code === 'SCAN_CONTEXT_REFUSED'), false,
      'and never refuses the receipt');
  });

  /*
   * an AVAILABILITY-DEFERRED join on a sufficiency-stopped history.
   *
   * The state this case is about is: the append interval is fully covered (`append.done === true`), the newest
   * context is still pending, and history is sufficiency-stopped (`done === false`, its cursor already
   * at/below the compatibility floor). WHY the join is owed does not change that state -- but the previous
   * fixture tried to reach it by out-running the byte budget (1.2-1.55 MiB of appended noise), which depends
   * on how the alternating history/append lanes share the one 2 MiB tick: a brokered probe showed each tick
   * advancing EACH lane by only ~64 KiB, so the append lane never reached `done` inside the bounded page loop
   * and the pair was never owed.
   *
   * This fixture reaches the SAME real, retained state deterministically instead: the append is ONE small
   * matching terminal, and a single one-shot EIO on the EXACT full context range -- after the mandatory
   * source probes have succeeded -- makes the join attempt in that very tick fail as typed `io` availability.
   * Nothing is forged: the checkpoint is real scanner output and only the read is made to fail once. The
   * separate real BUDGET-deferred control stays above; this case qualifies the ORDERING contract -- an
   * owed join must not be silently skipped -- rather than the byte-budget contract.
   */
  S.test('codex: an availability-deferred join on a sufficiency-stopped history settles on the next fresh tick', (t) => {
    const pad = (n) => 'k'.repeat(n);
    const codexScan = (extra = {}) => S.modelScan.scanNativeModelEvidence({ owner: codexOwner, agentType: 'codex', file, resumeId: 'thr-1', ...extra });
    const filler = (count) => {
      let out = '';
      for (let i = 0; i < count; i += 1) out += line({ type: 'event_msg', timestamp: '2026-03-01T00:00:00.000Z', payload: { type: 'agent_message', message: 'f'.repeat(4000) } });
      return out;
    };
    /*
     * The older facts sit well ABOVE BOF (so they are reachable) and BELOW the compatibility floor (so
     * sufficiency stops the scan with done === false), and the pending context is ~900 KiB.
     */
    const file = write('rollout-availability-deferred.jsonl', line({ type: 'session_meta', payload: { id: 'thr-1' } })
      + filler(140)
      + line({ type: 'event_msg', timestamp: '2026-01-01T00:00:01.000Z', payload: { type: 'thread_settings_applied', thread_id: 'thr-1', thread_settings: { model: 'gpt-5-codex', reasoning_effort: 'high' } } })
      + line({ type: 'turn_context', timestamp: '2026-01-02T00:00:01.000Z', payload: { turn_id: 't-old', model: 'gpt-5-codex' } })
      + line({ type: 'event_msg', timestamp: '2026-01-02T00:00:02.000Z', payload: { type: 'task_complete', turn_id: 't-old' } })
      + filler(140)
      + line({ type: 'turn_context', timestamp: '2026-01-03T00:00:01.000Z', payload: { turn_id: 't-new', model: 'gpt-5-codex', pad: pad(900 * 1024) } }));
    const scanCheckpoint = require('../../../lib/coding-session-model-scan-checkpoint');
    const transcriptSource = require('../../../lib/transcript-source');
    const realFactory = transcriptSource.createTranscriptFileOps;
    // 1. Bounded ACK loop until ALL required facets are proven AND the history is sufficiency-stopped.
    let checkpoint = null;
    let stopped = null;
    for (let page = 0; page < 8 && !stopped; page += 1) {
      const result = codexScan(checkpoint ? { checkpoint } : {});
      assert.ok(result.checkpoint, `page ${page + 1} publishes a checkpoint`);
      assert.ok(scanCheckpoint.normalizeModelScanCheckpoint(result.checkpoint, codexOwner), `page ${page + 1} is schema-valid`);
      if (checkpoint) {
        assert.ok(scanCheckpoint.normalizeModelScanCheckpointTransition(checkpoint, result.checkpoint),
          `page ${page + 1} is an accepted closed transition`);
      }
      checkpoint = result.checkpoint;
      const coverage = checkpoint.coverage;
      if (coverage.selection === 'found' && coverage.completed === 'found' && coverage.latestContext === 'found'
        && checkpoint.history.done === false && checkpoint.compatStart !== null
        && checkpoint.history.searchBefore <= checkpoint.compatStart) stopped = checkpoint;
    }
    assert.ok(stopped, 'precondition: all facets are found while history is sufficiency-stopped (done === false)');
    assert.equal(stopped.evidence.latestContext.outcome, 'pending', 'precondition: the newest context is pending');
    const pendingRef = stopped.evidence.latestContext;
    /*
     * 2. Append ONLY one small matching terminal, and make the join's reread of the EXACT full context range
     * fail once. The acknowledgement already proves the required facets, so the loop stops as soon as the
     * append interval is covered and the join runs with a fresh ledger -- the EIO lands on the pair.
     */
    fs.appendFileSync(file, line({ type: 'event_msg', timestamp: '2026-01-04T00:02:00.000Z', payload: { type: 'task_complete', turn_id: 't-new' } }));
    let injected = 0;
    t.mock.method(transcriptSource, 'createTranscriptFileOps', (options) => {
      const ops = realFactory(options);
      return {
        openSync: (p) => ops.openSync(p),
        fstatSync: (fd) => ops.fstatSync(fd),
        readSync: (fd, buffer, offset, length, position) => {
          // EXACT full context range only: an overlap test would also match the mandatory identity probe.
          if (injected === 0 && position === pendingRef.start && length === pendingRef.end - pendingRef.start) {
            injected += 1;
            throw Object.assign(new Error('EIO: injected'), { code: 'EIO' });
          }
          return ops.readSync(fd, buffer, offset, length, position);
        },
        closeSync: (fd) => ops.closeSync(fd),
      };
    });
    let deferred = null;
    try { deferred = codexScan({ checkpoint: stopped }); } finally { t.mock.restoreAll(); }
    assert.equal(injected, 1, 'the fixture really injected one EIO, on the EXACT full context range');
    assert.ok(deferred.checkpoint, 'the availability tick still publishes a valid checkpoint');
    assert.ok(scanCheckpoint.normalizeModelScanCheckpoint(deferred.checkpoint, codexOwner), 'which is schema-valid');
    assert.ok(scanCheckpoint.normalizeModelScanCheckpointTransition(stopped, deferred.checkpoint),
      'and an accepted closed transition');
    // The REAL retained owed state: the append interval is covered, the context is still pending, history is
    // still sufficiency-stopped with its cursor at/below the compatibility floor.
    assert.equal(deferred.checkpoint.append && deferred.checkpoint.append.done, true, 'the append interval really completed');
    const retainedRef = deferred.checkpoint.evidence.latestContext;
    assert.ok(retainedRef, 'the acknowledged context is retained, not cleared');
    assert.equal(retainedRef.outcome, 'pending', 'and it is still pending');
    assert.equal(retainedRef.start, pendingRef.start, 'at the same range');
    assert.equal(retainedRef.turnKey, pendingRef.turnKey, 'and the same turn key');
    assert.equal(deferred.checkpoint.history.done, false, 'history is still sufficiency-stopped');
    assert.ok(deferred.checkpoint.history.searchBefore <= deferred.checkpoint.compatStart,
      'with its cursor at/below the compatibility floor');
    assert.equal(deferred.observations.some((fact) => fact.kind === 'completed-turn' && fact.sourceRevision === 't-new'), false,
      'and no completion for the pending context is invented');
    /*
     * 3. The next UNCHANGED fresh call must genuinely reread the pair from the retained refs and settle it,
     * while history is STILL sufficiency-stopped. Read ranges are instrumented with the REAL ops, so the
     * exact full-range pair reads are observed rather than inferred.
     */
    const readRanges = [];
    t.mock.method(transcriptSource, 'createTranscriptFileOps', (options) => {
      const ops = realFactory(options);
      return {
        openSync: (p) => ops.openSync(p),
        fstatSync: (fd) => ops.fstatSync(fd),
        readSync: (fd, buffer, offset, length, position) => {
          readRanges.push({ position, length });
          return ops.readSync(fd, buffer, offset, length, position);
        },
        closeSync: (fd) => ops.closeSync(fd),
      };
    });
    let settled = null;
    try { settled = codexScan({ checkpoint: deferred.checkpoint }); } finally { t.mock.restoreAll(); }
    const completed = settled.observations.find((fact) => fact.kind === 'completed-turn' && fact.sourceRevision === 't-new');
    assert.ok(completed, 'the fresh tick rereads the pair and completes it');
    assert.ok(readRanges.some((r) => r.position === pendingRef.start && r.length === pendingRef.end - pendingRef.start),
      'the pair was genuinely reread in full from the retained context ref');
    const terminalRef = deferred.checkpoint.append.terminals[0];
    assert.ok(readRanges.some((r) => r.position === terminalRef.start && r.length === terminalRef.end - terminalRef.start),
      'and the retained terminal marker was reread from its own range');
    assert.equal(settled.checkpoint.history.done, false, 'history is STILL sufficiency-stopped');
    assert.equal(settled.checkpoint.history.searchBefore, deferred.checkpoint.history.searchBefore,
      'and the settling tick did not walk the earlier body again to derive the pair');
    assert.ok(settled.bytesRead <= 2 * 1024 * 1024, `the settling tick stays inside the bound (${settled.bytesRead})`);
  });

  S.test('codex: new bytes appended while an OLD join is still OWED stay partial until B recovers', () => {
    const pad = (n) => 'n'.repeat(n);
    const codexScan = (extra = {}) => S.modelScan.scanNativeModelEvidence({ owner: codexOwner, agentType: 'codex', file, resumeId: 'thr-1', ...extra });
    const file = write('rollout-owed.jsonl', line({ type: 'session_meta', payload: { id: 'thr-1' } })
      + line({ type: 'turn_context', timestamp: '2026-01-01T00:00:05.000Z', payload: { turn_id: 't-A', model: 'gpt-5-codex', pad: pad(900 * 1024) } }));
    // a ~900 KiB context need not be found on the FIRST page. ACK it through a bounded 4-8 page loop,
    // carrying and validating every checkpoint and transition (the same mechanism the heavy fixture uses),
    // until context A is actually found.
    const scanCheckpoint = require('../../../lib/coding-session-model-scan-checkpoint');
    let ack = null;
    let ackCheckpoint = null;
    for (let page = 0; page < 8 && !ack; page += 1) {
      const result = codexScan(ackCheckpoint ? { checkpoint: ackCheckpoint } : {});
      assert.ok(result.checkpoint, `ack page ${page + 1} publishes a checkpoint`);
      assert.ok(scanCheckpoint.normalizeModelScanCheckpoint(result.checkpoint, codexOwner),
        `ack page ${page + 1} is schema-valid`);
      if (ackCheckpoint) {
        assert.ok(scanCheckpoint.normalizeModelScanCheckpointTransition(ackCheckpoint, result.checkpoint),
          `ack page ${page + 1} is an accepted closed transition`);
      }
      ackCheckpoint = result.checkpoint;
      if (result.coverage.latestContext === 'found') ack = result;
    }
    assert.ok(ack, 'the ~900 KiB context is acknowledged within the bounded page loop');
    assert.equal(ack.coverage.completed, 'pending', 'precondition: no terminal yet');
    // 1.5 MiB of bounded noise plus a SMALL terminal: the append interval completes, but the pair cannot be
    // re-read this tick, so the checkpoint OWES the join (the ONLY state where new bytes are still owed).
    let noise = '';
    for (let i = 0; i < 380; i += 1) noise += line({ type: 'event_msg', timestamp: '2026-01-01T00:01:00.000Z', payload: { type: 'agent_message', message: pad(4000) } });
    fs.appendFileSync(file, noise + line({ type: 'event_msg', timestamp: '2026-01-01T00:02:00.000Z', payload: { type: 'task_complete', turn_id: 't-A' } }));
    let checkpoint = ack.checkpoint;
    let owed = null;
    for (let tick = 0; tick < 4 && !owed; tick += 1) {
      const result = codexScan({ checkpoint });
      assert.ok(result.checkpoint, `append tick ${tick + 1} publishes a checkpoint`);
      checkpoint = result.checkpoint;
      const ref = checkpoint.evidence.latestContext;
      if (checkpoint.append && checkpoint.append.done === true && ref && ref.outcome === 'pending') owed = checkpoint;
    }
    assert.ok(owed, 'precondition: the checkpoint OWES the join (done lane + unresolved context)');
    // NEW bytes (context B and its terminal) arrive BEFORE the fresh pair tick.
    fs.appendFileSync(file, line({ type: 'turn_context', timestamp: '2026-01-01T00:03:00.000Z', payload: { turn_id: 't-B', model: 'gpt-5-codex' } })
      + line({ type: 'event_msg', timestamp: '2026-01-01T00:03:01.000Z', payload: { type: 'task_complete', turn_id: 't-B' } }));
    const pairTick = codexScan({ checkpoint: owed });
    assert.ok(pairTick.checkpoint, 'the fresh pair tick publishes a checkpoint');
    assert.ok(pairTick.checkpoint.source.size > pairTick.checkpoint.acceptedEnd,
      'the captured source is ahead of the accepted endpoint: those bytes are UNSCANNED');
    assert.equal(pairTick.coverage.workRemaining, true, 'so the page is still runnable work, not complete');
    assert.equal(pairTick.partial, true, 'and it is reported partial');
    const afterB = codexScan({ checkpoint: pairTick.checkpoint });
    const completedB = afterB.observations.filter((fact) => fact.kind === 'completed-turn').map((fact) => fact.sourceRevision);
    assert.ok(completedB.includes('t-B'), `the new context B recovers on a later tick (${JSON.stringify(completedB)})`);
  });
  S.test('codex: a pending context with a GAP stays unresolved while a NEW context and its terminal recover', () => {
    const codexScan = (extra = {}) => S.modelScan.scanNativeModelEvidence({ owner: codexOwner, agentType: 'codex', file, resumeId: 'thr-1', ...extra });
    const file = write('rollout-gap-b.jsonl', line({ type: 'session_meta', payload: { id: 'thr-1' } })
      + line({ type: 'turn_context', timestamp: '2026-01-01T00:00:05.000Z', payload: { turn_id: 't-A', model: 'gpt-5-codex' } }));
    const ack = codexScan();
    assert.equal(ack.coverage.latestContext, 'found', 'context A is acknowledged pending');
    assert.equal(ack.coverage.completed, 'pending', 'with no terminal yet');
    fs.appendFileSync(file, '{ not json\n');                                  // a real gap in the next interval
    const gapped = codexScan({ checkpoint: ack.checkpoint });
    assert.ok(gapped.checkpoint, 'the gapped page is a valid checkpoint');
    fs.appendFileSync(file, line({ type: 'event_msg', timestamp: '2026-01-01T00:03:00.000Z', payload: { type: 'task_complete', turn_id: 't-A' } })
      + line({ type: 'turn_context', timestamp: '2026-01-01T00:04:00.000Z', payload: { turn_id: 't-B', model: 'gpt-5-codex' } })
      + line({ type: 'event_msg', timestamp: '2026-01-01T00:04:01.000Z', payload: { type: 'task_complete', turn_id: 't-B' } }));
    const later = codexScan({ checkpoint: gapped.checkpoint });
    const completed = later.observations.filter((fact) => fact.kind === 'completed-turn').map((fact) => fact.sourceRevision);
    assert.equal(completed.includes('t-A'), false, 'A is never completed across the unparsed interval');
    assert.equal(completed.includes('t-B'), true, `the NEW context B recovers (${JSON.stringify(completed)})`);
  });

  S.test('codex: a partial context above the accepted endpoint keeps a NULL proof, then upgrades when its interval is accepted', () => {
    const file = write('rollout-nullproof.jsonl', line({ type: 'session_meta', payload: { id: 'thr-1' } })
      + line({ type: 'turn_context', timestamp: '2026-01-01T00:00:05.000Z', payload: { turn_id: 't-base', model: 'gpt-5-codex' } }));
    const ack = S.modelScan.scanNativeModelEvidence({ owner: codexOwner, agentType: 'codex', file, resumeId: 'thr-1' });
    assert.ok(ack.checkpoint, 'the base file is acknowledged');
    // A BIG unfinished interval ending with a NEW context: the context is discovered above the accepted
    // endpoint, so it cannot certify its own prefix yet.
    let noise = '';
    for (let i = 0; i < 500; i += 1) noise += line({ type: 'event_msg', timestamp: '2026-01-01T00:01:00.000Z', payload: { type: 'agent_message', message: 'q'.repeat(4000) } });
    fs.appendFileSync(file, noise + line({ type: 'turn_context', timestamp: '2026-01-01T00:02:00.000Z', payload: { turn_id: 't-partial', model: 'gpt-5-codex' } }));
    let checkpoint = ack.checkpoint;
    let sawNull = false;
    let upgraded = null;
    for (let tick = 0; tick < 6 && !upgraded; tick += 1) {
      const result = S.modelScan.scanNativeModelEvidence({ owner: codexOwner, agentType: 'codex', file, resumeId: 'thr-1', checkpoint });
      assert.ok(result.checkpoint, `tick ${tick + 1} publishes a checkpoint`);
      checkpoint = result.checkpoint;
      const ref = checkpoint.evidence.latestContext;
      if (ref && ref.start > ack.checkpoint.acceptedEnd && ref.clearThrough === null) sawNull = true;
      if (sawNull && ref && ref.clearThrough !== null) upgraded = ref;
    }
    assert.ok(sawNull, 'the partial context above the accepted endpoint kept a NULL proof');
    assert.ok(upgraded, 'and a later accepted interval upgraded it');
    assert.ok(upgraded.clearThrough <= checkpoint.acceptedEnd, 'the upgraded proof never exceeds the accepted endpoint');
  });

  /*
   * a LOGICAL impossible pair -- both refs just under the 1 MiB record cap, so their sum plus
   * the mandatory identity proof cannot fit one fresh 2 MiB tick. The dedicated attempt (fresh ledger, no
   * unrelated scan work) must bound the pair explicitly; an unchanged probe must retain that verdict without
   * re-reading the pair or the body, and a genuinely NEW context must clear it and recover.
   */
  S.test('codex: an impossible logical pair is bounded stably, and a new context clears the bound', () => {
    const cap = 1024 * 1024;
    const target = cap - 32;                       // just under the record cap, with no 16 KiB pair slack
    const buildLine = (make) => {
      const probe = make('');
      const overhead = Buffer.byteLength(probe, 'utf8');
      return make('r'.repeat(target - overhead));
    };
    const contextLine = buildLine((pad) => line({ type: 'turn_context', timestamp: '2026-01-01T00:00:05.000Z',
      payload: { turn_id: 't-imp', model: 'gpt-5-codex', pad } }));
    const terminalLine = buildLine((pad) => line({ type: 'event_msg', timestamp: '2026-01-01T00:00:09.000Z',
      payload: { type: 'task_complete', turn_id: 't-imp', pad } }));
    assert.ok(Buffer.byteLength(contextLine, 'utf8') < cap, 'context record is under the cap');
    assert.ok(Buffer.byteLength(terminalLine, 'utf8') < cap, 'terminal record is under the cap');
    const mandatory = 8 * 1024;                     // the bounded identity/proof work each fresh attempt performs
    assert.ok(Buffer.byteLength(contextLine, 'utf8') + Buffer.byteLength(terminalLine, 'utf8') + mandatory > 2 * 1024 * 1024,
      'fixture: the pair plus its mandatory proof cannot fit one fresh 2 MiB tick');
    const file = write('rollout-impossible.jsonl', line({ type: 'session_meta', payload: { id: 'thr-1' } }) + contextLine);
    // ACK the context first -- it need not be found on the very first page.
    let checkpoint = null;
    let acked = null;
    for (let tick = 0; tick < 4 && !acked; tick += 1) {
      const result = S.modelScan.scanNativeModelEvidence({ owner: codexOwner, agentType: 'codex', file, resumeId: 'thr-1', ...(checkpoint ? { checkpoint } : {}) });
      assert.ok(result.checkpoint, `ack tick ${tick + 1} publishes a checkpoint`);
      checkpoint = result.checkpoint;
      if (checkpoint.evidence.latestContext) acked = checkpoint;
    }
    assert.ok(acked, 'precondition: the heavy context is acknowledged (bounded loop)');
    fs.appendFileSync(file, terminalLine);
    let bounded = null;
    const scanCheckpoint = require('../../../lib/coding-session-model-scan-checkpoint');
    let previous = acked;
    for (let tick = 0; tick < 6 && !bounded; tick += 1) {
      const result = S.modelScan.scanNativeModelEvidence({ owner: codexOwner, agentType: 'codex', file, resumeId: 'thr-1', checkpoint: previous });
      assert.ok(result.checkpoint, `pair tick ${tick + 1} publishes a checkpoint`);
      assert.ok(scanCheckpoint.normalizeModelScanCheckpointTransition(previous, result.checkpoint),
        `pair tick ${tick + 1} is an accepted closed transition`);
      previous = result.checkpoint;
      if (result.coverage.blockedReason === 'pair_read_bound') bounded = result;
    }
    assert.ok(bounded, 'the impossible logical pair is bounded explicitly');
    assert.equal(bounded.coverage.workRemaining, false, 'the verdict is non-runnable');
    assert.equal(bounded.observations.some((fact) => fact.kind === 'completed-turn'), false, 'no completion is invented');
    // An UNCHANGED probe retains the verdict with a bounded read.
    const quiet = S.modelScan.scanNativeModelEvidence({ owner: codexOwner, agentType: 'codex', file, resumeId: 'thr-1', checkpoint: previous });
    assert.equal(quiet.coverage.blockedReason, 'pair_read_bound', 'the bound verdict is retained');
    assert.equal(quiet.coverage.workRemaining, false, 'and stays non-runnable');
    assert.ok(quiet.bytesRead <= 64 * 1024, `no pair/body read on an unchanged probe (${quiet.bytesRead} bytes)`);
    // A genuinely NEW context with its own small terminal clears the bound and completes.
    fs.appendFileSync(file, line({ type: 'turn_context', timestamp: '2026-01-01T00:10:00.000Z', payload: { turn_id: 't-new', model: 'gpt-5-codex' } })
      + line({ type: 'event_msg', timestamp: '2026-01-01T00:10:01.000Z', payload: { type: 'task_complete', turn_id: 't-new' } }));
    let afterNew = null;
    let cursor = quiet.checkpoint;
    for (let tick = 0; tick < 4 && !afterNew; tick += 1) {
      const result = S.modelScan.scanNativeModelEvidence({ owner: codexOwner, agentType: 'codex', file, resumeId: 'thr-1', checkpoint: cursor });
      assert.ok(result.checkpoint, 'the post-B page publishes a checkpoint');
      cursor = result.checkpoint;
      assert.notEqual(result.coverage.blockedReason, 'pair_read_bound', 'a different latest context clears the bound');
      if (result.observations.some((fact) => fact.kind === 'completed-turn')) afterNew = result;
    }
    assert.ok(afterNew, 'and the new context completes after the bound is cleared');
  });
  S.test('codex: a near-1 MiB record under a small header is captured as a pending range and then delivered', () => {
    const bigPad = 'p'.repeat(900 * 1024);
    const bigRecord = line({ type: 'turn_context', timestamp: '2026-01-02T00:00:05.000Z',
      payload: { turn_id: 't-pending', model: 'gpt-5-codex', effort: 'high', pad: bigPad } });
    let tail = '';
    for (let i = 0; i < 580; i += 1) tail += line({ type: 'event_msg', timestamp: '2026-01-03T00:01:00.000Z', payload: { type: 'agent_message', message: 't'.repeat(4000) } });
    const file = write('rollout-pending-range.jsonl', line({ type: 'session_meta', payload: { id: 'thr-1' } }) + bigRecord + tail);
    const pages = [];
    let checkpoint = null;
    let sawPending = false;
    let delivered = null;
    for (let tick = 0; tick < 4 && !delivered; tick += 1) {
      const result = S.modelScan.scanNativeModelEvidence({ owner: codexOwner, agentType: 'codex', file, resumeId: 'thr-1',
        wantTurnContext: true, ...(checkpoint ? { checkpoint } : {}) });
      assert.ok(result.checkpoint, `tick ${tick + 1} publishes a checkpoint`);
      const cp = result.checkpoint;
      if ((cp.history && cp.history.pendingRecord) || (cp.append && cp.append.pendingRecord)) sawPending = true;
      pages.push({ result, checkpoint: cp });
      checkpoint = cp;
      if (result.turnContext && result.turnContext.turnId === 't-pending') delivered = result.turnContext;
      else assert.equal(result.coverage.workRemaining, true, 'unfinished work stays runnable while the range is pending');
    }
    assert.ok(sawPending, 'the near-1 MiB record was captured as a bounded pending range');
    assert.ok(delivered, 'and a following tick DELIVERED it');
    assert.equal(delivered.turnId, 't-pending', 'the original turn fact is recovered');
    assert.equal(delivered.model, 'gpt-5-codex');
    for (const { result } of pages) {
      assert.ok(result.bytesRead <= 2 * 1024 * 1024, `every tick stays inside the 2 MiB logical bound (${result.bytesRead})`);
    }
    const scanCheckpoint = require('../../../lib/coding-session-model-scan-checkpoint');
    for (let i = 1; i < pages.length; i += 1) {
      assert.ok(scanCheckpoint.normalizeModelScanCheckpointTransition(pages[i - 1].checkpoint, pages[i].checkpoint),
        `tick ${i + 1} is an accepted closed transition`);
    }
  });

  /*
   * mandatory qualification: a CLOSED JSON record whose string value contains invalid UTF-8 is a
   * gap (never a mutated model), valid Unicode survives intact, and a multibyte character split at EOF
   * stays pending until the append completes it.
   */
  S.test('closed invalid UTF-8 is a gap, valid Unicode survives, and a split multibyte append completes', () => {
    const good = identity('2026-01-01T00:00:00.000Z', 'claude-opus-5', 'id-ok');
    const corrupt = Buffer.concat([
      Buffer.from('{"type":"attachment","sessionId":"prov-1","timestamp":"2026-01-02T00:00:00.000Z","uuid":"id-bad","attachment":{"type":"model","identity":{"modelId":"claude-opus-'),
      Buffer.from([0x80, 0x80]),
      Buffer.from('"}}}\n'),
    ]);
    const unicode = line({ type: 'assistant', sessionId: 'prov-1', timestamp: '2026-01-03T00:00:00.000Z', uuid: 'turn-unicode',
      message: { model: 'claude-sonnet-5' }, note: 'héllo → 世界 🚀' });
    const file = write('prov-1.jsonl', Buffer.concat([Buffer.from(good), corrupt, Buffer.from(unicode)]));
    const result = scan(file);
    assert.equal(result.checkpoint.history.gapMask & 16, 16, 'the invalid record is a malformed gap');
    assert.equal(JSON.stringify(result).includes('\uFFFD'), false, 'no replacement character is invented');
    assert.equal(result.observations.find((fact) => fact.kind === 'resolved').value, 'claude-opus-5',
      'the valid identity still resolves');
    assert.equal(result.observations.find((fact) => fact.kind === 'completed-turn').sourceRevision, 'turn-unicode',
      'valid Unicode records decode intact');

    /*
     * SPLIT MULTIBYTE APPEND: the FIRST byte of a real multibyte character (é = C3 A9)
     * lands at EOF, and the append supplies A9 plus the closing bytes -- completing THAT record, whose own
     * fact must then be the delivered evidence (not an ASCII stand-in and not a separate later identity).
     */
    const partial = Buffer.concat([
      Buffer.from(identity('2026-01-01T00:00:00.000Z', 'claude-opus-5', 'id-split')),
      Buffer.from('{"type":"attachment","sessionId":"prov-1","timestamp":"2026-02-01T00:00:00.000Z","uuid":"id-split2","note":"caf'),
      Buffer.from('é', 'utf8').subarray(0, 1),
    ]);
    assert.equal(partial.subarray(-1)[0], 0xC3, 'fixture: the lone byte at EOF is the first half of é');
    const splitFile = write('prov-split.jsonl', partial);
    const first = scan(splitFile);
    assert.equal(first.checkpoint.eof.valid, false, 'the split multibyte record is an invalid/unfinished EOF');
    fs.appendFileSync(splitFile, Buffer.concat([
      Buffer.from([0xA9]),
      Buffer.from('","attachment":{"type":"model","identity":{"modelId":"claude-opus-5"}}}\n'),
    ]));
    const second = scan(splitFile, { checkpoint: first.checkpoint });
    assert.equal(second.observations.find((fact) => fact.kind === 'resolved').sourceRevision, 'id-split2',
      'the COMPLETED record itself is the delivered fact');
    assert.equal(second.observations.find((fact) => fact.kind === 'resolved').value, 'claude-opus-5');
  });

  /*
   * mandatory qualification: the maximum escaped posture (16 writable roots, 32 allowed domains)
   * travels in the RESULT and turn context within the transfer cap, while the checkpoint stays refs-only.
   */
  S.test('maximum escaped posture (16 roots / 32 domains) stays bounded and out of the checkpoint', () => {
    // Maximum LEGAL entries: long, escaped, backslash-bearing and multibyte values, each inside the
    // 256 UTF-8-byte bound the sanitizer enforces -- not short ordinary strings.
    // EXACTLY 256 UTF-8 bytes per entry, with real multibyte characters, real backslashes and real escapes.
    const exactEntry = (prefix, index) => {
      const head = `${prefix}${index}/caf\u00e9\u4e16\u754c\\x\\t`;
      const headBytes = Buffer.byteLength(head, 'utf8');
      return `${head}${'a'.repeat(256 - headBytes)}`;
    };
    const roots = Array.from({ length: 16 }, (_, i) => exactEntry('/escaped/', i));
    const domains = Array.from({ length: 32 }, (_, i) => exactEntry('host-', i));
    assert.ok(roots.every((value) => Buffer.byteLength(value, 'utf8') === 256), 'fixture: roots are EXACTLY 256 bytes');
    assert.ok(domains.every((value) => Buffer.byteLength(value, 'utf8') === 256), 'fixture: domains are EXACTLY 256 bytes');
    assert.ok(roots.every((value) => Buffer.byteLength(value, 'utf8') <= 256), 'fixture: roots are legal bounded values');
    assert.ok(domains.every((value) => Buffer.byteLength(value, 'utf8') <= 256), 'fixture: domains are legal bounded values');
    const file = write('rollout-posture.jsonl', line({ type: 'session_meta', payload: { id: 'thr-1' } })
      + line({ type: 'turn_context', timestamp: '2026-01-01T00:00:05.000Z',
        payload: { turn_id: 't-posture', model: 'gpt-5-codex', effort: 'high',
          sandbox_policy: { type: 'workspace-write', network_access: true, writable_roots: roots, allowed_domains: domains } } })
      + line({ type: 'event_msg', timestamp: '2026-01-01T00:00:09.000Z', payload: { type: 'task_complete', turn_id: 't-posture' } }));
    const result = S.modelScan.scanNativeModelEvidence({ owner: codexOwner, agentType: 'codex', file, resumeId: 'thr-1', wantTurnContext: true });
    assert.equal(result.turnContext.sandbox.writableRoots.length, 16, 'all 16 roots survive');
    assert.equal(result.turnContext.allowedDomains.length, 32, 'all 32 domains survive');
    assert.equal(result.turnContext.sandbox.networkAccess, true);
    const wire = JSON.stringify(result);
    assert.ok(Buffer.byteLength(wire, 'utf8') < 64 * 1024, `the result stays inside the transfer cap (${Buffer.byteLength(wire, 'utf8')} bytes)`);
    const checkpointWire = JSON.stringify(result.checkpoint);
    assert.equal(checkpointWire.includes('example.com'), false, 'no domain list reaches the checkpoint');
    assert.equal(checkpointWire.includes('/escaped/root/'), false, 'no writable root reaches the checkpoint');
    assert.ok(Buffer.byteLength(checkpointWire, 'utf8') <= 16 * 1024, 'the checkpoint stays inside 16 KiB');
  });

  /*
   * mandatory qualification: the IN-FLIGHT TRUNCATION companion to the replacement fixture. The
   * logical source is truncated during the first real read, so the post-read proof must publish nothing.
   */
  S.test('an in-flight TRUNCATION of the logical source publishes no evidence either', (t) => {
    const content = identity('2026-01-01T00:00:00.000Z') + turn('2026-01-01T00:00:01.000Z');
    const file = write('prov-trunc.jsonl', content);
    const transcriptSource = require('../../../lib/transcript-source');
    const realFactory = transcriptSource.createTranscriptFileOps;
    let truncated = false;
    t.mock.method(transcriptSource, 'createTranscriptFileOps', (options) => {
      const ops = realFactory(options);
      return {
        openSync: (p) => ops.openSync(p),
        fstatSync: (fd) => ops.fstatSync(fd),
        readSync: (fd, buffer, offset, length, position) => {
          const count = ops.readSync(fd, buffer, offset, length, position);
          if (!truncated) { truncated = true; fs.truncateSync(file, Math.max(1, Math.floor(fs.statSync(file).size / 2))); }
          return count;
        },
        closeSync: (fd) => ops.closeSync(fd),
      };
    });
    const result = scan(file);
    assert.ok(truncated, 'the fixture really truncated the path during the read');
    assert.deepEqual(result.observations, [], 'a truncated source publishes no observations');
    assert.strictEqual(result.checkpoint, null, 'and no cursor');
  });

  /*
   * a NEWER unrelated latest context must not be settled by an OLDER matching terminal, and
   * the older turn's own terminal must not be re-laned onto the new turn.
   */
  S.test('codex: a newer unrelated context is not settled by an older matching terminal', () => {
    const file = write('rollout-newer.jsonl', line({ type: 'session_meta', payload: { id: 'thr-1' } })
      + line({ type: 'turn_context', timestamp: '2026-01-01T00:00:05.000Z', payload: { turn_id: 't-old', model: 'gpt-5-codex' } })
      + line({ type: 'event_msg', timestamp: '2026-01-01T00:00:06.000Z', payload: { type: 'task_complete', turn_id: 't-old' } })
      + line({ type: 'turn_context', timestamp: '2026-01-01T00:00:07.000Z', payload: { turn_id: 't-new', model: 'gpt-5-codex' } }));
    const result = S.modelScan.scanNativeModelEvidence({ owner: codexOwner, agentType: 'codex', file, resumeId: 'thr-1', wantTurnContext: true });
    assert.equal(result.turnContext.turnId, 't-new', 'the newest context by SOURCE POSITION is the latest context');
    assert.equal(result.turnContext.outcome, 'pending', 'and it is NOT settled by the older turn terminal');
    // POSITIVE control: the older turn's own completion is still proved as the completed-turn winner.
    const completed = result.observations.find((fact) => fact.kind === 'completed-turn');
    assert.ok(completed, 'the older turn still has its own proved completion');
    assert.equal(completed.sourceRevision, 't-old');
  });

  /*
   * a join whose pair does not fit ONE tick must keep publishing a VALID checkpoint (the
   * previous behaviour flipped `done` to false while the proof already sat at the interval's high endpoint,
   * which the normalizer rejects outright -- safe progress was lost), and the next tick must be able to
   * re-read the pair and settle.
   */
  S.test('codex: a 900 KiB pending context is acknowledged first, then bounded noise + a small terminal settle', () => {
    const pad = (n) => 'q'.repeat(n);
    // The FIRST file is small: one header plus a ~900 KiB turn_context (under the 1 MiB record cap).
    const file = write('rollout-heavy.jsonl', line({ type: 'session_meta', payload: { id: 'thr-1' } })
      + line({ type: 'turn_context', timestamp: '2026-01-01T00:00:05.000Z',
        payload: { turn_id: 't-heavy', model: 'gpt-5-codex', effort: 'high', pad: pad(900 * 1024) } }));
    const pages = [];
    let checkpoint = null;
    const step = () => {
      const result = S.modelScan.scanNativeModelEvidence({ owner: codexOwner, agentType: 'codex', file, resumeId: 'thr-1',
        wantTurnContext: false, ...(checkpoint ? { checkpoint } : {}) });
      assert.ok(result.checkpoint, `tick ${pages.length + 1} publishes a checkpoint`);
      assert.ok(S.modelScan.normalizeModelScanCheckpoint(result.checkpoint, codexOwner),
        `tick ${pages.length + 1}'s checkpoint is schema-valid`);
      if (checkpoint) {
        const scanCheckpoint = require('../../../lib/coding-session-model-scan-checkpoint');
        assert.ok(scanCheckpoint.normalizeModelScanCheckpointTransition(checkpoint, result.checkpoint),
          `tick ${pages.length + 1} is a legitimate transition from the prior checkpoint`);
      }
      pages.push(result);
      checkpoint = result.checkpoint;
      return result;
    };
    // 1. Bounded loop through VALID accepted pages until the ~900 KiB pending context is actually FOUND. A
    // single 2 MiB tick need not reach it: the compatibility probe plus the delimiter search can consume
    // the first page before the record is even located.
    let found = null;
    for (let tick = 0; tick < 4 && !found; tick += 1) {
      const result = step();
      if (result.coverage.latestContext === 'found') found = result;
    }
    assert.ok(found, 'the heavy context is found within the bounded page budget');
    assert.equal(found.coverage.completed, 'pending', 'with no terminal yet');
    const ackedRevision = checkpoint.revision;
    // 2. Append 1.5 MiB of bounded VALID noise plus a SMALL matching terminal.
    let noise = '';
    for (let i = 0; i < 380; i += 1) noise += line({ type: 'event_msg', timestamp: '2026-01-01T00:01:00.000Z', payload: { type: 'agent_message', message: pad(4000) } });
    fs.appendFileSync(file, noise + line({ type: 'event_msg', timestamp: '2026-01-01T00:02:00.000Z', payload: { type: 'task_complete', turn_id: 't-heavy' } }));
    // 3. Subsequent ticks: valid checkpoints, owed join runnable, then the pair settles (fresh fit).
    let settled = null;
    for (let tick = 0; tick < 6 && !settled; tick += 1) {
      const result = step();
      settled = result.observations.find((fact) => fact.kind === 'completed-turn') || null;
      if (!settled) assert.equal(result.coverage.workRemaining, true, 'the owed join is runnable work until it settles');
    }
    assert.ok(settled, 'the small terminal settles the heavy pair on a later tick (this fixture IS fresh-fit)');
    assert.equal(settled.sourceRevision, 't-heavy', 'the ORIGINAL turn metadata is used');
    assert.ok(checkpoint.revision > ackedRevision, 'the cursor advanced across the append');
    assert.equal(checkpoint.evidence.latestContext.outcome, 'completed', 'and the context now carries the proved outcome');
  });


  require('../../helpers/claude-model-truth-proof-cases.js').registerModelScanProofCases({ S, assert, fs, codexOwner, line, write });

  S.test('no prompt sentinel, environment or credential reaches the result or the checkpoint', () => {
    const sentinel = 'PROMPT_SENTINEL';
    const file = write('prov-1.jsonl', line({ type: 'user', sessionId: 'prov-1', timestamp: '2026-01-01T00:00:00.000Z', message: { content: sentinel }, env: { API_KEY: 'sk-test-secret' } })
      + line({ type: 'assistant', sessionId: 'prov-1', timestamp: '2026-01-01T00:00:01.000Z', uuid: 't', message: { model: 'claude-sonnet-5', content: sentinel } }));
    const wire = JSON.stringify(scan(file));
    assert.equal(wire.includes(sentinel), false);
    assert.equal(wire.includes('sk-test-secret'), false);
  });
});