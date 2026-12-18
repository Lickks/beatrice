"""Admin-only batching of the existing single-account migration workflow."""

from __future__ import annotations

import hashlib
import json
import logging
from threading import Lock, Thread
from typing import Any, Callable
from uuid import UUID

from awb_common.admin.operator_transfer import DISK_HEADROOM_BYTES, MIGRATION_RESERVE_ENTRIES
from awb_cp.control_store import MIGRATION_CLEANUP_PENDING, ControlStoreError, NotFoundError
from awb_cp.service import ControlPlaneError, ControlPlaneService, MigrationTargetUnavailable, ValidationError
from awb_cp.team.core import TeamError

log = logging.getLogger("awb.cp.migration_batches")
MAX_BATCH_ACCOUNTS = 50


def _identifier(value: Any, field: str) -> str:
    if not isinstance(value, str) or not value.strip() or len(value) > 64:
        raise ValidationError(f"{field} must be a nonempty ID of at most 64 characters")
    return value


class OperatorMigrationBatches:
    def __init__(
        self, service: ControlPlaneService, check_available: Callable[[dict[str, Any]], None],
    ) -> None:
        self.service = service
        self.store = service.store
        self.check_available = check_available
        self._submit_lock = Lock()

    def preview(self, params: dict[str, Any]) -> dict[str, Any]:
        user_id = _identifier(params.get("user_id"), "user_id")
        target = _identifier(params.get("target_node_id"), "target_node_id")
        self.service.get_node(target)
        user = self.store.get_user(user_id)
        assignment = self.store.get_user_assignment(user_id) if user else None
        result = {
            "user_id": user_id, "source_node_id": assignment["node_id"] if assignment else None,
            "source_revision": assignment["revision"] if assignment else None,
            "blockers": [], "warnings": [],
        }
        if user is None:
            result["blockers"].append("user_missing")
        elif assignment is None:
            result["blockers"].append("source_node_required")
        elif assignment["node_id"] == target:
            result["blockers"].append("already_on_target_node")
        elif active := self.store.active_migration_for_user(user_id):
            result["blockers"].append(
                "rollback_pending" if active["phase"] == MIGRATION_CLEANUP_PENDING else "migration_running"
            )
        else:
            try:
                self.check_available(user)
                plan = self.service.operator_migration_plan({"user_id": user_id, "node_id": target})
                if plan["source_node_id"] != assignment["node_id"]:
                    result["blockers"] = ["source_changed"]
                else:
                    result.update(blockers=plan["blockers"], warnings=plan["warnings"], user_bytes=plan.get("user_bytes"))
                    if capacity := plan.get("target_capacity"):
                        free_entries = capacity["free_entries"]
                        result.update(
                            allocated_bytes=plan["allocated_bytes"], entries=plan["entries"],
                            available_bytes=max(0, capacity["free_bytes"] - DISK_HEADROOM_BYTES),
                            available_entries=None if free_entries is None else max(0, free_entries - MIGRATION_RESERVE_ENTRIES),
                        )
            except (ControlPlaneError, ControlStoreError, TeamError) as error:
                result["blockers"].append(str(error)[:500])
        return result

    def start(self, params: dict[str, Any]) -> dict[str, Any]:
        target = _identifier(params.get("target_node_id"), "target_node_id")
        request_id = _identifier(params.get("request_id"), "request_id")
        try:
            batch_id = "mb_" + UUID(request_id).hex
        except ValueError as error:
            raise ValidationError("request_id must be a UUID") from error
        supplied = params.get("items")
        if not isinstance(supplied, list) or not 1 <= len(supplied) <= MAX_BATCH_ACCOUNTS:
            raise ValidationError(f"items must contain 1–{MAX_BATCH_ACCOUNTS} accounts")
        items = []
        seen: set[str] = set()
        for raw in supplied:
            if not isinstance(raw, dict):
                raise ValidationError("each item must be an object")
            user_id = _identifier(raw.get("user_id"), "user_id")
            if user_id in seen:
                raise ValidationError("items must contain distinct account IDs")
            seen.add(user_id)
            reason = raw.get("skip_reason")
            source = raw.get("source_node_id")
            revision = raw.get("source_revision")
            if reason is not None and (not isinstance(reason, str) or not reason or len(reason) > 500):
                raise ValidationError("skip_reason must contain 1–500 characters")
            if source is not None or reason is None:
                source = _identifier(source, "source_node_id")
                if type(revision) is not int or revision < 1:
                    raise ValidationError("source_revision must be a positive integer")
            elif revision is not None:
                raise ValidationError("source_revision requires source_node_id")
            items.append({
                "user_id": user_id, "source_node_id": source, "source_revision": revision,
                "state": "skipped" if reason else "queued", "reason": reason,
            })
        if all(item["state"] == "skipped" for item in items):
            raise ValidationError("没有可迁移的账号")
        request_hash = hashlib.sha256(json.dumps([target, items], sort_keys=True).encode()).hexdigest()
        with self._submit_lock:
            for item in items:
                user = self.store.get_user(item["user_id"])
                item["username"] = user["username"] if user else item["user_id"]
                if user and user.get("kind") == "ai":
                    item["username"] = user.get("display_name") or item["username"]
            if self.store.submit_migration_batch(batch_id, target, request_hash, items):
                try:
                    Thread(target=self.run, args=(batch_id,), name=batch_id, daemon=True).start()
                except Exception as error:
                    log.exception("migration batch %s worker failed to start", batch_id)
                    reason = "批量迁移后台任务未能启动，请重试"
                    self.store.finish_migration_batch(batch_id, reason, start_failed=True)
                    raise ControlPlaneError(reason) from error
        return self.status({"batch_id": batch_id})

    def status(self, params: dict[str, Any]) -> dict[str, Any]:
        batch = self.store.get_migration_batch(_identifier(params.get("batch_id"), "batch_id"))
        if batch is None:
            raise NotFoundError("migration batch not found")
        return {"batch": batch}

    def list(self, _params: dict[str, Any]) -> dict[str, Any]:
        return {"batches": self.store.list_migration_batches()}

    def run(self, batch_id: str) -> None:
        reason = "批次提前结束，排队中的迁移未启动，请重新预检后提交"
        try:
            batch = self.store.get_migration_batch(batch_id)
            if batch is None or batch["state"] != "running":
                return
            queued = [item for item in batch["items"] if item["state"] == "queued" and not item.get("migration_id")]
            workers: list[Thread] = []
            try:
                for item in queued:
                    user_id = item["user_id"]
                    try:
                        if self.store.get_user(user_id) is None:
                            raise NotFoundError("账号已删除")
                        self.service.start_operator_migration(
                            {"user_id": user_id, "node_id": batch["target_node_id"]},
                            check_available=self.check_available,
                            batch_workers=workers if len(queued) > 1 else None,
                            batch_item=(batch_id, item["source_node_id"], item["source_revision"]),
                        )
                    except MigrationTargetUnavailable as error:
                        reason = str(error)
                        break
                    except (ControlPlaneError, ControlStoreError, TeamError) as error:
                        self.store.skip_migration_batch_item(batch_id, user_id, str(error))
                    except Exception:
                        log.exception("batch %s could not migrate user %s", batch_id, user_id)
                        self.store.skip_migration_batch_item(batch_id, user_id, "启动迁移失败，详情见控制面日志")
            finally:
                # 调度器限制在途数。即使中途停止派发，也要等已派发项收尾再关闭批次。
                for worker in workers:
                    worker.join()
        except Exception:
            log.exception("migration batch %s crashed", batch_id)
        finally:
            self.store.finish_migration_batch(batch_id, reason)
