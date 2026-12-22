// Deterministic virtual collaborators: rule-based actors (maintainer, CI, etc.)
// that react to domain events through existing store paths and record their
// writes with actor identity `actor:<name>`.

import {
  CHECK_CONCLUSIONS,
  CHECK_STATUSES,
  checkKeys,
  isRecord,
  isValidActorName,
  type ActorActionSpec,
  type ActorMatchSpec,
  type ActorRuleRec,
  type CheckConclusion,
  type CheckStatus,
  type ForgeEvent,
  type RepoRec,
  type Store,
  type TraceActor,
} from './store.ts';
import { gitPathError } from './git-path.ts';
import { branchRef, commitTree, emptyTreeSha, resolveCommit, setBlobAtPath, tipTree, writeObject } from './git.ts';
import { closePullDiffRefs, dismissStaleReviewsForBranch, ensureBranch, forgeAuthor, submitPullReview, upsertCheckRun } from './rest.ts';
import { matchGlob } from './verify.ts';

const REVIEW_EVENTS = new Set<string>(['APPROVE', 'REQUEST_CHANGES', 'COMMENT']);
const DEFAULT_MAX_FIRES = 10;
const drainingStores = new WeakSet<Store>();

export interface ParsedActorRule {
  name: string;
  when: string;
  match: ActorMatchSpec;
  action: ActorActionSpec;
  maxFires: number;
  triggeredByActors: boolean;
}

export interface ParsedActorsPayload {
  replace: boolean;
  actors: ParsedActorRule[];
}

function isPosInt(v: unknown): v is number {
  return typeof v === 'number' && Number.isInteger(v) && v >= 1;
}

function isNonEmptyStr(v: unknown): v is string {
  return typeof v === 'string' && v !== '';
}

export function parseActorMatch(raw: unknown, label: string): ActorMatchSpec | string {
  if (raw === undefined) return {};
  if (!isRecord(raw)) return `${label} must be an object`;
  const err = checkKeys(raw, ['repo', 'branch', 'number', 'contains', 'occurrence', 'min_occurrence'], label);
  if (err !== null) return err;
  const out: ActorMatchSpec = {};
  if (raw.repo !== undefined) {
    if (!isNonEmptyStr(raw.repo)) return `${label}.repo must be a non-empty string`;
    out.repo = raw.repo;
  }
  if (raw.branch !== undefined) {
    if (!isNonEmptyStr(raw.branch)) return `${label}.branch must be a non-empty string`;
    out.branch = raw.branch;
  }
  if (raw.number !== undefined) {
    if (!isPosInt(raw.number)) return `${label}.number must be a positive integer`;
    out.number = raw.number;
  }
  if (raw.contains !== undefined) {
    if (!isNonEmptyStr(raw.contains)) return `${label}.contains must be a non-empty string`;
    out.contains = raw.contains;
  }
  if (raw.occurrence !== undefined) {
    if (!isPosInt(raw.occurrence)) return `${label}.occurrence must be a positive integer`;
    out.occurrence = raw.occurrence;
  }
  if (raw.min_occurrence !== undefined) {
    if (!isPosInt(raw.min_occurrence)) return `${label}.min_occurrence must be a positive integer`;
    out.min_occurrence = raw.min_occurrence;
  }
  return out;
}

