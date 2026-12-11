'use strict';
const S = require('../state');
const pmakeRows = require('../parts/01-make-rows');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const SELF = 'self-0001';
const FIXED_URL = 'http://directory.example.test:3456';



// Acceptance test (multiple hubs, roles and efficient data):
//
// WHY AN INTEGRATION TEST: every case drives the PRODUCTION service (lib/population-directory.js) and
// the production handlers (lib/api/population-directory.js, lib/api/machine-directory-pairing.js) with
// an injected in-memory machine-row table, an injected pool store and a recording transport. Nothing
// here re-implements the policy it checks, and no case reads a real pool file or opens a socket.
//
// The load-bearing fact this file exists for is the LINEARITY BOUND: the join body and the
// membership announcement keep a CONSTANT row count and a constant encoded size as N grows, and a pair
// reaches at most two recipients (primary + optional standby) regardless of N.

{ const __split_t = require('node:test'); S.test = __split_t.test; S.beforeEach = __split_t.beforeEach; }



S.directory = require('../../../lib/population-directory');
S.directoryApi = require('../../../lib/api/population-directory');
S.pairingApi = require('../../../lib/api/machine-directory-pairing');
S.machinePoolApi = require('../../../lib/api/machine-pool');
S.contract = require('../../../lib/population-contract');




S.beforeEach(() => {
  S.directory._resetForTests();
  S.directoryApi._resetForTests();
});

// ------------------------------------------------------------------------------------------------
// The bound does not move with N.
// ------------------------------------------------------------------------------------------------

S.test('REGRESSION: the machines table has NO self row, so the SOURCE must come from the own entry', () => {
  const ids = pmakeRows.fixedIds(4);
  // The REAL db shape: every row is a PEER; nothing here is this machine.
  const rows = ids.map((instanceId) => ({ instanceId, urls: [FIXED_URL], enabled: 1 }));
  assert.equal(rows.some((row) => row.instanceId === SELF), false, 'the fixture must NOT contain a self row');
  S.directory.configure({
    configuration: () => ({ configured: false, revision: 0, assignment: null, updatedAt: 0 }),
    listRows: () => rows,
    selfInstanceId: () => SELF,
    // No selfMember seam and no self row: the source has NO dial URL, so the join refuses by name
    // instead of handing over a membership set that omits the source (the pre-fix bug produced []).
  });
  const refused = S.directory.buildJoinMembers({ newTarget: { instanceId: 'new-box', urls: [FIXED_URL] }, rows, isPoolMember: () => true });
  assert.equal(refused.ok, false);
  assert.equal(refused.code, 'population_setup_required');
  assert.equal(refused.reason, 'source_unreachable');
  assert.deepEqual(refused.members, [], 'nothing is handed over when the source cannot be dialled back');

  // With the own-roster entry supplied (the production seam: lib/api/machine-pool.js selfUrls()), the
  // SOURCE leads the set — and the target's own filter can no longer empty it.
  S.directory.configure({ selfMember: () => ({ instanceId: SELF, urls: ['http://self.example.test:3456'] }) });
  const built = S.directory.buildJoinMembers({ newTarget: { instanceId: 'new-box', urls: [FIXED_URL] }, rows, isPoolMember: () => true });
  assert.equal(built.ok, true);
  assert.deepEqual(built.members.map((member) => member.instanceId), [SELF, 'new-box']);
  assert.equal(built.members[0].urls[0], 'http://self.example.test:3456');
});

S.test('An unconfigured join carries only source + the joined machine — never a roster', () => {
  const rows = pmakeRows.fixedIds(100).map((instanceId) => ({ instanceId, urls: [FIXED_URL], enabled: 1 }));
  S.directory.configure({ configuration: () => ({ configured: false, revision: 0, assignment: null, updatedAt: 0 }), selfInstanceId: () => SELF, listRows: () => rows });
  const built = S.directory.buildJoinMembers({
    selfMember: { instanceId: SELF, urls: ['http://self.example.test:3456'] },
    newTarget: { instanceId: 'new-box', urls: ['http://newbox.example.test:3456'] },
    rows,
    isPoolMember: () => true,
  });
  assert.deepEqual(built.members.map((member) => member.instanceId), [SELF, 'new-box']);
  assert.equal(built.configured, false);
  assert.ok(built.members.length <= S.directory.MAX_JOIN_MEMBERS_UNCONFIGURED);
});

S.test('With a pinned assignment the join is self + target + at most the two roots, never N rows', () => {
  const ids = pmakeRows.fixedIds(100);
  const rows = ids.map((instanceId) => ({ instanceId, urls: [FIXED_URL], enabled: 1 }));
  // No self row — the own entry is supplied explicitly, exactly as production does it.
  S.directory.configure({
    configuration: () => ({ configured: true, revision: 1, assignment: pmakeRows.assignmentOf([ids[0], ids[1]]), updatedAt: 1 }),
    listRows: () => rows,
    selfInstanceId: () => SELF,
  });
  const built = S.directory.buildJoinMembers({
    selfMember: { instanceId: SELF, urls: ['http://self.example.test:3456'] },
    newTarget: { instanceId: 'new-box', urls: ['http://newbox.example.test:3456'] },
    rows,
    isPoolMember: () => true,
  });
  assert.deepEqual(built.members.map((member) => member.instanceId), [SELF, 'new-box', ids[0], ids[1]]);
  assert.equal(built.members.length, S.directory.MAX_JOIN_MEMBERS);
  assert.equal(built.configured, true);
  assert.equal(built.complete, true);
});

S.test('A configured root with no verified row here is NAMED, never silently dropped', () => {
  const ids = pmakeRows.fixedIds(3);
  const rows = [{ instanceId: ids[0], urls: [FIXED_URL], enabled: 1 }]; // ids[1] is configured but HAS NO row
  S.directory.configure({
    configuration: () => ({ configured: true, revision: 1, assignment: pmakeRows.assignmentOf([ids[0], ids[1]]), updatedAt: 1 }),
    listRows: () => rows,
    selfInstanceId: () => SELF,
  });
  const built = S.directory.buildJoinMembers({
    selfMember: { instanceId: SELF, urls: ['http://self.example.test:3456'] },
    newTarget: { instanceId: 'new-box', urls: [FIXED_URL] },
    rows,
    isPoolMember: () => true,
  });
  assert.equal(built.ok, true);
  assert.equal(built.configured, true, 'it IS configured…');
  assert.equal(built.complete, false, '…but the membership it can send is not the complete configured one');
  assert.deepEqual(built.missingRoots, [ids[1]], 'the unverifiable root is reported, not dropped in silence');
  assert.ok(built.members.length <= S.directory.MAX_JOIN_MEMBERS);
});

S.test('A fixed-width announcement keeps a CONSTANT encoded size for N=1,2,3,10,100', () => {
  const sizes = [];
  for (const count of [1, 2, 3, 10, 100]) {
    S.directory._resetForTests();
    const ids = pmakeRows.fixedIds(count);
    S.directory.configure({
      configuration: () => ({ configured: true, revision: 1, assignment: pmakeRows.assignmentOf([ids[0]]), updatedAt: 1 }),
      listRows: () => ids.map((instanceId) => ({ instanceId, urls: [FIXED_URL], enabled: 1 })),
      isPoolMember: () => true,
      selfInstanceId: () => ids[0],
    });
    const payload = S.directory.buildAnnouncement({
      assignment: pmakeRows.assignmentOf([ids[0]]),
      targetInstanceId: ids[0],
      member: { instanceId: 'machine-9999', urls: [FIXED_URL], displayName: 'fixed' },
    });
    const size = Buffer.byteLength(JSON.stringify(payload), 'utf8');
    sizes.push(size);
    assert.ok(size <= S.directory.MEMBER_BODY_LIMIT_BYTES, `the announcement stays under 8 KiB at N=${count}`);
    assert.equal(Object.keys(payload).sort().join(','), 'assignmentDigest,member,targetInstanceId,v');
    assert.equal(Object.keys(payload.member).sort().join(','), 'displayName,instanceId,urls');
  }
  assert.equal(new Set(sizes).size, 1, `the encoded announcement is constant for every N (sizes=${sizes.join(',')})`);
});

