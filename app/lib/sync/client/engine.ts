import type {
  CallbackResponse,
  ConnectResponse,
  JsonValue,
  MutationRegistry,
  PullResponse,
  QueryRegistry,
  RegisteredMutationValue,
  RegisteredQueryPredicate,
  SerializedOperationNode,
  SessionState,
  SyncLatencyPhase,
  SyncLatencySnapshot,
  SyncRow,
  SyncSubscriptionsRequest,
} from "./contracts";
import { executeLocalMutation, executeLocalQuery } from "./kysely";
import type { LocalDatabaseLike } from "./local-db";
import { createLocalDatabase } from "./local-db";

const CLIENT_ID_STORAGE_KEY = "serverless-sync.client-id";
const SESSION_STORAGE_KEY_PREFIX = "serverless-sync.session";

export type SyncColumnType = "boolean" | "integer" | "json" | "real" | "text";

export type SyncCollectionSchema = {
  primaryKey: string;
  columns: Record<string, SyncColumnType>;
  deletedAt?: string;
  updatedAt?: string;
};

export type SyncSchemaDefinition = {
  collections: Record<string, SyncCollectionSchema>;
};

export type SyncQueryDefinition<Args = JsonValue> = {
  name: string;
  rootCollection: string;
  dependencies?: string[];
  requiredPredicates?: RegisteredQueryPredicate[];
  buildOperation(args: Args): Promise<SerializedOperationNode>;
  normalizeArgs?: (args: Args) => JsonValue;
};

export type SyncMutatorDefinition<Args = JsonValue> = {
  name: string;
  collection: string;
  kind: "insert" | "update" | "delete";
  requiredValues?: RegisteredMutationValue[];
  buildOperation(
    args: Args,
    context: { clientId: string },
  ): Promise<SerializedOperationNode>;
  normalizeArgs?: (args: Args) => JsonValue;
};

export type SyncModel = {
  schema: SyncSchemaDefinition;
  queries: Record<string, SyncQueryDefinition<unknown>>;
  mutators: Record<string, SyncMutatorDefinition<unknown>>;
  buildOperationRegistries(): Promise<{
    queries: QueryRegistry;
    mutations: MutationRegistry;
  }>;
  getQuery(name: string): SyncQueryDefinition<unknown>;
  getMutator(name: string): SyncMutatorDefinition<unknown>;
};

type QueryInstance = {
  args: unknown;
  key: string;
  lastRows: SyncRow[];
  listeners: Set<(rows: SyncRow[]) => void>;
  name: string;
  refreshPromise: Promise<void> | null;
};

type OutboxEntry = {
  collection: string;
  createdAt: number;
  currentRows: SyncRow[];
  id: string;
  mutatorName: string;
  previousRows: SyncRow[];
  serializedArgs: JsonValue;
  serializedOperation: SerializedOperationNode | null;
};

export type ServerlessSyncEngineConfig = {
  /** Base URL of the db-connector worker (no trailing slash). */
  connectorUrl?: string;
  /** Controls whether the sync client id is shared across browser tabs or scoped to one tab. */
  clientIdStorage?: "local" | "session";
  /** App callback URL for query authorization (POST). */
  queryUrl: string;
  /** App callback URL for mutation authorization (POST). */
  mutationUrl: string;
  model: SyncModel;
  /** Optional Bearer token for Authorization on connect, query, mutate, and pull. */
  getAccessToken?: () => string | null | Promise<string | null>;
  /** Optional namespace for local cache/session storage. Useful for multi-room demos. */
  storageNamespace?: string;
};

export function defineSyncSchema(
  schema: SyncSchemaDefinition,
): SyncSchemaDefinition {
  return schema;
}

export function defineQuery<Args>(
  definition: SyncQueryDefinition<Args>,
): SyncQueryDefinition<Args> {
  return definition;
}

export function defineMutator<Args>(
  definition: SyncMutatorDefinition<Args>,
): SyncMutatorDefinition<Args> {
  return definition;
}

export function createSyncModel(args: {
  schema: SyncSchemaDefinition;
  queries: SyncQueryDefinition<any>[];
  mutators: SyncMutatorDefinition<any>[];
}): SyncModel {
  const queryMap = Object.fromEntries(
    args.queries.map((query) => [query.name, query]),
  ) as Record<string, SyncQueryDefinition<unknown>>;
  const mutatorMap = Object.fromEntries(
    args.mutators.map((mutator) => [mutator.name, mutator]),
  ) as Record<string, SyncMutatorDefinition<unknown>>;

  return {
    schema: args.schema,
    queries: queryMap,
    mutators: mutatorMap,
    async buildOperationRegistries() {
      const queries = Object.fromEntries(
        Object.values(queryMap).map((query) => [
          query.name,
          {
            root_collection: query.rootCollection,
            primary_key: getCollectionSchema(args.schema, query.rootCollection)
              .primaryKey,
            dependencies: [
              ...new Set([query.rootCollection, ...(query.dependencies ?? [])]),
            ],
            ...(query.requiredPredicates
              ? { required_predicates: query.requiredPredicates }
              : {}),
          },
        ]),
      ) satisfies QueryRegistry;

      const mutations = Object.fromEntries(
        Object.values(mutatorMap).map((mutator) => [
          mutator.name,
          {
            collection: mutator.collection,
            primary_key: getCollectionSchema(args.schema, mutator.collection)
              .primaryKey,
            mutation_kind: mutator.kind,
            ...(mutator.requiredValues
              ? { required_values: mutator.requiredValues }
              : {}),
          },
        ]),
      ) satisfies MutationRegistry;

      return {
        queries,
        mutations,
      };
    },
    getQuery(name: string) {
      const query = queryMap[name];
      if (!query) {
        throw new Error(`unknown query: ${name}`);
      }

      return query;
    },
    getMutator(name: string) {
      const mutator = mutatorMap[name];
      if (!mutator) {
        throw new Error(`unknown mutator: ${name}`);
      }

      return mutator;
    },
  };
}

