'use strict';

// @test-inputs: ../lib/program/board.js ../lib/program/board-compact.js ../lib/program/store-read.js ../lib/storage/program-store.js ../lib/storage/program-criteria-store.js ../lib/program/lane-evidence.js ../lib/program/lane-criteria.js ../lib/program/progress-ledger.js ../lib/env-flags.js ../../agent/skills/_templates/super-agent/VERSION ../../agent/skills/_templates/super-agent/released-sha256.json ../../agent/skills/_templates/super-agent/templates/claude/SKILL.md ../../agent/skills/_templates/super-agent/templates/codex/SKILL.md

// THE BOARD EFFICIENCY HALF — compact mode, the 5-deep report history and the ruling hashes — plus the
// skill-parity claims.
//
//   - the SA skill carries the review duty, and its released hashes match the templates on disk;
//   - the codex twin is the claude twin modulo the `$`/`/` invocation form;
//   - {compact:true} is one line per lane, needs_em lanes stay in full, and over a 17-lane fixture
//     the serialised compact board is ≤ 40 % of the full board (BOTH numbers printed);
//   - every lane row carries reports[] of length ≤ 5, newest first, matching REPORTS_PER_LANE;
//   - a member at the current ruling version gets {id,version,hash}; an older one gets the words.
//
// TIER: unit. A real in-memory program store (the real store ops and the real ensure-only columns), the
// real buildBoard — no port, no process, nothing written in the tree. The flag is set inside a test
// body and restored in `finally`, never at module level.

const assert = require('node:assert/strict');
const { test, after } = require('node:test');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const Database = require('better-sqlite3');

const { buildBoard, buildBoardForEm, REPORTS_PER_LANE } = require('../lib/program/board');
const {
  compactBoard, laneLine, evidenceVerdict, criteriaProgress, rulingHash, LANE_LINE_SEPARATOR,
} = require('../lib/program/board-compact');
const { createProgramStore } = require('../lib/storage/program-store');
const { serializeCriteria } = require('../lib/storage/program-criteria-store');
const { resolveAgentDir } = require('@memda/shared/repo-root.js');

const EM = 'sess-em';
const T0 = Date.parse('2026-11-16T21:00:00.000Z');
const MIN = 60_000;
const LANE_COUNT = 17;
/** Two of the seventeen lanes need the EM; the rest are quiet — the usual shape of a program. */
const NEEDS_EM = Object.freeze({ 'lane-2': 'unverified_ready', 'lane-4': 'stalled' });
const CRITERIA = Object.freeze([
  'The compact board renders one line per quiet lane',
  'A lane whose latest ledger fact is needs_em keeps its full row',
  'The ruling hashes match the verbatim text of the same ruling',
]);

const OPEN_DBS = [];
after(() => {
  for (const db of OPEN_DBS) db.close();
});

const iso = (ms) => new Date(ms).toISOString();

/** The flag is set for ONE body and restored, never at module level. AWAITED, not returned. */
async function withFlag(value, fn) {
  const saved = process.env.CTM_PROGRAM_BOARD_COMPACT;
  process.env.CTM_PROGRAM_BOARD_COMPACT = value;
  try {
    return await fn();
  } finally {
    if (saved === undefined) delete process.env.CTM_PROGRAM_BOARD_COMPACT;
    else process.env.CTM_PROGRAM_BOARD_COMPACT = saved;
  }
}

/**
 * One program, its EM, `LANE_COUNT` lanes and their reports — every row written through the REAL store
 * (never a hand-written INSERT), so the board reads what the producers write. Five reports per lane, in
 * newest-first `at` order; lanes 0 and 2 carry the EM's criteria with a newest mapping; lane 4 carries
 * SEVEN reports (the history truncation); lane 1 and lane 3 are the two the ledger flags.
 */
