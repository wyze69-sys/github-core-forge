// In-process push traversal benchmark. Run before and after changes with
// node scripts/bench-changed-paths.mjs (no server or TCP required).
import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import { buildTreeFromFiles, changedPathsForPush, writeCommit, writeObject } from '../src/git.ts';
import { Store } from '../src/store.ts';

const filesPerGroup = 10;
const groupsPerDir = 10;
const filesPerDir = filesPerGroup * groupsPerDir;
const identity = 'Bench <bench@example.com> 0 +0000';
const name = (prefix, index) => prefix + String(index).padStart(3, '0');
const dirEntryBytes = Buffer.byteLength('40000 dir000\0') + 20;
const groupEntryBytes = Buffer.byteLength('40000 group000\0') + 20;

function directoryTree(repo, children, prefix) {
  return writeObject(repo, 'tree', Buffer.concat(children.flatMap((sha, index) => [
    Buffer.from(`40000 ${name(prefix, index)}\0`),
    Buffer.from(sha, 'hex'),
  ])));
}

function fixture(commitCount, fileCount, changesPerCommit) {
  const repo = new Store().createRepo('bench', '', false);
  const initialBlob = writeObject(repo, 'blob', Buffer.from('initial'));
  const files = Array.from({ length: fileCount / filesPerGroup }, () =>
    new Map(Array.from({ length: filesPerGroup }, (_, i) => [
      name('file', i), { sha: initialBlob, mode: '100644' },
    ])));
  const groups = files.map((entries) => buildTreeFromFiles(repo, entries));
  const dirs = Array.from({ length: fileCount / filesPerDir }, (_, i) =>
    directoryTree(repo, groups.slice(i * groupsPerDir, (i + 1) * groupsPerDir), 'group'));
  const commit = (parent, index) => writeCommit(repo, {
    tree: directoryTree(repo, dirs, 'dir'),
    parents: parent === null ? [] : [parent],
    author: identity,
    committer: identity,
    message: `commit ${index}`,
  });
  const before = commit(null, 0);
  repo.refs.set('refs/heads/main', before);
  let after = before;
  const expected = new Set();

  for (let i = 0; i < commitCount; i += 1) {
    const blob = writeObject(repo, 'blob', Buffer.from(`change ${i}`));
    const dirtyGroups = new Set();
    const dirtyDirs = new Set();
    for (let j = 0; j < changesPerCommit; j += 1) {
      // Spread changes across directories and rotate the starting file each commit.
      const index = (i + j * 101) % fileCount;
      const group = Math.floor(index / filesPerGroup);
      const dir = Math.floor(group / groupsPerDir);
      const file = name('file', index % filesPerGroup);
      files[group].set(file, { sha: blob, mode: '100644' });
      dirtyGroups.add(group);
      dirtyDirs.add(dir);
      expected.add(`${name('dir', dir)}/${name('group', group % groupsPerDir)}/${file}`);
    }
    for (const group of dirtyGroups) groups[group] = buildTreeFromFiles(repo, files[group]);
    for (const dir of dirtyDirs) {
      dirs[dir] = directoryTree(repo, groups.slice(dir * groupsPerDir, (dir + 1) * groupsPerDir), 'group');
    }
    after = commit(after, i + 1);
  }

  return { repo, before, after, expected: [...expected].sort() };
}

function measure(commitCount, fileCount, changesPerCommit) {
  const { repo, before, after, expected } = fixture(commitCount, fileCount, changesPerCommit);
  let fileEntriesRead = 0;
  let directoryEntriesRead = 0;
  const get = repo.objects.get.bind(repo.objects);
  repo.objects.get = (sha) => {
    const obj = get(sha);
    if (obj?.type === 'tree') {
      // All fixture trees contain either fixed-width file or directory entries.
      // Both sides have identical path names, so two leaf entries are read
      // per compared file path. Directory counts also include traversal.
      if (obj.data[0] === 0x31) fileEntriesRead += filesPerGroup;
      else directoryEntriesRead += obj.data.length / (obj.data[6] === 0x64 ? dirEntryBytes : groupEntryBytes);
    }
    return obj;
  };

  const start = performance.now();
  const actual = changedPathsForPush(repo, before, after);
  const durationMs = performance.now() - start;
  assert.deepEqual(actual, expected);
  console.log(JSON.stringify({
    commits: commitCount,
    files: fileCount,
    changesPerCommit,
    durationMs: Math.round(durationMs),
    filePathsCompared: fileEntriesRead / 2,
    directoryEntryPairsRead: directoryEntriesRead / 2,
    changedPaths: actual.length,
  }));
}

for (const args of [
  [1_000, 1_000, 1],
  [1_000, 10_000, 1],
  [10_000, 10_000, 1],
  [1_000, 10_000, 100],
]) {
  measure(...args);
}
