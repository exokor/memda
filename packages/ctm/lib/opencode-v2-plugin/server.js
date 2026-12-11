'use strict';
// The CTM OpenCode 2.x plugin. OpenCode 2.x loads a `plugins` entry
// by DIRECTORY (a single file path is skipped) and requires this module's `server.js`; the entry
// shape that works is CommonJS (`module.exports` + `.default`), so this file is CommonJS even
// though 1.x loads its plugin as ESM.
//
// It runs INSIDE OpenCode's private per-tab server, so it never requires a CTM module and never
// throws: no imports, never awaits a post, aborts a request after 1500 ms, and is inert when the spawn
// path did not pass a port or a session id (the 1.x plugin rules, lib/agent-hooks-opencode-plugin.js:6-8,
// 30-40). Identity comes from ctx.options, filled by the spawn path from the SAME spawn env values the
// 1.x plugin reads (CTM_PORT / CTM_SESSION_ID / CTM_MODEL_PROCESS_GENERATION).
//
// Three jobs:
//   1. switch_model, once, in setup, BEFORE subscribing: ctx.session.switchModel({ sessionID,
//      model: { providerID, id } }) applies the target to a session that already exists. On a
//      never-prompted tab the call rejects Session.NotFoundError -- the inline config model
//      applies instead, so this is the expected fresh-tab case and stays silent. Any OTHER rejection is
//      one line to stderr. The outcome is never posted: the next completed turn's model is the truth.
//   2. turn state: only events whose sessionID is THIS tab's session id, one post per transition
//      -- session.execution.started -> 'start' (busy once), any other session.execution.* -> 'stop'
//      (the first end after a start). A child's execution events are ignored by construction (the
//      session id check below), so a subagent's turn never posts start/stop for the tab.
//      Routes /hook/opencode/start and /hook/opencode/stop are the 1.x ingress routes, unchanged.
//   3. permission.asked -> 'waiting', permission.replied -> 'resumed' (cited @opencode/schema 2.2.5);
//      2.x has no permission.updated. Waiting is a status report only -- it does not
//      touch the busy flag, so the turn-state transitions above are unchanged. Two pieces of state make
//      the report exact:
//        - children: a subagent (task tool) runs in its OWN session, and it was observed on 2.2.4 that its
//          ask carries the CHILD session id while its session.created carries data.parentID = the parent's
//          id (both at the top level of data). So session.created builds a Set of descendant session ids
//          (parentID is the tab's own id OR an id already in the set -- grandchildren included) BEFORE the
//          own-session filter would drop them, and a permission event is accepted when its sessionID is
//          the tab's own id or in that set. Without this a blocked subagent never shows "Needs you".
//        - pending: the set of open ask ids (permission.asked.data.id). 'waiting' posts only on the
//          empty -> non-empty edge and 'resumed' only when the set is empty again after removing
//          permission.replied.data.requestID, so overlapping asks from the tab and its children yield one
//          waiting/resumed pair; a requestID that was never seen removes nothing and the empty check
//          still holds (the reply-without-ask case).
//      Routes /hook/opencode/waiting and /hook/opencode/resumed are the 1.x ingress routes
//      (lib/agent-hooks-opencode-plugin.js:56-57), unchanged.
//
// A FOURTH job, the
// memory briefing, registered only when this build exposes ctx.session.hook.
//   * `ctx.session.hook('context', event)` was qualified on 2.2.5: event = { sessionID, model, system,
//     messages, options, agent, tools }, system is an array of { type:'text', text } parts and the user
//     entries of `messages` carry [{ type:'text', text }]. The handler APPENDS one text part to
//     event.system; it never edits messages, so the canonical user input is untouched.
//   * Only the tab's OWN session id can retrieve (a child/subagent context never fetches the tab's
//     memory), and every context call re-retrieves, so a correction/forget lands on the next call.
//   * A part THIS plugin appended is remembered BY OBJECT REFERENCE (the host may reuse the same array),
//     so a refresh cannot duplicate it and no other plugin's part is ever removed.
//   * The identity/bearer/bounds live in the shared portable client (memory-client.js). Nothing private
//     is logged: a provider/context failure is silent, and a failed REGISTRATION is one code-only line.
//   * The status jobs above are untouched by all of this: registration is additive, its rejection is
//     swallowed, and the returned cleanup disposes only the memory hook.

const { createMemoryContextClient } = require('./memory-client');

