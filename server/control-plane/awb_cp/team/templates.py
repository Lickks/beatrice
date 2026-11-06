"""第 31 项：团队模板（ADR-0026，参照 Paperclip Ready-Made Teams）。

- ``POST /team/v1/spaces/{id}/templates``          owner / admin 选对象发布 → 存快照（``content_json``），第 1 版
- ``POST /team/v1/templates/{id}/versions``        来源团队空间 owner / admin 重新选对象，快照换新、版本加 1
- ``GET  /team/v1/templates?mine=``                 全公司已发布的（任何登录的真人）；``mine=1`` 带上自己发布的已撤回
- ``GET  /team/v1/templates/{id}``                  详情（快照内容、``needs`` 依赖、来源选择）
- ``POST /team/v1/templates/{id}/withdraw``         发布人或来源团队空间 owner / admin
- ``POST /team/v1/templates/{id}/preview``          ``{space_id}`` → 每项建议名、撞名的已有对象、依赖；本空间可接上的对象
- ``POST /team/v1/templates/{id}/install``          ``{space_id, items: {key: create|use|skip}}`` → 一个事务里新建
- ``GET  /team/v1/spaces/{id}/template-installs``   本空间的安装记录，每项现在还在不在
- ``POST /team/v1/template-installs/{id}/undo``     撤销：没被用起来的删掉，用起来的留下并写明原因

快照按白名单抄字段，对象之间用模板内 key（``e1`` / ``s1`` / ``q1`` / ``p1`` / ``a1`` / ``g1`` / ``w1``）互相引用。
绝不进模板：环境变量值（只留键名）、MCP 配置、自定义启动参数、GitLab 令牌 / VCS 连接、SSH 主机、项目资源、记忆、
Access 指定成员名单、真人（小队真人成员、项目真人负责人、工作流真人处理人、自动化订阅者）、Webhook 触发器与密钥。

实时：``template:published|updated|withdrawn`` 发到来源团队空间；``template:installed|install_undone`` 发到目标团队
空间，安装、撤销另照各对象既有的 ``*:created`` / ``*:deleted``。数字员工的 ``template_*`` 工具在文件末尾注册。
"""

from __future__ import annotations

from typing import Any

from fastapi import APIRouter, Body, Depends, Query
from sqlalchemy import func, or_, select, update
from sqlalchemy.orm import Session

from awb_cp import models as cm
from awb_cp.team import employees, models as tm, projects, skills, squads, workflows
from awb_cp.team.core import (
    ACTOR_EMPLOYEE,
    ACTOR_MEMBER,
    ACTOR_SQUAD,
    ROLE_ADMIN,
    ROLE_OWNER,
    RunIdentity,
    TeamConflict,
    TeamContext,
    TeamError,
    TeamForbidden,
    TeamNotFound,
    display_name,
    iso,
    member_role,
    new_id,
    ok,
    publish,
    require_admin,
    require_member,
    user_dependency,
)
from awb_cp.team.statuses import BUILTIN_CATEGORY

#: 快照里的对象种类（顺序即安装顺序：被引用的先建）
KINDS = ("skills", "employees", "squads", "projects", "autopilots", "goals")
PREFIX = {"employees": "e", "skills": "s", "squads": "q", "projects": "p", "autopilots": "a", "goals": "g",
          "workflows": "w"}
#: kind → (表, 主键列, 名称列)
MODEL = {
    "employees": (tm.TeamEmployee, "user_id", "name"),
    "skills": (tm.TeamSkill, "id", "name"),
    "squads": (tm.TeamSquad, "id", "name"),
    "projects": (tm.TeamProject, "id", "title"),
    "autopilots": (tm.TeamAutopilot, "id", "title"),
    "goals": (tm.TeamGoal, "id", "title"),
}
#: 能「用本空间已有的」接上的种类；自动化、目标只能新建或不装
USABLE = ("skills", "employees", "squads", "projects")
MAX_NAME = 128
INSTALL_PAUSE_REASON = "template_install"


def _singular(kind: str) -> str:
    return kind[:-1]


def _text(raw: Any, field: str, limit: int | None = None, *, required: bool = False) -> str:
    if raw is None:
        raw = ""
    if not isinstance(raw, str):
        raise TeamError(f"{field} must be a string", "template_invalid")
    value = raw.strip()
    if required and not value:
        raise TeamError(f"{field} is required", "template_invalid")
    if limit is not None and len(value) > limit:
        raise TeamError(f"{field} must be {limit} characters or fewer", "template_invalid")
    return value


def _ids(raw: Any, field: str) -> list[str]:
    if raw is None:
        return []
    if not isinstance(raw, list) or not all(isinstance(x, str) for x in raw):
        raise TeamError(f"{field} must be a list of ids", "template_invalid")
    return list(dict.fromkeys(raw))


# ---------------------------------------------------------------------------
# 发布：快照
# ---------------------------------------------------------------------------


