'use strict';

// A4 link namespace (docs/contributing/split-files.md).
//
// tools/split-section.js moves a contiguous run of top-level statements out of a large
// CommonJS file (the ENTRY, e.g. server.js) into a SECTION file, verbatim. Every module keeps
// reading shared module-level bindings through plain local identifiers ("mirrors"); this
// runtime keeps those mirrors in sync:
//
//   - each module PROVIDES the bindings it declares that other modules read (getter/setter
//     closures over its own scope) and registers MIRROR setters for the bindings it reads;
//   - $link() copies provided values into mirrors (functions immediately -- they are hoisted;
//     let/const/class of the entry in declaration order as they leave the TDZ; vars always);
//   - writes to a shared `let`/`var` are rewritten by the codemod to $set(name, value, op?),
//     which assigns the owner's binding and every mirror, so all modules see one variable;
//   - a section's non-static top-level statements are registered with $step() while its
//     factory runs (define phase) and execute, in order, when the entry reaches the section's
//     original position and calls $run(id);
//   - $assertLinked() (last line of the entry) throws if any section never ran or any mirrored
//     name never got a value from its owner.
//   - MEMBER sections (--mode class / object) hold a run of members of ONE top-level class or
//     object/array literal: the factory registers a thunk with $members(thunk, expect) and the
//     entry consumes it at the original position -- `...srv.$members('<id>'),` inside the literal
//     (evaluated exactly where the moved entries were), or `static { srv.$attach(this, '<id>'); }`
//     inside the class body (copies the moved methods' property descriptors onto the class and
//     its prototype and restores the original key order). `expect` is the generated key list the
//     result is checked against.
//
// Generated code calls only: create, $define, $mirrors, $provide, $step, $run, $link, $set,
// $inc, $assertLinked, $members, $attach, $require, $dirname, $filename. Everything else is
// diagnostics.

const path = require('node:path');
const Module = require('node:module');

const ENTRY_OWNER = '.';
const CLASS_STATIC_OWN = ['length', 'name', 'prototype'];

function sameList(actual, expected) {
  return actual.length === expected.length && actual.every((k, i) => k === expected[i]);
}

// Verify a member section's value against its generated expectation (key names in source order).
function checkMembers(id, value, expect) {
  const bad = (what, actual, wanted) => new Error(`module-link: member section ${id} ${what} ${JSON.stringify(actual)}, generated ${JSON.stringify(wanted)} -- run tools/split-section.js rebuild`);
  if (expect.keys) {
    const keys = Object.keys(value);
    if (!sameList(keys, expect.keys)) throw bad('produced keys', keys, expect.keys);
  }
  if (expect.length !== undefined && (!Array.isArray(value) || value.length !== expect.length)) {
    throw bad('produced length', Array.isArray(value) ? value.length : typeof value, expect.length);
  }
  if (expect.proto) {
    const proto = Reflect.ownKeys(value.prototype).filter(k => k !== 'constructor');
    const statics = Reflect.ownKeys(value).filter(k => !CLASS_STATIC_OWN.includes(k));
    if (!sameList(proto, expect.proto)) throw bad('produced prototype members', proto, expect.proto);
    if (!sameList(statics, expect.static || [])) throw bad('produced static members', statics, expect.static || []);
  }
}

// Define every own member of `from` (except `skip`) on `to` with its exact descriptor (methods stay
// non-enumerable, accessors stay accessors), then move the members that followed the moved run in
// the original class (`after`) behind them, so own-key order is the original one.
function graft(id, to, from, skip, after) {
  const saved = after.map((k) => {
    const d = Object.getOwnPropertyDescriptor(to, k);
    if (!d) throw new Error(`module-link: member section ${id}: ${String(k)} (after the moved run) is missing on the class -- run tools/split-section.js rebuild`);
    return [k, d];
  });
  for (const [k] of saved) delete to[k];
  for (const k of Reflect.ownKeys(from)) {
    if (skip.includes(k)) continue;
    if (Object.prototype.hasOwnProperty.call(to, k)) throw new Error(`module-link: member section ${id}: ${String(k)} is already defined on the class`);
    Object.defineProperty(to, k, Object.getOwnPropertyDescriptor(from, k));
  }
  for (const [k, d] of saved) Object.defineProperty(to, k, d);
}