export class ServerlessSyncClient {
  private readonly activeQueries = new Map<string, QueryInstance>();
  private readonly connectorUrl: string;
  private readonly clientIdStorage: "local" | "session";
  private databasePromise: Promise<LocalDatabaseLike> | null = null;
  private readonly getAccessToken?: () =>
    | string
    | null
    | Promise<string | null>;
  private metrics: SyncLatencySnapshot = createInitialLatencySnapshot();
  private readonly metricListeners = new Set<
    (metrics: SyncLatencySnapshot) => void
  >();
  private pendingOperationsCountEmitHandle: number | null = null;
  private readonly pendingOperationsCountListeners = new Set<
    (count: number) => void
  >();
  private readonly model: SyncModel;
  private readonly mutationUrl: string;
  private networkEnabled = true;
  private outboxFlushPromise: Promise<void> | null = null;
  private readonly queryUrl: string;
  private sessionState: SessionState | null = null;
  private readonly storageNamespace?: string;
  private subscriptionsSyncPending = false;
  private subscriptionsSyncPromise: Promise<void> | null = null;
  private websocket: WebSocket | null = null;
  private websocketReconnectTimer: number | null = null;

  constructor(config: ServerlessSyncEngineConfig) {
    this.connectorUrl =
      config.connectorUrl ??
      (
        import.meta as unknown as {
          env?: { VITE_DB_CONNECTOR_WORKER_URL?: string };
        }
      ).env?.VITE_DB_CONNECTOR_WORKER_URL ??
      "http://127.0.0.1:8788";
    this.clientIdStorage = config.clientIdStorage ?? "local";
    this.queryUrl = config.queryUrl;
    this.mutationUrl = config.mutationUrl;
    this.model = config.model;
    this.getAccessToken = config.getAccessToken;
    this.storageNamespace = config.storageNamespace;
  }

  private async jsonHeaders(): Promise<Record<string, string>> {
    const headers: Record<string, string> = {
      "content-type": "application/json; charset=utf-8",
    };
    const token = this.getAccessToken ? await this.getAccessToken() : null;
    if (token) {
      headers.authorization = `Bearer ${token}`;
    }
    return headers;
  }

  async connect(): Promise<SessionState> {
    if (!this.networkEnabled) {
      throw new Error("sync client is offline");
    }

    this.disconnect();
    await this.ensureDatabase();

    const clientId = this.getOrCreateClientId();
    const { queries, mutations } = await this.model.buildOperationRegistries();
    const connectStartedAt = performance.now();
    const response = await fetch(`${this.connectorUrl}/connect`, {
      method: "POST",
      headers: await this.jsonHeaders(),
      body: JSON.stringify({
        client_id: clientId,
        app_version: "0.1.0",
        schema_version: "2",
        query_url: this.queryUrl,
        mutation_url: this.mutationUrl,
        queries,
        mutations,
      }),
    });
    this.recordMetric("connect", connectStartedAt);

    if (!response.ok) {
      throw new Error(`connect failed with ${response.status}`);
    }

    const payload = (await response.json()) as ConnectResponse;
    this.sessionState = {
      clientId: payload.client_id,
      sessionId: payload.session_id,
      cursor: payload.current_cursor,
      capabilityHash: payload.capability_hash,
      subscribeToken: payload.subscribe_token,
    };
    this.persistSessionState();
    await this.setCursor(payload.current_cursor);
    await this.syncActiveSubscriptionsNow();
    this.startSubscription();
    void this.flushOutbox();
    await this.refreshActiveQueries(true);

    return this.sessionState;
  }

  setNetworkEnabled(enabled: boolean): void {
    if (this.networkEnabled === enabled) {
      return;
    }

    this.networkEnabled = enabled;

    if (!enabled) {
      this.disconnect();
      return;
    }

    void this.connect().catch((caughtError) => {
      console.error("failed to reconnect sync client", caughtError);
    });
  }

  async query<Args>(queryName: string, args: Args): Promise<SyncRow[]> {
    const instance = this.getOrCreateQueryInstance(queryName, args);
    await this.ensureQueryInstance(instance, true);
    return [...instance.lastRows];
  }

  async mutate<Args>(mutatorName: string, args: Args): Promise<void> {
    const mutator = this.model.getMutator(
      mutatorName,
    ) as SyncMutatorDefinition<Args>;
    const serializedArgs = normalizeArgs(mutator.normalizeArgs, args);
    const db = await this.ensureDatabase();
    const session = this.sessionState ?? (await this.readPersistedSession());
    const clientId = session?.clientId ?? this.getOrCreateClientId();
    const operation = await mutator.buildOperation(args, {
      clientId,
    });
    const optimisticStartedAt = performance.now();
    const optimisticApplied = await this.applyOptimisticMutation(
      mutator,
      operation,
    );
    this.recordMetric("write_optimistic", optimisticStartedAt);
    const localStartedAt = performance.now();
    const localResult = await executeLocalMutation(db, operation);
    await this.enqueueOutbox({
      collection: mutator.collection,
      createdAt: Date.now(),
      currentRows: localResult.rows.map(normalizeRow),
      id: crypto.randomUUID(),
      mutatorName,
      previousRows: localResult.previousRows.map(normalizeRow),
      serializedArgs,
      serializedOperation: operation,
    });
    this.recordMetric("write_local", localStartedAt);
    if (optimisticApplied) {
      void this.refreshActiveQueries(false);
    } else {
      await this.refreshActiveQueries(false);
    }
    void this.flushOutbox();
  }

  subscribeMetrics(
    listener: (metrics: SyncLatencySnapshot) => void,
  ): () => void {
    this.metricListeners.add(listener);
    listener(this.metrics);

    return () => {
      this.metricListeners.delete(listener);
    };
  }

  subscribePendingOperationsCount(
    listener: (count: number) => void,
  ): () => void {
    this.pendingOperationsCountListeners.add(listener);
    void this.queryOutboxOperationCount().then((count) => listener(count));

    return () => {
      this.pendingOperationsCountListeners.delete(listener);
    };
  }

  getClientId(): string {
    if (typeof window === "undefined") {
      return "";
    }

    return this.getOrCreateClientId();
  }

  subscribeQuery<Args>(
    queryName: string,
    args: Args,
    listener: (rows: SyncRow[]) => void,
  ): () => void {
    const instance = this.getOrCreateQueryInstance(queryName, args);
    instance.listeners.add(listener);
    this.queueActiveSubscriptionSync();
    if (instance.lastRows.length > 0) {
      listener(instance.lastRows);
    }

    void this.ensureQueryInstance(instance, true);

    return () => {
      instance.listeners.delete(listener);
      if (instance.listeners.size === 0) {
        this.activeQueries.delete(instance.key);
        this.queueActiveSubscriptionSync();
      }
    };
  }