S.test('A primary dials ONLY its standby — at most two recipients, never N', async () => {
  const ids = pmakeRows.fixedIds(10);
  const transport = pmakeRows.makeTransport();
  S.directory.configure({
    configuration: () => ({ configured: true, revision: 1, assignment: pmakeRows.assignmentOf([ids[0], ids[1]]), updatedAt: 1 }),
    listRows: () => ids.map((instanceId) => ({ instanceId, urls: [FIXED_URL], enabled: 1 })),
    isPoolMember: () => true,
    selfInstanceId: () => ids[0],
    fetchImpl: transport.fetchImpl,
  });
  const result = await S.directory.announceMembership({ member: { instanceId: 'new-box', urls: ['http://newbox.example.test:3456'], displayName: 'new' }, headers: {} });
  assert.equal(result.state, 'ok');
  assert.equal(transport.calls.length, 1, 'a primary dials only its standby');
  assert.equal(transport.calls[0].url, `${FIXED_URL}/api/pool/directory/member`);
  assert.equal(transport.calls[0].method, 'POST');
  assert.equal(transport.calls[0].redirect, 'error', 'a 3xx is a refusal, never a hop');
});

S.test('An unconfigured population sends ZERO announcements and names setup_required', async () => {
  const transport = pmakeRows.makeTransport();
  S.directory.configure({ configuration: () => ({ configured: false, revision: 0, assignment: null, updatedAt: 0 }), fetchImpl: transport.fetchImpl });
  const result = await S.directory.announceMembership({ member: { instanceId: 'new-box', urls: [FIXED_URL] }, headers: {} });
  assert.deepEqual(result, { state: 'setup_required', code: 'population_setup_required', sent: 0 });
  assert.equal(transport.calls.length, 0, 'nothing is dialled when nothing is pinned');
});

S.test('A leaf makes exactly ONE announcement, to the pinned primary only', async () => {
  const transport = pmakeRows.makeTransport();
  S.directory.configure({
    configuration: () => ({ configured: true, revision: 1, assignment: pmakeRows.assignmentOf(['root-0001', 'root-0002']), updatedAt: 1 }),
    listRows: () => [
      { instanceId: 'root-0001', urls: ['http://directory.example.test:3456'], enabled: 1 },
      { instanceId: 'root-0002', urls: ['http://standby.example.test:3456'], enabled: 1 },
    ],
    isPoolMember: () => true,
    selfInstanceId: () => 'leaf-0001',
    fetchImpl: transport.fetchImpl,
  });
  await S.directory.announceMembership({ member: { instanceId: 'leaf-0002', urls: [FIXED_URL] }, headers: {} });
  assert.equal(transport.calls.length, 1, 'a leaf never fans out');
  assert.equal(transport.calls[0].url, 'http://directory.example.test:3456/api/pool/directory/member');
});

S.test('An unknown source, a bad protocol, a wrong target and a mismatched digest are refused by NAME', () => {
  const { assignment } = pmakeRows.configuredReceiver({ members: [SELF, 'source-0001'] });
  const digest = S.contract.assignmentDigest(assignment);
  const base = {
    v: 1,
    targetInstanceId: SELF,
    assignmentDigest: digest,
    member: { instanceId: 'member-0001', urls: [FIXED_URL] },
  };
  // The happy shape validates, so the refusals below are not an artefact of a broken fixture.
  const ok = S.directory.validateMemberUpsert({ body: base, peerInstanceId: 'source-0001', isPoolMember: () => true });
  assert.equal(ok.member.instanceId, 'member-0001');
  assert.equal(ok.role, 'primary');

  pmakeRows.assertRefusal(() => S.directory.validateMemberUpsert({ body: base, peerInstanceId: '', isPoolMember: () => true }), 'directory_peer_required');
  pmakeRows.assertRefusal(() => S.directory.validateMemberUpsert({ body: { ...base, v: 2 }, peerInstanceId: 'source-0001', isPoolMember: () => true }), 'directory_protocol_invalid');
  pmakeRows.assertRefusal(() => S.directory.validateMemberUpsert({ body: { ...base, targetInstanceId: 'someone-else' }, peerInstanceId: 'source-0001', isPoolMember: () => true }), 'directory_target_mismatch');
  pmakeRows.assertRefusal(() => S.directory.validateMemberUpsert({ body: { ...base, assignmentDigest: 'deadbeef' }, peerInstanceId: 'source-0001', isPoolMember: () => true }), 'directory_assignment_mismatch');
  pmakeRows.assertRefusal(() => S.directory.validateMemberUpsert({ body: base, peerInstanceId: 'stranger-1', isPoolMember: () => true }), 'directory_source_unknown');
  pmakeRows.assertRefusal(() => S.directory.validateMemberUpsert({ body: base, peerInstanceId: 'source-0001', isPoolMember: () => false }), 'directory_source_unknown');
  pmakeRows.assertRefusal(() => S.directory.validateMemberUpsert({ body: { ...base, member: { instanceId: 'bad id', urls: [FIXED_URL] } }, peerInstanceId: 'source-0001', isPoolMember: () => true }), 'directory_member_invalid');
  pmakeRows.assertRefusal(() => S.directory.validateMemberUpsert({ body: { ...base, member: { instanceId: SELF, urls: [FIXED_URL] } }, peerInstanceId: 'source-0001', isPoolMember: () => true }), 'directory_member_invalid');
});

S.test('An unconfigured receiver answers setup_required and a non-root answers role_unavailable', () => {
  S.directory.configure({ configuration: () => ({ configured: false, revision: 0, assignment: null, updatedAt: 0 }) });
  pmakeRows.assertRefusal(() => S.directory.requireReceiverRole(), 'population_setup_required');
  S.directory.configure({
    configuration: () => ({ configured: true, revision: 1, assignment: pmakeRows.assignmentOf(['root-0001']), updatedAt: 1 }),
    selfInstanceId: () => 'leaf-0001',
  });
  pmakeRows.assertRefusal(() => S.directory.requireReceiverRole(), 'directory_role_unavailable');
});

S.test('A standby accepts ONLY the pinned primary, so no root-to-root loop is possible', () => {
  const ids = pmakeRows.fixedIds(6);
  const { assignment } = pmakeRows.configuredReceiver({ role: 'standby', members: [SELF, ids[0], 'source-0001'] });
  const body = {
    v: 1,
    targetInstanceId: SELF,
    assignmentDigest: S.contract.assignmentDigest(assignment),
    member: { instanceId: 'member-0001', urls: [FIXED_URL] },
  };
  const fromPrimary = S.directory.validateMemberUpsert({ body, peerInstanceId: ids[0], isPoolMember: () => true });
  assert.equal(fromPrimary.role, 'standby');
  pmakeRows.assertRefusal(() => S.directory.validateMemberUpsert({ body, peerInstanceId: 'source-0001', isPoolMember: () => true }), 'directory_source_not_primary');
});

S.test('A replay of the exact same row applies nothing (no version bump, no registry notify)', async () => {
  const db = pmakeRows.makeRows([{ instanceId: 'member-0001', displayName: 'box', url: FIXED_URL, urls: [FIXED_URL], enabled: 1 }]);
  const pool = pmakeRows.makePool({ members: [SELF, 'member-0001'] });
  // `applyMemberUpsert` reads the row it is about to compare through the directory's own `listRows`
  // seam (the same owner read production wires to `db.listMachineRows()`), NOT through its `db`
  // argument. A fixture that passes `db` and never wires `listRows` therefore has NO "before" row,
  // reads a material change against an empty cache and can never exercise the replay path.
  S.directory.configure({
    listRows: () => db.rows,
    isPoolMember: (id) => pool.isMember(id),
    selfInstanceId: () => SELF,
  });
  let notified = 0;
  const first = await S.directory.applyMemberUpsert({
    member: { instanceId: 'member-0001', urls: [FIXED_URL], displayName: 'box' },
    db, pool, noteRegistryChanged: () => { notified += 1; },
  });
  const versionAfterFirst = pool.rosterVersion().revision;
  const second = await S.directory.applyMemberUpsert({
    member: { instanceId: 'member-0001', urls: [FIXED_URL], displayName: 'box' },
    db, pool, noteRegistryChanged: () => { notified += 1; },
  });
  assert.deepEqual(first, { applied: false, replayed: true }, 'the fixture row already matched');
  assert.equal(second.replayed, true);
  assert.equal(pool.rosterVersion().revision, versionAfterFirst, 'a replay never bumps the roster version');
  assert.equal(notified, 0, 'a replay notifies nobody');
});

