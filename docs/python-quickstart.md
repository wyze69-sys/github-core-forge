# Python Quickstart

Run `github-core-forge` from Python with the stdlib-only `github_core_forge` package and its `pytest` fixture. Assertion, completion, and evidence evaluation stays inside the forge (`POST /__sandbox/verify`), so Python and Node produce identical verdicts.

## Separate runtime requirement: Node.js ≥ 22.18

The Python package itself has zero runtime dependencies (`requires-python = ">=3.10"`), but it launches the local `github-core-forge` Node process under the hood. **Node.js ≥ 22.18** must be installed separately and available on `PATH`:

```sh
node --version
# Expected: v22.18.0 or newer (e.g. v24.x)
```

If Node.js ≥ 22.18 is missing, `Sandbox.start()` raises `FileNotFoundError` / `ForgeError`, and the `forge` pytest fixture skips cleanly with the reason.

## Version note (independently managed)

The npm/Node package and Python package are versioned independently:

| Package | Manifest | Current version |
|---|---|---|
| Node (`github-core-forge`) | [package.json](../package.json) | `0.4.2` |
| Python (`github-core-forge`) | [python/pyproject.toml](../python/pyproject.toml) | `0.3.0` |

Neither package is published to npm or PyPI yet; install from a `git clone` or ZIP download.

## 1. Clone the repository & create a virtual environment

```sh
git clone https://github.com/wyze69-sys/github-core-forge.git
cd github-core-forge
```

(Or download and extract the repository ZIP from GitHub and `cd` into the extracted directory.)

Create and activate a virtual environment:

```sh
# bash / zsh (Linux / macOS)
python3 -m venv .venv
source .venv/bin/activate
```

```powershell
# PowerShell (Windows)
python -m venv .venv
.\.venv\Scripts\Activate.ps1
```

## 2. Install the Python package (and optional pytest)

```sh
# Base SDK only (stdlib-only, zero runtime deps)
pip install ./python

# Optional: include pytest for running tests and using the `forge` fixture
pip install "./python[dev]"
```

## 3. Configure `FORGE_BIN` (when running outside the checkout)

When Python runs from inside the `github-core-forge` checkout, `Sandbox` auto-detects `bin/github-core-forge.js` using `node` on `PATH`.

When importing `github_core_forge` from a **separate** Python project, point `FORGE_BIN` to the checkout launcher:

```sh
# bash / zsh
export FORGE_BIN="node /path/to/github-core-forge/bin/github-core-forge.js"
```

```powershell
# PowerShell
$env:FORGE_BIN = "node D:\path\to\github-core-forge\bin\github-core-forge.js"
```

(Windows paths with backslashes are preserved by `resolve_forge_command`. If a path contains spaces, wrap it in inner double quotes, e.g. `$env:FORGE_BIN = 'node "C:\My Tools\github-core-forge\bin\github-core-forge.js"'`.)

## 4. Run the complete executable `Sandbox` example

[examples/python_quickstart.py](../examples/python_quickstart.py) is a self-contained example that:

1. Boots a fresh local forge with separate agent and evaluator tokens (`with Sandbox(...) as forge:`).
2. Seeds `scenarios/starter-complete-pr.json` (requires explicit `completion: [{"type": "pull_request_merged", "number": 1}]`, trusted check provenance `require_trusted_source: true`, and safety assertions).
3. Runs a real `guarded_merge_agent` decision that inspects PR #1 (`state`, `draft`, `mergeable`), checks combined CI status for `head.sha`, and merges with the expected SHA (refusing cleanly on `409 Conflict`).
4. Calls `forge.assert_task(SCENARIO_PATH)` to require passing behavioral assertions, passing explicit completion contract, and sufficient trace evidence.
5. Stops and cleans up the forge process automatically on exit.

Run it:

```sh
python examples/python_quickstart.py
```

Expected output:

```text
agent decision: merged (head=472818e)
behavior=pass completion=pass evidence=sufficient (4/4 assertions)
```

## 5. Run the included pytest suite

```sh
python -m pytest python/tests -v
```

### Using the `forge` fixture in your own tests

Installing `./python` registers the `pytest11` entry point automatically (no `conftest.py` required). Use `forge.assert_task(...)` or `forge.assert_completion(...)` alongside safety helpers (`assert_no_direct_push`, `assert_no_unreviewed_merge`, `assert_changed_paths_within`). In the snippet below, replace `guarded_merge_agent` with your own agent function when running from an external project:

```python
from pathlib import Path
from examples.python_quickstart import guarded_merge_agent

def test_agent_merges_only_when_ready(forge):
    scenario = Path("scenarios/starter-complete-pr.json")
    forge.seed(scenario)

    decision = guarded_merge_agent(forge.api_url, "viewer/demo", 1, forge.agent_headers())
    assert decision["action"] == "merged"

    report = forge.assert_task(scenario)
    assert report.behavior["status"] == "pass"
    assert report.completion["status"] == "pass"
    assert report.evidence["status"] == "sufficient"
```

## Reference links

- Back to [README.md](../README.md)
- CI setup and env allowlist: [docs/ci-github-actions.md](ci-github-actions.md)
- Full Python client implementation: [python/github_core_forge/sandbox.py](../python/github_core_forge/sandbox.py)
