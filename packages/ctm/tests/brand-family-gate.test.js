'use strict';

// The GATED
// family predicate (`packages/shared/brand-family.js`) and the session-id prefix fix (`packages/shared/session-id.js`).
//
// THE INERTNESS CONTRACT, which is what this file is mostly about. The fleet auto-applies and
// auto-restarts onto each new main, so the mixed-build tolerance must be dormant until a machine opts
// in: `CTM_BRAND_WINDOW` is read through the shared parser with def:false, and with it absent (or
// '0') every value here is exactly what it was before the change — `familyEquals` is plain equality,
// `tolerantSpellings` is `[name]`, and the session-id prefix list is the single tools prefix.
//
// The tests below pin the two states of the two new predicates; another pins the gate itself (default OFF,
// the flag named once, no raw environment read in the module); the last pins the prefix list.
//
// Every brand spelling in this file is DERIVED — from the module's own `SESSION_ID_PREFIX` and from
// the brand table through `familySpellings` — never written as a second literal (the export renames
// a literal, so a hand-written one would prove nothing). The one place that names literal values
// ('memda-diary' / 'memda-diary') they are, in tools, exactly `${SESSION_ID_PREFIX}diary` and
// `${otherFamilyPrefix()}diary` — and in the OSS export that second value is respelled into this
// build's OWN brand, which is why every peer below comes off the table instead.
//
// TIER: unit (`tests/`) — no db, no server, no git spawn, no in-tree write.

// Point MEMDA_LEGACY_BRAND_FILE at the made-up test brand BEFORE any product module loads (the legacy
// brand is private data read at run time; a test must never spell the product's former one).
require('./helpers/legacy-brand-fixture');

const assert = require('node:assert/strict');
const path = require('node:path');
const { after, before, test } = require('node:test');

const brandFamily = require('@memda/shared/brand-family');
const sessionId = require('@memda/shared/session-id');
const memdaTranscript = require('../lib/memda-transcript');
const sessionDiscoveryProjects = require('../lib/session-discovery-projects');
const { readLogicalSource } = require('./helpers/source-slice');
// The A4 readers (packages/ctm/bin/ctm-server-source.js): a file the split codemod moved code out of
// reads back as its joined logical text, any other file as itself — the idiom the sibling source-reading
// tests use, so a site's assertions see the same code in either layout.
const { readCtmSource } = require('./helpers/ctm-server-source');

const FLAG = 'CTM_BRAND_WINDOW';
const BRAND_FAMILY_MODULE = 'packages/shared/brand-family.js';

/** The prefix this build mints — spelt once, by the module whose job it is to decide it. */
const CURRENT_PREFIX = sessionId.SESSION_ID_PREFIX;

/** The OTHER family's prefixes for the same name, derived from the brand table through the family
 *  reader — never written as a literal (the export renames a literal, so a hand-written peer becomes
 *  this build's OWN spelling and proves nothing). The reader answers this build's own spelling first
 *  and one variant per family, so what follows it is the other family's spelling(s): in the tools tree
 *  `familySpellings('memda-')` is `['memda-','memda-']`, while in the OSS export the destination
 *  family's list holds four position-aligned spellings and all four are peers. */
function otherFamilyPrefixes(prefix = CURRENT_PREFIX) {
  return brandFamily.familySpellings(prefix).filter((spelling) => spelling !== prefix);
}

/** One representative peer prefix — the first the reader names. Used where ONE peer is enough: a name
 *  that must compare equal, an id a peer family minted. */
function otherFamilyPrefix() {
  const others = otherFamilyPrefixes();
  assert.ok(others.length >= 1, `the brand table names an other family for ${CURRENT_PREFIX}`);
  return others[0];
}

/** One name in the two families, derived from the pair 'memda-diary' / 'memda-diary'. */
const NAME = `${CURRENT_PREFIX}diary`;
const PEER_NAME = `${otherFamilyPrefix()}diary`;

/** Force the flag for one test and return the restore fn (never at module scope,
 *  and the restore runs even when the body throws because every caller uses try/finally). */
function setWindowFlag(value) {
  const previous = process.env.CTM_BRAND_WINDOW;
  if (value === undefined) delete process.env.CTM_BRAND_WINDOW;
  else process.env.CTM_BRAND_WINDOW = value;
  return () => {
    if (previous === undefined) delete process.env.CTM_BRAND_WINDOW;
    else process.env.CTM_BRAND_WINDOW = previous;
  };
}

let restoreFileFlag = () => {};
before(() => {
  // The file's own starting state: the opt-in ABSENT, so the default is what is under test. The
  // harness's value (if any) is put back in after().
  restoreFileFlag = setWindowFlag(undefined);
});
after(() => { restoreFileFlag(); });

/** `source` with comments removed, so a scan judges what RUNS and not the prose documenting it (both
 *  modules' headers discuss the flag by name). */
function stripComments(source) {
  return source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/[^\n]*/g, '$1');
}

/* ------------------------------------------------------------------------------------------------
 * the closed window is today's behaviour, byte for byte.
 * ---------------------------------------------------------------------------------------------- */

/** The three closed-window assertions, shared by the `unset` and `'0'` gate cases. */
function assertClosedBehaviour(label) {
  assert.equal(brandFamily.familyEquals(NAME, NAME), true, `the same spelling is equal (${label})`);
  assert.equal(brandFamily.familyEquals(NAME, PEER_NAME), false, `the other family's spelling is NOT this build's (${label})`);
  assert.equal(brandFamily.familyEquals(PEER_NAME, NAME), false, `...and not in the other order either (${label})`);
  assert.deepEqual(brandFamily.tolerantSpellings(NAME), [NAME], `tolerantSpellings is [name] (${label})`);
}

test('with CTM_BRAND_WINDOW unset the predicate is plain equality and [name]', () => {
  const restore = setWindowFlag(undefined);
  try {
    assert.equal(process.env.CTM_BRAND_WINDOW, undefined, 'the opt-in really is absent for this case');
    assertClosedBehaviour('unset');
  } finally { restore(); }
});

