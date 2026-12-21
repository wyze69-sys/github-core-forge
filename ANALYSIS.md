# github-core-forge — Evidence-Based Analysis (v0.2.0)

Measured on `main` at commit `7fc0ad0` (`Release v0.2.0`) on 2026-12-21.
No source code was modified in this run.

> Note: Source modules have since moved from the repository root into `src/`.

---

## 1. Verdict in five lines

1. `github-core-forge` is a zero-dependency, single-process, in-memory GitHub-compatible sandbox serving git smart HTTP, REST v3, GraphQL, MCP, sandbox controls, and a CLI over one shared store (5,227 source lines, 928 test lines, 21 passing tests).
2. It is for AI-agent eval harnesses, CI integration tests, and tool authors who need a disposable, network-free GitHub world that resets or snapshots in milliseconds.
3. Its one defensible advantage over Gitea/Forgejo and GitHub's official MCP server is **deterministic, zero-dependency, in-process reset/seed/snapshot control** across git + REST + MCP in one store (~317 ms cold boot, ~4 ms snapshot export, byte-identical round-trips).
4. Its biggest liability is **untested surface bloat**: `graphql.ts` (1,002 lines, 19.2% of source) has 1 test, advertises ~17 fields it does not resolve, and silently lies on `Issue.comments`, `Issue.labels`, and `PullRequest.additions`/`deletions`.
5. Stop widening the API copy; lock down determinism, deduplicate the shared store operations, and decide whether GraphQL is kept honest or trimmed to what is actually tested.

---

## Evidence baseline

### Machine and method

- OS: Microsoft Windows 11 Home (`10.0.26300`), 20.6 GB RAM (`20648664` KB visible)
- CPU: AMD Ryzen 5 7235HS (4 cores / 8 logical processors)
- Runtime: Node.js `v24.16.0` (native TypeScript execution), `git version 2.51.2.windows.1`, `gh version 2.92.0`
- Test command: `npm test` (`node --test "test/*.test.js"`) — **21/21 passing in 5,917.7 ms**
- Benchmark method: spawned `node main.ts` with `PORT=0` on `127.0.0.1`; measured wall-clock via `performance.now()` (cold boot: spawn → stdout port line → `GET /healthz` 200; operations: sequential HTTP calls over loopback after 1 warmup call; clone: `execFileSync('git', ['clone', ...])` into a temp directory).

### Size and shape

Line counts include blank lines (matching editor line numbers):

| File | Lines | Bytes | Share of source |
|---|---:|---:|---:|
| `rest.ts` | 1,186 | 46,841 | 22.7% |
| `graphql.ts` | 1,002 | 40,726 | 19.2% |
| `mcp.ts` | 485 | 24,505 | 9.3% |
| `cli.ts` | 435 | 16,301 | 8.3% |
| `gitserver.ts` | 405 | 16,642 | 7.7% |
| `pack.ts` | 397 | 14,461 | 7.6% |
| `git.ts` | 370 | 14,376 | 7.1% |
| `snapshot.ts` | 333 | 15,398 | 6.4% |
| `app.ts` | 289 | 11,409 | 5.5% |
| `store.ts` | 215 | 6,554 | 4.1% |
| `main.ts` | 108 | 4,379 | 2.1% |
| `bin/github-core-forge.js` | 2 | 40 | 0.0% |
| **Source total** | **5,227** | **211,632** | **100.0%** |
| `test/forge.test.js` | 695 | 27,738 | — |
| `test/cli.test.js` | 164 | 6,122 | — |
| `test/helpers.js` | 69 | 1,963 | — |
| **Test total** | **928** | **35,823** | **17.8% of source** |

### Test-to-surface coverage map (21 tests)

- **Server lifecycle / auth / packaging (4 tests)**:
  - `boots with no env vars and prints its port` (`forge.test.js:43`)
  - `GET /healthz returns {"ok":true}` (`forge.test.js:49`)
  - `boots via bin/github-core-forge.js and serves /healthz` (`forge.test.js:592`)
  - `requires FORGE_SHOP_TOKEN for POST /__sandbox/reset when configured` (`forge.test.js:627`)
  - `registers its port with FORGE_ENV_URL and exits cleanly on done` (`forge.test.js:646`) — (5 tests total counting registered mode)
