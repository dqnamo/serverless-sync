CREATE TABLE `subscription_index` (
  `session_id` text NOT NULL,
  `instance_key` text NOT NULL,
  `table_name` text NOT NULL,
  `index_kind` text NOT NULL,
  `column_name` text DEFAULT '' NOT NULL,
  `value_key` text DEFAULT '' NOT NULL,
  PRIMARY KEY(`session_id`, `instance_key`, `table_name`, `index_kind`, `column_name`, `value_key`)
);
--> statement-breakpoint
CREATE INDEX `subscription_index_exact_lookup_idx` ON `subscription_index` (`table_name`, `index_kind`, `column_name`, `value_key`);
--> statement-breakpoint
CREATE INDEX `subscription_index_coarse_lookup_idx` ON `subscription_index` (`table_name`, `index_kind`);
