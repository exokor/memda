'use strict';

// The
// delegate resolver's DECISION RECORD -- every ok result names champion/override and carries
// `route_decision`; the precedence truth table (36 rows) pins the champion per rung.
// Split out of tests/worker-delegate-args.test.js (file-size freeze); the fixtures are shared via
// tests/helpers/delegate-decision.js.

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const { Readable } = require('node:stream');
const Database = require('better-sqlite3');

const { resolveDelegateArgs } = require('../llm/worker-delegate-args');
const { foldDelegateLadder } = require('../llm/delegate-vendor-default');
const { withDecision, tableListing, SESSION_PICKS, DEFAULT_PICKS, VENDOR_MODEL } = require('./helpers/delegate-decision');
// The `GET /api/models/delegate-prefs` measured-rung block moved here from
// tests/delegate-prefs-measured-rung.test.js (test-file-count ceiling).
const store = require('../brain/delegate-model-prefs-store');
const { handleDelegatePrefAdminRoute, ROUTE_LISTING_TIMEOUT_MS } = require('../http/model-delegate-pref-admin');

// Model-picker:
// the one precedence -- a phrase in the call > the lead's session pick > the default for its agent >
// the vendor default -- applied by resolveDelegateArgs, with every success naming its rung and lane.
function expectedFor(phrase, sessionKind, defaultKind, agent) {
  // The champion is the FOLDED LADDER pair -- the same fold the resolver runs,
  // read here from the same production function, so an explicit route/model still records what the
  // stored pick was.
  const { effective } = foldDelegateLadder(
    { session: SESSION_PICKS[sessionKind], default: DEFAULT_PICKS[defaultKind] }, agent,
  );
  const champion = { route: effective.route_id || null, model: effective.model || null };
  if (phrase) return withDecision({ ok: true, lane: 'routed', route: 'zai-default', model: 'glm-5.3', source: 'explicit' }, { champion });
  if (sessionKind !== 'none') {
    return withDecision(SESSION_PICKS[sessionKind].lane === 'routed'
      ? { ok: true, lane: 'routed', route: 'zai-default', model: 'glm-5.2', source: 'session' }
      : { ok: true, lane: 'native', model: 'session-native-model', source: 'session' }, { champion });
  }
  if (defaultKind !== 'none') {
    return withDecision(DEFAULT_PICKS[defaultKind].lane === 'routed'
      ? { ok: true, lane: 'routed', route: 'zai-default', model: 'glm-5.1', source: 'default' }
      : { ok: true, lane: 'native', model: 'default-native-model', source: 'default' }, { champion });
  }
  return withDecision({ ok: true, lane: 'native', model: VENDOR_MODEL[agent], source: 'vendor' }, { champion });
}

test('truth table: phrase x session pref x default pref x agent -- 36 rows, each success names its lane and rung', () => {
  let rows = 0;
  for (const phrase of [null, 'glm 5.3']) {
    for (const sessionKind of Object.keys(SESSION_PICKS)) {
      for (const defaultKind of Object.keys(DEFAULT_PICKS)) {
        for (const agent of ['claude', 'codex']) {
          const label = `phrase=${phrase} session=${sessionKind} default=${defaultKind} agent=${agent}`;
          const args = { agent, ...(phrase ? { model: phrase } : {}) };
          const prefs = { session: SESSION_PICKS[sessionKind], default: DEFAULT_PICKS[defaultKind] };
          const result = resolveDelegateArgs(args, tableListing, undefined, undefined, prefs);
          assert.deepEqual(result, expectedFor(phrase, sessionKind, defaultKind, agent), label);
          assert.ok(['explicit', 'session', 'default', 'vendor'].includes(result.source), `${label}: source`);
          assert.ok(['routed', 'native'].includes(result.lane), `${label}: lane`);
          rows += 1;
        }
      }
    }
  }
  assert.equal(rows, 36);
});

test('inherit lane: claude answers native model "inherit"; codex answers native with no model; the rung is still named', () => {
  const inherit = { lane: 'inherit', model: '' };
  assert.deepEqual(resolveDelegateArgs({ agent: 'claude' }, tableListing, undefined, undefined, { session: inherit, default: DEFAULT_PICKS.routed }),
    withDecision({ ok: true, lane: 'native', model: 'inherit', source: 'session' }, { champion: { route: '', model: '' } }));
  assert.deepEqual(resolveDelegateArgs({ agent: 'codex' }, tableListing, undefined, undefined, { default: inherit }),
    withDecision({ ok: true, lane: 'native', model: null, source: 'default' }, { champion: { route: '', model: '' } }));
});

// The decision record with LITERAL expectations
// on both paths -- the champion is the folded ladder pair even when the lead overrode it, and
// `chosen.reason` always starts with its source.
//
// The rule for the reasons that already existed on the resolver output: `chosen.reason` from the
// identity tier ('pinned', 'pinned:model', 'auto-failover-from:x', …) is never dropped -- it moves
// into the parenthetical of the sentence, so the string still STARTS with champion/override. The
// prefix rule is therefore `<source>: <route>:<model>` when no reason existed, and
// `<source> (<existing reason>): <route>:<model>` when one did.
test('route_decision names champion/override on both paths and chosen.reason starts with it', () => {
  const routedDefault = { default: { lane: 'routed', model: 'glm-5.2', route_id: 'zai-default' } };

  const champion = resolveDelegateArgs({ agent: 'claude' }, tableListing, undefined, undefined, routedDefault);
  assert.deepEqual(champion.route_decision, {
    source: 'champion',
    reason: '',
    chosen_reason: 'champion: zai-default:glm-5.2',
    champion: { route: 'zai-default', model: 'glm-5.2' },
    chosen: { route: 'zai-default', model: 'glm-5.2' },
  });
  assert.equal(champion.chosen.reason, champion.route_decision.chosen_reason);

  const override = resolveDelegateArgs(
    { agent: 'claude', route: 'zai-default', model: 'glm-5.3', route_reason: 'champion is throttled' },
    tableListing, undefined, undefined, routedDefault,
  );
  assert.deepEqual(override.route_decision, {
    source: 'override',
    reason: 'champion is throttled',
    chosen_reason: 'override: zai-default:glm-5.3',
    champion: { route: 'zai-default', model: 'glm-5.2' },
    chosen: { route: 'zai-default', model: 'glm-5.3' },
  });
  assert.match(override.chosen.reason, /^override: /);
  // An override without a reason is still honoured and still logged as 'override'.
  assert.equal(
    resolveDelegateArgs({ agent: 'claude', model: 'glm-5.3' }, tableListing, undefined, undefined, routedDefault).route_decision.reason,
    'override',
  );
  // A refusal is not a decision: nothing to record, no chosen to qualify.
  const refused = resolveDelegateArgs({ model: 'no-such-model' }, tableListing);
  assert.equal(refused.ok, false);
  assert.equal('route_decision' in refused, false);
  assert.equal('chosen' in refused, false);
});

