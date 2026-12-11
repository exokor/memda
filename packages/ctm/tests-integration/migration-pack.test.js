'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { createMigrationPack, validateMigrationPack } = require('../lib/migration-pack');
const { buildDeadManStatus } = require('../lib/deadman-monitor');
const { buildTerminalRemoteUxStatus } = require('../lib/terminal-remote-ux');

test('migration pack checksums cover portable sections and exclude secrets', () => {
  const pack = createMigrationPack({
    manifest: {
      instanceId: 'ctm-source',
      executionHost: { kind: 'hosted', publicOrigin: 'https://ctm.example.test' },
    },
    workspaceBindings: [{ logicalId: 'tools', hostPath: '/srv/tools', gitRemote: 'git@example.invalid:tools.git' }],
    startupTasks: [{ sessionId: 's1', label: 'S1', cmd: 'bash', args: ['-lc', 'true'], cwd: '/srv/tools' }],
  });

  assert.equal(validateMigrationPack(pack).ok, true);
  assert.equal(pack.sections.startupTasks[0].sessionId, 's1');
  assert.doesNotMatch(JSON.stringify(pack), /CTM_TOKEN|password|secret/i);

  const tampered = JSON.parse(JSON.stringify(pack));
  tampered.sections.workspaceBindings.push({ logicalId: 'extra', hostPath: '/srv/extra' });
  const validation = validateMigrationPack(tampered);
  assert.equal(validation.ok, false);
  assert.ok(validation.errors.includes('checksum_mismatch:workspaceBindings'));
});

test('migration pack file members are checksummed and tamper-evident', () => {
  const pack = createMigrationPack({
    manifest: { instanceId: 'ctm-source', executionHost: { kind: 'hosted' } },
    files: [{
      name: 'ctm-task-manager.db',
      kind: 'ctm-sqlite',
      relativePath: 'ctm/task-manager.db',
      mediaType: 'application/vnd.sqlite3',
      encoding: 'base64',
      data: Buffer.from('sqlite bytes').toString('base64'),
    }],
  });

  assert.equal(validateMigrationPack(pack).ok, true);
  assert.equal(pack.files[0].sha256.length, 64);

  const tampered = JSON.parse(JSON.stringify(pack));
  tampered.files[0].data = Buffer.from('changed').toString('base64');
  const validation = validateMigrationPack(tampered);
  assert.equal(validation.ok, false);
  assert.ok(validation.errors.includes('checksum_mismatch:files'));
});

test('terminal remote UX enables predictive echo only when policy and latency allow it', () => {
  const hostedManifest = { executionHost: { kind: 'hosted' }, deployment: { mode: 'hosted' } };
  const lowLatency = buildTerminalRemoteUxStatus({
    manifest: hostedManifest,
    env: { CTM_TERMINAL_PREDICTIVE_ECHO: 'auto' },
    latencyMs: 20,
  });
  assert.equal(lowLatency.predictiveEcho.enabled, false);

  const highLatency = buildTerminalRemoteUxStatus({
    manifest: hostedManifest,
    env: { CTM_STATE_SYNC_PREDICT: '1', CTM_TERMINAL_PREDICTIVE_ECHO: 'auto' },
    latencyMs: 140,
  });
  assert.equal(highLatency.predictiveEcho.enabled, true);
  assert.equal(highLatency.predictiveEcho.clientFlagEnabled, true);
  assert.equal(highLatency.resumeCursor.enabled, true);
});

test('dead-man status reports configured state without exposing webhook URL', () => {
  const status = buildDeadManStatus({
    env: {
      CTM_DEADMAN_ENABLED: '1',
      CTM_DEADMAN_URL: 'https://ctm.example.test',
      CTM_DEADMAN_WEBHOOK_URL: 'https://hooks.example.invalid/private-token',
    },
  });

  assert.equal(status.enabled, true);
  assert.equal(status.webhookConfigured, true);
  assert.doesNotMatch(JSON.stringify(status), /private-token/);
});

test('dead-man status reads persisted probe evidence and marks stale failures', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-deadman-status-'));
  try {
    const file = path.join(dir, 'status.json');
    fs.writeFileSync(file, JSON.stringify({
      ok: false,
      checkedAt: new Date(Date.now() - 15 * 60 * 1000).toISOString(),
      error: 'readyz failed',
    }));
    const status = buildDeadManStatus({
      env: {
        CTM_DEADMAN_ENABLED: '1',
        CTM_DEADMAN_URL: 'https://ctm.example.test',
        CTM_DEADMAN_STATUS_FILE: file,
        CTM_DEADMAN_INTERVAL_SECONDS: '300',
      },
    });
    assert.equal(status.status, 'alerting');
    assert.equal(status.ok, false);
    assert.equal(status.lastCheck.error, 'readyz failed');
    assert.equal(status.stale, true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
