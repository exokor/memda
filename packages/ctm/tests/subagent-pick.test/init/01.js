'use strict';
// @test-inputs: ../../../lib/opencode-v1-plugin/model-carrier.mjs
const S = require('../state');
const pclientReturning = require('../parts/01-client-returning');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const DATA_DIR = '/tmp/ctm-data';
const LUNA_HIGH_HASH = '90fcd75fd1d35242';
const LUNA_NO_EFFORT_HASH = 'efa699956dcbbd30';



// Unit contracts for the two pure resolver/planner modules. Nothing here touches the network, the real oauth-proxy
// readiness singleton, or Memda -- every dep is injected, and the only timing dependency is a
// fake setTimeout the test fires by hand (no real sleeps).

{ const __split_t = require('node:test'); S.describe = __split_t.describe; S.it = __split_t.it; S.after = __split_t.after; }




{ const __split_t = require('../../../lib/session-create/subagent-pick'); S.resolveSubagentPick = __split_t.resolveSubagentPick; S.reconcileMirrorDefaults = __split_t.reconcileMirrorDefaults; S.planSubagentLaunch = __split_t.planSubagentLaunch; S.nativeSubagentsDenied = __split_t.nativeSubagentsDenied; S.CODEX_NATIVE_SUBAGENT_DENY_ARGS = __split_t.CODEX_NATIVE_SUBAGENT_DENY_ARGS; S.CODEX_NATIVE_SUBAGENT_DENY_MIN_VERSION = __split_t.CODEX_NATIVE_SUBAGENT_DENY_MIN_VERSION; S.opencodeLaunchProjection = __split_t.opencodeLaunchProjection; S.opencodeMemdaMcpProjection = __split_t.opencodeMemdaMcpProjection; S.opencodeLeadRouteProjection = __split_t.opencodeLeadRouteProjection; S.opencodeV1CarrierProjection = __split_t.opencodeV1CarrierProjection; S.opencodeResumeSessionId = __split_t.opencodeResumeSessionId; S.OPENCODE_V1_CARRIER_URL = __split_t.OPENCODE_V1_CARRIER_URL; S.opencodeV2PluginProjection = __split_t.opencodeV2PluginProjection; S.opencodeV2PluginEnv = __split_t.opencodeV2PluginEnv; S.opencodeV2SwitchModel = __split_t.opencodeV2SwitchModel; S.opencodeV2SwitchTarget = __split_t.opencodeV2SwitchTarget; S.opencodeV2SwitchModelOf = __split_t.opencodeV2SwitchModelOf; S.OPENCODE_V2_PLUGIN_DIR = __split_t.OPENCODE_V2_PLUGIN_DIR; S.appliedNativeEffort = __split_t.appliedNativeEffort; S.projectSubagentPick = __split_t.projectSubagentPick; S.projectLaunchRow = __split_t.projectLaunchRow; S.SUBAGENT_PICK_READ_TIMEOUT_MS = __split_t.SUBAGENT_PICK_READ_TIMEOUT_MS; S.CODEX_BUILTIN_ROLE_DESCRIPTIONS = __split_t.CODEX_BUILTIN_ROLE_DESCRIPTIONS; }
{ const __split_t = require('../../../lib/model-proxy/lead-worker-picks'); S.WORKER_MODEL_ALIAS = __split_t.WORKER_MODEL_ALIAS; }

{ const __split_t = require('../../../lib/migrations/v48-delegate-pref-mirror'); S.migrateToV48 = __split_t.migrateToV48; S.ensureDelegatePrefMirrorSchema = __split_t.ensureDelegatePrefMirrorSchema; }
{ const __split_t = require('../../../lib/migrations/v50-subagent-launch-effort'); S.migrateToV50 = __split_t.migrateToV50; }
{ const __split_t = require('../../../lib/migrations/v57-delegate-pref-mirror-opencode'); S.migrateToV57 = __split_t.migrateToV57; }
{ const __split_t = require('../../../lib/migrations/v58-subagent-launch-native-subagents'); S.migrateToV58 = __split_t.migrateToV58; }
{ const __split_t = require('../../../lib/storage/delegate-pref-mirror-store'); S.createDelegatePrefMirrorStore = __split_t.createDelegatePrefMirrorStore; }

// Test-only oracle: Memda's own ladder fold. Its `effective` (minus the vendor case) is the
// contract the CTM mirror's 12-line two-rung fold must equal, so a Memda ladder change breaks this
// test rather than silently diverging.
S.MEMDA_DELEGATE_VENDOR_DEFAULT = require('@memda/agent/llm/delegate-vendor-default.js');

S.LIB_ROOT = path.resolve(S.__dirname, '..', 'lib');
S.FIXTURE = path.resolve(S.__dirname, 'fixtures', 'codex-builtin-roles', 'role-descriptions-322bbf4d848.json');

// The exact path the planner must derive for the codex native { model:'gpt-6-luna', effort:'high' }
// case: sha256(<model>\n<effort>).hex.slice(0,16).



S.describe('SUBAGENT_PICK_READ_TIMEOUT_MS', () => {
  S.it('is the launch budget (1500 ms)', () => {
    assert.equal(S.SUBAGENT_PICK_READ_TIMEOUT_MS, 1500);
  });
});

