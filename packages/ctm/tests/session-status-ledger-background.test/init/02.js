'use strict';
// @test-inputs: ../../../public/js/background-work.js
const S = require('../state');
const assert = require('node:assert/strict');
const T0 = 1_000_000_000_000;
const SEC_MS = 1000;



// Codex background commands from the rollout log (lib/codex-rollout-background.js + observeCodexRollout).
S.describe('Codex rollout background commands', () => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const { before, after } = require('node:test');
  const { createStore } = require('../../../lib/status-background-store');
  const { scanRolloutText, readAppended } = require('../../../lib/codex-rollout-background');
  let root;
  let seq = 0;
  before(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-rollout-bg-')); });
  after(() => { fs.rmSync(root, { recursive: true, force: true }); });

  const cx_line = (o) => `${JSON.stringify(o)}\n`;
  const cx_chunk = (o) => ({ type: 'response_item', payload: { type: 'custom_tool_call_output', output: [{ type: 'input_text', text: 'Script running with cell ID 37\nWall time 31.0 seconds\nOutput:\n' }, { type: 'input_text', text: JSON.stringify(o) }] } });
  const cx_plain = (text) => ({ type: 'response_item', payload: { type: 'function_call_output', output: text } });
  const cx_start = (id) => cx_chunk({ chunk_id: 'ac4a04', wall_time_seconds: 30.0, session_id: id, original_token_count: 0, output: '' });
  const cx_end = (id) => ({ type: 'event_msg', payload: { type: 'item_completed', item: { type: 'CommandExecution', process_id: String(id), status: 'completed', exit_code: 0 } } });
  const cx_chat = { type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'hi' }] } };
  const cx_file = () => path.join(root, `rollout-${++seq}.jsonl`);
  const cx_size = (f) => fs.statSync(f).size;
  const cx_tick = () => new Promise((resolve) => setImmediate(resolve));
  const cx_turns = async (n) => { for (let i = 0; i < n; i += 1) await cx_tick(); };
  // A rollout scan is settled when the runtime says it is -- no read in flight, no
  // restore gate pending, no queued request left. `waitFor` polls that condition; the file's own
  // budget bounds a hang. No turn-count guess and no added sleep.
  const cx_settle = (session) => S.waitFor(
    () => !session._codexBgReading && !session._statusBgRestoring && !session._codexBgPending,
    { label: 'codex rollout read settled (in-flight flag, restore gate and pending request all clear)' },
  );

  // A small real reader over a temp file with readTranscriptRange's contract: clamps to the file size, throws on a missing file.
  const cx_reader = async (p, start, end) => {
    const handle = await fs.promises.open(p, 'r');
    try {
      const len = Math.max(0, Math.min(end, (await handle.stat()).size) - start);
      const buf = Buffer.alloc(len);
      const { bytesRead } = await handle.read(buf, 0, len, start);
      return buf.subarray(0, bytesRead);
    } finally { await handle.close(); }
  };

  function cx_world({ store, readRange = cx_reader } = {}) {
    const diag = [];
    const dirty = { n: 0 };
    const b = S.createBindings({
      providerIdForSession: () => 'codex', recordDiagnostic: (id, kind, payload) => diag.push({ kind, payload }), markHeartbeatDirty: () => { dirty.n += 1; },
      wakeQueue: () => {}, detectorFor: () => null, mouseProvoked: () => false, markTurnClosed: () => {},
      broadcastList: () => {}, maybeAutoNudge: () => false, scheduleBackstop: () => {}, stallDefaultMs: () => 600000,
      restoreStarting: () => false, isLiveTerminal: () => true, hasPendingWake: () => false, fsp: null, readTranscriptRange: readRange,
      ...(store ? { backgroundStore: store, isAdopted: (s) => s.ptyProcess?._adopted === true, pidOf: (s) => s.pid } : {}),
    });
    return { b, diag, dirty };
  }
  const cx_session = (extra = {}) => ({ id: 'cx1', type: 'pty', cmd: 'codex', pid: 5151, ptyProcess: { _adopted: true }, ...extra });
  const cx_call = async (w, session, f, prev) => { w.b.observeCodexRollout(session, f, prev, cx_size(f), Date.now()); await cx_settle(session); return cx_size(f); };
  const cx_ids = (session) => [...session._statusLedger.background.keys()];

  S.it('code-mode chunk adds; a finished chunk does not', () => {
    const text = cx_line(cx_start(1835)) + cx_line(cx_chunk({ chunk_id: 'x', wall_time_seconds: 1, exit_code: 0, original_token_count: 0, output: 'done' }));
    assert.deepEqual(scanRolloutText(text), [{ op: 'add', sessionId: '1835' }]);
  });

  S.it('plain mode header adds; exited does not', () => {
    const run = 'Chunk ID: ab12\nWall time: 1.0021 seconds\nProcess running with session ID 77\nOutput:\n';
    assert.deepEqual(scanRolloutText(cx_line(cx_plain(run))), [{ op: 'add', sessionId: '77' }]);
    assert.deepEqual(scanRolloutText(cx_line(cx_plain(run.replace('Process running with session ID 77', 'Process exited with code 0')))), []);
  });

  S.it('command output never adds', () => {
    const sentence = 'Process running with session ID 5';
    const plain = `Chunk ID: ab12\nWall time: 1.0 seconds\nProcess exited with code 0\nOutput:\n${sentence}\n{"session_id":5}\n`;
    assert.deepEqual(scanRolloutText(cx_line(cx_plain(plain))), []);
    const noHeader = `${sentence}\n"session_id":5`;
    assert.deepEqual(scanRolloutText(cx_line(cx_plain(noHeader))), []);
    const inChunk = cx_chunk({ chunk_id: 'x', wall_time_seconds: 1, exit_code: 0, output: `${sentence} "session_id":5` });
    assert.deepEqual(scanRolloutText(cx_line(inChunk)), []);
    assert.deepEqual(scanRolloutText('not json session_id\n{"broken": session_id\n'), []);
  });

  S.it('end records', () => {
    assert.deepEqual(scanRolloutText(cx_line(cx_end(1835))), [{ op: 'remove', sessionId: '1835' }]);
    assert.deepEqual(scanRolloutText(cx_line({ type: 'event_msg', payload: { type: 'item_completed', item: { type: 'Reasoning', process_id: '1' } } })), []);
    assert.deepEqual(scanRolloutText(cx_line({ type: 'event_msg', payload: { type: 'item_completed', item: { type: 'CommandExecution', process_id: 'abc' } } })), []);
    assert.deepEqual(scanRolloutText(cx_line({ type: 'event_msg', payload: { type: 'exec_command_end', process_id: '9' } })), [{ op: 'remove', sessionId: '9' }]);
  });

  S.it('readAppended cuts at the last newline and never splits a character', async () => {
    const f = cx_file();
    const content = 'abc\nde\u00e9f\npartial';
    fs.writeFileSync(f, content);
    const total = Buffer.byteLength(content);
    const all = await readAppended(f, 0, total, cx_reader);
    assert.deepEqual(all, { text: 'abc\nde\u00e9f\n', consumed: Buffer.byteLength('abc\nde\u00e9f\n') });
    assert.deepEqual(await readAppended(f, 0, 3, cx_reader), { text: '', consumed: 0 });
    const cut = Buffer.byteLength('abc\nde') + 1; // ends inside the two-byte character
    assert.deepEqual(await readAppended(f, 0, cut, cx_reader), { text: 'abc\n', consumed: 4 });
    assert.deepEqual(await readAppended(f, 5, 5, cx_reader), { text: '', consumed: 0 });
  });

  S.it('increment: start then end, after the turn is closed', async () => {
    // A closed turn (TURN_START then TURN_END) is the representative case: the bug is that Codex reads Idle once its turn ends.
    const f = cx_file();
    fs.writeFileSync(f, cx_line(cx_chat));
    const w = cx_world();
    const session = cx_session();
    w.b.recordEvidence(session, S.EVIDENCE.AGENT_TURN_START, Date.now(), 'hook-start');
    w.b.recordEvidence(session, S.EVIDENCE.AGENT_TURN_END, Date.now(), 'hook-stop');
    let prev = await cx_call(w, session, f, undefined);
    assert.deepEqual(cx_ids(session), []);
    fs.appendFileSync(f, cx_line(cx_start(1835)));
    prev = await cx_call(w, session, f, prev);
    const x = w.b.verdictFor(session);
    assert.equal(x.status, 'running');
    assert.equal(x.reason, 'background:terminal');
    assert.deepEqual(cx_ids(session), ['codex-exec:1835']);
    assert.ok(w.dirty.n > 0);
    fs.appendFileSync(f, cx_line(cx_end(1835)));
    // prev is passed, so the appended end record is also growth evidence (a probable turn); the background entry is what must go.
    await cx_call(w, session, f, prev);
    assert.notEqual(w.b.verdictFor(session).reason, 'background:terminal');
    assert.deepEqual(cx_ids(session), []);
  });

  S.it('growth evidence is synchronous and kept when the read fails', async () => {
    const f = cx_file();
    fs.writeFileSync(f, cx_line(cx_chat));
    const w = cx_world({ readRange: () => Promise.reject(new Error('EIO boom')) });
    const session = cx_session();
    w.b.recordEvidence(session, S.EVIDENCE.AGENT_TURN_START, Date.now(), 'hook-start');
    w.b.recordEvidence(session, S.EVIDENCE.AGENT_TURN_END, Date.now(), 'hook-stop');
    const ledger = session._statusLedger;
    const before = ledger.lastAgentEvidenceAt;
    const at = Date.now() + 5000;
    w.b.observeCodexRollout(session, f, undefined, 10, at);
    assert.equal(ledger.lastAgentEvidenceAt, before, 'a first call (no prevSize) records no growth');
    await cx_settle(session);
    w.b.observeCodexRollout(session, f, 10, 20, at);
    assert.ok(ledger.lastAgentEvidenceAt >= at, 'growth recorded synchronously, before any read settles');
    await cx_settle(session);
    assert.equal(w.diag.filter((r) => r.kind === 'codex-rollout-scan-failed').length, 1, 'same error reported once');
  });

  S.it('a baseline applies no adds; later adds count unless their id already ended', async () => {
    const f = cx_file();
    fs.writeFileSync(f, cx_line(cx_start(5)) + cx_line(cx_start(6)) + cx_line(cx_end(5)));
    const w = cx_world();
    const session = cx_session();
    let prev = await cx_call(w, session, f, undefined);
    assert.deepEqual(cx_ids(session), []);
    fs.appendFileSync(f, cx_line(cx_start(7)));
    prev = await cx_call(w, session, f, prev);
    assert.deepEqual(cx_ids(session), ['codex-exec:7']);
    fs.appendFileSync(f, cx_line(cx_start(5)));
    await cx_call(w, session, f, prev);
    assert.deepEqual(cx_ids(session), ['codex-exec:7']);
  });

  S.it('a partial line waits for its newline', async () => {
    const f = cx_file();
    fs.writeFileSync(f, cx_line(cx_chat));
    const w = cx_world();
    const session = cx_session();
    let prev = await cx_call(w, session, f, undefined);
    const full = cx_line(cx_start(42));
    fs.appendFileSync(f, full.slice(0, 40));
    prev = await cx_call(w, session, f, prev);
    assert.deepEqual(cx_ids(session), []);
    fs.appendFileSync(f, full.slice(40));
    prev = await cx_call(w, session, f, prev);
    assert.deepEqual(cx_ids(session), ['codex-exec:42']);
    await cx_call(w, session, f, prev);
    assert.deepEqual(cx_ids(session), ['codex-exec:42']);
    assert.equal(w.diag.filter((r) => /failed|error/.test(r.kind)).length, 0);
  });

  S.it('a replaced (smaller) file re-baselines and keeps entries unless its tail ends them', async () => {
    const f = cx_file();
    fs.writeFileSync(f, cx_line(cx_chat) + cx_line(cx_chat));
    const w = cx_world();
    const session = cx_session();
    let prev = await cx_call(w, session, f, undefined);
    fs.appendFileSync(f, cx_line(cx_start(7)) + cx_line(cx_start(8)));
    prev = await cx_call(w, session, f, prev);
    assert.deepEqual(cx_ids(session).sort(), ['codex-exec:7', 'codex-exec:8']);
    fs.writeFileSync(f, cx_line(cx_end(8)));
    await cx_call(w, session, f, 1);
    assert.deepEqual(cx_ids(session), ['codex-exec:7']);
  });

  S.it('one read in flight: three calls cause two reads', async () => {
    const f = cx_file();
    fs.writeFileSync(f, cx_line(cx_chat));
    const gates = [];
    let reads = 0;
    // The second read's entry is signalled explicitly by the reader itself rather than
    // inferred from a scheduler-turn count. `enteredSecondRead` is a deferred; the read body
    // resolves it on entry.
    let enteredSecondRead;
    const secondReadEntered = new Promise((resolve) => { enteredSecondRead = resolve; });
    const readRange = (...args) => {
      reads += 1;
      const readNumber = reads;
      if (readNumber === 2) enteredSecondRead();
      return new Promise((resolve) => { gates.push(() => resolve(cx_reader(...args))); });
    };
    const w = cx_world({ readRange });
    const session = cx_session();
    w.b.observeCodexRollout(session, f, undefined, cx_size(f), Date.now());
    fs.appendFileSync(f, cx_line(cx_start(3)));
    w.b.observeCodexRollout(session, f, 1, cx_size(f), Date.now());
    w.b.observeCodexRollout(session, f, 2, cx_size(f), Date.now());
    assert.equal(reads, 1);
    // The first read is held across far more scheduler turns than any completion guess would
    // have covered. This is deliberately NOT synchronization and NOT a time budget: the point of
    // these turns is to show the one-read-in-flight contract survives scheduling delay -- the
    // second call coalesces into the pending request instead of starting a read, and no
    // completion is applied while the first read is still outstanding.
    await cx_turns(128);
    assert.equal(reads, 1, 'a held read must not be joined by a second read however long the caller waits');
    assert.ok(session._codexBgPending, 'the third call is retained as the latest pending request');
    assert.equal(session._codexBgScan, undefined, 'no scan state is committed while the first read is held');
    assert.deepEqual(cx_ids(session), [], 'no background id is applied before the read completes');
    gates.shift()();
    // No turn-count spin here: the read body itself signals entry. This await is deliberately
    // unbounded because the signal is produced synchronously by the runtime's own coalescing
    // path; if it never arrives the file's tier budget is the hang guard, not a private deadline.
    await secondReadEntered;
    assert.equal(reads, 2);
    gates.shift()();
    await cx_settle(session);
    assert.equal(reads, 2);
    assert.deepEqual(cx_ids(session), ['codex-exec:3']);
  });

  S.it('a held incremental read is not treated as complete by scheduler turns alone', async () => {
    // F5's discriminating case. The reader behaves normally for the baseline scan and then holds
    // the incremental read behind an explicit release, so the outcome depends only on the release
    // -- never on how fast the filesystem happens to be. The retired cx_settle (50 scheduler turns
    // then one more) returns while the read is still held, so its next assertion reads an empty
    // background set; the condition wait cannot return until the read has actually completed.
    const f = cx_file();
    fs.writeFileSync(f, cx_line(cx_chat));
    const session = cx_session();
    let releaseIncrement = null;
    let incrementalReads = 0;
    const readRange = (p, start, end) => {
      if (session._codexBgScan === undefined) return cx_reader(p, start, end); // baseline: the real reader
      incrementalReads += 1;
      return new Promise((resolve, reject) => {
        releaseIncrement = () => cx_reader(p, start, end).then(resolve, reject);
      });
    };
    const w = cx_world({ readRange });
    // Fully settle the baseline before the hold exists, so the held read below is unambiguously
    // the incremental one.
    let prev = await cx_call(w, session, f, undefined);
    // cx_call's own settle is the condition wait; this second, offset-qualified wait makes the
    // baseline's completion explicit, so a replay that still used the retired 50-turn cx_settle
    // cannot go red merely because a slow filesystem left the baseline in flight (the red this case
    // must show is the HELD incremental read, never baseline timing).
    await S.waitFor(
      () => !session._codexBgReading && !session._codexBgPending && session._codexBgScan?.offset === prev,
      { label: 'baseline scan committed up to prev' },
    );
    assert.equal(incrementalReads, 0, 'the baseline scan is not the read this case holds');

    const appended = cx_line(cx_start(1835));
    fs.appendFileSync(f, appended);
    const size = cx_size(f);
    // The real runtime trigger for the incremental read: without this call the hold is never
    // entered, incrementalReads stays 0 and cx_settle resolves immediately.
    w.b.observeCodexRollout(session, f, prev, size, Date.now());
    let settled = false;
    const settling = cx_settle(session).then(() => { settled = true; });
    let released = false;
    try {
      // Explicitly more scheduler turns than the retired 50-turn budget, spent while the read is
      // held. These turns are not synchronization and not a time budget: they exist to show that a
      // turn count cannot stand in for the read's completion.
      await cx_turns(128);
      assert.equal(incrementalReads, 1, 'exactly one incremental read was started');
      assert.equal(settled, false, 'completion must not be reported while the incremental read is held');
      assert.equal(session._codexBgReading, true, 'the runtime still knows a read is in flight');
      assert.deepEqual(cx_ids(session), [], 'no background id is applied before the read completes');
    } finally {
      // Unblock the held read no matter how the assertions above ended, then wait for the real
      // completion condition rather than a turn count.
      if (releaseIncrement) { released = true; releaseIncrement(); }
      await S.waitFor(
        () => !session._codexBgReading && !session._codexBgPending,
        { label: 'held incremental read released and settled' },
      );
    }
    await settling;
    assert.equal(released, true, 'the held read was actually released');
    assert.equal(settled, true, 'the condition wait settles once the read completes');
    assert.equal(session._codexBgReading, false, 'no read is left in flight');
    assert.deepEqual(cx_ids(session), ['codex-exec:1835']);
    // The scan offset advanced by exactly the bytes the incremental read consumed, so the hold
    // delayed the read without corrupting what it committed.
    const committed = session._codexBgScan;
    assert.equal(committed.path, f);
    assert.equal(committed.offset, size, 'the committed offset is the end of the appended start record');
    assert.equal(size - prev, Buffer.byteLength(appended),
      'the appended bytes are exactly the interval the held read covered');
  });

  S.it('end before start in one read adds nothing; start then end in two reads comes and goes', async () => {
    const f = cx_file();
    fs.writeFileSync(f, cx_line(cx_chat));
    const w = cx_world();
    const session = cx_session();
    let prev = await cx_call(w, session, f, undefined);
    w.diag.length = 0;
    fs.appendFileSync(f, cx_line(cx_end(8)) + cx_line(cx_start(8)));
    prev = await cx_call(w, session, f, prev);
    assert.deepEqual(cx_ids(session), []);
    assert.equal(w.diag.filter((r) => r.kind === 'status-background').length, 0);
    fs.appendFileSync(f, cx_line(cx_start(9)));
    prev = await cx_call(w, session, f, prev);
    assert.deepEqual(cx_ids(session), ['codex-exec:9']);
    fs.appendFileSync(f, cx_line(cx_end(9)));
    await cx_call(w, session, f, prev);
    assert.deepEqual(cx_ids(session), []);
  });

  S.it('the ended-id set keeps the newest 256', async () => {
    const f = cx_file();
    fs.writeFileSync(f, cx_line(cx_chat));
    const w = cx_world();
    const session = cx_session();
    let prev = await cx_call(w, session, f, undefined);
    let body = '';
    for (let i = 1; i <= 300; i += 1) body += cx_line(cx_end(i));
    fs.appendFileSync(f, body);
    await cx_call(w, session, f, prev);
    const ended = session._codexBgScan.ended;
    assert.equal(ended.size, 256);
    assert.equal(ended.has('300'), true);
    assert.equal(ended.has('44'), false);
    assert.equal(ended.has('45'), true);
  });

  S.it('restart: restore first, then the log tail', async () => {
    const dir = path.join(root, `store${++seq}`);
    const f = cx_file();
    fs.writeFileSync(f, cx_line(cx_chat));
    const st1 = createStore({ dir });
    const w1 = cx_world({ store: st1 });
    const a = cx_session();
    let prev = await cx_call(w1, a, f, undefined);
    fs.appendFileSync(f, cx_line(cx_start(6)));
    prev = await cx_call(w1, a, f, prev);
    assert.deepEqual(cx_ids(a), ['codex-exec:6']);
    const originalRecord = await st1.read('cx1');
    assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'cx1.json'), 'utf8')).entries.length, 1);

    // Each alternate restart needs its OWN seeded store: the first scenario's tail legitimately
    // removes the 6 entry (persistBackground store.remove on an emptied set), and reusing that
    // mutated store would make the later scenarios pass only because of w1's leftovers rather than
    // their own restore. `originalRecord` is the snapshot w1 persisted -- one entry, codex-exec:6.
    assert.equal(originalRecord.entries.length, 1);
    assert.equal(originalRecord.entries[0].id, 'codex-exec:6');
    const seedStore = async (label) => {
      const seededDir = path.join(root, `store-${label}-${++seq}`);
      const store = createStore({ dir: seededDir });
      const written = await store.write('cx1', originalRecord);
      assert.equal(written.ok, true, `seeding the ${label} store must succeed`);
      assert.equal((await store.read('cx1')).entries.length, 1, `the ${label} store starts with the restored entry`);
      return store;
    };

    // A tail that ends 6 removes the restored entry (the add, if any, came before the restore settled).
    const endStore = await seedStore('end');
    const copyEnd = cx_file();
    fs.writeFileSync(copyEnd, fs.readFileSync(f) + cx_line(cx_end(6)));
    const w2 = cx_world({ store: endStore });
    const b = cx_session();
    w2.b.verdictFor(b);
    await cx_call(w2, b, copyEnd, undefined);
    assert.deepEqual(cx_ids(b), []);
    // The removal is persisted, not just applied in memory: the emptied set is deleted from disk.
    assert.equal(await endStore.read('cx1'), null);

    // A tail that holds nothing for 6 (the start record is outside the baseline window): the restored entry stays.
    const quietStore = await seedStore('quiet');
    const copyQuiet = cx_file();
    fs.writeFileSync(copyQuiet, cx_line(cx_chat) + cx_line(cx_chat));
    const w3 = cx_world({ store: quietStore });
    const c = cx_session();
    w3.b.verdictFor(c);
    await cx_call(w3, c, copyQuiet, undefined);
    const x = w3.b.verdictFor(c);
    assert.deepEqual(cx_ids(c), ['codex-exec:6']);
    assert.equal(x.status, 'running');
    assert.equal(x.reason, 'background:terminal');

    // A baseline tail holding only a start (a dead earlier Codex process) adds nothing.
    const staleStore = await seedStore('stale');
    const copyStale = cx_file();
    fs.writeFileSync(copyStale, cx_line(cx_chat) + cx_line(cx_start(4)));
    const w4 = cx_world({ store: staleStore });
    const e = cx_session();
    w4.b.verdictFor(e);
    await cx_call(w4, e, copyStale, undefined);
    assert.equal(cx_ids(e).includes('codex-exec:4'), false);
  });
  S.it('a held rollout background entry marks the session heartbeat-dirty every tick; hook entries and an empty set do not', async () => {
    const f = cx_file();
    fs.writeFileSync(f, cx_line(cx_chat));
    const w = cx_world();
    const session = cx_session();
    w.b.recordEvidence(session, S.EVIDENCE.AGENT_TURN_START, Date.now(), 'hook-start');
    w.b.recordEvidence(session, S.EVIDENCE.AGENT_TURN_END, Date.now(), 'hook-stop');
    let prev = await cx_call(w, session, f, undefined);
    fs.appendFileSync(f, cx_line(cx_start(6)));
    prev = await cx_call(w, session, f, prev);
    assert.deepEqual(cx_ids(session), ['codex-exec:6']);
    let now = Date.now();
    w.b.timeDrivenTick([session], now); // settles the verdict key
    const before = w.dirty.n;
    for (let i = 1; i <= 3; i += 1) w.b.timeDrivenTick([session], now + i * 3000);
    assert.ok(w.dirty.n - before >= 3, `${w.dirty.n - before} marks over 3 ticks`);

    fs.appendFileSync(f, cx_line(cx_end(6)));
    await cx_call(w, session, f, prev);
    assert.deepEqual(cx_ids(session), []);
    now += 20_000;
    w.b.timeDrivenTick([session], now); // settles any verdict change from the removal
    const after7b = w.dirty.n;
    for (let i = 1; i <= 3; i += 1) w.b.timeDrivenTick([session], now + i * 3000);
    assert.equal(w.dirty.n, after7b, 'no marks once the entry is gone');

    // A Claude Stop snapshot declaring a shell (source hook) is not heartbeat-polled.
    const h = cx_world();
    const hs = cx_session({ id: 'cl1' });
    h.b.recordEvidence(hs, S.EVIDENCE.AGENT_TURN_START, Date.now(), 'hook-start');
    h.b.recordEvidence(hs, S.EVIDENCE.AGENT_TURN_END, Date.now(), 'hook-stop', { backgroundTasks: [S.shell('b1')] });
    assert.equal(hs._statusLedger.background.size, 1);
    assert.notEqual([...hs._statusLedger.background.values()][0].source, 'rollout');
    const t2 = Date.now();
    h.b.timeDrivenTick([hs], t2);
    const hb = h.dirty.n;
    for (let i = 1; i <= 3; i += 1) h.b.timeDrivenTick([hs], t2 + i * 3000);
    assert.equal(h.dirty.n, hb, 'hook entry does not mark dirty');
  });
});

