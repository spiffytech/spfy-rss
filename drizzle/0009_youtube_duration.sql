ALTER TABLE `entries` ADD `duration_seconds` integer;--> statement-breakpoint
ALTER TABLE `entries` ADD `content_from_media` integer DEFAULT false NOT NULL;