#!/usr/bin/env node
'use strict';

// mdm-kit — RENDERS (writes text files only) the configuration for a self-hosted NanoMDM server plus
// a micromdm/scep server behind TLS, and a per-Mac enrollment profile.
//
// It NEVER installs, downloads, starts, enables or spawns anything: it requires no child_process, no
// network and no shell. `render` writes files; `enroll-profile` writes one .mobileconfig; `check`
// stats files and prints which owner step is still outstanding.
//
// Purpose: the MDM profile PPPC auto-grant.
//
// Flag/key verification, recorded per key:
//   NanoMDM  micromdm/nanomdm cmd/nanomdm/main.go:57-68  -listen (:9000), -api, -ca, -storage, -storage-dsn;
//            main.go:41 endpointMDM = "/mdm"; main.go:83 envflag.Parse("NANOMDM_") => NANOMDM_API.
//   SCEP     micromdm/scep  cmd/scepserver/scepserver.go:46-47,83  -http-addr / -port / -depot / -challenge
//            (README:49-76); server/transport.go:27,33 serves path /scep; -challenge default from
//            env SCEP_CHALLENGE_PASSWORD (scepserver.go:52).
//   Profile  apple/device-management (release branch) mdm/profiles/com.apple.mdm.yaml and
//            com.apple.security.scep.yaml — each emitted key carries its YAML line in the builder below.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

const TEMPLATES_DIR = path.join(__dirname, 'templates');
// Same namespace constant as packages/shared/macos-pppc-profile.js so a machine's ids are stable.
const KIT_UUID_NAMESPACE = '6f1c1e9a-8d0b-5d2e-9a57-4c1a2f3b7e10';
const ENROLL_PREFIX = 'com.memda.mdm.enroll.';
const MACHINE_SLUG_RE = /^[a-z0-9-]{1,63}$/;
// File to write -> the template that renders it, keyed by the tls mode.
const UNIT_FILES = Object.freeze({
  nanomdm: 'systemd/memda-nanomdm.service',
  scep: 'systemd/memda-scep.service',
  serveSh: 'tls/serve.sh',
  caddyfile: 'tls/Caddyfile',
  readme: 'README.txt',
});
const DEFAULTS = Object.freeze({
  publicPort: 8443,
  nanomdmListen: '127.0.0.1:9000',
  scepListen: '127.0.0.1:9001',
  dataDir: '~/.memda/mdm',
});

function asString(value) {
  return value == null ? '' : String(value).trim();
}

// `~` / `~/x` expand to os.homedir(); everything else is returned unchanged.
function expandTilde(value) {
  const text = String(value);
  if (text === '~') return os.homedir();
  if (text.startsWith('~/')) return path.join(os.homedir(), text.slice(2));
  return text;
}

// Apply defaults, coerce types and expand `~` in every path the config carries.
function normalizeConfig(raw) {
  const cfg = raw && typeof raw === 'object' ? raw : {};
  const port = Number(cfg.publicPort);
  const tls = cfg.tls === undefined ? 'tailscale-serve' : cfg.tls;
  const config = {
    publicHost: asString(cfg.publicHost),
    publicPort: Number.isInteger(port) && port > 0 && port <= 65535 ? port : DEFAULTS.publicPort,
    nanomdmListen: asString(cfg.nanomdmListen) || DEFAULTS.nanomdmListen,
    scepListen: asString(cfg.scepListen) || DEFAULTS.scepListen,
    dataDir: expandTilde(asString(cfg.dataDir) || DEFAULTS.dataDir),
    nanomdmBin: expandTilde(asString(cfg.nanomdmBin)),
    scepBin: expandTilde(asString(cfg.scepBin)),
    apiKeyEnvFile: expandTilde(asString(cfg.apiKeyEnvFile)),
    pushTopic: asString(cfg.pushTopic),
    scepChallengeFile: expandTilde(asString(cfg.scepChallengeFile)),
    tls,
  };
  return config;
}