  disconnect(): void {
    this.websocket?.close();
    this.websocket = null;
    if (this.websocketReconnectTimer != null) {
      window.clearTimeout(this.websocketReconnectTimer);
      this.websocketReconnectTimer = null;
    }
  }

  private async ensureDatabase(): Promise<LocalDatabaseLike> {
    if (!this.databasePromise) {
      this.databasePromise = createDatabase(
        this.model.schema,
        this.storageNamespace,
      );
    }

    return this.databasePromise;
  }

  private async ensureQueryInstance(
    instance: QueryInstance,
    includeRemote: boolean,
  ): Promise<void> {
    if (instance.refreshPromise) {
      return instance.refreshPromise;
    }

    instance.refreshPromise = this.refreshQueryInstance(
      instance,
      includeRemote,
    ).finally(() => {
      instance.refreshPromise = null;
    });

    return instance.refreshPromise;
  }

  private emitQueryRows(instance: QueryInstance, rows: SyncRow[]): void {
    instance.lastRows = rows;
    for (const listener of instance.listeners) {
      listener(rows);
    }
  }

  private async executeRemoteMutationBatch(
    entries: OutboxEntry[],
    hasRetried = false,
  ): Promise<void> {
    if (!this.networkEnabled) {
      return;
    }

    if (entries.length === 0) {
      return;
    }

    const session = await this.requireSession();
    const operations = await Promise.all(
      entries.map(async (entry) => {
        const mutator = this.model.getMutator(entry.mutatorName);
        const operation =
          entry.serializedOperation ??
          (await (mutator as SyncMutatorDefinition<JsonValue>).buildOperation(
            entry.serializedArgs,
            {
              clientId: session.clientId,
            },
          ));

        return {
          args: entry.serializedArgs,
          id: entry.id,
          operation_name: entry.mutatorName,
          operation,
          record_id: this.getOutboxEntryRecordId(entry),
        };
      }),
    );
    const mutateStartedAt = performance.now();
    const response = await fetch(`${this.connectorUrl}/mutate`, {
      method: "POST",
      headers: await this.jsonHeaders(),
      body: JSON.stringify({
        client_id: session.clientId,
        session_id: session.sessionId,
        operations,
      }),
    });
    this.recordMetric("write_remote", mutateStartedAt);

    if (response.status === 404 && !hasRetried) {
      await this.reconnectSession();
      return this.executeRemoteMutationBatch(entries, true);
    }

    if (!response.ok) {
      if (response.status >= 400 && response.status < 500) {
        for (const entry of entries) {
          await this.rollbackOutboxEntry(entry);
          await this.deleteOutboxEntry(entry.id);
        }
        await this.refreshActiveQueries(false);
        return;
      }

      throw new Error(`mutation failed with ${response.status}`);
    }

    const payload = (await response.json()) as {
      ok: true;
      operations: Array<
        | {
            id: string;
            ok: true;
            rows: Record<string, unknown>[];
            current_cursor: number;
          }
        | {
            id: string;
            ok: false;
            denied: true;
          }
      >;
      current_cursor: number;
    };

    const entriesById = new Map(entries.map((entry) => [entry.id, entry]));
    for (const operation of payload.operations) {
      const entry = entriesById.get(operation.id);
      if (!entry) {
        continue;
      }

      if (!operation.ok) {
        await this.rollbackOutboxEntry(entry);
        await this.deleteOutboxEntry(entry.id);
        continue;
      }

      await this.deleteOutboxEntry(entry.id);
      await this.applyServerRows(
        entry.collection,
        operation.rows.map(normalizeRow),
      );
    }
    await this.setCursor(payload.current_cursor);
    await this.refreshActiveQueries(false);
  }

  private async flushOutbox(): Promise<void> {
    if (!this.networkEnabled) {
      return;
    }

    if (this.outboxFlushPromise) {
      return this.outboxFlushPromise;
    }

    this.outboxFlushPromise = (async () => {
      try {
        while (true) {
          const entries = await this.getPendingOutboxEntries();
          if (entries.length === 0) {
            break;
          }

          try {
            await this.executeRemoteMutationBatch(entries);
          } catch (error) {
            console.error("failed to flush outbox entry", error);
            break;
          }
        }
      } finally {
        this.outboxFlushPromise = null;
      }
    })();

    return this.outboxFlushPromise;
  }

  private getOrCreateClientId(): string {
    const storage =
      this.clientIdStorage === "session"
        ? window.sessionStorage
        : window.localStorage;
    const storageKey = this.storageNamespace
      ? `${CLIENT_ID_STORAGE_KEY}.${this.storageNamespace}`
      : CLIENT_ID_STORAGE_KEY;
    const existing = storage.getItem(storageKey);
    if (existing) {
      return existing;
    }

    const clientId = crypto.randomUUID();
    storage.setItem(storageKey, clientId);
    return clientId;
  }

  private getOrCreateQueryInstance<Args>(
    queryName: string,
    args: Args,
  ): QueryInstance {
    const query = this.model.getQuery(queryName) as SyncQueryDefinition<Args>;
    const serializedArgs = normalizeArgs(query.normalizeArgs, args);
    const key = `${queryName}:${stableStringify(serializedArgs)}`;
    const existing = this.activeQueries.get(key);
    if (existing) {
      return existing;
    }

    const created: QueryInstance = {
      args,
      key,
      lastRows: [],
      listeners: new Set(),
      name: queryName,
      refreshPromise: null,
    };

    this.activeQueries.set(key, created);
    this.queueActiveSubscriptionSync();
    return created;
  }

  private async getPendingOutboxEntries(): Promise<OutboxEntry[]> {
    const db = await this.ensureDatabase();
    const result = await db.query<{
      collection: string;
      created_at: number;
      current_rows: string;
      id: string;
      mutator_name: string;
      previous_rows: string;
      serialized_args: string;
      serialized_operation: string | null;
    }>(
      `select id, mutator_name, collection, serialized_args, serialized_operation, previous_rows, current_rows, created_at
       from outbox
       order by created_at asc`,
    );

    return result.rows.map((row) => ({
      collection: row.collection,
      createdAt: Number(row.created_at),
      currentRows: parseRows(row.current_rows),
      id: row.id,
      mutatorName: row.mutator_name,
      previousRows: parseRows(row.previous_rows),
      serializedArgs: JSON.parse(row.serialized_args) as JsonValue,
      serializedOperation: parseOperation(row.serialized_operation),
    }));
  }

