'use strict';

// ── Codex collaboration codec (pure leaf) ───────────────────────────
//
// Contract: the readable cross-provider delegation rule. Pure: no
// network, filesystem, timers, DB or randomness -- every value returned here is
// a JSON-safe fact derived from the arguments, so the same call always yields
// the same result (and no test needs a port, a clock or a fixture server).
//
// Both directions of the chat-translate route live here, because they must agree
// about one thing: a Codex collaboration call whose arguments are PLAINTEXT:
//
//   request  side: validateCollaborationInput(body)   refuse opaque/malformed
//                 history BEFORE any upstream request, and collect the tool
//                 declarations Codex spread over `tools` + developer
//                 `additional_tools` items.
//                 agentMessageToChat(item, itemIndex)  a readable Codex
//                 `agent_message` (the NEW_TASK / FINAL_ANSWER envelope, and any
//                 follow-up) becomes exactly ONE chat user message.
//   response side: makeTranslatedFunctionCall(fields) the ONE constructor used by
//                 the non-stream translator and by every SSE snapshot, so a
//                 translated collaboration call carries `encrypted_function_args:
//                 []` on all four surfaces (Codex reads a function call without
//                 that marker as opaque ciphertext and will not act on it).
//
// Nothing here reads or writes the upstream-native Responses body: a
// `passthrough` route never calls this module at all.

// node:crypto is used for sha256 ONLY (the handoff marker): a digest is a pure,
// deterministic function of its argument, so this module stays free of randomness
// -- no randomUUID/no randomBytes, and every call still returns the same value for
// the same arguments.
const crypto = require('node:crypto');

// The reserved V2 collaboration namespace (Codex multi_agents_v2.rs) and the
// older V1 one (multi_agent_v1). A call is only "readable plaintext" in the V2
// namespace -- V1's `spawn_agent` is a different wire contract entirely.
const COLLABORATION_NAMESPACE = 'collaboration';
const V1_COLLABORATION_NAMESPACE = 'multi_agent_v1';
const COLLABORATION_NAMESPACE_NAMES = Object.freeze([COLLABORATION_NAMESPACE, V1_COLLABORATION_NAMESPACE]);

// Exactly the three names Codex's router accepts as the V2 collaboration
// operations; every other member of that namespace (wait_agent, list_agents,
// interrupt_agent, ...) is an ordinary call and must stay byte-unchanged.
const COLLABORATION_OPERATIONS = Object.freeze(['spawn_agent', 'send_message', 'followup_task']);

const CODES = Object.freeze({
  UNSUPPORTED_HISTORY: 'unsupported_history',
  UNSUPPORTED_ITEM: 'unsupported_collaboration_item',
  INVALID_METADATA: 'invalid_collaboration_metadata',
  AMBIGUOUS_NAMESPACE: 'ambiguous_tool_namespace',
});

// Fixed, payload-free wording. An issue never carries provider text, task text or
// any opaque bytes -- only the typed code plus safe index/field/type facts.
const MESSAGES = Object.freeze({
  [CODES.UNSUPPORTED_HISTORY]: 'Opaque or encrypted response history cannot be replayed by this model route.',
  [CODES.UNSUPPORTED_ITEM]: 'This collaboration response history item is not readable by this model route.',
  [CODES.INVALID_METADATA]: 'Malformed collaboration metadata in response history; refusing instead of reinterpreting it.',
  [CODES.AMBIGUOUS_NAMESPACE]: 'Conflicting tool declarations share one wire name; refusing instead of misrouting a tool call.',
});

// ── diagnostics are FIXED LABELS, never caller-supplied strings ───────────
//
// `field` and `itemType` are public (they travel in the refusal body), and every
// value a call site might reach for is provider/agent controlled: a tool name, a
// namespace name or an item type can be a private sentinel or task text. So the ONE
// chokepoint below normalizes both against these literal allowlists -- anything not
// in the list becomes 'unknown'. A call site therefore cannot leak a name, a
// namespace or an arbitrary type through a refusal, even by mistake.
const DIAGNOSTIC_FIELDS = Object.freeze([
  'type', 'role', 'content', 'text', 'author', 'recipient',
  'encrypted_content', 'encrypted_function_args',
  'tools', // tool-declaration containers, and every declaration collision
  'unknown',
]);

