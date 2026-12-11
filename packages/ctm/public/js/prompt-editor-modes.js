'use strict';

// ============================================================
// Prompt editor mode helpers — pure logic for the dual-mode
// editor (Rich WYSIWYG default + Markdown source). Token
// estimation, {{variable}} extraction, and escape-safe markdown
// source highlighting. Unit-tested (tests/prompt-editor-modes.test.js);
// also loaded in the browser as window.PromptEditorModes.
// ============================================================
(function (root, factory) {
  const api = factory();
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  if (root) root.PromptEditorModes = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {

  function escapeHtml(s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }

  // Rough token estimate (~4 chars/token). Labeled as an estimate in the UI.
  function estimateTokens(text) {
    const t = String(text == null ? '' : text).trim();
    if (!t) return 0;
    return Math.ceil(t.length / 4);
  }

  // Ordered unique {{var}} names.
  function extractTemplateVars(text) {
    const out = [];
    const seen = new Set();
    const re = /\{\{\s*([a-zA-Z0-9_.-]+)\s*\}\}/g;
    let m;
    while ((m = re.exec(String(text || '')))) {
      if (!seen.has(m[1])) { seen.add(m[1]); out.push(m[1]); }
    }
    return out;
  }

  // Escape-safe syntax highlight for the Markdown source pane. Escapes the
  // whole string first, then wraps recognized tokens in <span> classes.
  // Order matters: shell-command before inline-code (shares backticks).
  function highlightMarkdownSource(md) {
    let s = escapeHtml(md);
    // headings: a whole line beginning with #..######
    s = s.replace(/^(#{1,6} [^\n]*)$/gm, '<span class="md-h">$1</span>');
    // dynamic shell context: !`cmd`
    s = s.replace(/!`[^`\n]+`/g, m => `<span class="md-ctx">${m}</span>`);
    // inline code: `code`
    s = s.replace(/`([^`\n]+)`/g, (_m, p1) => `<span class="md-code">\`${p1}\`</span>`);
    // template variables: {{var}}
    s = s.replace(/\{\{\s*[a-zA-Z0-9_.-]+\s*\}\}/g, m => `<span class="md-var">${m}</span>`);
    // dynamic file context: @path
    s = s.replace(/@[A-Za-z0-9_./-]+/g, m => `<span class="md-ctx">${m}</span>`);
    // bold: **text**
    s = s.replace(/\*\*([^*\n]+)\*\*/g, (_m, p1) => `<span class="md-bold">**${p1}**</span>`);
    return s;
  }

  // Inline {{variable}} chips for the rich (WYSIWYG) editor. decorateVarChips
  // wraps each {{name}} that lives in TEXT (never inside a tag/attribute) in an
  // atomic, non-editable chip span; stripVarChips reverses it. They round-trip
  // losslessly so the save path keeps seeing plain {{name}} text. decorate is
  // idempotent because it strips any existing chips first.
  const VAR_TOKEN_RE = /\{\{\s*[a-zA-Z0-9_.-]+\s*\}\}/g;
  const VAR_CHIP_RE = /<span class="pe-var-inline" contenteditable="false">([\s\S]*?)<\/span>/g;

  function stripVarChips(html) {
    return String(html == null ? '' : html).replace(VAR_CHIP_RE, '$1');
  }

  function decorateVarChips(html) {
    // Split on tags; only even segments are text and safe to rewrite.
    const parts = stripVarChips(html).split(/(<[^>]*>)/);
    for (let i = 0; i < parts.length; i += 2) {
      parts[i] = parts[i].replace(VAR_TOKEN_RE,
        m => `<span class="pe-var-inline" contenteditable="false">${m}</span>`);
    }
    return parts.join('');
  }

  return {
    escapeHtml, estimateTokens, extractTemplateVars, highlightMarkdownSource,
    decorateVarChips, stripVarChips,
  };
});