function create(entryFilename) {
  if (typeof entryFilename !== 'string' || !path.isAbsolute(entryFilename)) {
    throw new TypeError('module-link: create(entryFilename) needs the entry\'s absolute __filename');
  }
  const owners = new Map(); // owner -> { id, names: [], kinds: Map, cursor, ran, steps, defining }
  const providers = new Map(); // name -> { owner, get, set, kind, linked, value }
  const mirrors = new Map(); // name -> [{ owner, set }]
  let defining = null; // owner record whose factory is running

  function ownerRecord(id) {
    let rec = owners.get(id);
    if (!rec) {
      rec = { id, names: [], tdz: [], cursor: 0, ran: id === ENTRY_OWNER, steps: [], defined: false };
      owners.set(id, rec);
    }
    return rec;
  }

  function currentOwner(explicit, api) {
    if (explicit !== undefined) return ownerRecord(explicit);
    if (!defining) throw new Error(`module-link: ${api}() outside a section factory needs an explicit owner`);
    return defining;
  }

  function pushToMirrors(name, value) {
    const list = mirrors.get(name);
    if (!list) return;
    for (const m of list) m.set(value);
  }

  // Returns true when the value could be read (binding initialized).
  function read(entry) {
    let value;
    try {
      value = entry.get();
    } catch (error) {
      if (error instanceof ReferenceError) return false; // still in the TDZ
      throw error;
    }
    if (!entry.linked || entry.value !== value || entry.kind === 'v') {
      entry.linked = true;
      entry.value = value;
      pushToMirrors(entry.name, value);
    }
    return true;
  }

  function refreshOwner(rec) {
    for (const name of rec.names) read(providers.get(name));
  }

  function consumeMembers(id) {
    const rec = owners.get(id);
    if (!rec || !rec.defined || !rec.members) throw new Error(`module-link: $members(${id}) for an undefined member section`);
    if (rec.ran) throw new Error(`module-link: member section ${id} consumed twice`);
    rec.ran = true;
    srv.$link();
    const value = rec.members.thunk();
    checkMembers(id, value, rec.members.expect);
    return { value, expect: rec.members.expect };
  }

  const srv = {
    $filename: entryFilename,
    $dirname: path.dirname(entryFilename),
    $require: Module.createRequire(entryFilename),

    $define(id, factory) {
      if (typeof factory !== 'function') throw new TypeError(`module-link: section ${id} did not export a factory`);
      const rec = ownerRecord(id);
      if (rec.defined) throw new Error(`module-link: section ${id} defined twice`);
      rec.defined = true;
      rec.ran = false;
      defining = rec;
      try {
        factory(srv);
      } finally {
        defining = null;
      }
      refreshOwner(rec);
    },

    // setters: { name: (v) => { name = v; } } -- one per mirrored binding of this module.
    $mirrors(setters, owner) {
      const rec = currentOwner(owner, '$mirrors');
      for (const name of Object.keys(setters)) {
        let list = mirrors.get(name);
        if (!list) { list = []; mirrors.set(name, list); }
        list.push({ owner: rec.id, set: setters[name] });
        const entry = providers.get(name);
        if (entry && entry.linked) setters[name](entry.value);
      }
    },

    // descriptors: object literal of getters (and setters for let/var); kinds: one char per
    // key in key order -- f=function, v=var, l=let, c=const/class.
    $provide(descriptors, kinds, owner) {
      const rec = currentOwner(owner, '$provide');
      const names = Object.keys(descriptors);
      if (typeof kinds !== 'string' || kinds.length !== names.length) {
        throw new Error(`module-link: ${rec.id} $provide kinds "${kinds}" does not match ${names.length} names`);
      }
      names.forEach((name, i) => {
        const d = Object.getOwnPropertyDescriptor(descriptors, name);
        if (!d || typeof d.get !== 'function') throw new Error(`module-link: ${rec.id} provides ${name} without a getter`);
        const prev = providers.get(name);
        if (prev) throw new Error(`module-link: ${name} provided by both ${prev.owner} and ${rec.id}`);
        const entry = { name, owner: rec.id, get: d.get, set: d.set || null, kind: kinds[i], linked: false, value: undefined };
        providers.set(name, entry);
        rec.names.push(name);
        if (rec.id === ENTRY_OWNER && (entry.kind === 'l' || entry.kind === 'c')) rec.tdz.push(entry);
      });
    },

    $step(fn) {
      if (!defining) throw new Error('module-link: $step() outside a section factory');
      defining.steps.push(fn);
    },

    $run(id) {
      const rec = owners.get(id);
      if (!rec || !rec.defined) throw new Error(`module-link: $run(${id}) for an undefined section`);
      if (rec.ran) throw new Error(`module-link: section ${id} ran twice`);
      rec.ran = true;
      for (const step of rec.steps) {
        srv.$link();
        step();
        refreshOwner(rec);
      }
      srv.$link();
    },

    $link() {
      for (const rec of owners.values()) {
        if (rec.id === ENTRY_OWNER) {
          for (const name of rec.names) {
            const entry = providers.get(name);
            if (entry.kind === 'v' || (entry.kind === 'f' && !entry.linked)) read(entry);
          }
          while (rec.cursor < rec.tdz.length) {
            const entry = rec.tdz[rec.cursor];
            if (entry.linked) { rec.cursor += 1; continue; }
            if (!read(entry)) break;
            rec.cursor += 1;
          }
        } else if (rec.defined) {
          for (const name of rec.names) {
            const entry = providers.get(name);
            if (entry.kind === 'v') read(entry);
          }
        }
      }
    },

    $set(name, value) {
      const entry = providers.get(name);
      if (!entry) throw new Error(`module-link: $set(${name}) but no module provides it`);
      if (!entry.set) throw new TypeError(`module-link: ${name} (owned by ${entry.owner}) is not assignable`);
      entry.set(value);
      entry.linked = true;
      entry.value = value;
      pushToMirrors(name, value);
      return value;
    },

    // ++/-- with exact JS semantics for numbers, numeric strings and BigInt.
    $inc(value, delta) {
      let v = value;
      if (delta > 0) v++; else v--;
      return v;
    },

    // In a member section's factory: $members(thunk, expect) registers the moved members. In the
    // entry: $members(id) evaluates them at the original position (after linking every binding
    // that has left the TDZ) and checks them against `expect`.
    $members(idOrThunk, expect) {
      if (typeof idOrThunk === 'function') {
        if (!defining) throw new Error('module-link: $members(thunk) outside a section factory');
        if (defining.members) throw new Error(`module-link: section ${defining.id} registered members twice`);
        defining.members = { thunk: idOrThunk, expect: expect || {} };
        return undefined;
      }
      return consumeMembers(idOrThunk).value;
    },

    // Entry, inside the class body: `static { srv.$attach(this, '<id>'); }`.
    $attach(target, id) {
      const { value, expect } = consumeMembers(id);
      const after = expect.after || {};
      graft(id, target.prototype, value.prototype, ['constructor'], after.proto || []);
      graft(id, target, value, CLASS_STATIC_OWN, after.static || []);
      return target;
    },

    $assertLinked() {
      srv.$link();
      const problems = [];
      for (const rec of owners.values()) {
        if (!rec.ran) problems.push(`section ${rec.id} never ran ($run missing)`);
      }
      for (const [name, list] of mirrors) {
        const entry = providers.get(name);
        if (!entry) problems.push(`${name}: mirrored by ${list.map(m => m.owner).join(', ')} but no module provides it`);
        else if (!entry.linked) problems.push(`${name}: owner ${entry.owner} never initialized it (still in TDZ)`);
      }
      if (problems.length) {
        throw new Error(`module-link: ${path.basename(entryFilename)} link incomplete:\n  ${problems.join('\n  ')}`);
      }
      return true;
    },

    $describe() {
      return {
        sections: [...owners.values()].filter(r => r.id !== ENTRY_OWNER).map(r => ({ id: r.id, steps: r.steps.length, ran: r.ran, provides: r.names.length })),
        provided: providers.size,
        mirrored: mirrors.size,
        unlinked: [...providers.values()].filter(e => !e.linked).map(e => e.name),
      };
    },
  };
  return srv;
}

module.exports = { create, ENTRY_OWNER };
