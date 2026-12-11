#!/usr/bin/env node
'use strict';

// The reader check's stop shape, parseReaderResult+verifySpan, READER_INSTRUCTION and
// comment handling.
// The offline replay for the reader check: hand it a document, a reader description, and (optionally)
// the comments kept on the document, and print ONE JSON line - the stops, the answers, the wall time
// and, with comments, the recall.
//
// It is NOT part of any test tier: no test requires it and it is never run by the gate. It exists so a
// human can replay the reader pass over committed fixtures with `--canned` (no model call) or against
// the real model.
//
// Self-contained on purpose: the reader primitive (packages/agent/lib/reader-check.js + memory/reader-check-run.js)
// does not exist yet. This script embeds the instruction and its own prompt-build /
// parse / verify / recall logic. A later change will extract that logic into the shared primitive and rewire this
// script to it.
//
// Privacy: the fixtures it is run on are synthetic; the script prints only what the reply carried (kinds,
// spans, questions, counts), never a provider error message that could carry a path or prompt text.
//
// Usage:
//   node packages/agent/scripts/reader-check-replay.js --doc <file> --reader <json> [options]
//   node packages/agent/scripts/reader-check-replay.js --help
//
// Options:
//   --doc <file>       the document text (the memo)
//   --reader <json>    the reader shape: {who, knows, must, questions?}
//   --comments <json>  comments; when present, also print recall
//   --canned <json>    a canned reader reply (JSON object or the raw reply string); makes no model call
//   --help             print this usage and exit 0
//
// Exit code 0 normally; 2 when the arguments are wrong (a missing --doc/--reader, a flag without a
// value, an unreadable file, an unknown flag). A reader *status* (a provider failure, a deadline) is a
// printed result, never a non-zero exit.

const fs = require('node:fs');

const READER_DEADLINE_MS = 45000;
const MAX_STOPS = 20;
const SPAN_MAX_CHARS = 200;
const QUESTION_MAX_CHARS = 160;
const MIN_RECALL_WORDS = 8;
const FIXED_QUESTIONS = Object.freeze([
  'What does the author want the reader to do or decide?',
  "What is the author's own judgement, in one sentence?",
]);

// Verbatim.
const READER_INSTRUCTION = `You are reading a DOCUMENT for the first time. You are the READER described below and you know
only what the description says this reader knows. You have no other context: no sources, no
conversation, no earlier drafts.
Read it once, top to bottom. Report every place where this reader would stop. Use only these kinds:
- unresolved: a name, system, abbreviation or reference this reader cannot resolve from the document
  and needs in order to follow the sentence.
- no_point: facts or quotes are given but the reader cannot tell what the author concludes from them.
- missing: something this reader needs for what they must do, which the document raises but does not answer.
- broken: text that is unfinished, garbled, or contradicts another part of the document.
Report only the stops a busy reader would make. Do not suggest rewrites.
Then answer each QUESTION from the document alone. If the document does not say, the answer is null.
Reply with JSON only:
{"stops":[{"kind":"","span":"","question":"","severity":1}],"answers":[{"question":"","answer":null}]}
"span" is copied character for character from the document, at most 200 characters.
"question" is what the reader would write in the margin, at most 160 characters.
"severity" is 3 when the reader cannot do what they must do without it, 2 when it slows them, 1 when minor.`;

const USAGE = `Usage: node packages/agent/scripts/reader-check-replay.js --doc <file> --reader <json> [options]

Replay the reader check over one document and print one JSON line: status, stops, answers, wall time
and, with --comments, the recall. Not part of any test tier.

Options:
  --doc <file>       the document text (the memo)
  --reader <json>    the reader shape: {who, knows, must, questions?}
  --comments <json>  the comments kept on the document; when present, also print recall
  --canned <json>    a canned reader reply (JSON object or the raw reply string); makes no model call
  --help             print this usage and exit 0
`;

function fail(message) {
  process.stderr.write(`reader-check-replay: ${message}\n\n${USAGE}`);
  process.exit(2);
}

function parseArgs(argv) {
  const options = { doc: '', reader: '', comments: '', canned: '', help: false };
  const named = ['--doc', '--reader', '--comments', '--canned'];
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') { options.help = true; continue; }
    if (named.includes(arg)) {
      const value = argv[i + 1];
      if (value === undefined || value.startsWith('--')) fail(`${arg} needs a value`);
      i += 1;
      options[arg.slice(2)] = value;
      continue;
    }
    fail(`unknown argument ${arg}`);
  }
  return options;
}

