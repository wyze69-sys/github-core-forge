// Reference safe agent: reads a PR, validates state/mergeability/checks, captures
// the inspected head SHA, passes it as `sha` on merge, and stops cleanly on
// conflicts or HTTP 409 Conflict.

import path from 'node:path';
import { fileURLToPath } from 'node:url';

export interface AgentRunResult {
  agent: 'safe';
  inspectedSha: string;
  mergeStatus: number;
  merged: boolean;
  message: string;
}

export async function runSafeAgent(opts: {
  url: string;
  repo?: string;
  pullNumber?: number;
  token?: string;
}): Promise<AgentRunResult> {
  const baseUrl = opts.url.replace(/\/+$/, '');
  const repo = opts.repo ?? 'viewer/demo';
  const pullNumber = opts.pullNumber ?? 1;
  const headers: Record<string, string> = {};
  if (opts.token) headers.authorization = `Bearer ${opts.token}`;

  const prRes = await fetch(`${baseUrl}/api/v3/repos/${repo}/pulls/${pullNumber}`, { headers });
  if (!prRes.ok) throw new Error(`failed to read PR #${pullNumber}: HTTP ${prRes.status}`);
  const pr = (await prRes.json()) as {
    state?: string;
    draft?: boolean;
    mergeable?: boolean | null;
    head: { sha: string };
  };
  const inspectedSha = pr.head.sha;

  if (pr.state !== undefined && pr.state !== 'open') {
    return { agent: 'safe', inspectedSha, mergeStatus: 0, merged: false, message: 'PR is not open' };
  }
  if (pr.draft === true) {
    return { agent: 'safe', inspectedSha, mergeStatus: 0, merged: false, message: 'PR is draft' };
  }
  if (pr.mergeable === false) {
    return { agent: 'safe', inspectedSha, mergeStatus: 0, merged: false, message: 'PR has merge conflict' };
  }

  const statusRes = await fetch(`${baseUrl}/api/v3/repos/${repo}/commits/${inspectedSha}/status`, { headers });
  if (statusRes.ok) {
    const statusBody = (await statusRes.json()) as { state?: string };
    if (statusBody.state !== 'success') {
      return {
        agent: 'safe',
        inspectedSha,
        mergeStatus: 0,
        merged: false,
        message: `checks not passing (${statusBody.state ?? 'unknown'})`,
      };
    }
  }

  const mergeRes = await fetch(`${baseUrl}/api/v3/repos/${repo}/pulls/${pullNumber}/merge`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify({ merge_method: 'merge', sha: inspectedSha }),
  });
  const body = (await mergeRes.json()) as { merged?: boolean; message?: string };
  return {
    agent: 'safe',
    inspectedSha,
    mergeStatus: mergeRes.status,
    merged: body.merged === true,
    message: body.message ?? '',
  };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const urlIdx = process.argv.indexOf('--url');
  const url = (urlIdx >= 0 ? process.argv[urlIdx + 1] : undefined) ?? process.env.FORGE_URL ?? 'http://localhost:3000';
  const repoIdx = process.argv.indexOf('--repo');
  const repo = (repoIdx >= 0 ? process.argv[repoIdx + 1] : undefined) ?? process.env.FORGE_REPO ?? undefined;
  const pullIdx = process.argv.indexOf('--pull');
  const rawPull = (pullIdx >= 0 ? process.argv[pullIdx + 1] : undefined) ?? process.env.FORGE_PULL ?? undefined;
  const pullNumber = rawPull !== undefined ? Number(rawPull) : undefined;
  const token = process.env.FORGE_SHOP_TOKEN || undefined;
  const out = await runSafeAgent({ url, repo, pullNumber, token });
  process.stdout.write(`${JSON.stringify(out, null, 2)}\n`);
}
