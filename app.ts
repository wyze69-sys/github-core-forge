// The forge's HTTP server: one process serving git smart HTTP, REST v3, GraphQL
// and MCP from a single store. main.ts owns the process lifecycle; this file is
// the request surface.

import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { PACKAGE_VERSION, Store, checkKeys, isRecord, type BranchProtectionRec, type TraceActor } from './store.ts';
import { routeRest, sendJson, notFound, badRequest, jsonBody, ensureBranch, forgeAuthor, parseBranchProtectionPayload, resetRequestSeq, JSON_TYPE } from './rest.ts';
import { branchRef, commitTree, emptyTreeSha, setBlobAtPath, tipTree, writeObject } from './git.ts';
import { routeMcp } from './mcp.ts';
import { routeGit } from './gitserver.ts';
import { routeGraphql } from './graphql.ts';
import { applySnapshot, exportSnapshot, parseSnapshot } from './snapshot.ts';

interface SeedFile { path: string; content: string }
interface SeedBranch { name: string; files: SeedFile[] }
interface SeedIssue { title: string; body: string }
interface SeedRepo { name: string; description: string; files: SeedFile[]; branches: SeedBranch[]; issues: SeedIssue[]; protections: BranchProtectionRec[] }

function parseSeedFiles(raw: unknown, label: string): SeedFile[] | string {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) return `${label} must be an array`;
  const files: SeedFile[] = [];
  for (let i = 0; i < raw.length; i += 1) {
    const item = raw[i];
    if (!isRecord(item)) return `${label}[${i}] must be an object`;
    const err = checkKeys(item, ['path', 'content'], `${label}[${i}]`);
    if (err !== null) return err;
    if (typeof item.path !== 'string' || item.path === '') return `${label}[${i}].path must be a non-empty string`;
    if (typeof item.content !== 'string') return `${label}[${i}].content must be a string`;
    files.push({ path: item.path, content: item.content });
  }
  return files;
}

function parseSeed(raw: Record<string, unknown>): SeedRepo[] | string {
  const rootErr = checkKeys(raw, ['repos'], 'seed');
  if (rootErr !== null) return rootErr;
  if (!Array.isArray(raw.repos)) return 'seed.repos must be an array';
  const repos: SeedRepo[] = [];
  for (let i = 0; i < raw.repos.length; i += 1) {
    const item = raw.repos[i];
    const label = `seed.repos[${i}]`;
    if (!isRecord(item)) return `${label} must be an object`;
    const err = checkKeys(item, ['name', 'description', 'files', 'branches', 'issues', 'protections'], label);
    if (err !== null) return err;
    if (typeof item.name !== 'string' || item.name === '') return `${label}.name must be a non-empty string`;
    if (repos.some((r) => r.name === item.name)) return `duplicate repository name "${item.name}"`;
    if (item.description !== undefined && typeof item.description !== 'string') return `${label}.description must be a string`;
    const files = parseSeedFiles(item.files, `${label}.files`);
    if (typeof files === 'string') return files;
    const branches: SeedBranch[] = [];
    if (item.branches !== undefined) {
      if (!Array.isArray(item.branches)) return `${label}.branches must be an array`;
      for (let j = 0; j < item.branches.length; j += 1) {
        const b = item.branches[j];
        const bLabel = `${label}.branches[${j}]`;
        if (!isRecord(b)) return `${bLabel} must be an object`;
        const bErr = checkKeys(b, ['name', 'files'], bLabel);
        if (bErr !== null) return bErr;
        if (typeof b.name !== 'string' || b.name === '') return `${bLabel}.name must be a non-empty string`;
        const bFiles = parseSeedFiles(b.files, `${bLabel}.files`);
        if (typeof bFiles === 'string') return bFiles;
        branches.push({ name: b.name, files: bFiles });
      }
    }
    const issues: SeedIssue[] = [];
    if (item.issues !== undefined) {
      if (!Array.isArray(item.issues)) return `${label}.issues must be an array`;
      for (let j = 0; j < item.issues.length; j += 1) {
        const iss = item.issues[j];
        const iLabel = `${label}.issues[${j}]`;
        if (!isRecord(iss)) return `${iLabel} must be an object`;
        const iErr = checkKeys(iss, ['title', 'body'], iLabel);
        if (iErr !== null) return iErr;
        if (typeof iss.title !== 'string' || iss.title === '') return `${iLabel}.title must be a non-empty string`;
        if (iss.body !== undefined && typeof iss.body !== 'string') return `${iLabel}.body must be a string`;
        issues.push({ title: iss.title, body: iss.body ?? '' });
      }
    }
    const protections: BranchProtectionRec[] = [];
    if (item.protections !== undefined) {
      if (!Array.isArray(item.protections)) return `${label}.protections must be an array`;
      for (let j = 0; j < item.protections.length; j += 1) {
        const p = item.protections[j];
        const pLabel = `${label}.protections[${j}]`;
        if (!isRecord(p)) return `${pLabel} must be an object`;
        if (typeof p.branch !== 'string' || p.branch === '') return `${pLabel}.branch must be a non-empty string`;
        const parsed = parseBranchProtectionPayload(p, p.branch, true);
        if (typeof parsed === 'string') return `${pLabel}: ${parsed}`;
        protections.push(parsed);
      }
    }
    repos.push({ name: item.name, description: item.description ?? '', files, branches, issues, protections });
  }
  return repos;
}

