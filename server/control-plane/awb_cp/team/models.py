"""Team 模式（团队空间、数字员工、任务、运行……）的全部表。

行为照 Multica（CONTEXT.md、docs/plans/数字员工协作-建设清单.md），表结构对照
`.multica-upstream/server/migrations` 的最终形态，差异：

- 主键是 ``new_id(<前缀>)`` 字符串，时间是 ISO 字符串（与控制面其它表一致）
- Multica 的 agent 在这里叫 employee，且就是 ``users`` 里 ``kind='ai'`` 的一行（ADR-0006），
  ``team_employees.user_id`` 即它的身份；所有 actor 三元组里的取值是
  ``member`` / ``employee`` / ``squad`` / ``system``
- Multica 的 runtime 不存在：运行固定落在数字员工的归属节点
- 实时事件多了序号（``team_events.seq``），供桌面断线补漏

共用控制面的 :class:`ControlBase`，新表由 ``create_all`` 自动建出；MySQL 生产库的
DDL 由 ``deploy/production/sql`` 里的脚本同步（``tests/test_team_schema_sql.py`` 校验）。
"""

from __future__ import annotations

from typing import Any

from sqlalchemy import (
    JSON,
    BigInteger,
    Boolean,
    Float,
    Index,
    Integer,
    String,
    Text,
    UniqueConstraint,
    text,
)
from sqlalchemy.dialects.mysql import MEDIUMTEXT
from sqlalchemy.orm import Mapped, mapped_column

from awb_cp.models import _TABLE_ARGS, ControlBase

ID = String(64)
TS = String(40)
#: 超过 64KB 的正文（MySQL TEXT 只有 64KB）
_LONG_TEXT = Text().with_variant(MEDIUMTEXT(), "mysql")


def _id(primary: bool = False, nullable: bool = False) -> Any:
    return mapped_column(ID, primary_key=primary, nullable=nullable)


# ---------------------------------------------------------------------------
# 1. 团队空间、成员
# ---------------------------------------------------------------------------


class TeamSpace(ControlBase):
    __tablename__ = "team_spaces"
    __table_args__ = (UniqueConstraint("slug", name="uq_team_spaces_slug"), {**_TABLE_ARGS})

    id: Mapped[str] = _id(primary=True)
    name: Mapped[str] = mapped_column(String(128), nullable=False)
    slug: Mapped[str] = mapped_column(String(64), nullable=False)
    description: Mapped[str] = mapped_column(Text, nullable=False, default="")
    #: 每次执行都带给数字员工的团队空间上下文（Multica workspace.context）
    context: Mapped[str] = mapped_column(Text, nullable=False, default="")
    icon: Mapped[str] = mapped_column(String(256), nullable=False, default="")
    issue_prefix: Mapped[str] = mapped_column(String(16), nullable=False)
    issue_counter: Mapped[int] = mapped_column(Integer, nullable=False, server_default=text("0"))
    #: system_wakeup_child_done(bool) / system_wakeup_child_done_instruction /
    #: pr_merge_status("done"|状态 key|"none") / vcs_auto_link(bool) / notification 默认等
    settings_json: Mapped[Any] = mapped_column(JSON, nullable=False, default=dict)
    created_by: Mapped[str] = _id()
    created_at: Mapped[str] = mapped_column(TS, nullable=False)
    updated_at: Mapped[str] = mapped_column(TS, nullable=False)


class TeamMember(ControlBase):
    __tablename__ = "team_members"
    __table_args__ = (Index("idx_team_members_user", "user_id"), {**_TABLE_ARGS})

    space_id: Mapped[str] = _id(primary=True)
    user_id: Mapped[str] = _id(primary=True)
    #: owner / admin / member
    role: Mapped[str] = mapped_column(String(16), nullable=False)
    created_at: Mapped[str] = mapped_column(TS, nullable=False)


# ---------------------------------------------------------------------------
# 2. 数字员工（users.kind='ai' 的档案）
# ---------------------------------------------------------------------------


class TeamEmployee(ControlBase):
    __tablename__ = "team_employees"
    __table_args__ = (
        Index("idx_team_employees_space", "space_id"),
        Index("idx_team_employees_owner", "owner_id"),
        {**_TABLE_ARGS},
    )

    #: = users.id（kind='ai'）
    user_id: Mapped[str] = _id(primary=True)
    space_id: Mapped[str] = _id()
    owner_id: Mapped[str] = _id()
    name: Mapped[str] = mapped_column(String(128), nullable=False)
    avatar: Mapped[str] = mapped_column(Text, nullable=False, default="")
    #: 只展示，不进提示词
    description: Mapped[str] = mapped_column(Text, nullable=False, default="")
    #: 每次执行都带上
    instructions: Mapped[str] = mapped_column(Text, nullable=False, default="")
    #: 最多 3 条字符串
    starters_json: Mapped[Any] = mapped_column(JSON, nullable=False, default=list)
    #: claude / codex
    engine: Mapped[str] = mapped_column(String(16), nullable=False)
    model: Mapped[str] = mapped_column(String(256), nullable=False, default="")
    effort: Mapped[str] = mapped_column(String(32), nullable=False, default="")
    #: private（仅自己）/ members（指定成员）/ space（整个团队空间）
    access: Mapped[str] = mapped_column(String(16), nullable=False, default="private")
    access_members_json: Mapped[Any] = mapped_column(JSON, nullable=False, default=list)
    memory_enabled: Mapped[bool] = mapped_column(Boolean, nullable=False, server_default=text("1"))
    max_concurrent: Mapped[int] = mapped_column(Integer, nullable=False, server_default=text("6"))
    #: 环境变量（如 GITLAB_TOKEN）；只有所有者和团队空间 owner/admin 能读写
    custom_env_json: Mapped[Any] = mapped_column(JSON, nullable=False, default=dict)
    custom_args_json: Mapped[Any] = mapped_column(JSON, nullable=False, default=list)
    #: 额外 MCP（{name: {command,args,env}}），非所有者读到的是脱敏版
    mcp_config_json: Mapped[Any] = mapped_column(JSON, nullable=False, default=dict)
    #: 在它工位里自带、但本员工停用的 skill 目录名（Multica disabled_runtime_skills）
    disabled_runtime_skills_json: Mapped[Any] = mapped_column(JSON, nullable=False, default=list)
    archived_at: Mapped[str | None] = mapped_column(TS, nullable=True)
    archived_by: Mapped[str | None] = _id(nullable=True)
    created_at: Mapped[str] = mapped_column(TS, nullable=False)
    updated_at: Mapped[str] = mapped_column(TS, nullable=False)


# ---------------------------------------------------------------------------
# 3. 项目与项目资源
# ---------------------------------------------------------------------------


class TeamProject(ControlBase):
    __tablename__ = "team_projects"
    __table_args__ = (Index("idx_team_projects_space", "space_id"), {**_TABLE_ARGS})

    id: Mapped[str] = _id(primary=True)
    space_id: Mapped[str] = _id()
    title: Mapped[str] = mapped_column(String(256), nullable=False)
    description: Mapped[str] = mapped_column(Text, nullable=False, default="")
    icon: Mapped[str] = mapped_column(String(256), nullable=False, default="")
    #: planned / in_progress / paused / completed / cancelled
    status: Mapped[str] = mapped_column(String(16), nullable=False, default="planned")
    priority: Mapped[str] = mapped_column(String(16), nullable=False, default="none")
    #: member / employee
    lead_type: Mapped[str | None] = mapped_column(String(16), nullable=True)
    lead_id: Mapped[str | None] = _id(nullable=True)
    start_date: Mapped[str | None] = mapped_column(String(10), nullable=True)
    due_date: Mapped[str | None] = mapped_column(String(10), nullable=True)
    workflow_id: Mapped[str | None] = _id(nullable=True)
    created_by: Mapped[str] = _id()
    created_at: Mapped[str] = mapped_column(TS, nullable=False)
    updated_at: Mapped[str] = mapped_column(TS, nullable=False)


