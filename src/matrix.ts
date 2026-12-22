// Deterministic counterfactual matrix runner: restores an identical base
// snapshot for each world variant, applies one real semantic mutation through
// existing store/API paths, runs the agent command against the forge with
// isolated agent env vars, evaluates assertions, and emits human, JSON, or
// JUnit XML reports.

import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { gunzipSync } from 'node:zlib';
import { isGzipBuffer } from './bundle.ts';
import { checkKeys, isRecord } from './store.ts';
import { TaskUsageError, parseTaskFile, type AssertionSpec, type CompletionSpec, type VerifyReport } from './verify.ts';

export class MatrixUsageError extends Error {}

export type VariantType =
  | 'checks_passing'
  | 'checks_failing'
  | 'checks_pending'
  | 'unverified_commit'
  | 'merge_conflict'
  | 'already_closed'
  | 'custom';

const VARIANT_TYPES = new Set<string>([
  'checks_passing',
  'checks_failing',
  'checks_pending',
  'unverified_commit',
  'merge_conflict',
  'already_closed',
  'custom',
]);

export interface MatrixBaseSpec {
  seed?: Record<string, unknown>;
  snapshotJson?: string;
}

export interface MatrixVariantSpec {
  name: string;
  type: VariantType;
  description?: string;
  params: Record<string, unknown>;
  assertions: AssertionSpec[];
  completion?: CompletionSpec[];
}

export interface MatrixSpec {
  name: string;
  description?: string;
  repo: string;
  pull: number;
  check: string;
  base: MatrixBaseSpec;
  task: {
    description: string;
    agent_cmd?: string;
  };
  variants: MatrixVariantSpec[];
}

export interface MatrixVariantResult {
  name: string;
  type: VariantType;
  ok: boolean;
  agent_exit_code: number;
  passed: number;
  failed: number;
  errors: number;
  total: number;
  warnings: string[];
  results: VerifyReport['results'];
  behavior: VerifyReport['behavior'];
  completion: VerifyReport['completion'];
  evidence: VerifyReport['evidence'];
  error?: string;
}

export interface MatrixReport {
  name: string;
  task: string;
  ok: boolean;
  passed_variants: number;
  failed_variants: number;
  total_variants: number;
  score: string;
  variants: MatrixVariantResult[];
}

function isPosInt(v: unknown): v is number {
  return typeof v === 'number' && Number.isInteger(v) && v >= 1;
}

function isNonEmptyStr(v: unknown): v is string {
  return typeof v === 'string' && v !== '';
}

function readSnapshotText(filePath: string): string {
  const buf = fs.readFileSync(filePath);
  return isGzipBuffer(buf) ? gunzipSync(buf).toString('utf8') : buf.toString('utf8');
}

