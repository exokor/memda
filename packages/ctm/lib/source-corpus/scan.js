'use strict';

// The scan runs inside a
// worker thread (workers/source-corpus-worker.js); it is the only place the corpus bytes are read. It
// opens every file through the `open` function it is handed (built on lib/transcript-source.js), so an
// archived member is read exactly like a live one. Nothing is stored: the result is returned, not saved.
//
// Two passes, and the deadline bounds the FIRST one only: pass 1 (tool results -> candidates) may be
// shortened by `deadlineMs`, and pass 2 (provenance: which of those passages an agent wrote itself)
// then always runs to completion over exactly the files pass 1 read. Skipping pass 2 would hand back
// agent-written text as if it were a source, which is the one failure this model must not have.

const {
  terms, quantities, quantityForms, shingleHashes, passagesOf, sentencesOf,
  MIN_SHARED_TERMS, PER_SENTENCE, DEFAULT_BUDGET_CHARS, AUTHORED_CONTAINMENT,
} = require('./text');
const { extractBlocks } = require('./extract');

const MAX_SCAN_BYTES = 1024 * 1024 * 1024;   // newest files first; ~8.5 s at the measured 120 MB/s
const SCAN_DEADLINE_MS = 20000;              // ~2x the measured 8.6 s for 518 MB incl. provenance
const MIN_TEXT_CHARS = 40;
// An owner prompt rides into the new-claim
// judge whole, so it is bounded the same way voice-feedback.js bounds feedback
// (packages/agent/memory/voice-feedback.js:59 `MAX_FEEDBACK_CHARS = 4000`). Copied, with provenance.
const MAX_OWNER_TURN_CHARS = 4000;
// A file this size from which pass 1 parsed no block at all is a harness whose transcript shape
// the extractor does not know — reported, never silently treated as "the sources said nothing".
const MIN_UNREADABLE_FILE_BYTES = 200;

function parseLine(line) {
  if (!line) return null;
  try { return JSON.parse(line); } catch { return null; /* expected: a non-JSON line (spill text, a partial write) */ }
}

function toMs(value) {
  if (value == null || value === '') return null;
  const ms = Date.parse(String(value));
  return Number.isFinite(ms) ? ms : null;
}

function isoOf(ms) {
  const n = Number(ms);
  return Number.isFinite(n) && n > 0 ? new Date(n).toISOString() : '';
}

function labelFor(block) {
  return `${String(block.name || 'tool')} ${String(block.inputText || '').slice(0, 90)}`.trim();
}

// The verbatim-proof transform. One pass:
// trim, then collapse every whitespace run to a single space. Both sides of the comparison go through
// it, so a prompt whose internal spacing differs from the caller's copy still matches, and the
// comparison itself stays an exact substring test (no fuzzy fallback).
function normaliseWhitespace(text) {
  return String(text == null ? '' : text).replace(/\s+/g, ' ').trim();
}

async function readWholeText(iter) {
  const lines = [];
  for await (const line of iter) lines.push(line);
  return lines.join('\n');
}

// First-seen origin: one passage text is ONE candidate, kept at its EARLIEST occurrence. Files are
// scanned newest first, so the first copy seen is usually the latest; a genuine source fetched at T1 in
// an older file, quoted into a tool-call input at T2 and re-read at T3 in a newer file must keep T1, or
// provenance would compare the model's own copy (T2) against T3 and call the passage agent-written.
function collectPassages(text, target, draftTerms) {
  for (const passage of passagesOf(text)) {
    const passageTerms = new Set(terms(passage));
    let shared = 0;
    for (const t of passageTerms) if (draftTerms.has(t)) shared += 1;
    if (shared < MIN_SHARED_TERMS) continue;
    const existing = target.candidates.get(passage);
    if (!existing) {
      target.candidates.set(passage, { text: passage, terms: passageTerms, tool: target.tool, at: target.at });
      continue;
    }
    // A known timestamp beats an unknown one; between two known ones the earlier wins.
    const atMs = toMs(target.at);
    const existingMs = toMs(existing.at);
    if (atMs !== null && (existingMs === null || atMs < existingMs)) {
      existing.at = target.at;
      existing.tool = target.tool;
    }
  }
}

