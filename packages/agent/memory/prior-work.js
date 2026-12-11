'use strict';

// "prior work" for BUG / FEATURE turns — a MEASUREMENT LIBRARY.
//
// WHAT IT IS. Given a bug/feature turn, look up PRIOR WORK — earlier sessions, memory notes and git
// commits — and ask the owner's `background` role ONE bounded question: "does any hit show an earlier
// attempt at the SAME defect / build of the SAME capability?" The pointer this library renders is NOT
// shipped: no variant reached the owner's 80% precision bar (best 73.1% on 26 pointers), so the live
// recall serves nothing and nothing is injected. The library exists so the decision can be re-measured
// OFFLINE from telemetry — packages/agent/bin/memory-prior-work-replay.js is its one caller today. The
// "No prior attempt found" notice was NOT shipped either (false-new rate 22.9% [15.2, 33.0], n=83).
//
// The lookup it runs: one `git log` call per turn (no shell, argv array), three FTS legs
// (brain projection, CTM messages, knowledge), a local time rule, and a 16-slot merge
// reserving 8 git slots.
//
// THREE RULES ABOVE ALL.
//   1. FAIL CLOSED. A lookup leg that throws is skipped (never thrown); a decider timeout, provider
//      error or unparseable answer is `error` — which renders NO pointer. Only an explicit `yes` does.
//   2. NEVER BLOCKS THE TURN PAST ITS WINDOW. Every leg is time-boxed by the caller's own remaining
//      budget: the lookup stops starting legs once the window is spent, and the decider is `skipped`
//      below its 300 ms floor.
//   3. NOTHING THE MODEL RETURNS IS EXECUTED OR ECHOED. The answer is a closed verdict plus a 1-based
//      hit index; the pointer text is the HIT's own stored text, clipped — never model prose.

const { execFile: defaultExecFile } = require('node:child_process');

const TASK = 'memory-prior-work';
// A prompt change MUST bump this: it is what makes "the shipped prompt is the measured prompt" visible.
const PRIOR_WORK_PROMPT_VERSION = 1;

// The lookup's own bounds (one git call, 600 ms; >= 180-day window; `-n 200`; local subject
// ranking; L2 = 16 slots with 8 reserved for git and +3 key nouns).
const LEG_LIMIT = 10;
const GIT_CALL_MS = 600;
const GIT_WINDOW_DAYS = 180;
const GIT_RAW_CAP = 200;
const GIT_CLIP = 200;
const HIT_TEXT_MAX = 300;
const L2_TOP_HITS = 16;
const L2_GIT_SLOTS = 8;
const L2_EXTRA_QUERIES = 3;
const TURNWINDOW_MS = 2 * 60 * 60 * 1000;
const TERM_RE = /[a-z][a-z0-9_-]{3,}/g;

// The decider's own bounds: the verifier's budget shape (memory/memory-verifier.js) at its measured
// numbers — budget min(1500, remainingMs - 150), skipped below 300 ms, maxTokens 200, temperature 0.
const DECIDER_BUDGET_MS = 1500;
const DECIDER_RESERVE_MS = 150;
const DECIDER_MIN_MS = 300;
const DECIDER_MAX_TOKENS = 200;
const DECIDER_PROMPT_CLIP = 1500;

// The pointer line's own bound: no ids, no paths beyond what the hit text
// already holds.
const POINTER_TEXT_MAX = 160;

