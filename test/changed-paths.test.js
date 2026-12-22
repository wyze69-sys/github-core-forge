import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  buildTreeFromFiles, changedPathsForPush, commitsExclusive, listFiles, parseCommit, parseTree,
  reachableCommits, resolveCommit, tipTree, writeCommit, writeObject,
} from '../src/git.ts';
import { Store } from '../src/store.ts';

const zeroOid = '0'.repeat(40);

// Reference implementation: flatten both trees for every introduced commit.
function bruteForce(repo, before, after) {
  if (after === '' || after === zeroOid) return [];
  const hasBefore = before !== '' && before !== zeroOid && resolveCommit(repo, before) !== null;
  const defaultTip = repo.refs.get(`refs/heads/${repo.defaultBranch}`);
  const commits = hasBefore
    ? commitsExclusive(repo, after, before)
    : defaultTip !== undefined && defaultTip !== after
      ? commitsExclusive(repo, after, defaultTip)
      : reachableCommits(repo, after);
  const changed = new Set();
  for (const sha of commits) {
    const obj = repo.objects.get(sha);
    const { tree, parents } = parseCommit(obj.data);
    const current = listFiles(repo, tree);
    const parentTree = parents.length > 0 ? tipTree(repo, parents[0]) : null;
    const previous = parentTree === null ? new Map() : listFiles(repo, parentTree);
    for (const path of new Set([...previous.keys(), ...current.keys()])) {
      if (previous.get(path)?.sha !== current.get(path)?.sha ||
          previous.get(path)?.mode !== current.get(path)?.mode) changed.add(path);
    }
  }
  return [...changed].sort();
}

function fixture() {
  const repo = new Store().createRepo('paths', '', false);
  const identity = 'Test <test@example.com> 0 +0000';
  let count = 0;
  function commitTree(parents, tree) {
    return writeCommit(repo, { tree, parents, author: identity, committer: identity, message: `commit ${++count}` });
  }
  function commit(parents, files) {
    const entries = new Map(Object.entries(files).map(([path, value]) => {
      const [content, mode = '100644'] = Array.isArray(value) ? value : [value];
      return [path, { sha: writeObject(repo, 'blob', Buffer.from(content)), mode }];
    }));
    return commitTree(parents, buildTreeFromFiles(repo, entries));
  }
  function check(before, after, expected) {
    const reference = bruteForce(repo, before, after);
    if (expected !== undefined) assert.deepEqual(reference, expected);
    assert.deepEqual(changedPathsForPush(repo, before, after), reference);
  }
  return { repo, commit, commitTree, check };
}

test('push path sets match brute force across reversions, modes, nested changes and deletions', () => {
  const { repo, commit, check } = fixture();
  const original = {
    'keep/deep/file': 'same',
    'src/secret': 'original',
    'script.sh': 'echo hi',
    'link': ['target', '120000'],
    'deleted/deep/a': 'a',
    'deleted/deep/b': 'b',
    'swap': 'old file',
    'replace/child': 'old dir',
    'swap.txt': 'same',
  };
  const base = commit([], original);
  repo.refs.set('refs/heads/main', base);
  const edited = commit([base], {
    ...original, 'src/secret': 'edited', 'script.sh': ['echo hi', '100755'],
    'link': ['target', '100644'], 'added/nested/file': 'temporary',
  });
  const replacement = {
    'keep/deep/file': 'same',
    'src/secret': 'original',
    'script.sh': 'echo hi',
    'link': ['target', '120000'],
    'swap/child/deep': 'new dir',
    'replace': 'new file',
    'swap.txt': 'same',
  };
  const reverted = commit([edited], replacement);
  const noOp = commit([reverted], replacement);
  check(base, noOp, [
    'added/nested/file', 'deleted/deep/a', 'deleted/deep/b', 'link',
    'replace', 'replace/child', 'script.sh', 'src/secret', 'swap', 'swap/child/deep',
  ]);
  check(reverted, noOp, []);
  check(base, edited, ['added/nested/file', 'link', 'script.sh', 'src/secret']);
  check(edited, reverted);
  check(zeroOid, noOp);
  check('', noOp);
  check('f'.repeat(40), noOp);
  check(noOp, zeroOid, []);
  check(noOp, '', []);
  check(noOp, noOp, []);
  const empty = commit([noOp], {});
  check(noOp, empty, Object.keys(replacement).sort());

  // New repository and new default-branch tip include root commit evidence.
  repo.refs.clear();
  check(zeroOid, base, Object.keys(original).sort());
  repo.refs.set('refs/heads/main', base);
  check(zeroOid, base, Object.keys(original).sort());
});

test('push path sets match brute force for merge and divergent histories', () => {
  const { repo, commit, check } = fixture();
  const root = commit([], { 'shared/file': 'root', 'reverted': 'original' });
  const main = commit([root], { 'shared/file': 'main', 'reverted': 'original', 'main': '1' });
  const side = commit([root], { 'shared/file': 'side', 'reverted': 'edited', 'side': '1' });
  const merge = commit([side, main], {
    'shared/file': 'side', 'reverted': 'original', 'side': '1', 'main': '1', 'resolution': '1',
  });
  repo.refs.set('refs/heads/main', main);
  check(main, merge, ['main', 'resolution', 'reverted', 'shared/file', 'side']);
  check(root, merge);
  check(side, merge);
  check(main, side, ['reverted', 'shared/file', 'side']);
  check(zeroOid, merge);
});

test('push path sets preserve flattening semantics for colliding decoded Git names', () => {
  const { repo, commitTree, check } = fixture();
  const first = writeObject(repo, 'blob', Buffer.from('first'));
  const second = writeObject(repo, 'blob', Buffer.from('second'));
  const changed = writeObject(repo, 'blob', Buffer.from('changed'));
  function rawTree(a, b) {
    return writeObject(repo, 'tree', Buffer.concat([
      Buffer.from('100644 '), Buffer.from([0xfe, 0]), Buffer.from(a, 'hex'),
      Buffer.from('100644 '), Buffer.from([0xff, 0]), Buffer.from(b, 'hex'),
    ]));
  }
  const base = commitTree([], rawTree(first, second));
  const hiddenEdit = commitTree([base], rawTree(changed, second));
  const visibleEdit = commitTree([hiddenEdit], rawTree(changed, first));
  check(base, hiddenEdit, []);
  check(base, visibleEdit, ['\ufffd']);
});

test('push traversal skips identical nested subtree objects', () => {
  const { repo, commit } = fixture();
  const base = commit([], {
    'nested/keep/a': 'unchanged', 'nested/keep/b': 'unchanged', 'nested/change/file': 'old',
  });
  const head = commit([base], {
    'nested/keep/a': 'unchanged', 'nested/keep/b': 'unchanged', 'nested/change/file': 'new',
  });
  const expected = bruteForce(repo, base, head);
  const root = parseTree(repo.objects.get(tipTree(repo, base)).data);
  const nested = parseTree(repo.objects.get(root.find((entry) => entry.name === 'nested').sha).data);
  const keep = nested.find((entry) => entry.name === 'keep').sha;
  const get = repo.objects.get.bind(repo.objects);
  let reads = 0;
  repo.objects.get = (sha) => {
    if (sha === keep) reads += 1;
    return get(sha);
  };
  assert.deepEqual(changedPathsForPush(repo, base, head), expected);
  assert.equal(reads, 0);
});
