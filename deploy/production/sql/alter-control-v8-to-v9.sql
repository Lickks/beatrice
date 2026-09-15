-- Control Plane 表结构升级：schema 版本 8 → 9（用户跨节点迁移作业表）。
--
-- 对哪个库执行
--   beatrice_control（或现场给 CP 起的独立库名）。**不要对 Node 库执行。**
--   Node 库本版无表结构变更。
--
-- 何时执行
--   已有 schema v8 环境换本版 CP 镜像之前或之后都可以，执行一次即可。
--   新环境不用执行：init-schema-control.sql 已经是本版。
--
-- 改了什么
--   管理端「归属节点」原来是纯路由改派：只改 user_node_assignments 一行，账号在
--   目标节点从零 provision，源节点的数据一概不动。本版把改派升级成真迁移（先搬
--   数据再翻归属），迁移是个长过程，需要有地方记进度、兜住失败回滚，于是新增一张
--   作业表 operator_migrations。
--
--   schema v8 → v9
--     operator_migrations   NEW TABLE。一次迁移一行，记源/目标节点、当前阶段
--                           （phase）、状态（running/succeeded/failed）、是否已翻
--                           归属（flipped）、归档大小与 SHA-256、失败原因。
--
-- 数据影响
--   纯新增表，无破坏性变更，既有数据一律不动。旧环境升级后
--   user_node_assignments 的语义变为「当前归属」，迁移成功时照常 revision+1。
--
-- 说明
--   下面用 information_schema 判断后再执行，重复跑不会报错。
--   执行前请备份；本脚本没有反向脚本（回滚 = DROP TABLE operator_migrations）。
--
-- 校验
--   SELECT version FROM schema_meta WHERE component = 'control-plane';   -- 应返回 9
--   SHOW TABLES LIKE 'operator_migrations';                              -- 应有这一张

SET @db := DATABASE();

SET @stmt := IF(
    (SELECT COUNT(*) FROM information_schema.TABLES
     WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'operator_migrations') = 0,
    'CREATE TABLE operator_migrations ('
    '  id VARCHAR(64) PRIMARY KEY COMMENT ''迁移作业 ID'','
    '  user_id VARCHAR(64) NOT NULL COMMENT ''被迁移的用户 ID'','
    '  source_node_id VARCHAR(64) NOT NULL COMMENT ''源执行节点 ID'','
    '  target_node_id VARCHAR(64) NOT NULL COMMENT ''目标执行节点 ID'','
    '  state VARCHAR(32) NOT NULL DEFAULT ''running'' COMMENT ''running / succeeded / failed'','
    '  phase VARCHAR(32) NOT NULL DEFAULT ''preflight'' COMMENT ''当前阶段'','
    '  flipped TINYINT(1) NOT NULL DEFAULT 0 COMMENT ''归属是否已切到目标节点'','
    '  error_text TEXT NULL COMMENT ''失败原因'','
    '  payload_bytes BIGINT NULL COMMENT ''归档字节数'','
    '  sha256 VARCHAR(64) NULL COMMENT ''归档 SHA-256'','
    '  created_at VARCHAR(40) NOT NULL,'
    '  updated_at VARCHAR(40) NOT NULL,'
    '  finished_at VARCHAR(40) NULL,'
    '  KEY idx_control_migrations_user (user_id),'
    '  KEY idx_control_migrations_state (state)'
    ') ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT ''用户跨节点迁移作业与进度''',
    'DO 0'
);
PREPARE s FROM @stmt; EXECUTE s; DEALLOCATE PREPARE s;

INSERT INTO schema_meta(component, version, updated_at)
VALUES ('control-plane', 9, UTC_TIMESTAMP())
ON DUPLICATE KEY UPDATE version = VALUES(version), updated_at = VALUES(updated_at);
