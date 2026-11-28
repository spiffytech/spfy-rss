ALTER TABLE `feeds` ADD `websub_topic` text;--> statement-breakpoint
ALTER TABLE `feeds` ADD `websub_secret` text;--> statement-breakpoint
ALTER TABLE `feeds` ADD `websub_retry_at` integer;