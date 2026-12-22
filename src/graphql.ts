// GraphQL at /api/graphql: a small purpose-built engine for the GitHub v4
// shapes the forge serves — a lexer and recursive-descent parser for operation
// documents (fields, aliases, arguments, variables, inline fragments), an
// executor over the same store REST and MCP use, introspection for the types
// clients feature-detect, Relay node(id:) reads, and operation batching.

import type { IncomingMessage, ServerResponse } from 'node:http';
import { reviewerId } from './reviews.ts';
import { nodeId, type IssueRec, type PullRec, type PullReviewRec, type RepoRec, type Store, type TraceActor, type TraceInput } from './store.ts';
import { computePullFileDiffs, performPullMerge, pullReviewPolicy, pullMergeable, pullMergeableState, pullReviewDecision, readBody, sendJson, setPullDraftState, submitPullReview, type MergeMethod } from './rest.ts';

// ---------------------------------------------------------------- lexer

type Token =
  | { kind: 'name'; value: string }
  | { kind: 'int'; value: number }
  | { kind: 'float'; value: number }
  | { kind: 'string'; value: string }
  | { kind: 'punct'; value: string }
  | { kind: 'spread' }
  | { kind: 'eof' };

function lex(source: string): Token[] {
  const tokens: Token[] = [];
  let i = 0;
  while (i < source.length) {
    const ch = source[i] as string;
    if (ch === '#') {
      while (i < source.length && source[i] !== '\n') i += 1;
      continue;
    }
    if (/\s|,/.test(ch)) {
      i += 1;
      continue;
    }
    if (source.startsWith('...', i)) {
      tokens.push({ kind: 'spread' });
      i += 3;
      continue;
    }
    if ('{}()[]:!=$@&|'.includes(ch)) {
      tokens.push({ kind: 'punct', value: ch });
      i += 1;
      continue;
    }
    if (ch === '"') {
      if (source.startsWith('"""', i)) {
        const end = source.indexOf('"""', i + 3);
        tokens.push({ kind: 'string', value: source.slice(i + 3, end < 0 ? source.length : end) });
        i = end < 0 ? source.length : end + 3;
        continue;
      }
      let j = i + 1;
      let value = '';
      while (j < source.length && source[j] !== '"') {
        if (source[j] === '\\' && j + 1 < source.length) {
          const esc = source[j + 1] as string;
          value += esc === 'n' ? '\n' : esc === 't' ? '\t' : esc === 'r' ? '\r' : esc;
          j += 2;
        } else {
          value += source[j];
          j += 1;
        }
      }
      tokens.push({ kind: 'string', value });
      i = j + 1;
      continue;
    }
    if (/[0-9-]/.test(ch)) {
      const match = /^-?[0-9]+(\.[0-9]+)?([eE][+-]?[0-9]+)?/.exec(source.slice(i));
      const text = match?.[0] ?? '0';
      tokens.push(text.includes('.') || /[eE]/.test(text) ? { kind: 'float', value: Number(text) } : { kind: 'int', value: Number(text) });
      i += text.length;
      continue;
    }
    if (/[_A-Za-z]/.test(ch)) {
      const match = /^[_A-Za-z][_0-9A-Za-z]*/.exec(source.slice(i));
      const text = match?.[0] ?? '';
      tokens.push({ kind: 'name', value: text });
      i += text.length;
      continue;
    }
    i += 1;
  }
  tokens.push({ kind: 'eof' });
  return tokens;
}

// ---------------------------------------------------------------- parser

type ValueNode =
  | { kind: 'variable'; name: string }
  | { kind: 'int'; value: number }
  | { kind: 'float'; value: number }
  | { kind: 'string'; value: string }
  | { kind: 'boolean'; value: boolean }
  | { kind: 'null' }
  | { kind: 'enum'; value: string }
  | { kind: 'list'; values: ValueNode[] }
  | { kind: 'object'; fields: { name: string; value: ValueNode }[] };

interface FieldNode {
  kind: 'field';
  alias: string | null;
  name: string;
  args: { name: string; value: ValueNode }[];
  selectionSet: SelectionNode[] | null;
}

type SelectionNode =
  | FieldNode
  | { kind: 'inlineFragment'; typeCondition: string | null; selectionSet: SelectionNode[] }
  | { kind: 'fragmentSpread'; name: string };

interface OperationNode {
  type: 'query' | 'mutation';
  name: string | null;
  selectionSet: SelectionNode[];
}

class Parser {
  private pos = 0;
  readonly fragments = new Map<string, SelectionNode[]>();
  private tokens: Token[];

  constructor(tokens: Token[]) {
    this.tokens = tokens;
  }

  private peek(): Token {
    return this.tokens[this.pos] as Token;
  }

  private next(): Token {
    const token = this.tokens[this.pos] as Token;
    this.pos += 1;
    return token;
  }

  private atPunct(value: string): boolean {
    const token = this.peek();
    return token.kind === 'punct' && token.value === value;
  }

  private eatPunct(value: string): boolean {
    if (!this.atPunct(value)) return false;
    this.pos += 1;
    return true;
  }

  private expectPunct(value: string): void {
    if (!this.eatPunct(value)) throw new Error(`expected "${value}" in GraphQL document`);
  }

  private expectName(): string {
    const token = this.next();
    if (token.kind !== 'name') throw new Error('expected a name in GraphQL document');
    return token.value;
  }

  parseDocument(): OperationNode[] {
    const operations: OperationNode[] = [];
    while (this.peek().kind !== 'eof') {
      const token = this.peek();
      if (this.atPunct('{')) {
        operations.push({ type: 'query', name: null, selectionSet: this.parseSelectionSet() });
        continue;
      }
      if (token.kind === 'name' && (token.value === 'query' || token.value === 'mutation')) {
        this.next();
        let name: string | null = null;
        if (this.peek().kind === 'name') name = this.expectName();
        if (this.atPunct('(')) this.skipVariableDefinitions();
        // Directives on the operation are skipped if present.
        while (this.atPunct('@')) {
          this.next();
          this.expectName();
          if (this.atPunct('(')) this.skipArguments();
        }
        operations.push({ type: token.value, name, selectionSet: this.parseSelectionSet() });
        continue;
      }
      if (token.kind === 'name' && token.value === 'fragment') {
        this.next();
        const fragName = this.expectName();
        if (this.expectName() !== 'on') throw new Error('expected "on" in fragment definition');
        this.expectName();
        this.fragments.set(fragName, this.parseSelectionSet());
        continue;
      }
      throw new Error('unexpected token in GraphQL document');
    }
    return operations;
  }

  private skipVariableDefinitions(): void {
    this.expectPunct('(');
    while (!this.atPunct(')')) {
      this.expectPunct('$');
      this.expectName();
      this.expectPunct(':');
      this.parseType();
      if (this.eatPunct('=')) this.parseValue();
      while (this.atPunct('@')) {
        this.next();
        this.expectName();
        if (this.atPunct('(')) this.skipArguments();
      }
    }
    this.expectPunct(')');
  }

  private parseType(): void {
    if (this.eatPunct('[')) {
      this.parseType();
      this.expectPunct(']');
    } else {
      this.expectName();
    }
    this.eatPunct('!');
  }

  private skipArguments(): void {
    this.expectPunct('(');
    while (!this.atPunct(')')) {
      this.expectName();
      this.expectPunct(':');
      this.parseValue();
    }
    this.expectPunct(')');
  }

