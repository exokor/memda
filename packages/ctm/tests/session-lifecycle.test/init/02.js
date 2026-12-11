// @test-inputs: ../../../lib/park-composer-draft.js ../../../lib/ws/lifecycle.js ../../../server.js ../../../public/js/terminal/runtime-06.js ../../../server/
'use strict';
const S = require('../state');
const pidleSession = require('../parts/01-idle-session');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');



// The FIRST resource sample after a CTM boot has
// flowObserved:false (no previous VM sample to diff -- lib/session-resource-sampler.js:382),
// so a high swap stock was read as critical on its own. derivePressure escalated
// `swapPct >= swapCrit && !flowObserved` straight to 'critical' BEFORE consulting
// headroom, even when memHeadroomFrac sat well above the 0.15 suppression floor.
// NEVER weaken this pin: healthy headroom must suppress the swap-stock signal even
// when flow is unknown; only unknown/low headroom may fail safe.
S.describe('boot-sample false critical', () => {
  test('a boot sample with high swap but healthy headroom derives normal', () => {
    const signals = {
      kernelLevel: 'normal',
      swapPct: 0.95,
      swapSlope: 0,
      flowObserved: false,
      memHeadroomFrac: 0.34,
      pageoutRate: 0,
      pageoutSustainedSamples: 0,
    };
    const derived = S.derivePressure(signals, {});
    assert.equal(derived.components.swap, 'normal');
    assert.equal(derived.level, 'normal');
  });

  test('same boot sample with memHeadroomFrac UNKNOWN still fails safe to critical', () => {
    const signals = {
      kernelLevel: 'normal',
      swapPct: 0.95,
      swapSlope: 0,
      flowObserved: false,
      pageoutRate: 0,
      pageoutSustainedSamples: 0,
    };
    assert.equal('memHeadroomFrac' in signals, false);
    assert.equal(S.derivePressure(signals, {}).level, 'critical');
  });

  test('same boot sample with LOW memHeadroomFrac (boot into a real crisis) is still critical', () => {
    const signals = {
      kernelLevel: 'normal',
      swapPct: 0.95,
      swapSlope: 0,
      flowObserved: false,
      memHeadroomFrac: 0.10,
      pageoutRate: 0,
      pageoutSustainedSamples: 0,
    };
    assert.equal(S.derivePressure(signals, {}).level, 'critical');
  });

  test('flowObserved absent entirely (not false) with healthy headroom is normal (absent==false path)', () => {
    const signals = {
      kernelLevel: 'normal',
      swapPct: 0.95,
      swapSlope: 0,
      memHeadroomFrac: 0.34,
      pageoutRate: 0,
      pageoutSustainedSamples: 0,
    };
    assert.equal('flowObserved' in signals, false);
    assert.equal(S.derivePressure(signals, {}).level, 'normal');
  });

  // The fixtures above are hand-built; this end-to-end test proves the SAMPLER itself
  // (not a hand-built object) publishes flowObserved:false + a finite, healthy memHeadroomFrac
  // on the very first sample after construction -- the real mechanism the boot path exercises
  // (server.js forces the first sample before deferred auto-resume). Host reads are
  // stubbed to the shape lib/session-resource-sampler.js parses: a swap-usage fraction and a
  // free+inactive page fraction in the healthy range.
  test('a real first sample from SessionResourceSampler feeds derivePressure to normal', async () => {
    const { SessionResourceSampler } = require('../../../lib/session-resource-sampler');
    const vmStat = [
      'Mach Virtual Memory Statistics: (page size of 4096 bytes)',
      'Pages free: 100.',
      'Pages active: 1000.',
      'Pages inactive: 800.',
      'Pages wired down: 600.',
      'Pages occupied by compressor: 100.',
    ].join('\n');
    const exec = async (command, args = []) => {
      if (command.endsWith('/ps')) return { stdout: '10 1 10 1024 0.5\n' };
      if (command.endsWith('/vm_stat')) return { stdout: vmStat };
      if (command.endsWith('/sysctl') && args.includes('kern.memorystatus_vm_pressure_level')) return { stdout: '1' };
      if (command.endsWith('/sysctl') && args.includes('vm.swapusage')) return { stdout: 'total = 20480.00M  used = 19333.00M  free = 1147.00M' };
      // footprint sampling (FOOTPRINT_TRUTH default-on) -- not the signal under test;
      // fail closed to "unavailable" the same way the sampler itself does on a real host.
      return { stdout: '' };
    };
    const sampler = new SessionResourceSampler({ exec, platform: 'darwin', env: {}, intervalMs: 1 });
    const snapshot = await sampler.sample([{ id: 's1', pid: 10 }]);

    // The sampler contract this fix depends on: first sample, flow unknown, headroom KNOWN
    // and healthy.
    assert.equal(snapshot.signals.flowObserved, false);
    assert.ok(Number.isFinite(snapshot.signals.memHeadroomFrac), 'memHeadroomFrac must be finite on the first sample');
    assert.ok(snapshot.signals.memHeadroomFrac >= 0.15, `expected healthy headroom, got ${snapshot.signals.memHeadroomFrac}`);

    const derived = S.derivePressure(snapshot.signals, {});
    assert.equal(derived.level, 'normal');
  });
});