  private async getPendingPrimaryKeysByCollection(): Promise<
    Map<string, Set<string>>
  > {
    const pending = new Map<string, Set<string>>();

    for (const entry of await this.getPendingOutboxEntries()) {
      const primaryKey = getCollectionSchema(
        this.model.schema,
        entry.collection,
      ).primaryKey;
      const ids = pending.get(entry.collection) ?? new Set<string>();

      for (const row of entry.currentRows) {
        const value = row[primaryKey];
        if (value != null) {
          ids.add(String(value));
        }
      }

      pending.set(entry.collection, ids);
    }

    return pending;
  }

  private getOutboxEntryRecordId(entry: OutboxEntry): string | undefined {
    const primaryKey = getCollectionSchema(
      this.model.schema,
      entry.collection,
    ).primaryKey;
    const row = entry.currentRows[0] ?? entry.previousRows[0];
    const value = row?.[primaryKey];
    return value == null ? undefined : String(value);
  }

  private persistSessionState(): void {
    if (this.sessionState) {
      window.sessionStorage.setItem(
        this.sessionStorageKey(),
        JSON.stringify(this.sessionState),
      );
    }
  }

  private async pullInternal(hasRetried = false): Promise<void> {
    if (!this.networkEnabled) {
      return;
    }

    const session = await this.requireSession();
    const cursor = await this.getCursor();
    const pullStartedAt = performance.now();
    const response = await fetch(`${this.connectorUrl}/pull`, {
      method: "POST",
      headers: await this.jsonHeaders(),
      body: JSON.stringify({
        client_id: session.clientId,
        session_id: session.sessionId,
        cursor,
      }),
    });
    this.recordMetric("pull", pullStartedAt);

    if (response.status === 404 && !hasRetried) {
      await this.reconnectSession();
      return;
    }

    if (!response.ok) {
      throw new Error(`pull failed with ${response.status}`);
    }

    const payload = (await response.json()) as PullResponse;
    for (const [collection, rows] of groupChangesByCollection(
      payload.changes,
    )) {
      await this.applyServerRows(collection, rows);
    }
    await this.setCursor(payload.current_cursor);
    await this.refreshActiveQueries(false);
  }

  private async queryFromServer<Args>(
    queryName: string,
    args: Args,
  ): Promise<SyncRow[]> {
    if (!this.networkEnabled) {
      return [];
    }

    const session = await this.requireSession();
    const query = this.model.getQuery(queryName) as SyncQueryDefinition<Args>;
    const serializedArgs = normalizeArgs(query.normalizeArgs, args);
    const operation = await query.buildOperation(args);
    const queryStartedAt = performance.now();
    const response = await fetch(`${this.connectorUrl}/query`, {
      method: "POST",
      headers: await this.jsonHeaders(),
      body: JSON.stringify({
        args: serializedArgs,
        client_id: session.clientId,
        session_id: session.sessionId,
        operation_name: queryName,
        operation,
      }),
    });
    this.recordMetric("query", queryStartedAt);

    if (response.status === 404) {
      await this.reconnectSession();
      return this.queryFromServer(queryName, args);
    }

    if (!response.ok) {
      throw new Error(`query failed with ${response.status}`);
    }

    const payload = (await response.json()) as {
      ok: true;
      rows: Record<string, unknown>[];
    };

    return payload.rows.map(normalizeRow);
  }

  private async readPersistedSession(): Promise<SessionState | null> {
    const rawValue = window.sessionStorage.getItem(this.sessionStorageKey());
    if (!rawValue) {
      return null;
    }

    try {
      return JSON.parse(rawValue) as SessionState;
    } catch {
      return null;
    }
  }

  private async reconnectSession(): Promise<SessionState> {
    this.disconnect();
    this.sessionState = null;
    window.sessionStorage.removeItem(this.sessionStorageKey());
    return this.connect();
  }

  private queueActiveSubscriptionSync(): void {
    this.subscriptionsSyncPending = true;

    if (
      !this.networkEnabled ||
      !this.sessionState ||
      this.subscriptionsSyncPromise
    ) {
      return;
    }

    this.subscriptionsSyncPromise = (async () => {
      while (this.subscriptionsSyncPending && this.sessionState) {
        this.subscriptionsSyncPending = false;
        await this.syncActiveSubscriptionsNow();
      }
    })()
      .catch((error) => {
        console.error("failed to sync active subscriptions", error);
      })
      .finally(() => {
        this.subscriptionsSyncPromise = null;

        if (this.subscriptionsSyncPending && this.sessionState) {
          this.queueActiveSubscriptionSync();
        }
      });
  }

  private async syncActiveSubscriptionsNow(hasRetried = false): Promise<void> {
    if (!this.networkEnabled) {
      return;
    }

    const session = await this.requireSession();
    const subscriptions = await this.buildSubscriptionSnapshot();
    const response = await fetch(`${this.connectorUrl}/subscriptions`, {
      method: "POST",
      headers: await this.jsonHeaders(),
      body: JSON.stringify({
        client_id: session.clientId,
        session_id: session.sessionId,
        subscriptions,
      } satisfies SyncSubscriptionsRequest),
    });

    if (response.status === 404 && !hasRetried) {
      await this.reconnectSession();
      return;
    }

    if (!response.ok) {
      throw new Error(`subscription sync failed with ${response.status}`);
    }
  }

  private async buildSubscriptionSnapshot(): Promise<
    SyncSubscriptionsRequest["subscriptions"]
  > {
    return Promise.all(
      [...this.activeQueries.values()].map(async (instance) => {
        const query = this.model.getQuery(instance.name);

        return {
          instance_key: instance.key,
          operation_name: instance.name,
          operation: await (
            query as SyncQueryDefinition<unknown>
          ).buildOperation(instance.args),
        };
      }),
    );
  }

  private async recordLocalRows(
    collectionName: string,
    rows: SyncRow[],
  ): Promise<void> {
    if (rows.length === 0) {
      return;
    }

    const db = await this.ensureDatabase();
    const collection = getCollectionSchema(this.model.schema, collectionName);
    await upsertRows(db, collectionName, collection, rows);
  }

