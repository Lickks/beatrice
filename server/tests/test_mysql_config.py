from pathlib import Path
from unittest.mock import MagicMock, patch

import pytest

from awb_server.core.config import load_settings
from awb_server.core.control_store import ControlStore
from awb_server.core.store import MysqlConfig, Store


def test_create_database_defaults_false(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.delenv("AWB_MYSQL_CREATE_DATABASE", raising=False)
    assert load_settings().mysql_config().create_database is False


def test_create_database_explicit_true(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("AWB_MYSQL_CREATE_DATABASE", "true")
    assert load_settings().mysql_config().create_database is True


def test_tls_environment_maps_to_connection_kwargs(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    ca = tmp_path / "ca.pem"
    ca.touch()
    monkeypatch.setenv("AWB_MYSQL_SSL_CA", str(ca))
    monkeypatch.setenv("AWB_MYSQL_SSL_VERIFY_IDENTITY", "true")

    kwargs = load_settings().mysql_config().connect_kwargs()

    assert kwargs["ssl_ca"] == str(ca)
    assert kwargs["ssl_verify_identity"] is True


def test_tls_connect_kwargs(tmp_path: Path) -> None:
    ca = tmp_path / "ca.pem"
    cert = tmp_path / "client.pem"
    key = tmp_path / "client.key"
    for path in (ca, cert, key):
        path.touch()
    config = MysqlConfig.from_parts(
        ssl_ca=str(ca), ssl_cert=str(cert), ssl_key=str(key), ssl_verify_identity=True
    )

    kwargs = config.connect_kwargs()

    assert kwargs["database"] == "awb"
    assert kwargs["ssl_ca"] == str(ca)
    assert kwargs["ssl_cert"] == str(cert)
    assert kwargs["ssl_key"] == str(key)
    assert kwargs["ssl_verify_identity"] is True


@pytest.mark.parametrize(
    ("parts", "message"),
    [
        ({"ssl_ca": "missing.pem"}, "AWB_MYSQL_SSL_CA file does not exist"),
        ({"ssl_cert": "client.pem"}, "AWB_MYSQL_SSL_CERT and AWB_MYSQL_SSL_KEY"),
        ({"ssl_verify_identity": True}, "requires AWB_MYSQL_SSL_CA"),
    ],
)
def test_tls_rejects_missing_files_and_invalid_combinations(
    parts: dict[str, object], message: str
) -> None:
    with pytest.raises(ValueError, match=message):
        MysqlConfig.from_parts(**parts)


@pytest.mark.parametrize("store_class", [Store, ControlStore])
@pytest.mark.parametrize("create_database", [False, True])
def test_store_database_creation_follows_switch(
    tmp_path: Path, store_class: type, create_database: bool
) -> None:
    config = MysqlConfig(create_database=create_database)
    with (
        patch.object(store_class, "_ensure_database") as ensure_database,
        patch.object(store_class, "_init_schema"),
    ):
        if store_class is Store:
            store_class(config, tmp_path / "operators")
        else:
            store_class(config)

    assert ensure_database.call_count == int(create_database)


def test_create_database_connection_keeps_tls_and_omits_schema(tmp_path: Path) -> None:
    ca = tmp_path / "ca.pem"
    ca.touch()
    config = MysqlConfig.from_parts(create_database=True, ssl_ca=str(ca))
    connection = MagicMock()
    connection.cursor.return_value.__enter__.return_value = MagicMock()

    with patch("awb_server.core.control_store.pymysql.connect", return_value=connection) as connect:
        ControlStore._ensure_database(MagicMock(mysql=config))

    kwargs = connect.call_args.kwargs
    assert "database" not in kwargs
    assert kwargs["ssl_ca"] == str(ca)
