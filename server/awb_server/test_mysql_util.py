"""Helpers for MySQL-backed unit/smoke tests."""

from __future__ import annotations

import os
import threading
import time
import uuid
from pathlib import Path

from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey

from awb_server.config import Settings
from awb_server.node_tokens import NodeTokenSigner
from awb_server.store import MysqlConfig, Store

_lock = threading.Lock()


def mysql_from_env(*, database: str | None = None) -> MysqlConfig:
    # Prefer AWB_MYSQL_TEST_DATABASE so smokes never wipe the live lab DB (`awb`).
    base = MysqlConfig.from_parts(
        host=os.environ.get("AWB_MYSQL_HOST", "127.0.0.1"),
        port=int(os.environ.get("AWB_MYSQL_PORT", "3306")),
        user=os.environ.get("AWB_MYSQL_USER", "awb"),
        password=os.environ.get("AWB_MYSQL_PASSWORD", "awbpass"),
        database=os.environ.get("AWB_MYSQL_TEST_DATABASE")
        or os.environ.get("AWB_MYSQL_DATABASE")
        or "awb_smoke",
        dsn=os.environ.get("AWB_MYSQL_DSN"),
    )
    if database:
        base.database = database
    return base


def wait_mysql(cfg: MysqlConfig, timeout: float = 60.0) -> None:
    deadline = time.time() + timeout
    last: Exception | None = None
    while time.time() < deadline:
        try:
            root = Path(os.environ.get("TMPDIR") or os.environ.get("TEMP") or "/tmp")
            Store(cfg, root / f"awb-ops-wait-{uuid.uuid4().hex[:8]}")
            return
        except Exception as e:  # noqa: BLE001
            last = e
            time.sleep(1.0)
    raise RuntimeError(f"MySQL not ready: {last}")


def unique_db_name(prefix: str = "awb_test") -> str:
    # Kept for callers; tests now share configured DB and wipe tables.
    return f"{prefix}_{uuid.uuid4().hex[:10]}"


def settings_for_test(data_dir: Path, *, admin_token: str = "admin-test-token") -> Settings:
    """Use the configured MySQL database; wipe tables under a process lock."""
    settings, _signer = settings_and_signer_for_test(data_dir, admin_token=admin_token)
    return settings


def settings_and_signer_for_test(
    data_dir: Path, *, admin_token: str = "admin-test-token"
) -> tuple[Settings, NodeTokenSigner]:
    """Execution-node settings plus the matching signer for node-access tokens."""
    cfg = mysql_from_env()
    wait_mysql(cfg, timeout=90.0)
    with _lock:
        store = Store(cfg, data_dir / "operators")
        store.wipe_all_tables()
    signer = NodeTokenSigner(Ed25519PrivateKey.generate())
    settings = Settings(
        host="127.0.0.1",
        port=0,
        data_dir=data_dir,
        admin_token=admin_token,
        role="execution-node",
        node_id="node-test",
        node_name="test-node",
        node_public_url="http://127.0.0.1:8789",
        node_management_url="http://127.0.0.1:8789",
        node_credential="node-test-credential",
        control_signing_public_key=signer.public_key_pem,
        mysql_host=cfg.host,
        mysql_port=cfg.port,
        mysql_user=cfg.user,
        mysql_password=cfg.password,
        mysql_database=cfg.database,
        rate_limit_enabled=False,
    )
    return settings, signer


def store_for_test(operators_root: Path) -> Store:
    cfg = mysql_from_env()
    wait_mysql(cfg, timeout=90.0)
    with _lock:
        store = Store(cfg, operators_root)
        store.wipe_all_tables()
    return store