// The cert pair, expanded, when tls is an object; null for "tailscale-serve".
function tlsCertPair(config) {
  const tls = config.tls;
  if (!tls || typeof tls !== 'object' || Array.isArray(tls)) return null;
  const certFile = expandTilde(asString(tls.certFile));
  const keyFile = expandTilde(asString(tls.keyFile));
  if (!certFile || !keyFile) return null;
  return { certFile, keyFile };
}

function tlsMode(config) {
  if (config.tls === 'tailscale-serve') return 'tailscale-serve';
  return tlsCertPair(config) ? 'cert-pair' : 'invalid';
}

// The config fields render/enroll-profile cannot proceed without. Each entry is an owner-actionable line.
function configProblems(config) {
  const problems = [];
  if (!config.publicHost) problems.push('publicHost is required (O-1: choose the MDM HTTPS name)');
  if (!config.nanomdmBin) problems.push('nanomdmBin is required (absolute path to the NanoMDM binary)');
  if (!config.scepBin) problems.push('scepBin is required (absolute path to the SCEP binary)');
  if (!config.apiKeyEnvFile) problems.push('apiKeyEnvFile is required (0600 file holding NANOMDM_API=<key>)');
  if (!config.scepChallengeFile) problems.push('scepChallengeFile is required (0600 file holding SCEP_CHALLENGE_PASSWORD=<challenge>)');
  if (tlsMode(config) === 'invalid') problems.push('tls must be "tailscale-serve" or { certFile, keyFile }');
  return problems;
}

function readTemplate(name, vars) {
  const text = fs.readFileSync(path.join(TEMPLATES_DIR, name), 'utf8');
  return text.replace(/\{\{(\w+)\}\}/g, (_match, key) => (key in vars ? String(vars[key]) : ''));
}

function templateVars(config) {
  const pair = tlsCertPair(config);
  return {
    publicHost: config.publicHost,
    publicPort: String(config.publicPort),
    nanomdmListen: config.nanomdmListen,
    scepListen: config.scepListen,
    dataDir: config.dataDir,
    nanomdmBin: config.nanomdmBin,
    scepBin: config.scepBin,
    apiKeyEnvFile: config.apiKeyEnvFile,
    scepChallengeFile: config.scepChallengeFile,
    pushTopic: config.pushTopic || '(not set yet: see O-3)',
    caCertPath: path.join(config.dataDir, 'scep', 'ca.pem'),
    nanomdmStore: path.join(config.dataDir, 'nanomdm'),
    scepDepot: path.join(config.dataDir, 'scep'),
    certFile: pair ? pair.certFile : '',
    keyFile: pair ? pair.keyFile : '',
    tlsDir: pair ? 'tls/Caddyfile' : 'tls/serve.sh',
    tlsDescription: pair
      ? `certificate pair (${pair.certFile}, ${pair.keyFile})`
      : 'tailscale serve (tailnet HTTPS)',
  };
}

// The exact file set `render` writes, as [relative path, contents].
function renderEntries(config) {
  const vars = templateVars(config);
  const entries = [
    [UNIT_FILES.nanomdm, readTemplate('nanomdm.service.tmpl', vars)],
    [UNIT_FILES.scep, readTemplate('scep.service.tmpl', vars)],
  ];
  if (tlsMode(config) === 'cert-pair') {
    entries.push([UNIT_FILES.caddyfile, readTemplate('Caddyfile.tmpl', vars)]);
  } else {
    entries.push([UNIT_FILES.serveSh, readTemplate('serve.sh.tmpl', vars)]);
  }
  entries.push([UNIT_FILES.readme, readTemplate('README.txt.tmpl', vars)]);
  return entries;
}

// Render the kit. Refuses a non-empty --out without --force (code 2). Writes files; runs nothing.
function renderKit(config, outDir, force) {
  const problems = configProblems(config);
  if (problems.length) return { code: 2, errors: problems };
  const dir = path.resolve(expandTilde(outDir));
  if (fs.existsSync(dir)) {
    if (!fs.statSync(dir).isDirectory()) {
      return { code: 2, errors: [`--out exists and is not a directory: ${dir}`] };
    }
    if (fs.readdirSync(dir).length > 0 && !force) {
      return { code: 2, errors: [`--out is not empty: ${dir} (pass --force to overwrite)`] };
    }
  }
  const files = renderEntries(config);
  for (const [rel, content] of files) {
    const full = path.join(dir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content, 'utf8');
  }
  return { code: 0, files: files.map(([rel]) => rel) };
}

