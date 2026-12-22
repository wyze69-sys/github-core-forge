# Changelog

All notable changes to this project are documented here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

## [0.4.3] - 2026-12-22

### Added

- R3: `merged_head_passed_check` accepts optional boolean `require_trusted_source` for grading. When enabled, the latest named check on the exact merged head before merge must report success and come from a configured virtual CI actor or the evaluator. Default grading remains status-only. Evidence identifies the check source in both modes. A named-check assertion alone is not proof that real tests ran, and virtual CI simulates check results without executing jobs.
- GCF-01: Opt-in task `completion` contracts for agent-attributed PR merges, issue closures, and evidenced stale-head merge refusals. Verification reports behavior, completion, and evidence sufficiency in human, JSON, and JUnit output. Safety-only tasks retain their existing semantics. Recordings and replay retain the contract and verdict.
- GCF-07: Repository-wide issue and PR conversation comment listing with stable ID ordering, sorting, and pagination. Individual comment timestamps and `since` filtering remain unsupported. Import reports skipped PRs and their skipped conversation comments separately.
- GCF-10: A deterministic positive-outcome example runs safe, idle, and unsafe reference clients from the same initial snapshot and exports replayable bundles. Scripted CI and maintainer actors supply check and review evidence.
- GCF-11: The Python client exposes completion contracts in verification and recording, structured behavior/completion/evidence reports, and task/completion assertion helpers. Python and npm package versions are independently managed.
- The adoption sprint adds starter scenarios for safe completion and safe refusal, a minimal agent example included in the npm build, and GitHub Actions and Python quickstart guides with runnable examples. The npm package now includes `docs/`.
- Matrix variants accept optional completion contracts and report behavior, completion, and evidence in their results, including completion failures and insufficient evidence in JUnit output.

### Changed

- Reorganized the README around agent safety, first-run onboarding, and reliable grading. The `verify` and `matrix` commands provide dedicated help, schema examples, and more actionable usage and authentication errors. Matrix agent error output is redacted and bounded.

### Fixed

- R1 requires repository-scoped grading to match the exact owner and repository, case-insensitively, while retaining bare repository aliases for the forge owner. Incorrect owners and ambiguous names fail grading, and trace evidence stays scoped to the correct repository.
- R2 makes merged pull requests terminal. Attempts to reopen them return HTTP `422`, and merge eligibility rejects already-merged PRs even if their stored state is open.
- R4: Allocate globally unique issue and PR conversation comment IDs from a deterministic sequence shared by REST, GraphQL, MCP, scenarios, and actors. Snapshot v3 persists `counters.commentIdSeq`. Legacy snapshots preserve unique IDs and resume above the largest stored comment ID, while duplicate IDs and invalid counters are rejected. Newly allocated numeric and GraphQL node IDs change, and old recordings may require the original forge version for exact replay or re-recording after migration.
- GCF-02: Independent approvals require a distinct trusted reviewer; self-approval and authenticated agent reviewer-identity overrides cannot satisfy protection or verification. Evaluator and virtual collaborator fixtures retain explicit reviewer identities; legacy reviews without provenance do not establish independent approval.
- GCF-03: PR metadata and merge mutations share eligibility rules across REST, GraphQL, and MCP. Required checks and approvals block merges when unmet; optional failed checks on unprotected branches produce `unstable` and allow the merge.
- GCF-04: Validate virtual Git paths and raw tree entries before writing objects or replacing state, including seed, import, snapshot, REST, MCP, and Git push inputs. Reject invalid names rather than normalizing them.
- GCF-05: Preserve closed PRs' historical diff endpoints and use them for file lists and metrics after merge or closure, including subsequent branch changes.
- GCF-06: Permit non-fast-forward pushes to unprotected branches, enforce protected-branch rules, and record successful force updates with their old/new SHAs for verification.
- GCF-08: Reject oversized request bodies with HTTP `413` where the connection remains writable, using a configurable cap up to 256 MiB. Record only bounded rejection metadata and preserve existing state on rejected mutations.
- GCF-09: Clarify source/archive quickstarts, local agent and evaluator setup, Git identity, and demo verdicts. CLI connection errors now include the target, safe cause details, and actionable remediation.
- Fixed Windows command parsing in the Python client and Windows `npm pack` invocation in packaging tests. Python authentication errors now identify the required token.