S.describe('resolveSubagentPick: kind none (safe baseline)', () => {
  S.it('source vendor is no pick at all', async () => {
    const pick = await S.resolveSubagentPick({ ctmSessionId: 's1', agent: 'claude' }, {
      memdaClient: pclientReturning.clientReturning(200, { effective: { lane: 'native', model: 'sonnet', source: 'vendor' } }),
    });
    assert.deepEqual(pick, { kind: 'none', reason: 'vendor' });
  });

  S.it('a non-2xx status is a read failure', async () => {
    const pick = await S.resolveSubagentPick({ ctmSessionId: 's1', agent: 'claude' }, {
      memdaClient: pclientReturning.clientReturning(404, null),
    });
    assert.equal(pick.kind, 'none');
    assert.equal(pick.reason, 'read_failed');
    assert.match(pick.detail, /404/);
  });

  S.it('a requestJson rejection is a read failure', async () => {
    const client = { requestJson: () => Promise.reject(new Error('ECONNREFUSED memda')) };
    const pick = await S.resolveSubagentPick({ ctmSessionId: 's1', agent: 'codex' }, { memdaClient: client });
    assert.equal(pick.kind, 'none');
    assert.equal(pick.reason, 'read_failed');
    assert.match(pick.detail, /ECONNREFUSED/);
  });

  S.it('a body-less 200 is a read failure', async () => {
    const pick = await S.resolveSubagentPick({ ctmSessionId: 's1', agent: 'claude' }, {
      memdaClient: pclientReturning.clientReturning(200, null),
    });
    assert.equal(pick.kind, 'none');
    assert.equal(pick.reason, 'read_failed');
  });

  S.it('an unknown lane is a read failure', async () => {
    const pick = await S.resolveSubagentPick({ ctmSessionId: 's1', agent: 'claude' }, {
      memdaClient: pclientReturning.clientReturning(200, { effective: { lane: 'bogus', model: 'x', source: 'session' } }),
    });
    assert.equal(pick.kind, 'none');
    assert.equal(pick.reason, 'read_failed');
  });

  S.it('an empty native model is a read failure', async () => {
    const pick = await S.resolveSubagentPick({ ctmSessionId: 's1', agent: 'claude' }, {
      memdaClient: pclientReturning.clientReturning(200, { effective: { lane: 'native', model: '', source: 'session' } }),
    });
    assert.equal(pick.kind, 'none');
    assert.equal(pick.reason, 'read_failed');
  });

  S.it('an empty routed route_id is a read failure', async () => {
    let called = 0;
    const pick = await S.resolveSubagentPick({ ctmSessionId: 's1', agent: 'claude', leadRoute: { alias: 'x' } }, {
      memdaClient: pclientReturning.clientReturning(200, { effective: { lane: 'routed', model: 'm', route_id: '', source: 'session' } }),
      readiness: { resolveRoute: () => { called += 1; return Promise.resolve({ alias: 'a' }); } },
    });
    assert.equal(pick.kind, 'none');
    assert.equal(pick.reason, 'read_failed');
    assert.equal(called, 0, 'a malformed body must not reach readiness');
  });

  S.it('the read budget fires and never blocks the launch', async () => {
    const spy = pclientReturning.timerSpy();
    // A requestJson that resolves only when the signal aborts -- or never. Here: never.
    const client = { requestJson: () => new Promise(() => {}) };
    const pending = S.resolveSubagentPick({ ctmSessionId: 's1', agent: 'claude' }, {
      memdaClient: client,
      setTimeout: spy.setTimeout,
      clearTimeout: spy.clearTimeout,
    });
    // The injected timer is the ONLY thing that can settle this promise -- so no real sleep is
    // involved (assert the mechanism, not the elapsed wall clock).
    assert.equal(spy.captured.delay, S.SUBAGENT_PICK_READ_TIMEOUT_MS);
    spy.fire();
    const pick = await pending;
    assert.deepEqual(pick, { kind: 'none', reason: 'read_failed', detail: 'timeout' });
    assert.equal(spy.captured.cleared, 1, 'the timer must always be cleared');
  });

  S.it('a request that only settles on abort is still a read failure', async () => {
    const spy = pclientReturning.timerSpy();
    // requestJson resolves only when the injected signal aborts -- exactly what the real client
    // does when the AbortController fires (memda-client.js destroys the request on 'abort').
    const client = {
      requestJson: (pathname, opts) => new Promise((_, reject) => {
        opts.signal.addEventListener('abort', () => reject(new Error('Cancelled')), { once: true });
      }),
    };
    const pending = S.resolveSubagentPick({ ctmSessionId: 's1', agent: 'codex' }, {
      memdaClient: client,
      setTimeout: spy.setTimeout,
      clearTimeout: spy.clearTimeout,
    });
    spy.fire();
    const pick = await pending;
    assert.equal(pick.kind, 'none');
    assert.equal(pick.reason, 'read_failed');
    assert.equal(spy.captured.cleared, 1);
  });

  S.it('an unknown agent never reads Memda', async () => {
    let called = 0;
    const client = { requestJson: () => { called += 1; return Promise.resolve({ status: 200, json: {} }); } };
    const pick = await S.resolveSubagentPick({ ctmSessionId: 's1', agent: 'gemini' }, { memdaClient: client });
    assert.deepEqual(pick, { kind: 'none', reason: 'not_lead' });
    assert.equal(called, 0);
  });
});

