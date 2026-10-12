"""用户跨节点迁移的编排：预检 → 停源 → 导出 → 传输 → 供给目标 → 落盘 → 校验 → 翻归属 → 驱逐源。

这是「管理端归属节点改派」的真迁移实现。原来的改派只改 ``user_node_assignments``
一行、让目标节点从零 provision，源节点数据一概不动；本编排在翻归属之前把账号的
落盘数据与账本行整个搬到目标节点，用户在客户端无需重登、无需改地址，只经历一次
短暂断连后自动重连到新节点。

编排与传输分开：``MigrationTransport`` 协议负责「怎么跟节点说话」（HTTP/流式），
本模块只负责「先做什么后做什么、失败怎么回滚」。测试用假 transport 就能把阶段机、
翻归属时序、回滚方向全部覆盖，不必真起节点。

**关键时序**：冻结阶段就把账号从源节点摘掉（停运行时 + 撤投影，旧票当场失效），
迁移期间心跳也不再把它下发回源节点——否则客户端会重连回源节点接着写，导出之后
写的东西翻完归属就丢了。全部数据落地（阶段 import/verify）必须发生在翻归属（flip）
**之前**，顺序倒了用户会「连回空源站」。失败回滚方向由 ``flipped`` 决定：翻之前
失败清目标、把投影推回源节点；翻之后失败反向 flip 回源（源数据没动过，秒级恢复）。
"""

from __future__ import annotations

import logging
import shutil
from pathlib import Path
from typing import Any, Protocol

log = logging.getLogger("awb.cp.migration")

#: 需要归档落到 CP 本地的迁移文件目录名（相对 CP 的 data_dir）。
MIGRATIONS_DIR = "migrations"

#: 各阶段的超时（秒）。导出/导入要把整棵树打进/打出 tar 并 chown，比普通 RPC 慢得多。
EXPORT_TIMEOUT = 600.0
IMPORT_TIMEOUT = 900.0
PROVISION_TIMEOUT = 120.0
STOP_TIMEOUT = 60.0
STATUS_TIMEOUT = 20.0
#: 预检算账号体积要遍历整个个人目录，GB 级工作区比普通状态查询慢得多。
SIZE_TIMEOUT = 120.0

#: 迁移跑完后每块盘至少还要剩这么多：节点盘是所有账号共用的，迁移不能把它吃满。
DISK_HEADROOM_BYTES = 1024 * 1024 * 1024

PHASES = (
    "preflight",
    "freeze",
    "export",
    "fetch",
    "provision",
    "import",
    "verify",
    "flip",
    "evict",
    "done",
)


class MigrationError(RuntimeError):
    def __init__(self, message: str, code: str = "migration_failed") -> None:
        super().__init__(message)
        self.code = code


class MigrationTransport(Protocol):
    """编排需要节点侧提供的能力。实现方负责鉴权、寻址、流式收发。"""

    def node_status(self, node_id: str) -> dict[str, Any]: ...

    def user_data_size(self, node_id: str, user_id: str) -> dict[str, Any]: ...

    def stop_runtime(self, node_id: str, user_id: str) -> Any: ...

    def evict_source(self, node_id: str, user_id: str) -> Any: ...

    def export_user(self, node_id: str, user_id: str) -> dict[str, Any]: ...

    def download_archive(self, node_id: str, archive_path: str, dest: Path) -> None: ...

    def cleanup_archive(self, node_id: str, archive_path: str) -> Any: ...

    def push_projection(self, node_id: str, user: dict[str, Any]) -> Any: ...

    def clear_user_data(self, node_id: str, user_id: str) -> Any: ...

    def upload_archive(
        self,
        node_id: str,
        local_path: Path,
        *,
        user_id: str,
        sha256: str | None,
        source_root: str | None,
    ) -> dict[str, Any]: ...


