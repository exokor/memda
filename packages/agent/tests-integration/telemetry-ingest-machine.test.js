'use strict';

const { test, before } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Readable } = require('node:stream');
const Database = require('better-sqlite3');

// api-memda's telemetry store lives in lib/telemetry-db.js (one module-level handle bound to
// MEMDA_DATA_DIR when it loads), so a fresh api-memda for a new data dir needs a fresh
// telemetry-db too -- and the previous handle is closed, never leaked.
function dropApiMemda(modulePath) {
  const telemetryDbPath = require.resolve('../lib/telemetry-db');
  const loaded = require.cache[telemetryDbPath];
  if (loaded) loaded.exports.closeTelemetryDb();
  delete require.cache[telemetryDbPath];
  delete require.cache[modulePath];
}

function requestJson(handleMemdaApi, method, pathname, body, options = {}) {
  return new Promise((resolve) => {
    const req = Readable.from(body ? [Buffer.from(JSON.stringify(body))] : []);
    req.method = method;
    req.headers = options.headers || {};
    req.socket = { remoteAddress: options.remoteAddress || '127.0.0.1' };
    const res = {
      statusCode: 200,
      writeHead(status) { this.statusCode = status; },
      end(payload) {
        resolve({
          status: this.statusCode,
          body: payload ? JSON.parse(String(payload)) : null,
        });
      },
    };
    handleMemdaApi(req, res, new URL('http://localhost' + pathname));
  });
}

// The telemetry read routes (summary, feedback, events) require MEMDA_TELEMETRY_SECRET.
const READ_KEY = 'read-test-secret';

// These fixtures drive the unsigned ingest path end to end (machine buckets, summary counts, the
// memda route aliases). Unsigned ingest is rejected by default (MEMDA_TELEMETRY_LEGACY_UNSIGNED
// unset), so the collector opts in for the whole file; the default-reject behavior is covered in
// telemetry-install-token.test.js.
before(() => { process.env.MEMDA_TELEMETRY_LEGACY_UNSIGNED = '1'; });

function feedbackPayload(overrides = {}) {
  return {
    id: 'install-feedback-a',
    machine: 'abc123abc123abcd',
    v: '9.9.9-test',
    os: 'test-os',
    node: 'v99.0.0',
    feedback: {
      id: 'fb_feedback_a',
      source: 'ctm-feedback',
      type: 'bug',
      status: 'submitted',
      severity: 'high',
      title: 'Remote feedback upload',
      description_text: 'The feedback form should send this report to the telemetry endpoint.',
      consent_level: 'maintainer_report',
      triage_summary: 'Actionable feedback report.',
      triage_result: { actionable: true, score: 0.9 },
      evidence_manifest: { context_items: [], attachments: [] },
      context_previews: [{ label: 'Should stay local', content_preview: 'not uploaded for maintainer_report' }],
      attachments: [{ kind: 'screenshot', filename: 'screen.png', redacted: true }],
      ...(overrides.feedback || {}),
    },
    ...Object.fromEntries(Object.entries(overrides).filter(([key]) => key !== 'feedback')),
  };
}

