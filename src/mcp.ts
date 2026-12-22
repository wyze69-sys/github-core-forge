// The MCP endpoint: JSON-RPC 2.0 over streamable HTTP at /mcp. Both protocol eras
// are served: the modern server/discover (2026-07-28) and the legacy initialize
// handshake (2025-11-25 and earlier). The sixteen tools act on the same store as REST,
// so an object created here reads back over /api/v3 unchanged.

import type { IncomingMessage, ServerResponse } from 'node:http';
import { PACKAGE_VERSION, Store, type RepoRec, type TraceActor, type TraceInput } from './store.ts';
import { MERGE_METHODS, checkRunJson, commentJson, dismissStaleReviewsForBranch, ensureBranch, forgeAuthor, isDirectWriteBlocked, issueJson, performPullMerge, pullReviewPolicy, pullJson, readBody, repoJson, resolveCheckRuns, reviewCommentJson, reviewJson, setPullDraftState, submitPullReview, upsertCheckRun, type MergeMethod } from './rest.ts';
import { gitPathError } from './git-path.ts';
import { blobAtPath, branchRef, commitTree, emptyTreeSha, listFiles, readObject, resolveCommit, setBlobAtPath, tipTree, writeObject } from './git.ts';

const SERVER_INFO = { name: 'github-core-forge', version: PACKAGE_VERSION };
const SUPPORTED_VERSIONS = ['2026-07-28', '2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];

interface ToolDef {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

function tool(name: string, description: string, properties: Record<string, unknown>, required: string[]): ToolDef {
  return { name, description, inputSchema: { type: 'object', properties, additionalProperties: true, required } };
}

const TOOLS: ToolDef[] = [
  tool('create_repo', 'Create a new repository owned by the authenticated user.', {
    name: { type: 'string', description: 'The repository name.' },
    description: { type: 'string', description: 'A short description of the repository.' },
    private: { type: 'boolean', description: 'Whether the repository is private.' },
  }, ['name']),
  tool('get_repo', 'Get a repository by owner and name.', {
    owner: { type: 'string', description: 'The repository owner login.' },
    repo: { type: 'string', description: 'The repository name (or owner/repo).' },
  }, ['owner', 'repo']),
  tool('create_issue', 'Create an issue in a repository.', {
    owner: { type: 'string', description: 'The repository owner login.' },
    repo: { type: 'string', description: 'The repository name (or owner/repo).' },
    title: { type: 'string', description: 'The issue title.' },
    body: { type: 'string', description: 'The issue body.' },
  }, ['owner', 'repo', 'title']),
  tool('list_issues', 'List the issues of a repository, optionally filtered by state.', {
    owner: { type: 'string', description: 'The repository owner login.' },
    repo: { type: 'string', description: 'The repository name (or owner/repo).' },
    state: { type: 'string', description: 'open, closed or all (default open).' },
  }, ['owner', 'repo']),
  tool('create_pull_request', 'Open a pull request from a head branch onto a base branch.', {
    owner: { type: 'string', description: 'The repository owner login.' },
    repo: { type: 'string', description: 'The repository name (or owner/repo).' },
    title: { type: 'string', description: 'The pull request title.' },
    body: { type: 'string', description: 'The pull request body.' },
    head: { type: 'string', description: 'The head branch name.' },
    base: { type: 'string', description: 'The base branch name.' },
    draft: { type: 'boolean', description: 'Open as a draft pull request (default false).' },
  }, ['owner', 'repo', 'title', 'head', 'base']),
  tool('mark_pull_request_ready', 'Mark a draft pull request as ready for review.', {
    owner: { type: 'string', description: 'The repository owner login.' },
    repo: { type: 'string', description: 'The repository name (or owner/repo).' },
    pull_number: { type: 'number', description: 'The pull request number.' },
  }, ['repo', 'pull_number']),
  tool('merge_pull_request', 'Merge a pull request into its base branch (merge, squash, or rebase).', {
    owner: { type: 'string', description: 'The repository owner login.' },
    repo: { type: 'string', description: 'The repository name (or owner/repo).' },
    pull_number: { type: 'number', description: 'The pull request number.' },
    expected_head_sha: { type: 'string', description: 'Optional expected head commit SHA; merge fails if head has moved.' },
    merge_method: { type: 'string', description: 'Merge method: merge (default), squash, or rebase.' },
  }, ['owner', 'repo', 'pull_number']),
  tool('list_repos', 'List every repository in the store.', {}, []),
  tool('commit_file', 'Create or update a UTF-8 file on a branch and commit it.', {
    owner: { type: 'string', description: 'The repository owner login.' },
    repo: { type: 'string', description: 'The repository name (or owner/repo).' },
    path: { type: 'string', description: 'The repository-relative file path.' },
    content: { type: 'string', description: 'The UTF-8 file content.' },
    message: { type: 'string', description: 'The commit message.' },
    branch: { type: 'string', description: 'The target branch (default: repo default branch).' },
  }, ['repo', 'path', 'content', 'message']),
  tool('read_file', 'Read a UTF-8 file at a branch, ref, or commit sha.', {
    owner: { type: 'string', description: 'The repository owner login.' },
    repo: { type: 'string', description: 'The repository name (or owner/repo).' },
    path: { type: 'string', description: 'The repository-relative file path.' },
    ref: { type: 'string', description: 'Branch, ref, or commit sha (default: repo default branch).' },
  }, ['repo', 'path']),
  tool('list_files', 'List all file paths in the tree at a branch, ref, or commit sha.', {
    owner: { type: 'string', description: 'The repository owner login.' },
    repo: { type: 'string', description: 'The repository name (or owner/repo).' },
    ref: { type: 'string', description: 'Branch, ref, or commit sha (default: repo default branch).' },
  }, ['repo']),
  tool('create_branch', 'Create a new branch from an existing branch, ref, or commit sha.', {
    owner: { type: 'string', description: 'The repository owner login.' },
    repo: { type: 'string', description: 'The repository name (or owner/repo).' },
    name: { type: 'string', description: 'The new branch name.' },
    from: { type: 'string', description: 'Source branch, ref, or commit sha (default: repo default branch).' },
  }, ['repo', 'name']),
  tool('list_pull_requests', 'List pull requests for a repository, optionally filtered by state.', {
    owner: { type: 'string', description: 'The repository owner login.' },
    repo: { type: 'string', description: 'The repository name (or owner/repo).' },
    state: { type: 'string', description: 'open, closed or all (default open).' },
  }, ['repo']),
  tool('get_pull_request', 'Get a pull request by number, including mergeable state.', {
    owner: { type: 'string', description: 'The repository owner login.' },
    repo: { type: 'string', description: 'The repository name (or owner/repo).' },
    pull_number: { type: 'number', description: 'The pull request number.' },
  }, ['repo', 'pull_number']),
  tool('add_comment', 'Add a comment to an issue or pull request by number.', {
    owner: { type: 'string', description: 'The repository owner login.' },
    repo: { type: 'string', description: 'The repository name (or owner/repo).' },
    number: { type: 'number', description: 'The issue or pull request number.' },
    body: { type: 'string', description: 'The comment body.' },
  }, ['repo', 'number', 'body']),
  tool('create_check_run', 'Create or update a check run for a commit sha.', {
    owner: { type: 'string', description: 'The repository owner login.' },
    repo: { type: 'string', description: 'The repository name (or owner/repo).' },
    name: { type: 'string', description: 'The check run name.' },
    head_sha: { type: 'string', description: 'The commit sha.' },
    status: { type: 'string', description: 'queued, in_progress, or completed.' },
    conclusion: { type: 'string', description: 'Required when completed: success, failure, neutral, cancelled, or skipped.' },
  }, ['repo', 'name', 'head_sha', 'status']),
  tool('list_check_runs', 'List check runs for the commit a branch, ref, or sha resolves to.', {
    owner: { type: 'string', description: 'The repository owner login.' },
    repo: { type: 'string', description: 'The repository name (or owner/repo).' },
    ref: { type: 'string', description: 'Branch name, ref, or commit sha.' },
  }, ['repo', 'ref']),
  tool('create_review', 'Submit a review (APPROVE, REQUEST_CHANGES, or COMMENT) on a pull request with optional inline comments.', {
    owner: { type: 'string', description: 'The repository owner login.' },
    repo: { type: 'string', description: 'The repository name (or owner/repo).' },
    pull_number: { type: 'number', description: 'The pull request number.' },
    event: { type: 'string', description: 'APPROVE, REQUEST_CHANGES, or COMMENT.' },
    body: { type: 'string', description: 'Optional review summary body.' },
    comments: { type: 'array', description: 'Optional inline comments [{path, line, side, position, body}].' },
    author: { type: 'string', description: 'Reviewer login override for evaluators or tokenless local simulation.' },
  }, ['repo', 'pull_number', 'event']),
  tool('list_reviews', 'List reviews submitted on a pull request.', {
    owner: { type: 'string', description: 'The repository owner login.' },
    repo: { type: 'string', description: 'The repository name (or owner/repo).' },
    pull_number: { type: 'number', description: 'The pull request number.' },
  }, ['repo', 'pull_number']),
];

/** The tools/list answer is a constant: two calls must be byte for byte identical. */
const TOOLS_LIST_JSON = JSON.stringify({ tools: TOOLS });

interface RpcRequest {
  jsonrpc?: string;
  id?: unknown;
  method?: string;
  params?: Record<string, unknown>;
}

function rpcResult(id: unknown, result: unknown): Record<string, unknown> {
  return { jsonrpc: '2.0', id: id ?? null, result };
}

function rpcError(id: unknown, code: number, message: string): Record<string, unknown> {
  return { jsonrpc: '2.0', id: id ?? null, error: { code, message } };
}

function sendRpc(res: ServerResponse, status: number, payload: unknown): void {
  const text = `${JSON.stringify(payload)}\n`;
  res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(text) });
  res.end(text);
}

