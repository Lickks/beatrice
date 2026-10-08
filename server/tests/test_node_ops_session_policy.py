"""节点收旧控制面推来的会话策略键：滚动升级期新旧控制面共存。"""

from __future__ import annotations

import sys
import tempfile
from pathlib import Path
from unittest.mock import MagicMock

_SERVER = Path(__file__).resolve().parents[1]
if str(_SERVER) not in sys.path:
    sys.path.insert(0, str(_SERVER))

from awb_common.admin import platform_settings as platset  # noqa: E402
from awb_common.config import Settings  # noqa: E402
from awb_common.node_ops import NodeOperations  # noqa: E402


def test_old_control_plane_session_keys(monkeypatch) -> None:
    monkeypatch.setattr(platset, "_write", lambda *a, **k: None)
    monkeypatch.setattr(platset, "apply_to_environ", lambda: None)
    monkeypatch.setattr(platset, "apply_live", lambda **k: None)
    admin = MagicMock()
    ops = NodeOperations(
        MagicMock(),
        projections=MagicMock(),
        resources=None,
        ccmgr=None,
        codex=None,
        settings=Settings(data_dir=Path(tempfile.mkdtemp())),
        admin=admin,
    )
    ops.runtime_config_apply(
        {
            "sessions_max_live": 8,
            "ccmgr_max_live_sessions": 5,
            "ccmgr_session_idle_ms": 900_000,
            "ccmgr_idle_reap_interval_ms": 60_000,
        }
    )
    admin.platform_settings_set.assert_called_once_with({"sessions_idle_ms": 900_000})