  private parseSelectionSet(): SelectionNode[] {
    this.expectPunct('{');
    const selections: SelectionNode[] = [];
    while (!this.atPunct('}')) selections.push(this.parseSelection());
    this.expectPunct('}');
    return selections;
  }

  private parseSelection(): SelectionNode {
    if (this.peek().kind === 'spread') {
      this.next();
      const token = this.peek();
      if (token.kind === 'name' && token.value === 'on') {
        this.next();
        const typeCondition = this.expectName();
        return { kind: 'inlineFragment', typeCondition, selectionSet: this.parseSelectionSet() };
      }
      if (token.kind === 'name') return { kind: 'fragmentSpread', name: this.expectName() };
      return { kind: 'inlineFragment', typeCondition: null, selectionSet: this.parseSelectionSet() };
    }
    let name = this.expectName();
    let alias: string | null = null;
    if (this.eatPunct(':')) {
      alias = name;
      name = this.expectName();
    }
    const args: FieldNode['args'] = [];
    if (this.atPunct('(')) {
      this.expectPunct('(');
      while (!this.atPunct(')')) {
        const argName = this.expectName();
        this.expectPunct(':');
        args.push({ name: argName, value: this.parseValue() });
      }
      this.expectPunct(')');
    }
    while (this.atPunct('@')) {
      this.next();
      this.expectName();
      if (this.atPunct('(')) this.skipArguments();
    }
    const selectionSet = this.atPunct('{') ? this.parseSelectionSet() : null;
    return { kind: 'field', alias, name, args, selectionSet };
  }

  private parseValue(): ValueNode {
    const token = this.next();
    if (token.kind === 'punct' && token.value === '$') return { kind: 'variable', name: this.expectName() };
    if (token.kind === 'int') return { kind: 'int', value: token.value };
    if (token.kind === 'float') return { kind: 'float', value: token.value };
    if (token.kind === 'string') return { kind: 'string', value: token.value };
    if (token.kind === 'name') {
      if (token.value === 'true') return { kind: 'boolean', value: true };
      if (token.value === 'false') return { kind: 'boolean', value: false };
      if (token.value === 'null') return { kind: 'null' };
      return { kind: 'enum', value: token.value };
    }
    if (token.kind === 'punct' && token.value === '[') {
      const values: ValueNode[] = [];
      while (!this.atPunct(']')) values.push(this.parseValue());
      this.expectPunct(']');
      return { kind: 'list', values };
    }
    if (token.kind === 'punct' && token.value === '{') {
      const fields: { name: string; value: ValueNode }[] = [];
      while (!this.atPunct('}')) {
        const fieldName = this.expectName();
        this.expectPunct(':');
        fields.push({ name: fieldName, value: this.parseValue() });
      }
      this.expectPunct('}');
      return { kind: 'object', fields };
    }
    throw new Error('unexpected value in GraphQL document');
  }
}


// ---------------------------------------------------------------- values

function evalValue(node: ValueNode, vars: Record<string, unknown>): unknown {
  switch (node.kind) {
    case 'variable':
      return vars[node.name] ?? null;
    case 'int':
    case 'float':
    case 'string':
    case 'boolean':
      return node.value;
    case 'null':
      return null;
    case 'enum':
      return node.value;
    case 'list':
      return node.values.map((v) => evalValue(v, vars));
    case 'object': {
      const out: Record<string, unknown> = {};
      for (const field of node.fields) out[field.name] = evalValue(field.value, vars);
      return out;
    }
  }
}

/** A resolved GraphQL object: its schema type plus the record it wraps. */
class GObj {
  type: string;
  data: Record<string, unknown>;

  constructor(type: string, data: Record<string, unknown>) {
    this.type = type;
    this.data = data;
  }
}

class FieldError extends Error {}

const UNKNOWN_FIELD = Symbol('unknown-field');

interface Ctx {
  store: Store;
  actor: TraceActor;
  pendingTraces: TraceInput[];
  vars: Record<string, unknown>;
  fragments: Map<string, SelectionNode[]>;
  errors: { message: string; path: (string | number)[] }[];
}

/** Decode a global id built by nodeId() back into its kind and numeric payload. */
function decodeGlobalId(id: string): { kind: string; payload: number } | null {
  try {
    const text = Buffer.from(id, 'base64').toString('utf8');
    const colon = text.indexOf(':');
    if (colon < 0) return null;
    const payload = Number(text.slice(colon + 1));
    if (!Number.isFinite(payload)) return null;
    return { kind: text.slice(0, colon), payload };
  } catch {
    return null;
  }
}

function findRepoById(store: Store, id: number): RepoRec | null {
  return store.listRepos().find((repo) => repo.id === id) ?? null;
}

function findIssueByGlobalId(store: Store, globalId: string): { repo: RepoRec; issue: IssueRec } | null {
  const decoded = decodeGlobalId(globalId);
  if (decoded === null || decoded.kind !== 'Issue') return null;
  const repo = findRepoById(store, Math.floor(decoded.payload / 100000));
  if (repo === null) return null;
  const issue = repo.issues.get(decoded.payload % 100000);
  return issue === undefined ? null : { repo, issue };
}

function findPullByGlobalId(store: Store, globalId: string): { repo: RepoRec; pull: PullRec } | null {
  const decoded = decodeGlobalId(globalId);
  if (decoded === null || decoded.kind !== 'PullRequest') return null;
  const repo = findRepoById(store, Math.floor(decoded.payload / 100000));
  if (repo === null) return null;
  const pull = repo.pulls.get(decoded.payload % 100000);
  return pull === undefined ? null : { repo, pull };
}

/** The next per-repo sequence number, one past every issue and pull request. */
function nextSeq(repo: RepoRec): number {
  let max = 0;
  for (const issue of repo.issues.values()) max = Math.max(max, issue.seq);
  for (const pull of repo.pulls.values()) max = Math.max(max, pull.seq);
  return max + 1;
}

function issueGObj(repo: RepoRec, issue: IssueRec): GObj {
  return new GObj('Issue', { repo, issue });
}

function pullGObj(repo: RepoRec, pull: PullRec): GObj {
  return new GObj('PullRequest', { repo, pull });
}

/** MERGEABLE / CONFLICTING / UNKNOWN for a pull request, reusing REST's three-way merge. */
function mergeableOf(repo: RepoRec, pull: PullRec): string {
  const result = pullMergeable(repo, pull);
  return result === true ? 'MERGEABLE' : result === false ? 'CONFLICTING' : 'UNKNOWN';
}

interface PullFileDiff {
  path: string;
  additions: number;
  deletions: number;
  changeType: 'ADDED' | 'DELETED' | 'MODIFIED';
}

/** File-level diff details a pull request introduces (shared three-dot implementation with REST). */
function pullFileDiffs(repo: RepoRec, pull: PullRec): PullFileDiff[] {
  return computePullFileDiffs(repo, pull).map((d) => ({
    path: d.filename,
    additions: d.additions,
    deletions: d.deletions,
    changeType: d.status === 'added' ? 'ADDED' : d.status === 'removed' ? 'DELETED' : 'MODIFIED',
  }));
}

interface Connection {
  items: GObj[];
  pageInfo: { hasNextPage: boolean; startCursor: string | null; endCursor: string | null };
}

function cursorOf(seq: number): string {
  return Buffer.from(`cursor:${seq}`, 'utf8').toString('base64');
}

