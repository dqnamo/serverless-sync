interface ExecutionContext {
  passThroughOnException(): void;
  waitUntil(promise: Promise<unknown>): void;
}

interface Fetcher {
  fetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response>;
}

interface Env {
  ASSETS: Fetcher;
  DB_CONNECTOR: Fetcher;
  DB_CONNECTOR_WORKER_URL?: string;
  SYNC_DB?: D1Database;
  SYNC_DATABASE?: {
    connectionString: string;
  };
  CLIENT_SESSIONS: DurableObjectNamespace;
  QUERY_SUBSCRIPTIONS: DurableObjectNamespace;
  CALLBACK_SHARED_SECRET?: string;
  CALLBACK_ORIGIN_ALLOWLIST?: string;
}
