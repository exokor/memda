'use strict';
const S = require('../state');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const RECEIPT_AT = '2026-12-01T00:00:00.000Z';



function gitIn(repo, args, opts) {
  const res = S.runGitRaw(repo, args, opts);
  assert.strictEqual(res.status, 0, `git ${args.join(' ')} failed: ${res.stderr}`);
  return String(res.stdout || '');
}

function head(world) {
  return gitIn(world.repo, ['rev-parse', 'HEAD']).trim();
}

function entryFor(file, test, extra) {
  return {
    file,
    test,
    // `.Deflake` paths are LOCAL evidence and are
    // never tracked, so a ledger `evidence` names the settled proof by content hash instead.
    evidence: 'deflake sha256:0123456789abcdef 10/10 pass',
    owner: 'maintainer',
    created: S.day(-30),
    expires: S.day(+30),
    ...(extra || {}),
  };
}

function ledgerText(entries) {
  return `${JSON.stringify({ entries }, null, 2)}\n`;
}

function streakKey(file, test) {
  return `${file}\t${test}`;
}
// The receipt DOCUMENT for one (file, layout): the schema both producers write. `extra` forges any field
// (it is merged AFTER the builder, which drops unknown keys like `namePattern`) so a case can pin a
// stale/case-only/malformed receipt.
function receiptDoc(file, layout, sha, extra) {
  const base = S.receiptLib.buildReceipt({
    file, layout, sha, testBlob: '', runs: 3, passed: 3, failed: 0, at: RECEIPT_AT, producer: 'test-fixture',
  });
  return { ...base, ...(extra || {}) };
}

// The compact JSON TEXT of a receipt -- the exact bytes the producers write into the store.
function receiptFor(repo, file, layout, sha, extra) {
  void repo;
  return `${JSON.stringify(receiptDoc(file, layout, sha, extra))}\n`;
}

// A receipt is LOCAL EVIDENCE, never a tracked file. It rides the RELEASE COMMIT
// MESSAGE as a `Whole-File-Pass-Receipt:` trailer (the commit-msg and range halves read it there), and the
// queue SWEEP reads the producer's STORE copy (`<landing root>/receipt-producer/store/<flat>.<layout>.json`).
// These helpers spell both shapes from the fence's OWN rules, so no test writes a repo-tree receipt.
function receiptTrailer(file, layout, sha, extra) {
  return S.receiptLib.receiptTrailerLine(receiptDoc(file, layout, sha, extra));
}

// A commit message whose body carries one `Whole-File-Pass-Receipt:` trailer per receipt
// (`{file, layout, sha, extra}`).
function releaseMessage(subject, receipts) {
  const lines = (receipts || []).map((r) => receiptTrailer(r.file, r.layout, r.sha, r.extra));
  return `${subject}\n\n${lines.join('\n')}\n`;
}

// The store-relative receipt name for (file, layout), from the receipt module's own `receiptPath`.
function receiptName(file, layout) {
  return S.receiptLib.receiptPath(file, layout);
}

// The producer STORE the sweep reads, for a world's landing root (`receipt-producer/store`).
function receiptStoreDir(world) {
  return path.join(S.landingDir(world), 'receipt-producer', 'store');
}

// Write a store receipt for (file, layout) into `world`'s producer store (the sweep's reader).
function storeReceipt(world, file, layout, sha, extra) {
  const abs = path.join(receiptStoreDir(world), receiptName(file, layout));
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, receiptFor(world.repo, file, layout, sha, extra));
  return abs;
}

// The same, for a ledger ROW: the tools-path spelling comes from the guard's own `rowToolsPath`, so a
// CTM-ledger row lands under the project directory without the test spelling it.
function storeReceiptFor(world, ledger, entry, layout, sha, extra) {
  return storeReceipt(world, S.releaseGuard.rowToolsPath(ledger, entry), layout, sha, extra);
}

// The PERSISTENT store the gate exports (`CTM_TEST_QUARANTINE_STREAKS_DIR` =
// `<landing root>/quarantine-streaks`), one file per project — the same path the runner writes through
// `tools/quarantine-lib.js#persistentStreaksPath` and the sweep reads.
function persistentStreaksFile(world, ledger) {
  const rel = path.dirname(path.dirname(ledger));
  return S.quarantineLib.persistentStreaksPath(
    path.join(S.landingDir(world), 'quarantine-streaks'),
    rel === '.' ? '' : rel,
  );
}

function writePersistentStreaks(world, ledger, streaks) {
  const file = persistentStreaksFile(world, ledger);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(streaks, null, 2));
  return file;
}

// A world whose CTM ledger carries `entries`.
function ctmLedgerWorld(entries) {
  const world = S.mkWorld();
  S.commitFile(world.repo, S.CTM_LEDGER, ledgerText(entries), 'ctm ledger');
  return world;
}
exports.gitIn = gitIn;
exports.head = head;
exports.entryFor = entryFor;
exports.ledgerText = ledgerText;
exports.streakKey = streakKey;
exports.receiptFor = receiptFor;
exports.receiptDoc = receiptDoc;
exports.receiptTrailer = receiptTrailer;
exports.releaseMessage = releaseMessage;
exports.receiptName = receiptName;
exports.receiptStoreDir = receiptStoreDir;
exports.storeReceipt = storeReceipt;
exports.storeReceiptFor = storeReceiptFor;
exports.persistentStreaksFile = persistentStreaksFile;
exports.writePersistentStreaks = writePersistentStreaks;
exports.ctmLedgerWorld = ctmLedgerWorld;