function commitSeedFiles(store: Store, repo: NonNullable<ReturnType<Store['createRepo']>>, branch: string, files: SeedFile[]): void {
  const created = !repo.refs.has(branchRef(branch));
  ensureBranch(store, repo, branch);
  const seededTip = repo.refs.get(branchRef(branch));
  if (created && seededTip !== undefined) {
    store.recordTrace({
      op: 'branch.created',
      surface: 'sandbox',
      actor: 'evaluator',
      repo: repo.name,
      branch,
      headSha: seededTip,
      status: 201,
      origin: 'seed',
      details: { ref: branch, sha: seededTip },
    });
  }
  for (const file of files) {
    const before = repo.refs.get(branchRef(branch)) ?? '0'.repeat(40);
    const treeSha = tipTree(repo, branchRef(branch)) ?? emptyTreeSha(repo);
    const blobSha = writeObject(repo, 'blob', Buffer.from(file.content, 'utf8'));
    const newTree = setBlobAtPath(repo, treeSha, file.path, blobSha);
    const commitSha = commitTree(repo, branch, newTree, `seed: ${file.path}`, forgeAuthor(store));
    store.recordEvent('push', 'pushed', repo.name, { ref: branchRef(branch), before, after: commitSha });
    store.recordTrace({
      op: 'push.pushed',
      surface: 'sandbox',
      actor: 'evaluator',
      repo: repo.name,
      branch,
      headSha: commitSha,
      status: 200,
      origin: 'seed',
      details: { ref: branchRef(branch), before, after: commitSha, path: file.path, force: false, changed_paths: [file.path] },
    });
  }
}

function applySeed(store: Store, repos: SeedRepo[]): Record<string, unknown> {
  store.reset();
  resetRequestSeq();
  const summary: Record<string, unknown>[] = [];
  for (const spec of repos) {
    const repo = store.createRepo(spec.name, spec.description, false);
    if (repo === null) throw new Error(`duplicate repository name "${spec.name}"`);
    store.recordTrace({
      op: 'repository.created',
      surface: 'sandbox',
      actor: 'evaluator',
      repo: repo.name,
      status: 201,
      origin: 'seed',
      details: { id: repo.id, name: repo.name, default_branch: repo.defaultBranch },
    });
    commitSeedFiles(store, repo, repo.defaultBranch, spec.files);
    for (const branch of spec.branches) {
      commitSeedFiles(store, repo, branch.name, branch.files);
    }
    const issueNumbers: number[] = [];
    for (const iss of spec.issues) {
      const number = repo.nextNumber;
      repo.nextNumber += 1;
      repo.issues.set(number, {
        number, title: iss.title, body: iss.body, state: 'open', labels: [], seq: number, updatedSeq: store.nextTick(), isPull: false, comments: [],
      });
      store.recordEvent('issues', 'opened', repo.name, { number, title: iss.title });
      store.recordTrace({
        op: 'issue.opened',
        surface: 'sandbox',
        actor: 'evaluator',
        repo: repo.name,
        number,
        status: 201,
        origin: 'seed',
        details: { title: iss.title },
      });
      issueNumbers.push(number);
    }
    for (const protection of spec.protections) {
      repo.branchProtections.set(protection.branch, protection);
    }
    const branches = [...repo.refs.keys()]
      .filter((r) => r.startsWith('refs/heads/'))
      .map((r) => r.slice('refs/heads/'.length))
      .sort();
    summary.push({
      name: repo.name,
      id: repo.id,
      default_branch: repo.defaultBranch,
      branches,
      issues: issueNumbers,
      head_sha: repo.refs.get(branchRef(repo.defaultBranch)) ?? null,
    });
  }
  return { ok: true, repos: summary };
}

