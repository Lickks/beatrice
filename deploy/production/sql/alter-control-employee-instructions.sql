-- 对现有控制面数据库执行。新库已由 init-schema-control.sql 建好。
-- 这一步会重建 team_employees 表，请在停写窗口执行。既有指令会保留。
-- 已是 MEDIUMTEXT 时跳过；已有长指令的库回滚应用时保留列宽。

SET @stmt := IF(
    (SELECT DATA_TYPE FROM information_schema.COLUMNS
     WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'team_employees' AND COLUMN_NAME = 'instructions') = 'text',
    'ALTER TABLE team_employees MODIFY COLUMN instructions MEDIUMTEXT NOT NULL',
    'DO 0'
);
PREPARE s FROM @stmt; EXECUTE s; DEALLOCATE PREPARE s;
