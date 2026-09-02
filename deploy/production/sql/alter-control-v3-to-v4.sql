-- Control Plane 表结构升级：v3 → v4。
--
-- 对哪个库执行
--   beatrice_control（或现场给 CP 起的独立库名）。不要对 Node 库执行。
--
-- 何时执行
--   已有环境升级到本版应用镜像之前或之后都可以，执行一次即可。
--   新环境不用执行：init-schema-control.sql 已经是 v4。
--
-- 改了什么
--   模型分组。原来「停用模型」是一个全局开关，一停所有人都用不了；现在改成
--   建分组、每组勾一批模型、用户挂到组上，只看得到组里的模型。
--
--   models              模型登记表。只增不删 —— 分组绑定挂在它上面，网关探不到
--                       时删行会连带清掉管理员配好的分组，改用 last_seen_at 表达
--                       「最近没见到」。
--   model_groups        分组。
--   model_group_models  分组和模型的绑定，两侧都有外键。
--   users.model_group_id  用户挂哪个组；NULL = 没挂组 = 目录全放行。
--
--   同时删掉了全局停用：模型覆盖里的 disabled 字段不再被读取。历史数据留在
--   runtime.config 的 model_overrides JSON 里不影响运行，下次保存该模型时自然消失。
--
-- 说明
--   下面用 information_schema 判断后再执行，重复跑不会报错。
--   CP 应用启动时也会自动做同样的升级，本脚本用于 DBA 自行控制变更的现场。

SET @db := DATABASE();

CREATE TABLE IF NOT EXISTS models (
    id VARCHAR(190) PRIMARY KEY COMMENT '模型 id，与网关 / 订阅目录里的一致',
    display_name VARCHAR(256) NULL COMMENT '探测上报的显示名，仅供管理端列表展示',
    origin VARCHAR(32) NOT NULL DEFAULT 'gateway' COMMENT 'gateway / subscription 由探测写入，manual 为手工添加',
    first_seen_at VARCHAR(40) NOT NULL COMMENT '第一次被探测到的时间',
    last_seen_at VARCHAR(40) NULL COMMENT '最近一次被探测到的时间；久未更新说明上游不再供它',
    updated_at VARCHAR(40) NOT NULL COMMENT '最近更新时间'
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='模型登记表，只增不删，供分组绑定引用';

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
    model_id VARCHAR(190) NOT NULL COMMENT '模型 id',
    created_at VARCHAR(40) NOT NULL COMMENT '绑定时间',
    PRIMARY KEY (group_id, model_id),
    KEY idx_control_model_group_models_model (model_id),
    CONSTRAINT fk_control_group_models_group FOREIGN KEY (group_id)
        REFERENCES model_groups(id) ON DELETE CASCADE,
    CONSTRAINT fk_control_group_models_model FOREIGN KEY (model_id)
        REFERENCES models(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='分组能用哪些模型';

SET @stmt := IF(
    (SELECT COUNT(*) FROM information_schema.COLUMNS
     WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'users' AND COLUMN_NAME = 'model_group_id') = 0,
    'ALTER TABLE users ADD COLUMN model_group_id VARCHAR(64) NULL COMMENT ''挂哪个模型分组；NULL=没挂组=目录全放行'' AFTER lifecycle',
    'DO 0'
);
PREPARE s FROM @stmt; EXECUTE s; DEALLOCATE PREPARE s;

SET @stmt := IF(
    (SELECT COUNT(*) FROM information_schema.STATISTICS
     WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'users'
     AND INDEX_NAME = 'idx_control_users_model_group') = 0,
    'ALTER TABLE users ADD KEY idx_control_users_model_group (model_group_id)',
    'DO 0'
);
PREPARE s FROM @stmt; EXECUTE s; DEALLOCATE PREPARE s;

SET @stmt := IF(
    (SELECT COUNT(*) FROM information_schema.TABLE_CONSTRAINTS
     WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'users'
     AND CONSTRAINT_NAME = 'fk_control_users_model_group') = 0,
    'ALTER TABLE users ADD CONSTRAINT fk_control_users_model_group FOREIGN KEY (model_group_id) REFERENCES model_groups(id) ON DELETE SET NULL',
    'DO 0'
);
PREPARE s FROM @stmt; EXECUTE s; DEALLOCATE PREPARE s;

INSERT INTO schema_meta(component, version, updated_at)
VALUES ('control-plane', 4, UTC_TIMESTAMP())
ON DUPLICATE KEY UPDATE version = VALUES(version), updated_at = VALUES(updated_at);

-- 校验：应返回 4，且 users 里有 model_group_id 列、三张新表都在。
-- SELECT version FROM schema_meta WHERE component = 'control-plane';
-- SHOW COLUMNS FROM users LIKE 'model_group_id';
-- SHOW TABLES LIKE 'model%';
