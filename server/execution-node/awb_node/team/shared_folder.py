"""共享文件夹在节点上的同步（控制面见 ``awb_cp/team/project_files.py``，方案见 ADR-0038）。

- 运行开始 :func:`pull`：先把工位里上次没传上去的改动传上去（上次传回失败，或老的目录资源头一回：没有基线时工位里的
  文件都按「新增」传，撞上就另存副本），再把工位变成共享文件夹现在的样子
- 运行结束 :func:`push`：和基线比，新增 / 修改 / 删除逐个传回。共享文件夹里同一个文件已被别人改过（409）：文本先做
  三方合并（``git merge-file``），改的不是同一处就合进去；合不了、或不是文本，另存为「名字（员工名 的版本）.扩展名」。
  别人改过的文件这边删了：不删

动工位文件的事都以 operator 身份做（降权起 ``shared_folder_worker.py``），root 只读写自己的状态目录
``<data_dir>/team-shared/<uid>/<工作区>.json`` 和内容缓存 ``<data_dir>/team-shared-cache/<sha>``（合并要基线内容）。
"""

from __future__ import annotations

import hashlib
import io
import json
import logging
import os
import posixpath
import subprocess
import sys
import tarfile
import tempfile
import time
from pathlib import Path
from typing import Any, Callable
from urllib.parse import quote

log = logging.getLogger(__name__)

WORKER = Path(__file__).with_name("shared_folder_worker.py")
WORKER_TIMEOUT = 900.0
CACHE_DAYS = 14
MERGE_MAX_BYTES = 5 * 1024 * 1024


class SyncError(Exception):
    pass


# ---------------------------------------------------------------------------
# operator 身份的工位读写
# ---------------------------------------------------------------------------


def _worker(op: Any, command: str, ws: Path, stdin: bytes) -> bytes:
    from awb_node.git.git_probe import drop_privileges_preexec

    # 脚本内容经 -c 交给子进程：节点代码目录是 awb:awb 0750，operator 读不到包里的文件
    done = subprocess.run([sys.executable, "-I", "-c", WORKER.read_text(encoding="utf-8"), command, str(ws)],
                          input=stdin, capture_output=True,
                          cwd="/", timeout=WORKER_TIMEOUT, env={"PATH": os.environ.get("PATH", "/usr/bin:/bin"),
                                                                "LANG": "C.UTF-8"},
                          preexec_fn=drop_privileges_preexec(op.unix_uid, op.unix_gid), check=False)
    if done.returncode:
        raise SyncError(f"shared folder {command} failed: {done.stderr.decode('utf-8', 'replace')[-500:]}")
    return done.stdout


def scan(op: Any, ws: Path, known: dict[str, Any]) -> dict[str, Any]:
    return json.loads(_worker(op, "scan", ws, json.dumps({"known": known}).encode()))


def export(op: Any, ws: Path, paths: list[str]) -> dict[str, bytes]:
    raw = _worker(op, "export", ws, json.dumps(paths).encode())
    out: dict[str, bytes] = {}
    with tarfile.open(fileobj=io.BytesIO(raw), mode="r:") as tar:
        for info in tar:
            if info.isfile() and info.name in paths:
                out[info.name] = tar.extractfile(info).read()  # type: ignore[union-attr]
    return out


def write(op: Any, ws: Path, files: dict[str, bytes], dirs: list[str]) -> None:
    buf = io.BytesIO()
    with tarfile.open(fileobj=buf, mode="w") as tar:
        for d in dirs:
            info = tarfile.TarInfo(d)
            info.type, info.mode = tarfile.DIRTYPE, 0o755
            tar.addfile(info)
        for rel, data in files.items():
            info = tarfile.TarInfo(rel)
            info.size, info.mode, info.mtime = len(data), 0o644, int(time.time())
            tar.addfile(info, io.BytesIO(data))
    _worker(op, "write", ws, buf.getvalue())


def remove(op: Any, ws: Path, paths: list[str]) -> None:
    if paths:
        _worker(op, "remove", ws, json.dumps(paths).encode())


# ---------------------------------------------------------------------------
# root 的状态与缓存
# ---------------------------------------------------------------------------


