-- Existing v1/v2 databases are validated before adopting this baseline.
CREATE TABLE IF NOT EXISTS `metadata` (
	`key` text PRIMARY KEY NOT NULL,
	`value` text NOT NULL
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS `records` (
	`seq` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`kind` text NOT NULL,
	`id` text NOT NULL,
	`value` text NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS `records_kind_id_unique` ON `records` (`kind`,`id`);--> statement-breakpoint
CREATE TABLE IF NOT EXISTS `requests` (
	`scope` text NOT NULL,
	`key` text NOT NULL,
	`hash` text NOT NULL,
	`value` text NOT NULL,
	PRIMARY KEY(`scope`, `key`)
);
--> statement-breakpoint
-- Commit the compatibility marker with the schema and Drizzle journal, so a
-- process exit immediately after migration does not leave an unversioned store.
INSERT INTO `metadata` (`key`, `value`) VALUES ('schemaVersion', '2')
ON CONFLICT (`key`) DO UPDATE SET `value` = excluded.`value`;