def build_snapshot(session: Session, space_id: str, body: dict[str, Any]) -> dict[str, Any]:
    """按选中的 id 抄白名单字段。引用了没选进来的对象：可有可无的（Skill 挂载、项目负责人、工作流处理人、
    自动化的项目、上级目标）直接不带；缺了就装不起来的（小队 leader / 成员、自动化执行方、目标负责人）报
    ``template_incomplete``，``data.missing`` 列出缺哪个、被谁引用。"""
    rows: dict[str, list[Any]] = {}
    for kind in KINDS:
        field = f"{_singular(kind)}_ids"
        ids = _ids(body.get(field), field)
        model, pk, _ = MODEL[kind]
        found = {getattr(r, pk): r for r in session.scalars(
            select(model).where(getattr(model, pk).in_(ids), model.space_id == space_id))} if ids else {}
        if missing := [i for i in ids if i not in found]:
            raise TeamError(f"{field}: {missing[0]} is not in this team space", "template_invalid")
        rows[kind] = [found[i] for i in ids]
    rows["goals"] = _parents_first(rows["goals"])
    keys = {(kind, getattr(r, MODEL[kind][1])): f"{PREFIX[kind]}{n}"
            for kind in KINDS for n, r in enumerate(rows[kind], 1)}
    missing: list[dict[str, Any]] = []

    def name_of(kind: str, obj_id: str) -> str:
        model, pk, attr = MODEL[kind]
        row = session.get(model, obj_id)
        return getattr(row, attr) if row is not None else obj_id

    def ref(kind: str, obj_id: str | None, by_kind: str, by_row: Any, *, required: bool) -> str | None:
        if not obj_id:
            return None
        key = keys.get((kind, obj_id))
        if key is None and required:
            pk, attr = MODEL[by_kind][1], MODEL[by_kind][2]
            missing.append({"kind": _singular(kind), "id": obj_id, "name": name_of(kind, obj_id),
                            "required_by": {"kind": _singular(by_kind), "id": getattr(by_row, pk),
                                            "name": getattr(by_row, attr)}})
        return key

    def owner_ref(a_type: str, a_id: str, by_kind: str, by_row: Any) -> dict[str, Any]:
        kind = "squads" if a_type == ACTOR_SQUAD else "employees"
        return {"type": a_type, "key": ref(kind, a_id, by_kind, by_row, required=True)}

    content: dict[str, Any] = {kind: [] for kind in (*KINDS, "workflows")}
    for s in rows["skills"]:
        files = session.scalars(select(tm.TeamSkillFile).where(tm.TeamSkillFile.skill_id == s.id)
                                .order_by(tm.TeamSkillFile.path))
        content["skills"].append({"key": keys[("skills", s.id)], "name": s.name, "description": s.description,
                                  "content": s.content, "files": [{"path": f.path, "content": f.content} for f in files]})
    for e in rows["employees"]:
        mounted = session.scalars(select(tm.TeamEmployeeSkill.skill_id).where(
            tm.TeamEmployeeSkill.employee_id == e.user_id, tm.TeamEmployeeSkill.enabled.is_(True)))
        content["employees"].append({
            "key": keys[("employees", e.user_id)], "name": e.name, "avatar": e.avatar, "description": e.description,
            "instructions": e.instructions, "starters": list(e.starters_json or []), "engine": e.engine,
            "effort": e.effort, "max_concurrent": int(e.max_concurrent), "access": e.access,
            "memory_enabled": bool(e.memory_enabled),
            "ssh_enabled": bool(e.ssh_enabled), "docs_enabled": bool(e.docs_enabled),
            "skill_keys": [k for sid in mounted if (k := keys.get(("skills", sid)))],
            "env_keys": sorted(e.custom_env_json or {}),
        })
    for q in rows["squads"]:
        members = session.scalars(select(tm.TeamSquadMember).where(
            tm.TeamSquadMember.squad_id == q.id, tm.TeamSquadMember.member_type == ACTOR_EMPLOYEE,
            tm.TeamSquadMember.member_id != q.leader_id).order_by(tm.TeamSquadMember.created_at))
        content["squads"].append({
            "key": keys[("squads", q.id)], "name": q.name, "description": q.description,
            "instructions": q.instructions, "avatar": q.avatar,
            "leader_key": ref("employees", q.leader_id, "squads", q, required=True),
            "members": [{"employee_key": ref("employees", m.member_id, "squads", q, required=True), "role": m.role}
                        for m in members],
        })
    workflow_keys: dict[str, str] = {}
    for p in rows["projects"]:
        wf = session.get(tm.TeamWorkflow, p.workflow_id) if p.workflow_id else None
        wf_key = None
        if wf is not None and wf.space_id == space_id and not wf.is_default:
            if wf.id not in workflow_keys:
                workflow_keys[wf.id] = f"{PREFIX['workflows']}{len(workflow_keys) + 1}"
                content["workflows"].append(_workflow_snapshot(session, wf, workflow_keys[wf.id], keys))
            wf_key = workflow_keys[wf.id]
        content["projects"].append({
            "key": keys[("projects", p.id)], "title": p.title, "description": p.description, "icon": p.icon,
            "priority": p.priority,
            "lead_key": (ref("employees", p.lead_id, "projects", p, required=False)
                         if p.lead_type == ACTOR_EMPLOYEE else None),
            "workflow_key": wf_key,
        })
    for a in rows["autopilots"]:
        triggers = session.scalars(select(tm.TeamAutopilotTrigger).where(
            tm.TeamAutopilotTrigger.autopilot_id == a.id, tm.TeamAutopilotTrigger.kind == "schedule")
            .order_by(tm.TeamAutopilotTrigger.created_at))
        content["autopilots"].append({
            "key": keys[("autopilots", a.id)], "title": a.title, "description": a.description,
            "assignee": owner_ref(a.assignee_type, a.assignee_id, "autopilots", a),
            "execution_mode": a.execution_mode, "issue_title_template": a.issue_title_template,
            "project_key": ref("projects", a.project_id, "autopilots", a, required=False),
            "triggers": [{"label": t.label, "cron_expression": t.cron_expression, "timezone": t.timezone,
                          "enabled": bool(t.enabled)} for t in triggers],
        })
    for g in rows["goals"]:
        krs = session.scalars(select(tm.TeamGoalKeyResult).where(tm.TeamGoalKeyResult.goal_id == g.id)
                              .order_by(tm.TeamGoalKeyResult.position, tm.TeamGoalKeyResult.created_at))
        content["goals"].append({
            "key": keys[("goals", g.id)], "title": g.title, "description": g.description,
            "owner": owner_ref(g.owner_type, g.owner_id, "goals", g),
            "parent_key": ref("goals", g.parent_id, "goals", g, required=False),
            "review_interval_seconds": g.review_interval_seconds, "stall_threshold": int(g.stall_threshold),
            "require_plan_confirm": bool(g.require_plan_confirm),
            "key_results": [{"name": k.name, "comparator": k.comparator, "target_value": k.target_value,
                             "start_value": k.start_value, "unit": k.unit} for k in krs],
            # 委托单：SSH 主机名单是员工自己的主机，不进模板
            "contract": {"scope": g.scope or "", "constraints": g.constraints or "", "stop_when": g.stop_when or "",
                         "protected_paths": list(g.protected_paths_json or []), "token_budget": g.token_budget,
                         "fail_limit": g.fail_limit, "require_merge_approval": g.require_merge_approval is not False,
                         "scope_project_keys": [k for k in (ref("projects", pid, "goals", g, required=True)
                                                            for pid in g.scope_project_ids_json or []) if k]},
            "checks": [{"kind": c.kind, "name": c.name, "command": c.command or "",
                        "timeout_seconds": int(c.timeout_seconds or 600),
                        "project_key": ref("projects", c.project_id, "goals", g, required=c.kind == "command")}
                       for c in session.scalars(select(tm.TeamGoalCheck).where(tm.TeamGoalCheck.goal_id == g.id)
                                                .order_by(tm.TeamGoalCheck.position))],
        })
    if missing:
        names = "; ".join(f"{m['kind']} {m['name']!r} (needed by {m['required_by']['kind']} "
                          f"{m['required_by']['name']!r})" for m in missing)
        raise TeamError(f"add these to the template too: {names}", "template_incomplete", data={"missing": missing})
    return content


def _parents_first(goals: list[tm.TeamGoal]) -> list[tm.TeamGoal]:
    """上级目标排在子目标前面，安装时按顺序建就能接上 parent。"""
    by_id = {g.id: g for g in goals}

    def depth(g: tm.TeamGoal) -> int:
        d, parent = 0, g.parent_id
        while parent in by_id and d < len(by_id):
            d, parent = d + 1, by_id[parent].parent_id
        return d

    return sorted(goals, key=depth)


def _workflow_snapshot(session: Session, wf: tm.TeamWorkflow, key: str, keys: dict[tuple[str, str], str]) -> dict:
    catalog = workflows.status_map(session, wf.space_id)
    steps = []
    for step in workflows.flow_of(wf).steps:
        handler = step["handler"]
        h_key = keys.get(("employees", handler.get("id", ""))) if handler["type"] == ACTOR_EMPLOYEE else None
        out: dict[str, Any] = {
            "status_key": step["status_key"],
            # 真人处理人、没选进模板的数字员工都退成「无人接手」
            "handler": ({"type": ACTOR_EMPLOYEE, "employee_key": h_key} if h_key
                        else {"type": "project_lead"} if handler["type"] == "project_lead" else {"type": "none"}),
            "instructions": step.get("instructions", ""),
        }
        status = catalog.get(step["status_key"])
        if step["status_key"] not in BUILTIN_CATEGORY and status is not None:
            out["status"] = {"name": status.name, "category": status.category, "color": status.color}
        for ref_key in ("next_status_key", "back_status_key"):
            if step.get(ref_key):
                out[ref_key] = step[ref_key]
        steps.append(out)
    return {"key": key, "name": wf.name, "description": wf.description, "steps": steps}


