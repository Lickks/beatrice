"""头像图片的统一校验（awb_common.avatar）：个人资料、员工、小队、团队空间图标、MCP 工具共用这一份规则。"""

from __future__ import annotations

import base64

import pytest

from awb_common.avatar import (
    AVATAR_MAX_BYTES,
    AvatarInvalid,
    AvatarTooLarge,
    check_avatar_value,
    check_image_data_url,
    is_image_data_url,
)

PNG_URL = "data:image/png;base64," + base64.b64encode(b"\x89PNG\r\n\x1a\n" + b"x" * 32).decode()


def _data_url_of_decoded_size(n: int, mime: str = "png") -> str:
    """base64 段长度凑成解码后正好 n 字节：长度向上取整到 ceil(n * 4 / 3)。"""
    return f"data:image/{mime};base64," + "A" * -(-n * 4 // 3)


def test_valid_image_data_url_is_returned_unchanged() -> None:
    assert check_image_data_url(PNG_URL) == PNG_URL
    assert check_image_data_url("data:image/webp;base64,UklGRg==") == "data:image/webp;base64,UklGRg=="


@pytest.mark.parametrize("bad", [
    "data:image/svg+xml;base64,PHN2Zz4=",   # 矢量图可以带脚本，不收
    "data:text/html;base64,PGI+",
    "data:image/png;base64,not base64!",
    "data:image/png,plain",                  # 没有 base64 标记
])
def test_non_image_or_malformed_data_url_is_invalid(bad: str) -> None:
    with pytest.raises(AvatarInvalid):
        check_image_data_url(bad)


def test_size_limit_is_on_decoded_bytes() -> None:
    check_image_data_url(_data_url_of_decoded_size(AVATAR_MAX_BYTES))
    with pytest.raises(AvatarTooLarge):
        check_image_data_url(_data_url_of_decoded_size(AVATAR_MAX_BYTES + 3))


def test_is_image_data_url_only_looks_at_the_prefix() -> None:
    assert is_image_data_url("data:anything")
    assert not is_image_data_url("🚀")
    assert not is_image_data_url("preset:steins-gate/08-moeka")


@pytest.mark.parametrize("value", ["🚀", "AB", "preset:steins-gate/08-moeka", "", PNG_URL])
def test_mixed_avatar_values_pass_through_when_harmless(value: str) -> None:
    """员工、小队的头像可以是表情、文字、预设，图片 data URL 也照常收。"""
    assert check_avatar_value(value) == value


@pytest.mark.parametrize("value", ["https://evil.example/a.png", "http://x", "javascript:alert(1)", "data:text/html;base64,PGI+"])
def test_links_and_scripts_are_refused_in_mixed_values(value: str) -> None:
    with pytest.raises(AvatarInvalid):
        check_avatar_value(value)
