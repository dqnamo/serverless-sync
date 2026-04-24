import { createRequestHandler } from "react-router";
import { withEnv } from "./lib/context";

const endpointModules = import.meta.glob("./routes/**/endpoint.ts", {
  eager: true,
});
const pageModules = import.meta.glob("./routes/**/page.tsx", { eager: true });

type EndpointModule = {
  default: {
    fetch: (
      request: Request,
      env: Env,
      ctx: ExecutionContext,
    ) => Response | Promise<Response>;
  };
};

function toUrlPattern(filePath: string): string {
  return (
    filePath
      .replace("./routes", "")
      .replace(/\/(page\.tsx|layout\.tsx|endpoint\.ts)$/, "")
      .replace(/\/\([^)]+\)/g, "")
      .replace(/\/\$(\w+)/g, "/:$1")
      .replace(/\/_index$/, "") || "/"
  );
}

const endpoints = Object.entries(endpointModules).map(([filePath, module]) => {
  const pathname = toUrlPattern(filePath);
  const siblingPageFile = filePath.replace("endpoint.ts", "page.tsx");
  return {
    pattern: new URLPattern({ pathname }),
    mountPath: pathname,
    hono: (module as EndpointModule).default,
    hasPage: siblingPageFile in pageModules,
  };
});

const handleRequest = createRequestHandler(
  () => import("virtual:react-router/server-build"),
  import.meta.env.MODE,
);

function shouldServeAsset(pathname: string): boolean {
  if (pathname.endsWith(".data")) {
    return false;
  }

  return (
    pathname.startsWith("/@") ||
    pathname.startsWith("/app/") ||
    pathname.startsWith("/assets/") ||
    pathname === "/favicon.ico" ||
    /\.[a-zA-Z0-9]+$/.test(pathname)
  );
}

function rewriteEndpointRequest(request: Request, mountPath: string): Request {
  if (mountPath === "/") {
    return request;
  }

  const url = new URL(request.url);
  const relativePathname =
    url.pathname === mountPath
      ? "/"
      : url.pathname.startsWith(`${mountPath}/`)
        ? url.pathname.slice(mountPath.length)
        : url.pathname;

  url.pathname = relativePathname || "/";
  return new Request(url, request);
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext) {
    return withEnv(env, async () => {
      const url = new URL(request.url);

      if (shouldServeAsset(url.pathname)) {
        return env.ASSETS.fetch(request);
      }

      for (const endpoint of endpoints) {
        if (!endpoint.pattern.test({ pathname: url.pathname })) {
          continue;
        }

        if (request.method !== "GET" || !endpoint.hasPage) {
          return endpoint.hono.fetch(
            rewriteEndpointRequest(request, endpoint.mountPath),
            env,
            ctx,
          );
        }
      }

      return handleRequest(request, {
        cloudflare: { env, ctx },
      });
    });
  },
};
