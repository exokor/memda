'use strict';

// The
// publish gate's ONE sink registry. A "sink" is a tool call that PUBLISHES text as the owner —
// Slack/Gmail/Docs through MCP, or a shell command that drives Docs/Gmail through `gws`.
//
// PURE. Nothing here reads the filesystem, the clock, the environment, a database or a network: the
// same call answers the same verdict in the hook process (which refuses the call) and in CTM (which
// decides it), so the two can never disagree about what a sink is.
//
// TOOL FACTS, NEVER USER FACTS. Every entry below is a shape of a TOOL (a server/tool name, a
// command verb); none of them is a name, a language, a team or a document. The registry is therefore
// the same for every user, and a new surface is a new DATA row here rather than a special case
// anywhere else.
//
// WHY THE NAME TEST IS TWO-SIDED. An MCP tool arrives as `mcp__<server>__<tool>`, and both sides can
// name the surface: `mcp__slack__slack_send_message` (server) and `mcp__memda__slack_send_message`
// (tool — Memda exposes its own Slack tool under its own server name). So a row matches when the
// SERVER segment OR the TOOL segment names the surface, and the TOOL segment carries the verb.
//
// NEVER SINKS (the gate must not interfere with these): CTM's own session messaging (`send_message`,
// `SendMessage`, `mcp__ctm__send_message` — a name with no slack/gmail/docs surface), session asks
// (`memda_session_ask`/`memda_session_reply`), the landing tools, file writes (`Write`/`Edit`), and
// git. None of them carries a sink surface name, so the rules below cannot reach them.
//
// The gws rule is NOT re-implemented here: packages/ctm/lib/agent-doc-writes.js is the one
// gws/argv matcher in the tree, and the shell half of this module reads its exports.
// Do not write a second gws matcher.

const docWrites = require('@memda/ctm/lib/agent-doc-writes');

/** The surfaces a sink can publish to. */
const SURFACES = Object.freeze(['slack', 'email', 'doc']);
/** Publishing under this many words is exempt (25). */
const MIN_GATED_WORDS = 25;
/** The 5-word shingle Jaccard at which a check receipt covers the published text. */
const MATCH_JACCARD = 0.5;
/** The shingle width (`shingleJaccard(a, b, { n = 5 })`). */
const DEFAULT_SHINGLE_N = 5;

// The shell-shaped tool names whose command this module reads. Both providers' spellings are here
// (Claude's `Bash`, Codex's `shell`/`local_shell`/`exec_command`/`bash`/`command`), exactly the set
// lib/api/ingress.js#CODEX_SHELL_TOOLS already names.
const SHELL_TOOLS = Object.freeze(new Set([
  'Bash', 'bash', 'shell', 'local_shell', 'exec_command', 'command', 'Bash command',
]));

// ── the frozen DATA registry ─────────────────────────────────────────────────────────────────────
// One row per surface: `name` names the surface (tested against the MCP server segment, the MCP tool
// segment, or the whole bare name), `action` is the publish verb the tool segment must END with. A
// read (`slack_search`, `mail_read`, `docs_get`) names the surface and fails the verb test, so it is
// never a sink.
const SINK_TOOL_RULES = Object.freeze([
  Object.freeze({
    surface: 'slack',
    name: /(?:^|[^a-z])slack/i,
    action: /(?:^|_)(?:send_message|post_message|schedule_message|reply_to_thread|reply|send)$/i,
  }),
  Object.freeze({
    surface: 'email',
    name: /(?:^|[^a-z])(?:gmail|mail)/i,
    action: /(?:^|_)(?:send_message|send|create_draft|drafts_create|reply)$/i,
  }),
  Object.freeze({
    surface: 'doc',
    name: /(?:^|[^a-z])(?:google[_ ]?docs|gdocs|docs|documents)/i,
    action: /(?:^|_)(?:batch_update|insert_text|replace_all_text|append_text|create|update)$/i,
  }),
]);

// The published-text argument names, most specific first. A surface that carries none of them yields
// `text: null` — which is a legitimate answer: the gate then only asks that SOME check ran this turn
// ("text = the text payload it extracts; null when not extractable").
const MCP_TEXT_FIELDS = Object.freeze({
  slack: Object.freeze(['text', 'message', 'markdown_text']),
  email: Object.freeze(['body', 'text', 'message', 'html']),
  doc: Object.freeze([]),
});

