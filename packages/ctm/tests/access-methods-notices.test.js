'use strict';
// tests/access-methods-notices.test.js — Access methods notice enforcement.
//
// Two guards, both meta:
//   Part A — every notice kind, rendered through `accessNoticeHtml`, carries a
//            `[data-access-dismiss="<fingerprint>"]` with a NON-EMPTY fingerprint.
//   Part B — a real fixture triggers all seven kinds at once, so a kind added without a notice
//            builder (or vice versa) turns this red.
//   Part C — public/js/access-methods-view.js emits no `class="…notice…"` or `role="status"|"alert"`
//            markup outside `accessNoticeHtml`. Failure mode when stale: a new notice emitted by hand
//            somewhere else in the view turns the scan red.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const view = require('../public/js/access-methods-view.js');

const ROOT = path.join(__dirname, '..');
const NOW = Date.parse('2026-12-05T20:00:00.000Z');

const DISMISS_RE = /data-access-dismiss="([^"]*)"/g;

function fingerprintsOf(html) {
  const out = [];
  let m;
  DISMISS_RE.lastIndex = 0;
  while ((m = DISMISS_RE.exec(html)) !== null) out.push(m[1]);
  return out;
}

/** A view model and kit that trigger all seven notices at once. */
function allNoticesFixture() {
  const viewModel = {
    schema: 1,
    instanceId: 'box-1',
    checkedAt: 1700000000000,
    outboundOnly: true,
    mode: { stored: 'lan', applied: 'lan', pending: false, restartRequired: false },
    offHomeLan: { signal: 'no_private_lan_address', checkedAt: NOW },
    methods: [
      {
        id: 'mdns', label: 'Announce on local network', kind: 'switch', state: 'blocked', blockedBy: 'outbound_only',
        changeable: false, reason: 'outbound_only_machine', pendingRestart: true, apply: 'live',
        exposes: { audience: 'lan', sentence: 'Devices on the same network can see this box.' },
        source: { kind: 'env_flag', where: 'env flag CTM_POOL_MDNS' }, detail: null, lastChange: null,
      },
    ],
    conflicts: [{ kind: 'ingress_socket_without_policy', methods: ['relay'], text: 'The relay ingress socket exists on disk but the relay policy is off.' }],
    changes: [],
  };
  const kit = {
    machineId: 'box-1',
    machineLabel: 'Box one',
    now: NOW,
    error: 'machine_unreachable',
    preview: {
      changeId: 'chg-1',
      restartNeeded: true,
      callerPath: 'tailnet',
      remainingAudiences: ['lan', 'internet'],
      revertDeadline: NOW + 90000,
    },
  };
  return { viewModel: viewModel, kit: kit };
}

test('Part A: every notice kind renders a dismiss control with a non-empty fingerprint', () => {
  assert.deepEqual(view.NOTICE_KINDS.slice().sort(),
    ['after_restart_path', 'blocked', 'conflict', 'off_home_lan', 'restart', 'revert_countdown', 'unreachable']);
  for (const kind of view.NOTICE_KINDS) {
    const html = view.accessNoticeHtml({ kind: kind, text: 'Something happened.', fingerprint: view.accessNoticeFingerprint(kind, 'box-1', ['fact']) });
    const fingerprints = fingerprintsOf(html);
    assert.equal(fingerprints.length, 1, kind + ' has exactly one dismiss control');
    assert.ok(fingerprints[0].length > 0, kind + ' has a non-empty fingerprint');
    assert.match(html, /role="(status|alert)"/, kind + ' carries a live-region role');
  }
});

test('Part A: a notice with an empty fingerprint still renders a usable dismiss control', () => {
  const html = view.accessNoticeHtml({ kind: 'restart', text: 'x', fingerprint: '' });
  const fingerprints = fingerprintsOf(html);
  assert.equal(fingerprints.length, 1);
  assert.ok(fingerprints[0].length > 0, 'the helper substitutes a non-empty fingerprint');
});

test('Part B: a real fixture triggers all seven kinds, each dismissible', () => {
  const f = allNoticesFixture();
  const notices = view.accessNoticesFor(f.viewModel, f.kit);
  const kinds = notices.map((n) => n.kind).sort();
  assert.deepEqual(kinds, view.NOTICE_KINDS.slice().sort(), 'all seven kinds are built');
  for (const notice of notices) {
    const html = view.accessNoticeHtml(notice);
    const fingerprints = fingerprintsOf(html);
    assert.equal(fingerprints.length, 1, notice.kind + ' has one dismiss control');
    assert.ok(fingerprints[0].length > 0, notice.kind + ' fingerprint is non-empty');
    assert.equal(fingerprints[0], notice.fingerprint, notice.kind + ' dismisses by its own fingerprint');
  }
  // Spot-check the fixed text of the two notices with buttons.
  const revert = notices.find((n) => n.kind === 'revert_countdown');
  assert.match(view.accessNoticeHtml(revert), /undoes itself in 1:30 unless you keep it/);
  assert.match(view.accessNoticeHtml(revert), /data-access-action="keep"/);
  assert.match(view.accessNoticeHtml(revert), /data-access-action="undo"/);
  const offHomeLan = notices.find((n) => n.kind === 'off_home_lan');
  assert.match(view.accessNoticeHtml(offHomeLan), /data-access-action="preview_mode"/);
});

