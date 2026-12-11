'use strict';
const S = require('../state');
const crypto = require('crypto');
const CRLF = '\r\n';
const CONTENT_SEAM_TEXT = '↓ live view continues below';
const SEAM_STALE_TEXT = '⟳ history catching up — older rows may be missing · full transcript in Conversation';
const SEAM_NEWER_TRANSCRIPT_MARKER = '⟳ history from';
const SEAM_LINE_PATTERN = /\x1b\[2m── ((?:history re-rendered|↓ live view continues below|⟳ history catching up|⟳ history from)[^\r\n]*?) ──\x1b\[0m/;



// Snapshot segmentation metadata: a content hash of the scrollback section (history + seam,
// never the live viewport) and the byte offset where the viewport-owned region begins. These
// fields describe the snapshot itself rather than a delivery/activation credential.
function snapshotScrollbackFingerprint(text) {
  return crypto.createHash('sha1').update(String(text || '')).digest('hex').slice(0, 16);
}

// Codex rollout-backed snapshot composition (the "seam").
//
// A Codex Term snapshot has one of two ownership modes:
//   live state-sync: [recomposed settled history] + [explicit seam]
//                    followed by an authoritative viewport keyframe;
//   durable/standalone: [recomposed settled history] + [explicit seam]
//                       + [native live viewport].
//
// Ownership is strict:
//   - history is rendered only from durable structured rows;
//   - the live region is either state-sync's grid or Codex's verbatim viewport,
//     never two independently timed copies in the same snapshot.
//
// The live region is never trimmed, replaced, or synthesized. Once settled, a
// conservative content seam may remove a fully matched trailing MESSAGE suffix
// from history; the viewport bytes remain authoritative and byte-identical.

function stripAnsi(text) {
  return String(text == null ? '' : text)
    .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '')
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '');
}

function normalizeLine(line) {
  return stripAnsi(line)
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^[•▸▶◦·*\s]+/, '')
    .trim();
}
function SEAM_NEWER_TRANSCRIPT_TEXT(ageLabelText) {
  return `${SEAM_NEWER_TRANSCRIPT_MARKER} ${ageLabelText} · newer turns in Conversation`;
}
// Swap an existing seam line's text for the newer-transcript truth, same dim styling; no-op absent a seam line.
function markSeamNewerTranscript(data, opts = {}) {
  const text = String(data == null ? '' : data);
  if (!text) return data;
  const match = SEAM_LINE_PATTERN.exec(text);
  if (!match) return data;
  const replacement = `\x1b[2m── ${SEAM_NEWER_TRANSCRIPT_TEXT(S.ageLabel(Number(opts.ageMs) || 0))} ──\x1b[0m`;
  return text.slice(0, match.index) + replacement + text.slice(match.index + match[0].length);
}

function seamText(opts = {}) {
  if (typeof opts.seamText === 'string' && opts.seamText.trim()) return opts.seamText.trim();
  if (opts.stale) return SEAM_STALE_TEXT;
  const cols = Number(opts.cols) || 0;
  const prefix = cols > 0 ? `history re-rendered at ${cols} cols` : 'history re-rendered';
  return `${prefix} · full transcript in Conversation`;
}

function seamLine(opts = {}) {
  if (!opts.seam) return { ansi: '', text: '', present: false };
  const text = seamText(opts);
  return {
    ansi: `\x1b[2m── ${text} ──\x1b[0m${CRLF}`,
    text,
    present: true,
  };
}

function appendSeam(historyAnsi, opts = {}) {
  const hist = historyAnsi
    ? (historyAnsi.endsWith(CRLF) || historyAnsi.endsWith('\n') ? historyAnsi : historyAnsi + CRLF)
    : '';
  const seam = seamLine(opts);
  return {
    data: seam.present ? hist + seam.ansi : hist,
    seam: { present: seam.present, text: seam.text },
  };
}

// Split a serialized blob into physical lines, tolerating \r\n or \n.
function splitLines(text) {
  return String(text == null ? '' : text).split(/\r\n|\n/);
}