S.describe('quiet vs active', () => {
  const { BG_QUIET_MS } = require('../../../lib/session-status-ledger');
  const entry = (l, id = 'b1') => l.background.get(id);

  S.it('activeAt = firstSeenAt on creation; a re-declaration never moves it', () => {
    const l = S.mk();
    S.stop(l, 0, [S.shell('b1')]);
    assert.equal(entry(l).activeAt, T0);
    assert.equal(entry(l).activeAt, entry(l).firstSeenAt);
    S.stop(l, 10 * S.MIN, [S.shell('b1')]);
    assert.equal(entry(l).activeAt, T0);
  });

  S.it('backgroundActive flips at 30 min; backgroundLive stays true', () => {
    const l = S.mk();
    S.stop(l, 0, [S.shell('b1')]);
    assert.equal(BG_QUIET_MS, 30 * S.MIN);
    assert.equal(l.backgroundActive(T0 + 29 * S.MIN), true);
    assert.equal(l.backgroundActive(T0 + 30 * S.MIN), false);
    assert.equal(l.backgroundLive(T0 + 29 * S.MIN), true);
    assert.equal(l.backgroundLive(T0 + 30 * S.MIN), true);
  });

  S.it('markBackgroundActive extends activity; an older mark is a no-op', () => {
    const l = S.mk();
    S.stop(l, 0, [S.shell('b1')]);
    assert.equal(l.markBackgroundActive(e => e.type === 'shell', T0 + 20 * S.MIN), 1);
    assert.equal(l.backgroundActive(T0 + 49 * S.MIN), true);
    assert.equal(l.markBackgroundActive(e => e.type === 'shell', T0 + 10 * S.MIN), 0);
    assert.equal(entry(l).activeAt, T0 + 20 * S.MIN);
  });

  S.it('observeBackgroundOutput growth rule', () => {
    const l = S.mk();
    S.stop(l, 0, [S.shell('b1')]);
    assert.equal(l.observeBackgroundOutput('nope', { size: 5, mtimeMs: 1 }, T0), false);
    assert.equal(l.observeBackgroundOutput('b1', { size: 0, mtimeMs: T0 }, T0 + 5 * S.MIN), false);
    assert.equal(entry(l).activeAt, T0);
    assert.equal(l.observeBackgroundOutput('b1', { size: 12, mtimeMs: T0 + 5 * S.MIN }, T0 + 5 * S.MIN), true);
    assert.equal(entry(l).activeAt, T0 + 5 * S.MIN);
    assert.equal(l.observeBackgroundOutput('b1', { size: 12, mtimeMs: T0 + 5 * S.MIN }, T0 + 6 * S.MIN), false);
    assert.equal(entry(l).activeAt, T0 + 5 * S.MIN);
    assert.equal(l.observeBackgroundOutput('b1', { size: 12, mtimeMs: T0 + 9 * S.MIN }, T0 + 9 * S.MIN), true);
    assert.equal(entry(l).activeAt, T0 + 9 * S.MIN);
  });

  S.it('a subagent is never quiet; view.quiet counts only shells', () => {
    const l = S.mk();
    S.stop(l, 0, [{ id: 'a1', type: 'subagent', status: 'running', description: 'x' }, S.shell('b1')]);
    const now = T0 + 90 * S.MIN;
    assert.equal(l.backgroundQuiet(entry(l, 'a1'), now), false);
    assert.equal(l.backgroundView(now).quiet, 1);
    l.markBackgroundActive(e => e.id === 'b1', now);
    assert.equal(l.backgroundView(now).quiet, 0);
  });

  S.it('snapshot/restore round-trips; missing activeAt restores as now', () => {
    const l = S.mk();
    S.stop(l, 0, [S.shell('b1')]);
    l.markBackgroundActive(() => true, T0 + 7 * S.MIN);
    l.observeBackgroundOutput('b1', { size: 33, mtimeMs: T0 + 6 * S.MIN }, T0 + 6 * S.MIN);
    const snap = l.backgroundSnapshot(T0 + 8 * S.MIN);
    assert.equal(snap.entries[0].activeAt, T0 + 7 * S.MIN);
    const l2 = S.mk();
    assert.equal(l2.restoreBackground(snap, T0 + 9 * S.MIN), 1);
    assert.equal(entry(l2).activeAt, T0 + 7 * S.MIN);
    assert.equal(entry(l2).outSize, 33);
    assert.equal(entry(l2).outMtimeMs, T0 + 6 * S.MIN);
    delete snap.entries[0].activeAt;
    const l3 = S.mk();
    l3.restoreBackground(snap, T0 + 9 * S.MIN);
    assert.equal(entry(l3).activeAt, T0 + 9 * S.MIN);
  });

  S.it('backgroundView tasks carry activeAt and quiet', () => {
    const l = S.mk();
    S.stop(l, 0, [S.shell('b1')]);
    const t = l.backgroundView(T0 + 31 * S.MIN).tasks[0];
    assert.equal(t.activeAt, T0);
    assert.equal(t.quiet, true);
    assert.equal(l.backgroundView(T0 + S.MIN).tasks[0].quiet, false);
  });

  S.it('a shell re-declared every 72 s stays live, goes quiet at 30 min, and does not expire inside its 2 h 5 min grant', () => {
    // Re-declaration never moves expiresAt past firstSeenAt + BG_SHELL_MAX_MS (only renewBackground does), so the window
    // asserted here ends at the grant; past it the entry expires and the next snapshot declares a fresh one.
    const l = S.mk();
    for (let i = 0; i < 200; i += 1) {
      const dt = i * 72 * SEC_MS;
      if (dt >= S.BG_SHELL_MAX_MS) break;
      S.stop(l, dt, [S.shell('b1')]);
      assert.equal(l.backgroundLive(T0 + dt), true);
      assert.equal(l.backgroundActive(T0 + dt), dt < 30 * S.MIN, `i=${i}`);
      assert.equal(l.backgroundView(T0 + dt).quiet, dt >= 30 * S.MIN ? 1 : 0);
    }
    assert.equal(S.rows(l, 'status-background-expired').length, 0);
  });
});

