#!/usr/bin/env node
'use strict';

// bin/seam-replay.js -- reader seam replay harness.
//
// What it covers:
//   The offline replay methodology this script reproduces
//   The CLI and the report shape
//   And its acceptance criteria
//
// Offline and read-only. For every recorded live terminal screen (a painted-row store
// `seal` record whose session still has a Claude transcript), replay CTM's own render
// of the transcript as it stood at the seal time against the recorded screen, through
// three join rules, and print COUNTS as JSON:
//
//   base  the SHIPPED public/js/row-join.js `findJoin` with NO kinds (an older host: every
//         row is evidence), plus the notAfter 0 / null pair over the post-write dup3
//         population. The fence was deleted, so the
//         two runs are now the same rule and `unfencedOnDup3` mirrors `baseNone`+the
//         proven ones; both are kept so older comparisons still parse.
//   shipped the SHIPPED `findJoin`, fed the SERVER's own row kinds (via
//         `historyRowKindOfTurn` over the renderer's
//         `rowTurns`, exactly what lib/claude-transcript-file-window.js sends a real client as
//         `items[].kind`): the post-write and all populations, in the v2 shape.
//   v2    the prototype (`joinV2` below, ported verbatim in
//         behaviour from the throwaway prototype). Kept beside
//         `shipped` as the regression column: the two must keep agreeing within a
//         few screens, and both must keep hiddenTextRowsNotOnScreen at 0.
//
// Keeps the earlier column beside the new one: the committed `findJoin` fed the script's
// own `classify` regex approximation is still run, mirrored into the `shippedClassify*` keys, so
// one run shows before (Classify) and after (server kinds) together. `dup3AnyServer`
// beside `dup3Any` is the same rule-independent population under the server's kinds.
//
//   node bin/seam-replay.js [--per N] [--reason cols|leave|nothing|holds|close|all]
//                           [--rule base|v2|shipped|both] [--store DIR] [--projects DIR] [--json]
//   node bin/seam-replay.js --copies [--store DIR] [--since ISO]
//   node bin/seam-replay.js --resume-trace [--session SID8] [--store DIR]
//   node bin/seam-replay.js --seal SID8:AT [--store DIR] [--projects DIR]
//   node bin/seam-replay.js --codex [--per N] [--until ISO] [--store DIR] [--core-db PATH] [--json]
//
//   --codex        do NOT replay Claude: replay RECORDED CODEX screens and print
//                  counts. Every Codex CTM session (core.db `ctm_sessions.provider = 'codex'`) with a
//                  painted-row store contributes its newest `--per` `seal` records; its rollouts are
//                  rendered through the shipped lib/raw-codex-history-window.js as they stood at the seal
//                  time (a read-only `fstat` size cap, no copy) and joined against the recorded screen
//                  through the shipped public/js/row-join.js. The mode and its report keys are
//                  ./seam-replay-codex.js (`runCodex`).
//   --until ISO    --codex only: take only seals whose `at` is at or before this time (default: none).
//   --core-db PATH --codex only: the CTM core database (default ~/.memda/data/core.db), READ-ONLY.
//   --per N        last N seals per session (default 40)
//   --reason R     cols|leave|nothing|holds|close|all (default all)
//   --rule R       base|v2|shipped|both (default both) = base + v2 + shipped. The v2 rule
//                  also needs the base rule: the dup3 population it is measured on is
//                  `base none` + `landingDiag().dup >= 3`; `shipped` is measured on the
//                  same population so the two line up.
//   --store DIR    painted-rows root (default ~/.memda/data/painted-rows)
//   --projects DIR Claude projects root (default ~/.claude/projects)
//   --json         print the JSON report (the only format; the flag is accepted for symmetry)
//   --copies       do NOT replay: census the painted-row stores for resume re-record copies
//                  and print counts. Read-only: the stretch files are
//                  folded with `parseBuffer` + `foldStretch` and `createPaintedRowStore` is
//                  never called, so nothing is written, pruned or swept.
//   --since ISO    --copies only: date each copy run by the `startedAt` of the stretch that FIRST wrote its
//                  LAST copy's text (a restore rewriting the same text in place is no copy). Every `topRuns[]` entry carries `writtenAt` (ISO, or
//                  null), and the report gains `since` + `runsSince` = every run written at or after it,
//                  counted over ALL runs, not only the top 20. Rejected with any other mode.
//   --resume-trace  do NOT replay: read the recorder's OWN store trace and print counts,
//                  branch names and booleans only. A recorder with a store writes its first
//                  STORE_TRACE_FRAMES samples into the live stretch file as `{ op: 'trace', ... }` lines
//                  (row text reduced to an 8-hex hash per row, `rec` = [index, hash] per row it recorded).
//                  Per session this prints the ADOPTIONS -- one recorder's run, a maximal sequence in file
//                  order whose sample counter `n` strictly increases -- each with its frame sequence, how
//                  many of its frames arrived before the store's load resolved (`ready === false`) and how
//                  many of the rows a frame re-recorded are copies of the rows ABOVE them in the folded
//                  store. Read-only: `parseBuffer` + `foldStretch` only, `createPaintedRowStore` is never
//                  called. PRIVACY (hard): no row text, no `h`/`rec` hash (the per-frame `seq` carries counts
//                  only, never them) and no session id is printed but its 8-char prefix.
//   --session SID8  --resume-trace only: read the ONE store directory whose name starts with SID8.
//   --seal SID8:AT do NOT sweep the store: replay exactly ONE recorded screen (whatever its
//                  reason, --per/--reason ignored) and print its join outcomes as counts and
//                  enums. SID8 is an 8-char session-id prefix (exactly one store directory must
//                  match); AT is the seal's `at` in epoch ms (exact) or an ISO time (the seal
//                  within +/- SEAL_AT_SLACK_MS, nearest wins). No matching seal prints
//                  `{ error: 'no-seal' }` and exits 1; so do `{ error: 'no-session' }`,
//                  `{ error: 'session-ambiguous' }`, `{ error: 'no-transcript' }`,
//                  `{ error: 'unreplayable' }` (no rows, or fewer than MIN_LIVE_ROWS of them)
//                  and `{ error: 'render' }`.
//
// Every replay report now carries `dup3Any` beside `dup3`. `dup3Any` is the
// rule-independent population: screens whose live rows repeat >= 3 transcript-window rows,
// whatever the join decides (`landingDiag(T, live, classifyCached(T)).dup >= DUP3_MIN`,
// evaluated on every replayed screen). The old `dup3` -- `base none` plus the same diagnostic
// with no kinds -- stays for continuity, so older comparisons still parse; its membership
// moves whenever the join moves, which is exactly why the rule-independent twin exists.
//
// PRIVACY: never prints row text, transcript lines, file contents or a
// full session id. The only strings emitted are JSON keys, numbers, 8-char session
// prefixes, and masked keys (`maskKey`: trimmed, at most 28 characters, then hex runs
// of length >= 6 -> '#', then digit runs -> 'N').

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');

