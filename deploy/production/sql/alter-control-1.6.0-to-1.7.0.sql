-- Control Plane 表结构升级：1.6.0 → 1.7.0。schema 版本不变（仍为 14）。
--
-- 对哪个库执行
--   beatrice_control（或现场给 CP 起的独立库名）。**不要对 Node 库执行。**
--
-- 何时执行
--   已有 1.6.0 环境升级到 1.7.0 应用镜像之前或之后都可以，执行一次即可。
--   新环境不用执行：init-schema-control.sql 已经是本版。
--
-- 改了什么
--   团队协作（Team 模式）· 团队模板：
--     team_templates 新增 version            模板版本号，「发布新版本」时加 1；存量模板为 1
--     team_templates 新增 source_ids_json    发布时在来源团队空间选了哪些对象；存量模板为空
--     team_template_installs 新增 template_version  装的是第几版；存量记录为 1
--     team_template_installs 新增 status / undone_at / undone_by  安装能撤销；存量记录为 installed
--     team_template_installs 删掉 engine / model    改成每名数字员工各选引擎和模型，这两列不再写入
--     team_chat_messages 新增 failure_dismissed_at  用户忽略这条失败回复的时间；存量为空（未忽略）
--     team_workflows 新增 owner_id                   工作流的 owner（建它的成员）；存量命名工作流回填为所在空间最早的 owner / admin，Default 为空
--     新表 team_issue_unread                          任务对成员未读（数字员工跑完的任务，侧栏圆点用）；存量为空，不会有任务亮起来
--     team_employees 新增 ssh_enabled / docs_enabled  数字员工的「SSH 工具」「文档工具」开关（员工设置里改）；存量员工为开
--     team_employees 新增 number、team_spaces 新增 employee_counter  数字员工工号（空间内顺序发、不回收，Git 分支名用它）；
--       存量员工按建档时间在各自空间里从 1 补号
--     team_issues 新增 archived_at                    任务归档时间（已结束的任务能归档，默认列表和搜索不显示）；存量为空（未归档）
--     team_pull_requests 新增 conflicted / conflict_sha / conflict_checked_at  MR 合并冲突结论（唤醒条件「有合并冲突」用）；存量为未冲突、无结论，下一轮扫描补上
--     team_runs 新增索引 (space_id, completed_at) / (space_id, created_at)、team_attachments 新增索引 (chat_message_id)
--     team_chat_event_batches 新增 compacted         这一轮的事件批次后台已合并过；存量为 0，CP 后台每分钟合并一批已结束的轮次
--       （编辑重发、回滚、分叉读整段对话历史时，对象存储往返从每轮几百次降到一两次）
--     新表 team_chat_event_trash                      合并掉的旧事件对象，10 分钟后由 CP 删掉；存量为空
--       用量统计按结束 / 创建时间分两段走索引，对话列表批量取附件不再全表扫；只加索引，不改数据
--   团队协作 · 目标重做（ADR-0032）：
--     team_goals 新增 verifier_confirmed_at / verifier_confirmed_by / ladder_level / no_progress /
--       best_passed / next_iteration_at / idle_level / pending_reasons_json / verified_at /
--       last_digest_at / budget_warned_at；删掉复盘、停滞、计划确认、连续失败、合并审批开关等 16 列
--     team_goal_checks 新增 metric_json / protects_json / metric_value / best_metric
--     新表 team_goal_iterations / team_goal_check_results / team_goal_ledger；删表 team_goal_key_results / team_goal_kr_changes
--     team_goal_updates 删掉进展汇报的 6 列
--     存量目标：状态改名（planning→drafting、active→running、in_review→verified）；
--       关键结果转成人工检查（已达标的标通过）；计划文本转成一条里程碑；进展汇报转成账本里的尝试记录；stop_when 并进 constraints
--     team_goals 删掉 parent_id 和索引 idx_team_goals_parent  不再有子目标；存量子目标变成独立目标，没设额度的沿用最近一级上级的额度上限
--     team_goals 删掉委托单的 scope / constraints / scope_project_ids_json / protected_paths_json / ssh_hosts_json /
--       contract_version；删表 team_goal_contract_versions  范围和约束并进描述；目标上的「不许改的文件」并进它的第一条命令检查的
--       protects（没有命令检查的写进描述）；涉及的项目改从检查和任务推出；SSH 主机只由员工自己配的主机决定；时间线里
--       「委托单已修改」改成「目标已修改」
--   账号 · LDAP / AD 登录：
--     users 新增 ldap_username 和唯一键 uq_control_users_ldap_username  绑定的域账号；存量为空，照旧用本地密码登录
--   管理端 · 空间清理：
--     新表 space_cleanup_orders                       清理单与每个目标（账号或节点数据目录）的结果；存量为空。清理规则存在 platform_settings
--       （space.cleanup.rules / space.cleanup.rule_state），没存过时用内置的默认规则
--   其余加列带默认值或可空，不改存量数据；team_template_installs 删掉的两列只记了当时安装用的引擎和模型，没有别处在读。
--
-- 说明
--   先查 information_schema，列已存在（或已删）就跳过，重复跑不会报错。CP 启动时也会自动补齐。
--   执行前请备份；回滚 = 删掉本文件新增的列和表，并按 1.6.0 的 init-schema-control.sql 加回 engine / model。
--
-- 校验
--   SELECT COUNT(*) FROM information_schema.COLUMNS
--    WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'team_templates'
--      AND COLUMN_NAME IN ('version', 'source_ids_json');                    -- 应为 2
--   SELECT COUNT(*) FROM information_schema.COLUMNS
--    WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'team_template_installs'
--      AND COLUMN_NAME IN ('template_version', 'status', 'undone_at', 'undone_by'); -- 应为 4
--   SELECT COUNT(*) FROM information_schema.COLUMNS
--    WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'team_template_installs'
--      AND COLUMN_NAME IN ('engine', 'model');                                -- 应为 0
--   SELECT COUNT(*) FROM information_schema.COLUMNS
--    WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'team_employees'
--      AND COLUMN_NAME IN ('ssh_enabled', 'docs_enabled');                    -- 应为 2
--   SELECT COUNT(*) FROM team_employees WHERE number = 0;                    -- 应为 0
--   SELECT COUNT(*) FROM information_schema.COLUMNS
--    WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'team_issues' AND COLUMN_NAME = 'archived_at'; -- 应为 1
--   SELECT COUNT(*) FROM information_schema.COLUMNS
--    WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'team_pull_requests'
--      AND COLUMN_NAME IN ('conflicted', 'conflict_sha', 'conflict_checked_at'); -- 应为 3
--   SELECT COUNT(*) FROM information_schema.TABLES
--    WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'team_issue_unread'; -- 应为 1
--   SELECT COUNT(*) FROM information_schema.COLUMNS
--    WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'team_chat_event_batches' AND COLUMN_NAME = 'compacted'; -- 应为 1
--   SELECT COUNT(*) FROM information_schema.TABLES
--    WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'team_chat_event_trash'; -- 应为 1
--   SELECT COUNT(*) FROM information_schema.COLUMNS
--    WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'users' AND COLUMN_NAME = 'ldap_username'; -- 应为 1
--   SELECT COUNT(*) FROM information_schema.TABLES
--    WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'space_cleanup_orders'; -- 应为 1

