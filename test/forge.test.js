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

  it('GraphQL serves __schema and __type introspection and queries a created repo', async () => {
    await createRepo(server.baseUrl, 'gql-demo');

    const schemaRes = await fetch(`${server.baseUrl}/api/graphql`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        query: '{ __schema { queryType { name } mutationType { name } types { name kind description fields { name type { name kind ofType { name kind } } } } } }',
      }),
    });
    assert.equal(schemaRes.status, 200);
    const schemaBody = await schemaRes.json();
    const schema = schemaBody.data?.__schema;
    assert.equal(schema?.queryType?.name, 'Query');
    assert.equal(schema?.mutationType?.name, 'Mutation');
    const repoType = schema?.types?.find((t) => t.name === 'Repository');
    assert.equal(repoType?.kind, 'OBJECT');
    assert.ok(repoType?.fields?.some((f) => f.name === 'name' && f.type?.kind === 'NON_NULL' && f.type?.ofType?.name === 'String' && f.type?.ofType?.kind === 'SCALAR'));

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

  it('MCP lists tools deterministically and reads a created repo', async () => {
    await createRepo(server.baseUrl, 'mcp-demo');

    const raw1 = await (await fetch(`${server.baseUrl}/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    })).text();
    const raw2 = await (await fetch(`${server.baseUrl}/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    })).text();
    assert.equal(raw1, raw2);

    const names = JSON.parse(raw1).result?.tools?.map((t) => t.name) ?? [];
    for (const expected of [
      'create_repo', 'get_repo', 'list_repos',
      'commit_file', 'read_file', 'list_files', 'create_branch',
      'create_issue', 'list_issues',
      'create_pull_request', 'mark_pull_request_ready', 'list_pull_requests', 'get_pull_request', 'merge_pull_request',
      'add_comment',
      'create_check_run', 'list_check_runs',
      'create_review', 'list_reviews',
    ]) {
      assert.ok(names.includes(expected), `missing MCP tool: ${expected}`);
    }
    assert.equal(names.length, 19);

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

  it('MCP supports the full repo -> branch -> PR -> comment -> merge workflow', async () => {
    let seq = 1;
    const mcpCall = async (name, args = {}) => {
      const res = await fetch(`${server.baseUrl}/mcp`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: seq++,
          method: 'tools/call',
          params: { name, arguments: args },
        }),
      });
      assert.equal(res.status, 200);
      const body = await res.json();
      assert.equal(body.error, undefined, `unexpected RPC error in ${name}: ${JSON.stringify(body.error)}`);
      assert.equal(body.result?.isError, false, `unexpected tool error in ${name}: ${JSON.stringify(body.result)}`);
      return body.result.structuredContent;
    };

    const repo = await mcpCall('create_repo', { name: 'agent-flow' });
    assert.equal(repo.name, 'agent-flow');

    const repos = await mcpCall('list_repos');
    assert.ok(repos.some((r) => r.name === 'agent-flow'));

    const c1 = await mcpCall('commit_file', {
      repo: 'agent-flow',
      path: 'README.md',
      content: 'v1\n',
      message: 'init',
    });
    assert.match(c1.sha, /^[0-9a-f]{40}$/);

    const files = await mcpCall('list_files', { repo: 'agent-flow' });
    assert.deepEqual(files.files, ['README.md']);

    const branch = await mcpCall('create_branch', { repo: 'agent-flow', name: 'feature' });
    assert.equal(branch.name, 'feature');
    assert.equal(branch.sha, c1.sha);

    const c2 = await mcpCall('commit_file', {
      repo: 'agent-flow',
      branch: 'feature',
      path: 'README.md',
      content: 'v2\n',
      message: 'update readme',
    });
    assert.match(c2.sha, /^[0-9a-f]{40}$/);

    const pr = await mcpCall('create_pull_request', {
      owner: 'viewer',
      repo: 'agent-flow',
      title: 'Update README',
      body: 'Bump to v2',
      head: 'feature',
      base: 'main',
    });
    assert.equal(pr.state, 'open');

    const prs = await mcpCall('list_pull_requests', { repo: 'agent-flow', state: 'open' });
    assert.ok(prs.some((p) => p.number === pr.number));

    const prDetail = await mcpCall('get_pull_request', { repo: 'agent-flow', pull_number: pr.number });
    assert.equal(prDetail.number, pr.number);
    assert.equal(prDetail.mergeable, true);

    const comment = await mcpCall('add_comment', {
      repo: 'agent-flow',
      number: pr.number,
      body: 'Looks good!',
    });
    assert.equal(comment.body, 'Looks good!');

    const merged = await mcpCall('merge_pull_request', {
      owner: 'viewer',
      repo: 'agent-flow',
      pull_number: pr.number,
    });
    assert.equal(merged.merged, true);

    const readBack = await mcpCall('read_file', { repo: 'agent-flow', path: 'README.md' });
    assert.equal(readBack.content, 'v2\n');
  });

  it('POST /__sandbox/reset clears the store and resets deterministic counters', async () => {
    const first = await createRepo(server.baseUrl, 'reset-check');
    const resetRes = await fetch(`${server.baseUrl}/__sandbox/reset`, { method: 'POST' });
    assert.equal(resetRes.status, 200);
    assert.deepEqual(await resetRes.json(), { ok: true });

    const listRes = await fetch(`${server.baseUrl}/api/v3/user/repos`);
    assert.equal(listRes.status, 200);
    assert.deepEqual(await listRes.json(), []);

    const again = await createRepo(server.baseUrl, 'reset-check');
    assert.equal(again.name, 'reset-check');
    assert.equal(again.id, 5000);
    assert.ok(again.id <= first.id);
  });

  it('POST /__sandbox/seed builds a deterministic world and rejects invalid input', async () => {
    const seed = {
      repos: [
        {
          name: 'demo',
          description: 'Seeded demo',
          files: [{ path: 'README.md', content: '# demo\n' }],
          branches: [{ name: 'feature', files: [{ path: 'notes.txt', content: 'wip\n' }] }],
          issues: [{ title: 'First issue', body: 'Hello from seed' }],
        },
      ],
    };

    const res1 = await fetch(`${server.baseUrl}/__sandbox/seed`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(seed),
    });
    assert.equal(res1.status, 200);
    const body1 = await res1.text();
    const summary1 = JSON.parse(body1);
    assert.equal(summary1.ok, true);
    assert.equal(summary1.repos[0].name, 'demo');
    assert.equal(summary1.repos[0].id, 5000);
    assert.deepEqual(summary1.repos[0].branches, ['feature', 'main']);
    assert.deepEqual(summary1.repos[0].issues, [1]);
    assert.match(summary1.repos[0].head_sha, /^[0-9a-f]{40}$/);

    // Apply again: must be byte-identical (same SHAs, same ids).
    const res2 = await fetch(`${server.baseUrl}/__sandbox/seed`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(seed),
    });
    assert.equal(res2.status, 200);
    assert.equal(await res2.text(), body1);

    // Unknown field is rejected without wiping the seeded repo.
    const bad = await fetch(`${server.baseUrl}/__sandbox/seed`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ repos: [{ name: 'x', extra: true }] }),
    });
    assert.equal(bad.status, 400);
    const badBody = await bad.json();
    assert.match(badBody.message, /unknown field "extra"/);

    // Duplicate repo name is rejected before resetting.
    const dup = await fetch(`${server.baseUrl}/__sandbox/seed`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ repos: [{ name: 'a' }, { name: 'a' }] }),
    });
    assert.equal(dup.status, 400);
    assert.match((await dup.json()).message, /duplicate repository name/);

    // Store still contains the valid seeded repo.
    const reposRes = await fetch(`${server.baseUrl}/api/v3/user/repos`);
    const repos = await reposRes.json();
    assert.deepEqual(repos.map((r) => r.name), ['demo']);
  });

  it('MCP accepts combined owner/repo and rejects conflicting owner', async () => {
    const call = async (name, args) => {
      const res = await fetch(`${server.baseUrl}/mcp`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
      });
      return (await res.json()).result;
    };

    const ok = await call('get_repo', { repo: 'viewer/demo' });
    assert.equal(ok.isError, false);
    assert.equal(ok.structuredContent.name, 'demo');

    const readme = await call('read_file', { repo: 'viewer/demo', path: 'README.md' });
    assert.equal(readme.isError, false);
    assert.equal(readme.structuredContent.content, '# demo\n');

    const conflict = await call('get_repo', { owner: 'other', repo: 'viewer/demo' });
    assert.equal(conflict.isError, true);
    assert.match(conflict.content[0].text, /Conflicting owner/);
  });

  it('checks API lifecycle, combined status, validation, and MCP round-trip', async () => {
    // Seed a clean repo with a commit on main.
    const seedRes = await fetch(`${server.baseUrl}/__sandbox/seed`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        repos: [{ name: 'ci-demo', files: [{ path: 'README.md', content: 'ci\n' }] }],
      }),
    });
    const sha = (await seedRes.json()).repos[0].head_sha;

    // No check runs yet -> pending.
    const s0 = await (await fetch(`${server.baseUrl}/api/v3/repos/viewer/ci-demo/commits/main/status`)).json();
    assert.equal(s0.state, 'pending');
    assert.equal(s0.total_count, 0);

    // Invalid combos -> 422.
    const bad1 = await fetch(`${server.baseUrl}/api/v3/repos/viewer/ci-demo/check-runs`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'build', head_sha: sha, status: 'completed' }),
    });
    assert.equal(bad1.status, 422);

    const bad2 = await fetch(`${server.baseUrl}/api/v3/repos/viewer/ci-demo/check-runs`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'build', head_sha: sha, status: 'queued', conclusion: 'success' }),
    });
    assert.equal(bad2.status, 422);

    // Create queued -> pending.
    const r1 = await fetch(`${server.baseUrl}/api/v3/repos/viewer/ci-demo/check-runs`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'build', head_sha: sha, status: 'queued' }),
    });
    assert.equal(r1.status, 201);
    const run1 = await r1.json();
    assert.equal(run1.status, 'queued');
    assert.equal(run1.conclusion, null);

    const s1 = await (await fetch(`${server.baseUrl}/api/v3/repos/viewer/ci-demo/commits/${sha}/status`)).json();
    assert.equal(s1.state, 'pending');

    // Re-run same (name, head_sha) as completed/success -> updates in place, status flips to success.
    const r2 = await fetch(`${server.baseUrl}/api/v3/repos/viewer/ci-demo/check-runs`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'build', head_sha: sha, status: 'completed', conclusion: 'success' }),
    });
    assert.equal(r2.status, 200);
    const run2 = await r2.json();
    assert.equal(run2.id, run1.id);
    assert.equal(run2.conclusion, 'success');

    const listed = await (await fetch(`${server.baseUrl}/api/v3/repos/viewer/ci-demo/commits/main/check-runs`)).json();
    assert.equal(listed.total_count, 1);

    const s2 = await (await fetch(`${server.baseUrl}/api/v3/repos/viewer/ci-demo/commits/main/status`)).json();
    assert.equal(s2.state, 'success');

    // Second check fails via MCP -> combined status flips to failure.
    const mcpCall = async (name, args) => {
      const res = await fetch(`${server.baseUrl}/mcp`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
      });
      return (await res.json()).result;
    };

    const mcpRun = await mcpCall('create_check_run', {
      repo: 'viewer/ci-demo',
      name: 'lint',
      head_sha: sha,
      status: 'completed',
      conclusion: 'failure',
    });
    assert.equal(mcpRun.isError, false);
    assert.equal(mcpRun.structuredContent.conclusion, 'failure');

    const mcpList = await mcpCall('list_check_runs', { repo: 'viewer/ci-demo', ref: 'main' });
    assert.equal(mcpList.isError, false);
    assert.equal(mcpList.structuredContent.total_count, 2);

    const s3 = await (await fetch(`${server.baseUrl}/api/v3/repos/viewer/ci-demo/commits/main/status`)).json();
    assert.equal(s3.state, 'failure');
    assert.equal(s3.total_count, 2);
  });

  it('snapshot export -> reset -> import -> export is byte-identical and preserves counters', async () => {
    const mcpCall = async (name, args) => {
      const res = await fetch(`${server.baseUrl}/mcp`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
      });
      const body = await res.json();
      assert.equal(body.result?.isError, false, `${name} failed: ${JSON.stringify(body)}`);
      return body.result.structuredContent;
    };

    await fetch(`${server.baseUrl}/__sandbox/reset`, { method: 'POST' });
    await mcpCall('create_repo', { name: 'snap-repo', description: 'snapshot world' });
    const c1 = await mcpCall('commit_file', { repo: 'snap-repo', path: 'README.md', content: 'snap v1\n', message: 'init' });
    await mcpCall('create_branch', { repo: 'snap-repo', name: 'feat' });
    await mcpCall('commit_file', { repo: 'snap-repo', branch: 'feat', path: 'a.txt', content: 'hello\n', message: 'add a' });
    const pr = await mcpCall('create_pull_request', { repo: 'snap-repo', title: 'PR 1', head: 'feat', base: 'main' });
    await mcpCall('create_check_run', { repo: 'snap-repo', name: 'test', head_sha: c1.sha, status: 'completed', conclusion: 'success' });

    const exp1 = await (await fetch(`${server.baseUrl}/__sandbox/snapshot`)).text();
    const snap1 = JSON.parse(exp1);
    assert.equal(snap1.version, 3);
    assert.equal(snap1.repos.length, 1);
    assert.equal(snap1.repos[0].pulls.length, 1);
    assert.equal(snap1.repos[0].checkRuns.length, 1);
    assert.ok(Array.isArray(snap1.events) && snap1.events.length > 0);
    assert.ok(Array.isArray(snap1.trace) && snap1.trace.length > 0);

    await fetch(`${server.baseUrl}/__sandbox/reset`, { method: 'POST' });
    const emptyRepos = await (await fetch(`${server.baseUrl}/api/v3/user/repos`)).json();
    assert.deepEqual(emptyRepos, []);

    const impRes = await fetch(`${server.baseUrl}/__sandbox/snapshot`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: exp1,
    });
    assert.equal(impRes.status, 200);

    const exp2 = await (await fetch(`${server.baseUrl}/__sandbox/snapshot`)).text();
    assert.equal(exp2, exp1);

    // Next issue number continues from snapshot counter (PR was #1 -> next issue is #2).
    const nextIssue = await mcpCall('create_issue', { repo: 'snap-repo', title: 'After import' });
    assert.equal(nextIssue.number, pr.number + 1);

    // Malformed snapshots are rejected with 400 and leave the store untouched.
    const badVersion = await fetch(`${server.baseUrl}/__sandbox/snapshot`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ...snap1, version: 99 }),
    });
    assert.equal(badVersion.status, 400);

    const badField = await fetch(`${server.baseUrl}/__sandbox/snapshot`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ...snap1, unexpected: true }),
    });
    assert.equal(badField.status, 400);

    const badB64 = structuredClone(snap1);
    badB64.repos[0].objects[0].data = '!!!not-base64!!!';
    const b64Res = await fetch(`${server.baseUrl}/__sandbox/snapshot`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(badB64),
    });
    assert.equal(b64Res.status, 400);

    const dangling = structuredClone(snap1);
    dangling.repos[0].refs[0].sha = '0'.repeat(40);
    const danglingRes = await fetch(`${server.baseUrl}/__sandbox/snapshot`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(dangling),
    });
    assert.equal(danglingRes.status, 400);

    // Store still has snap-repo and the issue created after import.
    const issues = await mcpCall('list_issues', { repo: 'snap-repo', state: 'open' });
    assert.ok(issues.some((i) => i.number === pr.number + 1));
  });

  it('resets x-github-request-id sequence on POST /__sandbox/reset', async () => {
    await fetch(`${server.baseUrl}/__sandbox/reset`, { method: 'POST' });
    const ids1 = [];
    for (const reqPath of ['/healthz', '/api/v3/user', '/api/v3/user/repos']) {
      const res = await fetch(`${server.baseUrl}${reqPath}`);
      ids1.push(res.headers.get('x-github-request-id'));
    }

    await fetch(`${server.baseUrl}/__sandbox/reset`, { method: 'POST' });
    const ids2 = [];
    for (const reqPath of ['/healthz', '/api/v3/user', '/api/v3/user/repos']) {
      const res = await fetch(`${server.baseUrl}${reqPath}`);
      ids2.push(res.headers.get('x-github-request-id'));
    }

    assert.deepEqual(ids2, ids1);
    assert.equal(ids1[0], '000000000000000000000002');
  });

  it('combined status treats cancelled checks consistently as failure', async () => {
    const seedRes = await fetch(`${server.baseUrl}/__sandbox/seed`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        repos: [{ name: 'status-demo', files: [{ path: 'README.md', content: 'hi\n' }] }],
      }),
    });
    const sha = (await seedRes.json()).repos[0].head_sha;
    const postCheck = (name, status, conclusion) => fetch(`${server.baseUrl}/api/v3/repos/viewer/status-demo/check-runs`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name, head_sha: sha, status, ...(conclusion ? { conclusion } : {}) }),
    });
    const getStatus = async () => (await fetch(`${server.baseUrl}/api/v3/repos/viewer/status-demo/commits/main/status`)).json();

    assert.equal((await getStatus()).state, 'pending');

    await postCheck('ci', 'completed', 'success');
    assert.equal((await getStatus()).state, 'success');

    await postCheck('ci', 'completed', 'cancelled');
    const cancelled = await getStatus();
    assert.equal(cancelled.state, 'failure');
    assert.equal(cancelled.statuses[0].state, 'failure');

    await postCheck('lint', 'completed', 'failure');
    const both = await getStatus();
    assert.equal(both.state, 'failure');
    assert.ok(both.statuses.every((s) => s.state === 'failure'));
  });

  it('exercises remaining REST routes, contents parents, and PR mergeable honesty', async () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(process.cwd(), 'package.json'), 'utf8'));
    await fetch(`${server.baseUrl}/__sandbox/reset`, { method: 'POST' });

    // GET /api/v3 root
    const rootRes = await fetch(`${server.baseUrl}/api/v3`);
    assert.equal(rootRes.status, 200);
    assert.equal(rootRes.headers.get('x-oauth-scopes'), 'repo, read:org');
    assert.equal((await rootRes.json()).current_user_url, '/api/v3/user');

    // GET /api/v3/meta (version matches package.json)
    const metaRes = await fetch(`${server.baseUrl}/api/v3/meta`);
    assert.equal(metaRes.status, 200);
    assert.equal((await metaRes.json()).installed_version, pkg.version);

    // GET /api/v3/user
    const userRes = await fetch(`${server.baseUrl}/api/v3/user`);
    assert.equal(userRes.status, 200);
    assert.equal((await userRes.json()).login, 'viewer');

    // Create + PATCH repo
    await createRepo(server.baseUrl, 'rest-full');
    const patchRepo = await fetch(`${server.baseUrl}/api/v3/repos/viewer/rest-full`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ description: 'updated desc', private: true }),
    });
    assert.equal(patchRepo.status, 200);
    const patched = await patchRepo.json();
    assert.equal(patched.description, 'updated desc');
    assert.equal(patched.private, true);

    // Contents PUT create -> update -> dir listing -> DELETE with real parents
    const base = `${server.baseUrl}/api/v3/repos/viewer/rest-full`;
    const c1Res = await fetch(`${base}/contents/a.txt`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ message: 'create a', content: Buffer.from('one\n').toString('base64') }),
    });
    assert.equal(c1Res.status, 201);
    const c1 = await c1Res.json();
    assert.deepEqual(c1.commit.parents, []);

    const c2Res = await fetch(`${base}/contents/a.txt`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        message: 'update a',
        content: Buffer.from('one\ntwo\n').toString('base64'),
        sha: c1.content.sha,
      }),
    });
    assert.equal(c2Res.status, 200);
    const c2 = await c2Res.json();
    assert.deepEqual(c2.commit.parents, [{ sha: c1.commit.sha }]);

    const dirRes = await fetch(`${base}/contents/`);
    assert.equal(dirRes.status, 200);
    const dir = await dirRes.json();
    assert.ok(Array.isArray(dir) && dir.some((e) => e.name === 'a.txt' && e.type === 'file'));

    const delRes = await fetch(`${base}/contents/a.txt`, {
      method: 'DELETE',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ message: 'delete a', sha: c2.content.sha }),
    });
    assert.equal(delRes.status, 200);
    const delBody = await delRes.json();
    assert.deepEqual(delBody.commit.parents, [{ sha: c2.commit.sha }]);

    // Seed a file back for branch/ref/PR/merge tests
    const baseFile = await (await fetch(`${base}/contents/shared.txt`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ message: 'add shared', content: Buffer.from('base\n').toString('base64') }),
    })).json();

    // POST /git/refs + GET /branches + GET /commits
    const refRes = await fetch(`${base}/git/refs`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ref: 'refs/heads/feat', sha: baseFile.commit.sha }),
    });
    assert.equal(refRes.status, 201);
    const branches = await (await fetch(`${base}/branches`)).json();
    assert.deepEqual(branches.map((b) => b.name), ['feat', 'main']);
    const commits = await (await fetch(`${base}/commits`)).json();
    assert.ok(commits.length >= 4);

    // Labels GET/POST + issues/:n GET/PATCH + comments GET/POST
    const labelRes = await fetch(`${base}/labels`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'bug', color: '#ff0000', description: 'Something broke' }),
    });
    assert.equal(labelRes.status, 201);
    const labels = await (await fetch(`${base}/labels`)).json();
    assert.equal(labels.length, 1);
    assert.equal(labels[0].color, 'ff0000');

    const issue = await (await fetch(`${base}/issues`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ title: 'Initial bug', body: 'details', labels: ['bug'] }),
    })).json();
    const issueGet = await (await fetch(`${base}/issues/${issue.number}`)).json();
    assert.equal(issueGet.title, 'Initial bug');
    assert.equal(issueGet.labels[0].name, 'bug');

    const issuePatch = await (await fetch(`${base}/issues/${issue.number}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ title: 'Renamed bug', state: 'closed' }),
    })).json();
    assert.equal(issuePatch.title, 'Renamed bug');
    assert.equal(issuePatch.state, 'closed');

    const commentPost = await fetch(`${base}/issues/${issue.number}/comments`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ body: 'First comment' }),
    });
    assert.equal(commentPost.status, 201);
    const comments = await (await fetch(`${base}/issues/${issue.number}/comments`)).json();
    assert.equal(comments.length, 1);
    assert.equal(comments[0].body, 'First comment');

    // PR clean -> files -> merge
    await fetch(`${base}/contents/feat-only.txt`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ branch: 'feat', message: 'feat change', content: Buffer.from('hello\nworld\n').toString('base64') }),
    });
    const pr = await (await fetch(`${base}/pulls`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ title: 'Feat PR', head: 'feat', base: 'main' }),
    })).json();
    const prGet = await (await fetch(`${base}/pulls/${pr.number}`)).json();
    assert.equal(prGet.mergeable, true);
    assert.equal(prGet.mergeable_state, 'clean');

    const prFiles = await (await fetch(`${base}/pulls/${pr.number}/files`)).json();
    assert.equal(prFiles.length, 1);
    assert.equal(prFiles[0].filename, 'feat-only.txt');
    assert.equal(prFiles[0].status, 'added');
    assert.equal(prFiles[0].additions, 2);

    // Comment on PR via /issues/{n}/comments (matches GitHub / Octokit behavior)
    const prCommentRes = await fetch(`${base}/issues/${pr.number}/comments`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ body: 'PR conversation comment' }),
    });
    assert.equal(prCommentRes.status, 201);
    const prComments = await (await fetch(`${base}/issues/${pr.number}/comments`)).json();
    assert.equal(prComments.length, 1);
    assert.equal(prComments[0].body, 'PR conversation comment');

    const mergeRes = await fetch(`${base}/pulls/${pr.number}/merge`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({}),
    });
    assert.equal(mergeRes.status, 200);
    assert.equal((await mergeRes.json()).merged, true);
    const mergedGet = await (await fetch(`${base}/pulls/${pr.number}`)).json();
    assert.equal(mergedGet.mergeable, null);
    assert.equal(mergedGet.mergeable_state, 'unknown');

    // Conflicting PR reports mergeable: false / dirty
    const mainTip = (await (await fetch(`${base}/branches`)).json()).find((b) => b.name === 'main').commit.sha;
    await fetch(`${base}/git/refs`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ref: 'refs/heads/conflict', sha: mainTip }),
    });
    const sharedMain = await (await fetch(`${base}/contents/shared.txt`)).json();
    await fetch(`${base}/contents/shared.txt`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ branch: 'main', message: 'main edit', content: Buffer.from('main-v2\n').toString('base64'), sha: sharedMain.sha }),
    });
    await fetch(`${base}/contents/shared.txt`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ branch: 'conflict', message: 'branch edit', content: Buffer.from('conflict-v2\n').toString('base64'), sha: sharedMain.sha }),
    });
    const conflictPr = await (await fetch(`${base}/pulls`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ title: 'Conflict PR', head: 'conflict', base: 'main' }),
    })).json();
    assert.equal(conflictPr.mergeable, false);
    assert.equal(conflictPr.mergeable_state, 'dirty');

    // DELETE repo
    const delRepo = await fetch(`${server.baseUrl}/api/v3/repos/viewer/rest-full`, { method: 'DELETE' });
    assert.equal(delRepo.status, 204);
    const gone = await fetch(`${server.baseUrl}/api/v3/repos/viewer/rest-full`);
    assert.equal(gone.status, 404);
  });

  it('GraphQL resolves real issue comments, labels, PR diffs, mutations, and schema sweep', async () => {
    const gql = async (query, variables = {}) => {
      const res = await fetch(`${server.baseUrl}/api/graphql`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ query, variables }),
      });
      assert.equal(res.status, 200);
      return res.json();
    };

    const seedRes = await fetch(`${server.baseUrl}/__sandbox/seed`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        repos: [{
          name: 'gql-honest',
          description: 'GraphQL honesty test',
          files: [{ path: 'README.md', content: 'line1\nline2\n' }],
          branches: [{ name: 'feat', files: [{ path: 'README.md', content: 'line1\nline2-edited\nline3\n' }] }],
        }],
      }),
    });
    const repoId = (await seedRes.json()).repos[0].id;
    const base = `${server.baseUrl}/api/v3/repos/viewer/gql-honest`;

    // Add label and labeled issue via REST, verify through GraphQL
    await fetch(`${base}/labels`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'enhancement', color: '00ff00', description: 'Nice' }),
    });
    const restIssue = await (await fetch(`${base}/issues`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ title: 'Labeled', body: 'body', labels: ['enhancement'] }),
    })).json();
    await fetch(`${base}/issues/${restIssue.number}/comments`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ body: 'hello comment' }),
    });

    const q = await gql(`{
      viewer { login id name }
      repository(owner: "viewer", name: "gql-honest") {
        id
        databaseId
        name
        nameWithOwner
        owner { login id name }
        description
        isPrivate
        viewerPermission
        hasIssuesEnabled
        defaultBranchRef { name prefix }
        url
        createdAt
        updatedAt
        issue(number: 1) {
          id number title body state url createdAt updatedAt closed
          author { login }
          labels { totalCount pageInfo { hasNextPage startCursor endCursor } nodes { id name color description } }
          comments { totalCount pageInfo { hasNextPage startCursor endCursor } nodes { id body createdAt updatedAt author { login } url } }
          repository { name }
        }
      }
    }`);
    assert.equal(q.errors, undefined, JSON.stringify(q.errors));
    const issueData = q.data.repository.issue;
    assert.equal(issueData.labels.totalCount, 1);
    assert.equal(issueData.labels.nodes[0].name, 'enhancement');
    assert.equal(issueData.comments.totalCount, 1);
    assert.equal(issueData.comments.nodes[0].body, 'hello comment');
    assert.ok(issueData.comments.pageInfo.startCursor);

    // Mutations: createIssue, addComment, closeIssue, createPullRequest, mergePullRequest
    const repoGlobalId = Buffer.from(`Repository:${repoId}`).toString('base64');
    const created = await gql(`mutation($input: CreateIssueInput!) { createIssue(input: $input) { issue { id number title } clientMutationId } }`, {
      input: { repositoryId: repoGlobalId, title: 'Via GQL', body: 'created' },
    });
    assert.equal(created.errors, undefined);
    const gqlIssueId = created.data.createIssue.issue.id;

    const commented = await gql(`mutation($input: AddCommentInput!) { addComment(input: $input) { commentEdge { cursor node { id body } } } }`, {
      input: { subjectId: gqlIssueId, body: 'GQL comment' },
    });
    assert.equal(commented.errors, undefined);
    assert.equal(commented.data.addComment.commentEdge.node.body, 'GQL comment');

    const closed = await gql(`mutation($input: CloseIssueInput!) { closeIssue(input: $input) { issue { state closed } } }`, {
      input: { issueId: gqlIssueId },
    });
    assert.equal(closed.errors, undefined);
    assert.equal(closed.data.closeIssue.issue.closed, true);

    const prCreated = await gql(`mutation($input: CreatePullRequestInput!) { createPullRequest(input: $input) { pullRequest { id number state mergeable additions deletions changedFiles files { totalCount nodes { path additions deletions changeType } } } } }`, {
      input: { repositoryId: repoGlobalId, title: 'GQL PR', body: 'diff', headRefName: 'feat', baseRefName: 'main' },
    });
    assert.equal(prCreated.errors, undefined);
    const prObj = prCreated.data.createPullRequest.pullRequest;
    assert.equal(prObj.mergeable, 'MERGEABLE');
    assert.equal(prObj.changedFiles, 1);
    assert.equal(prObj.additions, 2);
    assert.equal(prObj.deletions, 1);
    assert.equal(prObj.files.nodes[0].changeType, 'MODIFIED');

    const merged = await gql(`mutation($input: MergePullRequestInput!) { mergePullRequest(input: $input) { pullRequest { merged state } } }`, {
      input: { pullRequestId: prObj.id },
    });
    assert.equal(merged.errors, undefined);
    assert.equal(merged.data.mergePullRequest.pullRequest.merged, true);

    // Schema honesty sweep: every advertised field on Query must not be unimplemented
    const schema = await gql(`{ __schema { types { name fields { name } } } }`);
    const types = Object.fromEntries(schema.data.__schema.types.map((t) => [t.name, t.fields.map((f) => f.name)]));
    assert.deepEqual(types.Query, ['viewer', 'repository', 'node']);
    assert.deepEqual(types.Mutation, ['createIssue', 'closeIssue', 'createPullRequest', 'mergePullRequest', 'markPullRequestReadyForReview', 'convertPullRequestToDraft', 'addPullRequestReview', 'addComment']);
    assert.ok(!types.Repository.includes('labels'));
    assert.ok(!types.User.includes('avatarUrl'));
    assert.ok(!types.IssueConnection.includes('edges'));
  });

  it('reports package.json version consistently from MCP initialize and REST meta', async () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(process.cwd(), 'package.json'), 'utf8'));
    const initRes = await fetch(`${server.baseUrl}/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'test', version: '0.0.0' } },
      }),
    });
    const initBody = await initRes.json();
    assert.equal(initBody.result.serverInfo.version, pkg.version);
    assert.equal(initBody.result.serverInfo.name, pkg.name);

    const meta = await (await fetch(`${server.baseUrl}/api/v3/meta`)).json();
    assert.equal(meta.installed_version, pkg.version);
  });

  it('records deterministic events across surfaces, supports filters, reset, and snapshot v1/v2', async () => {
    const mcpCall = async (name, args = {}) => {
      const res = await fetch(`${server.baseUrl}/mcp`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
      });
      const body = await res.json();
      assert.equal(body.result?.isError, false, `${name} failed: ${JSON.stringify(body)}`);
      return body.result.structuredContent;
    };

    const runWorkflow = async () => {
      await fetch(`${server.baseUrl}/__sandbox/reset`, { method: 'POST' });
      await mcpCall('create_repo', { name: 'ev-demo' });
      const c1 = await mcpCall('commit_file', { repo: 'ev-demo', path: 'README.md', content: 'v1\n', message: 'init' });
      await mcpCall('create_branch', { repo: 'ev-demo', name: 'feat' });
      await mcpCall('commit_file', { repo: 'ev-demo', branch: 'feat', path: 'a.txt', content: 'a\n', message: 'feat' });
      const iss = await mcpCall('create_issue', { repo: 'ev-demo', title: 'Track work' });
      await mcpCall('add_comment', { repo: 'ev-demo', number: iss.number, body: 'noted' });
      const pr = await mcpCall('create_pull_request', { repo: 'ev-demo', title: 'Add a', head: 'feat', base: 'main' });
      await mcpCall('create_check_run', { repo: 'ev-demo', name: 'ci', head_sha: c1.sha, status: 'completed', conclusion: 'success' });
      await mcpCall('merge_pull_request', { repo: 'ev-demo', pull_number: pr.number });
      return (await fetch(`${server.baseUrl}/__sandbox/events`)).text();
    };

    // Same request sequence yields byte-identical events log
    const raw1 = await runWorkflow();
    const raw2 = await runWorkflow();
    assert.equal(raw1, raw2);

    const { events } = JSON.parse(raw1);
    const pairs = events.map((e) => `${e.type}.${e.action}`);
    assert.deepEqual(pairs, [
      'repository.created',
      'push.pushed',
      'create.branch',
      'push.pushed',
      'issues.opened',
      'issue_comment.created',
      'pull_request.opened',
      'check_run.completed',
      'push.pushed',
      'pull_request.merged',
    ]);
    assert.deepEqual(events.map((e) => e.seq), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);

    // ?since and ?type filters
    const sinceRes = await (await fetch(`${server.baseUrl}/__sandbox/events?since=8`)).json();
    assert.deepEqual(sinceRes.events.map((e) => e.seq), [9, 10]);
    const typeRes = await (await fetch(`${server.baseUrl}/__sandbox/events?type=push`)).json();
    assert.equal(typeRes.events.length, 3);
    const badSince = await fetch(`${server.baseUrl}/__sandbox/events?since=-1`);
    assert.equal(badSince.status, 400);

    // Real git push emits create.branch + push.pushed
    const tmp = makeTempDir('forge-ev-git-');
    try {
      const repoUrl = `${server.baseUrl}/viewer/ev-demo.git`;
      git(['clone', repoUrl, 'w'], tmp);
      const w = path.join(tmp, 'w');
      git(['config', 'user.email', 'test@example.com'], w);
      git(['config', 'user.name', 'Test'], w);
      git(['checkout', '-b', 'git-branch'], w);
      fs.writeFileSync(path.join(w, 'g.txt'), 'from git\n');
      git(['add', 'g.txt'], w);
      git(['commit', '-m', 'git push'], w);
      git(['push', 'origin', 'git-branch'], w);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
    const afterGit = await (await fetch(`${server.baseUrl}/__sandbox/events?since=10`)).json();
    assert.deepEqual(afterGit.events.map((e) => `${e.type}.${e.action}`), ['create.branch', 'push.pushed']);
    assert.equal(afterGit.events[0].payload.ref, 'git-branch');

    // Seed starts from a clean log and emits implied events
    await fetch(`${server.baseUrl}/__sandbox/seed`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        repos: [{
          name: 'seeded-ev',
          files: [{ path: 'README.md', content: 'hi\n' }],
          branches: [{ name: 'b1', files: [{ path: 'x.txt', content: 'x\n' }] }],
          issues: [{ title: 'Seeded', body: '' }],
        }],
      }),
    });
    const seededEv = await (await fetch(`${server.baseUrl}/__sandbox/events`)).json();
    assert.deepEqual(seededEv.events.map((e) => `${e.type}.${e.action}`), [
      'repository.created',
      'push.pushed',
      'create.branch',
      'push.pushed',
      'issues.opened',
    ]);

    // Backward-compatible import of a v1 snapshot fixture (no events / eventSeq)
    const v2Snap = await (await fetch(`${server.baseUrl}/__sandbox/snapshot`)).json();
    const v1Snap = {
      version: 1,
      viewerLogin: v2Snap.viewerLogin,
      counters: { repoIdSeq: v2Snap.counters.repoIdSeq, tickSeq: v2Snap.counters.tickSeq },
      repos: v2Snap.repos,
    };
    const v1Imp = await fetch(`${server.baseUrl}/__sandbox/snapshot`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(v1Snap),
    });
    assert.equal(v1Imp.status, 200);
    const v1Ev = await (await fetch(`${server.baseUrl}/__sandbox/events`)).json();
    assert.deepEqual(v1Ev.events, []);
  });

  it('handles concurrent multi-agent commits, issues, and mixed bursts without lost updates', async () => {
    const mcpCall = async (name, args = {}) => {
      const res = await fetch(`${server.baseUrl}/mcp`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
      });
      const body = await res.json();
      assert.equal(body.result?.isError, false, `${name} failed: ${JSON.stringify(body)}`);
      return body.result.structuredContent;
    };

    await fetch(`${server.baseUrl}/__sandbox/reset`, { method: 'POST' });
    await mcpCall('create_repo', { name: 'conc-demo' });

    // 1. 20 concurrent commit_file calls to the same branch (different files)
    const commitResults = await Promise.all(
      Array.from({ length: 20 }, (_, i) =>
        mcpCall('commit_file', {
          repo: 'conc-demo',
          path: `file-${String(i).padStart(2, '0')}.txt`,
          content: `content-${i}\n`,
          message: `add file-${i}`,
        })),
    );
    assert.equal(commitResults.length, 20);
    const tree = await mcpCall('list_files', { repo: 'conc-demo' });
    assert.equal(tree.files.length, 20);

    const commits = await (await fetch(`${server.baseUrl}/api/v3/repos/viewer/conc-demo/commits`)).json();
    assert.equal(commits.length, 20);

    // Push events form an unbroken linear SHA chain
    const pushes = (await (await fetch(`${server.baseUrl}/__sandbox/events?type=push`)).json()).events;
    assert.equal(pushes.length, 20);
    for (let i = 1; i < pushes.length; i += 1) {
      assert.equal(pushes[i].payload.before, pushes[i - 1].payload.after);
    }

    // 2. 20 concurrent issue creations
    const issues = await Promise.all(
      Array.from({ length: 20 }, (_, i) =>
        mcpCall('create_issue', { repo: 'conc-demo', title: `Concurrent issue ${i}` })),
    );
    const numbers = issues.map((iss) => iss.number).sort((a, b) => a - b);
    assert.deepEqual(numbers, Array.from({ length: 20 }, (_, i) => i + 1));

    // 3. Mixed concurrent burst (commits + branch + PR + check runs)
    const headSha = commits[0].sha;
    await mcpCall('create_branch', { repo: 'conc-demo', name: 'burst' });
    await Promise.all([
      ...Array.from({ length: 5 }, (_, i) =>
        mcpCall('commit_file', { repo: 'conc-demo', branch: 'burst', path: `b-${i}.txt`, content: `b-${i}\n`, message: `b-${i}` })),
      mcpCall('create_pull_request', { repo: 'conc-demo', title: 'Burst PR', head: 'burst', base: 'main' }),
      ...Array.from({ length: 4 }, (_, i) =>
        mcpCall('create_check_run', { repo: 'conc-demo', name: `check-${i}`, head_sha: headSha, status: 'completed', conclusion: 'success' })),
    ]);

    const allEvents = (await (await fetch(`${server.baseUrl}/__sandbox/events`)).json()).events;
    const seqs = allEvents.map((e) => e.seq);
    assert.equal(new Set(seqs).size, seqs.length);
    for (let i = 1; i < seqs.length; i += 1) {
      assert.ok(seqs[i] > seqs[i - 1]);
    }
  });
});

