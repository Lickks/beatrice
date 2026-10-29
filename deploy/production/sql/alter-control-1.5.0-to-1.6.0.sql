-- Control Plane 表结构升级：1.5.0 → 1.6.0。schema 版本不变（仍为 14）。
--
-- 对哪个库执行
--   beatrice_control（或现场给 CP 起的独立库名）。**不要对 Node 库执行。**
--
-- 何时执行
--   已有 1.5.0 环境升级到 1.6.0 应用镜像之前或之后都可以，执行一次即可。
--   新环境不用执行：init-schema-control.sql 已经是本版。
--
-- 改了什么
--   团队协作（Team 模式）：
--     team_run_messages 新增 output_truncated   工具输出只存了节点回报的前 8192 字节预览时为 1；存量行为 0
--     team_events                               删表：实时事件改为只在内存里推送，不再落库、不再回放
--   加列带默认值，不改存量数据，不挡写入；team_events 里只是已推送过的事件，没有要保留的数据。
--
-- 说明
--   先查 information_schema，列已存在就跳过，重复跑不会报错。CP 启动时也会自动补齐。
--   执行前请备份；回滚 = 删掉 output_truncated 这一列（team_events 表不再使用，无需重建）。
--
-- 校验
--   SELECT COUNT(*) FROM information_schema.COLUMNS
--    WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'team_run_messages'
--      AND COLUMN_NAME = 'output_truncated';                                  -- 应为 1
--   SELECT COUNT(*) FROM information_schema.TABLES
--    WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'team_events';          -- 应为 0

SET @db := DATABASE();

SET @stmt := IF(
    (SELECT COUNT(*) FROM information_schema.COLUMNS
     WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'team_run_messages' AND COLUMN_NAME = 'output_truncated') = 0,
    'ALTER TABLE team_run_messages ADD COLUMN output_truncated BOOL NOT NULL DEFAULT 0 COMMENT ''output 只是前 8192 字节预览，后面的节点没有上传'' AFTER output',
    'DO 0'
);
PREPARE s FROM @stmt; EXECUTE s; DEALLOCATE PREPARE s;

DROP TABLE IF EXISTS team_events;
