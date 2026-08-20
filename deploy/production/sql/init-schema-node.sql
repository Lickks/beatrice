-- Execution Node 表结构。对每个 Node 数据库分别执行。
-- 新环境在 init-databases.sql 之后执行。已有环境不要重跑本文件，改跑对应 ALTER。
-- 改表时必须同步改本文件，并另写 ALTER。

CREATE TABLE IF NOT EXISTS operators (
    id VARCHAR(64) PRIMARY KEY,
    name VARCHAR(128) NOT NULL,
    display_name VARCHAR(256) NOT NULL,
    personal_root TEXT NOT NULL,
    created_at VARCHAR(32) NOT NULL,
    active TINYINT(1) NOT NULL DEFAULT 1,
    unix_user VARCHAR(128) NULL,
    unix_uid BIGINT NULL,
    unix_gid BIGINT NULL,
    home_dir TEXT NULL,
    credential_mode VARCHAR(32) NOT NULL DEFAULT 'inherit',
    lifecycle VARCHAR(32) NOT NULL DEFAULT 'active',
    created_unix TINYINT(1) NOT NULL DEFAULT 0,
    workspace_quota_bytes BIGINT NULL,
    updated_at VARCHAR(32) NULL,
    UNIQUE KEY uq_operators_name (name),
    UNIQUE KEY uq_operators_unix_uid (unix_uid)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS workspaces (
    id VARCHAR(64) PRIMARY KEY,
    operator_id VARCHAR(64) NOT NULL,
    name VARCHAR(128) NOT NULL,
    path TEXT NOT NULL,
    created_at VARCHAR(32) NOT NULL,
    UNIQUE KEY uq_ws_op_name (operator_id, name),
    KEY idx_ws_op (operator_id),
    CONSTRAINT fk_ws_op FOREIGN KEY (operator_id) REFERENCES operators(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS sessions (
    id VARCHAR(64) PRIMARY KEY,
    operator_id VARCHAR(64) NOT NULL,
    workspace_id VARCHAR(64) NOT NULL,
    title VARCHAR(512) NOT NULL DEFAULT '',
    engine VARCHAR(64) NOT NULL DEFAULT 'claude',
    resume_id VARCHAR(256) NULL,
    status VARCHAR(32) NOT NULL DEFAULT 'idle',
    created_at VARCHAR(32) NOT NULL,
    updated_at VARCHAR(32) NOT NULL,
    KEY idx_sess_op (operator_id),
    KEY idx_sess_ws (workspace_id),
    CONSTRAINT fk_sess_op FOREIGN KEY (operator_id) REFERENCES operators(id),
    CONSTRAINT fk_sess_ws FOREIGN KEY (workspace_id) REFERENCES workspaces(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS turns (
    id VARCHAR(64) PRIMARY KEY,
    session_id VARCHAR(64) NOT NULL,
    operator_id VARCHAR(64) NOT NULL,
    status VARCHAR(32) NOT NULL,
    input_text MEDIUMTEXT NOT NULL,
    output_text MEDIUMTEXT NOT NULL,
    error TEXT NULL,
    created_at VARCHAR(32) NOT NULL,
    finished_at VARCHAR(32) NULL,
    input_tokens BIGINT NULL,
    output_tokens BIGINT NULL,
    cache_read_tokens BIGINT NULL,
    cache_creation_tokens BIGINT NULL,
    total_cost_usd DOUBLE NULL,
    model VARCHAR(128) NULL,
    KEY idx_turn_sess (session_id),
    KEY idx_turn_op (operator_id),
    KEY idx_turn_op_created (operator_id, created_at),
    CONSTRAINT fk_turn_sess FOREIGN KEY (session_id) REFERENCES sessions(id),
    CONSTRAINT fk_turn_op FOREIGN KEY (operator_id) REFERENCES operators(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS platform_settings (
    setting_key VARCHAR(128) PRIMARY KEY,
    value_json MEDIUMTEXT NOT NULL,
    updated_at VARCHAR(32) NOT NULL,
    updated_by VARCHAR(128) NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
