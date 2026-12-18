-- 控制面 2.2.0 升级到 2.3.0。保持全平台停写，备份后执行。

CREATE TABLE IF NOT EXISTS operator_migration_batches (
    id VARCHAR(64) PRIMARY KEY,
    target_node_id VARCHAR(64) NOT NULL,
    state VARCHAR(16) NOT NULL,
    request_hash VARCHAR(64) NOT NULL,
    items JSON NOT NULL,
    created_at VARCHAR(40) NOT NULL,
    finished_at VARCHAR(40) NULL,
    KEY idx_migration_batches_target_state (target_node_id, state),
    KEY idx_migration_batches_created (created_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

-- 团队代码托管和 GitHub 合并请求。
-- BEGIN TEAM GITHUB VCS

SET @db := DATABASE();

SET @stmt := IF(EXISTS (SELECT 1 FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'team_pull_requests' AND COLUMN_NAME = 'provider'), 'DO 0', 'ALTER TABLE team_pull_requests ADD COLUMN provider VARCHAR(16) NOT NULL DEFAULT ''gitlab''');
PREPARE s FROM @stmt; EXECUTE s; DEALLOCATE PREPARE s;

SET @stmt := IF(EXISTS (SELECT 1 FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'team_pull_requests' AND COLUMN_NAME = 'github_repo_id'), 'DO 0', 'ALTER TABLE team_pull_requests ADD COLUMN github_repo_id BIGINT');
PREPARE s FROM @stmt; EXECUTE s; DEALLOCATE PREPARE s;

SET @stmt := IF(EXISTS (SELECT 1 FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'team_pull_requests' AND COLUMN_NAME = 'github_private'), 'DO 0', 'ALTER TABLE team_pull_requests ADD COLUMN github_private BOOL NOT NULL DEFAULT 0');
PREPARE s FROM @stmt; EXECUTE s; DEALLOCATE PREPARE s;

SET @stmt := IF(EXISTS (SELECT 1 FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'team_pull_requests' AND COLUMN_NAME = 'github_base'), 'DO 0', 'ALTER TABLE team_pull_requests ADD COLUMN github_base VARCHAR(640)');
PREPARE s FROM @stmt; EXECUTE s; DEALLOCATE PREPARE s;

SET @stmt := IF(EXISTS (SELECT 1 FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'team_pull_requests' AND COLUMN_NAME = 'github_snapshot_stale'), 'DO 0', 'ALTER TABLE team_pull_requests ADD COLUMN github_snapshot_stale BOOL NOT NULL DEFAULT 0');
PREPARE s FROM @stmt; EXECUTE s; DEALLOCATE PREPARE s;

CREATE TABLE IF NOT EXISTS team_github_installations (
	id VARCHAR(64) NOT NULL,
	space_id VARCHAR(64) NOT NULL,
	installation_id BIGINT NOT NULL,
	account_login VARCHAR(256) NOT NULL,
	repositories JSON NOT NULL,
	approved_repo_ids JSON NOT NULL,
	connected_by VARCHAR(64) NOT NULL,
	updated_at VARCHAR(40) NOT NULL,
	PRIMARY KEY (id),
	CONSTRAINT uq_team_github_space_installation UNIQUE (space_id, installation_id),
	KEY idx_team_github_installation (installation_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS team_github_setups (
	id VARCHAR(64) NOT NULL,
	space_id VARCHAR(64) NOT NULL,
	user_id VARCHAR(64) NOT NULL,
	state_hash VARCHAR(64) NOT NULL,
	status VARCHAR(16) NOT NULL,
	installation_id BIGINT,
	repository VARCHAR(512),
	expires_at VARCHAR(40) NOT NULL,
	PRIMARY KEY (id),
	CONSTRAINT uq_team_github_setup_state UNIQUE (state_hash),
	KEY idx_team_github_setup_space (space_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS team_github_deliveries (
	id VARCHAR(64) NOT NULL,
	event VARCHAR(32) NOT NULL,
	payload_json JSON NOT NULL,
	attempts INTEGER NOT NULL,
	next_attempt_at VARCHAR(40),
	expires_at VARCHAR(40) NOT NULL,
	PRIMARY KEY (id),
	KEY idx_team_github_delivery_due (next_attempt_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- END TEAM GITHUB VCS

-- GitHub 仓库自助连接。已有 GitHub App 安装和 PR 关联照常使用。

CREATE TABLE IF NOT EXISTS team_github_repository_connections (
    id VARCHAR(64) NOT NULL,
    space_id VARCHAR(64) NOT NULL,
    repository_id BIGINT NOT NULL,
    repository VARCHAR(512) NOT NULL,
    credentials TEXT NOT NULL,
    status VARCHAR(16) NOT NULL,
    checked_at VARCHAR(40) NULL,
    updated_at VARCHAR(40) NOT NULL,
    PRIMARY KEY (id),
    CONSTRAINT uq_team_github_space_repository UNIQUE (space_id, repository_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

SET @stmt := IF(EXISTS (
    SELECT 1 FROM information_schema.COLUMNS
    WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'team_members' AND COLUMN_NAME = 'employee_full_access'
), 'DO 0', 'ALTER TABLE team_members ADD COLUMN employee_full_access BOOL NOT NULL DEFAULT 0');
PREPARE stmt FROM @stmt;
EXECUTE stmt;
DEALLOCATE PREPARE stmt;

-- 工位权限索引。控制面首次启动时从历史运行回填，并在同一事务标记 schema 15。
CREATE TABLE IF NOT EXISTS team_run_workspace_facts (
	id INTEGER NOT NULL AUTO_INCREMENT,
	run_id VARCHAR(64) NOT NULL,
	employee_id VARCHAR(64) NOT NULL,
	kind VARCHAR(24) NOT NULL,
	value VARBINARY(256) NOT NULL,
	PRIMARY KEY (id),
	FOREIGN KEY(run_id) REFERENCES team_runs (id) ON DELETE CASCADE,
	KEY idx_team_workspace_facts_lookup (employee_id, kind, value, run_id),
	KEY idx_team_workspace_facts_run (run_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS solo_im_connections (
    installation_id VARCHAR(64) NOT NULL PRIMARY KEY,
    owner_id VARCHAR(64) NOT NULL,
    device_id VARCHAR(64) NOT NULL,
    engine VARCHAR(16) NOT NULL,
    working_dir VARCHAR(1024) NOT NULL,
    last_seen_at BIGINT NOT NULL,
    KEY ix_solo_im_owner_device (owner_id, device_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS solo_im_deliveries (
    id VARCHAR(36) NOT NULL PRIMARY KEY,
    installation_id VARCHAR(64) NOT NULL,
    external_id VARCHAR(64) NOT NULL,
    received_at BIGINT NOT NULL,
    state VARCHAR(16) NOT NULL,
    session_id VARCHAR(36) NOT NULL,
    route_json JSON NOT NULL,
    input_json JSON NOT NULL,
    claim_id VARCHAR(36),
    claim_until BIGINT,
    UNIQUE KEY uq_solo_im_external (installation_id, external_id),
    KEY ix_solo_im_delivery_queue (installation_id, state, received_at),
    KEY ix_solo_im_delivery_retention (received_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS solo_im_project_preferences (
    owner_id VARCHAR(64) NOT NULL,
    project_key VARCHAR(64) NOT NULL,
    working_dir VARCHAR(1024) NOT NULL,
    preference_json JSON NOT NULL,
    PRIMARY KEY (owner_id, project_key)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- 项目设置的活动历史。既有项目从升级后开始记录。
CREATE TABLE IF NOT EXISTS team_project_activity (
	id VARCHAR(64) NOT NULL,
	space_id VARCHAR(64) NOT NULL,
	project_id VARCHAR(64) NOT NULL,
	actor_type VARCHAR(16) NOT NULL,
	actor_id VARCHAR(64) NOT NULL,
	action VARCHAR(64) NOT NULL,
	details_json JSON NOT NULL,
	created_at VARCHAR(40) NOT NULL,
	PRIMARY KEY (id),
	KEY idx_team_project_activity_page (project_id, created_at, id),
	KEY idx_team_project_activity_space (space_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- 用户可以直接在对话中创建唤醒，规则可以没有来源运行。
SET @stmt := IF(EXISTS (
    SELECT 1 FROM information_schema.COLUMNS
    WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'team_chat_wakeups'
      AND COLUMN_NAME = 'source_run_id' AND IS_NULLABLE = 'NO'
), 'ALTER TABLE team_chat_wakeups MODIFY COLUMN source_run_id VARCHAR(64) NULL', 'DO 0');
PREPARE stmt FROM @stmt;
EXECUTE stmt;
DEALLOCATE PREPARE stmt;

-- 辅助对话沿用原有对话表，存量对话的来源为空，仍在普通列表中。
SET @stmt := IF(EXISTS (
    SELECT 1 FROM information_schema.COLUMNS
    WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'team_chats' AND COLUMN_NAME = 'side_parent_id'
), 'DO 0', 'ALTER TABLE team_chats ADD COLUMN side_parent_id VARCHAR(64) NULL');
PREPARE stmt FROM @stmt;
EXECUTE stmt;
DEALLOCATE PREPARE stmt;

SET @stmt := IF(EXISTS (
    SELECT 1 FROM information_schema.COLUMNS
    WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'team_chats' AND COLUMN_NAME = 'side_saved'
), 'DO 0', 'ALTER TABLE team_chats ADD COLUMN side_saved BOOL NOT NULL DEFAULT 0');
PREPARE stmt FROM @stmt;
EXECUTE stmt;
DEALLOCATE PREPARE stmt;

SET @stmt := IF(EXISTS (
    SELECT 1 FROM information_schema.STATISTICS
    WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'team_chats' AND INDEX_NAME = 'idx_team_chats_side_parent'
), 'ALTER TABLE team_chats DROP INDEX idx_team_chats_side_parent', 'DO 0');
PREPARE stmt FROM @stmt;
EXECUTE stmt;
DEALLOCATE PREPARE stmt;

SET @stmt := IF(EXISTS (
    SELECT 1 FROM information_schema.STATISTICS
    WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'team_chats' AND INDEX_NAME = 'idx_team_chats_parent'
), 'DO 0', 'ALTER TABLE team_chats ADD KEY idx_team_chats_parent (side_parent_id)');
PREPARE stmt FROM @stmt;
EXECUTE stmt;
DEALLOCATE PREPARE stmt;

SET @stmt := IF(EXISTS (
    SELECT 1 FROM information_schema.COLUMNS
    WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'team_issues' AND COLUMN_NAME = 'group_delivery_json'
), 'DO 0', 'ALTER TABLE team_issues ADD COLUMN group_delivery_json JSON NULL');
PREPARE stmt FROM @stmt;
EXECUTE stmt;
DEALLOCATE PREPARE stmt;

SET @stmt := IF(EXISTS (
    SELECT 1 FROM information_schema.COLUMNS
    WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'team_autopilots' AND COLUMN_NAME = 'group_delivery_json'
), 'DO 0', 'ALTER TABLE team_autopilots ADD COLUMN group_delivery_json JSON NULL');
PREPARE stmt FROM @stmt;
EXECUTE stmt;
DEALLOCATE PREPARE stmt;

SET @stmt := IF(EXISTS (
    SELECT 1 FROM information_schema.COLUMNS
    WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'team_wakeups' AND COLUMN_NAME = 'group_delivery_json'
), 'DO 0', 'ALTER TABLE team_wakeups ADD COLUMN group_delivery_json JSON NULL');
PREPARE stmt FROM @stmt;
EXECUTE stmt;
DEALLOCATE PREPARE stmt;

-- 团队技能库目录，存量 Skill 的 folder_id 为 NULL（未分类）。
CREATE TABLE IF NOT EXISTS team_skill_folders (
    id VARCHAR(64) NOT NULL,
    space_id VARCHAR(64) NOT NULL,
    parent_id VARCHAR(64),
    name VARCHAR(128) NOT NULL,
    PRIMARY KEY (id),
    KEY idx_team_skill_folders_space (space_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

SET @stmt := IF(EXISTS (SELECT 1 FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'team_skills' AND COLUMN_NAME = 'folder_id'),
    'DO 0', 'ALTER TABLE team_skills ADD COLUMN folder_id VARCHAR(64) NULL');
PREPARE s FROM @stmt; EXECUTE s; DEALLOCATE PREPARE s;

-- 自动化绑定的桌面授权，存量规则继续在服务端运行。
SET @stmt := IF(EXISTS (SELECT 1 FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'team_autopilots' AND COLUMN_NAME = 'desktop_host_json'),
    'DO 0', 'ALTER TABLE team_autopilots ADD COLUMN desktop_host_json JSON NULL');
PREPARE s FROM @stmt; EXECUTE s; DEALLOCATE PREPARE s;
