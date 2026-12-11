'use strict';

// A pure-JS tar reader, member validator and extractor for the installer's tarball path.
//
// `tar -xzf` is replaced because a hostile archive must be refused BEFORE a single byte is written:
// an absolute member path, a `..` segment, a symlink or hardlink whose target resolves outside the
// archive root, a device or a fifo is a refusal. Extraction then writes only inside the staging
// directory the caller names (and refuses to leave it even if the header parser were fooled).
//
// Supported: ustar (name + prefix), GNU long name/long link ('L'/'K', `././@LongLink`), pax extended
// headers ('x'/'g', `path=`/`linkpath=`), base-256 sizes, and the usual type flags.

const nodeFs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');
const { InstallError, isInside } = require('./layout');

const BLOCK = 512;
const ZERO_BLOCK = Buffer.alloc(BLOCK);
// A name longer than this is refused rather than allocated: no release archive has such a member.
const MAX_NAME = 4096;

function cstr(buf) {
  const end = buf.indexOf(0);
  return buf.subarray(0, end === -1 ? buf.length : end).toString('utf8');
}

// Octal field, or the GNU base-256 form (high bit of the first byte set).
function readNumber(buf) {
  if (buf.length > 0 && (buf[0] & 0x80) !== 0) {
    let value = buf[0] & 0x7f;
    for (let i = 1; i < buf.length; i += 1) value = value * 256 + buf[i];
    return value;
  }
  const text = cstr(buf).trim();
  if (text === '') return 0;
  const value = parseInt(text, 8);
  return Number.isFinite(value) && value >= 0 ? value : 0;
}

function fullName(header) {
  const name = cstr(header.subarray(0, 100));
  const prefix = cstr(header.subarray(345, 500));
  return prefix ? `${prefix}/${name}` : name;
}

// pax extended header: records of "<len> <key>=<value>\n" with <len> counting the record itself.
function parsePax(body) {
  const records = {};
  const text = body.toString('utf8');
  let offset = 0;
  while (offset < text.length) {
    const space = text.indexOf(' ', offset);
    if (space === -1) break;
    const length = parseInt(text.slice(offset, space), 10);
    if (!Number.isFinite(length) || length <= 0 || offset + length > text.length) break;
    const record = text.slice(space + 1, offset + length).replace(/\n$/, '');
    const eq = record.indexOf('=');
    if (eq > 0) records[record.slice(0, eq)] = record.slice(eq + 1);
    offset += length;
  }
  return records;
}

// Every member as { name, type, linkname, size, mode, offset } -- `offset` being where its bytes
// start in the decompressed archive, so extraction can read them without a second pass.
function parseTar(data) {
  const members = [];
  let offset = 0;
  let longName = null;
  let longLink = null;
  let pax = {};
  while (offset + BLOCK <= data.length) {
    const header = data.subarray(offset, offset + BLOCK);
    if (header.equals(ZERO_BLOCK)) break;
    const size = readNumber(header.subarray(124, 136));
    const type = header[156] === 0 ? '0' : String.fromCharCode(header[156]);
    const start = offset + BLOCK;
    const next = start + Math.ceil(size / BLOCK) * BLOCK;
    if (next <= offset || next > data.length) throw new InstallError('the downloaded archive is malformed (a member runs past the end of the file)');
    const body = data.subarray(start, Math.min(start + size, data.length));
    if (type === 'L' || type === 'K') {
      if (type === 'L') longName = cstr(body); else longLink = cstr(body);
      offset = next;
      continue;
    }
    if (type === 'x' || type === 'g') {
      if (type === 'x') pax = { ...pax, ...parsePax(body) };
      offset = next;
      continue;
    }
    if (type === 'V') { offset = next; continue; } // volume label: not a member
    members.push({
      name: pax.path || longName || fullName(header),
      type,
      linkname: pax.linkpath || longLink || cstr(header.subarray(157, 257)),
      size,
      mode: readNumber(header.subarray(100, 108)),
      offset: start,
    });
    longName = null;
    longLink = null;
    pax = {};
    offset = next;
  }
  return members;
}

