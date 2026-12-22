import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { test } from 'node:test';
import { createApp } from '../src/app.ts';

const base = '/api/v3/repos/viewer/demo';
const pullPath = `${base}/pulls/1`;

function client() {
  const server = createApp({ agentToken: 'agent', evaluatorToken: 'eval' });
  return (method, url, body, token = 'agent') => new Promise((resolve) => {
    const req = Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body))]);
    Object.assign(req, { method, url, headers: { authorization: `Bearer ${token}`, host: 'forge.local' } });
    const chunks = [];
    const res = {
      headersSent: false,
      writeHead(status) { this.status = status; this.headersSent = true; },
      write(chunk) { chunks.push(chunk); return true; },
      end(chunk = '') {
        chunks.push(chunk);
        const bytes = Buffer.concat(chunks.map((part) => Buffer.from(part)));
        resolve({ status: this.status, bytes });
      },
    };
    server.emit('request', req, res);
  });
}

async function json(request, method, path, body, token) {
  const response = await request(method, path, body, token);
  return { status: response.status, body: JSON.parse(response.bytes) };
}

async function setup(request, { checks = [], protections = [], reviews = [], draft = false } = {}) {
  const result = await json(request, 'POST', '/__sandbox/seed', { repos: [{
    name: 'demo',
    files: [{ path: 'shared.txt', content: 'root' }],
    branches: [{ name: 'feat', files: [{ path: 'shared.txt', content: 'feature' }] }],
    pulls: [{ title: 'Feature', head: 'feat', base: 'main', reviews, draft }],
    check_runs: checks.map((check) => ({ name: 'ci', ref: 'feat', ...check })),
    protections,
  }] }, 'eval');
  assert.equal(result.status, 200);
  const pr = await json(request, 'GET', pullPath);
  assert.equal(pr.status, 200);
  return pr.body;
}

test('unprotected failing CI has mergeable metadata and permits a guarded merge', async () => {
  const request = client();
  const pr = await setup(request, { checks: [{ status: 'completed', conclusion: 'failure' }] });
  const merge = await json(request, 'PUT', `${pullPath}/merge`, { sha: pr.head.sha });
  assert.deepEqual([pr.mergeable, pr.mergeable_state, merge.status, merge.body.merged],
    [true, 'unstable', 200, true]);
});
