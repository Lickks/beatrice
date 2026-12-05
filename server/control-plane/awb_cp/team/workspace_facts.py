"""索引运行留下的工位归属，读取时以当前项目关联复核权限。"""

from __future__ import annotations

import json
from types import SimpleNamespace

from sqlalchemy import String, cast, delete, event, func, inspect, or_, select, union_all

from awb_common.store.types import is_team_chat_workspace
from awb_cp.team import models as tm

Run = tm.TeamRun
Fact = tm.TeamRunWorkspaceFact
_RUN_FIELDS = (Run.id, Run.employee_id, Run.chat_id, Run.kind, Run.context_json,
               Run.work_dir, Run.lock_key, Run.issue_id, Run.autopilot_run_id)
_MUTABLE_FIELDS = {field.key for field in _RUN_FIELDS} - {"id", "context_json"}


def _rows(run):
    from awb_cp.team.project_access import run_project_references

    context = run.context_json or {}
    spec = (context.get("chat_dispatch") or {}).get("workspace") or {}
    parts = str(run.work_dir or "").split("/workspaces/", 1)
    reported = parts[1].split("/", 1)[0] if len(parts) == 2 else None
    facts = {(kind, ref) for kind, refs in run_project_references(run).items() for ref in refs if isinstance(ref, str) and ref}
    if run.chat_id is not None:
        facts.update(("private_workspace", name) for name in {reported, spec.get("workspace")}
                     if isinstance(name, str) and name and not is_team_chat_workspace(name))
        if spec.get("type") == "svn":
            facts.add(("private_ssh", ""))
    else:
        facts.update(("project_workspace", name) for name in {reported, context.get("runtime_workspace")}
                     if isinstance(name, str))
    if (run.lock_key or "").startswith("svn:") or context.get("svn"):
        facts.add(("private_ssh" if run.chat_id is not None else "project_ssh", ""))
    rows = []
    for kind, value in sorted(facts):
        encoded = value.encode("utf-8")
        # The node rejects workspace names above 255 UTF-8 bytes. Project and
        # relationship IDs fit in the control plane's 64-character ID columns.
        if len(encoded) <= (255 if kind.endswith("_workspace") else 256):
            rows.append({"run_id": run.id, "employee_id": run.employee_id, "kind": kind, "value": encoded})
    return rows


def _replace_run(connection, run, context_changed):
    table = Fact.__table__
    fields = [field for field in _RUN_FIELDS if not context_changed or field is not Run.context_json]
    # The ORM UPDATE has already locked this row. Load the other persisted
    # fields with a current read, since another transaction can have changed
    # them after this Session read the run.
    row = connection.execute(select(*fields).where(Run.id == run.id).with_for_update()).mappings().one()
    source = dict(row)
    if context_changed:
        source["context_json"] = run.context_json
    values = _rows(SimpleNamespace(**source))
    current = set(connection.execute(select(table.c.employee_id, table.c.kind, table.c.value)
                                     .where(table.c.run_id == run.id).with_for_update()))
    if current == {(value["employee_id"], value["kind"], value["value"]) for value in values}:
        return
    connection.execute(delete(table).where(table.c.run_id == run.id))
    if values:
        connection.execute(table.insert(), values)


@event.listens_for(Run, "after_insert")
def _insert_facts(_mapper, connection, run):
    values = _rows(run)
    if values:
        connection.execute(Fact.__table__.insert(), values)


@event.listens_for(Run, "after_update")
def _update_facts(_mapper, connection, run):
    attrs = inspect(run).attrs
    context_changed = attrs.context_json.history.has_changes()
    if context_changed or any(attrs[name].history.has_changes() for name in _MUTABLE_FIELDS):
        _replace_run(connection, run, context_changed)


@event.listens_for(Run, "before_delete")
def _delete_facts(_mapper, connection, run):
    connection.execute(delete(Fact.__table__).where(Fact.run_id == run.id))


def backfill(session):
    """随控制面 schema 版本一同提交。失败后重启会从原始运行记录重建。"""
    table = Fact.__table__
    session.execute(delete(table))
    cursor = None
    while True:
        query = select(*_RUN_FIELDS).order_by(Run.id).limit(500)
        if cursor is not None:
            query = query.where(Run.id > cursor)
        runs = session.execute(query).all()
        if not runs:
            return
        values = [fact for run in runs for fact in _rows(run)]
        if values:
            session.execute(table.insert(), values)
        cursor = runs[-1].id


def _namespace_scope(session, query, prefix):
    rows = session.execute(query.where(Fact.kind.in_((prefix + "_workspace", prefix + "_ssh"))).distinct())
    blocked = set()
    ssh_denied = False
    for kind, value in rows:
        if kind == prefix + "_ssh":
            ssh_denied = True
        else:
            blocked.add(value.decode("utf-8"))
    return blocked, ssh_denied


def private_scope(session, employee_id):
    blocked, ssh_denied = _namespace_scope(
        session, select(Fact.kind, Fact.value).where(Fact.employee_id == employee_id), "private")
    return frozenset(blocked), ssh_denied


def _hidden_run_ids(session, employee_id, hidden, workspace=None):
    base = select(Fact.run_id).where(Fact.employee_id == employee_id)
    if workspace is not None:
        candidate = Fact.__table__.alias()
        matching_workspace = select(candidate.c.run_id).where(
            candidate.c.employee_id == employee_id, candidate.c.kind == "project_workspace",
            candidate.c.value == workspace.encode("utf-8"),
        )
        base = base.where(Fact.run_id.in_(matching_workspace))
    source_id = cast(Fact.value, String)
    issue, mr, record, autopilot = tm.TeamIssue, tm.TeamMergeRequest, tm.TeamAutopilotRun, tm.TeamAutopilot
    if session.get_bind().dialect.name == "sqlite":
        scope = func.json_each(record.project_scope_json).table_valued("value")
        recorded = (select(1).select_from(scope).where(scope.c.value.in_(hidden))).exists()
        recorded = (func.json_type(record.project_scope_json) == "array") & recorded
    else:
        recorded = (func.json_type(record.project_scope_json) == "ARRAY") & func.json_overlaps(
            record.project_scope_json, json.dumps(sorted(hidden)))
    return (
        base.where(Fact.kind == "project", Fact.value.in_([key.encode("utf-8") for key in hidden])),
        base.join(issue, issue.id == source_id).where(Fact.kind == "issue", issue.project_id.in_(hidden)),
        base.join(record, record.id == source_id).outerjoin(autopilot, autopilot.id == record.autopilot_id)
        .where(Fact.kind == "autopilot", or_(autopilot.project_id.in_(hidden), recorded)),
        base.join(mr, mr.id == source_id).join(Run, Run.id == Fact.run_id)
        .where(Fact.kind == "merge_request", mr.space_id == Run.space_id, mr.project_id.in_(hidden)),
    )


def has_hidden_run(session, employee_id, hidden):
    probes = _hidden_run_ids(session, employee_id, hidden)
    return session.scalar(select(Fact.id).where(
        Fact.employee_id == employee_id, or_(*(probe.correlate(None).exists() for probe in probes))).limit(1)) is not None


def project_scope(session, employee_id, hidden, workspace=None):
    matching = union_all(*_hidden_run_ids(session, employee_id, hidden, workspace)).subquery()
    query = select(Fact.kind, Fact.value).where(Fact.employee_id == employee_id,
                                               Fact.run_id.in_(select(matching.c.run_id)))
    if workspace is not None:
        query = query.where(Fact.kind == "project_workspace", Fact.value == workspace.encode("utf-8"))
    return _namespace_scope(session, query, "project")
