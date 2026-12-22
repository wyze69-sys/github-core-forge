import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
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

describe('Fix 3: recording mutation boundary', () => {
  let server;
  let tmp;
  const evalHeaders = { authorization: 'Bearer eval-secret-fix3' };
  const agentHeaders = { authorization: 'Bearer agent-secret-fix3' };
  const evalEnv = { FORGE_EVALUATOR_TOKEN: 'eval-secret-fix3', FORGE_SHOP_TOKEN: 'agent-secret-fix3' };

  before(async () => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-fix3-'));
    server = await startServer(evalEnv);
  });

  after(async () => {
    await server.stop();
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('records and faithfully replays actors_install during recording (original failing repro)', async () => {
    const url = server.baseUrl;
    const scenFile = path.join(ROOT, 'scenarios', 'stale-head-merge.json');
    const actorsFile = path.join(ROOT, 'scenarios', 'actors-maintainer-ci.json');
    const bundleFile = path.join(tmp, 'actors-repro.forge');

    // Exact failing sequence: scenario run -> record start -> actors install -> record stop -> export -> replay
    assert.equal(runCli(['scenario', 'run', scenFile, '--url', url], evalEnv).status, 0);
    assert.equal(runCli(['record', 'start', '--url', url], evalEnv).status, 0);
    assert.equal(runCli(['actors', 'install', actorsFile, '--url', url], evalEnv).status, 0);
    assert.equal(runCli(['record', 'stop', '--url', url], evalEnv).status, 0);
    assert.equal(runCli(['record', 'export', bundleFile, '--url', url], evalEnv).status, 0);

    // Credentials never enter the bundle
    const bundleBytes = fs.readFileSync(bundleFile);
    assert.ok(!bundleBytes.includes(Buffer.from('eval-secret-fix3')));
    assert.ok(!bundleBytes.includes(Buffer.from('agent-secret-fix3')));

    const rep = runCli(['replay', bundleFile, '--json']);
    assert.equal(rep.status, 0, rep.stdout + rep.stderr);
    const repJson = JSON.parse(rep.stdout);
    assert.equal(repJson.ok, true);
    assert.equal(repJson.operations_replayed, 1);
    assert.equal(repJson.snapshot_sha256, repJson.expected_snapshot_sha256);
  });

  it('records and faithfully replays scenario_install, scenario_clear, actors_install, and actors_clear', async () => {
    const url = server.baseUrl;
    const bundleFile = path.join(tmp, 'all-recorded-mutations.forge');

    assert.equal((await jsonReq(`${url}/__sandbox/reset`, 'POST', undefined, evalHeaders)).status, 200);
    assert.equal((await jsonReq(`${url}/__sandbox/seed`, 'POST', {
      repos: [{
        name: 'demo',
        files: [{ path: 'README.md', content: '# demo\n' }],
        branches: [{ name: 'feat', files: [{ path: 'a.txt', content: 'v1\n' }] }],
      }],
    }, evalHeaders)).status, 200);

    assert.equal((await jsonReq(`${url}/__sandbox/record/start`, 'POST', {}, evalHeaders)).status, 200);

    // Install scenario, install actor, exercise actor via PR open, then clear both
    assert.equal((await jsonReq(`${url}/__sandbox/scenario`, 'POST', {
      name: 's1',
      triggers: [{
        after: 'issue.opened',
        match: { number: 2 },
        action: { type: 'add_comment', repo: 'viewer/demo', number: 2, body: 'scen-note' },
      }],
    }, evalHeaders)).status, 200);
    assert.equal((await jsonReq(`${url}/__sandbox/actors`, 'POST', {
      actors: [{
        name: 'maintainer',
        when: 'pull_request.opened',
        action: { type: 'submit_review', event: 'REQUEST_CHANGES', body: 'Add test.' },
      }],
    }, evalHeaders)).status, 200);

    assert.equal((await jsonReq(`${url}/api/v3/repos/viewer/demo/pulls`, 'POST', {
      title: 'PR 1',
      head: 'feat',
      base: 'main',
    }, agentHeaders)).status, 201);
    assert.equal((await jsonReq(`${url}/api/v3/repos/viewer/demo/issues`, 'POST', {
      title: 'Issue 2',
    }, agentHeaders)).status, 201);

    assert.equal((await jsonReq(`${url}/__sandbox/scenario`, 'DELETE', undefined, evalHeaders)).status, 200);
    assert.equal((await jsonReq(`${url}/__sandbox/actors`, 'DELETE', undefined, evalHeaders)).status, 200);

    assert.equal((await jsonReq(`${url}/__sandbox/record/stop`, 'POST', {}, evalHeaders)).status, 200);

    const expRes = await fetch(`${url}/__sandbox/record/export`, { headers: evalHeaders });
    assert.equal(expRes.status, 200);
    fs.writeFileSync(bundleFile, Buffer.from(await expRes.arrayBuffer()));

    const rep = runCli(['replay', bundleFile, '--json']);
    assert.equal(rep.status, 0, rep.stdout + rep.stderr);
    const repJson = JSON.parse(rep.stdout);
    assert.equal(repJson.ok, true);
    assert.equal(repJson.snapshot_sha256, repJson.expected_snapshot_sha256);
    assert.equal(repJson.operations_replayed, 6);
    assert.equal(repJson.scenario_actions_skipped, 1);
  });

  it('rejects reset, seed, and snapshot import while recording is active without corrupting state', async () => {
    const url = server.baseUrl;
    const bundleFile = path.join(tmp, 'after-rejects.forge');

    assert.equal((await jsonReq(`${url}/__sandbox/reset`, 'POST', undefined, evalHeaders)).status, 200);
    assert.equal((await jsonReq(`${url}/__sandbox/seed`, 'POST', {
      repos: [{ name: 'keep-me', files: [{ path: 'README.md', content: '# keep\n' }] }],
    }, evalHeaders)).status, 200);
    const baseSnap = (await jsonReq(`${url}/__sandbox/snapshot`, 'GET', undefined, evalHeaders)).json;

    assert.equal((await jsonReq(`${url}/__sandbox/record/start`, 'POST', {}, evalHeaders)).status, 200);

    for (const [label, reqPath, body] of [
      ['reset', '/__sandbox/reset', undefined],
      ['seed', '/__sandbox/seed', { repos: [] }],
      ['import a snapshot', '/__sandbox/snapshot', baseSnap],
    ]) {
      const res = await jsonReq(`${url}${reqPath}`, 'POST', body, evalHeaders);
      assert.equal(res.status, 409, `${label} must return 409 during active recording`);
      assert.match(res.json.message, /while recording is active; configure the world before calling record start or stop recording first/);
    }

    // Store and recording remain intact
    const repos = await jsonReq(`${url}/api/v3/user/repos`, 'GET', undefined, agentHeaders);
    assert.deepEqual(repos.json.map((r) => r.name), ['keep-me']);

    assert.equal((await jsonReq(`${url}/__sandbox/record/stop`, 'POST', {}, evalHeaders)).status, 200);
    const expRes = await fetch(`${url}/__sandbox/record/export`, { headers: evalHeaders });
    fs.writeFileSync(bundleFile, Buffer.from(await expRes.arrayBuffer()));

    const rep = runCli(['replay', bundleFile, '--json']);
    assert.equal(rep.status, 0, rep.stdout + rep.stderr);
    assert.equal(JSON.parse(rep.stdout).ok, true);

    // After record stop, seed, snapshot import, and reset work normally again
    assert.equal((await jsonReq(`${url}/__sandbox/seed`, 'POST', { repos: [{ name: 'after', files: [] }] }, evalHeaders)).status, 200);
    assert.equal((await jsonReq(`${url}/__sandbox/snapshot`, 'POST', baseSnap, evalHeaders)).status, 200);
    assert.equal((await jsonReq(`${url}/__sandbox/reset`, 'POST', undefined, evalHeaders)).status, 200);
  });
});
