import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it, before, after } from 'node:test';
import { startServer } from './helpers.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BIN = path.join(ROOT, 'bin', 'github-core-forge.js');

function runCli(args, extraEnv = {}) {
  const env = { ...process.env };
  delete env.FORGE_SHOP_TOKEN;
  delete env.FORGE_EVALUATOR_TOKEN;
  Object.assign(env, extraEnv);
  const res = spawnSync(process.execPath, [BIN, ...args], {
    cwd: ROOT,
    env,
    encoding: 'utf8',
  });
  return { status: res.status, stdout: res.stdout, stderr: res.stderr };
}

async function gql(baseUrl, query, variables = {}, headers = {}) {
  const res = await fetch(`${baseUrl}/api/graphql`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify({ query, variables }),
  });
  assert.equal(res.status, 200);
  return res.json();
}

async function mcpCall(baseUrl, name, args, headers = {}) {
  const res = await fetch(`${baseUrl}/mcp`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
  });
  assert.equal(res.status, 200);
  return (await res.json()).result;
}

async function putFile(base, filePath, content, message, branch = 'main') {
  const res = await fetch(`${base}/contents/${filePath}`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ branch, message, content: Buffer.from(content, 'utf8').toString('base64') }),
  });
  assert.ok(res.status === 200 || res.status === 201);
  return res.json();
}

async function createBranch(base, name, sha) {
  const res = await fetch(`${base}/git/refs`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ ref: `refs/heads/${name}`, sha }),
  });
  assert.equal(res.status, 201);
}

