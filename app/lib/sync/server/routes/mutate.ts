import { Hono } from "hono";
import { authorizeCallback } from "../lib/callbacks";
import type {
  BatchExecuteOperation,
  BatchExecuteRequest,
  CallbackResponse,
  MutationCallbackBatchRequest,
  RegisteredMutator,
} from "../lib/contracts";
import { isSerializedOperationNode } from "../lib/contracts";
import { getSyncStorageBackend } from "../lib/db";
import { errorResponse, json } from "../lib/http";
import { readForwardedEndUserAuth } from "../lib/incoming-auth";
import { validateMutationOperation } from "../lib/operation-validation";
import type { SyncConnectorEnv } from "../lib/runtime";
import { getClientSession, getRegisteredOperation } from "../lib/session";

const mutateRoute = new Hono<{ Bindings: SyncConnectorEnv }>();

mutateRoute.post("/", async (c) => {
  const timings: ServerTimingEntry[] = [];
  const payload = await c.req.json<BatchExecuteRequest>();

  if (
    !payload.client_id ||
    !payload.session_id ||
    !Array.isArray(payload.operations) ||
    payload.operations.length === 0 ||
    payload.operations.some(
      (operation) =>
        !operation.id ||
        !operation.operation_name ||
        operation.args === undefined ||
        !isSerializedOperationNode(operation.operation),
    )
  ) {
    return errorResponse(400, "invalid mutation payload");
  }

  if (
    new Set(payload.operations.map((operation) => operation.id)).size !==
    payload.operations.length
  ) {
    return errorResponse(400, "mutation operation ids must be unique");
  }

  const session = await timeServerPhase(timings, "session", () =>
    getClientSession(c.env, payload.client_id, payload.session_id),
  );
  if (!session) {
    return errorResponse(404, "session not found");
  }

  const operations: Array<
    BatchExecuteOperation & {
      mutator: RegisteredMutator;
      operationName: string;
    }
  > = [];
  for (const operation of payload.operations) {
    const registeredMutator = getRegisteredOperation(
      session,
      "mutation",
      operation.operation_name,
    );
    if (!registeredMutator || !("collection" in registeredMutator)) {
      return errorResponse(403, "mutation is not registered for this session");
    }

    const validationError = validateMutationOperation(
      operation.args,
      operation.operation,
      registeredMutator,
    );
    if (validationError) {
      return errorResponse(403, validationError);
    }

    operations.push({
      ...operation,
      mutator: registeredMutator,
      operationName: operation.operation_name,
    });
  }

  const callbackPayload: MutationCallbackBatchRequest = {
    client_id: payload.client_id,
    session_id: payload.session_id,
    operation_kind: "mutation",
    operations: operations.map((operation) => ({
      args: operation.args,
      collection: operation.mutator.collection,
      id: operation.id,
      mutation_kind: operation.mutator.mutation_kind,
      operation_name: operation.operationName,
      ...(operation.record_id ? { record_id: operation.record_id } : {}),
    })),
  };
  const decision = await timeServerPhase(timings, "callback", () =>
    authorizeCallback(
      c.env,
      session.mutation_url,
      callbackPayload,
      readForwardedEndUserAuth(c.req.raw),
    ),
  );

  const allowedIds = getAllowedMutationIds(
    decision,
    payload.operations.map((operation) => operation.id),
  );
  const allowedOperations = operations.filter((operation) =>
    allowedIds.has(operation.id),
  );
  const deniedOperations = operations.filter(
    (operation) => !allowedIds.has(operation.id),
  );

  if (allowedOperations.length === 0) {
    const currentCursor = await getSyncStorageBackend(c.env).getCurrentCursor();
    const response = json({
      ok: true,
      operations: deniedOperations.map((operation) => ({
        id: operation.id,
        ok: false,
        denied: true,
      })),
      current_cursor: currentCursor,
      invalidated_sessions: 0,
    });
    response.headers.set("server-timing", serializeServerTimings(timings));
    return response;
  }

  const backend = getSyncStorageBackend(c.env);
  const result = await timeServerPhase(timings, "db", () =>
    backend.executeMutations(
      payload.client_id,
      allowedOperations.map((operation) => ({
        id: operation.id,
        mutator: operation.mutator,
        operationName: operation.operationName,
        operation: operation.operation,
      })),
    ),
  );
  const invalidatedSessionIds = await timeServerPhase(
    timings,
    "invalidation",
    () => backend.findInvalidatedSessions(result.changes),
  );

  await timeServerPhase(timings, "broadcast", () =>
    Promise.all(
      invalidatedSessionIds.map(async (sessionId) => {
        const subscriptionId = c.env.QUERY_SUBSCRIPTIONS.idFromName(sessionId);
        const subscriptionStub = c.env.QUERY_SUBSCRIPTIONS.get(subscriptionId);

        await subscriptionStub.fetch("https://subscription/broadcast", {
          method: "POST",
          headers: {
            "content-type": "application/json; charset=utf-8",
          },
          body: JSON.stringify({
            current_cursor: result.currentCursor,
          }),
        });
      }),
    ),
  );

  const response = json({
    ok: true,
    operations: [
      ...result.operations.map((operation) => ({
        id: operation.id,
        ok: true,
        rows: operation.rows,
        sql: operation.sql,
        current_cursor: operation.currentCursor,
      })),
      ...deniedOperations.map((operation) => ({
        id: operation.id,
        ok: false,
        denied: true,
      })),
    ],
    current_cursor: result.currentCursor,
    invalidated_sessions: invalidatedSessionIds.length,
  });
  response.headers.set("server-timing", serializeServerTimings(timings));
  return response;
});

export default mutateRoute;

function getAllowedMutationIds(
  decision: CallbackResponse,
  operationIds: string[],
): Set<string> {
  if ("operations" in decision) {
    return new Set(decision.operations.map((operation) => operation.id));
  }

  if (decision.allow) {
    return new Set(operationIds);
  }

  return new Set();
}

type ServerTimingEntry = {
  duration: number;
  name: string;
};

async function timeServerPhase<T>(
  timings: ServerTimingEntry[],
  name: string,
  callback: () => Promise<T>,
): Promise<T> {
  const startedAt = performance.now();

  try {
    return await callback();
  } finally {
    timings.push({
      duration: performance.now() - startedAt,
      name,
    });
  }
}

function serializeServerTimings(timings: ServerTimingEntry[]): string {
  return timings
    .map((timing) => `${timing.name};dur=${timing.duration.toFixed(1)}`)
    .join(", ");
}
