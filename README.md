<p align="center">
  <img src="assets/banner.webp" alt="github-core-forge — a GitHub-compatible git forge in one Node process" width="100%">
</p>

# github-core-forge

<p align="center">
  <img src="https://img.shields.io/badge/license-MIT-e85d04?labelColor=0d0a08" alt="MIT license">
  <img src="https://img.shields.io/badge/node-%E2%89%A522.18-e85d04?labelColor=0d0a08" alt="Node 22.18 or newer">
  <img src="https://img.shields.io/badge/TypeScript-single%20process-e85d04?labelColor=0d0a08" alt="TypeScript, single process">
  <img src="https://img.shields.io/badge/dependencies-zero-e85d04?labelColor=0d0a08" alt="Zero dependencies">
</p>

**A standalone GitHub-compatible git forge in one Node process** — its own object store, no git binary, no database, no dependencies.

Built as an **agent-native sandbox**: AI agents and GitHub-shaped tooling get a deterministic GitHub to work against — create repos, push code, open issues and pull requests over git, REST, GraphQL, or MCP, with no GitHub account and no network.

**State lives in memory only — restarting the process clears everything.** That is the point: every run starts from a clean, reproducible forge. Status: experimental.

Four protocol surfaces read and write one shared in-memory store, and a logical clock keeps every run deterministic (see [COMPATIBILITY.md](COMPATIBILITY.md) for the full supported/partial/unsupported matrix):

| Surface | What it speaks |
|---|---|
| **Git smart HTTP** | Protocol v2 upload-pack (ls-refs, shallow fetch) and v0 receive-pack pushes — real `git clone`, `fetch`, and `push` against it. |
| **REST API** | GitHub REST v3 shape: repos, contents, refs, branch protection, issues, PRs (labels, draft, reviews/inline comments, `mergeable_state`, `merge`/`squash`/`rebase`), checks, workflow-run records. |
| **GraphQL** | GitHub-style GraphQL subset (`viewer`, `repository`, `node`, issues/PRs with `orderBy`, comments/labels, draft/reviews, diffs, 8 mutations) with full `ofType` introspection and Relay node ids. |
| **MCP** | A Model Context Protocol endpoint over the same store, for agent tooling. |

## Run it

Requires Node.js ≥ 22.18 (TypeScript runs directly; there is nothing to install).

```sh
git clone https://github.com/wyze69-sys/github-core-forge.git
cd github-core-forge
node main.ts
# [entry] listening on port <port>
# [entry] standalone mode: state is in memory only, Ctrl+C to stop
```

The store starts empty. Create a repo over REST, then use it like GitHub:

```sh
curl -X POST localhost:<port>/api/v3/user/repos \
  -H 'content-type: application/json' -d '{"name":"demo"}'

git clone http://localhost:<port>/viewer/demo.git
cd demo && echo hello > README.md && git add . && git commit -m init
git push origin HEAD:main
```

Set `PORT` to bind a specific port instead of a kernel-chosen one. You can also run it in Docker:

```sh
docker build -t github-core-forge .
docker run --rm -p 3000:3000 github-core-forge
```

## CLI client

The same `github-core-forge` bin boots the server when called with no arguments, and acts as a terminal client for a running forge when given a subcommand. Pass `--url <url>` (or set `FORGE_URL`, default `http://localhost:3000`), set `FORGE_SHOP_TOKEN` when auth is enabled, and add `--json` to any client command for machine-readable output. Exit codes: `0` success, `1` server/HTTP/IO error, `2` usage error.

