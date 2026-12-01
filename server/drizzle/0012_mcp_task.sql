CREATE TABLE `mcp_task` (
	`id` text PRIMARY KEY NOT NULL,
	`token_id` text NOT NULL,
	`org_id` text NOT NULL,
	`connection_id` text,
	`tool` text NOT NULL,
	`status` text NOT NULL,
	`approval_id` text,
	`result_enc` text,
	`error` text,
	`ttl_ms` integer NOT NULL,
	`expires_at` integer NOT NULL,
	`created_at` integer DEFAULT (cast(unixepoch('subsecond') * 1000 as integer)) NOT NULL,
	`updated_at` integer DEFAULT (cast(unixepoch('subsecond') * 1000 as integer)) NOT NULL,
	FOREIGN KEY (`connection_id`) REFERENCES `connection`(`id`) ON UPDATE no action ON DELETE set null,
	FOREIGN KEY (`approval_id`) REFERENCES `tool_approval`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE INDEX `mcp_task_token_created_idx` ON `mcp_task` (`token_id`,`created_at`,`id`);--> statement-breakpoint
CREATE INDEX `mcp_task_expires_idx` ON `mcp_task` (`expires_at`);