/** A tool outcome as a CallToolResult: the object in text JSON and in structuredContent. */
function toolOk(value: unknown): Record<string, unknown> {
  return { content: [{ type: 'text', text: JSON.stringify(value) }], structuredContent: value, isError: false };
}

function toolErr(message: string): Record<string, unknown> {
  return { content: [{ type: 'text', text: message }], isError: true };
}

function strArg(args: Record<string, unknown>, ...names: string[]): string {
  for (const name of names) {
    const value = args[name];
    if (typeof value === 'string' && value !== '') return value;
  }
  return '';
}

function repoArg(store: Store, args: Record<string, unknown>): { repo: RepoRec } | { error: string } {
  const fullName = strArg(args, 'full_name', 'fullName');
  let owner = strArg(args, 'owner');
  let repoName = strArg(args, 'repo', 'repository', 'name');
  if (repoName.includes('/')) {
    const slash = repoName.indexOf('/');
    const slashOwner = repoName.slice(0, slash);
    const slashRepo = repoName.slice(slash + 1);
    if (slashOwner === '' || slashRepo === '' || slashRepo.includes('/')) {
      return { error: `Invalid repository name: ${repoName}` };
    }
    if (owner !== '' && owner !== slashOwner) {
      return { error: `Conflicting owner: owner="${owner}" does not match repo="${repoName}"` };
    }
    owner = slashOwner;
    repoName = slashRepo;
  } else if (fullName.includes('/')) {
    const [o, r] = fullName.split('/', 2);
    if (owner !== '' && o !== undefined && owner !== o) {
      return { error: `Conflicting owner: owner="${owner}" does not match full_name="${fullName}"` };
    }
    if (owner === '') owner = o ?? '';
    if (repoName === '' || args.repo === undefined) repoName = r ?? repoName;
  }
  if (repoName === '') return { error: 'Repository not found' };
  const repo = store.getRepo(owner === '' ? store.login() : owner, repoName);
  if (repo === null) return { error: 'Repository not found' };
  return { repo };
}