def _summary(content: dict[str, Any]) -> dict[str, int]:
    return {kind: len(content.get(kind) or []) for kind in KINDS}


# ---------------------------------------------------------------------------
# 视图、权限
# ---------------------------------------------------------------------------


def template_view(session: Session, row: tm.TeamTemplate, *, detail: bool = False) -> dict[str, Any]:
    space = session.get(tm.TeamSpace, row.source_space_id)
    view = {
        "id": row.id, "name": row.name, "description": row.description,
        "source_space_id": row.source_space_id, "source_space_name": space.name if space else "",
        "published_by": row.published_by, "published_by_name": display_name(session, row.published_by),
        "status": row.status, "summary": dict(row.summary_json or {}), "install_count": int(row.install_count),
        "version": int(row.version),
        "withdrawn_at": row.withdrawn_at, "withdrawn_by": row.withdrawn_by,
        "created_at": row.created_at, "updated_at": row.updated_at,
    }
    if detail:
        view["content"] = row.content_json
        view["needs"] = needs_of(row.content_json or {})
        # 发布时选的对象，来源团队空间里「发布新版本」预先勾上；存量模板没有
        view["source_ids"] = row.source_ids_json or {}
    return view


def _can_withdraw(session: Session, row: tm.TeamTemplate, user_id: str) -> bool:
    return row.published_by == user_id or member_role(session, row.source_space_id, user_id) in (ROLE_OWNER, ROLE_ADMIN)


def _load(session: Session, template_id: str, user_id: str) -> tm.TeamTemplate:
    """已撤回的从库里消失：只有发布人和来源团队空间 owner / admin 还看得见。"""
    row = session.get(tm.TeamTemplate, template_id)
    if row is None or (row.status != "published" and not _can_withdraw(session, row, user_id)):
        raise TeamNotFound("template not found", "template_not_found")
    return row


def _published(session: Session, template_id: str, user_id: str) -> tm.TeamTemplate:
    row = _load(session, template_id, user_id)
    if row.status != "published":
        raise TeamNotFound("template not found", "template_not_found")
    return row


# ---------------------------------------------------------------------------
# 预览与安装
# ---------------------------------------------------------------------------


def _name_field(kind: str) -> str:
    return MODEL[kind][2]


def _taken(session: Session, space_id: str, kind: str) -> set[str]:
    model, _, attr = MODEL[kind]
    q = select(getattr(model, attr)).where(model.space_id == space_id)
    if kind == "employees":
        q = q.where(model.deleted_at.is_(None))  # 删掉的员工把名字让出来（已归档的照旧占着）
    elif kind == "squads":
        q = q.where(model.archived_at.is_(None))
    elif kind == "autopilots":
        q = q.where(model.status != "archived")
    return set(session.scalars(q))


def _existing(session: Session, space_id: str, kind: str) -> list[dict[str, str]]:
    """目标空间里能被「用已有的」接上的对象：没归档、没删的。"""
    model, pk, attr = MODEL[kind]
    q = select(getattr(model, pk), getattr(model, attr)).where(model.space_id == space_id)
    if kind == "employees":
        q = q.where(model.deleted_at.is_(None), model.archived_at.is_(None))
    elif kind == "squads":
        q = q.where(model.archived_at.is_(None))
    return [{"id": i, "name": n} for i, n in session.execute(q.order_by(getattr(model, attr)))]


def needs_of(content: dict[str, Any]) -> dict[str, list[str]]:
    """缺了就装不起来的引用：模板内 key → 它要的 key。小队的 leader、自动化的执行方、目标的负责人、目标委托单里的
    项目和命令检查跑在哪个项目。可有可无的（Skill 挂载、小队成员、项目负责人、自动化的项目、上级目标）不算。"""
    out: dict[str, list[str]] = {}

    def put(key: str, refs: list[Any]) -> None:
        out[key] = list(dict.fromkeys(r for r in refs if r))

    for q in content.get("squads") or []:
        put(q["key"], [q.get("leader_key")])
    for a in content.get("autopilots") or []:
        put(a["key"], [(a.get("assignee") or {}).get("key")])
    for g in content.get("goals") or []:
        contract = g.get("contract") or {}
        put(g["key"], [(g.get("owner") or {}).get("key"), *(contract.get("scope_project_keys") or []),
                       *(c.get("project_key") for c in g.get("checks") or [] if c.get("kind") == "command")])
    return out


def plan(session: Session, space_id: str, content: dict[str, Any]) -> list[dict[str, Any]]:
    """每个对象在目标团队空间里的建议名：同空间同名（含本模板里先分到的名字）给「名称 (2)」。"""
    items = []
    for kind in KINDS:
        taken = _taken(session, space_id, kind)
        for obj in content.get(kind) or []:
            name = obj[_name_field(kind)]
            new, n = name, 2
            while new in taken:
                new, n = f"{name} ({n})", n + 1
            taken.add(new)
            items.append({"kind": _singular(kind), "key": obj["key"], "name": name, "new_name": new,
                          "conflict": new != name})
    return items


def preview(session: Session, space_id: str, row: tm.TeamTemplate) -> dict[str, Any]:
    """安装前看一眼：每项的建议名、撞名时同名的已有对象（``existing_id``，可以直接接上）、它离不开哪些项（``needs``），
    数字员工还带模板里的引擎和要填的环境变量名；``existing`` 是本空间里能接上的已有对象。"""
    content = row.content_json or {}
    existing = {kind: _existing(session, space_id, kind) for kind in USABLE}
    by_name = {kind: {o["name"]: o["id"] for o in objs} for kind, objs in existing.items()}
    needs = needs_of(content)
    employees_by_key = {e["key"]: e for e in content.get("employees") or []}
    items = []
    for item in plan(session, space_id, content):
        kind = f"{item['kind']}s"
        item["needs"] = needs.get(item["key"], [])
        item["existing_id"] = by_name[kind].get(item["name"]) if kind in USABLE and item["conflict"] else None
        if e := employees_by_key.get(item["key"]):
            item["engine"], item["env_keys"] = e.get("engine") or "", list(e.get("env_keys") or [])
        items.append(item)
    return {"version": int(row.version), "items": items,
            "existing": {_singular(kind): objs for kind, objs in existing.items()}}


_CHOICE_FIELDS = {
    "create": {"action", "name", "engine", "model", "effort", "env"},
    "use": {"action", "id"},
    "skip": {"action"},
}


