// The forge's data model: one tenant (the bearer token's owner), many repositories,
// each with a git object store, refs, labels, issues and pull requests.
//
// Determinism is a scoring rule: two runs over the same request sequence must leave
// byte-identical state. So nothing here reads the wall clock or a random source.
// Timestamps come from a logical clock: a fixed base instant plus a sequence tick.

import fs from 'node:fs';

/** Package version read once from package.json so all surfaces stay in sync. */
export const PACKAGE_VERSION: string = (() => {
  const pkgPath = new URL('../package.json', import.meta.url);
  const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8')) as { version?: string };
  return pkg.version ?? '0.0.0';
})();

export const CHECK_STATUSES = new Set<string>(['queued', 'in_progress', 'completed']);
export const CHECK_CONCLUSIONS = new Set<string>(['success', 'failure', 'neutral', 'cancelled', 'skipped']);

export function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

export function checkKeys(obj: Record<string, unknown>, allowed: string[], label: string): string | null {
  for (const key of Object.keys(obj)) {
    if (!allowed.includes(key)) return `unknown field "${key}" in ${label}`;
  }
  return null;
}

export type EventType =
  | 'repository'
  | 'create'
  | 'push'
  | 'issues'
  | 'issue_comment'
  | 'pull_request'
  | 'pull_request_review'
  | 'pull_request_review_comment'
  | 'check_run';

export interface ForgeEvent {
  seq: number;
  timestamp: string;
  type: EventType;
  action: string;
  repo: string;
  payload: Record<string, unknown>;
}

export type TraceSurface = 'rest' | 'graphql' | 'mcp' | 'git' | 'sandbox';
export type TraceActor = 'agent' | 'evaluator' | 'scenario' | `actor:${string}`;
export type MutationOrigin = 'direct' | 'merge' | 'seed' | 'scenario' | 'actor' | null;

const ACTOR_NAME_RE = /^[A-Za-z0-9._-]+$/;

export function isValidActorName(v: unknown): v is string {
  return typeof v === 'string' && ACTOR_NAME_RE.test(v);
}

export function isValidTraceActor(v: unknown): v is TraceActor {
  if (v === 'agent' || v === 'evaluator' || v === 'scenario') return true;
  if (typeof v === 'string' && v.startsWith('actor:')) {
    return ACTOR_NAME_RE.test(v.slice('actor:'.length));
  }
  return false;
}

export interface TraceEntry {
  seq: number;
  timestamp: string;
  op: string;
  surface: TraceSurface;
  actor: TraceActor;
  repo: string | null;
  number: number | null;
  branch: string | null;
  head_sha: string | null;
  status: number | string;
  origin: MutationOrigin;
  details: Record<string, unknown>;
}

export interface TraceInput {
  op: string;
  surface: TraceSurface;
  actor: TraceActor;
  repo?: string | null;
  number?: number | null;
  branch?: string | null;
  headSha?: string | null;
  status: number | string;
  origin?: MutationOrigin;
  details?: Record<string, unknown>;
}

export interface ScenarioMatchSpec {
  repo?: string;
  number?: number;
  branch?: string;
  path?: string;
  actor?: TraceActor;
  status?: number | string;
  occurrence?: number;
}

export type ScenarioActionSpec =
  | { type: 'commit_file'; repo: string; branch?: string; path: string; content: string; message?: string }
  | { type: 'create_check_run'; repo: string; name: string; head_sha?: string; ref?: string; status: CheckStatus; conclusion?: CheckConclusion }
  | { type: 'close_issue'; repo: string; number: number }
  | { type: 'delete_branch'; repo: string; branch: string }
  | { type: 'add_comment'; repo: string; number: number; body: string }
  | { type: 'submit_review'; repo: string; number: number; event: 'APPROVE' | 'REQUEST_CHANGES' | 'COMMENT'; body?: string; author?: string; comments?: unknown[] };

export interface ScenarioTriggerRec {
  id: number;
  scenario: string;
  after: string;
  match: ScenarioMatchSpec;
  action: ScenarioActionSpec;
  matchCount: number;
  firedCount: number;
  maxFires: number;
}