S.describe('evidence wiring', () => {
  function world({ fsp = null, taskOutputPathFor } = {}) {
    const diag = [];
    const b = S.createBindings({
      providerIdForSession: () => 'claude-code', recordDiagnostic: (id, kind, payload) => diag.push({ kind, payload }), markHeartbeatDirty: () => {},
      wakeQueue: () => {}, detectorFor: () => null, mouseProvoked: () => false, markTurnClosed: () => {},
      broadcastList: () => {}, maybeAutoNudge: () => false, scheduleBackstop: () => {}, stallDefaultMs: () => 600000,
      restoreStarting: () => false, isLiveTerminal: () => true, hasPendingWake: () => false, fsp, taskOutputPathFor,
    });
    const session = { id: 's1', type: 'pty', ptyProcess: {} };
    const ledger = b.ledgerFor(session);
    ledger.record(S.EVIDENCE.AGENT_TURN_START, { at: T0 + SEC_MS });
    S.stop(ledger, 5 * SEC_MS, [S.shell('b1')]);
    diag.length = 0;
    return { b, session, ledger, diag };
  }
  const act = (w) => w.ledger.background.get('b1').activeAt;
  const cpu = (w, dt, ms) => w.b.applyProcessShape(w.session, { descendantGroupLeaderCount: 1, descendantCpuTimeMs: ms, sampledAt: T0 + dt });
  const unreadable = (w) => w.diag.filter(r => r.kind === 'status-background-output-unreadable');

  S.it('a CPU delta above the floor marks active; a small one does not; a negative delta re-baselines', () => {
    const w = world();
    const first = act(w);
    cpu(w, 60 * SEC_MS, 1000);
    assert.equal(act(w), first, 'first sample only baselines');
    cpu(w, 120 * SEC_MS, 5000);
    assert.equal(act(w), T0 + 120 * SEC_MS);
    cpu(w, 180 * SEC_MS, 5013);
    assert.equal(act(w), T0 + 120 * SEC_MS, '13 ms is below the floor');
    cpu(w, 240 * SEC_MS, 1000);
    assert.equal(act(w), T0 + 120 * SEC_MS, 'negative delta only re-baselines');
    cpu(w, 300 * SEC_MS, 5000);
    assert.equal(act(w), T0 + 300 * SEC_MS);
  });

  S.it('observeTaskOutputs marks on growth, records one diagnostic per 10 min on errors, skips without a path or fsp', async () => {
    const w = world({ fsp: { stat: async () => ({ size: 40, mtimeMs: 5 }) }, taskOutputPathFor: () => '/x' });
    await w.b.observeTaskOutputs(w.session, T0 + 60 * SEC_MS);
    assert.equal(act(w), T0 + 60 * SEC_MS);
    const e = Object.assign(new Error('nope'), { code: 'ENOENT' });
    const w2 = world({ fsp: { stat: async () => { throw e; } }, taskOutputPathFor: () => '/x' });
    const first = act(w2);
    for (let i = 0; i < 3; i += 1) await w2.b.observeTaskOutputs(w2.session, T0 + (60 + i) * SEC_MS);
    assert.equal(act(w2), first);
    assert.equal(unreadable(w2).length, 1);
    assert.deepEqual(unreadable(w2)[0].payload, { id: 'b1', code: 'ENOENT' });
    let calls = 0;
    const w3 = world({ fsp: { stat: async () => { calls += 1; return { size: 1, mtimeMs: 1 }; } }, taskOutputPathFor: () => '' });
    await w3.b.observeTaskOutputs(w3.session, T0 + 60 * SEC_MS);
    assert.equal(calls, 0);
    const w4 = world({ fsp: null, taskOutputPathFor: () => '/x' });
    await w4.b.observeTaskOutputs(w4.session, T0 + 60 * SEC_MS);
  });

  S.it('claudeTaskOutputPathFor builds the Claude task output path and rejects unsafe ids', () => {
    const encode = (cwd) => cwd.replace(/[^a-zA-Z0-9]/g, '-');
    const o = { uid: 501, encodeClaudeProjectEntry: encode };
    const s = { cwd: '/Users/example/ws/project/.claude/worktrees/gateway', agentSessionId: '5e5526bd-5e55-45f5-86c3-5f7a0e346a4d' };
    assert.equal(S.claudeTaskOutputPathFor(s, 'b1zspwzzy', o), '/tmp/claude-501/-Users-example-ws-project--claude-worktrees-gateway/5e5526bd-5e55-45f5-86c3-5f7a0e346a4d/tasks/b1zspwzzy.output');
    for (const id of ['a/b', '..', '']) assert.equal(S.claudeTaskOutputPathFor(s, id, o), '');
    assert.equal(S.claudeTaskOutputPathFor({ cwd: '/x' }, 'b1', o), '');
  });

  S.it('output growth every 90 s and CPU delta (4 s per 60 s, above the 5%-of-interval floor) every 60 s for 3 h never goes quiet', async () => {
    let size = 0;
    const w = world({ fsp: { stat: async () => ({ size, mtimeMs: size }) }, taskOutputPathFor: () => '/x' });
    for (let t = 60; t <= 3 * 3600; t += 60) {
      if (t % 90 === 0) size += 10;
      cpu(w, t * SEC_MS, t * 4000 / 60);
      await w.b.observeTaskOutputs(w.session, T0 + t * SEC_MS);
      assert.equal(w.ledger.backgroundActive(T0 + t * SEC_MS), true, `t=${t}`);
      if (t === 2 * 3600 + 5 * 60 + 60) assert.equal(w.ledger.backgroundLive(T0 + t * SEC_MS), true);
    }
  });

  S.it('unreadable output and no CPU field: activeAt stays; quiet after BG_QUIET_MS; one diagnostic per 10 min', async () => {
    const e = Object.assign(new Error('no'), { code: 'EACCES' });
    const w = world({ fsp: { stat: async () => { throw e; } }, taskOutputPathFor: () => '/x' });
    const first = act(w);
    for (let t = 60; t <= 29 * 60; t += 60) {
      w.b.applyProcessShape(w.session, { descendantGroupLeaderCount: 1, sampledAt: T0 + t * SEC_MS });
      await w.b.observeTaskOutputs(w.session, T0 + t * SEC_MS);
    }
    assert.equal(act(w), first);
    assert.equal(w.ledger.backgroundActive(T0 + 29 * S.MIN), true);
    assert.equal(w.ledger.backgroundActive(T0 + first - T0 + S.BG_QUIET_MS), false);
    assert.equal(unreadable(w).length, 3, '29 min => windows at 1, 11, 21 min');
  });
});

