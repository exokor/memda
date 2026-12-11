'use strict';

// Moved verbatim from tests/session-activity-utils.test.js (file-size cap):
// the lib/session-cleanup service tests, including the kept-rows cases.
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

describe('session cleanup service (lib/session-cleanup)', () => {
  const { createSessionCleanup } = require('../lib/session-cleanup');

  const DAY = 24 * 60 * 60 * 1000;
  const NOW = 1800000000000;

  function session(id, overrides) {
    const extra = overrides || {};
    const { view, verdict, ...rest } = extra;
    const raw = {
      id,
      label: id,
      cwd: '/tmp/' + id,
      createdAt: NOW - 40 * DAY,
      lastMeaningfulActivityAt: NOW - 30 * DAY,
      ...rest,
    };
    return {
      ...raw,
      id,
      view: { liveStatus: 'idle', queueDepth: 0, ...(view || {}) },
      verdict: { status: 'idle', lastAgentOutputAt: NOW - 20 * DAY, ...(verdict || {}) },
    };
  }

  function recencySourceOf(candidate) {
    return candidate.recencySource === undefined ? candidate.source : candidate.recencySource;
  }

  function world(sessions, overrides) {
    const map = new Map(sessions.map((s) => [s.id, s]));
    const calls = [];
    // The third argument `createSessionCleanup` passes to closeSession — the sweep's own static
    // close source. Recorded by the default stub below so a test can assert the label it sends.
    const closeOpts = [];
    const viewCalls = [];
    const deps = {
      listSessions: () => [...map.values()],
      getSession: (id) => map.get(id),
      viewFor: (s, opts) => {
        viewCalls.push(opts);
        return { ...s.view };
      },
      verdictFor: (s) => s.verdict,
      closeSession: async (ws, { id }, opts) => {
        calls.push(id);
        closeOpts.push(opts);
        map.get(id)._closing = true;
      },
      now: () => NOW,
      recoveryAdmission: () => null,
      ...(overrides || {}),
    };
    return { map, calls, closeOpts, viewCalls, service: createSessionCleanup(deps) };
  }

  it('rejects an invalid query and treats a missing query as a no-op', async () => {
    const { service } = world([session('a'), session('b')]);

    for (const query of [42, null, [], {}, true]) {
      await assert.rejects(service.preview({ days: 14, query }), { status: 400, code: 'invalid_request' });
    }
    await assert.rejects(
      () => service.preview({ days: 14, query: 'x'.repeat(257) }),
      (err) => err.status === 400 && err.code === 'invalid_request',
    );

    const none = await service.preview({ days: 14 });
    const empty = await service.preview({ days: 14, query: '   ' });
    assert.equal((await service.preview({ query: 'x'.repeat(256) })).total, 0);

    assert.strictEqual(none.query, '');
    assert.strictEqual(empty.query, '');
    assert.strictEqual(none.total, 2);
    assert.strictEqual(empty.total, 2);
    assert.deepStrictEqual(
      empty.candidates.map((row) => row.id).sort(),
      none.candidates.map((row) => row.id).sort(),
    );
  });

  it('matches label, title, aiTitle, cwd, branch and id prefixes, and excludes non-matches', async () => {
    const uuid = 'aaaaaaaa-1111-4111-8111-111111111111';
    const agentUuid = 'cccccccc-3333-4333-8333-333333333333';
    const { service } = world([
      session('alpha-label'),
      session('by-title', { title: 'Nightly ALPHA deploy' }),
      session('by-ai', { aiTitle: 'alpha rollout notes' }),
      session('by-cwd', { cwd: '/srv/alpha-repo' }),
      session('by-branch', { branch: 'feat/alpha-v2' }),
      session(uuid, { title: 'quiet' }),
      session('by-agent', { agentSessionId: agentUuid, title: 'quiet' }),
      session('miss', { title: 'beta', cwd: '/tmp/miss' }),
    ]);

    const text = await service.preview({ days: 14, query: '  ALPHA  ' });
    assert.deepStrictEqual(
      text.candidates.map((row) => row.id).sort(),
      ['alpha-label', 'by-ai', 'by-branch', 'by-cwd', 'by-title'],
    );

    assert.equal(text.query, 'ALPHA');
    assert.deepEqual((await service.preview({ query: 'nightly   alpha' })).candidates.map(row => row.id), ['by-title']);
    const prefix = await service.preview({ days: 14, query: 'aaaaaaaa' });
    assert.deepStrictEqual(prefix.candidates.map((row) => row.id), [uuid]);

    const agentPrefix = await service.preview({ days: 14, query: 'cccccccc' });
    assert.deepStrictEqual(agentPrefix.candidates.map((row) => row.id), ['by-agent']);

    const punctuation = await service.preview({ days: 14, query: 'feat/alpha-v2' });
    assert.deepStrictEqual(punctuation.candidates.map((row) => row.id), ['by-branch']);
  });

  it('filters before the cap, so non-matches never consume the 200-row page', async () => {
    const sessions = [];
    for (let i = 0; i < 201; i += 1) sessions.push(session(`other-${i}`, { title: `beta ${i}`, createdAt: NOW - 60 * DAY, lastMeaningfulActivityAt: NOW - 50 * DAY, verdict: { lastAgentOutputAt: NOW - 40 * DAY } }));
    sessions.push(session('hit-1', { title: 'alpha one' }));
    sessions.push(session('hit-2', { aiTitle: 'alpha two' }));
    sessions.push(session('hit-3', { branch: 'alpha-three' }));

    const { service } = world(sessions);
    const res = await service.preview({ days: 14, query: 'alpha' });

    assert.strictEqual(res.total, 3);
    assert.strictEqual(res.truncated, false);
    assert.deepStrictEqual(res.candidates.map((row) => row.id).sort(), ['hit-1', 'hit-2', 'hit-3']);
  });

  it('caps matches at 200, presents only the page, and composes query with inactivity and pin protection', async () => {
    const day = 24 * 60 * 60 * 1000;

    const many = [];
    for (let i = 0; i < 250; i += 1) many.push(session(`hit-${i}`, { title: `alpha ${i}` }));
    const presented = [];
    const capped = world(many, {
      presentationFor: (sess) => {
        presented.push(sess.id);
        return { id: sess.id };
      },
    });

    const page = await capped.service.preview({ days: 14, query: 'alpha' });
    assert.strictEqual(page.total, 250);
    assert.strictEqual(page.truncated, true);
    assert.strictEqual(page.candidates.length, 200);
    assert.deepEqual(presented, page.candidates.map(row => row.id));

    const mixed = world([
      session('keep', { title: 'alpha keep' }),
      session('wrong-query', { title: 'beta' }),
      session('recent', {
        title: 'alpha recent',
        lastMeaningfulActivityAt: NOW - 2 * day,
        verdict: { lastAgentOutputAt: NOW - 2 * day },
      }),
      session('pinned', { title: 'alpha pinned', view: { pinned: true } }),
    ]);

    const res = await mixed.service.preview({ days: 14, query: 'alpha' });
    assert.deepStrictEqual(res.candidates.map((row) => row.id), ['keep']);
    assert.strictEqual(res.protectedCount, 1);
    assert.deepEqual((await mixed.service.preview({ mode: 'all', query: 'alpha' })).candidates.map(row => row.id), ['keep', 'recent']);
  });

  async function assertRejected(promise, expected) {
    let error = null;
    try {
      await promise;
    } catch (err) {
      error = err;
    }
    assert.ok(error, 'expected the service to reject the request');
    if (expected.status !== undefined) assert.equal(error.status, expected.status);
    if (expected.code !== undefined) assert.equal(error.code, expected.code);
    return error;
  }

  describe('preview', () => {
    it('defaults to 14 days and lists the oldest candidate first', async () => {
      const { service } = world([
        session('newer', { verdict: { status: 'idle', lastAgentOutputAt: NOW - 15 * DAY } }),
        session('oldest', { verdict: { status: 'idle', lastAgentOutputAt: NOW - 60 * DAY } }),
        session('middle', { verdict: { status: 'idle', lastAgentOutputAt: NOW - 30 * DAY } }),
      ]);
      const result = await service.preview({});
      assert.equal(result.days, 14);
      assert.deepEqual(result.candidates.map((c) => c.id), ['oldest', 'middle', 'newer']);
      assert.equal(result.total, 3);
      assert.equal(result.truncated, false);
    });

    it('reports the scope as this computer only', async () => {
      const { service } = world([session('a')]);
      const result = await service.preview({});
      assert.equal(result.scope, 'local');
    });

    it('returns id, label, cwd and atMs for each candidate', async () => {
      const { service } = world([session('a')]);
      const result = await service.preview({});
      assert.equal(result.candidates.length, 1);
      const [candidate] = result.candidates;
      assert.equal(candidate.id, 'a');
      assert.equal(candidate.label, 'a');
      assert.equal(candidate.cwd, '/tmp/a');
      assert.equal(candidate.atMs, NOW - 20 * DAY);
    });

    it('reads the lifecycle view with the injected clock', async () => {
      const { service, viewCalls } = world([session('a')]);
      await service.preview({});
      assert.ok(viewCalls.length > 0);
      assert.ok(viewCalls.every((opts) => opts && opts.now === NOW));
    });

    it('excludes a session whose recency is exactly the 14 day cutoff', async () => {
      const { service } = world([
        session('exactly', { verdict: { status: 'idle', lastAgentOutputAt: NOW - 14 * DAY } }),
      ]);
      const result = await service.preview({ days: 14 });
      assert.deepEqual(result.candidates, []);
    });

    it('includes a session one millisecond past the cutoff', async () => {
      const { service } = world([
        session('just-over', { verdict: { status: 'idle', lastAgentOutputAt: NOW - 14 * DAY - 1 } }),
      ]);
      const result = await service.preview({ days: 14 });
      assert.deepEqual(result.candidates.map((c) => c.id), ['just-over']);
    });

    it('prefers agent output over meaningful activity and creation', async () => {
      const { service } = world([
        session('a', {
          createdAt: NOW - 40 * DAY,
          lastMeaningfulActivityAt: NOW - 30 * DAY,
          verdict: { status: 'idle', lastAgentOutputAt: NOW - 20 * DAY },
        }),
      ]);
      const result = await service.preview({});
      assert.equal(result.candidates[0].atMs, NOW - 20 * DAY);
      assert.equal(recencySourceOf(result.candidates[0]), 'lastAgentOutputAt');
    });

    it('falls back to meaningful activity when agent output is missing', async () => {
      const { service } = world([
        session('a', {
          createdAt: NOW - 40 * DAY,
          lastMeaningfulActivityAt: NOW - 30 * DAY,
          verdict: { status: 'idle', lastAgentOutputAt: null },
        }),
      ]);
      const result = await service.preview({});
      assert.equal(result.candidates[0].atMs, NOW - 30 * DAY);
      assert.equal(recencySourceOf(result.candidates[0]), 'lastMeaningfulActivityAt');
    });

    it('falls back to creation and labels it', async () => {
      const { service } = world([
        session('a', {
          createdAt: NOW - 40 * DAY,
          lastMeaningfulActivityAt: null,
          verdict: { status: 'idle', lastAgentOutputAt: null },
        }),
      ]);
      const result = await service.preview({});
      assert.equal(result.candidates.length, 1);
      assert.equal(result.candidates[0].atMs, NOW - 40 * DAY);
      assert.equal(recencySourceOf(result.candidates[0]), 'createdAt');
    });

    it('protects a session with no usable recency', async () => {
      const { service } = world([
        session('unknown', {
          createdAt: 0,
          lastMeaningfulActivityAt: null,
          verdict: { status: 'idle', lastAgentOutputAt: null },
        }),
      ]);
      const result = await service.preview({});
      assert.deepEqual(result.candidates, []);
      assert.equal(result.protectedCount, 1);
    });

    it('protects a session whose recency is in the future', async () => {
      const { service } = world([
        session('future', {
          createdAt: null,
          lastMeaningfulActivityAt: null,
          verdict: { status: 'idle', lastAgentOutputAt: NOW + DAY },
        }),
      ]);
      const result = await service.preview({});
      assert.deepEqual(result.candidates, []);
      assert.equal(result.protectedCount, 1);
    });

    it('truncates above 200 candidates and reports the total', async () => {
      const sessions = [];
      for (let i = 0; i < 250; i += 1) {
        sessions.push(
          session('s-' + i, { verdict: { status: 'idle', lastAgentOutputAt: NOW - (20 + i) * DAY } }),
        );
      }
      const { service } = world(sessions);
      const result = await service.preview({});
      assert.equal(result.total, 250);
      assert.equal(result.truncated, true);
      assert.equal(result.candidates.length, 200);
      assert.equal(result.candidates[0].id, 's-249');
      assert.equal(result.candidates[199].id, 's-50');
    });
  });

  /* `kept` is the inventory the dialog needs to explain a search that
     matches nothing closable — every open session that is NOT a candidate, with the
     reason it was kept. It is deliberately never query-filtered. */
  describe('kept rows', () => {
    const shape = (row) => ({
      id: row.id, label: row.label, cwd: row.cwd, atMs: row.atMs, reason: row.reason, presentation: row.presentation,
    });

    it('lists every open non-candidate with its reason, newest first, and never lists an unusable id', async () => {
      const { service } = world([
        session('candidate', { verdict: { status: 'idle', lastAgentOutputAt: NOW - 40 * DAY } }),
        session('kept-recent', {
          lastMeaningfulActivityAt: NOW - 2 * DAY,
          verdict: { status: 'idle', lastAgentOutputAt: NOW - 2 * DAY },
        }),
        session('kept-pinned', { view: { pinned: true } }),
        session('kept-unreadable', {
          createdAt: null,
          lastMeaningfulActivityAt: null,
          verdict: { status: 'idle', lastAgentOutputAt: NOW + DAY },
        }),
        session('', {}),
      ]);

      const result = await service.preview({ days: 14 });

      assert.deepStrictEqual(result.candidates.map((row) => row.id), ['candidate']);
      assert.deepStrictEqual(result.kept.map((row) => [row.id, row.reason]), [
        ['kept-recent', 'recent'],
        ['kept-pinned', 'protected'],
        ['kept-unreadable', 'unreadable'],
      ]);
      assert.deepEqual(shape(result.kept[0]), {
        id: 'kept-recent',
        label: 'kept-recent',
        cwd: '/tmp/kept-recent',
        atMs: NOW - 2 * DAY,
        reason: 'recent',
        presentation: null,
      });
      assert.strictEqual(result.kept[1].atMs, null);
      assert.strictEqual(result.keptTruncated, false);
      /* A session with no usable id can never be searched for later: counted, not listed. */
      assert.strictEqual(result.protectedCount, 3);

      /* The server keeps the whole inventory; the query never narrows `kept`. */
      const searched = await service.preview({ days: 14, query: 'zzz-no-such-session' });
      assert.deepStrictEqual(searched.candidates, []);
      assert.deepStrictEqual(searched.kept.map((row) => row.id), result.kept.map((row) => row.id));
    });

    it('marks a session whose view or verdict cannot be computed as unreadable', async () => {
      const { service } = world([session('boom')], {
        viewFor: () => { throw new Error('bad lifecycle view'); },
      });
      const result = await service.preview({ days: 14 });
      assert.deepStrictEqual(result.candidates, []);
      assert.deepStrictEqual(result.kept.map((row) => [row.id, row.reason, row.atMs]), [['boom', 'unreadable', null]]);
      assert.strictEqual(result.protectedCount, 1);
    });

    it('caps kept rows at the same 200 newest-first page and reports keptTruncated', async () => {
      const sessions = [];
      for (let index = 0; index < 250; index += 1) {
        const at = NOW - (index + 1) * 60000;
        sessions.push(session('k' + String(index).padStart(3, '0'), {
          lastMeaningfulActivityAt: at,
          verdict: { status: 'idle', lastAgentOutputAt: at },
        }));
      }
      const { service } = world(sessions);
      const result = await service.preview({ days: 14 });
      assert.deepStrictEqual(result.candidates, []);
      assert.strictEqual(result.kept.length, 200);
      assert.strictEqual(result.keptTruncated, true);
      assert.strictEqual(result.kept[0].id, 'k000');
      assert.strictEqual(result.kept[199].id, 'k199');
      assert.strictEqual(result.protectedCount, 0);
    });

    it('presents kept rows through the same optional hook as candidates, and survives it throwing', async () => {
      const seen = [];
      const wired = world([
        session('candidate', {}),
        session('kept-now', { lastMeaningfulActivityAt: NOW - 1, verdict: { status: 'idle', lastAgentOutputAt: NOW - 1 } }),
        session('kept-recent', {
          lastMeaningfulActivityAt: NOW - 2 * DAY,
          verdict: { status: 'idle', lastAgentOutputAt: NOW - 2 * DAY },
        }),
      ], {
        presentationFor: (sess) => { seen.push(sess.id); return { agentType: 'codex', machine: { id: 'm1', name: 'Studio' } }; },
      });

      const result = await wired.service.preview({ days: 14 });
      assert.deepStrictEqual(result.kept.map((row) => row.id), ['kept-now', 'kept-recent']);
      assert.deepStrictEqual(result.kept.map((row) => row.presentation), [
        { agentType: 'codex', machine: { id: 'm1', name: 'Studio' } },
        { agentType: 'codex', machine: { id: 'm1', name: 'Studio' } },
      ]);
      assert.deepStrictEqual(seen.sort(), ['candidate', 'kept-now', 'kept-recent']);

      const broken = world([
        session('kept-only', {
          lastMeaningfulActivityAt: NOW - 2 * DAY,
          verdict: { status: 'idle', lastAgentOutputAt: NOW - 2 * DAY },
        }),
      ], { presentationFor: () => { throw new Error('metadata unreadable'); } });
      const failed = await broken.service.preview({ days: 14 });
      assert.strictEqual(failed.kept[0].reason, 'recent');
      assert.strictEqual(failed.kept[0].presentation, null);
    });
  });

  describe('All age filter', () => {
    const rejected = (fn) => Promise.resolve().then(fn);

    it('mode all includes every eligible age, echoes mode/days/cutoffAt and sorts lexical ties', async () => {
      const w = world([
        session('b-old', { verdict: { status: 'idle', lastAgentOutputAt: NOW - 900 * DAY } }),
        session('b-tie', { verdict: { status: 'idle', lastAgentOutputAt: NOW - 5 * DAY } }),
        session('d-tie', { verdict: { status: 'idle', lastAgentOutputAt: NOW - 5 * DAY } }),
        session('c-recent', { verdict: { status: 'idle', lastAgentOutputAt: NOW - 1 } }),
        session('z-now', { verdict: { status: 'idle', lastAgentOutputAt: NOW } })
      ]);

      const preview = await w.service.preview({ mode: 'all' });

      assert.strictEqual(preview.mode, 'all');
      assert.strictEqual(preview.days, null);
      assert.strictEqual(preview.cutoffAt, null);
      assert.deepStrictEqual(preview.candidates.map((candidate) => candidate.id), ['b-old', 'b-tie', 'd-tie', 'c-recent', 'z-now']);
      assert.ok(preview.candidates.every((candidate) => Number.isFinite(candidate.atMs) && candidate.atMs > 0 && candidate.atMs <= NOW));
      assert.strictEqual(preview.protectedCount, 0);
    });

    it('mode all caps the preview at 200 candidates, keeping the 200 oldest', async () => {
      const sessions = [];
      for (let index = 0; index < 201; index += 1) {
        sessions.push(session('s' + String(index).padStart(3, '0'), { verdict: { status: 'idle', lastAgentOutputAt: NOW - (index + 1) * DAY } }));
      }
      const w = world(sessions);

      const preview = await w.service.preview({ mode: 'all' });

      assert.strictEqual(preview.candidates.length, 200);
      assert.strictEqual(preview.truncated, preview.total > 200);
      assert.strictEqual(preview.candidates[0].id, 's200');
      assert.ok(!preview.candidates.some((candidate) => candidate.id === 's000'));
    });

    it('mode all rejects any own days property, including null and undefined', async () => {
      const w = world([session('s1')]);
      const selection = [{ id: 's1', atMs: NOW - 20 * DAY }];

      await assertRejected(rejected(() => w.service.preview({ mode: 'all', days: 7 })), { status: 400, code: 'invalid_request' });
      await assertRejected(rejected(() => w.service.preview({ mode: 'all', days: null })), { status: 400, code: 'invalid_request' });
      await assertRejected(rejected(() => w.service.preview({ mode: 'all', days: undefined })), { status: 400, code: 'invalid_request' });
      await assertRejected(rejected(() => w.service.close({ mode: 'all', days: 7, selections: selection })), { status: 400, code: 'invalid_request' });
      await assertRejected(rejected(() => w.service.close({ mode: 'all', days: undefined, selections: selection })), { status: 400, code: 'invalid_request' });

      assert.deepStrictEqual(w.calls, []);
    });

    it('unknown and null modes are rejected on both endpoints before anything closes', async () => {
      const w = world([session('s1')]);
      const selection = [{ id: 's1', atMs: NOW - 20 * DAY }];

      await assertRejected(rejected(() => w.service.preview({ mode: null })), { status: 400, code: 'invalid_request' });
      await assertRejected(rejected(() => w.service.preview({ mode: 'everything' })), { status: 400, code: 'invalid_request' });
      await assertRejected(rejected(() => w.service.close({ mode: null, days: 14, selections: selection })), { status: 400, code: 'invalid_request' });
      await assertRejected(rejected(() => w.service.close({ mode: 'everything', days: 14, selections: selection })), { status: 400, code: 'invalid_request' });

      assert.deepStrictEqual(w.calls, []);
    });

    it('numeric mode keeps the 14 day preview default and still requires days on close', async () => {
      const w = world([session('s-old')]);

      const preview = await w.service.preview({});
      assert.strictEqual(preview.mode, 'inactive');
      assert.strictEqual(preview.days, 14);
      assert.strictEqual(preview.cutoffAt, NOW - 14 * DAY);

      await assertRejected(rejected(() => w.service.close({ selections: [{ id: 's-old', atMs: NOW - 20 * DAY }] })), { status: 400, code: 'invalid_request' });

      const result = await w.service.close({ days: 14, selections: [{ id: 's-old', atMs: NOW - 20 * DAY }] });
      assert.strictEqual(result.mode, 'inactive');
      assert.strictEqual(result.days, 14);
      assert.deepStrictEqual(result.closed, ['s-old']);
      assert.deepStrictEqual(result.skipped, []);
      assert.deepStrictEqual(result.failed, []);
      assert.deepStrictEqual(w.calls, ['s-old']);
    });

    it('mode all still protects pinned, running and approval-waiting sessions', async () => {
      const w = world([
        session('p-pinned', { view: { pinned: true } }),
        session('r-running', { view: { liveStatus: 'running' } }),
        session('a-approval', { view: { hasPendingApproval: true } }),
        session('n-normal')
      ]);

      const preview = await w.service.preview({ mode: 'all' });

      assert.deepStrictEqual(preview.candidates.map((candidate) => candidate.id), ['n-normal']);
      assert.strictEqual(preview.protectedCount, 3);
    });

    it('mode all close closes only exact-atMs eligible rows and skips protected or moved rows', async () => {
      const w = world([
        session('n-normal'),
        session('n-moved', { verdict: { status: 'idle', lastAgentOutputAt: NOW - 30 * DAY } }),
        session('p-pinned', { view: { pinned: true } })
      ]);

      const result = await w.service.close({
        mode: 'all',
        selections: [
          { id: 'n-normal', atMs: NOW - 20 * DAY },
          { id: 'n-moved', atMs: NOW - 20 * DAY },
          { id: 'p-pinned', atMs: NOW - 20 * DAY }
        ]
      });

      assert.strictEqual(result.mode, 'all');
      assert.strictEqual(result.days, null);
      assert.deepStrictEqual(result.closed, ['n-normal']);
      assert.strictEqual(result.skipped.length, 2);
      assert.ok(result.skipped.some(row => row.id === 'n-moved'));
      assert.ok(result.skipped.some(row => row.id === 'p-pinned'));
      assert.strictEqual(result.failed.length, 0);
      assert.deepStrictEqual(w.calls, ['n-normal']);
    });

    it('numeric mode skips the exact cutoff row and closes only strictly older rows', async () => {
      const w = world([
        session('n-exact', { verdict: { status: 'idle', lastAgentOutputAt: NOW - 14 * DAY } }),
        session('n-old', { verdict: { status: 'idle', lastAgentOutputAt: NOW - 14 * DAY - 1 } })
      ]);

      const result = await w.service.close({
        days: 14,
        selections: [
          { id: 'n-exact', atMs: NOW - 14 * DAY },
          { id: 'n-old', atMs: NOW - 14 * DAY - 1 }
        ]
      });

      assert.deepStrictEqual(result.closed, ['n-old']);
      assert.deepStrictEqual(result.skipped, [{ id: 'n-exact', reason: 'stale' }]);
      assert.deepStrictEqual(w.calls, ['n-old']);
    });

    it('mode all protects sessions whose recency is future or unknown', async () => {
      const w = world([
        session('f-future', {
          createdAt: NOW + DAY,
          lastMeaningfulActivityAt: NOW + DAY,
          verdict: { status: 'idle', lastAgentOutputAt: NOW + DAY }
        }),
        session('u-unknown', {
          createdAt: 0,
          lastMeaningfulActivityAt: 0,
          verdict: { status: 'idle', lastAgentOutputAt: 0 }
        }),
        session('n-ok')
      ]);

      const preview = await w.service.preview({ mode: 'all' });

      assert.deepStrictEqual(preview.candidates.map((candidate) => candidate.id), ['n-ok']);
      assert.strictEqual(preview.protectedCount, 2);
    });

    it('mode all returns exactly 200 eligible rows without truncation', async () => {
      const sessions = [];
      for (let index = 0; index < 200; index += 1) {
        sessions.push(session('t' + String(index).padStart(3, '0'), { verdict: { status: 'idle', lastAgentOutputAt: NOW - (index + 1) * DAY } }));
      }
      const w = world(sessions);

      const preview = await w.service.preview({ mode: 'all' });

      assert.strictEqual(preview.candidates.length, 200);
      assert.strictEqual(preview.truncated, preview.total > 200);
      assert.strictEqual(preview.protectedCount, 0);
      assert.strictEqual(preview.candidates[0].id, 't199');
      assert.ok(preview.candidates.some((candidate) => candidate.id === 't000'));
    });

    it('mode all tie-breaks equal recency by lexical id regardless of input order', async () => {
      const tie = { verdict: { status: 'idle', lastAgentOutputAt: NOW - 3 * DAY } };
      const forward = world([session('a-tie', tie), session('c-tie', tie), session('b-tie', tie)]);
      const reversed = world([session('b-tie', tie), session('c-tie', tie), session('a-tie', tie)]);

      const forwardIds = (await forward.service.preview({ mode: 'all' })).candidates.map((candidate) => candidate.id);
      const reversedIds = (await reversed.service.preview({ mode: 'all' })).candidates.map((candidate) => candidate.id);

      assert.deepStrictEqual(forwardIds, ['a-tie', 'b-tie', 'c-tie']);
      assert.deepStrictEqual(reversedIds, ['a-tie', 'b-tie', 'c-tie']);
    });

    it('mode all closes sessions whose recency is exactly now or one ms recent', async () => {
      const w = world([
        session('n-now', { verdict: { status: 'idle', lastAgentOutputAt: NOW } }),
        session('n-recent', { verdict: { status: 'idle', lastAgentOutputAt: NOW - 1 } })
      ]);

      const result = await w.service.close({
        mode: 'all',
        selections: [
          { id: 'n-now', atMs: NOW },
          { id: 'n-recent', atMs: NOW - 1 }
        ]
      });

      assert.strictEqual(result.closed.length, 2);
      assert.ok(result.closed.includes('n-now'));
      assert.ok(result.closed.includes('n-recent'));
      assert.deepStrictEqual(result.skipped, []);
      assert.strictEqual(w.calls.length, 2);
    });

    it('mode all close skips rows that became busy or moved atMs after a valid preview', async () => {
      const live = session('n-live');
      const busy = session('n-busy');
      const w = world([live, busy]);

      const preview = await w.service.preview({ mode: 'all' });
      const staleAt = preview.candidates.find((candidate) => candidate.id === 'n-live').atMs;
      assert.strictEqual(preview.candidates.length, 2);

      busy.view.pinned = true;
      live.verdict.lastAgentOutputAt = NOW - 1;

      const stale = await w.service.close({
        mode: 'all',
        selections: [
          { id: 'n-live', atMs: staleAt },
          { id: 'n-busy', atMs: staleAt }
        ]
      });
      assert.deepStrictEqual(stale.closed, []);
      assert.strictEqual(stale.skipped.length, 2);
      assert.deepStrictEqual(w.calls, []);

      const fresh = await w.service.close({ mode: 'all', selections: [{ id: 'n-live', atMs: NOW - 1 }] });
      assert.deepStrictEqual(fresh.closed, ['n-live']);
      assert.deepStrictEqual(w.calls, ['n-live']);
    });

  });

  describe('session cleanup presentation', () => {
    const { createCleanupPresentation } = require('../lib/session-cleanup-presentation');
    const { projectSessionWorkspaceTracking } = require('../lib/session-workspace-projection');
    const { present } = require('../public/js/session-workspace-tracking');

    const TRACKING = {
      sessionEpoch: 1,
      selectionVersion: 1,
      selection: { workspaceKey: 'key', workspaceIncarnation: 'v2:11:22', path: '/tmp/example', phase: 'observed' },
    };
    const GIT = {
      workspaceKey: 'key',
      workspaceIncarnation: 'v2:11:22',
      state: 'known',
      freshness: 'fresh',
      checkout: { kind: 'branch', branch: 'feature/example', ref: 'refs/heads/feature/example' },
      tracked: { state: 'known', dirtyPaths: 3 },
      integration: { state: 'known', baseRef: 'main', patchUniqueCommits: 2, rawAhead: 4, mergeEffect: 'changes' },
      untracked: { state: 'not-requested' },
      collectedAt: '2026-11-06T12:00:00Z',
    };
    const OWNER = { id: 'machine-1', name: 'hub' };
    const normalizeAgentType = (value) => (value === 'claude' || value === 'codex' ? value : null);
    const detectAgentType = (cmd) => (/(^|\s)codex(\s|$)/.test(cmd) ? 'codex' : null);

    function runtimeFor({ tracking = TRACKING, git = GIT, throwOn = null } = {}) {
      const calls = [];
      const read = (name, value) => () => {
        calls.push(name);
        if (throwOn === name) throw new Error(`${name} failed`);
        return value;
      };
      return { calls, snapshot: read('snapshot', tracking), gitSnapshot: read('gitSnapshot', git), landingView: read('landingView', null) };
    }

    function worldWith(sessions, overrides = {}) {
      const runtime = overrides.workspaceRuntime || runtimeFor();
      const ownerCalls = [];
      const presentationFor = overrides.presentationFor === undefined
        ? createCleanupPresentation({
          workspaceRuntime: runtime,
          projectTracking: projectSessionWorkspaceTracking,
          presentTracking: present,
          normalizeAgentType,
          detectAgentType,
          getOwnerMachine: () => { ownerCalls.push(1); return overrides.owner || OWNER; },
        })
        : overrides.presentationFor;
      return { ...world(sessions, { presentationFor }), runtime, ownerCalls };
    }

    const preview = (w) => w.service.preview({ mode: 'all' });

    it('presents a fresh known workspace through the canonical projector and presenter', async () => {
      const w = worldWith([session('a', { agentType: 'codex', cwd: '/tmp/example' })]);
      const [row] = (await preview(w)).candidates;
      assert.equal(row.presentation.agentType, 'codex');
      assert.deepEqual(row.presentation.machine, OWNER);
      assert.equal(row.presentation.workspace.state, 'known');
      assert.equal(row.presentation.workspace.freshness, 'fresh');
      assert.equal(row.presentation.workspace.matching, true);
      assert.equal(row.presentation.workspace.trackedDirtyPaths, 3);
      assert.equal(row.presentation.workspace.branch.ref, 'feature/example');
      assert.equal(row.presentation.workspace.comparison.kind, 'patches');
      assert.equal(row.presentation.workspace.comparison.count, 2);
      assert.equal(row.presentation.workspace.comparison.baseRef, 'main');
      assert.equal(row.presentation.workspace.collectedAt, '2026-11-06T12:00:00Z');
      assert.deepEqual(w.runtime.calls, ['snapshot', 'gitSnapshot', 'landingView']);
      assert.deepEqual(Object.keys(row.presentation), ['agentType', 'machine', 'workspace']);
      assert.deepEqual(Object.keys(row.presentation.workspace), [
        'state', 'freshness', 'matching', 'branch', 'trackedDirtyPaths', 'comparison', 'collectedAt', 'untrackedState',
      ]);
      const json = JSON.stringify(row.presentation);
      assert.ok(!json.includes('sessionEpoch'));
      assert.ok(!json.includes('/tmp/example'));
    });

    it('reads the owner machine on every call, so a rename is never memoized', async () => {
      const w = worldWith([session('a'), session('b')]);
      await preview(w);
      assert.equal(w.ownerCalls.length, 2);
      const owner = { ...OWNER };
      const renamed = worldWith([session('c', { machineId: 'foreign' })], { owner });
      await preview(renamed);
      owner.name = 'Renamed box';
      assert.deepEqual((await preview(renamed)).candidates[0].presentation.machine, owner);
    });

    it('resolves memda, provider, detected and unknown agent types', async () => {
      const w = worldWith([
        session('a', { type: 'memda' }),
        session('b', { agentType: 'codex' }),
        session('c', { _providerId: 'claude' }),
        session('d', { cmd: 'codex exec --json' }),
        session('e', { type: 'shell' }),
      ]);
      const byId = new Map((await preview(w)).candidates.map((row) => [row.id, row.presentation.agentType]));
      assert.equal(byId.get('a'), 'memda');
      assert.equal(byId.get('b'), 'codex');
      assert.equal(byId.get('c'), 'claude');
      assert.equal(byId.get('d'), 'codex');
      assert.equal(byId.get('e'), 'unknown');
    });

    it('isolates a cold or failing runtime to an unavailable workspace, keeping identity', async () => {
      const cold = worldWith([session('a', { agentType: 'codex' })], { workspaceRuntime: runtimeFor({ tracking: null }) });
      const coldRow = (await preview(cold)).candidates[0];
      assert.equal(coldRow.presentation.agentType, 'codex');
      assert.deepEqual(coldRow.presentation.machine, OWNER);
      assert.equal(coldRow.presentation.workspace.state, 'unavailable');
      assert.equal(coldRow.presentation.workspace.comparison.kind, 'unavailable');
      assert.equal(coldRow.presentation.workspace.comparison.label, 'Git status unavailable');
      assert.equal(coldRow.presentation.workspace.trackedDirtyPaths, null);
      assert.equal(coldRow.presentation.workspace.collectedAt, null);
      assert.equal(coldRow.presentation.workspace.untrackedState, 'unknown');
      const failed = worldWith([session('b', { agentType: 'codex' })], { workspaceRuntime: runtimeFor({ throwOn: 'gitSnapshot' }) });
      const failedRow = (await preview(failed)).candidates[0];
      assert.equal(failedRow.presentation.agentType, 'codex');
      assert.equal(failedRow.presentation.workspace.state, 'unavailable');
      assert.equal(failedRow.presentation.workspace.branch.ref, '');
    });

    it('keeps canonical unknown comparisons and never turns a missing count into zero', async () => {
      const zero = worldWith([session('zero')], { workspaceRuntime: runtimeFor({ git: { ...GIT, tracked: { state: 'known', dirtyPaths: 0 }, integration: { state: 'known', baseRef: 'main', patchUniqueCommits: 0, rawAhead: 0, mergeEffect: 'unchanged' } } }) });
      assert.equal((await preview(zero)).candidates[0].presentation.workspace.trackedDirtyPaths, 0);
      assert.equal((await preview(zero)).candidates[0].presentation.workspace.comparison.kind, 'none');
      const stale = worldWith([session('a')], { workspaceRuntime: runtimeFor({ git: { ...GIT, freshness: 'stale' } }) });
      const staleWorkspace = (await preview(stale)).candidates[0].presentation.workspace;
      assert.equal(staleWorkspace.comparison.kind, 'unknown');
      assert.equal('count' in staleWorkspace.comparison, false);
      assert.equal('baseRef' in staleWorkspace.comparison, false);
      const refused = worldWith([session('b')], { workspaceRuntime: runtimeFor({ git: { ...GIT, errorCode: 'WORKSPACE_IDENTITY_CHANGED' } }) });
      const refusedWorkspace = (await preview(refused)).candidates[0].presentation.workspace;
      assert.equal('count' in refusedWorkspace.comparison, false);
      const unknownTracked = worldWith([session('c')], { workspaceRuntime: runtimeFor({ git: { ...GIT, tracked: { state: 'unknown' } } }) });
      const unknownWorkspace = (await preview(unknownTracked)).candidates[0].presentation.workspace;
      assert.equal(unknownWorkspace.trackedDirtyPaths, null);
      assert.equal(unknownWorkspace.comparison.kind, 'patches');
      assert.equal(unknownWorkspace.comparison.count, 2);
    });

    it('bounds the callback to the returned page, keeps duplicate cwd rows and never calls back on close', async () => {
      const sessions = [];
      for (let index = 0; index < 1000; index += 1) sessions.push(session(`s${index}`, { cwd: '/tmp/dup' }));
      const seen = [];
      const w = world(sessions, { presentationFor: (target) => { seen.push(target.id); return null; } });
      const result = await w.service.preview({ mode: 'all' });
      assert.equal(result.candidates.length, 200);
      assert.equal(seen.length, 200);
      assert.ok(result.candidates.every((row) => row.cwd === '/tmp/dup'));
      assert.ok(result.candidates.every((row) => row.presentation === null));
      await w.service.close({ mode: 'all', selections: result.candidates.map((row) => ({ id: row.id, atMs: row.atMs })) });
      assert.equal(seen.length, 200);
    });

    it('keeps the candidate and nulls the presentation when the callback throws', async () => {
      const w = world([session('a')], { presentationFor: () => { throw new Error('boom'); } });
      const [row] = (await w.service.preview({ mode: 'all' })).candidates;
      assert.equal(row.id, 'a');
      assert.equal(row.presentation, null);
    });

    it('reports a null presentation when no callback is configured', async () => {
      const [row] = (await world([session('a')]).service.preview({ mode: 'all' })).candidates;
      assert.equal(row.presentation, null);
    });
  });

  describe('days validation', () => {
    for (const value of [0, -1, 1.5, 'bad', NaN, 3651]) {
      it('rejects days=' + String(value), async () => {
        const { service } = world([session('a')]);
        await assertRejected(service.preview({ days: value }), { status: 400 });
      });
    }

    it('accepts the boundary values 1 and 3650', async () => {
      const { service } = world([session('a')]);
      const low = await service.preview({ days: 1 });
      assert.equal(low.days, 1);
      const high = await service.preview({ days: 3650 });
      assert.equal(high.days, 3650);
    });

    it('rejects a numeric string because the body is JSON', async () => {
      const { service } = world([session('a')]);
      await assertRejected(service.preview({ days: '14' }), { status: 400 });
    });
  });

  describe('protection rules', () => {
    const cases = [
      ['view.pinned', { view: { pinned: true } }],
      ['view.isActiveTab', { view: { isActiveTab: true } }],
      ['view.hasPendingApproval', { view: { hasPendingApproval: true } }],
      ['view.hasPendingInput', { view: { hasPendingInput: true } }],
      ['view.hasBackgroundShell', { view: { hasBackgroundShell: true } }],
      ['view.providerTurnOpen', { view: { providerTurnOpen: true } }],
      ['view.isRestoring', { view: { isRestoring: true } }],
      ['view.queueDepth -1', { view: { queueDepth: -1 } }],
      ['view.queueDepth 1', { view: { queueDepth: 1 } }],
      ['view.composerDraft text', { view: { composerDraft: 'text' } }],
      ['raw.agentRole worker', { agentRole: 'worker' }],
      ['raw._closing', { _closing: true }],
      ['raw._resumeLoading', { _resumeLoading: true }],
      ['verdict.status running', { verdict: { status: 'running' } }],
      ['verdict.status stalled', { verdict: { status: 'stalled' } }],
      ['verdict.status needs_you', { verdict: { status: 'needs_you' } }],
      ['verdict.status unknown', { verdict: { status: 'unknown' } }],
      ['verdict.turn.open', { verdict: { turn: { open: true } } }],
    ];

    for (const [name, overrides] of cases) {
      it('protects a session with ' + name, async () => {
        const { service } = world([session('busy', overrides)]);
        const result = await service.preview({});
        assert.deepEqual(result.candidates, []);
        assert.equal(result.protectedCount, 1);
      });
    }

    it('previews a stale idle session that carries no protection flag', async () => {
      const { service } = world([session('idle')]);
      const result = await service.preview({});
      assert.equal(result.candidates.length, 1);
      assert.equal(result.candidates[0].id, 'idle');
      assert.equal(result.protectedCount, 0);
    });
  });

  describe('close', () => {
    const stale = NOW - 20 * DAY;
    const older = NOW - 25 * DAY;

    it('closes the selected stale sessions in the submitted order', async () => {
      const { service, calls } = world([
        session('a', { verdict: { status: 'idle', lastAgentOutputAt: stale } }),
        session('b', { verdict: { status: 'idle', lastAgentOutputAt: older } }),
      ]);
      const result = await service.close({
        days: 14,
        selections: [
          { id: 'a', atMs: stale },
          { id: 'b', atMs: older },
        ],
      });
      assert.deepEqual(result.closed, ['a', 'b']);
      assert.deepEqual(result.skipped, []);
      assert.deepEqual(result.failed, []);
      assert.deepEqual(calls, ['a', 'b']);
    });

    it('reports the resolved days on the close result', async () => {
      const { service } = world([session('a', { verdict: { status: 'idle', lastAgentOutputAt: stale } })]);
      const result = await service.close({ days: 30, selections: [{ id: 'a', atMs: stale }] });
      assert.equal(result.days, 30);
    });

    it('skips a selection whose session disappeared after the preview', async () => {
      const { service, calls } = world([session('a')]);
      const result = await service.close({ days: 14, selections: [{ id: 'ghost', atMs: stale }] });
      assert.deepEqual(result.closed, []);
      assert.equal(result.skipped.length, 1);
      assert.equal(result.skipped[0].id, 'ghost');
      assert.equal(calls.length, 0);
    });

    it('skips a selection when the submitted atMs no longer matches', async () => {
      const { service, calls } = world([session('a', { verdict: { status: 'idle', lastAgentOutputAt: stale } })]);
      const result = await service.close({ days: 14, selections: [{ id: 'a', atMs: stale - 1 }] });
      assert.deepEqual(result.closed, []);
      assert.equal(result.skipped.length, 1);
      assert.equal(result.skipped[0].id, 'a');
      assert.equal(calls.length, 0);
    });

    it('re-runs the protection rules at close time', async () => {
      const { service, calls } = world([
        session('busy', { view: { pinned: true }, verdict: { status: 'idle', lastAgentOutputAt: stale } }),
      ]);
      const result = await service.close({ days: 14, selections: [{ id: 'busy', atMs: stale }] });
      assert.deepEqual(result.closed, []);
      assert.equal(result.skipped.length, 1);
      assert.equal(result.skipped[0].id, 'busy');
      assert.equal(calls.length, 0);
    });

    it('skips the next row when an earlier close resumed its work', async () => {
      const first = session('first', { verdict: { status: 'idle', lastAgentOutputAt: stale } });
      const second = session('second', { verdict: { status: 'idle', lastAgentOutputAt: older } });
      const calls = [];
      const { service, map } = world([first, second], {
        closeSession: async (ws, { id }) => {
          calls.push(id);
          map.get(id)._closing = true;
          second.verdict.lastAgentOutputAt = NOW;
        },
      });
      const result = await service.close({
        days: 14,
        selections: [
          { id: 'first', atMs: stale },
          { id: 'second', atMs: older },
        ],
      });
      assert.deepEqual(result.closed, ['first']);
      assert.equal(result.skipped.length, 1);
      assert.equal(result.skipped[0].id, 'second');
      assert.deepEqual(calls, ['first']);
    });

    it('records a per-row failure and keeps going', async () => {
      const bad = session('bad', { verdict: { status: 'idle', lastAgentOutputAt: stale } });
      const good = session('good', { verdict: { status: 'idle', lastAgentOutputAt: older } });
      const calls = [];
      const { service, map } = world([bad, good], {
        closeSession: async (ws, { id }) => {
          calls.push(id);
          if (id === 'bad') throw new Error('close failed');
          map.get(id)._closing = true;
        },
      });
      const result = await service.close({
        days: 14,
        selections: [
          { id: 'bad', atMs: stale },
          { id: 'good', atMs: older },
        ],
      });
      assert.deepEqual(result.closed, ['good']);
      assert.equal(result.failed.length, 1);
      assert.equal(result.failed[0].id, 'bad');
      assert.equal(typeof result.failed[0].reason, 'string');
      assert.ok(result.failed[0].reason.length > 0);
      assert.deepEqual(calls, ['bad', 'good']);
    });

    it('does not report a row as closed when the close marked nothing', async () => {
      const calls = [];
      const { service } = world([session('a', { verdict: { status: 'idle', lastAgentOutputAt: stale } })], {
        closeSession: async (ws, { id }) => {
          calls.push(id);
        },
      });
      const result = await service.close({ days: 14, selections: [{ id: 'a', atMs: stale }] });
      assert.deepEqual(result.closed, []);
      assert.equal(result.failed.length, 1);
      assert.equal(result.failed[0].id, 'a');
      assert.deepEqual(calls, ['a']);
    });

    it('accepts _userCloseAccepted as the runtime close marker', async () => {
      const { service, map } = world([session('a', { verdict: { status: 'idle', lastAgentOutputAt: stale } })], {
        closeSession: async (ws, { id }) => {
          map.get(id)._userCloseAccepted = true;
        },
      });
      const result = await service.close({ days: 14, selections: [{ id: 'a', atMs: stale }] });
      assert.deepEqual(result.closed, ['a']);
      assert.deepEqual(result.failed, []);
    });

    it('keeps the session in the local map', async () => {
      const { service, map } = world([session('a', { verdict: { status: 'idle', lastAgentOutputAt: stale } })]);
      const result = await service.close({ days: 14, selections: [{ id: 'a', atMs: stale }] });
      assert.deepEqual(result.closed, ['a']);
      assert.equal(map.has('a'), true);
    });

    it('names this sweep as the accepted-close source', async () => {
      const { service, calls, closeOpts } = world([session('a', { verdict: { status: 'idle', lastAgentOutputAt: stale } })]);
      const result = await service.close({ days: 14, selections: [{ id: 'a', atMs: stale }] });
      assert.deepEqual(result.closed, ['a']);
      assert.deepEqual(calls, ['a'], 'the close frame still carries only the session id');
      assert.deepEqual(closeOpts, [{ source: 'session-cleanup' }],
        'the sweep names itself in the third argument, so the journal says which pass closed the session');
    });
  });

  describe('close body validation', () => {
    const valid = { id: 'a', atMs: NOW - 20 * DAY };

    async function rejectsWholeBody(body) {
      const { service, calls, map } = world([
        session('a', { verdict: { status: 'idle', lastAgentOutputAt: NOW - 20 * DAY } }),
      ]);
      await assertRejected(service.close(body), { status: 400 });
      assert.equal(calls.length, 0, 'a rejected body must not close anything');
      assert.notEqual(map.get('a')._closing, true);
    }

    it('requires an explicit days value', async () => {
      await rejectsWholeBody({ selections: [valid] });
    });

    it('rejects an empty selections array', async () => {
      await rejectsWholeBody({ days: 14, selections: [] });
    });

    it('rejects selections that is not an array', async () => {
      await rejectsWholeBody({ days: 14, selections: 'a' });
    });

    it('rejects duplicate ids as a whole-body error', async () => {
      await rejectsWholeBody({ days: 14, selections: [valid, { ...valid }] });
    });

    it('rejects an invalid last selection before closing the first', async () => {
      await rejectsWholeBody({ days: 14, selections: [valid, { id: 'b', atMs: 0 }] });
    });

    it('rejects more than 200 selections', async () => {
      const selections = [];
      for (let i = 0; i < 201; i += 1) selections.push({ id: 's-' + i, atMs: NOW - 20 * DAY });
      await rejectsWholeBody({ days: 14, selections });
    });

    it('accepts exactly 200 selections', async () => {
      const sessions = [];
      const selections = [];
      for (let i = 0; i < 200; i += 1) {
        const id = 's-' + i;
        sessions.push(session(id, { verdict: { status: 'idle', lastAgentOutputAt: NOW - 20 * DAY } }));
        selections.push({ id, atMs: NOW - 20 * DAY });
      }
      const { service, calls } = world(sessions);
      const result = await service.close({ days: 14, selections });
      assert.equal(result.closed.length, 200);
      assert.equal(calls.length, 200);
    });

    it('rejects a non-string id', async () => {
      await rejectsWholeBody({ days: 14, selections: [{ id: 7, atMs: NOW - 20 * DAY }] });
    });

    it('rejects an id longer than 256 characters', async () => {
      await rejectsWholeBody({ days: 14, selections: [{ id: 'x'.repeat(257), atMs: NOW - 20 * DAY }] });
    });

    it('accepts an id of exactly 256 characters', async () => {
      const id = 'y'.repeat(256);
      const { service } = world([session(id, { verdict: { status: 'idle', lastAgentOutputAt: NOW - 20 * DAY } })]);
      const result = await service.close({ days: 14, selections: [{ id, atMs: NOW - 20 * DAY }] });
      assert.deepEqual(result.closed, [id]);
    });

    it('rejects a non-positive or non-finite atMs', async () => {
      for (const atMs of [0, -1, Infinity, NaN, '123']) {
        await rejectsWholeBody({ days: 14, selections: [{ id: 'a', atMs }] });
      }
    });
  });

  describe('owner recovery admission', () => {
    it('refuses to close while owner recovery is pending', async () => {
      const { service, calls, map } = world(
        [session('a', { verdict: { status: 'idle', lastAgentOutputAt: NOW - 20 * DAY } })],
        { recoveryAdmission: () => ({ code: 'owner_recovery_pending' }) },
      );
      await assertRejected(
        service.close({ days: 14, selections: [{ id: 'a', atMs: NOW - 20 * DAY }] }),
        { status: 503, code: 'owner_recovery_pending' },
      );
      assert.equal(calls.length, 0);
      assert.notEqual(map.get('a')._closing, true);
    });
  });
});