const REPORTED_ITEM_TYPES = Object.freeze([
  'message', 'reasoning', 'function_call', 'custom_tool_call', 'function_call_output',
  'custom_tool_call_output', 'agent_message', 'additional_tools', 'compaction', 'item_reference',
  'tools', // the top-level tool-declaration container (not an input item)
  'unknown',
]);

// The Codex agent-message attribution envelope (captured verbatim: "Message
// Type: NEW_TASK\nTask name: ...\nSender: ...\nPayload:\n<task>").
const AGENT_ATTRIBUTION_HEADER_RE = /^\s*Message Type:\s/;
// The envelope's last header line (`Payload:`): the task/reply text is everything
// after it, so an envelope whose tail is blank carries no task at all.
const AGENT_PAYLOAD_LINE_RE = /(^|\n)[ \t]*Payload:([ \t]*)\n?/;

function isObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function hasOwn(value, key) {
  return isObject(value) && Object.hasOwn(value, key);
}

function isNullish(value) {
  return value === null || value === undefined;
}

function ok(value) {
  return { ok: true, value };
}

function fail(code, { itemIndex = -1, field = '', itemType = '' } = {}) {
  return {
    ok: false,
    error: {
      code,
      itemIndex: Number.isSafeInteger(itemIndex) ? itemIndex : -1,
      field: DIAGNOSTIC_FIELDS.includes(field) ? field : 'unknown',
      itemType: REPORTED_ITEM_TYPES.includes(itemType) ? itemType : 'unknown',
    },
  };
}

/** The fixed diagnostic label for an item's type: an allowlisted tag, else 'unknown'. */
function reportedItemType(item) {
  const type = isObject(item) ? item.type : null;
  return typeof type === 'string' && REPORTED_ITEM_TYPES.includes(type) ? type : 'unknown';
}

/** The fixed safe message for a codec issue code. */
function messageForCode(code) {
  return MESSAGES[code] || MESSAGES[CODES.INVALID_METADATA];
}

// ── opaque / malformed field metadata ────────────────────────────────────
//
// `encrypted_content` is Codex's ciphertext carrier for a task or a reasoning
// item: null and absence mean "nothing opaque here" (Codex serializes the field
// as JSON null), and every other value -- including an empty string and a
// non-string malformed value -- stays fail-closed HERE. A value that "looks
// readable" is NEVER reinterpreted as plaintext: that guess is exactly what would
// leak a readable-looking ciphertext into the prompt.
//
// carve-out: the ONE exception is a `reasoning` item's OWN top-level
// ciphertext, which validateCollaborationInput strips (on a copy, counted) before
// this check runs. Every other holder -- a content part, a task/agent_message, a
// function call -- reaches this function untouched and still refuses.
//
// `encrypted_function_args` is the function-call mirror of the same field, with
// different shape semantics: the vendor type is a list of ENCRYPTED ARGUMENT NAMES
// (`Option<Vec<String>>`), not ciphertext bytes. An empty array, null and absence
// are accepted as metadata without opaque fields, with replay keeping its exact
// arguments. Only [] explicitly marks plaintext to Codex; null/absence do not
// establish that task bytes are plaintext. A NONEMPTY array names values this route cannot
// read, so the call is opaque history and refuses. Any other non-null value
// (string/number/boolean/object) is malformed metadata and refuses rather than
// falling back to `{}`.
function opaqueFieldIssue(holder, { itemIndex, itemType }) {
  if (!isObject(holder)) return null;
  if (hasOwn(holder, 'encrypted_content') && !isNullish(holder.encrypted_content)) {
    return { code: CODES.UNSUPPORTED_HISTORY, itemIndex, field: 'encrypted_content', itemType };
  }
  if (hasOwn(holder, 'encrypted_function_args')) {
    const args = holder.encrypted_function_args;
    if (Array.isArray(args)) {
      if (args.length > 0) {
        return { code: CODES.UNSUPPORTED_HISTORY, itemIndex, field: 'encrypted_function_args', itemType };
      }
    } else if (!isNullish(args)) {
      return { code: CODES.INVALID_METADATA, itemIndex, field: 'encrypted_function_args', itemType };
    }
  }
  return null;
}

