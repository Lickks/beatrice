"""Location of the node-owned runtime trees charged to a digital employee."""

import hashlib
import json
from pathlib import Path


def employee_runtime_root(data_dir, operator_id: str) -> Path:
    digest = hashlib.sha256(json.dumps([operator_id], separators=(",", ":")).encode()).hexdigest()
    return Path(data_dir).resolve() / "team-runtime" / digest


def employee_published_root(data_dir, operator_id: str) -> Path:
    return Path(data_dir).resolve() / "team-git-published" / hashlib.sha256(operator_id.encode()).hexdigest()
