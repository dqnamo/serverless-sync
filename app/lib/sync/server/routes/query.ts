import { Hono } from "hono";
import { authorizeCallback } from "../lib/callbacks";
import type { CallbackRequest, ExecuteRequest } from "../lib/contracts";
import { isSerializedOperationNode } from "../lib/contracts";
import { getSyncStorageBackend } from "../lib/db";
import { errorResponse, json } from "../lib/http";
import { readForwardedEndUserAuth } from "../lib/incoming-auth";
import { validateQueryOperation } from "../lib/operation-validation";
import type { SyncConnectorEnv } from "../lib/runtime";
import { getClientSession, getRegisteredOperation } from "../lib/session";

const queryRoute = new Hono<{ Bindings: SyncConnectorEnv }>();

queryRoute.post("/", async (c) => {
  const payload = await c.req.json<ExecuteRequest>();

  if (
    !payload.client_id ||
    !payload.session_id ||
    !payload.operation_name ||
    payload.args === undefined ||
    !isSerializedOperationNode(payload.operation)
  ) {
    return errorResponse(400, "invalid query payload");
  }

  const session = await getClientSession(
    c.env,
    payload.client_id,
    payload.session_id,
  );
  if (!session) {
    return errorResponse(404, "session not found");
  }

  const registeredQuery = getRegisteredOperation(
    session,
    "query",
    payload.operation_name,
  );
  if (!registeredQuery || !("root_collection" in registeredQuery)) {
    return errorResponse(403, "query is not registered for this session");
  }

  const validationError = validateQueryOperation(
    payload.args,
    payload.operation,
    registeredQuery,
  );
  if (validationError) {
    return errorResponse(403, validationError);
  }

  const callbackPayload: CallbackRequest = {
    args: payload.args,
    client_id: payload.client_id,
    session_id: payload.session_id,
    operation_name: payload.operation_name,
    operation_kind: "query",
  };
  const decision = await authorizeCallback(
    c.env,
    session.query_url,
    callbackPayload,
    readForwardedEndUserAuth(c.req.raw),
  );

  if ("operations" in decision) {
    return errorResponse(403, "query denied by callback");
  }

  if (!decision.allow) {
    return errorResponse(403, decision.reason ?? "query denied by callback");
  }

  const result = await getSyncStorageBackend(c.env).executeRead(
    payload.operation,
  );
  return json({
    ok: true,
    rows: result.rows,
    sql: result.sql,
  });
});

export default queryRoute;