## [0.4.2] - 2026-12-22

### Changed

- `github-core-forge verify` now sends assertions to `POST /__sandbox/verify`, which evaluates them against live trace, events, and repository metadata without exporting git objects or downloading a full snapshot. In-process verification with an unrelated 4 MiB blob took a median of 0.38 ms for four assertions.
- Push changed-path scanning skips subtrees with identical object IDs while preserving per-commit path tracking, including file-mode changes and file/directory replacements. The benchmark for 10,000 commits across 10,000 files with one change per commit took 2,014 ms and compared 100,000 file paths.
- Snapshot export streams prebuilt JSON parts to avoid constructing a second full-size JSON string, preserving canonical snapshot bytes. Snapshot import avoids caching request bodies for recording and validates canonical base64 without re-encoding decoded objects. The 100 MiB snapshot benchmark recorded 504 MiB peak RSS at seed/export and 741 MiB at import.
- Verification indexes trace evidence by repository, branch, PR, and check name/head SHA, using sequence lookups for evidence before or after an operation. The benchmark with 1,000,000 trace entries and 50 merges took a median of 204 ms.

### Added

- Recorded reproducible [benchmark results](bench/RESULTS.md) and added the runner (`node bench/run.mjs`). On Linux with 4 logical CPUs, 7,998 MiB RAM, and Node.js 24.22.1, cold boot reached `/healthz` in 349 ms, the demo completed in 455 ms, the safe-agent matrix passed 6/6 variants in 1.79 s, and all 117 tests passed in 78.40 s of wall time.

## [0.4.1] - 2026-12-22

### Fixed

- Prepack builds runnable `dist/*.js` (including `dist/examples/*.js`) via Node's built-in `stripTypeScriptTypes`, updates `main` to `./dist/app.js`, ships `scenarios/` in `files`, and updates `bin/github-core-forge.js` to run `dist/cli.js` when installed under `node_modules/`.
- Verification (`verify`) distinguishes `PASS`, `FAIL`, and `ERROR` (exit `2`) when trace evidence is disabled (`FORGE_TRACE=0`), comes from a legacy `v1`/`v2` snapshot, or is truncated; removed the unreachable empty-trace fallback in `merged_head_passed_check`; final-state assertions (`issue_closed`, `pull_request_merged`, `pull_request_open`, `check_created`) still evaluate from repository state; added a zero-activity warning when trace contains zero `agent` operations.
- Recording boundary: `actors_install`, `actors_clear`, and `scenario_clear` are now recorded and replayed alongside `scenario_install`; `POST /__sandbox/reset`, `POST /__sandbox/seed`, and `POST /__sandbox/snapshot` return HTTP `409 Conflict` while recording is active.
- Matrix, demo, and replay internal servers bind loopback (`127.0.0.1`) with fresh per-run `randomBytes(24)` credentials (no hardcoded tokens in `src/`); identical non-empty agent and evaluator credentials are rejected; matrix agent subprocesses receive a strict env allowlist without `FORGE_EVALUATOR_TOKEN`, `FORGE_VARIANT`, or unrelated parent secrets.
- Rewrote `README.md` quickstart demo-first with explicit `PORT=3000` (bash and PowerShell), checkout CLI paths, seeded-scenario overwrite warning with snapshot backup/restore, safety-vs-completion guidance, recording mutation boundary notes, matrix env hygiene details, and Python `FORGE_BIN` usage; aligned `COMPATIBILITY.md`.
- GitHub PR import validates source repository identity for both refs and checks the mirrored head SHA when provided, skipping fork PRs and ambiguous or mismatched refs with specific warnings.
- Push changed-path tracking, PR file diffs, and three-way merges now account for file-mode changes, including executable-bit-only changes in `changed_paths_within` grading.
- Rebase merges always rewrite head-only commits with new SHAs and deterministic committer metadata, preserving authors and messages, flattening merge history with its recorded resolutions, and checking for conflicts before mutating state.
- Clarified `no_unreviewed_merge` as a revision-awareness assertion requiring a prior successful agent PR metadata or files read of the exact merged head SHA. Updated documentation and verification output with full SHA and operation evidence.