S.describe('resolveSubagentPick: lanes', () => {
  S.it('a codex inherit pick is unenforceable', async () => {
    const pick = await S.resolveSubagentPick({ ctmSessionId: 's1', agent: 'codex' }, {
      memdaClient: pclientReturning.clientReturning(200, { effective: { lane: 'inherit', model: '', source: 'default' } }),
    });
    assert.deepEqual(pick, { kind: 'unservable', agent: 'codex', reason: 'codex_inherit_unenforceable', source: 'default', origin: 'memda' });
  });

  S.it('a claude inherit pick passes through', async () => {
    const pick = await S.resolveSubagentPick({ ctmSessionId: 's1', agent: 'claude' }, {
      memdaClient: pclientReturning.clientReturning(200, { effective: { lane: 'inherit', model: '', source: 'session' } }),
    });
    assert.deepEqual(pick, { kind: 'inherit', agent: 'claude', source: 'session', origin: 'memda' });
  });

  S.it('a routed codex pick with no lead route is unservable without consulting readiness', async () => {
    const pick = await S.resolveSubagentPick({ ctmSessionId: 's1', agent: 'codex', leadRoute: null }, {
      memdaClient: pclientReturning.clientReturning(200, { effective: { lane: 'routed', model: 'gpt-6-luna', route_id: 'r1', source: 'session' } }),
      readiness: pclientReturning.readinessForbidden(),
    });
    assert.deepEqual(pick, { kind: 'unservable', agent: 'codex', reason: 'codex_lead_not_on_proxy', source: 'session', origin: 'memda' });
  });

  S.it('a disabled route is unservable, not a fallback', async () => {
    const pick = await S.resolveSubagentPick({ ctmSessionId: 's1', agent: 'claude', leadRoute: { alias: 'anthropic-oauth' } }, {
      memdaClient: pclientReturning.clientReturning(200, { effective: { lane: 'routed', model: 'gpt-6-luna', route_id: 'r1', source: 'session' } }),
      readiness: pclientReturning.readinessStub(() => {
        const err = new Error('route is disabled: r1');
        err.code = 'route_disabled';
        return Promise.reject(err);
      }),
    });
    assert.deepEqual(pick, { kind: 'unservable', agent: 'claude', reason: 'route_disabled', source: 'session', origin: 'memda' });
  });

  S.it('a resolvable route yields kind routed with its alias', async () => {
    let seen = null;
    const pick = await S.resolveSubagentPick({ ctmSessionId: 's1', agent: 'claude', leadRoute: { alias: 'anthropic-oauth' } }, {
      memdaClient: pclientReturning.clientReturning(200, { effective: { lane: 'routed', model: 'deepseek-v4', route_id: 'route-7', source: 'session', effort: 'high' } }),
      readiness: pclientReturning.readinessStub((args) => { seen = args; return Promise.resolve({ alias: 'rt-deepseek', model: 'deepseek-v4',
        deployment: { factsRevision: 'a'.repeat(64) } }); }),
    });
    assert.deepEqual(seen, { route: 'route-7', model: 'deepseek-v4', agent: 'claude' });
    assert.deepEqual(pick, {
      kind: 'routed', agent: 'claude', model: 'deepseek-v4', routeId: 'route-7', alias: 'rt-deepseek', effort: 'high', source: 'session',
      metadataRevision: 'a'.repeat(64), origin: 'memda',
    });
  });

  S.it('a routed codex pick with a lead route is served', async () => {
    const pick = await S.resolveSubagentPick({ ctmSessionId: 's1', agent: 'codex', leadRoute: { alias: 'ctm-lead' } }, {
      memdaClient: pclientReturning.clientReturning(200, { effective: { lane: 'routed', model: 'gpt-6-luna', route_id: 'r1', source: 'session' } }),
      readiness: pclientReturning.readinessStub(() => Promise.resolve({ alias: 'rt-luna', deployment: { factsRevision: 'b'.repeat(64) } })),
    });
    assert.equal(pick.kind, 'routed');
    assert.equal(pick.alias, 'rt-luna');
    assert.equal(pick.metadataRevision, 'b'.repeat(64));
  });

  S.it('a routed pick refuses a target without selected deployment facts', async () => {
    const pick = await S.resolveSubagentPick({ ctmSessionId: 's1', agent: 'claude', leadRoute: { alias: 'ctm-lead' } }, {
      memdaClient: pclientReturning.clientReturning(200, { effective: { lane: 'routed', model: 'gpt-6-luna', route_id: 'r1', source: 'session' } }),
      readiness: pclientReturning.readinessStub(() => Promise.resolve({ alias: 'rt-luna' })),
    });
    assert.deepEqual(pick, { kind: 'unservable', agent: 'claude', reason: 'model_metadata_unavailable', source: 'session', origin: 'memda' });
  });

  S.it('a threadless codex routed preference has no scoped authority without a concrete provider thread', async () => {
    let readinessCalls = 0;
    const pick = await S.resolveSubagentPick({ ctmSessionId: 's1', agent: 'codex', leadRoute: { alias: 'ctm-lead' },
      processGeneration: 3, harness: 'codex-cli', providerThreadId: null }, {
      memdaClient: pclientReturning.clientReturning(200, { effective: { lane: 'routed', model: 'gpt-6-luna', route_id: 'r1', source: 'session' } }),
      readiness: pclientReturning.readinessStub(() => { readinessCalls += 1; return Promise.resolve({ alias: 'rt-luna', deployment: { factsRevision: 'b'.repeat(64) } }); }),
    });
    assert.deepEqual(pick, { kind: 'unservable', agent: 'codex', reason: 'launch_owner_unavailable', source: 'session', origin: 'memda' });
    assert.equal(readinessCalls, 0, 'owner qualification fails before route readiness work');
  });

  S.it('a default-scope pick passes source through', async () => {
    const pick = await S.resolveSubagentPick({ ctmSessionId: 's1', agent: 'claude' }, {
      memdaClient: pclientReturning.clientReturning(200, { effective: { lane: 'native', model: 'haiku', source: 'default' } }),
    });
    assert.deepEqual(pick, { kind: 'native', agent: 'claude', model: 'haiku', effort: '', source: 'default', origin: 'memda' });
  });

  S.it('an unexpected throw is a read failure, never a launch error', async () => {
    const pick = await S.resolveSubagentPick({ ctmSessionId: 's1', agent: 'claude', leadRoute: { alias: 'x' } }, {
      memdaClient: pclientReturning.clientReturning(200, { effective: { lane: 'routed', model: 'm', route_id: 'r1', source: 'session' } }),
      readiness: pclientReturning.readinessStub(() => Promise.reject(new Error('proxy exploded'))),
    });
    assert.equal(pick.kind, 'none');
    assert.equal(pick.reason, 'read_failed');
    assert.match(pick.detail, /proxy exploded/);
  });
});

// An OpenCode LEAD rides the SAME pick ladder as Claude/Codex. Its two servable lanes
// are env-only -- the model is named in the inline runtime config OpenCode merges over its file
// config (`OPENCODE_CONFIG_CONTENT`), on the agent config of OpenCode's own built-in subagents
// (`general`, `explore`). A routed OpenCode pick is REFUSED, not silently projected: reaching a
// routed worker from an OpenCode lead needs the Memda MCP server.
S.describe('opencode lead: resolveSubagentPick', () => {
  S.it('an opencode lead is a lead, and a default-scope native pick passes through', async () => {
    const pick = await S.resolveSubagentPick({ ctmSessionId: 's1', agent: 'opencode' }, {
      memdaClient: pclientReturning.clientReturning(200, { effective: { lane: 'native', model: 'moonshotai/kimi-k3', source: 'default' } }),
    });
    assert.deepEqual(pick, { kind: 'native', agent: 'opencode', model: 'moonshotai/kimi-k3', effort: '', source: 'default', origin: 'memda' });
  });

  S.it('an opencode inherit pick passes through (OpenCode subagents already follow the lead)', async () => {
    const pick = await S.resolveSubagentPick({ ctmSessionId: 's1', agent: 'opencode' }, {
      memdaClient: pclientReturning.clientReturning(200, { effective: { lane: 'inherit', model: '', source: 'session' } }),
    });
    assert.deepEqual(pick, { kind: 'inherit', agent: 'opencode', source: 'session', origin: 'memda' });
  });

  S.it('a routed opencode pick is unservable until the MCP lane lands, and never consults readiness', async () => {
    const pick = await S.resolveSubagentPick({ ctmSessionId: 's1', agent: 'opencode', leadRoute: { alias: 'ctm-lead' } }, {
      memdaClient: pclientReturning.clientReturning(200, { effective: { lane: 'routed', model: 'deepseek-v4', route_id: 'r1', source: 'session' } }),
      readiness: pclientReturning.readinessForbidden(),
    });
    assert.deepEqual(pick, { kind: 'unservable', agent: 'opencode', reason: 'opencode_routed_requires_mcp', source: 'session', origin: 'memda' });
  });

  S.it('an opencode vendor pick is still no pick at all', async () => {
    const pick = await S.resolveSubagentPick({ ctmSessionId: 's1', agent: 'opencode' }, {
      memdaClient: pclientReturning.clientReturning(200, { effective: { lane: 'inherit', model: '', source: 'vendor' } }),
    });
    assert.deepEqual(pick, { kind: 'none', reason: 'vendor' });
  });
});

