// CLI-only repository importer. Shells out to the local `git` binary so the
// forge server itself stays zero-dependency.

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { gunzipSync } from 'node:zlib';
import { assertGitPath, treePathError } from './git-path.ts';

const PACKAGE_VERSION: string = (() => {
  const pkgPath = new URL('../package.json', import.meta.url);
  const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8')) as { version?: string };
  return pkg.version ?? '0.0.0';
})();

export const DEFAULT_MAX_IMPORT_BYTES = 200 * 1024 * 1024;

export interface ParsedSource {
  kind: 'github' | 'url' | 'local';
  cloneUrl: string;
  defaultName: string;
  github?: { owner: string; repo: string };
}

export interface ImportRepoOptions {
  source: string;
  forgeUrl: string;
  name?: string;
  branch?: string;
  depth?: number;
  maxSizeBytes?: number;
  forgeToken?: string;
  githubToken?: string;
  gitAvailable?: boolean;
  tarballUrl?: string;
  fetchFn?: typeof fetch;
}

export interface ImportRepoResult {
  ok: true;
  source: string;
  repo: string;
  name: string;
  default_branch: string;
  branches: string[];
  tags: string[];
  mirror_bytes: number;
  mode?: 'git' | 'tarball';
  warnings?: string[];
}

const GITHUB_SPEC_RE = /^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)$/;
const SCP_URL_RE = /^[^/\\]+@[^:]+:.+/;
const SIZE_RE = /^(\d+(?:\.\d+)?)(B|KB|MB|GB)?$/i;

function stripGitSuffix(name: string): string {
  return name.replace(/\.git$/i, '');
}

export function parseSource(raw: string): ParsedSource {
  const trimmed = raw.trim();
  const ghMatch = GITHUB_SPEC_RE.exec(trimmed);
  if (ghMatch !== null && !fs.existsSync(trimmed)) {
    const owner = ghMatch[1] as string;
    const repo = ghMatch[2] as string;
    return {
      kind: 'github',
      cloneUrl: `https://github.com/${owner}/${repo}.git`,
      defaultName: stripGitSuffix(repo),
      github: { owner, repo },
    };
  }
  if (trimmed.includes('://') || SCP_URL_RE.test(trimmed)) {
    const cleaned = trimmed.replace(/[\\/]+$/, '');
    const sepIdx = Math.max(cleaned.lastIndexOf('/'), cleaned.lastIndexOf(':'));
    const last = sepIdx >= 0 ? cleaned.slice(sepIdx + 1) : cleaned;
    return {
      kind: 'url',
      cloneUrl: trimmed,
      defaultName: stripGitSuffix(last),
    };
  }
  return {
    kind: 'local',
    cloneUrl: trimmed,
    defaultName: stripGitSuffix(path.basename(trimmed.replace(/[\\/]+$/, ''))),
  };
}

