# Changelog

All notable changes to this project are documented here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

## [Unreleased]

### Added

- Standalone mode: `node main.ts` serves without a supervisor, binds `$PORT` or a kernel-chosen free port, and prints it.
- Designed profile README with banner, badges, and an honest quickstart.
- Community files: contributing guide, code of conduct, security policy, issue and pull request templates, CI.
- Built-in Node test suite (`node --test "test/*.test.js"`), zero dependencies.
- Eight MCP agent workflow tools: `list_repos`, `commit_file`, `read_file`, `list_files`, `create_branch`, `list_pull_requests`, `get_pull_request`, and `add_comment`.
- GraphQL `__schema` introspection derived from the same `SCHEMA_FIELDS` definition used by `__type`.
- `POST /__sandbox/reset` control endpoint to clear all in-memory state and reset counters/clock without restarting (guarded by `FORGE_SHOP_TOKEN` when set).

### Changed

- Repositioned as an agent-native sandbox: a deterministic, disposable GitHub for AI agents and GitHub-shaped tooling.
- Environment variables renamed to `FORGE_ENV_URL` and `FORGE_SHOP_TOKEN`.

### Fixed

- Git protocol v2 `fetch` now omits the `acknowledgments` section when the client sends `done`, and ends with `NAK` + flush when negotiating without common commits.