function world({ laneCount = LANE_COUNT } = {}) {
  const db = new Database(':memory:');
  OPEN_DBS.push(db);
  const store = createProgramStore({ getCoreDb: () => db });
  store.ensureOnce(db);
  const mutate = (op, args) => store.mutate(op, args);
  const programId = mutate('programCreate', {
    slug: 'prog-compact', title: 'Program Compact', emCtmSessionId: EM, charterJson: '{"goal_md":"go"}', createdAt: iso(T0),
  }).id;
  // The EM is at the CURRENT program ruling version (set below, once the rulings exist) — the caught-up
  // reader of the ruling-hash test. `rulingsSeenVersion` is written through the store's own member op.
  const lanes = [];
  for (let index = 0; index < laneCount; index += 1) {
    const slug = `lane-${index + 1}`;
    const ctmSessionId = `sess-tl-${index + 1}`;
    const ticketId = mutate('programLaneCreate', {
      programId, slug, title: `${slug} title`, laneClass: 'implementation', whySession: 'multi_wp',
      scopeMd: 'scope', sourceMd: 'source', repoRoot: '/repo', ctmSessionId, createdAt: iso(T0),
      harness: 'claude-code', stallCount: index === 3 ? 3 : 0,
      doneCriteriaJson: index === 0 || index === 2 ? serializeCriteria(CRITERIA.map((text, i) => ({ id: `C${i + 1}`, text }))) : null,
    }).ticket_id;
    mutate('programMemberUpsert', { ctmSessionId, programId, role: 'tl', ticketId, joinedAt: iso(T0) });
    // A lane's reports: the newest maps the criteria for lanes 0 and 2 (2 of 3 met, 1 unreported).
    const reports = index === 4 ? 7 : REPORTS_PER_LANE;
    for (let reportIndex = 0; reportIndex < reports; reportIndex += 1) {
      const newest = reportIndex === 0;
      const mapsCriteria = (index === 0 || index === 2) && newest;
      mutate('programReportAppend', {
        ticketId, ctmSessionId, state: newest ? 'ready' : 'progress',
        summary: `${slug} report ${reportIndex}: ${'the lane says what it did and why '.repeat(3)}`,
        at: iso(T0 - reportIndex * MIN),
        criteriaJson: mapsCriteria ? JSON.stringify([
          { id: 'C1', met: true, evidence: 'test/program-board-compact.test.js' },
          { id: 'C2', met: true, evidence: 'test/program-board-compact.test.js' },
          { id: 'C3', met: null, evidence: null },
        ]) : null,
      });
    }
    lanes.push({ ticketId, ctmSessionId, slug });
  }
  return { db, store, mutate, programId, lanes };
}

/** The ledger row, as lib/program/watchdog-wiring.js#createProgressLedgerTick enqueues it. */
function ledgerRow(w, { lanes = w.lanes, at = T0 } = {}) {
  const facts = lanes.map((lane) => {
    const reason = NEEDS_EM[lane.slug] || null;
    return {
      ticket_id: lane.ticketId, slug: lane.slug, stage: { stage: 'working' },
      progressing: true, looping: false, waiting_on: null,
      needs_em: reason !== null, reason, since: reason === null ? null : iso(at - 20 * MIN),
    };
  });
  const needs = facts.filter((fact) => fact.needs_em).length;
  return w.mutate('programEventEnqueue', {
    programId: w.programId, targetCtmSessionId: EM, kind: 'program.ledger',
    payloadJson: JSON.stringify({
      reason: needs ? 'needs_em' : 'quiet', tick_ms: 900_000, at: iso(at),
      lanes: facts, needs_em_count: needs, suppressed_count: facts.length - needs, dropped_rows: 5,
    }),
    nextRetryAtMs: at, createdAtMs: at,
  });
}

/** Two rulings with long verbatim bodies: one program scope (what the watermark orders) and one global. */
function addRulings(w) {
  const programWord = 'Every lane that lands its work names the landing job id in its ready report. '.repeat(4);
  const globalWord = 'A global ruling body long enough to wrap onto several lines. '.repeat(4);
  return {
    program: w.mutate('programRulingAdd', { scope: w.programId, textVerbatim: programWord, saidAt: iso(T0), filedBySession: EM }),
    global: w.mutate('programRulingAdd', { scope: 'global', textVerbatim: globalWord, saidAt: iso(T0), filedBySession: EM }),
    programWord,
    globalWord,
  };
}

/** The EM's member row at `rulingsSeenVersion` (the store op preserves everything else). */
function setWatermark(w, version) {
  return w.mutate('programMemberUpsert', {
    ctmSessionId: EM, programId: w.programId, role: 'em', ticketId: null, rulingsSeenVersion: version, joinedAt: iso(T0),
  });
}

const laneOf = (board, slug) => board.lanes.find((row) => row && row.slug === slug);

// =============================================================================================
// The pure line — the four fields, in their fixed order
// =============================================================================================