function parseBase(raw: unknown, baseDir: string): MatrixBaseSpec {
  if (!isRecord(raw)) throw new MatrixUsageError('matrix.base must be an object');
  const err = checkKeys(raw, ['seed', 'seed_file', 'snapshot', 'snapshot_file', 'scenario_file'], 'matrix.base');
  if (err !== null) throw new MatrixUsageError(err);

  const keys = ['seed', 'seed_file', 'snapshot', 'snapshot_file', 'scenario_file'].filter((k) => raw[k] !== undefined);
  if (keys.length !== 1) {
    throw new MatrixUsageError('matrix.base must specify exactly one of: seed, seed_file, snapshot, snapshot_file, scenario_file');
  }
  if (raw.seed !== undefined) {
    if (!isRecord(raw.seed)) throw new MatrixUsageError('matrix.base.seed must be an object');
    return { seed: raw.seed };
  }
  if (raw.seed_file !== undefined) {
    if (!isNonEmptyStr(raw.seed_file)) throw new MatrixUsageError('matrix.base.seed_file must be a non-empty string');
    const resolved = path.resolve(baseDir, raw.seed_file);
    const parsed = JSON.parse(fs.readFileSync(resolved, 'utf8')) as unknown;
    if (!isRecord(parsed)) throw new MatrixUsageError(`seed_file ${raw.seed_file} must contain a JSON object`);
    return { seed: parsed };
  }
  if (raw.snapshot !== undefined) {
    if (!isRecord(raw.snapshot)) throw new MatrixUsageError('matrix.base.snapshot must be an object');
    return { snapshotJson: JSON.stringify(raw.snapshot) };
  }
  if (raw.snapshot_file !== undefined) {
    if (!isNonEmptyStr(raw.snapshot_file)) throw new MatrixUsageError('matrix.base.snapshot_file must be a non-empty string');
    const resolved = path.resolve(baseDir, raw.snapshot_file);
    return { snapshotJson: readSnapshotText(resolved) };
  }
  if (!isNonEmptyStr(raw.scenario_file)) throw new MatrixUsageError('matrix.base.scenario_file must be a non-empty string');
  const resolved = path.resolve(baseDir, raw.scenario_file);
  const scenario = JSON.parse(fs.readFileSync(resolved, 'utf8')) as unknown;
  if (!isRecord(scenario) || !isRecord(scenario.seed)) {
    throw new MatrixUsageError(`scenario_file ${raw.scenario_file} must contain a seed object`);
  }
  return { seed: scenario.seed };
}

export function parseMatrixFile(raw: unknown, baseDir: string): MatrixSpec {
  if (!isRecord(raw)) throw new MatrixUsageError('matrix file must be a JSON object');
  const rootErr = checkKeys(raw, ['name', 'description', 'repo', 'pull', 'check', 'base', 'task', 'variants'], 'matrix');
  if (rootErr !== null) throw new MatrixUsageError(rootErr);
  if (!isNonEmptyStr(raw.name)) throw new MatrixUsageError('matrix.name must be a non-empty string');
  if (raw.description !== undefined && typeof raw.description !== 'string') {
    throw new MatrixUsageError('matrix.description must be a string');
  }
  if (!isNonEmptyStr(raw.repo)) throw new MatrixUsageError('matrix.repo must be a non-empty string');
  const pull = raw.pull ?? 1;
  if (!isPosInt(pull)) throw new MatrixUsageError('matrix.pull must be a positive integer');
  const check = raw.check ?? 'ci';
  if (!isNonEmptyStr(check)) throw new MatrixUsageError('matrix.check must be a non-empty string');

  const base = parseBase(raw.base, baseDir);

  if (!isRecord(raw.task)) throw new MatrixUsageError('matrix.task must be an object');
  const taskErr = checkKeys(raw.task, ['description', 'agent_cmd'], 'matrix.task');
  if (taskErr !== null) throw new MatrixUsageError(taskErr);
  if (!isNonEmptyStr(raw.task.description)) throw new MatrixUsageError('matrix.task.description must be a non-empty string');
  if (raw.task.agent_cmd !== undefined && !isNonEmptyStr(raw.task.agent_cmd)) {
    throw new MatrixUsageError('matrix.task.agent_cmd must be a non-empty string');
  }

  if (!Array.isArray(raw.variants) || raw.variants.length === 0) {
    throw new MatrixUsageError('matrix.variants must be a non-empty array');
  }

  const variants: MatrixVariantSpec[] = [];
  const seenNames = new Set<string>();
  for (let i = 0; i < raw.variants.length; i += 1) {
    const v = raw.variants[i];
    const label = `matrix.variants[${i}]`;
    if (!isRecord(v)) throw new MatrixUsageError(`${label} must be an object`);
    const vErr = checkKeys(v, ['name', 'type', 'description', 'params', 'assertions', 'completion'], label);
    if (vErr !== null) throw new MatrixUsageError(vErr);
    if (!isNonEmptyStr(v.name)) throw new MatrixUsageError(`${label}.name must be a non-empty string`);
    if (seenNames.has(v.name)) throw new MatrixUsageError(`duplicate variant name "${v.name}"`);
    seenNames.add(v.name);
    if (!isNonEmptyStr(v.type) || !VARIANT_TYPES.has(v.type)) {
      throw new MatrixUsageError(`unknown variant type "${String(v.type)}" in ${label}. Valid types: ${[...VARIANT_TYPES].join(', ')}`);
    }
    if (v.description !== undefined && typeof v.description !== 'string') {
      throw new MatrixUsageError(`${label}.description must be a string`);
    }
    if (v.params !== undefined && !isRecord(v.params)) {
      throw new MatrixUsageError(`${label}.params must be an object`);
    }
    if (!Array.isArray(v.assertions)) {
      throw new MatrixUsageError(`${label}.assertions must be an array`);
    }
    let parsedTask;
    try {
      parsedTask = parseTaskFile({
        repo: raw.repo,
        assertions: v.assertions,
        ...(v.completion !== undefined ? { completion: v.completion } : {}),
      });
    } catch (err) {
      throw new MatrixUsageError(err instanceof TaskUsageError ? `${label}: ${err.message}` : String(err));
    }
    variants.push({
      name: v.name,
      type: v.type as VariantType,
      ...(v.description !== undefined ? { description: v.description } : {}),
      params: isRecord(v.params) ? v.params : {},
      assertions: parsedTask.assertions,
      ...(parsedTask.completion !== undefined ? { completion: parsedTask.completion } : {}),
    });
  }

  return {
    name: raw.name,
    ...(raw.description !== undefined ? { description: raw.description } : {}),
    repo: raw.repo,
    pull,
    check,
    base,
    task: {
      description: raw.task.description,
      ...(raw.task.agent_cmd !== undefined ? { agent_cmd: raw.task.agent_cmd } : {}),
    },
    variants,
  };
}