// Does `target`, read relative to `dir` inside the archive, stay inside the archive root?
function linkStaysInside(dir, target) {
  if (!target) return false;
  const normalized = target.split('\\').join('/');
  if (normalized.startsWith('/') || /^[A-Za-z]:\//.test(normalized)) return false;
  const joined = path.posix.normalize(path.posix.join(dir, normalized));
  return joined !== '..' && !joined.startsWith('../') && !path.posix.isAbsolute(joined);
}

// The first unsafe member, or null when every member is safe.
function unsafeReason(members) {
  for (const member of members) {
    const { name, type, linkname } = member;
    if (typeof name !== 'string' || name.length === 0) return 'a member has an empty name';
    if (name.length > MAX_NAME) return `a member name is ${name.length} bytes long (limit ${MAX_NAME}): ${name.slice(0, 80)}...`;
    if (name.includes('\0')) return `a member name contains a NUL byte: ${JSON.stringify(name)}`;
    if (path.posix.isAbsolute(name) || /^[A-Za-z]:[\\/]/.test(name)) return `an absolute member path: ${name}`;
    if (name.split('/').includes('..')) return `a member path escapes the archive root: ${name}`;
    if (type === '3' || type === '4') return `a device entry: ${name}`;
    if (type === '6') return `a fifo entry: ${name}`;
    // A hardlink's target is relative to the archive root; a symlink's is relative to its own
    // directory. Either way it must resolve inside the root, or it is the classic archive escape.
    if (type === '1' && !linkStaysInside('', linkname)) return `a hardlink pointing outside the archive root: ${name} -> ${linkname}`;
    if (type === '2' && !linkStaysInside(path.posix.dirname(name), linkname)) return `a symlink pointing outside the archive root: ${name} -> ${linkname}`;
  }
  return null;
}

// Decompress + parse + validate. Throws InstallError; nothing has been written when it does.
function readArchive(buffer) {
  let data;
  try {
    data = zlib.gunzipSync(buffer);
  } catch (e) {
    throw new InstallError(`could not read the downloaded archive (not a gzip stream): ${e && e.message}`);
  }
  const members = parseTar(data);
  const reason = unsafeReason(members);
  if (reason) throw new InstallError(`refusing the release archive: ${reason}`);
  return { members, data };
}

// `--strip-components=N`: the leading path segments the archive carries (the repo-tag directory).
function stripMemberName(name, stripComponents) {
  const segments = name.split('/').filter((segment) => segment !== '' && segment !== '.');
  if (segments.length <= stripComponents) return null;
  return segments.slice(stripComponents).join('/');
}

// Write the archive into `destDir` (which the caller has created). Every target path is re-checked
// against destDir, so even a validation bug cannot write outside it.
function extractArchive(archive, destDir, { stripComponents = 0, fs = nodeFs } = {}) {
  const { members, data } = archive;
  const ensureDir = (dir) => fs.mkdirSync(dir, { recursive: true });
  for (const member of members) {
    const rel = stripMemberName(member.name, stripComponents);
    if (rel === null) continue;
    const target = path.join(destDir, rel);
    if (!isInside(destDir, target)) throw new InstallError(`refusing to extract ${member.name} outside ${destDir}`);
    if (member.type === '5' || member.name.endsWith('/')) { ensureDir(target); continue; }
    if (member.type === '2') {
      ensureDir(path.dirname(target));
      fs.symlinkSync(member.linkname, target);
      continue;
    }
    if (member.type === '1') {
      const source = path.join(destDir, stripMemberName(member.linkname, stripComponents) || member.linkname);
      ensureDir(path.dirname(target));
      try { fs.linkSync(source, target); } catch { fs.copyFileSync(source, target); }
      continue;
    }
    // Regular file ('0', '\0' normalized to '0', and the legacy '7'): everything else was refused.
    ensureDir(path.dirname(target));
    fs.writeFileSync(target, data.subarray(member.offset, member.offset + member.size));
    if (member.mode) fs.chmodSync(target, member.mode & 0o777);
  }
}

module.exports = { parseTar, unsafeReason, readArchive, extractArchive, stripMemberName, linkStaysInside, MAX_NAME };