function normalizeRenderedText(text) {
  return splitLines(text)
    .map(normalizeLine)
    .filter(Boolean)
    .join(' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function lineStartOffset(text, lineIndex) {
  const target = Math.max(0, Math.floor(Number(lineIndex) || 0));
  if (target === 0) return 0;
  const value = String(text == null ? '' : text);
  const newline = /\r\n|\n/g;
  let count = 0;
  let match;
  while ((match = newline.exec(value))) {
    count++;
    if (count === target) return newline.lastIndex;
  }
  return value.length;
}

function trimHistoryAtViewportSuffix(input = {}) {
  const historyAnsi = String(input.historyAnsi || '');
  const viewportAnsi = String(input.viewportAnsi || '');
  const suppliedSpans = Array.isArray(input.messageSpans) ? input.messageSpans : [];
  const unchanged = (trimSkipReason) => ({ historyAnsi, trimmed: 0, matchedMessages: 0, trimSkipReason });
  if (input.settled !== true) return unchanged('unsettled');
  if (input.contentTrim === false) return unchanged('disabled');
  if (!historyAnsi || !suppliedSpans.length) return unchanged('no-spans');
  if (!viewportAnsi) return unchanged('no-grid');

  const lines = splitLines(historyAnsi);
  const hasTrailingNewline = lines.length > 0 && lines[lines.length - 1] === '';
  const content = hasTrailingNewline ? lines.slice(0, -1) : lines;
  const spans = [];
  let previousEnd = 0;
  for (const raw of suppliedSpans) {
    const startLine = Math.floor(Number(raw?.startLine));
    const endLine = Math.floor(Number(raw?.endLine));
    if (
      !Number.isFinite(startLine)
      || !Number.isFinite(endLine)
      || startLine < previousEnd
      || startLine < 0
      || endLine <= startLine
      || endLine > content.length
    ) {
      return unchanged('span-invalid');
    }
    spans.push({ rowId: raw?.rowId, startLine, endLine });
    previousEnd = endLine;
  }

  const messages = spans.map((span) => normalizeRenderedText(
    content.slice(span.startLine, span.endLine).join(CRLF),
  ));
  if (messages.some((message) => !message)) {
    return unchanged('span-invalid');
  }
  const viewport = normalizeRenderedText(viewportAnsi);
  if (!viewport) return unchanged('no-grid');

  let matchedStart = -1;
  let suffix = '';
  let hasDistinctiveMessage = false;
  for (let start = messages.length - 1; start >= 0; start--) {
    suffix = suffix ? `${messages[start]} ${suffix}` : messages[start];
    if (!viewport.includes(suffix)) break;
    if (messages[start].length >= 40) hasDistinctiveMessage = true;
    if (hasDistinctiveMessage) matchedStart = start;
  }
  if (matchedStart < 0) return unchanged('no-distinctive-match');

  const cutLine = spans[matchedStart].startLine;
  return {
    historyAnsi: historyAnsi.slice(0, lineStartOffset(historyAnsi, cutLine)),
    trimmed: content.length - cutLine,
    matchedMessages: spans.length - matchedStart,
    trimSkipReason: '',
  };
}

// Smallest physical line index >= `from` such that every normalized content line from there to the
// end of `content` appears, in order and contiguously, inside the live grid sample. Returns -1 when
// no such line clears the three-line evidence floor. This is the ownership boundary the seam claims:
// history keeps what the grid cannot repaint, the keyframe owns the rest.
function firstFullyWitnessedLine(content, from, gridLines) {
  const tail = S.normalizedSeamLines(content.slice(from), { edge: 'head', limit: content.length + 1 });
  const live = S.normalizedSeamLines(gridLines, { edge: 'all', limit: 120 });
  if (tail.length < 3 || live.length < 3) return -1;
  const liveJoined = live.map((line) => line.text).join(' ');
  // Suffix lengths (joined with single spaces) let us skip candidates that cannot possibly fit in
  // the live sample without building each string first.
  const suffixLen = new Array(tail.length + 1).fill(0);
  for (let i = tail.length - 1; i >= 0; i--) {
    suffixLen[i] = tail[i].text.length + (i + 1 < tail.length ? 1 + suffixLen[i + 1] : 0);
  }
  for (let i = 0; i <= tail.length - 3; i++) {
    if (suffixLen[i] > liveJoined.length) continue;
    const candidate = tail.slice(i).map((line) => line.text).join(' ');
    if (liveJoined.includes(candidate)) return from + tail[i].index;
  }
  return -1;
}

function trimHistoryAtGridSuffix(input = {}) {
  const historyAnsi = String(input.historyAnsi || '');
  const suppliedSpans = Array.isArray(input.messageSpans) ? input.messageSpans : [];
  const gridLines = Array.isArray(input.gridLines) ? input.gridLines : [];
  const unchanged = (trimSkipReason) => ({
    historyAnsi,
    trimmed: 0,
    matchedMessages: 0,
    anchorRowId: null,
    trimSkipReason,
  });
  if (input.contentTrim === false) return unchanged('disabled');
  if (!historyAnsi) return unchanged('no-spans');
  if (!gridLines.length) return unchanged('no-grid');
  if (!suppliedSpans.length) return unchanged('no-spans');
  if (input.settled === true && input.gridStable === false) return unchanged('grid-unstable');
  if (input.settled !== true) return unchanged('unsettled');

  const lines = splitLines(historyAnsi);
  const hasTrailingNewline = lines.length > 0 && lines[lines.length - 1] === '';
  const content = hasTrailingNewline ? lines.slice(0, -1) : lines;
  const spans = [];
  let previousEnd = 0;
  let invalidSpanSeen = false;
  for (const raw of suppliedSpans) {
    const startLine = Math.floor(Number(raw?.startLine));
    const endLine = Math.floor(Number(raw?.endLine));
    if (!Number.isFinite(startLine) || !Number.isFinite(endLine)
        || startLine < previousEnd || startLine < 0 || endLine <= startLine
        || endLine > content.length) {
      invalidSpanSeen = true;
      continue;
    }
    spans.push({
      rowId: raw?.rowId,
      startLine,
      endLine,
      kind: raw?.kind === 'assistant' ? 'assistant' : (raw?.kind === 'tool' ? 'tool' : 'meta'),
    });
    previousEnd = endLine;
  }
  if (!spans.length) return unchanged(invalidSpanSeen ? 'span-invalid' : 'no-spans');

  let matchedStart = -1;
  let matchedLineOffset = 0;
  for (let start = spans.length - 1; start >= 0; start--) {
    const span = spans[start];
    if (span.kind !== 'assistant') continue;
    const match = S.findDistinctiveSeamMatch(
      content.slice(span.startLine, span.endLine),
      gridLines,
      { minLines: 3, minChars: 40, seedLimit: 60, liveLimit: 120 },
    );
    if (match) {
      matchedStart = start;
      matchedLineOffset = Math.max(0, Math.floor(Number(match.seedStartLine) || 0));
      break;
    }
  }
  if (matchedStart < 0) return unchanged(invalidSpanSeen ? 'span-invalid' : 'no-distinctive-match');

  // Cut where the witness BEGINS, not where its message begins. The matcher's evidence floor is
  // three normalized lines; a span can be far longer than the live grid is tall (a span as tall as
  // the whole grid, which also holds Claude's composer and footer).
  // Snapping back to span.startLine deleted the unwitnessed head from the seed while the keyframe
  // only ever repaints what the grid holds — the history visibly stopped mid-turn at the seam.
  const anchorLine = Math.min(
    spans[matchedStart].endLine,
    spans[matchedStart].startLine + matchedLineOffset,
  );
  // The anchor proves ONE span's tail is on screen; it says nothing about the lines after it.
  // The backward probe can anchor many messages back (far more lines than the grid shows),
  // so the trailing region gets deleted unwitnessed too. Bound the whole removal by the
  // visible sample: advance the cut to the first line from which the ENTIRE remaining tail
  // is contained in the grid. Refusing to trim (duplicate rows, visible and
  // self-correcting) is strictly better than trimming (rows deleted from the only copy on screen).
  const cutLine = firstFullyWitnessedLine(content, anchorLine, gridLines);
  if (cutLine < 0) return unchanged('tail-unwitnessed');
  return {
    historyAnsi: historyAnsi.slice(0, lineStartOffset(historyAnsi, cutLine)),
    trimmed: content.length - cutLine,
    matchedMessages: spans.length - matchedStart,
    anchorRowId: spans[matchedStart].rowId ?? null,
    trimSkipReason: '',
  };
}

// Does this serialized frame NET into the alternate screen buffer? Codex gpt-5.5
// renders its whole TUI in the alt screen, so a mid-turn native viewport begins
// with the alt-screen ENTER (\x1b[?1049h, or the legacy \x1b[?47h / \x1b[?1047h)
// and, unless it later leaves, stays there. Such a frame is home-positioned and
// switches buffers, so it CANNOT be inlined after the main-buffer history —
// doing so flips the browser xterm to the alt buffer and hides the clean
// history + composer (the user sees a stale frame with no input box). Return
// true when the LAST alt-screen toggle is an enter, so the caller drops it.
function viewportEntersAltScreen(text) {
  const s = String(text == null ? '' : text);
  const re = /\x1b\[\?(?:1049|1047|47)([hl])/g;
  let m; let inAlt = false;
  while ((m = re.exec(s))) inAlt = m[1] === 'h';
  return inAlt;
}

// Bound the synthesized history a snapshot carries to its most-RECENT `maxLines` lines. An unbounded
// composed history is re-applied by the CLIENT — a synchronous xterm write + reflow on the main
// thread — on every fingerprint change (new output, rows-flap, width change), which freezes the UI
// for seconds. Keeping only the newest lines makes that apply ~maxLines/total cheaper. The OLDEST scrollback is dropped (it stays in the Conversation view), while the newest rows
// stay adjacent to the seam. A slice that begins mid-SGR gets a leading reset; the trailing newline is preserved so the
// history never merges into the live viewport. Returns { ansi, lineCount, capped }.
function capHistoryAnsiLines(historyAnsi, maxLines, options) {
  const text = String(historyAnsi == null ? '' : historyAnsi);
  const parts = splitLines(text);
  // A trailing newline yields a trailing '' element; it is not a content line.
  const hasTrailingNewline = parts.length > 0 && parts[parts.length - 1] === '';
  const content = hasTrailingNewline ? parts.slice(0, -1) : parts;
  const opts = options && typeof options === 'object' ? options : null;
  const suppliedSpans = opts && Array.isArray(opts.spans)
    ? opts.spans
    : (opts && Array.isArray(opts.messageSpans) ? opts.messageSpans : null);
  const aligned = opts?.enabled !== false
    && opts?.messageAligned !== false
    && Array.isArray(suppliedSpans)
    && suppliedSpans.length > 0;

  // Preserve the original byte-exact line slicer when span metadata is absent
  // or the caller explicitly disables message alignment.
  if (!aligned) {
    if (!(Number(maxLines) > 0) || content.length <= maxLines) {
      return { ansi: text, lineCount: content.length, capped: false };
    }
    const kept = content.slice(-maxLines);
    // Re-join with CRLF, NOT bare '\n'. The browser xterm runs convertEol=false, so a
    // lone LF advances the row without a carriage return — every kept row would start
    // where the previous ended (a progressive right-shift "staircase"), baked into the
    // persisted snapshot and unfixable by reflow/refresh. The renderer emits CRLF; keep it.
    const ansi = '\x1b[0m' + kept.join(CRLF) + (hasTrailingNewline ? CRLF : '');
    return { ansi, lineCount: kept.length, capped: true };
  }

  const spans = [];
  let previousEnd = 0;
  for (const span of suppliedSpans) {
    const normalized = {
      rowId: span?.rowId,
      startLine: Math.max(0, Math.floor(Number(span?.startLine) || 0)),
      endLine: Math.min(content.length, Math.max(0, Math.floor(Number(span?.endLine) || 0))),
      ...(span?.kind ? { kind: span.kind } : {}),
    };
    if (normalized.endLine <= normalized.startLine || normalized.startLine < previousEnd) continue;
    spans.push(normalized);
    previousEnd = normalized.endLine;
  }
  const before = Math.max(0, Math.floor(Number(opts.elidedMessagesBefore) || 0));

  if (!(Number(maxLines) > 0) || (content.length <= maxLines && before === 0)) {
    return {
      ansi: text,
      lineCount: content.length,
      capped: false,
      spans,
      elidedMessages: before,
    };
  }

  const ceiling = Math.max(0, Math.floor(Number(maxLines) || 0));
  const messageBudget = Math.max(0, ceiling - 1);
  let keptStart = spans.length;
  let keptLines = 0;
  for (let i = spans.length - 1; i >= 0; i--) {
    const spanLines = spans[i].endLine - spans[i].startLine;
    if (keptLines + spanLines > messageBudget) break;
    keptLines += spanLines;
    keptStart = i;
  }

  const elidedMessages = before + keptStart;
  const markerText = `… ${elidedMessages} message${elidedMessages === 1 ? '' : 's'} elided (full transcript in Conversation)`;
  const outputLines = ceiling > 0 ? [`\x1b[2m${markerText}\x1b[0m`] : [];
  const adjustedSpans = [];
  for (const span of spans.slice(keptStart)) {
    const startLine = outputLines.length;
    outputLines.push(...content.slice(span.startLine, span.endLine));
    adjustedSpans.push({
      rowId: span.rowId,
      startLine,
      endLine: outputLines.length,
      ...(span.kind ? { kind: span.kind } : {}),
    });
  }
  const ansi = outputLines.length
    ? '\x1b[0m' + outputLines.join(CRLF) + (hasTrailingNewline ? CRLF : '')
    : '';
  return {
    ansi,
    lineCount: outputLines.length,
    capped: true,
    spans: adjustedSpans,
    elidedMessages,
  };
}

// composeCodexHistorySnapshot({ historyAnsi, viewportAnsi, opts })
//   -> { data, trimmed, composed, frameOwnedViewport? }
//
// `data` is the snapshot blob to send to the browser. When historyAnsi is empty
// (no settled rows yet) we pass the native viewport through unchanged — a fresh
// session looks exactly like today. When viewportAnsi is empty (no live region)
// we send history alone.
function composeCodexHistorySnapshot(input = {}) {
  let historyAnsi = String(input.historyAnsi || '');
  const viewportAnsi = String(input.viewportAnsi || '');
  const gridLines = Array.isArray(input.gridLines) ? input.gridLines : [];
  const opts = input.opts || {};
  // durable: this compose feeds a snapshot PERSISTED to file for cold resume, not a
  // live send to a connected client. The interactive transcript pager is kept for
  // live sends (so the user sees the screen they're driving) but must be dropped for
  // durable persistence — else a cold resume restores into a dead pager forever.
  const durable = !!input.durable;

  if (!historyAnsi) {
    // No history section at all — the whole payload is (native) viewport, so there is nothing
    // to fingerprint and no history/viewport split to report.
    return {
      data: viewportAnsi, trimmed: 0, composed: false, snapshotScrollbackFp: '', snapshotViewportOffset: 0,
      trimSkipReason: 'no-spans',
    };
  }
  const gridTrim = trimHistoryAtGridSuffix({
    historyAnsi,
    messageSpans: input.messageSpans || input.spans,
    gridLines,
    settled: input.settled,
    gridStable: input.gridStable,
    contentTrim: input.contentTrim !== false && opts.contentTrim !== false,
  });
  const witnessedFor = (trim) => {
    if (trim.trimmed <= 0 && !gridLines.length) return null;
    return {
      trimmedLines: Math.max(0, Number(trim.trimmed) || 0),
      matchedMessages: Math.max(0, Number(trim.matchedMessages) || 0),
      anchorRowId: trim.anchorRowId ?? null,
    };
  };
  if (!viewportAnsi) {
    historyAnsi = gridTrim.historyAnsi;
    const trimmed = gridTrim.trimmed;
    const seamOpts = trimmed > 0 ? { ...opts, seamText: CONTENT_SEAM_TEXT } : opts;
    const withSeam = appendSeam(historyAnsi, seamOpts);
    // Activation v2 transfers two independently-owned regions in order: durable
    // row history (H), then a full-height state-sync keyframe (L). Reserve L's
    // rows inside H so the keyframe's absolute CUP writes cannot overwrite the
    // most recent history rows or the seam. This is geometry, not text matching.
    const padRows = !durable && opts.frameOwnedViewport
      ? Math.max(0, Math.floor(Number(opts.padRows) || 0))
      : 0;
    const data = padRows > 0 ? withSeam.data + CRLF.repeat(padRows) : withSeam.data;
    return {
      data,
      trimmed,
      composed: true,
      frameOwnedViewport: !!opts.frameOwnedViewport || undefined,
      seam: withSeam.seam,
      paddedRows: padRows || undefined,
      // The scrollback section is exactly withSeam.data; anything after it (padding, or the
      // state-sync keyframe painted by a LATER, separate message) is viewport-owned.
      snapshotScrollbackFp: snapshotScrollbackFingerprint(withSeam.data),
      snapshotViewportOffset: withSeam.data.length,
      witnessed: witnessedFor(gridTrim),
      trimSkipReason: gridTrim.trimSkipReason,
    };
  }
  const entersAltScreen = viewportEntersAltScreen(viewportAnsi);
  const trim = gridLines.length ? gridTrim : trimHistoryAtViewportSuffix({
    historyAnsi, viewportAnsi,
    messageSpans: input.messageSpans || input.spans,
    settled: input.settled,
    contentTrim: input.contentTrim !== false && opts.contentTrim !== false,
  });
  // A durable alt-screen viewport is dropped below, so it cannot own a matched
  // suffix in the persisted snapshot. Keep history complete in that branch.
  const contentTrimmed = durable && entersAltScreen && !gridLines.length
    ? { historyAnsi, trimmed: 0, matchedMessages: 0 }
    : trim;
  historyAnsi = contentTrimmed.historyAnsi;
  const trimmed = contentTrimmed.trimmed;
  const seamOpts = trimmed > 0 ? { ...opts, seamText: CONTENT_SEAM_TEXT } : opts;

  // A native viewport that nets into the ALTERNATE screen buffer (Codex gpt-5.5's
  // full-screen TUI) cannot be inlined after the main-buffer history: its
  // \x1b[?1049h would flip the browser xterm to the alt buffer and hide the clean
  // history + composer. Drop it and serve history-only — the synthesized history
  // already ends with the composer, so the input box stays visible.
  //
  // EXCEPTION: the Codex transcript / backtrack pager is ALSO an alt-screen frame,
  // but it is a legitimate, persistent overlay the user is actively reading and
  // navigating. Dropping it would make every snapshot/reflow serve stale
  // history-only while the live PTY keeps painting the pager → the browser never
  // settles and the session wedges. On a LIVE send, keep it: it is the
  // authoritative live screen. On a DURABLE persist, still drop it (see the
  // `durable` note above) so a cold resume never restores into a dead pager.
  if (entersAltScreen) {
    // Keep the recognized interactive pager on a LIVE send (it's the screen the user
    // is driving); drop transient full-screen frames, and — for durable persistence —
    // the pager too. The detector's normalize pass only runs on the rare alt-screen
    // frame, never on the common main-buffer compose.
    const keepInteractivePager = !durable && S.looksLikeCodexTranscriptPagerSnapshot('codex', viewportAnsi);
    if (!keepInteractivePager) {
      const withSeam = appendSeam(historyAnsi, seamOpts);
      // LIVE send with the alt viewport dropped (claude fullscreen; transient codex alt
      // frames): the composed data ends AT the seam, so the seam + last viewport-worth of
      // history land in the visible viewport — and the next state-sync keyframe CUP-paints
      // the live screen OVER them, silently burying that history tail. Pad a blank viewport
      // (opts.padRows LFs) after the seam so frames paint on the blank region and the whole
      // history + seam stay in scrollback. Durable persists stay unpadded: a STOPPED session
      // viewed cold should show the history tail, not a blank screen waiting for frames.
      const padRows = !durable ? Math.max(0, Math.floor(Number(opts.padRows) || 0)) : 0;
      const data = padRows > 0 ? withSeam.data + CRLF.repeat(padRows) : withSeam.data;
      return {
        data, trimmed, composed: true, droppedAltViewport: true, seam: withSeam.seam, paddedRows: padRows,
        snapshotScrollbackFp: snapshotScrollbackFingerprint(withSeam.data),
        snapshotViewportOffset: withSeam.data.length,
        witnessed: witnessedFor(contentTrimmed),
        trimSkipReason: contentTrimmed.trimSkipReason || '',
      };
    }
  }

  // State-sync owns the live viewport. A live snapshot restores only recomposed
  // history; after the client applies it, restore-applied resets the frame
  // baseline and forces a keyframe over the visible tail. This is a geometric
  // ownership boundary: no independently-timed viewport copy is appended.
  if (opts.frameOwnedViewport && !durable && !entersAltScreen) {
    const withSeam = appendSeam(historyAnsi, seamOpts);
    return {
      data: withSeam.data,
      trimmed,
      composed: true,
      frameOwnedViewport: true,
      seam: withSeam.seam,
      snapshotScrollbackFp: snapshotScrollbackFingerprint(withSeam.data),
      snapshotViewportOffset: withSeam.data.length,
      witnessed: witnessedFor(contentTrimmed),
      trimSkipReason: contentTrimmed.trimSkipReason || '',
    };
  }

  // history already ends with CRLF (renderer contract); just append the live viewport. This is
  // the one branch with a genuinely concatenated viewport section — snapshotViewportOffset points
  // exactly at viewportAnsi's start.
  const withSeam = appendSeam(historyAnsi, seamOpts);
  const data = withSeam.data + viewportAnsi;
  return {
    data, trimmed, composed: true, seam: withSeam.seam,
    snapshotScrollbackFp: snapshotScrollbackFingerprint(withSeam.data),
    snapshotViewportOffset: withSeam.data.length,
    witnessed: witnessedFor(contentTrimmed),
    trimSkipReason: contentTrimmed.trimSkipReason || '',
  };
}

// A settled Codex viewport ends with the native "<model> · <path>" status line.
// This is only a predicate for deferring in-place mid-turn repairs; it never
// returns or substitutes a synthetic live region.
function codexViewportLooksSettled(viewportAnsi) {
  const lines = splitLines(viewportAnsi);
  let lastNB = -1;
  for (let i = lines.length - 1; i >= 0; i--) { if (stripAnsi(lines[i]).trim()) { lastNB = i; break; } }
  if (lastNB < 0) return false;
  return /·\s+[~/]/.test(stripAnsi(lines[lastNB]));
}

// Does a cached serialized snapshot still deserve to be served when rollout-backed Term
// history is active for this session? A raw (non-composed) cache entry is either a stale
// mid-turn serialize from BEFORE the compose upgrade or an interim bootstrap tail — both are
// plain claude/codex bytes that can net into the alt screen (`?1049h`) and poison a
// rollout-history client (server.js's sendCachedSnapshot / F1 rescue chain). Interim
// bootstrap caches still 'serve': the deferred-restore path needs SOMETHING to show and a
// poisoned client is rescued later by the composed-over-alt apply path (state-sync-client.js
// snapshotRestoreMode). Only a settled, non-interim, non-composed cache is withheld.
function cachedSnapshotServeDecision(input = {}) {
  const o = input || {};
  if (o.rolloutHistoryActive === true && !o.cachedComposed && !o.cachedInterim) return 'skip-noncomposed';
  return 'serve';
}

// Should a durable scrollback-file resume seed be sent, and is it composed? Durable files
// persisted before the rollout-compose upgrade (or by a code path that never composes) are
// raw claude/codex bytes; when rollout history is active for this session, a raw file that
// nets into the alt screen would poison the client the same way a stale cached snapshot does
// (see cachedSnapshotServeDecision above) — so it must not be sent at all, letting the caller
// fall through to a fresh composed serialize instead. A raw file that stays in the MAIN buffer
// is harmless and still sent (composed: false — it just isn't tagged, so downstream restore
// logic treats it like any ordinary snapshot). The seam marker text is the only honest signature
// of a file the compose path actually produced.
function durableScrollbackSeedDecision(input = {}) {
  const o = input || {};
  if (!o.rolloutHistoryActive) return { send: true, composed: false };
  const data = String(o.data || '');
  if (viewportEntersAltScreen(data)) return { send: false, composed: false };
  return {
    send: true,
    composed: data.includes('history re-rendered') || data.includes(CONTENT_SEAM_TEXT)
      || data.includes(SEAM_NEWER_TRANSCRIPT_MARKER),
  };
}

// An H-only cache entry is useful only when the client can complete the
// snapshot -> restore-applied -> keyframe handshake at the same grid. Interim
// restores intentionally suppress that ACK, and foreign dimensions require a
// new serialize, so serving either would strand the visible viewport without L.
function frameOwnedCacheReplayDecision(input = {}) {
  const o = input || {};
  const authorityMatch = o.authorityMatch == null
    ? o.dimensionsMatch
    : o.authorityMatch;
  if (!o.frameOwnedViewport) return 'serve';
  return o.cachedInterim || !authorityMatch || o.dimensionsKnown === false ? 'skip' : 'serve';
}

// A serialize requested at scrollback:0 can be composed only if rollout history
// was active both when the request was shaped and when its async reply arrived.
// The second check prevents a provider/flag/session transition from falling into
// the composer's defensive Codex fallback; the first prevents treating a full
// scrollback serialize as a viewport-only payload when history activates mid-flight.
function liveRolloutSnapshotComposeDecision(input = {}) {
  const o = input || {};
  return !!(o.requestedWithRolloutHistory && o.currentlyActive);
}

// Should a mid-stream restore PUSH be suppressed because the codex compose is mid-turn?
// A flap/divergence-driven reflow that restores synthesized history while the turn is
// still streaming makes the client reset over Codex's live inline repaint before the
// replacement keyframe arrives. When mid-turn (settled === false),
// keep the client's live render; the settle-time reconcile applies the clean snapshot.
//   deferrableSource: the push is a flap/divergence reflow (the caller opts in); a cold
//                      attach / activation / keyframe always renders, so passes false.
//   settled: live viewport predicate result. Only `=== false`
//                      (a confirmed mid-turn frame) suppresses; undefined fails open.
// Pure + total: any forced repair, non-deferrable source, or settled/undefined frame returns false.
function shouldSuppressMidTurnRestore(input) {
  const view = input || {};
  if (view.forceMidTurnSnapshot === true) return false;
  return view.deferrableSource === true && view.settled === false;
}
exports.snapshotScrollbackFingerprint = snapshotScrollbackFingerprint;
exports.stripAnsi = stripAnsi;
exports.normalizeLine = normalizeLine;
exports.SEAM_NEWER_TRANSCRIPT_TEXT = SEAM_NEWER_TRANSCRIPT_TEXT;
exports.markSeamNewerTranscript = markSeamNewerTranscript;
exports.seamText = seamText;
exports.seamLine = seamLine;
exports.appendSeam = appendSeam;
exports.splitLines = splitLines;
exports.normalizeRenderedText = normalizeRenderedText;
exports.lineStartOffset = lineStartOffset;
exports.trimHistoryAtViewportSuffix = trimHistoryAtViewportSuffix;
exports.firstFullyWitnessedLine = firstFullyWitnessedLine;
exports.trimHistoryAtGridSuffix = trimHistoryAtGridSuffix;
exports.viewportEntersAltScreen = viewportEntersAltScreen;
exports.capHistoryAnsiLines = capHistoryAnsiLines;
exports.composeCodexHistorySnapshot = composeCodexHistorySnapshot;
exports.codexViewportLooksSettled = codexViewportLooksSettled;
exports.cachedSnapshotServeDecision = cachedSnapshotServeDecision;
exports.durableScrollbackSeedDecision = durableScrollbackSeedDecision;
exports.frameOwnedCacheReplayDecision = frameOwnedCacheReplayDecision;
exports.liveRolloutSnapshotComposeDecision = liveRolloutSnapshotComposeDecision;
exports.shouldSuppressMidTurnRestore = shouldSuppressMidTurnRestore;
