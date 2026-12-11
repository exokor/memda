#!/usr/bin/env node
'use strict';

// One-shot OWNER CLI that
// records session-image manifests for prompts sent before manifest recording existed.
//
// The phone composer (public/m/app.js:11690 mobileAttachmentReference) puts the attachment's
// absolute host path into the prompt text (`[Image #N: "<path>"]`) and delivers it through
// session.send_message; that lane recorded no manifest, so those turns carry no `image_refs`, the
// hub client falls back to the host-relative `/api/images/file/<name>`, and the card is a permanent
// "Restoring image…" — the motivating case. Manifest recording fixes every NEW send; this fixes the
// ones already stored.
//
//   node packages/ctm/bin/backfill-phone-image-refs.js --session <ctm-id> \
//     --base-url http://127.0.0.1:3456 [--dry-run] [--db <path>]
//
// Run it on the OWNER box (the host that owns the images dir). It reads the conversation through
// that box's own HTTP API — paging `offset`/`next_offset` while `has_more` — and for every `user`
// row that references a host image but carries no `image_refs`, records one manifest via
// db.recordSessionImageRefs. Idempotent: rows that already carry image_refs are counted as skipped
// and never re-recorded. The database is only ever READ (the manifest lands under
// DATA_DIR/session-images/<sid>/), so both handles are opened read-only.
//
// This is deliberately explicit — nothing backfills at boot or in the conversation reader.

const path = require('node:path');
const { extractHostImagePathRefs } = require('../lib/prompt-image-path-refs');

const USAGE = 'usage: node bin/backfill-phone-image-refs.js --session <ctm-id> --base-url <url> [--dry-run] [--db <path>]';
const PAGE_LIMIT = 500;
const MAX_PAGES = 200;

function parseArgs(argv) {
  const args = { session: '', baseUrl: '', dbPath: '', dryRun: false, help: false };
  for (let index = 0; index < argv.length; index += 1) {
    const token = String(argv[index]);
    if (token === '--dry-run') args.dryRun = true;
    else if (token === '--session') args.session = String(argv[index += 1] || '');
    else if (token === '--base-url') args.baseUrl = String(argv[index += 1] || '');
    else if (token === '--db') args.dbPath = String(argv[index += 1] || '');
    else if (token === '--help' || token === '-h') args.help = true;
    else throw new Error(`unknown argument: ${token}\n${USAGE}`);
  }
  return args;
}

// The row's prompt text: the HTTP projection serves `text` (string or content parts).
function _rowText(row) {
  const raw = row && (row.text !== undefined ? row.text : row.content);
  if (typeof raw === 'string') return raw;
  if (Array.isArray(raw)) {
    return raw.map((part) => (typeof part === 'string' ? part : (part && (part.text || part.content)) || ''))
      .filter(Boolean).join('\n');
  }
  if (raw && typeof raw === 'object') return String(raw.text || raw.content || '');
  return '';
}

// The projection wraps its page in the v2 conversation envelope, so `messages` can sit at the top
// level or under `result`; the page metadata rides with wherever the list was found.
function _pageOf(body) {
  if (!body || typeof body !== 'object') return { messages: [], meta: {} };
  const result = body.result && typeof body.result === 'object' ? body.result : null;
  if (Array.isArray(body.messages)) return { messages: body.messages, meta: body };
  if (result && Array.isArray(result.messages)) return { messages: result.messages, meta: result };
  return { messages: [], meta: body };
}

function _openOwnerStore(dbPath) {
  // No CTM_PROCESS_ROLE here on purpose, mirroring bin/repair-resume-echo-titles.js:40: this script
  // never calls db.js initDb() — it opens the sqlite files itself and only calls the pure manifest
  // writer on that handle — so the process identity CTM_PROCESS_ROLE exists for has no reader here,
  // and a raw `process.env.CTM_*` touch would need a lint/flag-read-baseline.json entry.
  const Database = require('better-sqlite3');
  const dbModule = require('../db');
  const { resolveDomainDbPath } = require('../lib/domain-db-paths');
  const basePath = path.resolve(dbPath || dbModule.getBaseDbPath());
  const base = new Database(basePath, { readonly: true, fileMustExist: true });
  let core = base;
  try {
    let flipped = false;
    try {
      const row = base.prepare('SELECT value FROM settings WHERE key = ?').get('domain_routing_flip:core');
      flipped = !!row && JSON.parse(row.value) === 'flipped';
    } catch { /* expected: no settings table/row yet, so the base file owns the core domain */ }
    const corePath = resolveDomainDbPath('core', basePath, { flipped });
    if (path.resolve(corePath) !== basePath) {
      core = new Database(corePath, { readonly: true, fileMustExist: true });
    }
  } catch (error) {
    base.close();
    throw error;
  }
  const imagesDir = dbModule.DEFAULT_IMAGES_DIR;
  return {
    imagesDir,
    recordSessionImageRefs: (data) => dbModule.recordSessionImageRefsOnHandle(core, data, { imagesDir }),
    close: () => {
      if (core !== base) {
        try { core.close(); } catch { /* expected: a read-only handle's close is best-effort */ }
      }
      try { base.close(); } catch { /* expected: a read-only handle's close is best-effort */ }
    },
  };
}