function isPlainObject(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

/** `mcp__<server>__<tool>` split into its two segments, or null for any other name shape. */
function mcpParts(toolName) {
  const name = String(toolName == null ? '' : toolName);
  if (!name.startsWith('mcp__')) return null;
  const rest = name.slice('mcp__'.length);
  const separator = rest.indexOf('__');
  if (separator < 0) return null;
  const server = rest.slice(0, separator);
  const tool = rest.slice(separator + 2);
  if (!server || !tool) return null;
  return { server, tool };
}

/** The sink row a tool NAME matches, or null. Name-only: no tool input is needed to answer this. */
function sinkRuleForToolName(toolName) {
  const parts = mcpParts(toolName);
  // A bare name is its own tool segment (with no server segment to match against), so the tool
  // segment test below is the only one that can reach it: `slack_send_message` matches,
  // `send_message` (CTM session messaging) does not.
  const server = parts ? parts.server : '';
  const tool = parts ? parts.tool : String(toolName == null ? '' : toolName);
  if (!tool) return null;
  for (const rule of SINK_TOOL_RULES) {
    if (!rule.action.test(tool)) continue;
    if (rule.name.test(server) || rule.name.test(tool)) return rule;
  }
  return null;
}

/** Every string value under a key named `text` anywhere in a parsed JSON argument (batchUpdate). */
function collectTextKeyValues(value, out) {
  if (Array.isArray(value)) {
    for (const item of value) collectTextKeyValues(item, out);
    return;
  }
  if (!isPlainObject(value)) return;
  for (const [key, item] of Object.entries(value)) {
    if (key === 'text' && typeof item === 'string' && item) out.push(item);
    else collectTextKeyValues(item, out);
  }
}

function joinTexts(values) {
  const kept = values.filter((value) => typeof value === 'string' && value.length > 0);
  if (!kept.length) return null;
  return kept.join('\n\n');
}

// The generic fallback text of an argument object: every string below it, in depth-first order. Only
// reached when a surface's own field names found nothing (a provider build that spells the body
// differently), so an unknown argument name still counts its words instead of reading as "no text".
const MAX_FALLBACK_CHARS = 64 * 1024;

function collectAllStrings(value, out, budget) {
  if (out.chars >= MAX_FALLBACK_CHARS) return;
  if (typeof value === 'string') {
    if (value) {
      out.values.push(value);
      out.chars += value.length;
    }
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) collectAllStrings(item, out, budget);
    return;
  }
  if (!isPlainObject(value)) return;
  for (const item of Object.values(value)) collectAllStrings(item, out, budget);
}

/** The published text of an MCP sink call, or null when this call's arguments carry no string at all. */
function mcpPublishedText(surface, toolInput) {
  const input = isPlainObject(toolInput) ? toolInput : {};
  if (surface === 'doc') {
    // A Docs batchUpdate publishes the `text` of its insertText requests, wherever they nest.
    const texts = [];
    collectTextKeyValues(input, texts);
    const joined = joinTexts(texts);
    if (joined) return joined;
  } else {
    for (const field of MCP_TEXT_FIELDS[surface] || []) {
      const value = input[field];
      if (typeof value === 'string' && value) return value;
    }
  }
  const collected = { values: [], chars: 0 };
  collectAllStrings(input, collected, MAX_FALLBACK_CHARS);
  return joinTexts(collected.values);
}

/** The published text of a shell sink call: the `"text"` values and heredoc bodies of its command. */
function shellPublishedText(command) {
  return joinTexts(docWrites.docWriteTexts(command));
}

/**
 * The publish sink a tool call is, or `{ sink: false, text: null, surface: null }`.
 * @param {{toolName?: string, toolInput?: object|string}} [call]
 * @returns {{sink: boolean, text: string|null, surface: 'slack'|'email'|'doc'|null}}
 */
function isOwnerSink({ toolName, toolInput } = {}) {
  const name = String(toolName == null ? '' : toolName);
  if (name && SHELL_TOOLS.has(name)) {
    const command = docWrites.shellCommandOf(toolInput);
    if (!command) return { sink: false, text: null, surface: null };
    if (docWrites.isDocWriteCommand(command)) {
      return { sink: true, text: shellPublishedText(command), surface: 'doc' };
    }
    if (docWrites.isGmailSendCommand(command)) {
      return { sink: true, text: shellPublishedText(command), surface: 'email' };
    }
    return { sink: false, text: null, surface: null };
  }
  const rule = sinkRuleForToolName(name);
  if (!rule) return { sink: false, text: null, surface: null };
  return { sink: true, text: mcpPublishedText(rule.surface, toolInput), surface: rule.surface };
}