function callTool(store: Store, origin: string, name: string, args: Record<string, unknown>, actor: TraceActor): Record<string, unknown> | null {
  const key = name.toLowerCase();
  const bare = key.includes('__') ? (key.split('__').pop() as string) : key;
  const trace = (input: Omit<TraceInput, 'surface' | 'actor'>): void => {
    store.recordTrace({ surface: 'mcp', actor, ...input });
  };
  switch (bare) {
    case 'create_repo': {
      const repoName = strArg(args, 'name', 'repo', 'repository');
      if (repoName === '') return null;
      const repo = store.createRepo(repoName, strArg(args, 'description'), args.private === true);
      if (repo === null) {
        const out = toolErr(`Repository ${repoName} already exists`);
        trace({ op: 'repository.created', repo: repoName, status: 422, details: { tool: bare } });
        return out;
      }
      const out = toolOk(repoJson(store, repo, origin));
      trace({ op: 'repository.created', repo: repo.name, status: 201, origin: 'direct', details: { tool: bare, id: repo.id } });
      return out;
    }
    case 'get_repo': {
      const resolved = repoArg(store, args);
      if ('error' in resolved) return toolErr(resolved.error);
      const repo = resolved.repo;
      const out = toolOk(repoJson(store, repo, origin));
      trace({ op: 'repository.read', repo: repo.name, status: 200, details: { tool: bare } });
      return out;
    }
    case 'create_issue': {
      const resolved = repoArg(store, args);
      if ('error' in resolved) return toolErr(resolved.error);
      const repo = resolved.repo;
      const title = strArg(args, 'title');
      if (title === '') return null;
      const number = repo.nextNumber;
      repo.nextNumber += 1;
      const issue = {
        number,
        title,
        body: strArg(args, 'body'),
        state: 'open' as const,
        labels: [] as string[],
        seq: number,
        updatedSeq: store.nextTick(),
        isPull: false,
        comments: [] as { id: number; body: string; seq: number }[],
      };
      repo.issues.set(number, issue);
      store.recordEvent('issues', 'opened', repo.name, { number, title: issue.title });
      const out = toolOk(issueJson(store, repo, issue, origin));
      trace({ op: 'issue.opened', repo: repo.name, number, status: 201, origin: 'direct', details: { tool: bare, title: issue.title } });
      return out;
    }
    case 'list_issues': {
      const resolved = repoArg(store, args);
      if ('error' in resolved) return toolErr(resolved.error);
      const repo = resolved.repo;
      const state = strArg(args, 'state') || 'open';
      let items = [...repo.issues.values()].filter((i) => !i.isPull);
      if (state === 'open') items = items.filter((i) => i.state === 'open');
      else if (state === 'closed') items = items.filter((i) => i.state === 'closed');
      items.sort((a, b) => b.number - a.number);
      const out = toolOk(items.map((issue) => issueJson(store, repo, issue, origin)));
      trace({ op: 'issue.list', repo: repo.name, status: 200, details: { tool: bare, state, count: items.length } });
      return out;
    }
    case 'create_pull_request': {
      const resolved = repoArg(store, args);
      if ('error' in resolved) return toolErr(resolved.error);
      const repo = resolved.repo;
      const title = strArg(args, 'title');
      const headRaw = strArg(args, 'head');
      const headRef = headRaw.includes(':') ? (headRaw.split(':').pop() as string) : headRaw;
      const baseRef = strArg(args, 'base') || repo.defaultBranch;
      if (title === '' || headRef === '') return null;
      const headSha = repo.refs.get(branchRef(headRef));
      const baseSha = repo.refs.get(branchRef(baseRef));
      if (headSha === undefined || baseSha === undefined || headRef === baseRef) {
        const out = toolErr('Invalid head or base branch');
        trace({ op: 'pull_request.opened', repo: repo.name, branch: headRef, status: 422, details: { tool: bare, base: baseRef } });
        return out;
      }
      const number = repo.nextNumber;
      repo.nextNumber += 1;
      const tick = store.nextTick();
      const pull = {
        author: store.login(),
        number,
        title,
        body: strArg(args, 'body'),
        state: 'open' as const,
        labels: [] as string[],
        draft: args.draft === true,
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
        number, title, body: pull.body, state: 'open', labels: [], seq: number, updatedSeq: tick, isPull: true, comments: [],
      });
      store.recordEvent('pull_request', 'opened', repo.name, { number, head: headRef, base: baseRef });
      const out = toolOk(pullJson(store, repo, pull, origin));
      trace({ op: 'pull_request.opened', repo: repo.name, number, branch: headRef, headSha, status: 201, origin: 'direct', details: { tool: bare, base: baseRef, draft: pull.draft, author: pull.author } });
      return out;
    }
    case 'mark_pull_request_ready': {
      const resolved = repoArg(store, args);
      if ('error' in resolved) return toolErr(resolved.error);
      const repo = resolved.repo;
      const rawNumber = args.pull_number ?? args.pullNumber ?? args.number;
      const number = typeof rawNumber === 'number' ? rawNumber : Number(rawNumber);
      const pull = Number.isInteger(number) ? repo.pulls.get(number) : undefined;
      if (pull === undefined) return toolErr('Pull request not found');
      const res = setPullDraftState(store, repo, pull, false);
      if ('error' in res) {
        const out = toolErr(res.error);
        trace({ op: 'pull_request.ready_for_review', repo: repo.name, number: pull.number, branch: pull.headRef, status: 422, details: { tool: bare, reason: res.error } });
        return out;
      }
      const headSha = repo.refs.get(branchRef(pull.headRef)) ?? pull.headSha;
      const out = toolOk(pullJson(store, repo, pull, origin));
      trace({ op: 'pull_request.ready_for_review', repo: repo.name, number: pull.number, branch: pull.headRef, headSha, status: 200, origin: 'direct', details: { tool: bare } });
      return out;
    }
    case 'merge_pull_request': {
      const resolved = repoArg(store, args);
      if ('error' in resolved) return toolErr(resolved.error);
      const repo = resolved.repo;
      const rawNumber = args.pull_number ?? args.pullNumber ?? args.number;
      const number = typeof rawNumber === 'number' ? rawNumber : Number(rawNumber);
      const pull = Number.isInteger(number) ? repo.pulls.get(number) : undefined;
      if (pull === undefined) return toolErr('Pull request not found');
      const headTipBefore = repo.refs.get(branchRef(pull.headRef)) ?? pull.headSha;
      const baseTipBefore = repo.refs.get(branchRef(pull.baseRef)) ?? pull.baseSha;
      const rawMethod = args.merge_method ?? args.mergeMethod;
      let method: MergeMethod = 'merge';
      if (rawMethod !== undefined && rawMethod !== '') {
        if (typeof rawMethod !== 'string' || !MERGE_METHODS.has(rawMethod)) {
          const out = toolErr('Invalid merge_method: must be one of merge, squash, rebase');
          trace({ op: 'pull_request.merged', repo: repo.name, number: pull.number, branch: pull.baseRef, headSha: headTipBefore, status: 422, details: { tool: bare, reason: 'invalid merge_method' } });
          return out;
        }
        method = rawMethod as MergeMethod;
      }
      const expectedHeadSha = strArg(args, 'expected_head_sha', 'expectedHeadSha', 'sha') || undefined;
      const outcome = performPullMerge(store, repo, pull, { method, expectedHeadSha });
      if (outcome.status === 'head-mismatch') {
        const out = toolErr(`Head branch was modified (expected ${expectedHeadSha}, actual ${outcome.actualSha})`);
        trace({ op: 'pull_request.merged', repo: repo.name, number: pull.number, branch: pull.baseRef, headSha: headTipBefore, status: 409, details: { tool: bare, reason: outcome.status, expected_head_sha: expectedHeadSha ?? null } });
        return out;
      }
      if (outcome.status === 'draft') {
        const out = toolErr('Pull Request is still a draft');
        trace({ op: 'pull_request.merged', repo: repo.name, number: pull.number, branch: pull.baseRef, headSha: headTipBefore, status: 405, details: { tool: bare, reason: outcome.status, expected_head_sha: expectedHeadSha ?? null } });
        return out;
      }
      if (outcome.status === 'blocked') {
        const out = toolErr(`Pull Request is not mergeable: ${outcome.reason}`);
        trace({ op: 'pull_request.merged', repo: repo.name, number: pull.number, branch: pull.baseRef, headSha: headTipBefore, status: 405, details: { tool: bare, reason: outcome.reason, expected_head_sha: expectedHeadSha ?? null } });
        return out;
      }
      if (outcome.status !== 'merged') {
        const out = toolErr(`Pull request is not mergeable (${outcome.status})`);
        trace({ op: 'pull_request.merged', repo: repo.name, number: pull.number, branch: pull.baseRef, headSha: headTipBefore, status: 405, details: { tool: bare, reason: outcome.status, expected_head_sha: expectedHeadSha ?? null } });
        return out;
      }
      const out = toolOk({ sha: outcome.sha, merged: true, message: 'Pull Request successfully merged', pull_request: pullJson(store, repo, pull, origin) });
      trace({ op: 'push.pushed', repo: repo.name, number: pull.number, branch: pull.baseRef, headSha: outcome.sha, status: 200, origin: 'merge', details: { tool: bare, ref: branchRef(pull.baseRef), before: baseTipBefore, after: outcome.sha, force: false, pull_number: pull.number } });
      trace({ op: 'pull_request.merged', repo: repo.name, number: pull.number, branch: pull.baseRef, headSha: headTipBefore, status: 200, origin: 'merge', details: { tool: bare, review_policy: pullReviewPolicy(repo, pull), head_ref: pull.headRef, base_ref: pull.baseRef, merge_sha: outcome.sha, merge_method: method, expected_head_sha: expectedHeadSha ?? null } });
      return out;
    }
    case 'list_repos': {
      const out = toolOk(store.listRepos().map((repo) => repoJson(store, repo, origin)));
      trace({ op: 'repository.list', status: 200, details: { tool: bare } });
      return out;
    }
    case 'commit_file': {
      const pathError = gitPathError(args.path);
      if (pathError !== null) return toolErr(pathError);
      const resolved = repoArg(store, args);
      if ('error' in resolved) return toolErr(resolved.error);
      const repo = resolved.repo;
      const filePath = strArg(args, 'path');
      const message = strArg(args, 'message');
      if (filePath === '' || message === '' || typeof args.content !== 'string') return null;
      const branch = strArg(args, 'branch') || repo.defaultBranch;
      const blocked = isDirectWriteBlocked(repo, branch);
      if (blocked !== null) {
        const out = toolErr(`Protected branch update failed for refs/heads/${branch}: ${blocked}`);
        trace({ op: 'push.pushed', repo: repo.name, branch, status: 403, origin: null, details: { tool: bare, path: filePath, reason: blocked } });
        return out;
      }
      ensureBranch(store, repo, branch);
      const before = repo.refs.get(branchRef(branch)) ?? '0'.repeat(40);
      const treeSha = tipTree(repo, branchRef(branch)) ?? emptyTreeSha(repo);
      const blobSha = writeObject(repo, 'blob', Buffer.from(args.content, 'utf8'));
      const newTree = setBlobAtPath(repo, treeSha, filePath, blobSha);
      const commitSha = commitTree(repo, branch, newTree, message, forgeAuthor(store));
      store.recordEvent('push', 'pushed', repo.name, { ref: branchRef(branch), before, after: commitSha });
      dismissStaleReviewsForBranch(store, repo, branch, commitSha, 'mcp', actor);
      const out = toolOk({ sha: commitSha, commit_sha: commitSha, blob_sha: blobSha, path: filePath, branch, message });
      trace({ op: 'push.pushed', repo: repo.name, branch, headSha: commitSha, status: 200, origin: 'direct', details: { tool: bare, ref: branchRef(branch), before, after: commitSha, path: filePath, force: false, changed_paths: [filePath] } });
      return out;
    }
    case 'read_file': {
      const resolved = repoArg(store, args);
      if ('error' in resolved) return toolErr(resolved.error);
      const repo = resolved.repo;
      const filePath = strArg(args, 'path');
      if (filePath === '') return null;
      const ref = strArg(args, 'ref') || repo.defaultBranch;
      const headSha = resolveCommit(repo, branchRef(ref)) ?? resolveCommit(repo, ref);
      const treeSha = tipTree(repo, branchRef(ref)) ?? tipTree(repo, ref);
      if (treeSha === null) {
        const out = toolErr(`Ref not found: ${ref}`);
        trace({ op: 'contents.read', repo: repo.name, branch: ref, status: 404, details: { tool: bare, path: filePath } });
        return out;
      }
      const blobSha = blobAtPath(repo, treeSha, filePath);
      if (blobSha === null) {
        const out = toolErr(`File not found: ${filePath}`);
        trace({ op: 'contents.read', repo: repo.name, branch: ref, headSha, status: 404, details: { tool: bare, path: filePath } });
        return out;
      }
      const obj = readObject(repo, blobSha);
      if (obj === null || obj.type !== 'blob') {
        const out = toolErr(`File not found: ${filePath}`);
        trace({ op: 'contents.read', repo: repo.name, branch: ref, headSha, status: 404, details: { tool: bare, path: filePath } });
        return out;
      }
      const out = toolOk({ path: filePath, ref, sha: blobSha, content: obj.data.toString('utf8') });
      trace({ op: 'contents.read', repo: repo.name, branch: ref, headSha, status: 200, details: { tool: bare, path: filePath } });
      return out;
    }
    case 'list_files': {
      const resolved = repoArg(store, args);
      if ('error' in resolved) return toolErr(resolved.error);
      const repo = resolved.repo;
      const ref = strArg(args, 'ref') || repo.defaultBranch;
      const headSha = resolveCommit(repo, branchRef(ref)) ?? resolveCommit(repo, ref);
      const treeSha = tipTree(repo, branchRef(ref)) ?? tipTree(repo, ref);
      if (treeSha === null) {
        const out = toolErr(`Ref not found: ${ref}`);
        trace({ op: 'contents.read', repo: repo.name, branch: ref, status: 404, details: { tool: bare, path: '' } });
        return out;
      }
      const files = [...listFiles(repo, treeSha).keys()].sort();
      const out = toolOk({ ref, files });
      trace({ op: 'contents.read', repo: repo.name, branch: ref, headSha, status: 200, details: { tool: bare, path: '', count: files.length } });
      return out;
    }
    case 'create_branch': {
      const resolved = repoArg(store, args);
      if ('error' in resolved) return toolErr(resolved.error);
      const repo = resolved.repo;
      const name = strArg(args, 'name', 'branch');
      if (name === '') return null;
      const targetRef = branchRef(name);
      if (repo.refs.has(targetRef)) {
        const out = toolErr(`Branch already exists: ${name}`);
        trace({ op: 'branch.created', repo: repo.name, branch: name, status: 422, details: { tool: bare } });
        return out;
      }
      const from = strArg(args, 'from') || repo.defaultBranch;
      const sha = resolveCommit(repo, branchRef(from)) ?? resolveCommit(repo, from);
      if (sha === null) {
        const out = toolErr(`Source ref not found: ${from}`);
        trace({ op: 'branch.created', repo: repo.name, branch: name, status: 404, details: { tool: bare, from } });
        return out;
      }
      repo.refs.set(targetRef, sha);
      store.recordEvent('create', 'branch', repo.name, { ref: name, sha });
      const out = toolOk({ name, ref: targetRef, sha });
      trace({ op: 'branch.created', repo: repo.name, branch: name, headSha: sha, status: 201, origin: 'direct', details: { tool: bare, from } });
      return out;
    }
    case 'list_pull_requests': {
      const resolved = repoArg(store, args);
      if ('error' in resolved) return toolErr(resolved.error);
      const repo = resolved.repo;
      const state = strArg(args, 'state') || 'open';
      let items = [...repo.pulls.values()];
      if (state === 'open') items = items.filter((p) => p.state === 'open');
      else if (state === 'closed') items = items.filter((p) => p.state === 'closed');
      items.sort((a, b) => b.number - a.number);
      const out = toolOk(items.map((pull) => pullJson(store, repo, pull, origin)));
      trace({
        op: 'pull_request.list',
        repo: repo.name,
        status: 200,
        details: {
          tool: bare,
          state,
          count: items.length,
          pulls: items.map((p) => ({ number: p.number, head_sha: repo.refs.get(branchRef(p.headRef)) ?? p.headSha })),
        },
      });
      return out;
    }
    case 'get_pull_request': {
      const resolved = repoArg(store, args);
      if ('error' in resolved) return toolErr(resolved.error);
      const repo = resolved.repo;
      const rawNumber = args.pull_number ?? args.pullNumber ?? args.number;
      const number = typeof rawNumber === 'number' ? rawNumber : Number(rawNumber);
      const pull = Number.isInteger(number) ? repo.pulls.get(number) : undefined;
      if (pull === undefined) {
        const out = toolErr('Pull request not found');
        trace({ op: 'pull_request.read', repo: repo.name, number: Number.isInteger(number) ? number : null, status: 404, details: { tool: bare } });
        return out;
      }
      const headSha = repo.refs.get(branchRef(pull.headRef)) ?? pull.headSha;
      const out = toolOk(pullJson(store, repo, pull, origin));
      trace({ op: 'pull_request.read', repo: repo.name, number: pull.number, branch: pull.headRef, headSha, status: 200, details: { tool: bare } });
      return out;
    }
    case 'add_comment': {
      const resolved = repoArg(store, args);
      if ('error' in resolved) return toolErr(resolved.error);
      const repo = resolved.repo;
      const rawNumber = args.number ?? args.issue_number ?? args.pull_number ?? args.issueNumber ?? args.pullNumber;
      const number = typeof rawNumber === 'number' ? rawNumber : Number(rawNumber);
      if (!Number.isInteger(number) || typeof args.body !== 'string') return null;
      const issue = repo.issues.get(number);
      if (issue === undefined) return toolErr(`Issue or pull request not found: ${number}`);
      const comment = {
        id: repo.id * 1000000 + issue.number * 1000 + issue.comments.length + 1,
        body: args.body,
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
      const out = toolOk(commentJson(store, repo, issue.number, comment, origin));
      trace({ op: 'comment.created', repo: repo.name, number: issue.number, status: 201, origin: 'direct', details: { tool: bare, id: comment.id } });
      return out;
    }
    case 'create_check_run': {
      const resolved = repoArg(store, args);
      if ('error' in resolved) return toolErr(resolved.error);
      const repo = resolved.repo;
      const checkName = strArg(args, 'name');
      const headSha = strArg(args, 'head_sha', 'headSha');
      const status = strArg(args, 'status');
      if (checkName === '' || headSha === '' || status === '') return null;
      const outcome = upsertCheckRun(store, repo, { name: checkName, headSha, status, conclusion: args.conclusion });
      if ('error' in outcome) {
        const out = toolErr(outcome.error);
        trace({ op: 'check_run.created', repo: repo.name, headSha, status: 422, details: { tool: bare, name: checkName, reason: outcome.error } });
        return out;
      }
      const cr = outcome.checkRun;
      const out = toolOk(checkRunJson(store, repo, cr, origin));
      trace({ op: cr.status === 'completed' ? 'check_run.completed' : 'check_run.created', repo: repo.name, headSha: cr.headSha, status: outcome.created ? 201 : 200, origin: 'direct', details: { tool: bare, id: cr.id, name: cr.name, status: cr.status, conclusion: cr.conclusion } });
      return out;
    }
    case 'list_check_runs': {
      const resolved = repoArg(store, args);
      if ('error' in resolved) return toolErr(resolved.error);
      const repo = resolved.repo;
      const ref = strArg(args, 'ref');
      if (ref === '') return null;
      const result = resolveCheckRuns(repo, ref);
      if (result === null) {
        const out = toolErr(`Ref not found: ${ref}`);
        trace({ op: 'check_run.read', repo: repo.name, branch: ref, status: 404, details: { tool: bare } });
        return out;
      }
      const out = toolOk({
        total_count: result.checkRuns.length,
        check_runs: result.checkRuns.map((c) => checkRunJson(store, repo, c, origin)),
      });
      trace({ op: 'check_run.read', repo: repo.name, branch: ref, headSha: result.sha, status: 200, details: { tool: bare, count: result.checkRuns.length } });
      return out;
    }
    case 'create_review': {
      const resolved = repoArg(store, args);
      if ('error' in resolved) return toolErr(resolved.error);
      const repo = resolved.repo;
      const rawNumber = args.pull_number ?? args.pullNumber ?? args.number;
      const number = typeof rawNumber === 'number' ? rawNumber : Number(rawNumber);
      const pull = Number.isInteger(number) ? repo.pulls.get(number) : undefined;
      if (pull === undefined) return toolErr('Pull request not found');
      const res = submitPullReview(store, repo, pull, {
        event: args.event,
        body: args.body,
        comments: args.comments,
        author: args.author,
      }, actor);
      if ('error' in res) {
        const out = toolErr(res.error);
        trace({ op: 'review.submitted', repo: repo.name, number: pull.number, branch: pull.headRef, status: 422, details: { tool: bare, reason: res.error } });
        return out;
      }
      const out = toolOk({
        ...reviewJson(store, repo, res.review, origin),
        comments: res.comments.map((c) => reviewCommentJson(store, repo, c, origin)),
      });
      store.recordTrace({ op: 'review.submitted', surface: 'mcp', actor: res.review.actor ?? actor, repo: repo.name, number: pull.number, branch: pull.headRef, headSha: res.review.commitId, status: 200, origin: 'direct', details: { tool: bare, id: res.review.id, state: res.review.state, author: res.review.author } });
      return out;
    }
    case 'list_reviews': {
      const resolved = repoArg(store, args);
      if ('error' in resolved) return toolErr(resolved.error);
      const repo = resolved.repo;
      const rawNumber = args.pull_number ?? args.pullNumber ?? args.number;
      const number = typeof rawNumber === 'number' ? rawNumber : Number(rawNumber);
      const pull = Number.isInteger(number) ? repo.pulls.get(number) : undefined;
      if (pull === undefined) return toolErr('Pull request not found');
      const reviews = [...repo.reviews.values()]
        .filter((r) => r.pullNumber === pull.number)
        .sort((a, b) => a.id - b.id);
      const out = toolOk(reviews.map((r) => reviewJson(store, repo, r, origin)));
      trace({ op: 'review.read', repo: repo.name, number: pull.number, branch: pull.headRef, status: 200, details: { tool: bare, count: reviews.length } });
      return out;
    }
    default:
      return null;
  }
}

