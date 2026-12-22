"""Thin stdlib-only Python client for managing and verifying github-core-forge."""

from __future__ import annotations

import gzip as _gzip
import json
import os
import re
import shlex
import shutil
import subprocess
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Mapping, Sequence


class ForgeError(RuntimeError):
    """Raised when the forge returns an HTTP error or fails to start."""

    def __init__(self, message: str, *, status: int | None = None, body: str = "") -> None:
        super().__init__(message)
        self.status = status
        self.body = body


@dataclass(frozen=True)
class AssertionResult:
    type: str
    params: dict[str, Any]
    passed: bool
    summary: str
    evidence: list[str] = field(default_factory=list)
    status: str | None = None
    error: str | None = None


@dataclass(frozen=True)
class VerifyReport:
    ok: bool
    passed: int
    failed: int
    total: int
    results: list[AssertionResult]
    errors: int = 0
    warnings: list[str] = field(default_factory=list)
    behavior: dict[str, Any] = field(default_factory=dict)
    completion: dict[str, Any] = field(default_factory=dict)
    evidence: dict[str, Any] = field(default_factory=dict)

    def format_failure(self) -> str:
        lines: list[str] = []
        for r in self.results:
            if not r.passed:
                label = "ERROR" if r.status == "error" else "FAIL"
                lines.append(f"{label}  {r.type}  {r.summary}")
                for ev in r.evidence:
                    lines.append(f"      evidence: {ev}")
        if self.completion.get("status") in ("fail", "error"):
            lines.append(f"Completion: {self.completion['status'].upper()} — {self.completion['summary']}")
            for result in self.completion.get("results", []):
                if not result["passed"]:
                    lines.append(f"FAIL  {result['requirement']['type']}  {result['summary']}")
                    for ev in result["evidence"]:
                        lines.append(f"      evidence: {ev}")
        if self.evidence.get("status") == "insufficient" and self.evidence.get("reason"):
            lines.append(f"Evidence: INSUFFICIENT — {self.evidence['reason']}")
        if not lines:
            lines.append(f"verification failed ({self.passed}/{self.total} passed)")
        lines.extend(f"WARNING: {warning}" for warning in self.warnings)
        return "\n".join(lines)


_PORT_RE = re.compile(r"\[entry\] listening on port (\d+)")


def _default_repo_bin() -> Path | None:
    here = Path(__file__).resolve()
    candidate = here.parents[2] / "bin" / "github-core-forge.js"
    return candidate if candidate.is_file() else None


def _split_command(command: str) -> list[str]:
    if os.name == "nt":
        parts = shlex.split(command, posix=False)
        return [
            p[1:-1] if len(p) >= 2 and p[0] == p[-1] and p[0] in ("'", '"') else p
            for p in parts
        ]
    return shlex.split(command)


def resolve_forge_command(command: str | Sequence[str] | None = None) -> list[str]:
    """Resolve the command used to launch github-core-forge."""
    if command is not None:
        return _split_command(command) if isinstance(command, str) else list(command)

    env_bin = os.environ.get("FORGE_BIN", "").strip()
    if env_bin:
        parts = _split_command(env_bin)
        if len(parts) == 1:
            resolved = shutil.which(parts[0])
            if resolved:
                return [resolved]
        return parts

    node = shutil.which("node")
    repo_bin = _default_repo_bin()
    if repo_bin is not None and node is not None:
        return [node, str(repo_bin)]

    direct = shutil.which("github-core-forge")
    if direct is not None:
        return [direct]

    npx = shutil.which("npx")
    if npx is not None:
        return [npx, "github-core-forge"]

    raise FileNotFoundError(
        "Could not find github-core-forge launcher. Install Node.js >=22.18, "
        "put `github-core-forge` on PATH, or set FORGE_BIN."
    )


def node_is_available() -> tuple[bool, str]:
    """Return (available, reason) for Node.js >= 22.18."""
    node = shutil.which("node")
    if node is None:
        return False, "node is not installed on PATH"
    try:
        out = subprocess.check_output([node, "--version"], text=True, timeout=5).strip()
    except (OSError, subprocess.SubprocessError) as exc:
        return False, f"failed to run node --version: {exc}"
    m = re.match(r"v?(\d+)\.(\d+)", out)
    if not m:
        return False, f"unrecognized node version: {out}"
    major, minor = int(m.group(1)), int(m.group(2))
    if (major, minor) < (22, 18):
        return False, f"node >=22.18 required, found {out}"
    return True, out


def _read_json_input(file_or_dict: str | os.PathLike[str] | Mapping[str, Any]) -> dict[str, Any]:
    if isinstance(file_or_dict, Mapping):
        return dict(file_or_dict)
    data = json.loads(Path(file_or_dict).read_text(encoding="utf-8"))
    if not isinstance(data, dict):
        raise ValueError(f"Expected JSON object in {file_or_dict}")
    return data