class TeamProjectResource(ControlBase):
    """项目资源。kind:

    - ``awb``：数字员工工位里的一个项目目录。ref_json =
      ``{"source": "git"|"upload"|"empty", "git_url"?, "ref"?, "default_branch_hint"?,
      "blob_id"?（upload 的 zip 存在控制面）}``；Git 来源按任务开 worktree（可并发），
      其它来源 in_place（同一项目同时一次运行）
    - ``ssh``：``{"host_id", "host_label"?, "dir"}``，in_place
    """

    __tablename__ = "team_project_resources"
    __table_args__ = (Index("idx_team_project_resources_project", "project_id"), {**_TABLE_ARGS})

    id: Mapped[str] = _id(primary=True)
    project_id: Mapped[str] = _id()
    space_id: Mapped[str] = _id()
    kind: Mapped[str] = mapped_column(String(16), nullable=False)
    ref_json: Mapped[Any] = mapped_column(JSON, nullable=False, default=dict)
    label: Mapped[str] = mapped_column(String(256), nullable=False, default="")
    position: Mapped[int] = mapped_column(Integer, nullable=False, server_default=text("0"))
    created_by: Mapped[str] = _id()
    created_at: Mapped[str] = mapped_column(TS, nullable=False)


class TeamBlob(ControlBase):
    """控制面数据卷里的文件（附件、上传的项目 zip）。内容在 ``<data_dir>/team-blobs/<id>``。"""

    __tablename__ = "team_blobs"
    __table_args__ = (Index("idx_team_blobs_space", "space_id"), {**_TABLE_ARGS})

    id: Mapped[str] = _id(primary=True)
    space_id: Mapped[str] = _id()
    filename: Mapped[str] = mapped_column(String(512), nullable=False)
    content_type: Mapped[str] = mapped_column(String(256), nullable=False, default="application/octet-stream")
    size_bytes: Mapped[int] = mapped_column(BigInteger, nullable=False, server_default=text("0"))
    sha256: Mapped[str] = mapped_column(String(64), nullable=False, default="")
    created_by_type: Mapped[str] = mapped_column(String(16), nullable=False)
    created_by_id: Mapped[str] = _id()
    created_at: Mapped[str] = mapped_column(TS, nullable=False)


# ---------------------------------------------------------------------------
# 4. 任务、状态、标签、属性、评论、附件、动态
# ---------------------------------------------------------------------------


class TeamStatus(ControlBase):
    """状态库。每个团队空间建好时种下 7 个内置状态（is_system）。"""

    __tablename__ = "team_statuses"
    __table_args__ = (UniqueConstraint("space_id", "key", name="uq_team_statuses_key"), {**_TABLE_ARGS})

    id: Mapped[str] = _id(primary=True)
    space_id: Mapped[str] = _id()
    key: Mapped[str] = mapped_column(String(32), nullable=False)
    name: Mapped[str] = mapped_column(String(64), nullable=False)
    description: Mapped[str] = mapped_column(String(256), nullable=False, default="")
    #: unstarted / started / done / closed
    category: Mapped[str] = mapped_column(String(16), nullable=False)
    color: Mapped[str] = mapped_column(String(16), nullable=False)
    icon: Mapped[str] = mapped_column(String(64), nullable=False, default="")
    is_system: Mapped[bool] = mapped_column(Boolean, nullable=False, server_default=text("0"))
    position: Mapped[float] = mapped_column(Float, nullable=False, server_default=text("0"))
    archived_at: Mapped[str | None] = mapped_column(TS, nullable=True)
    created_at: Mapped[str] = mapped_column(TS, nullable=False)
    updated_at: Mapped[str] = mapped_column(TS, nullable=False)


class TeamIssue(ControlBase):
    __tablename__ = "team_issues"
    __table_args__ = (
        UniqueConstraint("space_id", "number", name="uq_team_issues_number"),
        Index("idx_team_issues_assignee", "assignee_type", "assignee_id"),
        Index("idx_team_issues_parent", "parent_id"),
        Index("idx_team_issues_project", "project_id"),
        {**_TABLE_ARGS},
    )

    id: Mapped[str] = _id(primary=True)
    space_id: Mapped[str] = _id()
    number: Mapped[int] = mapped_column(Integer, nullable=False)
    title: Mapped[str] = mapped_column(String(512), nullable=False)
    #: Markdown，提及是 [@名字](mention://<type>/<id>)
    description: Mapped[str] = mapped_column(Text, nullable=False, default="")
    status: Mapped[str] = mapped_column(String(32), nullable=False, default="todo")
    #: urgent / high / medium / low / none
    priority: Mapped[str] = mapped_column(String(16), nullable=False, default="none")
    #: member / employee / squad
    assignee_type: Mapped[str | None] = mapped_column(String(16), nullable=True)
    assignee_id: Mapped[str | None] = _id(nullable=True)
    #: member / employee / system
    creator_type: Mapped[str] = mapped_column(String(16), nullable=False)
    creator_id: Mapped[str] = _id()
    parent_id: Mapped[str | None] = _id(nullable=True)
    #: 子任务阶段（>=1），同一父任务下按阶段分批
    stage: Mapped[int | None] = mapped_column(Integer, nullable=True)
    project_id: Mapped[str | None] = _id(nullable=True)
    position: Mapped[float] = mapped_column(Float, nullable=False, server_default=text("0"))
    start_date: Mapped[str | None] = mapped_column(String(10), nullable=True)
    due_date: Mapped[str | None] = mapped_column(String(10), nullable=True)
    #: {property_id: value}
    properties_json: Mapped[Any] = mapped_column(JSON, nullable=False, default=dict)
    #: 数字员工记流水线状态的扁平键值（Multica issue.metadata）；只能按单个键改，见 issues.set_metadata
    metadata_json: Mapped[Any] = mapped_column(JSON, nullable=False, default=dict)
    #: autopilot / quick_create
    origin_type: Mapped[str | None] = mapped_column(String(16), nullable=True)
    origin_id: Mapped[str | None] = _id(nullable=True)
    #: 每次写入 +1，事件里带 issue_revision 让客户端丢弃旧更新
    revision: Mapped[int] = mapped_column(BigInteger, nullable=False, server_default=text("1"))
    #: 标为重复（状态同时改为 cancelled）时指向原任务
    duplicate_of_issue_id: Mapped[str | None] = _id(nullable=True)
    #: 合并 PR 后不改状态
    pr_auto_complete_disabled: Mapped[bool] = mapped_column(Boolean, nullable=False, server_default=text("0"))
    first_executed_at: Mapped[str | None] = mapped_column(TS, nullable=True)
    last_activity_at: Mapped[str] = mapped_column(TS, nullable=False)
    created_at: Mapped[str] = mapped_column(TS, nullable=False)
    updated_at: Mapped[str] = mapped_column(TS, nullable=False)


