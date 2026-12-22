import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Store } from '../src/store.ts';
import { buildTreeFromFiles, ident, listFiles, parseCommit, writeCommit, writeObject } from '../src/git.ts';
import { performPullMerge } from '../src/rest.ts';
import { exportSnapshot } from '../src/snapshot.ts';

function fixture() {
  const store = new Store();
  store.adoptOwner('maintainer');
  const repo = store.createRepo('rebase', '', false);
  const committer = 'Original Committer <committer@example.com> 1500000100 +0200';
  let commitCount = 0;

  function commit(parents, files, message, originalCommitter = committer) {
    commitCount += 1;
    const author = `Author ${commitCount} <author${commitCount}@example.com> ${1500000000 + commitCount} -0700`;
    const entries = new Map(Object.entries(files).map(([path, value]) => {
      const [content, mode = '100644'] = Array.isArray(value) ? value : [value];
      return [path, { sha: writeObject(repo, 'blob', Buffer.from(content)), mode }];
    }));
    return writeCommit(repo, { tree: buildTreeFromFiles(repo, entries), parents, author, committer: originalCommitter, message });
  }

  function openPull(base, head) {
    repo.refs.set('refs/heads/main', base);
    repo.refs.set('refs/heads/feature', head);
    const seq = store.nextTick();
    const pull = {
      number: 1, title: 'Rebase PR', body: '', state: 'open', labels: [], draft: false,
      merged: false, mergeSha: null, headRef: 'feature', baseRef: 'main',
      headSha: head, baseSha: base, seq, updatedSeq: seq,
    };
    repo.pulls.set(pull.number, pull);
    return pull;
  }

  function readCommit(sha) {
    return parseCommit(repo.objects.get(sha).data);
  }

  function mergeAndRead(base, originals) {
    const head = originals.at(-1);
    const pull = openPull(base, head);
    const outcome = performPullMerge(store, repo, pull, { method: 'rebase', expectedHeadSha: head });
    assert.equal(outcome.status, 'merged');
    assert.equal(repo.refs.get('refs/heads/main'), outcome.sha);
    assert.equal(repo.refs.get('refs/heads/feature'), head);
    assert.equal(pull.state, 'closed');
    assert.equal(pull.merged, true);
    assert.equal(pull.mergeSha, outcome.sha);
    assert.equal(store.getEvents({ type: 'pull_request' }).at(-1).payload.merge_method, 'rebase');

    const rewritten = [];
    let sha = outcome.sha;
    for (const originalSha of [...originals].reverse()) {
      assert.notEqual(sha, originalSha);
      const original = readCommit(originalSha);
      const rebased = readCommit(sha);
      assert.equal(rebased.author, original.author);
      assert.equal(rebased.message, original.message);
      assert.notEqual(rebased.committer, original.committer);
      assert.match(rebased.committer, /^maintainer <maintainer@example\.invalid> \d+ \+0000$/);
      assert.equal(rebased.parents.length, 1);
      rewritten.unshift({ sha, ...rebased });
      [sha] = rebased.parents;
    }
    assert.equal(sha, base);
    return rewritten;
  }

  return { store, repo, commit, readCommit, openPull, mergeAndRead };
}

test('linear rebase rewrites every commit, preserving author, message and tree SHA', () => {
  const f = fixture();
  const base = f.commit([], { 'script.sh': 'echo hi\n' }, 'root');
  // The first replay tick would coincide with this imported committer identity.
  const collision = ident('maintainer', 'maintainer@example.invalid', f.store.tsSeconds() + 2);
  const first = f.commit([base], { 'script.sh': ['echo hi\n', '100755'] }, 'Make executable\n', collision);
  const second = f.commit([first], { 'script.sh': 'echo hi\n', 'nested/file': 'new\n' }, 'Add file\n\nDetails\n');
  const rewritten = f.mergeAndRead(base, [first, second]);
  assert.deepEqual(rewritten.map((c) => c.tree), [first, second].map((sha) => f.readCommit(sha).tree));
  assert.equal(rewritten[0].committer, ident('maintainer', 'maintainer@example.invalid', f.store.tsSeconds() - 2));
  assert.equal(rewritten[1].committer, ident('maintainer', 'maintainer@example.invalid', f.store.tsSeconds() - 1));
});