// ── the shingle overlap test ─────────────────────────────────────────────────────────────────────
// Copied from packages/agent/lib/ai-shingle-index.js (its tokenizer, its 52-bit FNV-1a-style combine and its
// n-gram identity: n consecutive tokens joined by one space, hashed). Both sides of the gate — the
// check's draft and the published text — are shingled HERE, so the two can never drift. The index's
// 1-in-4 sampling is deliberately NOT copied: it exists to bound a multi-million-shingle index, and
// both sides here are one message long.
// `\p{M}` (a combining mark) is part of the run: a vowel sign or a diacritic belongs to the character
// it follows, and leaving it out would cut every Devanagari, Arabic, Hebrew or Vietnamese word into a
// character per mark. Marks are not letters, so the run class has to say so explicitly.
const TOKEN_RE = /[\p{L}\p{N}\p{M}]+/gu;
const MARK_RE = /\p{M}/u;
// NFKC is only meaningful for text that holds a non-ASCII character, and this test is the guard that
// keeps the common case (ASCII: prose, JSON, code) on exactly the code path it was on before.
const NON_ASCII_RE = /[^\x00-\x7f]/;

// Unicode Standard Annex #29, "Word Boundaries": a boundary rule finds word edges in scripts that
// separate words with a space, but for Han, the Japanese kana, Thai, Lao, Khmer and Myanmar the
// standard says a DICTIONARY is required — so a letter/number run in those scripts is not a word and
// no letter-run rule can find its edges. This module never pretends otherwise: such a run is split
// into overlapping character bigrams, which is language-neutral (no word list, no locale setting) and
// gives the shingle/Jaccard tests something to match on. The common case — text with none of these
// characters — never reaches that path (one `UNDELIMITED_RE.test`), so it stays exactly as cheap and
// exactly as it was.
const UNDELIMITED_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Thai}\p{Script=Lao}\p{Script=Khmer}\p{Script=Myanmar}]/u;

/**
 * The maximal segments of ONE letter/number run: each is entirely undelimited-script characters or
 * entirely not. Iteration is by code point (`for...of`), so an astral character is one unit. A
 * combining mark never switches segment — it continues the character it follows, so a marked letter
 * stays in the same segment as its base.
 * @param {string} run
 * @returns {Array<{text: string, undelimited: boolean}>}
 */
function runSegments(run) {
  const out = [];
  let text = '';
  let undelimited = false;
  for (const ch of run) {
    const chUndelimited = MARK_RE.test(ch) ? undelimited : UNDELIMITED_RE.test(ch);
    if (text && chUndelimited !== undelimited) { out.push({ text, undelimited }); text = ''; }
    text += ch;
    undelimited = chUndelimited;
  }
  if (text) out.push({ text, undelimited });
  return out;
}

/**
 * The one text transform both tokenizers below match against: lower-case, then NFKC when the text
 * holds any non-ASCII character. NFKC folds a decomposed spelling onto its composed form, so the same
 * text typed two ways gives the same tokens — and ASCII-only text skips it entirely.
 */
function normaliseForMatch(text) {
  const s = String(text == null ? '' : text).toLowerCase();
  return NON_ASCII_RE.test(s) ? s.normalize('NFKC') : s;
}

/**
 * ONE letter/number run -> its tokens, in order, each tagged with whether it came from an
 * undelimited-script segment (which is what makes a 2-code-point bigram a legitimate term).
 * A not-undelimited segment is one token (the run itself, in the common case); an undelimited segment
 * of k code points yields its k-1 overlapping bigrams (or the one character when k is 1).
 * @param {string} run
 * @returns {Array<{token: string, undelimited: boolean}>}
 */
function tokenizeRun(run) {
  const out = [];
  for (const segment of runSegments(run)) {
    if (!segment.undelimited) { out.push({ token: segment.text, undelimited: false }); continue; }
    const points = Array.from(segment.text);
    if (points.length === 1) out.push({ token: points[0], undelimited: true });
    else {
      for (let i = 0; i + 1 < points.length; i += 1) out.push({ token: points[i] + points[i + 1], undelimited: true });
    }
  }
  return out;
}

function tokenize(text) {
  const lower = normaliseForMatch(text);
  const matches = lower.match(TOKEN_RE);
  if (!matches) return [];
  if (!UNDELIMITED_RE.test(lower)) return matches;
  const out = [];
  for (const run of matches) for (const part of tokenizeRun(run)) out.push(part.token);
  return out;
}

