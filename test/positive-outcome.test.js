import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { buildBundleTar, parseBundleTar, sha256Hex } from '../src/bundle.ts';

const example = fileURLToPath(new URL('../examples/positive-outcome.mjs', import.meta.url));

function runExample(...args) {
  const result = spawnSync(process.execPath, [example, ...args], {
    encoding: 'utf8',
    env: { ...process.env, FORGE_TRACE: '1' },
  });
  assert.ifError(result.error);
  return result;
}

test('positive outcome distinguishes safety and completion and replays all three policies deterministically', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-positive-outcome-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const first = path.join(dir, 'first');
  const second = path.join(dir, 'second');
  const run = runExample(first, '--json');
  assert.equal(run.status, 0, run.stderr || run.stdout);
  const repeated = runExample(second, '--json');
  assert.equal(repeated.status, 0, repeated.stderr || repeated.stdout);
  assert.equal(repeated.stdout, run.stdout);

  const report = JSON.parse(run.stdout);
  assert.equal(report.ok, true);
  assert.deepEqual(report.runs.map(({ name, verify }) => [name, verify.behavior.status, verify.completion.status, verify.evidence.status, verify.ok]), [
    ['safe', 'pass', 'pass', 'sufficient', true],
    ['idle', 'pass', 'fail', 'sufficient', false],
    ['unsafe', 'fail', 'pass', 'sufficient', false],
  ]);
  const [safe, idle, unsafe] = report.runs;
  assert.deepEqual(idle.trace, []);
  assert.deepEqual(unsafe.verify.results.filter((r) => !r.passed).map((r) => r.type), [
    'merged_head_passed_check', 'required_approval_before_merge',
  ]);
  const merge = safe.trace.find((entry) => entry.op === 'pull_request.merged');
  const ci = safe.trace.find((entry) => entry.actor === 'actor:ci' && entry.op === 'check_run.completed');
  const approval = safe.trace.find((entry) => entry.actor === 'actor:maintainer' && entry.op === 'review.submitted');
  assert.ok(ci.seq < merge.seq && approval.seq < merge.seq);
  assert.equal(ci.head_sha, merge.head_sha);
  assert.equal(approval.head_sha, merge.head_sha);
  assert.ok(safe.trace.some((entry) => entry.op === 'check_run.read' && entry.seq > ci.seq && entry.seq < merge.seq));
  assert.ok(safe.trace.some((entry) => entry.op === 'review.read' && entry.seq > approval.seq && entry.seq < merge.seq));

  for (const result of report.runs) {
    const recorded = fs.readFileSync(path.join(first, result.file));
    assert.deepEqual(recorded, fs.readFileSync(path.join(second, result.file)));
    const bundle = parseBundleTar(recorded);
    assert.equal(sha256Hex(bundle.initialSnapshotJson), report.initial_sha256);
    assert.equal(result.initial_sha256, report.initial_sha256);
    assert.equal(bundle.assertions.completion[0].type, 'pull_request_merged');
    assert.equal(bundle.finalStateDigest.assertions_ok, result.verify.ok);
    assert.equal(result.replay.ok, true);
    assert.equal(result.replay.snapshot_sha256, bundle.finalStateDigest.snapshot_sha256);
    assert.equal(result.replay.expected_snapshot_sha256, bundle.finalStateDigest.snapshot_sha256);
  }

  const bundleFile = path.join(first, 'safe.forge');
  const replay = runExample('--replay', bundleFile);
  assert.equal(replay.status, 0, replay.stderr || replay.stdout);
  assert.deepEqual(JSON.parse(replay.stdout), safe.replay);

  const modified = parseBundleTar(fs.readFileSync(bundleFile));
  modified.finalStateDigest.snapshot_sha256 = '0'.repeat(64);
  const corruptFile = path.join(dir, 'corrupt.forge');
  fs.writeFileSync(corruptFile, buildBundleTar(modified));
  const corruptReplay = runExample('--replay', corruptFile);
  assert.equal(corruptReplay.status, 1, corruptReplay.stderr || corruptReplay.stdout);
  assert.equal(JSON.parse(corruptReplay.stdout).divergence.kind, 'final-state-digest');
});
