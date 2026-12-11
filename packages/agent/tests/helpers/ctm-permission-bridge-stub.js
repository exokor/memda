'use strict';

// CTM_PRIMARY_PORT_FROM_TEST: several tests hit chat.js's CTM
// permission bridge (tools/permission-checker.js -> fetch /api/permissions/check)
// as a side effect of exercising an unrelated tool call. chat.js's own `chat()`
// calls `configurePermissions({ ctmUrl: 'http://localhost:'+ctmPort() })` on every
// turn, and with no CTM_PORT set in the test env that defaults to the primary
// (3456). Previously that fetch silently round-tripped to whatever the developer's
// live primary CTM happened to return for a fabricated agent='memda' request --
// exactly the hermeticity gap the guard (packages/shared/network/external-network-guard.js)
// exists to catch. Once the guard refuses a test-context call to the primary,
// permission-checker.js's own catch block fails closed to a degraded 'ask' --
// and with channel:'ctm' and no opts.headless, chat.js builds its
// PermissionService with timeoutMs=WAIT_FOR_REPLY ("never auto-deny, wait for a
// human reply"), so that degraded 'ask' hangs the test forever waiting for a reply
// nobody will ever send. For tests that don't specifically want the ask/wait
// behavior, stubbing this endpoint to a deterministic decision keeps the
// permission check inside its normal `continue`/`allow` path instead.
//
// A bare {decision:'allow'} is not enough for decision:'allow': permission-
// checker.js's schema_version:2 path (coding/permission-service.js) deliberately
// refuses to let a CTM 'allow' silently override a matched project rule /
// mandatory local ask unless the response proves complete coverage of the
// submitted action plan (plan_hash, parser_revision, a coverage entry per action)
// -- see the "CTM permission plan or coverage mismatch" / "CTM cannot loosen a
// mandatory local ask" branches there. A tests-only fixture project rule (e.g.
// "npm *" -> allow, seeded by an earlier test sharing the same brain) can trigger
// exactly this: a bare-allow stub gets downgraded to 'ask' -> 'deny' under a
// file's default headlessPolicy ('reject'), silently dropping a mid-sequence
// tool_result and shifting later index-based assertions. Echoing the plan's
// coverage back is the CORRECT stub behavior (what a real permissive CTM does),
// not a workaround, so this helper always does it when decision === 'allow'.
//
// The hermetic Memda env sets the no-CTM switch MEMDA_CTM_API=0 and removes every
// inherited CTM address (tools/lib-test-env.js), so chat.js
// configures NO bridge unless the test names one. This helper therefore names an
// explicit CTM base URL (which wins over the switch in ctm-context-client
// resolveApiBaseUrl) on a reserved `.invalid` host that can never resolve, and answers
// every request to it: the permission paths with the stub decision, anything else the
// way an unreachable CTM does -- so no request leaves the process.
//
// Install from before() (never at module top level -- AGENTS.md test hygiene),
// restore from after(). Returns the restore function; call it unconditionally
// (it's a no-op-safe global.fetch reassignment) even if the test throws.
const STUB_CTM_BASE_URL = 'http://ctm-permission-bridge-stub.invalid';

function installCtmPermissionBridgeStub({ decision = 'allow' } = {}) {
  const originalFetch = global.fetch;
  const hadBaseUrl = Object.prototype.hasOwnProperty.call(process.env, 'CTM_API_BASE_URL');
  const priorBaseUrl = process.env.CTM_API_BASE_URL;
  process.env.CTM_API_BASE_URL = STUB_CTM_BASE_URL;

  global.fetch = async (url, init) => {
    const href = String(url && url.url ? url.url : url);
    if (href.includes('/api/permissions/check')) {
      let planFields = {};
      if (decision === 'allow') {
        try {
          const parsed = JSON.parse((init && init.body) || '{}');
          const plan = parsed.action_plan;
          if (plan && Array.isArray(plan.actions)) {
            planFields = {
              schema_version: 2,
              plan_hash: plan.planHash,
              parser_revision: plan.parserRevision,
              coverage: plan.actions.map((_, index) => ({ action_index: index, decision: 'allow' })),
            };
          }
        } catch { /* no body or unparsable -- fall through to a bare decision */ }
      }
      return { ok: true, json: async () => ({ decision, source: 'test-stub', class: decision, ...planFields }) };
    }
    if (href.includes('/api/permissions/memda-register')) {
      return { ok: true, json: async () => ({ rowId: 1 }) };
    }
    if (href.includes('/api/permissions/memda-record')) {
      return { ok: true, json: async () => ({ ok: true }) };
    }
    if (href.startsWith(STUB_CTM_BASE_URL)) {
      // Any other CTM route: behave like an unreachable CTM (fetch rejects), never the network.
      throw new TypeError(`fetch failed: ${href} (CTM permission bridge stub answers only /api/permissions/*)`);
    }
    if (originalFetch) return originalFetch(url, init);
    throw new Error(`Unexpected network request in hermetic test (CTM permission bridge stub): ${href}`);
  };

  return function restore() {
    global.fetch = originalFetch;
    if (hadBaseUrl) process.env.CTM_API_BASE_URL = priorBaseUrl;
    else delete process.env.CTM_API_BASE_URL;
  };
}

module.exports = { installCtmPermissionBridgeStub, STUB_CTM_BASE_URL };