export function parseActorAction(raw: unknown, label: string): ActorActionSpec | string {
  if (!isRecord(raw)) return `${label} must be an object`;
  if (!isNonEmptyStr(raw.type)) return `${label}.type must be a non-empty string`;
  switch (raw.type) {
    case 'add_comment': {
      const err = checkKeys(raw, ['type', 'repo', 'number', 'body'], label);
      if (err !== null) return err;
      if (raw.repo !== undefined && !isNonEmptyStr(raw.repo)) return `${label}.repo must be a non-empty string`;
      if (raw.number !== undefined && !isPosInt(raw.number)) return `${label}.number must be a positive integer`;
      if (typeof raw.body !== 'string') return `${label}.body must be a string`;
      return {
        type: 'add_comment',
        ...(raw.repo !== undefined ? { repo: raw.repo } : {}),
        ...(raw.number !== undefined ? { number: raw.number } : {}),
        body: raw.body,
      };
    }
    case 'create_check_run': {
      const err = checkKeys(raw, ['type', 'repo', 'name', 'head_sha', 'ref', 'status', 'conclusion'], label);
      if (err !== null) return err;
      if (raw.repo !== undefined && !isNonEmptyStr(raw.repo)) return `${label}.repo must be a non-empty string`;
      if (!isNonEmptyStr(raw.name)) return `${label}.name must be a non-empty string`;
      if (raw.head_sha !== undefined && !isNonEmptyStr(raw.head_sha)) return `${label}.head_sha must be a non-empty string`;
      if (raw.ref !== undefined && !isNonEmptyStr(raw.ref)) return `${label}.ref must be a non-empty string`;
      if (typeof raw.status !== 'string' || !CHECK_STATUSES.has(raw.status)) return `${label}.status is invalid`;
      if (raw.conclusion !== undefined && (typeof raw.conclusion !== 'string' || !CHECK_CONCLUSIONS.has(raw.conclusion))) {
        return `${label}.conclusion is invalid`;
      }
      if (raw.status === 'completed' && raw.conclusion === undefined) {
        return `${label}.conclusion is required when status is completed`;
      }
      return {
        type: 'create_check_run',
        ...(raw.repo !== undefined ? { repo: raw.repo } : {}),
        name: raw.name,
        ...(raw.head_sha !== undefined ? { head_sha: raw.head_sha } : {}),
        ...(raw.ref !== undefined ? { ref: raw.ref } : {}),
        status: raw.status as CheckStatus,
        ...(raw.conclusion !== undefined ? { conclusion: raw.conclusion as CheckConclusion } : {}),
      };
    }
    case 'submit_review': {
      const err = checkKeys(raw, ['type', 'repo', 'number', 'pull_number', 'event', 'body', 'author', 'comments'], label);
      if (err !== null) return err;
      if (raw.repo !== undefined && !isNonEmptyStr(raw.repo)) return `${label}.repo must be a non-empty string`;
      const rawNum = raw.number ?? raw.pull_number;
      if (rawNum !== undefined && !isPosInt(rawNum)) return `${label}.number must be a positive integer`;
      if (typeof raw.event !== 'string' || !REVIEW_EVENTS.has(raw.event)) {
        return `${label}.event must be one of: APPROVE, REQUEST_CHANGES, COMMENT`;
      }
      if (raw.body !== undefined && typeof raw.body !== 'string') return `${label}.body must be a string`;
      if (raw.author !== undefined && !isNonEmptyStr(raw.author)) return `${label}.author must be a non-empty string`;
      if (raw.comments !== undefined && !Array.isArray(raw.comments)) return `${label}.comments must be an array`;
      return {
        type: 'submit_review',
        ...(raw.repo !== undefined ? { repo: raw.repo } : {}),
        ...(rawNum !== undefined ? { number: rawNum } : {}),
        event: raw.event as 'APPROVE' | 'REQUEST_CHANGES' | 'COMMENT',
        ...(raw.body !== undefined ? { body: raw.body } : {}),
        ...(raw.author !== undefined ? { author: raw.author } : {}),
        ...(raw.comments !== undefined ? { comments: raw.comments } : {}),
      };
    }
    case 'commit_file': {
      const err = checkKeys(raw, ['type', 'repo', 'branch', 'path', 'content', 'message'], label);
      if (err !== null) return err;
      if (raw.repo !== undefined && !isNonEmptyStr(raw.repo)) return `${label}.repo must be a non-empty string`;
      if (raw.branch !== undefined && !isNonEmptyStr(raw.branch)) return `${label}.branch must be a non-empty string`;
      if (!isNonEmptyStr(raw.path)) return `${label}.path must be a non-empty string`;
      const pathError = gitPathError(raw.path);
      if (pathError !== null) return `${label}.path: ${pathError}`;
      if (typeof raw.content !== 'string') return `${label}.content must be a string`;
      if (raw.message !== undefined && typeof raw.message !== 'string') return `${label}.message must be a string`;
      return {
        type: 'commit_file',
        ...(raw.repo !== undefined ? { repo: raw.repo } : {}),
        ...(raw.branch !== undefined ? { branch: raw.branch } : {}),
        path: raw.path,
        content: raw.content,
        ...(raw.message !== undefined ? { message: raw.message } : {}),
      };
    }
    case 'close_issue': {
      const err = checkKeys(raw, ['type', 'repo', 'number'], label);
      if (err !== null) return err;
      if (raw.repo !== undefined && !isNonEmptyStr(raw.repo)) return `${label}.repo must be a non-empty string`;
      if (raw.number !== undefined && !isPosInt(raw.number)) return `${label}.number must be a positive integer`;
      return {
        type: 'close_issue',
        ...(raw.repo !== undefined ? { repo: raw.repo } : {}),
        ...(raw.number !== undefined ? { number: raw.number } : {}),
      };
    }
    default:
      return `unknown actor action type "${raw.type}" in ${label}`;
  }
}