// The swap-pressure truth table encoded as a single table-driven test, one row per case.
// swapPct is fixed at/above swapCrit for every row (the table only covers that regime); the
// "law" column names the rule that decides the row.
S.describe('swap-pressure truth table (table-driven)', () => {
  const thresholds = { swapWarn: 0.80, swapCrit: 0.90, swapSlopeCrit: 16 * 1024 * 1024, memHeadroomFloor: 0.15 };
  const rows = [
    {
      law: 'healthy headroom suppresses the swap stock', flowObserved: false, distress: 'unknown', headroom: 'measured >= .15',
      signals: { kernelLevel: 'normal', swapPct: 0.95, swapSlope: 0, flowObserved: false, memHeadroomFrac: 0.34, pageoutRate: 0, pageoutSustainedSamples: 0 },
      expect: 'normal',
    },
    {
      law: 'unknown or low headroom fails safe', flowObserved: false, distress: 'unknown', headroom: 'unknown / < .15',
      signals: { kernelLevel: 'normal', swapPct: 0.95, swapSlope: 0, flowObserved: false, pageoutRate: 0, pageoutSustainedSamples: 0 },
      expect: 'critical',
    },
    {
      law: 'observed distress is critical', flowObserved: true, distress: 'yes', headroom: 'any (healthy, to prove headroom does not suppress it)',
      signals: { kernelLevel: 'normal', swapPct: 0.977, swapSlope: 64 * 1024 * 1024, flowObserved: true, memHeadroomFrac: 0.44, pageoutRate: 0, pageoutSustainedSamples: 0 },
      expect: 'critical',
    },
    {
      law: 'quiet flow with healthy headroom is normal', flowObserved: true, distress: 'quiet', headroom: 'measured >= .15',
      signals: { kernelLevel: 'normal', swapPct: 0.96, swapSlope: 0, flowObserved: true, memHeadroomFrac: 0.44, pageoutRate: 0, pageoutSustainedSamples: 0 },
      expect: 'normal',
    },
    {
      law: 'quiet flow without known headroom warns', flowObserved: true, distress: 'quiet', headroom: 'unknown / < .15',
      signals: { kernelLevel: 'normal', swapPct: 0.96, swapSlope: 0, flowObserved: true, pageoutRate: 0, pageoutSustainedSamples: 0 },
      expect: 'warn',
    },
  ];

  for (const row of rows) {
    test(`flowObserved=${row.flowObserved} distress=${row.distress} headroom=${row.headroom} -> ${row.expect} (${row.law})`, () => {
      const derived = S.derivePressure(row.signals, thresholds);
      assert.equal(derived.components.swap, row.expect);
      assert.equal(derived.level, row.expect);
    });
  }
});

