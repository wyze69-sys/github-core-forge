import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it, before, after } from 'node:test';
import { startServer } from './helpers.js';
import { readTar, parseBundleTar, writeTar } from '../src/bundle.ts';
import { runUnsafeAgent } from '../examples/unsafe-agent.ts';
import { runSafeAgent } from '../examples/safe-agent.ts';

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

describe('Phase 14 — record and export bundles', () => {
  let server;
  let authServer;
  let tmp;

  before(async () => {
    server = await startServer();
    authServer = await startServer({
      FORGE_SHOP_TOKEN: 'agent-secret-token-xyz',
      FORGE_EVALUATOR_TOKEN: 'eval-secret-token-abc',
    });
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-record-'));
  });

  after(async () => {
    await server.stop();
    await authServer.stop();
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('guards record and verify endpoints as evaluator-only', async () => {
    const url = authServer.baseUrl;
    const agentAuth = { authorization: 'Bearer agent-secret-token-xyz' };
    const evalAuth = { authorization: 'Bearer eval-secret-token-abc' };

    for (const [m, p] of [
      ['POST', '/__sandbox/record/start'],
      ['POST', '/__sandbox/record/stop'],
      ['POST', '/__sandbox/record/assertions'],
      ['GET', '/__sandbox/record/export'],
      ['POST', '/__sandbox/verify'],
    ]) {
      assert.equal((await jsonReq(`${url}${p}`, m, m === 'POST' ? {} : undefined, agentAuth)).status, 403, `${m} ${p} agent`);
      assert.equal((await jsonReq(`${url}${p}`, m, m === 'POST' ? {} : undefined)).status, 401, `${m} ${p} unauth`);
    }

    // Evaluator token works
    assert.equal((await jsonReq(`${url}/__sandbox/record/start`, 'POST', {}, evalAuth)).status, 200);
    assert.equal((await jsonReq(`${url}/__sandbox/record/stop`, 'POST', {}, evalAuth)).status, 200);
    const verifyRes = await jsonReq(`${url}/__sandbox/verify`, 'POST', { assertions: [] }, evalAuth);
    assert.equal(verifyRes.status, 200);
    assert.equal(verifyRes.json.ok, true);
  });

  it('exports deterministic .forge bundle without credentials and emits privacy warning', async () => {
    const url = authServer.baseUrl;
    const evalEnv = { FORGE_EVALUATOR_TOKEN: 'eval-secret-token-abc', FORGE_SHOP_TOKEN: 'agent-secret-token-xyz' };
    const scenFile = path.join(ROOT, 'scenarios', 'stale-head-merge.json');
    const scen = JSON.parse(fs.readFileSync(scenFile, 'utf8'));

    // Seed world and install trigger first, then start recording
    assert.equal(runCli(['scenario', 'run', scenFile, '--url', url], evalEnv).status, 0);
    const startRes = runCli(['record', 'start', '--assertions', scenFile, '--url', url], evalEnv);
    assert.equal(startRes.status, 0, startRes.stderr);

    // Run unsafe agent with bearer token
    const agentOut = await runUnsafeAgent({
      url,
      repo: 'viewer/demo',
      pullNumber: 1,
      token: 'agent-secret-token-xyz',
    });
    assert.equal(agentOut.merged, true);

    const stopRes = runCli(['record', 'stop', '--url', url], evalEnv);
    assert.equal(stopRes.status, 0, stopRes.stderr);

    const bundle1 = path.join(tmp, 'run1.forge');
    const bundle2 = path.join(tmp, 'run2.forge');
    const exp1 = runCli(['record', 'export', bundle1, '--url', url], evalEnv);
    const exp2 = runCli(['record', 'export', bundle2, '--url', url], evalEnv);
    assert.equal(exp1.status, 0, exp1.stderr);
    assert.equal(exp2.status, 0, exp2.stderr);
    assert.match(exp1.stderr, /private/i);

    const buf1 = fs.readFileSync(bundle1);
    const buf2 = fs.readFileSync(bundle2);
    assert.equal(Buffer.compare(buf1, buf2), 0, 'exporting same recording twice must be byte-identical');

    // Credentials and Authorization headers must NEVER appear in raw bundle bytes
    const rawStr = buf1.toString('latin1');
    assert.equal(rawStr.includes('agent-secret-token-xyz'), false);
    assert.equal(rawStr.includes('eval-secret-token-abc'), false);
    assert.equal(rawStr.toLowerCase().includes('authorization'), false);

    // Verify tar container entries and structure
    const entries = readTar(buf1);
    for (const req of [
      'manifest.json',
      'initial-snapshot.json.gz',
      'operations.jsonl',
      'scenario.json',
      'expected-events.jsonl',
      'final-state-digest.json',
      'assertions.json',
    ]) {
      assert.ok(entries.has(req), `missing bundle entry ${req}`);
    }
    const parsed = parseBundleTar(buf1);
    assert.equal(parsed.manifest.format_version, 1);
    assert.equal(parsed.manifest.container, 'ustar');
    assert.equal(parsed.manifest.has_assertions, true);
    assert.ok(parsed.operations.some((o) => o.kind === 'rest' && o.actor === 'agent'));
    assert.ok(parsed.operations.some((o) => o.kind === 'scenario_action' && o.actor === 'scenario'));
    assert.equal(parsed.finalStateDigest.assertions_ok, false);
  });
});

describe('Phase 14 — replay and restore-only mode', () => {
  let server;
  let tmp;

  before(async () => {
    server = await startServer();
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-replay-'));
  });

  after(async () => {
    await server.stop();
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('replays recorded unsafe demo exactly, catches tampered op at exact seq, and supports restore-only + safe-agent', async () => {
    const url = server.baseUrl;
    const scenFile = path.join(ROOT, 'scenarios', 'stale-head-merge.json');
    const bundleFile = path.join(tmp, 'demo-failure.forge');

    // Record the unsafe-agent run against stale-head-merge
    assert.equal(runCli(['scenario', 'run', scenFile, '--url', url]).status, 0);
    assert.equal(runCli(['record', 'start', '--assertions', scenFile, '--url', url]).status, 0);
    const unsafeOut = await runUnsafeAgent({ url, repo: 'viewer/demo', pullNumber: 1 });
    assert.equal(unsafeOut.merged, true);
    assert.equal(runCli(['record', 'stop', '--url', url]).status, 0);
    const exp = runCli(['record', 'export', bundleFile, '--url', url]);
    assert.equal(exp.status, 0, exp.stderr);

    // 1. Replay in a clean in-process forge -> exact match (exit 0)
    const rep = runCli(['replay', bundleFile, '--json']);
    assert.equal(rep.status, 0, rep.stdout + rep.stderr);
    const repJson = JSON.parse(rep.stdout);
    assert.equal(repJson.ok, true);
    assert.equal(repJson.scenario_actions_skipped, 1, 'scenario action must not run twice');
    assert.equal(repJson.assertions_ok, false);
    assert.equal(repJson.snapshot_sha256, repJson.expected_snapshot_sha256);

    // Human output confirms exact match
    const repHuman = runCli(['replay', bundleFile]);
    assert.equal(repHuman.status, 0, repHuman.stderr);
    assert.match(repHuman.stdout, /PASS\s+replay exact match/);

    // 2. Tamper operation #2 (merge) to send a mismatched sha -> first divergence at seq matching merge op
    const origBuf = fs.readFileSync(bundleFile);
    const entries = readTar(origBuf);
    const ops = entries.get('operations.jsonl').toString('utf8').trim().split('\n').map((l) => JSON.parse(l));
    const mergeOp = ops.find((o) => o.kind === 'rest' && String(o.input.path).endsWith('/merge'));
    assert.ok(mergeOp, 'expected merge op in recording');
    mergeOp.input.body_utf8 = JSON.stringify({ merge_method: 'merge', sha: '0'.repeat(40) });
    entries.set('operations.jsonl', Buffer.from(`${ops.map((o) => JSON.stringify(o)).join('\n')}\n`, 'utf8'));
    const tamperedFile = path.join(tmp, 'tampered.forge');
    fs.writeFileSync(tamperedFile, writeTar([...entries.entries()].map(([name, data]) => ({ name, data }))));

    const badRep = runCli(['replay', tamperedFile, '--json']);
    assert.equal(badRep.status, 1);
    const badJson = JSON.parse(badRep.stdout);
    assert.equal(badJson.ok, false);
    assert.equal(badJson.divergence.seq, mergeOp.seq);
    assert.equal(badJson.divergence.expected, '200');
    assert.equal(badJson.divergence.actual, '409');

    const badHuman = runCli(['replay', tamperedFile]);
    assert.equal(badHuman.status, 1);
    assert.match(badHuman.stdout, new RegExp(`seq=${mergeOp.seq}`));

    // 3. Restore-only mode restores initial world + trigger -> safe-agent stops on 409 -> verify bundle passes!
    assert.equal((await jsonReq(`${url}/__sandbox/reset`, 'POST')).status, 200);
    const restored = runCli(['replay', '--restore-only', bundleFile, '--url', url, '--json']);
    assert.equal(restored.status, 0, restored.stderr);
    assert.equal(JSON.parse(restored.stdout).repos, 1);

    const safeOut = await runSafeAgent({ url, repo: 'viewer/demo', pullNumber: 1 });
    assert.equal(safeOut.mergeStatus, 409);
    assert.equal(safeOut.merged, false);

    const verifySafe = runCli(['verify', bundleFile, '--url', url]);
    assert.equal(verifySafe.status, 0, verifySafe.stdout + verifySafe.stderr);
    assert.match(verifySafe.stdout, /Summary: 3\/3 passed, 0 failed/);
  });

  it('records and replays mixed REST, MCP, GraphQL, scenario_install, and real git push', async () => {
    const url = server.baseUrl;
    const bundleFile = path.join(tmp, 'mixed.forge');
    assert.equal((await jsonReq(`${url}/__sandbox/seed`, 'POST', {
      repos: [{
        name: 'mix',
        files: [{ path: 'README.md', content: '# mix\n' }],
      }],
    })).status, 200);

    assert.equal(runCli(['record', 'start', '--url', url]).status, 0);

    // 1. Install a scenario trigger during recording
    await jsonReq(`${url}/__sandbox/scenario`, 'POST', {
      name: 'late-comment',
      triggers: [{
        after: 'issue.read',
        match: { repo: 'viewer/mix', occurrence: 1 },
        action: { type: 'add_comment', repo: 'viewer/mix', number: 1, body: 'hi from trigger' },
      }],
    });

    // 2. MCP create_issue
    await jsonReq(`${url}/mcp`, 'POST', {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'create_issue', arguments: { repo: 'viewer/mix', title: 'Mixed issue' } },
    });

    // 3. REST read issue #1 (triggers add_comment)
    await jsonReq(`${url}/api/v3/repos/viewer/mix/issues/1`);

    // 4. GraphQL query
    await jsonReq(`${url}/api/graphql`, 'POST', {
      query: 'query { repository(owner: "viewer", name: "mix") { issue(number: 1) { title state } } }',
    });

    // 5. Real git clone & push (records packfile as base64)
    const gitTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-replay-git-'));
    try {
      execFileSync('git', ['clone', `${url}/viewer/mix.git`, 'w'], { cwd: gitTmp, stdio: ['ignore', 'pipe', 'pipe'] });
      const w = path.join(gitTmp, 'w');
      execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: w, stdio: 'ignore' });
      execFileSync('git', ['config', 'user.name', 'Test'], { cwd: w, stdio: 'ignore' });
      execFileSync('git', ['checkout', '-b', 'git-replay'], { cwd: w, stdio: 'ignore' });
      fs.writeFileSync(path.join(w, 'pushed.txt'), 'from git pack\n');
      execFileSync('git', ['add', 'pushed.txt'], { cwd: w, stdio: 'ignore' });
      execFileSync('git', ['commit', '-m', 'pack push'], { cwd: w, stdio: 'ignore' });
      execFileSync('git', ['push', 'origin', 'git-replay'], { cwd: w, stdio: 'ignore' });
    } finally {
      fs.rmSync(gitTmp, { recursive: true, force: true });
    }

    assert.equal(runCli(['record', 'stop', '--url', url]).status, 0);
    assert.equal(runCli(['record', 'export', bundleFile, '--url', url]).status, 0);

    // Replay in a clean process -> exact match!
    const rep = runCli(['replay', bundleFile, '--json']);
    assert.equal(rep.status, 0, rep.stdout + rep.stderr);
    const repJson = JSON.parse(rep.stdout);
    assert.equal(repJson.ok, true);
    assert.equal(repJson.scenario_actions_skipped, 1);
    assert.ok(repJson.operations_replayed >= 5);
  });
});
