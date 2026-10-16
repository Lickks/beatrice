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

CREATE TABLE IF NOT EXISTS schema_meta (
    component VARCHAR(64) PRIMARY KEY COMMENT '组件名，当前固定 control-plane',
    version INT NOT NULL COMMENT 'CP schema 版本号，取值见文件末尾的 INSERT',
    updated_at VARCHAR(40) NOT NULL COMMENT '版本写入时间，UTC ISO8601'
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='CP 表结构版本';

CREATE TABLE IF NOT EXISTS nodes (
    id VARCHAR(64) PRIMARY KEY COMMENT '节点 ID，如 node_…',
    name VARCHAR(128) NOT NULL COMMENT '管理端显示名，全局唯一',
    public_url VARCHAR(2048) NOT NULL COMMENT '客户端可达的节点地址',
    status VARCHAR(32) NOT NULL DEFAULT 'offline' COMMENT 'online / offline，心跳更新',
    server_version VARCHAR(128) NULL COMMENT '节点上报的服务端版本',
    last_heartbeat_at VARCHAR(40) NULL COMMENT '最近一次心跳时间',
    metadata_json JSON NULL COMMENT '心跳附加信息，如资源快照',
    desired_config_revision BIGINT NOT NULL DEFAULT 0 COMMENT 'CP 期望节点应用的全局配置版本',
    applied_config_revision BIGINT NOT NULL DEFAULT 0 COMMENT '节点已应用的全局配置版本',
    config_sync_status VARCHAR(32) NOT NULL DEFAULT 'pending' COMMENT '配置同步状态，如 pending / applied / error',
    config_sync_error TEXT NULL COMMENT '最近一次配置同步失败原因',
    config_applied_at VARCHAR(40) NULL COMMENT '节点最近一次成功应用配置的时间',
    created_at VARCHAR(40) NOT NULL COMMENT '创建时间',
    updated_at VARCHAR(40) NOT NULL COMMENT '最近更新时间',
    UNIQUE KEY uq_control_nodes_name (name)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='执行节点登记、心跳和配置同步';

CREATE TABLE IF NOT EXISTS model_overrides (
    engine VARCHAR(16) NOT NULL COMMENT 'claude / codex；同一模型 id 两个引擎各存一份',
    model_id VARCHAR(190) NOT NULL COMMENT '模型 id',
    display_name_override VARCHAR(128) NULL COMMENT '管理员覆盖的显示名；NULL=用探测上报的',
    context_window INT NULL COMMENT '上下文窗口覆盖；NULL=用探测值或内置已知值',
    is_oneshot TINYINT(1) NOT NULL DEFAULT 0 COMMENT '1=辅助模型；每个引擎最多一行为 1，由应用保证',
    is_manual TINYINT(1) NOT NULL DEFAULT 0 COMMENT '1=管理员手工添加的模型；豁免目录刷新的自动剪枝',
    custom_efforts JSON NULL COMMENT '管理员自定义档位，如 ["low","high"]；NULL=按上报 / 探测 / 猜测',
    updated_at VARCHAR(40) NOT NULL COMMENT '最近更新时间',
    PRIMARY KEY (engine, model_id),
    KEY idx_control_model_overrides_oneshot (engine, is_oneshot)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='管理端模型属性覆盖，按引擎各存一份';

CREATE TABLE IF NOT EXISTS model_groups (
    id VARCHAR(64) PRIMARY KEY COMMENT '分组 ID，如 mgrp_…',
    name VARCHAR(128) NOT NULL COMMENT '分组名，全局唯一',
    description VARCHAR(512) NULL COMMENT '分组说明',
    created_at VARCHAR(40) NOT NULL COMMENT '创建时间',
    updated_at VARCHAR(40) NOT NULL COMMENT '最近更新时间',
    UNIQUE KEY uq_control_model_groups_name (name)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='模型分组';

CREATE TABLE IF NOT EXISTS model_group_models (
    group_id VARCHAR(64) NOT NULL COMMENT '分组 ID',
    engine VARCHAR(16) NOT NULL COMMENT 'claude / codex；绑定按引擎分，只绑一个引擎不影响另一个',
    model_id VARCHAR(190) NOT NULL COMMENT '模型 id；不指向任何表，是对当期上游目录的一份「选择」',
    created_at VARCHAR(40) NOT NULL COMMENT '绑定时间',
    PRIMARY KEY (group_id, engine, model_id),
    KEY idx_control_model_group_models_model (model_id),
    CONSTRAINT fk_control_group_models_group FOREIGN KEY (group_id)
        REFERENCES model_groups(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='分组能用哪些模型，按引擎分';

CREATE TABLE IF NOT EXISTS users (
    id VARCHAR(64) PRIMARY KEY COMMENT '用户 ID，如 user_…，创建后不变',
    username VARCHAR(128) NOT NULL COMMENT '登录名，创建后不可改',
    display_name VARCHAR(256) NOT NULL COMMENT '显示名，可改',
    password_hash VARCHAR(256) NOT NULL COMMENT 'scrypt 密码哈希，不含明文',
    active TINYINT(1) NOT NULL DEFAULT 1 COMMENT '1=可登录；与 lifecycle 同步',
    lifecycle VARCHAR(32) NOT NULL DEFAULT 'active' COMMENT 'active / suspended / archived',
    model_group_id VARCHAR(64) NULL COMMENT '挂哪个模型分组；NULL=没挂组=目录全放行',
    session_epoch BIGINT NOT NULL DEFAULT 1 COMMENT '会话代数。登出/改密码/停用 +1，该用户此前签发的节点票全部作废',
    last_login_at VARCHAR(40) NULL COMMENT '最近一次成功登录时间',
    created_at VARCHAR(40) NOT NULL COMMENT '创建时间',
    updated_at VARCHAR(40) NOT NULL COMMENT '最近更新时间',
    UNIQUE KEY uq_control_users_username (username),
    KEY idx_control_users_model_group (model_group_id),
    CONSTRAINT fk_control_users_model_group FOREIGN KEY (model_group_id)
        REFERENCES model_groups(id) ON DELETE SET NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='CP 登录账号';

CREATE TABLE IF NOT EXISTS user_node_assignments (
    user_id VARCHAR(64) PRIMARY KEY COMMENT '用户 ID，一人同时只归属一台 Node',
    node_id VARCHAR(64) NOT NULL COMMENT '归属的节点 ID',
    revision BIGINT NOT NULL DEFAULT 1 COMMENT '归属版本；改派时递增，旧节点票立即失效',
    assigned_at VARCHAR(40) NOT NULL COMMENT '首次分配时间',
    updated_at VARCHAR(40) NOT NULL COMMENT '最近改派时间',
    KEY idx_control_assignments_node (node_id),
    CONSTRAINT fk_control_assignment_user FOREIGN KEY (user_id) REFERENCES users(id),
    CONSTRAINT fk_control_assignment_node FOREIGN KEY (node_id) REFERENCES nodes(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='用户归属哪台执行节点';

CREATE TABLE IF NOT EXISTS operator_migrations (
    id VARCHAR(64) PRIMARY KEY COMMENT '迁移作业 ID',
    user_id VARCHAR(64) NOT NULL COMMENT '被迁移的用户 ID',
    source_node_id VARCHAR(64) NOT NULL COMMENT '源执行节点 ID',
    target_node_id VARCHAR(64) NOT NULL COMMENT '目标执行节点 ID',
    state VARCHAR(32) NOT NULL DEFAULT 'running' COMMENT 'running / succeeded / failed / cancelled',
    phase VARCHAR(32) NOT NULL DEFAULT 'preflight' COMMENT '当前阶段：preflight/provision/precopy/freeze/final/commit/verify/flip/evict/done',
    flipped TINYINT(1) NOT NULL DEFAULT 0 COMMENT '归属是否已切到目标节点；决定失败时回滚方向',
    error_text TEXT NULL COMMENT '失败原因',
    bytes_total BIGINT NULL COMMENT '当前这一轮同步要传的字节数（含帧头）',
    bytes_done BIGINT NULL COMMENT '当前这一轮已传字节数',
    files_total BIGINT NULL COMMENT '账号的普通文件总数',
    cancel_requested TINYINT(1) NOT NULL DEFAULT 0 COMMENT '管理员已请求取消；冻结前生效',
    created_at VARCHAR(40) NOT NULL COMMENT '创建时间',
    updated_at VARCHAR(40) NOT NULL COMMENT '最近进度更新时间',
    finished_at VARCHAR(40) NULL COMMENT '结束时间；NULL 表示仍在跑',
    KEY idx_control_migrations_user (user_id),
    KEY idx_control_migrations_state (state)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='用户跨节点迁移作业与进度';

CREATE TABLE IF NOT EXISTS node_credentials (
    id VARCHAR(64) PRIMARY KEY COMMENT '凭证记录 ID',
    node_id VARCHAR(64) NOT NULL COMMENT '所属节点 ID',
    credential_hash VARCHAR(64) NOT NULL COMMENT '节点注册/心跳凭证的 SHA-256，库中无明文',
    created_at VARCHAR(40) NOT NULL COMMENT '签发时间',
    last_used_at VARCHAR(40) NULL COMMENT '最近一次校验成功时间',
    revoked_at VARCHAR(40) NULL COMMENT '撤销时间；NULL 表示仍有效',
    UNIQUE KEY uq_control_node_credential_hash (credential_hash),
    KEY idx_control_node_credentials_node (node_id),
    CONSTRAINT fk_control_credential_node FOREIGN KEY (node_id) REFERENCES nodes(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='节点注册和心跳凭证，只存哈希';

CREATE TABLE IF NOT EXISTS node_registrations (
    node_id VARCHAR(64) PRIMARY KEY COMMENT '自报到的节点 ID；批准后成为 nodes.id',
    reason VARCHAR(32) NOT NULL COMMENT 'new=没见过的节点 / credential_mismatch=见过但凭证对不上',
    status VARCHAR(32) NOT NULL DEFAULT 'pending' COMMENT 'pending=待审批 / refused=已拒绝',
    name VARCHAR(128) NOT NULL COMMENT '节点自报的显示名',
    public_url VARCHAR(2048) NOT NULL COMMENT '节点自报的对外地址',
    management_url VARCHAR(2048) NULL COMMENT '节点自报的管理地址',
    server_version VARCHAR(128) NULL COMMENT '节点自报的服务端版本',
    credential_hash VARCHAR(64) NOT NULL COMMENT '节点自持凭证的 SHA-256；批准时装的就是这一份',
    source_ip VARCHAR(64) NULL COMMENT '最近一次报到的来源地址，供管理员判断要不要批准',
    attempts INT NOT NULL DEFAULT 1 COMMENT '报到次数；节点每个心跳周期重报一次',
    first_seen_at VARCHAR(40) NOT NULL COMMENT '首次报到时间',
    last_seen_at VARCHAR(40) NOT NULL COMMENT '最近一次报到时间'
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='节点自注册待审批队列；批准后建 nodes 行并删本行';

CREATE TABLE IF NOT EXISTS platform_settings (
    setting_key VARCHAR(128) PRIMARY KEY COMMENT '设置键，如 model.catalog.snapshot、client.releases',
    value_json MEDIUMTEXT NOT NULL COMMENT 'JSON 值',
    updated_at VARCHAR(40) NOT NULL COMMENT '最近更新时间',
    updated_by VARCHAR(128) NULL COMMENT '最后写入者'
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='CP 全局设置：模型目录、客户端发版、运行策略';

INSERT INTO schema_meta(component, version, updated_at)
VALUES ('control-plane', 13, UTC_TIMESTAMP())
ON DUPLICATE KEY UPDATE version = VALUES(version), updated_at = VALUES(updated_at);
