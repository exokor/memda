'use strict';

function _ctmCodexWrappedPromptGroupAtUncached(s, row, first, last) {
  const buf = s?.term?.buffer?.active;
  if (!buf || typeof buf.getLine !== 'function') return null;
  const terminalCols = Math.max(1, Number(s.term.cols || 0));
  const mirrorCols = Math.max(0, Number(s._stateSyncMirrorGrid?.cols || 0));
  const cols = mirrorCols > 0 && mirrorCols <= terminalCols ? mirrorCols : terminalCols;
  let visibleCols = cols;
  const range = _ctmCodexWrappedLineRange(buf, row, first, last, cols);
  if (!range) return null;
  let inferredPhysicalWrap = false;
  let firstLine = buf.getLine(range.start);
  let firstText = _ctmBufferLineText(firstLine, false, 0, cols);
  let promptCol = _ctmCodexPromptMarkerCol(firstText);
  if (promptCol < 0) {
    let candidate = range.start;
    while (candidate > first) {
      const previous = candidate - 1;
      if (!_ctmBufferLineReachesWrapBoundary(buf.getLine(previous), cols)) break;
      candidate = previous;
      const candidateLine = buf.getLine(candidate);
      const candidateText = _ctmBufferLineText(candidateLine, false, 0, cols);
      if (!candidateText.trim()) break;
      const candidatePromptCol = _ctmCodexPromptMarkerCol(candidateText);
      if (candidatePromptCol >= 0) {
        range.start = candidate;
        firstLine = candidateLine;
        firstText = candidateText;
        promptCol = candidatePromptCol;
        inferredPhysicalWrap = true;
        break;
      }
    }
  }
  if (promptCol < 0) return null;
  const sourceWrapWidth = String(firstText || '').replace(/\s+$/g, '').length;
  const canInferHistoricalWrap = sourceWrapWidth >= Math.min(80, Math.max(24, Math.floor(cols * 0.5)));
  if (canInferHistoricalWrap) visibleCols = Math.min(cols, sourceWrapWidth);

  const inputDraft = _ctmPromptDraftText(s?._terminalInputDraft?.text || '').replace(/\s+$/g, '');
  const bounded = _ctmCodexScanBoundsEnabled();
  const projectionCandidates = [];
  const captureCandidate = (endRow, inferredWrap, allowedWithoutDraft, rangeDraft) => {
    const candidateDraft = rangeDraft || _ctmCodexPromptRangeVisibleDraft(
      buf,
      range.start,
      endRow,
      promptCol,
      visibleCols
    );
    return {
      endRow,
      draftStartCol: candidateDraft.draftStartCol,
      visibleDraft: candidateDraft.visibleDraft,
      visibleNorm: _ctmPromptDraftNorm(candidateDraft.visibleDraft),
      inferredPhysicalWrap: inferredWrap,
      allowedWithoutDraft,
    };
  };
  projectionCandidates.push(captureCandidate(range.end, inferredPhysicalWrap, true));
  let allowedWithoutDraft = true;
  while (range.end < last) {
    const currentLine = buf.getLine(range.end);
    const currentWidth = _ctmBufferLineText(currentLine, true, 0, terminalCols).replace(/\s+$/g, '').length;
    const reachesWrap = _ctmBufferLineReachesWrapBoundary(currentLine, cols) ||
      (canInferHistoricalWrap && currentWidth >= sourceWrapWidth - 1);
    if (!reachesWrap) break;
    const nextLine = buf.getLine(range.end + 1);
    const nextText = _ctmBufferLineText(nextLine, true, 0, terminalCols);
    const normalizedNext = String(nextText || '').replace(/\u00a0/g, ' ').trim();
    if (!normalizedNext || _ctmCodexPromptMarkerCol(nextText) >= 0) break;
    const nativePickerRow = _ctmCodexNativeSkillPickerHeaderLine(normalizedNext) ||
      _ctmCodexNativeSkillPickerHintLine(normalizedNext) ||
      _ctmCodexNativeSkillOptionRow(normalizedNext);
    const candidateDraft = _ctmCodexPromptRangeVisibleDraft(
      buf,
      range.start,
      range.end + 1,
      promptCol,
      visibleCols
    );
    if (!bounded) {
      if (!inputDraft && nativePickerRow) break;
      if (inputDraft) {
        const candidate = candidateDraft.visibleDraft;
        const compatible = inputDraft.startsWith(candidate) || candidate.startsWith(inputDraft) ||
          _ctmCodexPromptImageCompatibility(inputDraft, candidate).compatible;
        if (!candidate || !compatible) break;
      }
    }
    range.end += 1;
    inferredPhysicalWrap = true;
    allowedWithoutDraft = allowedWithoutDraft && !nativePickerRow;
    projectionCandidates.push(captureCandidate(
      range.end,
      inferredPhysicalWrap,
      allowedWithoutDraft,
      candidateDraft
    ));
  }

  const physical = projectionCandidates[projectionCandidates.length - 1];
  return {
    startRow: range.start,
    promptCol,
    ...physical,
    projectionCandidates,
  };
}