// Both CTM modules come from the checkout this script runs in, never from an absolute
// author path. public/js/row-join.js is UMD and exports under node.
const { parseClaudeTranscript, renderClaudeTranscriptAnsi } = require(path.join(__dirname, '..', 'lib', 'claude-transcript-terminal-renderer.js'));
// The SERVER's own row->kind mapping, the one lib/claude-transcript-file-window.js
// resolves into `rowKinds` and sends the client as `items[].kind`. Read-only and side-effect free.
const { _internal: { historyRowKindOfTurn } } = require(path.join(__dirname, '..', 'lib', 'claude-transcript-file-window.js'));
const RowJoin = require(path.join(__dirname, '..', 'public', 'js', 'row-join.js'));
// `--copies` needs the store's PURE readers only (`parseBuffer` / `foldStretch`); the
// module's writer (createPaintedRowStore) is never called from this script, so the
// census cannot write, prune or sweep the user's live store.
const { parseBuffer, foldStretch } = require(path.join(__dirname, '..', 'lib', 'painted-row-store.js'));
// `--resume-trace` compares a trace record's row hashes with the folded store rows. It hashes them with the
// recorder's OWN `hashRow` (one exported function) so the two can never drift apart; only that name is used.
const { hashRow } = require(path.join(__dirname, '..', 'lib', 'painted-row-recorder.js'));
// `--codex` is a whole lane of its own: rollouts, a core.db, a read-only size cap. It lives
// in its own module because this file is one file-size ratchet away from its cap, not because it is separate code.
const { runCodex, defaultCoreDb } = require('./seam-replay-codex.js');

const DEFAULT_PER = 40; // last N seals per session
const TRANSCRIPT_ROWS = 400; // transcript rows kept as T
const TRANSCRIPT_RECORDS = 600; // transcript records handed to the renderer
const MIN_LIVE_ROWS = 3; // a screen with fewer non-blank live rows is not a screen
const POST_WRITE_MS = 5000; // sealed this long after the transcript's last write => post-write
const DUP3_MIN = 3; // `landingDiag().dup >= 3` is the visibly-duplicated population
const HIDDEN_GT_LIVE_SLACK = 40; // A proven cut hiding more than live.length + this is listed
const TOP_BLOCKERS = 30; // Lists are capped here
const SID_PREFIX = 8; // session id prefix printed (never the full id)
const MASK_CHARS = 28; // No printed key longer than this
const COPIES_K_MAX = 12; // --copies: the longest block a `nothing` break is tested for copying
const COPIES_TOP = 20; // --copies: topRuns cap
const RESUME_TOP = 20; // --resume-trace: perSession cap (most recent stretch first)
const RESUME_RECORDS_TOP = 5; // --resume-trace: reRecords listed per adoption
const STRETCH_FILE_RE = /^stretch-\d+\.jsonl$/; // one stretch of a painted-row store session
const SEAL_AT_SLACK_MS = 1000; // --seal: an ISO `at` matches the nearest seal within this window

const REASONS = ['cols', 'leave', 'nothing', 'holds', 'close', 'all'];
const RULES = ['base', 'v2', 'shipped', 'both'];
const USAGE = 'seam-replay.js [--per N] [--reason cols|leave|nothing|holds|close|all] '
  + '[--rule base|v2|shipped|both] [--store DIR] [--projects DIR] [--json] | '
  + 'seam-replay.js --copies [--store DIR] [--since ISO] | '
  + 'seam-replay.js --resume-trace [--session SID8] [--store DIR] | '
  + 'seam-replay.js --seal SID8:AT [--store DIR] [--projects DIR] | '
  + 'seam-replay.js --codex [--per N] [--until ISO] [--store DIR] [--core-db PATH] [--json]';