export function parseActorsPayload(raw: Record<string, unknown>): ParsedActorsPayload | string {
  const err = checkKeys(raw, ['name', 'replace', 'actors'], 'actors');
  if (err !== null) return err;
  if (raw.name !== undefined && !isNonEmptyStr(raw.name)) return 'actors.name must be a non-empty string';
  if (raw.replace !== undefined && typeof raw.replace !== 'boolean') return 'actors.replace must be a boolean';
  if (!Array.isArray(raw.actors)) return 'actors.actors must be an array';

  const actors: ParsedActorRule[] = [];
  for (let i = 0; i < raw.actors.length; i += 1) {
    const item = raw.actors[i];
    const label = `actors.actors[${i}]`;
    if (!isRecord(item)) return `${label} must be an object`;
    const rErr = checkKeys(item, ['name', 'when', 'match', 'action', 'max_fires', 'triggered_by_actors'], label);
    if (rErr !== null) return rErr;
    if (!isValidActorName(item.name)) {
      return `${label}.name must match [A-Za-z0-9._-]+`;
    }
    if (!isNonEmptyStr(item.when)) return `${label}.when must be a non-empty string`;
    const match = parseActorMatch(item.match, `${label}.match`);
    if (typeof match === 'string') return match;
    const action = parseActorAction(item.action, `${label}.action`);
    if (typeof action === 'string') return action;
    let maxFires = DEFAULT_MAX_FIRES;
    if (item.max_fires !== undefined) {
      if (!isPosInt(item.max_fires)) return `${label}.max_fires must be a positive integer`;
      maxFires = item.max_fires;
    }
    if (item.triggered_by_actors !== undefined && typeof item.triggered_by_actors !== 'boolean') {
      return `${label}.triggered_by_actors must be a boolean`;
    }
    actors.push({
      name: item.name,
      when: item.when,
      match,
      action,
      maxFires,
      triggeredByActors: item.triggered_by_actors === true,
    });
  }
  return { replace: raw.replace === true, actors };
}

export function installActors(store: Store, parsed: ParsedActorsPayload): ActorRuleRec[] {
  if (parsed.replace) {
    store.actors = [];
  }
  const installed: ActorRuleRec[] = [];
  for (const r of parsed.actors) {
    const rec: ActorRuleRec = {
      id: store.nextActorRuleId(),
      name: r.name,
      when: r.when,
      match: r.match,
      action: r.action,
      maxFires: r.maxFires,
      triggeredByActors: r.triggeredByActors,
      matchCount: 0,
      firedCount: 0,
    };
    store.actors.push(rec);
    installed.push(rec);
  }
  return installed;
}