// ── term selection: ONE data-derived rule, no word list ───────────────────────────────────────────────
// A term is DROPPED when it is too COMMON in a corpus a leg searches: its DOCUMENT FREQUENCY — the
// fraction of that corpus's rows that contain the term — is above DF_MAX_FRACTION. This replaces a
// hand-written stop list, which was partly a DOMAIN vocabulary (fix, bug, feature, test, file, error…)
// and so did not generalise: a term that is noise in one corpus is signal in another, and a fixed list
// cannot know which. The rule is asked of the corpus itself, once per lookup, and the corpus size N is
// that corpus's own `_docsize` row count.
//
// HOW IT COUNTS, and why not fts5vocab. The count is the corpus's OWN answer to the same query the leg
// runs — `SELECT COUNT(*) FROM <fts> WHERE <fts> MATCH '"<term>"'` — short-circuited at the cut:
//                          `... FROM (SELECT rowid FROM <fts> WHERE <fts> MATCH ? LIMIT <cap>)`
// with `cap = floor(maxFraction * N) + 1`, so the count saturates exactly at "above the cut" and the
// work is bounded by that many postings. Two
// reasons not to use fts5vocab instead, which was the first implementation: (1) it needs
// `CREATE VIRTUAL TABLE temp.…`, i.e. DDL, which the repo's DDL-outside-runner ratchet refuses in a file
// outside the migration runner (and a read-only probe is not a migration); and (2) it answers in the
// corpus's TOKENIZER vocabulary, so a raw term lookup is simply wrong where the tokenizer stems —
// `knowledge_fts` is `porter unicode61`, so the raw term 'deploy' reports its own posting count while
// the larger set a 'deploy' search actually reaches sits under the stem 'deploi'. MATCH asks the corpus
// in its own terms, which is the quantity the rule means.
//
// The cut is MEASURED, never chosen by hand: a probe population of prompts was split by index parity,
// the cut picked on the
// EVEN-index half and reported on the held-out ODD half, comparing oracle-evidence reach and hit
// overlap against the old list. The tuning half is flat inside one binomial SE, and the most
// aggressive point of a pre-registered grid whose oracle reach is at least the old list's on BOTH
// halves is the value below, so the choice sits inside the noise and the round grid value is taken.
// Per-term verdicts are memoised for the process and the
// per-corpus probes per open connection, so a long-lived handle pays once.
const DF_MAX_FRACTION = 0.05;
// The FTS corpora the three legs search, by the table name each connection exposes: S1 (brain
// conversation projection), S3 (CTM conversation text), R (brain knowledge). A connection without a
// given table simply contributes no corpus.
const DF_CORPORA = Object.freeze([
  'conversation_projection_fts_v2', // S1
  'conversation_text_fts_v2',       // S3
  'knowledge_fts',                  // R
]);
// A term is only probed when it can be embedded in the MATCH query as a bare quoted token; anything else
// (quotes, whitespace, FTS operators) is never probed and so never dropped.
const DF_TERM_RE = /^[a-z0-9_-]+$/;

// DF is a property of the corpus, not of the call: memoise the per-term verdict for the process, and the
// prepared probe per (connection, table, cut), so a long-lived handle prepares each statement once.
const _dfTermMemo = new Map();
const _dfProbeCache = new WeakMap();

function _dfProbesOf(db, corpora, maxFraction) {
  if (!db || typeof db.prepare !== 'function') return [];
  let byKey = _dfProbeCache.get(db);
  if (!byKey) { byKey = new Map(); _dfProbeCache.set(db, byKey); }
  const cacheKey = `${corpora.join(',')}\u0000${maxFraction}`;
  const cached = byKey.get(cacheKey);
  if (cached) return cached;
  const probes = [];
  for (const table of corpora) {
    let n = 0;
    try { n = db.prepare(`SELECT COUNT(*) AS c FROM "${table}_docsize"`).get().c; } catch { n = 0; }
    if (!n) continue;
    const cap = Math.floor(maxFraction * n) + 1;
    try {
      // `n` is kept beside the probe only for diagnostics; the decision reads `cap` alone.
      probes.push({
        key: table, cap, n,
        stmt: db.prepare(`SELECT COUNT(*) AS c FROM (SELECT rowid FROM "${table}" WHERE "${table}" MATCH ? LIMIT ${cap})`),
      });
    } catch {
      // expected: a connection that cannot see this corpus contributes nothing (the rule fails open)
    }
  }
  byKey.set(cacheKey, probes);
  return probes;
}

/**
 * The data-derived term filter, built once per lookup from the connections the legs will use.
 * `isDropped(term)` is true when the term's document frequency is above `maxFraction` in ANY corpus a leg
 * searches — a term that is ubiquitous in one shared corpus carries no discriminating signal for the
 * shared term set. `corpora` defaults to the legs' own tables (DF_CORPORA) and is the seam tests use.
 * Never throws: an unreadable corpus, a term the tokenizer cannot take, or a term the corpus does not
 * hold, all keep the term — the same recall-first fail-open the legs use.
 */