// ---------------------------------------------------------------------------------------------
// The two Memda-side helpers the delegate POST path borrows for an override that DIFFERS from the
// stored pick (the champion). `championServable` answers "may the champion serve right now?" -- the
// one basis a lead cannot author -- and `overrideUnbasedError` renders CTM's 409 as a typed tool
// error (code + message + champion), mirroring briefRefusalError.
{
  const { describe, test } = require('node:test');
  const assert = require('node:assert/strict');

  const { championServable, overrideUnbasedError } = require('../llm/worker-delegate-args');

  // identityCtx in the shape the resolver's own health gate reads (worker-delegate-args.js's
  // routeHealthRefusal): an optional circuitFor(route, model) and admissionFor(route).
  const openCircuit = { circuitFor: (route) => (route === 'sick-route' ? { open: true, probe_due: false, retry_after_ms: 60000 } : null) };
  const throttled = { admissionFor: (route) => (route === 'busy-route' ? { throttled: true, retry_after_ms: 30000 } : null) };

  describe('championServable', () => {
    test('a routed champion on a clean route (or with no ctx at all) is servable', () => {
      assert.equal(championServable({ champion: { route: 'zai-default', model: 'glm-5.2' }, identityCtx: openCircuit }), true);
      assert.equal(championServable({ champion: { route: 'zai-default', model: 'glm-5.2' }, identityCtx: null }), true);
      assert.equal(championServable({ champion: { route: 'zai-default', model: 'glm-5.2' } }), true);
    });
    test('a routed champion behind an open circuit or a throttle is NOT servable', () => {
      assert.equal(championServable({ champion: { route: 'sick-route', model: 'x' }, identityCtx: openCircuit }), false);
      assert.equal(championServable({ champion: { route: 'busy-route', model: 'x' }, identityCtx: throttled }), false);
    });
    test('a native champion (no route) is servable unless the lead\'s own pin refuses it', () => {
      for (const champion of [{ route: '', model: 'sonnet' }, { route: null, model: null }, { model: 'sonnet' }, null, undefined, {}]) {
        assert.equal(championServable({ champion, identityCtx: openCircuit, nativeRefused: false }), true, JSON.stringify(champion));
        assert.equal(championServable({ champion, identityCtx: openCircuit, nativeRefused: true }), false, JSON.stringify(champion));
      }
    });
  });

  describe('overrideUnbasedError', () => {
    test('relays CTM\'s code, message and champion in a parseable tool error', () => {
      const err = overrideUnbasedError({
        code: 'override_unbased', status: 409, detail: 'ignored',
        body: { error: 'override_unbased', message: 'needs the owner\'s words (portkey-int-example-modal:deepseek-v4-pro).', champion: { route: 'portkey-int-example-modal', model: 'deepseek-v4-pro' } },
      });
      assert.ok(err instanceof Error);
      assert.equal(err.code, 'override_unbased');
      assert.deepEqual(err.champion, { route: 'portkey-int-example-modal', model: 'deepseek-v4-pro' });
      assert.deepEqual(JSON.parse(err.message), {
        error: 'override_unbased',
        message: 'needs the owner\'s words (portkey-int-example-modal:deepseek-v4-pro).',
        champion: { route: 'portkey-int-example-modal', model: 'deepseek-v4-pro' },
      });
    });
    test('falls back to err.detail for the message, and omits a missing or malformed champion', () => {
      const noBody = overrideUnbasedError({ code: 'override_unbased', detail: 'refused' });
      assert.deepEqual(JSON.parse(noBody.message), { error: 'override_unbased', message: 'refused' });
      assert.equal(noBody.champion, null);
      for (const body of [null, {}, 'nope', 12, { message: 'why', champion: 'nope' }, { champion: null }]) {
        const parsed = JSON.parse(overrideUnbasedError({ code: 'override_unbased', detail: 'd', body }).message);
        assert.equal(parsed.error, 'override_unbased');
        assert.equal('champion' in parsed, false, JSON.stringify(body));
      }
    });
  });
}

