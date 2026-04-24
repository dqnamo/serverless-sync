import type {
  ActiveSubscription,
  RegisteredMutator,
  RegisteredQuery,
  SessionSnapshot,
} from "./contracts";
import type { SyncConnectorEnv } from "./runtime";

export async function connectClientSession(
  env: SyncConnectorEnv,
  clientId: string,
  payload: unknown,
): Promise<Response> {
  const id = env.CLIENT_SESSIONS.idFromName(clientId);
  const stub = env.CLIENT_SESSIONS.get(id);

  return stub.fetch("https://client-session/connect", {
    method: "POST",
    headers: {
      "content-type": "application/json; charset=utf-8",
    },
    body: JSON.stringify(payload),
  });
}

export async function getClientSession(
  env: SyncConnectorEnv,
  clientId: string,
  sessionId: string,
): Promise<SessionSnapshot | null> {
  const id = env.CLIENT_SESSIONS.idFromName(clientId);
  const stub = env.CLIENT_SESSIONS.get(id);
  const response = await stub.fetch(
    `https://client-session/session?session_id=${encodeURIComponent(sessionId)}`,
  );

  if (response.status === 404) {
    return null;
  }

  if (!response.ok) {
    throw new Error(`failed to read session: ${response.status}`);
  }

  return (await response.json()) as SessionSnapshot;
}

export async function replaceClientSessionLiveQueries(
  env: SyncConnectorEnv,
  clientId: string,
  payload: unknown,
): Promise<Response> {
  const id = env.CLIENT_SESSIONS.idFromName(clientId);
  const stub = env.CLIENT_SESSIONS.get(id);

  return stub.fetch("https://client-session/subscriptions", {
    method: "POST",
    headers: {
      "content-type": "application/json; charset=utf-8",
    },
    body: JSON.stringify(payload),
  });
}

export function getSessionStorageKey(sessionId: string): string {
  return `session:${sessionId}`;
}

export function getRegisteredOperation(
  session: SessionSnapshot,
  kind: "query" | "mutation",
  operationName: string,
): RegisteredMutator | RegisteredQuery | null {
  const registry = kind === "query" ? session.queries : session.mutations;
  return registry[operationName] ?? null;
}

export function replaceSessionLiveQueries(
  session: SessionSnapshot,
  liveQueries: ActiveSubscription[],
): SessionSnapshot {
  return {
    ...session,
    live_queries: liveQueries,
    last_seen_at: Date.now(),
  };
}
