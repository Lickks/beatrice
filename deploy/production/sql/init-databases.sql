-- Beatrice 共享 MySQL 初始化
--
-- 由 DBA 在共享 MySQL 上执行一次。替换来源主机和密码后再执行。
-- 不要把真实密码写入交付介质或版本库。
--
-- 本脚本只创建数据库、账号和最小权限。
-- 建表执行 init-schema-control.sql、init-schema-node.sql。
-- 已有环境的表结构变更执行同目录 ALTER，不要重跑本文件。
--
-- 新增 Execution Node 时，复制下方 Node 段，改库名、账号和来源主机后执行。

CREATE DATABASE IF NOT EXISTS beatrice_control
  CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
CREATE USER IF NOT EXISTS 'beatrice_cp'@'<CP来源主机>' IDENTIFIED BY '<CP数据库密码>';
GRANT SELECT, INSERT, UPDATE, DELETE, CREATE, ALTER, INDEX, DROP, REFERENCES,
      CREATE TEMPORARY TABLES, LOCK TABLES
  ON beatrice_control.* TO 'beatrice_cp'@'<CP来源主机>';

CREATE DATABASE IF NOT EXISTS beatrice_node_01
  CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
CREATE USER IF NOT EXISTS 'beatrice_node_01'@'<Node-01来源主机>' IDENTIFIED BY '<Node-01数据库密码>';
GRANT SELECT, INSERT, UPDATE, DELETE, CREATE, ALTER, INDEX, DROP, REFERENCES,
      CREATE TEMPORARY TABLES, LOCK TABLES
  ON beatrice_node_01.* TO 'beatrice_node_01'@'<Node-01来源主机>';

CREATE DATABASE IF NOT EXISTS beatrice_node_02
  CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
CREATE USER IF NOT EXISTS 'beatrice_node_02'@'<Node-02来源主机>' IDENTIFIED BY '<Node-02数据库密码>';
GRANT SELECT, INSERT, UPDATE, DELETE, CREATE, ALTER, INDEX, DROP, REFERENCES,
      CREATE TEMPORARY TABLES, LOCK TABLES
  ON beatrice_node_02.* TO 'beatrice_node_02'@'<Node-02来源主机>';

FLUSH PRIVILEGES;
