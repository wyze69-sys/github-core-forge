// Deterministic race simulation: evaluator-only scenario triggers that fire
// competing mutations immediately after a matched operation's response is
// computed, so the agent sees the pre-mutation view.

import {
  CHECK_CONCLUSIONS,
  CHECK_STATUSES,
  checkKeys,
  isRecord,
  isValidTraceActor,
  type CheckConclusion,
  type CheckStatus,
  type RepoRec,
  type ScenarioActionSpec,
  type ScenarioMatchSpec,
  type ScenarioTriggerRec,
  type Store,
  type TraceActor,
  type TraceEntry,
} from './store.ts';
import { gitPathError } from './git-path.ts';
import { branchRef, commitTree, emptyTreeSha, resolveCommit, setBlobAtPath, tipTree, writeObject } from './git.ts';
import { dismissStaleReviewsForBranch, ensureBranch, forgeAuthor, submitPullReview, upsertCheckRun } from './rest.ts';

const REVIEW_EVENTS = new Set<string>(['APPROVE', 'REQUEST_CHANGES', 'COMMENT']);

export interface ParsedScenarioTrigger {
  after: string;
  match: ScenarioMatchSpec;
  action: ScenarioActionSpec;
}

export interface ParsedScenario {
  name: string;
  replace: boolean;
  triggers: ParsedScenarioTrigger[];
}

function isPosInt(v: unknown): v is number {
  return typeof v === 'number' && Number.isInteger(v) && v >= 1;
}

function isNonEmptyStr(v: unknown): v is string {
  return typeof v === 'string' && v !== '';
}

function isSuccessStatus(status: number | string): boolean {
  return typeof status === 'number' && status >= 200 && status < 300;
}

export function parseScenarioMatch(raw: unknown, label: string): ScenarioMatchSpec | string {
  if (raw === undefined) return {};
  if (!isRecord(raw)) return `${label} must be an object`;
  const err = checkKeys(raw, ['repo', 'number', 'branch', 'path', 'actor', 'status', 'occurrence'], label);
  if (err !== null) return err;
  const out: ScenarioMatchSpec = {};
  if (raw.repo !== undefined) {
    if (!isNonEmptyStr(raw.repo)) return `${label}.repo must be a non-empty string`;
    out.repo = raw.repo;
  }
  if (raw.number !== undefined) {
    if (!isPosInt(raw.number)) return `${label}.number must be a positive integer`;
    out.number = raw.number;
  }
  if (raw.branch !== undefined) {
    if (!isNonEmptyStr(raw.branch)) return `${label}.branch must be a non-empty string`;
    out.branch = raw.branch;
  }
  if (raw.path !== undefined) {
    if (!isNonEmptyStr(raw.path)) return `${label}.path must be a non-empty string`;
    out.path = raw.path;
  }
  if (raw.actor !== undefined) {
    if (!isValidTraceActor(raw.actor)) return `${label}.actor is invalid`;
    out.actor = raw.actor;
  }
  if (raw.status !== undefined) {
    if (typeof raw.status !== 'number' && typeof raw.status !== 'string') return `${label}.status must be a number or string`;
    out.status = raw.status;
  }
  if (raw.occurrence !== undefined) {
    if (!isPosInt(raw.occurrence)) return `${label}.occurrence must be a positive integer`;
    out.occurrence = raw.occurrence;
  }
  return out;
}