test('one line is `slug · stage · evidence verdict · criteria met/total · needs_em reason`', () => {
  assert.equal(LANE_LINE_SEPARATOR, ' · ');
  const row = {
    slug: 'lane-7', ticket_id: 'tk_7', stage: { stage: 'working' },
    evidence: { jobs: [{ id: 'job_9', state: 'landed' }], on_main: null, verifier: { state: 'unknown' }, unverified_ready: false, stale: false },
    criteria: [{ met: true }, { met: true }, { met: null }],
  };
  assert.equal(laneLine(row, { needs_em: true, reason: 'unverified_ready' }),
    'lane-7 · working · job job_9 landed · criteria 2/3 · needs_em unverified_ready');
  // A quiet lane carries no needs_em segment at all, and a lane with no criteria says so rather than 0/0.
  assert.equal(laneLine({ slug: 'lane-8', stage: { stage: 'ended' }, evidence: null, criteria: [] }, null),
    'lane-8 · ended · no evidence · criteria none');
  // The verdict vocabulary, weakest claim last (the unverified-ready flag is the token the EM must not miss).
  assert.equal(evidenceVerdict({ jobs: [], on_main: true }), 'on main');
  assert.equal(evidenceVerdict({ jobs: [], on_main: null, verifier: { state: 'green' } }), 'verifier green');
  assert.equal(evidenceVerdict({ jobs: [], on_main: null, verifier: { state: 'unknown' }, unverified_ready: true }), 'UNVERIFIED');
  assert.equal(evidenceVerdict({ jobs: [], on_main: null, unverified_ready: false, stale: false }), 'declared');
  assert.equal(evidenceVerdict({ stale: true }), 'no evidence');
  assert.equal(evidenceVerdict(null), 'no evidence');
  // Never throws on a half-built row: the board is read on paths that can hand in anything.
  assert.equal(typeof laneLine(undefined, undefined), 'string');
  assert.equal(criteriaProgress(null), null);
});

test('a ruling hash is sha256 over the verbatim words, 16 hex chars, and differs per ruling', () => {
  const a = rulingHash('first ruling body');
  assert.equal(a, rulingHash('first ruling body'), 'the same words hash the same');
  assert.notEqual(a, rulingHash('a different ruling body'));
  assert.match(a, /^[0-9a-f]{16}$/);
  assert.equal(rulingHash(undefined), rulingHash(''), 'an absent value is the empty string, never a throw');
  assert.equal(compactBoard({ lanes: [] }).compact, true);
});

// =============================================================================================
// The compact board over a 17-lane fixture, both numbers printed
// =============================================================================================

test('over 17 lanes the compact board is ≤ 40 % of the full board, one line per quiet lane', () => {
  const w = world();
  ledgerRow(w);
  const full = buildBoard(w.db, w.programId, { readerSessionId: EM });
  const compact = buildBoard(w.db, w.programId, { readerSessionId: EM, compact: true });

  assert.equal(full.compact, undefined, 'the default read is unchanged');
  assert.equal(compact.compact, true);
  assert.equal(compact.lanes.length, LANE_COUNT, 'one entry per lane, quiet or not');
  const lines = compact.lanes.filter((entry) => typeof entry === 'string');
  const expanded = compact.lanes.filter((entry) => typeof entry === 'object');
  assert.equal(lines.length, LANE_COUNT - Object.keys(NEEDS_EM).length, 'a quiet lane is one string');
  assert.equal(expanded.length, Object.keys(NEEDS_EM).length, 'a lane that needs the EM keeps its full row');
  // The lanes keep the board's own order (listLanes' created_at, ticket_id): the expansion changes the
  // ENCODING of an entry, never its position.
  assert.deepEqual(
    compact.lanes.filter((entry) => typeof entry === 'object').map((row) => row.slug).sort(),
    Object.keys(NEEDS_EM).sort(),
    'the expanded entries are exactly the lanes the ledger flags',
  );
  for (let index = 0; index < full.lanes.length; index += 1) {
    const row = full.lanes[index];
    const entry = compact.lanes[index];
    if (row.needs_em) assert.deepEqual(entry.slug, row.slug, `${row.slug}: expanded in place`);
    else assert.equal(typeof entry, 'string', `${row.slug}: one line, in place`);
  }
  for (const row of expanded) {
    assert.equal(row.needs_em, true);
    assert.equal(row.needs_em_reason, NEEDS_EM[row.slug], `${row.slug}: the reason is the ledger's own`);
    assert.equal(Array.isArray(row.reports), true, 'an expanded lane carries the report history too');
  }
  for (const line of lines) assert.ok(line.includes(LANE_LINE_SEPARATOR), `a line is a line: ${line}`);

  const fullBytes = Buffer.byteLength(JSON.stringify(full), 'utf8');
  const compactBytes = Buffer.byteLength(JSON.stringify(compact), 'utf8');
  const ratio = compactBytes / fullBytes;
  console.log(`[board-compact] full board ${fullBytes} bytes; compact board ${compactBytes} bytes; ratio ${(ratio * 100).toFixed(1)} % (≤ 40 %)`);
  assert.ok(ratio <= 0.4, `the compact board must be ≤ 40 % of the full board, was ${(ratio * 100).toFixed(1)} %`);
  assert.ok(fullBytes > 5000, `sanity: the fixture's full board is a real payload (${fullBytes} bytes)`);
});