SET @db := DATABASE();

SET @stmt := IF(
    (SELECT COUNT(*) FROM information_schema.COLUMNS
     WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'team_templates' AND COLUMN_NAME = 'version') = 0,
    'ALTER TABLE team_templates ADD COLUMN version INTEGER NOT NULL DEFAULT 1 AFTER install_count',
    'DO 0'
);
PREPARE s FROM @stmt; EXECUTE s; DEALLOCATE PREPARE s;

SET @stmt := IF(
    (SELECT COUNT(*) FROM information_schema.COLUMNS
     WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'team_templates' AND COLUMN_NAME = 'source_ids_json') = 0,
    'ALTER TABLE team_templates ADD COLUMN source_ids_json JSON NULL AFTER version',
    'DO 0'
);
PREPARE s FROM @stmt; EXECUTE s; DEALLOCATE PREPARE s;

SET @stmt := IF(
    (SELECT COUNT(*) FROM information_schema.COLUMNS
     WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'team_template_installs' AND COLUMN_NAME = 'template_version') = 0,
    'ALTER TABLE team_template_installs ADD COLUMN template_version INTEGER NOT NULL DEFAULT 1 AFTER installed_by',
    'DO 0'
);
PREPARE s FROM @stmt; EXECUTE s; DEALLOCATE PREPARE s;

SET @stmt := IF(
    (SELECT COUNT(*) FROM information_schema.COLUMNS
     WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'team_template_installs' AND COLUMN_NAME = 'status') = 0,
    'ALTER TABLE team_template_installs ADD COLUMN status VARCHAR(16) NOT NULL DEFAULT ''installed'' AFTER created_json',
    'DO 0'
);
PREPARE s FROM @stmt; EXECUTE s; DEALLOCATE PREPARE s;

SET @stmt := IF(
    (SELECT COUNT(*) FROM information_schema.COLUMNS
     WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'team_template_installs' AND COLUMN_NAME = 'undone_at') = 0,
    'ALTER TABLE team_template_installs ADD COLUMN undone_at VARCHAR(40) NULL AFTER status',
    'DO 0'
);
PREPARE s FROM @stmt; EXECUTE s; DEALLOCATE PREPARE s;

SET @stmt := IF(
    (SELECT COUNT(*) FROM information_schema.COLUMNS
     WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'team_template_installs' AND COLUMN_NAME = 'undone_by') = 0,
    'ALTER TABLE team_template_installs ADD COLUMN undone_by VARCHAR(64) NULL AFTER undone_at',
    'DO 0'
);
PREPARE s FROM @stmt; EXECUTE s; DEALLOCATE PREPARE s;

SET @stmt := IF(
    (SELECT COUNT(*) FROM information_schema.COLUMNS
     WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'team_template_installs' AND COLUMN_NAME = 'engine') = 1,
    'ALTER TABLE team_template_installs DROP COLUMN engine',
    'DO 0'
);
PREPARE s FROM @stmt; EXECUTE s; DEALLOCATE PREPARE s;

SET @stmt := IF(
    (SELECT COUNT(*) FROM information_schema.COLUMNS
     WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'team_template_installs' AND COLUMN_NAME = 'model') = 1,
    'ALTER TABLE team_template_installs DROP COLUMN model',
    'DO 0'
);
PREPARE s FROM @stmt; EXECUTE s; DEALLOCATE PREPARE s;

SET @stmt := IF(
    (SELECT COUNT(*) FROM information_schema.COLUMNS
     WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'team_chat_messages' AND COLUMN_NAME = 'failure_dismissed_at') = 0,
    'ALTER TABLE team_chat_messages ADD COLUMN failure_dismissed_at VARCHAR(40) NULL AFTER failure_reason',
    'DO 0'
);
PREPARE s FROM @stmt; EXECUTE s; DEALLOCATE PREPARE s;

SET @stmt := IF(
    (SELECT COUNT(*) FROM information_schema.COLUMNS
     WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'team_workflows' AND COLUMN_NAME = 'owner_id') = 0,
    'ALTER TABLE team_workflows ADD COLUMN owner_id VARCHAR(64) NULL AFTER is_default',
    'DO 0'
);
PREPARE s FROM @stmt; EXECUTE s; DEALLOCATE PREPARE s;

SET @stmt := IF(
    (SELECT COUNT(*) FROM information_schema.COLUMNS
     WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'team_pull_requests' AND COLUMN_NAME = 'conflicted') = 0,
    'ALTER TABLE team_pull_requests ADD COLUMN conflicted BOOL NOT NULL DEFAULT 0 AFTER ci_updated_at',
    'DO 0'
);
PREPARE s FROM @stmt; EXECUTE s; DEALLOCATE PREPARE s;

SET @stmt := IF(
    (SELECT COUNT(*) FROM information_schema.COLUMNS
     WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'team_pull_requests' AND COLUMN_NAME = 'conflict_sha') = 0,
    'ALTER TABLE team_pull_requests ADD COLUMN conflict_sha VARCHAR(64) NULL AFTER conflicted',
    'DO 0'
);
PREPARE s FROM @stmt; EXECUTE s; DEALLOCATE PREPARE s;

SET @stmt := IF(
    (SELECT COUNT(*) FROM information_schema.COLUMNS
     WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'team_pull_requests' AND COLUMN_NAME = 'conflict_checked_at') = 0,
    'ALTER TABLE team_pull_requests ADD COLUMN conflict_checked_at VARCHAR(40) NULL AFTER conflict_sha',
    'DO 0'
);
PREPARE s FROM @stmt; EXECUTE s; DEALLOCATE PREPARE s;

SET @stmt := IF(
    (SELECT COUNT(*) FROM information_schema.COLUMNS
     WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'team_employees' AND COLUMN_NAME = 'ssh_enabled') = 0,
    'ALTER TABLE team_employees ADD COLUMN ssh_enabled BOOL NOT NULL DEFAULT 1 AFTER memory_enabled',
    'DO 0'
);
PREPARE s FROM @stmt; EXECUTE s; DEALLOCATE PREPARE s;

