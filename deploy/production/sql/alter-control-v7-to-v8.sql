-- Control Plane 表结构升级：schema 版本 7 → 8（模型目录不再物化成登记表）。
--
-- 对哪个库执行
--   beatrice_control（或现场给 CP 起的独立库名）。**不要对 Node 库执行。**
--   Node 库本版无表结构变更。
--
-- 何时执行
--   已有 schema v7 环境换本版 CP 镜像之前或之后都可以，执行一次即可。
--   新环境不用执行：init-schema-control.sql 已经是本版。
--
-- 改了什么
--   模型目录原来被物化成一张 `models` 登记表，同时扮演三个角色：上游供给的事实、
--   管理端可勾选的清单、分组绑定的外键目标。它只增不删（删行会 CASCADE 掉管理员
--   配好的分组），于是一次刷新刷不出来的模型永远挂在目录里，点进去必然失败。
--
--   本版把目录降级成「对上游的一次读取 + 短期缓存」，登记表整个删掉：
--
--   schema v7 → v8
--     model_overrides       ADD COLUMN is_manual TINYINT(1) NOT NULL DEFAULT 0。
--                           原来「手工添加的模型」靠 models 表 origin='manual' 表达，
--                           登记表删掉后改用这个标记；它同时豁免目录刷新时的自动剪枝。
--     model_group_models    DROP FOREIGN KEY fk_control_group_models_model。
--                           绑定退化成一份纯「选择」（group_id, engine, model_id），
--                           不再指向登记表。旧数据原样保留（存的就是模型 id 字符串）。
--     models                DROP TABLE。模型在不在由当期上游目录回答。
--
--   行为变化（B）：某次刷新成功后，凡是「同一认证模式同一引擎、上一次目录里有、
--   这次没有」的模型，会从该引擎的所有分组绑定里删掉 —— 即「模型下架自动从分组
--   移除」。因为差集只在同一个快照桶内计算，切换认证模式不会误剪；手工添加的模型
--   （is_manual=1）不在任何目录里，天然豁免。
--
-- 数据影响
--   分组绑定、显示名、上下文窗口、辅助模型标记全部保留。会丢的只有「真正从上游
--   下架」的模型的分组勾选，这是本版预期行为；模型重新上架后需在分组里重勾。
--   旧 models.origin='manual' 的行不迁移（那行本身没有管理配置），管理员若要保留
--   某个手工模型，在管理端重新「添加模型」即可。
--
-- 说明
--   下面用 information_schema 判断后再执行，重复跑不会报错。
--   执行前请备份；本脚本没有反向脚本（回滚需重新 create models 表并补回外键，
--   已剪掉的分组绑定无法还原）。
--
-- 校验
--   SELECT version FROM schema_meta WHERE component = 'control-plane';   -- 应返回 8
--   SHOW TABLES LIKE 'models';                                           -- 应为空
--   SHOW COLUMNS FROM model_overrides;                                   -- 应含 is_manual

SET @db := DATABASE();

-- --------------------------------------------- model_overrides 加 is_manual

SET @stmt := IF(
    (SELECT COUNT(*) FROM information_schema.COLUMNS
     WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'model_overrides' AND COLUMN_NAME = 'is_manual') = 0,
    'ALTER TABLE model_overrides ADD COLUMN is_manual TINYINT(1) NOT NULL DEFAULT 0 '
    'COMMENT ''1=管理员手工添加的模型；豁免目录刷新的自动剪枝'' AFTER is_oneshot',
    'DO 0'
);
PREPARE s FROM @stmt; EXECUTE s; DEALLOCATE PREPARE s;

-- --------------------------------------------- 绑定表去掉指向 models 的外键

SET @fk := (
    SELECT CONSTRAINT_NAME FROM information_schema.KEY_COLUMN_USAGE
    WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'model_group_models'
      AND REFERENCED_TABLE_NAME = 'models' AND REFERENCED_COLUMN_NAME = 'id'
    LIMIT 1
);
SET @stmt := IF(@fk IS NULL, 'DO 0', CONCAT('ALTER TABLE model_group_models DROP FOREIGN KEY `', @fk, '`'));
PREPARE s FROM @stmt; EXECUTE s; DEALLOCATE PREPARE s;

-- --------------------------------------------- 删登记表

DROP TABLE IF EXISTS models;

INSERT INTO schema_meta(component, version, updated_at)
VALUES ('control-plane', 8, UTC_TIMESTAMP())
ON DUPLICATE KEY UPDATE version = VALUES(version), updated_at = VALUES(updated_at);