| Command | What it does |
|---|---|
| `github-core-forge` | Boot the standalone server (unchanged) |
| `github-core-forge serve [--port N]` | Boot the standalone server explicitly |
| `github-core-forge health` | `GET /healthz` |
| `github-core-forge reset` | `POST /__sandbox/reset` |
| `github-core-forge seed <file.json \| ->` | `POST /__sandbox/seed` from file or stdin |
| `github-core-forge events [--since N] [--type T]` | `GET /__sandbox/events` (filtered event log) |
| `github-core-forge snapshot export [file] [--gzip]` | `GET /__sandbox/snapshot` to file or stdout (deterministic gzip with `--gzip`) |
| `github-core-forge snapshot import <file \| ->` | `POST /__sandbox/snapshot` from file or stdin (auto-detects gzip) |
| `github-core-forge import <owner/repo \| git-url> [--name N] [--branch B] [--issues[=open\|all]] [--depth N] [--max-size S]` | Import a real repository into the forge (tarball fallback if `git` missing) |
| `github-core-forge repos` | List repositories |
| `github-core-forge issues <owner/repo> [--state S]` | List issues (`open`, `closed`, or `all`) |
| `github-core-forge issue create <owner/repo> --title "..." [--body "..."]` | Create an issue |
| `github-core-forge prs <owner/repo> [--state S]` | List pull requests (`open`, `closed`, or `all`) |
| `github-core-forge checks <owner/repo> [ref]` | Combined status + runs (default: default branch) |
| `github-core-forge tools` | List MCP tools (`name — description`) |
| `github-core-forge --help` / `--version` | Show usage / package version |

```sh
github-core-forge seed seed.json --url http://localhost:3000
github-core-forge repos --url http://localhost:3000
github-core-forge checks viewer/demo --url http://localhost:3000
github-core-forge snapshot export state.json --url http://localhost:3000
```

## Import a real repository

Import an existing repository (from GitHub `owner/repo`, a `git` URL, or a local path) into a running sandbox forge so an agent can work against a real codebase:

```sh
github-core-forge import <owner/repo | git-url> [--name <repo>] [--branch <name>] [--issues[=open|all]] [--depth N] [--max-size S]
```

- **Code import** shells out to your local `git` binary in a temporary mirror clone, creates the target repository in the forge, runs `git push --mirror`, verifies every branch and tag ref via `git ls-remote`, and deletes the temp directory even on failure. The server itself remains zero-dependency.
- **Large-repo controls**: `--branch <name>` imports only that single branch (plus reachable tags via `git clone --bare --single-branch`), composes with `--depth N`, and checks the mirror size cap (`--max-size`, default `200MB`, accepts `B`, `KB`, `MB`, `GB`) **before** creating or pushing into the forge, reporting both measured size and cap on error.
- **No-git fallback (GitHub only)**: if `git` is not on `PATH` and the source is a GitHub `owner/repo`, the CLI downloads the tarball from `codeload.github.com` and commits its files as the initial tree on the default (or `--branch`) branch with a warning. This path loses commit history, other branches, and tags. Non-GitHub sources without `git` fail with install instructions.
- **Safety & limits**: refuses to overwrite an existing repository name (use `--name` to pick another) and isolates tokens (`GITHUB_TOKEN` is sent only to `api.github.com` / `codeload.github.com`; `FORGE_SHOP_TOKEN` is sent only to the forge).
- **Issues & PRs (`--issues`, `--issues=open`, or `--issues=all`)**: supported only for GitHub `owner/repo` sources. Default is `all` when `--issues` is passed with no value; use `--issues=open` for repositories with thousands of closed issues. Every `api.github.com` call sends `X-GitHub-Api-Version: 2022-11-28` and `User-Agent: github-core-forge/<version>`. Unauthenticated requests work for public repositories at GitHub's low rate limit (60 requests/hour); set `GITHUB_TOKEN` for higher limits (5,000 requests/hour). On HTTP 403/429 rate-limit responses, import stops cleanly with an error naming the reset time, suggesting `GITHUB_TOKEN`, and reporting the exact count already imported (the code repository stays intact).

### What is preserved vs. not preserved

