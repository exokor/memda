'use strict';

// job-kind/v1 golden + contract tests. Every row of
// packages/shared/tests/job-kind.golden.json is asserted, plus determinism, non-string input, the
// legacy_job_type invariant and the cue vocabulary.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const {
  JOB_KIND_VERSION,
  classifyJobKind,
  classifyLegacyJob,
  SLASH_COMMAND_JOB,
  JOB_RULES,
  LEGACY_JOB_TYPES,
  CUE_NAMES,
  OWNER_GENRES,
  normalizeOwnerGenre,
  VOICE_CORRECTION_CUES,
  matchVoiceCorrection,
  extractQuotedRewrite,
} = require('../job-kind');

const golden = require('./job-kind.golden.json');

const FIELDS = ['family', 'author', 'surface', 'genre', 'venue'];

test('version and legacy vocabulary', () => {
  assert.equal(JOB_KIND_VERSION, 'job-kind/v1');
  assert.equal(SLASH_COMMAND_JOB['design-doc'], 'design_doc');
  assert.ok(JOB_RULES.length >= 10);
  assert.equal(new Set(LEGACY_JOB_TYPES).size, LEGACY_JOB_TYPES.length);
  assert.ok(LEGACY_JOB_TYPES.includes('other'), 'other is a legacy label');
});

test('the golden table is large enough and covers every family', () => {
  assert.ok(golden.length >= 60, `golden has ${golden.length} rows, need >=60`);

  const byFamily = {};
  for (const row of golden) byFamily[row.family] = (byFamily[row.family] || 0) + 1;
  for (const family of ['code', 'prose', 'analysis', 'research', 'ops', 'other']) {
    assert.ok(byFamily[family] > 0, `no golden row for family ${family}`);
  }

  const code = golden.filter((r) => r.family === 'code');
  const owner = golden.filter((r) => r.family === 'prose' && r.author === 'owner');
  const zhOwner = owner.filter((r) => /[㐀-鿿]/.test(r.prompt));
  const agent = golden.filter((r) => r.family === 'prose' && r.author === 'agent');
  const repo = golden.filter((r) => r.family === 'prose' && r.author === 'repo');

  assert.ok(code.length >= 20, `only ${code.length} code rows`);
  assert.ok(owner.length >= 20, `only ${owner.length} owner-prose rows`);
  assert.ok(zhOwner.length >= 6, `only ${zhOwner.length} zh owner-prose rows`);
  assert.ok(agent.length >= 6, `only ${agent.length} agent-prose rows`);
  assert.ok(repo.length >= 6, `only ${repo.length} repo-prose rows`);

  // at least 20 code rows exercise a prose-looking word: write/draft/reply/message/note
  const proseLookingCode = code.filter((r) => /write|draft|reply|message|note/i.test(r.prompt));
  assert.ok(proseLookingCode.length >= 20, `only ${proseLookingCode.length} code rows carry a prose-looking word`);
});

test('every golden row gets its expected kind', () => {
  for (const row of golden) {
    const got = classifyJobKind(row.prompt, {});
    for (const field of FIELDS) {
      if (field in row) assert.equal(got[field], row[field], `${JSON.stringify(row.prompt)} ${field}`);
    }
    // fields the row does not assert must still be well-formed
    assert.equal(typeof got.version, 'string');
    assert.ok(['rule', 'weak'].includes(got.confidence));
    assert.ok(Array.isArray(got.cues));
  }
});

test('legacy_job_type is always the exact v1 label', () => {
  for (const row of golden) {
    assert.equal(classifyJobKind(row.prompt, {}).legacy_job_type, classifyLegacyJob(row.prompt, {}), row.prompt);
    assert.ok(LEGACY_JOB_TYPES.includes(classifyJobKind(row.prompt, {}).legacy_job_type));
  }
  // and it follows the slashCommand option
  assert.equal(classifyJobKind('nothing here', { slashCommand: 'design-doc' }).legacy_job_type, 'design_doc');
});