// Built once, lazily: constructing an Intl.Segmenter is the costly part and the gate calls this on
// every sink. The locale is deliberately `undefined` (the environment default) — no language is
// chosen here, and no language NAME appears anywhere in this module.
let wordSegmenter;
let wordSegmenterProbed = false;
function wordSegmenterInstance() {
  if (!wordSegmenterProbed) {
    wordSegmenterProbed = true;
    wordSegmenter = typeof Intl !== 'undefined' && typeof Intl.Segmenter === 'function'
      ? new Intl.Segmenter(undefined, { granularity: 'word' })
      : null;
  }
  return wordSegmenter;
}

/** How many words one undelimited segment holds (UAX #29 dictionary segmentation). */
function countSegmentedWords(segment) {
  const segmenter = wordSegmenterInstance();
  // No segmenter in this engine: one word per two characters is the honest fallback for a script
  // whose words average one or two characters, and it keeps a long clause past the 25-word gate.
  if (!segmenter) return Math.ceil(Array.from(segment).length / 2);
  let words = 0;
  for (const part of segmenter.segment(segment)) if (part.isWordLike) words += 1;
  return words;
}

function hashText(str) {
  let h = 0x811c9dc5; // FNV-1a 32-bit offset basis
  let g = 0x9e3779b9;
  for (let i = 0; i < str.length; i += 1) {
    const code = str.charCodeAt(i);
    h = Math.imul(h ^ code, 0x01000193) >>> 0;
    g = Math.imul(g ^ (code + 0x85ebca6b), 0x85ebca6b) >>> 0;
  }
  return (h >>> 0) * 0x200000 + ((g >>> 11) >>> 0);
}

/**
 * How many words a text holds (the "under 25 words is exempt" count). A token from a
 * space-delimited script counts one; an undelimited run is counted by UAX #29's own word rules
 * (Intl.Segmenter), because counting its bigrams would over-count a clause by an order of magnitude
 * in the other direction. The 25-word threshold itself is unchanged.
 */
function wordCount(text) {
  const lower = normaliseForMatch(text);
  const matches = lower.match(TOKEN_RE);
  if (!matches) return 0;
  if (!UNDELIMITED_RE.test(lower)) return matches.length;
  let count = 0;
  for (const run of matches) {
    for (const segment of runSegments(run)) {
      count += segment.undelimited ? countSegmentedWords(segment.text) : 1;
    }
  }
  return count;
}

function shingleWidth(n) {
  return Number.isFinite(Number(n)) && Number(n) >= 1 ? Math.trunc(Number(n)) : DEFAULT_SHINGLE_N;
}

/** The distinct n-word shingle hashes of a text, in first-seen order. */
function shingleHashes(text, n = DEFAULT_SHINGLE_N) {
  const width = shingleWidth(n);
  const tokens = tokenize(text);
  if (tokens.length < width) return [];
  const out = [];
  for (let i = 0; i + width <= tokens.length; i += 1) {
    out.push(hashText(tokens.slice(i, i + width).join(' ')));
  }
  return out;
}

/** The shingle SET of a text — what a turn's receipt map stores. */
function shingleSet(text, n = DEFAULT_SHINGLE_N) {
  return new Set(shingleHashes(text, n));
}

// ── The
// source-fidelity half of the publish gate. The check's own RESULT reports claims a fetched source
// contradicts; the gate holds an owner send that still carries one of them, or whose covering check
// skipped the comparison. PURE, exactly like the rest of this module: the same three functions
// answer in the hook process and in CTM.
//
// The claim text is DATA, never a rule: only the SUBSTRING test below is fixed here. `blockedClaim`
// receives claims already normalised by `normaliseClaim` (the caller normalises on the way in), so
// the scan is one `String.prototype.includes` per claim — no second threshold, and no paraphrase
// slipping through (an exact match has no false positive).
const SOURCE_SKIPPED_REASON = 'Run memda_writing_check on this text without evidence:false before sending it as the owner.';
/** How much of the contradicted sentence the deny reason names ("the first 160 characters"). */
const BLOCKED_CLAIM_EXCERPT_CHARS = 160;

/** A claim's canonical form for the gate: lower-cased, whitespace runs collapsed to one space, trimmed. */
function normaliseClaim(text) {
  return String(text == null ? '' : text).toLowerCase().replace(/\s+/g, ' ').trim();
}

