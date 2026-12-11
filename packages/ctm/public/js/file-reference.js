(function initFileReference(root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.CTMFileReference = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function buildFileReference() {
  'use strict';

  const EXTENSIONS = new Set((
    'md markdown mdown txt rst adoc html htm jsx js ts tsx mjs cjs json py rb go rs java cpp cc hpp cs php swift kt scala sh bash zsh yaml yml toml ini css scss less sql vue svelte lua dart'
  ).split(' '));
  const SCHEME_RE = /^[a-z][a-z0-9+.-]*:/i;
  const URI_SCHEME_RE = /^[a-z][a-z0-9+.-]*:\/\//i;
  const MAX_SCAN = 8192;

  function extension(path) {
    const match = String(path || '').toLowerCase().match(/\.([a-z0-9]+)$/);
    return match ? match[1] : '';
  }

  function splitLineColumn(value, fallbackLine = 1, opts = {}) {
    let raw = String(value || '').trim();
    let fragment = '';
    const hash = opts.destinationKind === 'filesystem' ? -1 : raw.indexOf('#');
    if (hash >= 0) { fragment = raw.slice(hash + 1); raw = raw.slice(0, hash); }
    let line = Math.max(1, Number(fallbackLine) || 1);
    let column = null;
    const match = raw.match(/^(.*):(\d+):(\d+)$/);
    if (match) {
      raw = match[1]; line = Math.max(1, Number(match[2]) || 1); column = Math.max(1, Number(match[3]) || 1);
    } else {
      const lineMatch = raw.match(/^(.*):(\d+)$/);
      if (lineMatch) { raw = lineMatch[1]; line = Math.max(1, Number(lineMatch[2]) || 1); }
    }
    return { path: raw, line, column, fragment };
  }

  function unsupported(value) {
    const raw = String(value || '').trim();
    return !raw || URI_SCHEME_RE.test(raw) || SCHEME_RE.test(raw) && !/^[A-Za-z]:[\\/]/.test(raw);
  }

  function validPath(value, opts) {
    const parsed = splitLineColumn(value, 1, opts);
    const ext = extension(parsed.path);
    const stem = ext ? parsed.path.slice(0, -(ext.length + 1)) : '';
    return !!stem && EXTENSIONS.has(ext) && !unsupported(parsed.path);
  }

  function reference(pathValue, displayText, start, end, provenance, extra = {}) {
    const parsed = splitLineColumn(pathValue, 1, extra);
    if (!validPath(pathValue, extra)) return null;
    const raw = String(pathValue || '').trim();
    const result = {
      raw,
      rawText: raw,
      path: parsed.path,
      line: parsed.line,
      col: parsed.column,
      label: displayText == null ? raw : String(displayText),
      displayText: displayText == null ? raw : String(displayText),
      column: parsed.column,
      provenance: provenance || 'plain-text',
      start,
      end,
    };
    if (parsed.fragment) result.fragment = parsed.fragment;
    return Object.assign(result, extra);
  }

  function trimSentence(value) {
    let out = String(value || '').trim();
    while (/[.,;!?]$/.test(out)) out = out.slice(0, -1);
    return out;
  }

  function markdownReferences(source) {
    const refs = [];
    const spans = [];
    const re = /\[([^\]\n]+)\]\(\s*(<[^>\n]+>|[^\n]*?(?:\([^\n]*?\)[^\n]*?)?)\s*\)/g;
    let match;
    while ((match = re.exec(source))) {
      spans.push({ start: match.index, end: match.index + match[0].length });
      let destination = match[2].trim();
      if (destination.startsWith('<') && destination.endsWith('>')) destination = destination.slice(1, -1).trim();
      if (destination.startsWith('"') && destination.endsWith('"')) destination = destination.slice(1, -1);
      if (destination.startsWith("'") && destination.endsWith("'")) destination = destination.slice(1, -1);
      if (unsupported(destination) || !validPath(destination)) continue;
      const targetStart = match.index;
      const targetEnd = match.index + match[0].length;
      refs.push(reference(destination, match[1], targetStart, targetEnd, 'markdown', { destination }));
    }
    return { refs: refs.filter(Boolean), spans };
  }

  function plainReferences(source, reservedSpans) {
    const refs = [];
    const reserved = Array.isArray(reservedSpans) ? reservedSpans : [];
    const limit = Math.min(String(source || '').length, MAX_SCAN);
    let reservedIndex = 0;
    let i = 0;
    while (i < limit) {
      while (reservedIndex < reserved.length && reserved[reservedIndex].end <= i) reservedIndex++;
      const span = reserved[reservedIndex];
      if (span && i >= span.start) {
        i = span.end;
        continue;
      }
      const ch = source[i];
      const uri = source.slice(i, limit).match(/^[a-z][a-z0-9+.-]*:(?=\/\/|[^0-9])/i);
      if (uri) {
        while (i < limit && !/[\s<>]/.test(source[i])) i++;
        continue;
      }
      if (ch === '[' && /^\[[^\]\n]+\]\(/.test(source.slice(i))) { i++; continue; }
      let start = i;
      let end = i;
      let quote = '';
      if (ch === '"' || ch === "'" || ch === String.fromCharCode(96)) {
        quote = ch; start = i + 1; end = source.indexOf(ch, start);
        if (end < 0 || end > limit) { i++; continue; }
      } else {
        if (!/[\p{L}\p{N}_~/.\-]/u.test(ch)) { i++; continue; }
        end = start;
        let parens = 0;
        while (end < limit && !/[\s<>"'\x60]/.test(source[end])) {
          const c = source[end];
          if (c === '(') parens++;
          else if (c === ')') {
            if (parens > 0) parens--;
            else break;
          }
          if (parens === 0 && /[\],};!?]/.test(c)) break;
          end++;
        }
        while (end > start && /[.,;!?]/.test(source[end - 1])) end--;
      }
      const token = source.slice(start, end);
      if (token && validPath(token)) {
        const ref = reference(token, token, start, end, 'plain-text');
        if (ref) refs.push(ref);
        i = Math.max(end, i + 1);
      } else i = Math.max(end, i + 1);
    }
    return refs;
  }

  function tracebackReferences(source) {
    const refs = [];
    const re = /\bFile "([^"]+\.\w+)", line (\d+)/g;
    let match;
    while ((match = re.exec(source))) {
      const destination = match[1] + ":" + match[2];
      if (!validPath(destination)) continue;
      refs.push(reference(destination, match[0], match.index, match.index + match[0].length, 'plain-text', { traceback: true }));
    }
    return refs.filter(Boolean);
  }

  function findReferences(value) {
    const source = String(value || '');
    if (source.length > MAX_SCAN) return [];
    const markdown = markdownReferences(source);
    const all = markdown.refs.concat(plainReferences(source, markdown.spans), tracebackReferences(source));
    all.sort((a, b) => a.start - b.start || b.end - a.end);
    const out = [];
    let lastEnd = -1;
    for (const ref of all) {
      if (ref.start < lastEnd) continue;
      out.push(ref); lastEnd = ref.end;
    }
    return out;
  }

  function splitReference(raw, fallbackLine) {
    const value = trimSentence(raw);
    const parsed = splitLineColumn(value, fallbackLine);
    const out = { raw: value, path: parsed.path, line: parsed.line, col: parsed.column, label: value };
    if (parsed.fragment) out.fragment = parsed.fragment;
    return out;
  }

  function fromExplicitDestination(destination, displayText, provenance = 'structured', opts = {}) {
    const extra = Object.assign({ destination: String(destination) }, opts);
    if (unsupported(destination) || !validPath(destination, extra)) return null;
    return reference(destination, displayText, 0, String(displayText || '').length, provenance, extra);
  }

  return { EXTENSIONS, extension, splitReference, findReferences, fromExplicitDestination };
});