// The process-evidence cadence decision.
S.describe('statusSampleCadenceMs', () => {
  const NOW = 5_000_000;
  const STALL = 600_000;
  const idle = { status: 'idle', reason: 'idle:hook-stop', turn: null, lastAgentEvidenceAt: 0, lastCpuActiveAt: 0 };
  const cadence = (verdicts, over = {}) => S.statusSampleCadenceMs({ entries: verdicts.map(verdict => ({ verdict, stallMs: STALL })), now: NOW, ...over });

  test('no sessions, or only idle ones: the 60 s baseline', () => {
    assert.equal(cadence([]), 60_000);
    assert.equal(cadence([idle, idle]), 60_000);
  });

  test('fast lane is 10 s while ANY session is unknown, probable, or is approaching stall', () => {
    assert.equal(S.STATUS_FAST_SAMPLE_MS, 10_000);
    assert.equal(cadence([idle, { ...idle, status: 'unknown', reason: 'unknown:no-close-evidence' }]), 10_000);
    assert.equal(cadence([idle, { ...idle, status: 'running', reason: 'probable:pty-busy-status', turn: { open: true, authoritative: false, startedAt: NOW - 1000 } }]), 10_000);
    const open = (quiet) => ({ ...idle, status: quiet >= STALL ? 'stalled' : 'running', reason: 'turn:hook-start', turn: { open: true, authoritative: true, startedAt: NOW - quiet }, lastAgentEvidenceAt: NOW - quiet });
    for (const quiet of [STALL / 2, STALL - 1, STALL + 5 * 60_000]) assert.equal(cadence([open(quiet)]), 10_000, `quiet=${quiet}`);
  });

  test('an authoritative open turn with fresh agent evidence stays at baseline; it enters the fast lane at stallMs / 2 without evidence', () => {
    for (const quiet of [0, 60_000, STALL / 2 - 1]) {
      const v = { ...idle, status: 'running', reason: 'turn:hook-start', turn: { open: true, authoritative: true, startedAt: NOW - 3_600_000 }, lastAgentEvidenceAt: NOW - quiet };
      assert.equal(cadence([v]), 60_000, `evidence age=${quiet}`);
    }
    const stale = { ...idle, status: 'running', reason: 'turn:hook-start', turn: { open: true, authoritative: true, startedAt: NOW - 3_600_000 }, lastAgentEvidenceAt: NOW - STALL / 2 };
    assert.equal(cadence([stale]), 10_000);
  });

  test('a session that was CPU-active stays in the fast lane after its turn record is gone, then decays', () => {
    assert.equal(cadence([{ ...idle, lastCpuActiveAt: NOW - 30_000 }]), 10_000);
    assert.equal(cadence([{ ...idle, lastCpuActiveAt: NOW - 61_000 }]), 60_000);
  });

  test('needs_you and stalled-with-no-open-turn do not force the fast lane; flag off is always baseline', () => {
    assert.equal(cadence([{ ...idle, status: 'needs_you', reason: 'waiting:approval' }]), 60_000);
    assert.equal(cadence([{ ...idle, status: 'unknown' }], { enabled: false }), 60_000);
    assert.equal(cadence([{ ...idle, status: 'unknown' }], { baselineMs: 5_000 }), 5_000, 'fast never exceeds baseline');
  });
});

// Park protection and the wire field read the ledger.
S.describe('declared background work: park protection and wire field', () => {
  const { SessionStatusLedger, EVIDENCE } = require('../../../lib/session-status-ledger');
  const T0 = 1_000_000_000_000;
  const serverSource = require('../../helpers/source-slice').readLogicalSource('packages/ctm/server.js');
  const withShell = () => {
    const l = new SessionStatusLedger({ sessionId: 's1', providerId: 'claude-code', now: T0 });
    l.record(EVIDENCE.AGENT_TURN_START, { at: T0 + 1000 });
    l.record(EVIDENCE.AGENT_TURN_END, { at: T0 + 5000, source: 'hook-stop', meta: { backgroundTasks: [{ id: 'b1', type: 'shell', status: 'running', command: 'sleep 99' }] } });
    return l;
  };

  test('a session whose ledger has a live set is not offered for parking; an empty set is', () => {
    const config = S.lifecycleConfigFromEnv({ CTM_IDLE_PARK: '1', CTM_IDLE_PARK_AFTER_MS: '1000', CTM_PARK_IDLE_FLOOR: '0' });
    const host = { now: 10_000, connectedClients: 1 };
    const ledger = withShell();
    const now = T0 + 6000;
    const live = S.evaluatePark(pidleSession.idleSession({ hasBackgroundShell: ledger.backgroundLive(now) }), host, config);
    assert.equal(live.eligible, false);
    assert.ok(live.protections.includes('background-shell'));
    ledger.record(EVIDENCE.AGENT_TURN_END, { at: T0 + 70_000, source: 'hook-stop', meta: { backgroundTasks: [] } });
    const empty = S.evaluatePark(pidleSession.idleSession({ hasBackgroundShell: ledger.backgroundLive(T0 + 71_000) }), host, config);
    assert.equal(empty.eligible, true);
  });

  test('a 31-minute-quiet shell does not protect parking; an active shell does', () => {
    const config = S.lifecycleConfigFromEnv({ CTM_IDLE_PARK: '1', CTM_IDLE_PARK_AFTER_MS: '1000', CTM_PARK_IDLE_FLOOR: '0' });
    const host = { now: 10_000, connectedClients: 1 };
    const ledger = withShell();
    const quietAt = T0 + 31 * 60_000;
    assert.equal(ledger.backgroundLive(quietAt), true);
    const quiet = S.evaluatePark(pidleSession.idleSession({ hasBackgroundShell: ledger.backgroundActive(quietAt) }), host, config);
    assert.ok(!quiet.protections.includes('background-shell'));
    const active = S.evaluatePark(pidleSession.idleSession({ hasBackgroundShell: ledger.backgroundActive(T0 + 6000) }), host, config);
    assert.ok(active.protections.includes('background-shell'));
  });

  test('server.js: hasBackgroundShell reads the ledger first; both wire rows carry backgroundWork (source pin)', () => {
    assert.match(serverSource, /hasBackgroundShell: !!\(_statusLedgerFor\(session\)\?\.backgroundActive\(now\)\) \|\| \(!_statusLedgerFor\(session\)\?\.backgroundDeclared && _backgroundAgentsActive\(session, now\)\)/);
    assert.doesNotMatch(serverSource, /_codexBackgroundTerminalActive/, 'the leased ledger entry replaces the Codex hold');
    const rows = serverSource.match(/backgroundWork: \(ledgerVerdict && ledgerVerdict\.background\) \|\| null,/g) || [];
    assert.equal(rows.length, 2, 'session row and heartbeat status row');
    assert.doesNotMatch(serverSource, /backgroundTerminalRunning|backgroundTerminalCount/, 'the Codex-only wire fields are gone');
  });

  test('the ledger verdict hands the wire field a bounded view: type counts and clipped tasks', () => {
    const x = withShell().verdict(T0 + 6000);
    assert.equal(x.reason, 'background:shell');
    assert.deepEqual(x.background.types, { shell: 1 });
    assert.equal(x.background.tasks[0].type, 'shell');
    assert.equal(typeof x.background.tasks[0].since, 'number');
  });
});