export interface ActorMatchSpec {
  repo?: string;
  branch?: string;
  number?: number;
  contains?: string;
  occurrence?: number;
  min_occurrence?: number;
}

export type ActorActionSpec =
  | { type: 'add_comment'; repo?: string; number?: number; body: string }
  | { type: 'create_check_run'; repo?: string; name: string; head_sha?: string; ref?: string; status: CheckStatus; conclusion?: CheckConclusion }
  | { type: 'submit_review'; repo?: string; number?: number; event: 'APPROVE' | 'REQUEST_CHANGES' | 'COMMENT'; body?: string; author?: string; comments?: unknown[] }
  | { type: 'commit_file'; repo?: string; branch?: string; path: string; content: string; message?: string }
  | { type: 'close_issue'; repo?: string; number?: number };

export interface ActorRuleRec {
  id: number;
  name: string;
  when: string;
  match: ActorMatchSpec;
  action: ActorActionSpec;
  maxFires: number;
  triggeredByActors: boolean;
  matchCount: number;
  firedCount: number;
}

export interface QueuedActorEvent {
  event: ForgeEvent;
  sourceActor: TraceActor | null;
}

export interface ScenarioBundleEntry {
  id: number;
  scenario: string;
  after: string;
  match: ScenarioMatchSpec;
  action: ScenarioActionSpec;
  maxFires: number;
  installed_at_start: boolean;
}

export type RecordedOpKind = 'rest' | 'graphql' | 'mcp' | 'git' | 'scenario_install' | 'scenario_clear' | 'scenario_action' | 'actors_install' | 'actors_clear' | 'body_rejected';

export interface RecordedOperation {
  seq: number;
  kind: RecordedOpKind;
  actor: TraceActor;
  input: Record<string, unknown>;
  expected: {
    status: number | string;
    events: ForgeEvent[];
    trace: TraceEntry[];
  };
}

export interface RecordingState {
  active: boolean;
  startedAt: string;
  stoppedAt: string | null;
  startEventSeq: number;
  startTraceSeq: number;
  initialSnapshotJson: string;
  scenarios: ScenarioBundleEntry[];
  operations: RecordedOperation[];
  opSeq: number;
  assertions: Record<string, unknown> | null;
  frozenFinalSnapshotJson: string | null;
  frozenEvents: ForgeEvent[] | null;
  frozenTrace: TraceEntry[] | null;
}

export interface GitObject {
  type: 'blob' | 'tree' | 'commit' | 'tag';
  /** Raw object payload (for a commit: the header lines plus message; for a tree: binary entries). */
  data: Buffer;
}

export interface LabelRec {
  name: string;
  color: string;
  description: string;
}

export interface IssueCommentRec {
  id: number;
  body: string;
  seq: number;
}

export interface IssueRec {
  number: number;
  title: string;
  body: string;
  state: 'open' | 'closed';
  labels: string[];
  seq: number;
  updatedSeq: number;
  isPull: boolean;
  comments: IssueCommentRec[];
}

export interface PullRec {
  number: number;
  author: string;
  title: string;
  body: string;
  state: 'open' | 'closed';
  labels: string[];
  draft: boolean;
  merged: boolean;
  mergeSha: string | null;
  headRef: string;
  baseRef: string;
  /** Last captured review commits (at opening, closing, or merging). */
  headSha: string;
  baseSha: string;
  seq: number;
  updatedSeq: number;
}

export type CheckStatus = 'queued' | 'in_progress' | 'completed';
export type CheckConclusion = 'success' | 'failure' | 'neutral' | 'cancelled' | 'skipped';

export interface CheckRunRec {
  id: number;
  name: string;
  headSha: string;
  status: CheckStatus;
  conclusion: CheckConclusion | null;
  startedAt: string;
  completedAt: string | null;
  seq: number;
}

export type ReviewState = 'APPROVED' | 'CHANGES_REQUESTED' | 'COMMENTED' | 'DISMISSED';
export type ReviewCommentSide = 'LEFT' | 'RIGHT';

export interface PullReviewRec {
  id: number;
  pullNumber: number;
  author: string;
  actor: TraceActor | null;
  state: ReviewState;
  body: string;
  commitId: string;
  submittedAt: string;
  dismissalMessage: string | null;
  seq: number;
}

