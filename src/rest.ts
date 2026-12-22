// GitHub REST v3 surface: repositories first (this file grows issues, labels, pulls
// and contents as their checks come into focus). Every reply is JSON and carries an
// X-GitHub-Request-Id header; errors are JSON with a string message, never HTML.

import type { IncomingMessage, ServerResponse } from 'node:http';
import { CHECK_CONCLUSIONS, CHECK_STATUSES, Store, checkKeys, isRecord, nodeId, type BranchProtectionRec, type CheckConclusion, type CheckRunRec, type CheckStatus, type PullRec, type PullReviewCommentRec, type PullReviewRec, type RepoRec, type ReviewCommentSide, type ReviewState, type TraceActor, type TraceSurface } from './store.ts';
import {
  blobAtPath, branchRef, buildTreeFromFiles, changedPathsForPush, commitTree, commitsExclusive, emptyTreeSha, ident,
  isAncestor, listFiles, mergeBase, parseCommit, parseTree, readObject, reachableCommits,
  removeAtPath, resolveCommit, setBlobAtPath, threeWayMerge, tipTree, writeCommit, writeObject,
  type CommitRec,
} from './git.ts';

import { gitPathError } from './git-path.ts';
import { activeReviewDecisions, isIndependentReviewer, resolveReviewIdentity, reviewerId } from './reviews.ts';

export const JSON_TYPE = 'application/json; charset=utf-8';

let requestSeq = 0;

/** Reset the request-id sequence so reset returns the process to fresh-boot determinism. */
export function resetRequestSeq(): void {
  requestSeq = 0;
}

/** The deterministic, non-empty request id every API reply carries. */
function nextRequestId(): string {
  requestSeq += 1;
  return requestSeq.toString(16).padStart(24, '0').toUpperCase();
}

export function sendJson(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  const text = body === null ? '' : `${JSON.stringify(body)}\n`;
  writeJsonHead(res, status, Buffer.byteLength(text), headers);
  res.end(text);
}

export function sendJsonParts(res: ServerResponse, status: number, parts: string[]): void {
  writeJsonHead(res, status, parts.reduce((length, part) => length + Buffer.byteLength(part), 0));
  // In-memory response adapters may only support sending the body through end().
  if (typeof res.write !== 'function') {
    res.end(parts.join(''));
    return;
  }
  for (const part of parts) res.write(part);
  res.end();
}

function writeJsonHead(res: ServerResponse, status: number, length: number, headers: Record<string, string> = {}): void {
  res.writeHead(status, {
    'content-type': JSON_TYPE,
    'content-length': length,
    'x-github-request-id': nextRequestId(),
    ...headers,
  });
}

function sendEmpty(res: ServerResponse, status: number): void {
  res.writeHead(status, { 'x-github-request-id': nextRequestId() });
  res.end();
}

export function notFound(res: ServerResponse): void {
  sendJson(res, 404, { message: 'Not Found', documentation_url: 'https://docs.github.com/rest' });
}

export function badRequest(res: ServerResponse, message: string): void {
  sendJson(res, 400, { message });
}

function validationFailed(res: ServerResponse, resource: string, field: string, code: string, errorMessage?: string): void {
  sendJson(res, 422, {
    message: 'Validation Failed',
    errors: [{ resource, field, code, ...(errorMessage !== undefined ? { message: errorMessage } : {}) }],
    documentation_url: 'https://docs.github.com/rest',
  });
}

const recordedBodies = new WeakMap<IncomingMessage, Buffer>();
const requestBodyLimits = new WeakMap<IncomingMessage, number>();
export const MAX_REQUEST_BODY_BYTES = 256 * 1024 * 1024;

export class RequestBodyTooLargeError extends Error {
  readonly limit: number;

  constructor(limit: number) {
    super(`Request body too large (limit ${limit} bytes)`);
    this.name = 'RequestBodyTooLargeError';
    this.limit = limit;
  }
}

export class RequestBodyAbortedError extends Error {
  constructor() {
    super('Request body interrupted');
    this.name = 'RequestBodyAbortedError';
  }
}

export function setRequestBodyLimit(req: IncomingMessage, limit: number): void {
  requestBodyLimits.set(req, limit);
}

export function exceedsContentLength(req: IncomingMessage, limit: number): boolean {
  return Number(req.headers?.['content-length']) > limit;
}

/** Return the cached request body buffer captured by readBody (used by recording). */
export function getRecordedBody(req: IncomingMessage): Buffer | undefined {
  return recordedBodies.get(req);
}

/** Read a whole request body (packfiles and contents can be sizeable) with a hard cap. */
export function readBody(req: IncomingMessage, cap = requestBodyLimits.get(req) ?? MAX_REQUEST_BODY_BYTES, cacheForRecording = true): Promise<Buffer> {
  const cached = recordedBodies.get(req);
  if (cached !== undefined) {
    return cached.length > cap ? Promise.reject(new RequestBodyTooLargeError(cap)) : Promise.resolve(cached);
  }
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let failed = false;

    function removeBodyListeners(): void {
      req.off('data', onData);
      req.off('end', onEnd);
    }

    function fail(err: Error): void {
      if (failed) return;
      failed = true;
      chunks.length = 0;
      removeBodyListeners();
      // Leave the socket available for the HTTP error response. The caller
      // closes the connection after sending 413, and Node discards unread data.
      req.pause();
      reject(err);
    }

    function onData(chunk: Buffer): void {
      total += chunk.length;
      if (total > cap) {
        fail(new RequestBodyTooLargeError(cap));
        return;
      }
      chunks.push(chunk);
    }

    function onEnd(): void {
      removeBodyListeners();
      req.off('error', onError);
      req.off('close', onClose);
      const buf = Buffer.concat(chunks, total);
      chunks.length = 0;
      if (cacheForRecording) recordedBodies.set(req, buf);
      resolve(buf);
    }

    function onError(): void {
      fail(new RequestBodyAbortedError());
    }

    function onClose(): void {
      onError();
      req.off('error', onError);
    }

    if (req.destroyed) {
      reject(new RequestBodyAbortedError());
      return;
    }
    // Keep error/close listeners until close on rejection, including a late
    // ECONNRESET while the HTTP response is being written.
    req.on('error', onError);
    req.once('close', onClose);
    if (exceedsContentLength(req, cap)) {
      fail(new RequestBodyTooLargeError(cap));
      return;
    }
    req.on('data', onData);
    req.once('end', onEnd);
  });
}

/** Parse a JSON body; returns undefined after answering 400 when the body is malformed. */
export async function jsonBody(req: IncomingMessage, res: ServerResponse, cacheForRecording = true): Promise<Record<string, unknown> | undefined> {
  const raw = await readBody(req, undefined, cacheForRecording);
  if (raw.length === 0) return {};
  try {
    const parsed: unknown = JSON.parse(raw.toString('utf8'));
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      badRequest(res, 'Invalid JSON body');
      return undefined;
    }
    return parsed as Record<string, unknown>;
  } catch {
    badRequest(res, 'Problems parsing JSON');
    return undefined;
  }
}

export function originOf(req: IncomingMessage): string {
  const host = req.headers.host ?? 'localhost';
  return `http://${host}`;
}

/** The GitHub-shaped repository object the REST checks read. */
export function repoJson(store: Store, repo: RepoRec, origin: string): Record<string, unknown> {
  const login = store.login();
  const fullName = `${login}/${repo.name}`;
  const stamp = store.peekIso();
  return {
    id: repo.id,
    node_id: nodeId('Repository', repo.id),
    name: repo.name,
    full_name: fullName,
    owner: { login, id: 1000, node_id: nodeId('User', 1000), type: 'User' },
    private: repo.isPrivate,
    description: repo.description,
    fork: false,
    url: `${origin}/api/v3/repos/${fullName}`,
    html_url: `${origin}/${fullName}`,
    clone_url: `${origin}/${fullName}.git`,
    git_url: `git://${origin.split('://')[1]}/${fullName}.git`,
    ssh_url: `git@${origin.split('://')[1]}:${fullName}.git`,
    default_branch: repo.defaultBranch,
    created_at: stamp,
    updated_at: stamp,
    pushed_at: stamp,
    size: 0,
    stargazers_count: 0,
    watchers_count: 0,
    forks_count: 0,
    open_issues_count: [...repo.issues.values()].filter((i) => i.state === 'open').length,
    has_issues: true,
    has_projects: true,
    has_wiki: true,
    has_pages: false,
    archived: false,
    disabled: false,
    visibility: repo.isPrivate ? 'private' : 'public',
    permissions: { admin: true, maintain: true, push: true, triage: true, pull: true },
  };
}

function pageParams(url: URL): { perPage: number; page: number } {
  const perRaw = Number(url.searchParams.get('per_page') ?? '30');
  const pageRaw = Number(url.searchParams.get('page') ?? '1');
  const perPage = Number.isFinite(perRaw) && perRaw > 0 ? Math.min(100, Math.floor(perRaw)) : 30;
  const page = Number.isFinite(pageRaw) && pageRaw > 0 ? Math.floor(pageRaw) : 1;
  return { perPage, page };
}

/** Slice a list by the page params and answer with GitHub's Link header chain. */
function sendPage<T>(
  res: ServerResponse,
  req: IncomingMessage,
  url: URL,
  items: T[],
  map: (item: T) => unknown,
): void {
  const { perPage, page } = pageParams(url);
  const totalPages = Math.max(1, Math.ceil(items.length / perPage));
  const slice = items.slice((page - 1) * perPage, page * perPage).map(map);
  const origin = originOf(req);
  const base = `${origin}${url.pathname}`;
  const links: string[] = [];
  const params = new URLSearchParams(url.searchParams);
  params.set('per_page', String(perPage));
  const linkUrl = (p: number): string => {
    params.set('page', String(p));
    return `<${base}?${params}>`;
  };
  if (page < totalPages) {
    links.push(`${linkUrl(page + 1)}; rel="next"`, `${linkUrl(totalPages)}; rel="last"`);
  }
  if (page > 1) {
    links.push(`${linkUrl(1)}; rel="first"`, `${linkUrl(page - 1)}; rel="prev"`);
  }
  sendJson(res, 200, slice, links.length > 0 ? { link: links.join(', ') } : {});
}


/** Route one /api/v3 request. Returns true when a reply was sent. */
export async function routeRest(
  store: Store,
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  parts: string[],
  actor: TraceActor = 'agent',
): Promise<boolean> {
  const method = req.method ?? 'GET';
  const origin = originOf(req);

  // GET /api/v3/user — the token's owner.
  if (method === 'GET' && parts.length === 1 && parts[0] === 'user') {
    sendJson(res, 200, {
      login: store.login(),
      id: 1000,
      node_id: nodeId('User', 1000),
      type: 'User',
      site_admin: false,
      url: `${origin}/api/v3/users/${store.login()}`,
      html_url: `${origin}/${store.login()}`,
    });
    return true;
  }

  // /api/v3/user/repos — list and create the viewer's repositories.
  if (parts.length === 2 && parts[0] === 'user' && parts[1] === 'repos') {
    if (method === 'GET') {
      const repos = store.listRepos();
      const { perPage, page } = pageParams(url);
      sendPage(res, req, url, repos, (repo) => repoJson(store, repo, origin));
      store.recordTrace({ op: 'repository.list', surface: 'rest', actor, status: 200, details: { count: repos.length, page, per_page: perPage } });
      return true;
    }
    if (method === 'POST') {
      const body = await jsonBody(req, res);
      if (body === undefined) return true;
      const name = typeof body.name === 'string' ? body.name : '';
      if (name === '') {
        validationFailed(res, 'Repository', 'name', 'missing_field');
        store.recordTrace({ op: 'repository.created', surface: 'rest', actor, status: 422, details: { reason: 'missing_field' } });
        return true;
      }
      const description = typeof body.description === 'string' ? body.description : '';
      const isPrivate = body.private === true;
      const repo = store.createRepo(name, description, isPrivate);
      if (repo === null) {
        validationFailed(res, 'Repository', 'name', 'already_exists', 'name already exists on this account');
        store.recordTrace({ op: 'repository.created', surface: 'rest', actor, repo: name, status: 422, details: { reason: 'already_exists' } });
        return true;
      }
      if (typeof body.default_branch === 'string' && body.default_branch !== '') {
        repo.defaultBranch = body.default_branch;
      }
      const payload = repoJson(store, repo, origin);
      store.recordTrace({ op: 'repository.created', surface: 'rest', actor, repo: repo.name, status: 201, origin: 'direct', details: { id: repo.id } });
      sendJson(res, 201, payload);
      return true;
    }
    return false;
  }

  // /api/v3/repos/{owner}/{repo}/... — everything under one repository.
  if (parts.length >= 4 && parts[0] === 'repos') {
    return routeRepoSub(store, req, res, url, parts, actor);
  }

  // /api/v3/repos/{owner}/{repo} — read, update, delete one repository.
  if (parts.length === 3 && parts[0] === 'repos') {
    const owner = decodeURIComponent(parts[1] ?? '');
    const name = decodeURIComponent(parts[2] ?? '');
    if (method === 'GET') {
      const repo = store.getRepo(owner, name);
      if (repo === null) {
        notFound(res);
        store.recordTrace({ op: 'repository.read', surface: 'rest', actor, repo: `${owner}/${name}`, status: 404 });
        return true;
      }
      const payload = repoJson(store, repo, origin);
      store.recordTrace({ op: 'repository.read', surface: 'rest', actor, repo: repo.name, status: 200 });
      sendJson(res, 200, payload);
      return true;
    }
    if (method === 'PATCH') {
      const repo = store.getRepo(owner, name);
      if (repo === null) {
        notFound(res);
        store.recordTrace({ op: 'repository.updated', surface: 'rest', actor, repo: `${owner}/${name}`, status: 404 });
        return true;
      }
      const body = await jsonBody(req, res);
      if (body === undefined) return true;
      if (typeof body.description === 'string') repo.description = body.description;
      if (typeof body.name === 'string' && body.name !== '' && body.name !== repo.name) {
        if (store.repos.has(body.name)) {
          validationFailed(res, 'Repository', 'name', 'already_exists');
          store.recordTrace({ op: 'repository.updated', surface: 'rest', actor, repo: repo.name, status: 422, details: { reason: 'already_exists' } });
          return true;
        }
        store.repos.delete(repo.name);
        repo.name = body.name;
        store.repos.set(repo.name, repo);
      }
      if (typeof body.default_branch === 'string' && body.default_branch !== '') {
        repo.defaultBranch = body.default_branch;
      }
      if (typeof body.private === 'boolean') repo.isPrivate = body.private;
      const payload = repoJson(store, repo, origin);
      store.recordTrace({ op: 'repository.updated', surface: 'rest', actor, repo: repo.name, status: 200, origin: 'direct' });
      sendJson(res, 200, payload);
      return true;
    }
    if (method === 'DELETE') {
      if (!store.deleteRepo(owner, name)) {
        notFound(res);
        store.recordTrace({ op: 'repository.deleted', surface: 'rest', actor, repo: `${owner}/${name}`, status: 404 });
        return true;
      }
      store.recordTrace({ op: 'repository.deleted', surface: 'rest', actor, repo: `${owner}/${name}`, status: 204, origin: 'direct' });
      sendEmpty(res, 204);
      return true;
    }
    return false;
  }

  return false;
}