function makeDfFilter(dbs = [], { maxFraction = DF_MAX_FRACTION, corpora = DF_CORPORA } = {}) {
  const probes = [];
  for (const db of Array.isArray(dbs) ? dbs : [dbs]) probes.push(..._dfProbesOf(db, corpora, maxFraction));
  return {
    corpora: probes.length,
    isDropped(term) {
      if (typeof term !== 'string' || !DF_TERM_RE.test(term)) return false;
      for (const v of probes) {
        const memoKey = `${v.key}\u0000${v.cap}\u0000${term}`;
        let over = _dfTermMemo.get(memoKey);
        if (over === undefined) {
          // `cap = floor(maxFraction * n) + 1`, so `count >= cap` IS "above the cut" without ever
          // materialising the exact frequency of a term that is everywhere.
          try { over = v.stmt.get(`"${term}"`).c >= v.cap; } catch { over = false; }
          _dfTermMemo.set(memoKey, over);
        }
        if (over) return true;
      }
      return false;
    },
  };
}

// The filter used when a caller supplies none: drops nothing beyond the length rule (TERM_RE).
const NO_DF_FILTER = Object.freeze({ corpora: 0, isDropped: () => false });

function snip(text, n) {
  const t = String(text || '').replace(/\s+/g, ' ').trim();
  return t.length > n ? t.slice(0, n) : t;
}

function fmtDate(ms) {
  return Number.isFinite(ms) ? new Date(ms).toISOString().slice(0, 10) : 'n/a';
}

function tokens(s) { return (String(s || '').toLowerCase().match(TERM_RE) || []); }

// The first k candidates the filter keeps, in the caller's own order — the ONE place a probe is spent,
// and it stops at the k-th survivor (a long prompt of mostly-common words does not pay a probe per token).
function _survivors(ordered, k, df) {
  const out = [];
  for (const t of ordered) {
    if (df.isDropped(t)) continue;
    out.push(t);
    if (out.length >= k) break;
  }
  return out;
}

// The git --grep term set: every distinct term across the planner's own queries that survives the
// data-derived DF filter.
function termsOf(queries, df = NO_DF_FILTER) {
  const out = [];
  for (const q of Array.isArray(queries) ? queries : []) {
    for (const t of tokens(q)) if (!df.isDropped(t)) out.push(t);
  }
  return [...new Set(out)];
}

// L2's "single key nouns": the k longest distinct terms of the prompt that survive the DF filter.
function longestNonStop(prompt, k = L2_EXTRA_QUERIES, df = NO_DF_FILTER) {
  const uniq = [...new Set(tokens(prompt))];
  uniq.sort((a, b) => (b.length - a.length) || (a < b ? -1 : 1));
  return _survivors(uniq, k, df);
}

// The fallback query set when the planner yielded none: the k most frequent surviving prompt terms.
function keyNouns(prompt, k = 3, df = NO_DF_FILTER) {
  const freq = new Map();
  for (const t of tokens(prompt)) freq.set(t, (freq.get(t) || 0) + 1);
  return _survivors([...freq.entries()]
    .sort((a, b) => (b[1] - a[1]) || (b[0].length - a[0].length))
    .map((e) => e[0]), k, df);
}

// ── source legs (each returns {source,id,session_id,ts,snippet,_rank}) ────────────────────────────────
function withRank(rows) { return rows.map((r, i) => ({ ...r, _rank: i })); }

// S1 — the brain conversation projection FTS (`memory/conversation-projection-v2.js`).
function s1Search(brain, query, limit, proj) {
  try {
    return withRank(proj.searchConversationProjectionV2(brain, { query, limit })
      .map((r) => ({
        source: 'S1', id: 'p' + r.stableKey, session_id: r.sessionId,
        ts: Number(r.createdAtMs), snippet: r.text,
      })));
  } catch {
    // expected: a projection read that throws (a missing table, a bad query) is a SKIPPED leg
    return [];
  }
}