function _ctmCodexScanBoundsEnabled() {
  return window.CTM_CODEX_SCAN_BOUNDS !== '0';
}

function _ctmCodexScanMemoRecord(s, hit) {
  if (!s) return;
  const stats = s._ctmCodexScanMemoStats || { hits: 0, misses: 0 };
  if (hit) stats.hits += 1;
  else stats.misses += 1;
  s._ctmCodexScanMemoStats = stats;
}

function _ctmCodexPromptViewportCacheKey(s, first, last) {
  const buf = s?.term?.buffer?.active;
  const composer = _ctmCodexComposerRowFingerprint(s);
  const key = {
    buffer: buf || null,
    cols: Number(s?.term?.cols || 0),
    mirrorCols: Number(s?._stateSyncMirrorGrid?.cols || 0),
    first: Number(first || 0),
    last: Number(last || 0),
    composerHash: composer?.hash || '',
    composerStart: composer?.start ?? Number(first || 0),
  };
  if (!_ctmCodexScanBoundsEnabled()) {
    key.draft = String(s?._terminalInputDraft?.text || '');
  }
  return key;
}

function _ctmCodexPromptViewportCacheKeyEquals(left, right) {
  if (!left || !right) return false;
  for (const key of Object.keys(left)) {
    if (left[key] !== right[key]) return false;
  }
  return true;
}

function _ctmCodexPromptViewportRowSpanHash(s, first, last, contentOnly = false) {
  const buf = s?.term?.buffer?.active;
  if (!buf || typeof buf.getLine !== 'function') return '';
  const getLine = buf._ctmBusyPromptOriginalGetLine || buf.getLine.bind(buf);
  let hash = 2166136261;
  for (let row = Number(first || 0); row <= Number(last || 0); row += 1) {
    const line = getLine(row);
    const original = line?._ctmPromptMaskOriginalTranslateToString;
    const text = line
      ? String(original ? original(true) : line.translateToString?.(true) || '')
      : '';
    for (let index = 0; index < text.length; index += 1) {
      hash ^= text.charCodeAt(index);
      hash = Math.imul(hash, 16777619);
    }
    hash ^= 10;
    hash = Math.imul(hash, 16777619);
  }
  return contentOnly
    ? String(hash >>> 0)
    : `${Number(first || 0)}:${Number(last || 0)}:${hash >>> 0}`;
}

function _ctmCodexComposerRowSpan(s) {
  const buf = s?.term?.buffer?.active;
  if (!buf || typeof buf.getLine !== 'function') return null;
  const cols = Math.max(1, Number(s?.term?.cols || 0));
  const rows = Math.max(1, Number(s?.term?.rows || 0));
  const viewportY = Math.max(0, Number(buf.viewportY || buf.baseY || 0));
  const first = viewportY;
  const last = Math.max(first, Math.min(Number(buf.length || 0) - 1, viewportY + rows - 1));
  let row = Math.max(first, Math.min(last, Number(buf.baseY || 0) + Number(buf.cursorY || 0)));
  let start = row;
  while (start > first) {
    const line = buf.getLine(start);
    if (!line?.isWrapped) break;
    start -= 1;
  }
  let marker = false;
  for (let candidate = row; candidate >= start; candidate -= 1) {
    const text = _ctmBufferLineText(buf.getLine(candidate), true, 0, cols);
    if (_ctmCodexPromptMarkerCol(text) >= 0) {
      start = candidate;
      marker = true;
      break;
    }
  }
  let end = row;
  while (end < last && buf.getLine(end + 1)?.isWrapped) end += 1;
  return { start, end, marker };
}

function _ctmCodexComposerRowFingerprint(s) {
  const span = _ctmCodexComposerRowSpan(s);
  // A cursor stranded off the prompt yields a span with no prompt marker: not a composer, and its hash would never track the prompt row.
  if (!span || !span.marker) return null;
  return {
    ...span,
    hash: _ctmCodexPromptViewportRowSpanHash(s, span.start, span.end, true),
  };
}