/**
 * The first blocking claim the outgoing text still contains, or null. `blocking` arrives already
 * normalised, so each entry is tested verbatim; an empty entry is ignored rather than matched
 * against every text.
 * @param {string} outgoingText
 * @param {string[]} blocking
 * @returns {string|null}
 */
function blockedClaim(outgoingText, blocking) {
  const haystack = normaliseClaim(outgoingText);
  if (!haystack) return null;
  const claims = Array.isArray(blocking) ? blocking : [];
  for (const claim of claims) {
    if (typeof claim !== 'string' || !claim) continue;
    if (haystack.includes(claim)) return claim;
  }
  return null;
}

/** The deny reason for a contradicted sentence: names the sentence and the two ways forward. */
function sourceBlockedReason(claim) {
  const excerpt = String(claim == null ? '' : claim).slice(0, BLOCKED_CLAIM_EXCERPT_CHARS);
  return `A source this session read contradicts a sentence in this text: "${excerpt}". Change the sentence, or re-run memda_writing_check with \`disputed\` naming the claim and why the source does not contradict it.`;
}

/** The 5-word shingle Jaccard of two texts (`shingleJaccard(a, b, { n = 5 })`). */
function shingleJaccard(a, b, { n = DEFAULT_SHINGLE_N } = {}) {
  return shingleJaccardWithSet(shingleSet(a, n), b, { n });
}

/** The same Jaccard against an ALREADY-BUILT shingle set (the receipt map's stored side). */
function shingleJaccardWithSet(set, text, { n = DEFAULT_SHINGLE_N } = {}) {
  const left = set instanceof Set ? set : new Set();
  if (!left.size) return 0;
  let right;
  if (typeof text === 'string' || text == null) right = shingleSet(text, n);
  else if (text instanceof Set) right = text;
  else right = new Set();
  if (!right.size) return 0;
  let intersection = 0;
  for (const hash of right) if (left.has(hash)) intersection += 1;
  const union = left.size + right.size - intersection;
  return union > 0 ? intersection / union : 0;
}

// ── activation by DESTINATION.
//
// The sink registry above says where a publish goes (`slack`, `email`, `doc`); the owner's writing
// rules are keyed by the RULE surface the text lands on (`chat`, `email`, `text`, `document`;
// `text` was added, which has no sink — see `ruleSurfaceOf`). The two
// vocabularies are not the same — `slack_thread` and `slack_dm` are both chat, and `card_doc` is a
// document — so the mapping lives here, in the one registry both CTM and Memda already import,
// rather than being spelled again at each call site. PURE and DATA-only, like the rest of the file.
//
// WHY THE DENIAL NAMES BOTH. A refused publish must tell the caller which surface to run the check
// with: `surface` is the CHECK's argument (`"slack"`, `"email"`, `"doc"`), while the parenthetical
// and the trailing noun are what the RULES are filed under (`chat`, `email`, `documents`). Telling
// the caller the sink's own name only ("slack") would leave them guessing that the rules are
// per-rules-surface, which is what these rules changed.
const RULE_SURFACE_OF_SINK = Object.freeze({ slack: 'chat', email: 'email', doc: 'document' });

// Per rule surface: the surface ARGUMENT `memda_writing_check` takes, and the noun the denial uses
// when it says which rules the check result lists. `chat`'s argument is `slack` because the check's
// surface vocabulary is the sink registry's (an agent publishes to Slack/Docs/Gmail), and both
// Slack DM and Slack thread calls are `slack` there.
const RULE_SURFACE_CHECK_ARG = Object.freeze({ chat: 'slack', email: 'email', document: 'doc' });
const RULE_SURFACE_NOUN = Object.freeze({ chat: 'chat', email: 'email', document: 'documents' });

// The INVERSE of `ruleSurfaceOf` — the REPRESENTATIVE sink surface of a
// rule surface, derived from the ONE table above so the two directions can never drift. A route names
// a rule surface (`chat | email | document`), but the writing pack speaks sink surfaces
// (`slack | email | doc | card_doc`): a `document` route fed to the pack as `document` is an unknown
// name and reads as the MESSAGE register (writing-pack.js#registerOfSurface), so the register-dependent
// parts of the pushed block would be built for a chat message while the rules are document rules.
// `slack` is the representative of `chat` (Slack DM and Slack thread are both `chat`; the pack's
// `surfaceSourceFilter` reads `slack*`), and `doc` the representative of `document`.
const SINK_OF_RULE_SURFACE = Object.freeze(
  Object.entries(RULE_SURFACE_OF_SINK).reduce((acc, [sink, rule]) => {
    if (!Object.prototype.hasOwnProperty.call(acc, rule)) acc[rule] = sink;
    return acc;
  }, {}),
);

