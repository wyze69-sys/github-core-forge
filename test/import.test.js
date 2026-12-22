import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { gzipSync } from 'node:zlib';
import { describe, it, before, after } from 'node:test';
import { startServer } from './helpers.js';
import { importGitHubIssues, importRepo } from '../src/importer.ts';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BIN = path.join(ROOT, 'bin', 'github-core-forge.js');
const FIXTURES = path.join(ROOT, 'test', 'fixtures');

function loadFixture(name) {
  return JSON.parse(fs.readFileSync(path.join(FIXTURES, name), 'utf8'));
}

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

function buildTarGz(entries) {
  const blocks = [];
  for (const entry of entries) {
    const content = Buffer.from(entry.content, 'utf8');
    const header = Buffer.alloc(512, 0);
    header.write(entry.name, 0, Math.min(100, Buffer.byteLength(entry.name)), 'utf8');
    header.write('0000644\0', 100, 8, 'ascii');
    header.write('0000000\0', 108, 8, 'ascii');
    header.write('0000000\0', 116, 8, 'ascii');
    header.write(`${content.length.toString(8).padStart(11, '0')}\0`, 124, 12, 'ascii');
    header.write('00000000000\0', 136, 12, 'ascii');
    header.fill(0x20, 148, 156);
    header.write('0', 156, 1, 'ascii');
    header.write('ustar\0', 257, 6, 'ascii');
    header.write('00', 263, 2, 'ascii');
    let checksum = 0;
    for (let i = 0; i < 512; i += 1) checksum += header[i];
    header.write(`${checksum.toString(8).padStart(6, '0')}\0 `, 148, 8, 'ascii');
    blocks.push(header);
    if (content.length > 0) {
      blocks.push(content);
      const rem = content.length % 512;
      if (rem !== 0) blocks.push(Buffer.alloc(512 - rem, 0));
    }
  }
  blocks.push(Buffer.alloc(1024, 0));
  return gzipSync(Buffer.concat(blocks));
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

  it('maps recorded GitHub fixtures with provenance footers, reused labels, API headers, and missing-branch PR warning', async () => {
    const url = server.baseUrl;
    const page1 = loadFixture('github-issues-page1.json');
    const page2 = loadFixture('github-issues-page2.json');
    const pulls = loadFixture('github-pulls.json');
    const comments = loadFixture('github-comments.json');

    const seenGitHubHeaders = [];
    const seenForgeAuth = [];
    const labelPosts = [];

    const page2Url = 'https://api.github.com/repos/acme/demo/issues?state=all&per_page=100&sort=created&direction=asc&page=2';
    const mockFetch = async (input, init = {}) => {
      const target = String(input);
      const headers = new Headers(init.headers);
      if (target.startsWith('https://api.github.com/')) {
        seenGitHubHeaders.push({
          authorization: headers.get('authorization'),
          apiVersion: headers.get('x-github-api-version'),
          userAgent: headers.get('user-agent'),
        });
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
      if (target.endsWith('/labels') && init.method === 'POST') {
        labelPosts.push(JSON.parse(String(init.body)).name);
      }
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

    assert.equal(result.imported, 3);
    assert.equal(result.prs_imported, 3);
    assert.equal(result.prs_skipped, 1);
    assert.equal(result.comments_imported, 2);
    assert.equal(result.comments_skipped, 0);
    assert.equal(result.labels_created, 3);
    assert.equal(result.warnings.length, 1);
    assert.match(result.warnings[0], /skipped PR #6.*deleted-branch/);

    // Labels created once each and reused across issues #1, #2, and PR #4.
    assert.deepEqual(labelPosts, ['bug', 'help wanted', 'enhancement']);

    // Token isolation + required GitHub API headers.
    assert.ok(seenGitHubHeaders.length > 0);
    for (const h of seenGitHubHeaders) {
      assert.equal(h.authorization, 'Bearer ghp_test_token');
      assert.equal(h.apiVersion, '2022-11-28');
      assert.match(h.userAgent ?? '', /^github-core-forge\/\d+\.\d+\.\d+$/);
    }
    assert.ok(seenForgeAuth.length > 0 && seenForgeAuth.every((h) => h === 'Bearer forge_secret'));

    // Verify labels, provenance footers on issues/PRs/comments, and states inside the forge.
    const labels = await (await fetch(`${url}/api/v3/repos/viewer/imported-demo/labels`)).json();
    assert.equal(labels.length, 3);
    const bugLabel = labels.find((l) => l.name === 'bug');
    assert.equal(bugLabel.color, 'd73a4a');
    const enhLabel = labels.find((l) => l.name === 'enhancement');
    assert.equal(enhLabel.color, 'a2eeef');

    const issues = await (await fetch(`${url}/api/v3/repos/viewer/imported-demo/issues?state=all&direction=asc`)).json();
    assert.equal(issues.length, 3);
    assert.equal(issues[0].body, 'Something broke\n\n---\nOriginally by @alice on 2025-02-03 · https://github.com/acme/demo/issues/1');
    assert.deepEqual(issues[0].labels.map((l) => l.name), ['bug', 'help wanted']);
    assert.equal(issues[1].body, 'Reuses bug label\n\n---\nOriginally by @bob on 2025-02-04 · https://github.com/acme/demo/issues/2');
    assert.deepEqual(issues[1].labels.map((l) => l.name), ['bug']);
    assert.equal(issues[2].state, 'closed');
    assert.equal(issues[2].body, 'Already resolved\n\n---\nOriginally by @carol on 2025-02-05 · https://github.com/acme/demo/issues/3');

    const issue1Comments = await (await fetch(`${url}/api/v3/repos/viewer/imported-demo/issues/1/comments`)).json();
    assert.deepEqual(issue1Comments.map((c) => c.body), [
      'First comment on #1\n\n---\nOriginally by @grace on 2025-02-09 · https://github.com/acme/demo/issues/1#issuecomment-101',
    ]);

    const prs = await (await fetch(`${url}/api/v3/repos/viewer/imported-demo/pulls?state=all`)).json();
    assert.equal(prs.length, 3);
    const prOpen = prs.find((p) => p.title === 'Add feature');
    const prClosed = prs.find((p) => p.title === 'Closed PR');
    const prDraft = prs.find((p) => p.title === 'Draft PR');
    assert.equal(prOpen.state, 'open');
    assert.equal(prOpen.draft, false);
    assert.equal(prOpen.body, 'Open PR body\n\n---\nOriginally by @dave on 2025-02-06 · https://github.com/acme/demo/pull/4');
    assert.deepEqual(prOpen.labels.map((l) => l.name), ['bug', 'enhancement']);
    assert.equal(prClosed.state, 'closed');
    assert.equal(prClosed.body, 'Not merged\n\n---\nOriginally by @eve on 2025-02-07 · https://github.com/acme/demo/pull/5');
    assert.deepEqual(prClosed.labels, []);
    assert.equal(prDraft.state, 'open');
    assert.equal(prDraft.draft, true);
    assert.equal(prDraft.mergeable_state, 'draft');
    const draftMerge = await fetch(`${url}/api/v3/repos/viewer/imported-demo/pulls/${prDraft.number}/merge`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({}),
    });
    assert.equal(draftMerge.status, 405);

    const prComments = await (await fetch(`${url}/api/v3/repos/viewer/imported-demo/issues/${prOpen.number}/comments`)).json();
    assert.deepEqual(prComments.map((c) => c.body), [
      'Review note on PR #4\n\n---\nOriginally by @heidi on 2025-02-10 · https://github.com/acme/demo/pull/4#issuecomment-102',
    ]);
    const repoComments = await (await fetch(`${url}/api/v3/repos/viewer/imported-demo/issues/comments`)).json();
    assert.deepEqual(repoComments, [...issue1Comments, ...prComments]);
  });

  it('imports PRs only when their source repositories and available head SHA match the mirror', async (t) => {
    const url = server.baseUrl;
    const repo = 'pr-source-mirror';
    const repoUrl = `${url}/api/v3/repos/viewer/${repo}`;
    const summary = await importRepo({ source: bareRepoUrl, forgeUrl: url, name: repo });
    const headSha = git(['rev-parse', 'refs/heads/feature'], bareRepoDir).trim();
    const otherSha = git(['rev-parse', 'refs/heads/main'], bareRepoDir).trim();
    const source = { full_name: 'acme/demo' };
    const head = { ref: 'feature', sha: headSha, repo: source };
    const base = { ref: 'main', sha: otherSha, repo: source };
    const cases = [
      ['same-named fork head', { ...head, repo: { full_name: 'contributor/demo' } }, base, 'fork origin (head repository contributor/demo)'],
      ['deleted source repository', { ...head, repo: null }, base, 'missing source repository (head)'],
      ['missing base repository', head, { ref: 'main' }, 'missing source repository (base)'],
      ['different base repository', head, { ...base, repo: { full_name: 'other/demo' } }, 'base repository mismatch (other/demo)'],
      ['missing branch', { ...head, ref: 'deleted-branch' }, base, 'branch not found in mirror'],
      ['mismatched head SHA', { ...head, sha: otherSha }, base, `head SHA mismatch (source ${otherSha}, mirror ${headSha})`],
      ['same head and base', head, head, 'head and base refer to the same branch'],
      ['valid same-repository PR', { ...head, repo: { full_name: 'Acme/Demo' } }, base, null],
    ];

    for (const [name, prHead, prBase, reason] of cases) {
      await t.test(name, async () => {
        const item = {
          number: 1, title: name, body: 'PR body', state: 'open',
          labels: ['enhancement'], comments: 0, user: { login: 'alice' },
          created_at: '2025-02-03T00:00:00Z', html_url: 'https://github.com/acme/demo/pull/1',
          pull_request: {},
        };
        const mockFetch = async (input, init) => {
          const target = String(input);
          if (target.startsWith('https://api.github.com/')) {
            if (target.includes('/issues?')) return Response.json([item]);
            if (target.includes('/pulls?')) {
              return Response.json([{ number: 1, head: prHead, base: prBase, draft: true }]);
            }
            throw new Error(`unexpected GitHub request: ${target}`);
          }
          return fetch(input, init);
        };
        const result = await importGitHubIssues({
          owner: 'acme', repo: 'demo', forgeUrl: url, forgeOwner: 'viewer', forgeRepo: repo,
          forgeBranches: new Set(summary.branches), fetchFn: mockFetch,
        });
        const pulls = await (await fetch(`${repoUrl}/pulls?state=all`)).json();
        if (reason !== null) {
          assert.equal(result.prs_imported, 0);
          assert.equal(result.prs_skipped, 1);
          assert.equal(result.labels_created, 0);
          assert.deepEqual(result.warnings, [`skipped PR #1 (${prHead.ref} -> ${prBase.ref}): ${reason}`]);
          assert.deepEqual(pulls, []);
          return;
        }
        assert.equal(result.prs_imported, 1);
        assert.equal(result.prs_skipped, 0);
        assert.deepEqual(result.warnings, []);
        assert.equal(pulls.length, 1);
        const [pull] = pulls;
        assert.equal(pull.number, 1);
        assert.equal(pull.head.sha, headSha);
        assert.equal(pull.base.sha, otherSha);
        assert.equal(pull.draft, true);
        assert.deepEqual(pull.labels.map((label) => label.name), ['enhancement']);
        assert.equal(pull.body, 'PR body\n\n---\nOriginally by @alice on 2025-02-03 · https://github.com/acme/demo/pull/1');
      });
    }
  });

  it('supports --issues=open and stops cleanly on GitHub API rate limit with reset time and count', async () => {
    const url = server.baseUrl;
    const requestedUrls = [];

    const openOnlyFetch = async (input) => {
      requestedUrls.push(String(input));
      return new Response(JSON.stringify([]), { status: 200, headers: { 'content-type': 'application/json' } });
    };
    await importGitHubIssues({
      owner: 'acme',
      repo: 'demo',
      forgeUrl: url,
      forgeOwner: 'viewer',
      forgeRepo: 'imported-demo',
      forgeBranches: new Set(['main']),
      issueState: 'open',
      fetchFn: openOnlyFetch,
    });
    assert.equal(requestedUrls.length, 1);
    assert.match(requestedUrls[0], /state=open/);

    const rateLimitFetch = async () => new Response(JSON.stringify({ message: 'API rate limit exceeded' }), {
      status: 403,
      headers: {
        'content-type': 'application/json',
        'x-ratelimit-remaining': '0',
        'x-ratelimit-reset': '1735689600',
      },
    });
    await assert.rejects(
      () => importGitHubIssues({
        owner: 'acme',
        repo: 'demo',
        forgeUrl: url,
        forgeOwner: 'viewer',
        forgeRepo: 'imported-demo',
        forgeBranches: new Set(['main']),
        fetchFn: rateLimitFetch,
      }),
      (err) => {
        assert.match(err.message, /2025-01-01T00:00:00\.000Z/);
        assert.match(err.message, /GITHUB_TOKEN/);
        assert.match(err.message, /imported 0 issue\(s\), 0 PR\(s\), 0 comment\(s\) before rate limit/);
        return true;
      },
    );
  });

  it('supports --branch composed with --depth and deterministic gzip snapshots', async () => {
    const url = server.baseUrl;

    const imp = runCli([
      'import', bareRepoUrl, '--name', 'branch-only', '--branch', 'feature', '--depth', '1', '--url', url, '--json',
    ]);
    assert.equal(imp.status, 0, imp.stderr);
    const summary = JSON.parse(imp.stdout);
    assert.equal(summary.default_branch, 'feature');
    assert.deepEqual(summary.branches, ['feature']);

    const featRes = await fetch(`${url}/api/v3/repos/viewer/branch-only/contents/feature.txt?ref=feature`);
    assert.equal(featRes.status, 200);
    assert.equal(Buffer.from((await featRes.json()).content, 'base64').toString('utf8'), 'feature branch\n');

    // Deterministic gzip export -> reset -> auto-detected gzip import -> identical plain export.
    const plainBefore = runCli(['snapshot', 'export', '--url', url]);
    assert.equal(plainBefore.status, 0, plainBefore.stderr);

    const gz1Path = path.join(tmp, 'snap1.json.gz');
    const gz2Path = path.join(tmp, 'snap2.json.gz');
    const exp1 = runCli(['snapshot', 'export', gz1Path, '--gzip', '--url', url, '--json']);
    const exp2 = runCli(['snapshot', 'export', gz2Path, '--gzip', '--url', url, '--json']);
    assert.equal(exp1.status, 0, exp1.stderr);
    assert.equal(exp2.status, 0, exp2.stderr);

    const gz1 = fs.readFileSync(gz1Path);
    const gz2 = fs.readFileSync(gz2Path);
    assert.equal(gz1[0], 0x1f);
    assert.equal(gz1[1], 0x8b);
    assert.equal(gz1[3], 0); // no FNAME/FEXTRA/FCOMMENT/FHCRC
    assert.deepEqual([...gz1.subarray(4, 8)], [0, 0, 0, 0]); // zero mtime
    assert.equal(gz1[9], 0xff); // unknown OS (platform-independent)
    assert.ok(gz1.equals(gz2), 'gzip exports must be byte-identical');
    assert.ok(gz1.length < Buffer.byteLength(plainBefore.stdout, 'utf8'));

    assert.equal(runCli(['reset', '--url', url]).status, 0);
    const impGz = runCli(['snapshot', 'import', gz1Path, '--url', url]);
    assert.equal(impGz.status, 0, impGz.stderr);

    const plainAfter = runCli(['snapshot', 'export', '--url', url]);
    assert.equal(plainAfter.status, 0);
    assert.equal(plainAfter.stdout, plainBefore.stdout);
  });

  it('falls back to GitHub tarball when git is missing and errors clearly for non-GitHub sources', async () => {
    const url = server.baseUrl;
    const tarGz = buildTarGz([
      { name: 'sample-repo-main/README.md', content: '# Tarball\n' },
      { name: 'sample-repo-main/src/index.js', content: 'export const ok = true;\n' },
    ]);

    const mockFetch = async (input, init = {}) => {
      const target = String(input);
      if (target === 'https://api.github.com/repos/acme/sample-repo') {
        return new Response(JSON.stringify({ default_branch: 'main' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (target === 'https://codeload.github.com/acme/sample-repo/tar.gz/main') {
        return new Response(tarGz, { status: 200 });
      }
      return fetch(input, init);
    };

    const res = await importRepo({
      source: 'acme/sample-repo',
      forgeUrl: url,
      name: 'tarball-demo',
      gitAvailable: false,
      fetchFn: mockFetch,
    });

    assert.equal(res.mode, 'tarball');
    assert.equal(res.default_branch, 'main');
    assert.deepEqual(res.branches, ['main']);
    assert.deepEqual(res.tags, []);
    assert.equal(res.warnings.length, 1);
    assert.match(res.warnings[0], /commit history, other branches, and tags were not preserved/);

    const readme = await (await fetch(`${url}/api/v3/repos/viewer/tarball-demo/contents/README.md?ref=main`)).json();
    assert.equal(Buffer.from(readme.content, 'base64').toString('utf8'), '# Tarball\n');
    const idx = await (await fetch(`${url}/api/v3/repos/viewer/tarball-demo/contents/src/index.js?ref=main`)).json();
    assert.equal(Buffer.from(idx.content, 'base64').toString('utf8'), 'export const ok = true;\n');

    await assert.rejects(
      () => importRepo({
        source: bareRepoUrl,
        forgeUrl: url,
        name: 'needs-git',
        gitAvailable: false,
      }),
      /Install Git/i,
    );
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

    // Oversized import rejected before creating the repo, naming measured size and cap.
    const big = runCli(['import', bareRepoUrl, '--name', 'too-big', '--max-size', '100B', '--url', url]);
    assert.equal(big.status, 1);
    assert.match(big.stderr, /exceeds limit 100 B/);
    assert.equal((await fetch(`${url}/api/v3/repos/viewer/too-big`)).status, 404);

    // Usage errors exit 2.
    assert.equal(runCli(['import']).status, 2);
    assert.equal(runCli(['import', bareRepoUrl, '--issues']).status, 2);
    assert.equal(runCli(['import', 'acme/demo', '--issues=invalid']).status, 2);
    assert.equal(runCli(['import', bareRepoUrl, '--depth', '0']).status, 2);
    assert.equal(runCli(['import', bareRepoUrl, '--max-size', 'abc']).status, 2);
  });
});