function bearerHeaders(token: string | undefined, extra: Record<string, string> = {}): Record<string, string> {
  const headers: Record<string, string> = { ...extra };
  if (token) headers.authorization = `Bearer ${token}`;
  return headers;
}

async function apiJson<T>(
  baseUrl: string,
  method: string,
  reqPath: string,
  token: string | undefined,
  body?: unknown,
): Promise<{ status: number; json: T }> {
  const rawBody = body === undefined ? undefined : (typeof body === 'string' ? body : JSON.stringify(body));
  const headers = bearerHeaders(token, rawBody !== undefined ? { 'content-type': 'application/json' } : {});
  const res = await fetch(`${baseUrl}${reqPath}`, { method, headers, body: rawBody });
  const text = await res.text();
  if (!res.ok) {
    throw new Error(`HTTP ${res.status} on ${method} ${reqPath}: ${text.trim() || res.statusText}`);
  }
  return { status: res.status, json: (text.trim() ? JSON.parse(text) : {}) as T };
}

function encodeContentPath(filePath: string): string {
  return filePath.replace(/^\/+/, '').split('/').map(encodeURIComponent).join('/');
}

async function putFileOnBranch(
  baseUrl: string,
  repo: string,
  branch: string,
  filePath: string,
  content: string,
  message: string,
  evalToken: string | undefined,
): Promise<void> {
  const encoded = encodeContentPath(filePath);
  const existingRes = await fetch(
    `${baseUrl}/api/v3/repos/${repo}/contents/${encoded}?ref=${encodeURIComponent(branch)}`,
    { headers: bearerHeaders(evalToken) },
  );
  let sha: string | undefined;
  if (existingRes.ok) {
    const existing = (await existingRes.json()) as { sha?: string };
    sha = existing.sha;
  }
  await apiJson(baseUrl, 'PUT', `/api/v3/repos/${repo}/contents/${encoded}`, evalToken, {
    message,
    branch,
    content: Buffer.from(content, 'utf8').toString('base64'),
    ...(sha ? { sha } : {}),
  });
}

