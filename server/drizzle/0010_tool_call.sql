CREATE TABLE `tool_call` (
	`id` text PRIMARY KEY NOT NULL,
	`org_id` text NOT NULL,
	`project_id` text,
	`token_id` text NOT NULL,
	`token_name` text NOT NULL,
	`actor` text NOT NULL,
	`connection_id` text,
	`connection_slug` text,
	`tool` text NOT NULL,
	`mode` text NOT NULL,
	`status` text NOT NULL,
	`duration_ms` integer NOT NULL,
	`args_summary` text,
	`error_message` text,
	`created_at` integer DEFAULT (cast(unixepoch('subsecond') * 1000 as integer)) NOT NULL
);
--> statement-breakpoint
CREATE INDEX `tool_call_org_created_idx` ON `tool_call` (`org_id`,`created_at`,`id`);--> statement-breakpoint
CREATE INDEX `tool_call_token_created_idx` ON `tool_call` (`token_id`,`created_at`);--> statement-breakpoint
CREATE INDEX `tool_call_created_idx` ON `tool_call` (`created_at`,`id`);