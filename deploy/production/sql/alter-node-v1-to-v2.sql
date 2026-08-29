-- Execution Node 表结构升级：v1 → v2。
--
-- 对哪个库执行
--   每个 Node 自己的库，例如 beatrice_node_01。逐库执行，不要对 beatrice_control 执行。
--
-- 何时执行
--   已有环境升级到本版应用镜像之前或之后都可以，每个 Node 库执行一次。
--   新环境不用执行：init-schema-node.sql 已经带 turn_group。
--
-- 改了什么
--   turns 新增 turn_group：一轮里每个模型各记一行（子 agent 常跑主线之外的模型），
--   同轮的几行共用这个值。轮次统计改成按它去重，老数据为 NULL、按行本身算一轮，
--   历史数字不变。
--
-- 说明
--   下面用 information_schema 判断后再执行，重复跑不会报错。
--   Node 应用启动时也会自动做同样的升级，本脚本用于 DBA 自行控制变更的现场。

SET @db := DATABASE();

SET @stmt := IF(
    (SELECT COUNT(*) FROM information_schema.COLUMNS
     WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'turns' AND COLUMN_NAME = 'turn_group') = 0,
    'ALTER TABLE turns ADD COLUMN turn_group VARCHAR(64) NULL COMMENT ''同一轮拆出的多条模型行共用；轮次统计按它去重，NULL 的老行按行本身算一轮''',
    'DO 0'
);
PREPARE s FROM @stmt; EXECUTE s; DEALLOCATE PREPARE s;

INSERT INTO schema_meta(component, version, updated_at)
VALUES ('execution-node', 2, DATE_FORMAT(UTC_TIMESTAMP(), '%Y-%m-%dT%H:%i:%s'))
ON DUPLICATE KEY UPDATE version = VALUES(version), updated_at = VALUES(updated_at);

-- 校验：应返回 2，且 turns 有 turn_group 列。
-- SELECT version FROM schema_meta WHERE component = 'execution-node';
-- SHOW COLUMNS FROM turns LIKE 'turn_group';