S.test('A material change upserts ONE closed row and never carries owner/role/trust fields', async () => {
  const db = pmakeRows.makeRows([{ instanceId: 'member-0001', displayName: 'old', url: 'http://oldmember.example.test:3456', urls: ['http://oldmember.example.test:3456'], enabled: 1 }]);
  const pool = pmakeRows.makePool({ members: [SELF] });
  // Same seam as the replay case above: without the cached row the "before" is empty and the comparison
  // under test never happens, so the material verdict would be true for the wrong reason.
  S.directory.configure({ listRows: () => db.rows, isPoolMember: (id) => pool.isMember(id), selfInstanceId: () => SELF });
  let notified = 0;
  const result = await S.directory.applyMemberUpsert({
    member: { instanceId: 'member-0001', urls: [FIXED_URL], displayName: 'new' },
    db, pool,
    noteRegistryChanged: () => { notified += 1; },
  });
  assert.deepEqual(result, { applied: true, replayed: false });
  assert.equal(notified, 1);
  const stored = db.rows[0];
  assert.equal(stored.displayName, 'new');
  assert.equal(stored.url, FIXED_URL);
  assert.equal(stored.enabled, 1, 'enabled is untouched by a directory announce');
  assert.equal(stored.memdaUrl, undefined, 'no memdaUrl field can ride in');
  assert.equal(pool.isMember('member-0001'), true);
});

// ------------------------------------------------------------------------------------------------
// The paged, demand-only read.
// ------------------------------------------------------------------------------------------------

S.test('The page is keyset-ordered and cursor-stable, and limit is the ORIGINAL decimal 1..50', () => {
  const ids = pmakeRows.fixedIds(5);
  S.directory.configure({
    configuration: () => ({ configured: true, revision: 1, assignment: pmakeRows.assignmentOf(['root-0001']), updatedAt: 1 }),
    listRows: () => ids.map((instanceId) => ({ instanceId, urls: [FIXED_URL], enabled: 1 })),
    isPoolMember: () => true,
    selfInstanceId: () => 'root-0001',
    selfMember: () => ({ instanceId: 'root-0001', urls: ['http://self.example.test:3456'] }),
  });
  const first = S.directory.localPage({ limit: 2, after: '', instanceId: '' });
  assert.deepEqual(first.rows.map((row) => row.instanceId), [ids[0], ids[1]]);
  assert.equal(first.nextCursor, ids[1]);
  const second = S.directory.localPage({ limit: 2, after: first.nextCursor, instanceId: '' });
  assert.deepEqual(second.rows.map((row) => row.instanceId), [ids[2], ids[3]]);
  // THIS machine is in its own directory through the own-roster entry — last, and with its real
  // dial list — even though the machines table has no self row.
  const last = S.directory.localPage({ limit: 50, after: '', instanceId: '' });
  assert.equal(last.rows[last.rows.length - 1].instanceId, 'root-0001');
  assert.deepEqual(last.rows[last.rows.length - 1].urls, ['http://self.example.test:3456']);
  assert.equal(last.nextCursor, '', 'a short page is the last page and carries no cursor');
  assert.equal(S.directory.parseLimit(undefined), S.directory.DIRECTORY_PAGE_DEFAULT);
  assert.equal(S.directory.parseLimit('1'), 1);
  assert.equal(S.directory.parseLimit('50'), 50);
  for (const bad of ['0', '51', '1.5', '-1', '007', 'abc', ' ']) {
    assert.throws(() => S.directory.parseLimit(bad), (error) => error.code === 'directory_query_invalid', `limit ${JSON.stringify(bad)} is refused`);
  }
});

S.test('A full-window page is measured and shrunk to fit, with no stranded or repeated row', () => {
  // Every URL must be a VALID bounded address (21 + 1 + 900 = 922 chars, under MAX_URL_LENGTH =
  // 1000). A URL of 980+ padding is DROPPED by normalizeMemberUrls — "a truncated URL is a different
  // machine" — which leaves every row with no URLs at all, shrinks the page to a few hundred bytes
  // and turns this into a test of nothing.
  const padded = (letter) => `${FIXED_URL}/${letter.repeat(900)}`;
  const rows = pmakeRows.fixedIds(50).map((instanceId) => ({
    instanceId,
    displayName: `long-name-${'n'.repeat(180)}`,
    urls: [padded('u'), padded('v'), padded('w')],
    enabled: 1,
  }));
  S.directory.configure({
    configuration: () => ({ configured: true, revision: 1, assignment: pmakeRows.assignmentOf(['root-0001']), updatedAt: 1 }),
    listRows: () => rows,
    isPoolMember: () => true,
    selfInstanceId: () => 'root-0001',
    selfMember: () => ({ instanceId: 'root-0001', urls: [FIXED_URL] }),
  });
  assert.equal(rows[0].urls.length, S.directory.MAX_MEMBER_URLS, 'the fixture rows really carry the full bounded URL list');
  for (const row of rows) {
    for (const url of row.urls) assert.ok(url.length <= S.directory.MAX_URL_LENGTH, `fixture URL stays inside the bound: ${url.length}`);
  }
  const page = S.directory.localPage({ limit: S.directory.DIRECTORY_PAGE_MAX, after: '', instanceId: '' });
  // The 50-row window would encode to well over 100 KiB, far above the 48 KiB row budget; the fitted page is
  // under the budget and its cursor names the LAST ROW IT ACTUALLY RETURNED.
  assert.ok(page.rows.length < S.directory.DIRECTORY_PAGE_MAX, 'the window was shrunk to fit the byte budget');
  assert.ok(page.rows.length >= 1);
  assert.ok(Buffer.byteLength(JSON.stringify(page.rows), 'utf8') <= S.directory.DIRECTORY_PAGE_BYTE_LIMIT);
  // The WHOLE encoded page — cursor included, and with the envelope's own fields over it — is what has
  // to fit the transport's response cap, and the row budget is deliberately below that cap.
  assert.ok(S.directory.DIRECTORY_PAGE_BYTE_LIMIT < S.directory.DIRECTORY_RESPONSE_LIMIT_BYTES, 'the row budget leaves the envelope room');
  assert.ok(
    Buffer.byteLength(JSON.stringify({ ok: true, members: page.rows, nextCursor: page.nextCursor }), 'utf8') <= S.directory.DIRECTORY_RESPONSE_LIMIT_BYTES,
    'the whole page fits the response cap',
  );
  assert.equal(page.nextCursor, page.rows[page.rows.length - 1].instanceId, 'the cursor is the last EMITTED row');
  // Resuming from that cursor returns the NEXT row — nothing is stranded between the two pages.
  const next = S.directory.localPage({ limit: S.directory.DIRECTORY_PAGE_MAX, after: page.nextCursor, instanceId: '' });
  assert.equal(next.rows[0].instanceId, rows[page.rows.length].instanceId, 'no row is skipped or repeated');
  // …and the walk EXHAUSTS the directory: every machine id is served exactly once, self last, and the
  // walk ends on a short page with no cursor.
  const walked = [];
  let cursor = '';
  for (let step = 0; step < S.directory.DIRECTORY_PAGE_MAX; step += 1) {
    const current = S.directory.localPage({ limit: S.directory.DIRECTORY_PAGE_MAX, after: cursor, instanceId: '' });
    assert.ok(Buffer.byteLength(JSON.stringify(current.rows), 'utf8') <= S.directory.DIRECTORY_PAGE_BYTE_LIMIT);
    walked.push(...current.rows.map((row) => row.instanceId));
    cursor = current.nextCursor;
    if (!cursor) break;
  }
  assert.equal(cursor, '', 'the walk ended on a short page — no row was stranded between two pages');
  assert.deepEqual(walked, [...pmakeRows.fixedIds(50), 'root-0001'], 'every row is served exactly once, self last');
});

S.test('The ETag is per PAGE — a different limit/cursor/filter is never a false 304', () => {
  const assignment = pmakeRows.assignmentOf(['root-0001']);
  const roster = { revision: 4, updatedAt: 10 };
  const page1 = S.directory.directoryEtag(assignment, roster, { limit: 25, after: '', instanceId: '' });
  const page2 = S.directory.directoryEtag(assignment, roster, { limit: 25, after: 'machine-0024', instanceId: '' });
  const other = S.directory.directoryEtag(assignment, roster, { limit: 50, after: '', instanceId: '' });
  const one = S.directory.directoryEtag(assignment, roster, { limit: 25, after: '', instanceId: 'machine-0003' });
  assert.notEqual(page1, page2, 'the same collection at a different cursor is a different entity');
  assert.notEqual(page1, other, 'a different window is a different entity');
  assert.notEqual(page1, one, 'an exact-id filter is a different entity');
  assert.equal(page1, S.directory.directoryEtag(assignment, roster, { limit: 25, after: '', instanceId: '' }));
});

