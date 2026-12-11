'use strict';

// tools/privacy/binary.js — the pre-publication binary-artifact classifier, adopted from OpenSSF
// Scorecard's Binary-Artifacts check.
//
// Source read verbatim (raw.githubusercontent.com, checked out for this module):
//   https://github.com/ossf/scorecard/blob/5215bc034efce745266ff2dcd5acc25658032bac/checks/raw/binary_artifact.go
//     :37      const binaryTestLen = 1024
//     :100-127 binaryFileTypes = {crx deb dex dey elf o a so macho iso class jar bundle dylib lib
//              msi dll drv efi exe ocx pyc pyo par rpm wasm whl}
//     :129-165 an EMPTY file is never flagged; a file is flagged when the magic-bytes type
//              (`filetype.Get` over the first binaryTestLen bytes) is in the list, AND ALSO when
//              the path extension is in the list AND `!isText(first 1024)`
//     :169-187 isText: any rune below ' ' other than \n, \t or \r means not text; a possibly
//              incomplete trailing rune is ignored
//
// The rule this module implements, which is Scorecard's classification EXTENDED:
//
//   binary  iff  the path extension is on BINARY_EXTENSIONS  OR  the first 1024 bytes hold a NUL
//
// Three deliberate departures from upstream, all stated below:
//   * BINARY_EXTENSIONS is Scorecard's list PLUS the media/archive/document extensions privacy
//     needs (PRIVACY_BINARY_EXTENSIONS, below). gitleaks cannot term-scan a format it does not
//     parse, so a `.png`, `.sqlite`, `.zip`, `.pdf` ... whose leading bytes happen to read as text
//     is exactly the "binaries are copied unscanned" hole this check exists to close.
//   * the extension half is UNCONDITIONAL here, where Scorecard also requires `!isText`. Only the
//     FIRST 1024 BYTES are ever inspected, exactly as upstream.
//   * `isText` is the byte rule here -- a NUL anywhere in the first 1024 bytes -- not upstream's rune
//     rule: "a text file with a stray NUL past byte 1024 is still
//     term-scanned", i.e. a NUL at or after byte 1024 does not make the file binary.
// Scorecard's magic-bytes half is not implemented: `filetype.Get` is a Go library, so the heuristic
// here is "first 1024 bytes + extension list". A file whose bytes are binary but
// whose extension is on neither list and which carries no NUL in its first 1024 bytes is therefore
// classified text -- the two cases this module can miss, and the reason the extension list is the
// load-bearing half.
//
// A classified binary must then have its sha256 in `privacy.binaryAllow` (owner, reason, expiry);
// an unlisted one is a `binaries` finding, never a silent pass. Its printable strings are still
// term-scanned (scan.js runStringsPass), and its file NAME is term-scanned either way.
//
// Archives: an archive is NOT on Scorecard's list (no `zip`/`tar`/`gz`/`7z` entry), so it is
// classified binary only through the NUL half, and gitleaks' `--max-archive-depth` (off by
// default; a scan adapter wires it as an option) is what reads inside it. The optional SECOND
// archive pass is MongoDB kingfisher (Apache-2.0, v2.17.0, https://github.com/mongodb/kingfisher):
// it reads Betterleaks TOML via `--rules-path`, so the same rules port, and it covers tar.gz/bz2/xz,
// zip/jar/docx/xlsx, pyc, sqlite and PDF. It is NOT the gate -- a second binary with its own
// validation egress -- and it is not run here; this note is documentation of it.

const path = require('node:path');
const crypto = require('node:crypto');

/** Scorecard binary_artifact.go:37 -- how many bytes are read to decide text from binary. */
const BINARY_TEST_LEN = 1024;

/**
 * Scorecard binary_artifact.go:100-127, verbatim, dot-less and lower-cased so a comparison is a
 * plain set lookup. Upstream compares `strings.ReplaceAll(filepath.Ext(path), ".", "")` (every dot
 * removed, case kept); lower-casing is the fail-closed variant -- `ICON.PNG` is a leak risk, not a
 * text file. The ORDER is upstream's, so a reader can diff the two lists line by line.
 */
const SCORECARD_BINARY_EXTENSIONS = Object.freeze([
  'crx', 'deb', 'dex', 'dey', 'elf', 'o', 'a', 'so', 'macho', 'iso', 'class', 'jar', 'bundle',
  'dylib', 'lib', 'msi', 'dll', 'drv', 'efi', 'exe', 'ocx', 'pyc', 'pyo', 'par', 'rpm', 'wasm', 'whl',
]);

