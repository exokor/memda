'use strict';

/*
 * The outbound
 * PRIVATE pull's source-custody contract.
 *
 * WHY THIS LIVES HERE. The host suite (tests/memory-sync.test.js) is at its file-size ratchet, so this
 * one cohesive case was EXTRACTED into a helper — the host file keeps one `require` plus one
 * registration call and shrinks; the case and its fixtures stay together. Registration is the host
 * file's job.
 *
 * WHAT IS ACTUALLY MEASURED. Everything is the REAL fixture the host file already builds: the member's
 * genuine owner proof (a real journal row through the real writer, a genuine seal out of the shared
 * binder, committed through the real store), the real `syncMemberConversationOnce` round driven over
 * the host file's in-memory CTM member/receiver stores, and the STORED bytes read back out of the
 * receiver. The credential is the only thing that varies, so the case proves exactly what the paired
 * dial admits and what an uncredentialled dial must NOT.
 */

/**
 * Register the private-pull custody contracts on the caller's `test` object.
 *
 * Every seam below is the HOST file's own real fixture (`test`/`assert`, its member/receiver constants
 * and store builders, and the production round it drives), passed in rather than re-created here — so
 * the case runs inside the host file's existing fixture lifetime (its `before`/`after` store cleanup
 * and its per-case memory-sync state reset) exactly as it did before the move.
 */
function registerMemorySyncCustodyContracts({
  test,
  assert,
  HUB,
  M1,
  makeCtmStore,
  commitGenuineOwnerProof,
  CUSTODY_KEY,
  commitCtmItem,
  ctmItem,
  makeFetch,
  ctmRowCount,
  syncMemberConversationOnce,
}) {
  // The outbound PRIVATE pull admits a member's stored source authority ONLY when the dial really carried
  // a non-empty bearer peer credential. The context comes from the configured member identity plus that
  // credential — never from the member's reply JSON, an entry's origin or a clock origin. No credential
  // means TEXT ONLY: the page still replicates, and nothing it carries becomes attested authority.

  test('the private pull admits member custody only when the dial carried an actual peer credential', async () => {
    const memberCtm = makeCtmStore(M1);
    commitGenuineOwnerProof(memberCtm);
    const expected = memberCtm.prepare('SELECT authority_json FROM conversation_text_items_v2 WHERE stable_key = ?')
      .get(CUSTODY_KEY).authority_json;
    assert.equal(JSON.parse(expected).state, 'proved', 'the fixture really holds an owner proof');

    // 1. A real credential on the dial: the member's stored fact is attested and admitted verbatim.
    const hubWith = makeCtmStore(HUB);
    commitCtmItem(hubWith, ctmItem({ sessionId: 'sess-hub', turnId: 't1', positionKey: '0001', text: 'hub line' }), 'js:session:sess-hub');
    const withCredential = makeFetch(new Map(), { conversation: new Map([['http://member-1.test', memberCtm]]) });
    const admitted = await syncMemberConversationOnce({ instanceId: M1, urls: ['http://member-1.test'] }, {
      db: hubWith, fetchImpl: withCredential.fetchImpl, env: {},
      peerHeadersFor: () => ({ Authorization: 'Bearer ctmpool1_fixture', 'X-CTM-Sync-Peer': HUB }),
    });
    assert.equal(admitted.state, 'synced');
    assert.equal(admitted.pulled, 2);
    assert.equal(
      hubWith.prepare('SELECT authority_json FROM conversation_text_items_v2 WHERE stable_key = ?').get(CUSTODY_KEY).authority_json,
      expected, 'the EXACT stored document was admitted through the credentialled dial',
    );
    // The push body carries the page's own negotiation flag (the member re-validates everything).
    const push = withCredential.calls.find((call) => call.path === '/api/sync/conversation/v2/apply');
    assert.ok(push, 'the hub pushed its own page');
    assert.equal(push.body.origin_schema, 1);
    assert.equal(push.body.sourceInstanceId, HUB);

    // 2. No paired credential: the text still replicates, and no authority is admitted.
    const hubWithout = makeCtmStore(HUB);
    const withoutCredential = makeFetch(new Map(), { conversation: new Map([['http://member-1.test', memberCtm]]) });
    const textOnly = await syncMemberConversationOnce({ instanceId: M1, urls: ['http://member-1.test'] }, {
      db: hubWithout, fetchImpl: withoutCredential.fetchImpl, env: {}, peerHeadersFor: () => ({}),
    });
    assert.equal(textOnly.state, 'synced');
    assert.equal(ctmRowCount(hubWithout), 2, 'the member text still replicated');
    assert.equal(
      hubWithout.prepare('SELECT authority_json FROM conversation_text_items_v2 WHERE stable_key = ?').get(CUSTODY_KEY).authority_json,
      '', 'no paired credential: text only, no admitted authority',
    );
  });
}

module.exports = { registerMemorySyncCustodyContracts };
