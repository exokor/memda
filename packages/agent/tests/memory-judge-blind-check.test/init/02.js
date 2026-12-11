'use strict';
const S = require('../state');
const pstubComplete = require('../parts/01-stub-complete');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const PIN = 'pin-provider:pin-model';



S.test('a per-request timeout counts as unparsed and books its worst-case spend', async () => {
  const fx = pstubComplete.neededFirstFixture(2);
  const calls = [];
  const hang = (args) => { calls.push(args); return new Promise(() => {}); };
  const { code, out, err: errOut } = await pstubComplete.runCalibration(
    ['--calibrate', '--labels', 'needed_first', '--sample-rate', '0.15', '--min-per-label', '2',
      '--price-in-usd-per-mtok', '4', '--price-out-usd-per-mtok', '20', '--request-timeout-ms', '1000', '--json'],
    // The injected timer fires the deadline synchronously — no real sleep.
    pstubComplete.calibDeps(fx, hang, { setTimeout: (cb) => { cb(); return 0; }, clearTimeout: () => {} }),
  );
  assert.equal(code, 0, errOut);
  const payload = JSON.parse(out);
  const entry = payload.labels[0];
  assert.equal(entry.n, 2);
  assert.equal(entry.graded, 0, 'a timed-out call yields no cross label');
  assert.equal(entry.unparsed, 2, 'a timed-out call is counted unparsed');
  assert.equal(entry.requests, 2);
  assert.equal(calls.length, 2, 'one hung call per item, never a re-ask');
  assert.ok(payload.spend_usd > 0, 'the timed-out call books its worst-case spend');
});

S.test('--request-timeout-ms must be a non-negative integer; --probe/--checkpoint are calibrate only', async () => {
  const fx = pstubComplete.calibrationFixture();
  const complete = pstubComplete.stubComplete({ relevance: () => 'relevant', need: () => 'yes' });
  const bad = await pstubComplete.runCalibration(
    ['--calibrate', '--labels', 'needed', '--sample-rate', '0.15', '--request-timeout-ms', '-1'],
    pstubComplete.calibDeps(fx, complete),
  );
  assert.equal(bad.code, 2);
  assert.match(bad.err, /request-timeout-ms/);
  assert.equal(complete.calls.length, 0);

  const dir = pstubComplete.tmpDir('scope');
  const probe = await pstubComplete.runMain(['--build', '--since', '2026-11-01T00:00:00Z', '--out', path.join(dir, 'eval', 'b'), '--probe'], { dataDir: dir });
  assert.equal(probe.code, 2);
  assert.match(probe.err, /--calibrate only/);
  const checkpoint = await pstubComplete.runMain(
    ['--build', '--since', '2026-11-01T00:00:00Z', '--out', path.join(dir, 'eval', 'b'), '--checkpoint', path.join(dir, 'c.jsonl')],
    { dataDir: dir },
  );
  assert.equal(checkpoint.code, 2);
});

S.test('withRequestTimeout resolves the sentinel on the deadline and passes a value through', async () => {
  // A deadline that fires first resolves the sentinel …
  const timedOut = await S.cli.withRequestTimeout(
    new Promise(() => {}), 1000, (cb) => { cb(); return 'timer'; }, () => {},
  );
  assert.equal(timedOut, S.cli.REQUEST_TIMEOUT);
  // … a value that settles first is passed through, and the timer is cleared.
  let cleared = false;
  const value = await S.cli.withRequestTimeout(
    Promise.resolve({ ok: true }), 1000, () => 'timer', () => { cleared = true; },
  );
  assert.deepEqual(value, { ok: true });
  assert.equal(cleared, true, 'the timer is cleared when the promise wins');
  // A non-positive deadline is the identity (no timer, no wrapper).
  const passthrough = await S.cli.withRequestTimeout(Promise.resolve('x'), 0, () => { throw new Error('no timer'); }, () => {});
  assert.equal(passthrough, 'x');
});

