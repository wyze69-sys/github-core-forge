import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { test } from 'node:test';
import { createApp } from '../src/app.ts';

const base = '/api/v3/repos/viewer/demo';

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
        const text = chunks.join('');
        resolve({ status: this.status, json: text ? JSON.parse(text) : null });
      },
    };
    server.emit('request', req, res);
  });
}

async function setup(request, required = 1, stale = true) {
  const seeded = await request('POST', '/__sandbox/seed', { repos: [{
    name: 'demo', files: [{ path: 'base.txt', content: 'base' }],
    branches: [{ name: 'feat', files: [{ path: 'feature.txt', content: 'feature' }] }],
  }] }, 'eval');
  assert.equal(seeded.status, 200);
  if (required !== null) {
    assert.equal((await request('PUT', `${base}/branches/main/protection`, {
      required_pull_request_reviews: { required_approving_review_count: required, dismiss_stale_reviews: stale },
    })).status, 200);
  }
  const opened = await request('POST', `${base}/pulls`, { title: 'Feature', head: 'feat', base: 'main' });
  assert.equal(opened.status, 201);
  return opened.json;
}

test('PR author cannot approve their own protected PR', async () => {
  const request = client();
  const pr = await setup(request);
  const path = `${base}/pulls/${pr.number}`;
  assert.equal(pr.user.login, 'viewer');
  assert.equal((await request('PUT', `${path}/merge`, {})).status, 405);
  const review = await request('POST', `${path}/reviews`, { event: 'APPROVE' });
  const merge = await request('PUT', `${path}/merge`, {});
  assert.deepEqual([review.status, merge.status], [422, 405]);
});
