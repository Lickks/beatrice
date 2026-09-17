"""Platform engine auth for Codex: shared ChatGPT subscription vs gateway.

Mirrors ``awb_common.engine.engine_auth``'s shape for the Claude subscription
(load/save/refresh, proactive renewal, fail-closed on missing refresh token),
adapted for OpenAI/ChatGPT. Mode is the SAME shared ``engine_auth.mode``
platform toggle (gateway | claude_subscription) — Codex does not get its own
mode switch (Codex 接入跨组契约 §6).

Two things this module deliberately does NOT do, both confirmed by the
2026-09-04 lab measurement that overturned the original "root:root 0400
file inside $CODEX_HOME" plan:

1. It never writes the derived per-operator auth.json/config.toml INSIDE the
   operator's ``$CODEX_HOME``. Codex itself needs that directory
   operator-owned and writable (it drops a dozen top-level items there on
   every run — its own sqlite state, sessions/, skills/.system/, ...), so
   nothing inside it can be a security boundary: unlink() only checks the
   *directory's* write bit, and `rm -f` on a root-owned 0400 file there
   succeeds instantly. The derived files live under ``STATE_DIR`` — entirely
   outside every operator's tree, never even traversable by an operator
   sandbox — and get bwrap ro-bind-mounted onto ``$CODEX_HOME/auth.json`` /
   ``config.toml`` at spawn time (see ``extra_ro_bind_pairs_for_operator``
   and ``isolation.build_bwrap_command``'s ``extra_ro_bind_pairs``).
   Mode 0440 (root:<operator's own gid>) is a second, weaker layer on top —
   it lets codex (running as the operator uid) actually open() the file
   directly should something ever read it outside the ro-bind (e.g. future
   doctor/introspection tooling) without the operator being able to write or
   chmod it (chmod authority follows ownership, not current mode bits, so
   the file must NOT be operator-owned either). The ro-bind is the real gate;
   this comment intentionally repeats that so a future edit does not delete
   the ro-bind wiring on the assumption the mode bits alone are sufficient —
   that is exactly the assumption the 2026-09-04 measurement disproved.
2. It never talks to a host-mounted ``~/.codex`` login directory the way
   ``engine_auth.py`` optionally reads a mounted host ``~/.claude``. Codex's
   platform credential is ALWAYS execution-node-local (contract §1 / 隔离
   不变量 #12): there is no "shared with a host CLI" dual-writer scenario to
   arbitrate, which is why this module skips engine_auth.py's cross-process
   mkdir lockfile — only an in-process lock guards concurrent refreshes here.
3. It never replaces ``config.toml`` by ``tmp + rename`` (see
   ``_write_config_toml_in_place``). A bind mount holds the *inode* it was
   created against, not the path, so renaming a fresh inode over that path
   leaves every running sandbox reading the old content forever. The same
   applies to any future file added to ``extra_ro_bind_pairs_for_operator``.
   auth.json/oauth keep ``_atomic_write``: they are only ever written on paths
   that already restart the daemon (spawn, credential rotation), never on a
   hot path.

Refresh endpoint / client id below are the codex-rs CLI's own OAuth values
(public in the openai/codex source) — UNVERIFIED against a real account this
round (no ChatGPT subscription available for testing, see 接入方案 §6/#2).
Every failure path logs; nothing is silently swallowed.
"""

from __future__ import annotations

import base64
import hashlib
import json
import logging
import os
import threading
import time
import urllib.error
import urllib.request
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from awb_common.engine import ENGINE_CODEX, engine_auth
from awb_common.isolation import codex_home_dir

log = logging.getLogger("awb.codex_auth")

MODE_SUBSCRIPTION = engine_auth.MODE_SUBSCRIPTION  # same shared toggle, see contract §6

# codex-rs's own OAuth client (login/src/token_data.rs upstream) — see module
# docstring: unverified against a live account this round.
CODEX_OAUTH_CLIENT_ID = "app_EMoamEEZ73f0CkXaXp7hrann"
CODEX_OAUTH_TOKEN_URL = "https://auth.openai.com/oauth/token"
REFRESH_SKEW_MS = 5 * 60 * 1000
REFRESH_TIMEOUT_SEC = 10.0
PROACTIVE_MIN_DELAY_SEC = 30.0
REFRESH_FAIL_BACKOFF_BASE_SEC = 5.0
REFRESH_FAIL_BACKOFF_MAX_SEC = 300.0

