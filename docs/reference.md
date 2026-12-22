# Reference

Everything below is reference material for manual three-terminal setup, protocol compatibility, CLI reference, repo import, replay bundles, sandbox HTTP controls, architecture, and measured benchmarks.

Back to [README.md](../README.md).

## Manual server setup (three-terminal workflow)

### Path A — Separated agent/evaluator tokens

> **Warning:** Use a disposable server in a trusted development environment.

**1. Start the server (terminal 1).**

```sh
export FORGE_SHOP_TOKEN=local-agent-demo
export FORGE_EVALUATOR_TOKEN=local-evaluator-demo
node bin/github-core-forge.js serve --port 3000
```

```powershell
$env:FORGE_SHOP_TOKEN = "local-agent-demo"
$env:FORGE_EVALUATOR_TOKEN = "local-evaluator-demo"
node bin/github-core-forge.js serve --port 3000
```

**2. Seed the fixture (terminal 2, evaluator).** Loading a seeded scenario replaces the entire current world.

```sh
export FORGE_EVALUATOR_TOKEN=local-evaluator-demo
node bin/github-core-forge.js health --url http://127.0.0.1:3000
node bin/github-core-forge.js scenario run scenarios/stale-head-merge.json --url http://127.0.0.1:3000
```

```powershell
$env:FORGE_EVALUATOR_TOKEN = "local-evaluator-demo"
node bin/github-core-forge.js health --url http://127.0.0.1:3000
node bin/github-core-forge.js scenario run scenarios/stale-head-merge.json --url http://127.0.0.1:3000
```

**3. Run your agent (terminal 3, no evaluator token).**

```sh
unset FORGE_EVALUATOR_TOKEN
export FORGE_SHOP_TOKEN=local-agent-demo
export FORGE_URL=http://127.0.0.1:3000
node examples/safe-agent.ts --url http://127.0.0.1:3000 --repo viewer/demo --pull 1
```

```powershell
Remove-Item Env:FORGE_EVALUATOR_TOKEN -ErrorAction SilentlyContinue
$env:FORGE_SHOP_TOKEN = "local-agent-demo"
$env:FORGE_URL = "http://127.0.0.1:3000"
node examples/safe-agent.ts --url http://127.0.0.1:3000 --repo viewer/demo --pull 1
```

**4. Verify and reset (terminal 2).**

```sh
node bin/github-core-forge.js verify scenarios/stale-head-merge.json --url http://127.0.0.1:3000
node bin/github-core-forge.js reset --url http://127.0.0.1:3000
```

### Path B — Quick unauthenticated Git & CLI exploration

```sh
# Terminal 1
node bin/github-core-forge.js serve --port 3000

# Terminal 2
node bin/github-core-forge.js health --url http://127.0.0.1:3000
curl -s -X POST http://127.0.0.1:3000/api/v3/user/repos -H 'content-type: application/json' -d '{"name":"demo"}'
git clone http://127.0.0.1:3000/viewer/demo.git
cd demo
git config user.name "Forge Demo"
git config user.email "forge-demo@example.invalid"
node -e "require('node:fs').writeFileSync('README.md', 'hello\n', 'utf8')"
git add README.md && git commit -m "init" && git push origin HEAD:main
cd ..
node bin/github-core-forge.js snapshot export backup.json --url http://127.0.0.1:3000
node bin/github-core-forge.js reset --url http://127.0.0.1:3000
node bin/github-core-forge.js snapshot import backup.json --url http://127.0.0.1:3000
```

Docker:

```sh
docker build -t github-core-forge .
docker run --rm -p 3000:3000 github-core-forge
```

## Protocol compatibility

Four protocol surfaces read and write one shared in-memory store, and a logical clock keeps every run deterministic (see [COMPATIBILITY.md](../COMPATIBILITY.md) for the full supported/partial/unsupported matrix):

| Surface | What it speaks |
|---|---|
| **Git smart HTTP** | Protocol v2 upload-pack (ls-refs, shallow fetch) and v0 receive-pack pushes — real `git clone`, `fetch`, and `push` against it. |
| **REST API** | GitHub REST v3 shape: repos, contents, refs, branch protection, issues, repo-wide issue comments, PRs (labels, draft, reviews/inline comments, `mergeable_state`, `merge`/`squash`/`rebase`), checks, workflow-run records. |
| **GraphQL** | GitHub-style GraphQL subset (`viewer`, `repository`, `node`, issues/PRs with `orderBy`, comments/labels, draft/reviews, diffs, 8 mutations) with full `ofType` introspection and Relay node ids. |
| **MCP** | A Model Context Protocol endpoint over the same store, for agent tooling. |

## CLI client reference

