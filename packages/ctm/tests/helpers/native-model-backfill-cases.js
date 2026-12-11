'use strict';

function registerNativeModelBackfillCases({ S, runLead, assert, fs, os, path }) {
  // -------------------------------------------------------------------------------------------
  // The restore-time backfill, driven through the REAL prepareProviderSession -> createProviderSession
  // chain so the whole path is proved: transcript echo -> insert-if-absent row -> the EXISTING sync
  // replay -> `--model <pin>` on the PTY argv. Nothing here is mocked except the store itself and
  // the transcript-source read count.
  // -------------------------------------------------------------------------------------------
  const ECHO_OPEN = '<local-command-stdout>';
  const ECHO_CLOSE = '</local-command-stdout>';

  // Every Claude LEAD spawn carries
  // `--add-dir <dataDir>/worker-reports` (lib/agent-bundle/spawn.js#leadReportsDir), so the PTY argv
  // these cases read starts with that pair. The shared helper resolves it from the harness's pinned
  // CTM_DATA_DIR; a Codex lead never carries it.
  const leadReportsAddDir = runLead.leadReportsAddDir;

  // An in-memory `session_lead_model` row set. `insertLeadModelPinIfAbsent` mirrors the production
  // dep: SQLite's `changes` (1 = inserted, 0 = a row already existed), and it NEVER overwrites.
  function pinStoreFixture() {
    const rows = new Map();
    const inserts = [];
    return {
      rows, inserts,
      dependency(db = {}) {
        return {
          dbModule: {
            getSessionLeadRoute: () => null, getSessionLeadEffort: () => null,
            getSessionLeadModel: (sessionId) => rows.get(sessionId) || null,
            ...(db.dbModule || {}),
          },
          insertLeadModelPinIfAbsent: async ({ ctmSessionId, model, evidenceId }) => {
            inserts.push({ ctmSessionId, model, evidenceId });
            if (rows.has(ctmSessionId)) return 0;
            rows.set(ctmSessionId, { model, processGeneration: 0, source: 'native-command', evidenceId });
            return 1;
          },
          ...db,
        };
      },
    };
  }

  // One confirmation record, in the shape the CLI writes it.
  function echoRecord({ content, sessionId, uuid, shape = 'system' }) {
    const wrapped = `${ECHO_OPEN}${content}${ECHO_CLOSE}`;
    return shape === 'user'
      ? { type: 'user', sessionId, isSidechain: false, uuid, message: { role: 'user', content: wrapped } }
      : { type: 'system', subtype: 'local_command', sessionId, isSidechain: false, uuid, content: wrapped,
        commandRun: { command: 'model', args: '' } };
  }

  function writeTranscriptFile(t, records, name) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-pin-backfill-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const file = path.join(dir, name || 'transcript.jsonl');
    fs.writeFileSync(file, records.map((record) => JSON.stringify(record)).join('\n') + '\n');
    return file;
  }

  // Counts every transcript read the launch performs, so "the step did no I/O" is a measurement and
  // not an inference from the absence of a diagnostic.
  function transcriptReadCounter(t) {
    const source = require('../../lib/transcript-source');
    const reads = [];
    const originalRange = source.readTranscriptRange;
    source.readTranscriptRange = (...args) => { reads.push(args[0]); return originalRange(...args); };
    // The backfill reads a plain file through ONE openTranscriptReader handle, so
    // count the reads made through the returned reader too.
    const originalOpen = source.openTranscriptReader;
    source.openTranscriptReader = async (...args) => {
      const reader = await originalOpen(...args);
      return { ...reader, read: (...r) => { reads.push(args[0]); return reader.read(...r); }, close: () => reader.close() };
    };
    t.after(() => { source.readTranscriptRange = originalRange; source.openTranscriptReader = originalOpen; });
    return reads;
  }

  S.it('A Claude restore with NO pin rebuilds it from the transcript echo and replays --model', async (t) => {
    const transcriptPath = writeTranscriptFile(t, [
      { type: 'assistant', sessionId: 'thread-x', message: { content: [{ type: 'text', text: 'hi' }] } },
      echoRecord({ content: 'Set model to `Fable 5.1`', sessionId: 'thread-x', uuid: 'uuid-fable', shape: 'user' }),
      // The LATEST echo decides, and it is the managed-policy spelling: "(default)" is a VALUE.
      echoRecord({ content: 'Set model to `Opus 5.5 (default)` and saved as your default for new sessions',
        sessionId: 'thread-x', uuid: 'uuid-opus' }),
    ]);
    const reads = transcriptReadCounter(t);
    const pins = pinStoreFixture();
    const out = await runLead.runLeadRouteLaunch({ id: 'tab-lr', _isRestore: true }, {
      preparedLaunchPlan: { resume: { preflight: { transcriptPath } } },
      stateOverrides: { claudeResumeId: 'thread-x' },
      dependencyOverrides: pins.dependency(),
    });
    assert.deepEqual(pins.inserts, [{ ctmSessionId: 'tab-lr', model: 'default', evidenceId: 'transcript:uuid-opus' }]);
    assert.deepEqual(pins.rows.get('tab-lr'),
      { model: 'default', processGeneration: 0, source: 'native-command', evidenceId: 'transcript:uuid-opus' },
      'the row is the weakest writer: insert-if-absent, generation 0, native-command');
    assert.ok(reads.length >= 1, 'the transcript really was read');
    assert.deepEqual(out.spawn.args, [...leadReportsAddDir(), '--resume', 'x', '--model', 'default'], 'the EXISTING sync replay adds the pin');
    assert.deepEqual(out.providerState.args, ['--resume', 'x'], 'the pin never reaches session.args / startup_tasks');
    const order = out.diagnostics.map((d) => d.event)
      .filter((event) => event === 'lead-model-pin-backfill' || event === 'lead-model-launch-pin');
    assert.deepEqual(order, ['lead-model-pin-backfill', 'lead-model-launch-pin'], 'the write is recorded before the replay');
    const backfill = out.diagnostics.find((d) => d.event === 'lead-model-pin-backfill');
    assert.equal(backfill.id, 'tab-lr');
    // The diagnostic also reports the
    // offset the scan started from (`fromBytes`). With no recorded scan row -- this fixture injects
    // none -- that is the full scan, 0, the pre-fix behaviour.
    assert.deepEqual({ ...backfill.detail, scannedBytes: undefined },
      { outcome: 'pinned', model: 'default', display: 'Opus 5.5 (default)', fromBytes: 0, scannedBytes: undefined });
    assert.equal(backfill.detail.scannedBytes, fs.statSync(transcriptPath).size, 'the scan read the whole small file');
    const applied = out.diagnostics.find((d) => d.event === 'lead-model-launch-pin');
    assert.equal(applied.detail.applied, true);
    assert.equal(applied.detail.model, 'default');
  });

  S.it('An echo that names ANOTHER session is not this restore\'s choice', async (t) => {
    const transcriptPath = writeTranscriptFile(t, [
      echoRecord({ content: 'Set model to `Opus 5.5` and saved as your default for new sessions',
        sessionId: 'some-other-thread', uuid: 'uuid-foreign' }),
    ]);
    const pins = pinStoreFixture();
    const out = await runLead.runLeadRouteLaunch({ id: 'tab-lr', _isRestore: true }, {
      preparedLaunchPlan: { resume: { preflight: { transcriptPath } } },
      stateOverrides: { claudeResumeId: 'thread-x' },
      dependencyOverrides: pins.dependency(),
    });
    assert.deepEqual(pins.inserts, [], 'a foreign sessionId never pins');
    assert.deepEqual(out.spawn.args, [...leadReportsAddDir(), '--resume', 'x']);
    assert.equal(out.diagnostics.find((d) => d.event === 'lead-model-pin-backfill').detail.outcome, 'no-echo');
  });

  S.it('The backfill is skipped -- with no pin read, no write and no transcript read -- where it must be', async (t) => {
    const transcriptPath = writeTranscriptFile(t, [
      echoRecord({ content: 'Set model to `Fable 5.1`', sessionId: 'thread-x', uuid: 'uuid-fable' }),
    ]);
    const cases = [
      // A row already exists: the newer/stronger evidence wins and the step does no I/O at all.
      ['a session that already has a pin', { msg: { id: 'tab-lr', _isRestore: true }, seedRow: { model: 'haiku' } }],
      ['a routed lead', { msg: { id: 'tab-lr', _isRestore: true, _launchLeadRoute: { routeId: 'r1', model: 'deepseek-v4p1-flash' } } }],
      ['a delegated worker', { msg: { id: 'tab-lr', _isRestore: true, agentRole: 'worker' } }],
      ['a non-restore create', { msg: { id: 'tab-lr' } }],
      ['a launch that already carries a one-shot override', { msg: { id: 'tab-lr', _isRestore: true, _launchModelOverride: 'sonnet' } }],
      ['a Codex lead', { msg: { id: 'tab-lr', _isRestore: true }, createAgentType: 'codex' }],
    ];
    for (const [label, { msg, seedRow, createAgentType }] of cases) {
      const reads = transcriptReadCounter(t);
      const pins = pinStoreFixture();
      if (seedRow) pins.rows.set('tab-lr', seedRow);
      const out = await runLead.runLeadRouteLaunch(msg, {
        createAgentType,
        preparedLaunchPlan: { resume: { preflight: { transcriptPath } } },
        stateOverrides: { claudeResumeId: 'thread-x' },
        dependencyOverrides: pins.dependency(),
      });
      assert.deepEqual(pins.inserts, [], `${label}: no pin write`);
      assert.deepEqual(reads, [], `${label}: the transcript is never opened`);
      assert.equal(out.diagnostics.some((d) => d.event === 'lead-model-pin-backfill'), false,
        `${label}: no diagnostic — the skip is silent`);
    }
    // Positive control for the same fixture and the same counter: the unskipped shape (a native Claude
    // lead restore with no row, no route, no override) DOES open the transcript, so an empty `reads`
    // above is a measurement of the skip and not of a counter that never sees anything.
    const controlReads = transcriptReadCounter(t);
    await runLead.runLeadRouteLaunch({ id: 'tab-lr', _isRestore: true }, {
      preparedLaunchPlan: { resume: { preflight: { transcriptPath } } },
      stateOverrides: { claudeResumeId: 'thread-x' },
      dependencyOverrides: pinStoreFixture().dependency(),
    });
    assert.ok(controlReads.length >= 1, 'positive control: the counter sees the scan the skipped cases avoid');
  });

  S.it('An existing pin is REPLAYED (the skip does not lose the pin) and a routed lead is not', async (t) => {
    const transcriptPath = writeTranscriptFile(t, [
      echoRecord({ content: 'Set model to `Fable 5.1`', sessionId: 'thread-x', uuid: 'uuid-fable' }),
    ]);
    const withRow = pinStoreFixture();
    withRow.rows.set('tab-lr', { model: 'haiku', processGeneration: 3, source: 'ctm-switch', evidenceId: 'x' });
    const kept = await runLead.runLeadRouteLaunch({ id: 'tab-lr', _isRestore: true }, {
      preparedLaunchPlan: { resume: { preflight: { transcriptPath } } },
      stateOverrides: { claudeResumeId: 'thread-x' },
      dependencyOverrides: withRow.dependency(),
    });
    assert.deepEqual(kept.spawn.args, [...leadReportsAddDir(), '--resume', 'x', '--model', 'haiku'], 'the stored row still wins');
    assert.deepEqual(withRow.inserts, []);

    const routed = pinStoreFixture();
    const routedOut = await runLead.runLeadRouteLaunch(
      { id: 'tab-lr', _isRestore: true, _launchLeadRoute: { routeId: 'r1', model: 'deepseek-v4p1-flash' } },
      { preparedLaunchPlan: { resume: { preflight: { transcriptPath } } },
        stateOverrides: { claudeResumeId: 'thread-x' }, dependencyOverrides: routed.dependency() },
    );
    assert.deepEqual(routed.inserts, []);
    const routedEvents = routedOut.diagnostics.map((d) => d.event);
    assert.equal(routedEvents.includes('lead-model-pin-backfill'), false);
    // The route owns the model, so the ONLY `--model` on this argv is the route's own wire model --
    // the transcript echo (`Fable 5.1`) never reaches it. (A routed lead is still a Claude LEAD, so
    // the report directory rides the argv.)
    assert.deepEqual(routedOut.spawn.args, [...leadReportsAddDir(), '--resume', 'x', '--model', 'deepseek-v4p1-flash']);
  });
}

module.exports = { registerNativeModelBackfillCases };