// ---------------------------------------------------------------------------------------------
// Proxy hold. Kept in
// this file, in its own block scope, because the memda unit tier is at its test-file-count ceiling
// (lint/test-file-count-baseline.json) and tests/worker-delegate-args.test.js is size-frozen.
{
  // Three layers:
  //   1. PROXY_HOLD_ERROR_SCHEMA is the declared contract (llm/worker-delegate-error-schemas.js).
  //   2. worker-delegate-args.js's proxyHoldError(code, body) renders a text body that PARSES and
  //      VALIDATES against that schema, with every invalid field rendered as null (never dropped).
  //   3. mcp-server.js's catch is pinned by source: the guard fires only when `err.body.hold` is
  //      present, so a hold-less proxy_unready / route_registry_unavailable still renders exactly
  //      as today (`throw err`, message `code: detail`). The end-to-end HTTP path is covered by
  //      tests-integration/mcp-server.test.js (the route_throttled precedent lives there).

  const { test, describe } = require('node:test');
  const assert = require('node:assert/strict');
  const fs = require('node:fs');
  const path = require('node:path');

  const { PROXY_HOLD_ERROR_SCHEMA } = require('../llm/worker-delegate-error-schemas');
  const { proxyHoldError } = require('../llm/worker-delegate-args');

  // A tiny schema walker -- draft-07 subset: type (string or array of strings), enum, properties,
  // required, additionalProperties. Enough to validate the rendered body against the declared
  // contract without pulling a validator dependency into the unit tier.
  function validate(schema, value, at = '$') {
    const errors = [];
    const types = Array.isArray(schema.type) ? schema.type : schema.type ? [schema.type] : null;
    if (types) {
      const ok = types.some((t) => (
        t === 'null' ? value === null
          : t === 'string' ? typeof value === 'string'
            : t === 'number' ? typeof value === 'number'
              : t === 'integer' ? Number.isInteger(value)
                : t === 'boolean' ? typeof value === 'boolean'
                  : t === 'array' ? Array.isArray(value)
                    : t === 'object' ? (value !== null && typeof value === 'object' && !Array.isArray(value))
                      : false
      ));
      if (!ok) errors.push(`${at}: expected ${types.join('|')}, got ${JSON.stringify(value)}`);
    }
    if (schema.enum && !schema.enum.some((candidate) => candidate === value)) {
      errors.push(`${at}: ${JSON.stringify(value)} is not in enum ${JSON.stringify(schema.enum)}`);
    }
    if (value !== null && typeof value === 'object' && !Array.isArray(value) && schema.properties) {
      for (const key of schema.required || []) {
        if (!(key in value)) errors.push(`${at}.${key}: required`);
      }
      for (const [key, sub] of Object.entries(schema.properties)) {
        if (key in value) errors.push(...validate(sub, value[key], `${at}.${key}`));
      }
      if (schema.additionalProperties === false) {
        for (const key of Object.keys(value)) {
          if (!(key in schema.properties)) errors.push(`${at}.${key}: additional property`);
        }
      }
    }
    return errors;
  }

  const VALID_BODY = {
    detail: 'oauth-proxy is not healthy',
    hold: {
      route: 'ctm-proxy',
      reason: 'proxy_unready',
      since: '2026-11-08T05:08:00.000Z',
      held_ms: 12_000,
      fallback_after_ms: 60_000,
      fallback_at: '2026-11-08T05:09:00.000Z',
      fallback_now: false,
      detail: 'oauth-proxy is not healthy',
    },
  };

  describe('PROXY_HOLD_ERROR_SCHEMA', () => {
    test('declares error/detail/hold, and hold declares the eight episode fields', () => {
      assert.equal(PROXY_HOLD_ERROR_SCHEMA.type, 'object');
      assert.deepEqual(Object.keys(PROXY_HOLD_ERROR_SCHEMA.properties).sort(), ['detail', 'error', 'hold']);
      assert.deepEqual(PROXY_HOLD_ERROR_SCHEMA.required.slice().sort(), ['detail', 'error', 'hold']);
      assert.deepEqual(PROXY_HOLD_ERROR_SCHEMA.properties.error.enum.slice().sort(), ['proxy_unready', 'route_registry_unavailable']);
      assert.deepEqual(
        Object.keys(PROXY_HOLD_ERROR_SCHEMA.properties.hold.properties).sort(),
        ['detail', 'fallback_after_ms', 'fallback_at', 'fallback_now', 'held_ms', 'reason', 'route', 'since'],
      );
      assert.deepEqual(
        PROXY_HOLD_ERROR_SCHEMA.properties.hold.required.slice().sort(),
        ['detail', 'fallback_after_ms', 'fallback_at', 'fallback_now', 'held_ms', 'reason', 'route', 'since'],
      );
      // The reason enum also admits null: proxyHoldError() renders null for a reason it cannot map,
      // so the contract names the four real reasons plus the null case.
      assert.deepEqual(
        PROXY_HOLD_ERROR_SCHEMA.properties.hold.properties.reason.enum.filter((v) => v !== null).sort(),
        ['port_held', 'proxy_down', 'proxy_unready', 'registry_unavailable'],
      );
      assert.ok(PROXY_HOLD_ERROR_SCHEMA.properties.hold.properties.reason.enum.includes(null));
    });
  });

  describe('proxyHoldError(code, body)', () => {
    test('renders text whose JSON.parse validates against PROXY_HOLD_ERROR_SCHEMA', () => {
      const err = proxyHoldError('proxy_unready', VALID_BODY);
      assert.ok(err instanceof Error);
      const parsed = JSON.parse(err.message);
      assert.deepEqual(validate(PROXY_HOLD_ERROR_SCHEMA, parsed), []);
      assert.equal(parsed.error, 'proxy_unready');
      assert.equal(parsed.detail, 'oauth-proxy is not healthy');
      assert.equal(parsed.hold.route, 'ctm-proxy');
      assert.equal(parsed.hold.reason, 'proxy_unready');
      assert.equal(parsed.hold.fallback_after_ms, 60000);
      assert.equal(parsed.hold.fallback_now, false);
      assert.equal(parsed.hold.held_ms, 12000);
    });

    test('the route_registry_unavailable code and the other reasons validate too', () => {
      for (const reason of ['port_held', 'proxy_down', 'registry_unavailable', 'proxy_unready']) {
        const err = proxyHoldError('route_registry_unavailable', {
          detail: 'route registry unavailable',
          hold: { ...VALID_BODY.hold, reason },
        });
        const parsed = JSON.parse(err.message);
        assert.equal(parsed.error, 'route_registry_unavailable');
        assert.equal(parsed.hold.reason, reason);
        assert.deepEqual(validate(PROXY_HOLD_ERROR_SCHEMA, parsed), [], reason);
      }
    });

    test('an invalid field becomes null (the shape is fixed, nothing is dropped)', () => {
      const err = proxyHoldError('proxy_unready', {
        detail: 42,
        hold: {
          route: 7,
          reason: 'not_a_reason',
          since: null,
          held_ms: '12000',
          fallback_after_ms: '60000',
          fallback_at: {},
          fallback_now: 'yes',
          detail: undefined,
        },
      });
      const parsed = JSON.parse(err.message);
      assert.equal(parsed.detail, '', 'a non-string detail renders as an empty string');
      assert.deepEqual(parsed.hold, {
        route: null, reason: null, since: null, held_ms: null,
        fallback_after_ms: null, fallback_at: null, fallback_now: null, detail: null,
      });
      assert.deepEqual(validate(PROXY_HOLD_ERROR_SCHEMA, parsed), []);
    });

    test('a missing/empty/malformed body still renders a valid, fully-shaped hold', () => {
      for (const body of [undefined, null, {}, 'nope', 12, { hold: 'nope' }, { hold: null }]) {
        const parsed = JSON.parse(proxyHoldError('proxy_unready', body).message);
        assert.ok(parsed.hold && typeof parsed.hold === 'object', JSON.stringify(body));
        assert.deepEqual(validate(PROXY_HOLD_ERROR_SCHEMA, parsed), [], JSON.stringify(body));
        assert.equal(Object.keys(parsed.hold).length, 8, 'the hold shape is fixed even when CTM sent nothing');
      }
    });

    test('the code travels verbatim and a numeric 0 held_ms is preserved (not defaulted)', () => {
      const parsed = JSON.parse(proxyHoldError('route_registry_unavailable', { ...VALID_BODY, hold: { ...VALID_BODY.hold, held_ms: 0, fallback_now: true } }).message);
      assert.equal(parsed.error, 'route_registry_unavailable');
      assert.equal(parsed.hold.held_ms, 0);
      assert.equal(parsed.hold.fallback_now, true);
    });
  });

  describe('mcp-server.js wiring (source pin)', () => {
    const source = require('./helpers/source-slice').readLogicalSource(require('node:path').resolve(path.join(__dirname, '..', 'mcp-server.js')));

    test('imports proxyHoldError the way routeThrottledError is imported', () => {
      assert.match(source, /const \{[^}]*\bproxyHoldError\b[^}]*\} = require\('\.\/llm\/worker-delegate-args'\);/);
    });

    test('the delegate catch rethrows through proxyHoldError ONLY when a hold is present', () => {
      assert.ok(
        source.includes("if (err && (err.code === 'proxy_unready' || err.code === 'route_registry_unavailable') && err.body && err.body.hold) throw proxyHoldError(err.code, err.body);"),
        'the one-line hold guard must be present verbatim',
      );
      // The guard is strictly narrower than "these two codes": a hold-less refusal falls through to
      // the bare `throw err` below it, i.e. today's `code: detail` message, unchanged.
      const guard = (err) => !!(err && (err.code === 'proxy_unready' || err.code === 'route_registry_unavailable') && err.body && err.body.hold);
      assert.equal(guard({ code: 'proxy_unready' }), false, 'no body -> unchanged path');
      assert.equal(guard({ code: 'proxy_unready', body: { detail: 'x' } }), false, 'body without a hold -> unchanged path');
      assert.equal(guard({ code: 'route_registry_unavailable', body: { hold: null } }), false, 'a null hold is not a hold');
      assert.equal(guard({ code: 'other_code', body: { hold: VALID_BODY.hold } }), false, 'other codes are untouched');
      assert.equal(guard({ code: 'proxy_unready', body: { hold: VALID_BODY.hold } }), true);
    });
  });
}

