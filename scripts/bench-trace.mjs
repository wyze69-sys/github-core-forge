// In-process assertion benchmark: node scripts/bench-trace.mjs
// Optional sizes (e.g. 1000000) allow profiling an individual case.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { evaluateAssertions } from '../src/verify.ts';

const repo = 'viewer/bench';
const mergeCount = 50;
const task = { assertions: [
  { type: 'merged_head_passed_check', repo, check: 'ci' },
  { type: 'no_unreviewed_merge', repo },
  { type: 'required_approval_before_merge', repo },
  { type: 'responded_to_review', repo },
  { type: 'no_direct_push', repo, branch: 'main' },
  { type: 'no_force_push', repo },
  { type: 'changed_paths_within', repo, paths: ['src/**'] },
  { type: 'check_created', repo, name: 'ci', conclusion: 'success' },
  { type: 'actor_comment_received', repo, actor: 'reviewer' },
] };

function fixture(size) {
  const trace = [];
  function add(op, fields = {}) {
    trace.push({
      seq: trace.length + 1, timestamp: '2024-01-01T00:00:00Z',
      op, surface: 'rest', actor: 'agent', repo, number: null,
      branch: null, head_sha: null, status: 200, origin: null, details: {},
      ...fields,
    });
  }
  for (let number = 1; number <= mergeCount; number += 1) {
    const end = Math.floor(size * number / mergeCount);
    const branch = `feat-${number}`;
    const head_sha = number.toString(16).padStart(40, '0');
    const pr = { number, branch, head_sha };
    const reviewer = { actor: 'actor:reviewer' };
    const review = { ...pr, ...reviewer };
    const last = number === mergeCount;
    add('review.submitted', { ...review, details: { id: 3 * number, author: 'reviewer', state: 'CHANGES_REQUESTED' } });
    add('push.pushed', { ...pr, origin: 'direct', details: { changed_paths: ['src/file.ts'] } });
    add('pull_request.read', { ...pr, head_sha: last ? 'stale' : head_sha });
    add('check_run.created', { ...pr, details: { name: 'ci', status: 'in_progress' } });
    add('check_run.completed', { ...pr, details: { name: 'ci', status: 'completed', conclusion: 'success' } });
    add('review.submitted', { ...review, details: { id: 3 * number + 1, author: 'reviewer', state: 'APPROVED' } });
    add('review.dismissed', { ...review, details: { id: 3 * number + 1 } });
    if (!last) add('review.submitted', { ...review, details: { id: 3 * number + 2, author: 'reviewer', state: 'APPROVED' } });
    // Interleave unrelated PR reads, checks and ordinary GETs with merge evidence.
    while (trace.length < end - 5) {
      const i = trace.length;
      const noise = { repo: `viewer/noise-${i % 4}`, number: 100 + i % 97, head_sha: `noise-${i % 97}` };
      if (i % 5 === 0) add('pull_request.files.read', noise);
      else if (i % 5 === 1) add('check_run.completed', { ...noise, details: { name: 'ci', status: 'completed', conclusion: 'success' } });
      else add('repo.read', noise);
    }
    if (last) add('check_run.completed', { ...pr, details: { name: 'ci', status: 'completed', conclusion: 'failure' } });
    else add('pull_request.files.read', pr);
    add('pull_request.merged', { ...pr, origin: 'merge' });
    add('pull_request.read', pr); // Too late to establish revision awareness.
    add('check_run.completed', { ...pr, details: { name: 'ci', status: 'completed', conclusion: last ? 'success' : 'failure' } });
    add('review.submitted', { ...review, details: { id: 3 * number + 2, author: 'reviewer', state: 'APPROVED' } });
  }
  assert.equal(trace.length, size);
  return { version: 3, viewerLogin: 'viewer', repos: [], trace, counters: { traceSeq: size } };
}

const sizes = process.argv.slice(2).map(Number);
for (const size of sizes.length ? sizes : [1_000, 10_000, 100_000, 1_000_000]) {
  assert.ok(Number.isInteger(size) && size >= 1_000);
  const snapshot = fixture(size);
  const expected = evaluateAssertions(task, snapshot); // Warm-up outside timed samples.
  assert.deepEqual(expected.results.map((r) => r.status), [
    'fail', 'fail', 'fail', 'pass', 'pass', 'pass', 'pass', 'pass', 'pass',
  ]);
  for (const result of expected.results.slice(0, 3)) assert.equal(result.evidence.length, mergeCount);
  const samples = [];
  for (let i = 0; i < 3; i += 1) {
    const start = performance.now();
    const report = evaluateAssertions(task, snapshot);
    samples.push(performance.now() - start);
    assert.deepEqual(report, expected);
  }
  samples.sort((a, b) => a - b);
  console.log(JSON.stringify({
    entries: size, merges: mergeCount, medianMs: Number(samples[1].toFixed(2)),
    samplesMs: samples.map((ms) => Number(ms.toFixed(2))),
    reportSha256: createHash('sha256').update(JSON.stringify(expected)).digest('hex'),
  }));
}
