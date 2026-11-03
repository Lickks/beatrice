"""头像存对象存储：列里只放 ``avatar:<sha256>``，对外仍是 data URL。

写入时 data URL 落到对象存储 ``avatars/<sha256>``（内容寻址，重复写幂等）；读取时还原。
非引用的值（空串、emoji、存量 data URL）原样往返，所以存量行不迁移也照常显示。
"""

from __future__ import annotations

import base64
import hashlib
import logging
import re
from functools import lru_cache
from typing import Any

from sqlalchemy import String, Text, TypeDecorator, type_coerce, update
from sqlalchemy.dialects.mysql import MEDIUMTEXT

from awb_common import objectstore

logger = logging.getLogger(__name__)

_DATA_URL_RE = re.compile(r"^data:image/(png|jpeg|webp|gif);base64,([A-Za-z0-9+/]+={0,2})$")
_REF_PREFIX = "avatar:"


@lru_cache(maxsize=512)
def _load(sha: str) -> str:
    store = objectstore.default()
    key = f"avatars/{sha}"
    mime = store.stat(key).content_type
    return f"data:{mime};base64,{base64.b64encode(store.get_bytes(key)).decode('ascii')}"


class AvatarText(TypeDecorator):
    impl = Text
    cache_ok = True

    def __init__(self, medium: bool = False, length: int | None = None) -> None:
        """``length``：沿用已有的 ``VARCHAR(length)`` 列（引用只有 71 个字符），不用改表。"""
        super().__init__()
        self.medium = medium
        self.length = length

    def load_dialect_impl(self, dialect: Any) -> Any:
        if self.length:
            return dialect.type_descriptor(String(self.length))
        if self.medium and dialect.name == "mysql":
            return dialect.type_descriptor(MEDIUMTEXT())
        return dialect.type_descriptor(Text())

    def process_bind_param(self, value: str | None, dialect: Any) -> str | None:
        if not isinstance(value, str):
            return value
        m = _DATA_URL_RE.match(value)
        if not m:
            return value
        data = base64.b64decode(m.group(2))
        sha = hashlib.sha256(data).hexdigest()
        objectstore.default().put_bytes(f"avatars/{sha}", data, content_type=f"image/{m.group(1)}")
        return _REF_PREFIX + sha

    def process_result_value(self, value: str | None, dialect: Any) -> str | None:
        if not isinstance(value, str) or not value.startswith(_REF_PREFIX):
            return value
        try:
            return _load(value[len(_REF_PREFIX):])
        except Exception:  # noqa: BLE001 - 单张头像读不到不能拖垮整个列表
            logger.warning("avatar object unavailable: %s", value, exc_info=True)
            return ""


def migrate_legacy_avatars(store: Any, batch: int = 100) -> int:
    from awb_cp.models import User
    from awb_cp.team.models import TeamEmployee, TeamSquad

    total = 0
    for model in (User, TeamEmployee, TeamSquad):
        pk = next(iter(model.__table__.primary_key.columns))
        raw = type_coerce(model.avatar, Text)
        skipped: set[Any] = set()
        while True:
            with store._session() as session:  # noqa: SLF001
                q = session.query(pk, raw).filter(raw.like("data:image/%"))
                if skipped:
                    q = q.filter(pk.not_in(skipped))
                rows = q.limit(batch).all()
                if not rows:
                    break
                for row_id, data_url in rows:
                    if _DATA_URL_RE.match(data_url):
                        session.execute(
                            update(model.__table__).where(pk == row_id).values(avatar=data_url)
                        )
                        total += 1
                    else:
                        logger.warning("legacy avatar not migratable: %s.%s", model.__tablename__, row_id)
                        skipped.add(row_id)
    return total