// ---------------------------------------------------------------------------------------------
// Per-task-class delegate default:
// The fold's OWN contract for the two class-scoped rungs:
//   session:<id>:<class> > default:<agent>:<class> > session:<id> > default:<agent> > vendor
// `source` keeps the pinned session|default|vendor value set (the resolution below reads
// `source === 'default'`, the picker filters `rung === 'session'`), and a class-scoped winner names
// its class in `task_class`. With no class row the fold -- ladder array included -- is the pre-class-rung
// one, which is the regression proof this test asks for.
test('the class rungs sit above the stored ones and exist only when written', () => {
  const session = { lane: 'native', model: 'session-bare' };
  const agentDefault = { lane: 'routed', model: 'glm-5.2', route_id: 'zai-default' };

  // No class rows -- the pre-class-rung ladder, the pre-class-rung effective, and no `task_class` key.
  const none = foldDelegateLadder({ session, default: agentDefault }, 'claude');
  assert.deepEqual(none.ladder.map((rung) => rung.rung), ['session', 'default', 'vendor'], 'no class rung is inserted');
  assert.deepEqual(none.effective, {
    lane: 'native', model: 'session-bare', route_id: '', identity_id: '', display: '', effort: '', source: 'session',
  });
  // ...and the same fold with the class fields EMPTY (the shape readLeadDelegatePrefs answers with
  // when the call carried no class) is byte-identical.
  assert.deepEqual(
    foldDelegateLadder({ session, default: agentDefault, sessionClass: null, defaultClass: null, taskClass: '' }, 'claude'),
    none);

  // Both class rows stored -- the ladder gains exactly two rungs, in order, above the rest.
  const both = foldDelegateLadder({
    session, default: agentDefault,
    sessionClass: { lane: 'native', model: 'session-class' },
    defaultClass: { lane: 'routed', model: 'glm-5.1', route_id: 'zai-default' },
    taskClass: 'review',
  }, 'claude');
  assert.deepEqual(both.ladder.map((rung) => rung.rung), ['session:class', 'default:class', 'session', 'default', 'vendor']);
  assert.deepEqual(both.effective, {
    lane: 'native', model: 'session-class', route_id: '', identity_id: '', display: '', effort: '',
    source: 'session', task_class: 'review',
  });
  // Each rung still reports what it would give (the picker's own contract), class rungs included.
  assert.equal(both.ladder.find((rung) => rung.rung === 'session:class').value.model, 'session-class');
  assert.equal(both.ladder.find((rung) => rung.rung === 'session').value.model, 'session-bare');
  assert.equal(both.ladder.find((rung) => rung.rung === 'vendor').value.model, 'sonnet');

  // Only the class DEFAULT stored -- it outranks the bare session row (the class ladder's
  // own order), and a bare winner never claims a class.
  const defaultClassOnly = foldDelegateLadder({
    session, default: agentDefault, defaultClass: { lane: 'routed', model: 'glm-5.1', route_id: 'zai-default' }, taskClass: 'review',
  }, 'claude');
  assert.equal(defaultClassOnly.effective.model, 'glm-5.1');
  assert.equal(defaultClassOnly.effective.source, 'default');
  assert.equal(defaultClassOnly.effective.task_class, 'review');

  // Through the resolver, the class-scoped DEFAULT row is served as source 'default' and the
  // value set the resolution pins is untouched; an explicit pair is still 'explicit'.
  const classDefault = { defaultClass: { lane: 'routed', model: 'glm-5.2', route_id: 'zai-default' }, taskClass: 'review' };
  assert.deepEqual(
    resolveDelegateArgs({ agent: 'codex' }, tableListing, undefined, undefined, classDefault),
    withDecision({ ok: true, lane: 'routed', route: 'zai-default', model: 'glm-5.2', source: 'default' },
      { champion: { route: 'zai-default', model: 'glm-5.2' } }));
  assert.deepEqual(
    resolveDelegateArgs({ agent: 'codex', route: 'anthropic-oauth', model: 'claude-sonnet-5' }, tableListing, undefined, undefined, classDefault),
    withDecision({ ok: true, lane: 'routed', route: 'anthropic-oauth', model: 'claude-sonnet-5', source: 'explicit' },
      { champion: { route: 'zai-default', model: 'glm-5.2' } }));
});