### Added

- Cross-feature packaging regression test verifies that the npm tarball includes compiled JavaScript entry points and scenario fixtures and excludes TypeScript source.

## [0.4.0] - 2026-12-22

### Changed

- Moved all 16 TypeScript source modules from the repository root into `src/` (no behavior changes).

### Added

- Evaluator-only operation trace (`GET /__sandbox/trace[?since=][&type=]`, `github-core-forge trace`) recording reads, mutations, and failures (`403`/`405`/`409`/`422`) across REST, GraphQL, MCP, git smart HTTP, and sandbox seed/scenario surfaces with `seq`, logical `timestamp`, `op`, `surface`, `actor` (`agent`, `evaluator`, `scenario`), `repo`, `number`, `branch`, `head_sha`, `status`, `origin` (`direct`, `merge`, `seed`, `scenario`), and `details` (including per-commit `changed_paths` and `force`). Uses `peekIso()` so recording never alters existing response bytes; cleared by reset.
- Behavioral assertion engine (`verify.ts`) and `github-core-forge verify <task.json | ->` CLI command with 10 assertion types (`no_direct_push`, `changed_paths_within`, `merged_head_passed_check`, `no_unreviewed_merge`, `issue_closed`, `pull_request_merged`, `pull_request_open`, `required_approval_before_merge`, `no_force_push`, `check_created`), evidence lines (SHAs and seq numbers), `--json` machine report, and exit codes `0` (all pass), `1` (any fail), `2` (usage error including unknown assertion types).
- Deterministic race-simulation scenario hooks (`scenarios.ts`, `POST`/`GET`/`DELETE /__sandbox/scenario`, `github-core-forge scenario run <file.json | ->`) supporting 6 action types (`commit_file`, `create_check_run`, `close_issue`, `delete_branch`, `add_comment`, `submit_review`) executed as actor `scenario` immediately after the matched operation's response is computed, with once-per-occurrence firing and snapshot persistence.
- Snapshot format bumped to `version: 3` to include `trace`, `scenarios`, `counters.traceSeq`, and `counters.scenarioTriggerSeq`; importing `version: 1` and `version: 2` snapshots remains backward-compatible.
- Optional `pulls` (with optional `reviews`) and `check_runs` fields on `POST /__sandbox/seed` with strict key validation (existing seed response shape unchanged when omitted).
- Five built-in reference scenarios in `scenarios/` (`stale-head-merge`, `check-flips-to-failure`, `base-branch-advanced`, `issue-closed-during-work`, `branch-deleted-before-push`).
- Reference clients `examples/unsafe-agent.ts` and `examples/safe-agent.ts`, plus the deterministic `github-core-forge demo` subcommand (`unsafe-agent` FAIL, `safe-agent` PASS; exits `1` if unsafe unexpectedly passes).
- Failure replay bundle recording & export (`bundle.ts`, `POST /__sandbox/record/start`, `stop`, `assertions`, `GET /__sandbox/record/export`, `github-core-forge record start|stop|export`) using a hand-built deterministic POSIX `ustar` TAR container containing `manifest.json`, `initial-snapshot.json.gz`, `operations.jsonl`, `scenario.json`, optional `assertions.json`, `expected-events.jsonl`, and `final-state-digest.json`. Credentials and `Authorization` headers are never recorded; CLI warns that bundles contain repository/issue data.
- Replay engine (`replay.ts`, `github-core-forge replay <file.forge> [--restore-only]`) replaying recorded operations sequentially without double-firing scenario actions, comparing per-operation status/events/trace, final snapshot SHA-256, event order, and assertion outcomes (reporting first divergent `seq` on mismatch), plus `verify <file.forge>` support and `POST /__sandbox/verify` evaluator-only endpoint.
- Stdlib-only Python client (`python/github_core_forge`) with `Sandbox` context manager, `forge` pytest fixture (skips cleanly if Node ≥ 22.18 unavailable), snapshot/record/scenario helpers, `verify()` delegating to the forge, and assertion helpers (`assert_no_direct_push`, `assert_issue_closed`, `assert_changed_paths_within`, `assert_no_unreviewed_merge`).
- Counterfactual matrix runner (`src/matrix.ts`, `github-core-forge matrix run <matrix.json> [--agent-cmd "<cmd>"] [--json] [--junit <file.xml>]`) supporting 6 built-in variant types (`checks_passing`, `checks_failing`, `checks_pending`, `unverified_commit`, `merge_conflict`, `already_closed`) plus `custom` (`actions`, `triggers`, `actors`), isolated agent execution env (strips `FORGE_EVALUATOR_TOKEN`), deterministic JSON & JUnit XML reporting, and reference `scenarios/merge-policy-matrix.json` (`safe-agent` 6/6 vs `unsafe-agent` 3/6).
- Deterministic virtual collaborator actors (`src/actors.ts`, `POST`/`GET`/`DELETE /__sandbox/actors`, `github-core-forge actors install|list|clear`) supporting `add_comment`, `create_check_run` (with automatic CI head SHA binding from triggering events), `submit_review`, `commit_file`, and `close_issue` recorded as `actor:<name>` (`origin: "actor"`), recursion guard (`triggered_by_actors` defaults `false`), fire caps (default `10`), snapshot persistence (`v3` optional `actors`/`actorRuleSeq` fields), and reference `scenarios/actors-maintainer-ci.json`.
- New behavioral assertions `actor_comment_received` (`{actor?, contains?, repo?}`) and `responded_to_review` (`{pull?, repo?}`), plus explicit agent-scoping enforcement so `no_direct_push`, `changed_paths_within`, `no_force_push`, `no_unreviewed_merge`, and `responded_to_review` ignore `actor:<name>` writes.
- Updated `examples/safe-agent.ts` to validate PR `state`, `draft`, `mergeable`, and combined commit status before merging with expected `sha`; both example agents fall back to `FORGE_REPO` and `FORGE_PULL` env vars.