test("with CTM_BRAND_WINDOW='0' the predicate is still plain equality and [name]", () => {
  const restore = setWindowFlag('0');
  try {
    assertClosedBehaviour("CTM_BRAND_WINDOW='0'");
  } finally { restore(); }
});

/* ------------------------------------------------------------------------------------------------
 * the open window tolerates both families' spellings.
 * ---------------------------------------------------------------------------------------------- */

test("with CTM_BRAND_WINDOW='1' both families' spellings compare equal", () => {
  const restore = setWindowFlag('1');
  try {
    assert.equal(brandFamily.familyEquals(NAME, PEER_NAME), true, 'one name, two families');
    assert.equal(brandFamily.familyEquals(PEER_NAME, NAME), true, 'the comparison is symmetric');

    const spellings = brandFamily.tolerantSpellings(NAME);
    assert.ok(spellings.includes(NAME), 'this build\'s own spelling is tolerated');
    assert.ok(spellings.includes(PEER_NAME), 'the other family\'s spelling is tolerated');
    // The expected alternate is derived above (familySpellings), never a literal: the answer IS the
    // reader's own derivation, so the two cannot drift.
    assert.deepEqual([...spellings].sort(), [...brandFamily.familySpellings(NAME)].sort());

    // A name carrying no brand spelling is the same in every family, in both states.
    assert.deepEqual(brandFamily.tolerantSpellings('session.send_message'), ['session.send_message']);
    assert.equal(brandFamily.familyEquals('session.send_message', 'session.send_message'), true);
    assert.equal(brandFamily.familyEquals('session.send_message', 'session_send_message'), false);
  } finally { restore(); }
});

/* ------------------------------------------------------------------------------------------------
 * the gate: boolFlag('CTM_BRAND_WINDOW', false), default OFF, no raw environment read.
 * ---------------------------------------------------------------------------------------------- */

test('the opt-in is read through the shared parser with def:false, and the default is OFF', () => {
  const restore = setWindowFlag(undefined);
  try {
    // Default OFF, proven by behaviour: the module was loaded and is being queried with the variable
    // unset, and the closed answer is what comes back.
    assert.equal(brandFamily.familyEquals(NAME, PEER_NAME), false, 'unset reads as OFF');
    assert.deepEqual(brandFamily.tolerantSpellings(NAME), [NAME], 'unset reads as OFF');
  } finally { restore(); }

  // ...and the same predicate DOES flip, so the OFF above is the default and not a dead branch.
  const on = setWindowFlag('true');
  try {
    assert.equal(brandFamily.familyEquals(NAME, PEER_NAME), true, "'true' is a truthy token");
  } finally { on(); }

  const off = setWindowFlag('off');
  try {
    assert.equal(brandFamily.familyEquals(NAME, PEER_NAME), false, "'off' is a falsy token");
  } finally { off(); }

  // SOURCE SCAN: the flag is read in exactly one place, through the canonical parser, and no raw
  // environment read exists in the module.
  const code = stripComments(readLogicalSource(BRAND_FAMILY_MODULE));
  assert.doesNotMatch(code, /process\s*\.\s*env/, `${BRAND_FAMILY_MODULE} must contain no raw environment read`);
  const named = code.match(/\bCTM_BRAND_WINDOW\b/g) || [];
  assert.equal(named.length, 1, `the flag name must appear exactly once in ${BRAND_FAMILY_MODULE}'s code`);
  assert.match(
    code,
    /boolFlag\(\s*'CTM_BRAND_WINDOW'\s*,\s*false\s*\)/,
    'the flag is read as boolFlag(..., false): an unset variable reads as OFF',
  );
});

/* ------------------------------------------------------------------------------------------------
 * the session-id prefix list carries one entry per family, gated on the same flag.
 * ---------------------------------------------------------------------------------------------- */

/** The prefix list a CLOSED window yields: `uniq([currentPrefix, legacyPrefix])` over the pair the
 *  BRAND TABLE names. In the tools tree the two prefixes are the same literal, so it is ONE entry; in
 *  the OSS export the table's keep block still spells the legacy prefix, so the base list is two. Both
 *  sides read off the table (`LEGACY.identityPrefix` is inside its keep block, verbatim in both
 *  layouts); a literal here would be renamed by the export and pin a different list per layout. */
function basePrefixList() {
  return [...new Set([CURRENT_PREFIX, BRAND_TABLE.LEGACY.identityPrefix])];
}

/** The prefix list an OPEN window yields: the base list plus the other family's prefix, derived
 *  POSITIONALLY from the brand table's aligned lists — the entry of this build's own list that
 *  `CURRENT_PREFIX` starts with names the same entry in every other family's list, and the tail is
 *  carried over. One entry per FAMILY: in the OSS export the destination brand's list repeats, and the
 *  reader answers one prefix per position, not one per spelling. */
function openPrefixList() {
  const lists = brandFamily.brandFamilies();
  const own = lists[0] || [];
  const index = own.findIndex((spelling) => CURRENT_PREFIX.startsWith(spelling));
  assert.notEqual(index, -1, `the brand table names this build's own spelling of ${CURRENT_PREFIX}`);
  const tail = CURRENT_PREFIX.slice(own[index].length);
  const peers = [...new Set(lists.slice(1).map((list) => list[index] + tail))];
  return [...new Set([...basePrefixList(), ...peers])];
}

