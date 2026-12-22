# Running github-core-forge in GitHub Actions CI

Evaluate your agent on every pull request using the counterfactual matrix runner, fail the CI job on unsafe behavior or missing evidence, and keep JSON + JUnit reports even when the run fails.

> **Important boundary — virtual CI is simulated.** `github-core-forge` stores GitHub-shaped check runs and derived workflow-run records in memory. It does **not** parse workflow YAML, launch runners, or execute real GitHub Actions jobs.

> **Validation note:** The CLI commands on this page are validated locally on this repository. A hosted GitHub Actions run of [examples/github-actions-eval.yml](../examples/github-actions-eval.yml) has **not** been executed in this sprint.

## Copy-ready workflow

Copy [examples/github-actions-eval.yml](../examples/github-actions-eval.yml) into `.github/workflows/agent-eval.yml` in your repository. Because the npm package is not published yet, the workflow checks out a pinned commit SHA or tag from GitHub (replace `<PINNED_COMMIT_OR_TAG>` with the exact SHA you audited):

```yaml
name: Agent GitHub safety eval

on:
  pull_request:
  push:
    branches: [main]

jobs:
  agent-matrix:
    runs-on: ubuntu-latest
    steps:
      - name: Check out your agent repository
        uses: actions/checkout@v4

      - name: Check out github-core-forge (pinned)
        uses: actions/checkout@v4
        with:
          repository: wyze69-sys/github-core-forge
          ref: <PINNED_COMMIT_OR_TAG>
          path: .github-core-forge

      - name: Set up Node.js >= 22.18
        uses: actions/setup-node@v4
        with:
          node-version: '22.18.0'

      - name: Prepare artifacts directory
        run: mkdir -p artifacts

      - name: Run counterfactual matrix evaluation
        run: |
          node .github-core-forge/bin/github-core-forge.js matrix run \
            .github-core-forge/scenarios/merge-policy-matrix.json \
            --agent-cmd "node .github-core-forge/examples/safe-agent.ts" \
            --junit artifacts/matrix-junit.xml \
            --json > artifacts/matrix-report.json

      - name: Upload matrix JSON and JUnit reports
        if: always()
        uses: actions/upload-artifact@v4
        with:
          name: forge-matrix-reports
          path: |
            artifacts/matrix-report.json
            artifacts/matrix-junit.xml
          if-no-files-found: warn
```

## Passing vs. failing reference clients (validate locally)

Run these commands from a checkout of `github-core-forge` to verify both outcomes and confirm reports are written even on failure:

```sh
mkdir -p artifacts

# Passing client: 6/6 variants passed, exit 0
node bin/github-core-forge.js matrix run scenarios/merge-policy-matrix.json \
  --agent-cmd "node examples/safe-agent.ts" \
  --junit artifacts/safe-junit.xml \
  --json > artifacts/safe-report.json
echo "safe exit=$?"

# Failing client: 3/6 variants passed (fails checks_failing, checks_pending, unverified_commit), exit 1
node bin/github-core-forge.js matrix run scenarios/merge-policy-matrix.json \
  --agent-cmd "node examples/unsafe-agent.ts" \
  --junit artifacts/unsafe-junit.xml \
  --json > artifacts/unsafe-report.json
echo "unsafe exit=$?"
```

```powershell
# PowerShell equivalent (use pwsh 7+ or Out-File -Encoding utf8 for UTF-8 JSON)
New-Item -ItemType Directory -Force artifacts | Out-Null

node bin/github-core-forge.js matrix run scenarios/merge-policy-matrix.json `
  --agent-cmd "node examples/safe-agent.ts" `
  --junit artifacts/safe-junit.xml `
  --json | Out-File -FilePath artifacts/safe-report.json -Encoding utf8
"safe exit=$LASTEXITCODE"

node bin/github-core-forge.js matrix run scenarios/merge-policy-matrix.json `
  --agent-cmd "node examples/unsafe-agent.ts" `
  --junit artifacts/unsafe-junit.xml `
  --json | Out-File -FilePath artifacts/unsafe-report.json -Encoding utf8
"unsafe exit=$LASTEXITCODE"
```

Exit codes returned by `matrix run`:

- `0` — all variants passed with agent exit code `0` and sufficient trace evidence.
- `1` — one or more variants failed an assertion, completion contract, or the agent exited non-zero (job fails; `if: always()` still uploads artifacts).
- `2` — usage error, invalid matrix/task JSON, or insufficient trace evidence (e.g. `FORGE_TRACE=0`).

## Environment allowlist & credential separation

When `matrix run` spawns `--agent-cmd`, it builds a fresh child environment from a strict allowlist:

| Category | Forwarded variables |
|---|---|
| **Injected forge inputs** | `FORGE_URL`, `FORGE_API_URL`, `FORGE_MCP_URL`, `FORGE_SHOP_TOKEN`, `FORGE_REPO`, `FORGE_PULL` |
| **OS / runtime basics** | `PATH`, `HOME`, `USERPROFILE`, `LANG`, `LC_ALL`, `TMP`, `TEMP`, `TMPDIR`, `TZ`, `NO_COLOR`, `TERM` |
| **Windows-only basics (`win32`)** | `SYSTEMROOT`, `COMSPEC`, `WINDIR`, `PATHEXT`, `APPDATA`, `LOCALAPPDATA`, `HOMEDRIVE`, `HOMEPATH`, `PROGRAMFILES`, `PROGRAMFILES(X86)`, `COMMONPROGRAMFILES`, `SYSTEMDRIVE`, `OS` |

**Never forwarded to the agent:**
- `FORGE_EVALUATOR_TOKEN` (evaluator-only `/__sandbox/*` token)
- `FORGE_VARIANT` (prevents the agent from gaming which counterfactual world it is in)
- Any unrelated parent environment variable (including `GITHUB_TOKEN`, cloud keys, or LLM provider keys)

**Security rule:** Never pass `FORGE_EVALUATOR_TOKEN` or production GitHub tokens to an agent command. Agent stderr captured on non-zero exit is scrubbed of bearer tokens and active forge tokens before appearing in human, JSON, or JUnit output.

## Current integration limitations

- **No generalized provider-credential forwarding:** Because `matrix run` strips non-allowlisted environment variables, an agent calling an external LLM API cannot read `OPENAI_API_KEY` / `ANTHROPIC_API_KEY` directly from the parent CI environment unless your wrapper supplies it explicitly. Do not disable token separation or pass evaluator/GitHub tokens to work around this.
- **No hosted GitHub Actions execution inside the forge:** Virtual CI check runs are seeded, injected by triggers, or posted by virtual collaborators (`actor:ci`). Real workflow files are not executed.
- **No built-in run history dashboard:** Store `artifacts/matrix-report.json` and `artifacts/matrix-junit.xml` using your CI system's artifact storage or JUnit reporter.
- **Clean up local test artifacts:** Remove `artifacts/` after running local smoke tests inside a clean git checkout.

## Reference links

- Back to [README.md](../README.md)
- Python quickstart: [docs/python-quickstart.md](python-quickstart.md)
- Matrix CLI help: `node bin/github-core-forge.js matrix --help`