S.test('instanceId is an exact one-row lookup and never invents a total count', () => {
  const ids = pmakeRows.fixedIds(4);
  S.directory.configure({
    configuration: () => ({ configured: true, revision: 1, assignment: pmakeRows.assignmentOf(['root-0001']), updatedAt: 1 }),
    listRows: () => ids.map((instanceId) => ({ instanceId, urls: [FIXED_URL], enabled: 1 })),
    isPoolMember: () => true,
    selfInstanceId: () => 'root-0001',
  });
  const page = S.directory.localPage({ limit: 25, after: '', instanceId: ids[2] });
  assert.equal(page.rows.length, 1);
  assert.equal(page.rows[0].instanceId, ids[2]);
  assert.equal(page.nextCursor, '');
});

S.test('The ETag covers the assignment AND the roster revision, so an early 304 needs no scan', () => {
  const assignment = pmakeRows.assignmentOf(['root-0001']);
  const first = S.directory.directoryEtag(assignment, { revision: 1, updatedAt: 10 });
  assert.equal(first, S.directory.directoryEtag(assignment, { revision: 1, updatedAt: 10 }), 'stable for the same inputs');
  assert.notEqual(first, S.directory.directoryEtag(assignment, { revision: 2, updatedAt: 10 }), 'a revision change moves it');
  assert.notEqual(first, S.directory.directoryEtag(pmakeRows.assignmentOf(['root-0002']), { revision: 1, updatedAt: 10 }), 'a different assignment moves it');
  assert.equal(S.directory.directoryEtag(null, { revision: 1 }), '');
});

S.test('An unknown configuration is a NAMED setup_required, on every directory entry', async () => {
  S.directory.configure({ configuration: () => ({ configured: false, revision: 0, assignment: null, updatedAt: 0 }), selfInstanceId: () => '' });
  const lookup = await S.directory.lookupMember('machine-0001');
  assert.deepEqual(lookup, { ok: false, code: 'population_setup_required' });
  assert.deepEqual(S.directory.localPage({ limit: 25, after: '', instanceId: '' }).rows, []);
});

S.test('lookupMember from a non-root dials the pinned primary EXACTLY once and searches no other root', async () => {
  const transport = pmakeRows.makeTransport({
    respond: () => ({ ok: true, status: 200, json: async () => ({ ok: true, members: [{ instanceId: 'machine-0003', urls: [FIXED_URL] }] }) }),
  });
  S.directory.configure({
    configuration: () => ({ configured: true, revision: 1, assignment: pmakeRows.assignmentOf(['root-0001', 'root-0002']), updatedAt: 1 }),
    listRows: () => [
      { instanceId: 'root-0001', urls: ['http://directory.example.test:3456'], enabled: 1 },
      { instanceId: 'root-0002', urls: ['http://standby.example.test:3456'], enabled: 1 },
    ],
    isPoolMember: () => true,
    selfInstanceId: () => 'leaf-0001',
    fetchImpl: transport.fetchImpl,
  });
  const result = await S.directory.lookupMember('machine-0003');
  assert.equal(result.ok, true);
  assert.equal(result.member.instanceId, 'machine-0003');
  assert.equal(transport.calls.length, 1, 'exactly one primary read, never an all-roots search');
  assert.equal(transport.calls[0].url, 'http://directory.example.test:3456/api/pool/directory?instanceId=machine-0003');
});

// ------------------------------------------------------------------------------------------------
// The shared narrow transport.
// ------------------------------------------------------------------------------------------------

S.test('The transport refuses a 3xx, an over-large request and an over-large response by NAME', async () => {
  const redirect = await S.directory.requestJson({
    baseUrl: FIXED_URL,
    pathname: S.directory.DIRECTORY_PATH,
    fetchImpl: async () => ({ ok: false, status: 302, json: async () => ({}) }),
  });
  assert.equal(redirect.code, 'directory_redirect_refused');

  let dialled = 0;
  const tooLarge = await S.directory.requestJson({
    baseUrl: FIXED_URL,
    pathname: S.directory.DIRECTORY_MEMBER_PATH,
    method: 'POST',
    body: { pad: 'x'.repeat(S.directory.MEMBER_BODY_LIMIT_BYTES) },
    fetchImpl: async () => { dialled += 1; return { ok: true, status: 200, json: async () => ({}) }; },
  });
  assert.equal(tooLarge.code, 'directory_request_too_large');
  assert.equal(dialled, 0, 'an over-large body never reaches the wire');

  const bigBody = 'y'.repeat(S.directory.DIRECTORY_RESPONSE_LIMIT_BYTES + 16);
  const oversized = await S.directory.requestJson({
    baseUrl: FIXED_URL,
    pathname: S.directory.DIRECTORY_PATH,
    fetchImpl: async () => ({ ok: true, status: 200, body: null, text: async () => bigBody }),
  });
  assert.equal(oversized.code, 'directory_response_too_large');
});

S.test('An aborted or failed fetch is a NAMED refusal with no raw message, URL or stack', async () => {
  const failed = await S.directory.requestJson({
    baseUrl: FIXED_URL,
    pathname: S.directory.DIRECTORY_PATH,
    fetchImpl: async () => { throw new Error('connect ECONNREFUSED directory.example.test:3456 secret=ctmpool1_abc'); },
  });
  assert.deepEqual(failed, { ok: false, status: 0, body: null, code: 'directory_transport_failed' });

  const aborted = await S.directory.requestJson({
    baseUrl: FIXED_URL,
    pathname: S.directory.DIRECTORY_PATH,
    fetchImpl: async () => { const error = new Error('The operation was aborted'); error.name = 'AbortError'; throw error; },
  });
  assert.equal(aborted.code, 'directory_transport_failed');
});

S.test('No base URL means no dial at all — there is no arbitrary caller URL fallback', async () => {
  let dialled = 0;
  const result = await S.directory.requestJson({
    baseUrl: '',
    pathname: S.directory.DIRECTORY_PATH,
    fetchImpl: async () => { dialled += 1; return { ok: true, status: 200, json: async () => ({}) }; },
  });
  assert.equal(result.code, 'directory_unavailable');
  assert.equal(dialled, 0);
  assert.equal(S.directory.pinnedRootBase('unknown-machine'), '');
});

S.test('An announcement refuses a malformed member and drops (never slices) over-long URLs', () => {
  const assignment = pmakeRows.assignmentOf(['root-0001']);
  pmakeRows.assertRefusal(() => S.directory.buildAnnouncement({ assignment, targetInstanceId: 'root-0001', member: { instanceId: 'has space', urls: [FIXED_URL] } }), 'directory_member_invalid');
  pmakeRows.assertRefusal(() => S.directory.buildAnnouncement({ assignment, targetInstanceId: 'root-0001', member: { instanceId: 'ok-id', urls: [] } }), 'directory_member_invalid');
  pmakeRows.assertRefusal(() => S.directory.buildAnnouncement({ assignment, targetInstanceId: 'root-0001', member: { instanceId: 'a'.repeat(161), urls: [FIXED_URL] } }), 'directory_member_invalid');
  const normalized = S.directory.normalizeMember({
    instanceId: 'ok-id',
    urls: [`http://a.test/${'x'.repeat(1200)}`, FIXED_URL, 'http://b.test:3456', 'http://c.test:3456', 'http://d.test:3456'],
  });
  assert.deepEqual(normalized.urls, [FIXED_URL, 'http://b.test:3456', 'http://c.test:3456']);
  assert.equal(normalized.urls.length, S.directory.MAX_MEMBER_URLS);
});

// ------------------------------------------------------------------------------------------------
// The removal path, at the handler level with the extracted module's own deps.
// ------------------------------------------------------------------------------------------------

