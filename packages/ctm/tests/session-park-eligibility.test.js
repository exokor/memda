'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { extractFunctionSource } = require('./helpers/source-slice');
const { resumeTranscriptPaths } = require('../lib/resume-transcript-stat');
const { readRestoreFileFingerprint } = require('../lib/resume-preflight');

const {
  evaluateManualPark,
  evaluatePark,
  lifecycleConfigFromEnv,
  selectParkVictim,
  summarizeParkEligibility,
} = require('../lib/session-lifecycle');

function session(id, patch = {}) {
  return {
    id,
    state: 'live',
    resumable: true,
    liveStatus: 'idle',
    queueDepth: 0,
    lastMeaningfulActivityAt: 1,
    lastPtyOutputAt: 1,
    createdAt: 1,
    rssMB: 100,
    ...patch,
  };
}

const SERVER_PATH = path.join(__dirname, '..', 'server.js');
// parkSession + its five private helpers moved VERBATIM out of server.js into
// lib/session-park.js, where they read server.js bindings as `_deps.<name>`; append the module
// with that seam prefix stripped so the extractFunctionSource anchors below still resolve against
// the moved bodies. Every assertion is unchanged.
const SERVER_SOURCE = require('./helpers/source-slice').readLogicalSource('packages/ctm/server.js')
  + '\n' + fs.readFileSync(path.join(__dirname, '..', 'lib', 'session-park.js'), 'utf8').replace(/\b_deps\./g, '').replace(/\nmodule\.exports = [\s\S]*$/, '').replace(/require\('\.\//g, "require('./lib/");
const serverFunction = (name) => extractFunctionSource(SERVER_SOURCE, name, { sourcePath: SERVER_PATH }).text;
class LifecycleTestDate extends Date { static now() { return 3_600_000; } }

function lifecycleHelper(name, overrides = {}) {
  const context = { Date: LifecycleTestDate, Map, Set, Promise, resumeTranscriptPaths, readRestoreFileFingerprint,
    detectAgentType: (cmd) => cmd === 'codex' ? 'codex' : 'claude',
    _heartbeatTokenPath: (s) => s.jsonlPath || '',
    sessions: new Map(), getSession: () => null, console: { log() {}, warn() {}, error() {} },
    _mainTranscriptReads: {
      statPaths: () => { assert.fail('test must supply its worker stat boundary'); },
      prepareCodexLink: () => { assert.fail('unexpected Codex preparation'); },
      queueCodexLink: () => { assert.fail('lifecycle read preparation must not link identity'); },
    },
    statResumeTranscript: () => { assert.fail('lifecycle helper must not resolve logical sources on main'); },
    transcriptSource: new Proxy({}, { get: () => () => { assert.fail('no logical resolver/content IO in lifecycle verification'); } }),
    ...overrides };
  vm.createContext(context);
  vm.runInContext([serverFunction('_lifecycleResumeTarget'), serverFunction(name), `this.exercise=${name};`].join('\n'), context,
    { filename: `server.js#${name}` });
  return context.exercise;
}

function preparedPhysical(rows) {
  const candidates = [...rows.keys()];
  const first = rows.get(candidates[0]);
  return { rows, candidates, codexRolloutPath: '', transcript: {
    filePath: candidates[0] || '', size: first?.exists ? first.size : 0,
    mtimeMs: first?.mtimeMs || 0, modifiedAt: '', missing: !first?.exists, unknown: false, candidates,
  } };
}

function workerStat(p, state, size = 0) {
  return { path: p, state, exists: state !== 'missing' && state !== 'error', size, mtimeMs: 1000, birthtimeMs: 1 };
}

test('actual lifecycle preparation reads Codex metadata without linking and retains complete worker rows', async () => {
  const s = { id: 'park-tab', cmd: 'codex', cwd: '/project', _claudeSessionId: 'agent-id',
    _providerResumeId: 'thread-id', _resumeTranscriptPath: '/fixture/resume.jsonl', jsonlPath: '/fixture/runtime.jsonl' };
  let codexInput;
  let statRequest;
  let rows;
  const prepare = lifecycleHelper('_prepareLifecycleTranscript', { _mainTranscriptReads: {
    prepareCodexLink: async (input) => { codexInput = input; return { status: 'found', known: true,
      thread: { id: 'thread-id' }, resolved: { rolloutPath: '/fixture/codex.jsonl' } }; },
    statPaths: async (candidates, options) => {
      statRequest = { candidates: [...candidates], options };
      rows = new Map(candidates.map((p) => [p, workerStat(p, p.endsWith('resume.jsonl') ? 'missing' : 'archived', p.endsWith('resume.jsonl') ? 0 : 17)]));
      return rows;
    },
    queueCodexLink: () => { assert.fail('read preparation cannot write identity'); },
  } });
  const result = await prepare(s);
  assert.equal(codexInput.threadId, 'thread-id');
  assert.equal(codexInput.ctmSessionId, s.id);
  assert.equal(codexInput.liveAgentSessionId, 'agent-id');
  assert.deepEqual(statRequest.candidates, ['/fixture/resume.jsonl', '/fixture/runtime.jsonl', '/fixture/codex.jsonl']);
  assert.equal(statRequest.options.requireAvailable, true);
  assert.equal(result.transcript.filePath, '/fixture/runtime.jsonl');
  assert.equal(result.transcript.size, 17);
  assert.equal(result.transcript.missing, false);
  assert.equal(result.codexRolloutPath, '/fixture/codex.jsonl');
  assert.equal(result.rows.size, 3);
  for (const p of result.candidates) assert.equal(result.rows.get(p), rows.get(p));
});

test('actual lifecycle preparation without resume ID does not query Codex and preserves explicit missing', async () => {
  const s = { id: 'park-tab', cmd: 'codex', _claudeSessionId: '', _providerResumeId: '',
    _resumeTranscriptPath: '/fixture/missing.jsonl', jsonlPath: '/fixture/missing.jsonl' };
  const prepare = lifecycleHelper('_prepareLifecycleTranscript', { _mainTranscriptReads: {
    prepareCodexLink: () => { assert.fail('no resume ID means no Codex lookup'); },
    statPaths: async (paths) => new Map(paths.map((p) => [p, workerStat(p, 'missing')])),
  } });
  const result = await prepare(s);
  assert.equal(result.transcript.missing, true);
  assert.equal(result.transcript.filePath, '/fixture/missing.jsonl');
  assert.equal(result.candidates.length, 1, 'resume/runtime duplicate is deduplicated');
});

test('actual lifecycle preparation refuses unknown worker evidence as unavailable, never missing', async (t) => {
  for (const mode of ['transport', 'error-row', 'absent-row', 'codex-state-unavailable']) {
    await t.test(mode, async () => {
      const prepare = lifecycleHelper('_prepareLifecycleTranscript', { _mainTranscriptReads: {
        prepareCodexLink: async () => ({ status: 'state_db_unavailable', known: true, thread: null, resolved: null }),
        statPaths: async (paths) => {
          if (mode === 'transport') throw Object.assign(new Error('worker unavailable'), { statusCode: 503 });
          if (mode === 'absent-row') return new Map();
          return new Map(paths.map((p) => [p, workerStat(p, mode === 'error-row' ? 'error' : 'missing')]));
        },
      } });
      await assert.rejects(prepare({ id: 'park-tab', cmd: mode === 'codex-state-unavailable' ? 'codex' : 'claude',
        _providerResumeId: mode === 'codex-state-unavailable' ? 'thread-id' : '', jsonlPath: '/fixture/history.jsonl' }),
      (error) => error.statusCode === 503);
    });
  }
});

test('actual physical lifecycle verification retains archives, observes new plain files and separates unknown', async (t) => {
  const p = '/fixture/history.jsonl';
  for (const mode of ['archive-absent', 'trashed-absent', 'plain-appeared', 'plain-disappeared', 'unknown', 'nonfile']) {
    await t.test(mode, async () => {
      const state = mode === 'archive-absent' ? 'archived' : mode === 'trashed-absent' ? 'trashed' : mode === 'plain-appeared' ? 'missing' : 'plain';
      const prepared = preparedPhysical(new Map([[p, workerStat(p, state, state === 'missing' ? 0 : 55)]]));
      const probes = [];
      const fingerprint = async (candidate) => {
        probes.push(candidate);
        if (mode === 'plain-appeared') return { state: 'file', dev: 1, ino: 2, size: 99, mtimeMs: 1234.6 };
        if (mode === 'unknown') return { state: 'unavailable', errorCode: 'EACCES' };
        if (mode === 'nonfile') return { state: 'nonfile' };
        return { state: 'missing' };
      };
      const verify = lifecycleHelper('_verifyLifecycleTranscriptPhysical', {
        readRestoreFileFingerprint: fingerprint,
        fs: new Proxy({}, { get: () => { assert.fail('server lifecycle helper must not add raw filesystem IO'); } }),
        fsp: new Proxy({}, { get: () => { assert.fail('server lifecycle helper must use the approved fingerprint owner'); } }),
        _mainTranscriptReads: new Proxy({}, { get: () => () => { assert.fail('physical verification cannot queue worker work'); } }),
      });
      const result = await verify(prepared);
      assert.deepEqual(probes, [p]);
      if (mode === 'archive-absent' || mode === 'trashed-absent') {
        assert.equal(result.missing, false);
        assert.equal(result.unknown, false);
        assert.equal(result.size, 55);
      } else if (mode === 'plain-appeared') {
        assert.equal(result.missing, false);
        assert.equal(result.unknown, false);
        assert.equal(result.size, 99);
      } else if (mode === 'plain-disappeared') {
        assert.equal(result.missing, true);
        assert.equal(result.unknown, false);
      } else {
        assert.equal(result.unknown, true);
        assert.equal(result.size, 55, 'unknown physical evidence retains known size for diagnostics');
      }
    });
  }
});

test('a visible streaming session survives critical-pressure victim selection', () => {
  const now = 60 * 60_000;
  const host = { now, connectedClients: 1 };
  const config = lifecycleConfigFromEnv({ CTM_IDLE_PARK_AFTER_MS: '0' });
  const visibleStreaming = session('visible-streaming', {
    isActiveTab: true,
    cpuPct: 8,
    lastPtyOutputAt: now - 1_000,
    rssMB: 2_000,
  });
  const hiddenIdle = session('hidden-idle', { rssMB: 100 });
  assert.equal(selectParkVictim(
    [visibleStreaming, hiddenIdle], host, config, { pressure: true },
  )?.id, 'hidden-idle');
  const refusal = evaluatePark(visibleStreaming, host, config);
  assert.ok(refusal.protections.includes('active-tab'));
  assert.ok(refusal.protections.includes('pty-output'));
  assert.ok(refusal.protections.includes('cpu-active'));
});

test('a dropped visible socket remains protected for the grace window', () => {
  const now = 60 * 60_000;
  const config = lifecycleConfigFromEnv({ CTM_IDLE_PARK_AFTER_MS: '0' });
  const dropped = session('dropped', { visibilityGraceUntil: now + config.parkVisibilityGraceMs });
  const duringGrace = evaluatePark(dropped, { now, connectedClients: 0 }, {
    ...config,
    disconnectCollapseMs: 0,
  });
  assert.equal(duringGrace.eligible, false);
  assert.ok(duringGrace.protections.includes('visibility-grace'));
  const afterGrace = evaluatePark(dropped, {
    now: now + config.parkVisibilityGraceMs + 1,
    connectedClients: 1,
  }, config);
  assert.equal(afterGrace.protections.includes('visibility-grace'), false);
});

test('candidate count and park recheck share one predicate across generated views', () => {
  const config = lifecycleConfigFromEnv({ CTM_IDLE_PARK_AFTER_MS: '0' });
  const host = { now: 60 * 60_000, connectedClients: 1 };
  for (let seed = 0; seed < 64; seed += 1) {
    const views = Array.from({ length: 8 }, (_, index) => session(`${seed}-${index}`, {
      isActiveTab: (seed + index) % 7 === 0,
      pinned: (seed * 3 + index) % 11 === 0,
      cpuPct: (seed + index) % 9,
      lastPtyOutputAt: (seed + index) % 5 === 0 ? host.now - 5_000 : 1,
      queueDepth: (seed + index) % 13 === 0 ? -1 : 0,
    }));
    const candidates = views.filter(view => evaluatePark(view, host, config).eligible);
    assert.equal(candidates.length, summarizeParkEligibility(views, host, config).eligibleCount);
    for (const candidate of candidates) assert.equal(evaluatePark(candidate, host, config).eligible, true);
  }
});

// A non-parkable session class is never parked, whatever its idle time.
test('a view with parkable:false is never eligible (auto and manual); absent/true is unchanged', () => {
  const now = 3 * 60 * 60_000;
  const host = { now, connectedClients: 1 };
  const config = lifecycleConfigFromEnv({ CTM_IDLE_PARK_AFTER_MS: '0' });
  const idle2h = { lastMeaningfulActivityAt: now - 2 * 60 * 60_000, lastPtyOutputAt: 0, isActiveTab: false };
  const worker = session('w', { ...idle2h, parkable: false });
  const auto = evaluatePark(worker, host, config);
  assert.equal(auto.eligible, false);
  assert.ok(auto.protections.includes('not-parkable-class'));
  const manual = evaluateManualPark(worker, host, config);
  assert.equal(manual.eligible, false);
  assert.ok(manual.protections.includes('not-parkable-class'));
  for (const patch of [{}, { parkable: true }]) {
    const view = session('i', { ...idle2h, ...patch });
    const result = evaluatePark(view, host, config);
    assert.equal(result.eligible, true, JSON.stringify(patch));
    assert.ok(!result.protections.includes('not-parkable-class'));
    assert.equal(evaluateManualPark(view, host, config).eligible, true);
  }
});

test('a manual park ignores `resumable:false` (parkSession decides); an automatic park keeps not-resumable', () => {
  const now = 3 * 60 * 60_000;
  const host = { now, connectedClients: 1 };
  const config = lifecycleConfigFromEnv({ CTM_IDLE_PARK_AFTER_MS: '0' });
  const idle2h = { lastMeaningfulActivityAt: now - 2 * 60 * 60_000, lastPtyOutputAt: 0, isActiveTab: false };
  const neverPrompted = session('fresh', { ...idle2h, resumable: false });
  const manual = evaluateManualPark(neverPrompted, host, config);
  assert.equal(manual.eligible, true);
  assert.equal(manual.protections.includes('not-resumable'), false);
  const auto = evaluatePark(neverPrompted, host, config);
  assert.equal(auto.eligible, false);
  assert.ok(auto.protections.includes('not-resumable'));
});

test('selectParkVictim never returns a non-parkable view; only-worker -> no victim', () => {
  const now = 3 * 60 * 60_000;
  const host = { now, connectedClients: 1 };
  const config = lifecycleConfigFromEnv({ CTM_IDLE_PARK_AFTER_MS: '0' });
  const idle2h = { lastMeaningfulActivityAt: now - 2 * 60 * 60_000, lastPtyOutputAt: 0 };
  // The worker is older and larger, so it would win every ranking if it were allowed.
  const worker = session('worker', { ...idle2h, parkable: false, rssMB: 5_000, lastMeaningfulActivityAt: 1 });
  const interactive = session('interactive', { ...idle2h, parkable: true });
  assert.equal(selectParkVictim([worker, interactive], host, config)?.id, 'interactive');
  assert.equal(selectParkVictim([interactive, worker], host, config, { pressure: true })?.id, 'interactive');
  assert.equal(selectParkVictim([worker], host, config), null);
});

// parkSession reads the agent's composer row from the
// server's own headless mirror immediately before each of its two decisions, and the refusal
// line names the verdict so a future refusal is diagnosable from ctm.log alone.
test('parkSession reads the composer before both decisions; the view projects the verdict', () => {
  const source = extractFunctionSource(SERVER_SOURCE, 'parkSession', { sourcePath: SERVER_PATH }).text;
  const firstRead = source.indexOf('readComposerDraft(');
  const firstDecision = source.indexOf('const decision = parkDecision(now)');
  const secondRead = source.indexOf('readComposerDraft(', firstRead + 1);
  const preSignal = source.indexOf('const preSignalDecision = parkDecision(');
  assert.ok(firstRead >= 0, 'parkSession must read the composer');
  assert.ok(firstDecision >= 0, 'the first decision must be present');
  assert.ok(preSignal >= 0, 'the pre-signal decision must be present');
  assert.ok(firstRead < firstDecision, 'the first read must precede the first decision');
  assert.ok(secondRead > firstRead && secondRead < preSignal, 'the second read must precede the pre-signal decision');
  assert.ok(source.includes('await readComposerDraft(session, { getRows: _getHeadlessRows })'),
    'both reads go through the shared mirror reader');
  assert.ok(source.includes('composer=${'), 'the park-refused log line must carry composer=<state>/<reason>');
  assert.equal(source.includes('hasDraft'), false, 'the browser-presence field is gone');

  const view = extractFunctionSource(SERVER_SOURCE, '_sessionLifecycleView', { sourcePath: SERVER_PATH }).text;
  assert.match(view, /composerDraft: session\?\._parkComposerDraft\?\.state \|\| 'unread'/);
  assert.equal(view.includes('hasDraft'), false);
  assert.equal(view.includes('lastDraftAt'), false);
});