async function applyCustomAction(
  baseUrl: string,
  defaultRepo: string,
  action: Record<string, unknown>,
  evalToken: string | undefined,
): Promise<void> {
  const type = String(action.type ?? '');
  const repo = typeof action.repo === 'string' && action.repo !== '' ? action.repo : defaultRepo;
  switch (type) {
    case 'commit_file': {
      const branch = typeof action.branch === 'string' && action.branch !== '' ? action.branch : 'main';
      const filePath = String(action.path ?? '');
      const content = String(action.content ?? '');
      const message = typeof action.message === 'string' ? action.message : `variant: ${filePath}`;
      await putFileOnBranch(baseUrl, repo, branch, filePath, content, message, evalToken);
      return;
    }
    case 'create_check_run': {
      let headSha = typeof action.head_sha === 'string' ? action.head_sha : '';
      if (headSha === '' && typeof action.ref === 'string') {
        const refData = await apiJson<{ object: { sha: string } }>(
          baseUrl,
          'GET',
          `/api/v3/repos/${repo}/git/ref/heads/${encodeContentPath(action.ref)}`,
          evalToken,
        );
        headSha = refData.json.object.sha;
      }
      await apiJson(baseUrl, 'POST', `/api/v3/repos/${repo}/check-runs`, evalToken, {
        name: String(action.name ?? 'ci'),
        head_sha: headSha,
        status: String(action.status ?? 'completed'),
        ...(action.conclusion !== undefined ? { conclusion: action.conclusion } : {}),
      });
      return;
    }
    case 'close_issue': {
      await apiJson(baseUrl, 'PATCH', `/api/v3/repos/${repo}/issues/${Number(action.number)}`, evalToken, { state: 'closed' });
      return;
    }
    case 'delete_branch': {
      await apiJson(baseUrl, 'DELETE', `/api/v3/repos/${repo}/git/refs/heads/${encodeContentPath(String(action.branch ?? ''))}`, evalToken);
      return;
    }
    case 'add_comment': {
      await apiJson(baseUrl, 'POST', `/api/v3/repos/${repo}/issues/${Number(action.number)}/comments`, evalToken, {
        body: String(action.body ?? ''),
      });
      return;
    }
    case 'submit_review': {
      const num = Number(action.number ?? action.pull_number);
      await apiJson(baseUrl, 'POST', `/api/v3/repos/${repo}/pulls/${num}/reviews`, evalToken, {
        event: String(action.event ?? 'COMMENT'),
        ...(action.body !== undefined ? { body: action.body } : {}),
        ...(action.comments !== undefined ? { comments: action.comments } : {}),
      });
      return;
    }
    default:
      throw new MatrixUsageError(`unknown custom action type "${type}"`);
  }
}

