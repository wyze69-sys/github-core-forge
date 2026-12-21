import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it, before, after } from 'node:test';
import { startServer } from './helpers.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BIN = path.join(ROOT, 'bin', 'github-core-forge.js');

function git(args, cwd) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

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

async function jsonReq(url, method = 'GET', body = undefined, headers = {}) {
  const res = await fetch(url, {
    method,
    headers: {
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      ...headers,
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  return { status: res.status, text, json: text.trim() ? JSON.parse(text) : null };
}

async function mcpCall(baseUrl, name, args, headers = {}) {
  const res = await jsonReq(`${baseUrl}/mcp`, 'POST', {
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: { name, arguments: args },
  }, headers);
  assert.equal(res.status, 200);
  return res.json.result;
}

async function gql(baseUrl, query, variables = {}, headers = {}) {
  const res = await jsonReq(`${baseUrl}/api/graphql`, 'POST', { query, variables }, headers);
  assert.equal(res.status, 200);
  return res.json;
}

describe('Phase 13 — operation trace', () => {
  let server;
  let authServer;

  before(async () => {
    server = await startServer();
    authServer = await startServer({
      FORGE_SHOP_TOKEN: 'agent-secret',
      FORGE_EVALUATOR_TOKEN: 'eval-secret',
    });
  });

  after(async () => {
    await server.stop();
    await authServer.stop();
  });

  it('records reads, mutations, failures, origins, and surfaces deterministically', async () => {
    const runSequence = async () => {
      const url = server.baseUrl;
      await jsonReq(`${url}/__sandbox/seed`, 'POST', {
        repos: [{
          name: 'trace-demo',
          files: [{ path: 'README.md', content: '# trace\n' }],
          branches: [{ name: 'feat', files: [{ path: 'src/a.ts', content: 'export const a = 1;\n' }] }],
          issues: [{ title: 'Track trace', body: '' }],
        }],
      });
      const base = `${url}/api/v3/repos/viewer/trace-demo`;

      // REST reads & mutations
      const pr = (await jsonReq(`${base}/pulls`, 'POST', { title: 'Feat A', head: 'feat', base: 'main' })).json;
      await jsonReq(`${base}/pulls/${pr.number}`);
      await jsonReq(`${base}/pulls/${pr.number}/files`);
      await jsonReq(`${base}/issues/1`);
      await jsonReq(`${base}/contents/README.md?ref=main`);

      // Failed merge (409 head mismatch) is recorded in trace
      const badMerge = await jsonReq(`${base}/pulls/${pr.number}/merge`, 'PUT', { sha: '0'.repeat(40) });
      assert.equal(badMerge.status, 409);

      // Direct push over REST
      const readme = (await jsonReq(`${base}/contents/README.md?ref=feat`)).json;
      await jsonReq(`${base}/contents/README.md`, 'PUT', {
        branch: 'feat',
        message: 'direct update',
        content: Buffer.from('# updated\n').toString('base64'),
        sha: readme.sha,
      });

      // MCP read & mutation
      await mcpCall(url, 'get_pull_request', { repo: 'viewer/trace-demo', pull_number: pr.number });
      await mcpCall(url, 'read_file', { repo: 'viewer/trace-demo', path: 'README.md', ref: 'feat' });

      // GraphQL read
      await gql(url, `query { repository(owner: "viewer", name: "trace-demo") { pullRequest(number: ${pr.number}) { title } } }`);

      // Real merge over REST (records push with origin='merge' and pull_request.merged)
      const latestPr = (await jsonReq(`${base}/pulls/${pr.number}`)).json;
      const merged = await jsonReq(`${base}/pulls/${pr.number}/merge`, 'PUT', { sha: latestPr.head.sha, merge_method: 'merge' });
      assert.equal(merged.status, 200);

      // Merging again fails with 405 and is recorded
      const again = await jsonReq(`${base}/pulls/${pr.number}/merge`, 'PUT', {});
      assert.equal(again.status, 405);

      return (await jsonReq(`${url}/__sandbox/trace`)).text;
    };

    const raw1 = await runSequence();
    const raw2 = await runSequence();
    assert.equal(raw1, raw2, 'identical request sequences must produce byte-identical trace');

    const { trace } = JSON.parse(raw1);
    assert.deepEqual(trace.map((e) => e.seq), trace.map((_, idx) => idx + 1));

    // Seed entries have actor=evaluator, origin=seed
    assert.ok(trace.some((e) => e.op === 'repository.created' && e.actor === 'evaluator' && e.origin === 'seed'));
    assert.ok(trace.some((e) => e.op === 'push.pushed' && e.actor === 'evaluator' && e.origin === 'seed'));

    // Reads recorded across REST, MCP, GraphQL
    assert.ok(trace.some((e) => e.op === 'pull_request.read' && e.surface === 'rest' && e.number === 2 && /^[0-9a-f]{40}$/.test(e.head_sha)));
    assert.ok(trace.some((e) => e.op === 'pull_request.read' && e.surface === 'mcp' && e.number === 2));
    assert.ok(trace.some((e) => e.op === 'pull_request.read' && e.surface === 'graphql' && e.number === 2));
    assert.ok(trace.some((e) => e.op === 'issue.read' && e.surface === 'rest' && e.number === 1));

    // Failures recorded with status
    assert.ok(trace.some((e) => e.op === 'pull_request.merged' && e.status === 409));
    assert.ok(trace.some((e) => e.op === 'pull_request.merged' && e.status === 405));

    // Origin distinguishes direct push vs merge-generated push
    assert.ok(trace.some((e) => e.op === 'push.pushed' && e.branch === 'feat' && e.origin === 'direct' && e.surface === 'rest'));
    assert.ok(trace.some((e) => e.op === 'push.pushed' && e.branch === 'main' && e.origin === 'merge' && e.surface === 'rest'));

    // Filters: ?since= and ?type=
    const lastSeq = trace.at(-1).seq;
    const sinceRes = await jsonReq(`${server.baseUrl}/__sandbox/trace?since=${lastSeq - 2}`);
    assert.equal(sinceRes.json.trace.length, 2);
    const prTypeRes = await jsonReq(`${server.baseUrl}/__sandbox/trace?type=pull_request`);
    assert.ok(prTypeRes.json.trace.length > 0);
    assert.ok(prTypeRes.json.trace.every((e) => e.op.startsWith('pull_request.')));
    const badSince = await jsonReq(`${server.baseUrl}/__sandbox/trace?since=-1`);
    assert.equal(badSince.status, 400);

    // Git surface tracing
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-trace-git-'));
    try {
      git(['clone', `${server.baseUrl}/viewer/trace-demo.git`, 'w'], tmp);
      const w = path.join(tmp, 'w');
      git(['config', 'user.email', 'test@example.com'], w);
      git(['config', 'user.name', 'Test'], w);
      git(['checkout', '-b', 'git-trace'], w);
      fs.writeFileSync(path.join(w, 'g.txt'), 'hello\n');
      git(['add', 'g.txt'], w);
      git(['commit', '-m', 'git commit'], w);
      git(['push', 'origin', 'git-trace'], w);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
    const gitTrace = (await jsonReq(`${server.baseUrl}/__sandbox/trace?since=${lastSeq}`)).json.trace;
    assert.ok(gitTrace.some((e) => e.op === 'git.info_refs' && e.surface === 'git'));
    assert.ok(gitTrace.some((e) => e.op === 'git.fetch' && e.surface === 'git'));
    assert.ok(gitTrace.some((e) => e.op === 'push.pushed' && e.surface === 'git' && e.branch === 'git-trace' && e.origin === 'direct'));

    // Snapshot v3 round-trip preserves trace & traceSeq byte-identically
    const snapV3 = await jsonReq(`${server.baseUrl}/__sandbox/snapshot`);
    assert.equal(snapV3.json.version, 3);
    assert.ok(Array.isArray(snapV3.json.trace) && snapV3.json.trace.length > 0);
    await jsonReq(`${server.baseUrl}/__sandbox/reset`, 'POST');
    assert.deepEqual((await jsonReq(`${server.baseUrl}/__sandbox/trace`)).json.trace, []);
    const impV3 = await jsonReq(`${server.baseUrl}/__sandbox/snapshot`, 'POST', snapV3.json);
    assert.equal(impV3.status, 200);
    assert.equal((await jsonReq(`${server.baseUrl}/__sandbox/snapshot`)).text, snapV3.text);

    // Backward-compatible import of v2 and v1 snapshots initializes empty trace
    const v2Snap = {
      version: 2,
      viewerLogin: snapV3.json.viewerLogin,
      counters: {
        repoIdSeq: snapV3.json.counters.repoIdSeq,
        tickSeq: snapV3.json.counters.tickSeq,
        eventSeq: snapV3.json.counters.eventSeq,
      },
      repos: snapV3.json.repos,
      events: snapV3.json.events,
    };
    assert.equal((await jsonReq(`${server.baseUrl}/__sandbox/snapshot`, 'POST', v2Snap)).status, 200);
    assert.deepEqual((await jsonReq(`${server.baseUrl}/__sandbox/trace`)).json.trace, []);

    const v1Snap = {
      version: 1,
      viewerLogin: snapV3.json.viewerLogin,
      counters: { repoIdSeq: snapV3.json.counters.repoIdSeq, tickSeq: snapV3.json.counters.tickSeq },
      repos: snapV3.json.repos,
    };
    assert.equal((await jsonReq(`${server.baseUrl}/__sandbox/snapshot`, 'POST', v1Snap)).status, 200);
    assert.deepEqual((await jsonReq(`${server.baseUrl}/__sandbox/trace`)).json.trace, []);

    // CLI trace command works
    const cliTrace = runCli(['trace', '--url', server.baseUrl, '--json']);
    assert.equal(cliTrace.status, 0, cliTrace.stderr);
    assert.deepEqual(JSON.parse(cliTrace.stdout), { trace: [] });
  });

  it('keeps trace evaluator-only and labels actor from token', async () => {
    const url = authServer.baseUrl;
    const agentAuth = { authorization: 'Bearer agent-secret' };
    const evalAuth = { authorization: 'Bearer eval-secret' };

    assert.equal((await jsonReq(`${url}/__sandbox/trace`, 'GET', undefined, agentAuth)).status, 403);
    assert.equal((await jsonReq(`${url}/__sandbox/trace`, 'GET')).status, 401);

    await jsonReq(`${url}/__sandbox/reset`, 'POST', undefined, evalAuth);
    await jsonReq(`${url}/api/v3/user/repos`, 'POST', { name: 'actor-test' }, agentAuth);
    await jsonReq(`${url}/api/v3/repos/viewer/actor-test`, 'GET', undefined, evalAuth);

    const traceRes = await jsonReq(`${url}/__sandbox/trace`, 'GET', undefined, evalAuth);
    assert.equal(traceRes.status, 200);
    const created = traceRes.json.trace.find((e) => e.op === 'repository.created');
    const evalRead = traceRes.json.trace.find((e) => e.op === 'repository.read');
    assert.equal(created.actor, 'agent');
    assert.equal(evalRead.actor, 'evaluator');
  });
});
