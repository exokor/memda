'use strict';
const S = require('../state');
const gitleaksBinary = require('./01-gitleaks-binary');
const prunGitleaks = require('./02-run-gitleaks');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const cp = require('node:child_process');
const GITLEAKS_VERSION = '8.30.1';
/**
 * The checks a MESSAGE scan can report. No `names`: a message has no path. No `paths`,
 * `binaries`, `private-content` or `commits`: there is no repository, no file and no commit here.
 */
const MESSAGE_CHECKS = ['terms', 'pii', 'secrets'];



/**
 * `cli message`: terms, PII and secrets on a commit message, with no source and no repository.
 *
 * A message travels with the commit wherever it is exported, so it is judged like published
 * content -- which means the `pii` rules report as `pii` here too. The rule ids come from the SAME
 * compiled config the run uses (an empty map would fall back to `secrets` for every structural rule
 * and put PII back inside the credential check), and every check that can report is in `results`.
 */
function scanMessage({ policy, text, file = '<message>', env = process.env, now = Date.now() } = {}) {
  const results = new Map(MESSAGE_CHECKS.map((id) => [id, new S.CheckResult(id)]));
  for (const result of results.values()) result.scanned = 1;
  const bound = { repo: null, rev: null, tree: null, policySha: policy.sha256, since: null };
  const gitleaks = gitleaksBinary.resolveGitleaks({ env });
  bound.gitleaksVersion = gitleaks.version;
  if (gitleaks.version !== GITLEAKS_VERSION) {
    for (const result of results.values()) result.unmeasured(gitleaks.reason);
    return prunGitleaks.finalize({ policy, results, bound, now });
  }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'privacy-message-'));
  const built = S.buildGitleaksConfig(policy, { names: false });
  const config = S.materializeGitleaksConfig(built.toml);
  try {
    fs.writeFileSync(path.join(dir, 'message.txt'), String(text));
    const scanned = prunGitleaks.runGitleaks(gitleaks.file, gitleaksBinary.gitleaksArgs('dir', 'message.txt', config.path), { cwd: dir });
    if (scanned.error) {
      for (const result of results.values()) result.unmeasured(scanned.error);
    } else {
      for (const raw of scanned.findings) {
        const finding = prunGitleaks.adaptFinding(raw, { policy, ruleIds: built.ruleIds, pathOf: () => file });
        const target = results.get(finding.check);
        if (target) target.add(finding);
      }
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(config.dir, { recursive: true, force: true });
  }
  return prunGitleaks.finalize({ policy, results, bound, now });
}

/**
 * Many in-memory texts in ONE gitleaks run (one process, one config): one report per text, in input
 * order, each the same shape scanMessage returns. A spawn costs ~360 ms, so a
 * caller holding hundreds of blocks (tools/vendored-proxy-packages.js via pii-scan's scanTexts) batches
 * instead of looping scanMessage. Each text is its own file `m<index>.txt`, so a finding maps back
 * to exactly one text by its file name and never bleeds into another; an unmappable file name makes
 * every report unmeasured (fail closed).
 */
function scanMessages({ policy, messages = [], env = process.env, now = Date.now() } = {}) {
  const perText = messages.map(() => {
    const results = new Map(MESSAGE_CHECKS.map((id) => [id, new S.CheckResult(id)]));
    for (const result of results.values()) result.scanned = 1;
    return results;
  });
  const bound = { repo: null, rev: null, tree: null, policySha: policy.sha256, since: null };
  const gitleaks = gitleaksBinary.resolveGitleaks({ env });
  bound.gitleaksVersion = gitleaks.version;
  const reports = () => perText.map((results) => prunGitleaks.finalize({ policy, results, bound: { ...bound }, now }));
  const unmeasured = (reason) => {
    for (const results of perText) for (const result of results.values()) result.unmeasured(reason);
    return reports();
  };
  if (messages.length === 0) return [];
  if (gitleaks.version !== GITLEAKS_VERSION) return unmeasured(gitleaks.reason);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'privacy-messages-'));
  const built = S.buildGitleaksConfig(policy, { names: false });
  const config = S.materializeGitleaksConfig(built.toml);
  try {
    messages.forEach((message, index) => fs.writeFileSync(path.join(dir, `m${index}.txt`), String(message.text)));
    const scanned = prunGitleaks.runGitleaks(gitleaks.file, gitleaksBinary.gitleaksArgs('dir', '.', config.path), { cwd: dir });
    if (scanned.error) return unmeasured(scanned.error);
    for (const raw of scanned.findings) {
      const hit = /(?:^|\/)m(\d+)\.txt$/.exec(String(raw.File || ''));
      const index = hit ? Number(hit[1]) : -1;
      if (!(index >= 0 && index < messages.length)) return unmeasured('gitleaks reported a file this message scan did not write');
      const file = messages[index].file === undefined ? '<message>' : messages[index].file;
      const finding = prunGitleaks.adaptFinding(raw, { policy, ruleIds: built.ruleIds, pathOf: () => file });
      const target = perText[index].get(finding.check);
      if (target) target.add(finding);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(config.dir, { recursive: true, force: true });
  }
  return reports();
}

/**
 * `run --gitleaks-only`: the raw tool pass, for debugging only. It is the ONE human-facing
 * invocation, so it passes `--redact` (every invocation except the
 * adapter's internal in-memory one redacts).
 */
function runGitleaksOnly({ policy, source, env = process.env } = {}) {
  // The same contract as scan(): a git/history source names its origin, never inferred from `kind`.
  if (!source || typeof source !== 'object') throw new S.ScanError('source-missing', 'run --gitleaks-only needs a source');
  // The origin is resolved here for the same reason scan() resolves it: it decides the added-lines
  // mask, and this verb must show what `scan` sees (a debug view that read more than the gate would
  // send a reader looking for a leak `scan` had already, correctly, not reported).
  const origin = prunGitleaks.sourceOrigin(source);
  const gitleaks = gitleaksBinary.resolveGitleaks({ env });
  if (gitleaks.version !== GITLEAKS_VERSION) return { status: 2, stdout: '', stderr: `[privacy] ${gitleaks.reason}\n` };
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'privacy-gitleaks-only-'));
  const config = S.materializeGitleaksConfig(S.buildGitleaksConfig(policy).toml);
  try {
    const { treeDir } = prunGitleaks.readSource({ policy, source, tempRoot, dest: 'oss', origin });
    const args = [...gitleaksBinary.gitleaksArgs('dir', '.', config.path), '--redact'];
    const out = cp.spawnSync(gitleaks.file, args, { cwd: treeDir, encoding: 'utf8', maxBuffer: S.MAX_BUFFER });
    return { status: out.status === 0 ? 0 : 2, stdout: out.stdout || '', stderr: out.stderr || '' };
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
    fs.rmSync(config.dir, { recursive: true, force: true });
  }
}
exports.scanMessage = scanMessage;
exports.scanMessages = scanMessages;
exports.runGitleaksOnly = runGitleaksOnly;
