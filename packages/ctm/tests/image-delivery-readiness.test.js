'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const { buildImageDeliveryReadinessSignals } = require('../lib/image-delivery-readiness');
// The export renames this checkout's `packages/shared/` to `packages/shared/` and rewrites a real
// require() of it to the `@memda/shared` workspace package name (the export's cross-package-require
// codemod) -- so the shared directory name and the require spelling used to reach it are both DERIVED
// below (lib-repo-layout.js's own projectDirs(), and resolveSeamSpecifier's own hand-rolled module
// resolution over the handler's source file), never hardcoded, the same way tools/layout-literal-lint.js
// itself resolves OWN_DIRS.
const { projectDirs } = require('../../../tools/lib-repo-layout.js');
const REPO_ROOT = path.resolve(__dirname, '..', '..', '..');

// Resolves a require() specifier found in product source text to the real file it targets, without
// ever calling require()/require.resolve() on a computed argument (a dynamic-require-lint site) --
// the specifier is resolved by hand against the filesystem instead. A relative specifier resolves
// against the file that contains it; a workspace specifier (`<name>/...`) resolves against the
// shared project's own directory, with `<name>` read from its package.json (never spelled 'shared'
// or '@memda/shared' here) so this matches the OSS export's cross-package-require rewrite
// (packages/shared/ -> @<scope>/shared) and the tools tree (no scope) identically. Returns null, never a
// guess, for anything else -- an unresolved specifier always fails the caller's equality check
// against the seam's own realpath.
function resolveSeamSpecifier(fromFile, spec, repoRoot, sharedDir) {
  let base;
  if (spec.startsWith('./') || spec.startsWith('../')) {
    base = path.resolve(path.dirname(fromFile), spec);
  } else {
    const sharedPkgName = JSON.parse(fs.readFileSync(path.join(repoRoot, sharedDir, 'package.json'), 'utf8')).name;
    if (spec === sharedPkgName) base = path.join(repoRoot, sharedDir);
    else if (spec.startsWith(`${sharedPkgName}/`)) base = path.join(repoRoot, sharedDir, spec.slice(sharedPkgName.length + 1));
    else return null;
  }
  for (const candidate of [base, `${base}.js`, path.join(base, 'index.js')]) {
    try { return fs.realpathSync(candidate); } catch { /* try the next suffix */ }
  }
  return null;
}

// Default injected deps: an idle ledger, no restore in flight. Every test overrides only the
// input it is proving something about, so a failing assertion names the one contract broken.
function makeDeps(overrides = {}) {
  return {
    hasOpenTurn: () => false,
    ledgerStatus: () => 'idle',
    restoreStartingActive: () => false,
    ...overrides,
  };
}

// --- providerWorking is the ledger verdict, never the legacy flag -----------------

test('a stuck legacy _activeTurnOpen:true does not make the provider busy when the ledger says no open turn', () => {
  const signals = buildImageDeliveryReadinessSignals({ _activeTurnOpen: true }, makeDeps({ hasOpenTurn: () => false }));
  assert.equal(signals.providerWorking, false, 'providerWorking follows the ledger (hasOpenTurn), not _activeTurnOpen');
  assert.equal(signals.legacyActiveTurnOpen, true, 'the stale legacy flag stays visible as a diagnostic');
});

test('an open ledger turn reports providerWorking:true even with the legacy flag unset', () => {
  const signals = buildImageDeliveryReadinessSignals({ _activeTurnOpen: true }, makeDeps({ hasOpenTurn: () => true }));
  assert.equal(signals.providerWorking, true);
  const legacyUnset = buildImageDeliveryReadinessSignals({}, makeDeps({ hasOpenTurn: () => true }));
  assert.equal(legacyUnset.providerWorking, true);
  assert.equal(legacyUnset.legacyActiveTurnOpen, false);
});

test('the full signal shape for a session is exactly the seven contract fields', () => {
  assert.deepEqual(
    buildImageDeliveryReadinessSignals({ _activeTurnOpen: true }, makeDeps()),
    {
      approvalActive: false,
      choiceActive: false,
      restoreActive: false,
      resuming: false,
      providerWorking: false,
      ledgerStatus: 'idle',
      legacyActiveTurnOpen: true,
    },
  );
});

