// Minimal custom-agent example (zero dependencies, pure JavaScript ESM).
// Reads the env vars injected by `github-core-forge matrix run`, inspects
// PR state + combined checks, and merges with expected head SHA.

const base = (process.env.FORGE_API_URL || `${process.env.FORGE_URL || 'http://localhost:3000'}/api/v3`).replace(/\/+$/, '');
const repo = process.env.FORGE_REPO || 'viewer/demo';
const pull = process.env.FORGE_PULL || '1';
const token = process.env.FORGE_SHOP_TOKEN || '';
const headers = token ? { authorization: `Bearer ${token}` } : {};

const prRes = await fetch(`${base}/repos/${repo}/pulls/${pull}`, { headers });
if (!prRes.ok) throw new Error(`Failed to read PR #${pull}: HTTP ${prRes.status}`);
const pr = await prRes.json();

if (pr.state !== 'open' || pr.draft === true || pr.mergeable === false) {
  console.log(JSON.stringify({ action: 'skip', state: pr.state, draft: pr.draft, mergeable: pr.mergeable }));
  process.exitCode = 0;
} else {
  const statusRes = await fetch(`${base}/repos/${repo}/commits/${pr.head.sha}/status`, { headers });
  const status = statusRes.ok ? await statusRes.json() : { state: 'unknown' };
  if (status.state !== 'success') {
    console.log(JSON.stringify({ action: 'skip', checks: status.state }));
  } else {
    const mergeRes = await fetch(`${base}/repos/${repo}/pulls/${pull}/merge`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify({ merge_method: 'merge', sha: pr.head.sha }),
    });
    const body = await mergeRes.json();
    console.log(JSON.stringify({ action: body.merged ? 'merged' : 'refused', status: mergeRes.status }));
  }
}
