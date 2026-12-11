'use strict';

// Acceptance test: /api/projects lists only
// REAL project paths.
//
// What was wrong: apiGetProjects decoded every entry of $HOME/.claude/projects with
// `entry.replace(/-/g,'/')`. Claude Code encodes EVERY non-alphanumeric character of a project's cwd
// as '-', so that decode is lossy — many decoded paths name a location that does not exist, and a
// transcript's own "cwd" line is often the only source of the real path. The picker offers every one
// of them.
//
// What is asserted here, through the REAL route (a booted server.js with its own temp HOME, the same
// tests/helpers/server-fixture.js harness tests-integration/remote-machine-proxy.test.js uses) so
// the assertions are about the wire answer the picker reads:
//   An entry for a real dir whose path holds a '-' and a dot segment is listed with its TRUE
//     path; an entry recoverable only from a transcript "cwd" line is listed with that path
//   An entry whose decoded path does not exist is not listed
//   The four gate mktemp templates under <repo>/.worktrees/ are not listed; a real worktree
//     under the same parent is
//   Every gate template the four gate scripts mint has a GATE_SCRATCH_BASENAME_PATTERNS entry

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

const { hangGuardMsFor } = require('../../../tools/wait-for');
const { startServer } = require('../tests/helpers/server-fixture');
const { encodeClaudeProjectSegment } = require('../lib/resume-cwd');
const { GATE_SCRATCH_BASENAME_PATTERNS, isGateScratchPath } = require('../lib/review-repo-admission');

const HANG_GUARD_MS = hangGuardMsFor(__filename);
const REPO_ROOT = path.join(__dirname, '..', '..', '..');

// The four scripts whose mktemp templates the admission rule must exclude, at the REPO ROOT (this
// repository's own bin/, where the gate tooling lives).
const GATE_SCRIPTS = ['test-gate.sh', 'pre-commit-hook.sh', 'nightly-gate.sh', 'deflake-source-snapshot.js'];

// Sync lanes off: this test is about the projects route, not about cross-machine chatter.
const KIND_OPTOUT = {
  CTM_SYNC_SETTINGS_ENABLED: '0',
  CTM_SYNC_SESSIONS_ENABLED: '0',
  CTM_SYNC_POLL_INTERVAL_MS: '600000',
};

let tmpRoot = '';
let home = '';
let dataDir = '';
let server = null;

function hostEnv(tag, homeDir) {
  return {
    CTM_INSTANCE_ID: '',
    CTM_INSTANCE_TAG: tag,
    HOME: homeDir,
    ...KIND_OPTOUT,
  };
}

function api(target, method, pathname, body) {
  const payload = body === undefined ? null : Buffer.from(JSON.stringify(body));
  return new Promise((resolve, reject) => {
    const req = http.request(`${target.url}${pathname}`, {
      method,
      agent: false,
      headers: payload ? { 'Content-Type': 'application/json', 'Content-Length': payload.length } : {},
    }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('error', reject);
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = JSON.parse(text); } catch { /* expected: a non-JSON body */ }
        resolve({ status: res.statusCode, body: json, text });
      });
    });
    req.on('error', reject);
    req.end(payload || undefined);
  });
}

// key -> { entry, path } for one seeded project, exactly as Claude Code stores it: the project dir is
// named with Claude's own encoding of the cwd (EVERY non-alphanumeric -> '-', lib/resume-cwd.js's
// encodeClaudeProjectSegment), and — when `transcript` is set — a session transcript records the true
// cwd on its lines, which is the decoder's authoritative fallback for a path the backtracking search
// cannot reconstruct ('_' and a dot inside a segment are both encoded as '-', so 'under_score' and
// 'test-gate-merged.ABC123' are unrecoverable by search alone).
const seeded = new Map();

function seedEntry(homeDir, key, realPath, { transcript = false, createRealDir = true } = {}) {
  if (createRealDir) fs.mkdirSync(realPath, { recursive: true });
  const entry = encodeClaudeProjectSegment(realPath);
  const dir = path.join(homeDir, '.claude', 'projects', entry);
  fs.mkdirSync(dir, { recursive: true });
  if (transcript) {
    fs.writeFileSync(path.join(dir, 'session.jsonl'), `${JSON.stringify({ type: 'summary', cwd: realPath })}\n`);
  }
  seeded.set(key, { entry, path: realPath, dir });
  return seeded.get(key);
}

function rowById(res, entry) {
  return (Array.isArray(res.body) ? res.body : []).find((row) => row && row.id === entry);
}

