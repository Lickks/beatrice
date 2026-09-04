"""跨用例共享的进程级状态清理。

`awb_node.secret_filter.collect_secret_values()` 带一个 5 秒 TTL 的模块级缓存。
任何用例调过它之后，缓存里就留着**那一刻**的 env / oauth 快照；同一进程里后跑的
用例改了 env 再调，拿到的仍是旧值。

这在 codex 接入新增测试文件之前一直没暴露：那时只有 test_secret_filter.py 一家
调它。新增 test_codex_host.py 后按字母序排在前面，先把缓存写脏，
test_secret_filter.py 的脱敏断言就整片失败——现象是「密钥没被脱敏」，看起来像
生产逻辑坏了，实际是测试之间串味。

放在 conftest 里而不是某个用例的 setUp：这是所有调用方共有的问题，谁新写一个碰
secret_filter 的用例都会再踩一次。
"""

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
