'use strict';

// @test-inputs: ../lib/program/grants.js ../lib/program/watch.js ../lib/landing/owner-merge-authority.js ../lib/storage/program-store.js ../lib/migrations/v64-program-store.js

// Target naming in the owner's own spellings: a git remote NAME, and a machine's base name.
//
// An owner may state a standing order in their own spellings: a git remote name ("push to origin main")
// and a machine base name ("restart CTM on box-a"). CTM answered `pending` / `target_not_named`, because
// the target-naming rules demanded the URL text (which nobody types) and the full machine id (a name
// nobody says). No other rule
// changes: the standing phrase, the human row, the non-programmatic row and the no-force-push rule all
// still apply, and a standing target still needs its ref.
//
// Split out of tests/program-grants.test.js: that file had reached its 1500-line cap
// (tools/file-size-lint.js), and this block is self-contained apart from the `world()` fixture below.
//
// Tier: unit. The store is the real lib/storage/program-store.js over an in-memory better-sqlite3
// handle, the clock is injected and the config reads are the production `fs.promises` reader over a
// throwaway temp tree — this file never opens a port and never spawns a process.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const Database = require('better-sqlite3');

const { createProgramStore } = require('../lib/storage/program-store');
const grantsModule = require('../lib/program/grants');
const watch = require('../lib/program/watch');
const { attestOwnerMerge } = require('../lib/landing/owner-merge-authority');

const OPEN_DBS = [];
const TMP_ROOTS = [];
test.after(() => {
  for (const db of OPEN_DBS) db.close();
  // The temp repositories these tests build (never a checkout, never this repo's own `.git/config`).
  for (const root of TMP_ROOTS) {
    try {
      fs.rmSync(root, { recursive: true, force: true });
    } catch {
      /* expected: the runner's TMPDIR may already be gone at exit — nothing left to clean */
    }
  }
});

const EM = 'sess-em';
const TL = 'sess-tl';
const T0 = 1_700_000_000_000;
const ROW_AT = new Date(T0 - 60_000).toISOString();

// One program with a live TL lane and an EM, written through the real store, plus a mutable fake clock
// so "expired" is decided by the test and never by the wall clock. `ownerEvidence` is the owner-evidence
// reader seam; `charterJson` is the program's charter, which is where the remote aliases are read from.
function world({ ownerEvidence, charterJson = '{"goal_md":"go"}' } = {}) {
  const db = new Database(':memory:');
  OPEN_DBS.push(db);
  const store = createProgramStore({ getCoreDb: () => db });
  const mutate = (op, args) => store.mutate(op, args);
  const programId = mutate('programCreate', {
    slug: 'prog', title: 'Program', emCtmSessionId: EM, charterJson,
    createdAt: '2026-11-05T00:00:00.000Z',
  }).id;
  const ticketId = mutate('programLaneCreate', {
    programId, slug: 'lane', title: 'Lane', laneClass: 'implementation', whySession: 'multi_wp',
    scopeMd: 'scope', sourceMd: 'source', repoRoot: '/repo', ctmSessionId: TL,
    createdAt: '2026-11-05T00:00:00.000Z',
  }).ticket_id;
  mutate('programMemberUpsert', {
    ctmSessionId: TL, programId, role: 'tl', ticketId, joinedAt: '2026-11-05T00:00:00.000Z',
  });
  mutate('programMemberUpsert', {
    ctmSessionId: EM, programId, role: 'em', ticketId: null, joinedAt: '2026-11-05T00:00:00.000Z',
  });
  const clock = { t: T0 };
  const grants = grantsModule.createGrants({
    store: mutate, db, now: () => clock.t,
    ...(ownerEvidence ? { ownerEvidence } : {}),
  });
  return { db, store, mutate, grants, clock, programId, ticketId };
}

// The owner-evidence reader seam, recording the program ids it was asked for.
function evidenceDep({ transcriptRows = [], programmaticSubmissions = [], readyTargets = [] } = {}) {
  const calls = [];
  const programIds = [];
  const fn = (emSessionId, sinceIso, programId) => {
    calls.push({ emSessionId, sinceIso });
    programIds.push(programId);
    return { transcriptRows, programmaticSubmissions, readyTargets };
  };
  fn.calls = calls;
  fn.programIds = programIds;
  return fn;
}