test('normalizeActivationSource names a terminal-bootstrap activation instead of the attach fallback', () => {
  const { normalizeActivationSource } = require('../../../lib/session-lifecycle');
  assert.equal(normalizeActivationSource('terminal-bootstrap'), 'terminal-bootstrap');
  assert.equal(normalizeActivationSource('something-unknown'), 'attach');
});

test('a worker class is never automatically or manually parkable', () => {
  const config = S.lifecycleConfigFromEnv({ CTM_IDLE_PARK: '1', CTM_PARK_IDLE_FLOOR: '0' });
  const host = { now: 10_000, connectedClients: 1 };
  const worker = pidleSession.idleSession({ id: 'worker', parkable: false, lastMeaningfulActivityAt: 1, rssMB: 5_000 });
  assert.equal(S.evaluatePark(worker, host, config).eligible, false);
  assert.ok(S.evaluatePark(worker, host, config).protections.includes('not-parkable-class'));
  assert.equal(S.evaluateManualPark(worker, host, config).eligible, false);
});

// The WS draft message survives only as a typing hint for
// the stalled-turn nudge. It creates no session state a park could read.
S.describe('lifecycle-draft presence: a nudge hint only, never park policy', () => {
  const lifecycle = require('../../../lib/ws/lifecycle');
  const { handleLifecycleDraft } = lifecycle;
  const report = (session, clientId, present) => handleLifecycleDraft(
    { getSession: () => session, ws: { clientId } },
    { id: 's1', present },
  );

  test('present:true on a stalled session still nudges and leaves no presence field', () => {
    const nudged = [];
    lifecycle.configure({ maybeAutoNudgeStalledTurn: (session, at) => nudged.push([session.id, at]) });
    const session = { id: 's1', _turnStalledAt: 1_000 };
    report(session, 'A', true);
    assert.equal(nudged.length, 1);
    assert.equal(nudged[0][0], 's1');
    assert.deepEqual(Object.keys(session), ['id', '_turnStalledAt']);
  });

  test('an unstalled session is not nudged, and neither present value stores state', () => {
    const nudged = [];
    lifecycle.configure({ maybeAutoNudgeStalledTurn: () => nudged.push('nudge') });
    const session = { id: 's1' };
    report(session, 'A', true);
    report(session, 'A', false);
    assert.deepEqual(nudged, []);
    assert.deepEqual(Object.keys(session), ['id']);
  });

  test('an unknown session id is a no-op', () => {
    lifecycle.configure({ maybeAutoNudgeStalledTurn: () => assert.fail('no session, no nudge') });
    assert.equal(handleLifecycleDraft({ getSession: () => null, ws: { clientId: 'A' } }, { id: 'gone', present: true }), undefined);
  });
});

