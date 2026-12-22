// Run from a checkout with: node bench/run.mjs
// Each workload runs sequentially. Failed workloads are reported and the
// remaining measurements continue; the runner exits nonzero if any failed.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { closeSync, mkdtempSync, openSync, readFileSync, rmSync } from 'node:fs';
import { arch, cpus, platform, release, totalmem } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { startServer } from '../test/helpers.js';

const root = fileURLToPath(new URL('../', import.meta.url));
process.chdir(root);
// Use default forge configuration and keep fixture files off tmpfs.
for (const key of Object.keys(process.env)) {
  if (key.startsWith('FORGE_') || key === 'PORT') delete process.env[key];
}
const temp = mkdtempSync(join(root, 'bench', '.run-'));
const env = { ...process.env, TMPDIR: temp };
const cli = 'bin/github-core-forge.js';
const MiB = 1024 * 1024;
const round = (ms) => Number(ms.toFixed(2));

function report(label, data) {
  console.log(JSON.stringify({ label, ...data }));
}

function command(label, executable, args, jsonLines = false) {
  const stdoutPath = join(temp, 'stdout');
  const stderrPath = join(temp, 'stderr');
  const stdout = openSync(stdoutPath, 'w');
  const stderr = openSync(stderrPath, 'w');
  const start = performance.now();
  let result;
  try {
    result = spawnSync(executable, args, {
      env, stdio: ['ignore', stdout, stderr], timeout: 300_000,
    });
  } finally {
    closeSync(stdout);
    closeSync(stderr);
  }
  const wallMs = round(performance.now() - start);
  const output = readFileSync(stdoutPath, 'utf8');
  const errors = readFileSync(stderrPath, 'utf8');
  const ok = result.status === 0 && !result.error;
  if (!ok) process.exitCode = 1;
  report(label, {
    wallMs, ok, exitCode: result.status, signal: result.signal,
    ...(jsonLines && ok ? { results: output.trim().split('\n').map(JSON.parse) } : {
      summary: output.trim().split('\n').slice(-15).join('\n'),
      counts: output.split('\n').filter((line) => /^(?:ℹ |# )(?:tests|suites|pass|fail|cancelled|skipped|todo|duration_ms)\b/.test(line)),
      ...(ok ? {} : { error: result.error?.message ?? errors.trim(),
        listenerFailure: output.split('\n').find((line) => line.includes('listen EPERM')) }),
    }),
  });
}

async function coldBoot() {
  const start = performance.now();
  let server;
  try {
    server = await startServer();
    const health = await fetch(`${server.baseUrl}/healthz`, { signal: AbortSignal.timeout(10_000) });
    assert.equal(health.status, 200);
    assert.deepEqual(await health.json(), { ok: true });
    report('cold boot', { ok: true, wallMs: round(performance.now() - start) });
  } catch (error) {
    process.exitCode = 1;
    report('cold boot', { ok: false, wallMs: round(performance.now() - start), error: error.message });
  } finally {
    await server?.stop();
  }
}

// Same request-handler technique as test/verify-evidence.test.js. This
// measures the endpoint including JSON parsing/serialization, without TCP.
async function verifyBlob() {
  const { createApp } = await import('../src/app.ts');
  const server = createApp({ agentToken: '', evaluatorToken: '' });
  function request(url, method, body) {
    return new Promise((resolve) => {
      const req = Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body))]);
      Object.assign(req, { url, method, headers: {} });
      const res = {
        statusCode: 200,
        headersSent: false,
        writeHead(status) {
          this.statusCode = status;
          this.headersSent = true;
        },
        end(text) {
          resolve({ status: this.statusCode, body: JSON.parse(text) });
        },
      };
      server.emit('request', req, res);
    });
  }
  const scenario = JSON.parse(readFileSync('scenarios/stale-head-merge.json', 'utf8'));
  scenario.seed.repos.push({ name: 'unrelated', files: [{ path: 'large.txt', content: 'x'.repeat(4 * MiB) }] });
  assert.equal((await request('/__sandbox/seed', 'POST', scenario.seed)).status, 200);
  const pullPath = '/api/v3/repos/viewer/demo/pulls/1';
  const pull = await request(pullPath, 'GET');
  assert.equal(pull.status, 200);
  assert.equal((await request(`${pullPath}/merge`, 'PUT', {
    merge_method: 'merge', sha: pull.body.head.sha,
  })).status, 200);
  const task = { repo: scenario.repo, assertions: [
    ...scenario.assertions,
    { type: 'pull_request_merged', number: 1 },
  ] };
  const verify = () => request('/__sandbox/verify', 'POST', task);
  const expected = await verify();
  assert.equal(expected.status, 200);
  assert.equal(expected.body.passed, task.assertions.length);
  assert.equal(expected.body.ok, true);
  const samplesMs = [];
  for (let i = 0; i < 5; i += 1) {
    const start = performance.now();
    const result = await verify();
    samplesMs.push(performance.now() - start);
    assert.deepEqual(result, expected);
  }
  samplesMs.sort((a, b) => a - b);
  report('verify 4 MiB blob', { ok: true, medianMs: round(samplesMs[2]), samplesMs: samplesMs.map(round), passed: expected.body.passed });
}

try {
  report('machine', {
    date: new Date().toISOString(), platform: platform(), release: release(), arch: arch(),
    cpu: cpus()[0].model, logicalCpus: cpus().length, ramMiB: Math.round(totalmem() / MiB),
    node: process.version, git: spawnSync('git', ['--version'], { encoding: 'utf8' }).stdout.trim(),
    revision: spawnSync('git', ['rev-parse', '--short', 'HEAD'], { encoding: 'utf8' }).stdout.trim(),
  });
  await coldBoot();
  command('demo', process.execPath, [cli, 'demo']);
  command('matrix run', process.execPath, [cli, 'matrix', 'run', 'scenarios/merge-policy-matrix.json', '--agent-cmd', 'node examples/safe-agent.ts']);
  try {
    await verifyBlob();
  } catch (error) {
    process.exitCode = 1;
    report('verify 4 MiB blob', { ok: false, error: error.message });
  }
  command('changed paths', process.execPath, ['scripts/bench-changed-paths.mjs'], true);
  command('snapshot', process.execPath, ['--expose-gc', 'scripts/bench-snapshot.mjs', '100', '1', '1'], true);
  command('trace', process.execPath, ['scripts/bench-trace.mjs', '1000000'], true);
  command('test suite', 'npm', ['test']);
} finally {
  rmSync(temp, { recursive: true, force: true });
}
