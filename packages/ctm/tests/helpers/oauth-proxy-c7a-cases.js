'use strict';

function registerObservedConsumptionCases({
  S, assert, createDurable, fs, journalOf, path, policy, LEDGER_SESSION_ID, ledgerDir, ledgerIdentity,
}) {
  // ── Observed consumption ──
  // The task ledger must FLOOR each generation at what its journal actually proves was admitted and
  // completed: requests = max(a non-null terminal providerRequests, the admit count) and output =
  // max(a non-null terminal outputTokens, the sum of KNOWN completion outputs). A terminal snapshot
  // smaller than the journal (a stale 0/0 included) cannot erase measured consumption; a larger one
  // is preserved verbatim and the two views of the same work are never added together. Usage the
  // journal never observed stays unmeasured -- it is never reported as a measured 0.
  const C7A_POLICY = { ...policy, maxProviderRequests: 50, maxOutputTokensTotal: 100000, maxOutputTokensPerRequest: 1000 };

  // Drive `outputs.length` real admits + known-output completions through the production writer, so
  // the admit/complete records are journaled by the code under test. No timer is armed (setTimer:
  // () => null) and `t.after` disposes the budget, so nothing outlives the test.
  const c7aDrive = async (t, dataDir, generation, outputs) => {
    const id = ledgerIdentity(generation);
    const store = S.createRequestBudgetStore({ identity: id, dataDir });
    const budget = await createDurable.createDurableBudget({ identity: id, policy: C7A_POLICY, store, setTimer: () => null });
    t.after(() => budget.dispose());
    const requestIds = [];
    for (const outputTokens of outputs) {
      const admission = await budget.admit({ ...id, endpoint: 'generation', requestedMaxOutput: 1000 });
      assert.equal(admission.accepted, true, `generation ${generation}: the admit is accepted`);
      await budget.complete(admission.requestId, { status: 200, stop: 'end_turn', usage: { output_tokens: outputTokens } });
      requestIds.push(admission.requestId);
    }
    return { id, store, budget, requestIds };
  };

  // Write a journal verbatim (mode 0700/0600) so a record ORDER can be posed directly.
  const c7aWriteJournal = (store, records) => {
    fs.mkdirSync(path.dirname(store.filePath), { recursive: true, mode: 0o700 });
    fs.chmodSync(path.dirname(store.filePath), 0o700);
    fs.writeFileSync(store.filePath, records.map((record) => JSON.stringify(record)).join('\n') + '\n', { mode: 0o600 });
  };

  const c7aTerminal = (generation, providerRequests, outputTokens) => S.buildTerminalRecord({
    generation, at: 1000, unit: 'request', providerRequests, outputTokens, status: 'report_ready', failureClass: '',
  });

  S.it('The ledger seams this section needs are exported functions, not import-time coupling', () => {
    // A missing export must surface as a failing assertion here rather than as a module-load error
    // that hides which expectation is unmet.
    for (const [name, fn] of [['createRequestBudgetStore', S.createRequestBudgetStore], ['buildTerminalRecord', S.buildTerminalRecord], ['readTaskLedger', S.readTaskLedger]]) {
      assert.equal(typeof fn, 'function', `the seam requires the ${name} export`);
    }
  });

  S.it('A stale 0/0 terminal snapshot cannot erase two validated admits / 28 known output', async (t) => {
    const dataDir = ledgerDir(t);
    const { store } = await c7aDrive(t, dataDir, 1, [11, 17]);
    await store.append(c7aTerminal(1, 0, 0));
    const ledger = await S.readTaskLedger({ ctmSessionId: LEDGER_SESSION_ID, dataDir });
    assert.deepEqual([ledger.priorRequests, ledger.priorOutputTokens], [2, 28],
      'the journal proves 2 admits / 28 known output; a 0/0 terminal snapshot is a stale bound, not a measurement');
    assert.deepEqual(ledger.generations.map((g) => [g.generation, g.requests, g.outputTokens]), [[1, 2, 28]],
      'the per-generation row carries the same floor');
    assert.deepEqual([ledger.generations[0].terminalStatus, ledger.generations[0].failureClass], ['report_ready', ''],
      'the terminal summary still rides along unchanged');
    assert.equal(ledger.endLease, 1, 'the lease accounting is untouched');
    assert.equal(ledger.leaseCeiling, 8);
  });

  S.it('A smaller positive terminal snapshot (1/9) still cannot lower the journal floor', async (t) => {
    const dataDir = ledgerDir(t);
    const { store } = await c7aDrive(t, dataDir, 1, [11, 17]);
    await store.append(c7aTerminal(1, 1, 9));
    const ledger = await S.readTaskLedger({ ctmSessionId: LEDGER_SESSION_ID, dataDir });
    assert.deepEqual([ledger.priorRequests, ledger.priorOutputTokens], [2, 28],
      'a 1/9 snapshot is below the journal\'s own 2/28 and must not win');
  });

  S.it('Control: a LARGER terminal snapshot (7/91) is preserved verbatim, never summed to 9/119', async (t) => {
    const dataDir = ledgerDir(t);
    const { store } = await c7aDrive(t, dataDir, 1, [11, 17]);
    await store.append(c7aTerminal(1, 7, 91));
    const ledger = await S.readTaskLedger({ ctmSessionId: LEDGER_SESSION_ID, dataDir });
    assert.deepEqual([ledger.priorRequests, ledger.priorOutputTokens], [7, 91], 'the larger terminal snapshot is the bound');
    assert.notDeepEqual([ledger.priorRequests, ledger.priorOutputTokens], [9, 119], 'the two views of the same work are never added');
  });

  S.it('Control: a null terminal count is no bound at all -- the raw journal fallback, never a measured zero', async (t) => {
    const dataDir = ledgerDir(t);
    const { store } = await c7aDrive(t, dataDir, 1, [11, 17]);
    await store.append(c7aTerminal(1, null, null));
    const ledger = await S.readTaskLedger({ ctmSessionId: LEDGER_SESSION_ID, dataDir });
    assert.deepEqual([ledger.priorRequests, ledger.priorOutputTokens], [2, 28], 'a null count adds no bound and is not a 0');
    assert.equal(ledger.generations[0].terminalStatus, 'report_ready', 'the terminal record is still the generation summary');
  });

  S.it('Control: with no terminal record the ledger keeps the raw admit/completion fallback', async (t) => {
    const dataDir = ledgerDir(t);
    await c7aDrive(t, dataDir, 1, [11, 17]);
    const ledger = await S.readTaskLedger({ ctmSessionId: LEDGER_SESSION_ID, dataDir });
    assert.deepEqual([ledger.priorRequests, ledger.priorOutputTokens], [2, 28], 'no terminal means no additional bound');
    assert.deepEqual([ledger.generations[0].terminalStatus, ledger.generations[0].failureClass], [null, null]);
  });

  S.it('A known completion appended after the terminal still counts toward the output floor', async (t) => {
    const dataDir = ledgerDir(t);
    const { store, budget, id } = await c7aDrive(t, dataDir, 1, [11]);
    // r2 is admitted BEFORE the terminal and completes after it (the writer's `finally`), which the
    // store explicitly permits for an in-flight request of an admitted id.
    const inFlight = await budget.admit({ ...id, endpoint: 'generation', requestedMaxOutput: 1000 });
    assert.equal(inFlight.accepted, true);
    await store.append(c7aTerminal(1, 0, 0));
    await budget.complete(inFlight.requestId, { status: 200, stop: 'end_turn', usage: { output_tokens: 17 } });
    assert.deepEqual(journalOf(store).map((record) => record.type), ['admit', 'complete', 'admit', 'terminal', 'complete'],
      'the post-terminal completion of an in-flight request is a legal journal');
    const ledger = await S.readTaskLedger({ ctmSessionId: LEDGER_SESSION_ID, dataDir });
    assert.deepEqual([ledger.priorRequests, ledger.priorOutputTokens], [2, 28],
      'the post-terminal completion is inside the output floor (11 + 17)');
  });

  S.it('Mixed generations sum each generation\'s own maximum, never one global maximum', async (t) => {
    const dataDir = ledgerDir(t);
    const g1 = await c7aDrive(t, dataDir, 1, [11, 17]); // 2 admits / 28 known output, stale 0/0 terminal
    const g2 = await c7aDrive(t, dataDir, 2, [5]); // 1 admit / 5 known output, larger 7/91 terminal
    await c7aDrive(t, dataDir, 3, [3]); // 1 admit / 3 known output, NO terminal
    await g1.store.append(c7aTerminal(1, 0, 0));
    await g2.store.append(c7aTerminal(2, 7, 91));
    const ledger = await S.readTaskLedger({ ctmSessionId: LEDGER_SESSION_ID, dataDir });
    assert.deepEqual(ledger.generations.map((g) => [g.generation, g.requests, g.outputTokens]), [[1, 2, 28], [2, 7, 91], [3, 1, 3]],
      'each generation is floored on its own journal');
    assert.deepEqual([ledger.priorRequests, ledger.priorOutputTokens], [10, 122],
      'the task totals are the sum of the per-generation maxima (2+7+1 / 28+91+3)');
    assert.notDeepEqual([ledger.priorRequests, ledger.priorOutputTokens], [7, 91], 'never one global maximum');
    assert.deepEqual(ledger.generations.map((g) => g.terminalStatus), ['report_ready', 'report_ready', null]);
  });

  S.it('Control: a VALID stop record after a premature terminal supersedes it -- read() and readTaskLedger both read on', async (t) => {
    const dataDir = ledgerDir(t);
    const id = ledgerIdentity();
    // Drive a REAL stop so the line is production-written: the refusal under test is the ORDERING,
    // never a malformed stop. The validator must accept this exact shape first.
    const store = S.createRequestBudgetStore({ identity: id, dataDir });
    const budget = await createDurable.createDurableBudget({ identity: id, policy: { ...C7A_POLICY, maxProviderRequests: 1 }, store, setTimer: () => null });
    t.after(() => budget.dispose());
    const admission = await budget.admit({ ...id, endpoint: 'generation', requestedMaxOutput: 1000 });
    await budget.complete(admission.requestId, { status: 200, stop: 'end_turn', usage: { output_tokens: 5 } });
    assert.deepEqual(await budget.admit({ ...id, endpoint: 'generation', requestedMaxOutput: 1000 }), { accepted: false, code: 'provider_request_budget' });
    const consumed = journalOf(store);
    assert.deepEqual(consumed.map((record) => record.type), ['admit', 'complete', 'stop']);

    // Control: the same journal with no terminal reads cleanly, which is the proof that the driven
    // stop record itself passes validation (read() validates every record before the ordering rule).
    const beforeDir = ledgerDir(t);
    c7aWriteJournal(S.createRequestBudgetStore({ identity: id, dataDir: beforeDir }), consumed);
    assert.equal((await S.createRequestBudgetStore({ identity: id, dataDir: beforeDir }).read()).length, 3,
      'the validator recognizes the driven stop record');
    assert.deepEqual((await S.readTaskLedger({ ctmSessionId: LEDGER_SESSION_ID, dataDir: beforeDir })).generations.map((g) => g.requests), [1]);

    // The violation: that same valid stop appended AFTER a terminal record.
    const afterDir = ledgerDir(t);
    const afterStore = S.createRequestBudgetStore({ identity: id, dataDir: afterDir });
    c7aWriteJournal(afterStore, [...consumed.slice(0, -1), c7aTerminal(1, 1, 5), consumed.at(-1)]);
    assert.deepEqual(journalOf(afterStore).map(record => record.type), ['admit', 'complete', 'terminal', 'stop'],
      'the control must physically place the valid stop after the terminal');
    // Amends this control: a stop after a terminal means the terminal was stamped too early (a CTM
    // boot read a surviving worker as lost), so read() drops it and the valid stop reads on; a resume never
    // fails on it.
    assert.deepEqual((await afterStore.read()).map((record) => record.type), ['admit', 'complete', 'stop']);
    const afterLedger = await S.readTaskLedger({ ctmSessionId: LEDGER_SESSION_ID, dataDir: afterDir });
    assert.deepEqual(afterLedger.generations.map((g) => [g.requests, g.terminalStatus]), [[1, null]]);
  });

}

module.exports = { registerObservedConsumptionCases };
