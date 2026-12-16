-- 控制面 2.3.0 升级到 2.4.0。保持全平台停写，备份后执行。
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