def _codex_auth_root() -> Path:
    """State root, derived from ``AWB_DATA_DIR`` — same env var
    ``engine_auth.py``'s ``_ensure_secrets_dir`` resolves through Settings.data_dir
    (config.py). ``/opt/awb`` is the image's install root (baked into the
    container layer, wiped on every rebuild); ``AWB_DATA_DIR`` is the mounted
    volume (``deploy/docker/docker-compose.yml``'s ``beatrice-node-*-data``).
    A hardcoded ``/opt/awb/state`` path would silently drop every operator's
    codex platform credential (the ChatGPT oauth blob, per-operator derived
    auth.json/config.toml) on every redeploy.

    codex_auth has no ``configure()`` hook (module docstring point 2: no
    cross-process dual-writer to arbitrate), so this reads the env var
    directly rather than mirroring engine_auth's injected ``_data_dir`` —
    the env var is already how Settings.data_dir itself resolves
    ``AWB_DATA_DIR`` when no ``--data-dir`` CLI override is given.
    """
    root = (os.environ.get("AWB_DATA_DIR") or "").strip()
    return (Path(root) if root else Path("./data")) / "codex-auth"


# Root-owned, outside every operator's tree — see module docstring point 1.
STATE_DIR = _codex_auth_root()


@dataclass
class CodexAuthError(RuntimeError):
    message: str
    code: str = "codex_auth_error"

    def __init__(self, message: str, code: str = "codex_auth_error") -> None:
        super().__init__(message)
        self.message = message
        self.code = code


_lock = threading.RLock()
_oauth_cache: dict[str, Any] | None = None
_proactive_timer: threading.Timer | None = None
_refresh_inflight = False
_refresh_cond = threading.Condition(_lock)
_refresh_fail_token: str | None = None
_refresh_fail_count = 0
_refresh_fail_until = 0.0  # time.monotonic()


def _ensure_state_dir() -> Path:
    STATE_DIR.mkdir(parents=True, exist_ok=True)
    try:
        os.chown(STATE_DIR, 0, 0)
        os.chmod(STATE_DIR, 0o700)
    except OSError as e:  # pragma: no cover - host dependent
        log.warning("codex auth state dir hardening failed: %s", e)
    return STATE_DIR


def _platform_secret_path() -> Path:
    """The single platform-wide ChatGPT credential (refresh token included).

    Never mounted into, copied into, or readable from any operator tree —
    this is the "one copy the platform maintains" 隔离不变量 #12 requires.
    """
    return _ensure_state_dir() / "_platform_chatgpt_oauth.json"


def auth_json_source_path(operator_id: str) -> Path:
    """Per-operator derived auth.json (access_token + account_id only)."""
    return _ensure_state_dir() / f"{operator_id}.auth.json"


def config_toml_source_path(operator_id: str) -> Path:
    """Per-operator locked config.toml (provider lock — the metering gate)."""
    return _ensure_state_dir() / f"{operator_id}.config.toml"


def extra_ro_bind_pairs_for_operator(root: Path, operator_id: str) -> list[tuple[str, str]]:
    """(src, dest) pairs for ``build_bwrap_command``'s ``extra_ro_bind_pairs``.

    Overlays this operator's locked auth.json / config.toml onto
    ``$CODEX_HOME``. Only includes a pair whose source file currently exists:
    auth.json is entirely absent in gateway mode (removed on mode switch, see
    ``remove_derived_auth_json``); config.toml should normally always exist
    once ``sync_credentials_for_operator`` has run at least once for this
    operator.
    """
    home = codex_home_dir(root)
    pairs: list[tuple[str, str]] = []
    auth_src = auth_json_source_path(operator_id)
    if auth_src.is_file():
        pairs.append((str(auth_src), str(home / "auth.json")))
    config_src = config_toml_source_path(operator_id)
    if config_src.is_file():
        pairs.append((str(config_src), str(home / "config.toml")))
    return pairs


def _atomic_write(path: Path, content: str, *, uid: int, gid: int, mode: int) -> None:
    """tmp + rename, chown/chmod applied to the tmp file before the rename so
    the final path is never observable with a wrong owner/mode. A half-written
    auth.json/config.toml would otherwise make the codex daemon fail to start
    on the very next spawn (方案 §3.4b)."""
    tmp = path.with_name(f".{path.name}.{os.getpid()}.tmp")
    try:
        tmp.write_text(content, encoding="utf-8")
        os.chown(tmp, uid, gid)
        os.chmod(tmp, mode)
        tmp.replace(path)
    except OSError:
        try:
            tmp.unlink(missing_ok=True)
        except TypeError:  # pragma: no cover - py<3.8 signature, unused here
            if tmp.exists():
                tmp.unlink()
        raise


def _read_text_if_exists(path: Path) -> str | None:
    try:
        return path.read_text(encoding="utf-8")
    except OSError:
        return None


def read_config_toml_text(operator_id: str) -> str | None:
    """Current generated config.toml text, or None when it has not been written yet."""
    return _read_text_if_exists(config_toml_source_path(operator_id))