test('telemetry ingest stores machine bucket and reports unique machine counts', async () => {
  const oldServer = process.env.MEMDA_TELEMETRY_SERVER;
  const oldSecret = process.env.MEMDA_TELEMETRY_SECRET;
  const oldDataDir = process.env.MEMDA_DATA_DIR;
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-telemetry-ingest-'));
  const modulePath = require.resolve('../api-memda');

  try {
    process.env.MEMDA_TELEMETRY_SERVER = '1';
    process.env.MEMDA_TELEMETRY_SECRET = READ_KEY; // the read routes require the admin secret
    process.env.MEMDA_DATA_DIR = tempDir;
    dropApiMemda(modulePath);
    const { handleMemdaApi } = require('../api-memda');

    const payload = {
      id: 'install-a',
      machine: 'abc123abc123abcd',
      user: {
        owner_name_hash: 'def456def456def0',
        owner_name: 'Test User',
      },
      v: '9.9.9-test',
      os: 'test-os',
      node: 'v99.0.0',
      events: [{ e: 'startup', m: {}, t: Date.now() }],
    };
    const first = await requestJson(handleMemdaApi, 'POST', '/api/memda/telemetry/ingest', payload);
    assert.equal(first.status, 200);
    const second = await requestJson(handleMemdaApi, 'POST', '/api/memda/telemetry/ingest', {
      ...payload,
      id: 'install-b',
    });
    assert.equal(second.status, 200);

    const recentEvents = await requestJson(handleMemdaApi, 'GET', `/api/memda/telemetry/events?key=${READ_KEY}&event=startup&limit=10`, null);
    assert.equal(recentEvents.status, 200);
    assert.equal(recentEvents.body.days, 30);
    assert.equal(recentEvents.body.limit, 10);
    assert.equal(recentEvents.body.full, false);
    assert.equal(recentEvents.body.include_meta, false);
    assert.equal(recentEvents.body.count, 2);
    assert.equal(Object.hasOwn(recentEvents.body.data[0], 'meta'), false);

    const db = new Database(path.join(tempDir, 'telemetry.db'));
    try {
      const rows = db.prepare('SELECT install_id, machine_bucket, owner_name_hash, owner_name FROM telemetry_installs ORDER BY install_id').all();
      assert.deepEqual(rows, [
        { install_id: 'install-a', machine_bucket: 'abc123abc123abcd', owner_name_hash: 'def456def456def0', owner_name: 'Test User' },
        { install_id: 'install-b', machine_bucket: 'abc123abc123abcd', owner_name_hash: 'def456def456def0', owner_name: 'Test User' },
      ]);
      db.prepare("UPDATE telemetry_events SET received_at = datetime('now', '-40 days') WHERE install_id = 'install-b'").run();

      const indexRows = db.prepare(`
        SELECT name
        FROM sqlite_master
        WHERE type = 'index' AND name IN ('idx_te_event_received', 'idx_te_install_received', 'idx_te_received_event', 'idx_te_received_install')
        ORDER BY name
      `).all().map((row) => row.name);
      assert.deepEqual(indexRows, [
        'idx_te_event_received',
        'idx_te_install_received',
        'idx_te_received_event',
        'idx_te_received_install',
      ]);
    } finally {
      db.close();
    }

    const boundedEvents = await requestJson(handleMemdaApi, 'GET', `/api/memda/telemetry/events?key=${READ_KEY}&event=startup&limit=10`, null);
    assert.equal(boundedEvents.status, 200);
    assert.equal(boundedEvents.body.count, 1);
    assert.equal(boundedEvents.body.data[0].install_id, 'install-a');

    const widerEvents = await requestJson(handleMemdaApi, 'GET', `/api/memda/telemetry/events?key=${READ_KEY}&event=startup&days=60&limit=10`, null);
    assert.equal(widerEvents.status, 200);
    assert.equal(widerEvents.body.days, 60);
    assert.equal(widerEvents.body.count, 2);

    const errorEvent = await requestJson(handleMemdaApi, 'POST', '/api/memda/telemetry/ingest', {
      ...payload,
      events: [{ e: 'error', m: { message: 'Synthetic telemetry failure' }, t: Date.now() }],
    });
    assert.equal(errorEvent.status, 200);
    const errorEvents = await requestJson(handleMemdaApi, 'GET', `/api/memda/telemetry/events?key=${READ_KEY}&event=error&limit=1`, null);
    assert.equal(errorEvents.status, 200);
    assert.equal(errorEvents.body.include_meta, true);
    assert.match(errorEvents.body.data[0].meta, /Synthetic telemetry failure/);

    const summary = await requestJson(handleMemdaApi, 'GET', `/api/memda/telemetry/summary?key=${READ_KEY}&days=1`, null);
    assert.equal(summary.status, 200);
    assert.equal(summary.body.data.days, 1);
    assert.equal(summary.body.data.daily_activity_days, 1);
    assert.match(summary.body.data.generated_at, /^\d{4}-\d{2}-\d{2}T/);
    assert.equal(summary.body.data.total_installs, 1);
    assert.equal(summary.body.data.total_install_ids, 2);
    assert.equal(summary.body.data.unique_machines, 1);
    assert.equal(summary.body.data.install_machine_ratio, 2);
    assert.equal(summary.body.data.unique_owner_hashes, 1);
    assert.equal(summary.body.data.privacy.identifiers, 'omitted');
    assert.equal(summary.body.data.recent_feedback_omitted, true);
    assert.equal(Object.hasOwn(summary.body.data, 'ip_breakdown'), false);
    assert.equal(Object.hasOwn(summary.body.data, 'owner_hash_breakdown'), false);
    assert.equal(Object.hasOwn(summary.body.data, 'recent_errors'), false);
    assert.equal(Object.hasOwn(summary.body.data, 'recent_feedback'), false);
    assert.equal(summary.body.data.error_groups[0].message, 'Synthetic telemetry failure');
    assert.equal(JSON.stringify(summary.body.data).includes('Test User'), false);
    assert.equal(JSON.stringify(summary.body.data).includes('install-a'), false);
    assert.equal(JSON.stringify(summary.body.data).includes('def456def456def0'), false);
    assert.equal(JSON.stringify(summary.body.data).includes('127.0.0.1'), false);

    const fullSummary = await requestJson(handleMemdaApi, 'GET', `/api/memda/telemetry/summary?key=${READ_KEY}&days=1&full=1`, null);
    assert.equal(fullSummary.status, 200);
    assert.equal(fullSummary.body.data.privacy.identifiers, 'included');
    assert.equal(fullSummary.body.data.owner_hash_breakdown[0].owner_name_hash, 'def456def456def0');
    assert.equal(fullSummary.body.data.owner_hash_breakdown[0].installs, 2);
    assert.equal(fullSummary.body.data.ip_breakdown[0].ip, '127.0.0.1');
    assert.match(fullSummary.body.data.ip_breakdown[0].install_ids, /install-a/);
    assert.equal(fullSummary.body.data.recent_errors[0].install_id, 'install-a');

    const feedback = await requestJson(handleMemdaApi, 'POST', '/api/memda/feedback/submit', feedbackPayload({
      id: 'install-a',
      feedback: {
        id: 'fb_remote_test_1',
      },
    }));
    assert.equal(feedback.status, 200);
    assert.equal(feedback.body.feedback_id, 'fb_remote_test_1');

    const feedbackRows = await requestJson(handleMemdaApi, 'GET', `/api/memda/telemetry/feedback?key=${READ_KEY}&q=Remote`, null);
    assert.equal(feedbackRows.status, 200);
    assert.equal(feedbackRows.body.days, 30);
    assert.equal(feedbackRows.body.full, false);
    assert.equal(feedbackRows.body.count, 1);
    assert.equal(feedbackRows.body.data[0].feedback_id, 'fb_remote_test_1');
    assert.equal(feedbackRows.body.data[0].title, 'Remote feedback upload');
    assert.equal(feedbackRows.body.data[0].context_previews.length, 0);
    assert.equal(feedbackRows.body.data[0].attachments.length, 0);

    const fullFeedbackRows = await requestJson(handleMemdaApi, 'GET', `/api/memda/telemetry/feedback?key=${READ_KEY}&q=Remote&full=1`, null);
    assert.equal(fullFeedbackRows.status, 200);
    assert.equal(fullFeedbackRows.body.full, true);
    assert.equal(fullFeedbackRows.body.data[0].attachments.length, 1);

    const summaryWithFeedback = await requestJson(handleMemdaApi, 'GET', `/api/memda/telemetry/summary?key=${READ_KEY}&days=1`, null);
    assert.equal(summaryWithFeedback.status, 200);
    assert.equal(summaryWithFeedback.body.data.feedback_count, 1);
    assert.equal(summaryWithFeedback.body.data.recent_feedback_omitted, true);
    assert.equal(Object.hasOwn(summaryWithFeedback.body.data, 'recent_feedback'), false);

    const fullSummaryWithFeedback = await requestJson(handleMemdaApi, 'GET', `/api/memda/telemetry/summary?key=${READ_KEY}&days=1&full=1`, null);
    assert.equal(fullSummaryWithFeedback.status, 200);
    assert.equal(fullSummaryWithFeedback.body.data.feedback_count, 1);
    assert.equal(fullSummaryWithFeedback.body.data.recent_feedback[0].feedback_id, 'fb_remote_test_1');
  } finally {
    if (oldServer === undefined) delete process.env.MEMDA_TELEMETRY_SERVER;
    else process.env.MEMDA_TELEMETRY_SERVER = oldServer;
    if (oldSecret === undefined) delete process.env.MEMDA_TELEMETRY_SECRET;
    else process.env.MEMDA_TELEMETRY_SECRET = oldSecret;
    if (oldDataDir === undefined) delete process.env.MEMDA_DATA_DIR;
    else process.env.MEMDA_DATA_DIR = oldDataDir;
    dropApiMemda(modulePath);
    try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch {}
  }
});

