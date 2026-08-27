"""网关清单缓存不能被 list_models 污染。

``list_models`` 会往拿到的列表里 insert 默认模型、跑 admin override、再排序。
以前它拿到的是缓存对象本身,于是「网关到底有哪些模型」这个事实被就地改写 ——
一个网关根本没有的默认模型会出现在后续每一个读缓存的人眼里。挑辅助模型正是
靠这个区分做的(见 model_oneshot._serveable_ids),污染了就选中一个必然 503 的
模型。
"""

from __future__ import annotations

import time
from typing import Any

import pytest

from awb_server import engine_auth, models


@pytest.fixture(autouse=True)
def _gateway(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(engine_auth, "get_mode", lambda: "gateway")
    monkeypatch.setattr(models, "_default_model_id", lambda: "ghost-flash")
    monkeypatch.setattr(
        models, "apply_admin_overrides", lambda entries, **_k: entries
    )
    monkeypatch.setattr(
        models,
        "_gateway_models_cache",
        (time.monotonic(), ([{"id": "real-a"}, {"id": "real-b"}], None)),
    )


def test_list_models_does_not_poison_the_gateway_cache() -> None:
    before = models.gateway_model_ids()
    assert before == ["real-a", "real-b"]

    catalog: list[dict[str, Any]] = models.list_models()["models"]
    # 默认模型仍然要出现在给桌面的目录里 —— 模型选择器靠它兜底显示。
    assert "ghost-flash" in [entry["id"] for entry in catalog]

    # 但网关清单必须原封不动,连调两次也不能越读越长。
    assert models.gateway_model_ids() == before
    models.list_models()
    assert models.gateway_model_ids() == before