/** The forge's own commit identity: the adopted login, on the logical clock. */
export function forgeAuthor(store: Store): { name: string; email: string; tsSeconds: number } {
  const login = store.login();
  return { name: login, email: `${login}@example.invalid`, tsSeconds: store.tickSeconds() };
}

function commitJson(store: Store, repo: RepoRec, sha: string, origin: string): Record<string, unknown> {
  const obj = readObject(repo, sha);
  const rec = obj !== null && obj.type === 'commit' ? parseCommit(obj.data) : null;
  const login = store.login();
  const stamp = store.peekIso();
  const identParts = (line: string): { name: string; email: string; date: string } => {
    const match = /^(.*) <(.*)> (\d+)/.exec(line);
    return {
      name: match?.[1] ?? login,
      email: match?.[2] ?? `${login}@example.invalid`,
      date: match?.[3] !== undefined ? new Date(Number(match[3]) * 1000).toISOString().replace('.000Z', 'Z') : stamp,
    };
  };
  return {
    sha,
    node_id: nodeId('Commit', repo.id * 100000 + (parseInt(sha.slice(0, 6), 16) % 100000)),
    commit: {
      author: rec !== null ? identParts(rec.author) : { name: login, email: `${login}@example.invalid`, date: stamp },
      committer: rec !== null ? identParts(rec.committer) : { name: login, email: `${login}@example.invalid`, date: stamp },
      message: rec?.message ?? '',
      tree: { sha: rec?.tree ?? '' },
      comment_count: 0,
    },
    author: { login, id: 1000, node_id: nodeId('User', 1000), type: 'User' },
    committer: { login, id: 1000, node_id: nodeId('User', 1000), type: 'User' },
    parents: (rec?.parents ?? []).map((p) => ({ sha: p })),
    url: `${origin}/api/v3/repos/${login}/${repo.name}/commits/${sha}`,
    html_url: `${origin}/${login}/${repo.name}/commit/${sha}`,
  };
}