// CTM-synthesized chrome (transcript side) + Claude's own chrome (live side). Content rows
// never match these. Copied verbatim from the replay12 prototype -- it is the
// V2 rule's own approximation, NOT the shipped rule, and dies with joinV2 in.
const CHROME = /^\s*(?:⎿|✻|─{4,}|·\s*task notification|[⏺●]\s+(?:Called|Ran|Searched|Listed|Read|Edited|Wrote|Fetched|Background|Bash)\b|(?:Ran|Searched for|Listed|Called|Read|Edited|Wrote|Fetched|Updated)\b[^|]*\b\d|Referenced file\b|Skills restored\b|Compacted\b|Context (?:left|usage)|\d+ background tasks?)/u;
const TOOLCALL = /^\s*[⏺●]\s+(?:[A-Za-z_][\w-]*\(|[\w-]+:\s+[\w-]+\s*$|[\w-]+:\s+[\w-]+\()/u;

// --- text handling ---------------------------------------------------------

// The prototypes' `strip` (identical to RowJoin.stripForCompare): SGR/CSI removed,
// U+00A0 folded to a space, trailing blanks trimmed.
function strip(text) {
  return String(text == null ? '' : text)
    .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '')
    .replace(/\u00a0/g, ' ')
    .replace(/\s+$/, '');
}

// The words of a row, exactly as the shipped rule cuts them (row-join.js cutWordsOf).
function words(row) {
  return RowJoin.cutWordsOf(row);
}

// The only row-derived text this script may print. Trimmed, at most MASK_CHARS
// characters, hex runs of length >= 6 -> '#', then digit runs -> 'N'. `tag` ('T' or
// 'LIVE') is part of the budget, so a key never exceeds MASK_CHARS characters.
function maskKey(text, tag) {
  const head = (tag ? `${tag} ` : '') + String(text == null ? '' : text).trim();
  return head.slice(0, MASK_CHARS).replace(/[0-9a-f]{6,}/g, '#').replace(/\d+/g, 'N');
}

// --- the SERVER's row kinds ----------------------------

// The kinds the SERVER would send for exactly this render: the same mapping
// lib/claude-transcript-file-window.js resolves once per chunk into its `rowKinds`, i.e.
// `historyRowKindOfTurn(turns[rowTurns[r]]?.kind, row)` over the renderer's own rows. `turns` is
// the array handed to `renderClaudeTranscriptAnsi` and `rendered` its full result, so the two are
// the same pipeline the client is fed -- not a regex approximation of it. 'text'/'prompt' rows are
// evidence for the join, everything else is transparent (row-join.js).
function serverKinds(turns, rendered) {
  return rendered.rows.map((row, r) => historyRowKindOfTurn(turns[rendered.rowTurns[r]]?.kind, row));
}

// --- V2: the prototype ----------------------------------------------------

// Provenance approximation for the transcript side: 'text' (user/assistant markdown) vs
// 'tool' / 'chrome' / 'blank'. Verbatim behaviour of replay12.js's classify.
function classify(T) {
  const kind = new Array(T.length);
  let inTool = false;
  for (let i = 0; i < T.length; i += 1) {
    const row = T[i];
    if (!row.trim()) { kind[i] = 'blank'; inTool = false; continue; }
    if (TOOLCALL.test(row) || /^\s*⎿/.test(row)) { kind[i] = 'tool'; inTool = true; continue; }
    if (CHROME.test(row)) { kind[i] = 'chrome'; inTool = false; continue; }
    if (inTool && /^\s{3,}/.test(row)) { kind[i] = 'tool'; continue; }
    if (/^\s*[⏺●]\s/.test(row)) inTool = false;
    kind[i] = inTool ? 'tool' : 'text';
  }
  return kind;
}

// classify() runs three regexes over every row and is the script's hot path; T is a fresh
// array per screen, so a WeakMap memo keeps it to one pass per screen (joinV2 and the
// independent hidden-row count both ask for it) without either sharing state with the other.
const classifyCache = new WeakMap();
function classifyCached(T) {
  let kind = classifyCache.get(T);
  if (!kind) { kind = classify(T); classifyCache.set(T, kind); }
  return kind;
}

// The V2 prototype join: provenance-transparent words, unfenced twins
// VERIFIED by content coverage, word cut with the same verification; no time fence, no
// relabel. Behaviour is verbatim from the throwaway prototype ("matches the
// prototype on today's store"), including its `break` after the first twin candidate it
// cannot verify. T: stripped transcript rows; live: stripped live content rows.
// -> { kind: 'proven', by: 'twin'|'words', cut, hidden } | { kind: 'none', reason: 'noknown'|'cover' }
function joinV2(T, live) {
  const kind = classifyCached(T);
  const isText = (i) => kind[i] === 'text';
  const tw = T.map((row, i) => (isText(i) ? words(row) : []));
  // Transcript window words (text rows only), used to decide which live rows are "known".
  const win = new Set();
  for (let i = Math.max(0, T.length - (4 * live.length + 8)); i < T.length; i += 1) for (const w of tw[i]) win.add(w);
  // Unknown live rows (chrome of any kind, or words the transcript window lacks) are transparent.
  const lw = live.map((row) => {
    if (CHROME.test(row) || TOOLCALL.test(row)) return [];
    const w = words(row);
    return (w.length && w.every((x) => win.has(x))) ? w : [];
  });
  const liveSet = new Set();
  for (const w of lw) for (const x of w) liveSet.add(x);
  // The V2 loss guard: how many transcript TEXT rows from `cut` on hold a word the live
  // screen does not show. (0 = nothing hidden. The independent count in `hiddenTextRows`
  // is deliberately a separate implementation of the same idea.)
  const verify = (cut) => {
    let lost = 0;
    for (let i = cut; i < T.length; i += 1) {
      if (!isText(i)) continue;
      for (const w of tw[i]) if (!liveSet.has(w)) { lost += 1; break; }
    }
    return lost;
  };
  // (a) exact twins, unfenced, text rows: a unique 3-row run on both sides.
  const runKey = (rows, i) => rows.slice(i, i + 3).join('\n');
  const tk = new Map();
  const lk = new Map();
  for (let i = 0; i + 3 <= T.length; i += 1) {
    if (!isText(i) || !isText(i + 1) || !isText(i + 2)) continue;
    const s = T.slice(i, i + 3);
    if (s.filter((x) => x.trim()).length < 2 || s.join('').trim().length < 24) continue;
    const k = runKey(T, i);
    tk.set(k, (tk.get(k) || []).concat(i));
  }
  for (let i = 0; i + 3 <= live.length; i += 1) {
    const k = runKey(live, i);
    lk.set(k, (lk.get(k) || []).concat(i));
  }
  for (const [k, pos] of lk) {
    if (pos.length !== 1) continue;
    const t = tk.get(k);
    if (!t || t.length !== 1) continue;
    const cut = t[0] - pos[0];
    if (cut < 0) continue;
    const lost = verify(cut);
    if (!lost) return { kind: 'proven', by: 'twin', cut, hidden: T.length - cut };
    break; // replay12.js:25 -- the prototype stops at the first twin candidate it cannot verify; kept verbatim
  }
  // (b) word cut at the END: the shortest known live prefix covering transcript text rows
  // up to the end (verification is implied by construction, and re-checked).
  const s = lw.findIndex((w) => w.length);
  if (s < 0) return { kind: 'none', reason: 'noknown' };
  for (let k = s + 1; k <= live.length; k += 1) {
    if (!lw[k - 1].length) continue;
    const need = new Map();
    for (let i = s; i < k; i += 1) for (const w of lw[i]) need.set(w, (need.get(w) || 0) + 1);
    const held = new Map();
    let r0 = -1;
    for (let r = T.length - 1; r >= Math.max(0, T.length - 4 * live.length - 8) && r0 < 0; r -= 1) {
      for (const w of tw[r]) held.set(w, (held.get(w) || 0) + 1);
      let covered = true;
      for (const [w, n] of need) if ((held.get(w) || 0) < n) { covered = false; break; }
      if (covered) r0 = r;
    }
    if (r0 < 0) continue;
    const lost = verify(r0);
    if (!lost) return { kind: 'proven', by: 'words', cut: r0, hidden: T.length - r0, k };
  }
  return { kind: 'none', reason: 'cover' };
}

// The independent hidden-text-row measure: transcript TEXT rows
// from `cut` on that hold at least one word absent from the RAW words of ALL live rows
// (not joinV2's filtered known-word set, and not joinV2's own `verify`). Rows, not words.
// `kinds` is the provenance the caller's column is measured with: the server's
// `serverKinds` for the shipped column, the `classify` approximation by default, so "a text
// row" means the same thing on both sides of the before/after comparison.
// A word-absent row is only HIDDEN when the wrap-tolerant comparison also fails -- `RowJoin.shownByText(T[i], live)`
// (arm 2) says the row's own text, whitespace-free, occurs in the whitespace-free concatenation of the live rows, i.e.
// the screen draws it wrapped at other columns. The metric and the rule then agree on what "shown" means, and this is
// the ONE arm-2 implementation (the harness never grows a second WTC_MIN_FRAGMENT).
function hiddenTextRows(T, live, cut, kinds) {
  const kind = kinds || classifyCached(T);
  const liveWords = new Set();
  for (const row of live) for (const w of words(row)) liveWords.add(w);
  let hidden = 0;
  for (let i = cut; i < T.length; i += 1) {
    if (kind[i] !== 'text') continue;
    if (!words(T[i]).some((w) => !liveWords.has(w))) continue;
    if (RowJoin.shownByText(T[i], live)) continue;
    hidden += 1;
  }
  return hidden;
}

// --- store / transcript reading --------------------------------------------

// Session directories of the painted-row store. An absent or unreadable store is not an
// error: it yields no sessions and therefore a valid all-zero report.
function listSessionIds(store) {
  let entries;
  try {
    entries = fs.readdirSync(store, { withFileTypes: true });
  } catch {
    return []; /* expected: empty or missing painted-rows store */
  }
  return entries.filter((e) => e.isDirectory()).map((e) => e.name).sort();
}

// `<projects>/*/<sid>.jsonl`, or null. A missing projects root yields null.
function findTranscript(projects, sid) {
  let dirs;
  try {
    dirs = fs.readdirSync(projects);
  } catch {
    return null; /* expected: missing or unreadable Claude projects root */
  }
  for (const dir of dirs) {
    const file = path.join(projects, dir, `${sid}.jsonl`);
    if (fs.existsSync(file)) return file;
  }
  return null;
}

// Transcript records, bad lines skipped.
function readTranscriptRecords(file) {
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    return []; /* expected: transcript unreadable between the store scan and the read */
  }
  const records = [];
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    try {
      records.push(JSON.parse(line));
    } catch {
      /* expected: a torn or partial trailing JSONL line */
    }
  }
  return records;
}

// The last `per` `seal` records of a session directory, `stretch-*.jsonl` read in name
// order, each line's first TAB-separated field being JSON. `reason` filters unless 'all'.
function readSeals(dir, reason, per) {
  let names;
  try {
    names = fs.readdirSync(dir);
  } catch {
    return []; /* expected: session directory unreadable between the scan and the read */
  }
  const seals = [];
  for (const name of names.filter((n) => /^stretch-\d+\.jsonl$/.test(n)).sort()) {
    let text;
    try {
      text = fs.readFileSync(path.join(dir, name), 'utf8');
    } catch {
      continue; /* expected: stretch file unreadable between the scan and the read */
    }
    for (const line of text.split('\n')) {
      if (!line.includes('"op":"seal"')) continue;
      let seal;
      try {
        seal = JSON.parse(line.split('\t')[0]);
      } catch {
        continue; /* expected: a torn or partial seal line */
      }
      if (!seal || seal.op !== 'seal') continue;
      if (reason !== 'all' && seal.reason !== reason) continue;
      seals.push(seal);
    }
  }
  return seals.slice(-per);
}

// --- small helpers ---------------------------------------------------------

function inc(counts, key) {
  counts[key] = (counts[key] || 0) + 1;
}

// The report key of a shipped-findJoin outcome: `kind/by` when the join carries a `by`
// (`proven` and the word-cut `overlap`), bare `kind` otherwise. Exactly the key the
// replay10 prototype already prints for the unfenced run, so the two line up.
function baseOutcomeKey(result) {
  return result.kind + (result.by ? `/${result.by}` : '');
}

