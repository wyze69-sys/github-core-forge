import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { Readable } from 'node:stream';
import { test } from 'node:test';
import { createApp } from '../src/app.ts';
import { importGitHubIssues } from '../src/importer.ts';

const repo = '/api/v3/repos/viewer/demo';
const listing = `${repo}/issues/comments`;

function client() {
  const server = createApp({ agentToken: 'agent', evaluatorToken: 'eval' });
  return (method, url, body, token = 'agent') => new Promise((resolve) => {
    const req = Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body))]);
    const headers = { host: 'forge.local' };
    if (token !== null) headers.authorization = `Bearer ${token}`;
    Object.assign(req, { method, url, headers });
    const chunks = [];
    const res = {
      headersSent: false,
      writeHead(status, headers) {
        this.status = status;
        this.headers = headers;
        this.headersSent = true;
      },
      write(chunk) { chunks.push(chunk); return true; },
      end(chunk = '') {
        chunks.push(chunk);
        const text = chunks.join('');
        resolve({ status: this.status, headers: this.headers, text, json: text ? JSON.parse(text) : null });
      },
    };
    server.emit('request', req, res);
  });
}

async function seed(request) {
  const seeded = await request('POST', '/__sandbox/seed', { repos: [
    {
      name: 'demo',
      files: [{ path: 'base.txt', content: 'base' }],
      issues: [{ title: 'First' }, { title: 'Second' }],
      branches: [{ name: 'feature', files: [{ path: 'feature.txt', content: 'feature' }] }],
      pulls: [{ title: 'Pull', head: 'feature' }],
    },
    { name: 'empty' },
    { name: 'other', issues: [{ title: 'Unrelated' }] },
  ] }, 'eval');
  assert.equal(seeded.status, 200, seeded.text);
}

test('repo-wide comments are the ordered union of issue and PR conversation comments', async () => {
  const request = client();
  await seed(request);
  // Interleave issue numbers and creation order. Include a closed issue and a PR.
  for (const [number, body] of [[2, 'second issue'], [1, 'first issue'], [3, 'PR conversation'], [1, 'follow-up']]) {
    assert.equal((await request('POST', `${repo}/issues/${number}/comments`, { body })).status, 201);
  }
  assert.equal((await request('PATCH', `${repo}/issues/2`, { state: 'closed' })).status, 200);
  assert.equal((await request('POST', '/api/v3/repos/viewer/other/issues/1/comments', { body: 'unrelated' })).status, 201);

  const expected = [];
  for (const number of [1, 2, 3]) {
    const perIssue = await request('GET', `${repo}/issues/${number}/comments`);
    assert.equal(perIssue.status, 200);
    expected.push(...perIssue.json);
  }
  assert.equal(expected.length, 4);
  const all = await request('GET', listing);
  assert.equal(all.status, 200, all.text);
  assert.deepEqual(all.json, expected);
  assert.equal((await request('GET', listing)).text, all.text);
  assert.deepEqual((await request('GET', `${listing}?direction=desc`)).json, expected);

  const descending = [...expected].reverse();
  for (const sort of ['created', 'updated']) {
    assert.deepEqual((await request('GET', `${listing}?sort=${sort}&direction=asc`)).json, expected);
    const first = await request('GET', `${listing}?sort=${sort}&direction=desc&per_page=2`);
    assert.equal(first.status, 200);
    assert.deepEqual(first.json, descending.slice(0, 2));
    const next = /<([^>]+)>; rel="next"/.exec(first.headers.link)[1];
    const nextUrl = new URL(next);
    assert.equal(nextUrl.searchParams.get('sort'), sort);
    assert.equal(nextUrl.searchParams.get('direction'), 'desc');
    const second = await request('GET', nextUrl.pathname + nextUrl.search);
    assert.equal(second.status, 200);
    assert.deepEqual(second.json, descending.slice(2));
    assert.doesNotMatch(second.headers.link, /rel="next"/);
    const prev = new URL(/<([^>]+)>; rel="prev"/.exec(second.headers.link)[1]);
    assert.deepEqual((await request('GET', prev.pathname + prev.search)).json, first.json);
  }
  assert.deepEqual((await request('GET', `${listing}?per_page=2&page=3`)).json, []);

  const before = await request('GET', '/__sandbox/snapshot', undefined, 'eval');
  assert.equal(before.status, 200);
  assert.equal((await request('POST', '/__sandbox/reset', undefined, 'eval')).status, 200);
  assert.equal((await request('POST', '/__sandbox/snapshot', before.json, 'eval')).status, 200);
  const after = await request('GET', '/__sandbox/snapshot', undefined, 'eval');
  assert.equal(after.text, before.text);
  assert.equal((await request('GET', listing)).text, all.text);
});

test('repo-wide comments use REST authentication and validate unsupported queries', async () => {
  const request = client();
  await seed(request);
  assert.equal((await request('GET', listing, undefined, null)).status, 401);
  assert.equal((await request('GET', listing, undefined, 'wrong')).status, 401);
  assert.equal((await request('GET', listing, undefined, 'eval')).status, 200);
  assert.equal((await request('GET', '/api/v3/repos/viewer/missing/issues/comments')).status, 404);
  assert.equal((await request('GET', '/api/v3/repos/other/demo/issues/comments')).status, 404);
  const empty = await request('GET', '/api/v3/repos/viewer/empty/issues/comments');
  assert.equal(empty.status, 200);
  assert.deepEqual(empty.json, []);
  assert.equal(empty.headers.link, undefined);
  for (const query of ['sort=unknown', 'sort=created&direction=unknown', 'since=2025-01-01T00:00:00Z']) {
    assert.equal((await request('GET', `${listing}?${query}`)).status, 422, query);
  }
  assert.equal((await request('GET', `${repo}/issues/1`)).status, 200);
  assert.equal((await request('GET', `${repo}/issues/999`)).status, 404);
  assert.equal((await request('POST', listing, { body: 'invalid' })).status, 404);
});

