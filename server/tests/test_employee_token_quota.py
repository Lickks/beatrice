"""控制面的「数字员工默认额度」：存进 runtime.config 下发给节点，None = 跟随成员默认。"""

from __future__ import annotations

from pathlib import Path

import pytest


def _service(tmp_path: Path):
    from awb_common.config import Settings
    from awb_cp.service import ControlPlaneService
    from test_control_plane import sqlite_control_store

    settings = Settings(role="control-plane", data_dir=tmp_path, admin_token="t")
    return ControlPlaneService(store=sqlite_control_store(), signer=None, settings=settings)  # type: ignore[arg-type]


def test_employee_default_set_clear_and_validate(tmp_path: Path) -> None:
    from awb_cp.service import ControlPlaneError

    service = _service(tmp_path)
    assert service.platform_settings()["token_quota"]["employee_quota_5h"] is None

    service.apply_platform_settings({"employee_token_quota_5h": 2_000_000})
    assert service.runtime_config()["settings"]["employee_token_quota_5h"] == 2_000_000
    assert service.platform_settings()["token_quota"]["employee_quota_5h"] == 2_000_000

    # 清空 = 跟随成员默认；节点收到 None 会删掉本地值
    service.apply_platform_settings({"employee_token_quota_5h": None})
    assert service.runtime_config()["settings"]["employee_token_quota_5h"] is None

    with pytest.raises(ControlPlaneError):
        service.apply_platform_settings({"employee_token_quota_5h": -1})
