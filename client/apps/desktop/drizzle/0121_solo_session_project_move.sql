ALTER TABLE `sessions` ADD `pending_project_move` text;--> statement-breakpoint
ALTER TABLE `sessions` ADD `project_moved` integer DEFAULT false NOT NULL;