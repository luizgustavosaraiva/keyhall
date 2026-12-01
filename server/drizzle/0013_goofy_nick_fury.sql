PRAGMA foreign_keys=OFF;--> statement-breakpoint
CREATE TABLE `__new_tool_approval` (
	`id` text PRIMARY KEY NOT NULL,
	`kind` text DEFAULT 'tool' NOT NULL,
	`connection_id` text,
	`target_project_id` text,
	`tool` text NOT NULL,
	`exposed_name` text NOT NULL,
	`args` text,
	`call_key` text NOT NULL,
	`token_id` text NOT NULL,
	`token_name` text NOT NULL,
	`requested_by` text NOT NULL,
	`status` text DEFAULT 'pending' NOT NULL,
	`decided_by` text,
	`decided_at` integer,
	`expires_at` integer NOT NULL,
	`created_at` integer DEFAULT (cast(unixepoch('subsecond') * 1000 as integer)) NOT NULL,
	FOREIGN KEY (`connection_id`) REFERENCES `connection`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`target_project_id`) REFERENCES `project`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
INSERT INTO `__new_tool_approval`("id", "kind", "connection_id", "target_project_id", "tool", "exposed_name", "args", "call_key", "token_id", "token_name", "requested_by", "status", "decided_by", "decided_at", "expires_at", "created_at") SELECT "id", 'tool', "connection_id", NULL, "tool", "exposed_name", "args", "call_key", "token_id", "token_name", "requested_by", "status", "decided_by", "decided_at", "expires_at", "created_at" FROM `tool_approval`;--> statement-breakpoint
DROP TABLE `tool_approval`;--> statement-breakpoint
ALTER TABLE `__new_tool_approval` RENAME TO `tool_approval`;--> statement-breakpoint
PRAGMA foreign_keys=ON;