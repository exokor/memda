'use strict';

// Verbatim-moved out of
// handleMemdaApi (api-memda.js). This is the ops/admin catch-all: service
// alerts, scheduler/mlx/local-engine diagnostics, brain backups + storage
// location, decision confidence + actions approve/reject, the
// agent-to-agent pairing protocol, memda-config.json GET/PUT, and the
// facts/entities/repair/export utility routes. All genuinely "operate the
// Memda instance" surfaces rather than user-facing assistant features, so
// they're one honest module even though the original routes were scattered
// across ~10 non-adjacent ranges (dispatch calls for already-extracted
// families — slack/gws/mcp/setup/skills/shadow/eval/telemetry/provider/
// permissions — sit between them and are untouched). This single dispatch
// call replaces all of those ranges; each `require('./x')` becomes
// `require('../x')` and `path.join(__dirname, 'memda-config.json')` becomes
// `path.join(__dirname, '..', 'memda-config.json')` since this module lives
// in http/.
const path = require('path');
const { jsonResponse, readBody } = require('./api-utils');
// Shared backup-retention policy — the same pure module brain.js prunes with.
const backupRetention = require('@memda/shared/backup-retention');

// The brain DB's LOGICAL size: page_count * page_size, read over the connection brain.js
// already owns (no second connection, no checkpoint, no journal_mode change). The brain runs
// journal_mode=WAL, so while its connection is open the main file can be one 4096-byte page
// with every row still in `-wal` (measured: main 4096 B, `-wal` ~11 MB after boot+seed), which
// is why fs.stat(main file) alternates between "4.0 KB" and the full size depending on when a
// checkpoint last ran. Returns null (never throws) when the brain is not initialised, so the
// caller falls back to the main file's byte count.
function brainLogicalSize(brain) {
  try {
    const d = typeof brain.getDb === 'function' ? brain.getDb() : null;
    if (!d) return null;
    const n = d.pragma('page_count', { simple: true });
    const s = d.pragma('page_size', { simple: true });
    return Number.isFinite(n) && Number.isFinite(s) ? n * s : null;
  } catch { /* expected: brain not initialised — getDb() throws until initDb() ran, and the caller then reports the main file's size */ return null; }
}

