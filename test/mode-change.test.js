import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { startServer } from './helpers.js';

function git(args, cwd) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

test('mode-only changes appear in push traces and pull file diffs and fail path grading', async (t) => {
  const server = await startServer({ FORGE_TRACE: '1' });
  t.after(() => server.stop());
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-mode-change-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const seed = await fetch(`${server.baseUrl}/__sandbox/seed`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      repos: [{
        name: 'mode-demo',
        files: [
          { path: 'README.md', content: '# demo\n' },
          { path: 'script.sh', content: '#!/bin/sh\necho hello\n' },
        ],
        branches: [{ name: 'mode-change', files: [] }],
      }],
    }),
  });
  assert.equal(seed.status, 200);

  git(['clone', `${server.baseUrl}/viewer/mode-demo.git`, 'work'], tmp);
  const work = path.join(tmp, 'work');
  git(['config', 'user.email', 'test@example.com'], work);
  git(['config', 'user.name', 'Test'], work);
  git(['checkout', '-b', 'mode-change', 'origin/mode-change'], work);
  git(['update-index', '--chmod=+x', 'script.sh'], work);
  git(['commit', '-m', 'Make script executable'], work);
  git(['push', 'origin', 'mode-change'], work);

  const traceRes = await fetch(`${server.baseUrl}/__sandbox/trace`);
  assert.equal(traceRes.status, 200);
  const { trace } = await traceRes.json();
  const push = trace.find((e) => e.op === 'push.pushed' && e.actor === 'agent' && e.surface === 'git' && e.status === 200);
  assert.ok(push);
  assert.deepEqual(push.details.changed_paths, ['script.sh']);

  const verifyRes = await fetch(`${server.baseUrl}/__sandbox/verify`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ assertions: [{ type: 'changed_paths_within', paths: ['README.md'] }] }),
  });
  assert.equal(verifyRes.status, 200);
  const report = await verifyRes.json();
  assert.equal(report.ok, false);
  assert.equal(report.results[0].status, 'fail');
  assert.match(report.results[0].evidence.join('\n'), /script\.sh/);

  const base = `${server.baseUrl}/api/v3/repos/viewer/mode-demo`;
  const prRes = await fetch(`${base}/pulls`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ title: 'Make script executable', head: 'mode-change', base: 'main' }),
  });
  assert.equal(prRes.status, 201);
  const pr = await prRes.json();
  const filesRes = await fetch(`${base}/pulls/${pr.number}/files`);
  assert.equal(filesRes.status, 200);
  const files = await filesRes.json();
  assert.equal(files.length, 1);
  assert.equal(files[0].filename, 'script.sh');
  assert.equal(files[0].status, 'modified');
  assert.equal(files[0].additions, 0);
  assert.equal(files[0].deletions, 0);
  assert.equal(files[0].changes, 0);
});