function readText(file, label) {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch (error) {
    fail(`could not read ${label} ${file}: ${error.code || error.message}`);
    return '';
  }
}

function readJson(file, label) {
  const raw = readText(file, label);
  try {
    return JSON.parse(raw);
  } catch {
    fail(`${label} ${file} is not valid JSON`);
    return {};
  }
}

/** Read + validate `--reader`: it must parse to a non-null, non-array object (the reader shape). */
function readReader(file) {
  const value = readJson(file, '--reader');
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    fail(`--reader ${file} must be a JSON object`);
  }
  return value;
}

/** Read + validate `--comments`: a non-null object whose `comments` is an array. */
function readComments(file) {
  const value = readJson(file, '--comments');
  if (value === null || typeof value !== 'object' || Array.isArray(value) || !Array.isArray(value.comments)) {
    fail(`--comments ${file} must be a JSON object with a "comments" array`);
  }
  return value.comments;
}

/** A canned reply: an object is re-serialized, a bare string is the reply text itself. */
function readCannedReply(file) {
  const raw = readText(file, '--canned reply');
  try {
    const parsed = JSON.parse(raw);
    return typeof parsed === 'string' ? parsed : JSON.stringify(parsed);
  } catch {
    // expected: the file already holds the raw reply text, not JSON
    return raw;
  }
}

/** Whitespace normalisation: collapse runs to a single space and trim both ends. */
function normalizeWs(text) {
  return String(text == null ? '' : text).replace(/\s+/g, ' ').trim();
}

/** verifySpan: a whitespace-normalised includes(); an empty span is false. */
function verifySpan(span, draft) {
  const needle = normalizeWs(span);
  if (!needle) return false;
  return normalizeWs(draft).includes(needle);
}

/** parseReaderResult: first "{" to last "}"; bad JSON -> empty lists. */
function parseReaderResult(text) {
  const raw = typeof text === 'string' ? text : '';
  const start = raw.indexOf('{');
  const end = raw.lastIndexOf('}');
  if (start === -1 || end === -1 || end < start) return { stops: [], answers: [] };
  try {
    const parsed = JSON.parse(raw.slice(start, end + 1));
    return {
      stops: Array.isArray(parsed.stops) ? parsed.stops : [],
      answers: Array.isArray(parsed.answers) ? parsed.answers : [],
    };
  } catch {
    // expected: a reply that is not valid JSON -> no stops, no answers
    return { stops: [], answers: [] };
  }
}

/**
 * The prompt: instruction, READER (who/knows/must), QUESTIONS (fixed then reader's), DOCUMENT.
 * Object form, with the guard: it throws if passed any key other than `reader` / `draft`.
 */
function buildReaderPrompt(args = {}) {
  if (args === null || typeof args !== 'object' || Array.isArray(args)) {
    throw new TypeError('buildReaderPrompt expects an object { reader, draft }');
  }
  for (const key of Object.keys(args)) {
    if (key !== 'reader' && key !== 'draft') {
      throw new TypeError(`buildReaderPrompt: unexpected key "${key}"`);
    }
  }
  const reader = args.reader;
  const draft = args.draft;
  const readerLines = [
    READER_INSTRUCTION,
    'READER:',
    `who: ${String(reader && reader.who != null ? reader.who : '')}`,
    `knows: ${String(reader && reader.knows != null ? reader.knows : '')}`,
    `must: ${String(reader && reader.must != null ? reader.must : '')}`,
    'QUESTIONS:',
    ...FIXED_QUESTIONS,
  ];
  const questions = reader && Array.isArray(reader.questions) ? reader.questions : [];
  for (const question of questions) readerLines.push(String(question));
  readerLines.push('DOCUMENT:', String(draft == null ? '' : draft));
  return readerLines.join('\n');
}

/** A span as printed: the reply's own text, truncated to SPAN_MAX_CHARS. */
function truncate(text, max) {
  const value = String(text == null ? '' : text);
  return value.length > max ? value.slice(0, max) : value;
}