// S3 — the CTM message FTS, read-only (`memory/ctm-session-context.js#searchCtmSessions`).
function s3Search(ctmCtx, { query, limit, db }) {
  try {
    const res = ctmCtx.searchCtmSessions({ query, limit, db });
    return withRank((res.results || []).map((r) => ({
      source: 'S3', id: 'c' + (r.content_hash || r.message_index), session_id: r.session_id,
      ts: typeof r.timestamp === 'number' ? r.timestamp : Date.parse(r.timestamp) || null,
      snippet: r.snippet,
    })));
  } catch {
    // expected: a CTM db that is absent/locked/mis-shaped is a SKIPPED leg, never a throw
    return [];
  }
}

// R — the brain knowledge FTS, LIMIT 10.
function rSearch(brain, query, limit) {
  const m = String(query || '').normalize('NFKC').trim().split(/\s+/).filter(Boolean).slice(0, 16)
    .map((t) => `"${t.replace(/"/g, '""')}"`).join(' AND ');
  if (!m) return [];
  try {
    return withRank(brain.prepare('SELECT k.id,k.subject,k.predicate,k.object,k.valid_from,k.first_seen '
      + 'FROM knowledge_fts JOIN knowledge k ON k.rowid=knowledge_fts.rowid WHERE knowledge_fts MATCH ? '
      + 'LIMIT ?').all(m, limit)
      .map((k) => ({
        source: 'R', id: 'k' + k.id, session_id: null,
        ts: Date.parse(k.valid_from || k.first_seen) || null,
        snippet: `${k.subject || ''} ${k.predicate || ''} ${k.object || ''}`,
      })));
  } catch {
    // expected: an FTS match error (a malformed query) is a SKIPPED leg
    return [];
  }
}

// ── git leg: ONE `git log` call, no shell, argv array ────────────────────────────────────────────────
function parseGit(stdout, cap = GIT_RAW_CAP) {
  return String(stdout || '').split('\n').filter((l) => l.trim()).slice(0, cap).map((l) => {
    const tab = l.indexOf('\t');
    const ct = tab > 0 ? Number(l.slice(0, tab)) : NaN;
    const subject = tab > 0 ? l.slice(tab + 1).trim() : l.trim();
    return { source: 'git', id: 'g' + subject.slice(0, 60), session_id: null, ts: Number.isFinite(ct) ? ct * 1000 : null, snippet: subject, _rank: 0 };
  });
}

// Local rank of raw git output: overlap = number of distinct query terms in the subject; ties by recency.
function rankGit(rows, terms) {
  const scored = rows.map((r) => {
    const s = r.snippet.toLowerCase();
    let overlap = 0;
    for (const t of terms) if (s.includes(t)) overlap += 1;
    return { r, overlap };
  });
  scored.sort((a, b) => (b.overlap - a.overlap) || ((b.r.ts || 0) - (a.r.ts || 0)));
  return scored.map((x, i) => ({ ...x.r, overlap: x.overlap, _rank: i }));
}

function gitArgs(terms) {
  return [
    'log', '-i', '--fixed-strings', '--format=%ct%x09%s', `--since=${GIT_WINDOW_DAYS}.days`,
    '-n', String(GIT_RAW_CAP), '--no-merges', ...terms.map((t) => `--grep=${t}`),
  ];
}

// One git process. Never throws: an exec error is a reported (ran, timedOut) skip with no hits.
function gitLeg(terms, { cwd, execFile }) {
  const exec = typeof execFile === 'function' ? execFile : defaultExecFile;
  const started = Date.now();
  return new Promise((resolve) => {
    const args = gitArgs(terms);
    let settled = false;
    const done = (v) => { if (!settled) { settled = true; resolve(v); } };
    try {
      exec('git', args, {
        cwd, encoding: 'utf8', timeout: GIT_CALL_MS, killSignal: 'SIGKILL',
        maxBuffer: 32 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'],
      }, (err, stdout) => {
        const ms = Date.now() - started;
        if (err) {
          done({ hits: [], ran: true, ms, timedOut: !!(err.killed || err.signal === 'SIGKILL' || err.code === 'ETIMEDOUT') });
          return;
        }
        done({ hits: rankGit(parseGit(stdout || ''), terms), ran: true, ms, timedOut: false });
      });
    } catch {
      // expected: a synchronous spawn failure is a reported (ran, timedOut=false) empty leg
      done({ hits: [], ran: true, ms: Date.now() - started, timedOut: false });
    }
  });
}