// The report key of a V2 outcome: `kind/by` when V2 proved, `kind/reason` when it refused
// (replay12's own key).
function v2OutcomeKey(result) {
  return result.kind + (result.by ? `/${result.by}` : `/${result.reason}`);
}

// The top TOP_BLOCKERS entries of a masked-key tally, most frequent first, ties by key.
function topEntries(counts) {
  return Object.fromEntries(
    Object.entries(counts).sort((a, b) => (b[1] - a[1]) || (a[0] < b[0] ? -1 : 1)).slice(0, TOP_BLOCKERS),
  );
}

// The last timestamp seen in `upto` (0 when nothing is stamped) -- a loop, not
// Math.max(...), because a transcript can hold more records than the spread limit.
function lastWriteMs(upto) {
  let last = 0;
  for (const record of upto) {
    const parsed = Date.parse(record.timestamp) || 0;
    if (parsed > last) last = parsed;
  }
  return last;
}

// --- report skeleton -------------------------------------------------------

function emptyReport() {
  return {
    sessions: 0,
    screens: 0,
    renderErrors: 0,
    byReason: {},
    afterWrite: {
      screens: 0,
      baseNone: 0,
      dup3: 0,
      // The rule-independent population (every screen, whatever the join decides) and
      // what each rule does on it. `dup3` above keeps its old meaning (base none + no kinds).
      dup3Any: 0,
      // The same rule-independent population under the SERVER's kinds.
      dup3AnyServer: 0,
      baseOnDup3Any: {},
      unfencedOnDup3: {},
      v2OnDup3: {},
      v2OnDup3Any: {},
      v2All: {},
      v2HiddenGtLive: 0,
      v2HiddenGtLiveList: [],
      hiddenTextRowsNotOnScreen: 0,
      // The committed findJoin fed the SERVER's kinds, in exactly the
      // v2 shape (duplicates included, so the two compare).
      shippedOnDup3: {},
      shippedOnDup3Any: {},
      shippedAll: {},
      shippedHiddenGtLive: 0,
      shippedHiddenGtLiveList: [],
      shippedHiddenTextRowsNotOnScreen: 0,
      // The earlier column kept verbatim as the before/after control: the same
      // committed findJoin fed the script's `classify` regex approximation. Every `shipped*` key
      // above has a `shippedClassify*` twin.
      shippedClassifyOnDup3: {},
      shippedClassifyOnDup3Any: {},
      shippedClassifyAll: {},
      shippedClassifyHiddenGtLive: 0,
      shippedClassifyHiddenGtLiveList: [],
      shippedClassifyHiddenTextRowsNotOnScreen: 0,
    },
    midTurn: {
      screens: 0,
      baseNone: 0,
      dup3: 0,
      dup3Any: 0,
      dup3AnyServer: 0,
      baseOnDup3Any: {},
      v2: {},
      v2OnDup3Any: {},
      hiddenTextRowsNotOnScreen: 0,
      shipped: {},
      shippedOnDup3Any: {},
      shippedHiddenTextRowsNotOnScreen: 0,
      shippedClassify: {},
      shippedClassifyOnDup3Any: {},
      shippedClassifyHiddenTextRowsNotOnScreen: 0,
    },
    noknownFirstLive: {},
    coverBlockers: {},
  };
}

// --- one screen ------------------------------------------------------------

// Tally ONE shipped-column outcome into `pop` (the post-write or the mid-turn half of the report),
// in the v2 shape. `prefix` names that column's report keys -- 'shipped' for the server's kinds,
// 'shippedClassify' for the old `classify` approximation -- and both columns carry the identical
// key set, which is what makes one run's before/after comparison trustworthy. `kinds` is
// the provenance that column's independent hidden-text-row count is measured with; `ctx`
// carries the per-screen facts both columns share.
function tallyShipped(pop, prefix, result, kinds, ctx) {
  const key = v2OutcomeKey(result); // `proven/twin`, `proven/words`, `overlap[/...]`, `none/<reason>`
  if (ctx.dup3Any) inc(pop[`${prefix}OnDup3Any`], key);
  if (ctx.postWrite) {
    inc(pop[`${prefix}All`], key);
    if (result.kind === 'proven' && result.hidden > ctx.live + HIDDEN_GT_LIVE_SLACK) {
      pop[`${prefix}HiddenGtLive`] += 1;
      pop[`${prefix}HiddenGtLiveList`].push({
        sid8: ctx.sid8, sealIndex: ctx.sealIndex, hidden: result.hidden, live: ctx.live, by: result.by || result.reason,
      });
    }
    if (ctx.dup3) inc(pop[`${prefix}OnDup3`], key);
  } else {
    inc(pop[prefix], key);
  }
  if (result.kind === 'proven') pop[`${prefix}HiddenTextRowsNotOnScreen`] += hiddenTextRows(ctx.T, ctx.liveRows, result.cut, kinds);
}

