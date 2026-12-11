'use strict';
// tests/access-methods-view.test.js — the Access methods view builders.
//
// Drives the SHIPPED pure builders in public/js/access-methods-view.js with a normal box and an
// outbound-only box (different method sets), asserting the visible contract:
//   Each row shows label, state chip, sentence, a Now/After-restart tag and the source in
//           words; the outbound-only box's rows are "Blocked by outbound-only" and carry no switch.
//   The preview summary carries Opens/Closes/Restart/cut-off and Apply + Cancel.
//   A row with a last change shows Undo; the Recent changes fold lists at most 20 rows, each Undo.
//   The group leads with the two-mode choice (copy, current marked, restart line) and the
//           per-method rows sit under a CLOSED `data-access-advanced` disclosure.
//   A preview notice appears only in mode `lan` with the signal set and has a dismiss control.

const test = require('node:test');
const assert = require('node:assert/strict');

const view = require('../public/js/access-methods-view.js');

const NOW = Date.parse('2026-12-05T20:00:00.000Z');

// The labels the descriptor always carries (makeRow copies COPY[id].label).
const LABELS = {
  outbound_only: 'Outbound-only', pool_links: 'Pool links', tailnet_bind: 'Tailnet address',
  lan_listener: 'Local network', mdns: 'Announce on local network', relay: 'Relay',
  dev_tunnel: 'Dev tunnel', tailscale_serve: 'Tailscale serve / funnel',
};

function row(id, over) {
  return Object.assign({
    id: id,
    label: LABELS[id] || id,
    kind: 'switch',
    state: 'off',
    reason: null,
    blockedBy: null,
    changeable: true,
    exposes: { audience: 'nobody', sentence: 'Exposes sentence for ' + id + '.' },
    apply: 'live',
    pendingRestart: false,
    source: { kind: 'env', where: 'served .env (' + id + ')' },
    detail: null,
    lastChange: null,
  }, over || {});
}

/** A normal box: local network + announce on, tailnet off, nothing blocked. */
function normalView(over) {
  return Object.assign({
    schema: 1,
    instanceId: 'normal-box',
    checkedAt: 1700000000000,
    outboundOnly: false,
    mode: { stored: 'lan', applied: 'lan', pending: false, restartRequired: false },
    modeOptions: [
      { id: 'lan', label: 'On my home network (LAN): connect both ways', exposes: 'Other pool boxes on the same network can open this box.', current: true },
      { id: 'away', label: 'Away from home: outbound only (no tunnel)', exposes: 'This box opens no door to anyone.', current: false },
    ],
    offHomeLan: { signal: null, checkedAt: NOW },
    methods: [
      row('outbound_only', { state: 'off', source: { kind: 'db', where: 'machine_self row' } }),
      row('pool_links', { kind: 'info', changeable: false, state: 'on', source: { kind: 'derived', where: 'pool roster' } }),
      row('tailnet_bind', { state: 'off', apply: 'restart', source: { kind: 'env', where: 'served .env (CTM_HOST)' } }),
      row('lan_listener', {
        state: 'on',
        exposes: { audience: 'lan', sentence: 'Pool members on the same Wi-Fi or LAN can connect directly. Others are refused.' },
        source: { kind: 'env_flag', where: 'env flag CTM_LAN_DIRECT + per-box preference' },
      }),
      row('mdns', {
        state: 'on',
        exposes: { audience: 'lan', sentence: "Devices on the same network can see this box's name and port." },
        source: { kind: 'env_flag', where: 'env flag CTM_POOL_MDNS + per-box preference' },
      }),
      row('relay', { state: 'off', source: { kind: 'plugin', where: 'relay plugin policy' } }),
      row('dev_tunnel', { state: 'off', source: { kind: 'file', where: 'dev-tunnel state file' } }),
      row('tailscale_serve', { kind: 'info', changeable: false, state: 'unknown', reason: 'tailscale_cli_unavailable', source: { kind: 'external', where: 'Tailscale (outside CTM)' } }),
    ],
    conflicts: [],
    changes: [],
  }, over || {});
}