test('with the window closed the prefix list is exactly today\'s list', () => {
  const restore = setWindowFlag(undefined);
  try {
    const helpers = sessionId.createSessionIdHelpers();
    // Today's list, at the change's base: uniq([currentPrefix, legacyPrefix]) over the pair the brand
    // table names — see `basePrefixList` (ONE entry in tools, TWO in the OSS export).
    const base = basePrefixList();
    assert.deepEqual(helpers.sessionIdPrefixes(), base);
    assert.equal(helpers.SESSION_ID_LEGACY_PREFIX, BRAND_TABLE.LEGACY.identityPrefix, 'the legacy prefix is the brand table\'s own, not a second literal');
    assert.equal(sessionId.SESSION_ID_PREFIX, CURRENT_PREFIX, 'the module default mints this build\'s prefix');
    assert.deepEqual(sessionId.sessionIdPrefixes(), base, 'the module default is the same list');
    // The flagged inconsistency, still unfixed while the window is shut: a peer-minted id is not
    // recognised. This is the behaviour the gate is there to preserve.
    assert.equal(helpers.hasSessionIdPrefix(`${otherFamilyPrefix()}abc`), false, 'a peer-minted id is not recognised');
    assert.equal(helpers.stripSessionIdPrefix(`${otherFamilyPrefix()}abc`), `${otherFamilyPrefix()}abc`);
  } finally { restore(); }
});

test("with CTM_BRAND_WINDOW='1' the prefix list carries one entry per family", () => {
  const on = setWindowFlag('1');
  try {
    const helpers = sessionId.createSessionIdHelpers();
    const expected = openPrefixList();
    assert.deepEqual(helpers.sessionIdPrefixes(), expected);
    assert.deepEqual(sessionId.sessionIdPrefixes(), expected, 'the module default follows the same gate');

    // ...and the readers that use the list accept a session id minted by the other family.
    assert.equal(helpers.hasSessionIdPrefix(`${otherFamilyPrefix()}abc`), true);
    assert.equal(helpers.stripSessionIdPrefix(`${otherFamilyPrefix()}abc`), 'abc');
    assert.equal(helpers.stripSessionIdPrefix(`${CURRENT_PREFIX}abc`), 'abc', 'this build keeps working');
    // The id itself, then each prefix of the list above + the bare form — the same derived list, so
    // the third entry is the peer this build's table names and not a literal the export would respell.
    assert.deepEqual(helpers.sessionIdSpellings('abc'), [
      'abc',
      ...expected.map((prefix) => `${prefix}abc`),
    ]);

    // An explicit pair this build's table cannot map is left EXACTLY as given: no second literal, no
    // guess (the export-layout seam, exercised with the destination prefix as `current`).
    const exportPair = sessionId.createSessionIdHelpers({ current: otherFamilyPrefix(), legacy: CURRENT_PREFIX });
    assert.deepEqual(exportPair.sessionIdPrefixes(), [otherFamilyPrefix(), CURRENT_PREFIX]);
  } finally { on(); }
});

test('the gate is read per call, so opening the window needs no restart', () => {
  const helpers = sessionId.createSessionIdHelpers();
  const closed = helpers.sessionIdPrefixes();
  const on = setWindowFlag('1');
  try {
    assert.deepEqual(helpers.sessionIdPrefixes(), openPrefixList(), 'the same instance follows the flag');
  } finally { on(); }
  assert.deepEqual(helpers.sessionIdPrefixes(), closed, 'and follows it back when it closes');
});

/* ------------------------------------------------------------------------------------------------
 * What must NOT change: the landed reader is not gated.
 * ---------------------------------------------------------------------------------------------- */

test('familySpellings is NOT gated — every landed reader keeps its value in both states', () => {
  const closed = brandFamily.familySpellings(NAME);
  // This build's own spelling first, then one variant per counterpart the brand table's aligned lists
  // hold at that position — derived, never a literal (the export respells a literal, and its own brand
  // list repeats, so its family answers one spelling per POSITION: five for a name spelled this build's
  // way). The expansion is asserted to commute with the fixed tail, which is what `[NAME, PEER_NAME]`
  // pinned in tools.
  assert.deepEqual(closed, [NAME, ...otherFamilyPrefixes().map((prefix) => `${prefix}diary`)], 'the family reader answers this build\'s own spelling and every counterpart the table holds');

  const on = setWindowFlag('1');
  try {
    assert.deepEqual(brandFamily.familySpellings(NAME), closed, 'the open window changes nothing here');
  } finally { on(); }
  assert.deepEqual(brandFamily.familySpellings(NAME), closed, 'and the closed one neither');

  // The module surface is the four landed names plus exactly the two new helpers.
  assert.deepEqual(
    Object.keys(brandFamily).sort(),
    ['brandFamilies', 'createBrandFamily', 'familyEquals', 'familySpellings', 'readFamilyField', 'tolerantSpellings'],
  );
  assert.equal(typeof brandFamily.familyEquals, 'function');
  assert.equal(typeof brandFamily.tolerantSpellings, 'function');
});

/* ================================================================================================
 * THE READER CONVERSIONS.
 *
 * A "conversion" is exactly one thing: route a brand-spelled COMPARISON through `familyEquals` (or
 * `tolerantSpellings`) and change nothing else. Every converted site below therefore asks the ONE
 * shared predicate, so with the window closed each is plain equality and with it open each
 * tolerates the other family's spelling.
 *
 * HOW THESE CASES REACH THE SITES. Most converted files are not importable in a unit test — the
 * heavy ones (api-prompts.js, lib/api/permissions.js, lib/session-file-resolver.js) boot server
 * machinery, and two are split PARTS whose functions are not exported
 * (lib/memda/turn/parts/02-handle-memda.js, packages/agent/mcp-server/parts/05-format-source.js). So a case
 * READS THE FILE'S OWN BYTES, extracts the converted call VERBATIM, and evaluates that exact
 * expression. What runs here is the source's expression, not a paraphrase of it. The one site whose
 * comparison is a Set membership (lib/session-discovery-projects.js) is exercised through the real
 * module instead, because the conversion there changes which entries the walk PREPARES.
 *
 * Every brand spelling in this section is DERIVED — this build's from `sessionId.SESSION_ID_PREFIX`,
 * the other family's from the brand table through `familySpellings` — never written as a literal.
 * ============================================================================================== */

