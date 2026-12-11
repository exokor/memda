'use strict';

// The on-disk
// planned-restart marker — the writer/reader in lib/approval-hook-markers.js, the reader in
// bin/approval-hook-client.js's deliver(), and the boot clear in server/parts/60-run-boot.js.
//
// INTEGRATION TIER (tools/tier-placement-lint.js): this test drives the REAL client as a CHILD PROCESS
// against a local fake CTM on an ephemeral loopback port (never 3456/3457), so this file cannot live
// under tests/ -- it is the twin of approval-pipeline.test.js's approval-hook-client block.
//
// NO SLEEPS AND NO MEASURED DURATIONS (tools/test-timing-lint.js TM-1/TM-2/TM-5): the fake CTM counts
// its OWN connections, so "kept retrying past the 2 s probe" is proven by a WORK COUNTER, never a
// stopwatch. The fake CTM DESTROYS the first `failures` connections (what the client reads as
// ECONNREFUSED) and answers every later one, so "gave up at the short probe" vs "waited out the full
// window and got the answer" is `connections <= failures` vs `connections > failures`.

const { test, describe, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { execFile } = require('node:child_process');
const { projectBinDir } = require('@memda/shared/repo-root');
const client = require('../bin/approval-hook-client');
const markers = require('../lib/approval-hook-markers');

const CTM_DIR = path.resolve(__dirname, '..');
// The client lives in the PROJECT's script directory — never a literal 'bin' join segment, which the
// OSS export respells (tools/layout-literal-lint.js).
const CLIENT = path.join(projectBinDir(CTM_DIR), 'approval-hook-client.js');

const tempDirs = [];
after(() => {
  for (const dir of tempDirs) fs.rmSync(dir, { recursive: true, force: true });
});

/** A private marker directory per call — one test's markers must never leak into another. */
function markerDirFor() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-ah-planned-'));
  tempDirs.push(dir);
  return dir;
}

/**
 * Run async `fn` with CTM_APPROVAL_HOOK_MARKER_DIR pointed at `dir`, restoring the value after. AWAITS
 * `fn`, so the env is in force for the WHOLE async body: both the in-process marker writes below AND the
 * child's inherited env see the same directory. Handing the child only `env` and writing the fixture
 * marker through the default `markerDir()` would put the two halves in DIFFERENT directories.
 */
async function withMarkerDir(dir, fn) {
  const prev = process.env.CTM_APPROVAL_HOOK_MARKER_DIR;
  process.env.CTM_APPROVAL_HOOK_MARKER_DIR = dir;
  try {
    return await fn();
  } finally {
    if (prev === undefined) delete process.env.CTM_APPROVAL_HOOK_MARKER_DIR;
    else process.env.CTM_APPROVAL_HOOK_MARKER_DIR = prev;
  }
}

function clientArgs(port) {
  return ['--port', String(port), '--path', '/api/approval/hook', '--token', 'tok-secret', '--timeout-ms', '5000'];
}

/** Run the REAL client as a child process, the hook JSON on its stdin. Resolves { code, stdout, stderr }. */
function runClient(args, payload, env = {}) {
  return new Promise((resolve) => {
    const child = execFile(process.execPath, [CLIENT, ...args], {
      env: { ...process.env, ...env },
      maxBuffer: 4 << 20,
    }, (error, stdout, stderr) => {
      const code = error ? (typeof error.code === 'number' ? error.code : 1) : 0;
      resolve({ code, stdout, stderr });
    });
    child.stdin.end(typeof payload === 'string' ? payload : JSON.stringify(payload));
  });
}

function bashPayload(command) {
  return { hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command }, cwd: '/tmp' };
}

/**
 * A fake CTM on an ephemeral loopback port. `failures: N` DESTROYS the first N connections before any
 * HTTP response — exactly what the client reads as "CTM is not listening" — and answers every later one
 * with a 200 `<body>`, so a retry is observable as `state.connections`. Mirrors the fixture in
 * tests-integration/approval-pipeline.test.js.
 */
