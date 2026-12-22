import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { it } from 'node:test';
import { createApp } from '../src/app.ts';

function request(server, method, url, body) {
  return new Promise((resolve) => {
    const req = Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body))]);
    Object.assign(req, { method, url, headers: {} });
    const chunks = [];
    const res = {
      writeHead(status) { this.statusCode = status; this.headersSent = true; },
      write(chunk) { chunks.push(chunk); return true; },
      end(chunk = '') { chunks.push(chunk); resolve({ status: this.statusCode, body: JSON.parse(chunks.join('') || 'null') }); },
    };
    server.emit('request', req, res);
  });
}

it('rejects a decoded parent-directory component in a contents PUT', async () => {
  const server = createApp({ agentToken: '', evaluatorToken: '' });
  assert.equal((await request(server, 'POST', '/__sandbox/seed', { repos: [{ name: 'demo' }] })).status, 200);
  const response = await request(server, 'PUT', '/api/v3/repos/viewer/demo/contents/folder%2F..%2Fevil.txt', {
    message: 'marker', content: Buffer.from('marker').toString('base64'),
  });
  assert.equal(response.status, 422);
});