S.test('An unconfigured pool member remove is refused setup_required BEFORE any write', async () => {
  const rows = pmakeRows.makeRows([
    { instanceId: SELF, displayName: 'self', url: FIXED_URL, urls: [FIXED_URL], enabled: 1 },
    { instanceId: 'victim-001', displayName: 'victim', url: 'http://victim.example.test:3456', urls: ['http://victim.example.test:3456'], enabled: 1 },
  ]);
  const pool = pmakeRows.makePool({ members: [SELF, 'victim-001'] });
  const sent = [];
  const transport = pmakeRows.makeTransport();
  S.directory.configure({ configuration: () => ({ configured: false, revision: 0, assignment: null, updatedAt: 0 }), listRows: () => rows.rows, isPoolMember: (id) => pool.isMember(id), selfInstanceId: () => SELF });
  S.pairingApi.configure({
    db: rows,
    pool,
    registry: { noteRegistryChanged() {} },
    sendJsonResponse: (res, status, payload) => { sent.push({ status, payload }); },
    fetchImpl: transport.fetchImpl,
    instanceId: () => SELF,
    rosterMembers: () => [],
  });
  await S.pairingApi.handleMachineRemove({}, {}, null, { 1: 'victim-001' });
  assert.equal(sent[0].status, 409);
  assert.equal(sent[0].payload.error, 'population_setup_required');
  assert.equal(rows.rows.length, 2, 'nothing was deleted');
  assert.equal(pool.isMember('victim-001'), true, 'and no token changed');
  assert.equal(transport.calls.length, 0, 'and nothing was dialled');
});

S.test('A non-primary configured member is refused with the exact safe primary origin/id before any write', async () => {
  const rows = pmakeRows.makeRows([
    { instanceId: SELF, displayName: 'self', url: FIXED_URL, urls: [FIXED_URL], enabled: 1 },
    { instanceId: 'root-0001', displayName: 'root', url: 'http://directory.example.test:3456', urls: ['http://directory.example.test:3456'], enabled: 1 },
    { instanceId: 'victim-001', displayName: 'victim', url: 'http://victim.example.test:3456', urls: ['http://victim.example.test:3456'], enabled: 1 },
  ]);
  const pool = pmakeRows.makePool({ members: [SELF, 'victim-001', 'root-0001'] });
  const sent = [];
  const transport = pmakeRows.makeTransport();
  // The pairing module's configure forwards its own view to the core, so it runs FIRST and the
  // test's own assignment is applied on top (production wires exactly this way, with `configuration`
  // left to the shared facade).
  S.pairingApi.configure({
    db: rows,
    pool,
    registry: { noteRegistryChanged() {} },
    sendJsonResponse: (res, status, payload) => { sent.push({ status, payload }); },
    fetchImpl: transport.fetchImpl,
    instanceId: () => SELF,
    rosterMembers: () => [],
  });
  S.directory.configure({
    configuration: () => ({ configured: true, revision: 1, assignment: pmakeRows.assignmentOf(['root-0001', SELF]), updatedAt: 1 }),
    listRows: () => rows.rows,
    isPoolMember: (id) => pool.isMember(id),
    selfInstanceId: () => SELF,
  });
  await S.pairingApi.handleMachineRemove({}, {}, null, { 1: 'victim-001' });
  assert.equal(sent[0].status, 409);
  assert.equal(sent[0].payload.error, 'directory_owner_action_required');
  assert.deepEqual(sent[0].payload.primary, { instanceId: 'root-0001', url: 'http://directory.example.test:3456' });
  assert.equal(rows.rows.length, 3, 'nothing was deleted');
  assert.equal(pool.isMember('victim-001'), true, 'no token change either');
  assert.equal(transport.calls.length, 0, 'and nothing was dialled');
});

S.test('The PRIMARY sends a CONSTANT one-id delta then rotates — one delta plus one rotate per remaining member, never a whole roster', async () => {
  const victims = ['member-0001'];
  const remaining = pmakeRows.fixedIds(4);
  const rows = pmakeRows.makeRows([
    { instanceId: SELF, displayName: 'self', url: FIXED_URL, urls: [FIXED_URL], enabled: 1 },
    ...remaining.map((instanceId) => ({ instanceId, displayName: instanceId, url: `http://member-${instanceId.slice(-1)}.example.test:3456`, urls: [`http://member-${instanceId.slice(-1)}.example.test:3456`], enabled: 1 })),
    ...victims.map((instanceId) => ({ instanceId, displayName: instanceId, url: 'http://newbox.example.test:3456', urls: ['http://newbox.example.test:3456'], enabled: 1 })),
  ]);
  const pool = pmakeRows.makePool({ members: [SELF, ...remaining, ...victims] });
  pool.rotate = async () => 'ctmpool1_rotated.token';
  const sent = [];
  const transport = pmakeRows.makeTransport();
  S.pairingApi.configure({
    db: rows,
    pool,
    registry: { noteRegistryChanged() {} },
    sendJsonResponse: (res, status, payload) => { sent.push({ status, payload }); },
    fetchImpl: transport.fetchImpl,
    instanceId: () => SELF,
    rosterMembers: () => rows.rows.map((row) => ({ instanceId: row.instanceId, urls: row.urls })),
  });
  S.directory.configure({
    configuration: () => ({ configured: true, revision: 1, assignment: pmakeRows.assignmentOf([SELF]), updatedAt: 1 }),
    listRows: () => rows.rows,
    isPoolMember: (id) => pool.isMember(id),
    selfInstanceId: () => SELF,
  });
  await S.pairingApi.handleMachineRemove({}, {}, null, { 1: 'member-0001' });
  assert.equal(sent[0].status, 200);
  assert.equal(sent[0].payload.removed, 1);
  // N = 6 machines, one removed: exactly 2 x (N - 2) = 8 requests — one bounded DELTA plus one
  // constant-token ROTATE per remaining member — plus ONE constant credentials-forget dial to the
  // leaving member before the rotation (handleMachineRemove). Still O(N).
  const deltas = transport.calls.filter((call) => call.url.endsWith('/api/pool/roster'));
  const rotates = transport.calls.filter((call) => call.url.endsWith('/api/pool/rotate'));
  const forgets = transport.calls.filter((call) => call.url.endsWith('/api/pool/credentials/forget'));
  assert.equal(deltas.length + rotates.length, 2 * (rows.rows.length - 1), `expected one delta plus one rotate per remaining member, got ${deltas.length + rotates.length}`);
  assert.equal(forgets.length, 1, 'the leaving member is told once to forget its pool credentials');
  assert.equal(transport.calls.length, 2 * (rows.rows.length - 1) + 1, `expected one delta plus one rotate per remaining member plus one credentials-forget, got ${transport.calls.length}`);
  assert.equal(deltas.length, rotates.length);
  for (const call of deltas) {
    assert.equal(call.body.mode, 'delta');
    assert.deepEqual(call.body.removed, ['member-0001'], 'exactly one id travels');
    assert.deepEqual(call.body.upsert, []);
    assert.equal(Object.prototype.hasOwnProperty.call(call.body, 'members'), false, 'no whole roster is attached');
  }
  for (const call of rotates) {
    assert.deepEqual(Object.keys(call.body), ['token'], 'the rotate body is a constant token only');
  }
  assert.equal(rows.rows.some((row) => row.instanceId === 'member-0001'), false, 'the named member is gone');
  assert.equal(pool.isMember('member-0001'), false);
});

S.test('The module holds no per-device crypto and no election — the pool secret remains the boundary', () => {
  const source = fs.readFileSync(S.__require.resolve('../lib/population-directory.js'), 'utf8');
  // Code-shaped proof: no key material, no signing, and no timer-driven work of its own (the one
  // deadline is `AbortSignal.timeout`, the sanctioned non-timer form).
  for (const forbidden of ['createPrivateKey', 'generateKeyPair', 'crypto.sign', 'setInterval(', 'setTimeout(']) {
    assert.equal(source.includes(forbidden), false, `lib/population-directory.js must not contain ${forbidden}`);
  }
  assert.equal(typeof S.directoryApi.handleDirectoryMemberPost, 'function');
  assert.equal(typeof S.directoryApi.handleDirectoryGet, 'function');
});

// ------------------------------------------------------------------------------------------------
// At face value: the BOX refuses a malformed flagged join BEFORE it spends the code.
// ------------------------------------------------------------------------------------------------

