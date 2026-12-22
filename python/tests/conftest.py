from __future__ import annotations

import sys
from importlib.util import find_spec
from pathlib import Path

if find_spec("github_core_forge") is None:
    PYTHON_DIR = Path(__file__).resolve().parents[1]
    sys.path.insert(0, str(PYTHON_DIR))

from github_core_forge import pytest_plugin


def pytest_configure(config):
    # Installed packages already register this plugin via the pytest11 entry point.
    if not config.pluginmanager.is_registered(pytest_plugin):
        config.pluginmanager.register(pytest_plugin)