// The shared chip/pill/hover helper renders quiet shells. Folded here (test-file-count ratchet).
S.describe('background-work quiet text', () => {
  const BW = require('../../../public/js/background-work.js');
  const fs = require('node:fs');
  const path = require('node:path');
  const NOW = 1_800_000_000_000;
  const AGE = NOW - (3 * 3600 + 14 * 60) * 1000;
  const sh = (quiet) => ({ type: 'shell', label: 'sleep 9', since: AGE, quiet, activeAt: AGE });
  
  function fakeDoc() {
    const mk = () => ({
      style: {}, dataset: {}, children: [], textContent: '',
      append(...c) { this.children.push(...c); },
      appendChild(c) { this.children.push(c); return c; },
    });
    return { createElement: mk };
  }
  
    S.it('single shell quiet vs active', () => {
    assert.strictEqual(BW.pillText({ count: 1, tasks: [sh(true)] }, NOW), 'bg shell · quiet 3h 14m');
    assert.strictEqual(BW.pillText({ count: 1, tasks: [sh(false)] }, NOW), 'bg shell');
    assert.strictEqual(BW.pillText({ count: 1, types: { shell: 1 } }, NOW), 'bg shell');
  });
  
    S.it('multiple tasks', () => {
    assert.strictEqual(BW.pillText({ count: 3, tasks: [sh(true), sh(true), sh(true)] }, NOW), 'bg ×3 · quiet');
    assert.strictEqual(BW.pillText({ count: 3, tasks: [sh(true), sh(true), sh(false)] }, NOW), 'bg ×3');
  });
  
    S.it('titleLines, tooltipBody, no innerHTML', () => {
    const work = { count: 2, tasks: [sh(true), sh(false)] };
    const lines = BW.titleLines(work, NOW).split('\n');
    assert.match(lines[0], / · quiet 3h 14m$/);
    assert.doesNotMatch(lines[1], /quiet/);
    const fmt = { cap: (t) => String(t), age: (ts) => 'A' + ts }; // fmt.age takes a timestamp, like stream-view _tooltipAge
    const body = BW.tooltipBody(fakeDoc(), work, fmt);
    const [q, a] = body.children;
    assert.ok(q.children.some((c) => c.textContent === 'quiet A' + work.tasks[0].activeAt), 'quiet span carries the activeAt timestamp to fmt.age');
    assert.ok(!a.children.some((c) => c.textContent.startsWith('quiet ')));
    const src = fs.readFileSync(path.join(S.__dirname, '../public/js/background-work.js'), 'utf8');
    assert.ok(!src.includes('innerHTML'));
  });
});