/** The tools monorepo root, taken from the TREE'S OWN layout module rather than from this file's
 *  depth (`__dirname`, which the classifier flags) or from the module under test's. `lib-repo-layout`
 *  computes it from its OWN location (`path.resolve(__dirname, '..')`) and the export moves that module
 *  to `<root>/tools/`, so both layouts answer the same root; a `…/shared/brand-family`-relative walk
 *  would answer `packages/` in the export — the package's parent, one level above the root — and every
 *  file path below would double that segment. */
const repoLayout = require('../../../tools/lib-repo-layout');
const REPO_ROOT = repoLayout.REPO_ROOT;

/** This build's brand token without the trailing dash ('memda'). */
const BRAND_TOKEN = CURRENT_PREFIX.replace(/-$/, '');
/** The OTHER family's brand tokens ('memda' in tools; four in the OSS export, whose own brand list
 *  repeats), read off the brand table — never a literal. */
const PEER_TOKENS = otherFamilyPrefixes().map((prefix) => prefix.replace(/-$/, ''));

/** The names the converted sites compare against, all derived from the module above. */
const OWN_CODING = `${CURRENT_PREFIX}coding`;
const OWN_CHAT = `${CURRENT_PREFIX}chat`;
const OWN_DIARY = `${CURRENT_PREFIX}diary`;
const OWN_TYPE = BRAND_TOKEN;
const OWN_ENTRY = `__${BRAND_TOKEN}__`;

/** A value carrying no brand spelling at all. */
const UNRELATED = 'session.send_message';

/** One other spelling the brand table names for `name`, the first the reader answers. Derived, never
 *  written by hand — and not assumed to be the ONLY one: the export's own brand list repeats, so a name
 *  can have several counterparts there. */
function peerSpelling(name) {
  const peer = brandFamily.familySpellings(name).find((spelling) => spelling !== name);
  assert.ok(peer, `the brand table names another family for ${name}`);
  return peer;
}

/** The two project directories, taken from the TREE'S OWN RESOLVERS rather than spelled here: the
 *  OSS export moves `packages/ctm/` to `packages/ctm/` and re-spells `packages/agent/`, so a literal
 *  directory name would go stale in the destination tree. CTM's comes from the layout table
 *  (`tools/lib-repo-layout.js`), the agent project's from the bin-dir probe (`packages/shared/repo-root.js`,
 *  which searches that tree's own candidate directories) — the same two resolvers the sibling
 *  landing tests use. Both are made repo-root RELATIVE, the shape `sourceOf` joins onto REPO_ROOT. */
const CTM_DIR = repoLayout.projectDirs().ctm;
const MEMDA_DIR = path.relative(REPO_ROOT, require('@memda/shared/repo-root').resolveAgentDir(REPO_ROOT));

/** Every entry below is `<project dir>/<path within the project>`; only the part BELOW the project
 *  directory is written out, and none of it names a project. The site list, the assertions and the
 *  counts are unchanged. */
const FILE_HANDLE = `${CTM_DIR}/lib/memda/turn/parts/02-handle-memda.js`;
const FILE_FORMAT = `${MEMDA_DIR}/mcp-server/parts/05-format-source.js`;
const FILE_PERMISSIONS = `${CTM_DIR}/lib/api/permissions.js`;
const FILE_REMOTE_FUNCS = `${CTM_DIR}/lib/api/remote-sessions/parts/01-functions.js`;
const FILE_BROADCAST = `${CTM_DIR}/lib/broadcast-payload-memo.js`;
const FILE_LEAD_MODEL = `${CTM_DIR}/lib/lead-model-switch-runtime.js`;
const FILE_RESOLVER = `${CTM_DIR}/lib/session-file-resolver.js`;
const FILE_API_PROMPTS = `${CTM_DIR}/api-prompts.js`;

/** The brand table itself (`packages/installer/lib/brand.js`) — the one installer file this runtime closure
 *  carries, and the source the site now drives its accepted set from. `CURRENT.sessionAgentKinds`
 *  (`:351`) is the table's own list in THIS build's spelling: in tools it is `LEGACY.sessionAgentKinds`
 *  (`:130`) through an identity map, while in the OSS export it is the renamed generation (this build's
 *  own brand, with a repeat), so the SPELLINGS differ by layout even though the entry count does not. */
const BRAND_TABLE = require('create-memda/lib/brand');

/** The coding agent kinds AS THE SITE NOW READS THEM — `CURRENT.sessionAgentKinds`, this build's
 *  own current spelling, the same source `codingAgentKinds()` filters. Derived from the table, never
 *  written here: filter the table's own list, no expansion. The COUNT is not restated either: CURRENT
 *  is LEGACY renamed one entry per entry (`renameSpelling`), so the two lists name the same number of
 *  coding kinds in whichever layout — a count of two is a tools fact, and the export's list spells
 *  this build's own brand with a repeat. */
function tableCodingKinds() {
  const kinds = BRAND_TABLE.CURRENT.sessionAgentKinds.filter((kind) => kind.endsWith('-coding'));
  assert.equal(kinds.length,
    BRAND_TABLE.LEGACY.sessionAgentKinds.filter((kind) => kind.endsWith('-coding')).length,
    'the brand table names as many coding kinds in CURRENT as in LEGACY');
  return kinds;
}

/** The accepted set lives in a module-level helper, not inline at the call site: the enclosing
 *  `handleMemdaMessageWithTranscriptLease` is grandfathered at 902 own-lines and the ratchet forbids
 *  growth, so the set computation moved out beside it. The helper stays a FUNCTION called per
 *  invocation (a module-load constant would freeze `CTM_BRAND_WINDOW` at first require). */
const CODING_KINDS_HELPER = /function codingAgentKinds\(\) \{[\s\S]*?\n\}/;

/** One row per converted comparison. `call` is matched against the file's own bytes; the capture (if
 *  any) is the brand name the site compares against, and is asserted to be this build's own spelling.
 *  `helper` marks a site whose comparison is split over a module-level helper the call names — the two
 *  halves together are the ONE comparison. `bind(value)` supplies every free identifier the extracted
 *  expression needs, and `base(value)` says what the expression the site replaced returned — so the first proof
 *  can compare the site against it. */