S.describe('origin gate: launch-time upstream reachability', () => {
  // The stored `default` rung of a routed claude pick, with the route resolving normally.
  const ROUTE_OK = () => Promise.resolve({
    alias: 'r', baseUrl: 'https://gw.example.test/v1', deployment: { factsRevision: 'rev1' },
  });
  const ROUTED_EFFECTIVE = { effective: { lane: 'routed', model: 'm', route_id: 'r', source: 'default' } };
  const ROUTED_TODAY = {
    kind: 'routed', agent: 'claude', model: 'm', routeId: 'r', alias: 'r', metadataRevision: 'rev1',
    effort: '', source: 'default', origin: 'memda',
  };

  function verdictSpy(verdict) {
    const calls = [];
    return {
      calls,
      fn: (origin) => { calls.push(origin); return Promise.resolve(verdict); },
    };
  }

  S.it('an unreachable origin refuses the pick and projects the safe baseline', async () => {
    const spy = verdictSpy({ reach: 'unreachable', status: null, connectMs: 12, probedAt: 't' });
    const pick = await S.resolveSubagentPick({ ctmSessionId: 's1', agent: 'claude', leadRoute: { alias: 'ctm-lead' } }, {
      memdaClient: pclientReturning.clientReturning(200, ROUTED_EFFECTIVE),
      readiness: pclientReturning.readinessStub(ROUTE_OK),
      originVerdict: spy.fn,
    });
    assert.deepEqual(pick, {
      kind: 'unservable', agent: 'claude', reason: 'origin_unreachable', source: 'default', origin: 'memda',
    });
    assert.deepEqual(spy.calls, ['https://gw.example.test'], 'the verdict fn got the route origin');
    assert.deepEqual(S.planSubagentLaunch(pick, { agent: 'claude' }),
      { env: {}, deleteEnv: [], codexArgs: [], leadProxy: null, roleFile: null, nativeSubagents: '' });
  });

  S.it('no_server refuses; reachable/unknown are today\'s routed object', async () => {
    const noServer = await S.resolveSubagentPick({ ctmSessionId: 's1', agent: 'claude', leadRoute: { alias: 'ctm-lead' } }, {
      memdaClient: pclientReturning.clientReturning(200, ROUTED_EFFECTIVE),
      readiness: pclientReturning.readinessStub(ROUTE_OK),
      originVerdict: verdictSpy({ reach: 'no_server' }).fn,
    });
    assert.deepEqual(noServer, {
      kind: 'unservable', agent: 'claude', reason: 'origin_unreachable', source: 'default', origin: 'memda',
    });

    for (const reach of ['reachable', 'unknown']) {
      const spy = verdictSpy({ reach });
      const pick = await S.resolveSubagentPick({ ctmSessionId: 's1', agent: 'claude', leadRoute: { alias: 'ctm-lead' } }, {
        memdaClient: pclientReturning.clientReturning(200, ROUTED_EFFECTIVE),
        readiness: pclientReturning.readinessStub(ROUTE_OK),
        originVerdict: spy.fn,
      });
      assert.deepEqual(pick, ROUTED_TODAY, reach + ' leaves the routed pick untouched');
      assert.equal(spy.calls.length, 1);
    }
  });

  S.it('a baseUrl-less (or empty) resolution never probes and stays routed', async () => {
    for (const baseUrl of [null, '']) {
      const spy = verdictSpy({ reach: 'unreachable' });
      const pick = await S.resolveSubagentPick({ ctmSessionId: 's1', agent: 'claude', leadRoute: { alias: 'ctm-lead' } }, {
        memdaClient: pclientReturning.clientReturning(200, ROUTED_EFFECTIVE),
        readiness: pclientReturning.readinessStub(() => Promise.resolve({ alias: 'r', baseUrl, deployment: { factsRevision: 'rev1' } })),
        originVerdict: spy.fn,
      });
      assert.deepEqual(pick, ROUTED_TODAY, 'baseUrl=' + JSON.stringify(baseUrl));
      assert.deepEqual(spy.calls, [], 'no probe without an origin');
    }
  });

  S.it('a probe failure is "no gate": the pick still routes (stderr is reported, not thrown)', async () => {
    const pick = await S.resolveSubagentPick({ ctmSessionId: 's1', agent: 'claude', leadRoute: { alias: 'ctm-lead' } }, {
      memdaClient: pclientReturning.clientReturning(200, ROUTED_EFFECTIVE),
      readiness: pclientReturning.readinessStub(ROUTE_OK),
      originVerdict: () => Promise.reject(new Error('probe exploded')),
    });
    assert.deepEqual(pick, ROUTED_TODAY);
  });

  S.it('native and inherit picks never consult the verdict fn', async () => {
    const spy = verdictSpy({ reach: 'unreachable' });
    const native = await S.resolveSubagentPick({ ctmSessionId: 's1', agent: 'claude' }, {
      memdaClient: pclientReturning.clientReturning(200, { effective: { lane: 'native', model: 'haiku', source: 'default' } }),
      originVerdict: spy.fn,
    });
    assert.equal(native.kind, 'native');
    const inherit = await S.resolveSubagentPick({ ctmSessionId: 's1', agent: 'claude' }, {
      memdaClient: pclientReturning.clientReturning(200, { effective: { lane: 'inherit', model: '', source: 'session' } }),
      originVerdict: spy.fn,
    });
    assert.equal(inherit.kind, 'inherit');
    assert.deepEqual(spy.calls, [], 'no readiness work, no verdict');
  });
});

