'use strict';

// The immutable release identity this installer was built with.
//
// A PUBLISHED create-memda package carries lib/release-identity.json with the release's tag, the
// commit that tag must resolve to, the release tarball's sha256 and the repository URL, baked in at
// publish time by bin/bake-release-identity.js (the memda-oss release workflow calls it; that
// workflow is not in this repository). In a source checkout the file is UNBAKED (all four fields
// null) and a network install refuses unless the caller passes a COMPLETE explicit identity on the
// command line: a moving ref (`main`) is never a valid target, and no digest is ever fetched at run
// time -- the expected values travel inside the package the user chose to run.
//
// Trust root: a checksum fetched from the same release as the tarball is not independent of it, so
// nothing here downloads an identity. `--source <path>` (a local checkout) is the development path
// and needs no identity at all.

const nodeFs = require('node:fs');
const path = require('node:path');
const { InstallError } = require('./layout');

const IDENTITY_FILE = path.join(__dirname, 'release-identity.json');

const COMMIT_RE = /^[0-9a-f]{40}$/;
const SHA256_RE = /^[0-9a-f]{64}$/;
const TAG_RE = /^[A-Za-z0-9][A-Za-z0-9._/-]*$/;
const REPO_RE = /^https:\/\/[^\s]+$/;

// Shown when this installer carries no identity AND the caller passed none. The refusal must say what
// to do instead; README.md "Release identity" documents the same three options.
const NO_IDENTITY_MESSAGE = 'this installer carries no release identity (it was built from a source checkout, not a published release): install from a published package, or pass --ref <tag> --commit <40-hex sha1> (the tarball path also needs --sha256 <64-hex sha256>) to install one exact release. For development, install from a checkout with --source <path>.';
// An explicit identity is all-or-nothing: half of one is a moving-ref install by another name.
const PARTIAL_IDENTITY_MESSAGE = 'an explicit release identity must be complete: --ref <tag> requires --commit <40-hex sha1>. Nothing was downloaded.';
// The git path needs the tag and its commit; the tarball path additionally needs the archive digest.
const TARBALL_SHA_MESSAGE = 'the tarball path needs the release tarball digest: pass --sha256 <64-hex sha256> (a published installer carries it). Nothing was downloaded.';

const EMPTY = Object.freeze({ tag: null, commit: null, tarballSha256: null, repoUrl: null });

const asString = (value) => (typeof value === 'string' && value.length > 0 ? value : null);

// The four fields, normalized: absent/blank becomes null, hex digests are lower-cased so a
// hand-written identity compares equal to a computed one.
function normalizeIdentity(raw) {
  const value = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const commit = asString(value.commit);
  const sha = asString(value.tarballSha256);
  return {
    tag: asString(value.tag),
    commit: commit ? commit.toLowerCase() : null,
    tarballSha256: sha ? sha.toLowerCase() : null,
    repoUrl: asString(value.repoUrl),
  };
}

// The identity baked into this copy of the installer. A missing file is "unbaked", never an error:
// every source checkout ships the unbaked file.
function readBakedIdentity(fs = nodeFs, file = IDENTITY_FILE) {
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (e) {
    if (e && e.code === 'ENOENT') return { ...EMPTY };
    throw new InstallError(`could not read ${file}: ${e && e.message}`);
  }
  let raw;
  try {
    raw = JSON.parse(text);
  } catch (e) {
    throw new InstallError(`${file} is not valid JSON: ${e && e.message}`);
  }
  return normalizeIdentity(raw);
}

// A baked identity is tag + commit. The tarball digest is checked by the tarball path only, so an
// identity without it still installs over git.
const isBaked = (identity) => Boolean(identity && identity.tag && identity.commit);

function identitySummary(identity) {
  if (!identity) return 'no release identity';
  if (!isBaked(identity)) return 'no release identity (unbaked source checkout)';
  return `${identity.tag}@${identity.commit}`;
}

