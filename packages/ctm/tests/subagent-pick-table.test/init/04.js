'use strict';
const S = require('../state');
const pfakeSupervisor = require('../parts/01-fake-supervisor');
const assert = require('node:assert/strict');



// ---------------------------------------------------------------------------------------------
// The three final ADOPTION failure findings, reproduced by the root probe with
// the real production modules — explicit legacy acceptance, the failed-replay partial-lease leak and the
// endpoint-mismatch replayed-grant leak — plus the terminal-abandonment contract. Every case drives the
// real adoption entry point with synthetic (non-secret) records and counts the injected services.
// ---------------------------------------------------------------------------------------------
S.describe('native adoption failure paths', () => {
  const FP = 'b'.repeat(64);
  const REF = 'c'.repeat(32);

  function adoptionTarget(label) {
    return { sessionId: `wp7-${label}`, generation: 71, thread: `wp7-${label}-thread` };
  }

  function rowFields(target, carrier, fingerprint, settingsRef) {
    return { native_transport: carrier, native_cert_fingerprint: fingerprint, native_settings_ref: settingsRef };
  }

  // This describe owns its fixtures. The row shape mirrors the store/DB shape the
  // adoption path reads, so these cases never reach into a sibling describe's helper.
  function nativeRow(target, overrides = {}) {
    return {
      ctm_session_id: target.sessionId, agent: 'claude', route_id: S.SUBAGENT_PICK_ROUTE_ID, alias: 'anthropic-oauth',
      model: 'memda-worker', token: `ctml_${target.sessionId}_${target.generation}`,
      process_generation: target.generation, provider_thread_id: target.thread,
      bindings: [], profile_fingerprint: null, facts_revision: null, transition_id: null,
      native_transport: 'mtls-v1', native_cert_fingerprint: FP, native_settings_ref: REF,
      ...overrides,
    };
  }

  function probeDeps(target, row, counters, { proxyOk = true, adoptOk = true, endpoint = S.NATIVE_ENDPOINT, adoptThrows = false } = {}) {
    const store = {
      getSessionLeadToken: () => row,
      deleteSessionLeadToken: async () => { counters.row += 1; return 1; },
    };
    const supervisor = {
      adoptLeadToken: async () => { counters.replay += 1; return { ok: proxyOk }; },
      revokeLeadToken: async () => { counters.grant += 1; return { ok: true }; },
    };
    const settingsClient = {
      adopt: async () => {
        counters.adopt += 1;
        if (adoptThrows) throw new Error('settings client exploded');
        if (!adoptOk) return { ok: false, code: 'native_settings_adopt_failed' };
        return { ok: true, lease: { endpoint,
          release: async (options) => { counters.tracking += 1; counters.removes.push(options ? options.removeFiles === true : null); return { ok: true }; } } };
      },
    };
    const host = pfakeSupervisor.currentHostFixture(target.sessionId, target.generation, 'claude-code', target.thread);
    const actual = S.actualLeadRouteOwner(target.sessionId, host.recipe, host.current);
    return { deps: { store, supervisor, settingsClient, getNativeBaseUrl: () => S.NATIVE_ENDPOINT }, actual };
  }

  function emptyCounters() {
    return { adopt: 0, replay: 0, grant: 0, row: 0, tracking: 0, removes: [] };
  }

  S.it('a MIGRATED legacy-bearer row (null native fields) replays legacy byte-for-byte', async () => {
    const target = adoptionTarget('legacy-explicit');
    const row = { ...nativeRow(target, rowFields(target, 'legacy-bearer', null, null)) };
    const counters = emptyCounters();
    const { deps, actual } = probeDeps(target, row, counters);
    const result = await S.adoptLeadRouteForSession(target.sessionId, deps, actual);

    assert.ok(result, 'an explicitly migrated legacy row is ACCEPTED (it is the same fact as an omitted carrier)');
    assert.equal(counters.adopt, 0, 'NO settings adoption happens for a legacy bearer');
    assert.equal(counters.replay, 1, 'the legacy replay still runs');
    assert.equal(result.ownership.nativeTransport, undefined, 'and nothing is upgraded implicitly');
  });

  S.it('forged legacy metadata, an unknown carrier and a malformed mTLS union are all refused', async () => {
    for (const [label, fields] of [
      ['forged-legacy', rowFields(adoptionTarget('forged'), 'legacy-bearer', FP, null)],
      ['unknown-carrier', rowFields(adoptionTarget('unknown'), 'mtls-v2', FP, REF)],
      ['malformed-mtls', rowFields(adoptionTarget('malformed'), 'mtls-v1', 'not-hex', REF)],
    ]) {
      const target = adoptionTarget(label);
      const row = nativeRow(target, fields);
      const counters = emptyCounters();
      const { deps, actual } = probeDeps(target, row, counters);
      const result = await S.adoptLeadRouteForSession(target.sessionId, deps, actual);
      assert.equal(result, null, `${label} must fail closed`);
      assert.equal(counters.adopt, 0, `${label} never reaches the mTLS verifier`);
      assert.equal(counters.replay, 0, `${label} is never replayed as a legacy bearer`);
    }
  });

  S.it('a refused proxy replay releases the PARTIAL lease once (no row, no files) and retries fresh', async () => {
    const target = adoptionTarget('failed-replay');
    const row = nativeRow(target, rowFields(target, 'mtls-v1', FP, REF));
    const counters = emptyCounters();
    const { deps, actual } = probeDeps(target, row, counters, { proxyOk: false });
    const result = await S.adoptLeadRouteForSession(target.sessionId, deps, actual);

    assert.equal(result, null, 'a refused replay is a refused adoption');
    assert.equal(counters.adopt, 1, 'the settings client WAS consulted');
    assert.equal(counters.replay, 1, 'and the proxy replay refused');
    assert.equal(counters.tracking, 1, 'the partially obtained lease releases its CLIENT tracking exactly once');
    assert.deepEqual(counters.removes, [false], 'with removeFiles:false — a survivor\'s files are never removed');
    assert.equal(counters.row, 0, 'and its durable row is never deleted');

    // A retry must perform a FRESH verification (the failure is never cached).
    const retryCounters = emptyCounters();
    const retryDeps = probeDeps(target, row, retryCounters, { proxyOk: true });
    const retried = await S.adoptLeadRouteForSession(target.sessionId, retryDeps.deps, retryDeps.actual);
    assert.ok(retried, 'the retry re-verifies and succeeds');
    assert.equal(retryCounters.adopt, 1);
    assert.equal(retryCounters.replay, 1);
  });

  S.it('a THROWING replay also releases the partial lease once', async () => {
    const target = adoptionTarget('throwing-replay');
    const row = nativeRow(target, rowFields(target, 'mtls-v1', FP, REF));
    const counters = emptyCounters();
    const { deps, actual } = probeDeps(target, row, counters);
    deps.supervisor.adoptLeadToken = async () => { counters.replay += 1; throw new Error('proxy exploded'); };
    const result = await S.adoptLeadRouteForSession(target.sessionId, deps, actual);
    assert.equal(result, null);
    assert.equal(counters.adopt, 1);
    assert.equal(counters.tracking, 1, 'a thrown replay still releases the partial lease exactly once');
    assert.deepEqual(counters.removes, [false]);
    assert.equal(counters.row, 0);
  });

  S.it('concurrent failed claims share ONE partial release', async () => {
    const target = adoptionTarget('concurrent-failure');
    const row = nativeRow(target, rowFields(target, 'mtls-v1', FP, REF));
    const counters = emptyCounters();
    const { deps, actual } = probeDeps(target, row, counters, { proxyOk: false });
    const [a, b] = await Promise.all([
      S.adoptLeadRouteForSession(target.sessionId, deps, actual),
      S.adoptLeadRouteForSession(target.sessionId, deps, actual),
    ]);
    assert.equal(a, null);
    assert.equal(b, null);
    assert.equal(counters.adopt, 1, 'one shared verification for the same full tuple');
    assert.equal(counters.tracking, 1, 'and exactly one client-tracking release across both failures');
    assert.deepEqual(counters.removes, [false]);
  });

  S.it('an endpoint mismatch revokes the replayed grant, releases tracking, and keeps row/files', async () => {
    const target = adoptionTarget('endpoint-mismatch');
    const row = nativeRow(target, rowFields(target, 'mtls-v1', FP, REF));
    const counters = emptyCounters();
    const { deps, actual } = probeDeps(target, row, counters, { endpoint: S.nativeLeadEndpoint.buildNativeLeadBaseUrl({ port: 4998 }) });
    const result = await S.adoptLeadRouteForSession(target.sessionId, deps, actual);

    assert.equal(result, null, 'a mismatched endpoint is a typed relaunch requirement');
    assert.equal(counters.replay, 1, 'the replay had already happened');
    assert.equal(counters.grant, 1, 'so the EXACT replayed grant is revoked');
    assert.equal(counters.tracking, 1, 'and the attempt releases its client tracking once');
    assert.deepEqual(counters.removes, [false]);
    assert.equal(counters.row, 0, 'the durable row is untouched');
  });

  S.it('a mismatched claimant cannot poison a concurrently VALID claimant', async () => {
    const target = adoptionTarget('shared-endpoint');
    const row = nativeRow(target, rowFields(target, 'mtls-v1', FP, REF));
    const counters = emptyCounters();
    // The bad claimant's CONFIGURED endpoint (its own launch's base URL) differs; its lease endpoint
    // stays at the default. Both claimants otherwise present the same full tuple, so the bad one JOINS
    // the good one's coalesced verification and never runs its own adopt — its own per-claim fence is
    // the configured endpoint, and that is where it must decline.
    const bad = probeDeps(target, row, counters);
    bad.deps.getNativeBaseUrl = () => S.nativeLeadEndpoint.buildNativeLeadBaseUrl({ port: 4998 });
    const good = probeDeps(target, row, counters);
    // The VALID claimant is started FIRST so it owns the SHARED verification for this tuple (the module
    // coalesces one verification per full tuple): the mismatched claimant then joins that verification,
    // declines on ITS OWN endpoint fence, and must leave the shared grant/lease exactly as it found them.
    const goodPromise = S.adoptLeadRouteForSession(target.sessionId, good.deps, good.actual);
    const badPromise = S.adoptLeadRouteForSession(target.sessionId, bad.deps, bad.actual);
    const [goodResult, badResult] = await Promise.all([goodPromise, badPromise]);
    assert.equal(badResult, null, 'the mismatched claimant is refused');
    assert.ok(goodResult, 'the valid claimant still wins');
    assert.equal(counters.grant, 0, 'and the shared grant it needs is never revoked by the failed attempt');
    assert.equal(counters.tracking, 0, 'nor is the shared lease released while a claimant still needs it');
  });
});