async function startFakeCtm({ failures = 0, status = 200, body = '{}' } = {}) {
  const state = { connections: 0, requests: 0 };
  const server = http.createServer((req, res) => {
    state.requests += 1;
    req.resume();
    req.on('end', () => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(body); });
  });
  server.on('connection', (socket) => {
    state.connections += 1;
    if (state.connections <= failures) socket.destroy();
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  return {
    port: server.address().port,
    state,
    async stop() { await new Promise((resolve) => { server.close(() => resolve()); }); },
  };
}

describe('planned marker path', () => {
  test('the client and the shared module spell the planned path identically', () => {
    const prev = process.env.CTM_APPROVAL_HOOK_MARKER_DIR;
    process.env.CTM_APPROVAL_HOOK_MARKER_DIR = '/tmp/ctm-ah-path';
    try {
      assert.equal(client.plannedMarkerPathFor(3456), path.join('/tmp/ctm-ah-path', 'ctm-restart-planned-3456.json'));
      assert.equal(markers.plannedMarkerPathFor(3456), client.plannedMarkerPathFor(3456));
    } finally {
      if (prev === undefined) delete process.env.CTM_APPROVAL_HOOK_MARKER_DIR;
      else process.env.CTM_APPROVAL_HOOK_MARKER_DIR = prev;
    }
  });
});

describe('deliver() window selection against a real fake CTM', () => {
  // The client's backoff is 250/500/1000/2000…ms (RETRY_BASE_MS/RETRY_CAP_MS). A 2 s probe makes ~5
  // attempts; a 20 s window makes ~9. Answering only the 9th connection (REFUSE_FIRST = 8) therefore
  // separates "gave up at the short probe" (<= 8) from "waited out the full window" (> 8) with margin.
  const REFUSE_FIRST = 8;
  // 40 s is headroom, not a measurement: the 9th attempt lands at ~11.75 s (250+500+1000+2000×4), so a
  // normal host finishes in ~12 s and a loaded one still reaches the answer. The control case is
  // unaffected — a fresh marker with no planned marker reads SHORT_WAIT_MS (2 s), never this value.
  const FULL_WINDOW_MS = '40000';

  test('a fresh down-marker with NO planned marker gives up at the short probe (today\'s behaviour)', async () => {
    const dir = markerDirFor();
    const ctm = await startFakeCtm({ failures: REFUSE_FIRST, body: '{}' });
    try {
      await withMarkerDir(dir, async () => {
        client.writeDownMarker(ctm.port, Date.now());
        const res = await runClient(clientArgs(ctm.port), bashPayload('git status'), {
          CTM_APPROVAL_HOOK_RESTART_WAIT_MS: FULL_WINDOW_MS,
          CTM_APPROVAL_HOOK_MARKER_DIR: dir,
        });
        assert.equal(res.code, 0, `a routine call exits 0, stderr=${res.stderr}`);
        assert.equal(res.stdout, '', 'the short probe gave up before the answer arrived');
        assert.match(res.stderr, /unreachable/);
        assert.ok(ctm.state.connections >= 2, `the client re-probed (saw ${ctm.state.connections})`);
        assert.ok(ctm.state.connections <= REFUSE_FIRST, `the fresh-marker 2 s probe must stop before the answer (saw ${ctm.state.connections})`);
      });
    } finally {
      await ctm.stop();
    }
  });

  test('a future planned marker restores the FULL window and returns the late answer', async () => {
    const dir = markerDirFor();
    const ctm = await startFakeCtm({ failures: REFUSE_FIRST, body: '{}' });
    try {
      await withMarkerDir(dir, async () => {
        client.writeDownMarker(ctm.port, Date.now());
        markers.writePlannedMarker({ port: ctm.port, restartId: 'restart-1', at: Date.now(), expectReadyByMs: markers.PLANNED_MARKER_TTL_MS });
        const res = await runClient(clientArgs(ctm.port), bashPayload('git status'), {
          CTM_APPROVAL_HOOK_RESTART_WAIT_MS: FULL_WINDOW_MS,
          CTM_APPROVAL_HOOK_MARKER_DIR: dir,
        });
        assert.equal(res.code, 0, `stderr=${res.stderr}`);
        assert.equal(res.stdout, '{}', 'the planned marker kept the full window open to the answer');
        assert.ok(ctm.state.connections > REFUSE_FIRST, `the client kept retrying past the 2 s probe (saw ${ctm.state.connections})`);
      });
    } finally {
      await ctm.stop();
    }
  });

  test('a planned marker already past its expectReadyBy behaves like no marker', async () => {
    const dir = markerDirFor();
    const ctm = await startFakeCtm({ failures: REFUSE_FIRST, body: '{}' });
    try {
      await withMarkerDir(dir, async () => {
        client.writeDownMarker(ctm.port, Date.now());
        markers.writePlannedMarker({ port: ctm.port, restartId: 'expired', at: Date.now() - 5 * 60 * 1000, expectReadyByMs: markers.PLANNED_MARKER_TTL_MS });
        const res = await runClient(clientArgs(ctm.port), bashPayload('git status'), {
          CTM_APPROVAL_HOOK_RESTART_WAIT_MS: FULL_WINDOW_MS,
          CTM_APPROVAL_HOOK_MARKER_DIR: dir,
        });
        assert.equal(res.code, 0);
        assert.equal(res.stdout, '');
        assert.ok(ctm.state.connections <= REFUSE_FIRST, `an expired marker must fall back to the 2 s probe (saw ${ctm.state.connections})`);
      });
    } finally {
      await ctm.stop();
    }
  });

  test('a malformed planned marker behaves like no marker', async () => {
    const dir = markerDirFor();
    const ctm = await startFakeCtm({ failures: REFUSE_FIRST, body: '{}' });
    try {
      await withMarkerDir(dir, async () => {
        client.writeDownMarker(ctm.port, Date.now());
        fs.writeFileSync(client.plannedMarkerPathFor(ctm.port), 'not json{');
        const res = await runClient(clientArgs(ctm.port), bashPayload('git status'), {
          CTM_APPROVAL_HOOK_RESTART_WAIT_MS: FULL_WINDOW_MS,
          CTM_APPROVAL_HOOK_MARKER_DIR: dir,
        });
        assert.equal(res.code, 0);
        assert.equal(res.stdout, '');
        assert.ok(ctm.state.connections <= REFUSE_FIRST, `a malformed marker must fall back to the 2 s probe (saw ${ctm.state.connections})`);
      });
    } finally {
      await ctm.stop();
    }
  });
});

describe('restartPlanned', () => {
  test('a marker whose expectReadyBy is in the future is a planned restart', async () => {
    await withMarkerDir(markerDirFor(), async () => {
      const now = Date.now();
      markers.writePlannedMarker({ port: 4991, restartId: 'r1', at: now, expectReadyByMs: 60000 });
      assert.equal(client.restartPlanned(4991, now), true);
      assert.equal(client.restartPlanned(4991, now + 59999), true);
      assert.equal(client.restartPlanned(4991, now + 60001), false, 'past expectReadyBy is not a planned restart');
    });
  });

  test('a marker past its expectReadyBy is ignored (a crashed restart cannot pin the full window)', async () => {
    await withMarkerDir(markerDirFor(), async () => {
      const at = Date.parse('2020-01-01T00:00:00.000Z');
      markers.writePlannedMarker({ port: 4992, restartId: 'r2', at, expectReadyByMs: 60000 });
      assert.equal(client.restartPlanned(4992, at + 60001), false);
    });
  });

  test('a malformed marker file is ignored', async () => {
    await withMarkerDir(markerDirFor(), async () => {
      fs.writeFileSync(client.plannedMarkerPathFor(4993), 'not json{');
      assert.equal(client.restartPlanned(4993), false);
    });
  });

  test('a marker whose expectReadyBy is missing or unparseable is ignored', async () => {
    await withMarkerDir(markerDirFor(), async () => {
      fs.writeFileSync(client.plannedMarkerPathFor(4994), JSON.stringify({ port: 4994, at: new Date().toISOString() }));
      assert.equal(client.restartPlanned(4994), false);
      fs.writeFileSync(client.plannedMarkerPathFor(4995), JSON.stringify({ expectReadyBy: 'not-a-date' }));
      assert.equal(client.restartPlanned(4995), false);
    });
  });

  test('a non-ISO expectReadyBy is ignored even when a JSON parse succeeds', async () => {
    await withMarkerDir(markerDirFor(), async () => {
      fs.writeFileSync(client.plannedMarkerPathFor(4996), JSON.stringify({ expectReadyBy: 1e18 }));
      assert.equal(client.restartPlanned(4996), false, 'a numeric expectReadyBy is not a Date.parse-able instant');
      fs.writeFileSync(client.plannedMarkerPathFor(4997), JSON.stringify({ expectReadyBy: null }));
      assert.equal(client.restartPlanned(4997), false);
    });
  });

  test('an absent marker is not a planned restart', async () => {
    await withMarkerDir(markerDirFor(), async () => {
      assert.equal(client.restartPlanned(4998), false);
    });
  });
});

describe('writePlannedMarker / clearPlannedMarker', () => {
  test('writes the documented shape to the shared path atomically (no temp sibling left behind)', async () => {
    await withMarkerDir(markerDirFor(), async () => {
      const dir = client.markerDir();
      const at = Date.parse('2026-12-05T12:00:00.000Z');
      const ok = markers.writePlannedMarker({ port: 4997, restartId: 'restart-abc', at, expectReadyByMs: 60000 });
      assert.equal(ok, true);
      const raw = JSON.parse(fs.readFileSync(markers.plannedMarkerPathFor(4997), 'utf8'));
      assert.deepEqual(raw, {
        port: 4997,
        restartId: 'restart-abc',
        at: '2026-12-05T12:00:00.000Z',
        expectReadyBy: '2026-12-05T12:01:00.000Z',
      });
      assert.deepEqual(fs.readdirSync(dir), ['ctm-restart-planned-4997.json'], 'the temp sibling is renamed away, never left behind');
    });
  });

  test('a second write replaces the first (the rename is the atomic swap)', async () => {
    await withMarkerDir(markerDirFor(), async () => {
      markers.writePlannedMarker({ port: 4997, restartId: 'first', at: Date.parse('2026-12-05T12:00:00.000Z'), expectReadyByMs: 60000 });
      markers.writePlannedMarker({ port: 4997, restartId: 'second', at: Date.parse('2026-12-05T12:00:30.000Z'), expectReadyByMs: 60000 });
      const raw = JSON.parse(fs.readFileSync(markers.plannedMarkerPathFor(4997), 'utf8'));
      assert.equal(raw.restartId, 'second');
      assert.equal(raw.at, '2026-12-05T12:00:30.000Z');
    });
  });

  test('a write failure does not throw and logs exactly one [restart] line (failure path)', async () => {
    const dir = markerDirFor();
    const blocker = path.join(dir, 'not-a-dir');
    fs.writeFileSync(blocker, 'x'); // a FILE where the marker dir's parent must be a directory -> ENOTDIR
    await withMarkerDir(path.join(blocker, 'nested'), async () => {
      const errors = [];
      const prevError = console.error;
      console.error = (...args) => { errors.push(args.join(' ')); };
      let ok;
      try {
        ok = markers.writePlannedMarker({ port: 4998, restartId: 'r' });
      } finally {
        console.error = prevError;
      }
      assert.equal(ok, false);
      assert.equal(errors.length, 1);
      assert.match(errors[0], /^\[restart\] planned marker write failed: /);
    });
  });

  test('clearPlannedMarker removes the marker, and clearing nothing is not an error', async () => {
    await withMarkerDir(markerDirFor(), async () => {
      markers.writePlannedMarker({ port: 4999, restartId: 'r' });
      assert.equal(fs.existsSync(markers.plannedMarkerPathFor(4999)), true);
      markers.clearPlannedMarker(4999);
      assert.equal(fs.existsSync(markers.plannedMarkerPathFor(4999)), false);
      assert.equal(markers.clearPlannedMarker(4999), undefined, 'ENOENT is the normal case, never a throw');
    });
  });

  test('the client reads exactly what the shared writer wrote (one path, one shape)', async () => {
    await withMarkerDir(markerDirFor(), async () => {
      markers.writePlannedMarker({ port: 5000, restartId: 'r' });
      assert.equal(fs.existsSync(client.plannedMarkerPathFor(5000)), true);
      assert.equal(client.restartPlanned(5000), true);
    });
  });
});

describe('the boot clears the planned marker at the ready milestone (boot clear)', () => {
  const BOOT_SECTION = path.join(__dirname, '..', 'server', 'parts', '60-run-boot.js');

  test('server/parts/60-run-boot.js requires the shared module and clears the marker after the ready line', () => {
    const src = fs.readFileSync(BOOT_SECTION, 'utf8');
    assert.match(src, /require\(['"]\.\.\/\.\.\/lib\/approval-hook-markers['"]\)/, 'the boot requires the shared marker module');
    const readyIdx = src.indexOf('logCtmBootLine(');
    const clearIdx = src.indexOf('clearPlannedMarker(S.PORT)');
    assert.notEqual(readyIdx, -1, 'the ready milestone (logCtmBootLine) is called at boot');
    assert.notEqual(clearIdx, -1, 'the boot must clear the planned marker (clearPlannedMarker(S.PORT))');
    assert.ok(clearIdx > readyIdx, 'the clear must follow the ready line');
    assert.equal(src.split('clearPlannedMarker(').length - 1, 1, 'exactly one clear call in the boot section');
  });
});
