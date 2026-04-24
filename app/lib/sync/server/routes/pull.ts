import { Hono } from "hono";
import { getSyncStorageBackend } from "../lib/db";
import { errorResponse, json } from "../lib/http";
import type { SyncConnectorEnv } from "../lib/runtime";
import { getClientSession } from "../lib/session";

const pullRoute = new Hono<{ Bindings: SyncConnectorEnv }>();

pullRoute.post("/", async (c) => {
  const payload = await c.req.json<{
    client_id?: string;
    session_id?: string;
    cursor?: number;
  }>();

  if (!payload.client_id || !payload.session_id) {
    return errorResponse(400, "client_id and session_id are required");
  }

  const session = await getClientSession(
    c.env,
    payload.client_id,
    payload.session_id,
  );
  if (!session) {
    return errorResponse(404, "session not found");
  }

  const cursor = Number(payload.cursor ?? 0);
  const backend = getSyncStorageBackend(c.env);
  const changes = await backend.pullChanges(cursor, session.live_queries);
  const currentCursor =
    changes.at(-1)?.change_id ?? (await backend.getCurrentCursor());

  return json({
    ok: true,
    current_cursor: currentCursor,
    changes,
  });
});

export default pullRoute;