test('the program block carries the ledger stamps; no tick ⇒ null, never a fabricated zero', () => {
  const w = world();
  const before = buildBoard(w.db, w.programId, {});
  assert.equal(before.ledger, null, 'no tick has run: the block says so');
  ledgerRow(w);
  const after = buildBoard(w.db, w.programId, {});
  assert.deepEqual(after.ledger, {
    last_tick_at: iso(T0),
    next_tick_at: iso(T0 + 900_000),
    needs_em_count: Object.keys(NEEDS_EM).length,
    suppressed_count: LANE_COUNT - Object.keys(NEEDS_EM).length,
  });
});

test('a compact board never disagrees with the full board — same rows, same stage, same evidence', () => {
  const w = world();
  ledgerRow(w);
  // A fixed evidence clock: `evidence.read_at` is the ONE field the record stamps at read time, and two
  // reads would otherwise differ by a millisecond — the comparison below is about the ROWS, not the clock.
  const clock = { evidenceReaders: { now: () => T0 } };
  const full = buildBoard(w.db, w.programId, clock);
  const compact = buildBoard(w.db, w.programId, { ...clock, compact: true });
  assert.equal(compact.lanes.length, full.lanes.length);
  for (let index = 0; index < full.lanes.length; index += 1) {
    const row = full.lanes[index];
    const entry = compact.lanes[index];
    if (row.needs_em) {
      assert.deepEqual(entry, row, `${row.slug}: an expanded lane IS the full row, not a copy of some of it`);
      continue;
    }
    assert.equal(entry, laneLine(row, null), `${row.slug}: the line is derived from this very row`);
  }
});

// =============================================================================================
// The 5-deep report history
// =============================================================================================

test(`every lane row carries reports[] of length ≤ ${REPORTS_PER_LANE}, newest first`, () => {
  const w = world();
  const board = buildBoard(w.db, w.programId, {});
  for (const row of board.lanes) {
    assert.ok(Array.isArray(row.reports), `${row.slug}: reports[] is present`);
    assert.ok(row.reports.length <= REPORTS_PER_LANE, `${row.slug}: at most ${REPORTS_PER_LANE} reports`);
    for (let index = 1; index < row.reports.length; index += 1) {
      assert.ok(row.reports[index - 1].at > row.reports[index].at, `${row.slug}: newest first`);
    }
    assert.deepEqual(Object.keys(row.reports[0]).sort(), ['at', 'state', 'summary'], 'state/summary/at, nothing else');
  }
  // Lane 5 has SEVEN reports: the board reads five, and the newest one is first (the truncation is the
  // reader's, not a second rule written here).
  const seven = laneOf(board, 'lane-5');
  assert.equal(seven.reports.length, REPORTS_PER_LANE);
  assert.match(seven.reports[0].summary, /report 0:/, 'the newest report is first');
  assert.equal(seven.reports[0].state, 'ready');
  const stored = w.db.prepare('SELECT COUNT(*) AS n FROM program_reports WHERE ticket_id = ?').get(seven.ticket_id).n;
  assert.equal(stored, 7, 'the fixture really stored seven: the cap is the board read');
});

// =============================================================================================
// Rulings by id+version+hash once the words have reached the reader
// =============================================================================================