/** An outbound-only box: tailnet/LAN/announce/relay/dev-tunnel blocked, pool links up. */
function outboundView(over) {
  const blocked = (id, source) => row(id, { state: 'blocked', blockedBy: 'outbound_only', changeable: false, reason: 'outbound_only_machine', source: source });
  return normalView(Object.assign({
    instanceId: 'away-box',
    outboundOnly: true,
    mode: { stored: 'away', applied: 'lan', pending: true, restartRequired: true },
    modeOptions: [
      { id: 'lan', label: 'On my home network (LAN): connect both ways', exposes: 'Other pool boxes on the same network can open this box.', current: false },
      { id: 'away', label: 'Away from home: outbound only (no tunnel)', exposes: 'This box opens no door to anyone.', current: true },
    ],
    methods: [
      row('outbound_only', { state: 'on', source: { kind: 'db', where: 'machine_self row' } }),
      row('pool_links', { kind: 'info', changeable: false, state: 'on', detail: { links: [{ peerId: 'p1', state: 'linked', since: NOW }] }, source: { kind: 'derived', where: 'pool roster' } }),
      blocked('tailnet_bind', { kind: 'env', where: 'served .env (CTM_HOST)' }),
      blocked('lan_listener', { kind: 'env_flag', where: 'env flag CTM_LAN_DIRECT + per-box preference' }),
      blocked('mdns', { kind: 'env_flag', where: 'env flag CTM_POOL_MDNS + per-box preference' }),
      blocked('relay', { kind: 'plugin', where: 'relay plugin policy' }),
      blocked('dev_tunnel', { kind: 'file', where: 'dev-tunnel state file' }),
    ],
  }, over || {}));
}

function rowHtml(html, id) {
  const re = new RegExp('<div class="access-methods-row" data-access-method="' + id.replace(':', '\\:') + '"[\\s\\S]*?</div></div>');
  const m = html.match(re);
  return m ? m[0] : '';
}

