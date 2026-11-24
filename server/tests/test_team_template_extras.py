"""跨空间安装团队快捷操作、共享视图和本地绑定，校验实际写入的引用及撤销。"""
import json

from test_team_templates import Env, env  # noqa: F401 (shared fixture)


def test_view_maps_actor_project_label_and_property_ids(env: Env):
    def create(space, path, **fields):
        return env.req("POST", f"/spaces/{space}/{path}", json=fields)

    src_label = create(env.src, "labels", name="Release", color="#123456")["id"]
    src_emp = create(env.src, "employees", name="QA", engine="codex", model="m1", access="space")["id"]
    dst_emp = create(env.dst, "employees", name="Reviewer", engine="codex", model="m1", access="space")["id"]
    src_project = create(env.src, "projects", title="Source")["id"]
    dst_project = create(env.dst, "projects", title="Local")["id"]

    def make_property(space, option_id):
        return create(space, "properties", name="Stage", type="select",
                      config={"options": [{"id": option_id, "name": "Gate", "color": "#333333"}]})["id"]

    src_prop = make_property(env.src, "old_option")
    dst_prop = make_property(env.dst, "new_option")
    src_view = create(env.src, "issue-views", name="Pending QA", shared=True, config={
        "filters": {"status": ["in_review"], "creator": [f"member:{env.bob['id']}"],
                    "assignee": [f"employee:{src_emp}"], "label": [src_label], "project": [src_project],
                    "property": {src_prop: ["old_option", "__none__"]}},
        "mode": "table", "columns": ["title", f"property:{src_prop}"], "card_property_ids": [src_prop],
        "column_widths": {f"property:{src_prop}": 120}, "sort": f"property:{src_prop}"})["id"]
    qa = create(env.src, "quick-actions", name="Review", prompt="Review this task", target_type="employee",
                target_id=src_emp, visibility="public")["id"]
    publish = {"name": "Release", "view_ids": [src_view], "quick_action_ids": [qa], "employee_ids": [src_emp]}
    missing = env.call("POST", f"/spaces/{env.src}/templates", json=publish)
    assert missing.json()["code"] == "template_incomplete", missing.text
    tpl = create(env.src, "templates", **publish, label_ids=[src_label])
    content = env.req("GET", f"/templates/{tpl['id']}")["content"]
    for source_id in (env.bob["id"], src_project, src_label, src_prop, src_emp, "old_option"):
        assert source_id not in json.dumps(content)

    items = env.items(tpl["id"])
    preview = env.req("POST", f"/templates/{tpl['id']}/preview", json={"space_id": env.dst})
    view = next(i for i in preview["items"] if i["kind"] == "view")
    assert set(view["needs"]) == {content["employees"][0]["key"], content["labels"][0]["key"]}
    bindings = {b["key"]: {"project": dst_project, "member": env.carol["id"], "property_select": dst_prop}[b["kind"]]
                for b in view["bindings"]}
    items[content["employees"][0]["key"]] = {"action": "use", "id": dst_emp}
    items[view["key"]]["bindings"] = bindings
    install = {"space_id": env.dst, "items": items}
    project_slot = next(b["key"] for b in view["bindings"] if b["kind"] == "project")
    bindings[project_slot] = src_project
    assert env.call("POST", f"/templates/{tpl['id']}/install", json=install).status_code == 400
    bindings[project_slot] = dst_project
    out = env.req("POST", f"/templates/{tpl['id']}/install", json=install)
    dst_label = out["created"]["labels"][0]["id"]
    action, = env.req("GET", f"/spaces/{env.dst}/quick-actions")
    assert (action["target_id"], action["prompt"]) == (dst_emp, "Review this task")
    saved, = env.req("GET", f"/spaces/{env.dst}/issue-views")
    assert saved["shared"]
    config = saved["config"]
    assert config["filters"] == {"status": ["in_review"], "creator": [f"member:{env.carol['id']}"],
                                 "assignee": [f"employee:{dst_emp}"], "label": [dst_label], "project": [dst_project],
                                 "property": {dst_prop: ["new_option", "__none__"]}}
    assert config["column_widths"] == {f"property:{dst_prop}": 120}
    assert config["columns"] == ["title", f"property:{dst_prop}"]
    assert config["card_property_ids"] == [dst_prop]
    assert config["sort"] == f"property:{dst_prop}"
    env.req("PATCH", f"/issue-views/{saved['id']}", json={"expected_revision": 1, "name": "Keep"})
    undo = env.req("POST", f"/template-installs/{out['install_id']}/undo")
    assert {r["id"] for r in undo["kept"]} == {saved["id"], dst_label}
    assert {r["id"] for r in undo["removed"]} == {action["id"]}


def test_private_and_archived_content_cannot_publish(env: Env):
    base = f"/spaces/{env.src}"
    private = env.req("POST", base + "/quick-actions", json={"name": "Private", "visibility": "private",
                                                             "prompt": "Personal note"})
    archived = env.req("POST", base + "/quick-actions", json={"name": "Archived", "prompt": "Old"})
    env.req("PATCH", f"/quick-actions/{archived['id']}", json={"status": "archived"})
    view = env.req("POST", base + "/issue-views", json={"name": "Personal", "shared": False, "config": {}})
    label = env.req("POST", base + "/labels", json={"name": "Skill", "resource_type": "skill", "color": "#333333"})
    for key, row in [("quick_action_ids", private), ("quick_action_ids", archived),
                     ("view_ids", view), ("label_ids", label)]:
        assert env.call("POST", base + "/templates", json={"name": "test", key: [row["id"]]}).status_code == 400


def test_view_uses_custom_status_created_with_workflow(env: Env):
    base = f"/spaces/{env.src}"
    wf = env.req("POST", base + "/workflows", json={"name": "Release", "steps": [
        {"new_status": {"name": "Stakeholder review", "category": "started"}, "handler": {"type": "none"}}]})
    source = next(s["status_key"] for s in wf["steps"] if s["status_key"] not in ("backlog", "todo", "done", "cancelled"))
    env.req("POST", f"/spaces/{env.dst}/statuses", json={"key": source, "name": "Local gate", "category": "started"})
    view = env.req("POST", base + "/issue-views", json={"name": "Review", "shared": True,
                       "config": {"filters": {"status": [source]}, "hidden_statuses": [source]}})
    tpl = env.req("POST", base + "/templates", json={"name": "Kit", "workflow_ids": [wf["id"]], "view_ids": [view["id"]]})
    items = env.items(tpl["id"])
    out = env.req("POST", f"/templates/{tpl['id']}/install", json={"space_id": env.dst, "items": items})
    installed_wf = env.req("GET", f"/workflows/{out['created']['workflows'][0]['id']}")
    installed, = env.req("GET", f"/spaces/{env.dst}/issue-views")
    local_status, = installed["config"]["filters"]["status"]
    assert local_status != source
    assert local_status in [s["status_key"] for s in installed_wf["steps"]]
    assert installed["config"]["hidden_statuses"] == [local_status]
