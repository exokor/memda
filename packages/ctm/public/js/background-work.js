'use strict';

// background-work.js — display helpers for the declared background set.
// Shared by the desktop sidebar/tabs (index.html), the hover card (stream-view.js) and the phone (m/app.js).
// Pure functions over the wire field `backgroundWork` = { count, types, tasks:[{id,type,label,since}], ... }.
// Labels are shell commands: every DOM write here is textContent.
(function (root, factory) {
  const api = factory();
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  if (root) root.BackgroundWork = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  const LABEL_MAX = 80;
  const GLOBAL = typeof globalThis === 'undefined' ? null : globalThis;

  function tasksOf(work) {
    return work && Array.isArray(work.tasks) ? work.tasks : [];
  }

  // bg shell / bg agent / bg terminal / bg task for one entry, bg ×N for more.
  // when every listed task is quiet the pill says so (a quiet shell carries no park protection).
  function pillText(work, now = Date.now()) {
    const tasks = tasksOf(work);
    const count = Number(work && work.count) || tasks.length;
    const allQuiet = tasks.length > 0 && tasks.every((t) => t && t.quiet === true);
    if (count > 1) return 'bg ×' + count + (allQuiet ? ' · quiet' : '');
    const type = (tasks[0] && tasks[0].type) || Object.keys((work && work.types) || {})[0] || '';
    const word = type === 'shell' ? 'shell' : type === 'subagent' ? 'agent' : type === 'terminal' ? 'terminal' : 'task';
    return 'bg ' + word + (allQuiet ? ' · quiet ' + ageText(tasks[0].activeAt, now) : '');
  }

  function clip(label, max) {
    const text = String(label || '');
    const limit = Number(max) > 0 ? Number(max) : LABEL_MAX;
    return text.length > limit ? text.slice(0, limit - 1) + '…' : text;
  }

  function ageText(since, now) {
    const start = Number(since) || 0;
    const secs = start ? Math.max(0, Math.round(((now || Date.now()) - start) / 1000)) : 0;
    if (secs < 60) return secs + 's';
    if (secs < 3600) return Math.floor(secs / 60) + 'm';
    return Math.floor(secs / 3600) + 'h ' + Math.floor((secs % 3600) / 60) + 'm';
  }

  // Pill title: one `<type>: <label clipped to 80> · <age>` line per task.
  function titleLines(work, now) {
    return tasksOf(work).map((t) => ((t && t.type) || 'task') + ': ' + clip(t && t.label) + ' · ' + ageText(t && t.since, now) + (t && t.quiet === true ? ' · quiet ' + ageText(t.activeAt, now) : '')).join('\n');
  }

  // Operator stop: the client half of POST /api/sessions/:id/background/:taskId/stop. One pending
  // entry per (session, task) is the whole client state of one stop — armed by the click's confirm, and
  // ended either by a render for that session no longer listing the task id, or STOP_PENDING_MS later.
  const STOP_PENDING_MS = 30_000;
  const pendingStops = new Map();
  let nowMs = () => Date.now();

  // Test seam (no timer is ever armed here): the pending window and every label age read this clock.
  function setClock(fn) {
    nowMs = typeof fn === 'function' ? fn : () => Date.now();
  }

  function pendingKey(sessionId, taskId) {
    return sessionId + '\u0000' + String(taskId);
  }

  function readPending(key) {
    const entry = pendingStops.get(key);
    if (!entry) return null;
    if (nowMs() - entry.at >= STOP_PENDING_MS) {
      pendingStops.delete(key);
      return null;
    }
    return entry;
  }

  // A render for one session drops every pending stop whose task that render no longer lists.
  function prunePending(sessionId, tasks) {
    const prefix = sessionId + '\u0000';
    const listed = new Set(tasks.map((t) => String(t && t.id)));
    for (const key of Array.from(pendingStops.keys())) {
      if (key.startsWith(prefix) && !listed.has(key.slice(prefix.length))) pendingStops.delete(key);
    }
  }

  function stopPath(sessionId, taskId) {
    return '/api/sessions/' + encodeURIComponent(sessionId) + '/background/' + encodeURIComponent(taskId) + '/stop';
  }

  function stopConfirmText(task, fmt) {
    return 'Stop background shell ' + task.id + '?\n' + fmt.cap(task.label, LABEL_MAX) + '\nrunning ' + fmt.age(task.since);
  }

  function askStop(task, fmt) {
    const ask = typeof fmt.confirm === 'function'
      ? fmt.confirm
      : (GLOBAL && typeof GLOBAL.confirm === 'function' ? GLOBAL.confirm.bind(GLOBAL) : null);
    return typeof ask === 'function' && ask(stopConfirmText(task, fmt)) === true;
  }

  // A non-2xx body is the only place an `<error code>` comes from; an unreadable body falls back to the status.
  async function failureCode(res) {
    let payload = null;
    try { payload = await res.json(); } catch (err) { payload = null; }
    const code = payload && (payload.error || payload.code);
    if (code) return String(code);
    return Number(res.status) >= 400 ? 'http_' + Number(res.status) : 'request_failed';
  }

  async function stopOutcome(request, path) {
    try {
      const res = await request(path, { method: 'POST' });
      if (!res || res.ok === false || Number(res.status) >= 400) return { ok: false, code: res ? await failureCode(res) : 'request_failed' };
      return { ok: true, code: '' };
    } catch (err) {
      const code = err && (err.payload?.error || err.payload?.code || err.code);
      if (code) return { ok: false, code: String(code) };
      return { ok: false, code: Number(err && err.status) >= 400 ? 'http_' + Number(err.status) : 'request_failed' };
    }
  }

  function showStopState(status, button, entry) {
    status.textContent = entry.code ? 'not stopped: ' + entry.code : 'stopping…';
    button.disabled = !entry.code;
  }

  function defaultRequest(path, options) {
    if (!GLOBAL || typeof GLOBAL.fetch !== 'function') return Promise.reject(new Error('fetch unavailable'));
    return GLOBAL.fetch(path, options);
  }

  // One click: confirm, one POST (no body), then "stopping…" until the row leaves the next render or 30 s pass.
  async function stopTask(status, button, sessionId, task, fmt, request, ev) {
    if (ev && typeof ev.preventDefault === 'function') ev.preventDefault();
    if (ev && typeof ev.stopPropagation === 'function') ev.stopPropagation();
    if (button.disabled === true) return null;
    if (!askStop(task, fmt)) return null;
    const key = pendingKey(sessionId, task.id);
    pendingStops.set(key, { code: '', at: nowMs() });
    showStopState(status, button, pendingStops.get(key));
    const outcome = await stopOutcome(typeof request === 'function' ? request : defaultRequest, stopPath(sessionId, task.id));
    // A render may already have dropped the row (the task left the set): keep whatever that render wrote.
    if (!pendingStops.has(key)) return outcome;
    pendingStops.set(key, { code: outcome.ok ? '' : outcome.code, at: nowMs() });
    showStopState(status, button, pendingStops.get(key));
    return outcome;
  }

  // One declared task line: type, label, age (+ quiet). A shell line of a known session also carries the
  // operator Stop button and its status text. Shared by the hover card and the phone sheet.
  function taskLine(doc, task, sessionId, fmt, request) {
    const line = doc.createElement('div');
    line.style.cssText = 'display:flex;gap:6px;margin-top:3px;font-size:12px;line-height:1.35;';
    const type = doc.createElement('span');
    type.style.cssText = 'flex:0 0 auto;color:var(--fg-dim,#727aa1);';
    type.textContent = String(task.type || 'task');
    const label = doc.createElement('span');
    label.dataset.tooltipBackgroundLabel = '1';
    label.style.cssText = 'flex:1;min-width:0;overflow-wrap:anywhere;color:var(--fg,#e0e0e0);';
    label.textContent = fmt.cap(task.label, LABEL_MAX);
    const age = doc.createElement('span');
    age.style.cssText = 'flex:0 0 auto;color:var(--fg-dim,#727aa1);font-size:11px;';
    age.textContent = fmt.age(task.since);
    line.append(type, label, age);
    if (task.quiet === true) {
      const quiet = doc.createElement('span');
      quiet.style.cssText = 'flex:0 0 auto;color:var(--fg-dim,#727aa1);';
      quiet.textContent = 'quiet ' + fmt.age(task.activeAt); // fmt.age takes a timestamp (stream-view _tooltipAge)
      line.appendChild(quiet);
    }
    if (!sessionId || String(task.type || '') !== 'shell') return line;
    const status = doc.createElement('span');
    status.dataset.tooltipBackgroundStatus = '1';
    status.style.cssText = 'flex:0 0 auto;color:var(--fg-dim,#727aa1);';
    const stop = doc.createElement('button');
    stop.type = 'button';
    stop.dataset.tooltipBackgroundStop = '1';
    stop.textContent = 'Stop';
    stop.style.cssText = 'flex:0 0 auto;padding:1px 7px;border:1px solid var(--border,#3a4159);border-radius:6px;background:transparent;color:var(--fg,#e0e0e0);font-size:11px;line-height:1.2;cursor:pointer;';
    stop.addEventListener('click', (ev) => stopTask(status, stop, sessionId, task, fmt, request, ev));
    line.append(stop, status);
    const entry = readPending(pendingKey(sessionId, task.id));
    if (entry) showStopState(status, stop, entry);
    return line;
  }

  // Hover-card body: one row per task (type, label, age) and — with fmt.sessionId — a Stop control on shell
  // rows. fmt.cap(text, n) and fmt.age(ms) are the card's own formatters. Returns null when nothing is listed.
  function tooltipBody(doc, work, fmt) {
    const tasks = tasksOf(work);
    const sessionId = typeof fmt?.sessionId === 'string' ? fmt.sessionId : '';
    if (sessionId) prunePending(sessionId, tasks);
    if (!tasks.length) return null;
    const body = doc.createElement('div');
    for (const task of tasks) body.appendChild(taskLine(doc, task, sessionId, fmt, fmt.request));
    return body;
  }

  // Hover card: add, refresh in place, or remove the "Background work" section of `root` (the card content, or the
  // whole tooltip). wrap(body) returns the titled section element; the section goes above the footer.
  function syncTooltip(root, work, fmt, wrap) {
    const old = root.querySelector('[data-tooltip-background]');
    const body = tooltipBody(root.ownerDocument, work, fmt);
    const next = body ? wrap(body) : null;
    if (next) next.dataset.tooltipBackground = '1';
    if (old && next) {
      if (old.textContent !== next.textContent) old.replaceWith(next);
    } else if (old) {
      old.remove();
    } else if (next) {
      const footer = root.querySelector('[data-tooltip-footer]');
      if (footer) footer.before(next);
      else (root.dataset.sessionId !== undefined ? root.firstElementChild : root).appendChild(next);
    }
  }

  // Phone: the bottom sheet listing the declared tasks of the card the detail view shows, with the same
  // per-task line + Stop control as the hover card. Every write is textContent and every request goes
  // through the injected `request` (the phone's own private api()), never global fetch.
  function openStopSheet(doc, card, tasks, opts) {
    const sessionId = String((card && (card.id || card.sessionId)) || '');
    const fmt = { cap: clip, age: (since) => ageText(since, nowMs()), confirm: opts.confirm, request: opts.request, sessionId };
    const old = typeof doc.querySelector === 'function' ? doc.querySelector('[data-background-stop-sheet]') : null;
    if (old && typeof old.remove === 'function') old.remove();
    const overlay = doc.createElement('div');
    overlay.dataset.backgroundStopSheet = '1';
    overlay.style.cssText = 'position:fixed;inset:0;z-index:60;display:flex;align-items:flex-end;background:rgba(0,0,0,0.55);';
    const panel = doc.createElement('div');
    panel.style.cssText = 'flex:1;max-height:70vh;overflow:auto;background:var(--bg,#161a24);color:var(--fg,#e0e0e0);padding:12px 14px calc(14px + env(safe-area-inset-bottom));border-radius:14px 14px 0 0;';
    const title = doc.createElement('div');
    title.style.cssText = 'font-size:12px;font-weight:600;color:var(--fg-dim,#727aa1);margin-bottom:6px;';
    title.textContent = 'Background work';
    panel.appendChild(title);
    for (const task of tasks) panel.appendChild(taskLine(doc, task, sessionId, fmt, opts.request));
    const close = doc.createElement('button');
    close.type = 'button';
    close.textContent = 'Close';
    close.style.cssText = 'display:block;width:100%;margin-top:12px;padding:9px;border:1px solid var(--border,#3a4159);border-radius:10px;background:transparent;color:var(--fg,#e0e0e0);font-size:13px;';
    close.addEventListener('click', () => { if (typeof overlay.remove === 'function') overlay.remove(); });
    panel.appendChild(close);
    overlay.appendChild(panel);
    (doc.body || doc.documentElement).appendChild(overlay);
    return overlay;
  }

  // One delegated tap on #detail-status: only a card whose declared work holds a shell task opens the
  // sheet; any other tap does nothing.
  function installPhoneStop(opts = {}) {
    const doc = opts.document || (GLOBAL && GLOBAL.document) || null;
    if (!doc || typeof doc.addEventListener !== 'function') return null;
    const handler = (ev) => {
      const target = ev && ev.target;
      if (!target || typeof target.closest !== 'function' || !target.closest('#detail-status')) return null;
      const card = typeof opts.currentCard === 'function' ? opts.currentCard() : null;
      const tasks = tasksOf(card && card.backgroundWork);
      if (!tasks.some((t) => t && t.type === 'shell')) return null;
      return openStopSheet(doc, card, tasks, opts);
    };
    doc.addEventListener('click', handler);
    return handler;
  }

  // Phone: the verdict chip text for a Running card declared by background work (else the verdict's own label).
  function chipText(card, rendered) {
    const reason = String((card && (card.bgReason || card.statusReason)) || '');
    return rendered.cls === 'running' && /^background:/.test(reason) ? pillText(card.backgroundWork) : rendered.label;
  }

  // Phone: the card fields a heartbeat item / live-status detail carries (only when the frame has the field).
  function cardPatch(details) {
    return details.backgroundWork === undefined ? {} : { backgroundWork: details.backgroundWork || null, bgReason: String(details.statusReason || '') };
  }

  return {
    pillText, titleLines, tooltipBody, syncTooltip, chipText, cardPatch, LABEL_MAX,
    // The operator stop (client half).
    taskLine, stopPath, installPhoneStop, setClock, STOP_PENDING_MS,
  };
});
