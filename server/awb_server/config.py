from __future__ import annotations

import os
from dataclasses import dataclass, field
from pathlib import Path

from .store import MysqlConfig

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
    # MySQL
    mysql_host: str = "127.0.0.1"
    mysql_port: int = 3306
    mysql_user: str = "awb"
    mysql_password: str = "awbpass"
    mysql_database: str = "awb"
    mysql_dsn: str | None = None
    # Phase 5 hardening
    rate_limit_enabled: bool = True
    rate_limit_max: int = 120
    rate_limit_window_sec: float = 60.0
    orphan_max_age_sec: float = 3600.0
    orphan_reap_interval_sec: float = 60.0
    # cc-mgr (Node Claude SDK) hosting — original remote Claude path.
    cc_mgr_bundle: Path | None = None
    cc_mgr_node: str = "node"
    cc_mgr_enabled: bool = True
    # public URL for connection packs / claim links (optional)
    public_base_url: str | None = None

    @property
    def operators_root(self) -> Path:
        return self.data_dir / "operators"

    @property
    def audit_path(self) -> Path:
        # legacy JSONL path kept for migration scripts only
        return self.data_dir / "audit.jsonl"

    @property
    def cc_mgr_dir(self) -> Path:
        return self.data_dir / "ccmgr"

    @property
    def cc_mgr_log_dir(self) -> Path:
        return self.data_dir / "ccmgr-logs"

    def mysql_config(self) -> MysqlConfig:
        return MysqlConfig.from_parts(
            host=self.mysql_host,
            port=self.mysql_port,
            user=self.mysql_user,
            password=self.mysql_password,
            database=self.mysql_database,
            dsn=self.mysql_dsn,
        )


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

    def parse_bool(value: object, *, name: str) -> bool:
        if isinstance(value, bool):
            return value
        if isinstance(value, int) and value in (0, 1):
            return bool(value)
        if isinstance(value, str):
            normalized = value.strip().lower()
            if normalized in {"1", "true", "yes", "on"}:
                return True
            if normalized in {"0", "false", "no", "off"}:
                return False
        raise ValueError(f"{name} must be a boolean (true/false, yes/no, on/off, or 1/0)")

    rate_limit_enabled_raw = os.environ.get("AWB_RATE_LIMIT_ENABLED")
    if rate_limit_enabled_raw is None:
        rate_limit_enabled_raw = cfg.get("rate_limit_enabled", Settings.rate_limit_enabled)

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
        rate_limit_enabled=parse_bool(
            rate_limit_enabled_raw,
            name="AWB_RATE_LIMIT_ENABLED/rate_limit_enabled",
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

    # MySQL
    s.mysql_host = str(
        os.environ.get("AWB_MYSQL_HOST") or cfg.get("mysql_host") or s.mysql_host
    )
    s.mysql_port = int(
        os.environ.get("AWB_MYSQL_PORT") or cfg.get("mysql_port") or s.mysql_port
    )
    s.mysql_user = str(
        os.environ.get("AWB_MYSQL_USER") or cfg.get("mysql_user") or s.mysql_user
    )
    s.mysql_password = str(
        os.environ.get("AWB_MYSQL_PASSWORD")
        if os.environ.get("AWB_MYSQL_PASSWORD") is not None
        else cfg.get("mysql_password", s.mysql_password)
    )
    s.mysql_database = str(
        os.environ.get("AWB_MYSQL_DATABASE") or cfg.get("mysql_database") or s.mysql_database
    )
    dsn = os.environ.get("AWB_MYSQL_DSN") or cfg.get("mysql_dsn")
    if dsn:
        s.mysql_dsn = str(dsn)

    def parse_bool_opt(value: object, *, name: str, default: bool) -> bool:
        if value is None:
            return default
        if isinstance(value, bool):
            return value
        if isinstance(value, int) and value in (0, 1):
            return bool(value)
        if isinstance(value, str):
            normalized = value.strip().lower()
            if normalized in {"1", "true", "yes", "on"}:
                return True
            if normalized in {"0", "false", "no", "off"}:
                return False
        raise ValueError(f"{name} must be a boolean (true/false, yes/no, on/off, or 1/0)")

    cc_mgr_bundle_raw = os.environ.get("AWB_CC_MGR_BUNDLE") or cfg.get("cc_mgr_bundle")
    if cc_mgr_bundle_raw:
        s.cc_mgr_bundle = Path(str(cc_mgr_bundle_raw))
    s.cc_mgr_node = str(
        os.environ.get("AWB_CC_MGR_NODE") or cfg.get("cc_mgr_node") or s.cc_mgr_node
    )
    s.cc_mgr_enabled = parse_bool_opt(
        os.environ.get("AWB_CC_MGR_ENABLED") or cfg.get("cc_mgr_enabled"),
        name="AWB_CC_MGR_ENABLED/cc_mgr_enabled",
        default=s.cc_mgr_enabled,
    )
    pub = os.environ.get("AWB_PUBLIC_BASE_URL") or cfg.get("public_base_url")
    if pub:
        s.public_base_url = str(pub).rstrip("/")

    s.data_dir = s.data_dir.expanduser().resolve()
    return s