// ── time rule + merge ────────────────────────────────────────────────────────────────────────────────
// Keep only hits STRICTLY BEFORE the prompt; drop the prompt's own session within the 2 h lead-up; drop
// hits with no usable timestamp (they cannot be ordered against the prompt).
function applyTimeRule(hits, { promptTs, turnSession }) {
  const kept = [];
  for (const h of hits) {
    if (h.ts == null || !Number.isFinite(h.ts)) continue;
    if (promptTs != null && Number.isFinite(promptTs) && h.ts >= promptTs) continue;
    if (turnSession && h.session_id && h.session_id === turnSession && promptTs != null
      && (promptTs - h.ts) <= TURNWINDOW_MS) continue;
    kept.push(h);
  }
  return kept;
}

// Merge: reserve up to `gitSlots` for git (already ranked by overlap), fill the rest by source rank.
function merge(hits, cap, gitSlots) {
  const seen = new Set(); const git = []; const other = [];
  for (const h of hits) {
    const key = `${h.source}:${h.session_id || ''}:${snip(h.snippet, 60)}`;
    if (seen.has(key)) continue; seen.add(key);
    (h.source === 'git' ? git : other).push(h);
  }
  git.sort((a, b) => a._rank - b._rank);
  const srcOrder = { S1: 0, S3: 1, R: 2 };
  other.sort((a, b) => (a._rank - b._rank) || (srcOrder[a.source] - srcOrder[b.source]));
  const g = git.slice(0, gitSlots);
  const o = other.slice(0, Math.max(0, cap - g.length));
  return [...g, ...o].map((h) => ({
    source: h.source,
    date: fmtDate(h.ts),
    text: snip(h.snippet, h.source === 'git' ? GIT_CLIP : HIT_TEXT_MAX),
  }));
}

// The brain FTS handle, whether `deps.brain` is a raw better-sqlite3 db or the brain module.
function _brainDb(deps) {
  const brain = deps && deps.brain;
  if (!brain) return null;
  if (typeof brain.prepare === 'function') return brain;
  if (typeof brain.ensureDb === 'function') {
    try { return brain.ensureDb(); } catch { return null; }
  }
  return null;
}

function _modules(deps) {
  const proj = (deps && deps.proj) || require('./conversation-projection-v2');
  const ctmCtx = (deps && deps.ctmCtx) || require('./ctm-session-context');
  return { proj, ctmCtx };
}

/**
 * The L2 lookup: S1 + S3 + R FTS legs (LIMIT 10 each) plus ONE git call, a local time rule and a
 * 16-slot merge (8 reserved for git). NEVER throws: a failing leg is skipped and reported.
 *
 * @param {{queries?: string[], prompt?: string, promptAtMs?: number|null, sessionId?: string|null,
 *           workspaceRoot?: string|null, remainingMs?: number|null, deps?: object}} input
 * @returns {Promise<{hits: Array<{source,date,text}>, ms: number, git: {ran,ms,timedOut}}>}
 */