test('a reader at the current version gets {id,version,hash}; an older one gets the words', () => {
  const w = world();
  const rulings = addRulings(w);
  setWatermark(w, rulings.program.version);

  const caughtUp = buildBoard(w.db, w.programId, { readerSessionId: EM });
  assert.equal(caughtUp.rulings.length, 2);
  for (const ruling of caughtUp.rulings) {
    assert.deepEqual(Object.keys(ruling).sort(), ['hash', 'id', 'version'], 'exactly id, version, hash');
    assert.equal(ruling.version, 1);
    const words = rulingHash(ruling.id === rulings.program.id ? rulings.programWord : rulings.globalWord);
    assert.equal(ruling.hash, words, 'the hash is over the ruling\'s own verbatim text');
    assert.equal('text_verbatim' in ruling, false, 'the words are not re-sent to a reader that has them');
  }

  // One version behind (or no reader at all — the hub page's identity-less read): today's verbatim rows.
  setWatermark(w, 0);
  const behind = buildBoard(w.db, w.programId, { readerSessionId: EM });
  assert.equal(behind.rulings.length, 2);
  for (const ruling of behind.rulings) {
    assert.equal(typeof ruling.text_verbatim, 'string');
    assert.ok(ruling.text_verbatim.length > 100, 'the ruling\'s words arrive in full');
    assert.equal('hash' in ruling, false);
  }
  const anonymous = buildBoard(w.db, w.programId, {});
  assert.equal(typeof anonymous.rulings[0].text_verbatim, 'string', 'no reader ⇒ verbatim');

  // The EM-scoped read is the one read that KNOWS its reader, so it is the one that hashes.
  setWatermark(w, rulings.program.version);
  const asEm = buildBoardForEm(w.db, w.programId, EM);
  assert.deepEqual(asEm.rulings.map((ruling) => Object.keys(ruling).sort()), [['hash', 'id', 'version'], ['hash', 'id', 'version']]);
});

// =============================================================================================
// The flag — with the surface off the board is the board from before the compact surface
// =============================================================================================

test('the flag off: no reports[], no needs_em keys, no ledger block, verbatim rulings, compact ignored', async () => {
  await withFlag('0', async () => {
    const w = world();
    ledgerRow(w);
    const rulings = addRulings(w);
    setWatermark(w, rulings.program.version);
    const board = buildBoard(w.db, w.programId, { readerSessionId: EM, compact: true });
    assert.equal(board.compact, undefined, 'compact is not honoured with the surface off');
    assert.equal(Object.prototype.hasOwnProperty.call(board, 'ledger'), false);
    for (const row of board.lanes) {
      const keys = Object.keys(row);
      assert.equal(keys.includes('reports'), false, `${row.slug}: no report history with the flag off`);
      assert.equal(keys.includes('needs_em'), false);
      assert.equal(keys.includes('needs_em_reason'), false);
    }
    assert.equal(typeof board.rulings[0].text_verbatim, 'string', 'the flag off re-sends the words');
  });
});

test('the flag defaults ON in source (boolFlag(name, true)) and its read is per-call', () => {
  const { boardCompactEnabled } = require('../lib/program/board-compact');
  const saved = process.env.CTM_PROGRAM_BOARD_COMPACT;
  try {
    delete process.env.CTM_PROGRAM_BOARD_COMPACT;
    assert.equal(boardCompactEnabled(), true, 'unset ⇒ ON');
    process.env.CTM_PROGRAM_BOARD_COMPACT = '0';
    assert.equal(boardCompactEnabled(), false, '0 ⇒ OFF');
    process.env.CTM_PROGRAM_BOARD_COMPACT = '';
    assert.equal(boardCompactEnabled(), true, "'' ⇒ ON (the source default)");
  } finally {
    if (saved === undefined) delete process.env.CTM_PROGRAM_BOARD_COMPACT;
    else process.env.CTM_PROGRAM_BOARD_COMPACT = saved;
  }
});

// =============================================================================================
// The SA skill's review duty, its released hashes and the codex twin
// =============================================================================================

const SKILL_ROOT = path.join(resolveAgentDir(__dirname), 'skills', '_templates', 'super-agent');
const skillText = (agent) => fs.readFileSync(path.join(SKILL_ROOT, 'templates', agent, 'SKILL.md'), 'utf8');
const VERSION = fs.readFileSync(path.join(SKILL_ROOT, 'VERSION'), 'utf8').trim();

