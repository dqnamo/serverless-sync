ALTER TABLE `client_sessions` ADD `live_queries` text DEFAULT '[]' NOT NULL;
--> statement-breakpoint
ALTER TABLE `change_log` ADD `previous_payload` text;