// One owner prompt (whole, truncated to MAX_OWNER_TURN_CHARS) is one candidate in its OWN pool.
// It is never chunked into passages the way a tool result is, and it never enters `candidates`, so it
// can never appear in `passages` or the provenance pass. The gate is the same as collectPassages
// — at least MIN_SHARED_TERMS shared with the draft — so the same `retrieve()` selects it.
function collectOwnerTurn(text, at, target, draftTerms) {
  const trimmed = String(text == null ? '' : text).slice(0, MAX_OWNER_TURN_CHARS);
  if (!trimmed) return;
  const turnTerms = new Set(terms(trimmed));
  let shared = 0;
  for (const t of turnTerms) if (draftTerms.has(t)) shared += 1;
  if (shared < MIN_SHARED_TERMS) return;
  const existing = target.candidates.get(trimmed);
  if (!existing) { target.candidates.set(trimmed, { text: trimmed, terms: turnTerms, at }); return; }
  // Keep the earliest known timestamp, as a tool result does.
  const atMs = toMs(at);
  const existingMs = toMs(existing.at);
  if (atMs !== null && (existingMs === null || atMs < existingMs)) existing.at = at;
}

// A draft NUMBER (draftForms[i]) is "in" a text when ANY of its canonical forms occurs in
// it — the digits with the separators removed, the decimal reading, or the plain run. Numbers are
// identified by their position among the draft's numbers, so a number that has more than one
// legitimate reading is still one number here.
function draftNumberIn(present, forms) {
  return forms.some((form) => present.has(form));
}

// Pass 1: for the DRAFT's numbers only (a small set), the earliest timestamp of a tool result
// (or spill mtime) that carried the number.
function noteFetchedNumbers(text, atMs, draftForms, numberOrigins) {
  const present = new Set(quantities(text));
  for (let index = 0; index < draftForms.length; index += 1) {
    if (!draftNumberIn(present, draftForms[index])) continue;
    const entry = numberOrigins.get(index) || { fetched: true, firstFetchedMs: null, firstAuthoredMs: null };
    entry.fetched = true;
    if (atMs !== null && (entry.firstFetchedMs === null || atMs < entry.firstFetchedMs)) entry.firstFetchedMs = atMs;
    numberOrigins.set(index, entry);
  }
}

// Pass 2: the earliest timestamp of model output (assistant text or a tool-call input, any length)
// that carried the number. An untimestamped model occurrence stays unknown, so it cannot prove
// authorship and the number still counts as a source.
function noteAuthoredNumbers(text, atMs, draftForms, numberOrigins) {
  if (atMs === null) return;
  const present = new Set(quantities(text));
  for (let index = 0; index < draftForms.length; index += 1) {
    if (!draftNumberIn(present, draftForms[index])) continue;
    const entry = numberOrigins.get(index) || { fetched: false, firstFetchedMs: null, firstAuthoredMs: null };
    if (entry.firstAuthoredMs === null || atMs < entry.firstAuthoredMs) entry.firstAuthoredMs = atMs;
    numberOrigins.set(index, entry);
  }
}

// Per draft sentence, the 3 candidates with the highest sum of idf over shared terms (>=2 shared);
// union across sentences, best score per passage, order by score. `candidates` holds distinct passages.
function retrieve(candidates, draft) {
  const df = new Map();
  for (const c of candidates) for (const t of c.terms) df.set(t, (df.get(t) || 0) + 1);
  const n = candidates.length;
  const idf = (t) => Math.log(1 + n / (df.get(t) || 1));
  const best = new Map();
  for (const sentence of sentencesOf(draft)) {
    const sTerms = new Set(terms(sentence));
    const scored = [];
    for (const c of candidates) {
      let shared = 0;
      let score = 0;
      for (const t of c.terms) if (sTerms.has(t)) { shared += 1; score += idf(t); }
      if (shared >= MIN_SHARED_TERMS) scored.push({ c, score });
    }
    scored.sort((a, b) => b.score - a.score);
    const seen = new Set();
    let picked = 0;
    for (const { c, score } of scored) {
      if (seen.has(c.text)) continue;
      seen.add(c.text);
      const prev = best.get(c.text);
      if (!prev || score > prev.score) best.set(c.text, { candidate: c, score });
      picked += 1;
      if (picked >= PER_SENTENCE) break;
    }
  }
  return [...best.values()].sort((a, b) => b.score - a.score).map((v) => v.candidate);
}