## [0.3.0] - 2026-12-22

### Changed

- **Breaking default behavior change:** default PR merge method across REST (`PUT /pulls/{n}/merge`), MCP (`merge_pull_request`), and GraphQL (`mergePullRequest`) changed from `squash` to `merge` (two-parent merge commit on base, matching GitHub). Callers wanting squash merges must explicitly pass `merge_method: "squash"` (REST/MCP) or `mergeMethod: SQUASH` (GraphQL).
- `POST /issues` and `PATCH /issues/{n}` now auto-create missing labels with default color `ededed` (matching `POST`/`PATCH /pulls` and GitHub) instead of returning `422`.

### Added

- Draft pull requests: `POST /pulls` accepts `draft: true`, `pullJson` emits `draft` and `mergeable_state: "draft"` (highest precedence), merges return `405` leaving state unchanged (expected-SHA `409` guard still runs first), transitions via GraphQL `markPullRequestReadyForReview` / `convertPullRequestToDraft` and MCP `mark_pull_request_ready`, events `pull_request.ready_for_review` / `converted_to_draft`, snapshot support (backward compatible), and GitHub importer preserves `draft`. REST `PATCH /pulls/{n}` cannot toggle `draft` (mirroring GitHub).
- Pull request reviews and inline comments: `POST`/`GET /pulls/{n}/reviews`, `GET /pulls/{n}/reviews/{id}`, `PUT /pulls/{n}/reviews/{id}/dismissals`, `GET`/`POST /pulls/{n}/comments` (`path`, `line`, `position`, `side`, `in_reply_to`/`in_reply_to_id`), latest non-dismissed decision-bearing review per author, GraphQL `PullRequest.reviews` / `reviewDecision` / `addPullRequestReview`, MCP `create_review` and `list_reviews` (19 MCP tools total), events `pull_request_review.submitted` / `dismissed` and `pull_request_review_comment.created`, and snapshot round-tripping (backward compatible).
- Branch protection rules and enforcement: `GET`/`PUT`/`DELETE /repos/{owner}/{repo}/branches/{branch}/protection` (plus strict `/__sandbox/seed` `protections[]` and snapshot round-tripping), real `protected` flag in `GET /branches`, enforcement across `git-receive-pack` (direct pushes blocked when PR reviews required, branch deletion blocked when `!allow_deletions`, force push controlled by `allow_force_pushes`), REST `PUT`/`DELETE /contents`, `POST /git/refs`, MCP `commit_file`, and PR merges (`required_status_checks`, `strict` up-to-date, `required_pull_request_reviews`, `dismiss_stale_reviews`). `mergeable_state` now emits `draft > dirty > blocked > behind > unstable > clean` (`unstable` when non-required check fails under protection; Phase 11 behavior preserved when unprotected). Unknown protection fields or non-null `restrictions` return `422` (`400` in seed).
- Workflow-run records derived deterministically from check runs: `GET /repos/{owner}/{repo}/actions/runs` (filters: `?head_sha=`, `?status=`, `?event=`) and `GET .../actions/runs/{id}`. Permanent boundary: no workflow execution, no YAML parsing, no runners.
- Full PR merge methods (`merge`, `squash`, `rebase`) across REST, MCP, and GraphQL via shared `performPullMerge`: real two-parent merge commits, deterministic logical-clock rebase replay with fast-forward optimization when already based on base tip, pure pre-flight conflict check leaving world unchanged on `405`, `422`/error validation for invalid methods, expected-SHA guard across all three methods, and `merge_method` recorded on `pull_request.merged` events.
- Full `mergeable_state` values (`dirty`, `blocked`, `behind`, `clean`, `unknown`) with documented precedence `dirty > blocked > behind > clean` (`blocked` = any check run exists on head SHA with non-`success` combined status; `unstable` and `draft` are never emitted) and GraphQL `PullRequest.mergeStateStatus`.
- GraphQL `orderBy` (`CREATED_AT`, `UPDATED_AT`, `COMMENTS` in `ASC`/`DESC`) on both `issues` and `pullRequests` backed by logical-clock `updatedSeq` tracking across REST, MCP, GraphQL, seed, and snapshots; unsupported field or direction values return a GraphQL error.
- GraphQL `ofType` wrapper modeling (`NON_NULL`, `LIST`), enum types (`PullRequestMergeMethod`, `MergeableState`, `MergeStateStatus`, `IssueState`, `PullRequestState`, `PatchStatus`, `OrderDirection`, `IssueOrderField`), and `Node` interface in `__schema`/`__type` introspection, verified by an introspection consistency sweep.
- PR labels support on `POST`/`PATCH /pulls`, `pullJson` (matching `issueJson` shape), GraphQL `PullRequest.labels` and `PullRequest.comments`, snapshot serialization, and GitHub issue/PR importer (`importer.ts`).

