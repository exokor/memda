#!/usr/bin/env node
'use strict';

const os = require('os');
const path = require('path');

const { buildInstanceManifest } = require('../packages/ctm/lib/instance-manifest');
const { buildHostedDeploymentPlan } = require('../packages/ctm/lib/hosted-primary-runtime');

function parseArgs(argv) {
  const out = { file: '', pretty: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--file') out.file = argv[++i] || '';
    else if (arg === '--pretty') out.pretty = true;
    else if (arg === '--help' || arg === '-h') out.help = true;
  }
  return out;
}

function usage() {
  process.stdout.write([
    'Usage: tools/render-deployment-plan.js [--file env|systemd|launch|tailscale|deadman|deadman-timer] [--pretty]',
    '',
    'Renders the same hosted-primary deployment templates exposed by /api/instance/deployment-plan.',
    '',
  ].join('\n'));
}

const args = parseArgs(process.argv.slice(2));
if (args.help) {
  usage();
  process.exit(0);
}

const port = Number(process.env.CTM_PORT || 3456);
const manifest = buildInstanceManifest({
  env: {
    ...process.env,
    CTM_INSTANCE_ROLE: process.env.CTM_INSTANCE_ROLE || 'primary',
    CTM_EXECUTION_HOST_KIND: process.env.CTM_EXECUTION_HOST_KIND || 'hosted',
    CTM_DEPLOYMENT_MODE: process.env.CTM_DEPLOYMENT_MODE || 'hosted',
    CTM_SERVICE_MANAGER: process.env.CTM_SERVICE_MANAGER || 'systemd',
  },
  hostname: os.hostname(),
  port,
  memdaPort: Number(process.env.MEMDA_PORT || (port + 1)),
  configDir: process.env.CTM_DATA_DIR || path.join(os.homedir(), '.memda', 'data'),
  memdaDataDir: process.env.MEMDA_DATA_DIR || path.join(os.homedir(), '.memda', 'brain'),
  memdaStatus: { running: false },
});
const plan = buildHostedDeploymentPlan({ manifest, env: process.env });

if (!args.file) {
  process.stdout.write(JSON.stringify(plan, null, args.pretty ? 2 : 0) + '\n');
  process.exit(0);
}

const file = args.file.toLowerCase();
const map = {
  env: plan.files.env,
  systemd: plan.files.systemdCtm,
  launch: plan.files.launchScript,
  tailscale: plan.files.tailscaleServe,
  deadman: plan.files.systemdDeadman,
  'deadman-timer': plan.files.systemdDeadmanTimer,
};
if (!map[file]) {
  process.stderr.write(`Unknown --file ${args.file}\n`);
  process.exit(2);
}
process.stdout.write(map[file].content + '\n');
