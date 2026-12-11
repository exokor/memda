'use strict';

(function () {
  function esc(value) {
    if (typeof window.escHtml === 'function') return window.escHtml(value);
    return String(value == null ? '' : value).replace(/[&<>"']/g, function (ch) {
      return ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch];
    });
  }

  function inline(text) {
    return esc(text)
      .replace(/!\[([^\]]*)\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g, '<img src="$2" alt="$1" loading="lazy">')
      .replace(/\[([^\]]+)\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g, '<a href="$2" target="_blank" rel="noopener noreferrer">$1</a>')
      .replace(/`([^`]+)`/g, '<code>$1</code>')
      .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
      .replace(/\*([^*]+)\*/g, '<em>$1</em>');
  }

  function tableCells(line) {
    const text = String(line || '').trim().replace(/^\|/, '').replace(/\|$/, '');
    return text.split('|').map((cell) => cell.trim());
  }

  function isTableDivider(line) {
    return /^\s*\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)+\|?\s*$/.test(String(line || ''));
  }

  function parseMarkdown(value) {
    const text = String(value == null ? '' : value).replace(/\r\n?/g, '\n');
    const blocks = [];
    const lines = text.split('\n');
    let i = 0;
    while (i < lines.length) {
      if (!lines[i].trim()) { i += 1; continue; }
      const fence = lines[i].match(/^```([a-z0-9_-]+)?\s*$/i);
      if (fence) {
        i += 1;
        const code = [];
        while (i < lines.length && !/^```\s*$/.test(lines[i])) {
          code.push(lines[i]);
          i += 1;
        }
        if (i < lines.length) i += 1;
        const lang = fence[1] ? ' class="language-' + esc(fence[1]) + '"' : '';
        blocks.push('<pre><code' + lang + '>' + esc(code.join('\n')) + '</code></pre>');
        continue;
      }
      if (/^\s{0,3}#{1,6}\s+/.test(lines[i])) {
        const match = lines[i].match(/^\s{0,3}(#{1,6})\s+(.+)$/);
        const level = Math.min(6, match[1].length);
        blocks.push('<h' + level + '>' + inline(match[2]) + '</h' + level + '>');
        i += 1;
        continue;
      }
      if (/^\s{0,3}(?:-{3,}|\*{3,}|_{3,})\s*$/.test(lines[i])) {
        blocks.push('<hr>');
        i += 1;
        continue;
      }
      if (lines[i + 1] && /\|/.test(lines[i]) && isTableDivider(lines[i + 1])) {
        const headers = tableCells(lines[i]);
        i += 2;
        const body = [];
        while (i < lines.length && /\|/.test(lines[i]) && lines[i].trim()) {
          body.push(tableCells(lines[i]));
          i += 1;
        }
        blocks.push('<table><thead><tr>' + headers.map((cell) => '<th>' + inline(cell) + '</th>').join('') + '</tr></thead>'
          + '<tbody>' + body.map((row) => '<tr>' + headers.map((_, index) => '<td>' + inline(row[index] || '') + '</td>').join('') + '</tr>').join('') + '</tbody></table>');
        continue;
      }
      if (/^\s*[-*]\s+/.test(lines[i])) {
        const items = [];
        while (i < lines.length && /^\s*[-*]\s+/.test(lines[i])) {
          items.push('<li>' + inline(lines[i].replace(/^\s*[-*]\s+/, '')) + '</li>');
          i += 1;
        }
        blocks.push('<ul>' + items.join('') + '</ul>');
        continue;
      }
      if (/^\s*\d+\.\s+/.test(lines[i])) {
        // CommonMark: a numbered list keeps the SOURCE number of its first item
        // (`<ol start="N">`), so `3. x` renders "3." — and a single blank line
        // between items is a LOOSE list, not two one-item lists (which is what
        // rendered "1. a\n\n2. b" as "1." then "1.").
        const startNumber = Number(lines[i].match(/^\s*(\d+)\.\s+/)[1]);
        const items = [];
        while (i < lines.length) {
          const match = lines[i].match(/^\s*\d+\.\s+(.*)$/);
          if (match) {
            items.push('<li>' + inline(match[1].trim()) + '</li>');
            i += 1;
            continue;
          }
          if (!String(lines[i] || '').trim() && i + 1 < lines.length && /^\s*\d+\.\s+/.test(lines[i + 1])) {
            i += 1;
            continue;
          }
          break;
        }
        // The phone paints numbers with a CSS counter (public/m/app.css `mobile-list`) that ignores
        // `start`, so seed that counter as well.
        const startAttr = Number.isInteger(startNumber) && startNumber !== 1 ? ' start="' + startNumber + '" style="counter-reset: mobile-list ' + (startNumber - 1) + '"' : '';
        blocks.push('<ol' + startAttr + '>' + items.join('') + '</ol>');
        continue;
      }
      if (/^\s*>\s?/.test(lines[i])) {
        const quote = [];
        while (i < lines.length && /^\s*>\s?/.test(lines[i])) {
          quote.push(lines[i].replace(/^\s*>\s?/, ''));
          i += 1;
        }
        blocks.push('<blockquote><p>' + inline(quote.join('\n')).replace(/\n/g, '<br>') + '</p></blockquote>');
        continue;
      }
      const para = [];
      while (i < lines.length && lines[i].trim() && !/^```/.test(lines[i]) && !/^\s*[-*]\s+/.test(lines[i])) {
        para.push(lines[i]);
        i += 1;
      }
      blocks.push('<p>' + inline(para.join('\n')).replace(/\n/g, '<br>') + '</p>');
    }
    return blocks.join('\n');
  }

  function safeUrlAttribute(value, attrName) {
    const raw = String(value || '').trim();
    if (!raw) return true;
    if (/^(#|\/(?!\/)|\.{1,2}\/)/.test(raw)) return true;
    let url;
    try {
      url = new URL(raw, window.location.origin);
    } catch {
      return false;
    }
    const protocol = url.protocol.toLowerCase();
    if (attrName === 'src' && protocol === 'data:') {
      return /^data:image\/(?:png|jpe?g|gif|webp);base64,/i.test(raw);
    }
    return protocol === 'http:' || protocol === 'https:' || protocol === 'mailto:' || protocol === 'tel:';
  }

  function sanitize(html) {
    const template = document.createElement('template');
    template.innerHTML = String(html == null ? '' : html);
    const forbidden = new Set(['script', 'style', 'head', 'link', 'base', 'meta', 'title', 'iframe', 'object', 'embed']);
    template.content.querySelectorAll('*').forEach(function (node) {
      if (forbidden.has(node.tagName.toLowerCase())) {
        node.remove();
        return;
      }
      Array.from(node.attributes).forEach(function (attr) {
        const name = attr.name.toLowerCase();
        const value = String(attr.value || '').trim();
        if (name.startsWith('on')) node.removeAttribute(attr.name);
        if ((name === 'href' || name === 'src' || name === 'xlink:href') && !safeUrlAttribute(value, name === 'xlink:href' ? 'href' : name)) {
          node.removeAttribute(attr.name);
        }
      });
    });
    return template.innerHTML;
  }

  if (!window.marked) window.marked = { parse: parseMarkdown };
  window.__CTM_LOCAL_MARKDOWN_FALLBACK__ = true;
  if (!window.DOMPurify) {
    window.DOMPurify = {
      sanitize,
      addHook: function () {},
      __ctmLocalFallback: true,
    };
  }
  if (!window.hljs) {
    window.hljs = {
      getLanguage: function () { return false; },
      highlight: function (value) { return { value: esc(value) }; },
      highlightElement: function () {},
      __ctmLocalFallback: true,
    };
  }
})();