test('telemetry summary models upgrade completions and compat removal blockers explicitly', async () => {
  const oldServer = process.env.MEMDA_TELEMETRY_SERVER;
  const oldSecret = process.env.MEMDA_TELEMETRY_SECRET;
  const oldDataDir = process.env.MEMDA_DATA_DIR;
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-telemetry-summary-'));
  const modulePath = require.resolve('../api-memda');

  try {
    process.env.MEMDA_TELEMETRY_SERVER = '1';
    process.env.MEMDA_TELEMETRY_SECRET = READ_KEY; // the read routes require the admin secret
    process.env.MEMDA_DATA_DIR = tempDir;
    dropApiMemda(modulePath);
    const { handleMemdaApi } = require('../api-memda');

    const external = await requestJson(handleMemdaApi, 'POST', '/api/memda/telemetry/ingest', {
      id: 'install-upgrade-external',
      machine: 'aaaaaaaaaaaaaaaa',
      v: '9.9.9-test',
      os: 'test-os',
      node: 'v99.0.0',
      events: [
        { e: 'compat_usage', m: { detected_gateway_env: true, chat_json_mode: true }, t: Date.now() },
        { e: 'funnel', m: { step: 'upgrade_available' }, t: Date.now() },
        { e: 'funnel', m: { step: 'upgrade_prompt_shown' }, t: Date.now() },
        { e: 'cli_update_started', m: { command: 'update' }, t: Date.now() },
        { e: 'upgrade', m: { from: 'unknown', to: '9.9.9-test', first_tracked: true }, t: Date.now() },
        { e: 'embedding_status', m: { reason: 'setup_view', state: 'ready', enabled: 1, provider: 'google', model: 'text-embedding-004', embedded_bucket: '1k-9k' }, t: Date.now() },
        { e: 'embedding_provider_switch', m: { ok: 1, reason: 'success', from_provider: 'none', to_provider: 'google', to_model: 'text-embedding-004' }, t: Date.now() },
        { e: 'embedding_usage', m: { operation: 'memory_search', status: 'ok', result_bucket: '1-9', provider: 'google', model: 'text-embedding-004' }, t: Date.now() },
      ],
    });
    assert.equal(external.status, 200);

    const inApp = await requestJson(handleMemdaApi, 'POST', '/api/memda/telemetry/ingest', {
      id: 'install-upgrade-in-app',
      machine: 'bbbbbbbbbbbbbbbb',
      v: '9.9.9-test',
      os: 'test-os',
      node: 'v99.0.0',
      events: [
        { e: 'ctm_update_update_available', m: { latest: '9.9.9-test' }, t: Date.now() },
        { e: 'ctm_update_ui_prompt_shown', m: { surface: 'setup' }, t: Date.now() },
        { e: 'ctm_update_ui_action', m: { action: 'apply' }, t: Date.now() },
        { e: 'ctm_update_apply_requested', m: { source: 'api' }, t: Date.now() },
        { e: 'ctm_update_apply_started', m: { source: 'api' }, t: Date.now() },
        { e: 'upgrade', m: { from: '9.9.8-test', to: '9.9.9-test' }, t: Date.now() },
        { e: 'embedding_status', m: { reason: 'boot', state: 'no_provider', enabled: 0, provider: 'none', model: 'none', embedded_bucket: '0' }, t: Date.now() },
        { e: 'embedding_provider_switch', m: { ok: 0, reason: 'missing_key', from_provider: 'none', to_provider: 'google', to_model: 'text-embedding-004' }, t: Date.now() },
      ],
    });
    assert.equal(inApp.status, 200);

    const failedApply = await requestJson(handleMemdaApi, 'POST', '/api/memda/telemetry/ingest', {
      id: 'install-upgrade-failed-apply',
      machine: 'cccccccccccccccc',
      v: '9.9.8-test',
      os: 'test-os',
      node: 'v99.0.0',
      events: [
        { e: 'ctm_update_update_available', m: { latest: '9.9.9-test' }, t: Date.now() },
        { e: 'ctm_update_ui_prompt_shown', m: { surface: 'wizard' }, t: Date.now() },
        { e: 'ctm_update_apply_requested', m: { source: 'api' }, t: Date.now() },
        { e: 'ctm_update_apply_spawn_error', m: { error_kind: 'spawn_error' }, t: Date.now() },
      ],
    });
    assert.equal(failedApply.status, 200);

    const summary = await requestJson(handleMemdaApi, 'GET', `/api/memda/telemetry/summary?key=${READ_KEY}&days=1`, null);
    assert.equal(summary.status, 200);
    assert.deepEqual(summary.body.data.upgrade_funnel, {
      available: 3,
      prompted: 3,
      dismissed: 0,
      apply_clicked: 3,
      apply_intent_inferred: 1,
      apply_started: 2,
      apply_failed: 1,
      already_current: 0,
      completed: 2,
      completed_after_apply: 2,
      completed_observed: 2,
      external_completed: 0,
      first_tracked_completed: 1,
      prompt_rate: 1,
      apply_rate: 1,
      start_rate: 0.67,
      completion_rate: 1,
    });

    const compatUsage = Object.fromEntries(summary.body.data.compat_features_in_use.map((row) => [row.feature, row.install_count]));
    assert.deepEqual(compatUsage, {
      chat_json_mode: 1,
      detected_gateway_env: 1,
    });
    assert.deepEqual(summary.body.data.feature_adoption.memory_search, {
      reporting_installs: 2,
      enabled_installs: 1,
      usage_installs: 1,
      setup_view_installs: 1,
      switch_success_installs: 1,
      switch_failed_installs: 1,
      enabled_pct_active: 0.33,
      usage_pct_active: 0.33,
      latest_state: [
        { key: 'no_provider', install_count: 1 },
        { key: 'ready', install_count: 1 },
      ],
      enabled_by_provider: [
        { key: 'google', install_count: 1 },
      ],
      usage_by_operation: [
        { key: 'memory_search', install_count: 1 },
      ],
    });
    const compatStatus = Object.fromEntries(summary.body.data.compat_removal_status.map((row) => [row.key, row]));
    assert.equal(compatStatus.chat_json_mode.active_installs, 1);
    assert.equal(compatStatus.chat_json_mode.safe_to_remove, false);
    assert.equal(compatStatus.chat_json_mode.blocked_reason, 'not_deprecated');
    assert.equal(compatStatus.detected_gateway_env.active_installs, 1);
    assert.equal(compatStatus.detected_gateway_env.safe_to_remove, false);
    assert.deepEqual(summary.body.data.safe_to_remove, []);
  } finally {
    if (oldServer === undefined) delete process.env.MEMDA_TELEMETRY_SERVER;
    else process.env.MEMDA_TELEMETRY_SERVER = oldServer;
    if (oldSecret === undefined) delete process.env.MEMDA_TELEMETRY_SECRET;
    else process.env.MEMDA_TELEMETRY_SECRET = oldSecret;
    if (oldDataDir === undefined) delete process.env.MEMDA_DATA_DIR;
    else process.env.MEMDA_DATA_DIR = oldDataDir;
    dropApiMemda(modulePath);
    try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch {}
  }
});

