from __future__ import annotations

import os
from dataclasses import dataclass
from pathlib import Path

try:
    import tomllib  # py311+
except ModuleNotFoundError:  # pragma: no cover
    import tomli as tomllib  # type: ignore


@dataclass
class Settings:
    host: str = "127.0.0.1"
    port: int = 8788
    data_dir: Path = Path("./data")
    admin_token: str = "admin-dev-token-change-me"
    db_path: Path | None = None
    # Phase 5 hardening
    rate_limit_max: int = 120
    rate_limit_window_sec: float = 60.0
    orphan_max_age_sec: float = 3600.0
    orphan_reap_interval_sec: float = 60.0

    @property
    def sqlite_path(self) -> Path:
        return self.db_path or (self.data_dir / "awb.sqlite3")

    @property
    def operators_root(self) -> Path:
        return self.data_dir / "operators"

    @property
    def audit_path(self) -> Path:
        return self.data_dir / "audit.jsonl"


def load_settings(
    config_path: str | Path | None = None,
    *,
    data_dir: str | Path | None = None,
    admin_token: str | None = None,
    host: str | None = None,
    port: int | None = None,
) -> Settings:
    cfg: dict = {}
    path = config_path or os.environ.get("AWB_CONFIG")
    if path:
        p = Path(path)
        if p.is_file():
            with p.open("rb") as f:
                raw = tomllib.load(f)
            server = raw.get("server", raw)
            cfg.update(server)

    s = Settings(
        host=str(host or os.environ.get("AWB_HOST") or cfg.get("host") or Settings.host),
        port=int(port or os.environ.get("AWB_PORT") or cfg.get("port") or Settings.port),
        data_dir=Path(
            data_dir
            or os.environ.get("AWB_DATA_DIR")
            or cfg.get("data_dir")
            or Settings.data_dir
        ),
        admin_token=str(
            admin_token
            or os.environ.get("AWB_ADMIN_TOKEN")
            or cfg.get("admin_token")
            or Settings.admin_token
        ),
        rate_limit_max=int(
            os.environ.get("AWB_RATE_LIMIT_MAX") or cfg.get("rate_limit_max") or Settings.rate_limit_max
        ),
        rate_limit_window_sec=float(
            os.environ.get("AWB_RATE_LIMIT_WINDOW_SEC")
            or cfg.get("rate_limit_window_sec")
            or Settings.rate_limit_window_sec
        ),
        orphan_max_age_sec=float(
            os.environ.get("AWB_ORPHAN_MAX_AGE_SEC")
            or cfg.get("orphan_max_age_sec")
            or Settings.orphan_max_age_sec
        ),
        orphan_reap_interval_sec=float(
            os.environ.get("AWB_ORPHAN_REAP_INTERVAL_SEC")
            or cfg.get("orphan_reap_interval_sec")
            or Settings.orphan_reap_interval_sec
        ),
    )
    db = os.environ.get("AWB_DB") or cfg.get("db_path")
    if db:
        s.db_path = Path(db)
    s.data_dir = s.data_dir.expanduser().resolve()
    return s