describe('fidelity fixes and sweep', () => {
  let server;

  before(async () => {
    server = await startServer();
  });

  after(async () => {
    await server.stop();
  });

  it('guards PR merge with expected head SHA across REST, MCP, and GraphQL and honors custom commit messages', async () => {
    const url = server.baseUrl;
    await fetch(`${url}/__sandbox/reset`, { method: 'POST' });

    const repoRes = await fetch(`${url}/api/v3/user/repos`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'merge-guard' }),
    });
    assert.equal(repoRes.status, 201);
    const base = `${url}/api/v3/repos/viewer/merge-guard`;

    const init = await putFile(base, 'README.md', '# guard\n', 'init');
    const baseTipBefore = init.commit.sha;

    // --- REST merge guard ---
    await createBranch(base, 'rest-feat', init.commit.sha);
    const restHead1 = await putFile(base, 'rest.txt', 'v1\n', 'rest commit', 'rest-feat');
    const restPr = await (await fetch(`${base}/pulls`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ title: 'REST PR', body: 'default body', head: 'rest-feat', base: 'main' }),
    })).json();

    const staleSha = '0'.repeat(40);
    const staleRes = await fetch(`${base}/pulls/${restPr.number}/merge`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sha: staleSha }),
    });
    assert.equal(staleRes.status, 409);
    const staleBody = await staleRes.json();
    assert.match(staleBody.message, /modified/i);

    // Base ref, PR state, and events unchanged on mismatch.
    const mainCommitsAfterFail = await (await fetch(`${base}/commits?sha=main`)).json();
    assert.equal(mainCommitsAfterFail[0].sha, baseTipBefore);
    const prAfterFail = await (await fetch(`${base}/pulls/${restPr.number}`)).json();
    assert.equal(prAfterFail.state, 'open');
    assert.equal(prAfterFail.merged, false);
    const eventsAfterFail = await (await fetch(`${url}/__sandbox/events?type=pull_request`)).json();
    assert.equal(eventsAfterFail.events.some((e) => e.action === 'merged' && e.payload.number === restPr.number), false);

    // Correct sha + custom commit_title / commit_message merges cleanly.
    const okRes = await fetch(`${base}/pulls/${restPr.number}/merge`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        sha: restHead1.commit.sha,
        commit_title: 'Custom squash title',
        commit_message: 'Custom squash detail',
      }),
    });
    assert.equal(okRes.status, 200);
    const okBody = await okRes.json();
    assert.equal(okBody.merged, true);
    const mainCommitsAfterMerge = await (await fetch(`${base}/commits?sha=main`)).json();
    assert.equal(mainCommitsAfterMerge[0].sha, okBody.sha);
    assert.equal(mainCommitsAfterMerge[0].commit.message, 'Custom squash title\n\nCustom squash detail');

    // --- REST merge with no sha (existing behavior) ---
    await createBranch(base, 'no-sha-feat', okBody.sha);
    await putFile(base, 'nosha.txt', 'ok\n', 'no sha commit', 'no-sha-feat');
    const noShaPr = await (await fetch(`${base}/pulls`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ title: 'No SHA PR', head: 'no-sha-feat', base: 'main' }),
    })).json();
    const noShaMerge = await fetch(`${base}/pulls/${noShaPr.number}/merge`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({}),
    });
    assert.equal(noShaMerge.status, 200);
    const noShaMergedSha = (await noShaMerge.json()).sha;

    // --- MCP merge guard ---
    await createBranch(base, 'mcp-feat', noShaMergedSha);
    const mcpHead = await putFile(base, 'mcp.txt', 'm\n', 'mcp commit', 'mcp-feat');
    const mcpPr = await (await fetch(`${base}/pulls`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ title: 'MCP PR', head: 'mcp-feat', base: 'main' }),
    })).json();

    const mcpFail = await mcpCall(url, 'merge_pull_request', {
      repo: 'viewer/merge-guard',
      pull_number: mcpPr.number,
      expected_head_sha: staleSha,
    });
    assert.equal(mcpFail.isError, true);
    assert.match(mcpFail.content[0].text, /modified/i);
    assert.equal((await (await fetch(`${base}/pulls/${mcpPr.number}`)).json()).state, 'open');

    const mcpOk = await mcpCall(url, 'merge_pull_request', {
      repo: 'viewer/merge-guard',
      pull_number: mcpPr.number,
      expected_head_sha: mcpHead.commit.sha,
    });
    assert.equal(mcpOk.isError, false);
    const mcpMergedSha = mcpOk.structuredContent.sha;

    // --- GraphQL merge guard + custom headline/body ---
    await createBranch(base, 'gql-feat', mcpMergedSha);
    const gqlHead = await putFile(base, 'gql.txt', 'g\n', 'gql commit', 'gql-feat');
    const gqlPr = await (await fetch(`${base}/pulls`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ title: 'GQL PR', head: 'gql-feat', base: 'main' }),
    })).json();

    const gqlFail = await gql(url, `mutation($id: ID!, $oid: GitObjectID) {
      mergePullRequest(input: { pullRequestId: $id, expectedHeadOid: $oid }) { pullRequest { state } }
    }`, { id: gqlPr.node_id, oid: staleSha });
    assert.ok(Array.isArray(gqlFail.errors) && gqlFail.errors.length > 0);
    assert.match(gqlFail.errors[0].message, /modified/i);
    assert.equal((await (await fetch(`${base}/pulls/${gqlPr.number}`)).json()).state, 'open');

    const gqlOk = await gql(url, `mutation($id: ID!, $oid: GitObjectID) {
      mergePullRequest(input: { pullRequestId: $id, expectedHeadOid: $oid, commitHeadline: "GQL headline", commitBody: "GQL body" }) {
        pullRequest { state merged }
      }
    }`, { id: gqlPr.node_id, oid: gqlHead.commit.sha });
    assert.equal(gqlOk.errors, undefined);
    assert.equal(gqlOk.data.mergePullRequest.pullRequest.state, 'MERGED');
    assert.equal(gqlOk.data.mergePullRequest.pullRequest.merged, true);
    const latestMain = await (await fetch(`${base}/commits?sha=main`)).json();
    assert.equal(latestMain[0].commit.message, 'GQL headline\n\nGQL body');
  });

  it('uses three-dot merge-base diff consistently across REST and GraphQL on diverged branches', async () => {
    const url = server.baseUrl;
    await fetch(`${url}/__sandbox/reset`, { method: 'POST' });
    await fetch(`${url}/api/v3/user/repos`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'three-dot' }),
    });
    const base = `${url}/api/v3/repos/viewer/three-dot`;

    const root = await putFile(base, 'shared.txt', 'v0\n', 'root commit');
    await createBranch(base, 'feature', root.commit.sha);

    // Base diverges by touching base-only.txt; head touches pr-only.txt.
    await putFile(base, 'base-only.txt', 'base change\n', 'base diverges', 'main');
    await putFile(base, 'pr-only.txt', 'line1\nline2\n', 'head change', 'feature');

    const pr = await (await fetch(`${base}/pulls`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ title: 'Three-dot PR', head: 'feature', base: 'main' }),
    })).json();

    // REST pullJson reports real diff counts, and /files lists ONLY pr-only.txt.
    assert.equal(pr.changed_files, 1);
    assert.equal(pr.additions, 2);
    assert.equal(pr.deletions, 0);

    const restFiles = await (await fetch(`${base}/pulls/${pr.number}/files`)).json();
    assert.deepEqual(restFiles.map((f) => f.filename), ['pr-only.txt']);
    assert.equal(restFiles[0].status, 'added');
    assert.equal(restFiles[0].additions, 2);

    // GraphQL agrees identically with REST.
    const gqlRes = await gql(url, `{
      repository(owner: "viewer", name: "three-dot") {
        pullRequest(number: ${pr.number}) {
          changedFiles
          additions
          deletions
          files { nodes { path additions deletions changeType } }
        }
      }
    }`);
    assert.equal(gqlRes.errors, undefined);
    const gPr = gqlRes.data.repository.pullRequest;
    assert.equal(gPr.changedFiles, 1);
    assert.equal(gPr.additions, 2);
    assert.equal(gPr.deletions, 0);
    assert.deepEqual(gPr.files.nodes, [
      { path: 'pr-only.txt', additions: 2, deletions: 0, changeType: 'ADDED' },
    ]);
  });

  it('enforces DELETE contents sha check, PATCH state validation, and GraphQL PR comments', async () => {
    const url = server.baseUrl;
    await fetch(`${url}/__sandbox/reset`, { method: 'POST' });
    await fetch(`${url}/api/v3/user/repos`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'sweep-fixes' }),
    });
    const base = `${url}/api/v3/repos/viewer/sweep-fixes`;

    const created = await putFile(base, 'target.txt', 'keep\n', 'add target');
    const wrongDel = await fetch(`${base}/contents/target.txt`, {
      method: 'DELETE',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ message: 'bad sha', sha: '0'.repeat(40) }),
    });
    assert.equal(wrongDel.status, 409);
    assert.equal((await fetch(`${base}/contents/target.txt`)).status, 200);

    const rightDel = await fetch(`${base}/contents/target.txt`, {
      method: 'DELETE',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ message: 'good sha', sha: created.content.sha }),
    });
    assert.equal(rightDel.status, 200);
    assert.equal((await fetch(`${base}/contents/target.txt`)).status, 404);

    // Invalid state on PATCH /issues/{n} and PATCH /pulls/{n} -> 422.
    const issue = await (await fetch(`${base}/issues`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ title: 'State check' }),
    })).json();
    const badIssueState = await fetch(`${base}/issues/${issue.number}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ state: 'bogus' }),
    });
    assert.equal(badIssueState.status, 422);

    const seed2 = await putFile(base, 'file.txt', 'v1\n', 'seed branch');
    await createBranch(base, 'feat', seed2.commit.sha);
    const pr = await (await fetch(`${base}/pulls`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ title: 'PR state check', head: 'feat', base: 'main' }),
    })).json();
    const badPrState = await fetch(`${base}/pulls/${pr.number}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ state: 'bogus' }),
    });
    assert.equal(badPrState.status, 422);

    // GraphQL addComment accepts a PullRequest global node ID.
    const prComment = await gql(url, `mutation($subjectId: ID!, $body: String!) {
      addComment(input: { subjectId: $subjectId, body: $body }) {
        commentEdge { node { body } }
      }
    }`, { subjectId: pr.node_id, body: 'GraphQL comment on PR' });
    assert.equal(prComment.errors, undefined);
    assert.equal(prComment.data.addComment.commentEdge.node.body, 'GraphQL comment on PR');

    const restComments = await (await fetch(`${base}/issues/${pr.number}/comments`)).json();
    assert.deepEqual(restComments.map((c) => c.body), ['GraphQL comment on PR']);
  });
});