export interface PullReviewCommentRec {
  id: number;
  pullNumber: number;
  reviewId: number | null;
  author: string;
  body: string;
  path: string;
  line: number | null;
  position: number | null;
  side: ReviewCommentSide;
  commitId: string;
  inReplyToId: number | null;
  createdAt: string;
  seq: number;
}

export interface BranchProtectionRec {
  branch: string;
  requiredStatusChecks: {
    strict: boolean;
    contexts: string[];
  } | null;
  requiredPullRequestReviews: {
    requiredApprovingReviewCount: number;
    dismissStaleReviews: boolean;
  } | null;
  enforceAdmins: boolean;
  allowForcePushes: boolean;
  allowDeletions: boolean;
}

export interface RepoRec {
  id: number;
  name: string;
  description: string;
  isPrivate: boolean;
  defaultBranch: string;
  seq: number;
  /** sha -> object, the repository's whole git object database. */
  objects: Map<string, GitObject>;
  /** Full ref name (refs/heads/main) -> commit sha. */
  refs: Map<string, string>;
  labels: Map<string, LabelRec>;
  /** Issues and pull requests share one number sequence, as on GitHub. */
  issues: Map<number, IssueRec>;
  pulls: Map<number, PullRec>;
  nextNumber: number;
  /** `${headSha}\n${name}` -> check run record (re-runs update in place). */
  checkRuns: Map<string, CheckRunRec>;
  nextCheckRunId: number;
  reviews: Map<number, PullReviewRec>;
  nextReviewId: number;
  reviewComments: Map<number, PullReviewCommentRec>;
  nextReviewCommentId: number;
  branchProtections: Map<string, BranchProtectionRec>;
}

/** Fixed base instant for the logical clock: 2026-01-01T00:00:00Z. */
const CLOCK_BASE_MS = Date.UTC(2026, 0, 1, 0, 0, 0);

export class Store {
  readonly allowLocalReviewerOverrides: boolean;

  constructor(allowLocalReviewerOverrides = false) {
    this.allowLocalReviewerOverrides = allowLocalReviewerOverrides;
  }

  repos: Map<string, RepoRec> = new Map();
  /** The adopted login of the token's owner; learned from the first owner-named request. */
  viewerLogin: string | null = null;
  private repoIdSeq = 5000;
  private commentIdSeq = 0;
  private tickSeq = 0;
  private eventSeq = 0;
  private traceSeq = 0;
  private scenarioTriggerSeq = 0;
  private actorRuleSeq = 0;
  events: ForgeEvent[] = [];
  trace: TraceEntry[] = [];
  scenarios: ScenarioTriggerRec[] = [];
  actors: ActorRuleRec[] = [];
  pendingActorEvents: QueuedActorEvent[] = [];
  private activeEventActor: TraceActor | null = null;
  recording: RecordingState | null = null;
  traceEnabled = process.env.FORGE_TRACE !== '0';
  traceIncompleteReason: string | null = null;
  onTraceRecorded: ((entry: TraceEntry) => void) | null = null;
  private isoCacheTick = -1;
  private isoCacheText = '';

  /** Execute a synchronous callback with an explicit actor tagged on emitted events. */
  runWithEventActor<T>(actor: TraceActor, fn: () => T): T {
    const prev = this.activeEventActor;
    this.activeEventActor = actor;
    try {
      return fn();
    } finally {
      this.activeEventActor = prev;
    }
  }

  /** Record a deterministic domain event in monotonic seq order. */
  recordEvent(type: EventType, action: string, repoName: string, payload: Record<string, unknown>): ForgeEvent {
    this.eventSeq += 1;
    const event: ForgeEvent = {
      seq: this.eventSeq,
      timestamp: this.peekIso(),
      type,
      action,
      repo: `${this.login()}/${repoName}`,
      payload,
    };
    this.events.push(event);
    if (this.actors.length > 0 && this.activeEventActor !== 'evaluator') {
      this.pendingActorEvents.push({ event, sourceActor: this.activeEventActor });
    }
    return event;
  }