  private recordMetric(phase: SyncLatencyPhase, startedAt: number): void {
    const duration = roundMetricMs(performance.now() - startedAt);
    const previous = this.metrics[phase];
    const count = previous.count + 1;
    const avgMs =
      previous.avgMs == null
        ? duration
        : roundMetricMs((previous.avgMs * previous.count + duration) / count);
    const maxMs =
      previous.maxMs == null ? duration : Math.max(previous.maxMs, duration);

    this.metrics = {
      ...this.metrics,
      [phase]: {
        phase,
        count,
        lastMs: duration,
        avgMs,
        maxMs,
      },
    };

    for (const listener of this.metricListeners) {
      listener(this.metrics);
    }
  }

  private async refreshActiveQueries(includeRemote: boolean): Promise<void> {
    await Promise.all(
      [...this.activeQueries.values()].map((instance) =>
        this.refreshQueryInstance(instance, includeRemote),
      ),
    );
  }

  private async refreshQueryInstance(
    instance: QueryInstance,
    includeRemote: boolean,
  ): Promise<void> {
    const db = await this.ensureDatabase();
    const query = this.model.getQuery(instance.name);
    const operation = await (
      query as SyncQueryDefinition<unknown>
    ).buildOperation(instance.args);
    const localResult = await executeLocalQuery(db, operation);
    this.emitQueryRows(instance, localResult.rows.map(normalizeRow));

    if (!includeRemote || !this.networkEnabled) {
      return;
    }

    const remoteRows = await this.queryFromServer(instance.name, instance.args);
    await this.recordLocalRows(query.rootCollection, remoteRows);
    await this.pruneQuerySnapshot(
      query.rootCollection,
      localResult.rows.map(normalizeRow),
      remoteRows,
    );
    const updatedLocalResult = await executeLocalQuery(db, operation);
    this.emitQueryRows(instance, updatedLocalResult.rows.map(normalizeRow));
  }

  private async pruneQuerySnapshot(
    collectionName: string,
    previousRows: SyncRow[],
    nextRows: SyncRow[],
  ): Promise<void> {
    const pending = await this.getPendingPrimaryKeysByCollection();
    const collection = getCollectionSchema(this.model.schema, collectionName);
    const nextIds = new Set(
      nextRows.map((row) => String(row[collection.primaryKey] ?? "")),
    );
    const pendingIds = pending.get(collectionName) ?? new Set<string>();
    const staleRows = previousRows.filter((row) => {
      const id = String(row[collection.primaryKey] ?? "");
      return id && !nextIds.has(id) && !pendingIds.has(id);
    });

    if (staleRows.length === 0) {
      return;
    }

    await deleteRows(
      await this.ensureDatabase(),
      collectionName,
      collection.primaryKey,
      staleRows,
    );
  }

  private async requireSession(): Promise<SessionState> {
    if (!this.networkEnabled) {
      throw new Error("sync client is offline");
    }

    if (!this.sessionState) {
      this.sessionState = await this.readPersistedSession();
    }

    if (!this.sessionState) {
      await this.connect();
    }

    if (!this.sessionState) {
      throw new Error("session is not available");
    }

    return this.sessionState;
  }

  private async rollbackOutboxEntry(entry: OutboxEntry): Promise<void> {
    const db = await this.ensureDatabase();
    const mutator = this.model.getMutator(entry.mutatorName);
    const collection = getCollectionSchema(this.model.schema, entry.collection);

    if (entry.previousRows.length > 0) {
      await upsertRows(db, entry.collection, collection, entry.previousRows);
      return;
    }

    if (mutator.kind === "insert") {
      await deleteRows(
        db,
        entry.collection,
        collection.primaryKey,
        entry.currentRows,
      );
    }
  }

  private async applyServerRows(
    collectionName: string,
    rows: SyncRow[],
  ): Promise<void> {
    if (rows.length === 0) {
      return;
    }

    const pending = await this.getPendingPrimaryKeysByCollection();
    const collection = getCollectionSchema(this.model.schema, collectionName);
    const pendingIds = pending.get(collectionName) ?? new Set<string>();
    const filteredRows = rows.filter((row) => {
      const value = row[collection.primaryKey];
      return value == null || !pendingIds.has(String(value));
    });

    await this.recordLocalRows(collectionName, filteredRows);
  }

  private async applyOptimisticMutation<Args>(
    mutator: SyncMutatorDefinition<Args>,
    operation: SerializedOperationNode,
  ): Promise<boolean> {
    const collection = getCollectionSchema(
      this.model.schema,
      mutator.collection,
    );
    const optimisticMutation = inferOptimisticMutation(
      operation,
      mutator,
      collection,
    );

    if (!optimisticMutation) {
      return false;
    }

    let applied = false;

    for (const instance of this.activeQueries.values()) {
      const query = this.model.getQuery(instance.name);
      if (query.rootCollection !== mutator.collection) {
        continue;
      }

      const queryOperation = await (
        query as SyncQueryDefinition<unknown>
      ).buildOperation(instance.args);
      const patchedRows = applyOptimisticQueryPatch(
        instance.lastRows,
        queryOperation,
        optimisticMutation,
        collection,
      );

      if (!patchedRows || patchedRows === instance.lastRows) {
        continue;
      }

      applied = true;
      this.emitQueryRows(instance, patchedRows);
    }

    return applied;
  }

  private async enqueueOutbox(entry: OutboxEntry): Promise<void> {
    const db = await this.ensureDatabase();
    await db.query(
      `insert into outbox (
        id,
        mutator_name,
        collection,
        serialized_args,
        serialized_operation,
        previous_rows,
        current_rows,
        created_at
      ) values ($1, $2, $3, $4, $5, $6, $7, $8)`,
      [
        entry.id,
        entry.mutatorName,
        entry.collection,
        JSON.stringify(entry.serializedArgs),
        JSON.stringify(entry.serializedOperation),
        JSON.stringify(entry.previousRows),
        JSON.stringify(entry.currentRows),
        entry.createdAt,
      ],
    );
    this.schedulePendingOperationsCountEmit();
  }

  private async deleteOutboxEntry(id: string): Promise<void> {
    const db = await this.ensureDatabase();
    await db.query("delete from outbox where id = $1", [id]);
    this.schedulePendingOperationsCountEmit();
  }

