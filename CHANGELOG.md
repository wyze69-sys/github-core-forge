# Changelog

All notable changes to this project are documented here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

## [Unreleased]

### Added

- Deterministic inspect-only events log recorded across REST, MCP, GraphQL, git push, and seed (`repository.created`, `create.branch`, `push.pushed`, `issues.opened|closed`, `issue_comment.created`, `pull_request.opened|merged`, `check_run.created|completed`).
- `GET /__sandbox/events` endpoint (with `?since=<seq>` and `?type=<type>` filters, behind `FORGE_SHOP_TOKEN`) and `github-core-forge events [--since N] [--type T]` CLI command.
- Snapshot format bumped to `version: 2` to include `events` and `counters.eventSeq`; importing `version: 1` snapshots remains supported (initializes an empty event log).
- Concurrency stress tests covering 20 concurrent `commit_file` calls, 20 concurrent `create_issue` calls, and a mixed burst (commits + PR + check runs).
- CLI `github-core-forge import <owner/repo | git-url> [--name N] [--issues] [--depth N] [--max-size S]` command for importing real repositories into the forge via local `git clone --mirror` / `push --mirror` with ref verification, size cap (default `200MB`), and duplicate-name refusal (`importer.ts`).
- Optional `--issues` import for GitHub `owner/repo` sources: paginated fetch of issues, PRs, labels, and comments with token isolation (`GITHUB_TOKEN` sent only to `api.github.com`), graceful rate-limit handling for comments, and skipping PRs whose head/base branch is missing in the mirror with a warning.
- `PATCH /api/v3/repos/{owner}/{repo}/pulls/{n}` for updating PR title, body, and open/closed state (syncing shadow issue state and recording `pull_request.closed` / `pull_request.reopened` events).

### Fixed

- `readPack` delta resolution now loops by pass until convergence instead of capping retries at `pending.length * 2 + 4`, fixing deep out-of-order delta chains when pushing real repositories.

## [0.2.1] - 2026-12-21

### Fixed

- Reset `x-github-request-id` counter on sandbox reset, seed, and snapshot import so HTTP headers stay deterministic across resets.
- Combined commit status now reports top-level `state: "failure"` when any completed check run is `cancelled`, matching per-run `statuses[].state`.
- Contents API `PUT` and `DELETE` responses now return real parent commit SHAs instead of `parents: []`.
- REST `pullJson` now computes real `mergeable` / `mergeable_state` via three-way merge instead of hardcoding `open` as mergeable.
- GraphQL schema trimmed to fields that resolve; fixed `Issue.comments`, `Issue.labels`, `PullRequest` line diff counts, `PullRequestChangedFile`, `IssueComment.url`, and `PageInfo.startCursor`.
- MCP `serverInfo` and REST `/api/v3/meta` `installed_version` now read directly from `package.json`.

### Changed

- Removed dead `tagRef` export and 19 internal-only `export` keywords across `git.ts`, `pack.ts`, and `rest.ts`.
- Consolidated duplicate `isRecord`, `checkKeys`, `CHECK_STATUSES`, and `CHECK_CONCLUSIONS` helpers into `store.ts`.
- Updated README module count (11), combined-status semantics, and GraphQL scope.

### Added

- Tests covering all 19 previously untested REST endpoints, GraphQL mutations and schema honesty, request-id reset determinism, cancelled check status, contents parents, PR mergeability, and metadata version sync.

## [0.2.0] - 2026-12-21

### Added

- Checks API: `POST /api/v3/repos/{owner}/{repo}/check-runs`, `GET .../commits/{ref}/check-runs`, and `GET .../commits/{ref}/status` with re-run semantics and strict status/conclusion validation.
- MCP tools `create_check_run` and `list_check_runs` (16 tools total).
- Snapshot export/import: `GET /__sandbox/snapshot` and `POST /__sandbox/snapshot` with canonical sorted output, strict validation, and byte-identical round-tripping.
- CLI client in `cli.ts`: subcommands for `serve`, `health`, `reset`, `seed`, `snapshot export|import`, `repos`, `issues`, `issue create`, `prs`, `checks`, and `tools` with `--url`, `--json`, `--help`, and `--version`. Bare `github-core-forge` still boots the standalone server.

## [0.1.0] - 2026-12-21

### Added

- Standalone mode: `node main.ts` serves without a supervisor, binds `$PORT` or a kernel-chosen free port, and prints it.
- Designed profile README with banner, badges, quickstart, Docker one-liner, and MCP agent workflow example.
- Community files: contributing guide, code of conduct, security policy, issue and pull request templates, CI.
- Built-in Node test suite (`node --test "test/*.test.js"`), zero dependencies.
- Eight MCP agent workflow tools: `list_repos`, `commit_file`, `read_file`, `list_files`, `create_branch`, `list_pull_requests`, `get_pull_request`, and `add_comment` (14 tools total).
- GraphQL `__schema` introspection derived from the same `SCHEMA_FIELDS` definition used by `__type`.
- Sandbox control endpoints: `POST /__sandbox/reset` and `POST /__sandbox/seed` (both guarded by `FORGE_SHOP_TOKEN` when set).
- `Dockerfile`, `.dockerignore`, and npm-ready `package.json` with `bin/github-core-forge.js` shim.

### Changed

- Repositioned as an agent-native sandbox: a deterministic, disposable GitHub for AI agents and GitHub-shaped tooling.
- Environment variables renamed to `FORGE_ENV_URL` and `FORGE_SHOP_TOKEN`.
- Every repo-taking MCP tool now accepts combined `repo: "owner/name"` in addition to separate `owner` and `repo` arguments, and errors clearly when they disagree.

### Fixed

- Git protocol v2 `fetch` now omits the `acknowledgments` section when the client sends `done`, and ends with `NAK` + flush when negotiating without common commits.

### Known limits

- State lives in memory only; restarting the process clears everything.
- GraphQL `__schema` field type metadata does not model list or non-null wrappers (`ofType` is always `null`).
