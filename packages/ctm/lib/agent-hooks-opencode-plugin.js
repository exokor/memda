'use strict';
// The CTM-owned OpenCode plugin (~/.config/opencode/plugins/ctm-status.js), as text. OpenCode has no
// settings hook table, only plugin modules, so the installer writes this file. The first line marks it
// as ours: the installer never overwrites or deletes a file at that path without it.
//
// The plugin runs under Bun inside opencode: no imports, never throws, never awaits a request (a slow
// CTM must not stall the agent), aborts a request after 1500 ms. It is inert when CTM_SESSION_ID or
// CTM_PORT is unset (opencode started outside CTM). It carries no port, so one file serves any CTM.
//
// Event names and payloads are checked against @opencode-ai/sdk 1.17.11 (plugin Hooks.event, Event union):
//   session.status { sessionID, status: { type: 'busy' | 'idle' | 'retry' } }   busy = a turn is running
//   session.idle { sessionID }                                                   the turn is over
//   permission.updated (1.17) / permission.asked (1.18) { sessionID, ... }       a permission ask is open
//   permission.replied { sessionID, ... }                                        the ask was answered
//   session.created { info: { id, parentID? } }
// tool.execute.before receives { tool, sessionID, callID }.
// A child (subagent) session shares the process; its idle must not close the parent's turn, so a
// session.created with a parentID puts that id on an ignore list for start and stop.
// A child's busy/retry and idle post once per transition to /hook/opencode/child { child_session_id, state }.
// start and stop post only on a TRANSITION per session id (busy -> start once; the first idle after it, from
// session.status idle or session.idle, -> stop once), because a repeated start would clear a pending wait.
//
// The SAME file also
// delivers a Memda memory briefing, WITHOUT touching the status contract above.
//   * The portable client factory is spliced in as SOURCE (it is the identical function OpenCode 2
//     require()s, lib/opencode-v2-plugin/memory-client.js) because a plugin running inside OpenCode's
//     process can import nothing. It is the only place the notice envelope's bytes exist.
//   * chat.message observes the USER's own text from output.parts (never mutates it) and records it for
//     the process's confirmed ROOT provider session only. A child/subagent turn is never a memory turn.
//   * chat.system.transform (the 1.19.5 name is experimental.chat.system.transform; both keys are
//     registered, and only one exists in any given build) APPENDS the notice to output.system for a
//     known root with a nonempty latest prompt. The user's canonical messages are never touched, and
//     every actual model call re-retrieves, so a correction/forget is visible on the next call.
//   * An unknown session id is resolved through the SDK (bounded 2 s) rather than presumed to be root,
//     and at most ONE root is ever captured.

const MANAGED_LINE = '// ctm:managed';

// The exact source of the shared factory, spliced in BY VALUE. An interpolated value is inserted
// verbatim and is never re-parsed as template source, so the factory's own escapes and template
// literals need no escaping here -- and must not get any: escaping them would change the code.
const MEMORY_CLIENT_SOURCE = require('./opencode-v2-plugin/memory-client').createMemoryContextClient.toString();

