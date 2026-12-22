import assert from 'node:assert/strict';
import { duplexPair, PassThrough, Readable } from 'node:stream';
import { test } from 'node:test';
import { createApp } from '../src/app.ts';
import { parseBundleTar } from '../src/bundle.ts';
import { PKT_DELIM, PKT_FLUSH, pktLine, ZERO_OID } from '../src/pack.ts';
import { getRecordedBody, readBody } from '../src/rest.ts';
import { replayBundle } from '../src/replay.ts';

const cap = 4096;
const app = () => createApp({ agentToken: '', evaluatorToken: '', bodyLimitBytes: cap });

function request(server, method, url, body = '', headers = {}) {
  const chunks = Array.isArray(body) ? body : [Buffer.from(body)];
  const req = Readable.from(chunks);
  Object.assign(req, { method, url, headers });
  return new Promise((resolve) => {
    const res = {
      statusCode: 200,
      headersSent: false,
      writeHead(status, responseHeaders) {
        this.statusCode = status;
        this.headers = responseHeaders;
        this.headersSent = true;
      },
      end(data = '') {
        resolve({ status: this.statusCode, headers: this.headers, body: Buffer.from(data), req });
      },
    };
    server.emit('request', req, res);
  });
}

async function snapshot(server) {
  const result = await request(server, 'GET', '/__sandbox/snapshot');
  assert.equal(result.status, 200);
  return JSON.parse(result.body);
}

function worldState({ trace, counters: { traceSeq, ...counters }, ...world }) {
  return { ...world, counters };
}

const pad = (text, length) => Buffer.from(text.padEnd(length, ' '));

test('body helper classifies excess bytes, stops consuming and never caches a partial body', async () => {
  for (const size of [31, 32]) {
    const req = Readable.from([Buffer.alloc(size)]);
    assert.equal((await readBody(req, 32)).length, size);
  }
  const req = new PassThrough();
  req.headers = {};
  const pending = readBody(req, 32);
  req.write(Buffer.alloc(32));
  req.write(Buffer.alloc(1));
  await assert.rejects(pending, { name: 'RequestBodyTooLargeError', limit: 32 });
  assert.equal(req.destroyed, false);
  assert.equal(req.readableFlowing, false);
  assert.equal(req.listenerCount('data'), 0);
  assert.equal(getRecordedBody(req), undefined);
  // A late socket error must be handled even after the size rejection.
  req.destroy(new Error('client disconnected'));
  await new Promise((resolve) => req.once('close', resolve));
  assert.equal(req.listenerCount('error'), 0);
});

test('REST accepts cap-1 and cap bytes, rejects cap+1 before mutating', { timeout: 3000 }, async () => {
  const server = app();
  for (const size of [cap - 1, cap]) {
    const body = pad(JSON.stringify({ name: `repo-${size}` }), size);
    const result = await request(server, 'POST', '/api/v3/user/repos', body, { 'content-length': String(size) });
    assert.equal(result.status, 201);
  }
  const before = await snapshot(server);
  const body = pad('{"name":"must-not-exist"}', cap + 1);
  for (const headers of [{ 'content-length': String(body.length) }, {}]) {
    const result = await request(server, 'POST', '/api/v3/user/repos', [body.subarray(0, cap), body.subarray(cap)], headers);
    assert.equal(result.status, 413);
    assert.equal(result.headers.connection, 'close');
    assert.match(result.body.toString(), /too large|exceeds/i);
    assert.equal(getRecordedBody(result.req), undefined);
  }
  assert.deepEqual(worldState(await snapshot(server)), worldState(before));
  assert.equal((await request(server, 'GET', '/healthz')).status, 200);
});

test('snapshot validation stays atomic and normal GraphQL, MCP and git requests work', async () => {
  const server = app();
  assert.equal((await request(server, 'POST', '/__sandbox/seed', JSON.stringify({ repos: [{ name: 'demo', files: [{ path: 'a', content: 'hello' }] }] }))).status, 200);
  const before = await snapshot(server);
  const invalid = structuredClone(before);
  invalid.repos[0].objects[0].data = 'A===';
  for (const body of ['{', JSON.stringify(invalid)]) {
    assert.ok(Buffer.byteLength(body) <= cap);
    assert.equal((await request(server, 'POST', '/__sandbox/snapshot', body)).status, 400);
    assert.deepEqual(await snapshot(server), before);
  }
  const graphql = '{"query":"{ viewer { login } }"}';
  const mcp = '{"jsonrpc":"2.0","id":1,"method":"ping"}';
  const upload = Buffer.concat([pktLine('command=ls-refs\n'), PKT_DELIM, pktLine('peel\n'), PKT_FLUSH]);
  const sha = before.repos[0].refs.find((ref) => ref.name === 'refs/heads/main')?.sha;
  const receive = Buffer.concat([pktLine(`${ZERO_OID} ${sha} refs/heads/new\0report-status\n`), PKT_FLUSH]);
  for (const [path, body] of [
    ['/__sandbox/snapshot', JSON.stringify(before)],
    ['/api/graphql', graphql], ['/mcp', mcp],
    ['/viewer/demo.git/git-upload-pack', upload], ['/viewer/demo.git/git-receive-pack', receive],
  ]) {
    const bytes = Buffer.from(body);
    const oversized = Buffer.concat([bytes, Buffer.alloc(cap + 1 - bytes.length, 32)]);
    assert.equal((await request(server, 'POST', path, [oversized.subarray(0, cap), oversized.subarray(cap)])).status, 413, path);
    assert.deepEqual(worldState(await snapshot(server)), worldState(before), path);
  }
  for (const path of ['/api/v3/user/repos', '/api/graphql', '/mcp']) {
    assert.equal((await request(server, 'POST', path, '{')).status, 400, path);
  }
  for (const [path, body] of [['/api/graphql', graphql], ['/mcp', mcp], ['/viewer/demo.git/git-upload-pack', upload], ['/viewer/demo.git/git-receive-pack', receive]]) {
    const result = await request(server, 'POST', path, body);
    assert.equal(result.status, 200, path);
    if (path.endsWith('git-receive-pack')) assert.match(result.body.toString(), /ok refs\/heads\/new/);
  }
});