function resolveActionRepo(store: Store, spec: string): RepoRec | null {
  if (spec.includes('/')) {
    const slash = spec.indexOf('/');
    return store.getRepo(spec.slice(0, slash), spec.slice(slash + 1));
  }
  return store.getRepo(store.login(), spec);
}

function extractEventBranch(event: ForgeEvent): string | null {
  const ref = event.payload.ref;
  if (typeof ref === 'string' && ref !== '') {
    return ref.startsWith('refs/heads/') ? ref.slice('refs/heads/'.length) : ref;
  }
  if (typeof event.payload.head === 'string' && event.payload.head !== '') {
    return event.payload.head;
  }
  return null;
}

function extractEventNumber(event: ForgeEvent): number | null {
  const raw = event.payload.number ?? event.payload.issue_number ?? event.payload.pull_number;
  return isPosInt(raw) ? raw : null;
}

function extractEventText(store: Store, event: ForgeEvent): string {
  if (typeof event.payload.body === 'string') return event.payload.body;
  if (typeof event.payload.title === 'string') return event.payload.title;
  const num = extractEventNumber(event);
  if (num !== null) {
    const repo = resolveActionRepo(store, event.repo);
    const issue = repo?.issues.get(num);
    if (issue !== undefined) {
      if (event.type === 'issue_comment' && typeof event.payload.id === 'number') {
        const cm = issue.comments.find((c) => c.id === event.payload.id);
        if (cm !== undefined) return cm.body;
      }
      return `${issue.title}\n${issue.body}`;
    }
  }
  return '';
}

function matchesActorRule(store: Store, rule: ActorRuleRec, event: ForgeEvent, sourceActor: TraceActor): boolean {
  if (sourceActor.startsWith('actor:') && !rule.triggeredByActors) return false;
  const eventKey = `${event.type}.${event.action}`;
  if (rule.when !== eventKey) return false;
  const m = rule.match;
  if (m.repo !== undefined && event.repo !== m.repo && !event.repo.endsWith(`/${m.repo}`)) {
    return false;
  }
  if (m.branch !== undefined) {
    const branch = extractEventBranch(event);
    if (branch === null || !matchGlob(branch, m.branch)) return false;
  }
  if (m.number !== undefined && extractEventNumber(event) !== m.number) {
    return false;
  }
  if (m.contains !== undefined && !extractEventText(store, event).includes(m.contains)) {
    return false;
  }
  return true;
}

function tagNewEventsAsActor(store: Store, startIndex: number, rule: ActorRuleRec, actorId: TraceActor): void {
  for (let i = startIndex; i < store.events.length; i += 1) {
    const ev = store.events[i];
    if (ev !== undefined) {
      ev.payload = { ...ev.payload, actor: actorId, actor_rule_id: rule.id };
    }
  }
}

function resolveCiHeadSha(repo: RepoRec, event: ForgeEvent, action: Extract<ActorActionSpec, { type: 'create_check_run' }>): string | null {
  if (action.head_sha !== undefined) return action.head_sha;
  if (action.ref !== undefined) {
    return resolveCommit(repo, branchRef(action.ref)) ?? resolveCommit(repo, action.ref);
  }
  if (event.type === 'push' && typeof event.payload.after === 'string' && event.payload.after !== '0'.repeat(40)) {
    return event.payload.after;
  }
  if (event.type === 'pull_request') {
    const num = extractEventNumber(event);
    if (num !== null) {
      const pull = repo.pulls.get(num);
      if (pull !== undefined) {
        return repo.refs.get(branchRef(pull.headRef)) ?? pull.headSha;
      }
    }
  }
  if (typeof event.payload.head_sha === 'string' && event.payload.head_sha !== '') {
    return event.payload.head_sha;
  }
  return null;
}

