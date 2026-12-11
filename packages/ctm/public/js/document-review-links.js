(function() {
  'use strict';

  // Reviewable file references: docs (md/txt), html, and common source files. Single-letter
  // extensions (c/h/r) are deliberately excluded from auto-linkification to avoid matching
  // prose like "etc." — they still classify/route if reached another way.
  const FILE_EXT_GROUP = 'md|markdown|mdown|txt|rst|adoc|html?|jsx?|tsx?|mjs|cjs|json|py|rb|go|rs|java|cpp|cc|hpp|cs|php|swift|kt|scala|sh|bash|zsh|ya?ml|toml|ini|css|scss|less|sql|vue|svelte|lua|dart';
  const SKIP_SELECTOR = 'a,code,pre,kbd,samp,textarea,input,select,button,script,style';
  const SHARED_REFERENCE = (typeof module === 'object' && module.exports)
    ? require('./file-reference')
    : ((typeof window !== 'undefined' && window.CTMFileReference) || null);
  const TERMINAL_ADAPTER = (typeof module === 'object' && module.exports)
    ? require('./terminal-reference-adapter')
    : ((typeof window !== 'undefined' && window.CTMTerminalReferenceAdapter) || null);
  // The shared review-routing chokepoint. A no-op fallback keeps every link working in a
  // shell that has not loaded review-target.js yet (the phone case): no machine param.
  const ReviewTarget = (typeof module === 'object' && module.exports)
    ? require('./review-target')
    : ((typeof window !== 'undefined' && window.ReviewTarget) || { url: (p) => p, forSession: () => '' });

  function _state() {
    return (typeof window !== 'undefined' && (window._ctmState || window.state)) || {};
  }

  // The machine of the session whose terminal/conversation produced this reference.
  // '' for a hub-local session (or before review-target.js loads); the box id for a mirror.
  function _machineForSession(sessionId) {
    return ReviewTarget.forSession(sessionId) || '';
  }

  function _recentSessions() {
    try {
      return Array.isArray(window.allRecentSessions) ? window.allRecentSessions : [];
    } catch {
      return [];
    }
  }

  function splitReference(raw, fallbackLine) {
    if (SHARED_REFERENCE && typeof SHARED_REFERENCE.splitReference === 'function') {
      return SHARED_REFERENCE.splitReference(raw, fallbackLine);
    }
    let value = String(raw || '').trim();
    while (/[.,;!?]$/.test(value)) value = value.slice(0, -1);
    const lineColMatch = value.match(/^(.*):(\d+):(\d+)$/);
    const match = lineColMatch || value.match(/^(.*):(\d+)$/);
    const line = match ? Math.max(1, Number(match[2]) || 1) : Math.max(1, Number(fallbackLine) || 1);
    const col = lineColMatch ? Math.max(1, Number(lineColMatch[3]) || 1) : null;
    const path = match ? match[1] : value;
    return { raw: value, path, line, col, label: value };
  }

  function findReferences(text) {
    if (SHARED_REFERENCE && typeof SHARED_REFERENCE.findReferences === 'function') {
      return SHARED_REFERENCE.findReferences(text);
    }
    return [];
  }

  function _looksLikeDocumentReference(raw) {
    const ref = splitReference(raw);
    const ext = String(ref.path || '').toLowerCase().match(/\.([a-z0-9]+)$/)?.[1] || '';
    return !!(ref.path && SHARED_REFERENCE && SHARED_REFERENCE.EXTENSIONS
      && SHARED_REFERENCE.EXTENSIONS.has(ext));
  }

  function _rowMatchesSession(row, sessionId) {
    if (!row || !sessionId) return false;
    const ids = [
      row.sessionId, row.session_id, row.id,
      row.provisionalId, row.provisional_id,
      row.agentSessionId, row.agent_session_id,
      row.claudeSessionId, row.claude_session_id,
    ];
    if (Array.isArray(row.agentSessionIds)) ids.push(...row.agentSessionIds);
    if (Array.isArray(row.agent_session_ids)) ids.push(...row.agent_session_ids);
    return ids.map(String).includes(String(sessionId));
  }

  function contextForSession(sessionId) {
    const state = _state();
    const id = sessionId || state.reviewingSessionId || state.activeTab || '';
    const live = id && state.sessions && typeof state.sessions.get === 'function'
      ? state.sessions.get(id)
      : null;
    const meta = live && live.meta || {};
    const recent = _recentSessions().find(row => _rowMatchesSession(row, id)) || null;
    const cwd = meta.cwd || live?.cwd || meta.project || live?.project || recent?.cwd || recent?.project || '';
    return { sessionId: id || '', cwd: cwd || '', machine: _machineForSession(id) };
  }

  function defaultContext() {
    return contextForSession();
  }

  // An anchor may never advertise a destination its click handler will not take.
  // This was hardcoded to type=doc for EVERY extension, so hover-preview, Cmd-click,
  // middle-click and "copy link address" on a source path all pointed at the document
  // reviewer — which 400s for anything but .md/.txt (lib/document-review.js:298) — while
  // only the JS click handler diverted elsewhere. The type now follows classifyFile().
  function hashForReference(raw, opts) {
    const ref = splitReference(raw, opts && opts.line);
    const FCM = (typeof window !== 'undefined') ? window.FileContextMenu : null;
    const type = (FCM && typeof FCM.classifyFile === 'function') ? FCM.classifyFile(ref.path) : 'doc';
    if (type === 'html' && opts && opts.cwd && FCM && typeof FCM.buildHtmlPreviewUrl === 'function') {
      const url = FCM.buildHtmlPreviewUrl(opts.cwd, ref.path, opts.sessionId || '', opts.machine || '');
      return ref.fragment ? url + '#' + encodeURIComponent(ref.fragment) : url;
    }
    const wantsSource = type === 'source'
      && (!FCM || typeof FCM.sourceViewerEnabled !== 'function' || FCM.sourceViewerEnabled());
    if (wantsSource) {
      // Reuse the viewer's own builder so the href and the click land in the same place,
      // including the trailing #L<n> anchor the viewer treats as authoritative.
      const SV = (typeof window !== 'undefined') ? window.CTMSourceView : null;
      if (SV && typeof SV.buildSourceHash === 'function') {
        return SV.buildSourceHash({
          path: ref.path,
          line: ref.line,
          cwd: (opts && opts.cwd) || '',
          sessionId: (opts && opts.sessionId) || '',
          machine: (opts && opts.machine) || '',
        });
      }
    }
    // The invariant must hold in the flag-OFF state too. With the viewer disabled a source click
    // goes to the diff, so the href has to point there as well — otherwise the rollback
    // path silently restores the original defect (an anchor advertising the document
    // reviewer, which 400s, while the click went somewhere else entirely).
    if (type === 'source' && !wantsSource && opts && opts.cwd) {
      const diff = new URLSearchParams();
      diff.set('project', opts.cwd);
      if (opts.sessionId) diff.set('session', opts.sessionId);
      diff.set('file', ref.path);
      if (opts.machine) diff.set('machine', opts.machine);
      return '#review&' + diff.toString();
    }
    const params = new URLSearchParams();
    params.set('type', wantsSource ? 'src' : 'doc');
    params.set('path', ref.path);
    if (ref.fragment) params.set('fragment', ref.fragment);
    params.set('line', String(ref.line));
    if (ref.col) params.set('col', String(ref.col));
    if (opts && opts.cwd) params.set('cwd', opts.cwd);
    if (opts && opts.sessionId) params.set('session', opts.sessionId);
    if (opts && opts.machine) params.set('machine', opts.machine);
    return '#review&' + params.toString();
  }

  function _isMobileShell() {
    try { return /^\/m(?:\/|$)/.test(window.location.pathname || ''); }
    catch { return false; }
  }

  function hrefForReference(raw, opts) {
    const hash = hashForReference(raw, opts);
    if (/^\/api\//.test(hash)) return hash;
    if (_isMobileShell()) return '/index.html?desktop=1' + hash;
    return hash;
  }

  function navigationTargetForReference(raw, opts) {
    const reference = splitReference(raw, opts && opts.line);
    const type = _fileType(reference.path);
    return {
      kind: type === 'html' ? 'html-preview' : type === 'source' ? 'source' : 'document',
      href: hrefForReference(_rawReference(reference), opts),
      target: type === 'html' ? '_blank' : '',
      reference,
    };
  }

  function openReference(raw, opts) {
    const context = Object.assign({}, opts || {});
    const ref = splitReference(raw, context.line);
    // Smart left-click: html → new tab, source → diff at file, doc → the doc reviewer.
    const FCM = (typeof window !== 'undefined') ? window.FileContextMenu : null;
    const type = FCM && typeof FCM.classifyFile === 'function' ? FCM.classifyFile(ref.path) : 'doc';
    if (_isMobileShell() && type === 'source'
      && (!window.CR || typeof window.CR.openSourceView !== 'function')) {
      window.location.href = hrefForReference(_rawReference(ref), context);
      return;
    }
    if (FCM && typeof FCM.classifyFile === 'function' && typeof FCM.route === 'function') {
      FCM.route(ref.path, {
        cwd: context.cwd || '', sessionId: context.sessionId || '', machine: context.machine || '',
        line: ref.line, col: ref.col || null, fragment: ref.fragment || '',
      });
      return;
    }
    if (typeof window.CR !== 'undefined' && typeof window.CR.openDocumentReference === 'function') {
      window.CR.openDocumentReference(_rawReference(ref), context);
      return;
    }
    if (_isMobileShell()) {
      window.location.href = hrefForReference(_rawReference(ref), context);
      return;
    }
    window.location.hash = hashForReference(_rawReference(ref), context);
  }

  function _fileType(path) {
    const FCM = (typeof window !== 'undefined') ? window.FileContextMenu : null;
    return (FCM && typeof FCM.classifyFile === 'function') ? FCM.classifyFile(path) : 'doc';
  }

  // State the destination in the user's own terms before the click is spent.
  function _titleForType(type, ref) {
    if (type === 'html') return 'Open in new tab (right-click for options)';
    if (type === 'source') {
      const FCM = (typeof window !== 'undefined') ? window.FileContextMenu : null;
      const viewer = !FCM || typeof FCM.sourceViewerEnabled !== 'function' || FCM.sourceViewerEnabled();
      const name = ref && ref.path ? String(ref.path).split('/').pop() : 'file';
      if (!viewer) return 'Open in diff (right-click for options)';
      return ref && ref.line > 1
        ? `Open ${name} at line ${ref.line} (right-click for options)`
        : `Open ${name} (right-click for options)`;
    }
    return 'Open in Review (right-click for options)';
  }

  function _attachContextMenu(anchor, ref, context) {
    anchor.addEventListener('contextmenu', (event) => {
      const FCM = (typeof window !== 'undefined') ? window.FileContextMenu : null;
      if (!FCM || typeof FCM.openMenu !== 'function') return; // fall back to native menu
      event.preventDefault();
      FCM.openMenu(event.clientX, event.clientY, ref.path, {
        cwd: (context && context.cwd) || '',
        sessionId: (context && context.sessionId) || '',
        machine: (context && context.machine) || '',
        line: ref.line,
        col: ref.col || null,
        fragment: ref.fragment || '',
      });
    });
  }

  function _makeAnchor(ref, context) {
    const a = document.createElement('a');
    const type = _fileType(ref.path);
    const navigation = navigationTargetForReference(_rawReference(ref), context);
    a.className = 'ctm-doc-review-link ctm-file-link type-' + type;
    // Display the matched text, but address the target by the canonical path:line[:col].
    a.href = navigation.href;
    if (navigation.target) {
      a.target = navigation.target;
      a.rel = 'noopener noreferrer';
    }
    a.textContent = ref.label;
    a.title = _titleForType(type, ref);
    a.dataset.ctmDocPath = ref.path;
    a.dataset.ctmDocLine = String(ref.line);
    if (ref.col) a.dataset.ctmDocCol = String(ref.col);
    if (ref.fragment) a.dataset.ctmDocFragment = ref.fragment;
    if (context && context.cwd) a.dataset.ctmDocCwd = context.cwd;
    if (context && context.sessionId) a.dataset.ctmDocSessionId = context.sessionId;
    if (context && context.machine) a.dataset.ctmDocMachine = context.machine;
    a.addEventListener('click', (event) => {
      if (navigation.target || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
      event.preventDefault();
      openReference(_rawReference(ref), context);
    });
    _attachContextMenu(a, ref, context);
    return a;
  }

  function _safeDecode(value) {
    try { return decodeURIComponent(value); } catch (error) {
      return value;
    }
  }

  function _stripHrefDecoration(rawHref) {
    let value = String(rawHref || '').trim();
    if (!value || /^#/.test(value)) return '';
    if (/^(?:javascript|mailto|tel|data|file):/i.test(value)) return '';
    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(value) || /^\/\//.test(value)) {
      try {
        const parsed = new URL(value, window.location.href);
        if (parsed.origin !== window.location.origin) return '';
        return _safeDecode(parsed.pathname || '').trim();
      } catch (error) {
        return '';
      }
    }
    const hashIndex = value.indexOf('#');
    if (hashIndex >= 0) value = value.slice(0, hashIndex);
    const queryIndex = value.indexOf('?');
    if (queryIndex >= 0) value = value.slice(0, queryIndex);
    return _safeDecode(value).trim();
  }

  function _looksLikeAbsoluteUserPath(value) {
    return /^\/(?:Users|private|tmp|var|Volumes|opt|home)\//.test(String(value || ''));
  }

  function _contextualDocumentPath(value, context) {
    const raw = String(value || '').trim();
    if (!raw || !context || !context.cwd) return raw;
    if (/^\/[^/]/.test(raw) && !_looksLikeAbsoluteUserPath(raw)) return raw.slice(1);
    return raw;
  }

  function _anchorReference(anchor, context) {
    const href = String(anchor.getAttribute('href') || '').trim();
    if (!href || /^#/.test(href)) return null;
    if (/^[a-z][a-z0-9+.-]*:/i.test(href) || /^\/\//.test(href)) {
      try {
        const parsed = new URL(href, window.location.href);
        if (parsed.origin !== window.location.origin) return null;
        if (/^(?:javascript|mailto|tel|data|file):/i.test(parsed.protocol)) return null;
      } catch (error) {
        return null;
      }
    }
    let candidate = _stripHrefDecoration(href);
    if (!candidate) return null;
    candidate = _contextualDocumentPath(candidate, context);
    const hashIndex = href.indexOf('#');
    if (hashIndex >= 0) {
      const fragment = _safeDecode(href.slice(hashIndex + 1));
      if (fragment) candidate += '#' + fragment;
    }
    if (!_looksLikeDocumentReference(candidate)) return null;
    return splitReference(candidate);
  }

  // The canonical `path:line[:col]` string. This is what must be handed to
  // hrefForReference/openReference — NOT `ref.label`, which for the traceback form is the
  // whole phrase (`File "run.py", line 88`) and does not survive a splitReference round-trip.
  function _rawReference(ref) {
    const base = `${ref.path}:${Math.max(1, Number(ref.line) || 1)}`;
    const positioned = ref.col ? `${base}:${Math.max(1, Number(ref.col) || 1)}` : base;
    return ref.fragment ? `${positioned}#${ref.fragment}` : positioned;
  }

  function _rewriteAnchor(anchor, context) {
    if (!anchor || anchor.closest(SKIP_SELECTOR.replace(/^a,?/, ''))) return false;
    const ref = _anchorReference(anchor, context);
    if (!ref) return false;
    const navigation = navigationTargetForReference(_rawReference(ref), context);
    anchor.classList.add('ctm-doc-review-link');
    anchor.href = navigation.href;
    if (navigation.target) {
      anchor.target = navigation.target;
      anchor.rel = 'noopener noreferrer';
    } else {
      anchor.removeAttribute('target');
      anchor.removeAttribute('rel');
    }
    anchor.title = _titleForType(_fileType(ref.path), ref);
    anchor.dataset.ctmDocPath = ref.path;
    anchor.dataset.ctmDocLine = String(ref.line);
    if (ref.col) anchor.dataset.ctmDocCol = String(ref.col);
    if (ref.fragment) anchor.dataset.ctmDocFragment = ref.fragment;
    if (context && context.cwd) anchor.dataset.ctmDocCwd = context.cwd;
    if (context && context.sessionId) anchor.dataset.ctmDocSessionId = context.sessionId;
    if (context && context.machine) anchor.dataset.ctmDocMachine = context.machine;
    if (!anchor.dataset.ctmDocBound) {
      anchor.addEventListener('click', (event) => {
        if (anchor.target === '_blank' || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
        event.preventDefault();
        const clickContext = {
          cwd: anchor.dataset.ctmDocCwd || '',
          sessionId: anchor.dataset.ctmDocSessionId || '',
          machine: anchor.dataset.ctmDocMachine || '',
        };
        openReference(_rawReference({
          path: anchor.dataset.ctmDocPath || ref.path,
          line: Number(anchor.dataset.ctmDocLine || ref.line) || 1,
          col: Number(anchor.dataset.ctmDocCol || ref.col) || null,
          fragment: anchor.dataset.ctmDocFragment || ref.fragment || '',
        }), clickContext);
      });
      anchor.dataset.ctmDocBound = '1';
    }
    return true;
  }

  function _rewriteExistingAnchors(root, context) {
    if (!root || !root.querySelectorAll) return;
    root.querySelectorAll('a[href]').forEach((anchor) => _rewriteAnchor(anchor, context));
  }

  // --- Commit SHA references -------------------------------------------------
  // A 7–40 char hex run, bounded by non-identifier chars on both sides. The
  // leading boundary class excludes `/`, `_`, `-` and alphanumerics so `0x…`
  // hex literals (preceded by alnum `x`) and path-ish tokens don't match; the
  // trailing negative-lookahead excludes 64-char sha256 (no boundary at 40).
  const COMMIT_SHA_RE = /(^|[^0-9a-zA-Z/_\-])([0-9a-f]{7,40})(?![0-9a-zA-Z])/g;

  function findCommitShaCandidates(text) {
    const src = String(text || '');
    const out = [];
    COMMIT_SHA_RE.lastIndex = 0;
    let m;
    while ((m = COMMIT_SHA_RE.exec(src))) {
      const prefix = m[1] || '';
      const sha = m[2] || '';
      const start = m.index + prefix.length;
      const end = start + sha.length;
      if (!/[a-f]/.test(sha)) continue;           // require a hex letter → drops pure decimals
      if (start > 0 && src[start - 1] === '#') continue; // color / anchor literal
      out.push({ sha, start, end });
    }
    return out;
  }

  // Per-(cwd,sha) verification cache. Values: {state:'pending',promise} → in flight;
  // {state:'ok',short,subject} → real commit; {state:'no'} → not a commit. The
  // conversation pass and the terminal provider share this, so git is asked once
  // per unique commit per repo.
  const _commitCache = new Map();
  function _ckey(cwd, sha) { return cwd + '\x00' + sha; }
  function _hasCommitEntry(cwd, sha) { return _commitCache.has(_ckey(cwd, sha)); }
  // Sync lookup for the terminal provider: ok-entry | null (known non-commit) | undefined (unknown/pending).
  function _cachedCommit(cwd, sha) {
    const e = _commitCache.get(_ckey(cwd, sha));
    if (!e) return undefined;
    if (e.state === 'ok') return e;
    if (e.state === 'no') return null;
    return undefined;
  }

  // Refused calls are not retried for 10 min (devtunnel quota design): a
  // 401/403 from an auth policy (e.g. insufficient_scope) is cached per cwd
  // so re-renders stop hammering the endpoint.
  const VERIFY_COMMITS_DENIED_TTL_MS = 10 * 60_000;
  const _verifyDeniedUntil = new Map(); // cwd -> epoch ms

  async function verifyCommits(cwd, shas, machine) {
    if (!cwd || !Array.isArray(shas) || !shas.length) return {};
    if (Date.now() < (_verifyDeniedUntil.get(cwd) || 0)) return {};
    const uniq = Array.from(new Set(shas));
    const need = uniq.filter((sha) => !_commitCache.has(_ckey(cwd, sha)));
    if (need.length) {
      const promise = (async () => {
        const r = await fetch(ReviewTarget.url('/api/reviews/verify-commits', machine), {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ project: cwd, shas: need }),
        });
        if (r.status === 401 || r.status === 403) {
          _verifyDeniedUntil.set(cwd, Date.now() + VERIFY_COMMITS_DENIED_TTL_MS);
          // Drop the pending keys so a call after the TTL fetches again.
          for (const sha of need) { const e = _commitCache.get(_ckey(cwd, sha)); if (e && e.state === 'pending') _commitCache.delete(_ckey(cwd, sha)); }
          return;
        }
        if (!r.ok) throw new Error('Commit verification failed with HTTP ' + r.status);
        const data = await r.json();
        const commits = (data && data.commits) || {};
        for (const sha of need) {
          const k = _ckey(cwd, sha);
          if (commits[sha]) _commitCache.set(k, { state: 'ok', short: commits[sha].short || sha, subject: commits[sha].subject || '' });
          else _commitCache.set(k, { state: 'no' });
        }
      })();
      // Drop the keys on failure so a later pass can retry.
      promise.catch(() => { for (const sha of need) { const e = _commitCache.get(_ckey(cwd, sha)); if (e && e.state === 'pending') _commitCache.delete(_ckey(cwd, sha)); } });
      for (const sha of need) _commitCache.set(_ckey(cwd, sha), { state: 'pending', promise });
      await promise;
    }
    // Wait out any keys still resolving from a concurrent batch.
    await Promise.all(uniq.map((sha) => {
      const e = _commitCache.get(_ckey(cwd, sha));
      return (e && e.promise) ? e.promise.catch(() => {}) : null;
    }).filter(Boolean));
    const out = {};
    for (const sha of uniq) {
      const e = _commitCache.get(_ckey(cwd, sha));
      if (e && e.state === 'ok') out[sha] = { short: e.short, subject: e.subject };
    }
    return out;
  }

  function hashForCommit(sha, ctx) {
    const params = new URLSearchParams();
    params.set('project', (ctx && ctx.cwd) || '');
    params.set('base', String(sha || ''));
    if (ctx && ctx.sessionId) params.set('session', ctx.sessionId);
    if (ctx && ctx.machine) params.set('machine', ctx.machine);
    return '#review&' + params.toString();
  }

  function hrefForCommit(sha, ctx) {
    const hash = hashForCommit(sha, ctx);
    if (_isMobileShell()) return '/index.html?desktop=1' + hash;
    return hash;
  }

  function openCommit(sha, ctx) {
    if (typeof window.CR !== 'undefined' && typeof window.CR.openReviewForProject === 'function') {
      window.CR.openReviewForProject((ctx && ctx.cwd) || '', (ctx && ctx.sessionId) || '', '', String(sha || ''));
      return;
    }
    if (_isMobileShell()) { window.location.href = hrefForCommit(sha, ctx); return; }
    window.location.hash = hashForCommit(sha, ctx);
  }

  function _makeCommitAnchor(sha, label, ctx, meta) {
    const a = document.createElement('a');
    a.className = 'ctm-commit-link';
    a.href = hrefForCommit(sha, ctx);
    a.textContent = label;
    const short = (meta && meta.short) || sha;
    const subj = (meta && meta.subject) ? (' — ' + meta.subject) : '';
    a.title = 'Open commit ' + short + subj + ' in Review';
    a.dataset.ctmCommit = sha;
    if (ctx && ctx.cwd) a.dataset.ctmCommitCwd = ctx.cwd;
    if (ctx && ctx.sessionId) a.dataset.ctmCommitSession = ctx.sessionId;
    if (ctx && ctx.machine) a.dataset.ctmCommitMachine = ctx.machine;
    a.addEventListener('click', (event) => {
      event.preventDefault();
      openCommit(sha, { cwd: a.dataset.ctmCommitCwd || '', sessionId: a.dataset.ctmCommitSession || '', machine: a.dataset.ctmCommitMachine || '' });
    });
    return a;
  }

  // Sync render tags a candidate as a pending span; verification (async) upgrades
  // confirmed commits to anchors and unwraps the rest back to plain text.
  function _makeCommitPlaceholder(label, sha, context) {
    const span = document.createElement('span');
    span.className = 'ctm-commit-pending';
    span.dataset.ctmCommit = sha;
    if (context && context.cwd) span.dataset.ctmCommitCwd = context.cwd;
    if (context && context.sessionId) span.dataset.ctmCommitSession = context.sessionId;
    if (context && context.machine) span.dataset.ctmCommitMachine = context.machine;
    span.textContent = label;
    return span;
  }

  function _unwrapPlaceholder(span) {
    if (span && span.parentNode) span.parentNode.replaceChild(document.createTextNode(span.textContent || ''), span);
  }

  function _resolveCommitPlaceholders(root) {
    if (!root || !root.querySelectorAll) return;
    const spans = Array.from(root.querySelectorAll('span.ctm-commit-pending'));
    if (!spans.length) return;
    const byCwd = new Map();
    for (const s of spans) {
      const cwd = s.dataset.ctmCommitCwd || '';
      if (!cwd) { _unwrapPlaceholder(s); continue; }
      const key = cwd + '\u0000' + (s.dataset.ctmCommitMachine || '');
      if (!byCwd.has(key)) byCwd.set(key, []);
      byCwd.get(key).push(s);
    }
    for (const [, group] of byCwd) {
      const cwd = group[0].dataset.ctmCommitCwd || '';
      const machine = group[0].dataset.ctmCommitMachine || '';
      const shas = Array.from(new Set(group.map((s) => s.dataset.ctmCommit)));
      verifyCommits(cwd, shas, machine).then((verified) => {
        for (const s of group) {
          if (!s.isConnected) continue;
          const sha = s.dataset.ctmCommit;
          const meta = verified[sha];
          if (meta) {
            const ctx = { cwd, sessionId: s.dataset.ctmCommitSession || '', machine: s.dataset.ctmCommitMachine || '' };
            const a = _makeCommitAnchor(sha, s.textContent, ctx, meta);
            if (s.parentNode) s.parentNode.replaceChild(a, s);
          } else {
            _unwrapPlaceholder(s);
          }
        }
      }).catch(() => { for (const s of group) _unwrapPlaceholder(s); });
    }
  }

  function _replaceTextNode(node, context) {
    const text = node.nodeValue || '';
    const docs = findReferences(text).map((r) => ({ type: 'doc', ref: r, start: r.start, end: r.end }));
    const commits = (context && context.cwd)
      ? findCommitShaCandidates(text).map((c) => ({ type: 'commit', sha: c.sha, start: c.start, end: c.end }))
      : [];
    const all = docs.concat(commits).sort((a, b) => a.start - b.start);
    if (!all.length) return;
    // Drop overlaps (doc refs and commit SHAs can't actually overlap — a doc ref
    // contains a dot, a commit is pure hex — but guard anyway, keeping the earlier).
    const merged = [];
    let lastEnd = -1;
    for (const m of all) { if (m.start >= lastEnd) { merged.push(m); lastEnd = m.end; } }
    const frag = document.createDocumentFragment();
    let offset = 0;
    for (const m of merged) {
      if (m.start > offset) frag.appendChild(document.createTextNode(text.slice(offset, m.start)));
      if (m.type === 'doc') frag.appendChild(_makeAnchor(m.ref, context));
      else frag.appendChild(_makeCommitPlaceholder(text.slice(m.start, m.end), m.sha, context));
      offset = m.end;
    }
    if (offset < text.length) frag.appendChild(document.createTextNode(text.slice(offset)));
    node.parentNode.replaceChild(frag, node);
  }

  function linkifyElement(root, opts) {
    if (!root || typeof document === 'undefined') return;
    const context = Object.assign({}, opts || defaultContext());
    _rewriteExistingAnchors(root, context);
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
      acceptNode(node) {
        const parent = node && node.parentElement;
        if (!parent || !String(node.nodeValue || '').trim()) return NodeFilter.FILTER_REJECT;
        if (parent.closest && parent.closest(SKIP_SELECTOR)) return NodeFilter.FILTER_REJECT;
        const val = node.nodeValue || '';
        const hasDoc = findReferences(val).length > 0;
        const hasCommit = !!context.cwd && findCommitShaCandidates(val).length > 0;
        return (hasDoc || hasCommit) ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_REJECT;
      },
    });
    const nodes = [];
    while (walker.nextNode()) nodes.push(walker.currentNode);
    for (const node of nodes) _replaceTextNode(node, context);
    _resolveCommitPlaceholders(root);
  }

  function _bufferLineText(term, y) {
    try {
      const line = term && term.buffer && term.buffer.active && term.buffer.active.getLine(y - 1);
      return line ? line.translateToString(true) : '';
    } catch {
      return '';
    }
  }

  // Terminal text selection outranks link activation. A mouseup that concluded a
// drag must never navigate — the OSC 8 spec's core warning, and the reason every mature
// terminal puts activation behind a modifier. We keep plain click (the destination is an
// in-app read-only pane, not a browser navigation or a process launch) but refuse to fire
// when the gesture was a selection. A missed activation is far cheaper than a stolen
// selection: the user can always click again, but they cannot un-lose a drag.
function _terminalGestureWasSelection(term) {
  // No try/catch: every step is guarded by a type check, so there is nothing to swallow.
  // lint/silent-catch.config.json holds this file to a ceiling — an error must be handled
  // or surfaced, never quieted, and the cheapest way to comply is to not need a catch.
  if (term && typeof term.hasSelection === 'function' && term.hasSelection()) return true;
  const sel = (typeof window !== 'undefined' && typeof window.getSelection === 'function')
    ? window.getSelection()
    : null;
  if (!(sel && typeof sel.toString === 'function' && sel.toString().length > 0)) return false;
  // Inside the terminal, xterm's own selection (checked above) is the truth. A native DOM selection
  // can remain over the terminal's row spans independently of term.clearSelection(). Such a
  // mirror must not block activation when xterm has no selection.
  // A range that reaches outside the terminal is still a real page selection.
  const host = term && term.element;
  const inside = (node) => !!(node && host && typeof host.contains === 'function' && host.contains(node));
  return !(inside(sel.anchorNode) && inside(sel.focusNode));
}

// xterm's documented hover contract: the element must live inside Terminal.element and
// carry the `xterm-hover` class, "that will cause mouse events to not fall through and
// activate other links". https://xtermjs.org/docs/api/terminal/interfaces/ilinkhandler/
let _termHoverEl = null;
function _showTerminalHover(term, event, text) {
  _hideTerminalHover();
  try {
    const host = term && term.element;
    if (!host) return;
    const el = document.createElement('div');
    el.className = 'xterm-hover ctm-link-hover';
    el.textContent = text;
    host.appendChild(el);
    _termHoverEl = el;
    const hostRect = host.getBoundingClientRect();
    const x = (event && typeof event.clientX === 'number') ? event.clientX - hostRect.left : 0;
    const y = (event && typeof event.clientY === 'number') ? event.clientY - hostRect.top : 0;
    const r = el.getBoundingClientRect();
    el.style.left = Math.max(4, Math.min(x, hostRect.width - r.width - 4)) + 'px';
    el.style.top = Math.max(4, y - r.height - 8) + 'px';
  } catch { _hideTerminalHover(); }
}
function _hideTerminalHover() {
  if (_termHoverEl && _termHoverEl.parentNode) _termHoverEl.parentNode.removeChild(_termHoverEl);
  _termHoverEl = null;
}

function registerTerminalLinkProvider(term, sessionId) {
    if (!term || typeof term.registerLinkProvider !== 'function'
      || !TERMINAL_ADAPTER || typeof TERMINAL_ADAPTER.create !== 'function') return null;
    const adapter = TERMINAL_ADAPTER.create(term);
    const linkDisposable = term.registerLinkProvider({
      provideLinks(y, callback) {
        const logical = adapter.logicalLine(y);
        const text = logical ? logical.text : '';
        const context = contextForSession(sessionId);
        const links = findReferences(text).map(ref => {
          const range = adapter.rangeFor(logical, ref, y);
          if (!range) return null;
          return {
            range,
            text: ref.label,
            activate() {
              if (_terminalGestureWasSelection(term)) return;
              openReference(_rawReference(ref), context);
            },
            hover(event) { _showTerminalHover(term, event, _titleForType(_fileType(ref.path), ref)); },
            leave() { _hideTerminalHover(); },
          };
        }).filter(Boolean);
        if (context.cwd) {
          const toFetch = [];
          for (const c of findCommitShaCandidates(text)) {
            const cached = _cachedCommit(context.cwd, c.sha);
            if (cached) {
              const range = adapter.rangeFor(logical, c, y);
              if (!range) continue;
              links.push({
                range,
                text: c.sha,
                activate() {
                  if (_terminalGestureWasSelection(term)) return;
                  openCommit(c.sha, context);
                },
                hover(event) {
                  const meta = _cachedCommit(context.cwd, c.sha);
                  const subj = meta && meta.subject ? ' — ' + meta.subject : '';
                  _showTerminalHover(term, event, 'Open commit ' + ((meta && meta.short) || c.sha) + subj);
                },
                leave() { _hideTerminalHover(); },
              });
            } else if (cached === undefined && !_hasCommitEntry(context.cwd, c.sha)) {
              toFetch.push(c.sha);
            }
          }
          if (toFetch.length) {
            // Verify in the background; once known, refresh this row so confirmed
            // commits gain their link on the next render.
            verifyCommits(context.cwd, toFetch, context.machine).then(() => { try { term.refresh(y - 1, y - 1); } catch (_) {} }).catch(() => {});
          }
        }
        callback(links.length ? links : undefined);
      },
    });
    return {
      dispose() {
        if (linkDisposable && typeof linkDisposable.dispose === 'function') linkDisposable.dispose();
        adapter.dispose();
      },
    };
  }

  const api = {
    findReferences,
    splitReference,
    rawReference: _rawReference,
    contextForSession,
    defaultContext,
    hashForReference,
    hrefForReference,
    navigationTargetForReference,
    openReference,
    linkifyElement,
    registerTerminalLinkProvider,
    // Commit SHA → Review links
    findCommitShaCandidates,
    verifyCommits,
    hashForCommit,
    hrefForCommit,
    openCommit,
  };

  if (typeof window !== 'undefined') window.CTMDocLinks = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})();
