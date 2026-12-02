CREATE TABLE `task_nodes` (
	`seq` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`id` text NOT NULL,
	`router_id` text NOT NULL,
	`parent_id` text,
	`title` text NOT NULL,
	`goal` text NOT NULL,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL,
	`deleted_at` text
);
--> statement-breakpoint
CREATE UNIQUE INDEX `task_nodes_id_unique` ON `task_nodes` (`id`);--> statement-breakpoint
CREATE UNIQUE INDEX `task_one_active_root_per_router` ON `task_nodes` (`router_id`) WHERE "task_nodes"."parent_id" IS NULL AND "task_nodes"."deleted_at" IS NULL;--> statement-breakpoint
CREATE INDEX `task_active_children` ON `task_nodes` (`parent_id`,`seq`) WHERE "task_nodes"."deleted_at" IS NULL;