const assert = require('node:assert/strict');
const { execFileSync, spawn, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const { waitFor } = require('../../../tools/wait-for');
// This tree's bin-dir NAME, probed from THIS file's tree — never from a fixture root, which has no bin dir.
const { binDirName } = require('@memda/shared/repo-root');

const root = path.join(__dirname, '..', '..', '..');
const script = fs.readFileSync(path.join(__dirname, '..', '..', '..', 'tools', 'dev.sh'), 'utf8');

function parseConfig(output) {
  return Object.fromEntries(output.trim().split('\n').map((line) => line.split('=')));
}

// Extract the ENV_FILTER_PATTERN-building block verbatim from the real
// dev.sh source so the test drives the actual script logic instead of a
// reimplementation that could silently drift from it.
function extractEnvFilterSnippet(source) {
  const start = source.indexOf('_ENV_FILTER_BASE=');
  const end = source.indexOf('\nfi\n', start) + '\nfi'.length;
  assert.ok(start >= 0 && end > start, 'could not locate ENV_FILTER_PATTERN block in tools/dev.sh');
  return source.slice(start, end);
}

// Extract the belt-and-braces `unset` block verbatim from dev.sh.
function extractUnsetSnippet(source) {
  const marker = 'if [[ "$DEV_NETWORK_MODE" == "local-only" ]]; then\n  unset ANTHROPIC_BASE_URL';
  const start = source.indexOf(marker);
  assert.ok(start >= 0, 'could not locate the belt-and-braces unset block in tools/dev.sh');
  const end = source.indexOf('\nfi\n', start) + '\nfi'.length;
  return source.slice(start, end);
}

// Extract the `else` (allowlist) branch of the network-mode block
// verbatim from dev.sh. The organisation-specific gateway hosts are no longer
// hard-coded here: the branch appends whatever the in-tree plugin host
// contributes, so the test must exercise the block (and its plugin-host
// subprocess) instead of matching a literal host string in the source.
function extractAllowlistSnippet(source) {
  const marker = 'if [[ "$DEV_NETWORK_MODE" == "local-only" ]]; then\n  export MEMDA_TELEMETRY="0"';
  const start = source.indexOf(marker);
  assert.ok(start >= 0, 'could not locate the live-network allowlist block in tools/dev.sh');
  const end = source.indexOf('\nfi\n', start) + '\nfi'.length;
  return source.slice(start, end);
}

// Extract the real `cleanup_dev` function body verbatim from dev.sh.
function extractCleanupDevSnippet(source) {
  const start = source.indexOf('cleanup_dev() {');
  const end = source.indexOf('\n}\n', start) + '\n}'.length;
  assert.ok(start >= 0 && end > start, 'could not locate cleanup_dev in tools/dev.sh');
  return source.slice(start, end);
}

// Extract the real `cleanup_processes` function body verbatim from dev.sh (the same technique the
// cleanup_dev fixture above uses): the pkill selectors this test drives are the ones the launcher
// actually runs, never a copy of them.
function extractCleanupProcessesSnippet(source) {
  const start = source.indexOf('cleanup_processes() {');
  const end = source.indexOf('\n}\n', start) + '\n}'.length;
  assert.ok(start >= 0 && end > start, 'could not locate cleanup_processes in tools/dev.sh');
  return source.slice(start, end);
}

// POSIX shell single-quoting, so a literal (a title, a whole argv line) reaches the harness
// byte for byte and nothing in it is expanded.
function shellQuote(text) {
  return `'${String(text).replace(/'/g, `'\\''`)}'`;
}

// Restart race: a new dev.sh (B) takes over a data dir while the old dev.sh (A) on the same
// dir/port is still shutting down. A's EXIT trap must not delete B's marker, B's seeded
// codex/auth.json and live DBs, nor kill B's server (cleanup kills by port).
test('dev launcher cleanup leaves a data dir alone once another dev.sh owns it', () => {
  const logDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dev-cleanup-log-'));
  const log = path.join(logDir, 'calls.log');
  const nodeStub = path.join(logDir, 'node-stub.sh');
  fs.writeFileSync(nodeStub, '#!/bin/bash\necho "node $*" >> "$LOG"\n', { mode: 0o755 });
  const devDirs = [];
  const run = (markerPidExpr) => {
    const devDir = fs.mkdtempSync('/tmp/memda-dev-test-');
    devDirs.push(devDir);
    fs.mkdirSync(path.join(devDir, 'codex'), { recursive: true });
    fs.writeFileSync(path.join(devDir, 'codex', 'auth.json'), '{}');
    fs.writeFileSync(log, '');
    const driver = `
      cleanup_processes() { echo procs >> "$LOG"; }
      ROOT=/nonexistent
      DEV_CTM_PORT=4999
      DEV_MEMDA_PORT=5000
      KEEP_DATA_ON_EXIT=0
      DEV_ACTIVE_MARKER="$DEV_DIR/.ctm-dev-active"
      printf 'pid=%s\\nport=4999\\n' ${markerPidExpr} > "$DEV_ACTIVE_MARKER"
      ${extractCleanupDevSnippet(script)}
      cleanup_dev
    `;
    const out = execFileSync('bash', ['-c', driver], {
      encoding: 'utf8',
      env: { PATH: process.env.PATH, LOG: log, NODE_BIN: nodeStub, DEV_DIR: devDir },
    });
    return { devDir, out, calls: fs.readFileSync(log, 'utf8') };
  };
  try {
    // Own marker (pid == this shell's $$): behaves as before -- cleans processes and removes the dir.
    const own = run('"$$"');
    assert.match(own.calls, /procs/);
    assert.match(own.calls, /node .*ctm-dev-cleanup\.js/);
    assert.equal(fs.existsSync(own.devDir), false, 'own data dir should be removed');

    // Marker owned by another pid: leave dir, marker, seeded auth and the port's processes alone.
    const other = run('999999');
    assert.equal(fs.existsSync(path.join(other.devDir, '.ctm-dev-active')), true, 'foreign marker must survive');
    assert.equal(fs.existsSync(path.join(other.devDir, 'codex', 'auth.json')), true, 'seeded auth.json must survive');
    assert.equal(other.calls, '', 'no process cleanup may run (it kills by port, i.e. the new owner)');
    assert.match(other.out, /now owned by dev\.sh pid=999999/);
  } finally {
    for (const d of devDirs) fs.rmSync(d, { recursive: true, force: true });
    fs.rmSync(logDir, { recursive: true, force: true });
  }
});

// the cleanup selectors are exact dev titles, never substrings.
//
// dev.sh's EXIT cleanup ran `pkill -f "memda-dev-$DEV_CTM_PORT"` — a SUBSTRING search over every
// process's whole argument list. The qualification harness was started as
// `node … --dev-dir /tmp/memda-dev-4717`, so the launcher's own cleanup signalled its harness
// (exit 143) and aborted the run before any scenario verdict. This test executes the REAL
// cleanup_processes (extracted verbatim, like the cleanup_dev fixture above) with
// NODE_BIN/lsof/pkill/kill stubbed — nothing starts, nothing is signalled — and then replays the
// EXACT argv pkill received, plus the pre-fix unanchored selectors, through the same POSIX ERE
// engine pkill itself uses (regcomp/REG_EXTENDED, reached here as bash's `=~`).
test('dev launcher cleanup signals only the exact dev process title for its own port', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-dev-cleanup-select-'));
  const stubDir = path.join(dir, 'stub-bin');
  fs.mkdirSync(stubDir);
  const pkillLog = path.join(dir, 'pkill.argv');
  const nodeLog = path.join(dir, 'node.argv');
  const selectorsFile = path.join(dir, 'selectors.txt');
  const legacyFile = path.join(dir, 'legacy-selectors.txt');
  const allSelectorsFile = path.join(dir, 'all-selectors.txt');
  const candidatesFile = path.join(dir, 'candidates.txt');
  const writeStub = (name, body) => {
    const file = path.join(stubDir, name);
    fs.writeFileSync(file, `#!/bin/bash\n${body}\n`, { mode: 0o755 });
    return file;
  };
  const nodeStub = writeStub('node', `printf '%s\\n' "$@" >> ${shellQuote(nodeLog)}`);
  writeStub('pkill', `printf '%s\\n' "$@" >> ${shellQuote(pkillLog)}`);
  writeStub('lsof', 'exit 1'); // no listener anywhere, so the port sweep has nothing to signal
  writeStub('kill', 'exit 0'); // belt-and-braces: this harness cannot signal a real process
  fs.writeFileSync(pkillLog, '');
  fs.writeFileSync(nodeLog, '');

  const titles = ['ctm-dev-4717', 'Coding Task Manager dev-4717', 'memda-dev-4717', 'Memda dev-4717'];
  // A titled node process owns a NUL-padded argv region, which renders with trailing whitespace
  // (this repo's own `ps` parsers trim that column before comparing). A selector that matched only
  // the bare title would silently stop reaching the dev servers it exists for.
  const paddedTitles = titles.map((title) => `${title}   `);
  const unrelated = [
    // The collision in shape: an unrelated process whose argv merely MENTIONS the dev
    // dir — this is the qualification harness the launcher's cleanup signalled (exit 143).
    'node /repo/.scratch/live-qualification.cjs --ctm-port 4717 --memda-port 4718 --dev-dir /tmp/memda-dev-4717',
    'bash tools/dev.sh --stop 4717 --dev-dir /tmp/memda-dev-4717',
    // A path naming the dev dir (an editor, a tail, a log read) is not a process title.
    '/tmp/memda-dev-4717',
    'tail -f /tmp/memda-dev-4717/logs/dev.log',
    // Adjacent, LONGER ports: the old substring selector matched these too.
    'ctm-dev-47170',
    'Coding Task Manager dev-47170',
    'memda-dev-47170',
    'Memda dev-47170',
    // A shorter or different port.
    'ctm-dev-471',
    'memda-dev-4718',
    // The complete title plus arguments is not the complete title.
    'memda-dev-4717 --verbose',
    'Memda dev-4717 extra',
    // The primary instances carry no dev tag and are never stopped by this launcher.
    'Coding Task Manager',
    'Memda',
    'ctm-primary',
    'memda-primary',
    // An arbitrary node argv that happens to name the title.
    'node /repo/bin/tool.js memda-dev-4717',
  ];
  // The pre-fix selectors, verbatim from dev.sh before this fix: the same strings with no anchors.
  // Replayed against the same candidates they select unrelated processes, which is exactly what the
  // anchors now prevent (and why this test would fail if they were dropped again).
  const legacySelectors = ['ctm-dev-4717', 'Coding Task Manager dev-4717', 'memda-dev-4717', 'Memda dev-4717'];
  fs.writeFileSync(candidatesFile, `${[...titles, ...paddedTitles, ...unrelated].join('\n')}\n`);
  fs.writeFileSync(legacyFile, `${legacySelectors.join('\n')}\n`);

  try {
    const driver = [
      'set -e',
      `NODE_BIN=${shellQuote(nodeStub)}`,
      `ROOT=${shellQuote(path.join(dir, 'repo-root'))}`,
      'DEV_CTM_PORT=4717',
      'DEV_MEMDA_PORT=4718',
      extractCleanupProcessesSnippet(script),
      'cleanup_processes',
      // Replay every selector pkill was handed, plus the pre-fix forms, through the same ERE engine.
      `awk 'length($0) && $0 != "-f"' < "$PKILL_LOG" > "$SELECTORS_FILE"`,
      'cat "$SELECTORS_FILE" "$LEGACY_SELECTORS_FILE" > "$ALL_SELECTORS_FILE"',
      'while IFS= read -r selector; do',
      '  while IFS= read -r candidate; do',
      '    if [[ "$candidate" =~ $selector ]]; then',
      `      printf 'MATCH\\t%s\\t%s\\n' "$selector" "$candidate"`,
      '    else',
      `      printf 'NOMATCH\\t%s\\t%s\\n' "$selector" "$candidate"`,
      '    fi',
      '  done < "$CANDIDATES_FILE"',
      'done < "$ALL_SELECTORS_FILE"',
    ].join('\n');
    const res = spawnSync('bash', ['-c', driver], {
      encoding: 'utf8',
      env: {
        PATH: `${stubDir}:${process.env.PATH}`,
        PKILL_LOG: pkillLog,
        NODE_LOG: nodeLog,
        SELECTORS_FILE: selectorsFile,
        LEGACY_SELECTORS_FILE: legacyFile,
        ALL_SELECTORS_FILE: allSelectorsFile,
        CANDIDATES_FILE: candidatesFile,
      },
    });
    assert.equal(res.status, 0, `the cleanup harness must run cleanly (stderr: ${res.stderr})`);
    assert.equal(res.stderr, '', 'the stubbed cleanup must print nothing on stderr');

    // Scope preserved: the port-scoped cleanup tool still runs first, with exactly its old argv.
    const nodeArgv = fs.readFileSync(nodeLog, 'utf8').split('\n').filter((line) => line !== '');
    assert.equal(nodeArgv[0], path.join(dir, 'repo-root', binDirName(__dirname), 'ctm-dev-cleanup.js'),
      `cleanup must still run ctm-dev-cleanup.js: ${JSON.stringify(nodeArgv)}`);
    assert.deepEqual(nodeArgv.slice(1), ['--kill', '--port', '4717', '--memda-port', '4718']);

    // The real pkill argv: exactly four `-f <selector>` calls, every selector anchored at both ends.
    const pkillLines = fs.readFileSync(pkillLog, 'utf8').split('\n').filter((line) => line !== '');
    assert.equal(pkillLines.length, 8, `expected four pkill -f calls, saw: ${JSON.stringify(pkillLines)}`);
    const selectors = pkillLines.filter((line) => line !== '-f');
    assert.equal(selectors.length, 4, 'all four dev title selectors must survive the fix');
    for (const selector of selectors) {
      assert.match(selector, /^\^.*\$$/, `selector ${selector} must be anchored at both ends`);
    }

    const matrix = new Map();
    for (const line of res.stdout.split('\n')) {
      if (line === '') continue;
      const [verdict, selector, candidate] = line.split('\t');
      assert.ok(selector !== undefined && candidate !== undefined, `unparseable matrix line: ${line}`);
      matrix.set(`${selector}\u0000${candidate}`, verdict === 'MATCH');
    }
    const selects = (selector, candidate) => {
      const key = `${selector}\u0000${candidate}`;
      assert.ok(matrix.has(key), `the harness never evaluated ${JSON.stringify(selector)} against ${JSON.stringify(candidate)}`);
      return matrix.get(key);
    };

    // 1:1 — each real dev title is selected by exactly one selector, and each selector selects
    // exactly one title, so no selector is dead and none is a wildcard.
    for (const title of titles) {
      const matching = selectors.filter((selector) => selects(selector, title));
      assert.equal(matching.length, 1, `exactly one selector must select ${title}, got ${JSON.stringify(matching)}`);
      assert.equal(selects(matching[0], `${title}   `), true, `${matching[0]} must still select its own title`);
    }
    for (const selector of selectors) {
      assert.equal(titles.filter((title) => selects(selector, title)).length, 1,
        `${selector} must select exactly one dev title`);
    }
    assert.equal(new Set(selectors.map((selector) => titles.find((title) => selects(selector, title)))).size, 4,
      'all four title forms (legacy + current, CTM + Memda) must be covered');

    // No unrelated argv, path, longer port, extra argument or primary title may be selected.
    for (const candidate of unrelated) {
      for (const selector of selectors) {
        assert.equal(selects(selector, candidate), false, `${selector} must not select ${JSON.stringify(candidate)}`);
      }
    }

    // ...and the anchors, not the port, are what fixes it: the pre-fix selectors DO select the
    // collision argv and the longer ports (this is the red state the fix removes).
    assert.equal(selects('memda-dev-4717', unrelated[0]), true,
      'the unanchored selector selected the harness argv — the exit-143 collision');
    assert.equal(selects('memda-dev-4717', 'memda-dev-47170'), true, 'the unanchored selector selected a longer port');
    assert.equal(selects('Memda dev-4717', 'Memda dev-47170'), true,
      'the unanchored Memda selector selected a longer port');
    for (const selector of legacySelectors) {
      assert.equal(unrelated.some((candidate) => selects(selector, candidate)), true,
        `the unanchored ${selector} must be shown to select an unrelated candidate`);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('dev launcher respawns the server after intentional exit 42', () => {
  assert.match(script, /if \[\[ "\$status" -eq 42 \]\]/);
  assert.match(script, /CTM requested restart; relaunching/);
});

test('dev launcher blocks primary CTM transport settings after loading credentials', () => {
  assert.match(script, /CTM_TLS_CERT\|CTM_TLS_KEY\|CTM_API_BASE_URL\|CTM_SESSION_MEMORY_API_BASE_URL/);
  assert.match(script, /CTM_SKIP_DOTENV/);
  assert.match(script, /export CTM_HOST="127\.0\.0\.1"/);
  assert.match(script, /export CTM_MANAGED_BY_LAUNCHD="0"/);
  assert.match(script, /export CTM_TLS_CERT=""/);
  assert.match(script, /export CTM_TLS_KEY=""/);
  assert.match(script, /export CTM_API_BASE_URL="http:\/\/127\.0\.0\.1:\$DEV_CTM_PORT"/);
  assert.match(script, /export CTM_SESSION_MEMORY_API_BASE_URL="http:\/\/127\.0\.0\.1:\$DEV_CTM_PORT"/);
});

test('dev launcher defaults to loopback-only egress and disables automatic network producers', () => {
  assert.match(script, /CTM_NETWORK_MODE="local-only"/);
  assert.match(script, /MEMDA_TELEMETRY="0"/);
  assert.match(script, /MEMDA_DISABLE_UPDATE_CHECKS="1"/);
  assert.match(script, /MEMDA_DISABLE_PORTKEY_SYNC="1"/);
  assert.match(script, /CTM_DISABLE_UPDATE_CHECKS="1"/);
  assert.match(script, /CTM_DISABLE_MS_TUNNEL_RECOVERY="1"/);
  assert.match(script, /external-network-guard\.js/);
});

test('dev launcher enables deferred FTS for the required soak without changing primary defaults', () => {
  assert.match(script, /export CTM_FTS_DEFERRED_INDEX="\$\{CTM_FTS_DEFERRED_INDEX:-1\}"/);
});

test('refresh snapshots every authoritative CTM database after the domain split', () => {
  assert.match(script, /sqlite-snapshot\.js" "\$PROD_CTM_DIR\/task-manager\.db"/);
  assert.match(script, /for domain_db in core telemetry/);
  assert.match(script, /"\$PROD_CTM_DIR\/\$domain_db\.db"/);
  assert.match(script, /"\$DEV_DIR\/\$domain_db\.db"/);
});

test('dev launcher chooses an isolated random port set by default', () => {
  const output = execFileSync('bash', ['tools/dev.sh', '--print-config'], {
    cwd: root,
    encoding: 'utf8',
    env: { PATH: process.env.PATH, HOME: process.env.HOME },
  });
  const config = parseConfig(output);
  const ctmPort = Number(config.DEV_CTM_PORT);

  assert.ok(ctmPort >= 4100 && ctmPort <= 4997, `unexpected CTM port ${ctmPort}`);
  assert.equal(Number(config.DEV_MEMDA_PORT), ctmPort + 1);
  assert.equal(Number(config.DEV_OAUTH_PROXY_PORT), ctmPort + 2);
  assert.equal(Number(config.DEV_NATIVE_LEAD_PORT), ctmPort + 3);
  assert.equal(config.MEMDA_DEV_DIR, `/tmp/memda-dev-${ctmPort}`);
  assert.equal(config.DEV_NETWORK_MODE, 'local-only');
  assert.notEqual(ctmPort, 4000);
  assert.notEqual(ctmPort, 3456);
});

test('dev launcher derives adjacent ports from an explicit CTM port', () => {
  const output = execFileSync('bash', ['tools/dev.sh', '--print-config'], {
    cwd: root,
    encoding: 'utf8',
    env: { PATH: process.env.PATH, HOME: process.env.HOME, DEV_CTM_PORT: '4456' },
  });
  assert.deepEqual(parseConfig(output), {
    DEV_CTM_PORT: '4456',
    DEV_MEMDA_PORT: '4457',
    DEV_OAUTH_PROXY_PORT: '4458',
    DEV_NATIVE_LEAD_PORT: '4459',
    MEMDA_DEV_DIR: '/tmp/memda-dev-4456',
    DEV_INSTANCE_TAG: 'dev-4456',
    DEV_NETWORK_MODE: 'local-only',
  });
  // The instance tag is exported by the launcher (not printed by --print-config, which exits
  // before the env block): EVERY launch path must report a dev server as dev-<port>, never as primary.
  const tagExports = script.match(/^export CTM_INSTANCE_TAG=.*$/gm) || [];
  assert.ok(tagExports.length >= 2, `expected the tag exported on both launch paths, found ${tagExports.length}`);
  // Destination design: the tag is DEV_INSTANCE_TAG, which defaults to dev-<port> and can be overridden.
  assert.match(script, /^DEV_INSTANCE_TAG="\$\{DEV_INSTANCE_TAG:-dev-\$DEV_CTM_PORT\}"$/m, 'DEV_INSTANCE_TAG defaults to dev-<port>');
  for (const line of tagExports) {
    assert.equal(line, 'export CTM_INSTANCE_TAG="$DEV_INSTANCE_TAG"');
  }
});

test('dev launcher accepts restart-test flags before print-config', () => {
  const output = execFileSync('bash', ['tools/dev.sh', '--refresh', '--no-images', '--keep-data', '--print-config'], {
    cwd: root,
    encoding: 'utf8',
    env: { PATH: process.env.PATH, HOME: process.env.HOME, DEV_CTM_PORT: '4459' },
  });
  assert.deepEqual(parseConfig(output), {
    DEV_CTM_PORT: '4459',
    DEV_MEMDA_PORT: '4460',
    DEV_OAUTH_PROXY_PORT: '4461',
    DEV_NATIVE_LEAD_PORT: '4462',
    MEMDA_DEV_DIR: '/tmp/memda-dev-4459',
    DEV_INSTANCE_TAG: 'dev-4459',
    DEV_NETWORK_MODE: 'local-only',
  });
});

test('dev launcher requires an explicit flag for bounded live-network mode', () => {
  const output = execFileSync('bash', ['tools/dev.sh', '--live-network', '--print-config'], {
    cwd: root,
    encoding: 'utf8',
    env: { PATH: process.env.PATH, HOME: process.env.HOME, DEV_CTM_PORT: '4470' },
  });
  const config = parseConfig(output);
  assert.equal(config.DEV_NETWORK_MODE, 'allowlist');
});

test('dev launcher rejects unknown options instead of accidentally reusing data', () => {
  assert.throws(() => execFileSync('bash', ['tools/dev.sh', '--not-a-real-mode'], {
    cwd: root,
    encoding: 'utf8',
    env: { PATH: process.env.PATH, HOME: process.env.HOME, DEV_CTM_PORT: '4462' },
  }), /Unknown option: --not-a-real-mode/);
});

test('dev launcher keeps the shell trap alive while node is running', () => {
  // dev.sh resolves the pinned Node ("$NODE_BIN") rather than calling `node` from PATH,
  // so a dev instance never rebuilds the shared better-sqlite3 to a mismatched ABI.
  assert.match(script, /"\$NODE_BIN" packages\/ctm\/bin\/ctm-service-entry\.js &/);
  assert.match(script, /trap cleanup_dev EXIT/);
  assert.doesNotMatch(script, /exec .*packages\/ctm\/server\.js/);
});

test('dev launcher refuses primary ports even when explicitly requested', () => {
  assert.throws(() => execFileSync('bash', ['tools/dev.sh', '--print-config'], {
    cwd: root,
    encoding: 'utf8',
    env: { PATH: process.env.PATH, HOME: process.env.HOME, DEV_CTM_PORT: '3456' },
  }), /Refusing to use primary CTM\/Memda port 3456/);

  // Memda and OAuth overrides own real listeners too, so they get the same primary refusal.
  assert.throws(() => execFileSync('bash', ['tools/dev.sh', '--print-config'], {
    cwd: root,
    encoding: 'utf8',
    env: { PATH: process.env.PATH, HOME: process.env.HOME, DEV_CTM_PORT: '4456', DEV_MEMDA_PORT: '3456' },
  }), /Refusing to use primary CTM\/Memda port 3456/);
  assert.throws(() => execFileSync('bash', ['tools/dev.sh', '--print-config'], {
    cwd: root,
    encoding: 'utf8',
    env: { PATH: process.env.PATH, HOME: process.env.HOME, DEV_CTM_PORT: '4456', DEV_OAUTH_PROXY_PORT: '3457' },
  }), /Refusing to use primary CTM\/Memda port 3457/);
});

// ---- The fourth listener (native mTLS) ------------------------------------------------
// A dev instance starts FOUR listeners: CTM (candidate), Memda (candidate+1), the OAuth
// proxy (candidate+2) and the native mTLS listener that SAME proxy child derives as its own
// HTTP port + 1 (packages/ctm/lib/model-proxy/native-lead-listener.js). These fixtures
// run the real `bash tools/dev.sh --print-config` — no service is started or contacted — and
// shadow `lsof` on PATH, so occupancy is deterministic rather than dependent on this host's
// real listeners.

// lsof stub: the first three probes of every candidate are free and the fourth (the native
// listener) is busy. Probe number 4n is the native port of the n-th candidate, so the pre-fix
// three-probe allocator accepted candidate #1 — on exactly the port it never checked.
const LSOF_FOURTH_PROBE_BUSY = `
port="\${2#:}"
count=0
[[ -f "$LSOF_PROBE_COUNT" ]] && count="$(cat "$LSOF_PROBE_COUNT")"
count=$((count + 1))
printf '%s' "$count" > "$LSOF_PROBE_COUNT"
if (( count % 4 == 0 )); then
  printf '%s busy\\n' "$port" >> "$LSOF_PROBE_LOG"
  echo 4242
else
  printf '%s free\\n' "$port" >> "$LSOF_PROBE_LOG"
fi
`;

// lsof stub: nothing listens anywhere; the probe log records exactly which ports the allocator
// checked.
const LSOF_ALL_FREE = `
port="\${2#:}"
printf '%s free\\n' "$port" >> "$LSOF_PROBE_LOG"
`;

function runPrintConfig(extraEnv = {}) {
  return execFileSync('bash', ['tools/dev.sh', '--print-config'], {
    cwd: root,
    encoding: 'utf8',
    env: { PATH: process.env.PATH, HOME: process.env.HOME, ...extraEnv },
  });
}

// Run the real launcher and return its refusal instead of throwing, so each negative case can
// assert on the message the launcher itself printed.
function refusal(extraEnv = {}) {
  try {
    runPrintConfig(extraEnv);
  } catch (err) {
    return {
      status: err.status,
      stdout: err.stdout == null ? '' : String(err.stdout),
      stderr: err.stderr == null ? '' : String(err.stderr),
    };
  }
  assert.fail('expected tools/dev.sh --print-config to refuse this port set');
}

// Install a deterministic `lsof` stub in a throwaway dir, run `fn(extraEnv, probeLog)`, and
// always remove the dir (fixture scaffolding lives under os.tmpdir()).
function withLsofStub(stubBody, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-dev-lsof-'));
  const log = path.join(dir, 'probes.log');
  fs.writeFileSync(path.join(dir, 'lsof'), `#!/bin/bash\n${stubBody}\n`, { mode: 0o755 });
  fs.writeFileSync(log, '');
  fs.writeFileSync(path.join(dir, 'probes.count'), '0');
  try {
    return fn({
      PATH: `${dir}:${process.env.PATH}`,
      LSOF_PROBE_LOG: log,
      LSOF_PROBE_COUNT: path.join(dir, 'probes.count'),
    }, log);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function probeLines(log) {
  const raw = fs.readFileSync(log, 'utf8').trim();
  return raw === '' ? [] : raw.split('\n').map((line) => line.split(' '));
}

test('dev launcher refuses a random selection whose fourth listener port is occupied', () => {
  const probes = withLsofStub(LSOF_FOURTH_PROBE_BUSY, (env, log) => {
    const res = refusal(env);
    assert.equal(res.stdout, '', 'a refused selection must not print a resolved config');
    assert.match(res.stderr, /Could not find four free dev ports in 4100-4999/);
    return probeLines(log);
  });

  assert.ok(probes.length >= 8, `expected several probed candidates, saw ${probes.length} probes`);
  assert.equal(probes.length % 4, 0, 'every candidate is probed on all four of its listener ports');
  for (let i = 0; i < probes.length; i += 4) {
    const group = probes.slice(i, i + 4);
    const ports = group.map(([port]) => Number(port));
    assert.deepEqual(group.map(([, state]) => state), ['free', 'free', 'free', 'busy']);
    assert.deepEqual(ports, [ports[0], ports[0] + 1, ports[0] + 2, ports[0] + 3]);
  }

  // Same observed probes, evaluated against the pre-fix acceptance rule: the old allocator took
  // the first candidate because its three legacy ports (CTM/Memda/OAuth) were free, while the
  // port it never probed — the proxy's native listener at +3 — is the occupied one. The real
  // (four-port) launcher above refused instead of returning that candidate.
  //
  // The rule is evaluated against the FIRST candidate's OWN probe group only. The candidates are
  // random, so a later one may well re-probe `first + 3` as one of ITS three legacy ports (it is
  // only busy by call ORDER, once per four probes) — folding the whole log into one `free` set
  // would then read that later, genuinely-free probe of a different candidate as if it cleared the
  // first candidate's native port. That is a defect in this assertion, not in the launcher.
  const ownGroup = probes.slice(0, 4);
  const first = Number(probes[0][0]);
  assert.deepEqual(ownGroup.map(([port]) => Number(port)), [first, first + 1, first + 2, first + 3],
    'the first candidate probes its own four consecutive listener ports, in order');
  const ownStates = ownGroup.map(([, state]) => state);
  assert.deepEqual(ownStates, ['free', 'free', 'free', 'busy'],
    'the first candidate is free on CTM/Memda/OAuth and busy on its native listener');
  const free = new Set(ownGroup.filter(([, state]) => state === 'free').map(([port]) => Number(port)));
  assert.ok(free.has(first) && free.has(first + 1) && free.has(first + 2),
    'the first candidate is free on CTM/Memda/OAuth — the three-probe allocator accepted it');
  assert.ok(!free.has(first + 3),
    'its native listener port is the occupied one the fourth probe finds');
});

test('dev launcher probes all four listener ports and prints the derived native port', () => {
  const { config, ports } = withLsofStub(LSOF_ALL_FREE, (env, log) => ({
    config: parseConfig(runPrintConfig(env)),
    ports: probeLines(log).map(([port]) => Number(port)),
  }));
  const ctmPort = Number(config.DEV_CTM_PORT);

  assert.ok(ctmPort >= 4100 && ctmPort <= 4997, `unexpected CTM port ${ctmPort}`);
  assert.equal(Number(config.DEV_MEMDA_PORT), ctmPort + 1);
  assert.equal(Number(config.DEV_OAUTH_PROXY_PORT), ctmPort + 2);
  // The native listener is derived as the OAuth proxy port + 1 — never a separate knob.
  assert.equal(Number(config.DEV_NATIVE_LEAD_PORT), ctmPort + 3);
  // ...and the allocator probed exactly those four ports, so the port it reports is the port it
  // proved free.
  assert.deepEqual(ports, [ctmPort, ctmPort + 1, ctmPort + 2, ctmPort + 3]);
});

test('dev launcher rejects non-integer and out-of-range explicit ports', () => {
  assert.match(refusal({ DEV_CTM_PORT: 'port' }).stderr,
    /DEV_CTM_PORT must be an integer port, got: port/);
  // Canonical spellings reach the decimal range check; these are five digits or fewer.
  assert.match(refusal({ DEV_CTM_PORT: '65536' }).stderr,
    /DEV_CTM_PORT must be a TCP port in 1-65535, got: 65536/);
  assert.match(refusal({ DEV_CTM_PORT: '99999' }).stderr,
    /DEV_CTM_PORT must be a TCP port in 1-65535, got: 99999/);
  assert.match(refusal({ DEV_CTM_PORT: '4456', DEV_MEMDA_PORT: '70000' }).stderr,
    /DEV_MEMDA_PORT must be a TCP port in 1-65535, got: 70000/);
});

test('dev launcher rejects non-canonical port spellings before any arithmetic or side effect', () => {
  // A padded spelling has no single decimal meaning to Bash arithmetic — "003456" is not 3456
  // (it is octal), "04458" is not even valid octal — and a >64-bit literal wraps or errors
  // rather than saturating. Every one of these is therefore refused LEXICALLY, before the range
  // check, the primary check, the pairwise comparison, any derivation, and before cleanup/mkdir.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-dev-refusal-'));
  const devDir = path.join(dir, 'never-created');
  const expectCanonicalRefusal = (env, name) => {
    const res = refusal({ MEMDA_DEV_DIR: devDir, ...env });
    assert.equal(res.status, 1, 'the launcher must refuse with its own exit status');
    assert.equal(res.stdout, '', 'a refused port set must not print a resolved config');
    assert.ok(res.stderr.includes(`${name} must be a canonical decimal port`),
      `expected a canonical-spelling refusal for ${name}, got: ${res.stderr.trim()}`);
    assert.equal(fs.existsSync(devDir), false,
      'validation must refuse before any data-dir side effect');
  };
  try {
    // Padded spellings of the primary port, one variable at a time, with the remaining overrides
    // canonical, distinct and safe.
    expectCanonicalRefusal(
      { DEV_CTM_PORT: '003456', DEV_MEMDA_PORT: '4457', DEV_OAUTH_PROXY_PORT: '4455' },
      'DEV_CTM_PORT');
    expectCanonicalRefusal(
      { DEV_CTM_PORT: '4456', DEV_MEMDA_PORT: '003457', DEV_OAUTH_PROXY_PORT: '4455' },
      'DEV_MEMDA_PORT');
    expectCanonicalRefusal(
      { DEV_CTM_PORT: '4456', DEV_MEMDA_PORT: '4457', DEV_OAUTH_PROXY_PORT: '003455' },
      'DEV_OAUTH_PROXY_PORT');
    // A padded non-primary spelling: no valid octal reading, so no arithmetic may decide it.
    expectCanonicalRefusal(
      { DEV_CTM_PORT: '4456', DEV_MEMDA_PORT: '4457', DEV_OAUTH_PROXY_PORT: '04458' },
      'DEV_OAUTH_PROXY_PORT');
    // Zero, in every spelling.
    expectCanonicalRefusal({ DEV_CTM_PORT: '0' }, 'DEV_CTM_PORT');
    expectCanonicalRefusal({ DEV_CTM_PORT: '0000' }, 'DEV_CTM_PORT');
    // Over-long literals: 64-bit wrap/overflow territory, refused before any arithmetic.
    expectCanonicalRefusal({ DEV_CTM_PORT: '18446744073709551617' }, 'DEV_CTM_PORT');
    expectCanonicalRefusal({ DEV_CTM_PORT: '99999999999999999999' }, 'DEV_CTM_PORT');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('dev launcher refuses an OAuth port whose derived native listener is invalid or primary', () => {
  // 65535 -> native 65536 is not a TCP port.
  const tooHigh = refusal({ DEV_CTM_PORT: '4456', DEV_OAUTH_PROXY_PORT: '65535' });
  assert.match(tooHigh.stderr, /DEV_NATIVE_LEAD_PORT/);
  assert.match(tooHigh.stderr, /must be a TCP port in 1-65535, got: 65536/);

  // 3455 -> native 3456 is the primary CTM port.
  const primary = refusal({ DEV_CTM_PORT: '4456', DEV_OAUTH_PROXY_PORT: '3455' });
  assert.match(primary.stderr, /Refusing to use primary CTM\/Memda port 3456/);
  assert.match(primary.stderr, /DEV_NATIVE_LEAD_PORT/);

  // The last valid OAuth port still works: native 65535 is a TCP port and is not primary.
  const boundary = parseConfig(runPrintConfig({
    DEV_CTM_PORT: '4456', DEV_MEMDA_PORT: '4457', DEV_OAUTH_PROXY_PORT: '65534',
  }));
  assert.equal(boundary.DEV_NATIVE_LEAD_PORT, '65535');
});

test('dev launcher refuses explicit overrides that alias the derived native listener', () => {
  // native == CTM (OAuth 4455 -> native 4456)
  assert.match(refusal({
    DEV_CTM_PORT: '4456', DEV_MEMDA_PORT: '4457', DEV_OAUTH_PROXY_PORT: '4455',
  }).stderr, /must be distinct dev ports \(both 4456\)/);

  // native == Memda (OAuth 4459 -> native 4460)
  assert.match(refusal({
    DEV_CTM_PORT: '4456', DEV_MEMDA_PORT: '4460', DEV_OAUTH_PROXY_PORT: '4459',
  }).stderr, /must be distinct dev ports \(both 4460\)/);

  // OAuth aliases CTM outright.
  assert.match(refusal({
    DEV_CTM_PORT: '4456', DEV_OAUTH_PROXY_PORT: '4456',
  }).stderr, /must be distinct dev ports \(both 4456\)/);

  // Memda aliases CTM outright.
  assert.match(refusal({
    DEV_CTM_PORT: '4456', DEV_MEMDA_PORT: '4456',
  }).stderr, /must be distinct dev ports \(both 4456\)/);
});

test('dev launcher accepts a valid custom OAuth port and derives the native port from it', () => {
  const output = runPrintConfig({
    DEV_CTM_PORT: '4456', DEV_MEMDA_PORT: '4457', DEV_OAUTH_PROXY_PORT: '4500',
  });
  assert.deepEqual(parseConfig(output), {
    DEV_CTM_PORT: '4456',
    DEV_MEMDA_PORT: '4457',
    DEV_OAUTH_PROXY_PORT: '4500',
    DEV_NATIVE_LEAD_PORT: '4501',
    MEMDA_DEV_DIR: '/tmp/memda-dev-4456',
    DEV_INSTANCE_TAG: 'dev-4456',
    DEV_NETWORK_MODE: 'local-only',
  });
});

// Dev hermeticity: --print-config exits before the .env sourcing block
// runs (see the PRINT_CONFIG branch above line ~150), so we can't observe the
// filtered environment through --print-config. Instead extract the actual
// filter snippet the script uses (base pattern + the local-only-mode branch
// that builds ENV_FILTER_PATTERN) and drive it in an isolated `bash -c`
// against a FIXTURE .env — never the real one — asserting the corp-gateway/
// credential vars are gone in local-only mode but present in live-network
// mode, and harmless vars survive both.
test('dev launcher strips corp LLM-gateway credentials from a fixture .env in local-only mode', () => {
  const fixtureDir = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'ctm-dev-env-filter-'));
  const fixtureEnv = path.join(fixtureDir, '.env');
  fs.writeFileSync(fixtureEnv, [
    'ANTHROPIC_BASE_URL=https://corp-gateway.example.com',
    'ANTHROPIC_AUTH_TOKEN=secret-token',
    'ANTHROPIC_API_KEY=sk-ant-secret',
    'ANTHROPIC_CUSTOM_HEADERS_FOO=bar',
    'OPENAI_API_KEY=sk-openai-secret',
    'SOME_SERVICE_API_KEY=sk-other-secret',
    'OWNER_NAME=Test Owner',
    'HARMLESS_FLAG=1',
    '',
  ].join('\n'));

  try {
    const driver = `
      set -e
      DEV_NETWORK_MODE="$1"
      ROOT="$2"
      ${extractEnvFilterSnippet(script)}
      if [[ -f "$ROOT/.env" ]]; then
        grep -v '^#' "$ROOT/.env" | grep -vE "$ENV_FILTER_PATTERN" | grep '='
      fi
    `;
    const localOnlyOut = execFileSync('bash', ['-c', driver, '_', 'local-only', fixtureDir], { encoding: 'utf8' });
    assert.doesNotMatch(localOnlyOut, /ANTHROPIC_BASE_URL/);
    assert.doesNotMatch(localOnlyOut, /ANTHROPIC_AUTH_TOKEN/);
    assert.doesNotMatch(localOnlyOut, /ANTHROPIC_API_KEY/);
    assert.doesNotMatch(localOnlyOut, /ANTHROPIC_CUSTOM_HEADERS_FOO/);
    assert.doesNotMatch(localOnlyOut, /OPENAI_API_KEY/);
    assert.doesNotMatch(localOnlyOut, /SOME_SERVICE_API_KEY/);
    assert.match(localOnlyOut, /OWNER_NAME=Test Owner/);
    assert.match(localOnlyOut, /HARMLESS_FLAG=1/);

    const liveNetworkOut = execFileSync('bash', ['-c', driver, '_', 'allowlist', fixtureDir], { encoding: 'utf8' });
    assert.match(liveNetworkOut, /ANTHROPIC_BASE_URL=https:\/\/corp-gateway\.example\.com/);
    assert.match(liveNetworkOut, /ANTHROPIC_AUTH_TOKEN=secret-token/);
    assert.match(liveNetworkOut, /ANTHROPIC_API_KEY=sk-ant-secret/);
    assert.match(liveNetworkOut, /OPENAI_API_KEY=sk-openai-secret/);
    assert.match(liveNetworkOut, /OWNER_NAME=Test Owner/);
  } finally {
    fs.rmSync(fixtureDir, { recursive: true, force: true });
  }
});

test('dev launcher unsets leaked corp-gateway env vars in local-only mode as belt-and-braces', () => {
  const driver = `
    set -e
    DEV_NETWORK_MODE="local-only"
    ${extractUnsetSnippet(script)}
    for v in ANTHROPIC_BASE_URL ANTHROPIC_AUTH_TOKEN ANTHROPIC_API_KEY OPENAI_API_KEY WEIRD_SERVICE_API_KEY ANTHROPIC_CUSTOM_HEADERS_X HARMLESS_FLAG; do
      if [[ -z "\${!v:-}" ]]; then echo "$v=UNSET"; else echo "$v=\${!v}"; fi
    done
  `;
  const out = execFileSync('bash', ['-c', driver], {
    encoding: 'utf8',
    env: {
      PATH: process.env.PATH,
      ANTHROPIC_BASE_URL: 'https://leaked-gateway.example.com',
      ANTHROPIC_AUTH_TOKEN: 'leaked-token',
      ANTHROPIC_API_KEY: 'leaked-key',
      OPENAI_API_KEY: 'leaked-openai-key',
      WEIRD_SERVICE_API_KEY: 'leaked-weird-key',
      ANTHROPIC_CUSTOM_HEADERS_X: 'leaked-header',
      HARMLESS_FLAG: '1',
    },
  });
  assert.match(out, /ANTHROPIC_BASE_URL=UNSET/);
  assert.match(out, /ANTHROPIC_AUTH_TOKEN=UNSET/);
  assert.match(out, /ANTHROPIC_API_KEY=UNSET/);
  assert.match(out, /OPENAI_API_KEY=UNSET/);
  assert.match(out, /WEIRD_SERVICE_API_KEY=UNSET/);
  assert.match(out, /ANTHROPIC_CUSTOM_HEADERS_X=UNSET/);
  assert.match(out, /HARMLESS_FLAG=1$/m);
});

// The --live-network allowlist is bounded: core's default names only public
// provider/dev hosts, and organisation gateway hosts come from plugins
// (shared/plugin-host api.network.addDevAllowlist, which refuses restricted hosts),
// appended only when the operator did not pin CTM_DEV_NETWORK_ALLOWLIST.
test('dev launcher live-network allowlist is bounded and takes org gateway hosts from plugins', (t) => {
  const pluginDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dev-allowlist-plugin-'));
  t.after(() => fs.rmSync(pluginDir, { recursive: true, force: true }));
  // The manifest value in package.json is required (the module export alone is not enough).
  fs.writeFileSync(path.join(pluginDir, 'package.json'),
    JSON.stringify({ name: 'dev-allowlist-fixture', version: '1.0.0', main: 'index.js', memda: { plugin: true, apiVersion: 1 } }));
  fs.writeFileSync(path.join(pluginDir, 'index.js'), `module.exports = {
    id: 'dev-allowlist-fixture', apiVersion: 1, activate(api) {
      api.network.addRestrictedHosts(['blocked-egress.example.test']);
      api.network.addDevAllowlist(['gateway.example.test']);
    }
  };\n`);
  fs.writeFileSync(path.join(pluginDir, 'config.json'), '{}');
  const pluginEnv = {
    PATH: process.env.PATH, HOME: process.env.HOME,
    MEMDA_PLUGINS: pluginDir,
    MEMDA_PLUGINS_CONFIG: path.join(pluginDir, 'config.json'),
  };
  const output = execFileSync('bash', ['tools/dev.sh', '--live-network', '--print-config'], {
    cwd: root,
    encoding: 'utf8',
    env: { PATH: process.env.PATH, HOME: process.env.HOME, DEV_CTM_PORT: '4471' },
  });
  assert.equal(parseConfig(output).DEV_NETWORK_MODE, 'allowlist');

  // --print-config exits before the allowlist is assembled, so drive the real
  // assembly block (extracted verbatim, like the env-filter snippets above) and
  // read the value it exports. The block shells out to the plugin host, so this
  // checks behaviour rather than matching a literal host string in dev.sh.
  const driver = `
    set -e
    DEV_NETWORK_MODE="allowlist"
    ROOT="$1"
    ${extractAllowlistSnippet(script)}
    echo "CTM_NETWORK_ALLOWLIST=$CTM_NETWORK_ALLOWLIST"
  `;
  const assembled = parseConfig(execFileSync('bash', ['-c', driver, '_', root], {
    encoding: 'utf8',
    env: pluginEnv,
  })).CTM_NETWORK_ALLOWLIST;
  const assembledHosts = assembled.split(',');
  assert.ok(assembledHosts.includes('gateway.example.test'), 'the fixture plugin gateway must be appended');
  assert.doesNotMatch(assembled, /blocked-egress/);
});

test('sqlite-snapshot completes while another process keeps writing the source (no endless backup restart)', async (t) => {
  // A --refresh snapshot of the live task-manager.db ran for over an hour at a fixed
  // size. SQLite's online backup restarts from page 1 whenever another connection writes the
  // source, and the default 100-page steps never outran the live writer (302 restarts in 60 s).
  // Before the fix this test never finishes (the writer runs until teardown).
  const os = require('node:os');
  const { spawn } = require('node:child_process');
  const Database = require('better-sqlite3');
  const { sqliteBackup } = require('../../../tools/sqlite-snapshot');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sqlite-snapshot-live-writer-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const src = path.join(dir, 'src.db');
  const dest = path.join(dir, 'dest.db');
  const seed = new Database(src);
  seed.pragma('journal_mode = WAL');
  seed.exec('CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT)');
  const insert = seed.prepare('INSERT INTO t (v) VALUES (?)');
  seed.transaction(() => { for (let i = 0; i < 200000; i += 1) insert.run('x'.repeat(200)); })();
  seed.close();

  // A separate process writes the source continuously (one row per millisecond) until killed.
  const writerSource = `const D=require(${JSON.stringify(require.resolve('better-sqlite3'))});`
    + `const db=new D(${JSON.stringify(src)});const ins=db.prepare("INSERT INTO t (v) VALUES ('live')");`
    + 'const s=new Int32Array(new SharedArrayBuffer(4));process.stdout.write("ready\\n");'
    + 'for(;;){ins.run();Atomics.wait(s,0,0,1);}';
  const writer = spawn(process.execPath, ['-e', writerSource], { stdio: ['ignore', 'pipe', 'inherit'] });
  t.after(() => writer.kill('SIGKILL'));
  await new Promise((resolve, reject) => {
    writer.stdout.once('data', resolve);
    writer.once('exit', (code) => reject(new Error(`writer exited early (${code})`)));
  });

  await sqliteBackup(src, dest);
  assert.equal(writer.exitCode, null, 'the writer was still writing when the snapshot finished');
  const snap = new Database(dest, { readonly: true });
  t.after(() => snap.close());
  assert.ok(snap.prepare('SELECT COUNT(*) AS n FROM t').get().n >= 200000);
});

// ---- `dev.sh --stop` + `--sandbox-home` + the orphan guard -----------------------------------
//
// Why these exist:
// agents stopped dev instances by killing only the port listeners, so a session-host pool
// survived as ppid 1 holding its PTYs — a real `claude` and its `gh auth login --web` grandchild.
// `--stop` is the supported replacement, and `--sandbox-home` is the supported way to run the real
// claude CLI without hand-rolling a sandbox HOME.
//
// NOTHING here starts a dev server and nothing here runs `--sandbox-home` for real (that would run
// the real claude preflight). The `--stop` runs below exit inside the stop block, long before the
// launcher picks a port, makes a data dir, prunes /tmp or starts anything.

// `--stop` reaches exactly one port-based detector — ctm-dev-cleanup.js's `lsof -tiTCP:<port>`
// (findExecutable tries a bare `lsof` first, so PATH decides). Stub it to "no listener" so a test
// can never kill a real dev instance a sibling agent is running on the port this file happens to
// use; the port-kill path is not what these tests assert.
function makeLsofStubDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-dev-stop-stub-'));
  fs.writeFileSync(
    path.join(dir, 'lsof'),
    '#!/bin/bash\nif [ "$1" = "-v" ]; then echo "stub lsof"; exit 0; fi\nexit 1\n',
    { mode: 0o755 },
  );
  return dir;
}

const DEV_SH_PATH = `${process.env.PATH}:/usr/bin:/bin:/usr/sbin:/sbin`;

// bash -x: the trace on stderr is how "signals nothing" is proven — xtrace prints a command only
// as it is executed, so a missing `kill -…` line means no process was signalled.
function runDev(args, extraEnv = {}) {
  return spawnSync('bash', args, {
    cwd: root,
    encoding: 'utf8',
    env: { PATH: DEV_SH_PATH, HOME: process.env.HOME, ...extraEnv },
  });
}

function pidIsAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // ESRCH = no such process; anything else (EPERM) means a process is still there.
    return error?.code !== 'ESRCH';
  }
}

test('dev launcher exports CTM_EXIT_IF_ORPHANED=1 so a dev server never outlives its launcher', () => {
  // server.js honours this only for CTM_EXIT_IF_ORPHANED === '1' (never for the primary, which has
  // PPID 1 from birth). It must be set in BOTH export blocks: the early one, and the reassert
  // block after the production .env is sourced (a user .env must not be able to unset it).
  const occurrences = script.match(/^export CTM_EXIT_IF_ORPHANED=1$/gm) || [];
  assert.equal(occurrences.length, 2, 'both the initial and the reassert export block must set it');
});

test('dev launcher documents --stop and --sandbox-home and wires the preflight', () => {
  const help = runDev(['tools/dev.sh', '--help']);
  assert.equal(help.status, 0, `--help must exit 0 (stderr: ${help.stderr})`);
  assert.match(help.stdout, /--stop PORT/);
  assert.match(help.stdout, /--sandbox-home DIR/);

  // The preflight invocation is the exact spawn dev.sh performs before it starts the server under
  // a sandbox HOME: the real CLI's own auth status, never an interactive login.
  assert.match(
    script,
    /HOME="\$SANDBOX_HOME" "\$NODE_BIN" "\$ROOT\/tools\/sandbox-cli\.js" run --home "\$SANDBOX_HOME" --require-claude-auth -- \/usr\/bin\/true/,
  );
  assert.match(script, /--sandbox-home refused: claude is not logged in under \$SANDBOX_HOME \(sandbox-cli preflight exit /);
  assert.match(script, /dev\.sh never starts a login/);
  // The sandbox home is prepared without copying a credential, and the four provider/config
  // overrides are dropped for that run.
  assert.match(script, /ln -s "\$REAL_HOME\/Library\/Keychains" "\$SANDBOX_HOME\/Library\/Keychains"/);
  assert.match(script, /\{"tui":"fullscreen"\}/);
  assert.match(script, /hasTrustDialogAccepted = true/);
  assert.match(script, /unset ANTHROPIC_BASE_URL CLAUDE_CODE_CLIENT_CERT CLAUDE_CODE_CLIENT_KEY CLAUDE_CONFIG_DIR/);
  // Never an interactive login, in any code path.
  assert.doesNotMatch(script, /claude auth login/);
});

// Extract the `--sandbox-home` PREPARATION block verbatim (everything ahead of the preflight line),
// so this test drives the real shell + JSON dev.sh ships instead of a reimplementation of it. The
// preflight itself is deliberately NOT run here: it would run the real claude CLI.
function extractSandboxHomePrep(source) {
  const start = source.indexOf('if [[ -n "$SANDBOX_HOME" ]]; then');
  const end = source.indexOf('  # preflight: run the real CLI');
  assert.ok(start >= 0 && end > start, 'could not locate the --sandbox-home preparation block in tools/dev.sh');
  return source.slice(start, end);
}

test('dev launcher --sandbox-home prepares an isolated HOME without copying a credential', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-dev-sandbox-home-'));
  const realHome = path.join(tmp, 'real-home');
  const sandboxHome = path.join(tmp, 'sandbox-home');
  fs.mkdirSync(path.join(realHome, 'Library', 'Keychains'), { recursive: true }); // ctm-allow credential-dir-fixture: the test proves the sandbox HOME links the real Keychains dir, so the name is its subject
  try {
    const driver = [
      'set -e',
      `REAL_HOME=${JSON.stringify(realHome)}`,
      `SANDBOX_HOME=${JSON.stringify(sandboxHome)}`,
      `NODE_BIN=${JSON.stringify(process.execPath)}`,
      'ROOT=/repo/root',
      extractSandboxHomePrep(script),
      'fi',
      '',
    ].join('\n');
    const env = { PATH: DEV_SH_PATH, HOME: realHome };
    const res = spawnSync('bash', ['-c', driver], { encoding: 'utf8', env });
    assert.equal(res.status, 0, `the preparation must succeed (stderr: ${res.stderr})`);

    assert.deepEqual(
      JSON.parse(fs.readFileSync(path.join(sandboxHome, '.claude', 'settings.json'), 'utf8')),
      { tui: 'fullscreen' },
    );
    // Trust + onboarding are what keep a real CLI run from stopping at a prompt in this repo.
    const claudeJson = JSON.parse(fs.readFileSync(path.join(sandboxHome, '.claude.json'), 'utf8'));
    assert.equal(claudeJson.hasCompletedOnboarding, true);
    assert.equal(claudeJson.projects['/repo/root'].hasTrustDialogAccepted, true);

    // The login keychain is LINKED, never copied: the sandbox answers with the existing login.
    const keychains = path.join(sandboxHome, 'Library', 'Keychains');
    assert.equal(fs.lstatSync(keychains).isSymbolicLink(), true, 'Library/Keychains must be a symlink');
    assert.equal(fs.realpathSync(keychains), fs.realpathSync(path.join(realHome, 'Library', 'Keychains')));
    // Nothing else was created, so nothing credential-shaped was copied in.
    assert.deepEqual(fs.readdirSync(sandboxHome).sort(), ['.claude', '.claude.json', 'Library']);

    // Idempotent: a second run over an existing sandbox home keeps what is there.
    const second = spawnSync('bash', ['-c', driver], { encoding: 'utf8', env });
    assert.equal(second.status, 0, `a second preparation must succeed (stderr: ${second.stderr})`);
    assert.equal(JSON.parse(fs.readFileSync(path.join(sandboxHome, '.claude.json'), 'utf8')).projects['/repo/root'].hasTrustDialogAccepted, true);

    // Third run, over a DANGLING link. Remove only the tmp fixture's own real Keychains dir, so the
    // sandbox home's link survives with a target that no longer exists. `-e` follows the link and
    // therefore reports the path absent, so a guard written as `[[ ! -e … ]]` alone re-runs `ln -s`
    // and fails EEXIST — the observed repeated `--sandbox-home` failure, where the launcher exits 1
    // before the daemon with `ln: failed to create …/Library/Keychains: File exists`. An existing
    // link (live or dangling) must be preserved as-is, and still with no credential copied.
    const linkTarget = path.join(realHome, 'Library', 'Keychains');
    fs.rmSync(linkTarget, { recursive: true, force: true });
    assert.equal(fs.existsSync(linkTarget), false, 'precondition: the real Keychains target is gone');
    assert.equal(fs.lstatSync(keychains).isSymbolicLink(), true, 'precondition: the sandbox link survives its target');
    assert.equal(fs.existsSync(keychains), false, 'precondition: -e follows the link, so a dangling link reads as absent');

    const third = spawnSync('bash', ['-c', driver], { encoding: 'utf8', env });
    assert.equal(third.status, 0, `preparing over a dangling link must succeed (stderr: ${third.stderr})`);
    assert.equal(fs.lstatSync(keychains).isSymbolicLink(), true, 'the existing link is preserved, not replaced');
    assert.equal(fs.readlinkSync(keychains), linkTarget, 'the preserved link still points at the real Keychains');
    // Still LINKED, never copied: the sandbox home gained nothing but the link it already had.
    assert.deepEqual(fs.readdirSync(sandboxHome).sort(), ['.claude', '.claude.json', 'Library']);
    assert.deepEqual(fs.readdirSync(path.join(sandboxHome, 'Library')), ['Keychains']);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('dev launcher refuses to stop the primary ports before any process work', () => {
  const stubDir = makeLsofStubDir();
  const devDir = path.join(os.tmpdir(), `ctm-dev-stop-never-${process.pid}`);
  try {
    for (const port of ['3456', '3457']) {
      const res = runDev(['-x', 'tools/dev.sh', '--stop', port], {
        PATH: `${stubDir}:${DEV_SH_PATH}`,
        MEMDA_DEV_DIR: devDir,
      });
      assert.equal(res.status, 2, `--stop ${port} must exit 2, not run (stderr: ${res.stderr})`);
      assert.match(res.stderr, new RegExp(`Refusing --stop ${port}: the primary CTM/Memda`));
      assert.match(res.stderr, /never stopped/);
      assert.doesNotMatch(res.stderr, /^\++\s*kill\b/m, 'the refusal must happen before anything is signalled');
      assert.equal(res.stdout, '', 'a refusal prints nothing on stdout');
      assert.equal(fs.existsSync(devDir), false, 'the refusal happens before any dev-dir side effect');
    }
  } finally {
    fs.rmSync(stubDir, { recursive: true, force: true });
  }
});

test('dev launcher --stop on a port with no instance exits 0 and signals nothing', () => {
  const stubDir = makeLsofStubDir();
  const devDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-dev-stop-idle-'));
  try {
    const res = runDev(['-x', 'tools/dev.sh', '--stop', '4999'], {
      PATH: `${stubDir}:${DEV_SH_PATH}`,
      MEMDA_DEV_DIR: devDir,
    });
    assert.equal(res.status, 0, `--stop on an idle port must exit 0 (stderr: ${res.stderr})`);
    assert.match(res.stdout, /Stopping dev instance on :4999 \(/);
    assert.match(res.stdout, /stopped; no process with CTM_DATA_DIR=/);
    // xtrace prints a command only as it is EXECUTED, so `+ kill <pid>` on stderr means the
    // launcher signalled something. (`--kill` inside ctm-dev-cleanup.js's own argv is not a
    // shell signal; that tool only ever sees the stubbed lsof, i.e. no port and no dev dir.)
    assert.doesNotMatch(res.stderr, /^\++\s*kill\b/m, 'nothing may be signalled when nothing matches');
  } finally {
    fs.rmSync(stubDir, { recursive: true, force: true });
    fs.rmSync(devDir, { recursive: true, force: true });
  }
});

test('dev launcher --stop sweeps a process whose environment names the dev data dir', async (t) => {
  // The orphan: a session-host pool (a node process) that outlived its launcher and kept
  // its PTYs. It is found by `ps -E`, which appends each process's environment to its command line,
  // so a process started with CTM_DATA_DIR=<dev dir> is exactly what the sweep must reach.
  const stubDir = makeLsofStubDir();
  const devDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-dev-stop-sweep-'));
  // Ignores SIGTERM, so this exercises BOTH steps: the sweep's SIGTERM and the SIGKILL that follows
  // when the process is still alive 2 s later.
  const host = spawn(process.execPath, ['-e', 'process.on("SIGTERM", () => {}); setInterval(() => {}, 1000);'], {
    env: { ...process.env, CTM_DATA_DIR: devDir },
    stdio: 'ignore',
  });
  t.after(async () => {
    try { host.kill('SIGKILL'); } catch { /* expected: the launcher's sweep already killed it */ }
    await waitFor(() => !pidIsAlive(host.pid), { label: 'fixture dev host to be reaped' }).catch(() => {
      /* expected: the fixture host is already gone (the launcher's sweep reaped it) -- this wait only bounds teardown */
    });
    fs.rmSync(devDir, { recursive: true, force: true });
    fs.rmSync(stubDir, { recursive: true, force: true });
  });

  await waitFor(() => pidIsAlive(host.pid), { label: 'fixture dev host to start' });

  const res = runDev(['tools/dev.sh', '--stop', '4999'], {
    PATH: `${stubDir}:${DEV_SH_PATH}`,
    MEMDA_DEV_DIR: devDir,
  });
  assert.equal(res.status, 0, `--stop must report a clean stop (stderr: ${res.stderr})`);
  assert.match(res.stdout, new RegExp(`SIGTERM leftover dev process pid=${host.pid} \\(`));
  assert.match(res.stdout, new RegExp(`SIGKILL dev process pid=${host.pid} \\(did not exit on SIGTERM\\)`));

  await waitFor(() => !pidIsAlive(host.pid), { label: 'swept dev host to be gone' });
  assert.equal(pidIsAlive(host.pid), false, 'the swept process must not outlive the stop');
});