test('feedback submit validates identity, dedupes, rate limits at two per minute, and trusts IPs after one day', async () => {
  const oldServer = process.env.MEMDA_TELEMETRY_SERVER;
  const oldDataDir = process.env.MEMDA_DATA_DIR;
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-feedback-abuse-'));
  const modulePath = require.resolve('../api-memda');
  const headers = {
    'fly-client-ip': '203.0.113.10',
    'x-forwarded-for': '198.51.100.99',
  };

  try {
    process.env.MEMDA_TELEMETRY_SERVER = '1';
    process.env.MEMDA_DATA_DIR = tempDir;
    dropApiMemda(modulePath);
    const { handleMemdaApi } = require('../api-memda');

    const invalid = await requestJson(handleMemdaApi, 'POST', '/api/memda/feedback/submit', {
      id: 'install-feedback-a',
      machine: 'abc123abc123abcd',
    }, { headers });
    assert.equal(invalid.status, 400);
    assert.equal(invalid.body.code, 'feedback_envelope_required');

    const first = await requestJson(handleMemdaApi, 'POST', '/api/memda/feedback/submit', feedbackPayload({
      feedback: { id: 'fb_abuse_1' },
    }), { headers });
    assert.equal(first.status, 200);
    assert.equal(first.body.feedback_id, 'fb_abuse_1');
    assert.equal(first.body.ip_trusted, false);

    const db = new Database(path.join(tempDir, 'telemetry.db'));
    try {
      const firstRow = db.prepare('SELECT feedback_id, ip, ip_trusted FROM feedback_reports WHERE feedback_id = ?').get('fb_abuse_1');
      assert.deepEqual(firstRow, { feedback_id: 'fb_abuse_1', ip: null, ip_trusted: 0 });

      const duplicate = await requestJson(handleMemdaApi, 'POST', '/api/memda/feedback/submit', feedbackPayload({
        feedback: { id: 'fb_abuse_duplicate' },
      }), { headers });
      assert.equal(duplicate.status, 200);
      assert.equal(duplicate.body.deduped, true);
      assert.equal(duplicate.body.feedback_id, 'fb_abuse_1');

      const limited = await requestJson(handleMemdaApi, 'POST', '/api/memda/feedback/submit', feedbackPayload({
        feedback: {
          id: 'fb_abuse_2',
          title: 'Second unique feedback after limit',
          description_text: 'This unique report should be blocked because the durable limit is two per minute.',
        },
      }), { headers });
      assert.equal(limited.status, 429);
      assert.equal(limited.body.code, 'feedback_rate_limited');
      assert.equal(limited.body.ip_trusted, false);

      const oldFirstSeen = Date.now() - 25 * 60 * 60 * 1000;
      db.prepare('UPDATE feedback_ip_identities SET first_seen_ms = ? WHERE ip = ?').run(oldFirstSeen, '203.0.113.10');
      db.prepare('DELETE FROM feedback_rate_limits').run();

      const trusted = await requestJson(handleMemdaApi, 'POST', '/api/memda/feedback/submit', feedbackPayload({
        feedback: {
          id: 'fb_abuse_trusted_ip',
          title: 'Trusted IP feedback',
          description_text: 'This report should record the Fly-Client-IP after the same install used it for a day.',
        },
      }), { headers });
      assert.equal(trusted.status, 200);
      assert.equal(trusted.body.ip_trusted, true);
      const trustedRow = db.prepare('SELECT feedback_id, ip, ip_trusted FROM feedback_reports WHERE feedback_id = ?').get('fb_abuse_trusted_ip');
      assert.deepEqual(trustedRow, { feedback_id: 'fb_abuse_trusted_ip', ip: '203.0.113.10', ip_trusted: 1 });
    } finally {
      db.close();
    }
  } finally {
    if (oldServer === undefined) delete process.env.MEMDA_TELEMETRY_SERVER;
    else process.env.MEMDA_TELEMETRY_SERVER = oldServer;
    if (oldDataDir === undefined) delete process.env.MEMDA_DATA_DIR;
    else process.env.MEMDA_DATA_DIR = oldDataDir;
    dropApiMemda(modulePath);
    try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch {}
  }
});

