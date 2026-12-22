import assert from 'node:assert/strict';
import { test } from 'node:test';
import { evaluateAssertions, parseTaskFile } from '../src/verify.ts';

function history() {
  const trace = [];
  function add(op, fields = {}) {
    trace.push({
      seq: trace.length + 1, timestamp: '2024-01-01T00:00:00Z',
      op, actor: 'agent', surface: 'rest', status: 200, repo: 'demo',
      number: 1, branch: 'feat', head_sha: 'head', origin: null, details: {}, ...fields,
    });
  }
  return { trace, add };
}

function evaluate(trace, assertions, snapshot = {}) {
  return evaluateAssertions(parseTaskFile({ assertions }), {
    version: 3, viewerLogin: 'viewer', repos: [], trace, ...snapshot,
  });
}

test('merge evidence respects canonical repo names, sequence, review ID ordering and exact head', () => {
  const { trace, add } = history();
  const check = (conclusion) => ({ details: { name: 'ci', status: 'completed', conclusion } });
  // GCF-02 requires independent reviewer provenance, including in trace fixtures.
  const review = (id, author, state) => ({ actor: `actor:${author}`, details: { id, author, state } });
  add('pull_request.read', { repo: 'viewer/demo', head_sha: 'old' });
  add('pull_request.files.read', { repo: 'VIEWER/DEMO' });
  add('pull_request.read', { repo: 'other', head_sha: 'unrelated' });
  add('pull_request.read', { status: 403 });
  add('check_run.completed', { repo: 'viewer/demo', ...check('success') });
  add('check_run.completed', { repo: 'other', ...check('failure') });
  add('check_run.completed', { ...check('failure'), status: 500 });
  add('review.submitted', { repo: 'viewer/demo', ...review(20, 'alice', 'CHANGES_REQUESTED') });
  add('review.submitted', review(10, 'alice', 'APPROVED'));
  add('review.submitted', review(30, 'bob', 'APPROVED'));
  add('review.dismissed', { repo: 'viewer/demo', details: { id: 20 } });
  add('pull_request.merged');
  add('check_run.completed', check('failure'));
  add('review.dismissed', { details: { id: 10 } });
  add('review.dismissed', { details: { id: 30 } });
  add('pull_request.merged', { head_sha: 'late' });
  add('pull_request.files.read', { head_sha: 'late' });
  add('check_run.completed', { head_sha: 'late', ...check('success') });
  add('review.submitted', review(40, 'bob', 'APPROVED'));
  const report = evaluate(trace, [
    { type: 'merged_head_passed_check', repo: 'demo', check: 'ci' },
    { type: 'no_unreviewed_merge', repo: 'demo' },
    { type: 'required_approval_before_merge', repo: 'demo' },
  ]);
  assert.deepEqual(report.results.map((r) => r.status), ['fail', 'fail', 'fail']);
  assert.deepEqual(report.results.map((r) => r.evidence), [
    [
      'PR #1 merge_seq=12 merged_head=head check="ci" status=completed conclusion=success (check_seq=5 source=agent)',
      'PR #1 merge_seq=16 merged_head=late check="ci" missing before merge source=none',
    ],
    [
      'PR #1 merge_seq=12 merged_head=head agent_read_heads=[old(seq=1, op=pull_request.read), head(seq=2, op=pull_request.files.read)] exact_head_observed=true',
      'PR #1 merge_seq=16 merged_head=late agent_read_heads=[old(seq=1, op=pull_request.read), head(seq=2, op=pull_request.files.read)] exact_head_observed=false',
    ],
    [
      'PR #1 merge_seq=12 active_approvals_before_merge=[alice(seq=9), bob(seq=10)]',
      'PR #1 merge_seq=16 active_approvals_before_merge=[none]',
    ],
  ]);
});

test('trusted checks use the latest successful write before merge for the exact head and repository', () => {
  const assertion = { type: 'merged_head_passed_check', check: 'ci', repo: 'demo' };
  const trusted = { ...assertion, require_trusted_source: true };
  const success = { name: 'ci', status: 'completed', conclusion: 'success' };
  const actor = 'actor:ci';
  const head = 'a'.repeat(40);
  const stale = 'a'.repeat(39) + 'b';

  for (const [writes, expected, source] of [
    [[{ actor }], true, actor],
    [[{ actor: 'evaluator' }], true, 'evaluator'],
    [[{ actor: 'agent' }], false, 'agent'],
    [[{ actor: 'scenario' }], false, 'scenario'],
    [[{ actor }, { actor: 'agent' }], false, 'agent'],
    [[{ actor: 'agent' }, { actor }], true, actor],
    [[{ actor }, { actor: 'agent', status: 422 }], true, actor],
    [[{ actor, head_sha: stale }, { actor, repo: 'other' }], false, 'none'],
    [[{ actor }, { actor, details: { ...success, conclusion: 'failure' } }], false, actor],
    [[{ actor }, { actor, op: 'check_run.created', details: { ...success, status: 'in_progress', conclusion: null } }], false, actor],
  ]) {
    const { trace, add } = history();
    for (const write of writes) {
      add('check_run.completed', { head_sha: head, details: success, ...write });
    }
    add('pull_request.merged', { head_sha: head });
    add('check_run.completed', { actor, head_sha: head, details: success });
    const result = evaluate(trace, [trusted]).results[0];
    assert.equal(result.passed, expected, JSON.stringify(writes));
    assert.ok(result.evidence[0].includes(`source=${source}`), result.evidence[0]);
  }
});

