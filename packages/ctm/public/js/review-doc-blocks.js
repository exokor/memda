'use strict';

/*
 * review-doc-blocks.js — host-owned annotation of an HTML document's inert rendered copy.
 * The copy is served same-origin and scriptless (allow-same-origin sandbox only), so the host page
 * reads and selects inside it directly; the old "Blocks" strip is gone. This module is the
 * pure anchor core: an anchor {v,kind,css,line,quote,tag} is encoded on the wire as
 * block_id = 'a1'+JSON, and re-resolved by a verified ladder (css -> data-cr-line -> text
 * quote). Pure helpers are node-testable; DOM helpers take the target document explicitly.
 * Exposed as window.ReviewDocBlocks; reviews.js calls it with an explicit `ctx`.
 */

(function initReviewDocBlocks(root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    root.ReviewDocBlocks = factory();
  }
})(typeof globalThis !== 'undefined' ? globalThis : this, function buildReviewDocBlocks() {
  function _escAttr(s) {
    return (s || '').replace(/\\/g, '\\\\').replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/'/g, '\\x27').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/\n/g, ' ').replace(/\r/g, '');
  }
  function _escHtml(s) {
    return (s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  }

  // --- pure core ---------------------------------------------------------------------------

  // The exact lookup reviews.js's `findDocBlock`/`CR.onDocBlockComment`
  // do over `crState.document.blocks` — pulled out to a pure, node-testable function so a
  // miss (block id from a stale render vs. the current extraction) has a direct regression
  // test, independent of the DOM/browser-click flakiness that made the original miss hard
  // to pin down. Returns null (not undefined) on a miss, matching the guard callers use.
  function findBlockById(blocks, blockId) {
    return (blocks || []).find((b) => b.id === blockId) || null;
  }

  // A stored comment is stale when its anchor_kind is 'block' and its block_id doesn't
  // match any block in the CURRENT extraction (the document changed under it) — mirrors
  // review-file-comments.js's blob-staleness pattern, never hides the comment.
  function isStaleBlockComment(comment, blocks) {
    if (!comment || comment.anchor_kind !== 'block' || !comment.block_id) return false;
    return !(blocks || []).some((b) => b.id === comment.block_id);
  }

  // Comments attached to one block for the strip's per-block count: an exact block_id
  // match (fresh) OR — when that block_id matches NO block in the current extraction — a
  // line-range overlap with THIS block, so an orphaned comment still surfaces near where it
  // used to live instead of disappearing (never hide, brief's stale rule).
  function commentsForBlock(comments, documentPath, block, allBlocks) {
    const blockIds = new Set((allBlocks || []).map((b) => b.id));
    return (comments || []).filter((c) => {
      if (c.file_path !== documentPath) return false;
      if (c.anchor_kind === 'block') {
        if (c.block_id === block.id) return true;
        if (blockIds.has(c.block_id)) return false;
        return c.line_start <= block.lineEnd && (c.line_end || c.line_start) >= block.lineStart;
      }
      return c.line_start <= block.lineEnd && (c.line_end || c.line_start) >= block.lineStart;
    });
  }

  // --- anchors --------------------------------------------------------------------------------

  const ID_RE = /^[A-Za-z_][\w-]*$/;
  const MAX_STEPS = 12;

  function normText(s) { return String(s || '').replace(/\s+/g, ' ').trim(); }

  // Index of quote.exact in normText(hay): disambiguated by prefix/suffix when given,
  // else only when the exact text occurs exactly once. -1 otherwise.
  function findQuote(hay, quote) {
    const text = normText(hay);
    const exact = normText(quote && quote.exact);
    if (!exact) return -1;
    const prefix = normText(quote.prefix);
    const suffix = normText(quote.suffix);
    if (prefix || suffix) {
      for (let i = text.indexOf(exact); i !== -1; i = text.indexOf(exact, i + 1)) {
        if (prefix && !text.slice(0, i).trimEnd().endsWith(prefix)) continue;
        if (suffix && !text.slice(i + exact.length).trimStart().startsWith(suffix)) continue;
        return i;
      }
      return -1;
    }
    const first = text.indexOf(exact);
    return first !== -1 && text.indexOf(exact, first + 1) === -1 ? first : -1;
  }

  function encodeAnchor(a) { return 'a1' + JSON.stringify(a); }

  function decodeAnchor(blockId) {
    try {
      if (typeof blockId !== 'string' || !/^a1\{/.test(blockId)) return null;
      const a = JSON.parse(blockId.slice(2));
      if (!a || typeof a !== 'object' || typeof a.css !== 'string') return null;
      if (a.kind !== 'element' && a.kind !== 'text') return null;
      if (!Array.isArray(a.line) || a.line.length !== 2 || !a.line.every(Number.isInteger)) return null;
      if (!a.quote || typeof a.quote !== 'object' || typeof a.quote.exact !== 'string' || a.quote.exact.length > 500) return null;
      return a;
    } catch { /* expected: malformed anchor JSON is not an anchor (legacy/foreign block_id) */ return null; }
  }

  function cssPath(el) {
    if (!el || !el.tagName) return '';
    if (el.id && ID_RE.test(el.id)) return '#' + el.id;
    const segs = [];
    let steps = 0;
    for (let cur = el; cur; cur = cur.parentElement) {
      if (cur !== el && cur.id && ID_RE.test(cur.id)) { segs.unshift('#' + cur.id); return segs.join(' > '); }
      const tag = cur.tagName.toLowerCase();
      if (tag === 'body') { segs.unshift('body'); return segs.join(' > '); }
      if (++steps > MAX_STEPS || !cur.parentElement) return '';
      let n = 1;
      for (let sib = cur.previousElementSibling; sib; sib = sib.previousElementSibling) {
        if (sib.tagName === cur.tagName) n++;
      }
      segs.unshift(`${tag}:nth-of-type(${n})`);
    }
    return '';
  }

  // Nearest ancestor-or-self that is a block-level box with text; never body/html.
  function commentableAncestor(el) {
    for (let cur = el; cur && cur.tagName; cur = cur.parentElement) {
      const tag = cur.tagName.toLowerCase();
      if (tag === 'body' || tag === 'html') return null;
      const view = cur.ownerDocument && cur.ownerDocument.defaultView;
      const display = view ? view.getComputedStyle(cur).display : '';
      if (display !== 'inline' && !display.startsWith('inline-') && display !== 'contents' && normText(cur.textContent)) return cur;
    }
    return null;
  }

  function _lineOf(el) {
    const m = /^(\d+)-(\d+)$/.exec((el && el.getAttribute && el.getAttribute('data-cr-line')) || '');
    return m ? [Number(m[1]), Number(m[2])] : [0, 0];
  }

  function buildAnchor(target, doc) {
    if (target && target.commonAncestorContainer) {
      const node = target.commonAncestorContainer;
      const base = node.nodeType === 1 ? node : node.parentElement;
      const el = commentableAncestor(base) || base;
      const pre = doc.createRange();
      pre.selectNodeContents(el);
      pre.setEnd(target.startContainer, target.startOffset);
      const post = doc.createRange();
      post.selectNodeContents(el);
      post.setStart(target.endContainer, target.endOffset);
      const full = normText(target.toString());
      return {
        v: 1, kind: 'text', css: cssPath(el), line: _lineOf(el),
        quote: {
          exact: full.slice(0, 500),
          prefix: normText(pre.toString()).slice(-32),
          // relative to the truncated exact: what follows its 500th char (rest of the selection, then the element text)
          suffix: normText(full.slice(500) + post.toString()).slice(0, 32),
        },
        tag: el.tagName.toLowerCase(),
      };
    }
    return {
      v: 1, kind: 'element', css: cssPath(target), line: _lineOf(target),
      quote: { exact: normText(target.textContent).slice(0, 120), prefix: '', suffix: '' },
      tag: target.tagName.toLowerCase(),
    };
  }

  function _fingerprint(el, anchor) {
    const text = normText(el.textContent);
    const exact = normText(anchor.quote.exact);
    return anchor.kind === 'element' ? text.startsWith(exact) : text.includes(exact);
  }

  // Deepest element whose text contains the quote; stops at the parent when several children do.
  function _deepestContaining(body, exact) {
    let cur = body;
    for (;;) {
      const hits = Array.from(cur.children).filter((c) => normText(c.textContent).includes(exact));
      if (hits.length !== 1) return cur;
      cur = hits[0];
    }
  }

  // Range over the quote inside el, via a whitespace-collapsing text-node walk.
  function _rangeFor(el, anchor) {
    const doc = el.ownerDocument;
    const walker = doc.createTreeWalker(el, 4);
    let out = '';
    const map = [];
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const t = node.nodeValue;
      for (let i = 0; i < t.length; i++) {
        if (/\s/.test(t[i])) {
          if (!out || out.endsWith(' ')) continue;
          out += ' ';
        } else out += t[i];
        map.push([node, i]);
      }
    }
    const exact = normText(anchor.quote.exact);
    let idx = findQuote(out, anchor.quote);
    if (idx === -1) idx = out.indexOf(exact);
    if (idx === -1 || !exact) return null;
    const [sn, so] = map[idx];
    const [en, eo] = map[idx + exact.length - 1];
    const range = doc.createRange();
    range.setStart(sn, so);
    range.setEnd(en, eo + 1);
    return range;
  }

  // Legacy 'block' comments on an HTML doc resolve by line range only (same numbering as data-cr-line).
  function _blockEl(doc, c) {
    return doc.querySelector(`[data-cr-line="${Number(c.line_start)}-${Number(c.line_end || c.line_start)}"]`);
  }

  function resolveAnchor(anchor, doc) {
    if (!anchor || !doc || !doc.body) return null;
    const done = (el, method) => ({ el, method, range: anchor.kind === 'text' ? _rangeFor(el, anchor) : null });
    if (anchor.css) {
      let el = null;
      try { el = doc.querySelector(anchor.css); } catch { /* expected: a stored css selector may be invalid; fall through to the next rung */ el = null; }
      if (el && _fingerprint(el, anchor)) return done(el, 'css');
    }
    const line = Array.isArray(anchor.line) ? anchor.line : [0, 0];
    const byLine = doc.querySelector(`[data-cr-line="${Number(line[0])}-${Number(line[1])}"]`);
    if (byLine && _fingerprint(byLine, anchor)) return done(byLine, 'line');
    const exact = normText(anchor.quote.exact);
    if (findQuote(doc.body.textContent, anchor.quote) !== -1) return done(_deepestContaining(doc.body, exact), 'quote');
    return null;
  }

  // Outer sandboxed iframe -> inner iframe (the served shell) document; null until loaded.
  function innerDocument(outer) {
    try {
      const inner = outer.contentDocument && outer.contentDocument.querySelector('iframe');
      const d = inner && inner.contentDocument;
      // about:blank is the frame's initial document; a 'loading' document is half-parsed.
      return d && d.body && d.readyState !== 'loading' && d.URL !== 'about:blank' ? d : null;
    } catch { /* expected: cross-origin or detached frame means not loaded yet */ return null; }
  }

  // --- rendering -----------------------------------------------------------------------------

  // The preview iframe (Rendered mode).
  function renderIframe(ctx, doc, activeBlockId) {
    if (!ctx.buildHtmlPreviewUrl) return '';
    const src = ctx.buildHtmlPreviewUrl(ctx.projectPath, doc.path, ctx.sessionId || '', ctx.machine || '');
    return `<iframe class="cr-doc-html-frame" src="${_escAttr(src + '&embed=1')}" title="${_escAttr(doc.relativePath || doc.path)}" sandbox="allow-same-origin"></iframe>`;
  }

  // `cr-doc-pane` is what .cr-doc-canvas.split's 50% width rule targets. The outline
  // placeholder is filled by the host.
  function renderPane(ctx, doc, activeBlockId) {
    return `<div class="cr-doc-pane cr-doc-html-pane">${renderIframe(ctx, doc, activeBlockId)}<nav class="cr-doc-outline" id="cr-doc-outline" aria-label="On this page"></nav></div>`;
  }

  // --- interaction (host-owned; the inner document is inert) -----------------------------------

  const STYLE = '[data-cr-pin]{position:relative;outline:2px solid rgba(122,162,247,.55);outline-offset:2px;border-radius:3px}'
    + '[data-cr-pin]::after{content:attr(data-cr-pin);position:absolute;top:-10px;right:-10px;min-width:18px;height:18px;padding:0 5px;border-radius:9px;background:#7aa2f7;color:#16161e;font:700 11px/18px -apple-system,sans-serif;text-align:center;pointer-events:auto;cursor:pointer}'
    + '[data-cr-hover]{outline:2px solid rgba(224,175,104,.9)}'
    + '[data-cr-active]{outline:2px solid #9ece6a}'
    + '[data-cr-flash]{animation:cr-flash-fade .6s ease-out forwards}@keyframes cr-flash-fade{from{outline:2px solid #9ece6a}to{outline:2px solid transparent}}'
    + '::highlight(cr-comment){background:rgba(122,162,247,.35)}'
    + '::highlight(cr-active){background:rgba(158,206,106,.45)}';

  let current = null; // the one live mount: { ctx, outer, doc, pins: Map(commentId -> {el, range}), abort, btn }

  function _highlights(doc) {
    const v = doc.defaultView;
    return v && v.CSS && v.CSS.highlights && v.Highlight ? { reg: v.CSS.highlights, Hl: v.Highlight } : null;
  }

  function _clearMarks(doc) {
    doc.querySelectorAll('[data-cr-pin],[data-cr-hover],[data-cr-active]').forEach((el) => {
      el.removeAttribute('data-cr-pin'); el.removeAttribute('data-cr-hover'); el.removeAttribute('data-cr-active');
    });
    const h = _highlights(doc);
    if (h) { h.reg.delete('cr-comment'); h.reg.delete('cr-active'); }
  }

  function clearHover() {
    if (current && current.doc) current.doc.querySelectorAll('[data-cr-hover]').forEach((el) => el.removeAttribute('data-cr-hover'));
  }

  function _resolveBlock(doc, c) {
    const el = _blockEl(doc, c);
    return el ? { el, range: null } : null;
  }

  // Redraw every open element/text/block comment of ctx.docPath. Never throws.
  function paint(ctx) {
    const m = current;
    if (!m) return;
    m.ctx = ctx; // even while loading, so a save/delete during load is not painted with a stale ctx
    if (!m.doc) return;
    const doc = m.doc;
    _clearMarks(doc);
    m.pins = new Map();
    const open = (ctx.comments || [])
      .filter((c) => c.file_path === ctx.docPath && c.status === 'open' && (c.anchor_kind === 'element' || c.anchor_kind === 'text' || c.anchor_kind === 'block'))
      .sort((a, b) => (a.line_start - b.line_start) || (a.id - b.id));
    const h = _highlights(doc);
    const hl = h ? new h.Hl() : null;
    let badge = 0; // advances only when a badge is drawn; text highlights take no number
    open.forEach((c) => {
      try {
        const a = c.anchor_kind === 'block' ? null : decodeAnchor(c.block_id);
        const r = c.anchor_kind === 'block' ? _resolveBlock(doc, c) : a && resolveAnchor(a, doc);
        if (!r) return;
        m.pins.set(c.id, { el: r.el, range: r.range });
        if (a && a.kind === 'text' && hl && r.range) hl.add(r.range);
        else r.el.setAttribute('data-cr-pin', String(++badge));
      } catch (err) { console.warn('[review] paint', c.id, err); }
    });
    if (hl && hl.size) h.reg.set('cr-comment', hl);
  }

  function scrollToComment(ctx, comment) {
    if (!current || !current.doc || !comment) return false;
    let pin = current.pins.get(comment.id);
    if (!pin) { // e.g. a resolved comment: resolve its anchor on demand
      try {
        const a = comment.anchor_kind === 'block' ? null : decodeAnchor(comment.block_id);
        pin = comment.anchor_kind === 'block' ? _resolveBlock(current.doc, comment) : a && resolveAnchor(a, current.doc);
      } catch (err) { console.warn('[review] scrollToComment', comment.id, err); pin = null; }
    }
    if (!pin) return false;
    const doc = current.doc;
    doc.querySelectorAll('[data-cr-active]').forEach((el) => el.removeAttribute('data-cr-active'));
    pin.el.scrollIntoView({ block: 'center' });
    const h = _highlights(doc);
    if (h) h.reg.delete('cr-active');
    if (h && pin.range) h.reg.set('cr-active', new h.Hl(pin.range));
    else pin.el.setAttribute('data-cr-active', '');
    return true;
  }

  // --- rail linkage: the comments rail asks the mounted frame about its comments ---------

  let reattachFor = null; // comment id waiting for the next right-click in the page

  function _endReattach(m) {
    reattachFor = null;
    m.outer.ownerDocument.querySelectorAll('.cr-rail-comment.reattaching').forEach((r) => r.classList.remove('reattaching'));
  }

  async function _reattachTo(m, target) {
    if (!target) { if (typeof window.toast === 'function') window.toast('Nothing to comment on here', { key: 'doc-annotate-target' }); return; }
    const id = reattachFor;
    const a = buildAnchor(target, m.doc);
    const fields = { anchor_kind: a.kind, block_id: encodeAnchor(a), line_start: a.line[0] || 1, line_end: a.line[1] || a.line[0] || 1 };
    try {
      await m.ctx.api('/review-comments/' + id, 'PUT', fields);
      const c = (m.ctx.comments || []).find((x) => x.id === id);
      if (c) Object.assign(c, fields);
      _endReattach(m);
      m.ctx.refreshDocSurface();
    } catch (err) {
      if (typeof window.toast === 'function') window.toast('Failed to re-attach comment: ' + err.message, { type: 'error', key: 'doc-reattach-fail' });
    }
  }

  // element/text anchors only resolve against a loaded inner document; unknown (not loaded) is never stale.
  function _anchorStale(c) {
    if (!current || !current.doc || c.file_path !== current.ctx.docPath) return false;
    if (c.anchor_kind === 'block') return !_blockEl(current.doc, c);
    const a = decodeAnchor(c.block_id);
    return !a || !resolveAnchor(a, current.doc);
  }

  function isStaleComment(c, blocks) {
    if (c && (c.anchor_kind === 'element' || c.anchor_kind === 'text')) return _anchorStale(c);
    if (c && c.anchor_kind === 'block' && current && current.ctx.isHtml && c.file_path === current.ctx.docPath) return _anchorStale(c);
    return isStaleBlockComment(c, blocks);
  }

  function railHooks(ctx) {
    const isAnchor = (c) => ctx.isHtml && c.file_path === ctx.docPath && (c.anchor_kind === 'element' || c.anchor_kind === 'text');
    const isDocComment = (c) => c.file_path === ctx.docPath && (c.anchor_kind === 'block' || isAnchor(c));
    return {
      docRowLabel: (c) => {
        const a = isAnchor(c) && decodeAnchor(c.block_id);
        return a ? `${String(a.tag || '').toUpperCase()} \u00b7 "${a.quote.exact.slice(0, 60)}"` : null;
      },
      docIsStale: (c) => isDocComment(c) && (ctx.isHtml ? isStaleComment(c, ctx.blocks) : isStaleBlockComment(c, ctx.blocks)),
      docCanReattach: (c) => ctx.isHtml && isDocComment(c) && isStaleComment(c, ctx.blocks),
      docScrollTo: (c) => {
        if (!isDocComment(c)) return undefined;
        if (!ctx.isHtml) { ctx.selectDocBlock(c.block_id); return true; }
        if (scrollToComment(ctx, c)) return true;
        if (typeof window.toast === 'function') window.toast('Comment target not found in the current document', { key: 'doc-comment-stale' });
        return false;
      },
      docHover: (id) => {
        clearHover();
        const pin = id && current && current.pins.get(id);
        if (pin) pin.el.setAttribute('data-cr-hover', '');
      },
      docReattach: (id) => {
        reattachFor = id;
        if (typeof window.toast === 'function') window.toast('Right-click the new target in the page', { key: 'doc-reattach' });
      },
    };
  }

  // The outline is an on-demand popover; the header button shows only for a mounted doc with >= 2 headings.
  let headingCount = 0;
  const _outlineNav = () => (typeof document !== 'undefined' ? document.getElementById('cr-doc-outline') : null);
  const _outlineBtn = () => (typeof document !== 'undefined' ? document.getElementById('cr-outline-btn') : null);
  function outlineButtonHtml() {
    const nav = _outlineNav();
    const open = !!(nav && nav.classList.contains('open'));
    return `<button class="cr-btn" id="cr-outline-btn" aria-controls="cr-doc-outline" aria-expanded="${open}" title="Outline (o)" onclick="ReviewDocBlocks.toggleOutline()"${headingCount >= 2 ? '' : ' hidden'}>\u2630 Outline</button>`;
  }
  function _syncOutlineBtn() {
    const btn = _outlineBtn();
    if (btn) btn.hidden = headingCount < 2;
  }
  function toggleOutline(open) {
    const nav = _outlineNav();
    const btn = _outlineBtn();
    if (!nav) return;
    const next = open === undefined ? !nav.classList.contains('open') : !!open;
    if (next && (headingCount < 2 || (btn && btn.hidden))) return;
    nav.classList.toggle('open', next);
    if (btn) btn.setAttribute('aria-expanded', String(next));
  }

  function renderOutline(doc) {
    return Array.from(doc.querySelectorAll('h1,h2,h3,h4,h5,h6')).map((h) =>
      `<div class="cr-doc-outline-row" data-cr-level="${h.tagName.charAt(1)}" data-cr-line="${_escAttr(h.getAttribute('data-cr-line') || '')}">${_escHtml(normText(h.textContent).slice(0, 120))}</div>`).join('');
  }

  function _selectedRange(doc) {
    const sel = doc.getSelection && doc.getSelection();
    if (!sel || sel.rangeCount === 0 || sel.isCollapsed) return null;
    const r = sel.getRangeAt(0);
    return normText(r.toString()) && doc.body.contains(r.commonAncestorContainer) ? r : null;
  }

  function _hideBtn(m) { if (m.btn) m.btn.style.display = 'none'; }

  function _showBtn(m, range) {
    const host = m.outer.ownerDocument;
    if (!m.btn) {
      m.btn = host.createElement('button');
      m.btn.className = 'cr-doc-select-btn';
      m.btn.textContent = 'Comment';
      m.btn.addEventListener('mousedown', (e) => e.preventDefault());
      m.btn.addEventListener('click', () => {
        const r = _selectedRange(m.doc) || m.range;
        _hideBtn(m);
        if (r) m.ctx.onCreateAnchor(buildAnchor(r, m.doc), r);
      });
      host.body.appendChild(m.btn);
    }
    m.range = range;
    const o = m.outer.getBoundingClientRect();
    const i = m.doc.defaultView.frameElement.getBoundingClientRect();
    const r = range.getBoundingClientRect();
    const win = host.defaultView;
    m.btn.style.display = 'block';
    m.btn.style.left = Math.max(4, Math.min(o.left + i.left + r.right, win.innerWidth - 80)) + 'px';
    m.btn.style.top = Math.max(4, Math.min(o.top + i.top + r.top - 30, win.innerHeight - 30)) + 'px';
  }

  function _scrollToLine(doc, line) {
    let best = null; let span = Infinity;
    doc.querySelectorAll('[data-cr-line]').forEach((el) => {
      const [s, e] = _lineOf(el);
      if (s <= line && e >= line && e - s < span) { best = el; span = e - s; }
    });
    if (best) best.scrollIntoView({ block: 'start' });
  }

  function _attach(m) {
    const { doc, outer } = m;
    const sig = { signal: m.abort.signal };
    const pinOf = (e) => {
      const el = e.target && e.target.closest && e.target.closest('[data-cr-pin]');
      if (!el) return null;
      for (const [id, p] of m.pins) if (p.el === el) return id;
      return null;
    };
    let hovered = null;
    doc.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      if (reattachFor !== null) return _reattachTo(m, commentableAncestor(e.target));
      const range = _selectedRange(doc);
      const target = range ? null : commentableAncestor(e.target);
      if (!range && !target) { if (typeof window.toast === 'function') window.toast('Nothing to comment on here', { key: 'doc-annotate-target' }); return; }
      clearHover();
      if (target) target.setAttribute('data-cr-hover', '');
      m.ctx.onCreateAnchor(buildAnchor(range || target, doc), range || target);
    }, sig);
    doc.addEventListener('mouseup', () => {
      const range = _selectedRange(doc);
      if (range) _showBtn(m, range); else _hideBtn(m);
    }, sig);
    doc.addEventListener('mousedown', () => { _hideBtn(m); toggleOutline(false); }, sig);
    doc.addEventListener('scroll', () => _hideBtn(m), { signal: m.abort.signal, capture: true });
    doc.addEventListener('selectionchange', () => { if (!_selectedRange(doc)) _hideBtn(m); }, sig);
    doc.addEventListener('mouseover', (e) => {
      const id = pinOf(e);
      if (id !== null && id !== hovered) { hovered = id; m.ctx.onHover(id); }
    }, sig);
    doc.addEventListener('mouseout', (e) => {
      const el = e.target.closest && e.target.closest('[data-cr-pin]');
      if (hovered !== null && el && !el.contains(e.relatedTarget)) { hovered = null; m.ctx.onHover(null); }
    }, sig);
    doc.addEventListener('click', (e) => {
      const id = pinOf(e);
      if (id !== null && !_selectedRange(doc)) m.ctx.onPinClick(id);
    }, sig);
    const esc = (e) => {
      if (e.key === 'Escape') {
        const nav = _outlineNav();
        if (nav && nav.classList.contains('open')) { toggleOutline(false); const b = _outlineBtn(); if (b) b.focus(); return; }
      }
      if (e.key === 'Escape' && reattachFor !== null) _endReattach(m); if (e.key === 'Escape' && outer.ownerDocument.querySelector('.cr-doc-compose')) m.ctx.onCancel();
    };
    doc.addEventListener('keydown', esc, sig);
    outer.ownerDocument.addEventListener('keydown', esc, sig);
    outer.ownerDocument.addEventListener('click', (e) => {
      const nav = _outlineNav();
      const btn = _outlineBtn();
      if (nav && nav.classList.contains('open') && !nav.contains(e.target) && !(btn && btn.contains(e.target))) toggleOutline(false);
    }, { signal: m.abort.signal, capture: true });
    const outline = outer.parentElement && outer.parentElement.querySelector('.cr-doc-outline');
    if (outline) {
      outline.innerHTML = renderOutline(doc);
      headingCount = outline.querySelectorAll('.cr-doc-outline-row').length;
      _syncOutlineBtn();
      outline.addEventListener('click', (e) => {
        const row = e.target.closest('.cr-doc-outline-row');
        const h = row && Array.from(doc.querySelectorAll('h1,h2,h3,h4,h5,h6')).find((x) => x.getAttribute('data-cr-line') === row.getAttribute('data-cr-line'));
        if (!h) return;
        h.scrollIntoView({ block: 'start' });
        h.setAttribute('data-cr-flash', '');
        h.addEventListener('animationend', () => h.removeAttribute('data-cr-flash'), { once: true });
        toggleOutline(false);
      }, sig);
    }
  }

  // Mount once per renderDocReview; wires the inert copy once it has loaded (frame load events).
  function mount(ctx, outer) {
    if (current) current.dispose();
    const m = { ctx, outer, doc: null, pins: new Map(), abort: new AbortController(), btn: null, range: null };
    m.dispose = () => {
      m.abort.abort();
      if (m.btn) m.btn.remove();
      const host = outer && outer.ownerDocument;
      if (host) host.querySelectorAll('.cr-doc-compose').forEach((el) => el.remove());
      if (current === m) { current = null; reattachFor = null; headingCount = 0; toggleOutline(false); _syncOutlineBtn(); }
    };
    current = m;
    const tryWire = () => {
      if (m.abort.signal.aborted || !outer.isConnected || m.doc) return;
      const d = innerDocument(outer);
      if (!d) return;
      m.doc = d;
      const style = d.createElement('style');
      style.setAttribute('data-cr', '');
      style.textContent = STYLE;
      d.head.appendChild(style);
      _attach(m);
      paint(m.ctx);
      if (m.ctx.rerenderRail) m.ctx.rerenderRail(); // stale can only be judged now that the copy is loaded
      if (m.ctx.targetLine > 1) _scrollToLine(d, m.ctx.targetLine);
    };
    // Event-driven: the served shell's own frame fires 'load' once the copy is in.
    const watchInner = () => {
      let inner = null;
      try { inner = outer.contentDocument && outer.contentDocument.querySelector('iframe'); } catch { /* expected: outer not readable yet */ }
      if (inner) inner.addEventListener('load', tryWire, { signal: m.abort.signal });
      tryWire();
    };
    outer.addEventListener('load', watchInner, { signal: m.abort.signal });
    watchInner();
    return { dispose: m.dispose };
  }

  function dispose() { if (current) current.dispose(); }

  return {
    findBlockById, isStaleBlockComment, commentsForBlock, renderIframe, renderPane,
    normText, findQuote, encodeAnchor, decodeAnchor, cssPath, commentableAncestor,
    buildAnchor, resolveAnchor, innerDocument,
    mount, dispose, paint, scrollToComment, renderOutline, outlineButtonHtml, toggleOutline, clearHover, railHooks, isStaleComment,
  };
});
