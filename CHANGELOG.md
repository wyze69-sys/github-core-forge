# Changelog

All notable changes to this project are documented here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

## [Unreleased]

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
