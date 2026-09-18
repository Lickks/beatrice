"""跨用例共享的进程级状态清理，以及「本机跑不了」的统一定界。

这里放两类东西，都是**所有用例共有**的问题，不是某个文件的私事：

1. 模块级缓存的清理（``_reset_secret_filter_cache``，见其 docstring）。
2. Windows 上跑不了的那部分：``os.chown`` 根本不存在，真 MySQL 也不在。
   前者就地补上让它**真跑断言**；后者明确跳过并说明理由，别让它拖慢整轮。
"""

import os
import socket

import pytest


@pytest.fixture(autouse=True)
def _reset_secret_filter_cache():
    """每个用例前后各清一次 collect_secret_values 的模块级缓存。"""
    try:
        from awb_node import secret_filter
    except Exception:  # noqa: BLE001 - 不是所有测试环境都装得上 awb_node
        yield
        return
    secret_filter._cached = None
    yield
    secret_filter._cached = None


@pytest.fixture(autouse=True)
def _windows_has_no_chown(monkeypatch):
    """Windows 的 ``os`` 模块**没有** ``chown``：``os.chown(...)`` 抛的是
    ``AttributeError``，不是 ``OSError``——产品代码里 ``except OSError`` 兜不住，
    一个 setUp 就能带走整个类（``test_engine_auth`` 的 Codex 模式用例就是这么红的）。

    补一个 no-op 让用例在本机**真跑断言**，而不是整片跳过：这些用例验的是认证模式
    的存取，跟属主无关。Linux 上什么都不做（真有 ``os.chown``）。

    不用 ``patch(..., create=True)`` 逐文件写：那是同一件事抄十几遍，漏一个就再红一片。
    """
    if os.name != "nt":
        yield
        return
    from unittest.mock import patch

    with patch("os.chown", lambda *a, **k: None, create=True):
        yield


#: 真 MySQL 依赖：这些模块 import 了 ``test_mysql_util`` 的构造器，用例体一律要
#: 连库。本机没有 MySQL（Server 跑在远程 lab），不拦的话每个用例在 ``wait_mysql``
#: 里干等 90 秒——整轮就是这样从十几秒拖成十几分钟的。
_MYSQL_MODULE_MARKERS = ("store_for_test", "wait_mysql", "mysql_from_env", "settings_for_test")


def _mysql_reachable(timeout: float = 1.0) -> bool:
    host = os.environ.get("AWB_MYSQL_HOST", "127.0.0.1")
    port = int(os.environ.get("AWB_MYSQL_PORT", "3306"))
    try:
        with socket.create_connection((host, port), timeout=timeout):
            return True
    except OSError:
        return False


def pytest_collection_modifyitems(config, items):
    """MySQL 连不上就把依赖它的用例标 skip。

    判据是「模块里有没有 import 那几个构造器」，不是硬编码文件名：新写的连库用例
    自动被覆盖，不必回来改这里。
    """
    if _mysql_reachable():
        return
    skip = pytest.mark.skip(reason="需要 MySQL（本机没起，Server 测试跑在远程 lab）")
    for item in items:
        module = getattr(item, "module", None)
        if module is None:
            continue
        if any(name in vars(module) for name in _MYSQL_MODULE_MARKERS):
            item.add_marker(skip)