test('author/surface/genre/venue are null outside owner prose', () => {
  const rows = [
    'fix the failing test in brain.js', // code
    'restart the service', // ops
    'analyse the token spend metrics', // analysis
    'do a census of every call site', // research
    'blah blah', // other
    'explain how the landing queue works', // prose but author agent
    'update the README with the new flags', // prose but author repo
  ];
  for (const prompt of rows) {
    const got = classifyJobKind(prompt, {});
    assert.equal(got.author, got.family === 'prose' ? got.author : null, prompt);
    if (!(got.family === 'prose' && got.author === 'owner')) {
      assert.equal(got.surface, null, prompt);
      assert.equal(got.genre, null, prompt);
      assert.equal(got.venue, null, prompt);
    }
  }
});

test('determinism: the same input twice deepEquals', () => {
  for (const row of golden) {
    assert.deepEqual(classifyJobKind(row.prompt, {}), classifyJobKind(row.prompt, {}), row.prompt);
    assert.deepEqual(classifyJobKind(row.prompt), classifyJobKind(row.prompt, {}), row.prompt);
  }
});

test('non-string input is family "other" and never throws', () => {
  for (const bad of [undefined, null, 42, {}, [], true, Symbol('x')]) {
    let got;
    assert.doesNotThrow(() => { got = classifyJobKind(bad); }, String(bad));
    assert.equal(got.family, 'other', String(bad));
    assert.equal(got.author, null);
    assert.equal(got.surface, null);
    assert.equal(got.genre, null);
    assert.equal(got.venue, null);
    assert.equal(got.version, JOB_KIND_VERSION);
    assert.equal(got.legacy_job_type, 'other');
  }
});

test('cues are rule NAMES, never matched text', () => {
  const names = new Set(CUE_NAMES);
  let sawCue = false;
  for (const row of golden) {
    const { cues } = classifyJobKind(row.prompt, {});
    for (const cue of cues) {
      sawCue = true;
      assert.ok(names.has(cue), `unknown cue ${cue} for ${JSON.stringify(row.prompt)}`);
      assert.match(cue, /^[a-z_]+$/, cue);
      // a cue is a rule name: it never appears verbatim inside the prompt it describes
      assert.equal(row.prompt.toLowerCase().includes(cue), false, `cue ${cue} leaked into the prompt`);
    }
  }
  assert.ok(sawCue, 'at least one row produced a cue');
});

test('帮我给同事写个祝福 is owner prose · celebration', () => {
  const got = classifyJobKind('帮我给同事写个祝福', {});
  assert.equal(got.family, 'prose');
  assert.equal(got.author, 'owner');
  assert.equal(got.genre, 'celebration');
  assert.equal(got.confidence, 'rule');
});

test('a code prompt carrying a prose word stays code', () => {
  assert.equal(classifyJobKind('write a message handler for the websocket', {}).family, 'code');
  assert.equal(classifyJobKind('fix the bug where reply messages are duplicated', {}).family, 'code');
});

// ---------------------------------------------------------------------------------------------
// Owner DOCUMENTS and their edit follow-ups.
// ---------------------------------------------------------------------------------------------

// The seven owner-document requests, the two document phrasings, and the negative set. Each row's
// `legacy` is the v1 label BEFORE the change — the router's frozen label, which
// must not move.
const OWNER_DOCS = [
  ['polish the widget memo and shorten the sample-colour section so it reads clearly', 'other'],
  ['help me draft a write-up on the sample garden inventory. 1. start from this outline: https://example.com/garden/abc 2. use my notes 3. hand it to me when it is ready', 'writing'],
  ['Polish the write-up on the sample colour catalogue, and update the unclear parts of the outline', 'writing'],
  ['The sample drafts in this folder are the starting point: https://example.com/widgets/xyz — read the outline, then help me draft a write-up for each', 'writing'],
  ['Update the write-up for [name] from the outline notes; a second copy lives at https://example.com/widgets/def', 'writing'],
  ['Help me write a one-pager on each of the sample drafts in this folder', 'coding_implement'],
  ['Help me polish the write-up for [name]. 1. use this template: https://example.com/widgets/ghi 2. skim the notes and the outline 3. keep it in my own words 4. write back if you have questions', 'writing'],
];