// RFC 4122 v5 (SHA-1, name-based) UUID, uppercase 8-4-4-4-12, implemented locally (do NOT import
// packages/shared/macos-pppc-profile.js). Matches that module's test vector.
function uuidv5(namespace, name) {
  const ns = Buffer.from(String(namespace).replace(/-/g, ''), 'hex');
  const hash = crypto.createHash('sha1')
    .update(ns)
    .update(Buffer.from(String(name), 'utf8'))
    .digest();
  hash[6] = (hash[6] & 0x0f) | 0x50; // version nibble 5
  hash[8] = (hash[8] & 0x3f) | 0x80; // RFC 4122 variant 10xx
  const hex = hash.subarray(0, 16).toString('hex').toUpperCase();
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

function machineSlug(machineId) {
  return String(machineId == null ? '' : machineId)
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 63);
}

function escapeXml(value) {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

// Minimal plist XML serializer: dict keys sorted (ASCII), tab indentation, strings XML-escaped,
// booleans as <true/>/<false/>, integers as <integer>. No dependency, no dates — deterministic.
function serializePlistValue(value, depth) {
  const pad = '\t'.repeat(depth);
  const childPad = '\t'.repeat(depth + 1);
  if (Array.isArray(value)) {
    if (value.length === 0) return `${pad}<array/>`;
    const items = value.map((item) => serializePlistValue(item, depth + 1)).join('\n');
    return `${pad}<array>\n${items}\n${pad}</array>`;
  }
  if (value !== null && typeof value === 'object') {
    const keys = Object.keys(value).sort();
    if (keys.length === 0) return `${pad}<dict/>`;
    const entries = keys
      .map((key) => `${childPad}<key>${escapeXml(key)}</key>\n${serializePlistValue(value[key], depth + 1)}`)
      .join('\n');
    return `${pad}<dict>\n${entries}\n${pad}</dict>`;
  }
  if (typeof value === 'boolean') return `${pad}<${value ? 'true' : 'false'}/>`;
  if (typeof value === 'number') {
    if (!Number.isInteger(value)) throw new TypeError(`plist: non-integer number ${value}`);
    return `${pad}<integer>${value}</integer>`;
  }
  return `${pad}<string>${escapeXml(value == null ? '' : value)}</string>`;
}

function serializePlist(root) {
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    serializePlistValue(root, 0),
    '</plist>',
    '',
  ].join('\n');
}

// Read the SCEP challenge at write time. The file may be a systemd EnvironmentFile
// (`SCEP_CHALLENGE_PASSWORD=<value>`) or hold the bare value. Never logged.
function readScepChallenge(file) {
  const text = fs.readFileSync(file, 'utf8');
  const match = text.match(/^[ \t]*SCEP_CHALLENGE_PASSWORD[ \t]*=[ \t]?(.*)$/m);
  if (match) return match[1].replace(/\r?\n[\s\S]*$/, '').trimEnd();
  return text.replace(/^\uFEFF/, '').trim();
}

