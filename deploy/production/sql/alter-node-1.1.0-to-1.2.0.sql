-- Execution Node 表结构升级：1.1.0 → 1.2.0（每轮用量记引擎）。schema 版本 3 → 4。
--
-- 对哪个库执行
--   每个 Node 自己的库，例如 beatrice_node_01。逐库执行，不要对 beatrice_control 执行。
--
-- 何时执行
--   已有 1.1.0 环境升级到 1.2.0 应用镜像之前或之后都可以，每个 Node 库执行一次。
--   新环境不用执行：init-schema-node.sql 已经带这一列。
--
-- 改了什么
--   turns 新增 engine：这一轮烧在哪个引擎上（claude / codex）。此前只有 sessions 有
--   engine，管理端要拆 token 归属只能 join sessions 或去解析 note 文本。
--   值由服务端按绑定的会话行派生，不听客户端。
--   升级前的老行没有引擎信息，按 DEFAULT 'claude' 记。
--
-- 说明
--   下面用 information_schema 判断后再执行，重复跑不会报错。
--   Node 应用启动时也会自动做同样的升级，本脚本用于 DBA 自行控制变更的现场。

SET @db := DATABASE();

SET @stmt := IF(
    (SELECT COUNT(*) FROM information_schema.COLUMNS
     WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'turns' AND COLUMN_NAME = 'engine') = 0,
    'ALTER TABLE turns ADD COLUMN engine VARCHAR(64) NOT NULL DEFAULT ''claude'' COMMENT ''这一轮烧在哪个引擎上：claude / codex；服务端按绑定会话派生，不听客户端''',
    'DO 0'
);
PREPARE s FROM @stmt; EXECUTE s; DEALLOCATE PREPARE s;

INSERT INTO schema_meta(component, version, updated_at)
VALUES ('execution-node', 4, DATE_FORMAT(UTC_TIMESTAMP(), '%Y-%m-%dT%H:%i:%s'))
ON DUPLICATE KEY UPDATE version = VALUES(version), updated_at = VALUES(updated_at);

-- 校验：应返回 4，且 turns 里有 engine 列。
-- SELECT version FROM schema_meta WHERE component = 'execution-node';
-- SHOW COLUMNS FROM turns LIKE 'engine';