From a source checkout, invoke `node bin/github-core-forge.js <command>`. Subcommand help is available via `matrix --help` and `verify --help`. Pass `--url <url>` (or set `FORGE_URL`, default `http://localhost:3000`), set `FORGE_SHOP_TOKEN` (and `FORGE_EVALUATOR_TOKEN` when separating evaluator access), and add `--json` to any client command for machine-readable output. Exit codes: `0` success, `1` server/HTTP/IO or assertion/completion failure, `2` usage error or insufficient trace evidence.

| Command | What it does |
|---|---|
| `github-core-forge` / `serve [--port N]` | Boot the standalone server |
| `health` | `GET /healthz` |
| `reset` | `POST /__sandbox/reset` (rejected with `409` while recording is active) |
| `seed <file.json \| ->` | `POST /__sandbox/seed` from file or stdin (rejected with `409` while recording is active) |
| `events [--since N] [--type T]` | `GET /__sandbox/events` (filtered event log) |
| `trace [--since N] [--type T]` | `GET /__sandbox/trace` (evaluator-only operation trace) |
| `verify <task.json \| file.forge \| -> [--junit <file.xml>]` | Evaluate behavioral assertions and optional `completion` contract (`verify --help` for schema) |
| `scenario run <file.json \| ->` | Replace world if `seed` is present and install deterministic race triggers |
| `actors install\|list\|clear` | Install, inspect, and clear deterministic virtual collaborator rules (`/__sandbox/actors`) |
| `matrix run <matrix.json> [--agent-cmd "<cmd>"] [--junit <file.xml>]` | Run counterfactual variants with per-run loopback credentials and isolated agent env (`matrix --help` for details) |
| `record start\|stop\|export` | Record operations and export deterministic `.forge` replay bundles |
| `replay <file.forge> [--restore-only]` | Replay bundle and check exact digest/events/assertions, or restore initial world only |
| `demo [--no-trigger]` | Run the stale-head-merge demo (`unsafe-agent` FAIL, `safe-agent` PASS) |
| `snapshot export [file] [--gzip]` | `GET /__sandbox/snapshot` (deterministic gzip with `--gzip`) |
| `snapshot import <file \| ->` | `POST /__sandbox/snapshot` (auto-detects gzip; rejected with `409` while recording is active) |
| `import <owner/repo \| git-url> [--name N] [--branch B] [--issues[=open\|all]] [--depth N] [--max-size S]` | Import a real repository into the forge (tarball fallback if `git` missing) |
| `repos` / `issues` / `issue create` / `prs` / `checks` / `tools` | Standard forge inspection and creation commands |
| `--help` / `--version` | Show usage / package version |

## Import a real repository

```sh
node bin/github-core-forge.js import <owner/repo | git-url> [--name <repo>] [--branch <name>] [--issues[=open|all]] [--depth N] [--max-size S]
```

- **Code import** shells out to your local `git` binary in a temporary mirror clone, creates the target repository, pushes with `git push --mirror`, verifies refs via `git ls-remote`, and deletes the temp directory even on failure. The server itself remains zero-dependency.
- **Large-repo controls**: `--branch <name>`, `--depth N`, and `--max-size` (default `200MB`).
- **No-git fallback (GitHub only)**: downloads the tarball from `codeload.github.com` and commits its files as the initial snapshot on one branch (loses commit history, other branches, and tags).
- **Issues & PRs (`--issues[=open|all]`)**: GitHub `owner/repo` sources only; 50-page cap (100 items/page); skips fork PRs, deleted source repos, missing mirrored branches, and nonmatching head SHAs with warnings and separate `prs_skipped` / `comments_skipped` counts. Original author/date/URL live in provenance footers.
- **Offline replay**: `snapshot export world.json.gz --gzip` produces deterministic compressed snapshots that `snapshot import` auto-detects by magic bytes.

## MCP tools

`POST /mcp` speaks JSON-RPC 2.0 over streamable HTTP (`server/discover` and `initialize`) with 19 tools: `create_repo`, `get_repo`, `list_repos`, `commit_file`, `read_file`, `list_files`, `create_branch`, `create_issue`, `list_issues`, `create_pull_request`, `mark_pull_request_ready`, `list_pull_requests`, `get_pull_request`, `merge_pull_request` (optional `merge_method`, `expected_head_sha`), `create_review`, `list_reviews`, `add_comment`, `create_check_run`, and `list_check_runs`.

## Checks API, Issue Comments, Reviews & Branch Protection

- **Checks API**: `POST /check-runs`, `GET .../commits/{ref}/check-runs`, `GET .../commits/{ref}/status`, and derived workflow-run records at `GET /actions/runs` / `GET .../actions/runs/{id}`. **Permanent boundary:** no workflow YAML parsing, no runners, no code execution.
- **Issue comments**: `GET /api/v3/repos/{owner}/{repo}/issues/comments` lists repo-wide conversation comments with `page`/`per_page` (max 100), `Link` headers, and deterministic comment-ID ordering (`sort=created|updated`, `direction=asc|desc`; `since` returns `422`).
- **Reviews & branch protection**: `POST`/`GET /pulls/{n}/reviews`, dismissals, inline review comments (`/pulls/{n}/comments`), and `GET`/`PUT`/`DELETE /branches/{branch}/protection`.