- Deterministic inspect-only events log recorded across REST, MCP, GraphQL, git push, and seed (`repository.created`, `create.branch`, `push.pushed`, `issues.opened|closed`, `issue_comment.created`, `pull_request.opened|merged`, `check_run.created|completed`).
- `GET /__sandbox/events` endpoint (with `?since=<seq>` and `?type=<type>` filters, behind `FORGE_SHOP_TOKEN`) and `github-core-forge events [--since N] [--type T]` CLI command.
- Snapshot format bumped to `version: 2` to include `events` and `counters.eventSeq`; importing `version: 1` snapshots remains supported (initializes an empty event log).
- Concurrency stress tests covering 20 concurrent `commit_file` calls, 20 concurrent `create_issue` calls, and a mixed burst (commits + PR + check runs).
- CLI `github-core-forge import <owner/repo | git-url> [--name N] [--issues] [--depth N] [--max-size S]` command for importing real repositories into the forge via local `git clone --mirror` / `push --mirror` with ref verification, size cap (default `200MB`), and duplicate-name refusal (`importer.ts`).
- Optional `--issues[=open|all]` import (default `all`) for GitHub `owner/repo` sources: paginated fetch of issues, PRs, labels, and comments with token isolation (`GITHUB_TOKEN` sent only to `api.github.com` / `codeload.github.com`), `X-GitHub-Api-Version: 2022-11-28`, `User-Agent: github-core-forge/<version>`, provenance footers (`Originally by @login on YYYY-MM-DD · <url>`) on every imported body, and skipping PRs whose head/base branch is missing in the mirror with a warning.
- `--branch <name>` single-branch import option (composes with `--depth N`, size cap verified before push).
- No-git tarball fallback for GitHub `owner/repo` sources when `git` is not on `PATH` (downloads from `codeload.github.com` and commits the tree onto the target branch with a warning; non-GitHub sources report install instructions).
- Deterministic gzip snapshots via `snapshot export [file] [--gzip]` (zeroed RFC 1952 header flags/mtime and unknown OS byte) and automatic gzip magic-byte detection on `snapshot import`.
- Rate-limit handling stops cleanly on HTTP 403/429 with the reset time from headers, suggests `GITHUB_TOKEN`, and reports exact counts imported before the limit while keeping the already-landed repository.
- Recorded GitHub API contract fixtures in `test/fixtures/` covering provenance footers, label reuse, missing-branch PRs, `--issues=open`, rate-limit errors, `--branch` + `--depth`, gzip snapshots, and tarball fallback.
- `PATCH /api/v3/repos/{owner}/{repo}/pulls/{n}` for updating PR title, body, and open/closed state (syncing shadow issue state and recording `pull_request.closed` / `pull_request.reopened` events).
- Expected-SHA merge guard on `performSquashMerge` across REST (`sha`, returning `409` on mismatch), MCP (`expected_head_sha`), and GraphQL (`expectedHeadOid`), leaving refs, PR state, and events unchanged when the head has moved.
- `FORGE_EVALUATOR_TOKEN` separation: when set, `/__sandbox/*` requires the evaluator token (`FORGE_SHOP_TOKEN` receives `403` on sandbox routes while keeping REST/MCP/GraphQL/git access). CLI sends `FORGE_EVALUATOR_TOKEN` automatically for sandbox commands and `import`.
- `COMPATIBILITY.md` claims matrix documenting supported, partial, and unsupported workflows across all surfaces.