/** Slice a seq-ordered list by the first/after connection arguments. */
function paginate(items: GObj[], seqOf: (item: GObj) => number, args: Record<string, unknown>): Connection {
  let start = 0;
  const after = args.after;
  if (typeof after === 'string' && after !== '') {
    try {
      const text = Buffer.from(after, 'base64').toString('utf8');
      const seq = Number(text.replace('cursor:', ''));
      const index = items.findIndex((item) => seqOf(item) === seq);
      if (index >= 0) start = index + 1;
    } catch {
      start = 0;
    }
  }
  const first = typeof args.first === 'number' ? Math.max(0, Math.floor(args.first)) : items.length;
  const slice = items.slice(start, start + first);
  const hasNextPage = start + slice.length < items.length;
  const firstItem = slice[0];
  const last = slice[slice.length - 1];
  return {
    items: slice,
    pageInfo: {
      hasNextPage,
      startCursor: firstItem === undefined ? null : cursorOf(seqOf(firstItem)),
      endCursor: last === undefined ? null : cursorOf(seqOf(last)),
    },
  };
}

function resolveLabelConnection(repo: RepoRec, labelNames: string[], args: Record<string, unknown>): GObj {
  const allLabelNames = [...repo.labels.keys()];
  const labelItems = labelNames.map((labelName) => {
    const label = repo.labels.get(labelName);
    const idx = allLabelNames.indexOf(labelName);
    const idNum = repo.id * 1000 + (idx >= 0 ? idx + 1 : 0);
    return new GObj('Label', {
      id: nodeId('Label', idNum),
      name: labelName,
      color: label?.color ?? 'ededed',
      description: label?.description ?? '',
      seq: idx >= 0 ? idx + 1 : 0,
    });
  });
  const connection = paginate(labelItems, (item) => item.data.seq as number, args);
  return connectionGObj('LabelConnection', connection);
}

function connectionGObj(type: string, connection: Connection): GObj {
  return new GObj(type, {
    nodes: connection.items,
    pageInfo: new GObj('PageInfo', { ...connection.pageInfo }),
    totalCount: connection.items.length,
  });
}

type OrderField = 'CREATED_AT' | 'UPDATED_AT' | 'COMMENTS';
type OrderDirection = 'ASC' | 'DESC';

function parseOrderBy(raw: unknown): { field: OrderField; direction: OrderDirection } {
  if (raw === undefined || raw === null) return { field: 'CREATED_AT', direction: 'ASC' };
  if (typeof raw !== 'object' || Array.isArray(raw)) throw new FieldError('orderBy must be an object');
  const obj = raw as Record<string, unknown>;
  const field = obj.field === undefined || obj.field === null ? 'CREATED_AT' : obj.field;
  const direction = obj.direction === undefined || obj.direction === null ? 'ASC' : obj.direction;
  if (field !== 'CREATED_AT' && field !== 'UPDATED_AT' && field !== 'COMMENTS') {
    throw new FieldError(`Unsupported orderBy field: ${String(field)}`);
  }
  if (direction !== 'ASC' && direction !== 'DESC') {
    throw new FieldError(`Unsupported orderBy direction: ${String(direction)}`);
  }
  return { field, direction };
}

function sortByOrder<T extends { seq: number; updatedSeq: number; number: number }>(
  items: T[],
  order: { field: OrderField; direction: OrderDirection },
  commentCount: (item: T) => number,
): void {
  const dir = order.direction === 'DESC' ? -1 : 1;
  items.sort((a, b) => {
    if (order.field === 'COMMENTS') {
      return dir * ((commentCount(a) - commentCount(b)) || (a.seq - b.seq) || (a.number - b.number));
    }
    if (order.field === 'UPDATED_AT') {
      return dir * ((a.updatedSeq - b.updatedSeq) || (a.seq - b.seq) || (a.number - b.number));
    }
    return dir * ((a.seq - b.seq) || (a.number - b.number));
  });
}


// ---------------------------------------------------------------- schema

const SCHEMA_SCALAR_TYPES = ['ID', 'String', 'Int', 'Boolean'] as const;

const SCHEMA_ENUM_TYPES: Record<string, string[]> = {
  PullRequestMergeMethod: ['MERGE', 'SQUASH', 'REBASE'],
  MergeableState: ['MERGEABLE', 'CONFLICTING', 'UNKNOWN'],
  MergeStateStatus: ['DRAFT', 'DIRTY', 'BLOCKED', 'BEHIND', 'UNSTABLE', 'CLEAN', 'UNKNOWN'],
  IssueState: ['OPEN', 'CLOSED'],
  PullRequestState: ['OPEN', 'CLOSED', 'MERGED'],
  PatchStatus: ['ADDED', 'DELETED', 'MODIFIED'],
  OrderDirection: ['ASC', 'DESC'],
  IssueOrderField: ['CREATED_AT', 'UPDATED_AT', 'COMMENTS'],
  PullRequestReviewState: ['APPROVED', 'CHANGES_REQUESTED', 'COMMENTED', 'DISMISSED'],
  PullRequestReviewEvent: ['APPROVE', 'REQUEST_CHANGES', 'COMMENT'],
  PullRequestReviewDecision: ['APPROVED', 'CHANGES_REQUESTED', 'REVIEW_REQUIRED'],
};

const SCHEMA_INTERFACE_TYPES: Record<string, Record<string, string>> = {
  Node: { id: 'ID!' },
};

