'use strict';

// The SOURCE-AUTHORITY
// response contracts of GET /api/agent-memory/scope, extracted here so init/02.js stays inside the
// per-file cap (its own normal cohesive section, not a minification of an existing test).
//
// Registered by init/02.js through registerSourceAuthorityContracts(context); `context` carries the
// shared fixtures that already live in the entry (`S`, and the response recorder), exactly like
// parts/02-delivery-contracts.js. The tests drive the PRODUCTION route through its existing deps seam
// — the `resolveSourceBoundAuthority` read-pool function — never a copy of the route.

const assert = require('node:assert/strict');
const test = require('node:test');

function registerSourceAuthorityContracts({ S, presponseRecorder }) {
  // The resolver entry shape lib/agent-memory-source-scope.js#resolveSourceBoundAuthority returns: a
  // PROVED canonical entry carries the origin row id and the recomputed binding revision.
  const provedEntry = (over = {}) => ({
    state: 'proved', basis: 'journal', actor: 'owner', source: 'owner_ui',
    revision: 'd'.repeat(64), origin_id: 'origin-1', binding_revision: 'b'.repeat(64), ...over,
  });

  test('source authority carries resolver origin_id/binding_revision; unknown clears both', async () => {
    const session = presponseRecorder.claudeSession({ id: 'sess-root', sessionToken: 'prov-root' });
    let entry = null;
    S.agentMemoryApi.configure({ clock: presponseRecorder.fakeClock(), getSession: () => session, findLiveSessionByAnyId: () => session, resolveSourceBoundAuthority: async () => entry });
    await presponseRecorder.withRuntimeToken('tok', async () => {
      const scope = async () => {
        const req = presponseRecorder.request('GET');
        req.headers = S.bearer('tok');
        const res = presponseRecorder.responseRecorder();
        S.agentMemoryApi.handleScope(req, res, new URL(`http://localhost/api/agent-memory/scope?agent_session_id=sess-root&source_key=key-1&source_revision=${'a'.repeat(64)}`));
        await res.ended;
        return JSON.parse(res.body).source_authority;
      };
      entry = provedEntry();
      const ok = await scope();
      assert.deepEqual([ok.origin_id, ok.binding_revision], ['origin-1', 'b'.repeat(64)]);
      // A malformed resolver value is re-bounded at this seam: a non-string id and a non-sha revision
      // degrade to null rather than putting an unproven string on the wire, and no path/token can ride.
      entry = provedEntry({ origin_id: 7, binding_revision: 'd'.repeat(63) });
      const forged = await scope();
      assert.deepEqual([forged.origin_id, forged.binding_revision], [null, null]);
      // An unknown authority proves no origin at all — both fields are present and null, never omitted.
      entry = { state: 'unknown', reason: 'source_unknown' };
      const unknown = await scope();
      assert.deepEqual([unknown.state, unknown.origin_id, unknown.binding_revision], ['unknown', null, null]);
      assert.equal(JSON.stringify(unknown).includes('origin-1'), false, 'an unknown answer names no origin');
      // The legacy provider-key path computes no canonical axes, so they stay null instead of guessing.
      entry = provedEntry({ origin_id: undefined, binding_revision: undefined });
      const legacy = await scope();
      assert.deepEqual([legacy.state, legacy.origin_id, legacy.binding_revision], ['proved', null, null]);
      // The pre-existing source_scope fields and the top-level identity are unchanged.
      assert.deepEqual([legacy.source_key, legacy.source_revision, legacy.actor, legacy.source, legacy.authority_revision],
        ['key-1', 'a'.repeat(64), 'owner', 'owner_ui', 'd'.repeat(64)]);
      // `paired_journal` is the OTHER basis the ONE resolver may produce (a paired-service
      // receipt admitted the stored snapshot). It is proof exactly like `journal`, and it carries the
      // same canonical axes — the resolver chose the basis, never the request.
      entry = provedEntry({ basis: 'paired_journal', origin_id: 'origin-paired', binding_revision: 'c'.repeat(64) });
      const paired = await scope();
      assert.deepEqual([paired.state, paired.origin_id, paired.binding_revision, paired.actor, paired.source],
        ['proved', 'origin-paired', 'c'.repeat(64), 'owner', 'owner_ui']);
      // Any OTHER basis (a wire-forged one, a coverage-style label, an absent one) is not proof here.
      for (const basis of ['coverage', 'paired', 'journal ', '', null, undefined]) {
        entry = provedEntry({ basis });
        const refused = await scope();
        assert.deepEqual([refused.state, refused.origin_id, refused.binding_revision], ['unknown', null, null],
          `basis ${JSON.stringify(basis)} must not be proof`);
      }
    });
  });
}

module.exports = { registerSourceAuthorityContracts };