S.describe('planSubagentLaunch: pure projection', () => {
  S.it('a none pick adds nothing', () => {
    const defaults = { env: {}, deleteEnv: [], codexArgs: [], leadProxy: null, roleFile: null, nativeSubagents: '' };
    assert.deepEqual(S.planSubagentLaunch(null, {}), defaults);
    assert.deepEqual(S.planSubagentLaunch({ kind: 'none', reason: 'vendor' }, {}), defaults);
    assert.deepEqual(S.planSubagentLaunch({ kind: 'none', reason: 'read_failed' }, {}), defaults);
  });

  // The deny matrix. An UNSERVABLE Codex pick whose reason is not `codex_inherit_unenforceable` means
  // the stored lane is ROUTED and a native child cannot be redirected to it, so the launch unregisters
  // the native multi-agent tools with EXACTLY these two root `-c` overrides. Everything else -- an
  // inherit pick ("same as lead", which a native child already satisfies), any Claude pick, none -- is
  // byte-identical to today: no argv, no env, and nativeSubagents:'' (a KNOWN "not denied").
  S.it('the deny prefix is exactly the two root -c overrides, once, only for a routed Codex pick', () => {
    const baseline = { env: {}, deleteEnv: [], codexArgs: [], leadProxy: null, roleFile: null, nativeSubagents: '' };
    assert.deepEqual([...S.CODEX_NATIVE_SUBAGENT_DENY_ARGS], [
      '-c', 'agents.enabled=false', '-c', 'features.multi_agent_v2.disable_native_tools=true',
    ]);
    assert.equal(Object.isFrozen(S.CODEX_NATIVE_SUBAGENT_DENY_ARGS), true, 'the deny argv is a frozen constant');

    for (const reason of ['codex_lead_not_on_proxy', 'launch_owner_unavailable', 'model_metadata_unavailable',
      'route_unknown', 'route_disabled', 'route_not_routable', 'route_not_servable']) {
      const plan = S.planSubagentLaunch({ kind: 'unservable', agent: 'codex', reason, source: 'session' },
        { dataDir: DATA_DIR, codexVersion: S.CODEX_NATIVE_SUBAGENT_DENY_MIN_VERSION });
      assert.deepEqual(plan, { ...baseline, codexArgs: [...S.CODEX_NATIVE_SUBAGENT_DENY_ARGS], nativeSubagents: 'disabled' }, reason);
      assert.equal(plan.codexArgs.length, 4, `${reason}: exactly four argv items (two -c pairs, no duplicates)`);
      assert.equal(plan.roleFile, null, `${reason}: unservable installs NO role file`);
      assert.deepEqual(plan.env, {}, `${reason}: env is untouched`);
      assert.equal(S.nativeSubagentsDenied({ kind: 'unservable', agent: 'codex', reason }), true);
    }

    // EXCLUDED: an inherit pick means "same as the lead", which native children already satisfy.
    const inherit = S.planSubagentLaunch({ kind: 'unservable', agent: 'codex', reason: 'codex_inherit_unenforceable' }, { dataDir: DATA_DIR });
    assert.deepEqual(inherit, baseline, 'codex_inherit_unenforceable injects zero argv');
    assert.equal(S.nativeSubagentsDenied({ kind: 'unservable', agent: 'codex', reason: 'codex_inherit_unenforceable' }), false);

    // Any Claude unservable pick is env-only; there is no Codex native tool to unregister.
    for (const reason of ['codex_lead_not_on_proxy', 'launch_owner_unavailable', 'model_metadata_unavailable', 'route_disabled']) {
      assert.deepEqual(S.planSubagentLaunch({ kind: 'unservable', agent: 'claude', reason }, { dataDir: DATA_DIR }), baseline, reason);
      assert.equal(S.nativeSubagentsDenied({ kind: 'unservable', agent: 'claude', reason }), false);
    }
    // The predicate itself: only an unservable Codex pick is denied.
    for (const [pick, expected] of [
      [null, false], [undefined, false], [{}, false],
      [{ kind: 'none', reason: 'vendor' }, false],
      [{ kind: 'native', agent: 'codex', model: 'gpt-6-luna' }, false],
      [{ kind: 'inherit', agent: 'codex' }, false],
      [{ kind: 'routed', agent: 'codex', alias: 'rt-luna' }, false],
      [{ kind: 'unservable', agent: 'claude', reason: 'route_unknown' }, false],
    ]) {
      assert.equal(S.nativeSubagentsDenied(pick), expected, JSON.stringify(pick));
    }
  });

  // The deny prefix names
  // `features.multi_agent_v2.disable_native_tools`, a config key only Codex >= 0.163.0 can load, so
  // the projection is gated on the version of the binary THIS launch spawns. Unknown (''/absent) and
  // every version below the floor fall through to the byte-identical baseline plan.
  S.it('the deny prefix is gated on the spawned Codex version (>= 0.163.0)', () => {
    const baseline = { env: {}, deleteEnv: [], codexArgs: [], leadProxy: null, roleFile: null, nativeSubagents: '' };
    const denied = { ...baseline, codexArgs: [...S.CODEX_NATIVE_SUBAGENT_DENY_ARGS], nativeSubagents: 'disabled' };
    const pick = { kind: 'unservable', agent: 'codex', reason: 'codex_lead_not_on_proxy', source: 'session' };

    assert.equal(S.CODEX_NATIVE_SUBAGENT_DENY_MIN_VERSION, '0.163.0', 'the floor is 0.163.0');
    assert.equal(S.nativeSubagentsDenied(pick), true, 'the pick predicate itself is version-free');

    for (const version of ['0.163.0', '0.165.0', '1.0.0']) {
      assert.deepEqual(S.planSubagentLaunch(pick, { dataDir: DATA_DIR, codexVersion: version }), denied, version);
    }
    for (const version of ['0.162.1', '0.153.4', '0.160.0', '', undefined, null, 'not-a-version']) {
      assert.deepEqual(S.planSubagentLaunch(pick, { dataDir: DATA_DIR, codexVersion: version }), baseline, JSON.stringify(version));
    }
    assert.deepEqual(S.planSubagentLaunch(pick, { dataDir: DATA_DIR }), baseline, 'an absent codexVersion is unknown -> baseline');
  });

  S.it('a claude native pick pins the model and forces it', () => {
    assert.deepEqual(
      S.planSubagentLaunch({ kind: 'native', agent: 'claude', model: 'haiku', effort: '', source: 'session' }, {}),
      {
        env: { CLAUDE_CODE_SUBAGENT_MODEL: 'haiku', CLAUDE_CODE_SUBAGENT_MODEL_FORCE: '1' },
        deleteEnv: [],
        codexArgs: [],
        leadProxy: null,
        roleFile: null,
        nativeSubagents: '',
      },
    );
  });

  S.it('a claude inherit pick forces the lead model with no model name', () => {
    assert.deepEqual(
      S.planSubagentLaunch({ kind: 'inherit', agent: 'claude', source: 'default' }, {}),
      { env: { CLAUDE_CODE_SUBAGENT_MODEL_FORCE: '1' }, deleteEnv: [], codexArgs: [], leadProxy: null, roleFile: null, nativeSubagents: '' },
    );
  });

  S.it('a claude routed pick with a routed lead keeps the route env and swaps in the alias', () => {
    assert.deepEqual(
      S.planSubagentLaunch({ kind: 'routed', agent: 'claude', model: 'deepseek-v4', routeId: 'r1', alias: 'rt-deepseek', effort: '', source: 'session' }, {
        agent: 'claude', leadRoute: { alias: 'anthropic-oauth' }, dataDir: DATA_DIR,
      }),
      {
        env: { CLAUDE_CODE_SUBAGENT_MODEL: S.WORKER_MODEL_ALIAS, CLAUDE_CODE_SUBAGENT_MODEL_FORCE: '1' },
        deleteEnv: [],
        codexArgs: [],
        leadProxy: null,
        roleFile: null,
        nativeSubagents: '',
      },
    );
  });

  S.it('a claude routed pick with an unrouted lead asks the launcher for a lead proxy', () => {
    assert.deepEqual(
      S.planSubagentLaunch({ kind: 'routed', agent: 'claude', model: 'deepseek-v4', routeId: 'r1', alias: 'rt-deepseek', effort: '', source: 'session' }, {
        agent: 'claude', leadRoute: null, dataDir: DATA_DIR,
      }),
      {
        env: { CLAUDE_CODE_SUBAGENT_MODEL: S.WORKER_MODEL_ALIAS, CLAUDE_CODE_SUBAGENT_MODEL_FORCE: '1' },
        // The launcher's carrier is the native mTLS one, whose four transport values
        // live in the launcher's generated `--settings` payload. Nothing launcher-owned is injected into
        // the spawn env any more, so the caller's native ANTHROPIC_API_KEY must SURVIVE untouched —
        // deleting it here would strip caller auth that nothing replaces.
        deleteEnv: [],
        codexArgs: [],
        leadProxy: { alias: 'anthropic-oauth' },
        roleFile: null,
        nativeSubagents: '',
      },
    );
  });

  S.it('a codex native pick writes the role file and all 12 -c strings', () => {
    const plan = S.planSubagentLaunch({ kind: 'native', agent: 'codex', model: 'gpt-6-luna', effort: 'high', source: 'session' }, { dataDir: DATA_DIR });
    const rolePath = path.join(DATA_DIR, 'codex-subagent-roles', `${LUNA_HIGH_HASH}.toml`);
    assert.deepEqual(plan.env, {});
    assert.deepEqual(plan.deleteEnv, []);
    assert.equal(plan.leadProxy, null);
    assert.deepEqual(plan.roleFile, {
      path: rolePath,
      contents: 'model = "gpt-6-luna"\nmodel_reasoning_effort = "high"\n',
    });
    assert.deepEqual(plan.codexArgs, [
      '-c', `agents.default.description=${JSON.stringify(S.CODEX_BUILTIN_ROLE_DESCRIPTIONS.default)}`,
      '-c', `agents.default.config_file=${JSON.stringify(rolePath)}`,
      '-c', `agents.explorer.description=${JSON.stringify(S.CODEX_BUILTIN_ROLE_DESCRIPTIONS.explorer)}`,
      '-c', `agents.explorer.config_file=${JSON.stringify(rolePath)}`,
      '-c', `agents.worker.description=${JSON.stringify(S.CODEX_BUILTIN_ROLE_DESCRIPTIONS.worker)}`,
      '-c', `agents.worker.config_file=${JSON.stringify(rolePath)}`,
    ]);
    assert.equal(plan.codexArgs.length, 12);
    assert.equal(plan.nativeSubagents, '', 'a native Codex pick is NOT denied');
  });

  S.it('a codex native pick without effort writes only the model line', () => {
    const plan = S.planSubagentLaunch({ kind: 'native', agent: 'codex', model: 'gpt-6-luna', effort: '', source: 'session' }, { dataDir: DATA_DIR });
    const rolePath = path.join(DATA_DIR, 'codex-subagent-roles', `${LUNA_NO_EFFORT_HASH}.toml`);
    assert.deepEqual(plan.roleFile, { path: rolePath, contents: 'model = "gpt-6-luna"\n' });
    assert.equal(plan.codexArgs.length, 12);
    assert.equal(plan.codexArgs[3], `agents.default.config_file=${JSON.stringify(rolePath)}`);
  });

  S.it('a codex routed pick uses the worker alias in the role file', () => {
    const plan = S.planSubagentLaunch({ kind: 'routed', agent: 'codex', model: 'gpt-6-luna', routeId: 'r1', alias: 'rt-luna', effort: 'high', source: 'session' }, {
      leadRoute: { alias: 'ctm-lead' }, dataDir: DATA_DIR,
    });
    const hash16 = require('crypto').createHash('sha256').update(`${S.WORKER_MODEL_ALIAS}\nhigh`).digest('hex').slice(0, 16);
    const rolePath = path.join(DATA_DIR, 'codex-subagent-roles', `${hash16}.toml`);
    assert.deepEqual(plan.roleFile, {
      path: rolePath,
      contents: `model = ${JSON.stringify(S.WORKER_MODEL_ALIAS)}\nmodel_reasoning_effort = "high"\n`,
    });
    assert.equal(plan.codexArgs.length, 12);
    assert.equal(plan.nativeSubagents, '', 'a routed Codex pick is served natively through the proxy, never denied');
  });

  S.it('a codex plan without dataDir is a programmer error', () => {
    assert.throws(
      () => S.planSubagentLaunch({ kind: 'native', agent: 'codex', model: 'gpt-6-luna', effort: '', source: 'session' }, {}),
      TypeError,
    );
    assert.throws(() => S.planSubagentLaunch({ kind: 'routed', agent: 'codex', model: 'm', routeId: 'r1', source: 'session' }, { leadRoute: { alias: 'x' } }), TypeError);
  });

  S.it('returns the same value for the same input', () => {
    const pick = { kind: 'native', agent: 'codex', model: 'gpt-6-luna', effort: 'high', source: 'session' };
    assert.deepEqual(S.planSubagentLaunch(pick, { dataDir: DATA_DIR }), S.planSubagentLaunch(pick, { dataDir: DATA_DIR }));
    const claudePick = { kind: 'routed', agent: 'claude', model: 'm', routeId: 'r1', alias: 'a', effort: '', source: 'default' };
    assert.deepEqual(S.planSubagentLaunch(claudePick, { leadRoute: null }), S.planSubagentLaunch(claudePick, { leadRoute: null }));
    const opencodePick = { kind: 'native', agent: 'opencode', model: 'moonshotai/kimi-k3', effort: '', source: 'default' };
    assert.deepEqual(S.planSubagentLaunch(opencodePick, { agent: 'opencode' }), S.planSubagentLaunch(opencodePick, { agent: 'opencode' }));
  });
});