export function parseScenarioAction(raw: unknown, label: string): ScenarioActionSpec | string {
  if (!isRecord(raw)) return `${label} must be an object`;
  if (!isNonEmptyStr(raw.type)) return `${label}.type must be a non-empty string`;
  switch (raw.type) {
    case 'commit_file': {
      const err = checkKeys(raw, ['type', 'repo', 'branch', 'path', 'content', 'message'], label);
      if (err !== null) return err;
      if (!isNonEmptyStr(raw.repo)) return `${label}.repo must be a non-empty string`;
      if (raw.branch !== undefined && !isNonEmptyStr(raw.branch)) return `${label}.branch must be a non-empty string`;
      if (!isNonEmptyStr(raw.path)) return `${label}.path must be a non-empty string`;
      const pathError = gitPathError(raw.path);
      if (pathError !== null) return `${label}.path: ${pathError}`;
      if (typeof raw.content !== 'string') return `${label}.content must be a string`;
      if (raw.message !== undefined && typeof raw.message !== 'string') return `${label}.message must be a string`;
      return {
        type: 'commit_file',
        repo: raw.repo,
        ...(raw.branch !== undefined ? { branch: raw.branch } : {}),
        path: raw.path,
        content: raw.content,
        ...(raw.message !== undefined ? { message: raw.message } : {}),
      };
    }
    case 'create_check_run': {
      const err = checkKeys(raw, ['type', 'repo', 'name', 'head_sha', 'ref', 'status', 'conclusion'], label);
      if (err !== null) return err;
      if (!isNonEmptyStr(raw.repo)) return `${label}.repo must be a non-empty string`;
      if (!isNonEmptyStr(raw.name)) return `${label}.name must be a non-empty string`;
      if (raw.head_sha !== undefined && !isNonEmptyStr(raw.head_sha)) return `${label}.head_sha must be a non-empty string`;
      if (raw.ref !== undefined && !isNonEmptyStr(raw.ref)) return `${label}.ref must be a non-empty string`;
      if (raw.head_sha === undefined && raw.ref === undefined) return `${label} requires head_sha or ref`;
      if (typeof raw.status !== 'string' || !CHECK_STATUSES.has(raw.status)) return `${label}.status is invalid`;
      if (raw.conclusion !== undefined && (typeof raw.conclusion !== 'string' || !CHECK_CONCLUSIONS.has(raw.conclusion))) {
        return `${label}.conclusion is invalid`;
      }
      if (raw.status === 'completed' && raw.conclusion === undefined) {
        return `${label}.conclusion is required when status is completed`;
      }
      return {
        type: 'create_check_run',
        repo: raw.repo,
        name: raw.name,
        ...(raw.head_sha !== undefined ? { head_sha: raw.head_sha } : {}),
        ...(raw.ref !== undefined ? { ref: raw.ref } : {}),
        status: raw.status as CheckStatus,
        ...(raw.conclusion !== undefined ? { conclusion: raw.conclusion as CheckConclusion } : {}),
      };
    }
    case 'close_issue': {
      const err = checkKeys(raw, ['type', 'repo', 'number'], label);
      if (err !== null) return err;
      if (!isNonEmptyStr(raw.repo)) return `${label}.repo must be a non-empty string`;
      if (!isPosInt(raw.number)) return `${label}.number must be a positive integer`;
      return { type: 'close_issue', repo: raw.repo, number: raw.number };
    }
    case 'delete_branch': {
      const err = checkKeys(raw, ['type', 'repo', 'branch'], label);
      if (err !== null) return err;
      if (!isNonEmptyStr(raw.repo)) return `${label}.repo must be a non-empty string`;
      if (!isNonEmptyStr(raw.branch)) return `${label}.branch must be a non-empty string`;
      return { type: 'delete_branch', repo: raw.repo, branch: raw.branch };
    }
    case 'add_comment': {
      const err = checkKeys(raw, ['type', 'repo', 'number', 'body'], label);
      if (err !== null) return err;
      if (!isNonEmptyStr(raw.repo)) return `${label}.repo must be a non-empty string`;
      if (!isPosInt(raw.number)) return `${label}.number must be a positive integer`;
      if (typeof raw.body !== 'string') return `${label}.body must be a string`;
      return { type: 'add_comment', repo: raw.repo, number: raw.number, body: raw.body };
    }
    case 'submit_review': {
      const err = checkKeys(raw, ['type', 'repo', 'number', 'pull_number', 'event', 'body', 'author', 'comments'], label);
      if (err !== null) return err;
      if (!isNonEmptyStr(raw.repo)) return `${label}.repo must be a non-empty string`;
      const rawNum = raw.number ?? raw.pull_number;
      if (!isPosInt(rawNum)) return `${label}.number must be a positive integer`;
      if (typeof raw.event !== 'string' || !REVIEW_EVENTS.has(raw.event)) {
        return `${label}.event must be one of: APPROVE, REQUEST_CHANGES, COMMENT`;
      }
      if (raw.body !== undefined && typeof raw.body !== 'string') return `${label}.body must be a string`;
      if (raw.author !== undefined && !isNonEmptyStr(raw.author)) return `${label}.author must be a non-empty string`;
      if (raw.comments !== undefined && !Array.isArray(raw.comments)) return `${label}.comments must be an array`;
      return {
        type: 'submit_review',
        repo: raw.repo,
        number: rawNum,
        event: raw.event as 'APPROVE' | 'REQUEST_CHANGES' | 'COMMENT',
        ...(raw.body !== undefined ? { body: raw.body } : {}),
        ...(raw.author !== undefined ? { author: raw.author } : {}),
        ...(raw.comments !== undefined ? { comments: raw.comments } : {}),
      };
    }
    default:
      return `unknown scenario action type "${raw.type}" in ${label}`;
  }
}