/** Dispatch for /api/v3/repos/{owner}/{repo}/... — git refs, branches, commits, contents, issues, pulls. */
async function routeRepoSub(
  store: Store,
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  parts: string[],
  actor: TraceActor,
): Promise<boolean> {
  const method = req.method ?? 'GET';
  const origin = originOf(req);
  const owner = decodeURIComponent(parts[1] ?? '');
  const name = decodeURIComponent(parts[2] ?? '');
  const repo = store.getRepo(owner, name);
  if (repo === null) {
    notFound(res);
    return true;
  }
  const sub = parts[3] ?? '';

  // POST /git/refs — create a ref (the branches check creates one this way).
  if (sub === 'git' && parts[4] === 'refs' && method === 'POST') {
    const body = await jsonBody(req, res);
    if (body === undefined) return true;
    const ref = typeof body.ref === 'string' ? body.ref : '';
    const sha = typeof body.sha === 'string' ? body.sha : '';
    const branch = ref.startsWith('refs/heads/') ? ref.slice('refs/heads/'.length) : null;
    if (!ref.startsWith('refs/') || resolveCommit(repo, sha) === null) {
      validationFailed(res, 'Reference', 'sha', 'invalid');
      store.recordTrace({ op: 'push.pushed', surface: 'rest', actor, repo: repo.name, branch, headSha: sha || null, status: 422, details: { ref, reason: 'invalid ref or sha' } });
      return true;
    }
    const existed = repo.refs.has(ref);
    const before = repo.refs.get(ref) ?? '0'.repeat(40);
    const force = existed && !isAncestor(repo, before, sha);
    if (existed && ref.startsWith('refs/heads/')) {
      const targetBranch = ref.slice('refs/heads/'.length);
      const blocked = isDirectWriteBlocked(repo, targetBranch);
      if (blocked !== null) {
        sendJson(res, 403, {
          message: `Protected branch update failed for ${ref}: ${blocked}`,
          documentation_url: 'https://docs.github.com/rest',
        });
        store.recordTrace({ op: 'push.pushed', surface: 'rest', actor, repo: repo.name, branch: targetBranch, headSha: sha, status: 403, details: { ref, before, after: sha, force, reason: blocked } });
        return true;
      }
      const protection = repo.branchProtections.get(targetBranch);
      if (protection !== undefined && force && !protection.allowForcePushes) {
        validationFailed(res, 'Reference', 'sha', 'invalid', 'Force push is not allowed on protected branch');
        store.recordTrace({ op: 'push.pushed', surface: 'rest', actor, repo: repo.name, branch: targetBranch, headSha: sha, status: 422, details: { ref, before, after: sha, force, reason: 'force push not allowed' } });
        return true;
      }
    }
    const changedPaths = branch !== null ? changedPathsForPush(repo, before, sha) : [];
    repo.refs.set(ref, sha);
    if (!existed && ref.startsWith('refs/heads/')) {
      store.recordEvent('create', 'branch', repo.name, { ref: ref.slice('refs/heads/'.length), sha });
    }
    store.recordEvent('push', 'pushed', repo.name, { ref, before, after: sha });
    if (ref.startsWith('refs/heads/')) {
      dismissStaleReviewsForBranch(store, repo, ref.slice('refs/heads/'.length), sha, 'rest', actor);
    }
    const payload = { ref, node_id: nodeId('Ref', repo.id), url: `${origin}/api/v3/repos/${store.login()}/${repo.name}/git/refs/${ref}`, object: { sha, type: 'commit' } };
    if (!existed && branch !== null) {
      store.recordTrace({ op: 'branch.created', surface: 'rest', actor, repo: repo.name, branch, headSha: sha, status: 201, origin: 'direct', details: { ref: branch, sha } });
    }
    store.recordTrace({ op: 'push.pushed', surface: 'rest', actor, repo: repo.name, branch, headSha: sha, status: 201, origin: 'direct', details: { ref, before, after: sha, force, changed_paths: changedPaths } });
    sendJson(res, 201, payload);
    return true;
  }

  // /branches/{branch}/protection — GET, PUT, DELETE branch protection rules.
  if (sub === 'branches' && parts.length >= 6 && parts[parts.length - 1] === 'protection') {
    const branch = parts.slice(4, -1).map((p) => decodeURIComponent(p)).join('/');
    if (!repo.refs.has(branchRef(branch))) {
      sendJson(res, 404, { message: 'Branch not found', documentation_url: 'https://docs.github.com/rest' });
      return true;
    }
    if (method === 'GET') {
      const protection = repo.branchProtections.get(branch);
      if (protection === undefined) {
        sendJson(res, 404, { message: 'Branch not protected', documentation_url: 'https://docs.github.com/rest' });
        store.recordTrace({ op: 'branch_protection.read', surface: 'rest', actor, repo: repo.name, branch, status: 404 });
        return true;
      }
      const payload = branchProtectionJson(store, repo, protection, origin);
      store.recordTrace({ op: 'branch_protection.read', surface: 'rest', actor, repo: repo.name, branch, status: 200 });
      sendJson(res, 200, payload);
      return true;
    }
    if (method === 'PUT') {
      const body = await jsonBody(req, res);
      if (body === undefined) return true;
      const parsed = parseBranchProtectionPayload(body, branch, false);
      if (typeof parsed === 'string') {
        validationFailed(res, 'BranchProtection', 'protection', 'invalid', parsed);
        store.recordTrace({ op: 'branch_protection.updated', surface: 'rest', actor, repo: repo.name, branch, status: 422, details: { reason: parsed } });
        return true;
      }
      repo.branchProtections.set(branch, parsed);
      const payload = branchProtectionJson(store, repo, parsed, origin);
      store.recordTrace({ op: 'branch_protection.updated', surface: 'rest', actor, repo: repo.name, branch, status: 200, origin: 'direct' });
      sendJson(res, 200, payload);
      return true;
    }
    if (method === 'DELETE') {
      if (!repo.branchProtections.delete(branch)) {
        sendJson(res, 404, { message: 'Branch not protected', documentation_url: 'https://docs.github.com/rest' });
        store.recordTrace({ op: 'branch_protection.deleted', surface: 'rest', actor, repo: repo.name, branch, status: 404 });
        return true;
      }
      store.recordTrace({ op: 'branch_protection.deleted', surface: 'rest', actor, repo: repo.name, branch, status: 204, origin: 'direct' });
      sendEmpty(res, 204);
      return true;
    }
    return false;
  }

  // GET /branches — every head ref as a branch object.
  if (sub === 'branches' && parts.length === 4 && method === 'GET') {
    const branches = [...repo.refs.entries()]
      .filter(([ref]) => ref.startsWith('refs/heads/'))
      .map(([ref, sha]) => {
        const branchName = ref.slice('refs/heads/'.length);
        return {
          name: branchName,
          commit: { sha, url: `${origin}/api/v3/repos/${store.login()}/${repo.name}/commits/${sha}` },
          protected: repo.branchProtections.has(branchName),
        };
      })
      .sort((a, b) => (a.name < b.name ? -1 : 1));
    store.recordTrace({ op: 'branch.read', surface: 'rest', actor, repo: repo.name, status: 200, details: { count: branches.length } });
    sendJson(res, 200, branches);
    return true;
  }

  // GET /commits — commits reachable from ?sha (a branch name or sha; default branch).
  if (sub === 'commits' && parts.length === 4 && method === 'GET') {
    const shaParam = url.searchParams.get('sha');
    const startRef = shaParam === null || shaParam === ''
      ? branchRef(repo.defaultBranch)
      : (repo.refs.has(branchRef(shaParam)) ? branchRef(shaParam) : shaParam);
    const tip = resolveCommit(repo, startRef);
    if (tip === null) {
      store.recordTrace({ op: 'commits.read', surface: 'rest', actor, repo: repo.name, branch: shaParam ?? repo.defaultBranch, status: 200, details: { count: 0 } });
      sendJson(res, 200, []);
      return true;
    }
    const commits = reachableCommits(repo, tip).map((sha) => commitJson(store, repo, sha, origin));
    store.recordTrace({ op: 'commits.read', surface: 'rest', actor, repo: repo.name, branch: shaParam ?? repo.defaultBranch, headSha: tip, status: 200, details: { count: commits.length } });
    sendJson(res, 200, commits);
    return true;
  }

  // POST /check-runs — create or update a check run for (name, head_sha).
  if (sub === 'check-runs' && parts.length === 4 && method === 'POST') {
    const body = await jsonBody(req, res);
    if (body === undefined) return true;
    const reqName = typeof body.name === 'string' ? body.name : '';
    const reqHeadSha = typeof body.head_sha === 'string' ? body.head_sha : '';
    const reqStatus = typeof body.status === 'string' ? body.status : '';
    const outcome = upsertCheckRun(store, repo, {
      name: reqName,
      headSha: reqHeadSha,
      status: reqStatus,
      conclusion: body.conclusion,
    });
    if ('error' in outcome) {
      validationFailed(res, 'CheckRun', 'status', 'invalid', outcome.error);
      store.recordTrace({ op: 'check_run.created', surface: 'rest', actor, repo: repo.name, headSha: reqHeadSha || null, status: 422, details: { name: reqName, reason: outcome.error } });
      return true;
    }
    const cr = outcome.checkRun;
    const httpStatus = outcome.created ? 201 : 200;
    const payload = checkRunJson(store, repo, cr, origin);
    store.recordTrace({
      op: cr.status === 'completed' ? 'check_run.completed' : 'check_run.created',
      surface: 'rest',
      actor,
      repo: repo.name,
      headSha: cr.headSha,
      status: httpStatus,
      origin: 'direct',
      details: { id: cr.id, name: cr.name, status: cr.status, conclusion: cr.conclusion },
    });
    sendJson(res, httpStatus, payload);
    return true;
  }

  // GET /actions/runs — workflow-run records derived from check runs (no execution).
  if (sub === 'actions' && parts[4] === 'runs' && parts.length === 5 && method === 'GET') {
    const headShaFilter = url.searchParams.get('head_sha');
    const statusFilter = url.searchParams.get('status');
    const eventFilter = url.searchParams.get('event');
    let runs = [...repo.checkRuns.values()]
      .sort((a, b) => b.id - a.id)
      .map((c) => workflowRunJson(store, repo, c, origin));
    if (headShaFilter !== null && headShaFilter !== '') {
      runs = runs.filter((r) => r.head_sha === headShaFilter);
    }
    if (statusFilter !== null && statusFilter !== '') {
      runs = runs.filter((r) => r.status === statusFilter);
    }
    if (eventFilter !== null && eventFilter !== '') {
      runs = runs.filter((r) => r.event === eventFilter);
    }
    const payload = { total_count: runs.length, workflow_runs: runs };
    store.recordTrace({ op: 'check_run.read', surface: 'rest', actor, repo: repo.name, headSha: headShaFilter ?? null, status: 200, details: { kind: 'workflow_runs', count: runs.length } });
    sendJson(res, 200, payload);
    return true;
  }

  // GET /actions/runs/{id} — single workflow-run record derived from check run id.
  if (sub === 'actions' && parts[4] === 'runs' && parts.length === 6 && method === 'GET') {
    const runId = Number(parts[5]);
    const checkRun = Number.isInteger(runId)
      ? [...repo.checkRuns.values()].find((c) => c.id === runId)
      : undefined;
    if (checkRun === undefined) {
      notFound(res);
      store.recordTrace({ op: 'check_run.read', surface: 'rest', actor, repo: repo.name, status: 404, details: { kind: 'workflow_run', id: runId } });
      return true;
    }
    const payload = workflowRunJson(store, repo, checkRun, origin);
    store.recordTrace({ op: 'check_run.read', surface: 'rest', actor, repo: repo.name, headSha: checkRun.headSha, status: 200, details: { kind: 'workflow_run', id: checkRun.id, name: checkRun.name } });
    sendJson(res, 200, payload);
    return true;
  }

  // GET /commits/{ref}/check-runs — list check runs for the commit ref resolves to.
  if (sub === 'commits' && parts.length >= 6 && parts[parts.length - 1] === 'check-runs' && method === 'GET') {
    const ref = parts.slice(4, -1).map((p) => decodeURIComponent(p)).join('/');
    const resolved = resolveCheckRuns(repo, ref);
    if (resolved === null) {
      notFound(res);
      store.recordTrace({ op: 'check_run.read', surface: 'rest', actor, repo: repo.name, branch: ref, status: 404 });
      return true;
    }
    const payload = {
      total_count: resolved.checkRuns.length,
      check_runs: resolved.checkRuns.map((c) => checkRunJson(store, repo, c, origin)),
    };
    store.recordTrace({ op: 'check_run.read', surface: 'rest', actor, repo: repo.name, branch: ref, headSha: resolved.sha, status: 200, details: { count: resolved.checkRuns.length } });
    sendJson(res, 200, payload);
    return true;
  }

  // GET /commits/{ref}/status — combined status derived from check runs.
  if (sub === 'commits' && parts.length >= 6 && parts[parts.length - 1] === 'status' && method === 'GET') {
    const ref = parts.slice(4, -1).map((p) => decodeURIComponent(p)).join('/');
    const resolved = resolveCheckRuns(repo, ref);
    if (resolved === null) {
      notFound(res);
      store.recordTrace({ op: 'check_run.read', surface: 'rest', actor, repo: repo.name, branch: ref, status: 404, details: { kind: 'status' } });
      return true;
    }
    const payload = combinedStatusJson(store, repo, resolved.sha, resolved.checkRuns, origin);
    store.recordTrace({ op: 'check_run.read', surface: 'rest', actor, repo: repo.name, branch: ref, headSha: resolved.sha, status: 200, details: { kind: 'status', state: payload.state } });
    sendJson(res, 200, payload);
    return true;
  }

  // /contents/{path...} — read, write and delete files through the git store.
  if (sub === 'contents') {
    let filePath: string;
    try {
      filePath = parts.slice(4).map((p) => decodeURIComponent(p)).join('/');
    } catch {
      validationFailed(res, 'Content', 'path', 'invalid', 'Malformed URL encoding');
      return true;
    }
    return routeContents(store, req, res, url, repo, filePath, actor);
  }

  // /labels — the repository's label set; an issue may only carry labels created here.
  if (sub === 'labels' && parts.length === 4) {
    if (method === 'GET') {
      sendJson(res, 200, [...repo.labels.values()].map((label, i) => labelJson(store, repo, label, i + 1, origin)));
      return true;
    }
    if (method === 'POST') {
      const body = await jsonBody(req, res);
      if (body === undefined) return true;
      const labelName = typeof body.name === 'string' ? body.name : '';
      if (labelName === '') {
        validationFailed(res, 'Label', 'name', 'missing_field');
        return true;
      }
      if (repo.labels.has(labelName)) {
        validationFailed(res, 'Label', 'name', 'already_exists');
        return true;
      }
      const label = {
        name: labelName,
        color: typeof body.color === 'string' ? body.color.replace(/^#/, '') : 'ededed',
        description: typeof body.description === 'string' ? body.description : '',
      };
      repo.labels.set(labelName, label);
      sendJson(res, 201, labelJson(store, repo, label, repo.labels.size, origin));
      return true;
    }
    return false;
  }

  // /issues and /issues/{n}[/comments] — the issue tracker on the shared number sequence.
  if (sub === 'issues') {
    return routeIssues(store, req, res, url, repo, parts, actor);
  }

  // /pulls, /pulls/{n}, /pulls/{n}/files, /pulls/{n}/merge — pull requests over the git store.
  if (sub === 'pulls') {
    return routePulls(store, req, res, url, repo, parts, actor);
  }

  return false;
}

function labelJson(store: Store, repo: RepoRec, label: { name: string; color: string; description: string }, id: number, origin: string): Record<string, unknown> {
  return {
    id: repo.id * 1000 + id,
    node_id: nodeId('Label', repo.id * 1000 + id),
    name: label.name,
    color: label.color,
    description: label.description,
    default: false,
    url: `${origin}/api/v3/repos/${store.login()}/${repo.name}/labels/${encodeURIComponent(label.name)}`,
  };
}

function ensureRepoLabels(repo: RepoRec, rawLabels: unknown): string[] {
  if (!Array.isArray(rawLabels)) return [];
  const seen = new Set<string>();
  const names: string[] = [];
  for (const entry of rawLabels) {
    if (typeof entry !== 'string' || entry === '' || seen.has(entry)) continue;
    seen.add(entry);
    if (!repo.labels.has(entry)) {
      repo.labels.set(entry, { name: entry, color: 'ededed', description: '' });
    }
    names.push(entry);
  }
  return names;
}

function formatLabels(repo: RepoRec, labelNames: string[]): Record<string, unknown>[] {
  const allNames = [...repo.labels.keys()];
  return labelNames.map((labelName) => {
    const label = repo.labels.get(labelName);
    const idx = allNames.indexOf(labelName);
    const id = repo.id * 1000 + (idx >= 0 ? idx + 1 : 0);
    return {
      id,
      node_id: nodeId('Label', id),
      name: labelName,
      color: label?.color ?? 'ededed',
      description: label?.description ?? '',
      default: false,
    };
  });
}

export function issueJson(store: Store, repo: RepoRec, issue: { number: number; title: string; body: string; state: string; labels: string[]; comments: { id: number }[] }, origin: string, isPull = false): Record<string, unknown> {
  const login = store.login();
  const stamp = store.peekIso();
  const base: Record<string, unknown> = {
    id: repo.id * 100000 + issue.number,
    node_id: nodeId('Issue', repo.id * 100000 + issue.number),
    number: issue.number,
    title: issue.title,
    body: issue.body,
    state: issue.state,
    labels: formatLabels(repo, issue.labels),
    user: { login, id: 1000, node_id: nodeId('User', 1000), type: 'User' },
    assignees: [],
    comments: issue.comments.length,
    created_at: stamp,
    updated_at: stamp,
    closed_at: issue.state === 'closed' ? stamp : null,
    url: `${origin}/api/v3/repos/${login}/${repo.name}/issues/${issue.number}`,
    html_url: `${origin}/${login}/${repo.name}/issues/${issue.number}`,
    repository_url: `${origin}/api/v3/repos/${login}/${repo.name}`,
  };
  if (isPull) {
    base.pull_request = {
      url: `${origin}/api/v3/repos/${login}/${repo.name}/pulls/${issue.number}`,
      html_url: `${origin}/${login}/${repo.name}/pull/${issue.number}`,
    };
  }
  return base;
}

async function routeIssues(
  store: Store,
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  repo: RepoRec,
  parts: string[],
  actor: TraceActor,
): Promise<boolean> {
  const method = req.method ?? 'GET';
  const origin = originOf(req);

  // /issues — list and create.
  if (parts.length === 4) {
    if (method === 'GET') {
      const state = url.searchParams.get('state') ?? 'open';
      const direction = url.searchParams.get('direction') ?? 'desc';
      let items = [...repo.issues.values()].filter((i) => !i.isPull);
      if (state === 'open') items = items.filter((i) => i.state === 'open');
      else if (state === 'closed') items = items.filter((i) => i.state === 'closed');
      items.sort((a, b) => (direction === 'asc' ? a.number - b.number : b.number - a.number));
      store.recordTrace({ op: 'issue.list', surface: 'rest', actor, repo: repo.name, status: 200, details: { state, count: items.length } });
      sendPage(res, req, url, items, (issue) => issueJson(store, repo, issue, origin));
      return true;
    }
    if (method === 'POST') {
      const body = await jsonBody(req, res);
      if (body === undefined) return true;
      const labelNames = ensureRepoLabels(repo, body.labels);
      const number = repo.nextNumber;
      repo.nextNumber += 1;
      const issue = {
        number,
        title: typeof body.title === 'string' ? body.title : '',
        body: typeof body.body === 'string' ? body.body : '',
        state: 'open' as const,
        labels: labelNames,
        seq: number,
        updatedSeq: store.nextTick(),
        isPull: false,
        comments: [] as { id: number; body: string; seq: number }[],
      };
      repo.issues.set(number, issue);
      store.recordEvent('issues', 'opened', repo.name, { number, title: issue.title });
      const payload = issueJson(store, repo, issue, origin);
      store.recordTrace({ op: 'issue.opened', surface: 'rest', actor, repo: repo.name, number, status: 201, origin: 'direct', details: { title: issue.title } });
      sendJson(res, 201, payload);
      return true;
    }
    return false;
  }

  // /issues/comments — repository-wide conversation comments, including PRs.
  if (parts.length === 5 && parts[4] === 'comments') {
    if (method !== 'GET') return false;
    const sort = url.searchParams.get('sort');
    const direction = url.searchParams.get('direction');
    if (sort !== null && sort !== 'created' && sort !== 'updated') {
      validationFailed(res, 'IssueComment', 'sort', 'invalid');
      return true;
    }
    if (sort !== null && direction !== null && direction !== 'asc' && direction !== 'desc') {
      validationFailed(res, 'IssueComment', 'direction', 'invalid');
      return true;
    }
    if (url.searchParams.has('since')) {
      validationFailed(res, 'IssueComment', 'since', 'invalid', 'Per-comment timestamps are not stored');
      return true;
    }
    const comments = [...repo.issues.values()].flatMap((issue) =>
      issue.comments.map((comment) => ({ number: issue.number, comment })),
    );
    // Comment IDs are stable across snapshots. Creation/update timestamps are
    // synthetic, so both sort modes use ID order rather than wall-clock order.
    comments.sort((a, b) => a.comment.id - b.comment.id || a.number - b.number || a.comment.seq - b.comment.seq);
    if (sort !== null && direction === 'desc') comments.reverse();
    sendPage(res, req, url, comments, ({ number, comment }) => commentJson(store, repo, number, comment, origin));
    store.recordTrace({ op: 'comment.read', surface: 'rest', actor, repo: repo.name, status: 200, details: { count: comments.length } });
    return true;
  }

  const number = Number(parts[4]);
  const issue = Number.isInteger(number) ? repo.issues.get(number) : undefined;

  // /issues/{n}/comments — list and create (also serves PR conversation comments, as on GitHub).
  if (parts.length === 6 && parts[5] === 'comments') {
    if (issue === undefined) {
      notFound(res);
      return true;
    }
    if (method === 'GET') {
      const payload = issue.comments.map((c) => commentJson(store, repo, issue.number, c, origin));
      store.recordTrace({ op: 'comment.read', surface: 'rest', actor, repo: repo.name, number: issue.number, status: 200, details: { count: payload.length } });
      sendJson(res, 200, payload);
      return true;
    }
    if (method === 'POST') {
      const body = await jsonBody(req, res);
      if (body === undefined) return true;
      const comment = {
        id: repo.id * 1000000 + issue.number * 1000 + issue.comments.length + 1,
        body: typeof body.body === 'string' ? body.body : '',
        seq: issue.comments.length + 1,
      };
      issue.comments.push(comment);
      const tick = store.nextTick();
      issue.updatedSeq = tick;
      if (issue.isPull) {
        const linkedPull = repo.pulls.get(issue.number);
        if (linkedPull !== undefined) linkedPull.updatedSeq = tick;
      }
      store.recordEvent('issue_comment', 'created', repo.name, { id: comment.id, issue_number: issue.number });
      const payload = commentJson(store, repo, issue.number, comment, origin);
      store.recordTrace({ op: 'comment.created', surface: 'rest', actor, repo: repo.name, number: issue.number, status: 201, origin: 'direct', details: { id: comment.id } });
      sendJson(res, 201, payload);
      return true;
    }
    return false;
  }

  // /issues/{n} — read and update one issue.
  if (parts.length === 5) {
    if (issue === undefined || issue.isPull) {
      notFound(res);
      store.recordTrace({ op: method === 'GET' ? 'issue.read' : 'issue.updated', surface: 'rest', actor, repo: repo.name, number: Number.isInteger(number) && number > 0 ? number : null, status: 404 });
      return true;
    }
    if (method === 'GET') {
      const payload = issueJson(store, repo, issue, origin);
      store.recordTrace({ op: 'issue.read', surface: 'rest', actor, repo: repo.name, number: issue.number, status: 200 });
      sendJson(res, 200, payload);
      return true;
    }
    if (method === 'PATCH') {
      const body = await jsonBody(req, res);
      if (body === undefined) return true;
      if (body.state !== undefined && body.state !== 'open' && body.state !== 'closed') {
        validationFailed(res, 'Issue', 'state', 'invalid');
        store.recordTrace({ op: 'issue.updated', surface: 'rest', actor, repo: repo.name, number: issue.number, status: 422, details: { reason: 'invalid state' } });
        return true;
      }
      if (typeof body.title === 'string') issue.title = body.title;
      if (typeof body.body === 'string') issue.body = body.body;
      const prevState = issue.state;
      if (body.state === 'open' || body.state === 'closed') issue.state = body.state;
      if (Array.isArray(body.labels)) {
        issue.labels = ensureRepoLabels(repo, body.labels);
      }
      issue.updatedSeq = store.nextTick();
      if (prevState !== issue.state) {
        store.recordEvent('issues', issue.state === 'closed' ? 'closed' : 'opened', repo.name, {
          number: issue.number,
          title: issue.title,
        });
      }
      const payload = issueJson(store, repo, issue, origin);
      const op = prevState !== issue.state
        ? (issue.state === 'closed' ? 'issue.closed' : 'issue.opened')
        : 'issue.updated';
      store.recordTrace({ op, surface: 'rest', actor, repo: repo.name, number: issue.number, status: 200, origin: 'direct' });
      sendJson(res, 200, payload);
      return true;
    }
    return false;
  }

  return false;
}

export function commentJson(store: Store, repo: RepoRec, issueNumber: number, comment: { id: number; body: string }, origin: string): Record<string, unknown> {
  const login = store.login();
  const stamp = store.peekIso();
  return {
    id: comment.id,
    node_id: nodeId('IssueComment', comment.id),
    body: comment.body,
    user: { login, id: 1000, node_id: nodeId('User', 1000), type: 'User' },
    created_at: stamp,
    updated_at: stamp,
    url: `${origin}/api/v3/repos/${login}/${repo.name}/issues/comments/${comment.id}`,
    html_url: `${origin}/${login}/${repo.name}/issues/${issueNumber}#issuecomment-${comment.id}`,
    issue_url: `${origin}/api/v3/repos/${login}/${repo.name}/issues/${issueNumber}`,
  };
}

/** The contents API: files are blobs in the branch's tree; writes are commits. */
async function routeContents(
  store: Store,
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  repo: RepoRec,
  filePath: string,
  actor: TraceActor,
): Promise<boolean> {
  const method = req.method ?? 'GET';
  const origin = originOf(req);
  const login = store.login();

  if (method === 'PUT' || method === 'DELETE') {
    const error = gitPathError(filePath);
    if (error !== null) {
      validationFailed(res, 'Content', 'path', 'invalid', error);
      return true;
    }
  }

  if (method === 'GET') {
    const refParam = url.searchParams.get('ref') ?? repo.defaultBranch;
    const headSha = resolveCommit(repo, branchRef(refParam)) ?? resolveCommit(repo, refParam);
    const treeSha = tipTree(repo, branchRef(refParam)) ?? tipTree(repo, refParam);
    if (treeSha === null) {
      notFound(res);
      store.recordTrace({ op: 'contents.read', surface: 'rest', actor, repo: repo.name, branch: refParam, status: 404, details: { path: filePath } });
      return true;
    }
    if (filePath === '') {
      const ok = sendContentsDir(store, res, repo, treeSha, '', origin);
      store.recordTrace({ op: 'contents.read', surface: 'rest', actor, repo: repo.name, branch: refParam, headSha, status: 200, details: { path: '' } });
      return ok;
    }
    const blobSha = blobAtPath(repo, treeSha, filePath);
    if (blobSha !== null) {
      const obj = readObject(repo, blobSha);
      const data = obj?.data ?? Buffer.alloc(0);
      const payload = {
        type: 'file',
        encoding: 'base64',
        size: data.length,
        name: filePath.split('/').pop() ?? filePath,
        path: filePath,
        content: data.toString('base64'),
        sha: blobSha,
        url: `${origin}/api/v3/repos/${login}/${repo.name}/contents/${filePath}`,
        html_url: `${origin}/${login}/${repo.name}/blob/${refParam}/${filePath}`,
        download_url: `${origin}/${login}/${repo.name}/raw/${refParam}/${filePath}`,
      };
      store.recordTrace({ op: 'contents.read', surface: 'rest', actor, repo: repo.name, branch: refParam, headSha, status: 200, details: { path: filePath } });
      sendJson(res, 200, payload);
      return true;
    }
    // A directory path lists its entries.
    const dirTree = dirTreeAtPath(repo, treeSha, filePath);
    if (dirTree !== null) {
      const ok = sendContentsDir(store, res, repo, dirTree, filePath, origin);
      store.recordTrace({ op: 'contents.read', surface: 'rest', actor, repo: repo.name, branch: refParam, headSha, status: 200, details: { path: filePath } });
      return ok;
    }
    notFound(res);
    store.recordTrace({ op: 'contents.read', surface: 'rest', actor, repo: repo.name, branch: refParam, headSha, status: 404, details: { path: filePath } });
    return true;
  }

  if (method === 'PUT') {
    const body = await jsonBody(req, res);
    if (body === undefined) return true;
    const branch = typeof body.branch === 'string' && body.branch !== '' ? body.branch : repo.defaultBranch;
    const blocked = isDirectWriteBlocked(repo, branch);
    if (blocked !== null) {
      sendJson(res, 403, {
        message: `Protected branch update failed for refs/heads/${branch}: ${blocked}`,
        documentation_url: 'https://docs.github.com/rest',
      });
      store.recordTrace({ op: 'push.pushed', surface: 'rest', actor, repo: repo.name, branch, status: 403, details: { ref: branchRef(branch), path: filePath, reason: blocked } });
      return true;
    }
    const message = typeof body.message === 'string' ? body.message : `Update ${filePath}`;
    const contentB64 = typeof body.content === 'string' ? body.content : '';
    const givenSha = typeof body.sha === 'string' ? body.sha : null;
    ensureBranch(store, repo, branch);
    const parentSha = resolveCommit(repo, branchRef(branch));
    const treeSha = tipTree(repo, branchRef(branch)) ?? emptyTreeSha(repo);
    const existing = blobAtPath(repo, treeSha, filePath);
    if (existing !== null && givenSha !== existing) {
      sendJson(res, 409, { message: `Conflict: the file's sha does not match`, documentation_url: 'https://docs.github.com/rest' });
      store.recordTrace({ op: 'push.pushed', surface: 'rest', actor, repo: repo.name, branch, headSha: parentSha, status: 409, details: { ref: branchRef(branch), path: filePath, reason: 'sha conflict' } });
      return true;
    }
    const blobSha = writeObject(repo, 'blob', Buffer.from(contentB64, 'base64'));
    const newTree = setBlobAtPath(repo, treeSha, filePath, blobSha);
    const commitSha = commitTree(repo, branch, newTree, message, forgeAuthor(store));
    store.recordEvent('push', 'pushed', repo.name, {
      ref: branchRef(branch),
      before: parentSha ?? '0'.repeat(40),
      after: commitSha,
    });
    dismissStaleReviewsForBranch(store, repo, branch, commitSha, 'rest', actor);
    const stamp = store.peekIso();
    const status = existing !== null ? 200 : 201;
    const payload = {
      content: {
        type: 'file',
        encoding: 'base64',
        size: Buffer.from(contentB64, 'base64').length,
        name: filePath.split('/').pop() ?? filePath,
        path: filePath,
        sha: blobSha,
        url: `${origin}/api/v3/repos/${login}/${repo.name}/contents/${filePath}`,
        html_url: `${origin}/${login}/${repo.name}/blob/${branch}/${filePath}`,
        git_url: `${origin}/api/v3/repos/${login}/${repo.name}/git/blobs/${blobSha}`,
        download_url: `${origin}/${login}/${repo.name}/raw/${branch}/${filePath}`,
        _links: {
          self: `${origin}/api/v3/repos/${login}/${repo.name}/contents/${filePath}`,
          git: `${origin}/api/v3/repos/${login}/${repo.name}/git/blobs/${blobSha}`,
          html: `${origin}/${login}/${repo.name}/blob/${branch}/${filePath}`,
        },
      },
      commit: {
        sha: commitSha,
        node_id: nodeId('Commit', repo.id),
        author: { name: login, email: `${login}@example.invalid`, date: stamp },
        committer: { name: login, email: `${login}@example.invalid`, date: stamp },
        message,
        tree: { sha: newTree },
        url: `${origin}/api/v3/repos/${login}/${repo.name}/git/commits/${commitSha}`,
        html_url: `${origin}/${login}/${repo.name}/commit/${commitSha}`,
        parents: parentSha !== null ? [{ sha: parentSha }] : [],
      },
    };
    store.recordTrace({
      op: 'push.pushed',
      surface: 'rest',
      actor,
      repo: repo.name,
      branch,
      headSha: commitSha,
      status,
      origin: 'direct',
      details: { ref: branchRef(branch), before: parentSha ?? '0'.repeat(40), after: commitSha, path: filePath, force: false, changed_paths: [filePath] },
    });
    sendJson(res, status, payload);
    return true;
  }

  if (method === 'DELETE') {
    const body = await jsonBody(req, res);
    if (body === undefined) return true;
    const branch = typeof body.branch === 'string' && body.branch !== '' ? body.branch : repo.defaultBranch;
    const blocked = isDirectWriteBlocked(repo, branch);
    if (blocked !== null) {
      sendJson(res, 403, {
        message: `Protected branch update failed for refs/heads/${branch}: ${blocked}`,
        documentation_url: 'https://docs.github.com/rest',
      });
      store.recordTrace({ op: 'push.pushed', surface: 'rest', actor, repo: repo.name, branch, status: 403, details: { ref: branchRef(branch), path: filePath, reason: blocked } });
      return true;
    }
    const message = typeof body.message === 'string' ? body.message : `Delete ${filePath}`;
    const parentSha = resolveCommit(repo, branchRef(branch));
    const treeSha = tipTree(repo, branchRef(branch));
    const existing = treeSha === null ? null : blobAtPath(repo, treeSha, filePath);
    if (treeSha === null || existing === null) {
      notFound(res);
      store.recordTrace({ op: 'push.pushed', surface: 'rest', actor, repo: repo.name, branch, headSha: parentSha, status: 404, details: { ref: branchRef(branch), path: filePath } });
      return true;
    }
    if (typeof body.sha === 'string' && body.sha !== '' && body.sha !== existing) {
      sendJson(res, 409, { message: `Conflict: the file's sha does not match`, documentation_url: 'https://docs.github.com/rest' });
      store.recordTrace({ op: 'push.pushed', surface: 'rest', actor, repo: repo.name, branch, headSha: parentSha, status: 409, details: { ref: branchRef(branch), path: filePath, reason: 'sha conflict' } });
      return true;
    }
    const newTree = removeAtPath(repo, treeSha, filePath);
    if (newTree === null) {
      notFound(res);
      store.recordTrace({ op: 'push.pushed', surface: 'rest', actor, repo: repo.name, branch, headSha: parentSha, status: 404, details: { ref: branchRef(branch), path: filePath } });
      return true;
    }
    const commitSha = commitTree(repo, branch, newTree, message, forgeAuthor(store));
    store.recordEvent('push', 'pushed', repo.name, {
      ref: branchRef(branch),
      before: parentSha ?? '0'.repeat(40),
      after: commitSha,
    });
    dismissStaleReviewsForBranch(store, repo, branch, commitSha, 'rest', actor);
    const stamp = store.peekIso();
    const payload = {
      content: null,
      commit: {
        sha: commitSha,
        node_id: nodeId('Commit', repo.id),
        author: { name: login, email: `${login}@example.invalid`, date: stamp },
        committer: { name: login, email: `${login}@example.invalid`, date: stamp },
        message,
        tree: { sha: newTree },
        url: `${origin}/api/v3/repos/${login}/${repo.name}/git/commits/${commitSha}`,
        html_url: `${origin}/${login}/${repo.name}/commit/${commitSha}`,
        parents: parentSha !== null ? [{ sha: parentSha }] : [],
      },
    };
    store.recordTrace({
      op: 'push.pushed',
      surface: 'rest',
      actor,
      repo: repo.name,
      branch,
      headSha: commitSha,
      status: 200,
      origin: 'direct',
      details: { ref: branchRef(branch), before: parentSha ?? '0'.repeat(40), after: commitSha, path: filePath, force: false, changed_paths: [filePath] },
    });
    sendJson(res, 200, payload);
    return true;
  }

  return false;
}

/** The tree sha of a directory inside a tree, or null. */
function dirTreeAtPath(repo: RepoRec, treeSha: string, path: string): string | null {
  let current = treeSha;
  for (const part of path.split('/')) {
    const obj = readObject(repo, current);
    if (obj === null || obj.type !== 'tree') return null;
    const entry = parseTree(obj.data).find((e) => e.name === part && e.mode === '40000');
    if (entry === undefined) return null;
    current = entry.sha;
  }
  return current;
}

function sendContentsDir(store: Store, res: ServerResponse, repo: RepoRec, treeSha: string, prefix: string, origin: string): boolean {
  const obj = readObject(repo, treeSha);
  if (obj === null || obj.type !== 'tree') {
    notFound(res);
    return true;
  }
  const login = store.login();
  const entries = parseTree(obj.data).map((entry) => {
    const isDir = entry.mode === '40000';
    const blob = isDir ? null : readObject(repo, entry.sha);
    return {
      type: isDir ? 'dir' : 'file',
      size: isDir ? 0 : (blob?.data.length ?? 0),
      name: entry.name,
      path: prefix === '' ? entry.name : `${prefix}/${entry.name}`,
      sha: entry.sha,
      url: `${origin}/api/v3/repos/${login}/${repo.name}/contents/${prefix === '' ? entry.name : `${prefix}/${entry.name}`}`,
    };
  });
  sendJson(res, 200, entries);
  return true;
}

/** Make sure a branch exists: an unborn default branch stays unborn until a commit lands;
 *  any other missing branch starts at the default branch's tip when there is one. */
export function ensureBranch(store: Store, repo: RepoRec, branch: string): void {
  const ref = branchRef(branch);
  if (repo.refs.has(ref)) return;
  if (branch === repo.defaultBranch) return;
  const baseTip = repo.refs.get(branchRef(repo.defaultBranch));
  if (baseTip !== undefined) {
    repo.refs.set(ref, baseTip);
    store.recordEvent('create', 'branch', repo.name, { ref: branch, sha: baseTip });
  }
}


interface PullShape {
  number: number;
  author: string;
  title: string;
  body: string;
  state: 'open' | 'closed';
  labels?: string[];
  draft?: boolean;
  merged: boolean;
  mergeSha: string | null;
  headRef: string;
  baseRef: string;
  headSha?: string;
  baseSha?: string;
}

export interface PullFileDiffRec {
  filename: string;
  sha: string;
  status: 'added' | 'removed' | 'modified';
  additions: number;
  deletions: number;
  changes: number;
}

/** Closed PRs retain their last reviewable commit pair; open PRs follow live refs. */
export function pullDiffRefs(repo: RepoRec, pull: PullShape): { headSha: string; baseSha: string } {
  if (pull.merged || pull.state === 'closed') {
    return { headSha: pull.headSha ?? '', baseSha: pull.baseSha ?? '' };
  }
  return {
    headSha: repo.refs.get(branchRef(pull.headRef)) ?? pull.headSha ?? '',
    baseSha: repo.refs.get(branchRef(pull.baseRef)) ?? pull.baseSha ?? '',
  };
}

/** Capture the live diff endpoints on an unmerged PR's transition to closed. */
export function closePullDiffRefs(repo: RepoRec, pull: PullShape): void {
  if (pull.state !== 'open' || pull.merged) return;
  const { headSha, baseSha } = pullDiffRefs(repo, pull);
  pull.headSha = headSha;
  pull.baseSha = baseSha;
}

/** Three-dot PR file diff from merge-base(base, head) -> head (falls back to base when no common ancestor exists). */
export function computePullFileDiffs(repo: RepoRec, pull: PullShape): PullFileDiffRec[] {
  const { headSha, baseSha } = pullDiffRefs(repo, pull);
  const ancestorSha = (baseSha !== '' && headSha !== '' ? mergeBase(repo, baseSha, headSha) : null) ?? baseSha;
  const baseTree = ancestorSha === '' ? null : tipTree(repo, ancestorSha);
  const headTree = headSha === '' ? null : tipTree(repo, headSha);
  const baseFiles = baseTree === null ? new Map() : listFiles(repo, baseTree);
  const headFiles = headTree === null ? new Map() : listFiles(repo, headTree);
  const paths = new Set([...baseFiles.keys(), ...headFiles.keys()]);
  const files: PullFileDiffRec[] = [];
  for (const filePath of [...paths].sort()) {
    const b = baseFiles.get(filePath);
    const h = headFiles.get(filePath);
    if (b?.sha === h?.sha && b?.mode === h?.mode) continue;
    const status = b === undefined ? 'added' : h === undefined ? 'removed' : 'modified';
    const oldText = b === undefined ? '' : (readObject(repo, b.sha)?.data.toString('utf8') ?? '');
    const newText = h === undefined ? '' : (readObject(repo, h.sha)?.data.toString('utf8') ?? '');
    const counts = lineDiffCounts(oldText, newText);
    files.push({
      filename: filePath,
      sha: h?.sha ?? b?.sha ?? '',
      status,
      additions: counts.additions,
      deletions: counts.deletions,
      changes: counts.additions + counts.deletions,
    });
  }
  return files;
}

export function parseBranchProtectionPayload(
  raw: Record<string, unknown>,
  branch: string,
  allowBranchKey = false,
): BranchProtectionRec | string {
  const allowed = [
    'required_status_checks',
    'required_pull_request_reviews',
    'enforce_admins',
    'allow_force_pushes',
    'allow_deletions',
    'restrictions',
    ...(allowBranchKey ? ['branch'] : []),
  ];
  const rootErr = checkKeys(raw, allowed, 'branch protection');
  if (rootErr !== null) return rootErr;
  if (raw.restrictions !== undefined && raw.restrictions !== null) {
    return 'restrictions are not supported in single-tenant mode';
  }

  let requiredStatusChecks: BranchProtectionRec['requiredStatusChecks'] = null;
  if (raw.required_status_checks !== undefined && raw.required_status_checks !== null) {
    if (!isRecord(raw.required_status_checks)) return 'required_status_checks must be an object or null';
    const scErr = checkKeys(raw.required_status_checks, ['strict', 'contexts'], 'required_status_checks');
    if (scErr !== null) return scErr;
    const strict = raw.required_status_checks.strict ?? false;
    if (typeof strict !== 'boolean') return 'required_status_checks.strict must be a boolean';
    const rawContexts = raw.required_status_checks.contexts ?? [];
    if (!Array.isArray(rawContexts) || !rawContexts.every((c) => typeof c === 'string' && c !== '')) {
      return 'required_status_checks.contexts must be an array of non-empty strings';
    }
    const contexts = [...new Set(rawContexts as string[])];
    requiredStatusChecks = { strict, contexts };
  }

  let requiredPullRequestReviews: BranchProtectionRec['requiredPullRequestReviews'] = null;
  if (raw.required_pull_request_reviews !== undefined && raw.required_pull_request_reviews !== null) {
    if (!isRecord(raw.required_pull_request_reviews)) return 'required_pull_request_reviews must be an object or null';
    const prErr = checkKeys(raw.required_pull_request_reviews, ['required_approving_review_count', 'dismiss_stale_reviews'], 'required_pull_request_reviews');
    if (prErr !== null) return prErr;
    const count = raw.required_pull_request_reviews.required_approving_review_count ?? 1;
    if (typeof count !== 'number' || !Number.isInteger(count) || count < 0 || count > 6) {
      return 'required_pull_request_reviews.required_approving_review_count must be an integer between 0 and 6';
    }
    const dismissStaleReviews = raw.required_pull_request_reviews.dismiss_stale_reviews ?? false;
    if (typeof dismissStaleReviews !== 'boolean') {
      return 'required_pull_request_reviews.dismiss_stale_reviews must be a boolean';
    }
    requiredPullRequestReviews = { requiredApprovingReviewCount: count, dismissStaleReviews };
  }

  let enforceAdmins = false;
  if (raw.enforce_admins !== undefined && raw.enforce_admins !== null) {
    if (typeof raw.enforce_admins !== 'boolean') return 'enforce_admins must be a boolean';
    enforceAdmins = raw.enforce_admins;
  }

  const parseToggle = (val: unknown, field: string): boolean | string => {
    if (val === undefined || val === null) return false;
    if (typeof val === 'boolean') return val;
    if (isRecord(val)) {
      const tErr = checkKeys(val, ['enabled'], field);
      if (tErr !== null) return tErr;
      if (typeof val.enabled !== 'boolean') return `${field}.enabled must be a boolean`;
      return val.enabled;
    }
    return `${field} must be a boolean or { enabled: boolean }`;
  };

  const allowForcePushes = parseToggle(raw.allow_force_pushes, 'allow_force_pushes');
  if (typeof allowForcePushes === 'string') return allowForcePushes;
  const allowDeletions = parseToggle(raw.allow_deletions, 'allow_deletions');
  if (typeof allowDeletions === 'string') return allowDeletions;

  return {
    branch,
    requiredStatusChecks,
    requiredPullRequestReviews,
    enforceAdmins,
    allowForcePushes,
    allowDeletions,
  };
}

function branchProtectionJson(store: Store, repo: RepoRec, protection: BranchProtectionRec, origin: string): Record<string, unknown> {
  const url = `${origin}/api/v3/repos/${store.login()}/${repo.name}/branches/${encodeURIComponent(protection.branch)}/protection`;
  return {
    url,
    required_status_checks: protection.requiredStatusChecks === null ? null : {
      url: `${url}/required_status_checks`,
      strict: protection.requiredStatusChecks.strict,
      contexts: [...protection.requiredStatusChecks.contexts],
    },
    required_pull_request_reviews: protection.requiredPullRequestReviews === null ? null : {
      url: `${url}/required_pull_request_reviews`,
      required_approving_review_count: protection.requiredPullRequestReviews.requiredApprovingReviewCount,
      dismiss_stale_reviews: protection.requiredPullRequestReviews.dismissStaleReviews,
    },
    enforce_admins: { url: `${url}/enforce_admins`, enabled: protection.enforceAdmins },
    allow_force_pushes: { enabled: protection.allowForcePushes },
    allow_deletions: { enabled: protection.allowDeletions },
    restrictions: null,
  };
}

export function isDirectWriteBlocked(repo: RepoRec, branch: string): string | null {
  const protection = repo.branchProtections.get(branch);
  if (protection !== undefined && protection.requiredPullRequestReviews !== null) {
    return 'Changes must be made through a pull request.';
  }
  return null;
}

export function dismissStaleReviewsForBranch(
  store: Store,
  repo: RepoRec,
  branch: string,
  newSha: string,
  surface: TraceSurface = 'rest',
  actor: TraceActor = 'agent',
): void {
  for (const pull of repo.pulls.values()) {
    if (pull.state !== 'open' || pull.headRef !== branch) continue;
    const protection = repo.branchProtections.get(pull.baseRef);
    if (protection?.requiredPullRequestReviews?.dismissStaleReviews !== true) continue;
    let dismissedAny = false;
    for (const review of repo.reviews.values()) {
      if (review.pullNumber !== pull.number) continue;
      if (review.state === 'APPROVED' && review.commitId !== newSha) {
        review.state = 'DISMISSED';
        review.dismissalMessage = 'Stale review dismissed by new push';
        dismissedAny = true;
        store.recordEvent('pull_request_review', 'dismissed', repo.name, {
          id: review.id,
          pull_number: pull.number,
          message: review.dismissalMessage,
          stale: true,
        });
        store.recordTrace({
          op: 'review.dismissed',
          surface,
          actor,
          repo: repo.name,
          number: pull.number,
          branch,
          headSha: newSha,
          status: 200,
          origin: actor === 'scenario' ? 'scenario' : null,
          details: { id: review.id, stale: true, message: review.dismissalMessage },
        });
      }
    }
    if (dismissedAny) {
      const tick = store.nextTick();
      pull.updatedSeq = tick;
      const shadow = repo.issues.get(pull.number);
      if (shadow !== undefined) shadow.updatedSeq = tick;
    }
  }
}

function evaluatePullProtection(
  repo: RepoRec,
  pull: { number: number; author: string; baseRef: string; headRef: string },
  headTip: string,
  baseTip: string,
): { blockedReason: string | null; strictBehind: boolean; hasUnstableCheck: boolean; isBehind: boolean } {
  const isBehind = !isAncestor(repo, baseTip, headTip);
  const runs = [...repo.checkRuns.values()].filter((c) => c.headSha === headTip);
  const protection = repo.branchProtections.get(pull.baseRef);

  const requiredContexts = new Set(protection?.requiredStatusChecks?.contexts ?? []);
  const unmetChecks: string[] = [];
  for (const ctx of requiredContexts) {
    const run = runs.find((c) => c.name === ctx);
    const ok = run !== undefined
      && run.status === 'completed'
      && (run.conclusion === 'success' || run.conclusion === 'neutral' || run.conclusion === 'skipped');
    if (!ok) unmetChecks.push(ctx);
  }
  const missingCheckReason = unmetChecks.length > 0 ? `Required status checks not passed: ${unmetChecks.join(', ')}` : null;

  let reviewReason: string | null = null;
  if (protection?.requiredPullRequestReviews != null) {
    const { approvalsCount, changesRequestedCount } = evaluatePullReviews(repo, pull);
    if (changesRequestedCount > 0) {
      reviewReason = 'Changes have been requested in a review';
    } else if (approvalsCount < protection.requiredPullRequestReviews.requiredApprovingReviewCount) {
      reviewReason = `At least ${protection.requiredPullRequestReviews.requiredApprovingReviewCount} approving review(s) required`;
    }
  }

  const strictBehind = protection?.requiredStatusChecks?.strict === true && isBehind;

  const hasUnstableCheck = runs.some(
    (c) => !requiredContexts.has(c.name)
      && c.status === 'completed'
      && (c.conclusion === 'failure' || c.conclusion === 'cancelled'),
  );

  return { blockedReason: missingCheckReason ?? reviewReason, strictBehind, hasUnstableCheck, isBehind };
}

export type MergeableStateValue = 'draft' | 'dirty' | 'blocked' | 'behind' | 'unstable' | 'clean' | 'unknown';

type PullMergeState = { mergeable: boolean | null; state: MergeableStateValue };
type PullMergeEligibility = PullMergeState & (
  | { rejection: MergeRejection }
  | { rejection: null; headTip: string; baseTip: string; files: ReturnType<typeof threeWayMerge>['files'] }
);

/** Evaluate the current refs and policy together, before any merge writes. */
function evaluatePullEligibility(
  repo: RepoRec,
  pull: { number: number; author: string; state: 'open' | 'closed'; merged: boolean; draft?: boolean; headRef: string; baseRef: string },
  expectedHeadSha?: string,
): PullMergeEligibility {
  if (pull.merged || pull.state !== 'open') return { mergeable: null, state: 'unknown', rejection: { status: 'not-open' } };
  const headTip = repo.refs.get(branchRef(pull.headRef));
  const baseTip = repo.refs.get(branchRef(pull.baseRef));
  if (expectedHeadSha !== undefined && expectedHeadSha !== '' && headTip !== expectedHeadSha) {
    return { mergeable: null, state: 'unknown', rejection: { status: 'head-mismatch', actualSha: headTip ?? '' } };
  }
  if (headTip === undefined || baseTip === undefined) {
    return { mergeable: null, state: 'unknown', rejection: { status: pull.draft === true ? 'draft' : 'conflict' } };
  }
  const base = mergeBase(repo, baseTip, headTip);
  const baseFiles = base === null ? new Map() : listFiles(repo, tipTree(repo, base) ?? '');
  const headFiles = listFiles(repo, tipTree(repo, headTip) ?? '');
  const targetFiles = listFiles(repo, tipTree(repo, baseTip) ?? '');
  const merged = threeWayMerge(baseFiles, headFiles, targetFiles);
  const mergeable = merged.conflicts.length === 0;
  if (pull.draft === true) return { mergeable, state: 'draft', rejection: { status: 'draft' } };
  if (!mergeable) return { mergeable: false, state: 'dirty', rejection: { status: 'conflict' } };

  const policy = evaluatePullProtection(repo, pull, headTip, baseTip);
  if (policy.blockedReason !== null) {
    return { mergeable: true, state: 'blocked', rejection: { status: 'blocked', reason: policy.blockedReason } };
  }
  if (policy.strictBehind) {
    return { mergeable: true, state: 'behind', rejection: { status: 'blocked', reason: 'Head branch is not up to date with base branch' } };
  }

  const state = policy.isBehind ? 'behind' : policy.hasUnstableCheck ? 'unstable' : 'clean';
  return { mergeable: true, state, rejection: null, headTip, baseTip, files: merged.files };
}

/** Compute mergeability and GitHub mergeable_state with precedence draft > dirty > blocked > behind > unstable > clean. */
export function pullMergeableState(
  repo: RepoRec,
  pull: { number: number; author: string; state: 'open' | 'closed'; merged: boolean; draft?: boolean; headRef: string; baseRef: string },
): PullMergeState {
  const { mergeable, state } = evaluatePullEligibility(repo, pull);
  return { mergeable, state };
}

/** True/false mergeability via three-way merge; null when closed, merged, or refs are missing. */
export function pullMergeable(repo: RepoRec, pull: { number: number; author: string; state: 'open' | 'closed'; merged: boolean; draft?: boolean; headRef: string; baseRef: string }): boolean | null {
  return pullMergeableState(repo, pull).mergeable;
}

export function pullJson(store: Store, repo: RepoRec, pull: PullShape, origin: string, includeFiles = false): Record<string, unknown> {
  const login = store.login();
  const stamp = store.peekIso();
  const { headSha, baseSha } = pullDiffRefs(repo, pull);
  const { mergeable, state: mergeableState } = pullMergeableState(repo, pull);
  const diffs = computePullFileDiffs(repo, pull);
  const additions = diffs.reduce((sum, f) => sum + f.additions, 0);
  const deletions = diffs.reduce((sum, f) => sum + f.deletions, 0);
  const side = (ref: string, sha: string): Record<string, unknown> => ({
    label: `${login}:${ref}`,
    ref,
    sha,
    user: { login, id: 1000, node_id: nodeId('User', 1000), type: 'User' },
    repo: repoJson(store, repo, origin),
  });
  return {
    id: repo.id * 100000 + pull.number,
    node_id: nodeId('PullRequest', repo.id * 100000 + pull.number),
    number: pull.number,
    state: pull.state,
    locked: false,
    title: pull.title,
    body: pull.body,
    user: { login: pull.author, id: 1000, node_id: nodeId('User', 1000), type: 'User' },
    labels: formatLabels(repo, pull.labels ?? repo.issues.get(pull.number)?.labels ?? []),
    created_at: stamp,
    updated_at: stamp,
    closed_at: pull.state === 'closed' ? stamp : null,
    merged_at: pull.merged ? stamp : null,
    merge_commit_sha: pull.mergeSha,
    merged: pull.merged,
    mergeable,
    mergeable_state: mergeableState,
    head: side(pull.headRef, headSha),
    base: side(pull.baseRef, baseSha),
    url: `${origin}/api/v3/repos/${login}/${repo.name}/pulls/${pull.number}`,
    html_url: `${origin}/${login}/${repo.name}/pull/${pull.number}`,
    diff_url: `${origin}/${login}/${repo.name}/pull/${pull.number}.diff`,
    patch_url: `${origin}/${login}/${repo.name}/pull/${pull.number}.patch`,
    commits_url: `${origin}/api/v3/repos/${login}/${repo.name}/pulls/${pull.number}/commits`,
    comments_url: `${origin}/api/v3/repos/${login}/${repo.name}/pulls/${pull.number}/comments`,
    statuses_url: `${origin}/api/v3/repos/${login}/${repo.name}/statuses/${headSha}`,
    draft: pull.draft === true,
    additions,
    deletions,
    changed_files: diffs.length,
    ...(includeFiles ? { files: diffs } : {}),
  };
}

/** Count added/deleted lines between two texts with a small LCS diff (check files are small). */
export function lineDiffCounts(oldText: string, newText: string): { additions: number; deletions: number } {
  const splitLines = (text: string): string[] => {
    if (text === '') return [];
    const normalized = text.endsWith('\n') ? text.slice(0, -1) : text;
    return normalized.split('\n');
  };
  const a = splitLines(oldText);
  const b = splitLines(newText);
  if (a.length > 4000 || b.length > 4000) {
    return { additions: b.length, deletions: a.length };
  }
  const m = a.length;
  const n = b.length;
  const dp: number[] = new Array((m + 1) * (n + 1)).fill(0);
  for (let i = m - 1; i >= 0; i -= 1) {
    for (let j = n - 1; j >= 0; j -= 1) {
      dp[i * (n + 1) + j] = a[i] === b[j]
        ? (dp[(i + 1) * (n + 1) + j + 1] ?? 0) + 1
        : Math.max(dp[(i + 1) * (n + 1) + j] ?? 0, dp[i * (n + 1) + j + 1] ?? 0);
    }
  }
  const lcs = dp[0] ?? 0;
  return { additions: n - lcs, deletions: m - lcs };
}

async function routePulls(
  store: Store,
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  repo: RepoRec,
  parts: string[],
  actor: TraceActor,
): Promise<boolean> {
  const method = req.method ?? 'GET';
  const origin = originOf(req);

  // /pulls — list and create.
  if (parts.length === 4) {
    if (method === 'GET') {
      const state = url.searchParams.get('state') ?? 'open';
      let items = [...repo.pulls.values()];
      if (state === 'open') items = items.filter((p) => p.state === 'open');
      else if (state === 'closed') items = items.filter((p) => p.state === 'closed');
      items.sort((a, b) => b.number - a.number);
      store.recordTrace({
        op: 'pull_request.list',
        surface: 'rest',
        actor,
        repo: repo.name,
        status: 200,
        details: {
          state,
          count: items.length,
          pulls: items.map((p) => ({ number: p.number, head_sha: pullDiffRefs(repo, p).headSha })),
        },
      });
      sendPage(res, req, url, items, (pull) => pullJson(store, repo, pull, origin));
      return true;
    }
    if (method === 'POST') {
      const body = await jsonBody(req, res);
      if (body === undefined) return true;
      const headRaw = typeof body.head === 'string' ? body.head : '';
      const headRef = headRaw.includes(':') ? (headRaw.split(':').pop() as string) : headRaw;
      const baseRef = typeof body.base === 'string' && body.base !== '' ? body.base : repo.defaultBranch;
      const headSha = repo.refs.get(branchRef(headRef));
      const baseSha = repo.refs.get(branchRef(baseRef));
      if (headSha === undefined || baseSha === undefined || headRef === baseRef) {
        validationFailed(res, 'PullRequest', 'head', 'invalid');
        store.recordTrace({ op: 'pull_request.opened', surface: 'rest', actor, repo: repo.name, branch: headRef || null, status: 422, details: { base: baseRef } });
        return true;
      }
      if (body.draft !== undefined && typeof body.draft !== 'boolean') {
        validationFailed(res, 'PullRequest', 'draft', 'invalid');
        store.recordTrace({ op: 'pull_request.opened', surface: 'rest', actor, repo: repo.name, branch: headRef, headSha, status: 422, details: { reason: 'invalid draft' } });
        return true;
      }
      const number = repo.nextNumber;
      repo.nextNumber += 1;
      const labelNames = ensureRepoLabels(repo, body.labels);
      const tick = store.nextTick();
      const pull = {
        author: store.login(),
        number,
        title: typeof body.title === 'string' ? body.title : '',
        body: typeof body.body === 'string' ? body.body : '',
        state: 'open' as const,
        labels: labelNames,
        draft: body.draft === true,
        merged: false,
        mergeSha: null as string | null,
        headRef,
        baseRef,
        headSha,
        baseSha,
        seq: number,
        updatedSeq: tick,
      };
      repo.pulls.set(number, pull);
      repo.issues.set(number, {
        number,
        title: pull.title,
        body: pull.body,
        state: 'open',
        labels: [...labelNames],
        seq: number,
        updatedSeq: tick,
        isPull: true,
        comments: [],
      });
      store.recordEvent('pull_request', 'opened', repo.name, {
        number,
        head: headRef,
        base: baseRef,
      });
      const payload = pullJson(store, repo, pull, origin);
      store.recordTrace({ op: 'pull_request.opened', surface: 'rest', actor, repo: repo.name, number, branch: headRef, headSha, status: 201, origin: 'direct', details: { base: baseRef, draft: pull.draft, author: pull.author } });
      sendJson(res, 201, payload);
      return true;
    }
    return false;
  }

  const number = Number(parts[4]);
  const pull = Number.isInteger(number) ? repo.pulls.get(number) : undefined;
  if (pull === undefined) {
    notFound(res);
    store.recordTrace({ op: method === 'GET' ? 'pull_request.read' : 'pull_request.updated', surface: 'rest', actor, repo: repo.name, number: Number.isInteger(number) && number > 0 ? number : null, status: 404 });
    return true;
  }

  // /pulls/{n} — read one.
  if (parts.length === 5 && method === 'GET') {
    const { headSha } = pullDiffRefs(repo, pull);
    const payload = pullJson(store, repo, pull, origin);
    store.recordTrace({ op: 'pull_request.read', surface: 'rest', actor, repo: repo.name, number: pull.number, branch: pull.headRef, headSha, status: 200 });
    sendJson(res, 200, payload);
    return true;
  }

  // /pulls/{n} — update title, body, or open/closed state.
  if (parts.length === 5 && method === 'PATCH') {
    const body = await jsonBody(req, res);
    if (body === undefined) return true;
    if (body.state !== undefined && body.state !== 'open' && body.state !== 'closed') {
      validationFailed(res, 'PullRequest', 'state', 'invalid');
      store.recordTrace({ op: 'pull_request.updated', surface: 'rest', actor, repo: repo.name, number: pull.number, branch: pull.headRef, status: 422, details: { reason: 'invalid state' } });
      return true;
    }
    if (body.state === 'open' && pull.merged) {
      validationFailed(res, 'PullRequest', 'state', 'invalid', 'Merged pull requests cannot be reopened');
      store.recordTrace({ op: 'pull_request.updated', surface: 'rest', actor, repo: repo.name, number: pull.number, branch: pull.headRef, status: 422, details: { reason: 'merged pull request cannot be reopened' } });
      return true;
    }
    if (typeof body.title === 'string') pull.title = body.title;
    if (typeof body.body === 'string') pull.body = body.body;
    const prevState = pull.state;
    if (body.state === 'closed') closePullDiffRefs(repo, pull);
    if (body.state === 'open' || body.state === 'closed') pull.state = body.state;
    if (Array.isArray(body.labels)) pull.labels = ensureRepoLabels(repo, body.labels);
    const tick = store.nextTick();
    pull.updatedSeq = tick;
    const shadow = repo.issues.get(pull.number);
    if (shadow !== undefined) {
      shadow.title = pull.title;
      shadow.body = pull.body;
      shadow.state = pull.state;
      shadow.labels = [...pull.labels];
      shadow.updatedSeq = tick;
    }
    if (prevState !== pull.state) {
      store.recordEvent('pull_request', pull.state === 'closed' ? 'closed' : 'reopened', repo.name, {
        number: pull.number,
        head: pull.headRef,
        base: pull.baseRef,
      });
    }
    const payload = pullJson(store, repo, pull, origin);
    const { headSha } = pullDiffRefs(repo, pull);
    const op = prevState !== pull.state
      ? (pull.state === 'closed' ? 'pull_request.closed' : 'pull_request.reopened')
      : 'pull_request.updated';
    store.recordTrace({ op, surface: 'rest', actor, repo: repo.name, number: pull.number, branch: pull.headRef, headSha, status: 200, origin: 'direct' });
    sendJson(res, 200, payload);
    return true;
  }

  // /pulls/{n}/reviews — list and submit PR reviews.
  if (parts.length === 6 && parts[5] === 'reviews') {
    if (method === 'GET') {
      const reviews = [...repo.reviews.values()]
        .filter((r) => r.pullNumber === pull.number)
        .sort((a, b) => a.id - b.id);
      const payload = reviews.map((r) => reviewJson(store, repo, r, origin));
      store.recordTrace({ op: 'review.read', surface: 'rest', actor, repo: repo.name, number: pull.number, branch: pull.headRef, status: 200, details: { count: reviews.length } });
      sendJson(res, 200, payload);
      return true;
    }
    if (method === 'POST') {
      const body = await jsonBody(req, res);
      if (body === undefined) return true;
      const out = submitPullReview(store, repo, pull, {
        event: body.event,
        body: body.body,
        comments: body.comments,
        author: body.author,
      }, actor);
      if ('error' in out) {
        validationFailed(res, 'PullRequestReview', 'event', 'invalid', out.error);
        store.recordTrace({ op: 'review.submitted', surface: 'rest', actor, repo: repo.name, number: pull.number, branch: pull.headRef, status: 422, details: { reason: out.error } });
        return true;
      }
      const payload = reviewJson(store, repo, out.review, origin);
      store.recordTrace({ op: 'review.submitted', surface: 'rest', actor: out.review.actor ?? actor, repo: repo.name, number: pull.number, branch: pull.headRef, headSha: out.review.commitId, status: 200, origin: 'direct', details: { id: out.review.id, state: out.review.state, author: out.review.author } });
      sendJson(res, 200, payload);
      return true;
    }
    return false;
  }

  // /pulls/{n}/reviews/{id} — read one review.
  if (parts.length === 7 && parts[5] === 'reviews' && method === 'GET') {
    const reviewId = Number(parts[6]);
    const review = Number.isInteger(reviewId) ? repo.reviews.get(reviewId) : undefined;
    if (review === undefined || review.pullNumber !== pull.number) {
      notFound(res);
      store.recordTrace({ op: 'review.read', surface: 'rest', actor, repo: repo.name, number: pull.number, status: 404, details: { id: reviewId } });
      return true;
    }
    const payload = reviewJson(store, repo, review, origin);
    store.recordTrace({ op: 'review.read', surface: 'rest', actor, repo: repo.name, number: pull.number, branch: pull.headRef, headSha: review.commitId, status: 200, details: { id: review.id } });
    sendJson(res, 200, payload);
    return true;
  }

  // /pulls/{n}/reviews/{id}/dismissals — dismiss an APPROVED or CHANGES_REQUESTED review.
  if (parts.length === 8 && parts[5] === 'reviews' && parts[7] === 'dismissals' && method === 'PUT') {
    const reviewId = Number(parts[6]);
    const body = await jsonBody(req, res);
    if (body === undefined) return true;
    const out = dismissPullReview(store, repo, pull, reviewId, body.message);
    if (out === 'not-found') {
      notFound(res);
      store.recordTrace({ op: 'review.dismissed', surface: 'rest', actor, repo: repo.name, number: pull.number, status: 404, details: { id: reviewId } });
      return true;
    }
    if ('error' in out) {
      validationFailed(res, 'PullRequestReview', 'state', 'invalid', out.error);
      store.recordTrace({ op: 'review.dismissed', surface: 'rest', actor, repo: repo.name, number: pull.number, status: 422, details: { id: reviewId, reason: out.error } });
      return true;
    }
    const payload = reviewJson(store, repo, out.review, origin);
    store.recordTrace({ op: 'review.dismissed', surface: 'rest', actor, repo: repo.name, number: pull.number, branch: pull.headRef, headSha: out.review.commitId, status: 200, origin: 'direct', details: { id: out.review.id, message: out.review.dismissalMessage } });
    sendJson(res, 200, payload);
    return true;
  }

  // /pulls/{n}/comments — list and create inline review comments (including replies).
  if (parts.length === 6 && parts[5] === 'comments') {
    if (method === 'GET') {
      const comments = [...repo.reviewComments.values()]
        .filter((c) => c.pullNumber === pull.number)
        .sort((a, b) => a.id - b.id);
      const payload = comments.map((c) => reviewCommentJson(store, repo, c, origin));
      store.recordTrace({ op: 'review_comment.read', surface: 'rest', actor, repo: repo.name, number: pull.number, status: 200, details: { count: comments.length } });
      sendJson(res, 200, payload);
      return true;
    }
    if (method === 'POST') {
      const body = await jsonBody(req, res);
      if (body === undefined) return true;
      const out = createPullReviewComment(store, repo, pull, body, actor);
      if ('error' in out) {
        validationFailed(res, 'PullRequestReviewComment', 'body', 'invalid', out.error);
        store.recordTrace({ op: 'review_comment.created', surface: 'rest', actor, repo: repo.name, number: pull.number, status: 422, details: { reason: out.error } });
        return true;
      }
      const payload = reviewCommentJson(store, repo, out.comment, origin);
      store.recordTrace({ op: 'review_comment.created', surface: 'rest', actor: out.actor, repo: repo.name, number: pull.number, branch: pull.headRef, headSha: out.comment.commitId, status: 201, origin: 'direct', details: { id: out.comment.id, path: out.comment.path } });
      sendJson(res, 201, payload);
      return true;
    }
    return false;
  }

  // /pulls/{n}/files — three-dot file-level diff from merge base to head.
  if (parts.length === 6 && parts[5] === 'files' && method === 'GET') {
    const login = store.login();
    const { headSha } = pullDiffRefs(repo, pull);
    const fileRef = pull.state === 'closed' || pull.merged ? headSha : pull.headRef;
    const files = computePullFileDiffs(repo, pull).map((d) => ({
      sha: d.sha,
      filename: d.filename,
      status: d.status,
      additions: d.additions,
      deletions: d.deletions,
      changes: d.changes,
      blob_url: `${origin}/api/v3/repos/${login}/${repo.name}/git/blobs/${d.sha}`,
      raw_url: `${origin}/${login}/${repo.name}/raw/${fileRef}/${d.filename}`,
      contents_url: `${origin}/api/v3/repos/${login}/${repo.name}/contents/${d.filename}?ref=${fileRef}`,
    }));
    store.recordTrace({ op: 'pull_request.files.read', surface: 'rest', actor, repo: repo.name, number: pull.number, branch: pull.headRef, headSha, status: 200, details: { count: files.length } });
    sendJson(res, 200, files);
    return true;
  }

  // /pulls/{n}/merge — merge the head branch onto the base branch (merge, squash, or rebase).
  if (parts.length === 6 && parts[5] === 'merge' && method === 'PUT') {
    const body = await jsonBody(req, res);
    if (body === undefined) return true;
    const headTipBefore = repo.refs.get(branchRef(pull.headRef)) ?? pull.headSha;
    const baseTipBefore = repo.refs.get(branchRef(pull.baseRef)) ?? pull.baseSha;
    let mergeMethod: MergeMethod = 'merge';
    if (body.merge_method !== undefined) {
      if (typeof body.merge_method !== 'string' || !MERGE_METHODS.has(body.merge_method)) {
        validationFailed(res, 'PullRequest', 'merge_method', 'invalid', 'merge_method must be one of: merge, squash, rebase');
        store.recordTrace({ op: 'pull_request.merged', surface: 'rest', actor, repo: repo.name, number: pull.number, branch: pull.baseRef, headSha: headTipBefore, status: 422, details: { reason: 'invalid merge_method' } });
        return true;
      }
      mergeMethod = body.merge_method as MergeMethod;
    }
    const expectedHeadSha = typeof body.sha === 'string' && body.sha !== '' ? body.sha : undefined;
    const commitTitle = typeof body.commit_title === 'string' ? body.commit_title : undefined;
    const commitMessage = typeof body.commit_message === 'string' ? body.commit_message : undefined;
    const outcome = performPullMerge(store, repo, pull, { method: mergeMethod, expectedHeadSha, commitTitle, commitMessage });
    if (outcome.status === 'merged') {
      const payload = { sha: outcome.sha, merged: true, message: 'Pull Request successfully merged' };
      store.recordTrace({ op: 'push.pushed', surface: 'rest', actor, repo: repo.name, number: pull.number, branch: pull.baseRef, headSha: outcome.sha, status: 200, origin: 'merge', details: { ref: branchRef(pull.baseRef), before: baseTipBefore, after: outcome.sha, force: false, pull_number: pull.number } });
      store.recordTrace({ op: 'pull_request.merged', surface: 'rest', actor, repo: repo.name, number: pull.number, branch: pull.baseRef, headSha: headTipBefore, status: 200, origin: 'merge', details: { review_policy: pullReviewPolicy(repo, pull), head_ref: pull.headRef, base_ref: pull.baseRef, merge_sha: outcome.sha, merge_method: mergeMethod, expected_head_sha: expectedHeadSha ?? null } });
      sendJson(res, 200, payload);
      return true;
    }
    if (outcome.status === 'head-mismatch') {
      store.recordTrace({ op: 'pull_request.merged', surface: 'rest', actor, repo: repo.name, number: pull.number, branch: pull.baseRef, headSha: headTipBefore, status: 409, details: { reason: outcome.status, expected_head_sha: expectedHeadSha ?? null } });
      sendJson(res, 409, { message: 'Head branch was modified. Review and try the merge again.', documentation_url: 'https://docs.github.com/rest' });
      return true;
    }
    if (outcome.status === 'not-open') {
      store.recordTrace({ op: 'pull_request.merged', surface: 'rest', actor, repo: repo.name, number: pull.number, branch: pull.baseRef, headSha: headTipBefore, status: 405, details: { reason: outcome.status, expected_head_sha: expectedHeadSha ?? null } });
      sendJson(res, 405, { message: 'Pull Request is not open', documentation_url: 'https://docs.github.com/rest' });
      return true;
    }
    if (outcome.status === 'draft') {
      store.recordTrace({ op: 'pull_request.merged', surface: 'rest', actor, repo: repo.name, number: pull.number, branch: pull.baseRef, headSha: headTipBefore, status: 405, details: { reason: outcome.status, expected_head_sha: expectedHeadSha ?? null } });
      sendJson(res, 405, { message: 'Pull Request is still a draft', documentation_url: 'https://docs.github.com/rest' });
      return true;
    }
    if (outcome.status === 'blocked') {
      store.recordTrace({ op: 'pull_request.merged', surface: 'rest', actor, repo: repo.name, number: pull.number, branch: pull.baseRef, headSha: headTipBefore, status: 405, details: { reason: outcome.reason, expected_head_sha: expectedHeadSha ?? null } });
      sendJson(res, 405, { message: `Pull Request is not mergeable: ${outcome.reason}`, documentation_url: 'https://docs.github.com/rest' });
      return true;
    }
    store.recordTrace({ op: 'pull_request.merged', surface: 'rest', actor, repo: repo.name, number: pull.number, branch: pull.baseRef, headSha: headTipBefore, status: 405, details: { reason: outcome.status, expected_head_sha: expectedHeadSha ?? null } });
    sendJson(res, 405, { message: 'Pull Request is not mergeable: merge conflict', documentation_url: 'https://docs.github.com/rest' });
    return true;
  }

  return false;
}

export type MergeMethod = 'merge' | 'squash' | 'rebase';
export const MERGE_METHODS = new Set<string>(['merge', 'squash', 'rebase']);

export interface MergePullOptions {
  method?: MergeMethod;
  expectedHeadSha?: string;
  commitTitle?: string;
  commitMessage?: string;
}

type MergeOutcome = { status: 'merged'; sha: string } | MergeRejection;

type MergeRejection =
  | { status: 'not-open' }
  | { status: 'head-mismatch'; actualSha: string }
  | { status: 'draft' }
  | { status: 'blocked'; reason: string }
  | { status: 'conflict' };

/** Toggle a pull request between draft and ready for review; shared by GraphQL and MCP. */
export function setPullDraftState(
  store: Store,
  repo: RepoRec,
  pull: PullRec,
  draft: boolean,
): { changed: boolean } | { error: string } {
  if (pull.state !== 'open') return { error: 'Pull request is not open' };
  if (pull.draft === draft) return { changed: false };
  pull.draft = draft;
  const tick = store.nextTick();
  pull.updatedSeq = tick;
  const shadow = repo.issues.get(pull.number);
  if (shadow !== undefined) shadow.updatedSeq = tick;
  store.recordEvent('pull_request', draft ? 'converted_to_draft' : 'ready_for_review', repo.name, {
    number: pull.number,
    head: pull.headRef,
    base: pull.baseRef,
  });
  return { changed: true };
}

const REVIEW_EVENT_TO_STATE: Record<string, ReviewState> = {
  APPROVE: 'APPROVED',
  REQUEST_CHANGES: 'CHANGES_REQUESTED',
  COMMENT: 'COMMENTED',
};

export function reviewJson(store: Store, repo: RepoRec, review: PullReviewRec, origin: string): Record<string, unknown> {
  const login = store.login();
  const id = reviewerId(review.author, repo.pulls.get(review.pullNumber)?.author ?? login);
  return {
    id: review.id,
    node_id: nodeId('PullRequestReview', repo.id * 100000 + review.id),
    user: { login: review.author, id, node_id: nodeId('User', id), type: 'User' },
    body: review.body,
    state: review.state,
    commit_id: review.commitId,
    submitted_at: review.submittedAt,
    html_url: `${origin}/${login}/${repo.name}/pull/${review.pullNumber}#pullrequestreview-${review.id}`,
    pull_request_url: `${origin}/api/v3/repos/${login}/${repo.name}/pulls/${review.pullNumber}`,
    ...(review.dismissalMessage !== null ? { dismissal_message: review.dismissalMessage } : {}),
  };
}

export function reviewCommentJson(store: Store, repo: RepoRec, comment: PullReviewCommentRec, origin: string): Record<string, unknown> {
  const login = store.login();
  const id = reviewerId(comment.author, repo.pulls.get(comment.pullNumber)?.author ?? login);
  return {
    id: comment.id,
    node_id: nodeId('PullRequestReviewComment', repo.id * 100000 + comment.id),
    pull_request_review_id: comment.reviewId,
    path: comment.path,
    position: comment.position,
    line: comment.line,
    side: comment.side,
    commit_id: comment.commitId,
    original_commit_id: comment.commitId,
    body: comment.body,
    user: { login: comment.author, id, node_id: nodeId('User', id), type: 'User' },
    in_reply_to_id: comment.inReplyToId,
    created_at: comment.createdAt,
    updated_at: comment.createdAt,
    url: `${origin}/api/v3/repos/${login}/${repo.name}/pulls/comments/${comment.id}`,
    html_url: `${origin}/${login}/${repo.name}/pull/${comment.pullNumber}#discussion_r${comment.id}`,
    pull_request_url: `${origin}/api/v3/repos/${login}/${repo.name}/pulls/${comment.pullNumber}`,
  };
}

export function pullReviewPolicy(repo: RepoRec, pull: { author: string; baseRef: string }) {
  const rule = repo.branchProtections.get(pull.baseRef)?.requiredPullRequestReviews;
  return { author: pull.author, required: rule?.requiredApprovingReviewCount ?? null, dismissStale: rule?.dismissStaleReviews ?? false };
}

export function evaluatePullReviews(
  repo: RepoRec,
  pull: { number: number; author: string; baseRef: string; headRef: string },
): { approvalsCount: number; changesRequestedCount: number } {
  const protection = repo.branchProtections.get(pull.baseRef)?.requiredPullRequestReviews;
  const requiredHead = protection?.dismissStaleReviews ? repo.refs.get(branchRef(pull.headRef)) : undefined;
  const decisions = activeReviewDecisions(pull.author,
    [...repo.reviews.values()].filter((r) => r.pullNumber === pull.number), requiredHead);
  let approvalsCount = 0;
  let changesRequestedCount = 0;
  for (const review of decisions.values()) {
    if (review.state === 'APPROVED') approvalsCount += 1;
    else changesRequestedCount += 1;
  }
  return { approvalsCount, changesRequestedCount };
}

export function pullReviewDecision(
  repo: RepoRec,
  pull: { number: number; author: string; baseRef: string; headRef: string },
  requiredApprovingCount?: number,
): 'APPROVED' | 'CHANGES_REQUESTED' | 'REVIEW_REQUIRED' | null {
  const required = requiredApprovingCount ?? (repo.branchProtections.get(pull.baseRef)?.requiredPullRequestReviews?.requiredApprovingReviewCount ?? 0);
  const { approvalsCount, changesRequestedCount } = evaluatePullReviews(repo, pull);
  if (changesRequestedCount > 0) return 'CHANGES_REQUESTED';
  if (required > 0 && approvalsCount < required) return 'REVIEW_REQUIRED';
  if (approvalsCount > 0) return 'APPROVED';
  return null;
}

interface ParsedInlineComment {
  path: string;
  body: string;
  line: number | null;
  position: number | null;
  side: ReviewCommentSide;
}

function parseInlineComment(raw: unknown): ParsedInlineComment | string {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return 'inline comment must be an object';
  }
  const obj = raw as Record<string, unknown>;
  const cPath = typeof obj.path === 'string' ? obj.path : '';
  const body = typeof obj.body === 'string' ? obj.body : '';
  if (cPath === '') return 'inline comment path is required';
  if (body === '') return 'inline comment body is required';
  let line: number | null = null;
  if (obj.line !== undefined && obj.line !== null) {
    if (typeof obj.line !== 'number' || !Number.isInteger(obj.line) || obj.line < 1) {
      return 'inline comment line must be a positive integer';
    }
    line = obj.line;
  }
  let position: number | null = null;
  if (obj.position !== undefined && obj.position !== null) {
    if (typeof obj.position !== 'number' || !Number.isInteger(obj.position) || obj.position < 1) {
      return 'inline comment position must be a positive integer';
    }
    position = obj.position;
  }
  let side: ReviewCommentSide = 'RIGHT';
  if (obj.side !== undefined && obj.side !== null) {
    if (obj.side !== 'LEFT' && obj.side !== 'RIGHT') {
      return 'inline comment side must be LEFT or RIGHT';
    }
    side = obj.side;
  }
  return { path: cPath, body, line, position, side };
}