// ---------------------------------------------------------------------------------------------
// park-composer-draft: these cases moved here from
// tests/park-composer-draft.test.js when the test-file-count ratchet could not admit a new file;
// they sit beside the draft-truth and nudge-hint cases because they prove the same contract.
// ---------------------------------------------------------------------------------------------

S.describe('composerDraftVerdict: only visible composer text is a draft', () => {
  test('a Claude empty composer is empty; visible text is text with its length', () => {
    assert.deepEqual(
      S.composerDraftVerdict([S.row('❯ ')], 1234),
      { state: 'empty', reason: 'composer-empty', chars: 0, at: 1234 },
    );
    assert.deepEqual(
      S.composerDraftVerdict([S.row('❯ hello')], 1234),
      { state: 'text', reason: 'composer-text', chars: 5, at: 1234 },
    );
  });

  test('a wrapped continuation row is part of the same draft', () => {
    const verdict = S.composerDraftVerdict(
      [S.row('❯ hello '), { text: 'world', wrapped: true, dim: false }],
      5,
    );
    assert.equal(verdict.state, 'text');
    assert.equal(verdict.reason, 'composer-text');
    assert.equal(verdict.chars, 'hello world'.length);
  });

  test('the Codex dim placeholder row is empty', () => {
    assert.deepEqual(
      S.composerDraftVerdict([{ text: '› Ask Codex to do anything', wrapped: false, dim: true }], 5),
      { state: 'empty', reason: 'composer-empty', chars: 0, at: 5 },
    );
  });

  test('a menu-only screen and an empty screen have no composer row', () => {
    assert.deepEqual(
      S.composerDraftVerdict(['Do you want to proceed?', '❯ 1. Yes', '  2. No'], 5),
      { state: 'unknown', reason: 'no-composer-row', chars: 0, at: 5 },
    );
    assert.deepEqual(
      S.composerDraftVerdict([], 5),
      { state: 'unknown', reason: 'no-composer-row', chars: 0, at: 5 },
    );
  });

  test('unavailable rows are unknown/rows-unavailable', () => {
    assert.deepEqual(
      S.composerDraftVerdict(null, 5),
      { state: 'unknown', reason: 'rows-unavailable', chars: 0, at: 5 },
    );
    assert.deepEqual(
      S.composerDraftVerdict(undefined, 5),
      { state: 'unknown', reason: 'rows-unavailable', chars: 0, at: 5 },
    );
  });
});

S.describe('readComposerDraft: flush first, bounded, never throws', () => {
  test('flushes the headless feed before reading rows, with the 900 ms bound', async () => {
    const calls = [];
    const verdict = await S.readComposerDraft(
      { id: 's1', _flushHeadlessFeed: () => calls.push('flush') },
      {
        getRows: async (id, timeoutMs) => {
          calls.push(`rows:${id}:${timeoutMs}`);
          return [S.row('❯ hi')];
        },
        now: () => 42,
      },
    );
    assert.deepEqual(calls, ['flush', 'rows:s1:900']);
    assert.equal(S.PARK_COMPOSER_READ_TIMEOUT_MS, 900);
    assert.deepEqual(verdict, { state: 'text', reason: 'composer-text', chars: 2, at: 42 });
  });

  test('null rows map to unknown/rows-unavailable', async () => {
    assert.deepEqual(
      await S.readComposerDraft({ id: 's1' }, { getRows: async () => null, now: () => 7 }),
      { state: 'unknown', reason: 'rows-unavailable', chars: 0, at: 7 },
    );
  });

  test('a throwing reader maps to unknown/rows-error and never rejects', async () => {
    assert.deepEqual(
      await S.readComposerDraft({ id: 's1' }, {
        getRows: async () => { throw new Error('mirror worker gone'); },
        now: () => 7,
      }),
      { state: 'unknown', reason: 'rows-error', chars: 0, at: 7 },
    );
  });

  test('a throwing feed flush is swallowed into unknown/rows-error', async () => {
    let read = false;
    const verdict = await S.readComposerDraft(
      { id: 's1', _flushHeadlessFeed: () => { throw new Error('flush failed'); } },
      { getRows: async () => { read = true; return [S.row('❯ ') ]; }, now: () => 7 },
    );
    assert.equal(read, false, 'the read is inside the same guarded step as the flush');
    assert.deepEqual(verdict, { state: 'unknown', reason: 'rows-error', chars: 0, at: 7 });
  });

  test('a missing session or reader never rejects', async () => {
    assert.equal((await S.readComposerDraft(null, { now: () => 7 })).state, 'unknown');
    assert.equal((await S.readComposerDraft({ id: 's1' }, { now: () => 7 })).reason, 'rows-error');
  });
});

