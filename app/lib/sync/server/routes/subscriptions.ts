import { Hono } from "hono";
import type { SubscriptionSyncRequest } from "../lib/contracts";
import { errorResponse } from "../lib/http";
import type { SyncConnectorEnv } from "../lib/runtime";
import { replaceClientSessionLiveQueries } from "../lib/session";

const subscriptionsRoute = new Hono<{ Bindings: SyncConnectorEnv }>();

subscriptionsRoute.post("/", async (c) => {
  const payload = await c.req.json<SubscriptionSyncRequest>();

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

  const response = await replaceClientSessionLiveQueries(
    c.env,
    payload.client_id,
    payload,
  );
  const body = await response.text();

  return new Response(body, {
    status: response.status,
    headers: {
      "content-type":
        response.headers.get("content-type") ??
        "application/json; charset=utf-8",
    },
  });
});

export default subscriptionsRoute;
