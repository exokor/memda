'use strict';

// Repo-level tooling test for tools/mdm/mdm-kit.js.
//
// Render writes exactly the tool's file set with loopback listens, Restart=on-failure,
// NoNewPrivileges=yes and an EnvironmentFile for the API key.
// The tool spawns no process (child_process patch throws) and its source contains no install/start verb.
// Every enrollment-profile key is present with the right type; each key names its Apple YAML source line.
// Check on a config missing pushTopic prints the O-3 line and exits 2.
// Secrets live in files: render output holds their PATHS, never their contents.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const REPO = path.resolve(__dirname, '..');
const { binScript } = require('../packages/shared/repo-root.js');
const kit = require(binScript('mdm/mdm-kit.js', __dirname));

const SENTINEL_KEY = 'SENTINEL-API-KEY-do-not-leak-5f3a';
const SENTINEL_CHALLENGE = 'SENTINEL-SCEP-CHALLENGE-do-not-leak-9c1b';
const PUSH_TOPIC = 'com.apple.mgmt.External.00000000-0000-0000-0000-000000000abc';

const TMP_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'mdm-kit-test-'));
test.after(() => fs.rmSync(TMP_ROOT, { recursive: true, force: true }));

let seq = 0;
function makeKit(overrides = {}) {
  seq += 1;
  const dir = path.join(TMP_ROOT, `case-${seq}`);
  fs.mkdirSync(dir, { recursive: true });
  const apiKeyEnvFile = path.join(dir, 'api.key');
  const scepChallengeFile = path.join(dir, 'scep.challenge');
 // Sentinel secret contents: their PATHS may appear in output, never these strings.
  fs.writeFileSync(apiKeyEnvFile, `NANOMDM_API=${SENTINEL_KEY}\n`);
  fs.writeFileSync(scepChallengeFile, `SCEP_CHALLENGE_PASSWORD=${SENTINEL_CHALLENGE}\n`);
  const nanomdmBin = path.join(dir, 'nanomdm');
  const scepBin = path.join(dir, 'scep');
  fs.writeFileSync(nanomdmBin, ''); // check() stats these; it never reads the secret files.
  fs.writeFileSync(scepBin, '');
  const config = {
    publicHost: 'box-a.example.com',
    publicPort: 8443,
    nanomdmListen: '127.0.0.1:9000',
    scepListen: '127.0.0.1:9001',
    dataDir: path.join(dir, 'data'),
    nanomdmBin,
    scepBin,
    apiKeyEnvFile,
    pushTopic: PUSH_TOPIC,
    scepChallengeFile,
    tls: 'tailscale-serve',
    ...overrides,
  };
  const configPath = path.join(dir, 'kit.json');
  fs.writeFileSync(configPath, JSON.stringify(config, null, 2));
  return { dir, config, configPath, apiKeyEnvFile, scepChallengeFile, nanomdmBin, scepBin };
}

function capture() {
  const out = [];
  const err = [];
  return { out, err, io: { out: (s) => out.push(s), err: (s) => err.push(s) } };
}

function walkFiles(root) {
  const found = [];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else found.push(full);
    }
  };
  walk(root);
  return found;
}

// Assert `<key>KEY</key>` is immediately followed by the given value element.
function assertKeyType(xml, key, typeTag) {
  const escaped = key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(`<key>${escaped}</key>\\n\\t*<${typeTag}[ />]`);
  assert.match(xml, re, `profile must carry <key>${key}</key> typed <${typeTag}>`);
}

// --- Patch child_process so any spawn throws, then run all three subcommands ---------------
function withChildProcessBomb(fn) {
  const cp = require('node:child_process');
  const names = ['spawn', 'exec', 'execFile', 'execSync', 'execFileSync', 'spawnSync', 'fork'];
  const originals = {};
  for (const name of names) {
    originals[name] = cp[name];
    cp[name] = () => { throw new Error(`child_process.${name} must never be called by mdm-kit`); };
  }
  try {
    return fn();
  } finally {
    for (const name of names) cp[name] = originals[name];
  }
}

