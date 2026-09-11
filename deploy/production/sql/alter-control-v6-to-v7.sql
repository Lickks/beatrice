-- Control Plane 表结构升级：schema 版本 6 → 7（移除人工档位覆盖）。
--
-- 对哪个库执行
--   beatrice_control（或现场给 CP 起的独立库名）。**不要对 Node 库执行。**
--   Node 库本版无表结构变更。
--
-- 何时执行
--   已有 schema v6 环境换本版 CP 镜像之前或之后都可以，执行一次即可。
--   新环境不用执行：init-schema-control.sql 已经是本版。
--
-- 改了什么
--   管理端的「推理强度档位」原来是管理员手填的，但没人填得准 —— 网关模式的
--   /v1/models 根本不报能力，填进去的多是照模型名猜的。本版把档位改成**探测出来的
--   真值**（上游实测，见 awb_common.engine.effort_probe），管理员不再手填。
--
--   schema v6 → v7
--     model_overrides     DROP COLUMN efforts / default_effort。这两列里存的多是
--                         编造值，直接丢弃，不做数据迁移。
--
--   档位探测结果不进表：它作为 runtime.config 的一个键（`effort_probes`）由控制面
--   下发给各执行节点，与 model_overrides 的推送链同一条，所以本版没有新表。
--
-- 说明
--   下面用 information_schema 判断后再执行，重复跑不会报错。
--   本脚本只改表结构。档位真值由管理端「探测档位」按钮触发；探测前目录会回落到
--   网关上报 / codex bundled 目录 / 启发式兜底。
--
-- 回滚
--   本脚本没有反向脚本。要退回 v6，需要重新 ADD COLUMN efforts JSON NULL /
--   default_effort VARCHAR(16) NULL；由于原值已丢弃，无法还原具体档位。执行前请备份。

SET @db := DATABASE();

-- --------------------------------------------- model_overrides 删档位列

SET @stmt := IF(
    (SELECT COUNT(*) FROM information_schema.COLUMNS
     WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'model_overrides' AND COLUMN_NAME = 'efforts') > 0,
    'ALTER TABLE model_overrides DROP COLUMN efforts',
    'DO 0'
);
PREPARE s FROM @stmt; EXECUTE s; DEALLOCATE PREPARE s;

SET @stmt := IF(
    (SELECT COUNT(*) FROM information_schema.COLUMNS
     WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'model_overrides' AND COLUMN_NAME = 'default_effort') > 0,
    'ALTER TABLE model_overrides DROP COLUMN default_effort',
    'DO 0'
);
PREPARE s FROM @stmt; EXECUTE s; DEALLOCATE PREPARE s;

INSERT INTO schema_meta(component, version, updated_at)
VALUES ('control-plane', 7, UTC_TIMESTAMP())
ON DUPLICATE KEY UPDATE version = VALUES(version), updated_at = VALUES(updated_at);

-- 校验：应返回 7。
-- SELECT version FROM schema_meta WHERE component = 'control-plane';
-- model_overrides 不应再有 efforts / default_effort 两列：
-- SHOW COLUMNS FROM model_overrides;