  private async queryOutboxOperationCount(): Promise<number> {
    const db = await this.ensureDatabase();
    const result = await db.query<{ n: number }>(
      "select count(*) as n from outbox",
    );
    return Number(result.rows[0]?.n ?? 0);
  }

  private schedulePendingOperationsCountEmit(): void {
    if (this.pendingOperationsCountEmitHandle != null) {
      return;
    }

    this.pendingOperationsCountEmitHandle = requestAnimationFrame(() => {
      this.pendingOperationsCountEmitHandle = null;
      void this.notifyPendingOperationsCountListeners();
    });
  }

  private async notifyPendingOperationsCountListeners(): Promise<void> {
    if (this.pendingOperationsCountListeners.size === 0) {
      return;
    }

    const count = await this.queryOutboxOperationCount();
    for (const listener of this.pendingOperationsCountListeners) {
      listener(count);
    }
  }

  private async getCursor(): Promise<number> {
    const db = await this.ensureDatabase();
    const result = await db.query<{ cursor: number }>(
      "select cursor from sync_state where id = 1 limit 1",
    );
    return Number(result.rows[0]?.cursor ?? 0);
  }

  private async setCursor(cursor: number): Promise<void> {
    const db = await this.ensureDatabase();
    await db.query("update sync_state set cursor = $1 where id = 1", [cursor]);

    if (this.sessionState) {
      this.sessionState = {
        ...this.sessionState,
        cursor,
      };
      this.persistSessionState();
    }
  }

  private sessionStorageKey(): string {
    return this.storageNamespace
      ? `${SESSION_STORAGE_KEY_PREFIX}.${this.storageNamespace}`
      : SESSION_STORAGE_KEY_PREFIX;
  }

  private startSubscription(): void {
    if (!this.networkEnabled || !this.sessionState || this.websocket) {
      return;
    }

    const url = new URL(`${this.connectorUrl}/subscribe`);
    url.searchParams.set("client_id", this.sessionState.clientId);
    url.searchParams.set("session_id", this.sessionState.sessionId);
    if (this.sessionState.subscribeToken) {
      url.searchParams.set("subscribe_token", this.sessionState.subscribeToken);
    }

    const socket = new WebSocket(toWebSocketUrl(url));
    this.websocket = socket;

    socket.addEventListener("message", () => {
      void this.pullInternal();
    });

    socket.addEventListener("open", () => {
      if (this.websocketReconnectTimer != null) {
        window.clearTimeout(this.websocketReconnectTimer);
        this.websocketReconnectTimer = null;
      }
    });

    socket.addEventListener("close", () => {
      const shouldReconnect = this.websocket === socket;
      if (this.websocket === socket) {
        this.websocket = null;
      }
      if (shouldReconnect) {
        this.scheduleSubscriptionReconnect();
      }
    });
  }

  private scheduleSubscriptionReconnect(): void {
    if (
      !this.networkEnabled ||
      !this.sessionState ||
      this.websocketReconnectTimer != null
    ) {
      return;
    }

    this.websocketReconnectTimer = window.setTimeout(() => {
      this.websocketReconnectTimer = null;
      this.startSubscription();
    }, 1_000);
  }
}

export const ServerlessSyncEngine = ServerlessSyncClient;

async function createDatabase(
  schema: SyncSchemaDefinition,
  storageNamespace?: string,
): Promise<LocalDatabaseLike> {
  const db = await createLocalDatabase({ namespace: storageNamespace });
  const collectionStatements = Object.entries(schema.collections)
    .map(([name, collection]) => createCollectionSql(name, collection))
    .join("\n");

  await db.exec(`
    ${collectionStatements}

    create table if not exists sync_state (
      id integer primary key,
      cursor bigint not null default 0
    );

    create table if not exists outbox (
      id text primary key,
      mutator_name text not null,
      collection text not null,
      serialized_args text not null,
      serialized_operation text,
      previous_rows text not null,
      current_rows text not null,
      created_at bigint not null
    );

    insert into sync_state (id, cursor)
    values (1, 0)
    on conflict (id) do nothing;
  `);

  const outboxColumns = await db.query<{ name: string }>(
    'pragma table_info("outbox")',
  );
  const hasSerializedOperation = outboxColumns.rows.some(
    (row) => row.name === "serialized_operation",
  );

  if (!hasSerializedOperation) {
    await db.query("alter table outbox add column serialized_operation text");
  }

  return db;
}

function createCollectionSql(
  name: string,
  collection: SyncCollectionSchema,
): string {
  const primaryKey = collection.primaryKey;
  const columns = {
    ...(primaryKey in collection.columns
      ? {}
      : { [primaryKey]: "text" as const }),
    ...collection.columns,
  };

  const columnSql = Object.entries(columns)
    .map(
      ([columnName, columnType]) =>
        `"${columnName}" ${toSqlType(columnType)}${columnName === primaryKey ? " primary key" : ""}`,
    )
    .join(",\n      ");

  return `
    create table if not exists "${name}" (
      ${columnSql}
    );
  `;
}

function getCollectionSchema(
  schema: SyncSchemaDefinition,
  collectionName: string,
): SyncCollectionSchema {
  const collection = schema.collections[collectionName];
  if (!collection) {
    throw new Error(`unknown collection: ${collectionName}`);
  }

  return collection;
}

async function upsertRows(
  db: LocalDatabaseLike,
  collectionName: string,
  collection: SyncCollectionSchema,
  rows: SyncRow[],
): Promise<void> {
  const columns = getPersistedColumns(collection);
  const updateColumns = columns.filter(
    (column) => column !== collection.primaryKey,
  );

  for (const row of rows) {
    const normalized = normalizePersistedRow(collection, row);
    const columnSql = columns.map((column) => `"${column}"`).join(", ");
    const valueSql = columns.map((_, index) => `$${index + 1}`).join(", ");
    const updateSql =
      updateColumns.length > 0
        ? ` on conflict ("${collection.primaryKey}") do update set ${updateColumns
            .map((column) => `"${column}" = excluded."${column}"`)
            .join(", ")}`
        : "";

    await db.query(
      `insert into "${collectionName}" (${columnSql})
       values (${valueSql})${updateSql}`,
      columns.map((column) => normalized[column] ?? null),
    );
  }
}