def _private_dir(path: Path) -> Path:
    path.mkdir(parents=True, exist_ok=True, mode=0o700)
    os.chmod(path, 0o700)
    return path


def state_path(settings: Any, op: Any, workspace: str) -> Path:
    return _private_dir(Path(settings.data_dir) / "team-shared" / str(op.unix_uid)) / f"{workspace}.json"


def load_state(settings: Any, op: Any, workspace: str, resource_id: str) -> dict[str, Any] | None:
    try:
        state = json.loads(state_path(settings, op, workspace).read_text())
    except (OSError, ValueError):
        return None
    return state if state.get("resource_id") == resource_id else None


def save_state(settings: Any, op: Any, workspace: str, resource_id: str, base: dict[str, str],
               stat: dict[str, Any]) -> None:
    path = state_path(settings, op, workspace)
    tmp = path.with_suffix(".tmp")
    tmp.write_text(json.dumps({"resource_id": resource_id, "base": base, "stat": stat}))
    os.replace(tmp, path)


def _cache_dir(settings: Any) -> Path:
    return _private_dir(Path(settings.data_dir) / "team-shared-cache")


def cache_get(settings: Any, sha: str) -> bytes | None:
    """按内容哈希取；内容和键对不上（旧版本按清单里的旧哈希存进来的）就删掉、当没命中。"""
    path = _cache_dir(settings) / sha
    try:
        data = path.read_bytes()
    except OSError:
        return None
    if hashlib.sha256(data).hexdigest() != sha:
        path.unlink(missing_ok=True)
        return None
    return data


def cache_put(settings: Any, sha: str, data: bytes) -> None:
    if hashlib.sha256(data).hexdigest() != sha:
        return
    path = _cache_dir(settings) / sha
    if path.exists():
        os.utime(path)
        return
    fd, tmp = tempfile.mkstemp(dir=_cache_dir(settings))
    with os.fdopen(fd, "wb") as fh:
        fh.write(data)
    os.replace(tmp, path)


def cache_prune(settings: Any) -> None:
    cutoff = time.time() - CACHE_DAYS * 86400
    for entry in _cache_dir(settings).iterdir():
        try:
            if entry.stat().st_mtime < cutoff:
                entry.unlink()
        except OSError:
            continue


# ---------------------------------------------------------------------------
# 和控制面
# ---------------------------------------------------------------------------


def _q(path: str) -> str:
    return quote(path, safe="")


def remote_files(cp: Any, resource_id: str) -> tuple[dict[str, str], list[str]]:
    """→ ({文件路径: sha}, [空文件夹])"""
    data = cp.get_json(f"/node/v1/project-resources/{resource_id}/manifest")
    files = {f["path"]: f["sha256"] for f in data["files"] if f["kind"] == "file"}
    dirs = [f["path"] for f in data["files"] if f["kind"] == "dir"]
    return files, dirs


def fetch(settings: Any, cp: Any, resource_id: str, path: str, sha: str | None = None) -> tuple[bytes, str]:
    """下载共享文件夹里的一个文件（有缓存先用缓存）。返回 (内容, sha)。"""
    if sha and (data := cache_get(settings, sha)) is not None:
        return data, sha
    data = cp.get_bytes(f"/node/v1/project-resources/{resource_id}/files/content?path={_q(path)}")
    got = hashlib.sha256(data).hexdigest()
    cache_put(settings, got, data)
    return data, got


def _conflict_sha(error: Any) -> str | None:
    """409 冲突 → 共享文件夹里现在的 sha（不存在为空串）；别的错误返回 None。"""
    if getattr(error, "status", 0) == 409 and getattr(error, "code", "") == "team_project_file_conflict":
        return str((getattr(error, "data", None) or {}).get("sha256") or "")
    return None


def is_text(data: bytes) -> bool:
    if len(data) > MERGE_MAX_BYTES or b"\x00" in data[:8192]:
        return False
    try:
        data.decode("utf-8")
    except UnicodeDecodeError:
        return False
    return True