// deps (all optional — the test injects them so no real DB or network is needed):
//   fetch                   fetch implementation (default globalThis.fetch)
//   db                      db module double exposing `DEFAULT_IMAGES_DIR` + `recordSessionImageRefs`
//   imagesDir               images dir to contain against (default: db.DEFAULT_IMAGES_DIR)
//   store                   pre-built { imagesDir, recordSessionImageRefs, close } facade
//   out                     writable stream for the report lines (default process.stdout)
function _storeFor(deps, dbPath) {
  if (deps.store) return deps.store;
  const dbModule = deps.db;
  if (dbModule && typeof dbModule.recordSessionImageRefs === 'function') {
    return {
      imagesDir: deps.imagesDir || dbModule.DEFAULT_IMAGES_DIR,
      recordSessionImageRefs: (data) => dbModule.recordSessionImageRefs(data),
      close: () => {},
    };
  }
  return _openOwnerStore(dbPath);
}

async function run(argv, deps = {}) {
  const out = deps.out || process.stdout;
  const args = parseArgs(Array.isArray(argv) ? argv : []);
  if (args.help) {
    out.write(`${USAGE}\n`);
    return 0;
  }
  if (!args.session) throw new Error(`--session is required\n${USAGE}`);
  if (!args.baseUrl) throw new Error(`--base-url is required\n${USAGE}`);
  const baseUrl = args.baseUrl.replace(/\/+$/, '');
  const fetchImpl = deps.fetch || globalThis.fetch;
  if (typeof fetchImpl !== 'function') throw new Error('no fetch implementation available');

  const store = _storeFor(deps, args.dbPath);
  let recorded = 0;
  let skipped = 0;
  try {
    let offset = 0;
    for (let page = 1; ; page += 1) {
      if (page > MAX_PAGES) throw new Error(`page cursor did not reach the end after ${MAX_PAGES} pages`);
      const url = `${baseUrl}/api/session/messages?id=${encodeURIComponent(args.session)}&limit=${PAGE_LIMIT}&offset=${offset}`;
      const response = await fetchImpl(url);
      if (!response || response.ok !== true) {
        throw new Error(`GET ${url} failed: ${(response && response.status) || 'no response'}`);
      }
      const { messages, meta } = _pageOf(await response.json());
      for (const row of messages) {
        if (!row || String(row.role || '') !== 'user') continue;
        const text = _rowText(row);
        if (!text) continue;
        const images = await extractHostImagePathRefs(text, { imagesDir: store.imagesDir });
        if (!images.length) continue;
        const stamp = String(row.timestamp || row.created_at || row.ts || '');
        if (Array.isArray(row.image_refs) && row.image_refs.length) {
          skipped += images.length;
          out.write(`${stamp} recorded=0 skipped=${images.length}\n`);
          continue;
        }
        if (!args.dryRun) {
          try {
            await store.recordSessionImageRefs({ sessionId: args.session, submittedAt: row.timestamp, promptText: text, images });
          } catch (error) {
            // REPORT: a failed write is the CLI's exit-1 condition (a partial backfill must not look clean).
            process.stderr.write(`backfill-phone-image-refs: write failed for ${stamp}: ${(error && (error.code || error.message)) || 'unknown'}\n`);
            return 1;
          }
        }
        recorded += images.length;
        out.write(`${stamp} recorded=${images.length} skipped=0\n`);
      }
      if (meta.has_more !== true) break;
      const next = Number(meta.next_offset);
      if (!Number.isFinite(next) || next <= offset) throw new Error('page cursor did not advance');
      offset = next;
    }
    out.write(`total recorded=${recorded} skipped=${skipped}${args.dryRun ? ' (dry-run: nothing written)' : ''}\n`);
    return 0;
  } finally {
    if (typeof store.close === 'function') store.close();
  }
}

if (require.main === module) {
  run(process.argv.slice(2))
    .then((code) => { process.exitCode = code; })
    .catch((error) => {
      process.stderr.write(`backfill-phone-image-refs: ${(error && error.stack) || error}\n`);
      process.exitCode = 1;
    });
}

module.exports = { run, parseArgs, _storeFor, _pageOf, _openOwnerStore, USAGE, PAGE_LIMIT };
