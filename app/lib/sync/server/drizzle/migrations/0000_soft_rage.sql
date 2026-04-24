CREATE TABLE `change_log` (
	`change_id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`table_name` text NOT NULL,
	`record_id` text NOT NULL,
	`operation` text NOT NULL,
	`changed_at` integer NOT NULL,
	`client_id` text NOT NULL,
	`payload` text NOT NULL,
	`channel` text NOT NULL
);
--> statement-breakpoint
CREATE TABLE `client_callback_targets` (
	`session_id` text PRIMARY KEY NOT NULL,
	`query_url` text NOT NULL,
	`mutation_url` text NOT NULL,
	`updated_at` integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE `client_capabilities` (
	`session_id` text NOT NULL,
	`operation_name` text NOT NULL,
	`operation_kind` text NOT NULL,
	`node_hash` text NOT NULL,
	`registered_at` integer NOT NULL,
	PRIMARY KEY(`session_id`, `operation_name`)
);
--> statement-breakpoint
CREATE TABLE `client_sessions` (
	`session_id` text PRIMARY KEY NOT NULL,
	`client_id` text NOT NULL,
	`capability_hash` text NOT NULL,
	`created_at` integer NOT NULL,
	`last_seen_at` integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE `schema_versions` (
	`name` text PRIMARY KEY NOT NULL,
	`version` text NOT NULL,
	`updated_at` integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE `todos` (
	`id` text PRIMARY KEY NOT NULL,
	`room_id` text NOT NULL,
	`text` text NOT NULL,
	`completed` integer DEFAULT false NOT NULL,
	`updated_at` integer NOT NULL,
	`last_modified_by` text NOT NULL,
	`deleted_at` integer
);