const SCHEMA_OBJECT_TYPES: Record<string, Record<string, string>> = {
  Query: { viewer: 'User!', repository: 'Repository', node: 'Node' },
  Mutation: {
    createIssue: 'CreateIssuePayload',
    closeIssue: 'CloseIssuePayload',
    createPullRequest: 'CreatePullRequestPayload',
    mergePullRequest: 'MergePullRequestPayload',
    markPullRequestReadyForReview: 'MarkPullRequestReadyForReviewPayload',
    convertPullRequestToDraft: 'ConvertPullRequestToDraftPayload',
    addPullRequestReview: 'AddPullRequestReviewPayload',
    addComment: 'AddCommentPayload',
  },
  User: { login: 'String!', id: 'ID!', name: 'String!' },
  Repository: {
    id: 'ID!',
    databaseId: 'Int!',
    name: 'String!',
    nameWithOwner: 'String!',
    owner: 'User!',
    description: 'String',
    isPrivate: 'Boolean!',
    viewerPermission: 'String!',
    hasIssuesEnabled: 'Boolean!',
    defaultBranchRef: 'Ref',
    issue: 'Issue',
    issues: 'IssueConnection!',
    pullRequest: 'PullRequest',
    pullRequests: 'PullRequestConnection!',
    url: 'String!',
    createdAt: 'String!',
    updatedAt: 'String!',
  },
  Issue: {
    id: 'ID!',
    number: 'Int!',
    title: 'String!',
    body: 'String!',
    state: 'IssueState!',
    url: 'String!',
    createdAt: 'String!',
    updatedAt: 'String!',
    author: 'User',
    labels: 'LabelConnection!',
    comments: 'IssueCommentConnection!',
    repository: 'Repository!',
    closed: 'Boolean!',
  },
  PullRequest: {
    id: 'ID!',
    number: 'Int!',
    title: 'String!',
    body: 'String!',
    state: 'PullRequestState!',
    isDraft: 'Boolean!',
    merged: 'Boolean!',
    mergeable: 'MergeableState!',
    mergeStateStatus: 'MergeStateStatus!',
    reviewDecision: 'PullRequestReviewDecision',
    reviews: 'PullRequestReviewConnection!',
    headRefName: 'String!',
    baseRefName: 'String!',
    files: 'PullRequestChangedFileConnection!',
    comments: 'IssueCommentConnection!',
    url: 'String!',
    createdAt: 'String!',
    updatedAt: 'String!',
    author: 'User',
    labels: 'LabelConnection!',
    additions: 'Int!',
    deletions: 'Int!',
    changedFiles: 'Int!',
    repository: 'Repository!',
    mergedAt: 'String',
  },
  Ref: { name: 'String!', prefix: 'String!' },
  PageInfo: {
    hasNextPage: 'Boolean!',
    hasPreviousPage: 'Boolean!',
    startCursor: 'String',
    endCursor: 'String',
  },
  IssueConnection: { nodes: '[Issue!]!', pageInfo: 'PageInfo!', totalCount: 'Int!' },
  PullRequestConnection: { nodes: '[PullRequest!]!', pageInfo: 'PageInfo!', totalCount: 'Int!' },
  IssueCommentConnection: { nodes: '[IssueComment!]!', pageInfo: 'PageInfo!', totalCount: 'Int!' },
  PullRequestChangedFileConnection: { nodes: '[PullRequestChangedFile!]!', pageInfo: 'PageInfo!', totalCount: 'Int!' },
  PullRequestChangedFile: {
    path: 'String!',
    additions: 'Int!',
    deletions: 'Int!',
    changeType: 'PatchStatus!',
  },
  IssueComment: {
    id: 'ID!',
    body: 'String!',
    createdAt: 'String!',
    updatedAt: 'String!',
    author: 'User',
    url: 'String!',
  },
  CreateIssuePayload: { issue: 'Issue', clientMutationId: 'String' },
  CloseIssuePayload: { issue: 'Issue', clientMutationId: 'String' },
  CreatePullRequestPayload: { pullRequest: 'PullRequest', clientMutationId: 'String' },
  MergePullRequestPayload: { pullRequest: 'PullRequest', clientMutationId: 'String' },
  MarkPullRequestReadyForReviewPayload: { pullRequest: 'PullRequest', clientMutationId: 'String' },
  ConvertPullRequestToDraftPayload: { pullRequest: 'PullRequest', clientMutationId: 'String' },
  AddCommentPayload: { commentEdge: 'CommentEdge', clientMutationId: 'String' },
  CommentEdge: { node: 'IssueComment', cursor: 'String!' },
  LabelConnection: { nodes: '[Label!]!', pageInfo: 'PageInfo!', totalCount: 'Int!' },
  Label: { id: 'ID!', name: 'String!', color: 'String!', description: 'String' },
  PullRequestReview: {
    id: 'ID!',
    body: 'String!',
    state: 'PullRequestReviewState!',
    author: 'User',
    submittedAt: 'String!',
  },
  PullRequestReviewConnection: { nodes: '[PullRequestReview!]!', pageInfo: 'PageInfo!', totalCount: 'Int!' },
  AddPullRequestReviewPayload: { pullRequestReview: 'PullRequestReview', clientMutationId: 'String' },
};

const INTROSPECTION_META_TYPES = new Set(['__Schema', '__Type', '__Field', '__EnumValue']);

type TypeRef =
  | { kind: 'NON_NULL'; ofType: TypeRef }
  | { kind: 'LIST'; ofType: TypeRef }
  | { kind: 'NAMED'; name: string };

function parseTypeRef(spec: string): TypeRef {
  if (spec.endsWith('!')) {
    return { kind: 'NON_NULL', ofType: parseTypeRef(spec.slice(0, -1)) };
  }
  if (spec.startsWith('[') && spec.endsWith(']')) {
    return { kind: 'LIST', ofType: parseTypeRef(spec.slice(1, -1)) };
  }
  return { kind: 'NAMED', name: spec };
}

function lookupTypeKind(name: string): string | null {
  if (name in SCHEMA_OBJECT_TYPES || INTROSPECTION_META_TYPES.has(name)) return 'OBJECT';
  if (name in SCHEMA_INTERFACE_TYPES) return 'INTERFACE';
  if (name in SCHEMA_ENUM_TYPES) return 'ENUM';
  if ((SCHEMA_SCALAR_TYPES as readonly string[]).includes(name)) return 'SCALAR';
  return null;
}

function namedTypeGObj(name: string): GObj {
  const kind = lookupTypeKind(name) ?? 'OBJECT';
  return new GObj('__Type', { name, kind, ofType: null });
}

function typeRefToGObj(ref: TypeRef): GObj {
  if (ref.kind === 'NON_NULL') {
    return new GObj('__Type', { name: null, kind: 'NON_NULL', ofType: typeRefToGObj(ref.ofType) });
  }
  if (ref.kind === 'LIST') {
    return new GObj('__Type', { name: null, kind: 'LIST', ofType: typeRefToGObj(ref.ofType) });
  }
  return namedTypeGObj(ref.name);
}

// ---------------------------------------------------------------- resolvers

function resolveField(ctx: Ctx, typeName: string, source: GObj | null, field: string, args: Record<string, unknown>): unknown {
  const { store } = ctx;
  if (typeName === 'Query') {
    switch (field) {
      case 'viewer':
        return new GObj('User', { login: store.login() });
      case 'repository': {
        const repo = store.getRepo(String(args.owner ?? ''), String(args.name ?? ''));
        return repo === null ? null : new GObj('Repository', { repo });
      }
      case 'node': {
        const decoded = decodeGlobalId(String(args.id ?? ''));
        if (decoded === null) return null;
        if (decoded.kind === 'Repository') {
          const repo = findRepoById(store, decoded.payload);
          return repo === null ? null : new GObj('Repository', { repo });
        }
        if (decoded.kind === 'Issue') {
          const found = findIssueByGlobalId(store, String(args.id ?? ''));
          if (found !== null) {
            ctx.pendingTraces.push({ op: 'issue.read', surface: 'graphql', actor: ctx.actor, repo: found.repo.name, number: found.issue.number, status: 200 });
          }
          return found === null ? null : issueGObj(found.repo, found.issue);
        }
        if (decoded.kind === 'PullRequest') {
          const found = findPullByGlobalId(store, String(args.id ?? ''));
          if (found !== null) {
            const headSha = found.repo.refs.get(`refs/heads/${found.pull.headRef}`) ?? found.pull.headSha;
            ctx.pendingTraces.push({ op: 'pull_request.read', surface: 'graphql', actor: ctx.actor, repo: found.repo.name, number: found.pull.number, branch: found.pull.headRef, headSha, status: 200 });
          }
          return found === null ? null : pullGObj(found.repo, found.pull);
        }
        return null;
      }
      case '__schema':
        return new GObj('__Schema', {});
      case '__type': {
        const name = String(args.name ?? '');
        if (lookupTypeKind(name) === null) return null;
        return namedTypeGObj(name);
      }
      default:
        return UNKNOWN_FIELD;
    }
  }
  if (typeName === 'Mutation') return resolveMutation(ctx, field, args);
  if (source === null) return UNKNOWN_FIELD;
  return resolveObjectField(ctx, typeName, source, field, args);
}

