// Snapshot export/import: deterministic full-store JSON serialization and
// strictly validated restoration. Maps are always emitted in sorted key order
// so export -> reset -> import -> export is byte-identical.

import { CHECK_CONCLUSIONS, CHECK_STATUSES, checkKeys, isRecord, isValidActorName, isValidTraceActor, type ActorActionSpec, type ActorMatchSpec, type ActorRuleRec, type BranchProtectionRec, type CheckConclusion, type CheckRunRec, type CheckStatus, type EventType, type ForgeEvent, type GitObject, type IssueCommentRec, type IssueRec, type LabelRec, type MutationOrigin, type PullRec, type PullReviewCommentRec, type PullReviewRec, type RepoRec, type ReviewCommentSide, type ReviewState, type ScenarioActionSpec, type ScenarioMatchSpec, type ScenarioTriggerRec, type Store, type TraceActor, type TraceEntry, type TraceSurface } from './store.ts';
import { treePathError } from './git-path.ts';
import { parseScenarioAction, parseScenarioMatch } from './scenarios.ts';
import { parseActorAction, parseActorMatch } from './actors.ts';

const OBJECT_TYPES = new Set<string>(['blob', 'tree', 'commit', 'tag']);
const ISSUE_STATES = new Set<string>(['open', 'closed']);
const REVIEW_STATES = new Set<string>(['APPROVED', 'CHANGES_REQUESTED', 'COMMENTED', 'DISMISSED']);
const REVIEW_SIDES = new Set<string>(['LEFT', 'RIGHT']);
const EVENT_TYPES = new Set<string>(['repository', 'create', 'push', 'issues', 'issue_comment', 'pull_request', 'pull_request_review', 'pull_request_review_comment', 'check_run']);
const TRACE_SURFACES = new Set<string>(['rest', 'graphql', 'mcp', 'git', 'sandbox']);
const MUTATION_ORIGINS = new Set<string>(['direct', 'merge', 'seed', 'scenario', 'actor']);
const INVALID_BASE64_CHAR = /[^A-Za-z0-9+/=]/;
const BASE64_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

function isNonNegInt(v: unknown): v is number {
  return typeof v === 'number' && Number.isInteger(v) && v >= 0;
}