def _choices(session: Session, space_id: str, content: dict[str, Any], raw: Any) -> dict[str, dict[str, Any]]:
    """校验安装请求的 ``items``：模板里每一项都要给，``create`` 带最后的名字（员工另带引擎、模型、思考强度、环境变量值），
    ``use`` 带本空间里已有对象的 id，``skip`` 不装。装的项离不开的项被 skip 了报 ``template_dependency_skipped``。"""
    if not isinstance(raw, dict):
        raise TeamError("items must be an object of {key: {action, ...}}", "template_invalid")
    objs = {obj["key"]: (kind, obj) for kind in KINDS for obj in content.get(kind) or []}
    if unknown := sorted(set(raw) - set(objs)):
        raise TeamError(f"items.{unknown[0]} is not in this template", "template_invalid")
    if missing := [k for k in objs if k not in raw]:
        raise TeamError(f"items.{missing[0]} is required: create, use or skip it", "template_invalid")
    usable = {kind: {o["id"] for o in _existing(session, space_id, kind)} for kind in USABLE}
    taken = {kind: _taken(session, space_id, kind) for kind in KINDS}
    out: dict[str, dict[str, Any]] = {}
    for key, (kind, obj) in objs.items():
        field = f"items.{key}"
        choice = raw[key]
        action = choice.get("action") if isinstance(choice, dict) else None
        if action not in _CHOICE_FIELDS:
            raise TeamError(f"{field}.action must be create, use or skip", "template_invalid")
        if extra := sorted(set(choice) - _CHOICE_FIELDS[action]):
            raise TeamError(f"{field}.{extra[0]} is not allowed with action {action}", "template_invalid")
        if action == "use":
            if kind not in USABLE:
                raise TeamError(f"{field}: a {_singular(kind)} can only be created or skipped", "template_invalid")
            obj_id = _text(choice.get("id"), f"{field}.id", required=True)
            if obj_id not in usable[kind]:
                raise TeamError(f"{field}.id: {obj_id} is not a {_singular(kind)} in this team space",
                                "template_invalid")
            out[key] = {"action": "use", "id": obj_id}
        elif action == "skip":
            out[key] = {"action": "skip"}
        else:
            name = _text(choice.get("name"), f"{field}.name", MAX_NAME, required=True)
            if name in taken[kind]:
                raise TeamConflict(f"{_singular(kind)} name {name!r} is already taken in this team space",
                                   "template_name_taken", data={"key": key, "name": name})
            taken[kind].add(name)
            made: dict[str, Any] = {"action": "create", "name": name}
            if kind == "employees":
                env = employees._env(choice.get("env"))
                allowed = list(obj.get("env_keys") or [])
                if stray := sorted(set(env) - set(allowed)):
                    raise TeamError(f"{field}.env.{stray[0]} is not an environment variable of this employee",
                                    "template_invalid")
                made.update(engine=employees._engine(choice.get("engine")),
                            model=employees._text(choice.get("model"), f"{field}.model", 256, required=True),
                            effort=employees._text(choice.get("effort"), f"{field}.effort", 32),
                            env={k: env.get(k, "") for k in allowed})
            elif set(choice) - {"action", "name"}:
                raise TeamError(f"{field}: only a digital employee takes engine / model / effort / env",
                                "template_invalid")
            out[key] = made
    for key, needs in needs_of(content).items():
        if out[key]["action"] == "skip":
            continue
        if skipped := [n for n in needs if n in out and out[n]["action"] == "skip"]:
            raise TeamError(f"{key} needs {', '.join(skipped)}: install it, use an existing one, or skip {key} too",
                            "template_dependency_skipped", data={"key": key, "needs": skipped})
    if not any(c["action"] == "create" for c in out.values()):
        raise TeamError("nothing to install: every item is skipped or uses an existing one",
                        "template_nothing_to_install")
    return out


def install(ctx: TeamContext, session: Session, tpl: tm.TeamTemplate, *, space_id: str, user_id: str,
            items: Any) -> dict[str, Any]:
    """一个事务里按 ``items`` 新建；任何一步失败整笔回滚。所有者 / 创建者 / 提出人都是安装人。
    「用已有的」直接接上本空间的对象，不改它；可有可无的引用指向不装的项时不带。"""
    content = tpl.content_json or {}
    choices = _choices(session, space_id, content, items)
    ids: dict[str, str] = {k: c["id"] for k, c in choices.items() if c["action"] == "use"}
    created: dict[str, list[dict[str, Any]]] = {kind: [] for kind in KINDS}
    made_workflows: dict[str, str] = {}

    def todo(kind: str) -> list[tuple[dict[str, Any], dict[str, Any]]]:
        return [(obj, choices[obj["key"]]) for obj in content.get(kind) or []
                if choices[obj["key"]]["action"] == "create"]

    def done(kind: str, key: str, obj_id: str, **extra: Any) -> None:
        ids[key] = obj_id
        created[kind].append({"key": key, "id": obj_id, "name": choices[key]["name"], **extra})

    for s, c in todo("skills"):
        # 第 29 项的版本在 create_skill 里写（REST 新建同一入口）
        row = skills.create_skill(session, space_id=space_id, creator_id=user_id, name=c["name"],
                                  description=s["description"], content=s["content"],
                                  files={f["path"]: f["content"] for f in s.get("files") or []})
        done("skills", s["key"], row.id)

    for e, c in todo("employees"):
        fields = {
            "name": c["name"], "avatar": e["avatar"], "description": e["description"],
            "instructions": e["instructions"], "starters_json": list(e.get("starters") or []), "engine": c["engine"],
            "model": c["model"], "effort": c["effort"],
            "access": e["access"], "access_members_json": [], "memory_enabled": bool(e.get("memory_enabled", True)),
            # 老模板内容没有这两项，按产品默认（开）装
            "ssh_enabled": bool(e.get("ssh_enabled", True)), "docs_enabled": bool(e.get("docs_enabled", True)),
            "max_concurrent": int(e["max_concurrent"]), "custom_env_json": c["env"], "mcp_config_json": {},
        }
        row = employees._create(ctx, session, space_id=space_id, owner_id=user_id, fields=fields,
                                skill_ids=list(dict.fromkeys(ids[k] for k in e.get("skill_keys") or [] if k in ids)))
        done("employees", e["key"], row.user_id, username=session.get(cm.User, row.user_id).username)

    for q, c in todo("squads"):
        view = squads.create_squad(session, space_id, user_id, {
            "name": c["name"], "description": q["description"], "instructions": q["instructions"],
            "avatar": q["avatar"], "leader_id": ids[q["leader_key"]]})
        squad = session.get(tm.TeamSquad, view["id"])
        seen = {squad.leader_id}
        for m in q.get("members") or []:
            member_id = ids.get(m.get("employee_key") or "")
            if member_id and member_id not in seen:
                seen.add(member_id)
                squads.add_member(session, squad, user_id, ACTOR_EMPLOYEE, member_id, m["role"])
        done("squads", q["key"], squad.id)

    workflows_by_key = {w["key"]: w for w in content.get("workflows") or []}
    for p, c in todo("projects"):
        lead = ids.get(p.get("lead_key") or "")
        row = projects.create_project(session, ctx, space_id=space_id, actor_type=ACTOR_MEMBER, actor_id=user_id,
                                      fields={"title": c["name"], "description": p["description"],
                                              "icon": p["icon"], "priority": p["priority"],
                                              "lead_type": ACTOR_EMPLOYEE if lead else None, "lead_id": lead})
        if (wf_key := p.get("workflow_key")) in workflows_by_key:
            if wf_key not in made_workflows:
                made_workflows[wf_key] = _install_workflow(session, space_id, user_id, workflows_by_key[wf_key], ids)
            row.workflow_id = made_workflows[wf_key]
            publish(session, "project:updated", {"project": projects.project_view(session, row)},
                    space_id=space_id, actor_type=ACTOR_MEMBER, actor_id=user_id)
        done("projects", p["key"], row.id)

    autopilots = ctx.services["autopilots"]
    for a, c in todo("autopilots"):
        view = autopilots.create(session, space_id, user_id, {
            "title": c["name"], "description": a["description"], "execution_mode": a["execution_mode"],
            "issue_title_template": a["issue_title_template"], "assignee_type": a["assignee"]["type"],
            "assignee_id": ids[a["assignee"]["key"]], "project_id": ids.get(a.get("project_key") or ""),
            "triggers": [{"kind": "schedule", **t} for t in a.get("triggers") or []]})
        ap = session.get(tm.TeamAutopilot, view["id"])
        # 装完先暂停，安装人看过 Runbook、执行方再手动启用
        ap.status, ap.pause_reason = "paused", INSTALL_PAUSE_REASON
        done("autopilots", a["key"], ap.id)

    for g, c in todo("goals"):
        done("goals", g["key"], _install_goal(ctx, session, space_id, user_id, g, c["name"], ids).id)

    session.execute(update(tm.TeamTemplate).where(tm.TeamTemplate.id == tpl.id)
                    .values(install_count=tm.TeamTemplate.install_count + 1))
    record = tm.TeamTemplateInstall(
        id=new_id("ttpi"), template_id=tpl.id, space_id=space_id, installed_by=user_id,
        template_version=int(tpl.version), status="installed",
        created_json={**{kind: {c["key"]: c["id"] for c in created[kind]} for kind in KINDS},
                      "workflows": made_workflows},
        created_at=iso())
    session.add(record)
    session.flush()
    publish(session, "template:installed", {"install_id": record.id, "template_id": tpl.id}, space_id=space_id,
            actor_type=ACTOR_MEMBER, actor_id=user_id)
    return {"install_id": record.id, "created": created}


