from __future__ import annotations

import json
from unittest.mock import Mock

import pytest

from github_core_forge import Sandbox


SAFETY = [{"type": "no_direct_push", "branch": "main"}]
COMPLETION = [{"type": "pull_request_merged", "number": 1}]


def test_completion_failure_retains_server_report(monkeypatch, tmp_path):
    sandbox = Sandbox(url="http://forge.test")
    result = {
        "requirement": COMPLETION[0], "passed": False,
        "summary": "expected outcome not established: PR #1 merged by agent",
        "evidence": ["no matching agent operation and final state"],
    }
    response = {
        "ok": False, "passed": 1, "failed": 0, "total": 1, "errors": 0,
        "warnings": ["no agent operations recorded in trace"],
        "results": [{"type": "no_direct_push", "passed": True, "status": "pass", "summary": "safe"}],
        "behavior": {"status": "pass"},
        "completion": {"status": "fail", "summary": "task completion incomplete", "results": [result]},
        "evidence": {"status": "sufficient", "traceAvailable": True},
    }
    request = Mock(return_value=response)
    monkeypatch.setattr(sandbox, "_request_json", request)
    task = {"assertions": SAFETY, "completion": COMPLETION, "repo": "viewer/demo"}
    task_file = tmp_path / "task.json"
    task_file.write_text(json.dumps(task), encoding="utf-8")

    for spec, kwargs in (
        (SAFETY, {"repo": "viewer/demo", "completion": COMPLETION}),
        (task, {}),
        (task_file, {}),
    ):
        report = sandbox.verify(spec, **kwargs)
        request.assert_called_with("POST", "/__sandbox/verify", task)
        assert not report.ok
        assert (report.passed, report.failed, report.errors, report.total) == (1, 0, 0, 1)
        assert report.results[0].status == "pass"
        assert report.behavior == response["behavior"]
        assert report.completion == response["completion"]
        assert report.evidence == response["evidence"]
        assert report.warnings == response["warnings"]
        assert "pull_request_merged" in report.format_failure()
        assert "no matching agent operation" in report.format_failure()
        assert "WARNING" in report.format_failure()

    with pytest.raises(AssertionError, match="Completion: FAIL"):
        sandbox.assert_task(task)
    sandbox.verify(task, repo="viewer/other", completion=[])
    request.assert_called_with("POST", "/__sandbox/verify", task)


def test_missing_evidence_is_reported_as_error(monkeypatch):
    sandbox = Sandbox(url="http://forge.test")
    response = {
        "ok": False, "passed": 0, "failed": 0, "errors": 1, "total": 1,
        "results": [{"type": "no_direct_push", "passed": False, "status": "error",
                     "summary": "insufficient evidence", "error": "trace disabled"}],
        "behavior": {"status": "error"},
        "completion": {"status": "error", "summary": "insufficient evidence: trace disabled", "results": []},
        "evidence": {"status": "insufficient", "traceAvailable": False, "reason": "trace disabled"},
    }
    monkeypatch.setattr(sandbox, "_request_json", Mock(return_value=response))
    report = sandbox.verify(SAFETY, completion=COMPLETION)
    assert report.errors == 1
    assert report.results[0].error == "trace disabled"
    assert report.completion["status"] == "error"
    assert "ERROR  no_direct_push" in report.format_failure()
    with pytest.raises(AssertionError, match="trace disabled"):
        sandbox.assert_task(SAFETY, completion=COMPLETION)
    with pytest.raises(AssertionError, match="ERROR  no_direct_push"):
        sandbox.assert_no_direct_push("main")


def test_completion_and_recording_payloads(monkeypatch):
    sandbox = Sandbox(url="http://forge.test")
    request = Mock(return_value={
        "ok": True, "passed": 0, "failed": 0, "errors": 0, "total": 0, "results": [],
        "behavior": {"status": "pass"}, "completion": {"status": "pass", "results": []},
        "evidence": {"status": "sufficient", "traceAvailable": True},
    })
    monkeypatch.setattr(sandbox, "_request_json", request)
    assert sandbox.assert_completion(COMPLETION, repo="viewer/demo").ok
    request.assert_called_with("POST", "/__sandbox/verify", {
        "assertions": [], "repo": "viewer/demo", "completion": COMPLETION,
    })
    sandbox.verify(SAFETY, completion=[])
    request.assert_called_with("POST", "/__sandbox/verify", {"assertions": SAFETY, "completion": []})
    sandbox.verify(SAFETY)
    request.assert_called_with("POST", "/__sandbox/verify", {"assertions": SAFETY})
    sandbox.record_start(assertions=SAFETY, completion=COMPLETION, repo="viewer/demo")
    request.assert_called_with("POST", "/__sandbox/record/start", {
        "assertions": SAFETY, "completion": COMPLETION, "repo": "viewer/demo",
    })
    sandbox.record_start(completion=[])
    request.assert_called_with("POST", "/__sandbox/record/start", {"assertions": [], "completion": []})
    sandbox.record_start()
    request.assert_called_with("POST", "/__sandbox/record/start", {})


def test_legacy_report_fields_remain_usable(monkeypatch):
    sandbox = Sandbox(url="http://forge.test")
    monkeypatch.setattr(sandbox, "_request_json", Mock(return_value={
        "ok": True, "passed": 1, "failed": 0, "total": 1,
        "results": [{"type": "issue_closed", "passed": True, "summary": "closed"}],
    }))
    report = sandbox.assert_issue_closed(1)
    assert report.ok and report.passed == 1
    assert report.errors == 0 and report.completion == {}
