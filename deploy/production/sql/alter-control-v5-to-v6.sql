-- Control Plane 表结构升级：schema 版本 5 → 6（模型属性按引擎分）。
--
-- 对哪个库执行
--   beatrice_control（或现场给 CP 起的独立库名）。**不要对 Node 库执行。**
--   Node 库本版无表结构变更。
--
-- 何时执行
--   已有 schema v5 环境换本版 CP 镜像之前或之后都可以，执行一次即可。
--   新环境不用执行：init-schema-control.sql 已经是本版。
--
-- 改了什么
--   Claude 与 Codex 两个引擎各有模型目录，但管理端的属性覆盖原来是**一张不分引擎
--   的全局字典**：给 Claude 改上下文窗口会连带改掉 Codex，辅助模型标记两个引擎互相
--   顶掉，分组里勾一个模型也对两个引擎同时放行。本版把引擎变成第二层键。
--
--   schema v5 → v6
--     model_overrides     新表。原 models 表上的五个属性列
--                         （display_name_override / context_window / efforts /
--                         default_effort / is_oneshot）搬到这张表，主键
--                         (engine, model_id)，两个引擎各存一份。
--     models              退回纯登记表：只记「哪个 id 被探测到过」，
--                         五个属性列在数据搬完后删掉。
--     model_group_models  主键从 (group_id, model_id) 改成
--                         (group_id, engine, model_id)。
--
--   存量数据一律归 claude：旧字典无从判断每行属于哪个引擎，而历史覆盖都是 Claude
--   侧管理员手工加的。Codex 侧由管理员在管理端重新配。
--
-- 说明
--   下面用 information_schema 判断后再执行，重复跑不会报错。
--   本脚本只改表结构，**不搬数据**：存量覆盖的搬迁由 CP 应用启动时自动完成
--   （只补空缺、不覆盖已有值，重复执行安全），搬完再删 models 上的旧列。
--   现场若要求 DBA 先改结构、稍后再换镜像，跑完本脚本即可，等应用起来自己搬。
--   在应用搬迁完成前，旧列与旧主键上仍有数据，管理端看到的覆盖会暂时是空的 ——
--   属预期，启动后即恢复。
--
-- 回滚
--   本脚本没有反向脚本。要退回 v5，需要先把 model_overrides 里 engine='claude'
--   的行还原成 models 的五个属性列，再删表、恢复主键。执行前请备份。

SET @db := DATABASE();

-- --------------------------------------------- 新表：model_overrides

CREATE TABLE IF NOT EXISTS model_overrides (
    engine VARCHAR(16) NOT NULL COMMENT 'claude / codex；同一模型 id 两个引擎各存一份',
    model_id VARCHAR(190) NOT NULL COMMENT '模型 id',
    display_name_override VARCHAR(128) NULL COMMENT '管理员覆盖的显示名；NULL=用探测上报的',
    context_window INT NULL COMMENT '上下文窗口覆盖；NULL=用探测值或内置已知值',
    efforts JSON NULL COMMENT '推理强度档位覆盖，如 ["low","medium","high"]',
    default_effort VARCHAR(16) NULL COMMENT '默认推理强度档位覆盖',
    is_oneshot TINYINT(1) NOT NULL DEFAULT 0 COMMENT '1=辅助模型；每个引擎最多一行为 1，由应用保证',
    updated_at VARCHAR(40) NOT NULL COMMENT '最近更新时间',
    PRIMARY KEY (engine, model_id),
    KEY idx_control_model_overrides_oneshot (engine, is_oneshot)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='管理端模型属性覆盖，按引擎各存一份';

-- --------------------------------------------- model_group_models 加 engine

SET @stmt := IF(
    (SELECT COUNT(*) FROM information_schema.COLUMNS
     WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'model_group_models' AND COLUMN_NAME = 'engine') = 0,
    'ALTER TABLE model_group_models ADD COLUMN engine VARCHAR(16) NOT NULL DEFAULT ''claude'' AFTER group_id',
    'DO 0'
);
PREPARE s FROM @stmt; EXECUTE s; DEALLOCATE PREPARE s;

-- 主键换成 (group_id, engine, model_id)。先判断当前主键列数，避免重复改。
SET @stmt := IF(
    (SELECT COUNT(*) FROM information_schema.STATISTICS
     WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'model_group_models'
       AND INDEX_NAME = 'PRIMARY' AND COLUMN_NAME = 'engine') = 0,
    'ALTER TABLE model_group_models DROP PRIMARY KEY, ADD PRIMARY KEY (group_id, engine, model_id)',
    'DO 0'
);
PREPARE s FROM @stmt; EXECUTE s; DEALLOCATE PREPARE s;

INSERT INTO schema_meta(component, version, updated_at)
VALUES ('control-plane', 6, UTC_TIMESTAMP())
ON DUPLICATE KEY UPDATE version = VALUES(version), updated_at = VALUES(updated_at);

-- 校验：应返回 6。
-- SELECT version FROM schema_meta WHERE component = 'control-plane';
-- model_overrides 存在且主键是 (engine, model_id)：
-- SHOW COLUMNS FROM model_overrides;
-- SHOW KEYS FROM model_overrides WHERE Key_name = 'PRIMARY';
-- model_group_models 主键三列：
-- SHOW KEYS FROM model_group_models WHERE Key_name = 'PRIMARY';
-- 换镜像并启动应用后，确认存量覆盖已搬进新表（应大于 0），且 models 旧列已删：
-- SELECT engine, COUNT(*) FROM model_overrides GROUP BY engine;
-- SHOW COLUMNS FROM models;
