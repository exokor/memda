'use strict';

// Owner profile facts.
//
// Every PROFILE_PREDICATE_RULES row classifies its positives and rejects decoys.
// The readOwnerProfile fixture — aliases, no-entity rows, supersession/expiry, conflicts,
//      the read-only handle, and "no value ever reaches a log line".
// Scale — a deterministic property, never a wall-clock budget: the same slots come back at 2k
//      and 20k rows (decoy predicates included) and the read scans the same bounded row count, so
//      the mechanism does not degrade with brain growth.
//
// The read-only-handle tests own their own isolated fixture: the test closes the brain singleton and reopens it
// through a {readonly:true} handle, so it must never share state with the read-only assertions above
// (the first version of this file let one case's close/reopen strand another's read with a closed DB).
//
// All values are SYNTHETIC (example street, 555-01xx phone). No real personal values anywhere.

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');
const { cloneDb } = require('../tests/helpers/temp-brain-db');
const brain = require('../brain');
const agentMemoryTools = require('../lib/agent-memory-tools');
const createOwnerProfile = require('../brain/owner-profile');
const { PROFILE_PREDICATE_RULES, PROFILE_SLOTS, PROFILE_SLOT_WORDS, PERSONAL_ADMIN_CUES, SLOT_WORD_SLOTS, selectInjectionSlots } = require('../brain/owner-profile');

const OWNER_NAME = 'Synthetic Owner';
const OWNER_ENTITY = 'ent-synthetic-owner';
const SPOUSE_NAME = 'Synthetic Spouse';
const HOME_ADDRESS = '1 Example Street, Springfield';
const OLD_ADDRESS = '2 Old Example Road, Springfield';
const EXPIRED_ADDRESS = '8 Expired Close';
const MOBILE = '+1 555 010 0100';

const INSERT_SQL = `INSERT INTO knowledge
    (id, category, subject, predicate, object, confidence, source_memory_ids, first_seen, last_confirmed,
     status, valid_from, valid_to, subject_entity_id)
  VALUES (@id, @category, @subject, @predicate, @object, @confidence, @source_memory_ids, @first_seen,
          @last_confirmed, @status, @valid_from, @valid_to, @subject_entity_id)`;

function seedRow(target, over = {}) {
  const now = over.last_confirmed || '2026-10-16T00:00:00.000Z';
  target.prepare(INSERT_SQL).run({
    id: over.id || `ow-${Math.random().toString(36).slice(2)}`,
    category: over.category || 'personal',
    subject: over.subject || OWNER_NAME,
    predicate: over.predicate,
    object: over.object,
    confidence: over.confidence ?? 0.8,
    source_memory_ids: over.source_memory_ids || null,
    first_seen: over.first_seen || now,
    last_confirmed: now,
    status: over.status || 'active',
    valid_from: over.valid_from || null,
    valid_to: over.valid_to || null,
    subject_entity_id: over.subject_entity_id === undefined ? OWNER_ENTITY : over.subject_entity_id,
  });
}

// The shared fixture for the read-only assertions. Reproducible against any open handle.
function seedStandardFixture(target) {
  // three address rows, two distinct values: the newest (2026-10-16) wins, the older one is an
  // alternative, and a third row repeats the newest value (it must not become a second alternative).
  seedRow(target, { id: 'adr-new', predicate: 'home address', object: HOME_ADDRESS, last_confirmed: '2026-10-16T00:00:00.000Z', source_memory_ids: JSON.stringify(['mem-1']) });
  seedRow(target, { id: 'adr-old', predicate: 'has home address', object: OLD_ADDRESS, last_confirmed: '2026-09-30T00:00:00.000Z' });
  seedRow(target, { id: 'adr-dup', predicate: 'address', object: HOME_ADDRESS, last_confirmed: '2026-06-23T00:00:00.000Z' });
  // A User personal info row with NO entity link.
  seedRow(target, { id: 'tel-upi', subject: 'User personal info', predicate: 'has mobile number', object: MOBILE, last_confirmed: '2026-06-23T00:00:00.000Z', subject_entity_id: null });
  seedRow(target, { id: 'spouse-name', predicate: 'spouse_name', object: SPOUSE_NAME, last_confirmed: '2026-04-21T00:00:00.000Z' });
  // A SUPERSEDED row with the NEWEST timestamp, and a row that EXPIRED inside the current
  // window (valid_to 2026-11-01) yet carries a later last_confirmed than the live value.
  seedRow(target, { id: 'adr-superseded', predicate: 'home address', object: '9 Superseded Way', last_confirmed: '2027-01-01T00:00:00.000Z', status: 'superseded' });
  seedRow(target, { id: 'adr-expired', predicate: 'home address', object: EXPIRED_ADDRESS, last_confirmed: '2026-12-30T00:00:00.000Z', valid_to: '2026-11-01T00:00:00.000Z' });
  // a decoy "meta fact" of the incident shape: same categories, a predicate no rule matches.
  seedRow(target, { id: 'decoy', subject: 'User personal info', predicate: 'filled_fields', object: 'name, city, phone', subject_entity_id: null });
}