// Replay one seal against the transcript records that existed at `seal.at`. Mutates the
// report; returns nothing. `sealIndex` is the seal's position in the session's taken seals.
function replaySeal(report, opts, sid, seal, sealIndex, records) {
  const ref = seal.ref || {};
  if (!ref.rows) return;
  const upto = records.filter((r) => !r.timestamp || Date.parse(r.timestamp) <= seal.at);
  if (!upto.length) return;
  const live = ref.rows.slice(ref.pinned || 0).map(strip);
  if (live.filter((row) => row.trim()).length < MIN_LIVE_ROWS) return;

  let turns;
  let rendered;
  try {
    turns = parseClaudeTranscript(upto.slice(-TRANSCRIPT_RECORDS));
    rendered = renderClaudeTranscriptAnsi(turns, { cols: ref.cols, platform: process.platform });
  } catch {
    report.renderErrors += 1; /* expected: the renderer refuses a transcript shape it does not model */
    return;
  }
  const T = rendered.rows.slice(-TRANSCRIPT_ROWS).map(strip);
  // The shipped column's `transcriptKinds`, taken from the SERVER's mapping over the
  // very render T is cut from. Both are slices of the same array at the same offset, so they are
  // index-aligned by construction; a length mismatch would silently mis-align every kind, so it is
  // refused (and counted) rather than reported.
  const kindsT = serverKinds(turns, rendered).slice(-TRANSCRIPT_ROWS);
  if (kindsT.length !== T.length) {
    report.renderErrors += 1; /* expected: a renderer whose rowTurns does not cover its rows */
    return;
  }
  const postWrite = seal.at - lastWriteMs(upto) > POST_WRITE_MS;

  report.screens += 1;
  inc(report.byReason, seal.reason);
  const pop = postWrite ? report.afterWrite : report.midTurn;
  pop.screens += 1;

  // base: the shipped join with NO kinds (an older host: every row is evidence) + landingDiag.
  // Deleted the `notAfter` fence, so the fenced and unfenced runs of the earlier script are one
  // rule now: the single call below feeds both report keys (the second used to be a second call).
  const base = RowJoin.findJoin({ transcriptRows: T, painted: { from: 0, rows: [] }, liveRows: live });
  let dup3 = false;
  if (base.kind === 'none') {
    pop.baseNone += 1;
    dup3 = RowJoin.landingDiag(T, live).dup >= DUP3_MIN;
    if (dup3) pop.dup3 += 1;
  }
  // The rule-independent population. `landingDiag`'s third argument is optional; the
  // kinds form is the one used here, so "a row the transcript already holds" means the same
  // provenance the shipped rule is fed rather than the every-row-is-evidence default. Unlike
  // `dup3` this is asked of EVERY replayed screen, base-none or not, so before/after numbers
  // on it do not move when the join moves. Cost: one more landingDiag per screen (accepted).
  const dup3Any = RowJoin.landingDiag(T, live, classifyCached(T)).dup >= DUP3_MIN;
  if (dup3Any) {
    pop.dup3Any += 1;
    inc(pop.baseOnDup3Any, baseOutcomeKey(base));
  }
  // The same rule-independent population under the SERVER's kinds, beside the
  // approximation above, so the two are readable in one run. Cost: one more landingDiag.
  if (RowJoin.landingDiag(T, live, kindsT).dup >= DUP3_MIN) pop.dup3AnyServer += 1;
  // The unfenced base on the post-write dup3 population (the clock ignored, replay10).
  if (postWrite && dup3) inc(pop.unfencedOnDup3, baseOutcomeKey(base));
  // shipped: the COMMITTED findJoin, under the same dup3 population v2 is
  // measured on, reported in v2's own shape. `transcriptKinds` is now the SERVER's own mapping
  // (`serverKinds`, the pipeline a real client is fed), not the script's regex approximation; the
  // approximation is still run as the `shippedClassify*` control column, untouched, so one run
  // shows before and after.
  if (opts.shipped) {
    const ctx = { dup3, dup3Any, postWrite, T, liveRows: live, live: live.length, sid8: String(sid).slice(0, SID_PREFIX), sealIndex };
    tallyShipped(pop, 'shipped', RowJoin.findJoin({
      transcriptRows: T, transcriptKinds: kindsT, painted: { from: 0, rows: [] }, liveRows: live,
    }), kindsT, ctx);
    tallyShipped(pop, 'shippedClassify', RowJoin.findJoin({
      transcriptRows: T, transcriptKinds: classifyCached(T), painted: { from: 0, rows: [] }, liveRows: live,
    }), null, ctx);
  }
  if (!opts.v2) return;

  const v2 = joinV2(T, live);
  const key = v2OutcomeKey(v2);
  if (dup3Any) inc(pop.v2OnDup3Any, key);
  if (postWrite) {
    inc(pop.v2All, key);
    if (v2.kind === 'proven' && v2.hidden > live.length + HIDDEN_GT_LIVE_SLACK) {
      pop.v2HiddenGtLive += 1;
      pop.v2HiddenGtLiveList.push({
        sid8: String(sid).slice(0, SID_PREFIX),
        sealIndex,
        hidden: v2.hidden,
        live: live.length,
        by: v2.by || v2.reason,
      });
    }
    if (dup3) inc(pop.v2OnDup3, key);
  } else {
    inc(pop.v2, key);
  }
  if (v2.kind === 'proven') pop.hiddenTextRowsNotOnScreen += hiddenTextRows(T, live, v2.cut);

  // Of the screens V2 cannot even start on, which live row class blocks it (the first
  // live row with 3+ words the transcript's tail window does not hold), masked. Replay10's
  // own sample, so the committed numbers line up with the prototype's.
  if (v2.kind === 'none' && v2.reason === 'noknown') {
    const windowWords = new Set();
    for (const row of T.slice(-(4 * live.length + 8))) for (const w of words(row)) windowWords.add(w);
    const blocker = live.find((row) => {
      const ws = words(row);
      return ws.length >= 3 && !ws.every((w) => windowWords.has(w));
    });
    if (blocker) inc(report.noknownFirstLive, maskKey(blocker, 'LIVE'));
  }
  // Of the screens V2 cannot cover, the first transcript TEXT row of the cut-less tail
  // whose words are missing from the live screen -- the row the word cut would have hidden.
  if (v2.kind === 'none' && v2.reason === 'cover') {
    const kind = classifyCached(T);
    const liveWords = new Set();
    for (const row of live) for (const w of words(row)) liveWords.add(w);
    const start = Math.max(0, T.length - (4 * live.length + 8));
    for (let i = start; i < T.length; i += 1) {
      if (kind[i] !== 'text') continue;
      if (words(T[i]).some((w) => !liveWords.has(w))) {
        inc(report.coverBlockers, maskKey(T[i], 'T'));
        break;
      }
    }
  }
}

// --- the run ---------------------------------------------------------------

function run(opts) {
  const report = emptyReport();
  for (const sid of listSessionIds(opts.store)) {
    const transcript = findTranscript(opts.projects, sid);
    if (!transcript) continue;
    report.sessions += 1;
    const records = readTranscriptRecords(transcript);
    if (!records.length) continue;
    const seals = readSeals(path.join(opts.store, sid), opts.reason, opts.per);
    for (let i = 0; i < seals.length; i += 1) replaySeal(report, opts, sid, seals[i], i, records);
  }
  report.noknownFirstLive = topEntries(report.noknownFirstLive);
  report.coverBlockers = topEntries(report.coverBlockers);
  return report;
}

// --- --copies: the painted-store copies census --------------

// One folded stretch file per `stretch-*.jsonl` in a session directory. PURE reads only:
// `parseBuffer` verifies each line's CRC, `foldStretch` resolves it. A file that is missing,
// unreadable, torn or unparsable contributes nothing (the newest file is routinely torn).
function foldStretchDir(dir) {
  let names;
  try {
    names = fs.readdirSync(dir);
  } catch {
    return []; /* expected: session directory unreadable between the scan and the read */
  }
  const folds = [];
  for (const name of names.filter((n) => STRETCH_FILE_RE.test(n)).sort()) {
    let buffer;
    try {
      buffer = fs.readFileSync(path.join(dir, name));
    } catch {
      continue; /* expected: stretch file unreadable between the scan and the read */
    }
    const parsed = parseBuffer(buffer);
    if (!parsed.objects.length) continue; /* expected: an empty, or entirely torn, stretch file */
    const fold = foldStretch(parsed.objects);
    if (fold) folds.push(fold);
  }
  return folds;
}

// A session's rows and breaks in ONE index space, the way the store itself reads them
// (`createPaintedRowStore`'s loadFiles folds every stretch file and flatMaps their breaks).
// `foldStretch` moves a stretch's row indices and its break `at` by the same `rebase.shift`,
// so both land on the session-global axis; the highest `v` wins per index and a tie goes to
// the later stretch file (the same `v >= was.v` rule the fold applies inside one file). At
// most one break record per index (a break `at` written by two stretches is one break).
// -> { rows: Map(index -> { d, v, n }), breaks: [{ at, n }] ordered by index,
//      startedAt: Map(stretch n -> the header's startedAt in epoch ms, 0 when it carries none) }.
// `startedAt` is what dates a copy run: the header record is the only place a stretch's own
// clock is written, and it is written once, so a run is dated by the stretch that wrote its last copy.
function mergeSessionFolds(folds) {
  const rows = new Map();
  const breaks = new Map();
  const startedAt = new Map();
  const firstWriter = new Map(); // `${index}\0${text}` -> the first stretch n that wrote that text there
  for (const fold of folds) {
    const n = fold.header.stretch;
    startedAt.set(n, Number(fold.header.startedAt) || 0);
    for (const [index, entry] of fold.rows) {
      const was = rows.get(index);
      // The earliest stretch that EVER wrote this text at this index. Every restore re-records its screen, so a
      // later same-text rewrite in place (even after another stretch overwrote it) creates no copy; folds run in order.
      const key = `${index}\u0000${String(entry.d).trimEnd()}`;
      if (!firstWriter.has(key)) firstWriter.set(key, n);
      if (!was || entry.v >= was.v) rows.set(index, { d: entry.d, v: entry.v, n, first: firstWriter.get(key) });
    }
    for (const brk of fold.breaks) {
      if (brk.reason !== 'nothing' || breaks.has(brk.at)) continue;
      breaks.set(brk.at, { at: brk.at, n });
    }
  }
  return { rows, breaks: [...breaks.values()].sort((a, b) => a.at - b.at), startedAt };
}