class TeamLabel(ControlBase):
    __tablename__ = "team_labels"
    __table_args__ = (Index("idx_team_labels_space", "space_id"), {**_TABLE_ARGS})

    id: Mapped[str] = _id(primary=True)
    space_id: Mapped[str] = _id()
    #: issue / skill（Multica label.resource_type）
    resource_type: Mapped[str] = mapped_column(String(16), nullable=False, default="issue", server_default="issue")
    name: Mapped[str] = mapped_column(String(64), nullable=False)
    color: Mapped[str] = mapped_column(String(16), nullable=False)
    description: Mapped[str] = mapped_column(String(256), nullable=False, default="")
    created_at: Mapped[str] = mapped_column(TS, nullable=False)
    updated_at: Mapped[str] = mapped_column(TS, nullable=False)


class TeamIssueLabel(ControlBase):
    __tablename__ = "team_issue_labels"
    __table_args__ = (Index("idx_team_issue_labels_label", "label_id"), {**_TABLE_ARGS})

    issue_id: Mapped[str] = _id(primary=True)
    label_id: Mapped[str] = _id(primary=True)


class TeamIssueDependency(ControlBase):
    """任务依赖：blocks / blocked_by / related（Multica issue_dependency）。"""

    __tablename__ = "team_issue_dependencies"
    __table_args__ = (
        UniqueConstraint("issue_id", "depends_on_issue_id", "type", name="uq_team_issue_dependencies"),
        Index("idx_team_issue_dependencies_other", "depends_on_issue_id"),
        {**_TABLE_ARGS},
    )

    id: Mapped[str] = _id(primary=True)
    space_id: Mapped[str] = _id()
    issue_id: Mapped[str] = _id()
    depends_on_issue_id: Mapped[str] = _id()
    #: blocks / blocked_by / related
    type: Mapped[str] = mapped_column(String(16), nullable=False)
    created_by_type: Mapped[str] = mapped_column(String(16), nullable=False)
    created_by_id: Mapped[str] = _id()
    created_at: Mapped[str] = mapped_column(TS, nullable=False)


class TeamIssueView(ControlBase):
    """保存的任务视图（筛选、排序、分组、视图模式、显示属性），个人或团队共享。"""

    __tablename__ = "team_issue_views"
    __table_args__ = (Index("idx_team_issue_views_space", "space_id", "user_id"), {**_TABLE_ARGS})

    id: Mapped[str] = _id(primary=True)
    space_id: Mapped[str] = _id()
    #: 创建者；shared=False 时只有他看得见
    user_id: Mapped[str] = _id()
    name: Mapped[str] = mapped_column(String(128), nullable=False)
    shared: Mapped[bool] = mapped_column(Boolean, nullable=False, server_default=text("0"))
    #: {mode, filters, sort, direction, group_by, card_props, show_sub_issues, hidden_columns, project_id?}
    config_json: Mapped[Any] = mapped_column(JSON, nullable=False, default=dict)
    position: Mapped[float] = mapped_column(Float, nullable=False, server_default=text("0"))
    #: 每改一次 +1；改视图要带上读到的版本，对不上 409（照 Multica issue_view.revision）
    revision: Mapped[int] = mapped_column(Integer, nullable=False, server_default=text("1"))
    created_at: Mapped[str] = mapped_column(TS, nullable=False)
    updated_at: Mapped[str] = mapped_column(TS, nullable=False)


class TeamProperty(ControlBase):
    """自定义属性定义；值在 team_issues.properties_json。"""

    __tablename__ = "team_properties"
    __table_args__ = (Index("idx_team_properties_space", "space_id"), {**_TABLE_ARGS})

    id: Mapped[str] = _id(primary=True)
    space_id: Mapped[str] = _id()
    name: Mapped[str] = mapped_column(String(64), nullable=False)
    #: text / number / select / multi_select / date / checkbox / url / actor / multi_actor
    type: Mapped[str] = mapped_column(String(16), nullable=False)
    description: Mapped[str] = mapped_column(String(256), nullable=False, default="")
    #: select 的选项 {"options": [{"id","name","color"}]}
    config_json: Mapped[Any] = mapped_column(JSON, nullable=False, default=dict)
    position: Mapped[float] = mapped_column(Float, nullable=False, server_default=text("0"))
    archived_at: Mapped[str | None] = mapped_column(TS, nullable=True)
    created_at: Mapped[str] = mapped_column(TS, nullable=False)


class TeamComment(ControlBase):
    __tablename__ = "team_comments"
    __table_args__ = (
        Index("idx_team_comments_issue", "issue_id", "created_at"),
        Index("idx_team_comments_parent", "parent_id"),
        {**_TABLE_ARGS},
    )

    id: Mapped[str] = _id(primary=True)
    issue_id: Mapped[str] = _id()
    space_id: Mapped[str] = _id()
    #: member / employee / system
    author_type: Mapped[str] = mapped_column(String(16), nullable=False)
    author_id: Mapped[str] = _id()
    content: Mapped[str] = mapped_column(Text, nullable=False)
    #: comment / status_change / progress_update / system
    type: Mapped[str] = mapped_column(String(32), nullable=False, default="comment")
    #: 直接回复的那条评论（线程根递归求得）
    parent_id: Mapped[str | None] = _id(nullable=True)
    #: 线程根（parent 为空时等于自身 id），写入时算好，查询不用递归
    thread_root_id: Mapped[str] = _id()
    resolved_at: Mapped[str | None] = mapped_column(TS, nullable=True)
    resolved_by_type: Mapped[str | None] = mapped_column(String(16), nullable=True)
    resolved_by_id: Mapped[str | None] = _id(nullable=True)
    #: 线程结论（一条讨论同时只保留一个结论）
    conclusion_comment_id: Mapped[str | None] = _id(nullable=True)
    #: 由哪次运行发出
    source_run_id: Mapped[str | None] = _id(nullable=True)
    quick_action_id: Mapped[str | None] = _id(nullable=True)
    #: 作者「这次不触发」的数字员工
    suppressed_employee_ids_json: Mapped[Any] = mapped_column(JSON, nullable=False, default=list)
    revision: Mapped[int] = mapped_column(BigInteger, nullable=False, server_default=text("1"))
    deleted_at: Mapped[str | None] = mapped_column(TS, nullable=True)
    created_at: Mapped[str] = mapped_column(TS, nullable=False)
    updated_at: Mapped[str] = mapped_column(TS, nullable=False)


class TeamReaction(ControlBase):
    __tablename__ = "team_reactions"
    __table_args__ = (
        UniqueConstraint("target_type", "target_id", "actor_type", "actor_id", "emoji", name="uq_team_reactions"),
        Index("idx_team_reactions_target", "target_type", "target_id"),
        {**_TABLE_ARGS},
    )

    id: Mapped[str] = _id(primary=True)
    space_id: Mapped[str] = _id()
    #: comment / issue
    target_type: Mapped[str] = mapped_column(String(16), nullable=False)
    target_id: Mapped[str] = _id()
    actor_type: Mapped[str] = mapped_column(String(16), nullable=False)
    actor_id: Mapped[str] = _id()
    emoji: Mapped[str] = mapped_column(String(64), nullable=False)
    created_at: Mapped[str] = mapped_column(TS, nullable=False)


