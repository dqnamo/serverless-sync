import { Client } from "pg";
import type {
  ActiveSubscription,
  ChangeLogEntry,
  RegisteredMutator,
  SerializedOperationNode,
  SessionSnapshot,
  SubscriptionPredicateClause,
} from "./contracts";
import { sha256Hex, stableStringify } from "./hash";
import {
  compileOperationNode,
  getOperationNodeKind,
  type QueryDialect,
} from "./kysely";
import {
  changeAffectsActiveSubscription,
  normalizeActiveSubscription,
} from "./live-query";
import type {
  D1DatabaseLike,
  D1PreparedStatementLike,
  JsonValue,
  SyncConnectorEnv,
} from "./runtime";

type SessionLiveQueriesRow = {
  sessionId: string;
  liveQueries: ActiveSubscription[];
};

type SubscriptionIndexRow = {
  sessionId: string;
  instanceKey: string;
  tableName: string;
  indexKind: "coarse" | "exact";
  columnName: string;
  valueKey: string;
};

type MutationResult = {
  rows: Record<string, JsonValue>[];
  sql: string;
  currentCursor: number;
  changes: ChangeLogEntry[];
};

type MutationOperationInput = {
  id: string;
  mutator: RegisteredMutator;
  operationName: string;
  operation: SerializedOperationNode;
};

type MutationOperationResult = MutationResult & {
  id: string;
};

type MutationBatchResult = {
  operations: MutationOperationResult[];
  currentCursor: number;
  changes: ChangeLogEntry[];
};

type Queryable = {
  query(
    sql: string,
    params?: unknown[],
  ): Promise<{ rows: Record<string, unknown>[] }>;
};

const LEGACY_CHANGE_CHANNEL = "live_query";

export type SyncStorageBackend = {
  dialect: QueryDialect;
  executeRead(
    operation: SerializedOperationNode,
  ): Promise<{ rows: Record<string, JsonValue>[]; sql: string }>;
  executeMutation(
    clientId: string,
    mutator: RegisteredMutator,
    operationName: string,
    operation: SerializedOperationNode,
  ): Promise<MutationResult>;
  executeMutations(
    clientId: string,
    operations: MutationOperationInput[],
  ): Promise<MutationBatchResult>;
  getCurrentCursor(): Promise<number>;
  pullChanges(
    cursor: number,
    liveQueries: ActiveSubscription[],
  ): Promise<ChangeLogEntry[]>;
  touchSession(sessionId: string, lastSeenAt: number): Promise<void>;
  persistSessionMetadata(session: SessionSnapshot): Promise<void>;
  replaceSessionLiveQueries(
    sessionId: string,
    liveQueries: ActiveSubscription[],
  ): Promise<void>;
  listSessionLiveQueries(): Promise<SessionLiveQueriesRow[]>;
  findInvalidatedSessions(changes: ChangeLogEntry[]): Promise<string[]>;
};

export function getSyncStorageBackend(
  env: SyncConnectorEnv,
): SyncStorageBackend {
  if (env.SYNC_DATABASE?.connectionString) {
    return new PostgresSyncStorageBackend(env.SYNC_DATABASE.connectionString);
  }

  if (env.SYNC_DB) {
    return new D1SyncStorageBackend(env.SYNC_DB);
  }

  throw new Error(
    "No sync database configured. Add D1 binding `SYNC_DB` or Hyperdrive binding `SYNC_DATABASE`.",
  );
}

class D1SyncStorageBackend implements SyncStorageBackend {
  readonly dialect = "sqlite" as const;
  private readonly db: D1DatabaseLike;

  constructor(db: D1DatabaseLike) {
    this.db = db;
  }

  async executeRead(operation: SerializedOperationNode) {
    const operationKind = getOperationNodeKind(operation);
    if (operationKind !== "SelectQueryNode") {
      throw new Error("query endpoint only accepts select queries");
    }

    const compiled = compileOperationNode(operation, this.dialect);
    const result = await this.db
      .prepare(compiled.sql)
      .bind(...compiled.parameters)
      .all<Record<string, JsonValue>>();

    return {
      rows: result.results ?? [],
      sql: compiled.sql,
    };
  }

