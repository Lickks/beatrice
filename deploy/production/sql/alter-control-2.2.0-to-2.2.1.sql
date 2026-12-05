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