// The text of row `index` as the census compares it (`d` with its trailing whitespace
// trimmed), or null when the store no longer holds that index.
function copyRowText(rows, index) {
  const entry = rows.get(index);
  return entry ? String(entry.d).replace(/\s+$/, '') : null;
}

// The smallest block length k in 1..kMax for which the block ABOVE a `nothing` break at `b`
// is repeated AT `b`, or 0 when no block is copied: every row of `rows[b .. b+k-1]` exists and
// equals `rows[b-k .. b-1]` row for row, and that block holds at least one non-blank row.
function copyBlockLen(rows, b, kMax) {
  for (let k = 1; k <= kMax; k += 1) {
    let copied = true;
    let nonBlank = false;
    for (let j = 0; j < k && copied; j += 1) {
      const above = copyRowText(rows, b - k + j);
      const below = copyRowText(rows, b + j);
      if (above === null || below === null || above !== below) copied = false;
      else if (above.trim()) nonBlank = true;
    }
    if (copied && nonBlank) return k;
  }
  return 0;
}

// Every copy run of one session: for each `nothing` break not already claimed by an earlier
// run, take the smallest copied block length k at it (a break that copies nothing is skipped),
// then chain while another `nothing` break sits at `b + k` and repeats the SAME block -- those
// repeats are one run, not several. -> { runs: [{ start, k, copies, stretch, writtenStretch }], breaksWithCopy }.
// `copies` = 1 (the original block above the first break) + every copy of it found (the one at
// that break and each chained repeat); `start` is that original block's first row index and
// `stretch` the stretch file the store took it from. `writtenStretch` is the FIRST stretch that ever wrote the
// current text of the row at the LAST copy's first index (a same-text rewrite in place is not a new copy) -- the run's own `writtenAt` -- or null when the store no
// longer holds that index. `breaksWithCopy` counts every break at
// which a copy was found, chained repeats included (before the copies >= 2 filter).
function copyRuns(breaks, rows, kMax) {
  const runs = [];
  let breaksWithCopy = 0;
  const at = new Set(breaks.map((brk) => brk.at));
  const claimed = new Set();
  for (const brk of breaks) {
    if (claimed.has(brk.at)) continue;
    const k = copyBlockLen(rows, brk.at, kMax);
    if (!k) continue;
    breaksWithCopy += 1;
    claimed.add(brk.at);
    const start = brk.at - k;
    let copies = 2; // the original block at `start`, plus the copy of it at `brk.at`
    let b = brk.at;
    for (;;) {
      const next = b + k;
      if (!at.has(next) || claimed.has(next)) break;
      let same = true;
      for (let j = 0; j < k && same; j += 1) {
        const x = copyRowText(rows, start + j);
        const y = copyRowText(rows, next + j);
        if (x === null || y === null || x !== y) same = false;
      }
      if (!same) break;
      claimed.add(next);
      copies += 1;
      breaksWithCopy += 1;
      b = next;
    }
    if (copies < 2) continue; // the definition's "copies >= 2" filter (always true above: a run is born from a copy)
    const entry = rows.get(start);
    const last = rows.get(b); // `b` is the last copy's break index, i.e. its block's first row
    runs.push({ start, k, copies, stretch: entry ? entry.n : null, writtenStretch: last ? last.first : null });
  }
  return { runs, breaksWithCopy };
}

// The census: walk every session directory of the painted-row store and count resume
// re-record copies. Counts and 8-char session prefixes only -- never row text, never a full
// session id, and nothing is ever written back to the store.
// Every `topRuns[]` entry carries `writtenAt` -- the ISO time of the stretch that first wrote the run's
// LAST copy (`startedAt` of its header; later same-text rewrites in place do not move it), or null when that stretch's header carries no clock. `--since`
// adds `since` + `runsSince`, the latter counted over EVERY run, not only the top COPIES_TOP.
function runCopies(opts) {
  const since = opts.since === null || opts.since === undefined || opts.since === '' ? null : Date.parse(String(opts.since));
  const report = {
    mode: 'copies',
    sessions: 0,
    sessionsWithRuns: 0,
    runs: 0,
    copiesHistogram: {},
    blockLenHistogram: {},
    nothingBreaks: 0,
    nothingBreaksThatCopy: 0,
    topRuns: [],
  };
  if (since !== null) {
    report.since = new Date(since).toISOString();
    report.runsSince = 0;
  }
  for (const sid of listSessionIds(opts.store)) {
    report.sessions += 1;
    const { rows, breaks, startedAt } = mergeSessionFolds(foldStretchDir(path.join(opts.store, sid)));
    report.nothingBreaks += breaks.length;
    const found = copyRuns(breaks, rows, COPIES_K_MAX);
    report.nothingBreaksThatCopy += found.breaksWithCopy;
    if (!found.runs.length) continue;
    report.sessionsWithRuns += 1;
    for (const run of found.runs) {
      report.runs += 1;
      inc(report.copiesHistogram, String(run.copies));
      inc(report.blockLenHistogram, String(run.k));
      const writtenMs = run.writtenStretch === null ? 0 : (startedAt.get(run.writtenStretch) || 0);
      if (since !== null && writtenMs && writtenMs >= since) report.runsSince += 1;
      report.topRuns.push({
        sid8: String(sid).slice(0, SID_PREFIX), stretch: run.stretch, start: run.start, k: run.k, copies: run.copies,
        writtenAt: writtenMs ? new Date(writtenMs).toISOString() : null,
      });
    }
  }
  report.topRuns.sort((a, b) => (b.copies - a.copies) || (a.start - b.start) || (a.sid8 < b.sid8 ? -1 : 1));
  report.topRuns = report.topRuns.slice(0, COPIES_TOP);
  return report;
}

// --- --resume-trace: the recorder's own store trace ---

// One `stretch-*.jsonl` read the PURE way (`parseBuffer` verifies every line's CRC, `foldStretch`
// resolves it): its fold, the `{ op: 'trace' }` records it holds in file order, and the file's
// mtime. Null when the file holds no fold at all (missing, unreadable, empty or entirely torn).
function readTraceFile(file) {
  let buffer;
  try {
    buffer = fs.readFileSync(file);
  } catch {
    return null; /* expected: stretch file unreadable between the scan and the read */
  }
  const parsed = parseBuffer(buffer);
  if (!parsed.objects.length) return null; /* expected: an empty, or entirely torn, stretch file */
  const fold = foldStretch(parsed.objects);
  if (!fold) return null; /* expected: a stretch file whose first line is not a header */
  let mtimeMs = 0;
  try {
    mtimeMs = fs.statSync(file).mtimeMs;
  } catch {
    mtimeMs = 0; /* expected: the file vanished between the read and the stat (its traces are already parsed) */
  }
  return { fold, mtimeMs, traces: parsed.objects.filter((object) => object.op === 'trace') };
}

// The traces of ONE session directory, in file order (`stretch-N.jsonl` sorted by name, i.e. by the
// stretch number the store numbers them with). The folds are every stretch file the session has, the way
// the store itself folds them, so a trace record's row hashes can be compared with the session's rows.
// -> null when the directory cannot be listed; otherwise { folds, records: [{ stretch, obj }], newestMs }.
function readSessionTraces(dir) {
  let names;
  try {
    names = fs.readdirSync(dir);
  } catch {
    return null; /* expected: session directory unreadable between the scan and the read */
  }
  const folds = [];
  const records = [];
  let newestMs = 0;
  for (const name of names.filter((n) => STRETCH_FILE_RE.test(n)).sort()) {
    const read = readTraceFile(path.join(dir, name));
    if (!read) continue;
    folds.push(read.fold);
    for (const obj of read.traces) records.push({ stretch: read.fold.header.stretch, obj });
    if (read.traces.length && read.mtimeMs > newestMs) newestMs = read.mtimeMs;
  }
  return { folds, records, newestMs };
}

