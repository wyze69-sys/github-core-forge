import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it, before, after } from 'node:test';
import { startServer } from './helpers.js';

function git(args, cwd) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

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

function stripTrace(snapText) {
  const obj = JSON.parse(snapText);
  delete obj.trace;
  if (obj.counters) delete obj.counters.traceSeq;
  return JSON.stringify(obj);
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

  it('supports merge commit, squash, and rebase PR merge methods with guards, conflicts, determinism, and git clone-back', async () => {
    const url = server.baseUrl;
    const staleSha = '0'.repeat(40);

    const setupRepo = async (name) => {
      await fetch(`${url}/__sandbox/reset`, { method: 'POST' });
      const r = await fetch(`${url}/api/v3/user/repos`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name }),
      });
      assert.equal(r.status, 201);
      return `${url}/api/v3/repos/viewer/${name}`;
    };

    const withClone = (repoName, fn) => {
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-merge-'));
      try {
        git(['-c', 'core.autocrlf=false', 'clone', `${url}/viewer/${repoName}.git`, 'w'], tmp);
        const w = path.join(tmp, 'w');
        git(['fsck', '--full'], w);
        fn(w);
      } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
      }
    };

    // --- Invalid merge_method across REST, MCP, GraphQL ---
    {
      const base = await setupRepo('mm-invalid');
      const init = await putFile(base, 'README.md', 'v1\n', 'init');
      await createBranch(base, 'feat', init.commit.sha);
      await putFile(base, 'f.txt', 'f\n', 'feat commit', 'feat');
      const pr = await (await fetch(`${base}/pulls`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ title: 'PR', head: 'feat', base: 'main' }),
      })).json();

      const badRest = await fetch(`${base}/pulls/${pr.number}/merge`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ merge_method: 'fast-forward' }),
      });
      assert.equal(badRest.status, 422);

      const badMcp = await mcpCall(url, 'merge_pull_request', {
        repo: 'viewer/mm-invalid',
        pull_number: pr.number,
        merge_method: 'bogus',
      });
      assert.equal(badMcp.isError, true);

      const badGql = await gql(url, `mutation($id: ID!) {
        mergePullRequest(input: { pullRequestId: $id, mergeMethod: BOGUS }) { pullRequest { merged } }
      }`, { id: pr.node_id });
      assert.ok(Array.isArray(badGql.errors) && badGql.errors.length > 0);
      assert.equal((await (await fetch(`${base}/pulls/${pr.number}`)).json()).state, 'open');
    }

    // --- Merge commit (default) ---
    {
      const base = await setupRepo('mm-merge');
      const init = await putFile(base, 'shared.txt', 'base\n', 'init');
      await createBranch(base, 'feat', init.commit.sha);
      const baseTip = (await putFile(base, 'base.txt', 'from base\n', 'base advance', 'main')).commit.sha;
      await putFile(base, 'feat1.txt', 'one\n', 'feat commit 1', 'feat');
      const headTip = (await putFile(base, 'feat2.txt', 'two\n', 'feat commit 2', 'feat')).commit.sha;

      const pr = await (await fetch(`${base}/pulls`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ title: 'Merge PR', body: 'body', head: 'feat', base: 'main' }),
      })).json();

      const guardFail = await fetch(`${base}/pulls/${pr.number}/merge`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ sha: staleSha }),
      });
      assert.equal(guardFail.status, 409);

      // Default method is merge commit (no merge_method passed).
      const mergedRes = await fetch(`${base}/pulls/${pr.number}/merge`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ sha: headTip }),
      });
      assert.equal(mergedRes.status, 200);
      const merged = await mergedRes.json();
      assert.equal(merged.merged, true);

      const prAfter = await (await fetch(`${base}/pulls/${pr.number}`)).json();
      assert.equal(prAfter.merge_commit_sha, merged.sha);
      assert.equal(prAfter.head.sha, headTip);

      const evs = (await (await fetch(`${url}/__sandbox/events?type=pull_request`)).json()).events;
      const mergedEv = evs.find((e) => e.action === 'merged' && e.payload.number === pr.number);
      assert.equal(mergedEv.payload.merge_method, 'merge');

      withClone('mm-merge', (w) => {
        const parents = git(['rev-list', '--parents', '-n', '1', 'HEAD'], w).trim().split(/\s+/);
        assert.deepEqual(parents, [merged.sha, baseTip, headTip]);
        assert.equal(fs.readFileSync(path.join(w, 'base.txt'), 'utf8'), 'from base\n');
        assert.equal(fs.readFileSync(path.join(w, 'feat1.txt'), 'utf8'), 'one\n');
        assert.equal(fs.readFileSync(path.join(w, 'feat2.txt'), 'utf8'), 'two\n');
      });

      // Conflicting merge leaves world unchanged.
      const beforeBase = merged.sha;
      await createBranch(base, 'conf', beforeBase);
      const sharedSha = (await (await fetch(`${base}/contents/shared.txt`)).json()).sha;
      await fetch(`${base}/contents/shared.txt`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ branch: 'main', message: 'm edit', content: Buffer.from('main\n').toString('base64'), sha: sharedSha }),
      });
      await fetch(`${base}/contents/shared.txt`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ branch: 'conf', message: 'c edit', content: Buffer.from('conf\n').toString('base64'), sha: sharedSha }),
      });
      const confPr = await (await fetch(`${base}/pulls`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ title: 'Conflict', head: 'conf', base: 'main' }),
      })).json();
      const snapBefore = await (await fetch(`${url}/__sandbox/snapshot`)).text();
      const confRes = await fetch(`${base}/pulls/${confPr.number}/merge`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ merge_method: 'merge' }),
      });
      assert.equal(confRes.status, 405);
      const snapAfter = await (await fetch(`${url}/__sandbox/snapshot`)).text();
      assert.equal(stripTrace(snapAfter), stripTrace(snapBefore));
      const tr = (await (await fetch(`${url}/__sandbox/trace?type=pull_request.merged`)).json()).trace;
      assert.equal(tr.at(-1).status, 405);
    }

    // --- Squash merge (explicit via REST, MCP, GraphQL) ---
    {
      const base = await setupRepo('mm-squash');
      const init = await putFile(base, 'shared.txt', 'base\n', 'init');
      await createBranch(base, 'feat', init.commit.sha);
      const baseTip = (await putFile(base, 'base.txt', 'b\n', 'base advance', 'main')).commit.sha;
      await putFile(base, 'f1.txt', '1\n', 'c1', 'feat');
      const headTip = (await putFile(base, 'f2.txt', '2\n', 'c2', 'feat')).commit.sha;
      const pr = await (await fetch(`${base}/pulls`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ title: 'Squash PR', body: 'squash body', head: 'feat', base: 'main' }),
      })).json();

      assert.equal((await fetch(`${base}/pulls/${pr.number}/merge`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ merge_method: 'squash', sha: staleSha }),
      })).status, 409);

      const ok = await (await fetch(`${base}/pulls/${pr.number}/merge`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ merge_method: 'squash', sha: headTip, commit_title: 'Squashed', commit_message: 'All in one' }),
      })).json();
      assert.equal(ok.merged, true);

      const evs = (await (await fetch(`${url}/__sandbox/events?type=pull_request`)).json()).events;
      assert.equal(evs.find((e) => e.action === 'merged').payload.merge_method, 'squash');

      withClone('mm-squash', (w) => {
        const parents = git(['rev-list', '--parents', '-n', '1', 'HEAD'], w).trim().split(/\s+/);
        assert.deepEqual(parents, [ok.sha, baseTip]);
        assert.equal(git(['log', '-1', '--format=%B', 'HEAD'], w).trim(), 'Squashed\n\nAll in one');
        assert.equal(fs.readFileSync(path.join(w, 'base.txt'), 'utf8'), 'b\n');
        assert.equal(fs.readFileSync(path.join(w, 'f1.txt'), 'utf8'), '1\n');
        assert.equal(fs.readFileSync(path.join(w, 'f2.txt'), 'utf8'), '2\n');
      });

      // MCP squash + GraphQL squash
      await createBranch(base, 'mcp-sq', ok.sha);
      await putFile(base, 'mcp.txt', 'm\n', 'mcp', 'mcp-sq');
      const mcpPr = await (await fetch(`${base}/pulls`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ title: 'MCP sq', head: 'mcp-sq', base: 'main' }),
      })).json();
      const mcpOut = await mcpCall(url, 'merge_pull_request', {
        repo: 'viewer/mm-squash',
        pull_number: mcpPr.number,
        merge_method: 'squash',
      });
      assert.equal(mcpOut.isError, false);
      const sq1Sha = mcpOut.structuredContent.sha;

      await createBranch(base, 'gql-sq', sq1Sha);
      await putFile(base, 'gql.txt', 'g\n', 'gql', 'gql-sq');
      const gqlPr = await (await fetch(`${base}/pulls`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ title: 'GQL sq', head: 'gql-sq', base: 'main' }),
      })).json();
      const gqlOut = await gql(url, `mutation($id: ID!) {
        mergePullRequest(input: { pullRequestId: $id, mergeMethod: SQUASH }) { pullRequest { merged } }
      }`, { id: gqlPr.node_id });
      assert.equal(gqlOut.errors, undefined);
      assert.equal(gqlOut.data.mergePullRequest.pullRequest.merged, true);
      const mainLatest = (await (await fetch(`${base}/commits?sha=main`)).json())[0];
      assert.deepEqual(mainLatest.parents.map((p) => p.sha), [sq1Sha]);
    }

    // --- Rebase merge (diverged and linear replay, determinism, conflict atomicity) ---
    const runRebaseScenario = async (name) => {
      const base = await setupRepo(name);
      const init = await putFile(base, 'shared.txt', 'base\n', 'init');
      await createBranch(base, 'feat', init.commit.sha);
      const baseTip = (await putFile(base, 'base.txt', 'b\n', 'base advance', 'main')).commit.sha;
      const c1 = (await putFile(base, 'f1.txt', '1\n', 'feat one', 'feat')).commit.sha;
      const c2 = (await putFile(base, 'f2.txt', '2\n', 'feat two', 'feat')).commit.sha;
      const pr = await (await fetch(`${base}/pulls`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ title: 'Rebase PR', head: 'feat', base: 'main' }),
      })).json();

      assert.equal((await fetch(`${base}/pulls/${pr.number}/merge`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ merge_method: 'rebase', sha: staleSha }),
      })).status, 409);

      const res = await fetch(`${base}/pulls/${pr.number}/merge`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ merge_method: 'rebase', sha: c2 }),
      });
      assert.equal(res.status, 200);
      const body = await res.json();
      return { base, baseTip, c1, c2, pr, mergedSha: body.sha };
    };

    const r1 = await runRebaseScenario('mm-rebase');
    assert.notEqual(r1.mergedSha, r1.c2);

    const prAfterR1 = await (await fetch(`${r1.base}/pulls/${r1.pr.number}`)).json();
    assert.equal(prAfterR1.merge_commit_sha, r1.mergedSha);
    assert.equal(prAfterR1.head.sha, r1.c2);

    const r1Evs = (await (await fetch(`${url}/__sandbox/events?type=pull_request`)).json()).events;
    assert.equal(r1Evs.find((e) => e.action === 'merged').payload.merge_method, 'rebase');

    withClone('mm-rebase', (w) => {
      const log = git(['log', '--format=%H|%P|%s', 'HEAD'], w).trim().split('\n');
      assert.equal(log.length, 4); // feat two', feat one', base advance, init
      const [top, mid, baseLine] = log.map((line) => line.split('|'));
      assert.equal(top[0], r1.mergedSha);
      assert.equal(top[1], mid[0]); // single parent
      assert.equal(top[2], 'feat two');
      assert.notEqual(mid[0], r1.c1);
      assert.equal(mid[1], baseLine[0]); // single parent
      assert.equal(mid[2], 'feat one');
      assert.equal(baseLine[0], r1.baseTip);
      assert.equal(fs.readFileSync(path.join(w, 'base.txt'), 'utf8'), 'b\n');
      assert.equal(fs.readFileSync(path.join(w, 'f1.txt'), 'utf8'), '1\n');
      assert.equal(fs.readFileSync(path.join(w, 'f2.txt'), 'utf8'), '2\n');
    });

    // Determinism check: identical sequence yields identical rebased SHA.
    const r2 = await runRebaseScenario('mm-rebase');
    assert.equal(r2.mergedSha, r1.mergedSha);

    // Rebase already based on the base tip still rewrites commit SHAs.
    await createBranch(r2.base, 'ff', r2.mergedSha);
    const ffTip = (await putFile(r2.base, 'ff.txt', 'ff\n', 'ff commit', 'ff')).commit.sha;
    const ffPr = await (await fetch(`${r2.base}/pulls`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ title: 'FF PR', head: 'ff', base: 'main' }),
    })).json();
    const ffOut = await gql(url, `mutation($id: ID!) {
      mergePullRequest(input: { pullRequestId: $id, mergeMethod: REBASE }) { pullRequest { merged state } }
    }`, { id: ffPr.node_id });
    assert.equal(ffOut.errors, undefined);
    const ffPrAfter = await (await fetch(`${r2.base}/pulls/${ffPr.number}`)).json();
    assert.notEqual(ffPrAfter.merge_commit_sha, ffTip);
    const ffCommit = (await (await fetch(`${r2.base}/commits?sha=main`)).json())[0];
    assert.equal(ffCommit.sha, ffPrAfter.merge_commit_sha);
    assert.deepEqual(ffCommit.parents.map((p) => p.sha), [r2.mergedSha]);
    assert.equal(ffPrAfter.head.sha, ffTip);

    // Rebase conflict on 2nd of 2 commits: 405 and ENTIRE snapshot unchanged.
    await createBranch(r2.base, 'rconf', ffCommit.sha);
    const sharedSha = (await (await fetch(`${r2.base}/contents/shared.txt`)).json()).sha;
    await fetch(`${r2.base}/contents/shared.txt`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ branch: 'main', message: 'main edit', content: Buffer.from('main-v2\n').toString('base64'), sha: sharedSha }),
    });
    await putFile(r2.base, 'clean-step.txt', 'ok\n', 'step 1 clean', 'rconf');
    await fetch(`${r2.base}/contents/shared.txt`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ branch: 'rconf', message: 'step 2 conflict', content: Buffer.from('rconf-v2\n').toString('base64'), sha: sharedSha }),
    });
    const rconfPr = await (await fetch(`${r2.base}/pulls`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ title: 'Rebase conflict', head: 'rconf', base: 'main' }),
    })).json();
    const snapBefore = await (await fetch(`${url}/__sandbox/snapshot`)).text();
    const rconfRes = await fetch(`${r2.base}/pulls/${rconfPr.number}/merge`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ merge_method: 'rebase' }),
    });
    assert.equal(rconfRes.status, 405);
    const snapAfter = await (await fetch(`${url}/__sandbox/snapshot`)).text();
    assert.equal(stripTrace(snapAfter), stripTrace(snapBefore));
    const tr = (await (await fetch(`${url}/__sandbox/trace?type=pull_request.merged`)).json()).trace;
    assert.equal(tr.at(-1).status, 405);
  });

  it('computes full PR mergeable_state values and precedence across REST and GraphQL', async () => {
    const url = server.baseUrl;
    await fetch(`${url}/__sandbox/reset`, { method: 'POST' });
    await fetch(`${url}/api/v3/user/repos`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'mstate' }),
    });
    const base = `${url}/api/v3/repos/viewer/mstate`;

    const init = await putFile(base, 'shared.txt', 'v0\n', 'init');
    await createBranch(base, 'feat', init.commit.sha);
    const headTip = (await putFile(base, 'feat.txt', 'f\n', 'feat commit', 'feat')).commit.sha;

    const pr = await (await fetch(`${base}/pulls`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ title: 'State PR', head: 'feat', base: 'main' }),
    })).json();

    const getStates = async (num = pr.number) => {
      const rest = await (await fetch(`${base}/pulls/${num}`)).json();
      const g = await gql(url, `{
        repository(owner: "viewer", name: "mstate") {
          pullRequest(number: ${num}) { mergeable mergeStateStatus }
        }
      }`);
      assert.equal(g.errors, undefined);
      return {
        mergeable: rest.mergeable,
        state: rest.mergeable_state,
        gqlMergeable: g.data.repository.pullRequest.mergeable,
        gqlState: g.data.repository.pullRequest.mergeStateStatus,
      };
    };

    const postCheck = async (name, sha, status, conclusion) => {
      const res = await fetch(`${base}/check-runs`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name, head_sha: sha, status, ...(conclusion ? { conclusion } : {}) }),
      });
      assert.ok(res.status === 200 || res.status === 201);
    };

    // 1. Up to date, no checks -> clean.
    assert.deepEqual(await getStates(), { mergeable: true, state: 'clean', gqlMergeable: 'MERGEABLE', gqlState: 'CLEAN' });

    // 2. Optional checks do not block merges on an unprotected branch.
    await postCheck('ci', headTip, 'queued');
    assert.deepEqual(await getStates(), { mergeable: true, state: 'clean', gqlMergeable: 'MERGEABLE', gqlState: 'CLEAN' });

    await postCheck('ci', headTip, 'in_progress');
    assert.equal((await getStates()).state, 'clean');

    await postCheck('ci', headTip, 'completed', 'failure');
    assert.deepEqual(await getStates(), { mergeable: true, state: 'unstable', gqlMergeable: 'MERGEABLE', gqlState: 'UNSTABLE' });

    await postCheck('ci', headTip, 'completed', 'cancelled');
    assert.equal((await getStates()).state, 'unstable');

    // All green (success + neutral + skipped) -> clean.
    await postCheck('ci', headTip, 'completed', 'success');
    await postCheck('lint', headTip, 'completed', 'neutral');
    await postCheck('opt', headTip, 'completed', 'skipped');
    assert.deepEqual(await getStates(), { mergeable: true, state: 'clean', gqlMergeable: 'MERGEABLE', gqlState: 'CLEAN' });

    // 3. Base advances non-conflictingly -> behind.
    await putFile(base, 'base-only.txt', 'b\n', 'base advance', 'main');
    assert.deepEqual(await getStates(), { mergeable: true, state: 'behind', gqlMergeable: 'MERGEABLE', gqlState: 'BEHIND' });

    // 4. Precedence: a failing required check blocks even when behind.
    const protection = await fetch(`${base}/branches/main/protection`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ required_status_checks: { strict: true, contexts: ['ci'] } }),
    });
    assert.equal(protection.status, 200);
    await postCheck('ci', headTip, 'completed', 'failure');
    assert.deepEqual(await getStates(), { mergeable: true, state: 'blocked', gqlMergeable: 'MERGEABLE', gqlState: 'BLOCKED' });

    // 5. Precedence: dirty beats blocked and behind.
    const sharedSha = (await (await fetch(`${base}/contents/shared.txt`)).json()).sha;
    await fetch(`${base}/contents/shared.txt`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ branch: 'main', message: 'main conflict', content: Buffer.from('main\n').toString('base64'), sha: sharedSha }),
    });
    const dirtyHead = (await (await fetch(`${base}/contents/shared.txt`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ branch: 'feat', message: 'feat conflict', content: Buffer.from('feat\n').toString('base64'), sha: sharedSha }),
    })).json()).commit.sha;
    await postCheck('ci', dirtyHead, 'completed', 'failure');
    assert.deepEqual(await getStates(), { mergeable: false, state: 'dirty', gqlMergeable: 'CONFLICTING', gqlState: 'DIRTY' });

    // 6. Closed PR -> unknown.
    await fetch(`${base}/pulls/${pr.number}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ state: 'closed' }),
    });
    assert.deepEqual(await getStates(), { mergeable: null, state: 'unknown', gqlMergeable: 'UNKNOWN', gqlState: 'UNKNOWN' });
  });

  it('orders GraphQL issues and pullRequests by CREATED_AT, UPDATED_AT, and COMMENTS and errors on unsupported values', async () => {
    const url = server.baseUrl;
    await fetch(`${url}/__sandbox/reset`, { method: 'POST' });
    await fetch(`${url}/api/v3/user/repos`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'gql-order' }),
    });
    const base = `${url}/api/v3/repos/viewer/gql-order`;

    const init = await putFile(base, 'README.md', 'v0\n', 'init');
    await createBranch(base, 'b1', init.commit.sha);
    await createBranch(base, 'b2', init.commit.sha);
    await createBranch(base, 'b3', init.commit.sha);

    const commentOn = async (num, body) => {
      const res = await fetch(`${base}/issues/${num}/comments`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ body }),
      });
      assert.equal(res.status, 201);
    };

    // Issues: created [i1, i2, i3].
    const i1 = (await (await fetch(`${base}/issues`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ title: 'I1' }) })).json()).number;
    const i2 = (await (await fetch(`${base}/issues`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ title: 'I2' }) })).json()).number;
    const i3 = (await (await fetch(`${base}/issues`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ title: 'I3' }) })).json()).number;

    // Comments: i2 -> 2, i1 -> 1, i3 -> 0  => COMMENTS ASC: [i3, i1, i2]
    await commentOn(i2, 'c1');
    await commentOn(i2, 'c2');
    await commentOn(i1, 'c3');
    // Updates: patch i3, then patch i1 => UPDATED_AT ASC: [i2, i3, i1]
    await fetch(`${base}/issues/${i3}`, { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ title: 'I3-upd' }) });
    await fetch(`${base}/issues/${i1}`, { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ title: 'I1-upd' }) });

    const issueOrder = async (field, direction) => {
      const res = await gql(url, `{
        repository(owner: "viewer", name: "gql-order") {
          issues(orderBy: { field: ${field}, direction: ${direction} }) { nodes { number } }
        }
      }`);
      assert.equal(res.errors, undefined, JSON.stringify(res.errors));
      return res.data.repository.issues.nodes.map((n) => n.number);
    };

    assert.deepEqual(await issueOrder('CREATED_AT', 'ASC'), [i1, i2, i3]);
    assert.deepEqual(await issueOrder('CREATED_AT', 'DESC'), [i3, i2, i1]);
    assert.deepEqual(await issueOrder('COMMENTS', 'ASC'), [i3, i1, i2]);
    assert.deepEqual(await issueOrder('COMMENTS', 'DESC'), [i2, i1, i3]);
    assert.deepEqual(await issueOrder('UPDATED_AT', 'ASC'), [i2, i3, i1]);
    assert.deepEqual(await issueOrder('UPDATED_AT', 'DESC'), [i1, i3, i2]);

    // Pull Requests: created [p1, p2, p3].
    const p1 = (await (await fetch(`${base}/pulls`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ title: 'P1', head: 'b1', base: 'main' }) })).json()).number;
    const p2 = (await (await fetch(`${base}/pulls`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ title: 'P2', head: 'b2', base: 'main' }) })).json()).number;
    const p3 = (await (await fetch(`${base}/pulls`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ title: 'P3', head: 'b3', base: 'main' }) })).json()).number;

    // Comments: p2 -> 2, p1 -> 1, p3 -> 0 => COMMENTS ASC: [p3, p1, p2]
    await commentOn(p2, 'pc1');
    await commentOn(p2, 'pc2');
    await commentOn(p1, 'pc3');
    // Updates: patch p3, then patch p1 => UPDATED_AT ASC: [p2, p3, p1]
    await fetch(`${base}/pulls/${p3}`, { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ title: 'P3-upd' }) });
    await fetch(`${base}/pulls/${p1}`, { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ title: 'P1-upd' }) });

    const prOrder = async (field, direction) => {
      const res = await gql(url, `{
        repository(owner: "viewer", name: "gql-order") {
          pullRequests(orderBy: { field: ${field}, direction: ${direction} }) { nodes { number comments { totalCount } } }
        }
      }`);
      assert.equal(res.errors, undefined, JSON.stringify(res.errors));
      return res.data.repository.pullRequests.nodes.map((n) => n.number);
    };

    assert.deepEqual(await prOrder('CREATED_AT', 'ASC'), [p1, p2, p3]);
    assert.deepEqual(await prOrder('CREATED_AT', 'DESC'), [p3, p2, p1]);
    assert.deepEqual(await prOrder('COMMENTS', 'ASC'), [p3, p1, p2]);
    assert.deepEqual(await prOrder('COMMENTS', 'DESC'), [p2, p1, p3]);
    assert.deepEqual(await prOrder('UPDATED_AT', 'ASC'), [p2, p3, p1]);
    assert.deepEqual(await prOrder('UPDATED_AT', 'DESC'), [p1, p3, p2]);

    // Unsupported orderBy field or direction -> GraphQL error (not silent default).
    for (const q of [
      '{ repository(owner: "viewer", name: "gql-order") { issues(orderBy: { field: STARGAZERS, direction: DESC }) { nodes { number } } } }',
      '{ repository(owner: "viewer", name: "gql-order") { issues(orderBy: { field: CREATED_AT, direction: SIDEWAYS }) { nodes { number } } } }',
      '{ repository(owner: "viewer", name: "gql-order") { pullRequests(orderBy: { field: BOGUS, direction: ASC }) { nodes { number } } } }',
      '{ repository(owner: "viewer", name: "gql-order") { pullRequests(orderBy: { field: COMMENTS, direction: INVALID }) { nodes { number } } } }',
    ]) {
      const bad = await gql(url, q);
      assert.ok(Array.isArray(bad.errors) && bad.errors.length > 0, `expected error for ${q}`);
    }
  });

  it('models GraphQL ofType wrappers accurately and passes an introspection consistency sweep', async () => {
    const url = server.baseUrl;
    const typeChain = `kind name ofType { kind name ofType { kind name ofType { kind name ofType { kind name } } } }`;
    const intro = await gql(url, `{
      __schema {
        types {
          name
          kind
          enumValues { name }
          fields { name type { ${typeChain} } }
        }
      }
    }`);
    assert.equal(intro.errors, undefined, JSON.stringify(intro.errors));
    const types = intro.data.__schema.types;
    const byName = new Map(types.map((t) => [t.name, t]));

    const unwrapChain = (t) => {
      const parts = [];
      let cur = t;
      while (cur !== null) {
        parts.push(cur.kind === 'NON_NULL' || cur.kind === 'LIST' ? `${cur.kind}` : `${cur.kind}:${cur.name}`);
        cur = cur.ofType;
      }
      return parts;
    };

    const fieldType = (typeName, fieldName) => {
      const t = byName.get(typeName);
      assert.ok(t, `missing type ${typeName}`);
      const f = t.fields.find((x) => x.name === fieldName);
      assert.ok(f, `missing field ${typeName}.${fieldName}`);
      return unwrapChain(f.type);
    };

    // Known wrapper chains.
    assert.deepEqual(fieldType('Repository', 'name'), ['NON_NULL', 'SCALAR:String']);
    assert.deepEqual(fieldType('Repository', 'description'), ['SCALAR:String']);
    assert.deepEqual(fieldType('IssueConnection', 'nodes'), ['NON_NULL', 'LIST', 'NON_NULL', 'OBJECT:Issue']);
    assert.deepEqual(fieldType('PullRequestConnection', 'nodes'), ['NON_NULL', 'LIST', 'NON_NULL', 'OBJECT:PullRequest']);
    assert.deepEqual(fieldType('PullRequest', 'mergedAt'), ['SCALAR:String']);
    assert.deepEqual(fieldType('PullRequest', 'mergeable'), ['NON_NULL', 'ENUM:MergeableState']);
    assert.deepEqual(fieldType('PageInfo', 'hasNextPage'), ['NON_NULL', 'SCALAR:Boolean']);
    assert.deepEqual(fieldType('PageInfo', 'startCursor'), ['SCALAR:String']);
    assert.deepEqual(fieldType('Query', 'node'), ['INTERFACE:Node']);

    // Enum introspection via __type.
    const mergeEnum = await gql(url, '{ __type(name: "PullRequestMergeMethod") { name kind enumValues { name } } }');
    assert.equal(mergeEnum.errors, undefined);
    assert.equal(mergeEnum.data.__type.kind, 'ENUM');
    assert.deepEqual(mergeEnum.data.__type.enumValues.map((e) => e.name), ['MERGE', 'SQUASH', 'REBASE']);

    // Consistency sweep: every type referenced by every field exists in __schema.types and __type(name:).
    for (const t of types) {
      for (const f of t.fields) {
        let cur = f.type;
        while (cur.kind === 'NON_NULL' || cur.kind === 'LIST') {
          assert.equal(cur.name, null, `${t.name}.${f.name} wrapper must have name: null`);
          assert.ok(cur.ofType !== null, `${t.name}.${f.name} wrapper must have non-null ofType`);
          cur = cur.ofType;
        }
        assert.ok(cur.name !== null && cur.ofType === null, `${t.name}.${f.name} leaf must have name and null ofType`);
        assert.ok(byName.has(cur.name), `${t.name}.${f.name} references unknown type ${cur.name}`);
        const check = await gql(url, `{ __type(name: "${cur.name}") { name kind } }`);
        assert.equal(check.errors, undefined);
        assert.equal(check.data.__type.name, cur.name);
        assert.equal(check.data.__type.kind, cur.kind);
      }
    }

    // Resolve every advertised field across all advertised OBJECT types.
    await fetch(`${url}/__sandbox/reset`, { method: 'POST' });
    await fetch(`${url}/api/v3/user/repos`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'sweep', description: 'desc' }),
    });
    const base = `${url}/api/v3/repos/viewer/sweep`;
    const init = await putFile(base, 'a.txt', 'v1\n', 'init');
    await createBranch(base, 'feat', init.commit.sha);
    await putFile(base, 'b.txt', 'v2\n', 'edit', 'feat');
    await fetch(`${base}/labels`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'bug', color: 'ff0000', description: 'd' }),
    });
    const issue = await (await fetch(`${base}/issues`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ title: 'Iss', body: 'b', labels: ['bug'] }),
    })).json();
    await fetch(`${base}/issues/${issue.number}/comments`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ body: 'hi' }),
    });
    const pr = await (await fetch(`${base}/pulls`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ title: 'PR', body: 'pb', head: 'feat', base: 'main' }),
    })).json();

    const repoObj = await gql(url, `{
      viewer { login id name }
      node(id: "${issue.node_id}") { ... on Issue { id } }
      repository(owner: "viewer", name: "sweep") {
        id databaseId name nameWithOwner owner { login id name } description isPrivate
        viewerPermission hasIssuesEnabled defaultBranchRef { name prefix } url createdAt updatedAt
        issue(number: ${issue.number}) {
          id number title body state url createdAt updatedAt author { login }
          labels { totalCount pageInfo { hasNextPage hasPreviousPage startCursor endCursor } nodes { id name color description } }
          comments { totalCount pageInfo { hasNextPage hasPreviousPage startCursor endCursor } nodes { id body createdAt updatedAt author { login } url } }
          repository { name } closed
        }
        issues { totalCount pageInfo { hasNextPage hasPreviousPage startCursor endCursor } nodes { id } }
        pullRequest(number: ${pr.number}) {
          id number title body state isDraft merged mergeable mergeStateStatus reviewDecision headRefName baseRefName
          files { totalCount pageInfo { hasNextPage hasPreviousPage startCursor endCursor } nodes { path additions deletions changeType } }
          comments { totalCount pageInfo { hasNextPage hasPreviousPage startCursor endCursor } nodes { id } }
          labels { totalCount pageInfo { hasNextPage hasPreviousPage startCursor endCursor } nodes { id name color description } }
          reviews { totalCount pageInfo { hasNextPage hasPreviousPage startCursor endCursor } nodes { id body state author { login } submittedAt } }
          url createdAt updatedAt author { login } additions deletions changedFiles repository { name } mergedAt
        }
        pullRequests { totalCount pageInfo { hasNextPage hasPreviousPage startCursor endCursor } nodes { id } }
      }
    }`);
    assert.equal(repoObj.errors, undefined, JSON.stringify(repoObj.errors));
    const repoId = repoObj.data.repository.id;

    const m1 = await gql(url, `mutation { createIssue(input: { repositoryId: "${repoId}", title: "M" }) { issue { id } clientMutationId } }`);
    assert.equal(m1.errors, undefined, JSON.stringify(m1.errors));
    const mIssueId = m1.data.createIssue.issue.id;
    const m2 = await gql(url, `mutation { addComment(input: { subjectId: "${mIssueId}", body: "c" }) { commentEdge { cursor node { id } } clientMutationId } }`);
    assert.equal(m2.errors, undefined, JSON.stringify(m2.errors));
    const m3 = await gql(url, `mutation { closeIssue(input: { issueId: "${mIssueId}" }) { issue { id } clientMutationId } }`);
    assert.equal(m3.errors, undefined, JSON.stringify(m3.errors));
    const m4 = await gql(url, `mutation { createPullRequest(input: { repositoryId: "${repoId}", title: "MP", headRefName: "feat", baseRefName: "main" }) { pullRequest { id } clientMutationId } }`);
    assert.equal(m4.errors, undefined, JSON.stringify(m4.errors));
    const m4b = await gql(url, `mutation { convertPullRequestToDraft(input: { pullRequestId: "${pr.node_id}" }) { pullRequest { id isDraft } clientMutationId } }`);
    assert.equal(m4b.errors, undefined, JSON.stringify(m4b.errors));
    const m4c = await gql(url, `mutation { markPullRequestReadyForReview(input: { pullRequestId: "${pr.node_id}" }) { pullRequest { id isDraft } clientMutationId } }`);
    assert.equal(m4c.errors, undefined, JSON.stringify(m4c.errors));
    // Approval must come from a distinct reviewer under GCF-02.
    const m4d = await gql(url, `mutation { addPullRequestReview(input: { pullRequestId: "${pr.node_id}", event: APPROVE, body: "lgtm", author: "reviewer" }) { pullRequestReview { id state } clientMutationId } }`);
    assert.equal(m4d.errors, undefined, JSON.stringify(m4d.errors));
    const m5 = await gql(url, `mutation { mergePullRequest(input: { pullRequestId: "${pr.node_id}" }) { pullRequest { id } clientMutationId } }`);
    assert.equal(m5.errors, undefined, JSON.stringify(m5.errors));
  });

  it('supports PR labels on POST/PATCH, auto-creates defaults, matches issueJson shape, and preserves across snapshots', async () => {
    const url = server.baseUrl;
    await fetch(`${url}/__sandbox/reset`, { method: 'POST' });
    await fetch(`${url}/api/v3/user/repos`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'pr-labels' }),
    });
    const base = `${url}/api/v3/repos/viewer/pr-labels`;

    const init = await putFile(base, 'README.md', 'v1\n', 'init');
    await createBranch(base, 'feat', init.commit.sha);

    // Pre-create a label with custom color/description.
    const prioRes = await fetch(`${base}/labels`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'priority', color: 'ff0000', description: 'High priority' }),
    });
    assert.equal(prioRes.status, 201);

    // Create an issue using priority for shape comparison.
    const issue = await (await fetch(`${base}/issues`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ title: 'Iss', labels: ['priority'] }),
    })).json();

    // Create PR with existing + new (auto-created) + duplicate label.
    const pr = await (await fetch(`${base}/pulls`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        title: 'Labeled PR',
        head: 'feat',
        base: 'main',
        labels: ['priority', 'auto-pr', 'priority'],
      }),
    })).json();
    assert.deepEqual(pr.labels.map((l) => l.name), ['priority', 'auto-pr']);
    assert.deepEqual(pr.labels[0], issue.labels[0]);
    assert.equal(pr.labels[1].color, 'ededed');
    assert.equal(pr.labels[1].description, '');
    assert.equal(pr.labels[1].default, false);
    assert.notEqual(pr.labels[0].node_id, pr.labels[1].node_id);

    // Repo labels now include both priority (custom) and auto-pr (default color).
    const repoLabels = await (await fetch(`${base}/labels`)).json();
    assert.equal(repoLabels.length, 2);
    assert.equal(repoLabels.find((l) => l.name === 'priority').color, 'ff0000');
    assert.equal(repoLabels.find((l) => l.name === 'auto-pr').color, 'ededed');

    // PATCH PR labels replaces list, reuses auto-pr, auto-creates second-auto.
    const patched = await (await fetch(`${base}/pulls/${pr.number}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ labels: ['auto-pr', 'second-auto'] }),
    })).json();
    assert.deepEqual(patched.labels.map((l) => l.name), ['auto-pr', 'second-auto']);

    // GraphQL agrees on PullRequest.labels.
    const g = await gql(url, `{
      repository(owner: "viewer", name: "pr-labels") {
        pullRequest(number: ${pr.number}) { labels { totalCount nodes { name color } } }
      }
    }`);
    assert.equal(g.errors, undefined);
    assert.deepEqual(g.data.repository.pullRequest.labels.nodes, [
      { name: 'auto-pr', color: 'ededed' },
      { name: 'second-auto', color: 'ededed' },
    ]);

    // Snapshot round-trip preserves PR labels byte-identically.
    const snap1 = await (await fetch(`${url}/__sandbox/snapshot`)).text();
    await fetch(`${url}/__sandbox/reset`, { method: 'POST' });
    const imp = await fetch(`${url}/__sandbox/snapshot`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: snap1,
    });
    assert.equal(imp.status, 200);
    const snap2 = await (await fetch(`${url}/__sandbox/snapshot`)).text();
    assert.equal(snap2, snap1);
    const prAfter = await (await fetch(`${base}/pulls/${pr.number}`)).json();
    assert.deepEqual(prAfter.labels.map((l) => l.name), ['auto-pr', 'second-auto']);
  });

  it('supports draft PRs, merge blocking, GraphQL/MCP transitions, precedence, events, and snapshot round-trip', async () => {
    const url = server.baseUrl;
    await fetch(`${url}/__sandbox/reset`, { method: 'POST' });
    await fetch(`${url}/api/v3/user/repos`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'draft-demo' }),
    });
    const base = `${url}/api/v3/repos/viewer/draft-demo`;

    const init = await putFile(base, 'shared.txt', 'v0\n', 'init');
    await createBranch(base, 'feat', init.commit.sha);
    const headTip = (await putFile(base, 'feat.txt', 'f\n', 'feat', 'feat')).commit.sha;

    // Invalid draft value -> 422.
    const badDraft = await fetch(`${base}/pulls`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ title: 'Bad', head: 'feat', base: 'main', draft: 'yes' }),
    });
    assert.equal(badDraft.status, 422);

    // Create draft PR via REST.
    const pr = await (await fetch(`${base}/pulls`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ title: 'Draft PR', head: 'feat', base: 'main', draft: true }),
    })).json();
    assert.equal(pr.draft, true);
    assert.equal(pr.mergeable_state, 'draft');

    // Draft beats behind/dirty in mergeable_state precedence.
    await createBranch(base, 'conf', init.commit.sha);
    const sharedSha = (await (await fetch(`${base}/contents/shared.txt`)).json()).sha;
    await fetch(`${base}/contents/shared.txt`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ branch: 'main', message: 'main edit', content: Buffer.from('main\n').toString('base64'), sha: sharedSha }),
    });
    await fetch(`${base}/contents/shared.txt`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ branch: 'conf', message: 'conf edit', content: Buffer.from('conf\n').toString('base64'), sha: sharedSha }),
    });
    const confDraft = await (await fetch(`${base}/pulls`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ title: 'Conf Draft', head: 'conf', base: 'main', draft: true }),
    })).json();
    assert.equal(confDraft.draft, true);
    assert.equal(confDraft.mergeable, false);
    assert.equal(confDraft.mergeable_state, 'draft');

    // Expected-SHA guard still returns 409 before draft check.
    const guardFail = await fetch(`${base}/pulls/${pr.number}/merge`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sha: '0'.repeat(40) }),
    });
    assert.equal(guardFail.status, 409);

    // Draft merge blocked (405) with world completely unchanged.
    const snapBefore = await (await fetch(`${url}/__sandbox/snapshot`)).text();
    const blockedMerge = await fetch(`${base}/pulls/${pr.number}/merge`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sha: headTip }),
    });
    assert.equal(blockedMerge.status, 405);
    assert.match((await blockedMerge.json()).message, /draft/i);
    assert.equal(stripTrace(await (await fetch(`${url}/__sandbox/snapshot`)).text()), stripTrace(snapBefore));
    const tr = (await (await fetch(`${url}/__sandbox/trace?type=pull_request.merged`)).json()).trace;
    assert.equal(tr.at(-1).status, 405);

    // REST PATCH does not clear draft (mirrors GitHub).
    const patched = await (await fetch(`${base}/pulls/${pr.number}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ title: 'Still Draft', draft: false }),
    })).json();
    assert.equal(patched.draft, true);
    assert.equal(patched.title, 'Still Draft');

    // GraphQL markPullRequestReadyForReview transitions to ready and emits event.
    const ready = await gql(url, `mutation($id: ID!) {
      markPullRequestReadyForReview(input: { pullRequestId: $id }) {
        pullRequest { isDraft mergeStateStatus }
      }
    }`, { id: pr.node_id });
    assert.equal(ready.errors, undefined, JSON.stringify(ready.errors));
    assert.equal(ready.data.markPullRequestReadyForReview.pullRequest.isDraft, false);
    assert.equal(ready.data.markPullRequestReadyForReview.pullRequest.mergeStateStatus, 'BEHIND');

    // GraphQL convertPullRequestToDraft flips back to draft and emits event.
    const backDraft = await gql(url, `mutation($id: ID!) {
      convertPullRequestToDraft(input: { pullRequestId: $id }) {
        pullRequest { isDraft mergeStateStatus }
      }
    }`, { id: pr.node_id });
    assert.equal(backDraft.errors, undefined);
    assert.equal(backDraft.data.convertPullRequestToDraft.pullRequest.isDraft, true);
    assert.equal(backDraft.data.convertPullRequestToDraft.pullRequest.mergeStateStatus, 'DRAFT');

    // Snapshot round-trip preserves draft state byte-identically.
    const snap1 = await (await fetch(`${url}/__sandbox/snapshot`)).text();
    await fetch(`${url}/__sandbox/reset`, { method: 'POST' });
    assert.equal((await fetch(`${url}/__sandbox/snapshot`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: snap1,
    })).status, 200);
    assert.equal(await (await fetch(`${url}/__sandbox/snapshot`)).text(), snap1);

    // MCP mark_pull_request_ready transitions draft -> ready, then merge succeeds.
    const mcpReady = await mcpCall(url, 'mark_pull_request_ready', {
      repo: 'viewer/draft-demo',
      pull_number: pr.number,
    });
    assert.equal(mcpReady.isError, false);
    assert.equal(mcpReady.structuredContent.draft, false);

    const okMerge = await fetch(`${base}/pulls/${pr.number}/merge`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sha: headTip }),
    });
    assert.equal(okMerge.status, 200);
    assert.equal((await okMerge.json()).merged, true);

    const evs = (await (await fetch(`${url}/__sandbox/events?type=pull_request`)).json()).events;
    assert.ok(evs.some((e) => e.action === 'ready_for_review' && e.payload.number === pr.number));
    assert.ok(evs.some((e) => e.action === 'converted_to_draft' && e.payload.number === pr.number));
  });

  it('supports PR reviews, inline comments with replies, dismissals, reviewDecision, MCP parity, events, and snapshot round-trip', async () => {
    const url = server.baseUrl;
    await fetch(`${url}/__sandbox/reset`, { method: 'POST' });
    await fetch(`${url}/api/v3/user/repos`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'review-demo' }),
    });
    const base = `${url}/api/v3/repos/viewer/review-demo`;

    const init = await putFile(base, 'app.js', 'const a = 1;\nconst b = 2;\n', 'init');
    await createBranch(base, 'feat', init.commit.sha);
    await putFile(base, 'new.js', 'line1\nline2\nline3\n', 'add new.js', 'feat');

    const pr = await (await fetch(`${base}/pulls`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ title: 'Review PR', head: 'feat', base: 'main' }),
    })).json();

    const getDecision = async () => {
      const g = await gql(url, `{
        repository(owner: "viewer", name: "review-demo") {
          pullRequest(number: ${pr.number}) {
            reviewDecision
            reviews { totalCount nodes { id state body author { login } } }
          }
        }
      }`);
      assert.equal(g.errors, undefined, JSON.stringify(g.errors));
      return g.data.repository.pullRequest;
    };

    // Initially null decision.
    assert.equal((await getDecision()).reviewDecision, null);

    // Invalid review event -> 422.
    assert.equal((await fetch(`${base}/pulls/${pr.number}/reviews`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ event: 'INVALID' }),
    })).status, 422);

    // Verify changed file from diff to anchor inline comment on real line.
    const diffFiles = await (await fetch(`${base}/pulls/${pr.number}/files`)).json();
    assert.equal(diffFiles[0].filename, 'new.js');

    // Submit REQUEST_CHANGES with inline comment anchored to new.js:2 RIGHT.
    const r1Res = await fetch(`${base}/pulls/${pr.number}/reviews`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        event: 'REQUEST_CHANGES',
        body: 'Please rename line 2',
        author: 'alice',
        comments: [{ path: 'new.js', line: 2, position: 2, side: 'RIGHT', body: 'rename this var' }],
      }),
    });
    assert.equal(r1Res.status, 200);
    const r1 = await r1Res.json();
    assert.equal(r1.state, 'CHANGES_REQUESTED');
    assert.equal((await getDecision()).reviewDecision, 'CHANGES_REQUESTED');

    // GET single review.
    const r1Get = await (await fetch(`${base}/pulls/${pr.number}/reviews/${r1.id}`)).json();
    assert.equal(r1Get.id, r1.id);
    assert.equal(r1Get.user.login, 'alice');

    // Inline comment listed with path/line/side/position; reply via POST /comments with in_reply_to.
    const comments1 = await (await fetch(`${base}/pulls/${pr.number}/comments`)).json();
    assert.equal(comments1.length, 1);
    assert.equal(comments1[0].path, 'new.js');
    assert.equal(comments1[0].line, 2);
    assert.equal(comments1[0].position, 2);
    assert.equal(comments1[0].side, 'RIGHT');

    const replyRes = await fetch(`${base}/pulls/${pr.number}/comments`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ body: 'Done!', in_reply_to: comments1[0].id }),
    });
    assert.equal(replyRes.status, 201);
    const reply = await replyRes.json();
    assert.equal(reply.in_reply_to_id, comments1[0].id);
    assert.equal(reply.path, 'new.js');
    assert.equal(reply.line, 2);

    // Same reviewer APPROVEs -> latest non-dismissed wins.
    const r2 = await (await fetch(`${base}/pulls/${pr.number}/reviews`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ event: 'APPROVE', body: 'Looks good now', author: 'alice' }),
    })).json();
    assert.equal(r2.state, 'APPROVED');
    assert.equal((await getDecision()).reviewDecision, 'APPROVED');

    // COMMENT review does not overwrite APPROVED.
    const mcpComment = await mcpCall(url, 'create_review', {
      repo: 'viewer/review-demo',
      pull_number: pr.number,
      event: 'COMMENT',
      body: 'Minor nit',
      author: 'alice',
    });
    assert.equal(mcpComment.isError, false);
    assert.equal(mcpComment.structuredContent.state, 'COMMENTED');
    assert.equal((await getDecision()).reviewDecision, 'APPROVED');

    // MCP list_reviews parity with REST.
    const mcpList = await mcpCall(url, 'list_reviews', { repo: 'viewer/review-demo', pull_number: pr.number });
    assert.equal(mcpList.isError, false);
    const restList = await (await fetch(`${base}/pulls/${pr.number}/reviews`)).json();
    assert.deepEqual(mcpList.structuredContent.map((r) => r.id), restList.map((r) => r.id));

    // Dismiss latest approval -> alice falls back to prior CHANGES_REQUESTED.
    const dismissRes = await fetch(`${base}/pulls/${pr.number}/reviews/${r2.id}/dismissals`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ message: 'Re-review needed' }),
    });
    assert.equal(dismissRes.status, 200);
    const dismissed = await dismissRes.json();
    assert.equal(dismissed.state, 'DISMISSED');
    assert.equal(dismissed.dismissal_message, 'Re-review needed');
    assert.equal((await getDecision()).reviewDecision, 'CHANGES_REQUESTED');

    // Events emitted.
    const revEvs = (await (await fetch(`${url}/__sandbox/events?type=pull_request_review`)).json()).events;
    assert.ok(revEvs.some((e) => e.action === 'submitted' && e.payload.state === 'CHANGES_REQUESTED'));
    assert.ok(revEvs.some((e) => e.action === 'submitted' && e.payload.state === 'APPROVED'));
    assert.ok(revEvs.some((e) => e.action === 'dismissed' && e.payload.id === r2.id));
    const rcEvs = (await (await fetch(`${url}/__sandbox/events?type=pull_request_review_comment`)).json()).events;
    assert.equal(rcEvs.length, 2);

    // Snapshot round-trip preserves reviews and inline comments byte-identically.
    const snap1 = await (await fetch(`${url}/__sandbox/snapshot`)).text();
    await fetch(`${url}/__sandbox/reset`, { method: 'POST' });
    assert.equal((await fetch(`${url}/__sandbox/snapshot`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: snap1,
    })).status, 200);
    assert.equal(await (await fetch(`${url}/__sandbox/snapshot`)).text(), snap1);
    assert.equal((await (await fetch(`${base}/pulls/${pr.number}/comments`)).json()).length, 2);
  });

  it('enforces branch protection across real git, REST, MCP, mergeable_state, stale reviews, seed, and snapshots', async () => {
    const url = server.baseUrl;
    await fetch(`${url}/__sandbox/reset`, { method: 'POST' });
    await fetch(`${url}/api/v3/user/repos`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'protect-demo' }),
    });
    const base = `${url}/api/v3/repos/viewer/protect-demo`;
    const repoUrl = `${url}/viewer/protect-demo.git`;

    const init = await putFile(base, 'README.md', 'v0\n', 'init');
    await createBranch(base, 'feat', init.commit.sha);
    let headTip = (await putFile(base, 'feat.txt', 'f1\n', 'feat commit', 'feat')).commit.sha;

    const pr = await (await fetch(`${base}/pulls`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ title: 'Protected PR', head: 'feat', base: 'main' }),
    })).json();

    // Unprotected: GET protection -> 404, GET branches -> protected: false.
    assert.equal((await fetch(`${base}/branches/main/protection`)).status, 404);
    assert.equal((await (await fetch(`${base}/branches`)).json()).find((b) => b.name === 'main').protected, false);

    // Unknown field and non-null restrictions -> 422.
    assert.equal((await fetch(`${base}/branches/main/protection`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ unknown_rule: true }),
    })).status, 422);
    assert.equal((await fetch(`${base}/branches/main/protection`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ restrictions: { users: ['alice'] } }),
    })).status, 422);

    // Protect main: strict required check 'ci', 1 approving review, dismiss stale reviews, no force push / delete.
    const putProt = await fetch(`${base}/branches/main/protection`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        required_status_checks: { strict: true, contexts: ['ci'] },
        required_pull_request_reviews: { required_approving_review_count: 1, dismiss_stale_reviews: true },
        enforce_admins: true,
        allow_force_pushes: false,
        allow_deletions: false,
      }),
    });
    assert.equal(putProt.status, 200);
    const protBody = await putProt.json();
    assert.deepEqual(protBody.required_status_checks.contexts, ['ci']);
    assert.equal(protBody.required_status_checks.strict, true);
    assert.equal(protBody.required_pull_request_reviews.required_approving_review_count, 1);
    assert.equal(protBody.required_pull_request_reviews.dismiss_stale_reviews, true);
    assert.equal(protBody.enforce_admins.enabled, true);
    assert.equal(protBody.allow_force_pushes.enabled, false);
    assert.equal(protBody.allow_deletions.enabled, false);
    assert.equal((await (await fetch(`${base}/branches`)).json()).find((b) => b.name === 'main').protected, true);

    // Snapshot round-trip preserves branch protections byte-identically.
    const snap1 = await (await fetch(`${url}/__sandbox/snapshot`)).text();
    await fetch(`${url}/__sandbox/reset`, { method: 'POST' });
    assert.equal((await fetch(`${url}/__sandbox/snapshot`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: snap1,
    })).status, 200);
    assert.equal(await (await fetch(`${url}/__sandbox/snapshot`)).text(), snap1);

    // Direct REST contents PUT/DELETE and MCP commit_file blocked with 403 / isError.
    const blockedPut = await fetch(`${base}/contents/direct.txt`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ branch: 'main', message: 'direct', content: Buffer.from('no\n').toString('base64') }),
    });
    assert.equal(blockedPut.status, 403);
    const blockedDel = await fetch(`${base}/contents/README.md`, {
      method: 'DELETE',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ branch: 'main', message: 'del', sha: init.content.sha }),
    });
    assert.equal(blockedDel.status, 403);
    const blockedMcp = await mcpCall(url, 'commit_file', {
      repo: 'viewer/protect-demo',
      path: 'mcp.txt',
      content: 'no\n',
      message: 'mcp direct',
      branch: 'main',
    });
    assert.equal(blockedMcp.isError, true);

    // Real git client enforcement: direct push, force push, and delete rejected on protected main.
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-prot-'));
    try {
      git(['-c', 'core.autocrlf=false', 'clone', repoUrl, 'w'], tmp);
      const w = path.join(tmp, 'w');
      git(['config', 'user.email', 'test@example.com'], w);
      git(['config', 'user.name', 'Test'], w);

      fs.writeFileSync(path.join(w, 'direct.txt'), 'nope\n');
      git(['add', 'direct.txt'], w);
      git(['commit', '-m', 'direct push'], w);
      const pushDirect = spawnSync('git', ['push', 'origin', 'HEAD:main'], { cwd: w, encoding: 'utf8' });
      assert.notEqual(pushDirect.status, 0);
      assert.match(pushDirect.stderr + pushDirect.stdout, /pull request/i);

      const pushDel = spawnSync('git', ['push', '--delete', 'origin', 'main'], { cwd: w, encoding: 'utf8' });
      assert.notEqual(pushDel.status, 0);
      assert.match(pushDel.stderr + pushDel.stdout, /deletion/i);

      git(['checkout', '-b', 'diverged', 'HEAD~1'], w);
      fs.writeFileSync(path.join(w, 'alt.txt'), 'alt\n');
      git(['add', 'alt.txt'], w);
      git(['commit', '--amend', '--no-edit'], w);
      const pushForce = spawnSync('git', ['push', '--force', 'origin', 'diverged:main'], { cwd: w, encoding: 'utf8' });
      assert.notEqual(pushForce.status, 0);
      assert.match(pushForce.stderr + pushForce.stdout, /force push/i);
      git(['checkout', 'main'], w);

      // PR mergeable_state: missing required check & missing approval -> blocked, merge 405.
      const state0 = await (await fetch(`${base}/pulls/${pr.number}`)).json();
      assert.equal(state0.mergeable_state, 'blocked');
      assert.equal((await fetch(`${base}/pulls/${pr.number}/merge`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({}),
      })).status, 405);

      // GraphQL reviewDecision reflects REVIEW_REQUIRED under protection.
      const gReq = await gql(url, `{ repository(owner: "viewer", name: "protect-demo") { pullRequest(number: ${pr.number}) { reviewDecision } } }`);
      assert.equal(gReq.data.repository.pullRequest.reviewDecision, 'REVIEW_REQUIRED');

      // Pass required check 'ci' and add a failing NON-required check 'opt'.
      await fetch(`${base}/check-runs`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: 'ci', head_sha: headTip, status: 'completed', conclusion: 'success' }),
      });
      await fetch(`${base}/check-runs`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: 'opt', head_sha: headTip, status: 'completed', conclusion: 'failure' }),
      });

      // Still blocked because approval missing.
      assert.equal((await (await fetch(`${base}/pulls/${pr.number}`)).json()).mergeable_state, 'blocked');
      assert.equal((await fetch(`${base}/pulls/${pr.number}/merge`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({}),
      })).status, 405);

      // Approve PR -> now mergeable_state is UNSTABLE (non-required 'opt' failing).
      await fetch(`${base}/pulls/${pr.number}/reviews`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ event: 'APPROVE', body: 'lgtm', author: 'alice' }),
      });
      const unstablePr = await (await fetch(`${base}/pulls/${pr.number}`)).json();
      assert.equal(unstablePr.mergeable_state, 'unstable');
      const gUnstable = await gql(url, `{ repository(owner: "viewer", name: "protect-demo") { pullRequest(number: ${pr.number}) { mergeStateStatus reviewDecision } } }`);
      assert.equal(gUnstable.data.repository.pullRequest.mergeStateStatus, 'UNSTABLE');
      assert.equal(gUnstable.data.repository.pullRequest.reviewDecision, 'APPROVED');

      // dismiss_stale_reviews: push a new commit to feat via real git client -> approval dismissed!
      git(['fetch', 'origin', 'feat'], w);
      git(['checkout', 'feat'], w);
      fs.writeFileSync(path.join(w, 'feat2.txt'), 'f2\n');
      git(['add', 'feat2.txt'], w);
      git(['commit', '-m', 'second feat commit'], w);
      const pushFeat = spawnSync('git', ['push', 'origin', 'feat'], { cwd: w, encoding: 'utf8' });
      assert.equal(pushFeat.status, 0, pushFeat.stderr);
      headTip = git(['rev-parse', 'HEAD'], w).trim();

      const reviewsAfterPush = await (await fetch(`${base}/pulls/${pr.number}/reviews`)).json();
      assert.equal(reviewsAfterPush[0].state, 'DISMISSED');
      const staleEvs = (await (await fetch(`${url}/__sandbox/events?type=pull_request_review`)).json()).events;
      assert.ok(staleEvs.some((e) => e.action === 'dismissed' && e.payload.stale === true));
      assert.equal((await (await fetch(`${base}/pulls/${pr.number}`)).json()).mergeable_state, 'blocked');

      // Lift PR review requirement briefly to advance main -> verify strict: true blocks behind PR.
      await fetch(`${base}/branches/main/protection`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          required_status_checks: { strict: true, contexts: ['ci'] },
          required_pull_request_reviews: null,
          allow_force_pushes: true,
          allow_deletions: false,
        }),
      });
      await putFile(base, 'base-only.txt', 'b\n', 'advance main', 'main');
      await fetch(`${base}/check-runs`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: 'ci', head_sha: headTip, status: 'completed', conclusion: 'success' }),
      });
      const behindState = await (await fetch(`${base}/pulls/${pr.number}`)).json();
      assert.equal(behindState.mergeable_state, 'behind');
      const strictBlock = await fetch(`${base}/pulls/${pr.number}/merge`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({}),
      });
      assert.equal(strictBlock.status, 405);
      assert.match((await strictBlock.json()).message, /up to date/i);

      // allow_force_pushes: true (without review requirement) lets real git force-push succeed.
      git(['checkout', 'main'], w);
      git(['reset', '--hard', init.commit.sha], w);
      const forceOk = spawnSync('git', ['push', '--force', 'origin', 'HEAD:main'], { cwd: w, encoding: 'utf8' });
      assert.equal(forceOk.status, 0, forceOk.stderr);

      // Now feat is up to date with main + ci passes + non-required check failing -> merge succeeds despite unstable!
      await fetch(`${base}/check-runs`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: 'opt', head_sha: headTip, status: 'completed', conclusion: 'failure' }),
      });
      assert.equal((await (await fetch(`${base}/pulls/${pr.number}`)).json()).mergeable_state, 'unstable');
      const mergeOk = await fetch(`${base}/pulls/${pr.number}/merge`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({}),
      });
      assert.equal(mergeOk.status, 200);
      assert.equal((await mergeOk.json()).merged, true);

      // Delete protection -> unprotected again, direct git delete of feat allowed.
      assert.equal((await fetch(`${base}/branches/main/protection`, { method: 'DELETE' })).status, 204);
      assert.equal((await (await fetch(`${base}/branches`)).json()).find((b) => b.name === 'main').protected, false);
      const delFeat = spawnSync('git', ['push', '--delete', 'origin', 'feat'], { cwd: w, encoding: 'utf8' });
      assert.equal(delFeat.status, 0, delFeat.stderr);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }

    // Seed with protections + strict invalid field rejection without wiping state.
    const badSeed = await fetch(`${url}/__sandbox/seed`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        repos: [{ name: 's', protections: [{ branch: 'main', bad_key: true }] }],
      }),
    });
    assert.equal(badSeed.status, 400);
    const goodSeed = await fetch(`${url}/__sandbox/seed`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        repos: [{
          name: 'seeded-prot',
          files: [{ path: 'README.md', content: 'hi\n' }],
          protections: [{
            branch: 'main',
            required_status_checks: { strict: false, contexts: ['build'] },
            allow_deletions: false,
          }],
        }],
      }),
    });
    assert.equal(goodSeed.status, 200);
    const sp = await (await fetch(`${url}/api/v3/repos/viewer/seeded-prot/branches/main/protection`)).json();
    assert.deepEqual(sp.required_status_checks.contexts, ['build']);
  });

  it('exposes deterministic workflow-run records derived from check runs (no execution)', async () => {
    const url = server.baseUrl;
    const runScenario = async () => {
      await fetch(`${url}/__sandbox/reset`, { method: 'POST' });
      await fetch(`${url}/api/v3/user/repos`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: 'wf-demo' }),
      });
      const base = `${url}/api/v3/repos/viewer/wf-demo`;

      const empty = await (await fetch(`${base}/actions/runs`)).json();
      assert.deepEqual(empty, { total_count: 0, workflow_runs: [] });
      assert.equal((await fetch(`${base}/actions/runs/999`)).status, 404);

      const mainTip = (await putFile(base, 'README.md', 'v1\n', 'init')).commit.sha;
      await createBranch(base, 'feat', mainTip);
      const featTip = (await putFile(base, 'f.txt', 'f\n', 'feat', 'feat')).commit.sha;
      await fetch(`${base}/pulls`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ title: 'PR', head: 'feat', base: 'main' }),
      });

      const r1 = await (await fetch(`${base}/check-runs`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: 'build', head_sha: mainTip, status: 'completed', conclusion: 'success' }),
      })).json();
      const r2 = await mcpCall(url, 'create_check_run', {
        repo: 'viewer/wf-demo',
        name: 'test',
        head_sha: featTip,
        status: 'in_progress',
      });
      assert.equal(r2.isError, false);

      // Update run #2 in place -> completed/failure reflected on GET /actions/runs/{id}.
      await fetch(`${base}/check-runs`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: 'test', head_sha: featTip, status: 'completed', conclusion: 'failure' }),
      });

      const allRaw = await (await fetch(`${base}/actions/runs`)).text();
      const all = JSON.parse(allRaw);
      assert.equal(all.total_count, 2);
      assert.deepEqual(all.workflow_runs.map((r) => [r.id, r.name, r.event, r.head_branch, r.conclusion]), [
        [r2.structuredContent.id, 'test', 'pull_request', 'feat', 'failure'],
        [r1.id, 'build', 'push', 'main', 'success'],
      ]);

      const single = await (await fetch(`${base}/actions/runs/${r1.id}`)).json();
      assert.equal(single.id, r1.id);
      assert.equal(single.head_sha, mainTip);

      const byEvent = await (await fetch(`${base}/actions/runs?event=pull_request`)).json();
      assert.equal(byEvent.total_count, 1);
      assert.equal(byEvent.workflow_runs[0].name, 'test');

      const bySha = await (await fetch(`${base}/actions/runs?head_sha=${mainTip}&status=completed`)).json();
      assert.equal(bySha.total_count, 1);
      assert.equal(bySha.workflow_runs[0].name, 'build');

      return allRaw;
    };

    const raw1 = await runScenario();
    const raw2 = await runScenario();
    assert.equal(raw1, raw2);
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