def _write_config_toml_in_place(path: Path, content: str, *, uid: int, gid: int, mode: int) -> None:
    """Overwrite ``path`` **in place** — same inode — never ``tmp + rename``.

    This file is bwrap ro-bind-mounted onto the operator's
    ``$CODEX_HOME/config.toml``, and a bind mount holds the inode it was
    created against. Renaming a fresh inode over the source path updates the
    path for everyone *outside* the sandbox while the sandbox keeps reading
    the old inode: 2026-09-17 lab measurement, same content written both ways
    — in place the sandbox saw the new text, via rename it kept the old text
    while the host saw the new one. A silent stale read is the worst failure
    shape here (plugin toggles appear to save and never take effect), so the
    write itself must not create a new inode.

    Not atomic, and deliberately so: the only reader is codex itself, and its
    reads happen at spawn (before this is called) or on the ``config/batchWrite``
    reload the caller issues right after this returns. The full payload is
    written before the file is truncated, so the file is never empty.
    """
    payload = content.encode("utf-8")
    # O_BINARY: Windows 的 os.open 默认走 CRT 文本模式,会把 "\n" 改写成 "\r\n",
    # 在那边写出来的 config.toml 就不是我们要的字节。生产与 lab 都在 Linux
    # (没有这个 flag,取 0),加它是为了让这条路径在任何平台上都逐字节一致。
    binary = getattr(os, "O_BINARY", 0)
    flags = os.O_WRONLY | binary | (0 if path.exists() else os.O_CREAT | os.O_EXCL)
    # 建文件时先给 0600,收尾再 os.chmod 到目标 mode(下面)。别把 0440 直接交给
    # os.open:那个 mode 只在创建时生效,而它在 Windows 上会被翻译成"只读"属性,
    # 于是下一次原地覆写连打开都打不开。0600 的窗口只存在于首次创建、且发生在
    # spawn 之前(那时还没有 daemon 挂这个文件)。
    fd = os.open(path, flags, 0o600)
    try:
        written = 0
        while written < len(payload):
            written += os.write(fd, payload[written:])
        os.ftruncate(fd, len(payload))
        os.fsync(fd)
    finally:
        os.close(fd)
    os.chown(path, uid, gid)
    os.chmod(path, mode)


# codex 0.145.0 实测(2026-09-04):派生
# auth.json 缺 tokens.id_token 时拒绝解析——"missing field `id_token` at line
# 1 column 68",三种 sandbox_mode 下一致,会话直接起不来。方案 §1.2/§3.4b 原定
# 「只写 access_token + account_id 两个字段」这条规格已被证伪。
# 完整必需字段集**未验**(没有真实 ChatGPT 订阅号跑不全,见接入方案 §6/#2)——
# 这里显式列成一个白名单常量,以后发现还缺别的字段就在这里加一项,不要散改。
# 白名单机制本身不变:仍然只写这个元组里列出的字段,绝不 dump 平台那份完整
# oauth blob(refresh token 等)。
DERIVED_AUTH_JSON_REQUIRED_TOKEN_FIELDS = ("access_token", "account_id", "id_token")


def write_derived_auth_json(
    operator_id: str, *, gid: int, access_token: str, account_id: str, id_token: str
) -> Path:
    """Write ONLY the fields in ``DERIVED_AUTH_JSON_REQUIRED_TOKEN_FIELDS`` —
    never the platform's refresh token, never the full oauth blob (方案
    §3.4b / 契约 §1 explicit requirement — the whitelist got one field wider
    after the 2026-09-04 measurement, the "never dump everything" rule did
    not change). ``mode=0440, group=<operator's own gid>``: see module
    docstring point 1 for why this is a second layer, not the gate.

    Raises rather than silently omitting a field: a codex daemon spawned
    against an incomplete auth.json fails to parse it and never starts —
    that failure must be observable here, not discovered later as "codex
    won't come up" with no clue why (契约 §6: 禁止吞异常、禁止静默降级).
    """
    fields = {"access_token": access_token, "account_id": account_id, "id_token": id_token}
    missing = [
        name for name in DERIVED_AUTH_JSON_REQUIRED_TOKEN_FIELDS if not (fields.get(name) or "").strip()
    ]
    if missing:
        raise CodexAuthError(
            f"derived auth.json missing required field(s): {', '.join(missing)}",
            "codex_auth_missing_required_field",
        )
    payload = {"tokens": {name: fields[name] for name in DERIVED_AUTH_JSON_REQUIRED_TOKEN_FIELDS}}
    path = auth_json_source_path(operator_id)
    _atomic_write(path, json.dumps(payload, ensure_ascii=False), uid=0, gid=gid, mode=0o440)
    log.info(
        "codex derived auth.json written for operator %s (access token fingerprint %s)",
        operator_id,
        _fingerprint(access_token),
    )
    return path


def remove_derived_auth_json(operator_id: str) -> bool:
    """Gateway mode must not leave a stale auth.json behind — codex would
    dual-auth (ro-bind file + gateway sentinel env) against two different
    identities at once. Returns True when a file was actually removed."""
    path = auth_json_source_path(operator_id)
    try:
        path.unlink()
    except FileNotFoundError:
        return False
    except OSError as e:
        log.error("codex derived auth.json removal failed for operator %s: %s", operator_id, e)
        raise
    log.info("codex derived auth.json removed for operator %s (gateway mode)", operator_id)
    return True


