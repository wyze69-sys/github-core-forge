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
): Promise<{ status: number; data: unknown; text: string }> {
  const headers: Record<string, string> = {};
  if (body !== undefined) headers['content-type'] = 'application/json';
  if (forgeToken !== '') headers.authorization = `Bearer ${forgeToken}`;
  const res = await fetch(`${baseUrl}${reqPath}`, {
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
    const cloneArgs = ['clone', '--mirror'];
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
    const defaultBranch = sym.status === 0 && sym.stdout.trim() !== '' ? sym.stdout.trim() : 'main';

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