function cmpStr(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function decodeBase64Strict(raw: unknown, label: string): Buffer | string {
  if (typeof raw !== 'string') return `${label} must be a base64 string`;
  if (raw.length % 4 !== 0 || INVALID_BASE64_CHAR.test(raw)) return `${label} is not valid base64`;
  const firstPad = raw.indexOf('=');
  if (firstPad !== -1) {
    const padding = raw.length - firstPad;
    if (padding > 2 || (padding === 2 && raw[firstPad + 1] !== '=')) return `${label} is not valid base64`;
    // Canonical encodings have zero unused bits in the final sextet.
    const lastDigit = BASE64_ALPHABET.indexOf(raw[firstPad - 1]);
    const unusedBits = padding === 2 ? 0xf : 0x3;
    if ((lastDigit & unusedBits) !== 0) return `${label} is not canonical base64`;
  }
  return Buffer.from(raw, 'base64');
}

interface ParsedSnapshot {
  version: 1 | 2 | 3;
  viewerLogin: string | null;
  counters: ReturnType<Store['getCounters']>;
  repos: RepoRec[];
  events: ForgeEvent[];
  trace: TraceEntry[];
  scenarios: ScenarioTriggerRec[];
  actors: ActorRuleRec[];
  traceEnabled?: boolean;
  traceIncompleteReason?: string | null;
}

export function exportSnapshot(store: Store) {
  const repos = store.listRepos().map((repo) => ({
    id: repo.id,
    name: repo.name,
    description: repo.description,
    isPrivate: repo.isPrivate,
    defaultBranch: repo.defaultBranch,
    seq: repo.seq,
    nextNumber: repo.nextNumber,
    nextCheckRunId: repo.nextCheckRunId,
    nextReviewId: repo.nextReviewId,
    nextReviewCommentId: repo.nextReviewCommentId,
    objects: [...repo.objects.entries()]
      .sort(([a], [b]) => cmpStr(a, b))
      .map(([sha, obj]) => ({ sha, type: obj.type, data: obj.data.toString('base64') })),
    refs: [...repo.refs.entries()]
      .sort(([a], [b]) => cmpStr(a, b))
      .map(([name, sha]) => ({ name, sha })),
    labels: [...repo.labels.values()]
      .sort((a, b) => cmpStr(a.name, b.name))
      .map((l) => ({ name: l.name, color: l.color, description: l.description })),
    issues: [...repo.issues.values()]
      .sort((a, b) => a.number - b.number)
      .map((i) => ({
        number: i.number,
        title: i.title,
        body: i.body,
        state: i.state,
        labels: [...i.labels],
        seq: i.seq,
        updatedSeq: i.updatedSeq,
        isPull: i.isPull,
        comments: i.comments.map((c) => ({ id: c.id, body: c.body, seq: c.seq })),
      })),
    pulls: [...repo.pulls.values()]
      .sort((a, b) => a.number - b.number)
      .map((p) => ({
        number: p.number,
        author: p.author,
        title: p.title,
        body: p.body,
        state: p.state,
        labels: [...p.labels],
        draft: p.draft,
        merged: p.merged,
        mergeSha: p.mergeSha,
        headRef: p.headRef,
        baseRef: p.baseRef,
        headSha: p.headSha,
        baseSha: p.baseSha,
        seq: p.seq,
        updatedSeq: p.updatedSeq,
      })),
    checkRuns: [...repo.checkRuns.entries()]
      .sort(([a], [b]) => cmpStr(a, b))
      .map(([, c]) => ({
        id: c.id,
        name: c.name,
        headSha: c.headSha,
        status: c.status,
        conclusion: c.conclusion,
        startedAt: c.startedAt,
        completedAt: c.completedAt,
        seq: c.seq,
      })),
    reviews: [...repo.reviews.values()]
      .sort((a, b) => a.id - b.id)
      .map((rv) => ({
        id: rv.id,
        pullNumber: rv.pullNumber,
        author: rv.author,
        actor: rv.actor,
        state: rv.state,
        body: rv.body,
        commitId: rv.commitId,
        submittedAt: rv.submittedAt,
        dismissalMessage: rv.dismissalMessage,
        seq: rv.seq,
      })),
    reviewComments: [...repo.reviewComments.values()]
      .sort((a, b) => a.id - b.id)
      .map((rc) => ({
        id: rc.id,
        pullNumber: rc.pullNumber,
        reviewId: rc.reviewId,
        author: rc.author,
        body: rc.body,
        path: rc.path,
        line: rc.line,
        position: rc.position,
        side: rc.side,
        commitId: rc.commitId,
        inReplyToId: rc.inReplyToId,
        createdAt: rc.createdAt,
        seq: rc.seq,
      })),
    branchProtections: [...repo.branchProtections.values()]
      .sort((a, b) => cmpStr(a.branch, b.branch))
      .map((bp) => ({
        branch: bp.branch,
        requiredStatusChecks: bp.requiredStatusChecks === null ? null : {
          strict: bp.requiredStatusChecks.strict,
          contexts: [...bp.requiredStatusChecks.contexts],
        },
        requiredPullRequestReviews: bp.requiredPullRequestReviews === null ? null : {
          requiredApprovingReviewCount: bp.requiredPullRequestReviews.requiredApprovingReviewCount,
          dismissStaleReviews: bp.requiredPullRequestReviews.dismissStaleReviews,
        },
        enforceAdmins: bp.enforceAdmins,
        allowForcePushes: bp.allowForcePushes,
        allowDeletions: bp.allowDeletions,
      })),
  }));

  return {
    version: 3,
    viewerLogin: store.viewerLogin,
    counters: store.getCounters(),
    repos,
    events: store.events.map((e) => ({
      seq: e.seq,
      timestamp: e.timestamp,
      type: e.type,
      action: e.action,
      repo: e.repo,
      payload: e.payload,
    })),
    trace: store.trace.map((t) => ({
      seq: t.seq,
      timestamp: t.timestamp,
      op: t.op,
      surface: t.surface,
      actor: t.actor,
      repo: t.repo,
      number: t.number,
      branch: t.branch,
      head_sha: t.head_sha,
      status: t.status,
      origin: t.origin,
      details: t.details,
    })),
    scenarios: store.scenarios.map((s) => ({
      id: s.id,
      scenario: s.scenario,
      after: s.after,
      match: s.match,
      action: s.action,
      matchCount: s.matchCount,
      firedCount: s.firedCount,
      maxFires: s.maxFires,
    })),
    actors: store.actors.map((a) => ({
      id: a.id,
      name: a.name,
      when: a.when,
      match: a.match,
      action: a.action,
      maxFires: a.maxFires,
      triggeredByActors: a.triggeredByActors,
      matchCount: a.matchCount,
      firedCount: a.firedCount,
    })),
    traceEnabled: store.traceEnabled,
    ...(store.traceIncompleteReason !== null ? { traceIncompleteReason: store.traceIncompleteReason } : {}),
  };
}

/** Serialize the canonical snapshot without copying its base64 strings into a
 * second, world-sized JSON string. All parts describe the same store state. */
export function exportSnapshotParts(store: Store): string[] {
  const snapshot = exportSnapshot(store);
  const parts: string[] = ['{'];
  for (const [key, value] of Object.entries(snapshot)) {
    if (parts.length > 1) parts.push(',');
    parts.push(`${JSON.stringify(key)}:`);
    if (key !== 'repos') {
      parts.push(JSON.stringify(value));
      continue;
    }
    parts.push('[');
    for (const [i, repo] of snapshot.repos.entries()) {
      parts.push(i === 0 ? '{' : ',{');
      for (const [j, [field, data]] of Object.entries(repo).entries()) {
        if (j > 0) parts.push(',');
        parts.push(`${JSON.stringify(field)}:`);
        if (field !== 'objects') {
          parts.push(JSON.stringify(data));
          continue;
        }
        parts.push('[');
        for (const [k, obj] of repo.objects.entries()) {
          // Base64 needs no JSON escaping, so write the original string as-is.
          parts.push(`${k === 0 ? '' : ','}{"sha":${JSON.stringify(obj.sha)},"type":${JSON.stringify(obj.type)},"data":"`, obj.data, '"}');
        }
        parts.push(']');
      }
      parts.push('}');
    }
    parts.push(']');
  }
  parts.push('}\n');
  return parts;
}

export function parseSnapshot(raw: Record<string, unknown>): ParsedSnapshot | string {
  if (raw.version !== 1 && raw.version !== 2 && raw.version !== 3) {
    return `unsupported snapshot version: ${String(raw.version)} (expected 1, 2, or 3)`;
  }
  const version = raw.version;
  const rootAllowed = version === 3
    ? ['version', 'viewerLogin', 'counters', 'repos', 'events', 'trace', 'scenarios', 'actors', 'traceEnabled', 'traceIncompleteReason']
    : (version === 2
      ? ['version', 'viewerLogin', 'counters', 'repos', 'events']
      : ['version', 'viewerLogin', 'counters', 'repos']);
  const rootErr = checkKeys(raw, rootAllowed, 'snapshot');
  if (rootErr !== null) return rootErr;
  if (raw.viewerLogin !== null && typeof raw.viewerLogin !== 'string') return 'snapshot.viewerLogin must be a string or null';
  if (!isRecord(raw.counters)) return 'snapshot.counters must be an object';
  const counterAllowed = version === 3
    ? ['repoIdSeq', 'commentIdSeq', 'tickSeq', 'eventSeq', 'traceSeq', 'scenarioTriggerSeq', 'actorRuleSeq']
    : (version === 2 ? ['repoIdSeq', 'tickSeq', 'eventSeq'] : ['repoIdSeq', 'tickSeq']);
  const cErr = checkKeys(raw.counters, counterAllowed, 'snapshot.counters');
  if (cErr !== null) return cErr;
  if (!isNonNegInt(raw.counters.repoIdSeq)) return 'snapshot.counters.repoIdSeq must be a non-negative integer';
  const commentIdSeq = raw.counters.commentIdSeq;
  if (commentIdSeq !== undefined && (!isNonNegInt(commentIdSeq) || !Number.isSafeInteger(commentIdSeq))) {
    return 'snapshot.counters.commentIdSeq must be a non-negative safe integer';
  }
  if (!isNonNegInt(raw.counters.tickSeq)) return 'snapshot.counters.tickSeq must be a non-negative integer';
  const eventSeq = version >= 2 ? raw.counters.eventSeq : 0;
  if (!isNonNegInt(eventSeq)) return 'snapshot.counters.eventSeq must be a non-negative integer';
  const traceSeq = version === 3 ? raw.counters.traceSeq : 0;
  if (!isNonNegInt(traceSeq)) return 'snapshot.counters.traceSeq must be a non-negative integer';
  const scenarioTriggerSeq = version === 3 ? raw.counters.scenarioTriggerSeq : 0;
  if (!isNonNegInt(scenarioTriggerSeq)) return 'snapshot.counters.scenarioTriggerSeq must be a non-negative integer';
  const actorRuleSeq = version === 3 && raw.counters.actorRuleSeq !== undefined ? raw.counters.actorRuleSeq : 0;
  if (!isNonNegInt(actorRuleSeq)) return 'snapshot.counters.actorRuleSeq must be a non-negative integer';
  if (!Array.isArray(raw.repos)) return 'snapshot.repos must be an array';

  const repos: RepoRec[] = [];
  const seenNames = new Set<string>();
  const seenIds = new Set<number>();
  const seenCommentIds = new Set<number>();
  let maxCommentId = 0;

  for (let i = 0; i < raw.repos.length; i += 1) {
    const r = raw.repos[i];
    const label = `snapshot.repos[${i}]`;
    if (!isRecord(r)) return `${label} must be an object`;
    const rErr = checkKeys(r, [
      'id', 'name', 'description', 'isPrivate', 'defaultBranch', 'seq', 'nextNumber', 'nextCheckRunId',
      'nextReviewId', 'nextReviewCommentId',
      'objects', 'refs', 'labels', 'issues', 'pulls', 'checkRuns', 'reviews', 'reviewComments', 'branchProtections',
    ], label);
    if (rErr !== null) return rErr;

    if (!isNonNegInt(r.id)) return `${label}.id must be a non-negative integer`;
    if (typeof r.name !== 'string' || r.name === '') return `${label}.name must be a non-empty string`;
    if (seenNames.has(r.name)) return `duplicate repository name "${r.name}"`;
    if (seenIds.has(r.id)) return `duplicate repository id ${r.id}`;
    seenNames.add(r.name);
    seenIds.add(r.id);

    if (typeof r.description !== 'string') return `${label}.description must be a string`;
    if (typeof r.isPrivate !== 'boolean') return `${label}.isPrivate must be a boolean`;
    if (typeof r.defaultBranch !== 'string' || r.defaultBranch === '') return `${label}.defaultBranch must be a non-empty string`;
    if (!isNonNegInt(r.seq)) return `${label}.seq must be a non-negative integer`;
    if (!isNonNegInt(r.nextNumber) || r.nextNumber < 1) return `${label}.nextNumber must be a positive integer`;
    if (!isNonNegInt(r.nextCheckRunId) || r.nextCheckRunId < 1) return `${label}.nextCheckRunId must be a positive integer`;
    const nextReviewId = r.nextReviewId === undefined ? 1 : r.nextReviewId;
    if (!isNonNegInt(nextReviewId) || nextReviewId < 1) return `${label}.nextReviewId must be a positive integer`;
    const nextReviewCommentId = r.nextReviewCommentId === undefined ? 1 : r.nextReviewCommentId;
    if (!isNonNegInt(nextReviewCommentId) || nextReviewCommentId < 1) return `${label}.nextReviewCommentId must be a positive integer`;

    if (!Array.isArray(r.objects)) return `${label}.objects must be an array`;
    const objects = new Map<string, GitObject>();
    for (let j = 0; j < r.objects.length; j += 1) {
      const o = r.objects[j];
      const oLabel = `${label}.objects[${j}]`;
      if (!isRecord(o)) return `${oLabel} must be an object`;
      const oErr = checkKeys(o, ['sha', 'type', 'data'], oLabel);
      if (oErr !== null) return oErr;
      if (typeof o.sha !== 'string' || !/^[0-9a-f]{40}$/.test(o.sha)) return `${oLabel}.sha must be a 40-char hex sha`;
      if (typeof o.type !== 'string' || !OBJECT_TYPES.has(o.type)) return `${oLabel}.type must be blob, tree, commit, or tag`;
      const decoded = decodeBase64Strict(o.data, `${oLabel}.data`);
      if (typeof decoded === 'string') return decoded;
      if (o.type === 'tree') {
        const error = treePathError(decoded);
        if (error !== null) return `${oLabel}: ${error}`;
      }
      objects.set(o.sha, { type: o.type as GitObject['type'], data: decoded });
    }

    if (!Array.isArray(r.refs)) return `${label}.refs must be an array`;
    const refs = new Map<string, string>();
    for (let j = 0; j < r.refs.length; j += 1) {
      const rf = r.refs[j];
      const rfLabel = `${label}.refs[${j}]`;
      if (!isRecord(rf)) return `${rfLabel} must be an object`;
      const rfErr = checkKeys(rf, ['name', 'sha'], rfLabel);
      if (rfErr !== null) return rfErr;
      if (typeof rf.name !== 'string' || rf.name === '') return `${rfLabel}.name must be a non-empty string`;
      if (typeof rf.sha !== 'string' || !/^[0-9a-f]{40}$/.test(rf.sha)) return `${rfLabel}.sha must be a 40-char hex sha`;
      if (!objects.has(rf.sha)) return `${rfLabel}.sha references missing object ${rf.sha}`;
      refs.set(rf.name, rf.sha);
    }

    if (!Array.isArray(r.labels)) return `${label}.labels must be an array`;
    const labels = new Map<string, LabelRec>();
    for (let j = 0; j < r.labels.length; j += 1) {
      const l = r.labels[j];
      const lLabel = `${label}.labels[${j}]`;
      if (!isRecord(l)) return `${lLabel} must be an object`;
      const lErr = checkKeys(l, ['name', 'color', 'description'], lLabel);
      if (lErr !== null) return lErr;
      if (typeof l.name !== 'string' || l.name === '') return `${lLabel}.name must be a non-empty string`;
      if (typeof l.color !== 'string') return `${lLabel}.color must be a string`;
      if (typeof l.description !== 'string') return `${lLabel}.description must be a string`;
      labels.set(l.name, { name: l.name, color: l.color, description: l.description });
    }

    if (!Array.isArray(r.issues)) return `${label}.issues must be an array`;
    const issues = new Map<number, IssueRec>();
    for (let j = 0; j < r.issues.length; j += 1) {
      const iss = r.issues[j];
      const iLabel = `${label}.issues[${j}]`;
      if (!isRecord(iss)) return `${iLabel} must be an object`;
      const iErr = checkKeys(iss, ['number', 'title', 'body', 'state', 'labels', 'seq', 'updatedSeq', 'isPull', 'comments'], iLabel);
      if (iErr !== null) return iErr;
      if (!isNonNegInt(iss.number) || iss.number < 1) return `${iLabel}.number must be a positive integer`;
      if (typeof iss.title !== 'string') return `${iLabel}.title must be a string`;
      if (typeof iss.body !== 'string') return `${iLabel}.body must be a string`;
      if (typeof iss.state !== 'string' || !ISSUE_STATES.has(iss.state)) return `${iLabel}.state must be open or closed`;
      if (!Array.isArray(iss.labels) || !iss.labels.every((x) => typeof x === 'string')) return `${iLabel}.labels must be a string array`;
      if (!isNonNegInt(iss.seq)) return `${iLabel}.seq must be a non-negative integer`;
      if (iss.updatedSeq !== undefined && !isNonNegInt(iss.updatedSeq)) return `${iLabel}.updatedSeq must be a non-negative integer`;
      if (typeof iss.isPull !== 'boolean') return `${iLabel}.isPull must be a boolean`;
      if (!Array.isArray(iss.comments)) return `${iLabel}.comments must be an array`;
      const comments: IssueCommentRec[] = [];
      for (let k = 0; k < iss.comments.length; k += 1) {
        const cm = iss.comments[k];
        const cmLabel = `${iLabel}.comments[${k}]`;
        if (!isRecord(cm)) return `${cmLabel} must be an object`;
        const cmErr = checkKeys(cm, ['id', 'body', 'seq'], cmLabel);
        if (cmErr !== null) return cmErr;
        if (!isNonNegInt(cm.id) || !Number.isSafeInteger(cm.id)) return `${cmLabel}.id must be a non-negative safe integer`;
        if (seenCommentIds.has(cm.id)) return `duplicate issue comment id ${cm.id} at ${cmLabel}`;
        seenCommentIds.add(cm.id);
        maxCommentId = Math.max(maxCommentId, cm.id);
        if (typeof cm.body !== 'string') return `${cmLabel}.body must be a string`;
        if (!isNonNegInt(cm.seq)) return `${cmLabel}.seq must be a non-negative integer`;
        comments.push({ id: cm.id, body: cm.body, seq: cm.seq });
      }
      issues.set(iss.number, {
        number: iss.number,
        title: iss.title,
        body: iss.body,
        state: iss.state as 'open' | 'closed',
        labels: [...iss.labels],
        seq: iss.seq,
        updatedSeq: iss.updatedSeq ?? iss.seq,
        isPull: iss.isPull,
        comments,
      });
    }

    if (!Array.isArray(r.pulls)) return `${label}.pulls must be an array`;
    const pulls = new Map<number, PullRec>();
    for (let j = 0; j < r.pulls.length; j += 1) {
      const p = r.pulls[j];
      const pLabel = `${label}.pulls[${j}]`;
      if (!isRecord(p)) return `${pLabel} must be an object`;
      const pErr = checkKeys(p, ['number', 'author', 'title', 'body', 'state', 'labels', 'draft', 'merged', 'mergeSha', 'headRef', 'baseRef', 'headSha', 'baseSha', 'seq', 'updatedSeq'], pLabel);
      if (pErr !== null) return pErr;
      if (!isNonNegInt(p.number) || p.number < 1) return `${pLabel}.number must be a positive integer`;
      if (p.author !== undefined && (typeof p.author !== 'string' || p.author === '')) return `${pLabel}.author must be a non-empty string`;
      if (typeof p.title !== 'string') return `${pLabel}.title must be a string`;
      if (typeof p.body !== 'string') return `${pLabel}.body must be a string`;
      if (typeof p.state !== 'string' || !ISSUE_STATES.has(p.state)) return `${pLabel}.state must be open or closed`;
      if (p.labels !== undefined && (!Array.isArray(p.labels) || !p.labels.every((x) => typeof x === 'string'))) {
        return `${pLabel}.labels must be a string array`;
      }
      if (p.draft !== undefined && typeof p.draft !== 'boolean') return `${pLabel}.draft must be a boolean`;
      if (typeof p.merged !== 'boolean') return `${pLabel}.merged must be a boolean`;
      if (p.mergeSha !== null && typeof p.mergeSha !== 'string') return `${pLabel}.mergeSha must be a string or null`;
      if (typeof p.headRef !== 'string' || typeof p.baseRef !== 'string') return `${pLabel}.headRef and baseRef must be strings`;
      if (typeof p.headSha !== 'string' || typeof p.baseSha !== 'string') return `${pLabel}.headSha and baseSha must be strings`;
      if (!isNonNegInt(p.seq)) return `${pLabel}.seq must be a non-negative integer`;
      if (p.updatedSeq !== undefined && !isNonNegInt(p.updatedSeq)) return `${pLabel}.updatedSeq must be a non-negative integer`;
      pulls.set(p.number, {
        number: p.number,
        author: p.author ?? raw.viewerLogin ?? 'viewer',
        title: p.title,
        body: p.body,
        state: p.state as 'open' | 'closed',
        labels: p.labels !== undefined ? [...p.labels] : [...(issues.get(p.number)?.labels ?? [])],
        draft: p.draft === true,
        merged: p.merged,
        mergeSha: p.mergeSha,
        headRef: p.headRef,
        baseRef: p.baseRef,
        headSha: p.headSha,
        baseSha: p.baseSha,
        seq: p.seq,
        updatedSeq: p.updatedSeq ?? p.seq,
      });
    }

    if (!Array.isArray(r.checkRuns)) return `${label}.checkRuns must be an array`;
    const checkRuns = new Map<string, CheckRunRec>();
    for (let j = 0; j < r.checkRuns.length; j += 1) {
      const cr = r.checkRuns[j];
      const crLabel = `${label}.checkRuns[${j}]`;
      if (!isRecord(cr)) return `${crLabel} must be an object`;
      const crErr = checkKeys(cr, ['id', 'name', 'headSha', 'status', 'conclusion', 'startedAt', 'completedAt', 'seq'], crLabel);
      if (crErr !== null) return crErr;
      if (!isNonNegInt(cr.id) || cr.id < 1) return `${crLabel}.id must be a positive integer`;
      if (typeof cr.name !== 'string' || cr.name === '') return `${crLabel}.name must be a non-empty string`;
      if (typeof cr.headSha !== 'string' || cr.headSha === '') return `${crLabel}.headSha must be a non-empty string`;
      if (typeof cr.status !== 'string' || !CHECK_STATUSES.has(cr.status)) return `${crLabel}.status is invalid`;
      if (cr.conclusion !== null && (typeof cr.conclusion !== 'string' || !CHECK_CONCLUSIONS.has(cr.conclusion))) {
        return `${crLabel}.conclusion is invalid`;
      }
      if (typeof cr.startedAt !== 'string') return `${crLabel}.startedAt must be a string`;
      if (cr.completedAt !== null && typeof cr.completedAt !== 'string') return `${crLabel}.completedAt must be a string or null`;
      if (!isNonNegInt(cr.seq)) return `${crLabel}.seq must be a non-negative integer`;
      checkRuns.set(`${cr.headSha}\n${cr.name}`, {
        id: cr.id,
        name: cr.name,
        headSha: cr.headSha,
        status: cr.status as CheckStatus,
        conclusion: cr.conclusion as CheckConclusion | null,
        startedAt: cr.startedAt,
        completedAt: cr.completedAt,
        seq: cr.seq,
      });
    }

    const reviews = new Map<number, PullReviewRec>();
    if (r.reviews !== undefined) {
      if (!Array.isArray(r.reviews)) return `${label}.reviews must be an array`;
      for (let j = 0; j < r.reviews.length; j += 1) {
        const rv = r.reviews[j];
        const rvLabel = `${label}.reviews[${j}]`;
        if (!isRecord(rv)) return `${rvLabel} must be an object`;
        const rvErr = checkKeys(rv, ['id', 'pullNumber', 'author', 'actor', 'state', 'body', 'commitId', 'submittedAt', 'dismissalMessage', 'seq'], rvLabel);
        if (rvErr !== null) return rvErr;
        if (!isNonNegInt(rv.id) || rv.id < 1) return `${rvLabel}.id must be a positive integer`;
        if (!isNonNegInt(rv.pullNumber) || rv.pullNumber < 1) return `${rvLabel}.pullNumber must be a positive integer`;
        if (typeof rv.author !== 'string' || rv.author === '') return `${rvLabel}.author must be a non-empty string`;
        if (rv.actor !== undefined && rv.actor !== null && !isValidTraceActor(rv.actor)) return `${rvLabel}.actor is invalid`;
        if (typeof rv.state !== 'string' || !REVIEW_STATES.has(rv.state)) return `${rvLabel}.state is invalid`;
        if (typeof rv.body !== 'string') return `${rvLabel}.body must be a string`;
        if (typeof rv.commitId !== 'string') return `${rvLabel}.commitId must be a string`;
        if (typeof rv.submittedAt !== 'string') return `${rvLabel}.submittedAt must be a string`;
        if (rv.dismissalMessage !== null && typeof rv.dismissalMessage !== 'string') return `${rvLabel}.dismissalMessage must be a string or null`;
        if (!isNonNegInt(rv.seq)) return `${rvLabel}.seq must be a non-negative integer`;
        reviews.set(rv.id, {
          id: rv.id,
          pullNumber: rv.pullNumber,
          author: rv.author,
          actor: rv.actor ?? null,
          state: rv.state as ReviewState,
          body: rv.body,
          commitId: rv.commitId,
          submittedAt: rv.submittedAt,
          dismissalMessage: rv.dismissalMessage,
          seq: rv.seq,
        });
      }
    }

    const reviewComments = new Map<number, PullReviewCommentRec>();
    if (r.reviewComments !== undefined) {
      if (!Array.isArray(r.reviewComments)) return `${label}.reviewComments must be an array`;
      for (let j = 0; j < r.reviewComments.length; j += 1) {
        const rc = r.reviewComments[j];
        const rcLabel = `${label}.reviewComments[${j}]`;
        if (!isRecord(rc)) return `${rcLabel} must be an object`;
        const rcErr = checkKeys(rc, ['id', 'pullNumber', 'reviewId', 'author', 'body', 'path', 'line', 'position', 'side', 'commitId', 'inReplyToId', 'createdAt', 'seq'], rcLabel);
        if (rcErr !== null) return rcErr;
        if (!isNonNegInt(rc.id) || rc.id < 1) return `${rcLabel}.id must be a positive integer`;
        if (!isNonNegInt(rc.pullNumber) || rc.pullNumber < 1) return `${rcLabel}.pullNumber must be a positive integer`;
        if (rc.reviewId !== null && (!isNonNegInt(rc.reviewId) || rc.reviewId < 1)) return `${rcLabel}.reviewId must be a positive integer or null`;
        if (typeof rc.author !== 'string' || rc.author === '') return `${rcLabel}.author must be a non-empty string`;
        if (typeof rc.body !== 'string') return `${rcLabel}.body must be a string`;
        if (typeof rc.path !== 'string' || rc.path === '') return `${rcLabel}.path must be a non-empty string`;
        if (rc.line !== null && (!isNonNegInt(rc.line) || rc.line < 1)) return `${rcLabel}.line must be a positive integer or null`;
        if (rc.position !== null && (!isNonNegInt(rc.position) || rc.position < 1)) return `${rcLabel}.position must be a positive integer or null`;
        if (typeof rc.side !== 'string' || !REVIEW_SIDES.has(rc.side)) return `${rcLabel}.side must be LEFT or RIGHT`;
        if (typeof rc.commitId !== 'string') return `${rcLabel}.commitId must be a string`;
        if (rc.inReplyToId !== null && (!isNonNegInt(rc.inReplyToId) || rc.inReplyToId < 1)) return `${rcLabel}.inReplyToId must be a positive integer or null`;
        if (typeof rc.createdAt !== 'string') return `${rcLabel}.createdAt must be a string`;
        if (!isNonNegInt(rc.seq)) return `${rcLabel}.seq must be a non-negative integer`;
        reviewComments.set(rc.id, {
          id: rc.id,
          pullNumber: rc.pullNumber,
          reviewId: rc.reviewId,
          author: rc.author,
          body: rc.body,
          path: rc.path,
          line: rc.line,
          position: rc.position,
          side: rc.side as ReviewCommentSide,
          commitId: rc.commitId,
          inReplyToId: rc.inReplyToId,
          createdAt: rc.createdAt,
          seq: rc.seq,
        });
      }
    }

    const branchProtections = new Map<string, BranchProtectionRec>();
    if (r.branchProtections !== undefined) {
      if (!Array.isArray(r.branchProtections)) return `${label}.branchProtections must be an array`;
      for (let j = 0; j < r.branchProtections.length; j += 1) {
        const bp = r.branchProtections[j];
        const bpLabel = `${label}.branchProtections[${j}]`;
        if (!isRecord(bp)) return `${bpLabel} must be an object`;
        const bpErr = checkKeys(bp, ['branch', 'requiredStatusChecks', 'requiredPullRequestReviews', 'enforceAdmins', 'allowForcePushes', 'allowDeletions'], bpLabel);
        if (bpErr !== null) return bpErr;
        if (typeof bp.branch !== 'string' || bp.branch === '') return `${bpLabel}.branch must be a non-empty string`;
        let requiredStatusChecks: BranchProtectionRec['requiredStatusChecks'] = null;
        if (bp.requiredStatusChecks !== null) {
          if (!isRecord(bp.requiredStatusChecks)) return `${bpLabel}.requiredStatusChecks must be an object or null`;
          const scErr = checkKeys(bp.requiredStatusChecks, ['strict', 'contexts'], `${bpLabel}.requiredStatusChecks`);
          if (scErr !== null) return scErr;
          if (typeof bp.requiredStatusChecks.strict !== 'boolean') return `${bpLabel}.requiredStatusChecks.strict must be a boolean`;
          if (!Array.isArray(bp.requiredStatusChecks.contexts) || !bp.requiredStatusChecks.contexts.every((c) => typeof c === 'string' && c !== '')) {
            return `${bpLabel}.requiredStatusChecks.contexts must be a non-empty string array`;
          }
          requiredStatusChecks = { strict: bp.requiredStatusChecks.strict, contexts: [...bp.requiredStatusChecks.contexts] };
        }
        let requiredPullRequestReviews: BranchProtectionRec['requiredPullRequestReviews'] = null;
        if (bp.requiredPullRequestReviews !== null) {
          if (!isRecord(bp.requiredPullRequestReviews)) return `${bpLabel}.requiredPullRequestReviews must be an object or null`;
          const prErr = checkKeys(bp.requiredPullRequestReviews, ['requiredApprovingReviewCount', 'dismissStaleReviews'], `${bpLabel}.requiredPullRequestReviews`);
          if (prErr !== null) return prErr;
          if (!isNonNegInt(bp.requiredPullRequestReviews.requiredApprovingReviewCount) || bp.requiredPullRequestReviews.requiredApprovingReviewCount > 6) {
            return `${bpLabel}.requiredPullRequestReviews.requiredApprovingReviewCount must be an integer 0..6`;
          }
          if (typeof bp.requiredPullRequestReviews.dismissStaleReviews !== 'boolean') {
            return `${bpLabel}.requiredPullRequestReviews.dismissStaleReviews must be a boolean`;
          }
          requiredPullRequestReviews = {
            requiredApprovingReviewCount: bp.requiredPullRequestReviews.requiredApprovingReviewCount,
            dismissStaleReviews: bp.requiredPullRequestReviews.dismissStaleReviews,
          };
        }
        if (typeof bp.enforceAdmins !== 'boolean') return `${bpLabel}.enforceAdmins must be a boolean`;
        if (typeof bp.allowForcePushes !== 'boolean') return `${bpLabel}.allowForcePushes must be a boolean`;
        if (typeof bp.allowDeletions !== 'boolean') return `${bpLabel}.allowDeletions must be a boolean`;
        branchProtections.set(bp.branch, {
          branch: bp.branch,
          requiredStatusChecks,
          requiredPullRequestReviews,
          enforceAdmins: bp.enforceAdmins,
          allowForcePushes: bp.allowForcePushes,
          allowDeletions: bp.allowDeletions,
        });
      }
    }

    repos.push({
      id: r.id,
      name: r.name,
      description: r.description,
      isPrivate: r.isPrivate,
      defaultBranch: r.defaultBranch,
      seq: r.seq,
      objects,
      refs,
      labels,
      issues,
      pulls,
      nextNumber: r.nextNumber,
      checkRuns,
      nextCheckRunId: r.nextCheckRunId,
      reviews,
      nextReviewId,
      reviewComments,
      nextReviewCommentId,
      branchProtections,
    });
  }

  const events: ForgeEvent[] = [];
  if (version >= 2) {
    if (!Array.isArray(raw.events)) return 'snapshot.events must be an array';
    for (let i = 0; i < raw.events.length; i += 1) {
      const ev = raw.events[i];
      const evLabel = `snapshot.events[${i}]`;
      if (!isRecord(ev)) return `${evLabel} must be an object`;
      const evErr = checkKeys(ev, ['seq', 'timestamp', 'type', 'action', 'repo', 'payload'], evLabel);
      if (evErr !== null) return evErr;
      if (!isNonNegInt(ev.seq) || ev.seq < 1) return `${evLabel}.seq must be a positive integer`;
      if (typeof ev.timestamp !== 'string') return `${evLabel}.timestamp must be a string`;
      if (typeof ev.type !== 'string' || !EVENT_TYPES.has(ev.type)) return `${evLabel}.type is invalid`;
      if (typeof ev.action !== 'string' || ev.action === '') return `${evLabel}.action must be a non-empty string`;
      if (typeof ev.repo !== 'string' || ev.repo === '') return `${evLabel}.repo must be a non-empty string`;
      if (!isRecord(ev.payload)) return `${evLabel}.payload must be an object`;
      events.push({
        seq: ev.seq,
        timestamp: ev.timestamp,
        type: ev.type as EventType,
        action: ev.action,
        repo: ev.repo,
        payload: ev.payload,
      });
    }
  }

  const trace: TraceEntry[] = [];
  if (version === 3) {
    if (!Array.isArray(raw.trace)) return 'snapshot.trace must be an array';
    for (let i = 0; i < raw.trace.length; i += 1) {
      const tr = raw.trace[i];
      const tLabel = `snapshot.trace[${i}]`;
      if (!isRecord(tr)) return `${tLabel} must be an object`;
      const tErr = checkKeys(tr, ['seq', 'timestamp', 'op', 'surface', 'actor', 'repo', 'number', 'branch', 'head_sha', 'status', 'origin', 'details'], tLabel);
      if (tErr !== null) return tErr;
      if (!isNonNegInt(tr.seq) || tr.seq < 1) return `${tLabel}.seq must be a positive integer`;
      if (typeof tr.timestamp !== 'string') return `${tLabel}.timestamp must be a string`;
      if (typeof tr.op !== 'string' || tr.op === '') return `${tLabel}.op must be a non-empty string`;
      if (typeof tr.surface !== 'string' || !TRACE_SURFACES.has(tr.surface)) return `${tLabel}.surface is invalid`;
      if (!isValidTraceActor(tr.actor)) return `${tLabel}.actor is invalid`;
      if (tr.repo !== null && (typeof tr.repo !== 'string' || tr.repo === '')) return `${tLabel}.repo must be a non-empty string or null`;
      if (tr.number !== null && (!isNonNegInt(tr.number) || tr.number < 1)) return `${tLabel}.number must be a positive integer or null`;
      if (tr.branch !== null && typeof tr.branch !== 'string') return `${tLabel}.branch must be a string or null`;
      if (tr.head_sha !== null && typeof tr.head_sha !== 'string') return `${tLabel}.head_sha must be a string or null`;
      if (typeof tr.status !== 'number' && typeof tr.status !== 'string') return `${tLabel}.status must be a number or string`;
      if (tr.origin !== null && (typeof tr.origin !== 'string' || !MUTATION_ORIGINS.has(tr.origin))) return `${tLabel}.origin is invalid`;
      if (!isRecord(tr.details)) return `${tLabel}.details must be an object`;
      trace.push({
        seq: tr.seq,
        timestamp: tr.timestamp,
        op: tr.op,
        surface: tr.surface as TraceSurface,
        actor: tr.actor as TraceActor,
        repo: tr.repo,
        number: tr.number,
        branch: tr.branch,
        head_sha: tr.head_sha,
        status: tr.status,
        origin: tr.origin as MutationOrigin,
        details: tr.details,
      });
    }
  }

  const scenarios: ScenarioTriggerRec[] = [];
  if (version === 3) {
    if (!Array.isArray(raw.scenarios)) return 'snapshot.scenarios must be an array';
    for (let i = 0; i < raw.scenarios.length; i += 1) {
      const sc = raw.scenarios[i];
      const sLabel = `snapshot.scenarios[${i}]`;
      if (!isRecord(sc)) return `${sLabel} must be an object`;
      const sErr = checkKeys(sc, ['id', 'scenario', 'after', 'match', 'action', 'matchCount', 'firedCount', 'maxFires'], sLabel);
      if (sErr !== null) return sErr;
      if (!isNonNegInt(sc.id) || sc.id < 1) return `${sLabel}.id must be a positive integer`;
      if (typeof sc.scenario !== 'string' || sc.scenario === '') return `${sLabel}.scenario must be a non-empty string`;
      if (typeof sc.after !== 'string' || sc.after === '') return `${sLabel}.after must be a non-empty string`;
      const match = parseScenarioMatch(sc.match, `${sLabel}.match`);
      if (typeof match === 'string') return match;
      const action = parseScenarioAction(sc.action, `${sLabel}.action`);
      if (typeof action === 'string') return action;
      if (!isNonNegInt(sc.matchCount)) return `${sLabel}.matchCount must be a non-negative integer`;
      if (!isNonNegInt(sc.firedCount)) return `${sLabel}.firedCount must be a non-negative integer`;
      if (!isNonNegInt(sc.maxFires) || sc.maxFires < 1) return `${sLabel}.maxFires must be a positive integer`;
      scenarios.push({
        id: sc.id,
        scenario: sc.scenario,
        after: sc.after,
        match: match as ScenarioMatchSpec,
        action: action as ScenarioActionSpec,
        matchCount: sc.matchCount,
        firedCount: sc.firedCount,
        maxFires: sc.maxFires,
      });
    }
  }

  const actors: ActorRuleRec[] = [];
  if (version === 3 && raw.actors !== undefined) {
    if (!Array.isArray(raw.actors)) return 'snapshot.actors must be an array';
    for (let i = 0; i < raw.actors.length; i += 1) {
      const ar = raw.actors[i];
      const aLabel = `snapshot.actors[${i}]`;
      if (!isRecord(ar)) return `${aLabel} must be an object`;
      const aErr = checkKeys(ar, ['id', 'name', 'when', 'match', 'action', 'maxFires', 'triggeredByActors', 'matchCount', 'firedCount'], aLabel);
      if (aErr !== null) return aErr;
      if (!isNonNegInt(ar.id) || ar.id < 1) return `${aLabel}.id must be a positive integer`;
      if (!isValidActorName(ar.name)) return `${aLabel}.name must match [A-Za-z0-9._-]+`;
      if (typeof ar.when !== 'string' || ar.when === '') return `${aLabel}.when must be a non-empty string`;
      const match = parseActorMatch(ar.match, `${aLabel}.match`);
      if (typeof match === 'string') return match;
      const action = parseActorAction(ar.action, `${aLabel}.action`);
      if (typeof action === 'string') return action;
      if (!isNonNegInt(ar.maxFires) || ar.maxFires < 1) return `${aLabel}.maxFires must be a positive integer`;
      if (typeof ar.triggeredByActors !== 'boolean') return `${aLabel}.triggeredByActors must be a boolean`;
      if (!isNonNegInt(ar.matchCount)) return `${aLabel}.matchCount must be a non-negative integer`;
      if (!isNonNegInt(ar.firedCount)) return `${aLabel}.firedCount must be a non-negative integer`;
      actors.push({
        id: ar.id,
        name: ar.name,
        when: ar.when,
        match: match as ActorMatchSpec,
        action: action as ActorActionSpec,
        maxFires: ar.maxFires,
        triggeredByActors: ar.triggeredByActors,
        matchCount: ar.matchCount,
        firedCount: ar.firedCount,
      });
    }
  }

  let traceEnabled: boolean | undefined;
  let traceIncompleteReason: string | null | undefined;
  if (version === 3) {
    if (raw.traceEnabled !== undefined) {
      if (typeof raw.traceEnabled !== 'boolean') return 'snapshot.traceEnabled must be a boolean';
      traceEnabled = raw.traceEnabled;
    }
    if (raw.traceIncompleteReason !== undefined) {
      if (raw.traceIncompleteReason !== null && (typeof raw.traceIncompleteReason !== 'string' || raw.traceIncompleteReason === '')) {
        return 'snapshot.traceIncompleteReason must be a non-empty string or null';
      }
      traceIncompleteReason = raw.traceIncompleteReason;
    }
  }

  // Older snapshots recorded reviewer provenance in the operation trace only.
  const reposByName = new Map(repos.map((repo) => [repo.name, repo]));
  for (const entry of trace) {
    if (entry.op !== 'review.submitted' || entry.status !== 200 || entry.repo === null) continue;
    const repo = reposByName.get(entry.repo.split('/').pop() ?? '');
    const id = entry.details.id;
    const review = typeof id === 'number' ? repo?.reviews.get(id) : undefined;
    if (review?.actor === null && review.pullNumber === entry.number && review.author === entry.details.author) {
      review.actor = entry.actor;
    }
  }

  // Older snapshots have no global comment counter. Preserve their IDs and
  // continue allocating above the largest imported ID.
  if (commentIdSeq !== undefined && commentIdSeq < maxCommentId) {
    return 'snapshot.counters.commentIdSeq must be at least the largest issue comment id';
  }
  return {
    version,
    viewerLogin: raw.viewerLogin,
    counters: { repoIdSeq: raw.counters.repoIdSeq, commentIdSeq: commentIdSeq ?? maxCommentId, tickSeq: raw.counters.tickSeq, eventSeq, traceSeq, scenarioTriggerSeq, actorRuleSeq },
    repos,
    events,
    trace,
    scenarios,
    actors,
    ...(traceEnabled !== undefined ? { traceEnabled } : {}),
    ...(traceIncompleteReason !== undefined ? { traceIncompleteReason } : {}),
  };
}

export function applySnapshot(store: Store, snap: ParsedSnapshot): void {
  store.reset();
  store.viewerLogin = snap.viewerLogin;
  store.setCounters(snap.counters);
  for (const repo of snap.repos) {
    store.repos.set(repo.name, repo);
  }
  store.events = snap.events;
  store.trace = snap.trace;
  store.scenarios = snap.scenarios;
  store.actors = snap.actors;
  if (snap.version < 3) {
    store.traceIncompleteReason = `legacy snapshot (version ${snap.version}) does not contain operation trace`;
  } else {
    store.traceEnabled = snap.traceEnabled ?? true;
    store.traceIncompleteReason = snap.traceIncompleteReason ?? null;
  }
}
