import { Hono } from "hono";
import { cors } from "hono/cors";
import { ClientSessionDurableObject } from "../../app/lib/sync/server/durable-objects/client-session";
import { QuerySubscriptionDurableObject } from "../../app/lib/sync/server/durable-objects/query-subscription";
import type { SyncConnectorEnv } from "../../app/lib/sync/server/lib/runtime";
import connectRoute from "../../app/lib/sync/server/routes/connect";
import mutateRoute from "../../app/lib/sync/server/routes/mutate";
import pullRoute from "../../app/lib/sync/server/routes/pull";
import queryRoute from "../../app/lib/sync/server/routes/query";
import subscribeRoute from "../../app/lib/sync/server/routes/subscribe";
import subscriptionsRoute from "../../app/lib/sync/server/routes/subscriptions";

export { ClientSessionDurableObject, QuerySubscriptionDurableObject };

type DbConnectorEnv = SyncConnectorEnv & {
  CONNECTOR_CORS_ORIGIN_ALLOWLIST?: string;
};

const DEFAULT_CORS_ORIGINS = new Set([
  "http://127.0.0.1:5173",
  "http://localhost:5173",
]);

const app = new Hono<{ Bindings: DbConnectorEnv }>();

app.use(
  "*",
  cors({
    allowHeaders: ["authorization", "content-type"],
    allowMethods: ["GET", "POST", "OPTIONS"],
    maxAge: 86_400,
    origin(origin, c) {
      return resolveCorsOrigin(origin, c.env);
    },
  }),
);

app.get("/health", (c) => c.json({ ok: true }));
app.route("/connect", connectRoute);
app.route("/query", queryRoute);
app.route("/mutate", mutateRoute);
app.route("/pull", pullRoute);
app.route("/subscribe", subscribeRoute);
app.route("/subscriptions", subscriptionsRoute);

export default app;

function resolveCorsOrigin(origin: string, env: DbConnectorEnv): string | null {
  if (DEFAULT_CORS_ORIGINS.has(origin)) {
    return origin;
  }

  const configuredOrigins = env.CONNECTOR_CORS_ORIGIN_ALLOWLIST?.split(",")
    .map((entry) => entry.trim())
    .filter(Boolean);

  return configuredOrigins?.includes(origin) ? origin : null;
}