test('divergent rebase preserves base changes in each rewritten tree', () => {
  const f = fixture();
  const root = f.commit([], { shared: 'root' }, 'root');
  const base = f.commit([root], { shared: 'root', upstream: 'base' }, 'Advance base');
  const first = f.commit([root], { shared: 'root', feature: 'one' }, 'Feature one');
  const second = f.commit([first], { shared: 'root', feature: 'two' }, 'Feature two');
  const rewritten = f.mergeAndRead(base, [first, second]);
  const expected = [first, second].map((sha) => {
    const files = listFiles(f.repo, f.readCommit(sha).tree);
    files.set('upstream', listFiles(f.repo, f.readCommit(base).tree).get('upstream'));
    return buildTreeFromFiles(f.repo, files);
  });
  assert.deepEqual(rewritten.map((c) => c.tree), expected);
});

function mergeHistory(divergent) {
  const f = fixture();
  const rootFiles = { shared: 'root', discarded: 'original' };
  const root = f.commit([], rootFiles, 'root');
  const base = divergent ? f.commit([root], { ...rootFiles, upstream: 'base' }, 'Advance base') : root;
  const first = f.commit([root], { ...rootFiles, feature: 'one' }, 'Feature one');
  const side = f.commit([root], { ...rootFiles, discarded: 'side edit', side: 'two' }, 'Side work');
  // The merge keeps the first parent's version of discarded, keeps side's new file,
  // and adds a file of its own. Replaying only first-parent deltas would miss the revert.
  const mergedFiles = { ...rootFiles, feature: 'one', side: 'two', resolution: 'merge only' };
  const merge = f.commit([first, side], mergedFiles, 'Merge side work');
  const head = f.commit([merge], { ...mergedFiles, after: 'three' }, 'After merge');
  const rewritten = f.mergeAndRead(base, [first, side, merge, head]);
  const expectedTrees = [
    { ...rootFiles, feature: 'one' },
    { ...rootFiles, discarded: 'side edit', feature: 'one', side: 'two' },
    mergedFiles,
    { ...mergedFiles, after: 'three' },
  ].map((files) => {
    const entries = new Map(Object.entries(divergent ? { ...files, upstream: 'base' } : files)
      .map(([path, content]) => [path, { sha: writeObject(f.repo, 'blob', Buffer.from(content)), mode: '100644' }]));
    return buildTreeFromFiles(f.repo, entries);
  });
  assert.deepEqual(rewritten.map((c) => c.tree), expectedTrees);
  return { rewritten, snapshot: exportSnapshot(f.store) };
}

test('rebase flattens merge-commit history and retains recorded merge changes', () => {
  mergeHistory(false);
  mergeHistory(true);
});

test('rebase skips commits already reachable from base through a merge parent', () => {
  const f = fixture();
  const root = f.commit([], { shared: 'root' }, 'root');
  const base = f.commit([root], { shared: 'root', upstream: 'base' }, 'Advance base');
  const first = f.commit([root], { shared: 'root', feature: 'one' }, 'Feature one');
  const head = f.commit([first, base], { shared: 'root', feature: 'one', upstream: 'base' }, 'Merge base');
  const rewritten = f.mergeAndRead(base, [first, head]);
  assert.deepEqual(rewritten.map((c) => c.tree), [f.readCommit(head).tree, f.readCommit(head).tree]);
});

test('rebase produces identical SHAs and snapshots on repeated runs', () => {
  assert.deepEqual(mergeHistory(false), mergeHistory(false));
  assert.deepEqual(mergeHistory(true), mergeHistory(true));
});

test('a conflicting later replay leaves objects, refs, pull state, clock and events unchanged', () => {
  const f = fixture();
  const root = f.commit([], { shared: 'root' }, 'root');
  const base = f.commit([root], { shared: 'base' }, 'Advance base');
  const first = f.commit([root], { shared: 'root', feature: 'one' }, 'Clean step');
  const head = f.commit([first], { shared: 'feature', feature: 'one' }, 'Conflicting step');
  const pull = f.openPull(base, head);
  const before = exportSnapshot(f.store);
  assert.deepEqual(performPullMerge(f.store, f.repo, pull, { method: 'rebase' }), { status: 'conflict' });
  assert.deepEqual(exportSnapshot(f.store), before);
});