test('render writes exactly the documented file set (tailscale-serve)', () => {
  const { configPath, apiKeyEnvFile } = makeKit();
  const outDir = path.join(TMP_ROOT, 'render-tailscale');
  const { io, out, err } = capture();
  const code = withChildProcessBomb(() => kit.run(['render', '--config', configPath, '--out', outDir], io));
  assert.strictEqual(code, 0, `render exited ${code}: ${err.join('')}`);
  assert.deepStrictEqual(
    walkFiles(outDir).map((f) => path.relative(outDir, f)).sort(),
    ['README.txt', 'systemd/memda-nanomdm.service', 'systemd/memda-scep.service', 'tls/serve.sh'],
  );
  const nanomdm = fs.readFileSync(path.join(outDir, 'systemd/memda-nanomdm.service'), 'utf8');
  const scep = fs.readFileSync(path.join(outDir, 'systemd/memda-scep.service'), 'utf8');
  const serve = fs.readFileSync(path.join(outDir, 'tls/serve.sh'), 'utf8');
  for (const unit of [nanomdm, scep]) {
    assert.match(unit, /^Restart=on-failure$/m);
    assert.match(unit, /^NoNewPrivileges=yes$/m);
    assert.match(unit, /^WantedBy=default\.target$/m);
  }
  assert.match(nanomdm, /-listen 127\.0\.0\.1:9000/);
  assert.match(scep, /-http-addr 127\.0\.0\.1:9001/); // loopback listen (scep -port binds all interfaces)
  assert.match(nanomdm, new RegExp(`^EnvironmentFile=${apiKeyEnvFile.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'm'));
  assert.match(serve, /tailscale serve --bg --https=8443 --set-path=\/mdm http:\/\/127\.0\.0\.1:9000\/mdm/);
  assert.match(serve, /tailscale serve --bg --https=8443 --set-path=\/scep http:\/\/127\.0\.0\.1:9001\/scep/);
  assert.match(out.join(''), /systemd\/memda-nanomdm\.service/);
});

test('a certificate pair renders tls/Caddyfile instead of tls/serve.sh', () => {
  const certFile = path.join(TMP_ROOT, 'cert.pem');
  const keyFile = path.join(TMP_ROOT, 'key.pem');
  const { configPath } = makeKit({ tls: { certFile, keyFile } });
  const outDir = path.join(TMP_ROOT, 'render-caddy');
  const { io, err } = capture();
  const code = kit.run(['render', '--config', configPath, '--out', outDir], io);
  assert.strictEqual(code, 0, err.join(''));
  assert.deepStrictEqual(
    walkFiles(outDir).map((f) => path.relative(outDir, f)).sort(),
    ['README.txt', 'systemd/memda-nanomdm.service', 'systemd/memda-scep.service', 'tls/Caddyfile'],
  );
  const caddy = fs.readFileSync(path.join(outDir, 'tls/Caddyfile'), 'utf8');
  assert.match(caddy, /tls .*cert\.pem .*key\.pem/);
  assert.match(caddy, /reverse_proxy http:\/\/127\.0\.0\.1:9000/);
});

test('render refuses a non-empty --out without --force (exit 2) and proceeds with it', () => {
  const { configPath } = makeKit();
  const outDir = path.join(TMP_ROOT, 'render-nonempty');
  fs.mkdirSync(outDir, { recursive: true });
  fs.writeFileSync(path.join(outDir, 'existing.txt'), 'x');
  const first = capture();
  assert.strictEqual(kit.run(['render', '--config', configPath, '--out', outDir], first.io), 2);
  assert.match(first.err.join(''), /not empty/);
  const second = capture();
  assert.strictEqual(kit.run(['render', '--config', configPath, '--out', outDir, '--force'], second.io), 0, second.err.join(''));
});

test('source and templates contain no install/start verb', () => {
  const mdmTemplates = binScript('mdm/templates', __dirname);
  const files = [
    binScript('mdm/mdm-kit.js', __dirname),
    ...fs.readdirSync(mdmTemplates).map((f) => path.join(mdmTemplates, f)),
  ];
  const forbidden = [
    /\bapt(?:-get)?\b/, /\bcurl\b/, /\bwget\b/, /\bsystemctl\b/, /\blaunchctl\b/,
    /profiles\s+install/, /\|\s*(?:ba|z|da)?sh\b/,
  ];
  assert.ok(files.length >= 2, 'the kit and its templates must exist');
  for (const file of files) {
    const text = fs.readFileSync(file, 'utf8');
    for (const re of forbidden) assert.doesNotMatch(text, re, `${path.relative(REPO, file)} contains ${re}`);
  }
});

test('all three subcommands run with child_process bombed', () => {
  const { configPath, config } = makeKit();
  const outDir = path.join(TMP_ROOT, 'bomb-render');
  const profile = path.join(TMP_ROOT, 'bomb.mobileconfig');
  withChildProcessBomb(() => {
 // Prove the bomb is armed: a spawn from inside the patch must throw.
    assert.throws(() => require('node:child_process').spawnSync('true'), /must never be called/);
    assert.strictEqual(kit.run(['render', '--config', configPath, '--out', outDir], capture().io), 0);
    assert.strictEqual(kit.run(['enroll-profile', '--config', configPath, '--machine', 'Laptop', '--out', profile], capture().io), 0);
    assert.strictEqual(kit.run(['check', '--config', configPath], capture().io), 0);
  });
  assert.ok(fs.existsSync(profile));
  assert.strictEqual(config.publicHost, 'box-a.example.com');
});

test('enrollment profile carries every verified key with the right type', () => {
  const { config, configPath } = makeKit();
  const profile = path.join(TMP_ROOT, 'keys.mobileconfig');
  assert.strictEqual(kit.run(['enroll-profile', '--config', configPath, '--machine', 'Laptop', '--out', profile], capture().io), 0);
  const xml = fs.readFileSync(profile, 'utf8');
  assert.match(xml, /^<\?xml version="1\.0" encoding="UTF-8"\?>/);
  assert.match(xml, /<plist version="1\.0">/);
 // com.apple.mdm — apple/device-management release mdm/profiles/com.apple.mdm.yaml
  assertKeyType(xml, 'IdentityCertificateUUID', 'string'); // com.apple.mdm.yaml:45
  assertKeyType(xml, 'Topic', 'string'); // com.apple.mdm.yaml:52
  assertKeyType(xml, 'ServerURL', 'string'); // com.apple.mdm.yaml:61
  assertKeyType(xml, 'CheckInURL', 'string'); // com.apple.mdm.yaml:72
  assertKeyType(xml, 'SignMessage', 'true'); // com.apple.mdm.yaml:82
  assertKeyType(xml, 'AccessRights', 'integer'); // com.apple.mdm.yaml:89
  assertKeyType(xml, 'ServerCapabilities', 'array'); // com.apple.mdm.yaml:245
  assertKeyType(xml, 'CheckOutWhenRemoved', 'true'); // com.apple.mdm.yaml:264
 // com.apple.security.scep — mdm/profiles/com.apple.security.scep.yaml
  assertKeyType(xml, 'PayloadContent', 'dict'); // com.apple.security.scep.yaml:47
  assertKeyType(xml, 'URL', 'string'); // com.apple.security.scep.yaml:53
  assertKeyType(xml, 'Subject', 'array'); // com.apple.security.scep.yaml:69
  assertKeyType(xml, 'Challenge', 'string'); // com.apple.security.scep.yaml:94
  assertKeyType(xml, 'Keysize', 'integer'); // com.apple.security.scep.yaml:99
  assertKeyType(xml, 'Key Usage', 'integer'); // com.apple.security.scep.yaml:115
 // Values
  const origin = `https://${config.publicHost}:${config.publicPort}`;
  assert.ok(xml.includes(`<string>${origin}/mdm</string>`));
  assert.ok(xml.includes(`<string>${origin}/scep</string>`));
  assert.ok(xml.includes(`<string>${PUSH_TOPIC}</string>`));
  assert.ok(xml.includes('<integer>8191</integer>'));
  assert.ok(xml.includes('<integer>2048</integer>'));
  assert.ok(xml.includes('<integer>5</integer>'));
  assert.ok(xml.includes('<string>com.apple.mdm.per-user-connections</string>'));
  assert.ok(xml.includes('<string>CN</string>'));
  assert.ok(xml.includes('<string>Laptop MDM identity</string>'));
 // IdentityCertificateUUID points at the scep payload UUID.
  const slug = kit.machineSlug('Laptop');
  const scepUuid = kit.uuidv5(kit.KIT_UUID_NAMESPACE, `${kit.ENROLL_PREFIX}${slug}.scep`);
  const mdmUuid = kit.uuidv5(kit.KIT_UUID_NAMESPACE, `${kit.ENROLL_PREFIX}${slug}.mdm`);
  assert.ok(xml.includes(`<string>${scepUuid}</string>`));
  assert.ok(xml.includes(`<string>${mdmUuid}</string>`));
  assert.match(xml, new RegExp(`<key>IdentityCertificateUUID</key>\\n\\t*<string>${scepUuid}</string>`));
});

test('enrollment profile is deterministic (UUIDv5, equal bytes across runs)', () => {
  const { configPath } = makeKit();
  const a = path.join(TMP_ROOT, 'det-a.mobileconfig');
  const b = path.join(TMP_ROOT, 'det-b.mobileconfig');
  assert.strictEqual(kit.run(['enroll-profile', '--config', configPath, '--machine', 'Laptop', '--out', a], capture().io), 0);
  assert.strictEqual(kit.run(['enroll-profile', '--config', configPath, '--machine', 'Laptop', '--out', b], capture().io), 0);
  assert.strictEqual(fs.readFileSync(a, 'utf8'), fs.readFileSync(b, 'utf8'));
  assert.match(fs.readFileSync(a, 'utf8'), /<key>PayloadUUID<\/key>\n\t<string>[0-9A-F-]{36}<\/string>/);
});

test('check with no pushTopic prints the O-3 line and exits 2', () => {
  const { configPath } = makeKit({ pushTopic: '' });
  const { io, out } = capture();
  const code = kit.run(['check', '--config', configPath], io);
  assert.strictEqual(code, 2);
  assert.match(out.join(''), /O-3: APNs push certificate not uploaded yet/);
 // It prints exactly the O-3 line and nothing about a secret.
  assert.strictEqual(out.join('').trim(), 'O-3: APNs push certificate not uploaded yet');
});

test('check reports O-4 when a binary is missing and exits 2; exit 0 when complete', () => {
  const present = makeKit();
  assert.strictEqual(kit.run(['check', '--config', present.configPath], capture().io), 0);
  const missing = makeKit({ nanomdmBin: path.join(TMP_ROOT, 'nope-nanomdm') });
  const out = capture();
  assert.strictEqual(kit.run(['check', '--config', missing.configPath], out.io), 2);
  assert.match(out.out.join(''), /O-4: NanoMDM not installed/);
});

test('render output holds file PATHS, never the secret file contents', () => {
  const { configPath, apiKeyEnvFile, scepChallengeFile } = makeKit();
  const outDir = path.join(TMP_ROOT, 'secret-render');
  assert.strictEqual(kit.run(['render', '--config', configPath, '--out', outDir], capture().io), 0);
  for (const file of walkFiles(outDir)) {
    const text = fs.readFileSync(file, 'utf8');
    assert.ok(!text.includes(SENTINEL_KEY), `${file} leaked the API key`);
    assert.ok(!text.includes(SENTINEL_CHALLENGE), `${file} leaked the SCEP challenge`);
  }
  const readme = fs.readFileSync(path.join(outDir, 'README.txt'), 'utf8');
  assert.ok(readme.includes(apiKeyEnvFile));
  assert.ok(readme.includes(scepChallengeFile));
});

test('enroll-profile never echoes the challenge on stdout or stderr', () => {
  const { configPath } = makeKit();
  const profile = path.join(TMP_ROOT, 'echo.mobileconfig');
  const { io, out, err } = capture();
  assert.strictEqual(kit.run(['enroll-profile', '--config', configPath, '--machine', 'Laptop', '--out', profile], io), 0);
  assert.ok(!out.join('').includes(SENTINEL_CHALLENGE));
  assert.ok(!err.join('').includes(SENTINEL_CHALLENGE));
 // The challenge IS embedded in the written profile (read at write time), just never printed.
  assert.ok(fs.readFileSync(profile, 'utf8').includes(SENTINEL_CHALLENGE));
});

// --- probe shapes beyond the acceptance list ------------------------------------------------------

test('probe: config without publicHost refuses render/enroll (exit 2) with an O-1 hint', () => {
  const { configPath } = makeKit({ publicHost: '' });
  const render = capture();
  assert.strictEqual(kit.run(['render', '--config', configPath, '--out', path.join(TMP_ROOT, 'nohost')], render.io), 2);
  assert.match(render.err.join(''), /publicHost is required \(O-1/);
  const check = capture();
  assert.strictEqual(kit.run(['check', '--config', configPath], check.io), 2);
  assert.match(check.out.join(''), /O-1: MDM HTTPS name not chosen yet/);
});

test('probe: invalid tls value is rejected by check and render', () => {
  const { configPath } = makeKit({ tls: 'plain-http' });
  const check = capture();
  assert.strictEqual(kit.run(['check', '--config', configPath], check.io), 2);
  assert.match(check.out.join(''), /O-1: TLS setting is neither/);
  const render = capture();
  assert.strictEqual(kit.run(['render', '--config', configPath, '--out', path.join(TMP_ROOT, 'badtls')], render.io), 2);
});

test('probe: publicPort defaults to 8443 and ~ expands to the home directory', () => {
  assert.strictEqual(kit.normalizeConfig({}).publicPort, 8443);
  assert.strictEqual(kit.normalizeConfig({ publicPort: 'not-a-number' }).publicPort, 8443);
  assert.strictEqual(kit.normalizeConfig({ publicPort: 9443 }).publicPort, 9443);
  assert.strictEqual(kit.expandTilde('~'), os.homedir());
  assert.strictEqual(kit.expandTilde('~/mdm/kit.json'), path.join(os.homedir(), 'mdm/kit.json'));
});

test('probe: enroll-profile with a missing challenge file exits 2 with an O-4 hint', () => {
  const { configPath } = makeKit({ scepChallengeFile: path.join(TMP_ROOT, 'absent.challenge') });
  const { io, err } = capture();
  assert.strictEqual(kit.run(['enroll-profile', '--config', configPath, '--machine', 'Laptop', '--out', path.join(TMP_ROOT, 'x.mobileconfig')], io), 2);
  assert.match(err.join(''), /O-4: SCEP challenge file not found/);
});

test('probe: unknown flag, missing config and unknown subcommand all exit 2 with usage', () => {
  const { configPath } = makeKit();
  assert.strictEqual(kit.run(['render', '--config', configPath, '--out', path.join(TMP_ROOT, 'u1'), '--bogus'], capture().io), 2);
  assert.strictEqual(kit.run(['render', '--config', path.join(TMP_ROOT, 'absent.json'), '--out', path.join(TMP_ROOT, 'u2')], capture().io), 2);
  const bad = capture();
  assert.strictEqual(kit.run(['frobnicate', '--config', configPath], bad.io), 2);
  assert.match(bad.err.join(''), /usage:/);
});

test('probe: readScepChallenge accepts a bare value and an EnvironmentFile line', () => {
  const bare = path.join(TMP_ROOT, 'bare.challenge');
  fs.writeFileSync(bare, 'plain-challenge\n');
  assert.strictEqual(kit.readScepChallenge(bare), 'plain-challenge');
  const envFile = path.join(TMP_ROOT, 'env.challenge');
  fs.writeFileSync(envFile, 'SCEP_CHALLENGE_PASSWORD=abc=def\n');
  assert.strictEqual(kit.readScepChallenge(envFile), 'abc=def');
});