// ---------------------------------------------------------------------------------------------
// A FAILED verification never revokes the SURVIVOR's existing grant, and the failure keeps a
// finite stage/reason/cause diagnostic that no caller-supplied text can widen. Every case drives the
// real adoption entry point with synthetic (non-secret) records and counts the injected services.
// ---------------------------------------------------------------------------------------------
S.describe('native adoption ownership and diagnostics', () => {
  const lifetime = require('../../../lib/session-create/native-lead-lifetime');
  const FP = 'b'.repeat(64);
  const REF = 'c'.repeat(32);

  function target(label) {
    return { sessionId: `wp2-${label}`, generation: 91, thread: `wp2-${label}-thread` };
  }

  function nativeRow(t, overrides = {}) {
    return {
      ctm_session_id: t.sessionId, agent: 'claude', route_id: S.SUBAGENT_PICK_ROUTE_ID, alias: 'anthropic-oauth',
      model: 'memda-worker', token: `ctml_${t.sessionId}_${t.generation}`,
      process_generation: t.generation, provider_thread_id: t.thread,
      bindings: [], profile_fingerprint: null, facts_revision: null, transition_id: null,
      native_transport: 'mtls-v1', native_cert_fingerprint: FP, native_settings_ref: REF,
      ...overrides,
    };
  }

  // A ~30-char slice of attacker-controlled text; the tests below inject it into every failure channel
  // that exists (exception message, refusal code) and assert it never reaches a diagnostic line.
  const SECRET_TEXT = 'ctml_TOP_SECRET_bearer /private/settings.json';

  function emptyCounters() {
    return { adopt: 0, replay: 0, grant: 0, row: 0, tracking: 0, removes: [], files: 0 };
  }

  // The real adoption path, wired to counting stubs. `adoptResult`/`replay` describe the two failure
  // channels: the settings verification and the proxy replay.
  function deps(t, row, counters, options = {}) {
    const store = {
      getSessionLeadToken: () => row,
      deleteSessionLeadToken: async () => { counters.row += 1; return 1; },
    };
    const supervisor = {
      adoptLeadToken: async () => {
        counters.replay += 1;
        if (options.replayThrows) {
          const error = new Error(SECRET_TEXT);
          if (options.replayThrows.code) error.code = options.replayThrows.code;
          throw error;
        }
        return options.replayRefusal || { ok: true };
      },
      revokeLeadToken: async () => { counters.grant += 1; return { ok: true }; },
    };
    const lease = {
      fingerprint: FP, settingsRef: REF, endpoint: options.endpoint || S.NATIVE_ENDPOINT,
      commit: () => true, isCommitted: () => true,
      async release(releaseOptions) {
        counters.tracking += 1;
        counters.removes.push(releaseOptions ? releaseOptions.removeFiles === true : null);
        if (releaseOptions && releaseOptions.removeFiles === true) counters.files += 1;
        if (options.releaseThrows) throw new Error(SECRET_TEXT);
        return releaseOptions && releaseOptions.removeFiles === true
          ? { ok: true, filesRemoved: true }
          : { ok: true, filesRetained: true };
      },
    };
    const settingsClient = {
      async adopt() {
        counters.adopt += 1;
        if (options.adoptThrows) {
          const error = new Error(SECRET_TEXT);
          if (options.adoptThrows.code) error.code = options.adoptThrows.code;
          throw error;
        }
        if (options.adoptRefusal) return options.adoptRefusal;
        return { ok: true, lease };
      },
    };
    const host = pfakeSupervisor.currentHostFixture(t.sessionId, t.generation, 'claude-code', t.thread);
    const actual = S.actualLeadRouteOwner(t.sessionId, host.recipe, host.current);
    return {
      settingsClient, lease,
      deps: {
        store, supervisor, settingsClient, getNativeBaseUrl: () => S.NATIVE_ENDPOINT,
        ...(options.depsPatch || {}),
      },
      actual,
    };
  }

  async function captureStderr(run) {
    const chunks = [];
    const original = process.stderr.write;
    process.stderr.write = (chunk) => { chunks.push(String(chunk)); return true; };
    try { await run(); } finally { process.stderr.write = original; }
    return { lines: chunks.join('').split('\n').filter(Boolean) };
  }

  function adoptionFailureLines(lines) {
    return lines.filter((line) => line.includes('[lead-route] native adoption failed'));
  }

  S.it('a refused PROXY replay releases the partial lease once and revokes NOTHING (no grant, row or file)', async () => {
    const t = target('proxy-refused');
    const counters = emptyCounters();
    const harness = deps(t, nativeRow(t), counters, { replayRefusal: { ok: false, reason: 'admin_rejected' } });

    const captured = await captureStderr(async () => {
      const result = await S.adoptLeadRouteForSession(t.sessionId, harness.deps, harness.actual);
      assert.equal(result, null, 'a refused replay is a refused adoption');
    });

    assert.equal(counters.adopt, 1, 'the settings verification ran');
    assert.equal(counters.replay, 1, 'and the proxy replay refused');
    assert.equal(counters.grant, 0, 'the SURVIVOR\'s existing grant is NEVER revoked on a failed verification');
    assert.equal(counters.row, 0, 'nor is its durable row deleted');
    assert.equal(counters.files, 0, 'nor are its files removed');
    assert.equal(counters.tracking, 1, 'the borrowed partial tracking is released exactly once');
    assert.deepEqual(counters.removes, [false], 'client tracking only — removeFiles:false keeps the survivor\'s files');

    const failureLines = adoptionFailureLines(captured.lines);
    assert.equal(failureLines.length, 1, 'one bounded diagnostic per failed attempt');
    assert.ok(failureLines[0].includes('stage=proxy'), `stage names the PROXY (S7), got: ${failureLines[0]}`);
    assert.ok(failureLines[0].includes('reason=admin_rejected'), 'the proxy refusal reason is retained verbatim');
    assert.ok(failureLines[0].includes('cause=unknown'), 'no cause was proven for a plain refusal');
  });

  S.it('a THROWING proxy replay keeps the cause code and never logs the exception text', async () => {
    const t = target('proxy-threw');
    const counters = emptyCounters();
    const harness = deps(t, nativeRow(t), counters, { replayThrows: { code: 'native_lead_listener_closed' } });

    const captured = await captureStderr(async () => {
      assert.equal(await S.adoptLeadRouteForSession(t.sessionId, harness.deps, harness.actual), null);
    });

    assert.equal(counters.grant, 0, 'a THROWN replay is not a replayed grant either');
    assert.equal(counters.row, 0);
    assert.equal(counters.tracking, 1);
    assert.deepEqual(counters.removes, [false]);

    const failureLines = adoptionFailureLines(captured.lines);
    assert.equal(failureLines.length, 1);
    assert.ok(failureLines[0].includes('stage=proxy'));
    assert.ok(failureLines[0].includes('reason=unknown'),
      `a cause code is never promoted into a reason: ${failureLines[0]}`);
    assert.ok(failureLines[0].includes('cause=native_lead_listener_closed'),
      'the exact allowlisted cause is kept (native_lead_listener_closed)');
    for (const line of captured.lines) {
      assert.equal(line.includes(SECRET_TEXT), false, `no caller/exception text may be logged: ${line}`);
      assert.equal(line.includes('/private/settings.json'), false, `no settings path may be logged: ${line}`);
    }
  });

  S.it('reason and cause are separate vocabularies — a reason word in `error` is never promoted', async () => {
    const t = target('proxy-reason-in-error');
    const counters = emptyCounters();
    // `'revoked'` IS a proxy reason, but it arrives in `error` (the underlying-condition field), and the
    // refusal's own reason is not in vocabulary. Neither may be inferred from the other: the reason stays
    // unknown (never promoted from free-form/underlying text) and the cause stays unknown (`'revoked'` is
    // not one of the two cause codes).
    const harness = deps(t, nativeRow(t), counters, {
      replayRefusal: { ok: false, reason: 'some_unlisted_reason', error: 'revoked' },
    });

    const captured = await captureStderr(async () => {
      assert.equal(await S.adoptLeadRouteForSession(t.sessionId, harness.deps, harness.actual), null);
    });

    const failureLines = adoptionFailureLines(captured.lines);
    assert.equal(failureLines.length, 1);
    assert.ok(failureLines[0].includes('stage=proxy'), failureLines[0]);
    assert.ok(failureLines[0].includes('reason=unknown'), failureLines[0]);
    assert.ok(failureLines[0].includes('cause=unknown'), failureLines[0]);
    assert.equal(counters.grant, 0, 'and this refusal still revokes nothing');
    assert.equal(counters.tracking, 1);
  });

  S.it('the REAL supervisor refusal shape keeps its reason AND its listener-closed cause', async () => {
    const t = target('proxy-real-shape');
    const counters = emptyCounters();
    // The exact production shape: the reason is the supervisor's bounded refusal and the underlying
    // handoff condition travels in `error` (see `_registerLeadTokenIntoChild`). Ignoring `error` is what
    // reported the live 00:47:11Z handoff failure as a bare `cause=unknown`.
    const harness = deps(t, nativeRow(t), counters, {
      replayRefusal: { ok: false, reason: 'admin_rejected', error: 'native_lead_listener_closed' },
    });

    const captured = await captureStderr(async () => {
      assert.equal(await S.adoptLeadRouteForSession(t.sessionId, harness.deps, harness.actual), null);
    });

    const failureLines = adoptionFailureLines(captured.lines);
    assert.equal(failureLines.length, 1);
    assert.ok(failureLines[0].includes('stage=proxy'), failureLines[0]);
    assert.ok(failureLines[0].includes('reason=admin_rejected'), failureLines[0]);
    assert.ok(failureLines[0].includes('cause=native_lead_listener_closed'),
      `the underlying condition is named when the supervisor puts the code in \`error\`: ${failureLines[0]}`);
    assert.equal(counters.grant, 0, 'and the survivor grant is still never revoked');
    assert.equal(counters.tracking, 1);
    assert.deepEqual(counters.removes, [false]);
  });

  S.it('an unallowlisted supervisor `error` stays unknown and is never echoed', async () => {
    const t = target('proxy-error-garbage');
    const counters = emptyCounters();
    const harness = deps(t, nativeRow(t), counters, {
      replayRefusal: { ok: false, reason: 'admin_rejected', error: SECRET_TEXT },
    });

    const captured = await captureStderr(async () => {
      assert.equal(await S.adoptLeadRouteForSession(t.sessionId, harness.deps, harness.actual), null);
    });

    const failureLines = adoptionFailureLines(captured.lines);
    assert.equal(failureLines.length, 1);
    assert.ok(failureLines[0].includes('cause=unknown'), `free-form error text maps to unknown: ${failureLines[0]}`);
    for (const line of captured.lines) {
      assert.equal(line.includes(SECRET_TEXT), false, `the raw error text is never printed: ${line}`);
    }
    assert.equal(counters.grant, 0);
  });

  S.it('a refused SETTINGS verification reports stage=settings with its own bounded code', async () => {
    const t = target('settings-refused');
    const counters = emptyCounters();
    const harness = deps(t, nativeRow(t), counters, { adoptRefusal: { ok: false, code: 'native_settings_stale_owner' } });

    const captured = await captureStderr(async () => {
      assert.equal(await S.adoptLeadRouteForSession(t.sessionId, harness.deps, harness.actual), null);
    });

    assert.equal(counters.replay, 0, 'a refused settings verification never reaches the proxy');
    assert.equal(counters.grant, 0);
    assert.equal(counters.row, 0);
    assert.equal(counters.tracking, 0, 'no partial lease was ever obtained');

    const failureLines = adoptionFailureLines(captured.lines);
    assert.equal(failureLines.length, 1);
    assert.ok(failureLines[0].includes('stage=settings'), `settings failures are NOT relabeled as proxy failures: ${failureLines[0]}`);
    assert.ok(failureLines[0].includes('reason=native_settings_stale_owner'));
  });

  S.it('an unallowlisted settings/proxy code maps to unknown instead of echoing caller text', async () => {
    const settingsTarget = target('settings-garbage');
    const settingsCounters = emptyCounters();
    const settingsHarness = deps(settingsTarget, nativeRow(settingsTarget), settingsCounters, { adoptRefusal: { ok: false, code: SECRET_TEXT } });
    const settingsCaptured = await captureStderr(async () => {
      assert.equal(await S.adoptLeadRouteForSession(settingsTarget.sessionId, settingsHarness.deps, settingsHarness.actual), null);
    });
    const settingsLines = adoptionFailureLines(settingsCaptured.lines);
    assert.equal(settingsLines.length, 1);
    assert.ok(settingsLines[0].includes('reason=unknown'), `an unknown code maps to unknown: ${settingsLines[0]}`);
    assert.equal(settingsLines[0].includes(SECRET_TEXT), false, 'the code itself is never echoed');

    const proxyTarget = target('proxy-garbage');
    const proxyCounters = emptyCounters();
    const proxyHarness = deps(proxyTarget, nativeRow(proxyTarget), proxyCounters, { replayRefusal: { ok: false, reason: SECRET_TEXT } });
    const proxyCaptured = await captureStderr(async () => {
      assert.equal(await S.adoptLeadRouteForSession(proxyTarget.sessionId, proxyHarness.deps, proxyHarness.actual), null);
    });
    const proxyLines = adoptionFailureLines(proxyCaptured.lines);
    assert.equal(proxyLines.length, 1);
    assert.ok(proxyLines[0].includes('stage=proxy'));
    assert.ok(proxyLines[0].includes('reason=unknown'), `a non-vocabulary reason maps to unknown: ${proxyLines[0]}`);
    assert.equal(proxyLines[0].includes(SECRET_TEXT), false);
    assert.equal(proxyCounters.grant, 0);
    assert.equal(proxyCounters.tracking, 1);
  });

  S.it('a claimant refused on its OWN fence cannot revoke the concurrent successful claimant', async () => {
    const t = target('concurrent-mixed');
    const counters = emptyCounters();
    const winner = deps(t, nativeRow(t), counters);
    // Both claimants present the SAME full tuple, so they share ONE verification; the loser's own
    // configured endpoint differs, so IT declines on its per-claim fence while the winner adopts.
    const loser = deps(t, nativeRow(t), counters, {
      depsPatch: { getNativeBaseUrl: () => S.nativeLeadEndpoint.buildNativeLeadBaseUrl({ port: 4997 }) },
    });
    const winnerResult = await S.adoptLeadRouteForSession(t.sessionId, winner.deps, winner.actual);
    const loserResult = await S.adoptLeadRouteForSession(t.sessionId, loser.deps, loser.actual);

    assert.equal(loserResult, null, 'the mismatched claimant is refused');
    assert.ok(winnerResult, 'the valid claimant still wins');
    assert.equal(counters.adopt, 1, 'one coalesced verification for the shared tuple');
    assert.equal(counters.grant, 0, 'the survivor grant the winner still needs is never revoked');
    assert.equal(counters.tracking, 0, 'nor is the shared lease released while the winner references it');
    assert.equal(counters.row, 0);
    await lifetime.releaseLeadRouteLifetime(winnerResult.lifetimeClaim, { preserveFiles: true });
  });

  S.it('two concurrent FAILED claims release the shared partial lease exactly once', async () => {
    const t = target('concurrent-failed');
    const counters = emptyCounters();
    const harness = deps(t, nativeRow(t), counters, { replayRefusal: { ok: false, reason: 'proxy_unavailable' } });

    const captured = await captureStderr(async () => {
      const [a, b] = await Promise.all([
        S.adoptLeadRouteForSession(t.sessionId, harness.deps, harness.actual),
        S.adoptLeadRouteForSession(t.sessionId, harness.deps, harness.actual),
      ]);
      assert.equal(a, null);
      assert.equal(b, null);
    });

    assert.equal(counters.adopt, 1, 'one coalesced verification for the same full tuple');
    assert.equal(counters.grant, 0, 'and no claimant revokes the survivor\'s grant');
    assert.equal(counters.row, 0);
    assert.equal(counters.tracking, 1, 'the shared partial lease is released exactly once');
    assert.deepEqual(counters.removes, [false]);
    assert.equal(adoptionFailureLines(captured.lines).length, 1,
      'the shared failure is reported once, not once per claimant');
  });

  S.it('a failed attempt drops only its own unreferenced association and leaves the next one fresh', async () => {
    const t = target('sequential-fresh');
    const counters = emptyCounters();
    const row = nativeRow(t);
    const ownership = {
      token: row.token, ctmSessionId: t.sessionId, processGeneration: t.generation, providerThreadId: t.thread,
      nativeTransport: 'mtls-v1', nativeCertFingerprint: FP, nativeSettingsRef: REF,
      purpose: 'native-claude-passthrough', alias: 'anthropic-oauth', routeId: null, model: null, staged: false,
    };

    const first = deps(t, row, counters, { replayRefusal: { ok: false, reason: 'revoked' } });
    await captureStderr(async () => {
      assert.equal(await S.adoptLeadRouteForSession(t.sessionId, first.deps, first.actual), null);
    });
    assert.equal(counters.tracking, 1, 'the borrowed partial lease is released once');
    assert.equal(lifetime.getLeadRouteLifetimeMetadata(ownership), null,
      'an unreferenced failed record leaves no association and no tombstone behind');

    const second = deps(t, row, counters, { replayRefusal: { ok: false, reason: 'revoked' } });
    await captureStderr(async () => {
      assert.equal(await S.adoptLeadRouteForSession(t.sessionId, second.deps, second.actual), null);
    });
    assert.equal(counters.adopt, 2, 'the second attempt runs a FRESH verification (the failure is never cached)');
    assert.equal(counters.tracking, 2, 'and releases its OWN partial lease');
    assert.deepEqual(counters.removes, [false, false]);
    assert.equal(counters.grant, 0, 'still no grant revoke');
    assert.equal(counters.row, 0);
  });

  S.it('a RETAINED record (failed release, obligation kept) still releases a later attempt\'s own lease', async () => {
    const t = target('sequential-retained');
    const counters = emptyCounters();
    const row = nativeRow(t);
    const ownership = {
      token: row.token, ctmSessionId: t.sessionId, processGeneration: t.generation, providerThreadId: t.thread,
      nativeTransport: 'mtls-v1', nativeCertFingerprint: FP, nativeSettingsRef: REF,
      purpose: 'native-claude-passthrough', alias: 'anthropic-oauth', routeId: null, model: null, staged: false,
    };
    // Attempt 1 cannot release its lease (the release throws): the record is RETAINED with the durable
    // obligation, which is exactly the record a later attempt has to keep working with.
    const first = deps(t, row, counters, { replayRefusal: { ok: false, reason: 'revoked' }, releaseThrows: true });
    await captureStderr(async () => {
      assert.equal(await S.adoptLeadRouteForSession(t.sessionId, first.deps, first.actual), null);
    });
    assert.equal(counters.tracking, 1, 'the failed release was attempted once');
    assert.equal(counters.grant, 0, 'and it never revoked the survivor grant');
    const retained = lifetime.getLeadRouteLifetimeMetadata(ownership);
    assert.ok(retained, 'the un-released obligation keeps the record addressable');
    assert.ok(retained.obligations.some((entry) => entry.code === 'abandoned_lease_release_failed'),
      'and the failure is visible as an obligation, never swallowed');

    // Attempt 2 obtains its OWN partial lease and fails the same way: it must release exactly once too,
    // never be skipped because an EARLIER attempt already released on this retained record.
    const second = deps(t, row, counters, { replayRefusal: { ok: false, reason: 'revoked' } });
    await captureStderr(async () => {
      assert.equal(await S.adoptLeadRouteForSession(t.sessionId, second.deps, second.actual), null);
    });
    assert.equal(counters.adopt, 2, 'the second attempt runs a FRESH verification');
    assert.equal(counters.tracking, 2, 'and releases its own partial lease');
    assert.deepEqual(counters.removes, [false, false]);
    assert.equal(counters.grant, 0, 'still no grant revoke');
    assert.equal(counters.row, 0);
  });

  S.it('a confirmed real exit still revokes the OWNED grant of a successful adoption (unchanged)', async () => {
    const t = target('owned-exit');
    const counters = emptyCounters();
    const harness = deps(t, nativeRow(t), counters);
    const adopted = await S.adoptLeadRouteForSession(t.sessionId, harness.deps, harness.actual);
    assert.ok(adopted, 'the adoption succeeds');
    assert.equal(counters.grant, 0, 'a successful adoption revokes nothing');

    // The survivor's own host really exits: the production factory classifies the full event and the
    // owned grant is revoked exactly once — terminal cleanup keeps its authority.
    const exits = [];
    const adapter = { onData() {}, kill() {}, onExit(handler) { exits.push(handler); return { dispose() {} }; } };
    assert.equal(lifetime.bindLeadRouteLifetimeToProcess(adopted.lifetimeClaim, adapter, { hosted: true }).ok, true);
    exits[0]({ exitCode: 0, signal: 0, spawnFailed: false, exitSource: 'eof' });
    await lifetime.releaseLeadRouteLifetime(adopted.lifetimeClaim, { proof: true });
    assert.equal(counters.grant, 1, 'the owned grant is revoked once by the real exit');
    assert.equal(counters.row, 1, 'and the owned durable row with it');
  });
});

