'use strict';

(function initPromptAnchorCore(root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    root.PromptAnchorCore = factory();
  }
})(typeof globalThis !== 'undefined' ? globalThis : this, function buildPromptAnchorCore() {
  const PROMPT_NEEDLE_LENGTH = 40;
  const PROMPT_SHORT_NEEDLE_LENGTH = 15;
  // Disambiguation window: ambiguity between same-40-char-prefix previews is
  // broken by comparing up to min(cleaned.length, 120) characters against the row.
  const PROMPT_EXTENDED_MATCH_LENGTH = 120;
  // Minimum row-prefix length.
  const PROMPT_MIN_PREFIX_MATCH = 8;

  const ANSI_PATTERN = /\x1b\[[0-9;?]*[a-zA-Z]/g;
  // One leading prompt glyph, matching the client matcher (runtime-13.js ~:551/:558).
  const PROMPT_GLYPH_PATTERN = /^\s*(?:[>›❯$#]|user\s*[:>])\s*/;

  function promptNeedle(preview) {
    const raw = String(preview || '');
    const cleaned = raw.replace(/^\/\S+\s*/, '').replace(/\s+/g, ' ').trim();
    // A bare slash command cleans to '' and is otherwise unmatchable. Carry the
    // command itself (with the leading slash, lowercased) as its slashToken.
    const slashToken = cleaned === '' ? (raw.match(/^\/\S+/) || [''])[0].toLowerCase() : '';
    return {
      cleaned,
      needle: cleaned.slice(0, PROMPT_NEEDLE_LENGTH),
      short: cleaned.slice(0, PROMPT_SHORT_NEEDLE_LENGTH),
      slashToken,
    };
  }

  function extendedWindow(cleaned) {
    return cleaned.slice(0, Math.min(cleaned.length, PROMPT_EXTENDED_MATCH_LENGTH));
  }

  function markerText(marker) {
    // After the ANSI strip and whitespace collapse, strip one leading prompt glyph
    // (required so '❯ /compact'.startsWith('/compact') holds).
    return String((marker && marker.text) || '')
      .replace(ANSI_PATTERN, '')
      .replace(/\s+/g, ' ')
      .trim()
      .replace(PROMPT_GLYPH_PATTERN, '')
      .trim();
  }

  // Match descriptor for a (row, preview) pair. `rank` is the strongest clause that
  // fired; `len` is the number of characters the row actually evidences. Length is the
  // PRIMARY specificity key (rank breaks a length tie): a long wrapped prompt's 40-char
  // needle must out-score a short preview whose whole text is merely contained in the same
  // row, and a nested prefix must out-score the shorter prefix it contains.
  //
  // Evaluate EVERY clause and keep the strongest by (len, rank) — never short-circuit on
  // the first clause that fires. A truncated wrapped row (e.g. a ~100-column terminal cut at
  // ~98 chars) misses the 120-char extended window and, for two same-prefix twins, falls back
  // to the identical 40-char needle; only the row-prefix clause (which evidences the full 98
  // chars) can tell the twins apart, so it must still be considered after the needle clause.
  // 0 / null = no match.
  function matchFor(rowText, info) {
    if (!rowText) return 0;
    const { cleaned, needle, short, slashToken } = info;
    let best = 0;
    const consider = (len, rank) => {
      if (len <= 0) return;
      if (!best || len > best.len || (len === best.len && rank > best.rank)) best = { rank, len };
    };
    const window = extendedWindow(cleaned);
    if (cleaned.length > 0 && rowText.includes(window)) consider(window.length, 4);
    if (needle && rowText.includes(needle)) consider(needle.length, 3);
    if (needle.length > short.length && rowText.includes(short)) consider(short.length, 2);
    if (
      rowText.length >= PROMPT_MIN_PREFIX_MATCH &&
      cleaned.startsWith(rowText.slice(0, PROMPT_EXTENDED_MATCH_LENGTH))
    ) {
      consider(Math.min(rowText.length, PROMPT_EXTENDED_MATCH_LENGTH), 1);
    }
    if (slashToken) {
      const lower = rowText.toLowerCase();
      if (
        lower.startsWith(slashToken) &&
        (lower.length === slashToken.length || /\s/.test(lower.charAt(slashToken.length)))
      ) {
        consider(slashToken.length, 1);
      }
    }
    return best;
  }

  // Compare descriptors on (len, rank) — length primary, rank secondary. `b` falsy means
  // "nothing yet", so any match wins.
  function isStrongerMatch(a, b) {
    if (!a) return false;
    if (!b) return true;
    if (a.len !== b.len) return a.len > b.len;
    return a.rank > b.rank;
  }

  function sameMatchStrength(a, b) {
    return Boolean(a) && Boolean(b) && a.len === b.len && a.rank === b.rank;
  }

  function asIndexSet(values) {
    if (values instanceof Set) return values;
    return new Set(Array.isArray(values) ? values : []);
  }

  function identityKey(info) {
    // Identity is the extended window (not the 40-char needle), plus the slashToken
    // for bare slash commands. Two image prompts sharing only a 40-char prefix land in
    // different groups and each claims its own row.
    return extendedWindow(info.cleaned) + info.slashToken;
  }

  // Partition: FILL previews first (<4 cleaned chars and no slash token, regardless
  // of count); everything else groups by identity key -> size 1 UNIQUE, size >= 2 DUP.
  function partitionPreviews(parsed) {
    const fillPreviewIdxs = [];
    const groups = new Map();
    for (let previewIdx = 0; previewIdx < parsed.length; previewIdx += 1) {
      const info = parsed[previewIdx];
      if (info.cleaned.length < 4 && !info.slashToken) {
        fillPreviewIdxs.push(previewIdx);
        continue;
      }
      const key = identityKey(info);
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(previewIdx);
    }

    const uniquePreviewIdxs = [];
    const dupGroups = [];
    for (const previewIdxs of groups.values()) {
      previewIdxs.sort((a, b) => a - b);
      if (previewIdxs.length === 1) {
        uniquePreviewIdxs.push(previewIdxs[0]);
      } else {
        dupGroups.push({
          previewIdxs,
          maxPreviewIdx: previewIdxs[previewIdxs.length - 1],
        });
      }
    }

    // The UNIQUE pass's match set is over UNIQUE ∪ DUP previews only. A FILL preview
    // with a 1-3 char needle must never "match" a row, or no unique pin could ever form.
    const candidatePreviewIdxs = uniquePreviewIdxs.concat(
      ...dupGroups.map((group) => group.previewIdxs),
    );

    return { fillPreviewIdxs, uniquePreviewIdxs, dupGroups, candidatePreviewIdxs };
  }

  // For each marker, the preview that uniquely owns it — the only candidate achieving the
  // maximum (len, rank) over candidates. A tie on BOTH keys is ambiguous and yields
  // -1, so it is resolved only through the DUP pass (e.g. three identical "merge to main"
  // previews all score len 13 / rank 4).
  function ownerByMarkerFor(markerList, candidatePreviewIdxs, parsed) {
    const owners = new Array(markerList.length).fill(-1);
    for (let markerIdx = 0; markerIdx < markerList.length; markerIdx += 1) {
      const rowText = markerText(markerList[markerIdx]);
      if (!rowText) continue;
      let best = null;
      let bestCount = 0;
      let bestPreview = -1;
      for (const previewIdx of candidatePreviewIdxs) {
        const match = matchFor(rowText, parsed[previewIdx]);
        if (!match) continue;
        if (isStrongerMatch(match, best)) {
          best = match;
          bestCount = 1;
          bestPreview = previewIdx;
        } else if (sameMatchStrength(match, best)) {
          bestCount += 1;
        }
      }
      owners[markerIdx] = best && bestCount === 1 ? bestPreview : -1;
    }
    return owners;
  }

  // The single strongest member descriptor ({rank, len} by (len, rank)) a DUP group reaches
  // against a row, or null when no member matches. Used to pick the group a marker belongs
  // to; ties fall through to maxPreviewIdx (tail-first) in the caller.
  function groupScoreFor(rowText, group, parsed) {
    let best = null;
    for (const previewIdx of group.previewIdxs) {
      const match = matchFor(rowText, parsed[previewIdx]);
      if (!match) continue;
      if (isStrongerMatch(match, best)) best = match;
    }
    return best;
  }

  function isMonotone(claims) {
    const sorted = claims.slice().sort((a, b) => a.markerIdx - b.markerIdx);
    for (let i = 1; i < sorted.length; i += 1) {
      if (!(sorted[i - 1].markerIdx < sorted[i].markerIdx)) return false;
      if (!(sorted[i - 1].previewIdx < sorted[i].previewIdx)) return false;
    }
    return true;
  }

  function longestIncreasingClaims(claims) {
    if (claims.length < 2) return claims;
    const tails = [];
    const tailsAt = [];
    const previous = new Array(claims.length).fill(-1);

    for (let i = 0; i < claims.length; i += 1) {
      const markerIdx = claims[i].markerIdx;
      let low = 0;
      let high = tails.length;
      while (low < high) {
        const mid = (low + high) >> 1;
        if (tails[mid] < markerIdx) low = mid + 1;
        else high = mid;
      }
      if (low > 0) previous[i] = tailsAt[low - 1];
      tails[low] = markerIdx;
      tailsAt[low] = i;
    }

    const keep = [];
    let cursor = tailsAt[tails.length - 1];
    while (cursor >= 0) {
      keep.push(claims[cursor]);
      cursor = previous[cursor];
    }
    keep.reverse();
    return keep;
  }

  // Fill pass: bound every gap by two adjacent claims (pins ∪ aligned), then claim
  // only when the FILL previews and the unclaimed ungated markers in the gap are an exact
  // 1:1 interval. No claim on either side (or no claims at all) -> no claim.
  function fillBoundedGaps(baseClaims, fillPreviewIdxs, markerList, claimedMarkers, gatedMarkerIdxs) {
    const fills = [];
    const ordered = baseClaims.slice().sort((a, b) => a.previewIdx - b.previewIdx);
    for (let i = 0; i + 1 < ordered.length; i += 1) {
      const low = ordered[i];
      const high = ordered[i + 1];
      if (low.previewIdx >= high.previewIdx || low.markerIdx >= high.markerIdx) continue;

      const intervalPreviews = fillPreviewIdxs.filter(
        (previewIdx) => previewIdx > low.previewIdx && previewIdx < high.previewIdx,
      );
      if (intervalPreviews.length === 0) continue;

      const intervalMarkers = [];
      for (let markerIdx = low.markerIdx + 1; markerIdx < high.markerIdx; markerIdx += 1) {
        if (claimedMarkers.has(markerIdx) || gatedMarkerIdxs.has(markerIdx)) continue;
        // Match every other pass: a row with no text is not a candidate anchor.
        if (!markerText(markerList[markerIdx])) continue;
        intervalMarkers.push(markerIdx);
      }
      if (intervalMarkers.length !== intervalPreviews.length) continue;

      for (let j = 0; j < intervalPreviews.length; j += 1) {
        fills.push({
          previewIdx: intervalPreviews[j],
          markerIdx: intervalMarkers[j],
          confidence: 'fill',
        });
      }
    }
    return fills;
  }

  function resolvePromptAnchors(previews, markers, opts) {
    const promptList = Array.isArray(previews) ? previews : [];
    const markerList = Array.isArray(markers) ? markers : [];
    if (!promptList.length || !markerList.length) return [];

    const gatedMarkerIdxs = asIndexSet(opts && opts.gatedMarkerIdxs);
    const parsed = promptList.map((preview) => promptNeedle(preview));
    const { fillPreviewIdxs, uniquePreviewIdxs, dupGroups, candidatePreviewIdxs } =
      partitionPreviews(parsed);
    const ownerByMarker = ownerByMarkerFor(markerList, candidatePreviewIdxs, parsed);

    // Step 2 — UNIQUE pass: pins. Gated markers are not excluded here.
    const claimedMarkers = new Set();
    const assignedPreviews = new Set();
    const rawPins = [];
    const orderedUnique = uniquePreviewIdxs
      .slice()
      .sort(
        (a, b) =>
          extendedWindow(parsed[b].cleaned).length - extendedWindow(parsed[a].cleaned).length ||
          a - b,
      );
    for (const previewIdx of orderedUnique) {
      for (let markerIdx = 0; markerIdx < markerList.length; markerIdx += 1) {
        if (claimedMarkers.has(markerIdx)) continue;
        if (ownerByMarker[markerIdx] !== previewIdx) continue;
        rawPins.push({ previewIdx, markerIdx, confidence: 'unique' });
        claimedMarkers.add(markerIdx);
        assignedPreviews.add(previewIdx);
        break;
      }
    }

    // Step 3 — monotone pins: the pin set is the longest increasing subsequence of the
    // raw unique claims (keeps the '(1,0)' case the :41 regression needs).
    const pins = longestIncreasingClaims(
      rawPins.slice().sort((a, b) => a.previewIdx - b.previewIdx),
    );
    if (pins.length !== rawPins.length) {
      claimedMarkers.clear();
      assignedPreviews.clear();
      for (const pin of pins) {
        claimedMarkers.add(pin.markerIdx);
        assignedPreviews.add(pin.previewIdx);
      }
    }

    // Step 4 — DUP pass: tail-first. Markers descending; for each, the best matching
    // DUP group scored by (len, rank, maxPreviewIdx) descending, then the largest
    // still-unassigned previewIdx of that group that keeps the claims strictly monotone.
    const dupClaims = [];
    // A row that some UNIQUE preview owns (by the same (len, rank) unique-max rule used
    // in step 2) is that unique preview's to claim. The DUP pass is the fallback for rows no
    // single preview owns, so it must not steal such a row — e.g. when the unique owner was
    // already consumed by an earlier row in the same run.
    const uniqueIdxSet = new Set(uniquePreviewIdxs);
    for (let markerIdx = markerList.length - 1; markerIdx >= 0; markerIdx -= 1) {
      if (claimedMarkers.has(markerIdx)) continue;
      if (uniqueIdxSet.has(ownerByMarker[markerIdx])) continue;
      const rowText = markerText(markerList[markerIdx]);
      if (!rowText) continue;

      let bestGroup = null;
      let bestScore = null;
      for (const group of dupGroups) {
        const score = groupScoreFor(rowText, group, parsed);
        if (!score) continue;
        if (
          !bestGroup ||
          isStrongerMatch(score, bestScore) ||
          (sameMatchStrength(score, bestScore) && group.maxPreviewIdx > bestGroup.maxPreviewIdx)
        ) {
          bestGroup = group;
          bestScore = score;
        }
      }
      if (!bestGroup) continue;

      for (let i = bestGroup.previewIdxs.length - 1; i >= 0; i -= 1) {
        const previewIdx = bestGroup.previewIdxs[i];
        if (assignedPreviews.has(previewIdx)) continue;
        const candidate = { previewIdx, markerIdx, confidence: 'aligned' };
        if (!isMonotone(pins.concat(dupClaims, [candidate]))) continue;
        dupClaims.push(candidate);
        claimedMarkers.add(markerIdx);
        assignedPreviews.add(previewIdx);
        break;
      }
    }

    // Step 5 — FILL pass: bounded or dead. gatedMarkerIdxs applies only here.
    const fillClaims = fillBoundedGaps(
      pins.concat(dupClaims),
      fillPreviewIdxs,
      markerList,
      claimedMarkers,
      gatedMarkerIdxs,
    );

    // Step 6 — safety net: steps 2-5 are already monotone, so this should drop nothing.
    const allClaims = pins
      .concat(dupClaims, fillClaims)
      .sort((a, b) => a.previewIdx - b.previewIdx);
    return longestIncreasingClaims(allClaims);
  }

  function selectGoverningPrompt(anchors, viewportTop, opts) {
    const top = Number(viewportTop);
    if (!Number.isFinite(top)) return null;
    const requestedHideRows = opts && opts.hideIfWithinRows;
    const hideIfWithinRows = Math.max(
      0,
      requestedHideRows == null ? 2 : (Number(requestedHideRows) || 0),
    );
    let governing = null;

    for (const anchor of Array.isArray(anchors) ? anchors : []) {
      const line = Number(anchor && anchor.line);
      if (!Number.isFinite(line) || line < 0) continue;
      if (line >= top && line - top < hideIfWithinRows) return null;
      if (line >= top) continue;
      if (!governing || line > governing.line) {
        governing = { previewIdx: Number(anchor.previewIdx), line };
      }
    }

    return governing;
  }

  return {
    PROMPT_NEEDLE_LENGTH,
    PROMPT_SHORT_NEEDLE_LENGTH,
    promptNeedle,
    resolvePromptAnchors,
    selectGoverningPrompt,
  };
});