# ---------------------------------------------------------------------------
# 安装记录与撤销
# ---------------------------------------------------------------------------


def _live(session: Session, kind: str, obj_id: str) -> tuple[str, bool]:
    """(现在的名字, 还在不在)：员工删了 / 归档了、小队归档了、自动化归档了都算不在。"""
    model, _, attr = MODEL[kind]
    row = session.get(model, obj_id)
    if row is None:
        return "", False
    gone = ((kind == "employees" and (row.deleted_at or row.archived_at))
            or (kind == "squads" and row.archived_at) or (kind == "autopilots" and row.status == "archived"))
    return getattr(row, attr), not gone


def install_view(session: Session, rec: tm.TeamTemplateInstall) -> dict[str, Any]:
    tpl = session.get(tm.TeamTemplate, rec.template_id)
    content = (tpl.content_json if tpl else None) or {}
    names = {obj["key"]: obj[_name_field(kind)] for kind in KINDS for obj in content.get(kind) or []}
    made = rec.created_json or {}
    items = []
    for kind in KINDS:
        for key, obj_id in (made.get(kind) or {}).items():
            name, present = _live(session, kind, obj_id)
            items.append({"kind": _singular(kind), "key": key, "id": obj_id, "name": name or names.get(key, ""),
                          "present": present})
    return {
        "id": rec.id, "template_id": rec.template_id, "template_name": tpl.name if tpl else "",
        "template_version": int(rec.template_version),
        # 模板还在库里时它现在的版本：比装的新就是「有新版本」
        "latest_version": int(tpl.version) if tpl is not None and tpl.status == "published" else None,
        "installed_by": rec.installed_by, "installed_by_name": display_name(session, rec.installed_by),
        "created_at": rec.created_at, "status": rec.status, "undone_at": rec.undone_at, "undone_by": rec.undone_by,
        "items": items,
    }


def _count(session: Session, model: Any, *conds: Any) -> int:
    return int(session.scalar(select(func.count()).select_from(model).where(*conds)) or 0)


def undo(ctx: TeamContext, session: Session, rec: tm.TeamTemplateInstall, user_id: str
         ) -> tuple[list[dict[str, Any]], list[dict[str, Any]], list[str]]:
    """撤销一次安装：这次新建、之后没被用起来的东西删掉（自动化归档），用起来了的留下并写明原因。
    返回 (删掉的, 留下的, 要在提交后删的数字员工)：删员工要先让节点清工位，不能在这个事务里做。"""
    from awb_cp.team import goals as goals_mod

    made = rec.created_json or {}
    removed: list[dict[str, Any]] = []
    kept: list[dict[str, Any]] = []

    def rows(kind: str) -> list[tuple[str, Any]]:
        model = MODEL[kind][0]
        return [(k, r) for k, i in (made.get(kind) or {}).items() if (r := session.get(model, i)) is not None]

    def note(bucket: list, kind: str, row: Any, reason: str | None = None) -> None:
        item = {"kind": _singular(kind), "id": getattr(row, MODEL[kind][1]), "name": getattr(row, MODEL[kind][2])}
        bucket.append({**item, "reason": reason} if reason else item)

    for _k, g in rows("goals"):
        if g.status != "planning" or _count(session, tm.TeamIssue, tm.TeamIssue.goal_id == g.id) \
                or _count(session, tm.TeamRun, tm.TeamRun.goal_id == g.id):
            note(kept, "goals", g, "started")
            continue
        note(removed, "goals", g)
        goals_mod.delete_goal(session, ctx, g, actor_type=ACTOR_MEMBER, actor_id=user_id)

    autopilot_svc = ctx.services["autopilots"]
    for _k, a in rows("autopilots"):
        if a.status == "archived":
            continue
        if _count(session, tm.TeamAutopilotRun, tm.TeamAutopilotRun.autopilot_id == a.id):
            note(kept, "autopilots", a, "has_runs")
            continue
        note(removed, "autopilots", a)
        autopilot_svc.archive(session, a, user_id)

    for _k, p in rows("projects"):
        if _count(session, tm.TeamIssue, tm.TeamIssue.project_id == p.id):
            note(kept, "projects", p, "has_issues")
            continue
        note(removed, "projects", p)
        projects.delete_project(session, ctx, p.id, actor_type=ACTOR_MEMBER, actor_id=user_id)

    for wf_id in (made.get("workflows") or {}).values():
        wf = session.get(tm.TeamWorkflow, wf_id)
        if wf is not None and not _count(session, tm.TeamProject, tm.TeamProject.workflow_id == wf_id):
            session.delete(wf)
            workflows._workflow_changed(session, rec.space_id, user_id, "deleted")

    def busy(actor_type: str, actor_id: str) -> str | None:
        """还有人在用：有任务、没归档的自动化、目标。"""
        if _count(session, tm.TeamIssue, tm.TeamIssue.assignee_type == actor_type, tm.TeamIssue.assignee_id == actor_id):
            return "has_issues"
        if _count(session, tm.TeamAutopilot, tm.TeamAutopilot.assignee_type == actor_type,
                  tm.TeamAutopilot.assignee_id == actor_id, tm.TeamAutopilot.status != "archived") \
                or _count(session, tm.TeamGoal, tm.TeamGoal.owner_type == actor_type, tm.TeamGoal.owner_id == actor_id):
            return "in_use"
        return None

    for _k, q in rows("squads"):
        if q.archived_at:
            continue
        if reason := busy(ACTOR_SQUAD, q.id):
            note(kept, "squads", q, reason)
            continue
        note(removed, "squads", q)
        squads.delete_squad(session, ctx, q, user_id)

    doomed: list[str] = []
    for _k, e in rows("employees"):
        if e.deleted_at:
            continue
        reason = ("has_runs" if _count(session, tm.TeamRun, tm.TeamRun.employee_id == e.user_id) else
                  busy(ACTOR_EMPLOYEE, e.user_id) or
                  ("leads_squad" if _count(session, tm.TeamSquad, tm.TeamSquad.leader_id == e.user_id,
                                           tm.TeamSquad.archived_at.is_(None)) else None))
        if reason:
            note(kept, "employees", e, reason)
        else:
            doomed.append(e.user_id)

    for _k, s in rows("skills"):
        users = set(session.scalars(select(tm.TeamEmployeeSkill.employee_id).where(
            tm.TeamEmployeeSkill.skill_id == s.id)))
        live_users = {u for u in users - set(doomed)
                      if (emp := session.get(tm.TeamEmployee, u)) is not None and not emp.deleted_at}
        if live_users:
            note(kept, "skills", s, "in_use")
            continue
        note(removed, "skills", s)
        skills.delete_skill(session, s, actor_type=ACTOR_MEMBER, actor_id=user_id)

    return removed, kept, doomed