async function lookupPriorWork(input = {}) {
  const {
    queries = [], prompt = '', promptAtMs = null, sessionId = null,
    workspaceRoot = null, remainingMs = null, deps = {},
  } = input;
  const t0 = Date.now();
  const deadline = Number.isFinite(remainingMs) ? t0 + Math.max(0, remainingMs) : Infinity;
  const { proj, ctmCtx } = _modules(deps);
  const brain = _brainDb(deps);
  // The data-derived term filter (see DF_MAX_FRACTION above): built once from the same connections the
  // legs use, so every term that shapes the lookup — planner queries, key nouns, git --grep — is judged
  // against the corpora it will actually search. A caller may inject `deps.dfFilter` (tests do).
  const df = (deps && deps.dfFilter) || makeDfFilter([brain, deps.ctm]);
  const p0 = Array.isArray(queries) && queries.length ? queries : keyNouns(prompt, 3, df);
  const extra = longestNonStop(prompt, L2_EXTRA_QUERIES, df);
  const ftsQueries = [...p0, ...extra];
  const terms = [...new Set([...termsOf(p0, df), ...extra])];
  const raw = [];
  for (const q of ftsQueries) {
    if (brain && Date.now() < deadline) raw.push(...s1Search(brain, q, LEG_LIMIT, proj));
    if (Date.now() < deadline) raw.push(...s3Search(ctmCtx, { query: q, limit: LEG_LIMIT, db: deps.ctm || undefined }));
  }
  if (brain) {
    for (const q of p0) {
      if (Date.now() >= deadline) break;
      raw.push(...rSearch(brain, q, LEG_LIMIT));
    }
  }
  let git = { ran: false, ms: 0, timedOut: false };
  if (typeof workspaceRoot === 'string' && workspaceRoot && terms.length && Date.now() < deadline) {
    git = await gitLeg(terms, { cwd: workspaceRoot, execFile: deps.execFile });
    raw.push(...git.hits);
  }
  const hits = merge(applyTimeRule(raw, { promptTs: promptAtMs, turnSession: sessionId }), L2_TOP_HITS, L2_GIT_SLOTS);
  return { hits, ms: Math.max(0, Date.now() - t0), git: { ran: git.ran, ms: git.ms, timedOut: git.timedOut } };
}

// ── the decider (verbatim) ─────────────────────────────────────────────────────────────
const DECIDER_SYSTEM = [
  'You decide whether a coding agent has PRIOR WORK it should be pointed at before it starts.',
  '',
  'You are given:',
  '  PROMPT — the task the agent was just asked to do.',
  '  HITS   — snippets returned from long-term memory (earlier sessions, notes, commits), ranked',
  '           search results, each tagged with its source and date.',
  '',
  'Decide whether any hit shows PRIOR WORK on the SAME task. PRIOR WORK means an earlier attempt,',
  'incident, fix, design or discussion about the SAME defect (same failure or symptom) or an earlier',
  'build of the SAME capability the PROMPT asks for. Sharing a subsystem, file, module, feature area or',
  'vocabulary is NOT enough; a passing mention is NOT enough.',
  '',
  'Return STRICT JSON only, no prose:',
  '{"prior_work":"yes"|"no","hit":<1-based index of the hit that is prior work, or null>}',
  'Say "no" when no hit shows prior work on the same defect or capability.',
].join('\n');

function buildDeciderContent({ prompt, hits }) {
  const lines = ['PROMPT:', snip(prompt, DECIDER_PROMPT_CLIP), '', 'HITS:'];
  if (!hits.length) lines.push('(none)');
  hits.forEach((h, i) => lines.push(`${i + 1}. [${h.source}] ${h.date} ${h.text}`));
  return lines.join('\n');
}

// STRICT parse: the outermost `{..}` must be a JSON object carrying a `prior_work` of "yes"/"no" (the
// verdict is a closed literal). Anything else is null, and the caller reports `error` (fail closed).
function parseDecision(content) {
  const t = String(content || '').replace(/<\|[^|]*\|>/g, '');
  const first = t.indexOf('{'); const last = t.lastIndexOf('}');
  if (first < 0 || last <= first) return null;
  let v = null;
  try { v = JSON.parse(t.slice(first, last + 1)); } catch { return null; }
  if (!v || typeof v !== 'object' || Array.isArray(v)) return null;
  const pw = typeof v.prior_work === 'string' ? v.prior_work.trim().toLowerCase() : null;
  if (pw !== 'yes' && pw !== 'no') return null;
  return { verdict: pw, hitIndex: Number.isInteger(v.hit) ? v.hit : null };
}

/**
 * One bounded decider call. Never throws. `verdict` is `yes`|`no`|`skipped`|`error`; only `yes` yields
 * a pointer (nothing ships it — see the module header).
 *
 * @param {{prompt?: string, hits?: Array, remainingMs?: number|null, complete?: Function|null,
 *           signal?: AbortSignal}} input
 * @returns {Promise<{verdict: string, hitIndex: number|null, ms: number}>}
 */