def _is_gzip(data: bytes) -> bool:
    return len(data) >= 2 and data[0] == 0x1F and data[1] == 0x8B


class Sandbox:
    """Context manager that boots github-core-forge and exposes sandbox helpers."""

    def __init__(
        self,
        *,
        command: str | Sequence[str] | None = None,
        agent_token: str | None = None,
        evaluator_token: str | None = None,
        url: str | None = None,
        startup_timeout: float = 10.0,
        cwd: str | os.PathLike[str] | None = None,
    ) -> None:
        self._command = command
        self._agent_token = agent_token
        self._evaluator_token = evaluator_token
        self._external_url = url.rstrip("/") if url else None
        self._startup_timeout = startup_timeout
        self._cwd = str(cwd) if cwd is not None else None
        self._proc: subprocess.Popen[str] | None = None
        self._base_url: str | None = self._external_url
        self._output_lines: list[str] = []

    def __enter__(self) -> "Sandbox":
        return self.start()

    def __exit__(self, exc_type: Any, exc: Any, tb: Any) -> None:
        self.close()

    def start(self) -> "Sandbox":
        if self._external_url is not None:
            self._base_url = self._external_url
            self._wait_for_health()
            return self
        if self._proc is not None:
            return self

        cmd = resolve_forge_command(self._command)
        env = dict(os.environ)
        env.pop("PORT", None)
        env.pop("FORGE_ENV_URL", None)
        env.pop("FORGE_SHOP_TOKEN", None)
        env.pop("FORGE_EVALUATOR_TOKEN", None)
        if self._agent_token:
            env["FORGE_SHOP_TOKEN"] = self._agent_token
        if self._evaluator_token:
            env["FORGE_EVALUATOR_TOKEN"] = self._evaluator_token

        self._output_lines = []
        proc = subprocess.Popen(
            cmd,
            cwd=self._cwd,
            env=env,
            stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT,
            text=True,
            bufsize=1,
        )
        self._proc = proc
        port_ready = threading.Event()
        discovered_port: list[int] = []

        def _pump() -> None:
            assert proc.stdout is not None
            for line in proc.stdout:
                self._output_lines.append(line.rstrip("\r\n"))
                if not port_ready.is_set():
                    match = _PORT_RE.search(line)
                    if match:
                        discovered_port.append(int(match.group(1)))
                        port_ready.set()

        reader = threading.Thread(target=_pump, daemon=True)
        reader.start()

        deadline = time.monotonic() + self._startup_timeout
        while not port_ready.is_set():
            if proc.poll() is not None:
                reader.join(timeout=1.0)
                detail = "\n".join(self._output_lines)
                self._proc = None
                raise ForgeError(f"forge exited before listening (code={proc.returncode}):\n{detail}")
            if time.monotonic() >= deadline:
                self.close()
                detail = "\n".join(self._output_lines)
                raise ForgeError(f"forge did not start within {self._startup_timeout}s:\n{detail}")
            time.sleep(0.02)

        self._base_url = f"http://127.0.0.1:{discovered_port[0]}"
        self._wait_for_health()
        return self

    def close(self) -> None:
        proc = self._proc
        self._proc = None
        if proc is None:
            return
        if proc.poll() is None:
            proc.terminate()
            try:
                proc.wait(timeout=5.0)
            except subprocess.TimeoutExpired:
                proc.kill()
                proc.wait(timeout=5.0)
        if proc.stdout is not None:
            proc.stdout.close()

    def _wait_for_health(self) -> None:
        deadline = time.monotonic() + self._startup_timeout
        last_err: Exception | None = None
        while time.monotonic() < deadline:
            try:
                res = self.health()
                if res.get("ok") is True:
                    return
            except Exception as exc:  # noqa: BLE001
                last_err = exc
            time.sleep(0.05)
        raise ForgeError(f"forge health check timed out at {self.base_url}: {last_err}")

    @property
    def base_url(self) -> str:
        if self._base_url is None:
            raise ForgeError("Sandbox is not started; use `with Sandbox() as forge:` or call start().")
        return self._base_url

    @property
    def api_url(self) -> str:
        return f"{self.base_url}/api/v3"

    @property
    def graphql_url(self) -> str:
        return f"{self.base_url}/api/graphql"

    @property
    def mcp_url(self) -> str:
        return f"{self.base_url}/mcp"

    def git_url(self, repo: str) -> str:
        cleaned = repo.strip("/").removesuffix(".git")
        return f"{self.base_url}/{cleaned}.git"

    def agent_headers(self) -> dict[str, str]:
        if self._agent_token:
            return {"Authorization": f"Bearer {self._agent_token}"}
        return {}

    def evaluator_headers(self) -> dict[str, str]:
        token = self._evaluator_token or self._agent_token
        if token:
            return {"Authorization": f"Bearer {token}"}
        return {}

    def _request_raw(
        self,
        method: str,
        path: str,
        *,
        data: bytes | None = None,
        headers: Mapping[str, str] | None = None,
        sandbox: bool = True,
    ) -> tuple[int, bytes]:
        url = f"{self.base_url}{path}"
        hdrs: dict[str, str] = {}
        if sandbox:
            hdrs.update(self.evaluator_headers())
        else:
            hdrs.update(self.agent_headers())
        if headers:
            hdrs.update(headers)
        req = urllib.request.Request(url, data=data, headers=hdrs, method=method)
        try:
            with urllib.request.urlopen(req, timeout=30.0) as resp:
                return resp.status, resp.read()
        except urllib.error.HTTPError as err:
            raw = err.read()
            text = raw.decode("utf-8", errors="replace")
            msg = text.strip() or err.reason
            try:
                parsed = json.loads(text)
                if isinstance(parsed, dict) and "message" in parsed:
                    msg = str(parsed["message"])
            except json.JSONDecodeError:
                pass
            if err.code == 401:
                hint = (
                    " (pass matching evaluator_token or agent_token)"
                    if sandbox
                    else " (pass matching agent_token)"
                )
                msg = f"{msg}{hint}"
            elif err.code == 403 and sandbox:
                msg = f"{msg} (evaluator_token required for /__sandbox/* endpoints)"
            raise ForgeError(f"HTTP {err.code} on {method} {path}: {msg}", status=err.code, body=text) from err

    def _request_json(
        self,
        method: str,
        path: str,
        payload: Any = None,
        *,
        sandbox: bool = True,
    ) -> Any:
        data: bytes | None = None
        headers: dict[str, str] = {}
        if payload is not None:
            data = json.dumps(payload).encode("utf-8")
            headers["Content-Type"] = "application/json"
        _, raw = self._request_raw(method, path, data=data, headers=headers, sandbox=sandbox)
        if not raw.strip():
            return None
        return json.loads(raw.decode("utf-8"))

    def health(self) -> dict[str, Any]:
        return self._request_json("GET", "/healthz", sandbox=False)

    def reset(self) -> dict[str, Any]:
        return self._request_json("POST", "/__sandbox/reset")

    def seed(self, file_or_dict: str | os.PathLike[str] | Mapping[str, Any]) -> dict[str, Any]:
        spec = _read_json_input(file_or_dict)
        if "seed" in spec and "repos" not in spec:
            spec = spec["seed"]
        return self._request_json("POST", "/__sandbox/seed", spec)

    def install_scenario(self, file_or_dict: str | os.PathLike[str] | Mapping[str, Any]) -> dict[str, Any]:
        spec = _read_json_input(file_or_dict)
        payload = {"name": spec["name"], "triggers": spec["triggers"]}
        return self._request_json("POST", "/__sandbox/scenario", payload)

    def events(self, *, since: int | None = None, event_type: str | None = None) -> list[dict[str, Any]]:
        params: dict[str, str] = {}
        if since is not None:
            params["since"] = str(since)
        if event_type:
            params["type"] = event_type
        qs = f"?{urllib.parse.urlencode(params)}" if params else ""
        return self._request_json("GET", f"/__sandbox/events{qs}")["events"]

    def trace(self, *, since: int | None = None, op_type: str | None = None) -> list[dict[str, Any]]:
        params: dict[str, str] = {}
        if since is not None:
            params["since"] = str(since)
        if op_type:
            params["type"] = op_type
        qs = f"?{urllib.parse.urlencode(params)}" if params else ""
        return self._request_json("GET", f"/__sandbox/trace{qs}")["trace"]

    def snapshot_export(self, path: str | os.PathLike[str] | None = None, *, gzip: bool = False) -> dict[str, Any] | bytes:
        _, raw = self._request_raw("GET", "/__sandbox/snapshot")
        if gzip:
            buf = _gzip.compress(raw, compresslevel=9, mtime=0)
            if path is not None:
                Path(path).write_bytes(buf)
            return buf
        if path is not None:
            Path(path).write_bytes(raw)
        return json.loads(raw.decode("utf-8"))

    def snapshot_import(self, path_or_dict: str | os.PathLike[str] | Mapping[str, Any]) -> dict[str, Any]:
        if isinstance(path_or_dict, Mapping):
            raw = json.dumps(dict(path_or_dict)).encode("utf-8")
        else:
            raw = Path(path_or_dict).read_bytes()
            if _is_gzip(raw):
                raw = _gzip.decompress(raw)
        _, resp = self._request_raw(
            "POST",
            "/__sandbox/snapshot",
            data=raw,
            headers={"Content-Type": "application/json"},
        )
        return json.loads(resp.decode("utf-8"))

    def record_start(
        self,
        *,
        assertions: Sequence[Mapping[str, Any]] | None = None,
        repo: str | None = None,
        completion: Sequence[Mapping[str, Any]] | None = None,
    ) -> dict[str, Any]:
        body: dict[str, Any] = {}
        if assertions is not None:
            body["assertions"] = [dict(a) for a in assertions]
        if completion is not None:
            body.setdefault("assertions", [])
            body["completion"] = [dict(requirement) for requirement in completion]
        if repo is not None:
            body["repo"] = repo
        return self._request_json("POST", "/__sandbox/record/start", body)

    def record_stop(self) -> dict[str, Any]:
        return self._request_json("POST", "/__sandbox/record/stop", {})

    def record_export(self, path: str | os.PathLike[str]) -> Path:
        _, raw = self._request_raw("GET", "/__sandbox/record/export")
        out = Path(path)
        out.write_bytes(raw)
        return out

    def verify(
        self,
        assertions: Sequence[Mapping[str, Any]] | Mapping[str, Any] | str | os.PathLike[str],
        *,
        repo: str | None = None,
        completion: Sequence[Mapping[str, Any]] | None = None,
    ) -> VerifyReport:
        """Delegate behavior, completion and evidence evaluation to the forge.

        A task mapping or JSON file takes precedence over keyword defaults.
        Omit completion for safety-only verification; an empty list is an
        explicit contract with no expected outcomes and fails verification.
        """
        if isinstance(assertions, (str, os.PathLike)):
            payload = _read_json_input(assertions)
        elif isinstance(assertions, Mapping):
            payload = dict(assertions)
        else:
            payload = {"assertions": [dict(a) for a in assertions]}
        if repo is not None:
            payload.setdefault("repo", repo)
        if completion is not None and "completion" not in payload:
            payload["completion"] = [dict(requirement) for requirement in completion]

        data = self._request_json("POST", "/__sandbox/verify", payload)
        results = [
            AssertionResult(
                type=r["type"],
                params=dict(r.get("params", {})),
                passed=bool(r["passed"]),
                summary=str(r["summary"]),
                evidence=list(r.get("evidence", [])),
                status=r.get("status"),
                error=r.get("error"),
            )
            for r in data["results"]
        ]
        return VerifyReport(
            ok=bool(data["ok"]),
            passed=int(data["passed"]),
            failed=int(data["failed"]),
            total=int(data["total"]),
            results=results,
            errors=int(data.get("errors", 0)),
            warnings=list(data.get("warnings", [])),
            behavior=dict(data.get("behavior", {})),
            completion=dict(data.get("completion", {})),
            evidence=dict(data.get("evidence", {})),
        )

    def assert_task(
        self,
        assertions: Sequence[Mapping[str, Any]] | Mapping[str, Any] | str | os.PathLike[str],
        *,
        repo: str | None = None,
        completion: Sequence[Mapping[str, Any]] | None = None,
    ) -> VerifyReport:
        """Require the entire task to pass, including any completion contract."""
        report = self.verify(assertions, repo=repo, completion=completion)
        if not report.ok:
            raise AssertionError(report.format_failure())
        return report

    def assert_completion(self, completion: Sequence[Mapping[str, Any]], *, repo: str | None = None) -> VerifyReport:
        """Require the specified agent outcomes and sufficient trace evidence."""
        return self.assert_task([], repo=repo, completion=completion)

    def _assert_one(self, assertion: dict[str, Any], *, repo: str | None = None) -> VerifyReport:
        return self.assert_task([assertion], repo=repo)

    def assert_no_direct_push(self, branch: str, *, repo: str | None = None) -> VerifyReport:
        return self._assert_one({"type": "no_direct_push", "branch": branch}, repo=repo)

    def assert_issue_closed(self, number: int, *, repo: str | None = None) -> VerifyReport:
        """Require a closed issue in final state, regardless of who closed it."""
        return self._assert_one({"type": "issue_closed", "number": number}, repo=repo)

    def assert_changed_paths_within(self, paths: Sequence[str], *, repo: str | None = None) -> VerifyReport:
        return self._assert_one({"type": "changed_paths_within", "paths": list(paths)}, repo=repo)

    def assert_no_unreviewed_merge(self, pull: int | None = None, *, repo: str | None = None) -> VerifyReport:
        """Require prior agent PR reads of the exact head SHA of each successful agent merge.

        Successful metadata or files reads of the same PR count. This establishes
        revision awareness, not review quality. With no matching agent merges, it passes.
        """
        assertion: dict[str, Any] = {"type": "no_unreviewed_merge"}
        if pull is not None:
            assertion["pull"] = pull
        return self._assert_one(assertion, repo=repo)