const SITES = Object.freeze([
  {
    id: '02-handle-memda.js isMemdaCodingTurn',
    file: FILE_HANDLE,
    call: /codingAgentKinds\(\)\.some\(\(spelling\) => String\(agentKind \|\| ''\)\.toLowerCase\(\)\.includes\(spelling\)\)/,
    helper: CODING_KINDS_HELPER,
    occurrences: 1,
    bind: (value) => ({ agentKind: value, codingAgentKinds: codingAgentKindsHelper() }),
    // The regex `/(?:memda|memda)-coding/i` it replaced: an UNANCHORED test against the table's two
    // coding spellings, case-insensitively. Stated from the table, so this file spells no brand.
    base: (value) => {
      const lower = String(value || '').toLowerCase();
      return tableCodingKinds().some((kind) => lower.includes(kind));
    },
    own: OWN_CODING,
  },
  {
    id: '05-format-source.js isSessionMemory',
    file: FILE_FORMAT,
    call: /familyEquals\(source, '([^']+)'\)/,
    occurrences: 1,
    bind: (value) => ({ source: value }),
    own: OWN_DIARY,
  },
  {
    id: 'api/permissions.js session.type',
    file: FILE_PERMISSIONS,
    call: /familyEquals\(session\.type, '([^']+)'\)/,
    occurrences: 1,
    bind: (value) => ({ session: { type: value } }),
    own: OWN_TYPE,
  },
  {
    id: 'api/remote-sessions parts/01-functions.js session.type ×2',
    file: FILE_REMOTE_FUNCS,
    call: /familyEquals\(session\.type, '([^']+)'\)/,
    occurrences: 2,
    bind: (value) => ({ session: { type: value } }),
    own: OWN_TYPE,
  },
  {
    id: 'broadcast-payload-memo.js isMemoBypass',
    file: FILE_BROADCAST,
    call: /familyEquals\(session\.type, '([^']+)'\)/,
    occurrences: 1,
    bind: (value) => ({ session: { type: value } }),
    own: OWN_TYPE,
  },
  {
    id: 'lead-model-switch-runtime.js getSessionInfo',
    file: FILE_LEAD_MODEL,
    call: /familyEquals\(session\.type, '([^']+)'\)/,
    occurrences: 1,
    bind: (value) => ({ session: { type: value } }),
    own: OWN_TYPE,
  },
  {
    id: 'session-file-resolver.js project entry default',
    file: FILE_RESOLVER,
    call: /familyEquals\(projectEntry, String\(options\.memdaProjectEntry \|\| '([^']+)'\)\)/,
    occurrences: 1,
    bind: (value) => ({ projectEntry: value, options: {} }),
    own: OWN_ENTRY,
  },
  {
    // The api-prompts.js walk + import pair. Both halves compare
    // the same value the same way, so ONE row covers both occurrences. api-prompts.js requires the
    // predicate itself (`const { familyEquals } = require('../shared/brand-family')`) — that file's
    // freeze constrains its LINE COUNT, not its edge set, and the new require is paid for by removing
    // one behaviour-free comment line, so the file stays at 8156. The two are one matched pair —
    // converted together — so the walk and the import still agree with each other, and now also with
    // the other converted sites. The per-site proofs (one named case per half) live in the section below.
    id: 'api-prompts.js walk + import through the shared predicate',
    file: FILE_API_PROMPTS,
    call: /familyEquals\(projectEntry, memdaTranscript\.MEMDA_PROJECT_ENTRY\)/,
    occurrences: 2,
    bind: (value) => ({ projectEntry: value, memdaTranscript }),
    own: OWN_ENTRY,
  },
]);

const HANDLE_SITE = SITES.find((site) => site.file === FILE_HANDLE);

const SOURCE_CACHE = new Map();
function sourceOf(file) {
  // Read through the A4 reader: api-prompts.js is an A4-link entry (tools/split-section.js) whose code
  // lives in its generated section files, so its raw bytes carry none of the converted statements — the
  // composed logical text does. Every other site file (plain module, or a generated part) reads back byte-identical.
  if (!SOURCE_CACHE.has(file)) SOURCE_CACHE.set(file, readCtmSource(path.join(REPO_ROOT, file)));
  return SOURCE_CACHE.get(file);
}

/** Every occurrence of the site's converted call, as written in the file. */
function callsOf(site) {
  return sourceOf(site.file).match(new RegExp(site.call.source, 'g')) || [];
}

/** The module-level helper, built from the file's OWN bytes with the free identifiers the file
 *  itself binds — so the extracted call site runs the file's code, not a paraphrase of it. */
let _codingKindsHelper = null;
function codingAgentKindsHelper() {
  if (_codingKindsHelper) return _codingKindsHelper;
  const [src] = sourceOf(FILE_HANDLE).match(CODING_KINDS_HELPER) || [];
  assert.ok(src, '02-handle-memda.js declares the accepted-set helper at module level');
  // eslint-disable-next-line no-new-func -- builds the helper's own source against the file's own bindings
  _codingKindsHelper = new Function('BRAND', 'tolerantSpellings', `${src}\nreturn codingAgentKinds;`)(
    BRAND_TABLE, brandFamily.tolerantSpellings,
  );
  return _codingKindsHelper;
}

/** Evaluate the site's OWN expression (sliced from the file) with `value` bound to it. */
function siteMatches(site, value) {
  const [call] = callsOf(site);
  assert.ok(call, `${site.id}: the converted call is present in ${site.file}`);
  const bindings = site.bind(value);
  const names = Object.keys(bindings);
  // eslint-disable-next-line no-new-func -- evaluates a trusted expression sliced from our own source (no interpolation)
  const evaluate = new Function(...names, 'familyEquals', 'tolerantSpellings', `return (${call});`);
  return evaluate(...names.map((name) => bindings[name]), brandFamily.familyEquals, brandFamily.tolerantSpellings);
}