// Build the Configuration profile (com.apple.security.scep + com.apple.mdm). Every key is verified
// against apple/device-management release-branch YAML; the cited line is in the trailing comment.
function buildEnrollProfile(config, machine, challenge) {
  const slug = machineSlug(machine);
  if (!MACHINE_SLUG_RE.test(slug)) throw new TypeError(`machine name has no slug characters: ${JSON.stringify(machine)}`);
  const base = `${ENROLL_PREFIX}${slug}`;
  const scepUuid = uuidv5(KIT_UUID_NAMESPACE, `${base}.scep`);
  const mdmUuid = uuidv5(KIT_UUID_NAMESPACE, `${base}.mdm`);
  const origin = `https://${config.publicHost}:${config.publicPort}`;
  const scepPayload = {
    PayloadDisplayName: `Memda MDM identity (${machine})`,
    PayloadIdentifier: `${base}.scep`,
    PayloadType: 'com.apple.security.scep', // scep.yaml payloadtype
    PayloadUUID: scepUuid,
    PayloadVersion: 1,
    PayloadContent: { // scep.yaml:47 PayloadContent <dictionary>
      URL: `${origin}/scep`, // scep.yaml:53 URL <string>
      Challenge: challenge, // scep.yaml:94 Challenge <string>
      Keysize: 2048, // scep.yaml:99 Keysize <integer> (rangelist 1024/2048/4096)
      'Key Usage': 5, // scep.yaml:115 Key Usage <integer>
      Subject: [[['CN', `${machine} MDM identity`]]], // scep.yaml:69 Subject <array>
    },
  };
  const mdmPayload = {
    PayloadDisplayName: `Memda MDM (${machine})`,
    PayloadIdentifier: `${base}.mdm`,
    PayloadType: 'com.apple.mdm', // com.apple.mdm.yaml:4 payloadtype
    PayloadUUID: mdmUuid,
    PayloadVersion: 1,
    IdentityCertificateUUID: scepUuid, // com.apple.mdm.yaml:45 <string>
    ServerURL: `${origin}/mdm`, // com.apple.mdm.yaml:61 <string>
    CheckInURL: `${origin}/mdm`, // com.apple.mdm.yaml:72 <string>
    Topic: config.pushTopic, // com.apple.mdm.yaml:52 <string>
    AccessRights: 8191, // com.apple.mdm.yaml:89 <integer>
    SignMessage: true, // com.apple.mdm.yaml:82 <boolean>
    CheckOutWhenRemoved: true, // com.apple.mdm.yaml:264 <boolean>
    ServerCapabilities: ['com.apple.mdm.per-user-connections'], // com.apple.mdm.yaml:245 <array>
  };
  const profile = {
    PayloadContent: [scepPayload, mdmPayload],
    PayloadDisplayName: `Memda MDM enrollment (${machine})`,
    PayloadIdentifier: base,
    PayloadRemovalDisallowed: false,
    PayloadScope: 'System',
    PayloadType: 'Configuration',
    PayloadUUID: uuidv5(KIT_UUID_NAMESPACE, base),
    PayloadVersion: 1,
  };
  return serializePlist(profile);
}

// Write one per-Mac enrollment profile. Reads the challenge only here; never prints it.
function enrollProfile(config, machine, outFile) {
  const problems = configProblems(config);
  if (problems.length) return { code: 2, errors: problems };
  if (!machineNameValid(machine)) return { code: 2, errors: ['--machine is required'] };
  if (!fs.existsSync(config.scepChallengeFile)) {
    return { code: 2, errors: [`O-4: SCEP challenge file not found: ${config.scepChallengeFile}`] };
  }
  const challenge = readScepChallenge(config.scepChallengeFile);
  const xml = buildEnrollProfile(config, machine, challenge);
  const full = path.resolve(expandTilde(outFile));
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, xml, 'utf8');
  return { code: 0, out: full, bytes: Buffer.byteLength(xml, 'utf8') };
}

function machineNameValid(machine) {
  return typeof machine === 'string' && machine.trim() !== '' && machineSlug(machine) !== '';
}

// Validate the config and report the owner step each missing piece waits on. Stats files only; never
// reads the secret files' contents. Exit 0 when complete, 2 when anything is missing.
function checkConfig(config) {
  const lines = [];
  if (!config.publicHost) lines.push('O-1: MDM HTTPS name not chosen yet (set publicHost)');
  if (!config.pushTopic) lines.push('O-3: APNs push certificate not uploaded yet');
  if (!config.nanomdmBin || !fs.existsSync(config.nanomdmBin)) lines.push('O-4: NanoMDM not installed');
  if (!config.scepBin || !fs.existsSync(config.scepBin)) lines.push('O-4: SCEP server not installed');
  if (!config.apiKeyEnvFile || !fs.existsSync(config.apiKeyEnvFile)) lines.push('O-4: API key file not created');
  if (!config.scepChallengeFile || !fs.existsSync(config.scepChallengeFile)) lines.push('O-4: SCEP challenge file not created');
  const mode = tlsMode(config);
  if (mode === 'invalid') lines.push('O-1: TLS setting is neither "tailscale-serve" nor a certificate pair');
  if (mode === 'cert-pair') {
    const pair = tlsCertPair(config);
    if (!fs.existsSync(pair.certFile) || !fs.existsSync(pair.keyFile)) lines.push('O-1: TLS certificate pair not present');
  }
  return { code: lines.length === 0 ? 0 : 2, lines };
}