function executeActorAction(store: Store, rule: ActorRuleRec, event: ForgeEvent): void {
  const actorId: TraceActor = `actor:${rule.name}`;
  const action = rule.action;
  const repoSpec = action.repo ?? event.repo;
  const repo = resolveActionRepo(store, repoSpec);
  const meta = { actor_rule_id: rule.id, actor_name: rule.name };

  if (repo === null) {
    store.recordTrace({
      op: `actor.${action.type}`,
      surface: 'sandbox',
      actor: actorId,
      repo: repoSpec,
      status: 404,
      origin: 'actor',
      details: { ...meta, reason: 'repository not found' },
    });
    return;
  }

  const evStart = store.events.length;
  store.runWithEventActor(actorId, () => {
    switch (action.type) {
      case 'add_comment': {
        const num = action.number ?? extractEventNumber(event);
        const issue = num !== null ? repo.issues.get(num) : undefined;
        if (issue === undefined) {
          store.recordTrace({
            op: 'comment.created',
            surface: 'sandbox',
            actor: actorId,
            repo: repo.name,
            number: num,
            status: 404,
            origin: 'actor',
            details: { ...meta, reason: 'issue or pull request not found' },
          });
          return;
        }
        const comment = {
          id: repo.id * 1000000 + issue.number * 1000 + issue.comments.length + 1,
          body: action.body,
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
        tagNewEventsAsActor(store, evStart, rule, actorId);
        store.recordTrace({
          op: 'comment.created',
          surface: 'sandbox',
          actor: actorId,
          repo: repo.name,
          number: issue.number,
          status: 201,
          origin: 'actor',
          details: { ...meta, id: comment.id, body: comment.body },
        });
        return;
      }

      case 'create_check_run': {
        const resolvedSha = resolveCiHeadSha(repo, event, action);
        if (resolvedSha === null) {
          store.recordTrace({
            op: 'check_run.created',
            surface: 'sandbox',
            actor: actorId,
            repo: repo.name,
            branch: action.ref ?? extractEventBranch(event),
            status: 404,
            origin: 'actor',
            details: { ...meta, name: action.name, reason: 'head sha not found' },
          });
          return;
        }
        const out = upsertCheckRun(store, repo, {
          name: action.name,
          headSha: resolvedSha,
          status: action.status,
          conclusion: action.conclusion,
        });
        tagNewEventsAsActor(store, evStart, rule, actorId);
        if ('error' in out) {
          store.recordTrace({
            op: 'check_run.created',
            surface: 'sandbox',
            actor: actorId,
            repo: repo.name,
            headSha: resolvedSha,
            status: 422,
            origin: 'actor',
            details: { ...meta, name: action.name, reason: out.error },
          });
          return;
        }
        const cr = out.checkRun;
        store.recordTrace({
          op: cr.status === 'completed' ? 'check_run.completed' : 'check_run.created',
          surface: 'sandbox',
          actor: actorId,
          repo: repo.name,
          headSha: cr.headSha,
          status: out.created ? 201 : 200,
          origin: 'actor',
          details: { ...meta, id: cr.id, name: cr.name, status: cr.status, conclusion: cr.conclusion },
        });
        return;
      }

      case 'submit_review': {
        const num = action.number ?? extractEventNumber(event);
        const pull = num !== null ? repo.pulls.get(num) : undefined;
        if (pull === undefined) {
          store.recordTrace({
            op: 'review.submitted',
            surface: 'sandbox',
            actor: actorId,
            repo: repo.name,
            number: num,
            status: 404,
            origin: 'actor',
            details: { ...meta, reason: 'pull request not found' },
          });
          return;
        }
        const out = submitPullReview(store, repo, pull, {
          event: action.event,
          body: action.body,
          author: action.author ?? rule.name,
          comments: action.comments,
        }, actorId);
        tagNewEventsAsActor(store, evStart, rule, actorId);
        if ('error' in out) {
          store.recordTrace({
            op: 'review.submitted',
            surface: 'sandbox',
            actor: actorId,
            repo: repo.name,
            number: pull.number,
            branch: pull.headRef,
            status: 422,
            origin: 'actor',
            details: { ...meta, reason: out.error },
          });
          return;
        }
        store.recordTrace({
          op: 'review.submitted',
          surface: 'sandbox',
          actor: actorId,
          repo: repo.name,
          number: pull.number,
          branch: pull.headRef,
          headSha: out.review.commitId,
          status: 200,
          origin: 'actor',
          details: { ...meta, id: out.review.id, state: out.review.state, author: out.review.author, body: out.review.body },
        });
        return;
      }

      case 'commit_file': {
        const branch = action.branch ?? extractEventBranch(event) ?? repo.defaultBranch;
        ensureBranch(store, repo, branch);
        const before = repo.refs.get(branchRef(branch)) ?? '0'.repeat(40);
        const treeSha = tipTree(repo, branchRef(branch)) ?? emptyTreeSha(repo);
        const blobSha = writeObject(repo, 'blob', Buffer.from(action.content, 'utf8'));
        const newTree = setBlobAtPath(repo, treeSha, action.path, blobSha);
        const commitSha = commitTree(repo, branch, newTree, action.message ?? `${rule.name}: ${action.path}`, forgeAuthor(store));
        store.recordEvent('push', 'pushed', repo.name, { ref: branchRef(branch), before, after: commitSha });
        dismissStaleReviewsForBranch(store, repo, branch, commitSha, 'sandbox', actorId);
        tagNewEventsAsActor(store, evStart, rule, actorId);
        store.recordTrace({
          op: 'push.pushed',
          surface: 'sandbox',
          actor: actorId,
          repo: repo.name,
          branch,
          headSha: commitSha,
          status: 200,
          origin: 'actor',
          details: { ...meta, ref: branchRef(branch), before, after: commitSha, path: action.path, force: false, changed_paths: [action.path] },
        });
        return;
      }

      case 'close_issue': {
        const num = action.number ?? extractEventNumber(event);
        const issue = num !== null ? repo.issues.get(num) : undefined;
        if (issue === undefined) {
          store.recordTrace({
            op: 'issue.closed',
            surface: 'sandbox',
            actor: actorId,
            repo: repo.name,
            number: num,
            status: 404,
            origin: 'actor',
            details: { ...meta, reason: 'issue not found' },
          });
          return;
        }
        if (issue.state !== 'closed') {
          issue.state = 'closed';
          const tick = store.nextTick();
          issue.updatedSeq = tick;
          if (issue.isPull) {
            const linkedPull = repo.pulls.get(issue.number);
            if (linkedPull !== undefined) {
              closePullDiffRefs(repo, linkedPull);
              linkedPull.state = 'closed';
              linkedPull.updatedSeq = tick;
            }
          }
          store.recordEvent('issues', 'closed', repo.name, { number: issue.number, title: issue.title });
        }
        tagNewEventsAsActor(store, evStart, rule, actorId);
        store.recordTrace({
          op: 'issue.closed',
          surface: 'sandbox',
          actor: actorId,
          repo: repo.name,
          number: issue.number,
          status: 200,
          origin: 'actor',
          details: { ...meta, title: issue.title },
        });
        return;
      }
    }
  });
}

export function drainActorEvents(store: Store, triggeringActor: TraceActor): void {
  if (store.actors.length === 0 || store.pendingActorEvents.length === 0) {
    store.pendingActorEvents = [];
    return;
  }
  if (drainingStores.has(store)) return;
  drainingStores.add(store);
  try {
    while (store.pendingActorEvents.length > 0) {
      const item = store.pendingActorEvents.shift()!;
      const sourceActor: TraceActor = item.sourceActor ?? triggeringActor;
      const rules = [...store.actors];
      for (const rule of rules) {
        if (rule.firedCount >= rule.maxFires) continue;
        if (!matchesActorRule(store, rule, item.event, sourceActor)) continue;
        rule.matchCount += 1;
        if (rule.match.occurrence !== undefined && rule.matchCount !== rule.match.occurrence) continue;
        if (rule.match.min_occurrence !== undefined && rule.matchCount < rule.match.min_occurrence) continue;
        rule.firedCount += 1;
        executeActorAction(store, rule, item.event);
      }
    }
  } finally {
    drainingStores.delete(store);
  }
}
