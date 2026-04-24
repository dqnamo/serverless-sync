import { Hono } from "hono";
import type { ConnectRequest } from "../lib/contracts";
import { errorResponse } from "../lib/http";
import type { SyncConnectorEnv } from "../lib/runtime";
import { connectClientSession } from "../lib/session";

const connectRoute = new Hono<{ Bindings: SyncConnectorEnv }>();

connectRoute.post("/", async (c) => {
  if (!c.env.CALLBACK_SHARED_SECRET) {
    return errorResponse(500, "CALLBACK_SHARED_SECRET is required");
  }

  const payload = await c.req.json<ConnectRequest>();

  if (!payload.client_id) {
    return errorResponse(400, "client_id is required");
  }

  const response = await connectClientSession(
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

export default connectRoute;
