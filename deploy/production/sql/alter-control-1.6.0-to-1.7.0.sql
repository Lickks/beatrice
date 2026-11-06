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
--     team_pull_requests 新增 conflicted / conflict_sha / conflict_checked_at  MR 合并冲突结论（唤醒条件「有合并冲突」用）；存量为未冲突、无结论，下一轮扫描补上
--     team_runs 新增索引 (space_id, completed_at) / (space_id, created_at)、team_attachments 新增索引 (chat_message_id)
--       用量统计按结束 / 创建时间分两段走索引，对话列表批量取附件不再全表扫；只加索引，不改数据
--   加列带默认值或可空，不改存量数据；删掉的两列只记了当时安装用的引擎和模型，没有别处在读。
--
-- 说明
--   先查 information_schema，列已存在（或已删）就跳过，重复跑不会报错。CP 启动时也会自动补齐。
--   执行前请备份；回滚 = 删掉本文件新增的列，并按 1.6.0 的 init-schema-control.sql 加回 engine / model。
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
--   SELECT COUNT(*) FROM information_schema.COLUMNS
--    WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'team_pull_requests'
--      AND COLUMN_NAME IN ('conflicted', 'conflict_sha', 'conflict_checked_at'); -- 应为 3
--   SELECT COUNT(*) FROM information_schema.TABLES
--    WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'team_issue_unread'; -- 应为 1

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

CREATE TABLE IF NOT EXISTS team_issue_unread (
    user_id VARCHAR(64) NOT NULL,
    issue_id VARCHAR(64) NOT NULL,
    created_at VARCHAR(40) NOT NULL,
    PRIMARY KEY (user_id, issue_id),
    KEY idx_team_issue_unread_issue (issue_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- 存量命名工作流归到所在空间最早的 owner / admin（加入时间最早）；Default 不归任何人。只回填还没 owner 的行，可重入。
UPDATE team_workflows SET owner_id = (
    SELECT m.user_id FROM team_members m
    WHERE m.space_id = team_workflows.space_id AND m.role IN ('owner', 'admin')
    ORDER BY m.created_at, m.user_id LIMIT 1)
WHERE is_default = 0 AND owner_id IS NULL;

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

INSERT INTO schema_meta(component, version, updated_at)
VALUES ('control-plane', 14, UTC_TIMESTAMP())
ON DUPLICATE KEY UPDATE version = VALUES(version), updated_at = VALUES(updated_at);