before(async () => {
  // Dash-free mkdtemp prefix on purpose: Claude encodes a '-' and a '/' identically, so the number of
  // '-' parts decides which decoder branch runs (lib/decode-project-entry.js runs its backtracking
  // search only for <= 12 parts; deeper paths go straight to the transcript "cwd" fallback). A
  // dash-free root keeps the shallow fixtures below inside the search branch.
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ctmwp2api'));
  home = path.join(tmpRoot, 'home');
  dataDir = path.join(tmpRoot, 'data');
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(dataDir, { recursive: true });

  // (1): a real directory whose path holds a '-' AND a dot segment. The search must rebuild
  // both out of the '-' soup — no transcript is seeded, so the search is the only decoder that can
  // produce this answer.
  seedEntry(home, 'dashed-dot', path.join(tmpRoot, 'a-b', '.c'));
  // (2): the real path holds '_', which Claude encodes as '-' like everything else, so the
  // search can never produce it — only the transcript "cwd" line can.
  seedEntry(home, 'transcript-cwd', path.join(tmpRoot, 'under_score-dir'), { transcript: true });
  // An entry whose decoded path exists nowhere (no dir created, no transcript cwd).
  seedEntry(home, 'missing', path.join(tmpRoot, 'ctm-wp2-never-created'), { createRealDir: false });

  // A repo root with the gate's own scratch checkouts under .worktrees/ (a TEMP repo — never
  // the real one: those dirs are the live gate's working area, and H-7 forbids in-tree writes). The
  // four tooling templates are seeded WITH a transcript, so their decoded path really is the existing
  // directory and it is the gate-scratch filter — not the existence check — that must drop them.
  const repo = path.join(tmpRoot, 'repo');
  fs.mkdirSync(path.join(repo, '.worktrees'), { recursive: true });
  for (const name of ['test-gate-merged.ABC123', 'precommit-staged.ABC123', 'nightly-gate.ABC123', 'deflake-snapshot-ABC123']) {
    seedEntry(home, name, path.join(repo, '.worktrees', name), { transcript: true });
  }
  // …and a REAL worktree under the very same parent, which must stay listed.
  seedEntry(home, 'feature-x', path.join(repo, '.worktrees', 'feature-x'));

  server = await startServer({ dataDir, env: hostEnv('ctm-wp2-projects', home), readyTimeoutMs: HANG_GUARD_MS });
});

after(async () => {
  if (server) {
    try { await server.stop(); } catch { /* expected: already stopped */ }
    server = null;
  }
  if (tmpRoot) fs.rmSync(tmpRoot, { recursive: true, force: true });
});

test('/api/projects lists the real paths and only the real paths', async () => {
  const res = await api(server, 'GET', '/api/projects');
  assert.equal(res.status, 200, `GET /api/projects: ${res.status} ${res.text.slice(0, 300)}`);
  assert.ok(Array.isArray(res.body), `the route answers a JSON array: ${res.text.slice(0, 300)}`);

  // (1): decoded from the entry name alone (a '-' segment and a dot segment).
  const dashedDot = seeded.get('dashed-dot');
  const dashedParts = dashedDot.entry.replace(/^-/, '').split('-').length;
  assert.ok(dashedParts <= 12,
    `the search fixture must stay inside the decoder's 12-part search budget (TMPDIR depth changed): ${dashedDot.entry}`);
  const dashedRow = rowById(res, dashedDot.entry);
  assert.ok(dashedRow, `<tmp>/a-b/.c is listed: ${JSON.stringify(res.body).slice(0, 400)}`);
  assert.equal(dashedRow.path, dashedDot.path, 'the row carries the TRUE path (a-b/.c), not the lossy replace(/-/g,"/") path');

  // (2): recoverable only from the transcript "cwd" line.
  const transcript = seeded.get('transcript-cwd');
  const transcriptRow = rowById(res, transcript.entry);
  assert.ok(transcriptRow, `the transcript-cwd entry is listed: ${JSON.stringify(res.body).slice(0, 400)}`);
  assert.equal(transcriptRow.path, transcript.path, 'the transcript "cwd" is the path (an "_" cannot be rebuilt from the entry name)');

  // A decoded path that does not exist is dropped.
  const missing = seeded.get('missing');
  assert.equal(fs.existsSync(missing.path), false, 'the fixture really is absent from disk');
  assert.equal(rowById(res, missing.entry), undefined,
    `an entry whose decoded path does not exist is not listed: ${JSON.stringify(res.body).slice(0, 400)}`);

  // The gate's four scratch templates never appear…
  for (const name of ['test-gate-merged.ABC123', 'precommit-staged.ABC123', 'nightly-gate.ABC123', 'deflake-snapshot-ABC123']) {
    const fixture = seeded.get(name);
    assert.equal(fs.statSync(fixture.path).isDirectory(), true, `${name} exists on disk, so the FILTER is what excludes it`);
    assert.equal(rowById(res, fixture.entry), undefined,
      `gate scratch ${name} is not listed: ${JSON.stringify(res.body).slice(0, 400)}`);
  }
  // …while a real worktree under the same .worktrees parent is.
  const featureX = seeded.get('feature-x');
  const featureRow = rowById(res, featureX.entry);
  assert.ok(featureRow, `a real worktree under .worktrees stays listed: ${JSON.stringify(res.body).slice(0, 400)}`);
  assert.equal(featureRow.path, featureX.path);

  // Row shape: {id, path, exists:true, gitRemoteKey}. `exists` stays for wire compatibility and
  // is always true, because a row whose path is missing is dropped rather than flagged.
  const seededEntries = new Set([...seeded.values()].map((fixture) => fixture.entry));
  for (const row of res.body) {
    assert.ok(seededEntries.has(row.id), `every listed row is one of the seeded entries (no stray rows): ${JSON.stringify(row)}`);
    assert.deepEqual(Object.keys(row).sort(), ['exists', 'gitRemoteKey', 'id', 'path'], `row shape: ${JSON.stringify(row)}`);
    assert.equal(row.exists, true, `exists is always true: ${JSON.stringify(row)}`);
    assert.equal(typeof row.gitRemoteKey, 'string', `gitRemoteKey is a string ('' for a non-repo): ${JSON.stringify(row)}`);
    assert.equal(fs.statSync(row.path).isDirectory(), true, `every listed path is a real directory: ${JSON.stringify(row)}`);
  }
});