/** opaque/malformed metadata on an item itself or on any of its content parts. */
function historyIssueFor(item, itemIndex) {
  if (!isObject(item)) return null;
  const itemType = reportedItemType(item);
  const ownIssue = opaqueFieldIssue(item, { itemIndex, itemType });
  if (ownIssue) return ownIssue;
  if (Array.isArray(item.content)) {
    for (const part of item.content) {
      const partIssue = opaqueFieldIssue(part, { itemIndex, itemType });
      if (partIssue) return partIssue;
    }
  }
  return null;
}

// ── readable agent_message → one chat user message ────────────────────────

// Only reached for a message whose own text does NOT already carry Codex's
// attribution envelope. Deterministic key order; labelled as agent data so it can
// never be mistaken for a user instruction or hoisted into system instructions.
function attributionHeader(author, recipient) {
  return JSON.stringify({ agent_message: { author: author ?? null, recipient: recipient ?? null } });
}

function attributionField(item, field, itemIndex) {
  if (!hasOwn(item, field) || isNullish(item[field])) return { value: null };
  if (typeof item[field] !== 'string') {
    return { error: fail(CODES.INVALID_METADATA, { itemIndex, field, itemType: 'agent_message' }) };
  }
  return { value: item[field] };
}

/**
 * The task/reply text of a RECOGNIZED Codex attribution envelope, or null when the
 * text does not carry one. The envelope is `Message Type: …` followed by a
 * `Payload:` header line; everything after that line is the task text (which may be
 * empty -- the caller refuses an empty tail rather than sending an empty task).
 */
function attributionPayload(text) {
  if (!AGENT_ATTRIBUTION_HEADER_RE.test(text)) return null;
  const match = AGENT_PAYLOAD_LINE_RE.exec(text);
  if (!match) return null;
  return text.slice(match.index + match[0].length);
}

/**
 * Convert one readable Codex `agent_message` into a single chat user message.
 *
 * Every content part must be a non-empty `input_text` with a string `text`; the
 * parts are concatenated in their ORIGINAL order with no separator, so the
 * attribution envelope ("...Payload:\n<task>") stays byte-exact. An unknown or
 * malformed part, an empty task (including a recognized envelope whose `Payload:`
 * tail is blank), or any non-null `encrypted_content` refuses before any upstream
 * request rather than sending an empty or opaque task.
 *
 * @param {object} item one Responses input item of type 'agent_message'
 * @param {number} [itemIndex] its index in `input`, for the typed refusal
 * @returns {{ok:true,value:{role:'user',content:string}}|{ok:false,error:object}}
 */
function agentMessageToChat(item, itemIndex = -1) {
  if (!isObject(item)) {
    return fail(CODES.UNSUPPORTED_ITEM, { itemIndex, field: 'content', itemType: 'agent_message' });
  }
  if (!Array.isArray(item.content) || item.content.length === 0) {
    return fail(CODES.UNSUPPORTED_ITEM, { itemIndex, field: 'content', itemType: 'agent_message' });
  }
  const texts = [];
  for (const part of item.content) {
    if (!isObject(part)) {
      return fail(CODES.UNSUPPORTED_ITEM, { itemIndex, field: 'content', itemType: 'agent_message' });
    }
    if (hasOwn(part, 'encrypted_content') && !isNullish(part.encrypted_content)) {
      return fail(CODES.UNSUPPORTED_HISTORY, { itemIndex, field: 'encrypted_content', itemType: 'agent_message' });
    }
    if (part.type !== 'input_text' || typeof part.text !== 'string') {
      return fail(CODES.UNSUPPORTED_ITEM, { itemIndex, field: 'content', itemType: 'agent_message' });
    }
    texts.push(part.text);
  }
  const text = texts.join('');
  const payload = attributionPayload(text);
  if (payload === null ? text.trim().length === 0 : payload.trim().length === 0) {
    return fail(CODES.UNSUPPORTED_ITEM, { itemIndex, field: 'text', itemType: 'agent_message' });
  }
  const author = attributionField(item, 'author', itemIndex);
  if (author.error) return author.error;
  const recipient = attributionField(item, 'recipient', itemIndex);
  if (recipient.error) return recipient.error;
  const wrapped = payload !== null || AGENT_ATTRIBUTION_HEADER_RE.test(text);
  const prefixed = !wrapped && (author.value !== null || recipient.value !== null)
    ? `${attributionHeader(author.value, recipient.value)}\n${text}`
    : text;
  return ok({ role: 'user', content: prefixed });
}

