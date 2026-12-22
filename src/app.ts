// The forge's HTTP server: one process serving git smart HTTP, REST v3, GraphQL
// and MCP from a single store. main.ts owns the process lifecycle; this file is
// the request surface.

import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { CHECK_CONCLUSIONS, CHECK_STATUSES, PACKAGE_VERSION, Store, checkKeys, isRecord, type BranchProtectionRec, type CheckConclusion, type CheckStatus, type RecordedOpKind, type TraceActor, type TraceSurface } from './store.ts';
import { routeRest, sendJson, sendJsonParts, notFound, badRequest, jsonBody, ensureBranch, forgeAuthor, getRecordedBody, parseBranchProtectionPayload, resetRequestSeq, submitPullReview, upsertCheckRun, JSON_TYPE, MAX_REQUEST_BODY_BYTES, RequestBodyTooLargeError, RequestBodyAbortedError, exceedsContentLength, setRequestBodyLimit } from './rest.ts';
import { gitPathError } from './git-path.ts';
import { branchRef, commitTree, emptyTreeSha, resolveCommit, setBlobAtPath, tipTree, writeObject } from './git.ts';
import { routeMcp } from './mcp.ts';
import { routeGit } from './gitserver.ts';
import { routeGraphql } from './graphql.ts';
import { applySnapshot, exportSnapshot, exportSnapshotParts, parseSnapshot } from './snapshot.ts';
import { installScenario, parseScenarioPayload, runScenarioTriggers } from './scenarios.ts';
import { drainActorEvents, installActors, parseActorsPayload } from './actors.ts';
import { BUNDLE_FORMAT_VERSION, buildBundleTar, sha256Hex } from './bundle.ts';
import { TaskUsageError, buildVerificationView, evaluateAssertions, parseTaskFile, type SnapshotView, type TaskSpec } from './verify.ts';

interface SeedFile { path: string; content: string }
interface SeedBranch { name: string; files: SeedFile[] }
interface SeedIssue { title: string; body: string }
interface SeedReview { event: 'APPROVE' | 'REQUEST_CHANGES' | 'COMMENT'; body?: string; author?: string }
interface SeedPull { title: string; body: string; head: string; base?: string; draft: boolean; labels: string[]; reviews: SeedReview[] }
interface SeedCheckRun { name: string; ref?: string; headSha?: string; status: CheckStatus; conclusion?: CheckConclusion }
interface SeedRepo { name: string; description: string; files: SeedFile[]; branches: SeedBranch[]; issues: SeedIssue[]; pulls: SeedPull[]; checkRuns: SeedCheckRun[]; protections: BranchProtectionRec[] }

