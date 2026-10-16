/*!40101 SET @saved_cs_client     = @@character_set_client */;
/*!50503 SET character_set_client = utf8mb4 */;
CREATE TABLE `model_group_models` (
  `group_id` varchar(64) NOT NULL,
  `engine` varchar(16) NOT NULL,
  `model_id` varchar(190) NOT NULL,
  `created_at` varchar(40) NOT NULL,
  PRIMARY KEY (`group_id`,`engine`,`model_id`),
  KEY `idx_control_model_group_models_model` (`model_id`),
  CONSTRAINT `fk_control_group_models_group` FOREIGN KEY (`group_id`) REFERENCES `model_groups` (`id`) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;
/*!40101 SET character_set_client = @saved_cs_client */;
/*!40101 SET @saved_cs_client     = @@character_set_client */;
/*!50503 SET character_set_client = utf8mb4 */;
CREATE TABLE `model_groups` (
  `id` varchar(64) NOT NULL,
  `name` varchar(128) NOT NULL,
  `description` varchar(512) DEFAULT NULL,
  `created_at` varchar(40) NOT NULL,
  `updated_at` varchar(40) NOT NULL,
  PRIMARY KEY (`id`),
  UNIQUE KEY `uq_control_model_groups_name` (`name`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;
/*!40101 SET character_set_client = @saved_cs_client */;
/*!40101 SET @saved_cs_client     = @@character_set_client */;
/*!50503 SET character_set_client = utf8mb4 */;
CREATE TABLE `model_overrides` (
  `engine` varchar(16) NOT NULL,
  `model_id` varchar(190) NOT NULL,
  `display_name_override` varchar(128) DEFAULT NULL,
  `context_window` int DEFAULT NULL,
  `is_oneshot` tinyint(1) NOT NULL DEFAULT '0',
  `is_manual` tinyint(1) NOT NULL DEFAULT '0',
  `custom_efforts` json DEFAULT NULL,
  `updated_at` varchar(40) NOT NULL,
  PRIMARY KEY (`engine`,`model_id`),
  KEY `idx_control_model_overrides_oneshot` (`engine`,`is_oneshot`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;
/*!40101 SET character_set_client = @saved_cs_client */;
/*!40101 SET @saved_cs_client     = @@character_set_client */;
/*!50503 SET character_set_client = utf8mb4 */;
CREATE TABLE `node_credentials` (
  `id` varchar(64) NOT NULL,
  `node_id` varchar(64) NOT NULL,
  `credential_hash` varchar(64) NOT NULL,
  `created_at` varchar(40) NOT NULL,
  `last_used_at` varchar(40) DEFAULT NULL,
  `revoked_at` varchar(40) DEFAULT NULL,
  PRIMARY KEY (`id`),
  KEY `idx_control_node_credentials_node` (`node_id`),
  UNIQUE KEY `uq_control_node_credential_hash` (`credential_hash`),
  CONSTRAINT `fk_control_credential_node` FOREIGN KEY (`node_id`) REFERENCES `nodes` (`id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;
/*!40101 SET character_set_client = @saved_cs_client */;
/*!40101 SET @saved_cs_client     = @@character_set_client */;
/*!50503 SET character_set_client = utf8mb4 */;
CREATE TABLE `node_registrations` (
  `node_id` varchar(64) NOT NULL,
  `reason` varchar(32) NOT NULL,
  `status` varchar(32) NOT NULL DEFAULT 'pending',
  `name` varchar(128) NOT NULL,
  `public_url` varchar(2048) NOT NULL,
  `management_url` varchar(2048) DEFAULT NULL,
  `server_version` varchar(128) DEFAULT NULL,
  `credential_hash` varchar(64) NOT NULL,
  `source_ip` varchar(64) DEFAULT NULL,
  `attempts` int NOT NULL DEFAULT '1',
  `first_seen_at` varchar(40) NOT NULL,
  `last_seen_at` varchar(40) NOT NULL,
  PRIMARY KEY (`node_id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;
/*!40101 SET character_set_client = @saved_cs_client */;
/*!40101 SET @saved_cs_client     = @@character_set_client */;
/*!50503 SET character_set_client = utf8mb4 */;
CREATE TABLE `nodes` (
  `id` varchar(64) NOT NULL,
  `name` varchar(128) NOT NULL,
  `public_url` varchar(2048) NOT NULL,
  `status` varchar(32) NOT NULL DEFAULT 'offline',
  `server_version` varchar(128) DEFAULT NULL,
  `last_heartbeat_at` varchar(40) DEFAULT NULL,
  `metadata_json` json DEFAULT NULL,
  `desired_config_revision` bigint NOT NULL DEFAULT '0',
  `applied_config_revision` bigint NOT NULL DEFAULT '0',
  `config_sync_status` varchar(32) NOT NULL DEFAULT 'pending',
  `config_sync_error` text,
  `config_applied_at` varchar(40) DEFAULT NULL,
  `created_at` varchar(40) NOT NULL,
  `updated_at` varchar(40) NOT NULL,
  PRIMARY KEY (`id`),
  UNIQUE KEY `uq_control_nodes_name` (`name`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;
/*!40101 SET character_set_client = @saved_cs_client */;
/*!40101 SET @saved_cs_client     = @@character_set_client */;
/*!50503 SET character_set_client = utf8mb4 */;
CREATE TABLE `operator_migrations` (
  `id` varchar(64) NOT NULL,
  `user_id` varchar(64) NOT NULL,
  `source_node_id` varchar(64) NOT NULL,
  `target_node_id` varchar(64) NOT NULL,
  `state` varchar(32) NOT NULL DEFAULT 'running',
  `phase` varchar(32) NOT NULL DEFAULT 'preflight',
  `flipped` tinyint(1) NOT NULL DEFAULT '0',
  `error_text` text,
  `bytes_total` bigint DEFAULT NULL,
  `bytes_done` bigint DEFAULT NULL,
  `files_total` bigint DEFAULT NULL,
  `cancel_requested` tinyint(1) NOT NULL DEFAULT '0',
  `created_at` varchar(40) NOT NULL,
  `updated_at` varchar(40) NOT NULL,
  `finished_at` varchar(40) DEFAULT NULL,
  PRIMARY KEY (`id`),
  KEY `idx_control_migrations_state` (`state`),
  KEY `idx_control_migrations_user` (`user_id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;
/*!40101 SET character_set_client = @saved_cs_client */;
/*!40101 SET @saved_cs_client     = @@character_set_client */;
/*!50503 SET character_set_client = utf8mb4 */;
CREATE TABLE `platform_settings` (
  `setting_key` varchar(128) NOT NULL,
  `value_json` mediumtext NOT NULL,
  `updated_at` varchar(40) NOT NULL,
  `updated_by` varchar(128) DEFAULT NULL,
  PRIMARY KEY (`setting_key`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;
/*!40101 SET character_set_client = @saved_cs_client */;
/*!40101 SET @saved_cs_client     = @@character_set_client */;
/*!50503 SET character_set_client = utf8mb4 */;
CREATE TABLE `schema_meta` (
  `component` varchar(64) NOT NULL,
  `version` int NOT NULL,
  `updated_at` varchar(40) NOT NULL,
  PRIMARY KEY (`component`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;
/*!40101 SET character_set_client = @saved_cs_client */;
/*!40101 SET @saved_cs_client     = @@character_set_client */;
/*!50503 SET character_set_client = utf8mb4 */;
CREATE TABLE `user_node_assignments` (
  `user_id` varchar(64) NOT NULL,
  `node_id` varchar(64) NOT NULL,
  `revision` bigint NOT NULL DEFAULT '1',
  `assigned_at` varchar(40) NOT NULL,
  `updated_at` varchar(40) NOT NULL,
  PRIMARY KEY (`user_id`),
  KEY `idx_control_assignments_node` (`node_id`),
  CONSTRAINT `fk_control_assignment_node` FOREIGN KEY (`node_id`) REFERENCES `nodes` (`id`),
  CONSTRAINT `fk_control_assignment_user` FOREIGN KEY (`user_id`) REFERENCES `users` (`id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;
/*!40101 SET character_set_client = @saved_cs_client */;
/*!40101 SET @saved_cs_client     = @@character_set_client */;
/*!50503 SET character_set_client = utf8mb4 */;
CREATE TABLE `users` (
  `id` varchar(64) NOT NULL,
  `username` varchar(128) NOT NULL,
  `display_name` varchar(256) NOT NULL,
  `password_hash` varchar(256) NOT NULL,
  `active` tinyint(1) NOT NULL DEFAULT '1',
  `lifecycle` varchar(32) NOT NULL DEFAULT 'active',
  `model_group_id` varchar(64) DEFAULT NULL,
  `session_epoch` bigint NOT NULL DEFAULT '1',
  `last_login_at` varchar(40) DEFAULT NULL,
  `created_at` varchar(40) NOT NULL,
  `updated_at` varchar(40) NOT NULL,
  PRIMARY KEY (`id`),
  KEY `idx_control_users_model_group` (`model_group_id`),
  UNIQUE KEY `uq_control_users_username` (`username`),
  CONSTRAINT `fk_control_users_model_group` FOREIGN KEY (`model_group_id`) REFERENCES `model_groups` (`id`) ON DELETE SET NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;
/*!40101 SET character_set_client = @saved_cs_client */;