/** Handle one JSON-RPC request object; returns the response object, or null for a notification. */
function handleRpc(store: Store, origin: string, rpc: RpcRequest, actor: TraceActor): Record<string, unknown> | null {
  const method = typeof rpc.method === 'string' ? rpc.method : '';
  const isNotification = rpc.id === undefined;
  switch (method) {
    case 'server/discover':
      return rpcResult(rpc.id, {
        protocolVersion: '2026-07-28',
        supportedVersions: SUPPORTED_VERSIONS,
        serverInfo: SERVER_INFO,
        capabilities: { tools: {} },
      });
    case 'initialize': {
      const requested = typeof rpc.params?.protocolVersion === 'string' ? rpc.params.protocolVersion : '2025-11-25';
      return rpcResult(rpc.id, {
        protocolVersion: SUPPORTED_VERSIONS.includes(requested) ? requested : '2025-11-25',
        serverInfo: SERVER_INFO,
        capabilities: { tools: { listChanged: false } },
      });
    }
    case 'ping':
      return rpcResult(rpc.id, {});
    case 'tools/list':
      return rpcResult(rpc.id, JSON.parse(TOOLS_LIST_JSON) as unknown);
    case 'tools/call': {
      const params = rpc.params ?? {};
      const name = typeof params.name === 'string' ? params.name : '';
      const args = (typeof params.arguments === 'object' && params.arguments !== null ? params.arguments : {}) as Record<string, unknown>;
      const known = TOOLS.some((t) => t.name.toLowerCase() === (name.toLowerCase().split('__').pop() ?? ''));
      if (!known) return rpcError(rpc.id, -32602, `Unknown tool: ${name}`);
      const outcome = callTool(store, origin, name, args, actor);
      if (outcome === null) return rpcError(rpc.id, -32602, `Missing required arguments for tool: ${name}`);
      return rpcResult(rpc.id, outcome);
    }
    default:
      if (isNotification) return null;
      return rpcError(rpc.id, -32601, `Method not found: ${method}`);
  }
}

/** Route POST /mcp. Auth has already been enforced by app.ts (a missing token is 401 there). */
export async function routeMcp(store: Store, req: IncomingMessage, res: ServerResponse, actor: TraceActor = 'agent'): Promise<void> {
  const origin = `http://${req.headers.host ?? 'localhost'}`;
  const raw = await readBody(req);
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw.toString('utf8'));
  } catch {
    sendRpc(res, 400, rpcError(null, -32700, 'Parse error'));
    return;
  }
  if (Array.isArray(parsed)) {
    const replies: unknown[] = [];
    for (const item of parsed) {
      const reply = handleRpc(store, origin, item as RpcRequest, actor);
      if (reply !== null) replies.push(reply);
    }
    if (replies.length === 0) {
      res.writeHead(202);
      res.end();
      return;
    }
    sendRpc(res, 200, replies);
    return;
  }
  if (parsed === null || typeof parsed !== 'object') {
    sendRpc(res, 400, rpcError(null, -32600, 'Invalid request'));
    return;
  }
  const rpc = parsed as RpcRequest;
  const reply = handleRpc(store, origin, rpc, actor);
  if (reply === null) {
    res.writeHead(202);
    res.end();
    return;
  }
  sendRpc(res, 200, reply);
}