async function deleteRows(
  db: LocalDatabaseLike,
  collectionName: string,
  primaryKey: string,
  rows: SyncRow[],
): Promise<void> {
  for (const row of rows) {
    const value = row[primaryKey];
    if (value == null) {
      continue;
    }

    await db.query(
      `delete from "${collectionName}" where "${primaryKey}" = $1`,
      [value],
    );
  }
}

function getPersistedColumns(collection: SyncCollectionSchema): string[] {
  const columns = new Set<string>([
    collection.primaryKey,
    ...Object.keys(collection.columns),
  ]);
  return [...columns];
}

function normalizePersistedRow(
  collection: SyncCollectionSchema,
  row: SyncRow,
): SyncRow {
  const columns = getPersistedColumns(collection);
  const normalized: SyncRow = {};

  for (const column of columns) {
    normalized[column] = normalizeJsonValue(row[column] ?? null);
  }

  return normalized;
}

function normalizeArgs<Args>(
  normalize: ((args: Args) => JsonValue) | undefined,
  args: Args,
): JsonValue {
  return normalize ? normalize(args) : normalizeJsonValue(args);
}

function normalizeRow(row: Record<string, unknown>): SyncRow {
  const normalized: SyncRow = {};

  for (const [key, value] of Object.entries(row)) {
    normalized[key] = normalizeJsonValue(value);
  }

  return normalized;
}

function normalizeJsonValue(value: unknown): JsonValue {
  if (
    value == null ||
    typeof value === "boolean" ||
    typeof value === "number" ||
    typeof value === "string"
  ) {
    return value as JsonValue;
  }

  if (Array.isArray(value)) {
    return value.map(normalizeJsonValue);
  }

  if (typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value).map(([key, entry]) => [
        key,
        normalizeJsonValue(entry),
      ]),
    );
  }

  return String(value);
}

function parseRows(value: string): SyncRow[] {
  try {
    const parsed = JSON.parse(value);
    return Array.isArray(parsed)
      ? parsed.map((entry) => normalizeRow(entry as Record<string, unknown>))
      : [];
  } catch {
    return [];
  }
}

function parseOperation(value: string | null): SerializedOperationNode | null {
  if (!value) {
    return null;
  }

  try {
    const parsed = JSON.parse(value) as unknown;
    if (
      parsed &&
      typeof parsed === "object" &&
      (parsed as { kind?: unknown }).kind === "operation_node" &&
      typeof (parsed as { node?: unknown }).node === "object" &&
      (parsed as { node?: unknown }).node !== null
    ) {
      return parsed as SerializedOperationNode;
    }
  } catch {
    return null;
  }

  return null;
}

function groupChangesByCollection(
  changes: PullResponse["changes"],
): Map<string, SyncRow[]> {
  const grouped = new Map<string, SyncRow[]>();

  for (const change of changes) {
    const rows = grouped.get(change.table_name) ?? [];
    rows.push(normalizeRow(change.payload));
    grouped.set(change.table_name, rows);
  }

  return grouped;
}

type SimplePredicate = {
  column: string;
  operator: "=" | "is";
  value: JsonValue;
};

type OrderByRule = {
  column: string;
  direction: "asc" | "desc";
};

type OptimisticMutation =
  | {
      kind: "insert";
      row: SyncRow;
    }
  | {
      kind: "update";
      matchPredicates: SimplePredicate[];
      updates: SyncRow;
    };

function inferOptimisticMutation(
  operation: SerializedOperationNode,
  mutator: Pick<SyncMutatorDefinition<any>, "kind">,
  collection: SyncCollectionSchema,
): OptimisticMutation | null {
  const kind = getOperationKind(operation);

  if (kind === "InsertQueryNode" && mutator.kind === "insert") {
    const row = extractInsertRow(operation);
    return row
      ? { kind: "insert", row: normalizePersistedRow(collection, row) }
      : null;
  }

  if (kind === "UpdateQueryNode") {
    const matchPredicates = extractWherePredicates(operation);
    const updates = extractUpdatePatch(operation);

    if (!matchPredicates || !updates) {
      return null;
    }

    return {
      kind: "update",
      matchPredicates,
      updates: normalizeRow(updates),
    };
  }

  return null;
}

function applyOptimisticQueryPatch(
  currentRows: SyncRow[],
  queryOperation: SerializedOperationNode,
  mutation: OptimisticMutation,
  collection: SyncCollectionSchema,
): SyncRow[] | null {
  const queryPredicates = extractWherePredicates(queryOperation) ?? [];
  const orderBy = extractOrderByRules(queryOperation);
  const primaryKey = collection.primaryKey;

  if (mutation.kind === "insert") {
    if (!matchesPredicates(mutation.row, queryPredicates)) {
      return currentRows;
    }

    const rowId = mutation.row[primaryKey];
    const withoutExisting =
      rowId == null
        ? currentRows
        : currentRows.filter(
            (row) => String(row[primaryKey] ?? "") !== String(rowId),
          );

    return sortRows([mutation.row, ...withoutExisting], orderBy);
  }

  let changed = false;
  const patchedRows: SyncRow[] = [];

  for (const row of currentRows) {
    if (!matchesPredicates(row, mutation.matchPredicates)) {
      patchedRows.push(row);
      continue;
    }

    changed = true;
    const nextRow = normalizeRow({ ...row, ...mutation.updates });
    if (matchesPredicates(nextRow, queryPredicates)) {
      patchedRows.push(nextRow);
    }
  }

  if (!changed) {
    return currentRows;
  }

  return sortRows(patchedRows, orderBy);
}

function extractInsertRow(operation: SerializedOperationNode): SyncRow | null {
  const columnsNode = Array.isArray(operation.node.columns)
    ? operation.node.columns
    : [];
  const valuesNode = asOperationNode(operation.node.values);
  const valueLists = Array.isArray(valuesNode?.values) ? valuesNode.values : [];
  const firstValueList = asOperationNode(valueLists[0]);
  const values = Array.isArray(firstValueList?.values)
    ? firstValueList.values
    : null;

  if (
    !values ||
    firstValueList?.kind !== "PrimitiveValueListNode" ||
    columnsNode.length !== values.length
  ) {
    return null;
  }

  const row: SyncRow = {};

  for (let index = 0; index < columnsNode.length; index += 1) {
    const columnNode = asOperationNode(columnsNode[index]);
    const identifierNode = asOperationNode(
      asOperationNode(columnNode?.column)?.column,
    );
    const columnName = identifierNode?.name;

    if (typeof columnName !== "string") {
      return null;
    }

    row[columnName] = normalizeJsonValue(values[index]);
  }

  return row;
}

