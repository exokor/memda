'use strict';

// job-kind/v1 — ONE pure, deterministic job classifier.
//
// The v1 classifier (`classifyJob` in the model router plugin's features.js) labels "help me write a
// demo day note" as `coding_implement`, because its coding rule matches the bare word `write`.
// This module keeps that legacy classification verbatim (`classifyLegacyJob`, the v1 label the
// router still consumes) and adds a second axis on top of it:
//
//   family ∈ {code, prose, analysis, research, ops, other}
//   author ∈ {owner, agent, repo}     — only for family 'prose'
//
//   owner = text the owner will send or post to people as themselves (Slack note, email, card, reply)
//   agent = the assistant's own reply/report/summary to the owner
//   repo  = docs/README/commit/PR/design-doc text that lives in a codebase
//
// Owner prose also carries `surface`, `genre` and `venue`.
//
// Everything here is pure: no fs, no db, no network, no child process, no clock, no randomness.
// Text is read by the caller and only closed-vocabulary labels and cue NAMES leave this module —
// never a slice of the input. Every consumer (CTM recall broker, Memda router/hint, Slack
// auto-draft, model-router) calls this one classifier; nobody keeps a private copy of the rules.

const JOB_KIND_VERSION = 'job-kind/v1';

// ---------------------------------------------------------------------------------------------
// v1 legacy rules — moved verbatim from the model router plugin's features.js. The label
// vocabulary and the first-match-wins order are frozen: `legacy_job_type` must stay the exact v1
// label so the router's routing-features schema and trained weights keep their meaning.
// ---------------------------------------------------------------------------------------------

const SLASH_COMMAND_JOB = Object.freeze({
  'design-doc': 'design_doc',
  'code-review': 'code_review',
  'rfc-review': 'rfc_doc_review',
  'rfc': 'rfc_doc_review',
  'ctm-coding-test': 'coding_test_fix',
  'test-fix': 'coding_test_fix',
  'debug': 'coding_debug',
  'ctm-perf': 'data_analysis',
  'log-investigator': 'coding_debug',
  'opensource-gap-analysis': 'research',
  'delegate': 'coding_implement',
  'tl-commit': 'ops_shell',
  'verify': 'coding_test_fix',
  'run': 'ops_shell',
  'cost': 'data_analysis',
  'todos': 'other',
  'init': 'other',
});