describe('evaluator and agent token separation', () => {
  let splitServer;
  let singleServer;

  before(async () => {
    splitServer = await startServer({
      FORGE_SHOP_TOKEN: 'agent-tok',
      FORGE_EVALUATOR_TOKEN: 'eval-tok',
    });
    singleServer = await startServer({
      FORGE_SHOP_TOKEN: 'single-tok',
    });
  });

  after(async () => {
    await splitServer.stop();
    await singleServer.stop();
  });

  it('blocks agent token from /__sandbox/* while allowing REST, MCP, and git', async () => {
    const url = splitServer.baseUrl;
    const agentAuth = { authorization: 'Bearer agent-tok' };
    const evalAuth = { authorization: 'Bearer eval-tok' };

    // Missing / wrong token -> 401.
    assert.equal((await fetch(`${url}/__sandbox/reset`, { method: 'POST' })).status, 401);
    assert.equal((await fetch(`${url}/__sandbox/reset`, { method: 'POST', headers: { authorization: 'Bearer wrong' } })).status, 401);

    // Agent token -> 403 on all sandbox endpoints.
    assert.equal((await fetch(`${url}/__sandbox/reset`, { method: 'POST', headers: agentAuth })).status, 403);
    assert.equal((await fetch(`${url}/__sandbox/events`, { headers: agentAuth })).status, 403);
    assert.equal((await fetch(`${url}/__sandbox/snapshot`, { headers: agentAuth })).status, 403);
    assert.equal((await fetch(`${url}/__sandbox/seed`, {
      method: 'POST',
      headers: { ...agentAuth, 'content-type': 'application/json' },
      body: JSON.stringify({ repos: [] }),
    })).status, 403);

    // Agent token still works on REST, MCP, and git.
    const createRes = await fetch(`${url}/api/v3/user/repos`, {
      method: 'POST',
      headers: { ...agentAuth, 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'agent-repo' }),
    });
    assert.equal(createRes.status, 201);
    const mcpRes = await fetch(`${url}/mcp`, {
      method: 'POST',
      headers: { ...agentAuth, 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    });
    assert.equal(mcpRes.status, 200);
    const gitRes = await fetch(`${url}/viewer/agent-repo.git/info/refs?service=git-upload-pack`, { headers: agentAuth });
    assert.equal(gitRes.status, 200);

    // Evaluator token works on sandbox endpoints.
    assert.equal((await fetch(`${url}/__sandbox/events`, { headers: evalAuth })).status, 200);
    assert.equal((await fetch(`${url}/__sandbox/snapshot`, { headers: evalAuth })).status, 200);
    assert.equal((await fetch(`${url}/__sandbox/reset`, { method: 'POST', headers: evalAuth })).status, 200);

    // CLI uses FORGE_EVALUATOR_TOKEN for sandbox commands; agent-only token fails with HTTP 403.
    const cliOk = runCli(['events', '--url', url], { FORGE_EVALUATOR_TOKEN: 'eval-tok' });
    assert.equal(cliOk.status, 0, cliOk.stderr);
    const cliResetOk = runCli(['reset', '--url', url], { FORGE_EVALUATOR_TOKEN: 'eval-tok' });
    assert.equal(cliResetOk.status, 0, cliResetOk.stderr);
    const cliAgentFail = runCli(['reset', '--url', url], { FORGE_SHOP_TOKEN: 'agent-tok' });
    assert.equal(cliAgentFail.status, 1);
    assert.match(cliAgentFail.stderr, /403/);
  });

  it('keeps single-token behavior when FORGE_EVALUATOR_TOKEN is unset', async () => {
    const url = singleServer.baseUrl;
    assert.equal((await fetch(`${url}/__sandbox/reset`, { method: 'POST' })).status, 401);
    assert.equal((await fetch(`${url}/__sandbox/reset`, {
      method: 'POST',
      headers: { authorization: 'Bearer single-tok' },
    })).status, 200);
  });
});
