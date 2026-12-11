'use strict';

const fs = require('node:fs');
const path = require('node:path');

class OracleTool {
  constructor({ consult = null, budget = 2, cwd = process.cwd() } = {}) {
    this.consult = consult;
    this.budget = budget;
    this.cwd = cwd;
    this.used = 0;
  }

  definition() {
    return {
      name: 'consult_oracle',
      description: 'Ask a stronger no-tools reviewer for advice on a hard coding decision. Use at most twice per run, after local investigation, and summarize the answer yourself.',
      input_schema: {
        type: 'object',
        properties: {
          question: { type: 'string' },
          files: { type: 'array', items: { type: 'string' } },
        },
        required: ['question'],
      },
    };
  }

  async execute(args = {}, ctx = {}) {
    if (process.env.MEMDA_CODING_ORACLE === '0') return { error: 'Oracle tool is disabled by MEMDA_CODING_ORACLE=0' };
    if (this.used >= this.budget) return { error: `Oracle budget exhausted (${this.budget} per run)` };
    if (typeof this.consult !== 'function') return { error: 'No oracle provider is configured' };
    this.used += 1;
    const packet = {
      question: String(args.question || ''),
      files: inlineFiles(args.files || [], { cwd: ctx.cwd || this.cwd }),
    };
    const result = await this.consult(packet, { ...ctx, source: 'oracle' });
    return {
      ok: true,
      source: 'oracle',
      answer: typeof result === 'string' ? result : result?.answer || JSON.stringify(result),
      usageTag: 'oracle',
    };
  }
}

function inlineFiles(files = [], { cwd = process.cwd(), maxLines = 400 } = {}) {
  const out = [];
  const root = safeRealpath(cwd) || path.resolve(cwd);
  for (const file of files.slice(0, 5)) {
    const resolved = path.resolve(cwd, file);
    let text = '';
    try {
      const real = safeRealpath(resolved) || resolved;
      if (!isInsideRoot(root, real)) {
        out.push({ path: file, content: '[blocked: outside project root]' });
        continue;
      }
      const lines = fs.readFileSync(resolved, 'utf8').split('\n');
      text = lines.length <= maxLines
        ? lines.join('\n')
        : `${lines.slice(0, Math.floor(maxLines / 2)).join('\n')}\n[... ${lines.length - maxLines} lines omitted ...]\n${lines.slice(-Math.ceil(maxLines / 2)).join('\n')}`;
    } catch (err) {
      text = `[unreadable: ${err.message}]`;
    }
    out.push({ path: file, content: text });
  }
  return out;
}

function safeRealpath(target) {
  try {
    return fs.realpathSync(target);
  } catch {
    return null;
  }
}

function isInsideRoot(root, target) {
  const relative = path.relative(root, target);
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
}

module.exports = {
  OracleTool,
  inlineFiles,
  isInsideRoot,
};
