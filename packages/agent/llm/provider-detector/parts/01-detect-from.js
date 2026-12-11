'use strict';
const S = require('../state');
const os = require('os');
const fsp = require('node:fs/promises');
const path = require('path');
const crypto = require('crypto');
// The platform seam's PATH lookup (`which`/`where`) replaces the spawned `which`.
const { where: whereOnPath } = require('@memda/shared/platform/shell.js');



// ── Helpers ─────────────────────────────────────────────────────────────

function maskKey(key) {
  if (!key || key.length < 12) return '***';
  return '\u2022\u2022\u2022\u2022' + key.slice(-4);
}

function execFileAsync(cmd, args, opts = {}) {
  return new Promise((resolve, reject) => {
    S.execFile(cmd, args, { timeout: 5000, ...opts }, (err, stdout, stderr) => {
      if (err) return reject(err);
      resolve({ stdout, stderr });
    });
  });
}

function parsePositiveInt(value, fallback) {
  const n = Number.parseInt(String(value || ''), 10);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

async function pathExists(filePath) {
  try { await fsp.access(filePath); return true; } catch { return false; }
}

function clonePlain(value) {
  return value == null ? value : JSON.parse(JSON.stringify(value));
}

function cacheFresh(entry, ttlMs, key) {
  return !!entry && entry.key === key && Date.now() - entry.at < ttlMs;
}

function hashValue(value) {
  if (!value) return '';
  return crypto.createHash('sha256').update(String(value)).digest('hex').slice(0, 12);
}

function resolveMlxPythonPath() {
  return process.env.MEMDA_MLX_PYTHON
    || process.env.MLX_PYTHON
    || path.join(os.homedir(), '.mlx-env', 'bin', 'python3');
}

function detectionCacheKey() {
  const envNames = [
    ...S.ENV_MAP.map(x => x.envVar),
    ...S.GATEWAY_ENV_MAP.map(x => x.envVar),
    'MLX_PYTHON',
    'MEMDA_MLX_PYTHON',
  ];
  return envNames.map(name => `${name}:${hashValue(process.env[name])}`).join('|');
}

// ── detectFromEnv ───────────────────────────────────────────────────────

function detectFromEnv() {
  const seen = new Set();
  const results = [];

  for (const { envVar, type, gateway } of S.ENV_MAP) {
    const value = process.env[envVar];
    if (!value) continue;
    if (seen.has(type)) continue;
    seen.add(type);
    results.push({
      type,
      source: `env:${envVar}`,
      keyPreview: maskKey(value),
      gateway,
    });
  }

  return results;
}

function detectGatewaysFromEnv() {
  const results = [];
  for (const { envVar, gatewayType } of S.GATEWAY_ENV_MAP) {
    const value = process.env[envVar];
    if (!value) continue;
    results.push({
      type: gatewayType,
      gatewayType,
      source: `env:${envVar}`,
      keyPreview: maskKey(value),
      requiresProvider: true,
    });
  }
  return results;
}

// ── detectFromConfigFiles ───────────────────────────────────────────────

async function detectFromConfigFiles() {
  const home = os.homedir();
  const results = [];

  // Claude config files
  const claudeConfigs = [
    path.join(home, '.claude', 'config.json'),
    path.join(home, '.claude.json'),
  ];
  for (const filePath of claudeConfigs) {
    if (await pathExists(filePath)) {
      results.push({ type: 'anthropic', source: `file:${filePath}` });
      break; // only add anthropic once
    }
  }

  // Ollama directory
  const ollamaDir = path.join(home, '.ollama');
  if (await pathExists(ollamaDir)) {
    results.push({ type: 'ollama', source: `directory:~/.ollama` });
  }

  return results;
}

// ── detectOllamaStatus ─────────────────────────────────────────────────

async function detectOllamaStatus() {
  const result = { installed: false, running: false, models: [], binaryPath: null };

  // Check if ollama binary exists on PATH (the platform seam's `where`, not a spawned `which`)
  try {
    const bin = whereOnPath('ollama');
    if (bin) {
      result.installed = true;
      result.binaryPath = bin;
    }
  } catch (_) {
    // PATH lookup failed — fall through to the common-paths check below
  }

  if (!result.installed) {
    const commonPaths = ['/usr/local/bin/ollama', '/opt/homebrew/bin/ollama'];
    for (const p of commonPaths) {
      if (await pathExists(p)) {
        result.installed = true;
        result.binaryPath = p;
        break;
      }
    }
  }

  // Check if server is running
  if (result.installed) {
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 3000);
      const resp = await fetch('http://localhost:11434/api/tags', {
        signal: controller.signal,
      });
      clearTimeout(timer);
      if (resp.ok) {
        result.running = true;
        const data = await resp.json();
        if (data.models && Array.isArray(data.models)) {
          result.models = data.models.map(m => m.name || m.model).filter(Boolean);
        }
      }
    } catch (_) {
      // Server not running or unreachable
    }
  }

  return result;
}