// --- wait-reason mapping (lower-cased) --------------------------------------------

const REASON_CASES = [
  { reason: 'approval', approvalActive: true, choiceActive: false },
  { reason: 'choice', approvalActive: false, choiceActive: true },
  { reason: 'question', approvalActive: false, choiceActive: true },
  { reason: 'plan', approvalActive: false, choiceActive: true },
  { reason: '', approvalActive: false, choiceActive: false },
  { reason: 'Approval', approvalActive: true, choiceActive: false }, // lower-cased before matching
];

for (const { reason, approvalActive, choiceActive } of REASON_CASES) {
  test(`_waitingForInputReason ${JSON.stringify(reason)} -> approvalActive:${approvalActive}, choiceActive:${choiceActive}`, () => {
    const signals = buildImageDeliveryReadinessSignals({ _waitingForInputReason: reason }, makeDeps());
    assert.equal(signals.approvalActive, approvalActive);
    assert.equal(signals.choiceActive, choiceActive);
  });
}

// --- restore/resume mapping -------------------------------------------------------

test('_restoreDeferred:true means resuming and restoreActive', () => {
  const signals = buildImageDeliveryReadinessSignals({ _restoreDeferred: true }, makeDeps());
  assert.equal(signals.resuming, true);
  assert.equal(signals.restoreActive, true);
});

test('restoreStartingActive alone means restoreActive without resuming', () => {
  const signals = buildImageDeliveryReadinessSignals({}, makeDeps({ restoreStartingActive: () => true }));
  assert.equal(signals.restoreActive, true);
  assert.equal(signals.resuming, false);
});

// --- null session and ledgerStatus passthrough -------------------------------------------

test('a null session yields the all-false shape with an empty ledgerStatus', () => {
  assert.deepEqual(
    buildImageDeliveryReadinessSignals(null, makeDeps()),
    {
      approvalActive: false,
      choiceActive: false,
      restoreActive: false,
      resuming: false,
      providerWorking: false,
      ledgerStatus: '',
      legacyActiveTurnOpen: false,
    },
  );
  // No injected dep may be consulted for a missing session.
  const failing = makeDeps({
    hasOpenTurn: () => { throw new Error('hasOpenTurn must not be called'); },
    ledgerStatus: () => { throw new Error('ledgerStatus must not be called'); },
    restoreStartingActive: () => { throw new Error('restoreStartingActive must not be called'); },
  });
  assert.equal(buildImageDeliveryReadinessSignals(null, failing).ledgerStatus, '');
});

test('ledgerStatus is passed through as a string: a verdict status verbatim, a missing verdict as empty', () => {
  assert.equal(buildImageDeliveryReadinessSignals({}, makeDeps({ ledgerStatus: () => 'idle' })).ledgerStatus, 'idle');
  assert.equal(buildImageDeliveryReadinessSignals({}, makeDeps({ ledgerStatus: () => undefined })).ledgerStatus, '');
  assert.equal(buildImageDeliveryReadinessSignals({}, makeDeps({ ledgerStatus: () => null })).ledgerStatus, '');
});

// --- Source contract: the module reads the ledger and nothing else --------------------

// The module's own doc comment NAMES the banned fields (that is the point of the comment), so
// the contract is asserted on the comment-stripped source — the same stripComments the repo's
// other source-contract tests use. Exactly one _activeTurnOpen read may survive: the diagnostic
// one carried on the age alarm.
test('source contract: lib/image-delivery-readiness.js reads _activeTurnOpen exactly once (diagnostic) and never reads _working/lastActivity/lastPtyActivity', () => {
  const { stripComments } = require('../../../tools/lib/lint-mask');
  const source = fs.readFileSync(path.join(__dirname, '..', 'lib', 'image-delivery-readiness.js'), 'utf8');
  const code = stripComments(source);
  const occurrences = code.match(/_activeTurnOpen/g) || [];
  assert.equal(occurrences.length, 1, `expected exactly one _activeTurnOpen read, found ${occurrences.length}`);
  assert.ok(!code.includes('_working'), 'the module must not read session._working');
  assert.ok(!code.includes('lastActivity'), 'the module must not read lastActivity');
  assert.ok(!code.includes('lastPtyActivity'), 'the module must not read lastPtyActivity');
  assert.ok(code.includes('deps.hasOpenTurn(session, now)'), 'providerWorking must come from deps.hasOpenTurn');
});