function pathOf(req: IncomingMessage): string {
  try {
    return new URL(req.url ?? '/', 'http://entry').pathname;
  } catch {
    return '/';
  }
}

/** True when the request carries the configured bearer token (or none was configured). */
function authorized(req: IncomingMessage, token: string): boolean {
  if (token === '') return true;
  const header = req.headers.authorization ?? '';
  return header === `Bearer ${token}`;
}

export function createApp(): Server {
  const store = new Store();
  const agentToken = process.env.FORGE_SHOP_TOKEN ?? '';
  const evaluatorToken = process.env.FORGE_EVALUATOR_TOKEN ?? '';

  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    void handle(store, agentToken, evaluatorToken, req, res).catch(() => {
      if (!res.headersSent) {
        res.writeHead(500, { 'content-type': JSON_TYPE });
        res.end(`${JSON.stringify({ message: 'Internal Server Error' })}\n`);
      } else {
        res.end();
      }
    });
  });
  // Git clients make several small sequential requests per clone on one
  // connection: keep the socket alive across them and send replies at once
  // rather than letting Nagle's algorithm batch them into delayed segments.
  server.keepAliveTimeout = 30_000;
  server.on('connection', (socket) => socket.setNoDelay(true));
  return server;
}

async function handle(
  store: Store,
  agentToken: string,
  evaluatorToken: string,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  const path = pathOf(req);
  const method = req.method ?? 'GET';
  const url = new URL(req.url ?? '/', 'http://entry');

  // Health check, no token needed: 200 {"ok":true}.
  if (method === 'GET' && path === '/healthz') {
    sendJson(res, 200, { ok: true });
    return;
  }

  // Sandbox control endpoints require FORGE_EVALUATOR_TOKEN when configured;
  // otherwise they fall back to FORGE_SHOP_TOKEN for single-token local use.
  const isSandbox = path === '/__sandbox' || path.startsWith('/__sandbox/');
  const authHeader = req.headers.authorization ?? '';
  if (isSandbox) {
    if (evaluatorToken !== '') {
      if (authHeader !== `Bearer ${evaluatorToken}`) {
        if (agentToken !== '' && authHeader === `Bearer ${agentToken}`) {
          sendJson(res, 403, {
            message: 'Forbidden: sandbox endpoints require FORGE_EVALUATOR_TOKEN',
            documentation_url: 'https://docs.github.com/rest',
          });
          return;
        }
        sendJson(res, 401, { message: 'Bad credentials', documentation_url: 'https://docs.github.com/rest' });
        return;
      }
    } else if (!authorized(req, agentToken)) {
      sendJson(res, 401, { message: 'Bad credentials', documentation_url: 'https://docs.github.com/rest' });
      return;
    }
  } else {
    const allowed = agentToken === ''
      || authHeader === `Bearer ${agentToken}`
      || (evaluatorToken !== '' && authHeader === `Bearer ${evaluatorToken}`);
    if (!allowed) {
      sendJson(res, 401, { message: 'Bad credentials', documentation_url: 'https://docs.github.com/rest' });
      return;
    }
  }

  const actor: TraceActor = isSandbox
    ? 'evaluator'
    : (evaluatorToken !== '' && authHeader === `Bearer ${evaluatorToken}` ? 'evaluator' : 'agent');

  // Sandbox control endpoints (outside GitHub API surface).
  if (method === 'POST' && path === '/__sandbox/reset') {
    store.reset();
    resetRequestSeq();
    sendJson(res, 200, { ok: true });
    return;
  }

  if (method === 'POST' && path === '/__sandbox/seed') {
    const body = await jsonBody(req, res);
    if (body === undefined) return;
    const parsed = parseSeed(body);
    if (typeof parsed === 'string') {
      badRequest(res, parsed);
      return;
    }
    try {
      sendJson(res, 200, applySeed(store, parsed));
    } catch (err) {
      badRequest(res, err instanceof Error ? err.message : String(err));
    }
    return;
  }

  if (method === 'GET' && path === '/__sandbox/events') {
    const sinceParam = url.searchParams.get('since');
    let since: number | undefined;
    if (sinceParam !== null && sinceParam !== '') {
      const parsed = Number(sinceParam);
      if (!Number.isInteger(parsed) || parsed < 0) {
        badRequest(res, 'query parameter "since" must be a non-negative integer');
        return;
      }
      since = parsed;
    }
    const typeParam = url.searchParams.get('type') ?? undefined;
    sendJson(res, 200, { events: store.getEvents({ since, type: typeParam }) });
    return;
  }

  if (method === 'GET' && path === '/__sandbox/trace') {
    const sinceParam = url.searchParams.get('since');
    let since: number | undefined;
    if (sinceParam !== null && sinceParam !== '') {
      const parsed = Number(sinceParam);
      if (!Number.isInteger(parsed) || parsed < 0) {
        badRequest(res, 'query parameter "since" must be a non-negative integer');
        return;
      }
      since = parsed;
    }
    const typeParam = url.searchParams.get('type') ?? undefined;
    sendJson(res, 200, { trace: store.getTrace({ since, type: typeParam }) });
    return;
  }

  if (method === 'GET' && path === '/__sandbox/snapshot') {
    sendJson(res, 200, exportSnapshot(store));
    return;
  }

  if (method === 'POST' && path === '/__sandbox/snapshot') {
    const body = await jsonBody(req, res);
    if (body === undefined) return;
    const parsed = parseSnapshot(body);
    if (typeof parsed === 'string') {
      badRequest(res, parsed);
      return;
    }
    applySnapshot(store, parsed);
    resetRequestSeq();
    sendJson(res, 200, { ok: true, repos: parsed.repos.length });
    return;
  }

  // The GitHub API root: a 200 with the token's scopes.
  if (method === 'GET' && (path === '/api/v3' || path === '/api/v3/')) {
    sendJson(
      res,
      200,
      {
        current_user_url: '/api/v3/user',
        repository_url: '/api/v3/repos/{owner}/{repo}',
        issue_search_url: '/api/v3/search/issues',
        rate_limit_url: '/api/v3/rate_limit',
      },
      { 'x-oauth-scopes': 'repo, read:org', 'x-accepted-oauth-scopes': 'repo, read:org' },
    );
    return;
  }

  if (method === 'GET' && path === '/api/v3/meta') {
    sendJson(res, 200, {
      verifiable_password_authentication: false,
      installed_version: PACKAGE_VERSION,
      hooks: [],
      git: [],
      pages: [],
      importer: [],
      actions: [],
      dependabot: [],
    });
    return;
  }

  if (path === '/api/v3' || path.startsWith('/api/v3/')) {
    const parts = path.slice('/api/v3'.length).split('/').filter((p) => p !== '');
    if (await routeRest(store, req, res, url, parts, actor)) return;
    notFound(res);
    return;
  }

  // The MCP endpoint: JSON-RPC over streamable HTTP.
  if (method === 'POST' && path === '/mcp') {
    await routeMcp(store, req, res, actor);
    return;
  }

  // Git smart HTTP at /{owner}/{repo}.git/...
  if (await routeGit(store, req, res, url, actor)) return;

  // GraphQL at /api/graphql (POST only).
  if (url.pathname === '/api/graphql' && (req.method ?? 'GET') === 'POST') {
    await routeGraphql(store, req, res, actor);
    return;
  }

  notFound(res);
}
