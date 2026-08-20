-- Control Plane 当前完整表结构。
--
-- 对哪个库执行
--   beatrice_control（或现场给 CP 起的独立库名）。
--
-- 何时执行
--   新环境：init-databases.sql 建完库和账号之后执行一次。
--   已有环境：不要重跑。改表结构另写 ALTER，并同步改本文件。
--
-- 不要
--   不要对 Node 库执行本文件。
--   不要把本文件当升级脚本。

-- 记录 CP schema 版本。当前 version = 2。
CREATE TABLE IF NOT EXISTS schema_meta (
    component VARCHAR(64) PRIMARY KEY,
    version INT NOT NULL,
    updated_at VARCHAR(40) NOT NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- 执行节点登记、心跳、配置同步状态。
CREATE TABLE IF NOT EXISTS nodes (
    id VARCHAR(64) PRIMARY KEY,
    name VARCHAR(128) NOT NULL,
    public_url VARCHAR(2048) NOT NULL,
    status VARCHAR(32) NOT NULL DEFAULT 'offline',
    maintenance TINYINT(1) NOT NULL DEFAULT 0,
    server_version VARCHAR(128) NULL,
    last_heartbeat_at VARCHAR(40) NULL,
    metadata_json JSON NULL,
    desired_config_revision BIGINT NOT NULL DEFAULT 0,
    applied_config_revision BIGINT NOT NULL DEFAULT 0,
    config_sync_status VARCHAR(32) NOT NULL DEFAULT 'pending',
    config_sync_error TEXT NULL,
    config_applied_at VARCHAR(40) NULL,
    created_at VARCHAR(40) NOT NULL,
    updated_at VARCHAR(40) NOT NULL,
    UNIQUE KEY uq_control_nodes_name (name)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- 登录账号。password_hash 为 scrypt。
CREATE TABLE IF NOT EXISTS users (
    id VARCHAR(64) PRIMARY KEY,
    username VARCHAR(128) NOT NULL,
    display_name VARCHAR(256) NOT NULL,
    password_hash VARCHAR(256) NOT NULL,
    active TINYINT(1) NOT NULL DEFAULT 1,
    lifecycle VARCHAR(32) NOT NULL DEFAULT 'active',
    created_at VARCHAR(40) NOT NULL,
    updated_at VARCHAR(40) NOT NULL,
    UNIQUE KEY uq_control_users_username (username)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- 用户归属哪个 Node。一个用户同一时刻只归属一台。
CREATE TABLE IF NOT EXISTS user_node_assignments (
    user_id VARCHAR(64) PRIMARY KEY,
    node_id VARCHAR(64) NOT NULL,
    revision BIGINT NOT NULL DEFAULT 1,
    assigned_at VARCHAR(40) NOT NULL,
    updated_at VARCHAR(40) NOT NULL,
    KEY idx_control_assignments_node (node_id),
    CONSTRAINT fk_control_assignment_user FOREIGN KEY (user_id) REFERENCES users(id),
    CONSTRAINT fk_control_assignment_node FOREIGN KEY (node_id) REFERENCES nodes(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- 节点注册/心跳凭证。库里只存 hash。
CREATE TABLE IF NOT EXISTS node_credentials (
    id VARCHAR(64) PRIMARY KEY,
    node_id VARCHAR(64) NOT NULL,
    credential_hash VARCHAR(64) NOT NULL,
    created_at VARCHAR(40) NOT NULL,
    last_used_at VARCHAR(40) NULL,
    revoked_at VARCHAR(40) NULL,
    UNIQUE KEY uq_control_node_credential_hash (credential_hash),
    KEY idx_control_node_credentials_node (node_id),
    CONSTRAINT fk_control_credential_node FOREIGN KEY (node_id) REFERENCES nodes(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- 用户登录会话。库里只存 token_hash。
CREATE TABLE IF NOT EXISTS control_sessions (
    id VARCHAR(64) PRIMARY KEY,
    user_id VARCHAR(64) NOT NULL,
    token_hash VARCHAR(64) NOT NULL,
    expires_at VARCHAR(40) NOT NULL,
    created_at VARCHAR(40) NOT NULL,
    refreshed_at VARCHAR(40) NULL,
    revoked_at VARCHAR(40) NULL,
    UNIQUE KEY uq_control_session_hash (token_hash),
    KEY idx_control_sessions_user (user_id),
    CONSTRAINT fk_control_session_user FOREIGN KEY (user_id) REFERENCES users(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- 全局平台设置，含模型目录快照、客户端发版元数据。
CREATE TABLE IF NOT EXISTS platform_settings (
    setting_key VARCHAR(128) PRIMARY KEY,
    value_json MEDIUMTEXT NOT NULL,
    updated_at VARCHAR(40) NOT NULL,
    updated_by VARCHAR(128) NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

INSERT INTO schema_meta(component, version, updated_at)
VALUES ('control-plane', 2, UTC_TIMESTAMP())
ON DUPLICATE KEY UPDATE version = VALUES(version), updated_at = VALUES(updated_at);