function _ctmCodexShiftPromptAnalysis(analysis, delta) {
  if (!analysis || !delta) return;
  const shiftedGroups = [];
  const byStart = new Map();
  const byRow = new Map();
  for (const group of analysis.groups || []) {
    const shifted = {
      ...group,
      startRow: Number(group.startRow || 0) + delta,
      endRow: Number(group.endRow || group.startRow || 0) + delta,
      projectionCandidates: Array.isArray(group.projectionCandidates)
        ? group.projectionCandidates.map(candidate => ({
            ...candidate,
            endRow: Number(candidate.endRow || 0) + delta,
          }))
        : group.projectionCandidates,
    };
    shiftedGroups.push(shifted);
    byStart.set(shifted.startRow, shifted);
    for (let row = shifted.startRow; row <= shifted.endRow; row += 1) byRow.set(row, shifted);
  }
  analysis.groups = shiftedGroups;
  analysis.byStart = byStart;
  analysis.byRow = byRow;
  analysis.key.first += delta;
  analysis.key.last += delta;
}

function _ctmCodexPromptViewportAnalysisCurrent(s, first, last) {
  const cached = s?._ctmCodexPromptViewportPhysicalAnalysis;
  if (!cached) {
    _ctmCodexScanMemoRecord(s, false);
    return null;
  }
  const key = _ctmCodexPromptViewportCacheKey(s, first, last);
  const geometryMatches = cached.key?.buffer === key.buffer &&
    cached.key?.cols === key.cols && cached.key?.mirrorCols === key.mirrorCols;
  const bounded = _ctmCodexScanBoundsEnabled();
  // The lease absorbs OUTPUT mutations elsewhere in the viewport; it must not outlive a change to the
  // composer row itself (a typed key's echo frame), or the prompt group reads one frame stale.
  const leased = bounded && geometryMatches && Date.now() < Number(cached.leaseUntil || 0) &&
    key.composerHash === cached.composerHash;
  // Without a composer fingerprint nothing in the key tracks the prompt rows, so only the lease may reuse the analysis.
  const exact = !!key.composerHash && _ctmCodexPromptViewportCacheKeyEquals(cached.key, key);
  const hashMatch = bounded && geometryMatches && !leased && !exact &&
    !!key.composerHash && key.composerHash === cached.composerHash;
  const hit = leased || exact || hashMatch;
  if (hashMatch) {
    _ctmCodexShiftPromptAnalysis(cached, key.composerStart - Number(cached.composerStart || 0));
    cached.key = key;
    cached.composerStart = key.composerStart;
    s._ctmCodexPromptViewportAnalysis = null;
    cached.leaseUntil = Date.now() + CTM_CODEX_SCAN_CACHE_LEASE_MS;
  }
  _ctmCodexScanMemoRecord(s, hit);
  return hit ? cached : null;
}

function _ctmCodexPromptGroupProjection(s, physicalGroup) {
  if (!physicalGroup) return null;
  const inputDraft = _ctmPromptDraftText(s?._terminalInputDraft?.text || '').replace(/\s+$/g, '');
  const candidates = Array.isArray(physicalGroup.projectionCandidates) &&
    physicalGroup.projectionCandidates.length
    ? physicalGroup.projectionCandidates
    : [physicalGroup];
  let selected = null;
  for (const candidate of candidates) {
    const visibleDraft = String(candidate.visibleDraft || '');
    if (inputDraft) {
      const compatible = !candidate.inferredPhysicalWrap ||
        inputDraft.startsWith(visibleDraft) ||
        visibleDraft.startsWith(inputDraft) ||
        _ctmCodexPromptImageCompatibility(inputDraft, visibleDraft).compatible;
      if (!compatible) break;
    } else if (candidate.allowedWithoutDraft === false) {
      break;
    }
    selected = candidate;
  }
  if (!selected) return null;
  const group = candidates.length === 1 && selected === physicalGroup
    ? physicalGroup
    : { ...physicalGroup, ...selected };
  return group;
}

function _ctmCodexPromptViewportProjectionKey(s, physical) {
  return {
    physical,
    draft: String(s?._terminalInputDraft?.text || ''),
  };
}

function _ctmCodexPromptViewportProjection(s, physical) {
  const projectionKey = _ctmCodexPromptViewportProjectionKey(s, physical);
  const cached = s?._ctmCodexPromptViewportAnalysis;
  if (cached && _ctmCodexPromptViewportCacheKeyEquals(cached.projectionKey, projectionKey)) return cached;
  const analysis = {
    key: physical.key,
    physical,
    projectionKey,
    groups: [],
    byRow: new Map(),
    byStart: new Map(),
  };
  for (const physicalGroup of physical.groups) {
    const group = _ctmCodexPromptGroupProjection(s, physicalGroup);
    if (!group) continue;
    analysis.groups.push(group);
    analysis.byStart.set(group.startRow, group);
    const start = Math.max(physical.key.first, Number(group.startRow || 0));
    const end = Math.min(physical.key.last, Math.max(start, Number(group.endRow || start)));
    for (let row = start; row <= end; row += 1) analysis.byRow.set(row, group);
  }
  s._ctmCodexPromptViewportAnalysis = analysis;
  return analysis;
}