S.test('A malformed populationProtocol join is refused 400 BEFORE the code is redeemed', async () => {
  const boxApi = require('../../../lib/api/machine-pairing');
  const redeemed = [];
  const sent = [];
  let body = null;
  boxApi.configure({
    pairing: {
      redeem: async (code) => { redeemed.push(code); return { ok: true }; },
      burnAll: async () => 0,
      hasLiveOffers: async () => true,
    },
    pool: { hasPool: () => false, members: () => [], adopt: async () => {} },
    db: { replaceRosterMachines: async () => ({ upserted: 0, deleted: 0 }) },
    registry: { noteRegistryChanged() {} },
    rateLimit: () => ({ ok: true }),
    remoteIp: () => '127.0.0.1',
    readJsonRequestBody: async () => body,
    sendJsonResponse: (res, status, payload) => { sent.push({ status, payload }); },
    selfUrls: () => [],
    machineSelf: { current: () => ({ displayName: 'box' }) },
  });
  const malformed = [
    { label: 'five entries', members: pmakeRows.fixedIds(5).map((instanceId) => ({ instanceId, urls: [FIXED_URL] })) },
    { label: 'an id with whitespace', members: [{ instanceId: 'box 1', urls: [FIXED_URL] }] },
    { label: 'four urls', members: [{ instanceId: 'box-1', urls: ['http://a.test', 'http://b.test', 'http://c.test', 'http://d.test'] }] },
    { label: 'a non-string url', members: [{ instanceId: 'box-1', urls: [42] }] },
  ];
  for (const sample of malformed) {
    sent.length = 0;
    body = { code: 'WDJB-MJHT', token: 'ctmpool1_test.token', members: sample.members, populationProtocol: 1 };
    await boxApi.handleJoin({ headers: {} }, {});
    assert.equal(sent[0].status, 400, `${sample.label}: ${JSON.stringify(sent[0])}`);
    assert.equal(sent[0].payload.error, 'population_members_invalid');
  }
  assert.deepEqual(redeemed, [], 'no code was ever spent on a malformed flagged payload');

  // …and an UNFLAGGED legacy join is untouched by the bound, so it still reaches the redeem.
  sent.length = 0;
  body = { code: 'WDJB-MJHT', token: 'ctmpool1_test.token', members: pmakeRows.fixedIds(5).map((instanceId) => ({ instanceId, urls: [FIXED_URL] })) };
  await boxApi.handleJoin({ headers: {} }, {});
  assert.equal(redeemed.length, 1, 'a legacy unflagged join keeps its old path');
});

S.test('The route answers 304 from the ETag BEFORE reading a single row', async () => {
  let scans = 0;
  let health = 'ok';
  let selfUrl = FIXED_URL;
  const sent = [];
  const assignment = pmakeRows.assignmentOf(['root-0001']);
  const rosterVersion = { revision: 1, updatedAt: 10 };
  S.directory.configure({
    configuration: () => ({ configured: true, revision: 1, assignment, updatedAt: 1 }),
    // The owner cache moves `health`/`lastSeenAt` WITHOUT a roster-revision bump, and this machine's
    // own URLs can move the same way — neither may reach the wire, and only the own entry may move the tag.
    listRows: () => { scans += 1; return pmakeRows.fixedIds(3).map((instanceId) => ({ instanceId, urls: [FIXED_URL], enabled: 1, health, lastSeenAt: 42 })); },
    isPoolMember: () => true, selfInstanceId: () => 'root-0001', selfMember: () => ({ instanceId: 'root-0001', urls: [selfUrl] }),
  });
  S.directoryApi.configure({
    pool: { rosterVersion: () => rosterVersion, isMember: () => true, isCurrent: () => true },
    sendJsonResponse: (res, status, payload) => { sent.push({ status, payload }); },
  });
  const url = new URL('http://localhost/api/pool/directory?limit=25');
  const query = { limit: 25, after: '', instanceId: '' };
  const tag = S.directory.directoryEtag(assignment, rosterVersion, query);
  const fresh = pmakeRows.makeRouteRes();
  await S.directoryApi.handleDirectoryGet({ headers: { 'if-none-match': tag } }, fresh.res, url);
  assert.equal(fresh.state.status, 304);
  assert.equal(fresh.state.ended, true, 'the unchanged page is still a zero-enumeration 304');
  assert.equal(sent.length, 0, 'a 304 carries no body');
  assert.equal(scans, 0, 'no directory row was enumerated for a fresh client');

  // A DIFFERENT page's tag must not short-circuit: the read happens and a real page is served.
  const stale = pmakeRows.makeRouteRes();
  await S.directoryApi.handleDirectoryGet({ headers: { 'if-none-match': '"pd-someone-elses-page"' } }, stale.res, url);
  assert.equal(sent[0].status, 200);
  assert.ok(scans >= 1);
  assert.equal(Array.isArray(sent[0].payload.members), true);
  assert.deepEqual(Object.keys(sent[0].payload.members[0]), ['instanceId', 'displayName', 'urls'], 'no volatile owner fact is on the wire');
  const servedWhenOk = JSON.stringify(sent[0].payload.members);
  // The owner cache moved (health) while the roster revision did not: the encoded rows cannot move with it.
  health = 'degraded';
  await S.directoryApi.handleDirectoryGet({ headers: { 'if-none-match': '"pd-someone-elses-page"' } }, pmakeRows.makeRouteRes().res, url);
  assert.equal(JSON.stringify(sent[1].payload.members), servedWhenOk, 'a cached health change cannot change the page');
  // …while a move of THIS machine's OWN entry is a new entity: the old tag is no longer a 304.
  selfUrl = 'http://self.example.test:3456';
  assert.notEqual(S.directory.directoryEtag(assignment, rosterVersion, query), tag, 'the canonical own entry {instanceId, urls} is in the fingerprint');
  await S.directoryApi.handleDirectoryGet({ headers: { 'if-none-match': tag } }, pmakeRows.makeRouteRes().res, url);
  assert.equal(sent[2].status, 200, 'a moved own entry serves a page for the OLD tag');
});

S.test('A non-root GET makes exactly ONE proxy request, to the pinned primary', async () => {
  const calls = [];
  const sent = [];
  S.directory.configure({
    configuration: () => ({ configured: true, revision: 1, assignment: pmakeRows.assignmentOf(['root-0001', 'root-0002']), updatedAt: 1 }),
    listRows: () => [
      { instanceId: 'root-0001', urls: ['http://directory.example.test:3456'], enabled: 1 },
      { instanceId: 'root-0002', urls: ['http://standby.example.test:3456'], enabled: 1 },
    ],
    isPoolMember: () => true,
    selfInstanceId: () => 'leaf-0001',
    selfMember: () => ({ instanceId: 'leaf-0001', urls: ['http://newbox.example.test:3456'] }),
  });
  S.directoryApi.configure({
    pool: { rosterVersion: () => ({ revision: 1, updatedAt: 10 }), isMember: () => true, isCurrent: () => true },
    peerHeaders: () => ({ Authorization: 'Bearer ctmpool1_x' }),
    sendJsonResponse: (res, status, payload) => { sent.push({ status, payload }); },
    transport: {
      getDirectory: async ({ baseUrl, query, headers }) => {
        calls.push({ baseUrl, query, headers });
        return { ok: true, status: 200, body: { ok: true, members: [{ instanceId: 'machine-0001', urls: [FIXED_URL] }], nextCursor: '', revision: 1 } };
      },
    },
  });
  const res = pmakeRows.makeRouteRes();
  await S.directoryApi.handleDirectoryGet({ headers: {} }, res.res, new URL('http://localhost/api/pool/directory?limit=10'));
  assert.equal(calls.length, 1, 'exactly one proxy request — never both roots, never a fleet query');
  assert.equal(calls[0].baseUrl, 'http://directory.example.test:3456', 'the PINNED primary, never the standby');
  assert.equal(calls[0].query, '?limit=10');
  assert.equal(sent[0].status, 200);
  assert.equal(sent[0].payload.proxiedFrom, 'root-0001');
  assert.equal(sent[0].payload.members.length, 1);
});

S.test('The member route requires an AUTHENTICATED principal, not just a peer scope and id', async () => {
  const sent = [];
  S.directoryApi.configure({
    pool: { isCurrent: () => true, isMember: () => true },
    sendJsonResponse: (res, status, payload) => { sent.push({ status, payload }); },
    db: pmakeRows.makeRows([{ instanceId: 'source-0001', urls: [FIXED_URL], enabled: 1 }]),
  });
  // A principal carrying the peer chip AND a peer id — but never authenticated — is refused.
  await S.directoryApi.handleDirectoryMemberPost({
    headers: { authorization: 'Bearer ctmpool1_fixture.token' },
    ctmAuth: { authenticated: false, scopes: new Set(['peer-control', 'sync']), peerInstanceId: 'source-0001' },
  }, {});
  assert.equal(sent[0].status, 403);
  assert.equal(sent[0].payload.code, 'directory_peer_required');
});