test('Part B: the whole group renders each notice through accessNoticeHtml (one dismiss per notice)', () => {
  const f = allNoticesFixture();
  const html = view.machinesCardAccessMethodsHtml(f.viewModel, f.kit);
  const wrappers = html.match(/data-access-messages/g) || [];
  assert.equal(wrappers.length, 1, 'the notices sit in one wrapper');
  const dismissCount = (html.match(/data-access-dismiss=/g) || []).length;
  assert.equal(dismissCount, 7, 'one dismiss control per notice');
});

test('Part C: no notice markup is emitted outside accessNoticeHtml', () => {
  const source = fs.readFileSync(path.join(ROOT, 'public/js/access-methods-view.js'), 'utf8');
  const start = source.indexOf('ACCESS_NOTICE_HTML_START');
  const end = source.indexOf('ACCESS_NOTICE_HTML_END');
  assert.ok(start >= 0 && end > start, 'the marker comments bound the notice emitter');
  const inside = source.slice(start, end);
  const outside = source.slice(0, start) + source.slice(end);

  const noticeClass = /class="[^"]*notice[^"]*"/g;
  const roleAttr = /role="(status|alert)"/g;
  const offenders = [];
  let m;
  while ((m = noticeClass.exec(outside)) !== null) offenders.push(m[0]);
  while ((m = roleAttr.exec(outside)) !== null) offenders.push(m[0]);
  assert.deepEqual(offenders, [], 'no class="…notice…" or role="status|alert" outside accessNoticeHtml');

  // Sanity: the emitter really is inside the marked region (otherwise the scan proves nothing).
  assert.ok(/class="[^"]*notice[^"]*"/.test(inside), 'the emitter carries a notice class');
  assert.ok(/role="(status|alert)"/.test(inside), 'the emitter carries a role');
});

test('Part C: the dismiss selector is data-access-dismiss, matching the mount step\'s own attribute', () => {
  const source = fs.readFileSync(path.join(ROOT, 'public/js/access-methods-view.js'), 'utf8');
  assert.match(source, /data-access-dismiss="/, 'the attribute the mount step binds is spelled exactly');
});

test('the after-restart notice names the remaining audiences and the countdown runs against kit.now', () => {
  const withPreview = {
    instanceId: 'box-1',
    methods: [],
    conflicts: [],
    mode: { stored: 'lan', applied: 'lan' },
  };
  const notices = view.accessNoticesFor(withPreview, {
    machineId: 'box-1',
    machineLabel: 'Box one',
    now: NOW,
    preview: {
      changeId: 'chg-9',
      restartNeeded: true,
      callerPath: 'tailnet',
      remainingAudiences: ['lan', 'internet'],
      revertDeadline: NOW + 90000,
    },
  });
  const afterRestart = notices.find((n) => n.kind === 'after_restart_path');
  assert.match(afterRestart.text, /After the restart this page opens on Box one only through the local network, the internet\./);
  const revertCountdown = notices.find((n) => n.kind === 'revert_countdown');
  assert.match(revertCountdown.text, /undoes itself in 1:30 unless you keep it\./);
  assert.deepEqual(revertCountdown.actions.map((a) => a.action), ['keep', 'undo']);
});

test('the after-restart notice is silent when the caller did not come in over the tailnet', () => {
  const notices = view.accessNoticesFor({ instanceId: 'box-1', methods: [], conflicts: [] }, {
    machineId: 'box-1', now: NOW,
    preview: { changeId: 'c', restartNeeded: true, callerPath: 'loopback', remainingAudiences: ['lan'] },
  });
  assert.ok(!notices.some((n) => n.kind === 'after_restart_path'));
});

test('a notice action carries its change id and mode through to the markup', () => {
  const html = view.accessNoticeHtml({
    kind: 'revert_countdown', text: 't', fingerprint: 'revert_countdown:box-1:c1',
    actions: [{ action: 'keep', label: 'Keep this change', changeId: 'c1' }],
  });
  assert.match(html, /data-access-action="keep" data-change-id="c1">Keep this change</);
});