def merge3(mine: bytes, base: bytes, theirs: bytes) -> bytes | None:
    """``git merge-file``：两边改的不是同一处就返回合并结果，有冲突返回 None。"""
    with tempfile.TemporaryDirectory() as tmp:
        names = []
        for name, data in (("mine", mine), ("base", base), ("theirs", theirs)):
            path = os.path.join(tmp, name)
            with open(path, "wb") as fh:
                fh.write(data)
            names.append(path)
        done = subprocess.run(["git", "merge-file", "-p", *names], capture_output=True, timeout=60, check=False)
    return done.stdout if done.returncode == 0 else None


def copy_name(path: str, employee: str, n: int) -> str:
    head, name = posixpath.split(path)
    stem, ext = posixpath.splitext(name)
    if stem.startswith(".") and not ext:
        stem, ext = name, ""
    suffix = f"（{employee or 'digital employee'} 的版本{'' if n == 1 else f' {n}'}）"
    return posixpath.join(head, f"{stem}{suffix}{ext}")


def upload_changes(settings: Any, cp: Any, run_id: str, resource_id: str, employee: str, *,
                   local: dict[str, Any], contents: dict[str, bytes], base: dict[str, str],
                   remote: dict[str, str]) -> tuple[dict[str, Any], dict[str, str]]:
    """把工位相对基线的改动传回。返回 (结果, 新基线)。``base`` 为空 = 没有基线（工位里的都按新增传）。"""
    result: dict[str, Any] = {"ok": True, "applied": 0, "merged": 0, "copies": [], "skipped": []}
    new_base = dict(base)
    url = f"/node/v1/project-resources/{resource_id}/files"

    def put(path: str, data: bytes, expected: str, conflict_of: str = "") -> None:
        cp.put_bytes(f"{url}/content?path={_q(path)}&base={expected}&run_id={_q(run_id)}"
                     + (f"&conflict_of={_q(conflict_of)}" if conflict_of else ""), data)

    def save_copy(path: str, data: bytes) -> None:
        for n in range(1, 50):
            target = copy_name(path, employee, n)
            try:
                put(target, data, "none", conflict_of=path)
            except Exception as error:  # noqa: BLE001
                if _conflict_sha(error) is not None:
                    continue
                raise
            result["copies"].append({"path": path, "copy": target})
            return
        raise SyncError(f"no free name for a copy of {path}")

    for path in sorted(set(local) | set(base)):
        mine = local.get(path)
        was = base.get(path)
        try:
            if mine is None:  # 删了
                if was is None:
                    continue
                if path in remote and remote[path] == was:
                    cp.delete(f"{url}?path={_q(path)}&base={was}&run_id={_q(run_id)}")
                    result["applied"] += 1
                elif path in remote:
                    result["skipped"].append({"path": path, "reason": "changed_by_others"})
                new_base.pop(path, None)
                continue
            if mine["sha"] == was or remote.get(path) == mine["sha"]:
                new_base[path] = mine["sha"]
                continue
            data = contents[path]
            try:
                put(path, data, was or "none")
                result["applied"] += 1
            except Exception as error:  # noqa: BLE001
                current = _conflict_sha(error)
                if current is None:
                    raise
                merged = None
                old = cache_get(settings, was) if was else None
                if current and old is not None and is_text(data) and is_text(old):
                    theirs, current = fetch(settings, cp, resource_id, path, current)
                    if is_text(theirs):
                        merged = merge3(data, old, theirs)
                if merged is not None:
                    put(path, merged, current)
                    result["merged"] += 1
                else:
                    save_copy(path, data)
            new_base[path] = mine["sha"]
        except Exception as error:  # noqa: BLE001 - 一个文件传不上去不挡别的；基线不动，下次运行开始再传
            log.warning("shared folder: %s not synced: %s", path, error)
            result["ok"] = False
            result.setdefault("error", f"{path}: {error}")
            result["skipped"].append({"path": path, "reason": "error"})
    return result, new_base


# ---------------------------------------------------------------------------
# 入口
# ---------------------------------------------------------------------------


def _held(skipped: list[dict[str, Any]]) -> Callable[[str], bool]:
    """这次扫描跳过的路径（太大、读不到、软链、软链目录下的）：既不当成删除，也不拿远端的覆盖。"""
    roots = {s["path"] for s in skipped}
    return lambda path: path in roots or any(path.startswith(r + "/") for r in roots)