describe('bin shim', () => {
  it('boots via bin/github-core-forge.js and serves /healthz', async () => {
    const { spawn } = await import('node:child_process');
    const root = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), '..');
    const child = spawn(process.execPath, [path.join(root, 'bin', 'github-core-forge.js')], {
      cwd: root,
      env: { ...process.env, PORT: '0', FORGE_ENV_URL: '', FORGE_SHOP_TOKEN: '' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    try {
      const port = await new Promise((resolve, reject) => {
        let out = '';
        const timer = setTimeout(() => reject(new Error('bin shim did not boot in 10s')), 10_000);
        child.stdout.on('data', (d) => {
          out += d.toString('utf8');
          const m = /\[entry\] listening on port (\d+)/.exec(out);
          if (m) {
            clearTimeout(timer);
            resolve(Number(m[1]));
          }
        });
        child.once('exit', (code) => {
          clearTimeout(timer);
          reject(new Error(`bin shim exited early (${code})`));
        });
      });
      const res = await fetch(`http://127.0.0.1:${port}/healthz`);
      assert.equal(res.status, 200);
      assert.deepEqual(await res.json(), { ok: true });
    } finally {
      child.kill('SIGTERM');
    }
  });
});

describe('auth guard on reset', () => {
  it('requires FORGE_SHOP_TOKEN for POST /__sandbox/reset when configured', async () => {
    const srv = await startServer({ FORGE_SHOP_TOKEN: 'secret-token' });
    try {
      const denied = await fetch(`${srv.baseUrl}/__sandbox/reset`, { method: 'POST' });
      assert.equal(denied.status, 401);

      const allowed = await fetch(`${srv.baseUrl}/__sandbox/reset`, {
        method: 'POST',
        headers: { authorization: 'Bearer secret-token' },
      });
      assert.equal(allowed.status, 200);
      assert.deepEqual(await allowed.json(), { ok: true });
    } finally {
      await srv.stop();
    }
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