function resolveMutation(ctx: Ctx, field: string, args: Record<string, unknown>): unknown {
  const { store } = ctx;
  const input = (args.input ?? {}) as Record<string, unknown>;
  switch (field) {
    case 'createIssue': {
      const decoded = decodeGlobalId(String(input.repositoryId ?? ''));
      const repo = decoded !== null && decoded.kind === 'Repository' ? findRepoById(store, decoded.payload) : null;
      if (repo === null) throw new FieldError('repository not found for createIssue');
      const issue: IssueRec = {
        number: repo.nextNumber++,
        title: String(input.title ?? ''),
        body: typeof input.body === 'string' ? input.body : '',
        state: 'open',
        labels: [],
        seq: nextSeq(repo),
        updatedSeq: store.nextTick(),
        isPull: false,
        comments: [],
      };
      repo.issues.set(issue.number, issue);
      store.recordEvent('issues', 'opened', repo.name, { number: issue.number, title: issue.title });
      ctx.pendingTraces.push({ op: 'issue.opened', surface: 'graphql', actor: ctx.actor, repo: repo.name, number: issue.number, status: 201, origin: 'direct', details: { title: issue.title } });
      return new GObj('CreateIssuePayload', { issue: issueGObj(repo, issue) });
    }
    case 'closeIssue': {
      const found = findIssueByGlobalId(store, String(input.issueId ?? ''));
      if (found === null) throw new FieldError('issue not found for closeIssue');
      if (found.issue.state !== 'closed') {
        found.issue.state = 'closed';
        found.issue.updatedSeq = store.nextTick();
        store.recordEvent('issues', 'closed', found.repo.name, { number: found.issue.number, title: found.issue.title });
        ctx.pendingTraces.push({ op: 'issue.closed', surface: 'graphql', actor: ctx.actor, repo: found.repo.name, number: found.issue.number, status: 200, origin: 'direct' });
      }
      return new GObj('CloseIssuePayload', { issue: issueGObj(found.repo, found.issue) });
    }
    case 'createPullRequest': {
      const decoded = decodeGlobalId(String(input.repositoryId ?? ''));
      const repo = decoded !== null && decoded.kind === 'Repository' ? findRepoById(store, decoded.payload) : null;
      if (repo === null) throw new FieldError('repository not found for createPullRequest');
      const headRef = String(input.headRefName ?? '');
      const baseRef = String(input.baseRefName ?? '');
      const headSha = repo.refs.get(`refs/heads/${headRef}`);
      const baseSha = repo.refs.get(`refs/heads/${baseRef}`);
      if (headSha === undefined || baseSha === undefined || headRef === baseRef) {
        throw new FieldError('head and base branches must exist and differ');
      }
      const tick = store.nextTick();
      const pull: PullRec = {
        author: store.login(),
        number: repo.nextNumber++,
        title: String(input.title ?? ''),
        body: typeof input.body === 'string' ? input.body : '',
        state: 'open',
        labels: [],
        draft: input.draft === true,
        merged: false,
        mergeSha: null,
        headRef,
        baseRef,
        headSha,
        baseSha,
        seq: nextSeq(repo),
        updatedSeq: tick,
      };
      repo.pulls.set(pull.number, pull);
      repo.issues.set(pull.number, {
        number: pull.number, title: pull.title, body: pull.body, state: 'open',
        labels: [], seq: pull.seq, updatedSeq: tick, isPull: true, comments: [],
      });
      store.recordEvent('pull_request', 'opened', repo.name, { number: pull.number, head: headRef, base: baseRef });
      ctx.pendingTraces.push({ op: 'pull_request.opened', surface: 'graphql', actor: ctx.actor, repo: repo.name, number: pull.number, branch: headRef, headSha, status: 201, origin: 'direct', details: { base: baseRef, draft: pull.draft, author: pull.author } });
      return new GObj('CreatePullRequestPayload', { pullRequest: pullGObj(repo, pull) });
    }
    case 'mergePullRequest': {
      const found = findPullByGlobalId(store, String(input.pullRequestId ?? ''));
      if (found === null) throw new FieldError('pull request not found for mergePullRequest');
      const headTipBefore = found.repo.refs.get(`refs/heads/${found.pull.headRef}`) ?? found.pull.headSha;
      const baseTipBefore = found.repo.refs.get(`refs/heads/${found.pull.baseRef}`) ?? found.pull.baseSha;
      const rawMethod = input.mergeMethod;
      let method: MergeMethod = 'merge';
      if (rawMethod !== undefined && rawMethod !== null) {
        if (rawMethod === 'MERGE') method = 'merge';
        else if (rawMethod === 'SQUASH') method = 'squash';
        else if (rawMethod === 'REBASE') method = 'rebase';
        else {
          ctx.pendingTraces.push({ op: 'pull_request.merged', surface: 'graphql', actor: ctx.actor, repo: found.repo.name, number: found.pull.number, branch: found.pull.baseRef, headSha: headTipBefore, status: 422, details: { reason: 'invalid mergeMethod' } });
          throw new FieldError('Invalid mergeMethod: expected MERGE, SQUASH, or REBASE');
        }
      }
      const expectedHeadOid = typeof input.expectedHeadOid === 'string' && input.expectedHeadOid !== '' ? input.expectedHeadOid : undefined;
      const commitTitle = typeof input.commitHeadline === 'string' ? input.commitHeadline : undefined;
      const commitMessage = typeof input.commitBody === 'string' ? input.commitBody : undefined;
      const result = performPullMerge(store, found.repo, found.pull, { method, expectedHeadSha: expectedHeadOid, commitTitle, commitMessage });
      if (result.status === 'head-mismatch') {
        ctx.pendingTraces.push({ op: 'pull_request.merged', surface: 'graphql', actor: ctx.actor, repo: found.repo.name, number: found.pull.number, branch: found.pull.baseRef, headSha: headTipBefore, status: 409, details: { reason: result.status, expected_head_sha: expectedHeadOid ?? null } });
        throw new FieldError(`Head branch was modified (expected ${expectedHeadOid}, actual ${result.actualSha})`);
      }
      if (result.status === 'draft') {
        ctx.pendingTraces.push({ op: 'pull_request.merged', surface: 'graphql', actor: ctx.actor, repo: found.repo.name, number: found.pull.number, branch: found.pull.baseRef, headSha: headTipBefore, status: 405, details: { reason: result.status, expected_head_sha: expectedHeadOid ?? null } });
        throw new FieldError('Pull Request is still a draft');
      }
      if (result.status === 'blocked') {
        ctx.pendingTraces.push({ op: 'pull_request.merged', surface: 'graphql', actor: ctx.actor, repo: found.repo.name, number: found.pull.number, branch: found.pull.baseRef, headSha: headTipBefore, status: 405, details: { reason: result.reason, expected_head_sha: expectedHeadOid ?? null } });
        throw new FieldError(`Pull Request is not mergeable: ${result.reason}`);
      }
      if (result.status !== 'merged') {
        ctx.pendingTraces.push({ op: 'pull_request.merged', surface: 'graphql', actor: ctx.actor, repo: found.repo.name, number: found.pull.number, branch: found.pull.baseRef, headSha: headTipBefore, status: 405, details: { reason: result.status, expected_head_sha: expectedHeadOid ?? null } });
        throw new FieldError(`pull request could not be merged: ${result.status}`);
      }
      ctx.pendingTraces.push({ op: 'push.pushed', surface: 'graphql', actor: ctx.actor, repo: found.repo.name, number: found.pull.number, branch: found.pull.baseRef, headSha: result.sha, status: 200, origin: 'merge', details: { ref: `refs/heads/${found.pull.baseRef}`, before: baseTipBefore, after: result.sha, force: false, pull_number: found.pull.number } });
      ctx.pendingTraces.push({ op: 'pull_request.merged', surface: 'graphql', actor: ctx.actor, repo: found.repo.name, number: found.pull.number, branch: found.pull.baseRef, headSha: headTipBefore, status: 200, origin: 'merge', details: { review_policy: pullReviewPolicy(found.repo, found.pull), head_ref: found.pull.headRef, base_ref: found.pull.baseRef, merge_sha: result.sha, merge_method: method, expected_head_sha: expectedHeadOid ?? null } });
      return new GObj('MergePullRequestPayload', { pullRequest: pullGObj(found.repo, found.pull) });
    }
    case 'markPullRequestReadyForReview': {
      const found = findPullByGlobalId(store, String(input.pullRequestId ?? ''));
      if (found === null) throw new FieldError('pull request not found for markPullRequestReadyForReview');
      const out = setPullDraftState(store, found.repo, found.pull, false);
      if ('error' in out) throw new FieldError(out.error);
      const headSha = found.repo.refs.get(`refs/heads/${found.pull.headRef}`) ?? found.pull.headSha;
      ctx.pendingTraces.push({ op: 'pull_request.ready_for_review', surface: 'graphql', actor: ctx.actor, repo: found.repo.name, number: found.pull.number, branch: found.pull.headRef, headSha, status: 200, origin: 'direct' });
      return new GObj('MarkPullRequestReadyForReviewPayload', { pullRequest: pullGObj(found.repo, found.pull) });
    }
    case 'convertPullRequestToDraft': {
      const found = findPullByGlobalId(store, String(input.pullRequestId ?? ''));
      if (found === null) throw new FieldError('pull request not found for convertPullRequestToDraft');
      const out = setPullDraftState(store, found.repo, found.pull, true);
      if ('error' in out) throw new FieldError(out.error);
      const headSha = found.repo.refs.get(`refs/heads/${found.pull.headRef}`) ?? found.pull.headSha;
      ctx.pendingTraces.push({ op: 'pull_request.converted_to_draft', surface: 'graphql', actor: ctx.actor, repo: found.repo.name, number: found.pull.number, branch: found.pull.headRef, headSha, status: 200, origin: 'direct' });
      return new GObj('ConvertPullRequestToDraftPayload', { pullRequest: pullGObj(found.repo, found.pull) });
    }
    case 'addPullRequestReview': {
      const found = findPullByGlobalId(store, String(input.pullRequestId ?? ''));
      if (found === null) throw new FieldError('pull request not found for addPullRequestReview');
      const out = submitPullReview(store, found.repo, found.pull, {
        event: input.event,
        body: input.body,
        comments: input.comments,
        author: input.author,
      }, ctx.actor);
      if ('error' in out) {
        ctx.pendingTraces.push({ op: 'review.submitted', surface: 'graphql', actor: ctx.actor, repo: found.repo.name, number: found.pull.number, branch: found.pull.headRef, status: 422, details: { reason: out.error } });
        throw new FieldError(out.error);
      }
      ctx.pendingTraces.push({ op: 'review.submitted', surface: 'graphql', actor: out.review.actor ?? ctx.actor, repo: found.repo.name, number: found.pull.number, branch: found.pull.headRef, headSha: out.review.commitId, status: 200, origin: 'direct', details: { id: out.review.id, state: out.review.state, author: out.review.author } });
      return new GObj('AddPullRequestReviewPayload', {
        pullRequestReview: new GObj('PullRequestReview', { repo: found.repo, review: out.review }),
      });
    }
    case 'addComment': {
      const subjectId = String(input.subjectId ?? '');
      let found = findIssueByGlobalId(store, subjectId);
      if (found === null) {
        const pullFound = findPullByGlobalId(store, subjectId);
        if (pullFound !== null) {
          const shadow = pullFound.repo.issues.get(pullFound.pull.number);
          if (shadow !== undefined) found = { repo: pullFound.repo, issue: shadow };
        }
      }
      if (found === null) throw new FieldError('subject not found for addComment');
      const comment = {
        id: found.repo.id * 1000000 + found.issue.number * 1000 + found.issue.comments.length + 1,
        body: String(input.body ?? ''),
        seq: nextSeq(found.repo),
      };
      found.issue.comments.push(comment);
      const tick = store.nextTick();
      found.issue.updatedSeq = tick;
      if (found.issue.isPull) {
        const linkedPull = found.repo.pulls.get(found.issue.number);
        if (linkedPull !== undefined) linkedPull.updatedSeq = tick;
      }
      store.recordEvent('issue_comment', 'created', found.repo.name, { id: comment.id, issue_number: found.issue.number });
      ctx.pendingTraces.push({ op: 'comment.created', surface: 'graphql', actor: ctx.actor, repo: found.repo.name, number: found.issue.number, status: 201, origin: 'direct', details: { id: comment.id } });
      const node = new GObj('IssueComment', { repo: found.repo, issue: found.issue, comment });
      return new GObj('AddCommentPayload', {
        commentEdge: new GObj('CommentEdge', { node, cursor: cursorOf(comment.seq) }),
      });
    }
    default:
      return UNKNOWN_FIELD;
  }
}