export function parseScenarioPayload(raw: Record<string, unknown>): ParsedScenario | string {
  const err = checkKeys(raw, ['name', 'triggers', 'replace'], 'scenario');
  if (err !== null) return err;
  if (!isNonEmptyStr(raw.name)) return 'scenario.name must be a non-empty string';
  if (raw.replace !== undefined && typeof raw.replace !== 'boolean') return 'scenario.replace must be a boolean';
  if (!Array.isArray(raw.triggers)) return 'scenario.triggers must be an array';

  const triggers: ParsedScenarioTrigger[] = [];
  for (let i = 0; i < raw.triggers.length; i += 1) {
    const t = raw.triggers[i];
    const tLabel = `scenario.triggers[${i}]`;
    if (!isRecord(t)) return `${tLabel} must be an object`;
    const tErr = checkKeys(t, ['after', 'match', 'action'], tLabel);
    if (tErr !== null) return tErr;
    if (!isNonEmptyStr(t.after)) return `${tLabel}.after must be a non-empty string`;
    const match = parseScenarioMatch(t.match, `${tLabel}.match`);
    if (typeof match === 'string') return match;
    const action = parseScenarioAction(t.action, `${tLabel}.action`);
    if (typeof action === 'string') return action;
    triggers.push({ after: t.after, match, action });
  }
  return { name: raw.name, replace: raw.replace === true, triggers };
}

export function installScenario(store: Store, parsed: ParsedScenario): ScenarioTriggerRec[] {
  if (parsed.replace) {
    store.scenarios = [];
  } else {
    store.scenarios = store.scenarios.filter((t) => t.scenario !== parsed.name);
  }
  const installed: ScenarioTriggerRec[] = [];
  for (const t of parsed.triggers) {
    const rec: ScenarioTriggerRec = {
      id: store.nextScenarioTriggerId(),
      scenario: parsed.name,
      after: t.after,
      match: t.match,
      action: t.action,
      matchCount: 0,
      firedCount: 0,
      maxFires: 1,
    };
    store.scenarios.push(rec);
    installed.push(rec);
  }
  return installed;
}

function resolveActionRepo(store: Store, spec: string): RepoRec | null {
  if (spec.includes('/')) {
    const slash = spec.indexOf('/');
    const owner = spec.slice(0, slash);
    const name = spec.slice(slash + 1);
    return store.getRepo(owner, name);
  }
  return store.getRepo(store.login(), spec);
}

function tagNewEventsAsScenario(store: Store, startIndex: number, trigger: ScenarioTriggerRec): void {
  for (let i = startIndex; i < store.events.length; i += 1) {
    const ev = store.events[i];
    if (ev !== undefined) {
      ev.payload = { ...ev.payload, actor: 'scenario', trigger_id: trigger.id, scenario: trigger.scenario };
    }
  }
}

function matchesTrigger(trigger: ScenarioTriggerRec, entry: TraceEntry): boolean {
  if (entry.op !== trigger.after) return false;
  const m = trigger.match;
  const expectedActor = m.actor ?? 'agent';
  if (entry.actor !== expectedActor) return false;
  if (m.status !== undefined) {
    if (entry.status !== m.status) return false;
  } else if (!isSuccessStatus(entry.status)) {
    return false;
  }
  if (m.repo !== undefined && (entry.repo === null || (entry.repo !== m.repo && !entry.repo.endsWith(`/${m.repo}`)))) {
    return false;
  }
  if (m.number !== undefined && entry.number !== m.number) return false;
  if (m.branch !== undefined && entry.branch !== m.branch) return false;
  if (m.path !== undefined && entry.details.path !== m.path) return false;
  return true;
}