SET @stmt := IF(
    (SELECT COUNT(*) FROM information_schema.COLUMNS
     WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'team_employees' AND COLUMN_NAME = 'docs_enabled') = 0,
    'ALTER TABLE team_employees ADD COLUMN docs_enabled BOOL NOT NULL DEFAULT 1 AFTER ssh_enabled',
    'DO 0'
);
PREPARE s FROM @stmt; EXECUTE s; DEALLOCATE PREPARE s;

SET @stmt := IF(
    (SELECT COUNT(*) FROM information_schema.COLUMNS
     WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'team_issues' AND COLUMN_NAME = 'archived_at') = 0,
    'ALTER TABLE team_issues ADD COLUMN archived_at VARCHAR(40) NULL AFTER pr_auto_complete_disabled',
    'DO 0'
);
PREPARE s FROM @stmt; EXECUTE s; DEALLOCATE PREPARE s;

CREATE TABLE IF NOT EXISTS team_issue_unread (
    user_id VARCHAR(64) NOT NULL,
    issue_id VARCHAR(64) NOT NULL,
    created_at VARCHAR(40) NOT NULL,
    PRIMARY KEY (user_id, issue_id),
    KEY idx_team_issue_unread_issue (issue_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

SET @stmt := IF(
    (SELECT COUNT(*) FROM information_schema.COLUMNS
     WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'team_chat_event_batches' AND COLUMN_NAME = 'compacted') = 0,
    'ALTER TABLE team_chat_event_batches ADD COLUMN compacted BOOL NOT NULL DEFAULT 0 AFTER visible_output',
    'DO 0'
);
PREPARE s FROM @stmt; EXECUTE s; DEALLOCATE PREPARE s;

CREATE TABLE IF NOT EXISTS team_chat_event_trash (
    id VARCHAR(64) NOT NULL,
    object_key VARCHAR(512) NOT NULL,
    delete_after VARCHAR(40) NOT NULL,
    PRIMARY KEY (id),
    KEY idx_team_chat_event_trash_due (delete_after)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS token_quota_resets (
    id VARCHAR(64) PRIMARY KEY COMMENT '重置记录 ID',
    user_id VARCHAR(64) NOT NULL COMMENT '被重置的账号 ID',
    username VARCHAR(128) NOT NULL COMMENT '重置当时的用户名',
    node_id VARCHAR(64) NOT NULL COMMENT '账号当时的归属节点',
    used_before BIGINT NOT NULL COMMENT '重置前本档已用 token',
    limit_tokens BIGINT NULL COMMENT '当时生效的 5 小时上限；NULL 表示不限',
    window_start VARCHAR(40) NULL COMMENT '被重置那一档的起点；NULL 表示当时没有窗口',
    resets_at BIGINT NULL COMMENT '那一档的重置时刻（epoch 秒）',
    client_ip VARCHAR(64) NULL COMMENT '发起重置的管理端 IP',
    created_at VARCHAR(40) NOT NULL COMMENT '重置时间',
    KEY idx_token_quota_resets_created (created_at),
    KEY idx_token_quota_resets_user (user_id, created_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='管理员重置 5 小时 token 额度用量的记录';

CREATE TABLE IF NOT EXISTS space_cleanup_orders (
    id VARCHAR(64) PRIMARY KEY COMMENT '清理单 ID',
    source VARCHAR(16) NOT NULL COMMENT 'manual（按清理项目）/ browse（按路径）/ rule（清理规则触发）',
    rule_id VARCHAR(128) NULL COMMENT '触发它的清理规则 ID',
    status VARCHAR(16) NOT NULL DEFAULT 'running' COMMENT 'running / done / partial / failed / cancelled',
    targets_json JSON NOT NULL COMMENT '目标：[{user_id, items | paths} | {node_id, paths}]',
    results_json JSON NULL COMMENT '每个目标（账号或节点数据目录）的结果：清掉、跳过、失败的路径和释放字节',
    freed_bytes BIGINT NOT NULL DEFAULT 0 COMMENT '已释放字节合计',
    cancel_requested TINYINT(1) NOT NULL DEFAULT 0 COMMENT '管理员已请求取消；下一个目标开始前生效',
    error_text TEXT NULL COMMENT '整单失败原因（如控制面重启中断）',
    client_ip VARCHAR(64) NULL COMMENT '发起请求的管理端 IP；规则触发为 rule',
    created_at VARCHAR(40) NOT NULL COMMENT '创建时间',
    finished_at VARCHAR(40) NULL COMMENT '结束时间；NULL 表示仍在跑',
    KEY idx_space_orders_created (created_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='管理端空间清理单与每个目标的结果';

-- 存量命名工作流归到所在空间最早的 owner / admin（加入时间最早）；Default 不归任何人。只回填还没 owner 的行，可重入。
UPDATE team_workflows SET owner_id = (
    SELECT m.user_id FROM team_members m
    WHERE m.space_id = team_workflows.space_id AND m.role IN ('owner', 'admin')
    ORDER BY m.created_at, m.user_id LIMIT 1)
WHERE is_default = 0 AND owner_id IS NULL;

-- 数字员工工号（ADR-0034）：存量员工按建档时间在各自空间里从 1 发号（删掉的也占号），计数器停在最大号。
-- 只给还是 0 的行发号、只动还是 0 的计数器，可重入。
SET @stmt := IF(
    (SELECT COUNT(*) FROM information_schema.COLUMNS
     WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'team_spaces' AND COLUMN_NAME = 'employee_counter') = 0,
    'ALTER TABLE team_spaces ADD COLUMN employee_counter INTEGER NOT NULL DEFAULT 0 AFTER issue_counter',
    'DO 0'
);
PREPARE s FROM @stmt; EXECUTE s; DEALLOCATE PREPARE s;

SET @stmt := IF(
    (SELECT COUNT(*) FROM information_schema.COLUMNS
     WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'team_employees' AND COLUMN_NAME = 'number') = 0,
    'ALTER TABLE team_employees ADD COLUMN number INTEGER NOT NULL DEFAULT 0 AFTER owner_id',
    'DO 0'
);
PREPARE s FROM @stmt; EXECUTE s; DEALLOCATE PREPARE s;

UPDATE team_employees e
JOIN (SELECT user_id, ROW_NUMBER() OVER (PARTITION BY space_id ORDER BY created_at, user_id) AS n
      FROM team_employees) r ON r.user_id = e.user_id
SET e.number = r.n
WHERE e.number = 0;

UPDATE team_spaces s SET employee_counter = (
    SELECT COALESCE(MAX(e.number), 0) FROM team_employees e WHERE e.space_id = s.id)
WHERE employee_counter = 0;

ALTER TABLE team_employee_revisions MODIFY COLUMN action VARCHAR(32) NOT NULL;

-- 用量统计与对话列表的索引（只加索引，不动列；已存在就跳过，可重入）
SET @stmt := IF((SELECT COUNT(*) FROM information_schema.STATISTICS
  WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'team_runs'
    AND INDEX_NAME = 'idx_team_runs_space_completed') = 0,
  'ALTER TABLE team_runs ADD KEY idx_team_runs_space_completed (space_id, completed_at)',
  'DO 0');
PREPARE s FROM @stmt; EXECUTE s; DEALLOCATE PREPARE s;

SET @stmt := IF((SELECT COUNT(*) FROM information_schema.STATISTICS
  WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'team_runs'
    AND INDEX_NAME = 'idx_team_runs_space_created') = 0,
  'ALTER TABLE team_runs ADD KEY idx_team_runs_space_created (space_id, created_at)',
  'DO 0');
PREPARE s FROM @stmt; EXECUTE s; DEALLOCATE PREPARE s;

SET @stmt := IF((SELECT COUNT(*) FROM information_schema.STATISTICS
  WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'team_attachments'
    AND INDEX_NAME = 'idx_team_attachments_chat_message') = 0,
  'ALTER TABLE team_attachments ADD KEY idx_team_attachments_chat_message (chat_message_id)',
  'DO 0');
PREPARE s FROM @stmt; EXECUTE s; DEALLOCATE PREPARE s;

-- ---- 目标重做（ADR-0032）：判据驱动的闭环、工作账本、换路阶梯 ----
-- 先加新列、建新表，再在旧列还在时迁存量数据（@goal_old），最后删旧列旧表。整段可重入。
SET @stmt := IF(
    (SELECT COUNT(*) FROM information_schema.COLUMNS
     WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'team_goals' AND COLUMN_NAME = 'verifier_confirmed_at') = 0,
    'ALTER TABLE team_goals ADD COLUMN verifier_confirmed_at VARCHAR(40)',
    'DO 0'
);
PREPARE s FROM @stmt; EXECUTE s; DEALLOCATE PREPARE s;

SET @stmt := IF(
    (SELECT COUNT(*) FROM information_schema.COLUMNS
     WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'team_goals' AND COLUMN_NAME = 'verifier_confirmed_by') = 0,
    'ALTER TABLE team_goals ADD COLUMN verifier_confirmed_by VARCHAR(64)',
    'DO 0'
);
PREPARE s FROM @stmt; EXECUTE s; DEALLOCATE PREPARE s;

SET @stmt := IF(
    (SELECT COUNT(*) FROM information_schema.COLUMNS
     WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'team_goals' AND COLUMN_NAME = 'ladder_level') = 0,
    'ALTER TABLE team_goals ADD COLUMN ladder_level INTEGER NOT NULL DEFAULT 0',
    'DO 0'
);
PREPARE s FROM @stmt; EXECUTE s; DEALLOCATE PREPARE s;

SET @stmt := IF(
    (SELECT COUNT(*) FROM information_schema.COLUMNS
     WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'team_goals' AND COLUMN_NAME = 'no_progress') = 0,
    'ALTER TABLE team_goals ADD COLUMN no_progress INTEGER NOT NULL DEFAULT 0',
    'DO 0'
);
PREPARE s FROM @stmt; EXECUTE s; DEALLOCATE PREPARE s;

SET @stmt := IF(
    (SELECT COUNT(*) FROM information_schema.COLUMNS
     WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'team_goals' AND COLUMN_NAME = 'best_passed') = 0,
    'ALTER TABLE team_goals ADD COLUMN best_passed INTEGER NOT NULL DEFAULT 0',
    'DO 0'
);
PREPARE s FROM @stmt; EXECUTE s; DEALLOCATE PREPARE s;

SET @stmt := IF(
    (SELECT COUNT(*) FROM information_schema.COLUMNS
     WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'team_goals' AND COLUMN_NAME = 'next_iteration_at') = 0,
    'ALTER TABLE team_goals ADD COLUMN next_iteration_at VARCHAR(40)',
    'DO 0'
);
PREPARE s FROM @stmt; EXECUTE s; DEALLOCATE PREPARE s;

SET @stmt := IF(
    (SELECT COUNT(*) FROM information_schema.COLUMNS
     WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'team_goals' AND COLUMN_NAME = 'idle_level') = 0,
    'ALTER TABLE team_goals ADD COLUMN idle_level INTEGER NOT NULL DEFAULT 0',
    'DO 0'
);
PREPARE s FROM @stmt; EXECUTE s; DEALLOCATE PREPARE s;

SET @stmt := IF(
    (SELECT COUNT(*) FROM information_schema.COLUMNS
     WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'team_goals' AND COLUMN_NAME = 'pending_reasons_json') = 0,
    'ALTER TABLE team_goals ADD COLUMN pending_reasons_json JSON',
    'DO 0'
);
PREPARE s FROM @stmt; EXECUTE s; DEALLOCATE PREPARE s;

SET @stmt := IF(
    (SELECT COUNT(*) FROM information_schema.COLUMNS
     WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'team_goals' AND COLUMN_NAME = 'verified_at') = 0,
    'ALTER TABLE team_goals ADD COLUMN verified_at VARCHAR(40)',
    'DO 0'
);
PREPARE s FROM @stmt; EXECUTE s; DEALLOCATE PREPARE s;

SET @stmt := IF(
    (SELECT COUNT(*) FROM information_schema.COLUMNS
     WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'team_goals' AND COLUMN_NAME = 'last_digest_at') = 0,
    'ALTER TABLE team_goals ADD COLUMN last_digest_at VARCHAR(40)',
    'DO 0'
);
PREPARE s FROM @stmt; EXECUTE s; DEALLOCATE PREPARE s;

SET @stmt := IF(
    (SELECT COUNT(*) FROM information_schema.COLUMNS
     WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'team_goals' AND COLUMN_NAME = 'budget_warned_at') = 0,
    'ALTER TABLE team_goals ADD COLUMN budget_warned_at VARCHAR(40)',
    'DO 0'
);
PREPARE s FROM @stmt; EXECUTE s; DEALLOCATE PREPARE s;

SET @stmt := IF(
    (SELECT COUNT(*) FROM information_schema.COLUMNS
     WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'team_goal_checks' AND COLUMN_NAME = 'metric_json') = 0,
    'ALTER TABLE team_goal_checks ADD COLUMN metric_json JSON',
    'DO 0'
);
PREPARE s FROM @stmt; EXECUTE s; DEALLOCATE PREPARE s;

SET @stmt := IF(
    (SELECT COUNT(*) FROM information_schema.COLUMNS
     WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'team_goal_checks' AND COLUMN_NAME = 'protects_json') = 0,
    'ALTER TABLE team_goal_checks ADD COLUMN protects_json JSON',
    'DO 0'
);
PREPARE s FROM @stmt; EXECUTE s; DEALLOCATE PREPARE s;

SET @stmt := IF(
    (SELECT COUNT(*) FROM information_schema.COLUMNS
     WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'team_goal_checks' AND COLUMN_NAME = 'metric_value') = 0,
    'ALTER TABLE team_goal_checks ADD COLUMN metric_value DOUBLE',
    'DO 0'
);
PREPARE s FROM @stmt; EXECUTE s; DEALLOCATE PREPARE s;

SET @stmt := IF(
    (SELECT COUNT(*) FROM information_schema.COLUMNS
     WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'team_goal_checks' AND COLUMN_NAME = 'best_metric') = 0,
    'ALTER TABLE team_goal_checks ADD COLUMN best_metric DOUBLE',
    'DO 0'
);
PREPARE s FROM @stmt; EXECUTE s; DEALLOCATE PREPARE s;

CREATE TABLE IF NOT EXISTS team_goal_iterations (
	id VARCHAR(64) NOT NULL, 
	goal_id VARCHAR(64) NOT NULL, 
	space_id VARCHAR(64) NOT NULL, 
	seq INTEGER NOT NULL, 
	`role` VARCHAR(16) NOT NULL, 
	run_id VARCHAR(64), 
	reasons_json JSON NOT NULL, 
	phase VARCHAR(16) NOT NULL, 
	passed INTEGER, 
	total INTEGER, 
	progress BOOL, 
	regressed_json JSON NOT NULL, 
	ladder_level INTEGER NOT NULL DEFAULT 0, 
	ledger_missing BOOL NOT NULL DEFAULT 0, 
	tokens BIGINT NOT NULL DEFAULT 0, 
	started_at VARCHAR(40) NOT NULL, 
	finished_at VARCHAR(40), 
	PRIMARY KEY (id), 
	KEY idx_team_goal_iterations_goal (goal_id, seq)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS team_goal_check_results (
	id VARCHAR(64) NOT NULL, 
	goal_id VARCHAR(64) NOT NULL, 
	space_id VARCHAR(64) NOT NULL, 
	check_id VARCHAR(64) NOT NULL, 
	iteration_id VARCHAR(64), 
	merge_request_id VARCHAR(64), 
	purpose VARCHAR(16) NOT NULL, 
	state VARCHAR(16) NOT NULL, 
	exit_code INTEGER, 
	metric_value DOUBLE, 
	ref VARCHAR(256) NOT NULL, 
	output TEXT NOT NULL, 
	created_at VARCHAR(40) NOT NULL, 
	PRIMARY KEY (id), 
	KEY idx_team_goal_check_results_check (check_id, created_at), 
	KEY idx_team_goal_check_results_goal (goal_id, created_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS team_goal_ledger (
	id VARCHAR(64) NOT NULL, 
	goal_id VARCHAR(64) NOT NULL, 
	space_id VARCHAR(64) NOT NULL, 
	kind VARCHAR(16) NOT NULL, 
	title VARCHAR(512) NOT NULL, 
	detail TEXT NOT NULL, 
	status VARCHAR(16) NOT NULL, 
	parent_id VARCHAR(64), 
	position DOUBLE NOT NULL DEFAULT 0, 
	options_json JSON NOT NULL, 
	default_choice TEXT NOT NULL, 
	answer TEXT NOT NULL, 
	answered_by VARCHAR(64), 
	answered_at VARCHAR(40), 
	iteration_id VARCHAR(64), 
	author_type VARCHAR(16) NOT NULL, 
	author_id VARCHAR(64) NOT NULL, 
	created_at VARCHAR(40) NOT NULL, 
	updated_at VARCHAR(40) NOT NULL, 
	PRIMARY KEY (id), 
	KEY idx_team_goal_ledger_goal (goal_id, kind, created_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

SET @goal_old := (SELECT COUNT(*) FROM information_schema.COLUMNS
    WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'team_goals' AND COLUMN_NAME = 'require_plan_confirm');
SET @now := DATE_FORMAT(UTC_TIMESTAMP(), '%Y-%m-%dT%H:%i:%s+00:00');

-- 状态改名；确认计划 → 确认判据；闭环状态从零开始
SET @stmt := IF(@goal_old > 0, 'UPDATE team_goals SET status = CASE status WHEN ''planning'' THEN ''drafting'' WHEN ''active'' THEN ''running'' WHEN ''in_review'' THEN ''verified'' ELSE status END, verifier_confirmed_at = plan_confirmed_at, verifier_confirmed_by = plan_confirmed_by, verified_at = submitted_at, next_iteration_at = NULL, ladder_level = 0, no_progress = 0, best_passed = 0, idle_level = 0, pending_reasons_json = JSON_ARRAY()', 'DO 0');
PREPARE s FROM @stmt; EXECUTE s; DEALLOCATE PREPARE s;

-- 员工自报的停止条件并进约束
SET @stmt := IF(@goal_old > 0, 'UPDATE team_goals SET constraints = CONCAT_WS(CHAR(10), NULLIF(TRIM(constraints), ''''), CONCAT(''Stop and ask when: '', TRIM(stop_when))) WHERE TRIM(COALESCE(stop_when, '''')) <> ''''', 'DO 0');
PREPARE s FROM @stmt; EXECUTE s; DEALLOCATE PREPARE s;

-- 计划文本 → 一条里程碑
SET @stmt := IF(@goal_old > 0, 'INSERT INTO team_goal_ledger (id, goal_id, space_id, kind, title, detail, status, position, options_json, default_choice, answer, author_type, author_id, created_at, updated_at) SELECT CONCAT(''tgl'', REPLACE(UUID(), ''-'', '''')), id, space_id, ''milestone'', ''Plan'', plan, ''doing'', 0, JSON_ARRAY(), '''', '''', ''system'', '''', @now, @now FROM team_goals WHERE TRIM(COALESCE(plan, '''')) <> ''''', 'DO 0');
PREPARE s FROM @stmt; EXECUTE s; DEALLOCATE PREPARE s;

-- 每条关键结果 → 一条人工检查（已达标的标通过）
SET @stmt := IF((SELECT COUNT(*) FROM information_schema.TABLES WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'team_goal_key_results') = 1,
    'INSERT INTO team_goal_checks (id, goal_id, space_id, kind, name, command, project_id, timeout_seconds, position, state, output, ref, protects_json, created_at, updated_at) SELECT CONCAT(''tgck'', REPLACE(UUID(), ''-'', '''')), goal_id, space_id, ''manual'', LEFT(CONCAT(name, '' '', CASE comparator WHEN ''lte'' THEN ''<='' WHEN ''eq'' THEN ''='' ELSE ''>='' END, '' '', TRIM(TRAILING ''.'' FROM TRIM(TRAILING ''0'' FROM CAST(target_value AS DECIMAL(30,6)))), unit), 256), '''', NULL, 600, 1000 + position, CASE WHEN (comparator = ''lte'' AND current_value <= target_value) OR (comparator = ''eq'' AND ABS(current_value - target_value) < 1e-9) OR (comparator NOT IN (''lte'', ''eq'') AND current_value >= target_value) THEN ''passed'' ELSE ''pending'' END, '''', '''', JSON_ARRAY(), @now, @now FROM team_goal_key_results',
    'DO 0'
);
PREPARE s FROM @stmt; EXECUTE s; DEALLOCATE PREPARE s;

-- 进展汇报 → 账本里的尝试记录；时间线只留留言和系统记录
SET @stmt := IF(
    (SELECT COUNT(*) FROM information_schema.COLUMNS
     WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'team_goal_updates' AND COLUMN_NAME = 'achievements') = 1,
    'INSERT INTO team_goal_ledger (id, goal_id, space_id, kind, title, detail, status, position, options_json, default_choice, answer, author_type, author_id, created_at, updated_at) SELECT CONCAT(''tgl'', REPLACE(UUID(), ''-'', '''')), goal_id, space_id, ''attempt'', LEFT(COALESCE(NULLIF(content, ''''), NULLIF(achievements, ''''), ''Report''), 512), CONCAT_WS(CHAR(10), IF(TRIM(COALESCE(achievements, '''')) <> '''', CONCAT(''Done: '', TRIM(achievements)), NULL), IF(TRIM(COALESCE(next_steps, '''')) <> '''', CONCAT(''Next: '', TRIM(next_steps)), NULL), IF(TRIM(COALESCE(abandoned, '''')) <> '''', CONCAT(''Dropped: '', TRIM(abandoned)), NULL)), ''partial'', 0, JSON_ARRAY(), '''', '''', ''system'', '''', created_at, created_at FROM team_goal_updates WHERE kind = ''report''',
    'DO 0'
);
PREPARE s FROM @stmt; EXECUTE s; DEALLOCATE PREPARE s;

DELETE FROM team_goal_updates WHERE kind = 'report';
UPDATE team_goal_checks SET protects_json = JSON_ARRAY() WHERE protects_json IS NULL;

-- 子目标变成独立目标：没设额度的沿用最近一级上级的额度上限（跑 4 遍覆盖 4 层）
SET @goal_parent := (SELECT COUNT(*) FROM information_schema.COLUMNS
    WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'team_goals' AND COLUMN_NAME = 'parent_id');
SET @stmt := IF(@goal_parent > 0, 'UPDATE team_goals c JOIN team_goals p ON c.parent_id = p.id SET c.token_budget = p.token_budget WHERE c.token_budget IS NULL AND p.token_budget IS NOT NULL', 'DO 0');
PREPARE s FROM @stmt; EXECUTE s; DEALLOCATE PREPARE s;
SET @stmt := IF(@goal_parent > 0, 'UPDATE team_goals c JOIN team_goals p ON c.parent_id = p.id SET c.token_budget = p.token_budget WHERE c.token_budget IS NULL AND p.token_budget IS NOT NULL', 'DO 0');
PREPARE s FROM @stmt; EXECUTE s; DEALLOCATE PREPARE s;
SET @stmt := IF(@goal_parent > 0, 'UPDATE team_goals c JOIN team_goals p ON c.parent_id = p.id SET c.token_budget = p.token_budget WHERE c.token_budget IS NULL AND p.token_budget IS NOT NULL', 'DO 0');
PREPARE s FROM @stmt; EXECUTE s; DEALLOCATE PREPARE s;
SET @stmt := IF(@goal_parent > 0, 'UPDATE team_goals c JOIN team_goals p ON c.parent_id = p.id SET c.token_budget = p.token_budget WHERE c.token_budget IS NULL AND p.token_budget IS NOT NULL', 'DO 0');
PREPARE s FROM @stmt; EXECUTE s; DEALLOCATE PREPARE s;

SET @stmt := IF((SELECT COUNT(*) FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'team_goals' AND INDEX_NAME = 'idx_team_goals_parent') > 0,
    'DROP INDEX idx_team_goals_parent ON team_goals', 'DO 0');
PREPARE s FROM @stmt; EXECUTE s; DEALLOCATE PREPARE s;

SET @stmt := IF(@goal_parent > 0, 'ALTER TABLE team_goals DROP COLUMN parent_id', 'DO 0');
PREPARE s FROM @stmt; EXECUTE s; DEALLOCATE PREPARE s;

-- 委托单并进目标：范围、约束并进描述；不许改的文件并进第一条命令检查的 protects（没有命令检查的写进描述）
SET @goal_contract := (SELECT COUNT(*) FROM information_schema.COLUMNS
    WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'team_goals' AND COLUMN_NAME = 'scope');
SET @stmt := IF(@goal_contract > 0, 'UPDATE team_goals g SET description = CONCAT_WS(CHAR(10, 10), NULLIF(TRIM(description), ''''), IF(TRIM(COALESCE(scope, '''')) <> '''', CONCAT(''Scope: '', TRIM(scope)), NULL), IF(TRIM(COALESCE(constraints, '''')) <> '''', CONCAT(''Constraints: '', TRIM(constraints)), NULL), IF(JSON_LENGTH(COALESCE(protected_paths_json, JSON_ARRAY())) > 0 AND NOT EXISTS (SELECT 1 FROM team_goal_checks c WHERE c.goal_id = g.id AND c.kind = ''command''), CONCAT(''Protected files: '', REPLACE(SUBSTRING(CAST(protected_paths_json AS CHAR), 3, CHAR_LENGTH(CAST(protected_paths_json AS CHAR)) - 4), ''", "'', '', '')), NULL)) WHERE TRIM(COALESCE(scope, '''')) <> '''' OR TRIM(COALESCE(constraints, '''')) <> '''' OR (JSON_LENGTH(COALESCE(protected_paths_json, JSON_ARRAY())) > 0 AND NOT EXISTS (SELECT 1 FROM team_goal_checks c WHERE c.goal_id = g.id AND c.kind = ''command''))', 'DO 0');
PREPARE s FROM @stmt; EXECUTE s; DEALLOCATE PREPARE s;
DROP TEMPORARY TABLE IF EXISTS tmp_goal_first_check;
CREATE TEMPORARY TABLE tmp_goal_first_check AS
    SELECT c.goal_id, MIN(c.id) AS check_id FROM team_goal_checks c
    JOIN (SELECT goal_id, MIN(position) AS p FROM team_goal_checks WHERE kind = 'command' GROUP BY goal_id) f
      ON f.goal_id = c.goal_id AND f.p = c.position
    WHERE c.kind = 'command'
    GROUP BY c.goal_id;
SET @stmt := IF(@goal_contract > 0, 'UPDATE team_goal_checks c JOIN tmp_goal_first_check f ON f.check_id = c.id JOIN team_goals g ON g.id = f.goal_id SET c.protects_json = JSON_MERGE_PRESERVE(COALESCE(c.protects_json, JSON_ARRAY()), g.protected_paths_json) WHERE JSON_LENGTH(COALESCE(g.protected_paths_json, JSON_ARRAY())) > 0', 'DO 0');
PREPARE s FROM @stmt; EXECUTE s; DEALLOCATE PREPARE s;
DROP TEMPORARY TABLE tmp_goal_first_check;
UPDATE team_goal_updates SET event = 'goal_changed', content = SUBSTRING(content, LOCATE(': ', content) + 2)
    WHERE event = 'contract_updated';
DROP TABLE IF EXISTS team_goal_contract_versions;

SET @stmt := IF(
    (SELECT COUNT(*) FROM information_schema.COLUMNS
     WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'team_goals' AND COLUMN_NAME = 'scope') = 1,
    'ALTER TABLE team_goals DROP COLUMN scope',
    'DO 0'
);
PREPARE s FROM @stmt; EXECUTE s; DEALLOCATE PREPARE s;

SET @stmt := IF(
    (SELECT COUNT(*) FROM information_schema.COLUMNS
     WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'team_goals' AND COLUMN_NAME = 'constraints') = 1,
    'ALTER TABLE team_goals DROP COLUMN constraints',
    'DO 0'
);
PREPARE s FROM @stmt; EXECUTE s; DEALLOCATE PREPARE s;

SET @stmt := IF(
    (SELECT COUNT(*) FROM information_schema.COLUMNS
     WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'team_goals' AND COLUMN_NAME = 'scope_project_ids_json') = 1,
    'ALTER TABLE team_goals DROP COLUMN scope_project_ids_json',
    'DO 0'
);
PREPARE s FROM @stmt; EXECUTE s; DEALLOCATE PREPARE s;

SET @stmt := IF(
    (SELECT COUNT(*) FROM information_schema.COLUMNS
     WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'team_goals' AND COLUMN_NAME = 'protected_paths_json') = 1,
    'ALTER TABLE team_goals DROP COLUMN protected_paths_json',
    'DO 0'
);
PREPARE s FROM @stmt; EXECUTE s; DEALLOCATE PREPARE s;

SET @stmt := IF(
    (SELECT COUNT(*) FROM information_schema.COLUMNS
     WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'team_goals' AND COLUMN_NAME = 'ssh_hosts_json') = 1,
    'ALTER TABLE team_goals DROP COLUMN ssh_hosts_json',
    'DO 0'
);
PREPARE s FROM @stmt; EXECUTE s; DEALLOCATE PREPARE s;

SET @stmt := IF(
    (SELECT COUNT(*) FROM information_schema.COLUMNS
     WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'team_goals' AND COLUMN_NAME = 'contract_version') = 1,
    'ALTER TABLE team_goals DROP COLUMN contract_version',
    'DO 0'
);
PREPARE s FROM @stmt; EXECUTE s; DEALLOCATE PREPARE s;

SET @stmt := IF(
    (SELECT COUNT(*) FROM information_schema.COLUMNS
     WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'team_goals' AND COLUMN_NAME = 'merge_policy') = 1,
    'ALTER TABLE team_goals DROP COLUMN merge_policy',
    'DO 0'
);
PREPARE s FROM @stmt; EXECUTE s; DEALLOCATE PREPARE s;

SET @stmt := IF(
    (SELECT COUNT(*) FROM information_schema.COLUMNS
     WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'team_goals' AND COLUMN_NAME = 'auto_achieve') = 1,
    'ALTER TABLE team_goals DROP COLUMN auto_achieve',
    'DO 0'
);
PREPARE s FROM @stmt; EXECUTE s; DEALLOCATE PREPARE s;

SET @stmt := IF((SELECT COUNT(*) FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'team_goals' AND INDEX_NAME = 'idx_team_goals_review') > 0,
    'DROP INDEX idx_team_goals_review ON team_goals', 'DO 0');
PREPARE s FROM @stmt; EXECUTE s; DEALLOCATE PREPARE s;

SET @stmt := IF((SELECT COUNT(*) FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'team_goals' AND INDEX_NAME = 'idx_team_goals_loop') = 0,
    'CREATE INDEX idx_team_goals_loop ON team_goals (status, next_iteration_at)', 'DO 0');
PREPARE s FROM @stmt; EXECUTE s; DEALLOCATE PREPARE s;

SET @stmt := IF(
    (SELECT COUNT(*) FROM information_schema.COLUMNS
     WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'team_goals' AND COLUMN_NAME = 'review_interval_seconds') = 1,
    'ALTER TABLE team_goals DROP COLUMN review_interval_seconds',
    'DO 0'
);
PREPARE s FROM @stmt; EXECUTE s; DEALLOCATE PREPARE s;

SET @stmt := IF(
    (SELECT COUNT(*) FROM information_schema.COLUMNS
     WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'team_goals' AND COLUMN_NAME = 'require_plan_confirm') = 1,
    'ALTER TABLE team_goals DROP COLUMN require_plan_confirm',
    'DO 0'
);
PREPARE s FROM @stmt; EXECUTE s; DEALLOCATE PREPARE s;

SET @stmt := IF(
    (SELECT COUNT(*) FROM information_schema.COLUMNS
     WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'team_goals' AND COLUMN_NAME = 'plan') = 1,
    'ALTER TABLE team_goals DROP COLUMN plan',
    'DO 0'
);
PREPARE s FROM @stmt; EXECUTE s; DEALLOCATE PREPARE s;

SET @stmt := IF(
    (SELECT COUNT(*) FROM information_schema.COLUMNS
     WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'team_goals' AND COLUMN_NAME = 'plan_submitted_at') = 1,
    'ALTER TABLE team_goals DROP COLUMN plan_submitted_at',
    'DO 0'
);
PREPARE s FROM @stmt; EXECUTE s; DEALLOCATE PREPARE s;

SET @stmt := IF(
    (SELECT COUNT(*) FROM information_schema.COLUMNS
     WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'team_goals' AND COLUMN_NAME = 'plan_confirmed_at') = 1,
    'ALTER TABLE team_goals DROP COLUMN plan_confirmed_at',
    'DO 0'
);
PREPARE s FROM @stmt; EXECUTE s; DEALLOCATE PREPARE s;

SET @stmt := IF(
    (SELECT COUNT(*) FROM information_schema.COLUMNS
     WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'team_goals' AND COLUMN_NAME = 'plan_confirmed_by') = 1,
    'ALTER TABLE team_goals DROP COLUMN plan_confirmed_by',
    'DO 0'
);
PREPARE s FROM @stmt; EXECUTE s; DEALLOCATE PREPARE s;

SET @stmt := IF(
    (SELECT COUNT(*) FROM information_schema.COLUMNS
     WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'team_goals' AND COLUMN_NAME = 'unchanged_reviews') = 1,
    'ALTER TABLE team_goals DROP COLUMN unchanged_reviews',
    'DO 0'
);
PREPARE s FROM @stmt; EXECUTE s; DEALLOCATE PREPARE s;

SET @stmt := IF(
    (SELECT COUNT(*) FROM information_schema.COLUMNS
     WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'team_goals' AND COLUMN_NAME = 'stalled_at') = 1,
    'ALTER TABLE team_goals DROP COLUMN stalled_at',
    'DO 0'
);
PREPARE s FROM @stmt; EXECUTE s; DEALLOCATE PREPARE s;

SET @stmt := IF(
    (SELECT COUNT(*) FROM information_schema.COLUMNS
     WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'team_goals' AND COLUMN_NAME = 'next_review_at') = 1,
    'ALTER TABLE team_goals DROP COLUMN next_review_at',
    'DO 0'
);
PREPARE s FROM @stmt; EXECUTE s; DEALLOCATE PREPARE s;

SET @stmt := IF(
    (SELECT COUNT(*) FROM information_schema.COLUMNS
     WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'team_goals' AND COLUMN_NAME = 'last_review_at') = 1,
    'ALTER TABLE team_goals DROP COLUMN last_review_at',
    'DO 0'
);
PREPARE s FROM @stmt; EXECUTE s; DEALLOCATE PREPARE s;

SET @stmt := IF(
    (SELECT COUNT(*) FROM information_schema.COLUMNS
     WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'team_goals' AND COLUMN_NAME = 'due_reminded_at') = 1,
    'ALTER TABLE team_goals DROP COLUMN due_reminded_at',
    'DO 0'
);
PREPARE s FROM @stmt; EXECUTE s; DEALLOCATE PREPARE s;

SET @stmt := IF(
    (SELECT COUNT(*) FROM information_schema.COLUMNS
     WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'team_goals' AND COLUMN_NAME = 'fail_limit') = 1,
    'ALTER TABLE team_goals DROP COLUMN fail_limit',
    'DO 0'
);
PREPARE s FROM @stmt; EXECUTE s; DEALLOCATE PREPARE s;

SET @stmt := IF(
    (SELECT COUNT(*) FROM information_schema.COLUMNS
     WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'team_goals' AND COLUMN_NAME = 'stop_when') = 1,
    'ALTER TABLE team_goals DROP COLUMN stop_when',
    'DO 0'
);
PREPARE s FROM @stmt; EXECUTE s; DEALLOCATE PREPARE s;

SET @stmt := IF(
    (SELECT COUNT(*) FROM information_schema.COLUMNS
     WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'team_goals' AND COLUMN_NAME = 'consecutive_failures') = 1,
    'ALTER TABLE team_goals DROP COLUMN consecutive_failures',
    'DO 0'
);
PREPARE s FROM @stmt; EXECUTE s; DEALLOCATE PREPARE s;

SET @stmt := IF(
    (SELECT COUNT(*) FROM information_schema.COLUMNS
     WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'team_goals' AND COLUMN_NAME = 'require_merge_approval') = 1,
    'ALTER TABLE team_goals DROP COLUMN require_merge_approval',
    'DO 0'
);
PREPARE s FROM @stmt; EXECUTE s; DEALLOCATE PREPARE s;

SET @stmt := IF(
    (SELECT COUNT(*) FROM information_schema.COLUMNS
     WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'team_goals' AND COLUMN_NAME = 'submitted_at') = 1,
    'ALTER TABLE team_goals DROP COLUMN submitted_at',
    'DO 0'
);
PREPARE s FROM @stmt; EXECUTE s; DEALLOCATE PREPARE s;

SET @stmt := IF(
    (SELECT COUNT(*) FROM information_schema.COLUMNS
     WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'team_goal_updates' AND COLUMN_NAME = 'achievements') = 1,
    'ALTER TABLE team_goal_updates DROP COLUMN achievements',
    'DO 0'
);
PREPARE s FROM @stmt; EXECUTE s; DEALLOCATE PREPARE s;

SET @stmt := IF(
    (SELECT COUNT(*) FROM information_schema.COLUMNS
     WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'team_goal_updates' AND COLUMN_NAME = 'next_steps') = 1,
    'ALTER TABLE team_goal_updates DROP COLUMN next_steps',
    'DO 0'
);
PREPARE s FROM @stmt; EXECUTE s; DEALLOCATE PREPARE s;

SET @stmt := IF(
    (SELECT COUNT(*) FROM information_schema.COLUMNS
     WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'team_goal_updates' AND COLUMN_NAME = 'risks') = 1,
    'ALTER TABLE team_goal_updates DROP COLUMN risks',
    'DO 0'
);
PREPARE s FROM @stmt; EXECUTE s; DEALLOCATE PREPARE s;

SET @stmt := IF(
    (SELECT COUNT(*) FROM information_schema.COLUMNS
     WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'team_goal_updates' AND COLUMN_NAME = 'decisions_json') = 1,
    'ALTER TABLE team_goal_updates DROP COLUMN decisions_json',
    'DO 0'
);
PREPARE s FROM @stmt; EXECUTE s; DEALLOCATE PREPARE s;

SET @stmt := IF(
    (SELECT COUNT(*) FROM information_schema.COLUMNS
     WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'team_goal_updates' AND COLUMN_NAME = 'kr_changes_json') = 1,
    'ALTER TABLE team_goal_updates DROP COLUMN kr_changes_json',
    'DO 0'
);
PREPARE s FROM @stmt; EXECUTE s; DEALLOCATE PREPARE s;

SET @stmt := IF(
    (SELECT COUNT(*) FROM information_schema.COLUMNS
     WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'team_goal_updates' AND COLUMN_NAME = 'abandoned') = 1,
    'ALTER TABLE team_goal_updates DROP COLUMN abandoned',
    'DO 0'
);
PREPARE s FROM @stmt; EXECUTE s; DEALLOCATE PREPARE s;

DROP TABLE IF EXISTS team_goal_kr_changes;
DROP TABLE IF EXISTS team_goal_key_results;

INSERT INTO schema_meta(component, version, updated_at)
VALUES ('control-plane', 14, UTC_TIMESTAMP())
ON DUPLICATE KEY UPDATE version = VALUES(version), updated_at = VALUES(updated_at);

SET @stmt := IF(
    (SELECT COUNT(*) FROM information_schema.COLUMNS
     WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'users' AND COLUMN_NAME = 'ldap_username') = 0,
    'ALTER TABLE users ADD COLUMN ldap_username VARCHAR(128) NULL AFTER last_login_at, ADD UNIQUE KEY uq_control_users_ldap_username (ldap_username)',
    'DO 0'
);
PREPARE s FROM @stmt; EXECUTE s; DEALLOCATE PREPARE s;
