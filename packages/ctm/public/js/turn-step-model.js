(function initTurnStepModel(root, factory) {
  'use strict';

  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.CTMTurnSteps = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function buildTurnStepModel() {
  'use strict';

  const RUNNING_STATUSES = new Set([
    'running', 'working', 'pending', 'queued', 'awaiting_permission', 'awaiting_approval',
  ]);
  const ERROR_STATUSES = new Set(['error', 'failed', 'failure']);
  const INTERRUPTED_STATUSES = new Set(['interrupted', 'cancelled', 'canceled', 'stopped', 'aborted']);

  function finiteNumber(value) {
    const number = Number(value);
    return Number.isFinite(number) ? number : null;
  }

  function timeMs(value) {
    if (value === null || value === undefined || value === '') return null;
    if (typeof value === 'number') return Number.isFinite(value) ? value : null;
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? parsed : null;
  }

  function durationMs(value) {
    if (value === null || value === undefined || value === '') return null;
    const number = finiteNumber(value);
    return number !== null && number >= 0 ? number : null;
  }

  function normalizeStatus(value) {
    const status = String(value || '').trim().toLowerCase().replace(/[\s-]+/g, '_');
    if (RUNNING_STATUSES.has(status)) return 'running';
    if (ERROR_STATUSES.has(status)) return 'error';
    if (INTERRUPTED_STATUSES.has(status)) return 'interrupted';
    return status === 'done' || status === 'success' || status === 'completed' || status === 'complete'
      ? 'done'
      : (status || 'done');
  }

  function normalizeKind(value) {
    const kind = String(value || '').toLowerCase();
    if (kind === 'reasoning' || kind === 'thinking' || kind === 'analysis') return 'reasoning';
    if (kind === 'progress' || kind === 'narration' || kind === 'commentary') return 'progress';
    if (kind === 'tool' || kind === 'tool_call' || kind === 'tool_result') return 'tool';
    return kind;
  }

  function latestStatus(statuses) {
    if (statuses.includes('running')) return 'running';
    if (statuses.includes('error')) return 'error';
    if (statuses.includes('interrupted')) return 'interrupted';
    return 'done';
  }

  function normalizeTool(entry, nowMs) {
    const startAtMs = timeMs(entry.startAt ?? entry.startedAt ?? entry.timestamp);
    let endAtMs = timeMs(entry.endAt ?? entry.completedAt ?? entry.finishedAt);
    let reportedDuration = durationMs(entry.durationMs ?? entry.duration_ms);
    const status = normalizeStatus(entry.status);
    let source = 'unavailable';

    if (reportedDuration !== null) {
      source = 'reported';
      if (endAtMs === null && startAtMs !== null) endAtMs = startAtMs + reportedDuration;
    } else if (startAtMs !== null && endAtMs !== null && endAtMs >= startAtMs) {
      reportedDuration = endAtMs - startAtMs;
      source = 'observed';
    } else if (status === 'running' && startAtMs !== null && nowMs !== null && nowMs >= startAtMs) {
      reportedDuration = nowMs - startAtMs;
      endAtMs = nowMs;
      source = 'live';
    }

    return {
      ...entry,
      kind: 'tool',
      id: String(entry.id || entry.toolCallId || entry.tool_call_id || ''),
      label: String(entry.label || entry.name || entry.tool || 'Tool'),
      status,
      startAtMs,
      endAtMs,
      durationMs: reportedDuration,
      timingSource: source,
    };
  }

  function inferCardTiming(card, nextCard, turnEndAtMs, nowMs) {
    const startAtMs = card.startAtMs;
    const toolEnds = card.tools.map((tool) => tool.endAtMs).filter(Number.isFinite);
    const observedToolEnd = toolEnds.length ? Math.max(...toolEnds) : null;
    const status = latestStatus(card.tools.map((tool) => tool.status).concat(card.status || []));

    let endAtMs = observedToolEnd;
    let source = observedToolEnd !== null ? 'observed' : 'unavailable';

    if (status === 'running' && startAtMs !== null && nowMs !== null && nowMs >= startAtMs) {
      endAtMs = nowMs;
      source = 'live';
    } else if (endAtMs === null && nextCard && nextCard.startAtMs !== null) {
      endAtMs = nextCard.startAtMs;
      source = 'inferred';
    } else if (endAtMs === null && turnEndAtMs !== null) {
      endAtMs = turnEndAtMs;
      source = 'inferred';
    }

    if (startAtMs === null || endAtMs === null || endAtMs < startAtMs) {
      return { ...card, status, endAtMs: null, durationMs: null, timingSource: 'unavailable' };
    }

    return { ...card, status, endAtMs, durationMs: endAtMs - startAtMs, timingSource: source };
  }

  function normalizeRun(entries, options = {}) {
    const nowMs = timeMs(options.nowMs ?? Date.now());
    const turnEndAtMs = timeMs(options.turnEndAt);
    const cards = [];
    let current = null;

    for (const rawEntry of Array.isArray(entries) ? entries : []) {
      if (!rawEntry || typeof rawEntry !== 'object') continue;
      const kind = normalizeKind(rawEntry.kind);
      if (kind === 'reasoning' || kind === 'progress') {
        current = {
          ...rawEntry,
          kind,
          label: String(rawEntry.label != null ? rawEntry.label : (kind === 'reasoning' ? 'Reasoning' : '')),
          text: String(rawEntry.text || ''),
          startAtMs: timeMs(rawEntry.startAt ?? rawEntry.timestamp),
          tools: [],
          synthetic: false,
          status: normalizeStatus(rawEntry.status),
        };
        cards.push(current);
        continue;
      }
      if (kind !== 'tool') continue;

      if (!current) {
        current = {
          kind: 'tools',
          label: 'Tools',
          text: '',
          startAtMs: timeMs(rawEntry.startAt ?? rawEntry.startedAt ?? rawEntry.timestamp),
          tools: [],
          synthetic: true,
          status: 'done',
        };
        cards.push(current);
      }
      current.tools.push(normalizeTool(rawEntry, nowMs));
    }

    const normalizedCards = cards.map((card, index) => inferCardTiming(
      card,
      cards[index + 1] || null,
      turnEndAtMs,
      nowMs,
    ));
    const starts = normalizedCards.map((card) => card.startAtMs).filter(Number.isFinite);
    const ends = normalizedCards.map((card) => card.endAtMs).filter(Number.isFinite);
    const startAtMs = starts.length ? Math.min(...starts) : null;
    const endAtMs = ends.length ? Math.max(...ends) : null;
    const running = normalizedCards.some((card) => card.status === 'running');
    const groupSource = running
      ? 'live'
      : normalizedCards.some((card) => card.timingSource === 'unavailable')
        ? 'unavailable'
        : normalizedCards.some((card) => card.timingSource === 'inferred')
          ? 'inferred'
          : (normalizedCards.length ? 'observed' : 'unavailable');
    const counts = normalizedCards.reduce((result, card) => {
      if (card.kind === 'reasoning') result.reasoning += 1;
      if (card.kind === 'progress') result.progress += 1;
      result.tools += card.tools.length;
      return result;
    }, { reasoning: 0, progress: 0, tools: 0, cards: normalizedCards.length });

    return {
      cards: normalizedCards,
      counts,
      roleLabel: String(options.roleLabel || ''),
      startAtMs,
      endAtMs,
      durationMs: startAtMs !== null && endAtMs !== null && endAtMs >= startAtMs
        ? endAtMs - startAtMs
        : null,
      timingSource: groupSource,
      status: latestStatus(normalizedCards.map((card) => card.status)),
    };
  }

  function escHtml(value) {
    return String(value ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function formatDuration(value) {
    if (!Number.isFinite(value) || value < 0) return 'Duration unavailable';
    if (value < 1000) return Math.round(value) + 'ms';
    const seconds = Math.round(value / 1000);
    if (seconds < 60) return seconds + 's';
    const minutes = Math.floor(seconds / 60);
    const remainder = seconds % 60;
    return remainder ? minutes + 'm ' + remainder + 's' : minutes + 'm';
  }

  function formatTime(value) {
    if (!Number.isFinite(value)) return '';
    return new Date(value).toLocaleTimeString([], {
      hour: '2-digit', minute: '2-digit', second: '2-digit',
    });
  }

  function pluralCount(count, singular) {
    return count + ' ' + singular + (count === 1 ? '' : 's');
  }

  function toolGroupStatusLabel(status) {
    if (status === 'running') return 'Running';
    if (status === 'error') return 'Failed';
    if (status === 'interrupted') return 'Interrupted';
    return 'Done';
  }

  function toolGroupDurationMs(tools) {
    let total = 0;
    let seen = 0;
    for (const tool of tools) {
      if (Number.isFinite(tool.durationMs)) {
        total += tool.durationMs;
        seen += 1;
      }
    }
    return seen === tools.length && seen > 0 ? total : null;
  }

  function timingTitle(source) {
    if (source === 'reported') return 'Duration reported by the provider';
    if (source === 'observed') return 'Duration observed from event timestamps';
    if (source === 'inferred') return 'Duration inferred from the next event boundary';
    if (source === 'live') return 'Live elapsed time; work has not completed';
    return 'Duration unavailable because the source did not provide enough timing data';
  }

  function renderGroupHtml(model, options = {}) {
    const renderReasoning = typeof options.renderReasoning === 'function'
      ? options.renderReasoning
      : (card) => escHtml(card.text);
    const renderTool = typeof options.renderTool === 'function'
      ? options.renderTool
      : (tool) => escHtml(tool.label);
    const counts = model.counts || { reasoning: 0, progress: 0, tools: 0, cards: 0 };
    const countText = [
      counts.reasoning ? pluralCount(counts.reasoning, 'reasoning') : '',
      counts.progress ? pluralCount(counts.progress, 'progress') : '',
      counts.tools ? pluralCount(counts.tools, 'tool') : '',
    ].filter(Boolean).join(' · ');
    const role = options.roleLabel || model.roleLabel || 'Work';
    const groupDuration = formatDuration(model.durationMs);
    const groupRange = model.startAtMs !== null
      ? formatTime(model.startAtMs) + (model.endAtMs !== null ? ' - ' + formatTime(model.endAtMs) : '')
      : '';
    const cardsHtml = model.cards.map((card, index) => {
      const duration = formatDuration(card.durationMs);
      const start = formatTime(card.startAtMs);
      const cardBody = card.synthetic ? '' : renderReasoning(card, index);
      const toolsStatus = card.tools.length ? latestStatus(card.tools.map((tool) => tool.status)) : '';
      // Tool runs stay in chronological position under the reasoning that
      // asked for them, collapsed by default — but a run that is still going
      // or that failed is opened, because that is the state a reader needs
      // without a click.
      const toolsOpen = toolsStatus === 'running' || toolsStatus === 'error';
      const toolNames = card.tools.map((tool) => String(tool.label || '')).filter(Boolean);
      const namePreview = toolNames.slice(0, 3).join(' · ')
        + (toolNames.length > 3 ? ' +' + (toolNames.length - 3) + ' more' : '');
      const toolsTotalMs = toolGroupDurationMs(card.tools);
      const toolsHtml = card.tools.length
        ? '<details class="agent-step-tools"' + (toolsOpen ? ' open' : '')
          + ' data-tool-count="' + card.tools.length + '" data-run-status="' + escHtml(toolsStatus) + '">'
          + '<summary class="agent-tool-summary">'
          + '<span class="agent-tool-chevron" aria-hidden="true">&#9656;</span>'
          + '<span class="agent-tool-title">' + escHtml(pluralCount(card.tools.length, 'tool')) + '</span>'
          + (namePreview ? '<span class="agent-tool-names">' + escHtml(namePreview) + '</span>' : '')
          + '<span class="agent-tool-status" data-run-status="' + escHtml(toolsStatus) + '">'
          + escHtml(toolGroupStatusLabel(toolsStatus)) + '</span>'
          + (toolsTotalMs !== null
            ? '<span class="agent-tool-total">' + escHtml(formatDuration(toolsTotalMs)) + '</span>'
            : '')
          + '</summary>'
          + '<div class="agent-step-tool-list">'
          + card.tools.map((tool, toolIndex) => '<div class="agent-step-tool-row" data-tool-id="' + escHtml(tool.id) + '" data-status="' + escHtml(tool.status) + '" data-timing-source="' + escHtml(tool.timingSource) + '">'
            + '<div class="agent-step-tool-meta"><span>' + escHtml(tool.label) + '</span>'
            + '<span title="' + escHtml(timingTitle(tool.timingSource)) + '">' + escHtml(formatDuration(tool.durationMs)) + '</span></div>'
            + renderTool(tool, toolIndex, card)
            + '</div>').join('')
          + '</div></details>'
        : '';
      const kindClass = card.kind === 'tools' ? 'tools-only' : card.kind;
      const headerlessProgress = card.kind === 'progress' && !String(card.label || '').trim();
      const cardMeta = (start ? escHtml(start) : '')
        + (start && card.durationMs !== null ? ' · ' : '')
        + (card.durationMs !== null
          ? '<span title="' + escHtml(timingTitle(card.timingSource)) + '">' + escHtml(duration) + '</span>'
          : '');
      return '<article class="agent-step-card agent-step-' + escHtml(kindClass) + ' is-' + escHtml(card.status) + '"'
        + ' data-step-index="' + index + '" data-duration-ms="' + (card.durationMs === null ? '' : card.durationMs) + '"'
        + ' data-timing-source="' + escHtml(card.timingSource) + '">'
        + (headerlessProgress ? '' : '<header class="agent-step-header"><span class="agent-step-label">' + escHtml(card.label) + '</span>'
          + '<span class="agent-step-time">' + cardMeta + '</span></header>')
        + (cardBody ? '<div class="agent-step-body">' + cardBody + '</div>' : '')
        + toolsHtml
        + (headerlessProgress && cardMeta ? '<div class="agent-step-meta">' + cardMeta + '</div>' : '')
        + '</article>';
    }).join('');

    return '<section class="agent-step-group is-' + escHtml(model.status) + '" data-timing-source="' + escHtml(model.timingSource) + '">'
      + '<header class="agent-group-header"><div><strong>' + escHtml(role) + '</strong>'
      + (countText ? '<span>' + escHtml(countText) + '</span>' : '') + '</div>'
      + '<div class="agent-group-time" title="' + escHtml(timingTitle(model.timingSource)) + '">'
      + (groupRange ? '<span>' + escHtml(groupRange) + '</span>' : '')
      + '<strong>' + escHtml(groupDuration) + '</strong></div></header>'
      + '<div class="agent-step-list">' + cardsHtml + '</div></section>';
  }

  return {
    normalizeRun,
    renderGroupHtml,
    formatDuration,
    formatTime,
    timingTitle,
  };
});