test('every owner-document request is prose/owner via owner_doc_object', () => {
  for (const [prompt, legacy] of OWNER_DOCS) {
    const got = classifyJobKind(prompt, {});
    assert.equal(got.family, 'prose', prompt);
    assert.equal(got.author, 'owner', prompt);
    assert.ok(got.cues.includes('owner_doc_object'), `owner_doc_object cue for ${prompt}`);
    assert.equal(got.legacy_job_type, legacy, `v1 label frozen for ${prompt}`);
  }
  // #7 names a write-up and "my own words": memo genre, document surface
  const doc = classifyJobKind(OWNER_DOCS[6][0], {});
  assert.equal(doc.genre, 'memo');
  assert.equal(doc.surface, 'doc');
  assert.ok(doc.cues.includes('owner_voice_cue'), 'the "my own words" cue fires');
});

test('a memo document is a memo, a congratulation is a celebration', () => {
  const memoDoc = classifyJobKind('help me write a one-pager for [colleague]', {});
  assert.equal(memoDoc.family, 'prose');
  assert.equal(memoDoc.author, 'owner');
  assert.equal(memoDoc.genre, 'memo');
  assert.equal(memoDoc.surface, 'doc');

  const congrats = classifyJobKind('congrats on the launch! help me write a note for [colleague]', {});
  assert.equal(congrats.family, 'prose');
  assert.equal(congrats.author, 'owner');
  assert.equal(congrats.genre, 'celebration', 'a congratulation cue keeps the message a celebration');
});

test('repo docs and code stay non-owner, and a worker brief never becomes owner', () => {
  const repo = [
    'write the design doc for the landing queue',
    'update the README for the plugin',
    'prepare the release notes for 0.11',
  ];
  for (const prompt of repo) {
    const got = classifyJobKind(prompt, {});
    assert.equal(got.family, 'prose', prompt);
    assert.equal(got.author, 'repo', prompt);
  }
  const code = [
    'review this PR and fix the bug',
    'add a memo column to the notes table schema',
    'write a test for the review queue',
    'review the memo parser regex in lib/memo.js', // a code signal vetoes the same object
  ];
  for (const prompt of code) {
    assert.equal(classifyJobKind(prompt, {}).family, 'code', prompt);
  }
  // A delegated worker brief that mentions a memo doc is harness text, never owner prose.
  const brief = classifyJobKind('You are a read-only review worker. Read the brief at /tmp/brief.md and write your report as a short message about the memo doc.', {});
  assert.notEqual(brief.author, 'owner', 'the AGENT_BRIEF veto still holds');
  assert.equal(brief.family, 'prose');
});