// The trace records of one session directory group into ADOPTIONS: one adoption is one recorder's run --
// a maximal sequence in file order whose sample counter `n` strictly increases. Every recorder numbers its
// samples from 1 again, so a record whose `n` is <= the one before it starts the next adoption. `stretch`
// is the stretch the run was on at its LAST frame (a seal inside the run moves it on).
function adoptionsOf(records) {
  const adoptions = [];
  let last = null;
  for (const record of records) {
    const n = Number(record.obj.n);
    if (!last || !(n > last.n)) {
      last = { n: Number.isFinite(n) ? n : null, stretch: record.stretch, frames: [] };
      adoptions.push(last);
    } else {
      last.n = n;
      last.stretch = record.stretch;
    }
    last.frames.push(record.obj);
  }
  return adoptions;
}

// A trace record's integer field as it is printed: a finite number, else null. Every count in `seq`
// is guarded by it, so a record from a recorder that did not write the field cannot print `undefined`.
function traceInt(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

// The compact per-frame entry of `seq`: counts, branch names and booleans only. The frame's own `h`
// (one hash per screen row) and `rec` (one [index, hash] per row the sample recorded) never reach it --
// `recN` is how many rows the sample recorded, nothing more.
function traceFrame(obj) {
  return {
    n: traceInt(obj.n),
    ready: obj.ready === true,
    branch: typeof obj.branch === 'string' ? obj.branch : null,
    k: traceInt(obj.k),
    run: traceInt(obj.run),
    top: traceInt(obj.top),
    joined: obj.joined === true,
    breaks: traceInt(obj.breaks),
    recN: Array.isArray(obj.rec) ? obj.rec.length : 0,
  };
}

// A frame's recorded rows ([index, hash]) cut into maximal blocks of CONSECUTIVE indices: the candidate
// copies. Runs are taken from the indices themselves (never from the array order), so a record list that
// jumped backwards cannot invent a block.
function recBlocks(rec) {
  const blocks = [];
  if (!Array.isArray(rec)) return blocks;
  for (const pair of rec) {
    if (!Array.isArray(pair) || pair.length < 2) continue;
    const index = Number(pair[0]);
    if (!Number.isFinite(index)) continue;
    const hash = String(pair[1]);
    const last = blocks[blocks.length - 1];
    if (last && index === last.b + last.hashes.length) last.hashes.push(hash);
    else blocks.push({ b: index, hashes: [hash] });
  }
  return blocks;
}

// Is `block` (rows b .. b+m-1 as the sample recorded them) a re-record COPY: the store's folded rows at
// b-m .. b-1 all exist, hash row for row with `block`'s own hashes in order, and the block is not entirely
// the empty row (a run of blank rows repeated proves nothing). Both sides are hashed with the recorder's
// `hashRow`, never with a reimplementation of it.
function isReRecordCopy(rows, block) {
  const m = block.hashes.length;
  const empty = hashRow('');
  let nonBlank = false;
  for (let j = 0; j < m; j += 1) {
    const above = copyRowText(rows, block.b - m + j);
    if (above === null || hashRow(above) !== block.hashes[j]) return false;
    if (block.hashes[j] !== empty) nonBlank = true;
  }
  return nonBlank;
}

// The census: walk every session directory of the painted-row store and read the recorder's own store
// trace. Counts, small integers, branch names and booleans only -- never row text, never a hash, never a
// full session id, and nothing is ever written back to the store. `--session SID8` narrows the walk to the
// one directory whose name starts with that prefix (a prefix no directory matches is an empty report).
function runResumeTrace(opts) {
  const report = {
    mode: 'resume-trace',
    sessions: 0,
    sessionsWithTrace: 0,
    adoptions: 0,
    traceRecords: 0,
    preLoadFrames: 0,
    adoptionsWithReRecord: 0,
    perSession: [],
  };
  const listed = [];
  for (const sid of listSessionIds(opts.store)) {
    if (opts.session && sid.slice(0, SID_PREFIX) !== opts.session) continue;
    report.sessions += 1;
    const read = readSessionTraces(path.join(opts.store, sid));
    if (!read || !read.records.length) continue;
    report.sessionsWithTrace += 1;
    report.traceRecords += read.records.length;
    // The session's rows and `nothing` breaks in one index space, exactly what `--copies` folds, so a
    // trace row index means here what it means there.
    const { rows, breaks } = mergeSessionFolds(read.folds);
    const nothingAts = new Set(breaks.map((brk) => brk.at));
    const adoptions = [];
    for (const adoption of adoptionsOf(read.records)) {
      const preLoad = adoption.frames.filter((obj) => obj.ready !== true).length;
      const reRecords = [];
      let reRecordBlocks = 0;
      for (const obj of adoption.frames) {
        for (const block of recBlocks(obj.rec)) {
          if (!isReRecordCopy(rows, block)) continue;
          reRecordBlocks += 1;
          if (reRecords.length < RESUME_RECORDS_TOP) {
            reRecords.push({
              n: traceInt(obj.n), b: block.b, m: block.hashes.length, nothingBreakAtB: nothingAts.has(block.b),
            });
          }
        }
      }
      report.adoptions += 1;
      report.preLoadFrames += preLoad;
      if (reRecordBlocks) report.adoptionsWithReRecord += 1;
      adoptions.push({
        stretch: adoption.stretch, frames: adoption.frames.length, preLoadFrames: preLoad,
        seq: adoption.frames.map(traceFrame), reRecordBlocks, reRecords,
      });
    }
    listed.push({ sid8: sid.slice(0, SID_PREFIX), newestMs: read.newestMs, adoptions });
  }
  // Most recent stretch first: the newest stretch file that held a trace answers for its session (a tie,
  // or a store whose files carry no mtime, falls back to the 8-char prefix).
  listed.sort((a, b) => (b.newestMs - a.newestMs) || (a.sid8 < b.sid8 ? -1 : 1));
  report.perSession = listed.slice(0, RESUME_TOP).map((entry) => ({ sid8: entry.sid8, adoptions: entry.adoptions }));
  return report;
}

// --- --seal: one named real screen -------------

// The single `seal` record `at` names, out of `seals`: epoch milliseconds match exactly; an ISO
// time matches the NEAREST seal whose `at` is within SEAL_AT_SLACK_MS. Null when nothing matches.
function matchSeal(seals, at) {
  const ms = Number(String(at).trim());
  if (String(at).trim() !== '' && Number.isFinite(ms)) {
    const exact = seals.find((seal) => seal.at === ms);
    return exact || null;
  }
  const want = Date.parse(at);
  if (!Number.isFinite(want)) return null;
  let best = null;
  for (const seal of seals) {
    const delta = Math.abs(seal.at - want);
    if (delta > SEAL_AT_SLACK_MS) continue;
    if (!best || delta < best.delta) best = { seal, delta };
  }
  return best ? best.seal : null;
}

// The reported outcome of one column: counts and enums only, every key always present so
// the shape does not depend on the outcome. No row text, no transcript text, no full session id.
function sealColumn(result) {
  return {
    kind: result.kind,
    by: result.by ?? null,
    verified: result.verified === true,
    hidden: result.hidden,
    cut: result.cut,
    reason: result.reason ?? null,
  };
}

// Replay exactly ONE recorded screen: the seal `opts.seal` names, whatever its
// reason, ignoring --per/--reason. Prints the join object; an `{ error: <enum> }` object instead
// when the session, the seal or the screen cannot be resolved.
function runSeal(opts) {
  const dirs = listSessionIds(opts.store).filter((name) => name.slice(0, SID_PREFIX) === opts.seal.sid8);
  if (!dirs.length) return { error: 'no-session' };
  if (dirs.length > 1) return { error: 'session-ambiguous' };
  const sid8 = dirs[0].slice(0, SID_PREFIX);
  const seal = matchSeal(readSeals(path.join(opts.store, dirs[0]), 'all', Infinity), opts.seal.at);
  if (!seal) return { error: 'no-seal' };
  const ref = seal.ref || {};
  if (!ref.rows) return { error: 'unreplayable' };
  const live = ref.rows.slice(ref.pinned || 0).map(strip);
  if (live.filter((row) => row.trim()).length < MIN_LIVE_ROWS) return { error: 'unreplayable' };
  const transcript = findTranscript(opts.projects, dirs[0]);
  const records = transcript ? readTranscriptRecords(transcript) : [];
  const upto = records.filter((r) => !r.timestamp || Date.parse(r.timestamp) <= seal.at);
  if (!upto.length) return { error: 'no-transcript' };
  let turns;
  let rendered;
  try {
    turns = parseClaudeTranscript(upto.slice(-TRANSCRIPT_RECORDS));
    rendered = renderClaudeTranscriptAnsi(turns, { cols: ref.cols, platform: process.platform });
  } catch {
    return { error: 'render' }; /* expected: the renderer refuses a transcript shape it does not model */
  }
  const T = rendered.rows.slice(-TRANSCRIPT_ROWS).map(strip);
  const kindsT = serverKinds(turns, rendered).slice(-TRANSCRIPT_ROWS);
  if (kindsT.length !== T.length) return { error: 'render' }; /* expected: rowTurns shorter than rows */
  const painted = { from: 0, rows: [] };
  const shipped = RowJoin.findJoin({ transcriptRows: T, transcriptKinds: kindsT, painted, liveRows: live });
  const shippedClassify = RowJoin.findJoin({ transcriptRows: T, transcriptKinds: classifyCached(T), painted, liveRows: live });
  return {
    sid8,
    sealAt: new Date(seal.at).toISOString(),
    reason: seal.reason || null,
    cols: ref.cols ?? null,
    liveRows: live.length,
    postWrite: seal.at - lastWriteMs(upto) > POST_WRITE_MS,
    transcriptRows: T.length,
    shipped: sealColumn(shipped),
    shippedClassify: sealColumn(shippedClassify),
    // The hidden-text-row count of the SHIPPED column, i.e. under the SERVER's kinds (0 here).
    hiddenTextRowsNotOnScreen: shipped.kind === 'proven' ? hiddenTextRows(T, live, shipped.cut, kindsT) : 0,
  };
}

// --- CLI -------------------------------------------------------------------

function parseArgs(argv) {
  const opts = {
    per: DEFAULT_PER,
    reason: 'all',
    rule: 'both',
    store: path.join(os.homedir(), '.memda', 'data', 'painted-rows'),
    projects: path.join(os.homedir(), '.claude', 'projects'),
    v2: true,
    shipped: true,
    copies: false,
    resumeTrace: false,
    codex: false,
    session: null, // --resume-trace only: the SID8 prefix of the one store directory to read
    seal: null, // { sid8, at } when --seal is given
    until: null, // --codex only: an ISO time; seals after it are not taken
    coreDb: defaultCoreDb(), // --codex only: the CTM core database, opened read-only
    since: null, // --copies only: an ISO time; runs written at or after it are counted
  };
  const fail = (message) => {
    process.stderr.write(`seam-replay: ${message}\n`);
    process.stderr.write(`usage: ${USAGE}\n`);
    process.exit(2);
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--json') continue;
    if (arg === '--copies') { opts.copies = true; continue; }
    if (arg === '--resume-trace') { opts.resumeTrace = true; continue; }
    if (arg === '--codex') { opts.codex = true; continue; }
    const eq = arg.indexOf('=');
    const name = eq >= 0 ? arg.slice(0, eq) : arg;
    const inline = eq >= 0 ? arg.slice(eq + 1) : null;
    const value = () => {
      if (inline !== null) return inline;
      i += 1;
      if (i >= argv.length) fail(`${name} needs a value`);
      return argv[i];
    };
    if (name === '--per') {
      const n = Number(value());
      if (!Number.isFinite(n) || n <= 0) fail('--per needs a positive number');
      opts.per = Math.floor(n);
    } else if (name === '--reason') {
      const r = value();
      if (!REASONS.includes(r)) fail(`--reason must be one of ${REASONS.join('|')}`);
      opts.reason = r;
    } else if (name === '--rule') {
      const r = value();
      if (!RULES.includes(r)) fail(`--rule must be one of ${RULES.join('|')}`);
      opts.rule = r;
    } else if (name === '--seal') {
      const v = String(value());
      const sep = v.indexOf(':');
      if (sep < 1 || sep === v.length - 1) fail('--seal needs SID8:AT');
      opts.seal = { sid8: v.slice(0, sep), at: v.slice(sep + 1) };
    } else if (name === '--session') {
      const v = String(value());
      if (!v) fail('--session needs a session id prefix');
      opts.session = v;
    } else if (name === '--until') {
      const v = String(value());
      if (!Number.isFinite(Date.parse(v))) fail('--until needs an ISO time');
      opts.until = v;
    } else if (name === '--core-db') {
      opts.coreDb = value();
    } else if (name === '--since') {
      const v = String(value());
      if (!Number.isFinite(Date.parse(v))) fail('--since needs an ISO time');
      opts.since = v;
    } else if (name === '--store') {
      opts.store = value();
    } else if (name === '--projects') {
      opts.projects = value();
    } else if (name === '--help' || name === '-h') {
      process.stdout.write(`${USAGE}\n`);
      process.exit(0);
    } else {
      fail(`unknown argument ${name}`);
    }
  }
  // The modes are exclusive: each answers a different question with a different report, and
  // `--resume-trace` never replays a transcript (`--per`/`--reason`/`--rule` do not reach it).
  const modes = [opts.copies && '--copies', opts.resumeTrace && '--resume-trace', opts.seal && '--seal', opts.codex && '--codex'].filter(Boolean);
  if (modes.length > 1) fail(`${modes.join(' and ')} are exclusive`);
  // `--since` dates the copy census. It has no meaning for a replay, so it is refused rather
  // than silently ignored -- a rerun that quietly dropped the bound would read as "no run since".
  if (opts.since !== null && !opts.copies) fail('--since is only valid with --copies');
  // The v2 rule needs the base rule too: its dup3 population is defined by `base none` +
  // `landingDiag().dup >= 3`. `--rule v2` and `--rule both` therefore run the same rules;
  // `--rule base` is the fast path that skips V2 and the shipped rule entirely, and
  // `--rule shipped` runs only the committed join beside base. `--rule both` is all three.
  opts.v2 = opts.rule === 'v2' || opts.rule === 'both';
  opts.shipped = opts.rule === 'shipped' || opts.rule === 'both';
  return opts;
}

if (require.main === module) {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.seal) {
    const report = runSeal(opts);
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    if (report.error) process.exitCode = 1;
  } else if (opts.resumeTrace) {
    process.stdout.write(`${JSON.stringify(runResumeTrace(opts), null, 2)}\n`);
  } else if (opts.codex) {
    process.stdout.write(`${JSON.stringify(runCodex(opts), null, 2)}\n`);
  } else {
    process.stdout.write(`${JSON.stringify(opts.copies ? runCopies(opts) : run(opts), null, 2)}\n`);
  }
}

module.exports = {
  run, runCopies, runResumeTrace, runSeal, parseArgs, joinV2, classify, serverKinds, hiddenTextRows, maskKey, emptyReport,
};
