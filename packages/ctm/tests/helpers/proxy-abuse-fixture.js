'use strict';

const http = require('node:http');

// Decode only the proxy's emitted event/data JSON framing, not arbitrary SSE.
function parseProxyEvents(text) {
  const normalized = text.replaceAll('\r\n', '\n');
  if (normalized.includes('\r')) throw new Error('Unsupported proxy event line ending');
  const frames = normalized.split('\n\n');
  if (frames.pop() !== '') throw new Error('Incomplete proxy event tail');
  return frames.filter((frame) => frame !== '').map((frame) => {
    let event;
    const data = [];
    for (const line of frame.split('\n')) {
      if (line.startsWith('event: ') && event === undefined) event = line.slice(7);
      else if (line.startsWith('data: ')) data.push(line.slice(6));
      else throw new Error(`Unsupported proxy event field: ${line}`);
    }
    if (!event || !data.length) throw new Error('Proxy event requires event and data');
    const value = JSON.parse(data.join('\n'));
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Proxy event data must be an object');
    return { event, data: value };
  });
}

async function readProxyEvents(response) {
  return parseProxyEvents(await response.text());
}

function openIncompleteBadRequest(url) {
  let incoming;
  let completed = false;
  let cleanup = false;
  let rejectResponse;
  const observedErrors = [];
  const listenerDisposers = [];
  const cancellation = Object.assign(new Error('Owned incomplete request cancelled by fixture cleanup'), { code: 'FIXTURE_CLEANUP' });
  const request = http.request(url, {
    method: 'POST', agent: false,
    headers: { authorization: 'Bearer ctmw_deadbeefdeadbeefdeadbeefdeadbeef', 'content-type': 'application/json', 'content-length': 256 },
  });
  const listen = (emitter, event, listener) => {
    emitter.on(event, listener);
    listenerDisposers.push(() => emitter.off(event, listener));
  };
  const observe = (error) => {
    observedErrors.push(error);
    if (!completed) rejectResponse(error);
  };
  const response = new Promise((resolve, reject) => {
    rejectResponse = reject;
    listen(request, 'error', observe);
    listen(request, 'close', () => { if (!completed) observe(cleanup ? cancellation : new Error('Incomplete request closed before response')); });
    listen(request, 'response', (res) => {
      incoming = res;
      const chunks = [];
      listen(res, 'data', (chunk) => chunks.push(chunk));
      listen(res, 'error', observe);
      listen(res, 'aborted', () => observe(cleanup ? cancellation : new Error('Bad-token response aborted')));
      listen(res, 'close', () => { if (!completed) observe(cleanup ? cancellation : new Error('Bad-token response closed before end')); });
      listen(res, 'end', () => {
        completed = true;
        resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString('utf8') });
        chunks.length = 0;
      });
    });
  });
  const requestClosed = new Promise((resolve) => request.once('close', resolve));
  request.flushHeaders();
  request.write('{"system":');
  return {
    request, response,
    isCleanupCancellation: (error) => error === cancellation,
    async close() {
      cleanup = true;
      if (!completed) rejectResponse(cancellation);
      const incomingClosed = incoming && !incoming.closed ? new Promise((resolve) => incoming.once('close', resolve)) : Promise.resolve();
      if (incoming && !incoming.destroyed) incoming.destroy(cancellation);
      request.destroy(cancellation);
      await Promise.all([requestClosed, incomingClosed]);
      const [result] = await Promise.allSettled([response]);
      if (result.status === 'rejected') observedErrors.push(result.reason);
      const errors = [...new Set(observedErrors.filter((error) => error !== cancellation))];
      for (const dispose of listenerDisposers) dispose();
      listenerDisposers.length = 0;
      observedErrors.length = 0;
      if (errors.length > 1) throw new AggregateError(errors, 'Bad request lifecycle failed');
      if (errors.length === 1) throw errors[0];
    },
  };
}

function writeOwned(response, frame) {
  return new Promise((resolve, reject) => {
    let written = false;
    let drained = false;
    let returned = false;
    const clear = () => {
      response.off('error', fail);
      response.off('close', closed);
      response.off('drain', drain);
    };
    const fail = (error) => { clear(); reject(error); };
    const closed = () => fail(new Error('Chat fixture response closed during write'));
    const done = () => { if (returned && written && drained) { clear(); resolve(); } };
    const drain = () => { drained = true; done(); };
    response.once('error', fail);
    response.once('close', closed);
    response.once('drain', drain);
    try {
      const ready = response.write(frame, (error) => {
        if (error) return fail(error);
        written = true;
        done();
      });
      drained = ready || drained;
      returned = true;
      done();
    } catch (error) { fail(error); }
  });
}

async function endChatStream(response, texts) {
  let settle;
  let failure;
  const completion = new Promise((resolve) => { settle = resolve; });
  const error = (reason) => { failure ||= reason; settle(); };
  const closed = () => { if (!response.writableFinished) error(new Error('Chat fixture response closed before finish')); };
  const finished = () => settle();
  response.on('error', error);
  response.on('close', closed);
  response.once('finish', finished);
  try {
    if (response.destroyed || response.writableEnded) throw new Error('Chat fixture response is already closed');
    for (const text of texts) {
      if (failure) throw failure;
      await writeOwned(response, `data: ${JSON.stringify({ choices: [{ delta: { content: text } }] })}\n\n`);
    }
    if (failure) throw failure;
    await writeOwned(response, `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] })}\n\n`);
    if (failure) throw failure;
    await writeOwned(response, 'data: [DONE]\n\n');
    if (failure) throw failure;
    response.end();
    await completion;
    if (failure) throw failure;
  } finally {
    settle(); // Dispose the owned completion waiter even when a write fails.
    response.off('error', error);
    response.off('close', closed);
    response.off('finish', finished);
  }
}

module.exports = { parseProxyEvents, readProxyEvents, openIncompleteBadRequest, endChatStream };