// ── declaration collection (top-level tools + developer additional_tools) ──

// True for the two reserved collaboration namespaces: the only place where a
// flattened name collision can silently break a lead's delegation (a call comes
// back without its `collaboration` namespace and so without the readable-args
// marker, or worse, attributed to some other namespace).
function isCollaborationNamespaceName(name) {
  return typeof name === 'string' && COLLABORATION_NAMESPACE_NAMES.includes(name);
}

// One wire name may only mean one thing. A byte-equivalent duplicate declaration
// (the same namespace declared both top-level and in a developer
// `additional_tools` item, say) deduplicates.
//
// A genuine disagreement is a flattening collision. It is refused whenever a
// collaboration namespace is one of the claimants -- that is where a misroute
// silently loses the delegation. Two UNRELATED hosted namespaces that flatten to
// the same member name are NOT refused and are no longer emitted as duplicates:
// tool-wire-names.js qualifies each colliding member under a distinct wire name
// (e.g. `mcp__codex_apps__github_fetch`), so every emitted chat tool name stays
// unique -- a request with two bare `_fetch` members used to reach the upstream
// as a duplicate-name 400. Refusing them
// would reject a legitimate Codex tool list over an unrelated hosted tool, which
// this module explicitly does not do.
function classifyWireName(seen, name, namespace, signature, meta) {
  const prior = seen.get(name);
  if (prior === undefined) {
    seen.set(name, { namespace, signature });
    return { status: 'new' };
  }
  const equivalent = prior.namespace === namespace && prior.signature === signature;
  if (equivalent) return { status: 'duplicate' };
  if (isCollaborationNamespaceName(prior.namespace) || isCollaborationNamespaceName(namespace)) {
    // `field: 'tools'` deliberately carries no name: the colliding name is a
    // provider-controlled string (and the refusal body is public).
    return { status: 'conflict', issue: fail(CODES.AMBIGUOUS_NAMESPACE, { itemIndex: meta.itemIndex, field: 'tools', itemType: meta.itemType }) };
  }
  return { status: 'new' };
}

/**
 * Collect the supported tool declarations from one or more declaration
 * containers, in container and declaration order.
 *
 * @param {Array<{tools:Array, itemIndex:number, itemType:string}>} containers
 * @returns {{ok:true,declarations:object[],namespaces:string[]}|{ok:false,error:object}}
 */