S.describe('opencode lead: launch projection', () => {
  const config = (plan) => JSON.parse(plan.env.OPENCODE_CONFIG_CONTENT);

  S.it('a native pick names the pick on both built-in subagents, and carries nothing else', () => {
    const plan = S.planSubagentLaunch({ kind: 'native', agent: 'opencode', model: 'moonshotai/kimi-k3', effort: '', source: 'session' }, { agent: 'opencode' });
    assert.deepEqual(Object.keys(plan.env), ['OPENCODE_CONFIG_CONTENT'], 'inline runtime config is the only carrier');
    assert.deepEqual(config(plan), {
      agent: { general: { model: 'moonshotai/kimi-k3' }, explore: { model: 'moonshotai/kimi-k3' } },
    });
    assert.deepEqual(plan.deleteEnv, []);
    assert.deepEqual(plan.codexArgs, [], 'no argv: the model rides the env config');
    assert.equal(plan.leadProxy, null);
    assert.equal(plan.roleFile, null, 'CTM never writes OpenCode config or state');
  });

  S.it('keeps every other key of the launch env\'s OPENCODE_CONFIG_CONTENT', () => {
    const existing = JSON.stringify({
      theme: 'dark',
      agent: { general: { temperature: 0.2 }, build: { model: 'keep/me' } },
    });
    const plan = S.planSubagentLaunch({ kind: 'native', agent: 'opencode', model: 'moonshotai/kimi-k3', effort: '', source: 'default' },
      { agent: 'opencode', existingConfigContent: existing });
    assert.deepEqual(config(plan), {
      theme: 'dark',
      agent: {
        general: { temperature: 0.2, model: 'moonshotai/kimi-k3' },
        build: { model: 'keep/me' },
        explore: { model: 'moonshotai/kimi-k3' },
      },
    });
    assert.deepEqual(S.opencodeLaunchProjection({ pick: { kind: 'native', agent: 'opencode', model: 'm' }, existingConfigContent: existing }).applied,
      ['agent.general.model', 'agent.explore.model']);
  });

  S.it('an inherit pick emits nothing and never rewrites an existing config', () => {
    const existing = JSON.stringify({ theme: 'dark' });
    assert.deepEqual(S.opencodeLaunchProjection({ pick: { kind: 'inherit', agent: 'opencode' }, existingConfigContent: existing }),
      { env: {}, applied: [] });
    assert.deepEqual(S.planSubagentLaunch({ kind: 'inherit', agent: 'opencode', source: 'default' },
      { agent: 'opencode', existingConfigContent: existing }).env, {});
  });

  S.it('an unparseable existing config is replaced by {} and REPORTED, never silently dropped', () => {
    for (const bad of ['not json', '[]', '7', '"str"', 'null', '']) {
      const projection = S.opencodeLaunchProjection({ pick: { kind: 'native', agent: 'opencode', model: 'm' }, existingConfigContent: bad });
      const expected = { agent: { general: { model: 'm' }, explore: { model: 'm' } } };
      if (bad === '') {
        // An absent/empty value is not a discarded value: nothing was there to lose.
        assert.deepEqual(projection.applied, ['agent.general.model', 'agent.explore.model']);
      } else {
        assert.equal(projection.applied[0], 'existing_config_unparseable', `discarded ${JSON.stringify(bad)}`);
      }
      assert.deepEqual(JSON.parse(projection.env.OPENCODE_CONFIG_CONTENT), expected);
    }
  });

  S.it('none, unservable and routed picks add nothing (no silent fallback projection)', () => {
    // `nativeSubagents: ''` is the plan's launch fact: '' = native sub-agents known NOT denied, which
    // is what every non-denying plan reports, an OpenCode lead's included.
    const defaults = { env: {}, deleteEnv: [], codexArgs: [], leadProxy: null, roleFile: null, nativeSubagents: '' };
    assert.deepEqual(S.planSubagentLaunch({ kind: 'unservable', agent: 'opencode', reason: 'opencode_routed_requires_mcp' }, { agent: 'opencode' }), defaults);
    assert.deepEqual(S.planSubagentLaunch({ kind: 'routed', agent: 'opencode', model: 'deepseek-v4', routeId: 'r1', alias: 'a', source: 'session' }, { agent: 'opencode' }), defaults);
    assert.deepEqual(S.planSubagentLaunch(null, { agent: 'opencode' }), defaults);
    assert.deepEqual(S.opencodeLaunchProjection({}), { env: {}, applied: [] });
  });
});