// ---------------------------------------------------------------------------------------------
// BOOT-ORDER REGRESSION: server.js configures this table during boot, BEFORE
// delegate-worker.configure() installs the proxy readiness singleton in
// lib/session-create/proxy-route-readiness.js. So a readiness captured EAGERLY at configure time is
// `null` forever, and every route push the table is designed to make -- `publish({ensureAlias})` from
// the launch path and the `newAliases` loop of a refresh pass -- is silently skipped. Live symptom: a
// fresh proxy refused the native Agent child with `deployment_revision_mismatch` even though the
// launcher's own push was disabled. The readiness is therefore resolved LAZILY at each push site and
// may be supplied as either the object (existing callers) or a zero-arg getter (server boot).
// ---------------------------------------------------------------------------------------------
S.describe('lazy route readiness: the boot-order regression', () => {
  S.beforeEach(() => { S.pickTable._internals.reset(); S.pickTable._internals.satisfyBootFence(); });

  S.it('a getter that is null at configure time pushes the pick alias on noteLaunch, and is re-read per call', async () => {
    const fs = pfakeSupervisor.fakeSupervisor();
    const fr = pfakeSupervisor.fakeReadiness();
    // The exact server boot order: the table is configured while the readiness singleton is unset.
    const holder = { current: null };
    S.pickTable.configure({ supervisor: fs.supervisor, readiness: () => holder.current });
    assert.equal(holder.current, null, 'the readiness singleton is unset at configure time');

    // Before the singleton exists there is nothing to push to -- and nothing throws.
    await pfakeSupervisor.noteLaunch('s1', pfakeSupervisor.routed('deepseek-x', 'r1'));
    assert.deepEqual(fs.calls.pushed, [[S.ENTRY_R1]], 'the pick push itself is unconditional');
    assert.deepEqual(fr.calls.pushed, [], 'no readiness yet -> no route push');

    // delegate-worker.configure() installs it AFTER the pick table: the NEXT push must see it.
    holder.current = fr.readiness;
    await pfakeSupervisor.noteLaunch('s1', pfakeSupervisor.routed('glm', 'r2'));

    assert.deepEqual(fr.calls.pushed, ['r2'], 'the readiness is resolved at USE time, not at configure time');
    assert.deepEqual(fs.calls.pushed.at(-1), [{ ctmSessionId: 's1', processGeneration: 1, harness: 'claude-code',
      revision: 2, alias: 'r2', model: 'glm', effort: undefined, metadataRevision: 'a'.repeat(64) }]);
  });

  S.it('a getter that is already populated at configure time pushes the pick alias once on noteLaunch', async () => {
    const fs = pfakeSupervisor.fakeSupervisor();
    const fr = pfakeSupervisor.fakeReadiness();
    S.pickTable.configure({ supervisor: fs.supervisor, readiness: () => fr.readiness });

    await pfakeSupervisor.noteLaunch('s1', pfakeSupervisor.routed('deepseek-x', 'r1'));

    assert.deepEqual(fs.calls.pushed, [[S.ENTRY_R1]]);
    assert.deepEqual(fr.calls.pushed, ['r1'], 'pushRoutesIfNeeded is called with the pick alias');
  });

  S.it('a refresh pass that ADOPTS a routed entry (empty table) pushes that alias through the getter', async () => {
    const fs = pfakeSupervisor.fakeSupervisor();
    const fr = pfakeSupervisor.fakeReadiness();
    const holder = { current: null };
    S.pickTable.configure({
      supervisor: fs.supervisor,
      readiness: () => holder.current,
      listLiveLeadSessions: () => [pfakeSupervisor.live('s1')],
      resolveSubagentPick: async () => pfakeSupervisor.routed('deepseek-x', 'r1'),
    });
    // Adoption shape: this process published nothing (the table is empty), and the live lead resolves
    // to a routed pick. The alias is therefore NEW to the table and must be pushed to the proxy.
    assert.equal(S.pickTable._internals.entries.size, 0);
    holder.current = fr.readiness;

    await S.pickTable.refreshLive();

    assert.equal(S.pickTable._internals.entries.get('s1')?.alias, 'r1', 'the adopted entry is recorded');
    assert.deepEqual(fr.calls.pushed, ['r1'], 'the adopted alias is pushed exactly once');
    assert.deepEqual(fs.calls.pushed.at(-1), [S.ENTRY_R1]);
  });

  S.it('a throwing getter skips the route push, reports exactly one line, and still pushes the pick', async () => {
    const fs = pfakeSupervisor.fakeSupervisor();
    S.pickTable.configure({ supervisor: fs.supervisor, readiness: () => { throw new Error('readiness singleton missing'); } });

    const stderrChunks = [];
    const originalWrite = process.stderr.write;
    process.stderr.write = (chunk) => { stderrChunks.push(String(chunk)); return true; };
    try {
      await pfakeSupervisor.noteLaunch('s1', pfakeSupervisor.routed('deepseek-x', 'r1'));
    } finally {
      process.stderr.write = originalWrite;
    }

    assert.deepEqual(fs.calls.pushed, [[S.ENTRY_R1]], 'the pick push still lands: a route push is best-effort');
    const lines = stderrChunks.filter((line) => line.includes('[subagent-pick-table]'));
    assert.equal(lines.length, 1, 'exactly one REPORT line for the failed readiness resolution');
    assert.ok(lines[0].includes('readiness resolution failed'), 'the report names the readiness failure');
    assert.ok(lines[0].includes('readiness singleton missing'), 'and carries the underlying message');
  });

  S.it('a getter returning null/undefined is "no readiness": no push, no report, pick push still lands', async () => {
    const fs = pfakeSupervisor.fakeSupervisor();
    for (const value of [null, undefined]) {
      // This pin re-resets per iteration (it reconfigures per value), which re-arms the boot fence the
      // describe's beforeEach just satisfied -- so mark it satisfied again here, the same seam the
      // sibling pins use: the pin exercises post-boot publish behaviour, not the fence itself.
      S.pickTable._internals.reset();
      S.pickTable._internals.satisfyBootFence();
      fs.calls.pushed.length = 0;
      S.pickTable.configure({ supervisor: fs.supervisor, readiness: () => value });

      const stderrChunks = [];
      const originalWrite = process.stderr.write;
      process.stderr.write = (chunk) => { stderrChunks.push(String(chunk)); return true; };
      try {
        await pfakeSupervisor.noteLaunch('s1', pfakeSupervisor.routed('deepseek-x', 'r1'));
      } finally {
        process.stderr.write = originalWrite;
      }

      assert.deepEqual(fs.calls.pushed, [[S.ENTRY_R1]], String(value) + ': the pick push still lands');
      assert.deepEqual(stderrChunks.filter((line) => line.includes('[subagent-pick-table]')), [],
        String(value) + ': "no readiness" is not a failure and is not reported');
    }
  });
});