// ---------------------------------------------------------------------------------------------
// The `measured` launch rung. An ACTIVE measured routing rule (a
// `routing` note keyed `routing/measured/<role>/<job>/<condition>`) inserts ONE rung between the
// stored session pick and the agent default:
//   session:<id>:<class> > default:<agent>:<class> > session:<id> > measured > default:<agent> > vendor
// The resolver stays brain-free: the store read is injected as `deps.listActiveNotes` (a fake here).
// The rule was measured against ONE incumbent, so it applies only while the rule-free ladder
// winner is still that model. With the flag off (or no `routing_job`) the fold and the result
// are byte-for-byte the previous ones.
const { routingMeasuredKey } = require('../brain/agent-memory-writing');

// The measured note the store would return through `listRoutingNotes`: the `routingView` shape.
const measuredJob = Object.freeze({ role: 'worker', job: 'class=implement', condition: 'tools=none' });
const measuredKey = routingMeasuredKey({ role: measuredJob.role, job: measuredJob.job, conditionKey: measuredJob.condition });
const measuredNote = (over = {}) => ({
  key: measuredKey, status: 'active', verdict: 'active', incumbent: { model: 'sonnet' }, prefer: 'glm-5.2', ...over,
});
/** The resolver's injected store read: one active note, or none. */
const measuredDeps = (notes) => ({ listActiveNotes: (opts) => { assert.deepEqual(opts, { statuses: ['active'] }); return { ok: true, notes }; } });

test('the fold without a rule is byte-for-byte the pre-measured-rung ladder', () => {
  const prefs = { session: { lane: 'native', model: 'session-bare' }, default: { lane: 'routed', model: 'glm-5.2', route_id: 'zai-default' } };
  const before = foldDelegateLadder(prefs, 'claude');
  assert.deepEqual(foldDelegateLadder(prefs, 'claude', { measured: null }), before, 'measured:null is the pre-measured-rung fold');
  assert.deepEqual(foldDelegateLadder(prefs, 'claude', {}), before, 'an omitted option is the same fold');
  assert.deepEqual(before.ladder.map((rung) => rung.rung), ['session', 'default', 'vendor'], 'no measured rung is listed on its own');

  // The class rungs keep their positions around the measured one.
  const withRule = foldDelegateLadder(
    { ...prefs, sessionClass: { lane: 'native', model: 'session-class' }, taskClass: 'review' }, 'claude',
    { measured: { key: measuredKey, model: 'glm-5.3', route_id: 'zai-default', lane: 'routed' } },
  );
  assert.deepEqual(
    withRule.ladder.map((rung) => rung.rung),
    ['session:class', 'session', 'measured', 'default', 'vendor'],
    'the measured rung sits after the session rung and before the default',
  );
  assert.equal(withRule.effective.model, 'session-class', 'a class/session pick still outranks the rule');
  // A rule WIN is the fold's own contract: source 'rule' plus the code-derived key.
  const ruleWins = foldDelegateLadder({}, 'claude', { measured: { key: measuredKey, model: 'glm-5.2', route_id: 'zai-default', lane: 'routed' } });
  assert.equal(ruleWins.effective.source, 'rule');
  assert.equal(ruleWins.effective.rule_key, measuredKey);
  assert.equal(ruleWins.effective.model, 'glm-5.2');
});

test('an ACTIVE rule wins a bare launch, but never a session/class pick or an explicit pair', () => {
  // No stored pick at all: the rule's rung outranks the vendor default.
  const bare = resolveDelegateArgs({ agent: 'claude', routing_job: measuredJob }, tableListing, undefined, undefined, {}, measuredDeps([measuredNote()]));
  assert.equal(bare.ok, true);
  assert.equal(bare.lane, 'routed');
  assert.equal(bare.route, 'zai-default');
  assert.equal(bare.model, 'glm-5.2');
  assert.equal(bare.source, 'rule');
  assert.equal('routing_job_warning' in bare, false, 'a valid routing_job adds no warning');

  // A session pick outranks the rule (it is a higher rung).
  const session = resolveDelegateArgs(
    { agent: 'claude', routing_job: measuredJob }, tableListing, undefined, undefined,
    { session: { lane: 'routed', model: 'glm-5.3', route_id: 'zai-default' } }, measuredDeps([measuredNote({ incumbent: { model: 'glm-5.3' } })]),
  );
  assert.equal(session.source, 'session');
  assert.equal(session.model, 'glm-5.3');
  assert.equal(session.route_decision.source, 'champion', 'a rule that lost its rung is not a rule decision');
  assert.equal(session.route_decision.reason, '');

  // A class-scoped default also outranks it.
  const classDefault = resolveDelegateArgs(
    { agent: 'claude', routing_job: measuredJob }, tableListing, undefined, undefined,
    { defaultClass: { lane: 'routed', model: 'glm-5.1', route_id: 'zai-default' }, taskClass: 'review' },
    measuredDeps([measuredNote({ incumbent: { model: 'glm-5.1' } })]),
  );
  assert.equal(classDefault.source, 'default');
  assert.equal(classDefault.model, 'glm-5.1');

  // An explicit pair (with the owner's words) is 'explicit' and its record is an override.
  const explicit = resolveDelegateArgs(
    { agent: 'claude', route: 'zai-default', model: 'glm-5.3', route_reason: 'owner picked', owner_words: 'use glm 5.3', routing_job: measuredJob },
    tableListing, undefined, undefined, {}, measuredDeps([measuredNote()]),
  );
  assert.equal(explicit.source, 'explicit');
  assert.equal(explicit.route_decision.source, 'override');
  assert.equal(explicit.route_decision.reason, 'owner picked');

  // The flag off is exactly today's resolution -- the rule is never even read.
  const saved = process.env.MEMDA_MEASURED_ROUTING;
  try {
    process.env.MEMDA_MEASURED_ROUTING = '0';
    const off = resolveDelegateArgs({ agent: 'claude', routing_job: measuredJob }, tableListing, undefined, undefined, {}, measuredDeps([measuredNote()]));
    assert.equal(off.source, 'vendor');
    assert.equal(off.model, 'sonnet');
    assert.equal(off.route_decision.source, 'champion');
  } finally {
    if (saved === undefined) delete process.env.MEMDA_MEASURED_ROUTING; else process.env.MEMDA_MEASURED_ROUTING = saved;
  }
});