// ── The pinned cross run ──────────────────────────────

/** The synthetic `<provider>:<model>` pin these tests use; no real provider or model id. */


S.test('a bare --cross-model id is refused (exit 4) with the enabled registry ids and zero calls', async () => {
  const fx = pstubComplete.calibrationFixture();
  pstubComplete.registerModel(fx.db, 'prov-a', 'model-y');
  pstubComplete.registerModel(fx.db, 'prov-b', 'model-y');
  pstubComplete.registerModel(fx.db, 'prov-c', 'model-y', { modelEnabled: false }); // disabled row is listed, not offered
  const complete = pstubComplete.stubComplete({ relevance: () => 'relevant', need: () => 'no' });
  const { code, out, err: errOut } = await pstubComplete.runCalibration(
    ['--calibrate', '--labels', 'relevance_inject', '--sample-rate', '0.15', '--cross-model', 'model-y', '--json'],
    pstubComplete.calibDeps(fx, complete),
  );
  assert.equal(code, 4, errOut);
  const payload = JSON.parse(out);
  assert.equal(payload.error, 'cross_model_unpinned');
  assert.equal(payload.requests, 0);
  assert.deepEqual(payload.enabled_ids, ['prov-a:model-y', 'prov-b:model-y'], 'ids only, enabled only, sorted');
  assert.equal(complete.calls.length, 0, 'refused before any provider request');

  // A --dry-run still refuses a bare id, even though it skips the registry lookup.
  const dry = await pstubComplete.runCalibration(
    ['--calibrate', '--labels', 'relevance_inject', '--sample-rate', '0.15', '--cross-model', 'model-y', '--dry-run', '--json'],
    { brain: fx.brain, client: fx.client, ledgerRows: fx.ledgerRows, dataDir: fx.dir, now: S.CALIB_NOW },
  );
  assert.equal(dry.code, 4);
  assert.equal(JSON.parse(dry.out).error, 'cross_model_unpinned');
});

S.test('an unknown or provider-disabled compound --cross-model is refused (exit 4) with zero calls', async () => {
  const fx = pstubComplete.calibrationFixture();
  pstubComplete.registerModel(fx.db, 'prov-d', 'model-z', { providerEnabled: false }); // row exists, its provider is off
  const complete = pstubComplete.stubComplete({ relevance: () => 'relevant', need: () => 'no' });

  const unknown = await pstubComplete.runCalibration(
    ['--calibrate', '--labels', 'relevance_inject', '--sample-rate', '0.15', '--cross-model', 'prov-x:model-z', '--json'],
    pstubComplete.calibDeps(fx, complete),
  );
  assert.equal(unknown.code, 4);
  assert.equal(JSON.parse(unknown.out).error, 'cross_model_not_found');
  assert.equal(JSON.parse(unknown.out).requests, 0);

  const disabled = await pstubComplete.runCalibration(
    ['--calibrate', '--labels', 'relevance_inject', '--sample-rate', '0.15', '--cross-model', 'prov-d:model-z', '--json'],
    pstubComplete.calibDeps(fx, complete),
  );
  assert.equal(disabled.code, 4);
  assert.equal(JSON.parse(disabled.out).error, 'cross_model_not_found');
  assert.equal(complete.calls.length, 0, 'neither refusal made a provider request');
});