- **Git smart HTTP (2 tests)**:
  - protocol v2 clone, push, pull, `--depth 1` shallow clone (`forge.test.js:83`)
  - protocol v0 clone, push, clone-back (`forge.test.js:123`)
- **REST v3 (2 tests + partial calls in CLI test)**:
  - `POST /api/v3/user/repos`, `GET /api/v3/repos/:o/:r`, `PUT` & `GET /contents/:path` (`forge.test.js:55`)
  - `POST /check-runs`, `GET /commits/:ref/check-runs`, `GET /commits/:ref/status` (`forge.test.js:416`)
  - `cli.test.js` also hits `GET /api/v3/user/repos`, `GET/POST /issues`, `GET/POST /pulls`, `POST /check-runs`, `GET /commits/:ref/status`.
- **GraphQL (1 test)**:
  - `__schema`, `__type(name: "Repository")`, `repository(owner, name) { name }` (`forge.test.js:146`).
- **MCP (3 tests)**:
  - `tools/list` determinism + `get_repo` (`forge.test.js:186`)
  - full workflow: `create_repo`, `list_repos`, `commit_file`, `list_files`, `create_branch`, `create_pull_request`, `list_pull_requests`, `get_pull_request`, `add_comment`, `merge_pull_request`, `read_file` (`forge.test.js:230`)
  - combined `owner/repo` + conflicting owner error (`forge.test.js:393`)
  - (`create_check_run` and `list_check_runs` are exercised inside the checks test at `forge.test.js:488-500`; `create_issue` and `list_issues` inside the snapshot test at `forge.test.js:549,586`. All 16 MCP tools are called at least once in tests.)
- **Sandbox controls (3 tests)**:
  - `POST /__sandbox/reset` (`forge.test.js:315`)
  - `POST /__sandbox/seed` + validation (`forge.test.js:331`)
  - `GET/POST /__sandbox/snapshot` round-trip + validation (`forge.test.js:507`)
- **CLI (5 tests)**:
  - `--help`/`--version`, unknown cmd/flag exit 2, unreachable server exit 1, end-to-end subcommands, `EPIPE` exit 0 (`cli.test.js:36-163`).

**Uncovered REST endpoints (no test in `test/*.test.js`):**

- `GET /api/v3` / `/api/v3/` (`app.ts:237`)
- `GET /api/v3/meta` (`app.ts:252`)
- `GET /api/v3/user` (`rest.ts:180`)
- `PATCH /api/v3/repos/:owner/:repo` (`rest.ts:241`)
- `DELETE /api/v3/repos/:owner/:repo` (`rest.ts:266`)
- `POST /api/v3/repos/:owner/:repo/git/refs` (`rest.ts:338`)
- `GET /api/v3/repos/:owner/:repo/branches` (`rest.ts:353`)
- `GET /api/v3/repos/:owner/:repo/commits` (`rest.ts:367`)
- `GET /api/v3/repos/:owner/:repo/labels` (`rest.ts:435`)
- `POST /api/v3/repos/:owner/:repo/labels` (`rest.ts:439`)
- `GET /api/v3/repos/:owner/:repo/issues/:n` (`rest.ts:614`)
- `PATCH /api/v3/repos/:owner/:repo/issues/:n` (`rest.ts:618`)
- `GET /api/v3/repos/:owner/:repo/issues/:n/comments` (`rest.ts:589`)
- `POST /api/v3/repos/:owner/:repo/issues/:n/comments` (`rest.ts:593`)
- `DELETE /api/v3/repos/:owner/:repo/contents/:path` (`rest.ts:758`)
- `GET /api/v3/repos/:owner/:repo/contents/` (directory listing, `rest.ts:679,702`)
- `GET /api/v3/repos/:owner/:repo/pulls/:n` (`rest.ts:994`)
- `GET /api/v3/repos/:owner/:repo/pulls/:n/files` (`rest.ts:1000`, including `lineDiffCounts` at `rest.ts:900`)
- `PUT /api/v3/repos/:owner/:repo/pulls/:n/merge` (`rest.ts:1033`)

That is **19 distinct REST routes / methods with zero test coverage** (out of 28 REST handlers in `app.ts` + `rest.ts`).

**Uncovered GraphQL features (no test in `test/*.test.js`):** all 5 implemented mutations (`createIssue`, `closeIssue`, `createPullRequest`, `mergePullRequest`, `addComment`), `node(id:)`, `viewer`, `Issue`, `PullRequest`, `IssueComment`, `Ref`, pagination (`first`/`after`), fragments, variables, aliases, and batching.

