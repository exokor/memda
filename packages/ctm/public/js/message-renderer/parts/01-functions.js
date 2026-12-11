// @split-browser-generated v2 wrapper
(function (C) {
'use strict';
const S = C.S, P = C.parts;
/* @split-statement s0007 */

  function _imageApiUrlForLocalPath(src) {
    const value = String(src || '').trim().replace(/^<|>$/g, '');
    const match = value.match(/(?:^|[\\/])images[\\/]+([^\\/?:#]+\.(?:png|jpe?g|gif|webp|svg))(?:[?#].*)?$/i);
    if (!match) return null;
    return '/api/images/file/' + encodeURIComponent(match[1]);
  }/* @split-end s0007 */
/* @split-statement s0011 */

  function _stripWrappingQuotes(value) {
    let text = String(value || '').trim();
    if (!text) return '';
    if (text[0] === '<' && text[text.length - 1] === '>') text = text.slice(1, -1).trim();
    const first = text[0];
    const last = text[text.length - 1];
    if ((first === '"' && last === '"') || (first === "'" && last === "'")) text = text.slice(1, -1);
    return text.replace(/\\"/g, '"').replace(/\\'/g, "'").trim();
  }/* @split-end s0011 */
/* @split-statement s0012 */

  function _basenameFromReference(value) {
    let text = _stripWrappingQuotes(value);
    if (!text) return '';
    try {
      if (/^https?:\/\//i.test(text) || /^file:\/\//i.test(text)) text = new URL(text).pathname || text;
    } catch {}
    try { text = decodeURIComponent(text); } catch {}
    return String(text || '').replace(/[?#].*$/g, '').split(/[\\/]/).filter(Boolean).pop() || '';
  }/* @split-end s0012 */
/* @split-statement s0013 */

  function _imageApiUrlForReference(value) {
    const raw = _stripWrappingQuotes(value);
    if (!raw) return '';
    if (/^data:image\//i.test(raw)) return S._SAFE_INLINE_IMAGE_DATA_RE.test(raw) ? raw : '';
    if (/^\/api\/(?:images\/file|sessions\/[^/]+\/images)\//i.test(raw)) return raw;
    try {
      if (/^https?:\/\//i.test(raw)) {
        const u = new URL(raw);
        if (/\/api\/(?:images\/file|sessions\/[^/]+\/images)\//i.test(u.pathname)) return u.pathname + u.search;
      }
      if (/^file:\/\//i.test(raw)) {
        const u = new URL(raw);
        const api = _imageApiUrlForLocalPath(u.pathname || '');
        if (api) return api;
      }
    } catch {}
    const api = _imageApiUrlForLocalPath(raw);
    if (api) return api;
    const basename = _basenameFromReference(raw);
    if (basename && S._IMAGE_REF_EXT_RE.test(basename)) return '/api/images/file/' + encodeURIComponent(basename);
    return '';
  }/* @split-end s0013 */
/* @split-statement s0014 */

  function _imageReferenceKey(value) { const api = _imageApiUrlForReference(value); // Key the SERVED file, not the URL spelling
    const served = api && api.match(/^\/api\/(?:images\/file|sessions\/[^/]+\/images)\/([^/?#]+)/i);
    if (served) { try { return 'image:' + decodeURIComponent(served[1]).toLowerCase(); } catch { /* HANDLE: malformed percent-escape keys on the raw name */ return 'image:' + served[1].toLowerCase(); } }
    return (api || _stripWrappingQuotes(value)).replace(/[?#].*$/g, '').toLowerCase();
  }/* @split-end s0014 */
/* @split-statement s0015 */

  function _labelNumber(label) {
    const m = String(label || '').match(/\[Image #(\d+)\]/i);
    return m ? Number(m[1]) : 0;
  }/* @split-end s0015 */
/* @split-statement s0016 */

  function _nextImageLabel(existing) {
    let max = 0;
    for (const item of existing || []) max = Math.max(max, _labelNumber(item && item.label));
    return '[Image #' + (max + 1) + ']';
  }/* @split-end s0016 */
/* @split-statement s0017 */

  function _splitImageReferenceList(value) {
    const text = String(value || '');
    const refs = [];
    const quoted = /"((?:\\.|[^"])*)"|'((?:\\.|[^'])*)'/g;
    let match;
    while ((match = quoted.exec(text))) refs.push(match[1] || match[2] || '');
    if (refs.length) return refs;
    return text.split(',').map(part => part.trim()).filter(Boolean);
  }/* @split-end s0017 */
/* @split-statement s0018 */

  function _attachmentReferenceValue(item) {
    if (typeof item === 'string') return item;
    if (!item || typeof item !== 'object') return '';
    return item.url || item.previewUrl || item.preview_url || item.data || item.path || item.file_path || item.filename || item.name || '';
  }/* @split-end s0018 */
/* @split-statement s0019 */

  function _attachmentLooksImage(item) {
    if (typeof item === 'string') return !!_imageApiUrlForReference(item);
    if (!item || typeof item !== 'object') return false;
    const kind = String(item.kind || item.type || item.mediaType || item.mimeType || item.mime_type || '').toLowerCase();
    if (kind.includes('image')) return true;
    return S._IMAGE_REF_EXT_RE.test(String(_attachmentReferenceValue(item) || ''));
  }/* @split-end s0019 */
/* @split-statement s0020 */

  function _messagePlainText(message) {
    const direct = message.text ?? message.message ?? message.content ?? '';
    if (typeof direct === 'string') return direct;
    if (Array.isArray(direct)) {
      return direct.map((part) => {
        if (typeof part === 'string') return part;
        if (!part || typeof part !== 'object') return '';
        return part.text || part.content || part.message || '';
      }).filter(Boolean).join('\n');
    }
    if (direct && typeof direct === 'object') return direct.text || direct.message || '';
    return '';
  }/* @split-end s0020 */
/* @split-statement s0021 */

  function _addImageAttachment(out, seen, value, label, source) {
    const ref = _stripWrappingQuotes(value);
    const src = _imageApiUrlForReference(ref);
    if (!src) return null;
    const key = _imageReferenceKey(ref) || src;
    if (seen.has(key)) return null;
    seen.add(key);
    const item = {
      label: label || _nextImageLabel(out),
      src,
      href: src,
      filename: _basenameFromReference(ref) || _basenameFromReference(src),
      source: source || 'text',
    };
    out.push(item);
    return item;
  }/* @split-end s0021 */
/* @split-statement s0028 */

  function _messageTextForDisplay(text) {
    return S.MR.stripImageAttachmentMetadata(text);
  }/* @split-end s0028 */
/* @split-statement s0030 */ // A USER card's paste wrapper → a literal fenced `text` block; typed text around it still renders as markdown, assistant rows never call this
  function _appendReviewAttachmentsHtml(message) {
    const html = S.MR.renderImageAttachmentsHtml(message);
    return html ? html : '';
  }/* @split-end s0030 */
/* @split-statement s0031 */

  function _formatDisplayTextHtml(text, emptyHtml) {
    const displayText = _messageTextForDisplay(text);
    if (displayText) return S.MR.formatMsgText(displayText);
    return emptyHtml || '';
  }/* @split-end s0031 */
/* @split-statement s0032 */

  function _normalizeMarkdownImageSources(text) {
    return String(text || '').replace(/!\[([^\]]*)\]\(([^)\s]+|<[^>]+>)\)/g, (all, alt, src) => {
      const apiUrl = _imageApiUrlForLocalPath(src);
      if (!apiUrl) return all;
      return `![${alt}](${apiUrl})`;
    });
  }/* @split-end s0032 */
/* @split-statement s0033 */

  function _restoreToolBadges(html, badges) {
    return String(html || '').replace(/%%TOOLBADGE_(\d+)%%/g, (_, i) => `<span class="tool-badge">${escHtml(badges[i])}</span>`);
  }/* @split-end s0033 */
/* @split-statement s0034 */

  function _hasMeaningfulMarkdownContent(node) {
    if (!node) return false;
    if (node.nodeType === 3) return !!String(node.textContent || '').trim();
    if (node.nodeType !== 1 && node.nodeType !== 11) return false;

    if (node.nodeType === 1) {
      const tag = String(node.tagName || '').toLowerCase();
      if (tag === 'hr' || tag === 'br') return false;
      if (tag === 'img' || tag === 'svg' || tag === 'canvas' || tag === 'video') return true;
      if (String(node.textContent || '').trim()) return true;
    }

    const children = node.childNodes || [];
    for (let i = 0; i < children.length; i += 1) {
      if (_hasMeaningfulMarkdownContent(children[i])) return true;
    }
    return false;
  }/* @split-end s0034 */
/* @split-statement s0035 */

  function _isMarkdownWhitespaceNode(node) {
    return !!node && node.nodeType === 3 && !String(node.textContent || '').trim();
  }/* @split-end s0035 */
/* @split-statement s0036 */

  function _isMarkdownSpacerNode(node) {
    return !!node
      && node.nodeType === 1
      && String(node.tagName || '').toLowerCase() === 'br';
  }/* @split-end s0036 */
/* @split-statement s0037 */

  function _isMarkdownSeparatorNode(node) {
    return !!node
      && node.nodeType === 1
      && String(node.tagName || '').toLowerCase() === 'hr';
  }/* @split-end s0037 */
/* @split-statement s0038 */

  function _isMarkdownHeadingNode(node) {
    return !!node
      && node.nodeType === 1
      && /^h[1-6]$/.test(String(node.tagName || '').toLowerCase());
  }/* @split-end s0038 */
/* @split-statement s0039 */

  function _markdownSignificantSibling(node, fromEnd) {
    let sibling = node ? (fromEnd ? node.previousSibling : node.nextSibling) : null;
    while (sibling) {
      if (_isMarkdownWhitespaceNode(sibling) || _isMarkdownSpacerNode(sibling)) {
        sibling = fromEnd ? sibling.previousSibling : sibling.nextSibling;
        continue;
      }
      return sibling;
    }
    return null;
  }/* @split-end s0039 */
/* @split-statement s0040 */

  function _removeEdgeMarkdownSeparators(root, fromEnd) {
    let node = fromEnd ? root.lastChild : root.firstChild;
    const removable = [];
    let sawSeparator = false;

    while (node) {
      const next = fromEnd ? node.previousSibling : node.nextSibling;
      if (_isMarkdownWhitespaceNode(node) || _isMarkdownSpacerNode(node)) {
        removable.push(node);
        node = next;
        continue;
      }
      if (_isMarkdownSeparatorNode(node)) {
        sawSeparator = true;
        removable.push(node);
        node = next;
        continue;
      }
      break;
    }

    if (!sawSeparator) return;
    for (let i = 0; i < removable.length; i += 1) removable[i].remove();
  }/* @split-end s0040 */
/* @split-statement s0041 */

  function _removeHeadingAdjacentSeparators(root) {
    const topLevelNodes = Array.from(root.childNodes || []);
    for (const child of topLevelNodes) {
      if (!_isMarkdownSeparatorNode(child)) continue;
      const prev = _markdownSignificantSibling(child, true);
      const next = _markdownSignificantSibling(child, false);
      if (_isMarkdownHeadingNode(prev) || _isMarkdownHeadingNode(next)) child.remove();
    }
  }/* @split-end s0041 */
/* @split-statement s0042 */

  function _pruneEmptyMarkdownWrappers(root) {
    if (!root || !root.querySelectorAll) return;
    const candidates = Array.from(root.querySelectorAll('p,div,span'));
    for (let i = candidates.length - 1; i >= 0; i -= 1) {
      const el = candidates[i];
      if (!_hasMeaningfulMarkdownContent(el)) el.remove();
    }
  }/* @split-end s0042 */
/* @split-statement s0043 */

  function _cleanupMarkdownArtifacts(root) {
    if (!root) return;

    const children = root.childNodes || [];
    let hasMeaningfulContent = false;
    for (let i = 0; i < children.length; i += 1) {
      if (_hasMeaningfulMarkdownContent(children[i])) {
        hasMeaningfulContent = true;
        break;
      }
    }

    if (!hasMeaningfulContent) {
      if (root.querySelectorAll) {
        const separators = root.querySelectorAll('hr,br');
        for (let i = 0; i < separators.length; i += 1) separators[i].remove();
      }
      _pruneEmptyMarkdownWrappers(root);
      return;
    }

    _removeEdgeMarkdownSeparators(root, false);
    _removeEdgeMarkdownSeparators(root, true);
    _removeHeadingAdjacentSeparators(root);

    let sawSeparatorInRun = false;
    const topLevelNodes = Array.prototype.slice.call(root.childNodes || []);
    for (let i = 0; i < topLevelNodes.length; i += 1) {
      const child = topLevelNodes[i];
      const isWhitespaceText = _isMarkdownWhitespaceNode(child);
      const isSeparator = _isMarkdownSeparatorNode(child);
      const isSpacer = _isMarkdownSpacerNode(child);

      if (isSeparator) {
        if (sawSeparatorInRun) child.remove();
        sawSeparatorInRun = true;
        continue;
      }

      if (isWhitespaceText || isSpacer) continue;
      sawSeparatorInRun = false;
    }

    _pruneEmptyMarkdownWrappers(root);
  }/* @split-end s0043 */
/* @split-statement s0044 */

  function _cleanupMarkdownHtml(html) {
    if (typeof document === 'undefined') return html;
    const template = document.createElement('template');
    template.innerHTML = String(html || '');
    _cleanupMarkdownArtifacts(template.content);
    return template.innerHTML;
  }/* @split-end s0044 */
/* @split-statement s0045 */

  function _formatFallbackInline(text, badges) {
    let html = escHtml(text);
    html = html.replace(/`([^`\n]+)`/g, '<code>$1</code>');
    html = html.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
    html = html.replace(/\*([^*\n]+)\*/g, '<em>$1</em>');
    return _restoreToolBadges(html, badges);
  }/* @split-end s0045 */
/* @split-statement s0046 */

  function _formatFallbackInlineLines(lines, badges) {
    return (Array.isArray(lines) ? lines : [lines])
      .map(line => _formatFallbackInline(line, badges))
      .join('<br>');
  }/* @split-end s0046 */
/* @split-statement s0047 */

  function _splitMarkdownTableRow(line) {
    return String(line || '')
      .trim()
      .replace(/^\|/, '')
      .replace(/\|$/, '')
      .split('|')
      .map(cell => cell.trim());
  }/* @split-end s0047 */
/* @split-statement s0048 */

  function _isMarkdownTableSeparator(line) {
    const cells = _splitMarkdownTableRow(line);
    return cells.length > 1 && cells.every(cell => /^:?-{3,}:?$/.test(cell));
  }/* @split-end s0048 */
/* @split-statement s0049 */

  function _looksLikeMarkdownTableRow(line) {
    return /^\s*\|.*\|\s*$/.test(String(line || '')) && _splitMarkdownTableRow(line).length > 1;
  }/* @split-end s0049 */
/* @split-statement s0050 */

  function _isMarkdownHorizontalRule(line) {
    return /^\s{0,3}([-*_])(?:\s*\1){2,}\s*$/.test(String(line || ''));
  }/* @split-end s0050 */
/* @split-statement s0051 */

  function _unorderedListMatch(line) {
    return String(line || '').match(/^\s{0,3}[-*+]\s+(.+)$/);
  }/* @split-end s0051 */
/* @split-statement s0052 */

  function _orderedListMatch(line) {
    return String(line || '').match(/^\s{0,3}(\d+)[.)]\s+(.+)$/);
  }/* @split-end s0052 */
/* @split-statement s0053 */

  function _isFallbackBlockStart(line) {
    return _isMarkdownHorizontalRule(line) ||
      _unorderedListMatch(line) ||
      _orderedListMatch(line) ||
      _looksLikeMarkdownTableRow(line) ||
      /^```/.test(String(line || '')) ||
      /^(#{1,4})\s+(.+)$/.test(String(line || '')) ||
      /^\s{0,3}>\s?/.test(String(line || ''));
  }/* @split-end s0053 */
/* @split-statement s0054 */

  function _collectFallbackList(lines, start, ordered, badges) {
    const items = [];
    const matcher = ordered ? _orderedListMatch : _unorderedListMatch;
    // CommonMark numbers an ordered list from its FIRST source ordinal, so
    // `3. x` must render `<ol start="3">` rather than a bare `<ol>`.
    const firstMatch = ordered ? _orderedListMatch(lines[start]) : null;
    const startNumber = firstMatch ? Number(firstMatch[1]) : 1;
    let i = start;
    while (i < lines.length) {
      const match = matcher(lines[i]);
      if (!match && ordered && !String(lines[i] || '').trim()) {
        // A single blank line between ordered items is a CommonMark LOOSE list
        // (one <ol>), never two one-item lists that each restart at 1.
        const next = lines[i + 1];
        if (next !== undefined && _orderedListMatch(next)) { i += 1; continue; }
      }
      if (!match) break;
      const itemLines = [ordered ? match[2] : match[1]];
      i += 1;
      while (i < lines.length) {
        const next = lines[i] || '';
        if (!next.trim() || _isFallbackBlockStart(next)) break;
        if (/^\s{2,}\S/.test(next)) {
          itemLines.push(next.trim());
          i += 1;
          continue;
        }
        break;
      }
      items.push(`<li>${_formatFallbackInlineLines(itemLines, badges)}</li>`);
    }
    const tag = ordered ? 'ol' : 'ul';
    // The phone paints numbers with a CSS counter (public/m/app.css `mobile-list`), which ignores
    // `start`, so seed that counter too or a list that starts at 2 still draws "1.".
    const startAttr = ordered && Number.isInteger(startNumber) && startNumber !== 1 ? ` start="${startNumber}" style="counter-reset: mobile-list ${startNumber - 1}"` : '';
    return {
      html: `<${tag}${startAttr}>${items.join('')}</${tag}>`,
      nextIndex: Math.max(start, i) - 1,
    };
  }/* @split-end s0054 */
/* @split-statement s0055 */

  function _formatFallbackMarkdown(text, badges) {
    const lines = String(text || '').replace(/\r\n?/g, '\n').split('\n');
    const out = [];
    let paragraph = [];

    function flushParagraph() {
      if (!paragraph.length) return;
      out.push(`<p>${_formatFallbackInlineLines(paragraph, badges)}</p>`);
      paragraph = [];
    }

    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i] || '';
      const fence = line.match(/^```(\w*)\s*$/);
      if (fence) {
        flushParagraph();
        const code = [];
        i += 1;
        while (i < lines.length && !/^```\s*$/.test(lines[i] || '')) {
          code.push(lines[i] || '');
          i += 1;
        }
        out.push(`<pre><code>${escHtml(code.join('\n').replace(/^\n|\n$/g, ''))}</code></pre>`);
        continue;
      }

      if (_looksLikeMarkdownTableRow(line) && _isMarkdownTableSeparator(lines[i + 1] || '')) {
        flushParagraph();
        const headers = _splitMarkdownTableRow(line);
        i += 2;
        const rows = [];
        while (i < lines.length && _looksLikeMarkdownTableRow(lines[i])) {
          rows.push(_splitMarkdownTableRow(lines[i]));
          i += 1;
        }
        i -= 1;
        const columnCount = Math.max(headers.length, ...rows.map(row => row.length));
        const headHtml = headers.concat(Array(Math.max(0, columnCount - headers.length)).fill(''))
          .map(cell => `<th>${_formatFallbackInline(cell, badges)}</th>`)
          .join('');
        const bodyHtml = rows.map(row => {
          const cells = row.concat(Array(Math.max(0, columnCount - row.length)).fill(''));
          return `<tr>${cells.slice(0, columnCount).map(cell => `<td>${_formatFallbackInline(cell, badges)}</td>`).join('')}</tr>`;
        }).join('');
        out.push(`<table><thead><tr>${headHtml}</tr></thead><tbody>${bodyHtml}</tbody></table>`);
        continue;
      }

      if (_isMarkdownHorizontalRule(line)) {
        flushParagraph();
        out.push('<hr>');
        continue;
      }

      const unordered = _unorderedListMatch(line);
      if (unordered) {
        flushParagraph();
        const list = _collectFallbackList(lines, i, false, badges);
        out.push(list.html);
        i = list.nextIndex;
        continue;
      }

      const ordered = _orderedListMatch(line);
      if (ordered) {
        flushParagraph();
        const list = _collectFallbackList(lines, i, true, badges);
        out.push(list.html);
        i = list.nextIndex;
        continue;
      }

      if (/^\s{0,3}>\s?/.test(line)) {
        flushParagraph();
        const quoteLines = [];
        while (i < lines.length && /^\s{0,3}>\s?/.test(lines[i] || '')) {
          quoteLines.push(String(lines[i] || '').replace(/^\s{0,3}>\s?/, ''));
          i += 1;
        }
        i -= 1;
        out.push(`<blockquote><p>${_formatFallbackInlineLines(quoteLines, badges)}</p></blockquote>`);
        continue;
      }

      const heading = line.match(/^(#{1,4})\s+(.+)$/);
      if (heading) {
        flushParagraph();
        const level = heading[1].length;
        out.push(`<h${level}>${_formatFallbackInline(heading[2], badges)}</h${level}>`);
        continue;
      }

      if (!line.trim()) {
        flushParagraph();
        continue;
      }
      paragraph.push(line);
    }
    flushParagraph();

    let html = out.join('\n');
    if (typeof DOMPurify !== 'undefined') html = DOMPurify.sanitize(html);
    return _cleanupMarkdownHtml(html);
  }/* @split-end s0055 */
/* @split-statement s0061 */

  // The skill NAME is the LAST directory segment of a skill envelope's path
  // (the FIRST segment showed "Users" for a home-directory skills path); a
  // trailing /SKILL.md or slash reduces to the directory name. No marker
  // literal lives here (provenance-lint): this only splits a captured path.
  function _skillNameFromPath(pathText) {
    // The one copy of the path rules -- required through this file's own Node loader
    // (public/js/message-renderer.js sets S.__require, like init/01.js uses), the page's classic-script
    // global in the browser. A bare require() here is not the split producer's encoding (oss export proof).
    const fsp = (typeof S.__require === 'function' ? S.__require('./core/fs-path.js') : null)
      || ((typeof window !== 'undefined' && window.CtmFsPath) || null);
    const cleaned = String(pathText || '').trim().replace(/\/SKILL\.md$/i, '');
    return fsp ? (fsp.baseName(cleaned, fsp.flavorForPath(cleaned)) || '') : '';
  }/* @split-end s0061 */
/* @split-statement s0065 */

  function _codexWarningInfo(text) {
    const raw = String(text || '').trim();
    if (!raw) return null;
    for (const rule of S._CODEX_WARNING_RULES) {
      if (rule.pattern.test(raw)) return { id: rule.id, label: rule.label };
    }
    return null;
  }/* @split-end s0065 */
/* @split-statement s0067 */

  function _warningPreview(text) {
    const raw = String(text || '').trim().replace(/\s+/g, ' ');
    const client = raw.match(/MCP client for\s+[`'"]?([^`'":]+)[`'"]?\s+failed to start/i);
    if (client) return 'MCP client: ' + client[1];
    const login = raw.match(/The\s+([\w.-]+)\s+MCP server is not logged in/i);
    if (login) return 'login required: ' + login[1];
    const skill = raw.match(/([^\/\s]+\/SKILL\.md):\s*(.+)$/i);
    if (skill) return skill[1] + ': ' + skill[2];
    const unstable = raw.match(/Under-development features enabled:\s*([^.;]+)/i);
    if (unstable) return 'unstable: ' + unstable[1];
    return raw.slice(0, 120) + (raw.length > 120 ? '…' : '');
  }/* @split-end s0067 */
/* @split-statement s0068 */

  function _warningSummary(items) {
    const counts = new Map();
    for (const item of items) {
      const info = _codexWarningInfo(item.m && item.m.text || '') || { id: 'warning', label: 'warning' };
      counts.set(info.label, (counts.get(info.label) || 0) + 1);
    }
    return Array.from(counts.entries())
      .map(([label, count]) => label + (count > 1 ? ' ×' + count : ''))
      .join(', ');
  }/* @split-end s0068 */
/* @split-statement s0069 */

  function _dedupeWarningItems(items) {
    const byText = new Map();
    for (const item of items) {
      const key = String(item.m && item.m.text || '').replace(/\s+/g, ' ').trim();
      if (!key) continue;
      const existing = byText.get(key);
      if (existing) {
        existing.count += 1;
        continue;
      }
      byText.set(key, { ...item, count: 1 });
    }
    return Array.from(byText.values());
  }/* @split-end s0069 */
/* @split-statement s0070 */

  function _toggleOnKeydownHandler() {
    return "if(event.key==='Enter'||event.key===' '){event.preventDefault();this.classList.toggle('expanded')}";
  }/* @split-end s0070 */
/* @split-statement s0075 */

  // ------------------------------------------------------------------
  // Reasoning (thinking) pills + compaction divider/summary.
  // ------------------------------------------------------------------
  function _fmtTokens(n) {
    const value = Number(n);
    if (!Number.isFinite(value) || value <= 0) return '';
    if (value >= 1_000_000) return (value / 1_000_000).toFixed(1).replace(/\.0$/, '') + 'M';
    if (value >= 1000) return Math.round(value / 1000) + 'k';
    return String(value);
  }/* @split-end s0075 */
C.parts.browserPart1 = { _imageApiUrlForLocalPath, _stripWrappingQuotes, _basenameFromReference, _imageApiUrlForReference, _imageReferenceKey, _labelNumber, _nextImageLabel, _splitImageReferenceList, _attachmentReferenceValue, _attachmentLooksImage, _messagePlainText, _addImageAttachment, _messageTextForDisplay, _appendReviewAttachmentsHtml, _formatDisplayTextHtml, _normalizeMarkdownImageSources, _restoreToolBadges, _hasMeaningfulMarkdownContent, _isMarkdownWhitespaceNode, _isMarkdownSpacerNode, _isMarkdownSeparatorNode, _isMarkdownHeadingNode, _markdownSignificantSibling, _removeEdgeMarkdownSeparators, _removeHeadingAdjacentSeparators, _pruneEmptyMarkdownWrappers, _cleanupMarkdownArtifacts, _cleanupMarkdownHtml, _formatFallbackInline, _formatFallbackInlineLines, _splitMarkdownTableRow, _isMarkdownTableSeparator, _looksLikeMarkdownTableRow, _isMarkdownHorizontalRule, _unorderedListMatch, _orderedListMatch, _isFallbackBlockStart, _collectFallbackList, _formatFallbackMarkdown, _skillNameFromPath, _codexWarningInfo, _warningPreview, _warningSummary, _dedupeWarningItems, _toggleOnKeydownHandler, _fmtTokens };

})(globalThis.__MessageRendererCore);