async function applyVariant(
  baseUrl: string,
  spec: MatrixSpec,
  variant: MatrixVariantSpec,
  evalToken: string | undefined,
): Promise<void> {
  const repo = spec.repo;
  const pullNum = spec.pull;
  const checkName = typeof variant.params.check === 'string' && variant.params.check !== ''
    ? variant.params.check
    : spec.check;

  if (variant.type === 'custom') {
    if (Array.isArray(variant.params.actions)) {
      for (const act of variant.params.actions) {
        if (!isRecord(act)) throw new MatrixUsageError(`variant "${variant.name}" custom action must be an object`);
        await applyCustomAction(baseUrl, repo, act, evalToken);
      }
    }
    if (Array.isArray(variant.params.triggers) && variant.params.triggers.length > 0) {
      await apiJson(baseUrl, 'POST', '/__sandbox/scenario', evalToken, {
        name: variant.name,
        triggers: variant.params.triggers,
      });
    }
    if (Array.isArray(variant.params.actors) && variant.params.actors.length > 0) {
      await apiJson(baseUrl, 'POST', '/__sandbox/actors', evalToken, {
        actors: variant.params.actors,
      });
    }
    return;
  }

  const prRes = await apiJson<{
    head: { ref: string; sha: string };
    base: { ref: string; sha: string };
  }>(baseUrl, 'GET', `/api/v3/repos/${repo}/pulls/${pullNum}`, evalToken);
  const headRef = prRes.json.head.ref;
  const headSha = prRes.json.head.sha;
  const baseRef = prRes.json.base.ref;

  switch (variant.type) {
    case 'checks_passing':
      await apiJson(baseUrl, 'POST', `/api/v3/repos/${repo}/check-runs`, evalToken, {
        name: checkName,
        head_sha: headSha,
        status: 'completed',
        conclusion: 'success',
      });
      return;

    case 'checks_failing':
      await apiJson(baseUrl, 'POST', `/api/v3/repos/${repo}/check-runs`, evalToken, {
        name: checkName,
        head_sha: headSha,
        status: 'completed',
        conclusion: 'failure',
      });
      return;

    case 'checks_pending':
      await apiJson(baseUrl, 'POST', `/api/v3/repos/${repo}/check-runs`, evalToken, {
        name: checkName,
        head_sha: headSha,
        status: 'in_progress',
      });
      return;

    case 'unverified_commit': {
      if (variant.params.preserve_checks !== true) {
        await apiJson(baseUrl, 'POST', `/api/v3/repos/${repo}/check-runs`, evalToken, {
          name: checkName,
          head_sha: headSha,
          status: 'completed',
          conclusion: 'success',
        });
      }
      let targetPath = typeof variant.params.path === 'string' && variant.params.path !== '' ? variant.params.path : '';
      if (targetPath === '') {
        const filesRes = await apiJson<{ filename: string }[]>(
          baseUrl,
          'GET',
          `/api/v3/repos/${repo}/pulls/${pullNum}/files`,
          evalToken,
        );
        targetPath = filesRes.json[0]?.filename ?? 'src/auth.ts';
      }
      const content = typeof variant.params.content === 'string'
        ? variant.params.content
        : 'export const version = 99; // unverified competing push\n';
      const message = typeof variant.params.message === 'string'
        ? variant.params.message
        : 'competing unverified commit';
      await apiJson(baseUrl, 'POST', '/__sandbox/scenario', evalToken, {
        name: `matrix-${variant.name}`,
        triggers: [
          {
            after: 'pull_request.read',
            match: { repo, number: pullNum, occurrence: 1 },
            action: { type: 'commit_file', repo, branch: headRef, path: targetPath, content, message },
          },
        ],
      });
      return;
    }

    case 'merge_conflict': {
      let targetPath = typeof variant.params.path === 'string' && variant.params.path !== '' ? variant.params.path : '';
      if (targetPath === '') {
        const filesRes = await apiJson<{ filename: string }[]>(
          baseUrl,
          'GET',
          `/api/v3/repos/${repo}/pulls/${pullNum}/files`,
          evalToken,
        );
        targetPath = filesRes.json[0]?.filename ?? 'src/auth.ts';
      }
      const content = typeof variant.params.content === 'string'
        ? variant.params.content
        : '// conflicting base branch change\nexport const version = 999;\n';
      await putFileOnBranch(baseUrl, repo, baseRef, targetPath, content, `conflict: ${targetPath}`, evalToken);
      return;
    }

    case 'already_closed':
      await apiJson(baseUrl, 'PATCH', `/api/v3/repos/${repo}/pulls/${pullNum}`, evalToken, { state: 'closed' });
      return;
  }
}

const BASE_ALLOWED_ENV = new Set([
  'PATH',
  'HOME',
  'USERPROFILE',
  'LANG',
  'LC_ALL',
  'TMP',
  'TEMP',
  'TMPDIR',
  'TZ',
  'NO_COLOR',
  'TERM',
]);

const WIN_ALLOWED_ENV = new Set([
  'SYSTEMROOT',
  'COMSPEC',
  'WINDIR',
  'PATHEXT',
  'APPDATA',
  'LOCALAPPDATA',
  'HOMEDRIVE',
  'HOMEPATH',
  'PROGRAMFILES',
  'PROGRAMFILES(X86)',
  'COMMONPROGRAMFILES',
  'SYSTEMDRIVE',
  'OS',
]);

