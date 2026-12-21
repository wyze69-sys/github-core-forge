// CLI-only repository importer. Shells out to the local `git` binary so the
// forge server itself stays zero-dependency.

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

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

export async function importRepo(opts: ImportRepoOptions): Promise<ImportRepoResult> {
  const parsed = parseSource(opts.source);
  const targetName = opts.name ?? parsed.defaultName;
  if (targetName === '' || targetName.includes('/') || targetName.includes('\\')) {
    throw new Error(`invalid target repository name: "${targetName}"`);
  }
  const baseUrl = opts.forgeUrl.replace(/\/+$/, '');
  const forgeToken = opts.forgeToken ?? '';
  const maxSizeBytes = opts.maxSizeBytes ?? DEFAULT_MAX_IMPORT_BYTES;

  // Identify forge owner and ensure target repo name does not already exist.
  const userRes = await forgeFetch(baseUrl, 'GET', '/api/v3/user', forgeToken);
  if (userRes.status < 200 || userRes.status >= 300) {
    throw new Error(errorMessage(userRes.status, userRes.data, userRes.text));
  }
  const forgeOwner = (userRes.data as { login?: string }).login ?? 'viewer';
  const encOwner = encodeURIComponent(forgeOwner);
  const encRepo = encodeURIComponent(targetName);

  const checkRes = await forgeFetch(baseUrl, 'GET', `/api/v3/repos/${encOwner}/${encRepo}`, forgeToken);
  if (checkRes.status === 200) {
    throw new Error(`repository "${targetName}" already exists in the forge (use --name <other> to choose another name)`);
  }
  if (checkRes.status !== 404) {
    throw new Error(errorMessage(checkRes.status, checkRes.data, checkRes.text));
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
  githubToken?: string;
  forgeToken?: string;
  fetchFn?: typeof fetch;
}

export interface ImportIssuesResult {
  imported: number;
  prs_imported: number;
  prs_skipped: number;
  comments_imported: number;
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
  labels?: (string | GitHubLabel)[];
  comments?: number;
  pull_request?: unknown;
  user?: { login?: string } | null;
  created_at?: string;
  html_url?: string;
}

interface GitHubPull {
  number: number;
  head?: { ref?: string };
  base?: { ref?: string };
  state?: string;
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

function githubHeaders(githubToken: string): Record<string, string> {
  const headers: Record<string, string> = {
    accept: 'application/vnd.github+json',
    'user-agent': 'github-core-forge',
  };
  if (githubToken !== '') headers.authorization = `Bearer ${githubToken}`;
  return headers;
}

async function fetchGitHubPages<T>(
  initialUrl: string,
  githubToken: string,
  fetchFn: typeof fetch,
  stopOnRateLimit = false,
): Promise<{ items: T[]; rateLimited: boolean }> {
  const items: T[] = [];
  let nextUrl: string | null = initialUrl;
  let pages = 0;
  while (nextUrl !== null && pages < MAX_GITHUB_PAGES) {
    pages += 1;
    const res = await fetchFn(nextUrl, { headers: githubHeaders(githubToken) });
    if ((res.status === 403 || res.status === 429) && stopOnRateLimit) {
      return { items, rateLimited: true };
    }
    if (!res.ok) {
      const text = await res.text();
      let detail = text.trim();
      try {
        const parsed = JSON.parse(text) as { message?: string };
        if (parsed.message) detail = parsed.message;
      } catch {
        // Keep raw body text.
      }
      const hint = res.status === 403 || res.status === 429
        ? ' (rate limited? set GITHUB_TOKEN for higher limits)'
        : '';
      throw new Error(`GitHub API HTTP ${res.status} for ${nextUrl}: ${detail}${hint}`);
    }
    const page = await res.json() as unknown;
    if (!Array.isArray(page)) {
      throw new Error(`GitHub API returned non-array payload for ${nextUrl}`);
    }
    items.push(...(page as T[]));
    nextUrl = parseNextLink(res.headers.get('link'));
  }
  return { items, rateLimited: false };
}

export async function importGitHubIssues(opts: ImportIssuesOptions): Promise<ImportIssuesResult> {
  const fetchFn = opts.fetchFn ?? fetch;
  const githubToken = opts.githubToken ?? '';
  const forgeToken = opts.forgeToken ?? '';
  const baseUrl = opts.forgeUrl.replace(/\/+$/, '');
  const encGhOwner = encodeURIComponent(opts.owner);
  const encGhRepo = encodeURIComponent(opts.repo);
  const encForgeOwner = encodeURIComponent(opts.forgeOwner);
  const encForgeRepo = encodeURIComponent(opts.forgeRepo);
  const forgeRepoPath = `/api/v3/repos/${encForgeOwner}/${encForgeRepo}`;
  const warnings: string[] = [];

  const issuesUrl = `https://api.github.com/repos/${encGhOwner}/${encGhRepo}/issues?state=all&per_page=100&sort=created&direction=asc`;
  const { items: rawIssues } = await fetchGitHubPages<GitHubIssue>(issuesUrl, githubToken, fetchFn);
  const sortedIssues = [...rawIssues].sort((a, b) => a.number - b.number);

  const hasPulls = sortedIssues.some((item) => item.pull_request !== undefined && item.pull_request !== null);
  const prMap = new Map<number, GitHubPull>();
  if (hasPulls) {
    const pullsUrl = `https://api.github.com/repos/${encGhOwner}/${encGhRepo}/pulls?state=all&per_page=100&sort=created&direction=asc`;
    const { items: rawPulls } = await fetchGitHubPages<GitHubPull>(pullsUrl, githubToken, fetchFn);
    for (const pr of rawPulls) prMap.set(pr.number, pr);
  }

  const hasComments = sortedIssues.some((item) => (item.comments ?? 0) > 0);
  const commentsByIssue = new Map<number, string[]>();
  if (hasComments) {
    const commentsUrl = `https://api.github.com/repos/${encGhOwner}/${encGhRepo}/issues/comments?per_page=100&sort=created&direction=asc`;
    const { items: rawComments, rateLimited } = await fetchGitHubPages<GitHubComment>(
      commentsUrl,
      githubToken,
      fetchFn,
      true,
    );
    if (rateLimited) {
      warnings.push('stopped fetching issue comments due to GitHub API rate limit (set GITHUB_TOKEN for higher limits)');
    }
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

  const createdLabels = new Set<string>();
  let imported = 0;
  let prsImported = 0;
  let prsSkipped = 0;
  let commentsImported = 0;
  let labelsCreated = 0;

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

  for (const item of sortedIssues) {
    const isPull = item.pull_request !== undefined && item.pull_request !== null;
    if (isPull) {
      const pr = prMap.get(item.number);
      const headRef = pr?.head?.ref ?? '';
      const baseRef = pr?.base?.ref ?? '';
      if (
        !pr ||
        headRef === '' ||
        baseRef === '' ||
        headRef === baseRef ||
        !opts.forgeBranches.has(headRef) ||
        !opts.forgeBranches.has(baseRef)
      ) {
        prsSkipped += 1;
        warnings.push(`skipped PR #${item.number} (${headRef || '?'} -> ${baseRef || '?'}): branch not found in mirror`);
        continue;
      }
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
        { title: item.title ?? '', body: prBody, head: headRef, base: baseRef },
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
    labels_created: labelsCreated,
    warnings,
  };
}