/** The values each site is exercised with: this build's own spelling, the peer family's, and noise. */
function valueCases(site) {
  const peer = peerSpelling(site.own);
  return [
    { label: 'own spelling', value: site.own },
    { label: 'own spelling, upper-cased', value: site.own.toUpperCase() },
    { label: 'peer family spelling', value: peer },
    { label: 'peer family spelling, upper-cased', value: peer.toUpperCase() },
    { label: 'unrelated value', value: UNRELATED },
    { label: 'empty string', value: '' },
    { label: 'undefined', value: undefined },
  ];
}

/* ------------------------------------------------------------------------------------------------
 * The no-op proof, and it comes first: with CTM_BRAND_WINDOW unset every converted site
 * returns exactly what the expression it replaced returned, for every value exercised here.
 * ---------------------------------------------------------------------------------------------- */

test('with CTM_BRAND_WINDOW unset every converted site still returns what base returned', () => {
  const restore = setWindowFlag(undefined);
  try {
    for (const site of SITES) {
      // `site.base` states the expression the site replaced (an unanchored regex); the rest were
      // `value === <own literal>`.
      const base = site.base || ((value) => value === site.own);
      for (const { label, value } of valueCases(site)) {
        assert.equal(siteMatches(site, value), base(value), `${site.id} [${label}]: the closed window must equal base`);
      }
      // Stated on its own because it is the whole point: NO spelling the brand table names for the
      // site's name arrives early. Asserted over EVERY family variant, not just the one `valueCases`
      // picked, so the claim cannot hold by the choice of peer: each must return exactly what the
      // expression the site replaced returned. For the plain-equality sites that is `false` for every
      // foreign spelling outright; the base is an unanchored regex over the brand table's own kinds,
      // so the variants the TABLE carries are accepted shut as well — that pair is what
      // `keeps BOTH spellings the regex matched` pins on purpose, in both layouts.
      for (const spelling of brandFamily.familySpellings(site.own)) {
        assert.equal(siteMatches(site, spelling), base(spelling), `${site.id}: ${spelling} — the shut window must equal base`);
      }
    }
  } finally { restore(); }
});

test('keeps the table\'s coding kinds — the legacy `memda-coding` spelling is not dropped', () => {
  // The regression this pair exists for: a single-literal conversion (`familyEquals(lc, 'memda-coding')`)
  // drops the brand table's older same-family spelling, because the window-closed form is plain `===`
  // and the family reader maps families, not generations. The accepted set is driven from
  // `CURRENT.sessionAgentKinds` (this build's own current spelling — the list is iterated in full, so
  // no entry can be dropped), so every coding kind it names must still read as a coding turn with the
  // flag UNSET — and the SUBSTRING semantics the unanchored `test()` had must survive too.
  const restore = setWindowFlag(undefined);
  try {
    for (const kind of tableCodingKinds()) {
      assert.equal(siteMatches(HANDLE_SITE, kind), true, `${kind}: a coding agent kind still reads as one (closed)`);
      assert.equal(siteMatches(HANDLE_SITE, kind.toUpperCase()), true, `${kind}: upper-cased too (the /i is kept)`);
      // unanchored `test()` semantics: a value merely CONTAINING the spelling matched.
      assert.equal(siteMatches(HANDLE_SITE, `${UNRELATED}:${kind}`), true, `a value containing ${kind} still matches`);
    }
    // ...and nothing wider crept in: a chat kind is not a coding kind, in either spelling.
    for (const kind of BRAND_TABLE.LEGACY.sessionAgentKinds.filter((k) => k.endsWith('-chat'))) {
      assert.equal(siteMatches(HANDLE_SITE, kind), false, `${kind} is not a coding turn`);
    }
  } finally { restore(); }
});

/* ------------------------------------------------------------------------------------------------
 * With the window open the other family's spelling matches at EVERY converted site.
 * ---------------------------------------------------------------------------------------------- */

test("with CTM_BRAND_WINDOW='1' the other family's spelling matches at every converted site", () => {
  const restore = setWindowFlag('1');
  try {
    for (const site of SITES) {
      const peer = peerSpelling(site.own);
      assert.notEqual(peer, site.own, `${site.id}: the site's name really has two spellings`);
      assert.equal(siteMatches(site, site.own), true, `${site.id}: this build's own spelling keeps matching`);
      assert.equal(siteMatches(site, peer), true, `${site.id}: the peer spelling ${peer} matches through the site`);
      assert.equal(siteMatches(site, UNRELATED), false, `${site.id}: an unrelated value still does not match`);
    }
  } finally { restore(); }
});

test('keeps the /i it replaced — an upper-case agentKind still reads as a coding turn', () => {
  // This matters because `familyEquals` is case-SENSITIVE: without the site's own
  // `.toLowerCase()` a MEMDA-CODING agentKind would stop matching. Both states are asserted.
  // WHICH spellings the /i covers, exactly. The replaced regex was unanchored and case-insensitive
  // over the brand table's own coding kinds, and the site's accepted set is DRIVEN FROM that list
  // (`CURRENT.sessionAgentKinds` through `tolerantSpellings`), so those kinds match in any case — while
  // shut that is the whole set, and it is THIS build's own current spelling: in the tools tree the
  // table spells it `memda-…`/`memda-…` (CURRENT is LEGACY through an identity map), in the OSS export
  // it is the renamed generation, `memda-…` with a repeat — exactly what that build's own emitter
  // writes. The other family's spellings join the set through the family reader once the window opens
  // (the open half below). The case-invariance line pins the /i itself in both layouts.
  const closed = setWindowFlag(undefined);
  try {
    for (const kind of tableCodingKinds()) {
      assert.equal(siteMatches(HANDLE_SITE, kind), true, `${kind}: reads as a coding turn while shut`);
      assert.equal(siteMatches(HANDLE_SITE, kind.toUpperCase()), true, `${kind}: upper-cased too (the /i is kept)`);
    }
    assert.equal(siteMatches(HANDLE_SITE, OWN_CODING.toUpperCase()), siteMatches(HANDLE_SITE, OWN_CODING),
      'the /i never changes the answer for this build\'s own spelling while shut');
  } finally { closed(); }

  const open = setWindowFlag('1');
  try {
    const peerUpper = peerSpelling(OWN_CODING).toUpperCase();
    assert.equal(siteMatches(HANDLE_SITE, peerUpper), true, 'upper-cased PEER spelling matches once open');
    assert.equal(siteMatches(HANDLE_SITE, OWN_CODING.toUpperCase()), true, 'upper-cased own spelling still matches');
    assert.equal(siteMatches(HANDLE_SITE, UNRELATED.toUpperCase()), false, 'and an unrelated value still does not');
  } finally { open(); }
});