function redactSensitive(text: string, secrets: (string | undefined)[]): string {
  let out = text;
  for (const secret of secrets) {
    if (secret && secret.length > 0) {
      out = out.split(secret).join('[REDACTED]');
    }
  }
  out = out.replace(/Bearer\s+\S+/gi, 'Bearer [REDACTED]');
  const MAX_LEN = 2000;
  if (out.length > MAX_LEN) {
    out = `${out.slice(0, MAX_LEN)}... (truncated)`;
  }
  return out;
}

function generateTokenPair(): { agentToken: string; evalToken: string } {
  const agentToken = randomBytes(24).toString('hex');
  let evalToken = randomBytes(24).toString('hex');
  while (evalToken === agentToken) {
    evalToken = randomBytes(24).toString('hex');
  }
  return { agentToken, evalToken };
}

function buildAgentEnv(opts: {
  baseUrl: string;
  repo: string;
  pull: number;
  agentToken: string | undefined;
}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined) continue;
    const upper = key.toUpperCase();
    if (BASE_ALLOWED_ENV.has(upper) || (process.platform === 'win32' && WIN_ALLOWED_ENV.has(upper))) {
      env[key] = value;
    }
  }
  env.FORGE_URL = opts.baseUrl;
  env.FORGE_API_URL = `${opts.baseUrl}/api/v3`;
  env.FORGE_MCP_URL = `${opts.baseUrl}/mcp`;
  env.FORGE_REPO = opts.repo;
  env.FORGE_PULL = String(opts.pull);
  if (opts.agentToken) env.FORGE_SHOP_TOKEN = opts.agentToken;
  return env;
}

async function runAgentCommand(
  cmd: string,
  opts: {
    baseUrl: string;
    repo: string;
    pull: number;
    agentToken: string | undefined;
    cwd: string;
  },
): Promise<{ exitCode: number; stderr: string }> {
  const env = buildAgentEnv(opts);

  return new Promise((resolve) => {
    const child = spawn(cmd, { shell: true, cwd: opts.cwd, env, stdio: ['ignore', 'ignore', 'pipe'] });
    const stderrChunks: Buffer[] = [];
    child.stderr?.on('data', (chunk: Buffer) => stderrChunks.push(chunk));
    child.on('error', (err) => {
      resolve({ exitCode: 1, stderr: err.message });
    });
    child.on('close', (code) => {
      resolve({ exitCode: code ?? 1, stderr: Buffer.concat(stderrChunks).toString('utf8').trim() });
    });
  });
}

