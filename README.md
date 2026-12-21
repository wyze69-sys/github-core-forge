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

Four protocol surfaces read and write one shared in-memory store, and a logical clock keeps every run deterministic:

| Surface | What it speaks |
|---|---|
| **Git smart HTTP** | Protocol v2 upload-pack (ls-refs, shallow fetch) and v0 receive-pack pushes — real `git clone`, `fetch`, and `push` against it. |
| **REST API** | GitHub REST v3 shape: repos, contents, refs, issues, pulls. |
| **GraphQL** | GitHub-style GraphQL with introspection and Relay node ids. |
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

Set `PORT` to bind a specific port instead of a kernel-chosen one.

## MCP tools

`POST /mcp` speaks JSON-RPC 2.0 over streamable HTTP (modern `server/discover` and legacy `initialize` handshakes) with 14 tools operating directly on the shared store:

- `create_repo` — create a repository owned by the authenticated user.
- `get_repo` — get a repository by owner and name.
- `list_repos` — list every repository in the store.
- `commit_file` — create or update a UTF-8 file on a branch and commit it.
- `read_file` — read a UTF-8 file at a branch, ref, or commit sha.
- `list_files` — list all file paths in the tree at a branch, ref, or commit sha.
- `create_branch` — create a new branch from an existing branch, ref, or commit sha.
- `create_issue` — create an issue in a repository.
- `list_issues` — list issues for a repository, filtered by state.
- `create_pull_request` — open a pull request from a head branch onto a base branch.
- `list_pull_requests` — list pull requests for a repository, filtered by state.
- `get_pull_request` — get a pull request by number, including mergeable state.
- `merge_pull_request` — squash-merge a pull request into its base branch.
- `add_comment` — add a comment to an issue or pull request by number.

## Sandbox reset

Outside the GitHub-compatible API surface, `POST /__sandbox/reset` clears the in-memory store back to its fresh-process state (repos, issues, PRs, counters, and logical clock) without restarting the process. When `FORGE_SHOP_TOKEN` is set, the same `Authorization: Bearer <token>` guard applies.

## How it's built

One process, nine TypeScript modules, each owning one layer:

- `main.ts` — entry point; creates the server and listens.
- `app.ts` — HTTP routing across all four surfaces.
- `store.ts` — the shared in-memory store every surface reads and writes.
- `git.ts` / `pack.ts` — git object model and packfile encode/decode, implemented from scratch.
- `gitserver.ts` — git smart HTTP: upload-pack and receive-pack.
- `rest.ts` — the REST v3 API.
- `graphql.ts` — GraphQL schema, introspection, Relay node ids.
- `mcp.ts` — the MCP endpoint.

Design notes:

- **No git binary, no database.** Objects, refs, and metadata live in the process's own store; packfiles are built and parsed in code.
- **Deterministic by construction.** A logical clock replaces wall time, so identical request sequences produce identical state — runs are reproducible and testable.
- **One store, four views.** A push over git HTTP is immediately visible through REST, GraphQL, and MCP, because there is only one source of truth.

## Status

Experimental and actively developed. The direction is an agent-native sandbox: a deterministic, disposable GitHub that agents can spin up in one process. Questions or a protocol mismatch? Open an issue with the exact request and response.

## License

MIT — see [LICENSE](LICENSE).