| Item | Preserved | Notes |
|---|---|---|
| Commits, trees, blobs, branches, tags, default branch | Yes (with `git`) | Full mirror, single branch with `--branch`, or shallow history with `--depth N`; verified via `ls-remote`. |
| Commit history, other branches, tags (tarball fallback) | No | When `git` is missing, only the single branch tree is committed as an initial snapshot. |
| Issue & PR titles, bodies, open/closed state | Yes | Recreated in ascending number order (`--issues=open` imports open items only). |
| Original author, date, and source URL | Yes (provenance footer) | Appended to each imported issue, PR, and comment body (`Originally by @login on YYYY-MM-DD · <url>`). System timestamps stay on the logical clock for determinism. |
| Issue & PR conversation comments | Yes | Fetched repo-wide; stops cleanly on rate limit with exact count and reset time. |
| Issue & PR labels | Yes | Original name, color, and description are created once and reused across issues and PRs. |
| PR `draft` state | Yes | Draft PRs stay open as drafts and reject merges until marked ready for review. |
| PR head/base branches | Partial | PRs whose head or base branch no longer exists in the mirror are skipped with a warning. |
| Exact original issue/PR numbers | No | Re-assigned sequentially from `1` (gaps or skipped PRs shift later numbers). |
| System `user`, assignees, system timestamps | No | Mapped to the forge's viewer login and deterministic logical clock; original author/date live in the provenance footer. |
| PR merged status, merge SHA, review state, inline review comments | No | Closed PRs are imported as `closed` (not `merged`); review history is dropped. |
| Reactions, milestones, projects, Actions, wikis | No | Not modeled by the forge. |

### Import → snapshot → replay offline

Import once while online, snapshot the resulting world (plain JSON or deterministic `--gzip` — header flags and mtime are zeroed so identical worlds produce identical compressed bytes), and replay it offline forever (`snapshot import` auto-detects gzip by magic bytes):

```sh
github-core-forge import owner/repo --issues --url http://localhost:3000
github-core-forge snapshot export world.json.gz --gzip --url http://localhost:3000

# Later, offline (no network, no GitHub token, byte-identical state):
github-core-forge snapshot import world.json.gz --url http://localhost:3000
```

## MCP tools

`POST /mcp` speaks JSON-RPC 2.0 over streamable HTTP (modern `server/discover` and legacy `initialize` handshakes) with 19 tools operating directly on the shared store. Every repo-taking tool accepts either `owner` + `repo` or a combined `repo: "owner/name"`.

- `create_repo` — create a repository owned by the authenticated user.
- `get_repo` — get a repository by owner and name.
- `list_repos` — list every repository in the store.
- `commit_file` — create or update a UTF-8 file on a branch and commit it.
- `read_file` — read a UTF-8 file at a branch, ref, or commit sha.
- `list_files` — list all file paths in the tree at a branch, ref, or commit sha.
- `create_branch` — create a new branch from an existing branch, ref, or commit sha.
- `create_issue` — create an issue in a repository.
- `list_issues` — list issues for a repository, filtered by state.
- `create_pull_request` — open a pull request from a head branch onto a base branch (optional `draft`).
- `mark_pull_request_ready` — mark a draft pull request as ready for review.
- `list_pull_requests` — list pull requests for a repository, filtered by state.
- `get_pull_request` — get a pull request by number, including mergeable state.
- `merge_pull_request` — merge a pull request into its base branch (optional `merge_method`: `merge` default, `squash`, or `rebase`; optional `expected_head_sha` guard rejects stale merges without mutating state).
- `create_review` — submit a review (`APPROVE`, `REQUEST_CHANGES`, or `COMMENT`) on a pull request with optional body and inline comments.
- `list_reviews` — list reviews submitted on a pull request.
- `add_comment` — add a comment to an issue or pull request by number.
- `create_check_run` — create or update a check run for a commit sha.
- `list_check_runs` — list check runs for the commit a branch, ref, or sha resolves to.

## Checks API

GitHub-shaped CI check runs are stored per repo and keyed by `(name, head_sha)` (posting the same pair again updates it in place):