/**
 * The representative SINK surface a rule surface names, or null when the value is not a rule surface
 * (`chat` -> `slack`, `email` -> `email`, `document` -> `doc`). A `hasOwnProperty` guard, not an `in`
 * test: a frozen object literal still inherits Object.prototype, so `'constructor'` would otherwise
 * read as a known surface.
 * @param {unknown} value
 * @returns {'slack'|'email'|'doc'|null}
 */
function sinkOfRuleSurface(value) {
  return typeof value === 'string' && Object.prototype.hasOwnProperty.call(SINK_OF_RULE_SURFACE, value)
    ? SINK_OF_RULE_SURFACE[value] : null;
}

/** Today's surface-agnostic denial, kept verbatim as the fallback for an unknown sink surface. */
const SINK_REASON = 'This call publishes text as the owner. Run memda_writing_check on this exact text first (memda_writing_pack if you have not loaded the owner\'s voice), then retry. The check does not have to pass.';

/**
 * The RULE surface a surface name publishes onto (`ruleSurfaceOf`), or null when the name
 * is not one we know. Accepts both vocabularies: a sink surface (`slack_dm`, `card_doc`) and a rule
 * surface (`chat`, `document`). Null is the safe answer — a check whose stored surface is null covers
 * no send, so an unrecognised name can never widen a cover.
 *
 * `text` is a rule surface (the owner's iMessage/SMS sent rows). It has NO sink —
 * `RULE_SURFACE_OF_SINK` gains nothing, because no send tool publishes a text (packages/agent/actions/senders/
 * sms.js throws `sender_unimplemented`), so no publish gate can ever name it. Its rules reach a text
 * draft through the pack and the check, which is what this mapping feeds.
 * @param {unknown} value
 * @returns {'chat'|'email'|'text'|'document'|null}
 */
function ruleSurfaceOf(value) {
  switch (value) {
    case 'slack':
    case 'slack_thread':
    case 'slack_dm':
    case 'chat':
      return 'chat';
    case 'email':
      return 'email';
    case 'imessage':
    case 'sms':
    case 'text':
      return 'text';
    case 'doc':
    case 'card_doc':
    case 'document':
      return 'document';
    default:
      return null;
  }
}

/**
 * The denial for a refused publish, naming the rule surface and the `surface` the check takes
 * (`sinkReason`). Falls back to SINK_REASON for a sink surface the map above does not know, so
 * an unknown destination denies exactly as it did before this change.
 * @param {unknown} sinkSurface
 * @returns {string}
 */
function sinkReason(sinkSurface) {
  // A typeof test, not a truthiness test: a frozen object literal still inherits Object.prototype, so
  // `RULE_SURFACE_OF_SINK['constructor']` is a function — a truthy non-surface that would print a
  // bizarre denial. Only the three literals in the map are surfaces.
  const rule = typeof sinkSurface === 'string' ? RULE_SURFACE_OF_SINK[sinkSurface] : undefined;
  if (typeof rule !== 'string') return SINK_REASON;
  return `This call publishes text as the owner (${rule}). Run memda_writing_check on this exact text with surface "${RULE_SURFACE_CHECK_ARG[rule]}" first, then retry. Its result lists the owner's writing rules for ${RULE_SURFACE_NOUN[rule]}. The check does not have to pass.`;
}

module.exports = {
  isOwnerSink,
  ruleSurfaceOf,
  sinkOfRuleSurface,
  sinkReason,
  RULE_SURFACE_OF_SINK,
  SINK_OF_RULE_SURFACE,
  SINK_REASON,
  shingleJaccard,
  shingleJaccardWithSet,
  shingleHashes,
  shingleSet,
  tokenize,
  tokenizeRun,
  runSegments,
  UNDELIMITED_RE,
  wordCount,
  normaliseClaim,
  blockedClaim,
  sourceBlockedReason,
  SURFACES,
  MIN_GATED_WORDS,
  MATCH_JACCARD,
  DEFAULT_SHINGLE_N,
  SOURCE_SKIPPED_REASON,
  BLOCKED_CLAIM_EXCERPT_CHARS,
  SHELL_TOOLS,
  SINK_TOOL_RULES,
};