function grantRow(db, id) {
  return db.prepare('SELECT * FROM program_grants WHERE id = ?').get(String(id));
}

// A SYNTHETIC standing-order sentence: invented wording that still names a remote alias/ref
// ("origin main") and machine base names ("box-a"/"box-b"/"box-c") the parser must read.
const OWNER_SPEECH = 'example standing order: you may push to origin main, merge example branches to'
  + ' main, and restart CTM on box-a, box-b and box-c when no session is mid-turn';
const TOOLS_SSH = 'git@github.com:example-owner/tools.git';
const TOOLS_HTTPS = 'https://GitHub.com/example-owner/tools/';
const TOOLS_REF = 'main';
const OWNER_SPEECH_ROW = { text: OWNER_SPEECH, at: ROW_AT, provenance: 'human', row_ref: 'row_owner' };

// One `.git/config` with TWO remotes for the SAME repository (ssh and https spellings) and a third for
// a different one — what a real checkout of this repo looks like, trimmed to the sections we read.
const TOOLS_GIT_CONFIG = [
  '[core]',
  '\trepositoryformatversion = 0',
  '[remote "origin"]',
  `\turl = ${TOOLS_SSH}`,
  '\tfetch = +refs/heads/*:refs/remotes/origin/*',
  '[remote "backup"]',
  `\turl = ${TOOLS_HTTPS}`,
  '[remote "oss"]',
  '\turl = git@github.com:example-owner/memda-oss.git',
  '[branch "main"]',
  '\tremote = origin',
  '',
].join('\n');

test('the owner\'s "push to origin main" attests the standing target whose URL is origin\'s', () => {
  assert.deepEqual(grantsModule.attestOwnerWords({
    quote: OWNER_SPEECH, action: 'git_push', target: { remote_url: TOOLS_SSH, ref: TOOLS_REF },
    transcriptRows: [OWNER_SPEECH_ROW], standing: true, remoteAliases: ['origin'],
  }), { ok: true, reason: 'ok', row_ref: 'row_owner', at: ROW_AT, bound: 'standing' }, 'named by the remote NAME');

  // Unchanged: the URL text itself still names the target, and the ref is still required.
  assert.equal(grantsModule.attestOwnerWords({
    quote: `from now on push to ${TOOLS_SSH} ${TOOLS_REF}`,
    action: 'git_push', target: { remote_url: TOOLS_SSH, ref: TOOLS_REF }, standing: true,
    transcriptRows: [{ text: `from now on push to ${TOOLS_SSH} ${TOOLS_REF}`, provenance: 'human' }],
  }).ok, true);
  assert.equal(grantsModule.attestOwnerWords({
    quote: 'from now on push to origin', action: 'git_push', target: { remote_url: TOOLS_SSH, ref: TOOLS_REF },
    transcriptRows: [{ text: 'from now on push to origin', provenance: 'human' }], standing: true, remoteAliases: ['origin'],
  }).reason, 'target_not_named', 'the ref is still required alongside the alias');
});

test('remoteNamesForUrl returns every remote whose URL is the target, in either spelling', () => {
  assert.deepEqual(grantsModule.remoteNamesForUrl(TOOLS_GIT_CONFIG, TOOLS_SSH), ['origin', 'backup']);
  assert.deepEqual(grantsModule.remoteNamesForUrl(TOOLS_GIT_CONFIG, TOOLS_HTTPS), ['origin', 'backup'],
    'the https spelling of origin/backup is the same repository');
  assert.deepEqual(grantsModule.remoteNamesForUrl(TOOLS_GIT_CONFIG, 'git@github.com:example-owner/memda-oss.git'), ['oss'],
    'a remote of ANOTHER repository is not returned for this target');
  assert.deepEqual(grantsModule.remoteNamesForUrl(TOOLS_GIT_CONFIG, 'git@github.com:nobody/nope.git'), []);
  assert.deepEqual(grantsModule.remoteNamesForUrl('', TOOLS_SSH), [], 'no config text, no names');
  assert.deepEqual(grantsModule.remoteNamesForUrl(TOOLS_GIT_CONFIG, ''), [], 'no target URL, no names');
  assert.deepEqual(grantsModule.remoteNamesForUrl('[remote "origin"', TOOLS_SSH), [], 'a truncated config is not a throw');
});

