import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { test } from 'node:test';
import { createApp } from '../src/app.ts';

const root = '/api/v3/repos/viewer/demo';
const pullPath = root + '/pulls/1';
const repo = { repo: 'viewer/demo' };

function requestHandler(server = createApp({ agentToken: '', evaluatorToken: '' })) {
  return (url, method = 'GET', body) => new Promise((resolve) => {
    const req = Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body))]);
    Object.assign(req, { url, method, headers: {} });
    const chunks = [];
    const res = {
      statusCode: 200,
      headersSent: false,
      writeHead(status) { this.statusCode = status; this.headersSent = true; },
      write(chunk) { chunks.push(chunk); return true; },
      end(chunk = '') {
        chunks.push(chunk);
        resolve({ status: this.statusCode, body: JSON.parse(chunks.join('')) });
      },
    };
    server.emit('request', req, res);
  });
}

async function mcp(request, name, args) {
  const response = await request('/mcp', 'POST', {
    jsonrpc: '2.0', id: 1, method: 'tools/call',
    params: { name, arguments: { ...repo, ...args } },
  });
  assert.equal(response.status, 200);
  assert.equal(response.body.result?.isError, false, JSON.stringify(response.body));
  return response.body.result.structuredContent;
}

function counts(pull) {
  return [pull.additions, pull.deletions, pull.changed_files];
}

async function seed(request) {
  const response = await request('/__sandbox/seed', 'POST', {
    repos: [{
      name: 'demo',
      files: [{ path: 'README.md', content: 'old\n' }],
      branches: [{ name: 'feat', files: [] }],
    }],
  });
  assert.equal(response.status, 200);
}

test('one-line MCP PR preserves its historical metrics after merge', async () => {
  const request = requestHandler();
  await seed(request);
  await mcp(request, 'commit_file', { branch: 'feat', path: 'README.md', content: 'new\n', message: 'Edit README' });
  const before = await mcp(request, 'create_pull_request', { title: 'Edit README', head: 'feat', base: 'main' });
  assert.deepEqual(counts(before), [1, 1, 1]);
  const merged = await mcp(request, 'merge_pull_request', { pull_number: 1, merge_method: 'merge' });
  assert.deepEqual(counts(merged.pull_request), [1, 1, 1]);
});