def pull(settings: Any, cp: Any, op: Any, payload: dict[str, Any], ws: Path) -> dict[str, Any]:
    """运行开始：传上没传的改动，再把工位变成共享文件夹现在的样子。返回给收尾用的 ``shared`` 信息。"""
    spec = payload.get("workspace") or {}
    resource_id, workspace = str(spec["resource_id"]), str(spec["workspace"])
    employee = str((payload.get("employee") or {}).get("name") or "")
    cache_prune(settings)
    state = load_state(settings, op, workspace, resource_id)
    found = scan(op, ws, (state or {}).get("stat") or {})
    local = found["files"]
    base: dict[str, str] = (state or {}).get("base") or {}
    remote, _ = remote_files(cp, resource_id)
    # 只补传新增和修改；删除不在这里补（工位被回收后重建是空的，不能当成「全删了」）
    pending = [p for p, f in local.items() if base.get(p) != f["sha"] and remote.get(p) != f["sha"]]
    if pending:
        uploaded, _ = upload_changes(settings, cp, str(payload["run_id"]), resource_id, employee,
                                     local={p: local[p] for p in pending}, contents=export(op, ws, pending),
                                     base={p: base[p] for p in pending if p in base}, remote=remote)
        if not uploaded["ok"]:
            # 没传上去的改动只在工位里有：这时再按共享端覆盖 / 删除就丢了，工位和基线都不动，等下一次
            raise SyncError(f"shared folder: local changes could not be uploaded: {uploaded.get('error', '')}")
    remote, dirs = remote_files(cp, resource_id)
    held = _held(found["skipped"])
    to_write = {p: sha for p, sha in remote.items() if (local.get(p) or {}).get("sha") != sha and not held(p)}
    files: dict[str, bytes] = {}
    for p, sha in to_write.items():
        # 拿清单和取内容之间别人改了：写进去的是新内容，基线就记新内容的哈希（fetch 已按真实哈希进缓存）
        files[p], remote[p] = fetch(settings, cp, resource_id, p, sha)
    write(op, ws, files, dirs)
    remove(op, ws, [p for p in local if p not in remote and not held(p)])
    stat = scan(op, ws, local)["files"]
    # 合并要基线内容：没在缓存里的小文件补进去（头一回全量，之后只有新的）
    missing = [p for p, f in stat.items() if f["size"] <= MERGE_MAX_BYTES and not (_cache_dir(settings) / f["sha"]).exists()]
    for p, data in export(op, ws, missing).items():
        cache_put(settings, stat[p]["sha"], data)
    save_state(settings, op, workspace, resource_id, dict(remote), stat)
    return {"resource_id": resource_id, "workspace": workspace}


def push(settings: Any, cp: Any, op: Any, payload: dict[str, Any], ws: Path, shared: dict[str, Any]) -> dict[str, Any]:
    """运行结束：工位相对基线的改动传回共享文件夹。返回上报给控制面的 ``sync``。"""
    resource_id, workspace = shared["resource_id"], shared["workspace"]
    employee = str((payload.get("employee") or {}).get("name") or "")
    state = load_state(settings, op, workspace, resource_id) or {}
    base: dict[str, str] = state.get("base") or {}
    try:
        found = scan(op, ws, state.get("stat") or {})
        local = found["files"]
        remote, _ = remote_files(cp, resource_id)
        changed = [p for p, f in local.items() if base.get(p) != f["sha"] and remote.get(p) != f["sha"]]
        contents = export(op, ws, changed)
        held = _held(found["skipped"])
        kept = {p: sha for p, sha in base.items() if held(p)}
        result, new_base = upload_changes(settings, cp, str(payload["run_id"]), resource_id, employee,
                                          local=local, contents=contents,
                                          base={p: sha for p, sha in base.items() if p not in kept}, remote=remote)
        new_base.update(kept)  # 跳过的文件基线照旧，下次能读到了再按改动算
        result["skipped"] += found["skipped"]
        save_state(settings, op, workspace, resource_id, new_base, local)
        return result
    except Exception as error:  # noqa: BLE001 - 传回失败照样上报结果；基线不动，下次运行开始再传
        log.warning("shared folder push failed: %s", error)
        return {"ok": False, "applied": 0, "merged": 0, "copies": [], "skipped": [], "error": str(error)[:1000]}