test('an empty or mismatched alias list, or a longer word, never names the target', () => {
  const reason = (quote, remoteAliases) => grantsModule.attestOwnerWords({
    quote, action: 'git_push', target: { remote_url: TOOLS_SSH, ref: TOOLS_REF },
    transcriptRows: [{ text: quote, at: ROW_AT, provenance: 'human', row_ref: 'r' }], standing: true, remoteAliases,
  }).reason;

  assert.equal(reason(OWNER_SPEECH, []), 'target_not_named', 'no aliases offered (the pre-change behaviour)');
  assert.equal(reason(OWNER_SPEECH, undefined), 'target_not_named');
  // The alias the quote uses maps to a DIFFERENT repository: the parser never returns it for this URL.
  const elsewhere = '[remote "origin"]\n\turl = git@github.com:example-owner/memda-oss.git\n';
  assert.deepEqual(grantsModule.remoteNamesForUrl(elsewhere, TOOLS_SSH), [], 'origin is not this URL in that config');
  assert.equal(reason(OWNER_SPEECH, grantsModule.remoteNamesForUrl(elsewhere, TOOLS_SSH)), 'target_not_named');
  // A remote name is a WHOLE word, exactly like the standing vocabulary.
  assert.equal(reason(OWNER_SPEECH.replace('origin main', 'origins main'), ['origin']), 'target_not_named');
  assert.equal(reason(OWNER_SPEECH.replace('origin main', 'originally main'), ['origin']), 'target_not_named');
});

test('machine base name: "box-a" names box-a-0001, "box-aside" does not, "box-c" is unchanged', () => {
  const names = (machine, quote) => grantsModule.quoteNamesTarget('restart_primary', { machine }, quote);
  assert.equal(names('box-a-0001', 'restart CTM on box-a'), true, 'the owner says the base name');
  assert.equal(names('box-a-0001', 'restart CTM on box-a-0001'), true, 'the full id still names it');
  assert.equal(names('box-a-0001', 'restart CTM on box-aside'), false, 'a longer word is not the name');
  assert.equal(names('box-a-0001', 'restart CTM on box-aing'), false);
  // Unchanged pre-change behaviour: the FULL machine string is still a substring test, so a longer
  // token that contains the whole id still names it. The new rule is the base name, and only as a word.
  assert.equal(names('box-a-0001', 'restart CTM on box-a-0001-extra'), true);
  assert.equal(names('box-c', OWNER_SPEECH), true, 'unchanged: the full machine string');
  assert.equal(names('box-b', 'restart CTM on box-b'), true);
  assert.equal(names('box-b', 'restart CTM on box'), false, 'no -<hex> suffix, so no base-name rule');
  assert.equal(names('', 'restart CTM on box-a'), false);
});

test('machine base name: the words reach an active restart_primary grant through requestGrant', async () => {
  const quote = 'restart CTM on box-a please';
  const w = world({ ownerEvidence: evidenceDep({
    transcriptRows: [{ text: quote, at: ROW_AT, provenance: 'human', row_ref: 'row_restart' }],
  }) });
  const added = await w.grants.requestGrant({
    programId: w.programId, emSessionId: EM, granteeSessionId: TL, action: 'restart_primary',
    target: { machine: 'box-a-0001', service: 'ctm' }, quote,
  });
  assert.equal(added.state, 'active', 'the owner says "box-a", the fleet id is box-a-0001');
  assert.equal((await w.grants.checkGrant({
    id: added.id, callerSessionId: TL, action: 'restart_primary', target: { machine: 'box-a-0001', service: 'ctm' },
  })).valid, true);
});