// Pass 2: a passage is authored when at least half of its distinct shingles occur in model output
// (assistant text and tool-call inputs) whose timestamp is earlier than the passage's own. This pass is
// NEVER shortened: it streams every file pass 1 actually read, through to the end.
async function provenance(kept, readFiles, open, gaps, numbers) {
  const map = new Map();
  for (const c of kept) {
    c.shingles = new Set(shingleHashes(c.text));
    for (const h of c.shingles) {
      if (!map.has(h)) map.set(h, []);
      map.get(h).push(c);
    }
  }
  const counted = new Map();
  for (const c of kept) counted.set(c, new Set());
  for (const f of readFiles) {
    const provider = f.provider === 'codex' ? 'codex' : 'claude';
    let iter;
    try {
      iter = open(f);
    } catch {
      // REPORT: the file was readable in pass 1, so a failure here is a real degradation, not a skip.
      gaps.push({ code: 'source_unavailable', detail: String(f.path) });
      continue;
    }
    try {
      for await (const line of iter) {
        const entry = parseLine(line);
        if (!entry) continue;
        for (const block of extractBlocks(entry, provider)) {
          // Pass 2 is about text the agent WROTE: assistant text and tool-call inputs.
          const text = block.kind === 'model_text' ? block.text : (block.kind === 'tool_call' ? block.inputText : '');
          if (!text) continue;
          const atMs = toMs(block.at);
          // A number in model output of ANY length is authored, so this runs before the shingle gate.
          noteAuthoredNumbers(text, atMs, numbers.draftForms, numbers.numberOrigins);
          if (String(text).length < MIN_TEXT_CHARS) continue;
          if (atMs === null) continue;
          for (const h of new Set(shingleHashes(text))) {
            const passages = map.get(h);
            if (!passages) continue;
            for (const c of passages) {
              const passageMs = toMs(c.at);
              if (passageMs !== null && atMs < passageMs) counted.get(c).add(h);
            }
          }
        }
      }
    } catch {
      // REPORT: a mid-stream failure is a source_unavailable gap, never a silent `continue`.
      gaps.push({ code: 'source_unavailable', detail: String(f.path) });
    }
  }
  for (const c of kept) {
    c.authored = c.shingles.size > 0 && counted.get(c).size / c.shingles.size >= AUTHORED_CONTAINMENT;
  }
}