def build_plan(service: Any, params: dict[str, Any]) -> dict[str, Any]:
    """预检：只读校验，不落任何改动。返回带 ``warnings`` / ``blockers`` 的计划。

    出现 ``blockers`` 时调用方应拒绝启动迁移。``warnings`` 不阻断（例如两边
    operators_root 恰好一致但节点版本有差）。
    """
    from awb_cp.service import ControlPlaneError, operator_identifier

    user_id = operator_identifier(params)
    current = service.operator_view(user_id)
    source_node_id = str(current.get("home_node_id") or "")
    target_node_id = str(params.get("home_node_id") or params.get("node_id") or "")
    blockers: list[str] = []
    warnings: list[str] = []
    if not target_node_id:
        blockers.append("target_node_required")
    if source_node_id == target_node_id:
        blockers.append("already_on_target_node")

    source_node = service.get_node(source_node_id) if source_node_id else None
    target_node = service.get_node(target_node_id) if target_node_id else None
    if source_node_id and source_node is None:
        blockers.append("source_node_missing")
    if target_node_id and target_node is None:
        blockers.append("target_node_missing")
    for node, prefix in ((source_node, "source"), (target_node, "target")):
        if node is None:
            continue
        if str(node.get("status") or "") != "online":
            blockers.append(f"{prefix}_node_offline")
        sync = str(node.get("config_sync_status") or "")
        if sync not in ("", "applied"):
            blockers.append(f"{prefix}_config_not_applied")

    plan: dict[str, Any] = {
        "user_id": current["id"],
        "username": current.get("username"),
        "source_node_id": source_node_id,
        "target_node_id": target_node_id,
        "source_node": source_node,
        "target_node": target_node,
        "blockers": blockers,
        "warnings": warnings,
    }
    if blockers:
        return plan

    # 两边 operators_root 必须一致：账号目录绝对路径变了，Claude transcript
    # （claude-home/projects 按 cwd 编码）与 Codex rollout 的查找就会落空，
    # 续聊静默断掉。路径一致是「用户无感知」的硬前提。
    try:
        source_status = service.migration_transport.node_status(source_node_id)
        target_status = service.migration_transport.node_status(target_node_id)
    except ControlPlaneError as error:
        plan["blockers"] = blockers + [f"node_status_unreachable:{error}"]
        return plan
    src_root = str(source_status.get("operators_root") or "")
    dst_root = str(target_status.get("operators_root") or "")
    if src_root and dst_root and src_root != dst_root:
        blockers.append("operators_root_mismatch")
    plan["source_operators_root"] = src_root
    plan["target_operators_root"] = dst_root
    _check_disk(service, plan, current["id"], source_status, target_status)
    return plan


def _check_disk(
    service: Any,
    plan: dict[str, Any],
    user_id: str,
    source_status: dict[str, Any],
    target_status: dict[str, Any],
) -> None:
    """按账号体积查三处磁盘够不够，迁完每块盘至少还剩 ``DISK_HEADROOM_BYTES``。

    - 源节点 data_dir：放导出归档（≤ 账号体积）。
    - 控制面本地：中转同一份归档。
    - 目标节点 data_dir：收到的归档 + 解包暂存，峰值约两倍；最终落到
      operators_root（同一块盘时是改名，不另占；不同盘时那边要再放一份）。

    老节点没报可用空间、或算不出账号体积时只给警告，不拦。
    """
    try:
        size = int(service.migration_transport.user_data_size(plan["source_node_id"], user_id).get("bytes") or 0)
    except Exception:  # noqa: BLE001 — 老节点没有这个 RPC
        plan["warnings"].append("disk_check_unavailable")
        return
    plan["user_bytes"] = size
    try:
        # 中转归档放在 data_dir/migrations 下，查 data_dir 所在盘即可（预检不建目录）。
        control_free: int | None = shutil.disk_usage(service.settings.data_dir).free
    except OSError:
        control_free = None
    checks = (
        ("source_disk_insufficient", source_status.get("data_dir_free_bytes"), size),
        ("control_plane_disk_insufficient", control_free, size),
        ("target_disk_insufficient", target_status.get("data_dir_free_bytes"), 2 * size),
        ("target_disk_insufficient", target_status.get("operators_root_free_bytes"), size),
    )
    for code, free, need in checks:
        if free is None:
            if "disk_check_unavailable" not in plan["warnings"]:
                plan["warnings"].append("disk_check_unavailable")
            continue
        if int(free) - need < DISK_HEADROOM_BYTES and code not in plan["blockers"]:
            plan["blockers"].append(code)