// The PURE merge that gives an OpenCode LEAD the Memda MCP server inline. It is a SEPARATE
// projection from opencodeLaunchProjection because it is applied at a different moment (spawn time,
// after the pick) -- and CTM never writes ~/.config/opencode/*: the entry rides
// OPENCODE_CONFIG_CONTENT for this launch only.
S.describe('opencode lead: inline Memda MCP entry', () => {
  const MEMDA_MCP = Object.freeze({ command: '/n', args: ['/s.js'] });
  const entry = (content, memdaMcp = MEMDA_MCP) => S.opencodeMemdaMcpProjection({ existingConfigContent: content, memdaMcp });

  S.it('a fresh config writes exactly mcp.memda as a local stdio server and nothing else', () => {
    for (const empty of [undefined, null, '', '   ']) {
      assert.deepEqual(JSON.parse(entry(empty)), {
        mcp: { 'memda': { type: 'local', command: ['/n', '/s.js'], enabled: true } },
      }, `empty existing value ${JSON.stringify(empty)}`);
    }
  });

  S.it('a merge keeps every other key, and every OTHER server of an existing mcp map', () => {
    const existing = JSON.stringify({
      theme: 'dark',
      agent: { general: { model: 'zai/glm' } },
      mcp: { other: { type: 'local', command: ['/x'], enabled: false } },
    });
    assert.deepEqual(JSON.parse(entry(existing)), {
      theme: 'dark',
      agent: { general: { model: 'zai/glm' } },
      mcp: {
        other: { type: 'local', command: ['/x'], enabled: false },
        'memda': { type: 'local', command: ['/n', '/s.js'], enabled: true },
      },
    });
  });

  S.it('an unparseable existing config is replaced by {} and REPORTED to stderr, never silently dropped', () => {
    const chunks = [];
    const originalWrite = process.stderr.write;
    process.stderr.write = (chunk) => { chunks.push(String(chunk)); return true; };
    try {
      for (const bad of ['not json', '[]', '7', '"str"', 'null']) {
        assert.deepEqual(JSON.parse(entry(bad)), {
          mcp: { 'memda': { type: 'local', command: ['/n', '/s.js'], enabled: true } },
        }, `discarded ${JSON.stringify(bad)}`);
      }
      assert.equal(chunks.length, 5, 'each discarded value is reported exactly once');
      for (const chunk of chunks) assert.match(chunk, /existing_config_unparseable/);
    } finally {
      process.stderr.write = originalWrite;
    }
  });

  S.it('a null entry is a no-op: no memdaMcp means the caller keeps what it had', () => {
    assert.equal(S.opencodeMemdaMcpProjection({ existingConfigContent: '{"theme":"dark"}', memdaMcp: null }), null);
    assert.equal(S.opencodeMemdaMcpProjection({ existingConfigContent: '{"theme":"dark"}' }), null);
    assert.equal(S.opencodeMemdaMcpProjection({}), null);
  });

  S.it('the entry composes with the pick: both the pick models and the mcp entry live in ONE document', () => {
    const pick = S.planSubagentLaunch({ kind: 'native', agent: 'opencode', model: 'zai/glm', effort: '', source: 'session' }, { agent: 'opencode' });
    const merged = JSON.parse(S.opencodeMemdaMcpProjection({
      existingConfigContent: pick.env.OPENCODE_CONFIG_CONTENT, memdaMcp: MEMDA_MCP,
    }));
    assert.deepEqual(merged, {
      agent: { general: { model: 'zai/glm' }, explore: { model: 'zai/glm' } },
      mcp: { 'memda': { type: 'local', command: ['/n', '/s.js'], enabled: true } },
    });
  });
});

