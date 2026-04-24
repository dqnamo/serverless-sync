import type {
  ConnectRequest,
  ConnectResponse,
  SessionSnapshot,
  SubscriptionSyncRequest,
} from "../lib/contracts";
import { isSerializedOperationNode } from "../lib/contracts";
import { getSyncStorageBackend } from "../lib/db";
import { sha256Hex, stableStringify } from "../lib/hash";
import { errorResponse, json } from "../lib/http";
import { analyzeActiveSubscription } from "../lib/live-query";
import type { DurableObjectStateLike, SyncConnectorEnv } from "../lib/runtime";
import {
  getRegisteredOperation,
  getSessionStorageKey,
  replaceSessionLiveQueries,
} from "../lib/session";
import { createSubscribeToken } from "../lib/subscribe-token";

export class ClientSessionDurableObject {
  private readonly state: DurableObjectStateLike;
  private readonly env: SyncConnectorEnv;

  constructor(state: DurableObjectStateLike, env: SyncConnectorEnv) {
    this.state = state;
    this.env = env;
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);

    if (request.method === "POST" && url.pathname === "/connect") {
      return this.handleConnect(request);
    }

    if (request.method === "GET" && url.pathname === "/session") {
      return this.handleSession(url);
    }

    if (request.method === "POST" && url.pathname === "/subscriptions") {
      return this.handleSubscriptions(request);
    }

    return errorResponse(404, "not found");
  }

  private async handleConnect(request: Request): Promise<Response> {
    const payload = (await request.json()) as ConnectRequest;
    const invalidPayload = validateConnectRequest(payload);

    if (invalidPayload) {
      return errorResponse(400, invalidPayload);
    }

    const now = Date.now();
    const sessionId = crypto.randomUUID();
    const capabilityHash = await sha256Hex(
      stableStringify({
        query_url: payload.query_url,
        mutation_url: payload.mutation_url,
        queries: payload.queries,
        mutations: payload.mutations,
      }),
    );

    const session: SessionSnapshot = {
      client_id: payload.client_id,
      session_id: sessionId,
      capability_hash: capabilityHash,
      query_url: payload.query_url,
      mutation_url: payload.mutation_url,
      live_queries: [],
      queries: payload.queries,
      mutations: payload.mutations,
      created_at: now,
      last_seen_at: now,
    };

    const persist = async () => {
      await this.state.storage.put(
        getSessionStorageKey(session.session_id),
        session,
      );
      await persistSessionMetadata(this.env, session);
    };

    if (this.state.blockConcurrencyWhile) {
      await this.state.blockConcurrencyWhile(persist);
    } else {
      await persist();
    }

    const subscribeToken =
      this.env.CALLBACK_SHARED_SECRET &&
      (await createSubscribeToken(
        session.client_id,
        session.session_id,
        this.env.CALLBACK_SHARED_SECRET,
        86_400,
      ));
    const backend = getSyncStorageBackend(this.env);

    const response: ConnectResponse = {
      ok: true,
      client_id: session.client_id,
      session_id: session.session_id,
      capability_hash: session.capability_hash,
      current_cursor: await backend.getCurrentCursor(),
      ...(subscribeToken ? { subscribe_token: subscribeToken } : {}),
    };

    return json(response);
  }

  private async handleSession(url: URL): Promise<Response> {
    const sessionId = url.searchParams.get("session_id");
    const session = sessionId
      ? await this.state.storage.get<SessionSnapshot>(
          getSessionStorageKey(sessionId),
        )
      : null;

    if (!session || !sessionId || session.session_id !== sessionId) {
      return errorResponse(404, "session not found");
    }

    const updatedSession = {
      ...session,
      last_seen_at: Date.now(),
    };

    await this.state.storage.put(
      getSessionStorageKey(updatedSession.session_id),
      updatedSession,
    );
    await getSyncStorageBackend(this.env).touchSession(
      updatedSession.session_id,
      updatedSession.last_seen_at,
    );

    return json(updatedSession);
  }

  private async handleSubscriptions(request: Request): Promise<Response> {
    const payload = (await request.json()) as SubscriptionSyncRequest;

    if (
      !payload.client_id ||
      !payload.session_id ||
      !Array.isArray(payload.subscriptions)
    ) {
      return errorResponse(
        400,
        "client_id, session_id, and subscriptions are required",
      );
    }

    const storedSession = await this.state.storage.get<SessionSnapshot>(
      getSessionStorageKey(payload.session_id),
    );
    if (
      !storedSession ||
      storedSession.session_id !== payload.session_id ||
      storedSession.client_id !== payload.client_id
    ) {
      return errorResponse(404, "session not found");
    }

    const analyzed = [];

    for (const subscription of payload.subscriptions) {
      if (
        !subscription.instance_key ||
        !subscription.operation_name ||
        !isSerializedOperationNode(subscription.operation)
      ) {
        return errorResponse(400, "invalid subscription payload");
      }

      const registeredQuery = getRegisteredOperation(
        storedSession,
        "query",
        subscription.operation_name,
      );
      if (!registeredQuery || !("root_collection" in registeredQuery)) {
        return errorResponse(
          403,
          `query is not registered for this session: ${subscription.operation_name}`,
        );
      }

      analyzed.push(
        analyzeActiveSubscription({
          instanceKey: subscription.instance_key,
          operationName: subscription.operation_name,
          operation: subscription.operation,
          registeredQuery,
        }),
      );
    }

    const deduped = [
      ...new Map(
        analyzed.map(
          (subscription) => [subscription.instance_key, subscription] as const,
        ),
      ).values(),
    ];
    const updatedSession = replaceSessionLiveQueries(storedSession, deduped);

    await this.state.storage.put(
      getSessionStorageKey(updatedSession.session_id),
      updatedSession,
    );
    await getSyncStorageBackend(this.env).replaceSessionLiveQueries(
      updatedSession.session_id,
      updatedSession.live_queries,
    );

    return json({
      ok: true,
    });
  }
}

async function persistSessionMetadata(
  env: SyncConnectorEnv,
  session: SessionSnapshot,
): Promise<void> {
  await getSyncStorageBackend(env).persistSessionMetadata(session);
}

function validateConnectRequest(payload: ConnectRequest): string | null {
  if (!payload.client_id || !payload.query_url || !payload.mutation_url) {
    return "client_id, query_url, and mutation_url are required";
  }

  for (const [name, query] of Object.entries(payload.queries)) {
    if (
      !query.root_collection ||
      !query.primary_key ||
      !Array.isArray(query.dependencies)
    ) {
      return `query registration "${name}" is invalid`;
    }
  }

  for (const [name, mutation] of Object.entries(payload.mutations)) {
    if (
      !mutation.collection ||
      !mutation.primary_key ||
      !["insert", "update", "delete"].includes(mutation.mutation_kind)
    ) {
      return `mutation registration "${name}" is invalid`;
    }
  }

  return null;
}
