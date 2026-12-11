'use strict';

// The deterministic pre-display check behind `memda_writing_check`: text the owner is about to send
// or post as themselves.
//
// This is the answer: exemplars were in the model's context and four drafts still failed.
// The owner/rejected gap is large and computable (warm words per 100w 1.6–4.3 vs 0.0–1.1; quoted
// lines 0 vs 3), so the check measures distance from THE OWNER — never from a style guide:
// a "good writing" norm would push the owner toward a generic register.
//
// Every violation below is produced by a plain string/regex rule: no clock, no randomness, no I/O,
// no LLM. The same draft and band must produce a `deepEqual` result on every run, which is
// why every regex is compiled fresh inside the call that uses it (a module-level `/g` regex would
// carry `lastIndex` between calls) and why nothing here sorts by anything but input order.
//
// This module is deliberately dependency-free beyond `./writing-metrics` (lint/dependency-rules.json
// ladder: `packages/agent/lib` may reach only `shared` and `packages/agent/lib`) — the brain lookup that decides
// whether a quoted line came from a third-party message is INJECTED by `memory/writing-pack.js`.
// The structure profile sees through the same door: it is handed in as `options.structure`, and
// the two cycle-free-leaf helpers it is measured with (`structureFeatures`, `normalizeForm`) arrive as
// `options.structureApi`, which `memory/writing-check-run.js` builds from
// `require('./writing-message-read')`. A static `../memory/...` require here would be a new
// dependency-lint `shared-memda` violation (the ladder allows `packages/agent/lib` only `packages/shared/**` and
// `packages/agent/lib/**`), and `memory/writing-message-read.js` stays the ONE definition of both helpers.

const { computeVoiceMetrics } = require('./writing-metrics');

const SPAN_MAX = 160;
const QUOTE_MIN_WORDS = 4;

