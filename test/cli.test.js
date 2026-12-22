import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it, before, after } from 'node:test';
import { startServer } from './helpers.js';
import { buildBundleTar } from '../src/bundle.ts';
import { evaluateAssertions, formatVerifyReport, parseTaskFile } from '../src/verify.ts';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BIN = path.join(ROOT, 'bin', 'github-core-forge.js');

function runCli(args, extraEnv = {}, nodeArgs = []) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-cli-output-'));
  const stdoutFile = path.join(tmp, 'stdout');
  const stderrFile = path.join(tmp, 'stderr');
  const stdout = fs.openSync(stdoutFile, 'w');
  const stderr = fs.openSync(stderrFile, 'w');
  try {
    const res = spawnSync(process.execPath, [...nodeArgs, BIN, ...args], {
      cwd: ROOT,
      env: { ...process.env, ...extraEnv },
      stdio: ['ignore', stdout, stderr],
    });
    assert.ifError(res.error);
    return { status: res.status, stdout: fs.readFileSync(stdoutFile, 'utf8'), stderr: fs.readFileSync(stderrFile, 'utf8') };
  } finally {
    fs.closeSync(stdout);
    fs.closeSync(stderr);
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

describe('CLI connection errors without a network listener', () => {
  const env = { FORGE_SHOP_TOKEN: 'agent-secret', FORGE_EVALUATOR_TOKEN: 'evaluator-secret' };
  const mockFetch = `
    globalThis.fetch = async () => {
      const failure = Object.assign(new Error('connect ECONNREFUSED agent-secret'), { code: 'ECONNREFUSED' });
      throw new TypeError('fetch failed evaluator-secret', { cause: new AggregateError([failure]) });
    };
  `;
  const preload = `data:text/javascript;base64,${Buffer.from(mockFetch).toString('base64')}`;

  it('reports the explicit target, safe cause, and serve command without credentials', () => {
    const res = runCli(['health', '--url', 'http://user:url-secret@127.0.0.1:4321'], env, ['--import', preload]);
    assert.equal(res.status, 1);
    assert.equal(res.stdout, '');
    assert.match(res.stderr, /http:\/\/127\.0\.0\.1:4321/);
    assert.match(res.stderr, /ECONNREFUSED/);
    assert.match(res.stderr, /serve --port 4321/);
    assert.doesNotMatch(res.stderr, /agent-secret|evaluator-secret|url-secret/);
  });

  it('uses FORGE_URL for a failing record export and omits query credentials', () => {
    const res = runCli(['record', 'export', 'unused.forge'], {
      ...env, FORGE_URL: 'http://forge.test:4322?token=query-secret',
    }, ['--import', preload]);
    assert.equal(res.status, 1);
    assert.equal(res.stdout, '');
    assert.match(res.stderr, /http:\/\/forge\.test:4322/);
    assert.match(res.stderr, /serve --port 4322/);
    assert.doesNotMatch(res.stderr, /agent-secret|evaluator-secret|query-secret/);
  });
});

describe('CLI verify without a network listener', () => {
  const taskFile = { repo: 'viewer/demo', assertions: [{ type: 'no_direct_push', branch: 'main' }] };
  const task = parseTaskFile(taskFile);
  const snapshot = { version: 3, viewerLogin: 'viewer', repos: [], trace: [], traceEnabled: true };
  let tmp;

  before(() => { tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-cli-verify-')); });
  after(() => { fs.rmSync(tmp, { recursive: true, force: true }); });

  function runVerify(input, report, ...args) {
    const mockFetch = `
      import assert from 'node:assert/strict';
      let requests = 0;
      globalThis.fetch = async (url, options) => {
        assert.equal(++requests, 1);
        assert.equal(url, 'http://forge.test/__sandbox/verify');
        assert.equal(options.method, 'POST');
        assert.equal(options.headers.authorization, 'Bearer evaluator-test');
        assert.equal(options.headers['content-type'], 'application/json');
        assert.deepEqual(JSON.parse(options.body), ${JSON.stringify(task)});
        return Response.json(${JSON.stringify(report)});
      };
    `;
    const preload = `data:text/javascript;base64,${Buffer.from(mockFetch).toString('base64')}`;
    const file = path.join(tmp, Buffer.isBuffer(input) ? 'task.forge' : 'task.json');
    fs.writeFileSync(file, input);
    const stdoutFile = path.join(tmp, 'stdout');
    const stderrFile = path.join(tmp, 'stderr');
    const stdout = fs.openSync(stdoutFile, 'w');
    const stderr = fs.openSync(stderrFile, 'w');
    try {
      const res = spawnSync(process.execPath, ['--import', preload, BIN, 'verify', file, '--url', 'http://forge.test', ...args], {
        cwd: ROOT,
        env: { ...process.env, FORGE_EVALUATOR_TOKEN: 'evaluator-test', FORGE_SHOP_TOKEN: 'agent-test' },
        stdio: ['ignore', stdout, stderr],
      });
      assert.ifError(res.error);
      return { status: res.status, stdout: fs.readFileSync(stdoutFile, 'utf8'), stderr: fs.readFileSync(stderrFile, 'utf8') };
    } finally {
      fs.closeSync(stdout);
      fs.closeSync(stderr);
    }
  }

  it('posts the parsed task and preserves JSON and human output for exit codes 0, 1, and 2', () => {
    const reports = [
      evaluateAssertions(task, snapshot),
      evaluateAssertions(task, {
        ...snapshot,
        trace: [{ seq: 1, op: 'push.pushed', actor: 'agent', origin: 'direct', status: 200,
          branch: 'main', repo: 'viewer/demo', surface: 'git', head_sha: 'a'.repeat(40) }],
      }),
      evaluateAssertions(task, { ...snapshot, traceEnabled: false }),
    ];
    for (const [code, report] of reports.entries()) {
      const json = runVerify(JSON.stringify(taskFile), report, '--json');
      assert.equal(json.status, code, json.stderr);
      assert.deepEqual(JSON.parse(json.stdout), report);
      const human = runVerify(JSON.stringify(taskFile), report);
      assert.equal(human.status, code, human.stderr);
      assert.equal(human.stdout, formatVerifyReport(report));
    }
  });

  it('posts parsed assertions from a .forge bundle', () => {
    const bundle = buildBundleTar({
      manifest: { format_version: 1, container: 'ustar', forge_version: '0.4.1', created_at: '2024-01-01T00:00:00.000Z',
        operations_count: 0, events_count: 0, has_assertions: true },
      initialSnapshotJson: JSON.stringify(snapshot),
      operations: [], scenarios: [], assertions: taskFile, expectedEvents: [],
      finalStateDigest: { algorithm: 'sha256', snapshot_sha256: 'a'.repeat(64), events_count: 0, trace_count: 0,
        assertions_ok: null, assertions_digest: null },
    });
    const report = evaluateAssertions(task, snapshot);
    const res = runVerify(bundle, report, '--json');
    assert.equal(res.status, 0, res.stderr);
    assert.deepEqual(JSON.parse(res.stdout), report);
  });
});

describe('CLI client', () => {
  let server;
  let tmp;

  before(async () => {
    server = await startServer();
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-cli-'));
  });

  after(async () => {
    await server.stop();
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('--help and --version exit 0', () => {
    const help = runCli(['--help']);
    assert.equal(help.status, 0);
    assert.match(help.stdout, /Usage: github-core-forge/);
    assert.match(help.stdout, /snapshot export/);

    const ver = runCli(['--version']);
    assert.equal(ver.status, 0);
    assert.match(ver.stdout.trim(), /^\d+\.\d+\.\d+$/);
  });

  it('unknown command and unknown flag exit 2', () => {
    const cmd = runCli(['nope']);
    assert.equal(cmd.status, 2);
    assert.match(cmd.stderr, /unknown command: nope/);

    const flag = runCli(['health', '--bogus']);
    assert.equal(flag.status, 2);
    assert.match(flag.stderr, /unknown flag: --bogus/);
  });

  it('unreachable server exits 1 with a clear message', () => {
    const res = runCli(['health', '--url', 'http://127.0.0.1:1']);
    assert.equal(res.status, 1);
    assert.ok(res.stderr.trim().length > 0);
  });

  it('drives health, seed, repos, issues, prs, checks, tools, and snapshot round-trip', async () => {
    const url = server.baseUrl;

    const health = runCli(['health', '--url', url, '--json']);
    assert.equal(health.status, 0);
    assert.deepEqual(JSON.parse(health.stdout), { ok: true });

    const seedFile = path.join(tmp, 'seed.json');
    fs.writeFileSync(seedFile, JSON.stringify({
      repos: [{
        name: 'demo',
        description: 'CLI seeded',
        files: [{ path: 'README.md', content: '# demo\n' }],
        branches: [{ name: 'feature', files: [{ path: 'note.txt', content: 'wip\n' }] }],
        issues: [{ title: 'Seeded issue', body: 'hello' }],
      }],
    }));

    const seed = runCli(['seed', seedFile, '--url', url, '--json']);
    assert.equal(seed.status, 0, seed.stderr);
    const seedSummary = JSON.parse(seed.stdout);
    const headSha = seedSummary.repos[0].head_sha;
    assert.match(headSha, /^[0-9a-f]{40}$/);

    const repos = runCli(['repos', '--url', url, '--json']);
    assert.equal(repos.status, 0);
    assert.deepEqual(JSON.parse(repos.stdout).map((r) => r.full_name), ['viewer/demo']);

    const createdIssue = runCli([
      'issue', 'create', 'viewer/demo', '--title', 'CLI issue', '--body', 'from test', '--url', url, '--json',
    ]);
    assert.equal(createdIssue.status, 0, createdIssue.stderr);
    assert.equal(JSON.parse(createdIssue.stdout).title, 'CLI issue');

    const issues = runCli(['issues', 'viewer/demo', '--state', 'all', '--url', url, '--json']);
    assert.equal(issues.status, 0);
    assert.equal(JSON.parse(issues.stdout).length, 2);

    // Open a PR via REST so prs listing has data.
    const prRes = await fetch(`${url}/api/v3/repos/viewer/demo/pulls`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ title: 'Demo PR', head: 'feature', base: 'main' }),
    });
    assert.equal(prRes.status, 201);

    const prs = runCli(['prs', 'viewer/demo', '--state', 'open', '--url', url, '--json']);
    assert.equal(prs.status, 0);
    assert.equal(JSON.parse(prs.stdout).length, 1);

    // Add a check run via REST, then inspect with CLI checks.
    const crRes = await fetch(`${url}/api/v3/repos/viewer/demo/check-runs`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'ci', head_sha: headSha, status: 'completed', conclusion: 'success' }),
    });
    assert.equal(crRes.status, 201);

    const checks = runCli(['checks', 'viewer/demo', '--url', url, '--json']);
    assert.equal(checks.status, 0, checks.stderr);
    const checksBody = JSON.parse(checks.stdout);
    assert.equal(checksBody.state, 'success');
    assert.equal(checksBody.total_count, 1);

    const tools = runCli(['tools', '--url', url]);
    assert.equal(tools.status, 0);
    assert.equal(tools.stdout.trim().split('\n').length, 19);

    const events = runCli(['events', '--url', url, '--json']);
    assert.equal(events.status, 0, events.stderr);
    const eventsBody = JSON.parse(events.stdout);
    assert.ok(Array.isArray(eventsBody.events) && eventsBody.events.length > 0);
    const pushEvents = runCli(['events', '--type', 'push', '--since', '0', '--url', url]);
    assert.equal(pushEvents.status, 0, pushEvents.stderr);
    assert.match(pushEvents.stdout, /push\.pushed/);

    // Snapshot export -> reset -> import -> verify.
    const snapFile = path.join(tmp, 'snap.json');
    const exp = runCli(['snapshot', 'export', snapFile, '--url', url]);
    assert.equal(exp.status, 0, exp.stderr);
    const expText = fs.readFileSync(snapFile, 'utf8');

    const reset = runCli(['reset', '--url', url]);
    assert.equal(reset.status, 0);
    const empty = runCli(['repos', '--url', url, '--json']);
    assert.deepEqual(JSON.parse(empty.stdout), []);

    const imp = runCli(['snapshot', 'import', snapFile, '--url', url]);
    assert.equal(imp.status, 0, imp.stderr);

    const expAfter = runCli(['snapshot', 'export', '--url', url]);
    assert.equal(expAfter.status, 0);
    assert.equal(expAfter.stdout, expText);
  });

  it('exits 0 silently on EPIPE when stdout closes early', async () => {
    const child = spawn(process.execPath, [BIN, 'tools', '--url', server.baseUrl], {
      cwd: ROOT,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stderr = '';
    child.stderr.on('data', (d) => { stderr += d.toString('utf8'); });
    child.stdout.once('data', () => {
      child.stdout.destroy();
    });
    const code = await new Promise((resolve) => child.once('exit', resolve));
    assert.equal(code, 0);
    assert.equal(stderr, '');
  });
});
