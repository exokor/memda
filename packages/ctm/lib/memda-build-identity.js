'use strict';

// Restart/resume design: a content hash of the Memda tree on disk, so the CTM
// supervisor can tell whether a Memda daemon it finds already running at boot (and adopts by pid)
// runs the code that is on disk now. The daemon reports the hash of the tree it loaded in
// /healthz `code.buildHash` (packages/agent/lib/health.js computeMemdaBuildHash) — the file selection and the
// hash format below MUST stay identical to that function (a parity test pins it).
//
// Async on purpose: CTM's main loop must not block on ~1.5k file reads at boot.

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const SKIP_DIRS = new Set([
  'node_modules', 'tests', 'tests-integration', 'tests-e2e', 'tests-slow',
  'docs', 'data', 'eval', 'evaluation', 'training', 'qa', 'scripts',
]);
const CODE_EXT = new Set(['.js', '.json', '.mjs', '.cjs']);

function toPosix(p) { return p.split(path.sep).join('/'); }

async function collectMemdaBuildFiles(root) {
  const out = [];
  async function walk(dir) {
    let entries;
    try {
      entries = await fs.promises.readdir(dir, { withFileTypes: true });
    } catch {
      /* expected: an unreadable/vanished directory contributes no files; the hash still computes */
      return;
    }
    for (const ent of entries) {
      if (ent.name.startsWith('.')) continue;
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        if (!SKIP_DIRS.has(ent.name)) await walk(full);
      } else if (ent.isFile() && CODE_EXT.has(path.extname(ent.name))) {
        out.push(toPosix(path.relative(root, full)));
      }
    }
  }
  await walk(root);
  return out.sort();
}

async function computeMemdaBuildHash(memdaRoot) {
  const root = path.resolve(memdaRoot);
  const files = await collectMemdaBuildFiles(root);
  const outer = crypto.createHash('sha256');
  for (const rel of files) {
    let digest;
    try {
      digest = crypto.createHash('sha256').update(await fs.promises.readFile(path.join(root, rel))).digest('hex');
    } catch {
      /* expected: a file that vanished mid-walk contributes the literal 'missing' so the hash never throws */
      digest = 'missing';
    }
    outer.update(`${rel}\0${digest}\n`);
  }
  return outer.digest('hex');
}

// Boot adoption verdict for a Memda daemon found already running. Pure over its two seams:
//   probeHealth()    -> { ok, code: { buildHash } } (the supervisor's /healthz probe) or { ok:false }
//   computeLocalHash -> hash of the tree on disk
// 'unreachable' = today's behaviour (the caller treats the daemon as not running); 'adopt' = same
// build, keep the pid; 'restart' = different or unreported build (an old daemon that predates the
// field cannot prove its build, so it is replaced once).
const BUILD_HASH_RETRY_MS = 2000;
const defaultSleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });
const reportedBuild = (health) => (health && health.code && typeof health.code.buildHash === 'string' && health.code.buildHash) || null;

async function decideBootAdoption({ probeHealth, computeLocalHash, sleep = defaultSleep }) {
  let health = await probeHealth();
  if (!health || health.ok !== true) return { action: 'unreachable' };
  // A daemon that just booted may still be hashing its tree (buildHash null): look once more
  // before replacing it for nothing.
  if (!reportedBuild(health)) {
    await sleep(BUILD_HASH_RETRY_MS);
    health = await probeHealth();
    if (!health || health.ok !== true) return { action: 'unreachable' };
  }
  const daemonBuild = reportedBuild(health);
  const diskBuild = await computeLocalHash();
  if (daemonBuild && daemonBuild === diskBuild) return { action: 'adopt', build: diskBuild, daemonBuild };
  return { action: 'restart', reason: 'build-changed', build: diskBuild, daemonBuild };
}

// Supervisor-facing wrapper: `status` is getStatus()'s result at boot. Only a daemon the supervisor
// did not spawn itself (pidSource !== 'child') is judged. Returns { action, pid, reason, record }
// where `record` is what the status surface shows as last_boot_adoption; logs the decision.
async function resolveBootAdoption({ status, probeHealth, computeLocalHash, now, sleep }) {
  if (!status || !status.running || !status.pid || status.pidSource === 'child') return { action: 'none' };
  const verdict = await decideBootAdoption({ probeHealth, computeLocalHash, sleep });
  const pid = status.pid;
  const short = (h) => (h ? h.slice(0, 8) : 'unreported');
  if (verdict.action === 'adopt') {
    console.log(`[memda-supervisor] adopted pid ${pid} build ${short(verdict.build)}`);
    return { action: 'adopt', pid, record: { decision: 'adopted', pid, build: verdict.build, at: now() } };
  }
  if (verdict.action === 'restart') {
    console.log(`[memda-supervisor] restarting adopted pid ${pid}: ${verdict.reason} (daemon ${short(verdict.daemonBuild)} != disk ${short(verdict.build)})`);
    return {
      action: 'restart', pid, reason: verdict.reason,
      record: { decision: 'restarted', reason: verdict.reason, pid, build: verdict.build, daemon_build: verdict.daemonBuild, at: now() },
    };
  }
  return { action: 'none' };
}

module.exports = { computeMemdaBuildHash, collectMemdaBuildFiles, decideBootAdoption, resolveBootAdoption };