def _install_workflow(session: Session, space_id: str, user_id: str, w: dict[str, Any], ids: dict[str, str]) -> str:
    """自定义状态按名称复用目标空间已有的，没有就建；同名工作流加「 (2)」。"""
    workflows.ensure_default(session, space_id)  # 先存 Default，这次新建的状态不进它（同 create_workflow）
    inputs = []
    for step in w["steps"]:
        handler = step["handler"]
        if handler["type"] == ACTOR_EMPLOYEE and handler.get("employee_key") in ids:
            handler = {"type": ACTOR_EMPLOYEE, "id": ids[handler["employee_key"]]}
        elif handler["type"] == ACTOR_EMPLOYEE:
            handler = {"type": "none"}
        raw = {"handler": handler, "instructions": step.get("instructions", "")}
        raw.update({"new_status": step["status"]} if step.get("status") else {"status_key": step["status_key"]})
        inputs.append(raw)
    steps, created_status = workflows._resolve_inputs(session, space_id, inputs, allow_create=True)
    key_map = {src["status_key"]: dst["status_key"] for src, dst in zip(w["steps"], steps)}
    for src, dst in zip(w["steps"], steps):
        for ref_key in ("next_status_key", "back_status_key"):
            if src.get(ref_key) in key_map:
                dst[ref_key] = key_map[src[ref_key]]
    steps = workflows.arrange(steps)
    name, n = w["name"], 2
    while workflows._name_taken(session, space_id, name):
        name, n = f"{w['name']} ({n})", n + 1
    workflows.validate(name, w.get("description", ""), steps, False, workflows.status_map(session, space_id))
    now = iso()
    row = tm.TeamWorkflow(id=new_id("twf"), space_id=space_id, name=name, description=w.get("description", ""),
                          initial_status_key=workflows.START_STATUS, steps_json=workflows.encode_steps(steps),
                          is_default=False, created_at=now, updated_at=now)
    session.add(row)
    session.flush()
    if created_status:
        workflows._status_changed(session, space_id, user_id, "created")
    workflows._workflow_changed(session, space_id, user_id, "created")
    return row.id


def _install_goal(ctx: TeamContext, session: Session, space_id: str, user_id: str, g: dict[str, Any], title: str,
                  ids: dict[str, str]) -> tm.TeamGoal:
    """目标骨架装成 planning、提出人是安装人；关键结果从起点值重新开始，委托单带过来记成 v1。goals.py 没有对外的
    建目标服务函数，这里直接写表，照 goals.py 的口径发 ``goal.created`` 领域事件和 ``goal:created`` 实时事件。"""
    contract = g.get("contract") or {}
    now = iso()
    goal = tm.TeamGoal(
        id=new_id("tgoal"), space_id=space_id, parent_id=ids.get(g.get("parent_key") or ""), title=title,
        description=g["description"], status="planning", owner_type=g["owner"]["type"],
        owner_id=ids[g["owner"]["key"]], proposer_id=user_id, created_by_type=ACTOR_MEMBER, created_by_id=user_id,
        review_interval_seconds=g.get("review_interval_seconds"), stall_threshold=int(g.get("stall_threshold") or 3),
        require_plan_confirm=bool(g.get("require_plan_confirm", True)), created_at=now, updated_at=now,
        scope=str(contract.get("scope") or ""), constraints=str(contract.get("constraints") or ""),
        stop_when=str(contract.get("stop_when") or ""),
        protected_paths_json=[str(p) for p in contract.get("protected_paths") or []],
        token_budget=contract.get("token_budget"), fail_limit=contract.get("fail_limit", 3),
        require_merge_approval=contract.get("require_merge_approval", True) is not False,
        scope_project_ids_json=[ids[k] for k in contract.get("scope_project_keys") or [] if k in ids],
        ssh_hosts_json=None, contract_version=1, consecutive_failures=0,
    )
    session.add(goal)
    for pos, c in enumerate(g.get("checks") or []):
        session.add(tm.TeamGoalCheck(
            id=new_id("tgck"), goal_id=goal.id, space_id=space_id, kind=c["kind"], name=c["name"],
            command=c.get("command") or "", project_id=ids.get(c.get("project_key") or ""),
            timeout_seconds=int(c.get("timeout_seconds") or 600), position=float(pos), state="pending", output="",
            ref="", created_at=now, updated_at=now))
    for pos, kr in enumerate(g.get("key_results") or []):
        start = float(kr.get("start_value") or 0)
        session.add(tm.TeamGoalKeyResult(
            id=new_id("tgkr"), goal_id=goal.id, space_id=space_id, name=kr["name"], comparator=kr["comparator"],
            target_value=float(kr["target_value"]), current_value=start, start_value=start, unit=kr.get("unit") or "",
            position=float(pos), created_at=now, updated_at=now))
    session.flush()
    from awb_cp.team.goals import _record_contract

    _record_contract(session, goal, [], actor_type=ACTOR_MEMBER, actor_id=user_id)
    ctx.bus.emit(session, "goal.created", goal=goal, actor_type=ACTOR_MEMBER, actor_id=user_id)
    goals_svc = ctx.services.get("goals")
    view = (goals_svc.goal_view(session, goal) if hasattr(goals_svc, "goal_view")
            else {"id": goal.id, "space_id": space_id, "title": goal.title, "status": goal.status})
    publish(session, "goal:created", {"goal": view}, space_id=space_id, actor_type=ACTOR_MEMBER, actor_id=user_id)
    return goal


