'use strict';

// Shared producer/runtime authority. This leaf consumes data only: no filesystem,
// tooling imports, executable loaders or source evaluation belong here.
const { createHash } = require('node:crypto');
const { isUtf8 } = require('node:buffer');

const RESERVED_MARKER = Buffer.from('// @split-classic-entry');
const ENTRY_MARKER = '// @split-classic-entry v3 served-classic-program';
const ROOT_KEYS = ['version', 'kind', 'entry', 'entryUrl', 'sourceSha256', 'members'];
const MEMBER_KEYS = ['file', 'url', 'mode', 'sha256', 'payloadBytes', 'originalRange', 'headerLines'];
const SHA256 = /^[0-9a-f]{64}$/;

function refusal(code, message) {
  const error = new Error(`${code}: ${message}`);
  error.code = code;
  return error;
}

function ownedBytes(value, label) {
  if (!Buffer.isBuffer(value) && !(value instanceof Uint8Array)) {
    throw refusal('BC-BYTES', `${label} must be bytes`);
  }
  return Buffer.from(value);
}

function exactKeys(value, keys, label) {
  if (!value || typeof value !== 'object' || Array.isArray(value)
    || ![Object.prototype, null].includes(Object.getPrototypeOf(value))) {
    throw refusal('BC-SCHEMA', `${label} must be a plain object`);
  }
  const actual = Reflect.ownKeys(value);
  if (actual.length !== keys.length || keys.some(key => !Object.hasOwn(value, key))) {
    throw refusal('BC-SCHEMA', `${label} has unknown or missing keys`);
  }
  for (const key of keys) {
    const property = Object.getOwnPropertyDescriptor(value, key);
    if (!property.enumerable || !Object.hasOwn(property, 'value')) {
      throw refusal('BC-SCHEMA', `${label}.${key} must be an enumerable data field`);
    }
  }
}

function checkedArray(value, label) {
  if (!Array.isArray(value) || Object.getPrototypeOf(value) !== Array.prototype
    || Reflect.ownKeys(value).length !== value.length + 1) {
    throw refusal('BC-SCHEMA', `${label} must be a dense plain array with no extra keys`);
  }
  for (let i = 0; i < value.length; i++) {
    const property = Object.getOwnPropertyDescriptor(value, String(i));
    if (!property || !property.enumerable || !Object.hasOwn(property, 'value')) {
      throw refusal('BC-SCHEMA', `${label} must contain only data elements`);
    }
  }
  return value;
}

function safePath(value, { url = false } = {}) {
  if (typeof value !== 'string' || (url && !value.startsWith('/'))
    || (!url && value.startsWith('/'))) {
    throw refusal('BC-PATH', 'expected a normalized public URL or repository path');
  }
  const relative = url ? value.slice(1) : value;
  if (!relative.endsWith('.js') || !/^[A-Za-z0-9_./-]+\.js$/.test(relative)
    || relative.split('/').some(part => part === '' || part === '.' || part === '..')) {
    throw refusal('BC-PATH', `unsafe classic path: ${value}`);
  }
  return value;
}

function checkedHash(value, label) {
  if (typeof value !== 'string' || value.length !== 64 || !SHA256.test(value)) {
    throw refusal('BC-HASH', `${label} must be a lowercase SHA-256`);
  }
  return value;
}

function checkedInteger(value, label) {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw refusal('BC-RANGE', `${label} must be a nonnegative safe integer`);
  }
  return value;
}

function validateMember(member, { entry, entryUrl, index, start }) {
  exactKeys(member, MEMBER_KEYS, 'member');
  const file = safePath(member.file);
  const url = safePath(member.url, { url: true });
  const namespace = `${entry.slice(0, -3)}/parts/`;
  const id = file.startsWith(namespace) ? file.slice(namespace.length) : '';
  if (id !== `${String(index).padStart(2, '0')}.js`
    || url !== `${entryUrl.slice(0, -3)}/parts/${id}`) {
    throw refusal('BC-PATH', 'classic member must be in its own ordered parts namespace');
  }
  if (member.mode !== '100644') throw refusal('BC-MODE', 'classic members must have mode 100644');
  const sha256 = checkedHash(member.sha256, 'member.sha256');
  const payloadBytes = checkedInteger(member.payloadBytes, 'member.payloadBytes');
  const range = checkedArray(member.originalRange, 'originalRange');
  if (range.length !== 2) throw refusal('BC-RANGE', 'expected a two-byte-offset range');
  const from = checkedInteger(range[0], 'range start');
  const to = checkedInteger(range[1], 'range end');
  if (from !== start || to < from || to - from !== payloadBytes) {
    throw refusal('BC-RANGE', 'classic ranges must cover contiguous payload bytes from zero');
  }
  if (member.headerLines !== 2) throw refusal('BC-HEADER', 'classic member headers have exactly two lines');
  return { file, url, mode: '100644', sha256, payloadBytes, originalRange: [from, to], headerLines: 2 };
}