async function decidePriorWork(input = {}) {
  const { prompt = '', hits = [], remainingMs = null, complete = null, signal = undefined } = input;
  const started = Date.now();
  const ms = () => Math.max(0, Date.now() - started);
  if (typeof complete !== 'function') return { verdict: 'error', hitIndex: null, ms: ms() };
  const budget = Math.min(DECIDER_BUDGET_MS, remainingMs === null ? DECIDER_BUDGET_MS : remainingMs - DECIDER_RESERVE_MS);
  if (!Number.isFinite(budget) || budget < DECIDER_MIN_MS) return { verdict: 'skipped', hitIndex: null, ms: ms() };

  const control = new AbortController();
  let timedOut = false;
  const onCallerAbort = () => control.abort();
  if (signal) {
    if (signal.aborted) return { verdict: 'error', hitIndex: null, ms: ms() };
    signal.addEventListener('abort', onCallerAbort, { once: true });
  }
  const timeoutSignal = AbortSignal.timeout(budget);
  timeoutSignal.addEventListener('abort', () => { timedOut = true; }, { once: true });
  const abortSignal = signal
    ? AbortSignal.any([control.signal, timeoutSignal, signal])
    : AbortSignal.any([control.signal, timeoutSignal]);
  const deadline = new Promise((resolve) => {
    timeoutSignal.addEventListener('abort', () => resolve('__timeout__'), { once: true });
  });
  try {
    const content = buildDeciderContent({ prompt, hits: Array.isArray(hits) ? hits : [] });
    const call = (async () => {
      try {
        const response = await complete({
          task: TASK,
          system: DECIDER_SYSTEM,
          messages: [{ role: 'user', content }],
          temperature: 0,
          maxTokens: DECIDER_MAX_TOKENS,
          signal: abortSignal,
        });
        return { response };
      } catch (error) {
        return { error };
      }
    })();
    const winner = await Promise.race([call, deadline]);
    if (winner === '__timeout__' || timedOut || control.signal.aborted) return { verdict: 'error', hitIndex: null, ms: ms() };
    if (winner.error) throw winner.error;
    const decision = parseDecision(winner.response && winner.response.content);
    if (!decision) return { verdict: 'error', hitIndex: null, ms: ms() };
    return { verdict: decision.verdict, hitIndex: decision.hitIndex, ms: ms() };
  } catch {
    // REPORT: a provider failure is a fail-closed `error` (no pointer); the error text is never surfaced.
    return { verdict: 'error', hitIndex: null, ms: ms() };
  } finally {
    if (signal) signal.removeEventListener('abort', onCallerAbort);
  }
}

// ── the pointer line ─────────────────────────────────────────────────────────────────────────────────
const SOURCE_LABEL = Object.freeze({ S1: 'session', S3: 'session', R: 'note', git: 'commit' });

/**
 * ONE line: `Prior work (<YYYY-MM-DD>, <session|note|commit>): <clip <=160 chars>`.
 *
 * Rendered by the offline replay and the tests only — the live recall does NOT ship it (scope change:
 * no variant reached the 80% precision bar).
 */
function renderPointer(hit) {
  const label = SOURCE_LABEL[hit && hit.source] || 'note';
  const date = hit && typeof hit.date === 'string' && hit.date ? hit.date : 'n/a';
  return `Prior work (${date}, ${label}): ${snip(hit && hit.text, POINTER_TEXT_MAX)}`;
}

module.exports = {
  lookupPriorWork,
  decidePriorWork,
  renderPointer,
  parseDecision,
  buildDeciderContent,
  gitArgs,
  parseGit,
  rankGit,
  merge,
  applyTimeRule,
  termsOf,
  longestNonStop,
  keyNouns,
  makeDfFilter,
  DF_MAX_FRACTION,
  DF_CORPORA,
  TASK,
  PRIOR_WORK_PROMPT_VERSION,
  DECIDER_SYSTEM,
  DECIDER_BUDGET_MS,
  DECIDER_RESERVE_MS,
  DECIDER_MIN_MS,
  DECIDER_MAX_TOKENS,
  POINTER_TEXT_MAX,
  GIT_CALL_MS,
  GIT_WINDOW_DAYS,
  GIT_RAW_CAP,
  L2_TOP_HITS,
  L2_GIT_SLOTS,
  TURNWINDOW_MS,
};