test('telemetry cleanup archives old raw events, redacts feedback, and keeps summary counts through rollups', async () => {
  const envKeys = [
    'MEMDA_TELEMETRY_SERVER',
    'MEMDA_DATA_DIR',
    'MEMDA_TELEMETRY_SECRET',
    'MEMDA_TELEMETRY_NOISY_RETENTION_DAYS',
    'MEMDA_TELEMETRY_DEFAULT_RETENTION_DAYS',
    'MEMDA_TELEMETRY_DIAGNOSTIC_RETENTION_DAYS',
    'MEMDA_TELEMETRY_FEEDBACK_FULL_RETENTION_DAYS',
    'MEMDA_TELEMETRY_INSTALL_IP_RETENTION_DAYS',
    'MEMDA_TELEMETRY_OWNER_NAME_RETENTION_DAYS',
  ];
  const oldEnv = Object.fromEntries(envKeys.map((key) => [key, process.env[key]]));
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-telemetry-cleanup-'));
  const modulePath = require.resolve('../api-memda');

  try {
    process.env.MEMDA_TELEMETRY_SERVER = '1';
    process.env.MEMDA_DATA_DIR = tempDir;
    process.env.MEMDA_TELEMETRY_SECRET = 'cleanup-test-secret';
    delete process.env.MEMDA_TELEMETRY_NOISY_RETENTION_DAYS;
    delete process.env.MEMDA_TELEMETRY_DEFAULT_RETENTION_DAYS;
    delete process.env.MEMDA_TELEMETRY_DIAGNOSTIC_RETENTION_DAYS;
    delete process.env.MEMDA_TELEMETRY_FEEDBACK_FULL_RETENTION_DAYS;
    delete process.env.MEMDA_TELEMETRY_INSTALL_IP_RETENTION_DAYS;
    delete process.env.MEMDA_TELEMETRY_OWNER_NAME_RETENTION_DAYS;
    dropApiMemda(modulePath);
    const { handleMemdaApi } = require('../api-memda');

    const ingest = await requestJson(handleMemdaApi, 'POST', '/api/memda/telemetry/ingest', {
      id: 'install-cleanup-a',
      machine: 'abc123abc123abcd',
      user: {
        owner_name_hash: 'def456def456def0',
        owner_name: 'Test User',
      },
      v: '9.9.9-test',
      os: 'test-os',
      node: 'v99.0.0',
      events: [
        { e: 'skill_exec', m: { skill: 'cleanup-test' }, t: Date.now() },
        { e: 'startup', m: {}, t: Date.now() },
        { e: 'error', m: { message: 'Synthetic cleanup failure' }, t: Date.now() },
        { e: 'compat_usage', m: { legacy_client: true }, t: Date.now() },
      ],
    }, { headers: { 'fly-client-ip': '203.0.113.20' } });
    assert.equal(ingest.status, 200);

    const feedback = await requestJson(handleMemdaApi, 'POST', '/api/memda/feedback/submit', feedbackPayload({
      id: 'install-cleanup-a',
      feedback: {
        id: 'fb_cleanup_redact',
        title: 'Cleanup should redact this title',
        description_text: 'This diagnostic body should not live forever.',
      },
    }));
    assert.equal(feedback.status, 200);

    const db = new Database(path.join(tempDir, 'telemetry.db'));
    try {
      db.prepare("UPDATE telemetry_events SET received_at = datetime('now', '-20 days'), ip = '203.0.113.20' WHERE event = 'skill_exec'").run();
      db.prepare("UPDATE telemetry_events SET received_at = datetime('now', '-60 days'), ip = '203.0.113.20' WHERE event = 'startup'").run();
      db.prepare("UPDATE telemetry_events SET received_at = datetime('now', '-100 days'), ip = '203.0.113.20' WHERE event = 'error'").run();
      db.prepare("UPDATE telemetry_events SET received_at = datetime('now', '-60 days'), ip = '203.0.113.20' WHERE event = 'compat_usage'").run();
      db.prepare("UPDATE feedback_reports SET received_at = datetime('now', '-200 days') WHERE feedback_id = 'fb_cleanup_redact'").run();
      db.prepare("UPDATE telemetry_installs SET last_seen = datetime('now', '-40 days'), ip = '203.0.113.20', owner_name = 'Test User' WHERE install_id = 'install-cleanup-a'").run();
    } finally {
      db.close();
    }

    const unauthorizedStorage = await requestJson(handleMemdaApi, 'GET', '/api/memda/telemetry/storage', null);
    assert.equal(unauthorizedStorage.status, 401);

    const storage = await requestJson(handleMemdaApi, 'GET', '/api/memda/telemetry/storage?key=cleanup-test-secret', null);
    assert.equal(storage.status, 200);
    assert.equal(storage.body.data.candidates.raw_events_delete, 3);
    assert.equal(storage.body.data.candidates.feedback_reports_redact, 1);
    assert.equal(storage.body.data.candidates.telemetry_install_ips_clear, 1);
    assert.equal(storage.body.data.candidates.telemetry_event_ips_clear, 3);
    assert.equal(storage.body.data.candidates.owner_names_clear, 1);

    const blocked = await requestJson(handleMemdaApi, 'POST', '/api/memda/telemetry/cleanup?key=cleanup-test-secret&dry_run=false', null);
    assert.equal(blocked.status, 400);
    assert.match(blocked.body.error, /confirm=delete/);

    const dryRun = await requestJson(handleMemdaApi, 'POST', '/api/memda/telemetry/cleanup?key=cleanup-test-secret', null);
    assert.equal(dryRun.status, 200);
    assert.equal(dryRun.body.data.dry_run, true);
    assert.equal(dryRun.body.data.candidates.raw_events_delete, 3);

    const afterDryRun = new Database(path.join(tempDir, 'telemetry.db'));
    try {
      assert.equal(afterDryRun.prepare('SELECT count(*) as cnt FROM telemetry_events').get().cnt, 5);
      assert.equal(afterDryRun.prepare('SELECT count(*) as cnt FROM telemetry_event_daily_rollups').get().cnt, 0);
    } finally {
      afterDryRun.close();
    }

    const live = await requestJson(handleMemdaApi, 'POST', '/api/memda/telemetry/cleanup?key=cleanup-test-secret&dry_run=false&confirm=delete', null);
    assert.equal(live.status, 200);
    assert.equal(live.body.data.dry_run, false);
    assert.equal(live.body.data.changed.raw_events_deleted, 3);
    assert.equal(live.body.data.changed.feedback_reports_redacted, 1);
    assert.equal(live.body.data.changed.install_ips_cleared, 1);
    assert.equal(live.body.data.changed.event_ips_cleared, 1);
    assert.equal(live.body.data.changed.owner_names_cleared, 1);
    assert.equal(live.body.data.checkpoint.mode, 'PASSIVE');

    const verify = new Database(path.join(tempDir, 'telemetry.db'));
    try {
      assert.equal(verify.prepare("SELECT count(*) as cnt FROM telemetry_events WHERE event IN ('skill_exec', 'startup', 'error')").get().cnt, 0);
      assert.equal(verify.prepare("SELECT count(*) as cnt FROM telemetry_events WHERE event = 'compat_usage' AND ip IS NULL").get().cnt, 1);
      assert.equal(verify.prepare('SELECT sum(event_count) as cnt FROM telemetry_event_daily_rollups').get().cnt, 3);
      const feedbackRow = verify.prepare('SELECT title, description_text, triage_result, evidence_manifest, context_previews, attachments FROM feedback_reports WHERE feedback_id = ?').get('fb_cleanup_redact');
      assert.deepEqual(feedbackRow, {
        title: '[redacted after retention]',
        description_text: '',
        triage_result: '{}',
        evidence_manifest: '{}',
        context_previews: '[]',
        attachments: '[]',
      });
      const installRow = verify.prepare('SELECT ip, owner_name, owner_name_hash FROM telemetry_installs WHERE install_id = ?').get('install-cleanup-a');
      assert.deepEqual(installRow, { ip: null, owner_name: null, owner_name_hash: 'def456def456def0' });
      assert.equal(verify.prepare("SELECT status FROM telemetry_cleanup_runs WHERE dry_run = 0 ORDER BY id DESC LIMIT 1").get().status, 'success');
    } finally {
      verify.close();
    }

    const summary = await requestJson(handleMemdaApi, 'GET', '/api/memda/telemetry/summary?key=cleanup-test-secret&days=120', null);
    assert.equal(summary.status, 200);
    const byType = Object.fromEntries(summary.body.data.events_by_type.map((row) => [row.event, row.cnt]));
    assert.equal(byType.skill_exec, 1);
    assert.equal(byType.startup, 1);
    assert.equal(byType.error, 1);
    assert.equal(byType.compat_usage, 1);

    const finalStorage = await requestJson(handleMemdaApi, 'GET', '/api/memda/telemetry/storage?key=cleanup-test-secret', null);
    assert.equal(finalStorage.status, 200);
    assert.equal(finalStorage.body.data.candidates.raw_events_delete, 0);
    assert.equal(finalStorage.body.data.candidates.feedback_reports_redact, 0);
  } finally {
    for (const key of envKeys) {
      if (oldEnv[key] === undefined) delete process.env[key];
      else process.env[key] = oldEnv[key];
    }
    dropApiMemda(modulePath);
    try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch {}
  }
});

