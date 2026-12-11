'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { REGISTRY_DIR, reloadSkills, parseSkillMd } = require('./skill-loader');

async function fetchSkillRegistry({
  registryUrl,
  registryDir = REGISTRY_DIR,
  fetchImpl = globalThis.fetch,
  allowlist = process.env.MEMDA_SKILL_REGISTRY_ALLOWLIST || '',
} = {}) {
  if (!registryUrl) throw new Error('registryUrl is required');
  if (typeof fetchImpl !== 'function') throw new Error('fetch is not available');

  const base = new URL(registryUrl);
  assertRegistryOriginAllowed(base, allowlist);
  const index = await readJson(fetchImpl, base, allowlist);
  const skills = Array.isArray(index.skills) ? index.skills : [];
  validateRegistryIndexUrls(skills, base, allowlist);
  const installed = [];
  const root = path.resolve(registryDir);
  fs.mkdirSync(root, { recursive: true });

  for (const entry of skills) {
    const name = safeName(entry.name || entry.id || '');
    if (!name) continue;
    const dir = path.join(root, name);
    fs.mkdirSync(dir, { recursive: true });

    if (entry.skillMd) {
      writeConfined(root, path.join(dir, 'SKILL.md'), String(entry.skillMd || ''));
    }
    for (const file of Array.isArray(entry.files) ? entry.files : []) {
      const rel = String(file.path || '').trim();
      if (!rel) continue;
      const content = file.content != null
        ? String(file.content)
        : await readText(fetchImpl, new URL(file.url || rel, base), allowlist);
      writeConfined(root, path.join(dir, rel), content);
    }

    const skillPath = path.join(dir, 'SKILL.md');
    if (!fs.existsSync(skillPath) && entry.url) {
      writeConfined(root, skillPath, await readText(fetchImpl, new URL(entry.url, base), allowlist));
    }
    if (!fs.existsSync(skillPath)) continue;

    parseSkillMd(fs.readFileSync(skillPath, 'utf8'));
    installed.push({ name, path: skillPath });
  }

  reloadSkills();
  return { ok: true, installed, count: installed.length };
}

async function readJson(fetchImpl, url, allowlist) {
  const text = await readText(fetchImpl, url, allowlist);
  return JSON.parse(text);
}

async function readText(fetchImpl, url, allowlist) {
  assertRegistryOriginAllowed(url, allowlist);
  const res = await fetchImpl(String(url));
  if (!res?.ok) throw new Error(`Failed to fetch ${url}: ${res?.status || 'unknown'}`);
  return res.text();
}

function writeConfined(root, target, content) {
  const abs = path.resolve(target);
  const rel = path.relative(root, abs);
  if (rel.startsWith('..') || path.isAbsolute(rel)) throw new Error(`Registry file escapes skill root: ${target}`);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, content, 'utf8');
}

function safeName(value) {
  return String(value || '').trim().replace(/^@skill\//, '').replace(/[^a-zA-Z0-9_.-]+/g, '-').replace(/^-+|-+$/g, '');
}

function registryOriginAllowed(url, allowlist = process.env.MEMDA_SKILL_REGISTRY_ALLOWLIST || '') {
  let origin;
  try {
    origin = new URL(String(url)).origin;
  } catch {
    return false;
  }
  return String(allowlist || '')
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean)
    .some((entry) => {
      try {
        return new URL(entry).origin === origin;
      } catch {
        return false;
      }
    });
}

function assertRegistryOriginAllowed(url, allowlist) {
  if (registryOriginAllowed(url, allowlist)) return;
  const error = new Error(`Skill registry origin is not allowlisted: ${new URL(String(url)).origin}`);
  error.code = 'REGISTRY_ORIGIN_FORBIDDEN';
  error.statusCode = 403;
  throw error;
}

function validateRegistryIndexUrls(skills, base, allowlist) {
  for (const entry of skills || []) {
    if (entry?.url) assertRegistryOriginAllowed(new URL(entry.url, base), allowlist);
    for (const file of Array.isArray(entry?.files) ? entry.files : []) {
      if (file?.content == null && file?.url) {
        assertRegistryOriginAllowed(new URL(file.url, base), allowlist);
      }
    }
  }
}

module.exports = { fetchSkillRegistry, registryOriginAllowed };