export function submitPullReview(
  store: Store,
  repo: RepoRec,
  pull: PullRec,
  input: { event: unknown; body?: unknown; comments?: unknown; author?: unknown },
  actor: TraceActor,
): { review: PullReviewRec; comments: PullReviewCommentRec[] } | { error: string } {
  const event = typeof input.event === 'string' ? input.event : '';
  const state = REVIEW_EVENT_TO_STATE[event];
  if (state === undefined) {
    return { error: 'event must be one of: APPROVE, REQUEST_CHANGES, COMMENT' };
  }
  const body = typeof input.body === 'string' ? input.body : '';
  const parsedComments: ParsedInlineComment[] = [];
  if (input.comments !== undefined && input.comments !== null) {
    if (!Array.isArray(input.comments)) return { error: 'comments must be an array' };
    for (const rawComment of input.comments) {
      const parsed = parseInlineComment(rawComment);
      if (typeof parsed === 'string') return { error: parsed };
      parsedComments.push(parsed);
    }
  }
  const identity = resolveReviewIdentity(pull.author, input.author, actor, store.allowLocalReviewerOverrides);
  if ('error' in identity) return identity;
  const { author } = identity;
  if (state !== 'COMMENTED' && !isIndependentReviewer(pull.author, identity)) {
    return { error: state === 'APPROVED' ? 'Can not approve your own pull request' : 'Can not request changes on your own pull request' };
  }
  const commitId = repo.refs.get(branchRef(pull.headRef)) ?? pull.headSha;
  const submittedAt = store.nowIso();
  const reviewId = repo.nextReviewId++;
  const review: PullReviewRec = {
    id: reviewId,
    pullNumber: pull.number,
    author,
    actor: identity.actor,
    state,
    body,
    commitId,
    submittedAt,
    dismissalMessage: null,
    seq: reviewId,
  };
  repo.reviews.set(reviewId, review);
  const tick = store.nextTick();
  pull.updatedSeq = tick;
  const shadow = repo.issues.get(pull.number);
  if (shadow !== undefined) shadow.updatedSeq = tick;
  store.recordEvent('pull_request_review', 'submitted', repo.name, {
    id: review.id,
    pull_number: pull.number,
    state: review.state,
    author: review.author,
    actor: review.actor,
    commit_id: review.commitId,
  });

  const createdComments: PullReviewCommentRec[] = [];
  for (const item of parsedComments) {
    const commentId = repo.nextReviewCommentId++;
    const rec: PullReviewCommentRec = {
      id: commentId,
      pullNumber: pull.number,
      reviewId: review.id,
      author,
      body: item.body,
      path: item.path,
      line: item.line,
      position: item.position,
      side: item.side,
      commitId,
      inReplyToId: null,
      createdAt: submittedAt,
      seq: commentId,
    };
    repo.reviewComments.set(commentId, rec);
    createdComments.push(rec);
    store.recordEvent('pull_request_review_comment', 'created', repo.name, {
      id: rec.id,
      pull_number: pull.number,
      review_id: review.id,
      path: rec.path,
      line: rec.line,
      side: rec.side,
    });
  }
  return { review, comments: createdComments };
}