// In-process handler call for the memda alias tests below: a local response mock
// that records status, headers and body, and reports a route the handler declined.
function buildRequest(method, pathname, options = {}) {
  const payload = options.raw !== undefined
    ? options.raw
    : (options.body === undefined ? '' : JSON.stringify(options.body));
  const req = Readable.from(payload ? [Buffer.from(payload)] : []);
  req.method = method;
  req.headers = options.headers || {};
  req.socket = { remoteAddress: options.remoteAddress || '127.0.0.1' };
  return { req, url: new URL('http://localhost' + pathname) };
}

function invokeApiHandler(handler, method, pathname, options = {}) {
  const { req, url } = buildRequest(method, pathname, options);
  return new Promise((resolve, reject) => {
    const res = {
      statusCode: 200,
      headersSent: false,
      headers: {},
      writeHead(status, responseHeaders) {
        this.statusCode = status;
        this.headersSent = true;
        for (const [name, value] of Object.entries(responseHeaders || {})) {
          this.headers[String(name).toLowerCase()] = value;
        }
      },
      end(payload) {
        const text = payload === undefined || payload === null ? '' : String(payload);
        let json = null;
        try { json = JSON.parse(text); } catch { json = null; }
        resolve({ status: this.statusCode, headers: this.headers, body: text, json });
      },
    };
    try {
      const handled = handler(req, res, url);
      // A synchronous handler that declined its route never answers: surface that
      // as a rejection so a mis-wired test fails loudly instead of hanging.
      if (handled === false) resolve({ status: 0, headers: {}, body: '', json: null, unhandled: true });
    } catch (error) {
      reject(error);
    }
  });
}

// The canonical API family and the renamed alias family. The exported tree renames the canonical
// spelling to the alias spelling, so there the two families are ONE (the alias guard no-ops, see
// http/telemetry-api.js) and every /api/memda path is a canonical route, not an alias near-miss.
const CANONICAL_API_FAMILY = '/api/memda';
const ALIAS_API_FAMILY = '/api/memda';
const ALIAS_IS_CANONICAL = CANONICAL_API_FAMILY === ALIAS_API_FAMILY;

test('memda path family: canonicalIngestPath maps only the ingest aliases onto the one route table', () => {
  const { canonicalIngestPath, canonicalizeIngestUrl } = require('../http/telemetry-api');
  assert.equal(canonicalIngestPath('/api/memda/telemetry/ingest'), '/api/memda/telemetry/ingest');
  assert.equal(canonicalIngestPath('/api/memda/telemetry/summary'), '/api/memda/telemetry/summary');
  assert.equal(canonicalIngestPath('/api/memda/feedback/submit'), '/api/memda/feedback/submit');
  // Untouched: the memda family, non-ingest memda paths, and near-miss prefixes.
  assert.equal(canonicalIngestPath('/api/memda/telemetry/ingest'), '/api/memda/telemetry/ingest');
  assert.equal(canonicalIngestPath('/api/memda/feedback/ingest'), '/api/memda/feedback/ingest');
  assert.equal(canonicalIngestPath('/api/memda/feedback/submit/x'), '/api/memda/feedback/submit/x');
  assert.equal(canonicalIngestPath('/api/memda/telemetry'), '/api/memda/telemetry');
  assert.equal(canonicalIngestPath('/api/memda/health'), '/api/memda/health');
  const url = canonicalizeIngestUrl(new URL('http://telemetry.memda.sh/api/memda/telemetry/events?event=startup'));
  assert.equal(url.pathname, '/api/memda/telemetry/events');
  assert.equal(url.search, '?event=startup');
});

test('memda path family: telemetry ingest and feedback submit land in the same store as the memda paths', async () => {
  const oldServer = process.env.MEMDA_TELEMETRY_SERVER;
  const oldSecret = process.env.MEMDA_TELEMETRY_SECRET;
  const oldDataDir = process.env.MEMDA_DATA_DIR;
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-telemetry-memda-'));
  const modulePath = require.resolve('../api-memda');
  const headers = { host: 'telemetry.memda.sh', 'fly-client-ip': '203.0.113.20' };

  try {
    process.env.MEMDA_TELEMETRY_SERVER = '1';
    process.env.MEMDA_TELEMETRY_SECRET = READ_KEY; // the read routes require the admin secret
    process.env.MEMDA_DATA_DIR = tempDir;
    dropApiMemda(modulePath);
    const { handleMemdaApi } = require('../api-memda');

    const event = (id) => ({
      id, machine: 'abc123abc123abcd', v: '9.9.9-test', os: 'test-os', node: 'v99.0.0',
      events: [{ e: 'startup', m: {}, t: Date.now() }],
    });
    const renamedRoute = await requestJson(handleMemdaApi, 'POST', '/api/memda/telemetry/ingest', event('install-alias-route'), { headers });
    assert.equal(renamedRoute.status, 200);
    const canonicalRoute = await requestJson(handleMemdaApi, 'POST', '/api/memda/telemetry/ingest', event('install-canonical-route'));
    assert.equal(canonicalRoute.status, 200);

    const viaMemda = await requestJson(handleMemdaApi, 'GET', `/api/memda/telemetry/events?key=${READ_KEY}&event=startup&limit=10`, null);
    assert.equal(viaMemda.status, 200);
    assert.equal(viaMemda.body.count, 2);

    const fb = await requestJson(handleMemdaApi, 'POST', '/api/memda/feedback/submit', feedbackPayload({
      feedback: { id: 'fb_memda_1' },
    }), { headers });
    assert.equal(fb.status, 200);
    assert.equal(fb.body.feedback_id, 'fb_memda_1');

    const db = new Database(path.join(tempDir, 'telemetry.db'));
    try {
      const installs = db.prepare('SELECT install_id FROM telemetry_installs ORDER BY install_id').all().map((r) => r.install_id);
      assert.deepEqual(installs, ['install-alias-route', 'install-canonical-route', 'install-feedback-a']);
      assert.equal(db.prepare('SELECT COUNT(*) AS n FROM feedback_reports WHERE feedback_id = ?').get('fb_memda_1').n, 1);
    } finally {
      db.close();
    }
  } finally {
    if (oldServer === undefined) delete process.env.MEMDA_TELEMETRY_SERVER;
    else process.env.MEMDA_TELEMETRY_SERVER = oldServer;
    if (oldSecret === undefined) delete process.env.MEMDA_TELEMETRY_SECRET;
    else process.env.MEMDA_TELEMETRY_SECRET = oldSecret;
    if (oldDataDir === undefined) delete process.env.MEMDA_DATA_DIR;
    else process.env.MEMDA_DATA_DIR = oldDataDir;
    dropApiMemda(modulePath);
    try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch { /* expected: best-effort temp-dir cleanup */ }
  }
});

