import {
  integer,
  primaryKey,
  sqliteTable,
  text,
} from "drizzle-orm/sqlite-core";

export const messages = sqliteTable("messages", {
  id: text("id").primaryKey(),
  roomId: text("room_id").notNull(),
  authorName: text("author_name").notNull(),
  body: text("body").notNull(),
  createdAt: integer("created_at", { mode: "number" }).notNull(),
  lastModifiedBy: text("last_modified_by").notNull(),
});

export const clientSessions = sqliteTable("client_sessions", {
  sessionId: text("session_id").primaryKey(),
  clientId: text("client_id").notNull(),
  capabilityHash: text("capability_hash").notNull(),
  liveQueries: text("live_queries").notNull().default("[]"),
  createdAt: integer("created_at", { mode: "number" }).notNull(),
  lastSeenAt: integer("last_seen_at", { mode: "number" }).notNull(),
});

export const clientCapabilities = sqliteTable(
  "client_capabilities",
  {
    sessionId: text("session_id").notNull(),
    operationName: text("operation_name").notNull(),
    operationKind: text("operation_kind").notNull(),
    nodeHash: text("node_hash").notNull(),
    registeredAt: integer("registered_at", { mode: "number" }).notNull(),
  },
  (table) => ({
    pk: primaryKey({ columns: [table.sessionId, table.operationName] }),
  }),
);

export const clientCallbackTargets = sqliteTable("client_callback_targets", {
  sessionId: text("session_id").primaryKey(),
  queryUrl: text("query_url").notNull(),
  mutationUrl: text("mutation_url").notNull(),
  updatedAt: integer("updated_at", { mode: "number" }).notNull(),
});

export const subscriptionIndex = sqliteTable(
  "subscription_index",
  {
    sessionId: text("session_id").notNull(),
    instanceKey: text("instance_key").notNull(),
    tableName: text("table_name").notNull(),
    indexKind: text("index_kind").notNull(),
    columnName: text("column_name").notNull().default(""),
    valueKey: text("value_key").notNull().default(""),
  },
  (table) => ({
    pk: primaryKey({
      columns: [
        table.sessionId,
        table.instanceKey,
        table.tableName,
        table.indexKind,
        table.columnName,
        table.valueKey,
      ],
    }),
  }),
);

export const schemaVersions = sqliteTable("schema_versions", {
  name: text("name").primaryKey(),
  version: text("version").notNull(),
  updatedAt: integer("updated_at", { mode: "number" }).notNull(),
});

export const changeLog = sqliteTable("change_log", {
  changeId: integer("change_id").primaryKey({ autoIncrement: true }),
  tableName: text("table_name").notNull(),
  recordId: text("record_id").notNull(),
  operation: text("operation").notNull(),
  changedAt: integer("changed_at", { mode: "number" }).notNull(),
  clientId: text("client_id").notNull(),
  payload: text("payload").notNull(),
  channel: text("channel").notNull(),
  previousPayload: text("previous_payload"),
});