def _gateway_config_toml(gateway_base_url: str) -> str:
    """Provider lock, gateway mode — shape end-to-end verified 2026-09-04
    (real codex 0.145.0, real output, `BEATRICE-CODEX-OK`). ``/v1`` is
    REQUIRED on base_url:
    codex appends only ``/responses`` to whatever exact string is here, so
    the proxy must see the full ``/v1/responses`` path it forwards verbatim
    to the upstream gateway (which measured as living at
    ``{upstream}/v1/responses``, not ``{upstream}/responses``). Provider id
    ``awbgw`` matches the measured config exactly — it is an arbitrary TOML
    key with no meaning to codex beyond matching ``model_provider``, kept
    identical to the tested value on principle (nothing else depends on it).

    Deliberately does NOT set ``model`` / ``approval_policy`` / ``sandbox_mode``
    — those are per-session choices (C group's effort/permission mapping),
    passed as ``-c`` overrides at spawn time by CodexHost, not baked into the
    platform-locked provider file this function owns.
    """
    return (
        'model_provider = "awbgw"\n'
        "\n"
        '[model_providers.awbgw]\n'
        'name = "AWB Gateway"\n'
        f'base_url = "{gateway_base_url}/v1"\n'
        'wire_api = "responses"\n'
        'env_key = "XDT_CODEX_API_KEY"\n'
    )


def _subscription_config_toml() -> str:
    return (
        'model_provider = "openai"\n'
        "\n"
        '[model_providers.openai]\n'
        'name = "OpenAI"\n'
        'base_url = "https://chatgpt.com/backend-api/codex"\n'
        "requires_openai_auth = true\n"
        'wire_api = "responses"\n'
    )


def _codex_plugin_state_path(root: Path) -> Path:
    """Same relative path as ``workspace/fs.py``'s ``codex_plugin_state_path``
    (``<home>/.codex/plugins/state.json``) — duplicated rather than imported:
    ``awb_common`` must not depend on ``awb_node``. Keep both in sync if this
    path ever moves.
    """
    return root / "home" / ".codex" / "plugins" / "state.json"


