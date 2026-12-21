# Compatibility Manifest

Honest status of what `github-core-forge` supports across its four protocol surfaces, sandbox controls, and CLI. Every **Supported** row is backed by automated tests in `test/`.

Status key: **Supported** = matches documented GitHub behavior in tests · **Partial** = works for common flows with explicit known limits · **Unsupported** = not implemented.

## Git Smart HTTP (`/{owner}/{repo}.git`)

| Operation | Surface | Status | Known limits |
|---|---|---|---|
| Protocol v2 `ls-refs` & `fetch` (clone, pull, shallow) | Git HTTP | Supported | Whole-object packfiles; SHA-1 only. |
| Protocol v0 `upload-pack` fallback | Git HTTP | Supported | Whole-object packfiles; SHA-1 only. |
| `receive-pack` push (branches, tags, deletes) | Git HTTP | Supported | Fast-forward checks enforced; handles deep out-of-order delta chains and leading `shallow <oid>` lines. |
| Ref deletion & non-fast-forward rejection | Git HTTP | Supported | Force push (`--force`) is not special-cased; non-fast-forward returns `ng`. |
| LFS, submodules, SSH transport | Git HTTP | Unsupported | HTTP(S) smart protocol only. |

## Repositories & Contents (`/api/v3/...`)

| Operation | Surface | Status | Known limits |
|---|---|---|---|
| `GET /api/v3`, `/meta`, `/user` | REST | Supported | Single-tenant viewer login adopted from the first owner-named request. |
| `GET` / `POST /user/repos`, `GET` / `PATCH` / `DELETE /repos/{o}/{r}` | REST | Supported | Single-tenant; no orgs or teams. |
| `GET /contents/{path}` (file + dir listing) | REST | Supported | Base64 content; reads from branch, ref, or commit SHA. |
| `PUT /contents/{path}` (create/update) | REST | Supported | Returns `409` when updating an existing file with a mismatched `sha`; returns real commit parents. |
| `DELETE /contents/{path}` | REST | Supported | Returns `409` when `sha` is supplied and does not match the current blob; returns real commit parents. |
| `POST /git/refs`, `GET /branches`, `GET /commits` | REST | Supported | Branch listing returns `protected: false`. |

## Issues, Labels & Comments

| Operation | Surface | Status | Known limits |
|---|---|---|---|
| `GET` / `POST /labels` | REST | Supported | Issues may only carry labels created on the repository. |
| `GET` / `POST /issues`, `GET` / `PATCH /issues/{n}` | REST | Supported | Invalid `state` on `PATCH` returns `422`. Issues and PRs share one sequence. |
| `GET` / `POST /issues/{n}/comments` | REST | Supported | Also serves PR conversation comments (matching GitHub/Octokit). |
| Assignees, milestones, reactions, timelines, issue search | REST | Unsupported | Not modeled. |

## Pull Requests

| Operation | Surface | Status | Known limits |
|---|---|---|---|
| `GET` / `POST /pulls`, `GET` / `PATCH /pulls/{n}` | REST | Supported | Invalid `state` on `PATCH` returns `422`. PR labels are not supported. |
| Three-dot PR file diff (`GET /pulls/{n}/files`, `additions`, `deletions`, `changed_files`) | REST, GraphQL | Supported | Diffs `mergeBase(base, head) -> head`; falls back to `base` tip when no common ancestor exists. Shared helper used by both REST and GraphQL. |
| PR `mergeable` / `mergeable_state` | REST, GraphQL | Partial | Computed via three-way merge (`clean` / `dirty` / `unknown`); does not distinguish `blocked`, `behind`, `unstable`, or `draft`. |
| Expected-SHA merge guard | REST, MCP, GraphQL | Supported | REST `sha` mismatch returns `409`; MCP `expected_head_sha` returns `isError: true`; GraphQL `expectedHeadOid` returns a GraphQL error. Refs, PR state, and events stay unchanged on mismatch. |
| Squash merge with custom `commit_title`/`commit_message` (or `commitHeadline`/`commitBody`) | REST, GraphQL | Supported | Squash-only. |
| Merge method (`merge`, `rebase`) | REST | Unsupported | `merge_method` field is ignored; merges always squash. |
| Reviews, inline review comments, draft PRs, branch protection rules | REST, GraphQL | Unsupported | Not modeled. |

## Checks API

| Operation | Surface | Status | Known limits |
|---|---|---|---|
| `POST /check-runs`, `GET .../commits/{ref}/check-runs`, `GET .../commits/{ref}/status` | REST, MCP | Supported | Keyed by `(name, head_sha)`; strict `status`/`conclusion` validation (`422`); `cancelled` consistently treated as `failure` in combined status. |
| Check suites, Actions workflows, logs, artifacts | REST | Unsupported | Not modeled. |

## GraphQL (`/api/graphql`)

| Operation | Surface | Status | Known limits |
|---|---|---|---|
| `__schema` & `__type` introspection | GraphQL | Partial | `ofType` is always `null` (list/non-null wrappers not modeled). |
| `viewer`, `repository`, `node(id:)`, connections/pagination | GraphQL | Supported | Relay global node IDs are deterministic. |
| `Issue.comments`, `Issue.labels`, `PullRequest` three-dot diff | GraphQL | Supported | Shares diff logic with REST. |
| Mutations: `createIssue`, `closeIssue`, `createPullRequest`, `mergePullRequest`, `addComment` | GraphQL | Supported | `mergePullRequest` supports `expectedHeadOid`, `commitHeadline`, `commitBody`. `addComment` accepts both `Issue` and `PullRequest` node IDs. |
| `issues(orderBy:)` / `pullRequests(orderBy:)` | GraphQL | Partial | `issues` honors `direction` only (`orderBy.field` ignored); `pullRequests` ignores `orderBy`. |

## MCP (`/mcp`)

| Operation | Surface | Status | Known limits |
|---|---|---|---|
| `server/discover` & `initialize` handshakes, deterministic `tools/list` | MCP | Supported | 16 tools; accepts `repo: "owner/name"` or `owner` + `repo` (errors when conflicting). |
| `merge_pull_request` expected-SHA guard (`expected_head_sha`) | MCP | Supported | Returns tool error without mutating state when head SHA has moved. |

## Sandbox Controls & CLI Import

| Operation | Surface | Status | Known limits |
|---|---|---|---|
| `POST /__sandbox/reset`, `/seed`, `GET /events`, `GET`/`POST /snapshot` (v1/v2) | Sandbox HTTP, CLI | Supported | Deterministic logical clock; strict validation; byte-identical round-trip. |
| Evaluator / agent token separation (`FORGE_EVALUATOR_TOKEN` vs `FORGE_SHOP_TOKEN`) | Sandbox HTTP, CLI | Supported | When `FORGE_EVALUATOR_TOKEN` is set, agent token gets `403` on `/__sandbox/*` while retaining REST/MCP/git access. Single-token behavior unchanged when unset. |
| `github-core-forge snapshot export --gzip` & auto-detect `import` | CLI | Supported | Deterministic RFC 1952 gzip header (zero flags/mtime, OS `0xff`). |
| `github-core-forge import` (git mirror, `--branch`, `--depth`, `--max-size`, `--issues[=open\|all]`) | CLI | Supported | Shells out to local `git` (server stays zero-dependency). Skips PRs with missing branches with a warning; authors/dates preserved via provenance footer. |
| No-git tarball fallback (GitHub `owner/repo` only) | CLI | Partial | Downloads `codeload.github.com` tarball and commits tree onto one branch; loses history, other branches, and tags. |
