-- Execution Node 表结构升级：1.1.0 → 1.2.0（用量与拒答都记引擎）。schema 版本 3 → 4。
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
--   compliance_hits 新增 engine：这条拒答来自哪个引擎。两侧语义完全不同——claude
--   的 category 是 Anthropic 安全分类器的原始值（cyber / bio / …）、带模型名；
--   codex 的 category 是 app-server 回的结构化错误标识，协议里根本不带模型名。
--   不标引擎的话，两种拒答混在一张表里，管理端既解释不了空白的模型列，也说不清
--   一条命中该按谁的口径追。
--   这一列**不能**默认成 claude：compliance_hits 从 1.1.0 起就同时收两种来源，
--   把历史行一律记成 claude 是编数据。老行留空串，管理端显示「未记录」。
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

SET @stmt := IF(
    (SELECT COUNT(*) FROM information_schema.COLUMNS
     WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'compliance_hits' AND COLUMN_NAME = 'engine') = 0,
    'ALTER TABLE compliance_hits ADD COLUMN engine VARCHAR(64) NOT NULL DEFAULT '''' COMMENT ''拒答来自哪个引擎：claude / codex；空串=补列之前写的老行，那时没记'' AFTER session_id',
    'DO 0'
);
PREPARE s FROM @stmt; EXECUTE s; DEALLOCATE PREPARE s;

ALTER TABLE compliance_hits
    MODIFY COLUMN session_id VARCHAR(64) NOT NULL COMMENT '触发所在会话 ID，claude 是会话号 / codex 是 threadId',
    MODIFY COLUMN category VARCHAR(64) NOT NULL COMMENT '分类原始值，口径跟引擎走：claude 是 Anthropic 安全分类器的 cyber / bio 等，codex 是 app-server 回的结构化错误标识',
    MODIFY COLUMN explanation TEXT NULL COMMENT '引擎给出的拒答说明原文',
    MODIFY COLUMN model VARCHAR(128) NULL COMMENT '该轮使用的模型名；codex 协议不带模型名，那侧恒为空',
    COMMENT='引擎侧安全策略拒答命中记录；不加外键，命中必须无条件落库';

INSERT INTO schema_meta(component, version, updated_at)
VALUES ('execution-node', 4, DATE_FORMAT(UTC_TIMESTAMP(), '%Y-%m-%dT%H:%i:%s'))
ON DUPLICATE KEY UPDATE version = VALUES(version), updated_at = VALUES(updated_at);

-- 校验：应返回 4，且 turns 与 compliance_hits 里都有 engine 列。
-- SELECT version FROM schema_meta WHERE component = 'execution-node';
-- SHOW COLUMNS FROM turns LIKE 'engine';
-- SHOW COLUMNS FROM compliance_hits LIKE 'engine';