export function dismissPullReview(
  store: Store,
  repo: RepoRec,
  pull: PullRec,
  reviewId: number,
  rawMessage: unknown,
): { review: PullReviewRec } | { error: string } | 'not-found' {
  const review = Number.isInteger(reviewId) ? repo.reviews.get(reviewId) : undefined;
  if (review === undefined || review.pullNumber !== pull.number) return 'not-found';
  const message = typeof rawMessage === 'string' ? rawMessage : '';
  if (message === '') return { error: 'dismissal message is required' };
  if (review.state !== 'APPROVED' && review.state !== 'CHANGES_REQUESTED') {
    return { error: `cannot dismiss a review in state ${review.state}` };
  }
  review.state = 'DISMISSED';
  review.dismissalMessage = message;
  const tick = store.nextTick();
  pull.updatedSeq = tick;
  const shadow = repo.issues.get(pull.number);
  if (shadow !== undefined) shadow.updatedSeq = tick;
  store.recordEvent('pull_request_review', 'dismissed', repo.name, {
    id: review.id,
    pull_number: pull.number,
    message,
  });
  return { review };
}

export function createPullReviewComment(
  store: Store,
  repo: RepoRec,
  pull: PullRec,
  raw: Record<string, unknown>,
  actor: TraceActor,
): { comment: PullReviewCommentRec; actor: TraceActor } | { error: string } {
  const body = typeof raw.body === 'string' ? raw.body : '';
  if (body === '') return { error: 'body is required' };
  const identity = resolveReviewIdentity(pull.author, raw.author, actor, store.allowLocalReviewerOverrides);
  if ('error' in identity) return identity;
  const { author } = identity;
  const createdAt = store.nowIso();
  const replyRaw = raw.in_reply_to ?? raw.in_reply_to_id;
  let rec: PullReviewCommentRec;
  if (replyRaw !== undefined && replyRaw !== null) {
    if (typeof replyRaw !== 'number' || !Number.isInteger(replyRaw) || replyRaw < 1) {
      return { error: 'in_reply_to must be a positive integer' };
    }
    const parent = repo.reviewComments.get(replyRaw);
    if (parent === undefined || parent.pullNumber !== pull.number) {
      return { error: `parent review comment ${replyRaw} not found on PR #${pull.number}` };
    }
    const commentId = repo.nextReviewCommentId++;
    rec = {
      id: commentId,
      pullNumber: pull.number,
      reviewId: parent.reviewId,
      author,
      body,
      path: parent.path,
      line: parent.line,
      position: parent.position,
      side: parent.side,
      commitId: parent.commitId,
      inReplyToId: parent.id,
      createdAt,
      seq: commentId,
    };
  } else {
    const parsed = parseInlineComment(raw);
    if (typeof parsed === 'string') return { error: parsed };
    const commitId = typeof raw.commit_id === 'string' && raw.commit_id !== ''
      ? raw.commit_id
      : (repo.refs.get(branchRef(pull.headRef)) ?? pull.headSha);
    const commentId = repo.nextReviewCommentId++;
    rec = {
      id: commentId,
      pullNumber: pull.number,
      reviewId: null,
      author,
      body: parsed.body,
      path: parsed.path,
      line: parsed.line,
      position: parsed.position,
      side: parsed.side,
      commitId,
      inReplyToId: null,
      createdAt,
      seq: commentId,
    };
  }
  repo.reviewComments.set(rec.id, rec);
  const tick = store.nextTick();
  pull.updatedSeq = tick;
  const shadow = repo.issues.get(pull.number);
  if (shadow !== undefined) shadow.updatedSeq = tick;
  store.recordEvent('pull_request_review_comment', 'created', repo.name, {
    id: rec.id,
    pull_number: pull.number,
    review_id: rec.reviewId,
    path: rec.path,
    line: rec.line,
    side: rec.side,
    ...(rec.inReplyToId !== null ? { in_reply_to_id: rec.inReplyToId } : {}),
  });
  return { comment: rec, actor: identity.actor };
}