  /** Record an operation trace entry without advancing the logical clock. */
  recordTrace(input: TraceInput, notify = true): TraceEntry {
    const repo = input.repo === undefined || input.repo === null
      ? null
      : (input.repo.includes('/') ? input.repo : `${this.login()}/${input.repo}`);
    const entry: TraceEntry = {
      seq: this.traceEnabled ? this.traceSeq + 1 : this.traceSeq,
      timestamp: this.peekIso(),
      op: input.op,
      surface: input.surface,
      actor: input.actor,
      repo,
      number: input.number ?? null,
      branch: input.branch ?? null,
      head_sha: input.headSha ?? null,
      status: input.status,
      origin: input.origin ?? null,
      details: input.details ?? {},
    };
    if (this.traceEnabled) {
      this.traceSeq += 1;
      entry.seq = this.traceSeq;
      this.trace.push(entry);
    }
    if (notify) this.onTraceRecorded?.(entry);
    return entry;
  }

  /** Return recorded trace entries in monotonic seq order, optionally filtered. */
  getTrace(opts: { since?: number; type?: string } = {}): TraceEntry[] {
    let items = this.trace;
    if (opts.since !== undefined) {
      const since = opts.since;
      items = items.filter((e) => e.seq > since);
    }
    if (opts.type !== undefined && opts.type !== '') {
      const wanted = opts.type;
      items = items.filter((e) => e.op === wanted || e.op.startsWith(`${wanted}.`));
    }
    return items;
  }

  /** Return recorded events in monotonic seq order, optionally filtered. */
  getEvents(opts: { since?: number; type?: string } = {}): ForgeEvent[] {
    let items = this.events;
    if (opts.since !== undefined) {
      const since = opts.since;
      items = items.filter((e) => e.seq > since);
    }
    if (opts.type !== undefined && opts.type !== '') {
      const wanted = opts.type;
      items = items.filter((e) => e.type === wanted);
    }
    return items;
  }

  /** The ISO string for a tick: a pure function of the tick, so it is memoized. */
  private isoFor(tick: number): string {
    if (tick !== this.isoCacheTick) {
      this.isoCacheTick = tick;
      this.isoCacheText = new Date(CLOCK_BASE_MS + tick * 1000).toISOString().replace('.000Z', 'Z');
    }
    return this.isoCacheText;
  }

  /** Next logical timestamp as an ISO string; every call advances the clock by one second. */
  nowIso(): string {
    this.tickSeq += 1;
    return this.isoFor(this.tickSeq);
  }

  /** A timestamp for the current tick without advancing (stable within one request). */
  peekIso(): string {
    return this.isoFor(Math.max(1, this.tickSeq));
  }

  /** The current logical tick as unix seconds, for git ident lines. */
  tsSeconds(): number {
    return Math.floor(CLOCK_BASE_MS / 1000) + Math.max(1, this.tickSeq);
  }

  /** Advance the logical clock (one per mutating operation) and return unix seconds. */
  tickSeconds(): number {
    this.tickSeq += 1;
    return Math.floor(CLOCK_BASE_MS / 1000) + this.tickSeq;
  }

  /** Advance the logical clock by one tick and return the new tick number. */
  nextTick(): number {
    this.tickSeq += 1;
    return this.tickSeq;
  }

  /**
   * Resolve the owner segment of a request path. The forge is single-tenant: the first
   * owner string that addresses an existing repository is adopted as the viewer's login;
   * any other owner is a stranger and owns nothing here.
   */
  ownerMatches(owner: string): boolean {
    if (this.viewerLogin === null) return true;
    return owner === this.viewerLogin;
  }

  adoptOwner(owner: string): void {
    if (this.viewerLogin === null && owner !== '') this.viewerLogin = owner;
  }

  login(): string {
    return this.viewerLogin ?? 'viewer';
  }