function handleAdminApi(req, res, url, deps) {
  const {
    brain,
    ensureBrainInit,
    fsp,
    listBackupFiles,
    ownerClient,
    parseLimit,
    projectedListResponse,
    readBrain,
    respondWithApiRead,
    writeBrain,
  } = deps;
  const p = url.pathname;
  const m = req.method;
  const params = url.searchParams;

  // GET /api/memda/alerts — service alerts (auth failures, skill disabled, update available)
  if (p === '/api/memda/alerts' && m === 'GET') {
    try {
      res.setHeader('Cache-Control', 'no-store, max-age=0');
      const { getServiceAlerts } = require('../skills/skill-planner');
      const { buildServiceHealth } = require('../lib/service-health');
      const { getProviderHealthStatus } = require('../llm/provider-health-state');
      const alerts = getServiceAlerts();
      let activeProvider = '';
      let activeModel = '';
      try {
        activeProvider = brain?.getKv?.('memda_provider') || activeProvider;
        activeModel = brain?.getKv?.('memda_model') || activeModel;
      } catch { /* expected: brain.getKv of memda_provider/memda_model — throws while the brain DB is not initialized; the env-derived activeProvider/activeModel already assigned above feed the health summary */ }
      const summary = buildServiceHealth(alerts, {
        activeProvider,
        activeModel,
        providerStatus: getProviderHealthStatus(activeProvider, activeModel),
      });
      return jsonResponse(res, { alerts, summary }), true;
    } catch (e) {
      return jsonResponse(res, { alerts: [], error: e.message }), true;
    }
  }
  // DELETE /api/memda/alerts/:id — dismiss an alert
  if (p.startsWith('/api/memda/alerts/') && m === 'DELETE') {
    // dismissServiceAlert is now async (brainWrite-routed) —
    // an async IIFE so the write is awaited (and its rejection caught) instead of
    // fired-and-forgotten with an unhandled rejection.
    (async () => {
      try {
        const alertId = decodeURIComponent(p.split('/api/memda/alerts/')[1]);
        if (alertId.startsWith('provider_status:')) {
          const { clearProviderHealthStatus, parseProviderStatusIssueId } = require('../llm/provider-health-state');
          const target = parseProviderStatusIssueId(alertId);
          if (target) clearProviderHealthStatus(target);
        } else {
          const { dismissServiceAlert } = require('../skills/skill-planner');
          await dismissServiceAlert(alertId);
        }
        jsonResponse(res, { ok: true });
      } catch (e) {
        jsonResponse(res, { error: e.message }, 500);
      }
    })();
    return true;
  }
  // POST /api/memda/alerts — RAISE a machine-level service alert (CTM's LAN listener
  // reports a bind failure here so the owner sees and can dismiss it). Body: `{service, type, title?,
  // message?}`. `addServiceAlert` owns dedup (`{service,type}`) and the 20-row cap; the write is
  // brainWrite-routed through skill-planner's shim, exactly like the GET/DELETE siblings above. The
  // whole `/api/memda/*` family already sits behind `S.isAuthorizedRequest` (loopback or the admin
  // bearer — http/auth.js), so this route needs no second guard. `deps.addServiceAlert` is a test seam.
  if (p === '/api/memda/alerts' && m === 'POST') {
    readBody(req).then(async (body) => {
      const data = typeof body === 'string' ? JSON.parse(body) : (body && typeof body === 'object' ? body : {});
      const service = typeof data.service === 'string' ? data.service.trim() : '';
      const type = typeof data.type === 'string' ? data.type.trim() : '';
      if (!service || !type || service.length > 64 || type.length > 64) {
        return jsonResponse(res, { error: 'service and type are required (≤64 chars each)' }, 400);
      }
      const title = typeof data.title === 'string' ? data.title.slice(0, 200) : '';
      const message = typeof data.message === 'string' ? data.message.slice(0, 500) : '';
      const add = typeof deps.addServiceAlert === 'function'
        ? deps.addServiceAlert
        : require('../skills/skill-planner').addServiceAlert;
      await add({ service, type, title, message });
      jsonResponse(res, { ok: true });
    }).catch((e) => jsonResponse(res, { error: e.message }, 500));
    return true;
  }
  // GET /api/memda/scheduler — scheduler observability
  if (p === '/api/memda/scheduler' && m === 'GET') {
    const { Scheduler } = require('../lib/scheduler');
    const sched = Scheduler.getInstance();
    if (!sched) return jsonResponse(res, { error: 'Scheduler not running' }, 503), true;
    return jsonResponse(res, {
      uptime: sched.uptime(),
      tickMs: sched._tickMs,
      jobs: sched.getState(),
      pools: sched.getPoolState(),
      metrics: sched.getMetrics(),
    }), true;
  }
  // GET /api/memda/mlx-status — check if MLX is installed and which models are cached
  if (p === '/api/memda/mlx-status' && m === 'GET') {
    const { detectMLXStatus } = require('../llm/provider-detector');
    detectMLXStatus()
      .then(status => jsonResponse(res, status))
      .catch(err => jsonResponse(res, { installed: false, models: [], error: err.message }));
    return true;
  }
  // POST /api/memda/local-engine — set preferred local inference engine (ollama or mlx)
  if (p === '/api/memda/local-engine' && m === 'POST') {
    readBody(req).then(async body => {
      const { engine } = typeof body === 'string' ? JSON.parse(body) : body;
      if (engine !== 'ollama' && engine !== 'mlx') {
        return jsonResponse(res, { error: 'Invalid engine. Must be "ollama" or "mlx"' }, 400);
      }
      await ownerClient().setBrainMetadata('local_engine', engine, { timeoutMs: 5000 });
      console.log(`[api-memda] Local engine set to: ${engine}`);
      jsonResponse(res, { engine, saved: true });
    }).catch(err => jsonResponse(res, { error: err.message }, 500));
    return true;
  }
  // GET /api/memda/backups — list brain backups
  if (p === '/api/memda/backups' && m === 'GET') {
    if (!brain) return jsonResponse(res, { error: 'Brain not available' }, 503), true;
    (async () => {
    try {
      const dbPath = brain.getDbPath();
      let dbSize = 0;
      try { dbSize = (await fsp.stat(dbPath)).size; } catch { /* expected: fs.stat of the brain DB path — ENOENT before the first brain write creates the file; the response carries dbSize:0 */ }
      // The logical size is checkpoint-independent, so it is the honest answer while the
      // daemon's WAL connection is open; the byte count stays the fallback.
      const logicalSize = brainLogicalSize(brain);
      const useLogicalSize = Number.isFinite(logicalSize);
      const info = typeof brain.getBackupDirInfo === 'function'
        ? brain.getBackupDirInfo()
        : { backup_dir: brain.BACKUP_DIR };
      const backups = await listBackupFiles(info.backup_dir || brain.BACKUP_DIR);
      jsonResponse(res, {
        data: {
          backups,
          db_path: dbPath,
          data_dir: path.dirname(dbPath),
          backup_dir: info.backup_dir || brain.BACKUP_DIR,
          default_backup_dir: info.default_backup_dir || '',
          configured_backup_dir: info.configured_backup_dir || '',
          backup_dir_source: info.source || 'default',
          db_size: useLogicalSize ? logicalSize : dbSize,
          db_size_basis: useLogicalSize ? 'logical' : 'file',
        },
      });
    } catch (e) { jsonResponse(res, { error: e.message }, 500); }
    })();
    return true;
  }

  // GET /api/memda/storage — current Memda data and backup locations
  if (p === '/api/memda/storage' && m === 'GET') {
    if (!brain) return jsonResponse(res, { error: 'Brain not available' }, 503), true;
    try {
      if (ensureBrainInit) ensureBrainInit();
      const dbPath = brain.getDbPath();
      const info = typeof brain.getBackupDirInfo === 'function'
        ? brain.getBackupDirInfo()
        : { backup_dir: brain.BACKUP_DIR };
      jsonResponse(res, {
        data: {
          db_path: dbPath,
          data_dir: path.dirname(dbPath),
          backup_dir: info.backup_dir || brain.BACKUP_DIR,
          default_backup_dir: info.default_backup_dir || '',
          configured_backup_dir: info.configured_backup_dir || '',
          backup_dir_source: info.source || 'default',
        },
      });
    } catch (e) { jsonResponse(res, { error: e.message }, 500); }
    return true;
  }

  // PUT /api/memda/storage/backup-dir — update Memda-owned backup directory
  if (p === '/api/memda/storage/backup-dir' && m === 'PUT') {
    if (!brain || !ensureBrainInit()) return jsonResponse(res, { error: 'Brain not available' }, 503), true;
    readBody(req, 32 * 1024)
      .then(async (body) => {
        const result = await writeBrain('setBackupDir', [body.backup_dir || '', {
          persist: true,
          moveExisting: !!body.move_existing,
        }]);
        jsonResponse(res, { data: result });
      })
      .catch((e) => jsonResponse(res, { error: e.message }, 400));
    return true;
  }

  // GET /api/memda/storage/backup-retention — the retention window plus the backups it expires.
  // Read-only: never deletes a file (the scheduler's cleanOldBackups owns deletion).
  if (p === '/api/memda/storage/backup-retention' && m === 'GET') {
    if (!brain) return jsonResponse(res, { error: 'Brain not available' }, 503), true;
    (async () => {
      try {
        if (ensureBrainInit) ensureBrainInit();
        const info = brain.getBackupRetentionInfo();
        const dirInfo = typeof brain.getBackupDirInfo === 'function' ? brain.getBackupDirInfo() : {};
        const rows = await listBackupFiles(dirInfo.backup_dir || brain.BACKUP_DIR);
        jsonResponse(res, { data: { ...info, expiring: backupRetention.selectExpiredBackups(rows, info.retention_days).map((r) => r.name) } });
      } catch (e) { jsonResponse(res, { error: e.message }, 500); }
    })();
    return true;
  }

  // PUT /api/memda/storage/backup-retention — persist a validated retention window.
  if (p === '/api/memda/storage/backup-retention' && m === 'PUT') {
    if (!brain || !ensureBrainInit()) return jsonResponse(res, { error: 'Brain not available' }, 503), true;
    readBody(req, 32 * 1024)
      .then(async (body) => {
        const parsed = backupRetention.parseRetentionDaysInput(body.retention_days);
        if (!parsed.ok) {
          return jsonResponse(res, { error: 'retention_days_invalid', min: 1, max: 365 }, 400);
        }
        await writeBrain('setBackupRetentionDays', [parsed.days]);
        const info = brain.getBackupRetentionInfo();
        const dirInfo = typeof brain.getBackupDirInfo === 'function' ? brain.getBackupDirInfo() : {};
        const rows = await listBackupFiles(dirInfo.backup_dir || brain.BACKUP_DIR);
        jsonResponse(res, { data: { ...info, expiring: backupRetention.selectExpiredBackups(rows, info.retention_days).map((r) => r.name) } });
      })
      .catch((e) => jsonResponse(res, { error: e.message }, 400));
    return true;
  }

  // POST /api/memda/backups — create brain backup
  if (p === '/api/memda/backups' && m === 'POST') {
    if (!brain || !ensureBrainInit()) return jsonResponse(res, { error: 'Brain not available' }, 503), true;
    // createBackup is async (non-blocking incremental backup) — resolve before responding.
    Promise.resolve()
      .then(() => ownerClient().createBackup('manual', { timeoutMs: 10 * 60 * 1000 }))
      .then((result) => jsonResponse(res, { data: result }))
      .catch((e) => jsonResponse(res, { error: e.message }, 500));
    return true;
  }

  // DELETE /api/memda/backups/:name
  const brainBackupDelete = p.match(/^\/api\/memda\/backups\/(.+)$/);
  if (brainBackupDelete && m === 'DELETE') {
    if (!brain) return jsonResponse(res, { error: 'Brain not available' }, 503), true;
    Promise.resolve().then(async () => {
      await writeBrain('deleteBackup', [decodeURIComponent(brainBackupDelete[1])]);
      jsonResponse(res, { data: { ok: true } });
    }).catch(e => jsonResponse(res, { error: e.message }, 500));
    return true;
  }
  // GET /api/memda/exchanges
  if (p === '/api/memda/exchanges' && m === 'GET') {
    if (!brain) return jsonResponse(res, { error: 'Brain module not available' }, 503), true;
    return respondWithApiRead(
      res,
      readBrain('listExchanges', [{ limit: parseLimit(params, 50), view: 'meta' }]),
      projectedListResponse,
    );
  }
  // GET /api/memda/config — read memda-config.json
  if (p === '/api/memda/config' && m === 'GET') {
    (async () => {
    try {
      const cfgPath = path.join(__dirname, '..', 'memda-config.json');
      let cfg;
      try { cfg = JSON.parse(await fsp.readFile(cfgPath, 'utf8')); }
      catch (error) {
        if (error.code === 'ENOENT') return jsonResponse(res, { data: {} });
        throw error;
      }
      // Redact tokens — only send whether they're set (show last 4 chars if long enough).
      // EVERY channel block's bot_token is redacted, not just the live channels': an
      // existing config file can still carry a retired channel's block (removed
      // slack_dm), and its token must never be echoed back in clear.
      const safe = JSON.parse(JSON.stringify(cfg));
      const redact = (t) => t && t.length > 8 ? '••••' + t.slice(-4) : '••••';
      if (safe.channels && typeof safe.channels === 'object') {
        for (const block of Object.values(safe.channels)) {
          if (block && typeof block === 'object' && block.bot_token) block.bot_token = redact(String(block.bot_token));
        }
      }
      return jsonResponse(res, { data: safe });
    } catch (e) {
      return jsonResponse(res, { error: e.message }, 500);
    }
    })();
    return true;
  }
  // PUT /api/memda/config — update memda-config.json (partial merge)
  if (p === '/api/memda/config' && m === 'PUT') {
    return readBody(req).then(async body => {
      try {
        const cfgPath = path.join(__dirname, '..', 'memda-config.json');
        let cfg = {};
        try { cfg = JSON.parse(await fsp.readFile(cfgPath, 'utf8')); }
        catch (error) { if (error.code !== 'ENOENT') throw error; }
        // Deep merge channels
        if (body.channels) {
          if (!cfg.channels) cfg.channels = {};
          for (const [ch, val] of Object.entries(body.channels)) {
            if (!cfg.channels[ch]) cfg.channels[ch] = {};
            for (const [k, v] of Object.entries(val)) {
              // Skip redacted token values (don't overwrite real token with masked one)
              if (typeof v === 'string' && v.startsWith('••••')) continue;
              cfg.channels[ch][k] = v;
            }
          }
        }
        // Merge shadow config
        if (body.shadow) {
          if (!cfg.shadow) cfg.shadow = {};
          for (const [k, v] of Object.entries(body.shadow)) {
            cfg.shadow[k] = v;
          }
        }
        // Merge adapters.imessage only — ctm/slack
        // adapter keys are out of scope for this change and are ignored if present.
        if (body.adapters && body.adapters.imessage) {
          const incoming = body.adapters.imessage;
          if (Object.prototype.hasOwnProperty.call(incoming, 'enabled') && typeof incoming.enabled !== 'boolean') {
            jsonResponse(res, { error: 'invalid_adapters_imessage', detail: 'enabled must be a boolean' }, 400);
            return;
          }
          let services;
          if (Object.prototype.hasOwnProperty.call(incoming, 'services')) {
            const allowed = ['iMessage', 'SMS', 'RCS'];
            if (!Array.isArray(incoming.services) || incoming.services.length === 0) {
              jsonResponse(res, { error: 'invalid_adapters_imessage', detail: 'services must be a non-empty array' }, 400);
              return;
            }
            const seen = new Set();
            services = [];
            for (const raw of incoming.services) {
              const canonical = allowed.find(a => a.toLowerCase() === String(raw).toLowerCase());
              if (!canonical) {
                jsonResponse(res, { error: 'invalid_adapters_imessage', detail: `unknown service: ${raw}` }, 400);
                return;
              }
              if (!seen.has(canonical)) { seen.add(canonical); services.push(canonical); }
            }
          }
          if (!cfg.adapters) cfg.adapters = {};
          if (!cfg.adapters.imessage) cfg.adapters.imessage = {};
          if (Object.prototype.hasOwnProperty.call(incoming, 'enabled')) cfg.adapters.imessage.enabled = incoming.enabled;
          if (services) cfg.adapters.imessage.services = services;
        }
        await fsp.writeFile(cfgPath, JSON.stringify(cfg, null, 2), { mode: 0o600 });
        jsonResponse(res, { ok: true, message: 'Config saved. Restart Memda for changes to take effect.' });
      } catch (e) {
        jsonResponse(res, { error: e.message }, 500);
      }
    }).catch(e => jsonResponse(res, { error: e.message }, 500));
    return true;
  }
  // GET /api/memda/facts/stale
  if (p === '/api/memda/facts/stale' && m === 'GET') {
    try {
      const { detectStaleFacts } = require('../extraction/contradiction');
      const limit = parseInt(params.get('limit') || '50', 10);
      const data = detectStaleFacts(limit);
      return jsonResponse(res, { data }), true;
    } catch (err) {
      return jsonResponse(res, { error: err.message }, 500), true;
    }
  }

  // POST /api/memda/entities/learn
  if (p === '/api/memda/entities/learn' && m === 'POST') {
    readBody(req).then(async body => {
      try {
        const { learnEntitiesFromText } = require('../extraction/entity-normalizer');
        const ownerName = brain ? await readBrain('getOwnerName') : 'owner';
        const data = learnEntitiesFromText(body.text || '', ownerName);
        jsonResponse(res, { data });
      } catch (err) {
        jsonResponse(res, { error: err.message }, 500);
      }
    });
    return true;
  }

  // POST /api/memda/entities/update-confidence
  if (p === '/api/memda/entities/update-confidence' && m === 'POST') {
    try {
      const { updateEntityConfidence } = require('../extraction/entity-normalizer');
      const data = updateEntityConfidence();
      return jsonResponse(res, { data }), true;
    } catch (err) {
      return jsonResponse(res, { error: err.message }, 500), true;
    }
  }

  // GET /api/memda/repair/scan
  if (p === '/api/memda/repair/scan' && m === 'GET') {
    try {
      const { scanIntegrity } = require('../utils/repair');
      const data = scanIntegrity();
      return jsonResponse(res, { data }), true;
    } catch (err) {
      return jsonResponse(res, { error: err.message }, 500), true;
    }
  }

  // POST /api/memda/repair/prune
  if (p === '/api/memda/repair/prune' && m === 'POST') {
    readBody(req).then(body => {
      try {
        const { pruneOrphanedRefs } = require('../utils/repair');
        const data = pruneOrphanedRefs();
        jsonResponse(res, { data });
      } catch (err) {
        jsonResponse(res, { error: err.message }, 500);
      }
    });
    return true;
  }

  // POST /api/memda/repair/rebuild-index
  if (p === '/api/memda/repair/rebuild-index' && m === 'POST') {
    readBody(req).then(body => {
      try {
        const { rebuildMemoryIndex } = require('../utils/repair');
        const data = rebuildMemoryIndex();
        jsonResponse(res, { data });
      } catch (err) {
        jsonResponse(res, { error: err.message }, 500);
      }
    });
    return true;
  }

  // GET /api/memda/export
  if (p === '/api/memda/export' && m === 'GET') {
    try {
      const { exportBrain } = require('../utils/exporter');
      const domain = params.get('domain') || undefined;
      const data = exportBrain({ domain });
      return jsonResponse(res, { data }), true;
    } catch (err) {
      return jsonResponse(res, { error: err.message }, 500), true;
    }
  }

  return false;
}

module.exports = { handleAdminApi };
