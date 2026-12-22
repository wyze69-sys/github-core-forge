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

async function mcpResult(request, name, args) {
  const response = await request('/mcp', 'POST', {
    jsonrpc: '2.0', id: 1, method: 'tools/call',
    params: { name, arguments: { ...repo, ...args } },
  });
  assert.equal(response.status, 200);
  assert.ok(response.body.result, JSON.stringify(response.body));
  return response.body.result;
}

async function mcp(request, name, args) {
  const result = await mcpResult(request, name, args);
  assert.equal(result.isError, false, JSON.stringify(result));
  return result.structuredContent;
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
  const before = await openPull(request);
  assert.deepEqual(counts(before), [1, 1, 1]);
  const merged = await mcp(request, 'merge_pull_request', { pull_number: 1, merge_method: 'merge' });
  assert.deepEqual(counts(merged.pull_request), [1, 1, 1]);
});

async function openPull(request) {
  await seed(request);
  await mcp(request, 'commit_file', { branch: 'feat', path: 'README.md', content: 'new\n', message: 'Edit README' });
  return mcp(request, 'create_pull_request', { title: 'Edit README', head: 'feat', base: 'main' });
}

async function getJson(request, path) {
  const response = await request(path);
  assert.equal(response.status, 200);
  return response.body;
}

async function graphql(request, query) {
  const response = await request('/api/graphql', 'POST', { query });
  assert.equal(response.status, 200);
  return response.body;
}

async function assertHistory(request, original, mergeSha) {
  const rest = await getJson(request, pullPath);
  const mcpPull = await mcp(request, 'get_pull_request', { pull_number: 1 });
  for (const pull of [rest, mcpPull]) {
    assert.equal(pull.merged, true);
    assert.equal(pull.merge_commit_sha, mergeSha);
    assert.equal(pull.head.sha, original.head.sha);
    assert.equal(pull.base.sha, original.base.sha);
    assert.deepEqual(counts(pull), [1, 1, 1]);
  }
  const expectedFiles = [{ filename: 'README.md', status: 'modified', additions: 1, deletions: 1, changes: 2 }];
  for (const files of [await getJson(request, `${pullPath}/files`), mcpPull.files]) {
    assert.deepEqual(files.map(({ filename, status, additions, deletions, changes }) =>
      ({ filename, status, additions, deletions, changes })), expectedFiles);
  }
  const gql = await graphql(request, `{
    repository(owner: "viewer", name: "demo") {
      pullRequest(number: 1) {
        state merged additions deletions changedFiles
        files { nodes { path additions deletions changeType } }
      }
    }
  }`);
  assert.equal(gql.errors, undefined, JSON.stringify(gql.errors));
  assert.deepEqual(gql.data.repository.pullRequest, {
    state: 'MERGED', merged: true, additions: 1, deletions: 1, changedFiles: 1,
    files: { nodes: [{ path: 'README.md', additions: 1, deletions: 1, changeType: 'MODIFIED' }] },
  });
}

async function assertUnchanged(request, before) {
  const after = await getJson(request, '/__sandbox/snapshot');
  assert.deepEqual(after.repos, before.repos);
  assert.deepEqual(after.events, before.events);
  assert.equal(after.counters.tickSeq, before.counters.tickSeq);
}

const mergeMethods = ['merge', 'squash', 'rebase'];

async function assertRepeatMergesRejected(request, pull, before) {
  for (const method of mergeMethods) {
    const rest = await request(`${pullPath}/merge`, 'PUT', { merge_method: method });
    assert.equal(rest.status, 405, `REST ${method}`);
    await assertUnchanged(request, before);

    const mcpMerge = await mcpResult(request, 'merge_pull_request', { pull_number: 1, merge_method: method });
    assert.equal(mcpMerge.isError, true, `MCP ${method}`);
    assert.match(mcpMerge.content[0].text, /not-open/);
    await assertUnchanged(request, before);

    const gql = await graphql(request, `mutation {
      mergePullRequest(input: { pullRequestId: "${pull.node_id}", mergeMethod: ${method.toUpperCase()} }) {
        pullRequest { merged state }
      }
    }`);
    assert.match(gql.errors?.[0]?.message ?? '', /not-open/, `GraphQL ${method}`);
    assert.equal(gql.data?.mergePullRequest ?? null, null);
    await assertUnchanged(request, before);
  }
}

