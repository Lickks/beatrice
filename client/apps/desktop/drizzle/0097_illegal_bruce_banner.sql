CREATE TABLE IF NOT EXISTS `messages_fts_rows` (
	`fts_rowid` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`message_id` text NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS `messages_fts_rows_message_id_idx` ON `messages_fts_rows` (`message_id`);--> statement-breakpoint
DROP TABLE IF EXISTS `media_invocations`;--> statement-breakpoint
ALTER TABLE `schedules` ADD `remote_host_id` text;--> statement-breakpoint
ALTER TABLE `skill_usage_exposures` ADD `origin` text DEFAULT 'local' NOT NULL;--> statement-breakpoint
CREATE INDEX `idx_skill_usage_exposures_origin_skill` ON `skill_usage_exposures` (`origin`,`skill_name`);--> statement-breakpoint
ALTER TABLE `skill_usage_sources` ADD `origin` text DEFAULT 'local' NOT NULL;