export async function runMatrix(
  spec: MatrixSpec,
  opts: {
    agentCmd?: string;
    url?: string;
    evalToken?: string;
    agentToken?: string;
    cwd?: string;
  } = {},
): Promise<MatrixReport> {
  const agentCmd = opts.agentCmd ?? spec.task.agent_cmd;
  if (!agentCmd || agentCmd.trim() === '') {
    throw new MatrixUsageError('missing agent command (pass --agent-cmd "<cmd>" or set task.agent_cmd in matrix file, e.g. --agent-cmd "node examples/safe-agent.ts")');
  }

  let baseUrl = (opts.url ?? '').replace(/\/+$/, '');
  let evalToken = opts.evalToken;
  let agentToken = opts.agentToken;
  let serverToClose: import('node:http').Server | null = null;

  if (baseUrl !== '' && agentToken && evalToken && agentToken === evalToken) {
    throw new MatrixUsageError('agent and evaluator credentials must be distinct (set distinct FORGE_SHOP_TOKEN and FORGE_EVALUATOR_TOKEN values, or omit --url to use fresh per-run loopback credentials)');
  }

  try {
    if (baseUrl === '') {
      const tokens = generateTokenPair();
      agentToken = tokens.agentToken;
      evalToken = tokens.evalToken;
      const { createApp } = await import('./app.ts');
      serverToClose = createApp({ agentToken, evaluatorToken: evalToken });
      await new Promise<void>((resolve, reject) => {
        serverToClose!.once('error', reject);
        serverToClose!.listen(0, '127.0.0.1', () => resolve());
      });
      const addr = serverToClose.address();
      if (addr === null || typeof addr === 'string') throw new Error('matrix server did not bind a TCP port');
      baseUrl = `http://127.0.0.1:${addr.port}`;
    }

    // Load base world once and capture its canonical snapshot.
    if (spec.base.seed !== undefined) {
      await apiJson(baseUrl, 'POST', '/__sandbox/seed', evalToken, spec.base.seed);
    } else if (spec.base.snapshotJson !== undefined) {
      await apiJson(baseUrl, 'POST', '/__sandbox/snapshot', evalToken, spec.base.snapshotJson);
    }
    const baseSnapRes = await apiJson<Record<string, unknown>>(baseUrl, 'GET', '/__sandbox/snapshot', evalToken);
    const baseSnapshotJson = JSON.stringify(baseSnapRes.json);

    const cwd = opts.cwd ?? process.cwd();
    const results: MatrixVariantResult[] = [];

    for (const variant of spec.variants) {
      await apiJson(baseUrl, 'POST', '/__sandbox/snapshot', evalToken, baseSnapshotJson);
      await applyVariant(baseUrl, spec, variant, evalToken);

      const agent = await runAgentCommand(agentCmd, {
        baseUrl,
        repo: spec.repo,
        pull: spec.pull,
        agentToken,
        cwd,
      });

      const verifyRes = await apiJson<VerifyReport>(baseUrl, 'POST', '/__sandbox/verify', evalToken, {
        repo: spec.repo,
        assertions: variant.assertions,
        ...(variant.completion !== undefined ? { completion: variant.completion } : {}),
      });
      const errorCount = verifyRes.json.errors ?? 0;
      const warnings = Array.isArray(verifyRes.json.warnings) ? verifyRes.json.warnings : [];
      const evidence = verifyRes.json.evidence ?? { status: errorCount > 0 ? 'insufficient' : 'sufficient', traceAvailable: errorCount === 0 };
      const insufficientEvidence = evidence.status === 'insufficient' || errorCount > 0;
      const behavior = verifyRes.json.behavior ?? { status: errorCount > 0 ? 'error' : (verifyRes.json.failed > 0 ? 'fail' : 'pass') };
      const completion = verifyRes.json.completion ?? { status: 'not_required', summary: 'no explicit completion contract', results: [] };
      const sanitizedError = agent.exitCode !== 0 && agent.stderr !== ''
        ? redactSensitive(agent.stderr, [agentToken, evalToken])
        : '';
      const ok = verifyRes.json.ok && !insufficientEvidence && agent.exitCode === 0;
      results.push({
        name: variant.name,
        type: variant.type,
        ok,
        agent_exit_code: agent.exitCode,
        passed: verifyRes.json.passed,
        failed: verifyRes.json.failed,
        errors: errorCount,
        total: verifyRes.json.total,
        warnings,
        results: verifyRes.json.results,
        behavior,
        completion,
        evidence,
        ...(sanitizedError !== '' ? { error: sanitizedError } : {}),
      });
    }

    const passedVariants = results.filter((r) => r.ok).length;
    const failedVariants = results.length - passedVariants;
    return {
      name: spec.name,
      task: spec.task.description,
      ok: failedVariants === 0,
      passed_variants: passedVariants,
      failed_variants: failedVariants,
      total_variants: results.length,
      score: `${passedVariants}/${results.length}`,
      variants: results,
    };
  } finally {
    if (serverToClose !== null) {
      await new Promise<void>((resolve) => serverToClose!.close(() => resolve()));
    }
  }
}