test('an edit follow-up inherits priorOwnerKind; without it nothing changes', () => {
  const followUp = 'could you tweak the doc layout so it reads better? also make the doc more concise';
  // The earlier verdict: no owner object of its own, so it fell to the legacy repo label.
  const bare = classifyJobKind(followUp, {});
  assert.equal(bare.family, 'prose');
  assert.equal(bare.author, 'repo');
  assert.equal(bare.cues.includes('owner_prose_followup'), false);

  const prior = classifyJobKind(OWNER_DOCS[6][0], {});
  const followed = classifyJobKind(followUp, { priorOwnerKind: prior });
  assert.equal(followed.family, 'prose');
  assert.equal(followed.author, 'owner');
  assert.equal(followed.genre, 'memo');
  assert.equal(followed.surface, 'doc');
  assert.deepEqual(followed.cues, ['owner_prose_followup']);
  assert.equal(followed.legacy_job_type, bare.legacy_job_type, 'the v1 label does not move');

  // Only an owner-prose prior enables it; a repo/code prior, a non-owner follow-up, code text and an
  // agent brief do not.
  const repoPrior = classifyJobKind('write the design doc for X', {});
  assert.equal(classifyJobKind(followUp, { priorOwnerKind: repoPrior }).author, 'repo');
  assert.equal(classifyJobKind('fix the failing test in landing.js', { priorOwnerKind: prior }).author, null);
  assert.equal(classifyJobKind('tighten the memo parser in lib/memo.js', { priorOwnerKind: prior }).author, null);
  assert.equal(classifyJobKind(`Read the brief at /tmp/brief.md and polish it`, { priorOwnerKind: prior }).author, null);
});

test('the owner-genre vocabulary is closed and normalizeOwnerGenre maps free text onto it', () => {
  assert.deepEqual(OWNER_GENRES, [
    'evaluation', 'memo', 'celebration', 'thanks', 'announcement', 'feedback', 'reply', 'intro', 'request', 'other',
  ]);
  assert.ok(Object.isFrozen(OWNER_GENRES));
  for (const name of OWNER_GENRES) assert.equal(normalizeOwnerGenre(name), name);
  assert.equal(normalizeOwnerGenre('a team write-up'), 'memo');
  assert.equal(normalizeOwnerGenre('congrats on the launch'), 'celebration');
  assert.equal(normalizeOwnerGenre('something else entirely'), 'other');
  assert.equal(normalizeOwnerGenre(undefined), 'other');
});

// ---------------------------------------------------------------------------------------------
// The voice-correction cue table. The five correction follow-ups must match a
// voice cue; six code-shaped asks that merely contain the same words must NOT.
// ---------------------------------------------------------------------------------------------

test('the voice corrections match a voice cue', () => {
  const cases = [
    ["this doesn't sound like me at all", 'en_not_me'],
    ['the draft is completely off, just do a rewrite', 'en_bad_draft'],
    ['the wording is really bad, please rewrite it', 'en_bad_draft'],
    ['this is not my voice', 'en_not_me'],
    ["it's too formal, make it warmer", 'en_bad_draft'],
  ];
  for (const [text, expected] of cases) {
    assert.equal(matchVoiceCorrection(text), expected, text);
  }
  // a bare imperative at the end of the message is the same correction, without a code object
  assert.equal(matchVoiceCorrection('just do a rewrite'), 'en_bad_draft');
  assert.equal(matchVoiceCorrection('rewrite it.'), 'en_bad_draft');
  // the zh leg
  assert.equal(matchVoiceCorrection('这不像我，重写'), 'zh_not_me');
  assert.equal(matchVoiceCorrection('太正式了'), 'zh_not_me');
});

test('six code-shaped asks never fire a voice cue', () => {
  const negatives = [
    'rewrite the parser in rust',
    'please rewrite this function to be async',
    'we should rewrite the landing queue',
    'this is bad code, fix it',
    'can you rewrite the README to mention the new flag',
    "that's not what I asked — check lib/store.js",
  ];
  for (const text of negatives) {
    assert.equal(matchVoiceCorrection(text), null, text);
  }
});

// ---------------------------------------------------------------------------------------------
// The correction that NAMES its replacement, and the span it quotes.
// These are routing tables, not style knowledge — the cue names the intent and `extractQuotedRewrite`
// hands the caller the span; neither one decides whether the text is good.
// ---------------------------------------------------------------------------------------------

// An invented correction that names its replacement: the shape the cue is built for.
const INVENTED_CORRECTION = "It doesn't use my writing style, e.g., I would say 'the draft buries the "
  + "point under detail' instead.";