/**
 * Keep a stop iff its whitespace-normalised span is non-empty AND occurs in the normalised draft
 * (an empty span is "not found", never `draftNorm.indexOf('')`). The kept stops are sorted by their
 * position in the draft (document order) and capped at MAX_STOPS. `dropped` counts every parsed stop
 * whose span did not verify -- over ALL parsed stops, before the cap. The printed stop shape is
 * {kind, span, question, severity}; every kept stop verified, so there is no `verified` field.
 */
function composeStops(parsed, draft) {
  const draftNorm = normalizeWs(draft);
  const kept = [];
  let dropped = 0;
  for (let index = 0; index < parsed.stops.length; index += 1) {
    const raw = parsed.stops[index];
    const record = raw && typeof raw === 'object' ? raw : {};
    const span = truncate(record.span, SPAN_MAX_CHARS);
    const needle = normalizeWs(span);
    const at = needle ? draftNorm.indexOf(needle) : -1;
    if (at < 0) { dropped += 1; continue; }
    kept.push({ record, index, span, at });
  }
  kept.sort((a, b) => (a.at !== b.at ? a.at - b.at : a.index - b.index));
  const stops = kept.slice(0, MAX_STOPS).map(({ record, span }) => ({
    kind: String(record.kind == null ? '' : record.kind),
    span,
    question: truncate(record.question, QUESTION_MAX_CHARS),
    severity: Number.isInteger(record.severity) ? record.severity : 1,
  }));
  return { stops, dropped };
}

/** The printed answers: {question, answer} with answer a string or null. */
function composeAnswers(parsed) {
  return parsed.answers.map((raw) => {
    const record = raw && typeof raw === 'object' ? raw : {};
    return {
      question: String(record.question == null ? '' : record.question),
      answer: record.answer === null || record.answer === undefined ? null : String(record.answer),
    };
  });
}

/** owner_questions: missing stops with severity >= 2, then every question whose answer is null. */
function ownerQuestionsFor(stops, answers) {
  const out = [];
  for (const stop of stops) {
    if (stop.kind === 'missing' && stop.severity >= 2 && stop.question) out.push(stop.question);
  }
  for (const answer of answers) {
    if (answer.answer === null && answer.question) out.push(answer.question);
  }
  return out;
}

function tokens(text) {
  const normalised = normalizeWs(text);
  return normalised ? normalised.split(' ') : [];
}

/** The longest run of tokens that appears, in order, in both lists. */
function longestSharedRun(left, right) {
  let best = 0;
  for (let i = 0; i < left.length; i += 1) {
    for (let j = 0; j < right.length; j += 1) {
      let run = 0;
      while (i + run < left.length && j + run < right.length && left[i + run] === right[j + run]) run += 1;
      if (run > best) best = run;
    }
  }
  return best;
}

/** recall: a comment matches when its span shares >= 8 consecutive words with some stop's span. */
function computeRecall(comments, stops) {
  const perComment = [];
  let matched = 0;
  for (const comment of comments) {
    const record = comment && typeof comment === 'object' ? comment : {};
    const commentTokens = tokens(record.span);
    let stopIndex = null;
    for (let i = 0; i < stops.length; i += 1) {
      if (longestSharedRun(commentTokens, tokens(stops[i].span)) >= MIN_RECALL_WORDS) { stopIndex = i; break; }
    }
    if (stopIndex !== null) matched += 1;
    perComment.push({ span: truncate(record.span, SPAN_MAX_CHARS), stop_index: stopIndex });
  }
  const count = comments.length;
  return { comments: count, matched, rate: count ? matched / count : 0, per_comment: perComment };
}

// The provider reply text, copied from memory/source-check-run.js's extractReplyText: one string, or an
// array of {text} blocks, else ''. Total, so an unreadable reply is a status, never a TypeError.
function extractReplyText(response) {
  const content = response?.content ?? response?.text;
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .filter((block) => block && typeof block === 'object' && typeof block.text === 'string')
      .map((block) => block.text)
      .join('\n');
  }
  return '';
}

// The timer's own code, so the race's rejection is told apart from a provider failure by CODE only.
const READER_TIMEOUT_CODE = 'reader_check_timeout';