const PLUGIN_SOURCE = `${MANAGED_LINE}
// Reports OpenCode turn state to CTM so the session card is exact. Owned by CTM: Disable removes it.
// It also delivers a Memda memory briefing; see lib/opencode-v2-plugin/memory-client.js.
const createMemoryContextClient = ${MEMORY_CLIENT_SOURCE};

export const CtmStatusPlugin = async ({ directory, client } = {}) => {
  const id = process.env.CTM_SESSION_ID;
  const port = process.env.CTM_PORT;
  const processGeneration = process.env.CTM_MODEL_PROCESS_GENERATION;
  if (!id || !port) return {};
  const memory = createMemoryContextClient({ ctm_session_id: id, process_generation: processGeneration, port });
  // Built with fromCharCode because this whole file is one template literal in the generator: a source
  // escape here would be eaten before the plugin is ever written.
  const NL = String.fromCharCode(10);
  const SDK_TIMEOUT_MS = 2000;
  const PROMPT_LIMIT = 8000;
  let rootId = null; // the process's ONE confirmed root provider session (never a growing map)
  let latestPrompt = ''; // the latest user text seen for that root
  let sdkInFlight = false; // ONE unresolved client.session.get at a time (a hung lookup is not retried per turn)
  const injected = new WeakMap(); // output.system array -> { index, text } of the notice THIS plugin appended
  const children = new Set();
  const childState = new Map(); // child session id -> 'busy' | 'idle'
  const turn = new Map(); // session id -> 'busy' | 'stopped'; absent until the first busy or idle is seen
  const post = (route, extra) => {
    try {
      fetch('http://127.0.0.1:' + port + '/hook/opencode/' + route, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ ctm_id: id, process_generation: processGeneration || undefined, cwd: directory, ...extra }),
        signal: AbortSignal.timeout(1500),
      }).catch(() => {});
    } catch (e) { /* a status report is best effort */ }
  };
  // Append to an accumulating prompt while keeping it inside PROMPT_LIMIT, so a huge turn is never
  // copied whole and the cut never splits a surrogate pair.
  const appendBounded = (text, piece) => {
    if (text.length >= PROMPT_LIMIT) return text;
    const room = PROMPT_LIMIT - text.length;
    if (piece.length <= room) {
      const whole = text + piece;
      if (whole.length < PROMPT_LIMIT) return whole;
      const last = whole.charCodeAt(PROMPT_LIMIT - 1);
      return last >= 0xD800 && last <= 0xDBFF ? whole.slice(0, PROMPT_LIMIT - 1) : whole;
    }
    let cut = room;
    const code = piece.charCodeAt(cut - 1);
    if (code >= 0xD800 && code <= 0xDBFF) cut -= 1;
    return text + piece.slice(0, cut);
  };
  // Strict parent evidence, shared by session.created and the SDK result: ONLY an absent, null or empty
  // parentID proves 'root'. A nonempty STRING is a child; anything else (a number, an object, false) is
  // malformed and proves nothing, so it can never be taken for this process's root.
  const parentVerdict = (parentID) => {
    if (parentID === undefined || parentID === null || parentID === '') return 'root';
    return typeof parentID === 'string' ? 'child' : 'unknown';
  };
  // The bounded SDK lookup for an unknown session id (the resumed-root case: OpenCode never emitted a
  // session.created for it). 'root' is returned ONLY for a result that names this very id, bears no
  // error, and passes parentVerdict; a malformed/error/mismatched result, a missing SDK, or a call that
  // outruns the 2 s guard is 'unknown' -- never presumed root, so no memory is fetched on a guess (a
  // grandchild is a child too, since it names its own parent, not the root). While one lookup is
  // unresolved (even after the caller's guard elapsed) no second one starts, so a hung SDK cannot turn
  // into one lookup per turn.
  const resolveSession = async (sessionID) => {
    const get = client && client.session && typeof client.session.get === 'function' ? client.session.get.bind(client.session) : null;
    if (!get) return 'unknown';
    if (sdkInFlight) return 'unknown';
    sdkInFlight = true;
    let released = false;
    const release = () => { if (!released) { released = true; sdkInFlight = false; } };
    const TIMEOUT = Symbol('sdk-timeout');
    let timer = null;
    const guard = new Promise((resolve) => { timer = setTimeout(() => resolve(TIMEOUT), SDK_TIMEOUT_MS); });
    try {
      const call = Promise.resolve().then(() => get({ path: { id: sessionID } }));
      // The reservation is held until the ACTUAL call settles, not until the caller's guard elapses.
      call.then(release, release);
      const raced = await Promise.race([call, guard]);
      if (raced === TIMEOUT) return 'unknown';
      if (!raced || typeof raced !== 'object') return 'unknown';
      if (raced.error !== undefined && raced.error !== null) return 'unknown';
      const data = raced.data;
      if (!data || typeof data !== 'object' || data.id !== sessionID) return 'unknown';
      return parentVerdict(data.parentID);
    } catch (e) {
      return 'unknown';
    } finally {
      if (timer !== null) clearTimeout(timer);
    }
  };

  // The text parts of a message, joined with newlines, WITHOUT touching the parts themselves. Only
  // 'text' parts count: a file/tool/reasoning part is not the user's words. The join is bounded WHILE it
  // is assembled, so an enormous turn is never copied out of the event in the first place.
  const textOfParts = (parts) => {
    if (!Array.isArray(parts)) return '';
    let text = '';
    for (const part of parts) {
      if (!part || part.type !== 'text' || typeof part.text !== 'string' || !part.text) continue;
      if (text) text = appendBounded(text, NL);
      text = appendBounded(text, part.text);
      if (text.length >= PROMPT_LIMIT) break;
    }
    return text;
  };

  // The model-call hook. It APPENDS the briefing to output.system and never touches the canonical user
  // messages. A prior notice THIS plugin put on the same array (the host may reuse it between calls) is
  // removed first, so a refresh can neither duplicate nor leave forgotten memory behind.
  //
  // output.system holds PRIMITIVES here, so ownership is (slot, value): the index we pushed at plus the
  // exact text we pushed. Our entry is removed only while that slot still holds our text -- a string
  // compared by VALUE cannot tell two identical notices apart, and removing the first equal string would
  // delete a notice another plugin added.
  const systemTransform = async (input, output) => {
    try {
      const system = output && output.system;
      if (!Array.isArray(system)) return;
      const previous = injected.get(system);
      if (previous !== undefined) {
        injected.delete(system);
        if (system[previous.index] === previous.text) system.splice(previous.index, 1);
      }
      const sid = input && input.sessionID;
      if (rootId === null || sid !== rootId || !latestPrompt) return;
      const notice = await memory.recall(sid, latestPrompt);
      if (typeof notice !== 'string' || !notice) return;
      system.push(notice);
      injected.set(system, { index: system.length - 1, text: notice });
    } catch (e) { /* never break the agent */ }
  };

  return {
    event: async ({ event }) => {
      try {
        const type = event && event.type;
        const props = (event && event.properties) || {};
        const sid = props.sessionID ?? (props.info && props.info.id);
        const extra = sid ? { session_id: sid } : {};
        if (type === 'session.created') {
          const parentId = props.info && props.info.parentID;
          const verdict = parentVerdict(parentId);
          if (verdict === 'child' && sid) children.add(sid);
          // Root evidence, on the SAME strict rule as the SDK path: only an absent/null/empty
          // parentID proves this process's own root (and only the first one is kept, so a later event can
          // never replace it). A malformed parentID -- a number, an object, false -- proves nothing and
          // is neither a child nor a root.
          else if (verdict === 'root' && sid && rootId === null) rootId = sid;
          post('session', { ...extra, parent_session_id: typeof parentId === 'string' ? parentId : '' });
        } else if (type === 'permission.asked' || type === 'permission.updated') post('waiting', extra);
        else if (type === 'permission.replied') post('resumed', extra);
        else if (sid && children.has(sid)) {
          // A child session is background work of the parent turn. Probed on 1.18.34: it emits session.status
          // busy (repeatedly) then idle while the parent stays busy. One post per transition; the parent's own
          // start/stop never see it.
          const cs = type === 'session.idle' ? 'idle' : props.status && props.status.type;
          const next = cs === 'idle' ? 'idle' : (cs === 'busy' || cs === 'retry') ? 'busy' : '';
          if (next && childState.get(sid) !== next) { childState.set(sid, next); post('child', { child_session_id: sid, state: next }); }
        }
        else if (type === 'session.status' || type === 'session.idle') {
          const key = sid || '';
          const status = type === 'session.idle' ? 'idle' : props.status && props.status.type;
          if (status === 'busy') {
            if (turn.get(key) !== 'busy') { turn.set(key, 'busy'); post('start', extra); }
          } else if (status === 'idle') {
            if (turn.get(key) !== 'stopped') { turn.set(key, 'stopped'); post('stop', extra); }
          }
        }
      } catch (e) { /* never break the agent */ }
    },
    'tool.execute.before': async (input) => {
      try {
        post('menu', input && input.sessionID ? { session_id: input.sessionID } : {});
      } catch (e) { /* never break the agent */ }
    },
    'chat.message': async (input, output) => {
      try {
        const sid = input && input.sessionID;
        if (!sid) return;
        // An assistant/tool message is not the user's prompt. A shape without a role is treated as
        // user input (the observed 1.19.5 payload), never as a reason to invent text.
        const message = output && output.message;
        if (message && typeof message.role === 'string' && message.role !== 'user') return;
        const text = textOfParts(output && output.parts);
        if (rootId === null) {
          // Nothing to resolve a session with, and no root to compare against yet.
          if (!text) return;
          if (children.has(sid)) return;
          const verdict = await resolveSession(sid);
          if (verdict === 'child') { children.add(sid); return; }
          if (verdict !== 'root') return;
          // At most ONE root: a resolution that settles after the root is known cannot replace it.
          if (rootId === null) rootId = sid;
        }
        if (sid !== rootId) return;
        // The confirmed root's NEWEST accepted user turn decides the prompt -- EMPTY INCLUDED: an
        // image-only (or otherwise text-less) turn must not keep retrieving against the previous turn's
        // text, so the stale prompt is cleared here, before the emptiness of this turn is considered.
        // A child, a foreign session and a non-user message returned above, so their turns never clear it.
        latestPrompt = text;
      } catch (e) { /* never break the agent */ }
    },
    // The 1.19.5 hook is experimental.chat.system.transform; the shorter name is registered too so one
    // file serves either spelling (only one of the two exists in a given build).
    'chat.system.transform': systemTransform,
    'experimental.chat.system.transform': systemTransform,
  };
};
`;

const PLUGIN_HASH = require('crypto').createHash('sha256').update(PLUGIN_SOURCE).digest('hex');

module.exports = { PLUGIN_SOURCE, PLUGIN_HASH, MANAGED_LINE };