# ---------------------------------------------------------------------------
# 路由
# ---------------------------------------------------------------------------


def _source_ids(body: dict[str, Any]) -> dict[str, list[str]]:
    return {f"{_singular(kind)}_ids": _ids(body.get(f"{_singular(kind)}_ids"), f"{_singular(kind)}_ids")
            for kind in KINDS}


def _snapshot_or_empty(session: Session, space_id: str, body: dict[str, Any]) -> dict[str, Any]:
    content = build_snapshot(session, space_id, body)
    if not any(content[kind] for kind in KINDS):
        raise TeamError("pick at least one thing to put in the template", "template_empty")
    return content


def _install_record(session: Session, install_id: str) -> tm.TeamTemplateInstall:
    rec = session.get(tm.TeamTemplateInstall, install_id)
    if rec is None:
        raise TeamNotFound("template install not found", "template_install_not_found")
    return rec


def undo_install(ctx: TeamContext, install_id: str, user_id: str) -> dict[str, Any]:
    """撤销一次安装（权限：目标团队空间 owner / admin）。数字员工在提交后逐个走删除流程，节点那步失败的留在已归档。"""
    with ctx.session() as session:
        rec = _install_record(session, install_id)
        require_admin(session, rec.space_id, user_id)
        if rec.status == "undone":
            raise TeamConflict("this install was already undone", "template_install_undone")
        removed, kept, doomed = undo(ctx, session, rec, user_id)
        rec.status, rec.undone_at, rec.undone_by = "undone", iso(), user_id
        names = {e: session.get(tm.TeamEmployee, e).name for e in doomed}
        space_id = rec.space_id
    for emp_id in doomed:
        item = {"kind": "employee", "id": emp_id, "name": names[emp_id]}
        try:
            employees.delete_employee_flow(ctx, emp_id, actor_type=ACTOR_MEMBER, actor_id=user_id)
            removed.append(item)
        except TeamError:
            kept.append({**item, "reason": "delete_failed"})
    with ctx.session() as session:
        publish(session, "template:install_undone", {"install_id": install_id}, space_id=space_id,
                actor_type=ACTOR_MEMBER, actor_id=user_id)
        return {**install_view(session, _install_record(session, install_id)), "removed": removed, "kept": kept}


def register(router: APIRouter, ctx: TeamContext) -> None:
    current_user = user_dependency(ctx)
    _register_tools(ctx)

    @router.post("/v1/spaces/{space_id}/templates")
    def publish_template(space_id: str, body: dict[str, Any] = Body(default_factory=dict),
                         user: dict = Depends(current_user)):
        with ctx.session() as session:
            require_admin(session, space_id, user["id"])
            name = _text(body.get("name"), "name", MAX_NAME, required=True)
            content = _snapshot_or_empty(session, space_id, body)
            now = iso()
            row = tm.TeamTemplate(id=new_id("ttpl"), name=name, description=_text(body.get("description"), "description"),
                                  source_space_id=space_id, published_by=user["id"], status="published",
                                  content_json=content, summary_json=_summary(content), install_count=0, version=1,
                                  source_ids_json=_source_ids(body), created_at=now, updated_at=now)
            session.add(row)
            session.flush()
            view = template_view(session, row)
            publish(session, "template:published", {"template": view}, space_id=space_id,
                    actor_type=ACTOR_MEMBER, actor_id=user["id"])
            return ok(template_view(session, row, detail=True))

    @router.post("/v1/templates/{template_id}/versions")
    def publish_version(template_id: str, body: dict[str, Any] = Body(default_factory=dict),
                        user: dict = Depends(current_user)):
        """用来源团队空间现在的样子重新拍一份快照，版本加 1；装过的空间不受影响，只在安装记录里看到「有新版本」。"""
        with ctx.session() as session:
            row = _published(session, template_id, user["id"])
            require_admin(session, row.source_space_id, user["id"])
            row.name = _text(body.get("name"), "name", MAX_NAME, required=True)
            row.description = _text(body.get("description"), "description")
            row.content_json = _snapshot_or_empty(session, row.source_space_id, body)
            row.summary_json = _summary(row.content_json)
            row.source_ids_json = _source_ids(body)
            row.version, row.updated_at = int(row.version) + 1, iso()
            publish(session, "template:updated", {"template": template_view(session, row)},
                    space_id=row.source_space_id, actor_type=ACTOR_MEMBER, actor_id=user["id"])
            return ok({**template_view(session, row, detail=True), "can_withdraw": True})

    @router.get("/v1/templates")
    def list_templates(mine: bool = Query(default=False), user: dict = Depends(current_user)):
        with ctx.session() as session:
            cond = tm.TeamTemplate.status == "published"
            if mine:
                cond = or_(cond, tm.TeamTemplate.published_by == user["id"])
            rows = session.scalars(select(tm.TeamTemplate).where(cond).order_by(tm.TeamTemplate.updated_at.desc()))
            return ok([{**template_view(session, r), "can_withdraw": _can_withdraw(session, r, user["id"])}
                       for r in rows])

    @router.get("/v1/templates/{template_id}")
    def get_template(template_id: str, user: dict = Depends(current_user)):
        with ctx.session() as session:
            row = _load(session, template_id, user["id"])
            return ok({**template_view(session, row, detail=True),
                       "can_withdraw": _can_withdraw(session, row, user["id"])})

    @router.post("/v1/templates/{template_id}/withdraw")
    def withdraw_template(template_id: str, user: dict = Depends(current_user)):
        with ctx.session() as session:
            row = session.get(tm.TeamTemplate, template_id)
            if row is None:
                raise TeamNotFound("template not found", "template_not_found")
            if not _can_withdraw(session, row, user["id"]):
                raise TeamForbidden("only the publisher or an owner / admin of the source team space can withdraw it",
                                    "template_withdraw_forbidden")
            if row.status != "withdrawn":
                row.status, row.withdrawn_at, row.withdrawn_by = "withdrawn", iso(), user["id"]
                row.updated_at = row.withdrawn_at
                publish(session, "template:withdrawn", {"template": template_view(session, row)},
                        space_id=row.source_space_id, actor_type=ACTOR_MEMBER, actor_id=user["id"])
            return ok(template_view(session, row))

    @router.post("/v1/templates/{template_id}/preview")
    def preview_template(template_id: str, body: dict[str, Any] = Body(default_factory=dict),
                         user: dict = Depends(current_user)):
        space_id = _text(body.get("space_id"), "space_id", required=True)
        with ctx.session() as session:
            row = _published(session, template_id, user["id"])
            require_member(session, space_id, user["id"])
            return ok(preview(session, space_id, row))

    @router.post("/v1/templates/{template_id}/install")
    def install_template(template_id: str, body: dict[str, Any] = Body(default_factory=dict),
                         user: dict = Depends(current_user)):
        space_id = _text(body.get("space_id"), "space_id", required=True)
        with ctx.session() as session:
            row = _published(session, template_id, user["id"])
            require_admin(session, space_id, user["id"])
            result = install(ctx, session, row, space_id=space_id, user_id=user["id"], items=body.get("items"))
        # 提交后再把新 AI 用户推给归属节点（节点据此建 Linux 用户、工位）
        result["warnings"] = sorted(set(employees._push_projections(
            ctx, [c["id"] for c in result["created"]["employees"]])))
        return ok(result)

    @router.get("/v1/spaces/{space_id}/template-installs")
    def list_installs(space_id: str, user: dict = Depends(current_user)):
        with ctx.session() as session:
            require_member(session, space_id, user["id"])
            rows = session.scalars(select(tm.TeamTemplateInstall).where(tm.TeamTemplateInstall.space_id == space_id)
                                   .order_by(tm.TeamTemplateInstall.created_at.desc()))
            return ok([install_view(session, r) for r in rows])

    @router.post("/v1/template-installs/{install_id}/undo")
    def undo_install_route(install_id: str, user: dict = Depends(current_user)):
        return ok(undo_install(ctx, install_id, user["id"]))