test('the normal box renders label, chip, exposes sentence, apply tag and the source in words', () => {
  const html = view.machinesCardAccessMethodsHtml(normalView(), { esc: undefined, machineId: 'normal-box', now: NOW });
  const lan = rowHtml(html, 'lan_listener');
  assert.ok(lan, 'the lan_listener row is present');
  assert.match(lan, /Local network/, 'its label');
  assert.match(lan, /class="access-methods-chip" data-chip-state="on">On</, 'the On chip');
  assert.match(lan, /Pool members on the same Wi-Fi or LAN can connect directly\. Others are refused\./, 'its exposes sentence');
  assert.match(lan, /data-apply="live">Now</, 'the Now tag');
  assert.match(lan, /Set in env flag CTM_LAN_DIRECT \+ per-box preference/, 'the source in words');
  // The apostrophe sentence is escaped, never raw.
  const mdns = rowHtml(html, 'mdns');
  assert.match(mdns, /this box&#39;s name and port/, 'an apostrophe is escaped');
  assert.doesNotMatch(mdns, /this box's name/, 'no raw apostrophe leaks');
});

test('tailnet_bind is the one "After restart" row on a normal box', () => {
  const html = view.machinesCardAccessMethodsHtml(normalView(), { machineId: 'normal-box', now: NOW });
  assert.match(rowHtml(html, 'tailnet_bind'), /data-apply="restart">After restart</);
  assert.doesNotMatch(rowHtml(html, 'lan_listener'), /data-apply="restart"/);
});

test('the outbound-only box blocks its rows, keeps no switch, and unknown reads Unknown', () => {
  const html = view.machinesCardAccessMethodsHtml(outboundView(), { machineId: 'away-box', now: NOW });
  const lan = rowHtml(html, 'lan_listener');
  assert.match(lan, /data-access-state="blocked"/);
  assert.match(lan, /class="access-methods-chip" data-chip-state="blocked">Blocked by outbound-only</);
  assert.doesNotMatch(lan, /data-access-action="toggle"/, 'a blocked row cannot be switched');
  assert.match(rowHtml(html, 'pool_links'), /class="access-methods-chip" data-chip-state="on">On</);
  const unknown = view.machinesCardAccessMethodsHtml(normalView(), { machineId: 'normal-box', now: NOW });
  assert.match(rowHtml(unknown, 'tailscale_serve'), /Unknown/);
});

test('the group leads with the two-mode choice, the copy, current marked and the restart line', () => {
  const html = view.machinesCardAccessMethodsHtml(normalView(), { machineId: 'normal-box', now: NOW });
  assert.match(html, /data-access-group="methods"/);
  const mode = html.indexOf('data-access-mode');
  const advanced = html.indexOf('data-access-advanced');
  assert.ok(mode >= 0 && advanced > mode, 'the mode choice precedes the Advanced disclosure');
  assert.match(html, /On my home network \(LAN\): connect both ways/);
  assert.match(html, /Away from home: outbound only \(no tunnel\)/);
  assert.match(html, /data-mode="lan" data-current="true"/, 'the current mode is marked');
  assert.match(html, /Switching needs a restart of CTM on this box/);
  assert.doesNotMatch(html, /data-access-mode-pending/, 'nothing pending on a normal box');
});

test('the per-method rows sit under a CLOSED Advanced disclosure; pending shows both modes', () => {
  const normal = view.machinesCardAccessMethodsHtml(normalView(), { machineId: 'normal-box', now: NOW });
  const details = normal.match(/<details class="access-methods-advanced" data-access-advanced>/);
  assert.ok(details, 'Advanced is a <details>');
  assert.ok(!/^<details[^>]*\sopen/.test(details[0]), 'Advanced is closed by default');
  assert.match(normal, /Advanced: each way in, one by one/);
  // Every method row is inside the Advanced block.
  assert.ok(normal.indexOf('data-access-method="lan_listener"') > normal.indexOf('data-access-advanced'));

  const away = view.machinesCardAccessMethodsHtml(outboundView(), { machineId: 'away-box', now: NOW });
  assert.match(away, /data-access-mode-pending/, 'a stored≠applied mode shows the pending line');
  assert.match(away, /Mode after restart: <b>/);
});

test('the outbound-only method row points at the mode control instead of a switch', () => {
  const html = view.machinesCardAccessMethodsHtml(normalView(), { machineId: 'normal-box', now: NOW });
  const outbound = rowHtml(html, 'outbound_only');
  assert.match(outbound, /Follows the mode above/);
  assert.doesNotMatch(outbound, /data-access-action="toggle"/);
});

test('a row with a last change shows Undo; the fold lists at most 20 ledger rows with Undo', () => {
  const changes = [];
  for (let i = 0; i < 25; i += 1) {
    changes.push({ id: 'chg-' + i, at: NOW - i * 1000, method: 'lan_listener', from: { enabled: false }, to: { enabled: true } });
  }
  const withChange = normalView({
    changes: changes,
  });
  withChange.methods = withChange.methods.map((r) => (r.id === 'mdns' ? Object.assign({}, r, { lastChange: { changeId: 'chg-last', at: NOW } }) : r));
  const html = view.machinesCardAccessMethodsHtml(withChange, { machineId: 'normal-box', now: NOW });
  assert.match(rowHtml(html, 'mdns'), /data-access-action="undo" data-change-id="chg-last"/, 'the row Undo');
  const fold = html.slice(html.indexOf('data-access-changes'));
  assert.match(fold, /<summary>Recent changes<\/summary>/);
  const undos = fold.match(/data-access-action="undo"/g) || [];
  assert.equal(undos.length, 20, 'the fold caps at the last 20 changes');
  assert.match(fold, /Local network: off → on/);
});

test('the preview summary carries Opens/Closes/Restart/cut-off and Apply + Cancel', () => {
  const html = view.accessPreviewHtml({
    opens: ['lan_listener'], closes: ['mdns', 'relay'], restartNeeded: true, cutsOffCaller: true, refused: [{ id: 'tailnet_bind', code: 'invalid_tailnet_address' }],
  });
  assert.match(html, /data-access-preview/);
  assert.match(html, /Opens: Local network/);
  assert.match(html, /Closes: Announce on local network, Relay/);
  assert.match(html, /Needs a restart of CTM on this box/);
  assert.match(html, /cuts off the way you are connected/);
  assert.match(html, /Refused: tailnet_bind \(invalid_tailnet_address\)/);
  assert.match(html, /data-access-action="apply">Apply</);
  assert.match(html, /data-access-action="cancel">Cancel</);
});

test('a harmless preview says "Applies right away" and names nothing', () => {
  const html = view.accessPreviewHtml({ opens: [], closes: [], restartNeeded: false, cutsOffCaller: false });
  assert.match(html, /Opens: nothing/);
  assert.match(html, /Closes: nothing/);
  assert.match(html, /Applies right away/);
  assert.doesNotMatch(html, /cuts off the way you are connected/);
});

test('a preview notice appears only in mode lan with a signal, and never applies by itself', () => {
  const withSignal = normalView({ offHomeLan: { signal: 'no_private_lan_address', checkedAt: NOW } });
  const html = view.machinesCardAccessMethodsHtml(withSignal, { machineId: 'normal-box', now: NOW });
  assert.match(html, /data-kind="off_home_lan"/);
  assert.match(html, /Switch to outbound only \(no tunnel\)\?/);
  assert.match(html, /data-access-action="preview_mode"[^>]*data-mode="away"/, 'the switch is only previewed');
  assert.match(html, /data-access-dismiss="[^"]+"/, 'the preview notice is dismissible');

  const awayMode = normalView({ offHomeLan: { signal: 'no_private_lan_address', checkedAt: NOW }, mode: { stored: 'away', applied: 'away', pending: false } });
  assert.doesNotMatch(view.machinesCardAccessMethodsHtml(awayMode, { machineId: 'normal-box', now: NOW }), /data-kind="off_home_lan"/, 'no preview notice in away mode');

  const noSignal = normalView();
  assert.doesNotMatch(view.machinesCardAccessMethodsHtml(noSignal, { machineId: 'normal-box', now: NOW }), /data-kind="off_home_lan"/);
});

test('accessNoticeFingerprint is stable and includes kind, machine and the sorted facts', () => {
  assert.equal(view.accessNoticeFingerprint('conflict', 'box-1', ['b', 'a']), 'conflict:box-1:a,b');
  assert.equal(view.accessNoticeFingerprint('restart', 'box-1', ['mdns']), 'restart:box-1:mdns');
  assert.equal(view.accessNoticeFingerprint('unreachable', 'box-1', null), 'unreachable:box-1:');
});

test('a dismissed fingerprint is dropped by accessNoticesFor and comes back when it changes', () => {
  const v = outboundView();
  const kit = { machineId: 'away-box', machineLabel: 'Away box', now: NOW };
  const all = view.accessNoticesFor(v, kit);
  const blocked = all.find((n) => n.kind === 'blocked');
  assert.ok(blocked, 'the blocked notice is built');
  const dismissed = {};
  dismissed[blocked.fingerprint] = NOW;
  const filtered = view.accessNoticesFor(v, Object.assign({}, kit, { dismissed: dismissed }));
  assert.ok(!filtered.some((n) => n.kind === 'blocked'), 'the dismissed notice is gone');
  // A different blocked set changes the fingerprint, so the notice returns.
  const changed = outboundView();
  changed.methods = changed.methods.filter((r) => r.id !== 'mdns');
  const returned = view.accessNoticesFor(changed, Object.assign({}, kit, { dismissed: dismissed }));
  assert.ok(returned.some((n) => n.kind === 'blocked'), 'a changed fact set brings the notice back');
});

test('no inline event handlers and no raw innerHTML of untrusted text: every control is a data- attribute', () => {
  const html = view.machinesCardAccessMethodsHtml(outboundView({ offHomeLan: { signal: 'no_private_lan_address', checkedAt: NOW } }), { machineId: 'away-box', now: NOW })
    + view.accessPreviewHtml({ opens: ['mdns'], closes: [], restartNeeded: true, cutsOffCaller: true });
  assert.doesNotMatch(html, /\sonclick=/);
  assert.doesNotMatch(html, /\son[a-z]+="/);
  assert.match(html, /data-access-action=/);
});

test('ACCESS_METHODS_CSS keeps switches at least 44px tall and never scrolls at 390px', () => {
  assert.match(view.ACCESS_METHODS_CSS, /\.access-methods-switch\{min-height:44px/);
  assert.match(view.ACCESS_METHODS_CSS, /@media \(max-width:420px\)/);
});

// ── unlisted shapes: the descriptor may be missing optional fields, or the caller's own escaper ──────

test('fallback: a descriptor without modeOptions/mode still renders the fixed copy', () => {
  const v = normalView();
  delete v.modeOptions;
  delete v.mode;
  const html = view.machinesCardAccessMethodsHtml(v, { machineId: 'normal-box', now: NOW });
  assert.match(html, /On my home network \(LAN\): connect both ways/);
  assert.match(html, /Away from home: outbound only \(no tunnel\)/);
  assert.match(html, /Mode now: <b>On my home network \(LAN\): connect both ways<\/b>/);
  assert.doesNotMatch(html, /data-access-mode-pending/);
});

test('fallback: a view with no methods renders an empty Advanced and no notices', () => {
  const html = view.machinesCardAccessMethodsHtml({ instanceId: 'empty' }, { machineId: 'empty', now: NOW });
  assert.match(html, /Nothing to show\./);
  assert.doesNotMatch(html, /data-access-messages/);
  assert.match(html, /Recent changes/);
});

test('kit.esc is used for the group markup when the caller supplies one', () => {
  const html = view.machinesCardAccessMethodsHtml(normalView(), { esc: (v) => '[[' + v + ']]', machineId: 'normal-box', now: NOW });
  assert.match(html, /\[\[Local network\]\]/);
});

test('untrusted text is escaped, never emitted raw', () => {
  const v = normalView({ conflicts: [{ kind: 'ingress_socket_without_policy', methods: ['relay'], text: '<img src=x onerror=alert(1)>' }] });
  const html = view.machinesCardAccessMethodsHtml(v, { machineId: 'normal-box', now: NOW });
  assert.doesNotMatch(html, /<img src=x/);
  assert.match(html, /&lt;img src=x onerror=alert\(1\)&gt;/);
});

test('"Mode now" is the RUNNING (applied) mode and "Mode after restart" is the chosen (stored) one', () => {
  // stored away, applied lan, pending: the box still runs as LAN until it restarts.
  const v = normalView({ mode: { stored: 'away', applied: 'lan', pending: true, restartRequired: true } });
  const html = view.machinesCardAccessMethodsHtml(v, { machineId: 'pending-box', now: NOW });
  assert.match(html, /Mode now: <b>On my home network \(LAN\): connect both ways<\/b>/);
  assert.match(html, /Mode after restart: <b>Away from home: outbound only \(no tunnel\)<\/b>/);
  assert.match(html, /data-mode="lan" data-current="true"/, 'Current marks what is running');
  assert.match(html, /data-mode="away" data-current="false"/);
  assert.match(html, /Applies at next restart/, 'the chosen-but-not-running mode says so');
});