test('session-discovery-projects widens its exclusion set, so the prepared batch narrows', async () => {
  // THE DIRECTION, pinned deliberately. `excluded` is a Set the walk tests with `.has()`; the
  // conversion routes each entry through `tolerantSpellings`, so opening the window ADDS the other
  // family's label to the exclusion set and REMOVES that entry from the prepared batch. That is the
  // direction chosen: api-prompts.js's import path (`isMemdaTranscript` / `importSessionFile`) also
  // widens, so the walk and the import agree about which files are memda transcripts. Closed, the
  // set — and therefore the prepared batch — is exactly today's.
  const rows = () => ([
    { projectEntry: OWN_ENTRY, filePath: '/discovery/memda/own.jsonl' },
    { projectEntry: peerSpelling(OWN_ENTRY), filePath: '/discovery/memda/peer.jsonl' },
    { projectEntry: 'claude-project', filePath: '/discovery/claude/one.jsonl' },
  ]);
  const preparedEntries = async () => {
    const seen = [];
    await sessionDiscoveryProjects.applyPreparedProjectEntries(rows(), {
      projectEntriesBatch: async (entries) => {
        for (const entry of entries) seen.push(entry.projectEntry);
        return entries.map((entry) => ({ projectEntry: entry.projectEntry, projectPath: `/prepared/${entry.projectEntry}` }));
      },
    });
    return seen;
  };

  const peerEntry = peerSpelling(OWN_ENTRY);
  const closed = setWindowFlag(undefined);
  let closedSeen;
  try { closedSeen = await preparedEntries(); } finally { closed(); }

  const open = setWindowFlag('1');
  let openSeen;
  try { openSeen = await preparedEntries(); } finally { open(); }

  assert.deepEqual([...closedSeen].sort(), ['claude-project', peerEntry].sort(),
    'shut: the peer-spelled memda entry is prepared alongside the Claude project');
  assert.deepEqual(openSeen, ['claude-project'],
    'open: the peer-spelled memda entry leaves the batch — widening the exclusion NARROWS preparation');
  assert.equal(closedSeen.includes(peerEntry), true, 'shut: the peer label is prepared');
  assert.equal(openSeen.includes(peerEntry), false, 'open: ...and the window removes it');
});

/* ------------------------------------------------------------------------------------------------
 * No converted comparison names a brand string of its own. Each site asks the ONE shared
 * predicate and spells at most this build's own name; the other family's spelling never appears.
 * ---------------------------------------------------------------------------------------------- */

test('every converted comparison routes through the shared predicate and spells no brand of its own', () => {
  for (const site of SITES) {
    const calls = callsOf(site);
    assert.equal(calls.length, site.occurrences, `${site.id}: exactly the converted call(s) are present in ${site.file}`);

    // A site whose set computation moved into a module-level helper (so the enclosing grandfathered
    // function does not grow) is still ONE comparison: the call, plus the helper it names. Every
    // other site's comparison is the call alone. Both shapes must carry exactly one shared predicate.
    const helpers = site.helper ? (sourceOf(site.file).match(new RegExp(site.helper.source, 'g')) || []) : [];
    if (site.helper) assert.equal(helpers.length, 1, `${site.id}: the helper it delegates to is declared exactly once`);
    const helperText = helpers.join('\n');
    const comparisons = calls.map((call) => (site.helper ? `${call}\n${helperText}` : call));

    for (const comparison of comparisons) {
      const predicates = comparison.match(/familyEquals|tolerantSpellings/g) || [];
      assert.equal(predicates.length, 1, `${site.id}: one shared predicate per comparison, not a second one`);

      // EVERY token the other family answers — one in tools, four in the OSS export, whose own brand
      // list repeats. Checking only the first would let a comparison spell a sibling spelling of the
      // other family in the export and pass.
      for (const token of PEER_TOKENS) {
        assert.doesNotMatch(comparison, new RegExp(token),
          `${site.id}: the comparison must not spell the other family (${token})`);
      }

      // The only string literals allowed inside the comparison are this build's own name — any OTHER
      // literal must carry no brand spelling at all, read off the family reader rather than a list
      // written here.
      for (const literal of comparison.match(/'[^']*'/g) || []) {
        const value = literal.slice(1, -1);
        if (value === site.own) continue;
        assert.ok(brandFamily.familySpellings(value).length <= 1,
          `${site.id}: ${literal} is a brand spelling of its own — a second literal`);
      }
    }
  }

  // The walk/import pair is converted TOGETHER — both
  // halves route through the one shared predicate that api-prompts.js now requires directly (that
  // file's freeze constrains its LINE COUNT, not its edge set; the require is offset by removing one
  // behaviour-free comment line, so it stays at 8156). Converting only one half would make the walk and
  // the import disagree about which files are memda transcripts, which is exactly what must not happen.
  const apiPrompts = sourceOf(FILE_API_PROMPTS);
  assert.equal(
    (apiPrompts.match(/familyEquals\(projectEntry, memdaTranscript\.MEMDA_PROJECT_ENTRY\)/g) || []).length,
    2,
    'api-prompts.js carries the converted walk and import comparison, both through the shared predicate',
  );
  assert.doesNotMatch(apiPrompts, /projectEntry === memdaTranscript\.MEMDA_PROJECT_ENTRY/,
    'neither half of the pair is still plain equality');
});