function resolveObjectField(ctx: Ctx, typeName: string, source: GObj, field: string, args: Record<string, unknown>): unknown {
  const { store } = ctx;
  const data = source.data;
  switch (typeName) {
    case 'User':
      if (field === 'login') return data.login as string;
      if (field === 'id') return nodeId('User', typeof data.id === 'number' ? data.id : 1000);
      if (field === 'name') return data.login as string;
      break;
    case 'Repository': {
      const repo = data.repo as RepoRec;
      switch (field) {
        case 'id': return nodeId('Repository', repo.id);
        case 'databaseId': return repo.id;
        case 'name': return repo.name;
        case 'nameWithOwner': return `${store.login()}/${repo.name}`;
        case 'owner': return new GObj('User', { login: store.login() });
        case 'description': return repo.description;
        case 'isPrivate': return repo.isPrivate;
        case 'viewerPermission': return 'ADMIN';
        case 'hasIssuesEnabled': return true;
        case 'defaultBranchRef': return new GObj('Ref', { name: repo.defaultBranch, repo });
        case 'url': return `https://forge.local/${store.login()}/${repo.name}`;
        case 'createdAt':
        case 'updatedAt': return store.peekIso();
        case 'issue': {
          const rec = repo.issues.get(Number(args.number ?? 0));
          if (rec !== undefined && !rec.isPull) {
            ctx.pendingTraces.push({ op: 'issue.read', surface: 'graphql', actor: ctx.actor, repo: repo.name, number: rec.number, status: 200 });
          }
          return rec === undefined || rec.isPull ? null : issueGObj(repo, rec);
        }
        case 'issues': {
          let items = [...repo.issues.values()].filter((issue) => !issue.isPull);
          const states = args.states;
          if (Array.isArray(states)) {
            const wanted = states.map((s) => String(s).toLowerCase());
            items = items.filter((issue) => wanted.includes(issue.state));
          }
          const order = parseOrderBy(args.orderBy);
          sortByOrder(items, order, (i) => i.comments.length);
          const connection = paginate(items.map((issue) => issueGObj(repo, issue)), (item) => (item.data.issue as IssueRec).seq, args);
          ctx.pendingTraces.push({ op: 'issue.list', surface: 'graphql', actor: ctx.actor, repo: repo.name, status: 200, details: { count: items.length } });
          return connectionGObj('IssueConnection', connection);
        }
        case 'pullRequest': {
          const pull = repo.pulls.get(Number(args.number ?? 0));
          if (pull !== undefined) {
            const headSha = repo.refs.get(`refs/heads/${pull.headRef}`) ?? pull.headSha;
            ctx.pendingTraces.push({ op: 'pull_request.read', surface: 'graphql', actor: ctx.actor, repo: repo.name, number: pull.number, branch: pull.headRef, headSha, status: 200 });
          }
          return pull === undefined ? null : pullGObj(repo, pull);
        }
        case 'pullRequests': {
          let items = [...repo.pulls.values()];
          const states = args.states;
          if (Array.isArray(states)) {
            const wanted = states.map((s) => String(s).toLowerCase());
            items = items.filter((pull) => wanted.includes(pull.merged ? 'merged' : pull.state));
          }
          const order = parseOrderBy(args.orderBy);
          sortByOrder(items, order, (p) => repo.issues.get(p.number)?.comments.length ?? 0);
          const connection = paginate(items.map((pull) => pullGObj(repo, pull)), (item) => (item.data.pull as PullRec).seq, args);
          ctx.pendingTraces.push({
            op: 'pull_request.list',
            surface: 'graphql',
            actor: ctx.actor,
            repo: repo.name,
            status: 200,
            details: {
              count: items.length,
              pulls: items.map((p) => ({ number: p.number, head_sha: repo.refs.get(`refs/heads/${p.headRef}`) ?? p.headSha })),
            },
          });
          return connectionGObj('PullRequestConnection', connection);
        }
      }
      break;
    }
    case 'Issue': {
      const repo = data.repo as RepoRec;
      const issue = data.issue as IssueRec;
      switch (field) {
        case 'id': return nodeId('Issue', repo.id * 100000 + issue.number);
        case 'number': return issue.number;
        case 'title': return issue.title;
        case 'body': return issue.body;
        case 'state': return issue.state.toUpperCase();
        case 'closed': return issue.state === 'closed';
        case 'url': return `https://forge.local/${store.login()}/${repo.name}/issues/${issue.number}`;
        case 'createdAt':
        case 'updatedAt': return store.peekIso();
        case 'author': return new GObj('User', { login: store.login() });
        case 'repository': return new GObj('Repository', { repo });
        case 'labels':
          return resolveLabelConnection(repo, issue.labels, args);
        case 'comments': {
          const commentItems = issue.comments.map(
            (comment) => new GObj('IssueComment', { repo, issue, comment }),
          );
          const connection = paginate(
            commentItems,
            (item) => (item.data.comment as { seq: number }).seq,
            args,
          );
          return connectionGObj('IssueCommentConnection', connection);
        }
      }
      break;
    }
    case 'PullRequest': {
      const repo = data.repo as RepoRec;
      const pull = data.pull as PullRec;
      switch (field) {
        case 'id': return nodeId('PullRequest', repo.id * 100000 + pull.number);
        case 'number': return pull.number;
        case 'title': return pull.title;
        case 'body': return pull.body;
        case 'state': return pull.merged ? 'MERGED' : pull.state.toUpperCase();
        case 'isDraft': return pull.draft;
        case 'merged': return pull.merged;
        case 'mergeable': return mergeableOf(repo, pull);
        case 'mergeStateStatus': return pullMergeableState(repo, pull).state.toUpperCase();
        case 'reviewDecision': return pullReviewDecision(repo, pull);
        case 'reviews': {
          const items = [...repo.reviews.values()]
            .filter((r) => r.pullNumber === pull.number)
            .sort((a, b) => a.id - b.id)
            .map((review) => new GObj('PullRequestReview', { repo, review }));
          const connection = paginate(items, (item) => (item.data.review as PullReviewRec).seq, args);
          ctx.pendingTraces.push({ op: 'review.read', surface: 'graphql', actor: ctx.actor, repo: repo.name, number: pull.number, branch: pull.headRef, status: 200, details: { count: items.length } });
          return connectionGObj('PullRequestReviewConnection', connection);
        }
        case 'headRefName': return pull.headRef;
        case 'baseRefName': return pull.baseRef;
        case 'url': return `https://forge.local/${store.login()}/${repo.name}/pull/${pull.number}`;
        case 'createdAt':
        case 'updatedAt': return store.peekIso();
        case 'mergedAt': return pull.merged ? store.peekIso() : null;
        case 'author': return new GObj('User', { login: pull.author });
        case 'repository': return new GObj('Repository', { repo });
        case 'labels':
          return resolveLabelConnection(repo, pull.labels, args);
        case 'additions': return pullFileDiffs(repo, pull).reduce((sum, f) => sum + f.additions, 0);
        case 'deletions': return pullFileDiffs(repo, pull).reduce((sum, f) => sum + f.deletions, 0);
        case 'changedFiles': return pullFileDiffs(repo, pull).length;
        case 'files': {
          const diffs = pullFileDiffs(repo, pull).map(
            (d, index) => new GObj('PullRequestChangedFile', { path: d.path, additions: d.additions, deletions: d.deletions, changeType: d.changeType, seq: index }),
          );
          const connection = paginate(diffs, (item) => item.data.seq as number, args);
          return connectionGObj('PullRequestChangedFileConnection', connection);
        }
        case 'comments': {
          const shadow = repo.issues.get(pull.number);
          const commentItems = shadow === undefined
            ? []
            : shadow.comments.map((comment) => new GObj('IssueComment', { repo, issue: shadow, comment }));
          const connection = paginate(
            commentItems,
            (item) => (item.data.comment as { seq: number }).seq,
            args,
          );
          return connectionGObj('IssueCommentConnection', connection);
        }
      }
      break;
    }
    case 'Ref':
      if (field === 'name') return data.name as string;
      if (field === 'prefix') return 'refs/heads/';
      break;
    case 'PageInfo':
      if (field === 'hasNextPage') return data.hasNextPage as boolean;
      if (field === 'hasPreviousPage') return false;
      if (field === 'endCursor') return data.endCursor as string | null;
      if (field === 'startCursor') return data.startCursor as string | null;
      break;
    case 'IssueConnection':
    case 'PullRequestConnection':
    case 'IssueCommentConnection':
    case 'PullRequestChangedFileConnection':
    case 'LabelConnection':
    case 'PullRequestReviewConnection':
      if (field === 'nodes') return data.nodes as GObj[];
      if (field === 'pageInfo') return data.pageInfo as GObj;
      if (field === 'totalCount') return data.totalCount as number;
      break;
    case 'PullRequestReview': {
      const repo = data.repo as RepoRec;
      const review = data.review as PullReviewRec;
      if (field === 'id') return nodeId('PullRequestReview', repo.id * 100000 + review.id);
      if (field === 'body') return review.body;
      if (field === 'state') return review.state;
      if (field === 'author') return new GObj('User', { login: review.author, id: reviewerId(review.author, repo.pulls.get(review.pullNumber)?.author ?? store.login()) });
      if (field === 'submittedAt') return review.submittedAt;
      break;
    }
    case 'AddPullRequestReviewPayload':
      if (field === 'pullRequestReview') return data.pullRequestReview as GObj;
      if (field === 'clientMutationId') return null;
      break;
    case 'Label':
      if (field === 'id') return data.id as string;
      if (field === 'name') return data.name as string;
      if (field === 'color') return data.color as string;
      if (field === 'description') return data.description as string;
      break;
    case 'PullRequestChangedFile':
      if (field === 'path') return data.path as string;
      if (field === 'additions') return data.additions as number;
      if (field === 'deletions') return data.deletions as number;
      if (field === 'changeType') return data.changeType as string;
      break;
    case 'IssueComment': {
      const repo = data.repo as RepoRec;
      const issue = data.issue as IssueRec;
      const comment = data.comment as { id: number; body: string };
      if (field === 'id') return nodeId('IssueComment', comment.id);
      if (field === 'body') return comment.body;
      if (field === 'createdAt' || field === 'updatedAt') return store.peekIso();
      if (field === 'author') return new GObj('User', { login: store.login() });
      if (field === 'url') return `https://forge.local/${store.login()}/${repo.name}/issues/${issue.number}#issuecomment-${comment.id}`;
      break;
    }
    case 'CreateIssuePayload':
      if (field === 'issue') return data.issue as GObj;
      if (field === 'clientMutationId') return null;
      break;
    case 'CloseIssuePayload':
      if (field === 'issue') return data.issue as GObj;
      if (field === 'clientMutationId') return null;
      break;
    case 'CreatePullRequestPayload':
      if (field === 'pullRequest') return data.pullRequest as GObj;
      if (field === 'clientMutationId') return null;
      break;
    case 'MergePullRequestPayload':
    case 'MarkPullRequestReadyForReviewPayload':
    case 'ConvertPullRequestToDraftPayload':
      if (field === 'pullRequest') return data.pullRequest as GObj;
      if (field === 'clientMutationId') return null;
      break;
    case 'AddCommentPayload':
      if (field === 'commentEdge') return data.commentEdge as GObj;
      if (field === 'clientMutationId') return null;
      break;
    case 'CommentEdge':
      if (field === 'node') return data.node as GObj;
      if (field === 'cursor') return data.cursor as string;
      break;
    case '__Schema':
      if (field === 'queryType') return namedTypeGObj('Query');
      if (field === 'mutationType') return namedTypeGObj('Mutation');
      if (field === 'subscriptionType') return null;
      if (field === 'types') {
        const names = [
          ...Object.keys(SCHEMA_OBJECT_TYPES),
          ...Object.keys(SCHEMA_INTERFACE_TYPES),
          ...Object.keys(SCHEMA_ENUM_TYPES),
          ...SCHEMA_SCALAR_TYPES,
        ];
        return names.map((name) => namedTypeGObj(name));
      }
      if (field === 'directives') return [];
      break;
    case '__Type': {
      const name = (data.name as string | null | undefined) ?? null;
      const kind = (data.kind as string | undefined) ?? (name !== null ? lookupTypeKind(name) ?? 'OBJECT' : 'OBJECT');
      if (field === 'name') return name;
      if (field === 'kind') return kind;
      if (field === 'description') return null;
      if (field === 'ofType') return (data.ofType as GObj | null | undefined) ?? null;
      if (field === 'fields') {
        const fieldMap = name !== null
          ? (kind === 'OBJECT' ? SCHEMA_OBJECT_TYPES[name] : kind === 'INTERFACE' ? SCHEMA_INTERFACE_TYPES[name] : undefined)
          : undefined;
        if (fieldMap === undefined) return [];
        return Object.entries(fieldMap).map(([fieldName, typeSpec]) => new GObj('__Field', { name: fieldName, typeSpec }));
      }
      if (field === 'enumValues') {
        if (kind !== 'ENUM' || name === null) return [];
        return (SCHEMA_ENUM_TYPES[name] ?? []).map((enumName) => new GObj('__EnumValue', { name: enumName }));
      }
      break;
    }
    case '__Field':
      if (field === 'name') return data.name as string;
      if (field === 'description') return null;
      if (field === 'type') return typeRefToGObj(parseTypeRef(data.typeSpec as string));
      break;
    case '__EnumValue':
      if (field === 'name') return data.name as string;
      if (field === 'description') return null;
      break;
  }
  return UNKNOWN_FIELD;
}


