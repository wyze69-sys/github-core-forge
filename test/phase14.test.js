import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it, before, after } from 'node:test';
import { startServer } from './helpers.js';
import { readTar, parseBundleTar, writeTar } from '../bundle.ts';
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
