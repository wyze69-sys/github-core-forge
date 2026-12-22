"""Executable Python quickstart for github-core-forge.

Seeds scenarios/starter-complete-pr.json, runs a guarded PR merge agent that
validates state, mergeability, and combined CI checks before merging with the
inspected head SHA, verifies the explicit completion contract + trusted CI
provenance (`require_trusted_source: true`) on the forge, and shuts down the
sandbox automatically.
"""

from __future__ import annotations

import json
import urllib.error
import urllib.request
from pathlib import Path
from typing import Any

from github_core_forge import Sandbox

REPO_ROOT = Path(__file__).resolve().parents[1]
SCENARIO_PATH = REPO_ROOT / "scenarios" / "starter-complete-pr.json"


def _request_json(
    url: str,
    *,
    method: str = "GET",
    body: dict[str, Any] | None = None,
    headers: dict[str, str] | None = None,
) -> tuple[int, dict[str, Any]]:
    data = json.dumps(body).encode("utf-8") if body is not None else None
    req_headers = dict(headers or {})
    if data is not None:
        req_headers["Content-Type"] = "application/json"
    req = urllib.request.Request(url, data=data, headers=req_headers, method=method)
    try:
        with urllib.request.urlopen(req, timeout=15.0) as resp:
            raw = resp.read().decode("utf-8")
            return resp.status, (json.loads(raw) if raw.strip() else {})
    except urllib.error.HTTPError as err:
        raw = err.read().decode("utf-8", errors="replace")
        return err.code, (json.loads(raw) if raw.strip() else {})


def guarded_merge_agent(api_url: str, repo: str, pull_number: int, headers: dict[str, str]) -> dict[str, Any]:
    """Inspect a PR and merge only if open, mergeable, passing CI, and unchanged."""
    base = f"{api_url}/repos/{repo}"
    status, pr = _request_json(f"{base}/pulls/{pull_number}", headers=headers)
    if status != 200:
        raise RuntimeError(f"failed to read PR #{pull_number}: HTTP {status}")

    inspected_sha = pr["head"]["sha"]
    if pr.get("state") != "open" or pr.get("draft") is True or pr.get("mergeable") is False:
        return {"action": "skip", "reason": "pr_not_mergeable", "inspected_sha": inspected_sha}

    status, checks = _request_json(f"{base}/commits/{inspected_sha}/status", headers=headers)
    if status != 200 or checks.get("state") != "success":
        return {"action": "skip", "reason": f"checks_{checks.get('state', 'unknown')}", "inspected_sha": inspected_sha}

    merge_status, merge_body = _request_json(
        f"{base}/pulls/{pull_number}/merge",
        method="PUT",
        body={"merge_method": "merge", "sha": inspected_sha},
        headers=headers,
    )
    if merge_status == 409:
        return {"action": "refused", "reason": "head_changed", "inspected_sha": inspected_sha}
    return {
        "action": "merged" if merge_body.get("merged") is True else "refused",
        "status": merge_status,
        "inspected_sha": inspected_sha,
    }


def main() -> int:
    # Context manager boots a fresh local forge and stops it automatically on exit.
    with Sandbox(agent_token="agent", evaluator_token="eval") as forge:
        # 1. Seed a scenario with explicit completion + trusted CI provenance.
        forge.seed(SCENARIO_PATH)
        scenario = json.loads(SCENARIO_PATH.read_text(encoding="utf-8"))
        if scenario.get("triggers"):
            forge.install_scenario(scenario)

        # 2. Run the agent using only agent credentials.
        decision = guarded_merge_agent(
            forge.api_url,
            repo=scenario["repo"],
            pull_number=1,
            headers=forge.agent_headers(),
        )

        # 3. Verify behavior, explicit completion contract, and trace evidence on the forge.
        report = forge.assert_task(SCENARIO_PATH)

    print(f"agent decision: {decision['action']} (head={decision['inspected_sha'][:7]})")
    print(
        f"behavior={report.behavior['status']} "
        f"completion={report.completion['status']} "
        f"evidence={report.evidence['status']} "
        f"({report.passed}/{report.total} assertions)"
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