def _plugin_config_toml_fragment(root: Path) -> str:
    """``[plugins."name@marketplace"]`` blocks for every Codex plugin this
    operator has installed via the AWB plugin page, sourced from their own
    (operator-writable) state file — never from config.toml itself, which
    this module owns exclusively. Best-effort read: a missing or corrupt
    state file just means no plugin entries this round, never blocks the
    credential lock ``write_config_toml`` exists to enforce.
    """
    try:
        raw = json.loads(_codex_plugin_state_path(root).read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return ""
    if not isinstance(raw, dict):
        return ""
    lines: list[str] = []
    for key in sorted(raw):
        # state.json 正常只由 fs.py 用校验过的插件名/固定 marketplace 常量写
        # 入，但这里拼的是计量闸门本身的 config.toml——宁可丢一条脏数据也不把
        # 可疑字符拼进生成的 TOML。
        if not isinstance(key, str) or '"' in key or "\\" in key or "\n" in key or "@" not in key:
            continue
        enabled = "true" if raw[key] else "false"
        lines.append(f'[plugins."{key}"]')
        lines.append(f"enabled = {enabled}")
    return ("\n" + "\n".join(lines) + "\n") if lines else ""


def _hook_trust_state_path(root: Path) -> Path:
    """Same relative path as ``workspace/fs.py``'s
    ``codex_plugin_hook_trust_path`` — duplicated for the same reason as
    ``_codex_plugin_state_path`` above (``awb_common`` must not depend on
    ``awb_node``); keep both in sync if this path ever moves.
    """
    return root / "home" / ".codex" / "plugins" / "hook-trust.json"


def _hook_state_toml_fragment(root: Path) -> str:
    """``[hooks.state."<key>"] trusted_hash = "sha256:..."`` blocks.

    codex only executes hooks it considers trusted, and the trust record lives
    in config.toml — the file this module owns because it is the metering gate.
    Without these blocks a plugin's hooks load but never run, which is what the
    operator sees as "插件装上了但 hook 没生效".

    The hashes are never computed here: the digest is codex's own function over
    the hook definition and its source path, so the value is taken verbatim from
    the daemon's ``hooks/list`` (``CodexHost.trust_plugin_hooks``) and persisted
    by the caller. Reimplementing the algorithm here would go stale silently the
    next time codex changes what it hashes. It has to be persisted rather than
    passed once per toggle, because this file is regenerated on every credential
    sync too — a trust record that only lived in memory would be dropped at the
    next daemon spawn and the hooks would quietly stop running.

    Best-effort read, like the plugin state file: missing/corrupt just means no
    trust records this round, never blocks the credential lock.
    """
    try:
        raw = json.loads(_hook_trust_state_path(root).read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return ""
    if not isinstance(raw, dict):
        return ""
    lines: list[str] = []
    for key in sorted(raw):
        digest = raw[key]
        # 同 _plugin_config_toml_fragment:拼的是计量闸门本身的文件,可疑字符直接
        # 丢一条,不冒险拼进 TOML。丢一条的代价只是那个 hook 拿不到信任。
        if not isinstance(key, str) or not key.strip() or '"' in key or "\\" in key or "\n" in key:
            log.warning("codex hook trust key dropped (unsafe characters)")
            continue
        if not isinstance(digest, str) or not digest.strip() or '"' in digest or "\\" in digest or "\n" in digest:
            log.warning("codex hook trust hash dropped (unsafe characters) key=%s", key)
            continue
        lines.append(f'[hooks.state."{key}"]')
        lines.append(f'trusted_hash = "{digest}"')
    return ("\n" + "\n".join(lines) + "\n") if lines else ""


def write_config_toml(
    operator_id: str, *, root: Path, gid: int, mode: str, gateway_base_url: str | None
) -> Path:
    """Provider lockdown — the actual metering-backdoor gate (契约 §1 / 方案
    §2 第12条 #4). Same ro-bind-not-permission-bits caveat as auth.json: this
    file must ALSO reach $CODEX_HOME via ``extra_ro_bind_pairs_for_operator``,
    not rely on mode 0440 alone — the operator owns $CODEX_HOME and could
    otherwise `rm` and rewrite it exactly like the auth.json case. The ro-bind
    is also why the write must reuse the inode (``_write_config_toml_in_place``).

    Also carries this operator's enabled Codex plugins (``[plugins.*]``) and
    their hook trust (``[hooks.state.*]``) — see ``_plugin_config_toml_fragment``
    and ``_hook_state_toml_fragment``. Codex decides whether to load a locally
    installed plugin, and whether to run its hooks, solely from config.toml, and
    this file is fully regenerated here, so this is the one place either can
    actually stick. Neither touches the provider-lock content above them.
    """
    if mode == MODE_SUBSCRIPTION:
        content = _subscription_config_toml()
    else:
        if not gateway_base_url:
            raise CodexAuthError(
                "gateway_base_url required to write gateway-mode codex config.toml",
                "codex_gateway_url_missing",
            )
        content = _gateway_config_toml(gateway_base_url)
    content += _plugin_config_toml_fragment(root)
    content += _hook_state_toml_fragment(root)
    path = config_toml_source_path(operator_id)
    _write_config_toml_in_place(path, content, uid=0, gid=gid, mode=0o440)
    return path


def sync_credentials_for_operator(
    operator_id: str,
    *,
    root: Path,
    gid: int,
    gateway_base_url: str | None,
) -> bool:
    """Call before every codex daemon (re)spawn/ensure — the exposed hook for
    方案 §1.5's five-step soft restart.

    Brings this operator's locked auth.json/config.toml in line with the
    current ``engine_auth`` mode, atomically. Returns True when either file's
    *content* just changed (a mode switch, or a rotated access token). The
    caller (CodexHost) MUST treat a True return as "any live daemon for this
    operator is running on stale credentials" and drive it through the
    five-step dance — guard against concurrent rotation, suppressed
    closeSession to preserve worktrees/temp attachments, fail in-flight turns
    closed, idempotent dispose (which must NOT touch these files itself),
    then lazy-recreate + ``thread/resume`` on the next send — not a bare
    ``stop_daemon()``. codex caches auth.json in memory at startup with no
    reload path at all, and reads config.toml only at startup (its only reread
    entry point is ``config/batchWrite`` with empty ``edits`` — see
    ``CodexHost.reload_config``), so a bare stop leaves the old process serving
    stale credentials until something else kills it, and a bare restart throws
    away that operator's live session history.

    Where config.toml alone has to change on a live daemon (a plugin toggle,
    not a credential rotation), the caller does NOT come through here: it
    rewrites the file with ``write_config_toml`` + reload instead of restarting
    every session on the node. See ``CodexHost.sync_plugin_config``.

    Raises ``CodexAuthError`` rather than writing a half-valid state when
    subscription mode has no credentials configured, or gateway mode has no
    proxy URL yet — a codex daemon must never spawn against an empty/invalid
    provider (fail closed, not a silent default).
    """
    mode = engine_auth.get_mode(ENGINE_CODEX)
    changed = False

    if mode == MODE_SUBSCRIPTION:
        oauth = load_oauth(refresh_if_needed=True)
        if oauth is None:
            raise CodexAuthError(
                "订阅模式已启用但平台未配置 ChatGPT 凭证，拒绝以空凭证起 codex daemon",
                "codex_subscription_not_configured",
            )
        access_token = str(oauth.get("accessToken") or "")
        account_id = str(oauth.get("accountId") or "")
        id_token = str(oauth.get("idToken") or "")
        before = _read_text_if_exists(auth_json_source_path(operator_id))
        write_derived_auth_json(
            operator_id, gid=gid, access_token=access_token, account_id=account_id, id_token=id_token
        )
        after = _read_text_if_exists(auth_json_source_path(operator_id))
        changed = before != after
    else:
        changed = remove_derived_auth_json(operator_id) or changed
        if not gateway_base_url:
            raise CodexAuthError(
                "网关模式下缺少 codex 出口 proxy 的 listen_url，拒绝以空 provider 起 codex daemon",
                "codex_gateway_url_missing",
            )

    before_cfg = _read_text_if_exists(config_toml_source_path(operator_id))
    write_config_toml(operator_id, root=root, gid=gid, mode=mode, gateway_base_url=gateway_base_url)
    after_cfg = _read_text_if_exists(config_toml_source_path(operator_id))
    changed = changed or (before_cfg != after_cfg)
    return changed


def status() -> dict[str, Any]:
    """Codex-specific slice of engine auth status, for the ``codex_status``
    node RPC (A group, node_ops.py)."""
    mode = engine_auth.get_mode(ENGINE_CODEX)
    if mode != MODE_SUBSCRIPTION:
        return {"mode": mode, "ready": True, "subscription": public_subscription_meta(None)}
    oauth = load_oauth(refresh_if_needed=True)
    meta = public_subscription_meta(oauth)
    return {"mode": mode, "ready": bool(meta.get("configured")), "subscription": meta}


# ── Platform ChatGPT credential (access + refresh + account id) ─────────────


def _fingerprint(token: str) -> str:
    return hashlib.sha256(token.encode("utf-8")).hexdigest()[:12]


def _normalize_expiry(expires: Any) -> int | None:
    if not isinstance(expires, (int, float)):
        return None
    n = int(expires)
    if n < 10_000_000_000:
        if n < 30 * 24 * 3600:  # looks like a duration (expires_in), not an epoch ms
            return int(time.time() * 1000) + n * 1000
        return n
    return n


def _account_id_from_id_token(id_token: str | None) -> str | None:
    """Best-effort ``chatgpt_account_id`` claim extraction from the OAuth
    ``id_token`` JWT — UNVERIFIED this round (module docstring). No signature
    check: the token only ever reaches us straight from OpenAI's own token
    endpoint over TLS, and this is read-only local bookkeeping, not an
    authorization decision. Never raises; a bad/missing id_token just means
    the caller falls back to requiring an explicit account_id field."""
    if not id_token or id_token.count(".") != 2:
        return None
    try:
        payload_b64 = id_token.split(".")[1]
        padding = "=" * (-len(payload_b64) % 4)
        payload = json.loads(base64.urlsafe_b64decode(payload_b64 + padding))
    except Exception as e:  # noqa: BLE001
        log.warning("codex id_token claim decode failed: %s", e)
        return None
    if not isinstance(payload, dict):
        return None
    direct = payload.get("chatgpt_account_id")
    if isinstance(direct, str) and direct.strip():
        return direct.strip()
    nested = payload.get("https://api.openai.com/auth")
    if isinstance(nested, dict):
        val = nested.get("chatgpt_account_id")
        if isinstance(val, str) and val.strip():
            return val.strip()
    return None


def _normalize_oauth(raw: Any) -> dict[str, Any]:
    if not isinstance(raw, dict):
        raise ValueError("oauth payload must be an object")

    def pick(*keys: str) -> Any:
        for k in keys:
            if k in raw and raw[k] is not None:
                return raw[k]
        return None

    access = pick("accessToken", "access_token")
    if not isinstance(access, str) or not access.strip():
        raise ValueError("accessToken required")
    refresh = pick("refreshToken", "refresh_token")
    id_token = pick("idToken", "id_token")
    id_token = id_token.strip() if isinstance(id_token, str) and id_token.strip() else None
    account_id = pick("accountId", "account_id", "chatgpt_account_id")
    if not isinstance(account_id, str) or not account_id.strip():
        account_id = _account_id_from_id_token(id_token) if id_token else None
    if not isinstance(account_id, str) or not account_id.strip():
        raise ValueError("account_id required (direct field, or a decodable id_token)")
    return {
        "accessToken": access.strip(),
        "refreshToken": (str(refresh).strip() or None) if refresh is not None else None,
        "accountId": account_id.strip(),
        # id_token is separately REQUIRED to build a working derived
        # auth.json (see DERIVED_AUTH_JSON_REQUIRED_TOKEN_FIELDS) but not
        # enforced here — the admin-supplied initial payload or a refresh
        # response might omit it transiently; write_derived_auth_json is
        # where its absence must fail loudly, right before a daemon spawn.
        "idToken": id_token,
        "expiresAt": _normalize_expiry(pick("expiresAt", "expires_at", "expires_in")),
    }


def _load_oauth_raw() -> dict[str, Any] | None:
    global _oauth_cache
    with _lock:
        if _oauth_cache is not None:
            return dict(_oauth_cache)
        path = _platform_secret_path()
        if not path.is_file():
            return None
        try:
            data = json.loads(path.read_text(encoding="utf-8"))
            oauth = _normalize_oauth(data.get("oauth", data))
        except (OSError, json.JSONDecodeError, ValueError) as e:
            log.warning("codex platform oauth unreadable: %s", e)
            return None
        _oauth_cache = dict(oauth)
        return dict(oauth)


def load_oauth(*, refresh_if_needed: bool = True) -> dict[str, Any] | None:
    oauth = _load_oauth_raw()
    if oauth is None:
        return None
    if refresh_if_needed:
        oauth = _maybe_refresh(oauth, block=False)
    return oauth


def save_oauth(raw: Any, *, actor: str = "admin") -> dict[str, Any]:
    global _oauth_cache
    oauth = _normalize_oauth(raw)
    path = _platform_secret_path()
    payload = {
        "oauth": oauth,
        "updated_at": time.strftime("%Y-%m-%dT%H:%M:%S%z"),
        "updated_by": actor,
    }
    _atomic_write(path, json.dumps(payload, ensure_ascii=False, indent=2), uid=0, gid=0, mode=0o600)
    with _lock:
        _oauth_cache = dict(oauth)
    log.info("codex platform oauth saved (fingerprint %s)", _fingerprint(oauth["accessToken"]))
    _schedule_proactive_renewal(oauth)
    return public_subscription_meta(oauth)


def clear_oauth(*, actor: str = "admin") -> None:  # noqa: ARG001 - actor kept for symmetry/audit logging
    global _oauth_cache
    path = _platform_secret_path()
    try:
        path.unlink()
    except FileNotFoundError:
        pass
    except OSError as e:
        log.error("codex platform oauth clear failed: %s", e)
        raise
    with _lock:
        _oauth_cache = None
    _cancel_proactive_renewal()


def public_subscription_meta(oauth: dict[str, Any] | None) -> dict[str, Any]:
    if not oauth or not oauth.get("accessToken"):
        return {
            "configured": False,
            "has_refresh": False,
            "expires_at": None,
            "account_id": None,
            "token_fingerprint": None,
        }
    return {
        "configured": True,
        "has_refresh": bool(oauth.get("refreshToken")),
        "expires_at": oauth.get("expiresAt"),
        "account_id": oauth.get("accountId"),
        "token_fingerprint": _fingerprint(str(oauth["accessToken"])),
    }


def _expiring_soon(oauth: dict[str, Any], *, now_ms: int | None = None) -> bool:
    expires_at = oauth.get("expiresAt")
    if not isinstance(expires_at, (int, float)):
        return False
    if now_ms is None:
        now_ms = int(time.time() * 1000)
    return expires_at - now_ms <= REFRESH_SKEW_MS


def _maybe_refresh(oauth: dict[str, Any], *, block: bool) -> dict[str, Any]:
    if not _expiring_soon(oauth) or not oauth.get("refreshToken"):
        _schedule_proactive_renewal(oauth)
        return oauth
    if not block:
        _kick_background_refresh()
        return oauth
    refreshed = refresh_access_token(force=False)
    return refreshed or oauth


def _refresh_backoff_active(refresh_token: Any) -> bool:
    if not refresh_token:
        return False
    with _lock:
        return _refresh_fail_token == refresh_token and time.monotonic() < _refresh_fail_until


def _note_refresh_result(refresh_token: Any, *, ok: bool) -> None:
    global _refresh_fail_token, _refresh_fail_count, _refresh_fail_until
    with _lock:
        if ok or not refresh_token:
            _refresh_fail_token = None
            _refresh_fail_count = 0
            _refresh_fail_until = 0.0
            return
        if _refresh_fail_token != refresh_token:
            _refresh_fail_token = refresh_token
            _refresh_fail_count = 0
        _refresh_fail_count += 1
        delay = min(
            REFRESH_FAIL_BACKOFF_BASE_SEC * (2 ** (_refresh_fail_count - 1)),
            REFRESH_FAIL_BACKOFF_MAX_SEC,
        )
        _refresh_fail_until = time.monotonic() + delay


def refresh_access_token(*, stale_token: str | None = None, force: bool = False) -> dict[str, Any] | None:
    """401-path / proactive refresh. Failure always returns None (``force``)
    or the last-known-good oauth — never raises, never returns a token known
    to be bad. Every failure branch logs (契约 §6: 禁止吞异常、禁止静默降级).
    """
    global _refresh_inflight
    current = _load_oauth_raw()
    if not current or not current.get("accessToken"):
        return None
    if stale_token and current.get("accessToken") != stale_token:
        return current
    if not force and not _expiring_soon(current):
        _schedule_proactive_renewal(current)
        return current
    if not current.get("refreshToken"):
        log.error("codex oauth needs refresh but no refresh_token is stored — platform must re-authenticate")
        return None if force else current
    if _refresh_backoff_active(current.get("refreshToken")):
        return None if force else current

    owned = False
    with _refresh_cond:
        while _refresh_inflight:
            _refresh_cond.wait()
        latest = _load_oauth_raw()
        if not latest or not latest.get("accessToken"):
            return None
        if stale_token and latest.get("accessToken") != stale_token:
            return latest
        if not force and not _expiring_soon(latest):
            return latest
        if not latest.get("refreshToken"):
            return None if force else latest
        _refresh_inflight = True
        owned = True

    try:
        if _refresh_backoff_active(latest.get("refreshToken")):
            return None if force else latest
        next_oauth, invalid_grant = _request_refresh(latest)
        _note_refresh_result(latest.get("refreshToken"), ok=next_oauth is not None)
        if next_oauth is None:
            if invalid_grant:
                log.error("codex oauth refresh token revoked by server (invalid_grant) — platform must re-authenticate")
            else:
                log.error("codex oauth refresh request failed")
            return None if force else latest
        try:
            save_oauth(next_oauth, actor="system-refresh")
        except Exception as e:  # noqa: BLE001
            log.error("persist refreshed codex oauth failed: %s", e)
            return None if force else latest
        return next_oauth
    finally:
        if owned:
            with _refresh_cond:
                _refresh_inflight = False
                _refresh_cond.notify_all()


def get_fresh_access_token(stale_token: str | None = None) -> str | None:
    oauth = refresh_access_token(stale_token=stale_token, force=True)
    token = oauth.get("accessToken") if oauth else None
    return token.strip() if isinstance(token, str) and token.strip() else None


def _request_refresh(current: dict[str, Any]) -> tuple[dict[str, Any] | None, bool]:
    """POST refresh_token. Returns (oauth, invalid_grant)."""
    refresh = current.get("refreshToken")
    if not refresh:
        return None, False
    body: dict[str, Any] = {
        "grant_type": "refresh_token",
        "refresh_token": refresh,
        "client_id": CODEX_OAUTH_CLIENT_ID,
        "scope": "openid profile email",
    }
    req = urllib.request.Request(
        CODEX_OAUTH_TOKEN_URL,
        data=json.dumps(body).encode("utf-8"),
        headers={"Content-Type": "application/json", "Accept": "application/json"},
        method="POST",
    )
    try:
        with urllib.request.urlopen(req, timeout=REFRESH_TIMEOUT_SEC) as resp:
            raw = resp.read().decode("utf-8", errors="replace")
    except urllib.error.HTTPError as e:
        error_code = ""
        try:
            parsed = json.loads(e.read().decode("utf-8", errors="replace"))
            if isinstance(parsed, dict) and isinstance(parsed.get("error"), str):
                error_code = parsed["error"]
        except Exception:  # noqa: BLE001
            pass
        log.warning("codex oauth refresh HTTP %s%s", e.code, f" {error_code}" if error_code else "")
        return None, error_code == "invalid_grant"
    except Exception as e:  # noqa: BLE001
        log.warning("codex oauth refresh failed: %s", e)
        return None, False
    try:
        data = json.loads(raw)
    except json.JSONDecodeError:
        log.warning("codex oauth refresh returned non-JSON body")
        return None, False
    access = data.get("access_token")
    if not isinstance(access, str) or not access.strip():
        log.warning("codex oauth refresh response missing access_token")
        return None, False
    next_oauth = dict(current)
    next_oauth["accessToken"] = access.strip()
    if data.get("refresh_token"):
        next_oauth["refreshToken"] = str(data["refresh_token"])
    if isinstance(data.get("expires_in"), (int, float)):
        next_oauth["expiresAt"] = int(time.time() * 1000) + int(data["expires_in"]) * 1000
    id_token = data.get("id_token")
    if isinstance(id_token, str) and id_token.strip():
        next_oauth["idToken"] = id_token.strip()
        account_id = _account_id_from_id_token(id_token)
        if account_id:
            next_oauth["accountId"] = account_id
    return next_oauth, False


def _kick_background_refresh() -> None:
    with _lock:
        if _refresh_inflight:
            return
    thread = threading.Thread(target=_background_refresh_worker, name="awb-codex-oauth-refresh", daemon=True)
    thread.start()


def _background_refresh_worker() -> None:
    try:
        refresh_access_token(force=False)
    except Exception as e:  # noqa: BLE001
        log.warning("codex background oauth refresh failed: %s", e)


def _cancel_proactive_renewal() -> None:
    global _proactive_timer
    with _lock:
        timer = _proactive_timer
        _proactive_timer = None
    if timer is not None:
        timer.cancel()


def _schedule_proactive_renewal(oauth: dict[str, Any] | None) -> None:
    global _proactive_timer
    if not oauth or not oauth.get("refreshToken"):
        return
    expires_at = oauth.get("expiresAt")
    if not isinstance(expires_at, (int, float)):
        return
    delay_sec = max(
        (expires_at - int(time.time() * 1000) - REFRESH_SKEW_MS) / 1000.0,
        PROACTIVE_MIN_DELAY_SEC,
    )
    _cancel_proactive_renewal()
    timer = threading.Timer(delay_sec, _kick_background_refresh)
    timer.daemon = True
    with _lock:
        _proactive_timer = timer
    timer.start()
