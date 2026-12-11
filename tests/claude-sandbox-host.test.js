'use strict';

// Tests for tools/claude-sandbox-host.sh and its
// sources under the CTM project's lib/host-sandbox/.
//
// Nothing here touches /etc, /usr, /sys, /proc or the real sudo: every
// privileged command goes through a stub `sudo` that logs its argv in a temp
// fixture and then performs the effect (stripping `-o root -g root`, which a
// non-root test cannot honour). The AppArmor parser and the journal reader are
// stubbed the same way. Fixtures live under os.tmpdir() (no
// in-tree writes).

const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { after, test } = require('node:test');

const REPO_ROOT = path.resolve(__dirname, '..');
const { projectDirs } = require('../tools/lib-repo-layout.js');
const { binScript, resolveAgentDir } = require('../packages/shared/repo-root.js');
const CTM_ROOT = path.join(REPO_ROOT, projectDirs(REPO_ROOT).ctm);
const SCRIPT = binScript('claude-sandbox-host.sh', __dirname);
const SOURCE_DIR = path.join(CTM_ROOT, 'lib', 'host-sandbox');
const PROFILE_SRC = path.join(SOURCE_DIR, 'ctm-claude-sandbox.apparmor');
const LAUNCHER_SRC = path.join(SOURCE_DIR, 'ctm-claude-sandbox-bwrap.sh');
const STOCK_SRC = path.join(SOURCE_DIR, 'stock-bwrap-userns-restrict.txt');

const PROFILE_NAMES = [
  'ctm-claude-sandbox-launcher',
  'ctm-claude-sandbox-bwrap',
  'ctm-claude-sandbox-child',
];

// The script's two review-shell helper constants are pinned here as literals: the script must define
// exactly these values, so changing one is a deliberate edit that has to be made on both sides (the
// same shape as the V2_EXPECTED_LABEL pin below).
const REVIEW_SHELL_HELPER_BWRAP_ARGS = [
  '--ro-bind', '/', '/', '--dev', '/dev', '--unshare-pid', '--unshare-user', '--cap-drop', 'ALL',
  '--proc', '/proc', '--unshare-net', '--die-with-parent', '--',
];
const REVIEW_SHELL_HELPER_ASSERT = 'unshare -U true 2>/dev/null && exit 3; [ "$(cat /proc/sys/user/max_user_namespaces)" = 0 ] || exit 4; exit 0';

const tempDirs = [];

