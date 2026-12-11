'use strict';

// Pure wire-name planning for the chat-translate route (Responses face).
//
// Codex declares MCP servers as `{type:'namespace', name, tools:[...members]}`
// entries. Chat Completions has no namespaces, so the proxy flattens every
// member to a chat function under the member's BARE name. Codex 0.172 ships many
// hosted namespaces whose members share a bare name -- `mcp__codex_apps__github`,
// `mcp__codex_apps__google_drive`, ... each with `_fetch`, `_search`,
// `_get_profile` -- so a single turn can flatten a large number of chat tools with
// duplicate names, and AWS Bedrock rejects the whole request as a duplicate
// tool definition. This module
// computes a UNIQUE wire name for every emitted function:
//
//   * a bare name claimed by exactly one distinct declaration is emitted bare
//     (byte-identical to the pre-fix body, so a request with no collision is
//     unchanged);
//   * when a bare name is claimed by more than one distinct declaration (after
//     byte-equivalent duplicates collapse), a top-level `function`/`custom` tool
//     keeps the bare name and every colliding NAMESPACE member is qualified:
//     `namespace + member` when the member starts with `_` (Codex's own MCP
//     convention), else `namespace + '__' + member`, with every character outside
//     `[A-Za-z0-9_-]` replaced by `_`;
//   * a qualified name longer than 64 chars -- or one that still collides with any
//     other wire name -- falls back to the first 55 chars + `_` + the first 8 hex
//     chars of sha256(`namespace` + '\0' + `member`).
//
// Pure functions, no I/O, no module state. It requires only node:crypto, so the
// callers stay acyclic.

const crypto = require('node:crypto');

// The wire-name ceiling: OpenAI-compatible tool names are capped at 64 chars.
const MAX_WIRE_NAME = 64;
// Length kept from the (sanitized, qualified) name before the hash suffix; 55 + 1
// + 8 = 64 keeps the hashed form inside MAX_WIRE_NAME.
const HASH_PREFIX_LEN = 55;

/**
 * Replace every character outside `[A-Za-z0-9_-]` with `_`.
 * @param {string} s
 * @returns {string}
 */
function sanitizeWireName(s) {
  return String(s).replace(/[^A-Za-z0-9_-]/g, '_');
}

/**
 * The preferred qualified wire name for a namespace member: the namespace and the
 * member concatenated, using Codex's own `namespace + member` convention when the
 * member already starts with `_` (so `mcp__a` + `_fetch` -> `mcp__a_fetch`),
 * otherwise `namespace + '__' + member`. Sanitized to `[A-Za-z0-9_-]`.
 * @param {string} namespace
 * @param {string} member bare member name
 * @returns {string}
 */
function qualifiedWireName(namespace, member) {
  const ns = String(namespace == null ? '' : namespace);
  const m = String(member);
  const base = m.startsWith('_') ? `${ns}${m}` : `${ns}__${m}`;
  return sanitizeWireName(base);
}

/**
 * The collision-proof fallback: the first 55 chars of the qualified name + `_` +
 * the first 8 hex chars of sha256(`namespace` + '\0' + `member`). `attempt > 0`
 * mixes the attempt into the digest so a (astronomically unlikely) digest clash
 * still terminates with a fresh, still-deterministic name.
 * @param {string} namespace
 * @param {string} member bare member name
 * @param {number} [attempt]
 * @returns {string} at most MAX_WIRE_NAME chars, matching `^[A-Za-z0-9_-]{1,64}$`
 */
function hashedWireName(namespace, member, attempt = 0) {
  const ns = String(namespace == null ? '' : namespace);
  const seed = attempt === 0 ? `${ns}\0${member}` : `${ns}\0${member}\0${attempt}`;
  const digest = crypto.createHash('sha256').update(seed, 'utf8').digest('hex').slice(0, 8);
  const prefix = qualifiedWireName(ns, member).slice(0, HASH_PREFIX_LEN);
  return `${prefix}_${digest}`;
}

/**
 * One flattened declaration, in declaration order.
 * @typedef {{kind:'function'|'custom'|'member',
 *   namespace:string|null, name:string, wireName:string, decl:object}} ToolEntry
 */

