'use strict';

// Shared client-side model-chip label helpers. Loaded as a plain <script> by BOTH public/index.html and
// public/m/index.html so the desktop and mobile chip render the same truth
// from the server's per-session model ledger (model_id/model_selected/
// model_source/model_observed_at/model_last_turn — see lib/claude-model-truth.js).
//
// classifySelection() below is a byte-for-byte mirror of
// lib/claude-model-truth.js's classifyClaudeSelection() — a parity test
// (tests/*.test.js) imports both and asserts they agree. Keep them in sync.
//
// No fs, no DOM, no timers: pure string/number formatting so this file can
// be `require()`d directly in Node tests as well as loaded in the browser.

(function (root, factory) {
  const api = factory();
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  if (root) root.CtmModelChip = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  const KNOWN_ALIASES = ['opus', 'sonnet', 'haiku', 'default'];

  // Derive a clean, human display name from a raw model id WITHOUT the
  // registry, so the chip reads "Opus 5" / "Sonnet 4.6" / ".5" even when
  // the registry hasn't loaded (or is unavailable, e.g. Memda down).
  function prettyModelName(modelId) {
    // Strip provider/router prefixes, ":"- or "/"-separated and possibly stacked
    // ("zai/glm-4.6", "openrouter/anthropic/claude-opus-5"). The mobile formatter
    // this replaced did the same; dropping it regressed every non-Claude label.
    let id = String(modelId || '').trim().replace(/^([a-z][a-z0-9_-]+[:/])+/i, '').trim();
    if (!id) return '';
    // Strip a trailing "[...]" context-window marker FIRST (e.g. "[1m]").
    id = id.replace(/\[.*\]$/, '').trim();
    if (!id) return '';
    // Drop an "@"-style date suffix (gpt-5.5@20260101 -> gpt-5.5).
    id = id.replace(/@\d{6,8}$/, '');
    // Drop a trailing date stamp (claude-haiku-4-5-20251001 -> claude-haiku-4-5).
    id = id.replace(/-\d{8}$/, '');
    // Explicit Claude family regex (opus|sonnet|haiku|fable|mythos), not the
    // generic fallback below — keeps "claude-mythos-5" -> "Mythos 5" and
    // "claude-fable-5-1" -> "Fable 5.1" distinct from unknown claude-* ids.
    const cc = id.match(/^claude-(opus|sonnet|haiku|fable|mythos)-(\d+)(?:-(\d+))?$/i);
    if (cc) {
      const family = cc[1].charAt(0).toUpperCase() + cc[1].slice(1).toLowerCase();
      return family + ' ' + cc[2] + (cc[3] != null ? '.' + cc[3] : '');
    }
    // GPT: gpt-5.5 / gpt-5-5 -> ".5"; other gpt-* / o[1-9]* -> upper-cased.
    const gpt = id.match(/^gpt-(\d+)[-.](\d+)$/i);
    if (gpt) return 'GPT-' + gpt[1] + '.' + gpt[2];
    if (/^gpt/i.test(id) || /^o[1-9]/i.test(id)) return id.toUpperCase();
    if (/^deepseek-/i.test(id)) return id.replace(/-/g, ' ').replace(/^deepseek/i, 'DeepSeek').replace(/\b([a-z])/g, function (c) { return c.toUpperCase(); });
    // Gemini: gemini-2.5-flash -> "Gemini 2.5 Flash".
    if (/^gemini/i.test(id)) {
      return id.replace(/-/g, ' ').replace(/\b\w/g, function (c) { return c.toUpperCase(); });
    }
    // Generic: strip a leading "claude-", turn version dashes into dots, title-case.
    const base = id.replace(/^claude-/i, '').replace(/(\d)-(\d)/g, '$1.$2');
    return base.replace(/-/g, ' ').replace(/\b([a-z])/g, function (c) { return c.toUpperCase(); });
  }

  // Mirror of lib/claude-model-truth.js classifyClaudeSelection(). See the
  // parity test for the enforced contract.
  function classifySelection(raw) {
    if (typeof raw !== 'string') return null;
    let s = raw.trim();
    if (!s) return null;

    let context1m = false;
    const bracketMatch = s.match(/\[.*\]$/);
    if (bracketMatch) {
      context1m = /^\[1m\]$/i.test(bracketMatch[0]);
      s = s.slice(0, s.length - bracketMatch[0].length).trim();
    }
    if (!s) return null;

    const lower = s.toLowerCase();
    if (lower === 'opusplan') return { kind: 'policy', value: 'opusplan', context1m };
    if (KNOWN_ALIASES.indexOf(lower) !== -1) return { kind: 'alias', value: lower, context1m };
    if (lower.indexOf('claude-') === 0) return { kind: 'concrete', id: lower, context1m };
    return null;
  }

  // { text, tags } for the chip body. text is the resolved model's display
  // name; tags surface policy/alias selection and 1M context, in that order.
  function headline(meta) {
    meta = meta || {};
    const text = meta.model_id ? prettyModelName(meta.model_id) : '';
    const tags = [];
    const sel = meta.model_selected ? classifySelection(meta.model_selected) : null;
    if (sel) {
      if (sel.kind === 'policy') tags.push('Plan mode');
      else if (sel.kind === 'alias') tags.push(sel.value);
      if (sel.context1m) tags.push('1M');
    }
    return { text, tags };
  }

  // Full provenance tooltip text. Omits a segment when its backing field is
  // empty; opts.now is accepted (and reserved) for deterministic tests.
  function title(meta, opts) {
    meta = meta || {};
    opts = opts || {};
    void opts.now;
    const parts = [];
    if (meta.model_selected) parts.push('Selected: ' + meta.model_selected);
    const resolvedText = meta.model_id ? prettyModelName(meta.model_id) : '';
    if (resolvedText) parts.push('Resolved: ' + resolvedText);
    const lastTurnText = meta.model_last_turn ? prettyModelName(meta.model_last_turn) : '';
    if (lastTurnText) parts.push('Last turn: ' + lastTurnText);
    if (meta.model_source) {
      parts.push(
        meta.model_source === 'db:restore'
          ? 'Source: restored from CTM db (awaiting live signal)'
          : 'Source: ' + meta.model_source.split(':').join(' ')
      );
    }
    const observedAtMs = Number(meta.model_observed_at) || 0;
    if (observedAtMs > 0) {
      const d = new Date(observedAtMs);
      const hh = String(d.getHours()).padStart(2, '0');
      const mm = String(d.getMinutes()).padStart(2, '0');
      parts.push('as of ' + hh + ':' + mm);
    }
    return parts.join(' · ');
  }

  return {
    prettyModelName,
    classifySelection,
    headline,
    title,
  };
});
