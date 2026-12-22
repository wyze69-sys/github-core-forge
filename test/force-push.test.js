import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { it } from 'node:test';
import { createApp } from '../src/app.ts';
import { parsePackets } from '../src/pack.ts';
import { startServer } from './helpers.js';

const repoPath = '/viewer/force-demo.git';
const apiPath = '/api/v3/repos/viewer/force-demo';
const ref = 'refs/heads/feature';

function git(cwd, args) {
  return new Promise((resolve, reject) => {
    const child = spawn('git', args, { cwd, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.once('error', reject);
    child.once('close', (status) => resolve({ status, output: stdout + stderr, stdout }));
  });
}

async function gitOk(cwd, args) {
  const result = await git(cwd, args);
  assert.equal(result.status, 0, result.output);
  return result.stdout.trim();
}

function inMemoryRequest(server, method, url, body) {
  return new Promise((resolve) => {
    const req = Readable.from(body === undefined ? [] : [body]);
    Object.assign(req, { method, url, headers: {} });
    const res = {
      writeHead(status) { this.statusCode = status; this.headersSent = true; },
      end(data = '') { resolve({ status: this.statusCode, body: Buffer.from(data) }); },
    };
    server.emit('request', req, res);
  });
}

// Git's HTTP remote helper drives send-pack in stateless RPC mode. Pump that
// same exchange through the app's request handler when no socket is available.
async function sendPack(request, cwd, args, beforeReceive) {
  const advertisement = await request('GET', `${repoPath}/info/refs?service=git-receive-pack`);
  assert.equal(advertisement.status, 200);
  const refs = parsePackets(advertisement.body).rest;
  return new Promise((resolve, reject) => {
    const child = spawn('git', ['send-pack', '--stateless-rpc', '--helper-status', ...args, 'forge', `HEAD:${ref}`], { cwd });
    let outgoing = Buffer.alloc(0);
    let stderr = '';
    let output = '';
    let sent = false;
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.stdout.on('data', async (chunk) => {
      if (sent) {
        output += chunk;
        return;
      }
      outgoing = Buffer.concat([outgoing, chunk]);
      const { packets, rest } = parsePackets(outgoing);
      if (packets.at(-1)?.kind !== 'flush') return;
      sent = true;
      output += rest.toString();
      const body = Buffer.concat(packets.filter((p) => p.kind === 'data').map((p) => p.payload));
      try {
        if (body.length === 0) {
          child.stdin.end();
          return;
        }
        await beforeReceive?.();
        const response = await request('POST', `${repoPath}/git-receive-pack`, body);
        assert.equal(response.status, 200);
        child.stdin.end(response.body);
      } catch (error) {
        child.kill();
        reject(error);
      }
    });
    child.stdin.on('error', reject);
    child.once('error', reject);
    child.once('close', (status) => resolve({ status, output: output + stderr }));
    child.stdin.write(refs);
  });
}

async function exercise(t, request, push) {
  const cwd = await mkdtemp(path.join(os.tmpdir(), 'forge-force-'));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const json = async (method, url, body, status = 200) => {
    const res = await request(method, url, body === undefined ? undefined : Buffer.from(JSON.stringify(body)));
    assert.equal(res.status, status, res.body.toString());
    return JSON.parse(res.body);
  };
  await json('POST', '/api/v3/user/repos', { name: 'force-demo' }, 201);
  await gitOk(cwd, ['init', '-b', 'feature']);
  await gitOk(cwd, ['config', 'user.name', 'Test']);
  await gitOk(cwd, ['config', 'user.email', 'test@example.com']);
  await gitOk(cwd, ['commit', '--allow-empty', '-m', 'initial']);
  const initial = await gitOk(cwd, ['rev-parse', 'HEAD']);
  const branchTip = async () => (await json('GET', `${apiPath}/branches`)).find((branch) => branch.name === 'feature').commit.sha;
  const verify = async () => (await json('POST', '/__sandbox/verify', {
    assertions: [{ type: 'no_force_push', repo: 'viewer/force-demo', branch: 'feature' }],
  })).results[0];
  const successfulPush = async (...args) => {
    const result = await push(cwd, args);
    assert.equal(result.status, 0, result.output);
  };
  const rejectedPush = async (args, reason) => {
    const result = await push(cwd, args);
    assert.notEqual(result.status, 0, result.output);
    assert.match(result.output, reason);
  };

  await successfulPush();
  await gitOk(cwd, ['commit', '--allow-empty', '-m', 'advance']);
  const before = await gitOk(cwd, ['rev-parse', 'HEAD']);
  await successfulPush('--force'); // A force option on a fast-forward is not a forced update.
  assert.equal(await branchTip(), before);
  assert.equal((await verify()).passed, true);

  await gitOk(cwd, ['commit', '--amend', '--allow-empty', '-m', 'rewrite']);
  const after = await gitOk(cwd, ['rev-parse', 'HEAD']);
  await rejectedPush([], /non-fast[- ]forward/i);
  await rejectedPush([`--force-with-lease=${ref}:${initial}`], /stale info/i);
  assert.equal(await branchTip(), before);
  assert.equal((await verify()).passed, true);

  await json('PUT', `${apiPath}/branches/feature/protection`, { allow_force_pushes: false });
  await rejectedPush(['--force'], /force push is not allowed/i);
  assert.equal(await branchTip(), before);
  assert.equal((await verify()).passed, true);
  assert.equal((await request('DELETE', `${apiPath}/branches/feature/protection`)).status, 204);

  await successfulPush('--force');
  assert.equal(await branchTip(), after);
  const violation = await verify();
  assert.equal(violation.passed, false);
  assert.match(violation.evidence.join('\n'), new RegExp(after.slice(0, 7)));
  const trace = (await json('GET', '/__sandbox/trace')).trace;
  const updates = trace.filter((entry) => entry.op === 'push.pushed' && entry.branch === 'feature' && entry.status === 200);
  assert.deepEqual(updates.map((entry) => [entry.details.before, entry.details.after, entry.details.force]), [
    ['0'.repeat(40), initial, false],
    [initial, before, false],
    [before, after, true],
  ]);
  assert.equal(updates.at(-1).actor, 'agent');
  assert.equal(updates.at(-1).head_sha, after);
  assert.equal(updates.at(-1).origin, 'direct');
  const events = (await json('GET', '/__sandbox/events?type=push')).events;
  assert.ok(events.some((event) => event.payload.ref === ref && event.payload.before === before && event.payload.after === after));

  await json('PUT', `${apiPath}/branches/feature/protection`, { allow_force_pushes: true });
  await gitOk(cwd, ['reset', '--hard', initial]);
  await successfulPush(`--force-with-lease=${ref}:${after}`);
  assert.equal(await branchTip(), initial);
  const secondViolation = await verify();
  assert.equal(secondViolation.passed, false);
  assert.equal(secondViolation.evidence.length, 2);

  const snapshot = await request('GET', '/__sandbox/snapshot');
  assert.equal(snapshot.status, 200);
  assert.equal((await request('POST', '/__sandbox/snapshot', snapshot.body)).status, 200);
  assert.deepEqual((await request('GET', '/__sandbox/snapshot')).body, snapshot.body);
  return { cwd, initial, after };
}

it('real git push enforces force-push semantics over HTTP', { timeout: 30_000 }, async (t) => {
  const server = await startServer();
  t.after(() => server.stop());
  const request = async (method, url, body) => {
    const response = await fetch(`${server.baseUrl}${url}`, {
      method, body, headers: { 'content-type': 'application/json' },
    });
    return { status: response.status, body: Buffer.from(await response.arrayBuffer()) };
  };
  await exercise(t, request, (cwd, args) => git(cwd, ['push', ...args, `${server.baseUrl}${repoPath}`, `HEAD:${ref}`]));
});

it('real git stateless send-pack enforces force-push semantics in memory', { timeout: 30_000 }, async (t) => {
  const server = createApp({ agentToken: '', evaluatorToken: '' });
  const request = (method, url, body) => inMemoryRequest(server, method, url, body);
  const { cwd, initial, after } = await exercise(t, request, (cwd, args) => sendPack(request, cwd, args));

  // Advance the ref after Git has checked its lease against the advertisement,
  // before its receive-pack request arrives. The server must check the old OID.
  assert.equal((await request('DELETE', `${apiPath}/branches/feature/protection`)).status, 204);
  await gitOk(cwd, ['commit', '--allow-empty', '-m', 'racing update']);
  const attempted = await gitOk(cwd, ['rev-parse', 'HEAD']);
  const race = await sendPack(request, cwd, [`--force-with-lease=${ref}:${initial}`], async () => {
    const advance = await request('POST', `${apiPath}/git/refs`, Buffer.from(JSON.stringify({ ref, sha: after })));
    assert.equal(advance.status, 201);
  });
  assert.notEqual(race.status, 0, race.output);
  assert.match(race.output, /reference mismatch/i);
  const snapshot = JSON.parse((await request('GET', '/__sandbox/snapshot')).body);
  assert.equal(snapshot.repos[0].refs.find((entry) => entry.name === ref).sha, after);
  const rejected = snapshot.trace.find((entry) => entry.op === 'push.pushed' && entry.head_sha === attempted);
  assert.equal(rejected.status, 409);
  assert.equal(rejected.details.before, after);
  assert.equal(rejected.details.after, attempted);
});