test('the production reader resolves "origin" from the program charter\'s repo roots', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'grants-remote-alias-'));
  TMP_ROOTS.push(root);
  // (a) a plain checkout: <root>/checkout/.git/config carries the remotes.
  const repo = path.join(root, 'checkout');
  fs.mkdirSync(path.join(repo, '.git'), { recursive: true });
  fs.writeFileSync(path.join(repo, '.git', 'config'), TOOLS_GIT_CONFIG);
  // (b) a worktree checkout: <root>/checkout-wt/.git is a FILE naming the shared gitdir, whose own
  // `commondir` file names the directory that really holds the config.
  const worktree = path.join(root, 'checkout-wt');
  const gitDir = path.join(repo, '.git', 'worktrees', 'checkout-wt');
  fs.mkdirSync(gitDir, { recursive: true });
  fs.writeFileSync(path.join(gitDir, 'commondir'), '../..\n');
  fs.mkdirSync(worktree);
  fs.writeFileSync(path.join(worktree, '.git'), `gitdir: ${gitDir}\n`);

  // The reader itself, on the two roots (and on roots that are not repositories at all). The reader is
  // ASYNC (fs.promises): one config read on the standing path must never block the main thread.
  assert.deepEqual(grantsModule.remoteNamesForUrl(await grantsModule.readGitConfigText(repo), TOOLS_SSH), ['origin', 'backup']);
  assert.equal(await grantsModule.readGitConfigText(worktree), TOOLS_GIT_CONFIG, 'the .git FILE is followed to the shared config');
  assert.equal(await grantsModule.readGitConfigText(path.join(root, 'absent')), '');
  assert.equal(await grantsModule.readGitConfigText(path.join(repo, '.git')), '', 'a git DIRECTORY with no config of its own reads as none');
  assert.equal(await grantsModule.readGitConfigText(''), '');

  // ...and the production path: the charter's repos are the only source of the names.
  const w = world({
    ownerEvidence: evidenceDep({ transcriptRows: [OWNER_SPEECH_ROW] }),
    charterJson: JSON.stringify({ goal_md: 'go', repos: [{ root: repo }, { root: worktree }, { root: path.join(root, 'absent') }, {}] }),
  });
  const added = await w.grants.requestGrant({
    programId: w.programId, emSessionId: EM, action: 'git_push', standing: true,
    target: { remote_url: TOOLS_SSH, ref: TOOLS_REF }, quote: OWNER_SPEECH,
  });
  assert.equal(added.state, 'active', 'the charter repo\'s remote name attests the owner\'s words');
  assert.equal(added.attestation.bound, 'standing');
  const row = grantRow(w.db, added.id);
  assert.equal(row.state, 'active');
  assert.equal(row.grantee_session_id, grantsModule.standingGrantee(w.programId));

  // A program whose charter holds NO repositories keeps the pre-change answer (fail closed).
  const bare = world({ ownerEvidence: evidenceDep({ transcriptRows: [OWNER_SPEECH_ROW] }) });
  const pending = await bare.grants.requestGrant({
    programId: bare.programId, emSessionId: EM, action: 'git_push', standing: true,
    target: { remote_url: TOOLS_SSH, ref: TOOLS_REF }, quote: OWNER_SPEECH,
  });
  assert.deepEqual({ state: pending.state, reason: pending.reason }, { state: 'pending', reason: 'target_not_named' });
});

// --- echo rule: a LATER submission quoting the owner's sentence must not refuse it ---------------
//
// A program-update notice injected into the same session can QUOTE an earlier owner sentence; such a
// notice is a carrying submission, but one made AFTER the human row cannot have produced it, so
// `memda_landing_owner_merge` with the owner's genuine words must still attest it.
//
// The rule (grants.js#submissionCouldHaveProducedRow): a carrying submission disqualifies a human row
// only when its `at` is no later than the row's own `at` plus ECHO_SKEW_MS — a relay records its
// submission before the PTY write. A missing or unparseable time on either side stays conservative.