// Isolated tests need their own dir + singleton state; run `fn(dbPath)` against a fresh fixture and
// always close the brain and remove the dir, whatever `fn` does.
function withIsolatedFixture(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-owner-profile-iso-'));
  try {
    const local = cloneDb(dir, { brainModule: brain });
    brain.setOwner('name', OWNER_NAME);
    seedStandardFixture(local);
    return fn(brain.getDbPath());
  } finally {
    try { brain.closeDb(); } catch { /* expected: a test body may have closed the singleton already */ }
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

// The personal-admin selector. PURE — no db, no brain, no flag; the
// "both a cue AND a slot word" rule is the whole of it, so it is asserted directly here.
describe('owner profile: selectInjectionSlots', () => {
  it('the two rule tables are frozen and SLOT_WORD_SLOTS keys ARE the slot-word vocabulary', () => {
    assert.equal(Object.isFrozen(PERSONAL_ADMIN_CUES), true);
    assert.equal(Object.isFrozen(SLOT_WORD_SLOTS), true);
    for (const slots of Object.values(SLOT_WORD_SLOTS)) assert.equal(Object.isFrozen(slots), true);
    // The drift guard: the table can never grow a word the vocabulary does not have, or lose one.
    assert.deepEqual(Object.keys(SLOT_WORD_SLOTS), [...PROFILE_SLOT_WORDS]);
    assert.equal(Object.keys(SLOT_WORD_SLOTS).every((word) => typeof word === 'string' && word), true);
  });

  it('admin is true ONLY when a personal-admin cue AND a slot word are both present', () => {
    const both = selectInjectionSlots('please fill in the form with my address and mobile');
    assert.equal(both.admin, true);
    assert.deepEqual(both.slots, ['adr.home', 'adr.work', 'tel.mobile']);
  });

  it('a slot word alone is NOT enough — the answer to an ordinary question stays uninjected', () => {
    const slotOnly = selectInjectionSlots('what is my phone number again?');
    assert.equal(slotOnly.admin, false);
    assert.deepEqual(slotOnly.slots, ['tel.mobile', 'tel.home', 'tel.work'], 'the word is still NAMED, so the slots resolve');
  });

  it('a cue alone is NOT enough — nothing is named, so there is nothing to inject', () => {
    for (const prompt of ['can you register us for the workshop?', 'I booked the slot earlier', 'renew the subscription']) {
      const cueOnly = selectInjectionSlots(prompt);
      assert.equal(cueOnly.admin, false, prompt);
      assert.deepEqual(cueOnly.slots, [], prompt);
    }
  });

  it('decoys: a profile word inside an unrelated engineering phrase never fires', () => {
    const decoys = [
      'fix the phone send menu',                  // a slot word, but no personal-admin cue
      'book review of the address parser code',   // the compound noun, not the booking verb
      'the address book club meets on friday',    // "book club" again, beside an address
      'open the book review for the address parser',
      'our address book store migration is done', // "book store" heads a compound noun too
    ];
    for (const prompt of decoys) assert.equal(selectInjectionSlots(prompt).admin, false, prompt);
    // …and the same sentence WITHOUT the compound noun IS a booking turn.
    assert.equal(selectInjectionSlots('book the address change appointment').admin, true);
  });

  it('the account / member-id words name no enumerable slot, so they alone inject nothing', () => {
    const account = selectInjectionSlots('apply for the account');
    assert.equal(account.admin, true, 'the cue and a slot word are both there');
    assert.deepEqual(account.slots, [], 'but the word names no enumerable slot');
    assert.deepEqual(selectInjectionSlots('fill in my member id').slots, []);
    assert.deepEqual(SLOT_WORD_SLOTS.account, []);
    assert.deepEqual(SLOT_WORD_SLOTS['member id'], []);
  });

  it('a missing, empty or non-string prompt is never admin', () => {
    for (const value of [undefined, null, '', '   ', 42, {}, []]) {
      assert.deepEqual(selectInjectionSlots(value), { admin: false, slots: [] }, JSON.stringify(value));
    }
    assert.deepEqual(selectInjectionSlots(), { admin: false, slots: [] });
  });
});

// The candidate builder. The profile facts are CANDIDATES the verifier judges, never a block — the matrix
// pins the fail-closed set and the shape (id/text/kind/slot) the verifier and `_recallBrief` read.
// All values are SYNTHETIC (555-010x, "1 Example St").
describe('owner profile: ownerProfileCandidates', () => {
  const { ownerProfileCandidates } = require('../lib/agent-memory-owner-profile');
  const FAKE_ADR = '1 Example St';
  const FAKE_MOBILE = '555-0100';
  // A reader that holds adr.home and tel.mobile only (work phone, work address, email are missing).
  const reader = () => ({ slots: [
    { slot: 'adr.home', value: FAKE_ADR, knowledge_id: 'k-adr', alternatives: [] },
    { slot: 'tel.mobile', value: FAKE_MOBILE, knowledge_id: 'k-tel', alternatives: [] },
  ] });
  const ADMIN = 'fill in the form with my home address and phone number';
  const base = { surface: 'automatic', sessionRole: 'owner', query: ADMIN, abstained: false, readProfile: reader };

  it('builds one candidate per NAMED slot the read holds a value for, in the _slotLine shape', () => {
    const out = ownerProfileCandidates(base);
    // "address" -> adr.home/adr.work, "phone" -> tel.mobile/home/work: five slots named, two held.
    assert.deepEqual(out.map((c) => c.slot), ['adr.home', 'tel.mobile']);
    assert.equal(out[0].id, 'k-adr');
    assert.equal(out[0].kind, 'owner_profile');
    assert.equal(out[0].text, `- adr.home: ${FAKE_ADR}`);
    assert.equal(out[0].summary, `adr.home: ${FAKE_ADR}`, 'summary drops the leading list marker but keeps the line');
    assert.equal(out[1].id, 'k-tel');
    assert.equal(out[1].text, `- tel.mobile: ${FAKE_MOBILE}`);
    // The renderer/verifier read these fields off every recalled note; the candidate matches them.
    for (const c of out) {
      assert.equal(typeof c.id, 'string');
      assert.equal(c.revision, 1);
      assert.equal(c.status, 'active');
      assert.equal(c.provenance, null);
      assert.deepEqual(c.sources, []);
      assert.equal(c.title, '## Owner profile (personal admin)');
    }
  });

  it('a coding prompt naming a slot word but NO personal-admin cue still builds a candidate (the cue no longer decides)', () => {
    // "phone"/"register"/"form" appear in ordinary coding prompts. The old keyword gate required a cue
    // AND a slot word; the verifier now decides, so the fact is OFFERED even without a cue.
    const out = ownerProfileCandidates({ ...base, query: 'apply the fix to the phone register form handler' });
    assert.deepEqual(out.map((c) => c.slot), ['tel.mobile']);
    assert.equal(out[0].text, `- tel.mobile: ${FAKE_MOBILE}`);
  });

  it('returns [] for a non-owner role or a non-automatic surface (fail closed)', () => {
    for (const role of ['lane', 'worker', 'other', '', null, undefined]) {
      assert.deepEqual(ownerProfileCandidates({ ...base, sessionRole: role }), [], `role=${JSON.stringify(role)}`);
    }
    for (const surface of ['explicit', 'chat', '', null, undefined]) {
      assert.deepEqual(ownerProfileCandidates({ ...base, surface }), [], `surface=${JSON.stringify(surface)}`);
    }
  });

  it('returns [] when the turn names no slot word, or only an empty-slot word', () => {
    assert.deepEqual(ownerProfileCandidates({ ...base, query: 'what is my writing style' }), []);
    // "account"/"member id" are cue+slot words that name NO enumerable slot, so nothing is read.
    assert.deepEqual(ownerProfileCandidates({ ...base, query: 'apply for the account' }), []);
  });

  it('returns [] when the planner abstained', () => {
    assert.deepEqual(ownerProfileCandidates({ ...base, abstained: true }), []);
  });

  it('returns [] when MEMDA_INJECT_OWNER_PROFILE=0', () => {
    const previous = process.env.MEMDA_INJECT_OWNER_PROFILE;
    try {
      process.env.MEMDA_INJECT_OWNER_PROFILE = '0';
      assert.deepEqual(ownerProfileCandidates(base), []);
    } finally {
      if (previous === undefined) delete process.env.MEMDA_INJECT_OWNER_PROFILE;
      else process.env.MEMDA_INJECT_OWNER_PROFILE = previous;
    }
  });

  it('returns [] when the reader throws, and lets no id or value escape as a throw', () => {
    let called = 0;
    const out = ownerProfileCandidates({ ...base, readProfile: () => { called += 1; throw new Error('boom'); } });
    assert.deepEqual(out, []);
    assert.equal(called, 1, 'the reader is attempted exactly once');
    assert.deepEqual(ownerProfileCandidates({ ...base, readProfile: null }), []);
    assert.deepEqual(ownerProfileCandidates({ ...base, readProfile: 'not a function' }), []);
  });

  it('a named slot the reader does not hold a value for is dropped (never a "(no stored value)" candidate)', () => {
    const out = ownerProfileCandidates({ ...base, query: 'fill in the form with my employer' });
    assert.deepEqual(out, [], 'org.employer was named but the read holds no value for it');
  });
});

describe('owner profile: PROFILE_PREDICATE_RULES', () => {
  const CASES = [
    // rule: adr.home
    ['has home address', 'owner', 'adr.home'], ['address', 'owner', 'adr.home'], ['lives at', 'owner', 'adr.home'],
    ['is addressing', 'owner', null], ['IP address', 'owner', null],
    // rule: adr.work
    ['has work address', 'owner', 'adr.work'], ['office address', 'owner', 'adr.work'],
    ['has home address', 'owner', 'adr.home'],
    // rule: tel.mobile
    ['has mobile number', 'owner', 'tel.mobile'], ['cell phone', 'owner', 'tel.mobile'], ['mobile', 'owner', 'tel.mobile'],
    ['phone number', 'owner', 'tel.home'],
    // rule: tel.home
    ['phone number', 'owner', 'tel.home'], ['telephone', 'owner', 'tel.home'], ['home phone', 'owner', 'tel.home'],
    ['mobile number', 'owner', 'tel.mobile'],
    // rule: tel.work
    ['work phone number', 'owner', 'tel.work'], ['office telephone', 'owner', 'tel.work'],
    ['phone-reconnect-delta-sync', 'owner', null], ['scheduled a phone call at', 'owner', null],
    // rule: email.personal
    ['email', 'owner', 'email.personal'], ['has email address', 'owner', 'email.personal'], ['personal email', 'owner', 'email.personal'],
    ['work email', 'owner', 'email.work'],
    // rule: email.work
    ['work email address', 'owner', 'email.work'], ['office email', 'owner', 'email.work'],
    ['email', 'owner', 'email.personal'],
    // rule: org.employer
    ['works at', 'owner', 'org.employer'], ['is_employed_by', 'owner', 'org.employer'], ['employer', 'owner', 'org.employer'],
    ['worked at', 'owner', null],
    // rule: title
    ['has title', 'owner', 'title'], ['job title', 'owner', 'title'], ['works as', 'owner', 'title'],
    ['titled', 'owner', null],
    // rule: bday
    ['has birthday', 'owner', 'bday'], ['born on', 'owner', 'bday'],
    ['birthday party', 'owner', null],
    // rule: related.spouse.name
    ['spouse_name', 'owner', 'related.spouse.name'], ['married to', 'owner', 'related.spouse.name'], ['is married to', 'owner', 'related.spouse.name'],
    ['was married to', 'owner', null],
    // rule: related.child.name
    ['has child', 'owner', 'related.child.name'], ['parent of', 'owner', 'related.child.name'],
    ['childhood', 'owner', null],
    // rule: related.spouse.org (spouse-subject rows only)
    ['works at', 'spouse', 'related.spouse.org'], ['employer', 'spouse', 'related.spouse.org'],
    ['works at', 'owner', 'org.employer'],
    // rule: account.*.id
    ['Northwind member ID', 'owner', 'account.northwind.id'], ['Acme account number', 'owner', 'account.acme.id'],
    ['Zeta policy id', 'owner', 'account.zeta.id'],
    ['member id', 'owner', null],
    // rule: account.*.email
    ['Northwind account email', 'owner', 'account.northwind.email'],
    ['account email', 'owner', null],
    // decoys that must never classify
    ['filled_fields', 'owner', null], ['includes fields', 'owner', null], ['is filled from', 'owner', null],
    ['is set to', 'owner', null], ['has phone number changed', 'owner', null], ['', 'owner', null],
  ];

  for (const [predicate, subject, expected] of CASES) {
    it(`classifies ${JSON.stringify(predicate)} (${subject}) -> ${expected}`, () => {
      const result = createOwnerProfile({ getDb: () => { throw new Error('the rule table needs no db'); } })
        .classifyProfilePredicate(predicate, subject);
      assert.equal(result ? result.slot : null, expected, `predicate ${JSON.stringify(predicate)}`);
    });
  }

  it('every rule row has at least one positive case in this table', () => {
    const covered = new Set();
    for (const [, subject, expected] of CASES) if (expected) covered.add(`${subject}:${expected}`);
    for (const rule of PROFILE_PREDICATE_RULES) {
      // An issuer-templated row (`account.*.id`) can never be covered by its own literal name; its
      // concrete expansions (`account.northwind.id`, ...) share the `account.` head before the `*`.
      const head = `${rule.subject}:${rule.slot.split('*')[0]}`;
      const ok = covered.has(`${rule.subject}:${rule.slot}`)
        || (rule.slot.includes('*') && [...covered].some(entry => entry.startsWith(head)));
      assert.ok(ok, `rule ${rule.slot} (${rule.subject}) has no positive case`);
    }
  });

  it('PROFILE_SLOTS is derived from the rule table (no drift) and PROFILE_SLOT_WORDS is non-empty', () => {
    for (const rule of PROFILE_PREDICATE_RULES.filter(r => !r.slot.includes('*'))) {
      assert.ok(PROFILE_SLOTS.includes(rule.slot), `${rule.slot} missing from PROFILE_SLOTS`);
    }
    assert.ok(PROFILE_SLOT_WORDS.length > 0);
  });
});

describe('owner profile: readOwnerProfile fixture', () => {
  let tmpDir;
  let profile;

  before(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-owner-profile-'));
    const db = cloneDb(tmpDir, { brainModule: brain });
    brain.setOwner('name', OWNER_NAME);
    seedStandardFixture(db);
    profile = brain.readOwnerProfile();
  });

  after(() => {
    try { brain.closeDb(); } catch { /* expected: this fixture never closes it early */ }
    if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  const slotOf = (name, result = profile) => result.slots.find(slot => slot.slot === name);

  it('adr.home is the newest of three rows, with exactly one alternative', () => {
    const home = slotOf('adr.home');
    assert.ok(home, 'adr.home present');
    assert.equal(home.value, HOME_ADDRESS);
    assert.equal(home.knowledge_id, 'adr-new');
    assert.deepEqual(home.alternatives.map(a => a.value), [OLD_ADDRESS]);
    assert.deepEqual(home.source_memory_ids, ['mem-1']);
    assert.equal(home.confidence, 0.8);
  });

  it('tel.mobile comes from the entity-less User personal info row', () => {
    const tel = slotOf('tel.mobile');
    assert.ok(tel, 'tel.mobile present');
    assert.equal(tel.value, MOBILE);
    assert.equal(tel.knowledge_id, 'tel-upi');
    assert.deepEqual(tel.alternatives, []);
  });

  it('related.spouse.name is returned; a requested non-PROFILE_SLOTS slot is reported missing', () => {
    assert.equal(slotOf('related.spouse.name').value, SPOUSE_NAME);
    assert.ok(profile.missing.includes('related.spouse.org'));
    // A `slots` subset returns exactly the requested slots (plus classification-discovered
    // issuer-templated ones, of which this fixture has none) — never the whole profile.
    const asked = brain.readOwnerProfile({ slots: ['related.spouse.org', 'adr.home'] });
    assert.deepEqual(asked.missing, ['related.spouse.org']);
    assert.deepEqual(asked.slots.map(slot => slot.slot), ['adr.home']);
  });

  it('a superseded or expired row is never the current value', () => {
    const home = slotOf('adr.home');
    assert.notEqual(home.value, '9 Superseded Way');
    assert.notEqual(home.value, EXPIRED_ADDRESS);
    assert.ok(!home.alternatives.some(a => a.value === '9 Superseded Way' || a.value === EXPIRED_ADDRESS));
    assert.equal(home.knowledge_id, 'adr-new');
  });

  it('the meta decoy never becomes a slot', () => {
    assert.ok(!profile.slots.some(slot => slot.value === 'name, city, phone'));
    assert.ok(!profile.slots.some(slot => slot.knowledge_id === 'decoy'));
  });

  it('includeConflicts:false drops alternatives but keeps the current value', () => {
    const quiet = brain.readOwnerProfile({ includeConflicts: false });
    const home = quiet.slots.find(slot => slot.slot === 'adr.home');
    assert.equal(home.value, HOME_ADDRESS);
    assert.deepEqual(home.alternatives, []);
  });

  it('asOf: the read honours the valid_to window (a row expired now is current inside its window)', () => {
    const nowRead = brain.readOwnerProfile({ slots: ['adr.home'] });
    assert.equal(nowRead.slots.length, 1);
    assert.equal(nowRead.slots[0].value, HOME_ADDRESS);
    // 2026-10-01 is inside adr-expired's window (valid_to 2026-11-01); being the newest
    // last_confirmed it is then the current value — proof the asOf bound is actually applied.
    const thenRead = brain.readOwnerProfile({ slots: ['adr.home'], asOf: '2026-10-01T00:00:00.000Z' });
    assert.equal(thenRead.slots.length, 1);
    assert.equal(thenRead.slots[0].value, EXPIRED_ADDRESS);
    assert.equal(thenRead.slots[0].knowledge_id, 'adr-expired');
  });

  it('the slot vocabulary is vCard-shaped and the read reports what it scanned', () => {
    assert.ok(PROFILE_SLOTS.includes('adr.home'));
    assert.ok(PROFILE_SLOTS.includes('tel.mobile'));
    assert.ok(PROFILE_SLOTS.includes('related.spouse.org'));
    assert.ok(profile.scanned >= 5);
    assert.equal(profile.owner.name, OWNER_NAME);
    assert.equal(profile.owner.entityId, OWNER_ENTITY);
  });
});

describe('owner profile: read-only handle and log hygiene', () => {
  it('a {readonly:true} handle serves the read and writes nothing', () => {
    withIsolatedFixture((dbPath) => {
      brain.closeDb(); // flush the seeding writes so the size sampled below is the settled one
      const before = fs.statSync(dbPath).size;
      const roDb = new Database(dbPath, { readonly: true, fileMustExist: true });
      try {
        assert.equal(roDb.readonly, true);
        const roProfile = createOwnerProfile({ getDb: () => roDb });
        const read = roProfile.readOwnerProfile();
        assert.equal(read.slots.find(slot => slot.slot === 'adr.home').value, HOME_ADDRESS);
        assert.equal(read.slots.find(slot => slot.slot === 'tel.mobile').value, MOBILE);
        roDb.prepare('SELECT 1').get(); // still usable
        assert.throws(() => roDb.exec('DELETE FROM knowledge'), /readonly/i, 'a readonly handle must refuse a write');
      } finally {
        roDb.close();
      }
      assert.equal(fs.statSync(dbPath).size, before, 'readonly read must not grow the file');
    });
  });

  it('no profile value reaches any log line', () => {
    withIsolatedFixture(() => {
      const seen = [];
      const originals = {};
      for (const level of ['log', 'info', 'warn', 'error', 'debug']) {
        originals[level] = console[level];
        console[level] = (...args) => { seen.push(args.map(String).join(' ')); };
      }
      try {
        const read = brain.readOwnerProfile();
        assert.ok(read.slots.length > 0, 'the hygiene assertion is only meaningful over a non-empty read');
      } finally {
        for (const level of ['log', 'info', 'warn', 'error', 'debug']) console[level] = originals[level];
      }
      const joined = seen.join('\n');
      for (const value of [HOME_ADDRESS, OLD_ADDRESS, EXPIRED_ADDRESS, MOBILE, SPOUSE_NAME]) {
        assert.equal(joined.includes(value), false, `log line leaked ${value}`);
      }
    });
  });
});

describe('owner profile: household leg and scale', () => {
  let bigDir;

  after(() => {
    try { brain.closeDb(); } catch { /* expected: closeDb is idempotent-ish across the two fixtures */ }
    if (bigDir) fs.rmSync(bigDir, { recursive: true, force: true });
  });

  it('a spouse-subject row resolves to related.spouse.org (household leg)', () => {
    bigDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-owner-profile-household-'));
    const local = cloneDb(bigDir, { brainModule: brain });
    brain.setOwner('name', OWNER_NAME);
    local.prepare(`INSERT INTO knowledge (id, category, subject, predicate, object, confidence, first_seen, last_confirmed, status, subject_entity_id)
      VALUES ('sp-name','relationship',?, 'spouse_name', ?, 0.9, '2026-04-21', '2026-04-21', 'active', ?)`).run(OWNER_NAME, SPOUSE_NAME, OWNER_ENTITY);
    local.prepare(`INSERT INTO knowledge (id, category, subject, predicate, object, confidence, first_seen, last_confirmed, status, subject_entity_id)
      VALUES ('sp-org','work',?, 'works at', 'Example Corp', 0.9, '2026-04-22', '2026-04-22', 'active', NULL)`).run(SPOUSE_NAME);

    const read = brain.readOwnerProfile();
    const org = read.slots.find(slot => slot.slot === 'related.spouse.org');
    assert.ok(org, 'related.spouse.org resolved from the spouse-subject row');
    assert.equal(org.value, 'Example Corp');
    assert.ok(!read.missing.includes('related.spouse.org'));
  });

  it('the same slots come back at 2k and 20k rows, and the read scans a bounded row set', () => {
    // A DETERMINISTIC scale property, never a wall-clock budget: the read is bounded by
    // category + subject, so growing the filler from 2k to 20k rows changes neither the returned
    // slots nor the number of rows the read scans. The incident's decoy meta-fact predicates are
    // present in both populations, so a top-k window or an unscoped scan would show up as a drifted
    // slot set or a growing `scanned`.
    const seedDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-owner-profile-scale-'));
    try {
      const local = cloneDb(seedDir, { brainModule: brain });
      brain.setOwner('name', OWNER_NAME);
      local.prepare(`INSERT INTO knowledge (id, category, subject, predicate, object, confidence, first_seen, last_confirmed, status, subject_entity_id)
        VALUES ('big-adr','personal',?, 'home address', ?, 0.9, '2026-10-16', '2026-10-16', 'active', ?)`).run(OWNER_NAME, HOME_ADDRESS, OWNER_ENTITY);
      local.prepare(`INSERT INTO knowledge (id, category, subject, predicate, object, confidence, first_seen, last_confirmed, status, subject_entity_id)
        VALUES ('big-tel','personal',?, 'has mobile number', ?, 0.9, '2026-06-23', '2026-06-23', 'active', NULL)`).run('User personal info', MOBILE);
      local.prepare(`INSERT INTO knowledge (id, category, subject, predicate, object, confidence, first_seen, last_confirmed, status, subject_entity_id)
        VALUES ('big-sp','relationship',?, 'spouse_name', ?, 0.9, '2026-04-21', '2026-04-21', 'active', ?)`).run(OWNER_NAME, SPOUSE_NAME, OWNER_ENTITY);

      const insert = local.prepare(`INSERT INTO knowledge (id, category, subject, predicate, object, confidence, first_seen, last_confirmed, status, subject_entity_id)
        VALUES (?, 'personal', ?, ?, ?, 0.5, '2026-01-01', '2026-01-01', 'active', NULL)`);
      const decoyPredicates = ['filled_fields', 'includes fields', 'is filled from', 'is set to', 'is addressing', 'IP address'];
      const addFillers = (from, to) => local.transaction(() => {
        for (let i = from; i < to; i += 1) {
          const predicate = i % 100 < 1 ? decoyPredicates[i % decoyPredicates.length] : `note ${i} about work`;
          insert.run(`filler-${i}`, `Synthetic Person ${i % 500}`, predicate, `value ${i}`);
        }
      }).immediate();

      addFillers(0, 2000);
      const small = brain.readOwnerProfile();
      addFillers(2000, 20000);
      const big = brain.readOwnerProfile();

      const projection = (profile) => profile.slots
        .map(slot => ({ slot: slot.slot, value: slot.value }))
        .sort((a, b) => a.slot.localeCompare(b.slot));
      assert.deepEqual(projection(small), projection(big), 'the returned slots do not change with brain size');
      assert.equal(small.scanned, big.scanned, 'the row scan is bounded by category + subject, not by total rows');
      assert.equal(big.scanned, 3, 'exactly the three owner rows classify, whatever the filler count');
      assert.deepEqual(projection(big), [
        { slot: 'adr.home', value: HOME_ADDRESS },
        { slot: 'related.spouse.name', value: SPOUSE_NAME },
        { slot: 'tel.mobile', value: MOBILE },
      ]);
    } finally {
      try { brain.closeDb(); } catch { /* expected: the finally path must not mask the assertion */ }
      fs.rmSync(seedDir, { recursive: true, force: true });
    }
  });
});

// ── The owner-profile
// facts as verifier CANDIDATES at the `executeRecall` seam. Moved here from
// agent-memory-recall-planner.test.js (that file is pinned at its 1500-line cap); the fixture helpers
// are COPIED, not imported. All values are synthetic (555-01xx, "1 Example Street").
describe('owner-profile facts through executeRecall + the verifier seam', () => {
  const SESSION = 'ctm-fixture-session-owner-profile';
  const REPO = '/repo/fixture/owner-profile';
  const OWNER = 'Test User'; const HOME = '1 Example Street, Springfield'; const MOBILE = '555-0101';
  const ADMIN = 'fill in the form with my address and phone number';
  const ROWS = [['profile-adr', OWNER, 'home address', HOME], ['profile-tel', 'User personal info', 'has mobile number', MOBILE]];

  const scopeRow = () => ({
    ok: true, session_id: SESSION, provider_session_id: `${SESSION}-provider`,
    repository_id: REPO, process_generation: 1, client: 'claude',
  });
  const note = (id) => ({ id, revision: `rev-${id}`, kind: 'preference', scope: { kind: 'repository', id: REPO }, sources: [] });
  const localRecall = (ids = ['local-note-1']) => ({ status: 'ok', notes: ids.map(note), diagnostics: [], observation: null });
  // A minimal renderer that DELIVERS both the notes and the situation facts; every retained case
  // here swaps in the REAL renderer (`realBriefing`) so a kept candidate renders its `summary` line.
  function briefingFormat({ notes = [], situation = null } = {}) {
    const noteIds = notes.map((entry) => entry.id);
    const factIds = (Array.isArray(situation) ? situation : []).map((fact) => fact.id);
    return { text: [...noteIds.map((id) => `NOTE:${id}`), ...factIds.map((id) => `FACT:${id}`)].join('\n'), included_ids: [...noteIds, ...factIds], omitted_count: 0 };
  }
  function makeDeps({ local = null, planComplete = null, verifyComplete = null } = {}) {
    const deps = {
      ctmContextClient: { agentMemoryScope: async () => scopeRow() },
      recall: { recallAgentMemory: async (args) => (typeof local === 'function' ? local(args) : localRecall()) },
      briefing: { format: briefingFormat },
    };
    if (typeof planComplete === 'function') deps.planComplete = planComplete;
    if (typeof verifyComplete === 'function') deps.verifyComplete = verifyComplete;
    return { deps };
  }
  const recall = (deps, args = {}, surface = 'automatic') => agentMemoryTools.executeRecall(
    deps, { parent_agent_session_id: SESSION, query: 'which indentation style do I prefer', ...args },
    surface === 'automatic' ? { memoryTelemetry: { surface: 'automatic' } } : {},
  );
  const planJson = (value) => ({ content: JSON.stringify(value) });

  let dir = null;
  before(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-owner-profile-candidates-'));
    const local = cloneDb(dir); brain.setOwner('name', OWNER);
    const sql = `INSERT INTO knowledge (id, category, subject, predicate, object, confidence, first_seen, last_confirmed, status, subject_entity_id) VALUES (?, 'personal', ?, ?, ?, 0.9, '2026-10-16', '2026-10-16', 'active', NULL)`;
    for (const row of ROWS) local.prepare(sql).run(...row); // synthetic values only
  });
  after(() => {
    try { brain.closeDb(); } catch { /* expected: the fixture brain may already be closed by the runner */ }
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  });

  const planned = async () => planJson({ need_memory: true, queries: ['alpha'] }); // does NOT abstain
  const declined = async () => planJson({ need_memory: false }); // a decline: the planner abstains
  const emptyLocal = () => ({ status: 'ok', notes: [], diagnostics: [], observation: null });
  const oneRecall = () => ({
    status: 'ok', diagnostics: [], observation: null,
    notes: [{ id: 'recall-1', revision: 1, kind: 'preference', summary: 'a recalled preference', scope: { kind: 'repository', id: REPO }, sources: [] }],
  });
  // The verifier seam labels candidates BY POSITION. The profile candidates are PREPENDED to the recall
  // notes, so position 0 is the first profile fact; `labelFor(i)` decides each. The count is read from
  // the verifier's own user content (the same `[n]` positions it shows the model).
  const seamByPosition = (labelFor = () => 'relevant') => async ({ messages }) => {
    const content = (messages && messages[0] && messages[0].content) || '';
    const count = (content.match(/^\[\d+\]/gm) || []).length;
    return { content: JSON.stringify({ labels: Array.from({ length: count }, (_, i) => labelFor(i)) }) };
  };
  // The REAL briefing, so a kept candidate renders through the production renderer, not a second stub.
  const realBriefing = require('../context/agent-memory-briefing');
  const run = (role, query = ADMIN, surface = 'automatic', { local = emptyLocal, plan = planned, seam = seamByPosition() } = {}) => {
    const { deps } = makeDeps({ planComplete: plan, local, verifyComplete: seam });
    deps.briefing = { format: realBriefing.format };
    return recall(deps, { query, ...(role === null ? {} : { session_role: role }) }, surface);
  };

  it('a kept profile candidate renders its line; the k = 1 cap withholds the rest', async () => {
    const out = await run('owner');
    assert.equal(out.status, 'ok');
    assert.ok(out.prompt_context.includes(`adr.home: ${HOME}`), out.prompt_context);
    // "address" -> adr.home/adr.work, "phone" -> tel.mobile/home/work: two facts are held, but the
    // verifier keeps at most ONE note in rank order — the first profile fact wins the single slot.
    assert.deepEqual(out.included_ids, ['profile-adr'], 'exactly the first-ranked profile fact is delivered');
    assert.ok(Array.isArray(out.shadow_ids) && out.shadow_ids.includes('profile-tel'), 'the beyond-cap kept fact is withheld for the judge');
    assert.equal(out.prompt_context.includes(MOBILE), false, 'the beyond-cap fact is NOT rendered');
  });

  it('a coding prompt naming "phone"/"apply"/"register" cannot surface the profile fact when the verifier withholds', async () => {
    // A code turn "apply the fix to the phone register form handler" can carry the
    // owner phone fact at rank 0, unverified. The candidate is still OFFERED (no cue gate), but the
    // verifier seam here withholds position 0 — so no profile line renders and the id rides in shadow_ids.
    const out = await run('owner', 'apply the fix to the phone register form handler', 'automatic', {
      local: oneRecall,
      seam: seamByPosition((i) => (i === 0 ? 'irrelevant' : 'relevant')),
    });
    assert.equal(out.prompt_context.includes(MOBILE), false, out.prompt_context);
    assert.equal(out.prompt_context.includes('profile-tel'), false, 'no profile line at all');
    assert.ok(out.shadow_ids.includes('profile-tel'), 'the withheld profile fact is still graded by the judge');
    assert.ok(out.prompt_context.includes('recall-1'), 'the ordinary recalled note is delivered');
  });

  it('a planner abstain builds no profile candidate and renders nothing', async () => {
    const out = await run('owner', ADMIN, 'automatic', { plan: declined });
    assert.equal(out.observation.plan_outcome, 'declined');
    assert.equal(out.prompt_context.includes(HOME), false, out.prompt_context);
    assert.deepEqual(out.included_ids, []);
    assert.equal(out.shadow_ids, undefined, 'no candidate was built, so nothing rides the shadow arm');
  });
});