test('memda path family: non-ingest memda paths and near-misses stay unrouted through handleMemdaApi', async () => {
  const oldServer = process.env.MEMDA_TELEMETRY_SERVER;
  const oldSecret = process.env.MEMDA_TELEMETRY_SECRET;
  const oldDataDir = process.env.MEMDA_DATA_DIR;
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-telemetry-memda-miss-'));
  const modulePath = require.resolve('../api-memda');

  try {
    process.env.MEMDA_TELEMETRY_SERVER = '1';
    process.env.MEMDA_TELEMETRY_SECRET = READ_KEY; // the read routes require the admin secret
    process.env.MEMDA_DATA_DIR = tempDir;
    dropApiMemda(modulePath);
    const { handleMemdaApi, routeMemdaApi } = require('../api-memda');

    // Only the two ingest families are canonicalized. Everything else under /api/memda
    // must decline the route exactly as /api/other does today (never absorbed by the alias).
    for (const [method, pathname] of [
      ['GET', '/api/memda/health'],
      ['POST', '/api/memda/health'],
      ['GET', '/api/memda/telemetry'],
      ['GET', '/api/memda/telemetryx/ingest'],
      ['POST', '/api/memda/feedback/ingest'],
      ['GET', '/api/memda/feedback/submit/x'],
      ['GET', '/api/other'],
    ]) {
      // One family (the exported tree): an /api/memda path is a canonical route, so it is claimed.
      if (ALIAS_IS_CANONICAL && pathname.startsWith(`${ALIAS_API_FAMILY}/`)) continue;
      const result = await invokeApiHandler(handleMemdaApi, method, pathname);
      assert.equal(result.unhandled, true, `${method} ${pathname} should decline the route`);
      assert.equal(result.status, 0, `${method} ${pathname} should write no response`);
    }

    // The memda family is still claimed — the alias guard does not swallow the canonical paths.
    const canonicalEvents = await requestJson(handleMemdaApi, 'GET', `/api/memda/telemetry/events?key=${READ_KEY}&event=startup&limit=1`, null);
    assert.equal(canonicalEvents.status, 200);
    assert.equal(typeof canonicalEvents.body.count, 'number');

    // The production entry point (server.js calls routeMemdaApi, not handleMemdaApi) reaches the
    // same handler for the alias, i.e. no pre-dispatch leaf above it swallows /api/memda/*.
    const viaRoute = await invokeApiHandler(routeMemdaApi, 'POST', '/api/memda/telemetry/ingest', {
      body: {
        id: 'install-via-route', machine: 'abc123abc123abcd', v: '9.9.9-test', os: 'test-os', node: 'v99.0.0',
        events: [{ e: 'startup', m: {}, t: Date.now() }],
      },
    });
    assert.equal(viaRoute.status, 200);
    assert.deepEqual(viaRoute.json, { ok: true, received: 1, auth: 'legacy' });
  } finally {
    if (oldServer === undefined) delete process.env.MEMDA_TELEMETRY_SERVER;
    else process.env.MEMDA_TELEMETRY_SERVER = oldServer;
    if (oldSecret === undefined) delete process.env.MEMDA_TELEMETRY_SECRET;
    else process.env.MEMDA_TELEMETRY_SECRET = oldSecret;
    if (oldDataDir === undefined) delete process.env.MEMDA_DATA_DIR;
    else process.env.MEMDA_DATA_DIR = oldDataDir;
    dropApiMemda(modulePath);
    try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch { /* expected: best-effort temp-dir cleanup */ }
  }
});