const OWNER_AT_MS = Date.parse('2026-11-14T22:58:56.000Z');
const OWNER_AT = new Date(OWNER_AT_MS).toISOString();
const ECHO_ROW = { text: OWNER_SPEECH, at: OWNER_AT, provenance: 'human', row_ref: 'row_owner' };
const echoAt = (offsetMs) => new Date(OWNER_AT_MS + offsetMs).toISOString();
const ECHO_NOTICE_MS = 58 * 60 * 1000; // a gap between the owner's sentence and the later notice

// The standing path, so a passing verdict proves the rest of the function ran on the attested row.
const attestStanding = (programmaticSubmissions, transcriptRows = [ECHO_ROW]) => grantsModule.attestOwnerWords({
  quote: OWNER_SPEECH, action: 'git_push', target: { remote_url: TOOLS_SSH, ref: TOOLS_REF },
  transcriptRows, standing: true, remoteAliases: ['origin'], programmaticSubmissions,
});

test('echo: a carrying submission refuses only the human row it could have produced', () => {
  assert.equal(grantsModule.ECHO_SKEW_MS, 120000, 'the skew the echo rule uses');

  // The notice quotes the owner's sentence 58 minutes LATER — an echo, never the source.
  assert.deepEqual(
    attestStanding([{ text: `program update — the owner said: ${OWNER_SPEECH}`, at: echoAt(ECHO_NOTICE_MS) }]),
    { ok: true, reason: 'ok', row_ref: 'row_owner', at: OWNER_AT, bound: 'standing' },
    'a later echo cannot refuse the row the owner typed',
  );

  // The same words 5 s BEFORE the row, or 30 s after it, could have produced it — an injection.
  for (const offset of [-5000, 30000]) {
    assert.equal(
      attestStanding([{ text: OWNER_SPEECH, at: echoAt(offset) }]).reason, 'programmatic_match', `offset ${offset} ms`,
    );
  }
  // The boundary still refuses (`subAt <= rowAt + skew`); one millisecond past it does not.
  assert.equal(attestStanding([{ text: OWNER_SPEECH, at: echoAt(grantsModule.ECHO_SKEW_MS) }]).reason, 'programmatic_match');
  assert.equal(attestStanding([{ text: OWNER_SPEECH, at: echoAt(grantsModule.ECHO_SKEW_MS + 1) }]).reason, 'ok');

  // With no usable time on the SUBMISSION side, every ledger shape stays conservative.
  for (const entry of [
    { text: OWNER_SPEECH },
    { preview: OWNER_SPEECH },
    { text: '', textHash: grantsModule.submissionTextHash(OWNER_SPEECH) },
    { text: OWNER_SPEECH, at: 'not a time' },
  ]) {
    assert.equal(attestStanding([entry]).reason, 'programmatic_match', JSON.stringify(entry));
  }
  // ... and a human row with no usable `at` is disqualified whatever the submission says (unchanged).
  assert.equal(
    attestStanding([{ text: OWNER_SPEECH, at: echoAt(ECHO_NOTICE_MS) }], [{ text: OWNER_SPEECH, provenance: 'human', row_ref: 'row_owner' }]).reason,
    'programmatic_match', 'a row that cannot be dated cannot be cleared by the echo rule',
  );
});

test('echo: two human rows — the notice typed the LATER one, the owner keeps the earlier', () => {
  const laterAt = OWNER_AT_MS + 10 * 60 * 1000;
  const laterRow = { text: OWNER_SPEECH, at: new Date(laterAt).toISOString(), provenance: 'human', row_ref: 'row_typed' };
  // The carrying submission sits AT the later row: it really could have produced that one.
  const submissions = [{ text: OWNER_SPEECH, at: new Date(laterAt).toISOString() }];
  for (const rows of [[laterRow, ECHO_ROW], [ECHO_ROW, laterRow]]) {
    assert.deepEqual(
      attestStanding(submissions, rows),
      { ok: true, reason: 'ok', row_ref: 'row_owner', at: OWNER_AT, bound: 'standing' },
      'the first CLEAN human row is the one attested, whatever the array order',
    );
  }
});