function collectDeclarations(containers) {
  const declarations = [];
  const seenNames = new Map();
  const seenNamespaces = new Map();
  for (const container of containers) {
    for (let index = 0; index < container.tools.length; index += 1) {
      const decl = container.tools[index];
      if (!isObject(decl)) continue;
      const meta = { itemIndex: container.itemIndex, itemType: container.itemType };
      if (decl.type === 'function' || decl.type === 'custom') {
        if (typeof decl.name !== 'string' || !decl.name) continue; // existing drop policy: no name, no wire function
        const verdict = classifyWireName(seenNames, decl.name, null, JSON.stringify(decl), meta);
        if (verdict.status === 'conflict') return verdict.issue;
        if (verdict.status === 'new') declarations.push(decl);
        continue;
      }
      if (decl.type === 'namespace') {
        if (typeof decl.name !== 'string' || !decl.name) continue; // existing drop policy
        const isCollaborationNamespace = isCollaborationNamespaceName(decl.name);
        if (!Array.isArray(decl.tools)) {
          // A collaboration declaration container is never silently dropped: its
          // members are what Codex will call. An unrelated malformed namespace
          // keeps the existing drop policy rather than refusing the turn.
          if (isCollaborationNamespace) {
            return fail(CODES.UNSUPPORTED_ITEM, { itemIndex: meta.itemIndex, field: 'tools', itemType: meta.itemType });
          }
          continue;
        }
        const signature = JSON.stringify(decl);
        const prior = seenNamespaces.get(decl.name);
        if (prior !== undefined) {
          if (prior !== signature) {
            // `field: 'tools'` again -- the namespace name is provider-controlled.
            return fail(CODES.AMBIGUOUS_NAMESPACE, { itemIndex: meta.itemIndex, field: 'tools', itemType: meta.itemType });
          }
          continue; // byte-equivalent duplicate container: keep the first
        }
        seenNamespaces.set(decl.name, signature);
        for (const member of decl.tools) {
          if (!isObject(member) || member.type !== 'function' || typeof member.name !== 'string' || !member.name) continue;
          const memberVerdict = classifyWireName(seenNames, member.name, decl.name, JSON.stringify(member), meta);
          if (memberVerdict.status === 'conflict') return memberVerdict.issue;
        }
        declarations.push(decl);
        continue;
      }
      // web_search / local_shell / tool_search / mcp_* / anything else: unchanged
      // hosted-tool drop policy -- enumerating these is deliberate, so an
      // unrelated hosted item is never refused by accident.
    }
  }
  return { ok: true, declarations, namespaces: [...seenNamespaces.keys()] };
}

function detectMode(namespaces, items) {
  const hasV2 = namespaces.includes(COLLABORATION_NAMESPACE);
  const hasV1 = namespaces.includes(V1_COLLABORATION_NAMESPACE);
  if (hasV2 && !hasV1) return 'codex-v2';
  if (hasV1 && !hasV2) return 'codex-v1';
  if (hasV1 && hasV2) return 'unknown';
  const hasAgentMessage = items.some((item) => isObject(item) && item.type === 'agent_message');
  return hasAgentMessage ? 'unknown' : 'none';
}

function normalizeItems(input) {
  if (Array.isArray(input)) return input;
  // A bare string `input` is exactly one user turn.
  if (typeof input === 'string' && input.length > 0) {
    return [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: input }] }];
  }
  return [];
}

/**
 * Preflight a Responses request body for the chat-translate route.
 *
 * A
 * `reasoning` item's own top-level `encrypted_content` is the ONE opaque carrier
 * this route may drop -- an OpenAI reasoning ciphertext is bound to its issuer and
 * can never be read by a routed chat upstream, and the vendor itself omits
 * incompatible reasoning on a family switch. The strip is a COPY: the caller's
 * body is never mutated, and every other carrier (a content part, an
 * `agent_message`, a `compaction`/`item_reference` item, `encrypted_function_args`)
 * stays fail-closed exactly as before.
 *
 * @param {unknown} body
 * @returns {{ok:true,value:{mode:'codex-v1'|'codex-v2'|'none'|'unknown',items:object[],tools:object[],droppedReasoningCiphertext:number}}
 *   |{ok:false,error:{code:string,itemIndex:number,field:string,itemType:string}}}
 */