const MAX_PROMPT_CHARS = 8000;

// Append to an accumulating prompt while keeping it inside MAX_PROMPT_CHARS, so a huge turn is never
// copied out of the event whole. The cut never splits a surrogate pair: half a character is not the text
// the user typed.
function appendBounded(text, piece) {
  if (text.length >= MAX_PROMPT_CHARS) return text;
  const room = MAX_PROMPT_CHARS - text.length;
  if (piece.length <= room) {
    const whole = text + piece;
    if (whole.length < MAX_PROMPT_CHARS) return whole;
    const last = whole.charCodeAt(MAX_PROMPT_CHARS - 1);
    return last >= 0xd800 && last <= 0xdbff ? whole.slice(0, MAX_PROMPT_CHARS - 1) : whole;
  }
  let cut = room;
  const code = piece.charCodeAt(cut - 1);
  if (code >= 0xd800 && code <= 0xdbff) cut -= 1;
  return text + piece.slice(0, cut);
}

// The text of a content value, bounded WHILE it is assembled.
function contentText(content) {
  if (typeof content === 'string') return boundText(content);
  if (!Array.isArray(content)) return '';
  let text = '';
  for (const part of content) {
    if (!part || part.type !== 'text' || typeof part.text !== 'string' || !part.text) continue;
    if (text) text = appendBounded(text, '\n');
    text = appendBounded(text, part.text);
    if (text.length >= MAX_PROMPT_CHARS) break;
  }
  return text;
}

// The latest USER text of a context event: the NEWEST entry whose role is 'user', and only that one.
// READ ONLY — the event's own messages are never mutated, and a non-user turn (an assistant/tool entry)
// is never treated as the prompt. If the newest user turn carries no text (an image-only turn, say)
// there is NO prompt: an older turn's text is stale and is never substituted for it.
function lastUserText(messages) {
  if (!Array.isArray(messages)) return '';
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const message = messages[i];
    if (!message || typeof message !== 'object' || message.role !== 'user') continue;
    return contentText(message.content);
  }
  return '';
}

// The cut never splits a surrogate pair: half a character is not the text the user typed.
function boundText(text) {
  if (text.length <= MAX_PROMPT_CHARS) return text;
  let cut = MAX_PROMPT_CHARS;
  const code = text.charCodeAt(cut - 1);
  if (code >= 0xd800 && code <= 0xdbff) cut -= 1;
  return text.slice(0, cut);
}

// One code-only diagnostic for a registration that failed. The provider/context errors themselves are
// never logged: their text may carry private content, and a missing briefing is not a turn failure.
function reportMemoryRegistrationFailure() {
  try { process.stderr.write('[ctm.memory] context hook registration failed' + String.fromCharCode(10)); }
  catch (e) { /* expected: a failed diagnostic write may never break the agent */ }
}

// post(route): best effort, never awaited, never throws (a slow CTM must not stall the agent).
function makePost(o, ctx) {
  return (route) => {
    try {
      fetch('http://127.0.0.1:' + o.ctm_port + '/hook/opencode/' + route, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          ctm_id: o.ctm_session_id,
          process_generation: o.process_generation || undefined,
          cwd: ctx.location && ctx.location.directory,
          session_id: o.session_id,
        }),
        signal: AbortSignal.timeout(1500),
      }).catch(() => { /* expected: a status report is best effort; a slow CTM must not stall the agent */ });
    } catch (e) { /* expected: a status report is best effort; a slow CTM must not stall the agent */ }
  };
}