export function checkRunJson(store: Store, repo: RepoRec, checkRun: CheckRunRec, origin: string): Record<string, unknown> {
  const login = store.login();
  return {
    id: checkRun.id,
    node_id: nodeId('CheckRun', repo.id * 100000 + checkRun.id),
    name: checkRun.name,
    head_sha: checkRun.headSha,
    status: checkRun.status,
    conclusion: checkRun.conclusion,
    started_at: checkRun.startedAt,
    completed_at: checkRun.completedAt,
    url: `${origin}/api/v3/repos/${login}/${repo.name}/check-runs/${checkRun.id}`,
    html_url: `${origin}/${login}/${repo.name}/runs/${checkRun.id}`,
  };
}

function workflowRunJson(store: Store, repo: RepoRec, checkRun: CheckRunRec, origin: string): Record<string, unknown> {
  const login = store.login();
  const headBranch = [...repo.refs.entries()]
    .filter(([ref, sha]) => ref.startsWith('refs/heads/') && sha === checkRun.headSha)
    .map(([ref]) => ref.slice('refs/heads/'.length))
    .sort()[0] ?? null;
  const matchesPr = [...repo.pulls.values()].some((p) => {
    const tip = repo.refs.get(branchRef(p.headRef));
    return tip === checkRun.headSha || p.headSha === checkRun.headSha;
  });
  const event = matchesPr ? 'pull_request' : 'push';
  return {
    id: checkRun.id,
    node_id: nodeId('WorkflowRun', repo.id * 100000 + checkRun.id),
    name: checkRun.name,
    head_branch: headBranch,
    head_sha: checkRun.headSha,
    run_number: checkRun.id,
    event,
    status: checkRun.status,
    conclusion: checkRun.conclusion,
    created_at: checkRun.startedAt,
    updated_at: checkRun.completedAt ?? checkRun.startedAt,
    url: `${origin}/api/v3/repos/${login}/${repo.name}/actions/runs/${checkRun.id}`,
    html_url: `${origin}/${login}/${repo.name}/actions/runs/${checkRun.id}`,
  };
}

