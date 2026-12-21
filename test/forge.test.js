import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { describe, it, before, after } from 'node:test';
import { startServer } from './helpers.js';

function git(args, cwd) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

async function createRepo(baseUrl, name) {
  const res = await fetch(`${baseUrl}/api/v3/user/repos`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name }),
  });
  assert.equal(res.status, 201);
  return res.json();
}

describe('standalone server', () => {
  let server;

  before(async () => {
    server = await startServer();
  });

  after(async () => {
    await server.stop();
  });

  it('boots with no env vars and prints its port', () => {
    assert.ok(Number.isInteger(server.port) && server.port > 0);
    assert.match(server.getOutput().stdout, new RegExp(`listening on port ${server.port}`));
    assert.match(server.getOutput().stdout, /standalone mode/);
  });

  it('GET /healthz returns {"ok":true}', async () => {
    const res = await fetch(`${server.baseUrl}/healthz`);
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { ok: true });
  });

  it('REST creates a repo, reads it back, and round-trips contents', async () => {
    const created = await createRepo(server.baseUrl, 'rest-demo');
    assert.equal(created.name, 'rest-demo');
    assert.equal(created.full_name, 'viewer/rest-demo');

    const fetched = await fetch(`${server.baseUrl}/api/v3/repos/viewer/rest-demo`);
    assert.equal(fetched.status, 200);
    const repo = await fetched.json();
    assert.equal(repo.full_name, 'viewer/rest-demo');

    const payload = 'hello from rest\n';
    const put = await fetch(`${server.baseUrl}/api/v3/repos/viewer/rest-demo/contents/hello.txt`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        message: 'add hello.txt',
        content: Buffer.from(payload, 'utf8').toString('base64'),
      }),
    });
    assert.equal(put.status, 201);

    const get = await fetch(`${server.baseUrl}/api/v3/repos/viewer/rest-demo/contents/hello.txt`);
    assert.equal(get.status, 200);
    const file = await get.json();
    assert.equal(file.path, 'hello.txt');
    assert.equal(Buffer.from(file.content.replace(/\s+/g, ''), 'base64').toString('utf8'), payload);
  });

  it('git end-to-end works under protocol v2 (clone, push, pull, shallow)', async () => {
    await createRepo(server.baseUrl, 'git-v2-demo');
    const tmp = makeTempDir('forge-v2-');
    try {
      const repoUrl = `${server.baseUrl}/viewer/git-v2-demo.git`;

      // Clone empty repo (default protocol v2).
      git(['clone', repoUrl, 'work1'], tmp);
      const work1 = path.join(tmp, 'work1');
      git(['config', 'user.email', 'test@example.com'], work1);
      git(['config', 'user.name', 'Test'], work1);
      fs.writeFileSync(path.join(work1, 'README.md'), 'hello v2\n');
      git(['add', 'README.md'], work1);
      git(['commit', '-m', 'init'], work1);
      git(['push', 'origin', 'HEAD:main'], work1);

      // Clone non-empty repo back (default protocol v2).
      git(['clone', repoUrl, 'work2'], tmp);
      const work2 = path.join(tmp, 'work2');
      assert.equal(fs.readFileSync(path.join(work2, 'README.md'), 'utf8').replace(/\r\n/g, '\n'), 'hello v2\n');

      // Second commit + push, then pull into existing clone.
      fs.writeFileSync(path.join(work1, 'second.txt'), 'updated\n');
      git(['add', 'second.txt'], work1);
      git(['commit', '-m', 'second'], work1);
      git(['push', 'origin', 'HEAD:main'], work1);

      git(['pull', 'origin', 'main'], work2);
      assert.equal(fs.readFileSync(path.join(work2, 'second.txt'), 'utf8').replace(/\r\n/g, '\n'), 'updated\n');

      // Shallow clone (--depth 1).
      git(['clone', '--depth', '1', repoUrl, 'shallow'], tmp);
      const shallow = path.join(tmp, 'shallow');
      assert.equal(git(['rev-list', '--count', 'HEAD'], shallow).trim(), '1');
      assert.equal(fs.readFileSync(path.join(shallow, 'second.txt'), 'utf8').replace(/\r\n/g, '\n'), 'updated\n');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('git end-to-end works under protocol v0 (clone, push, clone-back)', async () => {
    await createRepo(server.baseUrl, 'git-v0-demo');
    const tmp = makeTempDir('forge-v0-');
    try {
      const repoUrl = `${server.baseUrl}/viewer/git-v0-demo.git`;

      git(['-c', 'protocol.version=0', 'clone', repoUrl, 'work1'], tmp);
      const work1 = path.join(tmp, 'work1');
      git(['config', 'user.email', 'test@example.com'], work1);
      git(['config', 'user.name', 'Test'], work1);
      fs.writeFileSync(path.join(work1, 'README.md'), 'hello v0\n');
      git(['add', 'README.md'], work1);
      git(['commit', '-m', 'init'], work1);
      git(['-c', 'protocol.version=0', 'push', 'origin', 'HEAD:main'], work1);

      git(['-c', 'protocol.version=0', 'clone', repoUrl, 'work2'], tmp);
      const work2 = path.join(tmp, 'work2');
      assert.equal(fs.readFileSync(path.join(work2, 'README.md'), 'utf8').replace(/\r\n/g, '\n'), 'hello v0\n');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('GraphQL serves type introspection and queries a created repo', async () => {
    await createRepo(server.baseUrl, 'gql-demo');

    const introRes = await fetch(`${server.baseUrl}/api/graphql`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ query: '{ __type(name: "Repository") { name fields { name } } }' }),
    });
    assert.equal(introRes.status, 200);
    const intro = await introRes.json();
    assert.equal(intro.data?.__type?.name, 'Repository');
    const fieldNames = intro.data?.__type?.fields?.map((f) => f.name) ?? [];
    assert.ok(fieldNames.includes('name'));

    const repoRes = await fetch(`${server.baseUrl}/api/graphql`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ query: '{ repository(owner: "viewer", name: "gql-demo") { name } }' }),
    });
    assert.equal(repoRes.status, 200);
    const body = await repoRes.json();
    assert.equal(body.data?.repository?.name, 'gql-demo');
  });

  it('MCP lists tools and reads a created repo', async () => {
    await createRepo(server.baseUrl, 'mcp-demo');

    const listRes = await fetch(`${server.baseUrl}/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    });
    assert.equal(listRes.status, 200);
    const listBody = await listRes.json();
    const names = listBody.result?.tools?.map((t) => t.name) ?? [];
    assert.ok(names.includes('create_repo'));
    assert.ok(names.includes('get_repo'));

    const callRes = await fetch(`${server.baseUrl}/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: 'get_repo', arguments: { owner: 'viewer', repo: 'mcp-demo' } },
      }),
    });
    assert.equal(callRes.status, 200);
    const callBody = await callRes.json();
    assert.equal(callBody.result?.isError, false);
    assert.equal(callBody.result?.structuredContent?.name, 'mcp-demo');
  });
});