// ── Input ownership: the restored source-text pin for lib/native-lead-settings-argv.js ─────────
// The split moved the purity read out of the entry. Its `path.join` base is now the
// cross-file alias `S.__dirname` (bound in the entry as `__dirname`), which tools/test-impact-graph.js
// cannot resolve from one file alone -- so the source-text READ input the pre-split entry owned was
// lost the moment the entry stopped holding the read. This contract derives that ONE read from the
// ACTUAL emitted AST (inline `require('node:fs')` / `require('node:path')` callee shapes included),
// ties its base to the entry's own `S.__dirname = __dirname` binding, and proves both canonical
// first-40-line declarations name exactly the derived physical target -- a literal file, never a
// recursive JS glob standing in for one. The bounded world below is in-memory: no buildGraph, no
// subprocess, no server, no clock, no sleep and no filesystem write.
S.it('input ownership: the entry and init/02 declare the native-lead-settings-argv source-text read', () => {
  const acorn = require('acorn');
  const crypto = require('node:crypto');
  const fsMod = require('node:fs');
  const pathMod = require('node:path');
  const graphLib = require('../../../../../tools/test-impact-graph.js');
  const digestLib = require('../../../../../tools/test-input-digest.js');

  const fragment = 'subagent-pick-table.test';
  const testsDir = S.__dirname;                                    // the LOGICAL entry directory
  const repoRoot = require('@memda/shared/repo-root').resolveRepoRoot(testsDir);
  assert.equal(pathMod.resolve(testsDir), pathMod.resolve(__dirname, '..', '..'),
    'S.__dirname is the logical entry directory the declarations resolve against');
  const entryRel = `packages/ctm/tests/${fragment}.js`;
  const readerFragmentRels = [`${fragment}.js`, `${fragment}/state.js`, `${fragment}/parts/01-fake-supervisor.js`,
    `${fragment}/init/01.js`, `${fragment}/init/02.js`, `${fragment}/init/03.js`, `${fragment}/init/04.js`];
  const readerRepoRels = readerFragmentRels.map((rel) => `packages/ctm/tests/${rel}`);
  const sourceOf = new Map(readerFragmentRels.map((rel) => [rel, fsMod.readFileSync(pathMod.join(testsDir, rel), 'utf8')]));
  const pinFragmentRel = `${fragment}/init/02.js`;

  const walk = (node, ancestors, visit) => {
    if (!node || typeof node.type !== 'string') return;
    visit(node, ancestors);
    const next = ancestors.concat(node);
    for (const key of Object.keys(node)) {
      if (key === 'type' || key === 'start' || key === 'end' || key === 'loc' || key === 'range') continue;
      const value = node[key];
      for (const child of Array.isArray(value) ? value : [value]) walk(child, next, visit);
    }
  };
  const parse = (source) => acorn.parse(source, { ecmaVersion: 'latest', sourceType: 'script', allowHashBang: true });
  const moduleAlias = (node, spec) => (node.type === 'VariableDeclarator' && node.id.type === 'Identifier'
    && node.init && node.init.type === 'CallExpression' && node.init.callee.type === 'Identifier'
    && node.init.callee.name === 'require' && node.init.arguments[0] && node.init.arguments[0].value === spec
    ? node.id.name : null);
  const inlineRequire = (node, spec) => Boolean(node) && node.type === 'CallExpression'
    && node.callee.type === 'Identifier' && node.callee.name === 'require'
    && node.arguments[0] && node.arguments[0].type === 'Literal' && node.arguments[0].value === spec;
  const memberName = (node, object) => (node && node.type === 'MemberExpression' && !node.computed
    && node.object.type === 'Identifier' && node.object.name === object
    && node.property.type === 'Identifier' ? node.property.name : null);
  const literalString = (node) => (node && node.type === 'Literal' && typeof node.value === 'string' ? node.value : null);
  const aliasSets = (ast) => {
    const fsAliases = new Set(); const pathAliases = new Set();
    walk(ast, [], (node) => {
      for (const spec of ['node:fs', 'fs']) { const alias = moduleAlias(node, spec); if (alias) fsAliases.add(alias); }
      for (const spec of ['node:path', 'path']) { const alias = moduleAlias(node, spec); if (alias) pathAliases.add(alias); }
    });
    return { fsAliases, pathAliases };
  };
  // The two callee shapes the emitted file really uses: an inline `require('node:fs')` receiver or a bound alias.
  const isReadFileCallee = (callee, fsAliases) => {
    if (!callee || callee.type !== 'MemberExpression' || callee.computed) return false;
    if (callee.property.type !== 'Identifier' || callee.property.name !== 'readFileSync') return false;
    return callee.object.type === 'Identifier' ? fsAliases.has(callee.object.name)
      : inlineRequire(callee.object, 'node:fs');
  };
  const isPathCall = (node, pathAliases) => {
    if (!node || node.type !== 'CallExpression') return false;
    const callee = node.callee;
    if (!callee || callee.type !== 'MemberExpression' || callee.computed) return false;
    if (callee.property.type !== 'Identifier' || !['join', 'resolve'].includes(callee.property.name)) return false;
    return callee.object.type === 'Identifier' ? pathAliases.has(callee.object.name)
      : inlineRequire(callee.object, 'node:path');
  };

  // The entry binds the S member the pin joins on to its OWN lexical __dirname -- derived, not assumed.
  const dirnameMembers = [];
  walk(parse(sourceOf.get(`${fragment}.js`)), [], (node) => {
    if (node.type !== 'AssignmentExpression') return;
    const member = memberName(node.left, 'S');
    if (member && node.right.type === 'Identifier' && node.right.name === '__dirname') dirnameMembers.push(member);
  });
  assert.deepEqual(dirnameMembers, ['__dirname'],
    'the entry must bind exactly one S member to its own lexical __dirname');
  const [dirnameMember] = dirnameMembers;

  const derivePins = (rel, source) => {
    const ast = parse(source);
    const { fsAliases, pathAliases } = aliasSets(ast);
    const found = [];
    walk(ast, [], (node) => {
      if (node.type !== 'CallExpression' || !isReadFileCallee(node.callee, fsAliases)) return;
      if (literalString(node.arguments[1]) !== 'utf8') return;
      const joined = node.arguments[0];
      if (!isPathCall(joined, pathAliases)) return;
      const [anchor, ...rest] = joined.arguments;
      const base = memberName(anchor, 'S');
      if (!base || rest.length === 0 || !rest.every((part) => literalString(part) !== null)) return;
      found.push({ rel, base, segments: rest.map((part) => literalString(part)) });
    });
    return found;
  };

  const pins = readerFragmentRels.flatMap((rel) => derivePins(rel, sourceOf.get(rel)));
  assert.equal(pins.length, 1, `exactly one source-text read pin must exist (found ${JSON.stringify(pins)})`);
  const [pin] = pins;
  assert.equal(pin.rel, pinFragmentRel, 'the pin reader is the init/02.js purity contract');
  assert.equal(pin.base, dirnameMember, 'the pin join base is the S member the entry binds to its own __dirname');
  const targetAbs = pathMod.resolve(testsDir, ...pin.segments);
  const targetRel = pathMod.relative(repoRoot, targetAbs).split(pathMod.sep).join('/');
  assert.equal(pathMod.isAbsolute(targetRel), false, 'the derived pin target must resolve inside the repo');
  assert.equal(targetRel.startsWith('../'), false, 'the source pin stays inside this repo');
  assert.equal(targetAbs, pathMod.join(repoRoot, targetRel), 'the derived target is the resolved join, not a label');
  assert.equal(fsMod.existsSync(targetAbs), true, `${targetRel} must be a real tracked file`);
  assert.equal(targetRel.startsWith('packages/ctm/tests/'), false, 'the pin target is product source, not a fixture');

  // The actual loader determines this bounded executable world; a stale hand-written file list
  // cannot silently miss a newly loaded fragment.
  const loaderTargets = graphLib.parseFile(entryRel, sourceOf.get(`${fragment}.js`)).edges
    .map((spec) => graphLib.resolveSpecifier(pathMod.join(repoRoot, entryRel), spec, repoRoot, graphLib.DEFAULT_ROOTS))
    .filter(Boolean).map((abs) => pathMod.relative(repoRoot, abs).split(pathMod.sep).join('/'));
  assert.deepEqual([...new Set(loaderTargets)].sort(), readerRepoRels.filter((rel) => rel !== entryRel).sort(),
    'the bounded source corpus is exactly the actual loader state/part/init dependencies');
  const targetImports = graphLib.parseFile(`packages/ctm/tests/${pinFragmentRel}`, sourceOf.get(pinFragmentRel)).edges
    .map((spec) => graphLib.resolveSpecifier(pathMod.join(testsDir, pinFragmentRel), spec, repoRoot, graphLib.DEFAULT_ROOTS))
    .filter((abs) => abs === targetAbs);
  assert.ok(targetImports.length > 0, 'an actual reader import also resolves to the AST-derived source pin');

  // --- declarations: literal, inside the first 40 lines, and exactly the derived target --------------
  const declaredOf = (rel) => digestLib.parseDeclaredInputsFromText(pathMod.join(testsDir, rel), sourceOf.get(rel))
    .map((abs) => pathMod.posix.normalize(pathMod.relative(repoRoot, abs)));
  const declaredPerReader = new Map(readerFragmentRels.map((rel) => [rel, declaredOf(rel)]));
  assert.deepEqual([...declaredPerReader.get(`${fragment}.js`)].sort(), [targetRel],
    'the logical entry must declare exactly the one derived pin target');
  assert.deepEqual([...declaredPerReader.get(pinFragmentRel)].sort(), [targetRel],
    'the physical reader must declare the same target at its own depth');
  for (const rel of readerFragmentRels) {
    if (rel === `${fragment}.js` || rel === pinFragmentRel) continue;
    assert.deepEqual(declaredPerReader.get(rel), [], `${rel} is exec-only and declares no input of its own`);
  }
  for (const rel of [`${fragment}.js`, pinFragmentRel]) {
    const headers = sourceOf.get(rel).split('\n', 40).filter((line) => /^\/\/\s*@test-inputs:/.test(line));
    assert.equal(headers.length, 1, `${rel} carries exactly one declaration inside its first 40 lines`);
    assert.equal(headers[0].includes('*'), false, `${rel} declares one literal file, never a recursive glob`);
  }

  // --- counterfactuals: the linkage is the actual literals, not a canned target list ------------------
  const readerSource = sourceOf.get(pinFragmentRel);
  const retargetedSource = readerSource.replace("'..', 'lib', 'native-lead-settings-argv.js'", "'..', 'lib', 'native-lead-settings.js'");
  assert.notEqual(retargetedSource, readerSource, 'the retarget counterfactual must really rewrite the read literal');
  const retargetedPins = derivePins(pinFragmentRel, retargetedSource);
  assert.equal(retargetedPins.length, 1, 'a retargeted read is still one pin');
  const retargetedRel = pathMod.posix.normalize(pathMod.relative(repoRoot,
    pathMod.resolve(testsDir, ...retargetedPins[0].segments)));
  assert.notEqual(retargetedRel, targetRel, 'retargeting the read literal must move the derived target');
  assert.equal(declaredPerReader.get(pinFragmentRel).includes(retargetedRel), false,
    'the committed declaration no longer names a retargeted read -- the linkage is the literal, not a canned list');

  const renamedSource = readerSource.replace('.join(S.__dirname,', '.join(S.__otherDir,');
  assert.notEqual(renamedSource, readerSource, 'the rename counterfactual must really rewrite the join base');
  const renamedPins = derivePins(pinFragmentRel, renamedSource);
  assert.equal(renamedPins.length, 1, 'a renamed join base is still one pin');
  assert.notEqual(renamedPins[0].base, dirnameMember,
    'only the entry-bound __dirname member ties the read to the logical entry');
  assert.equal(dirnameMembers.includes(renamedPins[0].base), false, 'no other S member is bound to the entry dirname');

  // --- canonical declared-input expansion + result-cache digest on a bounded in-memory world ----------
  const controlRel = 'packages/ctm/package.json';
  const FIXED_ASSET_DIGEST = '4b8e1f7a2c9d035e6a1b8f42d7e30c9518f6a2b49e5c0713f2d84a60b3c17e95';
  assert.match(FIXED_ASSET_DIGEST, /^[0-9a-f]{64}$/, 'the held-fixed asset identity must be a real 64-hex digest');
  const world = new Map(readerRepoRels.map((rel, index) => [rel, sourceOf.get(readerFragmentRels[index])]));
  world.set(targetRel, `synthetic-input:${targetRel}\n`);
  world.set(controlRel, `synthetic-control:${controlRel}\n`);
  const blobShaOf = (map) => new Map([...map].map(([rel, text]) => [rel, crypto.createHash('sha1').update(text).digest('hex')]));
  const worldHasher = blobShaOf(world);
  for (const [rel, sha] of worldHasher) {
    assert.match(sha, /^[0-9a-f]{40}$/, `${rel} must carry a valid 40-hex SHA-1 blob identity`);
  }
  const readText = (map) => (rel) => {
    const text = map.get(rel);
    if (text === undefined) throw new Error(`unexpected digest read: ${rel}`);
    return text;
  };
  const execClosure = [...readerRepoRels, targetRel];
  const digestOf = (map, closure) => digestLib.digestForTest(entryRel, {
    graph: { edges: new Map([[entryRel, new Set(closure)]]), readEdges: new Map() },
    rootDir: repoRoot,
    tier: 'unit',
    resourceClass: ['pure'],
    blobShaOf: blobShaOf(map),
    readText: readText(map),
    assetDigestFor: () => FIXED_ASSET_DIGEST,
  }).digest;
  const mutate = (map, rel) => { const next = new Map(map); next.set(rel, `${map.get(rel)}// wp-4b mutation\n`); return next; };
  const base = digestOf(world, execClosure);
  assert.match(base, /^[0-9a-f]{64}$/, 'the bounded probe must produce a valid digest');
  assert.notEqual(digestOf(mutate(world, targetRel), execClosure), base,
    'a change to the declared pin target must move the logical entry input digest');
  assert.equal(digestOf(mutate(world, controlRel), execClosure), base,
    `${controlRel} is not an input of this test and must not move the digest`);

  // The declaration-only world leaves the target OUT of the exec closure, so sensitivity can only come
  // from the restored declaration -- the exec graph must not be what carries the target.
  const declarationOnly = readerRepoRels;
  assert.equal(declarationOnly.includes(targetRel), false, 'the bounded world leaves the target out of the closure');
  const declarationOnlyBase = digestOf(world, declarationOnly);
  assert.notEqual(declarationOnlyBase, base, 'carrying the target only by declaration changes the manifest');
  assert.notEqual(digestOf(mutate(world, targetRel), declarationOnly), declarationOnlyBase,
    'outside the exec closure the declaration alone still moves the digest');
  assert.equal(digestOf(mutate(world, controlRel), declarationOnly), declarationOnlyBase,
    'and an unrelated control still moves nothing');

  // A single literal declaration whose file is gone fails closed, never silently digests the same.
  const missing = new Map(world);
  missing.delete(targetRel);
  assert.throws(() => digestOf(missing, declarationOnly), (error) => error.code === 'DECLARED_INPUT_NOT_FOUND',
    'deleting the declared literal input must fail closed as DECLARED_INPUT_NOT_FOUND');

  const declaredTargets = new Set(digestLib.declaredTestInputShas(repoRoot, new Set(execClosure), {
    blobShaOf: worldHasher, readText: readText(world),
  }).map(([rel]) => rel));
  assert.deepEqual([...declaredTargets], [targetRel],
    'the canonical expansion over the bounded family closure is exactly the one declared pin target');
  assert.equal(declaredTargets.has(controlRel), false, `${controlRel} must stay outside the declared input set`);

  const execGraph = {
    edges: new Map([[entryRel, new Set(execClosure)]]),
    reverse: new Map(execClosure.map((rel) => [rel, new Set([entryRel])])),
    readEdges: new Map([[entryRel, new Set(declaredTargets)]]),
    readReverse: new Map([...declaredTargets].map((rel) => [rel, new Set([entryRel])])),
    execEdges: new Map(),
    execReverse: new Map(),
    dynamicCounts: new Map(),
  };
  const hit = graphLib.selectTests(execGraph, [targetRel], { tests: [entryRel] });
  assert.ok(hit.selected.has(entryRel), 'the declared pin target must select the logical entry');
  assert.deepEqual(hit.unmapped, [], 'the pin target must be a known graph input');
  const controlHit = graphLib.selectTests(execGraph, [controlRel], { tests: [entryRel] });
  assert.equal(controlHit.selected.has(entryRel), false, `${controlRel} must not select the logical entry`);
  assert.deepEqual(controlHit.unmapped, [controlRel], 'an unrelated control stays unmapped');
});