const WORD_RE = /[\p{L}][\p{L}\p{N}\p{M}'’-]*/gu;
const SENTENCE_SPLIT_RE = /[.!?]+\s|\n{2,}/;
// NFKC is only meaningful for text that holds a non-ASCII character; the guard keeps the common case
// (ASCII prose) on exactly the code path it was on before. Mirrors
// packages/shared/owner-sinks.js#normaliseForMatch locally — this module may not require it (the
// dependency ladder), and case is preserved here because the anchor rule looks for capitalised words.
const NON_ASCII_RE = /[^\x00-\x7f]/;

/** NFKC-normalise only when the text holds a non-ASCII character (ASCII skips it entirely). */
function normaliseForMatch(text) {
  const s = text === null || text === undefined ? '' : String(text);
  return NON_ASCII_RE.test(s) ? s.normalize('NFKC') : s;
}
// Mirrors lib/writing-metrics.js QUOTE_SPAN_RE: the quoted span is the inner text, never the marks.
const QUOTE_SOURCE = '"[^"\\n]{1,1000}"|“[^”\\n]{1,1000}”';

// The stylometry don't-list. Whole word / whole phrase, case-insensitive. The last entry is
// a regex, so the compiled set lives in AI_ISM_PATTERNS and the literal list here stays greppable.
const AI_ISMS = Object.freeze([
  'delve', 'tapestry', 'testament to', 'navigate the complexities', "in today's fast-paced",
  'i hope this message finds you well', "it's worth noting", 'it is worth noting', 'furthermore',
  'moreover', 'leverage', 'synergy', 'game-changer', 'game changer', 'unwavering', 'invaluable',
  'seamless', 'seamlessly', 'embark', 'journey of', 'a true asset', 'beacon', 'plethora', 'myriad',
  'elevate', 'foster', 'underscore', 'pivotal', 'paramount', 'at the end of the day', 'rest assured',
]);

// The one regex member of the list above (kept separate so AI_ISMS stays a list of literal phrases).
const NOT_ONLY_PATTERN = Object.freeze({ label: 'not only .* but also', source: 'not only .* but also' });

// The dispute words a public venue must never carry.
const DISPUTE_ALTERNATIVES = Object.freeze([
  'disagree\\w*', 'pushback', 'push back', 'conflict\\w*', 'argued', 'argument\\w*',
  'tension\\w*', 'friction', 'clash\\w*', 'fought', 'escalat\\w*',
]);

// Words that are capitalised but carry no fact: the first person and the redaction token, plus the
// weekdays/months that a date would otherwise turn into an "anchor".
const ANCHOR_IGNORE_WORDS = new Set([
  'i', "i'm", "i've", 'recipient',
  'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday',
  'january', 'february', 'march', 'april', 'may', 'june', 'july', 'august',
  'september', 'october', 'november', 'december',
]);

const APPENDIX_HEAD_RE = /^(?:notes?|sources?|context|why this works|rationale)\s*:/i;
const APPENDIX_RULE_RE = /^\s*(?:-{3,}|\*{3,})\s*$/;
const CHATTER_RE = /here's (?:a|the|your) (?:draft|note|version)|let me know if|feel free to|i can also|happy to adjust/i;

// Three
// hand-written style lists are wrong — `AI_ISMS` fires on nothing, `CHATTER_RE` applied to the whole
// text over-matches ordinary prose, and the dash check fell back to a fixed 2 with no
// band. One flag takes all three out of the verdict. Registered with the IDENTICAL literal its
// owner registers, the way `MEMDA_JOB_AWARE_CONTEXT` is (lib/agent-memory-tools.js): default ON,
// `=0` restores today's verdicts exactly. `AI_ISMS` and `CHATTER_RE` stay defined and exported —
// the flag-off path and the replay script need them.
let envFlags = null;
function _envFlags() {
  if (envFlags === null) {
    envFlags = require('./env-flags');
    envFlags.registerFlag('MEMDA_STYLE_LIST_VERDICT', {
      kind: 'bool',
      default: true,
      desc: 'Take the AI_ISMS list, the CHATTER_RE chatter check and the band-less dash '
        + 'fallback out of the writing check\'s verdict. Default ON; 0 restores the earlier verdicts.',
    });
  }
  return envFlags;
}
const measuredListsRemoved = () => _envFlags().boolFlag('MEMDA_STYLE_LIST_VERDICT', true);

const VIOLATION_CODES = Object.freeze([
  'band_warm_low', 'band_colons_high', 'quote_from_private_source', 'rule_dont',
  'named_dispute_public', 'ai_ism', 'over_fact_budget', 'appendix_present',
]);

// The four STRUCTURE warning codes. They describe
// a draft whose SHAPE is rare for the owner, and they are warnings, never violations — nothing here
// sets `ok:false` and nothing here enters VIOLATION_CODES. They exist only when a structure profile was
// served for the draft's surface (`options.structure`); with no profile the result is byte-identical to
// the earlier check, which had no structure codes.
const WARNING_CODES = Object.freeze([
  'structure_length_rare', 'structure_paragraphs_rare', 'structure_list_rare', 'structure_closer_missing',
]);

// A NUMERIC feature (words, paragraphs) is "rare" when the draft's value lies outside the owner's
// own [p10, p90]. A BINARY feature (list lines) is rare when the owner's share for the DRAFT's value is
// below this floor (a binary feature's owner share for the draft's value < 0.10).
const STRUCTURE_RARE_SHARE = 0.10;
// `structure_closer_missing` fires only when the owner closes short in at least this share of their
// own items (profile.closer.forms is non-empty and closer.share_short >= 0.5).
const STRUCTURE_CLOSER_SHORT_SHARE = 0.5;

function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function truncate(value) {
  const text = String(value ?? '');
  return text.length > SPAN_MAX ? text.slice(0, SPAN_MAX) : text;
}

/** Same 2-decimal rate form lib/writing-metrics.js reports, so a detail line and a band can be compared. */
function roundRate(value) {
  return Math.round(value * 100) / 100;
}

// A whole-phrase matcher: the phrase must not be glued to another letter/digit/combining mark on
// either side, so "leverage" never fires inside "leveraged" (nor inside a mark-bearing word such as a
// decomposed "leverage" + U+0301) unless the list says so. The phrase is matched VERBATIM against the
// draft and neither side is folded: the draft is read unfolded (the private-quote lookup and the
// literal counts depend on that), and folding only the phrase would make the two sides disagree. The
// `\p{M}` lookarounds are the whole point here — they keep a combining mark inside the word it
// follows.
function phraseSource(phrase) {
  return `(?<![\\p{L}\\p{N}\\p{M}])${escapeRegExp(phrase)}(?![\\p{L}\\p{N}\\p{M}])`;
}

function sentencesOf(text) {
  return String(text ?? '').split(SENTENCE_SPLIT_RE).filter((part) => part.trim().length > 0);
}

// Every quoted span (`"…"` / `“…”`) that carries at least QUOTE_MIN_WORDS words — the same
// threshold lib/writing-metrics.js counts as `quotes`.
function quoteSpansOf(text) {
  const re = new RegExp(QUOTE_SOURCE, 'g');
  const out = [];
  let match = re.exec(text);
  while (match) {
    const inner = match[0].slice(1, -1);
    const words = inner.match(WORD_RE) || [];
    if (words.length >= QUOTE_MIN_WORDS) out.push(inner);
    match = re.exec(text);
  }
  return out;
}

/**
 * Anchor count: how many sentences carry a fact. A sentence is an anchor when it contains a
 * digit, a quoted span, or a capitalised word that is not sentence-initial (proper nouns, place
 * names, product names) — minus the first person and the `[recipient]` token.
 * @param {string} text
 * @returns {number}
 */
function countAnchors(text) {
  // The sentence is read UNFOLDED: NFKC must not redefine what a sentence is (it folds `…` to `...`,
  // which SENTENCE_SPLIT_RE would then split on) nor what counts as a digit/capital anchor (`①` -> `1`)
  // — only the word extraction folds, so a decomposed spelling still counts as
  // one word.
  const raw = String(text ?? '').replace(/\[recipient\]/gi, ' ');
  let anchors = 0;
  for (const sentence of sentencesOf(raw)) {
    if (/\d/.test(sentence) || quoteSpansOf(sentence).length > 0) {
      anchors += 1;
      continue;
    }
    const words = normaliseForMatch(sentence).match(WORD_RE) || [];
    const named = words.slice(1).some((word) => /^\p{Lu}/u.test(word)
      && !ANCHOR_IGNORE_WORDS.has(word.toLowerCase()));
    if (named) anchors += 1;
  }
  return anchors;
}

// While the style-list verdict is ON (default) the caller passes `listsRemoved`
// true, so this function reports nothing: neither the AI_ISMS phrases nor the
// `NOT_ONLY_PATTERN` regex member is consulted and the verdict is left untouched.
// With the flag off (`listsRemoved` false) it checks both and reports one `ai_ism`
// violation per match. `AI_ISMS` and `NOT_ONLY_PATTERN` stay defined and exported
// because the flag-off path and the replay script import them.
function aiIsmViolations(text, listsRemoved) {
  const violations = [];
  if (!listsRemoved) {
    for (const phrase of AI_ISMS) {
      const match = new RegExp(phraseSource(phrase), 'iu').exec(text);
      if (match) violations.push({ code: 'ai_ism', span: truncate(match[0]), detail: `AI-ism: "${phrase}"` });
    }
    const notOnly = new RegExp(NOT_ONLY_PATTERN.source, 'gi').exec(text);
    if (notOnly) violations.push({ code: 'ai_ism', span: truncate(notOnly[0]), detail: `AI-ism: "${NOT_ONLY_PATTERN.label}"` });
  }
  return violations;
}

function ruleViolations(rules, text, notes) {
  const violations = [];
  for (const rule of rules) {
    if (!rule || typeof rule !== 'object' || rule.kind !== 'dont') {
      if (rule && typeof rule === 'object' && rule.text) notes.push({ code: 'rule_do', text: String(rule.text) });
      continue;
    }
    const avoid = Array.isArray(rule.avoid) ? rule.avoid.filter((phrase) => String(phrase || '').trim()) : [];
    if (!avoid.length) {
      // A rule with no phrase cannot be checked deterministically — the caller still sees it.
      notes.push({ code: 'rule_dont', text: String(rule.text ?? '') });
      continue;
    }
    for (const phrase of avoid) {
      const match = new RegExp(phraseSource(phrase), 'iu').exec(text);
      if (match) {
        violations.push({ code: 'rule_dont', span: truncate(match[0]), detail: `owner rule: avoid "${phrase}" (${rule.text})` });
      }
    }
  }
  return violations;
}

function appendixViolations(text, listsRemoved) {
  const violations = [];
  const lines = String(text ?? '').split('\n');
  const head = lines.find((line) => APPENDIX_HEAD_RE.test(line.trim()));
  if (head) violations.push({ code: 'appendix_present', span: truncate(head.trim()), detail: 'the draft carries an assistant-style appendix heading' });

  // The rule-separator probe is the other "appendix pattern": the replay matched it in none
  // of the four populations (owner chat,
  // owner emails, agent-side drafts, examples from drafts), so it leaves the verdict on
  // the same flag as the other measured-wrong lists. `APPENDIX_HEAD_RE` above is NOT part of this —
  // no replay row exists for the heading, so it stays in the verdict with that reason.
  // `CHATTER_RE` applied to the whole text over-matches ordinary prose.
  if (!listsRemoved) {
    const ruleIndex = lines.findIndex((line) => APPENDIX_RULE_RE.test(line));
    if (ruleIndex !== -1 && lines.slice(ruleIndex + 1).some((line) => line.trim().length > 0)) {
      violations.push({ code: 'appendix_present', span: truncate(lines[ruleIndex].trim()), detail: 'the draft carries a rule separator with more text after it' });
    }

    const chatter = new RegExp(CHATTER_RE.source, 'i').exec(text);
    if (chatter) {
      violations.push({ code: 'appendix_present', span: truncate(chatter[0]), detail: 'the draft talks to the reader about the draft' });
    }
  }
  return violations;
}

/** The served numeric triple's [p10, p90] when both ends are numbers, else null (a partial profile is
 * read field by field: a missing `words` never suppresses a `paragraphs` finding). */
function rareRange(triple) {
  if (!triple || typeof triple !== 'object') return null;
  const low = Number(triple.p10);
  const high = Number(triple.p90);
  return Number.isFinite(low) && Number.isFinite(high) ? [low, high] : null;
}

/**
 * The structure WARNINGS for one draft against a SERVED profile. Pure. Every `detail` is
 * numbers-only — no owner text, no served form text — so a warning can never echo the owner's words.
 *
 * The draft's own shape comes from the leaf's `structureFeatures`, and its closing line is compared
 * through the leaf's `normalizeForm` — the SAME normalization the profile used to build `closer.forms`
 * (never a second normalizer, never a greeting/closing word list). Both arrive as `api`, because
 * this module may not require `memory/writing-message-read.js` itself (see the header).
 *
 * @param {object|null} structure the served profile
 * @param {{structureFeatures:Function, normalizeForm:Function}} api the leaf helpers
 * @param {string} draft the draft, verbatim
 * @returns {Array<{code:string, detail:string}>}
 */
function structureWarnings(structure, api, draft) {
  const warnings = [];
  const features = api.structureFeatures(draft);

  const words = rareRange(structure.words);
  if (words && (features.words < words[0] || features.words > words[1])) {
    warnings.push({
      code: 'structure_length_rare',
      detail: `${features.words} words is outside the owner's ${words[0]}–${words[1]} (p10–p90)`,
    });
  }

  const paragraphs = rareRange(structure.paragraphs);
  if (paragraphs && (features.paragraphs < paragraphs[0] || features.paragraphs > paragraphs[1])) {
    warnings.push({
      code: 'structure_paragraphs_rare',
      detail: `${features.paragraphs} paragraphs is outside the owner's ${paragraphs[0]}–${paragraphs[1]} (p10–p90)`,
    });
  }

  const listShare = Number(structure.list_share);
  if (Number.isFinite(listShare)) {
    const hasListLines = features.list_lines >= 1;
    const ownerShare = hasListLines ? listShare : 1 - listShare;
    if (ownerShare < STRUCTURE_RARE_SHARE) {
      warnings.push({
        code: 'structure_list_rare',
        detail: `${roundRate(listShare)} is the owner's list-line share; the draft `
          + `${hasListLines ? 'carries list lines' : 'carries no list lines'}`,
      });
    }
  }

  const closer = structure.closer && typeof structure.closer === 'object' ? structure.closer : null;
  const forms = closer && Array.isArray(closer.forms) ? closer.forms : [];
  const shortShare = closer ? Number(closer.share_short) : NaN;
  if (forms.length && Number.isFinite(shortShare) && shortShare >= STRUCTURE_CLOSER_SHORT_SHARE) {
    const last = api.normalizeForm(features.last_line);
    // Both sides go through the ONE normalizer the profile built its forms with (`normalizeForm` is
    // idempotent, so an already-normalized served form is unchanged).
    const matched = last.length > 0
      && forms.some((form) => form && typeof form.text === 'string' && api.normalizeForm(form.text) === last);
    if (!matched) {
      warnings.push({
        code: 'structure_closer_missing',
        detail: `the last line matches none of the owner's ${forms.length} short closing forms `
          + `(${roundRate(shortShare)} of their own)`,
      });
    }
  }

  return warnings;
}

/**
 * Check a draft against the owner's band, rules and fact budget. Pure: no I/O.
 * @param {string} draft
 * @param {{genre?:string, surface?:string, venue?:string, band?:object|null, rules?:Array<object>,
 *   maxAnchors?:number|null, privateQuoteLookup?:((span:string)=>boolean)|null, structure?:object|null,
 *   structureApi?:{structureFeatures:Function, normalizeForm:Function}}} [options]
 * @returns {{ok:boolean, metrics:object, violations:Array<{code:string, span:string, detail:string}>,
 *   notes:Array<{code:string, text:string}>}}
 */
function checkDraft(draft, options = {}) {
  // The draft is read VERBATIM here: `privateQuoteLookup` below is a LIKE over raw stored rows, so
  // normalising the draft first would fold a verbatim quote (`…` -> `...`, NBSP -> space) and the
  // detection would silently stop matching. The readers that need folding normalise
  // inside themselves — `computeVoiceMetrics` and `countAnchors`.
  const raw = draft === null || draft === undefined ? '' : String(draft);
  const band = options.band && typeof options.band === 'object' ? options.band : null;
  const rules = Array.isArray(options.rules) ? options.rules : [];
  const venue = options.venue ? String(options.venue) : null;
  // `undefined` and `null` both mean "no budget was declared" — never an implicit zero, which would
  // flag every draft that carries a single fact.
  const declaredAnchors = options.maxAnchors;
  const maxAnchors = declaredAnchors === null || declaredAnchors === undefined || declaredAnchors === ''
    ? null
    : (Number.isFinite(Number(declaredAnchors)) ? Number(declaredAnchors) : null);
  const lookup = typeof options.privateQuoteLookup === 'function' ? options.privateQuoteLookup : null;
  // One flag read per call; default ON takes the three measured-wrong style lists out of
  // the verdict.
  const listsRemoved = measuredListsRemoved();

  const metrics = { ...computeVoiceMetrics(raw), anchors: countAnchors(raw) };
  const violations = [];
  const notes = [];

  // The structure warnings ride in the check's existing NON-BLOCKING channel (`notes`),
  // never in `violations`, so `ok` is untouched by them. With no served profile there is nothing to add
  // and the whole result is byte-identical to the earlier one. The two leaf helpers are the
  // caller's to hand over — this module may not require `memory/writing-message-read.js` (see the
  // header) — so a caller that passes a profile must pass them; a missing one is loud, never silent.
  const structure = options.structure && typeof options.structure === 'object' ? options.structure : null;
  if (structure) {
    const api = options.structureApi;
    if (!api) {
      throw new TypeError(
        'checkDraft: options.structureApi { structureFeatures, normalizeForm } is required with options.structure',
      );
    }
    notes.push(...structureWarnings(structure, api, raw));
  }

  if (band && Array.isArray(band.warm_per_100w) && metrics.warm_per_100w < band.warm_per_100w[0]) {
    violations.push({
      code: 'band_warm_low',
      span: '',
      detail: `${metrics.warm_per_100w} warm words per 100 is below the owner band (${band.warm_per_100w[0]}–${band.warm_per_100w[1]})`,
    });
  }
  if (band && Array.isArray(band.colons_per_100w) && metrics.colons_per_100w > band.colons_per_100w[1]) {
    violations.push({
      code: 'band_colons_high',
      span: '',
      detail: `${metrics.colons_per_100w} colons per 100 is above the owner band (${band.colons_per_100w[0]}–${band.colons_per_100w[1]})`,
    });
  }

  if (lookup) {
    for (const span of quoteSpansOf(raw)) {
      if (lookup(span)) {
        violations.push({
          code: 'quote_from_private_source',
          span: truncate(span),
          detail: 'the quoted line appears verbatim in a non-owner message',
        });
      }
    }
  }
  if (band && Number.isFinite(Number(band.quotes_max)) && metrics.quotes > Number(band.quotes_max)) {
    violations.push({
      code: 'quote_from_private_source',
      span: '',
      detail: 'more quoted lines than the owner ever uses',
    });
  }

  violations.push(...ruleViolations(rules, raw, notes));

  if (venue === 'public') {
    for (const sentence of sentencesOf(raw)) {
      const match = new RegExp(`\\b(?:${DISPUTE_ALTERNATIVES.join('|')})\\b`, 'i').exec(sentence);
      if (match) {
        violations.push({ code: 'named_dispute_public', span: truncate(sentence), detail: `a public venue names a disagreement ("${match[0]}")` });
      }
    }
  }

  violations.push(...aiIsmViolations(raw, listsRemoved));
  // With a band the owner's own exemplars set the dash limit (the owner uses em dashes); the flag-off
  // path keeps the old no-band fallback of two or more as the generic AI tell, while the default path
  // reports no dash finding at all when no band is available.
  const bandDashLimit = band && Number.isFinite(band.em_dashes_max) ? band.em_dashes_max + 2 : null;
  const dashLimit = bandDashLimit !== null ? bandDashLimit : (listsRemoved ? null : 2);
  if (dashLimit !== null && metrics.em_dashes >= dashLimit) {
    violations.push({ code: 'ai_ism', span: '—', detail: 'em dashes' });
  }

  // With a learned band the fact budget is a DENSITY read off the owner's own corpus
  // (`band.anchors_per_100w`, anchors per 100 words), not a constant count: the same 19 anchors are
  // over a 6-anchor cap and inside the owner's own habit. The flat `maxAnchors` cap stays for callers
  // that pass one (the pack that predates the density read, `MEMDA_VOICE_LEARNED_BAND=0`).
  const density = metrics.words ? roundRate((metrics.anchors * 100) / metrics.words) : 0;
  const densityBand = band && Array.isArray(band.anchors_per_100w) ? band.anchors_per_100w : null;
  if (densityBand) {
    const [, hi] = densityBand;
    if (density > Number(hi)) {
      violations.push({
        code: 'over_fact_budget',
        span: '',
        detail: `${density} anchors per 100 words is above the owner band (${densityBand[0]}–${hi})`,
      });
    }
  } else if (maxAnchors !== null && metrics.anchors > maxAnchors) {
    violations.push({
      code: 'over_fact_budget',
      span: '',
      detail: `${metrics.anchors} anchors is over the venue budget of ${maxAnchors}`,
    });
  }

  violations.push(...appendixViolations(raw, listsRemoved));

  return { ok: violations.length === 0, metrics, violations, notes };
}

module.exports = {
  checkDraft,
  countAnchors,
  AI_ISMS,
  // The chatter list stays exported for the replay script and the flag-off path, exactly as
  // `AI_ISMS` does.
  CHATTER_RE,
  AI_ISM_PATTERNS: Object.freeze([
    ...AI_ISMS.map((phrase) => Object.freeze({ label: phrase, source: phraseSource(phrase) })),
    NOT_ONLY_PATTERN,
  ]),
  VIOLATION_CODES,
  // The four structure warning codes, exported next to VIOLATION_CODES and never
  // part of it.
  WARNING_CODES,
  SPAN_MAX,
  APPENDIX_RULE_RE,
};