test('the correction that names its replacement is en_rewrite_pair, and only that', () => {
  assert.equal(matchVoiceCorrection(INVENTED_CORRECTION), 'en_rewrite_pair');
  assert.equal(matchVoiceCorrection("it doesn't match my voice"), 'en_rewrite_pair');
  assert.equal(matchVoiceCorrection("this does not use my own writing style"), 'en_rewrite_pair');
  // The three near-misses the cue must NOT swallow: a diagnosis, a repo ask, and a plain rewrite ask.
  for (const text of ['I would say this test is flaky', 'use the style guide', 'rewrite the README instead']) {
    assert.equal(matchVoiceCorrection(text), null, text);
  }
  // The cue vocabulary stays a lowercase rule name.
  const cue = VOICE_CORRECTION_CUES.find((row) => row.name === 'en_rewrite_pair');
  assert.ok(cue, 'en_rewrite_pair is in the table');
  assert.equal(cue.re.global, false);
});

test('extractQuotedRewrite returns the first quoted span, never an apostrophe', () => {
  assert.equal(extractQuotedRewrite(INVENTED_CORRECTION), 'the draft buries the point under detail');
  assert.equal(extractQuotedRewrite('please use "the draft buries the point" instead'), 'the draft buries the point');
  assert.equal(extractQuotedRewrite('please use “the draft buries the point” instead'), 'the draft buries the point');
  assert.equal(extractQuotedRewrite('please use ‘the draft buries the point’ instead'), 'the draft buries the point');
  // The opening quote must sit at a boundary, so a contraction can never open (or close) a span.
  assert.equal(extractQuotedRewrite("it doesn't work, don't merge"), null);
  assert.equal(extractQuotedRewrite("they don't use my voice and that's fine"), null);
  // The span must be prose-length, single-line, and must END at a real boundary.
  assert.equal(extractQuotedRewrite("say 'short' instead"), null, 'under 8 characters is not a rewrite');
  assert.equal(extractQuotedRewrite(`say '${'x'.repeat(401)}' instead`), null, 'over 400 characters is not a rewrite');
  assert.equal(extractQuotedRewrite("say 'a span\nover two lines' instead"), null, 'a span never crosses a newline');
  assert.equal(extractQuotedRewrite("say 'the draft buries the point'XYZ"), null, 'the closing quote must end the span');
  // A `(` or `:` before the opening quote is a boundary too, and the FIRST span wins.
  assert.equal(extractQuotedRewrite("rewrite: ('the draft buries the point')"), 'the draft buries the point');
  assert.equal(extractQuotedRewrite("I would say 'first span here' not 'second span here'"), 'first span here');
  for (const value of [null, undefined, 42, {}, '']) assert.equal(extractQuotedRewrite(value), null, String(value));
});

test('the cue table is frozen and exposes only rule names', () => {
  assert.ok(Object.isFrozen(VOICE_CORRECTION_CUES));
  assert.ok(VOICE_CORRECTION_CUES.every((cue) => Object.isFrozen(cue)));
  for (const cue of VOICE_CORRECTION_CUES) {
    assert.match(cue.name, /^[a-z_]+$/, cue.name);
    assert.ok(cue.re instanceof RegExp, cue.name);
    assert.equal(cue.re.global, false, `${cue.name} must not be a /g regex (lastIndex state)`);
  }
  // non-string / empty input is not a correction
  for (const value of [null, undefined, 42, {}, '', '   ']) {
    assert.equal(matchVoiceCorrection(value), null, JSON.stringify(value));
  }
});

test('a question ABOUT the owner\'s style is not a request to draft as the owner', () => {
  for (const q of ['Can you analyze my writing style, tone, and personality?', 'Can you analyze my writing style and tone?', 'describe my communication style']) {
    const kind = classifyJobKind(q);
    assert.notEqual(kind.author, 'owner', q);
  }
  // A drafting request that names the owner's style still is one.
  assert.equal(classifyJobKind('write the update to the team in my writing style').author, 'owner');
});
