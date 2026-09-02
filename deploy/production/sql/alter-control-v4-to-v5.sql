-- Control Plane 表结构升级：v4 → v5。
--
-- 对哪个库执行
--   beatrice_control（或现场给 CP 起的独立库名）。不要对 Node 库执行。
--
-- 何时执行
--   已有环境升级到本版应用镜像之前或之后都可以，执行一次即可。
--   新环境不用执行：init-schema-control.sql 已经是 v5。
--
-- 改了什么
--   模型属性（显示名覆盖、上下文窗口、推理强度档位、默认档位、辅助模型标记）
--   从 runtime.config 的 model_overrides JSON 搬进 models 表的列。
--   表从此是事实，运行时配置里那份 model_overrides 变成推给节点的副本，由 CP
--   从表里重算。
--
--   models 新增：
--     display_name_override  管理员写的显示名。与探测上报的 display_name 分两列存，
--                            清掉覆盖要能回到上游值。
--     context_window / efforts / default_effort  上下文窗口与推理强度覆盖。
--     is_oneshot             辅助模型标记，全表最多一行为 1，由应用保证。
--
--   顺带修掉：手工添加的模型（网关没上报、管理端自己加的）以前只以 JSON 条目
--   存在，要等一次目录刷新才会进 models 表、才能被分组勾选。现在直接落一行
--   origin='manual'。
--
-- 说明
--   下面用 information_schema 判断后再执行，重复跑不会报错。
--   下面只加列。**存量 model_overrides 的数据搬迁由 CP 应用启动时自动完成**
--   （只补空缺、不覆盖已有值，重复执行安全），本脚本不做数据搬迁。
--   如果现场要求 DBA 先加列、稍后再换镜像，加完列即可，等应用起来自己搬。

SET @db := DATABASE();

SET @stmt := IF(
    (SELECT COUNT(*) FROM information_schema.COLUMNS
     WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'models' AND COLUMN_NAME = 'display_name_override') = 0,
    'ALTER TABLE models ADD COLUMN display_name_override VARCHAR(128) NULL COMMENT ''管理员覆盖的显示名；NULL=用探测上报的'' AFTER last_seen_at',
    'DO 0'
);
PREPARE s FROM @stmt; EXECUTE s; DEALLOCATE PREPARE s;

SET @stmt := IF(
    (SELECT COUNT(*) FROM information_schema.COLUMNS
     WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'models' AND COLUMN_NAME = 'context_window') = 0,
    'ALTER TABLE models ADD COLUMN context_window INT NULL COMMENT ''上下文窗口覆盖；NULL=用探测值或内置已知值'' AFTER display_name_override',
    'DO 0'
);
PREPARE s FROM @stmt; EXECUTE s; DEALLOCATE PREPARE s;

SET @stmt := IF(
    (SELECT COUNT(*) FROM information_schema.COLUMNS
     WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'models' AND COLUMN_NAME = 'efforts') = 0,
    'ALTER TABLE models ADD COLUMN efforts JSON NULL COMMENT ''推理强度档位覆盖，如 ["low","medium","high"]'' AFTER context_window',
    'DO 0'
);
PREPARE s FROM @stmt; EXECUTE s; DEALLOCATE PREPARE s;

SET @stmt := IF(
    (SELECT COUNT(*) FROM information_schema.COLUMNS
     WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'models' AND COLUMN_NAME = 'default_effort') = 0,
    'ALTER TABLE models ADD COLUMN default_effort VARCHAR(16) NULL COMMENT ''默认推理强度档位覆盖'' AFTER efforts',
    'DO 0'
);
PREPARE s FROM @stmt; EXECUTE s; DEALLOCATE PREPARE s;

SET @stmt := IF(
    (SELECT COUNT(*) FROM information_schema.COLUMNS
     WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'models' AND COLUMN_NAME = 'is_oneshot') = 0,
    'ALTER TABLE models ADD COLUMN is_oneshot TINYINT(1) NOT NULL DEFAULT 0 COMMENT ''1=辅助模型；全表最多一行为 1，由应用保证'' AFTER default_effort',
    'DO 0'
);
PREPARE s FROM @stmt; EXECUTE s; DEALLOCATE PREPARE s;

INSERT INTO schema_meta(component, version, updated_at)
VALUES ('control-plane', 5, UTC_TIMESTAMP())
ON DUPLICATE KEY UPDATE version = VALUES(version), updated_at = VALUES(updated_at);

-- 校验：应返回 5，且 models 有上面五列。
-- SELECT version FROM schema_meta WHERE component = 'control-plane';
-- SHOW COLUMNS FROM models;
-- 应用起来后确认搬迁完成（下面两个数应当一致）：
-- SELECT COUNT(*) FROM models WHERE display_name_override IS NOT NULL
--     OR context_window IS NOT NULL OR efforts IS NOT NULL
--     OR default_effort IS NOT NULL OR is_oneshot = 1;
