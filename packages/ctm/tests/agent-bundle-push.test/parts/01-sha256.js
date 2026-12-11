'use strict';
const S = require('../state');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const CAPABILITIES_PATH = '/api/agent-bundles/capabilities';



function sha256(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

/**
 * A bundle exactly as build.js emits it: sorted entries, an `items` list, `heldBack`, and the
 * hub-only `blobsByHash` (hex -> the real file to read). The blob files really exist on disk, so the
 * upload path exercises the same `fs.readFile` production does.
 */
function fakeBundle(files, { shareOneBlob = false } = {}) {
  const entries = [];
  const blobsByHash = new Map();
  files.forEach((file, index) => {
    const content = shareOneBlob ? 'shared body' : `${file.path}:${index}`;
    const buffer = Buffer.from(content);
    const digest = sha256(buffer);
    entries.push({ path: file.path, mode: 0o444, sha256: digest, size: buffer.length });
    if (!blobsByHash.has(digest)) {
      // Identical content (shareOneBlob) maps to ONE file: the dedupe/counting assertions depend on
      // distinct hashes really being distinct blobs.
      const target = path.join(S.tmpRoot, `blob-${digest}`);
      fs.writeFileSync(target, buffer);
      blobsByHash.set(digest, target);
    }
  });
  entries.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return {
    schema: 1,
    treeHash: S.computeTreeHash(entries),
    entries,
    items: entries.map((entry, index) => ({ agent: 'claude', kind: 'skill', name: `item-${index}`, itemHash: entry.sha256 })),
    heldBack: [{ agent: 'claude', kind: 'skill', name: 'windows-only', reason: 'platform' }],
    warnings: [{ kind: 'plugin', name: 'thirdparty', reason: 'hub_home_path' }],
    blobsByHash,
  };
}

/**
 * The requests the MISSING/BLOB/MANIFEST legs below describe — everything after the one-shot
 * `GET /capabilities` probe that now opens every push. The probe itself is asserted by the tests
 * through `fetchImpl.requests`, so an order assertion written against this helper never silently
 * absorbs a second probe.
 */
function afterCapabilities(fetchImpl) {
  const index = fetchImpl.requests.findIndex((request) => request.path === CAPABILITIES_PATH);
  return index === -1 ? fetchImpl.requests : fetchImpl.requests.slice(index + 1);
}

/**
 * The box's HTTP surface, faked at the transport boundary: it records every request and answers from
 * `respond(request, state)`. Nothing above `fetch` is stubbed.
 *
 * `options.capabilities` is the answer to the probe: a reply object, a function of the request (it
 * may throw, for a transport fault), or — the default — a 404, i.e. a box built before the route
 * existed. A box that predates the route gets exactly the legacy tree, which is why the default keeps
 * every older test in this file describing a legacy box.
 */
function fakeFetch(respond, options = {}) {
  const capabilities = options.capabilities === undefined ? { status: 404, body: { error: 'not found' } } : options.capabilities;
  const requests = [];
  const fetchImpl = async (url, init = {}) => {
    const request = {
      method: init.method,
      url: String(url),
      path: new URL(String(url)).pathname,
      headers: init.headers || {},
      body: init.body,
      signal: init.signal,
    };
    requests.push(request);
    const reply =
      request.path === CAPABILITIES_PATH
        ? typeof capabilities === 'function'
          ? await capabilities(request, requests)
          : capabilities
        : await respond(request, requests);
    return {
      status: Number(reply && reply.status) || 200,
      json: async () => (reply && reply.body === undefined ? {} : reply.body),
    };
  };
  fetchImpl.requests = requests;
  fetchImpl.capabilityRequests = () => requests.filter((request) => request.path === CAPABILITIES_PATH);
  return fetchImpl;
}

function manifestBodyOf(request) {
  return JSON.parse(Buffer.isBuffer(request.body) ? request.body.toString('utf8') : String(request.body));
}

/**
 * The O(1) presence probe the push
 * makes BEFORE the /missing hash round trip. Every assertion about request ORDER below names it, so a
 * test that forgot the probe fails loudly instead of silently passing on a shifted index.
 */
function haveTreePath(treeHash) {
  return `/api/agent-bundles/have-tree/${encodeURIComponent(treeHash)}`;
}

// --- the box's own reason --

/** `hasOwn` — an ABSENT key matters, not a falsy value. */
function hasOwn(object, key) {
  return Object.prototype.hasOwnProperty.call(object, key);
}

// --- Batched upload --

/** A bundle whose blobs really exist on disk at the given sizes (bytes), one distinct blob each. */
function sizedBundle(sizes) {
  const entries = [];
  const blobsByHash = new Map();
  sizes.forEach((size, index) => {
    const buffer = Buffer.alloc(size, 97 + index); // a distinct fill byte per blob
    const digest = sha256(buffer);
    const target = path.join(S.tmpRoot, `sized-${digest}`);
    fs.writeFileSync(target, buffer);
    blobsByHash.set(digest, target);
    entries.push({ path: `claude/.claude/skills/sized-${index}/SKILL.md`, mode: 0o444, sha256: digest, size });
  });
  entries.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return { schema: 1, treeHash: S.computeTreeHash(entries), entries, items: [], heldBack: [], warnings: [], blobsByHash };
}

// ---------------------------------------------------------------------------------------------
// The capability feature-detect that decides whether the hub even BUILDS a `projects/` layer.
// ---------------------------------------------------------------------------------------------

/** A build that records what the push asked it to produce and answers with `bundle`. */
function recordingBuild(bundle) {
  const calls = [];
  const build = async (options) => {
    calls.push(options);
    return bundle;
  };
  build.calls = calls;
  return build;
}

/**
 * The REAL builder's contract in one line: the `projects/` layer exists exactly when the caller asked
 * for it. Used with a real `buildAgentBundle` fixture below, so the manifest a legacy box receives is
 * the manifest the hub would really have built for it.
 */
function selectingBuild(withoutProjects, withProjects) {
  const calls = [];
  const build = async (options) => {
    calls.push(options);
    return options && options.includeProjects ? withProjects : withoutProjects;
  };
  build.calls = calls;
  return build;
}

/** The prefix check a box built BEFORE this change runs (`store.js:150`, as deployed). */
function passesLegacyPrefixCheck(entryPath) {
  return S.push.LEGACY_BOX_PREFIXES.some((prefix) => entryPath.startsWith(prefix));
}

function respondWithoutCapabilities(capabilities, hexes = []) {
  return (request) => {
    if (request.path === '/api/agent-bundles/missing') return { status: 200, body: { missing: [...hexes] } };
    if (request.path.startsWith('/api/agent-bundles/blobs')) return { status: 201, body: { stored: true } };
    return { status: 201, body: { materialized: true } };
  };
}
exports.sha256 = sha256;
exports.fakeBundle = fakeBundle;
exports.afterCapabilities = afterCapabilities;
exports.fakeFetch = fakeFetch;
exports.manifestBodyOf = manifestBodyOf;
exports.haveTreePath = haveTreePath;
exports.hasOwn = hasOwn;
exports.sizedBundle = sizedBundle;
exports.recordingBuild = recordingBuild;
exports.selectingBuild = selectingBuild;
exports.passesLegacyPrefixCheck = passesLegacyPrefixCheck;
exports.respondWithoutCapabilities = respondWithoutCapabilities;