// Ordered rules: first match wins. Every pattern is anchored on a word boundary so 'reset' is not
// 'set' and 'testimony' is not 'test'.
const JOB_RULES = Object.freeze([
  { job_type: 'ops_shell', re: /\b(?:kubectl|systemctl|launchctl|docker|rsync|ssh|scp|cron|pm2|aws|gcloud)\b|\bdeploy(?:ed|ing|ment)?\b|\brestart (?:the )?(?:service|server|primary)\b/ },
  { job_type: 'coding_test_fix', re: /\btests? (?:are |is )?(?:failing|red|broken)\b|\bfix (?:the )?(?:failing )?tests?\b|\bflake|flaky\b|\bci (?:is )?red\b|\bnode --test\b|\bnpm test\b|\bvitest\b|\bjest\b/ },
  { job_type: 'coding_debug', re: /\b(?:debug|stack ?trace|traceback|regression|crash(?:es|ed|ing)?|root cause)\b|\bwhy (?:does|is|did|are)\b|\bdoes ?n'?t work\b/ },
  { job_type: 'rfc_doc_review', re: /\brfc\b|\bdesign doc(?:ument)?\b[^\n]{0,40}\breview\b|\breview\b[^\n]{0,40}\b(?:rfc|design doc)\b/ },
  { job_type: 'code_review', re: /\bcode review\b|\breview (?:this|the) (?:diff|patch|pr|merge request|change)\b|\bpr review\b/ },
  { job_type: 'design_doc', re: /\bdesign doc(?:ument)?\b|\bwrite (?:a|the) design\b|\bdesign\b[^\n]{0,20}\bproposal\b/ },
  { job_type: 'writing', re: /\b(?:readme|changelog|docs?|documentation|blog|release notes?|write-?up|copyedit|proofread)\b/ },
  { job_type: 'research', re: /\b(?:research|census|survey|gap analysis|investigate|explore|find out|compare|prior art)\b/ },
  { job_type: 'data_analysis', re: /\b(?:analys[ei]|metrics?|statistics|dataset|benchmark|perf(?:ormance)? numbers?|cost report)\b/ },
  { job_type: 'coding_implement', re: /\b(?:implement|add|build|create|write|refactor|rename|migrate|support|wire up|feature)\b/ },
  { job_type: 'qa_explain', re: /\b(?:explain|what is|what'?s|how does|why do|tell me about|walk me through)\b/ },
]);

// The v1 label vocabulary, derived from the rules above so it cannot drift from them.
const LEGACY_JOB_TYPES = Object.freeze([
  ...new Set([
    ...Object.values(SLASH_COMMAND_JOB),
    ...JOB_RULES.map((rule) => rule.job_type),
    'other',
  ]),
].sort());

/**
 * The v1 legacy classifier, moved verbatim from features.js `classifyJob`. `slashCommand` is the
 * leading command when the caller already resolved one; otherwise a leading `/name` token is used.
 * @param {*} text
 * @param {{slashCommand?: string|null}} [options]
 * @returns {string} one of {@link LEGACY_JOB_TYPES}
 */
function classifyLegacyJob(text, options = {}) {
  const raw = typeof text === 'string' ? text : '';
  let slash = typeof options.slashCommand === 'string' ? options.slashCommand : null;
  if (!slash) {
    const m = raw.match(/^\s*\/([a-z0-9-]+)/i);
    if (m) slash = m[1].toLowerCase();
  }
  if (slash && SLASH_COMMAND_JOB[slash]) return SLASH_COMMAND_JOB[slash];

  const hay = raw.toLowerCase();
  // "review" plus a document link is the rfc_doc_review shape before the plain code_review rule.
  if (/\breview\b/.test(hay) && /(docs?\/|\.html|\.md\b|https?:\/\/)/.test(hay) && /\b(?:rfc|design|spec|proposal)\b/.test(hay)) {
    return 'rfc_doc_review';
  }
  for (const rule of JOB_RULES) {
    if (rule.re.test(hay)) return rule.job_type;
  }
  return 'other';
}

// ---------------------------------------------------------------------------------------------
// job-kind/v1 cues and rules
// ---------------------------------------------------------------------------------------------

// Rule NAMES that may appear in `cues`; never matched text.
const CUE_NAMES = Object.freeze([
  'slash_command',
  'repo_prose',
  'owner_voice_cue',
  'prose_verb',
  'owner_prose_object',
  'owner_doc_object',
  'owner_prose_followup',
  'zh_owner_prose',
  'slack_link',
  'code_signal',
  'legacy_rule',
  'weak_prose_override',
]);

// "in my own words" / "my writing style" are the same
// owner-voice claim as "my tone" — an owner asking for a document in their own register, not a
// repo doc. Every existing alternative stays.
const OWNER_VOICE_CUE = /\b(?:my (?:own )?(?:writing )?(?:tone|voice|style)|(?:use |in )?my (?:own )?words?|as me|the way i (?:would|do|write)|sounds? like me|in my (?:name|voice)|on my behalf)\b/i;
// Self-analysis asks about the owner's own writing (analyze / describe / assess / summarize / what is ... my
// style, tone, voice, personality). Routing table, not style knowledge.
const SELF_ANALYSIS_ASK = /\b(?:analy[sz]e|describe|assess|evaluate|summari[sz]e|characteri[sz]e|critique|what(?:'s| is| are)|how (?:would you )?describe)\b[^.?!\n]{0,40}\bmy (?:own )?(?:writing |communication )?(?:style|tone|voice|personality)\b/i;
// The DOCUMENT objects the owner signs or hands in (a write-up, a one-pager, an exec
// summary) — deliberately closed: never a bare `review`, `doc` or `case`, so "review this PR" and
// "add a memo column to the schema" stay code. `reviews? on each` is the plural-object phrasing; it
// is the one extension past the base table.
const OWNER_DOC_OBJECT = /\b(?:promo(?:tion)?\s+(?:case|doc|packet|package)s?|(?:perf(?:ormance)?|self|peer|year[- ]end|mid[- ]year|annual)\s+reviews?|self[- ]assessments?|calibration\s+(?:doc|notes?|summary)|exec(?:utive)?\s+(?:summary|update|doc)|one[- ]pager|1[- ]pager|memo|write-?up|reviews?\s+on\s+each)\b/i;
// The verbs that ask for one of those documents. Inflections are allowed (past and progressive forms
// of the same verbs), which is the one extension past the base table.
const OWNER_DOC_VERB = /\b(?:writ(?:e|es|ing)|draft(?:s|ed|ing)?|prepar(?:e|es|ed|ing)|compos(?:e|es|ed|ing)|fill(?:s|ed)?(?:\s+(?:in|out))?|updat(?:e|es|ed|ing)|rewrit(?:e|es|ing)|polish(?:es|ed|ing)?|tighten(?:s|ed|ing)?|sharpen(?:s|ed|ing)?)\b/i;
// A follow-up EDIT to the owner's own document — the rewrite pass that used to lose the
// owner kind (and with it the voice context). Only consulted when the broker memo says the session's
// last substantive prompt was owner prose, and never when the text is code or an agent brief.
const OWNER_FOLLOWUP_EDIT = /\b(?:tighten|sharpen|shorten|polish|tweak|rephrase|reword|make\s+(?:it|this|the\s+(?:doc|note|draft|text|message|section))|more\s+(?:sharp|concise|crisp|direct|formal|casual|warm))\b/i;
const PROSE_VERB = /\b(?:write|draft|compose|rewrite|reword|polish|reply|respond)\b/i;
const OWNER_PROSE_OBJECT = /\b(?:note|message|reply|response|e-?mail|card|post|announcement|letter|toast|shout-?out|thank[- ]?you|congrat\w*|demo day|farewell|welcome|intro(?:duction)?|kudos|recommendation|feedback for)\b/i;
// The zh leg of owner prose: the `帮我写/以我的口吻/回复他` shapes, plus a
// prose-verb + owner-object compound so a zh note phrased around another word (such as
// "帮我给同事写个祝福") is caught too. Object words are the zh prose nouns a golden row needs.
const ZH_OWNER_PROSE = /帮我(?:写|回|起草|改)|以我的(?:口吻|语气)|回复(?:他|她|一下)/;
const ZH_PROSE_VERB = /(?:写|撰写|起草|回复|回信|润色|改|拟)/;
const ZH_OWNER_OBJECT = /(?:祝福|感谢|邮件|消息|贺词|祝贺|道别|告别|欢迎|介绍|反馈|公告|通知|纪念|记念|备注|卡片|留言)/;
const SLACK_LINK = /slack\.com\/archives\/([CDG][A-Z0-9]+)/i;
// Code shapes that veto an owner-prose reading: a prompt about code stays code even when it uses a
// prose verb. Extended past the first cut so a code row carrying write/draft/reply/
// message/note keeps its `coding_implement` (or rescued-code) label.
const CODE_SIGNAL = /(?:\.(?:js|ts|py|go|rs|java|sql|sh|html|css)\b|\bfunctions?\b|\btests?\b|\bbugs?\b|\bcommits?\b|\bprs?\b|\bdiffs?\b|\bhandler\b|\bendpoint\b|\bapi\b|\bclass\b|\bmodule\b|\bcomponent\b|\bscript\b|\bparser\b|\bschema\b|\bmigration\b|\bregex\b|\bcli\b|\bhook\b|\bquery\b|\bwebsocket\b|\bwebhooks?\b|\bhotfix\b|\bconfig\b|\bdatabase\b|\bcompile\b|\bimport\b|\bexport\b)/i;
// Narrows one alternative here: `docs?\/` is now `docs\/`. The singular matched natural-language
// prompts that name a document word next to a slash-joined word and filed them as an owner document
// before the owner cues ever ran. A real repo path is `docs/…` (the golden row "document the api in
// docs/api.md"); a singular `doc/…` prompt still reaches `prose/repo` through the legacy `writing`
// rule, and no other alternative changed.
const REPO_PROSE = /\b(?:design doc|readme|changelog|release notes|commit message|pr description|docs\/)\b/i;

// legacy label -> family (step 4 map); prose author is `repo` except qa_explain (`agent`).
const LEGACY_FAMILY = Object.freeze({
  coding_implement: 'code',
  coding_debug: 'code',
  coding_test_fix: 'code',
  code_review: 'code',
  design_doc: 'prose',
  rfc_doc_review: 'prose',
  writing: 'prose',
  qa_explain: 'prose',
  research: 'research',
  data_analysis: 'analysis',
  ops_shell: 'ops',
  other: 'other',
});

// prose author of record for a legacy prose label (step 1 / step 4).
function legacyProseAuthor(legacyLabel) {
  return legacyLabel === 'qa_explain' ? 'agent' : 'repo';
}

// A bare `promotion` is only a celebration when a congratulation cue sits beside it ("congrats on the
// promotion!"); the same word otherwise names a document. Every other celebration word is
// unconditional.
const PROMOTION_CONGRATS = /(?:congrat|celebrat|well[- ]deserved|proud)[\s\S]{0,60}promotion|promotion[\s\S]{0,60}(?:congrat|celebrat|well[- ]deserved|proud)/i;

// owner-prose genre, first match wins. It adds `evaluation`/`memo` before `celebration` so a signed
// document is not read as a congratulation.
const GENRE_RULES = Object.freeze([
  ['evaluation', /promo(?:tion)?\s+(?:case|doc|packet|package)|perf(?:ormance)?\s+review|self[- ]?(?:review|assessment)|peer\s+review|calibration|(?:year[- ]end|mid[- ]year|annual)\s+review/i],
  ['memo', /\bmemo\b|one[- ]pager|1[- ]pager|exec(?:utive)?\s+(?:summary|update)|write-?up|\bproposal\b/i],
  ['celebration', new RegExp(`demo day|congrat|farewell|welcome|祝福|${PROMOTION_CONGRATS.source}`, 'i')],
  ['thanks', /thank|kudos|shout-?out|appreciat|感谢/i],
  ['announcement', /announc|org change|all-?hands|公告/i],
  ['feedback', /feedback|perf(?:ormance)? review/i],
  ['reply', /reply|respond|回复/i],
  ['intro', /\bintro/i],
  ['request', /\bask\b|request/i],
]);

// The closed owner-genre vocabulary. `normalizeOwnerGenre` is what a caller with free
// text ("promotion case", "a check-in note") uses: a name already in this list passes through, and
// anything else is classified by the genre rules.
const OWNER_GENRES = Object.freeze([
  'evaluation',
  'memo',
  'celebration',
  'thanks',
  'announcement',
  'feedback',
  'reply',
  'intro',
  'request',
  'other',
]);

function ownerGenre(raw) {
  for (const [genre, re] of GENRE_RULES) if (re.test(raw)) return genre;
  return 'other';
}

/**
 * Normalize a caller's genre hint onto the closed owner-genre vocabulary: a name in
 * {@link OWNER_GENRES} passes through, any other text is classified by the genre rules.
 * @param {*} text
 * @returns {string} one of {@link OWNER_GENRES}
 */
function normalizeOwnerGenre(text) {
  const raw = typeof text === 'string' ? text : '';
  const wanted = raw.trim().toLowerCase();
  if (OWNER_GENRES.includes(wanted)) return wanted;
  return ownerGenre(raw);
}

function ownerSurface(raw, genre) {
  const m = raw.match(SLACK_LINK);
  if (m) {
    const id = (m[1] || '').toUpperCase();
    if (id.startsWith('C')) return /\/p\d+/i.test(raw) ? 'slack_thread' : 'slack';
    if (id.startsWith('D')) return 'slack_dm';
    return 'slack'; // G (group)
  }
  if (/\bslack\b/i.test(raw)) return 'slack';
  if (/\be-?mail\b/i.test(raw)) return 'email';
  // An evaluation/memo the owner signs is a document even when it is a Google Doc link.
  if (/docs\.google/i.test(raw) && (genre === 'evaluation' || genre === 'memo')) return 'doc';
  if (/\bcard\b|docs\.google/i.test(raw)) return 'card_doc';
  return genre === 'reply' ? 'chat' : 'doc';
}

const PUBLIC_VENUE = /slack\.com\/archives\/C[A-Z0-9]+|\bchannel\b|\bthread\b|\bcard\b|all-?hands|\bteam\b/i;
const PRIVATE_VENUE = /slack\.com\/archives\/D[A-Z0-9]+|\bdms?\b|email to|privately/i;

function ownerVenue(raw) {
  if (PUBLIC_VENUE.test(raw)) return 'public';
  if (PRIVATE_VENUE.test(raw)) return 'private';
  return null;
}

// ---------------------------------------------------------------------------------------------
// job-kind/v1 voice-correction cues
//
// A follow-up that rejects the ASSISTANT'S DRAFT OF THE OWNER'S OWN PROSE is not an "accepted turn"
// — it is new evidence about the owner's voice. These cues are the deterministic detector for that
// one intent, and the cue NAME (never the matched text) is what leaves this module.
//
// The `rewrite` alternative is deliberately TAIL-ANCHORED and names no object: a bare rewrite
// request at the very end of a message is a correction of the draft, while a rewrite that names a
// code object (a parser, a function, the landing queue) is a code ask that must NOT be read as a
// voice correction (see the negative set in tests). Keeping the anchor is what makes the two sets
// disjoint.
// ---------------------------------------------------------------------------------------------

const VOICE_CORRECTION_CUES = Object.freeze([
  Object.freeze({
    name: 'en_not_me',
    re: /\b(?:not|doesn'?t|does not|don'?t) (?:sound|sounds) like me\b|\bnot my (?:tone|voice|style)\b|\bwould never (?:say|write)\b|\bnot how i (?:talk|write|say)\b/i,
  }),
  Object.freeze({
    name: 'en_bad_draft',
    re: /\b(?:very|really|actually|so) bad\b|\bcompletely off\b|(?:^|\s)(?:just )?(?:do a )?rewrite(?: it| this)?\s*[.!]?$|\binvented (?:your|my) own words\b|\btoo (?:formal|stiff|corporate|ai)\b/i,
  }),
  Object.freeze({
    // The correction that NAMES the replacement — a first-person suggestion of what to write instead,
    // or a statement that the draft does not use the owner's own words. It is the one cue whose
    // payload may be a quoted rewrite, which is why `extractQuotedRewrite` below sits beside it. The
    // `instead` leg is bounded (240 chars, no newline) so only the span inside the same sentence/line
    // can be the replacement. The second leg has no object: "doesn't match my voice" carries no quote
    // and simply stays a correction.
    name: 'en_rewrite_pair',
    re: /\b(?:i'?d|i would) (?:say|write|put)\b[^\n]{0,240}?\binstead\b|\b(?:doesn'?t|does not|didn'?t) (?:use|match) my (?:own )?(?:writing )?(?:style|voice|words)\b/i,
  }),
  Object.freeze({
    name: 'zh_not_me',
    re: /不像我|不是我的(?:语气|风格)|我不会这么说|重写|太正式/,
  }),
]);

// The four quote pairs an owner's replacement span is
// written in. ASCII first so `'…'` wins a tie, then the typographic pairs.
const REWRITE_QUOTE_PAIRS = Object.freeze([
  Object.freeze({ open: "'", close: "'" }),
  Object.freeze({ open: '"', close: '"' }),
  Object.freeze({ open: '‘', close: '’' }),
  Object.freeze({ open: '“', close: '”' }),
]);
// A replacement span is prose, not a fragment and not a document: 8-400 characters, one line.
const REWRITE_QUOTE_MIN = 8;
const REWRITE_QUOTE_MAX = 400;
// The span must END at a real boundary: whitespace, punctuation, or the end of the message. This is
// what keeps "it doesn't work, don't merge" (apostrophes only) from opening a quote.
const REWRITE_QUOTE_TAIL = '[\\s.,;:!?…)\\]}"\'’”]|$';

function escapeForRegExp(ch) {
  return ch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * The first span the owner QUOTED as their replacement text, or null. The opening quote must
 * follow the start of the message, whitespace, `(` or `:`, and the closing quote must be followed by
 * whitespace, punctuation or the end, so an apostrophe inside a word (`doesn't`) never opens a quote
 * and the two halves of a contraction never pair up. Pure: no state, no I/O, and the caller decides
 * what the span means.
 *
 * @param {*} text
 * @returns {string|null}
 */
function extractQuotedRewrite(text) {
  const raw = typeof text === 'string' ? text : '';
  if (!raw) return null;
  let best = null;
  for (const pair of REWRITE_QUOTE_PAIRS) {
    const re = new RegExp(
      `(^|[\\s(:])${escapeForRegExp(pair.open)}([^\\n]{${REWRITE_QUOTE_MIN},${REWRITE_QUOTE_MAX}}?)`
      + `${escapeForRegExp(pair.close)}(?=${REWRITE_QUOTE_TAIL})`,
      'g',
    );
    let match;
    while ((match = re.exec(raw)) !== null) {
      const at = match.index + match[1].length; // 1 = the consumed preamble character
      if (!best || at < best.at) best = { at, span: match[2] };
    }
  }
  return best ? best.span : null;
}

/**
 * The voice-correction cue a follow-up matches, or null. Order is the cue table's own (en_not_me
 * first), first match wins. Pure: no state, no I/O, and only a cue NAME leaves this function.
 *
 * @param {*} text
 * @returns {string|null}
 */
function matchVoiceCorrection(text) {
  const raw = typeof text === 'string' ? text : '';
  if (!raw) return null;
  for (const cue of VOICE_CORRECTION_CUES) {
    if (cue.re.test(raw)) return cue.name;
  }
  return null;
}

// A prompt that is itself a brief addressed to an agent (a delegated worker's "You are a read-only
// review worker. Read the brief at ...") or a harness XML envelope is never text the owner sends.
// `[program <name>] N update(s)` is the program digest and `<session-reply` an answered ask: both
// are harness text that quotes "reply to your message", never an owner request.
const AGENT_BRIEF = /^\s*(?:you are (?:a|an|the)\b|<[a-z][\w-]*[\s>])|\bread the brief at\b|\bbrief_path\b|\[program [^\]\n]{1,80}\] \d+ updates?\b|<session-(?:reply|ask)\b/i;
// The owner object must sit in the verb's own object phrase: within this many words before or after
// the verb (never the verb's own word) — a correction names the draft first ("your note is actually
// very bad. you need to rewrite it."). Without the window one word filled both slots
// ("Reply with exactly: ok") or a verb and a noun 2 KB apart in a worker brief did.
const VERB_OBJECT_WINDOW_WORDS = 8;
// "send" alone is mostly engineering talk ("the email send path", "the send button"), so it only
// counts when a message noun follows within 4 words: "Send a Slack reply to [colleague]".
const SEND_OWNER_MESSAGE = /\bsend\b(?:\s+\S+){0,3}?\s+(?:message|reply|response|e-?mail|note|letter|card|dm)\b/i;
const PROSE_VERB_ALL = new RegExp(PROSE_VERB.source, 'gi');
const OWNER_DOC_VERB_ALL = new RegExp(OWNER_DOC_VERB.source, 'gi');

// True when some occurrence of `verbRe` has `objectRe` inside its own object phrase: within
// VERB_OBJECT_WINDOW_WORDS words before or after the verb (never the verb's own word).
function verbGovernsObject(raw, verbReAll, objectRe) {
  verbReAll.lastIndex = 0;
  let match;
  while ((match = verbReAll.exec(raw)) !== null) {
    const after = raw.slice(match.index + match[0].length).split(/\s+/).filter(Boolean)
      .slice(0, VERB_OBJECT_WINDOW_WORDS).join(' ');
    if (objectRe.test(after)) return true;
    const before = raw.slice(0, match.index).split(/\s+/).filter(Boolean)
      .slice(-VERB_OBJECT_WINDOW_WORDS).join(' ');
    if (objectRe.test(before)) return true;
  }
  return false;
}

function verbGovernsOwnerObject(raw) {
  return verbGovernsObject(raw, PROSE_VERB_ALL, OWNER_PROSE_OBJECT);
}

// A document verb governing a document object ("help me write the write-up"). Code-signalled
// text is handled by the caller.
function docVerbGovernsDocObject(raw) {
  return verbGovernsObject(raw, OWNER_DOC_VERB_ALL, OWNER_DOC_OBJECT);
}

// Owner-prose cue evaluation (step 3). Returns the rule NAMES that fired, or null.
function ownerProseCues(raw) {
  const cues = [];
  // A question ABOUT the owner's style ("analyze my writing style") is a self-profile lookup, never a
  // request to draft as the owner, so a voice cue inside one does not count.
  const hasVoice = OWNER_VOICE_CUE.test(raw) && !SELF_ANALYSIS_ASK.test(raw);
  const hasVerb = PROSE_VERB.test(raw);
  const hasObject = hasVerb && verbGovernsOwnerObject(raw);
  const hasCode = CODE_SIGNAL.test(raw);
  const hasLink = SLACK_LINK.test(raw);
  const hasZh = ZH_OWNER_PROSE.test(raw) || (ZH_PROSE_VERB.test(raw) && ZH_OWNER_OBJECT.test(raw) && !hasCode);
  const hasOwnerDoc = !hasCode && docVerbGovernsDocObject(raw);

  if (hasVoice) cues.push('owner_voice_cue');
  if (hasOwnerDoc) cues.push('prose_verb', 'owner_doc_object');
  if (hasVerb && hasObject && !hasCode) cues.push('prose_verb', 'owner_prose_object');
  if (!hasCode && SEND_OWNER_MESSAGE.test(raw)) cues.push('prose_verb', 'owner_prose_object');
  if (hasZh) cues.push('zh_owner_prose');
  if (hasLink && hasVerb && !hasCode) cues.push('slack_link', 'prose_verb');
  return cues.length > 0 ? [...new Set(cues)] : null;
}

function makeResult(family, author, surface, genre, venue, confidence, legacyJobType, cues) {
  const isProse = family === 'prose';
  const isOwner = isProse && author === 'owner';
  return {
    version: JOB_KIND_VERSION,
    family,
    author: isProse ? author : null,
    surface: isOwner ? surface : null,
    genre: isOwner ? genre : null,
    venue: isOwner ? venue : null,
    confidence,
    legacy_job_type: legacyJobType,
    cues: cues.slice(),
  };
}

/**
 * The one job classifier (job-kind/v1). Pure and deterministic.
 *
 * @param {*} text  the user prompt (any language)
 * @param {{slashCommand?: string|null}} [opts]
 * @returns {{version: string, family: string, author: string|null, surface: string|null,
 *   genre: string|null, venue: string|null, confidence: string, legacy_job_type: string,
 *   cues: string[]}}
 */
function classifyJobKind(text, opts = {}) {
  const raw = typeof text === 'string' ? text : '';
  // `legacy_job_type` is ALWAYS the exact v1 label, computed the same way for every branch.
  const legacy = classifyLegacyJob(text, opts);

  let slash = typeof opts.slashCommand === 'string' ? opts.slashCommand : null;
  if (!slash) {
    const m = raw.match(/^\s*\/([a-z0-9-]+)/i);
    if (m) slash = m[1].toLowerCase();
  }

  // 1. a resolved slash command wins outright.
  if (slash && SLASH_COMMAND_JOB[slash]) {
    const label = SLASH_COMMAND_JOB[slash];
    const family = LEGACY_FAMILY[label] || 'other';
    return family === 'prose'
      ? makeResult('prose', legacyProseAuthor(label), null, null, null, 'rule', legacy, ['slash_command'])
      : makeResult(family, null, null, null, null, 'rule', legacy, ['slash_command']);
  }

  // 2. repo text (docs/README/commit/PR/design doc) is prose the codebase owns.
  if (REPO_PROSE.test(raw)) {
    return makeResult('prose', 'repo', null, null, null, 'rule', legacy, ['repo_prose']);
  }

  // 3. owner prose (before the legacy rules — the whole point of v1's `write` failure).
  const agentBrief = AGENT_BRIEF.test(raw);
  const ownerCues = agentBrief ? null : ownerProseCues(raw);
  if (ownerCues) {
    const genre = ownerGenre(raw);
    return makeResult('prose', 'owner', ownerSurface(raw, genre), genre, ownerVenue(raw), 'rule', legacy, ownerCues);
  }

  // 3b. an EDIT FOLLOW-UP to the owner's own document keeps the session's owner kind: a request to
  // adjust a document that names no owner object of its own would otherwise lose, in the rewrite pass,
  // the voice context the first turn earned. Only an owner-prose prior enables it, and code text or an
  // agent brief is never an owner follow-up.
  const prior = opts.priorOwnerKind;
  if (prior && prior.family === 'prose' && prior.author === 'owner'
    && !agentBrief && !CODE_SIGNAL.test(raw) && OWNER_FOLLOWUP_EDIT.test(raw)) {
    return makeResult('prose', 'owner', prior.surface, prior.genre, prior.venue, 'rule', legacy, ['owner_prose_followup']);
  }

  // 4. legacy label -> family.
  const family = LEGACY_FAMILY[legacy] || 'other';
  const codeish = CODE_SIGNAL.test(raw);
  // A strong code signal beats the two weak buckets: an unclassified prompt ('other', e.g.
  // "draft a migration for the notes table") and the legacy docs-keyword bucket (`writing`, which
  // matches a bare "release note"/"blog"/"docs" even when the prompt names code, e.g. "write a
  // function that formats the release note string"). design_doc/rfc_doc_review/qa_explain are
  // explicit doc/explain tasks and keep their prose reading.
  if (codeish && (family === 'other' || (family === 'prose' && legacy === 'writing'))) {
    return makeResult('code', null, null, null, null, 'rule', legacy, ['legacy_rule', 'code_signal']);
  }
  if (family === 'prose') {
    return makeResult('prose', legacyProseAuthor(legacy), null, null, null, 'rule', legacy, ['legacy_rule']);
  }

  // 5. Removed: "a prose verb with no code signal on a coding_implement prompt is weak owner prose" —
  // those prompts ("write the implementation plan", "write a bubble sort") are all coding/review asks.
  // Owner prose needs a step-3 cue.
  return makeResult(family, null, null, null, null, 'rule', legacy, ['legacy_rule']);
}

module.exports = {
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
};