function validateCollaborationInput(body) {
  const source = isObject(body) ? body : {};
  const sourceItems = normalizeItems(source.input);
  const items = [];
  let droppedReasoningCiphertext = 0;
  for (let itemIndex = 0; itemIndex < sourceItems.length; itemIndex += 1) {
    const original = sourceItems[itemIndex];
    if (!isObject(original)) { items.push(original); continue; }
    const itemType = reportedItemType(original);
    if (itemType === 'compaction' || itemType === 'item_reference') {
      return fail(CODES.UNSUPPORTED_HISTORY, { itemIndex, field: 'type', itemType });
    }
    // Drop only a reasoning item's OWN top-level ciphertext, on a copy.
    // Its content parts and its encrypted_function_args are checked UNCHANGED just
    // below, so the preflight keeps refusing them on the same item.
    let item = original;
    if (itemType === 'reasoning' && hasOwn(original, 'encrypted_content') && !isNullish(original.encrypted_content)) {
      item = { ...original };
      delete item.encrypted_content;
      droppedReasoningCiphertext += 1;
    }
    const historyIssue = historyIssueFor(item, itemIndex);
    if (historyIssue) return { ok: false, error: historyIssue };
    if (itemType === 'agent_message') {
      const converted = agentMessageToChat(item, itemIndex);
      if (!converted.ok) return converted;
    }
    items.push(item);
  }
  const containers = [];
  if (Array.isArray(source.tools)) containers.push({ tools: source.tools, itemIndex: -1, itemType: 'tools' });
  for (let itemIndex = 0; itemIndex < items.length; itemIndex += 1) {
    const item = items[itemIndex];
    if (!isObject(item) || item.type !== 'additional_tools') continue;
    // A tool-declaration container is a DEVELOPER item. Anything
    // else claiming the type (a `user` item, a missing/invalid role) is refused as
    // an unsupported collaboration item rather than trusted as declarations.
    if (item.role !== 'developer') {
      return fail(CODES.UNSUPPORTED_ITEM, { itemIndex, field: 'role', itemType: 'additional_tools' });
    }
    if (!Array.isArray(item.tools)) {
      return fail(CODES.UNSUPPORTED_ITEM, { itemIndex, field: 'tools', itemType: 'additional_tools' });
    }
    containers.push({ tools: item.tools, itemIndex, itemType: 'additional_tools' });
  }
  const collected = collectDeclarations(containers);
  if (!collected.ok) return collected;
  return ok({
    mode: detectMode(collected.namespaces, items),
    items,
    tools: collected.declarations,
    // How many reasoning items lost their ciphertext, so the caller can log
    // one line per request instead of dropping silently.
    droppedReasoningCiphertext,
  });
}

// ── handed-off compaction drop ────────────────────────────────────
//
// A Codex lead whose history holds an OpenAI-encrypted `compaction` item cannot
// replay that item to a routed (chat-translate) upstream: the ciphertext is bound
// to its issuer and reads as garbage there. The handoff path therefore injects,
// into the target thread, ONE developer message carrying a plaintext summary and
// naming -- by SHA-256 of the ciphertext it replaces -- the exact compaction item
// it stands for:
//
//   <ctm_handoff compaction_sha256="<64 lowercase hex>" source_model="<model>">
//   …summary…
//   </ctm_handoff>
//
// Codex then sends every subsequent request with BOTH the `compaction` item
// (verbatim) and, later in `input`, that developer message. The pairing is the
// whole contract: a compaction item is dropped IFF its own replacement is present
// in the SAME request, at a LATER index. An unmatched compaction item is history
// this route cannot read and stays exactly where it was, so `validateCollaborationInput`
// keeps refusing it (fail-closed) rather than silently losing a turn.
//
// The drop is a COPY: the caller's body object and its `input` array are never
// mutated, and the caller's own body reference is returned untouched when nothing
// was dropped.

const HANDOFF_MARKER_PREFIX = '<ctm_handoff compaction_sha256="';

/** sha256 (utf8) of a ciphertext string, lowercase hex. */
function ciphertextSha256(encryptedContent) {
  return crypto.createHash('sha256').update(encryptedContent, 'utf8').digest('hex');
}

/** True for a `compaction` item whose own ciphertext is present and non-empty. */
function isCiphertextCompaction(item) {
  return isObject(item)
    && item.type === 'compaction'
    && typeof item.encrypted_content === 'string'
    && item.encrypted_content.length > 0;
}