function validateDescriptor(descriptor, requestPath) {
  exactKeys(descriptor, ROOT_KEYS, 'descriptor');
  if (descriptor.version !== 3 || descriptor.kind !== 'browser-classic') {
    throw refusal('BC-VERSION', 'unsupported classic descriptor kind or version');
  }
  const entry = safePath(descriptor.entry);
  const entryUrl = safePath(descriptor.entryUrl, { url: true });
  if (entry !== `public${entryUrl}` && !entry.endsWith(`/public${entryUrl}`)) {
    throw refusal('BC-PATH', 'entry path and public URL disagree');
  }
  if (requestPath !== undefined && requestPath !== entryUrl) {
    throw refusal('BC-PATH', 'descriptor does not own the requested URL');
  }
  const sourceSha256 = checkedHash(descriptor.sourceSha256, 'sourceSha256');
  const memberList = checkedArray(descriptor.members, 'members');
  if (memberList.length === 0) {
    throw refusal('BC-SCHEMA', 'classic descriptor requires ordered nonempty members');
  }
  let start = 0;
  const files = new Set();
  const urls = new Set();
  const members = memberList.map((member, i) => {
    const checked = validateMember(member, { entry, entryUrl, index: i + 1, start });
    if (files.has(checked.file) || urls.has(checked.url)) throw refusal('BC-PATH', 'duplicate classic member');
    files.add(checked.file);
    urls.add(checked.url);
    start = checked.originalRange[1];
    return checked;
  });
  return { version: 3, kind: 'browser-classic', entry, entryUrl, sourceSha256, members };
}

function hasClassicEntryMarker(bytes) {
  return Buffer.isBuffer(bytes) && bytes.length >= RESERVED_MARKER.length
    && bytes.subarray(0, RESERVED_MARKER.length).equals(RESERVED_MARKER);
}

function parseClassicEntry(bytes, { requestPath } = {}) {
  const data = ownedBytes(bytes, 'entry');
  // Binary assets never pass through a text decoder. Only the reserved first-line
  // prefix enters the typed parser; authored comments/templates elsewhere do not.
  if (!hasClassicEntryMarker(data)) return null;
  if (!isUtf8(data)) throw refusal('BC-UTF8', 'classic descriptor is not strict UTF-8');
  const text = data.toString('utf8');
  const lines = text.split('\n');
  if (lines.length !== 3 || lines[0] !== ENTRY_MARKER || !lines[1].startsWith('// ') || lines[2] !== '') {
    throw refusal('BC-DESCRIPTOR', 'expected exact classic marker, canonical JSON comment and trailing LF');
  }
  const json = lines[1].slice(3);
  let parsed;
  try {
    parsed = JSON.parse(json);
  } catch (error) {
    throw refusal('BC-DESCRIPTOR', `invalid classic JSON: ${error.message}`);
  }
  const descriptor = validateDescriptor(parsed, requestPath);
  if (JSON.stringify(descriptor) !== json) {
    throw refusal('BC-DESCRIPTOR', 'classic JSON must be canonical with no duplicate or escaped alias keys');
  }
  return descriptor;
}

function encodeClassicEntry(descriptor) {
  const checked = validateDescriptor(descriptor);
  return Buffer.from(`${ENTRY_MARKER}\n// ${JSON.stringify(checked)}\n`, 'utf8');
}

function classicMemberHeader({ entry, sourceSha256, index }) {
  safePath(entry);
  checkedHash(sourceSha256, 'sourceSha256');
  if (!Number.isSafeInteger(index) || index < 1) throw refusal('BC-HEADER', 'member index must be a positive safe integer');
  return `// @split-classic-member v3 ${entry} ${index}\n// @split-classic-source-sha256 ${sourceSha256}\n`;
}