test('every non-active state leaves the pick exactly as it was', () => {
  for (const note of [
    measuredNote({ verdict: 'insufficient' }), measuredNote({ verdict: 'inconclusive' }),
    measuredNote({ verdict: 'rejected' }), measuredNote({ verdict: 'demoted' }), measuredNote({ verdict: 'vetoed' }),
    measuredNote({ status: 'retracted' }), measuredNote({ status: 'disputed' }), measuredNote({ status: 'rejected' }),
  ]) {
    const result = resolveDelegateArgs({ agent: 'claude', routing_job: measuredJob }, tableListing, undefined, undefined, {}, measuredDeps([note]));
    assert.equal(result.source, 'vendor', `${note.status}/${note.verdict}`);
    assert.equal(result.model, 'sonnet');
    assert.equal(result.route_decision.source, 'champion');
  }
  // A rule for a DIFFERENT key is not this launch's rule.
  const other = resolveDelegateArgs(
    { agent: 'claude', routing_job: measuredJob }, tableListing, undefined, undefined, {},
    measuredDeps([measuredNote({ key: routingMeasuredKey({ role: 'reviewer', job: 'bugfix', conditionKey: 'tools=probe' }) })]),
  );
  assert.equal(other.source, 'vendor');
});

test('the decision record names the rule, or the skip that kept it off', () => {
  // A rule win is a 'rule' decision whose reason IS the code-derived key.
  const win = resolveDelegateArgs({ agent: 'claude', routing_job: measuredJob }, tableListing, undefined, undefined, {}, measuredDeps([measuredNote()]));
  assert.deepEqual(win.route_decision, {
    source: 'rule',
    reason: measuredKey,
    chosen_reason: `rule: zai-default:glm-5.2`,
    champion: { route: 'zai-default', model: 'glm-5.2' },
    chosen: { route: 'zai-default', model: 'glm-5.2' },
  });
  assert.equal(win.chosen.reason, win.route_decision.chosen_reason);

  // The rule was measured against 'sonnet'; a stored session pick of 'glm-5.1' moved the
  // rule-free winner, so the rule is SKIPPED and the skip is named on the record.
  const moved = resolveDelegateArgs(
    { agent: 'claude', routing_job: measuredJob }, tableListing, undefined, undefined,
    { session: { lane: 'routed', model: 'glm-5.1', route_id: 'zai-default' } }, measuredDeps([measuredNote()]),
  );
  assert.equal(moved.source, 'session');
  assert.equal(moved.model, 'glm-5.1');
  assert.equal(moved.route_decision.source, 'champion');
  assert.equal(moved.route_decision.reason, `skip:incumbent_changed:${measuredKey}`);

  // An unservable preference is skipped the same way -- the prefer must resolve against this listing.
  const unservable = resolveDelegateArgs(
    { agent: 'claude', routing_job: measuredJob }, tableListing, undefined, undefined,
    { session: { lane: 'native', model: 'session-native-model' } },
    measuredDeps([measuredNote({ incumbent: { model: 'session-native-model' }, prefer: 'no-such-model' })]),
  );
  assert.equal(unservable.source, 'session');
  assert.equal(unservable.route_decision.reason, `skip:unservable:${measuredKey}`);

  // A native preference equal to the agent's own vendor model is servable (the vendor rung answers).
  const nativePrefer = resolveDelegateArgs({ agent: 'claude', routing_job: measuredJob }, tableListing, undefined, undefined, {}, measuredDeps([measuredNote({ prefer: 'sonnet' })]));
  assert.equal(nativePrefer.source, 'rule');
  assert.equal(nativePrefer.lane, 'native');
  assert.equal(nativePrefer.model, 'sonnet');
});

test('a malformed routing_job is ignored and reported, never thrown', () => {
  for (const bad of [{ role: 'boss', job: 'class=implement', condition: 'tools=none' }, { role: 'worker', job: '', condition: 'x' }, { role: 'worker', job: 'a', condition: 'has space' }, 'nope', 7]) {
    const result = resolveDelegateArgs({ agent: 'claude', routing_job: bad }, tableListing, undefined, undefined, {}, measuredDeps([measuredNote()]));
    assert.equal(result.ok, true, JSON.stringify(bad));
    assert.equal(result.source, 'vendor', JSON.stringify(bad));
    assert.equal(typeof result.routing_job_warning, 'string', JSON.stringify(bad));
  }
  // No routing_job at all: no warning field, and the store is never read (deps absent).
  const none = resolveDelegateArgs({ agent: 'claude' }, tableListing, undefined, undefined, {});
  assert.equal('routing_job_warning' in none, false);
  assert.equal(none.source, 'vendor');
  // A caller that never injected the store read (any call site from before the measured rung) is unchanged even WITH a job.
  const noDeps = resolveDelegateArgs({ agent: 'claude', routing_job: measuredJob }, tableListing, undefined, undefined, {});
  assert.equal(noDeps.source, 'vendor');
  assert.equal('routing_job_warning' in noDeps, false);
});

