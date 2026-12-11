#!/usr/bin/env node
'use strict';

// The owner-run seed CLI.
//
//   node bin/writing-seed.js --file <path.md> --genre celebration --surface slack_thread \
//        --venue public --origin accepted_final [--dry-run]
//
// Reads a markdown file and writes ONE `writing_exemplar` memories row (source 'memda-writing',
// direction 'outbound') with `evidence_ref:'seed:'+basename`. This is the owner's own command, so
// it deliberately BYPASSES the evidence_quote check `memda_writing_record` enforces -- the owner
// pointing at a file they wrote IS the evidence.
//
// Extraction: the content of the first fenced code block; otherwise the text under the first
// heading containing "Exemplar" or "Note", up to the next heading. `--dry-run` prints exactly what
// it extracted and writes nothing. The full text is never printed except on `--dry-run`.
//
// The extracted text is CLEANED before it is written, and `--dry-run` prints the
// quality verdict. A text that fails exemplarQuality is refused (exit 2) instead of seeded — the
// seed door is how junk entered the pack in the first place.

const fs = require('node:fs');
const path = require('node:path');

const brain = require('../brain');
const {
  VOICE_SOURCE, EXEMPLAR_TYPE, voiceSourceId, exemplarFiltersOn,
} = require('../memory/writing-pack');
// The one text primitive — the seed is an exemplar write like any other.
const {
  cleanExemplarText, exemplarQuality, MIN_PROSE_WORDS, MAX_URL_SHARE,
} = require('../lib/exemplar-text');

const VALUE_FLAGS = new Set(['--file', '--genre', '--surface', '--venue', '--origin']);
const BOOLEAN_FLAGS = new Set(['--dry-run']);
const ORIGINS = new Set(['accepted_final', 'sent', 'seed']);

function usage(message) {
  if (message) process.stderr.write(`writing-seed: ${message}\n`);
  process.stderr.write(
    'usage: node bin/writing-seed.js --file <path.md> --genre <genre> --surface <surface> '
    + '[--venue public|private] [--origin accepted_final|sent|seed] [--dry-run]\n',
  );
  process.exitCode = 2;
}

function parseArgs(argv) {
  const parsed = { origin: 'accepted_final', venue: null, dryRun: false };
  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    if (BOOLEAN_FLAGS.has(flag)) {
      parsed.dryRun = true;
      continue;
    }
    if (VALUE_FLAGS.has(flag)) {
      const value = argv[i + 1];
      if (value === undefined || value.startsWith('--')) return { error: `${flag} needs a value` };
      i += 1;
      parsed[flag.slice(2).replace(/-([a-z])/g, (_, c) => c.toUpperCase())] = value;
      continue;
    }
    return { error: `unknown argument ${flag}` };
  }
  return parsed;
}

// The first fenced code block, or the first "Exemplar"/"Note" section. Returns null when the file
// carries neither shape.
function extractExemplar(markdown) {
  const fenced = String(markdown).match(/^[ \t]*```[^\n]*\n([\s\S]*?)\n[ \t]*```/m);
  if (fenced) {
    const body = fenced[1].trim();
    if (body) return body;
  }
  const lines = String(markdown).split('\n');
  const headingRe = /^#{1,6}\s/;
  let start = -1;
  for (let i = 0; i < lines.length; i += 1) {
    if (headingRe.test(lines[i]) && /exemplar|note/i.test(lines[i])) { start = i + 1; break; }
  }
  if (start === -1) return null;
  let end = lines.length;
  for (let i = start; i < lines.length; i += 1) {
    if (headingRe.test(lines[i])) { end = i; break; }
  }
  return lines.slice(start, end).join('\n').trim() || null;
}

function main(argv) {
  const args = parseArgs(argv);
  if (args.error) return usage(args.error);
  if (!args.file) return usage('--file is required');
  if (!args.genre) return usage('--genre is required');
  if (!args.surface) return usage('--surface is required');
  if (!ORIGINS.has(args.origin)) return usage(`--origin must be one of ${[...ORIGINS].join(', ')}`);

  let markdown;
  try {
    markdown = fs.readFileSync(args.file, 'utf8');
  } catch (error) {
    process.stderr.write(`writing-seed: cannot read ${args.file}: ${error.message}\n`);
    process.exitCode = 3;
    return undefined;
  }

  const extracted = extractExemplar(markdown);
  if (!extracted) {
    process.stderr.write(`writing-seed: no fenced code block or Exemplar/Note section in ${args.file}\n`);
    process.exitCode = 4;
    return undefined;
  }

  // What gets seeded is the CLEANED exemplar (a trailing Slack footer or a parser-appended
  // Thread:/Files: line is not part of the owner's voice). A text that cannot be an exemplar is
  // refused rather than stored — the seed is how junk entered the pack in the first place.
  const filtering = exemplarFiltersOn();
  const text = filtering ? cleanExemplarText(extracted) : extracted;
  const quality = exemplarQuality(text);

  if (args.dryRun) {
    process.stdout.write(`writing-seed dry-run: ${text.length} chars\n---\n${text}\n---\n`);
    process.stdout.write(`quality: ${JSON.stringify({
      ok: quality.ok, prose_words: quality.prose_words, url_share: quality.url_share, reason: quality.reason,
    })}\n`);
    return undefined;
  }

  if (filtering && !quality.ok) {
    process.stderr.write(`writing-seed: refusing to seed (${quality.reason}); `
      + `an exemplar needs >= ${MIN_PROSE_WORDS} prose words and <= ${MAX_URL_SHARE} URL share\n`);
    process.exitCode = 2;
    return undefined;
  }

  const sourceId = voiceSourceId(text);
  brain.ensureDb();
  const inserted = brain.insertMemory({
    source: VOICE_SOURCE,
    memory_type: EXEMPLAR_TYPE,
    direction: 'outbound',
    content: text,
    timestamp: new Date().toISOString(),
    source_id: sourceId,
    metadata: JSON.stringify({
      origin: args.origin,
      genre: args.genre,
      surface: args.surface,
      venue: args.venue || null,
      recipient: null,
      evidence_ref: `seed:${path.basename(args.file)}`,
      draft_ref: null,
      model: null,
      session_id: null,
      edit_diff: null,
      revoked_at: null,
    }),
  });

  if (!inserted) {
    const existing = brain.getDb()
      .prepare('SELECT id FROM memories WHERE source = ? AND source_id = ?')
      .get(VOICE_SOURCE, sourceId);
    process.stdout.write(`${existing?.id || '(unknown)'} (already present)\n`);
    return undefined;
  }
  process.stdout.write(`${inserted.id}\n`);
  return undefined;
}

if (require.main === module) main(process.argv.slice(2));

module.exports = { extractExemplar, parseArgs };