for (const method of mergeMethods) {
  test(`merged PR is terminal and retains its ${method} diff history`, async () => {
    const request = requestHandler();
    const original = await openPull(request);
    assert.deepEqual(counts(original), [1, 1, 1]);
    const merged = await request(`${pullPath}/merge`, 'PUT', { merge_method: method });
    assert.equal(merged.status, 200);
    assert.equal(merged.body.merged, true);
    const before = await getJson(request, '/__sandbox/snapshot');

    for (const patch of [
      { state: 'open' },
      { state: 'open', title: 'Must not change', body: 'Must not change', labels: ['new'] },
    ]) {
      const reopen = await request(pullPath, 'PATCH', patch);
      assert.equal(reopen.status, 422);
      assert.match(reopen.body.errors[0].message, /cannot be reopened/);
      await assertUnchanged(request, before);
    }
    assert.equal((await getJson(request, pullPath)).state, 'closed');
    await assertRepeatMergesRejected(request, original, before);
    await assertHistory(request, original, merged.body.sha);

    await mcp(request, 'commit_file', { branch: 'feat', path: 'README.md', content: 'later\nextra\n', message: 'Advance head' });
    await mcp(request, 'commit_file', { branch: 'main', path: 'README.md', content: 'later\n', message: 'Advance base' });
    await assertHistory(request, original, merged.body.sha);
  });

  test(`merged flag rejects repeat merges even with a legacy open state after ${method}`, async () => {
    const request = requestHandler();
    const original = await openPull(request);
    const merged = await request(`${pullPath}/merge`, 'PUT', { merge_method: method });
    assert.equal(merged.status, 200);

    // Simulate a snapshot saved by the old, erroneous reopen path.
    const snapshot = await getJson(request, '/__sandbox/snapshot');
    snapshot.repos[0].pulls[0].state = 'open';
    snapshot.repos[0].issues[0].state = 'open';
    assert.equal((await request('/__sandbox/snapshot', 'POST', snapshot)).status, 200);
    const before = await getJson(request, '/__sandbox/snapshot');
    assert.equal(before.repos[0].pulls[0].state, 'open');
    assert.equal(before.repos[0].pulls[0].merged, true);

    await assertRepeatMergesRejected(request, original, before);
    await assertHistory(request, original, merged.body.sha);
  });
}

test('closing and reopening an unmerged PR restores live diff history', async () => {
  const request = requestHandler();
  const original = await openPull(request);
  const closed = await request(pullPath, 'PATCH', { state: 'closed' });
  assert.equal(closed.status, 200);
  assert.equal(closed.body.state, 'closed');
  assert.equal(closed.body.merged, false);
  await mcp(request, 'commit_file', { branch: 'feat', path: 'README.md', content: 'new\nextra\n', message: 'Edit again' });
  assert.deepEqual(counts(await getJson(request, pullPath)), [1, 1, 1]);

  const reopened = await request(pullPath, 'PATCH', { state: 'open' });
  assert.equal(reopened.status, 200);
  assert.equal(reopened.body.state, 'open');
  assert.equal(reopened.body.merged, false);
  assert.notEqual(reopened.body.head.sha, original.head.sha);
  assert.deepEqual(counts(reopened.body), [2, 1, 1]);
  const { events } = await getJson(request, '/__sandbox/events?type=pull_request');
  assert.deepEqual(events.map((event) => event.action), ['opened', 'closed', 'reopened']);
});