export function parseSizeLimit(raw: string): number {
  const match = SIZE_RE.exec(raw.trim());
  if (match === null) {
    throw new Error(`invalid --max-size: "${raw}" (expected e.g. 200, 200MB, 500KB, 1GB)`);
  }
  const value = Number(match[1]);
  const unit = (match[2] ?? 'MB').toUpperCase();
  const mult = unit === 'B' ? 1 : unit === 'KB' ? 1024 : unit === 'GB' ? 1024 * 1024 * 1024 : 1024 * 1024;
  const bytes = Math.floor(value * mult);
  if (!Number.isFinite(value) || value <= 0 || bytes <= 0) {
    throw new Error(`invalid --max-size: "${raw}" (must be positive)`);
  }
  return bytes;
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

function measureDirBytes(dir: string): number {
  let total = 0;
  for (const entry of fs.readdirSync(dir)) {
    const full = path.join(dir, entry);
    const stat = fs.lstatSync(full);
    if (stat.isDirectory()) total += measureDirBytes(full);
    else total += stat.size;
  }
  return total;
}

function runGit(args: string[], opts: { cwd?: string; allowFail?: boolean } = {}): { status: number; stdout: string; stderr: string } {
  const res = spawnSync('git', args, {
    cwd: opts.cwd,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
  });
  if (res.error) {
    const code = (res.error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') throw new Error('git binary not found in PATH (required for import)');
    throw new Error(`git failed to execute: ${res.error.message}`);
  }
  const status = res.status ?? 1;
  const stdout = res.stdout ?? '';
  const stderr = res.stderr ?? '';
  if (status !== 0 && !opts.allowFail) {
    const detail = stderr.trim() || stdout.trim() || `exit code ${status}`;
    throw new Error(`git ${args[0] ?? ''} failed: ${detail}`);
  }
  return { status, stdout, stderr };
}

/** Inspect every mirrored tree, including historical and unreachable objects. */
function auditMirrorTrees(mirrorDir: string): void {
  const listing = runGit(['-C', mirrorDir, 'cat-file', '--batch-all-objects', '--batch-check=%(objectname) %(objecttype)']);
  const trees = listing.stdout.split('\n').filter((line) => line.endsWith(' tree')).map((line) => line.split(' ')[0]);
  for (let i = 0; i < trees.length; i += 256) {
    const batch = trees.slice(i, i + 256);
    const result = spawnSync('git', ['-C', mirrorDir, 'cat-file', '--batch'], {
      input: `${batch.join('\n')}\n`, maxBuffer: 64 * 1024 * 1024,
    });
    if (result.error || result.status !== 0) throw new Error('Failed to inspect imported Git trees');
    let offset = 0;
    for (const sha of batch) {
      const end = result.stdout.indexOf(0x0a, offset);
      const header = result.stdout.subarray(offset, end).toString('ascii').split(' ');
      const size = Number(header[2]);
      if (end < offset || header[0] !== sha || header[1] !== 'tree' || !Number.isSafeInteger(size) || size < 0 || end + 1 + size >= result.stdout.length) {
        throw new Error(`Failed to inspect imported Git tree ${sha}`);
      }
      const error = treePathError(result.stdout.subarray(end + 1, end + 1 + size));
      if (error !== null) throw new Error(`Imported tree ${sha}: ${error}`);
      offset = end + 2 + size;
    }
  }
}

function forgeAuthArgs(forgeToken: string): string[] {
  return forgeToken !== '' ? ['-c', `http.extraHeader=Authorization: Bearer ${forgeToken}`] : [];
}

async function forgeFetch(
  baseUrl: string,
  method: string,
  reqPath: string,
  forgeToken: string,
  body?: unknown,
  fetchFn: typeof fetch = fetch,
): Promise<{ status: number; data: unknown; text: string }> {
  const headers: Record<string, string> = {};
  if (body !== undefined) headers['content-type'] = 'application/json';
  if (forgeToken !== '') headers.authorization = `Bearer ${forgeToken}`;
  const res = await fetchFn(`${baseUrl}${reqPath}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let data: unknown = text;
  if (text.trim() !== '') {
    try {
      data = JSON.parse(text);
    } catch {
      data = text;
    }
  }
  return { status: res.status, data, text };
}

function errorMessage(status: number, data: unknown, text: string): string {
  if (typeof data === 'object' && data !== null && 'message' in data) {
    return `HTTP ${status}: ${String((data as { message: unknown }).message)}`;
  }
  return `HTTP ${status}: ${text.trim()}`;
}

function isGitAvailable(): boolean {
  const res = spawnSync('git', ['--version'], { stdio: 'ignore' });
  return res.error === undefined && res.status === 0;
}

function readTarString(buf: Buffer, start: number, end: number): string {
  const slice = buf.subarray(start, end);
  const nul = slice.indexOf(0);
  return (nul === -1 ? slice : slice.subarray(0, nul)).toString('utf8');
}

function parsePaxPath(data: Buffer): string | null {
  const text = data.toString('utf8');
  let i = 0;
  while (i < text.length) {
    const sp = text.indexOf(' ', i);
    if (sp === -1) break;
    const len = Number(text.slice(i, sp));
    if (!Number.isInteger(len) || len <= 0) break;
    const rec = text.slice(sp + 1, i + len).replace(/\n$/, '');
    if (rec.startsWith('path=')) return rec.slice(5);
    i += len;
  }
  return null;
}

export function extractTarGz(gzBuf: Buffer, maxTotalBytes: number): { path: string; content: Buffer }[] {
  const tar = gunzipSync(gzBuf);
  const files: { path: string; content: Buffer }[] = [];
  let offset = 0;
  let totalBytes = 0;
  let nextPathOverride: string | null = null;

  while (offset + 512 <= tar.length) {
    const header = tar.subarray(offset, offset + 512);
    offset += 512;
    if (header.every((b) => b === 0)) break;

    const rawName = readTarString(header, 0, 100);
    const sizeText = readTarString(header, 124, 136).trim();
    const size = sizeText === '' ? 0 : parseInt(sizeText, 8);
    if (!Number.isFinite(size) || size < 0) throw new Error('invalid tar entry size');
    const typeFlag = header[156] === 0 ? '0' : String.fromCharCode(header[156] as number);
    const prefix = readTarString(header, 345, 500);
    const dataEnd = offset + size;
    const data = tar.subarray(offset, dataEnd);
    offset += Math.ceil(size / 512) * 512;

    if (typeFlag === 'L') {
      nextPathOverride = data.toString('utf8').replace(/\0+$/, '');
      continue;
    }
    if (typeFlag === 'x') {
      const paxPath = parsePaxPath(data);
      if (paxPath !== null) nextPathOverride = paxPath;
      continue;
    }
    if (typeFlag === 'g') {
      continue;
    }

    const combined = nextPathOverride ?? (prefix !== '' ? `${prefix}/${rawName}` : rawName);
    nextPathOverride = null;

    if (typeFlag !== '0') continue;

    // GitHub tarballs have one top-level directory. Validate both the
    // wrapper and the relative file name before dropping the wrapper.
    assertGitPath(combined);
    const slash = combined.indexOf('/');
    if (slash === -1) throw new Error('Invalid tarball: missing top-level directory');
    const rel = combined.slice(slash + 1);

    totalBytes += size;
    if (totalBytes > maxTotalBytes) {
      throw new Error(
        `extracted tarball size ${formatBytes(totalBytes)} exceeds limit ${formatBytes(maxTotalBytes)} (use --max-size to adjust)`,
      );
    }
    files.push({ path: rel, content: Buffer.from(data) });
  }

  files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return files;
}

async function importGitHubTarball(opts: {
  source: string;
  gh: { owner: string; repo: string };
  baseUrl: string;
  encOwner: string;
  encRepo: string;
  forgeOwner: string;
  targetName: string;
  branch?: string;
  maxSizeBytes: number;
  forgeToken: string;
  githubToken: string;
  tarballUrl?: string;
  fetchFn: typeof fetch;
}): Promise<ImportRepoResult> {
  const { gh, baseUrl, encOwner, encRepo, forgeOwner, targetName, maxSizeBytes, forgeToken, githubToken, fetchFn } = opts;
  let ref = opts.branch ?? '';
  if (ref === '') {
    const metaUrl = `https://api.github.com/repos/${encodeURIComponent(gh.owner)}/${encodeURIComponent(gh.repo)}`;
    const metaRes = await fetchFn(metaUrl, { headers: githubHeaders(githubToken) });
    if (!metaRes.ok) {
      const text = await metaRes.text();
      if (isRateLimitResponse(metaRes.status, metaRes.headers, text)) {
        const resetAt = formatRateLimitReset(metaRes.headers);
        throw new Error(`GitHub API rate limit hit (resets ${resetAt}). Set GITHUB_TOKEN for higher limits.`);
      }
      throw new Error(`GitHub API HTTP ${metaRes.status} for ${metaUrl}: ${text.trim()}`);
    }
    const meta = await metaRes.json() as { default_branch?: string };
    ref = meta.default_branch && meta.default_branch !== '' ? meta.default_branch : 'main';
  }

  const tarUrl = opts.tarballUrl ?? `https://codeload.github.com/${encodeURIComponent(gh.owner)}/${encodeURIComponent(gh.repo)}/tar.gz/${encodeURIComponent(ref)}`;
  const tarHeaders: Record<string, string> = { 'user-agent': `github-core-forge/${PACKAGE_VERSION}` };
  if (githubToken !== '' && tarUrl.startsWith('https://codeload.github.com/')) {
    tarHeaders.authorization = `Bearer ${githubToken}`;
  }
  const tarRes = await fetchFn(tarUrl, { headers: tarHeaders });
  if (!tarRes.ok) {
    const text = await tarRes.text();
    if (isRateLimitResponse(tarRes.status, tarRes.headers, text)) {
      const resetAt = formatRateLimitReset(tarRes.headers);
      throw new Error(`GitHub tarball rate limit hit (resets ${resetAt}). Set GITHUB_TOKEN for higher limits.`);
    }
    throw new Error(`failed to download tarball (${tarUrl}): HTTP ${tarRes.status}`);
  }
  const tarGzBuf = Buffer.from(await tarRes.arrayBuffer());
  if (tarGzBuf.length > maxSizeBytes) {
    throw new Error(
      `import size ${formatBytes(tarGzBuf.length)} exceeds limit ${formatBytes(maxSizeBytes)} (use --max-size to adjust)`,
    );
  }

  const files = extractTarGz(tarGzBuf, maxSizeBytes);
  const createRes = await forgeFetch(baseUrl, 'POST', '/api/v3/user/repos', forgeToken, {
    name: targetName,
    default_branch: ref,
  }, fetchFn);
  if (createRes.status < 200 || createRes.status >= 300) {
    throw new Error(errorMessage(createRes.status, createRes.data, createRes.text));
  }

  try {
    for (const file of files) {
      const encodedPath = file.path.split('/').map(encodeURIComponent).join('/');
      const putRes = await forgeFetch(
        baseUrl,
        'PUT',
        `/api/v3/repos/${encOwner}/${encRepo}/contents/${encodedPath}`,
        forgeToken,
        {
          branch: ref,
          message: 'import from tarball',
          content: file.content.toString('base64'),
        },
        fetchFn,
      );
      if (putRes.status < 200 || putRes.status >= 300) {
        throw new Error(errorMessage(putRes.status, putRes.data, putRes.text));
      }
    }
  } catch (err) {
    try {
      await forgeFetch(baseUrl, 'DELETE', `/api/v3/repos/${encOwner}/${encRepo}`, forgeToken, undefined, fetchFn);
    } catch {
      // Best-effort cleanup of partially imported repository.
    }
    throw err;
  }

  return {
    ok: true,
    source: opts.source,
    repo: `${forgeOwner}/${targetName}`,
    name: targetName,
    default_branch: ref,
    branches: [ref],
    tags: [],
    mirror_bytes: tarGzBuf.length,
    mode: 'tarball',
    warnings: [
      'git not found on PATH; imported via GitHub tarball fallback (commit history, other branches, and tags were not preserved)',
    ],
  };
}

export async function importRepo(opts: ImportRepoOptions): Promise<ImportRepoResult> {
  const parsed = parseSource(opts.source);
  const targetName = opts.name ?? parsed.defaultName;
  if (targetName === '' || targetName.includes('/') || targetName.includes('\\')) {
    throw new Error(`invalid target repository name: "${targetName}"`);
  }
  const baseUrl = opts.forgeUrl.replace(/\/+$/, '');
  const forgeToken = opts.forgeToken ?? '';
  const githubToken = opts.githubToken ?? '';
  const maxSizeBytes = opts.maxSizeBytes ?? DEFAULT_MAX_IMPORT_BYTES;
  const fetchFn = opts.fetchFn ?? fetch;

  // Identify forge owner and ensure target repo name does not already exist.
  const userRes = await forgeFetch(baseUrl, 'GET', '/api/v3/user', forgeToken, undefined, fetchFn);
  if (userRes.status < 200 || userRes.status >= 300) {
    throw new Error(errorMessage(userRes.status, userRes.data, userRes.text));
  }
  const forgeOwner = (userRes.data as { login?: string }).login ?? 'viewer';
  const encOwner = encodeURIComponent(forgeOwner);
  const encRepo = encodeURIComponent(targetName);

  const checkRes = await forgeFetch(baseUrl, 'GET', `/api/v3/repos/${encOwner}/${encRepo}`, forgeToken, undefined, fetchFn);
  if (checkRes.status === 200) {
    throw new Error(`repository "${targetName}" already exists in the forge (use --name <other> to choose another name)`);
  }
  if (checkRes.status !== 404) {
    throw new Error(errorMessage(checkRes.status, checkRes.data, checkRes.text));
  }

  const hasGit = opts.gitAvailable ?? isGitAvailable();
  if (!hasGit) {
    if (parsed.kind !== 'github' || !parsed.github) {
      throw new Error(
        'git is not installed or not on PATH. Install Git (https://git-scm.com/downloads) to import non-GitHub repositories.',
      );
    }
    return importGitHubTarball({
      source: opts.source,
      gh: parsed.github,
      baseUrl,
      encOwner,
      encRepo,
      forgeOwner,
      targetName,
      branch: opts.branch,
      maxSizeBytes,
      forgeToken,
      githubToken,
      tarballUrl: opts.tarballUrl,
      fetchFn,
    });
  }

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-import-'));
  const mirrorDir = path.join(tmpDir, 'repo.git');
  let repoCreated = false;
  try {
    // 1. Mirror clone source (never send FORGE_SHOP_TOKEN or GITHUB_TOKEN here).
    const cloneArgs = opts.branch
      ? ['clone', '--bare', '--single-branch', '--branch', opts.branch]
      : ['clone', '--mirror'];
    if (opts.depth !== undefined) cloneArgs.push('--depth', String(opts.depth));
    cloneArgs.push(parsed.cloneUrl, mirrorDir);
    runGit(cloneArgs);

    // 2. Enforce mirror size cap before pushing into the in-memory forge.
    const mirrorBytes = measureDirBytes(mirrorDir);
    if (mirrorBytes > maxSizeBytes) {
      throw new Error(
        `import size ${formatBytes(mirrorBytes)} exceeds limit ${formatBytes(maxSizeBytes)} (use --max-size or --depth to adjust)`,
      );
    }

    auditMirrorTrees(mirrorDir);

    // 3. Read default branch and refs from the mirror.
    const sym = runGit(['-C', mirrorDir, 'symbolic-ref', '--short', 'HEAD'], { allowFail: true });
    const defaultBranch = sym.status === 0 && sym.stdout.trim() !== ''
      ? sym.stdout.trim()
      : (opts.branch ?? 'main');

    const showRef = runGit(['-C', mirrorDir, 'show-ref'], { allowFail: true });
    const mirrorRefs = new Map<string, string>();
    const branches: string[] = [];
    const tags: string[] = [];
    if (showRef.status === 0) {
      for (const line of showRef.stdout.split(/\r?\n/)) {
        if (line === '') continue;
        const space = line.indexOf(' ');
        if (space === -1) continue;
        const sha = line.slice(0, space);
        const ref = line.slice(space + 1);
        if (ref.startsWith('refs/heads/')) {
          mirrorRefs.set(ref, sha);
          branches.push(ref.slice('refs/heads/'.length));
        } else if (ref.startsWith('refs/tags/')) {
          mirrorRefs.set(ref, sha);
          tags.push(ref.slice('refs/tags/'.length));
        }
      }
    }
    branches.sort();
    tags.sort();

    // 4. Create target repository in the forge.
    const createRes = await forgeFetch(baseUrl, 'POST', '/api/v3/user/repos', forgeToken, {
      name: targetName,
      default_branch: defaultBranch,
    });
    if (createRes.status < 200 || createRes.status >= 300) {
      throw new Error(errorMessage(createRes.status, createRes.data, createRes.text));
    }
    repoCreated = true;

    // 5. Push mirror to the forge smart HTTP endpoint.
    const forgeGitUrl = `${baseUrl}/${encOwner}/${encRepo}.git`;
    runGit(['-C', mirrorDir, ...forgeAuthArgs(forgeToken), 'push', '--mirror', forgeGitUrl]);

    // 6. Verify all branch and tag refs landed with matching SHAs.
    const lsRemote = runGit([...forgeAuthArgs(forgeToken), 'ls-remote', forgeGitUrl]);
    const remoteRefs = new Map<string, string>();
    for (const line of lsRemote.stdout.split(/\r?\n/)) {
      if (line === '') continue;
      const tab = line.indexOf('\t');
      if (tab === -1) continue;
      const sha = line.slice(0, tab);
      const ref = line.slice(tab + 1);
      if (ref === 'HEAD' || ref.endsWith('^{}')) continue;
      remoteRefs.set(ref, sha);
    }
    const missing: string[] = [];
    for (const [ref, sha] of mirrorRefs) {
      const actual = remoteRefs.get(ref);
      if (actual !== sha) {
        missing.push(`${ref} (expected ${sha.slice(0, 7)}, got ${actual ? actual.slice(0, 7) : 'missing'})`);
      }
    }
    if (missing.length > 0) {
      throw new Error(`ref verification failed after push: ${missing.join(', ')}`);
    }

    return {
      ok: true,
      source: opts.source,
      repo: `${forgeOwner}/${targetName}`,
      name: targetName,
      default_branch: defaultBranch,
      branches,
      tags,
      mirror_bytes: mirrorBytes,
    };
  } catch (err) {
    if (repoCreated) {
      try {
        await forgeFetch(baseUrl, 'DELETE', `/api/v3/repos/${encOwner}/${encRepo}`, forgeToken);
      } catch {
        // Best-effort cleanup of partially imported repository.
      }
    }
    throw err;
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

export interface ImportIssuesOptions {
  owner: string;
  repo: string;
  forgeUrl: string;
  forgeOwner: string;
  forgeRepo: string;
  forgeBranches: Set<string>;
  issueState?: 'open' | 'all';
  githubToken?: string;
  forgeToken?: string;
  fetchFn?: typeof fetch;
}

export interface ImportIssuesResult {
  imported: number;
  prs_imported: number;
  prs_skipped: number;
  comments_imported: number;
  comments_skipped: number;
  labels_created: number;
  warnings: string[];
}

interface GitHubLabel {
  name?: string;
  color?: string;
  description?: string | null;
}

interface GitHubIssue {
  number: number;
  title?: string;
  body?: string | null;
  state?: string;
  draft?: boolean;
  labels?: (string | GitHubLabel)[];
  comments?: number;
  pull_request?: unknown;
  user?: { login?: string } | null;
  created_at?: string;
  html_url?: string;
}

interface GitHubPullRef {
  ref?: string;
  sha?: string;
  repo?: { full_name?: string } | null;
}

interface GitHubPull {
  number: number;
  head?: GitHubPullRef;
  base?: GitHubPullRef;
  state?: string;
  draft?: boolean;
  merged_at?: string | null;
}

interface GitHubComment {
  issue_url?: string;
  body?: string | null;
  user?: { login?: string } | null;
  created_at?: string;
  html_url?: string;
}

export function appendProvenance(
  body: string | null | undefined,
  meta: { login?: string; createdAt?: string; htmlUrl?: string },
): string {
  const login = meta.login || 'unknown';
  const date = (meta.createdAt ?? '').slice(0, 10) || 'unknown-date';
  const footer = meta.htmlUrl
    ? `---\nOriginally by @${login} on ${date} · ${meta.htmlUrl}`
    : `---\nOriginally by @${login} on ${date}`;
  const text = body ?? '';
  if (text.trim() === '') return footer;
  return `${text.trimEnd()}\n\n${footer}`;
}

const MAX_GITHUB_PAGES = 50;

function parseNextLink(header: string | null): string | null {
  if (!header) return null;
  const match = /<([^>]+)>;\s*rel="next"/i.exec(header);
  return match?.[1] ?? null;
}

class RateLimitError extends Error {
  resetAt: string;
  constructor(resetAt: string, url: string) {
    super(`GitHub API rate limit hit for ${url} (resets ${resetAt}). Set GITHUB_TOKEN for higher limits.`);
    this.resetAt = resetAt;
  }
}

function formatRateLimitReset(headers: Headers): string {
  const reset = headers.get('x-ratelimit-reset');
  if (reset !== null && /^\d+$/.test(reset.trim())) {
    const ms = Number(reset.trim()) * 1000;
    if (Number.isFinite(ms)) return new Date(ms).toISOString();
  }
  const retryAfter = headers.get('retry-after');
  if (retryAfter !== null && /^\d+$/.test(retryAfter.trim())) {
    return `in ${retryAfter.trim()}s`;
  }
  return 'unknown';
}

function isRateLimitResponse(status: number, headers: Headers, bodyText: string): boolean {
  if (status === 429) return true;
  if (status !== 403) return false;
  if (headers.get('x-ratelimit-remaining') === '0') return true;
  if (headers.has('retry-after')) return true;
  return /rate limit/i.test(bodyText);
}

function githubHeaders(githubToken: string): Record<string, string> {
  const headers: Record<string, string> = {
    accept: 'application/vnd.github+json',
    'x-github-api-version': '2022-11-28',
    'user-agent': `github-core-forge/${PACKAGE_VERSION}`,
  };
  if (githubToken !== '') headers.authorization = `Bearer ${githubToken}`;
  return headers;
}

async function fetchGitHubPages<T>(
  initialUrl: string,
  githubToken: string,
  fetchFn: typeof fetch,
): Promise<T[]> {
  const items: T[] = [];
  let nextUrl: string | null = initialUrl;
  let pages = 0;
  while (nextUrl !== null && pages < MAX_GITHUB_PAGES) {
    pages += 1;
    const res = await fetchFn(nextUrl, { headers: githubHeaders(githubToken) });
    if (!res.ok) {
      const text = await res.text();
      if (isRateLimitResponse(res.status, res.headers, text)) {
        throw new RateLimitError(formatRateLimitReset(res.headers), nextUrl);
      }
      let detail = text.trim();
      try {
        const parsed = JSON.parse(text) as { message?: string };
        if (parsed.message) detail = parsed.message;
      } catch {
        // Keep raw body text.
      }
      throw new Error(`GitHub API HTTP ${res.status} for ${nextUrl}: ${detail}`);
    }
    const page = await res.json() as unknown;
    if (!Array.isArray(page)) {
      throw new Error(`GitHub API returned non-array payload for ${nextUrl}`);
    }
    items.push(...(page as T[]));
    nextUrl = parseNextLink(res.headers.get('link'));
  }
  return items;
}

export async function importGitHubIssues(opts: ImportIssuesOptions): Promise<ImportIssuesResult> {
  const fetchFn = opts.fetchFn ?? fetch;
  const githubToken = opts.githubToken ?? '';
  const forgeToken = opts.forgeToken ?? '';
  const issueState = opts.issueState ?? 'all';
  const baseUrl = opts.forgeUrl.replace(/\/+$/, '');
  const encGhOwner = encodeURIComponent(opts.owner);
  const encGhRepo = encodeURIComponent(opts.repo);
  const encForgeOwner = encodeURIComponent(opts.forgeOwner);
  const encForgeRepo = encodeURIComponent(opts.forgeRepo);
  const forgeRepoPath = `/api/v3/repos/${encForgeOwner}/${encForgeRepo}`;
  const sourceRepo = `${opts.owner}/${opts.repo}`.toLowerCase();
  const warnings: string[] = [];

  let imported = 0;
  let prsImported = 0;
  let prsSkipped = 0;
  let commentsImported = 0;
  let commentsSkipped = 0;
  let labelsCreated = 0;

  let sortedIssues: GitHubIssue[];
  const prMap = new Map<number, GitHubPull>();
  const commentsByIssue = new Map<number, string[]>();

  try {
    const issuesUrl = `https://api.github.com/repos/${encGhOwner}/${encGhRepo}/issues?state=${issueState}&per_page=100&sort=created&direction=asc`;
    const rawIssues = await fetchGitHubPages<GitHubIssue>(issuesUrl, githubToken, fetchFn);
    sortedIssues = [...rawIssues].sort((a, b) => a.number - b.number);

    const hasPulls = sortedIssues.some((item) => item.pull_request !== undefined && item.pull_request !== null);
    if (hasPulls) {
      const pullsUrl = `https://api.github.com/repos/${encGhOwner}/${encGhRepo}/pulls?state=${issueState}&per_page=100&sort=created&direction=asc`;
      const rawPulls = await fetchGitHubPages<GitHubPull>(pullsUrl, githubToken, fetchFn);
      for (const pr of rawPulls) prMap.set(pr.number, pr);
    }

    const hasComments = sortedIssues.some((item) => (item.comments ?? 0) > 0);
    if (hasComments) {
      const commentsUrl = `https://api.github.com/repos/${encGhOwner}/${encGhRepo}/issues/comments?per_page=100&sort=created&direction=asc`;
      const rawComments = await fetchGitHubPages<GitHubComment>(commentsUrl, githubToken, fetchFn);
      for (const c of rawComments) {
        const m = /\/issues\/(\d+)$/.exec(c.issue_url ?? '');
        if (!m || m[1] === undefined) continue;
        const issueNum = Number(m[1]);
        let list = commentsByIssue.get(issueNum);
        if (list === undefined) {
          list = [];
          commentsByIssue.set(issueNum, list);
        }
        list.push(appendProvenance(c.body, {
          login: c.user?.login,
          createdAt: c.created_at,
          htmlUrl: c.html_url,
        }));
      }
    }
  } catch (err) {
    if (err instanceof RateLimitError) {
      throw new Error(
        `GitHub API rate limit hit (resets ${err.resetAt}). Set GITHUB_TOKEN for higher limits. code import succeeded; imported ${imported} issue(s), ${prsImported} PR(s), ${commentsImported} comment(s) before rate limit.`,
      );
    }
    throw err;
  }

  const createdLabels = new Set<string>();

  const ensureLabels = async (labels: (string | GitHubLabel)[] | undefined): Promise<string[]> => {
    const names: string[] = [];
    for (const entry of labels ?? []) {
      const name = typeof entry === 'string' ? entry : (entry.name ?? '');
      if (name === '') continue;
      names.push(name);
      if (createdLabels.has(name)) continue;
      const color = typeof entry === 'string' ? 'ededed' : (entry.color ?? 'ededed');
      const description = typeof entry === 'string' ? '' : (entry.description ?? '');
      const res = await forgeFetch(
        baseUrl,
        'POST',
        `${forgeRepoPath}/labels`,
        forgeToken,
        { name, color, description },
        fetchFn,
      );
      if (res.status === 201) {
        createdLabels.add(name);
        labelsCreated += 1;
      } else if (res.status === 422) {
        createdLabels.add(name);
      } else {
        throw new Error(errorMessage(res.status, res.data, res.text));
      }
    }
    return names;
  };

  const replayComments = async (origNumber: number, targetNumber: number): Promise<void> => {
    const comments = commentsByIssue.get(origNumber);
    if (!comments) return;
    for (const body of comments) {
      const res = await forgeFetch(
        baseUrl,
        'POST',
        `${forgeRepoPath}/issues/${targetNumber}/comments`,
        forgeToken,
        { body },
        fetchFn,
      );
      if (res.status < 200 || res.status >= 300) {
        throw new Error(errorMessage(res.status, res.data, res.text));
      }
      commentsImported += 1;
    }
  };

  let mirrorBranchShas: Map<string, string> | undefined;
  for (const item of sortedIssues) {
    const isPull = item.pull_request !== undefined && item.pull_request !== null;
    if (isPull) {
      const pr = prMap.get(item.number);
      const headRef = pr?.head?.ref ?? '';
      const baseRef = pr?.base?.ref ?? '';
      const headRepo = pr?.head?.repo?.full_name;
      const baseRepo = pr?.base?.repo?.full_name;
      let skipReason: string | undefined;
      if (!pr) {
        skipReason = 'missing source PR metadata';
      } else if (!headRepo || !baseRepo) {
        skipReason = `missing source repository (${!headRepo ? 'head' : 'base'})`;
      } else if (headRepo.toLowerCase() !== sourceRepo) {
        skipReason = `fork origin (head repository ${headRepo})`;
      } else if (baseRepo.toLowerCase() !== sourceRepo) {
        skipReason = `base repository mismatch (${baseRepo})`;
      } else if (!headRef || !baseRef || !opts.forgeBranches.has(headRef) || !opts.forgeBranches.has(baseRef)) {
        skipReason = 'branch not found in mirror';
      } else if (headRef === baseRef) {
        skipReason = 'head and base refer to the same branch';
      } else if (pr.head?.sha) {
        if (mirrorBranchShas === undefined) {
          const res = await forgeFetch(baseUrl, 'GET', `${forgeRepoPath}/branches`, forgeToken, undefined, fetchFn);
          if (res.status !== 200) throw new Error(errorMessage(res.status, res.data, res.text));
          const branches = res.data as { name: string; commit: { sha: string } }[];
          mirrorBranchShas = new Map(branches.map((branch) => [branch.name, branch.commit.sha]));
        }
        const mirroredHead = mirrorBranchShas.get(headRef);
        if (!mirroredHead || !mirrorBranchShas.has(baseRef)) {
          skipReason = 'branch not found in mirror';
        } else if (pr.head.sha !== mirroredHead) {
          skipReason = `head SHA mismatch (source ${pr.head.sha}, mirror ${mirroredHead})`;
        }
      }
      if (skipReason !== undefined) {
        prsSkipped += 1;
        commentsSkipped += commentsByIssue.get(item.number)?.length ?? 0;
        warnings.push(`skipped PR #${item.number} (${headRef || '?'} -> ${baseRef || '?'}): ${skipReason}`);
        continue;
      }
      const labelNames = await ensureLabels(item.labels);
      const isDraft = pr?.draft === true || item.draft === true;
      const prBody = appendProvenance(item.body, {
        login: item.user?.login,
        createdAt: item.created_at,
        htmlUrl: item.html_url,
      });
      const createRes = await forgeFetch(
        baseUrl,
        'POST',
        `${forgeRepoPath}/pulls`,
        forgeToken,
        { title: item.title ?? '', body: prBody, head: headRef, base: baseRef, labels: labelNames, draft: isDraft },
        fetchFn,
      );
      if (createRes.status < 200 || createRes.status >= 300) {
        throw new Error(errorMessage(createRes.status, createRes.data, createRes.text));
      }
      const targetNumber = (createRes.data as { number: number }).number;
      await replayComments(item.number, targetNumber);
      if (item.state === 'closed') {
        const patchRes = await forgeFetch(
          baseUrl,
          'PATCH',
          `${forgeRepoPath}/pulls/${targetNumber}`,
          forgeToken,
          { state: 'closed' },
          fetchFn,
        );
        if (patchRes.status < 200 || patchRes.status >= 300) {
          throw new Error(errorMessage(patchRes.status, patchRes.data, patchRes.text));
        }
      }
      prsImported += 1;
      continue;
    }

    const labelNames = await ensureLabels(item.labels);
    const issueBody = appendProvenance(item.body, {
      login: item.user?.login,
      createdAt: item.created_at,
      htmlUrl: item.html_url,
    });
    const createRes = await forgeFetch(
      baseUrl,
      'POST',
      `${forgeRepoPath}/issues`,
      forgeToken,
      { title: item.title ?? '', body: issueBody, labels: labelNames },
      fetchFn,
    );
    if (createRes.status < 200 || createRes.status >= 300) {
      throw new Error(errorMessage(createRes.status, createRes.data, createRes.text));
    }
    const targetNumber = (createRes.data as { number: number }).number;
    await replayComments(item.number, targetNumber);
    if (item.state === 'closed') {
      const patchRes = await forgeFetch(
        baseUrl,
        'PATCH',
        `${forgeRepoPath}/issues/${targetNumber}`,
        forgeToken,
        { state: 'closed' },
        fetchFn,
      );
      if (patchRes.status < 200 || patchRes.status >= 300) {
        throw new Error(errorMessage(patchRes.status, patchRes.data, patchRes.text));
      }
    }
    imported += 1;
  }

  return {
    imported,
    prs_imported: prsImported,
    prs_skipped: prsSkipped,
    comments_imported: commentsImported,
    comments_skipped: commentsSkipped,
    labels_created: labelsCreated,
    warnings,
  };
}