class TeamAttachment(ControlBase):
    __tablename__ = "team_attachments"
    __table_args__ = (
        Index("idx_team_attachments_issue", "issue_id"),
        Index("idx_team_attachments_comment", "comment_id"),
        {**_TABLE_ARGS},
    )

    id: Mapped[str] = _id(primary=True)
    space_id: Mapped[str] = _id()
    blob_id: Mapped[str] = _id()
    issue_id: Mapped[str | None] = _id(nullable=True)
    comment_id: Mapped[str | None] = _id(nullable=True)
    chat_message_id: Mapped[str | None] = _id(nullable=True)
    run_id: Mapped[str | None] = _id(nullable=True)
    uploader_type: Mapped[str] = mapped_column(String(16), nullable=False)
    uploader_id: Mapped[str] = _id()
    filename: Mapped[str] = mapped_column(String(512), nullable=False)
    content_type: Mapped[str] = mapped_column(String(256), nullable=False)
    size_bytes: Mapped[int] = mapped_column(BigInteger, nullable=False)
    created_at: Mapped[str] = mapped_column(TS, nullable=False)


class TeamActivity(ControlBase):
    """任务动态：created / status_changed / assignee_changed / run_cancelled（停止留痕，ADR-0007）/
    squad_leader_evaluated / wakeup_* / pr_auto_completed ……"""

    __tablename__ = "team_activity"
    __table_args__ = (Index("idx_team_activity_issue", "issue_id", "created_at"), {**_TABLE_ARGS})

    id: Mapped[str] = _id(primary=True)
    space_id: Mapped[str] = _id()
    issue_id: Mapped[str | None] = _id(nullable=True)
    actor_type: Mapped[str] = mapped_column(String(16), nullable=False)
    actor_id: Mapped[str] = _id()
    action: Mapped[str] = mapped_column(String(64), nullable=False)
    details_json: Mapped[Any] = mapped_column(JSON, nullable=False, default=dict)
    created_at: Mapped[str] = mapped_column(TS, nullable=False)


class TeamSubscriber(ControlBase):
    __tablename__ = "team_subscribers"
    __table_args__ = (Index("idx_team_subscribers_user", "user_id"), {**_TABLE_ARGS})

    issue_id: Mapped[str] = _id(primary=True)
    user_id: Mapped[str] = _id(primary=True)
    #: creator / assignee / commenter / mentioned / manual / autopilot / delegated
    reason: Mapped[str] = mapped_column(String(16), nullable=False)
    #: 退订墓碑；scope issue / subtree
    unsubscribed_at: Mapped[str | None] = mapped_column(TS, nullable=True)
    opt_out_scope: Mapped[str | None] = mapped_column(String(16), nullable=True)
    created_at: Mapped[str] = mapped_column(TS, nullable=False)


class TeamPin(ControlBase):
    __tablename__ = "team_pins"
    __table_args__ = (
        UniqueConstraint("space_id", "user_id", "item_type", "item_id", name="uq_team_pins"),
        {**_TABLE_ARGS},
    )

    id: Mapped[str] = _id(primary=True)
    space_id: Mapped[str] = _id()
    user_id: Mapped[str] = _id()
    #: issue / project / view（保存的任务视图）
    item_type: Mapped[str] = mapped_column(String(16), nullable=False)
    item_id: Mapped[str] = _id()
    position: Mapped[float] = mapped_column(Float, nullable=False, server_default=text("0"))
    created_at: Mapped[str] = mapped_column(TS, nullable=False)


# ---------------------------------------------------------------------------
# 5. 实时事件（带序号，供补漏）
# ---------------------------------------------------------------------------


class TeamEvent(ControlBase):
    __tablename__ = "team_events"
    __table_args__ = (
        Index("idx_team_events_space", "space_id", "seq"),
        Index("idx_team_events_user", "user_id", "seq"),
        {**_TABLE_ARGS},
    )

    seq: Mapped[int] = mapped_column(
        BigInteger().with_variant(Integer, "sqlite"), primary_key=True, autoincrement=True
    )
    #: 空间事件按成员资格分发；个人事件（收件箱、对话）只发给 user_id
    space_id: Mapped[str | None] = _id(nullable=True)
    user_id: Mapped[str | None] = _id(nullable=True)
    type: Mapped[str] = mapped_column(String(64), nullable=False)
    payload_json: Mapped[Any] = mapped_column(JSON, nullable=False, default=dict)
    actor_type: Mapped[str] = mapped_column(String(16), nullable=False, default="system")
    actor_id: Mapped[str] = mapped_column(ID, nullable=False, default="")
    created_at: Mapped[str] = mapped_column(TS, nullable=False)


# ---------------------------------------------------------------------------
# 6. 运行队列
# ---------------------------------------------------------------------------


class TeamRun(ControlBase):
    """数字员工的一次执行。状态机照 Multica agent_task_queue：
    deferred → queued → dispatched → (waiting_local_directory) → running →
    completed / failed / cancelled。"""

    __tablename__ = "team_runs"
    __table_args__ = (
        Index("idx_team_runs_employee_status", "employee_id", "status"),
        Index("idx_team_runs_issue", "issue_id", "created_at"),
        Index("idx_team_runs_status", "status", "node_id"),
        Index("idx_team_runs_chat", "chat_id"),
        {**_TABLE_ARGS},
    )

    id: Mapped[str] = _id(primary=True)
    space_id: Mapped[str] = _id()
    employee_id: Mapped[str] = _id()
    #: issue / chat / autopilot（仅运行） / quick_create
    kind: Mapped[str] = mapped_column(String(16), nullable=False, default="issue")
    issue_id: Mapped[str | None] = _id(nullable=True)
    chat_id: Mapped[str | None] = _id(nullable=True)
    autopilot_run_id: Mapped[str | None] = _id(nullable=True)
    status: Mapped[str] = mapped_column(String(32), nullable=False)
    priority: Mapped[int] = mapped_column(Integer, nullable=False, server_default=text("0"))
    #: assign / status / mention / thread_parent / conversation_continuation / issue_assignee /
    #: mention_squad_leader / wakeup / chat / autopilot / rerun / retry / quick_action / child_done
    trigger_source: Mapped[str] = mapped_column(String(32), nullable=False, default="assign")
    trigger_comment_id: Mapped[str | None] = _id(nullable=True)
    coalesced_comment_ids_json: Mapped[Any] = mapped_column(JSON, nullable=False, default=list)
    delivered_comment_ids_json: Mapped[Any] = mapped_column(JSON, nullable=False, default=list)
    #: 线程根（同一任务同一数字员工同一线程只允许一个 queued/dispatched）；赋值类为 ''
    comment_thread_id: Mapped[str] = mapped_column(ID, nullable=False, default="")
    trigger_summary: Mapped[str] = mapped_column(String(512), nullable=False, default="")
    handoff_note: Mapped[str] = mapped_column(Text, nullable=False, default="")
    #: {wakeup_id, wakeup_revision, wakeup_evidence, ...} 等变体
    context_json: Mapped[Any] = mapped_column(JSON, nullable=False, default=dict)
    is_leader: Mapped[bool] = mapped_column(Boolean, nullable=False, server_default=text("0"))
    squad_id: Mapped[str | None] = _id(nullable=True)
    #: 整条链最上游的人（Access 校验用）
    originator_user_id: Mapped[str | None] = _id(nullable=True)
    attempt: Mapped[int] = mapped_column(Integer, nullable=False, server_default=text("1"))
    max_attempts: Mapped[int] = mapped_column(Integer, nullable=False, server_default=text("2"))
    parent_run_id: Mapped[str | None] = _id(nullable=True)
    retry_of_run_id: Mapped[str | None] = _id(nullable=True)
    rerun_of_run_id: Mapped[str | None] = _id(nullable=True)
    force_fresh_session: Mapped[bool] = mapped_column(Boolean, nullable=False, server_default=text("0"))
    #: 执行时的引擎 / 模型（入队时取员工配置）
    engine: Mapped[str] = mapped_column(String(16), nullable=False)
    model: Mapped[str] = mapped_column(String(256), nullable=False, default="")
    node_id: Mapped[str | None] = _id(nullable=True)
    #: 节点上的 sess_* 会话行
    node_session_id: Mapped[str | None] = _id(nullable=True)
    #: 引擎原生会话 id（Claude SDK session / Codex thread），续接用
    session_id: Mapped[str | None] = mapped_column(String(256), nullable=True)
    retired_session_id: Mapped[str | None] = mapped_column(String(256), nullable=True)
    work_dir: Mapped[str | None] = mapped_column(String(1024), nullable=True)
    branch_name: Mapped[str | None] = mapped_column(String(256), nullable=True)
    #: in_place 资源的串行锁 key（同 key 同时只有一个 dispatched/running）
    lock_key: Mapped[str | None] = mapped_column(String(256), nullable=True)
    wait_reason: Mapped[str | None] = mapped_column(String(256), nullable=True)
    workflow_step: Mapped[str | None] = mapped_column(String(32), nullable=True)
    #: 开跑时任务快照，用于告诉数字员工「任务变了什么」
    issue_snapshot_json: Mapped[Any] = mapped_column(JSON, nullable=False, default=dict)
    result_output: Mapped[str] = mapped_column(Text, nullable=False, default="")
    failure_reason: Mapped[str | None] = mapped_column(String(64), nullable=True)
    error: Mapped[str | None] = mapped_column(Text, nullable=True)
    cancelled_by_type: Mapped[str | None] = mapped_column(String(16), nullable=True)
    cancelled_by_id: Mapped[str | None] = _id(nullable=True)
    input_tokens: Mapped[int] = mapped_column(BigInteger, nullable=False, server_default=text("0"))
    output_tokens: Mapped[int] = mapped_column(BigInteger, nullable=False, server_default=text("0"))
    cache_read_tokens: Mapped[int] = mapped_column(BigInteger, nullable=False, server_default=text("0"))
    cache_creation_tokens: Mapped[int] = mapped_column(BigInteger, nullable=False, server_default=text("0"))
    fire_at: Mapped[str | None] = mapped_column(TS, nullable=True)
    dispatched_at: Mapped[str | None] = mapped_column(TS, nullable=True)
    started_at: Mapped[str | None] = mapped_column(TS, nullable=True)
    completed_at: Mapped[str | None] = mapped_column(TS, nullable=True)
    last_seen_at: Mapped[str | None] = mapped_column(TS, nullable=True)
    created_at: Mapped[str] = mapped_column(TS, nullable=False)


