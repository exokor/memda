'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const { describe, before, after } = test;
const { decideRestartBanner, restartBannerFingerprint } = require('../public/js/restart-banner-policy');
// Brace-matching helper used by the "writer facts" and "single-owner gate" sections below
// (also copied by tests/terminal-restore-visible-view-policy-facts.test.js) -- hoisted to
// module scope so both sections can extract real function bodies out of the live source.
function functionSource(source, name) {
  const start = source.indexOf(`function ${name}(`);
  assert.ok(start >= 0, `${name} must exist`);
  // Match the parameter list's parens first (not just the first '{') -- a default
  // parameter object literal like `function f(options = {}) {` would otherwise make the
  // naive "first '{' after start" landmark the param default, not the function body.
  const paramsOpen = source.indexOf('(', start);
  let paramsDepth = 0;
  let paramsClose = -1;
  for (let index = paramsOpen; index < source.length; index += 1) {
    if (source[index] === '(') paramsDepth += 1;
    else if (source[index] === ')' && --paramsDepth === 0) { paramsClose = index; break; }
  }
  assert.ok(paramsClose >= 0, `${name} parameter list must be terminated`);
  const brace = source.indexOf('{', paramsClose);
  let depth = 0;
  for (let index = brace; index < source.length; index += 1) {
    if (source[index] === '{') depth += 1;
    else if (source[index] === '}' && --depth === 0) return source.slice(start, index + 1);
  }
  throw new Error(`unterminated ${name}`);
}
// Live sources + a loader shared by the restart-guard block and the held-outcome block below.
// functionSource() slices from `function <name>(`, dropping the `async` keyword; put it back for
// _restartCtm, whose body awaits fetch/res.json (a non-async body with `await` will not parse). The
// banner's confirmed override + renderer live in js/app/restart-banner.js (non-frozen), evaluated out
// of the live source so the words and the request are measured on production code.
const INDEX_SOURCE = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
const RESTART_CTM_SRC = 'async ' + functionSource(INDEX_SOURCE, '_restartCtm');
const BANNER_SOURCE = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'app', 'restart-banner.js'), 'utf8');
const RESTART_ANYWAY_SRC = functionSource(BANNER_SOURCE, 'restartCtmAnyway');
/** Load the real _restartCtm / restartCtmAnyway with stubbed page globals; `responses` is consumed one per request. */
function loadRestartCtm({ responses, confirmAnswer = false }) {
  const calls = { fetch: [], toasts: [], confirmArgs: [], renderCalls: 0, inFlight: [] };
  const queue = responses.slice();
  const state = { token: 'tok', restartBanner: {} };
  const context = {
    state,
    _restartQuery: () => '&clientId=cid',
    _restartProgress: () => {},
    _setRestartInFlight: (on) => { calls.inFlight.push(on); },
    renderRestartBanner: () => { calls.renderCalls += 1; },
    window: {},
    fetch: async (url) => {
      calls.fetch.push(url);
      const next = queue.shift() || { status: 200, ok: true };
      return { status: next.status, ok: next.ok, json: next.json || (async () => ({})) };
    },
    confirm: (msg) => { calls.confirmArgs.push(msg); return confirmAnswer; },
    toast: (msg, opts) => calls.toasts.push({ msg, opts }),
    localStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
    setTimeout: () => 0,
    clearTimeout: () => {},
    _restartInFlight: false,
    _restartReconnectTimer: null,
  };
  // _restartCtm's non-OK branch and its no-answer branch call the REAL
  // holdRestartAnswer / holdRestartUnknown out of js/app/restart-banner.js — inject them so the test
  // drives production code, not a stub of it.
  context.window.RestartBannerPolicy = require('../public/js/restart-banner-policy');
  for (const name of ['holdRestartOutcome', 'holdRestartAnswer', 'holdRestartAnswerToast', 'holdRestartUnknown', 'noteRestartAccepted',
    'restartOutcomeDismissStoreKey', '_readRestartOutcomeDismissed', '_writeRestartOutcomeDismissed', '_announceRestartSuccess']) {
    context[name] = new Function('context', 'with (context) { return (' + functionSource(BANNER_SOURCE, name) + '); }')(context);
  }
  const factory = new Function('context', 'with (context) { return (' + RESTART_CTM_SRC + '); }');
  const restartCtm = factory(context);
  context._restartCtm = restartCtm; // restartCtmAnyway re-sends through it
  const anywayFactory = new Function('context', 'with (context) { return (' + RESTART_ANYWAY_SRC + '); }');
  return { restartCtm, restartCtmAnyway: anywayFactory(context), calls, state };
}
test('schema + code stale + backend restart, all segments in order', () => {
  const facts = {
    memda: {
      codeStale: true,
      bootSha: '6d7a09c' + '0'.repeat(33),
      headSha: 'deef5c247' + '0'.repeat(31),
      schemaAhead: true,
      schemaVersion: 63,
      schemaTargetVersion: 62,
    },
    ctm: {
      reloadRequired: true,
      backendRestartRequired: true,
      protocolIncompatible: false,
      loadedBuildId: '1a2b3c4d5',
      latestBuildId: '5d6e7f8a9',
    },
    // The CTM restart prompt is shown only when the gate allows it.
    gate: { ctm: { allowed: true } },
    dismissedFingerprint: null,
  };
  const d = decideRestartBanner(facts);
  assert.equal(
    d.text,
    'Memda schema ahead of code (db 63 > code 62) · Memda code 6d7a09c → deef5c2 · CTM backend restart required'
  );
  assert.deepEqual(d.actions, ['restart']);
  assert.equal(d.dismissible, true);
  assert.equal(d.visible, true);
  assert.equal(d.blocking, false);
  assert.equal(d.fingerprint, 'schema:63>62|code:6d7a09c>deef5c2|backend:1a2b3c4>5d6e7f8');
});
test('protocol incompatible is blocking and always visible', () => {
  const facts = {
    memda: null,
    ctm: {
      reloadRequired: false,
      backendRestartRequired: false,
      protocolIncompatible: true,
      loadedBuildId: '',
      latestBuildId: '',
    },
    dismissedFingerprint: 'protocol:1',
  };
  const d = decideRestartBanner(facts);
  assert.equal(d.blocking, true);
  assert.equal(d.dismissible, false);
  assert.equal(d.visible, true);
  assert.equal(d.text, 'Terminal protocol mismatch — reload required');
  // blocking: a server restart cannot fix this tab's own stale JS — plain reload instead of the restart group
  assert.deepEqual(d.actions, ['reload']);
  assert.equal(d.fingerprint, 'protocol:1');
});
test('dismissed fingerprint suppresses banner until facts change', () => {
  const baseMemda = {
    codeStale: true,
    bootSha: '6d7a09c' + '0'.repeat(33),
    headSha: 'deef5c247' + '0'.repeat(31),
    schemaAhead: true,
    schemaVersion: 63,
    schemaTargetVersion: 62,
  };
  const ctm = {
    reloadRequired: true,
    backendRestartRequired: true,
    protocolIncompatible: false,
    loadedBuildId: '1a2b3c4d5',
    latestBuildId: '5d6e7f8a9',
  };
  const gate = { ctm: { allowed: true } };
  const fingerprint = restartBannerFingerprint({ memda: baseMemda, ctm, gate });
  const dismissed = decideRestartBanner({ memda: baseMemda, ctm, gate, dismissedFingerprint: fingerprint });
  assert.equal(dismissed.visible, false);
  assert.equal(dismissed.dismissible, false);

  const changedMemda = { ...baseMemda, headSha: '1' + baseMemda.headSha.slice(1) };
  const changed = decideRestartBanner({ memda: changedMemda, ctm, gate, dismissedFingerprint: fingerprint });
  assert.equal(changed.visible, true);
});
test('no facts yields empty, invisible banner', () => {
  const facts = {
    memda: null,
    ctm: { reloadRequired: false, backendRestartRequired: false, protocolIncompatible: false, loadedBuildId: '', latestBuildId: '' },
    dismissedFingerprint: null,
  };
  const d = decideRestartBanner(facts);
  assert.equal(d.visible, false);
  assert.equal(d.text, '');
  assert.equal(d.fingerprint, '');
  assert.deepEqual(d.actions, []);
  assert.deepEqual(d.segments, []);

  const dNoArgs = decideRestartBanner();
  assert.equal(dNoArgs.visible, false);
  assert.equal(dNoArgs.text, '');
  assert.equal(dNoArgs.fingerprint, '');
  assert.deepEqual(dNoArgs.actions, []);
  assert.deepEqual(dNoArgs.segments, []);
});
test('reload-only: reloadRequired alone produces the reload segment', () => {
  const facts = {
    memda: null,
    ctm: { reloadRequired: true, backendRestartRequired: false, protocolIncompatible: false, loadedBuildId: '', latestBuildId: '' },
    dismissedFingerprint: null,
  };
  const d = decideRestartBanner(facts);
  assert.equal(d.text, 'New CTM interface installed — reload to use it');
  assert.equal(d.fingerprint, 'reload:>');
  assert.deepEqual(d.actions, ['restart']);
});
test('backend wins over reload when both true', () => {
  const facts = {
    memda: null,
    ctm: { reloadRequired: true, backendRestartRequired: true, protocolIncompatible: false, loadedBuildId: 'abcdef123', latestBuildId: 'zyxwvu987' },
    gate: { ctm: { allowed: true } },
    dismissedFingerprint: null,
  };
  const d = decideRestartBanner(facts);
  // segments array holds text; verify via fingerprint keys which retain the tags
  assert.equal(d.text.includes('CTM backend restart required'), true);
  assert.equal(d.text.includes('reload to use it'), false);
  assert.equal(d.fingerprint.includes('backend:'), true);
  assert.equal(d.fingerprint.includes('reload:'), false);
});
test('purity: module source contains no forbidden globals', () => {
  const modulePath = path.join(__dirname, '..', 'public', 'js', 'restart-banner-policy.js');
  const source = fs.readFileSync(modulePath, 'utf8');
  assert.equal(/\b(document|window|localStorage|Date)\b/.test(source), false);
});
test('meta: fuzz determinism and invariants over 1000 iterations (fixed-seed LCG)', () => {
  // Small deterministic LCG (Numerical Recipes constants), no deps.
  let state = 42;
  function nextRand() {
    state = (state * 1664525 + 1013904223) >>> 0;
    return state;
  }
  function pick(arr) {
    return arr[nextRand() % arr.length];
  }
  function pickBool() {
    return nextRand() % 2 === 0;
  }

  const shaAlphabet = ['6d7a09c0000000000000000000000000000000', 'deef5c2470000000000000000000000000000'];
  const buildIdAlphabet = ['1a2b3c4d5', '5d6e7f8a9'];

  let prevFingerprint = null;
  for (let i = 0; i < 1000; i++) {
    const facts = {
      memda: pickBool()
        ? {
            codeStale: pickBool(),
            bootSha: pick(shaAlphabet),
            headSha: pick(shaAlphabet),
            schemaAhead: pickBool(),
            schemaVersion: pick([62, 63]),
            schemaTargetVersion: pick([62, 63]),
          }
        : null,
      ctm: {
        reloadRequired: pickBool(),
        backendRestartRequired: pickBool(),
        protocolIncompatible: pickBool(),
        loadedBuildId: pick(buildIdAlphabet),
        latestBuildId: pick(buildIdAlphabet),
      },
      dismissedFingerprint: prevFingerprint,
    };

    const d = decideRestartBanner(facts);
    const d2 = decideRestartBanner(facts);

    assert.equal(d.fingerprint, restartBannerFingerprint(facts));
    assert.deepEqual(d, d2);

    if (facts.ctm.protocolIncompatible) {
      assert.equal(d.visible, true);
    }
    if (d.segments.length === 0) {
      assert.equal(d.visible, false);
    }
    if (!d.blocking && d.segments.length > 0) {
      assert.equal(d.visible, d.fingerprint !== prevFingerprint);
    }

    prevFingerprint = d.fingerprint;
  }
});
test('protocol mismatch on top of a backend restart keeps both facts in one line', () => {
  const facts = {
    memda: null,
    ctm: {
      reloadRequired: true,
      backendRestartRequired: true,
      protocolIncompatible: true,
      loadedBuildId: '1a2b3c4d5',
      latestBuildId: '5d6e7f8a9',
    },
    gate: { ctm: { allowed: true } },
    dismissedFingerprint: null,
  };
  const d = decideRestartBanner(facts);
  assert.equal(d.text, 'CTM backend restart required · Terminal protocol mismatch — reload required');
  assert.equal(d.blocking, true);
  assert.equal(d.dismissible, false);
  assert.deepEqual(d.actions, ['reload']);
  assert.equal(d.fingerprint, 'backend:1a2b3c4>5d6e7f8|protocol:1');
});
test('all four segment kinds render in their fixed order', () => {
  const facts = {
    memda: {
      codeStale: true,
      bootSha: '6d7a09c' + '0'.repeat(33),
      headSha: 'deef5c247' + '0'.repeat(31),
      schemaAhead: true,
      schemaVersion: 63,
      schemaTargetVersion: 62,
    },
    ctm: {
      reloadRequired: true,
      backendRestartRequired: true,
      protocolIncompatible: true,
      loadedBuildId: '1a2b3c4d5',
      latestBuildId: '5d6e7f8a9',
    },
    gate: { ctm: { allowed: true } },
    dismissedFingerprint: null,
  };
  const d = decideRestartBanner(facts);
  assert.deepEqual(d.segments, [
    'Memda schema ahead of code (db 63 > code 62)',
    'Memda code 6d7a09c → deef5c2',
    'CTM backend restart required',
    'Terminal protocol mismatch — reload required',
  ]);
  assert.deepEqual(d.actions, ['reload']);
});
// When the code is stale but bootSha === headSha (the content hash caught an
// UNCOMMITTED edit — no commit moved the sha), the pair text is meaningless, so the banner
// names the on-disk change instead. The fingerprint key is unchanged (same sha pair).
test('equal non-empty shas render the uncommitted-edit wording and keep the fingerprint', () => {
  const sha = 'abc1234' + '0'.repeat(33);
  const facts = {
    memda: {
      codeStale: true,
      bootSha: sha,
      headSha: sha,
      schemaAhead: false,
      schemaVersion: 63,
      schemaTargetVersion: 63,
    },
    ctm: {
      reloadRequired: false,
      backendRestartRequired: false,
      protocolIncompatible: false,
      loadedBuildId: '',
      latestBuildId: '',
    },
    dismissedFingerprint: null,
  };
  const d = decideRestartBanner(facts);
  assert.equal(d.text, 'Memda code changed on disk (abc1234, uncommitted)');
  assert.deepEqual(d.segments, ['Memda code changed on disk (abc1234, uncommitted)']);
  assert.equal(d.visible, true);
  // fingerprint key form is identical to the differing-sha case — a dismissal keys off the sha pair
  assert.equal(d.fingerprint, 'code:abc1234>abc1234');
  assert.equal(restartBannerFingerprint(facts), 'code:abc1234>abc1234');

  // differing shas still render today's pair text (regression guard for the branch)
  const moved = decideRestartBanner({
    ...facts,
    memda: { ...facts.memda, bootSha: '6d7a09c' + '0'.repeat(33), headSha: 'deef5c247' + '0'.repeat(31) },
  });
  assert.equal(moved.text, 'Memda code 6d7a09c → deef5c2');
  assert.equal(moved.fingerprint, 'code:6d7a09c>deef5c2');
});
// the dead-adopted-host fact. One segment, one 'resume' action while sessions are still lost,
// informational-only once the drain resumed them all, dismissed by the same fingerprint rule.
describe('hostDead fact', () => {
  const base = {
    memda: null,
    ctm: { reloadRequired: false, backendRestartRequired: false, protocolIncompatible: false, loadedBuildId: '', latestBuildId: '' },
    dismissedFingerprint: null,
  };
  const hostDead = (over = {}) => ({ hostId: 'pool-41001', at: 1700000000000, sessionCount: 13, remaining: 13, ...over });

  test('remaining > 0 renders the resume segment with a resume action', () => {
    const d = decideRestartBanner({ ...base, hostDead: hostDead({ remaining: 5 }) });
    assert.equal(d.text, '13 sessions lost with their host. Resume 5 sessions');
    assert.deepEqual(d.segments, ['13 sessions lost with their host. Resume 5 sessions']);
    assert.deepEqual(d.actions, ['resume']);
    assert.equal(d.visible, true);
    assert.equal(d.dismissible, true);
    assert.equal(d.fingerprint, 'host-dead:pool-41001|1700000000000');
  });

  test('remaining === 0 renders the informational segment with NO action', () => {
    const d = decideRestartBanner({ ...base, hostDead: hostDead({ remaining: 0 }) });
    assert.equal(d.text, '13 sessions lost with their host, 13 resumed');
    assert.deepEqual(d.actions, []);
    assert.equal(d.visible, true);
  });

  test('one session reads in the singular', () => {
    const d = decideRestartBanner({ ...base, hostDead: hostDead({ sessionCount: 1, remaining: 1 }) });
    assert.equal(d.text, '1 session lost with their host. Resume 1 session');
    assert.deepEqual(d.actions, ['resume']);
    const done = decideRestartBanner({ ...base, hostDead: hostDead({ sessionCount: 1, remaining: 0 }) });
    assert.equal(done.text, '1 session lost with their host, 1 resumed');
    assert.deepEqual(done.actions, []);
  });

  test('a missing `remaining` falls back to "nothing resumed yet" (button shown)', () => {
    const d = decideRestartBanner({ ...base, hostDead: hostDead({ remaining: undefined, sessionCount: 4 }) });
    assert.equal(d.text, '4 sessions lost with their host. Resume 4 sessions');
    assert.deepEqual(d.actions, ['resume']);
  });

  test('dismissal keys off the hostId|at fingerprint; a new `at` re-shows the banner', () => {
    const fact = hostDead({ remaining: 3 });
    const fingerprint = restartBannerFingerprint({ ...base, hostDead: fact });
    const dismissed = decideRestartBanner({ ...base, hostDead: fact, dismissedFingerprint: fingerprint });
    assert.equal(dismissed.visible, false, 'the exact same death stays hidden');

    const nextDeath = decideRestartBanner({
      ...base,
      hostDead: hostDead({ remaining: 3, at: 1700000009999 }),
      dismissedFingerprint: fingerprint,
    });
    assert.equal(nextDeath.visible, true, 'a NEW death at a new `at` re-shows');
    assert.notEqual(nextDeath.fingerprint, fingerprint);
  });

  test('the host-dead segment composes with an advisory fact (both actions offered)', () => {
    const d = decideRestartBanner({
      ...base,
      ctm: { reloadRequired: true, backendRestartRequired: true, protocolIncompatible: false, loadedBuildId: '1a2b3c4d5', latestBuildId: '5d6e7f8a9' },
      gate: { ctm: { allowed: true } },
      hostDead: hostDead({ remaining: 2 }),
    });
    assert.equal(d.text, 'CTM backend restart required · 13 sessions lost with their host. Resume 2 sessions');
    assert.deepEqual(d.actions, ['restart', 'resume']);
    assert.equal(d.fingerprint, 'backend:1a2b3c4>5d6e7f8|host-dead:pool-41001|1700000000000');
  });
});
// requestInstalledUpdateReload and runtime-02.js's onTerminalProtocolIncompatible are the
// two writers of state.restartBanner.ctm.backendRestartRequired; a backend restart is only
// ever cleared by the restart itself (a page reload resets client state entirely), so
// neither writer may downgrade it back to false just because its own message omits the
// flag. Evaluate the real function bodies out of the live source (not a reimplementation)
// so this pins production behavior, not a copy of it.
describe('writer facts', () => {
  const INDEX_SOURCE = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
  const RUNTIME02_SOURCE = fs.readFileSync(
    path.join(__dirname, '..', 'public', 'js', 'terminal', 'runtime-02.js'),
    'utf8'
  );
  const requestInstalledUpdateReloadSrc = functionSource(INDEX_SOURCE, 'requestInstalledUpdateReload');
  const onTerminalProtocolIncompatibleSrc = functionSource(RUNTIME02_SOURCE, 'onTerminalProtocolIncompatible');

  function freshState() {
    return {
      appRuntime: {
        loaded: { buildId: 'aaaaaaaaa' },
        latest: null,
        reloadRequired: false,
        reloadAutoAdopt: true,
        reloadReason: '',
        reloadRequiredAt: 0,
      },
      restartBanner: {
        memda: null,
        ctm: {
          reloadRequired: false,
          backendRestartRequired: false,
          protocolIncompatible: false,
          loadedBuildId: '',
          latestBuildId: '',
        },
      },
    };
  }

  function evalWriter(src, context) {
    const factory = new Function('context', 'with (context) { return (' + src + '); }');
    return factory(context);
  }

  function makeWriters(state) {
    const renderCalls = [];
    const context = {
      state,
      normalizeAppVersionInfo: (x) => x,
      Date,
      document: { getElementById: () => null },
      renderRestartBanner: (...args) => renderCalls.push(args),
    };
    return {
      requestInstalledUpdateReload: evalWriter(requestInstalledUpdateReloadSrc, context),
      onTerminalProtocolIncompatible: evalWriter(onTerminalProtocolIncompatibleSrc, context),
      renderCalls,
    };
  }

  test('a later protocol-mismatch message never downgrades a pending backend restart', () => {
    const state = freshState();
    const { requestInstalledUpdateReload, onTerminalProtocolIncompatible } = makeWriters(state);

    requestInstalledUpdateReload({ server: { buildId: 'bbbbbbbbb', backendRestartRequired: true } });
    onTerminalProtocolIncompatible({ backendRestartRequired: false });

    assert.equal(state.restartBanner.ctm.backendRestartRequired, true);
    assert.equal(state.restartBanner.ctm.protocolIncompatible, true);

    const d = decideRestartBanner({ ...state.restartBanner, gate: { ctm: { allowed: true } }, dismissedFingerprint: null });
    assert.equal(d.text, 'CTM backend restart required · Terminal protocol mismatch — reload required');
  });

  test('a later installed-update message never downgrades a pending backend restart', () => {
    const state = freshState();
    const { requestInstalledUpdateReload, onTerminalProtocolIncompatible } = makeWriters(state);

    onTerminalProtocolIncompatible({ backendRestartRequired: false });
    requestInstalledUpdateReload({ server: { buildId: 'bbbbbbbbb', backendRestartRequired: true } });

    assert.equal(state.restartBanner.ctm.backendRestartRequired, true);
  });

  test('backendRestartRequired stays false when neither writer ever reports it', () => {
    const state = freshState();
    const { requestInstalledUpdateReload, onTerminalProtocolIncompatible } = makeWriters(state);

    requestInstalledUpdateReload({ server: { buildId: 'bbbbbbbbb', backendRestartRequired: false } });
    onTerminalProtocolIncompatible({ backendRestartRequired: false });

    assert.equal(state.restartBanner.ctm.backendRestartRequired, false);
  });
});
// single-owner gate: pins the burn-down that replaces the two legacy
// header banners (#memda-restart-banner, #app-reload-banner) with the single
// #restart-banner element wired to this module's decideRestartBanner().
describe('single-owner gate', () => {
  const INDEX_PATH = path.join(__dirname, '..', 'public', 'index.html');
  const CSS_PATH = path.join(__dirname, '..', 'public', 'css', 'app.css');
  const JS_ROOT = path.join(__dirname, '..', 'public', 'js');

  function walkJsFiles(dir) {
    const out = [];
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === 'vendor') continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) out.push(...walkJsFiles(full));
      else if (entry.isFile() && entry.name.endsWith('.js')) out.push(full);
    }
    return out;
  }

  function countOccurrencesWithLines(source, needle) {
    const lines = source.split('\n');
    const hits = [];
    lines.forEach((line, idx) => {
      let from = 0;
      let at;
      while ((at = line.indexOf(needle, from)) !== -1) {
        hits.push(idx + 1);
        from = at + needle.length;
      }
    });
    return hits;
  }

  test('(a) public/index.html contains exactly ONE id="restart-banner"', () => {
    const source = fs.readFileSync(INDEX_PATH, 'utf8');
    const hits = countOccurrencesWithLines(source, 'id="restart-banner"');
    assert.equal(hits.length, 1, `expected exactly one id="restart-banner" in public/index.html, found at lines: ${hits.join(', ')}`);
  });

  test('(b) no leftover memda-restart-banner / app-reload-banner references', () => {
    const jsFiles = walkJsFiles(JS_ROOT);
    const targets = [INDEX_PATH, CSS_PATH, ...jsFiles];
    for (const forbidden of ['memda-restart-banner', 'app-reload-banner']) {
      for (const filePath of targets) {
        const source = fs.readFileSync(filePath, 'utf8');
        const hits = countOccurrencesWithLines(source, forbidden);
        assert.equal(
          hits.length,
          0,
          `expected zero occurrences of "${forbidden}" in ${filePath}, found at lines: ${hits.join(', ')}`
        );
      }
    }
  });

  // renderRestartBanner/dismissRestartBanner/setMemdaRestartFacts moved out of
  // public/index.html into public/js/app/restart-banner.js: locate the declaring file across
  // index.html + public/js/**/*.js
  // rather than assuming index.html, so the gate still pins the invariant regardless of
  // which file currently owns the function.
  function findFunctionDeclaration(name) {
    const indexSource = fs.readFileSync(INDEX_PATH, 'utf8');
    if (indexSource.includes(`function ${name}(`)) {
      return { filePath: INDEX_PATH, source: indexSource };
    }
    for (const filePath of walkJsFiles(JS_ROOT)) {
      const source = fs.readFileSync(filePath, 'utf8');
      if (source.includes(`function ${name}(`)) return { filePath, source };
    }
    return null;
  }

  // Files that declare `function ${name}(`, across public/index.html + public/js/**/*.js.
  function declaringFiles(name) {
    const indexSource = fs.readFileSync(INDEX_PATH, 'utf8');
    const all = [{ filePath: INDEX_PATH, source: indexSource }, ...walkJsFiles(JS_ROOT).map((filePath) => ({ filePath, source: fs.readFileSync(filePath, 'utf8') }))];
    return all.filter(({ source }) => source.includes(`function ${name}(`)).map((f) => f.filePath);
  }

  function assertSingleDeclaration(name) {
    const files = declaringFiles(name);
    assert.equal(
      files.length,
      1,
      `expected exactly one declaration of function ${name}( across public/index.html + public/js/**/*.js, found in: ${files.join(', ') || '(none)'}`
    );
  }

  test("(c) getElementById('restart-banner-msg') occurs exactly once, inside renderRestartBanner", () => {
    const needle = "getElementById('restart-banner-msg')";
    const indexSource = fs.readFileSync(INDEX_PATH, 'utf8');
    const jsFiles = walkJsFiles(JS_ROOT);
    let totalHits = 0;
    const indexHits = countOccurrencesWithLines(indexSource, needle);
    totalHits += indexHits.length;
    for (const filePath of jsFiles) {
      const source = fs.readFileSync(filePath, 'utf8');
      totalHits += countOccurrencesWithLines(source, needle).length;
    }
    assert.equal(
      totalHits,
      1,
      `expected exactly one occurrence of ${needle} across public/index.html + public/js/**/*.js, found ${totalHits} (public/index.html lines: ${indexHits.join(', ')})`
    );
    const found = findFunctionDeclaration('renderRestartBanner');
    assert.ok(found, 'function renderRestartBanner( must exist in public/index.html or public/js/**/*.js');
    const rendererSource = functionSource(found.source, 'renderRestartBanner');
    assert.ok(
      rendererSource.includes(needle),
      `expected ${needle} to be inside function renderRestartBanner( in ${found.filePath}`
    );
    assertSingleDeclaration('renderRestartBanner');
    assertSingleDeclaration('setMemdaRestartFacts');
  });

  // (e) restart dropdown group: the two fact-shaped buttons
  // ("Restart Memda" / "Reload now") became ONE split-button group — default
  // "Restart" = restartAll(), menu "Restart CTM" = svcAction('ctm','restart'),
  // menu "Restart Memda" = svcAction('memda','restart') — all three the SAME
  // verbatim calls the services menu makes, so attribution and the restart
  // guard confirm() are unchanged. Pins the markup wiring and that no legacy id is left.
  test('(e) the restart dropdown group wires its three actions verbatim and leaves no legacy button', () => {
    const source = fs.readFileSync(INDEX_PATH, 'utf8');
    const groupHits = countOccurrencesWithLines(source, 'id="restart-banner-restart-group"');
    assert.equal(groupHits.length, 1, `expected exactly one restart group, found at lines: ${groupHits.join(', ')}`);
    const groupStart = source.indexOf('id="restart-banner-restart-group"');
    const groupEnd = source.indexOf('id="restart-banner-dismiss"', groupStart);
    assert.ok(groupEnd > groupStart, 'dismiss button must follow the restart group');
    const group = source.slice(groupStart, groupEnd);
    const wiring = [
      ['restart-banner-restart', "onclick=\"restartAll()\""],
      ['restart-banner-restart-ctm', "svcAction('ctm','restart')"],
      ['restart-banner-restart-memda', "svcAction('memda','restart')"],
    ];
    for (const [id, call] of wiring) {
      const at = group.indexOf(`id="${id}"`);
      assert.ok(at >= 0, `group must contain id="${id}"`);
      const tag = group.slice(group.lastIndexOf('<', at), group.indexOf('>', at) + 1);
      assert.ok(tag.includes(call), `${id} must call ${call} verbatim, tag was: ${tag}`);
    }
    const legacyHits = countOccurrencesWithLines(source, 'id="restart-banner-memda"');
    assert.equal(legacyHits.length, 0, `legacy id="restart-banner-memda" must be gone from public/index.html, found at lines: ${legacyHits.join(', ')}`);
    // The plain Reload stays for the ONE blocking case (protocol mismatch) — outside the
    // group, wired verbatim to reloadForInstalledUpdate('banner').
    const reloadHits = countOccurrencesWithLines(source, 'id="restart-banner-reload"');
    assert.equal(reloadHits.length, 1, `expected exactly one reload button, found at lines: ${reloadHits.join(', ')}`);
    const reloadAt = source.indexOf('id="restart-banner-reload"');
    assert.ok(reloadAt > groupEnd - 'id="restart-banner-dismiss"'.length - 200 && reloadAt < groupEnd, 'reload button sits after the group and before dismiss');
    const reloadTag = source.slice(source.lastIndexOf('<', reloadAt), source.indexOf('>', reloadAt) + 1);
    assert.ok(reloadTag.includes("reloadForInstalledUpdate('banner')"), `reload must call reloadForInstalledUpdate('banner') verbatim, tag was: ${reloadTag}`);
    const found = findFunctionDeclaration('renderRestartBanner');
    const renderer = functionSource(found.source, 'renderRestartBanner');
    assert.ok(renderer.includes("getElementById('restart-banner-restart-group')"), 'renderer must own the group visibility');
    assert.ok(renderer.includes("getElementById('restart-banner-reload')"), 'renderer must own the reload visibility');
    assert.equal(renderer.includes('restart-banner-memda'), false, 'renderer must not reference the legacy restart-banner-memda');
  });

  test('(d) dismissRestartBanner never writes state.appRuntime or calls send(', () => {
    const found = findFunctionDeclaration('dismissRestartBanner');
    assert.ok(found, 'function dismissRestartBanner( must exist in public/index.html or public/js/**/*.js');
    const body = functionSource(found.source, 'dismissRestartBanner');
    assert.equal(body.includes('state.appRuntime'), false, `dismissRestartBanner must not write state.appRuntime, found in ${found.filePath}`);
    assert.equal(body.includes('send('), false, `dismissRestartBanner must not call send(, found in ${found.filePath}`);
    assertSingleDeclaration('dismissRestartBanner');
  });
});
// ---------------------------------------------------------------------------
// The desktop "Restart CTM" button asks the restart guard
// before it forces. `_restartCtm`'s FIRST request must carry no `force`; only an
// explicit `confirm()` on a guard refusal (HTTP 409 whose `error` starts
// "Blocked:") resends the same request with `&force=true`. A non-guard refusal
// (`restart_requester_required`) must never prompt and keeps today's toast.
// The real function body is evaluated out of the live index.html source, not a
// copy, so this pins production behavior (same technique as "writer facts").
// ---------------------------------------------------------------------------
describe('_restartCtm asks the restart guard before forcing', () => {
  const GUARD_BODY = {
    error: 'Blocked: 2 sessions would really be interrupted (sessions whose host survives the restart are not counted): fix-lane — turn in progress; its host may not survive the restart (same_cgroup); typing — running outside a session host; a restart stops it. Use ?force=true to override, or wait for the blocking work to settle.',
    active_sessions: 2,
    blocking_sessions: [
      { id: 's1', label: 'fix-lane', why_text: 'turn in progress; its host may not survive the restart (same_cgroup)' },
      { id: 's2', label: 'typing', why_text: 'running outside a session host; a restart stops it' },
    ],
  };

  test('the FIRST request carries no force, and a 200 ends there without prompting', async () => {
    const { restartCtm, calls } = loadRestartCtm({ responses: [{ status: 200, ok: true }] });
    await restartCtm();
    assert.equal(calls.fetch.length, 1, 'exactly one request');
    assert.ok(calls.fetch[0].includes('/api/restart/ctm?token=tok'), calls.fetch[0]);
    assert.ok(calls.fetch[0].includes('&clientId=cid'), 'the request is still attributed');
    assert.equal(calls.fetch[0].includes('force=true'), false, 'the first request must not force');
    assert.equal(calls.confirmArgs.length, 0, 'no prompt on success');
  });

  test('a guard refusal names what would be interrupted, asks once, and a NO sends no force', async () => {
    const { restartCtm, calls } = loadRestartCtm({ confirmAnswer: false, responses: [{ status: 409, ok: false, json: async () => GUARD_BODY }] });
    await restartCtm();
    assert.equal(calls.confirmArgs.length, 1, 'asks exactly once');
    assert.match(calls.confirmArgs[0], /2 session\(s\) would really be interrupted/, 'the prompt names the count of interrupted sessions');
    assert.match(calls.confirmArgs[0], /fix-lane/, 'the prompt names the blocking sessions');
    assert.match(calls.confirmArgs[0], /would really be interrupted/, 'the prompt carries the guard text');
    assert.equal(calls.fetch.length, 1, 'a NO sends no second request');
    assert.equal(calls.fetch[0].includes('force=true'), false);
    assert.equal(calls.toasts.length, 1, 'the blocked text may accompany the held outcome');
    // The toast is the POLICY's own sentence, not the server's raw `Blocked:` hint text.
    assert.equal(calls.toasts[0].msg, 'Restart not run: 2 sessions would be interrupted: fix-lane, typing.');
  });

  // The desktop confirm renders ONE LINE PER BLOCKER with its server-built
  // `why_text`, and says plainly that a surviving host is not listed. This is the measured half;
  // the in-browser look is the lead's /ctm-dev check.
  test('the confirm lists one line per blocker with its why_text, and notes survivors are not listed', async () => {
    const { restartCtm, calls } = loadRestartCtm({ confirmAnswer: false, responses: [{ status: 409, ok: false, json: async () => GUARD_BODY }] });
    await restartCtm();
    const prompt = calls.confirmArgs[0];
    assert.equal(
      prompt,
      'Restart CTM anyway? 2 session(s) would really be interrupted:\n'
        + '• fix-lane — turn in progress; its host may not survive the restart (same_cgroup)\n'
        + '• typing — running outside a session host; a restart stops it\n'
        + '\nSessions whose host survives the restart are not listed; they continue after it.',
      'one bullet per blocker, each carrying its why_text',
    );
  });

  test('an older server (no why_text) falls back to the blocker status rather than an empty line', async () => {
    const legacy = {
      error: 'Blocked: 1 running/waiting session would be interrupted. Use ?force=true to override.',
      active_sessions: 1,
      blocking_sessions: [{ id: 's1', label: 'legacy-lane', status: 'running' }],
    };
    const { restartCtm, calls } = loadRestartCtm({ confirmAnswer: false, responses: [{ status: 409, ok: false, json: async () => legacy }] });
    await restartCtm();
    assert.match(calls.confirmArgs[0], /• legacy-lane — running/, 'the status stands in for the missing why_text');
  });

  test('only an explicit YES resends the SAME request with force=true', async () => {
    const { restartCtm, calls } = loadRestartCtm({ confirmAnswer: true, responses: [{ status: 409, ok: false, json: async () => GUARD_BODY }, { status: 200, ok: true }] });
    await restartCtm();
    assert.equal(calls.fetch.length, 2, 'the first attempt then the forced retry');
    assert.equal(calls.fetch[0].includes('force=true'), false, 'the first attempt never forces');
    assert.ok(calls.fetch[1].includes('force=true'), calls.fetch[1]);
    assert.ok(calls.fetch[1].includes('/api/restart/ctm?token=tok'), 'the retry is the same request');
    assert.equal(calls.toasts.length, 0, 'a forced success is not toasted as a failure');
  });

  test("a non-guard refusal (restart_requester_required) never prompts and toasts the policy words", async () => {
    const body = { error: 'restart_requester_required', hint: 'Restart needs an identified requester.' };
    const { restartCtm, calls } = loadRestartCtm({ responses: [{ status: 409, ok: false, json: async () => body }] });
    await restartCtm();
    assert.equal(calls.confirmArgs.length, 0, 'the requester-required refusal is not the session guard');
    assert.equal(calls.fetch.length, 1, 'and it never retries');
    assert.equal(calls.toasts.length, 1);
    // The toast is the policy's own sentence; the server's raw hint is not a restart surface.
    assert.equal(calls.toasts[0].msg, 'Restart refused — not run: This page did not say who asked for the restart. Reload the page and try again.');
  });

  test('source facts — force is conditional and the guard refusal is what asks', () => {
    assert.match(RESTART_CTM_SRC, /\$\{force \? '&force=true' : ''\}/, 'force is appended only when the caller asked for it');
    assert.equal(RESTART_CTM_SRC.includes('_restartQuery()}&force=true'), false, 'the first request no longer hardcodes force=true');
    assert.match(RESTART_CTM_SRC, /body\.error\.startsWith\('Blocked:'\)/, 'a guard refusal is recognised by its Blocked: prefix');
    assert.match(RESTART_CTM_SRC, /confirm\(/, 'the guard refusal asks before forcing');
    // The forced retry also keeps the press's waivers.
    assert.match(RESTART_CTM_SRC, /return _restartCtm\(true, abandonBackup, holdCtx, overrideInhibitors\)/, 'only the explicit yes resends forced, keeping the waivers');
  });
});
// ---------------------------------------------------------------------------
// Every
// non-OK restart answer is held on the banner in the policy's OWN words and offers its confirmed
// override. The 409 `unvalidated_boot` refusal and its `allow_unvalidated=1` waiver were REMOVED,
// so the overrides that remain are the ones the SURVIVING refusals carry (the backup gate,
// backup_in_progress -> abandon_backup=true; requester-required -> reload). Other 409s (the session
// guard, requester-required) keep their handling — see the restart-guard block above. The flow is evaluated out
// of the live sources so this pins production behavior, not a copy.
// ---------------------------------------------------------------------------
describe('the desktop restart flow holds every non-OK answer and offers its override', () => {
  const BACKUP_BODY = {
    ok: false,
    error: 'backup_in_progress',
    backup: { started_at: '2026-11-29T21:00:00Z', deadline_at: '2026-11-29T21:30:00Z' },
    hint: 'a daily backup is running; POST ?abandon_backup=true to stop it',
  };

  test('a 409 backup_in_progress is held on the banner (not a transient toast only)', async () => {
    const { restartCtm, calls, state } = loadRestartCtm({ responses: [{ status: 409, ok: false, json: async () => BACKUP_BODY }] });
    await restartCtm();
    assert.equal(calls.fetch.length, 1, 'the first attempt is the only request');
    assert.equal(calls.fetch[0].includes('force=true'), false, 'the first attempt never forces');
    assert.ok(calls.renderCalls >= 1, 'the banner is re-rendered with the refusal');
    assert.equal(state.restartBanner.outcome.case, 'ctm:backup_in_progress', 'the refusal is held for the renderer/override');
    assert.match(state.restartBanner.outcome.body, /daily backup is running/);
    assert.equal(state.restartBanner.outcome.actions.find((a) => a.id === 'anyway').query, 'abandon_backup=true');
    assert.equal(calls.toasts.length, 1, 'the toast may accompany the held outcome');
  });

  test('"Restart anyway" with a NO asks first and sends nothing', async () => {
    const { restartCtm, restartCtmAnyway, calls } = loadRestartCtm({
      confirmAnswer: false,
      responses: [{ status: 409, ok: false, json: async () => BACKUP_BODY }, { status: 200, ok: true }],
    });
    await restartCtm();
    await restartCtmAnyway();
    assert.equal(calls.confirmArgs.length, 1, 'the override always asks for confirmation');
    assert.match(calls.confirmArgs[0], /backup/, 'the prompt names what the override stops');
    assert.equal(calls.fetch.length, 1, 'a NO sends no second request');
  });

  test('"Restart anyway" with a YES re-sends the SAME query plus abandon_backup=true (never force)', async () => {
    const { restartCtm, restartCtmAnyway, calls, state } = loadRestartCtm({
      confirmAnswer: true,
      responses: [{ status: 409, ok: false, json: async () => BACKUP_BODY }, { status: 200, ok: true }],
    });
    await restartCtm();
    await restartCtmAnyway();
    assert.equal(calls.fetch.length, 2, 'the first attempt then the override');
    assert.equal(calls.fetch[0].includes('abandon_backup=true'), false, 'the first attempt does not override');
    assert.ok(calls.fetch[1].includes('/api/restart/ctm?token=tok'), calls.fetch[1]);
    assert.ok(calls.fetch[1].includes('&clientId=cid'), 'the override re-uses the same query the first attempt used');
    assert.ok(calls.fetch[1].includes('abandon_backup=true'), calls.fetch[1]);
    assert.equal(calls.fetch[1].includes('force=true'), false, 'the override is not the session force');
    assert.equal(calls.fetch[1].includes('allow_unvalidated'), false, 'the removed waiver is never sent');
    assert.equal(state.restartBanner.outcome, null, 'the outcome clears once overridden');
  });

  test('another 409 (requester-required) is held on the banner too, and still toasts', async () => {
    const { restartCtm, calls, state } = loadRestartCtm({
      responses: [{ status: 409, ok: false, json: async () => ({ ok: false, error: 'restart_requester_required', hint: 'this request had no attributable requester' }) }],
    });
    await restartCtm();
    assert.equal(state.restartBanner.outcome.case, 'ctm:restart_requester_required', 'the requester-required outcome is held on the persistent surface');
    assert.ok(calls.renderCalls >= 1, 'the banner is re-rendered with the outcome');
    assert.equal(calls.toasts.length, 1, 'the answer is shown, never swallowed');
    // The toast repeats the POLICY's sentence — the server's raw `hint` is not a restart surface.
    assert.equal(calls.toasts[0].msg, `${state.restartBanner.outcome.title}: ${state.restartBanner.outcome.body}`);
    assert.equal(calls.toasts[0].msg.includes('attributable requester'), false, 'no raw server hint text');
    assert.match(calls.toasts[0].msg, /This page did not say who asked for the restart/);
    assert.equal(calls.toasts[0].opts.key, 'ctm-restart-failed');
    assert.equal(calls.inFlight.at(-1), false, 'the in-flight latch is released for both outcomes');
  });

  test('no restart toast ever carries the server raw hint, a ref name, or a waiver token', async () => {
    const { restartCtm, calls } = loadRestartCtm({ responses: [{ status: 409, ok: false, json: async () => BACKUP_BODY }] });
    await restartCtm();
    assert.equal(calls.toasts.length, 1);
    const msg = calls.toasts[0].msg;
    assert.equal(msg.includes('refs/landing/validated/main'), false, 'no ref name on the toast');
    assert.equal(msg.includes('allow_unvalidated'), false, 'no waiver token on the toast');
    assert.equal(msg.includes(BACKUP_BODY.hint), false, 'the raw server hint is never shown');
    assert.match(msg, /daily backup is running/, 'the policy sentence is what the toast shows');
  });

  test('a 5xx is held as the policy internal-error outcome (never toast-only)', async () => {
    const { restartCtm, calls, state } = loadRestartCtm({ responses: [{ status: 500, ok: false, json: async () => ({ ok: false }) }] });
    await restartCtm();
    assert.equal(state.restartBanner.outcome.case, 'ctm:internal_error', 'an unknown code changes the persistent surface');
    assert.match(state.restartBanner.outcome.body, /HTTP 500/);
    assert.equal(calls.toasts.length, 1);
    assert.equal(calls.toasts[0].msg, `${state.restartBanner.outcome.title}: ${state.restartBanner.outcome.body}`, 'the toast is the policy sentence');
    assert.match(calls.toasts[0].msg, /CTM hit an internal error \(HTTP 500\)/);
  });

  test('source facts: every non-OK answer is held, and no removed waiver survives in the override', () => {
    assert.match(RESTART_CTM_SRC, /holdRestartAnswerToast\(holdCtx, res, body\)/, 'the flow holds the outcome AND toasts the policy sentence for EVERY non-OK answer');
    assert.match(RESTART_CTM_SRC, /catch \{ holdRestartUnknown\(\); _setRestartInFlight\(false\); return; \}/, 'no answer holds "status unknown" and clears the latch');
    assert.match(RESTART_CTM_SRC, /\$\{abandonBackup \? '&abandon_backup=true' : ''\}/, 'the backup waiver is conditional');
    assert.match(RESTART_ANYWAY_SRC, /confirm\(/);
    assert.match(RESTART_ANYWAY_SRC, /_restartCtm\(false, true\)/, 'the override re-sends with abandon_backup');
    assert.doesNotMatch(RESTART_ANYWAY_SRC, /allow_unvalidated/, 'the removed waiver is gone from the override');
  });
});
// ---------------------------------------------------------------------------
// A relay-last-link warning is a DISMISSABLE CONFIRM, never a block. The server answers 409
// `restart_needs_ack` with `needsAck:true` and the warning(s); the policy turns it into Cancel +
// "Restart anyway" (the SAME request with `?ack_warnings=<codes>`), never a `force`.
// ---------------------------------------------------------------------------
describe('a relay-last-link warning renders as a dismissable confirm', () => {
  const POLICY = require('../public/js/restart-banner-policy');
  const WARNING = {
    code: 'relay_last_link',
    title: 'Restarting may leave this computer offline',
    detail: 'The relay is refusing new connections and this computer reaches the coordinator only through the relay. After a restart it may not reconnect until the relay accepts connections again.',
  };
  const BODY = { ok: false, error: 'restart_needs_ack', needsAck: true, warnings: [WARNING] };

  test('needsAck + warnings → Cancel / Restart anyway carrying ack_warnings (no force, no Blocked)', () => {
    const outcome = POLICY.describeRestartOutcome({ service: 'ctm', status: 409, body: BODY });
    assert.equal(outcome.case, 'ctm:relay_last_link');
    assert.equal(outcome.kind, 'warning');
    assert.equal(outcome.title, WARNING.title);
    assert.equal(outcome.body, WARNING.detail, 'the words are the server warning’s own, verbatim');
    assert.deepEqual(outcome.actions.map((a) => a.id), ['dismiss', 'anyway'], 'Cancel first, override second');
    assert.equal(outcome.actions.find((a) => a.id === 'dismiss').query, undefined, 'Cancel sends nothing');
    const anyway = outcome.actions.find((a) => a.id === 'anyway');
    assert.equal(anyway.query, 'ack_warnings=relay_last_link');
    assert.equal(anyway.query.includes('force'), false, 'acknowledging a warning is never a force');
    assert.match(anyway.confirm, /Restart anyway\?$/, 'the override asks first');
  });

  test('several warnings acknowledge every code, comma-joined', () => {
    const outcome = POLICY.describeRestartOutcome({ service: 'ctm', status: 409, body: { ...BODY, warnings: [{ code: 'relay_last_link' }, { code: 'other_warning' }] } });
    assert.equal(outcome.actions.find((a) => a.id === 'anyway').query, 'ack_warnings=relay_last_link,other_warning');
  });

  test('a needsAck body with NO warnings is NOT this case (it falls through, never a silent swallow)', () => {
    const outcome = POLICY.describeRestartOutcome({ service: 'ctm', status: 409, body: { ok: false, error: 'restart_needs_ack', needsAck: true, warnings: [] } });
    assert.notEqual(outcome.case, 'ctm:relay_last_link');
  });
});

// ---------------------------------------------------------------------------
// The services-panel "Restart All" button
// (id="svc-restart-all") follows the gate exactly like the CTM row above. While the door would refuse,
// its control IS the confirmed override — the gate's own label, a policy-worded confirm, and the
// gate's ONE waiver on the CTM step — and a plain "Restart All" is never offered. While the door allows
// (or the gate is unknown) it is the plain restartAll() it always was. The renderer and the override are
// evaluated out of the live source, so the words and the request are measured on production code.
// ---------------------------------------------------------------------------
describe('the services-panel Restart All follows the gate', () => {
  const POLICY = require('../public/js/restart-banner-policy');
  const ALL_IDS = ['svc-ctm-restart-note', 'svc-ctm-restart', 'svc-restart-all'];

  function gateEl(id) {
    return {
      id, dataset: {}, hidden: false, textContent: '', title: '', attrs: {}, disabled: false, onclick: null,
      setAttribute(n, v) { this.attrs[n] = v; },
      contains() { return false; },
      classList: { add() {}, remove() {}, toggle() {} },
    };
  }

  /** The renderer + the override out of the live restart-banner.js, a minimal DOM, and stubbed page globals. */
  function gateHarness(state, { confirmAnswer = false, stubRestartAll = false } = {}) {
    const els = Object.create(null);
    for (const id of ALL_IDS) els[id] = gateEl(id);
    const calls = { confirm: [], sent: [], memda: [], inFlight: [], plain: [] };
    const context = {
      state,
      window: { RestartBannerPolicy: POLICY },
      document: { getElementById: (id) => els[id] || null },
      confirm: (msg) => { calls.confirm.push(msg); return confirmAnswer; },
      _restartAlreadyInFlight: () => false,
      _setRestartInFlight: (on) => calls.inFlight.push(on),
      hideAppMenu: () => {},
      svcAction: async (...args) => { calls.memda.push(args); return {}; },
      _restartCtm: async (...args) => { calls.sent.push(args); },
    };
    for (const name of ['restartGateInfo', 'renderRestartGateLine', 'restartAllAnyway']) {
      context[name] = new Function('context', 'with (context) { return (' + functionSource(BANNER_SOURCE, name) + '); }')(context);
    }
    if (stubRestartAll) {
      context.restartAll = () => calls.plain.push('restartAll');
      context.restartAllAnyway = () => calls.plain.push('restartAllAnyway');
    }
    return { context, els, calls };
  }

  // The `unvalidated_boot` gate is gone. The ONE surviving gate
  // refusal (the daily backup) is what these cases exercise.
  const DOOR_GATE = { ctm: { allowed: false, blockers: [{ code: 'backup_in_progress', deadline_at: '2026-11-29T21:30:00Z' }] } };

  test('(backup_in_progress): reads "Restart All anyway…", asks first, and a NO sends nothing', async () => {
    const state = { appRuntime: { latest: null }, restartBanner: { ctm: {}, gate: DOOR_GATE } };
    const { context, els, calls } = gateHarness(state, { confirmAnswer: false });
    context.renderRestartGateLine();
    assert.equal(els['svc-restart-all'].textContent, 'Restart All anyway…', 'no plain Restart All while the door refuses');
    assert.equal(typeof els['svc-restart-all'].onclick, 'function', 'the inline restartAll() handler is replaced by the override');
    await els['svc-restart-all'].onclick();
    assert.equal(calls.confirm.length, 1, 'the override always asks for confirmation first');
    assert.match(calls.confirm[0], /backup/, 'the question is the gate line\'s own sentence');
    assert.deepEqual(calls.sent, [], 'a refused confirm sends no CTM request');
    assert.deepEqual(calls.memda, [], 'and no Memda request either');
    assert.deepEqual(calls.inFlight, [], 'and does not take the in-flight latch');
  });

  test('(backup_in_progress): a YES restarts Memda then CTM with exactly abandon_backup=true (never force)', async () => {
    const state = { appRuntime: { latest: null }, restartBanner: { ctm: {}, gate: DOOR_GATE } };
    const { context, els, calls } = gateHarness(state, { confirmAnswer: true });
    context.renderRestartGateLine();
    assert.equal(els['svc-restart-all'].textContent, 'Restart All anyway…');
    await els['svc-restart-all'].onclick();
    assert.deepEqual(calls.memda, [['memda', 'restart', { confirmed: true, keepLatch: true }]], "restartAll()'s Memda step");
    assert.equal(calls.sent.length, 1, 'exactly one CTM request');
    const [force, abandonBackup, holdCtx] = calls.sent[0];
    assert.equal(force, false, 'never force=true');
    assert.equal(abandonBackup, true, 'carries abandon_backup=true');
    assert.deepEqual(holdCtx, { service: 'all', memda: { ok: true } }, "the honest Memda result — restartAll()'s hold context");
    assert.deepEqual(calls.inFlight, [true], 'the in-flight latch is taken');
  });

  test('an allowing gate and a missing gate leave "Restart All" plain, wired to restartAll()', () => {
    for (const [label, gate] of [['allowing', { ctm: { allowed: true, blockers: [] } }], ['missing', undefined]]) {
      const state = { appRuntime: { latest: null }, restartBanner: { ctm: {}, gate } };
      const { context, els, calls } = gateHarness(state, { stubRestartAll: true });
      context.renderRestartGateLine();
      assert.equal(els['svc-restart-all'].textContent, 'Restart All', `gate ${label}: the plain label`);
      els['svc-restart-all'].onclick();
      assert.deepEqual(calls.plain, ['restartAll'], `gate ${label}: the onclick is the plain restartAll`);
    }
  });

  test('composed with the REAL _restartCtm, the CTM URL carries exactly the one waiver and no force', async () => {
    const state = { token: 'tok', appRuntime: { latest: null }, restartBanner: { ctm: {}, gate: DOOR_GATE } };
    const base = loadRestartCtm({ confirmAnswer: true, responses: [{ status: 200, ok: true }] });
    const els = Object.create(null);
    for (const id of ALL_IDS) els[id] = gateEl(id);
    const wrapper = {
      state,
      document: { getElementById: (id) => els[id] || null },
      window: { RestartBannerPolicy: POLICY },
      confirm: () => true,
      _restartAlreadyInFlight: () => false,
      _setRestartInFlight: () => {},
      hideAppMenu: () => {},
      svcAction: async () => ({}),
      _restartCtm: base.restartCtm,
    };
    for (const name of ['restartGateInfo', 'renderRestartGateLine', 'restartAllAnyway']) {
      wrapper[name] = new Function('context', 'with (context) { return (' + functionSource(BANNER_SOURCE, name) + '); }')(wrapper);
    }
    wrapper.renderRestartGateLine();
    await els['svc-restart-all'].onclick();
    assert.equal(base.calls.fetch.length, 1, 'one CTM request');
    const url = base.calls.fetch[0];
    assert.ok(url.startsWith('/api/restart/ctm?token=tok'), url);
    assert.ok(url.includes('abandon_backup=true'), `the backup waiver is on the URL: ${url}`);
    assert.equal(url.includes('force=true'), false, 'never force');
    assert.equal(url.includes('allow_unvalidated'), false, 'the removed waiver is never sent');
  });

  test('the words come from the policy module — no literal "Restart All anyway" in restart-banner.js', () => {
    assert.equal(BANNER_SOURCE.includes('Restart All anyway'), false, 'the label is never a literal in the renderer/override');
    assert.match(BANNER_SOURCE, /info\.allLabel/, 'the label is read from the policy gate info');
    assert.equal(POLICY.describeRestartGate(DOOR_GATE).allLabel, 'Restart All anyway…', 'the policy is the one source of the label');
    assert.equal(typeof POLICY.describeRestartGate(DOOR_GATE).allConfirm, 'string');
    assert.ok(POLICY.describeRestartGate(DOOR_GATE).allConfirm.length > 0, 'has its own confirm sentence');
    assert.equal(POLICY.describeRestartGate({ ctm: { allowed: true } }), null, 'no gate refusal → no override words');
  });
});