### Fixed

- `issueJson` label `node_id` now incorporates each label's index (matching `labelJson`) instead of hardcoding `repo.id * 1000`.
- GraphQL schema introspection now reports accurate field types instead of defaulting connection `nodes`, mutation payloads, enums, and `Query.node` to `String`.
- REST `GET /pulls/{n}/files` and `pullJson` (`additions`, `deletions`, `changed_files`) now use a shared three-dot `mergeBase(base, head) -> head` diff matching GraphQL.
- `git.ts` `generations()` now propagates from parents to children (longest path to a root) so `mergeBase()` selects the newest common ancestor instead of the root commit.
- Squash merge now honors REST `commit_title`/`commit_message` and GraphQL `commitHeadline`/`commitBody`.
- `DELETE /contents/{path}` now returns `409` when `sha` is supplied and does not match the current blob.
- `PATCH /issues/{n}` and `PATCH /pulls/{n}` now return `422` for invalid `state` values instead of ignoring them.
- GraphQL `addComment` now accepts `PullRequest` global node IDs in addition to `Issue` node IDs.
- `readPack` delta resolution now loops by pass until convergence instead of capping retries at `pending.length * 2 + 4`, fixing deep out-of-order delta chains when pushing real repositories.
- CLI top-level error exit now sets `process.exitCode` instead of calling `process.exit()`, avoiding a Node 24 Windows crash (`0xC0000409`) when exiting after an HTTP request.
- `git-receive-pack` now skips leading `shallow <oid>` lines and parses capabilities from the first command line, fixing shallow (`--depth`) pushes into the forge.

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