**Uncovered MCP features:** `server/discover`, `initialize`, `ping`, JSON-RPC batch requests, notifications (202), and error paths for invalid JSON / unknown tool.

### Dead weight and duplicated logic

**Dead export (never referenced even inside its own file):**

- `git.ts:119` — `export function tagRef` (1 occurrence total across `*.ts`).

**Exports unused outside their own file (19 symbols — candidates to un-export):**

- `git.ts`: `ObjectType` (`:8`), `TreeEntry` (`:27`), `buildTree` (`:50`), `writeTree` (`:64`), `CommitRec` (`:73`), `buildCommit` (`:99`), `writeCommit` (`:106`), `ThreeWayResult` (`:336`)
- `pack.ts`: `Packet` (`:28`), `applyDelta` (`:182`), `addTreeClosure` (`:304`), `Closure` (`:322`)
- `rest.ts`: `nextRequestId` (`:18`), `sendEmpty` (`:34`), `validationFailed` (`:47`), `originOf` (`:91`), `sendPage` (`:144`), `MergeOutcome` (`:1052`), `combinedStatusJson` (`:1132`)

**Duplicated logic across modules:**

1. `isRecord` and `checkKeys` copied verbatim between `app.ts:19-28` and `snapshot.ts:13-22`.
2. `CHECK_STATUSES` and `CHECK_CONCLUSIONS` sets duplicated between `rest.ts:1057-1058` and `snapshot.ts:9-10`.
3. Issue creation / PR creation / comment creation logic duplicated three ways in `rest.ts` (`:551-575`, `:942-982`, `:593-603`), `mcp.ts` (`:204-270`, `:361-377`), and `graphql.ts` (`:604-678`). Note the subtle drift: `rest.ts` and `mcp.ts` set `seq: number` / `seq: issue.comments.length + 1`, while `graphql.ts` uses `nextSeq(repo)` (`:395-400`).
4. `mergeableOf` in `graphql.ts:420-438` re-implements three-way merge conflict detection instead of calling `threeWayMerge` from `git.ts` (which `rest.ts:1175` uses). Meanwhile `rest.ts:881` hardcodes `mergeable: pull.state === 'open'` without checking conflicts at all!
5. `owner/repo` slash-splitting duplicated in `cli.ts:132-139` (`splitOwnerRepo`) and `mcp.ts:160-171` (`repoArg`).
6. `origin` header formatting duplicated in `rest.ts:91-94` (`originOf`) and `mcp.ts:450`, while `graphql.ts:707,755,778` hardcodes `https://forge.local/...`.
7. `commitSeedFiles` (`app.ts:96-104`) and MCP `commit_file` (`mcp.ts:294-298`) duplicate the same 5-line ensureBranch → tipTree → writeObject → setBlobAtPath → commitTree sequence.

### Performance (reproducible loopback benchmarks)

| Operation | n | min (ms) | p50 (ms) | p95 (ms) | max (ms) |
|---|---:|---:|---:|---:|---:|
| Cold boot to first `/healthz` | 7 | 308.95 | **316.86** | 414.24 | 414.24 |
| MCP `tools/list` | 50 | 1.35 | **1.76** | 2.45 | 3.92 |
| MCP `create_repo` | 30 | 1.42 | **2.14** | 2.87 | 3.10 |
| MCP `commit_file` (~1 KB UTF-8) | 30 | 1.52 | **2.19** | 3.24 | 3.45 |
| `git clone` (30 commits / 30 files) | 10 | 443.05 | **454.07** | 497.37 | 497.37 |
| `GET /__sandbox/snapshot` (5 repos) | 25 | 3.26 | **4.01** | 7.66 | 8.46 |

Snapshot size measurements:

- **Realistic world** (5 repos, 10 files/repo on `main` + 2 branches × 2 files/repo = 70 files × 1 KB = 70 KB source, 285 git objects, 15 refs, 35 issues incl. 10 PR shadows, 10 PRs, 15 check runs):
  - Raw canonical JSON: **177,684 bytes (173.5 KB)** — **2.48×** source payload size.
  - Gzipped: **21,461 bytes (21.0 KB)**.
