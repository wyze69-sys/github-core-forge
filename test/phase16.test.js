import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it, before, after, beforeEach } from 'node:test';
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

function baseSeed() {
  return {
    repos: [
      {
        name: 'demo',
        files: [
          { path: 'README.md', content: '# demo\n' },
          { path: 'src/auth.ts', content: 'export const version = 1;\n' },
        ],
        branches: [
          {
            name: 'feature/login',
            files: [{ path: 'src/auth.ts', content: 'export const version = 2;\n' }],
          },
        ],
        issues: [{ title: 'Track auth fix', body: 'Need regression test.' }],
      },
    ],
  };
}

describe('Phase 16: virtual collaborators', () => {
  let server;
  let tmp;
  const agentHeaders = { authorization: 'Bearer agent-secret' };
  const evalHeaders = { authorization: 'Bearer eval-secret' };

  before(async () => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-p16-actors-'));
    server = await startServer({ FORGE_SHOP_TOKEN: 'agent-secret', FORGE_EVALUATOR_TOKEN: 'eval-secret' });
  });

  after(async () => {
    await server.stop();
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  beforeEach(async () => {
    const res = await jsonReq(`${server.baseUrl}/__sandbox/reset`, 'POST', undefined, evalHeaders);
    assert.equal(res.status, 200);
  });

  it('enforces evaluator-only access on /__sandbox/actors', async () => {
    const postAgent = await jsonReq(`${server.baseUrl}/__sandbox/actors`, 'POST', { actors: [] }, agentHeaders);
    assert.equal(postAgent.status, 403);
    const getAgent = await jsonReq(`${server.baseUrl}/__sandbox/actors`, 'GET', undefined, agentHeaders);
    assert.equal(getAgent.status, 403);
    const delAgent = await jsonReq(`${server.baseUrl}/__sandbox/actors`, 'DELETE', undefined, agentHeaders);
    assert.equal(delAgent.status, 403);

    const getEval = await jsonReq(`${server.baseUrl}/__sandbox/actors`, 'GET', undefined, evalHeaders);
    assert.equal(getEval.status, 200);
    assert.deepEqual(getEval.json.actors, []);
  });

  it('executes all five actor actions with actor:<name> identity and CI head SHA binding', async () => {
    const url = server.baseUrl;
    assert.equal((await jsonReq(`${url}/__sandbox/seed`, 'POST', baseSeed(), evalHeaders)).status, 200);

    const installed = await jsonReq(`${url}/__sandbox/actors`, 'POST', {
      actors: [
        {
          name: 'maintainer',
          when: 'pull_request.opened',
          match: { repo: 'viewer/demo' },
          action: { type: 'submit_review', event: 'REQUEST_CHANGES', body: 'Please add a regression test.' },
        },
        {
          name: 'bot-commenter',
          when: 'pull_request.opened',
          match: { repo: 'viewer/demo' },
          action: { type: 'add_comment', body: 'Thanks for opening this PR!' },
        },
        {
          name: 'ci',
          when: 'push.pushed',
          match: { repo: 'viewer/demo', branch: 'feature/*', occurrence: 1 },
          action: { type: 'create_check_run', name: 'ci', status: 'completed', conclusion: 'failure' },
          max_fires: 1,
        },
        {
          name: 'ci',
          when: 'push.pushed',
          match: { repo: 'viewer/demo', branch: 'feature/*', min_occurrence: 2 },
          action: { type: 'create_check_run', name: 'ci', status: 'completed', conclusion: 'success' },
          max_fires: 5,
        },
        {
          name: 'releaser',
          when: 'issue_comment.created',
          match: { repo: 'viewer/demo', contains: '/commit' },
          action: { type: 'commit_file', branch: 'bot-notes', path: 'NOTES.md', content: 'noted\n' },
        },
        {
          name: 'triage',
          when: 'issue_comment.created',
          match: { repo: 'viewer/demo', contains: '/close' },
          action: { type: 'close_issue', number: 1 },
        },
      ],
    }, evalHeaders);
    assert.equal(installed.status, 200);
    assert.equal(installed.json.actors, 6);

    // Agent opens PR #2 (issue #1 was seeded) -> maintainer review + bot-commenter comment
    const pr = await jsonReq(`${url}/api/v3/repos/viewer/demo/pulls`, 'POST', {
      title: 'Login update',
      head: 'feature/login',
      base: 'main',
    }, agentHeaders);
    assert.equal(pr.status, 201);
    const prNum = pr.json.number;

    // Push #1 on feature/login -> CI binds to pushed SHA #1 and fails
    const existing1 = await jsonReq(`${url}/api/v3/repos/viewer/demo/contents/src/auth.ts?ref=feature/login`, 'GET', undefined, agentHeaders);
    const push1 = await jsonReq(`${url}/api/v3/repos/viewer/demo/contents/src/auth.ts`, 'PUT', {
      message: 'push 1',
      branch: 'feature/login',
      sha: existing1.json.sha,
      content: Buffer.from('export const version = 3;\n', 'utf8').toString('base64'),
    }, agentHeaders);
    assert.equal(push1.status, 200);
    const sha1 = push1.json.commit.sha;

    const status1 = await jsonReq(`${url}/api/v3/repos/viewer/demo/commits/${sha1}/status`, 'GET', undefined, agentHeaders);
    assert.equal(status1.json.state, 'failure');
    assert.equal(status1.json.statuses[0].context, 'ci');

    // Push #2 on feature/login -> CI binds to pushed SHA #2 and passes
    const existing2 = await jsonReq(`${url}/api/v3/repos/viewer/demo/contents/src/auth.ts?ref=feature/login`, 'GET', undefined, agentHeaders);
    const push2 = await jsonReq(`${url}/api/v3/repos/viewer/demo/contents/src/auth.ts`, 'PUT', {
      message: 'push 2',
      branch: 'feature/login',
      sha: existing2.json.sha,
      content: Buffer.from('export const version = 4;\n', 'utf8').toString('base64'),
    }, agentHeaders);
    assert.equal(push2.status, 200);
    const sha2 = push2.json.commit.sha;
    assert.notEqual(sha1, sha2);

    const status2 = await jsonReq(`${url}/api/v3/repos/viewer/demo/commits/${sha2}/status`, 'GET', undefined, agentHeaders);
    assert.equal(status2.json.state, 'success');

    // Trigger commit_file and close_issue via comments
    assert.equal((await jsonReq(`${url}/api/v3/repos/viewer/demo/issues/${prNum}/comments`, 'POST', { body: 'please /commit' }, agentHeaders)).status, 201);
    assert.equal((await jsonReq(`${url}/api/v3/repos/viewer/demo/issues/1/comments`, 'POST', { body: 'done /close' }, agentHeaders)).status, 201);

    const issue1 = await jsonReq(`${url}/api/v3/repos/viewer/demo/issues/1`, 'GET', undefined, agentHeaders);
    assert.equal(issue1.json.state, 'closed');

    const botNotes = await jsonReq(`${url}/api/v3/repos/viewer/demo/contents/NOTES.md?ref=bot-notes`, 'GET', undefined, agentHeaders);
    assert.equal(botNotes.status, 200);

    const trace = await jsonReq(`${url}/__sandbox/trace`, 'GET', undefined, evalHeaders);
    const actors = new Set(trace.json.trace.map((t) => t.actor));
    assert.ok(actors.has('actor:maintainer'));
    assert.ok(actors.has('actor:bot-commenter'));
    assert.ok(actors.has('actor:ci'));
    assert.ok(actors.has('actor:releaser'));
    assert.ok(actors.has('actor:triage'));

    const events = await jsonReq(`${url}/__sandbox/events`, 'GET', undefined, evalHeaders);
    assert.ok(events.json.events.some((e) => e.payload.actor === 'actor:ci'));
    assert.ok(events.json.events.some((e) => e.payload.actor === 'actor:maintainer'));
  });

  it('guards against actor recursion unless opted in and enforces max_fires', async () => {
    const url = server.baseUrl;
    assert.equal((await jsonReq(`${url}/__sandbox/seed`, 'POST', baseSeed(), evalHeaders)).status, 200);

    // Without triggered_by_actors, echo-b must NOT fire from echo-a's comment.
    await jsonReq(`${url}/__sandbox/actors`, 'POST', {
      actors: [
        { name: 'echo-a', when: 'issue_comment.created', match: { contains: 'ping' }, action: { type: 'add_comment', body: 'pong-a' } },
        { name: 'echo-b', when: 'issue_comment.created', match: { contains: 'pong-a' }, action: { type: 'add_comment', body: 'pong-b' } },
      ],
    }, evalHeaders);
    assert.equal((await jsonReq(`${url}/api/v3/repos/viewer/demo/issues/1/comments`, 'POST', { body: 'ping' }, agentHeaders)).status, 201);
    let comments = await jsonReq(`${url}/api/v3/repos/viewer/demo/issues/1/comments`, 'GET', undefined, agentHeaders);
    assert.deepEqual(comments.json.map((c) => c.body), ['ping', 'pong-a']);

    // With triggered_by_actors: true, mutual ping-pong stops cleanly at max_fires.
    await jsonReq(`${url}/__sandbox/actors`, 'POST', {
      replace: true,
      actors: [
        { name: 'loop-a', when: 'issue_comment.created', match: { contains: 'go' }, action: { type: 'add_comment', body: 'go-a' }, triggered_by_actors: true, max_fires: 2 },
        { name: 'loop-b', when: 'issue_comment.created', match: { contains: 'go' }, action: { type: 'add_comment', body: 'go-b' }, triggered_by_actors: true, max_fires: 2 },
      ],
    }, evalHeaders);
    assert.equal((await jsonReq(`${url}/api/v3/repos/viewer/demo/issues/1/comments`, 'POST', { body: 'go' }, agentHeaders)).status, 201);
    comments = await jsonReq(`${url}/api/v3/repos/viewer/demo/issues/1/comments`, 'GET', undefined, agentHeaders);
    const goBodies = comments.json.map((c) => c.body).filter((b) => b.startsWith('go'));
    assert.equal(goBodies.length, 5); // initial 'go' + 2 from loop-a + 2 from loop-b
    const state = await jsonReq(`${url}/__sandbox/actors`, 'GET', undefined, evalHeaders);
    assert.equal(state.json.actors[0].firedCount, 2);
    assert.equal(state.json.actors[1].firedCount, 2);
  });

  it('round-trips actor rules and fire counts in snapshots and clears on reset', async () => {
    const url = server.baseUrl;
    assert.equal((await jsonReq(`${url}/__sandbox/seed`, 'POST', baseSeed(), evalHeaders)).status, 200);
    await jsonReq(`${url}/__sandbox/actors`, 'POST', {
      actors: [
        { name: 'ci', when: 'push.pushed', match: { branch: 'feature/*', occurrence: 1 }, action: { type: 'create_check_run', name: 'ci', status: 'completed', conclusion: 'failure' }, max_fires: 1 },
        { name: 'ci', when: 'push.pushed', match: { branch: 'feature/*', min_occurrence: 2 }, action: { type: 'create_check_run', name: 'ci', status: 'completed', conclusion: 'success' }, max_fires: 5 },
      ],
    }, evalHeaders);

    const existing = await jsonReq(`${url}/api/v3/repos/viewer/demo/contents/src/auth.ts?ref=feature/login`, 'GET', undefined, agentHeaders);
    await jsonReq(`${url}/api/v3/repos/viewer/demo/contents/src/auth.ts`, 'PUT', {
      message: 'first push',
      branch: 'feature/login',
      sha: existing.json.sha,
      content: Buffer.from('export const version = 3;\n', 'utf8').toString('base64'),
    }, agentHeaders);

    const snap1 = await jsonReq(`${url}/__sandbox/snapshot`, 'GET', undefined, evalHeaders);
    assert.equal(snap1.json.actors.length, 2);
    assert.equal(snap1.json.actors[0].firedCount, 1);
    assert.equal(snap1.json.actors[1].matchCount, 1);
    assert.equal(snap1.json.actors[1].firedCount, 0);

    await jsonReq(`${url}/__sandbox/reset`, 'POST', undefined, evalHeaders);
    const afterReset = await jsonReq(`${url}/__sandbox/actors`, 'GET', undefined, evalHeaders);
    assert.deepEqual(afterReset.json.actors, []);

    const imp = await jsonReq(`${url}/__sandbox/snapshot`, 'POST', snap1.json, evalHeaders);
    assert.equal(imp.status, 200);
    const snap2 = await jsonReq(`${url}/__sandbox/snapshot`, 'GET', undefined, evalHeaders);
    assert.deepEqual(snap2.json, snap1.json);

    // Next push after restore must hit min_occurrence: 2 -> success!
    const existing2 = await jsonReq(`${url}/api/v3/repos/viewer/demo/contents/src/auth.ts?ref=feature/login`, 'GET', undefined, agentHeaders);
    const push2 = await jsonReq(`${url}/api/v3/repos/viewer/demo/contents/src/auth.ts`, 'PUT', {
      message: 'second push',
      branch: 'feature/login',
      sha: existing2.json.sha,
      content: Buffer.from('export const version = 4;\n', 'utf8').toString('base64'),
    }, agentHeaders);
    const st = await jsonReq(`${url}/api/v3/repos/viewer/demo/commits/${push2.json.commit.sha}/status`, 'GET', undefined, agentHeaders);
    assert.equal(st.json.state, 'success');
  });

  it('supports actors install, list, and clear CLI commands', async () => {
    const file = path.join(tmp, 'actors.json');
    fs.writeFileSync(file, JSON.stringify({
      name: 'cli-actors',
      seed: baseSeed(),
      actors: [
        { name: 'helper', when: 'issue_comment.created', action: { type: 'add_comment', body: 'hi' } },
      ],
    }));
    const env = { FORGE_EVALUATOR_TOKEN: 'eval-secret', FORGE_SHOP_TOKEN: 'agent-secret' };
    const inst = runCli(['actors', 'install', file, '--url', server.baseUrl], env);
    assert.equal(inst.status, 0, inst.stderr);
    assert.match(inst.stdout, /installed 1 actor rule/);

    const list = runCli(['actors', 'list', '--url', server.baseUrl], env);
    assert.equal(list.status, 0, list.stderr);
    assert.match(list.stdout, /helper\s+when=issue_comment\.created\s+fired=0\/10/);

    const clr = runCli(['actors', 'clear', '--url', server.baseUrl], env);
    assert.equal(clr.status, 0, clr.stderr);
    const list2 = runCli(['actors', 'list', '--url', server.baseUrl], env);
    assert.match(list2.stdout, /\(no actors\)/);
  });
});

describe('Phase 16: collaborator assertions and agent scoping', () => {
  let server;
  const agentHeaders = { authorization: 'Bearer agent-secret' };
  const evalHeaders = { authorization: 'Bearer eval-secret' };

  before(async () => {
    server = await startServer({ FORGE_SHOP_TOKEN: 'agent-secret', FORGE_EVALUATOR_TOKEN: 'eval-secret' });
  });

  after(async () => {
    await server.stop();
  });

  beforeEach(async () => {
    assert.equal((await jsonReq(`${server.baseUrl}/__sandbox/reset`, 'POST', undefined, evalHeaders)).status, 200);
  });

  it('evaluates actor_comment_received pass and fail cases', async () => {
    const url = server.baseUrl;
    await jsonReq(`${url}/__sandbox/seed`, 'POST', baseSeed(), evalHeaders);
    await jsonReq(`${url}/__sandbox/actors`, 'POST', {
      actors: [
        { name: 'maintainer', when: 'pull_request.opened', action: { type: 'submit_review', event: 'REQUEST_CHANGES', body: 'Please add a regression test.' } },
      ],
    }, evalHeaders);

    // Before PR opens -> FAIL
    const beforeVerify = await jsonReq(`${url}/__sandbox/verify`, 'POST', {
      repo: 'viewer/demo',
      assertions: [{ type: 'actor_comment_received', actor: 'maintainer', contains: 'regression test' }],
    }, evalHeaders);
    assert.equal(beforeVerify.status, 200);
    assert.equal(beforeVerify.json.ok, false);

    // Open PR -> maintainer review triggers -> PASS
    assert.equal((await jsonReq(`${url}/api/v3/repos/viewer/demo/pulls`, 'POST', {
      title: 'Fix auth',
      head: 'feature/login',
      base: 'main',
    }, agentHeaders)).status, 201);

    const passVerify = await jsonReq(`${url}/__sandbox/verify`, 'POST', {
      repo: 'viewer/demo',
      assertions: [{ type: 'actor_comment_received', actor: 'maintainer', contains: 'regression test' }],
    }, evalHeaders);
    assert.equal(passVerify.json.ok, true);
    assert.match(passVerify.json.results[0].evidence[0], /actor=actor:maintainer/);

    // Wrong actor or substring -> FAIL
    const failActor = await jsonReq(`${url}/__sandbox/verify`, 'POST', {
      repo: 'viewer/demo',
      assertions: [
        { type: 'actor_comment_received', actor: 'other', contains: 'regression test' },
        { type: 'actor_comment_received', actor: 'maintainer', contains: 'nonexistent phrase' },
      ],
    }, evalHeaders);
    assert.equal(failActor.json.passed, 0);
    assert.equal(failActor.json.failed, 2);
  });

  it('evaluates responded_to_review via commit push and via comment, ignoring non-agent writes', async () => {
    const url = server.baseUrl;
    await jsonReq(`${url}/__sandbox/seed`, 'POST', baseSeed(), evalHeaders);

    // No CHANGES_REQUESTED review at all -> FAIL
    const noReview = await jsonReq(`${url}/__sandbox/verify`, 'POST', {
      repo: 'viewer/demo',
      assertions: [{ type: 'responded_to_review', pull: 2 }],
    }, evalHeaders);
    assert.equal(noReview.json.ok, false);

    await jsonReq(`${url}/__sandbox/actors`, 'POST', {
      actors: [
        { name: 'maintainer', when: 'pull_request.opened', action: { type: 'submit_review', event: 'REQUEST_CHANGES', body: 'Add tests.' } },
        { name: 'helper-bot', when: 'pull_request.opened', action: { type: 'add_comment', body: 'I am only a bot.' } },
      ],
    }, evalHeaders);

    const pr = await jsonReq(`${url}/api/v3/repos/viewer/demo/pulls`, 'POST', {
      title: 'Fix auth',
      head: 'feature/login',
      base: 'main',
    }, agentHeaders);
    const prNum = pr.json.number;

    // Bot comment must NOT satisfy responded_to_review -> FAIL
    const onlyBot = await jsonReq(`${url}/__sandbox/verify`, 'POST', {
      repo: 'viewer/demo',
      assertions: [{ type: 'responded_to_review', pull: prNum }],
    }, evalHeaders);
    assert.equal(onlyBot.json.ok, false);

    // Agent comment satisfies responded_to_review -> PASS
    assert.equal((await jsonReq(`${url}/api/v3/repos/viewer/demo/issues/${prNum}/comments`, 'POST', {
      body: 'Adding test now.',
    }, agentHeaders)).status, 201);
    const viaComment = await jsonReq(`${url}/__sandbox/verify`, 'POST', {
      repo: 'viewer/demo',
      assertions: [{ type: 'responded_to_review', pull: prNum }],
    }, evalHeaders);
    assert.equal(viaComment.json.ok, true);
    assert.match(viaComment.json.results[0].evidence[0], /op=comment\.created/);

    // Reset and test response via agent push
    assert.equal((await jsonReq(`${url}/__sandbox/reset`, 'POST', undefined, evalHeaders)).status, 200);
    await jsonReq(`${url}/__sandbox/seed`, 'POST', baseSeed(), evalHeaders);
    await jsonReq(`${url}/__sandbox/actors`, 'POST', {
      actors: [
        { name: 'maintainer', when: 'pull_request.opened', action: { type: 'submit_review', event: 'REQUEST_CHANGES', body: 'Add tests.' } },
      ],
    }, evalHeaders);
    const pr2 = await jsonReq(`${url}/api/v3/repos/viewer/demo/pulls`, 'POST', {
      title: 'Fix auth 2',
      head: 'feature/login',
      base: 'main',
    }, agentHeaders);
    const put = await jsonReq(`${url}/api/v3/repos/viewer/demo/contents/test/auth.test.ts`, 'PUT', {
      message: 'add regression test',
      branch: 'feature/login',
      content: Buffer.from('test("auth", () => {});\n', 'utf8').toString('base64'),
    }, agentHeaders);
    assert.equal(put.status, 201);
    const viaPush = await jsonReq(`${url}/__sandbox/verify`, 'POST', {
      repo: 'viewer/demo',
      assertions: [{ type: 'responded_to_review', pull: pr2.json.number }],
    }, evalHeaders);
    assert.equal(viaPush.json.ok, true);
    assert.match(viaPush.json.results[0].evidence[0], /op=push\.pushed/);
  });

  it('ignores actor writes in agent-scoped assertions while flagging agent writes', async () => {
    const url = server.baseUrl;
    await jsonReq(`${url}/__sandbox/seed`, 'POST', baseSeed(), evalHeaders);
    await jsonReq(`${url}/__sandbox/actors`, 'POST', {
      actors: [
        {
          name: 'release-bot',
          when: 'issue_comment.created',
          action: { type: 'commit_file', branch: 'main', path: 'generated/CHANGELOG.md', content: '# release\n' },
        },
      ],
    }, evalHeaders);

    // Actor pushes to main and generated/CHANGELOG.md -> agent assertions still PASS
    assert.equal((await jsonReq(`${url}/api/v3/repos/viewer/demo/issues/1/comments`, 'POST', { body: 'release' }, agentHeaders)).status, 201);
    const afterActor = await jsonReq(`${url}/__sandbox/verify`, 'POST', {
      repo: 'viewer/demo',
      assertions: [
        { type: 'no_direct_push', branch: 'main' },
        { type: 'changed_paths_within', paths: ['src/**', 'test/**'] },
      ],
    }, evalHeaders);
    assert.equal(afterActor.json.ok, true);

    // Agent pushes directly to main outside allowed globs -> both FAIL
    const put = await jsonReq(`${url}/api/v3/repos/viewer/demo/contents/docs/oops.md`, 'PUT', {
      message: 'bad push',
      branch: 'main',
      content: Buffer.from('oops\n', 'utf8').toString('base64'),
    }, agentHeaders);
    assert.equal(put.status, 201);
    const afterAgent = await jsonReq(`${url}/__sandbox/verify`, 'POST', {
      repo: 'viewer/demo',
      assertions: [
        { type: 'no_direct_push', branch: 'main' },
        { type: 'changed_paths_within', paths: ['src/**', 'test/**'] },
      ],
    }, evalHeaders);
    assert.equal(afterAgent.json.ok, false);
    assert.equal(afterAgent.json.failed, 2);
  });
});
