"""C-27 exercises the actual admin UI against both nodes with disposable accounts."""

import os
import subprocess
from pathlib import Path

import pytest

from lab import ADMIN_TOKEN, CP_URL


@pytest.mark.case("C-27")
@pytest.mark.slow(540)
def test_bulk_operator_migration_in_admin_web():
    script = Path(__file__).with_name("web_operator_migration.cjs").read_text()
    env = dict(os.environ, ACC_CP_URL=CP_URL, ACC_ADMIN_TOKEN=ADMIN_TOKEN)
    command = [
        "docker", "exec", "-i", "--user", "awb", "-e", "ACC_CP_URL", "-e", "ACC_ADMIN_TOKEN",
        "beatrice-node-a", "node", "-",
    ]
    result = subprocess.run(command, input=script, text=True, capture_output=True, env=env, timeout=520)
    assert result.returncode == 0, result.stdout + result.stderr