function _ctmCodexPromptViewportAnalysisStep(s, analysis, row) {
  const group = _ctmCodexWrappedPromptGroupAtUncached(s, row, analysis.key.first, analysis.key.last);
  if (!group) return row + 1;
  const existing = analysis.byStart.get(group.startRow);
  const canonical = existing || group;
  if (!existing) {
    analysis.byStart.set(group.startRow, canonical);
    analysis.groups.push(canonical);
  }
  const groupStart = Math.max(analysis.key.first, Number(canonical.startRow || row));
  const groupEnd = Math.min(analysis.key.last, Math.max(groupStart, Number(canonical.endRow || groupStart)));
  for (let abs = groupStart; abs <= groupEnd; abs += 1) analysis.byRow.set(abs, canonical);
  return Math.max(row + 1, groupEnd + 1);
}

function _ctmCodexPromptViewportAnalysis(s, first, last) {
  if (!s) return { key: null, groups: [], byRow: new Map(), byStart: new Map() };
  let physical = _ctmCodexPromptViewportAnalysisCurrent(s, first, last);
  if (!physical) {
    physical = {
      key: _ctmCodexPromptViewportCacheKey(s, first, last),
      groups: [],
      byRow: new Map(),
      byStart: new Map(),
    };
    for (let row = physical.key.first; row <= physical.key.last;) {
      row = _ctmCodexPromptViewportAnalysisStep(s, physical, row);
    }
    s._ctmCodexPromptViewportPhysicalAnalysis = physical;
    const composer = _ctmCodexComposerRowFingerprint(s);
    physical.composerHash = composer?.hash || '';
    physical.composerStart = composer?.start ?? physical.key.first;
    physical.leaseUntil = Date.now() + CTM_CODEX_SCAN_CACHE_LEASE_MS;
  }
  return _ctmCodexPromptViewportProjection(s, physical);
}

async function _ctmCodexPromptViewportAnalysisCooperative(s) {
  const buf = s?.term?.buffer?.active;
  if (!buf || typeof buf.getLine !== 'function' || _clientAgentTypeForSession(s) !== 'codex') return null;
  const rows = Math.max(1, Number(s.term.rows || 0));
  const first = Math.max(0, Number(buf.viewportY || buf.baseY || 0));
  const last = Math.max(first, Math.min(Number(buf.length || 0) - 1, first + rows - 1));
  const current = _ctmCodexPromptViewportAnalysisCurrent(s, first, last);
  if (current) return _ctmCodexPromptViewportProjection(s, current);
  const physical = {
    key: _ctmCodexPromptViewportCacheKey(s, first, last),
    groups: [],
    byRow: new Map(),
    byStart: new Map(),
  };
  let row = first;
  while (row <= last) {
    const sliceStartedAt = performance.now();
    let steps = 0;
    while (row <= last && steps < 8 && performance.now() - sliceStartedAt < 8) {
      row = _ctmCodexPromptViewportAnalysisStep(s, physical, row);
      steps += 1;
    }
    if (row <= last) {
      await ctmYield();
    }
  }
  const latestKey = _ctmCodexPromptViewportCacheKey(s, first, last);
  if (!_ctmCodexPromptViewportCacheKeyEquals(physical.key, latestKey)) return null;
  s._ctmCodexPromptViewportPhysicalAnalysis = physical;
  const composer = _ctmCodexComposerRowFingerprint(s);
  physical.composerHash = composer?.hash || '';
  physical.composerStart = composer?.start ?? first;
  physical.leaseUntil = Date.now() + CTM_CODEX_SCAN_CACHE_LEASE_MS;
  return _ctmCodexPromptViewportProjection(s, physical);
}

function _ctmCodexWrappedPromptGroupAt(s, row, first, last) {
  return _ctmCodexPromptViewportAnalysis(s, first, last).byRow.get(Number(row || 0)) || null;
}


function _ctmCodexPromptGroupDraft(group) {
  if (!group) return '';
  return String(group.composedVisibleDraft || group.visibleDraft || '');
}

function _ctmCodexPromptGroupNorm(group) {
  if (!group) return '';
  return String(group.composedVisibleNorm || group.visibleNorm || '');
}

function _ctmCodexPromptGroupNativeDraft(group) {
  return _ctmCodexPromptGroupDraft(group);
}

function _ctmCodexPromptGroupNativeNorm(group) {
  return _ctmCodexPromptGroupNorm(group);
}

function _ctmCodexRawPromptGroupAt(s, row, first, last) {
  return _ctmCodexWrappedPromptGroupAt(s, row, first, last);
}

