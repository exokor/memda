'use strict';

/*
 * SSH path — the stdio JSON-lines server
 * that a reader runs on the OTHER side of an `ssh localhost` hop (packages/shared/fda-ssh.js
 * fdaSpawn). On that side the process inherits /usr/libexec/sshd-keygen-wrapper's Full Disk
 * Access, so it can open the user's chat.db that Memda's own node cannot.
 *
 * Protocol: one JSON object per line on stdin, `{ id, op, args }`; one JSON object per line on
 * stdout, `{ id, ok:true, result }` or `{ id, ok:false, error:{ code, message } }`. The server
 * keeps serving after a bad or unknown request and exits when stdin ends. Ops are only the
 * db-bound reader functions the adapter calls; the row-level helpers (resolveText, chatLabel,
 * appleDateToIso, ...) run in the adapter on the returned rows.
 *
 * Run as: node chat-db-serve.js <dbPath>
 */

const readline = require('node:readline');
const reader = require('./chat-db-reader');

const OPS = Object.freeze({
  selectMessagesAfter: (db, args) => reader.selectMessagesAfter(db, args || {}),
  selectEditedSince: (db, args) => reader.selectEditedSince(db, args || {}),
});

/**
 * Answer one parsed request. Pure over (db, request): never throws.
 *
 * @returns {{ ok: true, result: unknown } | { ok: false, error: { code: string, message: string } }}
 */
function handleRequest(db, request) {
  if (!request || typeof request !== 'object' || Array.isArray(request) || typeof request.op !== 'string') {
    return { ok: false, error: { code: 'bad_request', message: 'request must be an object with a string op' } };
  }
  const handler = OPS[request.op];
  if (!handler) {
    return { ok: false, error: { code: 'unknown_op', message: `unknown op: ${request.op}` } };
  }
  try {
    return { ok: true, result: handler(db, request.args) };
  } catch (err) {
    // HANDLE: a query failure is answered as an error line so the adapter sees a typed failure
    // instead of a killed child.
    return { ok: false, error: { code: 'query_failed', message: err && err.message ? err.message : String(err) } };
  }
}

/**
 * Answer one raw stdin line. Blank lines are ignored (returns null); a non-JSON line is a
 * `bad_request` response, not a throw. The response always carries the request's id (or null).
 *
 * @returns {{ id: unknown, ok: boolean, result?: unknown, error?: { code: string, message: string } } | null}
 */
function handleLine(db, line) {
  const text = typeof line === 'string' ? line : String(line ?? '');
  if (text.trim() === '') return null;
  let request;
  try {
    request = JSON.parse(text);
  } catch {
    return { id: null, ok: false, error: { code: 'bad_request', message: 'invalid JSON' } };
  }
  const id = request && typeof request === 'object' && typeof request.id !== 'undefined' ? request.id : null;
  return { id, ...handleRequest(db, request) };
}

/**
 * Wire an input stream to an output stream, one response line per request line. Returns the
 * readline interface so the caller (or a test) can close the input.
 */
function serve({ db, input, output }) {
  const rl = readline.createInterface({ input, crlfDelay: Infinity });
  rl.on('line', (line) => {
    const response = handleLine(db, line);
    if (response) output.write(`${JSON.stringify(response)}\n`);
  });
  return rl;
}

function main(argv = process.argv.slice(2), { stdin = process.stdin, stdout = process.stdout, stderr = process.stderr } = {}) {
  const dbPath = argv[0];
  if (!dbPath) {
    stderr.write('usage: node chat-db-serve.js <dbPath>\n');
    process.exitCode = 2;
    return null;
  }
  let db;
  try {
    db = reader.openChatDb({ dbPath });
  } catch (err) {
    // HANDLE: report the open failure on stderr and exit non-zero; the ssh client sees the
    // child exit and its restart/backoff path owns the retry.
    stderr.write(`chat-db-serve: cannot open ${dbPath}: ${err && err.message ? err.message : String(err)}\n`);
    process.exitCode = 1;
    return null;
  }
  const rl = serve({ db, input: stdin, output: stdout });
  rl.on('close', () => {
    try { db.close(); } catch { /* expected: the db may already be closed when stdin ends twice */ }
  });
  return rl;
}

if (require.main === module) main();

module.exports = { handleRequest, handleLine, serve, main, OPS };
