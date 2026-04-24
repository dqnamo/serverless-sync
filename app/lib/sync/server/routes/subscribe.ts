/**
 * WebSocket clients cannot send Authorization. Clients pass the `subscribe_token`
 * from POST /connect. The connector keeps one subscription socket per session.
 */
import { Hono } from "hono";
import { errorResponse } from "../lib/http";
import type { SyncConnectorEnv } from "../lib/runtime";
import { getClientSession } from "../lib/session";
import { verifySubscribeToken } from "../lib/subscribe-token";

const subscribeRoute = new Hono<{ Bindings: SyncConnectorEnv }>();

subscribeRoute.get("/", async (c) => {
  const clientId = c.req.query("client_id");
  const sessionId = c.req.query("session_id");
  const subscribeToken = c.req.query("subscribe_token");

  if (!clientId || !sessionId) {
    return errorResponse(400, "client_id and session_id are required");
  }

  if (!c.env.CALLBACK_SHARED_SECRET) {
    return errorResponse(500, "CALLBACK_SHARED_SECRET is required");
  }

  if (!subscribeToken) {
    return errorResponse(401, "subscribe_token is required");
  }

  const verified = await verifySubscribeToken(
    subscribeToken,
    c.env.CALLBACK_SHARED_SECRET,
  );
  if (
    !verified ||
    verified.clientId !== clientId ||
    verified.sessionId !== sessionId
  ) {
    return errorResponse(403, "invalid subscribe_token");
  }

  const session = await getClientSession(c.env, clientId, sessionId);
  if (!session) {
    return errorResponse(404, "session not found");
  }

  const subscriptionId = c.env.QUERY_SUBSCRIPTIONS.idFromName(
    session.session_id,
  );
  const subscriptionStub = c.env.QUERY_SUBSCRIPTIONS.get(subscriptionId);

  return subscriptionStub.fetch("https://subscription/subscribe", {
    headers: {
      upgrade: c.req.header("upgrade") ?? "websocket",
    },
  });
});

export default subscribeRoute;