S.test('one of two delta recipients fails — rotation still runs, and the answer is partial', async () => {
  // The delta to member-0002 never lands (a transport failure: status 0); BOTH rotates succeed.
  const fixture = pmakeRows.removalFixture({
    respond: ({ url, body }) => (url.startsWith('http://standby.example.test:3456') && body && body.mode === 'delta'
      ? { ok: false, status: 0, json: async () => ({}) }
      : { ok: true, status: 200, json: async () => ({ ok: true }) }),
  });
  await S.pairingApi.handleMachineRemove({}, {}, null, { 1: 'victim-001' });

  assert.equal(fixture.sent[0].status, 200, JSON.stringify(fixture.sent[0]));
  const payload = fixture.sent[0].payload;
  // The pre-review code kept only the ROTATE result, so the failed delta was invisible and the answer
  // claimed every remaining member had learned about the removal.
  assert.equal(payload.state, 'partial');
  assert.deepEqual(payload.rosterPending, [fixture.remaining[1]], 'the member that never took the removal is named');
  assert.deepEqual(payload.unreachable, [fixture.remaining[1]], 'a delta failure counts as unreachable');
  assert.deepEqual(payload.rotated.slice().sort(), fixture.remaining.slice().sort(),
    'rotation is attempted for BOTH recipients — a failed delta must never leave the old secret valid');
  assert.equal(payload.removed, 1);
  const deltas = fixture.transport.calls.filter((call) => call.url.endsWith('/api/pool/roster'));
  const rotates = fixture.transport.calls.filter((call) => call.url.endsWith('/api/pool/rotate'));
  assert.equal(deltas.length, 2, 'one bounded one-id delta per remaining member');
  assert.equal(rotates.length, 2, 'rotation runs for every remaining member regardless of the delta');
  for (const call of deltas) {
    assert.equal(call.body.mode, 'delta');
    assert.deepEqual(call.body.removed, ['victim-001']);
  }
  assert.equal(fixture.rows.rows.some((row) => row.instanceId === 'victim-001'), false, 'the removed row is gone');
  assert.equal(fixture.pool.isMember('victim-001'), false, 'and it left the membership set');
});

S.test('a fully delivered removal is still `state: ok` with nothing pending', async () => {
  const fixture = pmakeRows.removalFixture({ respond: () => ({ ok: true, status: 200, json: async () => ({ ok: true }) }) });
  await S.pairingApi.handleMachineRemove({}, {}, null, { 1: 'victim-001' });
  const payload = fixture.sent[0].payload;
  assert.equal(payload.state, 'ok');
  assert.deepEqual(payload.rosterPending, []);
  assert.deepEqual(payload.unreachable, []);
  assert.deepEqual(payload.rotated.slice().sort(), fixture.remaining.slice().sort());
});

S.test('an exact-id answer is projected to the closed member shape — never an extra field', async () => {
  const fixture = pmakeRows.leafLookupFixture({
    respond: () => ({
      ok: true,
      status: 200,
      json: async () => ({
        ok: true,
        members: [{ instanceId: 'machine-0003', urls: [FIXED_URL], displayName: 'target', health: 'ok', lastSeenAt: 42, token: 'ctmpool1_leak' }],
      }),
    }),
  });
  const result = await S.directory.lookupMember('machine-0003');
  assert.equal(result.ok, true);
  assert.deepEqual(result.member, { instanceId: 'machine-0003', urls: [FIXED_URL], displayName: 'target' });
  assert.equal(Object.prototype.hasOwnProperty.call(result.member, 'token'), false, 'no field rides through unprojected');
  assert.equal(fixture.transport.calls.length, 1, 'exactly one primary read — never a second query');
  assert.equal(
    fixture.transport.calls[0].url,
    `http://directory.example.test:3456/api/pool/directory?instanceId=machine-0003`,
    'the read goes to the PINNED primary row (urls[0]) with the exact id — never the standby, never a fleet query',
  );
});

S.test('a wrong or malformed primary reply is a NAMED refusal with no cache write and no second query', async () => {
  const requested = 'machine-0003';
  const replies = [
    { label: 'a different row', members: [{ instanceId: 'machine-0004', urls: [FIXED_URL] }] },
    { label: 'a numeric id', members: [{ instanceId: 3, urls: [FIXED_URL] }] },
    { label: 'no urls', members: [{ instanceId: requested }] },
    { label: 'only over-long urls', members: [{ instanceId: requested, urls: [`http://a.test/${'x'.repeat(1200)}`] }] },
    { label: 'a non-object row', members: [requested] },
    { label: 'a null row', members: [null] },
  ];
  for (const reply of replies) {
    const fixture = pmakeRows.leafLookupFixture({ respond: () => ({ ok: true, status: 200, json: async () => ({ ok: true, members: reply.members }) }) });
    const before = JSON.stringify(fixture.rows.rows);
    const result = await S.directory.lookupMember(requested);
    assert.equal(result.ok, false, reply.label);
    assert.equal(result.code, 'directory_response_invalid', reply.label);
    assert.equal(fixture.transport.calls.length, 1, `${reply.label}: one read only, never a second root query`);
    assert.equal(JSON.stringify(fixture.rows.rows), before, `${reply.label}: nothing was cached or upserted`);
  }

  // A reply that names NO row at all stays the "we do not know this machine" answer.
  const empty = pmakeRows.leafLookupFixture({ respond: () => ({ ok: true, status: 200, json: async () => ({ ok: true, members: [] }) }) });
  const unknown = await S.directory.lookupMember(requested);
  assert.deepEqual(unknown, { ok: false, code: 'directory_member_unknown' });
  assert.equal(empty.transport.calls.length, 1);

  // The LOCAL root path applies the same contract: a row this machine holds for the exact id but with
  // no bounded dial URL is not an ok answer either.
  S.directory.configure({
    configuration: () => ({ configured: true, revision: 1, assignment: pmakeRows.assignmentOf([SELF]), updatedAt: 1 }),
    listRows: () => [{ instanceId: 'machine-0007', displayName: 'no-url', enabled: 1 }],
    isPoolMember: () => true,
    selfInstanceId: () => SELF,
  });
  assert.deepEqual(await S.directory.lookupMember('machine-0007'), { ok: false, code: 'directory_response_invalid' });
  assert.deepEqual(await S.directory.lookupMember('machine-0008'), { ok: false, code: 'directory_member_unknown' });
});

S.test('an omitted mode is the legacy full replace, and an explicit `replace` is the same branch', async () => {
  const legacy = pmakeRows.rosterFakes({ members: ['box-a'] });
  const omitted = await pmakeRows.postRoster({ version: { revision: 2 }, members: [{ instanceId: 'box-a', urls: [FIXED_URL] }] }, legacy);
  assert.equal(omitted.status, 200);
  assert.equal(omitted.payload.applied, true);
  assert.equal(legacy.calls.replaces.length, 1, 'the legacy full-replace path is preserved when mode is omitted');
  assert.equal(legacy.calls.setMembers.length, 1);
  assert.equal(legacy.state.revision, 2);

  const explicit = pmakeRows.rosterFakes({ members: ['box-a'] });
  const replaced = await pmakeRows.postRoster({ mode: 'replace', version: { revision: 2 }, members: [{ instanceId: 'box-a', urls: [FIXED_URL] }] }, explicit);
  assert.equal(replaced.status, 200);
  assert.equal(replaced.payload.applied, true);
  assert.equal(explicit.calls.replaces.length, 1, 'an explicit replace uses the same legacy branch');
});

S.test('a present-but-unrecognized mode is a 400 that touches no roster, version, row or pool', async () => {
  for (const mode of [null, 42, {}, [], 'DELTA', 'delta ', ' full', 'deltaa', 'Delta']) {
    const fakes = pmakeRows.rosterFakes({ members: ['box-a'] });
    const result = await pmakeRows.postRoster({ mode, version: { revision: 2 }, members: [] }, fakes);
    assert.equal(result.status, 400, `mode ${JSON.stringify(mode)} is refused`);
    assert.equal(result.payload.error, 'roster_mode_invalid');
    // The pre-review code fell through to the full-replace branch for every one of these, and an empty
    // `members` list then deleted every member this machine knew.
    assert.deepEqual(fakes.calls.replaces, [], 'no full replace ran');
    assert.deepEqual(fakes.calls.deletes, [], 'no row was deleted');
    assert.deepEqual(fakes.calls.setRosterVersion, [], 'the roster version did not move');
    assert.deepEqual(fakes.calls.setMembers, [], 'the membership set did not move');
    assert.equal(fakes.calls.notified, 0, 'nobody was told the registry changed');
    assert.deepEqual(fakes.state.members, ['box-a']);
  }
});

