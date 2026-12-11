'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { fetchSkillRegistry, registryOriginAllowed } = require('../skills/skill-registry-fetch');

test('registryOriginAllowed requires an explicit exact origin allowlist', () => {
  assert.equal(registryOriginAllowed('https://registry.example/index.json', ''), false);
  assert.equal(registryOriginAllowed('https://registry.example/index.json', 'https://registry.example'), true);
  assert.equal(registryOriginAllowed('https://registry.example.evil/index.json', 'https://registry.example'), false);
  assert.equal(registryOriginAllowed('http://registry.example/index.json', 'https://registry.example'), false);
});

test('fetchSkillRegistry refuses an empty or off-origin allowlist before fetching', async () => {
  let calls = 0;
  const fetchImpl = async () => {
    calls += 1;
    return { ok: true, text: async () => '{"skills":[]}' };
  };

  await assert.rejects(
    fetchSkillRegistry({ registryUrl: 'https://registry.example/index.json', allowlist: '', fetchImpl }),
    (error) => error.code === 'REGISTRY_ORIGIN_FORBIDDEN' && error.statusCode === 403
  );
  await assert.rejects(
    fetchSkillRegistry({
      registryUrl: 'https://other.example/index.json',
      allowlist: 'https://registry.example',
      fetchImpl,
    }),
    (error) => error.code === 'REGISTRY_ORIGIN_FORBIDDEN' && error.statusCode === 403
  );
  assert.equal(calls, 0);
});

test('fetchSkillRegistry rejects cross-origin artifact URLs from an allowed index', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-registry-origin-'));
  try {
    const index = {
      skills: [{
        name: 'demo',
        skillMd: '---\nname: demo\ndescription: Demo\n---\n',
        files: [{ path: 'reference.md', url: 'https://other.example/reference.md' }],
      }],
    };
    const fetchImpl = async (url) => ({
      ok: true,
      text: async () => String(url).includes('index.json') ? JSON.stringify(index) : 'content',
    });

    await assert.rejects(
      fetchSkillRegistry({
        registryUrl: 'https://registry.example/index.json',
        registryDir: dir,
        allowlist: 'https://registry.example',
        fetchImpl,
      }),
      (error) => error.code === 'REGISTRY_ORIGIN_FORBIDDEN'
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