test('echo through the owner-merge authority: the same rule decides a merge order', () => {
  const quote = 'merge fix/owner-words-echo into main when the gate is green';
  const row = { text: quote, at: OWNER_AT, provenance: 'human', row_ref: 'row_merge' };
  const notice = `program update — ruling revoked; the owner said: ${quote}`;
  assert.deepEqual(
    attestOwnerMerge({ quote, branch: null, transcriptRows: [row], programmaticSubmissions: [{ text: notice, at: echoAt(ECHO_NOTICE_MS) }] }),
    { ok: true, row_ref: 'row_merge', at: OWNER_AT },
    'the owner\'s genuine order still attests after CTM echoed it',
  );
  assert.deepEqual(
    attestOwnerMerge({ quote, branch: null, transcriptRows: [row], programmaticSubmissions: [{ text: notice, at: echoAt(30000) }] }),
    { ok: false, reason: 'programmatic_match' },
    'a submission 30 s after the row could still have produced it',
  );
});

test('echo in program-watch: a later echo never refuses the row that NAMES the session', async () => {
  const targetId = 'sess-watch-target';
  const text = `please watch ${targetId} and ask it for status`;
  const deps = (programmaticSubmissions) => ({
    now: () => OWNER_AT_MS,
    ownerEvidence: async () => ({
      transcriptRows: [{ text, at: OWNER_AT, provenance: 'human', row_ref: 'row_watch' }],
      programmaticSubmissions,
    }),
  });
  assert.deepEqual(
    await watch.ownerQuoteFor(targetId, EM, deps([{ text: `notice: ${text}`, at: echoAt(ECHO_NOTICE_MS) }])),
    { text, row_ref: 'row_watch', at: OWNER_AT },
    'the notice quoting the owner\'s own watch sentence is an echo',
  );
  assert.equal(await watch.ownerQuoteFor(targetId, EM, deps([{ text: `notice: ${text}`, at: echoAt(30000) }])), null);
  assert.equal(await watch.ownerQuoteFor(targetId, EM, deps([{ text: `notice: ${text}` }])), null, 'no `at` stays conservative');
});

// In program-watch, the
// consent read asks the ONE shared matcher (lib/program/owner-words-match.js#matchOwnerWordsRow),
// so CTM's own delivered envelope — the `[program …] N updates … To answer: Say "…"..` notice that
// appends the question's how_to_answer — is a CTM delivery, not a submission that produced the owner's
// row. The incident: the notice "carried" the owner's phrase and, sitting at or before the row, refused
// the owner's genuine words. The old mirror (watch.js#submissionCarries + a local could-have-produced)
// had no such exclusion; the shared rule does.
test('in program-watch, a CTM delivery notice carrying the owner\'s row does not refuse it', async () => {
  const targetId = 'sess-watch-target';
  const rowText = `go box-a restart ${targetId}`;
  // A CTM program notice (its first bytes are CTM's, so `classifyUserProvenance` calls it `peer`),
  // injected BEFORE the owner's row and quoting the row's own words.
  const notice = `[program prg_0000000000000000] 3 updates · owner question open\nTo answer: Say "${rowText}" (or "not now")..`;
  const deps = (programmaticSubmissions) => ({
    now: () => OWNER_AT_MS,
    ownerEvidence: async () => ({
      transcriptRows: [{ text: rowText, at: OWNER_AT, provenance: 'human', row_ref: 'row_watch' }],
      programmaticSubmissions,
    }),
  });
  assert.deepEqual(
    await watch.ownerQuoteFor(targetId, EM, deps([{ text: notice, at: echoAt(-60000) }])),
    { text: rowText, row_ref: 'row_watch', at: OWNER_AT },
    'a `[program …] N updates …` notice that merely quotes the row is a CTM delivery, never its producer',
  );
  // The seal KEEPS: the very same words in a NON-delivery entry that could have produced the row
  // (a composer `web.submit_prompt` line, a hash-only ledger row) still refuses it.
  assert.equal(
    await watch.ownerQuoteFor(targetId, EM, deps([{ text: rowText, at: echoAt(-60000) }])),
    null,
    'a non-delivery entry whose text IS the row still disqualifies it',
  );
});