def run_migration(
    service: Any,
    store: Any,
    migration: dict[str, Any],
    *,
    local_dir: Path,
) -> None:
    """跑一次迁移，按阶段推进并把进度写回 store。异常一律落成 failed + 回滚。"""
    migration_id = migration["id"]
    user_id = migration["user_id"]
    source_node_id = migration["source_node_id"]
    target_node_id = migration["target_node_id"]
    transport = service.migration_transport
    local_dir.mkdir(parents=True, exist_ok=True)
    local_archive = local_dir / f"{migration_id}.tar.gz"

    source_archive_path: str | None = None

    def phase(name: str) -> None:
        store.update_migration(migration_id, phase=name)

    try:
        user = store.get_user(user_id)
        if user is None:
            raise MigrationError("user disappeared before migration", "user_missing")

        # 1) 冻结：停源节点运行时并撤掉投影，旧票当场失效，客户端连不回源节点
        #    接着写（心跳对账在迁移期间也不会把它下发回去）。快照因此一致。
        phase("freeze")
        transport.evict_source(source_node_id, user_id)

        # 2) 源节点打包（含账本行）。
        phase("export")
        export = transport.export_user(source_node_id, user_id)
        source_archive_path = str(export.get("archive_path") or "")
        if not source_archive_path:
            raise MigrationError("source export returned no archive", "export_failed")
        sha256 = export.get("sha256") or None
        source_root = export.get("personal_root") or None
        store.update_migration(
            migration_id,
            payload_bytes=int(export.get("archive_bytes") or 0) or None,
            sha256=sha256,
        )

        # 3) 拉回 CP 本地（校验整包，防传输损坏）。
        phase("fetch")
        transport.download_archive(source_node_id, source_archive_path, local_archive)

        # 4) 目标节点供给同名账号（建行 + useradd + 目录树），拿到目标 uid/gid。
        phase("provision")
        transport.push_projection(target_node_id, user)

        # 5) 推到目标并落盘（行 + 文件 + chown + 一致性修复）。
        phase("import")
        imported = transport.upload_archive(
            target_node_id,
            local_archive,
            user_id=user_id,
            sha256=sha256,
            source_root=source_root,
        )
        if not imported.get("ok", True):
            raise MigrationError(
                str(imported.get("error") or "target import failed"), "import_failed"
            )
        _verify_counts(export.get("rows") or {}, imported.get("rows") or {})
        _verify_files(export, imported)

        # 6) 全部数据落地后才翻归属。``assign_user`` 一成功就立刻落 flipped=True：
        #    那一刻是真正的不可逆点，之后任何失败（哪怕只是推投影失败）都该走
        #    「翻回源」而不是「清目标」——否则归属已指目标、数据却被清掉。
        phase("flip")
        store.assign_user(user_id, target_node_id)
        store.update_migration(migration_id, flipped=True)
        refreshed = store.get_user(user_id) or user
        transport.push_projection(target_node_id, refreshed)

        # 7) 翻完再驱逐一次源节点：冻结之后到翻归属之间若有推送把投影挂回去过，
        #    这里兜底摘掉。失败只告警——心跳对账也会摘，只是慢一点。
        phase("evict")
        try:
            transport.evict_source(source_node_id, user_id)
        except Exception:  # noqa: BLE001
            log.warning("migration %s: evict source projection failed (non-fatal)", migration_id)

        phase("done")
        store.update_migration(
            migration_id,
            state="succeeded",
            finished_at=_now(store),
        )
        log.info("migration %s succeeded: user=%s %s -> %s",
                 migration_id, user_id, source_node_id, target_node_id)
    except Exception as error:  # noqa: BLE001 — 任何失败都要回收 + 记账
        # 先落 failed：账号不再算「迁移中」，回滚推回源节点的投影才不会被挡掉，
        # 心跳对账也会照常下发。
        store.update_migration(
            migration_id,
            state="failed",
            error_text=str(error)[:2000],
            finished_at=_now(store),
        )
        _rollback(service, store, migration_id, user_id, source_node_id, target_node_id)
        log.exception("migration %s failed", migration_id)
    finally:
        if source_archive_path:
            try:
                transport.cleanup_archive(source_node_id, source_archive_path)
            except Exception:  # noqa: BLE001
                log.warning("migration %s: cleanup source archive failed", migration_id)
        try:
            local_archive.unlink()
        except OSError:
            pass


def _verify_counts(expected: dict[str, Any], actual: dict[str, Any]) -> None:
    """目标落盘的行数要和源导出的对得上，对不上说明搬丢了。"""
    for key in (
        "workspaces",
        "sessions",
        "turns",
        "compliance_hits",
        "usage_daily",
        "usage_turn_group_days",
        "usage_session_days",
        "compliance_daily",
    ):
        want = expected.get(key)
        if want is None:
            continue
        got = actual.get(key)
        if got is None or int(got) != int(want):
            raise MigrationError(
                f"row count mismatch on {key}: source={want} target={got}",
                "verify_mismatch",
            )


def _verify_files(export: dict[str, Any], imported: dict[str, Any]) -> None:
    """目标落下的普通文件数要和源导出的一致。老节点不报这两个数时跳过。"""
    want, got = export.get("files"), imported.get("files_total")
    if want is None or got is None:
        return
    if int(got) != int(want):
        raise MigrationError(
            f"file count mismatch: source={want} target={got}", "verify_mismatch"
        )


def _rollback(
    service: Any,
    store: Any,
    migration_id: str,
    user_id: str,
    source_node_id: str,
    target_node_id: str,
) -> None:
    """失败回收：翻归属之前清目标、把投影推回源；翻之后反向 flip 回源（源数据没动过）。"""
    transport = service.migration_transport
    current = store.get_migration(migration_id) or {}
    flipped = bool(current.get("flipped"))
    if flipped:
        try:
            store.assign_user(user_id, source_node_id)
            user = store.get_user(user_id)
            if user is not None:
                transport.push_projection(source_node_id, user)
        except Exception:  # noqa: BLE001
            log.exception("migration %s: rollback flip back to source failed", migration_id)
        return
    # 还没翻归属：目标节点上是本次新供给的空壳 + 刚导入的数据，清掉即可，源不动。
    try:
        transport.clear_user_data(target_node_id, user_id)
    except Exception:  # noqa: BLE001
        log.warning("migration %s: rollback cleanup on target failed", migration_id)
    # 冻结时把账号从源节点摘掉了，推回去让用户立刻能用；推不到也有心跳兜底。
    try:
        user = store.get_user(user_id)
        if user is not None:
            transport.push_projection(source_node_id, user)
    except Exception:  # noqa: BLE001
        log.warning("migration %s: rollback re-projection on source failed", migration_id)


def _now(store: Any) -> str:
    from awb_cp.control_store import iso_utc

    return iso_utc()