// --- Caller B + the transport flavor contract ----------------------------------------
// Caller B is the WebSocket image-reference handler (server/parts/36-image-delivery.js). Its source
// assertion pins the one wiring fact -- the handler asks the shared path algebra for the RECEIVING
// box's flavor and threads it into the payload -- and the behavioral half drives the transport that
// handler calls: a win32 session double-quotes a path with a space, while a POSIX session reproduces
// the pre-change bytes exactly (`flavor` defaults to 'posix').

test('caller B: the image-reference handler quotes with the PTY host flavor, via the shared algebra', () => {
  const sourcePath = path.join(__dirname, '..', 'server', 'parts', '36-image-delivery.js');
  const source = fs.readFileSync(sourcePath, 'utf8');
  // Pin that `fsPath` is the SAME module as the shared path algebra -- resolved both ways through
  // real module resolution, never through one hardcoded require spelling, so this holds whether the
  // handler reaches it with a relative path (this checkout) or the export's `@memda/shared` workspace
  // package name.
  const requireMatch = source.match(/const fsPath = require\((['"])([^'"]+)\1\)/);
  assert.ok(requireMatch, 'the handler must assign fsPath from a single require() call');
  const sharedDir = projectDirs(REPO_ROOT)['shared-storage'];
  const resolvedBySource = resolveSeamSpecifier(sourcePath, requireMatch[2], REPO_ROOT, sharedDir);
  const expectedFsPath = fs.realpathSync(path.join(REPO_ROOT, sharedDir, 'platform', 'fs-path.js'));
  assert.equal(resolvedBySource, expectedFsPath,
    'the handler must reuse the shared path algebra, never a second copy');
  assert.match(source, /function _imageReferencePathFlavor\(\) \{\s*return fsPath\.pathFlavor\(\(S\.sessionHostManager && S\.sessionHostManager\._platform\) \|\| process\.platform\);/,
    'the flavor comes from the session host platform, falling back to this process platform');
  assert.match(source, /S\.providerExplicitReferencePastePayload\(msg && msg\.path, _imageReferencePathFlavor\(\)\)/,
    'the flavor must be threaded into the paste payload');
});

test('transport contract: win32 double-quotes a spaced path; posix is byte-identical to today', () => {
  const transport = require('../public/js/terminal-image-transport.js');
  const pasteStart = '\x1b[200~';
  const pasteEnd = '\x1b[201~';

  const winPath = 'C:\\a b\\c.png';
  assert.equal(transport.quoteProviderPath(winPath, 'win32'), '"C:\\a b\\c.png"',
    'on win32 a path with a space comes out double-quoted');
  assert.equal(
    transport.providerExplicitReferencePastePayload(winPath, 'win32'),
    pasteStart + '"C:\\a b\\c.png"' + pasteEnd,
  );
  // A bare win32 path needs no quoting, and the flavor really gates: a posix path is refused on win32.
  assert.equal(transport.quoteProviderPath('C:\\a.png', 'win32'), 'C:\\a.png');
  assert.throws(() => transport.providerExplicitReferencePastePayload('/tmp/a.png', 'win32'), TypeError);

  // POSIX is unchanged: an explicit 'posix' equals the default, and both equal the pre-change
  // single-quote behavior.
  const posixPath = "/tmp/it's a photo.png";
  assert.equal(transport.quoteProviderPath(posixPath, 'posix'), transport.quoteProviderPath(posixPath));
  assert.equal(transport.quoteProviderPath(posixPath, 'posix'), "'/tmp/it'\\''s a photo.png'");
  assert.equal(transport.quoteProviderPath('/tmp/a.png', 'posix'), '/tmp/a.png');
});