async function scanCorpus({
  files, draft, budgetChars = DEFAULT_BUDGET_CHARS, deadlineMs = SCAN_DEADLINE_MS, open, now = Date.now,
  ownerTurns = false, rootCtmSessionId = '', ownerVerifyText,
}) {
  const wantOwnerTurns = ownerTurns === true;
  // The verbatim-proof request is a string, and only means anything beside
  // `ownerTurns`. Absent (`undefined`) leaves both the response and the read byte-identical to today;
  // the route refuses a non-string or an over-long value before it reaches here.
  const wantOwnerVerify = wantOwnerTurns && typeof ownerVerifyText === 'string';
  const rootSessionId = String(rootCtmSessionId || '');
  const started = now();
  const deadline = { exceeded: () => now() - started > deadlineMs, hit: false };
  const gaps = [];
  const stats = { files: 0, bytes: 0, tool_results: 0, candidates: 0, kept: 0, authored_excluded: 0, provenance_files: 0, scan_ms: 0, provenance_ms: 0 };
  // Each draft number keeps its own set of canonical forms: its first form is what the caller
  // sees in `quantities.draft`, but ANY of its forms may prove it came from a source.
  const draftForms = quantityForms(draft);
  const draftQuantities = draftForms.map((forms) => forms[0]);

  const ordered = [...(files || [])].sort((a, b) => (Number(b.mtimeMs) || 0) - (Number(a.mtimeMs) || 0));
  const selected = [];
  let totalBytes = 0;
  let skipped = 0;
  for (const f of ordered) {
    const size = Number(f.size) || 0;
    if (totalBytes + size > MAX_SCAN_BYTES) { skipped += 1; continue; }
    selected.push(f);
    totalBytes += size;
  }
  if (skipped > 0) gaps.push({ code: 'truncated_bytes', detail: `${skipped} file(s) past the ${MAX_SCAN_BYTES}-byte scan bound were not read` });

  // ---- pass 1: tool results -> passages/candidates (one per distinct passage text, earliest
  // occurrence wins), plus the first-fetched timestamp of every draft quantity. When `ownerTurns` is
  // set, the ROOT session's plain user prompts are gathered into a SEPARATE pool in the same read
  // (never `candidates`), so the contradiction pass and its provenance are untouched. ----
  const draftTerms = new Set(terms(draft));
  const candidates = new Map();
  const ownerCandidates = new Map();       // Its own pool; never mixes into `candidates`
  const ownerTarget = { candidates: ownerCandidates };
  // The FULL text of every root owner prompt, collected only when the caller asked to verify.
  // This pool deliberately skips `collectOwnerTurn`'s term gate and its 4000-char truncation: the
  // feedback shares few terms with the draft, and the matching
  // span may sit past char 4000, so neither retrieval nor the cap may decide the answer.
  const ownerTexts = [];
  const numberOrigins = new Map();
  const readFiles = [];
  const target = { candidates, tool: '', at: '' };
  const callLabels = new Map();
  for (let i = 0; i < selected.length; i++) {
    // The check sits BETWEEN files (never before the first), so a 1 ms deadline still returns what the
    // first file yielded: the deadline shortens the scan, it never discards it.
    if (i > 0 && deadline.exceeded()) { deadline.hit = true; break; }
    const f = selected[i];
    const provider = f.provider === 'codex' ? 'codex' : 'claude';
    // Only the family ROOT session's own main transcript carries owner prompts — never a worker,
    // lane or sub-agent transcript (those are separate files with their own ctmSessionId / kind).
    const ownerScope = wantOwnerTurns && f.kind === 'transcript' && String(f.ctmSessionId || '') === rootSessionId;
    stats.files += 1;
    stats.bytes += Number(f.size) || 0;
    if (f.kind === 'spill') {
      const text = await safeReadWhole(open, f, gaps);
      if (text === null) continue; // REPORT: safeReadWhole already recorded the source_unavailable gap
      readFiles.push(f);
      if (text.length >= MIN_TEXT_CHARS) {
        stats.tool_results += 1;
        target.tool = 'spill';
        target.at = isoOf(f.mtimeMs);
        noteFetchedNumbers(text, toMs(target.at), draftForms, numberOrigins);
        collectPassages(text, target, draftTerms);
      }
      continue;
    }
    let iter;
    try {
      iter = open(f);
    } catch {
      // REPORT: an unreadable file is a named gap and the scan moves on to the next file.
      gaps.push({ code: 'source_unavailable', detail: String(f.path) });
      continue;
    }
    try {
      let blocks = 0;
      for await (const line of iter) {
        const entry = parseLine(line);
        if (!entry) continue;
        for (const block of extractBlocks(entry, provider, { ownerTurns: wantOwnerTurns })) {
          if (block.kind === 'owner_turn') {
            // Owner prompts go to their own pool, and are NOT counted as readable tool blocks
            // (the counter is over tool blocks, so it reads the same with or without the flag).
            if (ownerScope) {
              collectOwnerTurn(block.text, block.at || '', ownerTarget, draftTerms);
              // The same root-scoped, isMeta-skipping, isOwnerPrompt-gated set feeds the
              // verbatim proof, but its FULL text does — before the 4000-char truncation above.
              if (wantOwnerVerify) ownerTexts.push(String(block.text == null ? '' : block.text));
            }
            continue;
          }
          blocks += 1;
          if (block.kind === 'tool_call') { callLabels.set(`${f.path}#${block.callId}`, labelFor(block)); continue; }
          if (block.kind !== 'tool_result') continue;
          const text = String(block.text || '');
          if (text.length < MIN_TEXT_CHARS) continue;
          stats.tool_results += 1;
          target.tool = callLabels.get(`${f.path}#${block.callId}`) || 'tool';
          target.at = block.at || '';
          noteFetchedNumbers(text, toMs(target.at), draftForms, numberOrigins);
          collectPassages(text, target, draftTerms);
        }
      }
      // A readable file of real size that yielded no block at all is a transcript this extractor
      // cannot read (an unknown harness shape), not an empty source. Reporting it is the difference
      // between "nothing was fetched" and "nothing could be read".
      if (blocks === 0 && (Number(f.size) || 0) >= MIN_UNREADABLE_FILE_BYTES) {
        gaps.push({ code: 'source_unavailable', detail: `${f.path}: no readable transcript entries` });
      }
      // Only a file whose stream completed is "read": pass 2 revisits exactly this list.
      readFiles.push(f);
    } catch {
      // REPORT: a partial read is a gap, and the file is left out of readFiles (its partial lines are
      // already in the candidate set).
      gaps.push({ code: 'source_unavailable', detail: String(f.path) });
    }
  }
  stats.scan_ms = now() - started;
  stats.candidates = candidates.size;
  if (deadline.hit) gaps.push({ code: 'truncated_bytes', detail: `deadline of ${deadlineMs} ms exceeded; the result covers only the files read` });

  // ---- Retrieval + pass 2 over exactly the files pass 1 read ----
  const kept = retrieve([...candidates.values()], draft);
  stats.provenance_files = readFiles.length;
  const provStart = now();
  await provenance(kept, readFiles, open, gaps, { draftForms, numberOrigins });
  stats.provenance_ms = now() - provStart;

  // ---- output: fetched only, best score first, within budget ----
  const passages = [];
  let used = 0;
  let index = 0;
  for (const c of kept) {
    if (c.authored) { stats.authored_excluded += 1; continue; }
    if (used + c.text.length > budgetChars) continue;
    index += 1;
    used += c.text.length;
    passages.push({ id: `F${index}`, at: c.at || '', tool: c.tool || '', text: c.text });
  }
  stats.kept = passages.length;

  // ---- The owner-prompt pool, same retrieval as `passages`, its own output key. Present only
  // when the caller asked, so a flag-false result is byte-for-byte the earlier result. ----
  let ownerPassages;
  if (wantOwnerTurns) {
    ownerPassages = retrieve([...ownerCandidates.values()], draft)
      .map((c, index) => ({ id: `O${index + 1}`, text: c.text, ts: c.at || '' }));
  }

  const result = {
    passages,
    // `draft` lists the first form of each draft number; `not_in_sources` the first form of each
    // draft number none of whose forms is in a source.
    quantities: { draft: draftQuantities, not_in_sources: notInSources(draftQuantities, numberOrigins) },
    stats,
    gaps,
  };
  if (wantOwnerTurns) result.ownerPassages = ownerPassages;
  // ---- The verbatim proof the comparison needs. Exact (whitespace-normalised substring) over the
  // FULL owner prompts gathered above; an empty or whitespace-only needle is never found. The key is
  // present only when the caller asked, so a request without the field is byte-for-byte the
  // response. ----
  if (wantOwnerVerify) {
    const needle = normaliseWhitespace(ownerVerifyText);
    result.ownerTextFound = needle.length > 0 && ownerTexts.some((text) => normaliseWhitespace(text).includes(needle));
  }
  return result;
}