- **Single repo** (1 repo, 12 files × 1 KB = 12 KB source, 1 branch, 1 issue):
  - Raw canonical JSON: **28,282 bytes (27.6 KB)** — **2.30×** source payload size.
  - Gzipped: **4,537 bytes (4.4 KB)**.

### Determinism audit

Grep for `Date.now`, `new Date`, `Math.random`, `randomUUID`, `randomBytes`, `hrtime`, `performance.now`, `crypto.random`, `setTimeout`, `setInterval`, `process.pid`, `process.uptime` across all `*.ts` files found only:

- `store.ts:87` — `Date.UTC(2026, 0, 1, 0, 0, 0)` (fixed constant base)
- `store.ts:102` — `new Date(CLOCK_BASE_MS + tick * 1000)` (pure function of logical `tickSeq`)
- `rest.ts:297` — `new Date(Number(match[3]) * 1000)` (formats the commit's stored unix timestamp)
- `main.ts:25` — `setTimeout` (retry backoff for registered mode only, not request handling)

All `Map` exports in `snapshot.ts`, file listings in `mcp.ts:323`, diffs in `rest.ts:1008`/`graphql.ts:448`, and packfile closures in `gitserver.ts:141,145,146` are explicitly sorted.

**Confirmed determinism leak found:**

- `rest.ts:15` — module-level `let requestSeq = 0;` is **never reset by `store.reset()`**. Verified live:
  - Before `POST /__sandbox/reset`: `x-github-request-id: 000000000000000000000001`
  - After `POST /__sandbox/reset`: `x-github-request-id: 000000000000000000000003`
  - If a harness asserts byte-identical HTTP headers across reset cycles, they drift. (State itself remains deterministic.)

### Compatibility reality check

| Client | Verified? | Result |
|---|---|---|
| `git 2.51.2.windows.1` (protocol v2) | Yes (test suite) | Pass: clone, push, pull, `--depth 1` shallow clone |
| `git 2.51.2.windows.1` (protocol v0) | Yes (test suite) | Pass: clone, push, clone-back |
| `gh 2.92.0` (`gh api <full-http-url>`) | Yes (live probe) | Pass: `GET /api/v3/user` and `GET /api/v3/repos/viewer/gh-demo` return 200 JSON |
| `gh 2.92.0` (`gh api --hostname 127.0.0.1:<port>`) | Yes (live probe) | **Fail** (exit 1): `error parsing --hostname: invalid hostname` (`gh` rejects ports/plain HTTP via `--hostname`) |
| MCP HTTP handshake (raw `fetch` probe) | Yes (live probe) | `initialize` returns 200 (no `MCP-Session-Id`), `notifications/initialized` returns 202, `GET /mcp` SSE returns 404 |
| Octokit (`@octokit/rest` / `@octokit/graphql`) | **No** — never tested | Zero references in repo or tests |
| Official MCP client SDK (`@modelcontextprotocol/sdk`) | **No** — never tested | Zero references in repo or tests |

### Confirmed contradictions with README and internal metadata

1. **README line 152** says *"One process, nine TypeScript modules, each owning one layer"* — there are **11** TypeScript modules (`cli.ts` and `snapshot.ts` were added in v0.2.0 and omitted from the list).
2. **`mcp.ts:3`** comment says *"The six tools act on the same store as REST"* — there are **16** tools.
3. **`mcp.ts:11`** reports `SERVER_INFO = { name: 'forge', version: '1.0.0' }` and **`app.ts:255`** reports `installed_version: '1.0.0-forge'`, while **`package.json:3`** is `github-core-forge@0.2.0`.
4. **README line 114** states combined status is `failure` if any completed run failed, `pending` if any run is queued/in_progress or none exist, else `success`. Measured with a single `completed`/`cancelled` check run: top-level `state` is `"success"` while its own `statuses[0].state` is `"failure"` (`rest.ts:1140` checks only `conclusion === 'failure'`, whereas `rest.ts:1154` checks `failure || cancelled`).
5. **README line 26** claims *"GraphQL: GitHub-style GraphQL with introspection and Relay node ids."* Live probe of advertised schema fields returned `errors` for `Query.rateLimit` and `Repository.labels` and returned `{ totalCount: 0 }` for `Issue.comments` on an issue that had a comment.
6. **`rest.ts:752,786`** return `parents: []` on every Contents API `PUT`/`DELETE` commit response even when updating an existing branch.

### Competitive position

| Tool | What it is | Strengths vs `github-core-forge` | Where `github-core-forge` wins |
|---|---|---|---|
| **Gitea / Forgejo** | Compiled Go self-hosted Git forges with SQLite/Postgres ([Bitdoze](https://bitdoze.com/), [CodeBahn](https://codebahn.net/)) | Real persistent git/UI/auth/webhooks/Actions; ~100–150 MB idle RAM | Zero deps, no DB/disk, ~317 ms cold boot, logical-clock determinism, built-in reset/seed/snapshot + MCP in one process |
| **GitHub official MCP server** (`github/github-mcp-server`) | Official Go MCP server over real GitHub API, Docker image `ghcr.io/github/github-mcp-server` with configurable `--toolsets` ([GitHub](https://github.com/github/github-mcp-server)) | Exact parity with real GitHub, maintained by GitHub, modular toolsets to save context tokens | Needs no GitHub account, no PAT, no network; deterministic and disposable |
| **Adjacent HTTP test doubles** (MSW, WireMock, recorded fixtures) | Request-level mocking / replay tools | Tiny setup for mocking a few canned responses | Stateful: a git push is actually visible to REST, GraphQL, and MCP over a real object store |

### Maintenance cost estimate by surface

GitHub's REST OpenAPI description (`github/rest-api-description`) covers roughly **1,190–1,300+ operations** ([apibreak.dev](https://apibreak.dev/), [github/rest-api-description](https://github.com/github/rest-api-description)). These estimates are engineering judgments based on module size and test coverage:

| Surface | Source lines | Tests covering it | Ongoing cost (estimate) |
|---|---:|---:|---|
| Git smart HTTP (`git.ts` + `pack.ts` + `gitserver.ts`) | 1,172 | 2 | **Low** — git wire protocols v0/v2 move slowly. |
| Sandbox controls (`snapshot.ts` + `app.ts` routes) | ~450 | 3 | **Low** — project-owned contract, no upstream drift. |
| CLI (`cli.ts`) | 435 | 5 | **Low** — thin HTTP wrapper, project-owned. |
| MCP (`mcp.ts`) | 485 | 3 (+2 mixed) | **Low–Medium** — MCP spec is still evolving (`2025-11-25` → `2026-07-28`), but only 16 tools. |
| REST v3 (`rest.ts`) | 1,186 | 2 (+CLI) | **Medium** — 28 handlers (19 untested); small slice of GitHub's ~1,300 operations, easy to drift subtly (e.g. `parents: []`, `cancelled` status). |
| GraphQL (`graphql.ts`) | 1,002 | 1 | **High relative to value** — custom lexer/parser/executor + schema drift; largest coverage gap in the repo. |

---

## 2. Keep

| Feature | Evidence it matters | Cost to keep |
|---|---|---|
| Shared in-memory `Store` + logical clock (`store.ts`) | 215 lines, 4.1% of source; enables instant cross-surface visibility and deterministic IDs/timestamps | Very low |
| Zero-dependency git object store + smart HTTP (`git.ts`, `pack.ts`, `gitserver.ts`) | Real `git 2.51.2` clone/push/pull/shallow work in both v2 and v0; no external `git` binary needed in Docker | Low (wire format is stable) |
| Sandbox controls: `reset`, `seed`, `snapshot` (`app.ts`, `snapshot.ts`) | Core differentiator; 4.01 ms snapshot export, byte-identical round-trip, strict validation rejecting corrupt state without wiping | Low |
| MCP endpoint with 16 tools (`mcp.ts`) | Every tool is exercised by tests; 1.76–2.19 ms p50; matches the agent-native positioning directly | Low–Medium |
| Checks API + check-run MCP tools (`rest.ts`, `mcp.ts`) | Tested end-to-end; essential for simulating CI gates in agent PR workflows | Low |
| CLI client (`cli.ts`, `bin/github-core-forge.js`) | 5 dedicated tests including `EPIPE` and exit codes; makes seeding/snapshotting scriptable from shell harnesses | Low |
| `FORGE_SHOP_TOKEN` auth guard + `FORGE_ENV_URL` registered mode (`app.ts`, `main.ts`) | Both tested; small (~100 lines total) and cleanly gated behind env vars | Very low |
| Zero-dep Node >=22.18 packaging + `Dockerfile` | `npm test` runs in 5.9 s with zero `npm install`; 6-line Dockerfile | Very low |

---

## 3. Remove

| Feature / code | Evidence it is dead or harmful | What breaks if removed |
|---|---|---|
| `git.ts:119` `export function tagRef` | Never called anywhere in the repo (1 occurrence total) | Nothing |
| 19 internal-only `export` keywords (`git.ts`, `pack.ts`, `rest.ts`) | Never imported by any other `*.ts` file | Nothing (internal cleanup only) |
| Duplicate `isRecord`/`checkKeys` in `app.ts:19-28` vs `snapshot.ts:13-22` and `CHECK_STATUSES`/`CHECK_CONCLUSIONS` in `rest.ts:1057-1058` vs `snapshot.ts:9-10` | Verbatim duplication with risk of validation drift | Nothing if consolidated into one helper |
| Unimplemented fields in GraphQL `SCHEMA_FIELDS` (`graphql.ts:492-525`): `Query.{nodes,search,rateLimit,organization,user}`, `Mutation.{updateIssue,updatePullRequest}`, `User.{url,avatarUrl,createdAt,updatedAt}`, `Repository.{labels,refs,ref}`, `PullRequest.{headRef,baseRef}`, `AddCommentPayload.subject`, `*Connection.edges` | Live probe confirmed clients reading advertised schema get `Field '...' doesn't exist` errors | Nothing works on them today — removing them stops lying to introspection callers (note: consider whether GraphQL itself should be kept or trimmed; see Move #3 below) |

There is **no whole top-level surface** (git, REST, MCP, CLI, sandbox controls) proven dead enough to delete outright without owner input — even `graphql.ts` is 19.2% of the codebase and explicitly tested for introspection, though it is the clear **review/trim candidate** because 19% of the repo has 1 test and broken/stubbed fields.

---

## 4. Add (ranked)

### Needed for the core sandbox story

1. **Test coverage for the 19 untested REST routes + contract fixes** (S–M)
   - *User problem*: Consumers hitting `PATCH/DELETE` repos, `labels`, `issues/:n`, `comments`, `contents` `DELETE`/dir, `pulls/:n/files`, `pulls/:n/merge`, or `cancelled` checks can hit silent bugs.
   - *Evidence*: 19 of 28 REST handlers have zero tests; live probes caught `requestSeq` leak across reset (`rest.ts:15`), `cancelled` check reporting top-level `success` (`rest.ts:1140`), and `parents: []` on contents commits (`rest.ts:752,786`).
   - *Risk*: Low; adds test time slightly (~1 s).
2. **Real client verification harness (Octokit + MCP SDK)** (S)
   - *User problem*: README claims GitHub-compatible REST/GraphQL/MCP, but neither `@octokit/rest` nor `@modelcontextprotocol/sdk` has ever been tested against it.
   - *Evidence*: Zero references in repo; `gh api --hostname` already failed against loopback HTTP in our probe.
   - *Risk*: Low if kept as an optional script/dev-only check so production stays zero-dependency.
3. **Deduplicate store mutations + reset `requestSeq` on `store.reset()`** (S)
   - *User problem*: Same issue/PR/comment/commit logic exists in 3 files with diverging `seq` counters and `origin` URLs (`https://forge.local/...` in `graphql.ts`).
   - *Evidence*: `rest.ts:15`, `rest.ts:551-603`, `mcp.ts:204-270`, `graphql.ts:604-678`, `graphql.ts:420-438`.
   - *Risk*: Low; small refactor covered by tests.
4. **Fix/sync stale metadata and docs** (S)
   - *User problem*: Confusing version/module counts (`1.0.0` in `mcp.ts:11`, `1.0.0-forge` in `app.ts:255`, "nine modules" in README, "six tools" in `mcp.ts:3`).
   - *Evidence*: Direct mismatch against `package.json` (`0.2.0`) and actual file/tool counts (11 modules, 16 tools).
   - *Risk*: None.

### Nice to have

5. **PR diff/mergeable parity across REST and GraphQL** (S)
   - *User problem*: REST `pullJson` hardcodes `mergeable: pull.state === 'open'` (`rest.ts:881`) instead of reusing `threeWayMerge`, and GraphQL `Issue.comments`/`labels` return empty lists (`graphql.ts:760-761`).
   - *Evidence*: Measured live (`comments.totalCount: 0` when 1 comment existed).
   - *Risk*: Slight latency increase on large PR lists if three-way merge runs eagerly on every list call.
6. **Optional `GET /mcp` SSE / `MCP-Session-Id` compatibility check** (M)
   - *User problem*: Strict streamable-HTTP MCP clients may open `GET /mcp` with `Accept: text/event-stream` or expect session headers.
   - *Evidence*: Live probe returned `404` for `GET /mcp` and `null` for `mcp-session-id`.
   - *Risk*: Adds protocol state; only add if an actual MCP client fails without it.
7. **Deterministic webhook recording endpoint (`/__sandbox/events`)** (M)
   - *User problem*: Agent harnesses testing CI/bot triggers want to assert what GitHub events fired during a run.
   - *Evidence*: No event/webhook log exists today; `app.ts:256` returns `hooks: []`.
   - *Risk*: Scope creep if it turns into outbound HTTP delivery — keep it inspect-only (pull from `/__sandbox/events`).

---

## 5. Never build

- **Real persistence / database backend (SQLite, Postgres)**: Destroys the defining property (*"state lives in memory only; every run starts clean"*). Use Forgejo/Gitea if you want a persistent forge ([Bitdoze](https://bitdoze.com/)).
- **Web UI / React frontend**: Huge maintenance surface for zero benefit to headless agent harnesses and CLI/MCP callers.
- **Full GitHub Actions runner / container execution**: Out of scope and heavy (`act_runner` / `forgejo-runner` are separate daemons). Keep check runs as API-driven state stubs.
- **Full GitHub REST/GraphQL parity (~1,300+ endpoints)**: Impossible for a small zero-dependency repo ([apibreak.dev](https://apibreak.dev/)). Only add endpoints a real agent workflow or test harness demands.
- **Multi-tenant RBAC, OAuth flows, GitHub Apps installation auth**: Conflicts with single-tenant deterministic sandbox design. `FORGE_SHOP_TOKEN` is enough.
- **Production security guarantees / public hosting mode**: Explicitly a disposable local/CI test sandbox.

---

## 6. Risks and unknowns

1. **Octokit and official MCP SDK behavior**: Neither was installed or tested here. *Cheapest experiment*: run a throwaway Node script in `/tmp` using `npm install @octokit/rest @modelcontextprotocol/sdk` against `node main.ts` covering repo → file → PR → comment → check-run.
2. **Linux / Docker cold boot and `git clone` latency**: Benchmarks were run on Windows 11 (`git.exe` process spawn dominated the 454 ms clone). *Cheapest experiment*: run the same benchmark script inside `docker run --rm node:22-alpine`.
3. **Large-repo memory and snapshot scaling**: Largest world tested was 70 KB of source (285 objects → 173.5 KB JSON). *Cheapest experiment*: extend the benchmark script to 1,000 files × 10 KB and measure RSS + snapshot latency/size.
4. **Concurrent multi-agent writes**: All tests and benchmarks ran sequentially. *Cheapest experiment*: fire 20 concurrent `commit_file` calls against the same branch via `Promise.all` and verify final tree consistency and `requestSeq`/logical clock ordering.

---

## 7. Recommended next three moves

1. **Fix determinism & correctness bugs + add tests for the 19 uncovered REST routes** (size: S–M).
   - *Why first*: Lowest risk, highest trust payoff — closes the `requestSeq` leak across resets (`rest.ts:15`), fixes `cancelled` combined status (`rest.ts:1140`), removes dead `tagRef` (`git.ts:119`), deduplicates `isRecord`/`checkKeys`/`CHECK_*`, and fixes stale version/README strings.
2. **Run a real-client compatibility spike (Octokit + official MCP SDK) without adding runtime deps** (size: S).
   - *Why second*: Until real clients connect, "GitHub-compatible" and "MCP-compatible" are only proven against hand-written `fetch` calls. Any protocol mismatch discovered here shapes what to fix next.
3. **Make the GraphQL keep-or-trim decision with evidence** (size: M).
   - *Why third*: `graphql.ts` is 1,002 lines (19.2% of source) with 1 test and live schema lies (`rateLimit`, `labels`, `Issue.comments`). Either back the core types/mutations with tests and remove unimplemented schema entries, or freeze/remove it if no target client uses GraphQL.