// Feed real HTTP/1.1 bytes through Node's HTTP parser without binding TCP.
function connect(server) {
  const [client, socket] = duplexPair();
  socket.setNoDelay = () => socket;
  server.emit('connection', socket);
  return { client, socket };
}

function wireResponse(client) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    client.on('data', (chunk) => chunks.push(chunk));
    client.once('end', () => resolve(Buffer.concat(chunks).toString()));
    client.once('error', reject);
  });
}

test('HTTP rejects excessive Content-Length before body and chunked excess before terminator', { timeout: 3000 }, async (t) => {
  const server = app();
  const prefix = 'POST /api/v3/user/repos HTTP/1.1\r\nHost: local\r\n';
  for (const body of [
    `Content-Length: ${cap + 1}\r\nExpect: 100-continue\r\n\r\n`,
    `Transfer-Encoding: chunked\r\n\r\n${(cap + 1).toString(16)}\r\n${'x'.repeat(cap + 1)}\r\n`,
  ]) {
    const { client, socket } = connect(server);
    t.after(() => { client.destroy(); socket.destroy(); });
    const response = wireResponse(client);
    client.write(prefix + body);
    const text = await response;
    assert.match(text, /^HTTP\/1\.1 413 /);
    assert.match(text, /connection: close/i);
  }
  const { client, socket } = connect(server);
  t.after(() => { client.destroy(); socket.destroy(); });
  const response = wireResponse(client);
  client.write('GET /healthz HTTP/1.1\r\nHost: local\r\nConnection: close\r\n\r\n');
  assert.match(await response, /^HTTP\/1\.1 200 /);
});

test('disconnect while reading leaves the world usable and does not cache a body', { timeout: 3000 }, async () => {
  const server = app();
  const req = new PassThrough();
  Object.assign(req, { method: 'POST', url: '/api/v3/user/repos', headers: { 'content-length': '200' } });
  const before = await snapshot(server);
  server.emit('request', req, { destroyed: true, writeHead() { assert.fail('response written after disconnect'); } });
  req.write('{"name":"partial"}');
  req.destroy(new Error('client disconnected'));
  await new Promise((resolve) => req.once('close', resolve));
  await new Promise(setImmediate);
  assert.equal(getRecordedBody(req), undefined);
  assert.equal(req.listenerCount('data'), 0);
  assert.deepEqual(await snapshot(server), before);
  assert.equal((await request(server, 'POST', '/api/v3/user/repos', '{"name":"after"}')).status, 201);
});

test('recording retains only safe rejection metadata and reports the replay limitation', async () => {
  const server = app();
  assert.equal((await request(server, 'POST', '/__sandbox/record/start', '{}')).status, 200);
  const secret = 'private-oversized-content';
  const result = await request(server, 'POST', '/api/v3/user/repos?private=private-query', pad(secret, cap + 1), { authorization: 'Bearer private-token' });
  assert.equal(result.status, 413);
  const trace = JSON.parse((await request(server, 'GET', '/__sandbox/trace')).body).trace;
  assert.equal(trace.at(-1).status, 413);
  assert.equal(trace.at(-1).surface, 'rest');
  assert.equal((await request(server, 'POST', '/__sandbox/record/stop', '{}')).status, 200);
  const exported = await request(server, 'GET', '/__sandbox/record/export');
  assert.equal(exported.status, 200);
  for (const marker of [secret, 'private-query', 'private-token']) assert.ok(!exported.body.includes(marker));
  const bundle = parseBundleTar(exported.body);
  assert.equal(bundle.operations.length, 1);
  assert.equal(bundle.operations[0].expected.status, 413);
  assert.deepEqual(bundle.operations[0].expected.trace, trace);
  const savedFetch = globalThis.fetch;
  const replayServer = createApp({ agentToken: '', evaluatorToken: '' });
  try {
    globalThis.fetch = async (url, options) => {
      const response = await request(replayServer, options.method, new URL(url).pathname, options.body, options.headers);
      return new Response(response.body, { status: response.status });
    };
    const replay = await replayBundle(bundle, { url: 'http://forge.test' });
    assert.equal(replay.ok, false);
    assert.match(replay.divergence.detail, /body.*omitted/i);
  } finally {
    globalThis.fetch = savedFetch;
  }
});