/**
 * True for the handoff developer message that REPLACES the compaction item whose
 * ciphertext hashes to `sha`.
 *
 * The shape is exact and deliberately narrow: a `message` item whose role is
 * `developer`, whose `content` is an array, and whose FIRST part starts with the
 * literal marker prefix. A bare string `content`, a second-part marker, a
 * `role:'user'` message, a leading space before the marker or a marker for another
 * ciphertext all fail here -- the marker is the pairing proof, so a near-miss must
 * never be treated as one.
 */
function isHandoffMarkerFor(item, sha) {
  if (!isObject(item) || item.type !== 'message' || item.role !== 'developer') return false;
  if (!Array.isArray(item.content) || item.content.length === 0) return false;
  const first = item.content[0];
  if (!isObject(first) || first.type !== 'input_text' || typeof first.text !== 'string') return false;
  return first.text.startsWith(`${HANDOFF_MARKER_PREFIX}${sha}"`);
}

/**
 * Omit every `compaction` item whose handoff replacement is present LATER in the
 * same `input`.
 *
 * @param {unknown} body a Responses request body
 * @returns {{ok:true, body:object, droppedHandedOffCompactions:number}} `body` is
 *   the caller's own object (same reference) whenever nothing was dropped.
 */
function dropHandedOffCompactions(body) {
  const source = isObject(body) ? body : {};
  const items = normalizeItems(source.input);
  let droppedHandedOffCompactions = 0;
  const kept = [];
  for (let index = 0; index < items.length; index += 1) {
    const item = items[index];
    if (isCiphertextCompaction(item)) {
      const sha = ciphertextSha256(item.encrypted_content);
      let covered = false;
      for (let later = index + 1; later < items.length; later += 1) {
        if (isHandoffMarkerFor(items[later], sha)) { covered = true; break; }
      }
      if (covered) { droppedHandedOffCompactions += 1; continue; }
    }
    kept.push(item);
  }
  if (droppedHandedOffCompactions === 0) return { ok: true, body, droppedHandedOffCompactions };
  return { ok: true, body: { ...source, input: kept }, droppedHandedOffCompactions };
}

// ── translated function-call constructor ─────────────────────────────────

/** True only for a translated call Codex must read as readable plaintext args. */
function isReadableCollaborationCall(name, namespace) {
  return namespace === COLLABORATION_NAMESPACE && COLLABORATION_OPERATIONS.includes(name);
}

/**
 * The ONE constructor for a translated chat function call, shared by the
 * non-stream translator and by the SSE added/done/completed snapshots so a call
 * cannot mean different things on different surfaces.
 *
 * `encrypted_function_args: []` is emitted ONLY for a namespace-exact
 * `collaboration` call on one of the three collaboration operations: the empty
 * array is the marker that says "these arguments are plaintext", which is what
 * makes Codex act on a task the chat model produced. Ordinary calls, custom
 * tools, V1 (`multi_agent_v1`) members and upstream-native Responses bodies are
 * left byte-unchanged.
 *
 * @param {{id:string, callId:string, name:string, arguments:string,
 *   status:'in_progress'|'completed', namespace?:string}} fields
 * @returns {object}
 */
function makeTranslatedFunctionCall(fields = {}) {
  const item = {
    type: 'function_call',
    id: fields.id,
    call_id: fields.callId,
    name: fields.name,
    arguments: fields.arguments,
    status: fields.status,
  };
  if (typeof fields.namespace === 'string' && fields.namespace.length > 0) item.namespace = fields.namespace;
  if (isReadableCollaborationCall(fields.name, fields.namespace)) item.encrypted_function_args = [];
  return item;
}

module.exports = {
  validateCollaborationInput,
  dropHandedOffCompactions,
  agentMessageToChat,
  makeTranslatedFunctionCall,
  isReadableCollaborationCall,
  messageForCode,
  DIAGNOSTIC_FIELDS,
  REPORTED_ITEM_TYPES,
  COLLABORATION_NAMESPACE,
  V1_COLLABORATION_NAMESPACE,
  COLLABORATION_OPERATIONS,
  CODES,
};