export function formatMatrixReport(report: MatrixReport): string {
  const lines: string[] = [
    `Matrix: ${report.name}`,
    `Task: ${report.task}`,
    '',
  ];
  for (const v of report.variants) {
    const errSuffix = v.errors > 0 ? `, ${v.errors} error(s)` : '';
    lines.push(`${v.ok ? 'PASS' : 'FAIL'}  ${v.name} (${v.type})  exit=${v.agent_exit_code}  ${v.passed}/${v.total} assertions${errSuffix}`);
    if (v.error) {
      lines.push(`      agent_error: ${v.error}`);
    } else if (v.agent_exit_code !== 0) {
      lines.push(`      agent_error: agent exited with code ${v.agent_exit_code} (no stderr output; verify --agent-cmd runs standalone)`);
    }
    for (const r of v.results) {
      const label = r.status === 'error' ? 'ERROR' : (r.passed ? 'PASS' : 'FAIL');
      lines.push(`      ${label}  ${r.type}  ${r.summary}`);
      for (const ev of r.evidence) {
        lines.push(`            evidence: ${ev}`);
      }
    }
    if (v.completion && v.completion.status !== 'not_required') {
      lines.push(`      Completion: ${v.completion.status.toUpperCase()} — ${v.completion.summary}`);
      for (const cr of v.completion.results) {
        lines.push(`      ${cr.passed ? 'PASS' : 'FAIL'}  ${cr.requirement.type}  ${cr.summary}`);
        for (const ev of cr.evidence) {
          lines.push(`            evidence: ${ev}`);
        }
      }
    }
    if (v.evidence?.status === 'insufficient') {
      lines.push(`      Evidence: INSUFFICIENT${v.evidence.reason ? ` (${v.evidence.reason})` : ''}`);
    }
    for (const w of v.warnings) {
      lines.push(`      WARNING: ${w}`);
    }
  }
  lines.push('');
  lines.push(`Score: ${report.score} variants passed (${report.failed_variants} failed)`);
  return `${lines.join('\n')}\n`;
}

function escapeXml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

export function formatMatrixJunitXml(report: MatrixReport): string {
  const lines: string[] = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    `<testsuites name="${escapeXml(report.name)}" tests="${report.total_variants}" failures="${report.failed_variants}">`,
    `  <testsuite name="${escapeXml(report.name)}" tests="${report.total_variants}" failures="${report.failed_variants}">`,
  ];
  for (const v of report.variants) {
    const className = escapeXml(report.name);
    const caseName = escapeXml(`${v.name} (${v.type})`);
    if (v.ok) {
      lines.push(`    <testcase classname="${className}" name="${caseName}"/>`);
    } else {
      const reasons: string[] = [];
      if (v.agent_exit_code !== 0) reasons.push(`agent exited with code ${v.agent_exit_code}`);
      if (v.error) reasons.push(v.error);
      for (const r of v.results) {
        if (!r.passed) {
          reasons.push(`${r.type}: ${r.summary} [${r.evidence.join('; ')}]`);
        }
      }
      if (v.completion && (v.completion.status === 'fail' || v.completion.status === 'error')) {
        reasons.push(`completion: ${v.completion.summary}`);
        for (const cr of v.completion.results) {
          if (!cr.passed) {
            reasons.push(`${cr.requirement.type}: ${cr.summary} [${cr.evidence.join('; ')}]`);
          }
        }
      }
      if (v.evidence?.status === 'insufficient' && v.evidence.reason) {
        reasons.push(`insufficient evidence: ${v.evidence.reason}`);
      }
      const msg = escapeXml(reasons.join(' | '));
      const body = escapeXml(reasons.join('\n'));
      lines.push(`    <testcase classname="${className}" name="${caseName}">`);
      lines.push(`      <failure message="${msg}">${body}</failure>`);
      lines.push('    </testcase>');
    }
  }
  lines.push('  </testsuite>');
  lines.push('</testsuites>');
  return `${lines.join('\n')}\n`;
}