// The Stop-time quiet ask. Every read takes
// an explicit `now`, so the whole ladder is proven without a clock, a timer or a signal.
S.describe('quiet nudge ladder', () => {
  const ids = ['s1', 's2', 's3', 's4'];
  const shells = (...list) => list.map((id) => S.shell(id));
  // The ask doubles per task -- 30 min, 1 h, 2 h, 4 h...
  const due = (l, dt, opts) => l.backgroundNudges(T0 + dt, opts).map((d) => d.id);

  S.it('the ladder doubles from 30 min; activity after a nudge starts a fresh spell', () => {
    const l = S.mk();
    S.stop(l, 0, shells('b1'));
    assert.deepEqual(due(l, 29 * S.MIN), [], 'not yet quiet for BG_QUIET_MS');
    const first = l.backgroundNudges(T0 + 30 * S.MIN);
    assert.deepEqual(first.map((d) => d.id), ['b1']);
    assert.equal(first[0].nudgeCount, 0, 'the first ask is rung 0');
    assert.equal(first[0].quietForMs, 30 * S.MIN);
    assert.equal(first[0].deadlineMs, null);
    assert.equal(l.noteBackgroundNudged(['b1'], T0 + 30 * S.MIN), 1);
    assert.deepEqual(due(l, 45 * S.MIN), []);
    assert.deepEqual(due(l, 59 * S.MIN), []);
    const second = l.backgroundNudges(T0 + 60 * S.MIN);
    assert.deepEqual(second.map((d) => d.id), ['b1'], 'rung 1 fires at 2 x BG_QUIET_MS');
    assert.equal(second[0].nudgeCount, 1);
    l.noteBackgroundNudged(['b1'], T0 + 60 * S.MIN);
    assert.deepEqual(due(l, 119 * S.MIN), []);
    assert.deepEqual(due(l, 120 * S.MIN), ['b1'], 'rung 2 fires at 4 x BG_QUIET_MS');

    // a re-declaration carries the ladder (the id never left the set)
    const kept = S.mk();
    S.stop(kept, 0, shells('b1'));
    kept.noteBackgroundNudged(['b1'], T0 + 30 * S.MIN);
    S.stop(kept, 45 * S.MIN, shells('b1'));
    assert.deepEqual(due(kept, 59 * S.MIN), []);
    assert.deepEqual(due(kept, 60 * S.MIN), ['b1']);

    // process evidence after a nudge resets the ladder: the next ask is 30 min after the new activeAt
    const m = S.mk();
    S.stop(m, 0, shells('b1'));
    m.noteBackgroundNudged(['b1'], T0 + 30 * S.MIN);
    assert.equal(m.markBackgroundActive(() => true, T0 + 40 * S.MIN), 1);
    assert.deepEqual(due(m, 69 * S.MIN), []);
    assert.deepEqual(due(m, 70 * S.MIN), ['b1']);

    // output growth resets it the same way
    const g = S.mk();
    S.stop(g, 0, shells('b1'));
    g.noteBackgroundNudged(['b1'], T0 + 30 * S.MIN);
    assert.equal(g.observeBackgroundOutput('b1', { size: 10, mtimeMs: T0 + 50 * S.MIN }, T0 + 50 * S.MIN), true);
    assert.deepEqual(due(g, 79 * S.MIN), []);
    assert.deepEqual(due(g, 80 * S.MIN), ['b1']);
  });

  S.it('oldest quiet first, at most 3 per Stop; never a leased, non-shell or active entry', () => {
    const l = S.mk();
    S.stop(l, 0, shells('s1'));
    S.stop(l, 10 * S.MIN, shells('s1', 's2'));
    S.stop(l, 20 * S.MIN, shells('s1', 's2', 's3'));
    S.stop(l, 30 * S.MIN, shells(...ids));
    // a leased (screen-derived) entry and a non-shell entry are never asked about
    S.rec(l, S.EVIDENCE.AGENT_BACKGROUND_TASK, 40 * S.MIN, { meta: { op: 'add', id: 'L1', type: 'shell', leaseMs: 3600_000 } });
    S.rec(l, S.EVIDENCE.AGENT_BACKGROUND_TASK, 40 * S.MIN, { meta: { op: 'add', id: 'm1', type: 'monitor', expiresInMs: 6 * 3600_000 } });
    assert.equal(l.markBackgroundActive((e) => e.id === 's4', T0 + 80 * S.MIN), 1);
    const now = T0 + 90 * S.MIN;
    assert.deepEqual(l.backgroundNudges(now).map((d) => d.id), ['s1', 's2', 's3'], 'oldest activeAt first, capped at 3');
    const all = l.backgroundNudges(now, { max: 10 }).map((d) => d.id);
    assert.deepEqual(all, ['s1', 's2', 's3'], 'L1 is leased, m1 is not a shell, s4 saw activity 10 min ago');
    assert.deepEqual(l.backgroundNudges(now, { max: 2 }).map((d) => d.id), ['s1', 's2']);
  });

  S.it('one nudge row per ask, a retirement row when a nudged entry leaves, none for a never-nudged one', () => {
    const l = S.mk();
    S.stop(l, 0, shells('s1', 's2'));
    l.drainDiagnostics();
    const first = l.backgroundNudges(T0 + 30 * S.MIN);
    assert.deepEqual(first.map((d) => d.id), ['s1', 's2']);
    assert.equal(l.noteBackgroundNudged(first.map((d) => d.id), T0 + 30 * S.MIN), 2);
    assert.deepEqual(S.rows(l, 'status-background-nudged'), [
      { kind: 'status-background-nudged', payload: { id: 's1', nudgeCount: 1, quietForMs: 30 * S.MIN, ageMs: 30 * S.MIN } },
      { kind: 'status-background-nudged', payload: { id: 's2', nudgeCount: 1, quietForMs: 30 * S.MIN, ageMs: 30 * S.MIN } },
    ]);
    // s1 leaves the next Stop's set; s3 is declared and never asked about
    S.stop(l, 31 * S.MIN, shells('s2', 's3'));
    assert.deepEqual(S.rows(l, 'status-background-retired'), [
      { kind: 'status-background-retired', payload: { id: 's1', type: 'shell', via: 'snapshot', ageMs: 31 * S.MIN, quietForMs: 31 * S.MIN, deadlineMs: null, nudgeCount: 1, sinceFirstNudgeMs: S.MIN } },
    ]);
    // A never-nudged HOOK SHELL leaving still writes one row -- with nudgeCount 0 and no nudge instant.
    S.stop(l, 32 * S.MIN, shells('s2'));
    assert.deepEqual(S.rows(l, 'status-background-retired'), [
      { kind: 'status-background-retired', payload: { id: 's3', type: 'shell', via: 'snapshot', ageMs: S.MIN, quietForMs: S.MIN, deadlineMs: null, nudgeCount: 0, sinceFirstNudgeMs: null } },
    ], 'a never-nudged hook shell leaving writes one row with nudgeCount 0');
    // ...but a never-nudged NON-shell writes none: only hook shells and ever-nudged entries report here.
    const ns = S.mk();
    S.stop(ns, 0, [{ id: 'a1', type: 'subagent', status: 'running' }]);
    ns.drainDiagnostics();
    S.stop(ns, S.MIN, []);
    assert.deepEqual(S.rows(ns, 'status-background-retired'), [], 'a never-nudged subagent is not a retirement');
    // an explicit remove reports too, and carries the whole spell's tally
    l.noteBackgroundNudged(['s2'], T0 + 90 * S.MIN);
    l.drainDiagnostics();
    S.rec(l, S.EVIDENCE.AGENT_BACKGROUND_TASK, 90 * S.MIN, { meta: { op: 'remove', id: 's2' } });
    assert.deepEqual(S.rows(l, 'status-background-retired'), [
      { kind: 'status-background-retired', payload: { id: 's2', type: 'shell', via: 'remove', ageMs: 90 * S.MIN, quietForMs: 90 * S.MIN, deadlineMs: null, nudgeCount: 2, sinceFirstNudgeMs: 60 * S.MIN } },
    ]);
    // An absent (null) Stop set means the CLI did not report the set -- the owner retired nothing,
    // so it is NOT a departure and emits no retirement row; a declared end status still does.
    const absent = S.mk();
    S.stop(absent, 0, shells('s1'));
    absent.noteBackgroundNudged(['s1'], T0 + 30 * S.MIN);
    absent.drainDiagnostics();
    S.stop(absent, 33 * S.MIN, null);
    assert.deepEqual(S.rows(absent, 'status-background-retired'), [], 'an absent set is not an empty set');
    const ended = S.mk();
    S.stop(ended, 0, shells('s1'));
    ended.noteBackgroundNudged(['s1'], T0 + 30 * S.MIN);
    ended.drainDiagnostics();
    S.stop(ended, 31 * S.MIN, [{ ...S.shell('s1'), status: 'completed' }]);
    assert.deepEqual(S.rows(ended, 'status-background-retired'), [
      { kind: 'status-background-retired', payload: { id: 's1', type: 'shell', via: 'snapshot', ageMs: 31 * S.MIN, quietForMs: 31 * S.MIN, deadlineMs: null, nudgeCount: 1, sinceFirstNudgeMs: S.MIN } },
    ]);
    const d = S.mk();
    S.stop(d, 0, shells('s1'));
    d.noteBackgroundNudged(['s1'], T0 + 30 * S.MIN);
    d.drainDiagnostics();
    assert.equal(d.dropBackground((e) => e.id === 's1', T0 + 40 * S.MIN, 'process-gone'), 1);
    assert.deepEqual(S.rows(d, 'status-background-retired'), [
      { kind: 'status-background-retired', payload: { id: 's1', type: 'shell', via: 'drop', ageMs: 40 * S.MIN, quietForMs: 40 * S.MIN, deadlineMs: null, nudgeCount: 1, sinceFirstNudgeMs: 10 * S.MIN } },
    ]);
    // expiry keeps its own row: it is not a retirement
    const x = S.mk();
    S.stop(x, 0, shells('s1'));
    x.noteBackgroundNudged(['s1'], T0 + 30 * S.MIN);
    x.drainDiagnostics();
    x.backgroundLive(T0 + S.BG_SHELL_MAX_MS);
    assert.deepEqual(S.rows(x, 'status-background-retired'), []);
  });

  S.it('a wrapped hook shell carries its declared deadline in the retirement row', () => {
    const l = S.mk();
    S.stop(l, 0, [{ ...S.shell('w1'), command: 'tools/bounded.js --deadline-ms 5400000 -- bash tools/test-gate.sh --commit' }]);
    l.drainDiagnostics();
    S.stop(l, S.MIN, []);
    assert.deepEqual(S.rows(l, 'status-background-retired'), [
      { kind: 'status-background-retired', payload: { id: 'w1', type: 'shell', via: 'snapshot', ageMs: S.MIN, quietForMs: S.MIN, deadlineMs: 5400000, nudgeCount: 0, sinceFirstNudgeMs: null } },
    ]);
  });

  S.it('no signal, no timer and no process call anywhere in the path', () => {
    const l = S.mk();
    S.stop(l, 0, shells('s1'));
    const killCalls = [];
    const timerCalls = [];
    const realKill = process.kill;
    const realSetTimeout = globalThis.setTimeout;
    const realSetInterval = globalThis.setInterval;
    process.kill = (...args) => { killCalls.push(args); return true; };
    globalThis.setTimeout = (...args) => { timerCalls.push(args); return 0; };
    globalThis.setInterval = (...args) => { timerCalls.push(args); return 0; };
    try {
      const now = T0 + 31 * S.MIN;
      const first = l.backgroundNudges(now);
      assert.equal(first.length, 1);
      assert.equal(l.noteBackgroundNudged(first.map((e) => e.id), now), 1);
      assert.equal(l.backgroundNudges(now).length, 0, 'the recorded ask is not re-offered');
    } finally {
      process.kill = realKill;
      globalThis.setTimeout = realSetTimeout;
      globalThis.setInterval = realSetInterval;
    }
    assert.deepEqual(killCalls, [], 'backgroundNudges/noteBackgroundNudged never signal');
    assert.deepEqual(timerCalls, [], 'backgroundNudges/noteBackgroundNudged never arm a timer');
  });

  S.it('200 Stops over 50 quiet shells: per-task total never exceeds the doubling bound', () => {
    const l = S.mk();
    const fifty = Array.from({ length: 50 }, (_, i) => `t${i}`);
    const counts = new Map(fifty.map((id) => [id, 0]));
    let perStopMax = 0;
    S.stop(l, 0, fifty.map((id) => S.shell(id)));
    for (let i = 1; i <= 200; i += 1) {
      const now = T0 + i * S.MIN;
      S.stop(l, i * S.MIN, fifty.map((id) => S.shell(id)));
      // BG_SHELL_MAX_MS is a renewal span, not a lifetime -- the process sample keeps a live shell alive.
      l.renewBackground((e) => e.type === 'shell', now);
      const asked = l.backgroundNudges(now);
      perStopMax = Math.max(perStopMax, asked.length);
      for (const d of asked) counts.set(d.id, counts.get(d.id) + 1);
      l.noteBackgroundNudged(asked.map((d) => d.id), now);
    }
    assert.equal(perStopMax, 3, 'never more than 3 tasks per Stop');
    const bound = Math.floor(Math.log2((200 * S.MIN) / S.BG_QUIET_MS)) + 1;
    assert.equal(bound, 3);
    for (const id of fifty) assert.ok(counts.get(id) <= bound, `${id} was asked ${counts.get(id)} times, over the bound ${bound}`);
    assert.equal(counts.get('t0'), bound, 'the oldest task uses the whole ladder inside 200 min');
  });
});