function parseArgs(argv) {
  const opts = { force: false };
  const valueFlags = { '--config': 'config', '--out': 'out', '--machine': 'machine' };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--force') { opts.force = true; continue; }
    if (valueFlags[arg]) {
      if (i + 1 >= argv.length) throw new Error(`missing value for ${arg}`);
      opts[valueFlags[arg]] = argv[i + 1];
      i += 1;
      continue;
    }
    throw new Error(`unknown argument: ${arg}`);
  }
  return opts;
}

function loadConfig(configPath) {
  let raw;
  try {
    raw = fs.readFileSync(configPath, 'utf8');
  } catch (error) {
    return { error: `cannot read --config ${configPath}: ${error.message}` };
  }
  try {
    return { config: normalizeConfig(JSON.parse(raw)) };
  } catch (error) {
    return { error: `--config ${configPath} is not valid JSON: ${error.message}` };
  }
}

const USAGE = [
  'usage:',
  '  mdm-kit render --config <kit.json> --out <dir> [--force]',
  '  mdm-kit enroll-profile --config <kit.json> --machine <name> --out <file.mobileconfig>',
  '  mdm-kit check --config <kit.json>',
].join('\n');

// The whole CLI. Returns the process exit code; writes only to the injected io streams.
function run(argv, io = {}) {
  const toOut = typeof io.out === 'function' ? io.out : (text) => process.stdout.write(text);
  const toErr = typeof io.err === 'function' ? io.err : (text) => process.stderr.write(text);
  const [sub, ...rest] = argv;
  let opts;
  try {
    opts = parseArgs(rest);
  } catch (error) {
    toErr(`${error.message}\n${USAGE}\n`);
    return 2;
  }
  if (!opts.config || (sub !== 'render' && sub !== 'enroll-profile' && sub !== 'check')) {
    toErr(`${USAGE}\n`);
    return 2;
  }
  const loaded = loadConfig(opts.config);
  if (loaded.error) {
    toErr(`${loaded.error}\n`);
    return 2;
  }
  if (sub === 'render') {
    if (!opts.out) { toErr(`--out is required\n${USAGE}\n`); return 2; }
    const result = renderKit(loaded.config, opts.out, opts.force);
    if (result.code !== 0) { toErr(`${result.errors.join('\n')}\n`); return result.code; }
    toOut(`rendered ${result.files.length} file(s) into ${path.resolve(expandTilde(opts.out))}:\n${result.files.map((f) => `  ${f}`).join('\n')}\n`);
    return 0;
  }
  if (sub === 'enroll-profile') {
    if (!opts.out) { toErr(`--out is required\n${USAGE}\n`); return 2; }
    const result = enrollProfile(loaded.config, opts.machine, opts.out);
    if (result.code !== 0) { toErr(`${result.errors.join('\n')}\n`); return result.code; }
    toOut(`wrote enrollment profile ${result.out} (${result.bytes} bytes)\n`);
    return 0;
  }
  const result = checkConfig(loaded.config);
  if (result.lines.length) toOut(`${result.lines.join('\n')}\n`);
  else toOut('ok: the kit is complete\n');
  return result.code;
}

function main() {
  process.exitCode = run(process.argv.slice(2), {});
}

if (require.main === module) main();

module.exports = {
  KIT_UUID_NAMESPACE,
  ENROLL_PREFIX,
  DEFAULTS,
  UNIT_FILES,
  run,
  main,
  normalizeConfig,
  expandTilde,
  tlsCertPair,
  tlsMode,
  configProblems,
  renderEntries,
  renderKit,
  readScepChallenge,
  buildEnrollProfile,
  enrollProfile,
  checkConfig,
  parseArgs,
  uuidv5,
  machineSlug,
  serializePlist,
};