/**
 * Flatten the codec's declarations to a unique-wire-name plan.
 *
 * @param {object[]} declarations the codec's collected tools (top-level
 *   `function`/`custom` entries plus `namespace` containers)
 * @returns {{
 *   entries: ToolEntry[],
 *   toolNamespaceMap: Object<string,string>,
 *   toolWireNames: Object<string,{name:string,namespace:string}>,
 *   wireNameByMember: Map<string,string>
 * }}
 *   `toolNamespaceMap` keeps the existing meaning (bare member name -> namespace)
 *   for names emitted unchanged; a QUALIFIED member is deliberately absent from it;
 *   `toolWireNames` maps each QUALIFIED wire name back to the original
 *   `{name, namespace}`; `wireNameByMember` is keyed `namespace + '\0' + name` for
 *   the history-replay reverse lookup.
 */
function planToolWireNames(declarations) {
  const decls = Array.isArray(declarations) ? declarations : [];

  // 1) Flatten to ordered entries, applying exactly the pre-existing drop policy
  //    and collapsing a byte-equivalent duplicate member inside one namespace.
  const flat = [];
  for (const d of decls) {
    if (!d) continue;
    if (d.type === 'function' || d.type === 'custom') {
      if (typeof d.name !== 'string' || !d.name) continue; // existing drop policy: no name, no wire function
      flat.push({ kind: d.type, namespace: null, name: d.name, decl: d });
      continue;
    }
    if (d.type === 'namespace') {
      const seen = new Set();
      for (const m of Array.isArray(d.tools) ? d.tools : []) {
        if (!m || m.type !== 'function' || typeof m.name !== 'string' || !m.name) continue;
        const sig = JSON.stringify(m);
        if (seen.has(sig)) continue; // byte-equivalent duplicate member
        seen.add(sig);
        flat.push({ kind: 'member', namespace: d.name, name: m.name, decl: m });
      }
      continue;
    }
    // web_search / local_shell / tool_search / anything else: dropped.
  }

  // 2) Count distinct declarations per bare name (the codec's own equivalence:
  //    same owning namespace and same bytes). More than one means a collision.
  const claims = new Map(); // bareName -> Set<distinctDeclarationKey>
  for (const e of flat) {
    const owner = e.kind === 'member' ? e.namespace : '\u0000top';
    const key = `${owner}\u0001${JSON.stringify(e.decl)}`;
    let set = claims.get(e.name);
    if (!set) { set = new Set(); claims.set(e.name, set); }
    set.add(key);
  }
  // Bare names a top-level tool must keep: a qualified namespace name may never
  // steal one, regardless of declaration order.
  const reservedTopLevel = new Set();
  for (const e of flat) if (e.kind !== 'member') reservedTopLevel.add(e.name);

  // 3) Assign a unique wire name to every entry, in declaration order.
  const entries = [];
  const used = new Set();
  const toolNamespaceMap = {};
  const toolWireNames = {};
  const wireNameByMember = new Map();
  for (const e of flat) {
    const collides = claims.get(e.name).size > 1;
    let wire;
    if (e.kind !== 'member') wire = e.name; // a top-level function/custom keeps the bare name
    else if (!collides) wire = e.name; // unchanged: bare member name
    else wire = qualifiedWireName(e.namespace, e.name);

    const clashes = used.has(wire)
      || wire.length > MAX_WIRE_NAME
      // a qualified name must never shadow a top-level tool's own bare name
      || (e.kind === 'member' && wire !== e.name && reservedTopLevel.has(wire));
    if (clashes) {
      let attempt = 0;
      do { wire = hashedWireName(e.namespace || '', e.name, attempt); attempt += 1; }
      while (used.has(wire));
    }
    used.add(wire);

    if (e.kind === 'member') {
      if (wire === e.name) {
        // Non-qualified: the field keeps its exact pre-fix meaning (bare member
        // name -> owning namespace), which is what the response side falls back to.
        toolNamespaceMap[e.name] = e.namespace;
      } else {
        toolWireNames[wire] = { name: e.name, namespace: e.namespace };
        wireNameByMember.set(`${e.namespace}\0${e.name}`, wire);
      }
    }
    entries.push({ kind: e.kind, namespace: e.namespace, name: e.name, wireName: wire, decl: e.decl });
  }

  return { entries, toolNamespaceMap, toolWireNames, wireNameByMember };
}

module.exports = {
  MAX_WIRE_NAME,
  HASH_PREFIX_LEN,
  sanitizeWireName,
  qualifiedWireName,
  hashedWireName,
  planToolWireNames,
};