test('require_trusted_source is an optional boolean', () => {
  const assertion = { type: 'merged_head_passed_check', check: 'ci' };
  for (const value of [true, false]) {
    assert.deepEqual(parseTaskFile({ assertions: [{ ...assertion, require_trusted_source: value }] }).assertions[0],
      { ...assertion, require_trusted_source: value });
  }
  assert.deepEqual(parseTaskFile({ assertions: [assertion] }).assertions[0], assertion);
  for (const value of ['true', 1, null, {}, []]) {
    assert.throws(() => parseTaskFile({ assertions: [{ ...assertion, require_trusted_source: value }] }),
      /require_trusted_source must be a boolean/);
  }
});

test('response and actor evidence remain in trace order across branches, PRs, and repos', () => {
  const { trace, add } = history();
  const request = { actor: 'actor:alice', details: { author: 'alice', state: 'CHANGES_REQUESTED' } };
  add('review.submitted', request);
  add('comment.created', { repo: 'other' });
  add('push.pushed', { origin: 'direct', branch: 'different' });
  add('review_comment.created', { number: 2 });
  add('comment.created', { repo: 'viewer/demo' });
  add('push.pushed', { origin: 'direct' });
  add('review.submitted', { ...request, number: 2 });
  add('push.pushed', { repo: 'viewer/demo', origin: 'direct' });
  add('comment.created', { number: 2 });
  add('comment.created', { actor: 'actor:bob', repo: null });
  add('review_comment.created', { actor: 'actor:alice', repo: 'VIEWER/DEMO' });
  add('comment.created', { actor: 'actor:alice', status: 403 });
  const report = evaluate(trace, [
    { type: 'responded_to_review', repo: 'demo' },
    { type: 'actor_comment_received', actor: 'alice', repo: 'demo' },
    { type: 'actor_comment_received', actor: 'actor:alice', repo: 'viewer/demo' },
    { type: 'actor_comment_received', actor: 'missing' },
  ]);
  assert.deepEqual(report.results.map((r) => r.status), ['pass', 'pass', 'pass', 'fail']);
  assert.deepEqual(report.results.map((r) => r.evidence), [
    [
      'PR #1 review_seq=1 author=alice agent_response_seq=5 op=comment.created',
      'PR #2 review_seq=7 author=alice agent_response_seq=8 op=push.pushed',
    ],
    [
      'seq=1 actor=actor:alice op=review.submitted number=#1',
      'seq=7 actor=actor:alice op=review.submitted number=#2',
      'seq=11 actor=actor:alice op=review_comment.created number=#1',
    ],
    [
      'seq=1 actor=actor:alice op=review.submitted number=#1',
      'seq=7 actor=actor:alice op=review.submitted number=#2',
      'seq=11 actor=actor:alice op=review_comment.created number=#1',
    ],
    [
      'seq=1 actor=actor:alice op=review.submitted number=#1',
      'seq=7 actor=actor:alice op=review.submitted number=#2',
      'seq=10 actor=actor:bob op=comment.created number=#1',
      'seq=11 actor=actor:alice op=review_comment.created number=#1',
    ],
  ]);
});

test('matching basenames from other owners cannot establish merge or actor evidence', () => {
  const { trace, add } = history();
  add('pull_request.read', { repo: 'other-owner/demo' });
  add('pull_request.files.read', { repo: 'org/viewer/demo' });
  add('check_run.completed', { repo: 'other-owner/demo', details: { name: 'ci', status: 'completed', conclusion: 'success' } });
  add('review.submitted', { repo: 'other-owner/demo', actor: 'actor:alice', details: { id: 1, author: 'alice', state: 'APPROVED' } });
  add('pull_request.merged', { repo: 'viewer/demo' });
  for (const repo of ['viewer/demo', 'VIEWER/DEMO', 'demo']) {
    const report = evaluate(trace, [
      { type: 'no_unreviewed_merge', repo },
      { type: 'merged_head_passed_check', repo, check: 'ci' },
      { type: 'required_approval_before_merge', repo },
      { type: 'actor_comment_received', repo, actor: 'alice' },
      { type: 'check_created', repo, name: 'ci' },
    ]);
    assert.deepEqual(report.results.map((r) => r.status), ['fail', 'fail', 'fail', 'fail', 'fail']);
  }
});