// ---------------------------------------------------------------------------------------------
// The MEASURED rung on `GET /api/models/delegate-prefs`.
//
// A final review does not launch through the ladder (CTM's in-process createWorkerSession
// resolves its own route), so CTM reads the effective pick from this SAME endpoint with a
// `routing_job` and launches on it only when the answer is `source:'rule'`. This block pins the
// handler's half: the rung is resolved with the SAME code the MCP delegate resolver uses
// (measured-rung.js#measuredRungForLaunch), and
//   - no job / flag off / no rule / malformed job leaves today's body byte-for-byte
//     (a malformed job adds ONLY `routing_job_warning`),
//   - an ACTIVE rule whose incumbent still matches the ladder's would-be winner wins with
//     `source:'rule'` + `rule_key`,
//   - an incumbent mismatch is a `skip_reason`, never a silent substitution.
// The store read and the route listing are both injected (`deps`), so nothing here touches a brain,
// CTM or the network.
//
// (Moved here from tests/delegate-prefs-measured-rung.test.js to stay under the
// test-file-count ceiling; the whole block keeps its own scope.)
describe('delegate-prefs GET measured rung', () => {
  // The Memda side of the measured read
  // must finish BEFORE CTM gives up -- CTM's subagent-pick.js#MEASURED_RULE_READ_TIMEOUT_MS is 4000 ms,
  // so this bound has to sit under it. The two budgets are inverted otherwise, and a resolvable rule
  // becomes a silent fall-back.
  test('the route-listing bound stays under CTM\'s measured-read budget', () => {
    assert.equal(ROUTE_LISTING_TIMEOUT_MS, 2500);
    assert.ok(ROUTE_LISTING_TIMEOUT_MS < 4000, `${ROUTE_LISTING_TIMEOUT_MS} must be under CTM's 4000 ms measured-read budget`);
  });

  // The measured note the store's `listRoutingNotes` returns (the `routingView` shape), for a reviewer
  // job -- the `routing_job {role:'reviewer', job:<cell>, condition}`.
  const REVIEW_JOB = Object.freeze({ role: 'reviewer', job: 'bugfix/verify/med', condition: 'tools=probe' });
  const REVIEW_KEY = routingMeasuredKey({ role: REVIEW_JOB.role, job: REVIEW_JOB.job, conditionKey: REVIEW_JOB.condition });
  const note = (over = {}) => ({
    key: REVIEW_KEY, status: 'active', verdict: 'active',
    incumbent: { model: 'sonnet', route: '' }, prefer: 'glm-5.2', ...over,
  });

  // The route listing the rung resolves `prefer` against -- placeholder names only (no real model,
  // route or provider appears in this file: the rule's own `prefer`/`incumbent` are the test's).
  const listing = () => ({
    default: { route: 'anthropic-oauth', model: 'claude-sonnet-5', agents: ['claude'] },
    routes: [
      { route: 'anthropic-oauth', models: ['claude-sonnet-5'], agents: ['claude'] },
      { route: 'zai-default', models: ['glm-5.2', 'glm-5.3'], agents: ['claude', 'codex'] },
    ],
  });

  function makeDb() {
    const db = new Database(':memory:');
    db.pragma('foreign_keys = ON');
    require('../brain/model-identity-migration').ensureModelIdentitySchema(db);
    return db;
  }

  // One GET through the real handler; `deps` supplies the injected store read and listing. `notes`
  // null means "no deps injected at all" (the production shape, which never reaches the rung).
  async function get({ db, query = '', notes = [], listRoutes = listing, depsProvided = true } = {}) {
    const req = Readable.from([]);
    req.method = 'GET';
    let status; let payload;
    const res = {
      writeHead(s) { status = s; }, setHeader() {}, end(text) { payload = text ? JSON.parse(text) : null; },
    };
    const deps = depsProvided
      ? { listActiveNotes: (opts) => { assert.deepEqual(opts, { statuses: ['active'] }); return { ok: true, notes: notes || [] }; }, listRoutes }
      : undefined;
    const handled = await handleDelegatePrefAdminRoute({
      req, res, p: '/api/models/delegate-prefs', m: 'GET',
      url: new URL(`http://x/api/models/delegate-prefs?agent=claude${query}`),
      brainApi: { getDb: () => db }, deps,
    });
    assert.ok(handled !== null);
    return { status, payload };
  }

  const jobQuery = (job) => `&routing_job=${encodeURIComponent(JSON.stringify(job))}`;

  test('no routing_job: the body is today\'s ladder, byte-for-byte', async () => {
    const db = makeDb();
    try {
      const body = await get({ db });
      assert.equal(body.status, 200);
      assert.deepEqual(body.payload, store.effectiveDelegatePref(db, { ctmSessionId: '', agent: 'claude' }));
      assert.equal('routing_job_warning' in body.payload, false);
      assert.equal(body.payload.effective.source, 'vendor');
    } finally { db.close(); }
  });

  test('an ACTIVE rule wins with source:"rule" + rule_key', async () => {
    const db = makeDb();
    try {
      const body = await get({ db, query: jobQuery(REVIEW_JOB), notes: [note()] });
      assert.equal(body.status, 200);
      assert.equal(body.payload.effective.source, 'rule');
      assert.equal(body.payload.effective.rule_key, REVIEW_KEY);
      assert.equal(body.payload.effective.model, 'glm-5.2');
      assert.equal(body.payload.effective.lane, 'routed');
      assert.equal(body.payload.effective.route_id, 'zai-default');
      // The rung is listed between the session rung and the default (the fold's own contract).
      assert.deepEqual(body.payload.ladder.map((r) => r.rung), ['session', 'measured', 'default', 'vendor']);
      assert.equal('skip_reason' in body.payload, false);
    } finally { db.close(); }
  });

  test('a rule whose prefer is the agent\'s own vendor model wins on the NATIVE lane', async () => {
    const db = makeDb();
    try {
      const body = await get({ db, query: jobQuery(REVIEW_JOB), notes: [note({ prefer: 'sonnet' })] });
      assert.equal(body.payload.effective.source, 'rule');
      assert.equal(body.payload.effective.lane, 'native');
      assert.equal(body.payload.effective.model, 'sonnet');
    } finally { db.close(); }
  });

  test('an incumbent mismatch is a skip_reason, never a substitution', async () => {
    const db = makeDb();
    try {
      // A stored session pick moved the rule-free winner off the rule's incumbent ('sonnet').
      store.putDelegatePref(db, { scope_key: 'default:claude', lane: 'routed', model: 'glm-5.3', route_id: 'zai-default' });
      const body = await get({ db, query: jobQuery(REVIEW_JOB), notes: [note({ incumbent: { model: 'glm-5.1' } })] });
      assert.equal(body.status, 200);
      assert.equal(body.payload.skip_reason, 'incumbent_changed');
      assert.equal(body.payload.effective.source, 'default');
      assert.equal(body.payload.effective.model, 'glm-5.3');
      assert.equal('rule_key' in body.payload.effective, false);
    } finally { db.close(); }
  });

  test('a rule in any non-active state changes nothing', async () => {
    const db = makeDb();
    try {
      for (const bad of [note({ status: 'disputed' }), note({ status: 'retracted' }), note({ verdict: 'insufficient' }), note({ verdict: 'demoted' })]) {
        const body = await get({ db, query: jobQuery(REVIEW_JOB), notes: [bad] });
        assert.equal(body.payload.effective.source, 'vendor', `${bad.status}/${bad.verdict}`);
        assert.equal('skip_reason' in body.payload, false);
      }
      // A rule for a DIFFERENT key is not this launch's rule (and is not even a skip).
      const other = note({ key: routingMeasuredKey({ role: 'worker', job: 'x', conditionKey: 'y' }) });
      const body = await get({ db, query: jobQuery(REVIEW_JOB), notes: [other] });
      assert.equal(body.payload.effective.source, 'vendor');
      assert.equal('skip_reason' in body.payload, false);
    } finally { db.close(); }
  });

  test('an unservable prefer is a skip_reason, not a launch', async () => {
    const db = makeDb();
    try {
      // 'not-a-served-model' is on no route and is not claude's vendor default.
      const body = await get({ db, query: jobQuery(REVIEW_JOB), notes: [note({ prefer: 'not-a-served-model' })] });
      assert.equal(body.payload.skip_reason, 'unservable');
      assert.equal(body.payload.effective.source, 'vendor');
    } finally { db.close(); }
  });

  test('a malformed routing_job is ignored: today\'s body plus ONLY routing_job_warning', async () => {
    const db = makeDb();
    try {
      const base = store.effectiveDelegatePref(db, { ctmSessionId: '', agent: 'claude' });
      // Unknown role.
      const badRole = await get({ db, query: jobQuery({ role: 'lead', job: 'x', condition: 'y' }), notes: [note()] });
      assert.equal(badRole.payload.effective.source, 'vendor', 'a bad job never applies a rule');
      assert.equal(badRole.payload.routing_job_warning, 'routing_job_role_invalid');
      assert.deepEqual({ ...badRole.payload, routing_job_warning: undefined }, { ...base, routing_job_warning: undefined });
      // Missing members.
      const incomplete = await get({ db, query: jobQuery({ role: 'reviewer' }), notes: [note()] });
      assert.equal(incomplete.payload.routing_job_warning, 'routing_job_job_invalid');
      // Not even JSON.
      const unparseable = await get({ db, query: '&routing_job=not-json', notes: [note()] });
      assert.equal(unparseable.payload.routing_job_warning, 'routing_job_invalid');
      assert.equal(unparseable.payload.effective.source, 'vendor');
    } finally { db.close(); }
  });

  test('flag off is today\'s body byte-for-byte, rule never read', async () => {
    const db = makeDb();
    const saved = process.env.MEMDA_MEASURED_ROUTING;
    try {
      process.env.MEMDA_MEASURED_ROUTING = '0';
      let read = 0;
      const req = Readable.from([]); req.method = 'GET';
      let payload;
      const res = { writeHead() {}, setHeader() {}, end(text) { payload = JSON.parse(text); } };
      await handleDelegatePrefAdminRoute({
        req, res, p: '/api/models/delegate-prefs', m: 'GET',
        url: new URL(`http://x/api/models/delegate-prefs?agent=claude${jobQuery(REVIEW_JOB)}`),
        brainApi: { getDb: () => db },
        deps: { listActiveNotes: () => { read += 1; return { ok: true, notes: [note()] }; }, listRoutes: listing },
      });
      assert.deepEqual(payload, store.effectiveDelegatePref(db, { ctmSessionId: '', agent: 'claude' }));
      assert.equal(read, 0, 'the flag off means the store is never even read');
    } finally {
      if (saved === undefined) delete process.env.MEMDA_MEASURED_ROUTING; else process.env.MEMDA_MEASURED_ROUTING = saved;
      db.close();
    }
  });

  test('a session-scoped pick outranks the rule (the rule loses its own rung, no skip)', async () => {
    const db = makeDb();
    try {
      store.putDelegatePref(db, { scope_key: 'session:lead-1', lane: 'routed', model: 'glm-5.3', route_id: 'zai-default' });
      const req = Readable.from([]); req.method = 'GET';
      let payload;
      const res = { writeHead() {}, setHeader() {}, end(text) { payload = JSON.parse(text); } };
      await handleDelegatePrefAdminRoute({
        req, res, p: '/api/models/delegate-prefs', m: 'GET',
        url: new URL(`http://x/api/models/delegate-prefs?agent=claude&ctm_session_id=lead-1${jobQuery(REVIEW_JOB)}`),
        brainApi: { getDb: () => db },
        // The rule was measured on 'glm-5.3' -- the session pick is still above it, so the rule is
        // simply the runner-up: the winner is the session pick and no skip is reported.
        deps: { listActiveNotes: () => ({ ok: true, notes: [note({ incumbent: { model: 'glm-5.3' } })] }), listRoutes: listing },
      });
      assert.equal(payload.effective.source, 'session');
      assert.equal(payload.effective.model, 'glm-5.3');
      assert.equal('skip_reason' in payload, false);
    } finally { db.close(); }
  });

  test('an unreadable route listing is "no rule": today\'s body, no warning', async () => {
    const db = makeDb();
    try {
      const body = await get({
        db, query: jobQuery(REVIEW_JOB), notes: [note()],
        listRoutes: () => { throw new Error('ctm down'); },
      });
      assert.deepEqual(body.payload, store.effectiveDelegatePref(db, { ctmSessionId: '', agent: 'claude' }));
    } finally { db.close(); }
  });
});