function extractUpdatePatch(
  operation: SerializedOperationNode,
): SyncRow | null {
  const updateNodes = Array.isArray(operation.node.updates)
    ? operation.node.updates
    : [];
  const patch: SyncRow = {};

  for (const updateNodeValue of updateNodes) {
    const updateNode = asOperationNode(updateNodeValue);
    const columnName = asOperationNode(
      asOperationNode(updateNode?.column)?.column,
    )?.name;
    const valueNode = asOperationNode(updateNode?.value);

    if (typeof columnName !== "string" || valueNode?.kind !== "ValueNode") {
      return null;
    }

    patch[columnName] = normalizeJsonValue(valueNode.value);
  }

  return patch;
}

function extractWherePredicates(
  operation: SerializedOperationNode,
): SimplePredicate[] | null {
  const whereNode = asOperationNode(operation.node.where);
  return collectSimplePredicates(whereNode?.where);
}

function collectSimplePredicates(node: unknown): SimplePredicate[] | null {
  if (!node || typeof node !== "object" || Array.isArray(node)) {
    return [];
  }

  const operationNode = node as Record<string, unknown>;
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
  const valueNode = asOperationNode(operationNode.rightOperand);

  if (
    typeof identifierNode?.name !== "string" ||
    (operatorNode?.operator !== "=" && operatorNode?.operator !== "is")
  ) {
    return null;
  }

  if (valueNode?.kind !== "ValueNode") {
    return null;
  }

  return [
    {
      column: identifierNode.name,
      operator: operatorNode.operator,
      value: normalizeJsonValue(valueNode.value),
    },
  ];
}

function extractOrderByRules(
  operation: SerializedOperationNode,
): OrderByRule[] {
  const orderByNode = asOperationNode(operation.node.orderBy);
  const items = Array.isArray(orderByNode?.items) ? orderByNode.items : [];
  const rules: OrderByRule[] = [];

  for (const itemValue of items) {
    const itemNode = asOperationNode(itemValue);
    const orderByReference = asOperationNode(itemNode?.orderBy);
    const columnNode = asOperationNode(orderByReference?.column);
    const identifierNode = asOperationNode(columnNode?.column);
    const directionNode = asOperationNode(itemNode?.direction);
    const directionFragment = Array.isArray(directionNode?.sqlFragments)
      ? directionNode.sqlFragments[0]
      : null;

    if (typeof identifierNode?.name !== "string") {
      continue;
    }

    rules.push({
      column: identifierNode.name,
      direction:
        typeof directionFragment === "string" &&
        directionFragment.toLowerCase() === "desc"
          ? "desc"
          : "asc",
    });
  }

  return rules;
}

function matchesPredicates(
  row: SyncRow,
  predicates: SimplePredicate[],
): boolean {
  return predicates.every((predicate) => {
    const rowValue = row[predicate.column] ?? null;

    if (predicate.operator === "is") {
      return rowValue === predicate.value;
    }

    return rowValue === predicate.value;
  });
}

function sortRows(rows: SyncRow[], orderBy: OrderByRule[]): SyncRow[] {
  if (orderBy.length === 0) {
    return rows;
  }

  return [...rows].sort((left, right) => {
    for (const rule of orderBy) {
      const comparison = compareJsonValues(
        left[rule.column] ?? null,
        right[rule.column] ?? null,
      );
      if (comparison !== 0) {
        return rule.direction === "desc" ? -comparison : comparison;
      }
    }

    return 0;
  });
}

function compareJsonValues(left: JsonValue, right: JsonValue): number {
  if (left === right) {
    return 0;
  }

  if (typeof left === "number" && typeof right === "number") {
    return left < right ? -1 : 1;
  }

  if (typeof left === "string" && typeof right === "string") {
    return left.localeCompare(right);
  }

  if (typeof left === "boolean" && typeof right === "boolean") {
    return Number(left) - Number(right);
  }

  return stableStringify(left).localeCompare(stableStringify(right));
}

function getOperationKind(operation: SerializedOperationNode): string | null {
  const kind = operation.node.kind;
  return typeof kind === "string" ? kind : null;
}

function asOperationNode(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return null;
  }

  return value as Record<string, unknown>;
}

function toSqlType(type: SyncColumnType): string {
  switch (type) {
    case "boolean":
      return "boolean";
    case "integer":
      return "integer";
    case "json":
      return "text";
    case "real":
      return "real";
    default:
      return "text";
  }
}

function toWebSocketUrl(url: URL): string {
  const protocol = url.protocol === "https:" ? "wss:" : "ws:";
  return `${protocol}//${url.host}${url.pathname}${url.search}`;
}

function stableStringify(value: JsonValue): string {
  if (value == null || typeof value !== "object") {
    return JSON.stringify(value);
  }

  if (Array.isArray(value)) {
    return `[${value.map(stableStringify).join(",")}]`;
  }

  const entries = Object.entries(value).sort(([left], [right]) =>
    left.localeCompare(right),
  );
  return `{${entries.map(([key, entry]) => `${JSON.stringify(key)}:${stableStringify(entry)}`).join(",")}}`;
}

export function isCallbackAllowed(response: CallbackResponse): boolean {
  if ("operations" in response) {
    return response.operations.length > 0;
  }

  return response.allow;
}

function createInitialLatencySnapshot(): SyncLatencySnapshot {
  return {
    connect: {
      phase: "connect",
      count: 0,
      lastMs: null,
      avgMs: null,
      maxMs: null,
    },
    query: { phase: "query", count: 0, lastMs: null, avgMs: null, maxMs: null },
    write_optimistic: {
      phase: "write_optimistic",
      count: 0,
      lastMs: null,
      avgMs: null,
      maxMs: null,
    },
    write_local: {
      phase: "write_local",
      count: 0,
      lastMs: null,
      avgMs: null,
      maxMs: null,
    },
    write_remote: {
      phase: "write_remote",
      count: 0,
      lastMs: null,
      avgMs: null,
      maxMs: null,
    },
    pull: { phase: "pull", count: 0, lastMs: null, avgMs: null, maxMs: null },
  };
}

function roundMetricMs(value: number): number {
  return Math.round(value * 10) / 10;
}
