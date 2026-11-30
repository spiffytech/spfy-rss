DROP INDEX `entries_user_status_published_idx`;--> statement-breakpoint
ALTER TABLE `entries` ADD `read_at` integer;--> statement-breakpoint
ALTER TABLE `entries` ADD `removed_at` integer;--> statement-breakpoint
UPDATE `entries` SET `read_at` = `published_at` WHERE `status` = 'read';--> statement-breakpoint
UPDATE `entries` SET `removed_at` = `changed_at` WHERE `status` = 'removed';--> statement-breakpoint
CREATE INDEX `entries_user_read_published_idx` ON `entries` (`user_id`,`read_at`,`published_at`);--> statement-breakpoint
CREATE INDEX `entries_feed_read_at_idx` ON `entries` (`feed_id`,`read_at`,`id`);--> statement-breakpoint
CREATE INDEX `entries_user_read_at_idx` ON `entries` (`user_id`,`read_at`,`id`);--> statement-breakpoint
ALTER TABLE `entries` DROP COLUMN `status`;