function digest(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

function captureAsset(read, url) {
  if (typeof read !== 'function') throw refusal('BC-MISSING', `no capture callback for ${url}`);
  const copy = value => value == null ? null : ownedBytes(value, url);
  const value = read(url);
  // Copy a synchronous borrowed Buffer BEFORE the next callback can mutate it.
  return value && typeof value.then === 'function' ? Promise.resolve(value).then(copy) : copy(value);
}

async function assembleClassic(descriptor, read) {
  const captures = descriptor.members.map(member => {
    try {
      return captureAsset(read, member.url);
    } catch (error) {
      // HANDLE synchronous capture failures in the same aggregate as async ones.
      return Promise.reject(error);
    }
  });
  const members = await Promise.all(captures);
  const payloads = members.map((bytes, i) => {
    const member = descriptor.members[i];
    if (!bytes) throw refusal('BC-MISSING', `missing classic member: ${member.url}`);
    if (!isUtf8(bytes)) throw refusal('BC-UTF8', `classic member is not strict UTF-8: ${member.url}`);
    const header = Buffer.from(classicMemberHeader({ entry: descriptor.entry, sourceSha256: descriptor.sourceSha256, index: i + 1 }));
    if (bytes.length < header.length || !bytes.subarray(0, header.length).equals(header)) {
      throw refusal('BC-HEADER', `classic member header mismatch: ${member.url}`);
    }
    const payload = bytes.subarray(header.length);
    if (payload.length !== member.payloadBytes) throw refusal('BC-RANGE', `classic member length mismatch: ${member.url}`);
    if (digest(payload) !== member.sha256) throw refusal('BC-HASH', `classic member hash mismatch: ${member.url}`);
    return payload;
  });
  const source = Buffer.concat(payloads);
  if (digest(source) !== descriptor.sourceSha256) throw refusal('BC-HASH', `classic source hash mismatch: ${descriptor.entryUrl}`);
  return source;
}

function createClassicAssetResolver({ readAsset, readBootAsset, bootIdentity, liveReload = false } = {}) {
  // One current promise per entry, identity and descriptor. Superseded/rejected
  // promises cannot evict a newer generation. Private cached Buffers never escape.
  const bootAssemblies = new Map();
  function bootAssembly(requestPath, bytes, descriptor) {
    const key = `${bootIdentity || ''}:${digest(bytes)}`;
    const cached = bootAssemblies.get(requestPath);
    if (cached && cached.key === key) return cached.promise;
    const promise = assembleClassic(descriptor, readBootAsset).catch(error => {
      if (bootAssemblies.get(requestPath)?.promise === promise) bootAssemblies.delete(requestPath);
      throw error;
    });
    bootAssemblies.set(requestPath, { key, promise });
    return promise;
  }

  async function resolve(requestPath, data) {
    const supplied = ownedBytes(data, requestPath);
    if (!hasClassicEntryMarker(supplied)) return { data: supplied, bootEntry: undefined, role: 'physical' };
    if (!liveReload) {
      // The supplied bytes only identify a reserved entry. Its metadata and every
      // member come exclusively from immutable boot capture, never current disk.
      const boot = await captureAsset(readBootAsset, requestPath);
      if (!boot) throw refusal('BC-MISSING', `missing classic boot entry: ${requestPath}`);
      const descriptor = parseClassicEntry(boot, { requestPath });
      if (!descriptor) return { data: boot, bootEntry: undefined, role: 'physical' };
      const source = await bootAssembly(requestPath, boot, descriptor);
      return { data: Buffer.from(source), bootEntry: Buffer.from(source), role: 'served-classic-program' };
    }
    const descriptor = parseClassicEntry(supplied, { requestPath });
    const source = await assembleClassic(descriptor, readAsset);
    const boot = await captureAsset(readBootAsset, requestPath);
    let counterpart = null;
    if (boot) {
      const bootDescriptor = parseClassicEntry(boot, { requestPath });
      counterpart = bootDescriptor ? await bootAssembly(requestPath, boot, bootDescriptor) : boot;
    }
    return { data: Buffer.from(source), bootEntry: counterpart === null ? null : Buffer.from(counterpart), role: 'served-classic-program' };
  }

  return { resolve };
}

module.exports = { parseClassicEntry, encodeClassicEntry, classicMemberHeader, createClassicAssetResolver, hasClassicEntryMarker };
