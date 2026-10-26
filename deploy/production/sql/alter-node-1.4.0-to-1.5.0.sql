-- Execution Node 表结构升级：1.4.0 → 1.5.0。schema 版本 7 → 8。
--
-- 对哪个库执行
--   每个 Node 自己的库，例如 beatrice_node_01。逐库执行，不要对 beatrice_control 执行。
--
-- 何时执行
--   已有 1.4.0 环境（schema v7）升级到 1.5.0 应用镜像之前或之后都可以，每个 Node 库
--   执行一次。新环境不用执行：init-schema-node.sql 已经是本版。
--
-- 改了什么
--   新增 usage_bindings：引擎会话（Claude CLI session uuid / Codex 根 threadId）归属
--   哪条 Server 会话。有绑定的会话由节点从引擎自己的调用记录入账，不再依赖桌面在场上报；
--   没有绑定的会话（旧客户端）照旧按桌面上报记账。
--   新增 usage_meter_applied：节点已经入账过的调用记录键，导入时去重（节点按 10 分钟把用量
--   累加进 turns 的同一行，靠它保证重读不重复记）。
--   只建两张新表，不改存量数据，不挡写入。
--
-- 说明
--   CREATE TABLE IF NOT EXISTS，重复跑不会报错。
--   Node 应用启动时也会自动建这张表，本脚本用于 DBA 自行控制变更的现场。
--   执行前请备份；回滚 = 删掉 usage_bindings 与 usage_meter_applied（之后会话回到桌面上报记账）。
--
-- 校验
--   SELECT version FROM schema_meta WHERE component = 'execution-node';   -- 应返回 8
--   SHOW TABLES LIKE 'usage_%';                                           -- 应有 usage_bindings、usage_meter_applied

CREATE TABLE IF NOT EXISTS usage_bindings (
    operator_id VARCHAR(64) NOT NULL COMMENT '用户投影 ID',
    engine VARCHAR(64) NOT NULL COMMENT '引擎：claude / codex',
    engine_session_id VARCHAR(256) NOT NULL COMMENT '引擎会话号：Claude CLI session uuid / Codex 根 threadId',
    session_id VARCHAR(64) NOT NULL COMMENT '归属的 Server 会话 ID',
    created_at VARCHAR(32) NOT NULL COMMENT '绑定时间',
    PRIMARY KEY (operator_id, engine, engine_session_id),
    KEY idx_usage_binding_sess (session_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='有绑定的会话由 Server 从引擎调用记录自己记账，客户端上报的 token 不再计入';

CREATE TABLE IF NOT EXISTS usage_meter_applied (
    record_key VARCHAR(64) NOT NULL COMMENT '已入账的引擎调用记录键（账号 + 引擎 + 记录 id 的摘要）',
    created_at VARCHAR(32) NOT NULL COMMENT '入账时间；超过节点回看窗口的定期清掉',
    PRIMARY KEY (record_key),
    KEY idx_usage_meter_applied_created (created_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='节点按 10 分钟累加入账，靠它跳过已经入过账的调用记录，重读不重复记';

INSERT INTO schema_meta(component, version, updated_at)
VALUES ('execution-node', 8, DATE_FORMAT(UTC_TIMESTAMP(), '%Y-%m-%dT%H:%i:%s'))
ON DUPLICATE KEY UPDATE version = VALUES(version), updated_at = VALUES(updated_at);