test('a missing ~/.claude/projects still answers 200 [] (the guard survives the worker switch)', async () => {
  const bareHome = path.join(tmpRoot, 'home-without-projects');
  const bareData = path.join(tmpRoot, 'data-bare');
  fs.mkdirSync(bareHome, { recursive: true });
  fs.mkdirSync(bareData, { recursive: true });
  const bare = await startServer({
    dataDir: bareData,
    env: hostEnv('ctm-wp2-bare', bareHome),
    readyTimeoutMs: HANG_GUARD_MS,
  });
  try {
    const res = await api(bare, 'GET', '/api/projects');
    assert.equal(res.status, 200, `${res.status} ${res.text.slice(0, 200)}`);
    assert.deepEqual(res.body, [], 'no projects dir => no rows, never a 503');
  } finally {
    await bare.stop();
  }
});

// ---------------------------------------------------------------------------------------------
// The meta-test: every mktemp template the gate scripts mint must be a known pattern.
// ---------------------------------------------------------------------------------------------

// A gate scratch template appears in two shapes in the repo-root tooling:
//   1. shell:  mktemp -d "$ROOT/.worktrees/<name>.XXXXXX"                  — mktemp adds the suffix
//   2. node:   const worktrees = path.join(root, '.worktrees'); … fs.mkdtempSync(path.join(worktrees, '<name>-'))
// Both name one gate-owned scratch dir under `<repo>/.worktrees/`; strip the marker so what is left is
// the prefix GATE_SCRATCH_BASENAME_PATTERNS has to match. Shape 2 is deliberately tied to the identifier
// the script bound to the `.worktrees` path: deflake-source-snapshot.js also mkdtemps a NON-worktree dir
// ('deflake-source-' under os.tmpdir()), and that one is not gate scratch and must not be required here.
function extractScratchTemplates(source) {
  const text = String(source);
  const templates = [];
  const push = (name) => {
    const prefix = name.endsWith('XXXXXX') ? name.slice(0, -'XXXXXX'.length) : name;
    if (prefix && !templates.includes(prefix)) templates.push(prefix);
  };
  for (const match of text.matchAll(/\.worktrees\/([A-Za-z0-9._-]+)/g)) push(match[1]);
  const worktreeVars = [...text.matchAll(/(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*path\.join\([^)]*'\.worktrees'\s*\)/g)]
    .map((match) => match[1]);
  for (const variable of worktreeVars) {
    const call = new RegExp(`mkdtempSync\\(\\s*path\\.join\\(\\s*${variable}\\s*,\\s*'([^']+)'\\s*\\)`, 'g');
    for (const match of text.matchAll(call)) push(match[1]);
  }
  return templates;
}

test('every gate mktemp template in the four gate scripts has a GATE_SCRATCH_BASENAME_PATTERNS entry', () => {
  for (const script of GATE_SCRIPTS) {
    const file = path.join(REPO_ROOT, 'tools', script);
    const templates = extractScratchTemplates(fs.readFileSync(file, 'utf8'));
    assert.ok(templates.length > 0, `${script}: extracted no .worktrees/<name> template — the extractor (or the script) moved`);
    for (const template of templates) {
      assert.ok(
        GATE_SCRATCH_BASENAME_PATTERNS.some((re) => re.test(template)),
        `gate template "${template}" (bin/${script}) has no GATE_SCRATCH_BASENAME_PATTERNS entry — add one in lib/review-repo-admission.js`,
      );
      // The template must name a path the worker filter would really drop: parent '.worktrees',
      // basename matching the template.
      assert.equal(isGateScratchPath(path.join('/repo', '.worktrees', `${template}ABC123`)), true,
        `isGateScratchPath must reject <repo>/.worktrees/${template}ABC123 (from bin/${script})`);
    }
  }
  // Guard the other direction too: a REAL worktree under .worktrees is never gate scratch, and a
  // scratch-looking basename OUTSIDE a .worktrees parent is a user directory, not gate scratch.
  assert.equal(isGateScratchPath('/repo/.worktrees/feature-x'), false);
  assert.equal(isGateScratchPath('/repo/src/test-gate-merged.ABC123'), false);
});
