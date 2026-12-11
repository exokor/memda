'use strict';
(function() {
  const MODEL_LABELS = {
    'claude-haiku-4-5-20251001': 'Haiku 4.5',
    'claude-sonnet-4-6': 'Sonnet 4.6',
    'claude-opus-4-6': 'Opus 4.6',
    'claude-3-5-sonnet-20241022': 'Sonnet 3.5',
    'gpt-4o-mini': 'GPT-4o Mini',
    'gpt-4o': 'GPT-4o',
    'o4-mini': 'o4-mini',
    'gemini-2.5-flash': 'Gemini Flash',
    'gemini-2.5-pro': 'Gemini Pro',
  };

  var ctmPort = parseInt(location.port) || 3456;
  var memdaBase = 'http://localhost:' + (ctmPort + 1);
  var baseResolved = false;
  var resolvePromise = null;

  function resolveMemdaBase() {
    if (baseResolved) return Promise.resolve(memdaBase);
    if (resolvePromise) return resolvePromise;
    resolvePromise = fetch(memdaBase + '/api/memda/health', { signal: AbortSignal.timeout(2000) })
      .then(function() { baseResolved = true; return memdaBase; })
      .catch(function() {
        memdaBase = '';
        baseResolved = true;
        return memdaBase;
      });
    return resolvePromise;
  }

  // The phone page (/m/) reaches Memda only through the private API transport;
  // probing localhost there targets the phone itself and is refused by the /m/ CSP.
  if (!/^\/m(\/|$)/.test(location.pathname)) resolveMemdaBase();

  function withAuthHeaders(opts) {
    var next = Object.assign({}, opts || {});
    var headers = Object.assign({}, next.headers || {});
    var token = window._ctmState?.token || '';
    if (token) headers.Authorization = 'Bearer ' + token;
    next.headers = headers;
    return next;
  }

  function api(path, opts) {
    return resolveMemdaBase().then(function() {
      var url = memdaBase + '/api/memda' + path;
      return fetch(url, withAuthHeaders(opts)).then(function(r) {
        if (!r.ok) return r.json().then(function(d) { throw Object.assign(new Error(d.error || r.statusText), d); });
        return r.json();
      });
    });
  }

  function apiPost(path, body) {
    return resolveMemdaBase().then(function() {
      return fetch(memdaBase + '/api/memda' + path, withAuthHeaders({
        method: 'POST',
        headers: {'Content-Type': 'application/json'},
        body: JSON.stringify(body)
      })).then(function(r) { return r.json(); });
    });
  }

  function apiPut(path, body) {
    return resolveMemdaBase().then(function() {
      return fetch(memdaBase + '/api/memda' + path, withAuthHeaders({
        method: 'PUT',
        headers: {'Content-Type': 'application/json'},
        body: JSON.stringify(body)
      })).then(function(r) { return r.json(); });
    });
  }

  function apiDelete(path) {
    return resolveMemdaBase().then(function() {
      return fetch(memdaBase + '/api/memda' + path, withAuthHeaders({
        method: 'DELETE'
      })).then(function(r) { return r.json(); });
    });
  }

  function esc(s) {
    if (!s) return '';
    return String(s).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;');
  }

  function escImgSrc(s) {
    if (!s) return '';
    if (s.indexOf('data:image/') === 0 || s.indexOf('/api/') === 0) {
      return s.replace(/&/g, '&amp;').replace(/"/g, '&quot;');
    }
    return '';
  }

  function renderMarkdown(s) {
    if (!s) return '';
    var str = esc(s);
    var codeBlocks = [];
    str = str.replace(/```(\w*)\n?([\s\S]*?)```/g, function(_, lang, code) {
      var idx = codeBlocks.length;
      codeBlocks.push('<pre class="md-code-block"><code>' + code.replace(/\n$/, '') + '</code></pre>');
      return '\x00CB' + idx + '\x00';
    });
    var inlineCodes = [];
    str = str.replace(/`([^`]+)`/g, function(_, code) {
      var idx = inlineCodes.length;
      inlineCodes.push('<code class="md-inline-code">' + code + '</code>');
      return '\x00IC' + idx + '\x00';
    });
    str = str.replace(/^#### (.+)$/gm, '<h4 class="md-h4">$1</h4>');
    str = str.replace(/^### (.+)$/gm, '<h4 class="md-h4">$1</h4>');
    str = str.replace(/^## (.+)$/gm, '<h3 class="md-h3">$1</h3>');
    str = str.replace(/^# (.+)$/gm, '<h2 class="md-h2">$1</h2>');
    str = str.replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>');
    str = str.replace(/(?<!\*)\*([^*]+?)\*(?!\*)/g, '<em>$1</em>');
    str = str.replace(/^&gt; (.+)$/gm, '<blockquote class="md-quote">$1</blockquote>');
    str = str.replace(/<\/blockquote>\n<blockquote class="md-quote">/g, '<br>');
    str = str.replace(/^---$/gm, '<hr class="md-hr">');
    str = str.replace(/^(\d+)\. (.+)$/gm, '<li class="md-ol-li" value="$1">$2</li>');
    str = str.replace(/((?:<li class="md-ol-li"[^>]*>[\s\S]*?<\/li>\n?)+)/g, function(match) {
      return '<ol class="md-ol">' + match + '</ol>';
    });
    str = str.replace(/^- (.+)$/gm, '<li class="md-li">$1</li>');
    str = str.replace(/((?:<li class="md-li">[\s\S]*?<\/li>\n?)+)/g, function(match) {
      return '<ul class="md-ul">' + match + '</ul>';
    });
    str = str.replace(/<\/ul>\n<ul class="md-ul">/g, '\n');
    str = str.replace(/<\/ol>\n<ol class="md-ol">/g, '\n');
    str = str.replace(/(<ul class="md-ul">)([\s\S]*?)(<\/ul>)/g, function(_, open, inner, close) {
      return open + inner.replace(/\n/g, '') + close;
    });
    str = str.replace(/(<ol class="md-ol">)([\s\S]*?)(<\/ol>)/g, function(_, open, inner, close) {
      return open + inner.replace(/\n/g, '') + close;
    });
    str = str.replace(/\n\n/g, '</p><p class="md-p">');
    str = str.replace(/\n/g, '<br>');
    str = '<p class="md-p">' + str + '</p>';
    str = str.replace(/<p class="md-p"><\/p>/g, '');
    str = str.replace(/<p class="md-p">(<h[234][^>]*>)/g, '$1');
    str = str.replace(/(<\/h[234]>)<\/p>/g, '$1');
    str = str.replace(/<p class="md-p">(<pre[^>]*>)/g, '$1');
    str = str.replace(/(<\/pre>)<\/p>/g, '$1');
    str = str.replace(/<p class="md-p">(<blockquote[^>]*>)/g, '$1');
    str = str.replace(/(<\/blockquote>)<\/p>/g, '$1');
    str = str.replace(/<p class="md-p">(<[uo]l[^>]*>)/g, '$1');
    str = str.replace(/(<\/[uo]l>)<\/p>/g, '$1');
    str = str.replace(/<p class="md-p">(<hr[^>]*>)/g, '$1');
    str = str.replace(/(<hr[^>]*>)<\/p>/g, '$1');
    str = str.replace(/<br><\/p>/g, '</p>');
    str = str.replace(/<p class="md-p"><br>/g, '<p class="md-p">');
    str = str.replace(/<br>(<h[234][^>]*>)/g, '$1');
    str = str.replace(/(<\/h[234]>)<br>/g, '$1');
    str = str.replace(/<br>(<[uo]l[^>]*>)/g, '$1');
    str = str.replace(/(<\/[uo]l>)<br>/g, '$1');
    str = str.replace(/<br>(<blockquote)/g, '$1');
    str = str.replace(/(<\/blockquote>)<br>/g, '$1');
    str = str.replace(/<br>(<hr)/g, '$1');
    str = str.replace(/(<hr[^>]*>)<br>/g, '$1');
    str = str.replace(/<br>(<pre)/g, '$1');
    str = str.replace(/(<\/pre>)<br>/g, '$1');
    str = str.replace(/\x00CB(\d+)\x00/g, function(_, idx) { return codeBlocks[parseInt(idx)]; });
    str = str.replace(/\x00IC(\d+)\x00/g, function(_, idx) { return inlineCodes[parseInt(idx)]; });
    return str;
  }

  window.MemdaCore = {
    MODEL_LABELS,
    api,
    apiDelete,
    apiPost,
    apiPut,
    esc,
    escImgSrc,
    renderMarkdown,
    resolveMemdaBase,
  };
})();