# ---------------------------------------------------------------------------
# 数字员工工具（和界面同一套服务函数；装、撤销按令牌背后的人判 owner / admin）
# ---------------------------------------------------------------------------


def _register_tools(ctx: TeamContext) -> None:
    from awb_cp.team.tools import _may_manage_employees, _owner_role, _p

    template_ref = _p("string", "Template id (from template_list)")

    def tool(name: str, description: str, props: dict[str, Any], required: tuple[str, ...] = (),
             visible: Any = None):
        schema: dict[str, Any] = {"type": "object", "properties": props, "additionalProperties": False}
        if required:
            schema["required"] = list(required)

        def deco(fn: Any) -> Any:
            from awb_cp.team.tools import _checked

            ctx.tools.register(name, category="template", description=description, input_schema=schema,
                               visible=visible)(_checked(schema, fn))
            return fn

        return deco

    def acting_admin(session: Session, ident: RunIdentity) -> str:
        user_id, role = _owner_role(session, ident)
        if role not in (ROLE_OWNER, ROLE_ADMIN):
            raise TeamForbidden("only a team-space owner / admin can install templates or undo an install "
                                "(for an employee: its owner, or the person it is working for)",
                                "template_install_forbidden")
        return user_id

    def reader(session: Session, ident: RunIdentity) -> str:
        return _owner_role(session, ident)[0]

    @tool("template_list", "Templates in the company-wide template library: name, description, how many of each "
          "kind (employees, skills, squads, projects, autopilots, goals) it has, version and install count.", {})
    def template_list(session: Session, _ctx: TeamContext, ident: RunIdentity, args: dict[str, Any]) -> Any:
        rows = session.scalars(select(tm.TeamTemplate).where(tm.TeamTemplate.status == "published")
                               .order_by(tm.TeamTemplate.updated_at.desc()))
        return {"templates": [template_view(session, r) for r in rows]}

    @tool("template_get", "One template with its full content snapshot; objects refer to each other by template "
          "keys (e1, s1, q1, p1, a1, g1). needs lists, per key, the keys it cannot be installed without.",
          {"template_id": template_ref}, ("template_id",))
    def template_get(session: Session, _ctx: TeamContext, ident: RunIdentity, args: dict[str, Any]) -> Any:
        return template_view(session, _published(session, args["template_id"], reader(session, ident)), detail=True)

    @tool("template_preview", "What installing a template into this team space would create: each item's key, "
          "suggested name (\"Name (2)\" when taken), existing_id of the same-named object already here, needs, and "
          "for employees the template's engine and the environment variable names to fill. existing lists the "
          "skills / employees / squads / projects here that template items can be mapped onto.",
          {"template_id": template_ref}, ("template_id",))
    def template_preview(session: Session, _ctx: TeamContext, ident: RunIdentity, args: dict[str, Any]) -> Any:
        return preview(session, ident.space_id, _published(session, args["template_id"], reader(session, ident)))

    @tool("template_install", "Install a template into this team space. Every item is created unless listed in "
          "skip (not installed) or use (mapped onto an existing skill / employee / squad / project here: its id). "
          "Created items get the suggested name unless names gives one. Created employees all use engine / model / "
          "effort; env gives their environment variable values by employee key. Autopilots arrive paused, goals in "
          "planning. Fails with template_dependency_skipped if a kept item needs a skipped one. Owner / admin only.",
          {"template_id": template_ref,
           "engine": _p("string", "Engine for created employees", enum=["claude", "codex"]),
           "model": _p("string", "Model id from that engine's catalog, for created employees"),
           "effort": _p("string", "Reasoning effort for created employees"),
           "skip": _p("array", "Template keys not to install", items={"type": "string"}),
           "use": _p("object", "{template key: id of an existing object in this team space}"),
           "names": _p("object", "{template key: name for the created object}"),
           "env": _p("object", "{employee key: {VARIABLE: value}}")},
          ("template_id",), visible=_may_manage_employees)
    def template_install(session: Session, _ctx: TeamContext, ident: RunIdentity, args: dict[str, Any]) -> Any:
        user_id = acting_admin(session, ident)
        row = _published(session, args["template_id"], user_id)
        skip, use = set(args.get("skip") or []), dict(args.get("use") or {})
        names, env = dict(args.get("names") or {}), dict(args.get("env") or {})
        items: dict[str, Any] = {}
        for item in plan(session, ident.space_id, row.content_json or {}):
            key = item["key"]
            if key in skip:
                items[key] = {"action": "skip"}
            elif key in use:
                items[key] = {"action": "use", "id": use[key]}
            else:
                items[key] = {"action": "create", "name": names.get(key, item["new_name"])}
                if item["kind"] == "employee":
                    items[key].update(engine=args.get("engine"), model=args.get("model"),
                                      effort=args.get("effort") or "", env=env.get(key) or {})
        result = install(ctx, session, row, space_id=ident.space_id, user_id=user_id, items=items)
        employees.push_after_commit(ctx, session, [c["id"] for c in result["created"]["employees"]])
        return result

    @tool("template_installs_list", "Templates installed into this team space: when, by whom, which version (and "
          "the template's latest version), and each object it created with whether it is still there.", {})
    def template_installs_list(session: Session, _ctx: TeamContext, ident: RunIdentity, args: dict[str, Any]) -> Any:
        rows = session.scalars(select(tm.TeamTemplateInstall).where(tm.TeamTemplateInstall.space_id == ident.space_id)
                               .order_by(tm.TeamTemplateInstall.created_at.desc()))
        return {"installs": [install_view(session, r) for r in rows]}

    @tool("template_install_undo", "Undo one template install in this team space: objects it created that nobody "
          "has used yet are deleted (autopilots archived); ones already in use (tasks, runs) are kept and listed with "
          "the reason. Owner / admin only.",
          {"install_id": _p("string", "Install id (from template_installs_list)")}, ("install_id",),
          visible=_may_manage_employees)
    def template_install_undo(session: Session, _ctx: TeamContext, ident: RunIdentity, args: dict[str, Any]) -> Any:
        user_id = acting_admin(session, ident)
        rec = _install_record(session, args["install_id"])
        if rec.space_id != ident.space_id:
            raise TeamNotFound("template install not found", "template_install_not_found")
        return undo_install(ctx, rec.id, user_id)