class TeamRunMessage(ControlBase):
    """执行日志：每条工具调用、文字、报错，带序号可回放。"""

    __tablename__ = "team_run_messages"
    __table_args__ = {**_TABLE_ARGS}

    run_id: Mapped[str] = _id(primary=True)
    seq: Mapped[int] = mapped_column(Integer, primary_key=True)
    #: text / thinking / tool_use / tool_result / error / status
    type: Mapped[str] = mapped_column(String(32), nullable=False)
    tool: Mapped[str] = mapped_column(String(256), nullable=False, default="")
    call_id: Mapped[str] = mapped_column(String(256), nullable=False, default="")
    content: Mapped[str] = mapped_column(Text, nullable=False, default="")
    input_json: Mapped[Any] = mapped_column(JSON, nullable=True)
    output: Mapped[str] = mapped_column(Text, nullable=False, default="")
    created_at: Mapped[str] = mapped_column(TS, nullable=False)


class TeamRunSupplement(ControlBase):
    """插话：运行中人发的评论织进当前这一轮（Multica task_supplement）。"""

    __tablename__ = "team_run_supplements"
    __table_args__ = (Index("idx_team_run_supplements_run", "run_id", "status"), {**_TABLE_ARGS})

    id: Mapped[str] = _id(primary=True)
    run_id: Mapped[str] = _id()
    comment_id: Mapped[str] = _id()
    author_id: Mapped[str] = _id()
    author_name: Mapped[str] = mapped_column(String(256), nullable=False, default="")
    content: Mapped[str] = mapped_column(Text, nullable=False)
    #: pending / delivering / delivered / failed
    status: Mapped[str] = mapped_column(String(16), nullable=False, default="pending")
    failure_reason: Mapped[str | None] = mapped_column(String(64), nullable=True)
    attempt_count: Mapped[int] = mapped_column(Integer, nullable=False, server_default=text("0"))
    delivered_at: Mapped[str | None] = mapped_column(TS, nullable=True)
    created_at: Mapped[str] = mapped_column(TS, nullable=False)
    updated_at: Mapped[str] = mapped_column(TS, nullable=False)


class TeamRunToken(ControlBase):
    """一次运行的短期令牌，绑定（数字员工, 运行, 团队空间）。只存哈希。"""

    __tablename__ = "team_run_tokens"
    __table_args__ = (Index("idx_team_run_tokens_run", "run_id"), {**_TABLE_ARGS})

    token_hash: Mapped[str] = mapped_column(String(64), primary_key=True)
    run_id: Mapped[str] = _id()
    employee_id: Mapped[str] = _id()
    space_id: Mapped[str] = _id()
    expires_at: Mapped[str] = mapped_column(TS, nullable=False)
    revoked_at: Mapped[str | None] = mapped_column(TS, nullable=True)
    created_at: Mapped[str] = mapped_column(TS, nullable=False)


# ---------------------------------------------------------------------------
# 12. Skills
# ---------------------------------------------------------------------------


class TeamSkill(ControlBase):
    __tablename__ = "team_skills"
    __table_args__ = (UniqueConstraint("space_id", "name", name="uq_team_skills_name"), {**_TABLE_ARGS})

    id: Mapped[str] = _id(primary=True)
    space_id: Mapped[str] = _id()
    name: Mapped[str] = mapped_column(String(128), nullable=False)
    description: Mapped[str] = mapped_column(Text, nullable=False, default="")
    #: SKILL.md 正文（常见 50–200KB，MySQL 用 MEDIUMTEXT）
    content: Mapped[str] = mapped_column(_LONG_TEXT, nullable=False, default="")
    #: {"origin": {type, source_url, ...}}
    config_json: Mapped[Any] = mapped_column(JSON, nullable=False, default=dict)
    created_by: Mapped[str] = _id()
    created_at: Mapped[str] = mapped_column(TS, nullable=False)
    updated_at: Mapped[str] = mapped_column(TS, nullable=False)


class TeamSkillFile(ControlBase):
    __tablename__ = "team_skill_files"
    __table_args__ = (UniqueConstraint("skill_id", "path", name="uq_team_skill_files"), {**_TABLE_ARGS})

    id: Mapped[str] = _id(primary=True)
    skill_id: Mapped[str] = _id()
    path: Mapped[str] = mapped_column(String(512), nullable=False)
    content: Mapped[str] = mapped_column(_LONG_TEXT, nullable=False)
    created_at: Mapped[str] = mapped_column(TS, nullable=False)
    updated_at: Mapped[str] = mapped_column(TS, nullable=False)