// Validate a COMPLETE identity (the four fields together). Used by bin/bake-release-identity.js, and
// by an explicit identity's digest when one is given. Returns { ok: true, identity } or
// { ok: false, reason } -- never throws, so the CLI can report the reason and exit.
function validateIdentity(raw) {
  const value = raw && typeof raw === 'object' ? raw : {};
  const tag = value.tag;
  if (typeof tag !== 'string' || !TAG_RE.test(tag) || tag.includes('..')) {
    return { ok: false, reason: `--tag must be a git tag name (letters, digits, '.', '_', '-', '/'), got: ${JSON.stringify(tag)}` };
  }
  const commit = String(value.commit == null ? '' : value.commit).toLowerCase();
  if (!COMMIT_RE.test(commit)) {
    return { ok: false, reason: `--commit must be the 40-hex sha1 the tag resolves to, got: ${JSON.stringify(value.commit)}` };
  }
  const sha = String(value.tarballSha256 == null ? '' : value.tarballSha256).toLowerCase();
  if (!SHA256_RE.test(sha)) {
    return { ok: false, reason: `--sha256 must be the 64-hex sha256 of the release tarball, got: ${JSON.stringify(value.tarballSha256)}` };
  }
  if (typeof value.repoUrl !== 'string' || !REPO_RE.test(value.repoUrl)) {
    return { ok: false, reason: `--repo must be an https repository URL, got: ${JSON.stringify(value.repoUrl)}` };
  }
  return { ok: true, identity: { tag, commit, tarballSha256: sha, repoUrl: value.repoUrl } };
}

// The explicit identity from the command line (--ref/--commit/--sha256), or null when none of the
// three was given. An incomplete one is a refusal: --ref without --commit names a moving ref.
function explicitIdentity(flags = {}, repoUrl) {
  if (flags.ref === undefined && flags.commit === undefined && flags.sha256 === undefined) return null;
  if (flags.ref === undefined || flags.commit === undefined) throw new InstallError(PARTIAL_IDENTITY_MESSAGE);
  const commit = String(flags.commit).toLowerCase();
  if (typeof flags.ref !== 'string' || !TAG_RE.test(flags.ref) || !COMMIT_RE.test(commit)) {
    throw new InstallError(`${PARTIAL_IDENTITY_MESSAGE} (got --ref ${JSON.stringify(flags.ref)}, --commit ${JSON.stringify(flags.commit)})`);
  }
  let sha = null;
  if (flags.sha256 !== undefined) {
    sha = String(flags.sha256).toLowerCase();
    if (!SHA256_RE.test(sha)) throw new InstallError(`--sha256 must be the 64-hex sha256 of the release tarball, got: ${JSON.stringify(flags.sha256)}`);
  }
  return { tag: flags.ref, commit, tarballSha256: sha, repoUrl, source: 'explicit' };
}

/**
 * The identity a network acquisition must target: the baked one by default, or a complete explicit
 * one. Throws InstallError (nothing has been written at this point) when neither is available.
 *
 * `--repo` / MEMDA_REPO_URL name the repository; the baked identity's own URL is the fallback, so a
 * published installer needs no environment at all.
 */
function resolveIdentity({ flags = {}, env = process.env, fs = nodeFs, file = IDENTITY_FILE } = {}) {
  const baked = readBakedIdentity(fs, file);
  const repoUrl = flags.repo || env.MEMDA_REPO_URL || baked.repoUrl || null;
  const explicit = explicitIdentity(flags, repoUrl);
  if (explicit) return explicit;
  if (!isBaked(baked)) throw new InstallError(NO_IDENTITY_MESSAGE);
  // A baked identity without a URL is possible in principle; acquisition reports the missing
  // repository, and `update` falls back to the URL recorded in the install marker.
  return { ...baked, repoUrl, source: 'baked' };
}

module.exports = {
  IDENTITY_FILE, NO_IDENTITY_MESSAGE, PARTIAL_IDENTITY_MESSAGE, TARBALL_SHA_MESSAGE,
  normalizeIdentity, readBakedIdentity, isBaked, identitySummary, validateIdentity, explicitIdentity, resolveIdentity,
};