test('repo-wide comment pagination defaults to 30 and caps at 100', async () => {
  const request = client();
  await seed(request);
  for (let n = 0; n < 101; n += 1) {
    assert.equal((await request('POST', `${repo}/issues/1/comments`, { body: String(n) })).status, 201);
  }
  const perIssue = await request('GET', `${repo}/issues/1/comments`);
  const first = await request('GET', listing);
  assert.equal(first.status, 200);
  assert.deepEqual(first.json, perIssue.json.slice(0, 30));
  const capped = await request('GET', `${listing}?per_page=101`);
  assert.equal(capped.status, 200);
  assert.deepEqual(capped.json, perIssue.json.slice(0, 100));
  const next = new URL(/<([^>]+)>; rel="next"/.exec(capped.headers.link)[1]);
  assert.equal(next.searchParams.get('per_page'), '100');
  assert.deepEqual((await request('GET', next.pathname + next.search)).json, perIssue.json.slice(100));
});

test('import fixtures preserve conversation provenance and count comments on skipped PRs', async () => {
  const request = client();
  const seeded = await request('POST', '/__sandbox/seed', { repos: [{
    name: 'demo',
    files: [{ path: 'base.txt', content: 'base' }],
    branches: [{ name: 'feature', files: [{ path: 'feature.txt', content: 'feature' }] }],
  }] }, 'eval');
  assert.equal(seeded.status, 200);
  const fixture = (name) => JSON.parse(readFileSync(new URL(`fixtures/${name}.json`, import.meta.url), 'utf8'));
  const page1 = fixture('github-issues-page1');
  const page2 = fixture('github-issues-page2');
  const pulls = fixture('github-pulls');
  const comments = fixture('github-comments');
  // Add comments belonging to a missing branch, a same-named fork branch,
  // and a deleted source repository. Only the retained items can receive comments.
  page2.find((issue) => issue.number === 6).comments = 1;
  for (const [number, headRepo] of [[8, { full_name: 'contributor/demo' }], [9, null]]) {
    page2.push({ ...page2[0], number, title: `Skipped PR ${number}`, comments: 1 });
    pulls.push({ ...pulls[0], number, head: { ref: 'feature', repo: headRepo } });
  }
  for (const number of [6, 8, 9]) {
    comments.push({ ...comments[0], issue_url: `https://api.github.com/repos/acme/demo/issues/${number}`, body: `Skipped comment ${number}` });
  }
  const source = 'https://api.github.com/repos/acme/demo';
  const fetchFn = async (input, init = {}) => {
    const url = new URL(input);
    if (url.origin === 'https://api.github.com') {
      if (url.pathname.endsWith('/issues/comments')) return Response.json(comments);
      if (url.pathname.endsWith('/pulls')) return Response.json(pulls);
      assert.ok(url.pathname.endsWith('/issues'));
      if (url.searchParams.get('page') === '2') return Response.json(page2);
      return Response.json(page1, { headers: { link: `<${source}/issues?page=2>; rel="next"` } });
    }
    assert.equal(url.origin, 'http://forge.local');
    const body = init.body === undefined ? undefined : JSON.parse(init.body);
    assert.equal(new Headers(init.headers).get('authorization'), 'Bearer agent');
    const result = await request(init.method ?? 'GET', url.pathname + url.search, body);
    return new Response(result.text, { status: result.status, headers: result.headers });
  };
  const result = await importGitHubIssues({
    owner: 'acme', repo: 'demo', forgeUrl: 'http://forge.local',
    forgeOwner: 'viewer', forgeRepo: 'demo', forgeToken: 'agent',
    forgeBranches: new Set(['main', 'feature']), fetchFn,
  });
  assert.equal(result.imported, 3);
  assert.equal(result.prs_imported, 3);
  assert.equal(result.prs_skipped, 3);
  assert.equal(result.comments_imported, 2);
  assert.equal(result.comments_skipped, 3);
  assert.equal(result.labels_created, 3);
  assert.deepEqual(result.warnings, [
    'skipped PR #6 (deleted-branch -> main): branch not found in mirror',
    'skipped PR #8 (feature -> main): fork origin (head repository contributor/demo)',
    'skipped PR #9 (feature -> main): missing source repository (head)',
  ]);
  const issueList = await request('GET', `${repo}/issues?state=all`);
  const pullList = await request('GET', `${repo}/pulls?state=all`);
  assert.equal(issueList.json.length, result.imported);
  assert.equal(pullList.json.length, result.prs_imported);
  const all = await request('GET', listing);
  assert.equal(all.status, 200);
  assert.equal(all.json.length, result.comments_imported);
  assert.deepEqual(all.json.map((comment) => comment.body), [
    'First comment on #1\n\n---\nOriginally by @grace on 2025-02-09 · https://github.com/acme/demo/issues/1#issuecomment-101',
    'Review note on PR #4\n\n---\nOriginally by @heidi on 2025-02-10 · https://github.com/acme/demo/pull/4#issuecomment-102',
  ]);
  const before = await request('GET', '/__sandbox/snapshot', undefined, 'eval');
  assert.equal((await request('POST', '/__sandbox/reset', undefined, 'eval')).status, 200);
  assert.equal((await request('POST', '/__sandbox/snapshot', before.json, 'eval')).status, 200);
  assert.equal((await request('GET', '/__sandbox/snapshot', undefined, 'eval')).text, before.text);
  assert.equal((await request('GET', listing)).text, all.text);
});