function executeScenarioAction(store: Store, trigger: ScenarioTriggerRec): void {
  const action = trigger.action;
  const repo = resolveActionRepo(store, action.repo);
  const meta = { trigger_id: trigger.id, scenario: trigger.scenario };
  if (repo === null) {
    store.recordTrace({
      op: `scenario.${action.type}`,
      surface: 'sandbox',
      actor: 'scenario',
      repo: action.repo,
      status: 404,
      origin: 'scenario',
      details: { ...meta, reason: 'repository not found' },
    });
    return;
  }
  const evStart = store.events.length;

  switch (action.type) {
    case 'commit_file': {
      const branch = action.branch ?? repo.defaultBranch;
      ensureBranch(store, repo, branch);
      const before = repo.refs.get(branchRef(branch)) ?? '0'.repeat(40);
      const treeSha = tipTree(repo, branchRef(branch)) ?? emptyTreeSha(repo);
      const blobSha = writeObject(repo, 'blob', Buffer.from(action.content, 'utf8'));
      const newTree = setBlobAtPath(repo, treeSha, action.path, blobSha);
      const commitSha = commitTree(repo, branch, newTree, action.message ?? `scenario: ${action.path}`, forgeAuthor(store));
      store.recordEvent('push', 'pushed', repo.name, { ref: branchRef(branch), before, after: commitSha });
      dismissStaleReviewsForBranch(store, repo, branch, commitSha, 'sandbox', 'scenario');
      tagNewEventsAsScenario(store, evStart, trigger);
      store.recordTrace({
        op: 'push.pushed',
        surface: 'sandbox',
        actor: 'scenario',
        repo: repo.name,
        branch,
        headSha: commitSha,
        status: 200,
        origin: 'scenario',
        details: { ...meta, ref: branchRef(branch), before, after: commitSha, path: action.path, force: false, changed_paths: [action.path] },
      });
      return;
    }
    case 'create_check_run': {
      const resolvedSha = action.head_sha
        ?? (action.ref !== undefined ? (resolveCommit(repo, branchRef(action.ref)) ?? resolveCommit(repo, action.ref)) : null);
      if (resolvedSha === null) {
        store.recordTrace({
          op: 'check_run.created',
          surface: 'sandbox',
          actor: 'scenario',
          repo: repo.name,
          branch: action.ref ?? null,
          status: 404,
          origin: 'scenario',
          details: { ...meta, name: action.name, reason: 'ref not found' },
        });
        return;
      }
      const out = upsertCheckRun(store, repo, {
        name: action.name,
        headSha: resolvedSha,
        status: action.status,
        conclusion: action.conclusion,
      });
      tagNewEventsAsScenario(store, evStart, trigger);
      if ('error' in out) {
        store.recordTrace({
          op: 'check_run.created',
          surface: 'sandbox',
          actor: 'scenario',
          repo: repo.name,
          headSha: resolvedSha,
          status: 422,
          origin: 'scenario',
          details: { ...meta, name: action.name, reason: out.error },
        });
        return;
      }
      const cr = out.checkRun;
      store.recordTrace({
        op: cr.status === 'completed' ? 'check_run.completed' : 'check_run.created',
        surface: 'sandbox',
        actor: 'scenario',
        repo: repo.name,
        headSha: cr.headSha,
        status: out.created ? 201 : 200,
        origin: 'scenario',
        details: { ...meta, id: cr.id, name: cr.name, status: cr.status, conclusion: cr.conclusion },
      });
      return;
    }
    case 'close_issue': {
      const issue = repo.issues.get(action.number);
      if (issue === undefined) {
        store.recordTrace({
          op: 'issue.closed',
          surface: 'sandbox',
          actor: 'scenario',
          repo: repo.name,
          number: action.number,
          status: 404,
          origin: 'scenario',
          details: { ...meta, reason: 'issue not found' },
        });
        return;
      }
      if (issue.state !== 'closed') {
        issue.state = 'closed';
        issue.updatedSeq = store.nextTick();
        store.recordEvent('issues', 'closed', repo.name, { number: issue.number, title: issue.title });
      }
      tagNewEventsAsScenario(store, evStart, trigger);
      store.recordTrace({
        op: 'issue.closed',
        surface: 'sandbox',
        actor: 'scenario',
        repo: repo.name,
        number: issue.number,
        status: 200,
        origin: 'scenario',
        details: { ...meta, title: issue.title },
      });
      return;
    }
    case 'delete_branch': {
      const ref = branchRef(action.branch);
      const before = repo.refs.get(ref);
      if (before === undefined) {
        store.recordTrace({
          op: 'branch.deleted',
          surface: 'sandbox',
          actor: 'scenario',
          repo: repo.name,
          branch: action.branch,
          status: 404,
          origin: 'scenario',
          details: { ...meta, ref, reason: 'branch not found' },
        });
        return;
      }
      repo.refs.delete(ref);
      store.recordEvent('push', 'pushed', repo.name, { ref, before, after: '0'.repeat(40), deleted: true });
      tagNewEventsAsScenario(store, evStart, trigger);
      store.recordTrace({
        op: 'branch.deleted',
        surface: 'sandbox',
        actor: 'scenario',
        repo: repo.name,
        branch: action.branch,
        headSha: before,
        status: 200,
        origin: 'scenario',
        details: { ...meta, ref, before, after: '0'.repeat(40) },
      });
      return;
    }
    case 'add_comment': {
      const issue = repo.issues.get(action.number);
      if (issue === undefined) {
        store.recordTrace({
          op: 'comment.created',
          surface: 'sandbox',
          actor: 'scenario',
          repo: repo.name,
          number: action.number,
          status: 404,
          origin: 'scenario',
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
      tagNewEventsAsScenario(store, evStart, trigger);
      store.recordTrace({
        op: 'comment.created',
        surface: 'sandbox',
        actor: 'scenario',
        repo: repo.name,
        number: issue.number,
        status: 201,
        origin: 'scenario',
        details: { ...meta, id: comment.id },
      });
      return;
    }
    case 'submit_review': {
      const pull = repo.pulls.get(action.number);
      if (pull === undefined) {
        store.recordTrace({
          op: 'review.submitted',
          surface: 'sandbox',
          actor: 'scenario',
          repo: repo.name,
          number: action.number,
          status: 404,
          origin: 'scenario',
          details: { ...meta, reason: 'pull request not found' },
        });
        return;
      }
      const out = submitPullReview(store, repo, pull, {
        event: action.event,
        body: action.body,
        author: action.author ?? 'scenario-reviewer',
        comments: action.comments,
      }, 'scenario');
      tagNewEventsAsScenario(store, evStart, trigger);
      if ('error' in out) {
        store.recordTrace({
          op: 'review.submitted',
          surface: 'sandbox',
          actor: 'scenario',
          repo: repo.name,
          number: pull.number,
          branch: pull.headRef,
          status: 422,
          origin: 'scenario',
          details: { ...meta, reason: out.error },
        });
        return;
      }
      store.recordTrace({
        op: 'review.submitted',
        surface: 'sandbox',
        actor: 'scenario',
        repo: repo.name,
        number: pull.number,
        branch: pull.headRef,
        headSha: out.review.commitId,
        status: 200,
        origin: 'scenario',
        details: { ...meta, id: out.review.id, state: out.review.state, author: out.review.author },
      });
      return;
    }
  }
}

export function runScenarioTriggers(store: Store, entry: TraceEntry): void {
  if (entry.actor === 'scenario') return;
  const triggers = [...store.scenarios];
  for (const trigger of triggers) {
    if (trigger.firedCount >= trigger.maxFires) continue;
    if (!matchesTrigger(trigger, entry)) continue;
    trigger.matchCount += 1;
    const wanted = trigger.match.occurrence ?? 1;
    if (trigger.matchCount === wanted) {
      trigger.firedCount += 1;
      store.runWithEventActor('scenario', () => executeScenarioAction(store, trigger));
    }
  }
}
