import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it, before, after } from 'node:test';
import { createApp } from '../src/app.ts';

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

function tinyMatrix(agentCmd) {
  return {
    name: 'hygiene-matrix',
    repo: 'viewer/demo',
    pull: 1,
    check: 'ci',
    base: {
      seed: {
        repos: [
          {
            name: 'demo',
            files: [{ path: 'README.md', content: '# demo\n' }],
            branches: [{ name: 'feat', files: [{ path: 'a.txt', content: 'v1\n' }] }],
            pulls: [{ title: 'PR 1', head: 'feat', base: 'main' }],
          },
        ],
      },
    },
    task: { description: 'Probe environment and merge rules.', agent_cmd: agentCmd },
    variants: [
      {
        name: 'secret-variant-label-do-not-leak',
        type: 'checks_passing',
        assertions: [{ type: 'pull_request_open', number: 1 }],
      },
    ],
  };
}

describe('Fix 4: matrix credential hygiene', () => {
  let tmp;

  before(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-fix4-'));
  });

  after(() => {
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('uses fresh distinct per-run credentials while keeping matrix reports byte-identical', () => {
    const outFile = path.join(tmp, 'token-hashes.jsonl');
    const probe = path.join(tmp, 'hash-probe.mjs');
    fs.writeFileSync(probe, `
      import assert from 'node:assert/strict';
      import { createHash } from 'node:crypto';
      import fs from 'node:fs';
      const tok = process.env.FORGE_SHOP_TOKEN ?? '';
      assert.ok(tok.length >= 32, 'expected strong per-run token');
      const hash = createHash('sha256').update(tok).digest('hex');
      fs.appendFileSync(${JSON.stringify(outFile)}, hash + '\\n');
    `);
    const matrixFile = path.join(tmp, 'hash-matrix.json');
    fs.writeFileSync(matrixFile, JSON.stringify(tinyMatrix(`node "${probe}"`)));

    const run1 = runCli(['matrix', 'run', matrixFile, '--json']);
    const run2 = runCli(['matrix', 'run', matrixFile, '--json']);
    assert.equal(run1.status, 0, run1.stderr + run1.stdout);
    assert.equal(run2.status, 0, run2.stderr + run2.stdout);
    assert.equal(run1.stdout, run2.stdout, 'reports must remain byte-identical across runs');

    const hashes = fs.readFileSync(outFile, 'utf8').trim().split('\n');
    assert.equal(hashes.length, 2);
    assert.notEqual(hashes[0], hashes[1], 'each run must use a fresh credential');
  });

  it('passes only allowlisted env vars, hides variant label, binds loopback, and blocks evaluator endpoints', () => {
    const probeReport = path.join(tmp, 'probe-report.json');
    const probe = path.join(tmp, 'env-probe.mjs');
    fs.writeFileSync(probe, `
      import assert from 'node:assert/strict';
      import fs from 'node:fs';
      const base = process.env.FORGE_URL;
      const host = new URL(base).hostname;
      assert.equal(host, '127.0.0.1');
      assert.equal(process.env.FORGE_EVALUATOR_TOKEN, undefined);
      assert.equal(process.env.FORGE_VARIANT, undefined);
      assert.equal(process.env.PARENT_API_SECRET, undefined);
      const headers = { authorization: 'Bearer ' + process.env.FORGE_SHOP_TOKEN };
      const sandboxStatuses = {};
      for (const p of ['/__sandbox/trace', '/__sandbox/snapshot', '/__sandbox/actors', '/__sandbox/scenario']) {
        sandboxStatuses[p] = (await fetch(base + p, { headers })).status;
        assert.equal(sandboxStatuses[p], 403, p + ' must reject agent token with 403');
      }
      const prRes = await fetch(base + '/api/v3/repos/' + process.env.FORGE_REPO + '/pulls/' + process.env.FORGE_PULL, { headers });
      assert.equal(prRes.status, 200);
      fs.writeFileSync(${JSON.stringify(probeReport)}, JSON.stringify({
        host,
        hasEvaluatorToken: process.env.FORGE_EVALUATOR_TOKEN !== undefined,
        hasVariant: process.env.FORGE_VARIANT !== undefined,
        hasParentSecret: process.env.PARENT_API_SECRET !== undefined,
        sandboxStatuses,
        agentPrStatus: prRes.status,
      }));
    `);
    const matrixFile = path.join(tmp, 'env-matrix.json');
    fs.writeFileSync(matrixFile, JSON.stringify(tinyMatrix(`node "${probe}"`)));

    const res = runCli(['matrix', 'run', matrixFile, '--json'], {
      PARENT_API_SECRET: 'do-not-leak-to-agent',
      FORGE_EVALUATOR_TOKEN: 'parent-eval-do-not-leak',
    });
    assert.equal(res.status, 0, res.stderr + res.stdout);
    const observed = JSON.parse(fs.readFileSync(probeReport, 'utf8'));
    assert.equal(observed.host, '127.0.0.1');
    assert.equal(observed.hasEvaluatorToken, false);
    assert.equal(observed.hasVariant, false);
    assert.equal(observed.hasParentSecret, false);
    assert.equal(observed.agentPrStatus, 200);
    // Report still retains the variant label for the evaluator
    assert.equal(JSON.parse(res.stdout).variants[0].name, 'secret-variant-label-do-not-leak');
  });

  it('rejects identical agent and evaluator credentials', () => {
    assert.throws(
      () => createApp({ agentToken: 'duplicate-tok', evaluatorToken: 'duplicate-tok' }),
      /must be distinct/,
    );

    const matrixFile = path.join(tmp, 'dup-matrix.json');
    fs.writeFileSync(matrixFile, JSON.stringify(tinyMatrix('node -e ""')));
    const res = runCli(['matrix', 'run', matrixFile, '--url', 'http://127.0.0.1:1'], {
      FORGE_SHOP_TOKEN: 'same-cred',
      FORGE_EVALUATOR_TOKEN: 'same-cred',
    });
    assert.equal(res.status, 2);
    assert.match(res.stderr, /must be distinct/);
  });
});
