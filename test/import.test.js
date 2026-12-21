import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { describe, it, before, after } from 'node:test';
import { startServer } from './helpers.js';
import { importGitHubIssues } from '../importer.ts';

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

function git(args, cwd) {
  const res = spawnSync('git', ['-c', 'core.autocrlf=false', ...args], {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Fixture Author',
      GIT_AUTHOR_EMAIL: 'author@example.invalid',
      GIT_COMMITTER_NAME: 'Fixture Author',
      GIT_COMMITTER_EMAIL: 'author@example.invalid',
    },
  });
  assert.equal(res.status, 0, `git ${args.join(' ')} failed:\nstdout: ${res.stdout}\nstderr: ${res.stderr}`);
  return res.stdout;
}

describe('repo import', () => {
  let server;
  let tmp;
  let bareRepoDir;
  let bareRepoUrl;

  before(async () => {
    server = await startServer();
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-import-test-'));

    // Build a local bare-repo fixture: 2 commits on main, a feature branch, and an annotated tag.
    const work = path.join(tmp, 'work');
    bareRepoDir = path.join(tmp, 'fixture.git');
    fs.mkdirSync(work);
    git(['init', '-b', 'main'], work);
    fs.writeFileSync(path.join(work, 'README.md'), '# Fixture\n');
    git(['add', 'README.md'], work);
    git(['commit', '-m', 'initial commit'], work);

    fs.writeFileSync(path.join(work, 'app.txt'), 'v1\n');
    git(['add', 'app.txt'], work);
    git(['commit', '-m', 'add app'], work);
    git(['tag', '-a', 'v1.0.0', '-m', 'Release v1.0.0'], work);

    git(['checkout', '-b', 'feature'], work);
    fs.writeFileSync(path.join(work, 'feature.txt'), 'feature branch\n');
    git(['add', 'feature.txt'], work);
    git(['commit', '-m', 'add feature'], work);
    git(['checkout', 'main'], work);

    git(['clone', '--bare', work, bareRepoDir], tmp);
    bareRepoUrl = pathToFileURL(bareRepoDir).href;
  });

  after(async () => {
    await server.stop();
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('imports a local bare repo with branches, tags, contents, clone-back, events, and snapshot round-trip', async () => {
    const url = server.baseUrl;
    const imp = runCli(['import', bareRepoUrl, '--name', 'imported-demo', '--url', url, '--json']);
    assert.equal(imp.status, 0, imp.stderr);
    const summary = JSON.parse(imp.stdout);
    assert.equal(summary.ok, true);
    assert.equal(summary.repo, 'viewer/imported-demo');
    assert.equal(summary.default_branch, 'main');
    assert.deepEqual(summary.branches, ['feature', 'main']);
    assert.deepEqual(summary.tags, ['v1.0.0']);
    assert.ok(summary.mirror_bytes > 0);

    // Branches visible via REST.
    const branchesRes = await fetch(`${url}/api/v3/repos/viewer/imported-demo/branches`);
    assert.equal(branchesRes.status, 200);
    const branches = await branchesRes.json();
    assert.deepEqual(branches.map((b) => b.name), ['feature', 'main']);

    // Tag and branches visible via git ls-remote.
    const lsRemote = git(['ls-remote', `${url}/viewer/imported-demo.git`], tmp);
    assert.match(lsRemote, /refs\/heads\/main/);
    assert.match(lsRemote, /refs\/heads\/feature/);
    assert.match(lsRemote, /refs\/tags\/v1\.0\.0/);

    // File contents match on both branches via REST contents API.
    const readmeRes = await fetch(`${url}/api/v3/repos/viewer/imported-demo/contents/README.md?ref=main`);
    assert.equal(readmeRes.status, 200);
    const readmeJson = await readmeRes.json();
    assert.equal(Buffer.from(readmeJson.content, 'base64').toString('utf8'), '# Fixture\n');

    const featRes = await fetch(`${url}/api/v3/repos/viewer/imported-demo/contents/feature.txt?ref=feature`);
    assert.equal(featRes.status, 200);
    const featJson = await featRes.json();
    assert.equal(Buffer.from(featJson.content, 'base64').toString('utf8'), 'feature branch\n');

    // Clone back from the forge works and matches fixture content.
    const cloneBack = path.join(tmp, 'clone-back');
    git(['clone', `${url}/viewer/imported-demo.git`, cloneBack], tmp);
    assert.equal(fs.readFileSync(path.join(cloneBack, 'README.md'), 'utf8'), '# Fixture\n');
    assert.equal(fs.readFileSync(path.join(cloneBack, 'app.txt'), 'utf8'), 'v1\n');
    git(['checkout', 'feature'], cloneBack);
    assert.equal(fs.readFileSync(path.join(cloneBack, 'feature.txt'), 'utf8'), 'feature branch\n');
    const cloneTags = git(['tag'], cloneBack);
    assert.match(cloneTags, /v1\.0\.0/);

    // Events log shows repository.created, create.branch, and push.pushed.
    const eventsRes = await fetch(`${url}/__sandbox/events`);
    assert.equal(eventsRes.status, 200);
    const { events } = await eventsRes.json();
    assert.ok(events.some((e) => e.type === 'repository' && e.action === 'created' && e.repo === 'viewer/imported-demo'));
    assert.ok(events.some((e) => e.type === 'create' && e.action === 'branch' && e.payload.ref === 'feature'));
    assert.ok(events.some((e) => e.type === 'push' && e.action === 'pushed' && e.payload.ref === 'refs/tags/v1.0.0'));

    // Snapshot export -> reset -> import -> export is byte-identical.
    const snap1 = await (await fetch(`${url}/__sandbox/snapshot`)).text();
    const resetRes = await fetch(`${url}/__sandbox/reset`, { method: 'POST' });
    assert.equal(resetRes.status, 200);
    const importRes = await fetch(`${url}/__sandbox/snapshot`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: snap1,
    });
    assert.equal(importRes.status, 200);
    const snap2 = await (await fetch(`${url}/__sandbox/snapshot`)).text();
    assert.equal(snap2, snap1);
  });

  it('maps paginated GitHub issues, closed issues, PRs, comments, and skips missing-branch PRs', async () => {
    const url = server.baseUrl;
    const seenGitHubAuth = [];
    const seenForgeAuth = [];

    const page1 = [
      {
        number: 1,
        title: 'Bug report',
        body: 'Something broke',
        state: 'open',
        labels: [{ name: 'bug', color: 'd73a4a', description: 'Something is broken' }],
        comments: 1,
      },
      {
        number: 2,
        title: 'Old issue',
        body: 'Already resolved',
        state: 'closed',
        labels: [],
        comments: 0,
      },
    ];
    const page2 = [
      {
        number: 3,
        title: 'Add feature',
        body: 'Open PR body',
        state: 'open',
        comments: 1,
        pull_request: { url: 'https://api.github.com/repos/acme/demo/pulls/3' },
      },
      {
        number: 4,
        title: 'Closed PR',
        body: 'Not merged',
        state: 'closed',
        comments: 0,
        pull_request: { url: 'https://api.github.com/repos/acme/demo/pulls/4' },
      },
      {
        number: 5,
        title: 'Ghost branch PR',
        body: 'Branch deleted upstream',
        state: 'closed',
        comments: 0,
        pull_request: { url: 'https://api.github.com/repos/acme/demo/pulls/5' },
      },
    ];
    const pulls = [
      { number: 3, head: { ref: 'feature' }, base: { ref: 'main' }, state: 'open', merged_at: null },
      { number: 4, head: { ref: 'feature' }, base: { ref: 'main' }, state: 'closed', merged_at: null },
      { number: 5, head: { ref: 'deleted-branch' }, base: { ref: 'main' }, state: 'closed', merged_at: null },
    ];
    const comments = [
      { issue_url: 'https://api.github.com/repos/acme/demo/issues/1', body: 'First comment on #1' },
      { issue_url: 'https://api.github.com/repos/acme/demo/issues/3', body: 'Review note on PR #3' },
    ];

    const page2Url = 'https://api.github.com/repos/acme/demo/issues?state=all&per_page=100&sort=created&direction=asc&page=2';
    const mockFetch = async (input, init = {}) => {
      const target = String(input);
      const headers = new Headers(init.headers);
      if (target.startsWith('https://api.github.com/')) {
        seenGitHubAuth.push(headers.get('authorization'));
        if (target.includes('/issues?') && !target.includes('page=2')) {
          return new Response(JSON.stringify(page1), {
            status: 200,
            headers: { 'content-type': 'application/json', link: `<${page2Url}>; rel="next"` },
          });
        }
        if (target === page2Url) {
          return new Response(JSON.stringify(page2), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        }
        if (target.includes('/pulls?')) {
          return new Response(JSON.stringify(pulls), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        }
        if (target.includes('/issues/comments?')) {
          return new Response(JSON.stringify(comments), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        }
        return new Response('Not found', { status: 404 });
      }
      // Forward forge calls to the live local test server, recording auth headers.
      seenForgeAuth.push(headers.get('authorization'));
      return fetch(input, init);
    };

    const result = await importGitHubIssues({
      owner: 'acme',
      repo: 'demo',
      forgeUrl: url,
      forgeOwner: 'viewer',
      forgeRepo: 'imported-demo',
      forgeBranches: new Set(['main', 'feature']),
      githubToken: 'ghp_test_token',
      forgeToken: 'forge_secret',
      fetchFn: mockFetch,
    });

    assert.equal(result.imported, 2);
    assert.equal(result.prs_imported, 2);
    assert.equal(result.prs_skipped, 1);
    assert.equal(result.comments_imported, 2);
    assert.equal(result.labels_created, 1);
    assert.equal(result.warnings.length, 1);
    assert.match(result.warnings[0], /skipped PR #5.*deleted-branch/);

    // Token isolation: GITHUB_TOKEN goes only to api.github.com; forgeToken goes only to the forge.
    assert.ok(seenGitHubAuth.length > 0 && seenGitHubAuth.every((h) => h === 'Bearer ghp_test_token'));
    assert.ok(seenForgeAuth.length > 0 && seenForgeAuth.every((h) => h === 'Bearer forge_secret'));

    // Verify labels, issues, PRs, and comments inside the forge.
    const labels = await (await fetch(`${url}/api/v3/repos/viewer/imported-demo/labels`)).json();
    assert.equal(labels.length, 1);
    assert.equal(labels[0].name, 'bug');
    assert.equal(labels[0].color, 'd73a4a');

    const issues = await (await fetch(`${url}/api/v3/repos/viewer/imported-demo/issues?state=all&direction=asc`)).json();
    assert.equal(issues.length, 2);
    assert.equal(issues[0].number, 1);
    assert.equal(issues[0].title, 'Bug report');
    assert.equal(issues[0].state, 'open');
    assert.equal(issues[0].labels[0].name, 'bug');
    assert.equal(issues[1].number, 2);
    assert.equal(issues[1].title, 'Old issue');
    assert.equal(issues[1].state, 'closed');

    const issue1Comments = await (await fetch(`${url}/api/v3/repos/viewer/imported-demo/issues/1/comments`)).json();
    assert.deepEqual(issue1Comments.map((c) => c.body), ['First comment on #1\n\n---\nOriginally by @unknown on unknown-date']);

    const prs = await (await fetch(`${url}/api/v3/repos/viewer/imported-demo/pulls?state=all`)).json();
    assert.equal(prs.length, 2);
    const prOpen = prs.find((p) => p.title === 'Add feature');
    const prClosed = prs.find((p) => p.title === 'Closed PR');
    assert.equal(prOpen.state, 'open');
    assert.equal(prClosed.state, 'closed');

    const prComments = await (await fetch(`${url}/api/v3/repos/viewer/imported-demo/issues/${prOpen.number}/comments`)).json();
    assert.deepEqual(prComments.map((c) => c.body), ['Review note on PR #3\n\n---\nOriginally by @unknown on unknown-date']);
  });

  it('handles existing target, unreachable source, oversized import, and usage errors cleanly', async () => {
    const url = server.baseUrl;

    // Existing target repo name.
    const dup = runCli(['import', bareRepoUrl, '--name', 'imported-demo', '--url', url]);
    assert.equal(dup.status, 1);
    assert.match(dup.stderr, /already exists/);
    assert.match(dup.stderr, /--name/);

    // Unreachable source leaves no repo behind.
    const missingPath = path.join(tmp, 'does-not-exist.git');
    const bad = runCli(['import', pathToFileURL(missingPath).href, '--name', 'should-not-exist', '--url', url]);
    assert.equal(bad.status, 1);
    assert.ok(bad.stderr.trim().length > 0);
    assert.equal((await fetch(`${url}/api/v3/repos/viewer/should-not-exist`)).status, 404);

    // Oversized import rejected before creating the repo.
    const big = runCli(['import', bareRepoUrl, '--name', 'too-big', '--max-size', '100B', '--url', url]);
    assert.equal(big.status, 1);
    assert.match(big.stderr, /exceeds limit/);
    assert.equal((await fetch(`${url}/api/v3/repos/viewer/too-big`)).status, 404);

    // Usage errors exit 2.
    assert.equal(runCli(['import']).status, 2);
    assert.equal(runCli(['import', bareRepoUrl, '--issues']).status, 2);
    assert.equal(runCli(['import', bareRepoUrl, '--depth', '0']).status, 2);
    assert.equal(runCli(['import', bareRepoUrl, '--max-size', 'abc']).status, 2);
  });
});