// ── recommendOllamaModel ───────────────────────────────────────────────

async function recommendOllamaModel() {
  const totalMemGB = os.totalmem() / (1024 ** 3);

  let freeSpaceGB = 0;
  try {
    const dfFlag = process.platform === 'darwin' ? '-g' : '-BG';
    const { stdout } = await execFileAsync('df', [dfFlag, '/']);
    // Parse second line of df output — available column is typically the 4th field
    const lines = stdout.trim().split('\n');
    if (lines.length >= 2) {
      const fields = lines[1].split(/\s+/);
      // On macOS `df -g`, fields: Filesystem 512-blocks Used Available Capacity ...
      // Available is index 3
      const avail = parseInt(fields[3], 10);
      if (!isNaN(avail)) freeSpaceGB = avail;
    }
  } catch (_) {
    freeSpaceGB = 0;
  }

  if (totalMemGB >= 32 && freeSpaceGB >= 20) {
    return { model: 'gemma4:26b', label: 'Gemma 4 26B MoE', size: '~17GB', tier: 'quality' };
  }
  if (freeSpaceGB >= 10) {
    return { model: 'gemma4:e4b', label: 'Gemma 4 E4B', size: '~10GB', tier: 'fast' };
  }

  return null;
}

// ── detectMLXStatus ─────────────────────────────────────────────────────

async function detectMLXStatus(options = {}) {
  const force = !!options.force;
  const result = { installed: false, models: [] };
  const mlxPython = resolveMlxPythonPath();
  const cacheKey = mlxPython;

  if (!force && cacheFresh(S._mlxStatusCache, S.MLX_DETECT_TTL_MS, cacheKey)) {
    S._cacheMetrics.hits += 1;
    return clonePlain(S._mlxStatusCache.value);
  }
  if (S._mlxStatusInFlight && S._mlxStatusInFlight.key === cacheKey) {
    return clonePlain(await S._mlxStatusInFlight.promise);
  }

  const promise = (async () => {
    S._cacheMetrics.misses += 1;
    if (!await pathExists(mlxPython)) return result;

    try {
      const { stdout } = await execFileAsync(mlxPython, ['-c', 'import mlx_lm; print("ok")'], { timeout: 10000 });
      if (stdout.trim() === 'ok') result.installed = true;
    } catch {
      return result;
    }

    // Find cached MLX models
    const cacheDir = path.join(os.homedir(), '.cache', 'huggingface', 'hub');
    if (await pathExists(cacheDir)) {
      try {
        const entries = (await fsp.readdir(cacheDir)).filter(d => d.startsWith('models--mlx-community--'));
        for (const e of entries) {
          const repo = e.replace('models--', '').replace('--', '/');
          result.models.push(repo);
        }
      } catch {}
    }

    return result;
  })();

  S._mlxStatusInFlight = { key: cacheKey, promise };
  try {
    const value = await promise;
    S._mlxStatusCache = { key: cacheKey, at: Date.now(), value: clonePlain(value) };
    return clonePlain(value);
  } finally {
    if (S._mlxStatusInFlight?.promise === promise) S._mlxStatusInFlight = null;
  }
}
exports.maskKey = maskKey;
exports.execFileAsync = execFileAsync;
exports.parsePositiveInt = parsePositiveInt;
exports.pathExists = pathExists;
exports.clonePlain = clonePlain;
exports.cacheFresh = cacheFresh;
exports.hashValue = hashValue;
exports.resolveMlxPythonPath = resolveMlxPythonPath;
exports.detectionCacheKey = detectionCacheKey;
exports.detectFromEnv = detectFromEnv;
exports.detectGatewaysFromEnv = detectGatewaysFromEnv;
exports.detectFromConfigFiles = detectFromConfigFiles;
exports.detectOllamaStatus = detectOllamaStatus;
exports.recommendOllamaModel = recommendOllamaModel;
exports.detectMLXStatus = detectMLXStatus;