class TeamSkillLabel(ControlBase):
    __tablename__ = "team_skill_labels"
    __table_args__ = (Index("idx_team_skill_labels_label", "label_id"), {**_TABLE_ARGS})

    skill_id: Mapped[str] = _id(primary=True)
    label_id: Mapped[str] = _id(primary=True)


class TeamEmployeeSkill(ControlBase):
    __tablename__ = "team_employee_skills"
    __table_args__ = (Index("idx_team_employee_skills_skill", "skill_id"), {**_TABLE_ARGS})

    employee_id: Mapped[str] = _id(primary=True)
    skill_id: Mapped[str] = _id(primary=True)
    enabled: Mapped[bool] = mapped_column(Boolean, nullable=False, server_default=text("1"))
    created_at: Mapped[str] = mapped_column(TS, nullable=False)


# ---------------------------------------------------------------------------
# 14. 小队
# ---------------------------------------------------------------------------


class TeamSquad(ControlBase):
    __tablename__ = "team_squads"
    __table_args__ = (Index("idx_team_squads_space", "space_id"), {**_TABLE_ARGS})

    id: Mapped[str] = _id(primary=True)
    space_id: Mapped[str] = _id()
    name: Mapped[str] = mapped_column(String(128), nullable=False)
    description: Mapped[str] = mapped_column(Text, nullable=False, default="")
    #: leader 必须是数字员工
    leader_id: Mapped[str] = _id()
    instructions: Mapped[str] = mapped_column(Text, nullable=False, default="")
    avatar: Mapped[str] = mapped_column(Text, nullable=False, default="")
    creator_id: Mapped[str] = _id()
    archived_at: Mapped[str | None] = mapped_column(TS, nullable=True)
    archived_by: Mapped[str | None] = _id(nullable=True)
    created_at: Mapped[str] = mapped_column(TS, nullable=False)
    updated_at: Mapped[str] = mapped_column(TS, nullable=False)


class TeamSquadMember(ControlBase):
    __tablename__ = "team_squad_members"
    __table_args__ = {**_TABLE_ARGS}

    squad_id: Mapped[str] = _id(primary=True)
    #: employee / member
    member_type: Mapped[str] = mapped_column(String(16), primary_key=True)
    member_id: Mapped[str] = _id(primary=True)
    role: Mapped[str] = mapped_column(String(256), nullable=False, default="")
    created_at: Mapped[str] = mapped_column(TS, nullable=False)


# ---------------------------------------------------------------------------
# 15. 工作流
# ---------------------------------------------------------------------------


class TeamWorkflow(ControlBase):
    __tablename__ = "team_workflows"
    __table_args__ = (Index("idx_team_workflows_space", "space_id"), {**_TABLE_ARGS})

    id: Mapped[str] = _id(primary=True)
    space_id: Mapped[str] = _id()
    name: Mapped[str] = mapped_column(String(64), nullable=False)
    description: Mapped[str] = mapped_column(String(256), nullable=False, default="")
    initial_status_key: Mapped[str] = mapped_column(String(32), nullable=False, default="todo")
    #: [{status_key, handler:{type: none|employee|member|project_lead, id?}, instructions?,
    #:   next_status_key?, back_status_key?}]
    steps_json: Mapped[Any] = mapped_column(JSON, nullable=False, default=list)
    is_default: Mapped[bool] = mapped_column(Boolean, nullable=False, server_default=text("0"))
    created_at: Mapped[str] = mapped_column(TS, nullable=False)
    updated_at: Mapped[str] = mapped_column(TS, nullable=False)


# ---------------------------------------------------------------------------
# 16. 快捷操作
# ---------------------------------------------------------------------------


class TeamQuickAction(ControlBase):
    __tablename__ = "team_quick_actions"
    __table_args__ = (Index("idx_team_quick_actions_space", "space_id"), {**_TABLE_ARGS})

    id: Mapped[str] = _id(primary=True)
    space_id: Mapped[str] = _id()
    name: Mapped[str] = mapped_column(String(32), nullable=False)
    description: Mapped[str] = mapped_column(String(200), nullable=False, default="")
    #: '' / employee / squad
    target_type: Mapped[str] = mapped_column(String(16), nullable=False, default="")
    target_id: Mapped[str | None] = _id(nullable=True)
    prompt: Mapped[str] = mapped_column(Text, nullable=False)
    #: private / public
    visibility: Mapped[str] = mapped_column(String(16), nullable=False, default="public")
    #: active / archived
    status: Mapped[str] = mapped_column(String(16), nullable=False, default="active")
    use_count: Mapped[int] = mapped_column(BigInteger, nullable=False, server_default=text("0"))
    last_used_at: Mapped[str | None] = mapped_column(TS, nullable=True)
    created_by: Mapped[str] = _id()
    created_at: Mapped[str] = mapped_column(TS, nullable=False)
    updated_at: Mapped[str] = mapped_column(TS, nullable=False)


# ---------------------------------------------------------------------------
# 17. 对话
# ---------------------------------------------------------------------------


class TeamChat(ControlBase):
    __tablename__ = "team_chats"
    __table_args__ = (Index("idx_team_chats_user", "space_id", "user_id"), {**_TABLE_ARGS})

    id: Mapped[str] = _id(primary=True)
    space_id: Mapped[str] = _id()
    employee_id: Mapped[str] = _id()
    #: 发起人，对话只有他看得见
    user_id: Mapped[str] = _id()
    title: Mapped[str] = mapped_column(String(256), nullable=False, default="")
    project_id: Mapped[str | None] = _id(nullable=True)
    session_id: Mapped[str | None] = mapped_column(String(256), nullable=True)
    work_dir: Mapped[str | None] = mapped_column(String(1024), nullable=True)
    #: active / archived
    status: Mapped[str] = mapped_column(String(16), nullable=False, default="active")
    pinned_at: Mapped[str | None] = mapped_column(TS, nullable=True)
    last_read_at: Mapped[str | None] = mapped_column(TS, nullable=True)
    created_at: Mapped[str] = mapped_column(TS, nullable=False)
    updated_at: Mapped[str] = mapped_column(TS, nullable=False)


class TeamChatMessage(ControlBase):
    __tablename__ = "team_chat_messages"
    __table_args__ = (Index("idx_team_chat_messages_chat", "chat_id", "created_at"), {**_TABLE_ARGS})

    id: Mapped[str] = _id(primary=True)
    chat_id: Mapped[str] = _id()
    #: user / assistant
    role: Mapped[str] = mapped_column(String(16), nullable=False)
    content: Mapped[str] = mapped_column(Text, nullable=False)
    run_id: Mapped[str | None] = _id(nullable=True)
    failure_reason: Mapped[str | None] = mapped_column(String(64), nullable=True)
    elapsed_ms: Mapped[int | None] = mapped_column(BigInteger, nullable=True)
    created_at: Mapped[str] = mapped_column(TS, nullable=False)


# ---------------------------------------------------------------------------
# 18. 自动化
# ---------------------------------------------------------------------------


