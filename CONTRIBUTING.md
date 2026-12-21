# Contributing to github-core-forge

Thanks for your interest. This project is an agent-native sandbox: a deterministic, disposable GitHub-compatible forge in one Node process. Contributions that keep it small, honest, and dependency-free are welcome.

## Ground rules

- **Zero dependencies.** Node built-ins only. A change that needs an npm package needs a very good reason discussed in an issue first.
- **Determinism is a feature.** The logical clock and in-memory store are deliberate. Do not introduce wall-clock time, randomness, or disk state into request handling without discussing it first.
- **Protocol honesty.** If a surface (git, REST, GraphQL, MCP) cannot do something correctly, say so in code and docs rather than faking a success response.
- **Tests prove it.** New behavior needs a test in `test/` using Node's built-in runner. Protocol changes need an end-to-end test with the real `git` binary where applicable.

## Development

Requires Node.js ≥ 22.18. There is nothing to install.

```sh
node src/main.ts                    # standalone mode, prints its port
node --test 'test/*.test.js'        # run the test suite
```

## Pull requests

1. Open an issue first for anything larger than a bug fix, so the direction is agreed before you spend time on it.
2. Keep commits small and messages short, specific, and imperative (e.g. `Fix v2 upload-pack section order`).
3. Make sure the test suite passes and the README still tells the truth about behavior.
4. Describe what you verified, not just what you changed.

## Reporting bugs

Use the bug report template. Protocol bugs are far easier to fix with the exact request and response — `GIT_TRACE_PACKET=1` output for git issues, or the raw HTTP exchange for REST/GraphQL/MCP.