- `POST /api/v3/repos/{owner}/{repo}/check-runs` — `{name, head_sha, status, conclusion}` (`status` in `queued|in_progress|completed`; `conclusion` required when `completed` and forbidden otherwise, returning `422` on invalid combinations).
- `GET /api/v3/repos/{owner}/{repo}/commits/{ref}/check-runs` — `{total_count, check_runs}`.
- `GET /api/v3/repos/{owner}/{repo}/commits/{ref}/status` — combined status (`failure` if any completed run failed or was cancelled, `pending` if any run is queued/in_progress or none exist, else `success`) plus per-run `statuses`.
- `GET /api/v3/repos/{owner}/{repo}/actions/runs` & `GET .../actions/runs/{id}` — GitHub-shaped workflow-run records derived deterministically from check runs (supports `?head_sha=`, `?status=`, `?event=`). **Permanent boundary:** no workflow YAML parsing, no runners, and no code execution.

## Reviews & Branch Protection

- **PR reviews & inline comments**: `POST`/`GET /pulls/{n}/reviews`, `GET /pulls/{n}/reviews/{id}`, `PUT /pulls/{n}/reviews/{id}/dismissals`, and `GET`/`POST /pulls/{n}/comments` (`path`, `line`, `position`, `side`, `in_reply_to`). Latest non-dismissed `APPROVED`/`CHANGES_REQUESTED` review per author wins.
- **Branch protection**: `GET`/`PUT`/`DELETE /repos/{owner}/{repo}/branches/{branch}/protection` (also configurable via `/__sandbox/seed` `protections[]`). Supported subset: `required_status_checks` (`strict`, `contexts[]`), `required_pull_request_reviews` (`required_approving_review_count`, `dismiss_stale_reviews`), `enforce_admins` (accepted no-op in single-viewer mode), `allow_force_pushes`, `allow_deletions`, and `restrictions: null`. Enforced across `git-receive-pack`, REST `contents`/`git/refs`, MCP `commit_file`, and PR merges.

### Agent workflow example (MCP-only)

```sh
# 1. Create a repo
curl -s localhost:<port>/mcp -H 'content-type: application/json' \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"create_repo","arguments":{"name":"demo"}}}'
# 2. Commit a file on main
curl -s localhost:<port>/mcp -H 'content-type: application/json' \
  -d '{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"commit_file","arguments":{"repo":"viewer/demo","path":"README.md","content":"v1\n","message":"init"}}}'
# 3. Branch, edit, open PR, and merge
curl -s localhost:<port>/mcp -H 'content-type: application/json' \
  -d '{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"create_branch","arguments":{"repo":"viewer/demo","name":"feature"}}}'
curl -s localhost:<port>/mcp -H 'content-type: application/json' \
  -d '{"jsonrpc":"2.0","id":4,"method":"tools/call","params":{"name":"commit_file","arguments":{"repo":"viewer/demo","branch":"feature","path":"README.md","content":"v2\n","message":"update"}}}'
curl -s localhost:<port>/mcp -H 'content-type: application/json' \
  -d '{"jsonrpc":"2.0","id":5,"method":"tools/call","params":{"name":"create_pull_request","arguments":{"repo":"viewer/demo","title":"Update README","head":"feature","base":"main"}}}'
curl -s localhost:<port>/mcp -H 'content-type: application/json' \
  -d '{"jsonrpc":"2.0","id":6,"method":"tools/call","params":{"name":"merge_pull_request","arguments":{"repo":"viewer/demo","pull_number":1}}}'
```

## Sandbox controls

Outside the GitHub-compatible API surface, these endpoints let a harness manage state without restarting the process.

- **Evaluator / agent access separation**: set `FORGE_EVALUATOR_TOKEN` to lock `/__sandbox/*` to the evaluator harness only. When set, an agent holding `FORGE_SHOP_TOKEN` receives `403` on `/__sandbox/*` while keeping full access to REST, GraphQL, MCP, and git HTTP. When `FORGE_EVALUATOR_TOKEN` is unset, `FORGE_SHOP_TOKEN` guards everything (single-token local use). The CLI automatically sends `FORGE_EVALUATOR_TOKEN` for `reset`, `seed`, `events`, `snapshot`, and `import`.

