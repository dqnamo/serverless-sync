import { Hono } from "hono";
import type {
  CallbackRequest,
  MutationCallbackBatchRequest,
} from "@/lib/sync/client";
import { authorizeSyncCallback, isValidRoomId } from "./authorize";

const callbackRoute = new Hono<{ Bindings: Env }>();

callbackRoute.post("/", async (c) => {
  const roomId = c.req.query("room");
  if (!isValidRoomId(roomId)) {
    return c.json({ allow: false, reason: "invalid room id" }, 400);
  }

  const payload = await c.req.json<
    CallbackRequest | MutationCallbackBatchRequest
  >();
  const decision = authorizeSyncCallback({
    payload,
    headerSecret: c.req.header("x-sync-engine-secret"),
    configuredSecret: c.env.CALLBACK_SHARED_SECRET,
  });
  const isAllowed = "operations" in decision ? true : decision.allow;

  return c.json(decision, isAllowed ? 200 : 403);
});

export default callbackRoute;
