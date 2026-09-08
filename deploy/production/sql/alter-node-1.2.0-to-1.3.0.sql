-- Execution Node 表结构升级：1.2.0 → 1.3.0（报表用的时间索引）。schema 版本 4 → 5。
--
-- 对哪个库执行
--   每个 Node 自己的库，例如 beatrice_node_01。逐库执行，不要对 beatrice_control 执行。
--
-- 何时执行
--   已有 1.2.0 环境升级到 1.3.0 应用镜像之前或之后都可以，每个 Node 库执行一次。
--   新环境不用执行：init-schema-node.sql 已经带这条索引。
--
--   **turns 行数多的现场建议在低峰手动跑这一条**：建索引期间写入会被挡住。
--   36 万行实测约 5 秒，行数是线性的。不手动跑也行，Node 应用启动时会自己建，
--   只是那一下的停顿落在启动窗口里。
--
-- 改了什么
--   turns 新增 idx_turn_created (created_at)。
--
--   已有的 idx_turn_op_created 前导列是 operator_id，只有带账号条件的查询用得上。
--   管理端「用量总览」「合规命中」这些**不带账号、只带时间窗口**的报表进不去那条
--   索引，只能扫全表，耗时随累计用量线性涨。
--
--   补这一条之后，窄窗口从扫全表变成扫窗口。36 万条 turns 实测：
--     1 天窗口   275 ms → 10.7 ms
--     7 天窗口   306 ms →   75 ms
--   窗口宽到占全表两成以上时优化器会自己放弃它改回扫描 —— 那是对的判断，不用管；
--   宽窗口的耗时大头是 COUNT(DISTINCT)，不是扫描，索引本来就救不了。
--
--   代价：turns 多一条索引要维护，写入略慢，磁盘按 36 万行约 +47MB 估。
--
-- 说明
--   下面用 information_schema 判断后再执行，重复跑不会报错。

SET @db := DATABASE();

SET @stmt := IF(
    (SELECT COUNT(*) FROM information_schema.STATISTICS
     WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'turns' AND INDEX_NAME = 'idx_turn_created') = 0,
    'CREATE INDEX idx_turn_created ON turns (created_at)',
    'DO 0'
);
PREPARE s FROM @stmt; EXECUTE s; DEALLOCATE PREPARE s;

INSERT INTO schema_meta(component, version, updated_at)
VALUES ('execution-node', 5, DATE_FORMAT(UTC_TIMESTAMP(), '%Y-%m-%dT%H:%i:%s'))
ON DUPLICATE KEY UPDATE version = VALUES(version), updated_at = VALUES(updated_at);

-- 校验：应返回 5，且 turns 上能看到 idx_turn_created。
-- SELECT version FROM schema_meta WHERE component = 'execution-node';
-- SHOW INDEX FROM turns WHERE Key_name = 'idx_turn_created';