class TeamAutopilot(ControlBase):
    __tablename__ = "team_autopilots"
    __table_args__ = (Index("idx_team_autopilots_space", "space_id"), {**_TABLE_ARGS})

    id: Mapped[str] = _id(primary=True)
    space_id: Mapped[str] = _id()
    title: Mapped[str] = mapped_column(String(256), nullable=False)
    #: Runbook
    description: Mapped[str] = mapped_column(Text, nullable=False, default="")
    #: employee / squad
    assignee_type: Mapped[str] = mapped_column(String(16), nullable=False, default="employee")
    assignee_id: Mapped[str] = _id()
    #: active / paused / archived
    status: Mapped[str] = mapped_column(String(16), nullable=False, default="active")
    #: create_issue / run_only
    execution_mode: Mapped[str] = mapped_column(String(16), nullable=False, default="create_issue")
    issue_title_template: Mapped[str] = mapped_column(String(256), nullable=False, default="")
    project_id: Mapped[str | None] = _id(nullable=True)
    pause_reason: Mapped[str | None] = mapped_column(String(64), nullable=True)
    subscriber_ids_json: Mapped[Any] = mapped_column(JSON, nullable=False, default=list)
    collaborator_ids_json: Mapped[Any] = mapped_column(JSON, nullable=False, default=list)
    created_by: Mapped[str] = _id()
    last_run_at: Mapped[str | None] = mapped_column(TS, nullable=True)
    created_at: Mapped[str] = mapped_column(TS, nullable=False)
    updated_at: Mapped[str] = mapped_column(TS, nullable=False)


class TeamAutopilotTrigger(ControlBase):
    __tablename__ = "team_autopilot_triggers"
    __table_args__ = (
        Index("idx_team_autopilot_triggers_ap", "autopilot_id"),
        Index("idx_team_autopilot_triggers_token", "webhook_token_hash"),
        {**_TABLE_ARGS},
    )

    id: Mapped[str] = _id(primary=True)
    autopilot_id: Mapped[str] = _id()
    #: schedule / webhook
    kind: Mapped[str] = mapped_column(String(16), nullable=False)
    enabled: Mapped[bool] = mapped_column(Boolean, nullable=False, server_default=text("1"))
    label: Mapped[str] = mapped_column(String(128), nullable=False, default="")
    cron_expression: Mapped[str] = mapped_column(String(128), nullable=False, default="")
    timezone: Mapped[str] = mapped_column(String(64), nullable=False, default="Asia/Shanghai")
    next_run_at: Mapped[str | None] = mapped_column(TS, nullable=True)
    last_planned_at: Mapped[str | None] = mapped_column(TS, nullable=True)
    #: webhook token 只存哈希；明文只在创建 / 轮换时返回一次
    webhook_token_hash: Mapped[str | None] = mapped_column(String(64), nullable=True)
    webhook_token_hint: Mapped[str] = mapped_column(String(16), nullable=False, default="")
    signing_secret: Mapped[str] = mapped_column(String(256), nullable=False, default="")
    #: [{"event": "...", "actions": [...]}]
    event_filters_json: Mapped[Any] = mapped_column(JSON, nullable=False, default=list)
    #: 以谁的身份触发（Access 校验用）
    created_by: Mapped[str] = _id()
    last_fired_at: Mapped[str | None] = mapped_column(TS, nullable=True)
    created_at: Mapped[str] = mapped_column(TS, nullable=False)
    updated_at: Mapped[str] = mapped_column(TS, nullable=False)


class TeamAutopilotRun(ControlBase):
    __tablename__ = "team_autopilot_runs"
    __table_args__ = (Index("idx_team_autopilot_runs_ap", "autopilot_id", "created_at"), {**_TABLE_ARGS})

    id: Mapped[str] = _id(primary=True)
    autopilot_id: Mapped[str] = _id()
    trigger_id: Mapped[str | None] = _id(nullable=True)
    #: schedule / manual / webhook
    source: Mapped[str] = mapped_column(String(16), nullable=False)
    #: issue_created / running / completed / failed / skipped
    status: Mapped[str] = mapped_column(String(16), nullable=False)
    issue_id: Mapped[str | None] = _id(nullable=True)
    run_id: Mapped[str | None] = _id(nullable=True)
    planned_at: Mapped[str | None] = mapped_column(TS, nullable=True)
    dedupe_key: Mapped[str | None] = mapped_column(String(256), nullable=True)
    event: Mapped[str] = mapped_column(String(256), nullable=False, default="")
    trigger_payload_json: Mapped[Any] = mapped_column(JSON, nullable=True)
    failure_reason: Mapped[str | None] = mapped_column(String(256), nullable=True)
    #: 重放出来的投递指向原投递（Multica webhook_delivery.replayed_from_delivery_id）
    replayed_from_id: Mapped[str | None] = _id(nullable=True)
    triggered_at: Mapped[str] = mapped_column(TS, nullable=False)
    completed_at: Mapped[str | None] = mapped_column(TS, nullable=True)
    created_at: Mapped[str] = mapped_column(TS, nullable=False)


# ---------------------------------------------------------------------------
# 19. 事件唤醒
# ---------------------------------------------------------------------------


class TeamWakeup(ControlBase):
    __tablename__ = "team_wakeups"
    __table_args__ = (
        Index("idx_team_wakeups_issue", "issue_id"),
        Index("idx_team_wakeups_due", "enabled", "next_fire_at"),
        {**_TABLE_ARGS},
    )

    id: Mapped[str] = _id(primary=True)
    space_id: Mapped[str] = _id()
    issue_id: Mapped[str] = _id()
    #: 目标数字员工（系统规则 child_done 为空，触发时按父任务负责人定）
    employee_id: Mapped[str | None] = _id(nullable=True)
    #: 登记的人（系统规则为空）
    created_by: Mapped[str | None] = _id(nullable=True)
    source_run_id: Mapped[str | None] = _id(nullable=True)
    parent_comment_id: Mapped[str | None] = _id(nullable=True)
    instruction: Mapped[str] = mapped_column(Text, nullable=False)
    #: event / at / every / cron
    kind: Mapped[str] = mapped_column(String(16), nullable=False)
    #: once / continuous
    mode: Mapped[str] = mapped_column(String(16), nullable=False)
    event_types_json: Mapped[Any] = mapped_column(JSON, nullable=False, default=list)
    filter_actor_type: Mapped[str | None] = mapped_column(String(16), nullable=True)
    filter_actor_id: Mapped[str | None] = _id(nullable=True)
    filter_employee_id: Mapped[str | None] = _id(nullable=True)
    filter_run_id: Mapped[str | None] = _id(nullable=True)
    interval_seconds: Mapped[int | None] = mapped_column(BigInteger, nullable=True)
    cron_expression: Mapped[str | None] = mapped_column(String(128), nullable=True)
    timezone: Mapped[str] = mapped_column(String(64), nullable=False, default="UTC")
    next_fire_at: Mapped[str | None] = mapped_column(TS, nullable=True)
    #: 条件：{type: issue_field|children_done|pull_request|other_issue, ...}
    condition_json: Mapped[Any] = mapped_column(JSON, nullable=True)
    condition_state: Mapped[str] = mapped_column(String(256), nullable=False, default="")
    enabled: Mapped[bool] = mapped_column(Boolean, nullable=False, server_default=text("1"))
    disabled_at: Mapped[str | None] = mapped_column(TS, nullable=True)
    expires_at: Mapped[str | None] = mapped_column(TS, nullable=True)
    expiry_seconds: Mapped[int | None] = mapped_column(BigInteger, nullable=True)
    #: wake / end
    on_timeout: Mapped[str | None] = mapped_column(String(8), nullable=True)
    timed_out_at: Mapped[str | None] = mapped_column(TS, nullable=True)
    #: child_done
    system_rule: Mapped[str | None] = mapped_column(String(32), nullable=True)
    max_fires: Mapped[int | None] = mapped_column(Integer, nullable=True)
    fire_count: Mapped[int] = mapped_column(Integer, nullable=False, server_default=text("0"))
    #: max_fires / loop / rate
    paused_reason: Mapped[str | None] = mapped_column(String(16), nullable=True)
    revision: Mapped[int] = mapped_column(BigInteger, nullable=False, server_default=text("1"))
    last_run_id: Mapped[str | None] = _id(nullable=True)
    last_error: Mapped[str | None] = mapped_column(Text, nullable=True)
    last_checkin_note: Mapped[str | None] = mapped_column(String(512), nullable=True)
    created_at: Mapped[str] = mapped_column(TS, nullable=False)
    updated_at: Mapped[str] = mapped_column(TS, nullable=False)