S.test('a pinned calibrate run goes through completeForRole and never the default client', async () => {
  const fx = pstubComplete.calibrationFixture();
  pstubComplete.registerModel(fx.db, 'pin-provider', 'pin-model');
  const modelRoles = require('../../../llm/model-roles');
  const clientMod = require('../../../llm/client');
  const outer = pstubComplete.stubComplete({ relevance: () => 'relevant', need: () => 'no' });
  const origRole = modelRoles.completeForRole;
  const origClient = clientMod.getDefaultClient;
  const roleCalls = [];
  let defaultClientCalls = 0;
  modelRoles.completeForRole = async (args) => { roleCalls.push(args); return outer(args); };
  clientMod.getDefaultClient = () => { defaultClientCalls += 1; throw new Error('calibrate must not reach the default client'); };
  let result;
  try {
    // No `deps.complete`: the run's OWN seam (`require('../llm/model-roles').completeForRole`) is exercised.
    result = await pstubComplete.runCalibration(
      ['--calibrate', '--labels', 'relevance_inject', '--sample-rate', '0.15', '--cross-model', PIN, '--json'],
      { brain: fx.brain, client: fx.client, ledgerRows: fx.ledgerRows, dataDir: fx.dir, now: S.CALIB_NOW },
    );
  } finally {
    modelRoles.completeForRole = origRole;
    clientMod.getDefaultClient = origClient;
  }
  assert.equal(result.code, 0, result.err);
  assert.equal(defaultClientCalls, 0, 'nothing in calibrate may call the default client');
  assert.ok(roleCalls.length > 0, 'the run routed through completeForRole');
  assert.ok(roleCalls.every((args) => args.model === PIN), 'the compound pin is the explicit model on every call');
});

S.test('a served-model mismatch exits 5, grades nothing for that item and writes no checkpoint line', async () => {
  const fx = pstubComplete.calibrationFixture();
  pstubComplete.registerModel(fx.db, 'pin-provider', 'pin-model');
  const file = path.join(fx.dir, 'mismatch.jsonl');
  // A response object naming a DIFFERENT provider/model than the pin.
  const complete = () => ({
    content: JSON.stringify({ needed: 'no', notes: [] }),
    model: 'other-model', providerId: 'other-provider', usage: { input: 5, output: 5 }, stopReason: 'end_turn',
  });
  const { code, out, err: errOut } = await pstubComplete.runCalibration(
    ['--calibrate', '--labels', 'relevance_inject', '--sample-rate', '0.15', '--cross-model', PIN, '--checkpoint', file, '--json'],
    pstubComplete.calibDeps(fx, complete),
  );
  assert.equal(code, 5, errOut);
  const payload = JSON.parse(out);
  assert.equal(payload.aborted, 'served_model_mismatch');
  assert.deepEqual(payload.served_model, { served_provider: 'other-provider', served_model: 'other-model', served_registry_id: null });
  assert.equal(payload.labels[0].graded, 0, 'the mismatched item is never graded');
  assert.equal(fs.existsSync(file), false, 'no checkpoint line is written for the aborted item');
});

S.test('--out writes the report JSON to a 0600 file; stdout keeps the human log lines', async () => {
  const fx = pstubComplete.calibrationFixture();
  pstubComplete.registerModel(fx.db, 'pin-provider', 'pin-model');
  const file = path.join(fx.dir, 'report.json');
  const complete = pstubComplete.stubComplete({ relevance: (card, id) => (id === 'calib-note-a' ? 'relevant' : 'irrelevant'), need: () => 'no' });
  const { code, out, err: errOut } = await pstubComplete.runCalibration(
    ['--calibrate', '--labels', 'relevance_inject', '--sample-rate', '0.15', '--cross-model', PIN, '--out', file],
    pstubComplete.calibDeps(fx, complete),
  );
  assert.equal(code, 0, errOut);
  // stdout stays the human report, so a log line can never corrupt the JSON file.
  assert.match(out, /^blind-check calibrate:/);
  const payload = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(payload.cross_model, PIN);
  assert.equal(payload.labels[0].label, 'relevance_inject');
  assert.equal(fs.statSync(file).mode & 0o777, 0o600, 'the report file is mode 0600');
});