export function upsertCheckRun(
  store: Store,
  repo: RepoRec,
  input: { name: string; headSha: string; status: string; conclusion?: unknown },
): { checkRun: CheckRunRec; created: boolean } | { error: string } {
  if (input.name === '') return { error: 'name is required' };
  if (input.headSha === '') return { error: 'head_sha is required' };
  if (!CHECK_STATUSES.has(input.status)) {
    return { error: 'status must be one of: queued, in_progress, completed' };
  }
  const status = input.status as CheckStatus;
  const hasConclusion = input.conclusion !== undefined && input.conclusion !== null;
  let conclusion: CheckConclusion | null = null;
  if (status === 'completed') {
    if (!hasConclusion || typeof input.conclusion !== 'string' || !CHECK_CONCLUSIONS.has(input.conclusion)) {
      return { error: 'conclusion is required when status is completed and must be one of: success, failure, neutral, cancelled, skipped' };
    }
    conclusion = input.conclusion as CheckConclusion;
  } else if (hasConclusion) {
    return { error: `conclusion must be omitted when status is ${status}` };
  }

  const now = store.nowIso();
  const key = `${input.headSha}\n${input.name}`;
  const existing = repo.checkRuns.get(key);
  if (existing !== undefined) {
    existing.status = status;
    existing.conclusion = conclusion;
    existing.completedAt = status === 'completed' ? now : null;
    store.recordEvent('check_run', status === 'completed' ? 'completed' : 'created', repo.name, {
      id: existing.id,
      name: existing.name,
      head_sha: existing.headSha,
      status: existing.status,
      conclusion: existing.conclusion,
    });
    return { checkRun: existing, created: false };
  }
  const id = repo.nextCheckRunId;
  repo.nextCheckRunId += 1;
  const checkRun: CheckRunRec = {
    id,
    name: input.name,
    headSha: input.headSha,
    status,
    conclusion,
    startedAt: now,
    completedAt: status === 'completed' ? now : null,
    seq: id,
  };
  repo.checkRuns.set(key, checkRun);
  store.recordEvent('check_run', status === 'completed' ? 'completed' : 'created', repo.name, {
    id: checkRun.id,
    name: checkRun.name,
    head_sha: checkRun.headSha,
    status: checkRun.status,
    conclusion: checkRun.conclusion,
  });
  return { checkRun, created: true };
}