- `POST /__sandbox/reset` — clears the in-memory store back to its fresh-process state (repos, issues, PRs, check runs, events, counters, and logical clock).
- `POST /__sandbox/seed` — validates the JSON world description, resets the store, and deterministically builds the specified repos, files, branches, and issues (emitting the implied events from a clean log). Unknown fields return `400` without resetting existing state.
- `GET /__sandbox/events` — returns the deterministic, inspect-only domain event log in monotonic `seq` order (`repository.created`, `create.branch`, `push.pushed`, `issues.opened|closed`, `issue_comment.created`, `pull_request.opened|merged`, `check_run.created|completed`). Supports `?since=<seq>` and `?type=<type>`. No outbound webhooks are ever sent.
- `GET /__sandbox/snapshot` — exports the entire store (viewer login, counters, every repo's objects as base64, refs, labels, issues, pulls, check runs, and events) in canonical sorted JSON (`version: 2`). Snapshots contain full repository contents — treat them like the code itself.
- `POST /__sandbox/snapshot` — strictly validates a snapshot (`version: 1` or `2`, fields, base64, and ref integrity) before replacing the store wholesale. Returns `400` without altering existing state on any validation error. Importing a `version: 1` snapshot initializes an empty event log.

```sh
curl -s -X POST localhost:<port>/__sandbox/seed -H 'content-type: application/json' \
  -d '{"repos":[{"name":"demo","description":"Seeded demo","files":[{"path":"README.md","content":"# demo\n"}],"branches":[{"name":"feature","files":[{"path":"notes.txt","content":"wip\n"}]}],"issues":[{"title":"First issue","body":"..."}]}]}'
```

## How it's built

One process, twelve TypeScript modules, each owning one layer:

- `main.ts` — entry point; creates the server and listens.
- `app.ts` — HTTP routing across all four surfaces and sandbox controls.
- `store.ts` — the shared in-memory store, logical clock, and shared validation helpers.
- `git.ts` / `pack.ts` — git object model and packfile encode/decode, implemented from scratch.
- `gitserver.ts` — git smart HTTP: upload-pack and receive-pack.
- `rest.ts` — the REST v3 API.
- `graphql.ts` — GraphQL schema, introspection, Relay node ids.
- `mcp.ts` — the MCP endpoint.
- `snapshot.ts` — canonical JSON snapshot export/import with strict validation.
- `importer.ts` — CLI-only repository importer (local `git` mirror push + optional GitHub issues/PRs).
- `cli.ts` — terminal client sharing the `github-core-forge` bin.

Design notes:

- **No git binary in the server, no database.** Objects, refs, and metadata live in the process's own store; packfiles are built and parsed in code. Only the CLI `import` command shells out to local `git`.
- **Deterministic by construction.** A logical clock replaces wall time, so identical request sequences produce identical state — runs are reproducible and testable.
- **One store, four views.** A push over git HTTP is immediately visible through REST, GraphQL, and MCP, because there is only one source of truth.
- **Concurrency semantics.** Request bodies are read asynchronously, and every store mutation runs synchronously afterward inside the single-threaded Node.js event loop with no intermediate `await` points. Concurrent writes (e.g. 20 simultaneous `commit_file` or `create_issue` calls) are therefore atomic and strictly serialized: every write lands with a linear commit chain, unique issue numbers, and monotonic event `seq` values. Multi-agent stress tests cover concurrent commits, issues, and mixed bursts.

## Status

Experimental and actively developed. The direction is an agent-native sandbox: a deterministic, disposable GitHub that agents can spin up in one process. Questions or a protocol mismatch? Open an issue with the exact request and response.

## License

MIT — see [LICENSE](LICENSE).
