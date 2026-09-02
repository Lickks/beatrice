-- Execution Node 表结构升级：1.0.0 → 1.1.0（模型分组 + token 额度）。schema 版本 2 → 3。
--
-- 对哪个库执行
--   每个 Node 自己的库，例如 beatrice_node_01。逐库执行，不要对 beatrice_control 执行。
--   CP 库另有 alter-control-1.0.0-to-1.1.0.sql，两份不能互换。
--
-- 何时执行
--   已有 1.0.0 环境升级到 1.1.0 应用镜像之前或之后都可以，每个 Node 库执行一次。
--   新环境不用执行：init-schema-node.sql 已经带这两列。
--
-- 改了什么
--   operators 新增 model_group_id：CP 把用户挂的模型分组随用户投影推下来，节点
--   据此过滤该账号能看到、能用的模型。NULL = 没挂组 = 全放行。
--   分组里有哪些模型不存这张表，跟着运行时配置下发（CP 的分组表才是事实）。
--   不加外键：分组定义不在 Node 库里。
--
--   operators 新增 token_quota_5h：该账号在每一档 5 小时订阅窗口里最多能处理多少
--   token（输入+输出+缓存读+缓存写）。NULL = 跟随全局默认值，0 = 不限，>0 = 该用户上限。
--   用量不存这张表，判定时按窗口现算 turns 表，所以不需要余额列，也不会有对账问题。
--
-- 说明
--   下面用 information_schema 判断后再执行，重复跑不会报错。
--   Node 应用启动时也会自动做同样的升级，本脚本用于 DBA 自行控制变更的现场。

SET @db := DATABASE();

SET @stmt := IF(
    (SELECT COUNT(*) FROM information_schema.COLUMNS
     WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'operators' AND COLUMN_NAME = 'model_group_id') = 0,
    'ALTER TABLE operators ADD COLUMN model_group_id VARCHAR(64) NULL COMMENT ''CP 投影下来的模型分组 id；NULL=没挂组=全放行''',
    'DO 0'
);
PREPARE s FROM @stmt; EXECUTE s; DEALLOCATE PREPARE s;

SET @stmt := IF(
    (SELECT COUNT(*) FROM information_schema.COLUMNS
     WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'operators' AND COLUMN_NAME = 'token_quota_5h') = 0,
    'ALTER TABLE operators ADD COLUMN token_quota_5h BIGINT NULL COMMENT ''每档 5 小时 token 上限；NULL=跟全局，0=不限，>0=该用户上限''',
    'DO 0'
);
PREPARE s FROM @stmt; EXECUTE s; DEALLOCATE PREPARE s;

INSERT INTO schema_meta(component, version, updated_at)
VALUES ('execution-node', 3, DATE_FORMAT(UTC_TIMESTAMP(), '%Y-%m-%dT%H:%i:%s'))
ON DUPLICATE KEY UPDATE version = VALUES(version), updated_at = VALUES(updated_at);

-- 校验：应返回 3，且 operators 里有 model_group_id 和 token_quota_5h 两列。
-- SELECT version FROM schema_meta WHERE component = 'execution-node';
-- SHOW COLUMNS FROM operators LIKE 'model_group_id';
-- SHOW COLUMNS FROM operators LIKE 'token_quota_5h';
