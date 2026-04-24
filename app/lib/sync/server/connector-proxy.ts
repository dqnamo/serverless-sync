import { Hono } from "hono";

export function createConnectorProxyRoute(pathname: string) {
  const route = new Hono<{ Bindings: Env }>();

  route.all("/", async (c) => {
    const sourceUrl = new URL(c.req.url);
    const targetUrl = new URL(pathname, "https://db-connector.internal");
    targetUrl.search = sourceUrl.search;

    return c.env.DB_CONNECTOR.fetch(new Request(targetUrl, c.req.raw));
  });

  return route;
}
