'use strict';

// ============================================================
// Prompt reuse helpers — pure logic for the variable fill-in
// form and dynamic context. Activates the latent template_vars:
// parse {{name}}, {{name:default}}, {{name|a,b,c}} into form
// fields; substitute values + dynamic {date}/{clipboard} tokens.
// Agent-native tokens (@file, !`cmd`) are passed through for the
// coding agent to resolve. Unit-tested (tests/prompt-reuse.test.js);
// also loaded in the browser as window.PromptReuse.
// ============================================================
(function (root, factory) {
  const api = factory();
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  if (root) root.PromptReuse = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {

  const RESERVED = new Set(['cursor']);

  function parseOne(inner) {
    // inner like "name", "name:default", "name|a,b,c"
    let name = inner, def = '', choices = null;
    const pipe = inner.indexOf('|');
    const colon = inner.indexOf(':');
    if (pipe !== -1) {
      name = inner.slice(0, pipe).trim();
      choices = inner.slice(pipe + 1).split(',').map(s => s.trim()).filter(Boolean);
      def = choices[0] || '';
    } else if (colon !== -1) {
      name = inner.slice(0, colon).trim();
      def = inner.slice(colon + 1).trim();
    } else {
      name = inner.trim();
    }
    return { name, default: def, choices };
  }

  function parseTemplateFields(text) {
    const out = [];
    const seen = new Set();
    const re = /\{\{\s*([^}]+?)\s*\}\}/g;
    let m;
    while ((m = re.exec(String(text || '')))) {
      const f = parseOne(m[1]);
      if (!f.name || RESERVED.has(f.name)) continue;
      if (seen.has(f.name)) continue;
      seen.add(f.name);
      out.push(f);
    }
    return out;
  }

  function formatDate(now) {
    const d = (now instanceof Date) ? now : (now ? new Date(now) : new Date());
    return d.toISOString().slice(0, 10);
  }

  function substituteTemplate(text, values, ctx) {
    const vals = values || {};
    const c = ctx || {};
    let out = String(text || '');
    // {{var}} / {{var:default}} / {{var|choices}}  and the {{cursor}} marker
    out = out.replace(/\{\{\s*([^}]+?)\s*\}\}/g, (_m, inner) => {
      const f = parseOne(inner);
      if (RESERVED.has(f.name)) return ''; // strip caret marker
      const v = vals[f.name];
      return (v === undefined || v === null || v === '') ? f.default : String(v);
    });
    // dynamic context tokens (single braces) resolved by CTM
    out = out.replace(/\{date\}/g, formatDate(c.now));
    out = out.replace(/\{clipboard\}/g, c.clipboard != null ? String(c.clipboard) : '');
    // @file and !`cmd` intentionally left for the coding agent to resolve.
    return out;
  }

  return { parseTemplateFields, substituteTemplate, formatDate };
});