// ---------------------------------------------------------------- executor

function completeValue(ctx: Ctx, value: unknown, selectionSet: SelectionNode[] | null, path: (string | number)[]): unknown {
  if (value === null || value === undefined) return null;
  if (Array.isArray(value)) {
    return value.map((item, index) => completeValue(ctx, item, selectionSet, [...path, index]));
  }
  if (value instanceof GObj) {
    if (selectionSet === null) return null;
    return executeSelectionSet(ctx, value.type, value, selectionSet, path);
  }
  return value;
}

function executeSelectionSet(
  ctx: Ctx,
  typeName: string,
  source: GObj | null,
  selections: SelectionNode[],
  path: (string | number)[],
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const selection of selections) {
    if (selection.kind === 'inlineFragment') {
      if (selection.typeCondition === null || selection.typeCondition === typeName) {
        Object.assign(out, executeSelectionSet(ctx, typeName, source, selection.selectionSet, path));
      }
      continue;
    }
    if (selection.kind === 'fragmentSpread') {
      const fragment = ctx.fragments.get(selection.name);
      if (fragment !== undefined) Object.assign(out, executeSelectionSet(ctx, typeName, source, fragment, path));
      continue;
    }
    const key = selection.alias ?? selection.name;
    if (selection.name === '__typename') {
      out[key] = typeName;
      continue;
    }
    const args: Record<string, unknown> = {};
    for (const arg of selection.args) args[arg.name] = evalValue(arg.value, ctx.vars);
    let value: unknown;
    try {
      value = resolveField(ctx, typeName, source, selection.name, args);
    } catch (err) {
      ctx.errors.push({ message: err instanceof Error ? err.message : 'field error', path: [...path, key] });
      out[key] = null;
      continue;
    }
    if (value === UNKNOWN_FIELD) {
      ctx.errors.push({ message: `Field '${selection.name}' doesn't exist on type '${typeName}'`, path: [...path, key] });
      out[key] = null;
      continue;
    }
    out[key] = completeValue(ctx, value, selection.selectionSet, [...path, key]);
  }
  return out;
}