test('the SA skill carries the EM review duty — evidence, criteria[], correction, landing status', () => {
  for (const agent of ['claude', 'codex']) {
    const text = skillText(agent);
    assert.match(text, /^## Review what the lane hands in$/m, `${agent}: the section must exist`);
    assert.match(text, /`evidence` is CTM's own record of the hand-in/, `${agent}: lane.evidence must be named`);
    assert.match(text, /`criteria` is the definition of done you agreed at handoff/, `${agent}: criteria[] must be named`);
    assert.match(text, /`kind: 'correction'`/, `${agent}: the correction kind must be named`);
    assert.match(text, /`memda_landing_status`/, `${agent}: the manual landing check must be named`);
    assert.match(text, /Never close a lane `completed` on prose/, `${agent}: the no-close-on-prose rule in words`);
    assert.match(text, /`accept_unverified_reason`/, `${agent}: the unverified path must be named`);
    assert.match(text, /`adopted_closed`/, `${agent}: the adoption outcome must be named`);
    assert.match(text, /`evidence\.review`/, `${agent}: the reviewer's verdict must be read for risky/design lanes`);
    assert.match(text, /`done_criteria` at create/, `${agent}: the criteria duty at create`);
    assert.match(text, /Your queue is the `program\.ledger` push/, `${agent}: the ledger push is the queue`);
    assert.match(text, /names the `landing_job_id` on its `ready` report/, `${agent}: TLs name the landing job id`);
    // The lines the new duty contradicts are gone (a retired alert name is no longer the EM's cue).
    assert.equal(text.includes('`lane_ready_open` or `idle_done` alert'), false, `${agent}: the retired alerts`);
  }
});

test('the released hashes match the templates on disk, under the version in VERSION', () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(SKILL_ROOT, 'released-sha256.json'), 'utf8'));
  assert.equal(manifest.schema, 1);
  for (const agent of ['claude', 'codex']) {
    const sha = crypto.createHash('sha256').update(fs.readFileSync(path.join(SKILL_ROOT, 'templates', agent, 'SKILL.md'))).digest('hex');
    assert.ok(Object.prototype.hasOwnProperty.call(manifest[agent], sha),
      `${agent}: the current SKILL.md is not in released-sha256.json — run node tools/delegate-skill-released-hashes.js --dir super-agent --write`);
    assert.equal(manifest[agent][sha], VERSION, `${agent}: the hash is recorded under VERSION ${VERSION}`);
  }
});

test('the codex twin is the claude twin modulo the `$`/`/` invocation form', () => {
  // The frontmatter is harness-shaped (codex has no user-invocable/argument-hint), and codex carries one
  // extra line naming the claude invocation — both are the invocation form, nothing else is allowed.
  const CODEX_ONLY_LINE = /^Invoke with `.*` \(`.*` is the Claude Code form\)\.$/;
  const body = (text) => {
    const withoutFrontmatter = String(text).replace(/^---\n[\s\S]*?\n---\n/, '');
    // `$ctm:sa` / `/ctm:sa` / bare `sa` are the same skill name; only the sigil differs per harness.
    const canonical = withoutFrontmatter
      .replace(/(?<![\w:])([/$])ctm:(\w[\w-]*)/g, '$2')
      .replace(/(?<![\w:])([/$])(sa|delegate|design-doc|tl-commit|box-gate|fleet-sync)\b/g, '$2');
    return canonical.split('\n').filter((line) => line.trim() !== '' && !CODEX_ONLY_LINE.test(line));
  };
  const claude = body(skillText('claude'));
  const codex = body(skillText('codex'));
  const drift = claude.filter((line, index) => line !== codex[index]);
  assert.equal(codex.length, claude.length, `the twins carry a different number of prose lines (${claude.length} vs ${codex.length})`);
  assert.deepEqual(drift, [], 'every differing line must be an invocation-form line — see the normalisation above');
  assert.ok(/\$(ctm:)?sa/.test(skillText('codex')), 'sanity: the codex form is the `$` one');
  assert.equal(/\$(ctm:)?sa/.test(skillText('claude')), false, 'sanity: the claude form is the `/` one');
});

// =============================================================================================
// A lane that NAMES an unlanded job still shows the unverified-ready token
// =============================================================================================

test('the evidence verdict appends UNVERIFIED to a named job while the unverified-ready flag stands', () => {
  // The named job is unlanded (queued): the verdict names the job AND the flag the EM must not miss.
  assert.equal(evidenceVerdict({ jobs: [{ id: 'job_1', state: 'queued' }], unverified_ready: true }),
    'job job_1 queued UNVERIFIED');
  // An unreadable state (a remote machine, an empty repo_root) reads as no state at all, still flagged.
  assert.equal(evidenceVerdict({ jobs: [{ id: 'job_1', state: null }], unverified_ready: true }),
    'job job_1 UNVERIFIED');
  // A landed job is byte-identical to before the fix — the flag no longer stands.
  assert.equal(evidenceVerdict({ jobs: [{ id: 'job_1', state: 'landed' }], unverified_ready: false }),
    'job job_1 landed');
});