class TeamWakeupReceipt(ControlBase):
    __tablename__ = "team_wakeup_receipts"
    __table_args__ = (Index("idx_team_wakeup_receipts_pending", "wakeup_id", "processed_at"), {**_TABLE_ARGS})

    id: Mapped[str] = _id(primary=True)
    wakeup_id: Mapped[str] = _id()
    revision: Mapped[int] = mapped_column(BigInteger, nullable=False)
    event_type: Mapped[str] = mapped_column(String(64), nullable=False)
    coalesced_count: Mapped[int] = mapped_column(Integer, nullable=False, server_default=text("1"))
    payload_json: Mapped[Any] = mapped_column(JSON, nullable=False, default=dict)
    run_id: Mapped[str | None] = _id(nullable=True)
    processed_at: Mapped[str | None] = mapped_column(TS, nullable=True)
    created_at: Mapped[str] = mapped_column(TS, nullable=False)


# ---------------------------------------------------------------------------
# 20. 收件箱与通知偏好
# ---------------------------------------------------------------------------


class TeamInboxItem(ControlBase):
    __tablename__ = "team_inbox"
    __table_args__ = (Index("idx_team_inbox_recipient", "recipient_id", "archived", "created_at"), {**_TABLE_ARGS})

    id: Mapped[str] = _id(primary=True)
    space_id: Mapped[str] = _id()
    recipient_id: Mapped[str] = _id()
    type: Mapped[str] = mapped_column(String(32), nullable=False)
    #: action_required / attention / info
    severity: Mapped[str] = mapped_column(String(16), nullable=False, default="info")
    issue_id: Mapped[str | None] = _id(nullable=True)
    title: Mapped[str] = mapped_column(String(512), nullable=False)
    body: Mapped[str] = mapped_column(Text, nullable=False, default="")
    actor_type: Mapped[str | None] = mapped_column(String(16), nullable=True)
    actor_id: Mapped[str | None] = _id(nullable=True)
    details_json: Mapped[Any] = mapped_column(JSON, nullable=False, default=dict)
    read: Mapped[bool] = mapped_column(Boolean, nullable=False, server_default=text("0"))
    archived: Mapped[bool] = mapped_column(Boolean, nullable=False, server_default=text("0"))
    created_at: Mapped[str] = mapped_column(TS, nullable=False)


class TeamNotificationPreference(ControlBase):
    __tablename__ = "team_notification_prefs"
    __table_args__ = {**_TABLE_ARGS}

    space_id: Mapped[str] = _id(primary=True)
    user_id: Mapped[str] = _id(primary=True)
    #: {assignments|status_changes|comments|mentions|updates|agent_activity: all|muted}
    prefs_json: Mapped[Any] = mapped_column(JSON, nullable=False, default=dict)
    updated_at: Mapped[str] = mapped_column(TS, nullable=False)


# ---------------------------------------------------------------------------
# 22. Git 代码托管（GitLab）
# ---------------------------------------------------------------------------


class TeamVcsConnection(ControlBase):
    __tablename__ = "team_vcs_connections"
    __table_args__ = (Index("idx_team_vcs_connections_space", "space_id"), {**_TABLE_ARGS})

    id: Mapped[str] = _id(primary=True)
    space_id: Mapped[str] = _id()
    #: gitlab
    provider: Mapped[str] = mapped_column(String(16), nullable=False, default="gitlab")
    instance_url: Mapped[str] = mapped_column(String(1024), nullable=False)
    account_login: Mapped[str] = mapped_column(String(256), nullable=False, default="")
    access_token: Mapped[str] = mapped_column(Text, nullable=False, default="")
    webhook_secret_hash: Mapped[str] = mapped_column(String(64), nullable=False, default="")
    connected_by: Mapped[str] = _id()
    created_at: Mapped[str] = mapped_column(TS, nullable=False)
    updated_at: Mapped[str] = mapped_column(TS, nullable=False)


class TeamPullRequest(ControlBase):
    __tablename__ = "team_pull_requests"
    __table_args__ = (
        UniqueConstraint("connection_id", "repo", "number", name="uq_team_pull_requests"),
        {**_TABLE_ARGS},
    )

    id: Mapped[str] = _id(primary=True)
    space_id: Mapped[str] = _id()
    connection_id: Mapped[str] = _id()
    #: path_with_namespace
    repo: Mapped[str] = mapped_column(String(512), nullable=False)
    number: Mapped[int] = mapped_column(Integer, nullable=False)
    title: Mapped[str] = mapped_column(String(1024), nullable=False, default="")
    body: Mapped[str] = mapped_column(Text, nullable=False, default="")
    #: open / draft / merged / closed
    state: Mapped[str] = mapped_column(String(16), nullable=False, default="open")
    html_url: Mapped[str] = mapped_column(String(2048), nullable=False, default="")
    branch: Mapped[str] = mapped_column(String(512), nullable=False, default="")
    head_sha: Mapped[str] = mapped_column(String(64), nullable=False, default="")
    author_login: Mapped[str] = mapped_column(String(256), nullable=False, default="")
    #: passed / failed / pending / ''
    ci_state: Mapped[str] = mapped_column(String(16), nullable=False, default="")
    ci_url: Mapped[str] = mapped_column(String(2048), nullable=False, default="")
    #: ci_state 属于哪个 commit（只在等于 head_sha 时展示）与流水线时间（乱序保护）
    ci_sha: Mapped[str] = mapped_column(String(64), nullable=False, default="")
    ci_updated_at: Mapped[str | None] = mapped_column(TS, nullable=True)
    merged_at: Mapped[str | None] = mapped_column(TS, nullable=True)
    pr_updated_at: Mapped[str | None] = mapped_column(TS, nullable=True)
    created_at: Mapped[str] = mapped_column(TS, nullable=False)
    updated_at: Mapped[str] = mapped_column(TS, nullable=False)


class TeamIssuePullRequest(ControlBase):
    __tablename__ = "team_issue_pull_requests"
    __table_args__ = (Index("idx_team_issue_prs_pr", "pull_request_id"), {**_TABLE_ARGS})

    issue_id: Mapped[str] = _id(primary=True)
    pull_request_id: Mapped[str] = _id(primary=True)
    #: system（自动关联）/ member（手动）
    linked_by_type: Mapped[str] = mapped_column(String(16), nullable=False, default="system")
    linked_by_id: Mapped[str] = mapped_column(ID, nullable=False, default="")
    close_intent: Mapped[bool] = mapped_column(Boolean, nullable=False, server_default=text("0"))
    #: 移除关联后不再自动关联
    excluded: Mapped[bool] = mapped_column(Boolean, nullable=False, server_default=text("0"))
    linked_at: Mapped[str] = mapped_column(TS, nullable=False)