test('telemetry read routes fail closed: 503 without a secret, 401 for a wrong key, 200 for the right key', async () => {
  const oldServer = process.env.MEMDA_TELEMETRY_SERVER;
  const oldSecret = process.env.MEMDA_TELEMETRY_SECRET;
  const oldDataDir = process.env.MEMDA_DATA_DIR;
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-telemetry-read-auth-'));
  const modulePath = require.resolve('../api-memda');
  const routes = ['/api/memda/telemetry/summary?days=1', '/api/memda/telemetry/feedback?limit=5', '/api/memda/telemetry/events?limit=5'];

  try {
    process.env.MEMDA_TELEMETRY_SERVER = '1';
    process.env.MEMDA_DATA_DIR = tempDir;
    delete process.env.MEMDA_TELEMETRY_SECRET;
    dropApiMemda(modulePath);
    const { handleMemdaApi } = require('../api-memda');

    for (const route of routes) {
      const open = await requestJson(handleMemdaApi, 'GET', route, null);
      assert.equal(open.status, 503, `${route} with no secret configured`);
      assert.equal(open.body.data, undefined, `${route} returns no data without a secret`);
    }

    process.env.MEMDA_TELEMETRY_SECRET = READ_KEY;
    for (const route of routes) {
      const missing = await requestJson(handleMemdaApi, 'GET', route, null);
      assert.equal(missing.status, 401, `${route} without a key`);
      const wrong = await requestJson(handleMemdaApi, 'GET', `${route}&key=not-the-secret`, null);
      assert.equal(wrong.status, 401, `${route} with a wrong key`);
      const right = await requestJson(handleMemdaApi, 'GET', `${route}&key=${READ_KEY}`, null);
      assert.equal(right.status, 200, `${route} with the right key`);
    }
  } finally {
    if (oldServer === undefined) delete process.env.MEMDA_TELEMETRY_SERVER;
    else process.env.MEMDA_TELEMETRY_SERVER = oldServer;
    if (oldSecret === undefined) delete process.env.MEMDA_TELEMETRY_SECRET;
    else process.env.MEMDA_TELEMETRY_SECRET = oldSecret;
    if (oldDataDir === undefined) delete process.env.MEMDA_DATA_DIR;
    else process.env.MEMDA_DATA_DIR = oldDataDir;
    dropApiMemda(modulePath);
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

// Server half: counting
// rules over fixture rows. Paths come from the route table, never spelled here.
test('summary counting: upgrade_check available, boot rows never erase a known ready, owner-excluded core counts', async () => {
  const oldServer = process.env.MEMDA_TELEMETRY_SERVER;
  const oldDataDir = process.env.MEMDA_DATA_DIR;
  const oldSecret = process.env.MEMDA_TELEMETRY_SECRET;
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-telemetry-counting-'));
  const modulePath = require.resolve('../api-memda');
  const { TELEMETRY_ROUTES } = require('../http/telemetry-api');
  const routePath = (suffix) => TELEMETRY_ROUTES.find((route) => route.path.endsWith(suffix)).path;
  try {
    process.env.MEMDA_TELEMETRY_SERVER = '1';
    process.env.MEMDA_DATA_DIR = tempDir;
    dropApiMemda(modulePath);
    const { handleMemdaApi } = require('../api-memda');
    process.env.MEMDA_TELEMETRY_SECRET = READ_KEY; // the read routes require the admin secret
    const post = async (id, machine, events, extra = {}) => {
      const res = await requestJson(handleMemdaApi, 'POST', routePath('/ingest'), {
        id, machine, v: '0.10.7', os: 'test-os', node: 'v22.0.0', ...extra,
        events: events.map(([e, m]) => ({ e, m, t: Date.now() })),
      });
      assert.equal(res.status, 200, JSON.stringify(res.body));
    };
    const status = (reason, state, enabled, provider = 'ollama') => ['embedding_status', { reason, state, enabled, provider, model: 'nomic-embed-text' }];

    // Available = installs with upgrade_check status:available, unioned with the funnel step,
    // each install once however many rows (one per check, one per `latest`) it sent.
    await post('install-count-a', 'aaaaaaaaaaaaaaaa', [
      ['upgrade_check', { status: 'available', current: '0.10.7', latest: '0.10.8' }],
      ['upgrade_check', { status: 'available', current: '0.10.7', latest: '0.10.8' }],
      ['funnel', { step: 'upgrade_available', latest: '0.10.8' }],
    ]);
    await post('install-count-b', 'bbbbbbbbbbbbbbbb', [['upgrade_check', { status: 'current', current: '0.10.8', latest: '0.10.8' }]]);
    await post('install-count-c', 'cccccccccccccccc', [
      ['upgrade_check', { status: 'available', current: '0.10.6', latest: '0.10.7' }],
      ['upgrade_check', { status: 'available', current: '0.10.6', latest: '0.10.8' }],
    ]);

    // setup_view ready, then a cold-cache boot provider_unreachable, plus a successful search.
    await post('install-count-d', 'dddddddddddddddd', [status('setup_view', 'ready', 1)]);
    await post('install-count-d', 'dddddddddddddddd', [
      status('boot', 'provider_unreachable', 0),
      ['embedding_usage', { operation: 'memory_search', status: 'ok', result_bucket: '1-9', provider: 'ollama' }],
    ]);
    // Only a boot provider_unreachable: reported, not enabled.
    await post('install-count-e', 'eeeeeeeeeeeeeeee', [status('boot', 'provider_unreachable', 0)]);
    // A failed search alone is usage, not adoption.
    await post('install-count-f', 'ffffffffffffffff', [
      status('boot', 'probing', 0),
      ['embedding_usage', { operation: 'memory_search', status: 'error', result_bucket: '0', provider: 'ollama' }],
    ]);
    // Search ran with no status row at all: enabled.
    await post('install-count-g', '0000000000000001', [['embedding_usage', { operation: 'knowledge_search', status: 'ok', provider: 'google' }]]);
    // Only a boot ready row: enabled (a cold cache only ever produced false negatives, never a false ready).
    await post('install-count-h', '0000000000000002', [status('boot', 'ready', 1)]);

    // Profile. An owner install marks its machine; a core install on that machine is still excluded.
    await post('install-count-owner', '1111111111111111', [['startup', {}]], { profile: 'owner' });
    await post('install-count-owner', '1111111111111111', [['startup', {}]]); // a later post without profile keeps 'owner'
    await post('install-count-owner-core', '1111111111111111', [['startup', {}]], { profile: 'core' });
    await post('install-count-core', '2222222222222222', [['startup', {}]], { profile: 'core' });
    await post('install-count-bogus', '3333333333333333', [['startup', {}]], { profile: 'admin' });

    const summary = await requestJson(handleMemdaApi, 'GET', `${routePath('/summary')}?key=${READ_KEY}&days=1`, null);
    assert.equal(summary.status, 200, JSON.stringify(summary.body));
    const data = summary.body.data;

    assert.equal(data.upgrade_funnel.available, 2, 'installs a and c; b is current');

    const memory = data.feature_adoption.memory_search;
    assert.equal(memory.enabled_installs, 3, 'd (setup_view ready + search ok), g (search ok) and h (boot ready)');
    assert.equal(memory.reporting_installs, 4, 'd, e, f and h sent embedding_status');
    assert.equal(memory.usage_installs, 3, 'd, f and g sent embedding_usage');
    assert.deepEqual(memory.latest_state.map(({ key, install_count }) => [key, install_count]).sort(),
      [['probing', 1], ['provider_unreachable', 1], ['ready', 2]], 'd reads ready (the later boot row ranks below setup_view); h reads its boot ready');
    assert.deepEqual(memory.enabled_by_provider.map(({ key, install_count }) => [key, install_count]).sort(), [['google', 1], ['ollama', 2]]);

    // 11 machines: a-f, 0…01, 0…02, owner 1111…, core 2222…, bogus 3333…; the totals ignore profile.
    const db = new Database(path.join(tempDir, 'telemetry.db'), { readonly: true });
    try {
      assert.deepEqual(db.prepare("SELECT install_id, profile FROM telemetry_installs WHERE install_id LIKE 'install-count-%' AND profile IS NOT NULL ORDER BY install_id").all(), [
        { install_id: 'install-count-core', profile: 'core' },
        { install_id: 'install-count-owner', profile: 'owner' },
        { install_id: 'install-count-owner-core', profile: 'core' },
      ], 'only owner/core are stored; a later post without profile keeps the known value');
    } finally {
      db.close();
    }
    assert.equal(data.active_machines, 11);
    assert.equal(data.active_installs, 11);
    assert.equal(data.active_machines_core, 10, 'the profile=owner install is left out, its core install with it');
    assert.equal(data.active_installs_core, 10);
  } finally {
    if (oldSecret === undefined) delete process.env.MEMDA_TELEMETRY_SECRET;
    else process.env.MEMDA_TELEMETRY_SECRET = oldSecret;
    if (oldServer === undefined) delete process.env.MEMDA_TELEMETRY_SERVER;
    else process.env.MEMDA_TELEMETRY_SERVER = oldServer;
    if (oldDataDir === undefined) delete process.env.MEMDA_DATA_DIR;
    else process.env.MEMDA_DATA_DIR = oldDataDir;
    dropApiMemda(modulePath);
    try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch { /* expected: best-effort temp cleanup */ }
  }
});