function parseSeedFiles(raw: unknown, label: string): SeedFile[] | string {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) return `${label} must be an array`;
  const files: SeedFile[] = [];
  for (let i = 0; i < raw.length; i += 1) {
    const item = raw[i];
    if (!isRecord(item)) return `${label}[${i}] must be an object`;
    const err = checkKeys(item, ['path', 'content'], `${label}[${i}]`);
    if (err !== null) return err;
    if (typeof item.path !== 'string') return `${label}[${i}].path must be a string`;
    const pathError = gitPathError(item.path);
    if (pathError !== null) return `${label}[${i}].path: ${pathError}`;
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
    const err = checkKeys(item, ['name', 'description', 'files', 'branches', 'issues', 'pulls', 'check_runs', 'protections'], label);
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
    const pulls: SeedPull[] = [];
    if (item.pulls !== undefined) {
      if (!Array.isArray(item.pulls)) return `${label}.pulls must be an array`;
      for (let j = 0; j < item.pulls.length; j += 1) {
        const p = item.pulls[j];
        const pLabel = `${label}.pulls[${j}]`;
        if (!isRecord(p)) return `${pLabel} must be an object`;
        const pErr = checkKeys(p, ['title', 'body', 'head', 'base', 'draft', 'labels', 'reviews'], pLabel);
        if (pErr !== null) return pErr;
        if (typeof p.title !== 'string' || p.title === '') return `${pLabel}.title must be a non-empty string`;
        if (p.body !== undefined && typeof p.body !== 'string') return `${pLabel}.body must be a string`;
        if (typeof p.head !== 'string' || p.head === '') return `${pLabel}.head must be a non-empty string`;
        if (p.base !== undefined && (typeof p.base !== 'string' || p.base === '')) return `${pLabel}.base must be a non-empty string`;
        if (p.draft !== undefined && typeof p.draft !== 'boolean') return `${pLabel}.draft must be a boolean`;
        if (p.labels !== undefined && (!Array.isArray(p.labels) || !p.labels.every((l) => typeof l === 'string' && l !== ''))) {
          return `${pLabel}.labels must be an array of non-empty strings`;
        }
        const reviews: SeedReview[] = [];
        if (p.reviews !== undefined) {
          if (!Array.isArray(p.reviews)) return `${pLabel}.reviews must be an array`;
          for (let k = 0; k < p.reviews.length; k += 1) {
            const rv = p.reviews[k];
            const rvLabel = `${pLabel}.reviews[${k}]`;
            if (!isRecord(rv)) return `${rvLabel} must be an object`;
            const rvErr = checkKeys(rv, ['event', 'body', 'author'], rvLabel);
            if (rvErr !== null) return rvErr;
            if (rv.event !== 'APPROVE' && rv.event !== 'REQUEST_CHANGES' && rv.event !== 'COMMENT') {
              return `${rvLabel}.event must be APPROVE, REQUEST_CHANGES, or COMMENT`;
            }
            if (rv.body !== undefined && typeof rv.body !== 'string') return `${rvLabel}.body must be a string`;
            if (rv.author !== undefined && (typeof rv.author !== 'string' || rv.author === '')) return `${rvLabel}.author must be a non-empty string`;
            reviews.push({ event: rv.event, body: rv.body, author: rv.author });
          }
        }
        pulls.push({
          title: p.title,
          body: p.body ?? '',
          head: p.head,
          ...(p.base !== undefined ? { base: p.base } : {}),
          draft: p.draft === true,
          labels: p.labels !== undefined ? [...(p.labels as string[])] : [],
          reviews,
        });
      }
    }
    const checkRuns: SeedCheckRun[] = [];
    if (item.check_runs !== undefined) {
      if (!Array.isArray(item.check_runs)) return `${label}.check_runs must be an array`;
      for (let j = 0; j < item.check_runs.length; j += 1) {
        const cr = item.check_runs[j];
        const crLabel = `${label}.check_runs[${j}]`;
        if (!isRecord(cr)) return `${crLabel} must be an object`;
        const crErr = checkKeys(cr, ['name', 'ref', 'head_sha', 'status', 'conclusion'], crLabel);
        if (crErr !== null) return crErr;
        if (typeof cr.name !== 'string' || cr.name === '') return `${crLabel}.name must be a non-empty string`;
        if (cr.ref !== undefined && (typeof cr.ref !== 'string' || cr.ref === '')) return `${crLabel}.ref must be a non-empty string`;
        if (cr.head_sha !== undefined && (typeof cr.head_sha !== 'string' || cr.head_sha === '')) return `${crLabel}.head_sha must be a non-empty string`;
        if (cr.ref === undefined && cr.head_sha === undefined) return `${crLabel} requires ref or head_sha`;
        if (typeof cr.status !== 'string' || !CHECK_STATUSES.has(cr.status)) return `${crLabel}.status is invalid`;
        if (cr.conclusion !== undefined && (typeof cr.conclusion !== 'string' || !CHECK_CONCLUSIONS.has(cr.conclusion))) {
          return `${crLabel}.conclusion is invalid`;
        }
        if (cr.status === 'completed' && cr.conclusion === undefined) return `${crLabel}.conclusion is required when status is completed`;
        checkRuns.push({
          name: cr.name,
          ...(cr.ref !== undefined ? { ref: cr.ref } : {}),
          ...(cr.head_sha !== undefined ? { headSha: cr.head_sha } : {}),
          status: cr.status as CheckStatus,
          ...(cr.conclusion !== undefined ? { conclusion: cr.conclusion as CheckConclusion } : {}),
        });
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
    repos.push({ name: item.name, description: item.description ?? '', files, branches, issues, pulls, checkRuns, protections });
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
    const pullNumbers: number[] = [];
    for (const p of spec.pulls) {
      const baseRef = p.base ?? repo.defaultBranch;
      const headSha = repo.refs.get(branchRef(p.head));
      const baseSha = repo.refs.get(branchRef(baseRef));
      if (headSha === undefined || baseSha === undefined || p.head === baseRef) {
        throw new Error(`invalid PR head/base in seed: ${p.head} -> ${baseRef}`);
      }
      const number = repo.nextNumber;
      repo.nextNumber += 1;
      const tick = store.nextTick();
      const labels = [...new Set(p.labels)];
      for (const lbl of labels) {
        if (!repo.labels.has(lbl)) repo.labels.set(lbl, { name: lbl, color: 'ededed', description: '' });
      }
      const pull = {
        author: store.login(),
        number,
        title: p.title,
        body: p.body,
        state: 'open' as const,
        labels,
        draft: p.draft,
        merged: false,
        mergeSha: null as string | null,
        headRef: p.head,
        baseRef,
        headSha,
        baseSha,
        seq: number,
        updatedSeq: tick,
      };
      repo.pulls.set(number, pull);
      repo.issues.set(number, {
        number, title: p.title, body: p.body, state: 'open', labels: [...labels], seq: number, updatedSeq: tick, isPull: true, comments: [],
      });
      store.recordEvent('pull_request', 'opened', repo.name, { number, head: p.head, base: baseRef });
      store.recordTrace({
        op: 'pull_request.opened',
        surface: 'sandbox',
        actor: 'evaluator',
        repo: repo.name,
        number,
        branch: p.head,
        headSha,
        status: 201,
        origin: 'seed',
        details: { base: baseRef, draft: p.draft, author: pull.author },
      });
      for (const rv of p.reviews) {
        const out = submitPullReview(store, repo, pull, {
          event: rv.event,
          body: rv.body,
          author: rv.author ?? 'reviewer',
        }, 'evaluator');
        if ('error' in out) throw new Error(`invalid review in seed: ${out.error}`);
        store.recordTrace({
          op: 'review.submitted',
          surface: 'sandbox',
          actor: 'evaluator',
          repo: repo.name,
          number,
          branch: p.head,
          headSha: out.review.commitId,
          status: 200,
          origin: 'seed',
          details: { id: out.review.id, state: out.review.state, author: out.review.author },
        });
      }
      pullNumbers.push(number);
    }
    for (const cr of spec.checkRuns) {
      const headSha = cr.headSha ?? (cr.ref !== undefined ? (resolveCommit(repo, branchRef(cr.ref)) ?? resolveCommit(repo, cr.ref)) : null);
      if (headSha === null) throw new Error(`check_run ref not found in seed: ${cr.ref ?? ''}`);
      const out = upsertCheckRun(store, repo, { name: cr.name, headSha, status: cr.status, conclusion: cr.conclusion });
      if ('error' in out) throw new Error(`invalid check_run in seed: ${out.error}`);
      const rec = out.checkRun;
      store.recordTrace({
        op: rec.status === 'completed' ? 'check_run.completed' : 'check_run.created',
        surface: 'sandbox',
        actor: 'evaluator',
        repo: repo.name,
        headSha: rec.headSha,
        status: out.created ? 201 : 200,
        origin: 'seed',
        details: { id: rec.id, name: rec.name, status: rec.status, conclusion: rec.conclusion },
      });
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
      ...(pullNumbers.length > 0 ? { pulls: pullNumbers } : {}),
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

export function createApp(opts?: { agentToken?: string; evaluatorToken?: string; bodyLimitBytes?: number }): Server {
  const agentToken = opts?.agentToken ?? (process.env.FORGE_SHOP_TOKEN ?? '');
  const evaluatorToken = opts?.evaluatorToken ?? (process.env.FORGE_EVALUATOR_TOKEN ?? '');
  const bodyLimit = opts?.bodyLimitBytes ?? Number(process.env.FORGE_MAX_BODY_BYTES ?? MAX_REQUEST_BODY_BYTES);
  if (!Number.isSafeInteger(bodyLimit) || bodyLimit < 1 || bodyLimit > MAX_REQUEST_BODY_BYTES) {
    throw new Error(`FORGE_MAX_BODY_BYTES must be an integer from 1 to ${MAX_REQUEST_BODY_BYTES}`);
  }
  if (agentToken !== '' && evaluatorToken !== '' && agentToken === evaluatorToken) {
    throw new Error('FORGE_SHOP_TOKEN and FORGE_EVALUATOR_TOKEN must be distinct');
  }
  const store = new Store(agentToken === '' && evaluatorToken === '');
  store.onTraceRecorded = (entry) => {
    runScenarioTriggers(store, entry);
    if (entry.origin !== 'seed') {
      drainActorEvents(store, entry.actor);
    } else {
      store.pendingActorEvents = [];
    }
  };

  const onRequest = (req: IncomingMessage, res: ServerResponse): void => {
    setRequestBodyLimit(req, bodyLimit);
    void handle(store, agentToken, evaluatorToken, req, res).catch((err: unknown) => {
      if (err instanceof RequestBodyTooLargeError) {
        rejectOversizedBody(store, req, res, evaluatorToken, err);
        return;
      }
      if (err instanceof RequestBodyAbortedError || res.destroyed) return;
      if (!res.headersSent) {
        res.writeHead(500, { 'content-type': JSON_TYPE });
        res.end(`${JSON.stringify({ message: 'Internal Server Error' })}\n`);
      } else {
        res.end();
      }
    });
  };
  const server = createServer(onRequest);
  server.on('checkContinue', (req, res) => {
    if (!exceedsContentLength(req, bodyLimit)) res.writeContinue();
    onRequest(req, res);
  });
  // Git clients make several small sequential requests per clone on one
  // connection: keep the socket alive across them and send replies at once
  // rather than letting Nagle's algorithm batch them into delayed segments.
  server.keepAliveTimeout = 30_000;
  server.on('connection', (socket) => socket.setNoDelay(true));
  return server;
}

function rejectOversizedBody(store: Store, req: IncomingMessage, res: ServerResponse, evaluatorToken: string, err: RequestBodyTooLargeError): void {
  const path = pathOf(req);
  const surface: TraceSurface = path.startsWith('/__sandbox/') ? 'sandbox'
    : path === '/api/graphql' ? 'graphql'
    : path === '/mcp' ? 'mcp'
    : /^\/[^/]+\/[^/]+\.git\//.test(path) ? 'git' : 'rest';
  const actor: TraceActor = surface === 'sandbox' || (evaluatorToken !== '' && authorized(req, evaluatorToken)) ? 'evaluator' : 'agent';
  const evBefore = store.events.length;
  const trBefore = store.trace.length;
  // Transport rejection happens before any domain operation. Retain only
  // bounded metadata, omitting the request target, headers and payload.
  store.recordTrace({ op: 'request.body_too_large', surface, actor, status: 413, details: { limit_bytes: err.limit } }, false);
  captureRecordedOp(store, 'body_rejected', actor, { surface, limit_bytes: err.limit }, 413, evBefore, trBefore);
  // A fully read request can be destroyed while its response is still writable.
  if (res.destroyed || res.headersSent) return;
  const headers = { connection: 'close' };
  if (surface === 'git') {
    const text = `${err.message}\n`;
    res.writeHead(413, { ...headers, 'content-type': 'text/plain', 'content-length': Buffer.byteLength(text) });
    res.end(text);
  } else if (surface === 'graphql') {
    sendJson(res, 413, { errors: [{ message: err.message }] }, headers);
  } else if (surface === 'mcp') {
    sendJson(res, 413, { jsonrpc: '2.0', id: null, error: { code: -32000, message: err.message } }, headers);
  } else {
    sendJson(res, 413, { message: err.message }, headers);
  }
}

function captureRecordedOp(
  store: Store,
  kind: RecordedOpKind,
  actor: TraceActor,
  input: Record<string, unknown>,
  status: number | string,
  evBefore: number,
  trBefore: number,
): void {
  const rec = store.recording;
  if (rec === null || !rec.active) return;
  const newEvents = store.events.slice(evBefore);
  const newTrace = store.trace.slice(trBefore);
  const scenarioTrace = newTrace.filter((t) => t.actor === 'scenario');
  rec.opSeq += 1;
  const parentSeq = rec.opSeq;
  rec.operations.push({
    seq: parentSeq,
    kind,
    actor,
    input,
    expected: { status, events: newEvents, trace: newTrace },
  });
  // Record scenario-triggered side effects explicitly so replay can audit and skip them.
  for (const t of scenarioTrace) {
    rec.opSeq += 1;
    rec.operations.push({
      seq: rec.opSeq,
      kind: 'scenario_action',
      actor: 'scenario',
      input: {
        triggered_by_op_seq: parentSeq,
        op: t.op,
        repo: t.repo,
        branch: t.branch,
        number: t.number,
        trigger_id: t.details.trigger_id ?? null,
        scenario: t.details.scenario ?? null,
      },
      expected: { status: t.status, events: [], trace: [t] },
    });
  }
}

function rejectDuringRecording(store: Store, res: ServerResponse, operation: string): boolean {
  if (!store.recording?.active) return false;
  sendJson(res, 409, {
    message: `Cannot ${operation} while recording is active; configure the world before calling record start or stop recording first`,
    documentation_url: 'https://docs.github.com/rest',
  });
  return true;
}

function parseOptionalAssertions(body: Record<string, unknown>): TaskSpec | null | string {
  const err = checkKeys(body, ['assertions', 'repo', 'completion'], 'record');
  if (err !== null) return err;
  if (body.assertions === undefined && body.completion === undefined) return null;
  try {
    return parseTaskFile({
      assertions: body.assertions,
      ...(body.repo !== undefined ? { repo: body.repo } : {}),
      ...(body.completion !== undefined ? { completion: body.completion } : {}),
    });
  } catch (parseErr) {
    return parseErr instanceof Error ? parseErr.message : String(parseErr);
  }
}

async function handle(
  store: Store,
  agentToken: string,
  evaluatorToken: string,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  let path = pathOf(req);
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

  // WHATWG URL parsing resolves dot segments and backslashes, while REST's
  // route splitter drops empty segments. Inspect the original contents target
  // before either can change the identity of a file or repository.
  if (method === 'PUT' || method === 'DELETE') {
    const rawPath = (req.url ?? '/').split('?', 1)[0] ?? '';
    const contentsRoute = /^\/api\/v3\/+repos\/+[^/]+\/+[^/]+\/+contents(?:\/(.*))?$/s;
    const rawContents = contentsRoute.exec(rawPath);
    if (rawContents !== null || contentsRoute.test(path)) {
      let error: string | null;
      try {
        error = rawContents === null ? 'Invalid Git path: noncanonical contents URL' : gitPathError(decodeURIComponent(rawContents[1] ?? ''));
      } catch {
        error = 'Invalid Git path: malformed URL encoding';
      }
      if (error !== null) {
        sendJson(res, 422, { message: error });
        return;
      }
      path = rawPath;
    }
  }

  // Sandbox control endpoints (outside GitHub API surface).
  if (method === 'POST' && path === '/__sandbox/reset') {
    if (rejectDuringRecording(store, res, 'reset')) return;
    store.reset();
    resetRequestSeq();
    sendJson(res, 200, { ok: true });
    return;
  }

  if (method === 'POST' && path === '/__sandbox/seed') {
    if (rejectDuringRecording(store, res, 'seed')) return;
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

  if (method === 'GET' && path === '/__sandbox/scenario') {
    sendJson(res, 200, { triggers: store.scenarios });
    return;
  }

  if (method === 'POST' && path === '/__sandbox/scenario') {
    const body = await jsonBody(req, res);
    if (body === undefined) return;
    const parsed = parseScenarioPayload(body);
    if (typeof parsed === 'string') {
      badRequest(res, parsed);
      return;
    }
    const evBefore = store.events.length;
    const trBefore = store.trace.length;
    const installed = installScenario(store, parsed);
    const rec = store.recording;
    if (rec !== null && rec.active) {
      for (const tr of installed) {
        rec.scenarios.push({
          id: tr.id,
          scenario: tr.scenario,
          after: tr.after,
          match: tr.match,
          action: tr.action,
          maxFires: tr.maxFires,
          installed_at_start: false,
        });
      }
      captureRecordedOp(store, 'scenario_install', 'evaluator', { payload: body }, 200, evBefore, trBefore);
    }
    sendJson(res, 200, { ok: true, name: parsed.name, triggers: installed.length });
    return;
  }

  if (method === 'DELETE' && path === '/__sandbox/scenario') {
    const evBefore = store.events.length;
    const trBefore = store.trace.length;
    store.scenarios = [];
    if (store.recording?.active) {
      captureRecordedOp(store, 'scenario_clear', 'evaluator', {}, 200, evBefore, trBefore);
    }
    sendJson(res, 200, { ok: true });
    return;
  }

  if (method === 'GET' && path === '/__sandbox/actors') {
    sendJson(res, 200, { actors: store.actors });
    return;
  }

  if (method === 'POST' && path === '/__sandbox/actors') {
    const body = await jsonBody(req, res);
    if (body === undefined) return;
    const parsed = parseActorsPayload(body);
    if (typeof parsed === 'string') {
      badRequest(res, parsed);
      return;
    }
    const evBefore = store.events.length;
    const trBefore = store.trace.length;
    const installed = installActors(store, parsed);
    if (store.recording?.active) {
      captureRecordedOp(store, 'actors_install', 'evaluator', { payload: body }, 200, evBefore, trBefore);
    }
    sendJson(res, 200, { ok: true, actors: installed.length });
    return;
  }

  if (method === 'DELETE' && path === '/__sandbox/actors') {
    const evBefore = store.events.length;
    const trBefore = store.trace.length;
    store.actors = [];
    if (store.recording?.active) {
      captureRecordedOp(store, 'actors_clear', 'evaluator', {}, 200, evBefore, trBefore);
    }
    sendJson(res, 200, { ok: true });
    return;
  }

  if (method === 'POST' && path === '/__sandbox/verify') {
    const body = await jsonBody(req, res);
    if (body === undefined) return;
    let task: TaskSpec;
    try {
      task = parseTaskFile(body);
    } catch (err) {
      badRequest(res, err instanceof TaskUsageError ? err.message : String(err));
      return;
    }
    sendJson(res, 200, evaluateAssertions(task, buildVerificationView(store)));
    return;
  }

  if (method === 'POST' && path === '/__sandbox/record/start') {
    const body = await jsonBody(req, res);
    if (body === undefined) return;
    const maybeAssertions = parseOptionalAssertions(body);
    if (typeof maybeAssertions === 'string') {
      badRequest(res, maybeAssertions);
      return;
    }
    const counters = store.getCounters();
    const startedAt = store.peekIso();
    store.recording = {
      active: true,
      startedAt,
      stoppedAt: null,
      startEventSeq: counters.eventSeq,
      startTraceSeq: counters.traceSeq,
      initialSnapshotJson: JSON.stringify(exportSnapshot(store)),
      scenarios: store.scenarios.map((s) => ({
        id: s.id,
        scenario: s.scenario,
        after: s.after,
        match: s.match,
        action: s.action,
        maxFires: s.maxFires,
        installed_at_start: true,
      })),
      operations: [],
      opSeq: 0,
      assertions: maybeAssertions as unknown as Record<string, unknown> | null,
      frozenFinalSnapshotJson: null,
      frozenEvents: null,
      frozenTrace: null,
    };
    sendJson(res, 200, { ok: true, recording: true, started_at: startedAt });
    return;
  }

  if (method === 'POST' && path === '/__sandbox/record/assertions') {
    const rec = store.recording;
    if (rec === null) {
      badRequest(res, 'no active recording; call POST /__sandbox/record/start first');
      return;
    }
    const body = await jsonBody(req, res);
    if (body === undefined) return;
    let task: TaskSpec;
    try {
      task = parseTaskFile(body);
    } catch (err) {
      badRequest(res, err instanceof TaskUsageError ? err.message : String(err));
      return;
    }
    rec.assertions = task as unknown as Record<string, unknown>;
    sendJson(res, 200, { ok: true, assertions: task.assertions.length });
    return;
  }

  if (method === 'POST' && path === '/__sandbox/record/stop') {
    const rec = store.recording;
    if (rec === null) {
      badRequest(res, 'no active recording; call POST /__sandbox/record/start first');
      return;
    }
    const body = await jsonBody(req, res);
    if (body === undefined) return;
    const maybeAssertions = parseOptionalAssertions(body);
    if (typeof maybeAssertions === 'string') {
      badRequest(res, maybeAssertions);
      return;
    }
    if (maybeAssertions !== null) {
      rec.assertions = maybeAssertions as unknown as Record<string, unknown>;
    }
    rec.active = false;
    rec.stoppedAt = store.peekIso();
    rec.frozenFinalSnapshotJson = JSON.stringify(exportSnapshot(store));
    rec.frozenEvents = store.getEvents({ since: rec.startEventSeq }).map((e) => ({ ...e }));
    rec.frozenTrace = store.getTrace({ since: rec.startTraceSeq }).map((t) => ({ ...t }));
    sendJson(res, 200, {
      ok: true,
      recording: false,
      operations: rec.operations.length,
      events: rec.frozenEvents.length,
    });
    return;
  }

  if (method === 'GET' && path === '/__sandbox/record/export') {
    const rec = store.recording;
    if (rec === null) {
      badRequest(res, 'no recording available; call POST /__sandbox/record/start first');
      return;
    }
    const finalSnapJson = rec.frozenFinalSnapshotJson ?? JSON.stringify(exportSnapshot(store));
    const expectedEvents = rec.frozenEvents ?? store.getEvents({ since: rec.startEventSeq });
    const traceSinceStart = rec.frozenTrace ?? store.getTrace({ since: rec.startTraceSeq });
    const assertions = rec.assertions as unknown as TaskSpec | null;
    let assertionsOk: boolean | null = null;
    let assertionsDigest: string | null = null;
    if (assertions !== null) {
      const report = evaluateAssertions(assertions, JSON.parse(finalSnapJson) as SnapshotView);
      assertionsOk = report.ok;
      assertionsDigest = sha256Hex(JSON.stringify(report));
    }
    const tarBuf = buildBundleTar({
      manifest: {
        format_version: BUNDLE_FORMAT_VERSION,
        container: 'ustar',
        forge_version: PACKAGE_VERSION,
        created_at: rec.stoppedAt ?? rec.startedAt,
        operations_count: rec.operations.length,
        events_count: expectedEvents.length,
        has_assertions: assertions !== null,
      },
      initialSnapshotJson: rec.initialSnapshotJson,
      operations: rec.operations,
      scenarios: rec.scenarios,
      assertions,
      expectedEvents,
      finalStateDigest: {
        algorithm: 'sha256',
        snapshot_sha256: sha256Hex(finalSnapJson),
        events_count: expectedEvents.length,
        trace_count: traceSinceStart.length,
        assertions_ok: assertionsOk,
        assertions_digest: assertionsDigest,
      },
    });
    res.writeHead(200, {
      'content-type': 'application/x-tar',
      'content-length': tarBuf.length,
      'cache-control': 'no-cache',
    });
    res.end(tarBuf);
    return;
  }

  if (method === 'GET' && path === '/__sandbox/snapshot') {
    sendJsonParts(res, 200, exportSnapshotParts(store));
    return;
  }

  if (method === 'POST' && path === '/__sandbox/snapshot') {
    if (rejectDuringRecording(store, res, 'import a snapshot')) return;
    const body = await jsonBody(req, res, false);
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
    const evBefore = store.events.length;
    const trBefore = store.trace.length;
    if (await routeRest(store, req, res, url, parts, actor)) {
      if (store.recording?.active) {
        const rawBody = getRecordedBody(req);
        captureRecordedOp(
          store,
          'rest',
          actor,
          { method, path, query: url.search, body_utf8: rawBody && rawBody.length > 0 ? rawBody.toString('utf8') : null },
          res.statusCode,
          evBefore,
          trBefore,
        );
      }
      return;
    }
    notFound(res);
    return;
  }

  // The MCP endpoint: JSON-RPC over streamable HTTP.
  if (method === 'POST' && path === '/mcp') {
    const evBefore = store.events.length;
    const trBefore = store.trace.length;
    await routeMcp(store, req, res, actor);
    if (store.recording?.active) {
      const rawBody = getRecordedBody(req);
      captureRecordedOp(
        store,
        'mcp',
        actor,
        { body_utf8: rawBody ? rawBody.toString('utf8') : '' },
        res.statusCode,
        evBefore,
        trBefore,
      );
    }
    return;
  }

  // Git smart HTTP at /{owner}/{repo}.git/...
  const gitEvBefore = store.events.length;
  const gitTrBefore = store.trace.length;
  if (await routeGit(store, req, res, url, actor)) {
    if (store.recording?.active) {
      const rawBody = getRecordedBody(req);
      const gitProtocol = req.headers['git-protocol'];
      captureRecordedOp(
        store,
        'git',
        actor,
        {
          method,
          path,
          query: url.search,
          body_base64: rawBody && rawBody.length > 0 ? rawBody.toString('base64') : null,
          ...(typeof gitProtocol === 'string' && gitProtocol.includes('version=2') ? { git_protocol: gitProtocol } : {}),
        },
        res.statusCode,
        gitEvBefore,
        gitTrBefore,
      );
    }
    return;
  }

  // GraphQL at /api/graphql (POST only).
  if (url.pathname === '/api/graphql' && (req.method ?? 'GET') === 'POST') {
    const evBefore = store.events.length;
    const trBefore = store.trace.length;
    await routeGraphql(store, req, res, actor);
    if (store.recording?.active) {
      const rawBody = getRecordedBody(req);
      captureRecordedOp(
        store,
        'graphql',
        actor,
        { body_utf8: rawBody ? rawBody.toString('utf8') : '' },
        res.statusCode,
        evBefore,
        trBefore,
      );
    }
    return;
  }

  notFound(res);
}