function _ctmCodexNativePromptAnchor(s, draft) {
  const buf = s?.term?.buffer?.active;
  if (!buf || typeof buf.getLine !== 'function') return null;
  const cols = Math.max(1, Number(s.term.cols || 0));
  const rows = Math.max(1, Number(s.term.rows || 0));
  const viewportY = Math.max(0, Number(buf.viewportY || buf.baseY || 0));
  const cursorAbs = Number(buf.baseY || 0) + Number(buf.cursorY || 0);
  const cursorX = Number(buf.cursorX || 0);
  const first = viewportY;
  const last = Math.max(first, Math.min(Number(buf.length || 0) - 1, viewportY + rows - 1));
  const draftText = _ctmPromptDraftText(draft);
  const draftNorm = _ctmPromptDraftNorm(draftText);
  const draftHasTrailingWhitespace = /\s$/.test(draftText);
  const seenStarts = new Set();
  let emptyPromptCandidate = null;

  for (let row = last; row >= first; row -= 1) {
    const group = _ctmCodexWrappedPromptGroupAt(s, row, first, last);
    if (!group || seenStarts.has(group.startRow)) continue;
    seenStarts.add(group.startRow);
    row = group.startRow;
    const visibleDraft = _ctmCodexPromptGroupNativeDraft(group);
    const visibleNorm = _ctmCodexPromptGroupNativeNorm(group);
    const imageCompatibility = _ctmCodexPromptImageCompatibility(draftText, visibleDraft);
    if (draftNorm && !visibleNorm) {
      if (!emptyPromptCandidate) {
        const targetLinearCol = group.draftStartCol;
        const targetAbs = group.startRow + Math.floor(targetLinearCol / cols);
        const visualRow = targetAbs - viewportY;
        if (visualRow >= 0 && visualRow < rows) {
          s._codexNativeLastPromptVisualRow = visualRow;
          s._codexNativeLastPromptCol = group.promptCol;
          emptyPromptCandidate = {
            baseX: targetLinearCol % cols,
            baseY: visualRow,
            promptBaseX: group.promptCol,
            promptBaseY: group.startRow - viewportY,
            shownLen: 0,
            promptVisible: true,
            fullVisible: false,
            cursorMatchesDraftEnd: false,
            wrappedStartRow: group.startRow,
            wrappedEndRow: group.endRow,
          };
        }
      }
      continue;
    }
    if (visibleNorm && draftNorm) {
      const compatible =
        visibleNorm === draftNorm ||
        visibleNorm.startsWith(draftNorm) ||
        draftNorm.startsWith(visibleNorm) ||
        imageCompatibility.compatible;
      if (!compatible) continue;
    }
    let shownLen = 0;
    if (imageCompatibility.compatible) shownLen = visibleDraft.length;
    else if (visibleDraft && draftText.startsWith(visibleDraft)) shownLen = visibleDraft.length;
    else if (visibleDraft) shownLen = _ctmCommonPrefixLength(draftText, visibleDraft);
    shownLen = Math.max(0, Math.min(shownLen, draftText.length));
    const targetLinearCol = group.draftStartCol + shownLen;
    const targetAbs = group.startRow + Math.floor(targetLinearCol / cols);
    const visualRow = targetAbs - viewportY;
    if (visualRow < 0 || visualRow >= rows) continue;
    const promptVisualRow = group.startRow - viewportY;
    if (promptVisualRow >= 0 && promptVisualRow < rows) {
      s._codexNativeLastPromptVisualRow = promptVisualRow;
      s._codexNativeLastPromptCol = group.promptCol;
    }
    const draftTargetLinearCol = group.draftStartCol + draftText.length;
    const draftTargetAbs = group.startRow + Math.floor(draftTargetLinearCol / cols);
    const cursorMatchesDraftEnd = cursorAbs === draftTargetAbs && cursorX === (draftTargetLinearCol % cols);
    const exactDraftVisible = !!(draftNorm || visibleNorm) &&
      (visibleNorm === draftNorm || imageCompatibility.exact) &&
      (!draftHasTrailingWhitespace || cursorMatchesDraftEnd);
    return {
      baseX: targetLinearCol % cols,
      baseY: visualRow,
      promptBaseX: group.promptCol,
      promptBaseY: group.startRow - viewportY,
      shownLen,
      promptVisible: true,
      fullVisible: exactDraftVisible,
      cursorMatchesDraftEnd,
      wrappedStartRow: group.startRow,
      wrappedEndRow: group.endRow,
    };
  }

  if (emptyPromptCandidate) return emptyPromptCandidate;

  const cursorVisual = cursorAbs - viewportY;
  const rememberedPromptRow = Number(s._codexNativeLastPromptVisualRow);
  const rememberedPromptCol = Number(s._codexNativeLastPromptCol);
  const fallbackRow = Number.isFinite(rememberedPromptRow) && rememberedPromptRow >= 0 && rememberedPromptRow < rows
    ? rememberedPromptRow
    : (cursorVisual >= 0 && cursorVisual < rows ? cursorVisual : Math.max(0, rows - 2));
  const fallbackCol = Number.isFinite(rememberedPromptCol) && rememberedPromptCol >= 0 && rememberedPromptCol < cols
    ? rememberedPromptCol
    : 0;
  return {
    baseX: fallbackCol,
    baseY: fallbackRow,
    promptBaseX: fallbackCol,
    promptBaseY: fallbackRow,
    shownLen: 0,
    promptVisible: false,
    fullVisible: false,
  };
}

