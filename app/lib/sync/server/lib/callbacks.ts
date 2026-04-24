import type {
  CallbackRequest,
  CallbackResponse,
  MutationCallbackBatchRequest,
} from "./contracts";
import type { ForwardedEndUserAuth } from "./incoming-auth";
import type { SyncConnectorEnv } from "./runtime";

const LOCALHOST_PREFIXES = ["http://127.0.0.1", "http://localhost"];

export async function authorizeCallback(
  env: SyncConnectorEnv,
  targetUrl: string,
  payload: CallbackRequest | MutationCallbackBatchRequest,
  forwardedAuth?: ForwardedEndUserAuth,
): Promise<CallbackResponse> {
  const url = new URL(targetUrl);
  validateCallbackUrl(env, url);

  const response = await fetch(url, {
    method: "POST",
    headers: {
      "content-type": "application/json; charset=utf-8",
      ...(env.CALLBACK_SHARED_SECRET
        ? {
            "x-sync-engine-secret": env.CALLBACK_SHARED_SECRET,
          }
        : {}),
      ...(forwardedAuth?.authorization
        ? {
            authorization: forwardedAuth.authorization,
          }
        : {}),
    },
    body: JSON.stringify(payload),
  });

  if (!response.ok) {
    return {
      allow: false,
      reason: `callback returned ${response.status}`,
    };
  }

  return (await response.json()) as CallbackResponse;
}

function validateCallbackUrl(env: SyncConnectorEnv, url: URL): void {
  const isLocalhost = LOCALHOST_PREFIXES.some((prefix) =>
    url.href.startsWith(prefix),
  );
  const isSecure = url.protocol === "https:";

  if (!isSecure && !isLocalhost) {
    throw new Error("callback urls must use https or localhost http");
  }

  const allowlist = env.CALLBACK_ORIGIN_ALLOWLIST?.split(",")
    .map((entry) => entry.trim())
    .filter(Boolean);

  if (allowlist && allowlist.length > 0 && !allowlist.includes(url.origin)) {
    throw new Error(`callback origin is not allowlisted: ${url.origin}`);
  }
}