describe('registered mode', () => {
  it('registers its port with FORGE_ENV_URL and exits cleanly on done', async () => {
    let registeredPort = null;
    let done = false;

    const envServer = http.createServer((req, res) => {
      if (req.method === 'POST' && req.url === '/register') {
        let body = '';
        req.on('data', (c) => { body += c; });
        req.on('end', () => {
          registeredPort = JSON.parse(body).port;
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end('{"ok":true}');
        });
        return;
      }
      if (req.method === 'GET' && req.url === '/done') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ done }));
        return;
      }
      res.writeHead(404);
      res.end();
    });

    await new Promise((resolve) => envServer.listen(0, '127.0.0.1', resolve));
    const envPort = envServer.address().port;
    const forge = await startServer({ FORGE_ENV_URL: `http://127.0.0.1:${envPort}` });

    try {
      // Wait briefly for /register to arrive.
      for (let i = 0; i < 40 && registeredPort === null; i += 1) {
        await new Promise((r) => setTimeout(r, 50));
      }
      assert.equal(registeredPort, forge.port);

      const health = await fetch(`${forge.baseUrl}/healthz`);
      assert.equal(health.status, 200);
      assert.deepEqual(await health.json(), { ok: true });

      const exitCode = await new Promise((resolve) => {
        forge.child.once('exit', (code) => resolve(code));
        done = true;
      });
      assert.equal(exitCode, 0);
    } finally {
      await forge.stop();
      await new Promise((resolve) => envServer.close(resolve));
    }
  });
});
