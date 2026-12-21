"""pytest fixtures for github-core-forge."""

from __future__ import annotations

import pytest

from .sandbox import Sandbox, node_is_available


@pytest.fixture(scope="session")
def _forge_server():
    available, reason = node_is_available()
    if not available:
        pytest.skip(f"github-core-forge requires Node.js >=22.18 ({reason})")
    with Sandbox(
        agent_token="pytest-agent-token",
        evaluator_token="pytest-evaluator-token",
    ) as sandbox:
        yield sandbox


@pytest.fixture()
def forge(_forge_server: Sandbox) -> Sandbox:
    """Provide a clean github-core-forge Sandbox reset before each test."""
    _forge_server.reset()
    return _forge_server
