create table if not exists subscription_index (
  session_id text not null,
  instance_key text not null,
  table_name text not null,
  index_kind text not null,
  column_name text not null default '',
  value_key text not null default '',
  primary key (session_id, instance_key, table_name, index_kind, column_name, value_key)
);

create index if not exists subscription_index_exact_lookup_idx
  on subscription_index (table_name, index_kind, column_name, value_key);

create index if not exists subscription_index_coarse_lookup_idx
  on subscription_index (table_name, index_kind);
