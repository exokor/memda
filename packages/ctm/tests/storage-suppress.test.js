'use strict';

const test = require('node:test');
const assert = require('node:assert');

const {
  DirectShadowTap,
  ShadowBackend,
  setShadowSuppressed,
  isShadowSuppressed,
} = require('@memda/shared/storage');

// Reusable fakes (mirror storage-direct-shadow.test.js style).
class FakePg {
  constructor() { this.calls = []; }
  async run(ctx, ...args) { this.calls.push({ op: ctx.name, args }); return undefined; }
}
class FakeParity {
  constructor() { this.records = []; this.metrics = []; this.logs = []; }
  async record(ctx, field, count = 1) { this.records.push({ op: ctx.name, field, count }); }
  async recordMetric() {}
  async recordCoverage() {}
  async log() {}
  async enqueueOutbox() { return null; }
  async markOutbox() {}
}
function env(overrides = {}) {
  return {
    CTM_DB_BACKEND: 'shadow-pg',
    CTM_DB_SHADOW_SAMPLE: '1',
    CTM_DB_SHADOW_OPS: '*',
    CTM_DB_SHADOW_ALLOW_WILDCARD: '1',
    ...overrides,
  };
}

// Always leave the global flag off — it is process-wide shared state.
test.afterEach(() => setShadowSuppressed(false, 'test-cleanup'));

test('setShadowSuppressed toggles the global flag and reports changes', () => {
  assert.strictEqual(isShadowSuppressed(), false);
  const r1 = setShadowSuppressed(true, 'boot');
  assert.deepStrictEqual({ changed: r1.changed, suppressed: r1.suppressed }, { changed: true, suppressed: true });
  assert.strictEqual(isShadowSuppressed(), true);
  const r2 = setShadowSuppressed(true, 'boot-again'); // no-op
  assert.strictEqual(r2.changed, false);
  const r3 = setShadowSuppressed(false, 'resume');
  assert.deepStrictEqual({ changed: r3.changed, suppressed: r3.suppressed }, { changed: true, suppressed: false });
});

test('global suppression stops DirectShadowTap secondary writes (primary caller unaffected)', async () => {
  const pg = new FakePg();
  const parity = new FakeParity();
  const tap = new DirectShadowTap({ prefix: 'CTM', ops: ['setSetting'], env: env(), pg, parity });

  // Baseline: mirrors when not suppressed.
  tap.recordWrite('setSetting', ['theme', 'dark']);
  await tap.drain({ timeoutMs: 0 });
  assert.strictEqual(pg.calls.length, 1, 'mirrors when unsuppressed');

  // Suppressed: no secondary work scheduled at all.
  setShadowSuppressed(true, 'boot');
  tap.recordWrite('setSetting', ['theme', 'light']);
  tap.recordRead('setSetting', ['theme'], 'light');
  await tap.drain({ timeoutMs: 0 });
  assert.strictEqual(pg.calls.length, 1, 'no secondary work while suppressed');
  assert.strictEqual(tap.stats.writes, 1, 'suppressed write not counted');

  // Resumed: mirroring returns.
  setShadowSuppressed(false, 'resume');
  tap.recordWrite('setSetting', ['theme', 'system']);
  await tap.drain({ timeoutMs: 0 });
  assert.strictEqual(pg.calls.length, 2, 'mirrors again after resume');
});

test('global suppression stops ShadowBackend secondary run/transaction but primary still commits', async () => {
  const calls = { primary: 0, secondary: 0 };
  const mk = (tag) => ({
    run: async () => { calls[tag] += 1; return { ok: tag }; },
    transaction: async () => { calls[tag] += 1; return { ok: tag }; },
  });
  const be = new ShadowBackend({ primary: mk('primary'), secondary: mk('secondary'), sampleRate: 1, awaitCompare: true });
  const wctx = { name: 'setSetting', kind: 'write', equality: 'exact' };

  await be.run(wctx, 'k', 'v');
  await be.transaction([wctx]);
  assert.deepStrictEqual(calls, { primary: 2, secondary: 2 }, 'both mirror when unsuppressed');

  setShadowSuppressed(true, 'teardown');
  const w = await be.run(wctx, 'k', 'v');
  const t = await be.transaction([wctx]);
  assert.deepStrictEqual(w, { ok: 'primary' }, 'run returns the primary result while suppressed');
  assert.deepStrictEqual(t, { ok: 'primary' }, 'transaction returns the primary result while suppressed');
  assert.strictEqual(calls.primary, 4, 'primary still commits while suppressed');
  assert.strictEqual(calls.secondary, 2, 'secondary skipped while suppressed');
});