async function setup(ctx) {
  const o = (ctx && ctx.options) || {};
  // 1. switch_model, once, before subscribing.
  const sw = o.switch_model;
  if (sw && typeof sw === 'object') {
    try {
      await ctx.session.switchModel(sw);
    } catch (e) {
      // A never-prompted tab rejects Session.NotFoundError and the config model applies instead.
      if (!e || e._tag !== 'Session.NotFoundError') {
        process.stderr.write('[ctm.status] switchModel failed: ' + String((e && e.message) || e) + '\n');
      }
    }
  }
  // 2. status: started by setup, never awaited by it; a missing port/id leaves the plugin inert.
  if (!o.ctm_port || !o.ctm_session_id) return;
  const post = makePost(o, ctx);
  // 2b. memory: registered ONLY when this build exposes the hook. A registration that throws or
  // rejects costs one code-only line and nothing else -- the status subscription below still runs.
  const memory = createMemoryContextClient({
    ctm_session_id: o.ctm_session_id,
    process_generation: o.process_generation,
    port: o.ctm_port,
  });
  const injected = new WeakMap(); // event.system array -> the exact part THIS plugin appended to it
  let disposeMemoryHook = null;
  let memoryDisposed = false;
  if (ctx.session && typeof ctx.session.hook === 'function') {
    // A registration may resolve AFTER cleanup has already run (the caller disposed before the promise
    // settled); the late value is disposed immediately, exactly once, instead of leaking.
    const attachDisposal = (value) => {
      if (!value || typeof value.dispose !== 'function') return;
      if (memoryDisposed) { value.dispose(); return; }
      disposeMemoryHook = () => value.dispose();
    };
    const onContext = (event) => (async () => {
      try {
        const ev = event || {};
        const system = ev.system;
        if (!Array.isArray(system)) return;
        // Remove only OUR part, by object reference: the host may hand the same array back on the next
        // call, and another plugin's content must survive.
        const mine = injected.get(system);
        if (mine) {
          injected.delete(system);
          const at = system.indexOf(mine);
          if (at >= 0) system.splice(at, 1);
        }
        // Only the tab's OWN session retrieves. Children and any other session are not this tab's memory.
        if (!o.session_id || ev.sessionID !== o.session_id) return;
        const prompt = lastUserText(ev.messages);
        if (!prompt) return;
        const notice = await memory.recall(o.session_id, prompt);
        if (typeof notice !== 'string' || !notice) return;
        const part = { type: 'text', text: notice };
        system.push(part);
        injected.set(system, part);
      } catch (e) { /* expected: a memory failure is a missing briefing, never a broken turn */ }
    })();
    try {
      const registration = ctx.session.hook('context', onContext);
      if (registration && typeof registration.then === 'function') {
        registration.then(attachDisposal, () => reportMemoryRegistrationFailure());
      } else {
        attachDisposal(registration);
      }
    } catch (e) {
      reportMemoryRegistrationFailure();
    }
  }
  void (async () => {
    try {
      let busy = false;
      const children = new Set(); // child (subagent) session ids under this tab, grandchildren included
      const pending = new Set(); // open permission-ask ids (the tab's own and its children's)
      for await (const ev of ctx.event.subscribe()) {
        const data = ev && ev.data;
        if (!data) continue;
        const type = ev.type;
        const sid = data.sessionID;
        if (type === 'session.created') {
          // Observed on 2.2.4: a child ask carries the child session id, and the child's
          // session.created carries data.parentID = the parent's id. Track descendants BEFORE the
          // own-session filter, which would otherwise drop the event (it is not the tab's own id).
          if (data.parentID && sid && (data.parentID === o.session_id || children.has(data.parentID))) children.add(sid);
          continue;
        }
        if (sid !== o.session_id && !children.has(sid)) continue;
        if (type === 'session.execution.started') {
          // Turn state is the tab's OWN session only: a child's execution events never post start/stop.
          if (sid === o.session_id && !busy) { busy = true; post('start'); }
        } else if (type === 'permission.asked') {
          if (pending.size === 0) post('waiting'); // 2.x has no permission.updated; one pair per overlap
          pending.add(data.id);
        } else if (type === 'permission.replied') {
          pending.delete(data.requestID); // unknown id: nothing to remove, the empty check below still holds
          if (pending.size === 0) post('resumed');
        } else if (typeof type === 'string' && type.startsWith('session.execution.')) {
          // A turn end closes any ask left open (a reject/abort path that emits no permission.replied is
          // unmeasured), so the NEXT turn's first ask posts 'waiting' again.
          if (sid === o.session_id && busy) { busy = false; pending.clear(); post('stop'); }
        }
      }
    } catch (e) { /* expected: the status loop is best effort; a broken stream never breaks the agent */ }
  })();
  // 3. cleanup: dispose of the MEMORY hook registration only. The status subscription keeps its current
  // semantics (it is owned by the event stream, exactly as before this change).
  if (ctx.session && typeof ctx.session.hook === 'function') {
    return {
      dispose: () => {
        memoryDisposed = true;
        const dispose = disposeMemoryHook;
        disposeMemoryHook = null;
        if (dispose) dispose();
      },
    };
  }
  return undefined;
}

const def = { id: 'ctm.status', setup };
module.exports = def;
module.exports.default = def;