function _ctmCodexNativeDraftVisible(s, draft) {
  if (!draft) return true;
  const draftText = _ctmPromptDraftText(draft);
  const draftNorm = _ctmPromptDraftNorm(draftText);
  const anchor = _ctmCodexNativePromptAnchor(s, draft);
  if (anchor?.fullVisible && _ctmCodexPromptHasImageToken(draftText)) {
    const visiblePrefixLen = _ctmCodexNativeVisibleDraftPrefixLength(s, draftText);
    if (visiblePrefixLen < draftNorm.length) return false;
  }
  return !!(anchor && anchor.fullVisible);
}

function _ctmCodexNativeClearDuplicatePromptRows(s, draft, reason) {
  if (!s || !s.term || _clientAgentTypeForSession(s) !== 'codex') return false;
  if (_codexSyntheticMaintenanceBlocked(s, 'codex-duplicate-prompt-clear', '_codexDuplicatePromptClearBlockedReason')) return false;
  const draftText = _ctmPromptDraftText(draft);
  const draftNorm = _ctmPromptDraftNorm(draftText);
  if (!draftNorm || !_terminalInputDraftHasNativeCommandTrigger(draftText)) return false;
  const buf = s.term.buffer && s.term.buffer.active;
  if (!buf || typeof buf.getLine !== 'function') return false;
  const cols = Math.max(1, Number(s.term.cols || 0));
  const rows = Math.max(1, Number(s.term.rows || 0));
  const viewportY = Math.max(0, Number(buf.viewportY || buf.baseY || 0));
  const first = viewportY;
  const last = Math.max(first, Math.min(Number(buf.length || 0) - 1, viewportY + rows - 1));
  const seen = new Set();
  const matches = [];
  for (let abs = first; abs <= last; abs += 1) {
    const group = _ctmCodexWrappedPromptGroupAt(s, abs, first, last);
    if (!group || seen.has(group.startRow)) continue;
    seen.add(group.startRow);
    const visible = String(group.visibleDraft || '');
    const compat = _ctmCodexPromptImageCompatibility(draftText, visible);
    if (_ctmPromptDraftNorm(visible) === draftNorm || compat.exact) {
      matches.push(group);
    }
  }
  if (matches.length <= 1) return false;
  const cursorAbs = Number(buf.baseY || 0) + Number(buf.cursorY || 0);
  const keep = matches.reduce((best, group) => {
    if (!best) return group;
    const left = Math.abs(Number(group.startRow || 0) - cursorAbs);
    const right = Math.abs(Number(best.startRow || 0) - cursorAbs);
    if (left !== right) return left < right ? group : best;
    return Number(group.startRow || 0) > Number(best.startRow || 0) ? group : best;
  }, null);
  let data = '';
  for (const group of matches) {
    if (group === keep) continue;
    const visualRow = Number(group.startRow || 0) - viewportY;
    if (visualRow < 0 || visualRow >= rows) continue;
    const col = Math.max(0, Math.min(cols - 1, Number(group.promptCol || 0)));
    const clearLen = Math.min(cols - col, Math.max(2 + String(group.visibleDraft || '').length, 2 + draftText.length));
    data += `\x1b[${visualRow + 1};${col + 1}H${' '.repeat(clearLen)}`;
  }
  if (!data) return false;
  const cursorVisualRow = Math.max(0, Math.min(rows - 1, cursorAbs - viewportY));
  const cursorCol = Math.max(0, Math.min(cols - 1, Number(buf.cursorX || 0)));
  data += `\x1b[${cursorVisualRow + 1};${cursorCol + 1}H`;
  try {
    s._codexNativeDuplicatePromptClearLast = { at: Date.now(), reason: reason || '', draft: draftText, count: matches.length };
    _terminalWriteTracked(s, data, 'codex-duplicate-prompt-clear');
    return true;
  } catch {
    return false;
  }
}



function _ctmCodexNativeBulkInputEchoHoldRemainingMs(s) {
  if (!s || _clientAgentTypeForSession(s) !== 'codex') return 0;
  const until = Number(s._codexNativeBulkInputEchoHoldUntil || 0);
  if (!until) return 0;
  return Math.max(0, until - Date.now());
}