  async executeMutation(
    clientId: string,
    mutator: RegisteredMutator,
    operationName: string,
    operation: SerializedOperationNode,
  ): Promise<MutationResult> {
    const operationKind = getOperationNodeKind(operation);
    if (
      !operationKind ||
      !["InsertQueryNode", "UpdateQueryNode", "DeleteQueryNode"].includes(
        operationKind,
      )
    ) {
      throw new Error(
        "mutation endpoint only accepts insert, update, or delete queries",
      );
    }

    const previousRows = await readMutationBeforeRows(
      {
        query: async (sql, params = []) => {
          const result = await this.db
            .prepare(sql)
            .bind(...params)
            .all<Record<string, unknown>>();
          return { rows: result.results ?? [] };
        },
      },
      this.dialect,
      operation,
    );
    const compiled = compileOperationNode(operation, this.dialect);
    const result = await this.db
      .prepare(compiled.sql)
      .bind(...compiled.parameters)
      .all<Record<string, JsonValue>>();
    const rows = result.results ?? [];
    const previousRowsById = new Map(
      previousRows.flatMap((row) => {
        const primaryKeyValue = row[mutator.primary_key];
        return primaryKeyValue == null
          ? []
          : [[String(primaryKeyValue), row] as const];
      }),
    );

    const changes: ChangeLogEntry[] = [];
    const statements: D1PreparedStatementLike[] = [];

    for (const row of rows) {
      const primaryKeyValue = row[mutator.primary_key];
      const previousRow =
        primaryKeyValue == null
          ? null
          : (previousRowsById.get(String(primaryKeyValue)) ?? null);
      const change = toChangeLogEntry(
        clientId,
        mutator,
        operationName,
        row,
        previousRow,
      );

      if (!change) {
        continue;
      }

      changes.push(change);
      statements.push(
        this.db
          .prepare(
            `insert into change_log (
              table_name,
              record_id,
              operation,
              changed_at,
              client_id,
              payload,
              channel,
              previous_payload
            ) values (?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .bind(
            change.table_name,
            change.record_id,
            change.operation,
            change.changed_at,
            change.client_id,
            JSON.stringify(change.payload),
            LEGACY_CHANGE_CHANNEL,
            change.previous_payload
              ? JSON.stringify(change.previous_payload)
              : null,
          ),
      );
    }

    if (statements.length > 0) {
      await this.db.batch(statements);
    }

    const currentCursor = await this.getCurrentCursor();
    return {
      rows,
      sql: compiled.sql,
      currentCursor,
      changes,
    };
  }

  async executeMutations(
    clientId: string,
    operations: MutationOperationInput[],
  ): Promise<MutationBatchResult> {
    const results: MutationOperationResult[] = [];
    const changes: ChangeLogEntry[] = [];

    for (const operation of operations) {
      const result = await this.executeMutation(
        clientId,
        operation.mutator,
        operation.operationName,
        operation.operation,
      );
      results.push({
        ...result,
        id: operation.id,
      });
      changes.push(...result.changes);
    }

    return {
      operations: results,
      currentCursor:
        results.at(-1)?.currentCursor ?? (await this.getCurrentCursor()),
      changes,
    };
  }

  async getCurrentCursor(): Promise<number> {
    const row = await this.db
      .prepare(
        "select coalesce(max(change_id), 0) as current_cursor from change_log",
      )
      .first<{ current_cursor?: number }>();

    return Number(row?.current_cursor ?? 0);
  }

  async pullChanges(
    cursor: number,
    liveQueries: ActiveSubscription[],
  ): Promise<ChangeLogEntry[]> {
    const result = await this.db
      .prepare(
        `select
          change_id,
          table_name,
          record_id,
          operation,
          changed_at,
          client_id,
          payload,
          previous_payload
        from change_log
        where change_id > ?
        order by change_id asc`,
      )
      .bind(cursor)
      .all<{
        change_id: number;
        table_name: string;
        record_id: string;
        operation: string;
        changed_at: number;
        client_id: string;
        payload: string;
        previous_payload: string | null;
      }>();

    return filterChangesByLiveQueries(
      (result.results ?? []).map(normalizeChangeLogRow),
      liveQueries,
    );
  }

  async touchSession(sessionId: string, lastSeenAt: number): Promise<void> {
    await this.db
      .prepare(
        "update client_sessions set last_seen_at = ? where session_id = ?",
      )
      .bind(lastSeenAt, sessionId)
      .run();
  }

  async persistSessionMetadata(session: SessionSnapshot): Promise<void> {
    const statements = [
      this.db
        .prepare(
          `insert into client_sessions (
            session_id,
            client_id,
            capability_hash,
            live_queries,
            created_at,
            last_seen_at
          ) values (?, ?, ?, ?, ?, ?)
          on conflict(session_id) do update set
            client_id = excluded.client_id,
            capability_hash = excluded.capability_hash,
            live_queries = excluded.live_queries,
            last_seen_at = excluded.last_seen_at`,
        )
        .bind(
          session.session_id,
          session.client_id,
          session.capability_hash,
          JSON.stringify(session.live_queries),
          session.created_at,
          session.last_seen_at,
        ),
      this.db
        .prepare(
          `insert into client_callback_targets (
            session_id,
            query_url,
            mutation_url,
            updated_at
          ) values (?, ?, ?, ?)
          on conflict(session_id) do update set
            query_url = excluded.query_url,
            mutation_url = excluded.mutation_url,
            updated_at = excluded.updated_at`,
        )
        .bind(
          session.session_id,
          session.query_url,
          session.mutation_url,
          session.last_seen_at,
        ),
    ];

    for (const [operationName, operation] of Object.entries(session.queries)) {
      const nodeHash = await sha256Hex(stableStringify(operation));
      statements.push(
        this.db
          .prepare(
            `insert into client_capabilities (
              session_id,
              operation_name,
              operation_kind,
              node_hash,
              registered_at
            ) values (?, ?, ?, ?, ?)`,
          )
          .bind(
            session.session_id,
            operationName,
            "query",
            nodeHash,
            session.created_at,
          ),
      );
    }

    for (const [operationName, operation] of Object.entries(
      session.mutations,
    )) {
      const nodeHash = await sha256Hex(stableStringify(operation));
      statements.push(
        this.db
          .prepare(
            `insert into client_capabilities (
              session_id,
              operation_name,
              operation_kind,
              node_hash,
              registered_at
            ) values (?, ?, ?, ?, ?)`,
          )
          .bind(
            session.session_id,
            operationName,
            "mutation",
            nodeHash,
            session.created_at,
          ),
      );
    }

    await this.db.batch(statements);
  }

  async replaceSessionLiveQueries(
    sessionId: string,
    liveQueries: ActiveSubscription[],
  ): Promise<void> {
    const statements = [
      this.db
        .prepare(
          "update client_sessions set live_queries = ? where session_id = ?",
        )
        .bind(JSON.stringify(liveQueries), sessionId),
      this.db
        .prepare("delete from subscription_index where session_id = ?")
        .bind(sessionId),
      ...buildSubscriptionIndexRows(sessionId, liveQueries).map((row) =>
        this.db
          .prepare(
            `insert into subscription_index (
              session_id,
              instance_key,
              table_name,
              index_kind,
              column_name,
              value_key
            ) values (?, ?, ?, ?, ?, ?)`,
          )
          .bind(
            row.sessionId,
            row.instanceKey,
            row.tableName,
            row.indexKind,
            row.columnName,
            row.valueKey,
          ),
      ),
    ];

    await this.db.batch(statements);
  }

  async listSessionLiveQueries(): Promise<SessionLiveQueriesRow[]> {
    const result = await this.db
      .prepare("select session_id, live_queries from client_sessions")
      .all<{ session_id: string; live_queries: string }>();

    return (result.results ?? []).map((row) => ({
      sessionId: row.session_id,
      liveQueries: parseLiveQueries(row.live_queries),
    }));
  }

  async findInvalidatedSessions(changes: ChangeLogEntry[]): Promise<string[]> {
    const candidateSessionIds = await this.findCandidateSessionIds(changes);
    if (candidateSessionIds.length === 0) {
      return [];
    }

    const placeholders = candidateSessionIds.map(() => "?").join(", ");
    const result = await this.db
      .prepare(
        `select session_id, live_queries from client_sessions where session_id in (${placeholders})`,
      )
      .bind(...candidateSessionIds)
      .all<{ session_id: string; live_queries: string }>();

    return filterInvalidatedSessions(
      (result.results ?? []).map((row) => ({
        sessionId: row.session_id,
        liveQueries: parseLiveQueries(row.live_queries),
      })),
      changes,
    );
  }

  private async findCandidateSessionIds(
    changes: ChangeLogEntry[],
  ): Promise<string[]> {
    const sessionIds = new Set<string>();

    for (const change of changes) {
      const coarse = await this.db
        .prepare(
          "select distinct session_id from subscription_index where table_name = ? and index_kind = ?",
        )
        .bind(change.table_name, "coarse")
        .all<{ session_id: string }>();
      for (const row of coarse.results ?? []) {
        sessionIds.add(row.session_id);
      }

      for (const lookup of getChangeExactLookups(change)) {
        const exact = await this.db
          .prepare(
            `select distinct session_id
             from subscription_index
             where table_name = ?
               and index_kind = ?
               and column_name = ?
               and value_key = ?`,
          )
          .bind(change.table_name, "exact", lookup.columnName, lookup.valueKey)
          .all<{ session_id: string }>();
        for (const row of exact.results ?? []) {
          sessionIds.add(row.session_id);
        }
      }
    }

    return [...sessionIds];
  }
}

class PostgresSyncStorageBackend implements SyncStorageBackend {
  readonly dialect = "postgres" as const;
  private readonly connectionString: string;

  constructor(connectionString: string) {
    this.connectionString = connectionString;
  }

  async executeRead(operation: SerializedOperationNode) {
    const operationKind = getOperationNodeKind(operation);
    if (operationKind !== "SelectQueryNode") {
      throw new Error("query endpoint only accepts select queries");
    }

    const compiled = compileOperationNode(operation, this.dialect);

    return this.withClient(async (client) => {
      const result = await client.query<Record<string, JsonValue>>(
        compiled.sql,
        [...compiled.parameters],
      );
      return {
        rows: result.rows,
        sql: compiled.sql,
      };
    });
  }

  async executeMutation(
    clientId: string,
    mutator: RegisteredMutator,
    operationName: string,
    operation: SerializedOperationNode,
  ): Promise<MutationResult> {
    const operationKind = getOperationNodeKind(operation);
    if (
      !operationKind ||
      !["InsertQueryNode", "UpdateQueryNode", "DeleteQueryNode"].includes(
        operationKind,
      )
    ) {
      throw new Error(
        "mutation endpoint only accepts insert, update, or delete queries",
      );
    }

    const compiled = compileOperationNode(operation, this.dialect);

    return this.withClient(async (client) => {
      await client.query("begin");

      try {
        const previousRows = await readMutationBeforeRows(
          client,
          this.dialect,
          operation,
        );
        const result = await client.query<Record<string, JsonValue>>(
          compiled.sql,
          [...compiled.parameters],
        );
        const rows = result.rows;
        const previousRowsById = new Map(
          previousRows.flatMap((row) => {
            const primaryKeyValue = row[mutator.primary_key];
            return primaryKeyValue == null
              ? []
              : [[String(primaryKeyValue), row] as const];
          }),
        );
        const changes: ChangeLogEntry[] = [];

        for (const row of rows) {
          const primaryKeyValue = row[mutator.primary_key];
          const previousRow =
            primaryKeyValue == null
              ? (previousRows[0] ?? null)
              : (previousRowsById.get(String(primaryKeyValue)) ?? null);
          const change = toChangeLogEntry(
            clientId,
            mutator,
            operationName,
            row,
            previousRow,
          );

          if (!change) {
            continue;
          }

          changes.push(change);
          await client.query(
            `insert into change_log (
              table_name,
              record_id,
              operation,
              changed_at,
              client_id,
              payload,
              channel,
              previous_payload
            ) values ($1, $2, $3, $4, $5, $6, $7, $8)`,
            [
              change.table_name,
              change.record_id,
              change.operation,
              change.changed_at,
              change.client_id,
              JSON.stringify(change.payload),
              LEGACY_CHANGE_CHANNEL,
              change.previous_payload
                ? JSON.stringify(change.previous_payload)
                : null,
            ],
          );
        }

        const currentCursor = await this.readCurrentCursor(client);
        await client.query("commit");

        return {
          rows,
          sql: compiled.sql,
          currentCursor,
          changes,
        };
      } catch (error) {
        await client.query("rollback");
        throw error;
      }
    });
  }

  async executeMutations(
    clientId: string,
    operations: MutationOperationInput[],
  ): Promise<MutationBatchResult> {
    const results: MutationOperationResult[] = [];
    const changes: ChangeLogEntry[] = [];

    for (const operation of operations) {
      const result = await this.executeMutation(
        clientId,
        operation.mutator,
        operation.operationName,
        operation.operation,
      );
      results.push({
        ...result,
        id: operation.id,
      });
      changes.push(...result.changes);
    }

    return {
      operations: results,
      currentCursor:
        results.at(-1)?.currentCursor ?? (await this.getCurrentCursor()),
      changes,
    };
  }

  async getCurrentCursor(): Promise<number> {
    return this.withClient((client) => this.readCurrentCursor(client));
  }

  async pullChanges(
    cursor: number,
    liveQueries: ActiveSubscription[],
  ): Promise<ChangeLogEntry[]> {
    return this.withClient(async (client) => {
      const result = await client.query<{
        change_id: string | number;
        table_name: string;
        record_id: string;
        operation: string;
        changed_at: string | number;
        client_id: string;
        payload: string;
        previous_payload: string | null;
      }>(
        `select
          change_id,
          table_name,
          record_id,
          operation,
          changed_at,
          client_id,
          payload,
          previous_payload
        from change_log
        where change_id > $1
        order by change_id asc`,
        [cursor],
      );

      return filterChangesByLiveQueries(
        result.rows.map(normalizeChangeLogRow),
        liveQueries,
      );
    });
  }

  async touchSession(sessionId: string, lastSeenAt: number): Promise<void> {
    await this.withClient(async (client) => {
      await client.query(
        "update client_sessions set last_seen_at = $1 where session_id = $2",
        [lastSeenAt, sessionId],
      );
    });
  }

  async persistSessionMetadata(session: SessionSnapshot): Promise<void> {
    await this.withClient(async (client) => {
      await client.query("begin");

      try {
        await client.query(
          `insert into client_sessions (
            session_id,
            client_id,
            capability_hash,
            live_queries,
            created_at,
            last_seen_at
          ) values ($1, $2, $3, $4, $5, $6)
          on conflict(session_id) do update set
            client_id = excluded.client_id,
            capability_hash = excluded.capability_hash,
            live_queries = excluded.live_queries,
            last_seen_at = excluded.last_seen_at`,
          [
            session.session_id,
            session.client_id,
            session.capability_hash,
            JSON.stringify(session.live_queries),
            session.created_at,
            session.last_seen_at,
          ],
        );

        await client.query(
          `insert into client_callback_targets (
            session_id,
            query_url,
            mutation_url,
            updated_at
          ) values ($1, $2, $3, $4)
          on conflict(session_id) do update set
            query_url = excluded.query_url,
            mutation_url = excluded.mutation_url,
            updated_at = excluded.updated_at`,
          [
            session.session_id,
            session.query_url,
            session.mutation_url,
            session.last_seen_at,
          ],
        );

        for (const [operationName, operation] of Object.entries(
          session.queries,
        )) {
          const nodeHash = await sha256Hex(stableStringify(operation));
          await client.query(
            `insert into client_capabilities (
              session_id,
              operation_name,
              operation_kind,
              node_hash,
              registered_at
            ) values ($1, $2, $3, $4, $5)
            on conflict(session_id, operation_name) do update set
              operation_kind = excluded.operation_kind,
              node_hash = excluded.node_hash,
              registered_at = excluded.registered_at`,
            [
              session.session_id,
              operationName,
              "query",
              nodeHash,
              session.created_at,
            ],
          );
        }

        for (const [operationName, operation] of Object.entries(
          session.mutations,
        )) {
          const nodeHash = await sha256Hex(stableStringify(operation));
          await client.query(
            `insert into client_capabilities (
              session_id,
              operation_name,
              operation_kind,
              node_hash,
              registered_at
            ) values ($1, $2, $3, $4, $5)
            on conflict(session_id, operation_name) do update set
              operation_kind = excluded.operation_kind,
              node_hash = excluded.node_hash,
              registered_at = excluded.registered_at`,
            [
              session.session_id,
              operationName,
              "mutation",
              nodeHash,
              session.created_at,
            ],
          );
        }

        await client.query("commit");
      } catch (error) {
        await client.query("rollback");
        throw error;
      }
    });
  }

  async replaceSessionLiveQueries(
    sessionId: string,
    liveQueries: ActiveSubscription[],
  ): Promise<void> {
    await this.withClient(async (client) => {
      await client.query("begin");

      try {
        await client.query(
          "update client_sessions set live_queries = $1 where session_id = $2",
          [JSON.stringify(liveQueries), sessionId],
        );
        await client.query(
          "delete from subscription_index where session_id = $1",
          [sessionId],
        );

        const indexRows = buildSubscriptionIndexRows(sessionId, liveQueries);
        for (const row of indexRows) {
          await client.query(
            `insert into subscription_index (
              session_id,
              instance_key,
              table_name,
              index_kind,
              column_name,
              value_key
            ) values ($1, $2, $3, $4, $5, $6)`,
            [
              row.sessionId,
              row.instanceKey,
              row.tableName,
              row.indexKind,
              row.columnName,
              row.valueKey,
            ],
          );
        }

        await client.query("commit");
      } catch (error) {
        await client.query("rollback");
        throw error;
      }
    });
  }

  async listSessionLiveQueries(): Promise<SessionLiveQueriesRow[]> {
    return this.withClient(async (client) => {
      const result = await client.query<{
        session_id: string;
        live_queries: string;
      }>("select session_id, live_queries from client_sessions");

      return result.rows.map((row) => ({
        sessionId: row.session_id,
        liveQueries: parseLiveQueries(row.live_queries),
      }));
    });
  }

  async findInvalidatedSessions(changes: ChangeLogEntry[]): Promise<string[]> {
    return this.withClient(async (client) => {
      const candidateSessionIds = await this.findCandidateSessionIds(
        client,
        changes,
      );
      if (candidateSessionIds.length === 0) {
        return [];
      }

      const result = await client.query<{
        session_id: string;
        live_queries: string;
      }>(
        "select session_id, live_queries from client_sessions where session_id = any($1)",
        [candidateSessionIds],
      );

      return filterInvalidatedSessions(
        result.rows.map((row) => ({
          sessionId: row.session_id,
          liveQueries: parseLiveQueries(row.live_queries),
        })),
        changes,
      );
    });
  }

  private async findCandidateSessionIds(
    client: Client,
    changes: ChangeLogEntry[],
  ): Promise<string[]> {
    const sessionIds = new Set<string>();

    for (const change of changes) {
      const coarse = await client.query<{ session_id: string }>(
        "select distinct session_id from subscription_index where table_name = $1 and index_kind = $2",
        [change.table_name, "coarse"],
      );
      for (const row of coarse.rows) {
        sessionIds.add(row.session_id);
      }

      for (const lookup of getChangeExactLookups(change)) {
        const exact = await client.query<{ session_id: string }>(
          `select distinct session_id
           from subscription_index
           where table_name = $1
             and index_kind = $2
             and column_name = $3
             and value_key = $4`,
          [change.table_name, "exact", lookup.columnName, lookup.valueKey],
        );
        for (const row of exact.rows) {
          sessionIds.add(row.session_id);
        }
      }
    }

    return [...sessionIds];
  }

  private async withClient<T>(
    callback: (client: Client) => Promise<T>,
  ): Promise<T> {
    const client = new Client({ connectionString: this.connectionString });
    await client.connect();

    try {
      return await callback(client);
    } finally {
      await client.end();
    }
  }

  private async readCurrentCursor(client: Client): Promise<number> {
    const result = await client.query<{ current_cursor: string | number }>(
      "select coalesce(max(change_id), 0) as current_cursor from change_log",
    );

    return toNumber(result.rows[0]?.current_cursor);
  }
}

function filterChangesByLiveQueries(
  changes: ChangeLogEntry[],
  liveQueries: ActiveSubscription[],
): ChangeLogEntry[] {
  if (liveQueries.length === 0) {
    return [];
  }

  return changes.filter((change) =>
    liveQueries.some((query) => changeAffectsActiveSubscription(change, query)),
  );
}

function filterInvalidatedSessions(
  sessions: SessionLiveQueriesRow[],
  changes: ChangeLogEntry[],
): string[] {
  const invalidated = new Set<string>();

  for (const session of sessions) {
    if (
      session.liveQueries.some((query) =>
        changes.some((change) =>
          changeAffectsActiveSubscription(change, query),
        ),
      )
    ) {
      invalidated.add(session.sessionId);
    }
  }

  return [...invalidated];
}

function buildSubscriptionIndexRows(
  sessionId: string,
  liveQueries: ActiveSubscription[],
): SubscriptionIndexRow[] {
  const rows = new Map<string, SubscriptionIndexRow>();

  for (const subscription of liveQueries) {
    const dependencies = getSubscriptionDependencies(subscription);

    for (const tableName of dependencies) {
      const exactEntries =
        subscription.precision === "precise" &&
        tableName === subscription.root_collection
          ? getExactPredicateEntries(subscription.predicate ?? [])
          : [];

      if (exactEntries.length === 0) {
        addSubscriptionIndexRow(rows, {
          sessionId,
          instanceKey: subscription.instance_key,
          tableName,
          indexKind: "coarse",
          columnName: "",
          valueKey: "",
        });
        continue;
      }

      for (const entry of exactEntries) {
        addSubscriptionIndexRow(rows, {
          sessionId,
          instanceKey: subscription.instance_key,
          tableName,
          indexKind: "exact",
          columnName: entry.columnName,
          valueKey: entry.valueKey,
        });
      }
    }
  }

  return [...rows.values()];
}

function addSubscriptionIndexRow(
  rows: Map<string, SubscriptionIndexRow>,
  row: SubscriptionIndexRow,
): void {
  rows.set(
    [
      row.sessionId,
      row.instanceKey,
      row.tableName,
      row.indexKind,
      row.columnName,
      row.valueKey,
    ].join("\u001f"),
    row,
  );
}

function getSubscriptionDependencies(
  subscription: ActiveSubscription,
): string[] {
  return subscription.dependencies.length > 0
    ? subscription.dependencies
    : [subscription.root_collection];
}

function getExactPredicateEntries(
  predicate: SubscriptionPredicateClause[],
): Array<{ columnName: string; valueKey: string }> {
  const entries: Array<{ columnName: string; valueKey: string }> = [];

  for (const clause of predicate) {
    if (clause.operator === "=") {
      const valueKey = toIndexValueKey(clause.value);
      if (valueKey != null) {
        entries.push({ columnName: clause.column, valueKey });
      }
      continue;
    }

    if (clause.operator === "in") {
      for (const value of clause.value) {
        const valueKey = toIndexValueKey(value);
        if (valueKey != null) {
          entries.push({ columnName: clause.column, valueKey });
        }
      }
      continue;
    }

    if (clause.operator === "is null") {
      entries.push({ columnName: clause.column, valueKey: "null" });
    }
  }

  return entries;
}

function getChangeExactLookups(
  change: ChangeLogEntry,
): Array<{ columnName: string; valueKey: string }> {
  const lookups = new Map<string, { columnName: string; valueKey: string }>();

  for (const row of [change.payload, change.previous_payload]) {
    if (!row) {
      continue;
    }

    for (const [columnName, value] of Object.entries(row)) {
      const valueKey = toIndexValueKey(value);
      if (valueKey != null) {
        lookups.set(`${columnName}\u001f${valueKey}`, { columnName, valueKey });
      }
    }
  }

  return [...lookups.values()];
}

function toIndexValueKey(value: JsonValue | undefined): string | null {
  if (
    value == null ||
    typeof value === "string" ||
    typeof value === "number" ||
    typeof value === "boolean"
  ) {
    return JSON.stringify(value ?? null);
  }

  return null;
}

function normalizeChangeLogRow(row: {
  change_id: number | string;
  table_name: string;
  record_id: string;
  operation: string;
  changed_at: number | string;
  client_id: string;
  payload: string;
  previous_payload: string | null;
}): ChangeLogEntry {
  return {
    change_id: toNumber(row.change_id),
    table_name: row.table_name,
    record_id: row.record_id,
    operation: row.operation,
    changed_at: toNumber(row.changed_at),
    client_id: row.client_id,
    payload: normalizeRow(JSON.parse(row.payload) as Record<string, unknown>),
    previous_payload: row.previous_payload
      ? normalizeRow(
          JSON.parse(row.previous_payload) as Record<string, unknown>,
        )
      : null,
  };
}

function parseLiveQueries(value: string): ActiveSubscription[] {
  try {
    const parsed = JSON.parse(value);
    return Array.isArray(parsed)
      ? parsed
          .map((entry) => normalizeActiveSubscription(entry))
          .filter((entry): entry is ActiveSubscription => entry !== null)
      : [];
  } catch {
    return [];
  }
}

function toChangeLogEntry(
  clientId: string,
  mutator: RegisteredMutator,
  operationName: string,
  row: Record<string, unknown>,
  previousRow: Record<string, unknown> | null,
): ChangeLogEntry | null {
  const primaryKeyValue =
    row[mutator.primary_key] ?? previousRow?.[mutator.primary_key];
  if (primaryKeyValue == null) {
    return null;
  }

  const payload = normalizeRow(row);
  const previousPayload = previousRow ? normalizeRow(previousRow) : null;

  return {
    change_id: 0,
    table_name: mutator.collection,
    record_id: String(primaryKeyValue),
    operation: inferChangeOperation(
      mutator,
      operationName,
      payload,
      previousPayload,
    ),
    changed_at: inferChangedAt(payload, previousPayload),
    client_id: clientId,
    payload,
    previous_payload: previousPayload,
  };
}

function normalizeRow(row: Record<string, unknown>): Record<string, JsonValue> {
  return Object.fromEntries(
    Object.entries(row).map(([key, value]) => [key, normalizeJsonValue(value)]),
  ) as Record<string, JsonValue>;
}

function inferChangeOperation(
  mutator: RegisteredMutator,
  operationName: string,
  row: Record<string, JsonValue>,
  previousRow: Record<string, JsonValue> | null,
): string {
  if (row.deleted_at != null || previousRow?.deleted_at != null) {
    return "delete";
  }

  if (
    mutator.mutation_kind === "insert" ||
    operationName.startsWith("create")
  ) {
    return "insert";
  }

  if (mutator.mutation_kind === "delete") {
    return "delete";
  }

  return "update";
}

function inferChangedAt(
  row: Record<string, JsonValue>,
  previousRow: Record<string, JsonValue> | null,
): number {
  const candidate = row.updated_at ?? previousRow?.updated_at;
  if (candidate != null) {
    return toNumber(candidate);
  }

  return Date.now();
}

function normalizeJsonValue(value: unknown): JsonValue {
  if (value == null) {
    return null;
  }

  if (typeof value === "string" || typeof value === "boolean") {
    return value;
  }

  if (typeof value === "number") {
    return Number.isFinite(value) ? value : 0;
  }

  if (typeof value === "bigint") {
    return Number(value);
  }

  if (Array.isArray(value)) {
    return value.map((entry) => normalizeJsonValue(entry));
  }

  if (typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>).map(
        ([key, nestedValue]) => [key, normalizeJsonValue(nestedValue)],
      ),
    );
  }

  return String(value);
}

async function readMutationBeforeRows(
  db: Queryable,
  dialect: QueryDialect,
  operation: SerializedOperationNode,
): Promise<Record<string, unknown>[]> {
  const operationKind = getOperationNodeKind(operation);
  if (
    !operationKind ||
    !["UpdateQueryNode", "DeleteQueryNode"].includes(operationKind)
  ) {
    return [];
  }

  const tableName = extractMutationTableName(operation.node);
  const whereNode = asOperationNode(operation.node.where);
  const predicates = collectSimplePredicates(whereNode?.where ?? null);

  if (!tableName || !predicates) {
    return [];
  }

  const whereSql = compilePredicateSql(predicates, dialect);
  const sql = `select * from ${quoteIdentifier(tableName)} where ${whereSql.sql}`;
  const result = await db.query(sql, whereSql.parameters);
  return result.rows;
}

function extractMutationTableName(
  node: Record<string, JsonValue>,
): string | null {
  const tableNode = asOperationNode(node.table);
  const schemableNode = asOperationNode(tableNode?.table);
  const identifierNode = asOperationNode(schemableNode?.identifier);
  const tableName = identifierNode?.name;
  return typeof tableName === "string" ? tableName : null;
}

type SimplePredicate = {
  column: string;
  operator: "=" | "is";
  value: JsonValue;
};

function collectSimplePredicates(node: JsonValue): SimplePredicate[] | null {
  if (!node || typeof node !== "object" || Array.isArray(node)) {
    return [];
  }

  const operationNode = node as Record<string, JsonValue>;
  if (operationNode.kind === "AndNode") {
    const left = collectSimplePredicates(operationNode.left);
    const right = collectSimplePredicates(operationNode.right);

    if (!left || !right) {
      return null;
    }

    return [...left, ...right];
  }

  if (operationNode.kind !== "BinaryOperationNode") {
    return null;
  }

  const leftOperandNode = asOperationNode(operationNode.leftOperand);
  const columnNode = asOperationNode(leftOperandNode?.column);
  const identifierNode = asOperationNode(columnNode?.column);
  const operatorNode = asOperationNode(operationNode.operator);
  const column = identifierNode?.name;
  const operator = operatorNode?.operator;
  const valueNode = asOperationNode(operationNode.rightOperand);

  if (typeof column !== "string" || (operator !== "=" && operator !== "is")) {
    return null;
  }

  if (!valueNode || valueNode.kind !== "ValueNode") {
    return null;
  }

  return [
    {
      column,
      operator,
      value: valueNode.value as JsonValue,
    },
  ];
}

function compilePredicateSql(
  predicates: SimplePredicate[],
  dialect: QueryDialect,
): { sql: string; parameters: JsonValue[] } {
  const parameters: JsonValue[] = [];
  const sql = predicates
    .map((predicate) => {
      if (predicate.operator === "is" && predicate.value === null) {
        return `${quoteIdentifier(predicate.column)} is null`;
      }

      parameters.push(predicate.value);
      return `${quoteIdentifier(predicate.column)} ${predicate.operator} ${parameterPlaceholder(dialect, parameters.length)}`;
    })
    .join(" and ");

  return {
    sql: sql || "1 = 1",
    parameters,
  };
}

function parameterPlaceholder(dialect: QueryDialect, index: number): string {
  return dialect === "postgres" ? `$${index}` : "?";
}

function quoteIdentifier(value: string): string {
  return `"${value.replaceAll('"', '""')}"`;
}

function asOperationNode(
  value: JsonValue | undefined,
): Record<string, JsonValue> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return null;
  }

  return value as Record<string, JsonValue>;
}

function toNumber(value: unknown): number {
  if (typeof value === "number") {
    return Number.isFinite(value) ? value : 0;
  }

  if (typeof value === "string") {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : 0;
  }

  if (typeof value === "bigint") {
    return Number(value);
  }

  return 0;
}
