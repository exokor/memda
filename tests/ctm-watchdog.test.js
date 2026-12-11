'use strict';
// tools/ctm-watchdog.sh — one tick per run, driven with fake systemctl/curl/pgrep on disk.
// Never touches a real service manager or port: every binary is injected through env.
const { test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..');
const { binScript } = require('../packages/shared/repo-root');
const SCRIPT = binScript('ctm-watchdog.sh', __dirname, { root: ROOT });
let dir;

function fake(name, body) {
  const p = path.join(dir, name);
  fs.writeFileSync(p, `#!/usr/bin/env bash\necho "${name} $*" >> "${dir}/calls"\n${body}\n`, { mode: 0o755 });
  return p;
}

// world: { state, enterUs, livez:boolean, memdaRunning:boolean, migrating:boolean }
function tick(world, extraEnv = {}) {
  const show = `if [[ "$*" == *ActiveState* ]]; then echo ${world.state}; fi
if [[ "$*" == *ActiveEnterTimestampMonotonic* ]]; then echo ${world.enterUs ?? 0}; fi
exit 0`;
  const env = {
    PATH: process.env.PATH,
    HOME: dir,
    CTM_WATCHDOG_STATE_DIR: path.join(dir, 'state'),
    CTM_WATCHDOG_HOLD: path.join(dir, 'hold'),
    CTM_WATCHDOG_SYSTEMCTL: fake('systemctl', show),
    CTM_WATCHDOG_CURL: fake('curl', `if [[ "$*" == *livez* ]]; then exit ${world.livez ? 0 : 7}; fi
if [[ "$*" == *services/status* ]]; then echo '{"ok":true,"memda":{"running":${world.memdaRunning ? 'true' : 'false'}}}'; fi
exit 0`),
    CTM_WATCHDOG_PGREP: fake('pgrep', `exit ${world.migrating ? 0 : 1}`),
    CTM_WATCHDOG_UPTIME_S: '100000',
    ...extraEnv,
  };
  const r = spawnSync('bash', [SCRIPT], { env, encoding: 'utf8', timeout: 10000 });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout;
}
const calls = () => (fs.existsSync(path.join(dir, 'calls')) ? fs.readFileSync(path.join(dir, 'calls'), 'utf8') : '');
const mutations = () => calls().split('\n').filter((l) => /systemctl .*(start|restart)|curl .*-X POST/.test(l));

beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-wd-')); });
afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

test('a stopped unit is started on the second consecutive inactive tick, not the first', () => {
  const w = { state: 'inactive', livez: false, memdaRunning: true };
  tick(w);
  assert.deepEqual(mutations(), []);
  const out = tick(w);
  assert.match(out, /action: start ctm\.service \(was inactive\)/);
  assert.equal(mutations().length, 1);
  assert.match(mutations()[0], /systemctl --user start --no-block ctm\.service/);
  assert.match(calls(), /systemctl --user reset-failed ctm\.service/);
});

test('an active-then-inactive blip resets the down count', () => {
  tick({ state: 'inactive' });
  tick({ state: 'active', livez: true, memdaRunning: true });
  tick({ state: 'inactive' });
  assert.deepEqual(mutations(), []);
});

test('transitional states never act (a restart in flight is not raced)', () => {
  for (const state of ['activating', 'deactivating', 'reloading', 'activating']) tick({ state });
  assert.deepEqual(mutations(), []);
});

test('hold file and a running migrate/cutover both suppress every action', () => {
  fs.writeFileSync(path.join(dir, 'hold'), '');
  for (let i = 0; i < 4; i++) assert.match(tick({ state: 'failed' }), /held by/);
  fs.rmSync(path.join(dir, 'hold'));
  for (let i = 0; i < 4; i++) assert.match(tick({ state: 'failed', migrating: true }), /migrate\/cutover is running/);
  assert.deepEqual(mutations(), []);
});

test('hung: restart only after 5 failed /livez ticks past the startup grace', () => {
  const young = { state: 'active', enterUs: (100000 - 60) * 1e6, livez: false };
  for (let i = 0; i < 6; i++) assert.match(tick(young), /startup grace/);
  assert.deepEqual(mutations(), []);
  const old = { state: 'active', enterUs: 1e6, livez: false };
  for (let i = 0; i < 4; i++) tick(old);
  assert.deepEqual(mutations(), []);
  assert.match(tick(old), /action: restart ctm\.service/);
  assert.match(mutations()[0], /systemctl --user restart --no-block ctm\.service/);
});

test('Memda stopped for 3 ticks is started through the CTM API', () => {
  const w = { state: 'active', livez: true, memdaRunning: false };
  tick(w); tick(w);
  assert.deepEqual(mutations(), []);
  assert.match(tick(w), /action: start Memda/);
  assert.match(mutations()[0], /curl .*-X POST .*\/api\/start\/memda/);
});

test('rate limit: at most 3 actions per hour, then it gives up loudly', () => {
  const w = { state: 'failed' };
  const env = { CTM_WATCHDOG_DOWN_TICKS: '1' };
  for (let i = 0; i < 3; i++) tick(w, { ...env, CTM_WATCHDOG_NOW: String(1000 + i) });
  assert.equal(mutations().length, 3);
  assert.match(tick(w, { ...env, CTM_WATCHDOG_NOW: '1100' }), /giving up/);
  assert.equal(mutations().length, 3);
  tick(w, { ...env, CTM_WATCHDOG_NOW: String(1000 + 3601) });
  assert.equal(mutations().length, 4, 'the window frees after an hour');
});