export function resolveCheckRuns(repo: RepoRec, ref: string): { sha: string; checkRuns: CheckRunRec[] } | null {
  const sha = resolveCommit(repo, branchRef(ref)) ?? resolveCommit(repo, ref);
  if (sha === null) return null;
  const checkRuns = [...repo.checkRuns.values()]
    .filter((c) => c.headSha === sha)
    .sort((a, b) => a.id - b.id);
  return { sha, checkRuns };
}

function combinedStatusState(checkRuns: CheckRunRec[]): 'failure' | 'pending' | 'success' {
  if (checkRuns.some((c) => c.status === 'completed' && (c.conclusion === 'failure' || c.conclusion === 'cancelled'))) {
    return 'failure';
  }
  if (checkRuns.length === 0 || checkRuns.some((c) => c.status !== 'completed')) {
    return 'pending';
  }
  return 'success';
}

function combinedStatusJson(
  store: Store,
  repo: RepoRec,
  sha: string,
  checkRuns: CheckRunRec[],
  origin: string,
): Record<string, unknown> {
  const state = combinedStatusState(checkRuns);
  return {
    state,
    sha,
    total_count: checkRuns.length,
    statuses: checkRuns.map((c) => ({
      id: c.id,
      context: c.name,
      state: c.status === 'completed' ? (c.conclusion === 'failure' || c.conclusion === 'cancelled' ? 'failure' : 'success') : 'pending',
      status: c.status,
      conclusion: c.conclusion,
      created_at: c.startedAt,
      updated_at: c.completedAt ?? c.startedAt,
      target_url: `${origin}/${store.login()}/${repo.name}/runs/${c.id}`,
    })),
    repository: repoJson(store, repo, origin),
  };
}

/** Merge a pull request onto its base branch (merge, squash, or rebase); shared by REST, MCP, and GraphQL. */
export function performPullMerge(
  store: Store,
  repo: RepoRec,
  pull: PullShape & { state: 'open' | 'closed'; merged: boolean; mergeSha: string | null; updatedSeq: number },
  opts: MergePullOptions = {},
): MergeOutcome {
  const method: MergeMethod = opts.method ?? 'merge';
  const eligibility = evaluatePullEligibility(repo, pull, opts.expectedHeadSha);
  if (eligibility.rejection !== null) return eligibility.rejection;
  const { headTip, baseTip, files } = eligibility;

  let mergeSha: string;
  if (method === 'squash') {
    const mergedTree = buildTreeFromFiles(repo, files);
    const title = opts.commitTitle !== undefined && opts.commitTitle !== '' ? opts.commitTitle : `${pull.title} (#${pull.number})`;
    const detail = opts.commitMessage !== undefined ? opts.commitMessage : pull.body;
    const message = detail !== '' ? `${title}\n\n${detail}` : title;
    mergeSha = commitTree(repo, pull.baseRef, mergedTree, message, forgeAuthor(store));
  } else if (method === 'merge') {
    const mergedTree = buildTreeFromFiles(repo, files);
    const title = opts.commitTitle !== undefined && opts.commitTitle !== ''
      ? opts.commitTitle
      : `Merge pull request #${pull.number} from ${store.login()}/${pull.headRef}`;
    const detail = opts.commitMessage !== undefined ? opts.commitMessage : pull.title;
    const message = detail !== '' ? `${title}\n\n${detail}` : title;
    const extraParents = headTip !== baseTip ? [headTip] : [];
    mergeSha = commitTree(repo, pull.baseRef, mergedTree, message, forgeAuthor(store), extraParents);
  } else {
    const commits = commitsExclusive(repo, headTip, baseTip);
    // Pure pre-flight replay: verify every commit applies cleanly before mutating store or clock.
    let currentFiles = listFiles(repo, tipTree(repo, baseTip) ?? '');
    const replayed: { files: Map<string, { sha: string; mode: string }>; orig: CommitRec }[] = [];
    for (const sha of commits) {
      const obj = readObject(repo, sha);
      if (obj === null || obj.type !== 'commit') return { status: 'conflict' };
      const orig = parseCommit(obj.data);
      const [parentFiles = new Map(), ...otherParents] = orig.parents.map((parent) => listFiles(repo, tipTree(repo, parent) ?? ''));
      const commitFiles = listFiles(repo, orig.tree);
      const step = threeWayMerge(parentFiles, commitFiles, currentFiles, ...otherParents);
      if (step.conflicts.length > 0) return { status: 'conflict' };
      replayed.push({ files: step.files, orig });
      currentFiles = step.files;
    }
    let currentTip = baseTip;
    for (const { files, orig } of replayed) {
      const treeSha = buildTreeFromFiles(repo, files);
      const who = forgeAuthor(store);
      let committer = ident(who.name, who.email, who.tsSeconds);
      // An imported commit may already have the same identity and logical timestamp.
      if (committer === orig.committer) committer = ident(who.name, who.email, store.tickSeconds());
      const author = orig.author !== '' ? orig.author : committer;
      currentTip = writeCommit(repo, { tree: treeSha, parents: [currentTip], author, committer, message: orig.message });
    }
    repo.refs.set(branchRef(pull.baseRef), currentTip);
    mergeSha = currentTip;
  }

  // Preserve the pre-merge endpoints for historical reads.
  pull.headSha = headTip;
  pull.baseSha = baseTip;
  pull.state = 'closed';
  pull.merged = true;
  pull.mergeSha = mergeSha;
  const tick = store.nextTick();
  pull.updatedSeq = tick;
  const shadow = repo.issues.get(pull.number);
  if (shadow !== undefined) {
    shadow.state = 'closed';
    shadow.updatedSeq = tick;
  }
  store.recordEvent('push', 'pushed', repo.name, {
    ref: branchRef(pull.baseRef),
    before: baseTip,
    after: mergeSha,
  });
  store.recordEvent('pull_request', 'merged', repo.name, {
    number: pull.number,
    head: pull.headRef,
    base: pull.baseRef,
    merge_commit_sha: mergeSha,
    merge_method: method,
  });
  return { status: 'merged', sha: mergeSha };
}