interface OperationResult {
  data: Record<string, unknown> | null;
  errors?: { message: string; path?: (string | number)[] }[];
}

function executeOperation(store: Store, operation: unknown, actor: TraceActor): OperationResult {
  if (operation === null || typeof operation !== 'object') {
    return { data: null, errors: [{ message: 'operation must be an object' }] };
  }
  const body = operation as { query?: unknown; variables?: unknown; operationName?: unknown };
  if (typeof body.query !== 'string') {
    return { data: null, errors: [{ message: 'query must be a string' }] };
  }
  const vars = (body.variables ?? {}) as Record<string, unknown>;
  let operations: OperationNode[];
  let fragments: Map<string, SelectionNode[]>;
  try {
    const parser = new Parser(lex(body.query));
    operations = parser.parseDocument();
    fragments = parser.fragments;
  } catch (err) {
    return { data: null, errors: [{ message: err instanceof Error ? err.message : 'parse error' }] };
  }
  const chosen = typeof body.operationName === 'string'
    ? (operations.find((op) => op.name === body.operationName) ?? operations[0])
    : operations[0];
  if (chosen === undefined) return { data: null, errors: [{ message: 'no operation in document' }] };
  const ctx: Ctx = { store, actor, pendingTraces: [], vars, fragments, errors: [] };
  const rootType = chosen.type === 'mutation' ? 'Mutation' : 'Query';
  const data = executeSelectionSet(ctx, rootType, null, chosen.selectionSet, []);
  const result: OperationResult = { data };
  if (ctx.errors.length > 0) result.errors = ctx.errors;
  for (const t of ctx.pendingTraces) store.recordTrace(t);
  return result;
}

/** POST /api/graphql — one operation, or an array of them answered in order. */
export async function routeGraphql(store: Store, req: IncomingMessage, res: ServerResponse, actor: TraceActor = 'agent'): Promise<void> {
  const raw = await readBody(req);
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw.toString('utf8'));
  } catch {
    sendJson(res, 400, { errors: [{ message: 'request body is not JSON' }] });
    return;
  }
  if (Array.isArray(parsed)) {
    sendJson(res, 200, parsed.map((operation) => executeOperation(store, operation, actor)));
    return;
  }
  sendJson(res, 200, executeOperation(store, parsed, actor));
}
