'use strict';

// The row join by proof: the ONE rule that
// says two lists of rows are the same document -- used by the reader (findJoin: painted rows against the transcript) and by the
// session host's painted-row recorder (anchorChain: a new stretch against an earlier one). Text is compared with SGR (any CSI)
// stripped, U+00A0 folded to a space and trailing blanks trimmed; never used for what gets painted. Pure: no I/O, no timers, no
// fuzzy match, no offset extrapolation.
//
// UMD like history-painted-rows.js: global `RowJoin`, module.exports under node (lib/row-join.js re-exports it for the server).
(function initRowJoin(root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.RowJoin = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function buildRowJoin() {
  const RUN_ROWS = 3; // a twin is a run of 3 consecutive rows ...
  const RUN_NONBLANK = 2; // ... at least 2 non-blank ...
  const RUN_MIN_CHARS = 24; // ... and at least 24 visible characters in total
  const PARAGRAPH_KEY_MIN_CHARS = 48; // a paragraph anchors across widths only when its words are at least this long
  function stripForCompare(text) {
    return String(text == null ? '' : text).replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '').replace(/\u00a0/g, ' ').replace(/\s+$/, '');
  }
  // The row HASH a diagnostic beacon names a row by -- FNV-1a 32-bit over the
  // UTF-8 bytes of stripForCompare(text), 8 lowercase hex digits. Never row text, so a beacon can say WHICH row it stopped at
  // without leaking it. Same algorithm as lib/painted-row-recorder.js:91 (which hashes plainRow(text)): for a row of plain text
  // plus SGR sequences (no OSC, no U+00A0) the two agree.
  // UTF-8 is encoded here, not by TextEncoder/Buffer: the reader also runs in vm sandboxes that have neither (tests/terminal-history-viewport
  // .test.js), and a lone surrogate becomes U+FFFD exactly as both of them encode it.
  function hashRow(text) {
    let h = 0x811c9dc5;
    const feed = (byte) => { h ^= byte; h = Math.imul(h, 0x01000193); };
    for (const ch of stripForCompare(text)) {
      let cp = ch.codePointAt(0);
      if (cp >= 0xd800 && cp <= 0xdfff) cp = 0xfffd;
      if (cp < 0x80) feed(cp);
      else if (cp < 0x800) { feed(0xc0 | (cp >> 6)); feed(0x80 | (cp & 63)); }
      else if (cp < 0x10000) { feed(0xe0 | (cp >> 12)); feed(0x80 | ((cp >> 6) & 63)); feed(0x80 | (cp & 63)); }
      else { feed(0xf0 | (cp >> 18)); feed(0x80 | ((cp >> 12) & 63)); feed(0x80 | ((cp >> 6) & 63)); feed(0x80 | (cp & 63)); }
    }
    return (h >>> 0).toString(16).padStart(8, '0');
  }
  // The CUT words of a row: cell separators, rules and the ellipsis dropped, then each token
  // also split after a hyphen between two letters or digits (`read-only` -> `read-`, `only`, the break a wrapped cell makes), so
  // the words of a row survive the terminal drawing it at another width. Layout-independent: used to place the live screen's
  // first row in the transcript, never for what gets painted. A turn-end STATUS row (`✻ Worked for 18s · done 4:35 PM`)
  // carries NO words at all -- its verb is one Claude picks at random (`Worked`, `Brewed`, ...) and its elapsed seconds are the
  // terminal's own clock (a live `16s` against the transcript's `17s`), so the transcript cannot hold them; only a row
  // that is ENTIRELY that shape is dropped, and every other row keeps its words. A blockquote's bar is decoration too: Claude's
  // live screen draws it `▎` (U+258E) where the transcript's own rendering draws `│` (keeping `▎` made the
  // quoted rows owe a word the transcript never holds, so the proof refused and live rows stayed duplicated as an overlap).
  function cutWordsOf(text) {
    const plain = stripForCompare(text);
    if (/^\s*[^\s\p{L}\p{N}]\s+\p{L}+\s+for\s+(?:\d+[hms]\s*)+(?:·\s*done\s+\d{1,2}:\d{2}\s*[AP]M)?\s*$/u.test(plain)) return [];
    return plain
      .replace(/[|\u2500\u2501\u2502\u250c\u2510\u2514\u2518\u251c\u2524\u252c\u2534\u253c\u2550\u2026\u258e]/g, ' ')
      .split(/\s+/)
      .flatMap((token) => token.split(/(?<=[\p{L}\p{N}]-)(?=[\p{L}\p{N}])/u))
      .filter(Boolean);
  }
  // The app and CTM wrap the SAME paragraph at DIFFERENT columns at the same width, so a token that straddles a wrap
  // boundary differs on the two sides even though every character is identical — the app and the transcript
  // split the same boundary token into different fragments. `cutWordsOf` is layout-independent but not
  // wrap-independent. Arm 2 of the row comparison: a row counts
  // as shown when its whitespace-free text (after `stripForCompare`) is at least WTC_MIN_FRAGMENT characters long and
  // occurs, in order, in the whitespace-free concatenation of the window's rows. WTC_MIN_FRAGMENT is a GUARD, not a
  // tuning knob: a needle of 1-7 characters (`ok`, `│`, `""`) would be "found" inside unrelated longer text by
  // coincidence, so such a row always falls back to the word test (arm 1). The ONE implementation of arm 2: the
  // reader's comparison (wordCut / firstUnshown / verifyWindow) and the seam-replay corpus metric (bin/seam-replay.js)
  // both call this function.
  const WTC_MIN_FRAGMENT = 8;
  function shownByText(row, windowRows) {
    const needle = stripForCompare(row).replace(/\s+/g, '');
    if (needle.length < WTC_MIN_FRAGMENT) return false;
    let hay = '';
    for (const r of windowRows || []) hay += stripForCompare(r).replace(/\s+/g, '');
    return hay.includes(needle);
  }
  // Claude's own LIVE chrome, one pattern per row shape OBSERVED in a real capture
  // (each has a fixture row in tests/history-painted-rows.test.js). Live side ONLY: a matching live row contributes no words to
  // the join's need set. It is never applied to transcript rows -- a transcript row's evidence comes from its server `kind`
  // and a prose row such as "Updated 2 tests" must keep owing its words there.
  // Claude draws U+23FA "⏺" on macOS but U+25CF "●" on
  // every other platform (Claude Code 2.1.317 `P()==="macos"?"⏺":"●"`), and one hub page shows sessions from both -- so the
  // live-side bullet recognisers accept both glyphs, with each alternation's following-word list unchanged (a bare "●" is never chrome).
  const LIVE_CHROME = /^\s*(?:⎿|✻\s|─{4,}|·\s*task notification|[⏺●]\s+(?:MCP task\b|Background command\b|Called\b|Ran\b|Searched\b|Listed\b|Read\b.*\(\d+ lines\)|Edited\b|Wrote\b)|(?:Ran|Searched for|Listed|Called|Read|Fetched|Wrote|Added|Updated)\b[^|]*\b\d|Referenced file\b|Skills restored\b|Compacted\b)/u;
  function isLiveChrome(row) { return LIVE_CHROME.test(stripForCompare(row)); }
  // Codex's PINNED PROMPT HEADER, the one presentation-only row the TUI draws at the very top of the
  // transcript view when the user's prompt itself has scrolled above the viewport -- `› ` (U+203A, a space) then that prompt,
  // whitespace-collapsed and truncated with `…` (codex-rs/tui/src/transcript_view/prompt_header.rs: "The header is never transcript
  // content, so copying, searching and exporting stay exact"; the TUI pins exactly one row, at the top, and only then). CTM's
  // recorder infers pins from motion and can report `ref.pinned` 0 on such a screen, so the client's slice keeps the row and the
  // join would take it for the live screen's first CONTENT row: it then owes the prompt's words, its coverage walk lands on the
  // transcript's own prompt row, and the loss guard refuses over every row the screen between them never drew (a field case:
  // no loss, just rows drawn twice). Live row 0 matching this shape is therefore treated as a BLANK row --
  // index 0 only, live side only, transcript rows untouched -- and a wordless row can never hide content. Only U+203A marks
  // the header: Claude draws `❯`, so a Claude screen is unaffected, and every other row beginning `› ` keeps its words.
  const CODEX_PROMPT_HEADER = /^› /u;
  // Where the live screen's rows begin in the transcript, by WORDS: T = stripped transcript rows, firstT = the twin's
  // transcript index (the live screen's row `liveRow`), liveTop = the stripped live rows [0, liveRow). N = the multiset of the live
  // rows' cut words; walking up from firstT - 1, r0 is the first row whose words (with everything below it) cover N. A row between
  // r0 and firstT that keeps an unassigned word holds content the live screen does not show: null (the loss guard). A row r0
  // that keeps one starts the live screen inside itself: { cut: r0 + 1, straddle: true }. -> { cut, straddle } | null.
  // An optional `why` object records WHICH refusal it was (`nowords`, `cover`, `loss` + `at`); it
  // never changes the answer, and is left untouched on success.
  // `tw` / `lw` are the OPTIONAL per-row word arrays of the transcript and of the live
  // rows -- the transcript side is `[]` for a non-evidence row (a `tool`/`chrome`/`blank` row contributes no words and owes none),
  // the live side is `[]` for a transparent row (content the transcript window does not hold). Both default to `cutWordsOf`
  // per row, so an older caller (and every direct test) keeps today's answer.
  function wordCut(T, firstT, liveTop, why, tw, lw) {
    const TW = tw || T.map(cutWordsOf);
    const LV = lw || liveTop.map(cutWordsOf);
    const need = new Map();
    for (const words of LV) for (const word of words) need.set(word, (need.get(word) || 0) + 1);
    if (!need.size) { if (why) why.rule = 'nowords'; return null; }
    const low = Math.max(0, firstT - 4 * liveTop.length - 8);
    const held = new Map();
    let r0 = -1;
    for (let r = firstT - 1; r >= low && r0 < 0; r -= 1) {
      for (const word of TW[r] || []) held.set(word, (held.get(word) || 0) + 1);
      let covered = true;
      for (const [word, n] of need) if ((held.get(word) || 0) < n) { covered = false; break; }
      if (covered) r0 = r;
    }
    if (r0 < 0) { if (why) why.rule = 'cover'; return null; }
    const rem = new Map(need);
    let straddle = false;
    for (let r = firstT - 1; r >= r0; r -= 1) {
      let unassigned = false;
      for (const word of TW[r] || []) { const left = rem.get(word) || 0; if (left > 0) rem.set(word, left - 1); else unassigned = true; }
      if (!unassigned) continue;
      // A row the word multiset calls unassigned is NOT a loss when
      // its own text is on the live screen, wrapped at other columns (`shownByText(T[r], liveTop)`, arm 2).
      if (shownByText(T[r], liveTop)) continue;
      if (r === r0) straddle = true;
      else { if (why) { why.rule = 'loss'; why.at = r; } return null; } // a row between r0 and firstT holds words the live screen does not draw: cutting would lose them
    }
    return { cut: straddle ? r0 + 1 : r0, straddle };
  }
  // The join at the transcript's END when no twin exists: the shortest live prefix whose words
  // account for every transcript row from the cut to the end (wordCut's loss guard) -> { cut, straddle, k } | null.
  // On a SHORT session the live screen opens with Claude's OWN chrome -- logo rows, the version, the model, the cwd,
  // the auto-mode notice -- which the transcript never holds. A prefix that always starts at live row 0 carries those foreign
  // words into every `need` set, so coverage could never succeed and the join fell to none/no-twin. The prefix starts at the first
  // KNOWN live row instead: one with words, all of them among the words of the same transcript window wordCut scans (built once
  // here). Rows above it are chrome the transcript cannot hold and are not part of the need set; no known row at all -> null.
  // `k` still counts from the live TOP (the index after the last consumed live row), so findJoin's `run` keeps its meaning; with a
  // known live row 0 this is exactly s = 0.
  // An optional `why` object records WHICH refusal it was -- `noknown` (no known live row), `loss`
  // (the FIRST prefix wordCut refused at the loss guard, with `at` its transcript row) or `cover` (every prefix failed coverage); the
  // answer is unchanged and `why` is left untouched on success.
  // `lw` is the live rows' per-row word array under the TRANSPARENCY rule (a row not
  // entirely inside the transcript window's evidence words is `[]`), so "the first known live row" is simply the first row with
  // words; `tw` is the transcript's per-row EVIDENCE word array (a non-evidence row is `[]` and its words are never owed).
  function tailWordCut(T, live, why, tw, lw) {
    const TW = tw || T.map(cutWordsOf);
    const LW = lw || live.map(cutWordsOf);
    const tailWords = new Set();
    for (let i = Math.max(0, T.length - (4 * live.length + 8)); i < T.length; i += 1) for (const word of TW[i] || []) tailWords.add(word);
    let s = -1;
    for (let i = 0; i < live.length && s < 0; i += 1) {
      const words = LW[i] || [];
      if (words.length && words.every((word) => tailWords.has(word))) s = i;
    }
    if (s < 0) { if (why) why.rule = 'noknown'; return null; }
    let loss = null; // the first prefix wordCut refused at the loss guard: its transcript row (`at`); null until one is seen
    for (let k = s + 1; k <= live.length; k += 1) {
      if (!live[k - 1].trim()) continue;
      const call = {}; // A fresh record per call, so only THIS prefix's refusal is read
      const w = wordCut(T, T.length, live.slice(s, k), call, TW, LW.slice(s, k));
      if (w) return { cut: w.cut, straddle: w.straddle, k };
      if (loss === null && call.rule === 'loss') loss = call.at;
    }
    if (why) { if (loss === null) why.rule = 'cover'; else { why.rule = 'loss'; why.at = loss; } }
    return null;
  }
  // Every qualifying run of RUN_ROWS rows: key -> [start positions], and the key at each start (null when it does not qualify).
  function runKeys(rows) {
    const keys = new Map();
    const at = new Array(rows.length).fill(null);
    for (let i = 0; i + RUN_ROWS <= rows.length; i += 1) {
      let nonBlank = 0;
      let chars = 0;
      for (let j = 0; j < RUN_ROWS; j += 1) { const len = rows[i + j].trim().length; if (len) nonBlank += 1; chars += len; }
      if (nonBlank < RUN_NONBLANK || chars < RUN_MIN_CHARS) continue;
      const key = rows.slice(i, i + RUN_ROWS).join('\n');
      at[i] = key;
      const list = keys.get(key);
      if (list) list.push(i); else keys.set(key, [i]);
    }
    return { keys, at };
  }
  // findJoin -- the join of a page 0 body against the terminal.
  //   transcriptRows : string[]   the known transcript rows, oldest first (page 0's raw tail, as today)
  //   transcriptKinds: string[]   OPTIONAL 1:1 with transcriptRows; undefined from an older host = every row is evidence
  //   painted        : { from, rows }  resident painted rows contiguous up to `top - 1` (the draw start already applied)
  //   liveRows       : string[]   the live CONTENT rows (pinned excluded); liveRows[0] is document row `top`
  //   appBelow       : number     OPTIONAL rows the APP holds below its screen (lib/painted-row-recorder.js state().below);
  //                               0 or absent = an app at rest or an older host, and exactly today's rule
  //   -> { kind: 'proven',  by: 'twin'|'words', cut, index, run, verified: true,  hidden, below }
  // Evidence: E = { i : kinds[i] in {'text','prompt'} }. Only an E row is a twin member and only an E row owes coverage; a
  // `tool`/`chrome`/`blank` row contributes no words and is transparent. On the live side a row whose words are not all in the
  // transcript window's evidence words (the terminal's own chrome, anything the transcript does not hold) is transparent too --
  // The "first known live row" rule generalised from the prefix to every row. `transcriptKinds === undefined` is an older host and
  // is exactly today's rule: every row is evidence.
  // Verification: a candidate cut `c` is proven only when every E row at or below it has all its cut words in the terminal's
  // word set (the rows that redraw it: all live rows, plus the painted rows at or past a painted twin). A twin that fails
  // verification is discarded and the next candidate is tried; nothing is hidden by a failed verification.
  // Window verification: a fullscreen app the user scrolled UP shows a screen in the middle of
  // the transcript, so the transcript tail below the screen is held by the APP, not lost -- but only up to the count the
  // recorder measured (`appBelow = max(0, hi - top)`) and only while the live screen lies inside the window. Let `i` be the
  // first E row >= cut holding a word the terminal does not show (today's loop). With no such row the cut is proven exactly as
  // today (`below: 0`). Otherwise it is proven only when appBelow > 0, i > cut (a non-empty window), T.length - i <= appBelow (the
  // unshown tail is what the app holds below), and every word of every known live row in LW lies in the evidence words of T[cut, i)
  // (the screen is inside the window -- a count alone lets a coincidental twin near the end through). The proof carries
  // `below: T.length - i`; every other record carries `below: 0`. With appBelow 0 or absent this is today's rule byte for byte.
  // No time proof: no `notAfter`, no fence, no `by: 'time'`. A refusal stays a `none` and the divider keeps warning.
  // Honest labels: `verified` and `hidden` (rows cut) travel on every record, so a beacon can never show `proven` next to a
  // duplicate without that being a bug.
  // The join is the bottom-most twin inside the painted rows (the transcript keeps authority over every row it holds), then
  // the live twins top-down; the first VERIFIED one wins. With no verified twin the live words still join the transcript's END
  // (tailWordCut); only then is the landing a `none`. A twin is a run of RUN_ROWS rows occurring exactly once in P and once in T,
  // all of whose transcript rows are evidence; the twins must be in the same order on both sides or there is no proof.
  function findJoin({ transcriptRows, transcriptKinds, painted, liveRows, appBelow = 0 } = {}) {
    const T = (transcriptRows || []).map(stripForCompare);
    const kinds = Array.isArray(transcriptKinds) ? transcriptKinds : null;
    const isE = (i) => !kinds || kinds[i] === 'text' || kinds[i] === 'prompt'; // An older host sends no kinds at all
    const TW = T.map((row, i) => (isE(i) ? cutWordsOf(row) : [])); // A non-evidence row has no words and owes none
    const paintedRows = ((painted && painted.rows) || []).map(stripForCompare);
    const from = painted ? Number(painted.from) || 0 : 0;
    const live = (liveRows || []).map(stripForCompare);
    if (live.length && CODEX_PROMPT_HEADER.test(live[0])) live[0] = ''; // Codex's pinned prompt header is presentation-only, never content
    const P = paintedRows.concat(live);
    const top = from + paintedRows.length;
    const allowance = Number.isSafeInteger(appBelow) && appBelow > 0 ? appBelow : 0; // Only a positive measured count opens the window
    const none = (reason) => ({ kind: 'none', cut: T.length, reason, verified: false, hidden: 0, below: 0 });
    const proved = (result, cut, below = 0) => Object.assign(result, { verified: true, hidden: T.length - cut, below: Number.isSafeInteger(below) && below > 0 ? below : 0 });
    // Live transparency: W is the word set of the transcript WINDOW's evidence rows. A live row that is not entirely inside W
    // (the terminal's own chrome, a row the transcript does not hold, a row with no words at all) contributes nothing to any `need`
    // set: the transcript cannot be asked to account for what it never wrote.
    const winFrom = Math.max(0, T.length - (4 * live.length + 8));
    const W = new Set();
    for (let i = winFrom; i < T.length; i += 1) for (const word of TW[i]) W.add(word);
    const LW = live.map((row) => {
      if (isLiveChrome(row)) return []; // Claude's own live chrome owes no words, whatever the transcript happens to hold
      const words = cutWordsOf(row);
      return (words.length && words.every((word) => W.has(word))) ? words : [];
    });
    // What the terminal SHOWS -- every word of every live row, raw (LW is the join's own need set, a subset of this).
    const liveTerminal = () => { const set = new Set(); for (const row of live) for (const word of cutWordsOf(row)) set.add(word); return set; };
    // The window between the cut and the first evidence row the terminal does not fully show. `i` = that row, or none.
    const firstUnshown = (cut, terminal, terminalRows) => {
      const rows = terminalRows || live;
      for (let i = Math.max(0, cut); i < T.length; i += 1) {
        let missing = false;
        for (const word of TW[i]) if (!terminal.has(word)) { missing = true; break; }
        // A row with a missing word is still SHOWN when its text is in the window's rows, wrapped
        // at other columns (arm 2). `terminalRows` defaults to the live rows, so every older caller is unchanged.
        if (missing && !shownByText(T[i], rows)) return i;
      }
      return -1;
    };
    // Every word of every known live row (LW) lies in the evidence words of T[cut, i) -- the screen is inside the window.
    const liveInside = (cut, i) => {
      const words = new Set();
      for (let k = Math.max(0, cut); k < i; k += 1) for (const word of TW[k]) words.add(word);
      for (const list of LW) for (const word of list) if (!words.has(word)) return false;
      return true;
    };
    // `{ ok: true, below: 0 }` = today's rule (nothing unshown below the cut). Otherwise the app's measured allowance
    // must cover the unshown tail and the live screen must lie inside the window.
    const verifyWindow = (cut, terminal, terminalRows) => {
      const i = firstUnshown(cut, terminal, terminalRows);
      if (i < 0) return { ok: true, below: 0 };
      const below = T.length - i;
      const ok = allowance > 0 && i > cut && below <= allowance && liveInside(cut, i);
      return { ok, below };
    };
    const t = runKeys(T);
    const p = runKeys(P);
    // A transcript run qualifies only when all RUN_ROWS rows of it are evidence (a run through a tool row is no proof).
    const tKeys = new Map();
    for (let i = 0; i + RUN_ROWS <= T.length; i += 1) {
      if (!t.at[i]) continue;
      let allEvidence = true;
      for (let j = 0; j < RUN_ROWS; j += 1) if (!isE(i + j)) { allEvidence = false; break; }
      if (!allEvidence) continue;
      const list = tKeys.get(t.at[i]);
      if (list) list.push(i); else tKeys.set(t.at[i], [i]);
    }
    const twins = [];
    for (let i = 0; i < P.length; i += 1) {
      const key = p.at[i];
      if (!key || p.keys.get(key).length !== 1) continue;
      const inT = tKeys.get(key);
      if (!inT || inT.length !== 1) continue;
      twins.push({ p: i, t: inT[0] });
    }
    if (twins.length) for (let i = 1; i < twins.length; i += 1) if (twins[i].t <= twins[i - 1].t) return none('crossed');
    // Order: the painted twins bottom-most first, then the live twins top-down. The FIRST VERIFIED candidate is the answer.
    const order = [];
    for (let i = twins.length - 1; i >= 0; i -= 1) if (twins[i].p < paintedRows.length) order.push(twins[i]);
    for (let i = 0; i < twins.length; i += 1) if (twins[i].p >= paintedRows.length) order.push(twins[i]);
    let held = null; // lazily built: the word multiset of the transcript's evidence rows, for the divider's repeat/extra labelling
    for (const twin of order) {
      let run = RUN_ROWS;
      while (twin.p + run < P.length && twin.t + run < T.length && P[twin.p + run] === T[twin.t + run]) run += 1;
      if (twin.p < paintedRows.length) {
        // A painted twin: the terminal redraws the painted rows from the twin on, then every live row.
        const terminal = new Set();
        for (let i = twin.p; i < P.length; i += 1) for (const word of cutWordsOf(P[i])) terminal.add(word);
        const v = verifyWindow(twin.t, terminal, P.slice(twin.p).concat(live)); // A twin the terminal does not fully redraw proves nothing, unless the app holds the rest below -- the window ROWS are the painted rows from the twin on, then every live row (row-join.js:277-280); the rules pass them through so a wrap-split row counts as shown
        if (!v.ok) continue;
        return proved({ kind: 'proven', by: 'twin', cut: twin.t, index: from + twin.p, run }, twin.t, v.below);
      }
      const liveRow = twin.p - paintedRows.length;
      const terminal = liveTerminal();
      let candidate = null;
      // The live rows above the twin with the transcript rows they redraw. By exact row the two sides only meet when the
      // terminal drew them the same way; BY WORDS they meet whenever the whole of the transcript row above is on the live screen (a
      // table CTM drew column by column, a paragraph Claude wrapped elsewhere). A proof cuts where the live screen's words begin;
      // a partial first row is one honestly labelled overlap row; a transcript row the live screen does not cover is no proof at all.
      if (liveRow > 0) {
        const wc = wordCut(T, twin.t, live.slice(0, liveRow), null, TW, LW.slice(0, liveRow));
        if (wc && !wc.straddle) candidate = { kind: 'proven', by: 'words', cut: wc.cut, index: top, run };
        else if (wc && wc.straddle) candidate = { kind: 'overlap', by: 'words', cut: wc.cut, liveRow, overlap: 1, repeat: 1, extra: 0, run };
      }
      if (!candidate) {
        // The non-blank live rows above the join: `repeat` of them are rows the transcript also holds, `extra` are not in it (overlap = repeat + extra).
        // "Holds" is the WORD multiset of the transcript's EVIDENCE rows, so a table the terminal drew column-aligned or a
        // paragraph it wrapped elsewhere still repeats the transcript's own row (the divider must not claim a row is "not in
        // the transcript" when its words are there). Only the divider's wording uses this; it never decides the join.
        if (!held) {
          held = new Map();
          for (const words of TW) for (const word of words) held.set(word, (held.get(word) || 0) + 1);
        }
        let repeat = 0;
        let extra = 0;
        for (let r = 0; r < liveRow; r += 1) {
          if (!live[r].trim()) continue;
          const need = new Map();
          for (const word of cutWordsOf(live[r])) need.set(word, (need.get(word) || 0) + 1);
          let inTranscript = true;
          for (const [word, n] of need) if ((held.get(word) || 0) < n) { inTranscript = false; break; }
          if (inTranscript) repeat += 1; else extra += 1;
        }
        const overlap = repeat + extra;
        candidate = overlap
          ? { kind: 'overlap', cut: twin.t, liveRow, overlap, repeat, extra, run }
          : { kind: 'proven', by: 'twin', cut: twin.t, index: top + liveRow, run };
      }
      const v = verifyWindow(candidate.cut, terminal); // The next candidate is tried; nothing is hidden by a refusal
      if (!v.ok) continue;
      return proved(candidate, candidate.cut, v.below);
    }
    // No verified twin: the live words still join the transcript's END. Its loss guard is verification by
    // construction; verify is called anyway and a refusal falls through to the same `none`.
    const why = {};
    const tail = tailWordCut(T, live, why, TW, LW);
    if (tail) {
      const terminal = liveTerminal();
      const v = verifyWindow(tail.cut, terminal);
      if (v.ok) {
        return tail.straddle
          ? proved({ kind: 'overlap', by: 'words', cut: tail.cut, liveRow: 0, overlap: 1, repeat: 1, extra: 0, run: tail.k }, tail.cut, v.below)
          : proved({ kind: 'proven', by: 'words', cut: tail.cut, index: top, run: tail.k }, tail.cut, v.below);
      }
    }
    // A twin that existed but verified nowhere makes the landing `unverified`; with no twin at all the word cut's own
    // refusal (`noknown` / `cover` / `loss`) is the reason, and `no-twin` is what is left when it refused without naming one.
    return none(twins.length ? 'unverified' : (why.rule || 'no-twin'));
  }

  // How many painted rows above `top` the anchor may search.
  // The seam-replay window (bin/seam-replay.js:26): a live proof drops at most one screenful of painted rows before the anchor row.
  const ANCHOR_SEARCH_ROWS = 400;
  // anchorPaintedTail -- after a proof on the LIVE screen (findJoin returned kind 'proven' with index >= top), the painted rows to
  // KEEP between the transcript and the screen. Today joinSeamPage clamps the painted join to `top`, so every painted row is
  // discarded; that is only right when the transcript's re-draw shows what those rows showed. Claude's fullscreen screen does not
  // match the re-draw -- it expands tool calls and draws narration where the transcript holds ONE `Ran N shell commands` summary
  // row -- so the painted rows are the only record of what the user saw, and the anchor is the ONE painted row that equals, exactly
  // and uniquely, the last transcript EVIDENCE row above the cut (patience diff's unique-line rule). Every transcript row
  // between that row `a` and the cut is tool/chrome/blank by construction, so keeping the painted rows back to it hides no
  // transcript evidence.
  //   transcriptRows : string[]  T, as passed to findJoin (raw; compared with stripForCompare)
  //   transcriptKinds: string[]  OPTIONAL 1:1 with T; undefined (an older host) refuses 'no-evidence'
  //   cut            : number    findJoin's cut (0 <= cut <= T.length)
  //   painted        : { from, rows }  resident painted rows [from, top); an entry may be undefined (not resident)
  //   top            : number    store top (live row 0's document index)
  //   breaks         : {at}[]    OPTIONAL store breaks
  // -> { ok: true, cut, join, anchored, anchorRow } | { ok: false, why: 'no-evidence'|'short'|'t-not-unique'|'p-absent'|'p-not-unique'|'holes'|'break'|'dup' }
  // On success cut = a + 1 (the transcript shows [0, a]), join = p + 1 (a document index), anchored = top - join, anchorRow = a.
  // Pure: no I/O, no store access, no clock -- joinSeamPage gathers the inputs above.
  function anchorPaintedTail({ transcriptRows, transcriptKinds, cut, painted, top, breaks = [] } = {}) {
    const refuse = (why) => ({ ok: false, why });
    const T = (transcriptRows || []).map(stripForCompare);
    const kinds = Array.isArray(transcriptKinds) ? transcriptKinds : null;
    const hi = Number.isSafeInteger(top) ? top : 0;
    // With no kinds (an older host), or no evidence row above the cut, there is no anchor row to name.
    if (!kinds || !Number.isSafeInteger(cut) || cut <= 0 || cut > T.length) return refuse('no-evidence');
    let a = -1;
    for (let i = cut - 1; i >= 0 && a < 0; i -= 1) if (kinds[i] === 'text' || kinds[i] === 'prompt') a = i;
    if (a < 0) return refuse('no-evidence');
    const anchorRow = T[a];
    if (anchorRow.trim().length < RUN_MIN_CHARS) return refuse('short'); // As strong as one twin run's character floor
    let seen = 0;
    for (const row of T) if (row === anchorRow) seen += 1;
    if (seen !== 1) return refuse('t-not-unique'); // The uniqueness half of patience diff, transcript side
    // The resident painted rows [from, top) -- `from` is joinSeamPage's sLo, already clear of the store's floor and its holes.
    const rows = (painted && painted.rows) || [];
    const lo = painted && Number.isSafeInteger(painted.from) ? painted.from : 0;
    let p = -1;
    let hits = 0;
    let holes = false;
    for (let k = 0; k < rows.length; k += 1) {
      const index = lo + k;
      if (index < 0 || index >= hi) continue;
      if (rows[k] === undefined) { holes = true; continue; } // not resident is not the same fact as "the row is not there"
      if (stripForCompare(rows[k]) !== anchorRow) continue;
      hits += 1;
      p = index;
    }
    if (!hits) return refuse(holes ? 'holes' : 'p-absent');
    if (hits > 1) return refuse('p-not-unique'); // Exactly one painted copy, or no anchor
    for (const b of breaks) if (b && Number.isSafeInteger(b.at) && p < b.at && b.at <= hi - 1) return refuse('break'); // The rows on either side were never proven to be one stretch
    // No painted row the anchor keeps may equal a DIFFERENT transcript evidence row of anchor strength -- the reader would draw it twice.
    const evidence = [];
    for (let i = 0; i < T.length; i += 1) if (i !== a && (kinds[i] === 'text' || kinds[i] === 'prompt') && T[i].trim().length >= RUN_MIN_CHARS) evidence.push(T[i]);
    for (let k = 0; k < rows.length; k += 1) {
      const index = lo + k;
      if (index <= p || index >= hi || rows[k] === undefined) continue;
      const row = stripForCompare(rows[k]);
      for (const other of evidence) if (row === other) return refuse('dup');
    }
    return { ok: true, cut: a + 1, join: p + 1, anchored: hi - (p + 1), anchorRow: a };
  }

  // The longest chain of candidates strictly increasing in both pA and pB (candidates arrive ordered by pA): patience sorting on pB, O(k log k).
  function longestChain(cands) {
    const tails = []; // tails[len - 1] = index of the candidate that ends the best chain of that length
    const prev = new Array(cands.length).fill(-1);
    for (let i = 0; i < cands.length; i += 1) {
      let lo = 0; let hi = tails.length;
      while (lo < hi) { const mid = (lo + hi) >> 1; if (cands[tails[mid]].pB < cands[i].pB) lo = mid + 1; else hi = mid; }
      if (lo > 0) prev[i] = tails[lo - 1];
      tails[lo] = i;
    }
    const chain = [];
    for (let i = tails.length ? tails[tails.length - 1] : -1; i >= 0; i = prev[i]) chain.push(cands[i]);
    return chain.reverse();
  }

  // Maximal runs of non-blank rows (paragraphs) with the words of each joined by single spaces: [{ at, len, key }].
  function paragraphsOf(rows) {
    const out = [];
    for (let i = 0; i < rows.length;) {
      if (!rows[i].trim()) { i += 1; continue; }
      let j = i;
      while (j < rows.length && rows[j].trim()) j += 1;
      out.push({ at: i, len: j - i, key: rows.slice(i, j).map((row) => row.trim()).join(' ').replace(/\s+/g, ' ') });
      i = j;
    }
    return out;
  }

  // The anchors that prove two lists of rows (A older, B newer) are one document: a run of RUN_ROWS rows that occurs exactly once in A and
  // once in B, extended backward and forward while the rows stay equal (never into the neighbouring anchor); the anchors form the longest
  // chain increasing in both lists (crossed anchors are dropped). `paragraph`: for lists painted at DIFFERENT widths: a maximal run of
  // non-blank rows anchors when its words (rows joined by single spaces) are PARAGRAPH_KEY_MIN_CHARS or more and occur exactly once on
  // each side; positions are the paragraphs' first rows and the run is the shorter paragraph's row count.
  // A, B: string[]. -> { anchors: [{ pA, pB, run }] ordered by pB, shift: pA - pB of the first anchor | null, runTotal: sum of the runs }.
  function anchorChain(A, B, { paragraph = false } = {}) {
    const a = (A || []).map(stripForCompare);
    const b = (B || []).map(stripForCompare);
    const done = (anchors) => ({ anchors, shift: anchors.length ? anchors[0].pA - anchors[0].pB : null, runTotal: anchors.reduce((sum, x) => sum + x.run, 0) });
    if (paragraph) {
      const pa = paragraphsOf(a); const pb = paragraphsOf(b);
      const count = (list) => { const m = new Map(); for (const p of list) m.set(p.key, (m.get(p.key) || 0) + 1); return m; };
      const ca = count(pa); const cb = count(pb);
      const byKey = new Map(pb.filter((p) => p.key.length >= PARAGRAPH_KEY_MIN_CHARS && cb.get(p.key) === 1).map((p) => [p.key, p]));
      const cands = [];
      for (const p of pa) {
        const q = p.key.length >= PARAGRAPH_KEY_MIN_CHARS && ca.get(p.key) === 1 ? byKey.get(p.key) : null;
        if (q) cands.push({ pA: p.at, pB: q.at, run: Math.min(p.len, q.len) });
      }
      return done(longestChain(cands));
    }
    const ka = runKeys(a); const kb = runKeys(b);
    const cands = [];
    for (let i = 0; i < a.length; i += 1) {
      const key = ka.at[i];
      if (!key || ka.keys.get(key).length !== 1) continue;
      const inB = kb.keys.get(key);
      if (inB && inB.length === 1) cands.push({ pA: i, pB: inB[0] });
    }
    const chain = longestChain(cands);
    const anchors = [];
    for (let k = 0; k < chain.length; k += 1) {
      let { pA, pB } = chain[k];
      const last = anchors[anchors.length - 1];
      const nextA = k + 1 < chain.length ? chain[k + 1].pA : a.length;
      const nextB = k + 1 < chain.length ? chain[k + 1].pB : b.length;
      if (last && pA - pB === last.pA - last.pB && pA <= last.pA + last.run) {   // touches or overlaps the run before it on the same diagonal: one run
        last.run = Math.max(last.run, pA + RUN_ROWS - last.pA);
        while (last.pA + last.run < nextA && last.pB + last.run < nextB && a[last.pA + last.run] === b[last.pB + last.run]) last.run += 1;
        continue;
      }
      let run = RUN_ROWS;
      const minA = last ? last.pA + last.run : 0; const minB = last ? last.pB + last.run : 0;
      while (pA > minA && pB > minB && a[pA - 1] === b[pB - 1]) { pA -= 1; pB -= 1; run += 1; }
      while (pA + run < nextA && pB + run < nextB && a[pA + run] === b[pB + run]) run += 1;
      anchors.push({ pA, pB, run });
    }
    return done(anchors);
  }

  // What an UNPROVEN seam landing shows, recorded (never acted on) so the inversions can be read
  // from the field. `dup` counts the live rows the transcript window already holds -- rows the reader draws twice -- and `blk` names the
  // KINDS of transcript rows the live screen does not hold, in tail order. The window is tailWordCut's own (`4 * live.length + 8` rows),
  // so `dup` says what the join already looked at; a row counts only with 2+ cut words (a one-word row twins by accident). Text never
  // leaves this function: only a count and at most three class names.
  function diagClass(row) {
    if (/^\s*Ran \d+ (shell|bash) commands?/.test(row)) return 'toolrun';
    if (/task notification/.test(row)) return 'tasknote';
    if (/MCP tool|^\s*\S\s+[\w-]+: [\w-]+/.test(row)) return 'mcp';
    if (/Compacted/.test(row)) return 'compact';
    return 'other';
  }
  // transcriptRows: the known transcript rows (tail.rows, oldest first). liveRows: the live content rows. -> { dup, blk, why, lossAt, lossCls }.
  // The same inputs are handed to tailWordCut with a fresh `why`, so the landing also says WHY the word join at the end of the
  // transcript refused -- `why` is `cut` when it did not (the `none` came from another findJoin path), and otherwise the rule it
  // refused by; `lossAt` counts rows from the transcript END to the refusing row (the last row is 1) and `lossCls` names that row's
  // kind, both only for `loss`.
  // `transcriptKinds` (optional, 1:1) makes `blk` name only the NON-evidence rows the
  // live screen does not hold -- with provenance a `tool`/`chrome`/`blank` row is transparent for the join, so it is the row class
  // worth reading in the beacon. Undefined (an older host) is unchanged: every tail row can name a class. The refusal record is
  // tailWordCut's own, called with the same evidence/transparency words findJoin uses.
  function landingDiag(transcriptRows, liveRows, transcriptKinds) {
    const T = (transcriptRows || []).map(stripForCompare);
    const live = (liveRows || []).map(stripForCompare);
    if (live.length && CODEX_PROMPT_HEADER.test(live[0])) live[0] = ''; // The same header row is no `dup` and no known row
    const kinds = Array.isArray(transcriptKinds) ? transcriptKinds : null;
    const isE = (i) => !kinds || kinds[i] === 'text' || kinds[i] === 'prompt';
    const TW = T.map((row, i) => (isE(i) ? cutWordsOf(row) : []));
    const tw = new Set();
    for (let i = Math.max(0, T.length - (4 * live.length + 8)); i < T.length; i += 1) for (const word of TW[i]) tw.add(word);
    let dup = 0;
    for (const row of live) {
      if (isLiveChrome(row)) continue; // A chrome row is never a row the transcript "already holds"
      const words = cutWordsOf(row);
      if (words.length >= 2 && words.every((word) => tw.has(word))) dup += 1;
    }
    const LW = live.map((row) => {
      if (isLiveChrome(row)) return []; // The same transparency the join applies
      const words = cutWordsOf(row);
      return (words.length && words.every((word) => tw.has(word))) ? words : [];
    });
    const lw = new Set();
    for (const row of live) for (const word of cutWordsOf(row)) lw.add(word);
    const classes = [];
    for (let i = Math.max(0, T.length - 12); i < T.length; i += 1) {
      if (kinds && isE(i)) continue; // With provenance only the non-evidence rows can name a class
      const row = T[i];
      if (!cutWordsOf(row).some((word) => !lw.has(word))) continue; // the live screen holds this row (or it has no words at all)
      const name = diagClass(row);
      if (!classes.includes(name)) classes.push(name);
      if (classes.length === 3) break;
    }
    const why = {};
    const w = tailWordCut(T, live, why, TW, LW); // Recording only -- the same call findJoin makes with no twin
    const loss = why.rule === 'loss' && !w;
    return { dup, blk: classes.join(','), why: w ? 'cut' : why.rule, lossAt: loss ? T.length - why.at : null, lossCls: loss ? diagClass(T[why.at]) : '' };
  }

  return Object.freeze({ RUN_ROWS, RUN_NONBLANK, RUN_MIN_CHARS, PARAGRAPH_KEY_MIN_CHARS, ANCHOR_SEARCH_ROWS, stripForCompare, hashRow, runKeys, findJoin, anchorPaintedTail, anchorChain, cutWordsOf, wordCut, tailWordCut, landingDiag, shownByText, WTC_MIN_FRAGMENT, LIVE_CHROME, isLiveChrome, CODEX_PROMPT_HEADER });
});