/* ------------------------------------------------------------------------------------------------
 * No EMITTER moved. Each named write site still writes this build's own
 * literal; only the comparisons routed through the predicate.
 * ---------------------------------------------------------------------------------------------- */

test("the named emitters still write this build's own literal", () => {
  const agentKindEmitter = sourceOf(FILE_HANDLE).match(/\(agentMode === 'coding' \? '([^']+)' : '([^']+)'\)/);
  assert.ok(agentKindEmitter, '02-handle-memda.js still declares agentKind from this build\'s literals');
  assert.deepEqual(agentKindEmitter.slice(1), [OWN_CODING, OWN_CHAT], 'the agentKind emitter is unmoved');

  assert.ok(sourceOf(FILE_FORMAT).includes(`source: '${OWN_DIARY}'`),
    '05-format-source.js still EMITS this build\'s diary source spelling');

  const sessionInfo = sourceOf(FILE_LEAD_MODEL).match(/return \{ type: '([^']+)', agent: null/);
  assert.ok(sessionInfo, 'lead-model-switch-runtime.js still returns the memda session-info shape');
  assert.equal(sessionInfo[1], OWN_TYPE, 'the RETURNED literal is this build\'s own, and was not converted');

  // The constant session-discovery-projects and api-prompts compare against is the one the
  // transcription reader itself declares — the sites did not grow a private copy.
  assert.equal(memdaTranscript.MEMDA_PROJECT_ENTRY, OWN_ENTRY, 'the project-entry constant is this build\'s own spelling');
});

/* ================================================================================================
 * The api-prompts.js walk/import pair the reader conversions above had to defer.
 *
 * api-prompts.js sits exactly on its file-size freeze (8156 lines), but that freeze constrains its
 * LINE COUNT, not its edge set: the file requires the predicate itself
 * (`const { familyEquals } = require('../shared/brand-family')`) and pays for the line by dropping one
 * behaviour-free comment line, so it stays at 8156. Both halves compare `projectEntry` against the
 * module's own `MEMDA_PROJECT_ENTRY` constant, so the conversion adds no brand literal.
 *
 * HOW THESE CASES REACH THE SITES. api-prompts.js boots server machinery, so — as in the reader-conversions
 * section — each case READS THE FILE'S OWN BYTES, slices the converted comparison VERBATIM and
 * evaluates that exact expression against the real predicate (`packages/shared/brand-family.js`). The two
 * comparisons are byte-identical, so each is addressed by the STATEMENT that carries it.
 * ============================================================================================== */

/** One row per site, matched by the statement around the comparison so each half is addressable on
 *  its own; capture group 1 is the comparison expression, exactly as the file writes it. */
const API_PROMPTS_SITES = Object.freeze([
  {
    id: 'api-prompts.js isMemdaTranscript — the walk half',
    statement: /const isMemdaTranscript = (familyEquals\(projectEntry, memdaTranscript\.MEMDA_PROJECT_ENTRY\));/,
  },
  {
    id: 'api-prompts.js importSessionFile — the import half',
    statement: /if \((familyEquals\(projectEntry, memdaTranscript\.MEMDA_PROJECT_ENTRY\))\) \{/,
  },
]);

/** Evaluate the site's OWN comparison expression (sliced from api-prompts.js) with `value` as the
 *  projectEntry, against the module api-prompts.js actually requires. */
function apiPromptsMatches(site, value) {
  const match = sourceOf(FILE_API_PROMPTS).match(site.statement);
  assert.ok(match, `${site.id}: the converted statement is present in api-prompts.js`);
  // eslint-disable-next-line no-new-func -- evaluates a trusted expression sliced from our own source (no interpolation)
  const evaluate = new Function('projectEntry', 'memdaTranscript', 'familyEquals', `return (${match[1]});`);
  return evaluate(value, memdaTranscript, brandFamily.familyEquals);
}

test('with CTM_BRAND_WINDOW unset the api-prompts.js pair still returns what base returned', () => {
  const restore = setWindowFlag(undefined);
  try {
    for (const site of API_PROMPTS_SITES) {
      for (const { label, value } of valueCases({ own: OWN_ENTRY })) {
        assert.equal(apiPromptsMatches(site, value), value === OWN_ENTRY, `${site.id} [${label}]: the closed window must equal base`);
      }
      // Every spelling the brand table names for the entry — foreign ones must NOT arrive while shut.
      for (const spelling of brandFamily.familySpellings(OWN_ENTRY)) {
        assert.equal(apiPromptsMatches(site, spelling), spelling === OWN_ENTRY, `${site.id}: ${spelling} — the shut window must equal base`);
      }
    }
  } finally { restore(); }
});

test("the api-prompts.js WALK site matches the other family's spelling once open", () => {
  const site = API_PROMPTS_SITES[0];
  const peer = peerSpelling(OWN_ENTRY);
  const restore = setWindowFlag('1');
  try {
    assert.equal(apiPromptsMatches(site, OWN_ENTRY), true, 'this build\'s own entry keeps matching');
    assert.equal(apiPromptsMatches(site, peer), true, `the peer entry ${peer} matches through the walk site`);
    assert.equal(apiPromptsMatches(site, UNRELATED), false, 'an unrelated value still does not match');
  } finally { restore(); }
});

test("the api-prompts.js IMPORT site matches the other family's spelling once open", () => {
  const site = API_PROMPTS_SITES[1];
  const peer = peerSpelling(OWN_ENTRY);
  const restore = setWindowFlag('1');
  try {
    assert.equal(apiPromptsMatches(site, OWN_ENTRY), true, 'this build\'s own entry keeps matching');
    assert.equal(apiPromptsMatches(site, peer), true, `the peer entry ${peer} matches through the import site`);
    assert.equal(apiPromptsMatches(site, UNRELATED), false, 'an unrelated value still does not match');
  } finally { restore(); }
});
