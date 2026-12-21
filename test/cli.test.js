import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it, before, after } from 'node:test';
import { startServer } from './helpers.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BIN = path.join(ROOT, 'bin', 'github-core-forge.js');

function runCli(args, extraEnv = {}) {
  const res = spawnSync(process.execPath, [BIN, ...args], {
    cwd: ROOT,
    env: { ...process.env, ...extraEnv },
    encoding: 'utf8',
  });
  return { status: res.status, stdout: res.stdout, stderr: res.stderr };
}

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
    assert.equal(tools.stdout.trim().split('\n').length, 16);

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
