CREATE TABLE `script_version` (
	`connection_id` text NOT NULL,
	`version` text NOT NULL,
	`seq` integer NOT NULL,
	`tools` text NOT NULL,
	`allowed_hosts` text NOT NULL,
	`secret_enc` text NOT NULL,
	`created_at` integer DEFAULT (cast(unixepoch('subsecond') * 1000 as integer)) NOT NULL,
	PRIMARY KEY(`connection_id`, `version`),
	FOREIGN KEY (`connection_id`) REFERENCES `connection`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
ALTER TABLE `connection` ADD `active_script_version` text;