// The PURE merge that gives an OpenCode ROUTED lead its `ctm-lead` provider entry inside the ONE
// OPENCODE_CONFIG_CONTENT document the subagent pick and the Memda MCP server already ride.
S.describe('opencode lead: inline ctm-lead provider patch', () => {
  const { opencodeLeadProvider } = require('../../../lib/session-create/opencode-lead-provider');
  const MEMDA_MCP = Object.freeze({ command: '/n', args: ['/s.js'] });
  const configPatch = {
    provider: { 'ctm-lead': opencodeLeadProvider({ proxyPort: 3459, alias: 'pk', wireModelId: 'wire-1', display: 'Wire One', contextTokens: 200000, maxOutputTokens: 32000 }) },
    model: 'ctm-lead/lead',
  };

  S.it('one blob: provider[ctm-lead] + agent.general/explore (pick) + mcp[memda] together', () => {
    const pick = S.planSubagentLaunch({ kind: 'native', agent: 'opencode', model: 'zai/glm', effort: '', source: 'session' }, { agent: 'opencode' });
    const withMcp = S.opencodeMemdaMcpProjection({ existingConfigContent: pick.env.OPENCODE_CONFIG_CONTENT, memdaMcp: MEMDA_MCP });
    const merged = JSON.parse(S.opencodeLeadRouteProjection({ existingConfigContent: withMcp, configPatch }));
    assert.deepEqual(merged, {
      agent: { general: { model: 'zai/glm' }, explore: { model: 'zai/glm' } },
      mcp: { 'memda': { type: 'local', command: ['/n', '/s.js'], enabled: true } },
      provider: { 'ctm-lead': configPatch.provider['ctm-lead'] },
      model: 'ctm-lead/lead',
    });
  });

  S.it('deep-merges provider (keeps other providers and every other key) and sets the top-level model ref', () => {
    const existing = JSON.stringify({ provider: { openai: { npm: '@ai-sdk/openai' } }, theme: 'dark', model: 'old/ref' });
    const merged = JSON.parse(S.opencodeLeadRouteProjection({ existingConfigContent: existing, configPatch }));
    assert.deepEqual(Object.keys(merged.provider).sort(), ['ctm-lead', 'openai']);
    assert.equal(merged.provider.openai.npm, '@ai-sdk/openai');
    assert.equal(merged.provider['ctm-lead'].options.authToken, '{env:CTM_LEAD_TOKEN}');
    assert.equal(merged.theme, 'dark');
    assert.equal(merged.model, 'ctm-lead/lead');
  });

  S.it('the token string never appears in the blob: only {env:CTM_LEAD_TOKEN}', () => {
    const content = S.opencodeLeadRouteProjection({ existingConfigContent: '', configPatch });
    assert.equal(content.includes('{env:CTM_LEAD_TOKEN}'), true);
    assert.equal(content.includes('ctml_'), false, 'no literal lead token rides the config text');
    // the provider entry has exactly this shape
    assert.deepEqual(JSON.parse(content).provider['ctm-lead'], {
      npm: '@ai-sdk/anthropic', name: 'CTM lead route',
      options: { baseURL: 'http://127.0.0.1:3459/r/pk/v1', authToken: '{env:CTM_LEAD_TOKEN}' },
      models: { lead: { id: 'wire-1', name: 'Wire One', limit: { context: 200000, output: 32000 } } },
    });
  });

  S.it('limit is emitted only with BOTH context and output (OpenCode 1.19.5 refuses context alone)', () => {
    const contextOnly = opencodeLeadProvider({ proxyPort: 1, alias: 'a', wireModelId: 'w', display: 'W', contextTokens: 200000, maxOutputTokens: null });
    assert.equal(Object.hasOwn(contextOnly.models.lead, 'limit'), false);
    const neither = opencodeLeadProvider({ proxyPort: 1, alias: 'a', wireModelId: 'w', display: 'W' });
    assert.equal(Object.hasOwn(neither.models.lead, 'limit'), false);
  });

  S.it('a null patch is a no-op; an unparseable existing value is discarded and REPORTED', () => {
    assert.equal(S.opencodeLeadRouteProjection({ existingConfigContent: '{"theme":"dark"}', configPatch: null }), null);
    assert.equal(S.opencodeLeadRouteProjection({}), null);
    const chunks = [];
    const originalWrite = process.stderr.write;
    process.stderr.write = (chunk) => { chunks.push(String(chunk)); return true; };
    try {
      const merged = JSON.parse(S.opencodeLeadRouteProjection({ existingConfigContent: 'not json', configPatch }));
      assert.deepEqual(Object.keys(merged).sort(), ['model', 'provider']);
      assert.equal(chunks.length, 1);
      assert.match(chunks[0], /existing_config_unparseable/);
    } finally { process.stderr.write = originalWrite; }
  });
});

// The inline projection that adds the 1.x model carrier to a switch relaunch, and the resume-id reader the spawn
// path uses to decide whether there is a conversation to carrier.
S.describe('opencodeV1CarrierProjection / opencodeResumeSessionId', () => {
  S.it('the carrier URL is a file:// URL of a file that exists in the repo', () => {
    assert.ok(S.OPENCODE_V1_CARRIER_URL.startsWith('file://'));
    assert.ok(fs.existsSync(require('node:url').fileURLToPath(S.OPENCODE_V1_CARRIER_URL)));
  });

  S.it('keeps provider/mcp/agent/model and appends exactly one carrier entry', () => {
    const existing = JSON.stringify({ provider: { openai: {} }, mcp: { 'memda': {} }, agent: {}, model: 'ctm-lead/lead' });
    const merged = JSON.parse(S.opencodeV1CarrierProjection({ existingConfigContent: existing }));
    assert.deepEqual(Object.keys(merged).sort(), ['agent', 'mcp', 'model', 'plugin', 'provider']);
    assert.equal(merged.model, 'ctm-lead/lead');
    assert.deepEqual(merged.plugin, [S.OPENCODE_V1_CARRIER_URL]);
  });

  S.it('two calls leave exactly one carrier URL, and an existing entry survives', () => {
    const first = S.opencodeV1CarrierProjection({ existingConfigContent: JSON.stringify({ plugin: ['file:///other.js'] }) });
    const second = S.opencodeV1CarrierProjection({ existingConfigContent: first });
    assert.deepEqual(JSON.parse(second).plugin, ['file:///other.js', S.OPENCODE_V1_CARRIER_URL]);
  });

  S.it('an unparseable blob is replaced and reported', () => {
    const chunks = [];
    const originalWrite = process.stderr.write;
    process.stderr.write = (chunk) => { chunks.push(String(chunk)); return true; };
    try {
      const merged = JSON.parse(S.opencodeV1CarrierProjection({ existingConfigContent: 'not json' }));
      assert.deepEqual(merged, { plugin: [S.OPENCODE_V1_CARRIER_URL] });
      assert.equal(chunks.length, 1);
      assert.match(chunks[0], /existing_config_unparseable/);
    } finally { process.stderr.write = originalWrite; }
  });

  S.it('opencodeResumeSessionId reads --session / -s / --session= and answers \'\' otherwise', () => {
    assert.equal(S.opencodeResumeSessionId(['--session', 'ses_a']), 'ses_a');
    assert.equal(S.opencodeResumeSessionId(['-s', 'ses_a']), 'ses_a');
    assert.equal(S.opencodeResumeSessionId(['--session=ses_a']), 'ses_a');
    assert.equal(S.opencodeResumeSessionId(['--continue']), '');
    assert.equal(S.opencodeResumeSessionId([]), '');
  });
});