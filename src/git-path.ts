// Virtual Git paths are UTF-8 repository-relative names, with '/' as the only
// separator. Validate the supplied name without rewriting it.
function componentError(name: string): string | null {
  if (name === '' || name === '.' || name === '..') return 'empty, dot or parent-directory component';
  if (/[\x00-\x1f\x7f/\\]/.test(name)) return 'control character or invalid separator';
  if (Buffer.from(name, 'utf8').toString('utf8') !== name) return 'invalid Unicode';
  // Git fsck also rejects case-insensitive, NTFS and HFS aliases of .git.
  const hfsName = name.replace(/[\u200c-\u200f\u202a-\u202e\u206a-\u206f\ufeff]/g, '');
  if (/^(?:\.git|git~1)[. ]*(?:$|:)/i.test(name) || /^\.git$/i.test(hfsName)) return 'reserved .git component';
  return null;
}

export function gitPathError(path: unknown): string | null {
  if (typeof path !== 'string') return 'Invalid Git path: expected a string';
  for (const name of path.split('/')) {
    const error = componentError(name);
    if (error !== null) return `Invalid Git path ${JSON.stringify(path)}: ${error}`;
  }
  return null;
}

export function assertGitPath(path: string): void {
  const error = gitPathError(path);
  if (error !== null) throw new Error(error);
}

/** Audit raw tree entries before admitting an object from any source. */
export function treePathError(data: Buffer): string | null {
  const names = new Set<string>();
  let offset = 0;
  while (offset < data.length) {
    const space = data.indexOf(0x20, offset);
    const nul = data.indexOf(0, offset);
    if (space <= offset || nul <= space || nul + 21 > data.length || !/^[0-7]+$/.test(data.subarray(offset, space).toString('latin1'))) {
      return 'Invalid Git tree: malformed entry';
    }
    const rawName = data.subarray(space + 1, nul);
    const name = rawName.toString('utf8');
    if (!Buffer.from(name).equals(rawName)) return 'Invalid Git tree: non-UTF-8 entry name';
    const error = componentError(name);
    if (error !== null) return `Invalid Git tree entry ${JSON.stringify(name)}: ${error}`;
    if (names.has(name)) return `Invalid Git tree: duplicate entry ${JSON.stringify(name)}`;
    names.add(name);
    offset = nul + 21;
  }
  return null;
}