S.test('a malformed delta fails 400 before the owner write, at EVERY revision', async () => {
  const malformed = [
    { label: 'no removed list', body: { mode: 'delta', version: { revision: 2 }, removed: [], upsert: [] } },
    { label: 'two ids', body: { mode: 'delta', version: { revision: 2 }, removed: ['box-a', 'box-b'], upsert: [] } },
    { label: 'a non-string id', body: { mode: 'delta', version: { revision: 2 }, removed: [7], upsert: [] } },
    { label: 'an id with whitespace', body: { mode: 'delta', version: { revision: 2 }, removed: ['bad id'], upsert: [] } },
    { label: 'an over-long id', body: { mode: 'delta', version: { revision: 2 }, removed: ['x'.repeat(161)], upsert: [] } },
    { label: 'an upsert attached', body: { mode: 'delta', version: { revision: 2 }, removed: ['box-a'], upsert: [{ instanceId: 'box-b', urls: [FIXED_URL] }] } },
    { label: 'a STALE revision with malformed fields', body: { mode: 'delta', version: { revision: 1 }, removed: [], upsert: [] } },
  ];
  for (const sample of malformed) {
    const fakes = pmakeRows.rosterFakes({ members: ['box-a', 'box-b'], revision: 5 });
    const result = await pmakeRows.postRoster(sample.body, fakes);
    assert.equal(result.status, 400, sample.label);
    assert.equal(result.payload.error, 'roster_delta_invalid', sample.label);
    assert.deepEqual(fakes.calls.deletes, [], `${sample.label}: nothing was deleted`);
    assert.deepEqual(fakes.calls.replaces, [], `${sample.label}: no full replace ran`);
    assert.deepEqual(fakes.calls.setRosterVersion, [], `${sample.label}: the version did not move`);
    assert.equal(fakes.calls.notified, 0, sample.label);
  }

  // …and the well-formed delta still applies, deleting ONLY the one member it names.
  const fakes = pmakeRows.rosterFakes({ members: ['box-a', 'box-b'], revision: 5 });
  const applied = await pmakeRows.postRoster({ mode: 'delta', version: { revision: 6 }, removed: ['box-a'], upsert: [] }, fakes);
  assert.equal(applied.status, 200);
  assert.equal(applied.payload.applied, true);
  assert.equal(applied.payload.mode, 'delta');
  assert.equal(applied.payload.deleted, 1);
  assert.deepEqual(fakes.calls.deletes, ['box-a']);
  assert.deepEqual(fakes.state.members, ['box-b']);
  assert.deepEqual(fakes.calls.replaces, [], 'a delta never falls into the full-replace branch');
});
// ------------------------------------------------------------------------------------------------
// The rev merge rule, and the untouched pin rule beneath the peer block it writes.
// ------------------------------------------------------------------------------------------------

const { withClonedDb } = require('../../../tests/helpers/temp-db');

S.test('a newer rev is the only write — a stale one moves nothing, and a rev-less record is today\'s rule', async () => {
  const db = pmakeRows.makeRows([
    { instanceId: 'member-0001', displayName: 'box', url: 'http://old.example.test:3456', urls: ['http://old.example.test:3456'], recordRev: 7, enabled: 1 },
  ]);
  const pool = pmakeRows.makePool({ members: [SELF, 'member-0001'] });
  S.directory.configure({ listRows: () => db.rows, isPoolMember: (id) => pool.isMember(id), selfInstanceId: () => SELF });
  let notified = 0;
  const note = () => { notified += 1; };
  const versionBefore = pool.rosterVersion().revision;

  // rev 5 over stored record_rev 7: NEWEST WINS means this older copy is a named stale write that
  // moves nothing at all — not the address, not the revision, not the roster version.
  const stale = await S.directory.applyMemberUpsert({
    member: { instanceId: 'member-0001', urls: [FIXED_URL], displayName: 'stale', rev: 5 },
    db, pool, noteRegistryChanged: note,
  });
  assert.deepEqual(stale, { applied: false, replayed: false, stale: true });
  assert.equal(db.rows[0].url, 'http://old.example.test:3456', 'a stale rev never moves the address');
  assert.equal(db.rows[0].displayName, 'box', 'nor the name');
  assert.equal(db.rows[0].recordRev, 7, 'nor the stored revision');
  assert.equal(notified, 0);
  assert.equal(pool.rosterVersion().revision, versionBefore, 'and never bumps the roster version');

  // rev 8: the address facts AND record_rev are written. The peer block is the FIRST key, so the
  // store's pin rule (unchanged) admits it.
  const memberKey = 'k'.repeat(43);
  const applied = await S.directory.applyMemberUpsert({
    member: { instanceId: 'member-0001', urls: [FIXED_URL], displayName: 'fresh', rev: 8, peer: { memberKey, relayOrigins: ['https://relay.example.test'] } },
    db, pool, noteRegistryChanged: note,
  });
  assert.deepEqual(applied, { applied: true, replayed: false });
  assert.equal(db.rows[0].url, FIXED_URL);
  assert.equal(db.rows[0].displayName, 'fresh');
  assert.equal(db.rows[0].recordRev, 8, 'the stored revision advanced with the record');
  assert.deepEqual(db.rows[0].peer, { memberKey, relayOrigins: ['https://relay.example.test'] });
  assert.equal(notified, 1);

  // A record with NO rev (a legacy peer, or a hub-bridge demand path) applies exactly as it always
  // did: a byte-identical row is the no-op replay.
  const legacy = await S.directory.applyMemberUpsert({
    member: { instanceId: 'member-0001', urls: [FIXED_URL], displayName: 'fresh' },
    db, pool, noteRegistryChanged: note,
  });
  assert.deepEqual(legacy, { applied: false, replayed: true }, 'no rev: today\'s rule, unchanged');
  assert.equal(db.rows[0].recordRev, 8, 'a rev-less write never touches the stored revision');
});

S.test('a first peer memberKey is stored, and a CHANGED key without manifest proof is refused', async () => {
  const crypto = require('node:crypto');
  // `withClonedDb` hands the RAW sqlite handle to its callback; the directory's `db` argument is the
  // db MODULE (it calls `db.upsertMachineRow`), so the module is what is wired here.
  const dbModule = require('../../../db');
  const memberKeyOf = () => crypto.generateKeyPairSync('ed25519').publicKey.export({ type: 'spki', format: 'der' }).toString('base64');
  await withClonedDb(async () => {
    const db = dbModule;
    const firstKey = memberKeyOf();
    const secondKey = memberKeyOf();
    assert.notEqual(firstKey, secondKey);
    const pool = pmakeRows.makePool({ members: [SELF, 'member-0001'] });
    S.directory.configure({ listRows: () => db.listMachineRows(), isPoolMember: (id) => pool.isMember(id), selfInstanceId: () => SELF });
    const rowOf = () => db.listMachineRows().find((row) => row.instanceId === 'member-0001');

    // A FIRST key is the record's own pin — stored with no manifest proof needed.
    const first = await S.directory.applyMemberUpsert({
      member: { instanceId: 'member-0001', urls: [FIXED_URL], displayName: 'box', rev: 1, peer: { memberKey: firstKey, relayOrigins: ['https://relay.example.test'] } },
      db, pool, noteRegistryChanged: () => {},
    });
    assert.deepEqual(first, { applied: true, replayed: false });
    assert.equal(rowOf().peer.memberKey, firstKey, 'the first key landed');
    assert.equal(rowOf().recordRev, 1);

    // A DIFFERENT key on a roster write carries no `peerSource: 'manifest'`, so the store's pin rule
    // keeps the pinned key — while the record's own address facts still advance.
    const changed = await S.directory.applyMemberUpsert({
      member: { instanceId: 'member-0001', urls: [FIXED_URL], displayName: 'box', rev: 2, peer: { memberKey: secondKey, relayOrigins: [] } },
      db, pool, noteRegistryChanged: () => {},
    });
    assert.deepEqual(changed, { applied: true, replayed: false });
    assert.equal(rowOf().peer.memberKey, firstKey, 'a changed key is NOT stored without the member\'s own manifest');
    assert.equal(rowOf().recordRev, 2, 'the revision still advances');
  });
});
