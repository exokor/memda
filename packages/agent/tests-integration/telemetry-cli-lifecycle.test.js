'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

test('drainCliLifecycleEvents forwards installer lifecycle markers', async () => {
  const oldDataDir = process.env.MEMDA_DATA_DIR;
  const oldTelemetry = process.env.MEMDA_TELEMETRY;
  const oldTelemetryUrl = process.env.MEMDA_TELEMETRY_URL;
  const oldFetch = global.fetch;
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-cli-life-'));
  const lifecyclePath = path.join(tempDir, '.cli-lifecycle.jsonl');

  try {
    process.env.MEMDA_DATA_DIR = tempDir;
    process.env.MEMDA_TELEMETRY = '1'; // telemetry is opt-in
    process.env.MEMDA_TELEMETRY_URL = 'http://127.0.0.1/telemetry-test';
    fs.writeFileSync(lifecyclePath, JSON.stringify({
      event: 'cli_update_completed',
      meta: { command: 'update', package_version: '9.9.9-test', elapsed_ms: 42 },
      t: Date.now(),
    }) + '\n', 'utf8');

    delete require.cache[require.resolve('../telemetry')];
    const telemetry = require('../telemetry');
    let payload = null;
    global.fetch = async (_url, opts) => {
      payload = JSON.parse(opts.body);
      return { ok: true };
    };

    telemetry.drainCliLifecycleEvents();
    await telemetry.flush();

    assert.equal(fs.existsSync(lifecyclePath), false);
    assert.ok(payload, 'expected telemetry payload');
    assert.equal(payload.events.length, 2);
    assert.equal(payload.events[0].e, 'cli_update_completed');
    assert.equal(payload.events[0].m.command, 'update');
    assert.equal(payload.events[0].m.package_version, '9.9.9-test');
    assert.equal(payload.events[0].m.elapsed_ms, 42);
    assert.equal(payload.events[1].e, 'funnel');
    assert.equal(payload.events[1].m.step, 'upgrade_completed');
  } finally {
    global.fetch = oldFetch;
    if (oldDataDir === undefined) delete process.env.MEMDA_DATA_DIR;
    else process.env.MEMDA_DATA_DIR = oldDataDir;
    if (oldTelemetry === undefined) delete process.env.MEMDA_TELEMETRY;
    else process.env.MEMDA_TELEMETRY = oldTelemetry;
    if (oldTelemetryUrl === undefined) delete process.env.MEMDA_TELEMETRY_URL;
    else process.env.MEMDA_TELEMETRY_URL = oldTelemetryUrl;
    delete require.cache[require.resolve('../telemetry')];
    try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch {}
  }
});

// Client half:
// an upgrade_* funnel step is keyed by the version it offers, so the NEXT upgrade counts again; other
// steps stay once per lifetime; every payload names its profile (owner|core). The installer's own
// lifecycle markers carry the installed version as the upgrade's `latest`.
test('upgrade funnel steps count once per offered version; payloads carry profile', async () => {
  const oldDataDir = process.env.MEMDA_DATA_DIR;
  const oldTelemetry = process.env.MEMDA_TELEMETRY;
  const oldTelemetryUrl = process.env.MEMDA_TELEMETRY_URL;
  const oldFetch = global.fetch;
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-funnel-version-'));
  try {
    process.env.MEMDA_DATA_DIR = tempDir;
    process.env.MEMDA_TELEMETRY = '1';
    process.env.MEMDA_TELEMETRY_URL = 'http://127.0.0.1/telemetry-test';
    delete require.cache[require.resolve('../telemetry')];
    const telemetry = require('../telemetry');
    const payloads = [];
    global.fetch = async (_url, opts) => { payloads.push(JSON.parse(opts.body)); return { ok: true }; };

    telemetry.trackFunnelStep('upgrade_prompt_shown', { latest: '0.10.8' });
    telemetry.trackFunnelStep('upgrade_prompt_shown', { latest: '0.10.8' });
    telemetry.trackFunnelStep('upgrade_prompt_shown', { latest: 'v0.10.9' });
    telemetry.trackFunnelStep('first_chat', { latest: '9.9.9' });
    telemetry.trackFunnelStep('first_chat', { latest: '9.9.10' });
    telemetry.trackFunnelStep('upgrade_prompt_dismissed', { latest: 'unknown' });
    telemetry.trackFunnelStep('upgrade_prompt_dismissed');
    fs.writeFileSync(path.join(tempDir, '.cli-lifecycle.jsonl'), JSON.stringify({
      event: 'cli_update_completed', meta: { command: 'update', package_version: '0.10.9' }, t: Date.now(),
    }) + '\n', 'utf8');
    telemetry.drainCliLifecycleEvents();
    await telemetry.flush();

    assert.equal(payloads.length, 1);
    assert.match(payloads[0].profile, /^(owner|core)$/, 'the payload names its profile');
    const funnel = payloads[0].events.filter((e) => e.e === 'funnel').map((e) => [e.m.step, e.m.latest || null]);
    assert.deepEqual(funnel, [
      ['upgrade_prompt_shown', '0.10.8'],
      ['upgrade_prompt_shown', '0.10.9'],
      ['first_chat', null],
      ['upgrade_prompt_dismissed', null],
      ['upgrade_completed', '0.10.9'],
    ]);
    const shown = payloads[0].events.filter((e) => e.e === 'funnel' && e.m.step === 'upgrade_prompt_shown');
    assert.equal(shown[1].m.steps_completed, shown[0].m.steps_completed, 'a versioned repeat is not a new step');
    const file = JSON.parse(fs.readFileSync(path.join(tempDir, '.telemetry-funnel.json'), 'utf8'));
    assert.ok(file['upgrade_prompt_shown@0.10.8'] && file['upgrade_prompt_shown@0.10.9'] && file.first_chat);
  } finally {
    global.fetch = oldFetch;
    if (oldDataDir === undefined) delete process.env.MEMDA_DATA_DIR;
    else process.env.MEMDA_DATA_DIR = oldDataDir;
    if (oldTelemetry === undefined) delete process.env.MEMDA_TELEMETRY;
    else process.env.MEMDA_TELEMETRY = oldTelemetry;
    if (oldTelemetryUrl === undefined) delete process.env.MEMDA_TELEMETRY_URL;
    else process.env.MEMDA_TELEMETRY_URL = oldTelemetryUrl;
    delete require.cache[require.resolve('../telemetry')];
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});