S.describe('source guard: the browser-presence draft state stays deleted', () => {
  for (const relative of ['lib/session-lifecycle.js', 'lib/ws/lifecycle.js', 'server.js']) {
    test(`${relative} carries no browser-presence or TTL draft state`, () => {
      const source = fs.readFileSync(path.join(S.root, relative), 'utf8');
      for (const token of ['_lifecycleDraftClients', '_lastDraftAt', 'draftTtlMs', 'CTM_PARK_DRAFT_TTL_MS']) {
        assert.equal(source.includes(token), false, `${relative} must not mention ${token}`);
      }
    });
  }
  test('no consumed env flag keeps the deleted park-draft TTL', () => {
    const policy = fs.readFileSync(path.join(S.root, 'lint', 'flag-read.config.json'), 'utf8');
    assert.equal(policy.includes('CTM_PARK_DRAFT_TTL_MS'), false);
  });
});

S.describe('meta: no keystroke sequence can manufacture a draft', () => {
  const runtimeRelative = 'public/js/terminal/runtime-06.js';
  const runtimeSource = fs.readFileSync(path.join(S.root, runtimeRelative), 'utf8');
  const trackerSource = [
    S.extractFunctionSource(runtimeSource, '_terminalInputDraftEscapeEnd', { sourcePath: runtimeRelative }).text,
    S.extractFunctionSource(runtimeSource, '_terminalInputDraftApplyBytes', { sourcePath: runtimeRelative }).text,
    'this.applyDraftBytes = _terminalInputDraftApplyBytes;',
  ].join('\n');
  const trackerContext = { Math, String };
  vm.createContext(trackerContext);
  vm.runInContext(trackerSource, trackerContext, { filename: `${runtimeRelative}#draft-tracker` });
  const applyDraftBytes = trackerContext.applyDraftBytes;

  // Deterministic xorshift32 so the 200-string corpus is identical on every run.
  const makeRandom = (seed) => {
    let state = seed >>> 0 || 1;
    return () => {
      state ^= state << 13; state >>>= 0;
      state ^= state >>> 17;
      state ^= state << 5; state >>>= 0;
      return state / 0x1_0000_0000;
    };
  };

  const ATOMS = [
    ...'0123456789',
    ...'abcXYZ',
    ' ', '\t', '\x7f', '\x08', '\x03', '\x04', '\x15', '\x17',
    '\x1b', '\x1b[A', '\x1b[3~', '\x1b[D', '\x1bOA', '\x1b[200~', '\x1b[1;5C',
  ];

  test('200 random byte strings build arbitrary tracker text; the park is still eligible', () => {
    const random = makeRandom(0x5eed_1234);
    const host = { now: Date.now(), connectedClients: 1 };
    const config = S.lifecycleConfigFromEnv({ CTM_IDLE_PARK: '1', CTM_PARK_IDLE_FLOOR: '0' });
    const base = {
      id: 'meta', state: 'live', liveStatus: 'idle', resumable: true, queueDepth: 0,
      lastMeaningfulActivityAt: 1, createdAt: 1, rssMB: 100,
    };
    let nonEmptyTracker = 0;
    for (let i = 0; i < 200; i += 1) {
      const length = 1 + Math.floor(random() * 12);
      let bytes = '';
      for (let j = 0; j < length; j += 1) bytes += ATOMS[Math.floor(random() * ATOMS.length)];
      // The presence the client would report for these keystrokes -- the exact shape the
      // deleted server policy (hasDraft / lastDraftAt) treated as a hard refusal.
      const trackerText = applyDraftBytes('', bytes);
      if (trackerText) nonEmptyTracker += 1;
      const view = {
        ...base,
        composerDraft: 'empty', // what the mirror shows: an empty composer row
        hasDraft: !!trackerText,
        lastDraftAt: trackerText ? Date.now() : 0,
      };
      const result = S.evaluateManualPark(view, host, config);
      assert.deepEqual(result.protections, [], `bytes ${JSON.stringify(bytes)} must stay eligible`);
      assert.equal(S.evaluateManualPark(view, host, config).protections.includes('draft'), false);
    }
    assert.ok(nonEmptyTracker > 0, 'the corpus must include keystrokes that leave the tracker non-empty');
  });
});