function _ctmCodexNativeCompletionBridgeOverlayActive(s) {
  return !!(s &&
    _clientAgentTypeForSession(s) === 'codex' &&
    _activeTerminalHasFocus(s) &&
    Date.now() < Number(s._codexNativeCompletionPrimeUntil || 0));
}








function _ctmCodexNativePromptHasSemanticTokenColors(s, draftText) {
  if (!s || !s.term) return false;
  const draft = _ctmPromptDraftText(draftText);
  if (!_ctmCodexPromptHasImageToken(draft) || !_terminalInputDraftHasNativeCommandTrigger(draft)) return false;
  const buf = s.term.buffer && s.term.buffer.active;
  if (!buf || typeof buf.getLine !== 'function') return false;
  const rows = Math.max(1, Number(s.term.rows || 0));
  const viewportY = Math.max(0, Number(buf.viewportY || buf.baseY || 0));
  const first = viewportY;
  const last = Math.max(first, Math.min(Number(buf.length || 0) - 1, viewportY + rows - 1));
  const readFg = (line, index) => {
    const cell = line && line.getCell ? line.getCell(index) : null;
    return cell && typeof cell.getFgColor === 'function' ? Number(cell.getFgColor()) : -1;
  };
  for (let row = last; row >= first; row -= 1) {
    const group = _ctmCodexWrappedPromptGroupAt(s, row, first, last);
    if (!group) continue;
    const line = buf.getLine(group.startRow);
    const text = line ? line.translateToString(true) : '';
    const skillIdx = text.search(/[$/][A-Za-z0-9][A-Za-z0-9_.:-]*/);
    const imageIdx = text.search(/\[Image #\d+(?::[^\]]*)?\]|\[Attached images?:[^\]]*\]/i);
    const skillColored = skillIdx >= 0 && readFg(line, skillIdx) === 75;
    const imageColored = imageIdx >= 0 && readFg(line, imageIdx) === 220;
    if (skillColored && imageColored) return true;
  }
  return false;
}



function _ctmCodexNativeCompletionPrimed(s) {
  return Number(s?._codexNativeCompletionPrimeUntil || 0) > Date.now();
}




function _ctmCodexNativeVisiblePrimeOwnsTinySuffix(s, draftText, anchor, suffix) {
  if (!s || !anchor || !anchor.promptVisible) return false;
  const until = Number(s._codexNativeDraftPrimedFromVisibleUntil || 0);
  if (!until || until <= Date.now()) return false;
  const reason = String(s._codexNativeDraftPrimedFromVisibleReason || '');
  if (!/(?:completion|image)/i.test(reason)) return false;
  const primed = _ctmPromptDraftText(s._codexNativeDraftPrimedFromVisibleText || '');
  if (!primed) return false;
  const draft = _ctmPromptDraftText(draftText);
  const primeSuffix = draft.startsWith(primed) ? draft.slice(primed.length) : '';
  if (primeSuffix && primeSuffix.length <= 2) return true;
  const shownLen = Math.max(0, Math.min(Number(anchor.shownLen || 0), draft.length));
  if (shownLen <= 0 || !suffix || String(suffix).length > 2) return false;
  const visiblePrefix = draft.slice(0, shownLen);
  return visiblePrefix === primed || _ctmPromptDraftNorm(visiblePrefix) === _ctmPromptDraftNorm(primed);
}

function _ctmCodexNativeVisibleDraftPrefixLength(s, draftText) {
  const buf = s?.term?.buffer?.active;
  if (!buf || typeof buf.getLine !== 'function') return 0;
  const draft = _ctmPromptDraftText(draftText);
  const draftNorm = _ctmPromptDraftNorm(draft);
  if (!draftNorm) return 0;
  const rows = Math.max(1, Number(s.term.rows || 0));
  const viewportY = Math.max(0, Number(buf.viewportY || buf.baseY || 0));
  const first = viewportY;
  const last = Math.max(first, Math.min(Number(buf.length || 0) - 1, viewportY + rows - 1));
  const seenStarts = new Set();
  let best = 0;
  for (let row = last; row >= first; row -= 1) {
    const group = _ctmCodexWrappedPromptGroupAt(s, row, first, last);
    if (!group || seenStarts.has(group.startRow)) continue;
    seenStarts.add(group.startRow);
    row = group.startRow;
    const visible = _ctmPromptDraftText(_ctmCodexPromptGroupNativeDraft(group));
    const visibleNorm = _ctmCodexPromptGroupNativeNorm(group) || _ctmPromptDraftNorm(visible);
    if (!visibleNorm) continue;
    const imageCompatibility = _ctmCodexPromptImageCompatibility(draft, visible);
    let prefixLen = 0;
    if (imageCompatibility.compatible) {
      prefixLen = visible.length;
    } else if (draft.startsWith(visible)) {
      prefixLen = visible.length;
    } else if (draftNorm.startsWith(visibleNorm)) {
      prefixLen = visibleNorm.length;
    } else {
      prefixLen = _ctmCommonPrefixLength(draft, visible);
    }
    best = Math.max(best, Math.max(0, Math.min(prefixLen, draft.length)));
  }
  return best;
}

function _ctmCodexNativeBestVisiblePrefixAnchor(s, draftText) {
  const buf = s?.term?.buffer?.active;
  if (!buf || typeof buf.getLine !== 'function') return null;
  const draft = _ctmPromptDraftText(draftText);
  const draftNorm = _ctmPromptDraftNorm(draft);
  if (!draftNorm) return null;
  const cols = Math.max(1, Number(s.term.cols || 0));
  const rows = Math.max(1, Number(s.term.rows || 0));
  const viewportY = Math.max(0, Number(buf.viewportY || buf.baseY || 0));
  const cursorAbs = Number(buf.baseY || 0) + Number(buf.cursorY || 0);
  const cursorX = Number(buf.cursorX || 0);
  const first = viewportY;
  const last = Math.max(first, Math.min(Number(buf.length || 0) - 1, viewportY + rows - 1));
  const seenStarts = new Set();
  let best = null;

  for (let row = last; row >= first; row -= 1) {
    const group = _ctmCodexWrappedPromptGroupAt(s, row, first, last);
    if (!group || seenStarts.has(group.startRow)) continue;
    seenStarts.add(group.startRow);
    row = group.startRow;
    const visible = _ctmPromptDraftText(_ctmCodexPromptGroupNativeDraft(group));
    const visibleNorm = _ctmCodexPromptGroupNativeNorm(group) || _ctmPromptDraftNorm(visible);
    if (!visibleNorm) continue;
    const imageCompatibility = _ctmCodexPromptImageCompatibility(draft, visible);
    let prefixLen = 0;
    if (imageCompatibility.compatible) {
      prefixLen = visible.length;
    } else if (draft.startsWith(visible)) {
      prefixLen = visible.length;
    } else if (draftNorm.startsWith(visibleNorm)) {
      prefixLen = visibleNorm.length;
    } else {
      prefixLen = _ctmCommonPrefixLength(draft, visible);
    }
    prefixLen = Math.max(0, Math.min(prefixLen, draft.length));
    if (prefixLen <= 0 || (best && prefixLen <= best.shownLen)) continue;
    const targetLinearCol = Number(group.draftStartCol || 0) + prefixLen;
    const targetAbs = Number(group.startRow || 0) + Math.floor(targetLinearCol / cols);
    const visualRow = targetAbs - viewportY;
    if (visualRow < 0 || visualRow >= rows) continue;
    const draftTargetLinearCol = Number(group.draftStartCol || 0) + draft.length;
    const draftTargetAbs = Number(group.startRow || 0) + Math.floor(draftTargetLinearCol / cols);
    const cursorMatchesDraftEnd = cursorAbs === draftTargetAbs && cursorX === (draftTargetLinearCol % cols);
    const exactDraftVisible = !!(draftNorm || visibleNorm) &&
      (visibleNorm === draftNorm || imageCompatibility.exact) &&
      (!/\s$/.test(draft) || cursorMatchesDraftEnd);
    best = {
      baseX: targetLinearCol % cols,
      baseY: visualRow,
      promptBaseX: Number(group.promptCol || 0),
      promptBaseY: Number(group.startRow || 0) - viewportY,
      shownLen: prefixLen,
      promptVisible: true,
      fullVisible: exactDraftVisible,
      cursorMatchesDraftEnd,
      wrappedStartRow: Number(group.startRow || 0),
      wrappedEndRow: Number(group.endRow || group.startRow || 0),
    };
  }

  return best;
}

function _ctmCodexNativeVisibleDraftOwnsBulkInput(s, draftText) {
  const draft = _ctmPromptDraftText(draftText);
  if (draft.length < 80) return false;
  const bulkUntil = Number(s?._codexNativeBulkInputEchoHoldUntil || 0);
  if (!bulkUntil || bulkUntil + 1500 <= Date.now()) return false;
  const prefixLen = _ctmCodexNativeVisibleDraftPrefixLength(s, draft);
  const missingTolerance = Math.max(12, Math.floor(draft.length * 0.08));
  const threshold = Math.max(
    Math.min(120, Math.max(48, Math.floor(draft.length * 0.35))),
    draft.length - missingTolerance
  );
  return prefixLen >= threshold;
}



// Content-v2 counterpart of the codex-native-pending bookkeeping:
// the overlay is the only thing reconciled (DOM/state), never a terminal write or a scheduled repair.