/**
 * Privacy's OWN additions to the list -- media, archives, documents, fonts and published images.
 * NOT Scorecard's (none of these is in binary_artifact.go's map); they come from a requirement
 * that a format gitleaks cannot term-scan is never silently treated as text, and they are exactly
 * the entries the classifier carried before this module existed. Dot-less, lower-cased, and
 * disjoint from SCORECARD_BINARY_EXTENSIONS (asserted by tests/privacy-binary.test.js).
 */
const PRIVACY_BINARY_EXTENSIONS = Object.freeze([
  '7z', 'avi', 'bin', 'bmp', 'bz2', 'eot', 'gif', 'gz', 'ico', 'jpeg', 'jpg', 'mov', 'mp3', 'mp4',
  'otf', 'pdf', 'png', 'sqlite', 'tar', 'tgz', 'ttf', 'wav', 'webp', 'woff', 'woff2', 'xz', 'zip',
]);

/** Scorecard's list plus privacy's -- the set `hasBinaryExtension` consults. */
const BINARY_EXTENSIONS = Object.freeze([...SCORECARD_BINARY_EXTENSIONS, ...PRIVACY_BINARY_EXTENSIONS]);

const BINARY_EXTENSION_SET = new Set(BINARY_EXTENSIONS);

/** The dot-less, lower-cased last extension of `repoPath`; `''` when it has none. */
function extensionOf(repoPath) {
  return path.extname(String(repoPath === undefined || repoPath === null ? '' : repoPath))
    .replace(/^\./, '').toLowerCase();
}

/** The extension half of the classifier -- Scorecard's list plus privacy's, unconditional. */
function hasBinaryExtension(repoPath) {
  return BINARY_EXTENSION_SET.has(extensionOf(repoPath));
}

/**
 * Text is a blob with no NUL byte in its first 1024 bytes. A NUL at or past byte 1024
 * is out of the window and the blob stays text, so it is term-scanned rather than allowed by hash.
 */
function isText(buf) {
  const bytes = Buffer.isBuffer(buf) ? buf : Buffer.from(buf === undefined || buf === null ? '' : buf);
  return bytes.subarray(0, BINARY_TEST_LEN).indexOf(0) === -1;
}

/** The classification -- a listed extension OR a NUL in the first 1024 bytes. */
function isBinaryFile(repoPath, buf) {
  return hasBinaryExtension(repoPath) || !isText(buf);
}

/** The `privacy.binaryAllow` key: the sha256 of the bytes as this tree carries them. */
function binaryDigest(buf) {
  const bytes = Buffer.isBuffer(buf) ? buf : Buffer.from(buf === undefined || buf === null ? '' : buf);
  return crypto.createHash('sha256').update(bytes).digest('hex');
}

/**
 * A binary is allowed only when its digest is a reviewed entry in `privacy.binaryAllow`.
 * There is no path fallback and no extension fallback -- an unlisted blob is a leak to review.
 */
function isAllowedBinary(policy, buf) {
  const entries = (policy && policy.binaryAllow) || [];
  const digest = binaryDigest(buf);
  return entries.some((entry) => entry.sha256 === digest);
}

/**
 * Every `{ path, data }` the classifier calls binary and the policy does not allow, as
 * `{ path, sha256 }` -- `null` data (an unreadable blob) is skipped, because "could not read" is
 * scan.js's unmeasured path, never this function's clean. Ordered by path, so a report is stable.
 */
function unlistedBinaries(policy, files) {
  return (Array.isArray(files) ? files : [])
    .filter((file) => file && file.data !== null && file.data !== undefined
      && isBinaryFile(file.path, file.data) && !isAllowedBinary(policy, file.data))
    .map((file) => ({ path: file.path, sha256: binaryDigest(file.data) }))
    .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

module.exports = {
  BINARY_TEST_LEN,
  SCORECARD_BINARY_EXTENSIONS,
  PRIVACY_BINARY_EXTENSIONS,
  BINARY_EXTENSIONS,
  extensionOf,
  hasBinaryExtension,
  isText,
  isBinaryFile,
  binaryDigest,
  isAllowedBinary,
  unlistedBinaries,
};