// Verdict: a draft number is a source only when a tool result carried one of its forms AND no
// earlier (or equally early) model output wrote any of them. A tool result with no timestamp is
// fetched at +Infinity, so it counts only when there is no model occurrence at all. `numberOrigins`
// is keyed by the draft number's own position, so this reads back the same number the caller sees.
function notInSources(draftQuantities, numberOrigins) {
  const out = [];
  for (let index = 0; index < draftQuantities.length; index += 1) {
    const entry = numberOrigins.get(index);
    if (!entry || !entry.fetched) { out.push(draftQuantities[index]); continue; } // never in a tool result
    const fetched = entry.firstFetchedMs === null ? Infinity : entry.firstFetchedMs;
    const authored = entry.firstAuthoredMs === null ? Infinity : entry.firstAuthoredMs;
    if (fetched > authored) out.push(draftQuantities[index]);                     // the model wrote it first
  }
  return out;
}

async function safeReadWhole(open, f, gaps) {
  try {
    return await readWholeText(open(f));
  } catch {
    // REPORT: an unreadable spill is a named gap and contributes no passages.
    gaps.push({ code: 'source_unavailable', detail: String(f.path) });
    return null;
  }
}

module.exports = { scanCorpus, MAX_SCAN_BYTES, SCAN_DEADLINE_MS, MAX_OWNER_TURN_CHARS };