S.test('an auth-classified throw aborts at once (exit 5) and the checkpoint keeps the earlier lines', async () => {
  const fx = pstubComplete.pricingFixture(Array.from({ length: 4 }, (_, index) => (
    { receipt_id: `rcpt-auth-${index}`, note_id: `auth-note-${index}`, relevance: 'relevant' }
  )));
  pstubComplete.registerModel(fx.db, 'pin-provider', 'pin-model');
  const file = path.join(fx.dir, 'auth.jsonl');
  const inner = pstubComplete.stubComplete({ relevance: () => 'relevant', need: () => 'no' });
  let calls = 0;
  const flaky = (args) => { calls += 1; if (calls === 3) throw pstubComplete.providerError(401, 'unauthorized'); return inner(args); };
  const { code, out, err: errOut } = await pstubComplete.runCalibration(
    ['--calibrate', '--labels', 'relevance_inject', '--sample-rate', '0.15', '--min-per-label', '4',
      '--cross-model', PIN, '--checkpoint', file, '--json'],
    pstubComplete.calibDeps(fx, flaky),
  );
  assert.equal(code, 5, errOut);
  const payload = JSON.parse(out);
  assert.equal(payload.aborted, 'cross_provider_fatal');
  assert.equal(payload.provider_error_class, 'auth_error');
  assert.equal(calls, 3, 'the fatal stop happens at the throwing call, never later');
  assert.equal(payload.labels[0].graded, 2, 'two items were graded before the fatal');
  assert.equal(pstubComplete.readJsonl(file).length, 3, 'a header plus the two finished items');
});

S.test('three consecutive transient failures abort with cross_provider_unstable', async () => {
  const fx = pstubComplete.pricingFixture(Array.from({ length: 4 }, (_, index) => (
    { receipt_id: `rcpt-t-${index}`, note_id: `t-note-${index}`, relevance: 'relevant' }
  )));
  pstubComplete.registerModel(fx.db, 'pin-provider', 'pin-model');
  const calls = [];
  const flaky = (args) => { calls.push(args); throw pstubComplete.providerError(503, 'service unavailable'); };
  const { code, out, err: errOut } = await pstubComplete.runCalibration(
    ['--calibrate', '--labels', 'relevance_inject', '--sample-rate', '0.15', '--min-per-label', '4', '--cross-model', PIN, '--json'],
    pstubComplete.calibDeps(fx, flaky),
  );
  assert.equal(code, 5, errOut);
  const payload = JSON.parse(out);
  assert.equal(payload.aborted, 'cross_provider_unstable');
  assert.equal(payload.provider_error_class, 'provider_unavailable');
  assert.equal(calls.length, 3, 'exactly three transient calls before the abort');
  assert.equal(payload.labels[0].graded, 0, 'no transient answer is ever graded');
});

S.test('a projected spend over the cap stops the run before the next call', async () => {
  const fx = pstubComplete.pricingFixture(Array.from({ length: 4 }, (_, index) => (
    { receipt_id: `rcpt-proj-${index}`, note_id: `proj-note-${index}`, relevance: 'relevant' }
  )));
  pstubComplete.registerModel(fx.db, 'pin-provider', 'pin-model');
  const complete = pstubComplete.stubCompleteWithUsage({ relevance: () => 'relevant', need: () => 'no' }, { input: 60000, output: 1000 });
  const { code, out, err: errOut } = await pstubComplete.runCalibration(
    ['--calibrate', '--labels', 'relevance_inject', '--sample-rate', '0.15', '--min-per-label', '4', '--cross-model', PIN,
      '--price-in-usd-per-mtok', '4', '--price-out-usd-per-mtok', '20', '--spend-cap-usd', '0.5', '--json'],
    pstubComplete.calibDeps(fx, complete),
  );
  assert.equal(code, 0, errOut);
  const payload = JSON.parse(out);
  assert.equal(payload.stopped_at_cap, true, 'the projection over the cap stops the run');
  assert.equal(payload.requests, 1, 'exactly one provider request was issued');
  assert.equal(payload.labels[0].graded, 1);
  assert.ok(payload.spend_usd > 0 && payload.spend_usd < 0.5, 'spend itself stays under the cap; only the projection crossed it');
  assert.equal(complete.calls.length, 1);
});