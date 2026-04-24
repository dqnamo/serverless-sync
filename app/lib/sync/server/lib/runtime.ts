export type JsonValue =
  | null
  | boolean
  | number
  | string
  | JsonValue[]
  | { [key: string]: JsonValue };

export interface D1ResultLike<Row = Record<string, unknown>> {
  results?: Row[];
  success?: boolean;
  meta?: Record<string, unknown>;
}

export interface D1PreparedStatementLike {
  bind(...values: unknown[]): D1PreparedStatementLike;
  first<Row = Record<string, unknown>>(): Promise<Row | null>;
  all<Row = Record<string, unknown>>(): Promise<D1ResultLike<Row>>;
  run<Row = Record<string, unknown>>(): Promise<D1ResultLike<Row>>;
}

export interface D1DatabaseLike {
  prepare(query: string): D1PreparedStatementLike;
  batch<Row = Record<string, unknown>>(
    statements: D1PreparedStatementLike[],
  ): Promise<D1ResultLike<Row>[]>;
}

export interface HyperdriveBindingLike {
  connectionString: string;
}

export interface DurableObjectIdLike {
  toString(): string;
}

export interface DurableObjectStubLike {
  fetch(input: Request | string, init?: RequestInit): Promise<Response>;
}

export interface DurableObjectNamespaceLike {
  idFromName(name: string): DurableObjectIdLike;
  get(id: DurableObjectIdLike): DurableObjectStubLike;
}

export interface DurableObjectStorageLike {
  get<T>(key: string): Promise<T | undefined>;
  put<T>(key: string, value: T): Promise<void>;
  delete(key: string): Promise<boolean | void>;
}

export type HibernatingWebSocket = WebSocket & {
  serializeAttachment?(value: unknown): void;
  deserializeAttachment?(): unknown;
};

export interface DurableObjectStateLike {
  storage: DurableObjectStorageLike;
  acceptWebSocket?(socket: WebSocket): void;
  getWebSockets?(): WebSocket[];
  blockConcurrencyWhile?<T>(callback: () => Promise<T>): Promise<T>;
}

export type CallbackDecision = {
  allow: boolean;
  reason?: string;
};

export type SyncConnectorEnv = {
  SYNC_DB?: D1DatabaseLike;
  SYNC_DATABASE?: HyperdriveBindingLike;
  CLIENT_SESSIONS: DurableObjectNamespaceLike;
  QUERY_SUBSCRIPTIONS: DurableObjectNamespaceLike;
  CALLBACK_SHARED_SECRET?: string;
  CALLBACK_ORIGIN_ALLOWLIST?: string;
  CONNECTOR_CORS_ORIGIN_ALLOWLIST?: string;
};