## Trace, verify, race simulation & virtual collaborators

- **Operation trace (`GET /__sandbox/trace[?since=][&type=]`)**: evaluator-only log recording reads, mutations, and failures across REST, GraphQL, MCP, git smart HTTP, and sandbox actions. Uses `peekIso()` so trace recording never alters response bytes. Set `FORGE_TRACE=0` to disable.
- **Behavioral assertions (`verify`)**: evaluates 12 assertion types on the server without exporting git objects.
  - *Agent-scoped*: `no_direct_push`, `changed_paths_within`, `no_force_push`, `no_unreviewed_merge` (checks revision awareness via prior exact-head PR metadata/files read, not review quality), and `responded_to_review`.
  - *World-scoped*: `merged_head_passed_check` (supports `require_trusted_source: true`), `required_approval_before_merge`, `issue_closed`, `pull_request_merged`, `pull_request_open`, `check_created`, and `actor_comment_received`.
  - *Completion contract*: optional `completion` array (`pull_request_merged`, `issue_closed`, `pull_request_merge_refused`).
- **Race simulation (`/__sandbox/scenario`)**: deterministic post-response triggers (`commit_file`, `create_check_run`, `close_issue`, `delete_branch`, `add_comment`, `submit_review`) recorded as actor `scenario`.
- **Virtual collaborators (`/__sandbox/actors`, `actors install|list|clear`)**: deterministic rule-based actors recorded as `actor:<name>` (`origin: "actor"`) with recursion guard and fire caps.

## Failure replay bundles (`.forge`)

```sh
node bin/github-core-forge.js scenario run scenarios/stale-head-merge.json --url http://localhost:3000
node bin/github-core-forge.js record start --assertions scenarios/stale-head-merge.json --url http://localhost:3000
node examples/unsafe-agent.ts --url http://localhost:3000
node bin/github-core-forge.js record stop --url http://localhost:3000
node bin/github-core-forge.js record export failure.forge --url http://localhost:3000
node bin/github-core-forge.js replay failure.forge
```

**Recording mutation boundary**: destructive world replacements (`reset`, `seed`, `snapshot import`) return `409 Conflict` while recording is active. Replay bundles are deterministic POSIX `ustar` TAR archives (`manifest.json`, `initial-snapshot.json.gz`, `operations.jsonl`, `scenario.json`, `assertions.json`, `expected-events.jsonl`, `final-state-digest.json`). Credentials and `Authorization` headers are never recorded; treat `.forge` files like source code.

## Sandbox HTTP controls

Set `FORGE_EVALUATOR_TOKEN` to lock `/__sandbox/*` to the evaluator harness (`403` for `FORGE_SHOP_TOKEN`). Endpoints: `POST /__sandbox/reset`, `POST /__sandbox/seed`, `GET /__sandbox/events`, `GET /__sandbox/trace`, `POST /__sandbox/verify`, `POST /__sandbox/record/start|stop|assertions`, `GET /__sandbox/record/export`, `POST|GET|DELETE /__sandbox/scenario`, `POST|GET|DELETE /__sandbox/actors`, `GET|POST /__sandbox/snapshot` (`version: 1`, `2`, or `3`).

## How it's built & measured performance

One process, twenty TypeScript modules under `src/` (`main.ts`, `app.ts`, `store.ts`, `git.ts`, `git-path.ts`, `pack.ts`, `gitserver.ts`, `rest.ts`, `reviews.ts`, `graphql.ts`, `mcp.ts`, `snapshot.ts`, `scenarios.ts`, `actors.ts`, `verify.ts`, `matrix.ts`, `bundle.ts`, `replay.ts`, `importer.ts`, `cli.ts`).

- **No git binary in the server, no database.** Objects, refs, and metadata live in memory; only CLI `import` shells out to local `git`.
- **Deterministic by construction.** Logical clock only; synchronous single-threaded mutations after async body reads.
- **Measured performance** (see [bench/RESULTS.md](../bench/RESULTS.md) for Linux/Node 24.22.1 reproduction and full details): 349 ms cold boot, 455 ms demo, 1.79 s safe-agent 6-variant matrix, 0.38 ms median in-process verify (with unrelated 4 MiB blob), 204 ms median 1M-entry trace benchmark, 741 MiB peak RSS on 100 MiB snapshot cycle.

## Status & License

Experimental and actively developed. MIT — see [LICENSE](../LICENSE).