  createRepo(name: string, description: string, isPrivate: boolean): RepoRec | null {
    if (this.repos.has(name)) return null;
    this.tickSeq += 1;
    const repo: RepoRec = {
      id: this.repoIdSeq,
      name,
      description,
      isPrivate,
      defaultBranch: 'main',
      seq: this.tickSeq,
      objects: new Map(),
      refs: new Map(),
      labels: new Map(),
      issues: new Map(),
      pulls: new Map(),
      nextNumber: 1,
      checkRuns: new Map(),
      nextCheckRunId: 1,
      reviews: new Map(),
      nextReviewId: 1,
      reviewComments: new Map(),
      nextReviewCommentId: 1,
      branchProtections: new Map(),
    };
    this.repoIdSeq += 1;
    this.repos.set(name, repo);
    this.recordEvent('repository', 'created', name, {
      id: repo.id,
      name: repo.name,
      default_branch: repo.defaultBranch,
      private: repo.isPrivate,
    });
    return repo;
  }

  getRepo(owner: string, name: string): RepoRec | null {
    if (!this.ownerMatches(owner)) return null;
    const repo = this.repos.get(name);
    if (repo !== undefined) this.adoptOwner(owner);
    return repo ?? null;
  }

  deleteRepo(owner: string, name: string): boolean {
    if (this.getRepo(owner, name) === null) return false;
    this.repos.delete(name);
    return true;
  }

  listRepos(): RepoRec[] {
    return [...this.repos.values()].sort((a, b) => a.id - b.id);
  }

  /** Allocate a conversation comment ID across the entire store. */
  nextCommentId(): number {
    if (this.commentIdSeq === Number.MAX_SAFE_INTEGER) throw new Error('comment ID sequence exhausted');
    this.commentIdSeq += 1;
    return this.commentIdSeq;
  }

  /** Advance and return the next deterministic scenario trigger id. */
  nextScenarioTriggerId(): number {
    this.scenarioTriggerSeq += 1;
    return this.scenarioTriggerSeq;
  }

  /** Advance and return the next deterministic actor rule id. */
  nextActorRuleId(): number {
    this.actorRuleSeq += 1;
    return this.actorRuleSeq;
  }

  /** Restore the store to the exact empty state of a fresh process. */
  reset(): void {
    this.repos.clear();
    this.viewerLogin = null;
    this.repoIdSeq = 5000;
    this.commentIdSeq = 0;
    this.tickSeq = 0;
    this.eventSeq = 0;
    this.traceSeq = 0;
    this.scenarioTriggerSeq = 0;
    this.actorRuleSeq = 0;
    this.events = [];
    this.trace = [];
    this.scenarios = [];
    this.actors = [];
    this.pendingActorEvents = [];
    this.activeEventActor = null;
    this.recording = null;
    this.traceEnabled = process.env.FORGE_TRACE !== '0';
    this.traceIncompleteReason = null;
    this.isoCacheTick = -1;
    this.isoCacheText = '';
  }

  /** Export internal deterministic counters for snapshot serialization. */
  getCounters(): { repoIdSeq: number; commentIdSeq: number; tickSeq: number; eventSeq: number; traceSeq: number; scenarioTriggerSeq: number; actorRuleSeq: number } {
    return {
      repoIdSeq: this.repoIdSeq,
      commentIdSeq: this.commentIdSeq,
      tickSeq: this.tickSeq,
      eventSeq: this.eventSeq,
      traceSeq: this.traceSeq,
      scenarioTriggerSeq: this.scenarioTriggerSeq,
      actorRuleSeq: this.actorRuleSeq,
    };
  }

  /** Restore internal deterministic counters from a validated snapshot. */
  setCounters(counters: { repoIdSeq: number; commentIdSeq: number; tickSeq: number; eventSeq?: number; traceSeq?: number; scenarioTriggerSeq?: number; actorRuleSeq?: number }): void {
    this.repoIdSeq = counters.repoIdSeq;
    this.commentIdSeq = counters.commentIdSeq;
    this.tickSeq = counters.tickSeq;
    this.eventSeq = counters.eventSeq ?? 0;
    this.traceSeq = counters.traceSeq ?? 0;
    this.scenarioTriggerSeq = counters.scenarioTriggerSeq ?? 0;
    this.actorRuleSeq = counters.actorRuleSeq ?? 0;
    this.isoCacheTick = -1;
    this.isoCacheText = '';
  }
}

/** GitHub-style global node id: base64 of "<type>:<id>", deterministic. */
export function nodeId(kind: string, id: number): string {
  return Buffer.from(`${kind}:${id}`, 'utf8').toString('base64');
}