function makeTempDir(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function writeStub(dir, name, body) {
  const file = path.join(dir, name);
  fs.writeFileSync(file, `#!/usr/bin/env bash\nset -u\n${body}\n`);
  fs.chmodSync(file, 0o755);
  return file;
}

function sha256(file) {
  const r = spawnSync('sha256sum', [file], { encoding: 'utf8' });
  assert.equal(r.status, 0, `sha256sum ${file}: ${r.stderr}`);
  return r.stdout.split(/\s+/)[0];
}

// A stub `sudo`: logs the argv, then runs the command, dropping `-o root -g root`
// from an `install` call so a non-root test can still create the files.
function sudoStubBody() {
  return [
    'printf \'%s\\n\' "$*" >> "$CTM_TEST_SUDO_LOG"',
    'if [ "${1:-}" = install ]; then',
    '  args=(install)',
    '  shift',
    '  skip=0',
    '  for a in "$@"; do',
    '    if [ "$skip" = 1 ]; then skip=0; continue; fi',
    '    case "$a" in',
    '      -o|-g) skip=1 ;;',
    '      *) args+=("$a") ;;',
    '    esac',
    '  done',
    '  exec "${args[@]}"',
    'fi',
    'exec "$@"',
  ].join('\n');
}

// A stub `apparmor_parser`: it records every call, answers the `-Q` compile probe
// with $PARSER_Q_RC, prints $CTM_TEST_CACHE_DIR on `--print-cache-dir`, appends the
// three names on `-r` (failing when $PARSER_R_FAIL=1) and — like `-W` — writes the
// compiled cache entry under $CTM_TEST_CACHE_DIR, and drops the names on `-R`.
function parserStubBody() {
  return [
    'printf \'%s\\n\' "$*" >> "$CTM_TEST_PARSER_LOG"',
    'mode=""',
    'for a in "$@"; do',
    '  case "$a" in',
    '    -Q) mode=Q ;;',
    '    -r) mode=r ;;',
    '    -R) mode=R ;;',
    '    --print-cache-dir) mode=printcache ;;',
    '  esac',
    'done',
    'case "$mode" in',
    '  Q) exit "${PARSER_Q_RC:-0}" ;;',
    '  printcache) printf \'%s\\n\' "$CTM_TEST_CACHE_DIR"; exit 0 ;;',
    '  r)',
    '    [ "${PARSER_R_FAIL:-0}" = 1 ] && exit 1',
    '    for n in ctm-claude-sandbox-launcher ctm-claude-sandbox-bwrap ctm-claude-sandbox-child; do',
    '      grep -qx "$n" "$AA_PROFILES" || printf \'%s\\n\' "$n" >> "$AA_PROFILES"',
    '    done',
    '    if [ -n "${CTM_TEST_CACHE_DIR:-}" ]; then',
    '      mkdir -p "$CTM_TEST_CACHE_DIR"',
    '      : > "$CTM_TEST_CACHE_DIR/ctm-claude-sandbox"',
    '    fi',
    '    exit 0',
    '    ;;',
    '  R)',
    '    grep -vE \'^ctm-claude-sandbox-(launcher|bwrap|child)$\' "$AA_PROFILES" > "$AA_PROFILES.tmp" || true',
    '    mv "$AA_PROFILES.tmp" "$AA_PROFILES"',
    '    exit 0',
    '    ;;',
    'esac',
    'exit 0',
  ].join('\n');
}

function makeFixture() {
  const root = makeTempDir('ctm-sandbox-host-');
  const profileDir = path.join(root, 'apparmor.d');
  const libexec = path.join(root, 'libexec', 'ctm-claude-sandbox');
  const procSys = path.join(root, 'proc', 'sys');
  const aaFs = path.join(root, 'apparmor');
  const stubDir = path.join(root, 'stubs');

  fs.mkdirSync(path.join(profileDir, 'abi'), { recursive: true });
  fs.mkdirSync(path.join(procSys, 'kernel'), { recursive: true });
  fs.mkdirSync(aaFs, { recursive: true });
  fs.mkdirSync(stubDir, { recursive: true });

 // Stock profiles: install must never touch these (sha256 pinned below).
  fs.writeFileSync(path.join(profileDir, 'bwrap-userns-restrict'), 'STOCK-BWRAP\n');
  fs.writeFileSync(path.join(profileDir, 'unprivileged_userns'), 'STOCK-UNPRIV\n');
  fs.writeFileSync(path.join(profileDir, 'abi', '4.0'), '');
  fs.writeFileSync(path.join(aaFs, 'profiles'), '');
  fs.writeFileSync(path.join(procSys, 'kernel', 'apparmor_restrict_unprivileged_userns'), '1\n');
  fs.writeFileSync(path.join(procSys, 'kernel', 'apparmor_restrict_unprivileged_unconfined'), '0\n');
  fs.writeFileSync(path.join(procSys, 'kernel', 'unprivileged_userns_clone'), '1\n');

  const fakeBwrap = writeStub(stubDir, 'bwrap-real', 'exit 0');
  const sudoStub = writeStub(stubDir, 'sudo', sudoStubBody());
  const parserStub = writeStub(stubDir, 'apparmor_parser', parserStubBody());
  const sudoLog = path.join(root, 'sudo.log');
  const parserLog = path.join(root, 'parser.log');
  const aaProfiles = path.join(aaFs, 'profiles');
 // `$PARSER --print-cache-dir` prints the per-hash dir; the script's cache root
 // is its parent, and `-r -W` writes <cacheDir>/ctm-claude-sandbox.
  const cacheDir = path.join(root, 'cache', 'abc123.0');
  const cacheEntry = path.join(cacheDir, 'ctm-claude-sandbox');

  const env = {
    CTM_SANDBOX_HOST_SUDO: sudoStub,
    CTM_SANDBOX_HOST_PROFILE_DIR: profileDir,
    CTM_SANDBOX_HOST_LIBEXEC: libexec,
    CTM_SANDBOX_HOST_PARSER: parserStub,
    CTM_SANDBOX_HOST_JOURNAL: 'true',
    CTM_SANDBOX_HOST_PROC_SYS: procSys,
    CTM_SANDBOX_HOST_AA_FS: aaFs,
    CTM_SANDBOX_HOST_BWRAP: fakeBwrap,
    CTM_TEST_SUDO_LOG: sudoLog,
    CTM_TEST_PARSER_LOG: parserLog,
    CTM_TEST_CACHE_DIR: cacheDir,
    AA_PROFILES: aaProfiles,
  };

  return {
    root,
    profileDir,
    libexec,
    procSys,
    aaFs,
    stubDir,
    fakeBwrap,
    sudoStub,
    parserStub,
    sudoLog,
    parserLog,
    aaProfiles,
    cacheDir,
    cacheEntry,
    env,
    profileInstalled: path.join(profileDir, 'ctm-claude-sandbox'),
    launcherInstalled: `${libexec}/bin/bwrap`,
  };
}

function runScript(args, env, extraEnv = {}) {
  return spawnSync('bash', [SCRIPT, ...args], {
    encoding: 'utf8',
    env: { ...process.env, ...env, ...extraEnv },
  });
}

function readSudoLog(fx) {
  if (!fs.existsSync(fx.sudoLog)) return [];
  return fs.readFileSync(fx.sudoLog, 'utf8').trim().split('\n').filter(Boolean);
}

function readParserLog(fx) {
  if (!fs.existsSync(fx.parserLog)) return [];
  return fs.readFileSync(fx.parserLog, 'utf8').trim().split('\n').filter(Boolean);
}

// Installs into the fixture, then replaces the installed launcher with a stub that
// exits 0 — the shape V-2/V-3 see on a fixed host, without ever running real bwrap.
function installWithStubLauncher(fx, extraEnv = {}) {
  const inst = runScript(['install'], fx.env, extraEnv);
  assert.equal(inst.status, 0, inst.stderr);
  fs.writeFileSync(fx.launcherInstalled, '#!/bin/sh\nexit 0\n');
  fs.chmodSync(fx.launcherInstalled, 0o755);
}

after(() => {
  for (const dir of tempDirs) fs.rmSync(dir, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------
// dry-run / install / idempotent / uninstall against a fixture root
// ---------------------------------------------------------------------------

test('install and uninstall against a stubbed fixture root', () => {
  const fx = makeFixture();
  const stockBwrapSha = sha256(path.join(fx.profileDir, 'bwrap-userns-restrict'));
  const stockUnprivSha = sha256(path.join(fx.profileDir, 'unprivileged_userns'));

  const before = runScript(['status', '--json'], fx.env);
  assert.equal(before.status, 0, before.stderr);
  const beforeObj = JSON.parse(before.stdout);
  assert.equal(beforeObj.state, 'absent');
  assert.equal(beforeObj.sysctl.apparmor_restrict_unprivileged_userns, 1);
  assert.equal(beforeObj.sysctl.apparmor_restrict_unprivileged_unconfined, 0);
  assert.equal(beforeObj.sysctl.unprivileged_userns_clone, 1);
  assert.equal(beforeObj.profiles['ctm-claude-sandbox-launcher'], false);
  assert.deepEqual(beforeObj.cache_entries, [], 'a clean fixture has no cache entries');

 // status reads the cache root through sudo, so start the sudo log clean.
  fs.rmSync(fx.sudoLog, { force: true });

 // dry-run: prints the commands, runs no sudo, writes nothing.
  const dry = runScript(['install', '--dry-run'], fx.env);
  assert.equal(dry.status, 0, dry.stderr);
  assert.match(dry.stdout, /DRY-RUN: .*install -d -o root -g root -m 0755/);
  assert.ok(!fs.existsSync(fx.sudoLog), 'dry-run ran sudo');
  assert.ok(!fs.existsSync(fx.profileInstalled), 'dry-run wrote the profile');
  assert.ok(!fs.existsSync(fx.launcherInstalled), 'dry-run wrote the launcher');

 // install: exactly the expected sudo argv list.
  const inst = runScript(['install'], fx.env);
  assert.equal(inst.status, 0, inst.stderr);
  assert.deepEqual(readSudoLog(fx), [
    `install -d -o root -g root -m 0755 ${fx.libexec}/bin`,
    `install -o root -g root -m 0755 ${LAUNCHER_SRC} ${fx.launcherInstalled}`,
    `install -o root -g root -m 0644 ${PROFILE_SRC} ${fx.profileInstalled}`,
    `${fx.parserStub} -r -W ${fx.profileInstalled}`,
  ]);
  assert.equal(sha256(fx.profileInstalled), sha256(PROFILE_SRC));
  assert.equal(sha256(fx.launcherInstalled), sha256(LAUNCHER_SRC));

 // the -W cache entry is written, and status reports it.
  assert.ok(fs.existsSync(fx.cacheEntry), 'install did not write the cache entry');
  const installed = runScript(['status', '--json'], fx.env);
  assert.equal(installed.status, 0, installed.stderr);
  assert.deepEqual(JSON.parse(installed.stdout).cache_entries, [fx.cacheEntry]);

 // install must never touch the stock profiles.
  assert.equal(sha256(path.join(fx.profileDir, 'bwrap-userns-restrict')), stockBwrapSha);
  assert.equal(sha256(path.join(fx.profileDir, 'unprivileged_userns')), stockUnprivSha);

 // second install: "already installed", no sudo.
  fs.rmSync(fx.sudoLog, { force: true });
  const inst2 = runScript(['install'], fx.env);
  assert.equal(inst2.status, 0, inst2.stderr);
  assert.match(inst2.stdout, /already installed/);
  assert.deepEqual(readSudoLog(fx), [], 'second install ran sudo');

 // uninstall: the parser is asked to unload the three loaded profiles, and
 // status --json equals the pre-install record, minus generated_at.
  const un = runScript(['uninstall'], fx.env);
  assert.equal(un.status, 0, un.stderr);
  assert.ok(!fs.existsSync(fx.profileInstalled));
  assert.ok(!fs.existsSync(fx.launcherInstalled));
  assert.ok(!fs.existsSync(fx.cacheEntry), 'uninstall left the cache entry behind');
  assert.ok(
    readParserLog(fx).some((l) => l.startsWith('-R ')),
    'uninstall did not unload the profiles',
  );
  const afterRec = runScript(['status', '--json'], fx.env);
  assert.equal(afterRec.status, 0, afterRec.stderr);
  const afterObj = JSON.parse(afterRec.stdout);
  delete beforeObj.generated_at;
  delete afterObj.generated_at;
  assert.deepEqual(afterObj, beforeObj);
  assert.equal(sha256(path.join(fx.profileDir, 'bwrap-userns-restrict')), stockBwrapSha);
  assert.equal(sha256(path.join(fx.profileDir, 'unprivileged_userns')), stockUnprivSha);

 // uninstall twice is a no-op: it may READ the cache root, but must run no
 // mutating privileged command.
  fs.rmSync(fx.sudoLog, { force: true });
  const un2 = runScript(['uninstall'], fx.env);
  assert.equal(un2.status, 0, un2.stderr);
  assert.match(un2.stdout, /already uninstalled/);
  const mutating = readSudoLog(fx).filter(
    (l) => /^(rm|install|rmdir)\b/.test(l) || /apparmor_parser -(r|R)\b/.test(l),
  );
  assert.deepEqual(mutating, [], 'second uninstall ran a mutating sudo command');
});

// uninstall must tolerate the two partial states: it must not call
// the parser when nothing of ours is loaded, and it must never abort before the
// files are removed.
test('uninstall handles partial install states', () => {
 // (a) launcher only — no profile file at all.
  {
    const fx = makeFixture();
    fs.mkdirSync(path.dirname(fx.launcherInstalled), { recursive: true });
    fs.writeFileSync(fx.launcherInstalled, 'stub\n');
    const r = runScript(['uninstall'], fx.env);
    assert.equal(r.status, 0, r.stderr);
    assert.ok(!fs.existsSync(fx.launcherInstalled), 'launcher not removed');
    assert.deepEqual(readParserLog(fx).filter((l) => l.startsWith('-R ')), [], 'parser unloaded with no profile file');
  }

 // (b) profile file present but not loaded — files removed, no parser call.
  {
    const fx = makeFixture();
    fs.mkdirSync(path.dirname(fx.launcherInstalled), { recursive: true });
    fs.copyFileSync(PROFILE_SRC, fx.profileInstalled);
    fs.copyFileSync(LAUNCHER_SRC, fx.launcherInstalled);
    const r = runScript(['uninstall'], fx.env);
    assert.equal(r.status, 0, r.stderr);
    assert.ok(!fs.existsSync(fx.profileInstalled), 'profile not removed');
    assert.ok(!fs.existsSync(fx.launcherInstalled), 'launcher not removed');
    assert.deepEqual(readParserLog(fx).filter((l) => l.startsWith('-R ')), [], 'parser unloaded an unloaded profile');
  }

 // (c) only a compiled cache entry — no installed files.
  {
    const fx = makeFixture();
    fs.mkdirSync(fx.cacheDir, { recursive: true });
    fs.writeFileSync(fx.cacheEntry, 'compiled\n');
    const st = runScript(['status', '--json'], fx.env);
    assert.equal(st.status, 0, st.stderr);
    const obj = JSON.parse(st.stdout);
    assert.equal(obj.state, 'drifted', 'a lone cache entry must read drifted');
    assert.deepEqual(obj.cache_entries, [fx.cacheEntry]);

    fs.rmSync(fx.sudoLog, { force: true });
    const r = runScript(['uninstall'], fx.env);
    assert.equal(r.status, 0, r.stderr);
    assert.ok(!fs.existsSync(fx.cacheEntry), 'cache entry not removed');
    const rmLines = readSudoLog(fx).filter((l) => /^rm\b/.test(l));
    assert.ok(rmLines.includes(`rm -f ${fx.cacheEntry}`), 'the entry must be removed by an explicit rm');
    assert.deepEqual(rmLines.filter((l) => l.includes('*')), [], 'rm must never carry a glob');

    fs.rmSync(fx.sudoLog, { force: true });
    const again = runScript(['uninstall'], fx.env);
    assert.equal(again.status, 0, again.stderr);
    assert.match(again.stdout, /already uninstalled/);
  }
});

test('unknown subcommand exits 64 with usage on stderr', () => {
  const fx = makeFixture();
  const r = runScript(['frobnicate'], fx.env);
  assert.equal(r.status, 64);
  assert.match(r.stderr, /Usage:/);
  assert.equal(r.stdout, '');
});

// uninstall must tolerate the two partial states: it must not call
// the parser when nothing of ours is loaded, and it must never abort before the
// files are removed.
test('uninstall handles partial install states', () => {
 // (a) launcher only — no profile file at all.
  {
    const fx = makeFixture();
    fs.mkdirSync(path.dirname(fx.launcherInstalled), { recursive: true });
    fs.writeFileSync(fx.launcherInstalled, 'stub\n');
    const r = runScript(['uninstall'], fx.env);
    assert.equal(r.status, 0, r.stderr);
    assert.ok(!fs.existsSync(fx.launcherInstalled), 'launcher not removed');
    assert.deepEqual(readParserLog(fx).filter((l) => l.startsWith('-R ')), [], 'parser unloaded with no profile file');
  }

 // (b) profile file present but not loaded — files removed, no parser call.
  {
    const fx = makeFixture();
    fs.mkdirSync(path.dirname(fx.launcherInstalled), { recursive: true });
    fs.copyFileSync(PROFILE_SRC, fx.profileInstalled);
    fs.copyFileSync(LAUNCHER_SRC, fx.launcherInstalled);
    const r = runScript(['uninstall'], fx.env);
    assert.equal(r.status, 0, r.stderr);
    assert.ok(!fs.existsSync(fx.profileInstalled), 'profile not removed');
    assert.ok(!fs.existsSync(fx.launcherInstalled), 'launcher not removed');
    assert.deepEqual(readParserLog(fx).filter((l) => l.startsWith('-R ')), [], 'parser unloaded an unloaded profile');
  }
});

// ---------------------------------------------------------------------------
// profile source vs the checked-in stock text
// ---------------------------------------------------------------------------

function parseProfiles(text) {
  const out = [];
  let cur = null;
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    if (cur === null) {
      const m = /^profile\s+(\S+)(\s+\/\S+)?/.exec(line);
      if (m && line.includes('{')) {
        cur = { name: m[1], path: m[2] ? m[2].trim() : null, body: [] };
      }
      continue;
    }
    if (line === '}') {
      out.push(cur);
      cur = null;
      continue;
    }
    cur.body.push(raw);
  }
  return out;
}

// One rule per comma-terminated statement, whitespace collapsed.
function normalizeRules(lines) {
  const stripped = lines
    .map((l) => l.replace(/#.*$/, ''))
    .join('\n')
    .replace(/\s+/g, ' ')
    .trim();
  if (!stripped) return [];
  return stripped.split(',').map((s) => s.trim()).filter(Boolean);
}

function profileByName(profiles, name) {
  const p = profiles.find((x) => x.name === name);
  assert.ok(p, `profile ${name} not found`);
  return p;
}

test('profile bodies are the stock bodies plus exactly the documented deltas', () => {
  const source = fs.readFileSync(PROFILE_SRC, 'utf8');
  const stock = fs.readFileSync(STOCK_SRC, 'utf8');
  const ours = parseProfiles(source);
  const theirs = parseProfiles(stock);

 // Exactly one attachment, and it is the launcher.
  const attached = ours.filter((p) => p.path);
  assert.equal(attached.length, 1);
  assert.equal(attached[0].name, 'ctm-claude-sandbox-launcher');
  assert.equal(attached[0].path, '/usr/local/libexec/ctm-claude-sandbox/bin/bwrap');

  const isLocalInclude = (r) => /^include if exists <local\//.test(r);
  const isPx = (r) => /(^|\s)(px|pix)\s/.test(r);

 // bwrap body == stock bwrap body, except the px target (and the stock-only
 // local include, which the new profile deliberately drops).
  const stockBwrap = normalizeRules(profileByName(theirs, 'bwrap').body);
  const ourBwrap = normalizeRules(profileByName(ours, 'ctm-claude-sandbox-bwrap').body);
  assert.deepEqual(
    stockBwrap.filter((r) => !isPx(r) && !isLocalInclude(r)),
    ourBwrap.filter((r) => !isPx(r)),
  );
 // The transition lines are the stock lines with the names substituted (bwrap sets no_new_privs, so the child transition must STACK, as stock does).
  const stockBwrapPx = stockBwrap.filter(isPx);
  assert.deepEqual(stockBwrapPx, ['allow px /** -> bwrap//&unpriv_bwrap']);
  assert.deepEqual(
    ourBwrap.filter(isPx),
    stockBwrapPx.map((r) => r.replace('bwrap//&unpriv_bwrap', 'ctm-claude-sandbox-bwrap//&ctm-claude-sandbox-child')),
  );

 // child body == stock unpriv_bwrap body, except the allow line for the two
 // capabilities the helper uses (sys_admin and sys_resource), the
 // explicit audit deny list, and the px target.
  const stockChild = normalizeRules(profileByName(theirs, 'unpriv_bwrap').body);
  const ourChild = normalizeRules(profileByName(ours, 'ctm-claude-sandbox-child').body);
  const isAllowCaps = (r) => /^allow capability\s/.test(r);
  const isDenyAll = (r) => r === 'audit deny capability';
  const isDenyList = (r) => /^audit deny capability \S/.test(r);
  assert.deepEqual(
    stockChild.filter((r) => !isPx(r) && !isDenyAll(r) && !isLocalInclude(r)),
    ourChild.filter((r) => !isPx(r) && !isAllowCaps(r) && !isDenyList(r)),
  );
  assert.deepEqual(ourChild.filter(isAllowCaps), ['allow capability sys_admin sys_resource']);
  const stockChildPx = stockChild.filter(isPx);
  assert.deepEqual(stockChildPx, ['allow pix /** -> &unpriv_bwrap']);
  assert.deepEqual(
    ourChild.filter(isPx),
    stockChildPx.map((r) => r.replace('&unpriv_bwrap', '&ctm-claude-sandbox-child')),
  );
  assert.equal(ourChild.filter(isDenyList).length, 1);

 // The px/pix qualifiers and the glob are the stock ones: only the profile
 // NAMES after `->` may differ.
  const qualifier = (rule) => rule.slice(0, rule.indexOf('->')).trim();
  assert.equal(qualifier(ourBwrap.filter(isPx)[0]), qualifier(stockBwrapPx[0]));
  assert.equal(qualifier(ourChild.filter(isPx)[0]), qualifier(stockChildPx[0]));

 // No unconfined/ix transitions anywhere, and net_admin only in the deny list.
  const ruleText = ours.flatMap((p) => normalizeRules(p.body)).join('\n');
  assert.deepEqual([...ruleText.matchAll(/\b(ux|Ux|ix|Px)\b/g)].map((m) => m[0]), []);
  const netAdmin = [...ruleText.matchAll(/net_admin/g)];
  assert.equal(netAdmin.length, 1);
  const denyLine = ourChild.filter(isDenyList)[0];
  assert.ok(denyLine.includes('net_admin'), 'net_admin must sit in the audit deny list');
});

// ---------------------------------------------------------------------------
// the deny list is every capability but sys_admin
// ---------------------------------------------------------------------------

function capabilityNamesFromHeader() {
  const header = '/usr/include/linux/capability.h';
  if (!fs.existsSync(header)) return null;
  const text = fs.readFileSync(header, 'utf8');
  const names = [];
  for (const m of text.matchAll(/^#define\s+CAP_([A-Z0-9_]+)\s+(\d+)\s*$/gm)) {
    names.push(m[1].toLowerCase());
  }
  return names;
}

// capabilities(7) on Linux 6.x, used when /usr/include/linux/capability.h is absent.
const CAPABILITY_FALLBACK = [
  'chown', 'dac_override', 'dac_read_search', 'fowner', 'fsetid', 'kill', 'setgid',
  'setuid', 'setpcap', 'linux_immutable', 'net_bind_service', 'net_broadcast',
  'net_admin', 'net_raw', 'ipc_lock', 'ipc_owner', 'sys_module', 'sys_rawio',
  'sys_chroot', 'sys_ptrace', 'sys_pacct', 'sys_boot', 'sys_nice', 'sys_resource',
  'sys_time', 'sys_tty_config', 'mknod', 'lease', 'audit_write', 'audit_control',
  'setfcap', 'mac_override', 'mac_admin', 'syslog', 'wake_alarm', 'block_suspend',
  'audit_read', 'perfmon', 'bpf', 'checkpoint_restore', 'sys_admin',
];

test('the child deny list is every capability except sys_admin and sys_resource', () => {
  const source = fs.readFileSync(PROFILE_SRC, 'utf8');
  const child = profileByName(parseProfiles(source), 'ctm-claude-sandbox-child');
  const body = normalizeRules(child.body);
  const denyRule = body.find((r) => /^audit deny capability \S/.test(r));
  assert.ok(denyRule, 'explicit audit deny capability list not found');
  const denied = new Set(denyRule.replace(/^audit deny capability\s+/, '').split(/\s+/));

  const headerNames = capabilityNamesFromHeader();
  const all = headerNames ?? CAPABILITY_FALLBACK;
  assert.ok(all.length >= 40, `expected >=40 capabilities, got ${all.length}`);
 // sys_resource joins sys_admin as allowed (the helper writes
 // user.max_user_namespaces=0 in its own userns).
  const allowed = new Set(['sys_admin', 'sys_resource']);
  const expected = new Set(all.filter((n) => !allowed.has(n)));

  for (const name of expected) {
    assert.ok(denied.has(name), `capability ${name} missing from the deny list`);
  }
  for (const name of denied) {
    assert.ok(expected.has(name), `unexpected capability ${name} in the deny list`);
  }
  for (const name of allowed) {
    assert.ok(!denied.has(name), `${name} must not be denied`);
  }

 // The allow line names exactly those two, and nothing else.
  const allowRules = body.filter((r) => /^allow capability\s/.test(r));
  assert.deepEqual(allowRules, ['allow capability sys_admin sys_resource']);
});

test('the profile source compiles with apparmor_parser', (t) => {
  const parser = spawnSync('bash', ['-c', 'command -v apparmor_parser'], { encoding: 'utf8' });
  if (parser.status !== 0 || !parser.stdout.trim()) {
    t.skip('apparmor_parser not installed');
    return;
  }
 // No -I: apparmor_parser's built-in include dir already resolves
 // `abi <abi/4.0>` and `include <tunables/global>`, and a test must not read
 // an out-of-repo path.
  const args = ['-Q', '-K', '--skip-cache', PROFILE_SRC];
  const r = spawnSync('apparmor_parser', args, { encoding: 'utf8' });
  assert.equal(r.status, 0, `apparmor_parser failed: ${r.stderr}`);

  const listed = spawnSync('apparmor_parser', [...args.slice(0, -1), '-N', PROFILE_SRC], {
    encoding: 'utf8',
  });
  assert.equal(listed.status, 0, listed.stderr);
  assert.deepEqual(listed.stdout.trim().split('\n').sort(), [...PROFILE_NAMES].sort());
});

// ---------------------------------------------------------------------------
// refusals exit 2 and write nothing
// ---------------------------------------------------------------------------

function assertRefusedAndClean(fx, result, label) {
  assert.equal(result.status, 2, `${label}: expected exit 2, got ${result.status}\n${result.stderr}`);
  assert.match(result.stderr, /refusing:/);
  assert.ok(!fs.existsSync(fx.profileInstalled), `${label}: wrote the profile`);
  assert.ok(!fs.existsSync(fx.launcherInstalled), `${label}: wrote the launcher`);
  assert.ok(!fs.existsSync(fx.sudoLog), `${label}: ran sudo`);
}

test('refusals exit 2 and write nothing', () => {
  {
    const fx = makeFixture();
    const r = runScript(['install'], fx.env, {
      CTM_SANDBOX_HOST_AA_FS: path.join(fx.root, 'no-such-apparmor'),
    });
    assertRefusedAndClean(fx, r, 'AA_FS absent');
  }
  {
    const fx = makeFixture();
    const r = runScript(['install'], fx.env, {
      CTM_SANDBOX_HOST_BWRAP: path.join(fx.root, 'no-such-bwrap'),
    });
    assertRefusedAndClean(fx, r, 'BWRAP absent');
  }
  {
    const fx = makeFixture();
    const r = runScript(['install'], fx.env, { PARSER_Q_RC: '1' });
    assertRefusedAndClean(fx, r, 'profile source fails parse');
  }
  {
    const fx = makeFixture();
    const unameDir = path.join(fx.root, 'unamebin');
    fs.mkdirSync(unameDir, { recursive: true });
    writeStub(unameDir, 'uname', 'printf \'Darwin\\n\'');
    const r = runScript(['install'], fx.env, {
      PATH: `${unameDir}${path.delimiter}${process.env.PATH}`,
    });
    assertRefusedAndClean(fx, r, 'uname not Linux');
  }
  {
    const fx = makeFixture();
    const r = runScript(['verify'], fx.env, {
      CTM_SANDBOX_HOST_AA_FS: path.join(fx.root, 'no-such-apparmor'),
    });
    assert.equal(r.status, 2, r.stderr);
    assert.ok(!fs.existsSync(fx.sudoLog), 'verify refusal ran sudo');
  }
});

// verify as root is meaningless and must refuse.
test('verify refuses when run as root', () => {
  const fx = makeFixture();
  const r = runScript(['verify'], fx.env, { CTM_SANDBOX_HOST_UID: '0' });
  assert.equal(r.status, 2, r.stderr);
  assert.match(r.stderr, /run verify as the user who runs Claude, without sudo/);
  assert.ok(!fs.existsSync(fx.sudoLog), 'the root refusal ran sudo');
});

// ---------------------------------------------------------------------------
// install reports a failed profile load and leaves both files in place
// ---------------------------------------------------------------------------

test('a failed profile load is reported and left for uninstall', () => {
  const fx = makeFixture();
  const r = runScript(['install'], fx.env, { PARSER_R_FAIL: '1' });
  assert.notEqual(r.status, 0, 'install succeeded with a failed profile load');
  assert.match(r.stderr, /profile load failed/);
  assert.match(r.stderr, /claude-sandbox-host\.sh uninstall/);
 // Both files stay: status now reads drifted, and uninstall cleans them up.
  assert.ok(fs.existsSync(fx.profileInstalled), 'profile file was not left in place');
  assert.ok(fs.existsSync(fx.launcherInstalled), 'launcher was not left in place');
  const st = runScript(['status', '--json'], fx.env);
  assert.equal(st.status, 0, st.stderr);
  assert.equal(JSON.parse(st.stdout).state, 'drifted');
  const un = runScript(['uninstall'], fx.env);
  assert.equal(un.status, 0, un.stderr);
  assert.ok(!fs.existsSync(fx.profileInstalled));
  assert.ok(!fs.existsSync(fx.launcherInstalled));
});

// ---------------------------------------------------------------------------
// The journal reader fails closed when the journal cannot be read
// ---------------------------------------------------------------------------

test('fails when the journal is unreadable', () => {
 // Readable journal with no DENIED: it passes.
  {
    const fx = makeFixture();
    installWithStubLauncher(fx);
    const claude = writeStub(fx.stubDir, 'claude', 'exit 0');
    const r = runScript(['verify'], fx.env, { CTM_SANDBOX_HOST_CLAUDE: claude });
    assert.match(r.stdout, /^PASS V-3 /m, r.stdout);
  }
 // Journal read fails: it must FAIL (never pass open), and verify exits non-zero.
  {
    const fx = makeFixture();
    installWithStubLauncher(fx);
    const claude = writeStub(fx.stubDir, 'claude', 'exit 0');
    const r = runScript(['verify'], fx.env, {
      CTM_SANDBOX_HOST_CLAUDE: claude,
      CTM_SANDBOX_HOST_JOURNAL: 'false',
    });
    assert.match(r.stdout, /^FAIL V-3 journal unreadable/m, r.stdout);
    assert.notEqual(r.status, 0, 'verify passed with an unreadable journal');
  }
});

// ---------------------------------------------------------------------------
// The helper assert's exit codes are mapped
// ---------------------------------------------------------------------------

test('reports which sandbox layer the helper chain lost', () => {
  const cases = [
    [3, /^FAIL V-3 nested userns open$/m],
    [4, /^FAIL V-3 user\.max_user_namespaces not 0 \(helper second layer missing\)$/m],
    [9, /^FAIL V-3 helper chain exit=9 \(expected 0\); stderr:/m],
  ];
  for (const [code, pattern] of cases) {
    const fx = makeFixture();
    const inst = runScript(['install'], fx.env);
    assert.equal(inst.status, 0, inst.stderr);
 // A launcher chain that exits with the assert's code, verbatim.
    fs.writeFileSync(fx.launcherInstalled, `#!/bin/sh\nexit ${code}\n`);
    fs.chmodSync(fx.launcherInstalled, 0o755);
    const claude = writeStub(fx.stubDir, 'claude', 'exit 0');
    const r = runScript(['verify'], fx.env, { CTM_SANDBOX_HOST_CLAUDE: claude });
    assert.match(r.stdout, pattern, `exit ${code} produced:\n${r.stdout}`);
    assert.notEqual(r.status, 0, `exit ${code} must not verify green`);
  }
});

// ---------------------------------------------------------------------------
// No CTM code path calls the host script
// ---------------------------------------------------------------------------

function walkFiles(root, out) {
  let entries;
  try {
    entries = fs.readdirSync(root, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    const full = path.join(root, entry.name);
    if (entry.isSymbolicLink()) continue;
    if (entry.isDirectory()) {
      if (entry.name === 'node_modules' || entry.name === '.git' || entry.name === 'docs') continue;
      walkFiles(full, out);
    } else if (entry.isFile()) {
      out.push(full);
    }
  }
}

test('no CTM code path calls claude-sandbox-host.sh', () => {
  const roots = [path.join(CTM_ROOT, 'lib'), resolveAgentDir(__dirname)];
  for (const entry of fs.readdirSync(CTM_ROOT)) {
    if (entry.startsWith('server')) roots.push(path.join(CTM_ROOT, entry));
  }
  const files = [];
  for (const root of roots) {
    const stat = fs.statSync(root, { throwIfNoEntry: false });
    if (!stat) continue;
    if (stat.isDirectory()) walkFiles(root, files);
    else files.push(root);
  }
 // Only code files can call the script; docs (excluded by the walk) and the
 // payload under lib/host-sandbox (which names it in comments) are not
 // callers. The doctor's fixit *command string* is an allowed mention:
 // such a line carries the word "fixit"; a call would not.
  const CODE_EXT = /\.(js|mjs|cjs|ts|sh)$/;
  const PAYLOAD_DIR = path.join(CTM_ROOT, 'lib', 'host-sandbox') + path.sep;
  const offenders = [];
  for (const file of files) {
    if (!CODE_EXT.test(file)) continue;
    if (file.startsWith(PAYLOAD_DIR)) continue;
    let text;
    try {
      if (fs.statSync(file).size > 5 * 1024 * 1024) continue;
      text = fs.readFileSync(file, 'utf8');
    } catch {
      continue;
    }
    const lines = text.split('\n').filter((l) => l.includes('claude-sandbox-host.sh'));
    if (lines.length && !lines.every((l) => /fixit/i.test(l))) offenders.push(file);
  }
  assert.deepEqual(offenders, [], `these files reference claude-sandbox-host.sh: ${offenders.join(', ')}`);
});

// ---------------------------------------------------------------------------
// The script's helper constants must equal the pinned literals above, verbatim.
// ---------------------------------------------------------------------------

test('the script pins REVIEW_SHELL_HELPER_BWRAP_ARGS / REVIEW_SHELL_HELPER_ASSERT', () => {
  const src = fs.readFileSync(SCRIPT, 'utf8');
  const argv = /REVIEW_SHELL_HELPER_BWRAP_ARGS=\(([^)]*)\)/.exec(src);
  assert.ok(argv, 'REVIEW_SHELL_HELPER_BWRAP_ARGS not found in the script');
  assert.deepEqual(argv[1].trim().split(/\s+/), REVIEW_SHELL_HELPER_BWRAP_ARGS);
  const assertion = /REVIEW_SHELL_HELPER_ASSERT='([^']*)'/.exec(src);
  assert.ok(assertion, 'REVIEW_SHELL_HELPER_ASSERT not found in the script');
  assert.equal(assertion[1], REVIEW_SHELL_HELPER_ASSERT);
});

// The expected label is a literal in the script, so it is pinned in every tree.
test('the script pins V2_EXPECTED_LABEL', () => {
  const src = fs.readFileSync(SCRIPT, 'utf8');
  const label = /V2_EXPECTED_LABEL='([^']*)'/.exec(src);
  assert.ok(label, 'V2_EXPECTED_LABEL not found in the script');
  assert.equal(label[1], 'ctm-claude-sandbox-bwrap//&ctm-claude-sandbox-child (enforce)');
});