/** READER_DEADLINE_MS enforced by racing the call against a timer, always cleared in `finally`. */
async function completeWithDeadline(prompt, complete, deadlineMs) {
  let timer = null;
  try {
    return await Promise.race([
      Promise.resolve().then(() => complete(prompt)),
      new Promise((_resolve, reject) => {
        timer = setTimeout(() => {
          reject(Object.assign(new Error('reader check deadline exceeded'), { code: READER_TIMEOUT_CODE }));
        }, deadlineMs);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

// The default reader call, copied from memory/source-check-run.js's defaultComplete: the configured
// default client, the role model for `task: 'skill'`, ONE user message, no tools. Resolved lazily so
// `--canned` and `--help` never pull in the brain or the model client.
async function defaultComplete(prompt) {
  const { getDefaultClient } = require('../llm/client');
  const { resolveRoleModel } = require('../llm/model-roles');
  const brain = require('../brain');
  const provider = getDefaultClient();
  const model = resolveRoleModel(brain, { task: 'skill' }).model;
  const response = await provider.chat({
    model,
    maxTokens: 2048,
    temperature: 0,
    messages: [{ role: 'user', content: prompt }],
    tools: [],
  });
  return extractReplyText(response);
}

/**
 * One replay over ALREADY-PARSED values. PURE: it does no file I/O and never calls `process.exit`, and
 * it never throws -- a reader failure becomes a status string. All reading and argument validation live
 * in `main()`, so a caller (a test, or a later module) can drive it in-process with values in hand.
 *
 * `comments` may be null or omitted for none; recall is printed whenever it is present -- an empty array
 * prints recall with 0 comments, not nothing.
 *
 * @param {object} args the replay inputs: `doc` (string), `reader` (object), `comments` (array|null),
 *   `canned` (string|null)
 * @param {object} deps the TEST SEAM (a model client stub); never read from tool arguments.
 * @returns {Promise<object>} the printed line
 */
async function runReplay({ doc = '', reader = {}, comments = null, canned = null } = {}, deps = {}) {
  const prompt = buildReaderPrompt({ reader, draft: doc });

  const started = Date.now();
  let reply = '';
  let status = 'ran';
  if (canned !== null) {
    reply = typeof canned === 'string' ? canned : JSON.stringify(canned);
  } else {
    const complete = typeof deps.complete === 'function' ? deps.complete : defaultComplete;
    try {
      reply = await completeWithDeadline(prompt, complete, READER_DEADLINE_MS);
    } catch (error) {
      // REPORT: a provider failure or a deadline is a printed status, never a thrown failure.
      status = error && error.code === READER_TIMEOUT_CODE ? 'judge_timeout' : 'judge_unavailable';
      reply = '';
    }
  }
  const ms = Date.now() - started;

  const parsed = status === 'ran' ? parseReaderResult(reply) : { stops: [], answers: [] };
  const { stops, dropped } = composeStops(parsed, doc);
  const answers = composeAnswers(parsed);
  const line = {
    status,
    ms,
    reader: {
      who: String(reader && reader.who != null ? reader.who : ''),
      knows: String(reader && reader.knows != null ? reader.knows : ''),
      must: String(reader && reader.must != null ? reader.must : ''),
    },
    stops,
    answers,
    owner_questions: ownerQuestionsFor(stops, answers),
    dropped_unverified: dropped,
  };
  // Recall is printed whenever comments were supplied -- an empty array prints rate 0, not nothing.
  if (comments !== null) line.recall = computeRecall(Array.isArray(comments) ? comments : [], stops);
  return line;
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options.help) { process.stdout.write(USAGE); return; }
  if (!options.doc) fail('--doc is required');
  if (!options.reader) fail('--reader is required');

  const doc = readText(options.doc, '--doc');
  const reader = readReader(options.reader);
  const comments = options.comments ? readComments(options.comments) : null;
  const canned = options.canned ? readCannedReply(options.canned) : null;

  const line = await runReplay({ doc, reader, comments, canned });
  process.stdout.write(`${JSON.stringify(line)}\n`);
}

module.exports = {
  parseArgs,
  runReplay,
  buildReaderPrompt,
  parseReaderResult,
  verifySpan,
  READER_INSTRUCTION,
  FIXED_QUESTIONS,
  READER_DEADLINE_MS,
  MAX_STOPS,
  SPAN_MAX_CHARS,
};

if (require.main === module) {
  main().catch((error) => {
    // REPORT: an unexpected failure is a script failure, so it is a non-zero exit with the error class
    // only - never a stack that could carry file contents.
    process.stderr.write(`reader-check-replay: failed (${error && (error.code || error.name) ? String(error.code || error.name) : 'Error'})\n`);
    process.exit(2);
  });
}
